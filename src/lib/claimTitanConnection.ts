/**
 * ClaimTitan connection: the website side of the app-services route claimtitan-connection
 * (aws/functions/api/claimtitan.mjs). Design: docs/CLAIMTITAN_INTEGRATION_DESIGN.md §3 (step 4).
 *
 * A member of a company enters a ClaimTitan user's email and password in Settings → Partners. The
 * server signs in to ClaimTitan once, keeps the token in AWS Secrets Manager and forgets the
 * password; the website never sees the token. If the user is on several ClaimTitan teams the member
 * picks one. Then the member previews ClaimTitan's open claims against the company's claims and links
 * the exact claim-number matches (or one claim by hand). Nothing creates a claim yet.
 *
 * Phase B (docs/CLAIMTITAN_PHASE_B_NOTES_DESIGN.md §3, step 4): a member can turn on check-update notes, which
 * ChecksOps writes on the linked ClaimTitan claims as the connected ClaimTitan user. The card shows the switch and
 * the notes summary the status reply carries (null where the server has no notes yet).
 *
 * Pure helpers only (no React, no network), so aws/tests can import this file directly. The server
 * is the authority for every rule here.
 */

/** The app-services route. */
export const CLAIMTITAN_FUNCTION = "claimtitan-connection";

export const CLAIMTITAN_TITLE = "ClaimTitan";
export const CLAIMTITAN_DESCRIPTION =
  "Connect your ClaimTitan team so ChecksOps can match your ClaimTitan claims to your ChecksOps claims. ChecksOps only reads from ClaimTitan; it does not change anything there.";
/** Shown above the sign-in form (design §3 step 1). */
export const CLAIMTITAN_USER_ADVICE =
  "Use a ClaimTitan user made for this (for example \"ChecksOps integration\") with read access to claims. ChecksOps sees what that user can see. The password is used once to sign in and is not saved.";

export type ClaimTitanConnection = {
  id: string | null;
  team_id: number | null;
  team_name: string | null;
  ct_user_email: string | null;
  status: "active" | "needs_reconnect" | "disconnected" | null;
  connected_at: string | null;
  last_refresh_at: string | null;
  last_error_code: string | null;
  last_error_at: string | null;
};

export type ClaimTitanNoteFailure = { at: string | null; statusCode: number | null; message: string };

/** Phase B's notes summary: the switch, notes sent in the last 7 days, the last sent time and the last failure. */
export type ClaimTitanNotes = {
  enabled: boolean;
  sent7d: number;
  lastSentAt: string | null;
  lastFailure: ClaimTitanNoteFailure | null;
};

export type ClaimTitanStatus = {
  available: boolean;
  connected: boolean;
  connection: ClaimTitanConnection | null;
  links: { linked: number; stale: number };
  /** Null where the server has no notes (SQL 204 not applied there), and then the card shows no switch. */
  notes: ClaimTitanNotes | null;
};

export type ClaimTitanTeam = { id: number; name: string };

export type ClaimTitanCandidate = { claim_id: string; claim_number: string | null };

export type ClaimTitanCategory = "linked" | "match" | "needs_review" | "new";

export type ClaimTitanClaim = {
  ct_claim_id: number;
  claim_number: string | null;
  job_name: string | null;
  policyholder_name: string | null;
  city: string | null;
  state: string | null;
  category: ClaimTitanCategory;
  reason: string | null;
  claim_id: string | null;
  candidates: ClaimTitanCandidate[];
  /** Linked claims only: how the link was made (matched_claim_number, manual or created) and whether it is stale. */
  match_method: string | null;
  stale: boolean;
};

export type ClaimTitanSummary = { linked: number; match: number; needs_review: number; new: number };

export type ClaimTitanPreview = {
  summary: ClaimTitanSummary;
  claims: ClaimTitanClaim[];
  more: boolean;
};

export type ClaimTitanImportResult = {
  linkedNow: number;
  skipped: number;
  needsReview: number;
  notCreated: number;
  more: boolean;
};

export type ClaimTitanReply = Record<string, unknown> & { ok?: unknown; error?: unknown; message?: unknown };

/** A refused request; `code` is the server's error code. */
/**
 * True when the API has no ClaimTitan route yet (an environment the ClaimTitan server code has not reached):
 * the API's provider dispatcher answers unknown function names with `provider_disabled`. The ClaimTitan route
 * itself never sends that code, so the card hides instead of showing an error it cannot recover from.
 */
export function claimTitanRouteMissing(error: unknown): boolean {
  return error instanceof ClaimTitanError && error.code === "provider_disabled";
}

export class ClaimTitanError extends Error {
  readonly code: string | null;
  readonly status: number | null;

