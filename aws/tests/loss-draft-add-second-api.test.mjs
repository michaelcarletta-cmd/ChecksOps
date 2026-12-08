// A check made out to two mortgage companies (owner 2026-12-07, SQL 186): from the check's 1st loss draft the
// tenant adds the 2nd mortgage company. The screen calls the loss_draft_add_second RPC, which runs SQL 186's
// aws_add_second_loss_draft as the verified sign-in in one transaction. The database behaviour is the
// function's own (SQL 186, release-sql186-executor tests); these tests cover the API route and the client write.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { LOOKUP_MAPPING_SQL, USER_ROLES_SQL } from '../functions/api/identity.mjs';
import {
  LOSS_DRAFT_ADD_SECOND_REFUSALS,
  LOSS_DRAFT_ADD_SECOND_SQL,
  SAFE_WRITE_RPC_CLASSIFICATION,
  SAFE_WRITE_RPCS,
  handleSafeWriteRpc,
  mapLossDraftAddSecondError,
} from '../functions/api/workflow-rpc.mjs';
import {
  LOSS_DRAFT_ADD_SECOND_RPC,
  addSecondLossDraft,
} from '../../src/lib/mortgageDeskWrites.ts';

const APP_ID = 'abd3c2a0-6dc0-4680-92dd-a013e1141c91';
const COGNITO_SUB = 'c4386408-60e1-70e2-abb6-e6194e8e635f';
const LOSS_DRAFT_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const SECOND_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const CHECK_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const RETURNED = {
  ok: true, first_loss_draft_id: LOSS_DRAFT_ID, second_loss_draft_id: SECOND_ID, check_intake_item_id: CHECK_ID,
  claim_id: null, mortgage_servicer: 'Second Federal Mortgage', loan_number: 'LN-2', first_order_set: true,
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
      if (sql === LOSS_DRAFT_ADD_SECOND_SQL) return answer(params);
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

const call = (client, args) => handleSafeWriteRpc(jwtEvent({ name: 'loss_draft_add_second', args }), depsFor(client));
const fnCalls = (client) => client.queries.filter((q) => q.sql === LOSS_DRAFT_ADD_SECOND_SQL);
const sql186 = readFileSync(new URL('../workflows/sql/186_second_loss_draft.sql', import.meta.url), 'utf8');
const addSecondBody = sql186.slice(
  sql186.indexOf('CREATE OR REPLACE FUNCTION public.aws_add_second_loss_draft('),
  sql186.indexOf('CREATE OR REPLACE FUNCTION public.aws_mortgage_desk_set_monitoring('),
);

test('loss_draft_add_second is a safe write RPC that calls only SQL 186\'s DEFINER', () => {
  assert.equal(SAFE_WRITE_RPCS.has('loss_draft_add_second'), true);
  assert.equal(SAFE_WRITE_RPC_CLASSIFICATION.loss_draft_add_second, 'safe_now');
  assert.equal(LOSS_DRAFT_ADD_SECOND_RPC, 'loss_draft_add_second');
  assert.equal(LOSS_DRAFT_ADD_SECOND_SQL, 'SELECT public.aws_add_second_loss_draft($1::uuid, $2::text, $3::text) AS result');
  assert.match(sql186, /GRANT EXECUTE ON FUNCTION public\.aws_add_second_loss_draft\(uuid, text, text\) TO checksops;/);
  assert.match(sql186, /REVOKE ALL ON FUNCTION public\.aws_add_second_loss_draft\(uuid, text, text\) FROM PUBLIC;/);
  // Every refusal the function raises has an answer here.
  const tokens = [...addSecondBody.matchAll(/RAISE EXCEPTION '([a-z_]+)(?::[^']*)?' USING/g)].map((m) => m[1]);
  assert.deepEqual([...new Set(tokens)].sort(), Object.keys(LOSS_DRAFT_ADD_SECOND_REFUSALS).sort());
});

test('a member adds the 2nd mortgage company: the function runs once with trimmed values and its result is returned', async () => {
  const client = mockClient();
  const res = await call(client, { p_first_loss_draft_id: LOSS_DRAFT_ID, p_mortgage_servicer: '  Second Federal Mortgage ', p_loan_number: ' LN-2 ' });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.data, RETURNED);
  const calls = fnCalls(client);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].params, [LOSS_DRAFT_ID, 'Second Federal Mortgage', 'LN-2']);
  assert.ok(client.queries.some((q) => q.sql === 'COMMIT'));
});

test('the loan number is optional: absent or blank is sent as NULL', async () => {
  for (const loan of [undefined, '', '   ']) {
    const client = mockClient();
    const res = await call(client, { first_loss_draft_id: LOSS_DRAFT_ID, mortgage_servicer: 'Second Federal', ...(loan === undefined ? {} : { loan_number: loan }) });
    assert.equal(res.statusCode, 200, String(loan));
    assert.deepEqual(fnCalls(client)[0].params, [LOSS_DRAFT_ID, 'Second Federal', null]);
  }
});

