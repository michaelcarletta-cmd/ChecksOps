/**
 * Automatic payout for one check (SQL 196), the website side of the app-services route
 * check-auto-payout (aws/functions/api/check-auto-payout.mjs).
 *
 * A member of the check's company turns it on for one check with their own authenticator code; the
 * shares as they stand at that moment are recorded, and the stakeholders are paid when the deposit
 * clears, or 4 business days after Check Alt accepts it (SQL 197). Turning it off needs no code.
 *
 * Pure helpers only (no React, no network), so aws/tests can import this file directly. The server
 * is the authority for every rule here.
 */

/** The app-services route: action "get" reads a check's automatic payout, action "set" turns it on or off. */
export const CHECK_AUTO_PAYOUT_FUNCTION = "check-auto-payout";
/** The two-factor step-up action the server records before automatic payout can be turned on. */
export const CHECK_AUTO_PAYOUT_TOTP_ACTION = "payout.auto_arm";

export const CHECK_AUTO_PAYOUT_TITLE = "Automatic payout";
export const CHECK_AUTO_PAYOUT_DESCRIPTION =
  "When this is on, each stakeholder is paid their share as soon as the deposit clears, or 4 business days after Check Alt accepts it. You can turn it off any time before then.";
/** The label of the On/Off switch. */
export const CHECK_AUTO_PAYOUT_SWITCH_LABEL = "Pay stakeholders automatically after the check clears";
/** What a payout costs: one line, the same wording as a payment sent by hand. */
export const CHECK_AUTO_PAYOUT_FEE_LINE = "$0.75 Disbursement per payout.";
/** The status line while it is off (checkAutoPayoutStatusLine says where it stands once it is on). */
export const CHECK_AUTO_PAYOUT_OFF_LINE = "Off. Stakeholders are not paid automatically.";

/** The query key of one check's automatic payout: a changed share or stakeholder invalidates it. */
export const checkAutoPayoutQueryKey = (checkId: string) => ["check-auto-payout", checkId] as const;

/** Where the scheduled job is with a check, as the server names it. */
export type CheckAutoPayoutStatus =
  | "off" | "armed" | "claimed" | "paid" | "partial" | "failed" | "over_allocated" | "stale";

const STATUSES: readonly CheckAutoPayoutStatus[] = [
  "off", "armed", "claimed", "paid", "partial", "failed", "over_allocated", "stale",
];

export type CheckAutoPayoutShare = {
  check_stakeholder_id: string | null;
  stakeholder_account_id: string | null;
  partner_tenant_id: string | null;
  cents: number;
};

/** The shares of a check in cents: what was recorded at the turn-on (snapshot) or what they are now (current). */
export type CheckAutoPayoutShares = {
  check_amount_cents: number | null;
  total_cents: number;
  stakeholders: CheckAutoPayoutShare[];
};

export type CheckAutoPayout = {
  check_id: string;
  tenant_id: string | null;
  enabled: boolean;
  status: CheckAutoPayoutStatus;
  snapshot: CheckAutoPayoutShares | null;
  current: CheckAutoPayoutShares | null;
  /** Whether the shares now still equal the recorded ones; null when nothing was recorded. */
  matches_snapshot: boolean | null;
  over_allocated: boolean;
  check_payable: boolean;
  prior_payout: boolean;
  enabled_at: string | null;
  enabled_by_name: string | null;
  enabled_by_you: boolean;
  claimed_at: string | null;
  finished_at: string | null;
  last_error: string | null;
};

export type CheckAutoPayoutReply = {
  ok?: boolean;
  error?: unknown;
  message?: unknown;
  payout?: Record<string, unknown> | null;
};

/** A refused request; `code` is the server's error code and `status` its HTTP status. */
export class CheckAutoPayoutError extends Error {
  readonly code: string | null;
  readonly status: number | null;

  constructor(message: string, code: string | null, status: number | null = null) {
    super(message);
    this.name = "CheckAutoPayoutError";
    this.code = code;
    this.status = status;
  }
}

