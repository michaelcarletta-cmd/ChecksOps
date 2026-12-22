/**
 * SQL 207 (aws/workflows/sql/207_claimtitan_claim_refresh_fields.sql) on PostgreSQL 16, through its production tool, the
 * owner the non-superuser checksops_admin login (production's admin login, which applies the file). Owner 2026-12-22:
 * "Start SQL 206 PR" (206 was taken on main; 207 is the next free number); slice 2 of
 * docs/CLAIMTITAN_CLAIM_REFRESH_DESIGN.md (§5, R4 and R5). SQL 202's reviewed file is applied first (its tables are SQL
 * 207's prerequisites); claims carries the columns SQL 207 writes with the types the copied database has, row level
 * security on claims and check_intake_items, and a stand-in for production's status triggers
 * (helpers/sql207-claimtitan-refresh-fields-schema.mjs). The function is called as checksops, the API login, with no
 * app identity, as the scheduled claimtitan-sync job runs.
 *
 *   - one apply through the production tool reaches the intended fingerprint from the absent pre-state; the function is
 *     SECURITY DEFINER, owned by the login, EXECUTE for checksops (and the owner) only; the table SELECT only;
 *   - the reason for the file: as checksops with no app identity, a plain UPDATE of claims changes nothing;
 *   - updated: only the given, differing fields, trimmed, in a fixed order, each with one audit row; status and the
 *     status trigger untouched; claim_number never written; the link's ct_updated_at moves;
 *   - unchanged (same values, or only empty and null values), not_newer (same or older updated_at), stale, not_found
 *     (unknown or inactive connection, unknown ClaimTitan claim, another company's connection) and not_owned (the
 *     linked claim is not the company's), none of which writes a claim or an audit row;
 *   - a value is never cleared; is_closed is set only to true; a claim with no org_id carried by the company's check is
 *     the company's (SQL 173's rule);
 *   - 22023 claimtitan_invalid for bad arguments, an unknown field, a non-string or over-long value, a malformed state
 *     code, a malformed or impossible loss date and a non-boolean is_closed, writing nothing;
 *   - members read their company's audit rows through the policy, not another company's; authenticated and anon cannot
 *     call the function or write the table;
 *   - the file run again is a no-op (sql207_already_current) and the tool refuses a re-apply;
 *   - the file refuses (55000), and changes nothing, with sql207_prerequisite_missing, sql207_unexpected_column_type,
 *     sql207_definer_cannot_write and sql207_unexpected_table.
 *
 * Run: node --test aws/tests/sql207-claimtitan-refresh-fields-pg.test.mjs (needs PostgreSQL 16; as root the PG helpers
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
import { CLAIM_A, MEMBER_A, MEMBER_B, TENANT_A, TENANT_B, pgSkipReason, releaseFixture } from './helpers/release-sql-pg.mjs';
import { SQL207_SCHEMA } from './helpers/sql207-claimtitan-refresh-fields-schema.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '../..');
const KEY = 'sql207';
const FN = 'public.aws_claimtitan_claim_refresh_apply(uuid, bigint, timestamp with time zone, jsonb)';
const TABLE = 'public.claimtitan_claim_field_changes';
/** The expected pre-state: the table and the function absent. */
const ABSENT = releaseStateHash(KEY, {});
const STAGING_REF = 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/0000000000';
const PIN = loadReleaseProductionPin(KEY, ROOT);
const TEXT = fs.readFileSync(path.join(ROOT, PIN.filename), 'utf8');

const CONN_A = 'c2070000-0000-4000-8000-0000000000a1';
const CONN_B = 'c2070000-0000-4000-8000-0000000000b1';
const CONN_A_OLD = 'c2070000-0000-4000-8000-0000000000a9'; // tenant A, disconnected
const CLAIM_A2 = 'c2070000-0000-4000-8000-0000000000a4'; // tenant A's, linked stale
const CLAIM_A3 = 'c2070000-0000-4000-8000-0000000000a6'; // no org_id, carried by a tenant A check
const CHECK_A3 = 'c2070000-0000-4000-8000-0000000000a7';
const CLAIM_B = 'c2070000-0000-4000-8000-0000000000b4'; // tenant B's, linked from A's connection by mistake
const CT_A = 7001; // CLAIM_A
const CT_STALE = 7002; // CLAIM_A2, stale
const CT_FOREIGN = 7003; // CLAIM_B
const CT_NOORG = 7004; // CLAIM_A3
const CT_OLD = 7005; // on the disconnected connection
const CT_B = 7006; // B's link to CLAIM_B

