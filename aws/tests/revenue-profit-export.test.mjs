/**
 * Owner request 2026-12-02: "I want to be able to export revenue and profit in PDF and xls."
 * Payments & Financials -> Revenue & Profit has one Export menu (Excel .xlsx, PDF) that writes the
 * whole report with the shared report writers (recipientReportExport.ts, as the Outstanding tab):
 * Summary, Revenue Sources, Disbursements, Payroll, Profit by File. Every total ties to the tile
 * formulas in cents. Fixtures only.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import ExcelJS from 'exceljs';
import {
  OUTGOING_PAYMENTS_COLUMNS,
  PROFIT_BY_FILE_COLUMNS,
  REVENUE_PROFIT_REPORT_TITLE,
  REVENUE_PROFIT_SECTIONS,
  REVENUE_SOURCES_COLUMNS,
  revenueProfitReportHeader,
  revenueProfitTables,
  revenueProfitTotals,
} from '../../src/lib/payments/revenueProfitExport.ts';
import {
  INVOICES_LINE_LABEL,
  USAGE_FEES_LINE_LABEL,
  OTHER_IN_LINE_LABEL,
  OTHER_OUT_LINE_LABEL,
  PAYROLL_LINE_LABEL,
  fileProfit,
  outgoingSections,
  toCents,
} from '../../src/lib/payments/fileProfit.ts';
import { payrollExpenseTotal } from '../../src/lib/payments/payrollRows.ts';
import { revenueParts } from '../../src/lib/payments/revenueTotals.ts';
import { usageFeeExpenseRows } from '../../src/lib/payments/usageFeeRows.ts';
import { revenueExpenseRows } from '../../src/lib/payments/revenueExpenseRows.ts';
import { incomingRevenueRows, incomingRevenueTotal, sendExpenseRows, sendExpenseTotal } from '../../src/lib/payments/transferFinanceRows.ts';
import {
  RECIPIENT_REPORT_CURRENCY_FORMAT,
  REPORT_FIRST_ROW,
  reportFileName,
  reportTablePdf,
  reportTablesPdf,
  reportTablesXlsx,
} from '../../src/lib/payments/recipientReportExport.ts';

const read = (file) => fs.readFileSync(new URL(`../../${file}`, import.meta.url), 'utf8');
const day = (iso) => {
  const d = new Date(iso);
  return `${String(d.getMonth() + 1).padStart(2, '0')}/${String(d.getDate()).padStart(2, '0')}/${d.getFullYear()}`;
};
const cents = (n) => Math.round(n * 100);

const insured = (name) => [{ payee_name: name, payee_type: 'insured' }];
const check = (id, amount, extra = {}) => ({
  id, amount, status: 'deposited', deposited_at: '2026-10-01T12:00:00Z', check_number: `10${id}`, carrier_name: 'TRAVELERS', ...extra,
});
const checks = [
  // The same insured name on two claim numbers: two files.
  check('a1', '10000.10', { claims: { claim_number: 'CLM-100', policyholder_name: 'Maria Lopez' }, check_payees: insured('Maria Lopez') }),
  check('a2', 2500.2, { detected_claim_number: ' clm-100 ', check_payees: insured('Maria Lopez'), deposited_at: '2026-10-20T12:00:00Z' }),
  check('b1', 4000, { freedom_claim_number: 'CLM-200', check_payees: insured('Maria Lopez'), deposited_at: '2026-09-01T12:00:00Z', status: 'funds_released' }),
  // No claim number: the file is the insured name and shows its check numbers.
  check('c1', 1000, { check_payees: insured('John Smith'), deposited_at: '2026-08-01T12:00:00Z' }),
  // Paid out more than received.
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
  split('s3', 250.25, 'e1'),
  split('s4', 75.5, 'not-one-of-our-files'),
];
const leg = (id, extra = {}) => ({
  id, check_id: 'b1', leg_role: 'send_wallet', status: 'completed', amount_cents: 100000, created_at: '2026-09-10T12:00:00Z',
  provider_metadata: { request_hash: `h-${id}`, recipient_index: 0, recipient_kind: 'partner', recipient_name: 'Partner Co' }, ...extra,
});
const sentLegs = [leg('l1'), leg('l3', { check_id: null, amount_cents: 4000 })];
const incoming = (id, extra = {}) => ({
  id, amount_cents: 50000, status: 'completed', created_at: '2026-10-15T12:00:00Z', check_id: 'someone-elses-check',
  sender_tenant_id: 't-sender', sender_name: 'Sender Org', ...extra,
});
const incomingTransfers = [
  incoming('i1', { claim_number: 'CLM-100', policyholder_name: 'Maria Lopez' }),
  // A claim number no file has: a file made only of a partner payment.
  incoming('i4', { check_id: 'x4', amount_cents: 60000, created_at: '2026-11-20T12:00:00Z', detected_claim_number: 'NEW-900', policyholder_name: 'Paula Partner' }),
  // Nothing known about the check: other payments in.
  incoming('i7', { check_id: 'x7', amount_cents: 3333, created_at: '2026-10-02T12:00:00Z' }),
  incoming('i9', { check_id: 'x9', amount_cents: 99900, status: 'returned' }),
];
const run = (id, status, amount, speed) => ({ id, status, amount, speed, created_at: '2026-10-05T15:00:00Z', memo: null });
const payrollRuns = [run('r1', 'completed', '400.00', 'same_day'), run('r2', 'submitted', 150.33, 'next_day'), run('r3', 'failed', 999, 'same_day')];
const paidInvoices = [
  { id: 'inv1', amountCents: 123456, at: '2026-10-30T12:00:00Z', customerName: 'Invoice Customer', invoiceNumber: 'INV-7' },
  { id: 'inv2', amountCents: 99, at: '2026-10-31T12:00:00Z', customerName: '', invoiceNumber: '' },
];
// ChecksOps usage fees: two charged, one voided and one a Starter Package covered ($0).
const usageEvents = [
  { id: 'u1', event_type: 'check_processing', unit_price_cents: 400, status: 'billed', billed_at: '2026-10-06T12:00:00Z', check_number: '10a1', payee_name: 'Maria Lopez' },
  { id: 'u2', event_type: 'moov_same_day', unit_price_cents: '100', status: 'billed', billed_at: '2026-11-02T12:00:00Z' },
  { id: 'u3', event_type: 'check_processing', unit_price_cents: 400, status: 'voided', billed_at: '2026-10-07T12:00:00Z' },
  { id: 'u4', event_type: 'check_processing', unit_price_cents: 0, status: 'billed', billed_at: '2026-10-08T12:00:00Z' },
];

/** The tile formulas written out on their own (dollars, floats), to check the parts the page adds up in cents. */
function tiles(d) {
  const checkIncoming = d.checks.reduce((sum, item) => sum + Number(item.amount || 0), 0) || 0;
  const invoiceIncoming = d.paidInvoices.reduce((sum, invoice) => sum + invoice.amountCents, 0) / 100;
  const partnerIncoming = incomingRevenueTotal(d.incomingTransfers).total;
  const totalIncoming = checkIncoming + invoiceIncoming + partnerIncoming;
  const disbursementOutgoing = d.splits.reduce((sum, item) => sum + Number(item.amount || 0), 0) || 0;
  const payroll = payrollExpenseTotal(d.payrollRuns);
  const usageFees = (d.usageEvents ?? []).filter((e) => e.status !== 'voided').reduce((sum, e) => sum + Number(e.unit_price_cents || 0), 0) / 100;
  const sends = sendExpenseTotal(d.sentLegs);
  const totalOutgoing = disbursementOutgoing + payroll.total + usageFees + sends.total;
  const profit = totalIncoming - totalOutgoing;
  return { totalIncoming, totalOutgoing, profit, margin: totalIncoming > 0 ? (profit / totalIncoming) * 100 : 0 };
}

