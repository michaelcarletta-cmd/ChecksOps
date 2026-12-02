/**
 * Owner request 2026-12-01: the Revenue & Profit tiles open the list behind them. Total Paid opens
 * the outgoing payments in two sections (Disbursements, Payroll) that add up to the tile; Net Profit
 * opens the profit of each claim check file, and the file rows plus the lines for money tied to no
 * file equal the tile. A file is the claim number when the check has one ("If there are the same
 * names for claim check files it should be separated by claim number. If no claim number leave it
 * as organized by insured name"). Fixtures only.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import {
  INVOICES_LINE_LABEL,
  USAGE_FEES_LINE_LABEL,
  OTHER_IN_LINE_LABEL,
  OTHER_OUT_LINE_LABEL,
  PAYROLL_LINE_LABEL,
  UNKNOWN_INSURED_LABEL,
  fileClaimNumber,
  fileKey,
  fileProfit,
  fileProfitLabel,
  formatCents,
  outgoingSections,
  toCents,
} from '../../src/lib/payments/fileProfit.ts';
import { DEPOSIT_CUSTOMER_SELECT_WITH_CLAIM_NUMBER } from '../../src/lib/depositCustomerLabel.ts';
import { payrollExpenseTotal } from '../../src/lib/payments/payrollRows.ts';
import { revenueParts } from '../../src/lib/payments/revenueTotals.ts';
import { revenueProfitTotals } from '../../src/lib/payments/revenueProfitParts.ts';
import { usageFeeExpenseRows } from '../../src/lib/payments/usageFeeRows.ts';
import { REVENUE_EXPENSE_SPLIT_COLUMNS, revenueExpenseRows } from '../../src/lib/payments/revenueExpenseRows.ts';
import { incomingRevenueTotal, sendExpenseRows, sendExpenseTotal } from '../../src/lib/payments/transferFinanceRows.ts';

const read = (file) => fs.readFileSync(new URL(`../../${file}`, import.meta.url), 'utf8');

const insured = (name) => [{ payee_name: name, payee_type: 'insured' }];
const check = (id, amount, extra = {}) => ({
  id, amount, status: 'deposited', deposited_at: '2026-10-01T12:00:00Z', check_number: `10${id}`, carrier_name: 'TRAVELERS', ...extra,
});

const checks = [
  // Same insured name, two claim numbers: two files.
  check('a1', '10000.10', { claims: { claim_number: 'CLM-100', policyholder_name: 'Maria Lopez' }, check_payees: insured('Maria Lopez') }),
  check('a2', 2500.2, { detected_claim_number: ' clm-100 ', check_payees: insured('Maria Lopez'), deposited_at: '2026-10-20T12:00:00Z' }),
  check('b1', 4000, { freedom_claim_number: 'CLM-200', check_payees: insured('Maria Lopez'), deposited_at: '2026-09-01T12:00:00Z' }),
  // No claim number: grouped by insured name (case and spacing ignored).
  check('c1', 1000, { check_payees: insured('John  Smith'), deposited_at: '2026-08-01T12:00:00Z' }),
  check('c2', 500.55, { check_payees: insured('john smith'), deposited_at: '2026-08-05T12:00:00Z' }),
  // No claim number and no name: one file per check.
  check('d1', 300, { deposited_at: '2026-07-01T12:00:00Z' }),
  check('d2', 200, { deposited_at: '2026-07-02T12:00:00Z', carrier_name: null }),
  // Paid out more than received: negative profit.
  check('e1', 100, { claims: [{ claim_number: 'CLM-300', policyholder_name: 'Neg Ative' }], deposited_at: '2026-06-01T12:00:00Z' }),
];

const split = (id, amount, checkId, extra = {}) => ({
  id, amount, status: 'settled', settled_at: '2026-10-05T12:00:00Z', created_at: '2026-10-04T12:00:00Z', method: 'ach',
  recipient_name: `Payee ${id}`, disbursement_batches: checkId ? { id: `b-${id}`, check_intake_item_id: checkId, check_intake_items: { check_number: '1' } } : null,
  ...extra,
});
const splits = [
  split('s1', '6000.05', 'a1'),
  split('s2', 1500.1, 'a2', { settled_at: '2026-11-01T12:00:00Z' }),
  split('s3', 250.25, 'e1'), // the insured's payout on a small check: counts as paid out
  split('s4', 75.5, 'not-one-of-our-files'),
  split('s5', 20, null, { method: 'external_check', external_check_number: '9' }),
  split('s6', 9999, 'a1', { status: 'pending' }), // not settled: never counted
];

const leg = (id, extra = {}) => ({
  id, check_id: 'b1', leg_role: 'send_wallet', status: 'completed', amount_cents: 100000, created_at: '2026-09-10T12:00:00Z',
  provider_metadata: { request_hash: `h-${id}`, recipient_index: 0, recipient_kind: 'partner', recipient_name: 'Partner Co' }, ...extra,
});
const sentLegs = [
  leg('l1'),
  leg('l2', { amount_cents: 2550, leg_role: 'send_bank', provider_metadata: { request_hash: 'h-l1', recipient_index: 0, recipient_kind: 'partner' } }),
  leg('l3', { check_id: null, amount_cents: 4000 }),
  leg('l4', { check_id: 'c1', amount_cents: 30000, status: 'submitted' }),
  leg('l5', { amount_cents: 77700, status: 'failed' }), // not accepted: never counted
  leg('l6', { amount_cents: 55500, provider_metadata: { purpose: 'payroll', request_hash: 'h-pay' } }), // payroll_runs counts it
];

const incoming = (id, extra = {}) => ({
  id, amount_cents: 50000, status: 'completed', created_at: '2026-10-15T12:00:00Z', check_id: 'someone-elses-check',
  sender_tenant_id: 't-sender', sender_name: 'Sender Org', ...extra,
});
const incomingTransfers = [
  // The sender's check, shared: its claim number is one of this organization's files (other case, padded).
  incoming('i1', { claim_number: ' clm-100 ', policyholder_name: 'M. Lopez', carrier_name: 'LIBERTY' }),
  // Names one of this organization's own checks: that check's file, whatever else the row says.
  incoming('i2', { check_id: 'c2', amount_cents: 12345, created_at: '2026-11-10T12:00:00Z', claim_number: 'IGNORED-1' }),
  incoming('i3', { check_id: 'x3', status: 'returned', amount_cents: 99900, created_at: '2026-10-16T12:00:00Z', claim_number: 'CLM-200' }), // returned: not income
  // A claim number no file has (read from the check; no linked claim): a file of its own, two legs of one send.
  incoming('i4', { check_id: 'x4', amount_cents: 60000, created_at: '2026-11-20T12:00:00Z', detected_claim_number: 'NEW-900', policyholder_name: 'Paula Partner', carrier_name: 'USAA', check_number: '4444' }),
  incoming('i4b', { check_id: 'x4', amount_cents: 10000, created_at: '2026-11-20T12:00:00Z', leg_role: 'send_bank', detected_claim_number: 'NEW-900', policyholder_name: 'Paula Partner' }),
  // No claim number, a policyholder name one of the files has.
  incoming('i5', { check_id: 'x5', amount_cents: 1111, created_at: '2026-10-01T12:00:00Z', policyholder_name: 'JOHN  SMITH' }),
  // No claim number, a policyholder name no file has: a file of its own.
  incoming('i6', { check_id: 'x6', amount_cents: 2222, created_at: '2026-05-01T12:00:00Z', policyholder_name: 'Only Name' }),
  // Nothing known about the check (not shared), or no check at all: other payments in.
  incoming('i7', { check_id: 'x7', amount_cents: 3333, created_at: '2026-10-02T12:00:00Z' }),
  incoming('i8', { check_id: null, amount_cents: 4, created_at: '2026-10-03T12:00:00Z' }),
];

const run = (id, status, amount, speed) => ({ id, status, amount, speed, created_at: '2026-10-05T15:00:00Z', memo: null });
const payrollRuns = [run('r1', 'completed', '400.00', 'same_day'), run('r2', 'submitted', 150.33, 'next_day'), run('r3', 'failed', 999, 'same_day')];
const paidInvoices = [{ id: 'inv1', amountCents: 123456 }, { id: 'inv2', amountCents: 99 }];

const cents = (n) => Math.round(n * 100);

/** The tile formulas written out on their own (dollars, floats); the page adds the same up in cents (pinned below). */
function tiles() {
  const checkIncoming = checks.reduce((sum, item) => sum + Number(item.amount || 0), 0) || 0;
  const invoiceIncoming = paidInvoices.reduce((sum, invoice) => sum + invoice.amountCents, 0) / 100;
  const partnerIncoming = incomingRevenueTotal(incomingTransfers).total;
  const totalIncoming = checkIncoming + invoiceIncoming + partnerIncoming;
  const settled = splits.filter((s) => s.status === 'settled'); // the query's .eq("status", "settled")
  const disbursementOutgoing = settled.reduce((sum, item) => sum + Number(item.amount || 0), 0) || 0;
  const payroll = payrollExpenseTotal(payrollRuns);
  const sends = sendExpenseTotal(sentLegs);
  // A payroll run's speed adds no expense (owner 2026-12-02).
  const totalOutgoing = disbursementOutgoing + payroll.total + sends.total;
  const profit = totalIncoming - totalOutgoing;
  return { totalIncoming, totalOutgoing, profit, payroll };
}

