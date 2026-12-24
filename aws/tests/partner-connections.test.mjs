/**
 * Partner API connections: the route partner-api-connections (aws/functions/api/partner-connections.mjs), with which
 * the platform owner creates, lists, changes and revokes a partner's connection and API key. SQL 187's DEFINER
 * functions decide who may (proven on PostgreSQL 16 in its own -pg test); this file covers the routing, the sign-in
 * the route runs as, the request checks before any database connection, the key that is generated, each call and its
 * parameters, the error answers, and that the key reaches neither the database nor a log.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { CLASS_A_FUNCTIONS, handleAppServiceRequest } from '../functions/api/app-services.mjs';
import { PARTNER_API_KEY_RE, partnerKeyFromEvent } from '../functions/api/partner-api.mjs';
import {
  PARTNER_COMPANY_ACCESS_SQL,
  PARTNER_CONNECTION_ACTIONS,
  PARTNER_CONNECTIONS_ROUTE,
  PARTNER_CREATE_SQL,
  PARTNER_KEY_ID_LENGTH,
  PARTNER_KEY_SECRET_LENGTH,
  PARTNER_LIST_SQL,
  PARTNER_REVOKE_SQL,
  PARTNER_SET_WEBHOOK_SQL,
  generatePartnerKey,
  handlePartnerConnections,
  loadPartnerWebhookSigning,
  mapPartnerConnectionSqlError,
  parsePartnerConnectionRequest,
  randomAlphanumeric,
} from '../functions/api/partner-connections.mjs';
import { connectionSigningSecret } from '../functions/api/partner-webhook-sender.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const APP_ID = 'abd3c2a0-6dc0-4680-92dd-a013e1141c91';
const SUB = 'c4386408-60e1-70e2-abb6-e6194e8e635f';
const TENANT = '11111111-1111-4111-8111-111111111111';
const MEMBER = '22222222-2222-4222-8222-222222222222';
const CONNECTION = '33333333-3333-4333-8333-333333333333';
const ROUTE_PATH = `/functions/v1/${PARTNER_CONNECTIONS_ROUTE}`;
const PARTNER_SQLS = [PARTNER_LIST_SQL, PARTNER_CREATE_SQL, PARTNER_SET_WEBHOOK_SQL, PARTNER_REVOKE_SQL, PARTNER_COMPANY_ACCESS_SQL];

const event = (body, { signedIn = true } = {}) => ({
  rawPath: ROUTE_PATH,
  headers: signedIn ? { authorization: 'Bearer t', 'x-user-id': '00000000-0000-0000-0000-000000000099' } : {},
  body: JSON.stringify(body),
  requestContext: {
    stage: 'staging',
    requestId: 'req-1',
    http: { method: 'POST', path: ROUTE_PATH },
    ...(signedIn ? { authorizer: { jwt: { claims: { sub: SUB, email: 'owner@example.com', token_use: 'id' } } } } : {}),
  },
});

/** A fake connection: the identity lookup answers, a SQL 187 call answers `answer` (or throws it). */
const fakeClient = (answer) => {
  const queries = [];
  return {
    queries,
    connected: false,
    async connect() { this.connected = true; },
    end: async () => {},
    query: async (sql, params) => {
      queries.push({ sql: String(sql), params });
      if (params && params[0] === SUB) return { rows: [{ application_user_id: APP_ID, cognito_sub: SUB, email: 'owner@example.com', status: 'active' }] };
      if (PARTNER_SQLS.includes(String(sql))) {
        const value = typeof answer === 'function' ? answer(params, String(sql)) : answer;
        if (value instanceof Error) throw value;
        return { rows: [{ result: value }] };
      }
      return { rows: [] };
    },
  };
};
const deps = (client, extra = {}) => ({
  enforceLoginMfa: async () => null,
  loadDatabaseCredentials: async () => ({ username: 'checksops', password: 'unit-test-only', host: 'db.example.internal', database: 'checksops' }),
  createClient: () => client,
  ...extra,
});
const sqlError = (message, code) => Object.assign(new Error(message), { code });
const partnerCalls = (client) => client.queries.filter((q) => PARTNER_SQLS.includes(q.sql));

