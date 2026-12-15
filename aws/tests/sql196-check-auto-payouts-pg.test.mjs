/**
 * SQL 196 (aws/workflows/sql/196_check_auto_payouts.sql) on PostgreSQL 16, through its production tool, the owner the
 * non-superuser checksops_admin login (production's admin login, which applies the file). 2026-12-15: once a check's
 * deposit has cleared, a scheduled job with no signed-in user is to send each stakeholder the share set on the check; a
 * member turns that on for one check, once, with a fresh authenticator step-up, and the shares are recorded then; a
 * check is paid at most once. The functions are called as checksops, the API login, with request.app_user_id set as the
 * API sets it (auth.uid() is main's own text, aws/identity/sql/02_auth_uid_guc.sql) or, for the job, with none; the
 * SELECT policy runs on the real AWS RLS helpers (aws/rls/sql 02, 10, 11); SQL 97 and SQL 106, the two predecessors,
 * are the real files applied as the owner; the applying login has default privileges that grant new tables to checksops
 * and authenticated.
 *
 *   - one apply through the production tool reaches the intended fingerprint from the absent pre-state, with SQL 97 and
 *     SQL 106 read as applied; the table has RLS on, one SELECT policy and exactly SELECT for checksops and
 *     authenticated; the functions are SECURITY DEFINER with the reviewed grants (the job's two are not callable as
 *     authenticated, the shares function by the owner only);
 *   - refused (42501 auto_payout_forbidden), on and off, with nothing written: a non-member (even with a fresh step-up),
 *     no signed-in user; the platform owner is refused turning on; a missing argument is 22023; an unknown check is
 *     P0002 for the platform owner's turn-off;
 *   - turning on needs the caller's own payout.auto_arm step-up, named by its id: none, another user's, another
 *     company's, another action's (wallet.fund included), another factor's, a failed one, one the server did not write,
 *     one with no login session, one older than 900 seconds or dated in the future are refused (42501
 *     auto_payout_stepup_required); every member may turn it on, whatever their role;
 *   - turning on is refused (23514) with no check amount, no stakeholder, no share above 0, and when the shares add up
 *     to more than the check (auto_payout_over_allocated); with shares that fit, the row is armed and carries who, when,
 *     the step-up row and the snapshot in cents (a percent of the check, a flat amount, 0 with no fee);
 *   - the reader returns the row, the shares now and whether they still match; a non-member is refused;
 *   - turning off needs no step-up (a member, then the platform owner), keeps the record of the last turn-on, is a
 *     no-op when already off or with no row, and is refused (55000 auto_payout_in_progress) while the job holds the
 *     check as claimed;
 *   - the claim returns only checks that are armed, whose deposit is cleared and whose company is listed; nothing for no
 *     companies; a second claim returns nothing; the send_key is set once; a changed share makes the row stale and a
 *     share above the check over_allocated, neither returned; a stale row is armed again by a new turn-on;
 *   - the finish moves claimed to paid, partial or failed only: any other status, another target status and an unknown
 *     check are refused; a check the job has taken cannot be armed again and is never returned again;
 *   - each change wrote one check_audit_log row; the API roles cannot INSERT, UPDATE, DELETE or TRUNCATE the table; the
 *     step-up row behind a turn-on cannot be deleted; the SELECT policy shows a member their company's rows only;
 *   - the file run again is a no-op (the rows kept) and the tool refuses a re-apply;
 *   - the check itself: a returned, funds_released or disbursed_externally check with a cleared deposit is not claimed
 *     (stale, check_not_payable) and cannot be armed; a check a payment was already sent from cannot be armed and an
 *     armed one goes stale (prior_payout), failed and canceled legs aside; a removed stakeholder is stale; a cleared
 *     deposit of another company is ignored and 'Cleared' in another letter case counts; two claims at once on two
 *     connections return different checks;
 *   - the shares in cents equal the browser's feePayoutDollars (src/lib/payments/stakeholderFeeMath.ts) case by case,
 *     half cents included;
 *   - the engine refuses without SQL 97 and SQL 106; the file refuses (55000), and changes nothing, with
 *     sql196_unexpected_table, sql196_prerequisite_missing (SQL 194's fee columns and SQL 97's trigger included) and
 *     sql196_definer_cannot_read; once applied a re-run notices sql196_already_current.
 *
 * Run: node --test aws/tests/sql196-check-auto-payouts-pg.test.mjs (needs PostgreSQL 16; as root the PG helpers run the
 * server as the ubuntu account).
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { CODES } from '../../scripts/deployment-guard/lib/errors.mjs';
import {
  executeReleaseProductionApply,
  inspectReleaseProduction,
  loadReleaseProductionPin,
} from '../../scripts/deployment-guard/lib/release-sql-production-apply.mjs';
import { releaseStateHash } from '../../scripts/deployment-guard/lib/release-sql-state.mjs';
import { MEMBER_A, MEMBER_B, PLATFORM_OWNER, TENANT_A, TENANT_B, pgSkipReason, releaseFixture } from './helpers/release-sql-pg.mjs';
// The browser's own fee arithmetic (the suite runs with --experimental-strip-types).
import { feeFromRecord, feePayoutDollars } from '../../src/lib/payments/stakeholderFeeMath.ts';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '../..');
const KEY = 'sql196';
const PAYOUTS = 'public.check_auto_payouts';
const SHARES = 'public.aws_check_auto_payout_shares(uuid)';
const SET = 'public.aws_set_check_auto_payout(uuid, boolean, uuid)';
const GET = 'public.aws_check_auto_payout(uuid)';
const CLAIM = 'public.aws_auto_payouts_claim(timestamp with time zone, integer, uuid[])';
const FINISH = 'public.aws_auto_payout_finish(uuid, text, text)';
const FUNCTION_NAMES = ['aws_check_auto_payout_shares', 'aws_set_check_auto_payout', 'aws_check_auto_payout', 'aws_auto_payouts_claim', 'aws_auto_payout_finish'];
/** The step-up action a turn-on needs: its own key, not the one a send needs (wallet.fund). */
const ACTION = 'payout.auto_arm';
/** A login session as the server records it with a step-up (loginSessionBinding: <sub>:jti:<origin_jti>). */
const LOGIN_SESSION = 'c1960000-sub:jti:c1960000-origin';
/** The expected pre-state: the table, the policy and the five functions absent. */
const ABSENT = releaseStateHash(KEY, {});
const STAGING_REF = 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/0000000000';
const PIN = loadReleaseProductionPin(KEY, ROOT);
const TEXT = fs.readFileSync(path.join(ROOT, PIN.filename), 'utf8');
const SQL97 = fs.readFileSync(path.join(ROOT, 'aws/workflows/sql/97_financial_stepup_log_server_writer.sql'), 'utf8');
const SQL106 = fs.readFileSync(path.join(ROOT, 'aws/workflows/sql/106_financial_stepup_log_append_only.sql'), 'utf8');

const OWNER_A = 'c1960000-0000-4000-8000-0000000000a1'; // tenant A, role owner
const TENANT_C = 'c1960000-0000-4000-8000-0000000000c0'; // a company the job is not asked about
const OWNER_C = 'c1960000-0000-4000-8000-0000000000c1';
const UNKNOWN = 'c1960000-0000-4000-8000-0000000000ff';
// Checks: A1 $1,000.00 (two stakeholders: 10 percent and $250.00 flat, a third with no fee), A2 $500.00 (one, 50
// percent), A3 $300.00 (one, $100.00 flat; its deposit never clears), A4 with no amount, A5 $100.00 with no
// stakeholder, A6 $100.00 with one stakeholder and no fee, A7 $100.00 over-allocated, B1 $200.00 (tenant B), C1 $400.00
// (tenant C). For the third test, tenant A, $100.00 each with one $10.00 flat stakeholder: A8 (returned), A9
// (funds_released), AA (disbursed_externally), AB (a payment already sent), AC (a second stakeholder, $20.00 flat, later
// removed), AD (a deposit of another company), AE and AF (two claims at once); A0 is the rounding check.
const CHECK = Object.freeze(Object.fromEntries(['a1', 'a2', 'a3', 'a4', 'a5', 'a6', 'a7', 'b1', 'c1', 'a8', 'a9', 'aa', 'ab', 'ac', 'ad', 'ae', 'af', 'a0']
  .map((name) => [name, `c1960000-0000-4000-8000-0000000c00${name}`])));
const ACCOUNT = Object.freeze(Object.fromEntries(['a1', 'a2', 'a3', 'b1', 'c1'].map((name) => [name, `c1960000-0000-4000-8000-0000000acc${name}`])));
const LINK = Object.freeze(Object.fromEntries(['a1p', 'a1f', 'a1n', 'a2p', 'a3f', 'a6n', 'a7p', 'a7f', 'b1p', 'c1f', 'a8f', 'a9f', 'aaf', 'abf', 'acf', 'acg', 'adf', 'aef', 'aff', 'a0x']
  .map((name, i) => [name, `c1960000-0000-4000-8000-00000000${String(i + 10).padStart(4, '0')}`])));