  constructor(message: string, code: string | null, status: number | null = null) {
    super(message);
    this.name = "ClaimTitanError";
    this.code = code;
    this.status = status;
  }
}

const MESSAGES: Record<string, string> = {
  not_configured: "ClaimTitan is not set up yet. Nothing was changed.",
  not_member: "Only a member of this company can manage its ClaimTitan connection.",
  invalid_credentials: "Enter the ClaimTitan user's email and password.",
  login_rejected: "ClaimTitan did not accept that email and password.",
  already_connected: "This company is already connected to ClaimTitan. Disconnect first to connect a different team.",
  no_teams: "That ClaimTitan user is not on any team. Nothing was saved.",
  team_not_available: "That team is not one of the ClaimTitan user's teams.",
  team_pick_expired: "The ClaimTitan sign-in waiting for a team has expired. Connect again.",
  not_connected: "This company is not connected to ClaimTitan yet.",
  reconnect_required: "ClaimTitan no longer accepts the saved sign-in. Connect ClaimTitan again.",
  claimtitan_no_permission: "The ClaimTitan user does not have permission to read that. Nothing was changed.",
  rate_limited: "ClaimTitan asked us to slow down. Try again in a minute.",
  claimtitan_unreachable: "We could not reach ClaimTitan. Try again in a minute.",
  secret_unreadable: "We could not read this company's ClaimTitan connection. Try again.",
  secret_write_failed: "We could not save the ClaimTitan connection. Nothing was saved.",
  invalid_link: "Pick a ClaimTitan claim and one of your claims.",
  ct_claim_not_found: "ClaimTitan does not show that claim to this connection.",
  claim_not_found: "That claim is not one of this company's claims.",
  link_conflict: "That ClaimTitan claim is already linked to a different claim.",
  claim_already_linked: "That claim is already linked to a different ClaimTitan claim.",
  claimtitan_not_ready: "The ClaimTitan connection is not ready yet. Nothing was changed.",
  missing_tenant: "Your company isn't loaded yet. Try again in a moment.",
  invalid_notes_switch: "Say whether check-update notes should be on or off.",
};

/** A short, plain message for a refusal; the fallback when the code is not one of ours. */
export const claimTitanErrorMessage = (code: string | null | undefined, fallback: string) =>
  (code && MESSAGES[code]) || fallback;

/** Why a ClaimTitan claim waits for a person (design §6 step 3). */
export const CLAIMTITAN_REVIEW_REASONS: Record<string, string> = {
  no_claim_number: "ClaimTitan has no claim number for it.",
  several_claims_match: "More than one of your claims has this claim number.",
  claim_already_linked: "Your claim with this number is already linked to another ClaimTitan claim.",
  claim_number_repeated_in_claimtitan: "More than one ClaimTitan claim has this claim number.",
};
export const claimTitanReviewReason = (reason: string | null | undefined) =>
  (reason && CLAIMTITAN_REVIEW_REASONS[reason]) || "Needs a person to check it.";

const str = (value: unknown) => (typeof value === "string" && value ? value : null);
const count = (value: unknown) => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0);
const positiveId = (value: unknown) => {
  const n = typeof value === "number" ? value : typeof value === "string" && /^[1-9][0-9]*$/.test(value) ? Number(value) : NaN;
  return Number.isSafeInteger(n) && n > 0 ? n : null;
};
const STATUSES = new Set(["active", "needs_reconnect", "disconnected"]);
const CATEGORIES = new Set(["linked", "match", "needs_review", "new"]);

export const claimTitanConnectionFrom = (value: unknown): ClaimTitanConnection | null => {
  if (!value || typeof value !== "object") return null;
  const v = value as Record<string, unknown>;
  const status = typeof v.status === "string" && STATUSES.has(v.status) ? (v.status as ClaimTitanConnection["status"]) : null;
  return {
    id: str(v.id),
    team_id: positiveId(v.team_id),
    team_name: str(v.team_name),
    ct_user_email: str(v.ct_user_email),
    status,
    connected_at: str(v.connected_at),
    last_refresh_at: str(v.last_refresh_at),
    last_error_code: str(v.last_error_code),
    last_error_at: str(v.last_error_at),
  };
};

const noteFailureFrom = (value: unknown): ClaimTitanNoteFailure | null => {
  if (!value || typeof value !== "object") return null;
  const v = value as Record<string, unknown>;
  const message = str(v.message);
  if (!message) return null;
  const code = typeof v.status_code === "number" && Number.isInteger(v.status_code) ? v.status_code : null;
  return { at: str(v.at), statusCode: code, message };
};

export const claimTitanNotesFrom = (value: unknown): ClaimTitanNotes | null => {
  if (!value || typeof value !== "object") return null;
  const v = value as Record<string, unknown>;
  return {
    enabled: v.enabled === true,
    sent7d: count(v.sent_7d),
    lastSentAt: str(v.last_sent_at),
    lastFailure: noteFailureFrom(v.last_failure),
  };
};

