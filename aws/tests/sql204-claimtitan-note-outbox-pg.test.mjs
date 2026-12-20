/**
 * SQL 204 (aws/workflows/sql/204_claimtitan_note_outbox.sql) on PostgreSQL 16, through its production tool, the owner the
 * non-superuser checksops_admin login (production's admin login, which applies the file). Owner 2026-12-20: "Start phase
 * B", the design docs/CLAIMTITAN_PHASE_B_NOTES_DESIGN.md ("accept B1–B6 as recommended and merge PR 2646"), then "Start
 * the migration PR". SQL 202's reviewed file is applied first (its tables are SQL 204's prerequisites); check_intake_items
 * carries the columns the file reads and check_stage as an enum, as production does
 * (helpers/sql204-claimtitan-notes-schema.mjs). The functions are called as checksops, the API login, with
 * request.app_user_id set as the API sets it; the SELECT policy runs on the real AWS RLS helpers; the applying login has
 * default privileges that grant new tables to checksops and authenticated.
 *
 *   - one apply through the production tool reaches the intended fingerprint from the absent pre-state; the table has RLS
 *     on, one SELECT policy, no trigger and exactly SELECT for checksops and authenticated; the trigger is on
 *     check_intake_items; the three API functions are SECURITY DEFINER with EXECUTE for checksops (and the owner), the
 *     trigger function for the owner only;
 *   - notes off (SQL 202's default): a milestone queues nothing;
 *   - the switch: a member turns notes on (and off); refused for a non-member, a p_user_id other than the signed-in user,
 *     no signed-in user (42501) and enabled NULL (22023); another company's or a disconnected connection answers false;
 *   - the trigger (decision B1): approved_for_deposit, deposited (status and check_stage in one transaction: one row),
 *     funds_released, signatures_requested, loss_draft, received (a new check on the linked claim, a check moved onto it);
 *     the same milestone twice in one transaction is one row; review, another company's check, an unlinked claim, a stale
 *     link and a needs_reconnect connection queue nothing; a failing insert is a WARNING and the change goes on;
 *   - the sender: claim returns the note's check fields and team, status sending, attempt 1; at most 20 per connection;
 *     finish: sent; 500 back to pending in a minute; 429 back to pending after Retry-After, the attempt not counted; 401
 *     switched_off; 403 failed; 404 stale_link; the fourth failure failed; a row not sending answers null;
 *   - switch off closes pending notes (switched_off); claim closes pending notes of a stale link (stale_link);
 *   - the SELECT policy: a member reads the company's notes only, no signed-in user reads none; the API role cannot
 *     INSERT, UPDATE or DELETE directly; deleting a check removes its notes (ON DELETE CASCADE);
 *   - the file run again is a no-op (the rows kept, sql204_already_current) and the tool refuses a re-apply;
 *   - the file refuses (55000), and changes nothing, with sql204_unexpected_table, sql204_prerequisite_missing and
 *     sql204_definer_cannot_read.
 *
 * Run: node --test aws/tests/sql204-claimtitan-note-outbox-pg.test.mjs (needs PostgreSQL 16; as root the PG helpers run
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
import { CHECK_A, CLAIM_A, MEMBER_A, MEMBER_B, TENANT_A, TENANT_B, pgSkipReason, releaseFixture } from './helpers/release-sql-pg.mjs';
import { SQL204_CHECK_COLUMNS, SQL204_SCHEMA } from './helpers/sql204-claimtitan-notes-schema.mjs';
import { SQL90_WRITE_HELPERS } from './helpers/sql145-collection-leg-schema.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '../..');
const KEY = 'sql204';
const OUTBOX = 'public.claimtitan_note_outbox';
const API_FUNCTIONS = [
  'public.aws_claimtitan_connection_set_notes(uuid, uuid, boolean, uuid)',
  'public.aws_claimtitan_notes_claim(integer)',
  'public.aws_claimtitan_note_finish(uuid, boolean, integer, text, bigint, integer)',
];
const TRIGGER_FN = 'public.aws_claimtitan_on_check_change()';
/** The expected pre-state: the table, its policy, the trigger and the four functions absent. */
const ABSENT = releaseStateHash(KEY, {});
const STAGING_REF = 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/0000000000';
const PIN = loadReleaseProductionPin(KEY, ROOT);
const TEXT = fs.readFileSync(path.join(ROOT, PIN.filename), 'utf8');

