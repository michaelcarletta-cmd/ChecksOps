/**
 * SQL 197 (aws/workflows/sql/197_auto_payout_deposit_age_fallback.sql) on PostgreSQL 16, through its production tool,
 * the owner the non-superuser checksops_admin login (production's admin login, which applies the file). 2026-12-17:
 * SQL 196's job pays an armed check only once its deposit reads cleared; asked what the backup should be, the owner
 * chose "Automatic after X days", with X "4 business days". SQL 97, SQL 106 and SQL 196, the real files, are applied as
 * the owner first; the claim is called as checksops with no signed-in user, as the job calls it, in a session whose
 * time zone is not UTC (the count must not depend on it).
 *
 *   - one apply through the production tool reaches the intended fingerprint from SQL 196's claim; the claim keeps
 *     SQL 196's attributes and grants;
 *   - accepted by Check Alt means a deposit row of the check's own company with status submitted (any letter case),
 *     Check Alt's reference and submitted_at set; the count starts at the later of submitted_at and approved_at, on the
 *     latest such row; business days are Monday to Friday UTC dates after that date, up to and including the run's date,
 *     no holiday calendar: accepted Monday is paid Friday (not Thursday 23:59:59), accepted Friday or Saturday is paid
 *     the next Thursday, accepted Monday 03:00 UTC (Sunday evening in the US) counts from that Monday's UTC date;
 *   - never paid on the fallback: a check with a returned or rejected deposit row (any company, any letter case), a
 *     pending_approval, error or other-company row, a submitted row without a reference or without submitted_at;
 *   - a cleared deposit is still paid at once, with SQL 196's audit row (also when a submitted row is there too); a
 *     fallback claim writes its own audit row (reason deposit_age_fallback, accepted_at, business_days, source sql197);
 *   - SQL 196's guards hold on the fallback: a check not in the Deposited stage goes stale (check_not_payable), one a
 *     payment was sent from goes stale (prior_payout); a claimed check is not returned again;
 *   - refused (55000) without SQL 196 (and the engine's predecessor check), without checkalt_deposits.approved_at
 *     (sql197_prerequisite_missing) and when the applying login cannot read past row security
 *     (sql197_definer_cannot_read), SQL 196's claim unchanged each time.
 *
 * Run: node --test aws/tests/sql197-auto-payout-deposit-age-fallback-pg.test.mjs (needs PostgreSQL 16; as root the PG
 * helpers run the server as the ubuntu account).
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  executeReleaseProductionApply,
  inspectReleaseProduction,
  loadReleaseProductionPin,
} from '../../scripts/deployment-guard/lib/release-sql-production-apply.mjs';
import { releaseFunctionDefinitions, releaseIntendedState, releaseStateHash } from '../../scripts/deployment-guard/lib/release-sql-state.mjs';
import { MEMBER_A, TENANT_A, TENANT_B, pgSkipReason, releaseFixture } from './helpers/release-sql-pg.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '../..');
const KEY = 'sql197';
const CLAIM = 'public.aws_auto_payouts_claim(timestamp with time zone, integer, uuid[])';
const STAGING_REF = 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/0000000000';
const PIN = loadReleaseProductionPin(KEY, ROOT);
const SQL196_PIN = loadReleaseProductionPin('sql196', ROOT);
const TEXT = fs.readFileSync(path.join(ROOT, PIN.filename), 'utf8');
const SQL196 = fs.readFileSync(path.join(ROOT, SQL196_PIN.filename), 'utf8');
const SQL97 = fs.readFileSync(path.join(ROOT, 'aws/workflows/sql/97_financial_stepup_log_server_writer.sql'), 'utf8');
const SQL106 = fs.readFileSync(path.join(ROOT, 'aws/workflows/sql/106_financial_stepup_log_append_only.sql'), 'utf8');
/** The pre-state: SQL 196's claim (derived from SQL 196's bytes). */
const PRE = releaseStateHash(KEY, { functions: { [CLAIM]: releaseIntendedState('sql196', SQL196).functions[CLAIM] } });
const OLD_CLAIM = releaseFunctionDefinitions(SQL196).aws_auto_payouts_claim.prosrc;
const NEW_CLAIM = releaseFunctionDefinitions(TEXT).aws_auto_payouts_claim.prosrc;
const FALLBACK = 'Automatic payout started: 4 business days passed since Check Alt accepted the deposit';
const CLEARED = 'Automatic payout started: the deposit cleared';

