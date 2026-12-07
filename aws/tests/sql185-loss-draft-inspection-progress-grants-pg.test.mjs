/**
 * SQL 185 (aws/workflows/sql/185_loss_draft_inspection_progress_grants.sql) on PostgreSQL 16, run as the non-superuser
 * owner checksops_admin (production's admin login) on the release fixture SQL 183's test uses
 * (sql183-loss-draft-inspection-progress-pg.test.mjs): SQL 183's change for a database whose grants on
 * public.loss_draft_tracking are not SQL 183's shape.
 *
 * Owner 2026-12-07, "Option 1": production's checksops holds a table-level UPDATE and authenticated no table-level
 * privilege (SSM ada6cbd9-340b-4303-8d2b-7ecc6d95e927), so SQL 183 refuses there; SQL 185 makes the same change
 * without touching those grants.
 *
 *   - on staging's grant shape (SQL 50 / SQL 134), everything SQL 183's test proves holds for SQL 185 (columns, CHECK,
 *     column UPDATE, the reopen for the same agent, every refusal, EXECUTE, re-run a no-op), with payload source
 *     'sql185';
 *   - on production's grant shape SQL 183 refuses (sql183_unexpected_grants) and SQL 185 applies: the same columns and
 *     function, the table's ACL unchanged, a tenant member writes the columns through the API login, the reopen works;
 *   - after SQL 183 (staging): SQL 185 applies, changing only the function (payload source) and the comments;
 *   - it refuses (55000) a column or constraint of another shape, checksops without a table-level SELECT or without
 *     UPDATE on monitoring_type, a missing prerequisite and FORCE ROW LEVEL SECURITY, changing nothing.
 *
 * Run: node --test aws/tests/sql185-loss-draft-inspection-progress-grants-pg.test.mjs (needs PostgreSQL 16; as root the
 * PG helpers run the server as the ubuntu account).
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  CHECK_A, CLAIM_A, MEMBER_A, MEMBER_B, TENANT_A, pgSkipReason, releaseFixture, sql98To100Schema,
} from './helpers/release-sql-pg.mjs';
import { LOSS_DRAFT_SCHEMA, UPDATE_COLUMNS } from './helpers/sql134-loss-draft-schema.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '../..');
const TEXT = fs.readFileSync(path.join(ROOT, 'aws/workflows/sql/185_loss_draft_inspection_progress_grants.sql'), 'utf8');
const SQL183 = fs.readFileSync(path.join(ROOT, 'aws/workflows/sql/183_loss_draft_inspection_progress.sql'), 'utf8');
const SQL84 = fs.readFileSync(path.join(ROOT, 'aws/workflows/sql/84_mortgage_return_to_queue.sql'), 'utf8');
const SQL90 = fs.readFileSync(path.join(ROOT, 'aws/workflows/sql/90_users_only_tenant_roles.sql'), 'utf8');
const IDENTITY = 'public.aws_loss_draft_return_to_mortgage_agent(uuid, text)';
const NOTE_TEXT = 'Returned by tenant: call the mortgage company to set the inspection.';

const AGENT = 'a1830000-0000-4000-8000-000000000001';
const INACTIVE_AGENT = 'a1830000-0000-4000-8000-000000000002';
const OLD_AGENT = 'a1830000-0000-4000-8000-000000000003';
const check = (n) => `c1830000-0000-4000-8000-00000000000${n}`;
const draft = (n) => `e1830000-0000-4000-8000-00000000000${n}`;
const req = (n) => `d1830000-0000-4000-8000-0000000000${String(n).padStart(2, '0')}`;
// DRAFT_A on CHECK_A: REQ_DONE (AGENT, completed most recently) and REQ_OLDER (OLD_AGENT, completed earlier).
const DRAFT_A = draft(1);
const REQ_DONE = req(1);
const REQ_OLDER = req(2);
const DRAFT_NONE = draft(2); // check(2): only a cancelled request
const DRAFT_OPEN = draft(3); // check(3): completed REQ(3) and a requested REQ(4), both 1st mortgagee
const DRAFT_CLOSED = draft(4); // check(4): endorsing, completed REQ(5)
const DRAFT_FINAL = draft(5); // check(5): final_release_complete, completed REQ(6)
const DRAFT_INACTIVE = draft(6); // check(6): completed REQ(7) by INACTIVE_AGENT
const DRAFT_SECOND = draft(7); // check(7): completed REQ(8) order 1 and in_progress REQ(9) order 2
const DRAFT_NO_CHECK = draft(8); // no check

const slice = (text, start, end) => {
  const from = text.indexOf(start);
  const to = from < 0 ? -1 : text.indexOf(end, from + start.length);
  assert.ok(from >= 0 && to > from, `${start} not found`);
  return text.slice(from, to + end.length);
};

const EXTRA = `
ALTER TABLE public.mortgage_handling_requests ADD COLUMN endorsement_order integer;
CREATE UNIQUE INDEX mortgage_handling_requests_one_open_per_check
  ON public.mortgage_handling_requests (check_intake_item_id, (COALESCE(endorsement_order, 1)))
  WHERE status IN ('requested', 'in_progress');
${slice(SQL84, 'CREATE TABLE IF NOT EXISTS public.mortgage_ops_request_audit (', ');')}
ALTER TABLE public.mortgage_ops_request_audit ENABLE ROW LEVEL SECURITY;
GRANT SELECT ON TABLE public.mortgage_ops_request_audit TO checksops, authenticated;
${slice(SQL90, 'CREATE OR REPLACE FUNCTION public.aws_is_tenant_member(_tenant_id uuid)', '$$;')}
INSERT INTO public.user_roles (user_id, role) VALUES
  ('${MEMBER_A}', 'staff'), ('${AGENT}', 'mortgage_agent'), ('${INACTIVE_AGENT}', 'mortgage_agent'), ('${OLD_AGENT}', 'mortgage_agent');
INSERT INTO public.mortgage_agent_accounts (application_user_id, status) VALUES
  ('${AGENT}', 'active'), ('${INACTIVE_AGENT}', 'inactive'), ('${OLD_AGENT}', 'active');
INSERT INTO public.check_intake_items (id, tenant_id, claim_id) VALUES
  ('${check(2)}', '${TENANT_A}', '${CLAIM_A}'), ('${check(3)}', '${TENANT_A}', '${CLAIM_A}'),
  ('${check(4)}', '${TENANT_A}', '${CLAIM_A}'), ('${check(5)}', '${TENANT_A}', '${CLAIM_A}'),
  ('${check(6)}', '${TENANT_A}', '${CLAIM_A}'), ('${check(7)}', '${TENANT_A}', '${CLAIM_A}');
INSERT INTO public.loss_draft_tracking (id, claim_id, check_intake_item_id, monitoring_type, escrow_status) VALUES
  ('${DRAFT_A}', '${CLAIM_A}', '${CHECK_A}', 'monitored', 'pending_send'),
  ('${DRAFT_NONE}', '${CLAIM_A}', '${check(2)}', 'monitored', 'pending_send'),
  ('${DRAFT_OPEN}', '${CLAIM_A}', '${check(3)}', 'monitored', 'pending_send'),
  ('${DRAFT_CLOSED}', '${CLAIM_A}', '${check(4)}', 'monitored', 'endorsing'),
  ('${DRAFT_FINAL}', '${CLAIM_A}', '${check(5)}', 'monitored', 'final_release_complete'),
  ('${DRAFT_INACTIVE}', '${CLAIM_A}', '${check(6)}', 'monitored', 'pending_send'),
  ('${DRAFT_SECOND}', '${CLAIM_A}', '${check(7)}', 'monitored', 'pending_send'),
  ('${DRAFT_NO_CHECK}', '${CLAIM_A}', NULL, 'monitored', 'pending_send');
INSERT INTO public.mortgage_handling_requests
  (id, tenant_id, check_intake_item_id, claim_id, status, assigned_employee_id, endorsement_order, accepted_at, completed_at, work_notes) VALUES
  ('${REQ_DONE}', '${TENANT_A}', '${CHECK_A}', '${CLAIM_A}', 'completed', '${AGENT}', NULL, '2026-11-01 10:00+00', '2026-11-20 10:00+00', 'Called the lender.'),
  ('${REQ_OLDER}', '${TENANT_A}', '${CHECK_A}', '${CLAIM_A}', 'completed', '${OLD_AGENT}', NULL, '2026-10-01 10:00+00', '2026-10-05 10:00+00', NULL),
  ('${req(10)}', '${TENANT_A}', '${check(2)}', '${CLAIM_A}', 'cancelled', '${AGENT}', NULL, NULL, NULL, NULL),
  ('${req(3)}', '${TENANT_A}', '${check(3)}', '${CLAIM_A}', 'completed', '${AGENT}', 1, '2026-11-01 10:00+00', '2026-11-02 10:00+00', NULL),
  ('${req(4)}', '${TENANT_A}', '${check(3)}', '${CLAIM_A}', 'requested', NULL, 1, NULL, NULL, NULL),
  ('${req(5)}', '${TENANT_A}', '${check(4)}', '${CLAIM_A}', 'completed', '${AGENT}', NULL, '2026-11-01 10:00+00', '2026-11-02 10:00+00', NULL),
  ('${req(6)}', '${TENANT_A}', '${check(5)}', '${CLAIM_A}', 'completed', '${AGENT}', NULL, '2026-11-01 10:00+00', '2026-11-02 10:00+00', NULL),
  ('${req(7)}', '${TENANT_A}', '${check(6)}', '${CLAIM_A}', 'completed', '${INACTIVE_AGENT}', NULL, '2026-11-01 10:00+00', '2026-11-02 10:00+00', NULL),
  ('${req(8)}', '${TENANT_A}', '${check(7)}', '${CLAIM_A}', 'completed', '${AGENT}', 1, '2026-11-01 10:00+00', '2026-11-02 10:00+00', NULL),
  ('${req(9)}', '${TENANT_A}', '${check(7)}', '${CLAIM_A}', 'in_progress', '${OLD_AGENT}', 2, '2026-11-03 10:00+00', NULL, NULL);
`;

const COLUMNS_SQL = `SELECT a.attname AS name, pg_catalog.format_type(a.atttypid, a.atttypmod) AS type, a.attnotnull, a.atthasdef,
       (SELECT pg_catalog.array_agg(DISTINCT pg_catalog.pg_get_userbyid(x.grantee)::text ORDER BY pg_catalog.pg_get_userbyid(x.grantee)::text)
          FROM pg_catalog.aclexplode(a.attacl) x WHERE x.privilege_type = 'UPDATE') AS update_grantees
  FROM pg_catalog.pg_attribute a
 WHERE a.attrelid = 'public.loss_draft_tracking'::regclass AND NOT a.attisdropped
   AND a.attname IN ('inspection_date', 'work_complete_pct', 'work_complete_updated_at', 'work_complete_updated_by')
 ORDER BY a.attname`;
const CONSTRAINT_SQL = `SELECT conname, pg_catalog.pg_get_constraintdef(oid) AS def FROM pg_catalog.pg_constraint
 WHERE conrelid = 'public.loss_draft_tracking'::regclass AND conname = 'loss_draft_tracking_work_complete_pct_range'`;
/** Everything SQL 185 may touch, and what it must not: compared before and after a re-run or a refusal. */
const STATE_SQL = `SELECT
  (SELECT relacl::text FROM pg_catalog.pg_class WHERE oid = 'public.loss_draft_tracking'::regclass) AS acl,
  (SELECT pg_catalog.string_agg(attname || '=' || COALESCE(attacl::text, ''), ';' ORDER BY attnum) FROM pg_catalog.pg_attribute
    WHERE attrelid = 'public.loss_draft_tracking'::regclass AND attnum > 0 AND NOT attisdropped) AS columns,
  (SELECT pg_catalog.string_agg(conname || '=' || pg_catalog.pg_get_constraintdef(oid), ';' ORDER BY conname) FROM pg_catalog.pg_constraint
    WHERE conrelid = 'public.loss_draft_tracking'::regclass) AS constraints,
  (SELECT pg_catalog.string_agg(polname, ',' ORDER BY polname) FROM pg_catalog.pg_policy WHERE polrelid = 'public.loss_draft_tracking'::regclass) AS policies,
  (SELECT relrowsecurity FROM pg_catalog.pg_class WHERE oid = 'public.loss_draft_tracking'::regclass) AS rls,
  (SELECT pg_catalog.md5(pg_catalog.pg_get_functiondef(p.oid)) || ' ' || COALESCE(p.proacl::text, '') FROM pg_catalog.pg_proc p
    WHERE p.oid = pg_catalog.to_regprocedure('${IDENTITY}')) AS fn,
  (SELECT pg_catalog.string_agg(t::text, ';' ORDER BY id) FROM public.loss_draft_tracking t) AS draft_rows,
  (SELECT pg_catalog.string_agg(r::text, ';' ORDER BY id) FROM public.mortgage_handling_requests r) AS requests,
  (SELECT count(*)::int FROM public.mortgage_ops_request_audit) AS audits`;

