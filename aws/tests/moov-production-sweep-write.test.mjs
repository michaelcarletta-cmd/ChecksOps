import assert from 'node:assert/strict';
import { test } from 'node:test';
import { LOOKUP_MAPPING_SQL } from '../functions/api/identity.mjs';
import { SET_MONEY_WRITE_SQL } from '../functions/api/money-write-flag.mjs';
import { handleProviderRequest } from '../functions/api/providers.mjs';
import { sweepConfigPatchBody, sweepMinimumBalance, sweepSettingsBody } from '../functions/api/providers/parity/moov-onboard.mjs';

const FREEDOM_APP = 'abd3c2a0-6dc0-4680-92dd-a013e1141c91';
const FREEDOM_TENANT = '2eff5f1a-929d-4ce3-9a8b-cd96b98df42a';
const COGNITO_SUB = 'c4386408-60e1-70e2-abb6-e6194e8e635f';

const jwtEvent = (path, method, body, extra = {}) => ({
  rawPath: path,
  headers: {
    authorization: extra.auth === null ? undefined : 'Bearer test-id-token',
    ...(extra.headers || {}),
  },
  body: body ? JSON.stringify(body) : undefined,
  requestContext: {
    stage: 'production',
    http: { method, path },
    authorizer: extra.auth === null ? undefined : {
      jwt: { claims: { sub: extra.sub || COGNITO_SUB, email: 'checksops-tester@freedomadj.com', token_use: 'id' } },
    },
  },
});

const mappingFor = (sub = COGNITO_SUB) => ({
  application_user_id: FREEDOM_APP,
  cognito_sub: sub,
  email: 'checksops-tester@freedomadj.com',
  status: 'active',
});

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

const mockClient = ({
  mapping = mappingFor(),
  memberships = [{ tenant_id: FREEDOM_TENANT, role: 'admin', tenant_name: 'Freedom Adjustment', tenant_slug: 'freedom' }],
  tenant = { moov_allowlisted: true, moov_environment: 'production' },
  account = {
    id: 'acct-1',
    tenant_id: FREEDOM_TENANT,
    provider: 'moov',
    environment: 'production',
    provider_account_id: 'moov-acct-freedom',
  },
  wallet = {
    id: 'wallet-1',
    tenant_id: FREEDOM_TENANT,
    provider: 'moov',
    environment: 'production',
    wallet_type: 'operating',
    provider_wallet_id: 'wallet-freedom',
    provider_account_id: 'moov-acct-freedom',
    status: 'active',
    available_cents: 0,
    pending_cents: 0,
  },
  method = {
    id: '8eb5b26e-6f66-435c-a578-880fb7fc14dd',
    tenant_id: FREEDOM_TENANT,
    provider: 'moov',
    environment: 'production',
    external_recipient_id: null,
    provider_account_id: 'moov-acct-freedom',
    provider_bank_account_id: 'bank-4573',
    provider_payment_method_id: 'pm-4573',
    bank_name: 'WELLS FARGO BANK',
    last_four: '4573',
    is_default: false,
    connection_status: 'connected',
    verification_status: 'verified',
    supported_rails: [],
    rail_payment_method_ids: {},
    rails_synced_at: null,
    created_at: '2026-08-28T00:00:00Z',
  },
} = {}) => {
  const queries = [];
  return {
    queries,
    connect: async () => {},
    end: async () => {},
    query: async (sql, params = []) => {
      queries.push({ sql, params });
      if (sql === 'BEGIN' || sql === 'ROLLBACK' || sql === 'COMMIT') return { rows: [] };
      if (sql === 'SET TRANSACTION READ WRITE') return { rows: [] };
      if (sql.startsWith('SELECT set_config')) return { rows: [{ set_config: params[1] }] };
      if (sql === LOOKUP_MAPPING_SQL) {
        return { rows: params[0] === mapping.cognito_sub ? [mapping] : [] };
      }
      if (sql.includes('FROM public.tenant_users')) return { rows: memberships };
      if (sql.includes('FROM public.user_roles')) return { rows: [] };
      if (sql.includes('FROM public.tenants WHERE id')) return { rows: [tenant] };
      if (sql.includes('FROM public.payment_provider_accounts')) {
        const tenantId = params[0];
        const env = params[1];
        if (tenantId && env) {
          return { rows: account.tenant_id === tenantId && account.environment === env ? [account] : [] };
        }
        return { rows: [account] };
      }
      if (sql.includes('FROM public.payment_wallets')) {
        const tenantId = params[0];
        const env = params[1];
        const walletType = params[2];
        if (tenantId && env && walletType) {
          const ok = wallet.tenant_id === tenantId && wallet.environment === env && wallet.wallet_type === walletType;
          return { rows: ok ? [wallet] : [] };
        }
        return { rows: [wallet] };
      }
      if (sql.includes('FROM public.payment_provider_methods')) {
        const tenantId = params[0];
        const env = params[1];
        const ok = method.tenant_id === tenantId && method.environment === env && method.external_recipient_id === null;
        return { rows: ok ? [method] : [] };
      }
      return { rows: [] };
    },
  };
};


