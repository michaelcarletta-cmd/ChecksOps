/**
 * What the stakeholder shares on one check add up to (SQL 194 fees against the check amount): pure
 * rules only (no React, no network), unit tested (aws/tests/frontend-claim-ledger-auto-payout.test.mjs).
 *
 * Owner 2026-12-15: a stakeholder is paid a percent of the whole check or a flat amount. When the
 * shares add up to more than the check the deposit is still allowed, with a warning, and the check
 * is not paid automatically until the shares are fixed.
 *
 * A share in cents is the payout the payment screen pre-fills (feePayoutDollars) and the amount
 * SQL 196 records: Math.round((percent / 100) * check amount * 100), or Math.round(flat * 100).
 * The server's own figures are what is paid; this file only decides when to warn before a deposit
 * and which share label goes with a figure the server stated.
 */
import { feeFromRecord, type FeeRecord, type StakeholderFee } from "./stakeholderFeeMath.ts";

/** One stakeholder's share of a check in whole cents; 0 when there is no share to pay. */
export function shareCents(fee: StakeholderFee | null | undefined, checkAmount: number): number {
  if (!fee || !(fee.value > 0)) return 0;
  if (fee.type === "flat") return Math.round(fee.value * 100);
  if (!(checkAmount > 0)) return 0;
  return Math.round((fee.value / 100) * checkAmount * 100);
}

export interface StakeholderShareTotals {
  /** The check amount in cents; null when the check has no amount yet. */
  checkAmountCents: number | null;
  /** Each share in cents, in the order given. */
  shareCents: number[];
  totalCents: number;
  /** The shares add up to more than the check (a check with no amount counts as 0). */
  overAllocated: boolean;
  /** How much the shares exceed the check by, in cents; 0 when they fit. */
  overByCents: number;
}

/** The shares of one check, added up against the check amount (dollars, as the check row holds it). */
export function stakeholderShareTotals(
  fees: ReadonlyArray<StakeholderFee | null | undefined>,
  checkAmount: number | string | null | undefined,
): StakeholderShareTotals {
  const amount = checkAmount === null || checkAmount === undefined || checkAmount === "" ? NaN : Number(checkAmount);
  const hasAmount = Number.isFinite(amount) && amount >= 0;
  const checkAmountCents = hasAmount ? Math.round(amount * 100) : null;
  const each = fees.map((fee) => shareCents(fee, hasAmount ? amount : 0));
  const totalCents = each.reduce((sum, cents) => sum + cents, 0);
  const overByCents = Math.max(0, totalCents - (checkAmountCents ?? 0));
  return { checkAmountCents, shareCents: each, totalCents, overAllocated: overByCents > 0, overByCents };
}

/** The same, from check_stakeholders rows as the table holds them (an unreadable fee is no share). */
export const stakeholderShareTotalsFromRecords = (
  records: ReadonlyArray<Pick<FeeRecord, "fee_type" | "fee_percent" | "fee_amount">>,
  checkAmount: number | string | null | undefined,
): StakeholderShareTotals => stakeholderShareTotals(records.map(feeFromRecord), checkAmount);

/** "10% of check" or "Flat $500.00": the share as it was set, in the words of the share editor. */
export function shareLabel(fee: StakeholderFee | null | undefined): string | null {
  if (!fee || !(fee.value > 0)) return null;
  return fee.type === "percent" ? `${Number(fee.value.toFixed(4))}% of check` : `Flat $${fee.value.toFixed(2)}`;
}

export const SHARES_OVER_CHECK_TITLE = "The shares add up to more than the check";

/** What the confirm before a deposit says when the shares of the check(s) add up to more than the check. */
export function sharesOverCheckDepositMessage(overCount: number, totalCount: number): string {
  const which = totalCount <= 1
    ? "The stakeholder shares on this check add up to more than the check."
    : `The stakeholder shares add up to more than the check on ${overCount} of these ${totalCount} checks.`;
  const fix = overCount <= 1 && totalCount <= 1
    ? "Automatic payout will not pay this check until the shares are fixed."
    : "Automatic payout will not pay those checks until the shares are fixed.";
  return `${which} You can still deposit. ${fix}\n\nDeposit anyway?`;
}
