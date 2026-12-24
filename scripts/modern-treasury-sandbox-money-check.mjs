#!/usr/bin/env node
/**
 * ChecksOps' monthly fee and automatic sweeps, through the plug (moov-adapter.mjs) and the daily sweep code (sweeps.mjs),
 * against the real Modern Treasury Sandbox. Test money, a made-up company, and a made-up ChecksOps account.
 *
 * Their guide "Simulate a Return" (read 2026-12-24): a payment with a bank account numbered 100XX comes back with return
 * code RXX, minutes later. 10001 is "not enough money". Its examples are payouts; this check tries it on a pull.
 *
 * Usage: <staging provider secret JSON> | node scripts/modern-treasury-sandbox-money-check.mjs --secret-stdin
 * Workflow: .github/workflows/staging-modern-treasury-practice-payment.yml, check "money".
 *
 * A part that fails is reported and the parts that do not need it still run. Nothing here contacts Moov or a database,
 * and no daily job is created: the check plays four days by hand. The Actions log is public: no key, name or bank number
 * is printed.
 */
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { createMoovAdapter } from '../aws/functions/api/providers/modern-treasury/moov-adapter.mjs';
import { availableCents, balanceCents, buildBankPull, normalizePaymentStatus } from '../aws/functions/api/providers/modern-treasury/requests.mjs';
import { runDailySweep } from '../aws/functions/api/providers/modern-treasury/sweeps.mjs';
import { PRACTICE_BANK, SANDBOX, runFromStdin, waiter, word } from './modern-treasury-sandbox-check.mjs';
import { checkTools, stop } from './modern-treasury-sandbox-tools.mjs';

export const BOUNCING_ACCOUNT = '10001';
const DEPOSIT_CENTS = 10_000;
const FEE_CENTS = 1_500;
const ENDED = new Set(['completed', 'failed', 'canceled', 'returned']);
const dollars = (cents) => `$${(cents / 100).toFixed(2)}`;

