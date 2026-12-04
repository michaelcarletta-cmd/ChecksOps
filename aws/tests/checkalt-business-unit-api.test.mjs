/**
 * SQL 179: the tenant's Check Alt business unit through the API (providers/checkalt-business-unit.mjs and
 * providers/production/checkalt-register.mjs). Production saves through SQL 179's setter only, never Check Alt; the
 * status reply carries bus_unit_id / bus_unit_name only once the setter exists. The staging side is in
 * api-provider-parity.test.mjs.
 *
 * Run: node --experimental-strip-types --test aws/tests/checkalt-business-unit-api.test.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { LOOKUP_MAPPING_SQL } from '../functions/api/identity.mjs';
import { handleProviderRequest } from '../functions/api/providers.mjs';
import {
  CHECKALT_BUSINESS_UNIT_SETTER,
  CHECKALT_SET_BUSINESS_UNIT_ACTION,
  businessUnitOf,
  parseBusinessUnitBody,
} from '../functions/api/providers/checkalt-business-unit.mjs';
import { BUSINESS_UNIT_SQL } from '../functions/api/providers/production/checkalt-register.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const TENANT = '2eff5f1a-929d-4ce3-9a8b-cd96b98df42a';
const APP = 'abd3c2a0-6dc0-4680-92dd-a013e1141c91';
const SUB = 'c4386408-60e1-70e2-abb6-e6194e8e635f';
const mapping = { application_user_id: APP, cognito_sub: SUB, email: 'owner@example.com', status: 'active' };
const sql179 = fs.readFileSync(path.join(ROOT, 'aws/workflows/sql/179_checkalt_tenant_business_unit.sql'), 'utf8');

const productionFlags = {
  AWS_PROVIDER_EXECUTION_ENABLED: 'true',
  AWS_CHECKALT_ENABLED: 'true',
  AWS_FINANCIAL_PERMISSIONS_ACTIVATED: 'true',
  AWS_PROVIDER_SANDBOX_EXECUTION_ENABLED: undefined,
  AWS_CHECKALT_STATUS_RECONCILE_ENABLED: undefined,
  PROVIDER_SECRETS_ARN: 'arn:aws:secretsmanager:us-east-1:000000000000:secret:checksops/production/providers',
};

const withEnv = async (vars, fn) => {
  const previous = {};
  for (const [key, value] of Object.entries(vars)) {
    previous[key] = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return await fn();
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
};

const pgError = (code, message, detail) => Object.assign(new Error(message), { code, detail });

/** A production database: SQL 179 applied or not, the tenant registered or not. */
const fakeClient = (state) => ({
  connect: async () => {},
  end: async () => {},
  query: async (sql, params = []) => {
    const text = String(sql);
    state.queries.push({ sql: text, params });
    if (/^(BEGIN|COMMIT|ROLLBACK|SET TRANSACTION|SAVEPOINT|RELEASE|ROLLBACK TO)/.test(text)) return { rows: [] };
    if (text.startsWith('SELECT set_config')) return { rows: [{ set_config: params[1] }] };
    if (text === LOOKUP_MAPPING_SQL) return { rows: params[0] === SUB ? [mapping] : [] };
    if (text.includes('is_platform_owner()')) return { rows: [{ is_owner: state.owner }] };
    if (text === BUSINESS_UNIT_SQL) {
      state.unitReads.push(params);
      return { rows: [{ supported: state.sql179, business_unit: state.sql179 && state.row ? { ...state.unit } : null }] };
    }
    if (text.includes('aws_platform_owner_set_checkalt_business_unit')) {
      state.setterCalls.push(params);
      if (state.setterError) throw state.setterError;
      if (!state.row) throw pgError('P0002', 'not_found');
      state.unit = { ...state.unit, ...JSON.parse(params[1]) };
      return { rows: [{ result: { ok: true, tenant_id: params[0], ...state.unit, updated_at: '2026-12-04T00:00:00Z' } }] };
    }
    if (text.includes('FROM public.checkalt_tenant_accounts')) return { rows: state.row ? [state.row] : [] };
    if (/INSERT|UPDATE|DELETE/.test(text)) state.otherWrites.push(text);
    return { rows: [] };
  },
});

const registeredRow = () => ({
  tenant_id: TENANT,
  sso_user_id: 'acme-depositor',
  deposit_account_number: '123456789',
  first_name: 'Acme',
  last_name: 'Owner',
  email: 'ops@acme.example',
  enabled: true,
  registered_at: '2026-10-15T00:00:00.000Z',
});

const newState = (extra = {}) => ({
  owner: true,
  sql179: true,
  row: registeredRow(),
  unit: { bus_unit_id: null, bus_unit_name: null },
  queries: [],
  unitReads: [],
  setterCalls: [],
  otherWrites: [],
  fetches: [],
  ...extra,
});

