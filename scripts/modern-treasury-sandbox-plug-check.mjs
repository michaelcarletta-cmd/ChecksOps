#!/usr/bin/env node
/**
 * Runs the plug (moov-adapter.mjs) against the real Modern Treasury Sandbox, with test money. ChecksOps' own Moov
 * request function makes every call, so this is the path the app would use.
 *
 *   1. two made-up companies, each with a wallet; $100 of test money in the first
 *   2. link a bank to the first company and check it with two small deposits
 *   3. pay $25 to that bank, then ask for the same payment again: it must be paid once
 *   4. move $10 from the first company to the second
 *   5. for information: does Modern Treasury itself refuse a second payment with the same ChecksOps id under a new key?
 *
 * Usage: <staging provider secret JSON> | node scripts/modern-treasury-sandbox-plug-check.mjs --secret-stdin
 * Workflow: .github/workflows/staging-modern-treasury-practice-payment.yml, check "plug".
 *
 * A part that fails is reported and the parts that do not need it still run. Nothing here contacts Moov or a database.
 * The Actions log is public: no key, name or bank number is printed.
 */
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { createMoovAdapter } from '../aws/functions/api/providers/modern-treasury/moov-adapter.mjs';
import { availableCents, buildPayout, normalizePaymentStatus } from '../aws/functions/api/providers/modern-treasury/requests.mjs';
import { PRACTICE_BANK, SANDBOX, runFromStdin, word } from './modern-treasury-sandbox-check.mjs';
import { checkTools, reason, stop } from './modern-treasury-sandbox-tools.mjs';

const DEPOSIT_CENTS = 10_000;
const PAYOUT_CENTS = 2_500;
const MOVE_CENTS = 1_000;
const ENDED = new Set(['completed', 'failed', 'canceled', 'returned']);

