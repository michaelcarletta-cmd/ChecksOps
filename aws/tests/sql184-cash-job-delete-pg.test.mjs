/**
 * SQL 184 (aws/workflows/sql/184_cash_job_delete.sql) on PostgreSQL 16, run as the non-superuser owner checksops_admin
 * (production's admin login) on the release fixture (helpers/release-sql-pg.mjs): the cash job tables with RLS on and
 * NO ACTION foreign keys as Supabase made them, check_intake_items' cash-job columns and sync_cash_job_check_payment()
 * from their own Supabase migration, sync_cash_job_total_paid() and sync_cash_job_status() from theirs, SQL 173's
 * job_expenses reference (ON DELETE CASCADE), audit_logs and check_audit_log, SQL 90's aws_is_tenant_member sliced
 * from its file; calls made as checksops (the API login) for an application user, as the API makes them.
 *
 * Owner 2026-12-06: "Users should be able to delete any cash jobs."
 *
 *   - a tenant member deletes a job with payments, line items, attachments, expenses and linked checks: the checks are
 *     kept with cash_job_id NULL (check_source kept) and one check_audit_log row each; payments, line items,
 *     attachments and expenses are gone; one audit_logs row keeps the job and every payment; the S3 keys come back;
 *     another job of the same tenant is untouched; a later deposit of an unlinked check records no payment;
 *   - no user is refused (42501 not_authorized); another tenant's member, an unknown and a NULL id read P0002
 *     cash_job_not_found; each refusal writes nothing; called again the job is not found;
 *   - EXECUTE for checksops and the owner only; authenticated cannot execute it;
 *   - the file run again changes nothing; it refuses (55000) a foreign key it does not know, a job_expenses reference
 *     that does not cascade, FORCE ROW LEVEL SECURITY and a missing prerequisite, changing nothing; without
 *     job_expenses (SQL 173 not applied) it applies and deletes a job the same way.
 *
 * Run: node --test aws/tests/sql184-cash-job-delete-pg.test.mjs (needs PostgreSQL 16; as root the PG helpers run the
 * server as the ubuntu account).
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { MEMBER_A, MEMBER_B, TENANT_A, TENANT_B, pgSkipReason, releaseFixture } from './helpers/release-sql-pg.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '../..');
const TEXT = fs.readFileSync(path.join(ROOT, 'aws/workflows/sql/184_cash_job_delete.sql'), 'utf8');
const SQL90 = fs.readFileSync(path.join(ROOT, 'aws/workflows/sql/90_users_only_tenant_roles.sql'), 'utf8');
const SUPABASE_CHECK_PAYMENT = fs.readFileSync(path.join(ROOT, 'supabase/migrations/20260522142101_6c46a740-87fc-48ab-afd4-07af285f1ae3.sql'), 'utf8');
const SUPABASE_TOTALS = fs.readFileSync(path.join(ROOT, 'supabase/migrations/20260522135038_c36d2ed7-8b23-4f1f-9b33-9bc834cad00b.sql'), 'utf8');
const IDENTITY = 'public.aws_delete_cash_job(uuid)';

const job = (n) => `b1840000-0000-4000-8000-00000000000${n}`;
const check = (n) => `c1840000-0000-4000-8000-00000000000${n}`;
const pay = (n) => `d1840000-0000-4000-8000-00000000000${n}`;
const JOB_A = job(1); // tenant A: two payments, two line items, two attachments, two expenses, two checks
const JOB_A2 = job(2); // tenant A: one payment, one check; must stay untouched
const JOB_EMPTY = job(3); // tenant A: nothing recorded
const JOB_B = job(4); // tenant B

const slice = (text, start, end) => {
  const from = text.indexOf(start);
  const to = from < 0 ? -1 : text.indexOf(end, from + start.length);
  assert.ok(from >= 0 && to > from, `${start} not found`);
  return text.slice(from, to + end.length);
};

const TABLES = `
CREATE TABLE public.cash_jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id uuid NOT NULL REFERENCES public.tenants(id), job_name text NOT NULL,
  customer_name text NOT NULL, contract_amount numeric NOT NULL DEFAULT 0, total_paid numeric NOT NULL DEFAULT 0,
  status text NOT NULL DEFAULT 'estimate', created_by uuid, created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE public.cash_job_payments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id uuid NOT NULL, cash_job_id uuid NOT NULL REFERENCES public.cash_jobs(id),
  created_by uuid, amount numeric NOT NULL, payment_method text, payment_date date NOT NULL DEFAULT CURRENT_DATE,
  reference_number text, notes text, payee_name text, stakeholder_account_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE public.cash_job_line_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id uuid NOT NULL, cash_job_id uuid NOT NULL REFERENCES public.cash_jobs(id),
  description text NOT NULL, quantity numeric NOT NULL DEFAULT 1, unit_price numeric NOT NULL DEFAULT 0);
CREATE TABLE public.cash_job_attachments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id uuid NOT NULL, cash_job_id uuid NOT NULL REFERENCES public.cash_jobs(id),
  file_name text NOT NULL, file_path text NOT NULL, uploaded_by uuid);
CREATE TABLE public.job_expenses (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id uuid NOT NULL, claim_id uuid,
  cash_job_id uuid REFERENCES public.cash_jobs(id) ON DELETE CASCADE, category text NOT NULL, amount_cents bigint NOT NULL,
  expense_date date NOT NULL, receipt_path text);
CREATE TABLE public.audit_logs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid, action text NOT NULL, record_type text NOT NULL, record_id text,
  old_values jsonb, new_values jsonb, metadata jsonb, ip_address text, user_agent text, created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE public.check_audit_log (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), check_id uuid NOT NULL, tenant_id uuid, actor_id uuid, event_type text NOT NULL,
  event_description text, event_data jsonb, created_at timestamptz DEFAULT now());
ALTER TABLE public.check_intake_items ADD COLUMN amount numeric, ADD COLUMN uploaded_by uuid;
${SUPABASE_CHECK_PAYMENT}
${slice(SUPABASE_TOTALS, 'CREATE OR REPLACE FUNCTION public.sync_cash_job_total_paid()', 'FOR EACH ROW EXECUTE FUNCTION public.sync_cash_job_status();')}
${slice(SQL90, 'CREATE OR REPLACE FUNCTION public.aws_is_tenant_member(_tenant_id uuid)', '$$;')}
DO $rls$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['cash_jobs', 'cash_job_payments', 'cash_job_line_items', 'cash_job_attachments', 'job_expenses',
                           'audit_logs', 'check_audit_log'] LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
  END LOOP;
END
$rls$;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.cash_jobs, public.cash_job_line_items, public.cash_job_attachments TO checksops, authenticated;
GRANT SELECT ON public.cash_job_payments, public.job_expenses, public.audit_logs, public.check_audit_log TO checksops, authenticated;
INSERT INTO public.cash_jobs (id, tenant_id, job_name, customer_name, contract_amount) VALUES
  ('${JOB_A}', '${TENANT_A}', 'Roof — 12 Elm St', 'Pat Doe', 9000),
  ('${JOB_A2}', '${TENANT_A}', 'Gutters — 3 Oak Ave', 'Lee Roe', 1200),
  ('${JOB_EMPTY}', '${TENANT_A}', 'Estimate only', 'Sam Poe', 500),
  ('${JOB_B}', '${TENANT_B}', 'Other tenant job', 'Kim Moe', 700);
INSERT INTO public.check_intake_items (id, tenant_id, status, amount, uploaded_by, check_source, cash_job_id, cash_job_payment_class) VALUES
  ('${check(1)}', '${TENANT_A}', 'needs_review', 3000, '${MEMBER_A}', 'cash_job', '${JOB_A}', 'initial_deposit'),
  ('${check(2)}', '${TENANT_A}', 'needs_review', 2000, '${MEMBER_A}', 'cash_job', '${JOB_A}', 'progress_payment'),
  ('${check(3)}', '${TENANT_A}', 'needs_review', 400, '${MEMBER_A}', 'cash_job', '${JOB_A2}', 'initial_deposit');
-- check(1) deposited: the Supabase trigger records its payment; check(2) is still in review.
UPDATE public.check_intake_items SET status = 'deposited' WHERE id = '${check(1)}';
INSERT INTO public.cash_job_payments (id, tenant_id, cash_job_id, amount, payment_method, payment_date, reference_number, payee_name) VALUES
  ('${pay(2)}', '${TENANT_A}', '${JOB_A}', 1500.25, 'cash', '2026-11-30', 'hand-1', 'Pat Doe'),
  ('${pay(3)}', '${TENANT_A}', '${JOB_A2}', 400, 'cash', '2026-11-29', NULL, NULL);
INSERT INTO public.cash_job_line_items (tenant_id, cash_job_id, description) VALUES
  ('${TENANT_A}', '${JOB_A}', 'Shingles'), ('${TENANT_A}', '${JOB_A}', 'Labor'), ('${TENANT_A}', '${JOB_A2}', 'Gutter');
INSERT INTO public.cash_job_attachments (tenant_id, cash_job_id, file_name, file_path) VALUES
  ('${TENANT_A}', '${JOB_A}', 'estimate.pdf', '${TENANT_A}/cash-jobs/${JOB_A}/estimate.pdf'),
  ('${TENANT_A}', '${JOB_A}', 'photo.jpg', '${TENANT_A}/cash-jobs/${JOB_A}/photo.jpg'),
  ('${TENANT_A}', '${JOB_A2}', 'keep.pdf', '${TENANT_A}/cash-jobs/${JOB_A2}/keep.pdf');
INSERT INTO public.job_expenses (tenant_id, cash_job_id, category, amount_cents, expense_date, receipt_path) VALUES
  ('${TENANT_A}', '${JOB_A}', 'materials', 120000, '2026-11-20', '${TENANT_A}/job-expenses/r1.pdf'),
  ('${TENANT_A}', '${JOB_A}', 'permit', 15000, '2026-11-21', NULL),
  ('${TENANT_A}', '${JOB_A2}', 'other', 1000, '2026-11-22', '${TENANT_A}/job-expenses/keep.pdf');
`;

/** Everything SQL 184 may touch: compared before and after a re-run or a refusal. */
const STATE_SQL = `SELECT
  (SELECT pg_catalog.md5(pg_catalog.pg_get_functiondef(p.oid)) || ' ' || COALESCE(p.proacl::text, '') FROM pg_catalog.pg_proc p
    WHERE p.oid = pg_catalog.to_regprocedure('${IDENTITY}')) AS fn,
  (SELECT pg_catalog.string_agg(j::text, ';' ORDER BY id) FROM public.cash_jobs j) AS jobs,
  (SELECT pg_catalog.string_agg(p::text, ';' ORDER BY id) FROM public.cash_job_payments p) AS payments,
  (SELECT count(*)::int FROM public.cash_job_line_items) AS line_items,
  (SELECT count(*)::int FROM public.cash_job_attachments) AS attachments,
  (SELECT count(*)::int FROM public.job_expenses) AS expenses,
  (SELECT pg_catalog.string_agg(id || '=' || COALESCE(cash_job_id::text, '-'), ';' ORDER BY id) FROM public.check_intake_items) AS checks,
  (SELECT count(*)::int FROM public.audit_logs) AS audits,
  (SELECT count(*)::int FROM public.check_audit_log) AS check_audits`;

