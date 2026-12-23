/**
 * ClaimTitan connection (aws/functions/api/claimtitan.mjs, route claimtitan-connection): a company member connects
 * one ClaimTitan team with a ClaimTitan user's email and password, previews ClaimTitan's open claims against the
 * company's claims, and links the exact claim-number matches (or one claim by hand). Owner 2026-12-19: "start the
 * ClaimTitan API routes PR". ClaimTitan, Secrets Manager and SQL 202's tables are all faked here: no network.
 *
 * The rules checked: the password is never stored or returned, the token never leaves the company's secret, only
 * members act, a 401 marks the connection needs_reconnect and stops, and nothing creates a claim.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import {
  CLAIMTITAN_ACTIONS,
  CLAIMTITAN_CANDIDATES_SQL,
  CLAIMTITAN_CONNECTION_SQL,
  CLAIMTITAN_DISCONNECT_SQL,
  CLAIMTITAN_ENVIRONMENTS,
  CLAIMTITAN_FUNCTION,
  CLAIMTITAN_LINK_COUNTS_SQL,
  CLAIMTITAN_LINK_RECORD_SQL,
  CLAIMTITAN_LINKS_SQL,
  CLAIMTITAN_OPEN_CONNECTIONS_SQL,
  CLAIMTITAN_PAGE_BUDGET,
  CLAIMTITAN_PENDING_TTL_SECONDS,
  CLAIMTITAN_REFRESH_RESULT_SQL,
  CLAIMTITAN_NOTES_STATUS_SQL,
  CLAIMTITAN_SAVE_SQL,
  CLAIMTITAN_SET_NOTES_SQL,
  CLAIMTITAN_WRITE_ACTIONS,
  claimTitanActionWrites,
  claimTitanConfig,
  claimTitanTenantSecretName,
  classifyClaimTitanClaims,
  mapClaimTitanSqlError,
  normalizeClaimNumber,
  runClaimTitanConnection,
} from '../functions/api/claimtitan.mjs';
import { CLASS_A_FUNCTIONS } from '../functions/api/app-services.mjs';

const read = (p) => readFileSync(new URL(`../../${p}`, import.meta.url), 'utf8');

const TENANT = '33333333-3333-4333-8333-333333333333';
const USER = '44444444-4444-4444-8444-444444444444';
const OTHER_USER = '77777777-7777-4777-8777-777777777777';
const CLAIM_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';
const CLAIM_B1 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1';
const CLAIM_B2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2';
const CLAIM_L = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1';
const CLAIM_OTHER_CO = 'dddddddd-dddd-4ddd-8ddd-ddddddddddd1';
const NOW = Date.parse('2026-12-19T20:00:00Z');
const BASE = 'https://claimtitan.com/api/v1';
const SECRET = `checksops/staging/claimtitan-tenant/${TENANT}`;
const PASSWORD = 'pw-Do-Not-Store-9f31';
const EMAIL = 'integration@example.com';
const TOKEN = '42|ct-token-abcdef0123456789';
const SPOOF = [];

// ---------------------------------------------------------------- fakes

/** An in-memory SQL 202: connections, links and the company's claims, answering the route's exact SQL. */
const fakeDb = ({ member = true, notReady = false, notesNotReady = false, connections = [], links = [], claims = [], outbox = [] } = {}) => {
  const db = { connections: connections.map((c) => ({ ...c })), links: links.map((l) => ({ ...l })), claims, outbox: outbox.map((o) => ({ ...o })), calls: [] };
  let nextId = 1;
  const norm = (n) => normalizeClaimNumber(n || '');
  const ownClaim = (id) => db.claims.find((c) => c.id === id && c.org_id === TENANT);
  db.query = async (sql, params = []) => {
    const text = String(sql);
    db.calls.push({ text, params });
    if (/^(SAVEPOINT|RELEASE SAVEPOINT|ROLLBACK TO SAVEPOINT) /.test(text)) return { rows: [] };
    if (text.includes('FROM public.tenant_users')) return { rows: member && params[0] === TENANT && params[1] === USER ? [{ role: 'member' }] : (member && params[1] === OTHER_USER ? [{ role: 'member' }] : []) };
    if (text.includes('is_master_owner')) return { rows: [{ is_master: false }] };
    if (notReady) throw Object.assign(new Error('function does not exist'), { code: '42883' });
    if (text === CLAIMTITAN_CONNECTION_SQL) {
      const rows = db.connections.filter((c) => c.tenant_id === params[0])
        .sort((a, b) => Number(b.status !== 'disconnected') - Number(a.status !== 'disconnected') || String(b.connected_at).localeCompare(String(a.connected_at)));
      return { rows: rows.slice(0, 1).map((row) => ({ row: { ...row } })) };
    }
    if (text === CLAIMTITAN_OPEN_CONNECTIONS_SQL) {
      return { rows: db.connections.filter((c) => c.tenant_id === params[0] && c.status !== 'disconnected').map((c) => ({ id: c.id })) };
    }
    if (text === CLAIMTITAN_LINK_COUNTS_SQL) {
      const mine = db.links.filter((l) => l.connection_id === params[0]);
      return { rows: [{ linked: mine.length, stale: mine.filter((l) => l.stale).length }] };
    }
    if (text === CLAIMTITAN_NOTES_STATUS_SQL) {
      if (notesNotReady) throw Object.assign(new Error('relation "public.claimtitan_note_outbox" does not exist'), { code: '42P01' });
      const mine = db.outbox.filter((o) => o.connection_id === params[0]);
      const sent = mine.filter((o) => o.status === 'sent');
      const week = NOW - 7 * 24 * 3600 * 1000;
      const failures = mine.filter((o) => ['failed', 'stale_link'].includes(o.status) && o.finished_at)
        .sort((a, b) => String(b.finished_at).localeCompare(String(a.finished_at)));
      const f = failures[0];
      return { rows: [{
        sent_7d: sent.filter((o) => Date.parse(o.sent_at) > week).length,
        last_sent_at: sent.map((o) => o.sent_at).sort().pop() ?? null,
        last_failure: f ? { at: f.finished_at, status_code: f.last_status_code ?? null, error: f.last_error ?? null, milestone: f.milestone } : null,
      }] };
    }
    if (text === CLAIMTITAN_SET_NOTES_SQL) {
      const [tenantId, connectionId, enabled, userId] = params;
      if (userId !== USER && userId !== OTHER_USER) throw new Error('claimtitan_forbidden');
      if (typeof enabled !== 'boolean') throw new Error('claimtitan_invalid: enabled');
      const row = db.connections.find((c) => c.id === connectionId && c.tenant_id === tenantId && c.status !== 'disconnected');
      if (row) {
        row.notes_enabled = enabled;
        if (!enabled) for (const o of db.outbox) if (o.connection_id === connectionId && o.status === 'pending') o.status = 'switched_off';
      }
      return { rows: [{ found: Boolean(row) }] };
    }
    if (text === CLAIMTITAN_LINKS_SQL) {
      return { rows: db.links.filter((l) => l.connection_id === params[0]).map((l) => ({ ct_claim_id: String(l.ct_claim_id), claim_id: l.claim_id, match_method: l.match_method, stale: l.stale })) };
    }
    if (text === CLAIMTITAN_CANDIDATES_SQL) {
      return { rows: db.claims.filter((c) => c.org_id === params[0] && params[1].includes(norm(c.claim_number))).map((c) => ({ id: c.id, claim_number: c.claim_number, normalized: norm(c.claim_number) })) };
    }
    if (text === CLAIMTITAN_SAVE_SQL) {
      const [tenantId, teamId, teamName, ctUserId, ctEmail, userId] = params;
      if (userId !== USER && userId !== OTHER_USER) throw new Error('claimtitan_forbidden');
      let row = db.connections.find((c) => c.tenant_id === tenantId && c.team_id === teamId);
      const reconnected = Boolean(row);
      if (!row) {
        row = { id: `conn-${nextId++}`, tenant_id: tenantId, team_id: teamId };
        db.connections.push(row);
      }
      Object.assign(row, { team_name: teamName, ct_user_id: ctUserId, ct_user_email: ctEmail, status: 'active', connected_by: userId, connected_at: new Date(NOW).toISOString(), disconnected_at: null, last_error_code: null });
      return { rows: [{ result: { connection: { ...row }, reconnected } }] };
    }
    if (text === CLAIMTITAN_DISCONNECT_SQL) {
      const row = db.connections.find((c) => c.id === params[1] && c.tenant_id === params[0] && c.status !== 'disconnected');
      if (row) Object.assign(row, { status: 'disconnected', disconnected_by: params[2], disconnected_at: new Date(NOW).toISOString() });
      return { rows: [{ disconnected: Boolean(row) }] };
    }
    if (text === CLAIMTITAN_REFRESH_RESULT_SQL) {
      const row = db.connections.find((c) => c.id === params[0]);
      if (params[1] === 'unauthorized') Object.assign(row, { status: 'needs_reconnect', last_error_code: params[3] });
      return { rows: [{ status: row.status }] };
    }
    if (text === CLAIMTITAN_LINK_RECORD_SQL) {
      const [connectionId, ctClaimId, claimId, method, , userId] = params;
      const conn = db.connections.find((c) => c.id === connectionId);
      if (method === 'manual' && userId !== USER) throw new Error('claimtitan_forbidden');
      if (method !== 'manual' && userId !== null) throw new Error('claimtitan_invalid: user_id');
      if (!conn || conn.status !== 'active') throw new Error('claimtitan_connection_not_active');
      if (!ownClaim(claimId)) throw new Error('claimtitan_claim_not_found');
      const existing = db.links.find((l) => l.connection_id === connectionId && l.ct_claim_id === ctClaimId);
      if (existing && existing.claim_id !== claimId && method !== 'manual') throw new Error('claimtitan_link_conflict');
      if (db.links.some((l) => l.connection_id === connectionId && l.claim_id === claimId && l.ct_claim_id !== ctClaimId)) {
        throw new Error('claimtitan_link_claim_taken');
      }
      if (existing) Object.assign(existing, { claim_id: claimId, match_method: method });
      else db.links.push({ connection_id: connectionId, ct_claim_id: ctClaimId, claim_id: claimId, match_method: method, stale: false, linked_by: method === 'manual' ? userId : null });
      return { rows: [{ result: { link: { ct_claim_id: ctClaimId, claim_id: claimId }, created: !existing } }] };
    }
    throw new Error(`unexpected query: ${text}`);
  };
  return db;
};