const result = () => {
  const t = tiles();
  return fileProfit({
    checks,
    splits,
    sentLegs,
    incomingTransfers,
    payrollCents: toCents(t.payroll.total),
    paidInvoiceCents: paidInvoices.reduce((sum, invoice) => sum + invoice.amountCents, 0),
  });
};
const byKey = (r) => new Map(r.files.map((f) => [f.key, f]));

test('a file is the claim number when the check has one: same insured name, two claim numbers, two rows', () => {
  const files = byKey(result());
  const first = files.get('claim::clm-100');
  const second = files.get('claim::clm-200');
  assert.equal(first.insuredName, 'Maria Lopez');
  assert.equal(second.insuredName, 'Maria Lopez');
  assert.equal(first.claimNumber, 'CLM-100');
  assert.equal(second.claimNumber, 'CLM-200');
  // The linked claim's number and the number read from another check (other case, padded) are one file.
  assert.equal(first.checkCount, 2);
  assert.deepEqual(first.checkNumbers, ['10a1', '10a2']);
  assert.equal(second.checkCount, 1);
  // Each row shows its claim number, so the two can be told apart.
  assert.deepEqual(fileProfitLabel(first), { primary: 'Maria Lopez', secondary: 'Claim #CLM-100 · TRAVELERS' });
  assert.deepEqual(fileProfitLabel(second, () => 'Travelers'), { primary: 'Maria Lopez', secondary: 'Claim #CLM-200 · Travelers' });
});

