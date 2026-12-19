/**
 * Procore connection (aws/functions/api/procore.mjs, route procore-connection): a company member connects the
 * company's Procore account with Procore's OAuth authorization code flow and lists its Procore projects, read-only.
 * Owner 2026-12-17: "yes start building the connect procore PR". Tokens live only in Secrets Manager
 * (checksops/staging/procore-tenant/<tenant_id>); no reply carries a token; production is not configured.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import {
  PROCORE_ENVIRONMENTS,
  PROCORE_FUNCTION,
  PROCORE_STATE_TTL_SECONDS,
  clearProcoreCache,
  procoreAuthorizeUrl,
  procoreConfig,
  procoreTenantSecretName,
  runProcoreConnection,
  signProcoreState,
  verifyProcoreState,
} from '../functions/api/procore.mjs';
import { CLASS_A_FUNCTIONS } from '../functions/api/app-services.mjs';
import {
  PROCORE_CALLBACK_PATH,
  PROCORE_FUNCTION as SPA_FUNCTION,
  isProcoreAuthorizeUrl,
  procoreCallbackParams,
  procoreCompaniesFrom,
  procoreConnectedLine,
  procoreStateTenant,
  procoreStatusFrom,
} from '../../src/lib/procoreConnection.ts';

const read = (p) => readFileSync(new URL(`../../${p}`, import.meta.url), 'utf8');

const TENANT = '33333333-3333-4333-8333-333333333333';
const OTHER_TENANT = '55555555-5555-4555-8555-555555555555';
const USER = '44444444-4444-4444-8444-444444444444';
const OTHER_USER = '77777777-7777-4777-8777-777777777777';
const NOW = Date.parse('2026-12-17T18:00:00Z');
const APP = { client_id: 'cid-123', client_secret: 'csecret-456' };
const STAGING = PROCORE_ENVIRONMENTS.staging;
const APP_SECRET_ID = 'checksops/staging/providers/procore-sandbox';
const TENANT_SECRET = `checksops/staging/procore-tenant/${TENANT}`;
const SPOOF = [];

const fakeClient = ({ member = true, slug = 'acme' } = {}) => ({
  query: async (sql, params = []) => {
    const text = String(sql);
    if (text.includes('FROM public.tenant_users')) return { rows: member && params[0] === TENANT && params[1] === USER ? [{ role: 'member' }] : [] };
    if (text.includes('is_master_owner')) return { rows: [{ is_master: false }] };
    if (text.includes('FROM public.tenants')) return { rows: [{ slug }] };
    throw new Error(`unexpected query: ${text}`);
  },
});

/** A fake Secrets Manager: a map of secret name -> SecretString, recording every command. */
const fakeSm = (initial = {}) => {
  const store = new Map(Object.entries(initial));
  const calls = [];
  const notFound = () => Object.assign(new Error('nf'), { name: 'ResourceNotFoundException' });
  return {
    store,
    calls,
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

const reply = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body });

/** A fake fetch keyed by "METHOD url-without-query"; records each request. */
const fakeFetch = (routes) => {
  const requests = [];
  const fn = async (url, init = {}) => {
    const method = (init.method || 'GET').toUpperCase();
    const bare = String(url).split('?')[0];
    requests.push({ method, url: String(url), init });
    const handler = routes[`${method} ${bare}`];
    if (!handler) throw new Error(`unexpected request ${method} ${url}`);
    return typeof handler === 'function' ? handler(url, init) : handler;
  };
  fn.requests = requests;
  return fn;
};

const run = (body, deps = {}, { member = true, user = USER } = {}) => {
  clearProcoreCache();
  return runProcoreConnection(
    { client: fakeClient({ member }), mapping: { application_user_id: user }, body: { tenant_id: TENANT, ...body }, spoof: SPOOF },
    { env: 'staging', nowMs: NOW, ...deps },
  );
};

const appSecret = { [APP_SECRET_ID]: JSON.stringify(APP) };

test('the route is registered and the website calls the same name', () => {
  assert.equal(PROCORE_FUNCTION, 'procore-connection');
  assert.ok(CLASS_A_FUNCTIONS.has(PROCORE_FUNCTION));
  assert.equal(SPA_FUNCTION, PROCORE_FUNCTION);
  assert.equal(new URL(STAGING.redirectUri).pathname, PROCORE_CALLBACK_PATH);
});