const SEED = `
UPDATE public.claims SET claim_number = 'A-0001', policyholder_name = 'Pat Old', state_code = 'NJ', loss_type = 'Wind',
  status = 'open' WHERE id = '${CLAIM_A}';
INSERT INTO public.claims (id, org_id, claim_number, created_at, policyholder_name, status) VALUES
  ('${CLAIM_A2}', '${TENANT_A}', 'A-0002', now(), 'Stale Person', 'open'),
  ('${CLAIM_A3}', NULL, 'A-0003', now(), 'No Org', 'open'),
  ('${CLAIM_B}', '${TENANT_B}', 'B-0001', now(), 'Bravo Person', 'open');
INSERT INTO public.check_intake_items (id, tenant_id, claim_id, status) VALUES ('${CHECK_A3}', '${TENANT_A}', '${CLAIM_A3}', 'received');
INSERT INTO public.claimtitan_connections (id, tenant_id, team_id, team_name, ct_user_id, ct_user_email, connected_by) VALUES
  ('${CONN_A}', '${TENANT_A}', 4071, 'Acme', 87, 'owner@acme.example', '${MEMBER_A}'),
  ('${CONN_B}', '${TENANT_B}', 4072, 'Bravo', 88, 'owner@bravo.example', '${MEMBER_B}');
INSERT INTO public.claimtitan_connections (id, tenant_id, team_id, team_name, ct_user_id, ct_user_email, connected_by, status, disconnected_by, disconnected_at) VALUES
  ('${CONN_A_OLD}', '${TENANT_A}', 4079, 'Old', 89, 'old@acme.example', '${MEMBER_A}', 'disconnected', '${MEMBER_A}', now());
INSERT INTO public.claimtitan_claim_links (tenant_id, connection_id, ct_claim_id, claim_id, match_method) VALUES
  ('${TENANT_A}', '${CONN_A}', ${CT_A}, '${CLAIM_A}', 'created'),
  ('${TENANT_A}', '${CONN_A}', ${CT_STALE}, '${CLAIM_A2}', 'created'),
  ('${TENANT_A}', '${CONN_A}', ${CT_FOREIGN}, '${CLAIM_B}', 'created'),
  ('${TENANT_A}', '${CONN_A}', ${CT_NOORG}, '${CLAIM_A3}', 'created'),
  ('${TENANT_A}', '${CONN_A_OLD}', ${CT_OLD}, '${CLAIM_A}', 'created'),
  ('${TENANT_B}', '${CONN_B}', ${CT_B}, '${CLAIM_B}', 'created');
UPDATE public.claimtitan_claim_links SET stale = true WHERE ct_claim_id = ${CT_STALE};`;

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
    build_timestamp: '2026-12-22T20:00:00.000Z',
  };
}
const consumedPath = () => path.join(os.tmpdir(), `sql207-pg-consumed-${process.pid}-${Math.random().toString(16).slice(2)}.json`);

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

const objectsPresent = async (admin) => (await admin.query(`SELECT
  (pg_catalog.to_regprocedure('${FN}') IS NOT NULL)::int + (pg_catalog.to_regclass('${TABLE}') IS NOT NULL)::int AS n`)).rows[0].n;

