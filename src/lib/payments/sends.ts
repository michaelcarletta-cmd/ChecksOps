import { supabase } from "@/integrations/supabase/client";
import { sendErrorMessage } from "./vendorPayees.ts";
import { friendlyServerError } from "../friendlyError.ts";
import type { SendSpeed } from "./sendSpeeds.ts";

/**
 * Sends from the Funds tab: the organization's balance pays stakeholders and the
 * partners a check is shared with. When the balance is short, the server sends the
 * available part from the balance and the shortfall straight from the linked bank.
 */

export type SendRecipient =
  | { kind: "stakeholder"; stakeholder_account_id: string; amount_cents: number }
  | { kind: "partner"; partner_tenant_id: string; amount_cents: number }
  // A vendor payee (vendor_payees_list): paid to the vendor's ChecksOps wallet only, never a bank.
  | { kind: "vendor"; vendor_tenant_id: string; amount_cents: number };

export interface SendRecipientResult {
  index: number;
  kind: "stakeholder" | "partner" | "vendor";
  id: string;
  name: string | null;
  destination: "bank" | "wallet" | null;
  amount_cents: number;
  sent_cents: number;
  unknown_cents: number;
  unsent_cents: number;
}

export interface SendSummary {
  recipients: SendRecipientResult[];
  amount_cents: number;
  sent_cents: number;
  unknown_cents: number;
  unsent_cents: number;
}

/**
 * What a finished send says (owner, 2026-12-01: "we are choosing same day or next day, change the
 * wording to Payment Successful"). The server's success `message` still speaks of bank transfers
 * arriving in 1–3 business days; the screens show this instead and never that note.
 */
export const PAYMENT_SUCCESS_TITLE = "Payment Successful";

/** A send the server did not fully complete; `code` is the server's error code. */
export class SendPaymentError extends Error {
  constructor(message: string, readonly code: string | null, readonly send: SendSummary | null = null) {
    super(message);
    this.name = "SendPaymentError";
  }
}

type SendReply = { error?: unknown; message?: unknown; setup_reason?: unknown; send?: SendSummary };

/**
 * `idempotencyKey` identifies one click: retrying with the same key never sends
 * twice and reports what that click actually did.
 */
export async function sendPayment(input: {
  tenantId: string;
  checkId: string;
  claimId?: string | null;
  // Same Day and Next Day only when the balance covers the send; Standard otherwise (sendSpeeds.ts).
  speed: SendSpeed;
  recipients: SendRecipient[];
  idempotencyKey: string;
}): Promise<{ send: SendSummary; duplicate: boolean; message?: string }> {
  return invokeSend({
    tenant_id: input.tenantId,
    check_id: input.checkId,
    claim_id: input.claimId ?? null,
    speed: input.speed,
    recipients: input.recipients,
    idempotency_key: input.idempotencyKey,
  });
}

/**
 * Payroll: the same send route and two-factor (once per login), not tied to a check, to exactly
 * one stakeholder or one vendor payee (wallet only). The server records the payroll_runs row with
 * the payment.
 */
export async function sendPayrollPayment(input: {
  tenantId: string;
  stakeholderAccountId?: string | null;
  vendorTenantId?: string | null;
  amountCents: number;
  // A payroll is Next Day or Same Day (the server reads an older screen's "standard" as Next Day).
  speed: "next_day" | "same_day";
  memo?: string | null;
  idempotencyKey: string;
}): Promise<{ send: SendSummary; duplicate: boolean; message?: string }> {
  return invokeSend({
    tenant_id: input.tenantId,
    purpose: "payroll",
    speed: input.speed,
    recipients: [payrollRecipient(input)],
    description: input.memo ? `Payroll: ${input.memo}` : "Payroll",
    idempotency_key: input.idempotencyKey,
  });
}

/** Payroll pays exactly one recipient: a vendor payee when one is chosen, else the stakeholder. */
function payrollRecipient(input: { stakeholderAccountId?: string | null; vendorTenantId?: string | null; amountCents: number }): SendRecipient {
  if (input.vendorTenantId) return { kind: "vendor", vendor_tenant_id: input.vendorTenantId, amount_cents: input.amountCents };
  if (input.stakeholderAccountId) return { kind: "stakeholder", stakeholder_account_id: input.stakeholderAccountId, amount_cents: input.amountCents };
  throw new SendPaymentError("Choose a payee.", "invalid_send_request");
}

async function invokeSend(body: Record<string, unknown>): Promise<{ send: SendSummary; duplicate: boolean; message?: string }> {
  const { data, error } = await supabase.functions.invoke("moov-disburse", { body });
  const failure = (reply: SendReply | null | undefined, fallback: string) => {
    const code = typeof reply?.error === "string" ? reply.error : null;
    // The server's own message, shown plainly; a vendor refusal without one gets a plain message.
    const message = sendErrorMessage(code, typeof reply?.message === "string" ? reply.message : null, fallback);
    // In plain words, with the reason a partner or payee is not ready yet (src/lib/friendlyError.ts).
    // `code` is unchanged: callers branch on it, never on the text.
    return new SendPaymentError(friendlyServerError({ code, reason: reply?.setup_reason, message }, fallback), code, reply?.send ?? null);
  };
  if (error) {
    // Supabase puts a Response on `context`; AWS puts the parsed reply on `context.body` (and `data`).
    const context = (error as { context?: { body?: unknown; json?: () => Promise<SendReply> } }).context;
    let reply: SendReply | null = null;
    if (typeof context?.json === "function") {
      try {
        reply = await context.json();
      } catch {
        /* keep the original message */
      }
    } else if (context?.body && typeof context.body === "object") {
      reply = context.body as SendReply;
    }
    reply = reply ?? (data as SendReply | null) ?? null;
    throw failure(reply, error.message ?? "The payment could not be sent");
  }
  if ((data as SendReply | null)?.error) throw failure(data as SendReply, "The payment could not be sent");
  return data as { send: SendSummary; duplicate: boolean; message?: string };
}
