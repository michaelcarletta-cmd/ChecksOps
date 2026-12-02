/**
 * Revenue & Profit as Excel and PDF (owner 2026-12-02: "I want to be able to export revenue and
 * profit in PDF and xls").
 *
 * The whole report, whichever tile is open, as five tables in this order:
 *  1. Summary: Total Received and Total Paid with their parts, Net Profit and the margin;
 *  2. Revenue Sources: the rows behind Total Received;
 *  3. Disbursements and 4. Payroll: the rows behind Total Paid in the two sections of the Total
 *     Paid view (outgoingSections), each with its subtotal, then Total Paid;
 *  5. Profit by File: one row per claim check file (fileProfit), the files subtotal, the money tied
 *     to no file and Net Profit.
 * The tables go to the shared writers (recipientReportExport.ts): reportTablesXlsx, one sheet per
 * table with amounts as numbers in currency format, and reportTablesPdf, one after the other.
 *
 * Every total is a sum of integer cents over the same rows and parts the tiles count, so the
 * export equals the screen: Total Received = its three parts = the Revenue Sources rows; Total
 * Paid = its four parts = Disbursements + Payroll; Net Profit = Total Received - Total Paid = the
 * files plus the lines tied to no file.
 *
 * Pure: no data access.
 */
import { format } from "date-fns";
import { PAYROLL_SOURCE_LABEL } from "./payrollRows.ts";
import { PAYROLL_SPEED_FEES_LABEL } from "./payrollSpeedFees.ts";
import { fileProfitLabel, outgoingSections, toCents, type FileProfitResult } from "./fileProfit.ts";
import type { RevenueExpenseRow } from "./revenueExpenseRows.ts";
import type { ReportCell, ReportColumn, ReportTable } from "./recipientReportExport.ts";

export const REVENUE_PROFIT_REPORT_TITLE = "Revenue & Profit";
/** The sections (Excel sheets, PDF headings) in the order they are written. */
export const REVENUE_PROFIT_SECTIONS = ["Summary", "Revenue Sources", "Disbursements", "Payroll", "Profit by File"] as const;

/** A Revenue Sources row as the screen lists it. */
export type RevenueSourceRow = {
  at: string | null;
  title: string;
  subtitle?: string | null;
  reference: string;
  /** Dollars, positive. */
  amount: number;
  status: string;
};

/** The parts of the two tiles, in integer cents. */
export type RevenueProfitParts = {
  depositedChecksCents: number;
  paidInvoicesCents: number;
  partnerPaymentsCents: number;
  settledDisbursementsCents: number;
  paymentsSentCents: number;
  payrollCents: number;
  payrollSpeedFeesCents: number;
  /** Shown beside the label as the tile shows them; omitted or 0 leaves the label bare. */
  paymentsSentCount?: number | null;
  payrollSpeedFeeCount?: number | null;
};

export type RevenueProfitTotals = {
  totalReceivedCents: number;
  totalPaidCents: number;
  netProfitCents: number;
  /** Net Profit as a percentage of Total Received; 0 when nothing was received (as the tile). */
  marginPct: number;
};

const cents = (value: unknown): number => Math.round(Number(value ?? 0)) || 0;
const dollars = (value: number): number => value / 100;
const day = (at: string | null | undefined): string => {
  const d = at ? new Date(at) : null;
  return d && Number.isFinite(d.getTime()) ? format(d, "MM/dd/yyyy") : "";
};
const join = (...parts: Array<string | null | undefined>) => parts.map((p) => String(p ?? "").trim()).filter(Boolean).join(" – ");
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
export const marginLabel = (pct: number | null): string => (pct === null ? "" : `${pct.toFixed(1)}%`);

/** The tiles' totals from their parts, in cents. */
export function revenueProfitTotals(parts: RevenueProfitParts): RevenueProfitTotals {
  const totalReceivedCents = cents(parts.depositedChecksCents) + cents(parts.paidInvoicesCents) + cents(parts.partnerPaymentsCents);
  const totalPaidCents = cents(parts.settledDisbursementsCents) + cents(parts.paymentsSentCents) + cents(parts.payrollCents) + cents(parts.payrollSpeedFeesCents);
  const netProfitCents = totalReceivedCents - totalPaidCents;
  return { totalReceivedCents, totalPaidCents, netProfitCents, marginPct: totalReceivedCents > 0 ? (netProfitCents / totalReceivedCents) * 100 : 0 };
}

