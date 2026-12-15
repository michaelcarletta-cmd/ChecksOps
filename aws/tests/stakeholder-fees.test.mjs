// SQL 194 (owner 2026-12-14): a stakeholder's % or flat fee set in Review pre-fills their payout at disbursement.
// The pure rules (src/lib/payments/stakeholderFeeMath.ts) and how the screens use them.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';

import {
  feeFromRecord,
  feePayoutDollars,
  feeRowKey,
  feeUpdateValues,
  formatFee,
  parseFeeInput,
} from '../../src/lib/payments/stakeholderFeeMath.ts';

const read = (file) => fs.readFileSync(new URL(`../../${file}`, import.meta.url), 'utf8');

test('a row\'s fee: percent 0-100 or flat >= 0; anything else is no fee', () => {
  assert.deepEqual(feeFromRecord({ fee_type: 'percent', fee_percent: '12.5000' }), { type: 'percent', value: 12.5 });
  assert.deepEqual(feeFromRecord({ fee_type: 'flat', fee_amount: '250.00' }), { type: 'flat', value: 250 });
  for (const r of [{ fee_type: null }, { fee_type: 'percent', fee_percent: 101 }, { fee_type: 'flat', fee_amount: -1 }, { fee_type: 'share', fee_percent: 5 }, { fee_type: 'flat', fee_amount: 'x' }]) {
    assert.equal(feeFromRecord(r), null, JSON.stringify(r));
  }
});

test('keys match the stakeholder list and the payment screen: account id, or partner:<tenant>, lower case', () => {
  assert.equal(feeRowKey({ stakeholder_account_id: 'ABC-1' }), 'abc-1');
  assert.equal(feeRowKey({ partner_tenant_id: 'T-9', stakeholder_account_id: 'x' }), 'partner:t-9');
  assert.equal(feeRowKey({}), null);
});

test('the payout a fee pre-fills: percent of the check amount, or the flat amount, to the cent', () => {
  assert.equal(feePayoutDollars({ type: 'percent', value: 10 }, 12345.67), '1234.57');
  assert.equal(feePayoutDollars({ type: 'percent', value: 33.3333 }, 100), '33.33');
  assert.equal(feePayoutDollars({ type: 'flat', value: 500 }, 0), '500.00');
  assert.equal(feePayoutDollars({ type: 'percent', value: 10 }, 0), '');
  assert.equal(feePayoutDollars({ type: 'flat', value: 0 }, 100), '');
  assert.equal(feePayoutDollars(null, 100), '');
  assert.equal(formatFee({ type: 'percent', value: 12.5 }), '12.5% fee');
  assert.equal(formatFee({ type: 'flat', value: 500 }), '$500.00 fee');
});

test('what is typed in the fee editor, and the columns it writes (null clears)', () => {
  assert.deepEqual(parseFeeInput('percent', ' 15 '), { fee: { type: 'percent', value: 15 } });
  assert.deepEqual(parseFeeInput('flat', ''), { fee: null });
  assert.equal(parseFeeInput('percent', '101').error, 'A percent fee is at most 100');
  assert.ok(parseFeeInput('flat', '-5').error);
  assert.ok(parseFeeInput('flat', 'abc').error);
  assert.deepEqual(feeUpdateValues({ type: 'percent', value: 15 }), { fee_type: 'percent', fee_percent: 15, fee_amount: null });
  assert.deepEqual(feeUpdateValues({ type: 'flat', value: 99.5 }), { fee_type: 'flat', fee_percent: null, fee_amount: 99.5 });
  assert.deepEqual(feeUpdateValues(null), { fee_type: null, fee_percent: null, fee_amount: null });
});

test('screens: fees read on their own (no fee editor before SQL 194); pre-fill only fills an empty amount, once', () => {
  const hook = read('src/lib/payments/stakeholderFees.ts');
  assert.match(hook, /if \(error\) return \{ available: false/);
  const manager = read('src/components/disbursement/CheckStakeholdersManager.tsx');
  assert.match(manager, /row\.checkStakeholderId && fees\.available && \(/);
  // The stakeholder list's own query is unchanged (no fee columns), so it works before SQL 194.
  assert.doesNotMatch(read('src/hooks/useCheckStakeholderList.ts'), /fee_/);
  const pay = read('src/components/disbursement/DisbursementConsole.tsx');
  assert.match(pay, /prefilled\.current\.has\(key\)/);
  assert.match(pay, /if \(\(allocations\[id\] \?\? ""\)\.trim\(\)\) continue;/);
  assert.match(pay, /feePayoutDollars\(fee, checkAmount\)/);
  // The Claim Ledger (Settlement tab) lists the check's stakeholders (owner 2026-12-15, moved from
  // Review); the link days input appears once the column exists.
  assert.match(read('src/components/check-review/ReviewSettlementTab.tsx'), /<CheckStakeholdersManager checkIntakeItemId=\{checkId\} \/>/);
  const review = read('src/components/check-review/CheckReviewConsole.tsx');
  assert.doesNotMatch(review, /<CheckStakeholdersManager/);
  assert.match(review, /"endorsement_link_days" in check/);
  assert.match(review, /contact_email: parsed\.email/);
  const endorse = read('src/components/check-review/EndorsementChecklist.tsx');
  assert.match(endorse, /message: editingMessage \? message\.trim\(\) : undefined/);
});
