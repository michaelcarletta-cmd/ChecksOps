/**
 * Automatic sweeps and the owner's Platform Finance screens through the plug: the real handlers, with the pretend
 * databases of their Moov tests, against a pretend Modern Treasury.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { createModernTreasuryClient } from '../functions/api/providers/modern-treasury/client.mjs';
import { createMoovAdapter } from '../functions/api/providers/modern-treasury/moov-adapter.mjs';
import { planSweep, runDailySweep } from '../functions/api/providers/modern-treasury/sweeps.mjs';
import { MoovError, moovFetch, resetMoovTokenCache, withMoovContext } from '../functions/api/providers/parity/moov-client.mjs';
import { borrowMoovTestSetup, pretendModernTreasury } from './helpers/modern-treasury-fake.mjs';

const TENANT = '2eff5f1a-929d-4ce3-9a8b-cd96b98df42a';
const OTHER = '7c1d2e3f-4a5b-4c6d-8e7f-901234567890';
const DAY = '2026-12-23';
const NOW = new Date('2026-12-23T18:00:00Z');

function setup({ cents = 100_000, sweepsRun = true } = {}) {
  resetMoovTokenCache();
  const mt = pretendModernTreasury();
  const owner = mt.party('Freedom', TENANT, { checksops_tenant_id: TENANT });
  const wallet = mt.wallet(TENANT, cents);
  const bank = mt.bank(owner.id);
  const platformWallet = Object.assign(mt.wallet('ignored', 123_456), { name: 'ChecksOps', metadata: {} });
  const client = createModernTreasuryClient({
    organizationId: 'org', apiKey: 'key', testAccountId: wallet.id, fetchImpl: mt.fetchImpl,
    env: { AWS_MODERN_TREASURY_SANDBOX_ENABLED: 'true', CHECKSOPS_ENV: 'staging' },
  });
  const impl = createMoovAdapter({ client, bankPulls: true, sweepsRun, platformWalletId: platformWallet.id });
  const call = (path, opts = {}) => withMoovContext({ environment: 'sandbox', sandboxPublicKey: 'a', sandboxSecretKey: 'b', fetchImpl: impl },
    () => moovFetch(path, { scopes: ['/x'], ...opts }));
  const config = (over = {}) => ({
    walletID: wallet.id, status: 'enabled', minimumBalance: '250.00', pushPaymentMethodID: `mt-std-${bank.id}`, pullPaymentMethodID: `mt-pull-${bank.id}`, ...over,
  });
  const save = (over) => call(`/accounts/${owner.id}/sweep-configs`, { method: 'POST', body: config(over) });
  const change = (body) => call(`/accounts/${owner.id}/sweep-configs/${wallet.id}`, { method: 'PATCH', body });
  const run = (day = DAY) => runDailySweep({ client, walletId: wallet.id, day, now: NOW });
  return { mt, owner, wallet, bank, platformWallet, client, impl, call, save, change, run };
}
const refused = (text, status = 422) => (e) => e instanceof MoovError && e.status === status && JSON.stringify(e.body).includes(text);

// ------------------------------------------------------------------ the screen

test('real sweep code: turn on, read back, change, turn off and on again', async () => {
  const s = setup();
  const x = await borrowMoovTestSetup('moov-production-sweep-write.test.mjs', {
    'moov-acct-freedom': s.owner.id, 'wallet-freedom': s.wallet.id, 'bank-4573': s.bank.id,
  }, ['withEnv', 'FLAGS', 'mockClient', 'save', 'CREATE']);
  const act = (body) => x.save(x.mockClient(), { impl: s.impl }, body);
  await x.withEnv({ ...x.FLAGS, AWS_MOOV_SWEEP_WRITE_PRODUCTION_ENABLED: 'true' }, async () => {
    const made = await act(x.CREATE);
    assert.equal(made.success, true, JSON.stringify(made));
    const read = await act({ action: 'get' });
    assert.equal(read.provider_unavailable, undefined, JSON.stringify(read));
    assert.deepEqual(
      [read.sweep_config.status, read.sweep_config.minimum_balance_cents, read.sweep_config.push_rail, read.pull_available],
      ['enabled', 12500, 'ach-credit-same-day', true],
    );
    assert.deepEqual(read.available_push_rails, ['ach-credit-same-day', 'ach-credit-standard']);
    assert.equal((await act({ ...x.CREATE, action: 'update', push_rail: 'ach-credit-standard', minimum_balance_cents: 50000 })).success, true);
    assert.equal((await act({ action: 'disable' })).success, true);
    const off = (await act({ action: 'get' })).sweep_config;
    assert.deepEqual([off.status, off.minimum_balance_cents, off.push_rail], ['disabled', 50000, 'ach-credit-standard']);
    assert.equal((await act({ action: 'enable' })).success, true);
    assert.equal((await act({ action: 'get' })).sweep_config.status, 'enabled');
  });
  assert.equal(s.mt.payments().length, 0);
  assert.equal(s.wallet.metadata.checksops_tenant_id, TENANT);
});

test('a sweep never says "on" while nothing runs it, and can always be turned off', async () => {
  const s = setup({ sweepsRun: false });
  await assert.rejects(s.save(), refused('not available yet'));
  assert.equal((await s.save({ status: 'disabled' })).status, 'disabled');
  await assert.rejects(s.change({ status: 'enabled' }), refused('not available yet'));
  assert.equal((await s.change({ status: 'disabled' })).status, 'disabled');
});

test('a sweep uses only the company\'s own verified bank and its operating wallet', async () => {
  const s = setup();
  const other = s.mt.party('Other Co', OTHER, { checksops_tenant_id: OTHER });
  const theirs = s.mt.bank(other.id);
  const fresh = s.mt.bank(s.owner.id, { verification_status: 'unverified' });
  const trust = s.mt.wallet(TENANT, 500);
  trust.metadata.checksops_wallet = 'trust';
  const using = (id) => ({ pushPaymentMethodID: `mt-std-${id}`, pullPaymentMethodID: `mt-pull-${id}` });
  await assert.rejects(s.save(using(theirs.id)), refused('not_found', 404));
  await assert.rejects(s.save(using(fresh.id)), refused('bank_not_verified'));
  await assert.rejects(s.save({ pullPaymentMethodID: `mt-pull-${fresh.id}` }), refused('sweep_must_use_one_bank'));
  await assert.rejects(s.save({ walletID: trust.id }), refused('trust_wallet_cannot_sweep'));
  await assert.rejects(s.save({ walletID: s.mt.wallet(OTHER, 5).id }), refused('not_found', 404));
  await assert.rejects(s.save({ statementDescriptor: 'ELEVEN CHAR' }), refused('at most 10'));
  await assert.rejects(s.save({ minimumBalance: '-1.00' }), refused('invalid_amount'));
  await s.save();
  await assert.rejects(s.save(), refused('sweep_exists', 409));
});

// ------------------------------------------------------------------ the daily run

test('the extra goes to the bank once a day, and shows in the history', async () => {
  const s = setup({ cents: 100_000 });
  await s.save({ statementDescriptor: 'PAYOUT', pushPaymentMethodID: `mt-sameday-${s.bank.id}` });
  const first = await s.run();
  assert.deepEqual([first.moved, first.direction, first.cents], [true, 'push', 75_000]);
  const { body } = s.mt.payments()[0];
  assert.deepEqual([body.direction, body.priority, body.receiving_account_id, body.statement_descriptor], ['credit', 'high', s.bank.id, 'PAYOUT']);
  assert.equal((await s.run()).reason, 'already_ran');
  s.mt.balances.set(s.wallet.id, 90_000);
  assert.equal((await s.run('2026-12-24')).reason, 'last_sweep_not_finished');
  const history = () => s.call(`/accounts/${s.owner.id}/wallets/${s.wallet.id}/sweeps?count=50`);
  assert.deepEqual((await history()).map((h) => [h.status, h.transferAmount]), [['closed', '750.00']]);
  s.mt.store.payment_orders[0].status = 'completed';
  assert.equal((await history())[0].status, 'paid');
  assert.equal((await s.run('2026-12-24')).cents, 65_000);
  assert.equal(s.mt.payments().length, 2);
});

test('a shortfall is pulled once; held money counts; a returned pull stops until the settings are saved again', async () => {
  const s = setup({ cents: 5_000 });
  await s.save();
  const pull = await s.run();
  assert.deepEqual([pull.direction, pull.cents], ['pull', 20_000]);
  assert.equal(s.mt.payments()[0].body.direction, 'debit');
  assert.equal((await s.call(`/accounts/${s.owner.id}/wallets/${s.wallet.id}/sweeps`))[0].transferAmount, '-200.00');
  // It arrived, but the bank holds it for two days.
  const [order] = s.mt.store.payment_orders;
  order.status = 'completed';
  s.mt.held.set(s.wallet.id, 20_000);
  assert.equal((await s.run('2026-12-24')).reason, 'money_on_its_way');
  // Or it came back.
  Object.assign(order, { status: 'returned', created_at: '2099-01-01T00:00:00Z' });
  s.mt.held.set(s.wallet.id, 0);
  assert.equal((await s.run('2026-12-25')).reason, 'last_pull_came_back');
  assert.equal(s.mt.payments().length, 1);
  order.created_at = '2026-12-20T00:00:00Z';
  await s.change({ minimumBalance: '250.00' });
  assert.equal((await s.run('2026-12-26')).direction, 'pull');
});

test('the daily run moves nothing when it is off, unsure, or the bank is gone or not theirs', async () => {
  const s = setup();
  assert.equal((await s.run()).reason, 'off');
  await s.save();
  await s.change({ status: 'disabled' });
  assert.equal((await s.run()).reason, 'off');
  await s.change({ status: 'enabled' });
  s.mt.balances.delete(s.wallet.id);
  assert.equal((await s.run()).reason, 'balance_not_reported');
  s.mt.balances.set(s.wallet.id, 25_000);
  assert.equal((await s.run()).reason, 'at_target');
  s.mt.balances.set(s.wallet.id, 90_000);
  s.bank.discarded_at = '2026-12-23T00:00:00Z';
  assert.equal((await s.run()).reason, 'bank_not_ready');
  s.bank.discarded_at = null;
  s.bank.counterparty_id = s.mt.party('Other Co', OTHER, { checksops_tenant_id: OTHER }).id;
  assert.equal((await s.run()).reason, 'bank_not_owned');
  s.wallet.metadata.checksops_sweep = '{broken';
  await assert.rejects(s.run(), /could not be read/);
  assert.equal(s.mt.payments().length, 0);
});

test('an unclear answer is thrown as unclear, and the day keeps one key', async () => {
  const s = setup();
  await s.save();
  s.mt.state.failNextPost = 'network';
  await assert.rejects(s.run(), (e) => e.uncertain === true);
  await s.run();
  const keys = s.mt.payments().map((p) => p.key);
  assert.deepEqual([keys.length, new Set(keys).size], [2, 1]);
});

test('one sweep never passes the provider ceiling', () => {
  const plan = planSweep({ sweep: { status: 'enabled', keepCents: 0 }, availableCents: 9_000_000_000_000, ledgerCents: 9_000_000_000_000, orders: [] });
  assert.ok(plan.cents < 9_000_000_000_000);
});

// ------------------------------------------------------------------ Platform Finance

const line = (s, account, over) => s.mt.add('transactions', { ...s.mt.base('transaction'), internal_account_id: account.id, type: 'ach', posted: true, vendor_description: 'Fee', ...over });

test('real Platform Finance code: bank status, wallet, history and profit screen', async () => {
  const s = setup();
  s.platformWallet.legal_entity_id = s.mt.store.legal_entities[0].id;
  Object.assign(s.mt.store.legal_entities[0], { business_name: 'ChecksOps LLC' });
  line(s, s.platformWallet, { amount: 13_200, direction: 'credit', created_at: '2026-12-22T10:00:00Z' });
  line(s, s.platformWallet, { amount: 500, direction: 'debit', created_at: '2026-12-23T10:00:00Z' });
  line(s, s.platformWallet, { amount: 99, direction: 'credit', created_at: '2026-12-23T12:00:00Z', posted: false });
  line(s, s.wallet, { amount: 1, direction: 'credit' });
  const x = await borrowMoovTestSetup('moov-production-platform-finance.test.mjs', { 'f0c1a7e4-0000-4000-8000-00000000c0de': s.platformWallet.id },
    ['withEnv', 'PRODUCTION_FLAGS', 'deps', 'call']);
  await x.withEnv(x.PRODUCTION_FLAGS, async () => {
    const d = x.deps({ fetch: { impl: s.impl } });
    const status = await x.call('moov-platform-bank', { action: 'status' }, d);
    assert.equal(status.ok, true, JSON.stringify(status));
    assert.deepEqual(status.warnings, []);
    assert.deepEqual([status.platform_account_id, status.profile.verificationStatus], [s.platformWallet.id, 'verified']);
    assert.ok(status.capabilities.every((c) => c.status === 'enabled'));

    const { wallet, pnl } = await x.call('platform-treasury', { action: 'overview' }, x.deps({ fetch: { impl: s.impl } }));
    assert.deepEqual(wallet.warnings, []);
    assert.deepEqual([wallet.wallet_id, wallet.available_cents, pnl.totals.revenue_cents], [s.platformWallet.id, 123_456, 2500]);
    assert.deepEqual(wallet.transactions.map((t) => [t.amount_cents, t.available_balance_cents, t.status]), [
      [99, 123_456, 'pending'], [-500, 123_456, 'completed'], [13_200, 123_956, 'completed'],
    ]);
  });
  assert.equal(s.mt.calls.some((c) => c.method !== 'GET'), false);
});

test('a company sees its own wallet history only, and never ChecksOps\' account', async () => {
  const s = setup();
  line(s, s.wallet, { amount: 700, direction: 'credit' });
  line(s, s.platformWallet, { amount: 13_200, direction: 'credit' });
  const history = (account, wallet) => s.call(`/accounts/${account}/wallets/${wallet}/transactions?count=25`);
  assert.deepEqual((await history(s.owner.id, s.wallet.id)).map((t) => t.grossAmount), [700]);
  await assert.rejects(history(s.owner.id, s.platformWallet.id), refused('not_found', 404));
  const other = s.mt.party('Other Co', OTHER, { checksops_tenant_id: OTHER });
  await assert.rejects(history(other.id, s.wallet.id), refused('not_found', 404));
  await assert.rejects(s.call(`/accounts/${s.platformWallet.id}/bank-accounts`, { method: 'POST', body: { account: {} } }), (e) => e.status >= 400);
  await assert.rejects(s.call(`/accounts/${randomUUID()}/wallets/${s.wallet.id}/transactions`), refused('', 404));
});
