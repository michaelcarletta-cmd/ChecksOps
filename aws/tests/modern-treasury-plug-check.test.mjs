/** The second Sandbox check, run against the pretend Modern Treasury. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { createModernTreasuryClient } from '../functions/api/providers/modern-treasury/client.mjs';
import { runPlugCheck } from '../../scripts/modern-treasury-sandbox-plug-check.mjs';
import { PRACTICE_BANK } from '../../scripts/modern-treasury-sandbox-check.mjs';
import { pretendModernTreasury } from './helpers/modern-treasury-fake.mjs';

const json = (status, body) => new Response(JSON.stringify(body), { status });

/** The pretend Sandbox, with its simulated deposits and the two small deposits that check a bank. */
async function check({ override = () => null } = {}) {
  const mt = pretendModernTreasury();
  const entities = ['A', 'B'].map((n) => mt.add('legal_entities', { ...mt.base('legal_entity'), status: 'active', metadata: {}, business_name: n }).id);
  const testAccount = mt.wallet('sandbox', 0);
  const fetchImpl = async (url, init = {}) => {
    const path = new URL(url).pathname;
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : null;
    const special = await override({ mt, path, init, body });
    if (special) return special;
    if (path === '/api/simulations/incoming_payment_details/create_async') {
      mt.balances.set(body.internal_account_id, mt.balances.get(body.internal_account_id) + body.amount);
      return json(202, {});
    }
    if (init.method === 'POST' && /^\/api\/external_accounts\/[^/]+\/verify$/.test(path)) {
      for (const amount of [12, 34]) {
        mt.add('payment_orders', {
          ...mt.base('payment_order'), type: 'ach', direction: 'credit', amount, external_id: null,
          originating_account_id: body.originating_account_id, receiving_account_id: path.split('/')[3], status: 'approved',
        });
      }
    }
    if (init.method === 'GET') for (const o of mt.store.payment_orders) o.status = 'completed';
    return mt.fetchImpl(url, init);
  };
  const client = createModernTreasuryClient({
    organizationId: 'org', apiKey: 'very-secret-key', testAccountId: testAccount.id, fetchImpl,
    env: { AWS_MODERN_TREASURY_SANDBOX_ENABLED: 'true', CHECKSOPS_ENV: 'staging' },
  });
  const lines = [];
  const passed = await runPlugCheck({ client, legalEntityIds: entities, log: (l) => lines.push(l), tries: 2, sleep: async () => {} });
  return { passed, lines, text: lines.join('\n'), mt };
}

test('every part passes, and nothing private is printed', async () => {
  const { passed, lines, text, mt } = await check();
  assert.equal(passed, true, text);
  assert.equal(lines.filter((l) => l.startsWith('OK')).length, 7);
  assert.match(text, /asked again with the same key: 1 payment/);
  assert.match(text, /asked again with a new key and the same ChecksOps id: 2 payment/);
  for (const secret of ['very-secret-key', PRACTICE_BANK.account_number, PRACTICE_BANK.routing_number, '6789']) assert.ok(!text.includes(secret));
  assert.ok(mt.calls.every((c) => c.host === 'app.moderntreasury.com'));
});

test('a bank that fails its check is reported, what needs it is skipped, and the rest still runs', async () => {
  const { passed, lines, text } = await check({
    override: ({ path, init }) => (init.method === 'POST' && path.endsWith('/verify') ? json(422, { errors: { code: 'parameter_invalid', message: 'private words' } }) : null),
  });
  assert.equal(passed, false);
  assert.deepEqual(lines.map((l) => l.split(' ')[0]), ['OK', 'OK', 'OK', 'FAILED', 'SKIPPED', 'SKIPPED', 'OK'], text);
  assert.doesNotMatch(text, /private words/);
});

test('a second payment for the same row is caught', async () => {
  const { passed, text } = await check({
    // This one forgets keys and hides what was already paid from the adapter's first look.
    override: ({ mt, path, init, body }) => {
      if (init.method !== 'POST' || path !== '/api/payment_orders' || body.type !== 'ach') return null;
      const row = () => mt.add('payment_orders', { ...mt.base('payment_order'), ...body, status: 'approved' });
      row();
      return json(201, row());
    },
  });
  assert.equal(passed, false);
  assert.match(text, /FAILED {3}6\./);
});

test('the button offers this check, and refuses an unknown one', () => {
  const yml = fs.readFileSync(new URL('../../.github/workflows/staging-modern-treasury-practice-payment.yml', import.meta.url), 'utf8');
  assert.match(yml, /options: \[payment, plug,/);
  assert.match(yml, /\*\) echo "Unknown check"; exit 2 ;;/);
});
