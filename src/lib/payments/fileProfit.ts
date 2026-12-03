/**
 * Revenue & Profit: the views behind the three tiles.
 *
 * Owner request 2026-12-01: the tiles open the list behind them. Total Paid opens the outgoing
 * payments in two sections (Disbursements, Payroll); Net Profit opens the profit of each claim
 * check file.
 *
 * Profit of a file (the same for contractors and public adjusters): what was received on the file
 * minus everything released from it, settled payments only, the same populations the tiles count:
 * - received: the file's deposited checks (the rows behind the tile's checkIncoming) plus the counted
 *   incoming partner payments of the file (see below);
 * - paid out: settled disbursement splits whose batch's check is one of the file's checks (a
 *   payout to the insured included) plus paid sends whose check is one of the file's checks
 *   (payroll legs are left out, as sentPayments does).
 * Profit is never clamped; a file that paid out more than it received is negative.
 *
 * What a file is (owner: "If there are the same names for claim check files it should be separated
 * by claim number. If no claim number leave it as organized by insured name"): the claim number
 * when the check has one, else the insured name, else the check itself.
 *
 * An incoming partner payment names the SENDER's check (payment_transfers is written under the
 * sender), so its check id is rarely one of this organization's own checks. It is put on a file in
 * this order: its check id is one of the file's checks; else the claim number the read returned
 * for it (claim_number, then detected_claim_number), joining the file with that claim number or
 * making a file of its own; else the customer name (incomingCustomerName: the policyholder, else the
 * insured on the check's payee line), likewise; else it is "other payments in".
 * get_tenant_incoming_transfers (SQL 144) returns the claim number and policyholder only for a
 * check the sender shares with this organization. A file made only of partner payments has no
 * check of its own (checkCount 0).
 *
 * Money that belongs to no file is listed as its own lines (payroll, paid invoices, usage fees,
 * and payments in or out that match none of the files), so the file rows plus those lines equal the Net Profit
 * tile: totalIncoming - totalOutgoing. All sums are integer cents.
 *
 * Pure: no data access.
 */

import { depositCustomerName, type DepositCustomerSource } from "../depositCustomerLabel.ts";
import type { RevenueExpenseRow } from "./revenueExpenseRows.ts";
import { incomingCustomerName, incomingPayments, sentPayments, type IncomingTransferRow, type SendLeg } from "./transferFinanceRows.ts";

export const UNKNOWN_INSURED_LABEL = "Unknown insured";
export const PAYROLL_LINE_LABEL = "Payroll (not tied to a file)";
export const INVOICES_LINE_LABEL = "Paid invoices (not tied to a file)";
export const USAGE_FEES_LINE_LABEL = "Usage fees (not tied to a file)";
export const OTHER_IN_LINE_LABEL = "Other payments in (not tied to a file)";
export const OTHER_OUT_LINE_LABEL = "Other payments out (not tied to a file)";

/** A deposited check as Revenue & Profit reads it (the rows behind Total Received). */
export type FileProfitCheck = DepositCustomerSource & {
  id: string;
  amount?: number | string | null;
  deposited_at?: string | null;
  check_number?: string | null;
  carrier_name?: string | null;
  detected_claim_number?: string | null;
  freedom_claim_number?: string | null;
};

/** A settled split as Revenue & Profit reads it (REVENUE_EXPENSE_SPLIT_COLUMNS). */
export type FileProfitSplit = {
  amount?: number | string | null;
  status?: string | null;
  settled_at?: string | null;
  created_at?: string | null;
  disbursement_batches?: { check_intake_item_id?: string | null } | null;
};

export type FileProfitRow = {
  /** claim::<number>, insured::<name> or unlinked::<check id>. */
  key: string;
  kind: "claim" | "insured" | "unlinked";
  /** The insured (customer) name, or null when no check of the file has one. */
  insuredName: string | null;
  /** The claim number as written on the first check that carries it; null for the other kinds. */
  claimNumber: string | null;
  carrierName: string | null;
  checkNumbers: string[];
  /** This organization's own deposited checks on the file; 0 for a file made only of partner payments. */
  checkCount: number;
  /** Counted incoming partner payments put on the file. */
  partnerPaymentCount: number;
  receivedCents: number;
  paidOutCents: number;
  /** receivedCents - paidOutCents; may be negative. */
  profitCents: number;
  /** Profit as a percentage of received, or null when nothing was received. */
  marginPct: number | null;
  /** Newest deposit, settled split, send or incoming payment of the file. */
  lastActivityAt: string | null;
};

