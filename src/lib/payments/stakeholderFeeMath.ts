/**
 * A stakeholder's fee on one check (SQL 194): pure rules only (no React, no network), shared by the
 * stakeholder list and the payment screen, and unit tested (aws/tests/stakeholder-fees.test.mjs).
 */
export type StakeholderFeeType = "percent" | "flat";

export interface StakeholderFee {
  type: StakeholderFeeType;
  /** Percent of the check (0-100) for "percent", dollars for "flat". */
  value: number;
}

export interface FeeRecord {
  id: string;
  stakeholder_account_id?: string | null;
  partner_tenant_id?: string | null;
  fee_type?: string | null;
  fee_percent?: number | string | null;
  fee_amount?: number | string | null;
}

/** The fee a row holds, or null (none, or an unreadable value). */
export function feeFromRecord(r: Pick<FeeRecord, "fee_type" | "fee_percent" | "fee_amount">): StakeholderFee | null {
  if (r.fee_type === "percent") {
    const value = Number(r.fee_percent);
    return Number.isFinite(value) && value >= 0 && value <= 100 ? { type: "percent", value } : null;
  }
  if (r.fee_type === "flat") {
    const value = Number(r.fee_amount);
    return Number.isFinite(value) && value >= 0 ? { type: "flat", value } : null;
  }
  return null;
}

/** The same key the stakeholder list and the payment screen use: the account id, or partner:<tenant id>. */
export function feeRowKey(r: Pick<FeeRecord, "stakeholder_account_id" | "partner_tenant_id">): string | null {
  if (r.partner_tenant_id) return `partner:${String(r.partner_tenant_id).toLowerCase()}`;
  if (r.stakeholder_account_id) return String(r.stakeholder_account_id).toLowerCase();
  return null;
}

/** The payout a fee pre-fills, in dollars with two decimals; "" when there is nothing to pre-fill. */
export function feePayoutDollars(fee: StakeholderFee | null | undefined, checkAmount: number): string {
  if (!fee) return "";
  if (fee.type === "flat") return fee.value > 0 ? (Math.round(fee.value * 100) / 100).toFixed(2) : "";
  if (!(checkAmount > 0) || !(fee.value > 0)) return "";
  return (Math.round((fee.value / 100) * checkAmount * 100) / 100).toFixed(2);
}

export function formatFee(fee: StakeholderFee | null | undefined): string {
  if (!fee) return "";
  if (fee.type === "percent") return `${Number(fee.value.toFixed(4))}% fee`;
  return `$${fee.value.toFixed(2)} fee`;
}

/** Parse what was typed in the fee editor. Empty value means no fee. */
export function parseFeeInput(type: StakeholderFeeType, raw: string): { fee: StakeholderFee | null; error?: string } {
  const text = raw.trim();
  if (!text) return { fee: null };
  const value = Number(text);
  if (!Number.isFinite(value) || value < 0) return { fee: null, error: "Enter a number of 0 or more" };
  if (type === "percent" && value > 100) return { fee: null, error: "A percent fee is at most 100" };
  return { fee: { type, value } };
}

/** The columns an update writes for a fee (null clears it). */
export function feeUpdateValues(fee: StakeholderFee | null) {
  if (!fee) return { fee_type: null, fee_percent: null, fee_amount: null };
  return fee.type === "percent"
    ? { fee_type: "percent", fee_percent: fee.value, fee_amount: null }
    : { fee_type: "flat", fee_percent: null, fee_amount: fee.value };
}
