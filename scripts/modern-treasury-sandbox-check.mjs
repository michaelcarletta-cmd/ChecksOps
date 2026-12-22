#!/usr/bin/env node
/**
 * Proves the CheckAlt -> Modern Treasury -> payee path with test money.
 *
 *   1. open a customer account     2. read the routing and account number CheckAlt would get
 *   3. simulate CheckAlt's deposit 4. pay a test payee      5. wait for the payment to finish
 *
 * Needs, in the environment (never on the command line):
 *   CHECKSOPS_ENV=staging  AWS_MODERN_TREASURY_SANDBOX_ENABLED=true
 *   MODERN_TREASURY_SANDBOX_ORGANIZATION_ID   MODERN_TREASURY_SANDBOX_API_KEY
 *   MODERN_TREASURY_SANDBOX_ACCOUNT_ID          any test internal account; proves the keys are test keys
 *   MODERN_TREASURY_SANDBOX_LEGAL_ENTITY_ID     an active test business
 *   MODERN_TREASURY_SANDBOX_PAYEE_ACCOUNT_ID    a test counterparty's external account
 *   MODERN_TREASURY_SANDBOX_CONNECTION_ID       optional
 * It opens one new test account each run. It does not use the ChecksOps database.
 */
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { ModernTreasuryError, createModernTreasuryClient } from '../aws/functions/api/providers/modern-treasury/client.mjs';
import {
  availableCents, buildCustomerAccount, buildPayout, depositDetails, normalizePaymentStatus,
} from '../aws/functions/api/providers/modern-treasury/requests.mjs';

const DEPOSIT_CENTS = 10_000;
const PAYOUT_CENTS = 2_500;
const FAILED = new Set(['failed', 'canceled', 'returned']);

export async function runSandboxCheck({
  client, legalEntityId, payeeAccountId, connectionId = null, log = console.log,
  tries = 60, waitMs = 10_000, sleep = (ms) => new Promise((done) => { setTimeout(done, ms); }),
}) {
  const until = async (label, read, done) => {
    for (let i = 0; i < tries; i += 1) {
      const value = await read();
      if (done(value)) return value;
      await sleep(waitMs);
    }
    throw new ModernTreasuryError(`Timed out waiting: ${label}.`, { code: 'timed_out' });
  };
  const tenantId = randomUUID();

  const opened = await client.post('/api/internal_accounts', buildCustomerAccount({
    tenantId, legalEntityId, connectionId, name: 'ChecksOps sandbox check',
  }), randomUUID());
  const accountPath = `/api/internal_accounts/${opened.id}`;
  const account = await until('the account to open', () => client.get(accountPath), (a) => a.status === 'active');
  const details = depositDetails(account);
  log(`1-2. Account open. Routing ${details.routingNumber}, account ending ${details.accountNumber.slice(-4)}.`);

  await client.post('/api/simulations/incoming_payment_details/create_async', {
    type: 'ach', direction: 'credit', amount: DEPOSIT_CENTS, currency: 'USD', internal_account_id: opened.id,
  }, randomUUID(), { returnsObject: false });
  await until('the deposit to be spendable',
    async () => availableCents(await client.get(`${accountPath}/balance_reports/latest`)),
    (cents) => cents !== null && cents >= DEPOSIT_CENTS);
  log(`3. Test deposit of $${(DEPOSIT_CENTS / 100).toFixed(2)} is spendable.`);

  const transferId = randomUUID();
  const order = await client.post('/api/payment_orders', buildPayout({
    transferId, tenantId, fromAccountId: opened.id, toExternalAccountId: payeeAccountId,
    amountCents: PAYOUT_CENTS, recipientType: 'business',
  }), transferId);
  log('4. Test payment sent.');
  const finished = await until('the payment to finish',
    async () => normalizePaymentStatus((await client.get(`/api/payment_orders/${order.id}`)).status),
    (status) => status === 'completed' || FAILED.has(status));
  if (finished !== 'completed') throw new ModernTreasuryError(`The test payment ended as ${finished}.`, { code: 'payment_not_completed' });
  log('5. Test payment completed.');
  return { accountId: opened.id, paymentOrderId: order.id };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const e = process.env;
  try {
    await runSandboxCheck({
      client: createModernTreasuryClient({
        organizationId: e.MODERN_TREASURY_SANDBOX_ORGANIZATION_ID,
        apiKey: e.MODERN_TREASURY_SANDBOX_API_KEY,
        testAccountId: e.MODERN_TREASURY_SANDBOX_ACCOUNT_ID,
      }),
      legalEntityId: e.MODERN_TREASURY_SANDBOX_LEGAL_ENTITY_ID,
      payeeAccountId: e.MODERN_TREASURY_SANDBOX_PAYEE_ACCOUNT_ID,
      connectionId: e.MODERN_TREASURY_SANDBOX_CONNECTION_ID || null,
    });
  } catch (error) {
    console.error(`Stopped: ${error.message}${error.code ? ` [${error.code}]` : ''}`);
    process.exitCode = 1;
  }
}
