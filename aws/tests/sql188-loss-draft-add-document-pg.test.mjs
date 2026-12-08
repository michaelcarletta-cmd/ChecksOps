/**
 * SQL 188 (aws/workflows/sql/188_loss_draft_add_document.sql) on PostgreSQL 16, run as the non-superuser owner
 * checksops_admin (production's admin login) on the release fixture (helpers/release-sql-pg.mjs) with the Mortgage Desk
 * and loss draft schema SQL 166 uses (helpers/sql166-desk-monitoring-schema.mjs: loss_draft_tracking and
 * loss_draft_audit_log with their real policies and grants, mortgage_handling_requests), loss_draft_documents as its
 * Supabase migrations made it (20260308163837 and the file columns of 20260422141842) with RLS on, the Supabase staff
 * policy and SQL 50 / SQL 66's grants (no INSERT), and SQL 90's aws_is_tenant_member sliced from its file. Calls are
 * made as checksops (the API login) for an application user, as the API makes them.
 *
 * Owner 2026-12-08: "I need to be able to add documents in the loss draft. Right now, if I click the tab docs and hit
 * add document, I receive an error when clicking any document saying fail to add operation not allowed listed".
 *
 *   - before the file: checksops cannot insert a loss draft document (no INSERT grant), as the API cannot today;
 *   - the file: the function's owner, DEFINER, search_path and EXECUTE (checksops and the owner only); run again,
 *     nothing changes;
 *   - a tenant member adds a document: the row (not required, not submitted, no file) and one loss_draft_audit_log row;
 *     the same type again is allowed; the mortgage agent assigned to a request on the check adds one, on a check whose
 *     only request is closed too; any mortgage agent adds one while a request on the check is open;
 *   - no user (42501), another tenant's member, a mortgage agent with no open or assigned request on the check, a user
 *     with no tenant and no agent role, a loss draft with no check, an unknown and a NULL id (P0002
 *     loss_draft_not_found), an empty or too long type or label (22023) and the authenticated role are refused, writing
 *     nothing;
 *   - the file refuses (55000) a required column it does not fill, FORCE ROW LEVEL SECURITY and a missing prerequisite,
 *     changing nothing.
 *
 * Run: node --test aws/tests/sql188-loss-draft-add-document-pg.test.mjs (needs PostgreSQL 16; as root the PG helpers run
 * the server as the ubuntu account).
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { CHECK_A, CLAIM_A, MEMBER_A, MEMBER_B, TENANT_A, pgSkipReason, releaseFixture } from './helpers/release-sql-pg.mjs';
import { AGENT, DRAFT_A, OTHER_AGENT, deskMonitoringSchema } from './helpers/sql166-desk-monitoring-schema.mjs';
import { DRAFT_NULL } from './helpers/sql134-loss-draft-schema.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '../..');
const TEXT = fs.readFileSync(path.join(ROOT, 'aws/workflows/sql/188_loss_draft_add_document.sql'), 'utf8');
const SQL90 = fs.readFileSync(path.join(ROOT, 'aws/workflows/sql/90_users_only_tenant_roles.sql'), 'utf8');
const IDENTITY = 'public.aws_add_loss_draft_document(uuid, text, text)';

/** A check whose only Mortgage Desk request is completed, assigned to AGENT. */
const CHECK_DONE = 'c1880000-0000-4000-8000-000000000001';
const DRAFT_DONE = 'e1880000-0000-4000-8000-000000000001';
const REQ_DONE = 'd1880000-0000-4000-8000-000000000001';
/** A user with no tenant and no agent role. */
const STRANGER = 'a1880000-0000-4000-8000-000000000009';
const UNKNOWN = 'e1880000-0000-4000-8000-000000000009';

const slice = (text, start, end) => {
  const from = text.indexOf(start);
  const to = from < 0 ? -1 : text.indexOf(end, from + start.length);
  assert.ok(from >= 0 && to > from, `${start} not found`);
  return text.slice(from, to + end.length);
};