/**
 * The checks of this file, all tenant A, $100.00 each with one $10.00 flat stakeholder (synthetic ids):
 *   mon  accepted Monday 2026-12-07 15:00 UTC              -> paid Friday 2026-12-11 00:00 UTC
 *   fri  accepted Friday 2026-12-11 22:00 UTC              -> paid Thursday 2026-12-17
 *   sat  accepted Saturday 2026-12-12 10:00 UTC            -> paid Thursday 2026-12-17
 *   appr submitted Monday, approved Wednesday 2026-12-09   -> paid Tuesday 2026-12-15
 *   utc  accepted 2026-12-08 03:00 UTC (Monday evening US) -> paid Monday 2026-12-14 (not Friday)
 *   resub accepted Monday, accepted again Thursday 2026-12-10 (the latest counts) -> paid Wednesday 2026-12-16
 *   lower 'Submitted' in another letter case, Monday       -> paid Friday
 *   clr  cleared, no submitted row                         -> paid at the first run, SQL 196's audit row
 *   both cleared and submitted Thursday                    -> paid at the first run, SQL 196's audit row
 *   rej / ret  accepted Monday, then a rejected / 'Returned' row -> never
 *   pend pending_approval / err error / oth another company's submitted row / noref no reference / nosub no
 *        submitted_at, all Monday                          -> never
 *   stage accepted Monday, check not in the Deposited stage -> stale check_not_payable on Friday
 *   paid accepted Monday, a payment sent after the turn-on -> stale prior_payout on Friday
 */
const NAMES = ['mon', 'fri', 'sat', 'appr', 'utc', 'resub', 'lower', 'clr', 'both', 'rej', 'ret', 'pend', 'err', 'oth', 'noref', 'nosub', 'stage', 'paid'];
const CHECK = Object.freeze(Object.fromEntries(NAMES.map((name, i) => [name, `c1970000-0000-4000-8000-0000000c${String(i + 1).padStart(4, '0')}`])));
const LINK = Object.freeze(Object.fromEntries(NAMES.map((name, i) => [name, `c1970000-0000-4000-8000-0000000d${String(i + 1).padStart(4, '0')}`])));
const ACCOUNT_A = 'c1970000-0000-4000-8000-0000000acc0a';
const NAME_OF = Object.freeze(Object.fromEntries(Object.entries(CHECK).map(([name, id]) => [id, name])));
/** Deposit rows: [check, tenant, status, checkalt_reference, submitted_at, approved_at]. */
const MON = '2026-12-07T15:00:00Z';
const DEPOSITS = [
  ['mon', 'a', 'submitted', true, MON, null],
  ['fri', 'a', 'submitted', true, '2026-12-11T22:00:00Z', null],
  ['sat', 'a', 'submitted', true, '2026-12-12T10:00:00Z', null],
  ['appr', 'a', 'submitted', true, MON, '2026-12-09T16:00:00Z'],
  ['utc', 'a', 'submitted', true, '2026-12-08T03:00:00Z', null],
  ['resub', 'a', 'submitted', true, MON, null],
  ['resub', 'a', 'submitted', true, '2026-12-10T12:00:00Z', null],
  ['lower', 'a', 'Submitted', true, MON, null],
  ['clr', 'a', 'cleared', true, MON, null],
  ['both', 'a', 'submitted', true, '2026-12-10T12:00:00Z', null],
  ['both', 'a', 'cleared', true, '2026-12-10T12:00:00Z', null],
  ['rej', 'a', 'submitted', true, MON, null],
  ['rej', 'a', 'rejected', false, null, null],
  ['ret', 'a', 'submitted', true, MON, null],
  ['ret', 'b', 'Returned', true, MON, null],
  ['pend', 'a', 'pending_approval', true, MON, null],
  ['err', 'a', 'error', true, MON, null],
  ['oth', 'b', 'submitted', true, MON, null],
  ['noref', 'a', 'submitted', false, MON, null],
  ['nosub', 'a', 'submitted', true, null, null],
  ['stage', 'a', 'submitted', true, MON, null],
  ['paid', 'a', 'submitted', true, MON, null],
];

