#!/usr/bin/env node
/**
 * Proves the CheckAlt -> Modern Treasury -> payee path with test money, in the Modern Treasury Sandbox.
 *
 *   1. open a customer account     2. find it by its ChecksOps tag, and read the numbers CheckAlt would get
 *   3. simulate CheckAlt's deposit 4. make up a payee and pay it once      5. wait for the payment to finish
 *
 * Usage: <staging provider secret JSON> | node scripts/modern-treasury-sandbox-check.mjs --secret-stdin
 *   with CHECKSOPS_ENV=staging and AWS_MODERN_TREASURY_SANDBOX_ENABLED=true
 * Workflow: .github/workflows/staging-modern-treasury-practice-payment.yml
 *
 * If the account's numbers are not clear, it says what kinds it found (never the numbers), still tries the payment, and
 * ends as not passed. A wait that runs out says what was last seen.
 *
 * Each run opens one new test account, makes up one payee and sends one test payment. It never tries a payment twice.
 * It does not use Moov or the ChecksOps database. The Actions log is public: no key, name or bank number is printed.
 */
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { ModernTreasuryError, createModernTreasuryClient } from '../aws/functions/api/providers/modern-treasury/client.mjs';
import {
  availableCents, buildCustomerAccount, buildPayout, depositDetails, normalizePaymentStatus,
} from '../aws/functions/api/providers/modern-treasury/requests.mjs';
import { keysFrom } from './modern-treasury-sandbox-inspect.mjs';

/** Ids of what the Sandbox came with, from the read-only check of 2026-12-22 (run 51165291865). Not secrets. */
export const SANDBOX = Object.freeze({
  testAccountId: '01a29ebb-18d0-724f-855c-c1d19f30486d',
  legalEntityId: '01a29ebb-17c5-7b78-95ac-d1881d10f870',
  connectionId: '01a29ebb-1443-7342-b2bc-ade9d76eaae7',
  secondLegalEntityId: '01a29f62-0878-767f-92ef-b44a644dbae1',
});
/** The made-up bank in Modern Treasury's own quickstart guide. */
export const PRACTICE_BANK = Object.freeze({ routing_number: '121141822', account_number: '123456789' });

const DEPOSIT_CENTS = 10_000;
const PAYOUT_CENTS = 2_500;
const FAILED = new Set(['failed', 'canceled', 'returned']);
export const word = (value) => (typeof value === 'string' && /^[a-z0-9_.[\]-]{1,60}$/i.test(value) ? value : null);

/** What kinds of numbers an account has. Never a digit of them. */
export const numbersFound = (account) => JSON.stringify({
  routing: (account?.routing_details ?? []).map((d) => ({ type: word(d.routing_number_type), for: word(d.payment_type), has_number: Boolean(d.routing_number), removed: Boolean(d.discarded_at) })),
  account: (account?.account_details ?? []).map((d) => ({ type: word(d.account_number_type), has_full_number: Boolean(d.account_number), has_last_four: Boolean(d.account_number_safe), removed: Boolean(d.discarded_at) })),
});

const pause = (ms) => new Promise((done) => { setTimeout(done, ms); });

export const waiter = ({ tries = 60, waitMs = 10_000, sleep = pause } = {}) => (
  async (label, read, done, show = () => null) => {
    let last;
    for (let i = 0; i < tries; i += 1) {
      last = await read();
      if (done(last)) return last;
      await sleep(waitMs);
    }
    throw new ModernTreasuryError(`Timed out waiting: ${label}. Last seen: ${show(last)}`, { code: 'timed_out' });
  });