test('the claim number rule is the Deposited Checks report rule: claim, then detected, then Freedom', () => {
  assert.equal(fileClaimNumber({ id: 'x', claims: { claim_number: ' A ' }, detected_claim_number: 'B', freedom_claim_number: 'C' }), 'A');
  assert.equal(fileClaimNumber({ id: 'x', claims: { claim_number: '' }, detected_claim_number: 'B', freedom_claim_number: 'C' }), 'B');
  assert.equal(fileClaimNumber({ id: 'x', claims: null, freedom_claim_number: 'C' }), 'C');
  assert.equal(fileClaimNumber({ id: 'x' }), '');
  assert.match(read('src/lib/depositedChecksReport.ts'), /text\(claim\?\.claim_number\) \|\| text\(check\.detected_claim_number\) \|\| text\(check\.freedom_claim_number\)/);
});

test('no claim number: grouped by insured name; no name either: one file per check', () => {
  const files = byKey(result());
  const smith = files.get('insured::john smith');
  assert.equal(smith.kind, 'insured');
  assert.equal(smith.checkCount, 2);
  assert.equal(smith.claimNumber, null);
  assert.equal(smith.receivedCents, 100000 + 50055 + 12345 + 1111);
  assert.deepEqual(fileProfitLabel(smith), { primary: 'John Smith', secondary: 'Ck #10c1, #10c2 · TRAVELERS' });

  const d1 = files.get('unlinked::d1');
  const d2 = files.get('unlinked::d2');
  assert.equal(d1.kind, 'unlinked');
  assert.equal(d1.checkCount, 1);
  assert.equal(d2.checkCount, 1);
  // Carrier when there is no insured name, "Unknown insured" when there is neither; the check number underneath.
  assert.deepEqual(fileProfitLabel(d1), { primary: 'TRAVELERS', secondary: 'Ck #10d1' });
  assert.deepEqual(fileProfitLabel(d2), { primary: UNKNOWN_INSURED_LABEL, secondary: 'Ck #10d2' });
  // CLM-100, CLM-200, John Smith, d1, d2, CLM-300, and two files made of partner payments alone.
  assert.equal(result().files.length, 8);
});

