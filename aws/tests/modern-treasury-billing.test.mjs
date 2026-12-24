/**
 * Invoices and ChecksOps' monthly fee through the plug: the real invoice and fee collection code, with the pretend
 * databases of their Moov tests, against a pretend Modern Treasury.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { runProviderInvoiceAction } from '../functions/api/invoice-provider.mjs';
import { createModernTreasuryClient } from '../functions/api/providers/modern-treasury/client.mjs';
import { centsOf } from '../functions/api/providers/modern-treasury/invoices.mjs';
import { createMoovAdapter } from '../functions/api/providers/modern-treasury/moov-adapter.mjs';
import { MoovError, moovFetch, withMoovContext } from '../functions/api/providers/parity/moov-client.mjs';
import { postTransfer, submitOccurrence } from '../functions/api/tenant-billing-engine.mjs';
import { borrowMoovTestSetup, pretendModernTreasury } from './helpers/modern-treasury-fake.mjs';

const TENANT = '2eff5f1a-929d-4ce3-9a8b-cd96b98df42a';
const OTHER = '7c1d2e3f-4a5b-4c6d-8e7f-901234567890';
const ENV = { environment: 'sandbox', sandboxPublicKey: 'a', sandboxSecretKey: 'b' };

function setup({ bankPulls = false, platform = true } = {}) {
  const mt = pretendModernTreasury();
  const owner = mt.party('Freedom', TENANT, { checksops_tenant_id: TENANT });
  const wallet = mt.wallet(TENANT, 0);
  const bank = mt.bank(owner.id);
  const platformWallet = mt.wallet('90000000-0000-4000-8000-000000000001', 0);
  const client = createModernTreasuryClient({
    organizationId: 'org', apiKey: 'key', testAccountId: wallet.id, fetchImpl: mt.fetchImpl,
    env: { AWS_MODERN_TREASURY_SANDBOX_ENABLED: 'true', CHECKSOPS_ENV: 'staging' },
  });
  const impl = createMoovAdapter({ client, bankPulls, platformWalletId: platform ? platformWallet.id : null });
  const call = (path, opts = {}) => withMoovContext({ ...ENV, fetchImpl: impl }, () => moovFetch(path, { scopes: ['/x'], ...opts }));
  return { mt, owner, wallet, bank, platformWallet, impl, call };
}
const refused = (text) => (e) => e instanceof MoovError && e.status === 422 && JSON.stringify(e.body).includes(text);

// ------------------------------------------------------------------ invoices

const CREATE = {
  customer_name: 'Pat Customer', customer_email: 'pat@example.com', description: 'Roof repair', due_date: '2027-01-15', invoice_date: '2026-12-23',
  line_items: [{ name: 'Roof', unit_price: 100.1, quantity: 3 }, { name: 'Gutter', unit_price: 19.99, quantity: 1 }],
};
async function invoicing(options) {
  const s = setup(options);
  const { store } = await borrowMoovTestSetup('invoice-provider-hardening.test.mjs', { 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa': s.owner.id }, ['store']);
  const db = store();
  const act = (body, sendEmail) => withMoovContext({ ...ENV, fetchImpl: s.impl }, () => runProviderInvoiceAction({
    client: db, body, fetchImpl: s.impl, sendEmail, ctx: { environment: 'sandbox', tenantId: TENANT, userId: randomUUID() },
  }));
  return { ...s, db, act, invoice: () => s.mt.store.invoices[0] };
}

test('real invoice code: create and send makes one invoice, paid into the company\'s own account', async () => {
  const s = await invoicing();
  const sent = await s.act({ action: 'create_and_send', request_id: 'req-12345678', ...CREATE });
  assert.equal(sent.success, true, JSON.stringify(sent));
  const made = s.invoice();
  assert.deepEqual([made.status, made.total_amount, made.originating_account_id, made.due_date], ['unpaid', 32029, s.wallet.id, '2027-01-15']);
  assert.deepEqual([made.invoicer_name, made.recipient_email, made.payment_method, made.payment_type, made.notifications_enabled], ['Freedom', 'pat@example.com', 'ui', undefined, true]);
  const saved = s.db.calls.find((c) => /INSERT INTO public\.moov_invoices/.test(c.sql)).params;
  assert.deepEqual([saved[3], saved[11], saved[12], saved[13], saved[16]], [made.id, 320.29, 0, 'unpaid', 'https://pay.example/invoice']);
  const again = await s.act({ action: 'create_and_send', request_id: 'req-12345678', ...CREATE });
  assert.equal(again.idempotent, true);
  assert.equal(s.mt.store.invoices.length, 1);
});

test('real invoice code: draft, send, payment, sync, and no cancel once money came in', async () => {
  const s = await invoicing();
  const draft = await s.act({ action: 'create', ...CREATE });
  assert.equal(draft.invoice.status, 'draft');
  assert.equal((await s.call(`/accounts/${s.owner.id}/invoices/${s.invoice().id}`)).paymentLinkURL, null);
  const row = s.db.rows[0];
  assert.equal((await s.act({ action: 'send', invoice_id: row.id })).success, true);
  assert.equal(s.invoice().status, 'unpaid');

  Object.assign(s.invoice(), { status: 'partially_paid', amount_paid: 10000 });
  const part = await s.call(`/accounts/${s.owner.id}/invoices/${s.invoice().id}`);
  assert.deepEqual([part.status, part.paidAmount.valueDecimal, part.lineItems.items[0].basePrice.valueDecimal], ['unpaid', '100.00', '100.10']);
  await assert.rejects(s.call(`/accounts/${s.owner.id}/invoices/${s.invoice().id}`, { method: 'DELETE' }), refused('cannot be canceled'));

  Object.assign(s.invoice(), { status: 'paid', amount_paid: 32029, paid_at: '2027-01-02T00:00:00Z' });
  assert.equal((await s.act({ action: 'sync' })).synced, 1);
  const update = s.db.calls.findLast((c) => /UPDATE public\.moov_invoices/.test(c.sql)).params;
  assert.deepEqual([update[1], update[4], update[7]], ['paid', 320.29, '2027-01-02T00:00:00Z']);
  await assert.rejects(s.call(`/accounts/${s.owner.id}/invoices/${s.invoice().id}`, { method: 'DELETE' }), refused('cannot be canceled'));
  assert.equal(s.invoice().status, 'paid');
});

test('real invoice code: resend of a sent invoice goes by ChecksOps email; cancel voids an unpaid one', async () => {
  const s = await invoicing();
  await s.act({ action: 'create_and_send', ...CREATE });
  const row = s.db.rows[0];
  Object.assign(row, { customer_email: 'pat@example.com', public_token: 't', payment_link_url: 'https://pay.example/invoice', total_amount: 320.29 });
  const mails = [];
  const resent = await s.act({ action: 'resend', invoice_id: row.id }, async (mail) => { mails.push(mail); return { deliveredCount: 1 }; });
  assert.deepEqual([resent.success, resent.resentBy, mails.length], [true, 'checksops_email', 1]);
  const canceled = await s.act({ action: 'cancel', invoice_id: row.id });
  assert.deepEqual([canceled.success, canceled.provider_warning, s.invoice().status], [true, null, 'voided']);
  assert.equal((await s.call(`/accounts/${s.owner.id}/invoices/${s.invoice().id}`)).status, 'canceled');
});

test('an invoice with no due date is refused, and none is made up', async () => {
  const s = await invoicing();
  const result = await s.act({ action: 'create_and_send', ...CREATE, due_date: null });
  assert.equal(result.success === true, false);
  assert.match(JSON.stringify(result), /Add a due date/);
  assert.equal(s.mt.store.invoices.length, 0);
});

test('one company cannot see, send or cancel another\'s invoice, or bill someone who is not an invoice customer', async () => {
  const s = await invoicing();
  await s.act({ action: 'create', ...CREATE });
  const other = s.mt.party('Other Co', OTHER, { checksops_tenant_id: OTHER });
  const path = `/accounts/${other.id}/invoices/${s.invoice().id}`;
  for (const opts of [{}, { method: 'PATCH', body: { status: 'unpaid' } }, { method: 'DELETE' }]) {
    await assert.rejects(s.call(path, opts), (e) => e.status === 404);
  }
  assert.deepEqual(await s.call(`/accounts/${other.id}/invoices`), []);
  assert.equal((await s.call(`/accounts/${s.owner.id}/invoices`)).length, 1);
  assert.equal(s.invoice().status, 'draft');
  const body = { customerAccountID: other.id, dueDate: '2027-01-15', lineItems: { items: [{ name: 'x', quantity: 1, basePrice: { currency: 'USD', valueDecimal: '1.00' } }] } };
  await assert.rejects(s.call(`/accounts/${s.owner.id}/invoices`, { method: 'POST', idempotencyKey: 'k', body }), refused('not_an_invoice_customer'));
  // An invoice customer holds nothing.
  const customer = s.invoice().counterparty_id;
  await assert.rejects(s.call(`/accounts/${customer}/wallets`, { method: 'POST', body: { name: 'x' } }), refused('wallet_owner_not_an_organization'));
});

test('cents are read exactly', () => {
  assert.deepEqual(['0.29', '1.1', '100', '1.15'].map((v) => centsOf({ currency: 'USD', valueDecimal: v })), [29, 110, 10000, 115]);
  for (const bad of ['1.005', '-1.00', '1e3', '', undefined]) assert.throws(() => centsOf({ valueDecimal: bad }), /invalid_amount/);
});

// ------------------------------------------------------------------ monthly fee

const fees = await borrowMoovTestSetup('tenant-fee-pull-savepoints.test.mjs', {}, ['pgTransaction', 'occurrenceRows', 'OCCURRENCE', 'PERIOD', 'AMOUNT', 'captureErrors']);
const pull = async (s, { source = s.bank.id, impl = s.impl } = {}) => {
  const client = fees.pgTransaction({ rows: fees.occurrenceRows() });
  return (await fees.captureErrors(() => submitOccurrence(client, {
    occurrence: { id: fees.OCCURRENCE, tenant_id: TENANT, billing_period: fees.PERIOD, amount_cents: fees.AMOUNT, status: 'due' },
    readiness: {
      environment: 'sandbox', settings: { billing_day_of_month: 1 },
      authorization: { tenant_id: TENANT, provider_payment_method_id: `mt-pull-${source}`, provider_account_id: s.owner.id },
    },
    destination: { accountId: randomUUID(), paymentMethodId: `mt-wallet-${s.platformWallet.id}`, environment: 'sandbox' },
    fetchImpl: impl,
    deps: {
      simulate: false, bankOnly: true, moovContext: ENV, postTransfer,
      resolveBillingDebitSource: async () => ({ ok: true, sourceMethodId: `mt-pull-${source}`, sourceAccountId: s.owner.id }),
    },
  }))).result;
};

test('real fee code: the monthly fee is pulled once from the company\'s bank into ChecksOps\' own account', async () => {
  const s = setup({ bankPulls: true });
  const first = await pull(s);
  assert.equal(first.ok, true, JSON.stringify(first));
  const [payment] = s.mt.payments();
  assert.deepEqual(
    [payment.body.direction, payment.body.subtype, payment.body.amount, payment.body.receiving_account_id, payment.body.originating_account_id],
    ['debit', 'CCD', fees.AMOUNT, s.bank.id, s.platformWallet.id],
  );
  assert.deepEqual([payment.body.metadata.checksops_kind, payment.body.metadata.checksops_period, payment.body.metadata.checksops_tenant_id], ['monthly_subscription', fees.PERIOD, TENANT]);
  assert.equal(first.occurrence.status, 'submitted');
  // A retry of the same month is the same payment.
  assert.equal((await pull(s)).ok, true);
  assert.equal(s.mt.store.payment_orders.length, 1);
});

test('a fee never comes from another company\'s bank, never goes elsewhere, and is off without ChecksOps\' account', async () => {
  const s = setup({ bankPulls: true });
  const other = s.mt.party('Other Co', OTHER, { checksops_tenant_id: OTHER });
  assert.equal((await pull(s, { source: s.mt.bank(other.id).id })).ok, false);
  assert.equal((await pull(setup({ bankPulls: true, platform: false }))).ok, false);
  assert.equal((await pull(setup())).ok, false);
  const transfer = (kind) => s.call(`/accounts/${s.owner.id}/transfers`, {
    method: 'POST', idempotencyKey: randomUUID(),
    body: {
      source: { paymentMethodID: `mt-pull-${s.bank.id}` }, destination: { paymentMethodID: `mt-wallet-${s.platformWallet.id}` },
      amount: { currency: 'USD', value: 100 }, metadata: { checksops_tenant_id: TENANT, checksops_kind: kind },
    },
  });
  await assert.rejects(transfer(undefined), refused('not_a_fee'));
  assert.equal(s.mt.payments().length, 0);
  assert.ok((await transfer('billing_verification')).transferID);
});

test('a fee with no clear answer is held for a person to check, not called failed', async () => {
  const s = setup({ bankPulls: true });
  for (const failure of ['network', 500, 409]) {
    s.mt.state.failNextPost = failure;
    const unclear = await pull(s);
    assert.equal(unclear.ok, false);
    assert.equal(unclear.collection_status, 'RECONCILIATION REQUIRED', `${failure}: ${JSON.stringify(unclear)}`);
  }
  s.mt.state.failNextPost = 422;
  assert.equal((await pull(s)).collection_status, 'FAILED');
});

test('there are no fee plans here, and that is what ChecksOps is told', async () => {
  const s = setup();
  assert.deepEqual(await s.call(`/accounts/${s.owner.id}/fee-plans`), []);
  assert.deepEqual(await s.call(`/accounts/${s.owner.id}/fee-plan-agreements`), []);
  await assert.rejects(s.call(`/accounts/${s.owner.id}/fee-plan-agreements`, { method: 'POST', body: { planID: randomUUID() } }), refused('not_supported_by_modern_treasury'));
});