/**
 * What SQL 196 and SQL 197 read beyond the release fixture: SQL 196's schema (as aws/tests/sql196-check-auto-payouts-pg
 * .test.mjs builds it) with Check Alt's reference and approval time on the deposits, row security on. Run as the
 * superuser before the handover to checksops_admin.
 */
const BASE_SCHEMA = `
GRANT UPDATE, DELETE ON TABLE public.financial_stepup_log TO checksops;
DO $stage$ BEGIN
  IF pg_catalog.to_regtype('public.check_stage') IS NULL THEN
    CREATE TYPE public.check_stage AS ENUM ('review', 'loss_draft', 'endorsing', 'ready_for_deposit', 'deposited',
      'returned', 'funds_released', 'disbursed_externally');
  END IF;
END $stage$;
ALTER TABLE public.check_intake_items ADD COLUMN IF NOT EXISTS amount numeric(12,2),
  ADD COLUMN IF NOT EXISTS status text, ADD COLUMN IF NOT EXISTS check_stage public.check_stage;
CREATE TABLE IF NOT EXISTS public.payment_transfers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id uuid NOT NULL, provider text NOT NULL DEFAULT 'moov',
  environment text NOT NULL DEFAULT 'sandbox', status text NOT NULL DEFAULT 'draft', idempotency_key text,
  amount_cents bigint NOT NULL, check_id uuid, leg_role text, created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT payment_transfers_amount_positive CHECK (amount_cents > 0));
ALTER TABLE public.payment_transfers ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.check_stakeholders
  ADD COLUMN IF NOT EXISTS fee_type text CONSTRAINT check_stakeholders_fee_type_check
    CHECK (fee_type IN ('percent', 'flat')),
  ADD COLUMN IF NOT EXISTS fee_percent numeric(7,4) CONSTRAINT check_stakeholders_fee_percent_check
    CHECK (fee_percent >= 0 AND fee_percent <= 100),
  ADD COLUMN IF NOT EXISTS fee_amount numeric(12,2) CONSTRAINT check_stakeholders_fee_amount_check
    CHECK (fee_amount >= 0);
CREATE TABLE public.checkalt_deposits (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), check_intake_item_id uuid, tenant_id uuid,
  checkalt_reference text UNIQUE, status text NOT NULL DEFAULT 'pending', submitted_at timestamptz,
  approved_at timestamptz, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE public.check_audit_log (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), check_id uuid NOT NULL, event_type text NOT NULL,
  event_description text, event_data jsonb DEFAULT '{}'::jsonb, actor_id uuid, tenant_id uuid,
  created_at timestamptz DEFAULT now());
ALTER TABLE public.checkalt_deposits ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.check_audit_log ENABLE ROW LEVEL SECURITY;
`;
/** The checks, the stakeholder links, and the deposit rows; every check in the Deposited stage but `stage`. */
const ROWS = `
INSERT INTO public.stakeholder_accounts (id, tenant_id, name) VALUES ('${ACCOUNT_A}', '${TENANT_A}', 'One');
INSERT INTO public.check_intake_items (id, tenant_id, amount, check_stage, status) VALUES
  ${NAMES.map((name) => `('${CHECK[name]}', '${TENANT_A}', 100.00, '${name === 'stage' ? 'ready_for_deposit' : 'deposited'}', '${name === 'stage' ? 'ready_for_deposit' : 'deposited'}')`).join(',\n  ')};
INSERT INTO public.check_stakeholders (id, check_intake_item_id, stakeholder_account_id, tenant_id, fee_type, fee_percent, fee_amount) VALUES
  ${NAMES.map((name) => `('${LINK[name]}', '${CHECK[name]}', '${ACCOUNT_A}', '${TENANT_A}', 'flat', NULL, 10.00)`).join(',\n  ')};
INSERT INTO public.checkalt_deposits (check_intake_item_id, tenant_id, status, checkalt_reference, submitted_at, approved_at) VALUES
  ${DEPOSITS.map(([name, tenant, status, ref, submitted, approved], i) => `('${CHECK[name]}', '${tenant === 'a' ? TENANT_A : TENANT_B}', '${status}', ${ref ? `'test-ref-${i + 1}'` : 'NULL'}, ${submitted ? `'${submitted}'` : 'NULL'}, ${approved ? `'${approved}'` : 'NULL'})`).join(',\n  ')};
`;
const DEFAULT_PRIVILEGES = 'ALTER DEFAULT PRIVILEGES FOR ROLE checksops_admin IN SCHEMA public GRANT ALL ON TABLES TO checksops, authenticated;';

