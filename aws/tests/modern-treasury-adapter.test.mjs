/**
 * The plug (providers/modern-treasury/moov-adapter.mjs). The first tests run ChecksOps' real send, payroll, add-funds
 * and transfer-to-bank handlers through it, with the same pretend database their Moov tests use.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { confirmMoovWebhookPayload } from '../functions/api/providers/moov-webhook-confirm.mjs';
import { interpretMoovTransferEvent } from '../functions/api/providers/moov-transfer-webhook.mjs';
import { createModernTreasuryClient } from '../functions/api/providers/modern-treasury/client.mjs';
import { createMoovAdapter, moovEventFrom } from '../functions/api/providers/modern-treasury/moov-adapter.mjs';
import { MoovError, moovFetch, moovToken, normalizeTransferStatus, resetMoovTokenCache, withMoovContext } from '../functions/api/providers/parity/moov-client.mjs';
import { addPayeeBank, createPayeeAccount } from '../functions/api/providers/payees/moov.mjs';
import { borrowMoovTestSetup, pretendModernTreasury } from './helpers/modern-treasury-fake.mjs';

const TENANT = '2eff5f1a-929d-4ce3-9a8b-cd96b98df42a';
const PARTNER = '7c1d2e3f-4a5b-4c6d-8e7f-901234567890';
const VENDOR = '16500000-0000-4000-8000-000000000001';

function setup({ cents = 1_000_000, bankPulls = false } = {}) {
  const mt = pretendModernTreasury();
  const owner = mt.party('Freedom', TENANT, { checksops_tenant_id: TENANT });
  const wallet = mt.wallet(TENANT, cents);
  const ownBank = mt.bank(owner.id);
  const payee = mt.party('Roofing Sub', randomUUID(), { checksops_recipient_id: 'r1', checksops_tenant_id: TENANT });
  const payeeBank = mt.bank(payee.id, { party_type: 'individual' });
  const client = createModernTreasuryClient({
    organizationId: 'org', apiKey: 'key', testAccountId: wallet.id, fetchImpl: mt.fetchImpl,
    env: { AWS_MODERN_TREASURY_SANDBOX_ENABLED: 'true', CHECKSOPS_ENV: 'staging' },
  });
  const impl = createMoovAdapter({ client, bankPulls, verificationAccountId: wallet.id });
  const call = (path, opts = {}) => withMoovContext({ environment: 'sandbox', sandboxPublicKey: 'a', sandboxSecretKey: 'b', fetchImpl: impl },
    () => moovFetch(path, { scopes: ['/x'], ...opts }));
  return { mt, owner, wallet, ownBank, payee, payeeBank, client, impl, call };
}
/** The borrowed rows are tagged as Modern Treasury's, as the app would save them. */
const idsOf = (s) => ({ moov: 'modern_treasury', 'moov-acct': s.owner.id, 'wallet-1': s.wallet.id, 'bank-1': s.ownBank.id, 'stk-acct': s.payee.id, 'stk-bank': s.payeeBank.id });
const sendSetup = (s) => borrowMoovTestSetup('moov-production-send.test.mjs', idsOf(s), ['run', 'fakeDb', 'withEnv', 'FLAGS', 'stakeholder', 'partner', 'vendor']);
const statuses = (client) => client.committed.transfers.map((t) => t.status);

test('real send code: a covered send pays the stakeholder once, keyed by the saved row', async () => {
  const s = setup({ cents: 10_000 });
  const x = await sendSetup(s);
  await x.withEnv(x.FLAGS, async () => {
    const client = x.fakeDb();
    const result = await x.run(client, { impl: s.impl });
    assert.equal(result.ok, true, JSON.stringify(result));
    const [payment] = s.mt.payments();
    const [leg] = client.committed.transfers;
    assert.equal(payment.key, leg.id);
    assert.deepEqual(
      [payment.body.type, payment.body.direction, payment.body.subtype, payment.body.priority, payment.body.amount, payment.body.originating_account_id, payment.body.receiving_account_id],
      ['ach', 'credit', 'PPD', 'normal', 2500, s.wallet.id, s.payeeBank.id],
    );
    assert.equal(leg.provider_transfer_id, s.mt.store.payment_orders[0].id);
    assert.deepEqual(statuses(client), ['submitted']);
    // The same click again pays nobody twice.
    const again = await x.run(client, { impl: s.impl });
    assert.equal(again.send.sent_cents, 2500);
    assert.equal(s.mt.payments().length, 1);
    assert.equal(s.mt.balances.get(s.wallet.id), 7_500);
  });
});