/** What RevenueSummary.tsx passes to revenueProfitTables. */
function reportInput(d) {
  const byTime = (a, b) => (b.at ? new Date(b.at).getTime() : 0) - (a.at ? new Date(a.at).getTime() : 0);
  const revenueSources = [
    ...d.checks.map((c) => ({ at: c.deposited_at, title: c.check_payees?.[0]?.payee_name ?? c.carrier_name, subtitle: c.carrier_name, reference: c.check_number || '—', amount: Number(c.amount || 0), status: c.status === 'deposited' ? 'Deposited' : 'Released' })),
    ...d.paidInvoices.map((i) => ({ at: i.at, title: i.customerName || 'Invoice payment', subtitle: 'Invoice payment', reference: i.invoiceNumber || '—', amount: i.amountCents / 100, status: 'Invoice paid' })),
    ...incomingRevenueRows(d.incomingTransfers),
  ].sort(byTime);
  const expenseRows = [...revenueExpenseRows({ splits: d.splits, payrollRuns: d.payrollRuns }), ...sendExpenseRows(d.sentLegs), ...usageFeeExpenseRows(d.usageEvents)].sort(byTime);
  const parts = revenueParts(d);
  const profit = fileProfit({
    checks: d.checks, splits: d.splits, sentLegs: d.sentLegs, incomingTransfers: d.incomingTransfers,
    payrollCents: parts.payrollCents, usageFeeCents: parts.usageFeesCents, paidInvoiceCents: parts.paidInvoicesCents,
  });
  return {
    companyName: 'Freedom Adjustment',
    asOfLabel: 'As of 12/02/2026',
    parts,
    revenueSources,
    expenseRows,
    profit,
    formatCarrier: (carrier) => carrier.charAt(0) + carrier.slice(1).toLowerCase(),
  };
}

