import {
  AWS_STAGING_AUTH_SESSION_KEY,
  AWS_STAGING_MORTGAGE_AUTH_SESSION_KEY,
  awsApiBaseUrl,
} from "@/lib/awsStaging";
import { identityTenantMemberships } from "@/lib/workspaceAccess";

const PENDING_KEY_DEFAULT = "checksops.aws.staging.passwordless.pending";
const PENDING_KEY_MORTGAGE = "checksops.aws.staging.passwordless.pending.mortgage-ops";

export type AwsPasswordlessPortal = "checkops" | "mortgage-ops";

type StartResult = {
  email: string;
  session: string;
  challenge: "EMAIL_OTP";
  destination?: string | null;
  /** The App Store review demo account: no email is sent; the code is the account's demo code. */
  appReview?: boolean;
};

type VerifyResult = {
  idToken: string;
  accessToken: string;
  refreshToken?: string | null;
  expiresIn?: number;
};

export type AwsPasswordlessOptions = {
  /** Portal-scoped session key (Mortgage Desk isolation). */
  sessionKey?: string;
  /** Portal-scoped pending OTP key. */
  pendingKey?: string;
  portal?: AwsPasswordlessPortal;
};

const resolveKeys = (options: AwsPasswordlessOptions = {}) => {
  const portal = options.portal || "checkops";
  const sessionKey =
    options.sessionKey ||
    (portal === "mortgage-ops"
      ? AWS_STAGING_MORTGAGE_AUTH_SESSION_KEY
      : AWS_STAGING_AUTH_SESSION_KEY);
  const pendingKey =
    options.pendingKey ||
    (portal === "mortgage-ops" ? PENDING_KEY_MORTGAGE : PENDING_KEY_DEFAULT);
  return { sessionKey, pendingKey };
};