test('the case insured name groups a check that has no payee or claim name', () => {
  const names = new Map([['case-1', 'Pat Doe']]);
  assert.deepEqual(fileKey({ id: 'k', case_id: 'case-1' }, names), { key: 'insured::pat doe', kind: 'insured' });
  assert.deepEqual(fileKey({ id: 'k', case_id: 'case-1' }), { key: 'unlinked::k', kind: 'unlinked' });
  assert.deepEqual(fileKey({ id: 'k', case_id: 'case-1', detected_claim_number: 'Z9' }, names), { key: 'claim::z9', kind: 'claim' });
});

test('profit of a file: received minus settled splits and paid sends of its checks, never clamped', () => {
  const files = byKey(result());
  const first = files.get('claim::clm-100');
  assert.equal(first.receivedCents, 1000010 + 250020 + 50000); // two checks and partner payment i1
  assert.equal(first.paidOutCents, 600005 + 150010); // the pending split s6 is not counted
  assert.equal(first.profitCents, 550015);
  assert.equal(first.marginPct.toFixed(1), ((550015 / 1300030) * 100).toFixed(1));

  const second = files.get('claim::clm-200');
  assert.equal(second.paidOutCents, 100000 + 2550); // both legs of one send; failed and payroll legs left out
  assert.equal(second.profitCents, 400000 - 102550);

  const smith = files.get('insured::john smith');
  assert.equal(smith.paidOutCents, 30000); // accepted (submitted) send
  assert.equal(smith.profitCents, 162400 + 1111 - 30000);

  const negative = files.get('claim::clm-300');
  assert.equal(negative.insuredName, 'Neg Ative');
  assert.equal(negative.receivedCents, 10000);
  assert.equal(negative.paidOutCents, 25025);
  assert.equal(negative.profitCents, -15025);
  assert.ok(negative.marginPct < 0);
});