export const REVENUE_PROFIT_SUMMARY_COLUMNS: ReportColumn[] = [
  { label: "Section", width: 26, pdf: 200 },
  { label: "Item", width: 34, pdf: 330 },
  { label: "Amount", width: 18, pdf: 182, money: true },
];
export const REVENUE_SOURCES_COLUMNS: ReportColumn[] = [
  { label: "Date Received", width: 14, pdf: 74 },
  { label: "Customer / Carrier / Claim", width: 34, pdf: 190 },
  { label: "Details", width: 34, pdf: 176 },
  { label: "Check / Invoice #", width: 20, pdf: 104 },
  { label: "Amount", width: 16, pdf: 88, money: true },
  { label: "Status", width: 14, pdf: 80 },
];
export const OUTGOING_PAYMENTS_COLUMNS: ReportColumn[] = [
  { label: "Date Paid", width: 14, pdf: 74 },
  { label: "Paid To / Description", width: 34, pdf: 190 },
  { label: "Details", width: 34, pdf: 176 },
  { label: "Check # or Type", width: 20, pdf: 104 },
  { label: "Amount", width: 16, pdf: 88, money: true },
  { label: "Status", width: 14, pdf: 80 },
];
export const PROFIT_BY_FILE_COLUMNS: ReportColumn[] = [
  { label: "File", width: 34, pdf: 190 },
  { label: "Claim #", width: 24, pdf: 136 },
  { label: "Checks", width: 9, pdf: 48, right: true },
  { label: "Received", width: 16, pdf: 92, money: true },
  { label: "Paid Out", width: 16, pdf: 92, money: true },
  { label: "Profit", width: 16, pdf: 92, money: true },
  { label: "Margin", width: 10, pdf: 62, right: true },
];

const detailTotal = (label: string, amountCents: number): ReportCell[] => [label, "", "", "", dollars(amountCents), ""];

/**
 * The five tables of the report. Pass what the screen shows: the Revenue Sources rows, the
 * Expenses rows (both sections are taken from them) and the fileProfit result.
 */
