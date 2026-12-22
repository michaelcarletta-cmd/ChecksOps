/**
 * Wallet top-up robots (SQL 199), the website side of the app-services route tenant-wallet-topup
 * (aws/functions/api/wallet-topup-settings.mjs).
 *
 * Owner 2026-12-17 ("Build Part 2"):
 *   - daily: keep the money above the target in the wallet. ChecksOps tops the wallet up to the
 *     target from the company's bank each banking day, and the Moov sweep is turned off (it would
 *     send the extra to the bank).
 *   - early: "pull early when a check is deposited". When Check Alt accepts a deposit, what that
 *     check will pay out of the wallet is pulled from the bank, so it is there when the deposit
 *     clears. Opt-in, with a warning.
 * Turning either on needs the member's own authenticator code; turning off needs none. A pull the
 * bank refuses or returns turns both off.
 *
 * Pure helpers only (no React, no network), so aws/tests can import this file directly. The server
 * is the authority for every rule here.
 */

export const WALLET_TOPUP_FUNCTION = "tenant-wallet-topup";
export const WALLET_TOPUP_TOTP_ACTION = "wallet.topup_authorize";

export type WalletTopupKind = "daily" | "early";

export type WalletTopupRobot = {
  enabled: boolean;
  enabled_at: string | null;
  enabled_by_name: string | null;
  enabled_by_you: boolean;
};

export type WalletTopupPull = {
  id: string;
  kind: WalletTopupKind;
  check_id: string | null;
  amount_cents: number;
  status: string;
  business_date: string | null;
  created_at: string | null;
  finished_at: string | null;
  last_error: string | null;
};

export type WalletTopup = {
  tenant_id: string;
  daily: WalletTopupRobot;
  early: WalletTopupRobot;
  stopped_at: string | null;
  stopped_reason: string | null;
  pulls: WalletTopupPull[];
};

export type WalletTopupReply = {
  ok?: boolean;
  error?: unknown;
  message?: unknown;
  topup?: Partial<WalletTopup> | null;
};

export class WalletTopupError extends Error {
  readonly code: string | null;
  readonly status: number | null;

  constructor(message: string, code: string | null, status: number | null = null) {
    super(message);
    this.name = "WalletTopupError";
    this.code = code;
    this.status = status;
  }
}

const MESSAGES: Record<string, string> = {
  totp_required: "Enter your two-factor code to turn this on.",
  step_up_cancelled: "Nothing changed. A two-factor code is needed to turn this on.",
  not_authorized: "Only a member of this company can change this.",
  cross_tenant_denied: "Only a member of this company can change this.",
  invalid_request: "That did not save. Try again.",
  invalid_field: "That did not save. Try again.",
  wallet_topup_not_ready: "This is not ready yet. Nothing changed.",
  wallet_topup_not_applied: "That did not save. Try again.",
};

export const walletTopupErrorMessage = (code: string | null | undefined, fallback: string) =>
  (code && MESSAGES[code]) || fallback;

/** True when the server cannot serve the robots at all (SQL 199 or the route not live there yet). */
export const walletTopupUnavailable = (error: unknown): boolean =>
  error instanceof WalletTopupError
  && (error.code === "wallet_topup_not_ready" || error.status === 404 || error.status === 501
    || error.code === "unknown_function" || error.code === "function_not_found");

const robotOf = (value: unknown): WalletTopupRobot => {
  const r = (value && typeof value === "object" ? value : {}) as Partial<WalletTopupRobot>;
  const enabled = r.enabled === true;
  return {
    enabled,
    enabled_at: enabled && typeof r.enabled_at === "string" ? r.enabled_at : null,
    enabled_by_name: enabled && typeof r.enabled_by_name === "string" && r.enabled_by_name.trim() ? r.enabled_by_name.trim() : null,
    enabled_by_you: enabled && r.enabled_by_you === true,
  };
};

/** The server's reply as the card's state; anything but a real `true` is off. */
export const walletTopupFromReply = (reply: WalletTopupReply | null, tenantId: string): WalletTopup => {
  const t = reply?.topup ?? null;
  return {
    tenant_id: tenantId,
    daily: robotOf(t?.daily),
    early: robotOf(t?.early),
    stopped_at: typeof t?.stopped_at === "string" ? t.stopped_at : null,
    stopped_reason: typeof t?.stopped_reason === "string" ? t.stopped_reason : null,
    pulls: (Array.isArray(t?.pulls) ? t!.pulls : [])
      .filter((p): p is WalletTopupPull => Boolean(p && typeof p === "object" && typeof (p as WalletTopupPull).id === "string"))
      .map((p) => ({
        id: p.id,
        kind: p.kind === "early" ? "early" : "daily",
        check_id: typeof p.check_id === "string" ? p.check_id : null,
        amount_cents: Number.isFinite(Number(p.amount_cents)) ? Number(p.amount_cents) : 0,
        status: typeof p.status === "string" ? p.status : "unknown",
        business_date: typeof p.business_date === "string" ? p.business_date : null,
        created_at: typeof p.created_at === "string" ? p.created_at : null,
        finished_at: typeof p.finished_at === "string" ? p.finished_at : null,
        last_error: typeof p.last_error === "string" ? p.last_error : null,
      })),
  };
};

/** Why both robots stopped, in plain words; null when they did not. */
export function walletTopupStoppedMessage(topup: WalletTopup | null | undefined): string | null {
  if (!topup?.stopped_reason) return null;
  const when = topup.stopped_at ? new Date(topup.stopped_at) : null;
  const on = when && !Number.isNaN(when.getTime())
    ? ` on ${when.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" })}`
    : "";
  if (topup.stopped_reason === "pull_returned") {
    return `Your bank sent back a pull${on}, so the ChecksOps Wallet top-ups were turned off. Check your bank balance, then turn them on again.`;
  }
  return `Your bank refused a pull${on}, so the ChecksOps Wallet top-ups were turned off. Check your bank account, then turn them on again.`;
}

export const PULL_STATUS_LABEL: Record<string, string> = {
  claimed: "Starting",
  submitted: "In transit",
  unknown: "Checking",
  completed: "Arrived",
  failed: "Failed",
  returned: "Returned",
};

export const WALLET_TOPUP_EARLY_WARNING =
  "Two business days after a check is deposited, ChecksOps pulls what that check will pay out from your bank: "
  + "the flat amounts and percentages set at review, never the whole check. "
  + "Bank pulls take 1–3 banking days, and the money must already be in your bank when the pull runs. "
  + "Payments for that check wait until the pulled money arrives. If your bank refuses or sends back a pull, "
  + "the ChecksOps Wallet top-ups turn off and you will see why here.";

export const WALLET_TOPUP_DAILY_HINT =
  "Off: anything above your target stays in your ChecksOps Wallet. ChecksOps tops up your balance to the target "
  + "from your bank each banking day, within your limits, and Move to bank is turned off.";
