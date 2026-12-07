/**
 * The platform owner's fee plan agreement for a tenant (Platform Admin -> Tenant -> Integrations).
 *
 * Server: `moov-fee-plan-agreement` (aws/functions/api/providers/onboarding/fee-plan-agreement.mjs).
 * The server is the authority: it answers the platform owner only, lists the plans the payment
 * provider offers this tenant's account, and creates one agreement per tenant. Creating needs
 * `terms_acknowledged: true`: the platform owner's statement that the organization accepted the
 * fee plan terms, kept in the server's audit row. Replacing an agreement is not supported.
 *
 * Pure (no Supabase import) so tests/fee-plan-agreement-spa.test.ts can run it under node.
 */

/** The server function this calls. Must equal FEE_PLAN_AGREEMENT_FUNCTION on the server. */
export const FEE_PLAN_AGREEMENT_FUNCTION = "moov-fee-plan-agreement";

export interface FeePlan {
  plan_id: string;
  name: string | null;
  description: string | null;
  monthly_platform_fee: string | null;
  minimum_commitment: string | null;
}

export interface FeePlanAgreement extends FeePlan {
  agreement_id: string | null;
  status: string | null;
  accepted_on: string | null;
}

export interface FeePlanStatus {
  /** False until the organization has a payment account; nothing can be agreed before that. */
  account_ready: boolean;
  stored: { fee_plan_code: string | null; fee_plan_status: string | null } | null;
  plans: FeePlan[];
  agreements: FeePlanAgreement[];
}

type Reply = {
  success?: unknown;
  error?: unknown;
  message?: unknown;
  [key: string]: unknown;
} | null;

export type FeePlanSend = (body: Record<string, unknown>) => Promise<{ data: unknown; error: unknown }>;

/** A refused call, with the server's error code so the card can tell "not available yet" apart. */
export class FeePlanAgreementError extends Error {
  code: string | null;
  constructor(message: string, code: string | null) {
    super(message);
    this.name = "FeePlanAgreementError";
    this.code = code;
  }
}

const str = (v: unknown): string | null => (typeof v === "string" && v.trim() !== "" ? v.trim() : null);
const obj = (v: unknown): Record<string, unknown> => (v && typeof v === "object" ? (v as Record<string, unknown>) : {});
const rows = (v: unknown): Record<string, unknown>[] =>
  (Array.isArray(v) ? v : []).filter((r): r is Record<string, unknown> => !!r && typeof r === "object");

/** "USD 25.00" from the provider's { currency, valueDecimal }; null for any other shape. */
export function feeAmountText(value: unknown): string | null {
  const v = obj(value);
  const amount = str(v.valueDecimal);
  if (!amount) return null;
  const currency = str(v.currency);
  return currency ? `${currency.toUpperCase()} ${amount}` : amount;
}

const plan = (r: Record<string, unknown>): FeePlan => ({
  plan_id: str(r.plan_id) ?? "",
  name: str(r.name),
  description: str(r.description),
  monthly_platform_fee: feeAmountText(r.monthlyPlatformFee),
  minimum_commitment: feeAmountText(r.minimumCommitment),
});

export const normalizeFeePlanAgreement = (raw: unknown): FeePlanAgreement => {
  const r = obj(raw);
  return { ...plan(r), agreement_id: str(r.agreement_id), status: str(r.status), accepted_on: str(r.accepted_on) };
};

/** Fills defaults so the card never crashes on a partial reply. Plans without an id are dropped. */
export function normalizeFeePlanStatus(raw: unknown): FeePlanStatus {
  const r = obj(raw);
  const stored = r.stored && typeof r.stored === "object" ? obj(r.stored) : null;
  return {
    account_ready: r.account_ready === true,
    stored: stored
      ? { fee_plan_code: str(stored.fee_plan_code), fee_plan_status: str(stored.fee_plan_status) }
      : null,
    plans: rows(r.plans).map(plan).filter((p) => p.plan_id !== ""),
    agreements: rows(r.agreements).map(normalizeFeePlanAgreement),
  };
}