const DATA = { checks, splits, sentLegs, incomingTransfers, payrollRuns, paidInvoices, usageEvents };
const EMPTY = { checks: [], splits: [], sentLegs: [], incomingTransfers: [], payrollRuns: [], paidInvoices: [], usageEvents: [] };
const sumCol = (table, col) => table.rows.reduce((sum, row) => sum + cents(row[col]), 0);
const totalOf = (table, label) => table.totals.find((row) => String(row[0]).startsWith(label));

test('the report is six tables in order, each titled with the company, the report and the as-of date', () => {
  const tables = revenueProfitTables(reportInput(DATA));
  assert.deepEqual(REVENUE_PROFIT_SECTIONS, ['Summary', 'Revenue Sources', 'Disbursements', 'Payroll', 'Usage Fees', 'Profit by File']);
  assert.deepEqual(tables.map((t) => t.sheetName), [...REVENUE_PROFIT_SECTIONS]);
  assert.equal(REVENUE_PROFIT_REPORT_TITLE, 'Revenue & Profit');
  assert.deepEqual(tables.map((t) => t.title), [
    'Freedom Adjustment – Revenue & Profit – Summary',
    'Freedom Adjustment – Revenue & Profit – Revenue Sources',
    'Freedom Adjustment – Revenue & Profit – Disbursements',
    'Freedom Adjustment – Revenue & Profit – Payroll',
    'Freedom Adjustment – Revenue & Profit – Usage Fees',
    'Freedom Adjustment – Revenue & Profit – Profit by claim check file',
  ]);
  for (const t of tables) assert.equal(t.subtitle, 'As of 12/02/2026');
  assert.equal(tables[5].heading, 'Profit by claim check file');
  assert.deepEqual(revenueProfitReportHeader({ companyName: 'Freedom Adjustment', asOfLabel: 'As of 12/02/2026' }), { title: 'Freedom Adjustment – Revenue & Profit', subtitle: 'As of 12/02/2026' });
  // No company name on the screen: the report title alone.
  assert.equal(revenueProfitReportHeader({ companyName: '', asOfLabel: 'As of 12/02/2026' }).title, 'Revenue & Profit');
  assert.equal(revenueProfitTables({ ...reportInput(DATA), companyName: null })[0].title, 'Revenue & Profit – Summary');
  assert.deepEqual(REVENUE_SOURCES_COLUMNS.map((c) => c.label), ['Date Received', 'Customer / Carrier / Claim', 'Details', 'Check / Invoice #', 'Amount', 'Status']);
  assert.deepEqual(OUTGOING_PAYMENTS_COLUMNS.map((c) => c.label), ['Date Paid', 'Paid To / Description', 'Details', 'Check # or Type', 'Amount', 'Status']);
  assert.deepEqual(PROFIT_BY_FILE_COLUMNS.map((c) => c.label), ['File', 'Claim #', 'Checks', 'Received', 'Paid Out', 'Profit', 'Margin']);
  // Sheet names Excel accepts.
  for (const name of REVENUE_PROFIT_SECTIONS) assert.ok(name.length <= 31 && !/[\\/?*[\]:]/.test(name), name);
});

test('Summary: the parts of both tiles, and totals equal to the tile formulas in cents', () => {
  const input = reportInput(DATA);
  const tile = tiles(DATA);
  const [summary] = revenueProfitTables(input);
  assert.deepEqual(summary.columns.map((c) => c.label), ['Section', 'Item', 'Amount']);
  assert.deepEqual(summary.rows.map((r) => [r[0], r[1]]), [
    ['Total Received (Revenue)', 'Deposited checks'],
    ['Total Received (Revenue)', 'Paid invoices'],
    ['Total Received (Revenue)', 'Partner payments'],
    ['Total Paid (Expenses)', 'Settled disbursements'],
    ['Total Paid (Expenses)', 'Payments sent (2)'],
    ['Total Paid (Expenses)', 'Payroll'],
    ['Total Paid (Expenses)', 'Usage fees (2)'],
  ]);
  // Payroll is the paid runs alone (400.00 + 150.33): a run's speed adds nothing. Usage fees: 4.00 + 1.00.
  assert.deepEqual(summary.rows.map((r) => r[2]), [17600.3, 1235.55, 1133.33, 7825.9, 1040, 550.33, 5]);
  assert.equal(cents(summary.rows[5][2]), toCents(payrollExpenseTotal(payrollRuns).total));
  assert.deepEqual(summary.totals.map((r) => r[0]), ['Total Received (Revenue)', 'Total Paid (Expenses)', 'Net Profit', 'Margin']);
  // The tiles: Total Received, Total Paid, Net Profit, margin.
  assert.equal(cents(summary.totals[0][2]), cents(tile.totalIncoming));
  assert.equal(cents(summary.totals[1][2]), cents(tile.totalOutgoing));
  assert.equal(cents(summary.totals[2][2]), cents(tile.profit));
  assert.equal(summary.totals[3][2], `${tile.margin.toFixed(1)}%`);
  // The parts add up to the totals, in cents.
  assert.equal(summary.rows.slice(0, 3).reduce((s, r) => s + cents(r[2]), 0), cents(summary.totals[0][2]));
  assert.equal(summary.rows.slice(3).reduce((s, r) => s + cents(r[2]), 0), cents(summary.totals[1][2]));
  const totals = revenueProfitTotals(input.parts);
  assert.equal(totals.netProfitCents, totals.totalReceivedCents - totals.totalPaidCents);
  assert.ok(Number.isInteger(totals.totalReceivedCents) && Number.isInteger(totals.totalPaidCents));
  // Counts of 0 leave the labels bare.
  const bare = revenueProfitTables({ ...input, parts: { ...input.parts, paymentsSentCount: 0, usageFeeCount: null } })[0];
  assert.deepEqual([bare.rows[4][1], bare.rows[6][1]], ['Payments sent', 'Usage fees']);
});

