/**
 * Removing one of the tenant's own Moov settlement banks that is not verified yet (owner 2026-12-09: a tenant who entered the
 * wrong bank details removes it and enters it again). Server: moov-bank-account-remove in
 * aws/functions/api/providers/onboarding/handlers.mjs, which refuses a verified bank (bank_verified).
 *
 * Pure (no Supabase import) so aws/tests can run it under node.
 */
import { bankVerificationState, type OnboardingBank } from "./moovOnboarding.ts";

export const MOOV_BANK_REMOVE_FUNCTION = "moov-bank-account-remove";

/** The request body: the tenant and the bank's payment method id (banks[].id), nothing else. */
export function buildRemoveBankBody(tenantId: string, paymentMethodId: string) {
  return { tenant_id: tenantId, payment_method_id: paymentMethodId };
}

/** Remove is offered only for a bank that is not verified, and never on a read-only view. */
export function canRemoveBank(bank: Pick<OnboardingBank, "status" | "verification">, readOnly: boolean): boolean {
  return !readOnly && bankVerificationState(bank) !== "verified";
}