const authorized = (pin, live) => Object.freeze({
  ...pin,
  authorization: 'Owner approved test fixture',
  execute: true,
  expected_live_definition_sha256: live,
  staging_acceptance: { ok: true, reference: STAGING_REF, basis: 'test fixture' },
});
function manifest(pin) {
  const live = pin.expected_live_definition_sha256;
  const fingerprint = { sql: live };
  const workstream = `prod-${pin.migration}-pg-test`;
  return {
    workstream_id: workstream,
    branch: 'main',
    commit: 'a'.repeat(40),
    operator: 'owner',
    target_environment: 'production',
    target_component: 'production-sql',
    deployment_type: 'sql-apply',
    owned_components: [pin.filename],
    filename: pin.filename,
    migration_id: pin.migration_id,
    source_sha256: pin.source_sha256,
    expected_live_definition_sha256: live,
    intended_replacement_sha256: pin.intended_replacement_sha256,
    live_definition_sha256: live,
    preflight_live_fingerprint: fingerprint,
    production_fingerprint: fingerprint,
    immediately_before_fingerprint: fingerprint,
    staging_acceptance: pin.staging_acceptance,
    approval: { approved: true, workstream_id: workstream },
    authorization_phrase: pin.authorization_phrase,
    one_use_id: `${pin.migration}-prod-${process.pid}-${Math.random().toString(16).slice(2)}`,
    build_timestamp: '2026-12-17T20:00:00.000Z',
  };
}
const consumedPath = () => path.join(os.tmpdir(), `sql197-pg-consumed-${process.pid}-${Math.random().toString(16).slice(2)}.json`);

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

/** SQL texts as the owner, in order; returns { error }. */
async function runAsOwner(connectAs, ...texts) {
  const owner = await connectAs('checksops_admin');
  try {
    for (const text of texts) await owner.query(text);
    return { error: null };
  } catch (error) {
    return { error };
  } finally {
    await owner.end();
  }
}
const claimBody = async (admin) => (await admin.query('SELECT p.prosrc FROM pg_catalog.pg_proc p WHERE p.oid = pg_catalog.to_regprocedure($1)', [CLAIM])).rows[0]?.prosrc ?? null;

/** A fresh payout.auto_arm step-up as the server writes it (SQL 97: app.stepup_writer set in the transaction). */
async function stepUp(admin, user) {
  await admin.query('BEGIN');
  try {
    await admin.query("SELECT set_config('app.stepup_writer', '1', true)");
    const { rows } = await admin.query(`INSERT INTO public.financial_stepup_log (user_id, tenant_id, action_key, factor_type, succeeded, metadata, created_at)
      VALUES ($1, $2, 'payout.auto_arm', 'totp', true, $3::jsonb, clock_timestamp() - make_interval(secs => 5)) RETURNING id::text`,
    [user, TENANT_A, JSON.stringify({ source: 'app_financial_totp', login_session: 'c1970000-sub:jti:c1970000-origin' })]);
    await admin.query('COMMIT');
    return rows[0].id;
  } catch (error) {
    await admin.query('ROLLBACK');
    throw error;
  }
}

