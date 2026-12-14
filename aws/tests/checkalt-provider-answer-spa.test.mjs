/**
 * Platform Admin -> Tenants -> Integrations -> Check Alt card: when Check Alt refuses Register / Re-register or a
 * Verify, the card shows Check Alt's own HTTP status and message (owner 2026-12-14: "Yes show Check Alt's error
 * message on the card"). Only what the server already masked is shown.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  CHECKALT_PROVIDER_MESSAGE_MAX,
  checkAltProviderAnswer,
  checkAltProviderMessage,
  checkAltProviderSummary,
} from '../../src/lib/payments/checkAltProviderAnswer.ts';
import { fail } from '../functions/api/providers/parity/caller.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const card = fs.readFileSync(path.join(ROOT, 'src/components/settings/CheckAltTenantAccountCard.tsx'), 'utf8');

/** The reply body the API sends for a failed call (fail() is the handler's own helper). */
const replyOf = (result) => {
  const { statusCode, ...body } = result;
  return body.body ? JSON.parse(body.body) : body;
};

test('a registration Check Alt refused shows its status and message', () => {
  const data = replyOf(fail('checkalt_registration_failed', 502, {
    liveProviderCalled: true,
    providerStatus: 402,
    details: { message: 'Not authorized for this FI', accountNumber: '****6789' },
    message: 'Check Alt refused the registration. Nothing was saved.',
  }));
  const answer = checkAltProviderAnswer(data);
  assert.deepEqual(answer, {
    status: 402,
    message: 'Not authorized for this FI',
    payload: { message: 'Not authorized for this FI', accountNumber: '****6789' },
  });
  assert.equal(checkAltProviderSummary(answer), 'Check Alt answered 402: Not authorized for this FI');
});

test('Check Alt bodies of other shapes still give a message', () => {
  assert.equal(checkAltProviderMessage('  Unauthorized\n'), 'Unauthorized');
  assert.equal(checkAltProviderMessage({ errorMessage: 'FI key not enabled' }), 'FI key not enabled');
  assert.equal(checkAltProviderMessage({ errors: [{ detail: 'User not found' }] }), 'User not found');
  assert.equal(checkAltProviderMessage({ error: { message: 'Payment required' } }), 'Payment required');
  assert.equal(checkAltProviderMessage({ raw: '<html>402</html>' }), '<html>402</html>');
  assert.equal(checkAltProviderMessage({ status: 402 }), null);
  const long = checkAltProviderMessage({ message: 'x'.repeat(1000) });
  assert.equal(long.length, CHECKALT_PROVIDER_MESSAGE_MAX);
  assert.equal(checkAltProviderSummary({ status: 402, message: null, payload: {} }), 'Check Alt answered 402 without a message.');
  assert.equal(checkAltProviderSummary({ status: null, message: 'No', payload: {} }), 'Check Alt answered: No');
});

test('a refusal before Check Alt was asked shows no Check Alt box', () => {
  assert.equal(checkAltProviderAnswer(replyOf(fail('tenant_fi_key_missing', 409, {
    liveProviderCalled: false, message: 'Save this company\'s FI key first.',
  }))), null);
  assert.equal(checkAltProviderAnswer(replyOf(fail('account_change_code_required', 403, { code_required: true }))), null);
  assert.equal(checkAltProviderAnswer(null), null);
  assert.equal(checkAltProviderAnswer({ providerStatus: 'x' }), null);
});

test('the card shows Check Alt\'s answer for Register and Verify', () => {
  assert.match(card, /setRegisterRefusal\(answer\)/);
  assert.match(card, /checkAltProviderSummary\(registerRefusal\)/);
  assert.match(card, /Check Alt's answer to the registration\. Account numbers are masked; nothing was saved\./);
  assert.match(card, /checkAltProviderMessage\(verifyResult\.payload\)/);
});