test('real send code: same day, partners, vendors and payroll', async () => {
  const s = setup();
  const partner = s.mt.party('Partner Co', PARTNER, { checksops_tenant_id: PARTNER });
  const partnerWallet = s.mt.wallet(PARTNER, 0);
  s.mt.party('Acme Supply', VENDOR, { checksops_tenant_id: VENDOR });
  const vendorWallet = s.mt.wallet(VENDOR, 0);
  const x = await sendSetup(s);
  await x.withEnv(x.FLAGS, async () => {
    const paid = async (body) => {
      // Each pretend database numbers its rows from 1 again. Real row ids never repeat.
      s.mt.store.payment_orders.length = 0;
      const result = await x.run(x.fakeDb(), { impl: s.impl }, body);
      assert.equal(result.ok, true, JSON.stringify(result));
      return s.mt.payments().at(-1).body;
    };
    assert.equal((await paid({ speed: 'same_day' })).priority, 'high');
    const toPartner = await paid({ recipients: [x.partner(700)] });
    assert.deepEqual([toPartner.type, toPartner.receiving_account_id], ['book', partnerWallet.id]);
    const toVendor = await paid({ recipients: [x.vendor(900)] });
    assert.deepEqual([toVendor.type, toVendor.receiving_account_id], ['book', vendorWallet.id]);
    const payroll = await paid({ purpose: 'payroll', check_id: undefined, speed: 'next_day' });
    assert.deepEqual([payroll.type, payroll.amount], ['ach', 2500]);
  });
  assert.equal(partner.external_id, PARTNER);
});

test('real send code: a short balance is refused before any part is sent', async () => {
  const s = setup({ cents: 1000 });
  const x = await sendSetup(s);
  await x.withEnv(x.FLAGS, async () => {
    const client = x.fakeDb();
    const result = await x.run(client, { impl: s.impl });
    assert.equal(result.ok, false);
    assert.equal(result.error, 'bank_not_ready');
    assert.equal(s.mt.payments().length, 0);
    assert.equal(client.committed.transfers.length, 0);
  });
});

test('real send code: a refusal is failed; an unclear answer is unknown and is not sent again', async () => {
  for (const [fail, status, error] of [[422, 'failed', 'send_failed'], [500, 'unknown', 'provider_outcome_unknown'], [409, 'unknown', 'provider_outcome_unknown'], ['network', 'unknown', 'provider_outcome_unknown']]) {
    const s = setup();
    const x = await sendSetup(s);
    await x.withEnv(x.FLAGS, async () => {
      const client = x.fakeDb();
      s.mt.state.failNextPost = fail;
      const result = await x.run(client, { impl: s.impl });
      assert.equal(result.error, error, String(fail));
      assert.deepEqual(statuses(client), [status], String(fail));
      await x.run(client, { impl: s.impl });
      assert.equal(s.mt.payments().length, 1, String(fail));
    });
  }
});

test('real add-funds and transfer-to-bank code', async () => {
  const funding = setup({ cents: 0, bankPulls: true });
  const f = await borrowMoovTestSetup('moov-production-wallet-fund.test.mjs', idsOf(funding), ['run', 'fakeDb', 'withEnv', 'FLAGS']);
  await f.withEnv(f.FLAGS, async () => {
    const result = await f.run(f.fakeDb(), { impl: funding.impl });
    assert.equal(result.ok, true, JSON.stringify(result));
    const { body } = funding.mt.payments()[0];
    assert.deepEqual([body.direction, body.subtype, body.originating_account_id, body.receiving_account_id, body.amount],
      ['debit', 'CCD', funding.wallet.id, funding.ownBank.id, 2500]);
  });
  const withdrawal = setup();
  const w = await borrowMoovTestSetup('moov-production-wallet-withdraw.test.mjs', idsOf(withdrawal), ['run', 'fakeDb', 'withEnv', 'FLAGS']);
  await w.withEnv(w.FLAGS, async () => {
    const result = await w.run(w.fakeDb(), { impl: withdrawal.impl });
    assert.equal(result.ok, true, JSON.stringify(result));
    const { body } = withdrawal.mt.payments()[0];
    assert.deepEqual([body.direction, body.priority, body.receiving_account_id], ['credit', 'high', withdrawal.ownBank.id]);
  });
});

const transferBody = (s, source, destination, extra = {}) => ({
  source: { paymentMethodID: source }, destination: { paymentMethodID: destination }, amount: { currency: 'USD', value: 100 },
  metadata: { checksops_tenant_id: TENANT }, ...extra,
});
const post = (s, body, key = randomUUID()) => s.call('/accounts/platform/transfers', { method: 'POST', idempotencyKey: key, body });
const refusedWith = (code) => (e) => e instanceof MoovError && e.status === 422 && e.body.error === code;

