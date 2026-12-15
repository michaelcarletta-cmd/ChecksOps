/**
 * Automatic check deposits, a company's opt-in: the API route tenant-auto-deposit-optin and the
 * deposit.auto_optin two-factor step-up, on top of SQL 195 (applied by its own guarded steps; this
 * file never runs it). Owner 2026-12-15: "Any user from those companies can use this automation."
 * Turning on needs the member's own fresh step-up; turning off needs none. The SQL function is the
 * authority; the route checks the request's shape and maps the function's errors.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  AUTO_DEPOSIT_OPTIN_FUNCTION,
  AUTO_DEPOSIT_OPTIN_READ_SQL,
  AUTO_DEPOSIT_OPTIN_SET_SQL,
  AUTO_DEPOSIT_OPTIN_TOTP_ACTION,
  mapAutoDepositOptinSqlError,
  runTenantAutoDepositOptin,
} from '../functions/api/auto-deposit-optin.mjs';
import {
  AUTO_DEPOSIT_OPTIN_TOTP_ACTION as STEPUP_ENDPOINT_ACTION,
  insertAppStepUpLog,
  resolveFinancialStepUpBinding,
} from '../functions/api/auth-financial-totp.mjs';
import { CLASS_A_FUNCTIONS } from '../functions/api/app-services.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const TENANT = '33333333-3333-4333-8333-333333333333';
const OTHER_TENANT = '55555555-5555-4555-8555-555555555555';
const USER = '44444444-4444-4444-8444-444444444444';
const TEAMMATE = '77777777-7777-4777-8777-777777777777';
const SUB = 'c4386408-60e1-70e2-abb6-e6194e8e635f';
const ORIGIN_JTI = 'b2c3d4e5-aaaa-4bbb-8ccc-000011112222';
const LOGIN = `${SUB}:jti:${ORIGIN_JTI}`;
const CLAIMS = { sub: SUB, origin_jti: ORIGIN_JTI };
const mapping = { application_user_id: USER };
const STEPUP_ID = '88888888-8888-4888-8888-888888888888';

const pgError = (message, code) => Object.assign(new Error(message), { code });

/**
 * A fake pg client standing in for SQL 195: `setter(tenantId, enabled)` returns the function's jsonb
 * or throws what it raises; `row` is the company's tenant_auto_deposit_optins row.
 */
const fakeClient = ({ member = true, platformOwner = false, row = null, setter, missing = false, name = 'Ada Lovelace' } = {}) => {
  const queries = [];
  let stored = row ? { ...row } : null;
  return {
    queries,
    get stored() { return stored; },
    query: async (sql, params = []) => {
      const text = String(sql);
      queries.push({ sql: text, params });
      if (text.includes('FROM public.tenant_users')) return { rows: member && params[0] === TENANT && params[1] === USER ? [{ role: 'viewer' }] : [] };
      if (text.includes('is_master_owner')) return { rows: [{ is_master: false }] };
      if (text.includes('is_platform_owner')) return { rows: [{ is_owner: platformOwner }] };
      if (text.includes('aws_set_tenant_auto_deposit_optin')) {
        if (missing) throw pgError('function public.aws_set_tenant_auto_deposit_optin(uuid, boolean) does not exist', '42883');
        const result = setter(params[0], params[1]);
        stored = result.enabled
          ? { enabled: true, enabled_by: USER, enabled_at: new Date('2026-12-15T15:00:00Z'), disabled_at: null }
          : { ...(stored || {}), enabled: false, disabled_at: new Date('2026-12-15T16:00:00Z') };
        return { rows: [{ result }] };
      }
      if (text.includes('aws_tenant_auto_deposit_optin(')) {
        if (missing) throw pgError('function public.aws_tenant_auto_deposit_optin(uuid) does not exist', '42883');
        return { rows: [{ enabled: stored?.enabled === true }] };
      }
      if (text.includes('FROM public.tenant_auto_deposit_optins')) return { rows: stored ? [stored] : [] };
      if (text.includes('FROM public.profiles')) return { rows: name ? [{ name }] : [] };
      return { rows: [] };
    },
  };
};

