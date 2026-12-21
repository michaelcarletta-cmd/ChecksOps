/**
 * SQL 205 (aws/workflows/sql/205_claimtitan_refresh_reads.sql) on PostgreSQL 16, through its production tool, the owner
 * the non-superuser checksops_admin login (production's admin login, which applies the file). Owner 2026-12-21: "Start
 * claim refresh", the design docs/CLAIMTITAN_CLAIM_REFRESH_DESIGN.md ("Accept R1-R6 and merge"), then "Add SQL 205
 * first". SQL 202's reviewed file is applied first (its tables are SQL 205's prerequisites); claims carries claim_number
 * and created_at, and claims and check_intake_items have row level security on, as production has them
 * (helpers/sql205-claimtitan-refresh-schema.mjs). The functions are called as checksops, the API login, with no app
 * identity, as the scheduled claimtitan-sync job runs.
 *
 *   - one apply through the production tool reaches the intended fingerprint from the absent pre-state; both functions
 *     are SECURITY DEFINER, owned by the login, EXECUTE for checksops (and the owner) only;
 *   - the reason for the file: as checksops with no app identity, a plain SELECT sees no connection, link or claim;
 *   - aws_claimtitan_refresh_connections: active connections only, never refreshed first, then the least recently
 *     refreshed; p_limit clamped to 1-50 (NULL 10); catch_up true when never refreshed, or when the company has an
 *     unlinked claim with a claim number created since 10 minutes before the last refresh (its own claim, or one with no
 *     org_id carried by one of its checks); false for an older claim, a linked one, a blank number, or another
 *     company's claim;
 *   - aws_claimtitan_refresh_candidates: every link of the connection; the company's claims whose normalized number is
 *     asked for (another company's claim with the same number is not); NULL for a disconnected or unknown connection;
 *     more than 500 numbers, or a NULL, empty or over-100-character entry, is 22023;
 *   - authenticated and anon cannot call either function; neither function writes;
 *   - the file run again is a no-op (sql205_already_current) and the tool refuses a re-apply;
 *   - the file refuses (55000), and changes nothing, with sql205_prerequisite_missing and sql205_definer_cannot_read.
 *
 * Run: node --test aws/tests/sql205-claimtitan-refresh-reads-pg.test.mjs (needs PostgreSQL 16; as root the PG helpers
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
import { CHECK_A, CLAIM_A, MEMBER_A, MEMBER_B, TENANT_A, TENANT_B, pgSkipReason, releaseFixture } from './helpers/release-sql-pg.mjs';
import { SQL205_CLAIM_COLUMNS, SQL205_SCHEMA } from './helpers/sql205-claimtitan-refresh-schema.mjs';
import { SQL90_WRITE_HELPERS } from './helpers/sql145-collection-leg-schema.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '../..');
const KEY = 'sql205';
const CONNECTIONS_FN = 'public.aws_claimtitan_refresh_connections(integer)';
const CANDIDATES_FN = 'public.aws_claimtitan_refresh_candidates(uuid, text[])';
/** The expected pre-state: both functions absent. */
const ABSENT = releaseStateHash(KEY, {});
const STAGING_REF = 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/0000000000';
const PIN = loadReleaseProductionPin(KEY, ROOT);
const TEXT = fs.readFileSync(path.join(ROOT, PIN.filename), 'utf8');

const CONN_A = 'c2050000-0000-4000-8000-0000000000a1';
const CONN_B = 'c2050000-0000-4000-8000-0000000000b1';
const CONN_A_OLD = 'c2050000-0000-4000-8000-0000000000a9'; // tenant A, disconnected
const LINK_A = 'c2050000-0000-4000-8000-0000000000a2';
const CLAIM_A2 = 'c2050000-0000-4000-8000-0000000000a4'; // tenant A's, CLM-123, not linked
const CLAIM_A3 = 'c2050000-0000-4000-8000-0000000000a6'; // no org_id, carried by a tenant A check, "clm 456"
const CHECK_A3 = 'c2050000-0000-4000-8000-0000000000a7';
const CLAIM_B_OLD = 'c2050000-0000-4000-8000-0000000000b4'; // tenant B's, created two hours ago, not linked
const CLAIM_B_SAME = 'c2050000-0000-4000-8000-0000000000b6'; // tenant B's, same number as CLAIM_A2
const CT_CLAIM_A = 920001;

