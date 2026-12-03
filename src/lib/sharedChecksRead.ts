/**
 * The Checks page's read of the checks other organizations share with this one.
 *
 * Owner report 2026-12-03: the Condition One Commercial screen "is taking a while to load for
 * partner shared checks" and "keeps refreshing". The read used to select every column of each
 * shared check (the OCR text of both sides included) and then ask for each check's payees in a
 * request of its own, and the Checks page repeats it every few seconds to stay current. With about
 * a hundred shared checks that was about a hundred requests per refresh.
 *
 * Now: the queue's own columns only, and the partner-safe payees (aws_partner_check_payees) of a
 * whole batch of checks in one request. A check's detail panel still reads its full row.
 *
 * The data API returns at most 500 rows per read (aws/functions/api/data.mjs MAX_PAGE_LIMIT), so the
 * shares and the payees are read in pages and the checks in batches of ids.
 *
 * Nothing here changes who can read what: the same tables and views, under the same policies.
 * `client` is the app's data client. No "@/" imports, so aws/tests can import this file.
 */

/** The queue row's columns (CheckItem); the same list the owned queue selects. */
export const SHARED_CHECK_QUEUE_COLUMNS = [
  "id",
  "claim_id",
  "tenant_id",
  "front_image_path",
  "back_image_path",
  "carrier_name",
  "check_number",
  "amount",
  "issue_date",
  "expiration_days",
  "detected_claim_number",
  "payee_line",
  "is_multi_payee",
  "ocr_status",
  "deposit_recommendation",
  "deposit_recommendation_reasons",
  "status",
  "check_stage",
  "created_at",
  "updated_at",
  "uploaded_by",
  "reviewed_by",
  "reviewed_at",
  "review_notes",
  "endorsement_packet_path",
  "endorsement_override",
  "funds_type",
  "property_address",
  "payment_classification",
  "payee_address",
  "deposited_at",
  "deposited_by_tenant_id",
  "partner_status",
  "partner_status_label",
  "partner_status_updated_at",
  "external_origin",
  "check_source",
  "cash_job_id",
  "cash_job_payment_class",
] as const;

export const SHARED_CHECK_QUEUE_SELECT =
  `${SHARED_CHECK_QUEUE_COLUMNS.join(", ")}, check_payees(payee_name, payee_type, endorsement_status), checkalt_deposits(id, status, submitted_at, approved_at, updated_at)`;

/** What a queue row reads of a payee, plus the ids the batch is grouped by. */
export const PARTNER_PAYEE_QUEUE_COLUMNS = "id, check_id, payee_name, payee_type, endorsement_status";

export const PARTNER_CHECK_PAYEES_VIEW = "aws_partner_check_payees";

/** Rows per read: the data API's maximum. */
export const SHARED_READ_PAGE_SIZE = 500;
/** Check ids per batch: short enough for one request, and at most 500 checks come back. */
export const SHARED_CHECK_ID_BATCH = 100;
/** Stops a paged read that never ends (20 pages = 10,000 rows). */
const MAX_PAGES = 20;

type Result = { data: unknown; error: unknown };
type Query = PromiseLike<Result> & {
  eq(column: string, value: string): Query;
  is(column: string, value: null): Query;
  in(column: string, values: string[]): Query;
  order(column: string, options?: { ascending?: boolean }): Query;
  limit(count: number): Query;
  range(from: number, to: number): Query;
};
type Client = { from(table: string): { select(columns: string): Query } };

type Row = Record<string, unknown>;

export type SharedCheckRow = Row & {
  id: string;
  _shared: true;
  _sourceTenantName: string;
};

const chunk = <T>(items: T[], size: number): T[][] => {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
};

/** Every row of a read, page by page, in a stable order. Throws the read's error. */
async function readAllPages(build: () => Query): Promise<Row[]> {
  const rows: Row[] = [];
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const from = page * SHARED_READ_PAGE_SIZE;
    const { data, error } = await build().range(from, from + SHARED_READ_PAGE_SIZE - 1);
    if (error) throw error;
    const batch = (Array.isArray(data) ? data : []) as Row[];
    rows.push(...batch);
    if (batch.length < SHARED_READ_PAGE_SIZE) break;
  }
  return rows;
}

