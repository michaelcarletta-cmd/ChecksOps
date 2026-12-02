/**
 * Revenue & Profit: what the page counts, limited to a period, and the year-by-year comparison.
 *
 * `revenueInputsInPeriod` keeps, of everything the page reads, the items dated inside the period.
 * Each item uses the date its row shows:
 * - a deposited check: deposited_at;
 * - a paid invoice: its `at`;
 * - a settled disbursement: settled_at, else created_at;
 * - a payroll run: created_at;
 * - a usage fee: billed_at;
 * - a payment sent or received: the latest date of its legs (completed, else submitted, else
 *   created). The legs of one payment are kept or dropped together, so a payment is never split
 *   across two periods.
 * `revenueParts` adds up the kept items into the parts of the two tiles in integer cents, with the
 * same rules as the lists, so the tiles, the lists and the export agree.
 *
 * Pure: no data access.
 */

import { toCents } from "./fileProfit.ts";
import { payrollExpenseTotal, type PayrollRun } from "./payrollRows.ts";
import { revenueProfitTotals, type RevenueProfitParts, type RevenueProfitTotals } from "./revenueProfitParts.ts";
import { inPeriod, periodInYear, periodLabel, percentChange, type RevenuePeriod } from "./revenuePeriods.ts";
import {
  incomingRevenueTotal,
  incomingRowGroupKey,
  isPaidSendLeg,
  sendExpenseTotal,
  sendLegGroupKey,
  transferLegAt,
  type IncomingTransferRow,
  type SendLeg,
} from "./transferFinanceRows.ts";
import { usageFeeExpenseTotal, type UsageFeeEvent } from "./usageFeeRows.ts";

type DatedCheck = { amount?: number | string | null; deposited_at?: string | null };
type DatedInvoice = { amountCents: number; at?: string | null };
type DatedSplit = { amount?: number | string | null; status?: string | null; settled_at?: string | null; created_at?: string | null };

export type RevenueInputs<
  C extends DatedCheck = DatedCheck,
  I extends DatedInvoice = DatedInvoice,
  S extends DatedSplit = DatedSplit,
> = {
  checks?: C[] | null;
  paidInvoices?: I[] | null;
  incomingTransfers?: IncomingTransferRow[] | null;
  splits?: S[] | null;
  payrollRuns?: PayrollRun[] | null;
  sentLegs?: SendLeg[] | null;
  usageEvents?: UsageFeeEvent[] | null;
};

const time = (at: string | null | undefined): number => {
  if (!at) return 0;
  const t = new Date(at).getTime();
  return Number.isFinite(t) ? t : 0;
};

/** The latest date of each group, as the payment rows compute it. */
function groupDates<T>(items: T[], keyOf: (item: T) => string | null, atOf: (item: T) => string | null): Map<string, string | null> {
  const dates = new Map<string, string | null>();
  for (const item of items) {
    const key = keyOf(item);
    if (key === null) continue;
    const at = atOf(item);
    const current = dates.get(key) ?? null;
    dates.set(key, time(at) > time(current) ? at : current);
  }
  return dates;
}

const splitAt = (split: DatedSplit): string | null => split.settled_at ?? split.created_at ?? null;

/** The date of every item the page counts (for the list of years to offer). */
export function revenueActivityDates(inputs: RevenueInputs): Array<string | null> {
  return [
    ...(inputs.checks ?? []).map((check) => check.deposited_at ?? null),
    ...(inputs.paidInvoices ?? []).map((invoice) => invoice.at ?? null),
    ...(inputs.incomingTransfers ?? []).map((row) => transferLegAt(row)),
    ...(inputs.splits ?? []).map(splitAt),
    ...(inputs.payrollRuns ?? []).map((run) => run.created_at ?? null),
    ...(inputs.sentLegs ?? []).map((leg) => transferLegAt(leg)),
    ...(inputs.usageEvents ?? []).map((event) => event.billed_at ?? null),
  ];
}