const FLAGS = {
  AWS_PROVIDER_EXECUTION_ENABLED: 'true',
  AWS_MOOV_ENABLED: 'true',
  AWS_PROVIDER_LIVE_READS_ENABLED: 'true',
  AWS_PROVIDER_SANDBOX_EXECUTION_ENABLED: undefined,
};

const SWEEP_ID = 'sweep-freedom';
const PAYMENT_METHODS = [
  { paymentMethodID: 'pm-same-day', paymentMethodType: 'ach-credit-same-day', bankAccount: { bankAccountID: 'bank-4573' } },
  { paymentMethodID: 'pm-standard', paymentMethodType: 'ach-credit-standard', bankAccount: { bankAccountID: 'bank-4573' } },
  { paymentMethodID: 'pm-debit', paymentMethodType: 'ach-debit-fund', bankAccount: { bankAccountID: 'bank-4573' } },
  // Another bank of the same account is never used.
  { paymentMethodID: 'pm-other', paymentMethodType: 'rtp-credit', bankAccount: { bankAccountID: 'bank-other' } },
];

const provider = ({ methods = PAYMENT_METHODS, sweeps = [], sweepError = null } = {}) => {
  const calls = [];
  const impl = async (url, init = {}) => {
    const method = String(init.method || 'GET').toUpperCase();
    const p = String(url).replace(/^https:\/\/[^/]+/, '').split('?')[0];
    let body = null;
    try { body = init.body ? JSON.parse(init.body) : null; } catch { body = String(init.body); }
    calls.push({ method, path: p, body, headers: init.headers || {} });
    const reply = (status, b) => ({ ok: status < 400, status, text: async () => JSON.stringify(b) });
    if (p.includes('/oauth2/token')) return reply(200, { access_token: 't', expires_in: 300 });
    if (method === 'GET' && p === '/accounts/moov-acct-freedom/payment-methods') return reply(200, methods);
    if (method === 'GET' && p === '/accounts/moov-acct-freedom/sweep-configs') return reply(200, sweeps);
    if (method === 'POST' && p === '/accounts/moov-acct-freedom/sweep-configs') {
      if (sweepError) return reply(sweepError.status, sweepError.body);
      return reply(200, { sweepConfigID: SWEEP_ID, ...body });
    }
    if (method === 'PATCH' && p === `/accounts/moov-acct-freedom/sweep-configs/${SWEEP_ID}`) return reply(200, { sweepConfigID: SWEEP_ID, ...body });
    return reply(500, { message: `unexpected ${method} ${p}` });
  };
  return { calls, impl, writes: () => calls.filter((c) => c.method !== 'GET' && !c.path.includes('/oauth2/token')) };
};

