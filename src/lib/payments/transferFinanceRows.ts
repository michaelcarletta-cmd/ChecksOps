/**
 * Sends between organizations in the finance views (owner 2026-11-06: "include partner payments as
 * income not tax. Payment being sent to partners or anyone is an expense for that company and any
 * money coming in is income"). On the SENDER's Tax & 1099 tab, partner payments now appear too (owner
 * 2026-12-06: "Tax / 1099 I want partner payments to appear on it", partnerSendTaxPayments below);
 * the recipient's side is unchanged.
 *
 * A send from the Funds tab (aws/functions/api/providers/production/moov-send.mjs) writes
 * payment_transfers legs (leg_role send_wallet / send_bank) under the SENDER's tenant_id, one leg
 * per funding source (balance, then bank for any shortfall) per recipient. It writes no
 * disbursement_splits row, so Payments & Financials (which reads splits and payroll_runs) counted
 * neither the sender's expense nor the recipient's income. A payroll send writes the same legs
 * (provider_metadata.purpose 'payroll') and a payroll_runs row; payroll is already counted from
 * payroll_runs, so its legs are left out here.
 *
 * Sender: its own legs (RLS lets it read them). A leg counts once Moov accepted it: status
 * submitted, pending, processing or completed (moov-send.mjs ACCEPTED). ready, submitting, unknown,
 * failed, canceled and returned legs are not money paid. Legs of one recipient in one send
 * (provider_metadata request_hash + recipient_index) are one payment.
 *
 * Recipient: the rows get_tenant_incoming_transfers (SQL 144) returns, legs another organization
 * addressed to it. The same accepted statuses are income; returned legs are shown as returned and
 * never counted. Legs of one send share sender, check and created_at (one transaction). Incoming
 * partner payments are income, never 1099 / tax payments.
 *
 * Customer (owner 2026-12-03: "the wallet activity shows partner payment but not who the claim
 * check file is for and it should. Payments and financials should show the customer name as well
 * who the partner payment was received for"): each incoming payment carries the customer of the
 * check it was paid from (incomingCustomerName), and the wallet activity, Payment History and
 * Revenue rows show it. SQL 144 returns the check's claim and payee line only for a check the sender
 * shares with this organization; without them there is no name to show and the rows read as before.
 *
 * Pure: no data access.
 */

import { extractInsuredName } from "../../features/check-command/status.ts";
import type { RevenueExpenseRow } from "./revenueExpenseRows.ts";
import { defaultPartnerType, type PartnerTypeLookup } from "./recipientType.ts";

export const SEND_LEG_ROLES = ["send_wallet", "send_bank"] as const;
/** Statuses Moov accepted: the money left the sender (moov-send.mjs ACCEPTED). */
export const ACCEPTED_SEND_STATUSES = new Set(["submitted", "pending", "processing", "completed"]);
export const SEND_SOURCE_LABEL = "Payment sent";
export const INCOMING_SOURCE_LABEL = "Partner payment";

const lower = (value: unknown) => String(value ?? "").trim().toLowerCase();
const cents = (value: unknown): number => {
  const n = Number(value ?? 0);
  return Number.isFinite(n) ? Math.round(n) : 0;
};
const time = (at: string | null | undefined): number => {
  if (!at) return 0;
  const t = new Date(at).getTime();
  return Number.isFinite(t) ? t : 0;
};
const latest = (a: string | null, b: string | null | undefined): string | null => (time(b) > time(a) ? (b as string) : a);

// ---------------------------------------------------------------- sender

export interface SendLeg {
  id: string;
  check_id?: string | null;
  leg_role?: string | null;
  status?: string | null;
  amount_cents?: number | string | null;
  created_at?: string | null;
  submitted_at?: string | null;
  completed_at?: string | null;
  destination_tenant_id?: string | null;
  provider_metadata?: {
    purpose?: string | null;
    request_hash?: string | null;
    recipient_index?: number | string | null;
    recipient_kind?: string | null;
    recipient_id?: string | null;
    recipient_name?: string | null;
  } | null;
  /** The sent check's number and carrier, attached by the reader (not a payment_transfers column). */
  check?: SendLegCheck | null;
}