const okSetter = (tenantId, enabled) => ({ ok: true, tenant_id: tenantId, enabled, stepup_log_id: enabled ? STEPUP_ID : null });
const run = (client, body) => runTenantAutoDepositOptin({ client, mapping, claims: CLAIMS, body: { tenant_id: TENANT, ...body }, spoof: [] });
const writes = (client) => client.queries.filter((q) => q.sql.includes('aws_set_tenant_auto_deposit_optin'));

test('the action key and the route name are the ones SQL 195 and the website use', () => {
  assert.equal(AUTO_DEPOSIT_OPTIN_TOTP_ACTION, 'deposit.auto_optin');
  assert.equal(AUTO_DEPOSIT_OPTIN_FUNCTION, 'tenant-auto-deposit-optin');
  // The step-up endpoint keeps its own copy of the key (it must load whatever this module's live state).
  assert.equal(STEPUP_ENDPOINT_ACTION, AUTO_DEPOSIT_OPTIN_TOTP_ACTION);
  const sql = read('aws/workflows/sql/195_tenant_auto_deposit_optin.sql');
  assert.match(sql, /AND s\.action_key = 'deposit\.auto_optin'/);
  assert.match(sql, /\(s\.metadata->>'source'\) = 'app_financial_totp'/);
  assert.match(sql, /FUNCTION public\.aws_set_tenant_auto_deposit_optin\(p_tenant_id uuid, p_enabled boolean\)/);
  assert.match(sql, /FUNCTION public\.aws_tenant_auto_deposit_optin\(p_tenant_id uuid\)/);
  for (const raised of ['auto_deposit_optin_invalid', 'auto_deposit_optin_forbidden', 'auto_deposit_optin_tenant_not_found', 'auto_deposit_optin_stepup_required']) {
    assert.match(sql, new RegExp(`RAISE EXCEPTION '${raised}'`), raised);
  }
  const lib = read('src/lib/autoDepositOptin.ts');
  assert.match(lib, /export const AUTO_DEPOSIT_OPTIN_FUNCTION = "tenant-auto-deposit-optin";/);
  assert.match(lib, /export const AUTO_DEPOSIT_OPTIN_TOTP_ACTION = "deposit\.auto_optin";/);
});

test('step-up endpoint: deposit.auto_optin binds the company and this login, for a member of that company only', async () => {
  const client = {
    query: async (sql, params = []) => (/tenant_users/.test(sql)
      ? { rows: params[0] === USER ? [{ tenant_id: TENANT, role: 'viewer' }] : [] }
      : { rows: [] }),
  };
  const bind = (body, claims = CLAIMS, who = USER) => resolveFinancialStepUpBinding({
    client, mapping: { application_user_id: who }, claims, body, spoof: {},
  });
  const bound = await bind({ action_key: 'deposit.auto_optin', tenant_id: TENANT });
  assert.equal(bound.ok, true, JSON.stringify(bound));
  assert.equal(bound.kind, 'login_session');
  assert.equal(bound.actionKey, 'deposit.auto_optin');
  assert.equal(bound.tenantId, TENANT);
  assert.equal(bound.loginSession, LOGIN);
  // Any role is enough (the role column is not read); a non-member, another company and no company are refused.
  const foreign = await bind({ action_key: 'deposit.auto_optin', tenant_id: OTHER_TENANT });
  assert.equal(foreign.statusCode, 403);
  assert.equal(foreign.error, 'cross_tenant_denied');
  const outsider = await bind({ action_key: 'deposit.auto_optin', tenant_id: TENANT }, CLAIMS, TEAMMATE);
  assert.equal(outsider.statusCode, 403);
  const noTenant = await bind({ action_key: 'deposit.auto_optin' });
  assert.equal(noTenant.statusCode, 400);
  assert.equal(noTenant.error, 'tenant_id is required');
  const unbound = await bind({ action_key: 'deposit.auto_optin', tenant_id: TENANT }, { sub: SUB });
  assert.equal(unbound.error, 'login_session_unbound');
});