export async function runPlugCheck({ client, legalEntityIds, connectionId = null, log = console.log, tries = 30, waitMs = 10_000, sleep }) {
  const { until, results, part, open, through } = checkTools({ client, connectionId, log, tries, waitMs, sleep });
  const spendable = async (id) => availableCents(await client.get(`/api/internal_accounts/${id}/balance_reports/latest`));
  const ended = async (id, label) => {
    const status = await until(label, async () => normalizePaymentStatus((await client.get(`/api/payment_orders/${id}`)).status), (s) => ENDED.has(s), word);
    if (status !== 'completed') stop(`${label}: it ended as ${status}.`, 'payment_not_completed');
  };
  const paymentsFor = async (key) => (await client.list('/api/payment_orders', { external_id: key })).filter((o) => o.external_id === key);

  await part('companies', [], '1. Two made-up companies have wallets, and the first has $100.00 of test money', async () => {
    const [from, to] = [await open('ChecksOps practice company A', legalEntityIds[0]), await open('ChecksOps practice company B', legalEntityIds[1])];
    await client.post('/api/simulations/incoming_payment_details/create_async', {
      type: 'ach', direction: 'credit', amount: DEPOSIT_CENTS, currency: 'USD', internal_account_id: from.walletId,
    }, randomUUID(), { returnsObject: false });
    await until('the deposit to be spendable', () => spendable(from.walletId), (cents) => (cents ?? 0) >= DEPOSIT_CENTS, String);
    return { from, to };
  });
  const { from, to } = results.companies ?? {};
  const adapter = createMoovAdapter({ client, bankPulls: false, connectionId, verificationAccountId: from?.walletId ?? null });
  const call = through(adapter);

  await part('plug', ['companies'], '2. The plug finds the wallet and its balance', async () => {
    const [wallet, ...more] = await call(`/accounts/${from.accountId}/wallets`);
    if (more.length || wallet?.walletID !== from.walletId || wallet.availableBalance.value !== DEPOSIT_CENTS) stop('The wallet or its balance is wrong.', 'wallet_mismatch');
  });

  await part('bank', ['companies'], '3. A bank is linked and is not usable yet', async () => {
    const bank = await call(`/accounts/${from.accountId}/bank-accounts`, {
      method: 'POST',
      body: { account: { routingNumber: PRACTICE_BANK.routing_number, accountNumber: PRACTICE_BANK.account_number, holderName: 'ChecksOps practice company A', holderType: 'business', bankAccountType: 'checking' } },
    });
    const methods = await call(`/accounts/${from.accountId}/payment-methods`);
    if (bank.status === 'verified' || methods.some((m) => m.bankAccount)) stop('The bank was usable before it was checked.', 'bank_usable_too_early');
    return bank;
  });
  const bankPath = results.bank && `/accounts/${from.accountId}/bank-accounts/${results.bank.bankAccountID}`;

  await part('deposits', ['bank'], '4. Two small deposits are sent to the bank', async () => {
    await call(`${bankPath}/verify`, { method: 'POST' });
    const small = async () => (await client.list('/api/payment_orders', { originating_account_id: from.walletId, direction: 'credit' }))
      .filter((o) => o.receiving_account_id === results.bank.bankAccountID && o.amount < 100);
    const found = await until('the two small deposits', small,
      (orders) => orders.length === 2 && orders.every((o) => normalizePaymentStatus(o.status) === 'completed'),
      (orders) => JSON.stringify((orders ?? []).map((o) => word(o.status))));
    return found.map((o) => o.amount);
  });

  await part('verified', ['deposits'], '5. The bank is approved with the two amounts, and can now be paid', async () => {
    const answer = await call(`${bankPath}/verify`, { method: 'PUT', body: { amounts: results.deposits } });
    if (answer.status !== 'successful') stop('The two amounts were not accepted.', 'bank_not_verified');
    const methods = await call(`/accounts/${from.accountId}/payment-methods`);
    if (!methods.some((m) => m.paymentMethodID === `mt-std-${results.bank.bankAccountID}`)) stop('The bank is not offered.', 'bank_not_offered');
  });

  const transfer = (key, destination, cents) => call(`/accounts/${from.accountId}/transfers`, {
    method: 'POST', idempotencyKey: key,
    body: {
      source: { paymentMethodID: `mt-wallet-${from.walletId}` }, destination: { paymentMethodID: destination },
      amount: { currency: 'USD', value: cents }, metadata: { checksops_tenant_id: from.tenantId },
    },
  });

  await part('payout', ['verified'], '6. $25.00 is paid to the bank, and asking again does not pay twice', async () => {
    const key = randomUUID();
    const destination = `mt-std-${results.bank.bankAccountID}`;
    const first = await transfer(key, destination, PAYOUT_CENTS);
    const again = await transfer(key, destination, PAYOUT_CENTS);
    const made = await paymentsFor(key);
    if (again.transferID !== first.transferID || made.length !== 1) stop(`The same payment was made ${made.length} times.`, 'paid_twice');
    await ended(first.transferID, 'the payment to the bank');
    return { key };
  });

  await part('between', ['companies'], '7. $10.00 moves from the first company to the second, once', async () => {
    const key = randomUUID();
    const first = await transfer(key, `mt-wallet-${to.walletId}`, MOVE_CENTS);
    const again = await transfer(key, `mt-wallet-${to.walletId}`, MOVE_CENTS);
    if (again.transferID !== first.transferID || (await paymentsFor(key)).length !== 1) stop('The same move was made more than once.', 'paid_twice');
    await ended(first.transferID, 'the move between companies');
    await until('the money to reach the second company', () => spendable(to.walletId), (cents) => cents === MOVE_CENTS, String);
  });

  // Modern Treasury's own two safeguards, asked without the plug's lookup in front. Test money, so a second payment is only information.
  if (results.payout) {
    const repeat = async (idempotencyKey) => {
      await client.post('/api/payment_orders', buildPayout({
        transferId: results.payout.key, tenantId: from.tenantId, fromAccountId: from.walletId, toExternalAccountId: results.bank.bankAccountID,
        amountCents: PAYOUT_CENTS, recipientType: 'business',
      }), idempotencyKey);
      return (await paymentsFor(results.payout.key)).length;
    };
    for (const [label, key] of [['the same key', results.payout.key], ['a new key and the same ChecksOps id', randomUUID()]]) {
      try {
        log(`INFO     Modern Treasury itself, asked again with ${label}: ${await repeat(key)} payment(s) exist.`);
      } catch (error) {
        log(`INFO     Modern Treasury itself, asked again with ${label}: refused (${reason(error)}).`);
      }
    }
  }
  return Object.values(results).every(Boolean);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  await runFromStdin('modern-treasury-sandbox-plug-check.mjs', async (client) => {
    const passed = await runPlugCheck({ client, legalEntityIds: [SANDBOX.legalEntityId, SANDBOX.secondLegalEntityId], connectionId: SANDBOX.connectionId });
    console.log(passed ? 'Finished. Every part passed.' : 'Finished. Not every part passed.');
    return passed;
  });
}