/**
 * The sent check as the reader attaches it: number and carrier, plus the claim and payee columns the
 * recipient report's client name reads (recipientDrilldown CHECK_CLIENT_COLUMNS) when it read them.
 */
export interface SendLegCheck {
  check_number?: string | null;
  carrier_name?: string | null;
  /** The check's case: Payment History reads the customer (insured) name from it. */
  case_id?: string | null;
  claim_id?: string | null;
  detected_claim_number?: string | null;
  payee_line?: string | null;
  claims?: { claim_number?: string | null; policyholder_name?: string | null } | null;
  check_payees?: Array<{ payee_type?: string | null; payee_name?: string | null }> | null;
}

/** The columns a finance view selects for the sender's own send legs. */
export const SEND_LEG_COLUMNS =
  "id, check_id, leg_role, status, amount_cents, created_at, submitted_at, completed_at, destination_tenant_id, provider_metadata";

export const isSendLeg = (leg: Pick<SendLeg, "leg_role"> | null | undefined): boolean =>
  !!leg && (SEND_LEG_ROLES as readonly string[]).includes(String(leg.leg_role ?? ""));

/** A send leg that is money paid out: accepted by Moov, not payroll (payroll_runs counts that). */
export const isPaidSendLeg = (leg: SendLeg | null | undefined): boolean =>
  !!leg && isSendLeg(leg) && ACCEPTED_SEND_STATUSES.has(lower(leg.status)) && lower(leg.provider_metadata?.purpose) !== "payroll";

export interface SentPayment {
  key: string;
  at: string | null;
  checkId: string | null;
  check: SendLegCheck | null;
  recipientName: string;
  /** "vendor": a vendor payee paid to its ChecksOps wallet (provider_metadata.recipient_kind 'vendor'). */
  recipientKind: "partner" | "vendor" | "stakeholder" | "recipient";
  /** provider_metadata.recipient_kind as recorded ("" when the leg has none). */
  declaredKind: string;
  /** The receiving organization (destination_tenant_id) of a partner or vendor send. */
  partnerTenantId: string | null;
  amountCents: number;
  /** Every leg completed: settled; otherwise accepted and on its way. */
  completed: boolean;
  sources: Array<"balance" | "bank">;
}

/** The payment a send leg belongs to: the legs of one recipient's payment share this key. */
export const sendLegGroupKey = (leg: SendLeg): string => {
  const meta = leg.provider_metadata ?? {};
  return meta.request_hash
    ? `${meta.request_hash}|${meta.recipient_index ?? meta.recipient_id ?? ""}`
    : `leg|${leg.id}`;
};

/** The date a leg counts on: completed, else submitted, else created. */
export const transferLegAt = (
  leg: { completed_at?: string | null; submitted_at?: string | null; created_at?: string | null },
): string | null => leg.completed_at || leg.submitted_at || leg.created_at || null;

/** The sender's paid sends, one per recipient per send, newest first. */
export function sentPayments(legs: SendLeg[] | null | undefined): SentPayment[] {
  const groups = new Map<string, SentPayment>();
  for (const leg of legs ?? []) {
    if (!isPaidSendLeg(leg)) continue;
    const meta = leg.provider_metadata ?? {};
    const key = sendLegGroupKey(leg);
    const declaredKind = lower(meta.recipient_kind);
    const kind = declaredKind === "vendor"
      ? "vendor"
      : leg.destination_tenant_id || declaredKind === "partner"
        ? "partner"
        : declaredKind === "stakeholder" ? "stakeholder" : "recipient";
    const at = transferLegAt(leg);
    const g = groups.get(key) ?? {
      key: `send-${key}`,
      at: null,
      checkId: leg.check_id ?? null,
      check: leg.check ?? null,
      recipientName: String(meta.recipient_name || "").trim() || (kind === "partner" ? "Partner" : kind === "vendor" ? "Vendor" : "Recipient"),
      recipientKind: kind,
      declaredKind,
      partnerTenantId: leg.destination_tenant_id ?? (kind === "partner" || kind === "vendor" ? meta.recipient_id ?? null : null),
      amountCents: 0,
      completed: true,
      sources: [],
    };
    g.amountCents += cents(leg.amount_cents);
    g.at = latest(g.at, at);
    g.completed = g.completed && lower(leg.status) === "completed";
    const source = leg.leg_role === "send_bank" ? "bank" : "balance";
    if (!g.sources.includes(source)) g.sources.push(source);
    groups.set(key, g);
  }
  return [...groups.values()].sort((a, b) => time(b.at) - time(a.at));
}