export async function runSandboxCheck({
  client, legalEntityId, connectionId = null, log = console.log, tries = 60, waitMs = 10_000, sleep = pause,
}) {
  const until = waiter({ tries, waitMs, sleep });
  const tenantId = randomUUID();

  const opened = await client.post('/api/internal_accounts', buildCustomerAccount({
    tenantId, legalEntityId, connectionId, name: 'ChecksOps sandbox check',
  }), randomUUID());
  const accountPath = `/api/internal_accounts/${opened.id}`;
  await until('the account to open', () => client.get(accountPath), (a) => a.status === 'active', (a) => word(a?.status));
  log('1. Test account open.');
  const tagged = await client.list('/api/internal_accounts', { 'metadata[checksops_tenant_id]': tenantId });
  if (tagged.length !== 1 || tagged[0].id !== opened.id) {
    throw new ModernTreasuryError('The account was not found by its tag.', { code: 'tag_lookup_failed' });
  }
  // The numbers may arrive a little after the account opens.
  let account = null;
  let numbersClear = false;
  for (let i = 0; i < Math.min(tries, 12) && !numbersClear; i += 1) {
    if (i) await sleep(waitMs);
    account = await client.get(accountPath);
    try { depositDetails(account); numbersClear = true; } catch (error) { if (!(error instanceof ModernTreasuryError)) throw error; }
  }
  log(numbersClear
    ? '2. Found by its tag. It has one routing number and one account number for CheckAlt.'
    : `2. Found by its tag, but its numbers for CheckAlt are not clear. Found: ${numbersFound(account)}`);

  await client.post('/api/simulations/incoming_payment_details/create_async', {
    type: 'ach', direction: 'credit', amount: DEPOSIT_CENTS, currency: 'USD', internal_account_id: opened.id,
  }, randomUUID(), { returnsObject: false });
  await until('the deposit to be spendable',
    () => client.get(`${accountPath}/balance_reports/latest`),
    (report) => (availableCents(report) ?? 0) >= DEPOSIT_CENTS,
    (report) => JSON.stringify((report?.balances ?? []).map((b) => ({ type: word(b.balance_type), cents: b.amount }))));
  log(`3. Test deposit of $${(DEPOSIT_CENTS / 100).toFixed(2)} is spendable.`);

  const payee = await client.post('/api/counterparties', {
    name: 'ChecksOps practice payee',
    accounts: [{
      account_type: 'checking', party_type: 'business',
      routing_details: [{ routing_number: PRACTICE_BANK.routing_number, routing_number_type: 'aba' }],
      account_details: [{ account_number: PRACTICE_BANK.account_number }],
    }],
  }, randomUUID());
  const payeeAccountId = payee.accounts?.[0]?.id;

  const transferId = randomUUID();
  const order = await client.post('/api/payment_orders', buildPayout({
    transferId, tenantId, fromAccountId: opened.id, toExternalAccountId: payeeAccountId,
    amountCents: PAYOUT_CENTS, recipientType: 'business',
  }), transferId);
  log('4. Test payment sent.');
  const finished = await until('the payment to finish',
    async () => normalizePaymentStatus((await client.get(`/api/payment_orders/${order.id}`)).status),
    (status) => status === 'completed' || FAILED.has(status), word);
  if (finished !== 'completed') throw new ModernTreasuryError(`The test payment ended as ${finished}.`, { code: 'payment_not_completed' });
  log('5. Test payment completed.');
  return { accountId: opened.id, paymentOrderId: order.id, numbersClear };
}

/** Reads the secret from stdin, makes a test-mode client and runs one check. Prints codes, never provider text. */
export async function runFromStdin(name, check) {
  if (process.argv.length !== 3 || process.argv[2] !== '--secret-stdin') {
    console.error(`Usage: <secret JSON> | node scripts/${name} --secret-stdin`);
    process.exitCode = 2;
    return;
  }
  let input = '';
  for await (const chunk of process.stdin) input += chunk;
  try {
    if (!await check(createModernTreasuryClient({ ...keysFrom(input), testAccountId: SANDBOX.testAccountId }))) process.exitCode = 1;
  } catch (error) {
    const ours = error instanceof ModernTreasuryError;
    console.log(`Stopped: ${ours ? error.message : 'unexpected error'} ${JSON.stringify({
      code: ours ? word(error.code) : null, field: ours ? word(error.parameter) : null, status: error?.status ?? null, unclear: error?.uncertain === true,
    })}`);
    process.exitCode = 1;
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  await runFromStdin('modern-treasury-sandbox-check.mjs', async (client) => {
    const made = await runSandboxCheck({ client, legalEntityId: SANDBOX.legalEntityId, connectionId: SANDBOX.connectionId });
    console.log(`Finished. Test account ${made.accountId}, test payment ${made.paymentOrderId}.`);
    if (!made.numbersClear) console.log('Not passed: the payment worked, but the numbers for CheckAlt need a look (step 2).');
    return made.numbersClear;
  });
}
