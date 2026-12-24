/** The third Sandbox check (sign-up, payees, invoices), run against the pretend Modern Treasury. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { createModernTreasuryClient } from '../functions/api/providers/modern-treasury/client.mjs';
import { MADE_UP_IP, madeUpEin, madeUpSsn, runSignupCheck } from '../../scripts/modern-treasury-sandbox-signup-check.mjs';
import { pretendModernTreasury } from './helpers/modern-treasury-fake.mjs';

const json = (status, body) => new Response(JSON.stringify(body), { status });
const NEXT = { pending: ['active', 'denied'], active: ['suspended'], suspended: ['active'] };

/** The pretend Sandbox: it approves by itself, except a birth date of 1900-01-01, and lets a status be set by hand. */
async function check({ override = () => null } = {}) {
  const mt = pretendModernTreasury();
  const approved = mt.add('legal_entities', { ...mt.base('legal_entity'), status: 'active', metadata: {}, business_name: 'Approved' });
  const testAccount = mt.wallet('sandbox', 0);
  const files = [];
  const fetchImpl = async (url, init = {}) => {
    const path = new URL(url).pathname;
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : null;
    const special = await override({ mt, path, init, body });
    if (special) return special;
    const simulated = /^\/api\/simulations\/legal_entities\/([^/]+)\/update_status$/.exec(path);
    if (simulated) {
      const entity = mt.store.legal_entities.find((e) => e.id === simulated[1]);
      if (!NEXT[entity.status]?.includes(body.status)) return json(422, { errors: { code: 'parameter_invalid', parameter: 'status' } });
      entity.status = body.status;
      return json(202, entity);
    }
    if (init.body instanceof FormData) files.push(await init.body.get('file').text());
    if (init.method === 'POST' && path === '/api/invoices') {
      const old = mt.store.invoices.find((i) => i.sentKey === init.headers['Idempotency-Key']);
      if (old) return json(200, old);
      const made = await mt.fetchImpl(url, init);
      mt.store.invoices.at(-1).sentKey = init.headers['Idempotency-Key'];
      return made;
    }
    const answer = await mt.fetchImpl(url, init);
    if (init.method === 'GET') for (const e of mt.store.legal_entities) if (e.status === 'pending' && e.date_of_birth !== '1900-01-01') e.status = 'active';
    return answer;
  };
  const client = createModernTreasuryClient({
    organizationId: 'org', apiKey: 'very-secret-key', testAccountId: testAccount.id, fetchImpl,
    env: { AWS_MODERN_TREASURY_SANDBOX_ENABLED: 'true', CHECKSOPS_ENV: 'staging' },
  });
  const lines = [];
  const passed = await runSignupCheck({ client, legalEntityId: approved.id, log: (l) => lines.push(l), tries: 3, sleep: async () => {} });
  return { passed, lines, text: lines.join('\n'), mt, files };
}
const outcomes = (lines) => lines.map((l) => l.split(' ')[0]);

test('every part passes, no money moves, and nothing private is printed', async () => {
  const { passed, lines, text, mt, files } = await check();
  assert.equal(passed, true, text);
  assert.equal(outcomes(lines).filter((o) => o === 'OK').length, 13);
  assert.equal(mt.payments().length, 0);
  const numbers = mt.store.identifications.map((i) => i.id_number);
  assert.ok(numbers.length >= 5);
  for (const secret of ['very-secret-key', MADE_UP_IP, ...numbers, '@example.com', 'https://', 'Practice Street']) assert.ok(!text.includes(secret), secret);
  // Their guide: at least 10 KB. The offsets in the made-up PDF point at its objects.
  assert.ok(files.length === 1 && files[0].length >= 10_240);
  for (const [, at, n] of [...files[0].matchAll(/(\d{10}) 00000 n/g)].map((m, i) => [m, Number(m[1]), i + 1])) assert.ok(files[0].slice(at).startsWith(`${n} 0 obj`));
});

test('an address added beside the old one is caught, and the rest still runs', async () => {
  const { passed, lines, text } = await check({
    override: ({ mt, path, init, body }) => {
      if (init.method === 'PATCH' && body?.addresses) {
        const row = mt.store.legal_entities.find((e) => path.endsWith(e.id));
        if (row.addresses) body.addresses.unshift(...row.addresses);
        init.body = JSON.stringify(body);
      }
      return null;
    },
  });
  assert.equal(passed, false);
  assert.match(text, /FAILED {3}2\..*2 addresses and 1 tax numbers/);
  assert.equal(outcomes(lines).filter((o) => o === 'OK').length, 12, text);
});

test('a refusal names the field but not the words, and what needs that part is skipped', async () => {
  const { lines, text } = await check({
    override: ({ path, init }) => (init.method === 'POST' && path === '/api/legal_entity_associations'
      ? json(422, { errors: { code: 'parameter_invalid', parameter: 'child_legal_entity.identifications', message: 'private words' } }) : null),
  });
  assert.match(text, /FAILED {3}3\..*answered 422 field=child_legal_entity\.identifications/);
  assert.doesNotMatch(text, /private words/);
  assert.deepEqual(outcomes(lines), ['OK', 'OK', 'FAILED', 'SKIPPED', 'SKIPPED', 'SKIPPED', 'OK', 'OK', 'OK', 'OK', 'OK', 'OK', 'OK']);
});

test('a company that is never approved fails', async () => {
  const { lines } = await check({
    override: ({ mt, init }) => {
      if (init.method === 'GET') for (const e of mt.store.legal_entities) if (e.status === 'active' && e.business_name !== 'Approved') e.status = 'pending';
      return null;
    },
  });
  assert.deepEqual(outcomes(lines).slice(3, 6), ['FAILED', 'SKIPPED', 'SKIPPED']);
});

test('every made-up number is nine digits, and one nobody can have', () => {
  for (let i = 0; i < 200; i += 1) {
    assert.match(madeUpSsn(), /^9\d{8}$/);
    assert.match(madeUpEin(), /^89\d{7}$/);
  }
});

test('if the same number is allowed twice, the check says so', async () => {
  const { lines, text } = await check({
    override: ({ mt, path, init, body }) => {
      // Forgets who already has a number, just before a draft is sent for review.
      if (init.method === 'PATCH' && path.startsWith('/api/legal_entities/') && body?.status) {
        for (const i of mt.store.identifications) if (!path.endsWith(i.legal_entity_id)) i.id_number = 'forgotten';
      }
      return null;
    },
  });
  assert.equal(outcomes(lines)[7], 'FAILED', text);
  assert.match(text, /The same number on two payees was allowed/);
});