/** Revenue & Profit: paid sends are an expense (dollars, counted in cents). */
export function sendExpenseTotal(legs: SendLeg[] | null | undefined): { total: number; count: number } {
  const payments = sentPayments(legs);
  return { total: payments.reduce((sum, p) => sum + p.amountCents, 0) / 100, count: payments.length };
}

const sourceLabel = (p: SentPayment) => (p.sources.length === 2 ? "balance and bank" : p.sources[0] === "bank" ? "bank" : "balance");

/** Revenue & Profit "Expenses" rows for the paid sends, in that list's row shape. */
export function sendExpenseRows(legs: SendLeg[] | null | undefined): RevenueExpenseRow[] {
  return sentPayments(legs).map((p) => {
    const checkNumber = p.check?.check_number ?? null;
    return {
      key: p.key,
      kind: "send" as const,
      at: p.at,
      title: p.recipientName,
      subtitle: `${SEND_SOURCE_LABEL}${p.recipientKind === "partner" ? " to partner" : p.recipientKind === "vendor" ? " to vendor" : ""} · from ${sourceLabel(p)}`,
      reference: checkNumber ? `Ck #${checkNumber}` : SEND_SOURCE_LABEL,
      amount: p.amountCents / 100,
      status: p.completed ? "Settled" : "Sent",
    };
  });
}

/** Payment History rows (the split vocabulary the ledger shows): "settled" counts like payroll. */
export interface SendLedgerRow {
  id: string;
  source: "send";
  amount: number;
  status: "settled";
  send_status: "completed" | "in_transit";
  created_at: string;
  settled_at: string | null;
  return_code: null;
  method: "send";
  recipient_name: string;
  recipient_type: string;
  external_check_number: null;
  stakeholder_accounts: null;
  disbursement_batches: { check_intake_items: Record<string, unknown> | null } | null;
}

/** The Type a paid send is listed under: a partner's is its company's (recipientType.ts). */
const sendType = (p: SentPayment, partnerType: PartnerTypeLookup, orgNames?: Map<string, string> | null): string =>
  p.recipientKind === "partner"
    ? partnerType(organizationName(p, orgNames), p.recipientName)
    : p.recipientKind === "vendor" ? "vendor" : "other";

export function sendLedgerRows(
  legs: SendLeg[] | null | undefined,
  orgNames?: Map<string, string> | null,
  partnerType: PartnerTypeLookup = defaultPartnerType,
): SendLedgerRow[] {
  return sentPayments(legs)
    .filter((p) => !!p.at)
    .map((p) => ({
      id: `send:${p.key}`,
      source: "send" as const,
      amount: p.amountCents / 100,
      status: "settled" as const,
      send_status: p.completed ? ("completed" as const) : ("in_transit" as const),
      created_at: p.at as string,
      settled_at: p.completed ? p.at : null,
      return_code: null,
      method: "send" as const,
      recipient_name: p.recipientName,
      recipient_type: sendType(p, partnerType, orgNames),
      external_check_number: null,
      stakeholder_accounts: null,
      disbursement_batches: p.checkId ? { check_intake_items: { id: p.checkId, ...(p.check ?? {}) } } : null,
    }));
}

/** The receiving organization's ChecksOps name for a partner or vendor send, or null. */
const organizationName = (p: SentPayment, orgNames: Map<string, string> | null | undefined): string | null => {
  if (!orgNames || !p.partnerTenantId || (p.recipientKind !== "partner" && p.recipientKind !== "vendor")) return null;
  return String(orgNames.get(lower(p.partnerTenantId)) ?? "").trim() || null;
};