/** A fake Secrets Manager: a map of secret name -> SecretString, recording every command. */
const fakeSm = (initial = {}) => {
  const store = new Map(Object.entries(initial).map(([k, v]) => [k, typeof v === 'string' ? v : JSON.stringify(v)]));
  const calls = [];
  const notFound = () => Object.assign(new Error('nf'), { name: 'ResourceNotFoundException' });
  return {
    store,
    calls,
    value: (name = SECRET) => (store.has(name) ? JSON.parse(store.get(name)) : undefined),
    send: async (cmd) => {
      const kind = cmd.constructor.name;
      const input = cmd.input;
      calls.push({ kind, input });
      if (kind === 'GetSecretValueCommand') {
        if (!store.has(input.SecretId)) throw notFound();
        return { SecretString: store.get(input.SecretId) };
      }
      if (kind === 'PutSecretValueCommand') {
        if (!store.has(input.SecretId)) throw notFound();
        store.set(input.SecretId, input.SecretString);
        return {};
      }
      if (kind === 'CreateSecretCommand') {
        if (store.has(input.Name)) throw Object.assign(new Error('exists'), { name: 'ResourceExistsException' });
        store.set(input.Name, input.SecretString);
        return {};
      }
      throw new Error(`unexpected command ${kind}`);
    },
  };
};

const reply = (status, body, headers = {}) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => body,
  headers: { get: (name) => headers[String(name).toLowerCase()] ?? null },
});

/** A fake fetch keyed by "METHOD path-without-query"; records each request. */
const fakeFetch = (routes) => {
  const requests = [];
  const fn = async (url, init = {}) => {
    const method = (init.method || 'GET').toUpperCase();
    const full = String(url);
    assert.ok(full.startsWith(BASE), `request outside ClaimTitan's API: ${full}`);
    const path = full.slice(BASE.length).split('?')[0];
    requests.push({ method, url: full, path, init, body: init.body ? JSON.parse(init.body) : undefined });
    const handler = routes[`${method} ${path}`];
    if (!handler) throw new Error(`unexpected request ${method} ${full}`);
    return typeof handler === 'function' ? handler(full, init) : handler;
  };
  fn.requests = requests;
  return fn;
};

const USER_BODY = { id: 501, name: 'Int', last_name: 'User', full_name: 'Int User', email: EMAIL, team: { id: 9, name: 'Acme Roofing' } };
const loginOk = reply(200, { data: { token: TOKEN, token_type: 'Bearer', user: USER_BODY } });
const oneTeam = reply(200, { data: [{ id: 9, name: 'Acme Roofing', phone: '555', email: 'office@acme.test', add_ons: [] }] });
const twoTeams = reply(200, { data: [{ id: 9, name: 'Acme Roofing' }, { id: 12, name: 'Acme Storm' }] });
const logoutOk = reply(200, { message: 'Token revoked.' });

const ctClaim = (id, claimNumber, extra = {}) => ({
  id, claim_number: claimNumber, job_number: `J-${id}`, job_name: `Job ${id}`, status: 'active', is_active: true,
  address: { id: 1, street: '1 Main', city: 'Tulsa', state: 'OK', zip: '74101' },
  policyholder: { id: 2, first_name: 'Pat', last_name: 'Lee', email: 'pat@example.com', phone: '555-0100' },
  updated_at: '2026-12-19T15:00:00.000000Z', ...extra,
});