test('an incoming partner payment goes to a file by check id, then claim number, then insured name', () => {
  const r = result();
  const files = byKey(r);
  // (1) check id: i2 names this organization's check c2, so its own claim number is not looked at.
  assert.equal(files.has('claim::ignored-1'), false);
  assert.equal(files.get('insured::john smith').partnerPaymentCount, 2); // i2 by check id, i5 by name
  // (2) claim number: i1 joins the file of this organization's own checks for that claim.
  const joined = files.get('claim::clm-100');
  assert.equal(joined.checkCount, 2);
  assert.equal(joined.partnerPaymentCount, 1);
  assert.equal(joined.insuredName, 'Maria Lopez'); // the file's own name and number stay
  assert.equal(joined.claimNumber, 'CLM-100');
  assert.equal(joined.carrierName, 'TRAVELERS');
  // (2) a claim number no file has: a file made of the payment alone, with no check of its own.
  const created = files.get('claim::new-900');
  assert.deepEqual(
    { kind: created.kind, insuredName: created.insuredName, claimNumber: created.claimNumber, carrierName: created.carrierName, checkCount: created.checkCount, checkNumbers: created.checkNumbers, partnerPaymentCount: created.partnerPaymentCount },
    { kind: 'claim', insuredName: 'Paula Partner', claimNumber: 'NEW-900', carrierName: 'USAA', checkCount: 0, checkNumbers: [], partnerPaymentCount: 1 },
  );
  assert.equal(created.receivedCents, 70000); // both legs of the one send
  assert.equal(created.paidOutCents, 0);
  assert.equal(created.profitCents, 70000);
  assert.equal(created.lastActivityAt, '2026-11-20T12:00:00Z');
  assert.deepEqual(fileProfitLabel(created), { primary: 'Paula Partner', secondary: 'Claim #NEW-900 · USAA' });
  // (3) insured name: i5 joins the name file (case and spacing ignored); i6 makes a file of its own.
  const named = files.get('insured::only name');
  assert.equal(named.kind, 'insured');
  assert.equal(named.checkCount, 0);
  assert.equal(named.receivedCents, 2222);
  assert.deepEqual(fileProfitLabel(named), { primary: 'Only Name', secondary: null });
  // A returned payment never makes or changes a file.
  assert.equal(files.get('claim::clm-200').partnerPaymentCount, 0);
  assert.equal(files.get('claim::clm-200').receivedCents, 400000);
  // (4) nothing known: other payments in.
  assert.equal(r.unallocated.find((l) => l.key === 'other_in').amountCents, 3333 + 4);
  // Moving payments onto files moves no money: the incoming total is what the tile counts.
  const onFiles = r.files.reduce((sum, f) => sum + f.receivedCents, 0) - checks.reduce((sum, c) => sum + toCents(c.amount), 0);
  assert.equal(onFiles + 3333 + 4, cents(incomingRevenueTotal(incomingTransfers).total));
  assert.equal(onFiles, 50000 + 12345 + 70000 + 1111 + 2222);
});

test('without partner-payment context every unmatched incoming payment stays in other payments in', () => {
  const bare = incomingTransfers.map(({ claim_number, detected_claim_number, policyholder_name, ...row }) => row);
  const r = fileProfit({ checks, incomingTransfers: bare });
  assert.equal(r.files.length, 6);
  assert.equal(r.files.every((f) => f.checkCount > 0), true);
  assert.equal(r.unallocated.find((l) => l.key === 'other_in').amountCents, 50000 + 70000 + 1111 + 2222 + 3333 + 4);
});

test('money tied to no file is its own lines', () => {
  const r = result();
  const lines = new Map(r.unallocated.map((l) => [l.key, l]));
  assert.deepEqual([...lines.keys()], ['payroll', 'invoices', 'other_in', 'other_out']);
  assert.deepEqual(lines.get('payroll'), { key: 'payroll', label: PAYROLL_LINE_LABEL, amountCents: -(40000 + 15033) });
  assert.deepEqual(lines.get('invoices'), { key: 'invoices', label: INVOICES_LINE_LABEL, amountCents: 123555 });
  // i7 (a check nothing is known about) and i8 (no check). i3 is returned and counted nowhere.
  assert.deepEqual(lines.get('other_in'), { key: 'other_in', label: OTHER_IN_LINE_LABEL, amountCents: 3337 });
  // s4 (a check that is not one of the files), s5 (no batch) and l3 (a send with no check).
  assert.deepEqual(lines.get('other_out'), { key: 'other_out', label: OTHER_OUT_LINE_LABEL, amountCents: -(7550 + 2000 + 4000) });
  assert.equal(PAYROLL_LINE_LABEL, 'Payroll (not tied to a file)');
  assert.equal(INVOICES_LINE_LABEL, 'Paid invoices (not tied to a file)');
  assert.equal(OTHER_IN_LINE_LABEL, 'Other payments in (not tied to a file)');
  assert.equal(OTHER_OUT_LINE_LABEL, 'Other payments out (not tied to a file)');
});

