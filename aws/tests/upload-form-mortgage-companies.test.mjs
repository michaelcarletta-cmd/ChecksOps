// Upload form mortgage companies (owner 2026-12-07: "I uploaded a check for Rossi and checked off that there are two
// mortgage companies, but only one is showing up for the mortgage agent to contact"). The form's 1st and 2nd mortgage
// company were never saved. They are now the check's mortgage_company payees, saved before OCR reads the check, and the
// loss draft screen offers the one its loss draft does not carry as the 2nd mortgage company (SQL 186).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  MORTGAGE_COMPANY_PAYEE_TYPE,
  mortgageCompanyKey,
  mortgageCompanyNamesToSave,
  suggestedSecondMortgageCompany,
} from '../../src/lib/mortgageCompaniesOnCheck.ts';
import { normalizePayeeKey } from '../functions/api/ocr-descriptive-persist.mjs';

const read = (path) => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8');

test('the names to save: trimmed, in order, blanks and repeats dropped, too long refused', () => {
  assert.deepEqual(mortgageCompanyNamesToSave('  First  Federal ', ' Second Bank '), { names: ['First Federal', 'Second Bank'], error: null });
  assert.deepEqual(mortgageCompanyNamesToSave('', 'Second Bank'), { names: ['Second Bank'], error: null });
  assert.deepEqual(mortgageCompanyNamesToSave('First Federal', 'first   federal'), { names: ['First Federal'], error: null });
  assert.deepEqual(mortgageCompanyNamesToSave(null, undefined), { names: [], error: null });
  const long = mortgageCompanyNamesToSave('x'.repeat(201), '');
  assert.deepEqual(long.names, []);
  assert.match(long.error, /at most 200 characters/);
});

test('the key is the one OCR uses to skip a payee the check already has, so a typed name is not added twice', () => {
  for (const name of ['  First  Federal ', 'SECOND bank', '', null, 'A\tB']) {
    assert.equal(mortgageCompanyKey(name), normalizePayeeKey(name), String(name));
  }
});

test('the suggested 2nd: the oldest mortgage_company payee that is not the loss draft\'s own', () => {
  const payees = [
    { payee_name: 'Second Bank', payee_type: MORTGAGE_COMPANY_PAYEE_TYPE, created_at: '2026-12-08T10:00:01Z' },
    { payee_name: 'Rossi Homeowner', payee_type: 'unknown', created_at: '2026-12-08T09:00:00Z' },
    { payee_name: 'First Federal', payee_type: MORTGAGE_COMPANY_PAYEE_TYPE, created_at: '2026-12-08T10:00:00Z' },
  ];
  assert.equal(suggestedSecondMortgageCompany(payees, 'First Federal'), 'Second Bank');
  // The routing trigger may have given the 1st loss draft either name: the other one is offered.
  assert.equal(suggestedSecondMortgageCompany(payees, ' second  BANK'), 'First Federal');
  // Unknown Lender (no mortgage company when routed): the oldest is offered.
  assert.equal(suggestedSecondMortgageCompany(payees, 'Unknown Lender'), 'First Federal');
  assert.equal(suggestedSecondMortgageCompany(payees.slice(2), 'First Federal'), null);
  assert.equal(suggestedSecondMortgageCompany([], 'First Federal'), null);
  assert.equal(suggestedSecondMortgageCompany(null, null), null);
});

test('the upload form saves the names as mortgage_company payees after the check exists and before OCR', () => {
  const page = read('src/pages/CheckCommandCenter.tsx');
  assert.match(page, /const mortgageCompanies = mortgageCompanyNamesToSave\(mortgagee1, showSecondMortgagee \? mortgagee2 : ""\);/);
  const upload = page.indexOf('const handleUpload = async () => {');
  const save = page.indexOf('for (const name of mortgageCompanies.names) {', upload);
  const created = page.indexOf('if (!check?.id) throw new Error("Insert failed");', upload);
  const ocr = page.indexOf('supabase.functions.invoke("check-ocr-intake"', upload);
  assert.ok(upload > 0);
  assert.ok(created > 0 && save > created && ocr > save, 'saved after the check exists and before OCR');
  assert.match(page.slice(save, ocr), /from\("check_payees"\)\.insert\(\{\s*check_id: check\.id,\s*payee_name: name,\s*payee_type: MORTGAGE_COMPANY_PAYEE_TYPE,\s*\}\)/);
  // A failed save is said once, after the upload's own outcome; it never undoes the upload.
  assert.match(page, /title: "Mortgage company not saved", description: mortgageCompanyWarning/);
  assert.doesNotMatch(page.slice(save, ocr), /throw /);
});

test('the loss draft screen offers the check\'s other mortgage company as the 2nd', () => {
  const panel = read('src/components/loss-draft/LossDraftDetailPanel.tsx');
  const card = read('src/components/loss-draft/detail/AddSecondMortgageCompanyCard.tsx');
  assert.match(panel, /\.from\("check_payees"\)\s*\.select\("payee_name, payee_type, created_at"\)\s*\.eq\("check_id", draft!\.check_intake_item_id as string\)\s*\.eq\("payee_type", MORTGAGE_COMPANY_PAYEE_TYPE\)/);
  assert.match(panel, /suggestedMortgageServicer=\{suggestedSecondMortgageCompany\(checkMortgageCompanies, draft\.mortgage_servicer\)\}/);
  assert.match(card, /if \(!servicer\.trim\(\) && suggestedMortgageServicer\) setServicer\(suggestedMortgageServicer\);/);
  assert.match(card, /`Add 2nd mortgage company: \$\{suggestedMortgageServicer\}`/);
});