/**
 * By Recipient rows for the paid sends (same shape as the split and payroll rows there).
 *
 * `orgNames` (receiving organization id, lower-case -> name, from tenants_public): a partner or
 * vendor send is named after the organization's ChecksOps name, so it groups with that company's
 * other payments. The recorded provider_metadata.recipient_name is the payee's Moov account name at
 * send time (owner 2026-11-15: "Condition One Commrecial" split Condition One into two rows); it is
 * kept when no organization name is known.
 */
export function sendRecipientReportRows(
  legs: SendLeg[] | null | undefined,
  orgNames?: Map<string, string> | null,
  partnerType: PartnerTypeLookup = defaultPartnerType,
) {
  return sentPayments(legs)
    .filter((p) => !!p.at)
    .map((p) => ({
      id: `send:${p.key}`,
      date: p.at as string,
      name: organizationName(p, orgNames) ?? p.recipientName,
      type: sendType(p, partnerType, orgNames),
      acct4: p.recipientKind === "partner" ? "Partner ChecksOps Wallet" : p.recipientKind === "vendor" ? "Vendor ChecksOps Wallet" : "—",
      amount: p.amountCents / 100,
      status: "settled" as const,
      method: "send",
    }));
}

// ---------------------------------------------------------------- vendor payments (Tax & 1099)

/** One payment to a vendor organization, for Tax & 1099 (owner, 2026-11-13: "Include vendors in the 1099 reports"). */
export interface VendorTaxPayment {
  vendor_tenant_id: string;
  vendor_name: string | null;
  /** When the money left: completed, else submitted, else created. */
  at: string;
  amount: number;
}

/**
 * Check-bound sends to a vendor payee, one per recipient per send. A leg is a vendor's when the API
 * recorded provider_metadata.recipient_kind 'vendor'. A leg with no recorded kind whose receiving
 * organization (destination_tenant_id) is one of `vendorTenantIds` counts too. A leg recorded as a
 * partner payment never does. Payroll legs are left out (payroll_runs counts those).
 */
export function vendorSendTaxPayments(
  legs: SendLeg[] | null | undefined,
  options: { vendorTenantIds?: Iterable<string> | null; names?: Map<string, string> | null } = {},
): VendorTaxPayment[] {
  const knownVendors = new Set([...(options.vendorTenantIds ?? [])].map(lower));
  const out: VendorTaxPayment[] = [];
  for (const p of sentPayments(legs)) {
    const tenantId = p.partnerTenantId;
    if (!tenantId || !p.at) continue;
    const vendor = p.recipientKind === "vendor" || (p.declaredKind === "" && knownVendors.has(lower(tenantId)));
    if (!vendor) continue;
    const named = options.names?.get(tenantId) ?? null;
    out.push({
      vendor_tenant_id: tenantId,
      // The recorded name, never the "Partner"/"Vendor"/"Recipient" placeholder sentPayments puts in.
      vendor_name: named || (p.recipientName && !["Partner", "Vendor", "Recipient"].includes(p.recipientName) ? p.recipientName : null),
      at: p.at,
      amount: p.amountCents / 100,
    });
  }
  return out;
}

// ---------------------------------------------------------------- partner payments (Tax & 1099)

/**
 * One payment to a partner organization, for Tax & 1099. Owner 2026-12-06: "Tax / 1099 I want
 * partner payments to appear on it" (this replaces the 2026-11-06 rule that kept them off the tab;
 * Revenue & Profit still counts them as the sender's expense). The receiving partner's side is
 * unchanged: what it receives is income, never a 1099 payment.
 */
export interface PartnerTaxPayment {
  partner_tenant_id: string;
  partner_name: string | null;
  /** When the money left: completed, else submitted, else created. */
  at: string;
  amount: number;
}

/**
 * Check-bound sends to a partner organization, one per recipient per send: a leg sentPayments
 * reads as "partner" (provider_metadata.recipient_kind 'partner', or a receiving organization with
 * no recorded kind). A leg with no recorded kind whose receiving organization is one of
 * `vendorTenantIds` is a vendor payment (vendorSendTaxPayments) and is left out here, so no payment
 * is counted twice. Payroll legs are left out (payroll_runs counts those).
 */
