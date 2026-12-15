/**
 * SQL 195 (aws/workflows/sql/195_tenant_auto_deposit_optin.sql) on PostgreSQL 16, through its production tool, the owner
 * the non-superuser checksops_admin login (production's admin login, which applies the file). Owner 2026-12-15: a
 * scheduled job with no signed-in user is to submit check deposits for the companies that opted in; a company opts in
 * once, by a person with a fresh authenticator step-up; a kill switch must exist. The functions are called as checksops,
 * the API login, with request.app_user_id set as the API sets it (auth.uid() is main's own text,
 * aws/identity/sql/02_auth_uid_guc.sql); the SELECT policies run on the real AWS RLS helpers (aws/rls/sql 02, 10, 11);
 * SQL 97 and SQL 106, the two predecessors, are the real files applied as the owner; the applying login has default
 * privileges that grant new tables to checksops and authenticated.
 *
 *   - one apply through the production tool reaches the intended fingerprint from the absent pre-state, with SQL 97 and
 *     SQL 106 read as applied; both tables have RLS on, one SELECT policy and exactly SELECT for checksops and
 *     authenticated, the opt-in table its one trigger; the functions are SECURITY DEFINER with the reviewed grants;
 *   - the reader answers false with no row, for an unknown company and for NULL;
 *   - refused (42501 auto_deposit_optin_forbidden), on and off, with nothing written: a non-member (even with a fresh
 *     step-up, even an owner of another company), no signed-in user; the platform owner is refused turning on, with or
 *     without a step-up of its own (the consent comes from the company);
 *   - every member may turn it on, whatever their role (owner 2026-12-15: "Any user from those companies can use this
 *     automation"; SQL 90): a viewer with a fresh step-up enables;
 *   - turning on needs the caller's own step-up: a member with none is refused (42501
 *     auto_deposit_optin_stepup_required), and so is one whose only step-up is another action's, another company's,
 *     another user's, another factor's, a failed one, one the server did not write, one older than 900 seconds or one
 *     dated in the future; with a fresh one the owner enables, the row names who, when and the step-up row, and the
 *     reader answers true;
 *   - turning off needs no step-up (a member, then the platform owner: the kill switch), keeps the record of the last
 *     turn-on, and is a no-op when already off; a company with no row gets a disabled one; an unknown company is P0002
 *     for the platform owner's turn-off, a missing argument 22023;
 *   - every change wrote one audit row (who, old -> new, the step-up row behind a turn-on); the API roles cannot
 *     INSERT, UPDATE, DELETE or TRUNCATE either table; the step-up row behind an opt-in cannot be deleted; deleting a
 *     company removes its opt-in and audits that;
 *   - the SELECT policies: a member reads their company's rows only, the platform owner all, no signed-in user none;
 *   - the file run again is a no-op (the rows kept) and the tool refuses a re-apply;
 *   - the engine refuses without SQL 97 and SQL 106; the file refuses (55000), and changes nothing, with
 *     sql195_unexpected_table, sql195_prerequisite_missing (SQL 97's trigger included) and sql195_definer_cannot_read;
 *     once applied a re-run notices sql195_already_current.
 *
 * Run: node --test aws/tests/sql195-tenant-auto-deposit-optin-pg.test.mjs (needs PostgreSQL 16; as root the PG helpers
 * run the server as the ubuntu account).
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

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '../..');
const KEY = 'sql195';
const OPTINS = 'public.tenant_auto_deposit_optins';
const AUDIT = 'public.tenant_auto_deposit_optin_audit';
const AUDIT_ROW = 'public.aws_tenant_auto_deposit_optin_audit_row()';
const SET = 'public.aws_set_tenant_auto_deposit_optin(uuid, boolean)';
const GET = 'public.aws_tenant_auto_deposit_optin(uuid)';
const ACTION = 'deposit.auto_optin';
/** The expected pre-state: both tables, both policies, the trigger and the three functions absent. */
const ABSENT = releaseStateHash(KEY, {});
const STAGING_REF = 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/0000000000';
const PIN = loadReleaseProductionPin(KEY, ROOT);
const TEXT = fs.readFileSync(path.join(ROOT, PIN.filename), 'utf8');
const SQL97 = fs.readFileSync(path.join(ROOT, 'aws/workflows/sql/97_financial_stepup_log_server_writer.sql'), 'utf8');
const SQL106 = fs.readFileSync(path.join(ROOT, 'aws/workflows/sql/106_financial_stepup_log_append_only.sql'), 'utf8');

