/**
 * SQL 186 (aws/workflows/sql/186_second_loss_draft.sql) on PostgreSQL 16, run as the non-superuser owner checksops_admin
 * (production's admin login) on the release fixture (helpers/release-sql-pg.mjs) with the Mortgage Desk and loss draft
 * schema SQL 166 uses (helpers/sql166-desk-monitoring-schema.mjs: loss_draft_tracking and loss_draft_audit_log with their
 * real policies and grants, check_messages, SQL 122's real gate), the two-mortgagee columns of supabase migration
 * 20260716192918 and SQL 148, the Supabase unique index idx_loss_draft_check_id, check_audit_log, SQL 90's
 * aws_is_tenant_member sliced from its file, and SQL 166 itself applied first from its file. Calls are made as checksops
 * (the API login) for an application user, as the API makes them.
 *
 * Owner 2026-12-07: "Users need to be able to add another mortgage to be handled by the mortgage agent. ... There needs
 * to be an additional area for monitored or not monitored button to be clicked and to add the mortgage information so
 * the mortgage agent can see it and contact that mortgage department".
 *
 *   - before the file: a 2nd loss draft on a check is refused by the one-per-check index, and SQL 166's Desk switch on a
 *     check's 2nd request changes the 1st mortgage company's loss draft;
 *   - the file: the index keyed on the check and the order; the new function's owner, DEFINER, search_path and EXECUTE;
 *     SQL 166's function keeps its owner, settings and EXECUTE; run again, nothing changes;
 *   - a tenant member adds the 2nd mortgage company: the 1st marked order 1, the 2nd inserted (order 2, predecessor the
 *     1st, monitored, nothing escrowed), one loss_draft_audit_log and one check_audit_log row; a third is refused, the 2nd
 *     cannot add another;
 *   - no user, another tenant's member, a mortgage agent, an unknown or NULL id, a loss draft with no check, a bad name or
 *     loan number, and the authenticated role are refused, writing nothing;
 *   - the Desk switch: the 1st request works the 1st loss draft, the 2nd request the 2nd; a 2nd request on a check with
 *     only one loss draft reads request_has_no_loss_draft and writes nothing;
 *   - the file refuses (55000) another index definition, another per-check unique index, FORCE ROW LEVEL SECURITY and a
 *     missing prerequisite, changing nothing; with the index absent it refuses duplicates (23505) and otherwise creates
 *     it.
 *
 * Run: node --test aws/tests/sql186-second-loss-draft-pg.test.mjs (needs PostgreSQL 16; as root the PG helpers run the
 * server as the ubuntu account).
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { CHECK_A, CLAIM_A, MEMBER_A, MEMBER_B, TENANT_A, pgSkipReason, releaseFixture } from './helpers/release-sql-pg.mjs';
import { AGENT, DRAFT_A, REQ, deskMonitoringSchema } from './helpers/sql166-desk-monitoring-schema.mjs';
import { DRAFT_NULL } from './helpers/sql134-loss-draft-schema.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '../..');
const TEXT = fs.readFileSync(path.join(ROOT, 'aws/workflows/sql/186_second_loss_draft.sql'), 'utf8');
const SQL166 = fs.readFileSync(path.join(ROOT, 'aws/workflows/sql/166_mortgage_desk_set_monitoring.sql'), 'utf8');
const SQL90 = fs.readFileSync(path.join(ROOT, 'aws/workflows/sql/90_users_only_tenant_roles.sql'), 'utf8');
const ADD = 'public.aws_add_second_loss_draft(uuid, text, text)';
const SET = 'public.aws_mortgage_desk_set_monitoring(uuid, text)';
const SUPABASE_INDEX = 'CREATE UNIQUE INDEX idx_loss_draft_check_id ON public.loss_draft_tracking USING btree (check_intake_item_id) WHERE (check_intake_item_id IS NOT NULL)';
const SQL186_INDEX = 'CREATE UNIQUE INDEX idx_loss_draft_check_id ON public.loss_draft_tracking USING btree (check_intake_item_id, COALESCE(endorsement_order, 1)) WHERE (check_intake_item_id IS NOT NULL)';

/** CHECK_A's 2nd Mortgage Desk request (SQL 148's 2 of 2), in progress with AGENT. */
const REQ_2 = 'd1860000-0000-4000-8000-000000000002';
/** A check with one loss draft and a 2nd request: the Desk switch on it has no 2nd loss draft to work. */
const CHECK_ONE = 'c1860000-0000-4000-8000-000000000003';
const DRAFT_ONE = 'e1860000-0000-4000-8000-000000000003';
const REQ_ONE_2 = 'd1860000-0000-4000-8000-000000000003';
/** A loss draft with no check (a claim-only loss draft). */
const DRAFT_NO_CHECK = 'e1860000-0000-4000-8000-000000000004';
const UNKNOWN = 'e1860000-0000-4000-8000-000000000009';

