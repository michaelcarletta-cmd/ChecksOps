/**
 * Compliance & Docs -> Bank: "Remove" on a settlement bank that is not verified yet (owner 2026-12-09), calling
 * moov-bank-account-remove with the bank two-factor step-up. A verified bank shows no Remove.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { MOOV_BANK_REMOVE_FUNCTION, buildRemoveBankBody, canRemoveBank } from '../../src/lib/payments/moovBankRemove.ts';
import { SIGNALLING_FUNCTIONS } from '../../src/lib/liveUpdates.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const section = read('src/components/settings/compliance/BankSection.tsx');
const button = read('src/components/settings/compliance/RemoveBankButton.tsx');

test('the request: the function name and exactly tenant_id and payment_method_id', () => {
  assert.equal(MOOV_BANK_REMOVE_FUNCTION, 'moov-bank-account-remove');
  assert.deepEqual(buildRemoveBankBody('t-1', 'pm-1'), { tenant_id: 't-1', payment_method_id: 'pm-1' });
  assert.ok(SIGNALLING_FUNCTIONS.has('moov-bank-account-remove'), 'a removal refreshes the screen');
});

test('Remove is offered for an unverified bank only, and never on a read-only view', () => {
  assert.equal(canRemoveBank({ status: 'new', verification: 'pending' }, false), true);
  assert.equal(canRemoveBank({ status: 'pending', verification: 'pending_micro_deposit' }, false), true);
  assert.equal(canRemoveBank({ status: null, verification: null }, false), true);
  assert.equal(canRemoveBank({ status: 'verified', verification: 'pending' }, false), false);
  assert.equal(canRemoveBank({ status: 'new', verification: 'verified' }, false), false);
  assert.equal(canRemoveBank({ status: 'new', verification: 'pending' }, true), false);
});

test('the card: the button sits on each unverified bank, asks first, and uses the bank two-factor step-up', () => {
  assert.match(section, /canRemoveBank\(b, readOnly\) && \(\n\s+<RemoveBankButton tenantId=\{tenantId\} paymentMethodId=\{b\.id\} last4=\{b\.last4\} onRemoved=\{\(\) => onChanged\(\)\} \/>/);
  assert.match(button, /invokeWithBankStepUp\(\n\s+\(\) => supabase\.functions\.invoke\(MOOV_BANK_REMOVE_FUNCTION, \{ body: buildRemoveBankBody\(tenantId, paymentMethodId\) \}\),\n\s+requireStepUp,\n\s+tenantId,\n\s+\)/);
  assert.match(button, /<AlertDialog /);
  assert.match(button, /Remove bank account/);
  assert.match(button, /Keep it/);
  // Never the full account number, and nothing but the payment method id is sent.
  assert.doesNotMatch(button, /account_number|routing_number/);
});