test('step-up endpoint: an action key the server does not know still answers action_mismatch', async () => {
  const client = { query: async () => ({ rows: [{ tenant_id: TENANT, role: 'viewer' }] }) };
  for (const actionKey of ['deposit.auto_optin_all', 'deposit.auto', 'auto_optin', 'DEPOSIT.AUTO_OPTIN']) {
    const refused = await resolveFinancialStepUpBinding({
      client, mapping, claims: CLAIMS, body: { action_key: actionKey, tenant_id: TENANT }, spoof: {},
    });
    assert.equal(refused.statusCode, 409, actionKey);
    assert.equal(refused.error, 'action_mismatch', actionKey);
  }
});

test('the recorded step-up row is the one SQL 195 looks for: this user, this company, the action key, source app_financial_totp', async () => {
  const queries = [];
  const client = {
    query: async (sql, params = []) => {
      queries.push({ sql: String(sql), params });
      return { rows: /INSERT INTO public\.financial_stepup_log/.test(sql) ? [{ id: STEPUP_ID, created_at: new Date() }] : [] };
    },
  };
  const recorded = await insertAppStepUpLog(client, mapping, {
    ok: true, kind: 'login_session', tenantId: TENANT, loginSession: LOGIN, actionKey: AUTO_DEPOSIT_OPTIN_TOTP_ACTION,
  });
  assert.equal(recorded.ok, true);
  assert.equal(recorded.tenant_id, TENANT);
  const insert = queries.find((q) => /INSERT INTO public\.financial_stepup_log/.test(q.sql));
  assert.match(insert.sql, /\(user_id, tenant_id, action_key, factor_type, succeeded, metadata\)/);
  assert.match(insert.sql, /'totp', true/);
  assert.deepEqual(insert.params.slice(0, 3), [USER, TENANT, 'deposit.auto_optin']);
  assert.deepEqual(JSON.parse(insert.params[3]), { login_session: LOGIN, operation: 'deposit.auto_optin', source: 'app_financial_totp' });
});

test('get: a member reads the flag through the SQL 195 reader, with who turned it on and when; no write', async () => {
  const off = fakeClient();
  const none = await run(off, { action: 'get' });
  assert.equal(none.ok, true, JSON.stringify(none));
  assert.deepEqual(none.optin, { tenant_id: TENANT, enabled: false, enabled_at: null, enabled_by_name: null, enabled_by_you: false });
  assert.ok(off.queries.some((q) => q.sql === AUTO_DEPOSIT_OPTIN_READ_SQL && q.params[0] === TENANT));
  assert.equal(writes(off).length, 0);

  const on = fakeClient({ row: { enabled: true, enabled_by: TEAMMATE, enabled_at: '2026-12-15T15:00:00.000Z', disabled_at: null } });
  const result = await run(on, {});
  assert.deepEqual(result.optin, {
    tenant_id: TENANT, enabled: true, enabled_at: '2026-12-15T15:00:00.000Z', enabled_by_name: 'Ada Lovelace', enabled_by_you: false,
  });
  const mine = await run(fakeClient({ row: { enabled: true, enabled_by: USER, enabled_at: new Date('2026-12-15T15:00:00Z') } }), { action: 'get' });
  assert.equal(mine.optin.enabled_by_you, true);
  // A row that is off keeps its last turn-on in the table; the card is not told about it.
  const wasOn = await run(fakeClient({ row: { enabled: false, enabled_by: USER, enabled_at: '2026-12-01T00:00:00Z' } }), { action: 'get' });
  assert.deepEqual(wasOn.optin, { tenant_id: TENANT, enabled: false, enabled_at: null, enabled_by_name: null, enabled_by_you: false });
});