const MESSAGES: Record<string, string> = {
  totp_required: "Enter your two-factor code to turn this on.",
  step_up_cancelled: "Nothing changed. A two-factor code is needed to turn this on.",
  login_session_unbound: "Sign out and sign back in, then try again.",
  not_authorized: "Only a member of the company that owns this check can change this.",
  check_not_found: "We could not find this check. Try again.",
  missing_check: "We could not find this check. Try again.",
  invalid_request: "That did not save. Try again.",
  already_processed: "Automatic payout has already run for this check. It runs once per check.",
  in_progress: "The payout is being sent right now, so it cannot be turned off.",
  check_not_payable: "This check cannot be paid out automatically. It was returned or already paid out.",
  prior_payout: "A payment was already sent from this check, so it cannot be paid out automatically.",
  check_amount_missing: "Enter the check amount first, then turn this on.",
  no_stakeholders: "Add the stakeholders first, then turn this on.",
  no_shares: "Set each stakeholder's share first, then turn this on.",
  over_allocated: "The shares add up to more than the check. Lower them, then turn this on.",
  check_auto_payout_not_ready: "This is not ready yet. Nothing changed.",
  check_auto_payout_not_applied: "That did not save. Try again.",
};

/** A short, plain message for a refusal; the fallback when the code is not one of ours. */
export const checkAutoPayoutErrorMessage = (code: string | null | undefined, fallback: string) =>
  (code && MESSAGES[code]) || fallback;

/** True when the server asks for the member's authenticator code before it turns automatic payout on. */
export const checkAutoPayoutNeedsCode = (error: unknown): boolean =>
  error instanceof CheckAutoPayoutError && error.code === "totp_required";

/**
 * True when the server cannot serve automatic payout at all (the database change or the route is
 * not live there yet): the control is then not shown, instead of a switch that cannot work.
 */
export const checkAutoPayoutUnavailable = (error: unknown): boolean =>
  error instanceof CheckAutoPayoutError
  && (error.code === "check_auto_payout_not_ready" || error.status === 404 || error.status === 501);

const text = (value: unknown): string | null => (typeof value === "string" && value.trim() ? value.trim() : null);
const cents = (value: unknown): number | null =>
  (typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null);

const sharesFromReply = (value: unknown): CheckAutoPayoutShares | null => {
  if (!value || typeof value !== "object") return null;
  const shares = value as Record<string, unknown>;
  const stakeholders = Array.isArray(shares.stakeholders) ? shares.stakeholders : [];
  return {
    check_amount_cents: cents(shares.check_amount_cents),
    total_cents: cents(shares.total_cents) ?? 0,
    stakeholders: stakeholders.map((entry) => {
      const s = (entry && typeof entry === "object" ? entry : {}) as Record<string, unknown>;
      return {
        check_stakeholder_id: text(s.check_stakeholder_id),
        stakeholder_account_id: text(s.stakeholder_account_id),
        partner_tenant_id: text(s.partner_tenant_id),
        cents: cents(s.cents) ?? 0,
      };
    }),
  };
};

/** The server's reply as the screen's state; anything but a real `true` is off, and an unknown status reads as off. */
export const checkAutoPayoutFromReply = (reply: CheckAutoPayoutReply | null, checkId: string): CheckAutoPayout => {
  const payout = reply?.payout ?? null;
  const enabled = payout?.enabled === true;
  const status = STATUSES.includes(payout?.status as CheckAutoPayoutStatus) ? (payout?.status as CheckAutoPayoutStatus) : "off";
  return {
    check_id: checkId,
    tenant_id: text(payout?.tenant_id),
    enabled,
    status,
    snapshot: sharesFromReply(payout?.snapshot),
    current: sharesFromReply(payout?.current),
    matches_snapshot: typeof payout?.matches_snapshot === "boolean" ? payout.matches_snapshot : null,
    over_allocated: payout?.over_allocated === true,
    check_payable: payout?.check_payable === true,
    prior_payout: payout?.prior_payout === true,
    enabled_at: text(payout?.enabled_at),
    enabled_by_name: text(payout?.enabled_by_name),
    enabled_by_you: payout?.enabled_by_you === true,
    claimed_at: text(payout?.claimed_at),
    finished_at: text(payout?.finished_at),
    last_error: text(payout?.last_error),
  };
};

