/**
 * Platform Admin -> Tenants -> Integrations: the tenant's own Check Alt FI key on the tenant card.
 * Write-only: the card sends the key once with an authenticator code and shows only whether one is set.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  CHECKALT_FI_KEY_MAX,
  CHECKALT_FI_KEY_MESSAGE,
  CHECKALT_SET_FI_KEY_ACTION,
  TENANT_FI_KEY_FIELD,
  buildSetFiKeyBody,
  fiKeyDisplay,
  fiKeyFromStatus,
  statusHasFiKey,
  tenantFiKeyReady,
  validateTenantFiKey,
} from '../../src/lib/payments/checkAltTenantFiKey.ts';
import * as server from '../functions/api/providers/checkalt-tenant-fi-key.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const card = fs.readFileSync(path.join(ROOT, 'src/components/settings/CheckAltTenantAccountCard.tsx'), 'utf8');

test('the website uses the server\'s action, field and message', () => {
  assert.equal(CHECKALT_SET_FI_KEY_ACTION, server.CHECKALT_SET_FI_KEY_ACTION);
  assert.equal(TENANT_FI_KEY_FIELD, server.TENANT_FI_KEY_FIELD);
  assert.equal(CHECKALT_FI_KEY_MESSAGE, server.FI_KEY_MESSAGES.tenant_fi_key);
  assert.equal(CHECKALT_FI_KEY_MAX, 256);
});

test('the key rule matches the server\'s parseTenantFiKey for every case', () => {
  const cases = ['abc123', '  padded-key  ', 'A!~#$%', 'x'.repeat(256), 'x'.repeat(257), 'has space', 'line\nbreak',
    'tab\there', 'café', '\u007f', ''];
  for (const value of cases) {
    const serverOk = 'value' in server.parseTenantFiKey({ tenant_fi_key: value });
    assert.equal(tenantFiKeyReady(value), serverOk, JSON.stringify(value));
    if (value.trim()) assert.equal(validateTenantFiKey(value) === null, serverOk, JSON.stringify(value));
  }
  // Empty is "not ready yet", not an error message under the field.
  assert.equal(validateTenantFiKey(''), null);
  assert.equal(validateTenantFiKey('   '), null);
});

test('the save body: exactly the four fields, the key trimmed, never fi_key or fiKey', () => {
  const body = buildSetFiKeyBody('t-1', '  KEY-1  ', ' 123456 ');
  assert.deepEqual(body, { tenant_id: 't-1', action: 'set_fi_key', tenant_fi_key: 'KEY-1', totp_code: '123456' });
  assert.equal('fi_key' in body, false);
  assert.equal('fiKey' in body, false);
});

test('status: set, platform, unknown, and a server without the change', () => {
  assert.equal(statusHasFiKey({ registered: true }), false);
  assert.equal(fiKeyFromStatus({}), null);
  assert.equal(fiKeyDisplay(null), 'unknown');
  const set = fiKeyFromStatus({ fi_key: { configured: true, updated_at: '2026-12-09T12:00:00Z', source: 'tenant', readable: true } });
  assert.deepEqual(set, { configured: true, updated_at: '2026-12-09T12:00:00Z', source: 'tenant', readable: true });
  assert.equal(fiKeyDisplay(set), 'tenant');
  assert.equal(fiKeyDisplay(fiKeyFromStatus({ fi_key: { configured: false, updated_at: null, source: 'platform', readable: true } })), 'platform');
  // The server could not look (no environment, AWS error): never claim the platform key.
  assert.equal(fiKeyDisplay(fiKeyFromStatus({ fi_key: { configured: false, updated_at: null, source: 'platform', readable: false } })), 'unknown');
  assert.equal(fiKeyDisplay(fiKeyFromStatus({ fi_key: { configured: false, updated_at: null, source: 'unknown', readable: false } })), 'unknown');
  // A value field in the answer is never carried into the normalized status.
  assert.equal('value' in fiKeyFromStatus({ fi_key: { configured: true, source: 'tenant', value: 'leak' } }), false);
});

test('the card: write-only password field with its own id, a code, saved through checkalt-register-account', () => {
  assert.match(card, /id="tenant_fi_key"/);
  assert.match(card, /id="tenant_fi_key"\n\s+type="password"\n\s+autoComplete="off"/);
  assert.match(card, /id="fi_key_totp"/);
  assert.match(card, /invokeCheckAlt\("checkalt-register-account", buildSetFiKeyBody\(tenantId, fiKeyInput, fiKeyCode\)\)/);
  assert.match(card, /Save FI key/);
  assert.match(card, /Tenant key set/);
  assert.match(card, /No FI key set/);
  assert.match(card, /cannot register a depositor or send deposits to Check Alt/);
  // Both inputs are cleared whatever the answer, before an error is thrown.
  assert.match(card, /setFiKeyInput\(""\);\n\s+setFiKeyCode\(""\);\n\s+if \(error\) throw/);
  // The save needs a valid key and a 6-digit code; a server without the change shows a note, not a field.
  assert.match(card, /tenantFiKeyReady\(fiKeyInput\) && fiKeyCodeValid/);
  assert.match(card, /!fiKeySupported && !statusError/);
  // The stored key is never read back or prefilled, there is no delete, and the platform fields stay off this card.
  assert.equal(/setFiKeyInput\(status/.test(card), false);
  assert.equal(/fi_key\??\.value|fiKeyState\??\.value/.test(card), false);
  assert.equal(/delete_fi_key|Remove FI key|Delete FI key/i.test(card), false);
  assert.equal(/id="fi_key"/.test(card), false);
});
