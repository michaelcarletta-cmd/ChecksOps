/**
 * Non-recoverable depreciation is never outstanding (owner 2026-12-01): "This is never going to be released by
 * insurance since it is Non-recoverable. When a user enters any amount in this section of the ledger, it should
 * not be tracked as outstanding."
 *
 * The claim ledger's expected figure (src/lib/claimLedgerTotals.ts) leaves it out, category by category and never
 * more than that category's RCV, so the Claim Ledger card and the Checks "Outstanding" tab, its totals and its
 * Excel and PDF all leave it out. The entered amount stays in the ledger's breakdown, labelled. Deductible and
 * recoverable depreciation are counted as before. Website only: no database or API change.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { claimLedgerExpected, claimLedgerTotals, nonRecoverableNotOwed } from '../../src/lib/claimLedgerTotals.ts';
import { applyDeductibleChoice, buildOutstandingClaimRows, outstandingClaimsTable, outstandingTotals } from '../../src/lib/outstandingClaims.ts';

const read = (rel) => readFileSync(new URL(`../../${rel}`, import.meta.url), 'utf8');

test('expected leaves non-recoverable depreciation out in every category; deductible and recoverable depreciation still count', () => {
  const settlement = {
    replacement_cost_value: 50000, recoverable_depreciation: 8000, non_recoverable_depreciation: 4000, deductible: 2500,
    other_structures_rcv: 5000, other_structures_non_recoverable_depreciation: '500.10',
    pwi_rcv: 3000, pwi_non_recoverable_depreciation: 0.2,
    personal_property_rcv: 10000, personal_property_non_recoverable_depreciation: 1000,
    ale_rcv: 2000, ale_non_recoverable_depreciation: 250,
    supplement_expected: '1000.50',
  };
  const expected = claimLedgerExpected(settlement);
  assert.equal(expected.totalRcv, 70000);
  assert.equal(expected.totalNonRecDep, 5750.3);
  assert.equal(expected.totalExpected, 70000 - 5750.3 + 1000.5);
  assert.equal(expected.totalDeductible, 2500);
  assert.equal(expected.totalRecDep, 8000);
  // The same settlement without it expects the full RCV plus the supplement, as before.
  const without = Object.fromEntries(Object.entries(settlement).filter(([key]) => !key.includes('non_recoverable')));
  assert.deepEqual(claimLedgerExpected(without), { totalRcv: 70000, totalRecDep: 8000, totalNonRecDep: 0, totalDeductible: 2500, totalExpected: 71000.5 });
  // Whole cents: $0.10 + $0.20 leaves no stray fraction.
  const cents = claimLedgerExpected({ replacement_cost_value: 1, non_recoverable_depreciation: 0.1, other_structures_rcv: 1, other_structures_non_recoverable_depreciation: 0.2 });
  assert.equal(cents.totalNonRecDep, 0.3);
  assert.equal(cents.totalExpected, 1.7);
});

test('a category never takes off more than its own RCV, and a negative or empty entry takes off nothing', () => {
  assert.equal(nonRecoverableNotOwed(1000, 250), 250);
  assert.equal(nonRecoverableNotOwed(1000, 5000), 1000);
  assert.equal(nonRecoverableNotOwed(0, 5000), 0);
  assert.equal(nonRecoverableNotOwed(1000, -50), 0);
  assert.equal(nonRecoverableNotOwed('1000.00', '250.50'), 250.5);
  assert.equal(nonRecoverableNotOwed(null, undefined), 0);
  // Dwelling over-entered: the other category stays fully expected.
  const over = claimLedgerExpected({ replacement_cost_value: 1000, non_recoverable_depreciation: 5000, other_structures_rcv: 2000 });
  assert.equal(over.totalNonRecDep, 1000);
  assert.equal(over.totalExpected, 2000);
});

test('the ledger balance: what is left after the checks no longer includes non-recoverable depreciation', () => {
  const settlement = { replacement_cost_value: 20000, recoverable_depreciation: 3000, non_recoverable_depreciation: 2000, deductible: 1000 };
  const totals = claimLedgerTotals(settlement, [{ amount: 14000 }]);
  assert.equal(totals.totalExpected, 18000);
  assert.equal(totals.totalReceived, 14000);
  // Recoverable depreciation and the deductible are still in the balance.
  assert.equal(totals.remaining, 4000);
  // Everything except the non-recoverable part is paid: nothing outstanding.
  assert.equal(claimLedgerTotals(settlement, [{ amount: 18000 }]).remaining, 0);
});

test('Outstanding tab: a claim whose only balance is non-recoverable depreciation is not listed; the others drop by it', () => {
  const claims = [
    { id: 'only-nonrec', claim_number: 'N-1', policyholder_name: 'Only Non Rec' },
    { id: 'more-owed', claim_number: 'N-2', policyholder_name: 'More Owed' },
  ];
  const settlements = [
    { claim_id: 'only-nonrec', replacement_cost_value: 10000, non_recoverable_depreciation: 1500 },
    { claim_id: 'more-owed', replacement_cost_value: 10000, non_recoverable_depreciation: 1500, deductible: 1000 },
  ];
  const checks = [
    { id: 'k1', claim_id: 'only-nonrec', amount: 8500, created_at: '2026-11-01T00:00:00Z' },
    { id: 'k2', claim_id: 'more-owed', amount: 6000, created_at: '2026-11-02T00:00:00Z' },
  ];
  const rows = buildOutstandingClaimRows({ claims, settlements, checks });
  assert.deepEqual(rows.map((r) => [r.claimId, r.expected, r.received, r.outstanding]), [['more-owed', 8500, 6000, 2500]]);
  assert.deepEqual(outstandingTotals(rows), { count: 1, expected: 8500, received: 6000, outstanding: 2500, recoverableDepreciation: 0, deductible: 1000 });
  // With the deductible off as well, both come off: 10,000 - 1,500 - 1,000 - 6,000.
  assert.deepEqual(applyDeductibleChoice(rows, false).map((r) => [r.expected, r.outstanding]), [[7500, 1500]]);
  // The export says what the figure is.
  const table = outstandingClaimsTable({ rows, asOfLabel: 'As of 12/01/2026' });
  assert.match(table.note, /full RCV across all categories, less non-recoverable depreciation, plus any expected supplement\) minus the checks received/);
  assert.match(outstandingClaimsTable({ rows, asOfLabel: 'x', showDeductible: false }).note, /less non-recoverable depreciation, plus any expected supplement, less the deductible\)/);
});

test('the screens: one figure, and the entered amount stays in the breakdown', () => {
  const card = read('src/components/payments/ClaimLedgerCard.tsx');
  // The card's Outstanding comes from the shared totals; no second sum.
  assert.match(card, /const \{ totalRecDep, totalRcv, totalNonRecDep, totalDeductible, totalExpected \} = claimLedgerExpected\(s\);/);
  assert.match(card, /const remaining = claimLedgerRemaining\(totalExpected, totalReceived\);/);
  // The amount is still shown, per category. The owner asked for the explanation to go (2026-12-01:
  // "remove the explanation of non-recoverable depreciation"), so the row is plainly labelled and the
  // card carries no sentence about it.
  assert.match(card, /\{c\.nonRecDep > 0 && <Row label="Non-Recoverable Depreciation" amount=\{-c\.nonRecDep\} \/>\}/);
  assert.doesNotMatch(card, /never released by insurance/);
  assert.doesNotMatch(card, /\(not outstanding\)/);
  // A category with only a non-recoverable amount still shows in the breakdown.
  assert.match(card, /\.filter\(\(c\) => c\.rcv > 0 \|\| c\.recDep > 0 \|\| c\.nonRecDep > 0 \|\| c\.deductible > 0\)/);
  // The editor keeps the field and its ACV arithmetic, and says what the entry means.
  const editor = read('src/components/payments/ClaimSettlementEditor.tsx');
  assert.match(editor, /label="Non-Recoverable Depreciation"\s+hint="Never released by insurance: not counted as outstanding\."/);
  assert.match(editor, /const acv = Math\.max\(0, rcv - recDep - nonRecDep - ded\);/);
  // The Outstanding tab describes the same figure.
  const panel = read('src/components/checks/OutstandingClaimsPanel.tsx');
  assert.match(panel, /expected \(full RCV, less non-recoverable depreciation, plus any expected supplement/);
  // The claim funds summary (not on a screen today) uses the same rule, not a copy of the old one.
  const summary = read('src/components/claim-detail/ClaimFundsSummary.tsx');
  assert.equal(summary.match(/- nonRecoverableNotOwed\(/g)?.length, 5);
  // No database or API file is part of this: the ledger columns are read as they are.
  const totals = read('src/lib/claimLedgerTotals.ts');
  assert.doesNotMatch(totals, /from "@\//);
});