test('only staging is configured, against the Procore sandbox; production is not', () => {
  assert.equal(procoreConfig('staging'), STAGING);
  assert.equal(STAGING.appSecretId, APP_SECRET_ID);
  assert.equal(STAGING.loginBase, 'https://login-sandbox.procore.com');
  assert.equal(STAGING.apiBase, 'https://sandbox.procore.com');
  assert.equal(STAGING.redirectUri, 'https://staging.checksops.com/integrations/procore/callback');
  for (const env of ['production', 'production-prep', '', undefined, 'dev']) assert.equal(procoreConfig(env), null);
  assert.equal(procoreTenantSecretName(STAGING, TENANT), TENANT_SECRET);
  assert.equal(procoreTenantSecretName(STAGING, 'not-a-uuid'), null);
});

test('a non-member is refused before any secret or Procore call', async () => {
  const sm = fakeSm(appSecret);
  const fetch = fakeFetch({});
  for (const action of ['status', 'start', 'complete', 'disconnect', 'projects']) {
    const out = await run({ action }, { secretsManager: sm, fetch }, { member: false });
    assert.equal(out.statusCode, 403);
    assert.equal(out.error, 'not_member');
  }
  assert.equal(sm.calls.length, 0);
  assert.equal(fetch.requests.length, 0);
});

test('bad tenant id and unknown action are refused', async () => {
  assert.equal((await run({ tenant_id: 'x' })).error, 'missing_tenant');
  assert.equal((await run({ action: 'write_invoice' })).error, 'invalid_action');
});

test('production (not configured): status reads unavailable, every other action is 503 not_configured', async () => {
  const sm = fakeSm(appSecret);
  const status = await run({ action: 'status' }, { env: 'production-prep', secretsManager: sm });
  assert.equal(status.ok, true);
  assert.equal(status.available, false);
  assert.equal(status.connected, false);
  const start = await run({ action: 'start' }, { env: 'production', secretsManager: sm });
  assert.equal(start.statusCode, 503);
  assert.equal(start.error, 'not_configured');
  assert.equal(sm.calls.length, 0);
});

test('a missing app secret reads unavailable; AccessDenied fails closed', async () => {
  const status = await run({ action: 'status' }, { secretsManager: fakeSm({}) });
  assert.equal(status.available, false);
  const denied = { send: async () => { throw Object.assign(new Error('no'), { name: 'AccessDeniedException' }); } };
  const out = await run({ action: 'status' }, { secretsManager: denied });
  assert.equal(out.statusCode, 503);
  assert.equal(out.error, 'secret_unreadable');
});

test('start returns the sandbox sign-in page with a signed state for this company and user', async () => {
  const out = await run({ action: 'start' }, { secretsManager: fakeSm(appSecret) });
  assert.equal(out.ok, true);
  const url = new URL(out.authorize_url);
  assert.equal(url.origin, 'https://login-sandbox.procore.com');
  assert.equal(url.pathname, '/oauth/authorize');
  assert.equal(url.searchParams.get('response_type'), 'code');
  assert.equal(url.searchParams.get('client_id'), APP.client_id);
  assert.equal(url.searchParams.get('redirect_uri'), STAGING.redirectUri);
  assert.ok(!out.authorize_url.includes(APP.client_secret));
  assert.deepEqual(verifyProcoreState(APP, url.searchParams.get('state'), NOW), { tenantId: TENANT, userId: USER });
  assert.ok(isProcoreAuthorizeUrl(out.authorize_url));
  assert.equal(procoreStateTenant(url.searchParams.get('state')), TENANT);
});

test('state: tampered, wrong key, expired and malformed states are refused', () => {
  const state = signProcoreState(APP, { tenantId: TENANT, userId: USER, nowMs: NOW, nonce: 'n' });
  assert.deepEqual(verifyProcoreState(APP, state, NOW), { tenantId: TENANT, userId: USER });
  assert.equal(verifyProcoreState({ ...APP, client_secret: 'other' }, state, NOW), null);
  const [payload, sig] = state.split('.');
  const forged = Buffer.from(JSON.stringify({ t: OTHER_TENANT, u: USER, n: 'n', e: NOW / 1000 + 600 })).toString('base64url');
  assert.equal(verifyProcoreState(APP, `${forged}.${sig}`, NOW), null);
  // Every other last character, including ones that decode to the same bytes, is refused.
  for (const c of 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_') {
    if (c !== sig.at(-1)) assert.equal(verifyProcoreState(APP, `${payload}.${sig.slice(0, -1)}${c}`, NOW), null);
  }
  assert.equal(verifyProcoreState(APP, state, NOW + (PROCORE_STATE_TTL_SECONDS + 1) * 1000), null);
  for (const bad of ['', 'abc', null, 42, `${payload}`, `${payload}.${sig}.x`]) assert.equal(verifyProcoreState(APP, bad, NOW), null);
});

