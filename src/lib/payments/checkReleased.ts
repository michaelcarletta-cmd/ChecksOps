/**
 * What a tenant has released from one check through ChecksOps sends (payment_transfers legs with
 * leg_role send_wallet / send_bank), for the Funds tab ledger: the total, and one row per recipient
 * per send saying who it went to.
 *
 * A send writes no disbursement_splits row, so the Funds tab has to read these legs itself; before
 * it did, a check paid out by a wallet send showed "Disbursed − $0.00" (owner, 2026-11-29).
 *
 * Pure functions only (no React, no network), so the rules are unit tested.
 */

export interface CheckSendLeg {
  id: string;
  amount_cents?: number | string | null;
  status?: string | null;
  leg_role?: string | null;
  created_at?: string | null;
  submitted_at?: string | null;
  completed_at?: string | null;
  destination_tenant_id?: string | null;
  provider_metadata?: {
    request_hash?: string | null;
    recipient_index?: number | string | null;
    recipient_id?: string | null;
    recipient_name?: string | null;
    recipient_kind?: string | null;
    destination_kind?: string | null;
  } | null;
}

/** The columns the Funds tab selects for a check's send legs. */
export const CHECK_SEND_LEG_COLUMNS =
  "id, amount_cents, status, leg_role, created_at, submitted_at, completed_at, destination_tenant_id, provider_metadata";

export const CHECK_SEND_LEG_ROLES = ["send_wallet", "send_bank"] as const;

/**
 * Legs that never left or came back: they do not count against the check. The same list the server
 * uses when it works out what is left on a check (SQL 150, aws_record_external_disbursement).
 */
export const SEND_NOT_RELEASED = new Set(["failed", "failure", "canceled", "cancelled", "returned", "reversed"]);

const lower = (value: unknown): string => String(value ?? "").trim().toLowerCase();
const cents = (value: unknown): number => {
  const n = Math.round(Number(value ?? 0));
  return Number.isFinite(n) ? n : 0;
};
const time = (value: string | null): number => {
  const t = value ? Date.parse(value) : NaN;
  return Number.isFinite(t) ? t : 0;
};

const isSendLeg = (leg: CheckSendLeg): boolean =>
  (CHECK_SEND_LEG_ROLES as readonly string[]).includes(String(leg.leg_role ?? ""));

/** A leg that counts as released from the check. */
export const isReleasedSendLeg = (leg: CheckSendLeg | null | undefined): boolean =>
  !!leg && isSendLeg(leg) && !SEND_NOT_RELEASED.has(lower(leg.status));

/** Cents released from the check by sends. */
export function releasedSendCents(legs: CheckSendLeg[] | null | undefined): number {
  return (legs ?? []).reduce((sum, leg) => (isReleasedSendLeg(leg) ? sum + cents(leg.amount_cents) : sum), 0);
}

export interface ReleasedSendRow {
  key: string;
  /** Who the money went to. */
  recipientName: string;
  /** "Partner ChecksOps balance", "Vendor ChecksOps balance" or "Bank transfer". */
  methodLabel: string;
  at: string | null;
  amountCents: number;
  /** Every leg completed: settled; otherwise accepted or still being sent. */
  settled: boolean;
}

/**
 * One row per recipient per send, newest first. A send that drew on the balance and the bank is
 * two legs and one row. `organizationNames` (lower-case tenant id to name) names a partner or
 * vendor organization; without it the name recorded on the leg is used.
 */
export function releasedSendRows(
  legs: CheckSendLeg[] | null | undefined,
  organizationNames?: Map<string, string> | null,
): ReleasedSendRow[] {
  const groups = new Map<string, ReleasedSendRow>();
  for (const leg of legs ?? []) {
    if (!isReleasedSendLeg(leg)) continue;
    const meta = leg.provider_metadata ?? {};
    const key = meta.request_hash
      ? `${meta.request_hash}|${meta.recipient_index ?? meta.recipient_id ?? ""}`
      : `leg|${leg.id}`;
    const kind = lower(meta.recipient_kind);
    const toWallet = !!leg.destination_tenant_id || lower(meta.destination_kind) === "wallet";
    const methodLabel = toWallet ? (kind === "vendor" ? "Vendor ChecksOps balance" : "Partner ChecksOps balance") : "Bank transfer";
    const organization = leg.destination_tenant_id ? organizationNames?.get(lower(leg.destination_tenant_id)) : undefined;
    const fallback = kind === "vendor" ? "Vendor" : toWallet ? "Partner" : "Recipient";
    const at = leg.completed_at || leg.submitted_at || leg.created_at || null;
    const row = groups.get(key) ?? {
      key: `send-${key}`,
      recipientName: String(organization || meta.recipient_name || "").trim() || fallback,
      methodLabel,
      at: null,
      amountCents: 0,
      settled: true,
    };
    row.amountCents += cents(leg.amount_cents);
    if (time(at) > time(row.at)) row.at = at;
    row.settled = row.settled && lower(leg.status) === "completed";
    groups.set(key, row);
  }
  return [...groups.values()].sort((a, b) => time(b.at) - time(a.at));
}
