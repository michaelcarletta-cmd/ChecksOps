/**
 * What "Select checks" / "Select all" does on the Checks page (owner 2026-12-03).
 *
 * The owner: "The select checks should be removed from Deposited. I want the select checks or select
 * all button to only be used for Endorsing and Ready for Deposit. For Endorsing, when we select checks
 * or select all it should be used to resend endorsing emails for the checks selected. It should not be
 * used to move the checks to other status. For Ready to deposit, if possible select multiple checks to
 * be deposited at once." Bulk deposit uses CheckAlt, the same as each check's Deposit button (owner's
 * choice, 2026-12-03).
 *
 * So:
 * - Only the Endorsing and Ready for Deposit lanes show the checkboxes.
 * - Endorsing: resend the endorsement email of every payee of the selected checks who was already
 *   sent one and has not signed, through the same check-endorsement action the per-payee
 *   "Resend Endorsement Request" button calls. No check changes status.
 * - Ready for Deposit: deposit the selected checks one after another through the same CheckAlt flow
 *   the per-check Deposit button runs (preflight, image prep, two-factor once, submit).
 *
 * No "@/" imports, so aws/tests can import this file. `client` is the app's data client.
 */

/** The lanes whose checks can be selected. */
export const BULK_SELECT_LANES = ["endorsements", "ready"] as const;

export const isBulkSelectLane = (tab: string | null | undefined): boolean =>
  (BULK_SELECT_LANES as readonly string[]).includes(String(tab ?? ""));

/** What a resend reads of an endorsement. */
export const ENDORSEMENT_RESEND_COLUMNS =
  "id, check_id, payee_name, payee_type, status, signed_at, request_sent_at, contact_email";

const OWNER_ENDORSEMENTS = "check_endorsements";
const PARTNER_ENDORSEMENTS = "aws_partner_check_endorsements";
const ID_BATCH = 100;
const PAGE_SIZE = 500;
const MAX_PAGES = 20;

export type EndorsementRow = {
  id: string;
  check_id: string;
  payee_name?: string | null;
  payee_type?: string | null;
  status?: string | null;
  signed_at?: string | null;
  request_sent_at?: string | null;
  contact_email?: string | null;
};

export type ResendSkipReason = "signed" | "mortgage_company" | "not_sent_yet" | "no_email";

/**
 * Which endorsements of the selected checks get the email again, and why the rest do not.
 * - signed, waived or declined: nothing to ask for.
 * - a mortgage company: endorsed by mail, never by email (the per-payee button is not shown either).
 * - never sent: "resend" only repeats a request someone already sent; the first send stays in the
 *   check, where the email address is entered.
 * - no email on file: nowhere to send it.
 */
export function planEndorsementResend(rows: EndorsementRow[]): {
  send: EndorsementRow[];
  skipped: Array<{ row: EndorsementRow; reason: ResendSkipReason }>;
} {
  const send: EndorsementRow[] = [];
  const skipped: Array<{ row: EndorsementRow; reason: ResendSkipReason }> = [];
  for (const row of rows) {
    const status = String(row.status ?? "").trim().toLowerCase();
    if (row.signed_at || ["signed", "endorsed", "complete", "completed", "waived", "rejected", "declined"].includes(status)) {
      skipped.push({ row, reason: "signed" });
    } else if (String(row.payee_type ?? "").trim().toLowerCase() === "mortgage_company") {
      skipped.push({ row, reason: "mortgage_company" });
    } else if (!row.request_sent_at) {
      skipped.push({ row, reason: "not_sent_yet" });
    } else if (!String(row.contact_email ?? "").trim()) {
      skipped.push({ row, reason: "no_email" });
    } else {
      send.push(row);
    }
  }
  return { send, skipped };
}

type Result = { data: unknown; error: unknown };
type Query = PromiseLike<Result> & {
  in(column: string, values: string[]): Query;
  order(column: string, options?: { ascending?: boolean }): Query;
  range(from: number, to: number): Query;
};
type Client = { from(table: string): { select(columns: string): Query } };

