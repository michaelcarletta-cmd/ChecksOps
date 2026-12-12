// Owner report 2026-12-12: "My mortgage directory is showing one mortgage company many times. I can't delete
// the wrong or unused ones." The Manager directory (MortgageCompaniesDirectory) had no Remove button; Mortgage
// Ops > Directory did (SQL 143: delete only when no claim, loss draft or check case uses the company). Both now
// remove the same way, copies are marked, and adding a name already listed asks first.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import { mortgageCompanyNameCounts, mortgageCompanyNameKey } from '../../src/lib/mortgageCompanyName.ts';

const read = (path) => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8');

test('names match across case, spaces and punctuation', () => {
  const k = mortgageCompanyNameKey;
  assert.equal(k('Wilmington Savings Fund Society FSB'), k('wilmington savings fund society, F.S.B. '));
  assert.notEqual(k('Rocket Mortgage, LLC'), k('Wilmington Savings Fund Society FSB'));
  assert.equal(k(null), '');
  const counts = mortgageCompanyNameCounts([
    { name: 'Wilmington Savings Fund Society FSB' },
    { name: 'WILMINGTON SAVINGS FUND SOCIETY F.S.B.' },
    { name: 'Rocket Mortgage, LLC' },
    { name: '  ' },
  ]);
  assert.equal(counts.get(k('Wilmington Savings Fund Society FSB')), 2);
  assert.equal(counts.get(k('Rocket Mortgage, LLC')), 1);
  assert.equal(counts.has(''), false);
});

test('the Manager directory removes a company with the guarded delete and marks copies', () => {
  const dir = read('src/components/checks/MortgageCompaniesDirectory.tsx');
  assert.match(dir, /\.from\("mortgage_companies"\)\s*\.delete\(\)\s*\.eq\("id", target\.id\)/);
  assert.match(dir, /mortgage_company_in_use/);
  assert.match(dir, /aria-label="Remove company from directory"/);
  assert.match(dir, /Duplicate/);
  assert.match(dir, /companies=\{companies\}/);
});

test('adding or renaming to a name already listed asks once before saving a copy', () => {
  const dialog = read('src/components/checks/MortgageCompanyEditorDialog.tsx');
  assert.match(dialog, /if \(sameName\.length > 0 && !duplicateAcknowledged\) \{\s*setDuplicateAcknowledged\(true\);\s*return;/);
  assert.match(dialog, /c\.id !== company\?\.id/);
  assert.match(read('src/pages/mortgage-ops/MortgageOpsDirectory.tsx'), /companies=\{companies\}/);
});