const completeRoutes = (tokenReply = reply(200, { access_token: 'AT1', refresh_token: 'RT1', expires_in: 7200, token_type: 'bearer' })) => ({
  'POST https://login-sandbox.procore.com/oauth/token': tokenReply,
  'GET https://sandbox.procore.com/rest/v1.0/me': reply(200, { id: 99, login: 'ada@example.com', name: 'Ada Lovelace' }),
});

test('complete: trades the code, saves the tokens only in the company secret, replies without any token', async () => {
  const sm = fakeSm(appSecret);
  const fetch = fakeFetch(completeRoutes());
  const state = signProcoreState(APP, { tenantId: TENANT, userId: USER, nowMs: NOW });
  const out = await run({ action: 'complete', code: 'abc123', state }, { secretsManager: sm, fetch });
  assert.equal(out.ok, true);
  assert.equal(out.connected, true);
  assert.equal(out.tenant_slug, 'acme');
  assert.deepEqual(out.procore_user, { id: 99, login: 'ada@example.com', name: 'Ada Lovelace' });
  const text = JSON.stringify(out);
  for (const secret of ['AT1', 'RT1', APP.client_secret]) assert.ok(!text.includes(secret), `reply leaks ${secret}`);

  const tokenCall = fetch.requests[0];
  const form = new URLSearchParams(tokenCall.init.body);
  assert.equal(form.get('grant_type'), 'authorization_code');
  assert.equal(form.get('code'), 'abc123');
  assert.equal(form.get('redirect_uri'), STAGING.redirectUri);
  assert.equal(form.get('client_id'), APP.client_id);
  assert.equal(form.get('client_secret'), APP.client_secret);
  assert.equal(fetch.requests[1].init.headers.authorization, 'Bearer AT1');

  const saved = JSON.parse(sm.store.get(TENANT_SECRET));
  assert.equal(saved.access_token, 'AT1');
  assert.equal(saved.refresh_token, 'RT1');
  assert.equal(saved.expires_at, new Date(NOW + 7200 * 1000).toISOString());
  assert.equal(saved.connected_by, USER);
  assert.ok(sm.calls.some((c) => c.kind === 'CreateSecretCommand' && c.input.Name === TENANT_SECRET));
});

test('complete: a state for another user or company is refused before Procore is called', async () => {
  const fetch = fakeFetch(completeRoutes());
  const otherUser = signProcoreState(APP, { tenantId: TENANT, userId: OTHER_USER, nowMs: NOW });
  const out = await run({ action: 'complete', code: 'abc', state: otherUser }, { secretsManager: fakeSm(appSecret), fetch });
  assert.equal(out.error, 'state_mismatch');
  const otherTenant = signProcoreState(APP, { tenantId: OTHER_TENANT, userId: USER, nowMs: NOW });
  assert.equal((await run({ action: 'complete', code: 'abc', state: otherTenant }, { secretsManager: fakeSm(appSecret), fetch })).error, 'state_mismatch');
  assert.equal((await run({ action: 'complete', code: 'abc', state: 'junk' }, { secretsManager: fakeSm(appSecret), fetch })).error, 'invalid_state');
  const good = signProcoreState(APP, { tenantId: TENANT, userId: USER, nowMs: NOW });
  assert.equal((await run({ action: 'complete', code: 'bad code!', state: good }, { secretsManager: fakeSm(appSecret), fetch })).error, 'invalid_code');
  assert.equal(fetch.requests.length, 0);
});

test('complete: Procore refusing the code saves nothing', async () => {
  const sm = fakeSm(appSecret);
  const fetch = fakeFetch(completeRoutes(reply(401, { error: 'invalid_grant' })));
  const state = signProcoreState(APP, { tenantId: TENANT, userId: USER, nowMs: NOW });
  const out = await run({ action: 'complete', code: 'abc', state }, { secretsManager: sm, fetch });
  assert.equal(out.error, 'exchange_failed');
  assert.ok(!sm.store.has(TENANT_SECRET));
});