test('get: not a member and not the platform owner is refused before any read; the platform owner may read', async () => {
  const outsider = fakeClient({ member: false });
  const denied = await run(outsider, { action: 'get' });
  assert.equal(denied.statusCode, 403);
  assert.equal(denied.error, 'cross_tenant_denied');
  assert.ok(!outsider.queries.some((q) => /auto_deposit_optin/.test(q.sql)));
  const owner = await run(fakeClient({ member: false, platformOwner: true }), { action: 'get' });
  assert.equal(owner.ok, true);
});

test('set: calls SQL 195\'s setter once with the company and a real boolean, and answers what it wrote', async () => {
  const client = fakeClient({ setter: okSetter });
  const on = await run(client, { action: 'set', enabled: true });
  assert.equal(on.ok, true, JSON.stringify(on));
  assert.equal(on.statusCode, 200);
  assert.equal(on.optin.enabled, true);
  assert.equal(on.optin.enabled_by_you, true);
  assert.equal(on.stepup_id, STEPUP_ID);
  assert.equal(writes(client).length, 1);
  assert.equal(writes(client)[0].sql, AUTO_DEPOSIT_OPTIN_SET_SQL);
  assert.deepEqual(writes(client)[0].params, [TENANT, true]);
  // The route writes nothing itself: no INSERT, UPDATE or DELETE of its own, and no step-up read.
  assert.ok(!client.queries.some((q) => /^\s*(INSERT|UPDATE|DELETE)\b/i.test(q.sql)));
  assert.ok(!client.queries.some((q) => q.sql.includes('financial_stepup_log')));

  const off = await run(client, { action: 'set', enabled: false });
  assert.equal(off.ok, true, JSON.stringify(off));
  assert.equal(off.optin.enabled, false);
  assert.equal(off.stepup_id, null);
  assert.deepEqual(writes(client)[1].params, [TENANT, false]);
});

test('set: the request must name a company, a known action and true or false; nothing else reaches the database', async () => {
  for (const [body, error] of [
    [{ tenant_id: 'not-a-uuid', action: 'set', enabled: true }, 'missing_tenant'],
    [{ tenant_id: '', action: 'get' }, 'missing_tenant'],
    [{ action: 'delete', enabled: false }, 'invalid_action'],
    [{ action: 'set' }, 'invalid_field'],
    [{ action: 'set', enabled: 'true' }, 'invalid_field'],
    [{ action: 'set', enabled: 'false' }, 'invalid_field'],
    [{ action: 'set', enabled: 1 }, 'invalid_field'],
    [{ action: 'set', enabled: null }, 'invalid_field'],
  ]) {
    const client = fakeClient({ setter: okSetter });
    const result = await run(client, body);
    assert.equal(result.statusCode, 400, JSON.stringify(body));
    assert.equal(result.error, error, JSON.stringify(body));
    assert.equal(client.queries.length, 0, JSON.stringify(body));
  }
});

