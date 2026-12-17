/**
 * Provider-backed Invoice lifecycle recovered from INV3/INV6.
 * Create/reuse Moov customer → create Moov invoice → persist moov_invoices
 * with durable moov_invoice_id, payment_link_url, public_token, provider metadata.
 * Send = PATCH { status: 'unpaid' } (the proven customer-email transition). The provider accepts that
 * only while its invoice is a draft ("An invoice status can only be set to unpaid if it is in draft
 * status"), so resend PATCHes only an invoice the provider still holds as a draft; an invoice it has
 * already sent is emailed to the customer again by ChecksOps (SES, the tenant's sender and branding),
 * with the same link the Invoices page copies (owner 2026-12-03: "i also need to be able to resend
 * invoices").
 * Sync = GET provider invoice and write status/paid_amount/paid_at from provider truth.
 * Does not grant RLS, disable RLS, or fall back to the 5480 local persist path.
 * Does not enable AWS_MOOV_ENABLED or AWS_PROVIDER_EXECUTION_ENABLED.
 */
import { createHash } from 'node:crypto';
import { fail, jsonResult } from './providers/parity/caller.mjs';
import { loadMoovAccount, logPaymentEvent, sanitize } from './providers/parity/db.mjs';
import { failClosedMissingAccount, requireMoovProviderEnvironment } from './providers/parity/moov-provider-env.mjs';
import { MoovError, moovFetch } from './providers/parity/moov-client.mjs';
import { generatePublicToken } from './invoice-actions.mjs';
import { sendViaSesOrSink } from './email.mjs';
import { brandingQuery, emailAssetOrigin, resolveEmailBranding } from './email-branding.mjs';
import { renderChecksOpsEmail } from './email-layout.mjs';
import { setMoneyWriteFlag } from './money-write-flag.mjs';

export const INVOICE_API_VERSION = 'v2026.07.00';

export const INVOICE_PROVIDER_ACTIONS = new Set([
  'preflight',
  'list',
  'recover',
  'create',
  'create_and_send',
  'send',
  'resend',
  'sync',
  'cancel',
  'delete',
]);

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const REQUEST_ID_RE = /^[A-Za-z0-9._:-]{8,128}$/;

/** A request without a client request id is deduplicated within this window. */
export const INVOICE_CREATE_WINDOW_MS = 60 * 1000;

const sha256Hex = (value) => createHash('sha256').update(String(value)).digest('hex');

/**
 * Idempotency key for create / create_and_send, always bound to the tenant.
 * A client request id (body.request_id or body.idempotency_key) is used as given.
 * Without one (the SPA does not send one yet) the key is derived from the tenant,
 * the action and the canonical invoice payload within a short window, so a
 * double submit or a retry does not create a second provider invoice while the
 * same invoice can still be created again later on purpose.
 */
export function invoiceCreateRequestKey({ tenantId, action, body = {}, items = [], now = Date.now() }) {
  const supplied = body.request_id ?? body.idempotency_key;
  if (supplied != null && String(supplied).trim() !== '') {
    const value = String(supplied).trim();
    if (!REQUEST_ID_RE.test(value)) return { error: 'request_id must be 8-128 letters, digits, dot, colon, underscore or dash' };
    return { key: `invoice:${tenantId}:${value}`, source: 'client' };
  }
  const payload = {
    action,
    customer_name: String(body.customer_name ?? '').trim(),
    customer_email: String(body.customer_email ?? '').trim().toLowerCase(),
    customer_type: body.customer_type === 'individual' ? 'individual' : 'business',
    customer_phone: body.customer_phone ?? null,
    description: body.description ? String(body.description).slice(0, 500) : null,
    invoice_date: body.invoice_date ?? null,
    due_date: body.due_date ?? null,
    claim_id: body.claim_id ?? null,
    line_items: items.map((item) => [item.name, item.unit_price, item.quantity]),
  };
  const bucket = Math.floor(now / INVOICE_CREATE_WINDOW_MS);
  return { key: `invoice:${tenantId}:derived:${sha256Hex(JSON.stringify(payload))}:${bucket}`, source: 'derived' };
}

const loadInvoiceByRequestRef = async (client, tenantId, environment, requestRef) => (
  await client.query(
    `SELECT * FROM public.moov_invoices
     WHERE tenant_id = $1::uuid AND environment = $2
       AND provider_metadata->>'checksops_request_ref' = $3
     LIMIT 1`,
    [tenantId, environment, requestRef],
  )
).rows[0] || null;

// claims.org_id is the tenant, or org_id IS NULL and one of the tenant's checks
// references the claim (the tenant-library.mjs claimBelongsToTenant rule).
const claimBelongsToTenant = async (client, tenantId, claimId) => Boolean((
  await client.query(
    `SELECT 1 FROM public.claims c
      WHERE c.id = $1::uuid
        AND (c.org_id = $2::uuid
          OR (c.org_id IS NULL AND EXISTS (
            SELECT 1 FROM public.check_intake_items i
             WHERE i.claim_id = c.id AND i.tenant_id = $2::uuid)))
      LIMIT 1`,
    [claimId, tenantId],
  )
).rows[0]);

const invoiceScopes = (accountID, write = false) => [
  `/accounts/${accountID}/invoices.${write ? 'write' : 'read'}`,
];