const EXTRA = `
CREATE TABLE public.loss_draft_documents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  loss_draft_id uuid NOT NULL REFERENCES public.loss_draft_tracking(id) ON DELETE CASCADE,
  document_type text NOT NULL,
  document_label text NOT NULL,
  is_required boolean NOT NULL DEFAULT true,
  is_submitted boolean NOT NULL DEFAULT false,
  submitted_at timestamptz,
  submitted_by uuid,
  file_id uuid,
  notes text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  file_path text,
  file_name text);
ALTER TABLE public.loss_draft_documents ENABLE ROW LEVEL SECURITY;
CREATE POLICY "Staff can manage loss draft documents" ON public.loss_draft_documents
  FOR ALL TO authenticated
  USING (public.has_role(auth.uid(), 'staff') OR public.has_role(auth.uid(), 'admin'))
  WITH CHECK (public.has_role(auth.uid(), 'staff') OR public.has_role(auth.uid(), 'admin'));
REVOKE ALL ON TABLE public.loss_draft_documents FROM checksops, authenticated;
GRANT SELECT, UPDATE, DELETE ON TABLE public.loss_draft_documents TO checksops;
GRANT SELECT, DELETE ON TABLE public.loss_draft_documents TO checksops, authenticated;
${slice(SQL90, 'CREATE OR REPLACE FUNCTION public.aws_is_tenant_member(_tenant_id uuid)', '$$;')}
INSERT INTO public.user_roles (user_id, role) VALUES ('${AGENT}', 'mortgage_agent'), ('${OTHER_AGENT}', 'mortgage_agent')
  ON CONFLICT DO NOTHING;
INSERT INTO public.check_intake_items (id, tenant_id, claim_id) VALUES ('${CHECK_DONE}', '${TENANT_A}', '${CLAIM_A}');
INSERT INTO public.loss_draft_tracking (id, claim_id, check_intake_item_id, monitoring_type, escrow_status) VALUES
  ('${DRAFT_DONE}', '${CLAIM_A}', '${CHECK_DONE}', 'monitored', 'pending_send');
INSERT INTO public.mortgage_handling_requests (id, tenant_id, check_intake_item_id, status, assigned_employee_id, claim_id) VALUES
  ('${REQ_DONE}', '${TENANT_A}', '${CHECK_DONE}', 'completed', '${AGENT}', '${CLAIM_A}');
`;

/** Everything SQL 188 may touch: compared before and after a re-run or a refusal. */
const STATE_SQL = `SELECT
  (SELECT pg_catalog.md5(pg_catalog.pg_get_functiondef(p.oid)) || ' ' || COALESCE(p.proacl::text, '') FROM pg_catalog.pg_proc p
    WHERE p.oid = pg_catalog.to_regprocedure('${IDENTITY}')) AS fn,
  (SELECT pg_catalog.string_agg(d.loss_draft_id || ':' || d.document_type || ':' || d.document_label, ';' ORDER BY d.loss_draft_id, d.document_type, d.created_at)
     FROM public.loss_draft_documents d) AS docs,
  (SELECT count(*)::int FROM public.loss_draft_audit_log) AS draft_audits,
  (SELECT pg_catalog.array_agg(c.relacl::text) FROM pg_catalog.pg_class c WHERE c.oid = 'public.loss_draft_documents'::regclass) AS acl`;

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
    await fn(fx);
  } finally {
    await fx.close();
  }
}

/** The file as checksops_admin; the error or null. */
async function runFile(connectAs) {
  const owner = await connectAs('checksops_admin');
  try {
    await owner.query(TEXT);
    return null;
  } catch (error) {
    return error;
  } finally {
    await owner.end();
  }
}

/** One statement as checksops for an application user, in one transaction, committed. */
async function asApi(connectAs, user, sql, params = [], { role = null } = {}) {
  const c = await connectAs('checksops');
  try {
    await c.query('BEGIN');
    if (role) await c.query(`SET LOCAL ROLE ${role}`);
    if (user) await c.query("SELECT set_config('request.app_user_id', $1, true)", [user]);
    const result = await c.query(sql, params);
    await c.query('COMMIT');
    return { rows: result.rows, error: null };
  } catch (error) {
    await c.query('ROLLBACK').catch(() => {});
    return { rows: null, error };
  } finally {
    await c.end();
  }
}
const addDoc = async (cx, user, draft, type, label, opts = {}) => {
  const r = await asApi(cx, user, 'SELECT public.aws_add_loss_draft_document($1::uuid, $2::text, $3::text) AS r', [draft, type, label], opts);
  return { ...r, result: r.rows?.[0]?.r ?? null };
};