const slice = (text, start, end) => {
  const from = text.indexOf(start);
  const to = from < 0 ? -1 : text.indexOf(end, from + start.length);
  assert.ok(from >= 0 && to > from, `${start} not found`);
  return text.slice(from, to + end.length);
};

/** The two-mortgagee columns, the Supabase index, check_audit_log, SQL 90's member check and the fixture rows. */
const EXTRA = `
ALTER TABLE public.loss_draft_tracking
  ADD COLUMN IF NOT EXISTS created_by uuid,
  ADD COLUMN IF NOT EXISTS endorsement_order integer,
  ADD COLUMN IF NOT EXISTS predecessor_loss_draft_id uuid REFERENCES public.loss_draft_tracking(id) ON DELETE SET NULL;
-- helpers/sql134-loss-draft-schema.mjs puts two loss drafts on CHECK_B; under the Supabase index (one per check) that
-- cannot be, so its claim-less one is a loss draft with no check here.
UPDATE public.loss_draft_tracking SET check_intake_item_id = NULL WHERE id = '${DRAFT_NULL}';
${SUPABASE_INDEX};
ALTER TABLE public.mortgage_handling_requests
  ADD COLUMN IF NOT EXISTS endorsement_order integer,
  ADD COLUMN IF NOT EXISTS total_mortgagees integer,
  ADD COLUMN IF NOT EXISTS predecessor_request_id uuid;
CREATE TABLE public.check_audit_log (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), check_id uuid NOT NULL, tenant_id uuid, actor_id uuid, event_type text NOT NULL,
  event_description text, event_data jsonb, created_at timestamptz DEFAULT now());
ALTER TABLE public.check_audit_log ENABLE ROW LEVEL SECURITY;
GRANT SELECT ON public.check_audit_log TO checksops, authenticated;
${slice(SQL90, 'CREATE OR REPLACE FUNCTION public.aws_is_tenant_member(_tenant_id uuid)', '$$;')}
UPDATE public.loss_draft_tracking SET mortgage_servicer = 'First Lender Bank', loan_number = 'L-100', total_escrowed = 5000,
  holdback_amount = 5000 WHERE id = '${DRAFT_A}';
UPDATE public.mortgage_handling_requests SET endorsement_order = 1, total_mortgagees = 2, mortgage_company = 'First Lender Bank'
  WHERE id = '${REQ}';
INSERT INTO public.check_intake_items (id, tenant_id, claim_id) VALUES ('${CHECK_ONE}', '${TENANT_A}', '${CLAIM_A}');
INSERT INTO public.loss_draft_tracking (id, claim_id, check_intake_item_id, mortgage_servicer, monitoring_type, escrow_status) VALUES
  ('${DRAFT_ONE}', '${CLAIM_A}', '${CHECK_ONE}', 'Only Lender', 'monitored', 'pending_send'),
  ('${DRAFT_NO_CHECK}', '${CLAIM_A}', NULL, 'Claim Lender', 'monitored', 'pending_send');
INSERT INTO public.mortgage_handling_requests (id, tenant_id, check_intake_item_id, status, assigned_employee_id, claim_id,
    endorsement_order, total_mortgagees, predecessor_request_id, mortgage_company) VALUES
  ('${REQ_2}', '${TENANT_A}', '${CHECK_A}', 'in_progress', '${AGENT}', '${CLAIM_A}', 2, 2, '${REQ}', 'Second Lender Co'),
  ('${REQ_ONE_2}', '${TENANT_A}', '${CHECK_ONE}', 'in_progress', '${AGENT}', '${CLAIM_A}', 2, 2, NULL, 'Missing Lender');
`;