/** No request.app_user_id at all (the job, or a call with no sign-in). */
const NONE = Symbol('no sign-in');

/**
 * What SQL 196 reads beyond the release fixture: the check amount, status and stage (the public.check_stage labels of
 * the real type), SQL 194's fee columns (its own ALTER), the deposits, the send legs and the check audit log (row
 * security on), an owner of tenant A, tenant C, the checks and their stakeholders, and the step-up log's grants as
 * production had them before SQL 106. Run as the superuser before the handover to checksops_admin.
 */
const BASE_SCHEMA = `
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
  status text NOT NULL DEFAULT 'pending', submitted_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE public.check_audit_log (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), check_id uuid NOT NULL, event_type text NOT NULL,
  event_description text, event_data jsonb DEFAULT '{}'::jsonb, actor_id uuid, tenant_id uuid,
  created_at timestamptz DEFAULT now());
ALTER TABLE public.checkalt_deposits ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.check_audit_log ENABLE ROW LEVEL SECURITY;
`;
const SCHEMA = [
  'GRANT UPDATE, DELETE ON TABLE public.financial_stepup_log TO checksops;',
  BASE_SCHEMA,
  `INSERT INTO public.tenants (id, name) VALUES ('${TENANT_C}', 'C');
   INSERT INTO public.tenant_users (tenant_id, user_id, role) VALUES ('${TENANT_A}', '${OWNER_A}', 'owner'), ('${TENANT_C}', '${OWNER_C}', 'owner');
   INSERT INTO public.check_intake_items (id, tenant_id, amount) VALUES
     ('${CHECK.a1}', '${TENANT_A}', 1000.00), ('${CHECK.a2}', '${TENANT_A}', 500.00), ('${CHECK.a3}', '${TENANT_A}', 300.00),
     ('${CHECK.a4}', '${TENANT_A}', NULL), ('${CHECK.a5}', '${TENANT_A}', 100.00), ('${CHECK.a6}', '${TENANT_A}', 100.00),
     ('${CHECK.a7}', '${TENANT_A}', 100.00), ('${CHECK.b1}', '${TENANT_B}', 200.00), ('${CHECK.c1}', '${TENANT_C}', 400.00),
     ${['a8', 'a9', 'aa', 'ab', 'ac', 'ad', 'ae', 'af', 'a0'].map((name) => `('${CHECK[name]}', '${TENANT_A}', 100.00)`).join(', ')};
   INSERT INTO public.stakeholder_accounts (id, tenant_id, name) VALUES
     ('${ACCOUNT.a1}', '${TENANT_A}', 'One'), ('${ACCOUNT.a2}', '${TENANT_A}', 'Two'), ('${ACCOUNT.a3}', '${TENANT_A}', 'Three'),
     ('${ACCOUNT.b1}', '${TENANT_B}', 'B'), ('${ACCOUNT.c1}', '${TENANT_C}', 'C');
   INSERT INTO public.check_stakeholders (id, check_intake_item_id, stakeholder_account_id, tenant_id, fee_type, fee_percent, fee_amount) VALUES
     ('${LINK.a1p}', '${CHECK.a1}', '${ACCOUNT.a1}', '${TENANT_A}', 'percent', 10, NULL),
     ('${LINK.a1f}', '${CHECK.a1}', '${ACCOUNT.a2}', '${TENANT_A}', 'flat', NULL, 250.00),
     ('${LINK.a1n}', '${CHECK.a1}', '${ACCOUNT.a3}', '${TENANT_A}', NULL, NULL, NULL),
     ('${LINK.a2p}', '${CHECK.a2}', '${ACCOUNT.a1}', '${TENANT_A}', 'percent', 50, NULL),
     ('${LINK.a3f}', '${CHECK.a3}', '${ACCOUNT.a1}', '${TENANT_A}', 'flat', NULL, 100.00),
     ('${LINK.a6n}', '${CHECK.a6}', '${ACCOUNT.a1}', '${TENANT_A}', NULL, NULL, NULL),
     ('${LINK.a7p}', '${CHECK.a7}', '${ACCOUNT.a1}', '${TENANT_A}', 'percent', 60, NULL),
     ('${LINK.a7f}', '${CHECK.a7}', '${ACCOUNT.a2}', '${TENANT_A}', 'flat', NULL, 40.01),
     ('${LINK.b1p}', '${CHECK.b1}', '${ACCOUNT.b1}', '${TENANT_B}', 'percent', 33.3333, NULL),
     ('${LINK.c1f}', '${CHECK.c1}', '${ACCOUNT.c1}', '${TENANT_C}', 'flat', NULL, 400.00),
     ${['a8', 'a9', 'aa', 'ab', 'ac', 'ad', 'ae', 'af', 'a0'].map((name) => `('${LINK[`${name}${name === 'a0' ? 'x' : 'f'}`]}', '${CHECK[name]}', '${ACCOUNT.a1}', '${TENANT_A}', 'flat', NULL, 10.00)`).join(', ')},
     ('${LINK.acg}', '${CHECK.ac}', '${ACCOUNT.a2}', '${TENANT_A}', 'flat', NULL, 20.00);`,
];
/** Default privileges that grant new tables to the API roles: the file must leave only its own SELECT grants. */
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
    build_timestamp: '2026-12-15T20:00:00.000Z',
  };
}
const consumedPath = () => path.join(os.tmpdir(), `sql196-pg-consumed-${process.pid}-${Math.random().toString(16).slice(2)}.json`);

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

/** SQL texts as the owner, in order; returns { error, notices }. */
async function runAsOwner(connectAs, ...texts) {
  const owner = await connectAs('checksops_admin');
  const notices = [];
  owner.on('notice', (n) => notices.push(n.message));
  try {
    for (const text of texts) await owner.query(text);
    return { error: null, notices };
  } catch (error) {
    return { error, notices };
  } finally {
    await owner.end();
  }
}
const runFile = (connectAs) => runAsOwner(connectAs, TEXT);
/** SQL 97 and SQL 106, the real files, as the owner (the order production applied them in). */
const applyPredecessors = async (connectAs) => {
  const r = await runAsOwner(connectAs, DEFAULT_PRIVILEGES, SQL106, SQL97);
  assert.equal(r.error, null, r.error?.message);
};

const payouts = async (admin) => (await admin.query(`SELECT check_id::text, tenant_id::text, enabled, enabled_by::text, stepup_log_id::text, status,
  send_key IS NOT NULL AS send_key, claimed_at IS NOT NULL AS claimed, finished_at IS NOT NULL AS finished, last_error
  FROM ${PAYOUTS} ORDER BY check_id`)).rows;
const payout = async (admin, check) => (await payouts(admin)).find((row) => row.check_id === check);
const events = async (admin) => (await admin.query(`SELECT check_id::text, actor_id::text, event_type FROM public.check_audit_log
  WHERE event_type LIKE 'auto_payout_%' ORDER BY created_at, id`)).rows.map((r) => `${r.check_id} ${r.actor_id || '-'} ${r.event_type}`);
const catalog = async (admin) => (await admin.query(`SELECT
  (SELECT count(*)::int FROM pg_catalog.pg_proc WHERE proname = ANY ($1::text[])) AS functions,
  (SELECT pg_catalog.array_agg(a.attname::text ORDER BY a.attnum) FROM pg_catalog.pg_attribute a
     WHERE a.attrelid = pg_catalog.to_regclass('${PAYOUTS}') AND a.attnum > 0 AND NOT a.attisdropped) AS payouts,
  (SELECT count(*)::int FROM pg_catalog.pg_policy p WHERE p.polrelid = pg_catalog.to_regclass('${PAYOUTS}')) AS policies`, [FUNCTION_NAMES])).rows[0];
const PAYOUT_COLUMNS = ['check_id', 'tenant_id', 'enabled', 'enabled_by', 'enabled_at', 'stepup_log_id', 'snapshot', 'status', 'send_key',
  'claimed_at', 'finished_at', 'last_error', 'created_at', 'updated_at'];

/**
 * A step-up row as the server writes it (SQL 97: app.stepup_writer set in the inserting transaction), `age` seconds
 * old; returns its id.
 */
async function stepUp(admin, { user, tenant = TENANT_A, action = ACTION, factor = 'totp', succeeded = true, source = 'app_financial_totp', session = LOGIN_SESSION, age = 5 }) {
  await admin.query('BEGIN');
  try {
    await admin.query("SELECT set_config('app.stepup_writer', '1', true)");
    const { rows } = await admin.query(`INSERT INTO public.financial_stepup_log (user_id, tenant_id, action_key, factor_type, succeeded, metadata, created_at)
      VALUES ($1, $2, $3, $4, $5, $6::jsonb, clock_timestamp() - make_interval(secs => $7)) RETURNING id::text`,
    [user, tenant, action, factor, succeeded, JSON.stringify({ ...(source == null ? {} : { source }), ...(session == null ? {} : { login_session: session }) }), age]);
    await admin.query('COMMIT');
    return rows[0].id;
  } catch (error) {
    await admin.query('ROLLBACK');
    throw error;
  }
}
const share = (link, account, cents) => ({ check_stakeholder_id: link, stakeholder_account_id: account, partner_tenant_id: null, cents });
const A1_SHARES = Object.freeze({
  check_amount_cents: 100000,
  total_cents: 35000,
  stakeholders: [share(LINK.a1p, ACCOUNT.a1, 10000), share(LINK.a1f, ACCOUNT.a2, 25000), share(LINK.a1n, ACCOUNT.a3, 0)],
});