/** The inputs dated inside the period; all time returns them unchanged. */
export function revenueInputsInPeriod<C extends DatedCheck, I extends DatedInvoice, S extends DatedSplit>(
  inputs: RevenueInputs<C, I, S>,
  period: RevenuePeriod,
): RevenueInputs<C, I, S> {
  if (period.kind === "all") return inputs;
  const sentLegs = inputs.sentLegs ?? [];
  // Only the legs a payment is made of date it; a leg that is not counted never moves its date.
  const sendDates = groupDates<SendLeg>(sentLegs, (leg) => (isPaidSendLeg(leg) ? sendLegGroupKey(leg) : null), (leg) => transferLegAt(leg));
  const incoming = (inputs.incomingTransfers ?? []).filter((row) => !!row?.id);
  const incomingDates = groupDates<IncomingTransferRow>(incoming, incomingRowGroupKey, (row) => transferLegAt(row));
  return {
    checks: (inputs.checks ?? []).filter((check) => inPeriod(check.deposited_at, period)),
    paidInvoices: (inputs.paidInvoices ?? []).filter((invoice) => inPeriod(invoice.at, period)),
    incomingTransfers: incoming.filter((row) => inPeriod(incomingDates.get(incomingRowGroupKey(row)), period)),
    splits: (inputs.splits ?? []).filter((split) => inPeriod(splitAt(split), period)),
    payrollRuns: (inputs.payrollRuns ?? []).filter((run) => inPeriod(run.created_at, period)),
    sentLegs: sentLegs.filter((leg) => isPaidSendLeg(leg) && inPeriod(sendDates.get(sendLegGroupKey(leg)), period)),
    usageEvents: (inputs.usageEvents ?? []).filter((event) => inPeriod(event.billed_at, period)),
  };
}

/** The parts of the two tiles, in integer cents, from the inputs given. */
export function revenueParts(inputs: RevenueInputs): RevenueProfitParts {
  const sends = sendExpenseTotal(inputs.sentLegs);
  const usage = usageFeeExpenseTotal(inputs.usageEvents);
  return {
    depositedChecksCents: (inputs.checks ?? []).reduce((sum, check) => sum + toCents(check.amount), 0),
    paidInvoicesCents: (inputs.paidInvoices ?? []).reduce((sum, invoice) => sum + (Math.round(Number(invoice.amountCents)) || 0), 0),
    partnerPaymentsCents: toCents(incomingRevenueTotal(inputs.incomingTransfers).total),
    settledDisbursementsCents: (inputs.splits ?? []).reduce(
      (sum, split) => (String(split.status ?? "").toLowerCase() === "settled" ? sum + toCents(split.amount) : sum),
      0,
    ),
    paymentsSentCents: toCents(sends.total),
    paymentsSentCount: sends.count,
    payrollCents: toCents(payrollExpenseTotal(inputs.payrollRuns).total),
    usageFeesCents: usage.totalCents,
    usageFeeCount: usage.count,
  };
}

export type YearComparisonRow = RevenueProfitTotals & {
  year: number;
  /** The period this row adds up, e.g. "Q4 2025". */
  label: string;
  /** True for the period the page is showing. */
  selected: boolean;
  /** Net Profit against the row of the year before, as a percentage; null when that row's profit is 0 or there is none. */
  profitChangePct: number | null;
  /** Total Received against the row of the year before. */
  receivedChangePct: number | null;
};

/**
 * The same period in each of `years` (the chosen month, quarter or year; for all time, each whole
 * year), newest first. A row is compared with the next one when that one is the year before.
 */
export function yearComparison(inputs: RevenueInputs, period: RevenuePeriod, years: number[]): YearComparisonRow[] {
  const ordered = [...new Set(years)].sort((a, b) => b - a);
  const base: RevenuePeriod = period.kind === "all" ? { kind: "year", year: ordered[0] ?? 0 } : period;
  const rows = ordered.map((year) => {
    const yearPeriod = periodInYear(base, year);
    return {
      year,
      label: periodLabel(yearPeriod),
      selected: period.kind !== "all" && period.year === year,
      ...revenueProfitTotals(revenueParts(revenueInputsInPeriod(inputs, yearPeriod))),
    };
  });
  return rows.map((row, index) => {
    const before = rows[index + 1];
    const adjacent = !!before && before.year === row.year - 1;
    return {
      ...row,
      profitChangePct: adjacent ? percentChange(row.netProfitCents, before.netProfitCents) : null,
      receivedChangePct: adjacent ? percentChange(row.totalReceivedCents, before.totalReceivedCents) : null,
    };
  });
}
