/**
 * The Claim Ledger card's Outstanding figure follows the company type (owner 2026-12-03: "Yes fix that. I
 * thought it was fixed", about the card still counting the deductible as outstanding for public adjusters
 * after the Checks "Outstanding" tab stopped doing so). A public adjuster does not collect the deductible,
 * so the card leaves it out; a contractor still sees it. The user's own switch on the Outstanding tab wins,
 * so the card and the tab show the same figure. Website only.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  claimLedgerExpected,
  claimLedgerInsuranceExpected,
  claimLedgerOutstanding,
  claimLedgerRemaining,
} from '../../src/lib/claimLedgerTotals.ts';
import {
  outstandingDeductibleKey,
  outstandingShowDeductible,
  readOutstandingDeductibleChoice,
} from '../../src/lib/companyType.ts';

const read = (path) => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8');

test("the owner's file: the deductible is the only balance", () => {
  const { totalExpected, totalDeductible } = claimLedgerExpected({
    replacement_cost_value: 16098.68,
    non_recoverable_depreciation: 8630.97,
    deductible: 5200,
  });
  // Contractor: the deductible is still to be collected.
  assert.equal(claimLedgerOutstanding(totalExpected, totalDeductible, 2267.71, true), 5200);
  assert.equal(claimLedgerOutstanding(totalExpected, totalDeductible, 2267.71, true),
    claimLedgerRemaining(totalExpected, 2267.71));
  // Public adjuster: insurance has released everything it will pay, so nothing is outstanding.
  assert.equal(claimLedgerOutstanding(totalExpected, totalDeductible, 2267.71, false), 0);
});

test('without the deductible, outstanding is what insurance has still to release', () => {
  // $10,000 RCV, $1,000 deductible, $4,000 received.
  assert.equal(claimLedgerOutstanding(10000, 1000, 4000, true), 6000);
  assert.equal(claimLedgerOutstanding(10000, 1000, 4000, false), 5000);
  assert.equal(claimLedgerOutstanding(10000, 1000, 4000, false), claimLedgerInsuranceExpected(10000, 1000) - 4000);
  // No deductible: both views agree.
  assert.equal(claimLedgerOutstanding(10000, 0, 4000, false), claimLedgerOutstanding(10000, 0, 4000, true));
  // Never below $0, and whole cents.
  assert.equal(claimLedgerOutstanding(1000, 5000, 0, false), 0);
  assert.equal(claimLedgerOutstanding(1000, 100, 2000, false), 0);
  assert.equal(claimLedgerOutstanding(0.3, 0.1, 0.1, false), 0.1);
});

test('the card and the Outstanding tab make the same choice from the same place', () => {
  assert.equal(outstandingDeductibleKey('u1'), 'checksops.outstanding.showDeductible.u1');
  assert.equal(outstandingDeductibleKey(undefined), 'checksops.outstanding.showDeductible.anonymous');
  // The tab builds the same key.
  const panel = read('src/components/checks/OutstandingClaimsPanel.tsx');
  assert.match(panel, /const deductibleKey = `checksops\.outstanding\.showDeductible\.\$\{user\?\.id \?\? "anonymous"\}`;/);
  // No storage here (node): the reader returns null and the company type decides.
  assert.equal(readOutstandingDeductibleChoice('checksops.outstanding.showDeductible.u1'), null);
  assert.equal(outstandingShowDeductible(null, 'public_adjuster'), false);
  assert.equal(outstandingShowDeductible(null, 'contractor'), true);
  assert.equal(outstandingShowDeductible('1', 'public_adjuster'), true);
  assert.equal(outstandingShowDeductible('0', 'contractor'), false);
});

test('the card shows the company-type figure and says when the deductible is left out', () => {
  const card = read('src/components/payments/ClaimLedgerCard.tsx');
  assert.match(card, /const \{ companyType, isLoading: companyTypeLoading \} = useTenantCompanyType\(viewerTenantId\);/);
  assert.match(card, /const storedDeductible = readOutstandingDeductibleChoice\(outstandingDeductibleKey\(user\?\.id\)\);/);
  assert.match(card, /const includeDeductible = outstandingShowDeductible\(storedDeductible, companyType\);/);
  assert.match(card, /const outstanding = claimLedgerOutstanding\(totalExpected, totalDeductible, totalReceived, includeDeductible\);/);
  // The tile shows that figure, waits while the company type is read, and labels the exclusion.
  assert.match(card, /\{deductibleChoicePending \? "…" : fmt\(outstanding\)\}/);
  assert.doesNotMatch(card, /\{fmt\(remaining\)\}/);
  assert.match(card, /const deductibleLeftOut = !includeDeductible && totalDeductible > 0;/);
  assert.match(card, /Deductible not included/);
  // The bar is unchanged: it never counted the deductible.
  assert.match(card, /const pct = claimLedgerReleasedPercent\(insuranceExpected, totalReceived\);/);
});