test('money rules the adapter checks itself', async () => {
  const s = setup({ bankPulls: true });
  const strangerParty = s.mt.party('Other', PARTNER, { checksops_tenant_id: PARTNER });
  const strangerWallet = s.mt.wallet(PARTNER, 5000);
  const strangerBank = s.mt.bank(strangerParty.id);
  const newBank = s.mt.bank(s.payee.id, { verification_status: 'unverified' });
  const platformAccount = s.mt.wallet('x', 0, { metadata: {} });
  const own = `mt-wallet-${s.wallet.id}`;
  const cases = [
    [`mt-wallet-${strangerWallet.id}`, `mt-std-${s.payeeBank.id}`, 'wallet_not_owned'],
    [`mt-pull-${strangerBank.id}`, own, 'bank_not_owned'],
    [`mt-pull-${s.payeeBank.id}`, own, 'bank_not_owned'],
    [`mt-pull-${s.ownBank.id}`, `mt-wallet-${strangerWallet.id}`, 'wallet_not_owned'],
    [`mt-pull-${s.ownBank.id}`, `mt-std-${s.payeeBank.id}`, 'bank_to_recipient_not_supported'],
    [own, `mt-std-${newBank.id}`, 'bank_not_verified'],
    [own, `mt-wallet-${platformAccount.id}`, 'recipient_wallet_not_ready'],
    [own, own, 'same_account'],
    ['pm-from-moov', `mt-std-${s.payeeBank.id}`, 'unknown_payment_method'],
  ];
  for (const [from, to, code] of cases) await assert.rejects(post(s, transferBody(s, from, to)), refusedWith(code), code);
  await assert.rejects(post(s, transferBody(s, own, `mt-std-${s.payeeBank.id}`, { amount: { currency: 'USD', value: 1.5 } })), refusedWith('invalid_amount'));
  const sends = setup({ bankPulls: false });
  await assert.rejects(post(sends, transferBody(sends, `mt-pull-${sends.ownBank.id}`, `mt-wallet-${sends.wallet.id}`)), refusedWith('bank_pull_not_allowed'));
  assert.equal(s.mt.payments().length + sends.mt.payments().length, 0);
});

test('the same payment again is found, even after Modern Treasury has forgotten its key', async () => {
  const s = setup();
  const key = randomUUID();
  const send = (value = 2500) => s.call(`/accounts/${s.owner.id}/transfers`, {
    method: 'POST', idempotencyKey: key,
    body: {
      source: { paymentMethodID: `mt-wallet-${s.wallet.id}` }, destination: { paymentMethodID: `mt-std-${s.payeeBank.id}` },
      amount: { currency: 'USD', value }, metadata: { checksops_tenant_id: TENANT },
    },
  });
  const first = await send();
  s.mt.store.payment_orders[0].key = 'forgotten';
  s.mt.store.payment_orders[0].status = 'completed';
  const again = await send();
  assert.deepEqual([again.transferID, again.status], [first.transferID, 'completed']);
  assert.equal(s.mt.payments().length, 1);
  // The same id with another amount is never paid, and reads as unknown.
  await assert.rejects(send(2600), (e) => e instanceof MoovError && e.status === 409);
  assert.equal(s.mt.payments().length, 1);
});

test('a read that fails before the payment is created counts as refused, not unknown', async () => {
  const s = setup();
  await assert.rejects(post(s, transferBody(s, `mt-wallet-${randomUUID()}`, `mt-std-${s.payeeBank.id}`)), (e) => e.status === 404);
  assert.equal(s.mt.payments().length, 0);
});

test('unverified banks and payees\' own accounts are never offered as a way to pay or pull', async () => {
  const s = setup({ bankPulls: true });
  s.mt.bank(s.owner.id, { verification_status: 'unverified' });
  const types = async (id) => (await s.call(`/accounts/${id}/payment-methods`)).map((m) => m.paymentMethodType);
  assert.deepEqual(await types(s.owner.id), ['moov-wallet', 'ach-debit-fund', 'ach-credit-standard', 'ach-credit-same-day']);
  assert.deepEqual(await types(s.payee.id), ['ach-credit-standard', 'ach-credit-same-day']);
});

test('an unreported balance is an error, not zero', async () => {
  const s = setup();
  s.mt.balances.delete(s.wallet.id);
  await assert.rejects(s.call(`/accounts/${s.owner.id}/wallets`), (e) => e.status === 502);
});

