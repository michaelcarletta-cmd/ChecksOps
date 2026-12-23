/**
 * Procore connection: the website side of the app-services route procore-connection
 * (aws/functions/api/procore.mjs).
 *
 * A member of a company clicks "Connect Procore" in Settings → Partners, signs in to Procore and
 * approves ChecksOps, and Procore sends them back to /integrations/procore/callback with a one-time
 * code. That page hands the code to the server, which keeps the tokens in AWS Secrets Manager. The
 * website only ever learns whether the company is connected, when, and as which Procore user.
 *
 * Pure helpers only (no React, no network), so aws/tests can import this file directly. The server
 * is the authority for every rule here.
 */

/** The app-services route. */
export const PROCORE_FUNCTION = "procore-connection";
/** Where Procore sends the person back; must equal the redirect URI saved in the Procore app. */
export const PROCORE_CALLBACK_PATH = "/integrations/procore/callback";
/** sessionStorage key holding the company the person started connecting, for the callback page. */
export const PROCORE_PENDING_TENANT_KEY = "checksops.procore.pendingTenant";

export const PROCORE_TITLE = "Procore";
export const PROCORE_DESCRIPTION =
  "Connect your Procore account so ChecksOps can see your Procore projects. ChecksOps only reads from Procore; it does not change anything there.";

export type ProcoreUser = { id: number | string | null; login: string | null; name: string | null };

export type ProcoreStatus = {
  available: boolean;
  connected: boolean;
  connected_at: string | null;
  procore_user: ProcoreUser | null;
};

export type ProcoreProject = {
  id: number | string | null;
  name: string | null;
  project_number: string | null;
  city: string | null;
  state_code: string | null;
  active: boolean | null;
};

export type ProcoreCompany = {
  id: number | string;
  name: string | null;
  projects: ProcoreProject[];
  projects_error: string | null;
};

export type ProcoreReply = {
  ok?: boolean;
  error?: unknown;
  message?: unknown;
  available?: unknown;
  connected?: unknown;
  connected_at?: unknown;
  procore_user?: unknown;
  authorize_url?: unknown;
  tenant_slug?: unknown;
  companies?: unknown;
};

/** A refused request; `code` is the server's error code. */
export class ProcoreError extends Error {
  readonly code: string | null;
  readonly status: number | null;

  constructor(message: string, code: string | null, status: number | null = null) {
    super(message);
    this.name = "ProcoreError";
    this.code = code;
    this.status = status;
  }
}

const MESSAGES: Record<string, string> = {
  not_member: "Only a member of this company can manage its Procore connection.",
  not_configured: "Procore is not set up yet. Nothing was changed.",
  not_connected: "This company is not connected to Procore yet.",
  invalid_state: "This Procore sign-in link is not valid or has expired. Start again from Settings.",
  state_mismatch: "This Procore sign-in was started by a different user or company. Start again from Settings.",
  invalid_code: "Procore did not send a valid sign-in code. Start again from Settings.",
  exchange_failed: "Procore did not accept the sign-in. Start again from Settings.",
  procore_unreachable: "We could not reach Procore. Try again in a minute.",
  reconnect_required: "The Procore connection has expired. Connect Procore again.",
  secret_unreadable: "We could not read this company's Procore connection. Try again.",
  secret_write_failed: "We could not save the Procore connection. Try again.",
  missing_tenant: "Your company isn't loaded yet. Try again in a moment.",
  // The side panel (Procore → ChecksOps panel next to a project).
  invalid_procore_ids: "Procore did not say which project this is. Open the panel from a Procore project.",
  invalid_job: "Pick one claim or cash job to link.",
  job_not_found: "That claim or cash job is not in this company.",
  project_not_found: "This company's Procore connection cannot see this project. Check the Procore company, or connect Procore again from Settings → Partners.",
  procore_panel_not_ready: "The Procore panel is not set up yet. Nothing was changed.",
};

