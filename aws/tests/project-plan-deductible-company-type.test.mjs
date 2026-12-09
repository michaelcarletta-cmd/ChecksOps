/**
 * Staff at a public adjuster company do not see whether the deductible was collected (owner 2026-12-09:
 * "Public adjusters do not need to track if the deductible has been paid that is for contractors", then
 * "Homeowner should be able to see and track it. Public adjusters should not see it but should be able to
 * add it to the ledger still it just should not affect their outstanding"). Only the "Deductible collected /
 * Still due" line on the Project Schedule card follows the company type. The deductible amount stays
 * editable, the ledger entry field is untouched, and the homeowner's page is unchanged. Website only.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { tracksDeductibleCollection } from '../../src/lib/companyType.ts';

const read = (path) => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8');

test('only a public adjuster stops tracking collection; unknown is a contractor', () => {
  assert.equal(tracksDeductibleCollection('public_adjuster'), false);
  assert.equal(tracksDeductibleCollection('contractor'), true);
  assert.equal(tracksDeductibleCollection(null), true);
  assert.equal(tracksDeductibleCollection(undefined), true);
  assert.equal(tracksDeductibleCollection('something else'), true);
});

test('the Project Schedule card hides only the collected line', () => {
  const card = read('src/components/homeowner-ledger/ProjectPlanCard.tsx');
  assert.match(card, /const \{ companyType, isLoading: companyTypeLoading \} = useTenantCompanyType\(viewerTenantId\);/);
  assert.match(card, /const showDeductibleCollected = !companyTypeLoading && tracksDeductibleCollection\(companyType\);/);
  assert.match(card, /\{showDeductibleCollected && deductible > 0 && \(\s*<p[^>]*>\s*Deductible collected:/);
  // The line appears once, so there is no second, ungated copy.
  assert.equal(card.split('Deductible collected:').length, 2);
  // Still there for everyone: the amount, the homeowner timeline switch and the online payment switch.
  assert.match(card, /<Label className="text-\[11px\]">Deductible<\/Label>/);
  assert.match(card, /Show on homeowner timeline/);
  assert.match(card, /Allow online deductible payment/);
  assert.match(card, /allow_deductible_payment: form\.allow_deductible_payment,/);
  assert.doesNotMatch(card, /showDeductibleCollected[^\n]*allow_deductible_payment/);
});

test("the homeowner's page and the ledger entry do not read the company type", () => {
  const homeowner = read('src/pages/HomeownerLedger.tsx');
  assert.doesNotMatch(homeowner, /companyType|company_type/);
  assert.match(homeowner, /Your deductible/);
  assert.match(homeowner, /Deductible paid/);
  const editor = read('src/components/payments/ClaimSettlementEditor.tsx');
  assert.doesNotMatch(editor, /companyType|company_type/);
});