export type FileProfitLine = {
  key: "payroll" | "invoices" | "usage_fees" | "other_in" | "other_out";
  label: string;
  /** Signed: money in is positive, money out is negative. */
  amountCents: number;
};

export type FileProfitResult = {
  /** One row per file, most recent activity first. */
  files: FileProfitRow[];
  /** Money tied to no file. Payroll and paid invoices always; usage fees and the "other" lines only when non-zero. */
  unallocated: FileProfitLine[];
  filesReceivedCents: number;
  filesPaidOutCents: number;
  filesProfitCents: number;
  /** files + unallocated lines: equals the Net Profit tile (totalIncoming - totalOutgoing). */
  netProfitCents: number;
};

const text = (value: unknown): string => String(value ?? "").replace(/\s+/g, " ").trim();

/** Dollars (number or numeric string) to integer cents; anything unreadable is 0. */
export const toCents = (dollars: unknown): number => {
  const n = Number(dollars ?? 0);
  return Number.isFinite(n) ? Math.round(n * 100) : 0;
};

const time = (at: string | null | undefined): number => {
  if (!at) return 0;
  const t = new Date(at).getTime();
  return Number.isFinite(t) ? t : 0;
};
const latest = (a: string | null, b: string | null | undefined): string | null => (time(b) > time(a) ? (b as string) : a);

function claimOf(claims: DepositCustomerSource["claims"]) {
  if (!claims) return null;
  return Array.isArray(claims) ? claims[0] ?? null : claims;
}

/**
 * The check's claim number, with the Deposited Checks report's rule: the linked claim's number,
 * else the number read from the check, else the Freedom claim number. "" when there is none.
 */
export function fileClaimNumber(check: FileProfitCheck | null | undefined): string {
  if (!check) return "";
  return text(claimOf(check.claims)?.claim_number) || text(check.detected_claim_number) || text(check.freedom_claim_number);
}

/** The grouping key and kind of a check's file. */
export function fileKey(
  check: FileProfitCheck,
  caseInsuredNames?: Map<string, string | null> | null,
): { key: string; kind: FileProfitRow["kind"] } {
  const claim = fileClaimNumber(check);
  if (claim) return { key: `claim::${claim.toLowerCase()}`, kind: "claim" };
  const insured = text(depositCustomerName(check, caseInsuredNames));
  if (insured) return { key: `insured::${insured.toLowerCase()}`, kind: "insured" };
  return { key: `unlinked::${check.id}`, kind: "unlinked" };
}