const CONN_A = 'c2040000-0000-4000-8000-0000000000a1';
const CONN_B = 'c2040000-0000-4000-8000-0000000000b1';
const CONN_A_OLD = 'c2040000-0000-4000-8000-0000000000a9'; // tenant A, disconnected
const LINK_A = 'c2040000-0000-4000-8000-0000000000a2';
const LINK_B = 'c2040000-0000-4000-8000-0000000000b2';
const CLAIM_A2 = 'c2040000-0000-4000-8000-0000000000a4'; // tenant A's, not linked
const CLAIM_B = 'c2040000-0000-4000-8000-0000000000b4'; // tenant B's, linked by tenant B
const CHECK_A2 = 'c2040000-0000-4000-8000-0000000000a5'; // tenant A, on CLAIM_A2 (unlinked)
const CHECK_B = 'c2040000-0000-4000-8000-0000000000b5'; // tenant B, on CLAIM_B
const CT_CLAIM_A = 910001;
const CT_CLAIM_B = 910002;
/** No request.app_user_id at all (as a call with no sign-in). */
const NONE = Symbol('no sign-in');

/** SQL 204's schema, the check's note fields, and two companies each with a connection and a link. */
const SEED = `
INSERT INTO public.claims (id, org_id) VALUES ('${CLAIM_A2}', '${TENANT_A}'), ('${CLAIM_B}', '${TENANT_B}');
UPDATE public.check_intake_items SET status = 'received', carrier_name = 'State Farm', check_number = '000123', amount = 1234.56,
  issue_date = '2026-12-01' WHERE id = '${CHECK_A}';
INSERT INTO public.check_intake_items (id, tenant_id, claim_id, status) VALUES
  ('${CHECK_A2}', '${TENANT_A}', '${CLAIM_A2}', 'received'), ('${CHECK_B}', '${TENANT_B}', '${CLAIM_B}', 'received');
INSERT INTO public.claimtitan_connections (id, tenant_id, team_id, team_name, ct_user_id, ct_user_email, connected_by) VALUES
  ('${CONN_A}', '${TENANT_A}', 4021, 'Acme', 77, 'owner@acme.example', '${MEMBER_A}'),
  ('${CONN_B}', '${TENANT_B}', 4022, 'Bravo', 78, 'owner@bravo.example', '${MEMBER_B}');
INSERT INTO public.claimtitan_connections (id, tenant_id, team_id, team_name, ct_user_id, ct_user_email, connected_by, status, disconnected_by, disconnected_at) VALUES
  ('${CONN_A_OLD}', '${TENANT_A}', 4029, 'Old', 79, 'old@acme.example', '${MEMBER_A}', 'disconnected', '${MEMBER_A}', now());
INSERT INTO public.claimtitan_claim_links (id, tenant_id, connection_id, ct_claim_id, claim_id, match_method) VALUES
  ('${LINK_A}', '${TENANT_A}', '${CONN_A}', ${CT_CLAIM_A}, '${CLAIM_A}', 'created'),
  ('${LINK_B}', '${TENANT_B}', '${CONN_B}', ${CT_CLAIM_B}, '${CLAIM_B}', 'created');`;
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
    build_timestamp: '2026-12-20T20:00:00.000Z',
  };
}
const consumedPath = () => path.join(os.tmpdir(), `sql204-pg-consumed-${process.pid}-${Math.random().toString(16).slice(2)}.json`);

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

/** Every note as the owner sees it, oldest first. */
const notes = async (admin) => (await admin.query(`SELECT id::text, tenant_id::text AS tenant, connection_id::text AS connection, link_id::text AS link,
  ct_claim_id::text AS ct_claim, check_id::text AS check_id, milestone, status, attempts, last_status_code AS code, last_error AS error,
  ct_note_id::text AS ct_note, dedupe_key FROM ${OUTBOX} ORDER BY created_at, milestone`)).rows;
const summary = async (admin) => (await notes(admin)).map((n) => `${n.check_id === CHECK_A ? 'A' : n.check_id}:${n.milestone}:${n.status}`);