/** Two companies: A never refreshed with one link, B refreshed an hour ago; claims with numbers in both. */
const SEED = `
UPDATE public.claims SET claim_number = 'A-0001' WHERE id = '${CLAIM_A}';
INSERT INTO public.claims (id, org_id, claim_number, created_at) VALUES
  ('${CLAIM_A2}', '${TENANT_A}', 'CLM-123', now() - interval '3 days'),
  ('${CLAIM_A3}', NULL, 'clm 456', now() - interval '3 days'),
  ('${CLAIM_B_OLD}', '${TENANT_B}', 'B-0009', now() - interval '2 hours'),
  ('${CLAIM_B_SAME}', '${TENANT_B}', 'clm123', now() - interval '3 days');
INSERT INTO public.check_intake_items (id, tenant_id, claim_id, status) VALUES ('${CHECK_A3}', '${TENANT_A}', '${CLAIM_A3}', 'received');
INSERT INTO public.claimtitan_connections (id, tenant_id, team_id, team_name, ct_user_id, ct_user_email, connected_by) VALUES
  ('${CONN_A}', '${TENANT_A}', 4031, 'Acme', 87, 'owner@acme.example', '${MEMBER_A}'),
  ('${CONN_B}', '${TENANT_B}', 4032, 'Bravo', 88, 'owner@bravo.example', '${MEMBER_B}');
UPDATE public.claimtitan_connections SET last_refresh_at = now() - interval '1 hour', refresh_cursor = now() - interval '1 hour'
  WHERE id = '${CONN_B}';
INSERT INTO public.claimtitan_connections (id, tenant_id, team_id, team_name, ct_user_id, ct_user_email, connected_by, status, disconnected_by, disconnected_at) VALUES
  ('${CONN_A_OLD}', '${TENANT_A}', 4039, 'Old', 89, 'old@acme.example', '${MEMBER_A}', 'disconnected', '${MEMBER_A}', now());
INSERT INTO public.claimtitan_claim_links (id, tenant_id, connection_id, ct_claim_id, claim_id, match_method) VALUES
  ('${LINK_A}', '${TENANT_A}', '${CONN_A}', ${CT_CLAIM_A}, '${CLAIM_A}', 'created');`;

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
    build_timestamp: '2026-12-21T20:00:00.000Z',
  };
}
const consumedPath = () => path.join(os.tmpdir(), `sql205-pg-consumed-${process.pid}-${Math.random().toString(16).slice(2)}.json`);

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

const functionsPresent = async (admin) => (await admin.query(`SELECT count(*)::int AS n FROM pg_catalog.pg_proc
  WHERE proname IN ('aws_claimtitan_refresh_connections', 'aws_claimtitan_refresh_candidates')`)).rows[0].n;

