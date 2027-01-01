/** The provider name tags (providers/payment-provider.mjs): Moov unless Modern Treasury is plugged in, and never mixed. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createMoovAdapter } from '../functions/api/providers/modern-treasury/moov-adapter.mjs';
import { loadConnectedMethod, loadMoovAccount } from '../functions/api/providers/parity/db.mjs';
import { moovFetch, resetMoovTokenCache, withMoovContext } from '../functions/api/providers/parity/moov-client.mjs';
import { paymentProvider, sameProvider, withPaymentProvider } from '../functions/api/providers/payment-provider.mjs';
import { tenantBanksSql } from '../functions/api/providers/production/moov-wallet-withdraw.mjs';

const API = path.join(path.dirname(fileURLToPath(import.meta.url)), '../functions/api');
const TENANT = '2eff5f1a-929d-4ce3-9a8b-cd96b98df42a';
const KEYS = { environment: 'sandbox', sandboxPublicKey: 'a', sandboxSecretKey: 'b' };
const pretend = (provider) => {
  const calls = [];
  const send = async (url) => {
    calls.push(String(url));
    return new Response(JSON.stringify(String(url).endsWith('/oauth2/token') ? { access_token: 't', expires_in: 3600 } : { ok: true }), { status: 200 });
  };
  if (provider) send.paymentProvider = provider;
  return { send, calls };
};
const plugged = (send, run) => withMoovContext({ ...KEYS, fetchImpl: send }, run);
const files = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
  const full = path.join(dir, e.name);
  if (e.isDirectory()) return e.name === 'node_modules' ? [] : files(full);
  return e.name.endsWith('.mjs') ? [full] : [];
});

test('the tag is Moov unless Modern Treasury is plugged in, and it goes back afterwards', async () => {
  const mt = pretend('modern_treasury').send;
  assert.equal(paymentProvider(), 'moov');
  assert.equal(plugged(pretend().send, paymentProvider), 'moov');
  assert.equal(withMoovContext(KEYS, paymentProvider), 'moov');
  // Two requests at the same time keep their own tag.
  const slow = (send) => plugged(send, async () => { await new Promise((r) => { setTimeout(r, 5); }); return paymentProvider(); });
  assert.deepEqual(await Promise.all([slow(mt), slow(pretend().send)]), ['modern_treasury', 'moov']);
  assert.equal(paymentProvider(), 'moov');
  assert.throws(() => withPaymentProvider("x' OR true --", () => {}), /unknown_payment_provider/);
});

test('a request never goes to the provider its records do not belong to', async () => {
  resetMoovTokenCache();
  const moov = pretend();
  const mt = pretend('modern_treasury');
  const get = (send) => moovFetch('/ping', { scopes: ['/ping'], ...(send ? { fetchImpl: send } : {}) });
  assert.deepEqual(await plugged(moov.send, () => get()), { ok: true });
  assert.equal(moov.calls.length, 2);
  // Moov's sign-in is remembered now. That must not let a request about the other provider's records through.
  await assert.rejects(withPaymentProvider('modern_treasury', () => plugged(moov.send, () => get())), /wrong_payment_provider/);
  await assert.rejects(plugged(moov.send, () => get(mt.send)), /wrong_payment_provider/);
  await assert.rejects(plugged(mt.send, () => get(moov.send)), /wrong_payment_provider/);
  assert.deepEqual([moov.calls.length, mt.calls.length], [2, 0]);
  // A time limit or counter around the plug keeps its name.
  const wrap = (send) => sameProvider(send, (...args) => send(...args));
  await assert.rejects(plugged(moov.send, () => get(wrap(mt.send))), /wrong_payment_provider/);
  assert.deepEqual(await plugged(mt.send, () => get(wrap(mt.send))), { ok: true });
  assert.equal(wrap(moov.send).paymentProvider, undefined);
  resetMoovTokenCache();
});

test('Modern Treasury refuses work tagged as Moov, even when a wrapper hid its name', async () => {
  const adapter = createMoovAdapter({ client: {}, bankPulls: false });
  await assert.rejects(plugged((...args) => adapter(...args), () => moovFetch('/ping', { scopes: ['/ping'] })), /wrong_payment_provider/);
});

test('accounts and banks are looked up for one provider only', async () => {
  const seen = [];
  const client = { query: async (sql) => { seen.push(sql); return { rows: [] }; } };
  const look = async () => {
    seen.length = 0;
    await loadMoovAccount(client, TENANT, 'sandbox');
    await loadConnectedMethod(client, { tenantId: TENANT, providerAccountId: 'a' });
    await loadConnectedMethod(client, { externalRecipientId: TENANT });
    return [...seen, tenantBanksSql()];
  };
  const moov = await look();
  const mt = await plugged(pretend('modern_treasury').send, look);
  assert.equal(moov.length, 4);
  for (const [i, sql] of moov.entries()) {
    assert.match(sql, /provider = 'moov'/);
    assert.equal(mt[i], sql.replace("provider = 'moov'", "provider = 'modern_treasury'"));
  }
});

test('"was this already paid?" never looks at the tag, so changing provider cannot pay twice', () => {
  let checked = 0;
  for (const file of files(API)) {
    for (const [sql] of fs.readFileSync(file, 'utf8').matchAll(/`(?:[^`\\]|\\.)*`/g)) {
      if (!/\bSELECT\b[\s\S]*\bFROM\s+(public\.)?payment_transfers\b/i.test(sql) || !/\bidempotency_key\s*(=|LIKE|IN)/i.test(sql)) continue;
      checked += 1;
      assert.doesNotMatch(sql, /\bprovider\s*=/, `${path.relative(API, file)}: ${sql.slice(0, 200)}`);
    }
  }
  assert.ok(checked >= 5, `found ${checked}`);
});

test('no query is built once at load time with the tag inside, which would freeze it at Moov', () => {
  for (const file of files(API)) {
    for (const [text] of fs.readFileSync(file, 'utf8').matchAll(/^(?:export )?const \w+ = `(?:[^`\\]|\\.)*`/gm)) {
      assert.doesNotMatch(text, /paymentProvider\(\)/, path.relative(API, file));
    }
  }
});

test('nothing in the app starts work as Modern Treasury', () => {
  for (const file of files(API)) {
    const name = path.relative(API, file);
    if (name.startsWith('providers/modern-treasury/') || name === 'providers/payment-provider.mjs') continue;
    const text = fs.readFileSync(file, 'utf8');
    assert.doesNotMatch(text, /modern_treasury'/, name);
    if (name !== 'providers/parity/moov-client.mjs') assert.doesNotMatch(text, /withPaymentProvider/, name);
  }
});
