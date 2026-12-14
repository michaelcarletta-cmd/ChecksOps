/**
 * A tenant's own Check Alt FI key (providers/checkalt-tenant-fi-key.mjs): Secrets Manager only, one secret per tenant
 * under checksops/<staging|production>/checkalt-tenant-fi-key/<tenant_id>; the platform key when a tenant has none;
 * fail closed when a tenant's secret cannot be read; the save action needs the platform owner and a fresh
 * authenticator code, and the key never appears in a reply, a log line or the database. No AWS call: a fake
 * Secrets Manager client.
 *
 * Run: node --experimental-strip-types --test aws/tests/checkalt-tenant-fi-key-api.test.mjs
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  CHECKALT_FI_KEY_CHANGE_ACTION,
  CHECKALT_SET_FI_KEY_ACTION,
  TENANT_FI_KEY_CACHE_MS,
  clearTenantFiKeyCache,
  describeTenantFiKey,
  loadTenantFiKey,
  parseTenantFiKey,
  saveTenantFiKey,
  tenantFiKeySecretName,
  withTenantFiKey,
} from '../functions/api/providers/checkalt-tenant-fi-key.mjs';
import {
  handleProductionCheckAltRegister,
  handleProductionCheckAltSetFiKey,
} from '../functions/api/providers/production/checkalt-register.mjs';

const TENANT = '2eff5f1a-929d-4ce3-9a8b-cd96b98df42a';
const OTHER = '9a0b7c55-1d2e-4f60-8a9b-0c1d2e3f4a5b';
// Test value only; shaped like an opaque key.
const KEY = 'TEST-ONLY-fikey-0123456789abcdef';
const PLATFORM_CFG = { merchant: 'm', fi_key: 'PLATFORM-TEST-KEY', base_url: 'https://api.checkalt.com' };

const awsError = (name) => Object.assign(new Error(`${name}: test`), { name });

/** A fake Secrets Manager: a map of name -> SecretString, plus scripted failures. */
const fakeSm = (secrets = {}, { failGet, failCreate, failPut, changed = '2026-12-05T18:00:00.000Z' } = {}) => {
  const calls = [];
  return {
    calls,
    secrets,
    send: async (command) => {
      const op = command.constructor.name;
      const input = command.input;
      calls.push({ op, input });
      if (op === 'GetSecretValueCommand') {
        if (failGet) throw awsError(failGet);
        if (!(input.SecretId in secrets)) throw awsError('ResourceNotFoundException');
        return { SecretString: secrets[input.SecretId] };
      }
      if (op === 'DescribeSecretCommand') {
        if (failGet) throw awsError(failGet);
        if (!(input.SecretId in secrets)) throw awsError('ResourceNotFoundException');
        return { Name: input.SecretId, LastChangedDate: new Date(changed) };
      }
      if (op === 'CreateSecretCommand') {
        if (failCreate) throw awsError(failCreate);
        if (input.Name in secrets) throw awsError('ResourceExistsException');
        secrets[input.Name] = input.SecretString;
        return {};
      }
      if (op === 'PutSecretValueCommand') {
        if (failPut) throw awsError(failPut);
        secrets[input.SecretId] = input.SecretString;
        return {};
      }
      throw new Error(`unexpected ${op}`);
    },
  };
};

const prodName = (id = TENANT) => `checksops/production/checkalt-tenant-fi-key/${id}`;

test('1 the secret path: staging -> staging, production and production-prep -> production, anything else none', () => {
  assert.equal(tenantFiKeySecretName(TENANT, 'staging'), `checksops/staging/checkalt-tenant-fi-key/${TENANT}`);
  assert.equal(tenantFiKeySecretName(TENANT, 'production'), prodName());
  assert.equal(tenantFiKeySecretName(TENANT, 'production-prep'), prodName());
  assert.equal(tenantFiKeySecretName(TENANT.toUpperCase(), 'production-prep'), prodName());
  for (const env of [undefined, '', 'prod', 'dev', 'uat']) assert.equal(tenantFiKeySecretName(TENANT, env), null, String(env));
  for (const id of ['', 'x', '../providers', `${TENANT}/x`, null]) assert.equal(tenantFiKeySecretName(id, 'production'), null, String(id));
});