const call = (state, fn, body) => withEnv(productionFlags, () => handleProviderRequest(
  {
    rawPath: `/functions/v1/${fn}`,
    headers: { authorization: 'Bearer test-id-token' },
    body: JSON.stringify(body),
    requestContext: {
      stage: 'prod',
      http: { method: 'POST', path: `/functions/v1/${fn}` },
      authorizer: { jwt: { claims: { sub: SUB, email: 'owner@example.com', token_use: 'id' } } },
    },
  },
  `/functions/v1/${fn}`,
  'POST',
  {
    createClient: () => fakeClient(state),
    loadDatabaseCredentials: async () => ({ host: 'localhost', username: 'checksops', password: 'x', database: 'checksops' }),
    loadProductionSecrets: async () => { throw new Error('the business unit never loads provider secrets'); },
    fetchImpl: async (url) => { state.fetches.push(String(url)); throw new Error('the business unit never calls Check Alt'); },
  },
));

const setBody = (extra = {}) => ({ tenant_id: TENANT, action: CHECKALT_SET_BUSINESS_UNIT_ACTION, ...extra });

test('parse rules match SQL 179: digits up to 18, a name up to 200 with no control characters, absent unchanged, empty clears', () => {
  assert.deepEqual(parseBusinessUnitBody({ bus_unit_id: ' 207841 ', bus_unit_name: ' Freedom ' }), { values: { bus_unit_id: '207841', bus_unit_name: 'Freedom' } });
  assert.deepEqual(parseBusinessUnitBody({ bus_unit_id: 207841 }), { values: { bus_unit_id: '207841' } });
  assert.deepEqual(parseBusinessUnitBody({ bus_unit_name: 'x'.repeat(200) }), { values: { bus_unit_name: 'x'.repeat(200) } });
  assert.deepEqual(parseBusinessUnitBody({ bus_unit_id: null, bus_unit_name: '  ' }), { values: { bus_unit_id: null, bus_unit_name: null } });
  for (const bad of ['12A', '-1', '1.5', '1'.repeat(19), '207 841', -1, 1.5, true, {}, []]) {
    assert.equal(parseBusinessUnitBody({ bus_unit_id: bad }).field, 'bus_unit_id', JSON.stringify(bad));
  }
  for (const bad of ['x'.repeat(201), 'a\tb', 'a\nb', 'a\u007fb', 'a\u0085b', 12, false]) {
    assert.equal(parseBusinessUnitBody({ bus_unit_name: bad }).field, 'bus_unit_name', JSON.stringify(bad));
  }
  assert.equal(parseBusinessUnitBody({}).field, 'bus_unit_id');
  assert.equal(parseBusinessUnitBody({ tenant_id: TENANT, action: 'set_business_unit' }).values, undefined);
  // The same limits as the database, and the setter's exact signature.
  assert.match(sql179, /bus_unit_id ~ '\^\[0-9\]\{1,18\}\$'/);
  assert.match(sql179, /char_length\(bus_unit_name\) BETWEEN 1 AND 200/);
  assert.match(sql179, /FUNCTION public\.aws_platform_owner_set_checkalt_business_unit\(\s*_tenant_id uuid,\s*_values jsonb\s*\)/);
  assert.equal(CHECKALT_BUSINESS_UNIT_SETTER, 'public.aws_platform_owner_set_checkalt_business_unit(uuid, jsonb)');
  assert.deepEqual(businessUnitOf({ bus_unit_id: '', bus_unit_name: 7 }), { bus_unit_id: null, bus_unit_name: null });
});

test('production set_business_unit: the platform owner saves through SQL 179 only; no Check Alt, no registration write', async () => {
  const state = newState();
  const result = await call(state, 'checkalt-register-account', setBody({ bus_unit_id: ' 207841 ', bus_unit_name: 'Freedom Adjustment' }));
  assert.equal(result.statusCode, 200, JSON.stringify(result));
  assert.equal(result.success, true);
  assert.equal(result.action, 'set_business_unit');
  assert.equal(result.bus_unit_id, '207841');
  assert.equal(result.bus_unit_name, 'Freedom Adjustment');
  assert.equal(result.liveProviderCalled, false);
  assert.equal(result.productionRecordsMutated, true);
  assert.deepEqual(state.setterCalls, [[TENANT, JSON.stringify({ bus_unit_id: '207841', bus_unit_name: 'Freedom Adjustment' })]]);
  assert.deepEqual(state.unitReads, [[CHECKALT_BUSINESS_UNIT_SETTER, TENANT]]);
  assert.deepEqual(state.fetches, []);
  assert.deepEqual(state.otherWrites, []);
  assert.equal(state.queries.some((q) => q.sql.includes('aws_register_checkalt_tenant_account')), false);

  // Only the key sent is passed on: an absent key stays as it is in the database.
  const partial = newState();
  await call(partial, 'checkalt-register-account', setBody({ bus_unit_name: '' }));
  assert.deepEqual(partial.setterCalls, [[TENANT, JSON.stringify({ bus_unit_name: null })]]);
});