const connected = (overrides = {}) => JSON.stringify({
  access_token: 'AT1',
  refresh_token: 'RT1',
  expires_at: new Date(NOW + 3600 * 1000).toISOString(),
  connected_at: '2026-12-17T17:00:00.000Z',
  connected_by: USER,
  procore_user: { id: 99, login: 'ada@example.com', name: 'Ada Lovelace' },
  ...overrides,
});

test('status reports the connection without any token', async () => {
  const out = await run({ action: 'status' }, { secretsManager: fakeSm({ ...appSecret, [TENANT_SECRET]: connected() }) });
  assert.equal(out.available, true);
  assert.equal(out.connected, true);
  assert.equal(out.connected_at, '2026-12-17T17:00:00.000Z');
  assert.ok(!JSON.stringify(out).includes('AT1') && !JSON.stringify(out).includes('RT1'));
  const none = await run({ action: 'status' }, { secretsManager: fakeSm(appSecret) });
  assert.equal(none.connected, false);
});

const projectRoutes = (extra = {}) => ({
  'GET https://sandbox.procore.com/rest/v1.0/companies': reply(200, [{ id: 8, name: 'Sandbox Co' }]),
  'GET https://sandbox.procore.com/rest/v1.1/projects': reply(200, [
    { id: 1, name: 'Main St', project_number: 'P-1', city: 'Austin', state_code: 'TX', active: true, secret_field: 'x' },
  ]),
  ...extra,
});

test('projects: lists each company\'s projects with the company id header, read-only (GET only)', async () => {
  const fetch = fakeFetch(projectRoutes());
  const out = await run({ action: 'projects' }, { secretsManager: fakeSm({ ...appSecret, [TENANT_SECRET]: connected() }), fetch });
  assert.equal(out.ok, true);
  assert.deepEqual(out.companies, [{
    id: 8,
    name: 'Sandbox Co',
    projects: [{ id: 1, name: 'Main St', project_number: 'P-1', city: 'Austin', state_code: 'TX', active: true }],
    projects_error: null,
  }]);
  const projectsCall = fetch.requests.find((r) => r.url.includes('/rest/v1.1/projects'));
  assert.equal(new URL(projectsCall.url).searchParams.get('company_id'), '8');
  assert.equal(projectsCall.init.headers['Procore-Company-Id'], '8');
  assert.ok(fetch.requests.every((r) => r.method === 'GET'));
});

test('projects: an expiring token is refreshed and the new pair saved before use', async () => {
  const sm = fakeSm({ ...appSecret, [TENANT_SECRET]: connected({ expires_at: new Date(NOW + 30_000).toISOString() }) });
  const fetch = fakeFetch(projectRoutes({
    'POST https://login-sandbox.procore.com/oauth/token': reply(200, { access_token: 'AT2', refresh_token: 'RT2', expires_in: 5400 }),
  }));
  const out = await run({ action: 'projects' }, { secretsManager: sm, fetch });
  assert.equal(out.ok, true);
  const form = new URLSearchParams(fetch.requests[0].init.body);
  assert.equal(form.get('grant_type'), 'refresh_token');
  assert.equal(form.get('refresh_token'), 'RT1');
  const saved = JSON.parse(sm.store.get(TENANT_SECRET));
  assert.equal(saved.access_token, 'AT2');
  assert.equal(saved.refresh_token, 'RT2');
  assert.equal(saved.connected_by, USER);
  assert.equal(fetch.requests[1].init.headers.authorization, 'Bearer AT2');
});

test('projects: a refused refresh asks the company to reconnect; not connected is 409', async () => {
  const sm = fakeSm({ ...appSecret, [TENANT_SECRET]: connected({ expires_at: new Date(NOW - 1000).toISOString() }) });
  const fetch = fakeFetch({ 'POST https://login-sandbox.procore.com/oauth/token': reply(400, { error: 'invalid_grant' }) });
  const out = await run({ action: 'projects' }, { secretsManager: sm, fetch });
  assert.equal(out.statusCode, 409);
  assert.equal(out.error, 'reconnect_required');
  const none = await run({ action: 'projects' }, { secretsManager: fakeSm(appSecret), fetch: fakeFetch({}) });
  assert.equal(none.error, 'not_connected');
});