async function withPg(t, prefix, port, fn) {
  const reason = pgSkipReason();
  if (reason) {
    t.skip(reason);
    return;
  }
  let pg;
  try {
    pg = (await import('pg')).default;
  } catch {
    t.skip('pg module is not installed');
    return;
  }
  const fx = await releaseFixture(pg, prefix, port, { extra: [TABLES] });
  try {
    await fn(fx);
  } finally {
    await fx.close();
  }
}

/** The file as checksops_admin; the error or null. */
async function runFile(connectAs) {
  const owner = await connectAs('checksops_admin');
  try {
    await owner.query(TEXT);
    return null;
  } catch (error) {
    return error;
  } finally {
    await owner.end();
  }
}

/** One statement as checksops for an application user, in one transaction, committed. */
async function asApi(connectAs, user, sql, params = [], { role = null } = {}) {
  const c = await connectAs('checksops');
  try {
    await c.query('BEGIN');
    if (role) await c.query(`SET LOCAL ROLE ${role}`);
    if (user) await c.query("SELECT set_config('request.app_user_id', $1, true)", [user]);
    const result = await c.query(sql, params);
    await c.query('COMMIT');
    return { rows: result.rows, error: null };
  } catch (error) {
    await c.query('ROLLBACK').catch(() => {});
    return { rows: null, error };
  } finally {
    await c.end();
  }
}
const deleteJob = async (cx, user, id, opts = {}) => {
  const r = await asApi(cx, user, 'SELECT public.aws_delete_cash_job($1::uuid) AS r', [id], opts);
  return { ...r, result: r.rows?.[0]?.r ?? null };
};

