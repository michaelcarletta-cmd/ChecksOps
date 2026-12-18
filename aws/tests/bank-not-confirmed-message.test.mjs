/**
 * Owner 2026-12-18: "We need to have a backup plan if it check fails", then "It should say Bank did not confirm
 * this deposit. Leave check alt out of it".
 *
 * When the bank answers not-ok, checkalt-submit returns 502 with no error code, and every later press on that check
 * answers 200 { success: false, error: 'reconciliation_required' }. The deposit screen showed the raw code. Now:
 *   - both reach the user as "Bank did not confirm this deposit.", with no CheckAlt in the text;
 *   - the failed-deposit box says so, tells the user to look in the bank account first, and offers
 *     "Open for Mobile Deposit" as the backup;
 *   - "Mark as Deposited" asks first while the last bank attempt is unconfirmed, so the check is not deposited twice.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  BANK_NOT_CONFIRMED_USER_ERROR,
  checkAltProviderUserMessage,
  invokeAwsCheckAltProviderFunction,
} from '../../src/lib/awsCheckAltMoneyPath.ts';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '../..');
const PAGE = fs.readFileSync(path.join(ROOT, 'src/pages/CheckCommandCenter.tsx'), 'utf8');

const invoke = (status, body) => invokeAwsCheckAltProviderFunction('checkalt-submit-deposit', { body: { checkId: 'x' } }, {
  authProvider: 'cognito',
  apiBaseUrl: 'https://api.example.test',
  idToken: 'token',
  fetchImpl: async () => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } }),
});

test('the message is the owner\'s sentence and does not name CheckAlt', () => {
  assert.equal(BANK_NOT_CONFIRMED_USER_ERROR, 'Bank did not confirm this deposit.');
  assert.doesNotMatch(BANK_NOT_CONFIRMED_USER_ERROR, /check\s*alt/i);
});

test('a later press on an unconfirmed deposit (reconciliation_required) shows the bank sentence', async () => {
  const result = await invoke(200, { ok: true, success: false, replayed: true, uncertain: true, error: 'reconciliation_required' });
  assert.equal(result.error.message, 'reconciliation_required');
  assert.equal(checkAltProviderUserMessage(result.error), BANK_NOT_CONFIRMED_USER_ERROR);
});

test('the bank answering not-ok (502 with no error code) shows the bank sentence', async () => {
  const result = await invoke(502, { ok: false, statusCode: 502, success: false, liveProviderCalled: true, status: 'error' });
  assert.equal(result.error.message, 'FunctionsHttpError:checkalt-submit-deposit');
  assert.equal(checkAltProviderUserMessage(result.error), BANK_NOT_CONFIRMED_USER_ERROR);
});

test('other answers keep their messages', () => {
  assert.equal(checkAltProviderUserMessage(new Error('FunctionsHttpError:checkalt-deposit-preflight')), 'FunctionsHttpError:checkalt-deposit-preflight');
  assert.equal(checkAltProviderUserMessage(new Error('tenant_fi_key_missing')), 'tenant_fi_key_missing');
  assert.notEqual(checkAltProviderUserMessage(new Error('reconciliation_required_soon')), BANK_NOT_CONFIRMED_USER_ERROR);
});

test('the failed-deposit box offers the mobile deposit backup and Mark as Deposited asks first', () => {
  assert.match(PAGE, /const bankNotConfirmed = Boolean\(latestCA\) && String\(latestCA\.status\) === "error";/);
  assert.match(PAGE, /bankNotConfirmed \? BANK_NOT_CONFIRMED_USER_ERROR :/);
  assert.match(PAGE, /Look for it in your bank account first\./);
  const box = PAGE.slice(PAGE.indexOf('{bankNotConfirmed && checkAltEnabled && !isSharedView && ('));
  assert.ok(box.length > 0 && box.indexOf('onClick={openMobileDepositView}') < box.indexOf('Open for Mobile Deposit'));
  assert.equal((PAGE.match(/onClick=\{openMobileDepositView\}/g) || []).length, 2, 'the CheckAlt-off path and the backup');
  const move = PAGE.slice(PAGE.indexOf('const handleMoveToDeposited = async'), PAGE.indexOf('const openMobileDepositView = async'));
  assert.match(move, /String\(lastBankAttempt\.status\) === "error"/);
  assert.match(move, /window\.confirm\(`\$\{BANK_NOT_CONFIRMED_USER_ERROR\} Make sure it is not already in your bank account/);
  assert.ok(move.indexOf('window.confirm') < move.indexOf('mark_manual_deposit'));
});
