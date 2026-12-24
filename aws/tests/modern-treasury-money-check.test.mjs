/** The fourth Sandbox check (monthly fee and sweeps), run against the pretend Modern Treasury. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { createModernTreasuryClient } from '../functions/api/providers/modern-treasury/client.mjs';
import { BOUNCING_ACCOUNT, runMoneyCheck } from '../../scripts/modern-treasury-sandbox-money-check.mjs';
import { PRACTICE_BANK } from '../../scripts/modern-treasury-sandbox-check.mjs';
import { pretendModernTreasury } from './helpers/modern-treasury-fake.mjs';

const json = (status, body) => new Response(JSON.stringify(body), { status });

/** The pretend Sandbox: payments finish on the next look, pulls bring money in, and the special bank sends them back. */
async function check({ override = () => null, bounceReturnsMoney = true } = {}) {
  const mt = pretendModernTreasury();
  const entities = ['A', 'B'].map((n) => mt.add('legal_entities', { ...mt.base('legal_entity'), status: 'active', metadata: {}, business_name: n }).id);
  const testAccount = mt.wallet('sandbox', 0);
  let clock = Date.now();
  const at = () => { clock += 1000; return new Date(clock).toISOString(); };
  const move = (walletId, signed, { balance = true } = {}) => {
    if (balance) mt.balances.set(walletId, mt.balances.get(walletId) + signed);
    const time = at();
    mt.add('transactions', { ...mt.base('transaction'), created_at: time, updated_at: time, internal_account_id: walletId, type: 'ach', posted: true, amount: Math.abs(signed), direction: signed < 0 ? 'debit' : 'credit' });
  };
  const bounces = (order) => mt.store.external_accounts.find((b) => b.id === order.receiving_account_id)?.account_details[0].account_number_safe === BOUNCING_ACCOUNT.slice(-4);
  const fetchImpl = async (url, init = {}) => {
    const path = new URL(url).pathname;
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : null;
    const special = await override({ mt, path, init, body, move });
    if (special) return special;
    if (path === '/api/simulations/incoming_payment_details/create_async') { move(body.internal_account_id, body.amount); return json(202, {}); }
    if (init.method === 'POST' && /^\/api\/external_accounts\/[^/]+\/verify$/.test(path)) {
      for (const amount of [12, 34]) {
        mt.add('payment_orders', {
          ...mt.base('payment_order'), created_at: at(), type: 'ach', direction: 'credit', amount, external_id: null, metadata: {},
          originating_account_id: body.originating_account_id, receiving_account_id: path.split('/')[3], status: 'approved',
        });
        move(body.originating_account_id, -amount);
      }
    }
    if (init.method === 'POST' && /complete_verification$/.test(path)) {
      // They take the two small deposits back.
      move(mt.store.payment_orders.find((o) => o.amount === 12).originating_account_id, 46);
    }
    if (init.method === 'POST' && path === '/api/payment_orders') {
      const count = mt.store.payment_orders.length;
      const answer = await mt.fetchImpl(url, init);
      if (mt.store.payment_orders.length === count) return answer;
      const order = mt.store.payment_orders.at(-1);
      order.created_at = at();
      if (order.direction === 'debit') move(order.originating_account_id, order.amount);
      else move(order.originating_account_id, -order.amount, { balance: false });
      return json(201, order);
    }
    if (init.method === 'GET') {
      for (const o of mt.store.payment_orders.filter((p) => p.status === 'completed' && bounces(p))) {
        Object.assign(o, { status: 'returned', current_return: { code: 'R01', reason: 'Insufficient funds' } });
        if (bounceReturnsMoney) move(o.originating_account_id, -o.amount);
      }
    }
    const answer = await mt.fetchImpl(url, init);
    if (init.method === 'GET') for (const o of mt.store.payment_orders) if (o.status === 'approved') o.status = 'completed';
    return answer;
  };
  const client = createModernTreasuryClient({
    organizationId: 'org', apiKey: 'very-secret-key', testAccountId: testAccount.id, fetchImpl,
    env: { AWS_MODERN_TREASURY_SANDBOX_ENABLED: 'true', CHECKSOPS_ENV: 'staging' },
  });
  const lines = [];
  const passed = await runMoneyCheck({ client, legalEntityIds: entities, log: (l) => lines.push(l), tries: 6, sleep: async () => {} });
  return { passed, lines, text: lines.join('\n'), mt };
}
const outcomes = (lines) => lines.map((l) => l.split(' ')[0]);

test('every part passes, each payment is made once, and nothing private is printed', async () => {
  const { passed, lines, text, mt } = await check();
  assert.equal(passed, true, text);
  assert.deepEqual(outcomes(lines), Array(9).fill('OK'));
  // The fee, the push, the pull and the pull that bounced.
  assert.deepEqual(mt.payments().map((p) => [p.body.direction, p.body.amount]), [['debit', 1500], ['credit', 4000], ['debit', 1500], ['debit', 1500]]);
  for (const secret of ['very-secret-key', PRACTICE_BANK.account_number, PRACTICE_BANK.routing_number, BOUNCING_ACCOUNT, 'practice sweeps']) assert.ok(!text.includes(secret), secret);
});

test('a refused fee is reported, and the sweeps still run', async () => {
  const { passed, lines, text } = await check({
    override: ({ path, init, body }) => (init.method === 'POST' && path === '/api/payment_orders' && body.metadata.checksops_kind === 'monthly_subscription'
      ? json(422, { errors: { code: 'parameter_invalid', parameter: 'direction', message: 'private words' } }) : null),
  });
  assert.equal(passed, false);
  assert.deepEqual(outcomes(lines), ['OK', 'OK', 'FAILED', 'SKIPPED', 'OK', 'OK', 'OK', 'OK', 'OK'], text);
  assert.doesNotMatch(text, /private words/);
});

test('money left behind by a pull that came back is caught', async () => {
  const { lines, text } = await check({ bounceReturnsMoney: false });
  assert.equal(outcomes(lines)[6], 'FAILED');
  assert.match(text, /holds \$90\.00, not \$75\.00, after the pull came back/);
});

test('a history that does not add up is caught', async () => {
  const { lines } = await check({
    override: ({ mt, path }) => {
      if (path === '/api/transactions') mt.store.transactions = mt.store.transactions.filter((t) => t.amount !== 4000);
      return null;
    },
  });
  assert.equal(outcomes(lines)[8], 'FAILED');
});

test('the button offers the four checks, and no job runs a sweep', () => {
  const root = new URL('../../', import.meta.url);
  const yml = fs.readFileSync(new URL('.github/workflows/staging-modern-treasury-practice-payment.yml', root), 'utf8');
  assert.match(yml, /options: \[payment, plug, signup, money\]/);
  assert.match(yml, /money\) SCRIPT=scripts\/modern-treasury-sandbox-money-check\.mjs ;;/);
  assert.doesNotMatch(yml, /schedule:/);
});