export function normalizeInvoiceLineItems(raw) {
  if (!Array.isArray(raw) || raw.length === 0) return 'At least one line item is required';
  const items = [];
  for (const row of raw) {
    const name = String(row?.name ?? '').trim();
    const unit = Number(row?.unit_price);
    const qty = Number(row?.quantity ?? 1);
    if (!name) return 'Every line item needs a description';
    if (!Number.isFinite(unit) || unit <= 0) return `Enter a price greater than zero for "${name}"`;
    if (!Number.isFinite(qty) || qty <= 0) return `Enter a quantity greater than zero for "${name}"`;
    items.push({ name, unit_price: Math.round(unit * 100) / 100, quantity: Math.round(qty) });
  }
  if (items.length > 50) return 'An invoice can have at most 50 line items';
  return items;
}

export const invoiceLineItemsTotal = (items) =>
  Math.round(items.reduce((sum, item) => sum + item.unit_price * item.quantity, 0) * 100) / 100;

export const invoiceMoney = (value) => ({ currency: 'USD', valueDecimal: Number(value).toFixed(2) });

const invoiceDecimal = (amount) => (amount?.valueDecimal != null ? Number(amount.valueDecimal) : 0);

export function splitInvoiceCustomerName(name) {
  const parts = String(name || '').trim().split(/\s+/).filter(Boolean);
  return {
    firstName: parts[0] ?? name,
    lastName: parts.length > 1 ? parts.slice(1).join(' ') : parts[0] ?? name,
  };
}

const pushInvoiceErrorPart = (parts, value) => {
  if (value == null) return;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed) parts.push(trimmed);
    return;
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    parts.push(String(value));
    return;
  }
  if (typeof value === 'object') {
    try {
      const encoded = JSON.stringify(sanitize(value));
      if (encoded && encoded !== '{}' && encoded !== '[]') parts.push(encoded.slice(0, 300));
    } catch { /* ignore */ }
  }
};

export function invoiceProviderErrorMessage(error, fallback = 'Payment provider rejected the invoice request') {
  const status = Number(error?.status || error?.statusCode || 0);
  const body = error?.body;
  const parts = [];
  pushInvoiceErrorPart(parts, error?.message);
  if (body && typeof body === 'object') {
    pushInvoiceErrorPart(parts, body.error);
    pushInvoiceErrorPart(parts, body.message);
    if (Array.isArray(body.errors)) {
      for (const item of body.errors) pushInvoiceErrorPart(parts, item);
    } else if (body.errors && typeof body.errors === 'object') {
      for (const [key, value] of Object.entries(body.errors)) {
        pushInvoiceErrorPart(parts, `${key}: ${typeof value === 'string' ? value : JSON.stringify(sanitize(value))}`);
      }
    }
  } else {
    pushInvoiceErrorPart(parts, body);
  }
  const unique = [...new Set(parts.filter(Boolean))];
  const message = unique[0] || (status ? `${fallback} (HTTP ${status})` : fallback);
  return String(message).slice(0, 400);
}

const loadInvoiceBranding = async (client, tenantId) => (
  await client.query(
    `SELECT invoice_letterhead_url, invoice_footer_note, invoice_default_terms
     FROM public.tenants WHERE id = $1::uuid LIMIT 1`,
    [tenantId],
  )
).rows[0] || null;

const loadInvoiceCustomer = async (client, tenantId, environment, email) => (
  await client.query(
    `SELECT id, moov_account_id FROM public.moov_invoice_customers
     WHERE tenant_id = $1::uuid AND environment = $2 AND lower(email) = lower($3)
     LIMIT 1`,
    [tenantId, environment, email],
  )
).rows[0] || null;

const loadInvoiceCustomerByAccount = async (client, tenantId, environment, moovAccountId) => {
  if (!moovAccountId) return null;
  return (await client.query(
    `SELECT id, moov_account_id FROM public.moov_invoice_customers
     WHERE tenant_id = $1::uuid AND environment = $2 AND moov_account_id = $3
     LIMIT 1`,
    [tenantId, environment, moovAccountId],
  )).rows[0] || null;
};

const loadInvoiceByMoovId = async (client, tenantId, moovInvoiceId) => {
  if (!moovInvoiceId) return null;
  return (await client.query(
    `SELECT * FROM public.moov_invoices
     WHERE tenant_id = $1::uuid AND moov_invoice_id = $2
     LIMIT 1`,
    [tenantId, moovInvoiceId],
  )).rows[0] || null;
};

const invoiceItemsFromProvider = (invoice) => {
  const raw = invoice?.lineItems?.items || invoice?.lineItems || [];
  if (!Array.isArray(raw)) return [];
  return raw.map((item) => ({
    name: String(item?.name || '').trim(),
    unit_price: invoiceDecimal(item?.basePrice || item?.unitPrice) || Number(item?.unit_price) || 0,
    quantity: Number(item?.quantity || 1),
  })).filter((item) => item.name);
};