test('Revenue Sources, Disbursements, Payroll and Usage Fees: the rows shown, subtotals and totals that tie to the tiles', () => {
  const input = reportInput(DATA);
  const tile = tiles(DATA);
  const [summary, revenue, disbursements, payroll, usageFees] = revenueProfitTables(input);

  assert.equal(revenue.rows.length, input.revenueSources.length);
  assert.equal(revenue.rows.length, checks.length + paidInvoices.length + 3);
  const first = input.revenueSources[0];
  assert.deepEqual(revenue.rows[0], [day(first.at), first.title, first.subtitle ?? '', first.reference, first.amount, first.status]);
  assert.ok(revenue.rows.some((r) => r[5] === 'Invoice paid' && r[3] === 'INV-7' && r[4] === 1234.56));
  assert.ok(revenue.rows.every((r) => typeof r[4] === 'number'));
  assert.deepEqual(revenue.totals.map((r) => r[0]), [`Total Received (${revenue.rows.length} items)`]);
  assert.equal(cents(revenue.totals[0][4]), sumCol(revenue, 4));
  assert.equal(cents(revenue.totals[0][4]), cents(tile.totalIncoming));
  assert.equal(revenue.totals[0][4], summary.totals[0][2]);

  const sections = outgoingSections(input.expenseRows);
  assert.equal(disbursements.rows.length, sections.disbursements.rows.length);
  assert.equal(payroll.rows.length, sections.payroll.rows.length);
  assert.equal(disbursements.rows.length, 6, '4 settled splits and 2 sends');
  assert.equal(payroll.rows.length, 2, '2 paid runs; no speed fee rows');
  assert.equal(usageFees.rows.length, sections.usageFees.rows.length);
  assert.equal(usageFees.rows.length, 2, '2 charged fees; the voided and the $0 one are left out');
  assert.deepEqual(usageFees.rows.map((r) => [r[1], r[2], r[3], r[4], r[5]]), [
    ['Same-day payment', 'Usage fee · 1 charge · November 2026', 'Usage fee', 1, 'Billed'],
    ['Check processing', 'Usage fee · 1 charge · October 2026', 'Usage fee', 4, 'Billed'],
  ]);
  const paid = sections.disbursements.rows[0];
  assert.deepEqual(disbursements.rows[0], [day(paid.at), paid.title, paid.subtitle ?? '', paid.reference, paid.amount, paid.status]);
  assert.deepEqual(disbursements.totals.map((r) => r[0]), ['Disbursements subtotal (6 payments)']);
  assert.deepEqual(payroll.totals.map((r) => r[0]), ['Payroll subtotal (2 payments)']);
  assert.deepEqual(usageFees.totals.map((r) => r[0]), ['Usage fees subtotal (2 lines)', 'Total Paid (Disbursements + Payroll + Usage Fees)']);
  assert.equal(cents(disbursements.totals[0][4]), sumCol(disbursements, 4));
  assert.equal(cents(disbursements.totals[0][4]), sections.disbursements.totalCents);
  assert.equal(cents(payroll.totals[0][4]), sumCol(payroll, 4));
  assert.equal(cents(payroll.totals[0][4]), sections.payroll.totalCents);
  assert.equal(cents(usageFees.totals[0][4]), sumCol(usageFees, 4));
  assert.equal(cents(usageFees.totals[0][4]), sections.usageFees.totalCents);
  // Disbursements + Payroll + Usage Fees = Total Paid = the tile.
  assert.equal(cents(disbursements.totals[0][4]) + cents(payroll.totals[0][4]) + cents(usageFees.totals[0][4]), cents(usageFees.totals[1][4]));
  assert.equal(cents(usageFees.totals[1][4]), cents(tile.totalOutgoing));
  assert.equal(usageFees.totals[1][4], summary.totals[1][2]);
  // One payment reads "1 payment".
  const one = revenueProfitTables(reportInput({ ...EMPTY, splits: [split('s1', 10, null)] }));
  assert.equal(one[2].totals[0][0], 'Disbursements subtotal (1 payment)');
  assert.equal(one[1].totals[0][0], 'Total Received (0 items)');
});