test('2 the key: trimmed, 1-256 printable characters, no spaces or line breaks; refusals never echo it', () => {
  assert.deepEqual(parseTenantFiKey({ tenant_fi_key: `  ${KEY}\n` }), { value: KEY });
  for (const bad of [undefined, null, 42, '', '   ', 'has space', 'line\nbreak', 'tab\there', 'x'.repeat(257), 'é-key']) {
    const out = parseTenantFiKey({ tenant_fi_key: bad });
    assert.equal(out.value, undefined, String(bad));
    assert.equal(out.field, 'tenant_fi_key');
    assert.ok(!JSON.stringify(out).includes(String(bad).trim() || '\u0000'), String(bad));
  }
  // fi_key / fiKey stay refused as browser-supplied provider config; only tenant_fi_key is read.
  assert.equal(parseTenantFiKey({ fi_key: KEY }).value, undefined);
  assert.equal(parseTenantFiKey({ fiKey: KEY }).value, undefined);
});

test('3 load: own key, none (null), and any other failure throws unreadable; cached for the TTL', async () => {
  clearTenantFiKeyCache();
  const sm = fakeSm({ [prodName()]: JSON.stringify({ fiKey: KEY }) });
  assert.equal(await loadTenantFiKey(TENANT, { env: 'production-prep', secretsManager: sm, nowMs: 1000 }), KEY);
  assert.equal(await loadTenantFiKey(OTHER, { env: 'production-prep', secretsManager: sm, nowMs: 1000 }), null);
  const before = sm.calls.length;
  assert.equal(await loadTenantFiKey(TENANT, { env: 'production-prep', secretsManager: sm, nowMs: 1000 + TENANT_FI_KEY_CACHE_MS - 1 }), KEY);
  assert.equal(sm.calls.length, before, 'served from the cache');
  await loadTenantFiKey(TENANT, { env: 'production-prep', secretsManager: sm, nowMs: 1000 + TENANT_FI_KEY_CACHE_MS });
  assert.equal(sm.calls.length, before + 1, 'read again after the TTL');

  for (const failGet of ['AccessDeniedException', 'ThrottlingException', 'InternalServiceError']) {
    clearTenantFiKeyCache();
    await assert.rejects(
      loadTenantFiKey(TENANT, { env: 'production-prep', secretsManager: fakeSm({}, { failGet }) }),
      (error) => error.code === 'tenant_fi_key_unreadable' && error.awsError === failGet && !String(error.message).includes(KEY),
    );
  }
  clearTenantFiKeyCache();
  await assert.rejects(
    loadTenantFiKey(TENANT, { env: 'production-prep', secretsManager: fakeSm({ [prodName()]: 'not json' }) }),
    (error) => error.code === 'tenant_fi_key_unreadable',
  );
  clearTenantFiKeyCache();
  assert.equal(await loadTenantFiKey(TENANT, { env: 'production-prep', secretsManager: fakeSm({ [prodName()]: '{"fiKey":"  "}' }) }), null);
});

test('4 withTenantFiKey: the tenant key replaces only fi_key; none -> platform key; unreadable -> 503, nothing sent', async () => {
  clearTenantFiKeyCache();
  const sm = fakeSm({ [prodName()]: JSON.stringify({ fiKey: KEY }) });
  const own = await withTenantFiKey(PLATFORM_CFG, TENANT, { env: 'production-prep', secretsManager: sm });
  assert.equal(own.ok, true);
  assert.equal(own.fiKeySource, 'tenant');
  assert.deepEqual(own.cfg, { ...PLATFORM_CFG, fi_key: KEY });
  assert.equal(PLATFORM_CFG.fi_key, 'PLATFORM-TEST-KEY', 'the platform cfg is not mutated');

  const none = await withTenantFiKey(PLATFORM_CFG, OTHER, { env: 'production-prep', secretsManager: sm });
  assert.deepEqual(none, { ok: true, cfg: PLATFORM_CFG, fiKeySource: 'platform' });

  clearTenantFiKeyCache();
  const denied = await withTenantFiKey(PLATFORM_CFG, TENANT, {
    env: 'production-prep', secretsManager: fakeSm({}, { failGet: 'AccessDeniedException' }),
  });
  assert.equal(denied.ok, false);
  assert.equal(denied.statusCode, 503);
  assert.equal(denied.error, 'tenant_fi_key_unreadable');
  assert.equal(denied.liveProviderCalled, false);
  assert.equal(denied.cfg, undefined, 'no cfg: the caller cannot fall back to the platform key');

  // No staging/production environment (tests, local runs): no secret path, the platform key, no AWS call.
  const local = fakeSm({ [prodName()]: JSON.stringify({ fiKey: KEY }) });
  assert.deepEqual(await withTenantFiKey(PLATFORM_CFG, TENANT, { env: '', secretsManager: local }), { ok: true, cfg: PLATFORM_CFG, fiKeySource: 'platform' });
  assert.equal(local.calls.length, 0);
});

