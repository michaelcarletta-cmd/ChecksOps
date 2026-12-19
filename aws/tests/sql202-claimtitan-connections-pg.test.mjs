/**
 * SQL 202 (aws/workflows/sql/202_claimtitan_connections.sql) on PostgreSQL 16, through its production tool, the owner the
 * non-superuser checksops_admin login (production's admin login, which applies the file). Owner 2026-12-18/19: "Start the
 * migration PR" for the ClaimTitan claim import (docs/CLAIMTITAN_INTEGRATION_DESIGN.md), with the ClaimTitan token kept in
 * AWS Secrets Manager like Procore's. The functions are called as checksops, the API login, with request.app_user_id set
 * as the API sets it (auth.uid() is main's own text, aws/identity/sql/02_auth_uid_guc.sql); SQL 90's membership helpers
 * are verbatim (aws_is_tenant_member, aws_can_write_tenant); the SELECT policies run on the real AWS RLS helpers
 * (aws/rls/sql 02, 10, 11); the applying login has default privileges that grant new tables to checksops and
 * authenticated; claims carries the single-column UNIQUE on claim_number as production does (the design's V1).
 *
 *   - one apply through the production tool reaches the intended fingerprint from the absent pre-state (the inspect
 *     reports claims_claim_number_unique 1); both tables have RLS on, one SELECT policy, no trigger and exactly SELECT for
 *     checksops and authenticated; the five functions are SECURITY DEFINER with EXECUTE for checksops (and the owner) only;
 *   - connect: a member saves the connection (inputs trimmed, the email lowercased); refused, with nothing written, for a
 *     non-member, the platform owner, a p_user_id other than the signed-in user, no signed-in user (42501) and invalid
 *     inputs (22023); another tenant may connect the same ClaimTitan team;
 *   - the refresh job: ok moves the cursor forward only, error records the code and keeps the status, unauthorized sets
 *     needs_reconnect; an invalid outcome or error code is refused; an unknown connection answers null;
 *   - links: the import links a claim of the tenant (org_id) and a claim with no org_id carried by one of the tenant's
 *     checks; refuses another tenant's claim, an orphan and an unknown one (P0002), a second ClaimTitan claim on a linked
 *     claim (23505), moving a link (55000 claimtitan_link_conflict) and a user on an import (22023); the same link again
 *     only refreshes it; a member may relink manually (42501 for anyone else); mark stale once; a link of a connection
 *     that is not active is refused (55000);
 *   - disconnect, then the refresh job changes nothing; reconnect returns the same row to active with its cursor and links;
 *   - the SELECT policies: a member reads the tenant's rows only, no signed-in user reads none; the API role cannot INSERT,
 *     UPDATE or DELETE directly; deleting a claim removes its links (ON DELETE CASCADE);
 *   - the file run again is a no-op (the rows kept) and the tool refuses a re-apply;
 *   - the file refuses (55000), and changes nothing, with sql202_unexpected_table, sql202_prerequisite_missing and
 *     sql202_definer_cannot_read; once applied a re-run notices sql202_already_current.
 *
 * Run: node --test aws/tests/sql202-claimtitan-connections-pg.test.mjs (needs PostgreSQL 16; as root the PG helpers run
 * the server as the ubuntu account).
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
import { CLAIM_A, MEMBER_A, MEMBER_B, PLATFORM_OWNER, TENANT_A, TENANT_B, pgSkipReason, releaseFixture } from './helpers/release-sql-pg.mjs';
import { SQL90_WRITE_HELPERS } from './helpers/sql145-collection-leg-schema.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '../..');
const KEY = 'sql202';
const CONNECTIONS = 'public.claimtitan_connections';
const LINKS = 'public.claimtitan_claim_links';
const FUNCTIONS = [
  'public.aws_claimtitan_connection_save(uuid, bigint, text, bigint, text, uuid)',
  'public.aws_claimtitan_connection_disconnect(uuid, uuid, uuid)',
  'public.aws_claimtitan_connection_refresh_result(uuid, text, timestamp with time zone, text)',
  'public.aws_claimtitan_claim_link_record(uuid, bigint, uuid, text, timestamp with time zone, uuid)',
  'public.aws_claimtitan_claim_link_mark_stale(uuid, bigint)',
];
/** The expected pre-state: both tables, their policies and the five functions absent. */
const ABSENT = releaseStateHash(KEY, {});
const STAGING_REF = 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/0000000000';
const PIN = loadReleaseProductionPin(KEY, ROOT);
const TEXT = fs.readFileSync(path.join(ROOT, PIN.filename), 'utf8');

