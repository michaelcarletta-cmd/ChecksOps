/**
 * SQL 191 (aws/workflows/sql/191_push_outstanding_from_deposit.sql) on PostgreSQL 16, applied by the non-superuser
 * checksops_admin login after SQL 171, SQL 176, SQL 180 and SQL 181 (each from its own file). Owner 2026-12-13: the 30 days
 * of an outstanding-funds reminder start when a check is deposited, not when it was issued or uploaded.
 *
 *   - aws_push_outstanding_scan(now) counts from the claim's newest deposit: check_intake_items.deposited_at, else the
 *     deposit item's cleared_at; an old upload deposited recently waits 30 days from the deposit; a claim with no
 *     deposited check is never reminded; a newer check not deposited yet does not restart the count, its deposit does;
 *   - a claim SQL 181 already reminded (from its upload date) is not reminded again within 29 days;
 *   - the function keeps its owner and stays closed to checksops and authenticated;
 *   - the file again is a no-op; it refuses (55000), changing nothing, without SQL 181 or without deposit_items.cleared_at.
 *
 * Run: node --test aws/tests/sql191-push-outstanding-from-deposit-pg.test.mjs (needs PostgreSQL 16, a non-root user).
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { TENANT_A, pgSkipReason, releaseFixture } from './helpers/release-sql-pg.mjs';
import { SQL176_SCHEMA, applySql171 } from './helpers/sql176-push-schema.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '../..');
const sqlFile = (name) => fs.readFileSync(path.join(ROOT, 'aws/workflows/sql', name), 'utf8');
const SQL176 = sqlFile('176_push_notification_outbox.sql');
const SQL180 = sqlFile('180_push_notification_names.sql');
const SQL181 = sqlFile('181_push_outstanding_reminders.sql');
const SQL191 = sqlFile('191_push_outstanding_from_deposit.sql');
const TABLE = 'public.push_outbox';

/** What SQL 180, SQL 181 and SQL 191 read beyond SQL 176's fixture (types as supabase/migrations created them). */
const SCHEMA = `
ALTER TABLE public.tenants ADD COLUMN IF NOT EXISTS company_type text NOT NULL DEFAULT 'contractor'
  CHECK (company_type IN ('contractor', 'public_adjuster'));
ALTER TABLE public.claims ADD COLUMN IF NOT EXISTS policyholder_name text, ADD COLUMN IF NOT EXISTS claim_number text;
ALTER TABLE public.check_intake_items ADD COLUMN IF NOT EXISTS payee_line text,
  ADD COLUMN IF NOT EXISTS created_at timestamptz DEFAULT now(), ADD COLUMN IF NOT EXISTS deposited_at timestamptz;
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
ALTER TABLE public.deposit_items ADD COLUMN IF NOT EXISTS cleared_at timestamptz;
ALTER TABLE public.check_payees ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.moov_invoices ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.claims ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.claim_settlements ENABLE ROW LEVEL SECURITY;
`;

const DEFAULT_PRIVILEGES = 'ALTER DEFAULT PRIVILEGES FOR ROLE checksops_admin IN SCHEMA public GRANT ALL ON TABLES TO checksops, authenticated;';