test('5 save: creates the secret, then puts a new version; the stored value is {"fiKey"} only; failures change nothing', async () => {
  clearTenantFiKeyCache();
  const sm = fakeSm({});
  assert.deepEqual(await saveTenantFiKey(TENANT, KEY, { env: 'production-prep', secretsManager: sm }), { ok: true, created: true });
  assert.deepEqual(JSON.parse(sm.secrets[prodName()]), { fiKey: KEY });
  const create = sm.calls.find((c) => c.op === 'CreateSecretCommand').input;
  assert.equal(create.Name, prodName());
  assert.ok(!create.Description.includes(KEY));
  assert.equal(await loadTenantFiKey(TENANT, { env: 'production-prep', secretsManager: sm }), KEY);

  assert.deepEqual(await saveTenantFiKey(TENANT, 'TEST-ONLY-second', { env: 'production-prep', secretsManager: sm }), { ok: true, created: false });
  assert.deepEqual(JSON.parse(sm.secrets[prodName()]), { fiKey: 'TEST-ONLY-second' });
  assert.equal(await loadTenantFiKey(TENANT, { env: 'production-prep', secretsManager: sm }), 'TEST-ONLY-second', 'this container sees the new key at once');

  const failed = await saveTenantFiKey(OTHER, KEY, { env: 'production-prep', secretsManager: fakeSm({}, { failCreate: 'AccessDeniedException' }) });
  assert.equal(failed.ok, false);
  assert.equal(failed.error, 'secrets_write_failed');
  assert.equal(failed.awsError, 'AccessDeniedException');
  assert.ok(!JSON.stringify(failed).includes(KEY));

  const noEnv = await saveTenantFiKey(TENANT, KEY, { env: '', secretsManager: fakeSm({}) });
  assert.equal(noEnv.ok, false);
  assert.equal(noEnv.error, 'environment_unknown');
});

test('6 describe: configured and the last change date, never the value', async () => {
  const sm = fakeSm({ [prodName()]: JSON.stringify({ fiKey: KEY }) });
  const set = await describeTenantFiKey(TENANT, { env: 'production-prep', secretsManager: sm });
  assert.deepEqual(set, { configured: true, updated_at: '2026-12-05T18:00:00.000Z', source: 'tenant', readable: true });
  assert.ok(!sm.calls.some((c) => c.op === 'GetSecretValueCommand'), 'status never reads the value');
  assert.deepEqual(await describeTenantFiKey(OTHER, { env: 'production-prep', secretsManager: sm }), {
    configured: false, updated_at: null, source: 'platform', readable: true,
  });
  const denied = await describeTenantFiKey(TENANT, { env: 'production-prep', secretsManager: fakeSm({}, { failGet: 'AccessDeniedException' }) });
  assert.equal(denied.configured, false);
  assert.equal(denied.readable, false);
  assert.equal(denied.source, 'unknown');
});

/** A database for the save action: platform owner or not, the tenant present or not. Records every query. */
const fakeClient = ({ owner = true, tenantExists = true } = {}) => {
  const queries = [];
  return {
    queries,
    query: async (sql, params = []) => {
      const text = String(sql);
      queries.push({ sql: text, params });
      if (text.includes('is_platform_owner()')) return { rows: [{ is_owner: owner }] };
      if (text.includes('FROM public.tenants WHERE id = $1::uuid')) return { rows: [{ tenant_exists: tenantExists }] };
      return { rows: [] };
    },
  };
};

const saveDeps = (overrides = {}) => {
  const calls = { verify: [], save: [] };
  return {
    calls,
    deps: {
      verifyAccountChangeCode: async (args) => { calls.verify.push(args); return { ok: true, stepupId: 'stepup-1' }; },
      saveTenantFiKey: async (tenantId, value) => { calls.save.push({ tenantId, value }); return { ok: true, created: true }; },
      describeTenantFiKey: async () => ({ configured: true, updated_at: '2026-12-05T18:00:00.000Z', source: 'tenant', readable: true }),
      ...overrides,
    },
  };
};