export function partnerSendTaxPayments(
  legs: SendLeg[] | null | undefined,
  options: { vendorTenantIds?: Iterable<string> | null; names?: Map<string, string> | null } = {},
): PartnerTaxPayment[] {
  const knownVendors = new Set([...(options.vendorTenantIds ?? [])].map(lower));
  const out: PartnerTaxPayment[] = [];
  for (const p of sentPayments(legs)) {
    const tenantId = p.partnerTenantId;
    if (!tenantId || !p.at || p.recipientKind !== "partner") continue;
    if (p.declaredKind === "" && knownVendors.has(lower(tenantId))) continue;
    const named = options.names?.get(tenantId) ?? null;
    out.push({
      partner_tenant_id: tenantId,
      partner_name: named || (p.recipientName && !["Partner", "Vendor", "Recipient"].includes(p.recipientName) ? p.recipientName : null),
      at: p.at,
      amount: p.amountCents / 100,
    });
  }
  return out;
}

type LegQuery = PromiseLike<{ data: unknown; error: unknown }> & {
  eq(column: string, value: string): LegQuery;
  in(column: string, values: string[]): LegQuery;
  gte(column: string, value: string): LegQuery;
  lte(column: string, value: string): LegQuery;
};
type LegClient = { from(table: string): { select(columns: string): LegQuery } };

/** Ids of the organizations this organization's paid partner and vendor sends went to. */
export function sendRecipientOrganizationIds(legs: SendLeg[] | null | undefined): string[] {
  const ids = sentPayments(legs)
    .filter((p) => p.recipientKind === "partner" || p.recipientKind === "vendor")
    .map((p) => p.partnerTenantId)
    .filter(Boolean) as string[];
  return [...new Set(ids)].sort();
}

/**
 * Organization names from tenants_public, keyed by lower-case id. Looked up once for all ids; a
 * failed lookup leaves the map empty (callers fall back to the recorded name).
 */
export async function fetchOrganizationNames(client: unknown, ids: string[]): Promise<Map<string, string>> {
  const names = new Map<string, string>();
  if (!ids.length) return names;
  try {
    const { data: rows, error } = await (client as LegClient).from("tenants_public").select("id, name").in("id", ids);
    if (!error) {
      for (const row of (rows as Array<{ id?: string; name?: string | null }> | null) ?? []) {
        if (row?.id && row.name) names.set(lower(row.id), row.name);
      }
    }
  } catch {
    /* names stay empty */
  }
  return names;
}

/**
 * Tax & 1099: this organization's accepted send legs to another organization in [from, to], and the
 * receiving organizations' names (tenants_public). `client` is the app's data client.
 */
export async function fetchOrganizationSendLegs(
  client: unknown,
  tenantId: string,
  range: { from: string; to: string },
): Promise<{ legs: SendLeg[]; names: Map<string, string> }> {
  const { data, error } = await (client as LegClient)
    .from("payment_transfers")
    .select(SEND_LEG_COLUMNS)
    .eq("tenant_id", tenantId)
    .in("leg_role", [...SEND_LEG_ROLES])
    .in("status", [...ACCEPTED_SEND_STATUSES])
    .gte("created_at", range.from)
    .lte("created_at", range.to);
  if (error) throw error;
  const legs = ((data ?? []) as SendLeg[]).filter((leg) => !!leg.destination_tenant_id || lower(leg.provider_metadata?.recipient_kind) === "vendor");
  const ids = [...new Set(legs.map((leg) => leg.destination_tenant_id ?? leg.provider_metadata?.recipient_id).filter(Boolean))] as string[];
  const names = new Map<string, string>();
  if (ids.length) {
    try {
      const { data: rows, error: namesError } = await (client as LegClient).from("tenants_public").select("id, name").in("id", ids);
      if (!namesError) {
        for (const row of (rows as Array<{ id?: string; name?: string | null }> | null) ?? []) {
          if (row?.id && row.name) names.set(row.id, row.name);
        }
      }
    } catch {
      /* names stay empty */
    }
  }
  return { legs, names };
}

// ---------------------------------------------------------------- recipient

