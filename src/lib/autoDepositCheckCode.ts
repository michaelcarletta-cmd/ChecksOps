/**
 * Automatic check deposits: the authenticator code for one check, asked for when a company member
 * pushes the check forward after review.
 *
 * Owner decisions 2026-12-15: "Once a company pushed the check forward after review adding the
 * Authenticator is fine to have there"; "Code per check"; the screen that asks for the code is the
 * existing step-up dialog. The server records the code for this one check at its current amount
 * (action deposit.auto_authorize) and the scheduled job deposits only a check that has one.
 *
 * Pure helpers only (no React, no network, no imports), so aws/tests can import this file directly.
 * The server is the authority for every rule here; the review decision never depends on the code.
 */

/** The two-factor step-up action the server records for one check; the scheduled job accepts only this. */
export const AUTO_DEPOSIT_CHECK_TOTP_ACTION = "deposit.auto_authorize";

/**
 * The review decisions that push a check forward toward its deposit: to the payees for signing, or
 * straight to ready for deposit. Every other decision (loss draft, branch deposit, reissue, hold,
 * back to review, void) does not lead to a deposit this job makes, so it never asks for a code.
 */
export const AUTO_DEPOSIT_CODE_DEPOSIT_PATHS = Object.freeze([
  "endorsements_in_progress",
  "approved_for_deposit",
] as const);

/** The stages the server reports after one of those decisions. */
export const AUTO_DEPOSIT_CODE_STAGES = Object.freeze(["endorsing", "ready_for_deposit"] as const);

export const AUTO_DEPOSIT_CODE_TITLE = "Deposit this check automatically";
export const AUTO_DEPOSIT_CODE_DESCRIPTION = "Enter the 6-digit code from your authenticator app.";

export const AUTO_DEPOSIT_CODE_ACCEPTED_TITLE = "Automatic deposit is set";
export const AUTO_DEPOSIT_CODE_ACCEPTED_MESSAGE =
  "This check will be deposited automatically once everyone has signed.";
export const AUTO_DEPOSIT_CODE_SKIPPED_TITLE = "No automatic deposit";
export const AUTO_DEPOSIT_CODE_SKIPPED_MESSAGE =
  "This check will not be deposited automatically. You can still use Deposit.";

const text = (value: unknown): string => (typeof value === "string" ? value.trim() : "");

export type AutoDepositCodeQuestion = {
  /** The decision the reviewer saved. */
  depositPath: unknown;
  /** The stage the server confirmed for that decision. */
  newStage: unknown;
  checkId: unknown;
  /** The company that owns the check. */
  checkTenantId: unknown;
  /** The opt-in as the server last answered it; null or undefined when it could not be read. */
  optin: { tenant_id?: unknown; enabled?: unknown } | null | undefined;
};

/**
 * Should the review screen ask for the code now? Only after a saved decision that pushed the check
 * forward, and only when the check's own company has automatic deposits on. An opt-in that is off,
 * unread, or for another company means no: the screen then behaves exactly as before.
 */
export function shouldAskAutoDepositCode(input: AutoDepositCodeQuestion): boolean {
  const checkId = text(input.checkId);
  const tenantId = text(input.checkTenantId);
  if (!checkId || !tenantId) return false;
  if (!(AUTO_DEPOSIT_CODE_DEPOSIT_PATHS as readonly string[]).includes(text(input.depositPath))) return false;
  if (!(AUTO_DEPOSIT_CODE_STAGES as readonly string[]).includes(text(input.newStage))) return false;
  const optin = input.optin;
  if (!optin || optin.enabled !== true) return false;
  return text(optin.tenant_id) === tenantId;
}

/** The existing step-up dialog's request for one check; the amount is the server's, never sent. */
export const autoDepositCodeStepUpRequest = (checkId: string, tenantId: string) => ({
  actionKey: AUTO_DEPOSIT_CHECK_TOTP_ACTION,
  checkId,
  tenantId,
  title: AUTO_DEPOSIT_CODE_TITLE,
  description: AUTO_DEPOSIT_CODE_DESCRIPTION,
});

/** The toast after the dialog closes: accepted, or cancelled / failed (the check moved either way). */
export const autoDepositCodeOutcome = (accepted: boolean) =>
  accepted
    ? { title: AUTO_DEPOSIT_CODE_ACCEPTED_TITLE, description: AUTO_DEPOSIT_CODE_ACCEPTED_MESSAGE }
    : { title: AUTO_DEPOSIT_CODE_SKIPPED_TITLE, description: AUTO_DEPOSIT_CODE_SKIPPED_MESSAGE };