test('disconnect: revokes at Procore (best effort) and clears the tokens from the secret', async () => {
  const sm = fakeSm({ ...appSecret, [TENANT_SECRET]: connected() });
  const fetch = fakeFetch({ 'POST https://login-sandbox.procore.com/oauth/revoke': reply(500, null) });
  const out = await run({ action: 'disconnect' }, { secretsManager: sm, fetch });
  assert.equal(out.ok, true);
  assert.equal(out.connected, false);
  const saved = JSON.parse(sm.store.get(TENANT_SECRET));
  assert.equal(saved.access_token, undefined);
  assert.equal(saved.refresh_token, undefined);
  assert.equal(saved.disconnected_by, USER);
  assert.equal(new URLSearchParams(fetch.requests[0].init.body).get('token'), 'RT1');
  assert.ok(!sm.calls.some((c) => c.kind === 'DeleteSecretCommand'));
  const status = await run({ action: 'status' }, { secretsManager: sm });
  assert.equal(status.connected, false);
});

test('Procore unreachable reads procore_unreachable, not a crash', async () => {
  const fetch = async () => { throw Object.assign(new Error('timeout'), { name: 'TimeoutError' }); };
  const state = signProcoreState(APP, { tenantId: TENANT, userId: USER, nowMs: NOW });
  const out = await run({ action: 'complete', code: 'abc', state }, { secretsManager: fakeSm(appSecret), fetch });
  assert.equal(out.statusCode, 502);
  assert.equal(out.error, 'procore_unreachable');
});

test('the module writes the database only through SQL 200\'s functions, for link and unlink, and never deletes a secret', () => {
  const src = read('aws/functions/api/procore.mjs');
  assert.ok(!/\b(INSERT|UPDATE|DELETE)\s/.test(src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '')));
  assert.ok(!src.includes('DeleteSecretCommand'));
  // One write switch: the side panel's link and unlink (aws/tests/procore-panel.test.mjs).
  assert.deepEqual(src.match(/write:\s*true/g), ['write: true']);
  assert.match(src, /procoreActionWrites\(event\) \? \{ \.\.\.deps, write: true, commit: true \} : deps/);
  assert.ok(!/console\.(log|info|warn|error)/.test(src));
});

test('website helpers: callback params, status, connected line, companies, authorize url check', () => {
  assert.deepEqual(procoreCallbackParams('?code=a&state=b'), { kind: 'code', code: 'a', state: 'b' });
  assert.deepEqual(procoreCallbackParams('?error=access_denied'), { kind: 'denied', error: 'access_denied' });
  assert.deepEqual(procoreCallbackParams(''), { kind: 'invalid' });
  const status = procoreStatusFrom({ available: true, connected: true, connected_at: 'x', procore_user: { id: 1, login: 'a@b.c', name: 'Ada' } });
  assert.equal(procoreConnectedLine(status), 'Connected as Ada (a@b.c)');
  assert.equal(procoreConnectedLine(procoreStatusFrom({ connected: false })), null);
  assert.equal(procoreStatusFrom({ available: false }).available, false);
  assert.deepEqual(procoreCompaniesFrom({ companies: 'nope' }), []);
  assert.equal(procoreCompaniesFrom({ companies: [{ id: 2, name: 'C', projects: [{ id: 3, name: 'P' }] }] })[0].projects[0].name, 'P');
  for (const bad of ['https://evil.example/oauth/authorize', 'http://login-sandbox.procore.com/oauth/authorize', 'https://login-sandbox.procore.com/other', 5]) {
    assert.equal(isProcoreAuthorizeUrl(bad), false);
  }
  assert.ok(isProcoreAuthorizeUrl(procoreAuthorizeUrl(STAGING, APP, 's.t')));
  assert.equal(procoreStateTenant('garbage'), null);
});

test('the website: card on Settings → Partners, callback route before the tenant catch-all', () => {
  const settings = read('src/components/white-label/WhiteLabelSettings.tsx');
  assert.match(settings, /<ProcoreConnectionCard tenantId=\{tenant\.id\} \/>/);
  const app = read('src/App.tsx');
  const callback = app.indexOf('path="/integrations/procore/callback"');
  assert.ok(callback > 0 && callback < app.indexOf('path="/:slug/*"'));
  const page = read('src/pages/ProcoreCallback.tsx');
  assert.match(page, /action: "complete"/);
  assert.match(page, /replaceState/);
});