export async function runMoneyCheck({ client, legalEntityIds, connectionId = null, log = console.log, tries = 30, waitMs = 10_000, sleep }) {
  const { until, results, part, open, through } = checkTools({ client, connectionId, log, tries, waitMs, sleep });
  const untilReturned = waiter({ tries: tries * 2, waitMs, ...(sleep ? { sleep } : {}) });
  const statusOf = async (id) => normalizePaymentStatus((await client.get(`/api/payment_orders/${id}`)).status);
  const completed = async (id, label) => {
    const status = await until(label, () => statusOf(id), (s) => ENDED.has(s), word);
    if (status !== 'completed') stop(`${label}: it ended as ${status}.`, 'payment_not_completed');
  };
  const paymentsFor = async (key) => (await client.list('/api/payment_orders', { external_id: key })).filter((o) => o.external_id === key);
  /** The balance once nothing is on its way: every payment ended, nothing held, and the same twice in a row. */
  const settled = async (walletId) => {
    let before = null;
    let same = false;
    const read = async () => {
      const [report, orders] = await Promise.all([
        client.get(`/api/internal_accounts/${walletId}/balance_reports/latest`), client.list('/api/payment_orders', { originating_account_id: walletId }),
      ]);
      const now = availableCents(report);
      const quiet = now !== null && now === balanceCents(report, 'current_ledger') && orders.every((o) => ENDED.has(normalizePaymentStatus(o.status)));
      same = quiet && now === before;
      before = quiet ? now : null;
      return now;
    };
    return until('the balance to settle', read, () => same, String);
  };

  await part('accounts', [], '1. A made-up company has $100.00 of test money, and a made-up ChecksOps account has $0.00', async () => {
    const company = await open('ChecksOps practice sweeps', legalEntityIds[0]);
    // ChecksOps' own account carries no company tag, so it can never be taken for a company's wallet.
    const platform = await client.post('/api/internal_accounts', {
      currency: 'USD', name: 'ChecksOps practice fees', legal_entity_id: legalEntityIds[1], ...(connectionId ? { connection_id: connectionId } : {}),
      debitable: false, metadata: { checksops_practice: 'platform' },
    }, randomUUID());
    await until('the ChecksOps account to open', () => client.get(`/api/internal_accounts/${platform.id}`), (a) => a.status === 'active', (a) => word(a?.status));
    await client.post('/api/simulations/incoming_payment_details/create_async', {
      type: 'ach', direction: 'credit', amount: DEPOSIT_CENTS, currency: 'USD', internal_account_id: company.walletId,
    }, randomUUID(), { returnsObject: false });
    await until('the deposit to be spendable', async () => availableCents(await client.get(`/api/internal_accounts/${company.walletId}/balance_reports/latest`)),
      (cents) => (cents ?? 0) >= DEPOSIT_CENTS, String);
    return { company, platformId: platform.id };
  });
  const { company, platformId } = results.accounts ?? {};
  const call = through(createMoovAdapter({
    client, bankPulls: true, connectionId, verificationAccountId: company?.walletId ?? null, platformWalletId: platformId ?? null, sweepsRun: true,
  }));
  const linkBank = (accountNumber) => call(`/accounts/${company.accountId}/bank-accounts`, {
    method: 'POST',
    body: { account: { routingNumber: PRACTICE_BANK.routing_number, accountNumber, holderName: 'ChecksOps practice sweeps', holderType: 'business', bankAccountType: 'checking' } },
  });

  await part('bank', ['accounts'], "2. The company's bank is linked and checked with two small deposits", async () => {
    const { bankAccountID: id } = await linkBank(PRACTICE_BANK.account_number);
    const path = `/accounts/${company.accountId}/bank-accounts/${id}/verify`;
    await call(path, { method: 'POST' });
    const orders = await until('the two small deposits',
      async () => (await client.list('/api/payment_orders', { originating_account_id: company.walletId, direction: 'credit' })).filter((o) => o.receiving_account_id === id),
      (rows) => rows.length === 2 && rows.every((o) => normalizePaymentStatus(o.status) === 'completed'), (rows) => String(rows?.length));
    if ((await call(path, { method: 'PUT', body: { amounts: orders.map((o) => o.amount) } })).status !== 'successful') stop('The two amounts were not accepted.', 'bank_not_verified');
    return id;
  });

  // ---------------------------------------------------------------- the monthly fee
  await part('fee', ['bank'], `3. A monthly fee of ${dollars(FEE_CENTS)} goes from the company's bank to ChecksOps, once, and its wallet is not touched`, async () => {
    const wallet = await settled(company.walletId);
    const key = randomUUID();
    const send = () => call(`/accounts/${company.accountId}/transfers`, {
      method: 'POST', idempotencyKey: key,
      body: {
        source: { paymentMethodID: `mt-pull-${results.bank}` }, destination: { paymentMethodID: `mt-wallet-${platformId}` },
        amount: { currency: 'USD', value: FEE_CENTS },
        metadata: { checksops_tenant_id: company.tenantId, checksops_kind: 'monthly_subscription', checksops_period: '2026-12' },
      },
    });
    const [first, again] = [await send(), await send()];
    const made = await paymentsFor(key);
    if (again.transferID !== first.transferID || made.length !== 1) stop(`The same fee was taken ${made.length} times.`, 'paid_twice');
    if (made[0].metadata?.checksops_kind !== 'monthly_subscription') stop('The fee is not marked as a fee.', 'fee_mark_missing');
    await completed(first.transferID, 'the fee');
    const [fees, after] = [await settled(platformId), await settled(company.walletId)];
    if (fees !== FEE_CENTS) stop(`ChecksOps' account holds ${dollars(fees)}.`, 'fee_amount_wrong');
    if (after !== wallet) stop("The company's wallet changed.", 'wallet_changed');
  });
  await part('feeline', ['fee'], "4. The fee shows on the Platform Finance history, with the right balance", async () => {
    const lines = await until('the fee line', () => call(`/accounts/${platformId}/wallets/${platformId}/transactions?count=25`),
      (rows) => rows.length > 0 && rows.every((l) => l.status === 'completed'), (rows) => String(rows?.length));
    if (lines.length !== 1 || lines[0].grossAmount !== FEE_CENTS || lines[0].availableBalance !== FEE_CENTS) stop('The history line is wrong.', 'history_wrong');
  });

  // ---------------------------------------------------------------- sweeps: four days, played by hand
  const sweepPath = () => `/accounts/${company.accountId}/sweep-configs`;
  const keep = (minimumBalance) => call(`${sweepPath()}/${company.walletId}`, { method: 'PATCH', body: { minimumBalance } });
  const day = (n) => runDailySweep({ client, walletId: company.walletId, day: `2026-01-0${n}` });
  const expectMove = (result, direction, cents) => {
    if (!result.moved || result.direction !== direction || result.cents !== cents) {
      stop(`Expected a ${direction} of ${dollars(cents)}, but ${result.moved ? `it was a ${result.direction} of ${dollars(result.cents)}` : `nothing moved: ${result.reason}`}.`, 'sweep_wrong');
    }
  };
  const expectNothing = (result, why) => {
    if (result.moved || result.reason !== why) stop(result.moved ? 'Money moved.' : `The reason was ${result.reason}, not ${why}.`, 'sweep_wrong');
  };

  await part('push', ['bank'], '5. Day 1, keep $60.00: the extra goes to the bank, and a second run that day moves nothing', async () => {
    const before = await settled(company.walletId);
    const saved = await call(sweepPath(), {
      method: 'POST',
      body: { walletID: company.walletId, status: 'enabled', minimumBalance: '60.00', pushPaymentMethodID: `mt-std-${results.bank}`, pullPaymentMethodID: `mt-pull-${results.bank}` },
    });
    if (saved.status !== 'enabled' || saved.minimumBalance !== '60.00') stop('The settings were not saved.', 'settings_wrong');
    const result = await day(1);
    expectMove(result, 'push', before - 6_000);
    expectNothing(await day(1), 'already_ran');
    await completed(result.paymentId, 'the sweep to the bank');
    const after = await settled(company.walletId);
    if (after !== 6_000) stop(`The wallet holds ${dollars(after)}, not $60.00.`, 'balance_wrong');
  });
  await part('pull', ['push'], '6. Day 2, keep $75.00: the missing $15.00 comes from the bank', async () => {
    await keep('75.00');
    const result = await day(2);
    expectMove(result, 'pull', 1_500);
    await completed(result.paymentId, 'the sweep from the bank');
    const after = await settled(company.walletId);
    if (after !== 7_500) stop(`The wallet holds ${dollars(after)}, not $75.00.`, 'balance_wrong');
    expectNothing(await day(3), 'at_target');
    const history = await call(`/accounts/${company.accountId}/wallets/${company.walletId}/sweeps?count=50`);
    if (history.length !== 2 || history.some((h) => h.status !== 'paid') || history[0].transferAmount !== '-15.00') stop('The sweep history is wrong.', 'history_wrong');
  });
  await part('bounced', ['pull'], '7. Day 4, keep $90.00: after the bank sends a pull back, no new pull is tried', async () => {
    await keep('90.00');
    // A bank that bounces cannot pass its own check, so this one pull is made without the plug, marked as a sweep.
    const { bankAccountID: id } = await linkBank(BOUNCING_ACCOUNT);
    const key = randomUUID();
    const order = buildBankPull({ transferId: key, tenantId: company.tenantId, toAccountId: company.walletId, fromExternalAccountId: id, amountCents: 1_500, holderType: 'business' });
    order.metadata.checksops_kind = 'sweep';
    const made = await client.post('/api/payment_orders', order, key);
    const status = await untilReturned('the pull to come back', () => statusOf(made.id), (s) => ['returned', 'failed', 'canceled'].includes(s), word);
    if (status !== 'returned') stop(`The pull ended as ${status}.`, 'not_returned');
    const seen = await call(`/accounts/${company.accountId}/transfers/${made.id}`);
    if (seen.status !== 'reversed' || seen.source.achDetails?.return?.code !== 'R01') stop('ChecksOps does not see why it came back.', 'return_not_shown');
    const after = await settled(company.walletId);
    if (after !== 7_500) stop(`The wallet holds ${dollars(after)}, not $75.00, after the pull came back.`, 'balance_wrong');
    expectNothing(await day(4), 'last_pull_came_back');
  });
  await part('off', ['push'], '8. Turned off, the sweep moves nothing', async () => {
    const saved = await call(`${sweepPath()}/${company.walletId}`, { method: 'PATCH', body: { status: 'disabled' } });
    if (saved.status !== 'disabled') stop('It was not turned off.', 'settings_wrong');
    expectNothing(await day(5), 'off');
  });
  await part('history', ['push'], "9. The company's wallet history adds up, from the first deposit to today's balance", async () => {
    const balance = await settled(company.walletId);
    const addsUp = (rows) => rows.length > 0 && rows.every((l) => l.status === 'completed') && rows.reduce((sum, l) => sum + l.grossAmount, 0) === balance;
    const rows = await until('every line to show', () => call(`/accounts/${company.accountId}/wallets/${company.walletId}/transactions?count=100`), addsUp,
      (r) => `${r?.length} lines adding up to ${dollars((r ?? []).reduce((sum, l) => sum + l.grossAmount, 0))}, wallet ${dollars(balance)}`);
    if (rows.at(-1).grossAmount !== DEPOSIT_CENTS || rows.some((l) => l.availableBalance < 0)) stop('The lines are not in the right order.', 'history_order_wrong');
  });
  return Object.values(results).every(Boolean);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  await runFromStdin('modern-treasury-sandbox-money-check.mjs', async (client) => {
    const passed = await runMoneyCheck({ client, legalEntityIds: [SANDBOX.legalEntityId, SANDBOX.secondLegalEntityId], connectionId: SANDBOX.connectionId });
    console.log(passed ? 'Finished. Every part passed.' : 'Finished. Not every part passed.');
    return passed;
  });
}