export function revenueProfitTables(input: {
  companyName?: string | null;
  /** e.g. "As of 12/02/2026". */
  asOfLabel: string;
  parts: RevenueProfitParts;
  revenueSources?: RevenueSourceRow[] | null;
  expenseRows?: RevenueExpenseRow[] | null;
  profit: FileProfitResult;
  /** Formats a stored carrier name for display (displayCase in the app). */
  formatCarrier?: (carrier: string) => string;
}): ReportTable[] {
  const { parts, profit } = input;
  const totals = revenueProfitTotals(parts);
  const title = (section: string) => join(input.companyName, REVENUE_PROFIT_REPORT_TITLE, section);
  const subtitle = input.asOfLabel;
  const counted = (label: string, count: number | null | undefined) => (count && count > 0 ? `${label} (${count})` : label);

  const RECEIVED = "Total Received (Revenue)";
  const PAID = "Total Paid (Expenses)";
  const summary: ReportTable = {
    sheetName: REVENUE_PROFIT_SECTIONS[0],
    title: title(REVENUE_PROFIT_SECTIONS[0]),
    subtitle,
    columns: REVENUE_PROFIT_SUMMARY_COLUMNS,
    rows: [
      [RECEIVED, "Deposited checks", dollars(cents(parts.depositedChecksCents))],
      [RECEIVED, "Paid invoices", dollars(cents(parts.paidInvoicesCents))],
      [RECEIVED, "Partner payments", dollars(cents(parts.partnerPaymentsCents))],
      [PAID, "Settled disbursements", dollars(cents(parts.settledDisbursementsCents))],
      [PAID, counted("Payments sent", parts.paymentsSentCount), dollars(cents(parts.paymentsSentCents))],
      [PAID, PAYROLL_SOURCE_LABEL, dollars(cents(parts.payrollCents))],
      [PAID, counted(PAYROLL_SPEED_FEES_LABEL, parts.payrollSpeedFeeCount), dollars(cents(parts.payrollSpeedFeesCents))],
    ],
    totals: [
      [RECEIVED, "", dollars(totals.totalReceivedCents)],
      [PAID, "", dollars(totals.totalPaidCents)],
      ["Net Profit", "", dollars(totals.netProfitCents)],
      ["Margin", "", marginLabel(totals.marginPct)],
    ],
    note: "Net Profit = Total Received - Total Paid. Settled payments only.",
  };

  const sources = input.revenueSources ?? [];
  const sourcesCents = sources.reduce((sum, row) => sum + toCents(row.amount), 0);
  const revenue: ReportTable = {
    sheetName: REVENUE_PROFIT_SECTIONS[1],
    title: title(REVENUE_PROFIT_SECTIONS[1]),
    subtitle,
    columns: REVENUE_SOURCES_COLUMNS,
    rows: sources.map((row) => [day(row.at), row.title, row.subtitle ?? "", row.reference, dollars(toCents(row.amount)), row.status]),
    totals: [detailTotal(`Total Received (${plural(sources.length, "item", "items")})`, sourcesCents)],
    note: "Deposited checks, paid invoices and partner payments.",
  };

  const outgoing = outgoingSections(input.expenseRows);
  const expense = (row: RevenueExpenseRow): ReportCell[] =>
    [day(row.at), row.title, row.subtitle ?? "", row.reference, dollars(toCents(row.amount)), row.status];
  const disbursements: ReportTable = {
    sheetName: REVENUE_PROFIT_SECTIONS[2],
    title: title(REVENUE_PROFIT_SECTIONS[2]),
    subtitle,
    columns: OUTGOING_PAYMENTS_COLUMNS,
    rows: outgoing.disbursements.rows.map(expense),
    totals: [detailTotal(`Disbursements subtotal (${plural(outgoing.disbursements.rows.length, "payment", "payments")})`, outgoing.disbursements.totalCents)],
    note: "Settled disbursements (payments made outside ChecksOps included) and payments sent to partners, vendors and other recipients.",
  };
  const payroll: ReportTable = {
    sheetName: REVENUE_PROFIT_SECTIONS[3],
    title: title(REVENUE_PROFIT_SECTIONS[3]),
    subtitle,
    columns: OUTGOING_PAYMENTS_COLUMNS,
    rows: outgoing.payroll.rows.map(expense),
    totals: [
      detailTotal(`Payroll subtotal (${plural(outgoing.payroll.rows.length, "payment", "payments")})`, outgoing.payroll.totalCents),
      detailTotal("Total Paid (Disbursements + Payroll)", outgoing.totalCents),
    ],
    note: "Paid payroll and payroll speed fees.",
  };

  const moneyIn = profit.unallocated.reduce((sum, line) => sum + Math.max(line.amountCents, 0), 0);
  const moneyOut = profit.unallocated.reduce((sum, line) => sum + Math.max(-line.amountCents, 0), 0);
  const receivedCents = profit.filesReceivedCents + moneyIn;
  const paidOutCents = profit.filesPaidOutCents + moneyOut;
  const pct = (profitCents: number, received: number): number | null => (received > 0 ? (profitCents / received) * 100 : null);
  const byFile: ReportTable = {
    sheetName: REVENUE_PROFIT_SECTIONS[4],
    heading: "Profit by claim check file",
    title: title("Profit by claim check file"),
    subtitle,
    columns: PROFIT_BY_FILE_COLUMNS,
    rows: profit.files.map((file) => {
      const label = fileProfitLabel(file, input.formatCarrier);
      return [
        file.checkCount === 0 ? `${label.primary} (partner payment only)` : label.primary,
        // The claim number tells two files with the same name apart; a file without one shows its check number(s).
        file.claimNumber ?? (file.checkNumbers.length ? `Ck #${file.checkNumbers.join(", #")}` : ""),
        file.checkCount,
        dollars(file.receivedCents),
        dollars(file.paidOutCents),
        dollars(file.profitCents),
        marginLabel(file.marginPct),
      ];
    }),
    totals: [
      [`Files subtotal (${profit.files.length})`, "", "", dollars(profit.filesReceivedCents), dollars(profit.filesPaidOutCents), dollars(profit.filesProfitCents), marginLabel(pct(profit.filesProfitCents, profit.filesReceivedCents))],
      ...profit.unallocated.map((line): ReportCell[] => [
        line.label, "", "",
        line.amountCents > 0 ? dollars(line.amountCents) : "",
        line.amountCents < 0 ? dollars(-line.amountCents) : "",
        dollars(line.amountCents),
        "",
      ]),
      ["Net Profit", "", "", dollars(receivedCents), dollars(paidOutCents), dollars(profit.netProfitCents), marginLabel(receivedCents > 0 ? pct(profit.netProfitCents, receivedCents) : 0)],
    ],
    note: "Received on the file (deposited checks and partner payments for the same claim or insured) minus everything paid out of it, settled payments only.",
  };

  return [summary, revenue, disbursements, payroll, byFile];
}

/** The report header of the PDF and the workbook title. */
export function revenueProfitReportHeader(input: { companyName?: string | null; asOfLabel: string }): { title: string; subtitle: string } {
  return { title: join(input.companyName, REVENUE_PROFIT_REPORT_TITLE), subtitle: input.asOfLabel };
}