async function withPg(t, prefix, port, fn) {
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
  const fx = await releaseFixture(pg, prefix, port, { extra: [...sql98To100Schema(), LOSS_DRAFT_SCHEMA, EXTRA] });
  try {
    await fn(fx);
  } finally {
    await fx.close();
  }
}

/** The file (SQL 185 unless another text is given) as checksops_admin; the error or null. */
async function runFile(connectAs, text = TEXT) {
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

/** One statement as `login` for an application user, in one transaction, committed. */
async function asLogin(connectAs, login, user, sql, params = [], { role = null } = {}) {
  const c = await connectAs(login);
  try {
    await c.query('BEGIN');
    if (role) await c.query(`SET LOCAL ROLE ${role}`);
    if (user) await c.query("SELECT set_config('request.app_user_id', $1, true)", [user]);
    const result = await c.query(sql, params);
    await c.query('COMMIT');
    return { rows: result.rows, rowCount: result.rowCount, error: null };
  } catch (error) {
    await c.query('ROLLBACK').catch(() => {});
    return { rows: null, rowCount: null, error };
  } finally {
    await c.end();
  }
}
const returnToAgent = async (cx, user, draftId, note = null, opts = {}) => {
  const r = await asLogin(cx, 'checksops', user, `SELECT ${IDENTITY.replace('(uuid, text)', '')}($1::uuid, $2::text) AS r`, [draftId, note], opts);
  return { ...r, result: r.rows?.[0]?.r ?? null };
};
const requestOf = async (admin, id) => (await admin.query(
  'SELECT status, assigned_employee_id, accepted_at, completed_at, work_notes FROM public.mortgage_handling_requests WHERE id = $1', [id])).rows[0];

test('PostgreSQL 16: on staging\'s grant shape SQL 185 adds the inspection and % complete columns with column UPDATE for the API login, refuses 101 and -1, and the tenant reopens the completed request for the same agent with one audit row; every other caller and state refused; re-run a no-op', { timeout: 300000 }, async (t) => withPg(t, 'pg-sql185-', 61850, async ({ admin, connectAs }) => {
  // Before: the columns do not exist, the function is absent.
  const early = await asLogin(connectAs, 'checksops', MEMBER_A, 'UPDATE public.loss_draft_tracking SET work_complete_pct = 10 WHERE id = $1::uuid', [DRAFT_A]);
  assert.equal(early.error?.code, '42703');
  assert.equal((await admin.query('SELECT pg_catalog.to_regprocedure($1) IS NULL AS absent', [IDENTITY])).rows[0].absent, true);

  assert.equal(await runFile(connectAs), null);

  assert.deepEqual((await admin.query(COLUMNS_SQL)).rows, [
    { name: 'inspection_date', type: 'date', attnotnull: false, atthasdef: false, update_grantees: ['authenticated', 'checksops'] },
    { name: 'work_complete_pct', type: 'smallint', attnotnull: false, atthasdef: false, update_grantees: ['authenticated', 'checksops'] },
    { name: 'work_complete_updated_at', type: 'timestamp with time zone', attnotnull: false, atthasdef: false, update_grantees: ['authenticated', 'checksops'] },
    { name: 'work_complete_updated_by', type: 'uuid', attnotnull: false, atthasdef: false, update_grantees: ['authenticated', 'checksops'] },
  ]);
  assert.deepEqual((await admin.query(CONSTRAINT_SQL)).rows, [{
    conname: 'loss_draft_tracking_work_complete_pct_range', def: 'CHECK (((work_complete_pct >= 0) AND (work_complete_pct <= 100)))',
  }]);
  // Existing rows read NULL.
  assert.deepEqual((await admin.query(`SELECT DISTINCT inspection_date, work_complete_pct, work_complete_updated_at, work_complete_updated_by
      FROM public.loss_draft_tracking`)).rows, [{ inspection_date: null, work_complete_pct: null, work_complete_updated_at: null, work_complete_updated_by: null }]);
  const fn = (await admin.query(`SELECT pg_catalog.pg_get_userbyid(p.proowner) AS owner, p.prosecdef, p.provolatile, p.proconfig,
      (SELECT pg_catalog.array_agg(g.name ORDER BY g.name)::text[] FROM (SELECT CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_catalog.pg_get_userbyid(a.grantee)::text END AS name
         FROM pg_catalog.aclexplode(p.proacl) a WHERE a.privilege_type = 'EXECUTE') g) AS execute
    FROM pg_catalog.pg_proc p WHERE p.oid = $1::regprocedure`, [IDENTITY])).rows[0];
  assert.deepEqual(fn, { owner: 'checksops_admin', prosecdef: true, provolatile: 'v', proconfig: ['search_path=public, pg_temp'], execute: ['checksops', 'checksops_admin'] });

  // Run again: nothing changes.
  const before = (await admin.query(STATE_SQL)).rows[0];
  assert.equal(await runFile(connectAs), null);
  assert.deepEqual((await admin.query(STATE_SQL)).rows[0], before);

  // A tenant member writes the new columns through the API login under RLS; the CHECK refuses 101 and -1.
  const write = await asLogin(connectAs, 'checksops', MEMBER_A, `UPDATE public.loss_draft_tracking
      SET inspection_date = '2026-12-15', work_complete_pct = 55, work_complete_updated_at = now(), work_complete_updated_by = $2::uuid
      WHERE id = $1::uuid`, [DRAFT_A, MEMBER_A]);
  assert.equal(write.error, null, write.error?.message);
  assert.equal(write.rowCount, 1);
  for (const pct of [101, -1]) {
    const bad = await asLogin(connectAs, 'checksops', MEMBER_A, 'UPDATE public.loss_draft_tracking SET work_complete_pct = $2 WHERE id = $1::uuid', [DRAFT_A, pct]);
    assert.equal(bad.error?.code, '23514', String(pct));
    assert.equal(bad.error.constraint, 'loss_draft_tracking_work_complete_pct_range');
  }
  for (const pct of [0, 100]) {
    const ok = await asLogin(connectAs, 'checksops', MEMBER_A, 'UPDATE public.loss_draft_tracking SET work_complete_pct = $2 WHERE id = $1::uuid', [DRAFT_A, pct]);
    assert.equal(ok.error, null, String(pct));
  }
  // Another tenant's member updates no row (RLS stays the boundary).
  const foreign = await asLogin(connectAs, 'checksops', MEMBER_B, 'UPDATE public.loss_draft_tracking SET work_complete_pct = 5 WHERE id = $1::uuid', [DRAFT_A]);
  assert.ok(foreign.error || foreign.rowCount === 0);
  assert.deepEqual((await admin.query('SELECT inspection_date::text, work_complete_pct, work_complete_updated_by FROM public.loss_draft_tracking WHERE id = $1', [DRAFT_A])).rows,
    [{ inspection_date: '2026-12-15', work_complete_pct: 100, work_complete_updated_by: MEMBER_A }]);

  // The refusals: each writes nothing.
  const refusals = [
    ['another tenant\'s member', MEMBER_B, DRAFT_A, null, '42501', 'not_authorized'],
    ['the agent', AGENT, DRAFT_A, null, '42501', 'not_authorized'],
    ['no user', null, DRAFT_A, null, '42501', 'not_authorized'],
    ['an unknown loss draft', MEMBER_A, draft(9), null, '42501', 'not_authorized'],
    ['a loss draft without a check', MEMBER_A, DRAFT_NO_CHECK, null, '22023', 'loss_draft_has_no_check'],
    ['a loss draft without a check, another tenant\'s member', MEMBER_B, DRAFT_NO_CHECK, null, '42501', 'not_authorized'],
    ['no completed request', MEMBER_A, DRAFT_NONE, null, '22023', 'no_completed_request'],
    ['an open request of the same order', MEMBER_A, DRAFT_OPEN, null, '42501', 'request_already_open'],
    ['endorsing', MEMBER_A, DRAFT_CLOSED, null, '42501', 'loss_draft_closed'],
    ['final release complete', MEMBER_A, DRAFT_FINAL, null, '42501', 'loss_draft_closed'],
    ['an inactive agent', MEMBER_A, DRAFT_INACTIVE, null, '42501', 'agent_not_active'],
    ['a note over 2000 characters', MEMBER_A, DRAFT_A, 'x'.repeat(2001), '22023', 'invalid_note'],
  ];
  const untouched = (await admin.query(STATE_SQL)).rows[0];
  for (const [label, user, id, note, code, message] of refusals) {
    const r = await returnToAgent(connectAs, user, id, note);
    assert.equal(r.error?.code, code, `${label}: ${r.error?.message}`);
    assert.equal(r.error.message, message, label);
  }
  // authenticated cannot execute it.
  const asAuthenticated = await returnToAgent(connectAs, MEMBER_A, DRAFT_A, null, { role: 'authenticated' });
  assert.equal(asAuthenticated.error?.code, '42501');
  assert.match(asAuthenticated.error.message, /permission denied for function aws_loss_draft_return_to_mortgage_agent/);
  assert.deepEqual((await admin.query(STATE_SQL)).rows[0], untouched);

  // The tenant member sends it back: the most recent completed request, the same agent.
  const done = await requestOf(admin, REQ_DONE);
  const back = await returnToAgent(connectAs, MEMBER_A, DRAFT_A, '  Lender asked for next Tuesday.  ');
  assert.equal(back.error, null, back.error?.message);
  assert.deepEqual(back.result, {
    ok: true, changed: true, request_id: REQ_DONE, status: 'in_progress', assigned_employee_id: AGENT,
    loss_draft_id: DRAFT_A, check_id: CHECK_A, previous_completed_at: '2026-11-20T10:00:00+00:00',
  });
  const reopened = await requestOf(admin, REQ_DONE);
  assert.equal(reopened.status, 'in_progress');
  assert.equal(reopened.assigned_employee_id, AGENT);
  assert.deepEqual(reopened.accepted_at, done.accepted_at);
  assert.equal(reopened.completed_at, null);
  const fullText = `${NOTE_TEXT} Tenant note: Lender asked for next Tuesday.`;
  assert.match(reopened.work_notes, /^Called the lender\.\n\n\d{4}-\d{2}-\d{2} \d{2}:\d{2} — /);
  assert.ok(reopened.work_notes.endsWith(` — ${fullText}`), reopened.work_notes);
  // The older completed request (another agent) is untouched.
  const older = await requestOf(admin, REQ_OLDER);
  assert.deepEqual([older.status, older.assigned_employee_id, older.work_notes], ['completed', OLD_AGENT, null]);
  assert.notEqual(older.completed_at, null);
  const audit = (await admin.query(`SELECT mortgage_request_id, actor_id, action, previous_agent_id, reason, from_status, to_status,
      accepted_at_preserved, tenant_billing_event_id, payload FROM public.mortgage_ops_request_audit`)).rows;
  assert.equal(audit.length, 1);
  assert.deepEqual(audit[0], {
    mortgage_request_id: REQ_DONE, actor_id: MEMBER_A, action: 'tenant_return_to_agent', previous_agent_id: null, reason: fullText,
    from_status: 'completed', to_status: 'in_progress', accepted_at_preserved: done.accepted_at, tenant_billing_event_id: null,
    payload: {
      agent_id: AGENT, loss_draft_id: DRAFT_A, check_id: CHECK_A, tenant_id: TENANT_A, endorsement_order: 1,
      previous_completed_at: '2026-11-20T10:00:00+00:00', tenant_note: 'Lender asked for next Tuesday.', source: 'sql185',
    },
  });

  // Again while it is open: refused, nothing written.
  const openState = (await admin.query(STATE_SQL)).rows[0];
  const again = await returnToAgent(connectAs, MEMBER_A, DRAFT_A);
  assert.equal(again.error?.code, '42501');
  assert.equal(again.error.message, 'request_already_open');
  assert.deepEqual((await admin.query(STATE_SQL)).rows[0], openState);

  // The agent completes it again; a new call reopens it again (no note: the line alone).
  await admin.query(`UPDATE public.mortgage_handling_requests SET status = 'completed', completed_at = now() WHERE id = $1`, [REQ_DONE]);
  const twice = await returnToAgent(connectAs, MEMBER_A, DRAFT_A, '   ');
  assert.equal(twice.error, null, twice.error?.message);
  assert.equal(twice.result.request_id, REQ_DONE);
  assert.ok((await requestOf(admin, REQ_DONE)).work_notes.endsWith(` — ${NOTE_TEXT}`));
  const audits = (await admin.query("SELECT payload->>'tenant_note' AS note FROM public.mortgage_ops_request_audit ORDER BY created_at, id")).rows;
  assert.equal(audits.length, 2);
  assert.ok(audits.some((a) => a.note === null));

  // A 2nd mortgagee's open request does not block the 1st mortgagee's reopen (SQL 148's index is per order).
  const second = await returnToAgent(connectAs, MEMBER_A, DRAFT_SECOND);
  assert.equal(second.error, null, second.error?.message);
  assert.equal(second.result.request_id, req(8));
  assert.equal((await requestOf(admin, req(9))).status, 'in_progress');
}));

test('PostgreSQL 16: SQL 185 accepts the columns as it creates them; refuses another column or constraint shape, checksops without SELECT or UPDATE on monitoring_type, a missing prerequisite and FORCE ROW LEVEL SECURITY, changing nothing', { timeout: 300000 }, async (t) => withPg(t, 'pg-sql185-refuse-', 61960, async ({ admin, connectAs }) => {
  const absent = async () => (await admin.query('SELECT pg_catalog.to_regprocedure($1) IS NULL AS absent', [IDENTITY])).rows[0].absent;
  const refusedWith = async (pattern, label) => {
    const before = (await admin.query(STATE_SQL)).rows[0];
    const error = await runFile(connectAs);
    assert.equal(error?.code, '55000', `${label}: ${error?.message}`);
    assert.match(error.message, pattern, label);
    assert.deepEqual((await admin.query(STATE_SQL)).rows[0], before, label);
    assert.equal(await absent(), true, label);
  };

  // A column already exactly as the file creates it: accepted.
  await admin.query('ALTER TABLE public.loss_draft_tracking ADD COLUMN work_complete_pct smallint');
  assert.equal(await runFile(connectAs), null);
  assert.equal((await admin.query(COLUMNS_SQL)).rows.length, 4);
  await admin.query(`DROP FUNCTION ${IDENTITY}`);
  await admin.query(`ALTER TABLE public.loss_draft_tracking DROP COLUMN inspection_date, DROP COLUMN work_complete_pct,
    DROP COLUMN work_complete_updated_at, DROP COLUMN work_complete_updated_by`);

  for (const [col, shape] of [
    ['inspection_date', 'timestamptz'], ['inspection_date', 'date NOT NULL DEFAULT CURRENT_DATE'], ['work_complete_pct', 'integer'],
    ['work_complete_pct', 'smallint DEFAULT 0'], ['work_complete_updated_at', 'timestamp'], ['work_complete_updated_by', 'text'],
  ]) {
    await admin.query(`ALTER TABLE public.loss_draft_tracking ADD COLUMN ${col} ${shape}`);
    await refusedWith(new RegExp(`^sql185_unexpected_column: public\\.loss_draft_tracking ${col} `), `${col} ${shape}`);
    await admin.query(`ALTER TABLE public.loss_draft_tracking DROP COLUMN ${col}`);
  }

  await admin.query(`ALTER TABLE public.loss_draft_tracking ADD COLUMN work_complete_pct smallint,
    ADD CONSTRAINT loss_draft_tracking_work_complete_pct_range CHECK (work_complete_pct BETWEEN 0 AND 99)`);
  await refusedWith(/^sql185_unexpected_constraint: /, 'constraint');
  await admin.query('ALTER TABLE public.loss_draft_tracking DROP CONSTRAINT loss_draft_tracking_work_complete_pct_range, DROP COLUMN work_complete_pct');

  // checksops, the API login, must read the table and update monitoring_type (its own grants or those it inherits
  // from authenticated, as has_table_privilege counts them; production's authenticated holds no table-level grant).
  await admin.query('REVOKE SELECT ON public.loss_draft_tracking FROM checksops, authenticated');
  await admin.query('GRANT SELECT (id, check_intake_item_id) ON public.loss_draft_tracking TO checksops, authenticated');
  await refusedWith(/^sql185_unexpected_grants: /, 'checksops column-only SELECT');
  await admin.query('REVOKE SELECT (id, check_intake_item_id) ON public.loss_draft_tracking FROM checksops, authenticated');
  await admin.query('GRANT SELECT ON public.loss_draft_tracking TO checksops, authenticated');
  await admin.query('REVOKE UPDATE (monitoring_type) ON public.loss_draft_tracking FROM checksops, authenticated');
  await refusedWith(/^sql185_unexpected_grants: /, 'checksops without UPDATE on monitoring_type');
  await admin.query('GRANT UPDATE (monitoring_type) ON public.loss_draft_tracking TO checksops, authenticated');
  // authenticated alone without a table-level SELECT (production's shape) is accepted: see the production test.

  await admin.query('ALTER TABLE public.mortgage_handling_requests FORCE ROW LEVEL SECURITY');
  await refusedWith(/^sql185_definer_cannot_reach: the login running SQL 185 must own (public\.)?mortgage_handling_requests /, 'FORCE RLS');
  await admin.query('ALTER TABLE public.mortgage_handling_requests NO FORCE ROW LEVEL SECURITY');

  await admin.query('DROP FUNCTION public.aws_is_tenant_member(uuid)');
  await refusedWith(/^sql185_prerequisite_missing: .*missing public\.aws_is_tenant_member\(uuid\)$/, 'aws_is_tenant_member');
  await admin.query(slice(SQL90, 'CREATE OR REPLACE FUNCTION public.aws_is_tenant_member(_tenant_id uuid)', '$$;'));
  await admin.query('ALTER FUNCTION public.aws_is_tenant_member(uuid) OWNER TO checksops_admin');

  await admin.query('ALTER TABLE public.mortgage_handling_requests DROP COLUMN endorsement_order');
  await refusedWith(/^sql185_prerequisite_missing: .*missing column public\.mortgage_handling_requests\.endorsement_order$/, 'endorsement_order');

  await admin.query('DROP TABLE public.mortgage_ops_request_audit');
  const columnsBefore = (await admin.query(COLUMNS_SQL)).rows;
  const error = await runFile(connectAs);
  assert.equal(error?.code, '55000');
  assert.match(error.message, /^sql185_prerequisite_missing: .*missing public\.mortgage_ops_request_audit$/);
  assert.deepEqual((await admin.query(COLUMNS_SQL)).rows, columnsBefore);
  assert.deepEqual(columnsBefore, []);
  assert.equal(await absent(), true);
}));

/** Production's grants on loss_draft_tracking (SSM ada6cbd9-340b-4303-8d2b-7ecc6d95e927, 2026-12-07). */
const PRODUCTION_GRANTS = `
REVOKE ALL ON TABLE public.loss_draft_tracking FROM checksops, authenticated;
GRANT SELECT, INSERT, DELETE, UPDATE ON TABLE public.loss_draft_tracking TO checksops;
GRANT UPDATE (${UPDATE_COLUMNS.join(', ')}) ON TABLE public.loss_draft_tracking TO checksops, authenticated;`;
const GRANTS_SQL = `SELECT r.rolname,
       (SELECT pg_catalog.array_agg(p ORDER BY p) FROM unnest(ARRAY['SELECT', 'INSERT', 'DELETE', 'UPDATE']) p
         WHERE pg_catalog.has_table_privilege(r.oid, 'public.loss_draft_tracking'::regclass, p)) AS table_privileges
  FROM pg_catalog.pg_roles r WHERE r.rolname IN ('checksops', 'authenticated') ORDER BY r.rolname`;

test('PostgreSQL 16: on production\'s grant shape SQL 183 refuses and SQL 185 applies, leaving the table grants as they are; the tenant writes the columns and reopens the request for the same agent', { timeout: 300000 }, async (t) => withPg(t, 'pg-sql185-prod-', 61855, async ({ admin, connectAs }) => {
  await admin.query(PRODUCTION_GRANTS);
  const grants = (await admin.query(GRANTS_SQL)).rows;
  assert.deepEqual(grants, [
    { rolname: 'authenticated', table_privileges: null },
    { rolname: 'checksops', table_privileges: ['DELETE', 'INSERT', 'SELECT', 'UPDATE'] },
  ]);
  const tableAcl = async () => (await admin.query("SELECT relacl::text AS acl FROM pg_catalog.pg_class WHERE oid = 'public.loss_draft_tracking'::regclass")).rows[0].acl;
  const aclBefore = await tableAcl();

  // SQL 183 refuses this shape, changing nothing.
  const stateBefore = (await admin.query(STATE_SQL)).rows[0];
  const refused = await runFile(connectAs, SQL183);
  assert.equal(refused?.code, '55000');
  assert.match(refused.message, /^sql183_unexpected_grants: /);
  assert.deepEqual((await admin.query(STATE_SQL)).rows[0], stateBefore);

  // SQL 185 applies; the table-level grants are unchanged; the new columns carry SQL 183's column UPDATE.
  assert.equal(await runFile(connectAs), null);
  assert.equal(await tableAcl(), aclBefore);
  assert.deepEqual((await admin.query(GRANTS_SQL)).rows, grants);
  assert.deepEqual((await admin.query(COLUMNS_SQL)).rows.map((r) => [r.name, r.type, r.update_grantees]), [
    ['inspection_date', 'date', ['authenticated', 'checksops']],
    ['work_complete_pct', 'smallint', ['authenticated', 'checksops']],
    ['work_complete_updated_at', 'timestamp with time zone', ['authenticated', 'checksops']],
    ['work_complete_updated_by', 'uuid', ['authenticated', 'checksops']],
  ]);
  const again = (await admin.query(STATE_SQL)).rows[0];
  assert.equal(await runFile(connectAs), null);
  assert.deepEqual((await admin.query(STATE_SQL)).rows[0], again);

  // The API login still writes monitoring_type and check_intake_item_id (its table-level UPDATE), and the new columns.
  const write = await asLogin(connectAs, 'checksops', MEMBER_A, `UPDATE public.loss_draft_tracking
      SET monitoring_type = 'monitored', inspection_date = '2026-12-15', work_complete_pct = 40,
          work_complete_updated_at = now(), work_complete_updated_by = $2::uuid
      WHERE id = $1::uuid`, [DRAFT_A, MEMBER_A]);
  assert.equal(write.error, null, write.error?.message);
  assert.equal(write.rowCount, 1);
  const unlink = await asLogin(connectAs, 'checksops', MEMBER_A, 'UPDATE public.loss_draft_tracking SET check_intake_item_id = check_intake_item_id WHERE id = $1::uuid', [DRAFT_A]);
  assert.equal(unlink.error, null, unlink.error?.message);
  const bad = await asLogin(connectAs, 'checksops', MEMBER_A, 'UPDATE public.loss_draft_tracking SET work_complete_pct = 101 WHERE id = $1::uuid', [DRAFT_A]);
  assert.equal(bad.error?.code, '23514');

  const back = await returnToAgent(connectAs, MEMBER_A, DRAFT_A, null);
  assert.equal(back.error, null, back.error?.message);
  assert.equal(back.result.request_id, REQ_DONE);
  assert.equal(back.result.assigned_employee_id, AGENT);
  assert.equal((await admin.query("SELECT payload->>'source' AS source FROM public.mortgage_ops_request_audit")).rows[0].source, 'sql185');
}));

test('PostgreSQL 16: after SQL 183 (staging), SQL 185 applies and changes only the function body (payload source) and the comments', { timeout: 300000 }, async (t) => withPg(t, 'pg-sql185-after183-', 61870, async ({ admin, connectAs }) => {
  assert.equal(await runFile(connectAs, SQL183), null);
  const COMMENTS_SQL = `SELECT a.attname, pg_catalog.col_description(a.attrelid, a.attnum) AS comment FROM pg_catalog.pg_attribute a
    WHERE a.attrelid = 'public.loss_draft_tracking'::regclass AND a.attname LIKE ANY (ARRAY['inspection_%', 'work_complete_%']) ORDER BY a.attname`;
  const FN_SQL = `SELECT pg_catalog.pg_get_functiondef(p.oid) AS def, p.proacl::text AS acl, pg_catalog.obj_description(p.oid, 'pg_proc') AS comment
    FROM pg_catalog.pg_proc p WHERE p.oid = $1::regprocedure`;
  const columns = (await admin.query(COLUMNS_SQL)).rows;
  const constraint = (await admin.query(CONSTRAINT_SQL)).rows;
  const fnBefore = (await admin.query(FN_SQL, [IDENTITY])).rows[0];
  const rows = (await admin.query('SELECT string_agg(t::text, \';\' ORDER BY id) AS r FROM public.loss_draft_tracking t')).rows[0].r;

  assert.equal(await runFile(connectAs), null);
  assert.deepEqual((await admin.query(COLUMNS_SQL)).rows, columns);
  assert.deepEqual((await admin.query(CONSTRAINT_SQL)).rows, constraint);
  assert.equal((await admin.query('SELECT string_agg(t::text, \';\' ORDER BY id) AS r FROM public.loss_draft_tracking t')).rows[0].r, rows);
  const fnAfter = (await admin.query(FN_SQL, [IDENTITY])).rows[0];
  assert.equal(fnAfter.acl, fnBefore.acl);
  assert.equal(fnAfter.def, fnBefore.def.replace("'source', 'sql183'", "'source', 'sql185'"));
  assert.notEqual(fnAfter.def, fnBefore.def);
  assert.match(fnAfter.comment, /^SQL 185: /);
  assert.ok((await admin.query(COMMENTS_SQL)).rows.every((r) => r.comment.startsWith('SQL 185: ')));
}));