const activeConnection = (extra = {}) => ({
  id: 'conn-active', tenant_id: TENANT, team_id: 9, team_name: 'Acme Roofing', ct_user_id: 501, ct_user_email: EMAIL,
  status: 'active', connected_at: '2026-12-19T19:00:00.000Z', ...extra,
});
const connectedSecret = () => ({
  [SECRET]: { token: TOKEN, team_id: 9, team_name: 'Acme Roofing', ct_user_id: 501, ct_user_email: EMAIL, connected_at: '2026-12-19T19:00:00.000Z', connected_by: USER },
});

const run = (body, { db = fakeDb(), sm = fakeSm(), fetch = fakeFetch({}), user = USER, env = 'staging', nowMs = NOW } = {}) => runClaimTitanConnection(
  { client: db, mapping: { application_user_id: user }, body: { tenant_id: TENANT, ...body }, spoof: SPOOF },
  { env, nowMs, secretsManager: sm, fetch },
);

const assertNoSecrets = (value) => {
  const text = JSON.stringify(value);
  assert.ok(!text.includes(TOKEN), 'a reply carries the ClaimTitan token');
  assert.ok(!text.includes(PASSWORD), 'a reply carries the password');
};
const assertPasswordNeverStored = (sm, db) => {
  for (const value of sm.store.values()) assert.ok(!value.includes(PASSWORD), 'the password reached Secrets Manager');
  for (const call of db.calls) assert.ok(!JSON.stringify(call.params).includes(PASSWORD), 'the password reached SQL');
  for (const call of db.calls) assert.ok(!JSON.stringify(call.params).includes(TOKEN), 'the token reached SQL');
};
const writesOf = (db) => db.calls.filter((c) => [CLAIMTITAN_SAVE_SQL, CLAIMTITAN_DISCONNECT_SQL, CLAIMTITAN_REFRESH_RESULT_SQL, CLAIMTITAN_LINK_RECORD_SQL].includes(c.text));

// ---------------------------------------------------------------- registration and config

test('claimtitan-connection is a Class A route dispatched to the ClaimTitan handler', () => {
  assert.equal(CLAIMTITAN_FUNCTION, 'claimtitan-connection');
  assert.ok(CLASS_A_FUNCTIONS.has('claimtitan-connection'));
  const source = read('aws/functions/api/app-services.mjs');
  assert.match(source, /import \{ handleClaimTitanConnection \} from '\.\/claimtitan\.mjs';/);
  assert.match(source, /case 'claimtitan-connection':\n\s+return handleClaimTitanConnection\(event\);/);
});

test('each environment keeps its tokens under its own claimtitan-tenant path (the IAM policy prefix)', () => {
  assert.equal(claimTitanConfig('staging'), CLAIMTITAN_ENVIRONMENTS.staging);
  assert.equal(claimTitanConfig('production'), CLAIMTITAN_ENVIRONMENTS.production);
  // The production API runs with CHECKSOPS_ENV production-prep: it is production, as everywhere else in this API.
  assert.equal(claimTitanConfig('production-prep'), CLAIMTITAN_ENVIRONMENTS.production);
  assert.equal(claimTitanConfig(' Production-Prep '), CLAIMTITAN_ENVIRONMENTS.production);
  assert.equal(claimTitanTenantSecretName(claimTitanConfig('production-prep'), TENANT), `checksops/production/claimtitan-tenant/${TENANT}`);
  assert.equal(claimTitanConfig('dev'), null);
  assert.equal(claimTitanConfig('staging-prep'), null);
  assert.equal(claimTitanConfig(''), null);
  assert.equal(claimTitanTenantSecretName(claimTitanConfig('staging'), TENANT.toUpperCase()), SECRET);
  assert.equal(claimTitanTenantSecretName(claimTitanConfig('production'), TENANT), `checksops/production/claimtitan-tenant/${TENANT}`);
  assert.equal(claimTitanTenantSecretName(claimTitanConfig('staging'), 'not-a-uuid'), null);
  for (const env of ['staging', 'production']) {
    const policy = JSON.parse(read(`ops/claimtitan-tenant-iam/${env}-after.json`));
    const resource = [policy.Statement[0].Resource].flat()[0];
    assert.ok(resource.endsWith(`secret:${CLAIMTITAN_ENVIRONMENTS[env].tenantSecretPrefix}*`), resource);
  }
});

test('an unconfigured environment answers status unavailable and refuses every other action', async () => {
  const fetch = fakeFetch({});
  const status = await run({ action: 'status' }, { env: 'dev', fetch });
  assert.equal(status.ok, true);
  assert.equal(status.available, false);
  const connect = await run({ action: 'connect', email: EMAIL, password: PASSWORD }, { env: 'dev', fetch });
  assert.equal(connect.statusCode, 503);
  assert.equal(connect.error, 'not_configured');
  assert.equal(fetch.requests.length, 0);
});

test('only status and preview run read-only; every other action writes and commits', () => {
  assert.deepEqual([...CLAIMTITAN_WRITE_ACTIONS].sort(), ['connect', 'disconnect', 'import', 'link', 'select_team', 'set_notes']);
  assert.deepEqual(CLAIMTITAN_ACTIONS.filter((a) => !CLAIMTITAN_WRITE_ACTIONS.includes(a)), ['status', 'preview']);
  assert.equal(claimTitanActionWrites({ body: JSON.stringify({ action: 'import' }) }), true);
  assert.equal(claimTitanActionWrites({ body: JSON.stringify({ action: 'preview' }) }), false);
  assert.equal(claimTitanActionWrites({ body: JSON.stringify({ action: 'set_notes' }) }), true);
  assert.equal(claimTitanActionWrites({ body: 'not json' }), false);
});

