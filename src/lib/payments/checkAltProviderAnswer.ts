/**
 * Check Alt's own answer to a refused call, for the tenant Check Alt card.
 *
 * Owner 2026-12-14, after "Check alt refused" on Re-register: "Yes show Check Alt's error message on the card".
 *
 * Server contract (aws/functions/api/providers/production/checkalt-register.mjs):
 *   - checkalt-register-account refused by Check Alt: error "checkalt_registration_failed", providerStatus (Check
 *     Alt's HTTP status), details (Check Alt's body, account numbers masked by maskCheckAltPayload).
 *   - checkalt-verify-account user/account: data or details (Check Alt's body, masked).
 *
 * Pure (no Supabase import) so aws/tests can run it under node. It only reads what the server already masked.
 */

export type CheckAltProviderAnswer = {
  /** Check Alt's HTTP status, when the server reported it. */
  status: number | null;
  /** Check Alt's own message, when its body carries one. */
  message: string | null;
  /** Check Alt's body as the server returned it (masked). */
  payload: unknown;
};

/** Longest message shown in the one-line summary; the full body is shown below it. */
export const CHECKALT_PROVIDER_MESSAGE_MAX = 300;

const MESSAGE_KEYS = ["message", "errorMessage", "error_message", "errorDescription", "error_description", "detail",
  "title", "statusText", "reason", "error", "raw"] as const;

const asRecord = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;

const clip = (text: string): string => {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > CHECKALT_PROVIDER_MESSAGE_MAX ? `${flat.slice(0, CHECKALT_PROVIDER_MESSAGE_MAX - 1)}…` : flat;
};

/** Check Alt's own message from its body: a plain string, a known key, or the first entry of an errors list. */
export const checkAltProviderMessage = (payload: unknown, depth = 0): string | null => {
  if (typeof payload === "string") return payload.trim() ? clip(payload) : null;
  if (depth > 2) return null;
  const record = asRecord(payload);
  if (record) {
    for (const key of MESSAGE_KEYS) {
      const value = record[key];
      if (typeof value === "string" && value.trim()) return clip(value);
      if (value && typeof value === "object") {
        const nested = checkAltProviderMessage(value, depth + 1);
        if (nested) return nested;
      }
    }
    for (const key of ["errors", "messages"]) {
      const list = record[key];
      if (Array.isArray(list) && list.length) {
        const first = checkAltProviderMessage(list[0], depth + 1);
        if (first) return first;
      }
    }
    return null;
  }
  if (Array.isArray(payload) && payload.length) return checkAltProviderMessage(payload[0], depth + 1);
  return null;
};

/**
 * Check Alt's answer inside a failed reply from the API, or null when the reply holds none (the call was refused
 * before Check Alt was asked, for example a missing code or FI key: the server's own message covers those).
 */
export const checkAltProviderAnswer = (data: unknown): CheckAltProviderAnswer | null => {
  const reply = asRecord(data);
  if (!reply) return null;
  const rawStatus = reply.providerStatus;
  const status = typeof rawStatus === "number" && Number.isInteger(rawStatus) && rawStatus >= 100 && rawStatus <= 599
    ? rawStatus
    : null;
  const payload = reply.details ?? reply.data ?? null;
  if (status === null && (payload === null || payload === undefined)) return null;
  if (reply.liveProviderCalled === false) return null;
  return { status, message: checkAltProviderMessage(payload), payload };
};

/** One line for the card: "Check Alt answered 402: Not authorized." */
export const checkAltProviderSummary = (answer: CheckAltProviderAnswer): string => {
  const head = answer.status === null ? "Check Alt answered" : `Check Alt answered ${answer.status}`;
  return answer.message ? `${head}: ${answer.message}` : `${head} without a message.`;
};