/** One row of get_tenant_incoming_transfers (SQL 144). */
export interface IncomingTransferRow {
  id: string;
  amount_cents?: number | string | null;
  status?: string | null;
  speed?: string | null;
  environment?: string | null;
  leg_role?: string | null;
  created_at?: string | null;
  submitted_at?: string | null;
  completed_at?: string | null;
  check_id?: string | null;
  sender_tenant_id?: string | null;
  sender_name?: string | null;
  check_number?: string | null;
  carrier_name?: string | null;
  property_address?: string | null;
  funds_type?: string | null;
  check_amount?: number | string | null;
  claim_id?: string | null;
  detected_claim_number?: string | null;
  payee_line?: string | null;
  claim_number?: string | null;
  policyholder_name?: string | null;
}

export const INCOMING_TRANSFERS_RPC = "get_tenant_incoming_transfers";

/**
 * Payments other organizations sent into this organization's wallet (SQL 144's
 * get_tenant_incoming_transfers through /data/rpc). Until SQL 144 and the API change are live the
 * call fails: the views then show what they showed before (no rows), never an error.
 */
export async function fetchIncomingTransfers(client: unknown, tenantId: string): Promise<IncomingTransferRow[]> {
  try {
    const { data, error } = await (client as { rpc: (name: string, args: Record<string, unknown>) => Promise<{ data: unknown; error: unknown }> })
      .rpc(INCOMING_TRANSFERS_RPC, { _tenant_id: tenantId });
    if (error || !Array.isArray(data)) return [];
    return data as IncomingTransferRow[];
  } catch {
    return [];
  }
}

export type IncomingStatus = "completed" | "in_transit" | "returned";

export interface IncomingPayment {
  key: string;
  at: string | null;
  createdAt: string | null;
  senderTenantId: string | null;
  senderName: string;
  checkId: string | null;
  check: IncomingTransferRow | null;
  amountCents: number;
  status: IncomingStatus;
  /** Income: accepted and not returned. */
  counted: boolean;
  environment: string | null;
  /** The customer (insured) of the check the payment was paid from; null when the read gave none. */
  customerName: string | null;
  /** That check's claim number (the linked claim's, else the one read from the check), or null. */
  claimNumber: string | null;
}

const cleanText = (value: unknown): string | null => String(value ?? "").replace(/\s+/g, " ").trim() || null;

/**
 * Who an incoming payment was received for: the policyholder of the sender check's claim, else the
 * insured parsed from the check's payee line (the check file's rule, without the payees the read
 * does not return). Null when the sender does not share the check with this organization.
 */
export const incomingCustomerName = (row: IncomingTransferRow | null | undefined): string | null =>
  row ? cleanText(row.policyholder_name) || cleanText(extractInsuredName(row.payee_line)) : null;

/** The sender check's claim number: the linked claim's, else the one read from the check. */
export const incomingClaimNumber = (row: IncomingTransferRow | null | undefined): string | null =>
  row ? cleanText(row.claim_number) || cleanText(row.detected_claim_number) : null;

/** The incoming payment a row belongs to (returned legs apart). */
export const incomingRowGroupKey = (row: IncomingTransferRow): string =>
  `${row.sender_tenant_id ?? ""}|${row.check_id ?? ""}|${row.created_at ?? row.id}|${lower(row.status) === "returned" ? "returned" : "paid"}`;

/** The recipient's incoming payments, one per sender, check and send (returned legs apart), newest first. */
export function incomingPayments(rows: IncomingTransferRow[] | null | undefined): IncomingPayment[] {
  const groups = new Map<string, IncomingPayment>();
  for (const row of rows ?? []) {
    if (!row?.id) continue;
    const status = lower(row.status);
    const returned = status === "returned";
    if (!returned && !ACCEPTED_SEND_STATUSES.has(status)) continue;
    const key = incomingRowGroupKey(row);
    const at = transferLegAt(row);
    const g = groups.get(key) ?? {
      key: `incoming-${key}`,
      at: null,
      createdAt: row.created_at ?? null,
      senderTenantId: row.sender_tenant_id ?? null,
      senderName: String(row.sender_name || "").trim() || "Partner",
      checkId: row.check_id ?? null,
      check: row.check_number || row.carrier_name ? row : null,
      amountCents: 0,
      status: returned ? "returned" : "completed",
      counted: !returned,
      environment: row.environment ?? null,
      customerName: null,
      claimNumber: null,
    };
    g.customerName ??= incomingCustomerName(row);
    g.claimNumber ??= incomingClaimNumber(row);
    g.amountCents += cents(row.amount_cents);
    g.at = latest(g.at, at);
    if (!returned && status !== "completed") g.status = "in_transit";
    groups.set(key, g);
  }
  return [...groups.values()].sort((a, b) => time(b.at) - time(a.at));
}

