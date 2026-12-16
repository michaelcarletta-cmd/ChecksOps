/**
 * Invoice resend (owner 2026-12-03: "i also need to be able to resend invoices. This is the error I am receiving when
 * clicking resend, an invoice status can only be set to unpaid if it is in draft status").
 *
 * Resend used to PATCH { status: 'unpaid' } on every invoice, the provider's first-send transition, which the provider
 * accepts only from draft. Now resend reads the provider's invoice first:
 *   - still a draft: the PATCH, as before (its first send);
 *   - already sent (unpaid, overdue, ...): no PATCH; ChecksOps emails the customer the invoice link in the tenant's
 *     branding, refreshes the row from the provider and logs invoice.resent;
 *   - paid or canceled at the provider: refused, nothing emailed, the row refreshed;
 *   - no customer email or no link: refused, nothing emailed;
 *   - an email that is not delivered is a 502, not a success.
 * The link follows the Invoices page's copy-link rule; the email never names the payment provider.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { resetMoovTokenCache, withMoovContext } from '../functions/api/providers/parity/moov-client.mjs';
import { buildInvoiceResendEmail, invoiceCustomerUrl, runProviderInvoiceAction } from '../functions/api/invoice-provider.mjs';
import { emailAssetOrigin } from '../functions/api/email-branding.mjs';

const TENANT = '2eff5f1a-929d-4ce3-9a8b-cd96b98df42a';
const USER = 'abd3c2a0-6dc0-4680-92dd-a013e1141c91';
const MERCHANT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const PLATFORM_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const MOOV_INVOICE = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const INVOICE_ROW = '55555555-5555-4555-8555-555555555555';
const PAY_LINK = 'https://moov.money/pay/abc123';

const sandboxMoov = (fetchImpl) => ({
  environment: 'sandbox', sandboxPublicKey: 'pk_sandbox', sandboxSecretKey: 'sk_sandbox',
  sandboxPlatformAccountId: PLATFORM_ID, sandboxOrigin: 'https://checksops.com', apiVersion: 'v2024.01.00',
  productionPublicKey: null, productionSecretKey: null, productionPlatformAccountId: null, fetchImpl,
});

const provider = (invoice) => {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const text = String(url);
    const method = init.method || 'GET';
    if (text.includes('/oauth2/token')) {
      const scope = new URLSearchParams(String(init.body)).get('scope');
      return { ok: true, status: 200, text: async () => JSON.stringify({ access_token: scope, expires_in: 300 }) };
    }
    calls.push({ url: text, method, body: init.body ? JSON.parse(init.body) : undefined });
    if (method === 'GET' && text.endsWith(`/invoices/${MOOV_INVOICE}`)) {
      return { ok: true, status: 200, text: async () => JSON.stringify(invoice) };
    }
    if (method === 'PATCH') {
      if (invoice.status !== 'draft') {
        return { ok: false, status: 422, text: async () => JSON.stringify({ error: 'An invoice status can only be set to unpaid if it is in draft status' }) };
      }
      return { ok: true, status: 200, text: async () => JSON.stringify({ invoiceID: MOOV_INVOICE, status: 'unpaid', sentOn: '2026-12-03T00:00:00Z' }) };
    }
    return { ok: true, status: 200, text: async () => '[]' };
  };
  return { fetchImpl, calls };
};

const sentRow = (over = {}) => ({
  id: INVOICE_ROW, tenant_id: TENANT, environment: 'sandbox', moov_invoice_id: MOOV_INVOICE, status: 'unpaid',
  sent_at: '2026-12-01T00:00:00Z', invoice_number: 'INV-1042', customer_name: 'Pat Customer', customer_email: 'Pat@Example.com',
  description: 'Roof repair, 12 Elm St', total_amount: 1500, paid_amount: 250, due_date: '2026-12-15',
  payment_link_url: PAY_LINK, public_token: 'tok_abc', provider_metadata: {}, ...over,
});

const store = ({ row, tenant = {} }) => {
  const calls = [];
  const rows = [row];
  return {
    calls,
    rows,
    query: async (sql, params = []) => {
      const text = String(sql);
      calls.push({ sql: text, params });
      if (/^(SAVEPOINT|RELEASE SAVEPOINT|ROLLBACK TO SAVEPOINT)/.test(text.trim())) return { rows: [] };
      if (/FROM public\.payment_provider_accounts/.test(text)) {
        return { rows: [{ tenant_id: TENANT, provider: 'moov', environment: 'sandbox', provider_account_id: MERCHANT }] };
      }
      if (/SELECT custom_domain FROM public\.tenants/.test(text)) return { rows: [{ custom_domain: tenant.custom_domain ?? null }] };
      if (/FROM public\.tenants/.test(text)) return { rows: [{ name: 'Acme Roofing', is_system_tenant: false, primary_color: '#0f766e', ...tenant }] };
      if (/FROM public\.tenant_email_settings/.test(text)) return { rows: [] };
      if (/SELECT \* FROM public\.moov_invoices WHERE id = \$1::uuid AND tenant_id = \$2::uuid/.test(text)) {
        return { rows: rows.filter((r) => r.id === params[0] && r.tenant_id === params[1]) };
      }
      if (/UPDATE public\.moov_invoices/.test(text)) {
        const r = rows.find((x) => x.id === params[0]);
        if (/paid_at = \$6/.test(text)) {
          Object.assign(r, { status: params[1], invoice_number: params[2], payment_link_url: params[3], paid_amount: params[4], paid_at: params[5] });
        } else {
          Object.assign(r, { status: params[1], sent_at: params[4] });
        }
        return { rows: [{ ...r }] };
      }
      return { rows: [] };
    },
  };
};

const resend = (client, fetchImpl, sendEmail) => {
  resetMoovTokenCache();
  return withMoovContext(sandboxMoov(fetchImpl), () => runProviderInvoiceAction({
    client, body: { action: 'resend', invoice_id: INVOICE_ROW }, fetchImpl, sendEmail,
    ctx: { environment: 'sandbox', tenantId: TENANT, userId: USER },
  }));
};

/** Every href in the email, so a link is compared whole, never as a substring. */
const hrefs = (html) => [...String(html).matchAll(/href="([^"]*)"/g)].map((m) => m[1].replace(/&amp;/g, "&")).filter((h) => /^https?:/.test(h));