/**
 * The partner-safe payees of the given checks, grouped by check id: one read per batch of checks
 * instead of one per check. Best effort, as the per-check read was: a failed read leaves those
 * checks without payees and never fails the list.
 */
export async function fetchPartnerPayeesByCheck(client: unknown, checkIds: string[]): Promise<Map<string, Row[]>> {
  const byCheck = new Map<string, Row[]>();
  const ids = [...new Set(checkIds.filter(Boolean))];
  await Promise.all(chunk(ids, SHARED_CHECK_ID_BATCH).map(async (batch) => {
    let rows: Row[] = [];
    try {
      rows = await readAllPages(() =>
        (client as Client).from(PARTNER_CHECK_PAYEES_VIEW).select(PARTNER_PAYEE_QUEUE_COLUMNS).in("check_id", batch).order("id"));
    } catch {
      return;
    }
    for (const payee of rows) {
      const key = String(payee.check_id ?? "");
      if (!key) continue;
      const list = byCheck.get(key) ?? [];
      list.push(payee);
      byCheck.set(key, list);
    }
  }));
  return byCheck;
}

const time = (value: unknown): number => {
  const t = value ? new Date(String(value)).getTime() : NaN;
  return Number.isFinite(t) ? t : 0;
};

/**
 * The checks actively shared with `tenantId` (shared_checks, not revoked), newest first, each
 * marked `_shared` and named after the sharing organization (tenants_public). A check this
 * organization does not own whose check_payees embed came back empty (the owner's rows are not the
 * partner's to read) gets its payees from the partner-safe view.
 */
export async function fetchSharedChecksForQueue(client: unknown, tenantId: string): Promise<SharedCheckRow[]> {
  const db = client as Client;
  const shares = await readAllPages(() =>
    db.from("shared_checks").select("check_id, source_tenant_id").eq("target_tenant_id", tenantId).is("revoked_at", null).order("check_id"));
  if (!shares.length) return [];

  const sourceOf = new Map<string, string | null>();
  for (const share of shares) {
    if (share.check_id) sourceOf.set(String(share.check_id), (share.source_tenant_id as string | null) ?? null);
  }
  const checkIds = [...sourceOf.keys()];
  const sourceIds = [...new Set([...sourceOf.values()].filter(Boolean))] as string[];

  const [checkBatches, payeesByCheck, sourceTenants] = await Promise.all([
    Promise.all(chunk(checkIds, SHARED_CHECK_ID_BATCH).map(async (batch) => {
      const { data, error } = await db.from("check_intake_items").select(SHARED_CHECK_QUEUE_SELECT).in("id", batch).limit(SHARED_READ_PAGE_SIZE);
      if (error) throw error;
      return (Array.isArray(data) ? data : []) as Row[];
    })),
    fetchPartnerPayeesByCheck(db, checkIds),
    sourceIds.length
      ? db.from("tenants_public").select("id, name").in("id", sourceIds).limit(SHARED_READ_PAGE_SIZE)
      : Promise.resolve({ data: [], error: null } as Result),
  ]);

  const tenantNames = new Map<string, string>();
  for (const tenant of (Array.isArray(sourceTenants.data) ? sourceTenants.data : []) as Row[]) {
    if (tenant?.id && tenant.name) tenantNames.set(String(tenant.id), String(tenant.name));
  }

  const seen = new Set<string>();
  const rows: SharedCheckRow[] = [];
  for (const check of checkBatches.flat()) {
    const id = String(check?.id ?? "");
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const own = check.tenant_id === tenantId;
    const embedded = Array.isArray(check.check_payees) ? check.check_payees : [];
    const partnerPayees = own || embedded.length > 0 ? null : payeesByCheck.get(id);
    const source = sourceOf.get(id);
    rows.push({
      ...check,
      ...(partnerPayees?.length ? { check_payees: partnerPayees } : {}),
      id,
      _shared: true,
      _sourceTenantName: (source && tenantNames.get(source)) || "Partner",
    });
  }
  return rows.sort((a, b) => time(b.created_at) - time(a.created_at));
}
