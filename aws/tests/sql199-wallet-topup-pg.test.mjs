/**
 * SQL 199 (aws/workflows/sql/199_wallet_topup.sql) on PostgreSQL 16, through its production tool, the owner the
 * non-superuser checksops_admin login (production's admin login, which applies the file). Owner 2026-12-17: "add pull
 * early to part 2", "Build Part 2": a company keeps money in its wallet (the daily robot) and can have the shortfall of
 * a check pulled from its bank when the check is sent to Check Alt (the early robot). SQL 97, SQL 106, SQL 196 and SQL
 * 197, the real files, are applied as the owner first; the API calls run as checksops with request.app_user_id set, the
 * job's calls with no signed-in user.
 *
 *   - one apply through the production tool reaches the intended fingerprint from SQL 197's claim; the two tables are
 *     owned by the login, RLS on, one SELECT policy each, SELECT only for checksops and authenticated; the setter is
 *     EXECUTE checksops and authenticated, the job's three functions and the claim checksops only;
 *   - a member turns 'daily' and 'early' on only with their own fresh 'wallet.topup_authorize' step-up for the company
 *     (another action key, a stale one, another user's, another company's refused) and off with none; a non-member and
 *     no sign-in are refused; the platform owner can only turn off;
 *   - the job's take refuses (writing nothing) robot_off, member_gone, no_funding_bank, early_check_invalid,
 *     early_already_pulled, daily_already_pulled, limit_reached and nothing_to_pull, and caps the amount at
 *     maximum_single_pull_cents and at what is left of maximum_daily_pull_cents for the UTC date (a failed pull moved
 *     nothing and does not count);
 *   - the finish moves claimed -> submitted / failed / unknown, submitted -> completed / failed / returned, unknown -> any;
 *     final states and other transitions are refused; a returned pull and a failed pull that reached Moov (a transfer id)
 *     turn both robots off with stopped_reason; a pull that failed before Moov gave it a transfer id stops nothing;
 *     turning a robot on again clears the stop; open pulls are the claimed, submitted and unknown ones, oldest first;
 *   - the replaced aws_auto_payouts_claim skips an armed check with a cleared deposit while its early pull is claimed,
 *     submitted or unknown, and takes it once that pull completed or failed; a check with no early pull is taken at once;
 *   - grants: authenticated cannot execute the claim, finish or open-pulls functions, and no API role can insert, update
 *     or delete either table;
 *   - refused (55000) without SQL 196 (sql199_prerequisite_missing), without a funding-settings column, and when the
 *     applying login cannot read past row security (sql199_definer_cannot_read); with SQL 196 but not SQL 197 the engine
 *     refuses (predecessors_applied). Nothing is created each time.
 *
 * Run: node --test aws/tests/sql199-wallet-topup-pg.test.mjs (needs PostgreSQL 16; as root the PG helpers run the server
 * as the ubuntu account).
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
import { MEMBER_A, MEMBER_B, PLATFORM_OWNER, TENANT_A, TENANT_B, pgSkipReason, releaseFixture } from './helpers/release-sql-pg.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '../..');
const KEY = 'sql199';
const CLAIM = 'public.aws_auto_payouts_claim(timestamp with time zone, integer, uuid[])';
const SET = 'public.aws_set_wallet_topup(uuid, text, boolean, uuid)';
const TAKE = 'public.aws_wallet_topup_claim(uuid, text, uuid, bigint, timestamp with time zone)';
const FINISH = 'public.aws_wallet_topup_finish(uuid, text, text, text)';
const OPEN = 'public.aws_wallet_topup_open_pulls(uuid[])';
const ROBOTS = 'public.tenant_wallet_topup';
const PULLS = 'public.wallet_topup_pulls';
const STAGING_REF = 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/0000000000';
const PIN = loadReleaseProductionPin(KEY, ROOT);
const TEXT = fs.readFileSync(path.join(ROOT, PIN.filename), 'utf8');
const SQL196 = fs.readFileSync(path.join(ROOT, 'aws/workflows/sql/196_check_auto_payouts.sql'), 'utf8');
const SQL197 = fs.readFileSync(path.join(ROOT, 'aws/workflows/sql/197_auto_payout_deposit_age_fallback.sql'), 'utf8');
const SQL97 = fs.readFileSync(path.join(ROOT, 'aws/workflows/sql/97_financial_stepup_log_server_writer.sql'), 'utf8');
const SQL106 = fs.readFileSync(path.join(ROOT, 'aws/workflows/sql/106_financial_stepup_log_append_only.sql'), 'utf8');
/** The pre-state: SQL 197's claim (derived from SQL 197's bytes), everything else of the file absent. */
const PRE = releaseStateHash(KEY, { functions: { [CLAIM]: releaseIntendedState('sql197', SQL197).functions[CLAIM] } });
const SQL197_CLAIM = releaseFunctionDefinitions(SQL197).aws_auto_payouts_claim.prosrc;
const NEW_CLAIM = releaseFunctionDefinitions(TEXT).aws_auto_payouts_claim.prosrc;
/** The step-up action a turn-on needs: its own key. */
const ACTION = 'wallet.topup_authorize';
const LOGIN_SESSION = 'c1990000-sub:jti:c1990000-origin';
/** A second member of tenant A, who later leaves the company. */
const MEMBER_A2 = 'c1990000-0000-4000-8000-0000000000a2';
const UNKNOWN = 'c1990000-0000-4000-8000-0000000000ff';
const BANK_A = 'c1990000-0000-4000-8000-00000000ba0a';
/**
 * Checks of tenant A, $100.00 each with one $10.00 flat stakeholder, in the Deposited stage: e1 (its early pull
 * completes), e2 (its early pull fails before Moov), e3 (no early pull), e4 (early pull refused: the day's limit
 * reached), e5 (taken by member_gone), e6 (used for the stopped robots); b1 is tenant B's.
 */