/** "$1,234.56" for an amount in cents. */
export const checkAutoPayoutDollars = (amountCents: number): string =>
  (amountCents / 100).toLocaleString("en-US", { style: "currency", currency: "USD" });

/**
 * True when automatic payout was turned on but will not pay as it stands (the shares, the stakeholders
 * or the check amount changed, or the shares exceed the check): the screen says it stopped and offers
 * turning it on again.
 */
export const checkAutoPayoutStopped = (payout: CheckAutoPayout | null | undefined): boolean =>
  !!payout && (
    payout.status === "stale"
    || payout.status === "over_allocated"
    || (payout.status === "armed" && payout.matches_snapshot === false)
  );

/**
 * The shares the screen lists: what was recorded at the turn-on while that is what will be (or was)
 * paid, otherwise the shares as they stand now. Always the server's own cents.
 */
export function checkAutoPayoutShownShares(payout: CheckAutoPayout | null | undefined): CheckAutoPayoutShares | null {
  if (!payout) return null;
  const recordedIsPaid = ["claimed", "paid", "partial", "failed"].includes(payout.status)
    || (payout.status === "armed" && payout.matches_snapshot !== false);
  return (recordedIsPaid && payout.snapshot) || payout.current || payout.snapshot;
}

/** True while the automatic payout can still be turned on or off from the screen (the job has not taken the check). */
export const checkAutoPayoutCanChange = (payout: CheckAutoPayout | null | undefined): boolean =>
  !payout || !["claimed", "paid", "partial", "failed"].includes(payout.status);

/** One plain line that says where the automatic payout of this check stands; null when it is simply off. */
export function checkAutoPayoutStatusLine(payout: CheckAutoPayout | null | undefined): string | null {
  if (!payout) return null;
  switch (payout.status) {
    case "armed":
      if (payout.matches_snapshot === false) {
        return "The shares or the check amount changed after this was turned on. Turn it on again to pay the new amounts.";
      }
      return payout.snapshot
        ? `On. ${checkAutoPayoutDollars(payout.snapshot.total_cents)} will be paid when the deposit clears or 4 business days after Check Alt accepts it.`
        : "On. Stakeholders will be paid when the deposit clears or 4 business days after Check Alt accepts it.";
    case "claimed":
      return "The payout is being sent now.";
    case "paid":
      return "Every stakeholder was paid.";
    case "partial":
      return "Some stakeholders were paid, but not all. Check the payments on this check.";
    case "failed":
      return "The automatic payout did not go through. Send the payments yourself.";
    case "over_allocated":
      return "Stopped: the shares add up to more than the check. Lower them, then turn this on again.";
    case "stale":
      if (payout.last_error === "prior_payout") return "Stopped: a payment was already sent from this check.";
      if (payout.last_error === "check_not_payable") return "Stopped: this check can no longer be paid out automatically.";
      return "Stopped: the shares or the check amount changed after this was turned on. Turn it on again to pay the new amounts.";
    default:
      return null;
  }
}

/** "Turned on by Ada on Dec 15, 2026." for a payout that is on; null when it is off. */
export function checkAutoPayoutTurnedOnLine(payout: CheckAutoPayout | null | undefined): string | null {
  if (!payout?.enabled) return null;
  const who = payout.enabled_by_you ? "you" : payout.enabled_by_name;
  const date = payout.enabled_at ? new Date(payout.enabled_at) : null;
  const when = date && !Number.isNaN(date.getTime())
    ? date.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" })
    : null;
  if (!who && !when) return null;
  if (!who) return `Turned on ${when}.`;
  return `Turned on by ${who}${when ? ` on ${when}` : ""}.`;
}