/** A short, plain message for a refusal; the fallback when the code is not one of ours. */
export const procoreErrorMessage = (code: string | null | undefined, fallback: string) =>
  (code && MESSAGES[code]) || fallback;

const str = (value: unknown) => (typeof value === "string" && value ? value : null);

export const procoreUserFrom = (value: unknown): ProcoreUser | null => {
  if (!value || typeof value !== "object") return null;
  const v = value as Record<string, unknown>;
  const id = typeof v.id === "number" || typeof v.id === "string" ? v.id : null;
  return { id, login: str(v.login), name: str(v.name) };
};

export const procoreStatusFrom = (reply: ProcoreReply | null): ProcoreStatus => ({
  available: reply?.available !== false,
  connected: reply?.connected === true,
  connected_at: str(reply?.connected_at),
  procore_user: procoreUserFrom(reply?.procore_user),
});

/** "Connected as Ada Lovelace (ada@example.com)" or null. */
export const procoreConnectedLine = (status: ProcoreStatus | null | undefined) => {
  if (!status?.connected) return null;
  const u = status.procore_user;
  const who = u?.name && u?.login ? `${u.name} (${u.login})` : u?.name || u?.login || null;
  return who ? `Connected as ${who}` : "Connected";
};

/** Only a Procore sign-in page is ever opened from the start reply. */
export const isProcoreAuthorizeUrl = (value: unknown): value is string => {
  if (typeof value !== "string") return false;
  try {
    const url = new URL(value);
    return url.protocol === "https:"
      && (url.hostname === "login.procore.com" || url.hostname === "login-sandbox.procore.com")
      && url.pathname === "/oauth/authorize";
  } catch {
    return false;
  }
};

export type ProcoreCallbackParams =
  | { kind: "code"; code: string; state: string }
  | { kind: "denied"; error: string }
  | { kind: "invalid" };

/** Reads Procore's redirect: ?code=…&state=… on success, ?error=… when the person said no. */
export const procoreCallbackParams = (search: string): ProcoreCallbackParams => {
  const params = new URLSearchParams(search);
  const error = params.get("error");
  if (error) return { kind: "denied", error };
  const code = params.get("code");
  const state = params.get("state");
  if (code && state) return { kind: "code", code, state };
  return { kind: "invalid" };
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The company a state names, read without checking the signature (the server checks it). Used only
 * when sessionStorage lost the pending company, e.g. the sign-in finished in another tab.
 */
export const procoreStateTenant = (state: string): string | null => {
  const payload = state.split(".")[0];
  if (!payload) return null;
  try {
    const base64 = payload.replace(/-/g, "+").replace(/_/g, "/");
    const padded = base64 + "=".repeat((4 - (base64.length % 4)) % 4);
    const parsed = JSON.parse(atob(padded));
    return typeof parsed?.t === "string" && UUID_RE.test(parsed.t) ? parsed.t.toLowerCase() : null;
  } catch {
    return null;
  }
};

export const procoreCompaniesFrom = (reply: ProcoreReply | null): ProcoreCompany[] => {
  if (!Array.isArray(reply?.companies)) return [];
  return (reply!.companies as unknown[])
    .filter((c): c is Record<string, unknown> => !!c && typeof c === "object")
    .map((c) => ({
      id: (typeof c.id === "number" || typeof c.id === "string" ? c.id : "") as number | string,
      name: str(c.name),
      projects: Array.isArray(c.projects)
        ? (c.projects as Record<string, unknown>[]).map((p) => ({
          id: typeof p?.id === "number" || typeof p?.id === "string" ? p.id : null,
          name: str(p?.name),
          project_number: str(p?.project_number),
          city: str(p?.city),
          state_code: str(p?.state_code),
          active: typeof p?.active === "boolean" ? p.active : null,
        }))
        : [],
      projects_error: str(c.projects_error),
    }));
};