const NAMES = ['e1', 'e2', 'e3', 'e4', 'e5', 'e6'];
const CHECK = Object.freeze({
  ...Object.fromEntries(NAMES.map((name, i) => [name, `c1990000-0000-4000-8000-0000000c${String(i + 1).padStart(4, '0')}`])),
  b1: 'c1990000-0000-4000-8000-0000000c00b1',
});
const LINK = Object.freeze(Object.fromEntries(NAMES.map((name, i) => [name, `c1990000-0000-4000-8000-0000000d${String(i + 1).padStart(4, '0')}`])));
const ACCOUNT_A = 'c1990000-0000-4000-8000-0000000acc0a';
const NAME_OF = Object.freeze(Object.fromEntries(Object.entries(CHECK).map(([name, id]) => [id, name])));

/**
 * What SQL 196, SQL 197 and SQL 199 read beyond the release fixture: SQL 197's schema (as aws/tests/sql197-auto-payout-
 * deposit-age-fallback-pg.test.mjs builds it) and the funding settings (the columns SQL 199 reads, as the Lovable
 * migration has them), row security on. Run as the superuser before the handover to checksops_admin.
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
CREATE TABLE public.tenant_wallet_funding_settings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id uuid NOT NULL UNIQUE REFERENCES public.tenants(id) ON DELETE CASCADE,
  auto_funding_enabled boolean NOT NULL DEFAULT false, funding_bank_account_id uuid,
  target_wallet_balance_cents bigint NOT NULL DEFAULT 0 CHECK (target_wallet_balance_cents >= 0),
  maximum_single_pull_cents bigint NOT NULL DEFAULT 2500000 CHECK (maximum_single_pull_cents >= 0),
  maximum_daily_pull_cents bigint NOT NULL DEFAULT 5000000 CHECK (maximum_daily_pull_cents >= 0),
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now());
ALTER TABLE public.tenant_wallet_funding_settings ENABLE ROW LEVEL SECURITY;
`;
/** The second member, the checks and their stakeholder links. */
const ROWS = `
INSERT INTO public.tenant_users (tenant_id, user_id, role) VALUES ('${TENANT_A}', '${MEMBER_A2}', 'viewer');
INSERT INTO public.stakeholder_accounts (id, tenant_id, name) VALUES ('${ACCOUNT_A}', '${TENANT_A}', 'One');
INSERT INTO public.check_intake_items (id, tenant_id, amount, check_stage, status) VALUES
  ${NAMES.map((name) => `('${CHECK[name]}', '${TENANT_A}', 100.00, 'deposited', 'deposited')`).join(',\n  ')},
  ('${CHECK.b1}', '${TENANT_B}', 100.00, 'deposited', 'deposited');
INSERT INTO public.check_stakeholders (id, check_intake_item_id, stakeholder_account_id, tenant_id, fee_type, fee_percent, fee_amount) VALUES
  ${NAMES.map((name) => `('${LINK[name]}', '${CHECK[name]}', '${ACCOUNT_A}', '${TENANT_A}', 'flat', NULL, 10.00)`).join(',\n  ')};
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
const consumedPath = () => path.join(os.tmpdir(), `sql199-pg-consumed-${process.pid}-${Math.random().toString(16).slice(2)}.json`);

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
const bodyOf = async (admin, identity) => (await admin.query('SELECT p.prosrc FROM pg_catalog.pg_proc p WHERE p.oid = pg_catalog.to_regprocedure($1)', [identity])).rows[0]?.prosrc ?? null;
const relationExists = async (admin, name) => (await admin.query('SELECT pg_catalog.to_regclass($1) IS NOT NULL AS e', [name])).rows[0].e;

/**
 * A step-up row as the server writes it (SQL 97: app.stepup_writer set in the inserting transaction), `age` seconds
 * old; returns its id.
 */
async function stepUp(admin, { user, tenant = TENANT_A, action = ACTION, age = 5 }) {
  await admin.query('BEGIN');
  try {
    await admin.query("SELECT set_config('app.stepup_writer', '1', true)");
    const { rows } = await admin.query(`INSERT INTO public.financial_stepup_log (user_id, tenant_id, action_key, factor_type, succeeded, metadata, created_at)
      VALUES ($1, $2, $3, 'totp', true, $4::jsonb, clock_timestamp() - make_interval(secs => $5)) RETURNING id::text`,
    [user, tenant, action, JSON.stringify({ source: 'app_financial_totp', login_session: LOGIN_SESSION }), age]);
    await admin.query('COMMIT');
    return rows[0].id;
  } catch (error) {
    await admin.query('ROLLBACK');
    throw error;
  }
}

/** No request.app_user_id at all (the job, or a call with no sign-in). */
const NONE = Symbol('no sign-in');

test('PostgreSQL 16: SQL 199 through its production tool: the robots turn on only with a fresh wallet.topup_authorize step-up of a member; the job\'s take refuses and caps as the plan says; the finish stops both robots on a returned pull or a failed one that reached Moov; an armed check waits for its early pull; the grants', { timeout: 600000 }, async (t) => withPg(t, 'pg-sql199-', 63040, [BASE_SCHEMA, ROWS], async ({ admin, connectAs }) => {
  const connect = () => connectAs('checksops_admin');
  assert.equal((await runAsOwner(connectAs, DEFAULT_PRIVILEGES, SQL106, SQL97, SQL196, SQL197)).error, null);
  const s = (await inspectReleaseProduction(KEY, { connect, pin: PIN, root: ROOT })).details;
  assert.deepEqual(s.precondition_failures, [], JSON.stringify(s.release_sql_inspect));
  assert.deepEqual(s.release_sql_inspect.prerequisites_missing, []);
  assert.deepEqual(s.predecessors, { sql97: true, sql106: true, sql197: true });
  assert.equal(s.already_applied, false);
  assert.equal(s.live_definition_sha256, PRE);
  assert.equal(await bodyOf(admin, CLAIM), SQL197_CLAIM);

  const api = await connectAs('checksops');
  const as = async (user, sql, params = []) => {
    await api.query('BEGIN');
    try {
      if (user !== NONE) await api.query("SELECT set_config('request.app_user_id', $1, true)", [user]);
      const res = await api.query(sql, params);
      await api.query('COMMIT');
      return { rows: res.rows, error: null };
    } catch (error) {
      await api.query('ROLLBACK');
      return { rows: null, error };
    }
  };
  const refused = (r, code, message, why = message) => {
    assert.ok(r.error, `expected ${code} ${message}: ${why}`);
    assert.equal(r.error.code, code, `${why}: ${r.error.message}`);
    assert.equal(r.error.message, message, why);
  };
  const set = async (user, tenant, kind, enabled, stepup = null) => {
    const r = await as(user, 'SELECT public.aws_set_wallet_topup($1, $2, $3, $4) AS result', [tenant, kind, enabled, stepup]);
    return r.error ? { error: r.error } : r.rows[0].result;
  };
  const take = async (tenant, kind, check, cents, at) => {
    const r = await as(NONE, 'SELECT public.aws_wallet_topup_claim($1, $2, $3, $4, $5) AS result', [tenant, kind, check, cents, at]);
    return r.error ? { error: r.error } : r.rows[0].result;
  };
  const finish = async (pull, status, transfer = null, error = null) => {
    const r = await as(NONE, 'SELECT public.aws_wallet_topup_finish($1, $2, $3, $4) AS result', [pull, status, transfer, error]);
    return r.error ? { error: r.error } : r.rows[0].result;
  };
  const openPulls = async (tenants) => {
    const r = await as(NONE, 'SELECT pull_id::text, tenant_id::text, kind, check_id::text, amount_cents::int AS amount, status FROM public.aws_wallet_topup_open_pulls($1::uuid[])', [tenants]);
    assert.equal(r.error, null, r.error?.message);
    return r.rows;
  };
  const payouts = async () => {
    const r = await as(NONE, 'SELECT check_id::text FROM public.aws_auto_payouts_claim($1, NULL, $2::uuid[])', ['2026-12-18T15:00:00Z', [TENANT_A]]);
    assert.equal(r.error, null, r.error?.message);
    return r.rows.map((row) => NAME_OF[row.check_id]).sort();
  };
  const robot = async (tenant = TENANT_A) => (await admin.query(`SELECT daily_enabled, daily_enabled_by::text, daily_stepup_log_id::text, early_enabled,
    early_enabled_by::text, early_stepup_log_id::text, stopped_at IS NOT NULL AS stopped, stopped_reason FROM ${ROBOTS} WHERE tenant_id = $1`, [tenant])).rows[0] ?? null;
  const pullRows = async () => (await admin.query(`SELECT count(*)::int AS n FROM ${PULLS}`)).rows[0].n;
  const D1 = '2026-12-18T14:00:00Z';
  const D2 = '2026-12-19T14:00:00Z';
  const D3 = '2026-12-20T14:00:00Z';
  try {
    // Arm the automatic payout of e1, e2 and e3 (SQL 196's turn-on, its own step-up action), before SQL 199.
    for (const name of ['e1', 'e2', 'e3']) {
      const stepup = await stepUp(admin, { user: MEMBER_A, action: 'payout.auto_arm' });
      const r = await as(MEMBER_A, 'SELECT public.aws_set_check_auto_payout($1, true, $2) AS result', [CHECK[name], stepup]);
      assert.equal(r.rows?.[0]?.result?.status, 'armed', `${name}: ${r.error?.message}`);
    }

    const pin = authorized(PIN, PRE);
    const applied = await executeReleaseProductionApply(KEY, manifest(pin), { root: ROOT, pin, connect, consumedPath: consumedPath() });
    assert.equal(applied.ok, true, JSON.stringify(applied));
    assert.equal(applied.details.receipt.before_hash, PRE);
    assert.equal(applied.details.receipt.after_hash, PIN.intended_replacement_sha256);
    assert.equal(await bodyOf(admin, CLAIM), NEW_CLAIM);

    // The tables: owned by the login, RLS on (not forced), one policy, no trigger, SELECT only for checksops and
    // authenticated (the default privileges' grants revoked).
    for (const [name, policy] of [[ROBOTS, 'aws_select_tenant_wallet_topup'], [PULLS, 'aws_select_wallet_topup_pulls']]) {
      const table = (await admin.query(`SELECT pg_catalog.pg_get_userbyid(c.relowner) AS owner, c.relrowsecurity AS rls, c.relforcerowsecurity AS forced,
        ARRAY(SELECT p.polname::text FROM pg_catalog.pg_policy p WHERE p.polrelid = c.oid ORDER BY 1)::text[] AS policies,
        ARRAY(SELECT g.tgname::text FROM pg_catalog.pg_trigger g WHERE g.tgrelid = c.oid AND NOT g.tgisinternal ORDER BY 1)::text[] AS triggers,
        ARRAY(SELECT a.grantee::regrole::text || ' ' || a.privilege_type FROM pg_catalog.aclexplode(c.relacl) a WHERE a.grantee <> c.relowner ORDER BY 1)::text[] AS grants
        FROM pg_catalog.pg_class c WHERE c.oid = $1::regclass`, [name])).rows[0];
      assert.deepEqual(table, { owner: 'checksops_admin', rls: true, forced: false, policies: [policy], triggers: [], grants: ['authenticated SELECT', 'checksops SELECT'] }, name);
    }
    const API = ['authenticated', 'checksops', 'checksops_admin'];
    const JOB = ['checksops', 'checksops_admin'];
    for (const [fn, grantees, authenticated] of [[SET, API, true], [TAKE, JOB, false], [FINISH, JOB, false], [OPEN, JOB, false], [CLAIM, JOB, false]]) {
      const f = (await admin.query(`SELECT pg_catalog.pg_get_userbyid(p.proowner) AS owner, p.prosecdef AS definer, p.proconfig::text[] AS config,
        ARRAY(SELECT CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE a.grantee::regrole::text END FROM pg_catalog.aclexplode(p.proacl) a ORDER BY 1)::text[] AS grantees,
        has_function_privilege('authenticated', p.oid, 'EXECUTE') AS authenticated, has_function_privilege('anon', p.oid, 'EXECUTE') AS anon
        FROM pg_catalog.pg_proc p WHERE p.oid = $1::regprocedure`, [fn])).rows[0];
      assert.deepEqual(f, { owner: 'checksops_admin', definer: true, config: ['search_path=public', 'row_security=off'], grantees, authenticated, anon: false }, fn);
    }
    // Grants in use: authenticated cannot run the job's functions, and no API role writes either table.
    const writes = [
      `INSERT INTO ${ROBOTS} (tenant_id) VALUES ('${TENANT_A}')`, `UPDATE ${ROBOTS} SET daily_enabled = false`, `DELETE FROM ${ROBOTS}`,
      `INSERT INTO ${PULLS} (tenant_id, kind, business_date, amount_cents, acted_as, stepup_log_id) VALUES ('${TENANT_A}', 'daily', '2026-12-18', 1, '${MEMBER_A}', '${UNKNOWN}')`,
      `UPDATE ${PULLS} SET status = 'completed'`, `DELETE FROM ${PULLS}`,
    ];
    for (const sql of writes) {
      for (const user of [MEMBER_A, PLATFORM_OWNER]) assert.equal((await as(user, sql)).error?.code, '42501', sql);
    }
    const web = await connectAs('checksops');
    try {
      await web.query('SET ROLE authenticated');
      for (const sql of [...writes, `SELECT public.aws_wallet_topup_claim('${TENANT_A}', 'daily', NULL, 100, now())`,
        `SELECT public.aws_wallet_topup_finish('${UNKNOWN}', 'completed', NULL, NULL)`,
        `SELECT * FROM public.aws_wallet_topup_open_pulls(ARRAY['${TENANT_A}']::uuid[])`,
        `SELECT * FROM public.aws_auto_payouts_claim(now(), 10, ARRAY['${TENANT_A}']::uuid[])`]) {
        await assert.rejects(web.query(sql), { code: '42501' }, sql);
      }
    } finally {
      await web.end();
    }

    // Turning on: refused for a non-member and with no sign-in, a bad kind; then the step-up rules.
    const own = await stepUp(admin, { user: MEMBER_A });
    refused(await set(MEMBER_B, TENANT_A, 'daily', true, await stepUp(admin, { user: MEMBER_B, tenant: TENANT_A })), '42501', 'wallet_topup_forbidden');
    refused(await set(MEMBER_B, TENANT_A, 'daily', false), '42501', 'wallet_topup_forbidden');
    refused(await set(NONE, TENANT_A, 'daily', true, own), '42501', 'wallet_topup_forbidden');
    refused(await set(MEMBER_A, TENANT_A, 'weekly', true, own), '22023', 'wallet_topup_invalid');
    refused(await set(MEMBER_A, null, 'daily', true, own), '22023', 'wallet_topup_invalid');
    refused(await set(MEMBER_A, TENANT_A, 'daily', null, own), '22023', 'wallet_topup_invalid');
    refused(await set(MEMBER_A, TENANT_A, 'daily', true), '42501', 'wallet_topup_stepup_required', 'none named');
    refused(await set(MEMBER_A, TENANT_A, 'daily', true, UNKNOWN), '42501', 'wallet_topup_stepup_required', 'no such row');
    for (const [why, row] of [
      ['the wallet.fund action', { user: MEMBER_A, action: 'wallet.fund' }],
      ['the payout.auto_arm action', { user: MEMBER_A, action: 'payout.auto_arm' }],
      ['older than 900 seconds', { user: MEMBER_A, age: 905 }],
      ['another user\'s', { user: MEMBER_A2 }],
      ['another company\'s', { user: MEMBER_A, tenant: TENANT_B }],
    ]) {
      refused(await set(MEMBER_A, TENANT_A, 'daily', true, await stepUp(admin, row)), '42501', 'wallet_topup_stepup_required', why);
      refused(await set(MEMBER_A, TENANT_A, 'early', true, await stepUp(admin, row)), '42501', 'wallet_topup_stepup_required', why);
    }
    // The platform owner cannot turn a robot on, even with a step-up of its own.
    refused(await set(PLATFORM_OWNER, TENANT_A, 'daily', true, await stepUp(admin, { user: PLATFORM_OWNER })), '42501', 'wallet_topup_forbidden');
    assert.equal(await robot(), null);
    assert.equal(await pullRows(), 0);

    // No robot row: the job's take answers robot_off and writes nothing.
    assert.deepEqual(await take(TENANT_A, 'daily', null, 1000, D1), { ok: false, reason: 'robot_off' });

    // A member turns both on with their own fresh step-up.
    assert.deepEqual(await set(MEMBER_A, TENANT_A, 'daily', true, own),
      { ok: true, tenant_id: TENANT_A, daily_enabled: true, early_enabled: false, stopped_at: null, stopped_reason: null });
    const ownEarly = await stepUp(admin, { user: MEMBER_A });
    assert.deepEqual(await set(MEMBER_A, TENANT_A, 'early', true, ownEarly),
      { ok: true, tenant_id: TENANT_A, daily_enabled: true, early_enabled: true, stopped_at: null, stopped_reason: null });
    assert.deepEqual(await robot(), { daily_enabled: true, daily_enabled_by: MEMBER_A, daily_stepup_log_id: own, early_enabled: true,
      early_enabled_by: MEMBER_A, early_stepup_log_id: ownEarly, stopped: false, stopped_reason: null });
    // Off needs no step-up; the last turn-on stays recorded; on again with a fresh one.
    assert.equal((await set(MEMBER_A, TENANT_A, 'daily', false)).daily_enabled, false);
    assert.equal((await robot()).daily_stepup_log_id, own);
    assert.deepEqual(await take(TENANT_A, 'daily', null, 1000, D1), { ok: false, reason: 'robot_off' });
    assert.equal((await set(MEMBER_A, TENANT_A, 'daily', true, await stepUp(admin, { user: MEMBER_A }))).daily_enabled, true);
    // The platform owner turns off (a robot of tenant B with no row: still answers).
    assert.deepEqual(await set(PLATFORM_OWNER, TENANT_B, 'early', false),
      { ok: true, tenant_id: TENANT_B, daily_enabled: false, early_enabled: false, stopped_at: null, stopped_reason: null });
    refused(await set(PLATFORM_OWNER, UNKNOWN, 'early', false), '42501', 'wallet_topup_forbidden');
    // Members read their own company's robot row only.
    assert.deepEqual((await as(MEMBER_A, `SELECT tenant_id::text AS t FROM ${ROBOTS}`)).rows, [{ t: TENANT_A }]);
    assert.deepEqual((await as(MEMBER_B, `SELECT tenant_id::text AS t FROM ${ROBOTS}`)).rows, []);

    // No funding settings, then settings with no bank: no_funding_bank. Robot off for tenant B: robot_off.
    assert.deepEqual(await take(TENANT_A, 'daily', null, 1000, D1), { ok: false, reason: 'no_funding_bank' });
    await admin.query('INSERT INTO public.tenant_wallet_funding_settings (tenant_id, maximum_single_pull_cents, maximum_daily_pull_cents) VALUES ($1, 5000, 8000)', [TENANT_A]);
    assert.deepEqual(await take(TENANT_A, 'early', CHECK.e1, 1000, D1), { ok: false, reason: 'no_funding_bank' });
    await admin.query('UPDATE public.tenant_wallet_funding_settings SET funding_bank_account_id = $1 WHERE tenant_id = $2', [BANK_A, TENANT_A]);
    assert.deepEqual(await take(TENANT_B, 'daily', null, 1000, D1), { ok: false, reason: 'robot_off' });
    assert.deepEqual(await take(TENANT_A, 'daily', null, 0, D1), { ok: false, reason: 'nothing_to_pull' });
    assert.deepEqual(await take(TENANT_A, 'daily', null, null, D1), { ok: false, reason: 'nothing_to_pull' });
    refused(await take(TENANT_A, 'daily', CHECK.e1, 1000, D1), '22023', 'wallet_topup_invalid');
    refused(await take(TENANT_A, 'weekly', null, 1000, D1), '22023', 'wallet_topup_invalid');
    assert.deepEqual(await take(TENANT_A, 'early', null, 1000, D1), { ok: false, reason: 'early_check_invalid' });
    assert.deepEqual(await take(TENANT_A, 'early', CHECK.b1, 1000, D1), { ok: false, reason: 'early_check_invalid' });
    assert.deepEqual(await take(TENANT_A, 'early', UNKNOWN, 1000, D1), { ok: false, reason: 'early_check_invalid' });
    assert.equal(await pullRows(), 0);

    // Day 1. The daily pull: 7000 asked, capped at the 5000 per transfer; one per date.
    const daily1 = await take(TENANT_A, 'daily', null, 7000, D1);
    assert.equal(daily1.ok, true, JSON.stringify(daily1));
    assert.equal(daily1.amount_cents, 5000);
    assert.equal(daily1.funding_bank_account_id, BANK_A);
    assert.equal(daily1.acted_as, MEMBER_A);
    assert.equal(daily1.stepup_log_id, (await robot()).daily_stepup_log_id);
    assert.deepEqual(await take(TENANT_A, 'daily', null, 100, '2026-12-18T23:59:59Z'), { ok: false, reason: 'daily_already_pulled' });
    // Early pulls of the same UTC date share the 8000 per day: e1 gets 2000 of 2000 asked, e2 1000 of 4000 (what is
    // left), e4 nothing (limit_reached, no row); e1 again is early_already_pulled.
    const early1 = await take(TENANT_A, 'early', CHECK.e1, 2000, D1);
    assert.equal(early1.ok, true, JSON.stringify(early1));
    assert.equal(early1.amount_cents, 2000);
    assert.equal(early1.stepup_log_id, ownEarly);
    const early2 = await take(TENANT_A, 'early', CHECK.e2, 4000, D1);
    assert.equal(early2.amount_cents, 1000);
    assert.deepEqual(await take(TENANT_A, 'early', CHECK.e4, 500, D1), { ok: false, reason: 'limit_reached' });
    assert.deepEqual(await take(TENANT_A, 'early', CHECK.e1, 500, D2), { ok: false, reason: 'early_already_pulled' });
    assert.equal(await pullRows(), 3);
    // An early take writes the check's audit row.
    assert.deepEqual((await admin.query(`SELECT check_id::text, event_type, (event_data->>'amount_cents')::int AS amount FROM public.check_audit_log
      WHERE event_type LIKE 'wallet_topup_%' ORDER BY created_at, id`)).rows.map((r) => `${NAME_OF[r.check_id]} ${r.event_type} ${r.amount}`),
    ['e1 wallet_topup_early_claimed 2000', 'e2 wallet_topup_early_claimed 1000']);
    // Members read their company's pulls; another company's member none.
    assert.equal((await as(MEMBER_A, `SELECT count(*)::int AS n FROM ${PULLS}`)).rows[0].n, 3);
    assert.equal((await as(MEMBER_B, `SELECT count(*)::int AS n FROM ${PULLS}`)).rows[0].n, 0);

    // The automatic payout: e1, e2 and e3 armed; their deposits clear. e3 has no early pull and is taken at once; e1 and
    // e2 wait while their pulls are claimed.
    for (const name of ['e1', 'e2', 'e3']) {
      await admin.query("INSERT INTO public.checkalt_deposits (check_intake_item_id, tenant_id, status) VALUES ($1, $2, 'cleared')", [CHECK[name], TENANT_A]);
    }
    assert.deepEqual(await payouts(), ['e3']);
    // e1 submitted (a transfer id), e2 unknown: still waiting.
    assert.deepEqual(await finish(early1.pull_id, 'submitted', 'moov-e1'), { ok: true, pull_id: early1.pull_id, status: 'submitted', robots_stopped: false });
    assert.deepEqual(await finish(early2.pull_id, 'unknown', null, 'timeout'), { ok: true, pull_id: early2.pull_id, status: 'unknown', robots_stopped: false });
    assert.deepEqual(await payouts(), []);
    // Oldest first by the run time the job passed (all three of the same run here, so sorted for the comparison).
    assert.deepEqual((await openPulls([TENANT_A, TENANT_B])).map((p) => `${p.kind} ${NAME_OF[p.check_id] || '-'} ${p.amount} ${p.status}`).sort(),
      ['daily - 5000 claimed', 'early e1 2000 submitted', 'early e2 1000 unknown']);
    assert.deepEqual(await openPulls(null), []);
    assert.deepEqual(await openPulls([TENANT_B]), []);
    // Transitions the finish refuses.
    refused(await finish(early1.pull_id, 'unknown'), '22023', 'wallet_topup_finish_invalid', 'submitted -> unknown');
    refused(await finish(daily1.pull_id, 'completed'), '22023', 'wallet_topup_finish_invalid', 'claimed -> completed');
    refused(await finish(daily1.pull_id, 'returned'), '22023', 'wallet_topup_finish_invalid', 'claimed -> returned');
    refused(await finish(daily1.pull_id, 'claimed'), '22023', 'wallet_topup_finish_invalid', 'to claimed');
    refused(await finish(daily1.pull_id, null), '22023', 'wallet_topup_finish_invalid', 'no status');
    refused(await finish(UNKNOWN, 'submitted'), 'P0002', 'wallet_topup_pull_not_found');
    // e1's pull lands: the payout takes it. e2's fails before Moov gave it a transfer id (never sent): the robots stay
    // on, the payout takes e2 too.
    assert.deepEqual(await finish(early1.pull_id, 'completed'), { ok: true, pull_id: early1.pull_id, status: 'completed', robots_stopped: false });
    assert.deepEqual(await payouts(), ['e1']);
    assert.deepEqual(await finish(early2.pull_id, 'failed', null, 'bank account not verified'),
      { ok: true, pull_id: early2.pull_id, status: 'failed', robots_stopped: false });
    assert.equal((await robot()).daily_enabled, true);
    assert.equal((await robot()).early_enabled, true);
    assert.equal((await robot()).stopped, false);
    assert.deepEqual(await payouts(), ['e2']);
    refused(await finish(early1.pull_id, 'returned'), '55000', 'wallet_topup_pull_final', 'completed is final');
    refused(await finish(early2.pull_id, 'submitted'), '55000', 'wallet_topup_pull_final', 'failed is final');
    const e2 = (await admin.query(`SELECT status, moov_transfer_id, last_error, finished_at IS NOT NULL AS finished FROM ${PULLS} WHERE id = $1`, [early2.pull_id])).rows[0];
    assert.deepEqual(e2, { status: 'failed', moov_transfer_id: null, last_error: 'bank account not verified', finished: true });
    // The failed pull moved nothing: it no longer counts against the day (8000 - 5000 - 2000 = 1000 left).
    const early4 = await take(TENANT_A, 'early', CHECK.e4, 3000, D1);
    assert.equal(early4.amount_cents, 1000);

    // The daily pull reached Moov and then failed: both robots off, pull_failed.
    assert.equal((await finish(daily1.pull_id, 'submitted', 'moov-d1')).robots_stopped, false);
    assert.deepEqual(await finish(daily1.pull_id, 'failed', null, 'R01 insufficient funds'),
      { ok: true, pull_id: daily1.pull_id, status: 'failed', robots_stopped: true });
    assert.deepEqual(await robot(), { daily_enabled: false, daily_enabled_by: MEMBER_A, daily_stepup_log_id: (await robot()).daily_stepup_log_id,
      early_enabled: false, early_enabled_by: MEMBER_A, early_stepup_log_id: ownEarly, stopped: true, stopped_reason: 'pull_failed' });
    assert.equal((await admin.query(`SELECT moov_transfer_id FROM ${PULLS} WHERE id = $1`, [daily1.pull_id])).rows[0].moov_transfer_id, 'moov-d1');
    assert.deepEqual(await take(TENANT_A, 'daily', null, 1000, D2), { ok: false, reason: 'robot_off' });
    assert.deepEqual(await take(TENANT_A, 'early', CHECK.e6, 1000, D2), { ok: false, reason: 'robot_off' });
    // Turning a robot on again clears the stop.
    assert.deepEqual(await set(MEMBER_A, TENANT_A, 'daily', true, await stepUp(admin, { user: MEMBER_A })),
      { ok: true, tenant_id: TENANT_A, daily_enabled: true, early_enabled: false, stopped_at: null, stopped_reason: null });
    assert.equal((await set(MEMBER_A, TENANT_A, 'early', true, await stepUp(admin, { user: MEMBER_A }))).early_enabled, true);

    // Day 2: a fresh day's limit. e4's pull (claimed -> submitted -> returned) turns both robots off, pull_returned.
    const daily2 = await take(TENANT_A, 'daily', null, 3000, D2);
    assert.equal(daily2.amount_cents, 3000);
    assert.equal((await finish(early4.pull_id, 'submitted', 'moov-e4')).status, 'submitted');
    assert.deepEqual(await finish(early4.pull_id, 'returned', null, 'R10'), { ok: true, pull_id: early4.pull_id, status: 'returned', robots_stopped: true });
    assert.equal((await robot()).stopped_reason, 'pull_returned');
    assert.equal((await robot()).daily_enabled, false);
    assert.equal((await robot()).early_enabled, false);
    // A pull still open can be followed up while the robots are off: unknown -> completed stops nothing.
    assert.equal((await finish(daily2.pull_id, 'unknown')).status, 'unknown');
    assert.deepEqual(await finish(daily2.pull_id, 'completed', 'moov-d2'), { ok: true, pull_id: daily2.pull_id, status: 'completed', robots_stopped: false });
    assert.deepEqual(await openPulls([TENANT_A]), []);
    const events = (await admin.query(`SELECT check_id::text, event_type, event_data->>'robots_stopped' AS stopped FROM public.check_audit_log
      WHERE event_type LIKE 'wallet_topup_%' ORDER BY created_at, id`)).rows.map((r) => `${NAME_OF[r.check_id]} ${r.event_type}${r.stopped == null ? '' : ` ${r.stopped}`}`);
    assert.deepEqual(events, ['e1 wallet_topup_early_claimed', 'e2 wallet_topup_early_claimed', 'e1 wallet_topup_early_completed false',
      'e2 wallet_topup_early_failed false', 'e4 wallet_topup_early_claimed', 'e4 wallet_topup_early_returned true']);

    // Day 3: the member who turned the early robot on leaves the company: member_gone, nothing written.
    assert.equal((await set(MEMBER_A2, TENANT_A, 'early', true, await stepUp(admin, { user: MEMBER_A2 }))).early_enabled, true);
    await admin.query('DELETE FROM public.tenant_users WHERE tenant_id = $1 AND user_id = $2', [TENANT_A, MEMBER_A2]);
    const before = await pullRows();
    assert.deepEqual(await take(TENANT_A, 'early', CHECK.e5, 1000, D3), { ok: false, reason: 'member_gone' });
    assert.equal(await pullRows(), before);
    // A former member cannot turn it off either; a current member can.
    refused(await set(MEMBER_A2, TENANT_A, 'early', false), '42501', 'wallet_topup_forbidden');
    assert.equal((await set(MEMBER_A, TENANT_A, 'early', false)).early_enabled, false);
    // The robot row's CHECK: an enabled robot names who, when and the step-up row.
    await assert.rejects(admin.query(`UPDATE ${ROBOTS} SET daily_enabled = true, daily_stepup_log_id = NULL WHERE tenant_id = $1`, [TENANT_A]), { code: '23514' });
  } finally {
    await api.end();
  }

  // The tool refuses a second apply; the file run again keeps the fingerprint.
  const again = await executeReleaseProductionApply(KEY, manifest(authorized(PIN, PRE)), { root: ROOT, pin: authorized(PIN, PRE), connect, consumedPath: consumedPath() });
  assert.notEqual(again.ok, true);
  assert.equal((await runAsOwner(connectAs, TEXT)).error, null);
  assert.equal((await inspectReleaseProduction(KEY, { connect, pin: PIN, root: ROOT })).details.live_definition_sha256, PIN.intended_replacement_sha256);
}));

test('PostgreSQL 16: SQL 199 refuses without SQL 196, without a funding-settings column, and when the applying login cannot read past row security; with SQL 196 but not SQL 197 the engine refuses; nothing created each time', { timeout: 600000 }, async (t) => withPg(t, 'pg-sql199-refuse-', 63060, [BASE_SCHEMA], async ({ admin, connectAs }) => {
  const connect = () => connectAs('checksops_admin');
  const nothingCreated = async () => {
    assert.equal(await relationExists(admin, ROBOTS), false);
    assert.equal(await relationExists(admin, PULLS), false);
    assert.equal(await bodyOf(admin, SET), null);
  };
  assert.equal((await runAsOwner(connectAs, DEFAULT_PRIVILEGES, SQL106, SQL97)).error, null);
  // Without SQL 196: the engine's predecessor and prerequisites, and the file itself.
  const bare = (await inspectReleaseProduction(KEY, { connect, pin: PIN, root: ROOT })).details;
  assert.deepEqual(bare.predecessors, { sql97: true, sql106: true, sql197: false });
  assert.ok(bare.precondition_failures.includes('predecessors_applied'));
  assert.ok(bare.release_sql_inspect.prerequisites_missing.includes(CLAIM));
  assert.ok(bare.release_sql_inspect.prerequisites_missing.includes('public.check_auto_payouts'));
  let r = await runAsOwner(connectAs, TEXT);
  assert.equal(r.error?.code, '55000');
  assert.match(r.error.message, /^sql199_prerequisite_missing: .*public\.aws_auto_payouts_claim\(timestamp with time zone, integer, uuid\[\]\)/);
  await nothingCreated();

  // SQL 196 without SQL 197: the file's prerequisites are there, but the engine refuses on the predecessor.
  assert.equal((await runAsOwner(connectAs, SQL196)).error, null);
  const mid = (await inspectReleaseProduction(KEY, { connect, pin: PIN, root: ROOT })).details;
  assert.deepEqual(mid.release_sql_inspect.prerequisites_missing, []);
  assert.deepEqual(mid.predecessors, { sql97: true, sql106: true, sql197: false });
  assert.deepEqual(mid.precondition_failures, ['predecessors_applied']);

  assert.equal((await runAsOwner(connectAs, SQL197)).error, null);
  const ready = (await inspectReleaseProduction(KEY, { connect, pin: PIN, root: ROOT })).details;
  assert.deepEqual(ready.precondition_failures, []);
  assert.equal(ready.live_definition_sha256, PRE);
  // Without the per-day cap on the funding settings.
  await admin.query('ALTER TABLE public.tenant_wallet_funding_settings RENAME COLUMN maximum_daily_pull_cents TO maximum_daily_pull_cents_sql199_test');
  try {
    const s = (await inspectReleaseProduction(KEY, { connect, pin: PIN, root: ROOT })).details;
    assert.deepEqual(s.release_sql_inspect.prerequisites_missing, ['column public.tenant_wallet_funding_settings.maximum_daily_pull_cents']);
    assert.ok(s.precondition_failures.includes('prerequisites_present'));
    r = await runAsOwner(connectAs, TEXT);
    assert.equal(r.error?.code, '55000');
    assert.equal(r.error.message, 'sql199_prerequisite_missing: column public.tenant_wallet_funding_settings.maximum_daily_pull_cents');
    await nothingCreated();
    assert.equal(await bodyOf(admin, CLAIM), SQL197_CLAIM);
  } finally {
    await admin.query('ALTER TABLE public.tenant_wallet_funding_settings RENAME COLUMN maximum_daily_pull_cents_sql199_test TO maximum_daily_pull_cents');
  }
  // A login that cannot read the funding settings past row security.
  await admin.query('ALTER TABLE public.tenant_wallet_funding_settings FORCE ROW LEVEL SECURITY');
  try {
    const s = (await inspectReleaseProduction(KEY, { connect, pin: PIN, root: ROOT })).details;
    assert.ok(s.precondition_failures.includes('definer_can_write_relations'), JSON.stringify(s.precondition_failures));
    r = await runAsOwner(connectAs, TEXT);
    assert.equal(r.error?.code, '55000');
    assert.match(r.error.message, /^sql199_definer_cannot_read: /);
    await nothingCreated();
    assert.equal(await bodyOf(admin, CLAIM), SQL197_CLAIM);
  } finally {
    await admin.query('ALTER TABLE public.tenant_wallet_funding_settings NO FORCE ROW LEVEL SECURITY');
  }
  const after = (await inspectReleaseProduction(KEY, { connect, pin: PIN, root: ROOT })).details;
  assert.deepEqual(after.precondition_failures, []);
  assert.equal(after.live_definition_sha256, PRE);
}));