test('production set_business_unit refusals: non-owner, bad input, browser config, SQL 179 absent, unregistered, database errors', async () => {
  let state = newState({ owner: false });
  let result = await call(state, 'checkalt-register-account', setBody({ bus_unit_id: '1' }));
  assert.equal(result.statusCode, 403);
  assert.deepEqual(state.setterCalls, []);

  for (const [body, error, field] of [
    [setBody({ tenant_id: 'nope', bus_unit_id: '1' }), 'invalid_uuid', 'tenant_id'],
    [setBody({ bus_unit_id: '12A' }), 'invalid_field', 'bus_unit_id'],
    [setBody({ bus_unit_name: 'a\nb' }), 'invalid_field', 'bus_unit_name'],
    [setBody(), 'invalid_field', 'bus_unit_id'],
    [setBody({ bus_unit_id: '1', fi_key: 'mine' }), 'untrusted_provider_config', undefined],
  ]) {
    state = newState();
    result = await call(state, 'checkalt-register-account', body);
    assert.equal(result.statusCode, 400, JSON.stringify(body));
    assert.equal(result.error, error, JSON.stringify(body));
    if (field) assert.equal(result.field, field, JSON.stringify(body));
    assert.deepEqual(state.setterCalls, [], JSON.stringify(body));
  }

  state = newState({ sql179: false });
  result = await call(state, 'checkalt-register-account', setBody({ bus_unit_id: '1' }));
  assert.equal(result.statusCode, 503);
  assert.equal(result.error, 'business_unit_unavailable');
  assert.deepEqual(state.setterCalls, []);

  state = newState({ row: null });
  result = await call(state, 'checkalt-register-account', setBody({ bus_unit_id: '1' }));
  assert.equal(result.statusCode, 409);
  assert.equal(result.error, 'account_unregistered');

  for (const [error, status, code, field] of [
    [pgError('22023', 'invalid_value', 'bus_unit_name'), 400, 'invalid_field', 'bus_unit_name'],
    [pgError('22023', 'invalid_field', 'something_else'), 400, 'invalid_field', null],
    [pgError('42501', 'not_authorized'), 403, 'not_authorized', undefined],
  ]) {
    state = newState({ setterError: error });
    result = await call(state, 'checkalt-register-account', setBody({ bus_unit_id: '1' }));
    assert.equal(result.statusCode, status, error.message);
    assert.equal(result.error, code, error.message);
    if (field !== undefined) assert.equal(result.field, field, error.message);
    assert.deepEqual(state.fetches, [], error.message);
  }
});

test('production status: bus_unit_id and bus_unit_name once SQL 179 exists (null when unset), neither key before', async () => {
  let state = newState({ unit: { bus_unit_id: '207841', bus_unit_name: 'Freedom' } });
  let result = await call(state, 'checkalt-verify-account', { tenant_id: TENANT, action: 'status' });
  assert.equal(result.statusCode, 200, JSON.stringify(result));
  assert.equal(result.registered, true);
  assert.equal(result.bus_unit_id, '207841');
  assert.equal(result.bus_unit_name, 'Freedom');
  assert.equal(result.liveProviderCalled, false);

  state = newState();
  result = await call(state, 'checkalt-verify-account', { tenant_id: TENANT, action: 'status' });
  assert.equal(result.bus_unit_id, null);
  assert.equal(result.bus_unit_name, null);
  assert.equal(Object.hasOwn(result, 'bus_unit_id'), true);

  // Before SQL 179: the keys are absent, so the website shows its note instead of fields.
  state = newState({ sql179: false });
  result = await call(state, 'checkalt-verify-account', { tenant_id: TENANT, action: 'status' });
  assert.equal(result.statusCode, 200);
  assert.equal(result.registered, true);
  assert.equal(Object.hasOwn(result, 'bus_unit_id'), false);
  assert.equal(Object.hasOwn(result, 'bus_unit_name'), false);
  assert.deepEqual(state.fetches, []);
});

test('the status read takes the two values only, and only through to_regprocedure, so it runs before SQL 179', () => {
  assert.match(BUSINESS_UNIT_SQL, /to_regprocedure\(\$1\) IS NOT NULL AS supported/);
  assert.match(BUSINESS_UNIT_SQL, /'bus_unit_id', to_jsonb\(a\) -> 'bus_unit_id'/);
  assert.match(BUSINESS_UNIT_SQL, /'bus_unit_name', to_jsonb\(a\) -> 'bus_unit_name'/);
  // Naming the columns directly would fail before SQL 179 adds them.
  assert.equal(/a\.bus_unit_(id|name)/.test(BUSINESS_UNIT_SQL), false);
});
