/**
 * The platform owner's reveal of a tenant's EIN and full bank account and routing numbers, for the
 * form sent to CheckAlt (Platform Admin -> Tenant -> Compliance & Docs).
 *
 * Server: `moov-checkalt-bank-reveal` (aws/functions/api/providers/onboarding/checkalt-reveal.mjs).
 * The server is the authority: it answers the platform owner only, needs a fresh authenticator
 * code for THIS tenant in THIS login (action `platform.checkalt_bank_reveal`), spends that code on
 * one reveal, and audits before it answers. The browser never caches the numbers: they live in
 * component state only, are hidden again after CHECKALT_REVEAL_MS, and are cleared on unmount.
 *
 * Pure (no Supabase import) so tests/moov-onboarding-spa.test.ts can run it under node.
 */
import type { FinancialStepUpRequest } from "@/lib/financialStepUp";

/** Must equal PLATFORM_CHECKALT_REVEAL_TOTP_ACTION in aws/functions/api/auth-financial-totp.mjs. */
export const PLATFORM_CHECKALT_REVEAL_ACTION = "platform.checkalt_bank_reveal";

/** The server function this calls. */
export const CHECKALT_REVEAL_FUNCTION = "moov-checkalt-bank-reveal";

/** How long the revealed numbers stay on screen before they are hidden again. */
export const CHECKALT_REVEAL_MS = 120_000;

export interface CheckAltBank {
  payment_method_id: string;
  bank_name: string | null;
  holder_name: string | null;
  account_type: string | null;
  last_four: string | null;
  routing_last_four: string | null;
  verification_status: string | null;
  is_default: boolean;
  account_number: string | null;
  routing_number: string | null;
}

export interface CheckAltReveal {
  legal_name: string | null;
  ein: string | null;
  ein_masked: string | null;
  banks: CheckAltBank[];
}

export type FunctionReply = {
  success?: unknown;
  ok?: unknown;
  error?: unknown;
  message?: unknown;
  [key: string]: unknown;
} | null;

/** The reply body, whether the call succeeded or not (Supabase or AWS error shapes). */
export async function readFunctionReply(data: unknown, error: unknown): Promise<FunctionReply> {
  if (!error) return (data as FunctionReply) ?? null;
  const context = (error as { context?: { body?: unknown; json?: () => Promise<FunctionReply> } } | null)?.context;
  if (context?.body && typeof context.body === "object") return context.body as FunctionReply;
  if (typeof context?.json === "function") {
    try {
      return await context.json();
    } catch {
      /* fall through */
    }
  }
  return (data as FunctionReply) ?? null;
}

const str = (v: unknown): string | null => (typeof v === "string" && v.trim() !== "" ? v : null);

/** Fills defaults so the panel never crashes on a partial reply. */
export function normalizeCheckAltReveal(raw: unknown): CheckAltReveal {
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const banks = Array.isArray(r.banks) ? r.banks : [];
  return {
    legal_name: str(r.legal_name),
    ein: str(r.ein),
    ein_masked: str(r.ein_masked),
    banks: banks
      .filter((b): b is Record<string, unknown> => !!b && typeof b === "object")
      .map((b) => ({
        payment_method_id: String(b.payment_method_id ?? ""),
        bank_name: str(b.bank_name),
        holder_name: str(b.holder_name),
        account_type: str(b.account_type),
        last_four: str(b.last_four),
        routing_last_four: str(b.routing_last_four),
        verification_status: str(b.verification_status),
        is_default: b.is_default === true,
        account_number: str(b.account_number),
        routing_number: str(b.routing_number),
      })),
  };
}

const replyFailed = (reply: FunctionReply, error: unknown) =>
  Boolean(error) || !reply || reply.success !== true;

const replyMessage = (reply: FunctionReply): string => {
  if (typeof reply?.message === "string" && reply.message) return reply.message;
  if (reply?.error === "platform_owner_required") return "Only the platform owner can view these details.";
  if (typeof reply?.error === "string" && reply.error) return reply.error;
  return "Couldn't load the Check Alt details.";
};

/**
 * Asks for the details. When the server wants a code (`totp_required`), the step-up dialog asks for
 * one, bound to this tenant, and the request is sent once more. Every reveal needs its own code:
 * the server spends the code, so the dialog is always forced.
 */
export async function revealCheckAltDetails(input: {
  tenantId: string;
  send: (body: { tenant_id: string }) => Promise<{ data: unknown; error: unknown }>;
  requireStepUp: (request: FinancialStepUpRequest, options?: { force?: boolean }) => Promise<boolean>;
}): Promise<CheckAltReveal> {
  const attempt = async () => {
    const { data, error } = await input.send({ tenant_id: input.tenantId });
    const reply = await readFunctionReply(data, error);
    return { reply, failed: replyFailed(reply, error) };
  };
  let { reply, failed } = await attempt();
  if (failed && reply?.error === "totp_required") {
    const ok = await input.requireStepUp(
      {
        actionKey: PLATFORM_CHECKALT_REVEAL_ACTION,
        checkId: null,
        tenantId: input.tenantId,
        title: "Confirm with two-factor",
        description: "Enter the 6-digit code from your authenticator app to view this organization's EIN and bank numbers for the Check Alt form.",
      },
      { force: true },
    );
    if (!ok) throw new Error("Two-factor confirmation is required to view these details.");
    ({ reply, failed } = await attempt());
  }
  if (failed) throw new Error(replyMessage(reply));
  return normalizeCheckAltReveal(reply);
}
