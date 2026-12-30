/**
 * Vendor Ops: a finance-only view of a ChecksOps organization, served by path at
 * checksops.com/vendor-ops (no separate host, no separate DNS).
 *
 * It is not a separate identity system. A vendor is a member of a ChecksOps
 * organization (a tenant_users row), signed in with the normal ChecksOps
 * session, so the same Cognito/AWS adapter (or Supabase client off AWS), the
 * same API authorization and the same tenant-scoped wallet and ledger
 * components apply. Nothing here adds a role, a table or a policy.
 *
 * Access is limited to the organizations in VENDOR_OPS_ENABLED_TENANT_IDS (owner,
 * 2026-11-02: regular tenants use their ChecksOps login; Freedom Adjustment keeps
 * the portal while the owner tests it). This is a UX gate only: the same member
 * already reaches the same wallet and ledger through /{slug}, and the API and RLS
 * enforce tenant membership either way.
 */
import {
  classifyLoginMemberships,
  type LoginMembershipResult,
  type LoginMembershipRow,
} from "./loginMembership.ts";

/** Freedom Adjustment (same id as FREEDOM_TENANT_ID in aws/functions/api/authorization.mjs). */
export const FREEDOM_ADJUSTMENT_TENANT_ID = "2eff5f1a-929d-4ce3-9a8b-cd96b98df42a";

/** Organizations whose members may open the Vendor Portal. */
export const VENDOR_OPS_ENABLED_TENANT_IDS: readonly string[] = [FREEDOM_ADJUSTMENT_TENANT_ID];

export const VENDOR_OPS_BASE_PATH = "/vendor-ops";
export const VENDOR_OPS_LOGIN_PATH = `${VENDOR_OPS_BASE_PATH}/login`;
export const VENDOR_OPS_HOME_PATH = `${VENDOR_OPS_BASE_PATH}/wallet`;
export const VENDOR_OPS_TITLE = "ChecksOps Vendor Portal";

export const VENDOR_OPS_NAV = [
  { to: `${VENDOR_OPS_BASE_PATH}/wallet`, label: "ChecksOps Wallet" },
  { to: `${VENDOR_OPS_BASE_PATH}/payments`, label: "Payments & Financials" },
  { to: `${VENDOR_OPS_BASE_PATH}/settings`, label: "Settings" },
] as const;

/**
 * Settings sections, opened with ?tab=. The names match the main Settings page on purpose: the shared
 * panels send people to "Settings → Compliance & Docs" and "Settings → Bank Account/Payees".
 */
export const VENDOR_OPS_SETTINGS_TABS = [
  { value: "compliance", label: "Compliance & Docs" },
  { value: "banking", label: "Bank Account/Payees" },
  { value: "get-paid", label: "Get Paid" },
  { value: "users", label: "Users" },
  { value: "security", label: "Security" },
] as const;

export type VendorOpsSettingsTab = (typeof VENDOR_OPS_SETTINGS_TABS)[number]["value"];

export function vendorSettingsTab(value: string | null | undefined): VendorOpsSettingsTab {
  return VENDOR_OPS_SETTINGS_TABS.find((t) => t.value === value)?.value ?? "compliance";
}

export const VENDOR_OPS_SETUP_PATH = `${VENDOR_OPS_BASE_PATH}/settings?tab=compliance`;
/** Shortcuts to the existing tabs: a payment not tied to a check is a payroll payment, a request is an invoice. */
export const VENDOR_OPS_SEND_PATH = `${VENDOR_OPS_BASE_PATH}/payments?tab=payroll`;
export const VENDOR_OPS_REQUEST_PATH = `${VENDOR_OPS_BASE_PATH}/payments?tab=invoices`;

/**
 * The notice above the wallet while the payment account can't move money yet; null once it is active.
 * Takes AccountOnboardingStatus (src/lib/payments/types.ts). UX only: the API decides every payment.
 */
export function vendorSetupNotice(status: string | null | undefined): { title: string; description: string; action: string } | null {
  switch (status) {
    case "active":
      return null;
    case "verification_pending":
      return {
        title: "We're checking your details",
        description: "You can send and receive money once your account is approved. There is nothing to do right now.",
        action: "View status",
      };
    case "additional_information_required":
      return {
        title: "We need a little more information",
        description: "Add what's missing to finish opening your account.",
        action: "Finish setup",
      };
    case "restricted":
    case "suspended":
      return {
        title: "Your account is on hold",
        description: "Some payments may not go through. Check your account status, or contact ChecksOps for help.",
        action: "View status",
      };
    default:
      return {
        title: "Finish setting up your account",
        description: "Add your business details, accept the terms and connect a bank. Then you can send and receive money.",
        action: "Set up account",
      };
  }
}

/** The membership select the ChecksOps login uses (no `!inner`; see loginMembership.ts). */
export const VENDOR_OPS_MEMBERSHIP_SELECT = "tenant_id, tenants(slug, subscription_status)";

export function isVendorOpsPath(pathname: string | null | undefined): boolean {
  const p = String(pathname || "");
  return p === VENDOR_OPS_BASE_PATH || p.startsWith(`${VENDOR_OPS_BASE_PATH}/`);
}

export type VendorWorkspaceResult = LoginMembershipResult | { kind: "not_enabled" };

export const VENDOR_OPS_NOT_ENABLED_MESSAGE = {
  title: "Vendor Portal not available",
  description: "The Vendor Portal isn't turned on for your company. Sign in to ChecksOps at /login instead.",
} as const;

/**
 * Which organization the Vendor Portal opens: the member's active organization among
 * the enabled ones. A member of only other organizations gets "not_enabled"; a member
 * of no organization gets "none", as on the ChecksOps login.
 */
export function resolveVendorWorkspace(
  rows: LoginMembershipRow[] | null | undefined,
  enabledTenantIds: readonly string[] = VENDOR_OPS_ENABLED_TENANT_IDS,
): VendorWorkspaceResult {
  const list = (rows ?? []).filter((m) => m && (m.tenant_id || m.tenants));
  if (list.length === 0) return { kind: "none" };
  const enabled = list.filter((m) => !!m.tenant_id && enabledTenantIds.includes(String(m.tenant_id)));
  if (enabled.length === 0) return { kind: "not_enabled" };
  return classifyLoginMemberships(enabled);
}
