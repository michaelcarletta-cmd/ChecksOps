/**
 * SQL 181 (aws/workflows/sql/181_push_outstanding_reminders.sql) on PostgreSQL 16, applied by the non-superuser
 * checksops_admin login after SQL 171, SQL 176 and SQL 180 (each from its own file). Owner 2026-12-05: a reminder when a
 * claim still has money outstanding 30 days after its last check, again every 30 days, to the company and its partners
 * on the claim, led by the customer's name; the deductible counts as outstanding for contractors only.
 *
 *   - aws_push_outstanding_scan(now): one 'money' row per claim, owning company, 30-day period and company told; the
 *     Outstanding tab's figure (non-recoverable depreciation never owed; the deductible only for a contractor); a
 *     partner with an active share told, a revoked one not; nothing under 30 days, when paid, without a settlement, or
 *     for a company whose own figure is $0; the same period never twice; the next period again; a new check restarts
 *     the count;
 *   - the title is the claim's customer (policyholder, insured payee, payee line, claim number);
 *   - aws_push_outbox_claim (replaced) still returns the due rows to checksops, and runs the daily scan at most once a
 *     day (from 9:00 America/New_York);
 *   - push_outstanding_runs and the new functions are the owner's only;
 *   - the file again is a no-op; it refuses (55000) without SQL 180 and with a push_outstanding_runs of other columns.
 *
 * Run: node --test aws/tests/sql181-push-outstanding-reminders-pg.test.mjs (needs PostgreSQL 16).
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { TENANT_A, TENANT_B, pgSkipReason, releaseFixture } from './helpers/release-sql-pg.mjs';
import { SQL176_SCHEMA, applySql171 } from './helpers/sql176-push-schema.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '../..');
const sqlFile = (name) => fs.readFileSync(path.join(ROOT, 'aws/workflows/sql', name), 'utf8');
const SQL176 = sqlFile('176_push_notification_outbox.sql');
const SQL180 = sqlFile('180_push_notification_names.sql');
const SQL181 = sqlFile('181_push_outstanding_reminders.sql');
const TABLE = 'public.push_outbox';

/** What SQL 180 and SQL 181 read beyond SQL 176's fixture (types as supabase/migrations created them). */
const SCHEMA = `
ALTER TABLE public.tenants ADD COLUMN IF NOT EXISTS company_type text NOT NULL DEFAULT 'contractor'
  CHECK (company_type IN ('contractor', 'public_adjuster'));
ALTER TABLE public.claims ADD COLUMN IF NOT EXISTS policyholder_name text, ADD COLUMN IF NOT EXISTS claim_number text;
ALTER TABLE public.check_intake_items ADD COLUMN IF NOT EXISTS payee_line text,
  ADD COLUMN IF NOT EXISTS created_at timestamptz DEFAULT now();
CREATE TABLE IF NOT EXISTS public.check_payees (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), check_id uuid NOT NULL, payee_name text NOT NULL, payee_type text);
CREATE TABLE public.moov_invoices (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id uuid NOT NULL, customer_name text, invoice_number text,
  total_amount numeric(12,2), paid_amount numeric(12,2), status text NOT NULL DEFAULT 'draft');
CREATE TABLE public.claim_settlements (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), claim_id uuid NOT NULL, created_at timestamptz DEFAULT now(),
  replacement_cost_value numeric NOT NULL DEFAULT 0, recoverable_depreciation numeric NOT NULL DEFAULT 0,
  non_recoverable_depreciation numeric NOT NULL DEFAULT 0, deductible numeric NOT NULL DEFAULT 0,
  other_structures_rcv numeric, other_structures_non_recoverable_depreciation numeric, other_structures_deductible numeric,
  pwi_rcv numeric, pwi_non_recoverable_depreciation numeric,
  personal_property_rcv numeric, personal_property_non_recoverable_depreciation numeric,
  ale_rcv numeric, ale_non_recoverable_depreciation numeric, supplement_expected numeric);
ALTER TABLE public.check_payees ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.moov_invoices ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.claims ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.claim_settlements ENABLE ROW LEVEL SECURITY;`;

