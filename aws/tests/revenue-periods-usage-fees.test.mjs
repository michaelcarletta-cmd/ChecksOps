/**
 * Owner request 2026-12-02: "Remove Payroll speed fees from Expenses in Revenue and Profit. I do
 * want to add Usage fees to revenue and profit. I also want to be able to filter revenue and
 * profit by month, quarter, year and be able to compare to previous years." And the Usage page's
 * "failed deposits" count ran outside its card. Fixtures only.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import {
  ALL_TIME,
  availableYears,
  inPeriod,
  percentChange,
  percentChangeLabel,
  periodBounds,
  periodInYear,
  periodLabel,
  periodOfKind,
  quarterOfMonth,
} from '../../src/lib/payments/revenuePeriods.ts';
import { revenueActivityDates, revenueInputsInPeriod, revenueParts, yearComparison } from '../../src/lib/payments/revenueTotals.ts';
import { revenueProfitTotals } from '../../src/lib/payments/revenueProfitParts.ts';
import {
  USAGE_FEES_LABEL,
  USAGE_FEES_RANGE,
  USAGE_FEES_RPC,
  isChargedUsageFee,
  usageFeeCents,
  usageFeeEvents,
  usageFeeExpenseRows,
  usageFeeExpenseTotal,
} from '../../src/lib/payments/usageFeeRows.ts';
import { revenueExpenseRows } from '../../src/lib/payments/revenueExpenseRows.ts';
import { incomingRevenueRows, sendExpenseRows } from '../../src/lib/payments/transferFinanceRows.ts';

const read = (file) => fs.readFileSync(new URL(`../../${file}`, import.meta.url), 'utf8');
// Local noon, so a date stays in its month whatever the runner's time zone is.
const at = (year, month, day) => new Date(year, month - 1, day, 12).toISOString();

test('periods: bounds, labels and membership for a month, a quarter and a year', () => {
  assert.equal(periodBounds(ALL_TIME), null);
  const december = { kind: 'month', year: 2026, month: 12 };
  assert.deepEqual(periodBounds(december), { start: new Date(2026, 11, 1), end: new Date(2027, 0, 1) });
  assert.deepEqual(periodBounds({ kind: 'quarter', year: 2026, quarter: 4 }), { start: new Date(2026, 9, 1), end: new Date(2027, 0, 1) });
  assert.deepEqual(periodBounds({ kind: 'quarter', year: 2026, quarter: 1 }), { start: new Date(2026, 0, 1), end: new Date(2026, 3, 1) });
  assert.deepEqual(periodBounds({ kind: 'year', year: 2025 }), { start: new Date(2025, 0, 1), end: new Date(2026, 0, 1) });
  assert.deepEqual(
    [ALL_TIME, { kind: 'year', year: 2026 }, { kind: 'quarter', year: 2026, quarter: 4 }, december].map(periodLabel),
    ['All time', '2026', 'Q4 2026', 'December 2026'],
  );
  // The first instant is in, the next period's first instant is not.
  assert.equal(inPeriod(new Date(2026, 11, 1).toISOString(), december), true);
  assert.equal(inPeriod(new Date(2027, 0, 1).toISOString(), december), false);
  assert.equal(inPeriod(new Date(2026, 10, 30, 23, 59, 59).toISOString(), december), false);
  assert.equal(inPeriod(at(2026, 11, 15), { kind: 'quarter', year: 2026, quarter: 4 }), true);
  assert.equal(inPeriod(at(2026, 9, 30), { kind: 'quarter', year: 2026, quarter: 4 }), false);
  assert.equal(inPeriod(at(2025, 6, 1), { kind: 'year', year: 2025 }), true);
  // No date, or one that cannot be read: only in all time.
  for (const value of [null, undefined, '', 'not a date']) {
    assert.equal(inPeriod(value, december), false, String(value));
    assert.equal(inPeriod(value, ALL_TIME), true, String(value));
  }
  assert.deepEqual([1, 3, 4, 6, 7, 9, 10, 12].map(quarterOfMonth), [1, 1, 2, 2, 3, 3, 4, 4]);
});

test('periods: changing the kind keeps the year and month, and the same period can be read in another year', () => {
  const now = new Date(2026, 11, 2, 12);
  assert.deepEqual(periodOfKind('month', ALL_TIME, now), { kind: 'month', year: 2026, month: 12 });
  assert.deepEqual(periodOfKind('quarter', ALL_TIME, now), { kind: 'quarter', year: 2026, quarter: 4 });
  assert.deepEqual(periodOfKind('year', ALL_TIME, now), { kind: 'year', year: 2026 });
  assert.deepEqual(periodOfKind('quarter', { kind: 'month', year: 2025, month: 5 }, now), { kind: 'quarter', year: 2025, quarter: 2 });
  assert.deepEqual(periodOfKind('month', { kind: 'quarter', year: 2025, quarter: 3 }, now), { kind: 'month', year: 2025, month: 7 });
  assert.deepEqual(periodOfKind('year', { kind: 'month', year: 2024, month: 2 }, now), { kind: 'year', year: 2024 });
  assert.deepEqual(periodOfKind('all', { kind: 'year', year: 2024 }, now), ALL_TIME);
  assert.deepEqual(periodInYear({ kind: 'quarter', year: 2026, quarter: 4 }, 2024), { kind: 'quarter', year: 2024, quarter: 4 });
  assert.deepEqual(periodInYear(ALL_TIME, 2024), ALL_TIME);
  // Every year from the earliest dated item to this year, newest first; undated items are ignored.
  assert.deepEqual(availableYears([at(2024, 3, 1), null, 'x', at(2026, 1, 5)], now), [2026, 2025, 2024]);
  assert.deepEqual(availableYears([], now), [2026]);
  assert.deepEqual([percentChange(150, 100), percentChange(50, 100), percentChange(100, -50), percentChange(5, 0)], [50, -50, 300, null]);
  assert.deepEqual([50, -12.34, 0, null].map(percentChangeLabel), ['+50.0%', '-12.3%', '0.0%', '—']);
});

test('usage fees: the charged events of the Usage page, never a voided or a $0 one', () => {
  assert.equal(USAGE_FEES_RPC, 'get_tenant_check_usage');
  assert.equal(USAGE_FEES_LABEL, 'Usage fees');
  assert.ok(new Date(USAGE_FEES_RANGE.start) < new Date(2001, 0, 1) && new Date(USAGE_FEES_RANGE.end) > new Date(2099, 0, 1));
  const events = [
    { id: 'u1', event_type: 'check_processing', unit_price_cents: 400, status: 'billed', billed_at: at(2026, 11, 3), check_number: '55501', payee_name: 'Maria Lopez' },
    { id: 'u2', event_type: 'moov_same_day', unit_price_cents: '100', status: 'pending', billed_at: at(2026, 11, 4) },
    { id: 'u3', event_type: 'invoice_sent', unit_price_cents: 30, status: 'billed', billed_at: at(2026, 11, 5) },
    { id: 'u4', event_type: 'failed_deposit', unit_price_cents: 2500, status: 'billed', billed_at: at(2026, 11, 6) },
    { id: 'm1', event_type: 'mortgage_handling', unit_price_cents: 1000, status: 'billed', billed_at: at(2026, 11, 7), mortgage_company: 'Big Bank', loan_number: '778899' },
    { id: 'v1', event_type: 'check_processing', unit_price_cents: 400, status: 'VOIDED', billed_at: at(2026, 11, 8) },
    { id: 'z1', event_type: 'check_processing', unit_price_cents: 0, status: 'billed', billed_at: at(2026, 11, 9) },
    { id: 'n1', event_type: 'check_processing', unit_price_cents: 'abc', status: 'billed', billed_at: at(2026, 11, 9) },
  ];
  assert.deepEqual(events.map(isChargedUsageFee), [true, true, true, true, true, false, false, false]);
  assert.equal(isChargedUsageFee(null), false);
  assert.deepEqual([usageFeeCents({ unit_price_cents: '100' }), usageFeeCents({ unit_price_cents: null }), usageFeeCents(null)], [100, 0, 0]);
  assert.deepEqual(usageFeeExpenseTotal(events), { totalCents: 400 + 100 + 30 + 2500 + 1000, count: 5 });
  assert.deepEqual(usageFeeExpenseTotal(null), { totalCents: 0, count: 0 });
  // One row for each kind of fee in each month, with the number of charges; the Usage page lists each charge.
  const more = [
    ...events,
    { id: 'u5', event_type: 'check_processing', unit_price_cents: 400, status: 'billed', billed_at: at(2026, 11, 20) },
    { id: 'u6', event_type: 'check_processing', unit_price_cents: 350, status: 'billed', billed_at: at(2026, 10, 30) },
    { id: 'u7', event_type: 'check_processing', unit_price_cents: 400, status: 'billed', billed_at: null },
  ];
  const rows = usageFeeExpenseRows(more);
  assert.deepEqual(rows.map((r) => [r.key, r.kind, r.title, r.subtitle, r.reference, r.amount, r.status]), [
    ['usage-fee-2026-11|Check processing', 'usage_fee', 'Check processing', 'Usage fee · 2 charges · November 2026', 'Usage fee', 8, 'Billed'],
    ['usage-fee-2026-11|Same-day payment', 'usage_fee', 'Same-day payment', 'Usage fee · 1 charge · November 2026', 'Usage fee', 1, 'Billed'],
    ['usage-fee-2026-11|Invoice sent', 'usage_fee', 'Invoice sent', 'Usage fee · 1 charge · November 2026', 'Usage fee', 0.3, 'Billed'],
    ['usage-fee-2026-11|Failed deposit', 'usage_fee', 'Failed deposit', 'Usage fee · 1 charge · November 2026', 'Usage fee', 25, 'Billed'],
    ['usage-fee-2026-11|Mortgage handling', 'usage_fee', 'Mortgage handling', 'Usage fee · 1 charge · November 2026', 'Usage fee', 10, 'Billed'],
    ['usage-fee-2026-10|Check processing', 'usage_fee', 'Check processing', 'Usage fee · 1 charge · October 2026', 'Usage fee', 3.5, 'Billed'],
    ['usage-fee-undated|Check processing', 'usage_fee', 'Check processing', 'Usage fee · 1 charge', 'Usage fee', 4, 'Billed'],
  ]);
  // A row is dated by its latest charge; an undated charge has no date.
  assert.deepEqual([rows[0].at, rows[5].at, rows[6].at], [at(2026, 11, 20), at(2026, 10, 30), null]);
  assert.equal(rows.reduce((sum, r) => sum + Math.round(r.amount * 100), 0), usageFeeExpenseTotal(more).totalCents);
  // No label names a payment provider.
  assert.equal(rows.some((r) => /moov|checkalt/i.test(`${r.title} ${r.subtitle} ${r.reference}`)), false);
  // The read's answer: its `events` array, anything else is no fees.
  assert.deepEqual(usageFeeEvents({ count: 2, events }), events);
  for (const answer of [null, undefined, {}, { events: 'x' }, []]) assert.deepEqual(usageFeeEvents(answer), []);
});

// Two years of activity. 2026: Q4 has a November and a December; 2025: one November.
const leg = (id, hash, extra = {}) => ({
  id, check_id: null, leg_role: 'send_wallet', status: 'completed', amount_cents: 10000,
  provider_metadata: { request_hash: hash, recipient_index: 0, recipient_name: 'Partner Co' }, ...extra,
});
const ALL = {
  checks: [
    { id: 'c1', amount: '1000.10', deposited_at: at(2026, 11, 10) },
    { id: 'c2', amount: 500, deposited_at: at(2026, 12, 1) },
    { id: 'c3', amount: 300, deposited_at: at(2026, 3, 15) },
    { id: 'c4', amount: 2000, deposited_at: at(2025, 11, 20) },
    { id: 'c5', amount: 50, deposited_at: null },
  ],
  paidInvoices: [
    { id: 'i1', amountCents: 12345, at: at(2026, 11, 12) },
    { id: 'i2', amountCents: 5000, at: at(2025, 11, 12) },
  ],
  incomingTransfers: [
    { id: 'in1', amount_cents: 7000, status: 'completed', sender_tenant_id: 's1', check_id: 'x1', created_at: at(2026, 11, 14) },
    { id: 'in2', amount_cents: 900, status: 'returned', sender_tenant_id: 's1', check_id: 'x2', created_at: at(2026, 11, 14) },
  ],
  splits: [
    { id: 's1', amount: 400, status: 'settled', settled_at: at(2026, 11, 20), created_at: at(2026, 10, 30) },
    { id: 's2', amount: 100, status: 'settled', settled_at: null, created_at: at(2026, 12, 1) },
    { id: 's3', amount: 800, status: 'settled', settled_at: at(2025, 11, 21), created_at: at(2025, 11, 20) },
    { id: 's4', amount: 999, status: 'pending', settled_at: at(2026, 11, 21), created_at: at(2026, 11, 20) },
  ],
  payrollRuns: [
    { id: 'r1', status: 'completed', amount: 250, speed: 'same_day', created_at: at(2026, 11, 25), memo: null },
    { id: 'r2', status: 'submitted', amount: 150, speed: 'next_day', created_at: at(2025, 11, 25), memo: null },
    { id: 'r3', status: 'failed', amount: 999, speed: 'same_day', created_at: at(2026, 11, 26), memo: null },
  ],
  sentLegs: [
    // One payment in two legs: created in November, the bank part completed in December.
    leg('l1', 'h1', { created_at: at(2026, 11, 30) }),
    leg('l2', 'h1', { leg_role: 'send_bank', amount_cents: 2500, created_at: at(2026, 11, 30), completed_at: at(2026, 12, 1) }),
    leg('l3', 'h3', { amount_cents: 600, created_at: at(2026, 11, 5) }),
    // A payroll leg and a failed leg are never a payment sent.
    leg('l4', 'h4', { created_at: at(2026, 11, 6), provider_metadata: { request_hash: 'h4', recipient_index: 0, purpose: 'payroll' } }),
    leg('l5', 'h5', { status: 'failed', created_at: at(2026, 11, 7) }),
  ],
  usageEvents: [
    { id: 'u1', event_type: 'check_processing', unit_price_cents: 400, status: 'billed', billed_at: at(2026, 11, 10) },
    { id: 'u2', event_type: 'check_processing', unit_price_cents: 400, status: 'billed', billed_at: at(2026, 12, 1) },
    { id: 'u3', event_type: 'check_processing', unit_price_cents: 350, status: 'billed', billed_at: at(2025, 11, 20) },
    { id: 'u4', event_type: 'check_processing', unit_price_cents: 400, status: 'voided', billed_at: at(2026, 11, 11) },
  ],
};
const NOVEMBER = { kind: 'month', year: 2026, month: 11 };
const DECEMBER = { kind: 'month', year: 2026, month: 12 };
const totalsFor = (period) => revenueProfitTotals(revenueParts(revenueInputsInPeriod(ALL, period)));

test('a period keeps only what is dated inside it, each item by the date its row shows', () => {
  assert.equal(revenueInputsInPeriod(ALL, ALL_TIME), ALL, 'all time is the inputs unchanged');
  const nov = revenueInputsInPeriod(ALL, NOVEMBER);
  assert.deepEqual(nov.checks.map((c) => c.id), ['c1']);
  assert.deepEqual(nov.paidInvoices.map((i) => i.id), ['i1']);
  assert.deepEqual(nov.incomingTransfers.map((r) => r.id), ['in1', 'in2']);
  // A split dates by settled_at, else created_at: s1 settled in November, s2 created in December.
  assert.deepEqual(nov.splits.map((s) => s.id), ['s1', 's4']);
  assert.deepEqual(nov.payrollRuns.map((r) => r.id), ['r1', 'r3']);
  // The two-leg payment completed in December: both legs move there together.
  assert.deepEqual(nov.sentLegs.map((l) => l.id), ['l3']);
  assert.deepEqual(revenueInputsInPeriod(ALL, DECEMBER).sentLegs.map((l) => l.id), ['l1', 'l2']);
  assert.deepEqual(nov.usageEvents.map((e) => e.id), ['u1', 'u4']);
  // The rows of the period are the rows of all time that are dated inside it.
  const rowsIn = (inputs) => [
    ...revenueExpenseRows({ splits: inputs.splits, payrollRuns: inputs.payrollRuns }),
    ...sendExpenseRows(inputs.sentLegs),
    ...usageFeeExpenseRows(inputs.usageEvents),
    ...incomingRevenueRows(inputs.incomingTransfers),
  ].map((r) => r.key).sort();
  for (const period of [NOVEMBER, DECEMBER, { kind: 'quarter', year: 2026, quarter: 4 }, { kind: 'year', year: 2025 }]) {
    const expected = [
      ...revenueExpenseRows({ splits: ALL.splits, payrollRuns: ALL.payrollRuns }),
      ...sendExpenseRows(ALL.sentLegs),
      ...usageFeeExpenseRows(ALL.usageEvents),
      ...incomingRevenueRows(ALL.incomingTransfers),
    ].filter((r) => inPeriod(r.at, period)).map((r) => r.key).sort();
    assert.deepEqual(rowsIn(revenueInputsInPeriod(ALL, period)), expected, periodLabel(period));
  }
  // An undated check is only in all time.
  assert.equal(revenueActivityDates(ALL).filter((d) => d === null).length, 1);
  assert.equal([NOVEMBER, DECEMBER, { kind: 'year', year: 2026 }, { kind: 'year', year: 2025 }].some((p) => revenueInputsInPeriod(ALL, p).checks.some((c) => c.id === 'c5')), false);
});

test('the parts of a period: usage fees are an expense, a payroll speed adds nothing', () => {
  const nov = revenueParts(revenueInputsInPeriod(ALL, NOVEMBER));
  assert.deepEqual(nov, {
    depositedChecksCents: 100010,
    paidInvoicesCents: 12345,
    partnerPaymentsCents: 7000, // the returned payment is never income
    settledDisbursementsCents: 40000, // the pending split is not paid
    paymentsSentCents: 600,
    paymentsSentCount: 1,
    payrollCents: 25000, // the paid run alone: its same-day speed adds no fee
    usageFeesCents: 400, // the voided charge is left out
    usageFeeCount: 1,
  });
  assert.deepEqual(revenueProfitTotals(nov), {
    totalReceivedCents: 119355,
    totalPaidCents: 66000,
    netProfitCents: 53355,
    marginPct: (53355 / 119355) * 100,
  });
  // Months add up to their quarter, and the years plus the undated check to all time.
  const q4 = totalsFor({ kind: 'quarter', year: 2026, quarter: 4 });
  const october = totalsFor({ kind: 'month', year: 2026, month: 10 });
  const december = totalsFor(DECEMBER);
  for (const key of ['totalReceivedCents', 'totalPaidCents', 'netProfitCents']) {
    assert.equal(october[key] + revenueProfitTotals(nov)[key] + december[key], q4[key], key);
  }
  assert.equal(december.totalPaidCents, 10000 + 12500 + 400, 'the December split, the two-leg payment and one usage fee');
  const all = totalsFor(ALL_TIME);
  assert.equal(totalsFor({ kind: 'year', year: 2026 }).totalReceivedCents + totalsFor({ kind: 'year', year: 2025 }).totalReceivedCents + 5000, all.totalReceivedCents);
  assert.equal(totalsFor({ kind: 'year', year: 2026 }).totalPaidCents + totalsFor({ kind: 'year', year: 2025 }).totalPaidCents, all.totalPaidCents);
  assert.deepEqual(revenueParts({}), {
    depositedChecksCents: 0, paidInvoicesCents: 0, partnerPaymentsCents: 0, settledDisbursementsCents: 0,
    paymentsSentCents: 0, paymentsSentCount: 0, payrollCents: 0, usageFeesCents: 0, usageFeeCount: 0,
  });
});

test('compare with previous years: the same period in each year, newest first, with the change in profit', () => {
  const rows = yearComparison(ALL, NOVEMBER, [2026, 2025, 2024]);
  assert.deepEqual(rows.map((r) => [r.year, r.label, r.selected]), [[2026, 'November 2026', true], [2025, 'November 2025', false], [2024, 'November 2024', false]]);
  assert.deepEqual(rows.map((r) => r.netProfitCents), [53355, 200000 + 5000 - 80000 - 15000 - 350, 0]);
  // Each row is its own period's totals.
  for (const row of rows) assert.deepEqual(
    [row.totalReceivedCents, row.totalPaidCents, row.netProfitCents],
    Object.values(totalsFor({ kind: 'month', year: row.year, month: 11 })).slice(0, 3),
  );
  assert.equal(rows[0].profitChangePct, percentChange(53355, 109650));
  assert.equal(rows[0].receivedChangePct, percentChange(119355, 205000));
  assert.equal(rows[1].profitChangePct, null, 'nothing in November 2024 to compare with');
  assert.equal(rows[2].profitChangePct, null, 'no earlier year in the list');
  // A gap in the list is never read as "the year before".
  assert.equal(yearComparison(ALL, NOVEMBER, [2026, 2024])[0].profitChangePct, null);
  // A quarter and a year compare the same way; the order given does not matter.
  assert.deepEqual(yearComparison(ALL, { kind: 'quarter', year: 2025, quarter: 4 }, [2025, 2026]).map((r) => [r.label, r.selected]), [['Q4 2026', false], ['Q4 2025', true]]);
  // All time: each whole year, none of them the selected period.
  const byYear = yearComparison(ALL, ALL_TIME, [2026, 2025]);
  assert.deepEqual(byYear.map((r) => [r.label, r.selected]), [['2026', false], ['2025', false]]);
  assert.equal(byYear[0].netProfitCents, totalsFor({ kind: 'year', year: 2026 }).netProfitCents);
  assert.equal(byYear[0].profitChangePct, percentChange(byYear[0].netProfitCents, byYear[1].netProfitCents));
  assert.deepEqual(yearComparison(ALL, NOVEMBER, []), []);
});

test('Revenue & Profit: a period filter, usage fees in Total Paid, the year comparison, and no payroll speed fees', () => {
  const page = read('src/components/ledger/RevenueSummary.tsx');
  assert.match(page, /const \[period, setPeriod\] = useState<RevenuePeriod>\(ALL_TIME\);/);
  assert.match(page, /const shown = useMemo\(\(\) => revenueInputsInPeriod\(allInputs, period\), \[allInputs, period\]\);/);
  for (const label of ['aria-label="Period type"', 'aria-label="Quarter"', 'aria-label="Month"', 'aria-label="Year"']) assert.ok(page.includes(label), label);
  assert.match(page, /REVENUE_PERIOD_KINDS\.map\(/);
  // The fees are read once, for every month, with the read the Usage page uses.
  assert.match(page, /supabase\.rpc\(USAGE_FEES_RPC, \{\s*_tenant_id: tenant!\.id,\s*_month_start: USAGE_FEES_RANGE\.start,\s*_month_end: USAGE_FEES_RANGE\.end,\s*\}\)/);
  assert.match(page, /\.\.\.usageFeeExpenseRows\(shown\.usageEvents\),/);
  assert.match(page, /\{USAGE_FEES_LABEL\} \(\{parts\.usageFeeCount \?\? 0\}\)/);
  // A failed read of the fees is said, never shown as $0 of fees.
  assert.match(page, /usageFailed && \(\s*<p[^>]*role="status">Usage fees could not be loaded and are not included\.<\/p>/);
  assert.match(page, /const comparison = useMemo\(\(\) => yearComparison\(allInputs, period, years\), \[allInputs, period, years\]\);/);
  assert.match(page, /data-year-comparison/);
  assert.match(page, /comparison\.map\(\(row\) => \(/);
  assert.match(page, /percentChangeLabel\(row\.profitChangePct\)/);
  assert.doesNotMatch(page, /SpeedFee|payrollSpeedFees|speed fee/i);
  // The libs are pure.
  for (const file of ['revenuePeriods', 'revenueTotals', 'revenueProfitParts', 'usageFeeRows']) {
    assert.doesNotMatch(read(`src/lib/payments/${file}.ts`), /from "react"|supabase|@\/|new Date\(\)|Date\.now\(/, file);
  }
});

test('Usage page: the failed deposits count stays inside its card', () => {
  const usage = read('src/components/billing/TenantUsageTracker.tsx');
  const card = usage.slice(usage.indexOf('Invoices & Failed Deposits'), usage.indexOf('Estimated fees', usage.indexOf('Invoices & Failed Deposits')));
  // The two counts wrap: each number stays with its label, and the second goes under the first on a narrow card.
  assert.match(card, /<div className="flex flex-wrap items-baseline gap-x-4 gap-y-1">/);
  assert.match(card, /<div className="flex items-baseline gap-2">\s*<span className="text-3xl font-bold">\{invoiceFeeRows\.length\}<\/span>\s*<span className="text-xs text-muted-foreground whitespace-nowrap">invoices sent<\/span>\s*<\/div>/);
  assert.match(card, /<div className="flex items-baseline gap-2">\s*<span className="text-3xl font-bold">\{failedDepositRows\.length\}<\/span>\s*<span className="text-xs text-muted-foreground whitespace-nowrap">failed deposits<\/span>\s*<\/div>/);
  assert.doesNotMatch(card, /ml-2/);
});