const OWNER_A = 'c1950000-0000-4000-8000-0000000000a1'; // tenant A, role owner
const ADMIN_A = 'c1950000-0000-4000-8000-0000000000a2'; // tenant A, role admin
const TENANT_C = 'c1950000-0000-4000-8000-0000000000c0'; // a company that is deleted
const OWNER_C = 'c1950000-0000-4000-8000-0000000000c1';
const UNKNOWN = 'c1950000-0000-4000-8000-0000000000ff';
/** No request.app_user_id at all (as a call with no sign-in). */
const NONE = Symbol('no sign-in');

/**
 * An owner and an admin of tenant A (the fixture's MEMBER_A is a viewer there, MEMBER_B the owner of tenant B), tenant C,
 * and the step-up log's grants as production had them before SQL 106 (checksops UPDATE and DELETE).
 */
const SCHEMA = [
  'GRANT UPDATE, DELETE ON TABLE public.financial_stepup_log TO checksops;',
  `INSERT INTO public.tenants (id, name) VALUES ('${TENANT_C}', 'C');
   INSERT INTO public.tenant_users (tenant_id, user_id, role) VALUES
     ('${TENANT_A}', '${OWNER_A}', 'owner'), ('${TENANT_A}', '${ADMIN_A}', 'admin'), ('${TENANT_C}', '${OWNER_C}', 'owner');`,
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
const consumedPath = () => path.join(os.tmpdir(), `sql195-pg-consumed-${process.pid}-${Math.random().toString(16).slice(2)}.json`);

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

const optins = async (admin) => (await admin.query(`SELECT tenant_id::text, enabled, enabled_by::text, enabled_at IS NOT NULL AS enabled_at,
  stepup_log_id::text, disabled_by::text, disabled_at IS NOT NULL AS disabled_at FROM ${OPTINS} ORDER BY tenant_id`)).rows;
const audit = async (admin) => (await admin.query(`SELECT tenant_id::text, actor_id::text, operation, old_enabled, new_enabled,
  stepup_log_id::text FROM ${AUDIT} ORDER BY created_at, operation, id`)).rows;
const catalog = async (admin) => (await admin.query(`SELECT
  (SELECT count(*)::int FROM pg_catalog.pg_proc WHERE proname IN ('aws_tenant_auto_deposit_optin_audit_row', 'aws_set_tenant_auto_deposit_optin', 'aws_tenant_auto_deposit_optin')) AS functions,
  (SELECT pg_catalog.array_agg(a.attname::text ORDER BY a.attnum) FROM pg_catalog.pg_attribute a
     WHERE a.attrelid = pg_catalog.to_regclass('${OPTINS}') AND a.attnum > 0 AND NOT a.attisdropped) AS optins,
  (SELECT pg_catalog.array_agg(a.attname::text ORDER BY a.attnum) FROM pg_catalog.pg_attribute a
     WHERE a.attrelid = pg_catalog.to_regclass('${AUDIT}') AND a.attnum > 0 AND NOT a.attisdropped) AS audit,
  (SELECT count(*)::int FROM pg_catalog.pg_policy p WHERE p.polrelid IN (pg_catalog.to_regclass('${OPTINS}'), pg_catalog.to_regclass('${AUDIT}'))) AS policies`)).rows[0];
const OPTIN_COLUMNS = ['tenant_id', 'enabled', 'enabled_by', 'enabled_at', 'stepup_log_id', 'disabled_by', 'disabled_at', 'updated_at'];
const AUDIT_COLUMNS = ['id', 'tenant_id', 'actor_id', 'operation', 'old_enabled', 'new_enabled', 'stepup_log_id', 'created_at'];

/**
 * A step-up row as the server writes it (SQL 97: app.stepup_writer set in the inserting transaction), `age` seconds
 * old; returns its id.
 */
async function stepUp(admin, { user, tenant = TENANT_A, action = ACTION, factor = 'totp', succeeded = true, source = 'app_financial_totp', age = 5 }) {
  await admin.query('BEGIN');
  try {
    await admin.query("SELECT set_config('app.stepup_writer', '1', true)");
    const { rows } = await admin.query(`INSERT INTO public.financial_stepup_log (user_id, tenant_id, action_key, factor_type, succeeded, metadata, created_at)
      VALUES ($1, $2, $3, $4, $5, $6::jsonb, clock_timestamp() - make_interval(secs => $7)) RETURNING id::text`,
    [user, tenant, action, factor, succeeded, JSON.stringify(source == null ? {} : { source }), age]);
    await admin.query('COMMIT');
    return rows[0].id;
  } catch (error) {
    await admin.query('ROLLBACK');
    throw error;
  }
}

test('PostgreSQL 16: SQL 195 through its production tool: the tables, policies, trigger and functions as intended; any member of the company turns the opt-in on only with a fresh step-up of their own and off without one; the platform owner can only turn it off; every change audited; the audit and the opt-in are not writable by the API roles; re-run a no-op', { timeout: 600000 }, async (t) => withPg(t, 'pg-sql195-', 64500, SCHEMA, async ({ admin, connectAs }) => {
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

  // The tables: owned by the login, RLS on (not forced), one policy, SELECT only for checksops and authenticated; the
  // opt-in table carries the audit trigger, the audit table none.
  const table = async (name) => (await admin.query(`SELECT pg_catalog.pg_get_userbyid(c.relowner) AS owner, c.relrowsecurity AS rls, c.relforcerowsecurity AS forced,
    ARRAY(SELECT p.polname::text FROM pg_catalog.pg_policy p WHERE p.polrelid = c.oid ORDER BY 1)::text[] AS policies,
    ARRAY(SELECT g.tgname::text FROM pg_catalog.pg_trigger g WHERE g.tgrelid = c.oid AND NOT g.tgisinternal ORDER BY 1)::text[] AS triggers,
    ARRAY(SELECT a.grantee::regrole::text || ' ' || a.privilege_type FROM pg_catalog.aclexplode(c.relacl) a WHERE a.grantee <> c.relowner ORDER BY 1)::text[] AS grants
    FROM pg_catalog.pg_class c WHERE c.oid = $1::regclass`, [name])).rows[0];
  assert.deepEqual(await table(OPTINS), { owner: 'checksops_admin', rls: true, forced: false, policies: ['aws_select_tenant_auto_deposit_optins'],
    triggers: ['aws_tenant_auto_deposit_optin_audit'], grants: ['authenticated SELECT', 'checksops SELECT'] });
  assert.deepEqual(await table(AUDIT), { owner: 'checksops_admin', rls: true, forced: false, policies: ['aws_select_tenant_auto_deposit_optin_audit'],
    triggers: [], grants: ['authenticated SELECT', 'checksops SELECT'] });
  for (const [fn, grantees, authenticated] of [[AUDIT_ROW, ['checksops_admin'], false], [SET, ['authenticated', 'checksops', 'checksops_admin'], true],
    [GET, ['authenticated', 'checksops', 'checksops_admin'], true]]) {
    const f = (await admin.query(`SELECT pg_catalog.pg_get_userbyid(p.proowner) AS owner, p.prosecdef AS definer, p.proconfig::text[] AS config,
      ARRAY(SELECT CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE a.grantee::regrole::text END FROM pg_catalog.aclexplode(p.proacl) a ORDER BY 1)::text[] AS grantees,
      has_function_privilege('authenticated', p.oid, 'EXECUTE') AS authenticated, has_function_privilege('anon', p.oid, 'EXECUTE') AS anon
      FROM pg_catalog.pg_proc p WHERE p.oid = $1::regprocedure`, [fn])).rows[0];
    assert.deepEqual(f, { owner: 'checksops_admin', definer: true, config: ['search_path=public', 'row_security=off'], grantees, authenticated, anon: false }, fn);
  }

  // The API login, one transaction per call (as the API runs them), for an application user (or none).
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
  const set = async (user, tenant, enabled) => {
    const r = await as(user, 'SELECT public.aws_set_tenant_auto_deposit_optin($1, $2) AS result', [tenant, enabled]);
    return r.error ? { error: r.error } : r.rows[0].result;
  };
  const optedIn = async (tenant, user = NONE) => (await as(user, 'SELECT public.aws_tenant_auto_deposit_optin($1) AS on', [tenant])).rows[0].on;
  const refused = (r, code, message) => {
    assert.ok(r.error, `expected ${code} ${message}`);
    assert.equal(r.error.code, code, r.error.message);
    assert.equal(r.error.message, message);
  };
  try {
    // No row: the reader answers false (also for an unknown company and for NULL), whoever asks.
    for (const tenant of [TENANT_A, TENANT_B, UNKNOWN, null]) assert.equal(await optedIn(tenant), false, String(tenant));
    assert.equal(await optedIn(TENANT_A, MEMBER_A), false);

    // Refused on and off, nothing written: a non-member (a fresh step-up of their own does not help), no signed-in
    // user. The platform owner is refused turning on, without and with a step-up of its own.
    await stepUp(admin, { user: MEMBER_B });
    for (const enabled of [true, false]) {
      refused(await set(MEMBER_B, TENANT_A, enabled), '42501', 'auto_deposit_optin_forbidden'); // the owner of another company
      refused(await set(OWNER_A, TENANT_B, enabled), '42501', 'auto_deposit_optin_forbidden'); // an owner, of another company
      refused(await set(NONE, TENANT_A, enabled), '42501', 'auto_deposit_optin_forbidden');
      refused(await set('', TENANT_A, enabled), '42501', 'auto_deposit_optin_forbidden');
    }
    refused(await set(PLATFORM_OWNER, TENANT_A, true), '42501', 'auto_deposit_optin_forbidden');
    await stepUp(admin, { user: PLATFORM_OWNER });
    refused(await set(PLATFORM_OWNER, TENANT_A, true), '42501', 'auto_deposit_optin_forbidden');
    refused(await set(OWNER_A, null, true), '22023', 'auto_deposit_optin_invalid');
    refused(await set(OWNER_A, TENANT_A, null), '22023', 'auto_deposit_optin_invalid');
    // An unknown company has no member: only the platform owner's turn-off reaches the lookup.
    refused(await set(PLATFORM_OWNER, UNKNOWN, false), 'P0002', 'auto_deposit_optin_tenant_not_found');
    refused(await set(PLATFORM_OWNER, UNKNOWN, true), '42501', 'auto_deposit_optin_forbidden');
    refused(await set(OWNER_A, UNKNOWN, false), '42501', 'auto_deposit_optin_forbidden');

    // Turning on needs the caller's own fresh step-up for this company and this action, written by the server.
    refused(await set(OWNER_A, TENANT_A, true), '42501', 'auto_deposit_optin_stepup_required'); // none at all
    await stepUp(admin, { user: OWNER_A, action: 'deposit.submit' }); // another action's
    await stepUp(admin, { user: OWNER_A, tenant: TENANT_B }); // another company's
    await stepUp(admin, { user: OWNER_A, tenant: null }); // no company
    await stepUp(admin, { user: ADMIN_A }); // another user's
    await stepUp(admin, { user: OWNER_A, factor: 'passkey' }); // another factor's
    await stepUp(admin, { user: OWNER_A, succeeded: false }); // a failed one
    await stepUp(admin, { user: OWNER_A, source: 'client' }); // not the server's
    await stepUp(admin, { user: OWNER_A, source: null });
    await stepUp(admin, { user: OWNER_A, age: 905 }); // older than 900 seconds
    await stepUp(admin, { user: OWNER_A, age: -120 }); // dated in the future
    refused(await set(OWNER_A, TENANT_A, true), '42501', 'auto_deposit_optin_stepup_required');
    assert.deepEqual(await optins(admin), []);
    assert.deepEqual(await audit(admin), []);
    assert.equal(await optedIn(TENANT_A), false);

    // With a fresh one (the newest is recorded) the owner enables.
    await stepUp(admin, { user: OWNER_A, age: 600 });
    const fresh = await stepUp(admin, { user: OWNER_A, age: 30 });
    assert.deepEqual(await set(OWNER_A, TENANT_A, true), { ok: true, tenant_id: TENANT_A, enabled: true, stepup_log_id: fresh });
    assert.deepEqual(await optins(admin), [{ tenant_id: TENANT_A, enabled: true, enabled_by: OWNER_A, enabled_at: true, stepup_log_id: fresh, disabled_by: null, disabled_at: false }]);
    assert.equal(await optedIn(TENANT_A), true);
    assert.equal(await optedIn(TENANT_B), false);
    const log = [{ tenant_id: TENANT_A, actor_id: OWNER_A, operation: 'INSERT', old_enabled: null, new_enabled: true, stepup_log_id: fresh }];
    assert.deepEqual(await audit(admin), log);

    // Turning off needs no step-up (the admin has none for this action that is fresh... nor needs one); the last
    // turn-on stays recorded. Off again changes nothing and audits nothing.
    assert.deepEqual(await set(ADMIN_A, TENANT_A, false), { ok: true, tenant_id: TENANT_A, enabled: false, stepup_log_id: fresh });
    const off = [{ tenant_id: TENANT_A, enabled: false, enabled_by: OWNER_A, enabled_at: true, stepup_log_id: fresh, disabled_by: ADMIN_A, disabled_at: true }];
    assert.deepEqual(await optins(admin), off);
    assert.equal(await optedIn(TENANT_A), false);
    log.push({ tenant_id: TENANT_A, actor_id: ADMIN_A, operation: 'UPDATE', old_enabled: true, new_enabled: false, stepup_log_id: null });
    assert.deepEqual(await audit(admin), log);
    assert.deepEqual(await set(OWNER_A, TENANT_A, false), { ok: true, tenant_id: TENANT_A, enabled: false, stepup_log_id: fresh });
    assert.deepEqual(await optins(admin), off);
    assert.deepEqual(await audit(admin), log);

    // Any member, whatever the role: the fixture's viewer of this company is refused without a step-up of their own
    // and enables with one. The platform owner still cannot turn it on.
    refused(await set(MEMBER_A, TENANT_A, true), '42501', 'auto_deposit_optin_stepup_required');
    const viewer = await stepUp(admin, { user: MEMBER_A });
    refused(await set(PLATFORM_OWNER, TENANT_A, true), '42501', 'auto_deposit_optin_forbidden');
    assert.deepEqual(await optins(admin), off);
    assert.deepEqual(await set(MEMBER_A, TENANT_A, true), { ok: true, tenant_id: TENANT_A, enabled: true, stepup_log_id: viewer });
    assert.deepEqual(await optins(admin), [{ tenant_id: TENANT_A, enabled: true, enabled_by: MEMBER_A, enabled_at: true, stepup_log_id: viewer, disabled_by: null, disabled_at: false }]);
    log.push({ tenant_id: TENANT_A, actor_id: MEMBER_A, operation: 'UPDATE', old_enabled: false, new_enabled: true, stepup_log_id: viewer });
    // On again with a newer step-up: the newer one is recorded and audited.
    const newer = await stepUp(admin, { user: ADMIN_A, age: 1 });
    assert.deepEqual(await set(ADMIN_A, TENANT_A, true), { ok: true, tenant_id: TENANT_A, enabled: true, stepup_log_id: newer });
    log.push({ tenant_id: TENANT_A, actor_id: ADMIN_A, operation: 'UPDATE', old_enabled: true, new_enabled: true, stepup_log_id: newer });
    // The platform owner's kill switch: off, without a step-up.
    assert.deepEqual(await set(PLATFORM_OWNER, TENANT_A, false), { ok: true, tenant_id: TENANT_A, enabled: false, stepup_log_id: newer });
    log.push({ tenant_id: TENANT_A, actor_id: PLATFORM_OWNER, operation: 'UPDATE', old_enabled: true, new_enabled: false, stepup_log_id: null });
    assert.deepEqual(await audit(admin), log);
    assert.equal(await optedIn(TENANT_A), false);

    // A company with no row gets a disabled one; another company is on.
    assert.deepEqual(await set(MEMBER_B, TENANT_B, false), { ok: true, tenant_id: TENANT_B, enabled: false, stepup_log_id: null });
    log.push({ tenant_id: TENANT_B, actor_id: MEMBER_B, operation: 'INSERT', old_enabled: null, new_enabled: false, stepup_log_id: null });
    const forC = await stepUp(admin, { user: OWNER_C, tenant: TENANT_C });
    assert.deepEqual(await set(OWNER_C, TENANT_C, true), { ok: true, tenant_id: TENANT_C, enabled: true, stepup_log_id: forC });
    log.push({ tenant_id: TENANT_C, actor_id: OWNER_C, operation: 'INSERT', old_enabled: null, new_enabled: true, stepup_log_id: forC });
    assert.deepEqual(await audit(admin), log);
    assert.deepEqual([await optedIn(TENANT_A), await optedIn(TENANT_B), await optedIn(TENANT_C)], [false, false, true]);

    // The SELECT policies: a member (any role) reads their company's rows only, the platform owner all, nobody none.
    for (const [name, all] of [[OPTINS, await optins(admin)], [AUDIT, await audit(admin)]]) {
      const visible = async (user) => (await as(user, `SELECT tenant_id::text AS t FROM ${name}`)).rows.map((r) => r.t).sort();
      const of = (tenant) => all.filter((r) => r.tenant_id === tenant).map((r) => r.tenant_id);
      assert.deepEqual(await visible(MEMBER_A), of(TENANT_A), name);
      assert.deepEqual(await visible(OWNER_A), of(TENANT_A), name);
      assert.deepEqual(await visible(MEMBER_B), of(TENANT_B), name);
      assert.deepEqual(await visible(PLATFORM_OWNER), all.map((r) => r.tenant_id).sort(), name);
      assert.deepEqual(await visible(NONE), [], name);
    }

    // The API roles never write either table: the opt-in changes only through the setter, the audit not at all.
    const writes = [
      `INSERT INTO ${OPTINS} (tenant_id, enabled) VALUES ('${TENANT_B}', false)`,
      `UPDATE ${OPTINS} SET enabled = true`, `DELETE FROM ${OPTINS}`, `TRUNCATE ${OPTINS}`,
      `INSERT INTO ${AUDIT} (tenant_id, operation) VALUES ('${TENANT_A}', 'UPDATE')`,
      `UPDATE ${AUDIT} SET new_enabled = false`, `DELETE FROM ${AUDIT}`, `TRUNCATE ${AUDIT}`,
    ];
    for (const sql of writes) {
      for (const user of [OWNER_A, PLATFORM_OWNER]) assert.equal((await as(user, sql)).error?.code, '42501', sql);
    }
    const web = await connectAs('checksops');
    try {
      await web.query('SET ROLE authenticated');
      for (const sql of writes) await assert.rejects(web.query(sql), { code: '42501' }, sql);
    } finally {
      await web.end();
    }
    assert.deepEqual(await audit(admin), log);

    // The step-up row behind an opt-in cannot be removed, even by a superuser.
    await assert.rejects(admin.query('DELETE FROM public.financial_stepup_log WHERE id = $1', [forC]), { code: '23503' });
  } finally {
    await api.end();
  }

  // The file again is a no-op (the rows kept); the tool sees it in place and refuses a re-apply.
  const kept = [await optins(admin), await audit(admin)];
  const rerun = await runFile(connectAs);
  assert.equal(rerun.error, null, rerun.error?.message);
  assert.ok(rerun.notices.includes('sql195_already_current'), JSON.stringify(rerun.notices));
  assert.deepEqual([await optins(admin), await audit(admin)], kept);
  const inspected = (await inspectReleaseProduction(KEY, { connect, pin, root: ROOT })).details;
  assert.equal(inspected.already_applied, true);
  assert.deepEqual(inspected.precondition_failures, []);
  assert.equal(inspected.live_definition_sha256, PIN.intended_replacement_sha256);
  const replay = await executeReleaseProductionApply(KEY, manifest(pin), { root: ROOT, pin, connect, consumedPath: consumedPath() });
  assert.equal(replay.ok, false);
  assert.equal(replay.code, CODES.UNRELATED_MUTATION);

  // Deleting a company removes its opt-in (ON DELETE CASCADE) and audits that; the audit rows stay.
  await admin.query(`DELETE FROM public.tenants WHERE id = '${TENANT_C}'`);
  assert.deepEqual((await optins(admin)).map((r) => r.tenant_id), [TENANT_A, TENANT_B]);
  assert.deepEqual((await audit(admin)).filter((r) => r.tenant_id === TENANT_C).map((r) => [r.operation, r.old_enabled, r.new_enabled]),
    [['INSERT', null, true], ['DELETE', true, null]]);
}));

test('PostgreSQL 16: the engine refuses without SQL 97 and SQL 106; the file refuses, and changes nothing, on a table with other columns, a missing prerequisite (SQL 97\'s guard included) or a login that cannot read past row security', { timeout: 600000 }, async (t) => withPg(t, 'pg-sql195-refuse-', 64520, [
  ...SCHEMA,
  'CREATE ROLE other_owner NOLOGIN;',
], async ({ admin, connectAs }) => {
  const connect = () => connectAs('checksops_admin');
  const absent = { functions: 0, optins: null, audit: null, policies: 0 };

  // Before SQL 97 and SQL 106: the engine names the missing predecessors and SQL 97's function; the file refuses.
  const bare = (await inspectReleaseProduction(KEY, { connect, pin: PIN, root: ROOT })).details;
  assert.deepEqual(bare.predecessors, { sql97: false, sql106: false });
  assert.deepEqual(bare.release_sql_inspect.prerequisites_missing, ['public.aws_financial_stepup_log_writer_guard()']);
  for (const failure of ['prerequisites_present', 'predecessors_applied']) assert.ok(bare.precondition_failures.includes(failure), JSON.stringify(bare.precondition_failures));
  assert.equal(bare.already_applied, false);
  const early = await runFile(connectAs);
  assert.equal(early.error?.code, '55000', early.error?.message);
  assert.equal(early.error.message, 'sql195_prerequisite_missing: public.aws_financial_stepup_log_writer_guard()');
  assert.deepEqual(await catalog(admin), absent);
  await applyPredecessors(connectAs);
  assert.deepEqual((await inspectReleaseProduction(KEY, { connect, pin: PIN, root: ROOT })).details.precondition_failures, []);

  // A table of that name with other columns: the engine and the file both refuse.
  for (const [name, create, columns] of [
    [OPTINS, `CREATE TABLE ${OPTINS} (tenant_id uuid PRIMARY KEY, enabled boolean)`, '{enabled,tenant_id}'],
    [AUDIT, `CREATE TABLE ${AUDIT} (id uuid PRIMARY KEY, tenant_id uuid)`, '{id,tenant_id}'],
  ]) {
    await admin.query(`${create}; ALTER TABLE ${name} OWNER TO checksops_admin`);
    try {
      const s = (await inspectReleaseProduction(KEY, { connect, pin: PIN, root: ROOT })).details;
      assert.ok(s.precondition_failures.includes('created_tables_absent_or_intended'), JSON.stringify(s.precondition_failures));
      const before = await catalog(admin);
      const unexpected = await runFile(connectAs);
      assert.equal(unexpected.error?.code, '55000', unexpected.error?.message);
      assert.equal(unexpected.error.message, `sql195_unexpected_table: ${name} has columns ${columns}`);
      assert.deepEqual(await catalog(admin), before);
    } finally {
      await admin.query(`DROP TABLE ${name}`);
    }
  }
  assert.deepEqual(await catalog(admin), absent);

  // A missing prerequisite (a table, a column, a helper, SQL 97's trigger): refused before anything is created.
  for (const [rename, undo, missing] of [
    ['ALTER TABLE public.tenant_users RENAME TO tenant_users_sql195_test', 'ALTER TABLE public.tenant_users_sql195_test RENAME TO tenant_users', 'public.tenant_users'],
    ['ALTER TABLE public.financial_stepup_log RENAME COLUMN action_key TO action_key_sql195_test', 'ALTER TABLE public.financial_stepup_log RENAME COLUMN action_key_sql195_test TO action_key', 'column public.financial_stepup_log.action_key'],
    ['ALTER TABLE public.tenant_users RENAME COLUMN user_id TO user_id_sql195_test', 'ALTER TABLE public.tenant_users RENAME COLUMN user_id_sql195_test TO user_id', 'column public.tenant_users.user_id'],
    ['ALTER FUNCTION public.is_platform_owner() RENAME TO is_platform_owner_sql195_test', 'ALTER FUNCTION public.is_platform_owner_sql195_test() RENAME TO is_platform_owner', 'public.is_platform_owner()'],
    ['ALTER TABLE public.financial_stepup_log DISABLE TRIGGER aws_financial_stepup_log_writer_guard', 'ALTER TABLE public.financial_stepup_log ENABLE TRIGGER aws_financial_stepup_log_writer_guard', 'trigger public.financial_stepup_log aws_financial_stepup_log_writer_guard'],
    ['ALTER TRIGGER aws_financial_stepup_log_writer_guard ON public.financial_stepup_log RENAME TO guard_sql195_test', 'ALTER TRIGGER guard_sql195_test ON public.financial_stepup_log RENAME TO aws_financial_stepup_log_writer_guard', 'trigger public.financial_stepup_log aws_financial_stepup_log_writer_guard'],
  ]) {
    await admin.query(rename);
    try {
      const r = await runFile(connectAs);
      assert.equal(r.error?.code, '55000', `${rename}: ${r.error?.message}`);
      assert.equal(r.error.message, `sql195_prerequisite_missing: ${missing}`);
      assert.deepEqual(await catalog(admin), absent);
    } finally {
      await admin.query(undo);
    }
  }
  // The applying login does not own the step-up log: a DEFINER filtered by row security could not find the step-up.
  await admin.query('ALTER TABLE public.financial_stepup_log OWNER TO other_owner');
  try {
    const r = await runFile(connectAs);
    assert.equal(r.error?.code, '55000', r.error?.message);
    assert.match(r.error.message, /^sql195_definer_cannot_read: /);
    assert.deepEqual(await catalog(admin), absent);
  } finally {
    await admin.query('ALTER TABLE public.financial_stepup_log OWNER TO checksops_admin');
  }
  // With everything in place the file applies; run again it notices it is current.
  const first = await runFile(connectAs);
  assert.equal(first.error, null, first.error?.message);
  assert.ok(!first.notices.includes('sql195_already_current'));
  const current = { functions: 3, optins: OPTIN_COLUMNS, audit: AUDIT_COLUMNS, policies: 2 };
  assert.deepEqual(await catalog(admin), current);
  const second = await runFile(connectAs);
  assert.equal(second.error, null, second.error?.message);
  assert.ok(second.notices.includes('sql195_already_current'));
  assert.deepEqual(await catalog(admin), current);
  const after = (await inspectReleaseProduction(KEY, { connect, pin: PIN, root: ROOT })).details;
  assert.equal(after.live_definition_sha256, PIN.intended_replacement_sha256);
  assert.equal(after.already_applied, true);
}));
