/**
 * Reads what the Checks "Outstanding" tab lists (outstandingClaims.ts), website only: the company's
 * checks that are linked to a claim (page by page: the data API returns at most 500 rows a read),
 * then those claims and their settlements in id chunks. The same tables and columns the Claim Ledger
 * card reads; nothing is written.
 *
 * Owner 2026-12-19 ("none of the claim check files showing in outstanding for condition one when freedom has shared
 * them in checks"): the list also holds the claims of checks any partner shares with this company. Their claims and
 * settlements are not this company's to read, so each comes from get_check_claim_settlement, the read-only lookup
 * the Claim Ledger card uses for a shared check (it checks the share itself). Best effort: a failed read leaves the
 * list with this company's own claims and says so.
 *
 * No "@/" imports: aws/tests load this file with --experimental-strip-types.
 */
import { fetchQueueList, type QueuePage } from "./mortgageOpsQueuePaging.ts";
import {
  buildOutstandingClaimRows,
  buildSharedOutstandingClaimRows,
  outstandingRowOrder,
  type OutstandingSharedLedgerInput,
  type OutstandingCheckInput,
  type OutstandingClaimInput,
  type OutstandingClaimRow,
  type OutstandingSettlementInput,
  type OutstandingShareInput,
} from "./outstandingClaims.ts";

/** The claim-linked check columns, with the payee line and payees an insured name can come from (as the Checks lanes read them). */
export const OUTSTANDING_CHECK_COLUMNS = "id, claim_id, check_number, amount, carrier_name, issue_date, status, check_stage, created_at, payee_line, check_payees(payee_name, payee_type)";
export const OUTSTANDING_CLAIM_COLUMNS = "id, claim_number, policyholder_name, policyholder_address";
/** React Query key of the Outstanding list (with the tenant id). */
export const OUTSTANDING_CLAIMS_QUERY_KEY = "outstanding-claims";
/** Claim ids per read of claims / claim_settlements. */
export const OUTSTANDING_ID_CHUNK = 50;
/** Chunk reads in flight at once. */
export const OUTSTANDING_CHUNK_CONCURRENCY = 4;

/** The read-only lookup of a shared check's claim ledger (the Claim Ledger card's, for a partner). */
export const SHARED_CLAIM_LEDGER_RPC = "get_check_claim_settlement";
/** The shared check columns: the claim-linked check columns plus the owner, so this company's own checks are skipped. */
export const OUTSTANDING_SHARED_CHECK_COLUMNS = `tenant_id, ${OUTSTANDING_CHECK_COLUMNS}`;

/** The part of the Supabase client this loader uses. */
export type OutstandingClient = {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- the Supabase query builder
  from: (table: string) => any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- the Supabase rpc builder
  rpc?: (fn: string, args: Record<string, unknown>) => PromiseLike<{ data: any; error: unknown }>;
};

export interface OutstandingClaimsResult {
  rows: OutstandingClaimRow[];
  /** True when the company has more linked checks than were loaded: balances may be overstated. */
  incomplete: boolean;
  checkCount: number;
  claimCount: number;
  /** False when the partner shares or names could not be read: rows then list no partners. */
  partnersLoaded: boolean;
  /** Claims listed through a partner's share (not this company's own). */
  sharedClaimCount: number;
  /** False when the checks partners share with this company could not all be read: some of their claims may be missing. */
  sharedLoaded: boolean;
}

type ShareRow = OutstandingShareInput & { id: string };

/**
 * The partners this company's checks are actively shared with (shared_checks it is the source of, not revoked)
 * and their names (tenants_public). Best effort: a failed read leaves the list without partners, not broken.
 */