test('PostgreSQL 16: SQL 205 through its production tool: two read-only checksops-only functions; the job, which RLS keeps from reading claims and the ClaimTitan tables, lists the connections due with catch_up, and a connection\'s links and candidate claims by normalized number; re-run a no-op', { timeout: 600000 }, async (t) => withPg(t, 'pg-sql205-prod-', 64600, [...SQL205_SCHEMA, SEED], async ({ admin, connectAs }) => {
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
  for (const fn of [CONNECTIONS_FN, CANDIDATES_FN]) {
    const f = (await admin.query(`SELECT pg_catalog.pg_get_userbyid(p.proowner) AS owner, p.prosecdef AS definer, p.provolatile::text AS vol,
      ARRAY(SELECT CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE a.grantee::regrole::text END FROM pg_catalog.aclexplode(p.proacl) a ORDER BY 1)::text[] AS grantees,
      has_function_privilege('authenticated', p.oid, 'EXECUTE') AS authenticated, has_function_privilege('anon', p.oid, 'EXECUTE') AS anon
      FROM pg_catalog.pg_proc p WHERE p.oid = $1::regprocedure`, [fn])).rows[0];
    assert.deepEqual(f, { owner: 'checksops_admin', definer: true, vol: 's', grantees: ['checksops', 'checksops_admin'], authenticated: false, anon: false }, fn);
  }

  // The API login with no app identity, as the scheduled job runs; one transaction per call.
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
  const due = async (limit) => {
    const r = await one(`SELECT connection_id::text AS id, tenant_id::text AS tenant, team_id::text AS team, catch_up,
      last_refresh_at IS NULL AS never FROM public.aws_claimtitan_refresh_connections($1)`, [limit]);
    assert.equal(r.error, null, r.error?.message);
    return r.rows;
  };
  const candidates = async (connection, numbers) => {
    const r = await one('SELECT public.aws_claimtitan_refresh_candidates($1, $2) AS result', [connection, numbers]);
    return r.error ? { error: r.error } : r.rows[0].result;
  };
  const refused = (r, code, message) => {
    assert.ok(r?.error, `expected ${code} ${message}, got ${JSON.stringify(r)}`);
    assert.equal(r.error.code, code, r.error.message);
    assert.equal(r.error.message, message);
  };
  try {
    // Why the file exists: with no app identity, row level security hides every row from checksops.
    for (const table of ['claimtitan_connections', 'claimtitan_claim_links', 'claims', 'check_intake_items']) {
      const r = await one(`SELECT count(*)::int AS n FROM public.${table}`);
      assert.equal(r.error, null, `${table}: ${r.error?.message}`);
      assert.equal(r.rows[0].n, 0, table);
    }

    // Active connections only; never refreshed first. A: never refreshed (catch_up). B: refreshed an hour ago and its
    // only unlinked numbered claim is two hours old (no catch_up).
    assert.deepEqual(await due(10), [
      { id: CONN_A, tenant: TENANT_A, team: '4031', catch_up: true, never: true },
      { id: CONN_B, tenant: TENANT_B, team: '4032', catch_up: false, never: false },
    ]);
    assert.equal((await due(1)).length, 1);
    assert.equal((await due(0)).length, 1);
    assert.equal((await due(-5)).length, 1);
    assert.equal((await due(null)).length, 2);
    assert.equal((await due(1000)).length, 2);

    // A refreshes now: A's unlinked numbered claims are days old, so no catch_up; A is now the most recent.
    const refreshA = async () => admin.query(`UPDATE public.claimtitan_connections SET last_refresh_at = now(), refresh_cursor = now() WHERE id = '${CONN_A}'`);
    await refreshA();
    assert.deepEqual((await due(10)).map((r) => [r.id, r.catch_up]), [[CONN_B, false], [CONN_A, false]]);
    // A claim of A's created since (within the 10 minute margin) with a number: catch_up.
    await admin.query(`UPDATE public.claims SET created_at = now() - interval '5 minutes' WHERE id = '${CLAIM_A2}'`);
    assert.deepEqual((await due(10)).map((r) => [r.id, r.catch_up]), [[CONN_B, false], [CONN_A, true]]);
    // Older than the margin: no catch_up.
    await admin.query(`UPDATE public.claims SET created_at = now() - interval '11 minutes' WHERE id = '${CLAIM_A2}'`);
    assert.equal((await due(10)).find((r) => r.id === CONN_A).catch_up, false);
    // A new claim with only spaces and dashes for a number does not count; with a number it does.
    await admin.query(`UPDATE public.claims SET created_at = now(), claim_number = ' - ' WHERE id = '${CLAIM_A2}'`);
    assert.equal((await due(10)).find((r) => r.id === CONN_A).catch_up, false);
    await admin.query(`UPDATE public.claims SET claim_number = NULL WHERE id = '${CLAIM_A2}'`);
    assert.equal((await due(10)).find((r) => r.id === CONN_A).catch_up, false);
    await admin.query(`UPDATE public.claims SET claim_number = 'CLM-123' WHERE id = '${CLAIM_A2}'`);
    assert.equal((await due(10)).find((r) => r.id === CONN_A).catch_up, true);
    await admin.query(`UPDATE public.claims SET created_at = now() - interval '3 days' WHERE id = '${CLAIM_A2}'`);
    // A new claim already linked in this connection does not count.
    await admin.query(`UPDATE public.claims SET created_at = now() WHERE id = '${CLAIM_A}'`);
    assert.equal((await due(10)).find((r) => r.id === CONN_A).catch_up, false);
    // A new claim with no org_id carried by one of A's checks counts for A (SQL 173's rule), not for B.
    await admin.query(`UPDATE public.claims SET created_at = now() WHERE id = '${CLAIM_A3}'`);
    assert.deepEqual((await due(10)).map((r) => [r.id, r.catch_up]), [[CONN_B, false], [CONN_A, true]]);
    await admin.query(`UPDATE public.claims SET created_at = now() - interval '3 days' WHERE id = '${CLAIM_A3}'`);
    // Another company's new claim does not make A due; it makes B due.
    await admin.query(`UPDATE public.claims SET created_at = now() WHERE id = '${CLAIM_B_OLD}'`);
    assert.deepEqual((await due(10)).map((r) => [r.id, r.catch_up]), [[CONN_B, true], [CONN_A, false]]);
    // A connection that is not active is never listed.
    await admin.query(`UPDATE public.claimtitan_connections SET status = 'needs_reconnect' WHERE id = '${CONN_B}'`);
    assert.deepEqual((await due(10)).map((r) => r.id), [CONN_A]);
    await admin.query(`UPDATE public.claimtitan_connections SET status = 'active' WHERE id = '${CONN_B}'`);

    // Candidates: A's links, and A's claims whose normalized number was asked for (B's 'clm123' is not A's).
    const a = await candidates(CONN_A, ['clm123', 'clm456', 'a0001', 'nomatch']);
    assert.deepEqual(a.links, [{ ct_claim_id: CT_CLAIM_A, claim_id: CLAIM_A, match_method: 'created', stale: false }]);
    assert.deepEqual([...a.candidates].sort((x, y) => x.normalized.localeCompare(y.normalized)), [
      { id: CLAIM_A, claim_number: 'A-0001', normalized: 'a0001' },
      { id: CLAIM_A2, claim_number: 'CLM-123', normalized: 'clm123' },
      { id: CLAIM_A3, claim_number: 'clm 456', normalized: 'clm456' },
    ]);
    // B: no links; only B's own claim with that number.
    assert.deepEqual(await candidates(CONN_B, ['clm123']), { links: [], candidates: [{ id: CLAIM_B_SAME, claim_number: 'clm123', normalized: 'clm123' }] });
    // No numbers: the links only.
    assert.deepEqual((await candidates(CONN_A, null)).candidates, []);
    assert.deepEqual((await candidates(CONN_A, [])).candidates, []);
    // A disconnected or unknown connection answers NULL.
    assert.equal(await candidates(CONN_A_OLD, ['clm123']), null);
    assert.equal(await candidates('c2050000-0000-4000-8000-0000000000ff', ['clm123']), null);
    // Bounds: at most 500 entries, each 1-100 characters, none NULL.
    assert.equal((await candidates(CONN_A, Array.from({ length: 500 }, (_, i) => `n${i}`))).candidates.length, 0);
    refused(await candidates(CONN_A, Array.from({ length: 501 }, (_, i) => `n${i}`)), '22023', 'claimtitan_invalid: numbers');
    refused(await candidates(CONN_A, ['']), '22023', 'claimtitan_invalid: numbers');
    refused(await candidates(CONN_A, ['clm123', null]), '22023', 'claimtitan_invalid: numbers');
    refused(await candidates(CONN_A, ['x'.repeat(101)]), '22023', 'claimtitan_invalid: numbers');
    assert.equal((await candidates(CONN_A, ['x'.repeat(100)])).candidates.length, 0);
  } finally {
    await api.end();
  }

  // authenticated (the signed-in app role) and anon cannot call either function.
  for (const role of ['authenticated', 'anon']) {
    for (const sql of ['SELECT * FROM public.aws_claimtitan_refresh_connections(10)', `SELECT public.aws_claimtitan_refresh_candidates('${CONN_A}', ARRAY['clm123'])`]) {
      await admin.query('BEGIN');
      try {
        await admin.query(`SET LOCAL ROLE ${role}`);
        await assert.rejects(admin.query(sql), (e) => e.code === '42501', `${role}: ${sql}`);
      } finally {
        await admin.query('ROLLBACK');
      }
    }
  }

  // Read only: the functions are STABLE; a write inside one would fail. Nothing they returned changed any row.
  const snapshot = async () => (await admin.query(`SELECT
    (SELECT count(*)::int FROM public.claimtitan_claim_links) AS links,
    (SELECT string_agg(id::text || coalesce(last_refresh_at::text, '-'), ',' ORDER BY id) FROM public.claimtitan_connections) AS conns`)).rows[0];
  const before = await snapshot();

  // The file again is a no-op; the tool sees it in place and refuses a re-apply.
  const rerun = await runFile(connectAs);
  assert.equal(rerun.error, null);
  assert.ok(rerun.notices.includes('sql205_already_current'), JSON.stringify(rerun.notices));
  assert.deepEqual(await snapshot(), before);
  const inspected = (await inspectReleaseProduction(KEY, { connect, pin, root: ROOT })).details;
  assert.equal(inspected.already_applied, true);
  assert.deepEqual(inspected.precondition_failures, []);
  assert.equal(inspected.live_definition_sha256, PIN.intended_replacement_sha256);
  const replay = await executeReleaseProductionApply(KEY, manifest(pin), { root: ROOT, pin, connect, consumedPath: consumedPath() });
  assert.equal(replay.ok, false);
  assert.equal(replay.code, CODES.UNRELATED_MUTATION);
}));