const mailer = (result = { deliveredCount: 1, sunkCount: 0 }) => {
  const sent = [];
  return { sent, send: async (mail) => { sent.push(mail); return result; } };
};

test('resend of an invoice the provider already sent: emailed by ChecksOps, no provider PATCH', async () => {
  for (const status of ['unpaid', 'overdue', 'pending']) {
    const client = store({ row: sentRow() });
    const { fetchImpl, calls } = provider({ invoiceID: MOOV_INVOICE, status, invoiceNumber: 'INV-1042', paymentLinkURL: PAY_LINK, paidAmount: { currency: 'USD', valueDecimal: '250.00' } });
    const mail = mailer();
    const result = await resend(client, fetchImpl, mail.send);
    assert.equal(result.success, true, `${status}: ${JSON.stringify(result)}`);
    assert.equal(result.emailed, true);
    assert.equal(result.resentBy, 'checksops_email');
    assert.equal(calls.filter((c) => c.method === 'PATCH').length, 0, status);
    assert.equal(calls.filter((c) => c.method === 'GET').length, 1, status);
    assert.equal(mail.sent.length, 1, status);
    const [message] = mail.sent;
    assert.equal(message.to, 'pat@example.com');
    assert.equal(message.tenantId, TENANT);
    assert.equal(message.subject, 'Acme Roofing: Invoice INV-1042 ($1,250.00 due)');
    assert.deepEqual([...new Set(hrefs(message.html))], [`${emailAssetOrigin()}/invoice/tok_abc`], 'the app\'s own branded page when there is no custom domain');
    assert.ok(message.text.includes('Amount due: $1,250.00, due 2026-12-15.'));
    assert.doesNotMatch(`${message.subject} ${message.text}`, /\bmoov\b(?!\.money)/i);
    // Logged as a resend, sent_at kept.
    assert.ok(client.calls.some((c) => /INSERT INTO public\.payment_event_log/.test(c.sql) && c.params.includes('invoice.resent')));
    assert.equal(client.rows[0].sent_at, '2026-12-01T00:00:00Z');
    assert.equal(client.rows[0].status, status);
  }
});

test('resend of an invoice the provider still holds as a draft: the provider send, no ChecksOps email', async () => {
  const client = store({ row: sentRow({ status: 'draft', sent_at: null }) });
  const { fetchImpl, calls } = provider({ invoiceID: MOOV_INVOICE, status: 'draft' });
  const mail = mailer();
  const result = await resend(client, fetchImpl, mail.send);
  assert.equal(result.success, true, JSON.stringify(result));
  const patches = calls.filter((c) => c.method === 'PATCH');
  assert.equal(patches.length, 1);
  assert.deepEqual(patches[0].body, { status: 'unpaid' });
  assert.equal(mail.sent.length, 0);
});