const chunk = <T>(items: T[], size: number): T[][] => {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
};

async function readAll(client: Client, table: string, ids: string[]): Promise<EndorsementRow[]> {
  const rows: EndorsementRow[] = [];
  for (const batch of chunk(ids, ID_BATCH)) {
    for (let page = 0; page < MAX_PAGES; page += 1) {
      const from = page * PAGE_SIZE;
      const { data, error } = await client.from(table).select(ENDORSEMENT_RESEND_COLUMNS)
        .in("check_id", batch).order("id").range(from, from + PAGE_SIZE - 1);
      if (error) throw error;
      const got = (Array.isArray(data) ? data : []) as EndorsementRow[];
      rows.push(...got);
      if (got.length < PAGE_SIZE) break;
    }
  }
  return rows;
}

/**
 * The endorsements of the given checks: this organization's own rows first, and for a check that
 * returned none (one a partner shared), the partner-safe view, as the check panel reads them.
 */
export async function fetchEndorsementsForChecks(client: unknown, checkIds: string[]): Promise<EndorsementRow[]> {
  const ids = [...new Set(checkIds.filter(Boolean))];
  if (!ids.length) return [];
  const db = client as Client;
  const own = await readAll(db, OWNER_ENDORSEMENTS, ids);
  const found = new Set(own.map((row) => String(row.check_id)));
  const missing = ids.filter((id) => !found.has(id));
  const partner = missing.length ? await readAll(db, PARTNER_ENDORSEMENTS, missing) : [];
  return [...own, ...partner];
}

export type ResendSummary = {
  checks: number;
  sent: number;
  failed: Array<{ checkId: string; payeeName: string; message: string }>;
  skipped: Record<ResendSkipReason, number>;
};

/**
 * Resend the endorsement emails of the selected checks, one request at a time, through
 * `sendOne` (the check-endorsement send_endorsement_request action). One failure does not stop the
 * others. Nothing here changes a check's status.
 */
export async function resendEndorsementEmails(
  checkIds: string[],
  deps: {
    fetchEndorsements: (checkIds: string[]) => Promise<EndorsementRow[]>;
    sendOne: (row: EndorsementRow) => Promise<{ error: string | null }>;
  },
): Promise<ResendSummary> {
  const ids = [...new Set(checkIds.filter(Boolean))];
  const rows = await deps.fetchEndorsements(ids);
  const wanted = new Set(ids);
  const plan = planEndorsementResend(rows.filter((row) => wanted.has(String(row.check_id))));
  const skipped: Record<ResendSkipReason, number> = { signed: 0, mortgage_company: 0, not_sent_yet: 0, no_email: 0 };
  for (const { reason } of plan.skipped) skipped[reason] += 1;
  const summary: ResendSummary = { checks: ids.length, sent: 0, failed: [], skipped };
  for (const row of plan.send) {
    let error: string | null;
    try {
      ({ error } = await deps.sendOne(row));
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    }
    if (error) summary.failed.push({ checkId: String(row.check_id), payeeName: String(row.payee_name ?? ""), message: error });
    else summary.sent += 1;
  }
  return summary;
}

/** One line for the toast. */
export function describeResendSummary(summary: ResendSummary): { ok: boolean; title: string; description: string } {
  const parts: string[] = [];
  if (summary.skipped.not_sent_yet) parts.push(`${summary.skipped.not_sent_yet} never sent (open the check to send the first request)`);
  if (summary.skipped.no_email) parts.push(`${summary.skipped.no_email} with no email on file`);
  if (summary.skipped.mortgage_company) parts.push(`${summary.skipped.mortgage_company} mortgage compan${summary.skipped.mortgage_company === 1 ? "y" : "ies"} (endorsed by mail)`);
  if (summary.skipped.signed) parts.push(`${summary.skipped.signed} already endorsed`);
  if (summary.failed.length) {
    const first = summary.failed[0];
    parts.unshift(`${summary.failed.length} failed${first.message ? `: ${first.payeeName ? `${first.payeeName}: ` : ""}${first.message}` : ""}`);
  }
  const s = summary.sent === 1 ? "" : "s";
  const title = summary.sent
    ? `Resent ${summary.sent} endorsement email${s} for ${summary.checks} check${summary.checks === 1 ? "" : "s"}`
    : "No endorsement emails were resent";
  return { ok: summary.failed.length === 0 && summary.sent > 0, title, description: parts.join(" · ") };
}