test('PostgreSQL 16: SQL 207 through its production tool: the checksops-only function updates only the listed fields of a linked claim of the company, newer only, never clearing, never status, one audit row per change; members read their own audit rows; re-run a no-op', { timeout: 600000 }, async (t) => withPg(t, 'pg-sql207-prod-', 64630, [...SQL207_SCHEMA, SEED], async ({ admin, connectAs }) => {
  const connect = () => connectAs('checksops_admin');
  const s = (await inspectReleaseProduction(KEY, { connect, pin: PIN, root: ROOT })).details;
  assert.deepEqual(s.precondition_failures, [], JSON.stringify(s.release_sql_inspect));
  assert.deepEqual(s.release_sql_inspect.prerequisites_missing, []);
  assert.equal(s.already_applied, false);
  assert.deepEqual(s.predecessors, {});
  assert.equal(s.live_definition_sha256, ABSENT);
  const pin = authorized(PIN, s.live_definition_sha256);
  const applied = await executeReleaseProductionApply(KEY, manifest(pin), { root: ROOT, pin, connect, consumedPath: consumedPath() });
  assert.equal(applied.ok, true, JSON.stringify(applied));
  assert.equal(applied.details.receipt.before_hash, ABSENT);
  assert.equal(applied.details.receipt.after_hash, PIN.intended_replacement_sha256);
  const f = (await admin.query(`SELECT pg_catalog.pg_get_userbyid(p.proowner) AS owner, p.prosecdef AS definer, p.provolatile::text AS vol,
    ARRAY(SELECT CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE a.grantee::regrole::text END FROM pg_catalog.aclexplode(p.proacl) a ORDER BY 1)::text[] AS grantees
    FROM pg_catalog.pg_proc p WHERE p.oid = $1::regprocedure`, [FN])).rows[0];
  assert.deepEqual(f, { owner: 'checksops_admin', definer: true, vol: 'v', grantees: ['checksops', 'checksops_admin'] });
  for (const [role, priv, allowed] of [['checksops', 'SELECT', true], ['authenticated', 'SELECT', true], ['checksops', 'INSERT', false],
    ['checksops', 'UPDATE', false], ['checksops', 'DELETE', false], ['authenticated', 'INSERT', false], ['anon', 'SELECT', false]]) {
    assert.equal((await admin.query('SELECT has_table_privilege($1, $2, $3) AS a', [role, TABLE, priv])).rows[0].a, allowed, `${role} ${priv}`);
  }

  const api = await connectAs('checksops');
  const one = async (sql, params = []) => {
    await api.query('BEGIN');
    try {
      const res = await api.query(sql, params);
      await api.query('COMMIT');
      return { rows: res.rows, error: null };
    } catch (error) {
      await api.query('ROLLBACK');
      return { rows: null, error };
    }
  };
  const call = async (conn, ct, at, fields) => {
    const r = await one('SELECT public.aws_claimtitan_claim_refresh_apply($1, $2, $3, $4) AS r', [conn, ct, at, fields === undefined ? null : JSON.stringify(fields)]);
    return r.error ? { error: r.error } : r.rows[0].r;
  };
  const refused = (r, message) => {
    assert.ok(r?.error, `expected 22023 ${message}, got ${JSON.stringify(r)}`);
    assert.equal(r.error.code, '22023', r.error.message);
    assert.equal(r.error.message, message);
  };
  const claim = async (id) => (await admin.query(`SELECT claim_number, policyholder_name, policyholder_address, state_code, insurance_company,
    to_char(loss_date, 'YYYY-MM-DD') AS loss_date, loss_type, loss_description, is_closed, status, status_trigger_runs,
    retention_purge_after IS NULL AS no_purge FROM public.claims WHERE id = $1`, [id])).rows[0];
  const audit = async () => (await admin.query(`SELECT claim_id::text AS claim, tenant_id::text AS tenant, ct_claim_id::int AS ct, field, old_value, new_value
    FROM ${TABLE} ORDER BY changed_at, array_position(ARRAY['policyholder_name', 'policyholder_address', 'state_code', 'insurance_company',
      'loss_date', 'loss_type', 'loss_description', 'is_closed'], field)`)).rows;
  const linkAt = async (ct) => (await admin.query(`SELECT ct_updated_at FROM public.claimtitan_claim_links WHERE connection_id = $1 AND ct_claim_id = $2`, [CONN_A, ct])).rows[0].ct_updated_at;
  const auditCount = async () => (await admin.query(`SELECT count(*)::int AS n FROM ${TABLE}`)).rows[0].n;
  try {
    // Why the file exists: as checksops with no app identity a plain UPDATE of claims changes nothing (refused here, where
    // checksops holds no UPDATE on claims; where it does, row level security hides every claim from it).
    const plain = await one(`UPDATE public.claims SET policyholder_name = 'x' WHERE id = '${CLAIM_A}'`);
    assert.ok(plain.error?.code === '42501' || (plain.error === null && plain.rows.length === 0), plain.error?.message);
    assert.equal((await claim(CLAIM_A)).policyholder_name, 'Pat Old');

    // updated: trimmed values, only the differing ones, a fixed order; empty and null values skipped; is_closed false ignored.
    const first = await call(CONN_A, CT_A, '2026-12-20T10:00:00Z', {
      loss_date: '2026-11-03', policyholder_name: '  Pat New  ', state_code: 'NJ', insurance_company: 'Acme Mutual',
      loss_type: '', loss_description: null, is_closed: false, policyholder_address: '1 Main St, Newark NJ',
    });
    assert.deepEqual(first, { status: 'updated', changed: ['policyholder_name', 'policyholder_address', 'insurance_company', 'loss_date'] });
    assert.deepEqual(await claim(CLAIM_A), {
      claim_number: 'A-0001', policyholder_name: 'Pat New', policyholder_address: '1 Main St, Newark NJ', state_code: 'NJ',
      insurance_company: 'Acme Mutual', loss_date: '2026-11-03', loss_type: 'Wind', loss_description: null, is_closed: false,
      status: 'open', status_trigger_runs: 0, no_purge: true,
    });
    assert.deepEqual(await audit(), [
      { claim: CLAIM_A, tenant: TENANT_A, ct: CT_A, field: 'policyholder_name', old_value: 'Pat Old', new_value: 'Pat New' },
      { claim: CLAIM_A, tenant: TENANT_A, ct: CT_A, field: 'policyholder_address', old_value: null, new_value: '1 Main St, Newark NJ' },
      { claim: CLAIM_A, tenant: TENANT_A, ct: CT_A, field: 'insurance_company', old_value: null, new_value: 'Acme Mutual' },
      { claim: CLAIM_A, tenant: TENANT_A, ct: CT_A, field: 'loss_date', old_value: null, new_value: '2026-11-03' },
    ]);
    assert.equal((await linkAt(CT_A)).toISOString(), '2026-12-20T10:00:00.000Z');

    // not_newer: the same or an older updated_at writes nothing.
    assert.deepEqual(await call(CONN_A, CT_A, '2026-12-20T10:00:00Z', { policyholder_name: 'Other' }), { status: 'not_newer', changed: [] });
    assert.deepEqual(await call(CONN_A, CT_A, '2026-12-19T10:00:00Z', { policyholder_name: 'Other' }), { status: 'not_newer', changed: [] });
    assert.equal((await claim(CLAIM_A)).policyholder_name, 'Pat New');
    // unchanged: the same values, or only empty values; the link still moves forward.
    assert.deepEqual(await call(CONN_A, CT_A, '2026-12-21T10:00:00Z', { policyholder_name: 'Pat New', loss_date: '2026-11-03' }), { status: 'unchanged', changed: [] });
    assert.deepEqual(await call(CONN_A, CT_A, '2026-12-21T11:00:00Z', { policyholder_name: '   ', state_code: null }), { status: 'unchanged', changed: [] });
    assert.deepEqual(await call(CONN_A, CT_A, '2026-12-21T12:00:00Z', {}), { status: 'unchanged', changed: [] });
    assert.equal((await linkAt(CT_A)).toISOString(), '2026-12-21T12:00:00.000Z');
    assert.equal(await auditCount(), 4);
    // is_closed: true closes it, without touching status (the status trigger does not run); false never reopens.
    assert.deepEqual(await call(CONN_A, CT_A, '2026-12-22T10:00:00Z', { is_closed: true }), { status: 'updated', changed: ['is_closed'] });
    assert.deepEqual(await call(CONN_A, CT_A, '2026-12-22T11:00:00Z', { is_closed: false }), { status: 'unchanged', changed: [] });
    const closed = await claim(CLAIM_A);
    assert.deepEqual([closed.is_closed, closed.status, closed.status_trigger_runs, closed.no_purge], [true, 'open', 0, true]);
    assert.deepEqual((await audit()).at(-1), { claim: CLAIM_A, tenant: TENANT_A, ct: CT_A, field: 'is_closed', old_value: 'false', new_value: 'true' });

    // stale, not_found and not_owned write nothing.
    const before = await auditCount();
    assert.deepEqual(await call(CONN_A, CT_STALE, '2026-12-22T12:00:00Z', { policyholder_name: 'X' }), { status: 'stale', changed: [] });
    assert.equal((await claim(CLAIM_A2)).policyholder_name, 'Stale Person');
    assert.deepEqual(await call(CONN_A, 999999, '2026-12-22T12:00:00Z', { policyholder_name: 'X' }), { status: 'not_found', changed: [] });
    assert.deepEqual(await call(CONN_A_OLD, CT_OLD, '2026-12-22T12:00:00Z', { policyholder_name: 'X' }), { status: 'not_found', changed: [] });
    assert.deepEqual(await call('c2070000-0000-4000-8000-0000000000ff', CT_A, '2026-12-22T12:00:00Z', { policyholder_name: 'X' }), { status: 'not_found', changed: [] });
    // B's connection cannot reach A's link (the ClaimTitan claim id is per connection).
    assert.deepEqual(await call(CONN_B, CT_A, '2026-12-22T12:00:00Z', { policyholder_name: 'X' }), { status: 'not_found', changed: [] });
    // A link of A's connection to B's claim: not A's claim.
    assert.deepEqual(await call(CONN_A, CT_FOREIGN, '2026-12-22T12:00:00Z', { policyholder_name: 'X' }), { status: 'not_owned', changed: [] });
    assert.equal((await claim(CLAIM_B)).policyholder_name, 'Bravo Person');
    assert.equal(await auditCount(), before);
    // A claim with no org_id carried by one of A's checks is A's (SQL 173's rule).
    assert.deepEqual(await call(CONN_A, CT_NOORG, '2026-12-22T12:00:00Z', { loss_type: 'Hail' }), { status: 'updated', changed: ['loss_type'] });
    assert.equal((await claim(CLAIM_A3)).loss_type, 'Hail');
    // B's own connection updates B's claim.
    assert.deepEqual(await call(CONN_B, CT_B, '2026-12-22T12:00:00Z', { state_code: 'PA' }), { status: 'updated', changed: ['state_code'] });

    // 22023: arguments, fields, values; nothing written.
    const count = await auditCount();
    refused(await call(null, CT_A, '2026-12-23T00:00:00Z', {}), 'claimtitan_invalid: arguments');
    refused(await call(CONN_A, 0, '2026-12-23T00:00:00Z', {}), 'claimtitan_invalid: arguments');
    refused(await call(CONN_A, CT_A, null, {}), 'claimtitan_invalid: arguments');
    refused(await call(CONN_A, CT_A, '2026-12-23T00:00:00Z'), 'claimtitan_invalid: fields');
    refused(await call(CONN_A, CT_A, '2026-12-23T00:00:00Z', ['policyholder_name']), 'claimtitan_invalid: fields');
    for (const [fields, field] of [
      [{ claim_number: 'Z-1' }, 'claim_number'], [{ claim_amount: '10' }, 'claim_amount'], [{ status: 'closed' }, 'status'],
      [{ email: 'a@b.example' }, 'email'], [{ policyholder_name: 5 }, 'policyholder_name'], [{ policyholder_name: 'x'.repeat(201) }, 'policyholder_name'],
      [{ loss_description: 'x'.repeat(4001) }, 'loss_description'], [{ state_code: 'nj' }, 'state_code'], [{ state_code: 'NJX' }, 'state_code'],
      [{ loss_date: '2026-02-30' }, 'loss_date'], [{ loss_date: '11/03/2026' }, 'loss_date'], [{ loss_date: '2026-13-01' }, 'loss_date'],
      [{ is_closed: 'true' }, 'is_closed'], [{ policyholder_name: 'Ok', state_code: 'bad' }, 'state_code'],
    ]) {
      refused(await call(CONN_A, CT_A, '2026-12-23T00:00:00Z', fields), `claimtitan_invalid: field ${field}`);
    }
    assert.equal((await call(CONN_A, CT_A, '2026-12-23T00:00:00Z', { policyholder_name: 'x'.repeat(200), loss_description: 'y'.repeat(4000) })).status, 'updated');
    assert.equal(await auditCount(), count + 2);
    assert.equal((await claim(CLAIM_A)).claim_number, 'A-0001');
    // checksops reads no audit row past RLS (no app identity); the job only writes through the function.
    assert.equal((await one(`SELECT count(*)::int AS n FROM ${TABLE}`)).rows[0].n, 0);
  } finally {
    await api.end();
  }

  // Members read their own company's audit rows through the policy, not another company's.
  // As the API reads for a signed-in member: checksops, SET LOCAL ROLE authenticated, request.app_user_id.
  const asMember = async (member) => {
    const c = await connectAs('checksops');
    try {
      await c.query('BEGIN');
      await c.query('SET LOCAL ROLE authenticated');
      await c.query("SELECT set_config('request.app_user_id', $1, true)", [member]);
      return (await c.query(`SELECT DISTINCT tenant_id::text AS t FROM ${TABLE} ORDER BY 1`)).rows.map((r) => r.t);
    } finally {
      await c.query('ROLLBACK');
      await c.end();
    }
  };
  assert.deepEqual(await asMember(MEMBER_A), [TENANT_A]);
  assert.deepEqual(await asMember(MEMBER_B), [TENANT_B]);
  // authenticated and anon cannot call the function or write the table.
  for (const role of ['authenticated', 'anon']) {
    for (const sql of [`SELECT public.aws_claimtitan_claim_refresh_apply('${CONN_A}', ${CT_A}, now(), '{}'::jsonb)`,
      `INSERT INTO ${TABLE} (tenant_id, claim_id, connection_id, ct_claim_id, field, ct_updated_at) VALUES ('${TENANT_A}', '${CLAIM_A}', '${CONN_A}', 1, 'loss_type', now())`]) {
      await admin.query('BEGIN');
      try {
        await admin.query(`SET LOCAL ROLE ${role}`);
        await assert.rejects(admin.query(sql), (e) => e.code === '42501', `${role}: ${sql}`);
      } finally {
        await admin.query('ROLLBACK');
      }
    }
  }

  // The file again is a no-op; the tool sees it in place and refuses a re-apply.
  const rows = async () => (await admin.query(`SELECT (SELECT count(*)::int FROM ${TABLE}) AS audit,
    (SELECT md5(string_agg(k::text, '|' ORDER BY k.id)) FROM public.claims k) AS claims`)).rows[0];
  const snapshot = await rows();
  const rerun = await runFile(connectAs);
  assert.equal(rerun.error, null);
  assert.ok(rerun.notices.includes('sql207_already_current'), JSON.stringify(rerun.notices));
  assert.deepEqual(await rows(), snapshot);
  const inspected = (await inspectReleaseProduction(KEY, { connect, pin, root: ROOT })).details;
  assert.equal(inspected.already_applied, true);
  assert.deepEqual(inspected.precondition_failures, []);
  assert.equal(inspected.live_definition_sha256, PIN.intended_replacement_sha256);
  const replay = await executeReleaseProductionApply(KEY, manifest(pin), { root: ROOT, pin, connect, consumedPath: consumedPath() });
  assert.equal(replay.ok, false);
  assert.equal(replay.code, CODES.UNRELATED_MUTATION);
}));

