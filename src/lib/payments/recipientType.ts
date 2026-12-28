/**
 * One Type per company in Payments & Financials (owner 2026-12-28: a company paid through ChecksOps as
 * a partner and also paid outside ChecksOps was tracked as both Partner and Contractor; "keep it all
 * under one Type, like Contractor").
 *
 * A payment sent to a partner has no type anyone chose, so it takes the type recorded on that
 * company's other payments (disbursement_splits), and "contractor" when there is none. Companies are
 * matched by recipientNameKey, as the recipient report groups them. Display only: no payment record
 * is changed.
 *
 * Pure: no data access.
 */
import { recipientNameKey } from "./activeStakeholders.ts";

export const DEFAULT_PARTNER_TYPE = "contractor";

/** Types that never describe a partner company: a homeowner or the tenant's own accounts. */
export const NON_COMPANY_TYPES: ReadonlySet<string> = new Set(["insured", "client", "overhead", "operating"]);
/** Used only when nothing more specific was recorded for the company. */
const GENERIC_TYPES: ReadonlySet<string> = new Set(["other", "partner"]);

/** The type to show for a partner payment, by the names the company is known under, best name first. */
export type PartnerTypeLookup = (...names: Array<string | null | undefined>) => string;

export const defaultPartnerType: PartnerTypeLookup = () => DEFAULT_PARTNER_TYPE;

export interface RecordedTypeRow {
  recipient_name?: string | null;
  recipient_type?: string | null;
  stakeholder_accounts?: { nickname?: string | null; custname?: string | null; account_type?: string | null } | null;
}

/**
 * Lookup over the recorded payments. A company recorded under several types gets the one most of its
 * payments use; on a tie, the one listed first (callers pass newest first).
 */
export function partnerTypeLookup(rows: RecordedTypeRow[] | null | undefined): PartnerTypeLookup {
  const counts = new Map<string, Map<string, number>>();
  for (const r of rows ?? []) {
    const acct = r.stakeholder_accounts;
    // Name and type as the ledger and the recipient report read them.
    const key = recipientNameKey(acct?.nickname ?? acct?.custname ?? r.recipient_name);
    const type = acct?.account_type ?? r.recipient_type ?? "other";
    if (!key || NON_COMPANY_TYPES.has(type)) continue;
    const types = counts.get(key) ?? new Map<string, number>();
    types.set(type, (types.get(type) ?? 0) + 1);
    counts.set(key, types);
  }
  const best = new Map<string, string>();
  for (const [key, types] of counts) {
    const all = [...types.entries()];
    const specific = all.filter(([t]) => !GENERIC_TYPES.has(t));
    best.set(key, (specific.length ? specific : all).reduce((a, b) => (b[1] > a[1] ? b : a))[0]);
  }
  return (...names) => {
    for (const name of names) {
      const type = best.get(recipientNameKey(name));
      if (type) return type;
    }
    return DEFAULT_PARTNER_TYPE;
  };
}