export type DepositOneResult = {
  ok: boolean;
  submitted?: boolean;
  held?: boolean;
  error?: string | null;
  message?: string | null;
};

export type BulkDepositSummary = {
  requested: number;
  submitted: string[];
  held: string[];
  failed: Array<{ checkId: string; message: string }>;
  /** Checks not tried because two-factor verification was declined. */
  notTried: string[];
  skippedShared: string[];
};

/**
 * Deposit the selected checks one after another through `depositOne` (the CheckAlt flow of the
 * per-check Deposit button). Checks another organization shared are skipped: only the owner deposits.
 * A refusal for one check does not stop the rest; a declined verification code stops the batch, since
 * every later deposit would need the same code.
 */
export async function depositChecksInSequence(
  checks: Array<{ id: string; owned: boolean }>,
  depositOne: (checkId: string) => Promise<DepositOneResult>,
  onProgress?: (done: number, total: number) => void,
): Promise<BulkDepositSummary> {
  const seen = new Set<string>();
  const unique = checks.filter((c) => c.id && !seen.has(c.id) && seen.add(c.id));
  const owned = unique.filter((c) => c.owned).map((c) => c.id);
  const summary: BulkDepositSummary = {
    requested: unique.length,
    submitted: [],
    held: [],
    failed: [],
    notTried: [],
    skippedShared: unique.filter((c) => !c.owned).map((c) => c.id),
  };
  for (let i = 0; i < owned.length; i += 1) {
    const id = owned[i];
    onProgress?.(i, owned.length);
    let result: DepositOneResult;
    try {
      result = await depositOne(id);
    } catch (e) {
      result = { ok: false, error: "deposit_failed", message: e instanceof Error ? e.message : String(e) };
    }
    if (result.ok && result.held) summary.held.push(id);
    else if (result.ok) summary.submitted.push(id);
    else {
      summary.failed.push({ checkId: id, message: String(result.message || result.error || "Deposit failed.") });
      if (result.error === "totp_required") {
        summary.notTried.push(...owned.slice(i + 1));
        break;
      }
    }
  }
  onProgress?.(owned.length, owned.length);
  return summary;
}

/** One line for the toast; `label` names a check (its number) in the failure detail. */
export function describeBulkDepositSummary(
  summary: BulkDepositSummary,
  label: (checkId: string) => string,
): { ok: boolean; title: string; description: string } {
  const n = (count: number) => `${count} check${count === 1 ? "" : "s"}`;
  const parts: string[] = [];
  if (summary.held.length) parts.push(`${n(summary.held.length)} prepared; provider deposit is still disabled`);
  if (summary.failed.length) {
    const first = summary.failed[0];
    parts.push(`${summary.failed.length} not deposited (${label(first.checkId)}: ${first.message})`);
  }
  if (summary.notTried.length) parts.push(`${n(summary.notTried.length)} not tried: verification was not completed`);
  if (summary.skippedShared.length) parts.push(`${n(summary.skippedShared.length)} shared by a partner skipped (only the owner deposits)`);
  const title = summary.submitted.length
    ? `${n(summary.submitted.length)} queued for deposit`
    : summary.held.length ? "Verification complete" : "No checks were deposited";
  return {
    ok: summary.failed.length === 0 && summary.notTried.length === 0 && summary.skippedShared.length === 0,
    title,
    description: parts.join(" · "),
  };
}