export function fileProfit(input: {
  /** The deposited checks behind Total Received (already filtered by the tile's query). */
  checks?: FileProfitCheck[] | null;
  caseInsuredNames?: Map<string, string | null> | null;
  /** The splits the tile's query returned; a split that is not settled is skipped. */
  splits?: FileProfitSplit[] | null;
  /** This organization's send legs; counted as sentPayments counts them (accepted, not payroll). */
  sentLegs?: SendLeg[] | null;
  /** get_tenant_incoming_transfers rows; counted as incomingRevenueTotal counts them (returned ones never). */
  incomingTransfers?: IncomingTransferRow[] | null;
  /** Paid payroll, in cents (positive). */
  payrollCents?: number | null;
  /** ChecksOps usage fees, in cents (positive). */
  usageFeeCents?: number | null;
  /** Paid invoices, in cents (positive). */
  paidInvoiceCents?: number | null;
}): FileProfitResult {
  const files = new Map<string, FileProfitRow>();
  const fileOfCheck = new Map<string, FileProfitRow>();
  const fileFor = (key: string, kind: FileProfitRow["kind"]): FileProfitRow => {
    let file = files.get(key);
    if (!file) {
      file = {
        key,
        kind,
        insuredName: null,
        claimNumber: null,
        carrierName: null,
        checkNumbers: [],
        checkCount: 0,
        partnerPaymentCount: 0,
        receivedCents: 0,
        paidOutCents: 0,
        profitCents: 0,
        marginPct: null,
        lastActivityAt: null,
      };
      files.set(key, file);
    }
    return file;
  };

  for (const check of input.checks ?? []) {
    if (!check?.id) continue;
    const { key, kind } = fileKey(check, input.caseInsuredNames);
    const file = fileFor(key, kind);
    file.insuredName ??= text(depositCustomerName(check, input.caseInsuredNames)) || null;
    if (kind === "claim") file.claimNumber ??= fileClaimNumber(check);
    file.carrierName ??= text(check.carrier_name) || null;
    const checkNumber = text(check.check_number);
    if (checkNumber && !file.checkNumbers.includes(checkNumber)) file.checkNumbers.push(checkNumber);
    file.checkCount += 1;
    file.receivedCents += toCents(check.amount);
    file.lastActivityAt = latest(file.lastActivityAt, check.deposited_at);
    fileOfCheck.set(check.id, file);
  }

  let otherInCents = 0;
  let otherOutCents = 0;

  // What the read returned about each sender check (only for a check shared with this organization).
  const senderCheck = new Map<string, IncomingTransferRow>();
  for (const row of input.incomingTransfers ?? []) {
    if (!row?.check_id || senderCheck.has(row.check_id)) continue;
    if (text(row.claim_number) || text(row.detected_claim_number) || incomingCustomerName(row)) senderCheck.set(row.check_id, row);
  }

  for (const payment of incomingPayments(input.incomingTransfers)) {
    if (!payment.counted) continue;
    let file = payment.checkId ? fileOfCheck.get(payment.checkId) : undefined;
    if (!file) {
      // Not one of this organization's checks: the claim number, then the customer, the read returned.
      const context = payment.checkId ? senderCheck.get(payment.checkId) : undefined;
      const claim = text(context?.claim_number) || text(context?.detected_claim_number);
      const name = text(incomingCustomerName(context));
      if (claim) file = fileFor(`claim::${claim.toLowerCase()}`, "claim");
      else if (name) file = fileFor(`insured::${name.toLowerCase()}`, "insured");
      if (file) {
        if (file.kind === "claim") file.claimNumber ??= claim;
        file.insuredName ??= name || null;
        file.carrierName ??= text(context?.carrier_name) || null;
      }
    }
    if (!file) {
      otherInCents += payment.amountCents;
      continue;
    }
    file.partnerPaymentCount += 1;
    file.receivedCents += payment.amountCents;
    file.lastActivityAt = latest(file.lastActivityAt, payment.at);
  }

  for (const split of input.splits ?? []) {
    if (String(split?.status ?? "").toLowerCase() !== "settled") continue;
    const amount = toCents(split.amount);
    const checkId = split.disbursement_batches?.check_intake_item_id ?? null;
    const file = checkId ? fileOfCheck.get(checkId) : undefined;
    if (!file) {
      otherOutCents += amount;
      continue;
    }
    file.paidOutCents += amount;
    file.lastActivityAt = latest(file.lastActivityAt, split.settled_at ?? split.created_at);
  }

  for (const payment of sentPayments(input.sentLegs)) {
    const file = payment.checkId ? fileOfCheck.get(payment.checkId) : undefined;
    if (!file) {
      otherOutCents += payment.amountCents;
      continue;
    }
    file.paidOutCents += payment.amountCents;
    file.lastActivityAt = latest(file.lastActivityAt, payment.at);
  }

  const rows = [...files.values()];
  let filesReceivedCents = 0;
  let filesPaidOutCents = 0;
  for (const file of rows) {
    file.profitCents = file.receivedCents - file.paidOutCents;
    file.marginPct = file.receivedCents > 0 ? (file.profitCents / file.receivedCents) * 100 : null;
    filesReceivedCents += file.receivedCents;
    filesPaidOutCents += file.paidOutCents;
  }
  // Most recent activity first; Array.prototype.sort is stable, so ties keep the checks' order.
  rows.sort((a, b) => time(b.lastActivityAt) - time(a.lastActivityAt));

  const payrollCents = Math.round(Number(input.payrollCents ?? 0)) || 0;
  const paidInvoiceCents = Math.round(Number(input.paidInvoiceCents ?? 0)) || 0;
  const usageFeeCents = Math.round(Number(input.usageFeeCents ?? 0)) || 0;
  const unallocated: FileProfitLine[] = [
    { key: "payroll", label: PAYROLL_LINE_LABEL, amountCents: payrollCents === 0 ? 0 : -payrollCents },
    { key: "invoices", label: INVOICES_LINE_LABEL, amountCents: paidInvoiceCents },
  ];
  if (usageFeeCents !== 0) unallocated.push({ key: "usage_fees", label: USAGE_FEES_LINE_LABEL, amountCents: -usageFeeCents });
  if (otherInCents !== 0) unallocated.push({ key: "other_in", label: OTHER_IN_LINE_LABEL, amountCents: otherInCents });
  if (otherOutCents !== 0) unallocated.push({ key: "other_out", label: OTHER_OUT_LINE_LABEL, amountCents: -otherOutCents });

  const filesProfitCents = filesReceivedCents - filesPaidOutCents;
  return {
    files: rows,
    unallocated,
    filesReceivedCents,
    filesPaidOutCents,
    filesProfitCents,
    netProfitCents: filesProfitCents + unallocated.reduce((sum, line) => sum + line.amountCents, 0),
  };
}