test('Profit by file: same-name files stay separate rows with their claim numbers; subtotal, unallocated lines and Net Profit tie', () => {
  const input = reportInput(DATA);
  const tile = tiles(DATA);
  const byFile = revenueProfitTables(input)[5];
  assert.equal(byFile.rows.length, input.profit.files.length);

  const maria = byFile.rows.filter((r) => r[0] === 'Maria Lopez');
  assert.equal(maria.length, 2, 'one row per claim number');
  assert.deepEqual(maria.map((r) => r[1]).sort(), ['CLM-100', 'CLM-200']);
  const clm100 = maria.find((r) => r[1] === 'CLM-100');
  // Two checks and a partner payment in; two settled splits out.
  assert.deepEqual(clm100.slice(2), [2, 13000.3, 7500.15, 5500.15, '42.3%']);
  // No claim number: the check number(s) in its place, as the screen shows under the name.
  assert.deepEqual(byFile.rows.find((r) => r[0] === 'John Smith').slice(1, 3), ['Ck #10c1', 1]);
  // Paid out more than received: negative, never clamped.
  assert.deepEqual(byFile.rows.find((r) => r[1] === 'CLM-300').slice(3), [100, 250.25, -150.25, '-150.3%']);
  // A file made only of a partner payment says so and counts no check.
  assert.deepEqual(byFile.rows.find((r) => r[1] === 'NEW-900').slice(0, 4), ['Paula Partner (partner payment only)', 'NEW-900', 0, 600]);
  for (const row of byFile.rows) for (const col of [3, 4, 5]) assert.equal(typeof row[col], 'number');

  assert.deepEqual(byFile.totals.map((r) => r[0]), [
    `Files subtotal (${input.profit.files.length})`, PAYROLL_LINE_LABEL, INVOICES_LINE_LABEL, USAGE_FEES_LINE_LABEL, OTHER_IN_LINE_LABEL, OTHER_OUT_LINE_LABEL, 'Net Profit',
  ]);
  const subtotal = byFile.totals[0];
  assert.equal(cents(subtotal[3]), sumCol(byFile, 3));
  assert.equal(cents(subtotal[4]), sumCol(byFile, 4));
  assert.equal(cents(subtotal[5]), sumCol(byFile, 5));
  assert.equal(cents(subtotal[5]), input.profit.filesProfitCents);
  // Money tied to no file: in under Received, out under Paid Out, signed under Profit.
  assert.deepEqual(totalOf(byFile, PAYROLL_LINE_LABEL).slice(3, 6), ['', 550.33, -550.33]);
  assert.deepEqual(totalOf(byFile, USAGE_FEES_LINE_LABEL).slice(3, 6), ['', 5, -5]);
  assert.deepEqual(totalOf(byFile, INVOICES_LINE_LABEL).slice(3, 6), [1235.55, '', 1235.55]);
  assert.deepEqual(totalOf(byFile, OTHER_IN_LINE_LABEL).slice(3, 6), [33.33, '', 33.33]);
  assert.deepEqual(totalOf(byFile, OTHER_OUT_LINE_LABEL).slice(3, 6), ['', 115.5, -115.5]);
  // Files + lines = Net Profit = the tile; its Received and Paid Out are the other two tiles.
  const net = byFile.totals.at(-1);
  assert.equal(byFile.totals.slice(0, -1).reduce((s, r) => s + cents(r[5]), 0), cents(net[5]));
  assert.equal(cents(net[5]), cents(tile.profit));
  assert.equal(cents(net[3]), cents(tile.totalIncoming));
  assert.equal(cents(net[4]), cents(tile.totalOutgoing));
  assert.equal(net[6], `${tile.margin.toFixed(1)}%`);
  // The "other" lines appear only when non-zero.
  const plain = revenueProfitTables(reportInput({ ...EMPTY, checks: [checks[0]], splits: [splits[0]] }))[5];
  assert.deepEqual(plain.totals.map((r) => r[0]), ['Files subtotal (1)', PAYROLL_LINE_LABEL, INVOICES_LINE_LABEL, 'Net Profit']);
});

