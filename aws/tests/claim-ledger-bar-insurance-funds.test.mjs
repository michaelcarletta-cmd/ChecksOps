/**
 * The Claim Ledger card's progress bar measures what insurance releases (owner 2026-12-01, with a
 * screenshot: RCV $16,098.68, non-recoverable depreciation $8,630.97, deductible $5,200.00, one check of
 * $2,267.71; the bar read "30% of expected funds released" although insurance had released everything it
 * will pay). The deductible is collected from the homeowner, so it is not part of the bar's target.
 * The card's Outstanding figure is unchanged and still includes the deductible. Website only.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  claimLedgerExpected,
  claimLedgerInsuranceExpected,
  claimLedgerReleasedPercent,
  claimLedgerRemaining,
} from '../../src/lib/claimLedgerTotals.ts';

const read = (path) => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8');

test("the owner's file: insurance has released all it will pay, so the bar is full", () => {
  const { totalExpected, totalDeductible } = claimLedgerExpected({
    replacement_cost_value: 16098.68,
    non_recoverable_depreciation: 8630.97,
    deductible: 5200,
  });
  assert.equal(totalExpected, 7467.71);
  const insuranceExpected = claimLedgerInsuranceExpected(totalExpected, totalDeductible);
  assert.equal(insuranceExpected, 2267.71);
  assert.equal(claimLedgerReleasedPercent(insuranceExpected, 2267.71), 100);
  // Outstanding is not changed by this: the deductible is still owed.
  assert.equal(claimLedgerRemaining(totalExpected, 2267.71), 5200);
});

test('the bar: partial, over-received, nothing expected, and cents', () => {
  assert.equal(claimLedgerReleasedPercent(claimLedgerInsuranceExpected(10000, 2000), 4000), 50);
  assert.equal(claimLedgerReleasedPercent(claimLedgerInsuranceExpected(10000, 2000), 9000), 100);
  assert.equal(claimLedgerReleasedPercent(claimLedgerInsuranceExpected(10000, 0), 0), 0);
  // A deductible at or above the expected funds leaves nothing for insurance to release.
  assert.equal(claimLedgerInsuranceExpected(1000, 2500), 0);
  assert.equal(claimLedgerReleasedPercent(0, 500), 0);
  assert.equal(claimLedgerInsuranceExpected(0.3, 0.1), 0.2);
});

test('the card uses the shared figures for the bar and says what it measures', () => {
  const card = read('src/components/payments/ClaimLedgerCard.tsx');
  assert.match(card, /const insuranceExpected = claimLedgerInsuranceExpected\(totalExpected, totalDeductible\);/);
  assert.match(card, /const pct = claimLedgerReleasedPercent\(insuranceExpected, totalReceived\);/);
  assert.match(card, /\{insuranceExpected > 0 && \(/);
  assert.match(card, /\{Math\.round\(pct\)\}% of insurance funds released/);
  assert.match(card, /Expected from insurance: \{fmt\(insuranceExpected\)\}/);
  assert.doesNotMatch(card, /of expected funds released/);
  // Outstanding is still the ledger's remaining figure.
  assert.match(card, /const remaining = claimLedgerRemaining\(totalExpected, totalReceived\);/);
});