const NOW = '2027-03-01T15:00:00Z';
const daysBefore = (days) => new Date(Date.parse(NOW) - days * 86400000).toISOString();
const daysAfter = (days) => new Date(Date.parse(NOW) + days * 86400000).toISOString();
const id = (n) => `c1910000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const CLAIM = { lateDeposit: id(1), never: id(2), manual: id(3), reminded: id(4) };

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

const reminders = async (admin) => (await admin.query(`SELECT source_id::text AS claim, audience, title, body, source_event
  FROM ${TABLE} WHERE source_table = 'claims' ORDER BY created_at, source_id, audience`)).rows;
/** One scan at the simulated time; the rows it queued are stamped with that time, as the daily run would have made them. */
const scan = async (admin, at) => {
  const n = (await admin.query('SELECT public.aws_push_outstanding_scan($1::timestamptz) AS n', [at])).rows[0].n;
  await admin.query(`UPDATE ${TABLE} SET created_at = $1::timestamptz
    WHERE created_at BETWEEN now() - interval '1 hour' AND clock_timestamp()`, [at]);
  return n;
};
const view = (rows) => rows.map((r) => [r.claim, r.title, r.body]).sort();

test('PostgreSQL 16: SQL 191 after SQL 181: the outstanding reminder counts 30 days from the deposit; no deposit, no reminder; no repeat of a SQL 181 reminder; the file again is a no-op', { timeout: 600000 }, async (t) => withPg(t, 'pg-sql191-', 63191, [SQL176_SCHEMA, SCHEMA, DEFAULT_PRIVILEGES], async ({ admin, connectAs }) => {
  await applySql171(connectAs);
  for (const [name, text] of [['176', SQL176], ['180', SQL180], ['181', SQL181]]) {
    const error = await runAsOwner(connectAs, text);
    assert.equal(error, null, `${name}: ${error?.message}`);
  }

  // Each claim expects 1,000 and has received 100 (A is a contractor, no deductible): $900.00 outstanding.
  await admin.query(`INSERT INTO public.claims (id, org_id, policyholder_name, claim_number) VALUES
      ('${CLAIM.lateDeposit}', '${TENANT_A}', 'Late Deposit', 'CLM-1'), ('${CLAIM.never}', '${TENANT_A}', 'Never Deposited', 'CLM-2'),
      ('${CLAIM.manual}', '${TENANT_A}', 'Manual Branch', 'CLM-3'), ('${CLAIM.reminded}', '${TENANT_A}', 'Already Reminded', 'CLM-4');
    INSERT INTO public.claim_settlements (claim_id, replacement_cost_value) VALUES
      ('${CLAIM.lateDeposit}', 1000), ('${CLAIM.never}', 1000), ('${CLAIM.manual}', 1000), ('${CLAIM.reminded}', 1000);
    INSERT INTO public.check_intake_items (id, tenant_id, claim_id, amount, created_at, deposited_at) VALUES
      ('${id(101)}', '${TENANT_A}', '${CLAIM.lateDeposit}', 100, '${daysBefore(60)}', '${daysBefore(10)}'),
      ('${id(102)}', '${TENANT_A}', '${CLAIM.never}', 100, '${daysBefore(50)}', NULL),
      ('${id(103)}', '${TENANT_A}', '${CLAIM.manual}', 100, '${daysBefore(70)}', NULL),
      ('${id(104)}', '${TENANT_A}', '${CLAIM.reminded}', 100, '${daysBefore(45)}', '${daysBefore(40)}');
    INSERT INTO public.deposit_items (id, check_id, amount, cleared_at) VALUES (gen_random_uuid(), '${id(103)}', 100, '${daysBefore(35)}');`);

  // Under SQL 181 (upload dates), five days ago: every claim was due, the never-deposited one included.
  assert.equal(await scan(admin, daysBefore(5)), 4);
  const old = await reminders(admin);
  assert.deepEqual(view(old), [
    [CLAIM.lateDeposit, 'Late Deposit', 'Outstanding $900.00 · 55 days'],
    [CLAIM.never, 'Never Deposited', 'Outstanding $900.00 · 45 days'],
    [CLAIM.manual, 'Manual Branch', 'Outstanding $900.00 · 65 days'],
    [CLAIM.reminded, 'Already Reminded', 'Outstanding $900.00 · 40 days'],
  ].sort());
  await admin.query(`DELETE FROM ${TABLE} WHERE source_id IN ('${CLAIM.lateDeposit}', '${CLAIM.never}', '${CLAIM.manual}')`);

  assert.equal(await runAsOwner(connectAs, SQL191), null);
  const fn = (await admin.query(`SELECT pg_catalog.pg_get_userbyid(p.proowner) AS owner,
    has_function_privilege('checksops', p.oid, 'EXECUTE') AS api, has_function_privilege('authenticated', p.oid, 'EXECUTE') AS authenticated,
    obj_description(p.oid, 'pg_proc') AS comment
    FROM pg_catalog.pg_proc p WHERE p.oid = 'public.aws_push_outstanding_scan(timestamp with time zone)'::regprocedure`)).rows[0];
  assert.deepEqual({ ...fn, comment: fn.comment.startsWith('SQL 181, SQL 191:') }, { owner: 'checksops_admin', api: false, authenticated: false, comment: true });

  // Now: only the manual branch deposit (35 days, its deposit item's cleared_at). The late deposit is 10 days from its
  // deposit, the never-deposited claim has no clock, and the claim SQL 181 reminded five days ago is not told again.
  assert.equal(await scan(admin, NOW), 1);
  let rows = (await reminders(admin)).filter((r) => !old.some((o) => o.source_event === r.source_event && o.claim === r.claim));
  assert.deepEqual(view(rows), [[CLAIM.manual, 'Manual Branch', 'Outstanding $900.00 · 35 days']]);
  assert.match(rows[0].source_event, new RegExp(`^outstanding:${TENANT_A}:\\d{20}:1$`));
  assert.equal(await scan(admin, NOW), 0);

  // A newer check that is not deposited yet does not restart the late deposit's count.
  await admin.query(`INSERT INTO public.check_intake_items (id, tenant_id, claim_id, amount, created_at)
    VALUES ('${id(105)}', '${TENANT_A}', '${CLAIM.lateDeposit}', 50, '${daysAfter(5)}')`);
  // 21 days on: the late deposit's first period (31 days from its deposit; $850.00 after the new check). The claim SQL 181
  // reminded 26 days ago is still within 29 days; the never-deposited claim still has no clock.
  assert.equal(await scan(admin, daysAfter(21)), 1);
  rows = (await reminders(admin)).slice(-1);
  assert.deepEqual(view(rows), [[CLAIM.lateDeposit, 'Late Deposit', 'Outstanding $850.00 · 31 days']]);
  // 25 days on (30 days after SQL 181's reminder): the already reminded claim's next period, 65 days from its deposit.
  assert.equal(await scan(admin, daysAfter(25)), 1);
  assert.deepEqual(view((await reminders(admin)).slice(-1)), [[CLAIM.reminded, 'Already Reminded', 'Outstanding $900.00 · 65 days']]);

  // The manual deposit's second period (60 days) began on day 25, but it was reminded on day 0: it waits for day 29.
  assert.equal(await scan(admin, daysAfter(28)), 0);
  assert.equal(await scan(admin, daysAfter(29)), 1);
  assert.deepEqual(view((await reminders(admin)).slice(-1)), [[CLAIM.manual, 'Manual Branch', 'Outstanding $900.00 · 64 days']]);

  // The newer check's deposit restarts the late deposit's count: nothing 22 days after it, its first period at 31 days
  // (with the other two claims' third periods, each more than 29 days after their last reminder).
  await admin.query(`UPDATE public.check_intake_items SET deposited_at = '${daysAfter(30)}' WHERE id = '${id(105)}'`);
  assert.equal(await scan(admin, daysAfter(52)), 0);
  assert.equal(await scan(admin, daysAfter(61)), 3);
  assert.deepEqual(view((await reminders(admin)).slice(-3)), [
    [CLAIM.lateDeposit, 'Late Deposit', 'Outstanding $850.00 · 31 days'],
    [CLAIM.manual, 'Manual Branch', 'Outstanding $900.00 · 96 days'],
    [CLAIM.reminded, 'Already Reminded', 'Outstanding $900.00 · 101 days'],
  ].sort());
  assert.equal((await reminders(admin)).filter((r) => r.claim === CLAIM.never).length, 0);

  // checksops still cannot run it; the file again is a no-op.
  const api = await connectAs('checksops');
  try {
    await assert.rejects(api.query('SELECT public.aws_push_outstanding_scan(now())'), (e) => e.code === '42501');
  } finally {
    await api.end();
  }
  const kept = (await admin.query(`SELECT id::text, title, body FROM ${TABLE} ORDER BY id`)).rows;
  assert.equal(await runAsOwner(connectAs, SQL191), null);
  assert.deepEqual((await admin.query(`SELECT id::text, title, body FROM ${TABLE} ORDER BY id`)).rows, kept);
}));

test('PostgreSQL 16: SQL 191 refuses, changing nothing, without SQL 181 and without deposit_items.cleared_at', { timeout: 600000 }, async (t) => withPg(t, 'pg-sql191-refuse-', 63291, [SQL176_SCHEMA, SCHEMA], async ({ admin, connectAs }) => {
  await applySql171(connectAs);
  assert.equal(await runAsOwner(connectAs, SQL176), null);
  assert.equal(await runAsOwner(connectAs, SQL180), null);
  const scanDef = async () => (await admin.query(`SELECT coalesce((SELECT pg_get_functiondef(p.oid) FROM pg_catalog.pg_proc p
    WHERE p.proname = 'aws_push_outstanding_scan'), '') AS d`)).rows[0].d;

  const without = await runAsOwner(connectAs, SQL191);
  assert.equal(without?.code, '55000', without?.message);
  assert.equal(without.message, 'sql191_prerequisite_missing: public.push_outstanding_runs (SQL 181), public.aws_push_outstanding_scan(timestamp with time zone), public.aws_push_outstanding_daily(), public.aws_push_claim_customer(uuid, uuid)');
  assert.equal(await scanDef(), '');

  assert.equal(await runAsOwner(connectAs, SQL181), null);
  const before = await scanDef();
  assert.match(before, /max\(c\.created_at\) AS last_at/);
  await admin.query('ALTER TABLE public.deposit_items RENAME COLUMN cleared_at TO ca_sql191_test');
  try {
    const missing = await runAsOwner(connectAs, SQL191);
    assert.equal(missing?.code, '55000', missing?.message);
    assert.equal(missing.message, 'sql191_prerequisite_missing: deposit_items.cleared_at');
    assert.equal(await scanDef(), before);
  } finally {
    await admin.query('ALTER TABLE public.deposit_items RENAME COLUMN ca_sql191_test TO cleared_at');
  }
  assert.equal(await runAsOwner(connectAs, SQL191), null);
  assert.match(await scanDef(), /max\(COALESCE\(c\.deposited_at, di\.cleared_at\)\) AS last_at/);
}));