test('payees and their banks use the same ChecksOps code; verification takes two amounts', async () => {
  const s = setup();
  const recipientId = randomUUID();
  const payee = { environment: 'sandbox', recipientId, tenantId: TENANT, displayName: 'Jo Smith', email: 'jo@example.com', recipientType: 'individual' };
  const inContext = (fn) => withMoovContext({ environment: 'sandbox', sandboxPublicKey: 'a', sandboxSecretKey: 'b', fetchImpl: s.impl }, fn);
  const { accountId, adopted } = await inContext(() => createPayeeAccount({ ...payee, fetchImpl: s.impl }));
  assert.equal(adopted, false);
  assert.deepEqual(await inContext(() => createPayeeAccount({ ...payee, fetchImpl: s.impl })), { accountId, adopted: true });
  const details = { holderName: 'Jo Smith', holderType: 'individual', bankAccountType: 'checking', routingNumber: '021000021', accountNumber: '000123456789' };
  const bank = await inContext(() => addPayeeBank(accountId, details, s.impl));
  assert.deepEqual([bank.status, bank.lastFourAccountNumber], ['new', '6789']);
  assert.equal((await inContext(() => addPayeeBank(accountId, details, s.impl))).bankAccountID, bank.bankAccountID);
  const verify = `/accounts/${accountId}/bank-accounts/${bank.bankAccountID}/verify`;
  await s.call(verify, { method: 'POST' });
  await assert.rejects(s.call(verify, { method: 'PUT', body: { code: 'MV1234' } }), refusedWith('two_deposit_amounts_required'));
  assert.equal((await s.call(verify, { method: 'PUT', body: { amounts: [12, 34] } })).status, 'successful');
  // One payee cannot reach another's bank.
  await assert.rejects(s.call(`/accounts/${s.payee.id}/bank-accounts/${bank.bankAccountID}`), (e) => e.status === 404);
  assert.doesNotMatch(JSON.stringify(await s.call(`/accounts/${accountId}/bank-accounts`)), /000123456789/);
});

test('every status reads the same as through Moov, and a bounced payment keeps its return code', async () => {
  const s = setup();
  const { transferID } = await post(s, transferBody(s, `mt-wallet-${s.wallet.id}`, `mt-std-${s.payeeBank.id}`));
  const order = s.mt.store.payment_orders[0];
  const read = () => s.call(`/accounts/platform/transfers/${transferID}`);
  const expected = { approved: 'submitted', needs_approval: 'pending', sent: 'processing', brand_new: 'processing', completed: 'completed', returned: 'returned', reversed: 'returned', failed: 'failed', denied: 'failed', cancelled: 'canceled' };
  for (const [from, to] of Object.entries(expected)) {
    order.status = from;
    assert.equal(normalizeTransferStatus((await read()).status), to, from);
  }
  order.status = 'returned';
  order.current_return = { code: 'R01', reason: 'Insufficient funds' };
  // Webhook hint -> the confirmation ChecksOps already does -> the event its transfer code reads.
  const hint = moovEventFrom({ ok: true, ignored: false, deliveryId: 'd1', resource: { kind: 'payment_order', id: transferID } });
  const confirmed = await confirmMoovWebhookPayload(hint, {
    environment: 'sandbox', fetchImpl: s.impl,
    secrets: { MOOV_SANDBOX_PUBLIC_KEY: 'a', MOOV_SANDBOX_SECRET_KEY: 'b', MOOV_SANDBOX_PLATFORM_ACCOUNT_ID: 'platform' },
  });
  assert.equal(confirmed.ok, true, JSON.stringify(confirmed));
  const event = interpretMoovTransferEvent(confirmed.payload);
  assert.deepEqual([event.status, event.returnCode, event.returnReason], ['returned', 'R01', 'Insufficient funds']);
  assert.equal(moovEventFrom({ ok: true, ignored: true }), null);
});

test('jobs not built yet say so; the stand-in token is never kept for the real Moov', async () => {
  const s = setup();
  for (const path of [`/accounts/${s.payee.id}/capabilities`, `/accounts/${s.owner.id}/onboarding-invites`, `/accounts/${s.owner.id}/transfers/schedules/1`]) {
    await assert.rejects(s.call(path), refusedWith('not_supported_by_modern_treasury'), path);
  }
  resetMoovTokenCache();
  await s.call(`/accounts/${s.owner.id}`, { scopes: ['/same'] });
  const real = await withMoovContext({ environment: 'sandbox', sandboxPublicKey: 'a', sandboxSecretKey: 'b' },
    () => moovToken(['/same'], undefined, async () => new Response(JSON.stringify({ access_token: 'real', expires_in: 300 }))));
  assert.equal(real, 'real');
  resetMoovTokenCache();
  await assert.rejects(s.impl('https://example.com/accounts'), /unexpected_host/);
});
