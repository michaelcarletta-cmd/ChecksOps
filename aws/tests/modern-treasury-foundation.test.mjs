import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { hmacHex } from '../functions/api/providers/hmac.mjs';
import {
  ModernTreasuryError, createModernTreasuryClient, modernTreasurySandboxEnabled,
} from '../functions/api/providers/modern-treasury/client.mjs';
import {
  availableCents, buildCustomerAccount, buildPayout, depositDetails, normalizePaymentStatus,
} from '../functions/api/providers/modern-treasury/requests.mjs';
import { readModernTreasuryWebhook } from '../functions/api/providers/modern-treasury/webhook.mjs';
import { runSandboxCheck } from '../../scripts/modern-treasury-sandbox-check.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const ON = { AWS_MODERN_TREASURY_SANDBOX_ENABLED: 'true', CHECKSOPS_ENV: 'staging' };
const TEST_ACCOUNT = randomUUID();
const reply = (status, body) => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });
const code = (expected) => (error) => error instanceof ModernTreasuryError && error.code === expected;

function setup(handler, extra = {}) {
  const calls = [];
  const client = createModernTreasuryClient({
    organizationId: 'org', apiKey: 'secret-key', testAccountId: TEST_ACCOUNT, env: ON,
    fetchImpl: async (url, init) => {
      const call = { path: new URL(url).pathname, url, ...init, json: init.body ? JSON.parse(init.body) : null };
      calls.push(call);
      if (call.path.endsWith(TEST_ACCOUNT)) return reply(200, { id: TEST_ACCOUNT, live_mode: extra.live ?? false });
      return handler(call);
    },
  });
  return { client, calls, posts: () => calls.filter((c) => c.method === 'POST') };
}

test('off unless the switch is exactly "true" on staging; never in production', () => {
  assert.equal(modernTreasurySandboxEnabled(ON), true);
  for (const env of [{}, { ...ON, AWS_MODERN_TREASURY_SANDBOX_ENABLED: 'TRUE' }, { ...ON, CHECKSOPS_ENV: 'production' },
    { ...ON, CHECKSOPS_ENV: 'production-prep' }, { AWS_MODERN_TREASURY_SANDBOX_ENABLED: 'true' }]) {
    assert.equal(modernTreasurySandboxEnabled(env), false);
    assert.throws(() => createModernTreasuryClient({ organizationId: 'o', apiKey: 'k', testAccountId: TEST_ACCOUNT, env }),
      code('modern_treasury_disabled'));
  }
});

test('live keys are stopped before the first write', async () => {
  const { client, posts } = setup(() => reply(200, {}), { live: true });
  await assert.rejects(client.post('/api/payment_orders', {}, randomUUID()), code('not_test_mode'));
  assert.equal(posts().length, 0);
});

test('a write proves test keys once, and sends the saved row id as its key', async () => {
  const { client, calls, posts } = setup(() => reply(200, { id: 'x', live_mode: false }));
  const key = randomUUID();
  await client.post('/api/payment_orders', { amount: 1 }, key);
  await client.post('/api/payment_orders', { amount: 2 }, randomUUID());
  assert.equal(calls.filter((c) => c.method === 'GET').length, 1);
  assert.equal(posts()[0].headers['Idempotency-Key'], key);
  assert.equal(posts()[0].headers.Authorization, `Basic ${Buffer.from('org:secret-key').toString('base64')}`);
  await assert.rejects(client.post('/api/payment_orders', {}, 'click'), code('idempotency_key_required'));
  assert.equal(posts().length, 2);
});