/** Everything SQL 186 may touch: compared before and after a re-run or a refusal. */
const STATE_SQL = `SELECT
  (SELECT pg_catalog.string_agg(pg_catalog.md5(pg_catalog.pg_get_functiondef(p.oid)) || ' ' || COALESCE(p.proacl::text, ''), ';' ORDER BY p.oid::regprocedure::text)
     FROM pg_catalog.pg_proc p WHERE p.oid IN (pg_catalog.to_regprocedure('${ADD}'), pg_catalog.to_regprocedure('${SET}'))) AS fns,
  (SELECT pg_catalog.string_agg(pg_catalog.pg_get_indexdef(i.indexrelid), ';' ORDER BY i.indexrelid)
     FROM pg_catalog.pg_index i WHERE i.indrelid = 'public.loss_draft_tracking'::regclass) AS indexes,
  (SELECT pg_catalog.string_agg(ld.id || ':' || COALESCE(ld.check_intake_item_id::text, '-') || ':' || COALESCE(ld.endorsement_order::text, '-')
       || ':' || COALESCE(ld.predecessor_loss_draft_id::text, '-') || ':' || ld.monitoring_type || ':' || COALESCE(ld.mortgage_servicer, '-'), ';' ORDER BY ld.id)
     FROM public.loss_draft_tracking ld) AS drafts,
  (SELECT count(*)::int FROM public.loss_draft_audit_log) AS draft_audits,
  (SELECT count(*)::int FROM public.check_audit_log) AS check_audits,
  (SELECT count(*)::int FROM public.check_messages) AS messages`;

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
  const fx = await releaseFixture(pg, prefix, port, { extra: [...deskMonitoringSchema(), EXTRA] });
  try {
    await asOwner(fx.connectAs, SQL166);
    await fn(fx);
  } finally {
    await fx.close();
  }
}

async function asOwner(connectAs, sql) {
  const owner = await connectAs('checksops_admin');
  try {
    return await owner.query(sql);
  } finally {
    await owner.end();
  }
}

/** The file as checksops_admin; the error or null. */
async function runFile(connectAs) {
  try {
    await asOwner(connectAs, TEXT);
    return null;
  } catch (error) {
    return error;
  }
}

/** One statement as checksops for an application user, in one transaction; committed unless `rollback`. */
async function asApi(connectAs, user, sql, params = [], { role = null, rollback = false } = {}) {
  const c = await connectAs('checksops');
  try {
    await c.query('BEGIN');
    if (role) await c.query(`SET LOCAL ROLE ${role}`);
    if (user) await c.query("SELECT set_config('request.app_user_id', $1, true)", [user]);
    const result = await c.query(sql, params);
    await c.query(rollback ? 'ROLLBACK' : 'COMMIT');
    return { rows: result.rows, error: null };
  } catch (error) {
    await c.query('ROLLBACK').catch(() => {});
    return { rows: null, error };
  } finally {
    await c.end();
  }
}
const addSecond = async (cx, user, first, name, loan = null, opts = {}) => {
  const r = await asApi(cx, user, 'SELECT public.aws_add_second_loss_draft($1::uuid, $2::text, $3::text) AS r', [first, name, loan], opts);
  return { ...r, result: r.rows?.[0]?.r ?? null };
};
const setMonitoring = async (cx, user, req, type, opts = {}) => {
  const r = await asApi(cx, user, 'SELECT public.aws_mortgage_desk_set_monitoring($1::uuid, $2::text) AS r', [req, type], opts);
  return { ...r, result: r.rows?.[0]?.r ?? null };
};
const fnInfo = async (admin, identity) => (await admin.query(`SELECT pg_catalog.pg_get_userbyid(p.proowner) AS owner, p.prosecdef, p.provolatile, p.proconfig,
    (SELECT pg_catalog.array_agg(g.name ORDER BY g.name)::text[] FROM (SELECT CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_catalog.pg_get_userbyid(a.grantee)::text END AS name
       FROM pg_catalog.aclexplode(p.proacl) a WHERE a.privilege_type = 'EXECUTE') g) AS execute
  FROM pg_catalog.pg_proc p WHERE p.oid = $1::regprocedure`, [identity])).rows[0];
const indexDef = async (admin) => (await admin.query(`SELECT pg_catalog.pg_get_indexdef(i.indexrelid) AS def FROM pg_catalog.pg_index i
  JOIN pg_catalog.pg_class c ON c.oid = i.indexrelid WHERE c.relname = 'idx_loss_draft_check_id'`)).rows[0]?.def ?? null;