/**
 * The API login, one transaction per call (as the API runs them), for an application user (or none, as the job), and
 * the calls the tests make through it.
 */
async function openApi(connectAs, admin) {
  const api = await connectAs('checksops');
  const as = async (user, sql, params = []) => {
    await api.query('BEGIN');
    try {
      if (user !== undefined && user !== NONE) await api.query("SELECT set_config('request.app_user_id', $1, true)", [user]);
      const res = await api.query(sql, params);
      await api.query('COMMIT');
      return { rows: res.rows, error: null };
    } catch (error) {
      await api.query('ROLLBACK');
      return { rows: null, error };
    }
  };
  const set = async (user, check, enabled, stepup = null) => {
    const r = await as(user, 'SELECT public.aws_set_check_auto_payout($1, $2, $3) AS result', [check, enabled, stepup]);
    return r.error ? { error: r.error } : r.rows[0].result;
  };
  const get = async (user, check) => {
    const r = await as(user, 'SELECT public.aws_check_auto_payout($1) AS result', [check]);
    return r.error ? { error: r.error } : r.rows[0].result;
  };
  const claim = async (tenants, limit = null) => {
    const r = await as(NONE, 'SELECT check_id::text, tenant_id::text, send_key::text, snapshot, enabled_by::text, stepup_log_id::text, claimed_at FROM public.aws_auto_payouts_claim($1, $2, $3::uuid[])',
      ['2026-12-15T15:00:00.000Z', limit, tenants]);
    assert.equal(r.error, null, r.error?.message);
    return r.rows;
  };
  const finish = async (check, status, error = null) => {
    const r = await as(NONE, 'SELECT public.aws_auto_payout_finish($1, $2, $3) AS result', [check, status, error]);
    return r.error ? { error: r.error } : r.rows[0].result;
  };
  /**
   * A Check Alt deposit row for the check. A cleared one of the check's own company also moves the check to Deposited,
   * as SQL 123's trigger on checkalt_deposits does in the real database.
   */
  const clear = async (check, tenant, status = 'cleared', { move = true } = {}) => {
    await admin.query('INSERT INTO public.checkalt_deposits (check_intake_item_id, tenant_id, status) VALUES ($1, $2, $3)', [check, tenant, status]);
    if (move && status === 'cleared') {
      await admin.query("UPDATE public.check_intake_items SET check_stage = 'deposited', status = 'deposited' WHERE id = $1 AND tenant_id = $2", [check, tenant]);
    }
  };
  const refused = (r, code, message) => {
    assert.ok(r.error, `expected ${code} ${message}`);
    assert.equal(r.error.code, code, r.error.message);
    assert.equal(r.error.message, message);
  };
  return { api, as, set, get, claim, finish, clear, refused };
}