test('a refusal is certain; anything that may have gone through is uncertain; nothing is retried', async () => {
  const attempt = async (handler) => {
    const { client, posts } = setup(handler);
    const error = await client.post('/api/payment_orders', {}, randomUUID()).catch((e) => e);
    assert.ok(error instanceof ModernTreasuryError);
    assert.equal(posts().length, 1);
    return error;
  };
  for (const status of [400, 401, 403, 404, 422]) assert.equal((await attempt(() => reply(status, {}))).uncertain, false);
  for (const status of [408, 409, 429, 500, 503]) assert.equal((await attempt(() => reply(status, {}))).uncertain, true);
  assert.equal((await attempt(() => { throw new Error('socket'); })).uncertain, true);
  assert.equal((await attempt(() => reply(200, '<html>'))).uncertain, true);
  assert.equal((await attempt(() => reply(200, { live_mode: true }))).uncertain, true);
});

test('errors never repeat the provider message or the key', async () => {
  const { client } = setup(() => reply(422, { errors: { code: 'parameter_invalid', parameter: 'amount', message: 'acct 123456789' } }));
  const error = await client.post('/api/payment_orders', {}, randomUUID()).catch((e) => e);
  assert.equal(error.parameter, 'amount');
  assert.doesNotMatch(JSON.stringify(error) + error.message + error.stack, /123456789|secret-key/);
});

test('a customer account lets nobody pull unless companies are named', () => {
  const base = { tenantId: randomUUID(), legalEntityId: randomUUID(), name: ' Freedom ' };
  const closed = buildCustomerAccount(base);
  assert.equal(closed.debitable, false);
  assert.equal('allowed_ach_debit_company_ids' in closed, false);
  assert.equal(closed.name, 'Freedom');
  const open = buildCustomerAccount({ ...base, returnDebitCompanyIds: ['1234567890'] });
  assert.equal(open.debitable, true);
  assert.deepEqual(open.allowed_ach_debit_company_ids, ['1234567890']);
  assert.throws(() => buildCustomerAccount({ ...base, returnDebitCompanyIds: null }), code('invalid_company_id'));
  assert.throws(() => buildCustomerAccount({ ...base, returnDebitCompanyIds: ['12'] }), code('invalid_company_id'));
});

test('payouts are whole cents, credits only, with the right speed and type', () => {
  const base = {
    transferId: randomUUID(), tenantId: randomUUID(), fromAccountId: randomUUID(), toExternalAccountId: randomUUID(),
    amountCents: 78_000, recipientType: 'individual',
  };
  const payout = buildPayout(base);
  assert.deepEqual([payout.type, payout.direction, payout.subtype, payout.priority, payout.amount], ['ach', 'credit', 'PPD', 'normal', 78_000]);
  const fast = buildPayout({ ...base, recipientType: 'business', speed: 'same_day' });
  assert.deepEqual([fast.subtype, fast.priority], ['CCD', 'high']);
  for (const amountCents of [0, -1, 1.5, '100', NaN, 100_000_001]) {
    assert.throws(() => buildPayout({ ...base, amountCents }), code('invalid_amount'));
  }
  assert.throws(() => buildPayout({ ...base, speed: 'toString' }), code('invalid_speed'));
  assert.throws(() => buildPayout({ ...base, recipientType: undefined }), code('invalid_recipient_type'));
  assert.throws(() => buildPayout({ ...base, toExternalAccountId: '' }), code('invalid_to_external_account_id'));
});

test('only completed is paid; an unknown status is neither paid nor failed', () => {
  const expected = {
    needs_approval: 'pending', approved: 'submitted', held: 'pending', processing: 'processing', sent: 'processing',
    completed: 'completed', returned: 'returned', reversed: 'returned', failed: 'failed', denied: 'failed',
    cancelled: 'canceled', stopped: 'canceled', brand_new: 'processing',
  };
  for (const [from, to] of Object.entries(expected)) assert.equal(normalizePaymentStatus(from), to, from);
  assert.equal(normalizePaymentStatus(undefined), 'processing');
});

const activeAccount = (extra = {}) => ({
  status: 'active', title: 'Freedom Adjustment',
  routing_details: [{ routing_number_type: 'aba', payment_type: null, routing_number: '021214891', discarded_at: null }],
  account_details: [{ account_number_type: 'other', account_number: '1234567898', discarded_at: null }], ...extra,
});