test('PostgreSQL 16: SQL 188 lets a tenant member, or the mortgage agent working the check, add a loss draft document with one audit row; every other caller and bad field refused; re-run a no-op', { timeout: 300000 }, async (t) => withPg(t, 'pg-sql188-', 61880, async ({ admin, connectAs }) => {
  // Before: the function is absent, and the insert the API would make today is refused (no INSERT grant).
  assert.equal((await admin.query('SELECT pg_catalog.to_regprocedure($1) IS NULL AS absent', [IDENTITY])).rows[0].absent, true);
  const direct = await asApi(connectAs, MEMBER_A, `INSERT INTO public.loss_draft_documents (loss_draft_id, document_type, document_label, is_required)
    VALUES ($1, 'proof_of_loss', 'Proof of Loss', false)`, [DRAFT_A]);
  assert.equal(direct.error?.code, '42501', direct.error?.message);
  assert.match(direct.error.message, /permission denied for table loss_draft_documents/);

  assert.equal(await runFile(connectAs), null);
  const fn = (await admin.query(`SELECT pg_catalog.pg_get_userbyid(p.proowner) AS owner, p.prosecdef, p.provolatile, p.proconfig,
      (SELECT pg_catalog.array_agg(g.name ORDER BY g.name)::text[] FROM (SELECT CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_catalog.pg_get_userbyid(a.grantee)::text END AS name
         FROM pg_catalog.aclexplode(p.proacl) a WHERE a.privilege_type = 'EXECUTE') g) AS execute
    FROM pg_catalog.pg_proc p WHERE p.oid = $1::regprocedure`, [IDENTITY])).rows[0];
  assert.deepEqual(fn, { owner: 'checksops_admin', prosecdef: true, provolatile: 'v', proconfig: ['search_path=public, pg_temp'], execute: ['checksops', 'checksops_admin'] });

  // Run again: nothing changes.
  const before = (await admin.query(STATE_SQL)).rows[0];
  assert.equal(await runFile(connectAs), null);
  assert.deepEqual((await admin.query(STATE_SQL)).rows[0], before);

  // The refusals: each writes nothing.
  for (const [label, user, draft, type, docLabel, code, message] of [
    ['no user', null, DRAFT_A, 'proof_of_loss', 'Proof of Loss', '42501', 'not_authorized'],
    ['another tenant\'s member (staff)', MEMBER_B, DRAFT_A, 'proof_of_loss', 'Proof of Loss', 'P0002', 'loss_draft_not_found'],
    ['a user with no tenant and no agent role', STRANGER, DRAFT_A, 'proof_of_loss', 'Proof of Loss', 'P0002', 'loss_draft_not_found'],
    ['an agent with no open or assigned request on the check', OTHER_AGENT, DRAFT_DONE, 'w9', 'W-9', 'P0002', 'loss_draft_not_found'],
    ['a loss draft with no check', MEMBER_A, DRAFT_NULL, 'w9', 'W-9', 'P0002', 'loss_draft_not_found'],
    ['an unknown loss draft', MEMBER_A, UNKNOWN, 'w9', 'W-9', 'P0002', 'loss_draft_not_found'],
    ['a NULL id', MEMBER_A, null, 'w9', 'W-9', 'P0002', 'loss_draft_not_found'],
    ['an empty type', MEMBER_A, DRAFT_A, '   ', 'W-9', '22023', 'invalid_document_type'],
    ['a NULL type', MEMBER_A, DRAFT_A, null, 'W-9', '22023', 'invalid_document_type'],
    ['a type over 100', MEMBER_A, DRAFT_A, 'x'.repeat(101), 'W-9', '22023', 'invalid_document_type'],
    ['an empty label', MEMBER_A, DRAFT_A, 'w9', '', '22023', 'invalid_document_label'],
    ['a label over 200', MEMBER_A, DRAFT_A, 'w9', 'y'.repeat(201), '22023', 'invalid_document_label'],
  ]) {
    const r = await addDoc(connectAs, user, draft, type, docLabel);
    assert.equal(r.error?.code, code, `${label}: ${r.error?.message}`);
    assert.equal(r.error.message, message, label);
  }
  const asAuthenticated = await addDoc(connectAs, MEMBER_A, DRAFT_A, 'w9', 'W-9', { role: 'authenticated' });
  assert.equal(asAuthenticated.error?.code, '42501');
  assert.match(asAuthenticated.error.message, /permission denied for function aws_add_loss_draft_document/);
  assert.deepEqual((await admin.query(STATE_SQL)).rows[0], before);

  // The tenant member adds a document.
  const done = await addDoc(connectAs, MEMBER_A, DRAFT_A, '  proof_of_loss ', ' Proof of Loss  ');
  assert.equal(done.error, null, done.error?.message);
  const doc = done.result;
  assert.match(doc.id, /^[0-9a-f-]{36}$/);
  assert.deepEqual({
    loss_draft_id: doc.loss_draft_id, document_type: doc.document_type, document_label: doc.document_label,
    is_required: doc.is_required, is_submitted: doc.is_submitted, file_path: doc.file_path, file_name: doc.file_name,
    submitted_at: doc.submitted_at, notes: doc.notes,
  }, {
    loss_draft_id: DRAFT_A, document_type: 'proof_of_loss', document_label: 'Proof of Loss',
    is_required: false, is_submitted: false, file_path: null, file_name: null, submitted_at: null, notes: null,
  });
  assert.deepEqual((await admin.query('SELECT id, loss_draft_id, document_type, document_label, is_required FROM public.loss_draft_documents')).rows,
    [{ id: doc.id, loss_draft_id: DRAFT_A, document_type: 'proof_of_loss', document_label: 'Proof of Loss', is_required: false }]);
  assert.deepEqual((await admin.query('SELECT loss_draft_id, action, actor_id, new_values, notes FROM public.loss_draft_audit_log')).rows, [{
    loss_draft_id: DRAFT_A, action: 'document_added', actor_id: MEMBER_A,
    new_values: { document_id: doc.id, document_type: 'proof_of_loss', document_label: 'Proof of Loss', source: 'sql188' },
    notes: 'Document added: Proof of Loss',
  }]);

  // The same type again is allowed (a second custom document is told apart by its label).
  const again = await addDoc(connectAs, MEMBER_A, DRAFT_A, 'proof_of_loss', 'Proof of Loss (revised)');
  assert.equal(again.error, null, again.error?.message);
  assert.notEqual(again.result.id, doc.id);

  // The mortgage agent: assigned on a check whose only request is closed; any agent while a request is open.
  const assigned = await addDoc(connectAs, AGENT, DRAFT_DONE, 'w9', 'W-9');
  assert.equal(assigned.error, null, assigned.error?.message);
  assert.equal(assigned.result.loss_draft_id, DRAFT_DONE);
  const open = await addDoc(connectAs, OTHER_AGENT, DRAFT_A, 'custom_1', 'Lender letter');
  assert.equal(open.error, null, open.error?.message);
  assert.equal(open.result.document_label, 'Lender letter');

  assert.equal(Number((await admin.query('SELECT count(*) AS n FROM public.loss_draft_documents')).rows[0].n), 4);
  assert.deepEqual((await admin.query("SELECT actor_id FROM public.loss_draft_audit_log WHERE action = 'document_added' ORDER BY created_at, actor_id")).rows
    .map((r) => r.actor_id).sort(), [MEMBER_A, MEMBER_A, AGENT, OTHER_AGENT].sort());
}));