const CLAIM_VIA_CHECK = 'c2020000-0000-4000-8000-0000000000a2'; // org_id NULL, carried by a tenant A check
const CLAIM_A2 = 'c2020000-0000-4000-8000-0000000000a4'; // tenant A's, a second claim
const CLAIM_B = 'c2020000-0000-4000-8000-0000000000b1'; // tenant B's
const CLAIM_ORPHAN = 'c2020000-0000-4000-8000-0000000000c1'; // org_id NULL, no check
const CHECK_VIA = 'c2020000-0000-4000-8000-0000000000a3';
const UNKNOWN = 'c2020000-0000-4000-8000-0000000000ff';
/** ClaimTitan's numeric ids (a team, its user and its claims). */
const TEAM = 4021;
const CT_USER = 77;
const CT_CLAIM_1 = 900001;
const CT_CLAIM_2 = 900002;
const CT_CLAIM_3 = 900003;
/** No request.app_user_id at all (as a call with no sign-in). */
const NONE = Symbol('no sign-in');

/** SQL 90's membership helpers, claim_number with production's UNIQUE (the design's V1), the claims and the check. */
const SCHEMA = [
  SQL90_WRITE_HELPERS,
  `ALTER TABLE public.claims ADD COLUMN IF NOT EXISTS claim_number text;
   ALTER TABLE public.claims ADD CONSTRAINT claims_claim_number_key UNIQUE (claim_number);
   INSERT INTO public.claims (id, org_id) VALUES ('${CLAIM_VIA_CHECK}', NULL), ('${CLAIM_A2}', '${TENANT_A}'), ('${CLAIM_B}', '${TENANT_B}'), ('${CLAIM_ORPHAN}', NULL);
   INSERT INTO public.check_intake_items (id, tenant_id, claim_id) VALUES ('${CHECK_VIA}', '${TENANT_A}', '${CLAIM_VIA_CHECK}');`,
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
    build_timestamp: '2026-12-19T20:00:00.000Z',
  };
}
const consumedPath = () => path.join(os.tmpdir(), `sql202-pg-consumed-${process.pid}-${Math.random().toString(16).slice(2)}.json`);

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

/** The file as the owner; returns { error, notices }. */
async function runFile(connectAs) {
  const owner = await connectAs('checksops_admin');
  const notices = [];
  owner.on('notice', (n) => notices.push(n.message));
  try {
    await owner.query(TEXT);
    return { error: null, notices };
  } catch (error) {
    return { error, notices };
  } finally {
    await owner.end();
  }
}

/** Every row as the owner sees it. */
const connections = async (admin) => (await admin.query(`SELECT id::text, tenant_id::text, team_id::text AS team, team_name, ct_user_id::text AS ct_user,
  ct_user_email AS email, status, refresh_cursor, last_error_code, connected_by::text, disconnected_by::text FROM ${CONNECTIONS}
  ORDER BY tenant_id, team_id`)).rows;
const links = async (admin) => (await admin.query(`SELECT id::text, tenant_id::text, connection_id::text, ct_claim_id::text AS ct_claim, claim_id::text,
  match_method, stale, linked_by::text FROM ${LINKS} ORDER BY tenant_id, ct_claim_id`)).rows;
const catalog = async (admin) => (await admin.query(`SELECT
  (SELECT count(*)::int FROM pg_catalog.pg_proc WHERE proname LIKE 'aws\\_claimtitan\\_%') AS functions,
  (SELECT pg_catalog.array_agg(a.attname::text ORDER BY a.attnum) FROM pg_catalog.pg_attribute a
     WHERE a.attrelid = pg_catalog.to_regclass('${CONNECTIONS}') AND a.attnum > 0 AND NOT a.attisdropped) AS connection_columns,
  (SELECT pg_catalog.array_agg(a.attname::text ORDER BY a.attnum) FROM pg_catalog.pg_attribute a
     WHERE a.attrelid = pg_catalog.to_regclass('${LINKS}') AND a.attnum > 0 AND NOT a.attisdropped) AS link_columns,
  (SELECT count(*)::int FROM pg_catalog.pg_policy p WHERE p.polrelid IN (pg_catalog.to_regclass('${CONNECTIONS}'), pg_catalog.to_regclass('${LINKS}'))) AS policies`)).rows[0];

