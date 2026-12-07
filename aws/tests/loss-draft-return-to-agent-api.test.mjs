// Monitored Claims (owner 2026-12-05, SQL 185): the tenant sends a completed Mortgage Desk request
// back to the same agent. The screen calls the loss_draft_return_to_mortgage_agent RPC, which runs
// SQL 185's aws_loss_draft_return_to_mortgage_agent as the verified sign-in in one transaction.
// The database behaviour is the function's own (SQL 185); these tests cover the API route.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { LOOKUP_MAPPING_SQL, USER_ROLES_SQL } from '../functions/api/identity.mjs';
import {
  LOSS_DRAFT_RETURN_TO_AGENT_REFUSALS,
  LOSS_DRAFT_RETURN_TO_AGENT_SQL,
  SAFE_WRITE_RPC_CLASSIFICATION,
  SAFE_WRITE_RPCS,
  handleSafeWriteRpc,
  mapLossDraftReturnToAgentError,
} from '../functions/api/workflow-rpc.mjs';

const APP_ID = 'abd3c2a0-6dc0-4680-92dd-a013e1141c91';
const COGNITO_SUB = 'c4386408-60e1-70e2-abb6-e6194e8e635f';
const LOSS_DRAFT_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const REQUEST_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const RETURNED = {
  ok: true, changed: true, request_id: REQUEST_ID, status: 'in_progress', loss_draft_id: LOSS_DRAFT_ID,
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
      if (sql === LOSS_DRAFT_RETURN_TO_AGENT_SQL) return answer(params);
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

const call = (client, args) => handleSafeWriteRpc(jwtEvent({ name: 'loss_draft_return_to_mortgage_agent', args }), depsFor(client));
const bodyOf = (res) => res;
const fnCalls = (client) => client.queries.filter((q) => q.sql === LOSS_DRAFT_RETURN_TO_AGENT_SQL);

test('loss_draft_return_to_mortgage_agent is a safe write RPC that calls only SQL 185\'s DEFINER', () => {
  assert.equal(SAFE_WRITE_RPCS.has('loss_draft_return_to_mortgage_agent'), true);
  assert.equal(SAFE_WRITE_RPC_CLASSIFICATION.loss_draft_return_to_mortgage_agent, 'safe_now');
  assert.equal(LOSS_DRAFT_RETURN_TO_AGENT_SQL, 'SELECT public.aws_loss_draft_return_to_mortgage_agent($1::uuid, $2::text) AS result');
  const sql = readFileSync(new URL('../workflows/sql/185_loss_draft_inspection_progress_grants.sql', import.meta.url), 'utf8');
  assert.match(sql, /GRANT EXECUTE ON FUNCTION public\.aws_loss_draft_return_to_mortgage_agent\(uuid, text\) TO checksops;/);
  assert.match(sql, /REVOKE ALL ON FUNCTION public\.aws_loss_draft_return_to_mortgage_agent\(uuid, text\) FROM PUBLIC;/);
  // Every refusal the function raises has an answer here.
  for (const token of [...sql.matchAll(/RAISE EXCEPTION '([a-z_]+)' USING/g)].map((m) => m[1])) {
    assert.ok(LOSS_DRAFT_RETURN_TO_AGENT_REFUSALS[token], `no answer for SQL 185 refusal ${token}`);
  }
});

test('a member returns the request: the function runs once with the trimmed note and its result is returned', async () => {
  const client = mockClient();
  const res = await call(client, { p_loss_draft_id: LOSS_DRAFT_ID, p_note: '  please re-check the endorsement  ' });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(bodyOf(res).data, RETURNED);
  const calls = fnCalls(client);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].params, [LOSS_DRAFT_ID, 'please re-check the endorsement']);
  assert.ok(client.queries.some((q) => q.sql === 'COMMIT'));
});

test('the note is optional: an absent note is sent as an empty string', async () => {
  const client = mockClient();
  const res = await call(client, { loss_draft_id: LOSS_DRAFT_ID });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(fnCalls(client)[0].params, [LOSS_DRAFT_ID, '']);
});

test('bad input is refused before the database is asked', async () => {
  for (const [args, field] of [
    [{ p_loss_draft_id: 'not-a-uuid' }, 'p_loss_draft_id'],
    [{ p_loss_draft_id: LOSS_DRAFT_ID, p_note: 42 }, 'p_note'],
    [{ p_loss_draft_id: LOSS_DRAFT_ID, p_note: 'x'.repeat(2001) }, 'p_note'],
  ]) {
    const client = mockClient();
    const res = await call(client, args);
    assert.equal(res.statusCode, 400, JSON.stringify(args).slice(0, 80));
    assert.equal(bodyOf(res).field, field);
    assert.equal(fnCalls(client).length, 0);
  }
});

test('each SQL 185 refusal maps to its answer and nothing is committed', async () => {
  const expected = {
    not_authorized: 403,
    invalid_note: 400,
    loss_draft_has_no_check: 409,
    loss_draft_closed: 409,
    request_already_open: 409,
    no_completed_request: 409,
    agent_not_active: 409,
  };
  for (const [token, status] of Object.entries(expected)) {
    const client = mockClient({ answer: () => { throw pgError(token, token === 'not_authorized' ? '42501' : '22023'); } });
    const res = await call(client, { p_loss_draft_id: LOSS_DRAFT_ID });
    assert.equal(res.statusCode, status, token);
    assert.equal(bodyOf(res).error, LOSS_DRAFT_RETURN_TO_AGENT_REFUSALS[token].error, token);
    assert.equal(client.queries.some((q) => q.sql === 'COMMIT'), false, token);
  }
});

test('a missing function (SQL 185 not applied) answers 503 unavailable; other errors are rethrown', () => {
  assert.deepEqual(mapLossDraftReturnToAgentError(pgError('function does not exist', '42883')), {
    error: 'return_to_agent_unavailable', statusCode: 503, message: 'Sending back to the agent is not available yet.',
  });
  assert.throws(() => mapLossDraftReturnToAgentError(pgError('connection reset', '08006')), /connection reset/);
  // A token must start the message; a word inside another message is not a refusal.
  assert.throws(() => mapLossDraftReturnToAgentError(pgError('relation x: not_authorized elsewhere', 'XX000')));
});