test('set: each error SQL 195 raises has its own answer; step-up required asks the website for the code', async () => {
  const cases = [
    ['auto_deposit_optin_stepup_required', '42501', 401, 'totp_required'],
    ['auto_deposit_optin_forbidden', '42501', 403, 'not_authorized'],
    ['auto_deposit_optin_tenant_not_found', 'P0002', 404, 'tenant_not_found'],
    ['auto_deposit_optin_invalid', '22023', 400, 'invalid_request'],
  ];
  for (const [message, code, statusCode, error] of cases) {
    const client = fakeClient({ setter: () => { throw pgError(message, code); } });
    const result = await run(client, { action: 'set', enabled: true });
    assert.equal(result.ok, false, message);
    assert.equal(result.statusCode, statusCode, message);
    assert.equal(result.error, error, message);
    // The refused call is rolled back to its savepoint, so the request's transaction stays usable.
    const names = client.queries.map((q) => q.sql);
    assert.ok(names.indexOf('SAVEPOINT auto_deposit_optin_set') < names.indexOf('ROLLBACK TO SAVEPOINT auto_deposit_optin_set'), message);
    assert.equal(client.stored, null, message);
  }
  const stepUp = await run(fakeClient({ setter: () => { throw pgError('auto_deposit_optin_stepup_required', '42501'); } }), { action: 'set', enabled: true });
  assert.equal(stepUp.actionKey, 'deposit.auto_optin');
  assert.equal(mapAutoDepositOptinSqlError(pgError('auto_deposit_optin_stepup_required', '42501')).actionKey, AUTO_DEPOSIT_OPTIN_TOTP_ACTION);
});

test('set: an error that is not SQL 195\'s own is not dressed up as one; a result that does not match is not reported as saved', async () => {
  assert.equal(mapAutoDepositOptinSqlError(pgError('permission denied for table tenant_auto_deposit_optins', '42501')), null);
  assert.equal(mapAutoDepositOptinSqlError(pgError('deadlock detected', '40P01')), null);
  const client = fakeClient({ setter: () => { throw pgError('deadlock detected', '40P01'); } });
  await assert.rejects(run(client, { action: 'set', enabled: true }), /deadlock detected/);

  for (const result of [{ ok: true, enabled: false }, { ok: false, enabled: true }, null]) {
    const wrong = await run(fakeClient({ setter: () => result ?? {} }), { action: 'set', enabled: true });
    assert.equal(wrong.statusCode, 409, JSON.stringify(result));
    assert.equal(wrong.error, 'auto_deposit_optin_not_applied');
  }
});

test('where SQL 195 is not applied the route answers 503 not ready for get and set', async () => {
  const get = await run(fakeClient({ missing: true }), { action: 'get' });
  assert.equal(get.statusCode, 503, JSON.stringify(get));
  assert.equal(get.error, 'auto_deposit_optin_not_ready');
  const set = await run(fakeClient({ missing: true }), { action: 'set', enabled: false });
  assert.equal(set.statusCode, 503);
  assert.equal(set.error, 'auto_deposit_optin_not_ready');
  assert.equal(mapAutoDepositOptinSqlError(pgError('relation "public.tenant_auto_deposit_optins" does not exist', '42P01')).statusCode, 503);
});

test('the route is a Class A app service, dispatched to this handler, in a committed write transaction', () => {
  assert.ok(CLASS_A_FUNCTIONS.has('tenant-auto-deposit-optin'));
  const appServices = read('aws/functions/api/app-services.mjs');
  assert.match(appServices, /^  'tenant-auto-deposit-optin',$/m);
  assert.match(appServices, /case 'tenant-auto-deposit-optin':\n\s+return handleTenantAutoDepositOptin\(event\);/);
  const handler = read('aws/functions/api/auto-deposit-optin.mjs');
  assert.match(handler, /withIdentity\(\s*event, runTenantAutoDepositOptin, \{ write: true, commit: true, \.\.\.deps \},\s*\)/);
  // The route calls the two SQL 195 functions and reads its table; it never writes a table or a step-up row itself.
  assert.doesNotMatch(handler, /INSERT INTO|UPDATE public|DELETE FROM|stepup_writer/);
  const totp = read('aws/functions/api/auth-financial-totp.mjs');
  assert.match(totp, /if \(actionKey === AUTO_DEPOSIT_OPTIN_TOTP_ACTION\) \{\s*return resolveWalletFundStepUpBinding\(\{ client, mapping, claims, body, spoof \}, AUTO_DEPOSIT_OPTIN_TOTP_ACTION\);/);
  assert.doesNotMatch(totp, /auto-deposit-optin\.mjs'\)/, 'the step-up endpoint does not import the route module');
});