test('deposit details need an active account with one clear pair of numbers', () => {
  assert.deepEqual(depositDetails(activeAccount()), {
    routingNumber: '021214891', accountNumber: '1234567898', nameOnAccount: 'Freedom Adjustment',
  });
  assert.throws(() => depositDetails(activeAccount({ status: 'pending_activation' })), code('account_not_active'));
  assert.throws(() => depositDetails(activeAccount({ account_details: [] })), code('deposit_details_unclear'));
  const second = { routing_number_type: 'aba', payment_type: 'ach', routing_number: '011000015', discarded_at: null };
  assert.throws(() => depositDetails(activeAccount({ routing_details: [...activeAccount().routing_details, second] })),
    code('deposit_details_unclear'));
});

test('an unreported balance is null, not zero', () => {
  assert.equal(availableCents({ balances: [{ balance_type: 'current_available', currency: 'USD', amount: 500 }] }), 500);
  assert.equal(availableCents({ balances: [{ balance_type: 'current_ledger', currency: 'USD', amount: 500 }] }), null);
  assert.equal(availableCents(null), null);
});

test('webhooks need a good signature, test mode and a known resource', () => {
  const id = randomUUID();
  const event = (data, key = 'hook') => {
    const body = JSON.stringify({ event: 'completed', data });
    return { body, headers: { 'X-Signature': hmacHex(key, body), 'X-Webhook-ID': 'd1' } };
  };
  const good = { object: 'payment_order', id, live_mode: false };
  assert.deepEqual(readModernTreasuryWebhook(event(good), 'hook').resource, { kind: 'payment_order', id, path: `/api/payment_orders/${id}` });
  assert.equal(readModernTreasuryWebhook(event(good, 'other'), 'hook').reason, 'invalid_signature');
  const changed = event(good); changed.body = changed.body.replace('completed', 'failed');
  assert.equal(readModernTreasuryWebhook(changed, 'hook').reason, 'invalid_signature');
  assert.equal(readModernTreasuryWebhook({ body: '{}', headers: {} }, 'hook').reason, 'missing_signature_headers');
  assert.equal(readModernTreasuryWebhook(event(good), '').reason, 'missing_webhook_secret');
  assert.equal(readModernTreasuryWebhook(event({ ...good, live_mode: true }), 'hook').reason, 'not_test_mode');
  assert.equal(readModernTreasuryWebhook(event({ ...good, id: '../x' }), 'hook').ignored, true);
  assert.equal(readModernTreasuryWebhook(event({ ...good, object: 'constructor' }), 'hook').ignored, true);
});

function fakeProvider({ finalStatus = 'completed', tagWorks = true, numbersAfter = 0, deposits = true, account = {} } = {}) {
  const payeeAccountId = randomUUID();
  const accountId = randomUUID();
  const orderId = randomUUID();
  let balance = 0;
  let accountReads = 0;
  return setup((call) => {
    // Their rule, seen in the Sandbox: the list of who may pull is refused on an account that cannot be pulled from.
    if (call.path === '/api/internal_accounts' && call.json && !call.json.debitable && 'allowed_ach_debit_company_ids' in call.json) return reply(422, { errors: { code: 'parameter_invalid', parameter: 'allowed_ach_debit_company_ids' } });
    if (call.method === 'POST' && call.path === '/api/internal_accounts') return reply(200, { id: accountId, live_mode: false, status: 'pending_activation' });
    if (call.path === `/api/internal_accounts/${accountId}`) {
      accountReads += 1;
      return reply(200, { ...activeAccount({ ...(accountReads < 2 ? { status: 'pending_activation' } : {}), ...(accountReads < numbersAfter ? { account_details: [] } : {}), ...account }), id: accountId, live_mode: false });
    }
    if (call.path === '/api/internal_accounts') return reply(200, tagWorks ? [{ id: accountId, live_mode: false }] : []);
    if (call.path === '/api/counterparties') return reply(201, { id: randomUUID(), live_mode: false, accounts: [{ id: payeeAccountId }] });
    if (call.path.startsWith('/api/simulations/')) { if (deposits) balance += call.json.amount; return reply(202, { id: randomUUID(), object: 'async' }); }
    if (call.path.endsWith('/balance_reports/latest')) return reply(200, { live_mode: false, balances: [{ balance_type: 'current_available', currency: 'USD', amount: balance }] });
    if (call.method === 'POST' && call.path === '/api/payment_orders') return reply(200, { id: orderId, live_mode: false, status: 'approved' });
    if (call.path === `/api/payment_orders/${orderId}`) return reply(200, { id: orderId, live_mode: false, status: finalStatus });
    return reply(404, {});
  });
}
const checkArgs = (client, lines = []) => ({
  client, legalEntityId: randomUUID(), log: (l) => lines.push(l), sleep: async () => {}, tries: 4,
});

