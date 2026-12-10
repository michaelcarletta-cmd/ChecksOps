/**
 * Mortgage companies named on a check (owner 2026-12-07, SQL 186): the upload form saves the 1st and 2nd mortgage
 * company as the check's `mortgage_company` payees, and the loss draft screen offers the one its loss draft does not
 * carry as the 2nd mortgage company.
 *
 * Routing the check to Loss Draft creates its loss draft from a `mortgage_company` payee (trg_auto_create_loss_draft);
 * the 2nd loss draft is added from the 1st (aws_add_second_loss_draft). OCR adds the names it reads as `unknown`
 * payees and skips a name the check already has (same key as below), so a name typed here is not added twice.
 *
 * No "@/" imports: aws/tests load this file with --experimental-strip-types.
 */

export const MORTGAGE_COMPANY_PAYEE_TYPE = "mortgage_company";
export const MORTGAGE_COMPANY_NAME_MAX = 200;

/** The same key OCR uses to skip a payee the check already has (ocr-descriptive-persist.mjs normalizePayeeKey). */
export const mortgageCompanyKey = (name: unknown): string =>
  String(name ?? "").trim().replace(/\s+/g, " ").toLowerCase();

/**
 * The names the upload form saves, in order: each trimmed (inner spaces collapsed), empty ones and repeats dropped,
 * at most two. A name over 200 characters is refused (the API's payee_name limit) rather than cut.
 */
export function mortgageCompanyNamesToSave(
  first: unknown,
  second: unknown,
): { names: string[]; error: string | null } {
  const names: string[] = [];
  const seen = new Set<string>();
  for (const raw of [first, second]) {
    const name = String(raw ?? "").trim().replace(/\s+/g, " ");
    if (!name) continue;
    if (name.length > MORTGAGE_COMPANY_NAME_MAX) {
      return { names: [], error: `A mortgage company name can be at most ${MORTGAGE_COMPANY_NAME_MAX} characters.` };
    }
    const key = mortgageCompanyKey(name);
    if (seen.has(key)) continue;
    seen.add(key);
    names.push(name);
  }
  return { names, error: null };
}

export type CheckPayeeRow = { payee_name?: string | null; payee_type?: string | null; created_at?: string | null };

/**
 * The 2nd mortgage company to offer on a 1st loss draft: the check's first `mortgage_company` payee (oldest first)
 * whose name is not the loss draft's own, or null when there is none.
 */
export function suggestedSecondMortgageCompany(
  payees: readonly CheckPayeeRow[] | null | undefined,
  firstServicer: string | null | undefined,
): string | null {
  const own = mortgageCompanyKey(firstServicer);
  const rows = [...(payees ?? [])]
    .filter((p) => p?.payee_type === MORTGAGE_COMPANY_PAYEE_TYPE && mortgageCompanyKey(p.payee_name))
    .sort((a, b) => String(a.created_at ?? "").localeCompare(String(b.created_at ?? "")));
  const other = rows.find((p) => mortgageCompanyKey(p.payee_name) !== own);
  return other ? String(other.payee_name).trim().replace(/\s+/g, " ") : null;
}

export type CheckLossDraftRow = {
  id?: string | null;
  mortgage_servicer?: string | null;
  endorsement_order?: number | null;
  predecessor_loss_draft_id?: string | null;
};

/**
 * After review routes a check to Loss Draft (owner 2026-12-10): the trigger creates one loss draft, from one of the
 * check's mortgage_company payees. When the reviewer named two mortgage companies, the 2nd gets its own loss draft
 * (2 of 2) the same way the loss draft screen's "Add 2nd mortgage company" does, so nobody types it again.
 *
 * Returns the 1st loss draft and the name to add, or null: no loss draft, more than one already (a 2nd exists), the
 * only one is not a 1st (it has a predecessor or an order other than 1), or the check names no other mortgage company.
 */
export function secondMortgageCompanyToAdd(
  lossDrafts: readonly CheckLossDraftRow[] | null | undefined,
  payees: readonly CheckPayeeRow[] | null | undefined,
): { firstLossDraftId: string; mortgageServicer: string } | null {
  const drafts = (lossDrafts ?? []).filter((d) => d?.id);
  if (drafts.length !== 1) return null;
  const first = drafts[0];
  if (first.predecessor_loss_draft_id) return null;
  if (first.endorsement_order != null && first.endorsement_order !== 1) return null;
  const name = suggestedSecondMortgageCompany(payees, first.mortgage_servicer);
  if (!name || name.length > MORTGAGE_COMPANY_NAME_MAX) return null;
  return { firstLossDraftId: String(first.id), mortgageServicer: name };
}