test('PostgreSQL 16: SQL 202 through its production tool: the tables, policies and functions as intended; members connect, the refresh job records runs, claims link only to the tenant\'s claims, through the functions only; the policies limit reads to the tenant; re-run a no-op', { timeout: 600000 }, async (t) => withPg(t, 'pg-sql202-prod-', 62300, [...SCHEMA, DEFAULT_PRIVILEGES], async ({ admin, connectAs }) => {
  const connect = () => connectAs('checksops_admin');
  const s = (await inspectReleaseProduction(KEY, { connect, pin: PIN, root: ROOT })).details;
  assert.deepEqual(s.precondition_failures, [], JSON.stringify(s.release_sql_inspect));
  assert.deepEqual(s.release_sql_inspect.prerequisites_missing, []);
  assert.deepEqual(s.release_sql_inspect.counts, { claims_claim_number_unique: 1 });
  assert.equal(s.already_applied, false);
  assert.deepEqual(s.predecessors, {});
  assert.equal(s.live_definition_sha256, ABSENT);
  const pin = authorized(PIN, s.live_definition_sha256);
  const applied = await executeReleaseProductionApply(KEY, manifest(pin), { root: ROOT, pin, connect, consumedPath: consumedPath() });
  assert.equal(applied.ok, true, JSON.stringify(applied));
  assert.equal(applied.details.receipt.before_hash, ABSENT);
  assert.equal(applied.details.receipt.after_hash, PIN.intended_replacement_sha256);
  // The tables: owned by the login, RLS on (not forced), one policy, no trigger, SELECT only for checksops and authenticated.
  for (const [table, policy] of [[CONNECTIONS, 'aws_select_claimtitan_connections'], [LINKS, 'aws_select_claimtitan_claim_links']]) {
    const row = (await admin.query(`SELECT pg_catalog.pg_get_userbyid(c.relowner) AS owner, c.relrowsecurity AS rls, c.relforcerowsecurity AS forced,
      ARRAY(SELECT p.polname::text FROM pg_catalog.pg_policy p WHERE p.polrelid = c.oid ORDER BY 1)::text[] AS policies,
      (SELECT count(*)::int FROM pg_catalog.pg_trigger g WHERE g.tgrelid = c.oid AND NOT g.tgisinternal) AS triggers,
      ARRAY(SELECT a.grantee::regrole::text || ' ' || a.privilege_type FROM pg_catalog.aclexplode(c.relacl) a WHERE a.grantee <> c.relowner ORDER BY 1)::text[] AS grants
      FROM pg_catalog.pg_class c WHERE c.oid = '${table}'::regclass`)).rows[0];
    assert.deepEqual(row, { owner: 'checksops_admin', rls: true, forced: false, policies: [policy], triggers: 0, grants: ['authenticated SELECT', 'checksops SELECT'] }, table);
  }
  for (const fn of FUNCTIONS) {
    const f = (await admin.query(`SELECT pg_catalog.pg_get_userbyid(p.proowner) AS owner, p.prosecdef AS definer,
      ARRAY(SELECT CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE a.grantee::regrole::text END FROM pg_catalog.aclexplode(p.proacl) a ORDER BY 1)::text[] AS grantees,
      has_function_privilege('authenticated', p.oid, 'EXECUTE') AS authenticated, has_function_privilege('anon', p.oid, 'EXECUTE') AS anon
      FROM pg_catalog.pg_proc p WHERE p.oid = $1::regprocedure`, [fn])).rows[0];
    assert.deepEqual(f, { owner: 'checksops_admin', definer: true, grantees: ['checksops', 'checksops_admin'], authenticated: false, anon: false }, fn);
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
  const call = async (user, sql, params) => {
    const r = await as(user, sql, params);
    return r.error ? { error: r.error } : r.rows[0].result;
  };
  const conn = { tenant: TENANT_A, team: TEAM, name: '  Acme Restoration  ', ctUser: CT_USER, email: ' Owner@Acme.Example ', user: MEMBER_A };
  const save = (over = {}, signedIn) => {
    const e = { ...conn, ...over };
    return call(signedIn === undefined ? e.user : signedIn, 'SELECT public.aws_claimtitan_connection_save($1, $2, $3, $4, $5, $6) AS result',
      [e.tenant, e.team, e.name, e.ctUser, e.email, e.user]);
  };
  const disconnect = (connection, over = {}, signedIn) => {
    const e = { tenant: TENANT_A, user: MEMBER_A, ...over };
    return call(signedIn === undefined ? e.user : signedIn, 'SELECT public.aws_claimtitan_connection_disconnect($1, $2, $3) AS result', [e.tenant, connection, e.user]);
  };
  const refresh = (connection, outcome, cursor = null, code = null) => call(NONE,
    'SELECT public.aws_claimtitan_connection_refresh_result($1, $2, $3, $4) AS result', [connection, outcome, cursor, code]);
  const link = (connection, over = {}, signedIn) => {
    const e = { ctClaim: CT_CLAIM_1, claim: CLAIM_A, method: 'created', updated: '2026-12-10T10:00:00Z', user: null, ...over };
    return call(signedIn === undefined ? (e.user ?? NONE) : signedIn, 'SELECT public.aws_claimtitan_claim_link_record($1, $2, $3, $4, $5, $6) AS result',
      [connection, e.ctClaim, e.claim, e.method, e.updated, e.user]);
  };
  const stale = (connection, ctClaim) => call(NONE, 'SELECT public.aws_claimtitan_claim_link_mark_stale($1, $2) AS result', [connection, ctClaim]);
  const refused = (r, code, message) => {
    assert.ok(r?.error, `expected ${code} ${message}, got ${JSON.stringify(r)}`);
    assert.equal(r.error.code, code, r.error.message);
    assert.equal(r.error.message, message);
  };
  try {
    // Connect: inputs trimmed, the email lowercased; a new row, active.
    const first = await save();
    assert.equal(first.error, undefined, first.error?.message);
    assert.equal(first.reconnected, false);
    const c = first.connection;
    assert.deepEqual([c.tenant_id, c.team_id, c.team_name, c.ct_user_id, c.ct_user_email, c.status, c.connected_by, c.notes_enabled, c.refresh_cursor],
      [TENANT_A, TEAM, 'Acme Restoration', CT_USER, 'owner@acme.example', 'active', MEMBER_A, false, null]);
    // Nothing in the row is a credential.
    assert.deepEqual(Object.keys(c).filter((k) => /token|secret|password|cipher|credential/i.test(k)), []);

    // Refusals, nothing written.
    const before = await connections(admin);
    refused(await save({ user: MEMBER_B }), '42501', 'claimtitan_forbidden'); // not a member of tenant A
    refused(await save({ user: PLATFORM_OWNER }), '42501', 'claimtitan_forbidden'); // the platform owner is not a member
    refused(await save({}, MEMBER_B), '42501', 'claimtitan_forbidden'); // p_user_id is not the signed-in user
    refused(await save({}, NONE), '42501', 'claimtitan_forbidden'); // no signed-in user
    refused(await save({}, ''), '42501', 'claimtitan_forbidden'); // an empty sign-in
    refused(await save({ tenant: null }), '42501', 'claimtitan_forbidden');
    for (const team of [0, -1, null]) refused(await save({ team }), '22023', 'claimtitan_invalid: team_id');
    for (const name of ['   ', null, 'x'.repeat(201)]) refused(await save({ name }), '22023', 'claimtitan_invalid: team_name');
    for (const ctUser of [0, null]) refused(await save({ ctUser }), '22023', 'claimtitan_invalid: ct_user_id');
    for (const email of ['no-at-sign', '@x.example', null, `${'a'.repeat(320)}@x.example`]) refused(await save({ email }), '22023', 'claimtitan_invalid: ct_user_email');
    assert.deepEqual(await connections(admin), before);
    // Another tenant may connect the same ClaimTitan team.
    const other = await save({ tenant: TENANT_B, user: MEMBER_B });
    assert.equal(other.error, undefined, other.error?.message);
    assert.notEqual(other.connection.id, c.id);
    assert.equal((await connections(admin)).length, 2);

    // The refresh job: the cursor moves forward only; error keeps the status; unknown connections answer null.
    assert.equal(await refresh(c.id, 'ok', '2026-12-01T00:00:00Z'), 'active');
    assert.equal(await refresh(c.id, 'ok', '2026-11-01T00:00:00Z'), 'active');
    assert.equal(await refresh(c.id, 'ok', null), 'active');
    let row = (await connections(admin)).find((r) => r.id === c.id);
    assert.equal(row.refresh_cursor.toISOString(), '2026-12-01T00:00:00.000Z');
    assert.equal(await refresh(c.id, 'error', null, 'http_429'), 'active');
    row = (await connections(admin)).find((r) => r.id === c.id);
    assert.deepEqual([row.status, row.last_error_code], ['active', 'http_429']);
    assert.equal(await refresh(c.id, 'ok', '2026-12-05T00:00:00Z'), 'active');
    row = (await connections(admin)).find((r) => r.id === c.id);
    assert.deepEqual([row.last_error_code, row.refresh_cursor.toISOString()], [null, '2026-12-05T00:00:00.000Z']);
    refused(await refresh(c.id, 'maybe'), '22023', 'claimtitan_invalid: outcome');
    refused(await refresh(c.id, 'error', null, null), '22023', 'claimtitan_invalid: error_code');
    refused(await refresh(c.id, 'error', null, 'Bearer abc'), '22023', 'claimtitan_invalid: error_code');
    assert.equal(await refresh(UNKNOWN, 'ok'), null);

    // Links: a claim of the tenant (org_id), and a claim with no org_id that one of the tenant's checks carries.
    const l1 = await link(c.id);
    assert.equal(l1.error, undefined, l1.error?.message);
    assert.equal(l1.created, true);
    assert.deepEqual([l1.link.tenant_id, l1.link.ct_claim_id, l1.link.claim_id, l1.link.match_method, l1.link.linked_by, l1.link.stale],
      [TENANT_A, CT_CLAIM_1, CLAIM_A, 'created', null, false]);
    const l2 = await link(c.id, { ctClaim: CT_CLAIM_2, claim: CLAIM_VIA_CHECK, method: 'matched_claim_number' });
    assert.equal(l2.error, undefined, l2.error?.message);
    assert.equal(l2.link.match_method, 'matched_claim_number');
    // The same link again only refreshes it (created false, the method kept).
    const again = await link(c.id, { method: 'matched_claim_number', updated: '2026-12-11T10:00:00Z' });
    assert.deepEqual([again.created, again.link.id, again.link.match_method, again.link.ct_updated_at], [false, l1.link.id, 'created', '2026-12-11T10:00:00+00:00']);
    const linksBefore = await links(admin);
    assert.equal(linksBefore.length, 2);
    // Refusals, nothing written.
    refused(await link(c.id, { ctClaim: CT_CLAIM_3, claim: CLAIM_B }), 'P0002', 'claimtitan_claim_not_found'); // another tenant's
    refused(await link(c.id, { ctClaim: CT_CLAIM_3, claim: CLAIM_ORPHAN }), 'P0002', 'claimtitan_claim_not_found');
    refused(await link(c.id, { ctClaim: CT_CLAIM_3, claim: UNKNOWN }), 'P0002', 'claimtitan_claim_not_found');
    refused(await link(c.id, { ctClaim: CT_CLAIM_3 }), '23505', 'claimtitan_link_claim_taken'); // CLAIM_A already has CT_CLAIM_1
    refused(await link(c.id, { claim: CLAIM_A2 }), '55000', 'claimtitan_link_conflict'); // the import never moves a link
    refused(await link(c.id, { ctClaim: CT_CLAIM_3, claim: CLAIM_A2, user: MEMBER_A }), '22023', 'claimtitan_invalid: user_id');
    for (const method of ['guess', null]) refused(await link(c.id, { ctClaim: CT_CLAIM_3, claim: CLAIM_A2, method }), '22023', 'claimtitan_invalid: match_method');
    for (const ctClaim of [0, null]) refused(await link(c.id, { ctClaim, claim: CLAIM_A2 }), '22023', 'claimtitan_invalid: ct_claim_id');
    refused(await link(c.id, { ctClaim: CT_CLAIM_3, claim: null }), '22023', 'claimtitan_invalid: claim_id');
    refused(await link(UNKNOWN, { ctClaim: CT_CLAIM_3, claim: CLAIM_A2 }), '55000', 'claimtitan_connection_not_active');
    // A manual link: members of the connection's tenant only.
    refused(await link(c.id, { claim: CLAIM_A2, method: 'manual', user: MEMBER_B }), '42501', 'claimtitan_forbidden');
    refused(await link(c.id, { claim: CLAIM_A2, method: 'manual', user: MEMBER_A }, MEMBER_B), '42501', 'claimtitan_forbidden');
    refused(await link(c.id, { claim: CLAIM_A2, method: 'manual', user: PLATFORM_OWNER }), '42501', 'claimtitan_forbidden');
    refused(await link(c.id, { claim: CLAIM_A2, method: 'manual', user: null }), '42501', 'claimtitan_forbidden');
    assert.deepEqual(await links(admin), linksBefore);
    // A member moves the link by hand: the same row, manual, linked_by set.
    const manual = await link(c.id, { claim: CLAIM_A2, method: 'manual', user: MEMBER_A });
    assert.equal(manual.error, undefined, manual.error?.message);
    assert.deepEqual([manual.created, manual.link.id, manual.link.claim_id, manual.link.match_method, manual.link.linked_by], [false, l1.link.id, CLAIM_A2, 'manual', MEMBER_A]);
    // The import touching it again keeps the member's link.
    const kept = await link(c.id, { claim: CLAIM_A2, method: 'matched_claim_number' });
    assert.deepEqual([kept.link.match_method, kept.link.linked_by], ['manual', MEMBER_A]);
    // Stale once.
    assert.equal(await stale(c.id, CT_CLAIM_2), true);
    assert.equal(await stale(c.id, CT_CLAIM_2), false);
    assert.equal(await stale(c.id, CT_CLAIM_3), false);
    assert.equal((await links(admin)).find((r) => r.ct_claim === String(CT_CLAIM_2)).stale, true);
    // A later import of the claim clears it.
    assert.equal((await link(c.id, { ctClaim: CT_CLAIM_2, claim: CLAIM_VIA_CHECK, method: 'matched_claim_number' })).link.stale, false);

    // ClaimTitan answered 401: needs_reconnect, and the import stops linking.
    assert.equal(await refresh(c.id, 'unauthorized', null, 'http_401'), 'needs_reconnect');
    refused(await link(c.id, { ctClaim: CT_CLAIM_3, claim: CLAIM_A }), '55000', 'claimtitan_connection_not_active');
    // Disconnect: members of the tenant only; once.
    refused(await disconnect(c.id, { user: MEMBER_B }), '42501', 'claimtitan_forbidden');
    refused(await disconnect(c.id, {}, NONE), '42501', 'claimtitan_forbidden');
    assert.equal(await disconnect(other.connection.id), false, 'another tenant\'s connection');
    assert.equal(await disconnect(c.id), true);
    assert.equal(await disconnect(c.id), false, 'already disconnected');
    row = (await connections(admin)).find((r) => r.id === c.id);
    assert.deepEqual([row.status, row.disconnected_by], ['disconnected', MEMBER_A]);
    // The refresh job changes nothing on a disconnected connection.
    assert.equal(await refresh(c.id, 'ok', '2027-01-01T00:00:00Z'), 'disconnected');
    assert.equal((await connections(admin)).find((r) => r.id === c.id).refresh_cursor.toISOString(), '2026-12-05T00:00:00.000Z');
    // Reconnect: the same row back to active, its cursor and links kept, the error and disconnect fields cleared.
    const back = await save({ ctUser: CT_USER + 1, email: 'second@acme.example' });
    assert.equal(back.error, undefined, back.error?.message);
    assert.equal(back.reconnected, true);
    assert.deepEqual([back.connection.id, back.connection.status, back.connection.ct_user_id, back.connection.ct_user_email, back.connection.refresh_cursor,
      back.connection.last_error_code, back.connection.disconnected_by], [c.id, 'active', CT_USER + 1, 'second@acme.example', '2026-12-05T00:00:00+00:00', null, null]);
    assert.equal((await links(admin)).length, 2);

    // The SELECT policies: a member reads the tenant's rows only; no signed-in user reads none.
    const visible = async (user, table) => (await as(user, `SELECT tenant_id::text AS t FROM ${table}`)).rows.map((r) => r.t);
    assert.deepEqual(await visible(MEMBER_A, CONNECTIONS), [TENANT_A]);
    assert.deepEqual(await visible(MEMBER_B, CONNECTIONS), [TENANT_B]);
    assert.deepEqual(await visible(NONE, CONNECTIONS), []);
    assert.deepEqual(await visible(MEMBER_A, LINKS), [TENANT_A, TENANT_A]);
    assert.deepEqual(await visible(MEMBER_B, LINKS), []);
    assert.deepEqual(await visible(NONE, LINKS), []);
    // The API role never writes the tables itself.
    for (const sql of [`INSERT INTO ${CONNECTIONS} (tenant_id, team_id, team_name, ct_user_id, ct_user_email, connected_by) VALUES ('${TENANT_A}', 1, 'x', 1, 'a@b.c', '${MEMBER_A}')`,
      `UPDATE ${CONNECTIONS} SET status = 'active'`, `DELETE FROM ${CONNECTIONS}`,
      `UPDATE ${LINKS} SET stale = true`, `DELETE FROM ${LINKS}`]) {
      const r = await as(MEMBER_A, sql);
      assert.equal(r.error?.code, '42501', sql);
    }
  } finally {
    await api.end();
  }

  // The file again is a no-op (the rows kept); the tool sees it in place and refuses a re-apply.
  const keptConnections = await connections(admin);
  const keptLinks = await links(admin);
  const rerun = await runFile(connectAs);
  assert.equal(rerun.error, null);
  assert.ok(rerun.notices.includes('sql202_already_current'), JSON.stringify(rerun.notices));
  assert.deepEqual(await connections(admin), keptConnections);
  assert.deepEqual(await links(admin), keptLinks);
  const inspected = (await inspectReleaseProduction(KEY, { connect, pin, root: ROOT })).details;
  assert.equal(inspected.already_applied, true);
  assert.deepEqual(inspected.precondition_failures, []);
  assert.equal(inspected.live_definition_sha256, PIN.intended_replacement_sha256);
  const replay = await executeReleaseProductionApply(KEY, manifest(pin), { root: ROOT, pin, connect, consumedPath: consumedPath() });
  assert.equal(replay.ok, false);
  assert.equal(replay.code, CODES.UNRELATED_MUTATION);

  // Deleting a claim removes its links (ON DELETE CASCADE); the connection stays.
  await admin.query(`DELETE FROM public.claims WHERE id = '${CLAIM_A2}'`);
  assert.deepEqual((await links(admin)).map((r) => r.claim_id), [CLAIM_VIA_CHECK]);
  assert.equal((await connections(admin)).length, 2);
}));

test('PostgreSQL 16: the file refuses, and changes nothing, on a claimtitan table with other columns, a missing prerequisite or a login that cannot read the claims past row security; the count reports a missing UNIQUE without refusing', { timeout: 600000 }, async (t) => withPg(t, 'pg-sql202-refuse-', 62400, [
  SQL90_WRITE_HELPERS,
  `CREATE TABLE ${LINKS} (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id uuid NOT NULL, ct_claim_id bigint);
   INSERT INTO ${LINKS} (tenant_id, ct_claim_id) VALUES ('${TENANT_A}', 1);
   CREATE ROLE other_owner NOLOGIN;`,
], async ({ admin, connectAs }) => {
  const connect = () => connectAs('checksops_admin');
  const before = await catalog(admin);
  assert.deepEqual(before, { functions: 0, connection_columns: null, link_columns: ['id', 'tenant_id', 'ct_claim_id'], policies: 0 });
  // The engine refuses the pre-state too: the table is not the intended one. No claim_number UNIQUE here: reported, not refused.
  const s = (await inspectReleaseProduction(KEY, { connect, pin: PIN, root: ROOT })).details;
  assert.ok(s.precondition_failures.includes('created_tables_absent_or_intended'), JSON.stringify(s.precondition_failures));
  assert.deepEqual(s.precondition_failures, ['created_tables_absent_or_intended']);
  assert.deepEqual(s.release_sql_inspect.counts, { claims_claim_number_unique: 0 });
  assert.equal(s.already_applied, false);

  const unexpected = await runFile(connectAs);
  assert.equal(unexpected.error?.code, '55000', unexpected.error?.message);
  assert.equal(unexpected.error.message, 'sql202_unexpected_table: public.claimtitan_claim_links has columns {ct_claim_id,id,tenant_id}');
  assert.deepEqual(await catalog(admin), before);
  await admin.query(`DROP TABLE ${LINKS}`);
  const absent = { functions: 0, connection_columns: null, link_columns: null, policies: 0 };

  // A missing prerequisite (a table, a column, SQL 90's helper): refused before anything is created.
  for (const [rename, undo, missing] of [
    ['ALTER TABLE public.tenant_users RENAME TO tenant_users_sql202_test', 'ALTER TABLE public.tenant_users_sql202_test RENAME TO tenant_users', 'public.tenant_users'],
    ['ALTER TABLE public.claims RENAME COLUMN org_id TO org_id_sql202_test', 'ALTER TABLE public.claims RENAME COLUMN org_id_sql202_test TO org_id', 'column public.claims.org_id'],
    ['ALTER FUNCTION public.aws_can_write_tenant(uuid) RENAME TO aws_can_write_tenant_sql202_test', 'ALTER FUNCTION public.aws_can_write_tenant_sql202_test(uuid) RENAME TO aws_can_write_tenant', 'public.aws_can_write_tenant(uuid)'],
  ]) {
    await admin.query(rename);
    try {
      const r = await runFile(connectAs);
      assert.equal(r.error?.code, '55000', r.error?.message);
      assert.equal(r.error.message, `sql202_prerequisite_missing: ${missing}`);
      assert.deepEqual(await catalog(admin), absent);
    } finally {
      await admin.query(undo);
    }
  }
  // The applying login does not own claims: a DEFINER filtered by row security could not find the claim.
  await admin.query('ALTER TABLE public.claims OWNER TO other_owner');
  try {
    const r = await runFile(connectAs);
    assert.equal(r.error?.code, '55000', r.error?.message);
    assert.match(r.error.message, /^sql202_definer_cannot_read: /);
    assert.deepEqual(await catalog(admin), absent);
  } finally {
    await admin.query('ALTER TABLE public.claims OWNER TO checksops_admin');
  }
  // With everything in place the file applies; run again it notices it is current.
  const first = await runFile(connectAs);
  assert.equal(first.error, null, first.error?.message);
  assert.ok(!first.notices.includes('sql202_already_current'));
  const shape = {
    functions: 5,
    connection_columns: ['id', 'tenant_id', 'team_id', 'team_name', 'ct_user_id', 'ct_user_email', 'status', 'refresh_cursor', 'last_refresh_at',
      'last_error_code', 'last_error_at', 'notes_enabled', 'connected_by', 'connected_at', 'disconnected_by', 'disconnected_at', 'created_at', 'updated_at'],
    link_columns: ['id', 'tenant_id', 'connection_id', 'ct_claim_id', 'claim_id', 'match_method', 'ct_updated_at', 'last_synced_at', 'stale', 'linked_by',
      'created_at', 'updated_at'],
    policies: 2,
  };
  assert.deepEqual(await catalog(admin), shape);
  const second = await runFile(connectAs);
  assert.equal(second.error, null);
  assert.ok(second.notices.includes('sql202_already_current'));
  assert.deepEqual(await catalog(admin), shape);
  const after = (await inspectReleaseProduction(KEY, { connect, pin: PIN, root: ROOT })).details;
  assert.equal(after.live_definition_sha256, PIN.intended_replacement_sha256);
  assert.equal(after.already_applied, true);
}));