async function loadPartnerShares(client: OutstandingClient, tenantId: string): Promise<{ shares: ShareRow[]; partnerNames: Array<{ id: string; name?: string | null }>; ok: boolean }> {
  try {
    const shares = await fetchQueueList<ShareRow>((from, to) => client
      .from("shared_checks")
      .select("id, check_id, target_tenant_id", { count: "exact" })
      .eq("source_tenant_id", tenantId)
      .is("revoked_at", null)
      .order("id", { ascending: true })
      .range(from, to) as PromiseLike<QueuePage<ShareRow>>);
    if (shares.error) return { shares: [], partnerNames: [], ok: false };
    const partnerIds = [...new Set(shares.rows.map((share) => String(share.target_tenant_id || "")).filter(Boolean))];
    const partnerNames = await readInChunks<{ id: string; name?: string | null }>(partnerIds, (chunk) => client.from("tenants_public").select("id, name").in("id", chunk));
    return { shares: shares.rows, partnerNames, ok: !shares.incomplete };
  } catch {
    return { shares: [], partnerNames: [], ok: false };
  }
}

type SharedShareRow = { id: string; check_id?: string | null; source_tenant_id?: string | null };
type SharedCheckRow = OutstandingCheckInput & { tenant_id?: string | null };
type LedgerReply = {
  claim?: OutstandingSharedLedgerInput["claim"];
  settlement?: OutstandingSharedLedgerInput["settlement"];
  sibling_checks?: OutstandingCheckInput[] | null;
} | null;

/**
 * The claims of the checks partners actively share with this company (shared_checks it is the target of, not revoked),
 * leaving out its own checks and the claims it already lists, each with its ledger from get_check_claim_settlement
 * (asked once per claim, for the newest shared check on it), and the sharing companies' names.
 */
async function loadSharedInLedgers(client: OutstandingClient, tenantId: string, ownClaimIds: Set<string>): Promise<{
  ledgers: OutstandingSharedLedgerInput[]; partnerNames: Array<{ id: string; name?: string | null }>; ok: boolean;
}> {
  try {
    const shares = await fetchQueueList<SharedShareRow>((from, to) => client
      .from("shared_checks")
      .select("id, check_id, source_tenant_id", { count: "exact" })
      .eq("target_tenant_id", tenantId)
      .is("revoked_at", null)
      .order("id", { ascending: true })
      .range(from, to) as PromiseLike<QueuePage<SharedShareRow>>);
    if (shares.error) return { ledgers: [], partnerNames: [], ok: false };
    const sourceOf = new Map<string, string>();
    for (const share of shares.rows) {
      if (share.check_id && share.source_tenant_id && !sourceOf.has(String(share.check_id))) sourceOf.set(String(share.check_id), String(share.source_tenant_id));
    }
    if (!sourceOf.size) return { ledgers: [], partnerNames: [], ok: !shares.incomplete };
    if (typeof client.rpc !== "function") return { ledgers: [], partnerNames: [], ok: false };

    const checks = await readInChunks<SharedCheckRow>([...sourceOf.keys()], (chunk) => client
      .from("check_intake_items").select(OUTSTANDING_SHARED_CHECK_COLUMNS).in("id", chunk).not("claim_id", "is", null));
    const byClaim = new Map<string, SharedCheckRow[]>();
    const seen = new Set<string>();
    for (const check of checks) {
      const claimId = String(check?.claim_id || "");
      if (!check?.id || !claimId || seen.has(String(check.id)) || check.tenant_id === tenantId || ownClaimIds.has(claimId)) continue;
      seen.add(String(check.id));
      byClaim.set(claimId, [...(byClaim.get(claimId) ?? []), check]);
    }

    const groups = [...byClaim.values()].map((group) => [...group].sort((a, b) =>
      String(b.created_at || "").localeCompare(String(a.created_at || "")) || String(b.id).localeCompare(String(a.id))));
    const ledgers: OutstandingSharedLedgerInput[] = [];
    let ok = !shares.incomplete;
    for (let i = 0; i < groups.length; i += OUTSTANDING_CHUNK_CONCURRENCY) {
      const replies = await Promise.all(groups.slice(i, i + OUTSTANDING_CHUNK_CONCURRENCY).map(async (group) => {
        try {
          const { data, error } = await client.rpc!(SHARED_CLAIM_LEDGER_RPC, { p_check_id: group[0].id });
          return { group, reply: error ? undefined : (data as LedgerReply) };
        } catch {
          return { group, reply: undefined };
        }
      }));
      for (const { group, reply } of replies) {
        if (reply === undefined) { ok = false; continue; }
        if (!reply?.claim) continue; // No longer visible or no longer linked: nothing to list.
        ledgers.push({
          sourceTenantId: sourceOf.get(String(group[0].id)) ?? null,
          sharedChecks: group,
          claim: reply.claim,
          settlement: reply.settlement ?? null,
          claimChecks: Array.isArray(reply.sibling_checks) ? reply.sibling_checks : [],
        });
      }
    }

    const sourceIds = [...new Set(ledgers.map((l) => l.sourceTenantId).filter(Boolean))] as string[];
    let partnerNames: Array<{ id: string; name?: string | null }> = [];
    try {
      partnerNames = await readInChunks<{ id: string; name?: string | null }>(sourceIds, (chunk) => client.from("tenants_public").select("id, name").in("id", chunk));
    } catch {
      // Names only: the rows still list, under "Partner".
    }
    return { ledgers, partnerNames, ok };
  } catch {
    return { ledgers: [], partnerNames: [], ok: false };
  }
}

