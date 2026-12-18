/**
 * A wallet Moov reports below zero (owner report 2026-12-18: "could not refresh balances" and a
 * Standard send that failed). payment_wallets keeps available_cents >= 0
 * (payment_wallets_available_nonneg), so the refresh saved the raw negative value, the database
 * refused it, and the balance refresh and every send (which refreshes first) failed. A negative
 * balance is now saved as 0 (nothing to spend), so a Standard send takes the whole amount from the
 * linked bank, and Moov's own value is returned to the caller as provider_available_cents.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { resetMoovTokenCache, withMoovContext } from '../functions/api/providers/parity/moov-client.mjs';
import { syncWalletReadOnly } from '../functions/api/providers/parity/moov-wallet.mjs';
import { planSendLegs } from '../functions/api/providers/production/moov-send.mjs';

const TENANT = '11111111-1111-4111-8111-111111111111';
const ACCOUNT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const WALLET = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const METHOD = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

const moov = (fetchImpl) => ({
  environment: 'sandbox',
  sandboxPublicKey: 'pk_sandbox',
  sandboxSecretKey: 'sk_sandbox',
  sandboxPlatformAccountId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
  sandboxOrigin: 'https://checksops.com',
  apiVersion: 'v2024.01.00',
  productionPublicKey: null,
  productionSecretKey: null,
  productionPlatformAccountId: null,
  fetchImpl,
});

const provider = (availableValue) => async (url) => {
  const text = String(url);
  const reply = (body) => ({ ok: true, status: 200, text: async () => JSON.stringify(body) });
  if (text.includes('/oauth2/token')) return reply({ access_token: 'token', expires_in: 300 });
  if (text.endsWith(`/accounts/${ACCOUNT}/wallets`)) {
    return reply([{ walletID: WALLET, availableBalance: { value: availableValue, currency: 'USD' }, pendingBalance: { value: 0 } }]);
  }
  if (text.endsWith(`/accounts/${ACCOUNT}/payment-methods`)) {
    return reply([{ paymentMethodID: METHOD, paymentMethodType: 'moov-wallet', wallet: { walletID: WALLET } }]);
  }
  return reply([]);
};

/** A stand-in for Postgres that enforces payment_wallets_available_nonneg on the save. */
const walletClient = () => {
  const saved = [];
  return {
    saved,
    async query(sql, params = []) {
      if (/SELECT \* FROM public\.payment_wallets/.test(sql)) {
        return { rows: params[2] === 'operating' ? [{ id: 'w1', provider_wallet_id: WALLET }] : [] };
      }
      if (/INSERT INTO public\.payment_wallets/.test(sql)) {
        const available = params[7];
        if (available < 0) {
          const error = new Error('new row for relation "payment_wallets" violates check constraint "payment_wallets_available_nonneg"');
          error.code = '23514';
          throw error;
        }
        saved.push(available);
        return { rows: [{ id: 'w1', provider_wallet_id: WALLET, provider_payment_method_id: params[6], available_cents: available }] };
      }
      return { rows: [] };
    },
  };
};

const sync = async (availableValue) => {
  resetMoovTokenCache();
  const fetchImpl = provider(availableValue);
  const client = walletClient();
  const row = await withMoovContext(moov(fetchImpl), () => syncWalletReadOnly(client, {
    tenantId: TENANT, accountId: ACCOUNT, environment: 'sandbox', walletType: 'operating', fetchImpl,
  }));
  return { row, client };
};

test('a negative Moov balance is saved as 0 and its raw value returned, not refused by the database', async () => {
  const warnings = [];
  const warn = console.warn;
  console.warn = (line) => warnings.push(line);
  try {
    const { row, client } = await sync(-2500);
    assert.deepEqual(client.saved, [0]);
    assert.equal(row.available_cents, 0);
    assert.equal(row.provider_available_cents, -2500);
    assert.equal(row.provider_payment_method_id, METHOD);
    assert.equal(warnings.length, 1);
    assert.deepEqual(JSON.parse(warnings[0]), {
      service: 'checksops-api', event: 'moov_wallet_negative', wallet_id: 'w1', provider_available_cents: -2500,
    });
  } finally {
    console.warn = warn;
  }
});

test('a zero or positive Moov balance is saved as reported, with no extra field and no warning', async () => {
  const warnings = [];
  const warn = console.warn;
  console.warn = (line) => warnings.push(line);
  try {
    for (const cents of [0, 12345]) {
      const { row, client } = await sync(cents);
      assert.deepEqual(client.saved, [cents]);
      assert.equal(row.available_cents, cents);
      assert.equal('provider_available_cents' in row, false);
    }
    assert.equal(warnings.length, 0);
  } finally {
    console.warn = warn;
  }
});

test('with the saved 0, a Standard send plans every cent from the linked bank', () => {
  const plan = planSendLegs([{ id: 'r1', amount_cents: 50000 }, { id: 'r2', amount_cents: 2500 }], 0);
  assert.deepEqual(plan.map((p) => [p.wallet_cents, p.bank_cents]), [[0, 50000], [0, 2500]]);
});