const mapping = { application_user_id: 'abd3c2a0-6dc0-4680-92dd-a013e1141c91' };
const claims = { sub: 'c4386408-60e1-70e2-abb6-e6194e8e635f', origin_jti: 'j', auth_time: 1 };

test('7 save action: platform owner only; a fresh authenticator code under its own step-up action; the key never returned or logged', async () => {
  const logged = [];
  const originalLog = console.log;
  console.log = (...args) => { logged.push(args.join(' ')); };
  try {
    const body = { tenant_id: TENANT, action: CHECKALT_SET_FI_KEY_ACTION, tenant_fi_key: KEY, totp_code: '123456' };
    const { calls, deps } = saveDeps();
    const out = await handleProductionCheckAltRegister({ client: fakeClient(), mapping, claims, body, spoof: [], deps });
    assert.equal(out.ok, true, JSON.stringify(out));
    assert.equal(out.action, CHECKALT_SET_FI_KEY_ACTION);
    assert.deepEqual(out.fi_key, { configured: true, updated_at: '2026-12-05T18:00:00.000Z', source: 'tenant', readable: true });
    assert.equal(out.liveProviderCalled, false);
    assert.equal(out.secretWritten, true);
    assert.deepEqual(calls.save, [{ tenantId: TENANT, value: KEY }]);
    assert.equal(calls.verify.length, 1);
    assert.equal(calls.verify[0].actionKey, CHECKALT_FI_KEY_CHANGE_ACTION);
    assert.equal(calls.verify[0].code, '123456');
    assert.ok(!JSON.stringify(out).includes(KEY), 'the reply never carries the key');
    assert.ok(!logged.join('\n').includes(KEY), 'no log line carries the key');
    assert.ok(logged.some((line) => line.includes('checkalt_tenant_fi_key_saved')));
  } finally {
    console.log = originalLog;
  }

  // Not the platform owner: refused before anything else.
  {
    const { calls, deps } = saveDeps();
    const client = fakeClient({ owner: false });
    const out = await handleProductionCheckAltRegister({
      client, mapping, claims, body: { tenant_id: TENANT, action: CHECKALT_SET_FI_KEY_ACTION, tenant_fi_key: KEY, totp_code: '123456' }, spoof: [], deps,
    });
    assert.equal(out.statusCode, 403);
    assert.equal(out.error, 'not_authorized');
    assert.equal(calls.save.length + calls.verify.length, 0);
  }
});

test('8 save action refusals: no code, bad key, bad tenant, unknown tenant, wrong code, write failure; nothing saved', async () => {
  const run = async (body, overrides = {}, clientOpts = {}) => {
    const { calls, deps } = saveDeps(overrides);
    const client = fakeClient(clientOpts);
    const out = await handleProductionCheckAltSetFiKey({ client, mapping, claims, body: { action: CHECKALT_SET_FI_KEY_ACTION, ...body }, spoof: [], deps });
    assert.ok(!JSON.stringify(out).includes(KEY), 'no refusal echoes the key');
    assert.ok(!client.queries.some((q) => /INSERT|UPDATE|DELETE/i.test(q.sql)), 'no database write from this action');
    return { out, calls };
  };
  {
    const { out, calls } = await run({ tenant_id: TENANT, tenant_fi_key: KEY });
    assert.equal(out.statusCode, 403);
    assert.equal(out.error, 'fi_key_change_code_required');
    assert.equal(out.code_required, true);
    assert.equal(calls.save.length, 0);
  }
  {
    const { out, calls } = await run({ tenant_id: TENANT, tenant_fi_key: 'has space', totp_code: '123456' });
    assert.equal(out.statusCode, 400);
    assert.equal(out.field, 'tenant_fi_key');
    assert.equal(calls.verify.length + calls.save.length, 0);
  }
  {
    const { out } = await run({ tenant_id: 'not-a-uuid', tenant_fi_key: KEY, totp_code: '123456' });
    assert.equal(out.statusCode, 400);
    assert.equal(out.field, 'tenant_id');
  }
  {
    const { out, calls } = await run({ tenant_id: TENANT, tenant_fi_key: KEY, totp_code: '123456' }, {}, { tenantExists: false });
    assert.equal(out.statusCode, 404);
    assert.equal(calls.verify.length + calls.save.length, 0);
  }
  {
    const { out, calls } = await run({ tenant_id: TENANT, tenant_fi_key: KEY, totp_code: '000000' }, {
      verifyAccountChangeCode: async () => ({ ok: false, statusCode: 401, error: 'code_rejected' }),
    });
    assert.equal(out.statusCode, 401);
    assert.equal(out.error, 'code_rejected');
    assert.equal(calls.save.length, 0);
  }
  {
    const { out } = await run({ tenant_id: TENANT, tenant_fi_key: KEY, totp_code: '123456' }, {
      saveTenantFiKey: async () => ({ ok: false, statusCode: 502, error: 'secrets_write_failed', awsError: 'AccessDeniedException', message: 'x' }),
    });
    assert.equal(out.statusCode, 502);
    assert.equal(out.error, 'secrets_write_failed');
    assert.equal(out.awsError, 'AccessDeniedException');
  }
});