test('PostgreSQL 16: SQL 196 through its production tool: the table, policy and functions as intended; a member arms a check only with a fresh step-up of their own and shares that fit the check; the job claims only armed checks of the listed companies whose deposit cleared, once; a changed share is stale; the finish moves claimed to paid, partial or failed only; re-run a no-op', { timeout: 600000 }, async (t) => withPg(t, 'pg-sql196-', 62560, SCHEMA, async ({ admin, connectAs }) => {
  const connect = () => connectAs('checksops_admin');
  await applyPredecessors(connectAs);
  const s = (await inspectReleaseProduction(KEY, { connect, pin: PIN, root: ROOT })).details;
  assert.deepEqual(s.precondition_failures, [], JSON.stringify(s.release_sql_inspect));
  assert.deepEqual(s.release_sql_inspect.prerequisites_missing, []);
  assert.equal(s.already_applied, false);
  assert.deepEqual(s.predecessors, { sql97: true, sql106: true });
  assert.equal(s.live_definition_sha256, ABSENT);
  const pin = authorized(PIN, s.live_definition_sha256);
  const applied = await executeReleaseProductionApply(KEY, manifest(pin), { root: ROOT, pin, connect, consumedPath: consumedPath() });
  assert.equal(applied.ok, true, JSON.stringify(applied));
  assert.equal(applied.details.receipt.before_hash, ABSENT);
  assert.equal(applied.details.receipt.after_hash, PIN.intended_replacement_sha256);

  // The table: owned by the login, RLS on (not forced), one policy, no trigger, SELECT only for checksops and
  // authenticated.
  const table = (await admin.query(`SELECT pg_catalog.pg_get_userbyid(c.relowner) AS owner, c.relrowsecurity AS rls, c.relforcerowsecurity AS forced,
    ARRAY(SELECT p.polname::text FROM pg_catalog.pg_policy p WHERE p.polrelid = c.oid ORDER BY 1)::text[] AS policies,
    ARRAY(SELECT g.tgname::text FROM pg_catalog.pg_trigger g WHERE g.tgrelid = c.oid AND NOT g.tgisinternal ORDER BY 1)::text[] AS triggers,
    ARRAY(SELECT a.grantee::regrole::text || ' ' || a.privilege_type FROM pg_catalog.aclexplode(c.relacl) a WHERE a.grantee <> c.relowner ORDER BY 1)::text[] AS grants
    FROM pg_catalog.pg_class c WHERE c.oid = $1::regclass`, [PAYOUTS])).rows[0];
  assert.deepEqual(table, { owner: 'checksops_admin', rls: true, forced: false, policies: ['aws_select_check_auto_payouts'],
    triggers: [], grants: ['authenticated SELECT', 'checksops SELECT'] });
  const API = ['authenticated', 'checksops', 'checksops_admin'];
  const JOB = ['checksops', 'checksops_admin'];
  for (const [fn, grantees, authenticated] of [[SHARES, ['checksops_admin'], false], [SET, API, true], [GET, API, true], [CLAIM, JOB, false], [FINISH, JOB, false]]) {
    const f = (await admin.query(`SELECT pg_catalog.pg_get_userbyid(p.proowner) AS owner, p.prosecdef AS definer, p.proconfig::text[] AS config,
      ARRAY(SELECT CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE a.grantee::regrole::text END FROM pg_catalog.aclexplode(p.proacl) a ORDER BY 1)::text[] AS grantees,
      has_function_privilege('authenticated', p.oid, 'EXECUTE') AS authenticated, has_function_privilege('anon', p.oid, 'EXECUTE') AS anon
      FROM pg_catalog.pg_proc p WHERE p.oid = $1::regprocedure`, [fn])).rows[0];
    assert.deepEqual(f, { owner: 'checksops_admin', definer: true, config: ['search_path=public', 'row_security=off'], grantees, authenticated, anon: false }, fn);
  }

  const { api, as, set, get, claim, finish, clear, refused } = await openApi(connectAs, admin);
  const log = [];
  try {
    // No row yet: the reader answers off, with the shares as they stand, for a member and for the platform owner.
    const none = await get(MEMBER_A, CHECK.a1);
    assert.deepEqual(none, { check_id: CHECK.a1, tenant_id: TENANT_A, enabled: false, status: 'off', snapshot: null, current: A1_SHARES,
      matches_snapshot: null, over_allocated: false, check_payable: false, prior_payout: false, enabled_by: null, enabled_at: null, stepup_log_id: null, claimed_at: null, finished_at: null, last_error: null });
    assert.deepEqual((await get(PLATFORM_OWNER, CHECK.a1)).current, A1_SHARES);
    assert.equal((await get(OWNER_A, CHECK.a7)).over_allocated, true);
    refused(await get(MEMBER_B, CHECK.a1), '42501', 'auto_payout_forbidden');
    refused(await get(NONE, CHECK.a1), '42501', 'auto_payout_forbidden');
    refused(await get(OWNER_A, UNKNOWN), '42501', 'auto_payout_forbidden');
    refused(await get(PLATFORM_OWNER, UNKNOWN), 'P0002', 'auto_payout_check_not_found');
    refused(await get(OWNER_A, null), '22023', 'auto_payout_invalid');

    // Refused on and off, nothing written: a non-member (a fresh step-up of their own does not help), no signed-in
    // user. The platform owner is refused turning on, without and with a step-up of its own.
    const foreign = await stepUp(admin, { user: MEMBER_B, tenant: TENANT_B });
    for (const enabled of [true, false]) {
      refused(await set(MEMBER_B, CHECK.a1, enabled, foreign), '42501', 'auto_payout_forbidden'); // the owner of another company
      refused(await set(OWNER_A, CHECK.b1, enabled), '42501', 'auto_payout_forbidden'); // an owner, of another company
      refused(await set(NONE, CHECK.a1, enabled), '42501', 'auto_payout_forbidden');
      refused(await set('', CHECK.a1, enabled), '42501', 'auto_payout_forbidden');
    }
    refused(await set(PLATFORM_OWNER, CHECK.a1, true), '42501', 'auto_payout_forbidden');
    refused(await set(PLATFORM_OWNER, CHECK.a1, true, await stepUp(admin, { user: PLATFORM_OWNER })), '42501', 'auto_payout_forbidden');
    refused(await set(OWNER_A, null, true), '22023', 'auto_payout_invalid');
    refused(await set(OWNER_A, CHECK.a1, null), '22023', 'auto_payout_invalid');
    // An unknown check has no member: only the platform owner's turn-off reaches the lookup.
    refused(await set(PLATFORM_OWNER, UNKNOWN, false), 'P0002', 'auto_payout_check_not_found');
    refused(await set(PLATFORM_OWNER, UNKNOWN, true), '42501', 'auto_payout_forbidden');
    refused(await set(OWNER_A, UNKNOWN, false), '42501', 'auto_payout_forbidden');

    // Turning on needs the caller's own fresh step-up for this company, written by the server, named by its id.
    refused(await set(OWNER_A, CHECK.a1, true), '42501', 'auto_payout_stepup_required'); // none named
    refused(await set(OWNER_A, CHECK.a1, true, UNKNOWN), '42501', 'auto_payout_stepup_required'); // no such row
    for (const [why, row] of [
      ['another action', { user: OWNER_A, action: 'deposit.submit' }],
      ['the action a send needs', { user: OWNER_A, action: 'wallet.fund' }],
      ['the company opt-in action', { user: OWNER_A, action: 'deposit.auto_optin' }],
      ['no login session', { user: OWNER_A, session: null }],
      ['an empty login session', { user: OWNER_A, session: '  ' }],
      ['another company', { user: OWNER_A, tenant: TENANT_B }],
      ['no company', { user: OWNER_A, tenant: null }],
      ['another user', { user: MEMBER_A }],
      ['another factor', { user: OWNER_A, factor: 'passkey' }],
      ['a failed one', { user: OWNER_A, succeeded: false }],
      ['not the server', { user: OWNER_A, source: 'client' }],
      ['no source', { user: OWNER_A, source: null }],
      ['older than 900 seconds', { user: OWNER_A, age: 905 }],
      ['dated in the future', { user: OWNER_A, age: -120 }],
    ]) {
      refused(await set(OWNER_A, CHECK.a1, true, await stepUp(admin, row)), '42501', 'auto_payout_stepup_required', why);
    }
    assert.deepEqual(await payouts(admin), []);
    assert.deepEqual(await events(admin), []);

    // The shares must be payable from the check: refused with no amount, no stakeholder, no share above 0, and when
    // they add up to more than the check ($60.00 + $40.01 on $100.00).
    const fresh = await stepUp(admin, { user: OWNER_A, age: 30 });
    refused(await set(OWNER_A, CHECK.a4, true, fresh), '23514', 'auto_payout_check_amount_missing');
    refused(await set(OWNER_A, CHECK.a5, true, fresh), '23514', 'auto_payout_no_stakeholders');
    refused(await set(OWNER_A, CHECK.a6, true, fresh), '23514', 'auto_payout_no_shares');
    refused(await set(OWNER_A, CHECK.a7, true, fresh), '23514', 'auto_payout_over_allocated');
    assert.deepEqual(await payouts(admin), []);
    assert.deepEqual(await events(admin), []);

    // With a fresh step-up and shares that fit, the owner arms the check: who, when, the step-up row, the snapshot.
    assert.deepEqual(await set(OWNER_A, CHECK.a1, true, fresh),
      { ok: true, check_id: CHECK.a1, tenant_id: TENANT_A, enabled: true, status: 'armed', stepup_log_id: fresh, snapshot: A1_SHARES });
    const armed = { check_id: CHECK.a1, tenant_id: TENANT_A, enabled: true, enabled_by: OWNER_A, stepup_log_id: fresh, status: 'armed',
      send_key: false, claimed: false, finished: false, last_error: null };
    assert.deepEqual(await payouts(admin), [armed]);
    log.push(`${CHECK.a1} ${OWNER_A} auto_payout_enabled`);
    assert.deepEqual(await events(admin), log);
    const read = await get(MEMBER_A, CHECK.a1);
    assert.deepEqual([read.enabled, read.status, read.snapshot, read.current, read.matches_snapshot, read.enabled_by, read.stepup_log_id],
      [true, 'armed', A1_SHARES, A1_SHARES, true, OWNER_A, fresh]);

    // Turning off needs no step-up; the last turn-on stays recorded. Off again, and off with no row, change nothing.
    assert.deepEqual(await set(MEMBER_A, CHECK.a1, false), { ok: true, check_id: CHECK.a1, tenant_id: TENANT_A, enabled: false, status: 'off', stepup_log_id: fresh, snapshot: A1_SHARES });
    assert.deepEqual(await payouts(admin), [{ ...armed, enabled: false, status: 'off' }]);
    log.push(`${CHECK.a1} ${MEMBER_A} auto_payout_disabled`);
    assert.deepEqual(await set(OWNER_A, CHECK.a1, false), { ok: true, check_id: CHECK.a1, tenant_id: TENANT_A, enabled: false, status: 'off', stepup_log_id: fresh, snapshot: A1_SHARES });
    assert.deepEqual(await set(OWNER_A, CHECK.a2, false), { ok: true, check_id: CHECK.a2, tenant_id: TENANT_A, enabled: false, status: 'off', stepup_log_id: null, snapshot: null });
    assert.deepEqual(await events(admin), log);
    assert.deepEqual((await payouts(admin)).map((row) => row.check_id), [CHECK.a1]);

    // Any member, whatever the role: the fixture's viewer of this company is refused with the owner's step-up and arms
    // with one of their own. The platform owner can stop it, and cannot start it.
    refused(await set(MEMBER_A, CHECK.a1, true, fresh), '42501', 'auto_payout_stepup_required');
    const viewer = await stepUp(admin, { user: MEMBER_A });
    assert.equal((await set(MEMBER_A, CHECK.a1, true, viewer)).status, 'armed');
    log.push(`${CHECK.a1} ${MEMBER_A} auto_payout_enabled`);
    assert.deepEqual(await payout(admin, CHECK.a1), { ...armed, enabled_by: MEMBER_A, stepup_log_id: viewer });
    assert.equal((await set(PLATFORM_OWNER, CHECK.a1, false)).enabled, false);
    log.push(`${CHECK.a1} ${PLATFORM_OWNER} auto_payout_disabled`);
    refused(await set(PLATFORM_OWNER, CHECK.a1, true, viewer), '42501', 'auto_payout_forbidden');
    assert.equal((await set(OWNER_A, CHECK.a1, true, fresh)).status, 'armed');
    log.push(`${CHECK.a1} ${OWNER_A} auto_payout_enabled`);

    // More armed checks: A2 and A3 in tenant A, B1 in tenant B, C1 in tenant C.
    for (const check of [CHECK.a2, CHECK.a3]) {
      assert.equal((await set(OWNER_A, check, true, fresh)).status, 'armed');
      log.push(`${check} ${OWNER_A} auto_payout_enabled`);
    }
    const forB = await stepUp(admin, { user: MEMBER_B, tenant: TENANT_B });
    const armedB = await set(MEMBER_B, CHECK.b1, true, forB);
    // 33.3333 percent of $200.00 is $66.67 (rounded to the cent, as the browser rounds).
    assert.deepEqual(armedB.snapshot, { check_amount_cents: 20000, total_cents: 6667, stakeholders: [share(LINK.b1p, ACCOUNT.b1, 6667)] });
    log.push(`${CHECK.b1} ${MEMBER_B} auto_payout_enabled`);
    const forC = await stepUp(admin, { user: OWNER_C, tenant: TENANT_C });
    assert.equal((await set(OWNER_C, CHECK.c1, true, forC)).status, 'armed'); // the shares equal the check: allowed
    log.push(`${CHECK.c1} ${OWNER_C} auto_payout_enabled`);
    assert.deepEqual(await events(admin), log);

    // The SELECT policy: a member (any role) reads their company's rows only, the platform owner all, nobody none.
    const visible = async (user) => (await as(user, `SELECT check_id::text AS c FROM ${PAYOUTS}`)).rows.map((r) => r.c).sort();
    assert.deepEqual(await visible(MEMBER_A), [CHECK.a1, CHECK.a2, CHECK.a3].sort());
    assert.deepEqual(await visible(MEMBER_B), [CHECK.b1]);
    assert.deepEqual(await visible(PLATFORM_OWNER), [CHECK.a1, CHECK.a2, CHECK.a3, CHECK.b1, CHECK.c1].sort());
    assert.deepEqual(await visible(NONE), []);

    // The API roles never write the table, and only the API login runs the job's functions.
    const writes = [
      `INSERT INTO ${PAYOUTS} (check_id, tenant_id, enabled) VALUES ('${CHECK.a5}', '${TENANT_A}', false)`,
      `UPDATE ${PAYOUTS} SET status = 'armed'`, `DELETE FROM ${PAYOUTS}`, `TRUNCATE ${PAYOUTS}`,
    ];
    for (const sql of writes) {
      for (const user of [OWNER_A, PLATFORM_OWNER]) assert.equal((await as(user, sql)).error?.code, '42501', sql);
    }
    const web = await connectAs('checksops');
    try {
      await web.query('SET ROLE authenticated');
      for (const sql of [...writes, `SELECT * FROM public.aws_auto_payouts_claim(now(), 10, ARRAY['${TENANT_A}']::uuid[])`,
        `SELECT public.aws_auto_payout_finish('${CHECK.a1}', 'paid', NULL)`, `SELECT public.aws_check_auto_payout_shares('${CHECK.a1}')`]) {
        await assert.rejects(web.query(sql), { code: '42501' }, sql);
      }
    } finally {
      await web.end();
    }
    assert.equal((await as(OWNER_A, `SELECT public.aws_check_auto_payout_shares('${CHECK.a1}')`)).error?.code, '42501');
    // The step-up row behind a turn-on cannot be removed, even by a superuser.
    await assert.rejects(admin.query('DELETE FROM public.financial_stepup_log WHERE id = $1', [forC]), { code: '23503' });

    // No deposit has cleared: the job takes nothing, whatever it asks for.
    const ALL = [TENANT_A, TENANT_B, TENANT_C];
    assert.deepEqual(await claim(ALL), []);
    // A deposit that is not cleared does not count; A1, A2, B1 and C1 clear, A3 stays pending.
    for (const status of ['pending', 'submitted', 'pending_approval', 'rejected', 'returned']) await clear(CHECK.a3, TENANT_A, status);
    await clear(CHECK.a1, TENANT_A, 'rejected');
    await clear(CHECK.a1, TENANT_A);
    await clear(CHECK.a2, TENANT_A);
    await clear(CHECK.b1, TENANT_B);
    await clear(CHECK.c1, TENANT_C);
    // No company listed: nothing.
    assert.deepEqual(await claim(null), []);
    assert.deepEqual(await claim([]), []);
    assert.deepEqual(await claim([UNKNOWN]), []);
    assert.deepEqual((await payouts(admin)).map((row) => row.status), ['armed', 'armed', 'armed', 'armed', 'armed']);

    // A share on A2 changes after the turn-on (50 percent becomes 40): the job marks it stale and does not return it.
    await admin.query(`UPDATE public.check_stakeholders SET fee_percent = 40 WHERE id = '${LINK.a2p}'`);
    assert.equal((await get(OWNER_A, CHECK.a2)).matches_snapshot, false);
    // Tenants A and B only: A1 (cleared, armed, unchanged) and B1 are returned; A2 is stale; A3 has no cleared deposit;
    // C1 is cleared and armed, and its company was not listed.
    const first = await claim([TENANT_A, TENANT_B]);
    assert.deepEqual(first.map((row) => row.check_id).sort(), [CHECK.a1, CHECK.b1].sort());
    const takenA1 = first.find((row) => row.check_id === CHECK.a1);
    assert.deepEqual({ ...takenA1, send_key: null, claimed_at: null },
      { check_id: CHECK.a1, tenant_id: TENANT_A, send_key: null, snapshot: A1_SHARES, enabled_by: OWNER_A, stepup_log_id: fresh, claimed_at: null });
    assert.match(takenA1.send_key, /^[0-9a-f-]{36}$/);
    assert.equal(new Date(takenA1.claimed_at).toISOString(), '2026-12-15T15:00:00.000Z');
    assert.notEqual(takenA1.send_key, first.find((row) => row.check_id === CHECK.b1).send_key);
    assert.deepEqual((await payouts(admin)).map((row) => [row.check_id, row.status, row.send_key, row.claimed, row.last_error]), [
      [CHECK.a1, 'claimed', true, true, null], [CHECK.a2, 'stale', false, false, 'shares_changed_since_enabled'],
      [CHECK.a3, 'armed', false, false, null], [CHECK.b1, 'claimed', true, true, null], [CHECK.c1, 'armed', false, false, null]]);
    log.push(`${CHECK.a1} - auto_payout_claimed`, `${CHECK.a2} - auto_payout_stale`, `${CHECK.b1} - auto_payout_claimed`);
    assert.deepEqual((await events(admin)).sort(), [...log].sort());
    const keyA1 = (await admin.query(`SELECT send_key::text FROM ${PAYOUTS} WHERE check_id = '${CHECK.a1}'`)).rows[0].send_key;
    assert.equal(keyA1, takenA1.send_key);

    // A second claim returns nothing: a claimed check is never returned again, a stale one is not armed.
    assert.deepEqual(await claim([TENANT_A, TENANT_B]), []);
    assert.deepEqual(await claim([TENANT_A, TENANT_B]), []);
    assert.equal((await events(admin)).length, log.length);

    // A check the job has taken cannot be armed again (it is paid at most once). While the job holds it, turning it off
    // is refused, for a member and for the platform owner: the payout is being sent, and nothing changes.
    refused(await set(OWNER_A, CHECK.a1, true, fresh), '55000', 'auto_payout_already_processed');
    refused(await set(MEMBER_B, CHECK.b1, false), '55000', 'auto_payout_in_progress');
    refused(await set(PLATFORM_OWNER, CHECK.b1, false), '55000', 'auto_payout_in_progress');
    assert.deepEqual([(await payout(admin, CHECK.b1)).enabled, (await payout(admin, CHECK.b1)).status], [true, 'claimed']);
    assert.deepEqual((await events(admin)).sort(), [...log].sort());

    // The finish: only paid, partial or failed, only for a check there is a row for, only from claimed.
    refused(await finish(CHECK.a1, 'claimed'), '22023', 'auto_payout_finish_invalid');
    refused(await finish(CHECK.a1, 'armed'), '22023', 'auto_payout_finish_invalid');
    refused(await finish(CHECK.a1, null), '22023', 'auto_payout_finish_invalid');
    refused(await finish(null, 'paid'), '22023', 'auto_payout_finish_invalid');
    refused(await finish(CHECK.a5, 'paid'), 'P0002', 'auto_payout_not_found');
    refused(await finish(CHECK.a3, 'paid'), '55000', 'auto_payout_not_claimed'); // armed
    refused(await finish(CHECK.a2, 'failed', 'x'), '55000', 'auto_payout_not_claimed'); // stale
    assert.equal(await finish(CHECK.a1, 'paid', 'ignored for paid'), 'paid');
    assert.deepEqual(await payout(admin, CHECK.a1), { ...armed, status: 'paid', send_key: true, claimed: true, finished: true });
    log.push(`${CHECK.a1} - auto_payout_paid`);
    // The outcome is recorded with the error (at most 500 characters). Once finished, a turn-off is accepted and keeps
    // the status.
    assert.equal(await finish(CHECK.b1, 'partial', `  ${'e'.repeat(600)}  `), 'partial');
    const partial = await payout(admin, CHECK.b1);
    assert.deepEqual([partial.enabled, partial.status, partial.finished, partial.last_error], [true, 'partial', true, 'e'.repeat(500)]);
    log.push(`${CHECK.b1} - auto_payout_partial`);
    const offB = await set(MEMBER_B, CHECK.b1, false);
    assert.deepEqual([offB.enabled, offB.status], [false, 'partial']);
    log.push(`${CHECK.b1} ${MEMBER_B} auto_payout_disabled`);
    // A finished check is finished once, is never claimed again and cannot be armed again.
    for (const status of ['paid', 'partial', 'failed']) {
      refused(await finish(CHECK.a1, status), '55000', 'auto_payout_not_claimed');
      refused(await finish(CHECK.b1, status), '55000', 'auto_payout_not_claimed');
    }
    refused(await set(OWNER_A, CHECK.a1, true, fresh), '55000', 'auto_payout_already_processed');
    refused(await set(MEMBER_B, CHECK.b1, true, forB), '55000', 'auto_payout_already_processed');

    // C1's company is listed now: it is taken (the limit is honoured), fails, and is never taken or armed again.
    const second = await claim(ALL, 1);
    assert.deepEqual(second.map((row) => row.check_id), [CHECK.c1]);
    log.push(`${CHECK.c1} - auto_payout_claimed`);
    assert.equal(await finish(CHECK.c1, 'failed', 'wallet_insufficient'), 'failed');
    log.push(`${CHECK.c1} - auto_payout_failed`);
    const failed = await payout(admin, CHECK.c1);
    assert.deepEqual([failed.status, failed.finished, failed.last_error, failed.send_key], ['failed', true, 'wallet_insufficient', true]);
    refused(await set(OWNER_C, CHECK.c1, true, forC), '55000', 'auto_payout_already_processed');
    assert.deepEqual(await claim(ALL), []);

    // The stale check is armed again by a new turn-on, which records the shares as they are now (40 percent of $500.00).
    const rearmed = await set(OWNER_A, CHECK.a2, true, fresh);
    assert.deepEqual([rearmed.status, rearmed.snapshot.total_cents], ['armed', 20000]);
    log.push(`${CHECK.a2} ${OWNER_A} auto_payout_enabled`);
    // A3's deposit clears, but its share was raised above the check ($300.01 on $300.00): over_allocated, not returned.
    await clear(CHECK.a3, TENANT_A);
    await admin.query(`UPDATE public.check_stakeholders SET fee_amount = 300.01 WHERE id = '${LINK.a3f}'`);
    const third = await claim([TENANT_A]);
    assert.deepEqual(third.map((row) => [row.check_id, row.snapshot.total_cents]), [[CHECK.a2, 20000]]);
    log.push(`${CHECK.a2} - auto_payout_claimed`, `${CHECK.a3} - auto_payout_over_allocated`);
    const over = await payout(admin, CHECK.a3);
    assert.deepEqual([over.status, over.last_error, over.send_key, over.claimed], ['over_allocated', 'shares_exceed_check_amount', false, false]);
    assert.deepEqual(await claim([TENANT_A]), []);
    // Armed again with a share that fits; then the check amount changes: stale, not returned. Turning it off makes it off.
    await admin.query(`UPDATE public.check_stakeholders SET fee_amount = 100.00 WHERE id = '${LINK.a3f}'`);
    assert.equal((await set(OWNER_A, CHECK.a3, true, fresh)).status, 'armed');
    log.push(`${CHECK.a3} ${OWNER_A} auto_payout_enabled`);
    await admin.query(`UPDATE public.check_intake_items SET amount = 350.00 WHERE id = '${CHECK.a3}'`);
    assert.deepEqual(await claim([TENANT_A]), []);
    assert.deepEqual([(await payout(admin, CHECK.a3)).status, (await get(OWNER_A, CHECK.a3)).matches_snapshot], ['stale', false]);
    log.push(`${CHECK.a3} - auto_payout_stale`);
    assert.deepEqual([(await set(MEMBER_A, CHECK.a3, false)).status, (await payout(admin, CHECK.a3)).enabled], ['off', false]);
    log.push(`${CHECK.a3} ${MEMBER_A} auto_payout_disabled`);
    // A new stakeholder on an armed check is a change too.
    assert.equal(await finish(CHECK.a2, 'paid'), 'paid');
    log.push(`${CHECK.a2} - auto_payout_paid`);
    assert.equal((await set(OWNER_A, CHECK.a3, true, fresh)).status, 'armed');
    log.push(`${CHECK.a3} ${OWNER_A} auto_payout_enabled`);
    await admin.query(`INSERT INTO public.check_stakeholders (check_intake_item_id, stakeholder_account_id, tenant_id) VALUES ('${CHECK.a3}', '${ACCOUNT.a2}', '${TENANT_A}')`);
    assert.deepEqual(await claim(ALL), []);
    assert.equal((await payout(admin, CHECK.a3)).status, 'stale');
    log.push(`${CHECK.a3} - auto_payout_stale`);

    // Every change was audited once; the key of a taken check never changed.
    assert.deepEqual((await events(admin)).sort(), [...log].sort());
    assert.equal((await admin.query(`SELECT send_key::text FROM ${PAYOUTS} WHERE check_id = '${CHECK.a1}'`)).rows[0].send_key, keyA1);
    assert.deepEqual((await payouts(admin)).map((row) => [row.check_id, row.status]),
      [[CHECK.a1, 'paid'], [CHECK.a2, 'paid'], [CHECK.a3, 'stale'], [CHECK.b1, 'partial'], [CHECK.c1, 'failed']]);
  } finally {
    await api.end();
  }

  // The file again is a no-op (the rows kept); the tool sees it in place and refuses a re-apply.
  const kept = await payouts(admin);
  const rerun = await runFile(connectAs);
  assert.equal(rerun.error, null, rerun.error?.message);
  assert.ok(rerun.notices.includes('sql196_already_current'), JSON.stringify(rerun.notices));
  assert.deepEqual(await payouts(admin), kept);
  const inspected = (await inspectReleaseProduction(KEY, { connect, pin, root: ROOT })).details;
  assert.equal(inspected.already_applied, true);
  assert.deepEqual(inspected.precondition_failures, []);
  assert.equal(inspected.live_definition_sha256, PIN.intended_replacement_sha256);
  const replay = await executeReleaseProductionApply(KEY, manifest(pin), { root: ROOT, pin, connect, consumedPath: consumedPath() });
  assert.equal(replay.ok, false);
  assert.equal(replay.code, CODES.UNRELATED_MUTATION);

  // Deleting a check removes its row (ON DELETE CASCADE).
  await admin.query(`DELETE FROM public.check_intake_items WHERE id = '${CHECK.a3}'`);
  assert.deepEqual((await payouts(admin)).map((row) => row.check_id), [CHECK.a1, CHECK.a2, CHECK.b1, CHECK.c1]);
}));