/** One agreement per organization: once there is one, no other plan can be chosen. */
export const canCreateFeePlanAgreement = (status: FeePlanStatus | null | undefined): boolean =>
  !!status && status.account_ready && status.agreements.length === 0 && status.plans.length > 0;

/** The request for a new agreement, or null until a plan is chosen and the terms box is ticked. */
export function buildCreateFeePlanAgreementBody(input: {
  tenantId: string;
  planId: string | null | undefined;
  termsAcknowledged: boolean;
}): { tenant_id: string; action: "create"; plan_id: string; terms_acknowledged: true } | null {
  const planId = (input.planId ?? "").trim();
  if (!input.tenantId || !planId || input.termsAcknowledged !== true) return null;
  return { tenant_id: input.tenantId, action: "create", plan_id: planId, terms_acknowledged: true };
}

/** Production payment setup switched off reads as "not available yet", not as an error. */
export const isFeePlanUnavailableCode = (code: string | null | undefined): boolean =>
  code === "production_execution_blocked" || code === "provider_disabled";

const MESSAGES: Record<string, string> = {
  platform_owner_required: "Only the platform owner can manage fee plan agreements.",
  cross_tenant_denied: "Only the platform owner can manage fee plan agreements.",
  terms_acknowledgement_required: "Confirm that this organization has accepted the fee plan terms.",
  payment_account_required: "This organization has no payment account yet.",
  fee_plan_not_available: "That fee plan is not available for this organization.",
  fee_plan_agreement_exists: "This organization already has a fee plan agreement. Replacing an agreement is not supported.",
  invalid_uuid: "Choose a fee plan.",
  production_execution_blocked: "Fee plan agreements are not available yet.",
  provider_disabled: "Fee plan agreements are not available yet.",
};

/** Reviewed sentences by error code; the payment provider is never named and raw text never shown. */
export function feePlanErrorMessage(code: string | null, fallback: string): string {
  return (code && MESSAGES[code]) || fallback;
}

/** The reply body, whether the call succeeded or not (Supabase or AWS error shapes). */
async function readReply(data: unknown, error: unknown): Promise<Reply> {
  if (!error) return (data as Reply) ?? null;
  const context = (error as { context?: { body?: unknown; json?: () => Promise<Reply> } } | null)?.context;
  if (context?.body && typeof context.body === "object") return context.body as Reply;
  if (typeof context?.json === "function") {
    try {
      return await context.json();
    } catch {
      /* fall through */
    }
  }
  return (data as Reply) ?? null;
}

async function call(send: FeePlanSend, body: Record<string, unknown>, fallback: string): Promise<Record<string, unknown>> {
  const { data, error } = await send(body);
  const reply = await readReply(data, error);
  if (error || !reply || reply.success !== true) {
    const code = str(reply?.error);
    throw new FeePlanAgreementError(feePlanErrorMessage(code, fallback), code);
  }
  return reply;
}

/** Read-only: the plans offered to this organization's account and the agreements it has. */
export async function loadFeePlanStatus(input: { tenantId: string; send: FeePlanSend }): Promise<FeePlanStatus> {
  const reply = await call(input.send, { tenant_id: input.tenantId, action: "status" }, "Couldn't load the fee plan.");
  return normalizeFeePlanStatus(reply);
}

/** Creates the agreement. Nothing is sent until a plan is chosen and the terms box is ticked. */
export async function createFeePlanAgreement(input: {
  tenantId: string;
  planId: string | null | undefined;
  termsAcknowledged: boolean;
  send: FeePlanSend;
}): Promise<{ created: boolean; already_exists: boolean; agreement: FeePlanAgreement }> {
  const body = buildCreateFeePlanAgreementBody(input);
  if (!body) {
    const code = input.planId ? "terms_acknowledgement_required" : "invalid_uuid";
    throw new FeePlanAgreementError(feePlanErrorMessage(code, "Choose a fee plan."), code);
  }
  const reply = await call(input.send, body, "Couldn't create the fee plan agreement.");
  return {
    created: reply.created === true,
    already_exists: reply.already_exists === true,
    agreement: normalizeFeePlanAgreement(reply.agreement),
  };
}