test('9 fi_key / fiKey in a register body stay refused as browser-supplied provider config', async () => {
  const { calls, deps } = saveDeps();
  for (const key of ['fi_key', 'fiKey']) {
    const out = await handleProductionCheckAltRegister({
      client: fakeClient(), mapping, claims, body: { tenant_id: TENANT, action: CHECKALT_SET_FI_KEY_ACTION, [key]: KEY, totp_code: '123456' }, spoof: [], deps,
    });
    assert.equal(out.statusCode, 400);
    assert.equal(out.error, 'untrusted_provider_config');
  }
  assert.equal(calls.save.length, 0);
});

test('10 every production Check Alt call site resolves the tenant key; nothing else reads the platform key past it', () => {
  const dir = new URL('../functions/api/providers/production/', import.meta.url);
  const sources = Object.fromEntries(['checkalt-submit.mjs', 'checkalt-approve.mjs', 'checkalt-poll.mjs', 'checkalt-status-reconcile.mjs', 'checkalt-register.mjs']
    .map((f) => [f, readFileSync(new URL(f, dir), 'utf8')]));
  for (const [file, src] of Object.entries(sources)) {
    assert.match(src, /import \{[^}]*withTenantFiKey[^}]*\} from '\.\.\/checkalt-tenant-fi-key\.mjs'/, file);
    const configs = (src.match(/loadProductionCheckAltConfig\(client/g) || []).length;
    const keyed = (src.match(/await withTenantFiKey\(/g) || []).length;
    assert.ok(configs >= 1 && keyed >= configs, `${file}: ${configs} config loads, ${keyed} tenant key resolutions`);
  }
  // Batch paths resolve per tenant, never once for the whole batch.
  assert.match(sources['checkalt-poll.mjs'], /cfgCache\.get\(row\.tenant_id\)/);
  assert.match(sources['checkalt-status-reconcile.mjs'], /cfgCache\.get\(row\.tenant_id\)/);
});