const post = async (path: string, body: Record<string, unknown>) => {
  const response = await fetch(`${awsApiBaseUrl()}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  let payload: any = {};
  try { payload = await response.json(); } catch { payload = {}; }
  if (!response.ok || payload?.ok === false) {
    throw new Error(String(payload?.message || payload?.error || "We couldn't reach the sign-in service. Check your connection and try again."));
  }
  return payload;
};

export async function startAwsEmailOtp(
  email: string,
  options: AwsPasswordlessOptions = {},
): Promise<StartResult> {
  const { pendingKey } = resolveKeys(options);
  const normalized = email.trim().toLowerCase();
  if (!normalized) throw new Error("Enter your email first.");
  const result = await post("/auth/passwordless/start", { email: normalized });
  if (result.challenge !== "EMAIL_OTP" || !result.session) {
    throw new Error("Email sign-in isn't turned on for this account yet. Contact support for help.");
  }
  const pending: StartResult = {
    email: normalized,
    session: String(result.session),
    challenge: "EMAIL_OTP",
    destination: result.delivery?.destination ?? null,
    appReview: result.appReview === true,
  };
  try { sessionStorage.setItem(pendingKey, JSON.stringify(pending)); } catch { /* best effort */ }
  return pending;
}

/**
 * Verify Cognito EMAIL_OTP and persist tokens under the portal session key.
 * Identity mapping: Cognito sub → identity_accounts.application_user_id → app UUID.
 * Prefer establishCognitoSession on the portal client when available so SIGNED_IN fires;
 * otherwise persist to localStorage for the hard-reload handoff used by login pages.
 */
export async function verifyAwsEmailOtp(
  email: string,
  session: string,
  code: string,
  options: AwsPasswordlessOptions & {
    /** Portal AWS client with establishCognitoSession (preferred). */
    authClient?: { auth: { establishCognitoSession?: Function } };
    /** Set when startAwsEmailOtp returned appReview (the App Store review demo account). */
    appReview?: boolean;
  } = {},
): Promise<VerifyResult> {
  const { sessionKey, pendingKey } = resolveKeys(options);
  const normalized = email.trim().toLowerCase();
  // An email code never has spaces; the review account's demo code is sent as typed, trimmed.
  const otp = options.appReview ? code.trim() : code.trim().replace(/\s+/g, "");
  if (!normalized || !session || !otp) throw new Error("Enter the email verification code.");
  const result = options.appReview
    ? await post("/auth/app-review/verify", { email: normalized, code: otp })
    : await post("/auth/passwordless/verify", { email: normalized, session, code: otp });
  const tokens = result.authentication as VerifyResult | undefined;
  if (!tokens?.idToken || !tokens?.accessToken) throw new Error("We couldn't sign you in. Try again.");

  const establish = options.authClient?.auth?.establishCognitoSession;
  if (typeof establish === "function") {
    const { data, error } = await establish(
      {
        idToken: tokens.idToken,
        accessToken: tokens.accessToken,
        refreshToken: tokens.refreshToken || null,
        expiresIn: tokens.expiresIn || 3600,
      },
      normalized,
    );
    if (error || !data?.user?.id) {
      throw new Error(error?.message || "We couldn't sign you in. Try again.");
    }
    try { sessionStorage.removeItem(pendingKey); } catch { /* best effort */ }
    return tokens;
  }

  const identityResponse = await fetch(`${awsApiBaseUrl()}/identity/me`, {
    headers: { authorization: `Bearer ${tokens.idToken}` },
  });
  const identity: any = await identityResponse.json().catch(() => ({}));
  if (!identityResponse.ok || !identity?.applicationUserId) {
    throw new Error(String(identity?.error || "This sign-in isn't linked to a ChecksOps account. Ask your company's admin to add you."));
  }
  if (String(identity.applicationUserId) === String(identity.cognitoSub || "")) {
    throw new Error("We couldn't sign you in safely. Contact support for help.");
  }

  const now = new Date().toISOString();
  const mappedEmail = String(identity?.profile?.email || identity?.email || normalized);
  const user = {
    id: String(identity.applicationUserId),
    aud: "authenticated",
    role: "authenticated",
    email: mappedEmail,
    email_confirmed_at: now,
    phone: "",
    confirmed_at: now,
    last_sign_in_at: now,
    app_metadata: {
      provider: "cognito",
      providers: ["cognito"],
      roles: Array.isArray(identity?.roles) ? identity.roles : [],
      tenant_roles: Array.isArray(identity?.tenants)
        ? identity.tenants
            .map((row: { role?: unknown }) => row?.role)
            .filter((role: unknown): role is string => typeof role === "string" && Boolean(role.trim()))
        : [],
      // Same as the AWS client's toUser: the server's organization list for workspace access.
      tenant_memberships: identityTenantMemberships(identity?.tenants),
    },
    user_metadata: {
      email: mappedEmail,
      full_name: identity?.profile?.fullName || null,
      application_user_id: String(identity.applicationUserId),
    },
    identities: [],
    created_at: now,
    updated_at: now,
    is_anonymous: false,
  };
  const expiresIn = Number(tokens.expiresIn || 3600);
  const expiresAt = Math.floor(Date.now() / 1000) + expiresIn;
  try {
    localStorage.setItem(sessionKey, JSON.stringify({
      tokens: {
        idToken: tokens.idToken,
        accessToken: tokens.accessToken,
        refreshToken: tokens.refreshToken || null,
        expiresIn,
      },
      user,
      expiresAt,
    }));
    sessionStorage.removeItem(pendingKey);
  } catch {
    throw new Error("We couldn't keep you signed in on this browser. Check that your browser lets this site save data, then try again.");
  }
  return tokens;
}

export function readPendingAwsEmailOtp(options: AwsPasswordlessOptions = {}): StartResult | null {
  const { pendingKey } = resolveKeys(options);
  try {
    const raw = sessionStorage.getItem(pendingKey);
    if (!raw) return null;
    const value = JSON.parse(raw);
    if (!value?.email || !value?.session || value?.challenge !== "EMAIL_OTP") return null;
    return value as StartResult;
  } catch { return null; }
}

export function clearPendingAwsEmailOtp(options: AwsPasswordlessOptions = {}) {
  const { pendingKey } = resolveKeys(options);
  try { sessionStorage.removeItem(pendingKey); } catch { /* best effort */ }
}