test('no data: six tables with no rows and zero totals', () => {
  const tables = revenueProfitTables(reportInput(EMPTY));
  assert.deepEqual(tables.map((t) => t.rows.length), [7, 0, 0, 0, 0, 0]);
  assert.deepEqual(tables[0].rows.map((r) => r[2]), [0, 0, 0, 0, 0, 0, 0]);
  assert.deepEqual(tables[0].totals.map((r) => r[2]), [0, 0, 0, '0.0%']);
  assert.deepEqual(tables[1].totals[0].slice(4, 5), [0]);
  assert.deepEqual(tables[3].totals.map((r) => r[4]), [0]);
  assert.deepEqual(tables[4].totals.map((r) => r[4]), [0, 0]);
  assert.deepEqual(tables[5].totals.map((r) => [r[0], r[5], r[6]]), [['Files subtotal (0)', 0, ''], [PAYROLL_LINE_LABEL, 0, ''], [INVOICES_LINE_LABEL, 0, ''], ['Net Profit', 0, '0.0%']]);
  // Missing lists are read as empty.
  const bare = revenueProfitTables({ asOfLabel: 'As of 12/02/2026', parts: reportInput(EMPTY).parts, profit: fileProfit({}) });
  assert.deepEqual(bare.map((t) => t.rows.length), [7, 0, 0, 0, 0, 0]);
});

const load = async (bytes) => {
  const book = new ExcelJS.Workbook();
  await book.xlsx.load(Buffer.from(bytes));
  return book;
};
const values = (sheet, n) => sheet.getRow(n).values.slice(1);

test('Excel (.xlsx): one sheet per section in order, amounts are numbers in the shared currency format', async () => {
  const input = reportInput(DATA);
  const tables = revenueProfitTables(input);
  const header = revenueProfitReportHeader(input);
  const bytes = await reportTablesXlsx(tables, header.title);
  assert.equal(Buffer.from(bytes.subarray(0, 2)).toString(), 'PK');
  const book = await load(bytes);
  assert.equal(book.title, 'Freedom Adjustment – Revenue & Profit');
  assert.deepEqual(book.worksheets.map((s) => s.name), [...REVENUE_PROFIT_SECTIONS]);
  for (const table of tables) {
    const sheet = book.getWorksheet(table.sheetName);
    assert.deepEqual(values(sheet, 1), [table.title]);
    assert.deepEqual(values(sheet, 2), ['As of 12/02/2026']);
    assert.deepEqual(values(sheet, 3), table.columns.map((c) => c.label));
    const totalsAt = REPORT_FIRST_ROW + table.rows.length;
    assert.equal(sheet.getRow(totalsAt).getCell(1).value, table.totals[0][0]);
    table.columns.forEach((column, i) => {
      if (!column.money) return;
      for (let r = REPORT_FIRST_ROW; r < totalsAt + table.totals.length; r += 1) {
        const cell = sheet.getCell(r, i + 1);
        if (cell.value === null || typeof cell.value === 'string') continue; // a blank, or the margin
        assert.equal(typeof cell.value, 'number', `${table.sheetName} row ${r}`);
        assert.equal(cell.numFmt, RECIPIENT_REPORT_CURRENCY_FORMAT, `${table.sheetName} row ${r}`);
      }
    });
  }
  const summary = book.getWorksheet('Summary');
  assert.deepEqual(values(summary, REPORT_FIRST_ROW), ['Total Received (Revenue)', 'Deposited checks', 17600.3]);
  const tile = tiles(DATA);
  assert.equal(cents(summary.getCell(REPORT_FIRST_ROW + 7, 3).value), cents(tile.totalIncoming));
  assert.equal(cents(summary.getCell(REPORT_FIRST_ROW + 8, 3).value), cents(tile.totalOutgoing));
  assert.equal(cents(summary.getCell(REPORT_FIRST_ROW + 9, 3).value), cents(tile.profit));
  const files = book.getWorksheet('Profit by File');
  const netAt = REPORT_FIRST_ROW + tables[5].rows.length + tables[5].totals.length - 1;
  assert.equal(files.getCell(netAt, 1).value, 'Net Profit');
  assert.equal(cents(files.getCell(netAt, 6).value), cents(tile.profit));
  // No data: still a workbook of six sheets with headers and zero totals.
  const empty = await load(await reportTablesXlsx(revenueProfitTables(reportInput(EMPTY)), 'Revenue & Profit'));
  assert.deepEqual(empty.worksheets.map((s) => s.name), [...REVENUE_PROFIT_SECTIONS]);
  assert.equal(empty.getWorksheet('Usage Fees').getCell(REPORT_FIRST_ROW + 1, 5).value, 0);
});

const pdfText = (bytes) => Buffer.from(bytes).toString('latin1');
const pdfEscape = (text) => text.replace(/[()\\]/g, '\\$&');
const count = (pdf, text) => pdf.split(`(${pdfEscape(text)}) Tj`).length - 1;
const at = (pdf, text) => pdf.indexOf(`(${pdfEscape(text)}) Tj`);
const pages = (s) => (s.match(/\/Type \/Page\b/g) || []).length;

