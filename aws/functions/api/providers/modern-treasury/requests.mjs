/** Request bodies and answer readers for Modern Treasury. Pure: no network, no database. */
import { MAX_PROVIDER_AMOUNT_CENTS } from '../amounts.mjs';
import { ModernTreasuryError, isId } from './client.mjs';

const invalid = (code, message) => { throw new ModernTreasuryError(message, { code }); };
const requireId = (value, name) => (isId(value) ? value : invalid(`invalid_${name}`, `${name} must be an id.`));

function requireCents(cents) {
  if (!Number.isSafeInteger(cents) || cents <= 0 || cents > MAX_PROVIDER_AMOUNT_CENTS) {
    invalid('invalid_amount', 'The amount must be whole cents above zero, up to the provider ceiling.');
  }
  return cents;
}

const COMPANY_ID_RE = /^[A-Za-z0-9]{10}$/;

/**
 * One account per customer.
 *
 * `debitable` can only be chosen when the account is created. CheckAlt may need to pull a bounced
 * check back, so an account that allows pulls must name who may pull: the provider reads a missing
 * list as "anyone". With no company ids, pulls stay off and the list is left out: the Sandbox refuses it on an account
 * that cannot be pulled from (422, run 51418946474).
 */
export function buildCustomerAccount({
  tenantId, legalEntityId, connectionId = null, name, returnDebitCompanyIds = [],
}) {
  requireId(tenantId, 'tenant_id');
  requireId(legalEntityId, 'legal_entity_id');
  if (connectionId !== null) requireId(connectionId, 'connection_id');
  if (typeof name !== 'string' || !name.trim()) invalid('invalid_name', 'The account needs a name.');
  if (!Array.isArray(returnDebitCompanyIds) || returnDebitCompanyIds.some((id) => !COMPANY_ID_RE.test(String(id)))) {
    invalid('invalid_company_id', 'An ACH Company ID is 10 letters or digits.');
  }
  return {
    currency: 'USD',
    name: name.trim(),
    legal_entity_id: legalEntityId,
    ...(connectionId ? { connection_id: connectionId } : {}),
    external_id: `checksops-tenant-${tenantId}`,
    debitable: returnDebitCompanyIds.length > 0,
    ...(returnDebitCompanyIds.length ? { allowed_ach_debit_company_ids: returnDebitCompanyIds.map(String) } : {}),
    metadata: { checksops_tenant_id: tenantId },
  };
}

export const PAYOUT_SPEEDS = Object.freeze({ next_day: 'normal', same_day: 'high' });

/** Customer account -> a person's or a business's bank, by ACH credit. */
export function buildPayout({
  transferId, tenantId, fromAccountId, toExternalAccountId, amountCents, recipientType, speed = 'next_day',
}) {
  if (!Object.hasOwn(PAYOUT_SPEEDS, speed)) invalid('invalid_speed', 'The speed must be next_day or same_day.');
  if (recipientType !== 'individual' && recipientType !== 'business') {
    invalid('invalid_recipient_type', 'The recipient must be an individual or a business.');
  }
  return {
    type: 'ach',
    subtype: recipientType === 'individual' ? 'PPD' : 'CCD',
    priority: PAYOUT_SPEEDS[speed],
    direction: 'credit',
    amount: requireCents(amountCents),
    currency: 'USD',
    originating_account_id: requireId(fromAccountId, 'from_account_id'),
    receiving_account_id: requireId(toExternalAccountId, 'to_external_account_id'),
    external_id: requireId(transferId, 'transfer_id'),
    metadata: { checksops_transfer_id: transferId, checksops_tenant_id: requireId(tenantId, 'tenant_id') },
  };
}

/** The customer's own linked bank -> the customer's own account (adding funds). Never bank -> someone else. */
export function buildBankPull({ transferId, tenantId, toAccountId, fromExternalAccountId, amountCents, holderType }) {
  return {
    ...buildPayout({
      transferId, tenantId, fromAccountId: toAccountId, toExternalAccountId: fromExternalAccountId, amountCents, recipientType: holderType,
    }),
    direction: 'debit',
  };
}

/** Customer account -> a partner's or vendor's account at the same provider. */
export function buildBookTransfer({ transferId, tenantId, fromAccountId, toAccountId, amountCents }) {
  if (fromAccountId === toAccountId) invalid('same_account', 'The two accounts must be different.');
  return {
    type: 'book',
    direction: 'credit',
    amount: requireCents(amountCents),
    currency: 'USD',
    originating_account_id: requireId(fromAccountId, 'from_account_id'),
    receiving_account_id: requireId(toAccountId, 'to_account_id'),
    external_id: requireId(transferId, 'transfer_id'),
    metadata: { checksops_transfer_id: transferId, checksops_tenant_id: requireId(tenantId, 'tenant_id') },
  };
}

/**
 * Provider status -> payment_transfers status. A payout is finished only at `completed`, and ACH can
 * still come back after that. A status this code has never seen stays `processing`: never paid, and
 * never failed, because a "failed" payment may be sent again.
 */
const PAYMENT_STATUS = new Map(Object.entries({
  needs_approval: 'pending',
  approved: 'submitted',
  held: 'pending',
  pending: 'pending',
  processing: 'processing',
  sent: 'processing',
  completed: 'completed',
  returned: 'returned',
  reversed: 'returned',
  failed: 'failed',
  denied: 'failed',
  cancelled: 'canceled',
  stopped: 'canceled',
}));
export const normalizePaymentStatus = (status) => PAYMENT_STATUS.get(String(status ?? '').toLowerCase()) ?? 'processing';

/** The routing and account number for CheckAlt's form. Refuses rather than guess between two. */
export function depositDetails(account) {
  if (account?.status !== 'active') invalid('account_not_active', 'The account is not active yet.');
  const routing = new Set((account.routing_details ?? [])
    .filter((d) => d?.routing_number_type === 'aba' && !d.discarded_at && (d.payment_type === null || d.payment_type === 'ach'))
    .map((d) => d.routing_number));
  const numbers = new Set((account.account_details ?? [])
    .filter((d) => d?.account_number_type === 'other' && !d.discarded_at && d.account_number)
    .map((d) => d.account_number));
  if (routing.size !== 1 || numbers.size !== 1) {
    invalid('deposit_details_unclear', 'The account does not have exactly one routing number and one account number.');
  }
  return { routingNumber: [...routing][0], accountNumber: [...numbers][0], nameOnAccount: account.title ?? account.party_name };
}

/** Spendable cents, or null when the provider did not report them. Null is never treated as zero. */
export const availableCents = (balanceReport) => balanceCents(balanceReport, 'current_available');

export function balanceCents(balanceReport, type) {
  const found = (balanceReport?.balances ?? []).filter((b) => b?.balance_type === type && b.currency === 'USD');
  return found.length === 1 && Number.isSafeInteger(found[0].amount) ? found[0].amount : null;
}