test('PostgreSQL 16: SQL 184 lets a tenant member delete any cash job: checks kept and unlinked, payments, line items, attachments and expenses removed, one audit row keeping the job and its payments, S3 keys returned; every other caller refused; re-run a no-op', { timeout: 300000 }, async (t) => withPg(t, 'pg-sql184-', 61840, async ({ admin, connectAs }) => {
  // Before: the function is absent, and the bare delete /data/write runs today fails on the payments.
  assert.equal((await admin.query('SELECT pg_catalog.to_regprocedure($1) IS NULL AS absent', [IDENTITY])).rows[0].absent, true);
  await assert.rejects(admin.query('DELETE FROM public.cash_jobs WHERE id = $1::uuid', [JOB_A]), (e) => e.code === '23503');

  assert.equal(await runFile(connectAs), null);
  const fn = (await admin.query(`SELECT pg_catalog.pg_get_userbyid(p.proowner) AS owner, p.prosecdef, p.provolatile, p.proconfig,
      (SELECT pg_catalog.array_agg(g.name ORDER BY g.name)::text[] FROM (SELECT CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_catalog.pg_get_userbyid(a.grantee)::text END AS name
         FROM pg_catalog.aclexplode(p.proacl) a WHERE a.privilege_type = 'EXECUTE') g) AS execute
    FROM pg_catalog.pg_proc p WHERE p.oid = $1::regprocedure`, [IDENTITY])).rows[0];
  assert.deepEqual(fn, { owner: 'checksops_admin', prosecdef: true, provolatile: 'v', proconfig: ['search_path=public, pg_temp'], execute: ['checksops', 'checksops_admin'] });

  // Run again: nothing changes.
  const before = (await admin.query(STATE_SQL)).rows[0];
  assert.equal(await runFile(connectAs), null);
  assert.deepEqual((await admin.query(STATE_SQL)).rows[0], before);
  assert.equal((await admin.query('SELECT total_paid FROM public.cash_jobs WHERE id = $1', [JOB_A])).rows[0].total_paid, '4500.25');

  // The refusals: each writes nothing.
  for (const [label, user, id, code, message] of [
    ['no user', null, JOB_A, '42501', 'not_authorized'],
    ['another tenant\'s member', MEMBER_B, JOB_A, 'P0002', 'cash_job_not_found'],
    ['tenant A\'s member, tenant B\'s job', MEMBER_A, JOB_B, 'P0002', 'cash_job_not_found'],
    ['an unknown job', MEMBER_A, job(9), 'P0002', 'cash_job_not_found'],
    ['a NULL id', MEMBER_A, null, 'P0002', 'cash_job_not_found'],
  ]) {
    const r = await deleteJob(connectAs, user, id);
    assert.equal(r.error?.code, code, `${label}: ${r.error?.message}`);
    assert.equal(r.error.message, message, label);
  }
  const asAuthenticated = await deleteJob(connectAs, MEMBER_A, JOB_A, { role: 'authenticated' });
  assert.equal(asAuthenticated.error?.code, '42501');
  assert.match(asAuthenticated.error.message, /permission denied for function aws_delete_cash_job/);
  assert.deepEqual((await admin.query(STATE_SQL)).rows[0], before);

  // The member deletes the job.
  const jobRow = (await admin.query('SELECT to_jsonb(j) AS j FROM public.cash_jobs j WHERE id = $1', [JOB_A])).rows[0].j;
  const done = await deleteJob(connectAs, MEMBER_A, JOB_A);
  assert.equal(done.error, null, done.error?.message);
  const auditId = done.result.audit_log_id;
  assert.match(auditId, /^[0-9a-f-]{36}$/);
  assert.deepEqual(done.result, {
    ok: true, cash_job_id: JOB_A, tenant_id: TENANT_A, job_name: 'Roof — 12 Elm St',
    deleted_payments: 2, deleted_payments_total: 4500.25, deleted_line_items: 2, deleted_attachments: 2, deleted_expenses: 2,
    unlinked_checks: 2, unlinked_check_ids: [check(1), check(2)],
    attachment_keys: [`${TENANT_A}/cash-jobs/${JOB_A}/estimate.pdf`, `${TENANT_A}/cash-jobs/${JOB_A}/photo.jpg`],
    expense_receipt_paths: [`${TENANT_A}/job-expenses/r1.pdf`],
    audit_log_id: auditId,
  });
  const count = async (table, id) => Number((await admin.query(`SELECT count(*) AS n FROM public.${table} WHERE cash_job_id = $1`, [id])).rows[0].n);
  assert.equal((await admin.query('SELECT count(*)::int AS n FROM public.cash_jobs WHERE id = $1', [JOB_A])).rows[0].n, 0);
  for (const table of ['cash_job_payments', 'cash_job_line_items', 'cash_job_attachments', 'job_expenses']) assert.equal(await count(table, JOB_A), 0, table);
  // The checks are kept, unlinked, still cash-customer checks, one check_audit_log row each.
  assert.deepEqual((await admin.query(`SELECT id, status, cash_job_id, check_source, cash_job_payment_class FROM public.check_intake_items
      WHERE id IN ($1, $2) ORDER BY id`, [check(1), check(2)])).rows, [
    { id: check(1), status: 'deposited', cash_job_id: null, check_source: 'cash_job', cash_job_payment_class: 'initial_deposit' },
    { id: check(2), status: 'needs_review', cash_job_id: null, check_source: 'cash_job', cash_job_payment_class: 'progress_payment' },
  ]);
  assert.deepEqual((await admin.query(`SELECT check_id, tenant_id, actor_id, event_type, event_description, event_data FROM public.check_audit_log ORDER BY check_id`)).rows,
    [check(1), check(2)].map((id) => ({
      check_id: id, tenant_id: TENANT_A, actor_id: MEMBER_A, event_type: 'cash_job_unlinked',
      event_description: 'Cash job deleted: check unlinked from job Roof — 12 Elm St',
      event_data: { cash_job_id: JOB_A, job_name: 'Roof — 12 Elm St', source: 'sql184' },
    })));
  // One audit_logs row keeps the job and every payment.
  const audit = (await admin.query('SELECT id, user_id, action, record_type, record_id, old_values, new_values, metadata FROM public.audit_logs')).rows;
  assert.equal(audit.length, 1);
  const { metadata, ...head } = audit[0];
  assert.deepEqual(head, { id: auditId, user_id: MEMBER_A, action: 'cash_job_deleted', record_type: 'cash_job', record_id: JOB_A, old_values: jobRow, new_values: null });
  assert.equal(metadata.payments.length, 2);
  assert.deepEqual(metadata.payments.map((p) => [p.amount, p.payment_method, p.reference_number, p.payee_name]).sort(), [
    [1500.25, 'cash', 'hand-1', 'Pat Doe'], [3000, 'check', check(1), null],
  ].sort());
  assert.deepEqual({ ...metadata, payments: undefined }, {
    tenant_id: TENANT_A, job_name: 'Roof — 12 Elm St', customer_name: 'Pat Doe', payments: undefined,
    deleted_payments: 2, deleted_payments_total: 4500.25, deleted_line_items: 2, deleted_attachments: 2,
    attachment_keys: done.result.attachment_keys, deleted_expenses: 2, expense_receipt_paths: done.result.expense_receipt_paths,
    unlinked_check_ids: [check(1), check(2)], source: 'sql184',
  });

  // Another job of the same tenant is untouched.
  assert.deepEqual([await count('cash_job_payments', JOB_A2), await count('cash_job_line_items', JOB_A2),
    await count('cash_job_attachments', JOB_A2), await count('job_expenses', JOB_A2)], [1, 1, 1, 1]);
  assert.equal((await admin.query('SELECT cash_job_id FROM public.check_intake_items WHERE id = $1', [check(3)])).rows[0].cash_job_id, JOB_A2);

  // A later deposit of an unlinked check records no payment against anything.
  const paymentsBefore = Number((await admin.query('SELECT count(*) AS n FROM public.cash_job_payments')).rows[0].n);
  await admin.query("UPDATE public.check_intake_items SET status = 'deposited' WHERE id = $1", [check(2)]);
  assert.equal(Number((await admin.query('SELECT count(*) AS n FROM public.cash_job_payments')).rows[0].n), paymentsBefore);

  // Again: not found, nothing written.
  const afterState = (await admin.query(STATE_SQL)).rows[0];
  const again = await deleteJob(connectAs, MEMBER_A, JOB_A);
  assert.equal(again.error?.code, 'P0002');
  assert.deepEqual((await admin.query(STATE_SQL)).rows[0], afterState);

  // A job with nothing recorded.
  const empty = await deleteJob(connectAs, MEMBER_A, JOB_EMPTY);
  assert.equal(empty.error, null, empty.error?.message);
  assert.deepEqual({ ...empty.result, audit_log_id: undefined }, {
    ok: true, cash_job_id: JOB_EMPTY, tenant_id: TENANT_A, job_name: 'Estimate only',
    deleted_payments: 0, deleted_payments_total: 0, deleted_line_items: 0, deleted_attachments: 0, deleted_expenses: 0,
    unlinked_checks: 0, unlinked_check_ids: [], attachment_keys: [], expense_receipt_paths: [], audit_log_id: undefined,
  });

  // The other tenant's member deletes its own job.
  const other = await deleteJob(connectAs, MEMBER_B, JOB_B);
  assert.equal(other.error, null, other.error?.message);
  assert.equal(other.result.tenant_id, TENANT_B);
}));