const persistInvoiceCustomer = async (client, {
  tenantId, environment, displayName, email, phone, customerType, moovAccountId, userId,
}) => {
  await client.query('SAVEPOINT invoice_customer');
  try {
    const saved = (await client.query(
      `INSERT INTO public.moov_invoice_customers
        (tenant_id, environment, display_name, email, phone, customer_type, moov_account_id, created_by)
       VALUES ($1::uuid, $2, $3, $4, $5, $6, $7, $8)
       RETURNING id`,
      [tenantId, environment, displayName, email, phone ?? null, customerType, moovAccountId, userId],
    )).rows[0];
    await client.query('RELEASE SAVEPOINT invoice_customer');
    return saved?.id ?? null;
  } catch {
    try { await client.query('ROLLBACK TO SAVEPOINT invoice_customer'); } catch { /* ignore */ }
    const existing = await loadInvoiceCustomer(client, tenantId, environment, email)
      || await loadInvoiceCustomerByAccount(client, tenantId, environment, moovAccountId);
    return existing?.id ?? null;
  }
};

const loadTenantInvoice = async (client, tenantId, invoiceId) => {
  if (!invoiceId) return null;
  return (await client.query(
    `SELECT * FROM public.moov_invoices WHERE id = $1::uuid AND tenant_id = $2::uuid LIMIT 1`,
    [invoiceId, tenantId],
  )).rows[0] || null;
};

const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

/**
 * The link a resent invoice email carries: the same rule as the Invoices page's copy link
 * (src/pages/payments/InvoicesTab.tsx brandedInvoiceUrl). Always the tenant-branded
 * /invoice/<token> page: on the custom domain when there is one, else on the app's own origin.
 * Only without a page token (or without any origin to put it on) the provider-hosted payment link.
 */
