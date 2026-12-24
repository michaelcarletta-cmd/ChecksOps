#!/usr/bin/env node
/**
 * Company sign-up, payee identity checks and invoices, through the plug (moov-adapter.mjs), against the real Modern
 * Treasury Sandbox. Every company, person and number is made up. No money moves.
 *
 * Their guide "Simulate Onboarding & Legal Entity Transitions" (read 2026-12-23): the Sandbox approves by itself, a birth
 * date of 1900-01-01 keeps a person waiting, and a waiting person can be set to denied, an approved one to suspended.
 *
 * Usage: <staging provider secret JSON> | node scripts/modern-treasury-sandbox-signup-check.mjs --secret-stdin
 * Workflow: .github/workflows/staging-modern-treasury-practice-payment.yml, check "signup".
 *
 * A part that fails is reported and the parts that do not need it still run. Nothing here contacts Moov or a database.
 * The Actions log is public: no key, name, email, tax number or link is printed.
 */
import { randomInt, randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { createMoovAdapter } from '../aws/functions/api/providers/modern-treasury/moov-adapter.mjs';
import { TAX_NUMBER_REFUSED } from '../aws/functions/api/providers/modern-treasury/business-signup.mjs';
import { MoovError } from '../aws/functions/api/providers/parity/moov-client.mjs';
import { SANDBOX, runFromStdin, word } from './modern-treasury-sandbox-check.mjs';
import { checkTools, stop } from './modern-treasury-sandbox-tools.mjs';

/**
 * New made-up numbers for every run and person: Modern Treasury allows each on one record only, and earlier runs stay in
 * the Sandbox. No SSN starts with 9 and no EIN with 89, so none can be somebody's.
 */
const digits = (count) => String(randomInt(10 ** count)).padStart(count, '0');
export const madeUpSsn = () => `9${digits(8)}`;
export const madeUpEin = () => `89${digits(7)}`;
/** From the range kept for documents. */
export const MADE_UP_IP = '203.0.113.7';
const ADDRESS = Object.freeze({ addressLine1: '100 Practice Street', city: 'Austin', stateOrProvince: 'TX', postalCode: '78701', country: 'US' });
const NEW_STREET = '200 Practice Street';
const TERMS = Object.freeze({ termsOfService: { token: 'modern-treasury-terms' } });
const FROM_IP = Object.freeze({ 'X-Forwarded-For': MADE_UP_IP });
const born = (year, month, day) => ({ year, month, day });

/** A made-up one-page PDF. Their guide says a file must be at least 10 KB. */
function practiceBill() {
  const parts = ['%PDF-1.4\n', '1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n', '2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n',
    '3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792]>>endobj\n', `${'% made-up practice bill, not a real document\n'.repeat(300)}`];
  const at = [];
  let length = 0;
  for (const p of parts) { at.push(length); length += p.length; }
  const table = [1, 2, 3].map((n) => `${String(at[n]).padStart(10, '0')} 00000 n \n`).join('');
  const form = new FormData();
  form.append('file', new Blob([...parts, `xref\n0 4\n0000000000 65535 f \n${table}trailer<</Size 4/Root 1 0 R>>\nstartxref\n${length}\n%%EOF\n`], { type: 'application/pdf' }), 'practice-bill.pdf');
  form.append('filePurpose', 'business_verification');
  form.append('metadata', JSON.stringify({ comment: 'checksops:proof_of_address:practice' }));
  return form;
}

export async function runSignupCheck({ client, legalEntityId, connectionId = null, log = console.log, tries = 30, waitMs = 10_000, sleep }) {
  // The plug passes on their error code but not the field it is about. Kept here so a refusal can be understood.
  let refusedField = null;
  const watched = Object.fromEntries(Object.entries(client).map(([name, run]) => [name, async (...args) => {
    try { return await run(...args); } catch (error) { refusedField = word(error?.parameter) ?? refusedField; throw error; }
  }]));
  const say = (line) => { log(line.startsWith('FAILED') && refusedField ? `${line} field=${refusedField}` : line); refusedField = null; };
  const { until, results, part, open, through } = checkTools({ client: watched, connectionId, log: say, tries, waitMs, sleep });
  // Nobody real agrees to anything here: the people are made up and the keys are proven to be test keys before any write.
  const call = through(createMoovAdapter({ client: watched, bankPulls: false, connectionId, termsShown: true }));

  const stateOf = async (id) => (await call(`/accounts/${id}`)).verification?.verificationStatus;
  const enabled = async (id) => (await call(`/accounts/${id}/capabilities`)).some((c) => c.status === 'enabled');
  const missing = async (id) => (await call(`/accounts/${id}/capabilities`))[0]?.requirements?.currentlyDue ?? [];
  const entityOf = async (id) => watched.get(`/api/legal_entities/${(await watched.get(`/api/counterparties/${id}`)).legal_entity_id}`);
  const simulate = async (id, status) => watched.patch(`/api/simulations/legal_entities/${(await entityOf(id)).id}/update_status`, { status }, randomUUID());
  const agree = (id) => call(`/accounts/${id}`, { method: 'PATCH', body: TERMS, extraHeaders: FROM_IP });
  const refused = async (label, promise, status) => {
    try { await promise; } catch (error) { if (error instanceof MoovError && error.status === status) return error; throw error; }
    return stop(`${label} was allowed.`, 'should_have_been_refused');
  };

  // ---------------------------------------------------------------- a company signs up
  const tenantId = randomUUID();
  const ein = madeUpEin();
  await part('draft', [], '1. A made-up company is saved as a draft, and says what is still missing', async () => {
    const account = await call('/accounts', {
      method: 'POST', idempotencyKey: randomUUID(),
      body: {
        accountType: 'business', foreignID: tenantId, metadata: { checksops_tenant_id: tenantId },
        profile: {
          business: {
            legalBusinessName: 'ChecksOps Practice Signup LLC', businessType: 'llc', description: 'Made-up company for a software test', website: 'https://example.com',
            email: 'company@example.com', phone: { number: '5125550100' }, address: ADDRESS, taxID: { ein: { number: ein } },
          },
        },
      },
    });
    const due = await missing(account.accountID);
    if (await enabled(account.accountID) || !due.includes('terms_of_service') || !due.includes('representatives')) stop('It did not say what is missing.', 'missing_list_wrong');
    return account.accountID;
  });
  const company = results.draft;

  await part('again', ['draft'], '2. Saving it again replaces the address and tax number, and adds no second copy', async () => {
    await call(`/accounts/${company}`, {
      method: 'PATCH', body: { profile: { business: { address: { ...ADDRESS, addressLine1: NEW_STREET }, taxID: { ein: { number: ein } } } } },
    });
    const entity = await entityOf(company);
    const kept = (rows) => (rows ?? []).filter((r) => !r.discarded_at);
    const [streets, eins] = [kept(entity.addresses), kept(entity.identifications)];
    if (streets.length !== 1 || eins.length !== 1) stop(`It now has ${streets.length} addresses and ${eins.length} tax numbers.`, 'second_copy');
    if (streets[0].line1 !== NEW_STREET) stop('The old address was kept.', 'old_address_kept');
  });

  await part('answers', ['draft'], '3. Its owner, answers and proof of address are saved, and only the terms are missing', async () => {
    await call(`/accounts/${company}/representatives`, {
      method: 'POST', idempotencyKey: randomUUID(),
      body: {
        name: { firstName: 'Practice', lastName: 'Owner' }, email: 'owner@example.com', phone: { number: '5125550101' }, address: ADDRESS,
        birthDate: born(1980, 4, 15), governmentID: { ssn: { full: madeUpSsn() } }, responsibilities: { isOwner: true, isController: true, ownershipPercentage: 100, jobTitle: 'CEO' },
      },
    });
    await call(`/accounts/${company}/underwriting`, {
      method: 'POST', body: Object.fromEntries(['sendFunds', 'collectFunds'].map((side) => [side, { ach: { estimatedActivity: { monthlyVolumeRange: '10k-50k' } } }])),
    });
    await call(`/accounts/${company}`, {
      method: 'PATCH', body: { profile: { business: { industry: 'naics-524291', dateFormed: '2015-03-02', intendedUse: 'Insurance companies pay it, and it pays contractors and homeowners.' } } },
    });
    await call(`/accounts/${company}/files`, { method: 'POST', idempotencyKey: randomUUID(), formData: practiceBill() });
    const due = await missing(company);
    if (due.join() !== 'terms_of_service') stop(`Still missing: ${due.map(word).join(', ') || 'nothing, before the terms were accepted'}.`, 'missing_list_wrong');
  });

  await part('approved', ['answers'], '4. After the terms it goes for review, and Modern Treasury approves it', async () => {
    await agree(company);
    if ((await entityOf(company)).status === 'draft') stop('It was not sent for review.', 'not_submitted');
    await until('the company to be approved', () => stateOf(company), (s) => s === 'verified', word);
    if (!await enabled(company)) stop('Approved, but nothing is turned on.', 'not_enabled');
  });

  await part('locked', ['approved'], '5. Its details can no longer be changed from ChecksOps', () => refused(
    'A change after review', call(`/accounts/${company}`, { method: 'PATCH', body: { profile: { business: { legalBusinessName: 'Other Name LLC' } } } }), 409,
  ));

  await part('wallet', ['approved'], '6. The approved company gets its own wallet, holding $0.00', async () => {
    try {
      await call(`/accounts/${company}/wallets`, { method: 'POST', body: { name: 'Operating wallet' } });
    } catch (error) {
      // 409: made, and still opening. The app looks again on the next refresh; so does the wait below.
      if (!(error instanceof MoovError) || error.status !== 409) throw error;
    }
    const wallets = await until('the wallet to open', () => call(`/accounts/${company}/wallets`), (w) => w.length > 0, (w) => String(w?.length));
    if (wallets.length !== 1 || wallets[0].availableBalance.value !== 0) stop('The wallet or its balance is wrong.', 'wallet_mismatch');
  });

  // ---------------------------------------------------------------- payees
  const payee = async (lastName, birthDate, ssn = madeUpSsn()) => {
    const id = randomUUID();
    const { accountID } = await call('/accounts', {
      method: 'POST', idempotencyKey: randomUUID(),
      body: {
        accountType: 'individual', foreignID: id, metadata: { checksops_recipient_id: id, checksops_tenant_id: tenantId },
        profile: { individual: { name: { firstName: 'Practice', lastName }, email: 'payee@example.com' } },
      },
    });
    await agree(accountID);
    if ((await entityOf(accountID)).status !== 'draft') stop('A payee went for review before giving any details.', 'submitted_too_early');
    await call(`/accounts/${accountID}`, {
      method: 'PATCH',
      body: { profile: { individual: { name: { firstName: 'Practice', lastName }, email: 'payee@example.com', phone: { number: '5125550102' }, address: ADDRESS, birthDate, governmentID: { ssn: { full: ssn } } } } },
    });
    const { status } = await entityOf(accountID);
    if (status === 'draft') stop(`The payee was not sent for review. Missing: ${(await missing(accountID)).map(word).join(', ')}.`, 'not_submitted');
    return accountID;
  };

  const payeeSsn = madeUpSsn();
  await part('payee', [], '7. A made-up payee gives terms and details, is checked, and is approved', async () => {
    const id = await payee('Payee', born(1985, 6, 1), payeeSsn);
    await until('the payee to be approved', () => stateOf(id), (s) => s === 'verified', word);
    if (!await enabled(id)) stop('Approved, but cannot be paid.', 'not_enabled');
    return id;
  });
  await part('twice', ['payee'], '8. A second payee with the same number is refused, and the answer names the number', async () => {
    const error = await refused('The same number on two payees', payee('Second', born(1985, 6, 1), payeeSsn), 422);
    if (error.message !== TAX_NUMBER_REFUSED || error.body?.individual?.ssn !== TAX_NUMBER_REFUSED) stop('It was refused for another reason.', 'refused_for_another_reason');
    refusedField = null;
  });
  await part('paused', ['payee'], '9. An approved payee who is paused later can no longer be paid', async () => {
    await simulate(results.payee, 'suspended');
    await until('the pause', () => call(`/accounts/${results.payee}`), (a) => Boolean(a.disabledOn), (a) => word(a?.verification?.verificationStatus));
    if (await enabled(results.payee)) stop('A paused payee can still be paid.', 'still_enabled');
  });
  await part('denied', [], '10. A payee who is waiting cannot be paid, and a denied one cannot either', async () => {
    // Their practice birth date for "keep this person waiting".
    const id = await payee('Denied', born(1900, 1, 1));
    if (await stateOf(id) !== 'pending' || await enabled(id)) stop('The payee is not waiting.', 'not_waiting');
    await simulate(id, 'denied');
    await until('the denial', () => stateOf(id), (s) => s === 'failed', word);
    if (await enabled(id)) stop('A denied payee can be paid.', 'still_enabled');
  });

  // ---------------------------------------------------------------- invoices, for a company that is already approved
  await part('invoice', [], '11. An invoice is drafted once, for the right amount, with no pay link yet', async () => {
    const { accountId } = await open('ChecksOps practice invoicing', legalEntityId);
    // example.com is kept for documents and has no mailboxes, so the email reaches nobody.
    const customer = await call('/accounts', {
      method: 'POST', idempotencyKey: randomUUID(),
      body: { accountType: 'individual', profile: { individual: { name: { firstName: 'Practice', lastName: 'Customer' }, email: 'customer@example.com' } } },
    });
    const key = randomUUID();
    const create = () => call(`/accounts/${accountId}/invoices`, {
      method: 'POST', idempotencyKey: key,
      body: {
        customerAccountID: customer.accountID, description: 'Practice invoice. Do not pay.', dueDate: new Date(Date.now() + 30 * 86_400_000).toISOString(),
        lineItems: { items: [{ name: 'Practice item', quantity: 3, basePrice: { currency: 'USD', valueDecimal: '100.10' } }, { name: 'Second item', quantity: 1, basePrice: { currency: 'USD', valueDecimal: '19.99' } }] },
      },
    });
    const [first, again] = [await create(), await create()];
    const path = `/accounts/${accountId}/invoices/${first.invoiceID}`;
    const listed = await until('the invoice in the list', () => call(`/accounts/${accountId}/invoices`), (rows) => rows.length > 0, (rows) => String(rows?.length));
    if (again.invoiceID !== first.invoiceID || listed.length !== 1) stop(`The same invoice was made ${listed.length} times.`, 'made_twice');
    const read = await until('its total', () => call(path), (i) => i.totalAmount.valueDecimal === '320.29' && i.lineItems.items.length === 2, (i) => i?.totalAmount?.valueDecimal);
    if (read.status !== 'draft' || read.paymentLinkURL !== null) stop('The draft is not a plain draft.', 'draft_wrong');
    return { path };
  });
  await part('sent', ['invoice'], '12. It is sent, asks for the full amount, and has a pay link', async () => {
    await call(results.invoice.path, { method: 'PATCH', body: { status: 'unpaid' }, idempotencyKey: randomUUID() });
    const sent = await until('the pay link', () => call(results.invoice.path), (i) => i.status === 'unpaid' && /^https:\/\//.test(i.paymentLinkURL ?? ''), (i) => word(i?.status));
    if (sent.paidAmount.valueDecimal !== '0.00') stop('It already shows a payment.', 'paid_amount_wrong');
  });
  await part('canceled', ['sent'], '13. It is canceled, and cannot be sent again', async () => {
    await call(results.invoice.path, { method: 'DELETE' });
    await until('the cancel', () => call(results.invoice.path), (i) => i.status === 'canceled', (i) => word(i?.status));
    await refused('Sending a canceled invoice', call(results.invoice.path, { method: 'PATCH', body: { status: 'unpaid' }, idempotencyKey: randomUUID() }), 422);
  });
  return Object.values(results).every(Boolean);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  await runFromStdin('modern-treasury-sandbox-signup-check.mjs', async (client) => {
    const passed = await runSignupCheck({ client, legalEntityId: SANDBOX.legalEntityId, connectionId: SANDBOX.connectionId });
    console.log(passed ? 'Finished. Every part passed.' : 'Finished. Not every part passed.');
    return passed;
  });
}
