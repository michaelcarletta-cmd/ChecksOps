/**
 * The claim ledger's own totals, in one place: the Claim Ledger card (ClaimLedgerCard.tsx) and the
 * Checks "Outstanding" tab (outstandingClaims.ts) read the same figures.
 *
 * Expected funds = the full RCV across every category (dwelling, other structures, Ordinance & Law,
 * personal property, ALE), less non-recoverable depreciation, plus any expected supplement.
 * Non-recoverable depreciation is never released by the carrier (owner 2026-12-01: "When a user enters
 * any amount in this section of the ledger, it should not be tracked as outstanding"), so it is taken
 * out of the target, category by category and never more than that category's RCV. The amount itself
 * stays in the breakdown. Deductible and withheld amounts (e.g. Ordinance & Law paid when incurred)
 * are shown in the breakdown but do not reduce the target: otherwise a claim can look fully funded
 * while money is still outstanding. Received = the amounts of the checks on the claim.
 * Remaining = expected minus received, never below $0.
 *
 * No "@/" imports: aws/tests load this file with --experimental-strip-types.
 */
import { fundsReceivedFromScopedIntakeRows } from "./claimLedgerSync.ts";

/** The claim_settlements columns the totals read (numbers, numeric strings or null). */
export type ClaimSettlementAmounts = Partial<Record<
  | "replacement_cost_value" | "recoverable_depreciation" | "non_recoverable_depreciation" | "deductible"
  | "other_structures_rcv" | "other_structures_recoverable_depreciation" | "other_structures_non_recoverable_depreciation"
  | "other_structures_deductible"
  | "pwi_rcv" | "pwi_recoverable_depreciation" | "pwi_non_recoverable_depreciation"
  | "personal_property_rcv" | "personal_property_recoverable_depreciation" | "personal_property_non_recoverable_depreciation"
  | "ale_rcv" | "ale_recoverable_depreciation" | "ale_non_recoverable_depreciation"
  | "supplement_expected",
  number | string | null
>>;

export interface ClaimLedgerExpected {
  /** Full RCV across every category. */
  totalRcv: number;
  /** Recoverable depreciation across every category. */
  totalRecDep: number;
  /**
   * Non-recoverable depreciation across every category: never released, so never expected. Each
   * category counts at most its own RCV (an amount above the RCV cannot make other categories owed less).
   */
  totalNonRecDep: number;
  /** Dwelling plus other structures deductible. */
  totalDeductible: number;
  /** totalRcv less totalNonRecDep, plus the expected supplement. */
  totalExpected: number;
}

const n = (value: unknown) => Number(value || 0);
const cents = (value: number) => Math.round(value * 100);

/** The RCV and non-recoverable depreciation columns of each ledger category. */
const NON_RECOVERABLE_BY_CATEGORY = [
  ["replacement_cost_value", "non_recoverable_depreciation"],
  ["other_structures_rcv", "other_structures_non_recoverable_depreciation"],
  ["pwi_rcv", "pwi_non_recoverable_depreciation"],
  ["personal_property_rcv", "personal_property_non_recoverable_depreciation"],
  ["ale_rcv", "ale_non_recoverable_depreciation"],
] as const;

/** One category's non-recoverable depreciation as it reduces the target: between $0 and that category's RCV. */
export const nonRecoverableNotOwed = (rcv: unknown, nonRecoverable: unknown) =>
  Math.max(0, Math.min(n(rcv), n(nonRecoverable)));

export function claimLedgerExpected(settlement: ClaimSettlementAmounts | null | undefined): ClaimLedgerExpected {
  const s = settlement || {};
  const totalRecDep =
    n(s.recoverable_depreciation)
    + n(s.other_structures_recoverable_depreciation)
    + n(s.pwi_recoverable_depreciation)
    + n(s.personal_property_recoverable_depreciation)
    + n(s.ale_recoverable_depreciation);
  const totalRcv =
    n(s.replacement_cost_value)
    + n(s.other_structures_rcv)
    + n(s.pwi_rcv)
    + n(s.personal_property_rcv)
    + n(s.ale_rcv);
  const totalDeductible =
    n(s.deductible)
    + n(s.other_structures_deductible);
  // Summed in whole cents, so $0.10 + $0.20 of non-recoverable depreciation leaves no stray fraction.
  const totalNonRecDep = NON_RECOVERABLE_BY_CATEGORY
    .reduce((sum, [rcv, non]) => sum + cents(nonRecoverableNotOwed(s[rcv], s[non])), 0) / 100;
  const totalExpected = totalNonRecDep > 0
    ? Math.max(0, cents(totalRcv) - cents(totalNonRecDep) + cents(n(s.supplement_expected))) / 100
    : totalRcv + n(s.supplement_expected);
  return { totalRcv, totalRecDep, totalNonRecDep, totalDeductible, totalExpected };
}

/**
 * What insurance itself is expected to release: the ledger's expected funds less the deductible, never
 * below $0. The deductible is collected from the homeowner, not released by the carrier, so the ledger's
 * progress bar measures against this figure (owner 2026-12-01: a file whose only balance is the
 * deductible showed 30% released). The Outstanding figure still includes the deductible.
 */
export const claimLedgerInsuranceExpected = (totalExpected: number, totalDeductible: number) =>
  Math.max(0, cents(n(totalExpected)) - cents(n(totalDeductible))) / 100;

/** Share of the insurance funds already received, 0 to 100. Nothing expected from insurance reads 0. */
export const claimLedgerReleasedPercent = (insuranceExpected: number, totalReceived: number) =>
  insuranceExpected > 0 ? Math.max(0, Math.min(100, (n(totalReceived) / insuranceExpected) * 100)) : 0;

/** Expected minus received, never below $0. */
export const claimLedgerRemaining = (totalExpected: number, totalReceived: number) =>
  Math.max(0, totalExpected - totalReceived);

/**
 * The Claim Ledger card's Outstanding figure. With the deductible counted it is the ledger's remaining
 * figure. Without it (a public adjuster does not collect the deductible; owner 2026-12-03: the card
 * should not show it as outstanding either) it is what insurance has still to release.
 */
export const claimLedgerOutstanding = (
  totalExpected: number,
  totalDeductible: number,
  totalReceived: number,
  includeDeductible: boolean,
) => includeDeductible
  ? claimLedgerRemaining(totalExpected, totalReceived)
  : Math.max(0, cents(claimLedgerInsuranceExpected(totalExpected, totalDeductible)) - cents(n(totalReceived))) / 100;

export interface ClaimLedgerTotals extends ClaimLedgerExpected {
  totalReceived: number;
  remaining: number;
}

/** The ledger's totals for one claim: its settlement and the checks already scoped to that claim. */
export function claimLedgerTotals(
  settlement: ClaimSettlementAmounts | null | undefined,
  claimChecks: Array<{ amount?: number | string | null }> = [],
): ClaimLedgerTotals {
  const expected = claimLedgerExpected(settlement);
  const totalReceived = fundsReceivedFromScopedIntakeRows(claimChecks as Array<{ amount?: number | null }>);
  return { ...expected, totalReceived, remaining: claimLedgerRemaining(expected.totalExpected, totalReceived) };
}
