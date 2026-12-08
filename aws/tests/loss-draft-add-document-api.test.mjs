// The loss draft Docs tab's Add document (owner 2026-12-08, SQL 188). The loss_draft_add_document RPC runs SQL 188's
// aws_add_loss_draft_document as the verified sign-in in one transaction. The database behaviour is the function's
// own (SQL 188; release-sql188-executor and sql188-loss-draft-add-document-pg tests); these tests cover the API route.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { LOOKUP_MAPPING_SQL, USER_ROLES_SQL } from '../functions/api/identity.mjs';
import {
  LOSS_DRAFT_ADD_DOCUMENT_REFUSALS,
  LOSS_DRAFT_ADD_DOCUMENT_SQL,
  SAFE_WRITE_RPC_CLASSIFICATION,
  SAFE_WRITE_RPCS,
  handleSafeWriteRpc,
  mapLossDraftAddDocumentError,
} from '../functions/api/workflow-rpc.mjs';

const APP_ID = 'abd3c2a0-6dc0-4680-92dd-a013e1141c91';
const COGNITO_SUB = 'c4386408-60e1-70e2-abb6-e6194e8e635f';
const LOSS_DRAFT_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const DOC_ID = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
const RETURNED = {
  id: DOC_ID, loss_draft_id: LOSS_DRAFT_ID, document_type: 'proof_of_loss', document_label: 'Proof of Loss',
  is_required: false, is_submitted: false,
};

const jwtEvent = (body) => ({
  rawPath: '/data/rpc',
  headers: { authorization: 'Bearer test-id-token' },
  body: JSON.stringify(body),
  requestContext: {
    stage: 'staging',
    http: { method: 'POST', path: '/data/rpc' },
    authorizer: { jwt: { claims: { sub: COGNITO_SUB, email: 'checksops-tester@example.com', token_use: 'id' } } },
  },
});

const pgError = (message, code) => Object.assign(new Error(message), { code });

const mockClient = ({ answer = () => ({ rows: [{ result: RETURNED }] }) } = {}) => {
  const queries = [];
  return {
    queries,
    connect: async () => {},
    end: async () => {},
    query: async (sql, params) => {
      queries.push({ sql, params });
      if (['BEGIN', 'ROLLBACK', 'COMMIT', 'SET TRANSACTION READ WRITE'].includes(sql)) return { rows: [] };
      if (sql.startsWith('SELECT set_config')) return { rows: [{ set_config: params[1] }] };
      if (sql === LOOKUP_MAPPING_SQL) {
        return { rows: [{ application_user_id: APP_ID, cognito_sub: COGNITO_SUB, email: 'checksops-tester@example.com', status: 'active' }] };
      }
      if (sql === USER_ROLES_SQL) return { rows: [] };
      if (sql === LOSS_DRAFT_ADD_DOCUMENT_SQL) return answer(params);
      throw new Error(`unexpected SQL in test: ${sql}`);
    },
  };
};

const depsFor = (client) => ({
  forceEnabled: true,
  loadDatabaseCredentials: async () => ({
    username: 'checksops', password: 'unit-test-only-not-a-real-secret', host: 'db.example.internal', database: 'checksops',
  }),
  createClient: () => client,
});

const call = (client, args) => handleSafeWriteRpc(jwtEvent({ name: 'loss_draft_add_document', args }), depsFor(client));
const fnCalls = (client) => client.queries.filter((q) => q.sql === LOSS_DRAFT_ADD_DOCUMENT_SQL);
const sql188 = readFileSync(new URL('../workflows/sql/188_loss_draft_add_document.sql', import.meta.url), 'utf8');
const addDocumentBody = sql188.slice(
  sql188.indexOf('CREATE OR REPLACE FUNCTION public.aws_add_loss_draft_document('),
  sql188.indexOf('COMMENT ON FUNCTION public.aws_add_loss_draft_document('),
);

test('loss_draft_add_document is a safe write RPC that calls only SQL 188\'s DEFINER', () => {
  assert.equal(SAFE_WRITE_RPCS.has('loss_draft_add_document'), true);
  assert.equal(SAFE_WRITE_RPC_CLASSIFICATION.loss_draft_add_document, 'safe_now');
  assert.equal(LOSS_DRAFT_ADD_DOCUMENT_SQL, 'SELECT public.aws_add_loss_draft_document($1::uuid, $2::text, $3::text) AS result');
  assert.match(sql188, /GRANT EXECUTE ON FUNCTION public\.aws_add_loss_draft_document\(uuid, text, text\) TO checksops;/);
  assert.match(sql188, /REVOKE ALL ON FUNCTION public\.aws_add_loss_draft_document\(uuid, text, text\) FROM PUBLIC;/);
  assert.match(addDocumentBody, /SECURITY DEFINER/);
  // Every refusal the function raises has an answer here.
  const tokens = [...addDocumentBody.matchAll(/RAISE EXCEPTION '([a-z_]+)(?::[^']*)?' USING/g)].map((m) => m[1]);
  assert.deepEqual([...new Set(tokens)].sort(), Object.keys(LOSS_DRAFT_ADD_DOCUMENT_REFUSALS).sort());
  // The route's length caps are the function's.
  assert.match(addDocumentBody, /length\(v_type\) > 100/);
  assert.match(addDocumentBody, /length\(v_label\) > 200/);
});