test('PostgreSQL 16: SQL 186 lets a tenant member add a check\'s 2nd mortgage company as its own loss draft, and the Mortgage Desk works each mortgage company\'s loss draft; every other caller refused; re-run a no-op', { timeout: 300000 }, async (t) => withPg(t, 'pg-sql186-', 61860, async ({ admin, connectAs }) => {
  // Before: the one-per-check index refuses a 2nd loss draft, and SQL 166 on the 2nd request works the 1st's loss draft.
  assert.equal(await indexDef(admin), SUPABASE_INDEX);
  await assert.rejects(admin.query(`INSERT INTO public.loss_draft_tracking (id, claim_id, check_intake_item_id, mortgage_servicer, endorsement_order)
    VALUES (gen_random_uuid(), $1, $2, 'Second Lender Co', 2)`, [CLAIM_A, CHECK_A]), (e) => e.code === '23505');
  const old = await setMonitoring(connectAs, AGENT, REQ_2, 'not_monitored', { rollback: true });
  assert.equal(old.error, null, old.error?.message);
  assert.equal(old.result.loss_draft_id, DRAFT_A);
  assert.equal((await admin.query('SELECT pg_catalog.to_regprocedure($1) IS NULL AS absent', [ADD])).rows[0].absent, true);
  const setBefore = await fnInfo(admin, SET);

  assert.equal(await runFile(connectAs), null);
  assert.equal(await indexDef(admin), SQL186_INDEX);
  assert.deepEqual(await fnInfo(admin, ADD), { owner: 'checksops_admin', prosecdef: true, provolatile: 'v', proconfig: ['search_path=public, pg_temp'], execute: ['checksops', 'checksops_admin'] });
  assert.deepEqual(await fnInfo(admin, SET), setBefore);
  assert.deepEqual(setBefore.execute, ['checksops', 'checksops_admin']);

  // Run again: nothing changes.
  const before = (await admin.query(STATE_SQL)).rows[0];
  assert.equal(await runFile(connectAs), null);
  assert.deepEqual((await admin.query(STATE_SQL)).rows[0], before);

  // The refusals: each writes nothing.
  for (const [label, user, id, name, loan, code, message] of [
    ['no user', null, DRAFT_A, 'Second Lender Co', null, '42501', 'not_authorized'],
    ['another tenant\'s member', MEMBER_B, DRAFT_A, 'Second Lender Co', null, 'P0002', 'loss_draft_not_found'],
    ['a mortgage agent', AGENT, DRAFT_A, 'Second Lender Co', null, 'P0002', 'loss_draft_not_found'],
    ['an unknown loss draft', MEMBER_A, UNKNOWN, 'Second Lender Co', null, 'P0002', 'loss_draft_not_found'],
    ['a NULL id', MEMBER_A, null, 'Second Lender Co', null, 'P0002', 'loss_draft_not_found'],
    ['a loss draft with no check', MEMBER_A, DRAFT_NO_CHECK, 'Second Lender Co', null, 'P0002', 'loss_draft_not_found'],
    ['no name', MEMBER_A, DRAFT_A, '   ', null, '22023', 'invalid_mortgage_servicer'],
    ['a NULL name', MEMBER_A, DRAFT_A, null, null, '22023', 'invalid_mortgage_servicer'],
    ['a name over 200', MEMBER_A, DRAFT_A, 'x'.repeat(201), null, '22023', 'invalid_mortgage_servicer'],
    ['a loan number over 80', MEMBER_A, DRAFT_A, 'Second Lender Co', '9'.repeat(81), '22023', 'invalid_loan_number'],
  ]) {
    const r = await addSecond(connectAs, user, id, name, loan);
    assert.equal(r.error?.code, code, `${label}: ${r.error?.message}`);
    assert.equal(r.error.message, message, label);
  }
  const asAuthenticated = await addSecond(connectAs, MEMBER_A, DRAFT_A, 'Second Lender Co', null, { role: 'authenticated' });
  assert.equal(asAuthenticated.error?.code, '42501');
  assert.match(asAuthenticated.error.message, /permission denied for function aws_add_second_loss_draft/);
  assert.deepEqual((await admin.query(STATE_SQL)).rows[0], before);

  // The member adds the 2nd mortgage company.
  const done = await addSecond(connectAs, MEMBER_A, DRAFT_A, '  Second Lender Co ', ' L-200 ');
  assert.equal(done.error, null, done.error?.message);
  const second = done.result.second_loss_draft_id;
  assert.match(second, /^[0-9a-f-]{36}$/);
  assert.deepEqual(done.result, {
    ok: true, first_loss_draft_id: DRAFT_A, second_loss_draft_id: second, check_intake_item_id: CHECK_A, claim_id: CLAIM_A,
    mortgage_servicer: 'Second Lender Co', loan_number: 'L-200', first_order_set: true,
  });
  const draft = async (id) => (await admin.query(`SELECT claim_id, check_intake_item_id, mortgage_servicer, loan_number, escrow_status, monitoring_type,
      total_escrowed::text, holdback_amount::text, created_by, endorsement_order, predecessor_loss_draft_id FROM public.loss_draft_tracking WHERE id = $1`, [id])).rows[0];
  assert.deepEqual(await draft(DRAFT_A), {
    claim_id: CLAIM_A, check_intake_item_id: CHECK_A, mortgage_servicer: 'First Lender Bank', loan_number: 'L-100', escrow_status: 'pending_send',
    monitoring_type: 'monitored', total_escrowed: '5000.00', holdback_amount: '5000.00', created_by: null, endorsement_order: 1, predecessor_loss_draft_id: null,
  });
  assert.deepEqual(await draft(second), {
    claim_id: CLAIM_A, check_intake_item_id: CHECK_A, mortgage_servicer: 'Second Lender Co', loan_number: 'L-200', escrow_status: 'pending_send',
    monitoring_type: 'monitored', total_escrowed: '0.00', holdback_amount: '0.00', created_by: MEMBER_A, endorsement_order: 2, predecessor_loss_draft_id: DRAFT_A,
  });
  assert.deepEqual((await admin.query('SELECT loss_draft_id, action, actor_id, amount, notes, old_values, new_values FROM public.loss_draft_audit_log')).rows, [{
    loss_draft_id: second, action: 'created', actor_id: MEMBER_A, amount: null, old_values: null, new_values: null,
    notes: 'Created loss draft for Second Lender Co (2nd mortgage company on the check; sent after First Lender Bank returns the endorsed check)',
  }]);
  assert.deepEqual((await admin.query('SELECT check_id, tenant_id, actor_id, event_type, event_description, event_data FROM public.check_audit_log')).rows, [{
    check_id: CHECK_A, tenant_id: TENANT_A, actor_id: MEMBER_A, event_type: 'second_loss_draft_added',
    event_description: '2nd mortgage company added: Second Lender Co',
    event_data: { first_loss_draft_id: DRAFT_A, second_loss_draft_id: second, mortgage_servicer: 'Second Lender Co', source: 'sql186' },
  }]);

  // A third mortgage company, or another from the 2nd: refused, nothing written.
  const afterAdd = (await admin.query(STATE_SQL)).rows[0];
  const third = await addSecond(connectAs, MEMBER_A, DRAFT_A, 'Third Lender');
  assert.deepEqual([third.error?.code, third.error?.message], ['23505', 'second_loss_draft_exists']);
  const fromSecond = await addSecond(connectAs, MEMBER_A, second, 'Third Lender');
  assert.deepEqual([fromSecond.error?.code, fromSecond.error?.message], ['22023', 'second_loss_draft_invalid: not the 1st']);
  assert.deepEqual((await admin.query(STATE_SQL)).rows[0], afterAdd);

  // The Desk: the 2nd request works the 2nd loss draft, the 1st request the 1st.
  const desk2 = await setMonitoring(connectAs, AGENT, REQ_2, 'not_monitored');
  assert.equal(desk2.error, null, desk2.error?.message);
  assert.deepEqual([desk2.result.loss_draft_id, desk2.result.changed, desk2.result.previous_monitoring_type], [second, true, 'monitored']);
  assert.deepEqual([(await draft(DRAFT_A)).monitoring_type, (await draft(second)).monitoring_type], ['monitored', 'not_monitored']);
  const desk1 = await setMonitoring(connectAs, AGENT, REQ, 'not_monitored');
  assert.equal(desk1.error, null, desk1.error?.message);
  assert.deepEqual([desk1.result.loss_draft_id, desk1.result.changed], [DRAFT_A, true]);
  const desk2Back = await setMonitoring(connectAs, AGENT, REQ_2, 'monitored');
  assert.equal(desk2Back.result?.loss_draft_id, second, desk2Back.error?.message);
  assert.deepEqual([(await draft(DRAFT_A)).monitoring_type, (await draft(second)).monitoring_type], ['not_monitored', 'monitored']);

  // A 2nd request on a check with one loss draft: nothing to work, nothing written.
  const beforeOne = (await admin.query(STATE_SQL)).rows[0];
  const one = await setMonitoring(connectAs, AGENT, REQ_ONE_2, 'not_monitored');
  assert.deepEqual([one.error?.code, one.error?.message], ['22023', 'request_has_no_loss_draft']);
  assert.deepEqual((await admin.query(STATE_SQL)).rows[0], beforeOne);
  assert.equal((await draft(DRAFT_ONE)).monitoring_type, 'monitored');
}));