const captureLogs = async (fn) => {
  const lines = [];
  const orig = { error: console.error, log: console.log, warn: console.warn };
  console.error = (...a) => lines.push(a.join(' '));
  console.log = (...a) => lines.push(a.join(' '));
  console.warn = (...a) => lines.push(a.join(' '));
  try {
    return { result: await fn(), lines };
  } finally {
    Object.assign(console, orig);
  }
};

const CREATE_BODY = { action: 'create', tenant_id: TENANT, acting_user_id: MEMBER, partner: 'ClaimTitan', label: ' ClaimTitan production ', webhook_url: 'https://hooks.example.com/checksops' };
const createdAnswer = (params) => ({
  ok: true, connection_id: CONNECTION, tenant_id: params[0], partner: params[2], label: params[3], key_id: params[4],
  webhook_url: params[6], webhook_secret_version: 1, acting_user_id: params[1],
});

test('routing: partner-api-connections is a Class A name, dispatched to its handler; the module only reaches the database through the sign-in', async () => {
  assert.equal(PARTNER_CONNECTIONS_ROUTE, 'partner-api-connections');
  assert.ok(CLASS_A_FUNCTIONS.has(PARTNER_CONNECTIONS_ROUTE));
  const appServices = read('aws/functions/api/app-services.mjs');
  assert.match(appServices, /^import \{ handlePartnerConnections \} from '\.\/partner-connections\.mjs';$/m);
  assert.match(appServices, /^ {2}'partner-api-connections',$/m);
  assert.match(appServices, /case 'partner-api-connections':\n\s+return handlePartnerConnections\(event\);/);
  // Unauthenticated through the dispatcher: answered by the route (401), not the provider stub.
  const answer = await handleAppServiceRequest(event({ action: 'list' }, { signedIn: false }), ROUTE_PATH, 'POST');
  assert.equal(answer.statusCode, 401, JSON.stringify(answer));
  assert.equal(answer.ok, false);
  const src = read('aws/functions/api/partner-connections.mjs');
  assert.deepEqual([...src.matchAll(/^import .* from '([^']+)';$/gm)].map((m) => m[1]), ['node:crypto', './data.mjs']);
  // The sender and the secrets reader are loaded on demand, whole-module, for the webhook_secret action only; a package
  // without the sender is handled (ERR_MODULE_NOT_FOUND), so the other actions never depend on it.
  assert.deepEqual([...src.matchAll(/await import\('([^']+)'\)/g)].map((m) => m[1]), ['./partner-webhook-sender.mjs', './secrets.mjs']);
  assert.doesNotMatch(src, /\}\s*=\s*await\s+import\(/);
  assert.match(src, /ERR_MODULE_NOT_FOUND/);
  const code = src.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, '');
  // No table is touched directly, nothing is fetched, and the only randomness is the system's.
  assert.doesNotMatch(code, /fetch\(|partner_api_connections|\bINSERT\b|\bUPDATE\b|\bDELETE\b|Math\.random/);
  assert.match(code, /randomBytes/);
  // No generic route can call the DEFINER functions.
  for (const rel of ['aws/functions/api/data.mjs', 'aws/functions/api/workflow-rpc.mjs']) {
    assert.doesNotMatch(read(rel), /aws_partner_api_(create_connection|set_webhook|revoke_connection|list_connections)/, rel);
  }
  // The partner API's key routes do not answer this name, and this route is not under /partner/v1.
  assert.doesNotMatch(ROUTE_PATH, /^\/partner\/v1/);
});

test('a sign-in is required: no token answers 401 and no database connection is made', async () => {
  const client = fakeClient([]);
  const result = await handlePartnerConnections(event({ action: 'list' }, { signedIn: false }), deps(client));
  assert.equal(result.statusCode, 401);
  assert.equal(client.connected, false);
  assert.equal(client.queries.length, 0);
});

test('validation: the action and every field are checked before the database, with SQL 187\'s own rules', async () => {
  assert.deepEqual(PARTNER_CONNECTION_ACTIONS, ['list', 'create', 'set_webhook', 'revoke', 'webhook_secret']);
  const bad = [
    [{}, 'invalid_action'],
    [{ action: 'delete' }, 'invalid_action'],
    [{ action: 'list', tenant_id: 'nope' }, 'invalid_tenant_id'],
    [{ ...CREATE_BODY, tenant_id: undefined }, 'invalid_tenant_id'],
    [{ ...CREATE_BODY, acting_user_id: 'x' }, 'invalid_acting_user_id'],
    [{ ...CREATE_BODY, partner: '1claim' }, 'invalid_partner'],
    [{ ...CREATE_BODY, partner: 'a' }, 'invalid_partner'],
    [{ ...CREATE_BODY, partner: 'claim titan' }, 'invalid_partner'],
    [{ ...CREATE_BODY, label: '  ' }, 'invalid_label'],
    [{ ...CREATE_BODY, label: 'x'.repeat(121) }, 'invalid_label'],
    [{ ...CREATE_BODY, webhook_url: 'http://hooks.example.com/a' }, 'invalid_webhook_url'],
    [{ ...CREATE_BODY, webhook_url: 'https://hooks.example.com/a b' }, 'invalid_webhook_url'],
    [{ ...CREATE_BODY, webhook_url: `https://h.example.com/${'a'.repeat(2000)}` }, 'invalid_webhook_url'],
    ...['true', 1, 0, '', {}].map((value) => [{ ...CREATE_BODY, company_access: value }, 'invalid_company_access']),
    [{ action: 'revoke' }, 'invalid_connection_id'],
    [{ action: 'webhook_secret' }, 'invalid_connection_id'],
    [{ action: 'webhook_secret', connection_id: 'nope' }, 'invalid_connection_id'],
    [{ action: 'set_webhook', connection_id: CONNECTION }, 'invalid_webhook_url'],
    [{ action: 'set_webhook', connection_id: CONNECTION, webhook_url: 'ftp://x' }, 'invalid_webhook_url'],
  ];
  for (const [body, error] of bad) {
    assert.equal(parsePartnerConnectionRequest(body).error, error, JSON.stringify(body));
    const client = fakeClient([]);
    const result = await handlePartnerConnections(event(body), deps(client));
    assert.equal(result.statusCode, 400, JSON.stringify(body));
    assert.equal(result.error, error);
    assert.equal(client.connected, false, JSON.stringify(body));
  }
  assert.deepEqual(parsePartnerConnectionRequest({ action: 'list' }), { action: 'list', tenantId: null });
  assert.deepEqual(parsePartnerConnectionRequest({ action: 'list', tenant_id: TENANT.toUpperCase() }), { action: 'list', tenantId: TENANT });
  assert.deepEqual(parsePartnerConnectionRequest(CREATE_BODY), {
    action: 'create', tenantId: TENANT, actingUserId: MEMBER, partner: 'claimtitan', label: 'ClaimTitan production', webhookUrl: 'https://hooks.example.com/checksops', companyAccess: false,
  });
  assert.equal(parsePartnerConnectionRequest({ ...CREATE_BODY, company_access: null }).companyAccess, false);
  assert.equal(parsePartnerConnectionRequest({ ...CREATE_BODY, company_access: true }).companyAccess, true);
  assert.equal(parsePartnerConnectionRequest({ ...CREATE_BODY, webhook_url: undefined }).webhookUrl, null);
  assert.deepEqual(parsePartnerConnectionRequest({ action: 'set_webhook', connection_id: CONNECTION, webhook_url: null }), { action: 'set_webhook', connectionId: CONNECTION, webhookUrl: null });
  assert.deepEqual(parsePartnerConnectionRequest({ action: 'revoke', connection_id: CONNECTION }), { action: 'revoke', connectionId: CONNECTION });
  assert.deepEqual(parsePartnerConnectionRequest({ action: 'webhook_secret', connection_id: CONNECTION.toUpperCase() }), { action: 'webhook_secret', connectionId: CONNECTION });
});

test('the key: letters and digits from the system random source, in the form the partner API accepts; only its id and hash are for storing', () => {
  const key = generatePartnerKey();
  const match = key.apiKey.match(PARTNER_API_KEY_RE);
  assert.ok(match, 'the partner API accepts the generated key');
  assert.equal(match[1], key.keyId);
  assert.equal(key.keyId.length, PARTNER_KEY_ID_LENGTH);
  assert.equal(match[2].length, PARTNER_KEY_SECRET_LENGTH);
  assert.match(key.keyId, /^[A-Za-z0-9]{16,40}$/);
  assert.match(key.keyHash, /^[0-9a-f]{64}$/);
  // What the partner API derives from the header is exactly what was stored.
  assert.deepEqual(partnerKeyFromEvent({ headers: { Authorization: `Bearer ${key.apiKey}` } }), { keyId: key.keyId, keyHash: key.keyHash });
  assert.notEqual(generatePartnerKey().apiKey, key.apiKey);
  // Bytes that would favour some characters (248 to 255, with 62 characters) are thrown away, not wrapped.
  let call = 0;
  const bytes = (n) => { call += 1; return Buffer.from(Array.from({ length: n }, (_, i) => (call === 1 ? 250 : i))); };
  assert.equal(randomAlphanumeric(5, bytes), 'ABCDE');
  assert.equal(call, 2);
  // 61 is the last character; 62 and 247 are kept and wrap evenly (62 -> A, 247 = 3 * 62 + 61 -> 9).
  assert.equal(randomAlphanumeric(3, () => Buffer.from([61, 62, 247, 248, 0, 0])), '9A9');
});

test('create: one SQL 187 call as the verified sign-in with the key id and hash, committed; the key is answered once and never sent to the database', async () => {
  const fixed = { keyId: 'K'.repeat(24), keyHash: 'a'.repeat(64), apiKey: `cops_${'K'.repeat(24)}_${'s'.repeat(48)}` };
  const client = fakeClient(createdAnswer);
  const { result, lines } = await captureLogs(() => handlePartnerConnections(event({ ...CREATE_BODY, user_id: MEMBER }), deps(client, { generateKey: () => fixed })));
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.statusCode, 201);
  assert.equal(result.api_key, fixed.apiKey);
  assert.equal(result.api_key_shown_once, true);
  assert.deepEqual(result.connection, {
    connection_id: CONNECTION, tenant_id: TENANT, partner: 'claimtitan', label: 'ClaimTitan production', key_id: fixed.keyId,
    webhook_url: 'https://hooks.example.com/checksops', webhook_secret_version: 1, acting_user_id: MEMBER, company_access: false,
  });
  // The actor is the mapped application user from the Cognito token, never a body or header id.
  const guc = client.queries.find((q) => /set_config/.test(q.sql) && q.params?.[0] === 'request.app_user_id');
  assert.equal(guc.params[1], APP_ID);
  assert.deepEqual(partnerCalls(client).map((q) => [q.sql, q.params]), [[PARTNER_CREATE_SQL, [TENANT, MEMBER, 'claimtitan', 'ClaimTitan production', fixed.keyId, fixed.keyHash, 'https://hooks.example.com/checksops']]]);
  const sqls = client.queries.map((q) => q.sql);
  assert.ok(sqls.indexOf('SET TRANSACTION READ WRITE') < sqls.indexOf(PARTNER_CREATE_SQL));
  assert.ok(sqls.indexOf(guc.sql) < sqls.indexOf(PARTNER_CREATE_SQL));
  assert.equal(sqls.at(-1), 'COMMIT');
  // The secret is in the answer only: in no statement, no parameter and no log line.
  const secret = 's'.repeat(48);
  assert.equal(JSON.stringify(client.queries).includes(secret), false);
  assert.equal(lines.join('\n').includes(secret), false);
  assert.equal(JSON.stringify({ ...result, api_key: undefined }).includes(secret), false);
  // With the real generator: the stored id and hash are the ones the partner API derives from the answered key.
  const live = fakeClient(createdAnswer);
  const made = await handlePartnerConnections(event(CREATE_BODY), deps(live));
  const [, keyId, madeSecret] = made.api_key.match(PARTNER_API_KEY_RE);
  const params = partnerCalls(live)[0].params;
  assert.equal(params[4], keyId);
  // What the partner API derives from the answered key (its id and the SHA-256 of its secret) is exactly what was stored.
  assert.deepEqual(partnerKeyFromEvent({ headers: { authorization: `Bearer ${made.api_key}` } }), { keyId: params[4], keyHash: params[5] });
  assert.equal(JSON.stringify(live.queries).includes(madeSecret), false);
});

test('create with company_access: the key is created and given its company in one transaction; any failure of the second call creates nothing and answers no key', async () => {
  const body = { ...CREATE_BODY, company_access: true };
  const scoped = (second) => (params, sql) => (sql === PARTNER_COMPANY_ACCESS_SQL ? second : createdAnswer(params));
  const client = fakeClient(scoped({ ok: true, connection_id: CONNECTION, tenant_id: TENANT, company_scope: true }));
  const result = await handlePartnerConnections(event(body), deps(client));
  assert.deepEqual([result.ok, result.statusCode, result.connection.company_access], [true, 201, true]);
  assert.match(result.api_key, PARTNER_API_KEY_RE);
  assert.deepEqual(partnerCalls(client).map((q) => q.sql), [PARTNER_CREATE_SQL, PARTNER_COMPANY_ACCESS_SQL]);
  assert.deepEqual(partnerCalls(client)[1].params, [CONNECTION]);
  const sqls = client.queries.map((q) => q.sql);
  assert.deepEqual([sqls.filter((sql) => sql === 'COMMIT').length, sqls.at(-1)], [1, 'COMMIT']);

  for (const [second, status, name] of [
    [sqlError('function public.aws_partner_api_enable_company_scope(uuid) does not exist', '42883'), 503, 'company_access_unavailable'],
    [sqlError('not_authorized', '42501'), 403, 'not_authorized'],
    [sqlError('connection_not_found', 'P0002'), 404, 'connection_not_found'],
    [sqlError('something else', 'XX000'), 500, 'partner_connection_failed'],
    [null, 500, 'partner_connection_failed'],
    [{ ok: true }, 500, 'partner_connection_failed'],
  ]) {
    const failing = fakeClient(scoped(second));
    const { result: refused, lines } = await captureLogs(() => handlePartnerConnections(event(body), deps(failing)));
    assert.deepEqual([refused.ok, refused.statusCode, refused.error, refused.api_key], [false, status, name, undefined]);
    const ran = failing.queries.map((q) => q.sql);
    assert.deepEqual([ran.includes('COMMIT'), ran.at(-1)], [false, 'ROLLBACK'], name);
    assert.ok(lines.some((line) => line.includes('partner_api_connection_failed')));
    assert.equal(lines.some((line) => /cops_/.test(line)), false);
  }
});

test('list, set_webhook and revoke: one call each with its parameters; list commits nothing', async () => {
  const rows = [{ connection_id: CONNECTION, tenant_id: TENANT, partner: 'claimtitan', status: 'active' }];
  const listing = fakeClient(rows);
  const listed = await handlePartnerConnections(event({ action: 'list', tenant_id: TENANT }), deps(listing));
  assert.deepEqual([listed.ok, listed.statusCode, listed.connections], [true, 200, rows]);
  assert.deepEqual(partnerCalls(listing).map((q) => [q.sql, q.params]), [[PARTNER_LIST_SQL, [TENANT]]]);
  assert.equal(listing.queries.some((q) => q.sql === 'COMMIT' || q.sql === 'SET TRANSACTION READ WRITE'), false);
  const all = fakeClient([]);
  await handlePartnerConnections(event({ action: 'list' }), deps(all));
  assert.deepEqual(partnerCalls(all)[0].params, [null]);

  const hook = fakeClient({ ok: true, connection_id: CONNECTION, webhook_url: null, changed: true });
  const cleared = await handlePartnerConnections(event({ action: 'set_webhook', connection_id: CONNECTION, webhook_url: null }), deps(hook));
  assert.deepEqual([cleared.ok, cleared.statusCode, cleared.connection_id, cleared.webhook_url, cleared.changed], [true, 200, CONNECTION, null, true]);
  assert.deepEqual(partnerCalls(hook).map((q) => [q.sql, q.params]), [[PARTNER_SET_WEBHOOK_SQL, [CONNECTION, null]]]);
  assert.equal(hook.queries.at(-1).sql, 'COMMIT');

  const revoke = fakeClient({ ok: true, connection_id: CONNECTION, changed: true });
  const revoked = await handlePartnerConnections(event({ action: 'revoke', connection_id: CONNECTION }), deps(revoke));
  assert.deepEqual([revoked.ok, revoked.statusCode, revoked.connection_id, revoked.changed], [true, 200, CONNECTION, true]);
  assert.deepEqual(partnerCalls(revoke).map((q) => [q.sql, q.params]), [[PARTNER_REVOKE_SQL, [CONNECTION]]]);
  assert.equal(revoke.queries.at(-1).sql, 'COMMIT');
  assert.equal(PARTNER_CREATE_SQL, 'SELECT public.aws_partner_api_create_connection($1::uuid, $2::uuid, $3::text, $4::text, $5::text, $6::text, $7::text) AS result');
});

test('webhook_secret: the platform owner (SQL 187\'s list) is shown the secret the sender signs with, for an active connection only; nothing is written and the secret is never logged', async () => {
  const SIGNING_KEY = 'unit-test-signing-key-0123456789abcdef-0123456789abcdef';
  const row = { connection_id: CONNECTION, tenant_id: TENANT, partner: 'claimtitan', status: 'active', webhook_url: 'https://hooks.example.com/checksops', webhook_secret_version: 3 };
  const signing = { loadWebhookSigning: async () => ({ ok: true, derive: (id, version) => connectionSigningSecret(SIGNING_KEY, id, version) }) };
  const body = { action: 'webhook_secret', connection_id: CONNECTION };

  const client = fakeClient([{ ...row, connection_id: '44444444-4444-4444-8444-444444444444' }, row]);
  const { result, lines } = await captureLogs(() => handlePartnerConnections(event(body), deps(client, signing)));
  const expected = connectionSigningSecret(SIGNING_KEY, CONNECTION, 3);
  assert.match(expected, /^whsec_[A-Za-z0-9_-]{43}$/);
  assert.deepEqual(
    [result.ok, result.statusCode, result.connection_id, result.webhook_secret, result.webhook_secret_version, result.webhook_url],
    [true, 200, CONNECTION, expected, 3, row.webhook_url],
  );
  // One read, of every connection (the platform owner check is the list function's own), and no write.
  assert.deepEqual(partnerCalls(client).map((q) => [q.sql, q.params]), [[PARTNER_LIST_SQL, [null]]]);
  assert.equal(client.queries.some((q) => q.sql === 'COMMIT' || q.sql === 'SET TRANSACTION READ WRITE'), false);
  assert.equal(lines.join('\n').includes(expected), false);
  assert.equal(JSON.stringify(result).includes(SIGNING_KEY), false);
  // Another version or another connection is another secret.
  assert.notEqual(connectionSigningSecret(SIGNING_KEY, CONNECTION, 4), expected);

  // Not the platform owner: SQL 187 refuses the list, and no signing key is read.
  let loaded = 0;
  const counting = { loadWebhookSigning: async () => { loaded += 1; return signing.loadWebhookSigning(); } };
  const refused = await handlePartnerConnections(event(body), deps(fakeClient(sqlError('platform owner required', '42501')), counting));
  assert.equal(refused.statusCode, 403);
  assert.equal(refused.webhook_secret, undefined);
  // Unknown and revoked connections: no key is read either.
  const missing = await handlePartnerConnections(event(body), deps(fakeClient([]), counting));
  assert.deepEqual([missing.statusCode, missing.error], [404, 'connection_not_found']);
  const revoked = await handlePartnerConnections(event(body), deps(fakeClient([{ ...row, status: 'revoked' }]), counting));
  assert.deepEqual([revoked.statusCode, revoked.error], [400, 'connection_revoked']);
  assert.equal(loaded, 0);

  // The signing key is not available (no secret, no sender in the package, flag unset): 503, with the reason only in the log.
  for (const error of ['partner_webhook_not_configured', 'partner_webhook_sender_not_installed', 'partner_webhook_secret_unavailable']) {
    const { result: unavailable, lines: logged } = await captureLogs(() => handlePartnerConnections(event(body), deps(fakeClient([row]), { loadWebhookSigning: async () => ({ ok: false, error }) })));
    assert.deepEqual([unavailable.ok, unavailable.statusCode, unavailable.error], [false, 503, 'partner_webhook_unavailable'], error);
    assert.equal(unavailable.webhook_secret, undefined, error);
    assert.equal(JSON.stringify(unavailable).includes(error), false, error);
    assert.ok(logged.join('\n').includes(error), error);
  }
});

test('loadPartnerWebhookSigning: no environment name means not configured, and the secret is read from the sender\'s own secret id', async () => {
  const saved = process.env.AWS_PARTNER_WEBHOOK_ENVIRONMENT;
  try {
    delete process.env.AWS_PARTNER_WEBHOOK_ENVIRONMENT;
    assert.deepEqual(await loadPartnerWebhookSigning(), { ok: false, error: 'partner_webhook_not_configured' });
    process.env.AWS_PARTNER_WEBHOOK_ENVIRONMENT = 'somewhere-else';
    assert.deepEqual(await loadPartnerWebhookSigning(), { ok: false, error: 'partner_webhook_not_configured' });
  } finally {
    if (saved === undefined) delete process.env.AWS_PARTNER_WEBHOOK_ENVIRONMENT;
    else process.env.AWS_PARTNER_WEBHOOK_ENVIRONMENT = saved;
  }
});

test('errors: 42501 -> 403, SQL 187\'s named refusals -> 400 or 404, a missing function -> 503, anything else -> 500 without details; each rolls back and no key is answered', async () => {
  const cases = [
    [sqlError('not_authorized', '42501'), 403, 'not_authorized'],
    [sqlError('invalid_acting_user', '22023'), 400, 'invalid_acting_user'],
    [sqlError('too_many_connections', '22023'), 400, 'too_many_connections'],
    [sqlError('something else entirely: SELECT secret', '22023'), 400, 'invalid_request'],
    [sqlError('tenant_not_found', 'P0002'), 404, 'tenant_not_found'],
    [sqlError('duplicate key value violates unique constraint "partner_api_connections_key_id_key"', '23505'), 409, 'conflict'],
    [sqlError('function public.aws_partner_api_create_connection does not exist', '42883'), 503, 'partner_api_unavailable'],
    [sqlError('relation "x" does not exist at character 15', '42P01'), 500, 'partner_connection_failed'],
  ];
  for (const [error, status, name] of cases) {
    const client = fakeClient(error);
    const { result, lines } = await captureLogs(() => handlePartnerConnections(event(CREATE_BODY), deps(client)));
    assert.equal(result.ok, false);
    assert.equal(result.statusCode, status, error.message);
    assert.equal(result.error, name);
    assert.equal(result.api_key, undefined);
    assert.equal(/SELECT|relation|constraint|does not exist/.test(result.message), false, result.message);
    assert.equal(client.queries.some((q) => q.sql === 'COMMIT'), false, error.message);
    assert.ok(lines.some((line) => line.includes('partner_api_connection_failed')));
    assert.equal(lines.some((line) => /cops_/.test(line)), false);
  }
  assert.equal(mapPartnerConnectionSqlError(sqlError('connection_not_found', 'P0002'), {}).error, 'connection_not_found');
  assert.equal(mapPartnerConnectionSqlError(sqlError('connection_revoked', '22023'), {}).error, 'connection_revoked');
  // A call that answers without ok is a failure, not a created connection.
  const empty = fakeClient(null);
  const { result } = await captureLogs(() => handlePartnerConnections(event(CREATE_BODY), deps(empty)));
  assert.deepEqual([result.ok, result.statusCode, result.api_key], [false, 500, undefined]);
});