test('PostgreSQL 16: SQL 188 refuses a required column it does not fill, FORCE ROW LEVEL SECURITY and a missing prerequisite, changing nothing', { timeout: 300000 }, async (t) => withPg(t, 'pg-sql188-refuse-', 61980, async ({ admin, connectAs }) => {
  const absent = async () => (await admin.query('SELECT pg_catalog.to_regprocedure($1) IS NULL AS absent', [IDENTITY])).rows[0].absent;
  const refusedWith = async (pattern, label) => {
    const before = (await admin.query(STATE_SQL)).rows[0];
    const error = await runFile(connectAs);
    assert.equal(error?.code, '55000', `${label}: ${error?.message}`);
    assert.match(error.message, pattern, label);
    assert.deepEqual((await admin.query(STATE_SQL)).rows[0], before, label);
    assert.equal(await absent(), true, label);
  };

  await admin.query('ALTER TABLE public.loss_draft_documents ADD COLUMN created_by uuid NOT NULL');
  await refusedWith(/^sql188_unexpected_required_column: .*also requires created_by$/, 'required column');
  await admin.query('ALTER TABLE public.loss_draft_documents DROP COLUMN created_by');

  await admin.query('ALTER TABLE public.loss_draft_documents FORCE ROW LEVEL SECURITY');
  await refusedWith(/^sql188_definer_cannot_reach: the login running SQL 188 must own (public\.)?loss_draft_documents /, 'FORCE RLS');
  await admin.query('ALTER TABLE public.loss_draft_documents NO FORCE ROW LEVEL SECURITY');

  await admin.query('DROP FUNCTION public.aws_is_tenant_member(uuid)');
  await refusedWith(/^sql188_prerequisite_missing: .*missing public\.aws_is_tenant_member\(uuid\)$/, 'aws_is_tenant_member');
  await admin.query(slice(SQL90, 'CREATE OR REPLACE FUNCTION public.aws_is_tenant_member(_tenant_id uuid)', '$$;'));
  await admin.query('ALTER FUNCTION public.aws_is_tenant_member(uuid) OWNER TO checksops_admin');

  await admin.query('ALTER TABLE public.mortgage_handling_requests RENAME COLUMN assigned_employee_id TO agent_id');
  await refusedWith(/^sql188_prerequisite_missing: .*missing column public\.mortgage_handling_requests\.assigned_employee_id$/, 'assigned_employee_id');
  await admin.query('ALTER TABLE public.mortgage_handling_requests RENAME COLUMN agent_id TO assigned_employee_id');

  // Restored: the file applies.
  assert.equal(await runFile(connectAs), null);
  assert.equal(await absent(), false);
}));