test('resend refuses a paid or canceled invoice, an invoice with no email or no link, and an undelivered email', async () => {
  for (const [status, error] of [['paid', 'invoice_paid'], ['canceled', 'invoice_canceled'], ['void', 'invoice_canceled']]) {
    const client = store({ row: sentRow() });
    const { fetchImpl, calls } = provider({ invoiceID: MOOV_INVOICE, status, paidOn: status === 'paid' ? '2026-12-02T00:00:00Z' : undefined });
    const mail = mailer();
    const result = await resend(client, fetchImpl, mail.send);
    assert.equal(result.statusCode, 400, status);
    assert.equal(result.error, error, status);
    assert.equal(mail.sent.length, 0, status);
    assert.equal(calls.filter((c) => c.method === 'PATCH').length, 0, status);
    assert.equal(client.rows[0].status, status, 'the row takes the provider status');
  }
  {
    const client = store({ row: sentRow({ customer_email: '' }) });
    const mail = mailer();
    const result = await resend(client, provider({ invoiceID: MOOV_INVOICE, status: 'unpaid' }).fetchImpl, mail.send);
    assert.equal(result.statusCode, 400);
    assert.equal(result.error, 'invoice_customer_email_missing');
    assert.equal(mail.sent.length, 0);
  }
  {
    const client = store({ row: sentRow({ payment_link_url: null, public_token: null }) });
    const mail = mailer();
    const result = await resend(client, provider({ invoiceID: MOOV_INVOICE, status: 'unpaid' }).fetchImpl, mail.send);
    assert.equal(result.statusCode, 409);
    assert.equal(result.error, 'invoice_link_missing');
    assert.equal(mail.sent.length, 0);
  }
  {
    const client = store({ row: sentRow() });
    const mail = mailer({ deliveredCount: 0, sunkCount: 0 });
    const result = await resend(client, provider({ invoiceID: MOOV_INVOICE, status: 'unpaid' }).fetchImpl, mail.send);
    assert.equal(result.statusCode, 502);
    assert.equal(result.error, 'invoice_email_not_sent');
    assert.equal(client.calls.some((c) => /payment_event_log/.test(c.sql)), false, 'no resent event when nothing was sent');
  }
});

test('resend still refuses a paid or canceled row before any provider call', async () => {
  for (const status of ['paid', 'canceled']) {
    const client = store({ row: sentRow({ status }) });
    const { fetchImpl, calls } = provider({ invoiceID: MOOV_INVOICE, status: 'unpaid' });
    const mail = mailer();
    const result = await resend(client, fetchImpl, mail.send);
    assert.equal(result.statusCode, 400, status);
    assert.equal(calls.length, 0, status);
    assert.equal(mail.sent.length, 0, status);
  }
});

test('the resent link follows the Invoices page copy-link rule', () => {
  // No custom domain: the app's own branded page, never the provider-hosted link while there is a page token.
  assert.equal(invoiceCustomerUrl({ publicToken: 'tok', paymentLinkUrl: PAY_LINK, appOrigin: 'https://checksops.com' }), 'https://checksops.com/invoice/tok');
  assert.equal(invoiceCustomerUrl({ publicToken: 'tok', appOrigin: 'https://checksops.com/' }), 'https://checksops.com/invoice/tok');
  // No page token, or no origin to put the page on: the provider-hosted link.
  assert.equal(invoiceCustomerUrl({ paymentLinkUrl: PAY_LINK, appOrigin: 'https://checksops.com' }), PAY_LINK);
  assert.equal(invoiceCustomerUrl({ publicToken: 'tok', paymentLinkUrl: PAY_LINK }), PAY_LINK);
  // A custom domain: the branded page there.
  assert.equal(invoiceCustomerUrl({ publicToken: 'tok', paymentLinkUrl: PAY_LINK, customDomain: 'https://pay.acme.com/' }), 'https://pay.acme.com/invoice/tok');
  assert.equal(invoiceCustomerUrl({ paymentLinkUrl: PAY_LINK, customDomain: 'pay.acme.com' }), PAY_LINK);
  assert.equal(invoiceCustomerUrl({}), null);
});

test('a custom domain sends the customer to the branded invoice page', async () => {
  const client = store({ row: sentRow(), tenant: { custom_domain: 'pay.acme.com' } });
  const mail = mailer();
  const result = await resend(client, provider({ invoiceID: MOOV_INVOICE, status: 'unpaid', paymentLinkURL: PAY_LINK }).fetchImpl, mail.send);
  assert.equal(result.success, true, JSON.stringify(result));
  assert.deepEqual([...new Set(hrefs(mail.sent[0].html))], ['https://pay.acme.com/invoice/tok_abc']);
});

test('the email escapes what the invoice says', () => {
  const mail = buildInvoiceResendEmail({
    invoice: { invoice_number: '<b>7</b>', customer_name: '<script>x</script>', total_amount: 10, paid_amount: 0, description: '"quoted" & <tag>' },
    url: 'https://checksops.com/invoice/tok',
    branding: { companyName: 'A & B Roofing' },
  });
  assert.equal(mail.html.includes('<script>'), false);
  assert.equal(mail.html.includes('<b>7</b>'), false);
  assert.ok(mail.html.includes('&lt;script&gt;'));
  assert.equal(mail.subject, 'A & B Roofing: Invoice <b>7</b> ($10.00 due)');
});