test('PostgreSQL 16: the engine refuses without SQL 97 and SQL 106; the file refuses, and changes nothing, on a table with other columns, a missing prerequisite (SQL 194\'s fee columns and SQL 97\'s guard included) or a login that cannot read past row security', { timeout: 600000 }, async (t) => withPg(t, 'pg-sql196-refuse-', 62580, [
  ...SCHEMA,
  'CREATE ROLE other_owner NOLOGIN;',
], async ({ admin, connectAs }) => {
  const connect = () => connectAs('checksops_admin');
  const absent = { functions: 0, payouts: null, policies: 0 };

  // Before SQL 97 and SQL 106: the engine names the missing predecessors and SQL 97's function; the file refuses.
  const bare = (await inspectReleaseProduction(KEY, { connect, pin: PIN, root: ROOT })).details;
  assert.deepEqual(bare.predecessors, { sql97: false, sql106: false });
  assert.deepEqual(bare.release_sql_inspect.prerequisites_missing, ['public.aws_financial_stepup_log_writer_guard()']);
  for (const failure of ['prerequisites_present', 'predecessors_applied']) assert.ok(bare.precondition_failures.includes(failure), JSON.stringify(bare.precondition_failures));
  assert.equal(bare.already_applied, false);
  const early = await runFile(connectAs);
  assert.equal(early.error?.code, '55000', early.error?.message);
  assert.equal(early.error.message, 'sql196_prerequisite_missing: public.aws_financial_stepup_log_writer_guard()');
  assert.deepEqual(await catalog(admin), absent);
  await applyPredecessors(connectAs);
  assert.deepEqual((await inspectReleaseProduction(KEY, { connect, pin: PIN, root: ROOT })).details.precondition_failures, []);

  // A table of that name with other columns: the engine and the file both refuse.
  await admin.query(`CREATE TABLE ${PAYOUTS} (check_id uuid PRIMARY KEY, enabled boolean); ALTER TABLE ${PAYOUTS} OWNER TO checksops_admin`);
  try {
    const s = (await inspectReleaseProduction(KEY, { connect, pin: PIN, root: ROOT })).details;
    assert.ok(s.precondition_failures.includes('created_tables_absent_or_intended'), JSON.stringify(s.precondition_failures));
    const before = await catalog(admin);
    const unexpected = await runFile(connectAs);
    assert.equal(unexpected.error?.code, '55000', unexpected.error?.message);
    assert.equal(unexpected.error.message, `sql196_unexpected_table: ${PAYOUTS} has columns {check_id,enabled}`);
    assert.deepEqual(await catalog(admin), before);
  } finally {
    await admin.query(`DROP TABLE ${PAYOUTS}`);
  }
  assert.deepEqual(await catalog(admin), absent);

  // A missing prerequisite (a table, a column, a helper, SQL 97's trigger): refused before anything is created.
  for (const [rename, undo, missing] of [
    ['ALTER TABLE public.tenant_users RENAME TO tenant_users_sql196_test', 'ALTER TABLE public.tenant_users_sql196_test RENAME TO tenant_users', 'public.tenant_users'],
    ['ALTER TABLE public.checkalt_deposits RENAME TO checkalt_deposits_sql196_test', 'ALTER TABLE public.checkalt_deposits_sql196_test RENAME TO checkalt_deposits', 'public.checkalt_deposits'],
    ['ALTER TABLE public.check_stakeholders RENAME COLUMN fee_type TO fee_type_sql196_test', 'ALTER TABLE public.check_stakeholders RENAME COLUMN fee_type_sql196_test TO fee_type', 'column public.check_stakeholders.fee_type'],
    ['ALTER TABLE public.check_intake_items RENAME COLUMN amount TO amount_sql196_test', 'ALTER TABLE public.check_intake_items RENAME COLUMN amount_sql196_test TO amount', 'column public.check_intake_items.amount'],
    ['ALTER TABLE public.checkalt_deposits RENAME COLUMN status TO status_sql196_test', 'ALTER TABLE public.checkalt_deposits RENAME COLUMN status_sql196_test TO status', 'column public.checkalt_deposits.status'],
    ['ALTER TABLE public.checkalt_deposits RENAME COLUMN tenant_id TO tenant_id_sql196_test', 'ALTER TABLE public.checkalt_deposits RENAME COLUMN tenant_id_sql196_test TO tenant_id', 'column public.checkalt_deposits.tenant_id'],
    ['ALTER TABLE public.check_intake_items RENAME COLUMN check_stage TO check_stage_sql196_test', 'ALTER TABLE public.check_intake_items RENAME COLUMN check_stage_sql196_test TO check_stage', 'column public.check_intake_items.check_stage'],
    ['ALTER TABLE public.check_intake_items RENAME COLUMN status TO status_sql196_test', 'ALTER TABLE public.check_intake_items RENAME COLUMN status_sql196_test TO status', 'column public.check_intake_items.status'],
    ['ALTER TABLE public.payment_transfers RENAME TO payment_transfers_sql196_test', 'ALTER TABLE public.payment_transfers_sql196_test RENAME TO payment_transfers', 'public.payment_transfers'],
    ['ALTER TABLE public.payment_transfers RENAME COLUMN check_id TO check_id_sql196_test', 'ALTER TABLE public.payment_transfers RENAME COLUMN check_id_sql196_test TO check_id', 'column public.payment_transfers.check_id'],
    ['ALTER TABLE public.financial_stepup_log RENAME COLUMN action_key TO action_key_sql196_test', 'ALTER TABLE public.financial_stepup_log RENAME COLUMN action_key_sql196_test TO action_key', 'column public.financial_stepup_log.action_key'],
    ['ALTER FUNCTION public.is_platform_owner() RENAME TO is_platform_owner_sql196_test', 'ALTER FUNCTION public.is_platform_owner_sql196_test() RENAME TO is_platform_owner', 'public.is_platform_owner()'],
    ['ALTER TABLE public.financial_stepup_log DISABLE TRIGGER aws_financial_stepup_log_writer_guard', 'ALTER TABLE public.financial_stepup_log ENABLE TRIGGER aws_financial_stepup_log_writer_guard', 'trigger public.financial_stepup_log aws_financial_stepup_log_writer_guard'],
    ['ALTER TRIGGER aws_financial_stepup_log_writer_guard ON public.financial_stepup_log RENAME TO guard_sql196_test', 'ALTER TRIGGER guard_sql196_test ON public.financial_stepup_log RENAME TO aws_financial_stepup_log_writer_guard', 'trigger public.financial_stepup_log aws_financial_stepup_log_writer_guard'],
  ]) {
    await admin.query(rename);
    try {
      const r = await runFile(connectAs);
      assert.equal(r.error?.code, '55000', `${rename}: ${r.error?.message}`);
      assert.equal(r.error.message, `sql196_prerequisite_missing: ${missing}`);
      assert.deepEqual(await catalog(admin), absent);
    } finally {
      await admin.query(undo);
    }
  }
  // The applying login does not own a table the functions read: a DEFINER filtered by row security could not read it.
  for (const name of ['financial_stepup_log', 'check_stakeholders', 'checkalt_deposits', 'check_audit_log', 'payment_transfers']) {
    await admin.query(`ALTER TABLE public.${name} OWNER TO other_owner`);
    try {
      const r = await runFile(connectAs);
      assert.equal(r.error?.code, '55000', `${name}: ${r.error?.message}`);
      assert.match(r.error.message, /^sql196_definer_cannot_read: /);
      assert.deepEqual(await catalog(admin), absent);
    } finally {
      await admin.query(`ALTER TABLE public.${name} OWNER TO checksops_admin`);
    }
  }
  // With everything in place the file applies; run again it notices it is current.
  const first = await runFile(connectAs);
  assert.equal(first.error, null, first.error?.message);
  assert.ok(!first.notices.includes('sql196_already_current'));
  const current = { functions: 5, payouts: PAYOUT_COLUMNS, policies: 1 };
  assert.deepEqual(await catalog(admin), current);
  const second = await runFile(connectAs);
  assert.equal(second.error, null, second.error?.message);
  assert.ok(second.notices.includes('sql196_already_current'));
  assert.deepEqual(await catalog(admin), current);
  const after = (await inspectReleaseProduction(KEY, { connect, pin: PIN, root: ROOT })).details;
  assert.equal(after.live_definition_sha256, PIN.intended_replacement_sha256);
  assert.equal(after.already_applied, true);
}));