const save = (client, stub, body) => handleProviderRequest(
  jwtEvent('/functions/v1/moov-sweep-config', 'POST', { tenant_id: FREEDOM_TENANT, wallet_type: 'operating', ...body }),
  '/functions/v1/moov-sweep-config',
  'POST',
  {
    loadDatabaseCredentials: async () => ({ host: 'localhost', username: 'checksops', password: 'x', database: 'checksops' }),
    createClient: () => client,
    loadProviderSecrets: async () => ({ MOOV_PUBLIC_KEY: 'pk', MOOV_SECRET_KEY: 'sk', MOOV_ACCOUNT_ID: 'platform-acct' }),
    loadSandboxCredentials: async () => { throw new Error('sandbox credentials read in production'); },
    fetchImpl: stub.impl,
  },
);

const CREATE = { action: 'create', push_rail: 'ach-credit-same-day', minimum_balance_cents: 12500, statement_descriptor: '', status: 'enabled', enable_pull: true };

test('the sweep body is the provider shape: decimal minimum balance, status, method ids, no page fields', () => {
  assert.equal(sweepMinimumBalance(12500), '125.00');
  assert.equal(sweepMinimumBalance(0), '0.00');
  assert.equal(sweepMinimumBalance(-5), '0.00');
  assert.deepEqual(sweepSettingsBody(CREATE, { push: 'a', pull: 'b' }), {
    status: 'enabled', minimumBalance: '125.00', pushPaymentMethodID: 'a', pullPaymentMethodID: 'b',
  });
  assert.equal(sweepSettingsBody({ ...CREATE, statement_descriptor: ' FREEDOM ' }).statementDescriptor, 'FREEDOM');
  const patch = sweepConfigPatchBody('update', { ...CREATE, action: 'update', tenant_id: 'x' }, { push: 'a', pull: 'b' });
  for (const key of ['action', 'tenant_id', 'push_rail', 'enable_pull', 'wallet_type']) assert.equal(key in patch, false, key);
  assert.deepEqual(sweepConfigPatchBody('disable'), { status: 'disabled' });
  assert.deepEqual(sweepConfigPatchBody('enable'), { status: 'enabled' });
});

test('production sweep saves stay hard-blocked while AWS_MOOV_SWEEP_WRITE_PRODUCTION_ENABLED is off', async () => {
  await withEnv({ ...FLAGS, AWS_MOOV_SWEEP_WRITE_PRODUCTION_ENABLED: undefined }, async () => {
    const stub = provider();
    const result = await save(mockClient(), stub, CREATE);
    assert.equal(result.error, 'production_execution_blocked', JSON.stringify(result));
    assert.equal(stub.calls.length, 0);
  });
});

test('production create with the flag on posts one sweep for the recorded wallet and the tenant bank', async () => {
  await withEnv({ ...FLAGS, AWS_MOOV_SWEEP_WRITE_PRODUCTION_ENABLED: 'true' }, async () => {
    const client = mockClient();
    const stub = provider();
    const result = await save(client, stub, CREATE);
    assert.equal(result.statusCode, 200, JSON.stringify(result));
    assert.equal(result.environment, 'production');
    const writes = stub.writes();
    assert.deepEqual(writes.map((c) => `${c.method} ${c.path}`), ['POST /accounts/moov-acct-freedom/sweep-configs']);
    assert.deepEqual(writes[0].body, {
      walletID: 'wallet-freedom',
      status: 'enabled',
      minimumBalance: '125.00',
      pushPaymentMethodID: 'pm-same-day',
      pullPaymentMethodID: 'pm-debit',
    });
    const token = stub.calls.find((c) => c.path.includes('/oauth2/token'));
    assert.equal(token.headers.Authorization, `Basic ${Buffer.from('pk:sk').toString('base64')}`);
    // Production rows only, and the money-write flag set before the handler ran.
    for (const q of client.queries.filter((x) => /payment_(provider_accounts|wallets|provider_methods)/.test(x.sql))) {
      assert.equal(q.params[1], 'production', q.sql);
    }
    assert.ok(client.queries.some((q) => q.sql === SET_MONEY_WRITE_SQL));
    // Never creates a provider wallet in production.
    assert.equal(stub.calls.some((c) => c.method === 'POST' && c.path.endsWith('/wallets')), false);
  });
});