test('PostgreSQL 16: SQL 184 refuses a foreign key it does not know, a job_expenses reference that does not cascade, FORCE ROW LEVEL SECURITY and a missing prerequisite, changing nothing; without job_expenses it applies and deletes the same way', { timeout: 300000 }, async (t) => withPg(t, 'pg-sql184-refuse-', 61940, async ({ admin, connectAs }) => {
  const absent = async () => (await admin.query('SELECT pg_catalog.to_regprocedure($1) IS NULL AS absent', [IDENTITY])).rows[0].absent;
  const refusedWith = async (pattern, label) => {
    const before = (await admin.query(STATE_SQL)).rows[0];
    const error = await runFile(connectAs);
    assert.equal(error?.code, '55000', `${label}: ${error?.message}`);
    assert.match(error.message, pattern, label);
    assert.deepEqual((await admin.query(STATE_SQL)).rows[0], before, label);
    assert.equal(await absent(), true, label);
  };

  await admin.query('CREATE TABLE public.cash_job_invoices (id uuid PRIMARY KEY, cash_job_id uuid REFERENCES public.cash_jobs(id))');
  await refusedWith(/^sql184_unexpected_reference: .*cash_job_invoices\.cash_job_invoices_cash_job_id_fkey -> cash_jobs$/, 'unknown table');
  await admin.query('DROP TABLE public.cash_job_invoices');

  await admin.query('CREATE TABLE public.payment_receipts (id uuid PRIMARY KEY, payment_id uuid REFERENCES public.cash_job_payments(id))');
  await refusedWith(/^sql184_unexpected_reference: .*payment_receipts\.payment_receipts_payment_id_fkey -> cash_job_payments$/, 'into payments');
  await admin.query('DROP TABLE public.payment_receipts');

  await admin.query(`ALTER TABLE public.job_expenses DROP CONSTRAINT job_expenses_cash_job_id_fkey,
    ADD CONSTRAINT job_expenses_cash_job_id_fkey FOREIGN KEY (cash_job_id) REFERENCES public.cash_jobs(id)`);
  await refusedWith(/^sql184_unexpected_reference: .*job_expenses\.job_expenses_cash_job_id_fkey -> cash_jobs$/, 'job_expenses NO ACTION');
  await admin.query(`ALTER TABLE public.job_expenses DROP CONSTRAINT job_expenses_cash_job_id_fkey,
    ADD CONSTRAINT job_expenses_cash_job_id_fkey FOREIGN KEY (cash_job_id) REFERENCES public.cash_jobs(id) ON DELETE CASCADE`);

  await admin.query('ALTER TABLE public.cash_job_payments FORCE ROW LEVEL SECURITY');
  await refusedWith(/^sql184_definer_cannot_reach: the login running SQL 184 must own (public\.)?cash_job_payments /, 'FORCE RLS');
  await admin.query('ALTER TABLE public.cash_job_payments NO FORCE ROW LEVEL SECURITY');

  await admin.query('DROP FUNCTION public.aws_is_tenant_member(uuid)');
  await refusedWith(/^sql184_prerequisite_missing: .*missing public\.aws_is_tenant_member\(uuid\)$/, 'aws_is_tenant_member');
  await admin.query(slice(SQL90, 'CREATE OR REPLACE FUNCTION public.aws_is_tenant_member(_tenant_id uuid)', '$$;'));
  await admin.query('ALTER FUNCTION public.aws_is_tenant_member(uuid) OWNER TO checksops_admin');

  await admin.query('ALTER TABLE public.cash_job_attachments RENAME COLUMN file_path TO object_key');
  await refusedWith(/^sql184_prerequisite_missing: .*missing column public\.cash_job_attachments\.file_path$/, 'attachment file_path');
  await admin.query('ALTER TABLE public.cash_job_attachments RENAME COLUMN object_key TO file_path');

  // SQL 173 not applied: no job_expenses table. The file applies and the delete works the same way.
  await admin.query('DROP TABLE public.job_expenses');
  assert.equal(await runFile(connectAs), null);
  const done = await deleteJob(connectAs, MEMBER_A, JOB_A);
  assert.equal(done.error, null, done.error?.message);
  assert.equal(done.result.deleted_expenses, 0);
  assert.deepEqual(done.result.expense_receipt_paths, []);
  assert.equal(done.result.deleted_payments, 2);
  assert.equal(done.result.unlinked_checks, 2);
}));
