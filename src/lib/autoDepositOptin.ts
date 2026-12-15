/**
 * Automatic check deposits: a company's opt-in (SQL 195), the website side of the app-services
 * route tenant-auto-deposit-optin (aws/functions/api/auto-deposit-optin.mjs).
 *
 * Owner decisions 2026-12-15: "Any user from those companies can use this automation."; turning it
 * on needs the member's own authenticator code; turning it off needs none.
 *
 * Pure helpers only (no React, no network), so aws/tests can import this file directly. The server
 * is the authority for every rule here.
 */

/** The app-services route: action "get" reads the company's opt-in, action "set" turns it on or off. */
export const AUTO_DEPOSIT_OPTIN_FUNCTION = "tenant-auto-deposit-optin";
/** The two-factor step-up action the server records before an opt-in can be turned on. */
export const AUTO_DEPOSIT_OPTIN_TOTP_ACTION = "deposit.auto_optin";

export const AUTO_DEPOSIT_OPTIN_TITLE = "Automatic check deposits";
export const AUTO_DEPOSIT_OPTIN_DESCRIPTION =
  "When this is on, checks that are fully signed are sent to the bank for you each morning. You can turn it off any time.";

export type AutoDepositOptin = {
  tenant_id: string;
  enabled: boolean;
  enabled_at: string | null;
  enabled_by_name: string | null;
  enabled_by_you: boolean;
};

export type AutoDepositOptinReply = {
  ok?: boolean;
  error?: unknown;
  message?: unknown;
  optin?: Partial<AutoDepositOptin> | null;
};

/** A refused opt-in request; `code` is the server's error code and `status` its HTTP status. */
export class AutoDepositOptinError extends Error {
  readonly code: string | null;
  readonly status: number | null;

  constructor(message: string, code: string | null, status: number | null = null) {
    super(message);
    this.name = "AutoDepositOptinError";
    this.code = code;
    this.status = status;
  }
}

const MESSAGES: Record<string, string> = {
  totp_required: "Enter your two-factor code to turn this on.",
  step_up_cancelled: "Nothing changed. A two-factor code is needed to turn this on.",
  not_authorized: "Only a member of this company can change this.",
  cross_tenant_denied: "Only a member of this company can change this.",
  tenant_not_found: "We could not find your company. Try again.",
  auto_deposit_optin_not_ready: "This is not ready yet. Nothing changed.",
  auto_deposit_optin_not_applied: "That did not save. Try again.",
};

/** A short, plain message for a refusal; the fallback when the code is not one of ours. */
export const autoDepositOptinErrorMessage = (code: string | null | undefined, fallback: string) =>
  (code && MESSAGES[code]) || fallback;

/**
 * True when the server cannot serve the opt-in at all (the database change or the route is not
 * live there yet): the card is then not shown, instead of a switch that cannot work.
 */
export const autoDepositOptinUnavailable = (error: unknown): boolean =>
  error instanceof AutoDepositOptinError
  && (error.code === "auto_deposit_optin_not_ready" || error.status === 404 || error.status === 501);

/** The server's reply as the card's state; anything but a real `true` is off. */
export const autoDepositOptinFromReply = (reply: AutoDepositOptinReply | null, tenantId: string): AutoDepositOptin => {
  const optin = reply?.optin ?? null;
  const enabled = optin?.enabled === true;
  return {
    tenant_id: tenantId,
    enabled,
    enabled_at: enabled && typeof optin?.enabled_at === "string" ? optin.enabled_at : null,
    enabled_by_name: enabled && typeof optin?.enabled_by_name === "string" && optin.enabled_by_name.trim()
      ? optin.enabled_by_name.trim()
      : null,
    enabled_by_you: enabled && optin?.enabled_by_you === true,
  };
};

/** "Turned on by Ada on Dec 15, 2026." for an opt-in that is on; null when it is off. */
export function autoDepositOptinTurnedOnLine(optin: AutoDepositOptin | null | undefined): string | null {
  if (!optin?.enabled) return null;
  const who = optin.enabled_by_you ? "you" : optin.enabled_by_name;
  const date = optin.enabled_at ? new Date(optin.enabled_at) : null;
  const when = date && !Number.isNaN(date.getTime())
    ? date.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" })
    : null;
  if (!who && !when) return null;
  if (!who) return `Turned on ${when}.`;
  return `Turned on by ${who}${when ? ` on ${when}` : ""}.`;
}
