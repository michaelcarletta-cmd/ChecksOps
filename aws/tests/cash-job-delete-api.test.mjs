// Delete any cash job (owner 2026-12-06, SQL 184): DELETE /workflow/cash-jobs/:id calls aws_delete_cash_job as the
// signed-in user, answers its refusals, and deletes the attachments' objects from S3 only after the delete commits.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';

import {
  CLAIM_FILE_STILL_REFERENCED_SQL,
  DELETE_CASH_JOB_REFUSALS,
  DELETE_CASH_JOB_SQL,
  handleWorkflowRequest,
  matchWorkflowRoute,
} from '../functions/api/workflow.mjs';
import { LOOKUP_MAPPING_SQL } from '../functions/api/identity.mjs';

const APP_ID = 'abd3c2a0-6dc0-4680-92dd-a013e1141c91';
const COGNITO_SUB = 'c4386408-60e1-70e2-abb6-e6194e8e635f';
const TENANT = '2eff5f1a-929d-4ce3-9a8b-cd96b98df42a';
const JOB_ID = '6f1c2d3e-4a5b-4c6d-8e7f-0a1b2c3d4e5f';
const SQL184 = fs.readFileSync(new URL('../workflows/sql/184_cash_job_delete.sql', import.meta.url), 'utf8');

process.env.FILES_BUCKET = 'unit-test-files-bucket';

const jwtEvent = (path, method, body) => ({
  rawPath: path,
  headers: { authorization: 'Bearer test-id-token' },
  body: body ? JSON.stringify(body) : undefined,
  requestContext: {
    stage: 'staging',
    http: { method, path },
    authorizer: { jwt: { claims: { sub: COGNITO_SUB, email: 'member@example.com', token_use: 'id' } } },
  },
});

const sqlError = (code, message) => Object.assign(new Error(message), { code });

const mockClient = (state) => ({
  connect: async () => {},
  query: async (sql, params) => {
    state.queries.push({ sql, params });
    if (sql === 'BEGIN' || sql === 'ROLLBACK' || sql === 'COMMIT' || sql === 'SET TRANSACTION READ WRITE') {
      state.tx.push(sql);
      return { rows: [] };
    }
    if (String(sql).startsWith('SELECT set_config')) return { rows: [{ set_config: params[1] }] };
    if (sql === LOOKUP_MAPPING_SQL) return { rows: [{ application_user_id: APP_ID, cognito_sub: COGNITO_SUB, email: 'member@example.com', status: 'active' }] };
    if (/FROM public\.tenant_users/.test(sql)) return { rows: [{ role: 'member', tenant_id: TENANT }] };
    if (sql === DELETE_CASH_JOB_SQL) {
      if (state.raise) throw state.raise;
      return { rows: [{ result: state.result }] };
    }
    if (sql === CLAIM_FILE_STILL_REFERENCED_SQL) {
      return { rows: params[0].some((p) => state.stillReferenced.includes(p)) ? [{ '?column?': 1 }] : [] };
    }
    return { rows: [] };
  },
  end: async () => {},
});

const s3Mock = (state) => ({
  send: async (command) => {
    state.s3.push(command.input);
    if (state.s3Fails) throw new Error('s3 down');
    return { Deleted: (command.input.Delete?.Objects || []).map(({ Key }) => ({ Key })), Errors: [] };
  },
});

const depsFor = (state) => ({
  forceEnabled: true,
  forceWorkflow: true,
  createClient: () => mockClient(state),
  loadDatabaseCredentials: async () => ({ username: 'checksops', password: 'unit-test-only-not-a-real-secret', host: 'db.example.internal', database: 'checksops' }),
  s3: s3Mock(state),
});

const newState = (extra = {}) => ({
  queries: [],
  tx: [],
  s3: [],
  stillReferenced: [],
  result: {
    ok: true,
    cash_job_id: JOB_ID,
    tenant_id: TENANT,
    job_name: 'Rossi roof',
    deleted_payments: 2,
    deleted_payments_total: 1500,
    deleted_line_items: 3,
    deleted_attachments: 2,
    deleted_expenses: 1,
    unlinked_checks: 1,
    unlinked_check_ids: ['11111111-2222-4333-8444-555555555555'],
    attachment_keys: [`${TENANT}/cash-jobs/${JOB_ID}/estimate.pdf`, `${TENANT}/cash-jobs/${JOB_ID}/shared.jpg`],
    expense_receipt_paths: ['receipts/r1.jpg'],
    audit_log_id: '99999999-8888-4777-8666-555555555555',
  },
  ...extra,
});

const del = (state, id = JOB_ID) => handleWorkflowRequest(
  jwtEvent(`/workflow/cash-jobs/${id}`, 'DELETE', {}),
  `/workflow/cash-jobs/${id}`,
  'DELETE',
  depsFor(state),
);

