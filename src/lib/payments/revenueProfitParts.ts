/**
 * Revenue & Profit: the parts of the two tiles and the totals they add up to, in integer cents.
 * The page (revenueTotals.ts) and the export (revenueProfitExport.ts) both read these, so the
 * tiles and the exported Summary cannot differ.
 *
 * Pure: no data access.
 */

/** The parts of the two tiles, in integer cents. */
export type RevenueProfitParts = {
  depositedChecksCents: number;
  paidInvoicesCents: number;
  partnerPaymentsCents: number;
  settledDisbursementsCents: number;
  paymentsSentCents: number;
  payrollCents: number;
  /** ChecksOps usage fees, as the Usage page lists them. */
  usageFeesCents: number;
  /** Shown beside the label as the tile shows them; omitted or 0 leaves the label bare. */
  paymentsSentCount?: number | null;
  usageFeeCount?: number | null;
};

export type RevenueProfitTotals = {
  totalReceivedCents: number;
  totalPaidCents: number;
  netProfitCents: number;
  /** Net Profit as a percentage of Total Received; 0 when nothing was received (as the tile). */
  marginPct: number;
};

const cents = (value: unknown): number => Math.round(Number(value ?? 0)) || 0;

/** The tiles' totals from their parts, in cents. */
export function revenueProfitTotals(parts: RevenueProfitParts): RevenueProfitTotals {
  const totalReceivedCents = cents(parts.depositedChecksCents) + cents(parts.paidInvoicesCents) + cents(parts.partnerPaymentsCents);
  const totalPaidCents = cents(parts.settledDisbursementsCents) + cents(parts.paymentsSentCents) + cents(parts.payrollCents) + cents(parts.usageFeesCents);
  const netProfitCents = totalReceivedCents - totalPaidCents;
  return { totalReceivedCents, totalPaidCents, netProfitCents, marginPct: totalReceivedCents > 0 ? (netProfitCents / totalReceivedCents) * 100 : 0 };
}