test('PostgreSQL 16: SQL 186 refuses another index definition, another per-check unique index, FORCE ROW LEVEL SECURITY and a missing prerequisite, changing nothing; with the index absent it refuses duplicates and otherwise creates it', { timeout: 300000 }, async (t) => withPg(t, 'pg-sql186-refuse-', 61960, async ({ admin, connectAs }) => {
  const refusedWith = async (code, pattern, label) => {
    const before = (await admin.query(STATE_SQL)).rows[0];
    const error = await runFile(connectAs);
    assert.equal(error?.code, code, `${label}: ${error?.message}`);
    assert.match(error.message, pattern, label);
    assert.deepEqual((await admin.query(STATE_SQL)).rows[0], before, label);
    assert.equal((await admin.query('SELECT pg_catalog.to_regprocedure($1) IS NULL AS absent', [ADD])).rows[0].absent, true, label);
  };

  await admin.query(`DROP INDEX public.idx_loss_draft_check_id;
    CREATE UNIQUE INDEX idx_loss_draft_check_id ON public.loss_draft_tracking (check_intake_item_id)`);
  await refusedWith('55000', /^sql186_unexpected_index: /, 'another definition');
  await admin.query(`DROP INDEX public.idx_loss_draft_check_id; ${SUPABASE_INDEX}`);

  await admin.query('CREATE UNIQUE INDEX loss_draft_one_per_check ON public.loss_draft_tracking (check_intake_item_id)');
  await refusedWith('55000', /^sql186_other_per_check_unique: loss_draft_one_per_check would still refuse a 2nd loss draft$/, 'another unique');
  await admin.query('DROP INDEX public.loss_draft_one_per_check');

  await admin.query('ALTER TABLE public.loss_draft_tracking FORCE ROW LEVEL SECURITY');
  await refusedWith('55000', /^sql186_definer_cannot_reach: the login running SQL 186 must own (public\.)?loss_draft_tracking /, 'FORCE RLS');
  await admin.query('ALTER TABLE public.loss_draft_tracking NO FORCE ROW LEVEL SECURITY');

  await admin.query('ALTER TABLE public.mortgage_handling_requests RENAME COLUMN endorsement_order TO lender_order');
  await refusedWith('55000', /^sql186_prerequisite_missing: .*missing column public\.mortgage_handling_requests\.endorsement_order$/, 'request order column');
  await admin.query('ALTER TABLE public.mortgage_handling_requests RENAME COLUMN lender_order TO endorsement_order');

  const setDef = (await admin.query('SELECT pg_catalog.pg_get_functiondef($1::regprocedure) AS d', [SET])).rows[0].d;
  await admin.query(`DROP FUNCTION ${SET}`);
  await refusedWith('55000', /^sql186_prerequisite_missing: .*missing public\.aws_mortgage_desk_set_monitoring\(uuid, text\)$/, 'SQL 166');
  await asOwner(connectAs, SQL166);

  // The index absent: duplicates under the new key are refused; without them the file creates it.
  await admin.query('DROP INDEX public.idx_loss_draft_check_id');
  await admin.query(`INSERT INTO public.loss_draft_tracking (id, claim_id, check_intake_item_id, mortgage_servicer) VALUES (gen_random_uuid(), $1, $2, 'Duplicate')`, [CLAIM_A, CHECK_A]);
  await refusedWith('23505', /^sql186_duplicate_loss_drafts: 1$/, 'duplicates');
  await admin.query(`DELETE FROM public.loss_draft_tracking WHERE mortgage_servicer = 'Duplicate'`);
  assert.equal(await runFile(connectAs), null);
  assert.equal(await indexDef(admin), SQL186_INDEX);
  assert.ok(setDef.includes('ORDER BY ld.id'));
  assert.match((await admin.query('SELECT pg_catalog.pg_get_functiondef($1::regprocedure) AS d', [SET])).rows[0].d,
    /AND COALESCE\(ld\.endorsement_order, 1\) = COALESCE\(v_req\.endorsement_order, 1\)/);
}));