export function invoiceCustomerUrl({ publicToken = null, paymentLinkUrl = null, customDomain = null, appOrigin = '' } = {}) {
  const host = String(customDomain || '').trim().replace(/^https?:\/\//i, '').replace(/\/+$/, '');
  const origin = String(appOrigin || '').trim().replace(/\/+$/, '');
  const token = publicToken ? encodeURIComponent(String(publicToken)) : null;
  if (token && host) return `https://${host}/invoice/${token}`;
  if (token && origin) return `${origin}/invoice/${token}`;
  return paymentLinkUrl || null;
}

const formatUsd = (value) => {
  const n = Number(value);
  return Number.isFinite(n) ? `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}` : null;
};

/** The customer's resent invoice email, in the tenant's branding. Never names the payment provider. */
export function buildInvoiceResendEmail({ invoice = {}, url, branding = {} } = {}) {
  const company = String(branding.companyName || 'ChecksOps').slice(0, 120);
  const number = invoice.invoice_number ? String(invoice.invoice_number).slice(0, 60) : null;
  const total = Number(invoice.total_amount ?? 0);
  const paid = Number(invoice.paid_amount ?? 0);
  const due = Math.max(0, Math.round((total - paid) * 100) / 100);
  const dueDate = invoice.due_date ? String(invoice.due_date).slice(0, 10) : null;
  const label = number ? `Invoice ${number}` : 'Your invoice';
  const paragraphs = [
    `${company} sent you a reminder about ${number ? `invoice ${number}` : 'your invoice'}.`,
    invoice.description ? String(invoice.description).slice(0, 300) : null,
    `Amount due: ${formatUsd(due)}${dueDate ? `, due ${dueDate}` : ''}.`,
    'Use the button below to view the invoice and pay it online.',
  ].filter(Boolean);
  const layout = renderChecksOpsEmail({
    title: label,
    preview: `${company}: ${label.toLowerCase()} for ${formatUsd(due)}`,
    greeting: invoice.customer_name ? `Hi ${String(invoice.customer_name).slice(0, 120)},` : 'Hi,',
    paragraphs,
    ctaLabel: 'View and pay invoice',
    ctaUrl: url,
    fallbackUrl: url,
    companySubtitle: branding.companySubtitle || company,
    primaryColor: branding.primaryColor,
    logoUrl: branding.logoUrl || null,
  });
  return {
    subject: `${company}: ${label} (${formatUsd(due)} due)`,
    html: layout.html,
    text: [label, ...paragraphs, url].join('\n'),
  };
}

const loadTenantCustomDomain = async (client, tenantId) => {
  try {
    return (await brandingQuery(client, 'invoice_resend_domain',
      'SELECT custom_domain FROM public.tenants WHERE id = $1::uuid LIMIT 1', [tenantId])).rows[0]?.custom_domain || null;
  } catch {
    return null;
  }
};

export async function runProviderInvoiceAction({ client, body = {}, ctx = {}, fetchImpl, sendEmail = sendViaSesOrSink } = {}) {
  try {
    const envRes = requireMoovProviderEnvironment(ctx);
    if (!envRes.ok) {
      return fail(envRes.message || envRes.error, envRes.statusCode || 503, { error: envRes.error });
    }
    const environment = envRes.environment;
    const account = await loadMoovAccount(client, ctx.tenantId, environment);
    const missing = failClosedMissingAccount(account, environment);
    if (missing) return fail(missing.message || missing.error, missing.statusCode, { error: missing.error });
    const merchantAccountId = account.provider_account_id;
    const action = body.action || 'create';
    const userId = ctx.userId || null;

    if (action === 'preflight') {
      return jsonResult({
        success: true,
        preflight: true,
        tenant_id: ctx.tenantId,
        environment,
        merchantAccountId,
        liveProviderCalled: false,
        emailed: false,
        apiVersion: INVOICE_API_VERSION,
      });
    }

    if (!INVOICE_PROVIDER_ACTIONS.has(action)) {
      return fail(`Unknown action "${action}"`, 400);
    }

    if (action === 'list') {
      const data = await moovFetch(`/accounts/${merchantAccountId}/invoices`, {
        scopes: invoiceScopes(merchantAccountId),
        apiVersion: INVOICE_API_VERSION,
        fetchImpl,
      });
      return jsonResult({
        success: true,
        invoices: data,
        liveProviderCalled: true,
        emailed: false,
        apiVersion: INVOICE_API_VERSION,
      });
    }

    // Every action below may write moov_invoices / moov_invoice_customers. Set the
    // server-only money-write flag once, in this transaction, before any SAVEPOINT
    // (finding 14; SQL 136 will require it).
    await setMoneyWriteFlag(client);

    if (action === 'recover') {
      const moovInvoiceId = String(body.moov_invoice_id || '').trim();
      if (!moovInvoiceId) return fail('moov_invoice_id is required', 400);
      if (!UUID_RE.test(moovInvoiceId)) return fail('moov_invoice_id must be a provider invoice id', 400);
      const already = await loadInvoiceByMoovId(client, ctx.tenantId, moovInvoiceId);
      if (already) {
        return jsonResult({
          success: true,
          invoice: already,
          recovered: false,
          alreadyPresent: true,
          liveProviderCalled: false,
          emailed: false,
          apiVersion: INVOICE_API_VERSION,
        });
      }
      const inv = await moovFetch(`/accounts/${merchantAccountId}/invoices/${moovInvoiceId}`, {
        scopes: invoiceScopes(merchantAccountId),
        apiVersion: INVOICE_API_VERSION,
        fetchImpl,
      });
      if (!inv?.invoiceID || inv.invoiceID !== moovInvoiceId) {
        return fail('Provider invoice mismatch', 409);
      }
      const customerAccountId = inv.customerAccountID;
      if (!customerAccountId) return fail('Invoice has no customer account', 502);
      let customerAccount = null;
      try {
        customerAccount = await moovFetch(`/accounts/${customerAccountId}`, {
          scopes: ['/accounts.read'],
          apiVersion: INVOICE_API_VERSION,
          fetchImpl,
        });
      } catch { /* invoice already carries display name/email */ }
      const customerEmail = String(
        inv.customerEmail
        || customerAccount?.profile?.business?.email
        || customerAccount?.profile?.individual?.email
        || '',
      ).trim().toLowerCase();
      const customerName = String(
        inv.customerDisplayName
        || customerAccount?.profile?.business?.legalBusinessName
        || [customerAccount?.profile?.individual?.name?.firstName, customerAccount?.profile?.individual?.name?.lastName]
          .filter(Boolean).join(' ')
        || customerEmail,
      ).trim();
      if (!customerEmail) return fail('Provider invoice is missing a customer email', 502);
      const customerType = customerAccount?.accountType === 'individual' ? 'individual' : 'business';
      let existing = await loadInvoiceCustomerByAccount(client, ctx.tenantId, environment, customerAccountId)
        || await loadInvoiceCustomer(client, ctx.tenantId, environment, customerEmail);
      let customerRowId = existing?.id ?? null;
      if (!customerRowId) {
        customerRowId = await persistInvoiceCustomer(client, {
          tenantId: ctx.tenantId,
          environment,
          displayName: customerName,
          email: customerEmail,
          phone: null,
          customerType,
          moovAccountId: customerAccountId,
          userId,
        });
      }
      const items = invoiceItemsFromProvider(inv);
      const amount = invoiceDecimal(inv.totalAmount) || invoiceLineItemsTotal(items);
      const row = (await client.query(
        `INSERT INTO public.moov_invoices
          (tenant_id, environment, moov_account_id, moov_invoice_id, invoice_number,
           customer_id, customer_name, customer_email, customer_moov_account_id,
           description, line_items, total_amount, paid_amount, status,
           invoice_date, due_date, payment_link_url, public_token, sent_at,
           claim_id, last_synced_at, provider_metadata, created_by)
         VALUES
          ($1::uuid, $2, $3, $4, $5,
           $6::uuid, $7, $8, $9,
           $10, $11::jsonb, $12, $13, $14,
           $15, $16, $17, $18, $19,
           $20::uuid, now(), $21::jsonb, $22)
         RETURNING *`,
        [
          ctx.tenantId, environment, merchantAccountId, inv.invoiceID,
          inv.invoiceNumber ?? null, customerRowId, customerName, customerEmail,
          customerAccountId, inv.description ? String(inv.description).slice(0, 500) : null,
          JSON.stringify(items),
          invoiceDecimal(inv.totalAmount) || amount,
          invoiceDecimal(inv.paidAmount),
          inv.status ?? 'draft',
          inv.invoiceDate ?? inv.createdOn ?? null,
          inv.dueDate ?? null,
          inv.paymentLinkURL ?? null, generatePublicToken(),
          inv.sentOn ?? null,
          null, JSON.stringify(sanitize(inv)), userId,
        ],
      )).rows[0];
      await logPaymentEvent(client, {
        tenant_id: ctx.tenantId,
        event_type: inv.sentOn ? 'invoice.recovered_sent' : 'invoice.recovered',
        new_status: inv.status ?? 'draft',
        environment,
        provider_metadata: {
          invoiceID: inv.invoiceID,
          invoiceNumber: inv.invoiceNumber,
          recovered: true,
        },
      });
      return jsonResult({
        success: true,
        invoice: row,
        recovered: true,
        alreadyPresent: false,
        liveProviderCalled: true,
        providerWrites: false,
        emailed: false,
        apiVersion: INVOICE_API_VERSION,
      });
    }

    if (action === 'create' || action === 'create_and_send') {
      const customerName = String(body.customer_name ?? '').trim();
      const customerEmail = String(body.customer_email ?? '').trim().toLowerCase();
      if (customerName.length < 2) return fail('Customer name is required', 400);
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(customerEmail)) {
        return fail('A valid customer email is required', 400);
      }
      const items = normalizeInvoiceLineItems(body.line_items);
      if (typeof items === 'string') return fail(items, 400);
      const amount = invoiceLineItemsTotal(items);
      const customerType = body.customer_type === 'individual' ? 'individual' : 'business';
      const description = body.description ? String(body.description).slice(0, 500) : null;
      let claimId = null;
      if (body.claim_id != null && String(body.claim_id).trim() !== '') {
        claimId = String(body.claim_id).trim();
        if (!UUID_RE.test(claimId)) return fail('claim_id must be a claim id', 400);
        if (!(await claimBelongsToTenant(client, ctx.tenantId, claimId))) {
          return fail('Claim not found', 404, { error: 'claim_not_found' });
        }
      }
      const request = invoiceCreateRequestKey({ tenantId: ctx.tenantId, action, body, items });
      if (request.error) return fail(request.error, 400);
      const requestRef = sha256Hex(request.key);
      const replay = await loadInvoiceByRequestRef(client, ctx.tenantId, environment, requestRef);
      if (replay) {
        return jsonResult({
          success: true,
          invoice: replay,
          idempotent: true,
          liveProviderCalled: false,
          emailed: false,
          apiVersion: INVOICE_API_VERSION,
        });
      }
      const branding = await loadInvoiceBranding(client, ctx.tenantId);

      let existing = await loadInvoiceCustomer(client, ctx.tenantId, environment, customerEmail);
      let customerRowId = existing?.id ?? null;
      let customerAccountId = existing?.moov_account_id ?? null;
      let createdCustomer = false;

      if (!customerAccountId) {
        const profile = customerType === 'business'
          ? { business: { legalBusinessName: customerName, email: customerEmail } }
          : { individual: { name: splitInvoiceCustomerName(customerName), email: customerEmail } };
        const created = await moovFetch('/accounts', {
          method: 'POST',
          scopes: ['/accounts.write'],
          apiVersion: INVOICE_API_VERSION,
          idempotencyKey: `${request.key}:customer`,
          fetchImpl,
          body: { accountType: customerType, profile },
        });
        customerAccountId = created?.accountID;
        if (!customerAccountId) return fail('Could not create the customer record', 502);
        createdCustomer = true;
        customerRowId = await persistInvoiceCustomer(client, {
          tenantId: ctx.tenantId,
          environment,
          displayName: customerName,
          email: customerEmail,
          phone: body.customer_phone ?? null,
          customerType,
          moovAccountId: customerAccountId,
          userId,
        });
      }

      const invoice = await moovFetch(`/accounts/${merchantAccountId}/invoices`, {
        method: 'POST',
        scopes: invoiceScopes(merchantAccountId, true),
        apiVersion: INVOICE_API_VERSION,
        idempotencyKey: `${request.key}:invoice`,
        fetchImpl,
        body: {
          customerAccountID: customerAccountId,
          ...(description ? { description } : {}),
          ...(body.invoice_date ? { invoiceDate: new Date(body.invoice_date).toISOString() } : {}),
          ...(body.due_date ? { dueDate: new Date(body.due_date).toISOString() } : {}),
          lineItems: {
            items: items.map((item) => ({
              name: item.name,
              basePrice: invoiceMoney(item.unit_price),
              quantity: item.quantity,
            })),
          },
          ...(branding?.invoice_footer_note
            ? { footer: String(branding.invoice_footer_note).slice(0, 1000) }
            : {}),
        },
      });

      let finalInvoice = invoice;
      if (action === 'create_and_send') {
        finalInvoice = await moovFetch(
          `/accounts/${merchantAccountId}/invoices/${invoice.invoiceID}`,
          {
            method: 'PATCH',
            scopes: invoiceScopes(merchantAccountId, true),
            apiVersion: INVOICE_API_VERSION,
            idempotencyKey: `${request.key}:send`,
            fetchImpl,
            body: { status: 'unpaid' },
          },
        );
      }

      let row = null;
      try {
        row = (await client.query(
          `INSERT INTO public.moov_invoices
            (tenant_id, environment, moov_account_id, moov_invoice_id, invoice_number,
             customer_id, customer_name, customer_email, customer_moov_account_id,
             description, line_items, total_amount, paid_amount, status,
             invoice_date, due_date, payment_link_url, public_token, sent_at,
             claim_id, last_synced_at, provider_metadata, created_by)
           VALUES
            ($1::uuid, $2, $3, $4, $5,
             $6::uuid, $7, $8, $9,
             $10, $11::jsonb, $12, $13, $14,
             $15, $16, $17, $18, $19,
             $20::uuid, now(), $21::jsonb, $22)
           RETURNING *`,
          [
            ctx.tenantId, environment, merchantAccountId, finalInvoice.invoiceID,
            finalInvoice.invoiceNumber ?? null, customerRowId, customerName, customerEmail,
            customerAccountId, description, JSON.stringify(items),
            invoiceDecimal(finalInvoice.totalAmount) || amount,
            invoiceDecimal(finalInvoice.paidAmount),
            finalInvoice.status ?? 'draft',
            body.invoice_date ?? null, body.due_date ?? null,
            finalInvoice.paymentLinkURL ?? null, generatePublicToken(),
            finalInvoice.sentOn ?? (action === 'create_and_send' ? new Date().toISOString() : null),
            claimId, JSON.stringify({ ...sanitize(finalInvoice), checksops_request_ref: requestRef }), userId,
          ],
        )).rows[0];
      } catch (insertError) {
        // The DB error text stays in the server log; the caller gets a fixed code.
        console.error('invoice persist failed', {
          tenant_id: ctx.tenantId,
          moov_invoice_id: finalInvoice.invoiceID || null,
          code: insertError?.code || null,
          message: String(insertError?.message || insertError).slice(0, 500),
        });
        return fail('Invoice was created but could not be saved', 500, {
          liveProviderCalled: true,
          emailed: false,
          moov_invoice_id: finalInvoice.invoiceID || null,
          persistError: 'invoice_persist_failed',
        });
      }

      await logPaymentEvent(client, {
        tenant_id: ctx.tenantId,
        event_type: action === 'create_and_send' ? 'invoice.sent' : 'invoice.created',
        new_status: finalInvoice.status ?? 'draft',
        environment,
        provider_metadata: {
          invoiceID: finalInvoice.invoiceID,
          invoiceNumber: finalInvoice.invoiceNumber,
          customerCreated: createdCustomer,
        },
      });

      const emailed = action === 'create_and_send';
      return jsonResult({
        success: true,
        invoice: row,
        liveProviderCalled: true,
        emailed,
        apiVersion: INVOICE_API_VERSION,
        customerReused: !createdCustomer,
      });
    }

    if (action === 'send' || action === 'resend') {
      const row = await loadTenantInvoice(client, ctx.tenantId, body.invoice_id);
      if (!row) return fail('Invoice not found', 404);
      if (row.tenant_id !== ctx.tenantId) return fail('Invoice not found', 404);
      if (!row.moov_invoice_id) return fail('Invoice is not linked to the payment provider', 400);
      if (action === 'resend') {
        if (row.status === 'paid') return fail('This invoice is already paid', 400);
        if (row.status === 'canceled') return fail('A canceled invoice cannot be resent', 400);
      }
      if (action === 'send' && row.status === 'paid') {
        return fail('This invoice is already paid', 400);
      }
      if (action === 'send' && row.status === 'canceled') {
        return fail('A canceled invoice cannot be sent', 400);
      }
      if (action === 'send' && row.sent_at) {
        return fail('This invoice was already sent; use resend', 409, { error: 'invoice_already_sent', liveProviderCalled: false, emailed: false });
      }
      if (action === 'resend') {
        // The provider's current invoice decides: a draft is sent below (its first send); anything
        // else was already sent, and the provider refuses to set it to unpaid again.
        const current = await moovFetch(
          `/accounts/${merchantAccountId}/invoices/${row.moov_invoice_id}`,
          { scopes: invoiceScopes(merchantAccountId), apiVersion: INVOICE_API_VERSION, fetchImpl },
        );
        const providerStatus = String(current?.status ?? '').toLowerCase();
        if (providerStatus && providerStatus !== 'draft') {
          const refreshed = (await client.query(
            `UPDATE public.moov_invoices
             SET status = $2,
                 invoice_number = $3,
                 payment_link_url = $4,
                 paid_amount = $5,
                 paid_at = $6,
                 last_synced_at = now(),
                 provider_metadata = $7::jsonb
             WHERE id = $1::uuid AND tenant_id = $8::uuid
             RETURNING *`,
            [
              row.id,
              current.status ?? row.status,
              current.invoiceNumber ?? row.invoice_number,
              current.paymentLinkURL ?? row.payment_link_url,
              current.paidAmount ? invoiceDecimal(current.paidAmount) : Number(row.paid_amount || 0),
              current.paidOn ?? row.paid_at,
              JSON.stringify(sanitize(current)),
              ctx.tenantId,
            ],
          )).rows[0] || { ...row, status: current.status ?? row.status };
          if (providerStatus === 'paid') {
            return fail('This invoice is already paid', 400, { error: 'invoice_paid', invoice: refreshed, liveProviderCalled: true, emailed: false });
          }
          if (providerStatus === 'canceled' || providerStatus === 'void') {
            return fail('A canceled invoice cannot be resent', 400, { error: 'invoice_canceled', invoice: refreshed, liveProviderCalled: true, emailed: false });
          }
          const to = String(refreshed.customer_email || row.customer_email || '').trim().toLowerCase();
          if (!EMAIL_RE.test(to)) {
            return fail('This invoice has no customer email address to resend to', 400, { error: 'invoice_customer_email_missing', liveProviderCalled: true, emailed: false });
          }
          const url = invoiceCustomerUrl({
            publicToken: refreshed.public_token || row.public_token,
            paymentLinkUrl: refreshed.payment_link_url || row.payment_link_url,
            customDomain: await loadTenantCustomDomain(client, ctx.tenantId),
            appOrigin: emailAssetOrigin(),
          });
          if (!url) {
            return fail('This invoice has no payment link to resend yet; refresh the invoice and try again', 409, { error: 'invoice_link_missing', liveProviderCalled: true, emailed: false });
          }
          const branding = await resolveEmailBranding(client, { tenantId: ctx.tenantId });
          const mail = buildInvoiceResendEmail({ invoice: refreshed, url, branding });
          const delivery = await sendEmail({
            to, subject: mail.subject, html: mail.html, text: mail.text,
            from: branding.from, replyTo: branding.replyTo,
            tenantId: ctx.tenantId, messageCategory: 'invoice',
          });
          const emailed = (delivery?.deliveredCount || 0) > 0 || (delivery?.sunkCount || 0) > 0;
          if (!emailed) {
            return fail('The invoice email could not be sent. Try again in a few minutes.', 502, { error: 'invoice_email_not_sent', liveProviderCalled: true, emailed: false });
          }
          await logPaymentEvent(client, {
            tenant_id: ctx.tenantId,
            event_type: 'invoice.resent',
            previous_status: row.status,
            new_status: refreshed.status,
            environment,
            provider_metadata: { invoiceID: row.moov_invoice_id, delivery: 'checksops_email' },
          });
          return jsonResult({
            success: true,
            invoice: refreshed,
            liveProviderCalled: true,
            emailed: true,
            resentBy: 'checksops_email',
            idempotent: true,
            apiVersion: INVOICE_API_VERSION,
          });
        }
      }
      const sent = await moovFetch(
        `/accounts/${merchantAccountId}/invoices/${row.moov_invoice_id}`,
        {
          method: 'PATCH',
          scopes: invoiceScopes(merchantAccountId, true),
          apiVersion: INVOICE_API_VERSION,
          fetchImpl,
          // A first send is one provider send even when two requests race past the sent_at check.
          ...(action === 'send' ? { idempotencyKey: `invoice-send:${row.tenant_id}:${row.id}` } : {}),
          body: { status: 'unpaid' },
        },
      );
      const updated = (await client.query(
        `UPDATE public.moov_invoices
         SET status = $2,
             invoice_number = $3,
             payment_link_url = $4,
             sent_at = $5,
             last_synced_at = now(),
             provider_metadata = $6::jsonb
         WHERE id = $1::uuid AND tenant_id = $7::uuid
         RETURNING *`,
        [
          row.id,
          sent.status ?? 'unpaid',
          sent.invoiceNumber ?? row.invoice_number,
          sent.paymentLinkURL ?? row.payment_link_url,
          sent.sentOn ?? new Date().toISOString(),
          JSON.stringify(sanitize(sent)),
          ctx.tenantId,
        ],
      )).rows[0];
      await logPaymentEvent(client, {
        tenant_id: ctx.tenantId,
        event_type: action === 'resend' ? 'invoice.resent' : 'invoice.sent',
        previous_status: row.status,
        new_status: sent.status ?? 'unpaid',
        environment,
        provider_metadata: { invoiceID: row.moov_invoice_id },
      });
      return jsonResult({
        success: true,
        invoice: updated,
        liveProviderCalled: true,
        emailed: true,
        idempotent: action === 'resend',
        apiVersion: INVOICE_API_VERSION,
      });
    }

    if (action === 'sync') {
      const params = [ctx.tenantId, environment];
      let sql = `SELECT * FROM public.moov_invoices
        WHERE tenant_id = $1::uuid AND environment = $2 AND moov_invoice_id IS NOT NULL`;
      if (body.invoice_id) {
        sql += ' AND id = $3::uuid';
        params.push(body.invoice_id);
      } else {
        sql += ` AND status NOT IN ('paid', 'canceled', 'void') LIMIT 100`;
      }
      const rows = (await client.query(sql, params)).rows;
      let synced = 0;
      let failed = 0;
      let inventedPaid = false;
      for (const row of rows) {
        if (row.tenant_id !== ctx.tenantId || row.environment !== environment) continue;
        // One row's failure (provider or DB) must not abort the rest: a savepoint keeps
        // a DB error local. Outside a transaction block SAVEPOINT is refused; each
        // statement then stands alone.
        let savepoint = false;
        try {
          await client.query('SAVEPOINT invoice_sync_row');
          savepoint = true;
        } catch { /* no transaction block */ }
        try {
          const inv = await moovFetch(
            `/accounts/${merchantAccountId}/invoices/${row.moov_invoice_id}`,
            { scopes: invoiceScopes(merchantAccountId), apiVersion: INVOICE_API_VERSION, fetchImpl },
          );
          await client.query(
            `UPDATE public.moov_invoices
             SET status = $2,
                 invoice_number = $3,
                 total_amount = $4,
                 paid_amount = $5,
                 payment_link_url = $6,
                 sent_at = $7,
                 paid_at = $8,
                 last_synced_at = now(),
                 provider_metadata = $9::jsonb
             WHERE id = $1::uuid AND tenant_id = $10::uuid`,
            [
              row.id,
              inv.status ?? row.status,
              inv.invoiceNumber ?? row.invoice_number,
              invoiceDecimal(inv.totalAmount) || row.total_amount,
              invoiceDecimal(inv.paidAmount),
              inv.paymentLinkURL ?? row.payment_link_url,
              inv.sentOn ?? row.sent_at,
              inv.paidOn ?? row.paid_at,
              JSON.stringify(sanitize(inv)),
              ctx.tenantId,
            ],
          );
          if (savepoint) await client.query('RELEASE SAVEPOINT invoice_sync_row');
          synced += 1;
        } catch (error) {
          failed += 1;
          if (savepoint) {
            try { await client.query('ROLLBACK TO SAVEPOINT invoice_sync_row'); } catch { /* ignore */ }
          }
          console.error('invoice sync row failed', {
            tenant_id: ctx.tenantId,
            invoice_id: row.id,
            code: error?.code || error?.status || null,
          });
        }
      }
      return jsonResult({
        success: true,
        synced,
        failed,
        liveProviderCalled: rows.length > 0,
        invented_paid: inventedPaid,
        emailed: false,
        apiVersion: INVOICE_API_VERSION,
      });
    }

    if (action === 'cancel') {
      const row = await loadTenantInvoice(client, ctx.tenantId, body.invoice_id);
      if (!row) return fail('Invoice not found', 404);
      if (row.status === 'paid') return fail('A paid invoice cannot be canceled', 400);
      let providerError = null;
      if (row.moov_invoice_id) {
        try {
          await moovFetch(`/accounts/${merchantAccountId}/invoices/${row.moov_invoice_id}`, {
            method: 'DELETE',
            scopes: invoiceScopes(merchantAccountId, true),
            apiVersion: INVOICE_API_VERSION,
            fetchImpl,
          });
        } catch (error) {
          providerError = invoiceProviderErrorMessage(error, 'Provider cancel failed');
        }
      }
      const updated = (await client.query(
        `UPDATE public.moov_invoices
         SET status = 'canceled', last_synced_at = now()
         WHERE id = $1::uuid AND tenant_id = $2::uuid
         RETURNING *`,
        [row.id, ctx.tenantId],
      )).rows[0];
      await logPaymentEvent(client, {
        tenant_id: ctx.tenantId,
        event_type: 'invoice.canceled',
        previous_status: row.status,
        new_status: 'canceled',
        environment,
        provider_metadata: { invoiceID: row.moov_invoice_id, providerError },
      });
      return jsonResult({
        success: true,
        invoice: updated,
        provider_warning: providerError,
        liveProviderCalled: Boolean(row.moov_invoice_id),
        emailed: false,
        apiVersion: INVOICE_API_VERSION,
      });
    }

    if (action === 'delete') {
      const row = await loadTenantInvoice(client, ctx.tenantId, body.invoice_id);
      if (!row) return fail('Invoice not found', 404);
      if (row.status !== 'canceled' && row.status !== 'draft') {
        return fail('Only canceled or draft invoices can be deleted', 400);
      }
      if (row.moov_invoice_id) {
        try {
          await moovFetch(`/accounts/${merchantAccountId}/invoices/${row.moov_invoice_id}`, {
            method: 'DELETE',
            scopes: invoiceScopes(merchantAccountId, true),
            apiVersion: INVOICE_API_VERSION,
            fetchImpl,
          });
        } catch { /* best-effort provider cleanup */ }
      }
      await client.query(
        `DELETE FROM public.moov_invoices WHERE id = $1::uuid AND tenant_id = $2::uuid`,
        [row.id, ctx.tenantId],
      );
      await logPaymentEvent(client, {
        tenant_id: ctx.tenantId,
        event_type: 'invoice.deleted',
        previous_status: row.status,
        new_status: 'deleted',
        environment,
        provider_metadata: { invoiceID: row.moov_invoice_id },
      });
      return jsonResult({
        success: true,
        deleted: true,
        liveProviderCalled: Boolean(row.moov_invoice_id),
        emailed: false,
        apiVersion: INVOICE_API_VERSION,
      });
    }

    return fail(`Unknown action "${action}"`, 400);
  } catch (error) {
    if (error instanceof MoovError) {
      return fail(invoiceProviderErrorMessage(error), error.status && error.status >= 400 && error.status < 600 ? error.status : 502, {
        liveProviderCalled: true,
        emailed: false,
      });
    }
    // Internal (DB) error text stays in the server log.
    console.error('invoice action failed', {
      tenant_id: ctx?.tenantId || null,
      action: body?.action || null,
      code: error?.code || null,
      message: String(error?.message || error).slice(0, 500),
    });
    return fail('Invoice request could not be completed', 500, {
      error_code: 'invoice_action_failed',
      liveProviderCalled: false,
      emailed: false,
    });
  }
}
