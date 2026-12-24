/**
 * Invoices at Modern Treasury, in Moov's format. Pure: no network, no database.
 *
 * What differs from Moov:
 * - A due date is required there and optional in ChecksOps. An invoice without one is refused, never given a made-up date.
 * - There is no footer or invoice date. The footer note goes under the description; the date is kept as a tag.
 * - Paying online pulls the money from the customer's bank, so the company's account needs ACH debits turned on.
 */
import { ModernTreasuryError } from './client.mjs';

/** Refused here, before anything is sent: a 422, as Moov answers details it cannot take. */
const invalid = (code) => { throw new ModernTreasuryError(code, { status: 422, code }); };

/** Exact cents from Moov's decimal text. Never through a rounded number. */
export function centsOf(money) {
  const match = /^(\d{1,10})(?:\.(\d{1,2}))?$/.exec(String(money?.valueDecimal ?? ''));
  if (!match || (money.currency && money.currency !== 'USD')) invalid('invalid_amount');
  return Number(match[1]) * 100 + Number((match[2] ?? '').padEnd(2, '0'));
}
const decimal = (cents) => ({ currency: 'USD', valueDecimal: (cents / 100).toFixed(2) });

/** Moov's invoice request (invoice-provider.mjs) as a draft here. */
export function buildInvoice({ body, tenantId, companyName, walletId, customer }) {
  const items = body?.lineItems?.items;
  if (!Array.isArray(items) || items.length < 1 || items.length > 50) invalid('line_items_required');
  if (!body.dueDate) invalid('Add a due date. This invoice needs one.');
  if (!customer.email) invalid('customer_email_required');
  const note = [body.description, body.footer].filter(Boolean).join('\n\n');
  return {
    counterparty_id: customer.id,
    originating_account_id: walletId,
    due_date: String(body.dueDate).slice(0, 10),
    currency: 'USD',
    invoicer_name: companyName,
    recipient_name: customer.name,
    recipient_email: customer.email,
    ...(note ? { description: note } : {}),
    invoice_line_items: items.map((item) => {
      if (!item?.name || !Number.isSafeInteger(item.quantity) || item.quantity < 1) invalid('invalid_line_item');
      const unit = centsOf(item.basePrice);
      if (unit < 1) invalid('invalid_line_item');
      return { name: item.name, unit_amount: unit, quantity: item.quantity, direction: 'debit' };
    }),
    // `ui` puts a pay-by-bank form on the invoice page. Modern Treasury emails the customer, as Moov does.
    // No payment_type: it belongs to automatic charges, and the Sandbox refuses it here (run 51492494475).
    payment_method: 'ui',
    notifications_enabled: true,
    metadata: { checksops_tenant_id: tenantId, ...(body.invoiceDate ? { checksops_invoice_date: String(body.invoiceDate).slice(0, 10) } : {}) },
  };
}

/** A part-paid invoice still asks for money, so it reads as unpaid with the paid amount beside it. */
const STATUS = Object.freeze({
  draft: 'draft', unpaid: 'unpaid', partially_paid: 'unpaid', payment_pending: 'payment-pending', paid: 'paid', voided: 'canceled',
});

export function moovInvoice(invoice, lineItems = null) {
  if (!STATUS[invoice.status] || !Number.isSafeInteger(invoice.total_amount) || !Number.isSafeInteger(invoice.amount_paid)) invalid('invoice_not_understood');
  return {
    invoiceID: invoice.id,
    invoiceNumber: invoice.number ?? null,
    status: STATUS[invoice.status],
    customerAccountID: invoice.counterparty_id,
    customerDisplayName: invoice.recipient_name ?? null,
    customerEmail: invoice.recipient_email ?? null,
    description: invoice.description || null,
    totalAmount: decimal(invoice.total_amount),
    paidAmount: decimal(invoice.amount_paid),
    invoiceDate: invoice.metadata?.checksops_invoice_date ?? null,
    dueDate: invoice.due_date,
    createdOn: invoice.created_at,
    sentOn: invoice.issued_at ?? null,
    paidOn: invoice.paid_at ?? null,
    // A draft cannot be paid, so it gets no link to share.
    paymentLinkURL: invoice.status === 'draft' ? null : (invoice.hosted_url || null),
    ...(lineItems ? { lineItems: { items: lineItems.map((i) => ({ name: i.name, quantity: i.quantity, basePrice: decimal(i.unit_amount) })) } } : {}),
  };
}
