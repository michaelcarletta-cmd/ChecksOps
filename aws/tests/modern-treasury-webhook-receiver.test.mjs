/** The Modern Treasury update listener: off by default, not connected, and nothing is stored for a bad message. */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { hmacHex } from '../functions/api/providers/hmac.mjs';
import { READ_BACK_MS, handleModernTreasuryWebhook, modernTreasuryWebhookEnabled } from '../functions/api/providers/modern-treasury/webhook-receiver.mjs';

const KEY = 'webhook-key';
const ON = { AWS_MODERN_TREASURY_WEBHOOK_ENABLED: 'true', AWS_MODERN_TREASURY_SANDBOX_ENABLED: 'true', CHECKSOPS_ENV: 'staging' };
const never = () => { throw new Error('must not be reached'); };
const message = (data, key = KEY) => {
  const body = JSON.stringify({ event: 'completed', data: { live_mode: false, object: 'payment_order', id: randomUUID(), ...data } });
  return { body, headers: { 'x-signature': hmacHex(key, body) } };
};
const receive = (event, over = {}) => handleModernTreasuryWebhook(event, {
  client: { get: never, list: never }, webhookKey: KEY, loadCredentials: never, openDatabase: never, env: ON, ...over,
});

test('it is off unless both switches are on, and never on in production', async () => {
  assert.equal(modernTreasuryWebhookEnabled(ON), true);
  for (const env of [{}, { ...ON, AWS_MODERN_TREASURY_WEBHOOK_ENABLED: undefined }, { ...ON, AWS_MODERN_TREASURY_SANDBOX_ENABLED: 'false' }, { ...ON, CHECKSOPS_ENV: 'production' }]) {
    assert.equal(modernTreasuryWebhookEnabled(env), false);
    assert.equal((await receive(message(), { env })).statusCode, 404);
  }
});

test('nothing in the app names it', () => {
  const api = path.join(path.dirname(fileURLToPath(import.meta.url)), '../functions/api');
  const files = fs.readdirSync(api, { recursive: true }).map(String)
    .filter((f) => f.endsWith('.mjs') && !f.includes('node_modules') && !f.startsWith(path.join('providers', 'modern-treasury')));
  assert.ok(files.length > 100);
  assert.deepEqual(files.filter((f) => /modern-treasury|MODERN_TREASURY_WEBHOOK/.test(fs.readFileSync(path.join(api, f), 'utf8'))), []);
});

test('a bad message is refused before the database or Modern Treasury is reached', async () => {
  const bad = async (event, over) => { const r = await receive(event, over); return [r.statusCode, r.error]; };
  assert.deepEqual(await bad(message({}, 'other key')), [401, 'invalid_signature']);
  assert.deepEqual(await bad({ body: '{}', headers: {} }), [401, 'missing_signature_headers']);
  assert.deepEqual(await bad({ ...message(), body: '{"changed":true}' }), [401, 'invalid_signature']);
  assert.deepEqual(await bad(message({ live_mode: true })), [400, 'not_test_mode']);
  // Our own missing key: they should send it again later.
  assert.deepEqual(await bad(message(), { webhookKey: '' }), [503, 'missing_webhook_secret']);
});

test('a message ChecksOps has no use for is accepted, so it cannot stop the others', async () => {
  for (const data of [{ object: 'internal_account' }, { object: 'balance_report' }, { object: 'return', returnable_type: 'incoming_payment_detail', returnable_id: randomUUID() }]) {
    const result = await receive(message(data));
    assert.deepEqual([result.statusCode, result.skipped], [200, 'not_used']);
  }
});

test('a database that is down asks for the message again and says nothing about itself', async () => {
  const result = await receive(message(), {
    loadCredentials: async () => ({ host: 'secret-host', username: 'checksops', password: 'secret-word', database: 'checksops' }),
    openDatabase: () => ({ connect: async () => { throw new Error('secret-host refused secret-word'); }, query: async () => ({ rows: [] }), end: async () => {} }),
  });
  assert.deepEqual([result.statusCode, result.error], [503, 'not_saved']);
  assert.doesNotMatch(JSON.stringify(result), /secret/);
  assert.ok(READ_BACK_MS < 5_000);
});