/**
 * How a file row reads: the insured name, else the carrier, else "Unknown insured"; underneath,
 * the claim number (so two files with the same name can be told apart), or the check number(s)
 * when the file has no claim number.
 */
export function fileProfitLabel(
  file: Pick<FileProfitRow, "insuredName" | "claimNumber" | "carrierName" | "checkNumbers">,
  formatCarrier: (carrier: string) => string = (carrier) => carrier,
): { primary: string; secondary: string | null } {
  const carrier = file.carrierName ? text(formatCarrier(file.carrierName)) : "";
  const primary = file.insuredName || carrier || UNKNOWN_INSURED_LABEL;
  const parts: string[] = [];
  if (file.claimNumber) parts.push(`Claim #${file.claimNumber}`);
  else if (file.checkNumbers.length) parts.push(`Ck #${file.checkNumbers.join(", #")}`);
  if (file.insuredName && carrier) parts.push(carrier);
  return { primary, secondary: parts.length ? parts.join(" · ") : null };
}

export type OutgoingSection = { rows: RevenueExpenseRow[]; totalCents: number };

/**
 * The Total Paid view: the Expenses rows in three sections, each in the order given.
 * Disbursements: settled splits (payments made outside ChecksOps included) and payments sent.
 * Payroll: paid payroll. Usage fees: the ChecksOps usage fees. The three totals add up to the
 * Total Paid tile.
 */
export function outgoingSections(rows: RevenueExpenseRow[] | null | undefined): {
  disbursements: OutgoingSection;
  payroll: OutgoingSection;
  usageFees: OutgoingSection;
  totalCents: number;
} {
  const disbursements: OutgoingSection = { rows: [], totalCents: 0 };
  const payroll: OutgoingSection = { rows: [], totalCents: 0 };
  const usageFees: OutgoingSection = { rows: [], totalCents: 0 };
  for (const row of rows ?? []) {
    const section = row.kind === "payroll" ? payroll : row.kind === "usage_fee" ? usageFees : disbursements;
    section.rows.push(row);
    section.totalCents += toCents(row.amount);
  }
  return { disbursements, payroll, usageFees, totalCents: disbursements.totalCents + payroll.totalCents + usageFees.totalCents };
}

/** "$1,234.50" / "-$1,234.50" for integer cents. */
export const formatCents = (cents: number): string =>
  `${cents < 0 ? "-" : ""}$${(Math.abs(cents) / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
