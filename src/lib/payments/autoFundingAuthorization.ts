/**
 * Automatic funding bank debit authorization: which version of the wording the company must
 * accept, and when the panel asks for it again (owner, 2026-12-19: "Yes, include re-accepting").
 *
 * Display rule only. The server still decides on authorization_accepted_at alone and stamps a
 * fresh acceptance whenever a save carries authorization_version; nothing here changes that.
 */

/** The wording version recorded with an acceptance. Bump it whenever the authorization text changes. */
export const AUTHORIZATION_VERSION = "2026-12-ach-debit-v2";

/** The amounts the authorization names: the reserve target and the two pull limits, in cents. */
export interface AutoFundingLimits {
  targetCents: number;
  maxSingleCents: number;
  maxDailyCents: number;
}

export interface AutoFundingAuthorizationInput {
  /** authorization_accepted_at of the saved settings (null when never accepted). */
  acceptedAt: string | null | undefined;
  /** authorization_version of the saved settings. */
  acceptedVersion: string | null | undefined;
  /** The saved limits, or null when nothing is saved yet. */
  saved: AutoFundingLimits | null;
  /** The limits currently in the form. */
  form: AutoFundingLimits;
  /** The version the panel shows; defaults to AUTHORIZATION_VERSION. */
  currentVersion?: string;
}

export interface AutoFundingAuthorizationState {
  /** An acceptance is on file (any version). */
  accepted: boolean;
  /** An acceptance is on file, but for older wording. */
  termsChanged: boolean;
  /** An acceptance is on file, and the form's limits differ from the saved ones. */
  limitsChanged: boolean;
  /** Show the authorization box and its "Accept and save" button. */
  needsAcceptance: boolean;
}

/** True when any of the form's limits differs from the saved limits. */
export function autoFundingLimitsDiffer(saved: AutoFundingLimits | null, form: AutoFundingLimits): boolean {
  if (!saved) return false;
  return (
    saved.targetCents !== form.targetCents ||
    saved.maxSingleCents !== form.maxSingleCents ||
    saved.maxDailyCents !== form.maxDailyCents
  );
}

/** Whether the panel must ask the company to accept the authorization (again), and why. */
export function autoFundingAuthorizationState(input: AutoFundingAuthorizationInput): AutoFundingAuthorizationState {
  const current = input.currentVersion ?? AUTHORIZATION_VERSION;
  const accepted = Boolean(input.acceptedAt);
  const termsChanged = accepted && (input.acceptedVersion ?? null) !== current;
  const limitsChanged = accepted && autoFundingLimitsDiffer(input.saved, input.form);
  return {
    accepted,
    termsChanged,
    limitsChanged,
    needsAcceptance: !accepted || termsChanged || limitsChanged,
  };
}