test('PostgreSQL 16: only a payable check nothing was sent from is paid: a returned, funds_released or disbursed_externally check, a check with a prior payout, a removed stakeholder and another company\'s deposit are never claimed; a turn-off while claimed is refused; two claims at once take different checks; the shares equal the browser\'s arithmetic', { timeout: 600000 }, async (t) => withPg(t, 'pg-sql196-guards-', 62620, SCHEMA, async ({ admin, connectAs }) => {
  await applyPredecessors(connectAs);
  const ran = await runFile(connectAs);
  assert.equal(ran.error, null, ran.error?.message);
  const { api, set, get, claim, clear, refused } = await openApi(connectAs, admin);
  const stage = (check, value, status = value) => admin.query('UPDATE public.check_intake_items SET check_stage = $2::public.check_stage, status = $3 WHERE id = $1', [check, value, status]);
  const leg = async (check, status) => (await admin.query(`INSERT INTO public.payment_transfers (tenant_id, check_id, status, amount_cents, leg_role)
    VALUES ($1, $2, $3, 1000, 'send_wallet') RETURNING id::text`, [TENANT_A, check, status])).rows[0].id;
  const row = async (check) => {
    const r = await payout(admin, check);
    return r ? [r.enabled, r.status, r.last_error, r.send_key] : null;
  };
  const reasons = async (check) => (await admin.query(`SELECT event_type, event_data->>'reason' AS reason FROM public.check_audit_log
    WHERE check_id = $1 AND event_type IN ('auto_payout_stale', 'auto_payout_claimed', 'auto_payout_over_allocated') ORDER BY created_at, id`, [check])).rows
    .map((r) => `${r.event_type}${r.reason ? ` ${r.reason}` : ''}`);
  try {
    const fresh = await stepUp(admin, { user: OWNER_A });
    const arm = async (check) => {
      const r = await set(OWNER_A, check, true, fresh);
      assert.equal(r.status, 'armed', r.error?.message);
    };

    // The step-up a send needs (wallet.fund) does not turn automatic payout on; the row needs its own key.
    refused(await set(OWNER_A, CHECK.a8, true, await stepUp(admin, { user: OWNER_A, action: 'wallet.fund' })), '42501', 'auto_payout_stepup_required');
    assert.equal(await row(CHECK.a8), null);

    // 1) The check itself. Armed before the deposit (any stage on the way to it), then a cleared deposit, then a return,
    // a release of the funds or an outside disbursement: with the deposit row still 'cleared' the job does not take it.
    for (const before of [null, 'review', 'loss_draft', 'endorsing', 'ready_for_deposit', 'deposited']) {
      await stage(CHECK.a8, before);
      await arm(CHECK.a8);
      assert.equal((await set(OWNER_A, CHECK.a8, false)).status, 'off');
    }
    for (const [check, value] of [[CHECK.a8, 'returned'], [CHECK.a9, 'funds_released'], [CHECK.aa, 'disbursed_externally']]) {
      await arm(check);
      await clear(check, TENANT_A);
      assert.equal((await get(OWNER_A, check)).check_payable, true);
      await stage(check, value);
      assert.equal((await get(OWNER_A, check)).check_payable, false);
    }
    assert.deepEqual(await claim([TENANT_A]), []);
    for (const check of [CHECK.a8, CHECK.a9, CHECK.aa]) {
      assert.deepEqual(await row(check), [true, 'stale', 'check_not_payable', false], check);
      assert.deepEqual(await reasons(check), ['auto_payout_stale check_not_payable']);
      // And it cannot be armed again while it is in that state.
      refused(await set(OWNER_A, check, true, fresh), '55000', 'auto_payout_check_not_payable');
      assert.deepEqual(await row(check), [true, 'stale', 'check_not_payable', false], check);
    }
    // A return recorded on the status alone (the stage still Deposited) is not payable either.
    await stage(CHECK.a9, 'deposited', 'returned');
    refused(await set(OWNER_A, CHECK.a9, true, fresh), '55000', 'auto_payout_check_not_payable');
    await stage(CHECK.a9, 'deposited', 'Returned');
    refused(await set(OWNER_A, CHECK.a9, true, fresh), '55000', 'auto_payout_check_not_payable');
    // A cleared deposit on a check that is not in the Deposited stage (here still ready_for_deposit): not taken.
    await stage(CHECK.aa, 'ready_for_deposit');
    await arm(CHECK.aa);
    assert.deepEqual(await claim([TENANT_A]), []);
    assert.deepEqual(await row(CHECK.aa), [true, 'stale', 'check_not_payable', false]);
    assert.equal((await set(OWNER_A, CHECK.aa, false)).status, 'off');
    assert.deepEqual(await claim([TENANT_A]), []);

    // 2) No prior money out. Failed and canceled legs do not count; every other leg of the check does.
    for (const status of ['failed', 'canceled', 'cancelled', 'Failed']) await leg(CHECK.ab, status);
    await leg(CHECK.ac, 'completed'); // another check's leg is not this check's
    assert.equal((await get(OWNER_A, CHECK.ab)).prior_payout, false);
    await arm(CHECK.ab);
    assert.equal((await set(OWNER_A, CHECK.ab, false)).status, 'off');
    for (const status of ['draft', 'ready', 'submitting', 'submitted', 'pending', 'processing', 'completed', 'returned', 'unknown']) {
      const id = await leg(CHECK.ab, status);
      assert.equal((await get(OWNER_A, CHECK.ab)).prior_payout, true, status);
      refused(await set(OWNER_A, CHECK.ab, true, fresh), '55000', 'auto_payout_prior_payout');
      await admin.query('DELETE FROM public.payment_transfers WHERE id = $1', [id]);
    }
    assert.deepEqual(await row(CHECK.ab), [false, 'off', null, false]);
    // Armed while nothing was sent; then someone pays a stakeholder by hand; then the deposit clears: stale, not taken.
    await admin.query('DELETE FROM public.payment_transfers WHERE check_id = $1', [CHECK.ac]);
    await arm(CHECK.ab);
    await leg(CHECK.ab, 'pending');
    await clear(CHECK.ab, TENANT_A);
    assert.deepEqual(await claim([TENANT_A]), []);
    assert.deepEqual(await row(CHECK.ab), [true, 'stale', 'prior_payout', false]);
    assert.deepEqual(await reasons(CHECK.ab), ['auto_payout_stale prior_payout']);
    refused(await set(OWNER_A, CHECK.ab, true, fresh), '55000', 'auto_payout_prior_payout');
    assert.deepEqual(await claim([TENANT_A]), []);

    // A stakeholder removed after the turn-on: the shares no longer match, stale.
    await arm(CHECK.ac);
    assert.equal((await payout(admin, CHECK.ac)).status, 'armed');
    await clear(CHECK.ac, TENANT_A);
    await admin.query('DELETE FROM public.check_stakeholders WHERE id = $1', [LINK.acg]);
    assert.equal((await get(OWNER_A, CHECK.ac)).matches_snapshot, false);
    assert.deepEqual(await claim([TENANT_A]), []);
    assert.deepEqual(await row(CHECK.ac), [true, 'stale', 'shares_changed_since_enabled', false]);
    assert.deepEqual(await reasons(CHECK.ac), ['auto_payout_stale shares_changed_since_enabled']);

    // 6) A cleared deposit row of another company naming this check does not count, whichever companies are asked for.
    await arm(CHECK.ad);
    await stage(CHECK.ad, 'deposited');
    await clear(CHECK.ad, TENANT_B, 'cleared', { move: false });
    await clear(CHECK.ad, TENANT_A, 'submitted');
    assert.deepEqual(await claim([TENANT_A, TENANT_B]), []);
    assert.deepEqual(await row(CHECK.ad), [true, 'armed', null, false]);
    // Its own company's deposit, cleared in another letter case (lower(status), as SQL 123): taken.
    await clear(CHECK.ad, TENANT_A, 'Cleared', { move: false });
    assert.deepEqual((await claim([TENANT_A, TENANT_B])).map((r) => r.check_id), [CHECK.ad]);
    assert.deepEqual(await reasons(CHECK.ad), ['auto_payout_claimed']);

    // 5) While the job holds the check, a turn-off is refused and changes nothing.
    refused(await set(OWNER_A, CHECK.ad, false), '55000', 'auto_payout_in_progress');
    refused(await set(PLATFORM_OWNER, CHECK.ad, false), '55000', 'auto_payout_in_progress');
    assert.deepEqual(await row(CHECK.ad), [true, 'claimed', null, true]);

    // Two claims at once, on two connections: the second skips the row the first holds (SKIP LOCKED) instead of waiting
    // for it or taking it too.
    await arm(CHECK.ae);
    await arm(CHECK.af);
    await clear(CHECK.ae, TENANT_A);
    await clear(CHECK.af, TENANT_A);
    const one = await connectAs('checksops');
    const two = await connectAs('checksops');
    try {
      const CLAIM_SQL = 'SELECT check_id::text FROM public.aws_auto_payouts_claim(now(), $1, $2::uuid[])';
      await one.query('BEGIN');
      await two.query('BEGIN');
      await two.query("SET LOCAL lock_timeout = '5s'"); // a wait for the first connection's row would fail the test
      const took1 = (await one.query(CLAIM_SQL, [1, [TENANT_A]])).rows.map((r) => r.check_id);
      const took2 = (await two.query(CLAIM_SQL, [10, [TENANT_A]])).rows.map((r) => r.check_id);
      const took3 = (await two.query(CLAIM_SQL, [10, [TENANT_A]])).rows.map((r) => r.check_id);
      await one.query('COMMIT');
      await two.query('COMMIT');
      assert.equal(took1.length, 1);
      assert.equal(took2.length, 1);
      assert.deepEqual(took3, []);
      assert.deepEqual([...took1, ...took2].sort(), [CHECK.ae, CHECK.af].sort());
    } finally {
      await one.end();
      await two.end();
    }
    assert.deepEqual([await row(CHECK.ae), await row(CHECK.af)], [[true, 'claimed', null, true], [true, 'claimed', null, true]]);
    assert.deepEqual(await claim([TENANT_A]), []);

    // 3) The shares in cents are the browser's: feePayoutDollars for the same row and check amount, case by case.
    const browserCents = (record, amount) => {
      const dollars = feePayoutDollars(feeFromRecord(record), Number(amount));
      return dollars === '' ? 0 : Math.round(Number(dollars) * 100);
    };
    const sqlCents = async (record, amount) => {
      await admin.query('UPDATE public.check_intake_items SET amount = $2 WHERE id = $1', [CHECK.a0, amount]);
      await admin.query('UPDATE public.check_stakeholders SET fee_type = $2, fee_percent = $3, fee_amount = $4 WHERE id = $1',
        [LINK.a0x, record.fee_type, record.fee_percent, record.fee_amount]);
      // The row as the API returns it to the browser (numeric as text), and the function's answer.
      const read = (await admin.query(`SELECT s.fee_type, s.fee_percent::text AS fee_percent, s.fee_amount::text AS fee_amount, c.amount::text AS amount,
        public.aws_check_auto_payout_shares(c.id) AS shares
        FROM public.check_stakeholders s JOIN public.check_intake_items c ON c.id = s.check_intake_item_id WHERE s.id = $1`, [LINK.a0x])).rows[0];
      assert.equal(read.shares.stakeholders.length, 1);
      assert.equal(read.shares.total_cents, read.shares.stakeholders[0].cents);
      return { cents: read.shares.stakeholders[0].cents, browser: browserCents(read, read.amount) };
    };
    const percent = (value) => ({ fee_type: 'percent', fee_percent: value, fee_amount: null });
    const flat = (value) => ({ fee_type: 'flat', fee_percent: null, fee_amount: value });
    // The named cases, with the cents the browser shows: half cents and products that fall just under or over a half
    // in double precision.
    for (const [record, amount, cents] of [
      [percent('50'), '1.13', 56], // 56.49999999999999 in double precision: 56, where exact decimals would give 57
      [percent('35'), '0.70', 24], // 24.499999999999996
      [percent('15'), '4.30', 64], // 64.49999999999999
      [percent('33.3333'), '200.00', 6667],
      [percent('100'), '123.45', 12345],
      [percent('0'), '500.00', 0],
      [percent('50'), '0.01', 1], // 0.5: a half rounds up (round(float8) would give 0)
      [percent('50'), '0.03', 2],
      [percent('2.5'), '1.00', 3], // 2.5: up (round(float8) would give 2)
      [percent('10'), '1000.00', 10000],
      [flat('250.00'), '1000.00', 25000],
      [flat('1.15'), '1000.00', 115], // 114.99999999999999
      [flat('0.00'), '1000.00', 0],
      [{ fee_type: null, fee_percent: null, fee_amount: null }, '1000.00', 0],
      [percent('50'), '0.00', 0],
    ]) {
      const got = await sqlCents(record, amount);
      const label = `${JSON.stringify(record)} of ${amount}`;
      assert.equal(got.browser, cents, `the browser: ${label}`);
      assert.equal(got.cents, cents, `SQL: ${label}`);
    }
    // A sweep: every pair agrees with the browser.
    let compared = 0;
    for (const p of ['0.0001', '0.5', '1', '2.5', '7.5', '12.5', '15', '17.5', '33.3333', '35', '37.5', '50', '66.6667', '87.5', '99.9999', '100']) {
      for (const amount of ['0.01', '0.03', '0.05', '0.70', '1.00', '1.13', '1.15', '2.30', '4.30', '10.05', '200.00', '999.99', '1234.56', '1005.35', '9999999.99']) {
        const got = await sqlCents(percent(p), amount);
        assert.equal(got.cents, got.browser, `${p} percent of ${amount}`);
        compared += 1;
      }
    }
    for (const value of ['0.01', '0.29', '0.57', '1.10', '1.15', '4.35', '8.20', '19.99', '1005.35', '9999999.99']) {
      const got = await sqlCents(flat(value), '100.00');
      assert.equal(got.cents, got.browser, `flat ${value}`);
      assert.equal(got.cents, Math.round(Number(value) * 100));
      compared += 1;
    }
    assert.equal(compared, 250);
  } finally {
    await api.end();
  }
}));
