/**
 * Company type (tenants.company_type, SQL 175): "contractor" or "public_adjuster". Only the ChecksOps
 * platform owner sets it, from Tenant Management (owner 2026-12-01: "Platform tenant sets it. There should
 * be a drop down to select the type of company. If a company does both we will leave it as contractor so
 * they see the deductible."). A public adjuster does not receive the deductible, so the Outstanding tab
 * leaves it out unless the user turns it on.
 *
 * Pure, no imports: aws/tests load this file with --experimental-strip-types.
 */
export type CompanyType = "contractor" | "public_adjuster";

export const COMPANY_TYPE_LABELS: Record<CompanyType, string> = {
  contractor: "Contractor",
  public_adjuster: "Public adjuster",
};

export const COMPANY_TYPE_HELP =
  "Public adjusters do not collect the deductible, so it is left out of Outstanding by default. If a company does both, leave it as Contractor.";

/** The stored company type; anything missing or unknown is a contractor (today's behaviour). */
export const normalizeCompanyType = (value: unknown): CompanyType =>
  value === "public_adjuster" ? "public_adjuster" : "contractor";

/**
 * Whether Outstanding counts the deductible. The user's own choice in this browser ("1" on, "0" off)
 * always wins; with no stored choice the company type decides: on for a contractor, off for a public adjuster.
 */
export function outstandingShowDeductible(stored: string | null | undefined, companyType: unknown): boolean {
  if (stored === "1") return true;
  if (stored === "0") return false;
  return normalizeCompanyType(companyType) !== "public_adjuster";
}

/**
 * Whether staff see if the deductible has been collected (owner 2026-12-09: "Public adjusters do not need to
 * track if the deductible has been paid that is for contractors" and "Public adjusters should not see it but
 * should be able to add it to the ledger still"). The deductible amount itself stays editable, and the
 * homeowner's own page is unchanged ("Homeowner should be able to see and track it").
 */
export const tracksDeductibleCollection = (companyType: unknown): boolean =>
  normalizeCompanyType(companyType) !== "public_adjuster";

/** Where the Outstanding tab keeps this user's own deductible choice in this browser. */
export const outstandingDeductibleKey = (userId: string | null | undefined) =>
  `checksops.outstanding.showDeductible.${userId ?? "anonymous"}`;

/** The stored choice ("1", "0") or null; null too when storage cannot be read. Read only, never written here. */
export function readOutstandingDeductibleChoice(key: string): string | null {
  try {
    return globalThis.localStorage?.getItem(key) ?? null;
  } catch {
    return null;
  }
}