const DEFAULT_PRIVILEGES = 'ALTER DEFAULT PRIVILEGES FOR ROLE checksops_admin IN SCHEMA public GRANT ALL ON TABLES TO checksops, authenticated;';

const TENANT_C = 'c1810000-0000-4000-8000-0000000000cc';
const NOW = '2027-03-01T15:00:00Z';
const daysBefore = (days) => new Date(Date.parse(NOW) - days * 86400000).toISOString();
const daysAfter = (days) => new Date(Date.parse(NOW) + days * 86400000).toISOString();
const id = (n) => `c1810000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const CLAIM = { paidPart: id(1), recent: id(2), paid: id(3), deductibleOnly: id(4), noSettlement: id(5), fromLine: id(6), bare: id(7) };
const NEW_FNS = Object.freeze([
  'public.aws_push_claim_customer(uuid, uuid)',
  'public.aws_push_outstanding_scan(timestamp with time zone)',
  'public.aws_push_outstanding_daily()',
]);

async function withPg(t, prefix, port, extra, fn) {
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
  const fx = await releaseFixture(pg, prefix, port, { extra });
  try {
    await fn(fx);
  } finally {
    await fx.close();
  }
}

async function runAsOwner(connectAs, text) {
  const owner = await connectAs('checksops_admin');
  try {
    await owner.query(text);
    return null;
  } catch (error) {
    return error;
  } finally {
    await owner.end();
  }
}

/** The reminder rows, by claim then audience. */
const reminders = async (admin) => (await admin.query(`SELECT source_id::text AS claim, audience, kind, exclude_user_id, title, body,
  data, source_event FROM ${TABLE} WHERE source_table = 'claims' ORDER BY created_at, source_id, audience`)).rows;
const scan = async (admin, at) => (await admin.query('SELECT public.aws_push_outstanding_scan($1::timestamptz) AS n', [at])).rows[0].n;

test('PostgreSQL 16: SQL 181 after SQL 180: outstanding-funds reminders by the Outstanding tab\'s figure, per company type, every 30 days; the claim still serves the sender; the file again is a no-op', { timeout: 600000 }, async (t) => withPg(t, 'pg-sql181-', 63160, [SQL176_SCHEMA, SCHEMA, DEFAULT_PRIVILEGES], async ({ admin, connectAs }) => {
  await applySql171(connectAs);
  for (const [name, text] of [['176', SQL176], ['180', SQL180], ['181', SQL181]]) {
    const error = await runAsOwner(connectAs, text);
    assert.equal(error, null, `${name}: ${error?.message}`);
  }

  // The table and the new functions are the owner's alone; the claim keeps its grant to checksops only.
  const runs = (await admin.query(`SELECT pg_catalog.pg_get_userbyid(c.relowner) AS owner, c.relrowsecurity AS rls,
    (SELECT count(*)::int FROM pg_catalog.pg_policy p WHERE p.polrelid = c.oid) AS policies,
    ARRAY(SELECT a.grantee::regrole::text FROM pg_catalog.aclexplode(c.relacl) a WHERE a.grantee <> c.relowner ORDER BY 1)::text[] AS grants
    FROM pg_catalog.pg_class c WHERE c.oid = 'public.push_outstanding_runs'::regclass`)).rows[0];
  assert.deepEqual(runs, { owner: 'checksops_admin', rls: true, policies: 0, grants: [] });
  for (const fn of [...NEW_FNS, 'public.aws_push_outbox_claim(integer)']) {
    const f = (await admin.query(`SELECT pg_catalog.pg_get_userbyid(p.proowner) AS owner,
      has_function_privilege('checksops', p.oid, 'EXECUTE') AS api, has_function_privilege('authenticated', p.oid, 'EXECUTE') AS authenticated
      FROM pg_catalog.pg_proc p WHERE p.oid = $1::regprocedure`, [fn])).rows[0];
    assert.deepEqual(f, { owner: 'checksops_admin', api: fn.includes('outbox_claim'), authenticated: false }, fn);
  }

  // A is a contractor; B a public adjuster partner; C a contractor partner whose share was revoked.
  await admin.query(`UPDATE public.tenants SET company_type = 'public_adjuster' WHERE id = '${TENANT_B}';
    INSERT INTO public.tenants (id, name) VALUES ('${TENANT_C}', 'C');
    INSERT INTO public.claims (id, org_id, policyholder_name, claim_number) VALUES
      ('${CLAIM.paidPart}', '${TENANT_A}', ' Jon   Smith ', 'CLM-1'), ('${CLAIM.recent}', '${TENANT_A}', 'Recent', 'CLM-2'),
      ('${CLAIM.paid}', '${TENANT_A}', 'Paid', 'CLM-3'), ('${CLAIM.deductibleOnly}', '${TENANT_A}', NULL, 'CLM-4'),
      ('${CLAIM.noSettlement}', '${TENANT_A}', 'Nobody', 'CLM-5'), ('${CLAIM.fromLine}', '${TENANT_A}', NULL, 'CLM-6'),
      ('${CLAIM.bare}', '${TENANT_A}', NULL, ' CLM-7 ');
    -- Expected 9,500 (10,000 RCV less 500 non-recoverable), deductible 1,000; received 5,000.
    INSERT INTO public.claim_settlements (claim_id, replacement_cost_value, non_recoverable_depreciation, deductible) VALUES
      ('${CLAIM.paidPart}', 10000, 500, 1000), ('${CLAIM.recent}', 1000, 0, 0), ('${CLAIM.paid}', 1000, 0, 0),
      ('${CLAIM.deductibleOnly}', 5000, 0, 1000), ('${CLAIM.fromLine}', 700, 0, 0);
    INSERT INTO public.check_intake_items (id, tenant_id, claim_id, amount, created_at, payee_line) VALUES
      ('${id(101)}', '${TENANT_A}', '${CLAIM.paidPart}', 3000, '${daysBefore(60)}', NULL),
      ('${id(102)}', '${TENANT_A}', '${CLAIM.paidPart}', 2000, '${daysBefore(34)}', NULL),
      ('${id(103)}', '${TENANT_A}', '${CLAIM.recent}', 100, '${daysBefore(20)}', NULL),
      ('${id(104)}', '${TENANT_A}', '${CLAIM.paid}', 1000, '${daysBefore(90)}', NULL),
      ('${id(105)}', '${TENANT_A}', '${CLAIM.deductibleOnly}', 4000, '${daysBefore(45)}', NULL),
      ('${id(106)}', '${TENANT_A}', '${CLAIM.noSettlement}', 10, '${daysBefore(45)}', NULL),
      ('${id(107)}', '${TENANT_A}', '${CLAIM.fromLine}', 200, '${daysBefore(31)}', 'PAY TO THE ORDER OF MARIA LOPEZ AND WELLS FARGO BANK NA');
    INSERT INTO public.check_payees (check_id, payee_name, payee_type) VALUES
      ('${id(105)}', 'Mortgage Co', 'mortgage'), ('${id(105)}', 'Ann Insured', 'insured');
    INSERT INTO public.shared_checks (check_id, source_tenant_id, target_tenant_id) VALUES
      ('${id(102)}', '${TENANT_A}', '${TENANT_B}'), ('${id(105)}', '${TENANT_A}', '${TENANT_B}');
    INSERT INTO public.shared_checks (check_id, source_tenant_id, target_tenant_id, revoked_at)
      VALUES ('${id(101)}', '${TENANT_A}', '${TENANT_C}', now());`);

  const customer = async (claim) => (await admin.query('SELECT public.aws_push_claim_customer($1, $2) AS n', [claim, TENANT_A])).rows[0].n;
  assert.equal(await customer(CLAIM.paidPart), 'Jon Smith');
  assert.equal(await customer(CLAIM.deductibleOnly), 'Ann Insured');
  assert.equal(await customer(CLAIM.fromLine), 'MARIA LOPEZ');
  assert.equal(await customer(CLAIM.bare), 'Claim #CLM-7');
  assert.equal(await customer(id(999)), 'Outstanding funds');

  // The first scan: Jon Smith to A (contractor, with the deductible) and B (public adjuster, without); the claim owed only
  // its deductible to A alone; MARIA LOPEZ to A. Nothing for the recent, the paid, the unsettled claim, or C (revoked).
  assert.equal(await scan(admin, NOW), 4);
  const view = (rows) => rows.map((r) => [r.claim, r.audience, r.kind, r.exclude_user_id, r.title, r.body]);
  const first = await reminders(admin);
  assert.deepEqual(view(first).sort(), [
    [CLAIM.paidPart, TENANT_A, 'money', null, 'Jon Smith', 'Outstanding $4,500.00 · 34 days'],
    [CLAIM.paidPart, TENANT_B, 'money', null, 'Jon Smith', 'Outstanding $3,500.00 · 34 days'],
    [CLAIM.deductibleOnly, TENANT_A, 'money', null, 'Ann Insured', 'Outstanding $1,000.00 · 45 days'],
    [CLAIM.fromLine, TENANT_A, 'money', null, 'MARIA LOPEZ', 'Outstanding $500.00 · 31 days'],
  ].sort());
  const jon = first.find((r) => r.claim === CLAIM.paidPart && r.audience === TENANT_A);
  assert.deepEqual(jon.data, { type: 'claim_outstanding', claim_id: CLAIM.paidPart, check_id: id(102) });
  assert.match(jon.source_event, new RegExp(`^outstanding:${TENANT_A}:\\d{20}:1$`));

  // The same period never twice: the same moment and a day later queue nothing.
  assert.equal(await scan(admin, NOW), 0);
  assert.equal(await scan(admin, daysAfter(1)), 0);
  // 27 days on (61, 72, 58 and 47 days): the next period for the first two; the claim at 58 days is still in its first
  // period; the claim that was too recent is now due.
  assert.equal(await scan(admin, daysAfter(27)), 4);
  const second = (await reminders(admin)).slice(4);
  assert.deepEqual(view(second).sort(), [
    [CLAIM.paidPart, TENANT_A, 'money', null, 'Jon Smith', 'Outstanding $4,500.00 · 61 days'],
    [CLAIM.paidPart, TENANT_B, 'money', null, 'Jon Smith', 'Outstanding $3,500.00 · 61 days'],
    [CLAIM.deductibleOnly, TENANT_A, 'money', null, 'Ann Insured', 'Outstanding $1,000.00 · 72 days'],
    [CLAIM.recent, TENANT_A, 'money', null, 'Recent', 'Outstanding $900.00 · 47 days'],
  ].sort());
  // A new check restarts the count; a payment that clears the balance stops the reminders.
  await admin.query(`INSERT INTO public.check_intake_items (id, tenant_id, claim_id, amount, created_at)
    VALUES ('${id(108)}', '${TENANT_A}', '${CLAIM.paidPart}', 100, '${daysAfter(27)}'),
           ('${id(109)}', '${TENANT_A}', '${CLAIM.fromLine}', 500, '${daysBefore(31)}')`);
  // 40 days on: only the recent claim's second period (60 days); the restarted claim is 13 days from its new check.
  assert.equal(await scan(admin, daysAfter(40)), 1);
  assert.deepEqual(view((await reminders(admin)).slice(8)), [[CLAIM.recent, TENANT_A, 'money', null, 'Recent', 'Outstanding $900.00 · 60 days']]);
  // 31 days after the new check: the new figure (4,400 / 3,400), the new count.
  assert.equal(await scan(admin, daysAfter(58)), 3);
  assert.deepEqual(view((await reminders(admin)).slice(9)).sort(), [
    [CLAIM.paidPart, TENANT_A, 'money', null, 'Jon Smith', 'Outstanding $4,400.00 · 31 days'],
    [CLAIM.paidPart, TENANT_B, 'money', null, 'Jon Smith', 'Outstanding $3,400.00 · 31 days'],
    [CLAIM.deductibleOnly, TENANT_A, 'money', null, 'Ann Insured', 'Outstanding $1,000.00 · 103 days'],
  ].sort());
  const lengths = (await admin.query(`SELECT max(length(title))::int AS t, max(length(body))::int AS b FROM ${TABLE}`)).rows[0];
  assert.ok(lengths.t <= 60 && lengths.b <= 60, JSON.stringify(lengths));

  // The sender's claim still serves checksops; at most one daily run is recorded, only from 9:00 New York time.
  await admin.query(`INSERT INTO public.device_push_tokens (user_id, platform, token)
    SELECT tu.user_id, 'ios', 'tok-' || tu.user_id FROM public.tenant_users tu`);
  const api = await connectAs('checksops');
  try {
    const claimed = await api.query('SELECT outbox_id, kind, title, body FROM public.aws_push_outbox_claim(100)');
    assert.ok(claimed.rows.length >= 1);
    assert.ok(claimed.rows.every((r) => r.kind === 'money'));
    await api.query('SELECT * FROM public.aws_push_outbox_claim(100)');
    for (const sql of ['SELECT * FROM public.push_outstanding_runs', `SELECT public.aws_push_outstanding_scan(now())`,
      'SELECT public.aws_push_outstanding_daily()', `SELECT public.aws_push_claim_customer('${CLAIM.paidPart}', '${TENANT_A}')`]) {
      await assert.rejects(api.query(sql), (e) => e.code === '42501', sql);
    }
  } finally {
    await api.end();
  }
  const ny = (await admin.query(`SELECT extract(hour FROM now() AT TIME ZONE 'America/New_York')::int AS h,
    (now() AT TIME ZONE 'America/New_York')::date::text AS d`)).rows[0];
  const ran = (await admin.query('SELECT run_date::text AS d FROM public.push_outstanding_runs')).rows;
  assert.deepEqual(ran, ny.h >= 9 ? [{ d: ny.d }] : []);

  // The file again is a no-op.
  const kept = (await admin.query(`SELECT id::text, title, body FROM ${TABLE} ORDER BY id`)).rows;
  assert.equal(await runAsOwner(connectAs, SQL181), null);
  assert.deepEqual((await admin.query(`SELECT id::text, title, body FROM ${TABLE} ORDER BY id`)).rows, kept);
  assert.deepEqual((await admin.query('SELECT run_date::text AS d FROM public.push_outstanding_runs')).rows, ran);
}));

test('PostgreSQL 16: SQL 181 refuses, creating nothing, without SQL 180 and with a push_outstanding_runs of other columns', { timeout: 600000 }, async (t) => withPg(t, 'pg-sql181-refuse-', 63260, [SQL176_SCHEMA, SCHEMA], async ({ admin, connectAs }) => {
  await applySql171(connectAs);
  assert.equal(await runAsOwner(connectAs, SQL176), null);
  const fnCount = async () => (await admin.query(`SELECT count(*)::int AS n FROM pg_catalog.pg_proc
    WHERE proname IN ('aws_push_claim_customer', 'aws_push_outstanding_scan', 'aws_push_outstanding_daily')`)).rows[0].n;
  const without = await runAsOwner(connectAs, SQL181);
  assert.equal(without?.code, '55000', without?.message);
  assert.equal(without.message, 'sql181_prerequisite_missing: public.aws_push_short_name(text), public.aws_push_insured_from_payee_line(text)');
  assert.equal(await fnCount(), 0);
  assert.equal(await runAsOwner(connectAs, SQL180), null);

  await admin.query('CREATE TABLE public.push_outstanding_runs (run_date date PRIMARY KEY)');
  const other = await runAsOwner(connectAs, SQL181);
  assert.equal(other?.code, '55000', other?.message);
  assert.equal(other.message, 'sql181_unexpected_table: public.push_outstanding_runs has columns {run_date}');
  assert.equal(await fnCount(), 0);
  await admin.query('DROP TABLE public.push_outstanding_runs');

  await admin.query('ALTER TABLE public.tenants RENAME COLUMN company_type TO ct_sql181_test');
  try {
    const missing = await runAsOwner(connectAs, SQL181);
    assert.equal(missing?.message, 'sql181_prerequisite_missing: tenants.company_type');
    assert.equal(await fnCount(), 0);
  } finally {
    await admin.query('ALTER TABLE public.tenants RENAME COLUMN ct_sql181_test TO company_type');
  }
  assert.equal(await runAsOwner(connectAs, SQL181), null);
  assert.equal(await fnCount(), 3);
}));