test('file rows + unallocated lines == totalIncoming - totalOutgoing, to the cent', () => {
  const r = result();
  const t = tiles();
  const fileSum = r.files.reduce((sum, f) => sum + f.profitCents, 0);
  const lineSum = r.unallocated.reduce((sum, l) => sum + l.amountCents, 0);
  assert.equal(fileSum, r.filesProfitCents);
  assert.equal(fileSum + lineSum, r.netProfitCents);
  assert.equal(r.netProfitCents, cents(t.profit));
  assert.equal(r.netProfitCents, cents(t.totalIncoming) - cents(t.totalOutgoing));
  // Received and paid out tie to their own tiles too.
  const moneyIn = r.unallocated.reduce((sum, l) => sum + Math.max(l.amountCents, 0), 0);
  const moneyOut = r.unallocated.reduce((sum, l) => sum + Math.max(-l.amountCents, 0), 0);
  assert.equal(r.filesReceivedCents + moneyIn, cents(t.totalIncoming));
  assert.equal(r.filesPaidOutCents + moneyOut, cents(t.totalOutgoing));
  for (const f of r.files) {
    assert.ok(Number.isInteger(f.receivedCents) && Number.isInteger(f.paidOutCents) && Number.isInteger(f.profitCents), f.key);
    assert.equal(f.profitCents, f.receivedCents - f.paidOutCents, f.key);
  }
});

test('files are listed most recent activity first', () => {
  const r = result();
  const times = r.files.map((f) => new Date(f.lastActivityAt).getTime());
  assert.deepEqual(times, [...times].sort((a, b) => b - a));
  // Newest activity: the partner payment of 2026-11-20 (a file of its own), the one of 2026-11-10 on the
  // John Smith file, then split s2 (2026-11-01).
  assert.deepEqual(r.files.slice(0, 3).map((f) => f.key), ['claim::new-900', 'insured::john smith', 'claim::clm-100']);
  assert.equal(r.files[2].lastActivityAt, '2026-11-01T12:00:00Z');
  assert.equal(r.files.at(-1).key, 'insured::only name');
});

test('empty inputs: no files, zero payroll and invoice lines, no "other" lines, zero net', () => {
  const r = fileProfit({});
  assert.deepEqual(r.files, []);
  assert.deepEqual(r.unallocated, [
    { key: 'payroll', label: PAYROLL_LINE_LABEL, amountCents: 0 },
    { key: 'invoices', label: INVOICES_LINE_LABEL, amountCents: 0 },
  ]);
  assert.equal(r.netProfitCents, 0);
  assert.equal(Object.is(r.unallocated[0].amountCents, -0), false);
});