/** Ids of the checks this organization was paid from by a send that was not returned. */
export function receivedCheckIds(rows: IncomingTransferRow[] | null | undefined): Set<string> {
  const out = new Set<string>();
  for (const p of incomingPayments(rows)) if (p.counted && p.checkId) out.add(p.checkId);
  return out;
}

/** Revenue & Profit: incoming partner payments are income (returned ones are not). */
export function incomingRevenueTotal(rows: IncomingTransferRow[] | null | undefined): { total: number; count: number } {
  const counted = incomingPayments(rows).filter((p) => p.counted);
  return { total: counted.reduce((sum, p) => sum + p.amountCents, 0) / 100, count: counted.length };
}

/**
 * Revenue & Profit "Revenue Sources" rows for incoming partner payments. With a customer name the
 * row reads like a deposited check's (customer first) and the line underneath names the sender;
 * without one the sender stays the title.
 */
export function incomingRevenueRows(rows: IncomingTransferRow[] | null | undefined) {
  return incomingPayments(rows)
    .filter((p) => p.counted)
    .map((p) => ({
      key: p.key,
      at: p.at,
      title: p.customerName ?? p.senderName,
      subtitle: [
        p.customerName ? `${INCOMING_SOURCE_LABEL} from ${p.senderName}` : INCOMING_SOURCE_LABEL,
        p.check?.carrier_name || null,
        p.customerName && p.claimNumber ? `Claim #${p.claimNumber}` : null,
      ].filter(Boolean).join(" · "),
      reference: p.check?.check_number || "—",
      amount: p.amountCents / 100,
      status: p.status === "completed" ? "Received" : "In transit",
    }));
}

export interface IncomingWalletActivityRow {
  key: string;
  at: string;
  title: string;
  subtitle: string;
  status: "completed" | "pending" | "returned";
  amountCents: number;
}

/**
 * Recent Wallet Activity credits: "From <sender>", pending until completed, returned as returned.
 * The line underneath names the customer the payment was for, when the read gave one.
 */
export function incomingWalletActivity(
  rows: IncomingTransferRow[] | null | undefined,
  { environment }: { environment?: string | null } = {},
): IncomingWalletActivityRow[] {
  const out: IncomingWalletActivityRow[] = [];
  for (const p of incomingPayments(rows)) {
    if (environment && p.environment && p.environment !== environment) continue;
    const at = p.at ?? p.createdAt;
    if (!at) continue;
    const customer = p.customerName ? ` · For ${p.customerName}` : "";
    const check = p.check?.check_number ? ` · Check ${p.check.check_number}` : "";
    out.push({
      key: p.key,
      at,
      title: `From ${p.senderName}`,
      subtitle: `${INCOMING_SOURCE_LABEL}${customer}${check}`,
      status: p.status === "completed" ? "completed" : p.status === "returned" ? "returned" : "pending",
      amountCents: p.amountCents,
    });
  }
  return out;
}