test('PDF: one document, the report header on every page, the sections in order with headings; long tables paginate', () => {
  const input = reportInput(DATA);
  const header = revenueProfitReportHeader(input);
  const pdf = pdfText(reportTablesPdf(revenueProfitTables(input), header));
  assert.equal(pdf.slice(0, 5), '%PDF-');
  const n = pages(pdf);
  assert.equal((pdf.match(/\(Freedom Adjustment . Revenue & Profit\) Tj/g) || []).length, n, 'the report title on every page');
  assert.equal(count(pdf, 'As of 12/02/2026'), n, 'the as-of line on every page');
  const headings = ['Summary', 'Revenue Sources', 'Disbursements', 'Payroll', 'Usage Fees', 'Profit by claim check file'];
  // Each heading is printed after the one before it ("Payroll" is also an item of the Summary).
  let from = 0;
  for (const heading of headings) {
    const found = pdf.indexOf(`(${heading}) Tj`, from);
    assert.ok(found > from, `${heading} follows the section before it`);
    from = found;
  }
  assert.ok(at(pdf, 'Disbursements') < pdf.lastIndexOf('(Payroll) Tj'));
  for (const text of ['Total Received \\(Revenue\\)', 'Deposited checks', 'Payments sent \\(2\\)', 'Net Profit', 'Margin', 'Disbursements subtotal \\(6 payments\\)',
    'Payroll subtotal \\(2 payments\\)', 'Usage fees subtotal \\(2 lines\\)', 'Total Paid \\(Disbursements + Payroll + Usage Fees\\)', 'CLM-100', 'CLM-200', '$13,000.30', '-$150.25', 'Paid Out', 'Check / Invoice #']) {
    assert.ok(pdf.includes(text), text);
  }
  const tile = tiles(DATA);
  const money = (v) => `${v < 0 ? '-' : ''}$${Math.abs(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  for (const v of [tile.totalIncoming, tile.totalOutgoing, tile.profit]) assert.ok(pdf.includes(`(${money(v)}) Tj`), money(v));

  // 120 checks: the Revenue Sources and Profit tables run over pages and repeat heading and columns.
  const many = Array.from({ length: 120 }, (_, i) => check(`m${i}`, 100 + i, { claims: { claim_number: `CLM-M${i}`, policyholder_name: `Insured ${i}` } }));
  const long = pdfText(reportTablesPdf(revenueProfitTables(reportInput({ ...DATA, checks: many })), header));
  const ln = pages(long);
  assert.ok(ln >= 8, `${ln} pages`);
  assert.equal(count(long, 'As of 12/02/2026'), ln);
  assert.ok(count(long, 'Revenue Sources (continued)') >= 3);
  assert.ok(count(long, 'Profit by claim check file (continued)') >= 3);
  assert.equal(count(long, 'Revenue Sources'), 1);
  assert.equal(count(long, 'Date Received'), 1 + count(long, 'Revenue Sources (continued)'), 'the column header with every heading');
  assert.equal(count(long, 'Total Paid (Disbursements + Payroll + Usage Fees)'), 1);
  assert.ok(long.lastIndexOf('Page 1)') < long.lastIndexOf(`Page ${ln})`));
  // No data: a valid PDF that says so in each section.
  const empty = pdfText(reportTablesPdf(revenueProfitTables(reportInput(EMPTY)), { title: 'Revenue & Profit', subtitle: 'As of 12/02/2026' }));
  assert.equal(empty.slice(0, 5), '%PDF-');
  assert.equal(count(empty, 'No rows for this selection.'), 5);
  // One table through the single-table writer is unchanged: its own title heads the page, no section heading.
  const single = pdfText(reportTablePdf(revenueProfitTables(input)[0]));
  assert.equal(pages(single), 1);
  assert.equal(count(single, 'Summary'), 0);
});

test('the lib is pure and uses the shared report types; the file name follows the other exports', () => {
  const lib = read('src/lib/payments/revenueProfitExport.ts');
  assert.doesNotMatch(lib, /from "react"|supabase|@\/|exceljs|jspdf/);
  assert.match(lib, /import type \{ ReportCell, ReportColumn, ReportTable \} from "\.\/recipientReportExport\.ts";/);
  assert.match(lib, /import \{ fileProfitLabel, outgoingSections, toCents, type FileProfitResult \} from "\.\/fileProfit\.ts";/);
  assert.equal(reportFileName(['revenue-profit', '2026-12-02'], 'xlsx'), 'revenue-profit-2026-12-02.xlsx');
  assert.equal(reportFileName(['revenue-profit', '2026-12-02'], 'pdf'), 'revenue-profit-2026-12-02.pdf');
  const writers = read('src/lib/payments/recipientReportExport.ts');
  assert.match(writers, /export async function reportTablesXlsx\(tables: ReportTable\[\], title: string\): Promise<Uint8Array>/);
  assert.match(writers, /export function reportTablesPdf\(tables: ReportTable\[\], report: \{ title: string; subtitle: string \}\): Uint8Array/);
  // One renderer for one table and for several.
  assert.match(writers, /export function reportTablePdf\(table: ReportTable\): Uint8Array \{\n  return drawReportPdf\(\[table\], null\);/);
});

test('Revenue & Profit: one Export menu (Excel, PDF) with the shared menu, writers and download; the whole report', () => {
  const summary = read('src/components/ledger/RevenueSummary.tsx');
  assert.match(summary, /import \{ ReportExportMenu, type ReportExportKind \} from "\.\/ReportExportMenu";/);
  assert.equal(summary.split('<ReportExportMenu').length - 1, 1, 'one export control');
  assert.match(summary, /<ReportExportMenu onExport=\{exportReport\} busy=\{exporting\} disabled=\{exportLoading \|\| nothingToExport\} label="Export Revenue & Profit" \/>/);
  // Disabled while anything the report reads is loading, and when there is nothing to export (as the Outstanding tab).
  assert.match(summary, /const exportLoading = revenueLoading \|\| disbursementLoading \|\| invoicesLoading \|\| payrollLoading \|\| sentLegsLoading \|\| incomingTransfersLoading \|\| usageLoading;/);
  assert.match(summary, /const nothingToExport = revenueSources\.length === 0 && expenseRows\.length === 0 && profitByFile\.files\.length === 0;/);
  // The shared writers and download, loaded only when an export is asked for.
  assert.match(summary, /const \{ reportTablesPdf, reportTablesXlsx, reportFileName, PDF_MIME, XLSX_MIME \} = await import\("@\/lib\/payments\/recipientReportExport"\);/);
  assert.match(summary, /const \{ downloadReportFile \} = await import\("@\/lib\/depositedChecksExport"\);/);
  assert.match(summary, /const \{ revenueProfitReportHeader, revenueProfitTables \} = await import\("@\/lib\/payments\/revenueProfitExport"\);/);
  assert.doesNotMatch(summary, /from "@\/lib\/payments\/(recipientReportExport|revenueProfitExport)"/);
  assert.doesNotMatch(summary, /from "(exceljs|jspdf)"/);
  // Company, the period shown, the as-of date and the file name (the period is part of both).
  assert.match(summary, /const header = \{ companyName: tenant\?\.name \?\? "", asOfLabel: `\$\{periodLabel\(period\)\} · As of \$\{format\(now, "MM\/dd\/yyyy"\)\}` \};/);
  assert.match(summary, /reportFileName\(\["revenue-profit", periodLabel\(period\)\.toLowerCase\(\)\.replace\(\/\\s\+\/g, "-"\), format\(now, "yyyy-MM-dd"\)\], kind\)/);
  assert.equal(reportFileName(['revenue-profit', 'q4-2026', '2026-12-02'], 'pdf'), 'revenue-profit-q4-2026-2026-12-02.pdf');
  assert.match(summary, /if \(kind === "pdf"\) await downloadReportFile\(reportTablesPdf\(tables, report\), name, PDF_MIME\);\n\s+else await downloadReportFile\(await reportTablesXlsx\(tables, report\.title\), name, XLSX_MIME\);/);
  // The whole report from what the screen shows, whichever tile is open: the export never reads `view`.
  const body = summary.slice(summary.indexOf('const exportReport = async'), summary.indexOf('const exportLoading'));
  assert.match(body, /parts,\n\s+revenueSources,\n\s+expenseRows,\n\s+profit: profitByFile,\n\s+formatCarrier: displayCase,/);
  assert.doesNotMatch(body, /\bview\b/);
  // The parts are the ones the tiles show (revenueParts of the period shown).
  const totalsLib = read('src/lib/payments/revenueTotals.ts');
  for (const part of ['depositedChecksCents', 'paidInvoicesCents', 'partnerPaymentsCents', 'settledDisbursementsCents', 'paymentsSentCents', 'payrollCents', 'usageFeesCents']) {
    assert.match(totalsLib, new RegExp(`${part}: `), part);
  }
  assert.match(body, /toast\(\{ title: "Export failed", description: e instanceof Error \? e\.message : String\(e\), variant: "destructive" \}\);/);
  // Shown above the tiles, also while the page is loading (disabled then); right aligned at any width.
  assert.equal(summary.split('{exportBar}').length - 1, 2);
  assert.match(summary, /<div className="flex flex-wrap items-end justify-between gap-3" data-revenue-export>/);
  // No new dependency, and the Outstanding export still uses the same menu and writers.
  const pkg = JSON.parse(read('package.json'));
  assert.ok(pkg.dependencies.exceljs && pkg.dependencies.jspdf);
  assert.ok(!pkg.dependencies.xlsx);
  const panel = read('src/components/checks/OutstandingClaimsPanel.tsx');
  assert.match(panel, /<ReportExportMenu onExport=\{exportShown\}/);
});
