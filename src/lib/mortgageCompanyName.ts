/**
 * Mortgage company names compared for duplicates: any case, spaces and punctuation ignored, so
 * "Wilmington Savings Fund Society, F.S.B." and "wilmington savings fund society fsb" are the same.
 */
export const mortgageCompanyNameKey = (name: string | null | undefined): string =>
  String(name ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");

/** How many entries share each name key. */
export function mortgageCompanyNameCounts(
  companies: ReadonlyArray<{ name: string | null | undefined }>,
): Map<string, number> {
  const counts = new Map<string, number>();
  for (const c of companies) {
    const key = mortgageCompanyNameKey(c.name);
    if (!key) continue;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
}