test('the module never logs: no console call anywhere in it', () => {
  assert.doesNotMatch(read('aws/functions/api/claimtitan.mjs'), /console\./);
  // claimtitan-sync.mjs (2026-12-23): exactly one console reference, the scheduled job's run line, and what it prints is
  // only claimTitanSyncLogLine (an allow-list of counts and codes, checked in claimtitan-refresh.test.mjs). Nothing else in
  // the job logs.
  const job = read('aws/functions/api/claimtitan-sync.mjs');
  assert.deepEqual(job.match(/console\.[a-z]+/g), ['console.log']);
  assert.ok(job.includes("  const log = typeof deps.log === 'function' ? deps.log : console.log;\n  try { log(claimTitanSyncLogLine(result)); }"));
  assert.equal(job.match(/\blog\(/g).length, 1);
});

// ---------------------------------------------------------------- membership

test('a non-member is refused every action before any ClaimTitan call, secret read or SQL 202 query', async () => {
  for (const action of CLAIMTITAN_ACTIONS) {
    const db = fakeDb({ member: false });
    const sm = fakeSm(connectedSecret());
    const fetch = fakeFetch({});
    const out = await run({ action, email: EMAIL, password: PASSWORD }, { db, sm, fetch });
    assert.equal(out.statusCode, 403, action);
    assert.equal(out.error, 'not_member', action);
    assert.equal(fetch.requests.length, 0, action);
    assert.equal(sm.calls.length, 0, action);
    assert.ok(db.calls.every((c) => /tenant_users|is_master_owner/.test(c.text)), action);
  }
});

test('a bad tenant id or action is refused', async () => {
  const badTenant = await runClaimTitanConnection(
    { client: fakeDb(), mapping: { application_user_id: USER }, body: { tenant_id: 'x', action: 'status' }, spoof: SPOOF },
    { env: 'staging' },
  );
  assert.equal(badTenant.error, 'missing_tenant');
  const badAction = await run({ action: 'delete_everything' });
  assert.equal(badAction.statusCode, 400);
  assert.equal(badAction.error, 'invalid_action');
});

// ---------------------------------------------------------------- connect

test('connect with one team: logs in once, saves the token in the secret and the connection in SQL 202, returns no token', async () => {
  const db = fakeDb();
  const sm = fakeSm();
  const fetch = fakeFetch({ 'POST /login': loginOk, 'GET /teams': oneTeam });
  const out = await run({ action: 'connect', email: ` ${EMAIL} `, password: PASSWORD }, { db, sm, fetch });

  assert.equal(out.ok, true);
  assert.equal(out.connected, true);
  assert.equal(out.reconnected, false);
  assert.equal(out.connection.team_id, 9);
  assert.equal(out.connection.team_name, 'Acme Roofing');
  assert.equal(out.connection.ct_user_email, EMAIL);
  assertNoSecrets(out);

  const [login, teams] = fetch.requests;
  assert.equal(login.url, `${BASE}/login`);
  assert.deepEqual(login.body, { email: EMAIL, password: PASSWORD, device_name: 'ChecksOps' });
  assert.equal(login.init.headers.accept, 'application/json');
  assert.equal(login.init.headers['content-type'], 'application/json');
  assert.equal(login.init.headers.authorization, undefined);
  assert.equal(teams.url, `${BASE}/teams`);
  assert.equal(teams.init.headers.authorization, `Bearer ${TOKEN}`);
  assert.equal(teams.init.headers['x-claimtitan-team-id'], undefined, 'GET /teams needs no team header');
  assert.equal(fetch.requests.length, 2);

  const secret = sm.value();
  assert.deepEqual(Object.keys(secret).sort(), ['connected_at', 'connected_by', 'ct_user_email', 'ct_user_id', 'team_id', 'team_name', 'token']);
  assert.equal(secret.token, TOKEN);
  assert.equal(secret.team_id, 9);
  assert.equal(secret.connected_by, USER);
  const create = sm.calls.find((c) => c.kind === 'CreateSecretCommand');
  assert.equal(create.input.Name, SECRET);
  assert.match(create.input.Description, /never the password/);

  const save = db.calls.find((c) => c.text === CLAIMTITAN_SAVE_SQL);
  assert.deepEqual(save.params, [TENANT, 9, 'Acme Roofing', 501, EMAIL, USER]);
  assertPasswordNeverStored(sm, db);
});

test('connect refuses a rejected login without echoing the email or password, and saves nothing', async () => {
  for (const status of [401, 422]) {
    const db = fakeDb();
    const sm = fakeSm();
    const fetch = fakeFetch({ 'POST /login': reply(status, { message: 'The provided credentials are incorrect.', errors: { email: ['bad'] } }) });
    const out = await run({ action: 'connect', email: EMAIL, password: PASSWORD }, { db, sm, fetch });
    assert.equal(out.statusCode, 400);
    assert.equal(out.error, 'login_rejected');
    assert.equal(out.message, 'ClaimTitan did not accept that email and password.');
    assert.ok(!JSON.stringify(out).includes(EMAIL));
    assertNoSecrets(out);
    assert.equal(sm.calls.filter((c) => c.kind !== 'GetSecretValueCommand').length, 0);
    assert.equal(writesOf(db).length, 0);
  }
});

test('connect checks the email and password shape before calling ClaimTitan', async () => {
  const fetch = fakeFetch({});
  for (const body of [{}, { email: EMAIL }, { email: 'nope', password: PASSWORD }, { email: EMAIL, password: 'x'.repeat(1025) }]) {
    const out = await run({ action: 'connect', ...body }, { fetch });
    assert.equal(out.error, 'invalid_credentials');
  }
  assert.equal(fetch.requests.length, 0);
});

test('connect is refused while the company has an active connection, before any ClaimTitan call', async () => {
  const fetch = fakeFetch({});
  const out = await run({ action: 'connect', email: EMAIL, password: PASSWORD }, { db: fakeDb({ connections: [activeConnection()] }), sm: fakeSm(connectedSecret()), fetch });
  assert.equal(out.statusCode, 409);
  assert.equal(out.error, 'already_connected');
  assert.equal(fetch.requests.length, 0);
});

test('connect with several teams waits for the team pick; select_team by the same user finishes it', async () => {
  const db = fakeDb();
  const sm = fakeSm();
  const fetch = fakeFetch({ 'POST /login': loginOk, 'GET /teams': twoTeams });
  const pick = await run({ action: 'connect', email: EMAIL, password: PASSWORD }, { db, sm, fetch });
  assert.equal(pick.ok, true);
  assert.equal(pick.team_pick_required, true);
  assert.deepEqual(pick.teams, [{ id: 9, name: 'Acme Roofing' }, { id: 12, name: 'Acme Storm' }]);
  assert.equal(pick.expires_in_seconds, CLAIMTITAN_PENDING_TTL_SECONDS);
  assertNoSecrets(pick);
  assert.equal(sm.value().pending, true);
  assert.equal(sm.value().token, TOKEN);
  assert.equal(writesOf(db).length, 0, 'nothing is saved in SQL until the team is picked');

  const other = await run({ action: 'select_team', team_id: 12 }, { db, sm, fetch, user: OTHER_USER });
  assert.equal(other.error, 'team_pick_expired', 'another member cannot finish this sign-in');
  const notListed = await run({ action: 'select_team', team_id: 77 }, { db, sm, fetch });
  assert.equal(notListed.error, 'team_not_available');

  const done = await run({ action: 'select_team', team_id: '12' }, { db, sm, fetch });
  assert.equal(done.ok, true);
  assert.equal(done.connected, true);
  assert.equal(done.connection.team_id, 12);
  assertNoSecrets(done);
  assert.equal(sm.value().pending, undefined);
  assert.equal(sm.value().team_id, 12);
  assert.equal(sm.value().token, TOKEN);
  assert.equal(fetch.requests.length, 2, 'select_team makes no ClaimTitan call');
  assertPasswordNeverStored(sm, db);
});

test('a team pick older than its time limit is refused', async () => {
  const sm = fakeSm();
  const fetch = fakeFetch({ 'POST /login': loginOk, 'GET /teams': twoTeams });
  const db = fakeDb();
  await run({ action: 'connect', email: EMAIL, password: PASSWORD }, { db, sm, fetch });
  const late = await run({ action: 'select_team', team_id: 9 }, { db, sm, fetch, nowMs: NOW + (CLAIMTITAN_PENDING_TTL_SECONDS + 1) * 1000 });
  assert.equal(late.statusCode, 409);
  assert.equal(late.error, 'team_pick_expired');
  assert.equal(writesOf(db).length, 0);
});

test('connect naming a team the user is not on signs the new token out and saves nothing', async () => {
  const db = fakeDb();
  const sm = fakeSm();
  const fetch = fakeFetch({ 'POST /login': loginOk, 'GET /teams': twoTeams, 'POST /logout': logoutOk });
  const out = await run({ action: 'connect', email: EMAIL, password: PASSWORD, team_id: 99 }, { db, sm, fetch });
  assert.equal(out.error, 'team_not_available');
  const logout = fetch.requests.find((r) => r.path === '/logout');
  assert.equal(logout.init.headers.authorization, `Bearer ${TOKEN}`);
  assert.equal(sm.store.size, 0);
  assert.equal(writesOf(db).length, 0);
});

test('connect signs the new token out when the connection cannot be saved, and stores no token', async () => {
  const db = fakeDb();
  const original = db.query;
  db.query = async (sql, params) => {
    if (sql === CLAIMTITAN_SAVE_SQL) throw new Error('claimtitan_forbidden');
    return original(sql, params);
  };
  const sm = fakeSm();
  const fetch = fakeFetch({ 'POST /login': loginOk, 'GET /teams': oneTeam, 'POST /logout': logoutOk });
  const out = await run({ action: 'connect', email: EMAIL, password: PASSWORD }, { db, sm, fetch });
  assert.equal(out.statusCode, 403);
  assert.equal(out.error, 'not_member');
  assert.equal(fetch.requests.at(-1).path, '/logout');
  assert.equal(fetch.requests.at(-1).init.headers.authorization, `Bearer ${TOKEN}`);
  assert.equal(sm.store.size, 0);
  assertNoSecrets(out);
});

test('reconnecting a needs_reconnect connection reuses its row and signs out the old token', async () => {
  const db = fakeDb({ connections: [activeConnection({ status: 'needs_reconnect' })] });
  const sm = fakeSm({ [SECRET]: { token: 'old-token', team_id: 9 } });
  const fetch = fakeFetch({ 'POST /login': loginOk, 'GET /teams': oneTeam, 'POST /logout': logoutOk });
  const out = await run({ action: 'connect', email: EMAIL, password: PASSWORD }, { db, sm, fetch });
  assert.equal(out.ok, true);
  assert.equal(out.reconnected, true);
  assert.equal(out.connection.id, 'conn-active');
  assert.equal(db.connections.length, 1);
  assert.equal(fetch.requests.find((r) => r.path === '/logout').init.headers.authorization, 'Bearer old-token');
  assert.equal(sm.value().token, TOKEN);
});

// ---------------------------------------------------------------- disconnect and status

test('disconnect signs the token out, overwrites the secret and marks the connection disconnected; links are kept', async () => {
  const db = fakeDb({ connections: [activeConnection()], links: [{ connection_id: 'conn-active', ct_claim_id: 100, claim_id: CLAIM_L, match_method: 'manual', stale: false }] });
  const sm = fakeSm(connectedSecret());
  const fetch = fakeFetch({ 'POST /logout': logoutOk });
  const out = await run({ action: 'disconnect' }, { db, sm, fetch });
  assert.equal(out.ok, true);
  assert.equal(out.connected, false);
  assert.equal(out.connection.status, 'disconnected');
  assert.equal(out.links.linked, 1);
  assert.equal(fetch.requests[0].init.headers.authorization, `Bearer ${TOKEN}`);
  assert.deepEqual(Object.keys(sm.value()).sort(), ['disconnected_at', 'disconnected_by']);
  assert.equal(sm.calls.some((c) => c.kind === 'DeleteSecretCommand'), false);
  assert.deepEqual(db.calls.find((c) => c.text === CLAIMTITAN_DISCONNECT_SQL).params, [TENANT, 'conn-active', USER]);
});

test('disconnect still closes the connection when ClaimTitan cannot be reached', async () => {
  const db = fakeDb({ connections: [activeConnection()] });
  const sm = fakeSm(connectedSecret());
  const fetch = async () => { throw new TypeError('fetch failed'); };
  const out = await run({ action: 'disconnect' }, { db, sm, fetch });
  assert.equal(out.ok, true);
  assert.equal(db.connections[0].status, 'disconnected');
  assert.equal(sm.value().token, undefined);
});

test('status reads SQL 202 only: no Secrets Manager call, no ClaimTitan call, no token', async () => {
  const db = fakeDb({ connections: [activeConnection({ last_error_code: null })], links: [
    { connection_id: 'conn-active', ct_claim_id: 1, claim_id: CLAIM_A, stale: false },
    { connection_id: 'conn-active', ct_claim_id: 2, claim_id: CLAIM_L, stale: true },
  ] });
  const sm = fakeSm(connectedSecret());
  const fetch = fakeFetch({});
  const out = await run({ action: 'status' }, { db, sm, fetch });
  assert.equal(out.ok, true);
  assert.equal(out.available, true);
  assert.equal(out.connected, true);
  assert.deepEqual(out.links, { linked: 2, stale: 1 });
  assert.equal(sm.calls.length, 0);
  assert.equal(fetch.requests.length, 0);
  assertNoSecrets(out);
});

test('where SQL 202 is not applied the route answers 503 claimtitan_not_ready', async () => {
  const out = await run({ action: 'status' }, { db: fakeDb({ notReady: true }) });
  assert.equal(out.statusCode, 503);
  assert.equal(out.error, 'claimtitan_not_ready');
});

// ---------------------------------------------------------------- matching

test('claim numbers compare ignoring case, spaces and dashes', () => {
  assert.equal(normalizeClaimNumber(' AB-12 34 '), 'ab1234');
  assert.equal(normalizeClaimNumber('ab1234'), 'ab1234');
  assert.equal(normalizeClaimNumber(null), '');
  assert.equal(normalizeClaimNumber(''), '');
  assert.match(CLAIMTITAN_CANDIDATES_SQL, /lower\(regexp_replace\(coalesce\(to_jsonb\(c\)->>'claim_number', ''\), '\[\[:space:\]-\]', '', 'g'\)\)/);
  // SQL 173's rule: the company's org_id, or no org_id and one of its checks carrying the claim.
  assert.match(CLAIMTITAN_CANDIDATES_SQL, /c\.org_id = \$1::uuid\s+OR \(c\.org_id IS NULL AND EXISTS \(\s+SELECT 1 FROM public\.check_intake_items i WHERE i\.claim_id = c\.id AND i\.tenant_id = \$1::uuid\)\)/);
});

test('classification follows design §6: linked, exact single match, needs review, new', () => {
  const items = classifyClaimTitanClaims(
    [
      { ct_claim_id: 100, claim_number: 'L-1' },
      { ct_claim_id: 101, claim_number: 'a-100' },
      { ct_claim_id: 102, claim_number: 'B 200' },
      { ct_claim_id: 103, claim_number: null },
      { ct_claim_id: 104, claim_number: 'Z-999' },
      { ct_claim_id: 105, claim_number: 'T-1' },
      { ct_claim_id: 106, claim_number: 'R-1' },
      { ct_claim_id: 107, claim_number: 'r 1' },
    ],
    [
      { ct_claim_id: '100', claim_id: CLAIM_L, match_method: 'manual', stale: false },
      { ct_claim_id: '900', claim_id: 'taken-claim', match_method: 'manual', stale: false },
    ],
    [
      { id: CLAIM_A, claim_number: 'A100', normalized: 'a100' },
      { id: CLAIM_B1, claim_number: 'B-200', normalized: 'b200' },
      { id: CLAIM_B2, claim_number: 'b200', normalized: 'b200' },
      { id: 'taken-claim', claim_number: 'T1', normalized: 't1' },
      { id: 'r-claim', claim_number: 'R1', normalized: 'r1' },
    ],
  );
  const by = Object.fromEntries(items.map((i) => [i.ct_claim_id, i]));
  assert.equal(by[100].category, 'linked');
  assert.equal(by[100].claim_id, CLAIM_L);
  assert.equal(by[101].category, 'match');
  assert.equal(by[101].claim_id, CLAIM_A);
  assert.equal(by[102].category, 'needs_review');
  assert.equal(by[102].reason, 'several_claims_match');
  assert.deepEqual(by[102].candidates.map((c) => c.claim_id), [CLAIM_B1, CLAIM_B2]);
  assert.equal(by[103].reason, 'no_claim_number');
  assert.equal(by[104].category, 'new');
  assert.equal(by[105].reason, 'claim_already_linked');
  assert.equal(by[106].reason, 'claim_number_repeated_in_claimtitan');
  assert.equal(by[107].reason, 'claim_number_repeated_in_claimtitan');
});

const previewWorld = () => {
  const db = fakeDb({
    connections: [activeConnection()],
    links: [{ connection_id: 'conn-active', ct_claim_id: 100, claim_id: CLAIM_L, match_method: 'manual', stale: false }],
    claims: [
      { id: CLAIM_A, org_id: TENANT, claim_number: 'A100' },
      { id: CLAIM_B1, org_id: TENANT, claim_number: 'B-200' },
      { id: CLAIM_B2, org_id: TENANT, claim_number: 'b200' },
      { id: CLAIM_L, org_id: TENANT, claim_number: 'L1' },
      { id: CLAIM_OTHER_CO, org_id: '99999999-9999-4999-8999-999999999999', claim_number: 'Z-999' },
    ],
  });
  const sm = fakeSm(connectedSecret());
  const fetch = fakeFetch({
    'GET /claims': reply(200, {
      data: [ctClaim(100, 'L-1'), ctClaim(101, 'a-100'), ctClaim(102, 'B 200'), ctClaim(103, null), ctClaim(104, 'Z-999')],
      meta: { current_page: 1, last_page: 1, per_page: 100, total: 5 },
    }),
  });
  return { db, sm, fetch };
};

test('preview reads open claims for the connected team and writes nothing', async () => {
  const { db, sm, fetch } = previewWorld();
  const out = await run({ action: 'preview' }, { db, sm, fetch });
  assert.equal(out.ok, true);
  assert.deepEqual(out.summary, { linked: 1, match: 1, needs_review: 2, new: 1 });
  assert.equal(out.more, false);
  assertNoSecrets(out);
  const [req] = fetch.requests;
  const url = new URL(req.url);
  assert.equal(url.searchParams.get('filter[status]'), 'active');
  assert.equal(url.searchParams.get('sort'), '-updated_at');
  assert.equal(url.searchParams.get('per_page'), '100');
  assert.equal(req.init.headers['x-claimtitan-team-id'], '9');
  assert.equal(req.init.headers.authorization, `Bearer ${TOKEN}`);
  assert.equal(writesOf(db).length, 0);
  assert.ok(sm.calls.every((c) => c.kind === 'GetSecretValueCommand'));
  // Another company's claim with the same number is not a candidate.
  assert.equal(out.claims.find((c) => c.ct_claim_id === 104).category, 'new');
});

test('preview reads at most the page budget and says when there is more', async () => {
  const { db, sm } = previewWorld();
  const pages = [];
  const fetch = fakeFetch({
    'GET /claims': (url) => {
      const page = Number(new URL(url).searchParams.get('page'));
      pages.push(page);
      return reply(200, { data: [ctClaim(1000 + page, `P-${page}`)], meta: { current_page: page, last_page: 40 } });
    },
  });
  const out = await run({ action: 'preview' }, { db, sm, fetch });
  assert.deepEqual(pages, Array.from({ length: CLAIMTITAN_PAGE_BUDGET }, (_, i) => i + 1));
  assert.equal(out.pages_read, CLAIMTITAN_PAGE_BUDGET);
  assert.equal(out.more, true);
});

test('preview without an active connection, or with one that needs a reconnect, makes no ClaimTitan call', async () => {
  const fetch = fakeFetch({});
  const none = await run({ action: 'preview' }, { fetch });
  assert.equal(none.error, 'not_connected');
  const stale = await run({ action: 'preview' }, { db: fakeDb({ connections: [activeConnection({ status: 'needs_reconnect' })] }), sm: fakeSm(connectedSecret()), fetch });
  assert.equal(stale.error, 'reconnect_required');
  const pending = await run({ action: 'preview' }, { db: fakeDb({ connections: [activeConnection()] }), sm: fakeSm({ [SECRET]: { pending: true, token: TOKEN } }), fetch });
  assert.equal(pending.error, 'reconnect_required');
  assert.equal(fetch.requests.length, 0);
});

test('ClaimTitan 429 answers 429 with its Retry-After and nothing is retried', async () => {
  const { db, sm } = previewWorld();
  const fetch = fakeFetch({ 'GET /claims': reply(429, { message: 'Too Many Attempts.' }, { 'retry-after': '37' }) });
  const out = await run({ action: 'preview' }, { db, sm, fetch });
  assert.equal(out.statusCode, 429);
  assert.equal(out.error, 'rate_limited');
  assert.equal(out.retry_after, 37);
  assert.equal(fetch.requests.length, 1);
});

// ---------------------------------------------------------------- import and link

test('import links only the exact single matches, as matched_claim_number with no user, and creates no claim', async () => {
  const { db, sm, fetch } = previewWorld();
  const out = await run({ action: 'import' }, { db, sm, fetch });
  assert.equal(out.ok, true);
  assert.equal(out.summary.linked_now, 1);
  assert.equal(out.summary.not_created, 1);
  assert.deepEqual(out.linked, [{ ct_claim_id: 101, claim_id: CLAIM_A, created: true }]);
  assert.deepEqual(out.not_created.map((c) => c.ct_claim_id), [104]);
  assert.deepEqual(out.needs_review.map((c) => c.ct_claim_id).sort(), [102, 103]);
  const records = db.calls.filter((c) => c.text === CLAIMTITAN_LINK_RECORD_SQL);
  assert.equal(records.length, 1);
  assert.deepEqual(records[0].params, ['conn-active', 101, CLAIM_A, 'matched_claim_number', '2026-12-19T15:00:00.000Z', null]);
  assert.equal(db.claims.length, 5, 'no claim is created');
  assert.doesNotMatch(read('aws/functions/api/claimtitan.mjs'), /INSERT INTO|UPDATE public\.claims|'created'/);
  assertNoSecrets(out);
});

test('import skips a match taken since the preview and keeps going', async () => {
  const { db, sm, fetch } = previewWorld();
  const original = db.query;
  db.query = async (sql, params) => {
    if (sql === CLAIMTITAN_LINK_RECORD_SQL) throw new Error('claimtitan_link_claim_taken');
    return original(sql, params);
  };
  const out = await run({ action: 'import' }, { db, sm, fetch });
  assert.equal(out.ok, true);
  assert.deepEqual(out.skipped, [{ ct_claim_id: 101, claim_id: CLAIM_A, reason: 'claim_already_linked' }]);
  assert.equal(out.summary.linked_now, 0);
});

test('ClaimTitan 401 during import marks the connection needs_reconnect and stops; later calls make no request', async () => {
  const { db, sm } = previewWorld();
  const fetch = fakeFetch({ 'GET /claims': reply(401, { message: 'Unauthenticated.' }) });
  const out = await run({ action: 'import' }, { db, sm, fetch });
  assert.equal(out.ok, true, 'ok so that the needs_reconnect mark commits');
  assert.equal(out.outcome, 'reconnect_required');
  assert.equal(out.connection_status, 'needs_reconnect');
  assert.deepEqual(db.calls.find((c) => c.text === CLAIMTITAN_REFRESH_RESULT_SQL).params, ['conn-active', 'unauthorized', null, 'claimtitan_unauthorized']);
  assert.equal(db.connections[0].status, 'needs_reconnect');
  assert.equal(db.calls.filter((c) => c.text === CLAIMTITAN_LINK_RECORD_SQL).length, 0);
  assert.equal(fetch.requests.length, 1);

  const again = await run({ action: 'import' }, { db, sm, fetch });
  assert.equal(again.error, 'reconnect_required');
  assert.equal(fetch.requests.length, 1, 'no retry loop');
});

test('a manual link checks the claim with ClaimTitan first, then records it as the member', async () => {
  const { db, sm } = previewWorld();
  const fetch = fakeFetch({ 'GET /claims/102': reply(200, { data: ctClaim(102, 'B 200') }) });
  const out = await run({ action: 'link', ct_claim_id: 102, claim_id: CLAIM_B2.toUpperCase() }, { db, sm, fetch });
  assert.equal(out.ok, true);
  assert.deepEqual(out.link, { ct_claim_id: 102, claim_id: CLAIM_B2, match_method: 'manual', created: true });
  assert.equal(fetch.requests[0].init.headers['x-claimtitan-team-id'], '9');
  const record = db.calls.find((c) => c.text === CLAIMTITAN_LINK_RECORD_SQL);
  assert.deepEqual(record.params, ['conn-active', 102, CLAIM_B2, 'manual', '2026-12-19T15:00:00.000Z', USER]);
  assertNoSecrets(out);
});

test('a manual link is refused for a claim ClaimTitan does not show, another company\'s claim, or bad ids', async () => {
  const { db, sm } = previewWorld();
  const missing = await run({ action: 'link', ct_claim_id: 555, claim_id: CLAIM_A }, { db, sm, fetch: fakeFetch({ 'GET /claims/555': reply(404, { message: 'Not found.' }) }) });
  assert.equal(missing.statusCode, 404);
  assert.equal(missing.error, 'ct_claim_not_found');

  const foreign = await run({ action: 'link', ct_claim_id: 104, claim_id: CLAIM_OTHER_CO }, { db, sm, fetch: fakeFetch({ 'GET /claims/104': reply(200, { data: ctClaim(104, 'Z-999') }) }) });
  assert.equal(foreign.statusCode, 404);
  assert.equal(foreign.error, 'claim_not_found');

  const fetch = fakeFetch({});
  for (const body of [{ ct_claim_id: 0, claim_id: CLAIM_A }, { ct_claim_id: 'x', claim_id: CLAIM_A }, { ct_claim_id: 5, claim_id: 'nope' }]) {
    const out = await run({ action: 'link', ...body }, { db, sm, fetch });
    assert.equal(out.error, 'invalid_link');
  }
  assert.equal(fetch.requests.length, 0);
  assert.equal(db.links.length, 1);
});

test('SQL 202 refusals map by their exact raised text only', () => {
  assert.deepEqual(mapClaimTitanSqlError(new Error('claimtitan_forbidden')), { statusCode: 403, error: 'not_member' });
  assert.deepEqual(mapClaimTitanSqlError(new Error('claimtitan_connection_not_active')), { statusCode: 409, error: 'not_connected' });
  assert.deepEqual(mapClaimTitanSqlError(new Error('claimtitan_claim_not_found')), { statusCode: 404, error: 'claim_not_found' });
  assert.deepEqual(mapClaimTitanSqlError(new Error('claimtitan_link_conflict')), { statusCode: 409, error: 'link_conflict' });
  assert.deepEqual(mapClaimTitanSqlError(new Error('claimtitan_link_claim_taken')), { statusCode: 409, error: 'claim_already_linked' });
  assert.deepEqual(mapClaimTitanSqlError(new Error('claimtitan_invalid: team_name')), { statusCode: 400, error: 'invalid_request' });
  assert.deepEqual(mapClaimTitanSqlError({ code: '42P01', message: 'relation does not exist' }), { statusCode: 503, error: 'claimtitan_not_ready' });
  assert.equal(mapClaimTitanSqlError(new Error('claimtitan_forbidden extra')), null);
  assert.equal(mapClaimTitanSqlError(new Error('something else')), null);
  // Every text the route maps is one SQL 202 raises.
  const sql = read('aws/workflows/sql/202_claimtitan_connections.sql');
  for (const text of ['claimtitan_forbidden', 'claimtitan_connection_not_active', 'claimtitan_claim_not_found', 'claimtitan_link_conflict', 'claimtitan_link_claim_taken', 'claimtitan_invalid: team_name']) {
    assert.ok(sql.includes(`RAISE EXCEPTION '${text}'`), text);
  }
});

test('the route calls SQL 202\'s functions with their exact signatures', () => {
  const sql = read('aws/workflows/sql/202_claimtitan_connections.sql');
  const signatures = [
    [CLAIMTITAN_SAVE_SQL, 'aws_claimtitan_connection_save(uuid, bigint, text, bigint, text, uuid)'],
    [CLAIMTITAN_DISCONNECT_SQL, 'aws_claimtitan_connection_disconnect(uuid, uuid, uuid)'],
    [CLAIMTITAN_REFRESH_RESULT_SQL, 'aws_claimtitan_connection_refresh_result(uuid, text, timestamptz, text)'],
    [CLAIMTITAN_LINK_RECORD_SQL, 'aws_claimtitan_claim_link_record(uuid, bigint, uuid, text, timestamptz, uuid)'],
  ];
  for (const [call, signature] of signatures) {
    assert.ok(sql.includes(`GRANT EXECUTE ON FUNCTION public.${signature} TO checksops;`), signature);
    const types = signature.slice(signature.indexOf('(') + 1, -1).split(', ');
    const casts = [...call.matchAll(/\$\d+::(\w+)/g)].map((m) => m[1]);
    assert.deepEqual(casts, types, signature);
  }
});

// ---------------------------------------------------------------- Phase B: the notes switch and its status (SQL 204)

test('set_notes turns notes on for the company\'s connection through SQL 204, as the member, and touches neither ClaimTitan nor the secret', async () => {
  const db = fakeDb({ connections: [activeConnection({ notes_enabled: false })] });
  const sm = fakeSm(connectedSecret());
  const fetch = fakeFetch({});
  const out = await run({ action: 'set_notes', enabled: true }, { db, sm, fetch });
  assert.equal(out.ok, true, JSON.stringify(out));
  assert.equal(out.connection.notes_enabled, true);
  assert.deepEqual(out.notes, { enabled: true, sent_7d: 0, last_sent_at: null, last_failure: null });
  const call = db.calls.find((c) => c.text === CLAIMTITAN_SET_NOTES_SQL);
  assert.deepEqual(call.params, [TENANT, 'conn-active', true, USER]);
  assert.equal(fetch.requests.length, 0);
  assert.equal(sm.calls.length, 0);
});

test('set_notes off closes the queued notes; a disconnected company, a bad switch value or a bad connection id is refused', async () => {
  const db = fakeDb({
    connections: [activeConnection({ notes_enabled: true })],
    outbox: [{ connection_id: 'conn-active', status: 'pending', milestone: 'deposited' }],
  });
  const off = await run({ action: 'set_notes', enabled: false }, { db });
  assert.equal(off.ok, true);
  assert.equal(off.connection.notes_enabled, false);
  assert.equal(db.outbox[0].status, 'switched_off');

  for (const enabled of [undefined, 'true', 1, null]) {
    const bad = await run({ action: 'set_notes', enabled }, { db });
    assert.deepEqual([bad.statusCode, bad.error], [400, 'invalid_notes_switch'], String(enabled));
  }
  const badId = await run({ action: 'set_notes', enabled: true, connection_id: 'not-a-uuid' }, { db });
  assert.deepEqual([badId.statusCode, badId.error], [400, 'invalid_request']);

  const none = await run({ action: 'set_notes', enabled: true }, { db: fakeDb({ connections: [activeConnection({ status: 'disconnected' })] }) });
  assert.deepEqual([none.statusCode, none.error], [409, 'not_connected']);
  // Another company's connection id: SQL 204 finds no row for this company.
  const other = await run({ action: 'set_notes', enabled: true, connection_id: '99999999-9999-4999-8999-999999999999' }, { db });
  assert.deepEqual([other.statusCode, other.error], [409, 'not_connected']);
});

test('set_notes is for members only, before any SQL 204 call', async () => {
  const db = fakeDb({ member: false, connections: [activeConnection()] });
  const out = await run({ action: 'set_notes', enabled: true }, { db });
  assert.deepEqual([out.statusCode, out.error], [403, 'not_member']);
  assert.equal(db.calls.some((c) => c.text === CLAIMTITAN_SET_NOTES_SQL), false);
});

test('status reports the notes summary: sent in 7 days, last sent, and the last failure in plain words (never ClaimTitan\'s text)', async () => {
  const db = fakeDb({
    connections: [activeConnection({ notes_enabled: true })],
    outbox: [
      { connection_id: 'conn-active', status: 'sent', sent_at: '2026-12-19T18:00:00.000Z', milestone: 'received' },
      { connection_id: 'conn-active', status: 'sent', sent_at: '2026-12-01T18:00:00.000Z', milestone: 'received' },
      { connection_id: 'conn-active', status: 'failed', finished_at: '2026-12-19T19:00:00.000Z', last_status_code: 403, last_error: 'claimtitan_no_note_permission', milestone: 'deposited' },
      { connection_id: 'other', status: 'sent', sent_at: '2026-12-19T18:30:00.000Z', milestone: 'received' },
    ],
  });
  const out = await run({ action: 'status' }, { db });
  assert.equal(out.notes.enabled, true);
  assert.equal(out.notes.sent_7d, 1);
  assert.equal(out.notes.last_sent_at, '2026-12-19T18:00:00.000Z');
  assert.deepEqual(out.notes.last_failure, {
    at: '2026-12-19T19:00:00.000Z', status_code: 403, milestone: 'deposited',
    message: 'ClaimTitan did not allow the connected user to add notes: give that user note access, then turn notes off and on.',
  });
  assert.doesNotMatch(JSON.stringify(out), /claimtitan_no_note_permission/);
});

test('where SQL 204 is not applied, status answers notes null and the rest as before', async () => {
  const out = await run({ action: 'status' }, { db: fakeDb({ notesNotReady: true, connections: [activeConnection()] }) });
  assert.equal(out.ok, true);
  assert.equal(out.connected, true);
  assert.equal(out.notes, null);
  const none = await run({ action: 'status' }, { db: fakeDb() });
  assert.equal(none.notes, null);
});

test('SQL 204\'s switch is called with its exact signature', () => {
  const sql = read('aws/workflows/sql/204_claimtitan_note_outbox.sql');
  assert.match(sql, /FUNCTION public\.aws_claimtitan_connection_set_notes\(\s*p_tenant_id uuid,\s*p_connection_id uuid,\s*p_enabled boolean,\s*p_user_id uuid\s*\)/);
  assert.equal(CLAIMTITAN_SET_NOTES_SQL, 'SELECT public.aws_claimtitan_connection_set_notes($1::uuid, $2::uuid, $3::boolean, $4::uuid) AS found');
  for (const column of ['status', 'sent_at', 'finished_at', 'last_status_code', 'last_error', 'milestone', 'connection_id']) {
    assert.match(sql, new RegExp(`\\n  ${column} `), column);
  }
});