test('11 staging: set_fi_key saves through the same module (platform owner, own step-up action); UAT calls keep the UAT key', () => {
  const src = readFileSync(new URL('../functions/api/providers/parity/checkalt-functions.mjs', import.meta.url), 'utf8');
  const fn = src.slice(src.indexOf('const setUatTenantFiKey'), src.indexOf('const registerAccount = {'));
  assert.match(fn, /IS_PLATFORM_OWNER_SQL/);
  assert.match(fn, /verifyAccountChangeCode/);
  assert.match(fn, /actionKey: CHECKALT_FI_KEY_CHANGE_ACTION/);
  assert.match(fn, /saveTenantFiKey\)\(tenantId, parsed\.value/);
  assert.ok(fn.indexOf('IS_PLATFORM_OWNER_SQL') < fn.indexOf('verifyAccountChangeCode'), 'owner check first');
  assert.ok(fn.indexOf('verifyAccountChangeCode') < fn.indexOf('saveTenantFiKey)'), 'code before the write');
  assert.match(src, /if \(body\.action === CHECKALT_SET_FI_KEY_ACTION\) \{\n\s+return setUatTenantFiKey/);
  // The UAT overlay still takes the FI key from the UAT sandbox secret only.
  assert.match(src, /const uatCfg = \(uat\) => uatConfigOverlay\(\{[\s\S]*?fi_key: uat\.fiKey,/);
  assert.ok(!/withTenantFiKey/.test(src), 'staging UAT calls do not use tenant keys');
});

// Owner 2026-12-11: each tenant registers and deposits under its own FI key; only the system tenant (Freedom
// Adjustment) keeps the platform key. A new tenant has no key until one from Check Alt is entered in Integrations.
const fakeTenantClient = (systemTenantIds = [], { fail = false } = {}) => {
  const calls = [];
  return {
    calls,
    async query(sql, params) {
      calls.push({ sql, params });
      if (fail) throw Object.assign(new Error('db down'), { code: '08006' });
      return { rows: [{ is_system_tenant: systemTenantIds.includes(params[0]) }] };
    },
  };
};

test('12 requireOwnKey: only the system tenant may use the platform key; any other tenant without a key gets 409', async () => {
  clearTenantFiKeyCache();
  const deps = { env: 'production-prep', secretsManager: fakeSm({ [prodName()]: JSON.stringify({ fiKey: KEY }) }) };

  // A tenant with its own key: its key, no tenant lookup needed.
  const ownClient = fakeTenantClient();
  const own = await withTenantFiKey(PLATFORM_CFG, TENANT, deps, { client: ownClient, requireOwnKey: true });
  assert.equal(own.fiKeySource, 'tenant');
  assert.equal(own.cfg.fi_key, KEY);
  assert.equal(ownClient.calls.length, 0);

  // A new tenant with no key: refused, no cfg, nothing sent.
  const newClient = fakeTenantClient();
  const missing = await withTenantFiKey(PLATFORM_CFG, OTHER, deps, { client: newClient, requireOwnKey: true });
  assert.equal(missing.ok, false);
  assert.equal(missing.statusCode, 409);
  assert.equal(missing.error, 'tenant_fi_key_missing');
  assert.equal(missing.liveProviderCalled, false);
  assert.equal(missing.cfg, undefined, 'no cfg: the caller cannot fall back to the platform key');
  assert.match(missing.message, /Integrations/);
  assert.ok(!missing.message.includes('PLATFORM-TEST-KEY'));
  assert.deepEqual(newClient.calls[0].params, [OTHER]);

  // The system tenant with no key of its own: the platform key.
  const system = await withTenantFiKey(PLATFORM_CFG, OTHER, deps, { client: fakeTenantClient([OTHER]), requireOwnKey: true });
  assert.deepEqual(system, { ok: true, cfg: PLATFORM_CFG, fiKeySource: 'platform' });

  // The lookup fails: closed, not the platform key.
  const down = await withTenantFiKey(PLATFORM_CFG, OTHER, deps, { client: fakeTenantClient([], { fail: true }), requireOwnKey: true });
  assert.equal(down.ok, false);
  assert.equal(down.statusCode, 503);
  assert.equal(down.error, 'tenant_lookup_failed');
  assert.equal(down.cfg, undefined);

  // Without requireOwnKey (status, poll, approve of deposits already sent): unchanged, the platform key.
  const status = await withTenantFiKey(PLATFORM_CFG, OTHER, deps);
  assert.deepEqual(status, { ok: true, cfg: PLATFORM_CFG, fiKeySource: 'platform' });
});

test('13 registration, verify and a new deposit require the tenant own key; status, poll and approve do not', () => {
  const dir = new URL('../functions/api/providers/production/', import.meta.url);
  const read = (f) => readFileSync(new URL(f, dir), 'utf8');
  const register = read('checkalt-register.mjs');
  assert.match(register, /withTenantFiKey\(loadedCfg\.cfg, tenantId, deps, \{ client, requireOwnKey: opts\.requireOwnKey === true \}\)/);
  assert.equal((register.match(/loadSecretsAndConfig\(client, deps, input\.tenantId, \{ requireOwnKey: true \}\)/g) || []).length, 1,
    'the register action requires the own key');
  // Owner 2026-12-14: Verify user / Verify account ask with the tenant's own key too (no platform fallback).
  assert.equal((register.match(/loadSecretsAndConfig\(client, deps, tenantId, \{ requireOwnKey: true \}\)/g) || []).length, 1,
    'verify requires the own key');
  assert.ok(!/loadSecretsAndConfig\(client, deps, tenantId\);/.test(register), 'no lookup keeps the platform fallback');
  assert.match(read('checkalt-submit.mjs'), /withTenantFiKey\(loadedCfg\.cfg, check\.tenant_id, deps, \{ client, requireOwnKey: true \}\)/);
  for (const f of ['checkalt-approve.mjs', 'checkalt-poll.mjs', 'checkalt-status-reconcile.mjs']) {
    assert.ok(!/requireOwnKey/.test(read(f)), `${f}: deposits already sent keep the key they were sent with`);
  }
});