export const claimTitanStatusFrom = (reply: ClaimTitanReply | null): ClaimTitanStatus => {
  const links = reply?.links && typeof reply.links === "object" ? (reply.links as Record<string, unknown>) : {};
  return {
    available: reply?.available !== false,
    connected: reply?.connected === true,
    connection: claimTitanConnectionFrom(reply?.connection),
    links: { linked: count(links.linked), stale: count(links.stale) },
    notes: claimTitanNotesFrom(reply?.notes),
  };
};

/** The switch's label (design §3 step 1). */
export const CLAIMTITAN_NOTES_LABEL = "Post check updates to ClaimTitan as notes";

/** The plain words next to the switch (design §3 step 1), naming the ClaimTitan user the notes are written as. */
export const claimTitanNotesAdvice = (ctUserEmail: string | null | undefined) =>
  "ChecksOps adds an internal Billing note to the ClaimTitan claim when a check on a linked claim moves (received, "
  + "signatures requested, approved, deposited). Notes are written as "
  + (ctUserEmail ? ctUserEmail : "the connected ClaimTitan user")
  + ". Checks that moved before you turn this on get no notes. Turn this off if ClaimTitan already shows these updates.";

const when = (iso: string | null) => {
  if (!iso) return null;
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? null : date.toLocaleString();
};

/**
 * The status lines under the switch (design §3 step 3): notes sent in the last 7 days and the last one's time, then
 * the last failure in plain words. The failure message is the server's own sentence, never ClaimTitan's reply.
 */
export const claimTitanNotesLines = (notes: ClaimTitanNotes | null | undefined): string[] => {
  if (!notes) return [];
  const lines: string[] = [];
  const last = when(notes.lastSentAt);
  if (notes.sent7d > 0 || last) {
    lines.push(`${notes.sent7d} ${notes.sent7d === 1 ? "note" : "notes"} sent in the last 7 days${last ? ` · last sent ${last}` : ""}.`);
  } else if (notes.enabled) {
    lines.push("No notes sent yet.");
  }
  if (notes.lastFailure) {
    const at = when(notes.lastFailure.at);
    lines.push(`Last problem${at ? ` (${at})` : ""}: ${notes.lastFailure.message}`);
  }
  return lines;
};

/** Plain words for the refresh job's last error code (claimtitan-sync.mjs, runClaimTitanRefresh). */
const REFRESH_PROBLEMS: Record<string, string> = {
  claimtitan_no_permission: "ClaimTitan did not let the connected user list claims.",
};

/**
 * The claim refresh lines (refresh design §7): when ChecksOps last checked ClaimTitan for claims to link, then the
 * last problem in plain words. None until the refresh has run once or failed, so nothing shows while it is off.
 */
export const claimTitanRefreshLines = (status: ClaimTitanStatus | null | undefined): string[] => {
  const c = status?.connection;
  if (!c || c.status !== "active") return [];
  const lines: string[] = [];
  const last = when(c.last_refresh_at);
  if (last) lines.push(`ClaimTitan claims last checked ${last}. Claims with the same claim number are linked automatically.`);
  if (c.last_error_code) {
    const at = when(c.last_error_at);
    const message = REFRESH_PROBLEMS[c.last_error_code]
      ?? "ChecksOps could not check ClaimTitan for claims. It tries again every 5 minutes.";
    lines.push(`Last problem${at ? ` (${at})` : ""}: ${message}`);
  }
  return lines;
};

/** The state the card shows: not connected, connected, or connected but ClaimTitan refused the saved sign-in. */
export const claimTitanState = (status: ClaimTitanStatus | null | undefined): "disconnected" | "connected" | "needs_reconnect" => {
  if (status?.connected) return "connected";
  if (status?.connection?.status === "needs_reconnect") return "needs_reconnect";
  return "disconnected";
};

/** "Acme Roofing, as integration@example.com" or null. */
export const claimTitanConnectedLine = (status: ClaimTitanStatus | null | undefined) => {
  const c = status?.connection;
  if (!c || c.status === "disconnected") return null;
  const team = c.team_name || (c.team_id ? `Team ${c.team_id}` : null);
  if (team && c.ct_user_email) return `${team}, as ${c.ct_user_email}`;
  return team || c.ct_user_email || null;
};

/** The teams a waiting login offers, or null when the reply finished the connection. */
export const claimTitanTeamsFrom = (reply: ClaimTitanReply | null): ClaimTitanTeam[] | null => {
  if (reply?.team_pick_required !== true || !Array.isArray(reply.teams)) return null;
  return (reply.teams as unknown[])
    .map((t) => (t && typeof t === "object" ? (t as Record<string, unknown>) : null))
    .map((t) => (t ? { id: positiveId(t.id), name: str(t.name) } : null))
    .filter((t): t is { id: number; name: string | null } => !!t && t.id !== null)
    .map((t) => ({ id: t.id, name: t.name || `Team ${t.id}` }));
};

