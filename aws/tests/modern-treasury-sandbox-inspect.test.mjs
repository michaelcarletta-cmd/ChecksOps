import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { inspectSandbox, keysFrom } from '../../scripts/modern-treasury-sandbox-inspect.mjs';

const KEYS = { organizationId: 'org-1', apiKey: 'very-secret-key' };
const reply = (status, body) => new Response(JSON.stringify(body), { status });
const run = async (lists, { ping = 200, keys = KEYS } = {}) => {
  const calls = [];
  const report = await inspectSandbox({
    ...keys,
    fetchImpl: async (url, init) => {
      const { pathname, host } = new URL(url);
      calls.push({ host, method: init.method });
      if (pathname === '/api/ping') return reply(ping, {});
      const value = lists[pathname.split('/').pop()] ?? [];
      return Array.isArray(value) ? reply(200, value) : reply(value.status, {});
    },
  });
  return { report, calls };
};
const account = {
  id: 'ia-1', live_mode: false, status: 'active', currency: 'USD', debitable: null, name: 'Jane Private', party_name: 'Private LLC',
  connection: { id: 'c-1' }, account_details: [{ account_number: '123456789' }],
};

test('keeps only the two Modern Treasury settings from the shared secret', () => {
  assert.deepEqual(keysFrom(JSON.stringify({
    MOOV_SANDBOX_SECRET_KEY: 'x', MODERN_TREASURY_SANDBOX_ORGANIZATION_ID: ' o ', MODERN_TREASURY_SANDBOX_API_KEY: 'k\n',
  })), { organizationId: 'o', apiKey: 'k' });
  assert.deepEqual(keysFrom('not json'), { organizationId: '', apiKey: '' });
});

test('says which setting is missing without calling anyone', async () => {
  const { report, calls } = await run({}, { keys: { organizationId: 'o', apiKey: '' } });
  assert.deepEqual([report.result, report.missing], ['missing_setting', ['MODERN_TREASURY_SANDBOX_API_KEY']]);
  assert.equal(calls.length, 0);
});

test('reads only, and prints no key, name or bank number', async () => {
  const { report, calls } = await run({ internal_accounts: [account] });
  assert.equal(report.result, 'test_keys_confirmed');
  assert.deepEqual(report.found.internal_accounts.items,
    [{ id: 'ia-1', status: 'active', currency: 'USD', debitable: false, connection_id: 'c-1' }]);
  assert.ok(calls.every((c) => c.method === 'GET' && c.host === 'app.moderntreasury.com'));
  assert.doesNotMatch(JSON.stringify(report), /very-secret-key|Private|123456789/);
});

test('live keys stop the check and nothing found is printed', async () => {
  const { report } = await run({ internal_accounts: [{ ...account, live_mode: true }] });
  assert.deepEqual([report.ok, report.result], [false, 'live_keys']);
  assert.doesNotMatch(JSON.stringify(report), /ia-1/);
  assert.equal((await run({ internal_accounts: [{ id: 'x' }] })).report.result, 'mode_not_reported');
});

test('refused keys, an empty sandbox and an unreadable list are each reported as they are', async () => {
  assert.equal((await run({}, { ping: 401 })).report.result, 'keys_refused');
  assert.equal((await run({}, { ping: 500 })).report.result, 'no_answer');
  assert.equal((await run({})).report.result, 'keys_work_mode_unproven');
  const partial = (await run({ internal_accounts: [account], legal_entities: { status: 403 } })).report;
  assert.deepEqual(partial.found.legal_entities, { status: 403, readable: false });
});

test('the workflow runs by hand, from main, on staging, with one secret', () => {
  const yml = fs.readFileSync(new URL('../../.github/workflows/inspect-staging-modern-treasury.yml', import.meta.url), 'utf8');
  assert.match(yml, /^on:\n {2}workflow_dispatch:/m);
  assert.doesNotMatch(yml, /^ {2}(push|pull_request|schedule):/m);
  assert.match(yml, /environment: staging/);
  assert.match(yml, /refs\/heads\/main/);
  assert.deepEqual([...new Set(yml.match(/secret:checksops\/[^"',\s]+/g))], ['secret:checksops/staging/providers-W1DqaY']);
});