test('PostgreSQL 16: SQL 204 through its production tool: the table, trigger and functions as intended; a member switches notes on; check milestones on a linked claim queue one note each, never failing the change; the sender claims and finishes them; the policy limits reads to the company; re-run a no-op', { timeout: 600000 }, async (t) => withPg(t, 'pg-sql204-prod-', 62500, [...SQL204_SCHEMA, SEED, DEFAULT_PRIVILEGES], async ({ admin, connectAs }) => {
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
  // The table: owned by the login, RLS on (not forced), one policy, no trigger, SELECT only for checksops and authenticated.
  const row = (await admin.query(`SELECT pg_catalog.pg_get_userbyid(c.relowner) AS owner, c.relrowsecurity AS rls, c.relforcerowsecurity AS forced,
    ARRAY(SELECT p.polname::text FROM pg_catalog.pg_policy p WHERE p.polrelid = c.oid ORDER BY 1)::text[] AS policies,
    (SELECT count(*)::int FROM pg_catalog.pg_trigger g WHERE g.tgrelid = c.oid AND NOT g.tgisinternal) AS triggers,
    ARRAY(SELECT a.grantee::regrole::text || ' ' || a.privilege_type FROM pg_catalog.aclexplode(c.relacl) a WHERE a.grantee <> c.relowner ORDER BY 1)::text[] AS grants
    FROM pg_catalog.pg_class c WHERE c.oid = '${OUTBOX}'::regclass`)).rows[0];
  assert.deepEqual(row, { owner: 'checksops_admin', rls: true, forced: false, policies: ['aws_select_claimtitan_note_outbox'], triggers: 0, grants: ['authenticated SELECT', 'checksops SELECT'] });
  // The trigger on check_intake_items, enabled.
  assert.deepEqual((await admin.query(`SELECT tgname::text AS name, tgenabled::text AS enabled, tgfoid::regprocedure::text AS fn FROM pg_catalog.pg_trigger
    WHERE tgrelid = 'public.check_intake_items'::regclass AND tgname = 'aws_claimtitan_note_check_change'`)).rows,
  [{ name: 'aws_claimtitan_note_check_change', enabled: 'O', fn: 'aws_claimtitan_on_check_change()' }]);
  for (const fn of [...API_FUNCTIONS, TRIGGER_FN]) {
    const f = (await admin.query(`SELECT pg_catalog.pg_get_userbyid(p.proowner) AS owner, p.prosecdef AS definer,
      ARRAY(SELECT CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE a.grantee::regrole::text END FROM pg_catalog.aclexplode(p.proacl) a ORDER BY 1)::text[] AS grantees,
      has_function_privilege('authenticated', p.oid, 'EXECUTE') AS authenticated, has_function_privilege('anon', p.oid, 'EXECUTE') AS anon
      FROM pg_catalog.pg_proc p WHERE p.oid = $1::regprocedure`, [fn])).rows[0];
    const grantees = fn === TRIGGER_FN ? ['checksops_admin'] : ['checksops', 'checksops_admin'];
    assert.deepEqual(f, { owner: 'checksops_admin', definer: true, grantees, authenticated: false, anon: false }, fn);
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
  const setNotes = (connection, enabled, over = {}, signedIn) => {
    const e = { tenant: TENANT_A, user: MEMBER_A, ...over };
    return call(signedIn === undefined ? e.user : signedIn, 'SELECT public.aws_claimtitan_connection_set_notes($1, $2, $3, $4) AS result', [e.tenant, connection, enabled, e.user]);
  };
  const claim = async (limit = 50) => {
    const r = await as(NONE, 'SELECT * FROM public.aws_claimtitan_notes_claim($1)', [limit]);
    assert.equal(r.error, null, r.error?.message);
    return r.rows;
  };
  const finish = (id, sent, code, error = null, ctNote = null, retryAfter = null) => call(NONE,
    'SELECT public.aws_claimtitan_note_finish($1, $2, $3, $4, $5, $6) AS result', [id, sent, code, error, ctNote, retryAfter]);
  const refused = (r, code, message) => {
    assert.ok(r?.error, `expected ${code} ${message}, got ${JSON.stringify(r)}`);
    assert.equal(r.error.code, code, r.error.message);
    assert.equal(r.error.message, message);
  };
  /** A change to check_intake_items as the owner (the API's writers are out of scope here), in one transaction. */
  const change = async (...statements) => {
    const owner = await connectAs('checksops_admin');
    const warnings = [];
    owner.on('notice', (n) => warnings.push(n.message));
    try {
      await owner.query('BEGIN');
      for (const sql of statements) await owner.query(sql);
      await owner.query('COMMIT');
    } finally {
      await owner.end();
    }
    return warnings;
  };
  const setStatus = (check, status) => `UPDATE public.check_intake_items SET status = '${status}' WHERE id = '${check}'`;
  const setStage = (check, stage) => `UPDATE public.check_intake_items SET check_stage = '${stage}' WHERE id = '${check}'`;
  try {
    // Notes off (SQL 202's default): a milestone queues nothing.
    await change(setStatus(CHECK_A, 'approved_for_deposit'));
    assert.deepEqual(await notes(admin), []);

    // The switch: a member only, for the signed-in user; enabled required; another company's or a disconnected connection is false.
    refused(await setNotes(CONN_A, true, { user: MEMBER_B }), '42501', 'claimtitan_forbidden');
    refused(await setNotes(CONN_A, true, {}, MEMBER_B), '42501', 'claimtitan_forbidden');
    refused(await setNotes(CONN_A, true, {}, NONE), '42501', 'claimtitan_forbidden');
    refused(await setNotes(CONN_A, null), '22023', 'claimtitan_invalid: enabled');
    assert.equal(await setNotes(CONN_B, true), false);
    assert.equal(await setNotes(CONN_A_OLD, true), false);
    assert.deepEqual((await admin.query('SELECT id::text, notes_enabled FROM public.claimtitan_connections ORDER BY id')).rows.map((r) => r.notes_enabled), [false, false, false]);
    assert.equal(await setNotes(CONN_A, true), true);
    assert.equal(await setNotes(CONN_B, true, { tenant: TENANT_B, user: MEMBER_B }), true);

    // The trigger: each milestone once; status and check_stage deposited in one transaction is one row; the same
    // milestone twice in one transaction is one row; a status that is not a milestone queues nothing.
    await change(setStatus(CHECK_A, 'review'));
    assert.deepEqual(await notes(admin), []);
    await change(setStatus(CHECK_A, 'approved_for_deposit'));
    await change(setStatus(CHECK_A, 'endorsements_in_progress'), setStatus(CHECK_A, 'approved_for_deposit'), setStatus(CHECK_A, 'review'), setStatus(CHECK_A, 'approved_for_deposit'));
    await change(setStatus(CHECK_A, 'deposited'), setStage(CHECK_A, 'deposited'));
    await change(setStage(CHECK_A, 'funds_released'));
    await change(setStatus(CHECK_A, 'loss_draft_required'));
    assert.deepEqual(await summary(admin), ['A:approved_for_deposit:pending', 'A:approved_for_deposit:pending', 'A:signatures_requested:pending',
      'A:deposited:pending', 'A:funds_released:pending', 'A:loss_draft:pending']);
    const first = (await notes(admin))[0];
    assert.deepEqual([first.tenant, first.connection, first.link, first.ct_claim, first.attempts], [TENANT_A, CONN_A, LINK_A, String(CT_CLAIM_A), 0]);
    assert.match(first.dedupe_key, new RegExp(`^${LINK_A}:${CHECK_A}:approved_for_deposit:\\d+$`));
    // received: a new check created on the linked claim, and a check moved onto it.
    const NEW_CHECK = 'c2040000-0000-4000-8000-0000000000a6';
    await change(`INSERT INTO public.check_intake_items (id, tenant_id, claim_id, status) VALUES ('${NEW_CHECK}', '${TENANT_A}', '${CLAIM_A}', 'received')`);
    await change(`UPDATE public.check_intake_items SET claim_id = '${CLAIM_A}' WHERE id = '${CHECK_A2}'`);
    const received = (await notes(admin)).filter((n) => n.milestone === 'received').map((n) => n.check_id);
    assert.deepEqual(received, [NEW_CHECK, CHECK_A2]);
    // Nothing for: another company's check on this claim, an unlinked claim, tenant B's own check while its link is stale,
    // a connection that needs reconnecting.
    const before = (await notes(admin)).length;
    await change(`INSERT INTO public.check_intake_items (id, tenant_id, claim_id, status) VALUES ('c2040000-0000-4000-8000-0000000000b6', '${TENANT_B}', '${CLAIM_A}', 'received')`);
    await change(`INSERT INTO public.check_intake_items (id, tenant_id, claim_id, status) VALUES ('c2040000-0000-4000-8000-0000000000a7', '${TENANT_A}', '${CLAIM_A2}', 'received')`);
    await admin.query(`UPDATE public.claimtitan_claim_links SET stale = true WHERE id = '${LINK_B}'`);
    await change(setStatus(CHECK_B, 'approved_for_deposit'));
    await admin.query(`UPDATE public.claimtitan_claim_links SET stale = false WHERE id = '${LINK_B}'`);
    await admin.query(`UPDATE public.claimtitan_connections SET status = 'needs_reconnect' WHERE id = '${CONN_B}'`);
    await change(setStatus(CHECK_B, 'voided'));
    await admin.query(`UPDATE public.claimtitan_connections SET status = 'active' WHERE id = '${CONN_B}'`);
    assert.equal((await notes(admin)).length, before);
    // A failing insert never fails the change: a WARNING, the update kept, nothing queued.
    await admin.query(`ALTER TABLE ${OUTBOX} ADD CONSTRAINT test_no_voided CHECK (milestone <> 'voided') NOT VALID`);
    const warned = await change(setStatus(CHECK_A, 'voided'));
    await admin.query(`ALTER TABLE ${OUTBOX} DROP CONSTRAINT test_no_voided`);
    assert.ok(warned.some((w) => w.startsWith(`sql204_claimtitan_note_failed: check_intake_items ${CHECK_A} (23514)`)), JSON.stringify(warned));
    assert.equal((await admin.query(`SELECT status FROM public.check_intake_items WHERE id = '${CHECK_A}'`)).rows[0].status, 'voided');
    assert.equal((await notes(admin)).length, before);

    // The sender claims due notes with the check fields a note needs and the connection's team.
    await change(setStatus(CHECK_B, 'approved_for_deposit'));
    const claimed = await claim(3);
    assert.equal(claimed.length, 3);
    const c0 = claimed[0];
    assert.deepEqual([c0.tenant_id, c0.connection_id, String(c0.team_id), String(c0.ct_claim_id), c0.check_id, c0.milestone, c0.attempt, c0.carrier_name, c0.check_number, String(c0.amount), c0.issue_date instanceof Date],
      [TENANT_A, CONN_A, '4021', String(CT_CLAIM_A), CHECK_A, 'approved_for_deposit', 1, 'State Farm', '000123', '1234.56', true]);
    const byId = async (id) => (await notes(admin)).find((n) => n.id === id);
    for (const c of claimed) assert.deepEqual([(await byId(c.note_id)).status, (await byId(c.note_id)).attempts], ['sending', 1]);
    // Finish: sent (ClaimTitan's note id kept); 500 back to pending in a minute; 429 after Retry-After, not counted.
    assert.equal(await finish(claimed[0].note_id, true, 201, null, 555), 'sent');
    assert.deepEqual([(await byId(claimed[0].note_id)).status, (await byId(claimed[0].note_id)).ct_note, (await byId(claimed[0].note_id)).error], ['sent', '555', null]);
    assert.equal(await finish(claimed[0].note_id, true, 201), null, 'a note not sending answers null');
    assert.equal(await finish(claimed[1].note_id, false, 500, 'server_error'), 'pending');
    const retry = (await admin.query(`SELECT (next_attempt_at - now()) BETWEEN interval '50 seconds' AND interval '70 seconds' AS ok, attempts FROM ${OUTBOX} WHERE id = $1`, [claimed[1].note_id])).rows[0];
    assert.deepEqual(retry, { ok: true, attempts: 1 });
    assert.equal(await finish(claimed[2].note_id, false, 429, 'rate_limited', null, 120), 'pending');
    const limited = (await admin.query(`SELECT (next_attempt_at - now()) BETWEEN interval '110 seconds' AND interval '130 seconds' AS ok, attempts FROM ${OUTBOX} WHERE id = $1`, [claimed[2].note_id])).rows[0];
    assert.deepEqual(limited, { ok: true, attempts: 0 });
    // 401 switched_off, 403 failed, 404 stale_link.
    const more = await claim(3);
    assert.equal(more.length, 3);
    assert.deepEqual([await finish(more[0].note_id, false, 401, 'unauthorized'), await finish(more[1].note_id, false, 403, 'forbidden'), await finish(more[2].note_id, false, 404, 'not_found')],
      ['switched_off', 'failed', 'stale_link']);
    // The fourth failure is final.
    await admin.query(`UPDATE ${OUTBOX} SET next_attempt_at = now() WHERE id = $1`, [claimed[1].note_id]);
    let outcome = null;
    for (let i = 0; i < 3; i += 1) {
      await admin.query(`UPDATE ${OUTBOX} SET next_attempt_at = now() WHERE id = $1`, [claimed[1].note_id]);
      const again = (await claim(100)).find((c) => c.note_id === claimed[1].note_id);
      assert.ok(again, `attempt ${i + 2}`);
      assert.equal(again.attempt, i + 2);
      outcome = await finish(claimed[1].note_id, false, 502, 'bad_gateway');
      // Release whatever else this claim took.
      await admin.query(`UPDATE ${OUTBOX} SET status = 'pending', attempts = attempts - 1, next_attempt_at = now() + interval '1 hour' WHERE status = 'sending'`);
    }
    assert.equal(outcome, 'failed');
    assert.equal((await byId(claimed[1].note_id)).attempts, 4);

    // At most 20 per connection in one claim.
    await admin.query(`INSERT INTO ${OUTBOX} (tenant_id, connection_id, link_id, ct_claim_id, check_id, milestone, dedupe_key)
      SELECT '${TENANT_A}', '${CONN_A}', '${LINK_A}', ${CT_CLAIM_A}, '${CHECK_A}', 'deposited', 'bulk:' || g FROM generate_series(1, 25) g`);
    await admin.query(`UPDATE ${OUTBOX} SET next_attempt_at = now() WHERE status = 'pending'`);
    const bulk = await claim(100);
    assert.equal(bulk.filter((c) => c.connection_id === CONN_A).length, 20);
    await admin.query(`UPDATE ${OUTBOX} SET status = 'pending', attempts = attempts - 1 WHERE status = 'sending'`);

    // Switch off closes the connection's pending notes; claim closes pending notes of a stale link.
    assert.equal(await setNotes(CONN_A, false), true);
    assert.equal((await admin.query(`SELECT count(*)::int AS n FROM ${OUTBOX} WHERE connection_id = '${CONN_A}' AND status = 'pending'`)).rows[0].n, 0);
    assert.ok((await admin.query(`SELECT count(*)::int AS n FROM ${OUTBOX} WHERE connection_id = '${CONN_A}' AND status = 'switched_off'`)).rows[0].n >= 25);
    assert.equal((await admin.query(`SELECT count(*)::int AS n FROM ${OUTBOX} WHERE connection_id = '${CONN_B}' AND status = 'pending'`)).rows[0].n > 0, true);
    await admin.query(`UPDATE public.claimtitan_claim_links SET stale = true WHERE id = '${LINK_B}'`);
    await claim(100);
    assert.equal((await admin.query(`SELECT count(*)::int AS n FROM ${OUTBOX} WHERE connection_id = '${CONN_B}' AND status = 'pending'`)).rows[0].n, 0);
    assert.ok((await admin.query(`SELECT count(*)::int AS n FROM ${OUTBOX} WHERE connection_id = '${CONN_B}' AND status = 'stale_link'`)).rows[0].n > 0);

    // The SELECT policy: a member reads the company's notes only; no signed-in user reads none.
    const visible = async (user) => [...new Set((await as(user, `SELECT tenant_id::text AS t FROM ${OUTBOX}`)).rows.map((r) => r.t))];
    assert.deepEqual(await visible(MEMBER_A), [TENANT_A]);
    assert.deepEqual(await visible(MEMBER_B), [TENANT_B]);
    assert.deepEqual(await visible(NONE), []);
    // The API role never writes the table itself, and cannot run the trigger function.
    for (const sql of [`INSERT INTO ${OUTBOX} (tenant_id, connection_id, link_id, ct_claim_id, check_id, milestone, dedupe_key) VALUES ('${TENANT_A}', '${CONN_A}', '${LINK_A}', 1, '${CHECK_A}', 'received', 'x')`,
      `UPDATE ${OUTBOX} SET status = 'sent'`, `DELETE FROM ${OUTBOX}`, 'SELECT public.aws_claimtitan_on_check_change()']) {
      const r = await as(MEMBER_A, sql);
      assert.equal(r.error?.code, '42501', sql);
    }
    // Deleting a check removes its notes.
    await admin.query(`DELETE FROM public.check_intake_items WHERE id = '${NEW_CHECK}'`);
    assert.equal((await admin.query(`SELECT count(*)::int AS n FROM ${OUTBOX} WHERE check_id = '${NEW_CHECK}'`)).rows[0].n, 0);
  } finally {
    await api.end();
  }

  // The file again is a no-op (the rows kept); the tool sees it in place and refuses a re-apply.
  const kept = await notes(admin);
  const rerun = await runFile(connectAs);
  assert.equal(rerun.error, null);
  assert.ok(rerun.notices.includes('sql204_already_current'), JSON.stringify(rerun.notices));
  assert.deepEqual(await notes(admin), kept);
  const inspected = (await inspectReleaseProduction(KEY, { connect, pin, root: ROOT })).details;
  assert.equal(inspected.already_applied, true);
  assert.deepEqual(inspected.precondition_failures, []);
  assert.equal(inspected.live_definition_sha256, PIN.intended_replacement_sha256);
  const replay = await executeReleaseProductionApply(KEY, manifest(pin), { root: ROOT, pin, connect, consumedPath: consumedPath() });
  assert.equal(replay.ok, false);
  assert.equal(replay.code, CODES.UNRELATED_MUTATION);
}));

test('PostgreSQL 16: the SQL 204 file refuses (55000), changing nothing, with sql204_unexpected_table, sql204_prerequisite_missing and sql204_definer_cannot_read', { timeout: 600000 }, async (t) => {
  const outboxAbsent = async (admin) => (await admin.query(`SELECT to_regclass('${OUTBOX}') AS t,
    (SELECT count(*)::int FROM pg_catalog.pg_proc WHERE proname IN ('aws_claimtitan_connection_set_notes', 'aws_claimtitan_on_check_change', 'aws_claimtitan_notes_claim', 'aws_claimtitan_note_finish')) AS fns,
    (SELECT count(*)::int FROM pg_catalog.pg_trigger WHERE tgname = 'aws_claimtitan_note_check_change') AS triggers`)).rows[0];
  // A table of that name with other columns.
  await withPg(t, 'pg-sql204-refuse-table-', 62510, [...SQL204_SCHEMA, `CREATE TABLE ${OUTBOX} (id uuid PRIMARY KEY, note text)`], async ({ admin, connectAs }) => {
    const r = await runFile(connectAs);
    assert.equal(r.error?.code, '55000');
    assert.match(r.error.message, /^sql204_unexpected_table: public\.claimtitan_note_outbox has columns \{id,note\}$/);
    assert.deepEqual((await admin.query(`SELECT count(*)::int AS n FROM pg_catalog.pg_proc WHERE proname LIKE 'aws\\_claimtitan\\_%note%'`)).rows[0].n, 0);
  });
  // SQL 202 not applied: its tables are missing.
  await withPg(t, 'pg-sql204-refuse-prereq-', 62520, [SQL90_WRITE_HELPERS, SQL204_CHECK_COLUMNS], async ({ admin, connectAs }) => {
    const r = await runFile(connectAs);
    assert.equal(r.error?.code, '55000');
    assert.equal(r.error.message, 'sql204_prerequisite_missing: public.claimtitan_claim_links, public.claimtitan_connections');
    assert.deepEqual(await outboxAbsent(admin), { t: null, fns: 0, triggers: 0 });
  });
  // check_intake_items owned by another role: the definer could not read it past row security.
  await withPg(t, 'pg-sql204-refuse-definer-', 62530, SQL204_SCHEMA, async ({ admin, connectAs }) => {
    await admin.query('CREATE ROLE other_owner_sql204 NOLOGIN');
    await admin.query('ALTER TABLE public.claimtitan_claim_links OWNER TO other_owner_sql204');
    const r = await runFile(connectAs);
    assert.equal(r.error?.code, '55000');
    assert.match(r.error.message, /^sql204_definer_cannot_read: /);
    assert.deepEqual(await outboxAbsent(admin), { t: null, fns: 0, triggers: 0 });
  });
});