test('the sandbox check walks deposit to payout and never prints the full account number', async () => {
  const lines = [];
  const { client, posts } = fakeProvider();
  await runSandboxCheck(checkArgs(client, lines));
  assert.deepEqual(posts().map((c) => c.path),
    ['/api/internal_accounts', '/api/simulations/incoming_payment_details/create_async', '/api/counterparties', '/api/payment_orders']);
  assert.equal(new Set(posts().map((c) => c.headers['Idempotency-Key'])).size, 4);
  assert.match(lines.at(-1), /completed/);
  assert.doesNotMatch(lines.join(), /\d{4}/);
});

test('the sandbox check fails when the payment is returned', async () => {
  const { client } = fakeProvider({ finalStatus: 'returned' });
  await assert.rejects(runSandboxCheck(checkArgs(client)), code('payment_not_completed'));
});

test('the sandbox check waits for numbers that arrive late', async () => {
  const lines = [];
  const made = await runSandboxCheck({ ...checkArgs(fakeProvider({ numbersAfter: 5 }).client, lines), tries: 9 });
  assert.equal(made.numbersClear, true);
  assert.match(lines[1], /one routing number and one account number/);
});

test('unclear numbers are described without a digit of them, the payment is still tried, and the run is not a pass', async () => {
  const lines = [];
  const { client, posts } = fakeProvider({ account: { account_details: [{ account_number_type: 'other', account_number_safe: '7898', discarded_at: null }] } });
  const made = await runSandboxCheck(checkArgs(client, lines));
  assert.equal(made.numbersClear, false);
  assert.match(lines[1], /"has_full_number":false,"has_last_four":true/);
  assert.doesNotMatch(lines.join(), /\d{4}/);
  assert.equal(posts().filter((c) => c.path === '/api/payment_orders').length, 1);
});

test('a wait that runs out says what was last seen', async () => {
  const { client, posts } = fakeProvider({ deposits: false });
  await assert.rejects(runSandboxCheck(checkArgs(client)), /deposit to be spendable. Last seen: \[\{"type":"current_available","cents":0\}\]/);
  assert.equal(posts().some((c) => c.path === '/api/payment_orders'), false);
});

test('the sandbox check pays nobody when the account cannot be found by its tag', async () => {
  const { client, posts } = fakeProvider({ tagWorks: false });
  await assert.rejects(runSandboxCheck(checkArgs(client)), code('tag_lookup_failed'));
  assert.equal(posts().some((c) => c.path === '/api/payment_orders'), false);
});

test('nothing that runs in ChecksOps imports it yet', () => {
  let found = '';
  try {
    found = execFileSync('git', ['grep', '-lE', "from '[^']*modern-treasury|import\\('[^']*modern-treasury", '--', 'aws/functions', 'src', 'supabase', 'mobile'],
      { cwd: ROOT, encoding: 'utf8' });
  } catch (error) { if (error.status !== 1) throw error; }
  assert.equal(found.trim(), '');
});