/** Funds Received lane rows (the split shape the lane renders), one per incoming payment. */
export function incomingFundsReceivedRows(rows: IncomingTransferRow[] | null | undefined) {
  return incomingPayments(rows).map((p) => ({
    id: p.key,
    amount: p.amountCents / 100,
    settled_at: p.status === "completed" ? p.at : null,
    created_at: p.createdAt,
    recipient_name: null,
    method: "send",
    external_check_number: null,
    tenant_id: p.senderTenantId,
    sender: { name: p.senderName },
    _incomingStatus: p.status,
    // The check opens only when its context came back (the sender shares it with this organization).
    disbursement_batches: {
      check_intake_item_id: p.check ? p.checkId : null,
      check_intake_items: {
        id: p.check ? p.checkId : null,
        check_number: p.check?.check_number ?? null,
        carrier_name: p.check?.carrier_name ?? null,
        property_address: p.check?.property_address ?? null,
        funds_type: p.check?.funds_type ?? null,
        amount: p.check?.check_amount ?? null,
        claim_id: p.check?.claim_id ?? null,
        detected_claim_number: p.check?.detected_claim_number ?? null,
        payee_line: p.check?.payee_line ?? null,
        claims: { claim_number: p.check?.claim_number ?? null, policyholder_name: p.check?.policyholder_name ?? null },
      },
    },
  }));
}

/** Payment History / By Recipient "Received" rows for the recipient. */
export function incomingLedgerRows(rows: IncomingTransferRow[] | null | undefined) {
  return incomingPayments(rows)
    .filter((p) => !!p.at)
    .map((p) => ({
      id: p.key,
      at: p.at as string,
      senderName: p.senderName,
      customerName: p.customerName,
      claimNumber: p.claimNumber,
      checkNumber: p.check?.check_number ?? null,
      carrier: p.check?.carrier_name ?? null,
      amount: p.amountCents / 100,
      status: p.status,
      counted: p.counted,
    }));
}

/** Received from, per sender: counted (not returned) payments only, optionally only those `keep` accepts. */
export function incomingBySender(
  rows: IncomingTransferRow[] | null | undefined,
  keep: (payment: IncomingPayment) => boolean = () => true,
) {
  const acc = new Map<string, { name: string; total: number; count: number; last: string | null }>();
  for (const p of incomingPayments(rows)) {
    if (!p.counted || !keep(p)) continue;
    const k = p.senderTenantId ?? p.senderName;
    const v = acc.get(k) ?? { name: p.senderName, total: 0, count: 0, last: null };
    v.total = (Math.round(v.total * 100) + p.amountCents) / 100;
    v.count += 1;
    v.last = latest(v.last, p.at);
    acc.set(k, v);
  }
  return [...acc.values()].sort((a, b) => b.total - a.total);
}

/** One row of get_shared_check_source_sends (SQL 162). */
export interface SharedCheckSourceSendRow {
  check_id: string;
  source_tenant_id: string | null;
  last_sent_at: string | null;
}

export const SHARED_CHECK_SOURCE_SENDS_RPC = "get_shared_check_source_sends";

/**
 * Checks shared with this organization that the sharing organization paid from by a send to
 * someone else (SQL 162's get_shared_check_source_sends through /data/rpc): the check id, the
 * sharing organization and the newest such send's time, never an amount or a payee. A failed or
 * refused read (for example before the API change is live) is no rows, never an error.
 */
export async function fetchSharedCheckSourceSends(client: unknown, tenantId: string): Promise<SharedCheckSourceSendRow[]> {
  try {
    const { data, error } = await (client as { rpc: (name: string, args: Record<string, unknown>) => Promise<{ data: unknown; error: unknown }> })
      .rpc(SHARED_CHECK_SOURCE_SENDS_RPC, { _tenant_id: tenantId });
    if (error || !Array.isArray(data)) return [];
    return (data as SharedCheckSourceSendRow[]).filter((row) => row && typeof row.check_id === "string" && row.check_id);
  } catch {
    return [];
  }
}

/**
 * Check id -> the newest time the sharing organization paid out of it to someone else. Owner
 * 2026-11-13: such a check stays in the partner's Deposited "with a note saying Freedom paid it
 * out"; nothing moves between tabs and no total changes.
 */
export function partnerPaidOutAt(rows: SharedCheckSourceSendRow[] | null | undefined): Map<string, string | null> {
  const out = new Map<string, string | null>();
  for (const row of rows ?? []) {
    if (!row?.check_id) continue;
    const at = row.last_sent_at ?? null;
    const prev = out.get(row.check_id);
    if (prev === undefined || (at && (!prev || new Date(at).getTime() > new Date(prev).getTime()))) out.set(row.check_id, at);
  }
  return out;
}