test('Total Paid view: Disbursements, Payroll and Usage fees sections add up to the tile', () => {
  const settled = splits.filter((s) => s.status === 'settled');
  const rows = [...revenueExpenseRows({ splits: settled, payrollRuns }), ...sendExpenseRows(sentLegs)];
  const sections = outgoingSections(rows);
  assert.deepEqual([...new Set(sections.disbursements.rows.map((r) => r.kind))].sort(), ['disbursement', 'send']);
  assert.deepEqual([...new Set(sections.payroll.rows.map((r) => r.kind))].sort(), ['payroll']);
  assert.equal(sections.disbursements.rows.length + sections.payroll.rows.length, rows.length);
  assert.equal(sections.payroll.totalCents, 40000 + 15033);
  assert.deepEqual(sections.usageFees, { rows: [], totalCents: 0 });
  assert.equal(sections.disbursements.totalCents, 600005 + 150010 + 25025 + 7550 + 2000 + 102550 + 4000 + 30000);
  assert.equal(sections.disbursements.totalCents + sections.payroll.totalCents, sections.totalCents);
  assert.equal(sections.totalCents, cents(tiles().totalOutgoing));
  assert.deepEqual(outgoingSections(null), { disbursements: { rows: [], totalCents: 0 }, payroll: { rows: [], totalCents: 0 }, usageFees: { rows: [], totalCents: 0 }, totalCents: 0 });
  // The page's own total for the same data, in cents.
  assert.equal(revenueProfitTotals(revenueParts({ checks, paidInvoices, incomingTransfers, splits, payrollRuns, sentLegs })).totalPaidCents, sections.totalCents);

  // Usage fees are a third section and a line tied to no file; the three sections are Total Paid.
  const usageEvents = [
    { id: 'u1', event_type: 'check_processing', unit_price_cents: 400, status: 'billed', billed_at: '2026-10-06T12:00:00Z' },
    { id: 'u2', event_type: 'failed_deposit', unit_price_cents: 2500, status: 'billed', billed_at: '2026-10-07T12:00:00Z' },
    { id: 'u3', event_type: 'check_processing', unit_price_cents: 400, status: 'voided', billed_at: '2026-10-08T12:00:00Z' },
  ];
  const withFees = outgoingSections([...rows, ...usageFeeExpenseRows(usageEvents)]);
  assert.deepEqual(withFees.usageFees.rows.map((r) => [r.kind, r.title, r.amount]), [['usage_fee', 'Check processing', 4], ['usage_fee', 'Failed deposit', 25]]);
  assert.equal(withFees.usageFees.totalCents, 2900);
  assert.equal(withFees.totalCents, sections.totalCents + 2900);
  const parts = revenueParts({ checks, paidInvoices, incomingTransfers, splits, payrollRuns, sentLegs, usageEvents });
  assert.deepEqual([parts.usageFeesCents, parts.usageFeeCount], [2900, 2]);
  assert.equal(revenueProfitTotals(parts).totalPaidCents, withFees.totalCents);
  const fees = fileProfit({ checks, splits, sentLegs, incomingTransfers, payrollCents: parts.payrollCents, usageFeeCents: parts.usageFeesCents, paidInvoiceCents: parts.paidInvoicesCents });
  assert.deepEqual(fees.unallocated.find((line) => line.key === 'usage_fees'), { key: 'usage_fees', label: USAGE_FEES_LINE_LABEL, amountCents: -2900 });
  assert.equal(fees.netProfitCents, revenueProfitTotals(parts).netProfitCents);
  assert.equal(fees.netProfitCents, result().netProfitCents - 2900);
});

test('formatCents and toCents', () => {
  assert.equal(formatCents(123456), '$1,234.56');
  assert.equal(formatCents(-15025), '-$150.25');
  assert.equal(formatCents(0), '$0.00');
  assert.equal(toCents('1200.10'), 120010);
  assert.equal(toCents(0.1 + 0.2), 30);
  assert.equal(toCents(null), 0);
  assert.equal(toCents('abc'), 0);
});