test('the route: DELETE /workflow/cash-jobs/:id, and nothing else', () => {
  assert.deepEqual(matchWorkflowRoute('DELETE', `/workflow/cash-jobs/${JOB_ID}`), { kind: 'delete-cash-job', cashJobId: JOB_ID });
  assert.equal(matchWorkflowRoute('POST', `/workflow/cash-jobs/${JOB_ID}`), null);
  assert.equal(matchWorkflowRoute('DELETE', '/workflow/cash-jobs'), null);
  assert.equal(matchWorkflowRoute('DELETE', `/workflow/cash-jobs/${JOB_ID}/payments`), null);
});

test('calls SQL 184 as the signed-in user, commits, then deletes only the objects no other row names', async () => {
  const state = newState({ stillReferenced: [`${TENANT}/cash-jobs/${JOB_ID}/shared.jpg`] });
  const result = await del(state);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.statusCode, 200);
  assert.deepEqual(result.data, state.result);
  const call = state.queries.find((q) => q.sql === DELETE_CASH_JOB_SQL);
  assert.deepEqual(call.params, [JOB_ID]);
  // The application user is set before the call, so auth.uid() is the caller.
  const before = state.queries.slice(0, state.queries.indexOf(call));
  assert.ok(before.some((q) => String(q.sql).startsWith('SELECT set_config') && q.params.includes(APP_ID)));
  assert.ok(state.tx.includes('COMMIT'));
  assert.ok(!state.tx.includes('ROLLBACK'));
  assert.equal(state.s3.length, 1);
  assert.equal(state.s3[0].Bucket, 'unit-test-files-bucket');
  assert.deepEqual(state.s3[0].Delete.Objects, [{ Key: `files/claim-files/${TENANT}/cash-jobs/${JOB_ID}/estimate.pdf` }]);
  assert.deepEqual(result.storageCleanup, { ok: true, deleted: 1, skipped: false, planned: 1, kept_still_referenced: 1, expense_receipts_kept: 1 });
});

test('refusals write nothing and touch no object: not_authorized 403, cash_job_not_found 404, missing function 503', async () => {
  for (const [error, status, token] of [
    [sqlError('42501', 'not_authorized'), 403, 'not_authorized'],
    [sqlError('P0002', 'cash_job_not_found'), 404, 'cash_job_not_found'],
    [sqlError('42883', 'function public.aws_delete_cash_job(uuid) does not exist'), 503, 'delete_cash_job_unavailable'],
  ]) {
    const state = newState({ raise: error });
    const result = await del(state);
    assert.equal(result.ok, false, token);
    assert.equal(result.statusCode, status, token);
    assert.equal(result.error, token);
    assert.ok(state.tx.includes('ROLLBACK'), token);
    assert.ok(!state.tx.includes('COMMIT'), token);
    assert.deepEqual(state.s3, [], token);
  }
});

test('every refusal SQL 184 raises at call time has an answer', () => {
  const body = SQL184.slice(SQL184.indexOf('CREATE OR REPLACE FUNCTION public.aws_delete_cash_job'));
  const raised = [...body.matchAll(/RAISE EXCEPTION '([a-z_]+)' USING ERRCODE = '([0-9A-Z]+)'/g)].map((m) => [m[1], m[2]]);
  assert.ok(raised.length >= 2);
  for (const [token, code] of raised) {
    assert.equal(DELETE_CASH_JOB_REFUSALS[code]?.error, token, `${token} ${code}`);
  }
});

test('an unexpected database error is not hidden: it rolls back and deletes no object', async () => {
  const state = newState({ raise: sqlError('23503', 'update or delete on table "cash_jobs" violates foreign key constraint') });
  const result = await del(state);
  assert.equal(result.ok, false);
  assert.ok(state.tx.includes('ROLLBACK'));
  assert.deepEqual(state.s3, []);
});

test('a bad id is refused before the database is asked', async () => {
  const state = newState();
  const result = await del(state, 'not-a-uuid');
  assert.equal(result.ok, false);
  assert.equal(result.statusCode, 400);
  assert.equal(result.error, 'invalid_uuid');
  assert.ok(!state.queries.some((q) => q.sql === DELETE_CASH_JOB_SQL));
});

test('an S3 failure after the commit is reported, never undoes the delete', async () => {
  const state = newState({ s3Fails: true });
  const result = await del(state);
  assert.equal(result.ok, true);
  assert.ok(state.tx.includes('COMMIT'));
  assert.equal(result.storageCleanup.ok, false);
  assert.equal(result.storageCleanup.error, 'storage_delete_failed');
});