test('PostgreSQL 16: SQL 197 through its production tool: an armed check is paid 4 business days (Monday to Friday UTC, no holidays) after Check Alt accepted its deposit unless it came back returned or rejected; cleared still pays at once with SQL 196\'s audit row; SQL 196\'s guards hold', { timeout: 600000 }, async (t) => withPg(t, 'pg-sql197-', 63000, [BASE_SCHEMA, ROWS], async ({ admin, connectAs }) => {
  const connect = () => connectAs('checksops_admin');
  assert.equal((await runAsOwner(connectAs, DEFAULT_PRIVILEGES, SQL106, SQL97, SQL196)).error, null);
  const s = (await inspectReleaseProduction(KEY, { connect, pin: PIN, root: ROOT })).details;
  assert.deepEqual(s.precondition_failures, [], JSON.stringify(s.release_sql_inspect));
  assert.deepEqual(s.release_sql_inspect.prerequisites_missing, []);
  assert.deepEqual(s.predecessors, { sql196: true });
  assert.equal(s.already_applied, false);
  assert.equal(s.live_definition_sha256, PRE);
  assert.equal(await claimBody(admin), OLD_CLAIM);

  // Arm every check (a member, a fresh step-up each), then the payment on `paid` (sent after the turn-on).
  const api = await connectAs('checksops');
  const as = async (user, sql, params = [], timeZone = null) => {
    await api.query('BEGIN');
    try {
      if (user) await api.query("SELECT set_config('request.app_user_id', $1, true)", [user]);
      if (timeZone) await api.query("SELECT set_config('TimeZone', $1, true)", [timeZone]);
      const res = await api.query(sql, params);
      await api.query('COMMIT');
      return res.rows;
    } catch (error) {
      await api.query('ROLLBACK');
      throw error;
    }
  };
  try {
    for (const name of NAMES) {
      const stepup = await stepUp(admin, MEMBER_A);
      const [{ result }] = await as(MEMBER_A, 'SELECT public.aws_set_check_auto_payout($1, true, $2) AS result', [CHECK[name], stepup]);
      assert.equal(result.status, 'armed', `${name}: ${JSON.stringify(result)}`);
    }
    await admin.query(`INSERT INTO public.payment_transfers (tenant_id, status, amount_cents, check_id) VALUES ($1, 'completed', 1000, $2)`, [TENANT_A, CHECK.paid]);

    const pin = authorized(PIN, PRE);
    const applied = await executeReleaseProductionApply(KEY, manifest(pin), { root: ROOT, pin, connect, consumedPath: consumedPath() });
    assert.equal(applied.ok, true, JSON.stringify(applied));
    assert.equal(applied.details.receipt.before_hash, PRE);
    assert.equal(applied.details.receipt.after_hash, PIN.intended_replacement_sha256);
    assert.equal(await claimBody(admin), NEW_CLAIM);
    const f = (await admin.query(`SELECT pg_catalog.pg_get_userbyid(p.proowner) AS owner, p.prosecdef AS definer, p.proconfig::text[] AS config,
      ARRAY(SELECT CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE a.grantee::regrole::text END FROM pg_catalog.aclexplode(p.proacl) a ORDER BY 1)::text[] AS grantees
      FROM pg_catalog.pg_proc p WHERE p.oid = $1::regprocedure`, [CLAIM])).rows[0];
    assert.deepEqual(f, { owner: 'checksops_admin', definer: true, config: ['search_path=public', 'row_security=off'], grantees: ['checksops', 'checksops_admin'] });
    // No row changed at the apply.
    assert.deepEqual((await admin.query('SELECT DISTINCT status FROM public.check_auto_payouts')).rows, [{ status: 'armed' }]);

    // The job's run: no signed-in user; a session in UTC+14 must count the same.
    const claim = async (at) => (await as(null, 'SELECT check_id::text FROM public.aws_auto_payouts_claim($1, NULL, $2::uuid[])', [at, [TENANT_A]], 'Pacific/Kiritimati'))
      .map((r) => NAME_OF[r.check_id]).sort();
    const status = async () => Object.fromEntries((await admin.query('SELECT check_id::text, status, last_error FROM public.check_auto_payouts')).rows
      .map((r) => [NAME_OF[r.check_id], r.last_error ? `${r.status} ${r.last_error}` : r.status]));

    // Thursday 23:59:59 UTC: 3 business days since Monday; only the cleared deposits are paid.
    assert.deepEqual(await claim('2026-12-10T23:59:59Z'), ['both', 'clr']);
    // Friday 00:00 UTC: Monday's acceptances reach 4; the check not in the Deposited stage and the check paid from
    // already go stale, as in SQL 196.
    assert.deepEqual(await claim('2026-12-11T00:00:00Z'), ['lower', 'mon']);
    const friday = await status();
    assert.equal(friday.stage, 'stale check_not_payable');
    assert.equal(friday.paid, 'stale prior_payout');
    // Monday 2026-12-14: accepted 2026-12-08 03:00 UTC counts from Tuesday's UTC date (Wed, Thu, Fri, Mon).
    assert.deepEqual(await claim('2026-12-14T00:00:00Z'), ['utc']);
    // Tuesday: approved Wednesday counts from Wednesday (Thu, Fri, Mon, Tue).
    assert.deepEqual(await claim('2026-12-15T00:00:00Z'), ['appr']);
    // Wednesday 23:59:59: accepted again Thursday is paid (Fri, Mon, Tue, Wed); Friday's and Saturday's have 3.
    assert.deepEqual(await claim('2026-12-16T23:59:59Z'), ['resub']);
    // Thursday 2026-12-17: Friday's and Saturday's acceptances reach 4.
    assert.deepEqual(await claim('2026-12-17T00:00:00Z'), ['fri', 'sat']);
    // Weeks later: a deposit that came back, was never accepted by Check Alt or is another company's is never paid on
    // the fallback; a claimed check is not returned again.
    assert.deepEqual(await claim('2027-01-31T00:00:00Z'), []);
    const end = await status();
    for (const name of ['rej', 'ret', 'pend', 'err', 'oth', 'noref', 'nosub']) assert.equal(end[name], 'armed', name);
    for (const name of ['mon', 'fri', 'sat', 'appr', 'utc', 'resub', 'lower', 'clr', 'both']) assert.equal(end[name], 'claimed', name);

    // The audit rows: SQL 196's for a cleared deposit, the fallback's own otherwise.
    const audit = Object.fromEntries((await admin.query(`SELECT check_id::text, event_description, event_data FROM public.check_audit_log
      WHERE event_type = 'auto_payout_claimed'`)).rows.map((r) => [NAME_OF[r.check_id], r]));
    for (const name of ['clr', 'both']) {
      assert.equal(audit[name].event_description, CLEARED, name);
      assert.equal(audit[name].event_data.source, 'sql196', name);
      assert.equal(audit[name].event_data.reason, undefined, name);
    }
    const accepted = { mon: MON, fri: '2026-12-11T22:00:00Z', sat: '2026-12-12T10:00:00Z', appr: '2026-12-09T16:00:00Z', utc: '2026-12-08T03:00:00Z',
      resub: '2026-12-10T12:00:00Z', lower: MON };
    for (const [name, at] of Object.entries(accepted)) {
      const row = audit[name];
      assert.equal(row.event_description, FALLBACK, name);
      assert.equal(row.event_data.reason, 'deposit_age_fallback', name);
      assert.equal(row.event_data.source, 'sql197', name);
      assert.equal(row.event_data.business_days, 4, name);
      assert.equal(row.event_data.total_cents, 1000, name);
      assert.equal(row.event_data.automatic, true, name);
      assert.equal(Date.parse(row.event_data.accepted_at), Date.parse(at), name);
    }
    assert.equal(Object.keys(audit).length, 9);
  } finally {
    await api.end();
  }

  // The tool refuses a second apply; the file run again keeps the fingerprint.
  const again = await executeReleaseProductionApply(KEY, manifest(authorized(PIN, PRE)), { root: ROOT, pin: authorized(PIN, PRE), connect, consumedPath: consumedPath() });
  assert.notEqual(again.ok, true);
  assert.equal((await runAsOwner(connectAs, TEXT)).error, null);
  assert.equal((await inspectReleaseProduction(KEY, { connect, pin: PIN, root: ROOT })).details.live_definition_sha256, PIN.intended_replacement_sha256);
}));