test('a caller adds a document: the function runs once with trimmed values and its row is returned', async () => {
  const client = mockClient();
  const res = await call(client, { p_loss_draft_id: LOSS_DRAFT_ID, p_document_type: ' proof_of_loss ', p_document_label: '  Proof of Loss ' });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.data, RETURNED);
  const calls = fnCalls(client);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].params, [LOSS_DRAFT_ID, 'proof_of_loss', 'Proof of Loss']);
  assert.ok(client.queries.some((q) => q.sql === 'COMMIT'));
});

test('the unprefixed argument names are accepted too', async () => {
  const client = mockClient();
  const res = await call(client, { loss_draft_id: LOSS_DRAFT_ID, document_type: 'custom_1765230000000', document_label: 'Roof photos' });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(fnCalls(client)[0].params, [LOSS_DRAFT_ID, 'custom_1765230000000', 'Roof photos']);
});

test('bad input is refused before the database is asked', async () => {
  for (const [args, field] of [
    [{ p_loss_draft_id: 'not-a-uuid', p_document_type: 't', p_document_label: 'L' }, 'p_loss_draft_id'],
    [{ p_document_type: 't', p_document_label: 'L' }, 'p_loss_draft_id'],
    [{ p_loss_draft_id: LOSS_DRAFT_ID, p_document_label: 'L' }, 'p_document_type'],
    [{ p_loss_draft_id: LOSS_DRAFT_ID, p_document_type: '  ', p_document_label: 'L' }, 'p_document_type'],
    [{ p_loss_draft_id: LOSS_DRAFT_ID, p_document_type: 7, p_document_label: 'L' }, 'p_document_type'],
    [{ p_loss_draft_id: LOSS_DRAFT_ID, p_document_type: 't'.repeat(101), p_document_label: 'L' }, 'p_document_type'],
    [{ p_loss_draft_id: LOSS_DRAFT_ID, p_document_type: 't' }, 'p_document_label'],
    [{ p_loss_draft_id: LOSS_DRAFT_ID, p_document_type: 't', p_document_label: '   ' }, 'p_document_label'],
    [{ p_loss_draft_id: LOSS_DRAFT_ID, p_document_type: 't', p_document_label: ['L'] }, 'p_document_label'],
    [{ p_loss_draft_id: LOSS_DRAFT_ID, p_document_type: 't', p_document_label: 'L'.repeat(201) }, 'p_document_label'],
  ]) {
    const client = mockClient();
    const res = await call(client, args);
    assert.equal(res.statusCode, 400, JSON.stringify(args).slice(0, 80));
    assert.equal(res.field, field);
    assert.equal(fnCalls(client).length, 0);
  }
});

test('the longest values the function accepts go through', async () => {
  const client = mockClient();
  const res = await call(client, { p_loss_draft_id: LOSS_DRAFT_ID, p_document_type: 't'.repeat(100), p_document_label: 'L'.repeat(200) });
  assert.equal(res.statusCode, 200);
  assert.equal(fnCalls(client).length, 1);
});

test('each SQL 188 refusal maps to its answer and nothing is committed', async () => {
  const expected = {
    not_authorized: ['not_authorized', '42501', 403],
    loss_draft_not_found: ['loss_draft_not_found', 'P0002', 404],
    invalid_document_type: ['invalid_document_type', '22023', 400],
    invalid_document_label: ['invalid_document_label', '22023', 400],
  };
  for (const [token, [message, code, status]] of Object.entries(expected)) {
    const client = mockClient({ answer: () => { throw pgError(message, code); } });
    const res = await call(client, { p_loss_draft_id: LOSS_DRAFT_ID, p_document_type: 't', p_document_label: 'L' });
    assert.equal(res.statusCode, status, token);
    assert.equal(res.error, LOSS_DRAFT_ADD_DOCUMENT_REFUSALS[token].error, token);
    assert.equal(client.queries.some((q) => q.sql === 'COMMIT'), false, token);
  }
});

test('a missing function answers 503; other errors are rethrown', () => {
  assert.deepEqual(mapLossDraftAddDocumentError(pgError('function public.aws_add_loss_draft_document does not exist', '42883')), {
    error: 'add_loss_draft_document_unavailable', statusCode: 503, message: 'Adding a document is not available yet.',
  });
  assert.throws(() => mapLossDraftAddDocumentError(pgError('connection reset', '08006')), /connection reset/);
  assert.throws(() => mapLossDraftAddDocumentError(pgError('relation x: not_authorized elsewhere', 'XX000')));
});