test('the queries read what the file needs: the batch check id, and the claim number of each deposit', () => {
  assert.match(REVENUE_EXPENSE_SPLIT_COLUMNS, /disbursement_batches \(id, check_intake_item_id, check_intake_items:check_intake_item_id \(check_number\)\)/);
  assert.equal(
    DEPOSIT_CUSTOMER_SELECT_WITH_CLAIM_NUMBER,
    'detected_claim_number, case_id, claims(claim_number, policyholder_name), check_payees(payee_name, payee_type)',
  );
  const revenue = read('src/components/ledger/RevenueSummary.tsx');
  assert.match(revenue, /freedom_claim_number, \$\{DEPOSIT_CUSTOMER_SELECT_WITH_CLAIM_NUMBER\}`/);
  // Same filters as before: the tile populations did not change.
  assert.match(revenue, /\.eq\("tenant_id", tenant!\.id\)\s*\.in\("status", \["deposited", "funds_released"\]\)/);
  // The lib is pure: fixtures import it directly.
  const lib = read('src/lib/payments/fileProfit.ts');
  assert.doesNotMatch(lib, /supabase|from "react"|@\//);
});

test('Revenue & Profit: the three tiles are clickable and open their views', () => {
  const revenue = read('src/components/ledger/RevenueSummary.tsx');
  // A keyboard-reachable pressed button per tile; clicking the open tile returns to the overview.
  assert.match(revenue, /role: "button",\s*tabIndex: 0,\s*"aria-pressed": view === tile,/);
  assert.match(revenue, /if \(event\.key !== "Enter" && event\.key !== " "\) return;/);
  assert.match(revenue, /setView\(\(current\) => \(current === tile \? "overview" : tile\)\)/);
  assert.match(revenue, /useState<RevenueView>\("overview"\)/);
  assert.match(revenue, /view === tile && "border-primary ring-2 ring-primary"/);
  for (const [tile, title] of [['received', 'Total Received \\(Revenue\\)'], ['paid', 'Total Paid \\(Expenses\\)'], ['profit', 'Net Profit']]) {
    assert.match(revenue, new RegExp(`<Card \\{\\.\\.\\.tileProps\\("${tile}"[^)]*\\)\\}>\\s*<CardHeader[^>]*>\\s*<CardTitle[^>]*>${title}</CardTitle>`), tile);
  }
  // Overview (default): Revenue Sources and Expenses, as before. Total Received: Revenue Sources only.
  assert.match(revenue, /\{\(view === "overview" \|\| view === "received"\) && \(\s*<Card>[\s\S]{0,200}Revenue Sources/);
  assert.match(revenue, /\{view === "overview" && \(\s*<Card>[\s\S]{0,300}<ExpenseTable rows=\{expenseRows\} emptyText="No paid expenses found\." \/>/);
});

test('Revenue & Profit: Total Paid shows Disbursements, Payroll and Usage fees, Net Profit shows the files', () => {
  const revenue = read('src/components/ledger/RevenueSummary.tsx');
  assert.match(revenue, /const outgoing = useMemo\(\(\) => outgoingSections\(expenseRows\), \[expenseRows\]\);/);
  assert.match(revenue, /\{view === "paid" && \(/);
  assert.match(revenue, /data-outgoing-section="disbursements"[\s\S]{0,400}Disbursements[\s\S]{0,300}formatCents\(outgoing\.disbursements\.totalCents\)/);
  assert.match(revenue, /<ExpenseTable rows=\{outgoing\.disbursements\.rows\} emptyText="No settled disbursements or sent payments found\." \/>/);
  assert.match(revenue, /data-outgoing-section="payroll"[\s\S]{0,400}Payroll[\s\S]{0,300}formatCents\(outgoing\.payroll\.totalCents\)/);
  assert.match(revenue, /<ExpenseTable rows=\{outgoing\.payroll\.rows\} emptyText="No paid payroll found\." \/>/);
  assert.match(revenue, /\{view === "profit" && \(/);
  assert.match(revenue, /Profit by claim check file/);
  assert.match(revenue, /profitByFile\.files\.map\(/);
  // A file made only of partner payments says it has no check of its own.
  assert.match(revenue, /file\.checkCount === 0 && \(\s*<p[^>]*data-partner-payment-only>\s*Partner payment only · no check of its own/);
  assert.match(revenue, /\{file\.checkCount === 0 \? "—" : file\.checkCount\}/);
  assert.match(revenue, /profitByFile\.unallocated\.map\(/);
  assert.match(revenue, /formatCents\(profitByFile\.netProfitCents\)/);
  assert.match(revenue, /data-outgoing-section="usage-fees"[\s\S]{0,400}Usage fees[\s\S]{0,300}formatCents\(outgoing\.usageFees\.totalCents\)/);
  assert.match(revenue, /<ExpenseTable rows=\{outgoing\.usageFees\.rows\} emptyText="No usage fees found\." \/>/);
  assert.match(revenue, /Disbursements \+ Payroll \+ Usage fees = Total Paid/);
  assert.match(revenue, /payrollCents: parts\.payrollCents,\n\s+usageFeeCents: parts\.usageFeesCents,\n\s+paidInvoiceCents: parts\.paidInvoicesCents,/);
  // The tiles are the totals of the parts of the period shown.
  assert.match(revenue, /const parts = useMemo\(\(\) => revenueParts\(shown\), \[shown\]\);/);
  assert.match(revenue, /const totals = revenueProfitTotals\(parts\);/);
  assert.match(revenue, /profit: totals\.netProfitCents \/ 100,/);
});
