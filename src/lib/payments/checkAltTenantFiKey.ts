/**
 * A tenant's own Check Alt FI key, set by the platform owner on Platform Admin -> Tenants -> Integrations ->
 * Register Tenant Account with CheckAlt.
 *
 * Owner 2026-12-05: "Each tenant gets its on FI key, not api username and password." A tenant with no key of its own
 * keeps the platform key for status checks of deposits already sent; registration and new deposits need the
 * tenant's own key unless it is the system tenant (owner 2026-12-11). The key lives only in AWS Secrets Manager; the website never reads it back.
 *
 * Server contract (aws/functions/api/providers/checkalt-tenant-fi-key.mjs):
 *   - checkalt-verify-account { action: "status" } returns fi_key: { configured, updated_at, source, readable },
 *     source "tenant" | "platform" | "unknown". A server without the change omits fi_key, and the card shows a note.
 *   - checkalt-register-account { tenant_id, action: "set_fi_key", tenant_fi_key, totp_code } saves it (platform owner
 *     only, authenticator code required). The field is tenant_fi_key: "fi_key" and "fiKey" are refused as
 *     browser-supplied provider config. There is no delete.
 *
 * Pure (no Supabase import) so aws/tests can run it under node. The rule matches the server's parseTenantFiKey.
 */

/** Must equal the action the API's checkalt-register-account handles. */
export const CHECKALT_SET_FI_KEY_ACTION = "set_fi_key";

/** The request field the API reads. */
export const TENANT_FI_KEY_FIELD = "tenant_fi_key";

export const CHECKALT_FI_KEY_MAX = 256;

/** Printable ASCII, no spaces or line breaks (the server's KEY_RE). */
export const CHECKALT_FI_KEY_PATTERN = /^[\x21-\x7e]+$/;

export const CHECKALT_FI_KEY_MESSAGE =
  "Enter the FI key exactly as Check Alt sent it: up to 256 characters, no spaces or line breaks.";

/** null when the typed key is acceptable (after trim), else the message. Empty is "not ready", not an error. */
export function validateTenantFiKey(raw: string): string | null {
  const value = String(raw ?? "").trim();
  if (!value) return null;
  if (value.length > CHECKALT_FI_KEY_MAX || !CHECKALT_FI_KEY_PATTERN.test(value)) return CHECKALT_FI_KEY_MESSAGE;
  return null;
}

export function tenantFiKeyReady(raw: string): boolean {
  const value = String(raw ?? "").trim();
  return value.length > 0 && validateTenantFiKey(value) === null;
}

export type TenantFiKeyStatus = {
  configured: boolean;
  updated_at: string | null;
  source: "tenant" | "platform" | "unknown";
  readable: boolean;
};

/** True when the status answer carries fi_key (the server supports per-tenant keys). */
export function statusHasFiKey(status: unknown): boolean {
  const fiKey = (status as { fi_key?: unknown } | null | undefined)?.fi_key;
  return Boolean(fiKey) && typeof fiKey === "object";
}

/** The fi_key part of a status (or save) answer, normalized; null when absent. Never holds a key value. */
export function fiKeyFromStatus(status: unknown): TenantFiKeyStatus | null {
  if (!statusHasFiKey(status)) return null;
  const raw = (status as { fi_key: Record<string, unknown> }).fi_key;
  const source = raw.source === "tenant" || raw.source === "platform" ? raw.source : "unknown";
  return {
    configured: raw.configured === true,
    updated_at: typeof raw.updated_at === "string" && raw.updated_at ? raw.updated_at : null,
    source,
    readable: raw.readable === true,
  };
}

export type FiKeyDisplay = "tenant" | "platform" | "unknown";

/** What the card says: the tenant's own key, the platform key, or that it could not be checked. */
export function fiKeyDisplay(fiKey: TenantFiKeyStatus | null): FiKeyDisplay {
  if (!fiKey) return "unknown";
  if (fiKey.configured && fiKey.source === "tenant") return "tenant";
  if (!fiKey.configured && fiKey.source === "platform" && fiKey.readable) return "platform";
  return "unknown";
}

/** The save body: exactly the four fields the API reads, the key trimmed. */
export function buildSetFiKeyBody(tenantId: string, key: string, totpCode: string) {
  return {
    tenant_id: tenantId,
    action: CHECKALT_SET_FI_KEY_ACTION,
    [TENANT_FI_KEY_FIELD]: String(key ?? "").trim(),
    totp_code: String(totpCode ?? "").trim(),
  } as { tenant_id: string; action: typeof CHECKALT_SET_FI_KEY_ACTION; tenant_fi_key: string; totp_code: string };
}