test('PostgreSQL 16: the SQL 205 file refuses (55000), changing nothing, with sql205_prerequisite_missing and sql205_definer_cannot_read', { timeout: 600000 }, async (t) => {
  // SQL 202 not applied: its tables are missing.
  await withPg(t, 'pg-sql205-refuse-prereq-', 64610, [SQL90_WRITE_HELPERS, SQL205_CLAIM_COLUMNS], async ({ admin, connectAs }) => {
    const r = await runFile(connectAs);
    assert.equal(r.error?.code, '55000');
    assert.equal(r.error.message, 'sql205_prerequisite_missing: public.claimtitan_claim_links, public.claimtitan_connections');
    assert.equal(await functionsPresent(admin), 0);
  });
  // claims without claim_number: a missing column.
  await withPg(t, 'pg-sql205-refuse-column-', 64620, [...SQL205_SCHEMA, 'ALTER TABLE public.claims DROP COLUMN created_at'], async ({ admin, connectAs }) => {
    const r = await runFile(connectAs);
    assert.equal(r.error?.code, '55000');
    assert.equal(r.error.message, 'sql205_prerequisite_missing: column public.claims.created_at');
    assert.equal(await functionsPresent(admin), 0);
  });
  // claims owned by another role: the definer could not read it past row security.
  await withPg(t, 'pg-sql205-refuse-definer-', 64630, SQL205_SCHEMA, async ({ admin, connectAs }) => {
    await admin.query('CREATE ROLE other_owner_sql205 NOLOGIN');
    await admin.query('ALTER TABLE public.claims OWNER TO other_owner_sql205');
    const r = await runFile(connectAs);
    assert.equal(r.error?.code, '55000');
    assert.match(r.error.message, /^sql205_definer_cannot_read: /);
    assert.equal(await functionsPresent(admin), 0);
  });
});