test('PostgreSQL 16: SQL 197 refuses without SQL 196, without checkalt_deposits.approved_at, and when the applying login cannot read past row security; SQL 196\'s claim unchanged each time', { timeout: 600000 }, async (t) => withPg(t, 'pg-sql197-refuse-', 63020, [BASE_SCHEMA], async ({ admin, connectAs }) => {
  const connect = () => connectAs('checksops_admin');
  assert.equal((await runAsOwner(connectAs, DEFAULT_PRIVILEGES, SQL106, SQL97)).error, null);
  // Without SQL 196: the engine's predecessor and prerequisites, and the file itself.
  const bare = (await inspectReleaseProduction(KEY, { connect, pin: PIN, root: ROOT })).details;
  assert.deepEqual(bare.predecessors, { sql196: false });
  assert.ok(bare.precondition_failures.includes('predecessors_applied'));
  assert.ok(bare.release_sql_inspect.prerequisites_missing.includes(CLAIM));
  let r = await runAsOwner(connectAs, TEXT);
  assert.equal(r.error?.code, '55000');
  assert.match(r.error.message, /^sql197_prerequisite_missing: .*public\.aws_auto_payouts_claim\(timestamp with time zone, integer, uuid\[\]\)/);
  assert.equal(await claimBody(admin), null);

  assert.equal((await runAsOwner(connectAs, SQL196)).error, null);
  assert.deepEqual((await inspectReleaseProduction(KEY, { connect, pin: PIN, root: ROOT })).details.precondition_failures, []);
  // Without Check Alt's approval time on the deposits.
  await admin.query('ALTER TABLE public.checkalt_deposits RENAME COLUMN approved_at TO approved_at_sql197_test');
  try {
    const s = (await inspectReleaseProduction(KEY, { connect, pin: PIN, root: ROOT })).details;
    assert.deepEqual(s.release_sql_inspect.prerequisites_missing, ['column public.checkalt_deposits.approved_at']);
    assert.ok(s.precondition_failures.includes('prerequisites_present'));
    r = await runAsOwner(connectAs, TEXT);
    assert.equal(r.error?.code, '55000');
    assert.equal(r.error.message, 'sql197_prerequisite_missing: column public.checkalt_deposits.approved_at');
    assert.equal(await claimBody(admin), OLD_CLAIM);
  } finally {
    await admin.query('ALTER TABLE public.checkalt_deposits RENAME COLUMN approved_at_sql197_test TO approved_at');
  }
  // A login that cannot read the deposits past row security.
  await admin.query('ALTER TABLE public.checkalt_deposits FORCE ROW LEVEL SECURITY');
  try {
    r = await runAsOwner(connectAs, TEXT);
    assert.equal(r.error?.code, '55000');
    assert.match(r.error.message, /^sql197_definer_cannot_read: /);
    assert.equal(await claimBody(admin), OLD_CLAIM);
  } finally {
    await admin.query('ALTER TABLE public.checkalt_deposits NO FORCE ROW LEVEL SECURITY');
  }
  const after = (await inspectReleaseProduction(KEY, { connect, pin: PIN, root: ROOT })).details;
  assert.deepEqual(after.precondition_failures, []);
  assert.equal(after.live_definition_sha256, PRE);
}));
