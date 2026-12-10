/**
 * Loss draft mortgage company contact (owner 2026-12-10): "for loss draft, a user needs to be able to edit the
 * mortgage company contact info and link to directory if it is there."
 *
 * A loss draft either links a mortgage company directory entry (`mortgage_company_id`, shared by every claim) or
 * carries its own contact in `loss_draft_contact`, `loss_draft_phone`, `loss_draft_email` and `loss_draft_fax`.
 * These helpers build the loss draft's own contact update, the directory search term, and the directory entry that
 * matches the loss draft's mortgage company name.
 *
 * No "@/" imports: aws/tests load this file with --experimental-strip-types.
 */

/** The API's limits for the loss draft's own contact columns (write-check-workflow.mjs). */
export const LOSS_DRAFT_CONTACT_LIMITS = {
  loss_draft_contact: 200,
  loss_draft_phone: 40,
  loss_draft_email: 200,
  loss_draft_fax: 40,
} as const;

export type LossDraftContactForm = { contact: string; phone: string; email: string; fax: string };

export type LossDraftContactRow = {
  loss_draft_contact?: string | null;
  loss_draft_phone?: string | null;
  loss_draft_email?: string | null;
  loss_draft_fax?: string | null;
};

export type LossDraftContactPayload = {
  loss_draft_contact: string | null;
  loss_draft_phone: string | null;
  loss_draft_email: string | null;
  loss_draft_fax: string | null;
};

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function lossDraftContactForm(row: LossDraftContactRow | null | undefined): LossDraftContactForm {
  return {
    contact: row?.loss_draft_contact ?? "",
    phone: row?.loss_draft_phone ?? "",
    email: row?.loss_draft_email ?? "",
    fax: row?.loss_draft_fax ?? "",
  };
}

/** The update for the loss draft's own contact: each value trimmed, empty ones cleared. Refuses, never cuts. */
export function lossDraftContactPayload(
  form: LossDraftContactForm,
): { payload: LossDraftContactPayload | null; error: string | null } {
  const payload: LossDraftContactPayload = {
    loss_draft_contact: String(form.contact ?? "").trim() || null,
    loss_draft_phone: String(form.phone ?? "").trim() || null,
    loss_draft_email: String(form.email ?? "").trim() || null,
    loss_draft_fax: String(form.fax ?? "").trim() || null,
  };
  const labels: Record<keyof LossDraftContactPayload, string> = {
    loss_draft_contact: "Contact",
    loss_draft_phone: "Phone",
    loss_draft_email: "Email",
    loss_draft_fax: "Fax",
  };
  for (const key of Object.keys(payload) as (keyof LossDraftContactPayload)[]) {
    const value = payload[key];
    const max = LOSS_DRAFT_CONTACT_LIMITS[key];
    if (value && value.length > max) return { payload: null, error: `${labels[key]} can be at most ${max} characters.` };
  }
  if (payload.loss_draft_email && !EMAIL_RE.test(payload.loss_draft_email)) {
    return { payload: null, error: "Enter a valid email address." };
  }
  return { payload, error: null };
}

/**
 * The text to search the directory with: trimmed, inner spaces collapsed, without the characters a name filter
 * treats as wildcards or separators. Null when fewer than 2 characters remain.
 */
export function directorySearchTerm(input: unknown): string | null {
  const term = String(input ?? "").replace(/[%_,()*\\]/g, " ").trim().replace(/\s+/g, " ").slice(0, 100).trim();
  return term.length >= 2 ? term : null;
}

const NAME_NOISE = new Set([
  "the", "of", "and", "a", "na", "n", "llc", "inc", "corp", "co", "company", "corporation", "ltd", "fsb",
  "bank", "mortgage", "mortgages", "home", "loans", "loan", "lending", "servicing", "services", "financial", "group",
]);

/** The name's significant words, lower case, without punctuation or common business words. */
export function directoryNameWords(name: unknown): string[] {
  return String(name ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter((w) => w.length >= 2 && !NAME_NOISE.has(w));
}

/** The word to look the loss draft's mortgage company up by: its longest significant word, or null. */
export function directoryLookupWord(name: unknown): string | null {
  const words = directoryNameWords(name).filter((w) => w.length >= 3);
  if (words.length === 0) return null;
  return words.reduce((best, w) => (w.length > best.length ? w : best));
}

/**
 * The directory entry that names the same mortgage company, or null. An entry matches when its significant words
 * equal the loss draft's, or one name's words all appear in the other's ("Rocket" and "Rocket Mortgage, LLC").
 * When more than one entry matches, an exact match wins; otherwise nothing is suggested.
 */
export function bestDirectoryMatch<T extends { id: string; name: string | null }>(
  servicerName: unknown,
  companies: readonly T[] | null | undefined,
): T | null {
  const target = directoryNameWords(servicerName);
  if (target.length === 0) return null;
  const targetKey = target.join(" ");
  const exact: T[] = [];
  const partial: T[] = [];
  for (const company of companies ?? []) {
    const words = directoryNameWords(company?.name);
    if (!company?.id || words.length === 0) continue;
    if (words.join(" ") === targetKey) exact.push(company);
    else if (words.every((w) => target.includes(w)) || target.every((w) => words.includes(w))) partial.push(company);
  }
  if (exact.length === 1) return exact[0];
  if (exact.length === 0 && partial.length === 1) return partial[0];
  return null;
}