test('production update sends only the provider fields; disable sends only the status', async () => {
  await withEnv({ ...FLAGS, AWS_MOOV_SWEEP_WRITE_PRODUCTION_ENABLED: 'true' }, async () => {
    const existing = [{ sweepConfigID: SWEEP_ID, walletID: 'wallet-freedom', status: 'enabled' }];
    let stub = provider({ sweeps: existing });
    let result = await save(mockClient(), stub, { ...CREATE, action: 'update', push_rail: 'ach-credit-standard', minimum_balance_cents: 0 });
    assert.equal(result.statusCode, 200, JSON.stringify(result));
    assert.deepEqual(stub.writes().map((c) => [c.method, c.path, c.body]), [[
      'PATCH', `/accounts/moov-acct-freedom/sweep-configs/${SWEEP_ID}`,
      { status: 'enabled', minimumBalance: '0.00', pushPaymentMethodID: 'pm-standard', pullPaymentMethodID: 'pm-debit' },
    ]]);
    stub = provider({ sweeps: existing });
    result = await save(mockClient(), stub, { action: 'disable' });
    assert.equal(result.statusCode, 200, JSON.stringify(result));
    assert.deepEqual(stub.writes().map((c) => c.body), [{ status: 'disabled' }]);
  });
});

test('no payout speed, a speed the bank lacks, or no debit method: refused before any write', async () => {
  await withEnv({ ...FLAGS, AWS_MOOV_SWEEP_WRITE_PRODUCTION_ENABLED: 'true' }, async () => {
    const cases = [
      [{ ...CREATE, push_rail: undefined }, PAYMENT_METHODS, 400, 'push_rail_required'],
      [{ ...CREATE, push_rail: 'rtp-credit' }, PAYMENT_METHODS, 409, 'settlement_bank_not_ready'],
      [CREATE, PAYMENT_METHODS.filter((m) => m.paymentMethodType !== 'ach-debit-fund'), 409, 'settlement_bank_not_ready'],
    ];
    for (const [body, methods, status, error] of cases) {
      const stub = provider({ methods });
      const result = await save(mockClient(), stub, body);
      assert.equal(result.statusCode, status, JSON.stringify(result));
      assert.equal(result.code, error);
      assert.doesNotMatch(result.error, /_/);
      assert.equal(stub.writes().length, 0);
    }
  });
});

test('production create without a recorded wallet is refused, no provider write', async () => {
  await withEnv({ ...FLAGS, AWS_MOOV_SWEEP_WRITE_PRODUCTION_ENABLED: 'true' }, async () => {
    const stub = provider();
    const result = await save(mockClient({ wallet: { tenant_id: 'nobody' } }), stub, CREATE);
    assert.equal(result.statusCode, 409, JSON.stringify(result));
    assert.equal(result.code, 'wallet_missing');
    assert.match(result.error, /Refresh your wallet/);
    assert.equal(stub.writes().length, 0);
  });
});

test('a caller who is not a member of the tenant cannot save, no provider call', async () => {
  await withEnv({ ...FLAGS, AWS_MOOV_SWEEP_WRITE_PRODUCTION_ENABLED: 'true' }, async () => {
    const stub = provider();
    const result = await save(mockClient({ memberships: [] }), stub, CREATE);
    assert.notEqual(result.statusCode, 200, JSON.stringify(result));
    assert.equal(stub.writes().length, 0);
  });
});

test('a provider refusal comes back as a plain message without the provider name', async () => {
  await withEnv({ ...FLAGS, AWS_MOOV_SWEEP_WRITE_PRODUCTION_ENABLED: 'true' }, async () => {
    const stub = provider({ sweepError: { status: 422, body: { error: 'moov says no' } } });
    const result = await save(mockClient(), stub, CREATE);
    assert.equal(result.statusCode, 422, JSON.stringify(result));
    assert.equal(result.code, 'payment_provider_error');
    assert.doesNotMatch(String(result.error), /moov/i);
    assert.doesNotMatch(String(result.message ?? ''), /moov/i);
  });
});