test('bad input is refused before the database is asked', async () => {
  for (const [args, field] of [
    [{ p_first_loss_draft_id: 'not-a-uuid', p_mortgage_servicer: 'X' }, 'p_first_loss_draft_id'],
    [{ p_first_loss_draft_id: LOSS_DRAFT_ID }, 'p_mortgage_servicer'],
    [{ p_first_loss_draft_id: LOSS_DRAFT_ID, p_mortgage_servicer: '   ' }, 'p_mortgage_servicer'],
    [{ p_first_loss_draft_id: LOSS_DRAFT_ID, p_mortgage_servicer: 7 }, 'p_mortgage_servicer'],
    [{ p_first_loss_draft_id: LOSS_DRAFT_ID, p_mortgage_servicer: 'x'.repeat(201) }, 'p_mortgage_servicer'],
    [{ p_first_loss_draft_id: LOSS_DRAFT_ID, p_mortgage_servicer: 'X', p_loan_number: 12 }, 'p_loan_number'],
    [{ p_first_loss_draft_id: LOSS_DRAFT_ID, p_mortgage_servicer: 'X', p_loan_number: '9'.repeat(81) }, 'p_loan_number'],
  ]) {
    const client = mockClient();
    const res = await call(client, args);
    assert.equal(res.statusCode, 400, JSON.stringify(args).slice(0, 80));
    assert.equal(res.field, field);
    assert.equal(fnCalls(client).length, 0);
  }
});

test('each SQL 186 refusal maps to its answer and nothing is committed', async () => {
  const expected = {
    not_authorized: ['not_authorized', '42501', 403],
    loss_draft_not_found: ['loss_draft_not_found', 'P0002', 404],
    invalid_mortgage_servicer: ['invalid_mortgage_servicer', '22023', 400],
    invalid_loan_number: ['invalid_loan_number', '22023', 400],
    second_loss_draft_invalid: ['second_loss_draft_invalid: not the 1st', '22023', 409],
    second_loss_draft_exists: ['second_loss_draft_exists', '23505', 409],
  };
  for (const [token, [message, code, status]] of Object.entries(expected)) {
    const client = mockClient({ answer: () => { throw pgError(message, code); } });
    const res = await call(client, { p_first_loss_draft_id: LOSS_DRAFT_ID, p_mortgage_servicer: 'Second Federal' });
    assert.equal(res.statusCode, status, token);
    assert.equal(res.error, LOSS_DRAFT_ADD_SECOND_REFUSALS[token].error, token);
    assert.equal(client.queries.some((q) => q.sql === 'COMMIT'), false, token);
  }
});

test('the index refusing a racing 2nd insert reads second_loss_draft_exists; a missing function answers 503; others are rethrown', () => {
  assert.equal(
    mapLossDraftAddSecondError(Object.assign(pgError('duplicate key value violates unique constraint "idx_loss_draft_check_id"', '23505'), { constraint: 'idx_loss_draft_check_id' })).error,
    'second_loss_draft_exists',
  );
  assert.throws(() => mapLossDraftAddSecondError(Object.assign(pgError('duplicate key', '23505'), { constraint: 'other_index' })), /duplicate key/);
  assert.deepEqual(mapLossDraftAddSecondError(pgError('function does not exist', '42883')), {
    error: 'add_second_loss_draft_unavailable', statusCode: 503, message: 'Adding a 2nd mortgage company is not available yet.',
  });
  assert.throws(() => mapLossDraftAddSecondError(pgError('connection reset', '08006')), /connection reset/);
  assert.throws(() => mapLossDraftAddSecondError(pgError('relation x: not_authorized elsewhere', 'XX000')));
});

test('the client write sends the RPC on AWS only, with trimmed values, and refuses bad input locally', async () => {
  const sent = [];
  const client = { rpc: async (name, args) => { sent.push({ name, args }); return { data: RETURNED, error: null }; } };
  assert.match((await addSecondLossDraft(client, false, { firstLossDraftId: LOSS_DRAFT_ID, mortgageServicer: 'X' })).error.message, /AWS only/);
  assert.equal((await addSecondLossDraft(client, true, { firstLossDraftId: LOSS_DRAFT_ID, mortgageServicer: '  ' })).error.code, 'invalid_field');
  assert.equal((await addSecondLossDraft(client, true, { firstLossDraftId: LOSS_DRAFT_ID, mortgageServicer: 'X', loanNumber: '9'.repeat(81) })).error.code, 'invalid_field');
  assert.equal(sent.length, 0);
  const ok = await addSecondLossDraft(client, true, { firstLossDraftId: LOSS_DRAFT_ID, mortgageServicer: ' Second Federal ', loanNumber: null });
  assert.deepEqual(ok, { data: RETURNED, error: null });
  assert.deepEqual(sent, [{ name: 'loss_draft_add_second', args: { p_first_loss_draft_id: LOSS_DRAFT_ID, p_mortgage_servicer: 'Second Federal', p_loan_number: '' } }]);
});