const candidatesFrom = (value: unknown): ClaimTitanCandidate[] => (Array.isArray(value)
  ? (value as unknown[])
    .map((c) => (c && typeof c === "object" ? (c as Record<string, unknown>) : null))
    .filter((c): c is Record<string, unknown> => !!c && !!str(c.claim_id))
    .map((c) => ({ claim_id: str(c.claim_id)!, claim_number: str(c.claim_number) }))
  : []);

export const claimTitanClaimsFrom = (value: unknown): ClaimTitanClaim[] => (Array.isArray(value)
  ? (value as unknown[])
    .map((c) => (c && typeof c === "object" ? (c as Record<string, unknown>) : null))
    .filter((c): c is Record<string, unknown> => !!c && positiveId(c.ct_claim_id) !== null
      && typeof c.category === "string" && CATEGORIES.has(c.category))
    .map((c) => ({
      ct_claim_id: positiveId(c.ct_claim_id)!,
      claim_number: str(c.claim_number),
      job_name: str(c.job_name),
      policyholder_name: str(c.policyholder_name),
      city: str(c.city),
      state: str(c.state),
      category: c.category as ClaimTitanCategory,
      reason: str(c.reason),
      claim_id: str(c.claim_id),
      candidates: candidatesFrom(c.candidates),
      match_method: str(c.match_method),
      stale: c.stale === true,
    }))
  : []);

const summaryFrom = (value: unknown): ClaimTitanSummary => {
  const s = value && typeof value === "object" ? (value as Record<string, unknown>) : {};
  return { linked: count(s.linked), match: count(s.match), needs_review: count(s.needs_review), new: count(s.new) };
};

/**
 * How a linked claim was linked, in words: "Matched by claim number · Same claim number in ChecksOps", "Linked by hand"
 * or "Created from ClaimTitan". A match by claim number means the ChecksOps claim carries the same number (ignoring
 * case, spaces and dashes); a claim linked by hand may not, and the API does not return the ChecksOps claim's number.
 * The company app has no page for one claim, so the card links nowhere.
 */
export const claimTitanLinkLine = (claim: Pick<ClaimTitanClaim, "ct_claim_id" | "match_method" | "stale">) => {
  const how = claim.match_method === "matched_claim_number" ? "Matched by claim number · Same claim number in ChecksOps"
    : claim.match_method === "manual" ? "Linked by hand"
      : claim.match_method === "created" ? "Created from ClaimTitan"
        : "Linked";
  return `ClaimTitan claim ${claim.ct_claim_id} · ${how}${claim.stale ? " · no longer found in ClaimTitan" : ""}`;
};

export const claimTitanPreviewFrom = (reply: ClaimTitanReply | null): ClaimTitanPreview => ({
  summary: summaryFrom(reply?.summary),
  claims: claimTitanClaimsFrom(reply?.claims),
  more: reply?.more === true,
});

export const claimTitanImportFrom = (reply: ClaimTitanReply | null): ClaimTitanImportResult => {
  const s = reply?.summary && typeof reply.summary === "object" ? (reply.summary as Record<string, unknown>) : {};
  return {
    linkedNow: count(s.linked_now),
    skipped: count(s.skipped),
    needsReview: count(s.needs_review),
    notCreated: count(s.not_created),
    more: reply?.more === true,
  };
};

/** "Linked 3 claims. 2 need review. 4 are not in ChecksOps yet." */
export const claimTitanImportLine = (result: ClaimTitanImportResult) => {
  const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
  const parts = [`Linked ${plural(result.linkedNow, "claim", "claims")}.`];
  if (result.skipped) parts.push(`${plural(result.skipped, "was", "were")} skipped because ${result.skipped === 1 ? "it" : "they"} changed since the preview.`);
  if (result.needsReview) parts.push(`${plural(result.needsReview, "needs", "need")} review.`);
  if (result.notCreated) parts.push(`${plural(result.notCreated, "is", "are")} not in ChecksOps yet.`);
  if (result.more) parts.push("ClaimTitan has more open claims than one import reads; run it again for the rest.");
  return parts.join(" ");
};

/** "Main St job · Pat Lee · Tulsa, OK" for one ClaimTitan claim. */
export const claimTitanClaimLine = (claim: ClaimTitanClaim) => [
  claim.job_name,
  claim.policyholder_name,
  [claim.city, claim.state].filter(Boolean).join(", ") || null,
].filter(Boolean).join(" · ");