const chunksOf = <T,>(items: T[], size: number): T[][] => {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
};

async function readInChunks<T>(ids: string[], read: (chunk: string[]) => PromiseLike<{ data: T[] | null; error: unknown }>): Promise<T[]> {
  const chunks = chunksOf(ids, OUTSTANDING_ID_CHUNK);
  const rows: T[] = [];
  for (let i = 0; i < chunks.length; i += OUTSTANDING_CHUNK_CONCURRENCY) {
    const results = await Promise.all(chunks.slice(i, i + OUTSTANDING_CHUNK_CONCURRENCY).map((chunk) => read(chunk)));
    for (const result of results) {
      if (result.error) throw result.error;
      rows.push(...(result.data ?? []));
    }
  }
  return rows;
}

export async function loadOutstandingClaims(
  client: OutstandingClient,
  tenantId: string,
  opts: { insuredNameFromPayeeLine?: (payeeLine: string | null | undefined) => string | null } = {},
): Promise<OutstandingClaimsResult> {
  const checks = await fetchQueueList<OutstandingCheckInput>((from, to) => client
    .from("check_intake_items")
    .select(OUTSTANDING_CHECK_COLUMNS, { count: "exact" })
    .eq("tenant_id", tenantId)
    .not("claim_id", "is", null)
    .order("created_at", { ascending: false })
    .order("id", { ascending: true })
    .range(from, to) as PromiseLike<QueuePage<OutstandingCheckInput>>);
  if (checks.error) throw checks.error;

  const claimIds = [...new Set(checks.rows.map((check) => String(check.claim_id || "")).filter(Boolean))];
  const [claims, settlements, partners, sharedIn] = await Promise.all([
    readInChunks<OutstandingClaimInput>(claimIds, (chunk) => client.from("claims").select(OUTSTANDING_CLAIM_COLUMNS).in("id", chunk)),
    readInChunks<OutstandingSettlementInput>(claimIds, (chunk) => client.from("claim_settlements").select("*").in("claim_id", chunk)),
    loadPartnerShares(client, tenantId),
    loadSharedInLedgers(client, tenantId, new Set(claimIds)),
  ]);
  const ownRows = buildOutstandingClaimRows({
    claims, settlements, checks: checks.rows, insuredNameFromPayeeLine: opts.insuredNameFromPayeeLine,
    shares: partners.shares, partnerNames: partners.partnerNames,
  });
  const sharedRows = buildSharedOutstandingClaimRows({
    ledgers: sharedIn.ledgers, partnerNames: sharedIn.partnerNames, insuredNameFromPayeeLine: opts.insuredNameFromPayeeLine,
  });
  return {
    rows: [...ownRows, ...sharedRows].sort(outstandingRowOrder),
    incomplete: checks.incomplete,
    checkCount: checks.rows.length,
    claimCount: claimIds.length,
    partnersLoaded: partners.ok,
    sharedClaimCount: sharedRows.length,
    sharedLoaded: sharedIn.ok,
  };
}