test('PostgreSQL 16: the SQL 207 file refuses (55000), changing nothing, with sql207_prerequisite_missing, sql207_unexpected_column_type, sql207_definer_cannot_write and sql207_unexpected_table', { timeout: 600000 }, async (t) => {
  const expect = async (connectAs, admin, pattern) => {
    const r = await runFile(connectAs);
    assert.equal(r.error?.code, '55000', r.error?.message);
    assert.match(r.error.message, pattern);
  };
  // A column the function writes is missing.
  await withPg(t, 'pg-sql207-refuse-column-', 64640, [...SQL207_SCHEMA, 'ALTER TABLE public.claims DROP COLUMN loss_type'], async ({ admin, connectAs }) => {
    await expect(connectAs, admin, /^sql207_prerequisite_missing: column public\.claims\.loss_type$/);
    assert.equal(await objectsPresent(admin), 0);
  });
  // loss_date stored as text, not date.
  await withPg(t, 'pg-sql207-refuse-type-', 64650, [...SQL207_SCHEMA, 'ALTER TABLE public.claims ALTER COLUMN loss_date TYPE text'], async ({ admin, connectAs }) => {
    await expect(connectAs, admin, /^sql207_unexpected_column_type: /);
    assert.equal(await objectsPresent(admin), 0);
  });
  // claims owned by another role: the definer could not write it past row security.
  await withPg(t, 'pg-sql207-refuse-definer-', 64660, SQL207_SCHEMA, async ({ admin, connectAs }) => {
    await admin.query('CREATE ROLE other_owner_sql207 NOLOGIN');
    await admin.query('ALTER TABLE public.claims OWNER TO other_owner_sql207');
    await expect(connectAs, admin, /^sql207_definer_cannot_write: /);
    assert.equal(await objectsPresent(admin), 0);
  });
  // A table of that name with other columns.
  await withPg(t, 'pg-sql207-refuse-table-', 64670, [...SQL207_SCHEMA, `CREATE TABLE ${TABLE} (id uuid PRIMARY KEY, note text)`], async ({ admin, connectAs }) => {
    await expect(connectAs, admin, /^sql207_unexpected_table: /);
    assert.equal((await admin.query('SELECT pg_catalog.to_regprocedure($1) IS NULL AS absent', [FN])).rows[0].absent, true);
  });
});
