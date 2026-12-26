/**
 * The plug: Modern Treasury behind the Moov interface.
 *
 * Every Moov call in ChecksOps goes through moovFetch (../parity/moov-client.mjs), which already takes
 * a replaceable `fetchImpl`. This file is such a `fetchImpl`: it receives the request ChecksOps would
 * have sent to Moov, does the same job at Modern Treasury, and answers in Moov's own format. The send,
 * payroll, add-funds, transfer-to-bank and balance code runs on it unchanged.
 *
 *   Moov                         Modern Treasury
 *   account                      counterparty (external_id = Moov's foreignID)
 *   wallet                       internal account, tagged checksops_tenant_id
 *   bank account                 external account of that counterparty
 *   payment method               a name built from the account it stands for (see METHOD_RE)
 *   transfer                     payment order
 *   invoice                      invoice (invoices.mjs)
 *   ChecksOps' monthly fee       payment order: the company's bank -> ChecksOps' own account
 *   automatic sweep              settings on the wallet's account, run by ChecksOps (sweeps.mjs)
 *   ChecksOps' own account       the internal account `platformWalletId`, which is both its account and its wallet
 *   fee plan                     none: Modern Treasury bills ChecksOps, never its companies
 *   business or payee identity    legal entity and its associations (business-signup.mjs)
 *
 * Not connected: nothing imports this file, and client.mjs refuses to run outside staging.
 *
 * What differs from Moov, on purpose:
 * - Bank -> recipient in one step does not exist here. With `bankPulls: false` (use it for sends and
 *   payroll) no pull method is offered, so ChecksOps refuses a short send before any part goes out.
 *   A transfer that asks for it anyway is refused.
 * - A bank is verified with two small deposit amounts, not Moov's 4-digit code.
 * - Anything not listed in ROUTES answers 422 not_supported_by_modern_treasury. It is never skipped quietly.
 */
import { randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import { MERCHANT_CAPABILITIES, RECIPIENT_CAPABILITIES } from '../parity/moov-capabilities.mjs';
import { idempotencyUuid } from '../parity/moov-client.mjs';
import { paymentProvider } from '../payment-provider.mjs';
import {
  INDUSTRIES, TAX_NUMBER_REFUSED, businessFields, documentFields, expectedVolume, missingForReview, moovCapabilities, moovRepresentative, moovSignupState,
  personFields, refusedTaxNumber, representativeFields, samePerson,
} from './business-signup.mjs';
import { ModernTreasuryError, isId } from './client.mjs';
import { buildInvoice, centsOf, moovInvoice } from './invoices.mjs';
import {
  availableCents, balanceCents, buildBankPull, buildBookTransfer, buildCustomerAccount, buildPayout, normalizePaymentStatus,
} from './requests.mjs';
import { SWEEP_KEY, moovSweep, readSweep, sweepOrders } from './sweeps.mjs';

export const ADAPTER_HOST = 'https://api.moov.io';
const TERMS_TOKEN = 'modern-treasury-terms';
/** The kinds tenant-billing-engine.mjs and tenant-collection-v2.mjs send. */
const FEE_KINDS = new Set(['monthly_subscription', 'billing_verification']);
const FEE_TAGS = ['checksops_kind', 'checksops_leg', 'checksops_payment_id', 'checksops_period', 'checksops_verification_id', 'collection_contract'];
const ANSWERS_KEY = 'checksops_underwriting';

/** ChecksOps status -> the Moov word normalizeTransferStatus maps back to that same status. */
const MOOV_STATUS = Object.freeze({
  submitted: 'created', pending: 'pending', processing: 'processing', completed: 'completed', returned: 'reversed', failed: 'failed', canceled: 'canceled',
});

const METHOD_KINDS = Object.freeze({
  wallet: 'moov-wallet', pull: 'ach-debit-fund', std: 'ach-credit-standard', sameday: 'ach-credit-same-day',
});
const METHOD_RE = /^mt-(wallet|pull|std|sameday)-([0-9a-f-]{36})$/;
const methodId = (kind, id) => `mt-${kind}-${id}`;
function parseMethod(value) {
  const match = METHOD_RE.exec(String(value ?? ''));
  return match && isId(match[2]) ? { kind: match[1], id: match[2] } : null;
}

class Refusal extends Error {
  constructor(status, code, fields = {}) { super(code); this.status = status; this.code = code; this.fields = fields; }
}
const refuse = (status, code) => { throw new Refusal(status, code); };
const notFound = () => refuse(404, 'not_found');

const live = (object) => Boolean(object) && !object.discarded_at;
const isTenant = (party) => isId(party?.external_id) && party.metadata?.checksops_tenant_id === party.external_id
  && !party.metadata?.checksops_recipient_id;
const isPayee = (party) => isId(party?.external_id) && party.metadata?.checksops_recipient_id === party.external_id;
const activeDetail = (rows) => (rows ?? []).find((d) => d && !d.discarded_at) ?? null;

const moovAccount = (party) => ({
  accountID: party.id,
  foreignID: party.external_id,
  displayName: party.name,
  metadata: party.metadata ?? {},
  createdOn: party.created_at,
  ...(party.discarded_at ? { closedOn: party.discarded_at } : {}),
});

const BANK_STATUS = Object.freeze({ verified: 'verified', pending_verification: 'pending', unverified: 'new' });
const moovBank = (bank) => ({
  bankAccountID: bank.id,
  status: BANK_STATUS[bank.verification_status] ?? 'new',
  bankName: activeDetail(bank.routing_details)?.bank_name ?? null,
  routingNumber: activeDetail(bank.routing_details)?.routing_number ?? null,
  lastFourAccountNumber: String(activeDetail(bank.account_details)?.account_number_safe ?? '').slice(-4) || null,
  holderName: bank.party_name,
  holderType: bank.party_type,
  bankAccountType: bank.account_type,
});

function moovTransfer(order) {
  const pull = order.direction === 'debit';
  const book = order.type === 'book';
  const bankSide = book
    ? { paymentMethodID: methodId('wallet', order.receiving_account_id) }
    : { paymentMethodID: methodId(pull ? 'pull' : (order.priority === 'high' ? 'sameday' : 'std'), order.receiving_account_id) };
  if (!book && order.current_return) {
    const { code, reason } = order.current_return;
    // C codes are corrections (the bank details changed), not returns.
    bankSide.achDetails = /^C/.test(String(code))
      ? { status: 'corrected', correction: { code, reason } }
      : { status: 'returned', return: { code, reason } };
  }
  const walletSide = { paymentMethodID: methodId('wallet', order.originating_account_id) };
  const status = MOOV_STATUS[normalizePaymentStatus(order.status)];
  return {
    transferID: order.id,
    status,
    createdOn: order.created_at,
    ...(status === 'completed' ? { completedOn: order.updated_at } : {}),
    amount: { currency: 'USD', value: order.amount },
    source: pull ? bankSide : walletSide,
    destination: pull ? walletSide : bankSide,
    metadata: order.metadata ?? {},
    ...(status === 'failed' && order.vendor_failure_reason ? { failureReason: String(order.vendor_failure_reason).slice(0, 200) } : {}),
  };
}

/**
 * @param client     createModernTreasuryClient(...)
 * @param bankPulls  offer the linked bank as a source. True for adding funds; false for sends and payroll.
 * @param connectionId, verificationAccountId  used only when a wallet is opened or a bank is verified
 * @param platformWalletId  ChecksOps' own account, the only place a company's monthly fee may go. Without it no fee is pulled.
 * @param sweepsRun  true only once a daily job calls runDailySweep. Until then a sweep cannot be turned on: it would
 *                   say "on" and move nothing.
 * @param termsShown  true only once the ChecksOps screen shows Modern Treasury's own terms. Until then no
 *                    acceptance is recorded: agreeing to Moov's terms is not agreeing to theirs.
 */
export function createMoovAdapter({ client, bankPulls, connectionId = null, verificationAccountId = null, platformWalletId = null, sweepsRun = false, termsShown = false }) {
  if (typeof bankPulls !== 'boolean') throw new ModernTreasuryError('bankPulls must be chosen.', { code: 'bank_pulls_required' });

  async function party(id, options) {
    if (!isId(id)) notFound();
    const found = await client.get(`/api/counterparties/${id}`, options);
    return found;
  }
  async function openParty(id, options) {
    const found = await party(id, options);
    if (!live(found)) notFound();
    return found;
  }
  const banksOf = async (id, options) => (await client.list('/api/external_accounts', { counterparty_id: id }, options))
    .filter((b) => live(b) && b.counterparty_id === id);
  async function bankOf(accountId, bankId, options) {
    if (!isId(accountId) || !isId(bankId)) notFound();
    const bank = await client.get(`/api/external_accounts/${bankId}`, options);
    if (!live(bank) || bank.counterparty_id !== accountId) notFound();
    return bank;
  }
  async function walletsOf(owner, options) {
    if (!isTenant(owner)) return [];
    const rows = await client.list('/api/internal_accounts', { 'metadata[checksops_tenant_id]': owner.external_id }, options);
    return rows.filter((a) => a.metadata?.checksops_tenant_id === owner.external_id && a.currency === 'USD' && a.status === 'active');
  }
  const walletType = (account) => (account.metadata?.checksops_wallet === 'trust' ? 'general' : 'default');
  async function moovWallet(account, options) {
    const report = await client.get(`/api/internal_accounts/${account.id}/balance_reports/latest`, options);
    const available = availableCents(report);
    // An unreported balance is an error, never zero: zero would look like an empty wallet.
    if (available === null) refuse(502, 'balance_not_reported');
    const ledger = balanceCents(report, 'current_ledger');
    return {
      walletID: account.id,
      name: account.name,
      walletType: walletType(account),
      availableBalance: { currency: 'USD', value: available },
      pendingBalance: { currency: 'USD', value: ledger === null ? 0 : Math.max(0, ledger - available) },
    };
  }

  // --- company sign-up and payee identity ---
  const documentsOf = (id, options) => client.list('/api/documents', { documentable_type: 'legal_entity', documentable_id: id }, options);
  async function entityOf(accountId, options) {
    const owner = await openParty(accountId, options);
    if (!(isTenant(owner) || isPayee(owner)) || !owner.legal_entity_id) refuse(422, 'not_supported_by_modern_treasury');
    const entity = await client.get(`/api/legal_entities/${owner.legal_entity_id}`, options);
    if (!live(entity) || entity.external_id !== owner.external_id) refuse(422, 'identity_mismatch');
    return entity;
  }
  /** Only a draft can change. ChecksOps reads "profile locked" from Moov the same way. */
  async function draftOf(accountId, options) {
    const entity = await entityOf(accountId, options);
    if (entity.status !== 'draft') refuse(409, 'profile locked');
    return entity;
  }
  /** Runs a save. A refused SSN or EIN comes back as Moov would say it, so the screens name the right box. */
  async function naming(kind, save) {
    try { return await save(); } catch (error) {
      const fields = refusedTaxNumber(error, kind);
      if (fields) throw new Refusal(422, TAX_NUMBER_REFUSED, fields);
      throw error;
    }
  }
  /**
   * Changes an identity. Its SSN or EIN has its own request at Modern Treasury, and goes first: if it is refused,
   * nothing else is saved and nothing is sent for review.
   */
  const edit = (entity, { identifications = [], ...fields }, options, kind = entity.legal_entity_type) => naming(kind, async () => {
    for (const { id_type, id_number } of identifications) {
      const held = (entity.identifications ?? []).find((i) => live(i) && i.id_type === id_type);
      await (held ? client.patch(`/api/identifications/${held.id}`, { id_number }, randomUUID(), options)
        : client.post('/api/identifications', { legal_entity_id: entity.id, id_type, id_number }, randomUUID(), options));
    }
    return Object.keys(fields).length ? client.patch(`/api/legal_entities/${entity.id}`, fields, randomUUID(), options) : entity;
  });
  const missingOf = async (entity, options) => (entity.status === 'draft' ? missingForReview(
    entity, entity.legal_entity_type === 'business' ? await documentsOf(entity.id, options) : [],
  ) : []);
  /** Sends a complete draft for review; leaves an incomplete one alone. Returns it as it now stands. */
  async function submitIfComplete(accountId, options) {
    const entity = await entityOf(accountId, options);
    const missing = await missingOf(entity, options);
    if (entity.status !== 'draft' || missing.length) return { entity, missing };
    return { entity: await edit(entity, { status: 'pending' }, options), missing };
  }
  const linkTo = (entity, personId) => (entity.legal_entity_associations ?? [])
    .find((l) => !l.discarded_at && l.child_legal_entity?.id === personId) ?? notFound();

  const capabilitiesOf = (entity, missing) => moovCapabilities(
    entity, missing, entity.metadata?.checksops_recipient_id ? RECIPIENT_CAPABILITIES : MERCHANT_CAPABILITIES,
  );

  /** An account whose holder is checked: a company, or a payee (a person or a business). */
  async function createChecked({ body, foreign, key, options }) {
    const { business, individual } = body.profile ?? {};
    const type = body.accountType;
    const details = type === 'business' ? business : (type === 'individual' ? individual : null);
    const name = type === 'business' ? business?.legalBusinessName : [individual?.name?.firstName, individual?.name?.lastName].filter(Boolean).join(' ');
    if (!details || !name) refuse(422, 'name_required');
    if (body.termsOfService) refuse(422, 'terms_must_be_accepted_separately');
    // A create that stopped half way left an identity with no account: use it, never make a second one.
    const same = (await client.list('/api/legal_entities', { external_id: foreign }, options)).filter((e) => live(e) && e.external_id === foreign);
    if (same.length > 1) refuse(409, 'identity_ambiguous');
    const entity = same[0] ?? await naming(type, async () => client.post('/api/legal_entities', {
      legal_entity_type: type, status: 'draft', external_id: foreign, metadata: body.metadata, ...(connectionId ? { connection_id: connectionId } : {}),
      ...(type === 'business' ? businessFields(business) : personFields(individual)),
    }, await idempotencyUuid(`mt-business-${key ?? foreign}`), options));
    const created = await client.post('/api/counterparties', {
      name, external_id: foreign, email: details.email ?? null, metadata: body.metadata, legal_entity_id: entity.id,
    }, key ?? await idempotencyUuid(`mt-account-${foreign}`), options);
    return [201, { ...moovAccount(created), ...moovSignupState(entity) }];
  }

  async function updateAccount({ ids: [id], body, headers, options }) {
    if (body?.termsOfService) {
      if (!termsShown || body.termsOfService.token !== TERMS_TOKEN) refuse(422, 'terms_not_shown');
      const ip = headers.get('x-forwarded-for');
      if (!isIP(String(ip ?? ''))) refuse(422, 'terms_need_an_ip_address');
      const entity = await draftOf(id, options);
      await edit(entity, { terms_of_use: { accepted_at: new Date().toISOString(), ip_address: ip } }, options);
      return [200, moovSignupState((await submitIfComplete(id, options)).entity)];
    }
    const { business, individual } = body?.profile ?? {};
    if (individual) {
      const held = await entityOf(id, options);
      if (held.legal_entity_type !== 'individual') refuse(422, 'not_an_individual');
      const fields = personFields(individual);
      // A payee whose first try was sent but not saved here sends the same details again: that is done, not locked.
      if (held.status !== 'draft' && samePerson(held, fields)) return [200, { accountID: id, ...moovSignupState(held) }];
      if (held.status !== 'draft') refuse(409, 'profile locked');
      await edit(held, fields, options);
      return [200, { accountID: id, ...moovSignupState((await submitIfComplete(id, options)).entity) }];
    }
    if (!business) refuse(422, 'not_supported_by_modern_treasury');
    const entity = await draftOf(id, options);
    if (entity.legal_entity_type !== 'business') refuse(422, 'not_a_business');
    const { ownersProvided, ...profile } = business;
    if (Object.keys(profile).length) await edit(entity, businessFields(profile), options);
    // The last step of a payee business. A company is also sent from here if nothing is missing.
    if (ownersProvided) return [200, { accountID: id, ...moovSignupState((await submitIfComplete(id, options)).entity) }];
    return [200, { accountID: id, ...moovSignupState(entity) }];
  }

  async function createTransfer({ body, key, options }) {
    if (!isId(key)) refuse(422, 'idempotency_key_required');
    const from = parseMethod(body?.source?.paymentMethodID);
    const to = parseMethod(body?.destination?.paymentMethodID);
    const amountCents = body?.amount?.value;
    const tenantId = body?.metadata?.checksops_tenant_id;
    if (!from || !to) refuse(422, 'unknown_payment_method');
    if (body?.amount?.currency !== 'USD' || !isId(tenantId)) refuse(422, 'invalid_transfer');

    /** The paying organization's own account. The code above already checks this; money code checks twice. */
    const ownWallet = async (id) => {
      const account = await client.get(`/api/internal_accounts/${id}`, options);
      if (account.metadata?.checksops_tenant_id !== tenantId || account.status !== 'active' || account.currency !== 'USD') refuse(422, 'wallet_not_owned');
      return account;
    };
    const verifiedBank = async (id) => {
      const bank = await client.get(`/api/external_accounts/${id}`, options);
      if (!live(bank) || bank.verification_status !== 'verified') refuse(422, 'bank_not_verified');
      return bank;
    };

    let order;
    if (from.kind === 'wallet' && (to.kind === 'std' || to.kind === 'sameday')) {
      const [, bank] = await Promise.all([ownWallet(from.id), verifiedBank(to.id)]);
      order = buildPayout({
        transferId: key, tenantId, fromAccountId: from.id, toExternalAccountId: bank.id, amountCents,
        recipientType: bank.party_type, speed: to.kind === 'sameday' ? 'same_day' : 'next_day',
      });
    } else if (from.kind === 'wallet' && to.kind === 'wallet') {
      const [, target] = await Promise.all([ownWallet(from.id), client.get(`/api/internal_accounts/${to.id}`, options)]);
      // Only a ChecksOps organization's own account can receive; never one of the platform's other accounts.
      if (!isId(target.metadata?.checksops_tenant_id) || target.status !== 'active' || target.currency !== 'USD') refuse(422, 'recipient_wallet_not_ready');
      order = buildBookTransfer({ transferId: key, tenantId, fromAccountId: from.id, toAccountId: to.id, amountCents });
    } else if (from.kind === 'pull' && to.kind === 'wallet') {
      if (!bankPulls) refuse(422, 'bank_pull_not_allowed');
      const fee = isId(platformWalletId) && to.id === platformWalletId;
      if (fee && !FEE_KINDS.has(body.metadata?.checksops_kind)) refuse(422, 'not_a_fee');
      const [, bank] = await Promise.all([fee ? null : ownWallet(to.id), verifiedBank(from.id)]);
      const owner = await openParty(bank.counterparty_id, options);
      if (!isTenant(owner) || owner.external_id !== tenantId) refuse(422, 'bank_not_owned');
      order = buildBankPull({
        transferId: key, tenantId, toAccountId: to.id, fromExternalAccountId: bank.id, amountCents, holderType: bank.party_type,
      });
      if (fee) {
        for (const name of FEE_TAGS) if (body.metadata[name] !== undefined) order.metadata[name] = String(body.metadata[name]);
      }
    } else {
      refuse(422, 'bank_to_recipient_not_supported');
    }
    // Modern Treasury remembers a key for 24 hours only. After that the same request would pay again, so the payment
    // already made for this ChecksOps row is looked up first, however old it is.
    const made = (await client.list('/api/payment_orders', { external_id: key }, options)).filter((o) => o.external_id === key);
    if (made.length) {
      const same = made.length === 1 && ['type', 'direction', 'amount', 'originating_account_id', 'receiving_account_id'].every((k) => made[0][k] === order[k]);
      // Not clear what was paid: 409 reads as unknown, so a person checks and nothing more is sent.
      if (!same) refuse(409, 'unknown_payment_already_exists');
      return [200, moovTransfer(made[0])];
    }
    return [201, moovTransfer(await client.post('/api/payment_orders', order, key, options))];
  }

  // --- invoices ---
  async function invoiceOwner(accountId, options) {
    const owner = await openParty(accountId, options);
    return isTenant(owner) ? owner : refuse(422, 'not_an_organization');
  }
  /** One company never sees another's invoice, even with its id. */
  async function invoiceOf(accountId, invoiceId, options) {
    if (!isId(invoiceId)) notFound();
    const owner = await invoiceOwner(accountId, options);
    const invoice = await client.get(`/api/invoices/${invoiceId}`, options);
    return invoice.metadata?.checksops_tenant_id === owner.external_id ? invoice : notFound();
  }

  // --- wallet history and sweeps ---
  async function ownedWallet(accountId, walletId, options) {
    return (await walletsOf(await openParty(accountId, options), options)).find((a) => a.id === walletId) ?? notFound();
  }
  /**
   * Newest first. Modern Treasury gives no balance per line, so it is worked back from today's: each settled line's
   * balance is the one after it, less what it moved. A line not settled yet has not changed the balance.
   */
  async function walletHistory(account, count, options) {
    const [rows, report] = await Promise.all([
      client.newest('/api/transactions', { internal_account_id: account.id }, count, options),
      client.get(`/api/internal_accounts/${account.id}/balance_reports/latest`, options),
    ]);
    const time = (t) => Date.parse(t.as_of_time && t.as_of_date ? `${t.as_of_date}T${t.as_of_time}Z` : t.as_of_date ?? t.created_at) || Date.parse(t.created_at);
    let balance = balanceCents(report, 'current_ledger');
    return rows.filter((t) => live(t) && t.internal_account_id === account.id)
      .sort((a, b) => time(b) - time(a) || Date.parse(b.created_at) - Date.parse(a.created_at))
      .map((t) => {
        const amount = t.direction === 'debit' ? -t.amount : t.amount;
        const line = {
          walletTransactionID: t.id,
          walletID: account.id,
          transactionType: `${t.type}-${t.direction}`,
          status: t.posted ? 'completed' : 'pending',
          grossAmount: amount,
          netAmount: amount,
          fee: 0,
          ...(balance === null ? {} : { availableBalance: balance }),
          createdOn: t.created_at,
          completedOn: t.posted ? t.updated_at : null,
          memo: t.vendor_description ?? null,
        };
        if (t.posted && balance !== null) balance -= amount;
        return line;
      });
  }
  const countOf = (query) => Math.min(Number.parseInt(query.get('count'), 10) || 25, 100);

  async function moovSweepConfig(account, banks) {
    const sweep = readSweep(account);
    if (!sweep) return null;
    const bank = banks.find((b) => b.id === sweep.bankId);
    const method = (kind) => ({ paymentMethodID: methodId(kind, sweep.bankId), paymentMethodType: METHOD_KINDS[kind], ...(bank ? { bankAccount: moovBank(bank) } : {}) });
    return {
      sweepConfigID: account.id,
      walletID: account.id,
      // Never "on" while nothing runs it.
      status: sweepsRun ? sweep.status : 'disabled',
      minimumBalance: (sweep.keepCents / 100).toFixed(2),
      pushPaymentMethod: method(sweep.speed === 'same_day' ? 'sameday' : 'std'),
      pullPaymentMethod: method('pull'),
      statementDescriptor: sweep.descriptor ?? null,
      createdOn: sweep.createdOn,
      updatedOn: sweep.updatedOn,
    };
  }
  async function saveSweep(accountId, account, body, options) {
    const old = readSweep(account);
    const next = { ...(old ?? { status: 'enabled', keepCents: 0, createdOn: new Date().toISOString() }), updatedOn: new Date().toISOString() };
    if (body.status !== undefined) next.status = ['enabled', 'disabled'].includes(body.status) ? body.status : refuse(422, 'invalid_status');
    if (body.minimumBalance !== undefined) next.keepCents = centsOf({ valueDecimal: body.minimumBalance });
    if (body.statementDescriptor !== undefined) {
      if (String(body.statementDescriptor).length > 10) refuse(422, 'The statement description can be at most 10 characters.');
      next.descriptor = body.statementDescriptor || undefined;
    }
    const push = body.pushPaymentMethodID === undefined ? null : parseMethod(body.pushPaymentMethodID);
    if (body.pushPaymentMethodID !== undefined) {
      if (!push || !['std', 'sameday'].includes(push.kind)) refuse(422, 'unknown_payment_method');
      Object.assign(next, { bankId: push.id, speed: push.kind === 'sameday' ? 'same_day' : 'next_day' });
    }
    if (body.pullPaymentMethodID !== undefined) {
      const pull = parseMethod(body.pullPaymentMethodID);
      if (pull?.kind !== 'pull' || pull.id !== next.bankId) refuse(422, 'sweep_must_use_one_bank');
    }
    if (!next.bankId) refuse(422, 'bank_required');
    if (next.status === 'enabled') {
      if (!sweepsRun) refuse(422, 'Automatic payouts are not available yet.');
      if ((await bankOf(accountId, next.bankId, options)).verification_status !== 'verified') refuse(422, 'bank_not_verified');
    }
    return client.patch(`/api/internal_accounts/${account.id}`, { metadata: { ...account.metadata, [SWEEP_KEY]: JSON.stringify(next) } }, randomUUID(), options);
  }
  async function sweepWallet(accountId, walletId, options) {
    const account = await ownedWallet(accountId, walletId, options);
    // Trust money belongs to other people. It is never moved by itself.
    return walletType(account) === 'default' ? account : refuse(422, 'trust_wallet_cannot_sweep');
  }

  /** ChecksOps' own account, for the owner's Platform Finance screens. Read only; any other request falls to ROUTES. */
  const platform = (options) => client.get(`/api/internal_accounts/${platformWalletId}`, options);
  const platformEntity = (account, options) => (account.legal_entity_id ? client.get(`/api/legal_entities/${account.legal_entity_id}`, options) : null);
  const PLATFORM_ROUTES = {
    '': async ({ options }) => {
      const account = await platform(options);
      const entity = await platformEntity(account, options);
      return { accountID: account.id, displayName: entity?.business_name ?? account.name, accountType: 'business', verificationStatus: entity ? moovSignupState(entity).verification.verificationStatus : null };
    },
    '/capabilities': async ({ options }) => {
      const entity = await platformEntity(await platform(options), options);
      return entity ? moovCapabilities(entity) : [];
    },
    '/wallets': async ({ options }) => [await moovWallet(await platform(options), options)],
    // This plug cannot link an outside bank to ChecksOps' own account, so there is none to show.
    '/bank-accounts': async () => [],
    '/payment-methods': async ({ options }) => {
      const account = await platform(options);
      return [{ paymentMethodID: methodId('wallet', account.id), paymentMethodType: METHOD_KINDS.wallet, wallet: { walletID: account.id, walletType: 'default' } }];
    },
    [`/wallets/${platformWalletId}/transactions`]: async ({ query, options }) => walletHistory(await platform(options), countOf(query), options),
  };

  const ROUTES = [
    ['GET', /^\/accounts$/, async ({ query, options }) => {
      const foreign = query.get('foreignID');
      if (!foreign) refuse(422, 'foreign_id_required');
      const rows = await client.list('/api/counterparties', { external_id: foreign }, options);
      return [200, rows.filter((p) => live(p) && p.external_id === foreign).map(moovAccount)];
    }],
    ['POST', /^\/accounts$/, async ({ body, key, options }) => {
      const foreign = body?.foreignID;
      // Someone who is only sent an invoice: no wallet, no checks, no terms. ChecksOps gives no foreignID for them.
      if (foreign === undefined && isId(key)) {
        const { business, individual } = body?.profile ?? {};
        const name = business?.legalBusinessName ?? [individual?.name?.firstName, individual?.name?.lastName].filter(Boolean).join(' ');
        const email = business?.email ?? individual?.email;
        if (!name || !email) refuse(422, 'name_and_email_required');
        return [201, moovAccount(await client.post('/api/counterparties', { name, email, metadata: { checksops_invoice_customer: 'true' } }, key, options))];
      }
      if (!isId(foreign)) refuse(422, 'foreign_id_required');
      const holder = { external_id: foreign, metadata: body.metadata };
      const same = await client.list('/api/counterparties', { external_id: foreign }, options);
      if (same.some((p) => live(p) && p.external_id === foreign)) refuse(409, 'account_exists');
      if (isTenant(holder) || isPayee(holder)) return createChecked({ body, foreign, key, options });
      const person = body.profile?.individual;
      const name = body.profile?.business?.legalBusinessName
        ?? [person?.name?.firstName, person?.name?.lastName].filter(Boolean).join(' ');
      if (!name) refuse(422, 'name_required');
      const created = await client.post('/api/counterparties', {
        name, external_id: foreign, email: body.profile?.business?.email ?? person?.email ?? null, metadata: body.metadata ?? {},
      }, key ?? await idempotencyUuid(`mt-account-${foreign}`), options);
      return [201, moovAccount(created)];
    }],
    ['GET', /^\/accounts\/([^/]+)$/, async ({ ids: [id], options }) => {
      const found = await party(id, options);
      const signup = live(found) && (isTenant(found) || isPayee(found)) && found.legal_entity_id ? moovSignupState(await entityOf(id, options)) : {};
      return [200, { ...moovAccount(found), ...signup }];
    }],
    ['PATCH', /^\/accounts\/([^/]+)$/, updateAccount],
    // ChecksOps disconnects payees only. A company's account is never removed from here.
    ['DELETE', /^\/accounts\/([^/]+)$/, async ({ ids: [id], options }) => {
      if (!isPayee(await openParty(id, options))) refuse(422, 'only_a_payee_can_be_disconnected');
      await client.remove(`/api/counterparties/${id}`, randomUUID(), options);
      return [204, null];
    }],
    ['GET', /^\/industries$/, async () => [200, { industries: INDUSTRIES }]],
    // Moov makes a one-time token for its terms. Here it only says "the ChecksOps screen asked".
    ['GET', /^\/tos-token$/, async () => (termsShown ? [200, { token: TERMS_TOKEN }] : refuse(422, 'terms_not_shown'))],

    ['GET', /^\/accounts\/([^/]+)\/capabilities$/, async ({ ids: [id], options }) => {
      const entity = await entityOf(id, options);
      return [200, capabilitiesOf(entity, await missingOf(entity, options))];
    }],
    // ChecksOps asks for capabilities last, after the business and its people are saved.
    ['POST', /^\/accounts\/([^/]+)\/capabilities$/, async ({ ids: [id], options }) => {
      const { entity, missing } = await submitIfComplete(id, options);
      return [200, capabilitiesOf(entity, missing)];
    }],
    ['GET', /^\/accounts\/([^/]+)\/representatives$/, async ({ ids: [id], options }) => {
      const entity = await entityOf(id, options);
      return [200, (entity.legal_entity_associations ?? []).filter((l) => !l.discarded_at).map(moovRepresentative)];
    }],
    ['POST', /^\/accounts\/([^/]+)\/representatives$/, async ({ ids: [id], body, key, options }) => {
      const entity = await draftOf(id, options);
      const { person, link } = representativeFields(body);
      const saved = await naming('representative', () => client.post('/api/legal_entity_associations', {
        parent_legal_entity_id: entity.id, ...link, child_legal_entity: { legal_entity_type: 'individual', ...person },
      }, key ?? randomUUID(), options));
      return [201, moovRepresentative(saved)];
    }],
    ['PATCH', /^\/accounts\/([^/]+)\/representatives\/([^/]+)$/, async ({ ids: [id, personId], body, options }) => {
      const entity = await draftOf(id, options);
      const old = linkTo(entity, personId);
      const { person, link } = representativeFields(body);
      await edit(await client.get(`/api/legal_entities/${personId}`, options), person, options, 'representative');
      const same = JSON.stringify([[...old.relationship_types].sort(), old.ownership_percentage ?? null, old.title ?? null])
        === JSON.stringify([[...link.relationship_types].sort(), link.ownership_percentage ?? null, link.title ?? null]);
      if (same) return [200, moovRepresentative(old)];
      // A link cannot be edited. The new one is made first, so a failure never leaves the person off the company.
      const next = await client.post('/api/legal_entity_associations', {
        parent_legal_entity_id: entity.id, ...link, child_legal_entity_id: personId,
      }, randomUUID(), options);
      await client.remove(`/api/legal_entity_associations/${old.id}`, randomUUID(), options);
      return [200, moovRepresentative(next)];
    }],
    ['DELETE', /^\/accounts\/([^/]+)\/representatives\/([^/]+)$/, async ({ ids: [id, personId], options }) => {
      const entity = await draftOf(id, options);
      await client.remove(`/api/legal_entity_associations/${linkTo(entity, personId).id}`, randomUUID(), options);
      return [204, null];
    }],
    ['POST', /^\/accounts\/([^/]+)\/files$/, async ({ ids: [id], form, key, options }) => {
      const file = form?.get('file');
      if (!file || typeof file === 'string') refuse(422, 'file_required');
      const entity = await entityOf(id, options);
      const { representativeId, documentType } = documentFields(form);
      if (representativeId) linkTo(entity, representativeId);
      const upload = new FormData();
      upload.append('file', file, file.name);
      upload.append('document_type', documentType);
      upload.append('documentable_type', 'legal_entity');
      upload.append('documentable_id', representativeId ?? entity.id);
      const saved = await client.upload('/api/documents', upload, key ?? randomUUID(), options);
      if (entity.status === 'draft') await submitIfComplete(id, options);
      return [201, { fileID: saved.id, fileStatus: 'pending' }];
    }],
    ['GET', /^\/accounts\/([^/]+)\/underwriting$/, async ({ ids: [id], options }) => {
      const entity = await entityOf(id, options);
      return entity.metadata?.[ANSWERS_KEY] ? [200, JSON.parse(entity.metadata[ANSWERS_KEY])] : notFound();
    }],
    ['POST', /^\/accounts\/([^/]+)\/underwriting$/, async ({ ids: [id], body, options }) => {
      const entity = await draftOf(id, options);
      await edit(entity, {
        expected_activity_volume: expectedVolume(body), metadata: { ...entity.metadata, [ANSWERS_KEY]: JSON.stringify(body) },
      }, options);
      await submitIfComplete(id, options);
      return [200, body];
    }],

    ['GET', /^\/accounts\/([^/]+)\/wallets$/, async ({ ids: [id], options }) => {
      const accounts = await walletsOf(await openParty(id, options), options);
      return [200, await Promise.all(accounts.map((a) => moovWallet(a, options)))];
    }],
    ['GET', /^\/accounts\/([^/]+)\/wallets\/([^/]+)$/, async ({ ids: [id, walletId], options }) => {
      const account = (await walletsOf(await openParty(id, options), options)).find((a) => a.id === walletId);
      return [200, await moovWallet(account ?? notFound(), options)];
    }],
    ['GET', /^\/accounts\/([^/]+)\/wallets\/([^/]+)\/transactions$/, async ({ ids: [id, walletId], query, options }) => (
      [200, await walletHistory(await ownedWallet(id, walletId, options), countOf(query), options)])],
    ['GET', /^\/accounts\/([^/]+)\/wallets\/([^/]+)\/sweeps$/, async ({ ids: [id, walletId], query, options }) => {
      await ownedWallet(id, walletId, options);
      return [200, (await sweepOrders(client, walletId, new Date(), options)).slice(0, countOf(query)).map(moovSweep)];
    }],
    ['GET', /^\/accounts\/([^/]+)\/sweep-configs$/, async ({ ids: [id], options }) => {
      const [wallets, banks] = await Promise.all([openParty(id, options).then((owner) => walletsOf(owner, options)), banksOf(id, options)]);
      return [200, (await Promise.all(wallets.map((w) => moovSweepConfig(w, banks)))).filter(Boolean)];
    }],
    ['POST', /^\/accounts\/([^/]+)\/sweep-configs$/, async ({ ids: [id], body, options }) => {
      const account = await sweepWallet(id, body?.walletID, options);
      if (readSweep(account)) refuse(409, 'sweep_exists');
      return [201, await moovSweepConfig(await saveSweep(id, account, body, options), await banksOf(id, options))];
    }],
    ['PATCH', /^\/accounts\/([^/]+)\/sweep-configs\/([^/]+)$/, async ({ ids: [id, walletId], body, options }) => {
      const account = await sweepWallet(id, walletId, options);
      if (!readSweep(account)) notFound();
      return [200, await moovSweepConfig(await saveSweep(id, account, body ?? {}, options), await banksOf(id, options))];
    }],
    ['POST', /^\/accounts\/([^/]+)\/wallets$/, async ({ ids: [id], body, options }) => {
      const owner = await openParty(id, options);
      if (!isTenant(owner)) refuse(422, 'wallet_owner_not_an_organization');
      if (!owner.legal_entity_id || (await entityOf(id, options)).status !== 'active') refuse(422, 'business_not_approved');
      const trust = /trust/i.test(String(body?.name ?? ''));
      const request = buildCustomerAccount({ tenantId: owner.external_id, legalEntityId: owner.legal_entity_id, connectionId, name: body?.name });
      if (trust) {
        request.external_id += '-trust';
        request.metadata.checksops_wallet = 'trust';
      }
      // Moov's caller sends no key here. A fixed one, so two refreshes at once cannot open two accounts.
      const account = await client.post('/api/internal_accounts', request, await idempotencyUuid(`mt-${request.external_id}`), options);
      if (account.status !== 'active') refuse(409, 'wallet_opening');
      return [201, await moovWallet(account, options)];
    }],

    ['GET', /^\/accounts\/([^/]+)\/payment-methods$/, async ({ ids: [id], options }) => {
      const owner = await openParty(id, options);
      const [wallets, banks] = await Promise.all([walletsOf(owner, options), banksOf(id, options)]);
      const method = (kind, of, extra) => ({ paymentMethodID: methodId(kind, of), paymentMethodType: METHOD_KINDS[kind], ...extra });
      return [200, [
        ...wallets.map((w) => method('wallet', w.id, { wallet: { walletID: w.id, walletType: walletType(w) } })),
        ...banks.filter((b) => b.verification_status === 'verified').flatMap((b) => {
          const bankAccount = moovBank(b);
          return [
            ...(bankPulls && isTenant(owner) ? [method('pull', b.id, { bankAccount })] : []),
            method('std', b.id, { bankAccount }),
            method('sameday', b.id, { bankAccount }),
          ];
        }),
      ]];
    }],

    ['GET', /^\/accounts\/([^/]+)\/bank-accounts$/, async ({ ids: [id], options }) => {
      await openParty(id, options);
      return [200, (await banksOf(id, options)).map(moovBank)];
    }],
    ['GET', /^\/accounts\/([^/]+)\/bank-accounts\/([^/]+)$/, async ({ ids: [id, bankId], options }) => [200, moovBank(await bankOf(id, bankId, options))]],
    ['POST', /^\/accounts\/([^/]+)\/bank-accounts$/, async ({ ids: [id], body, options }) => {
      const a = body?.account;
      if (!a) refuse(422, 'bank_link_not_supported');
      if (!/^\d{9}$/.test(String(a.routingNumber)) || !/^\d{4,17}$/.test(String(a.accountNumber)) || !a.holderName
        || !['individual', 'business'].includes(a.holderType) || !['checking', 'savings'].includes(a.bankAccountType)) refuse(422, 'invalid_bank_account');
      await openParty(id, options);
      const same = (await banksOf(id, options)).map(moovBank)
        .find((b) => b.routingNumber === String(a.routingNumber) && b.lastFourAccountNumber === String(a.accountNumber).slice(-4));
      if (same) refuse(409, 'bank_exists');
      const created = await client.post('/api/external_accounts', {
        counterparty_id: id,
        account_type: a.bankAccountType,
        party_name: a.holderName,
        party_type: a.holderType,
        account_details: [{ account_number: String(a.accountNumber) }],
        routing_details: [{ routing_number: String(a.routingNumber), routing_number_type: 'aba' }],
      }, randomUUID(), options);
      return [201, moovBank(created)];
    }],
    ['DELETE', /^\/accounts\/([^/]+)\/bank-accounts\/([^/]+)$/, async ({ ids: [id, bankId], options }) => {
      await bankOf(id, bankId, options);
      await client.remove(`/api/external_accounts/${bankId}`, randomUUID(), options);
      return [204, null];
    }],
    ['GET', /^\/accounts\/([^/]+)\/bank-accounts\/([^/]+)\/verify$/, async ({ ids: [id, bankId], options }) => {
      const { status } = moovBank(await bankOf(id, bankId, options));
      return status === 'new' ? notFound() : [200, { status: status === 'verified' ? 'successful' : 'sent-credit' }];
    }],
    ['POST', /^\/accounts\/([^/]+)\/bank-accounts\/([^/]+)\/verify$/, async ({ ids: [id, bankId], options }) => {
      if (!isId(verificationAccountId)) refuse(422, 'bank_verification_not_configured');
      await bankOf(id, bankId, options);
      // It sends two small deposits, so one bank gets one attempt per key, however often it is clicked.
      await client.post(`/api/external_accounts/${bankId}/verify`, { originating_account_id: verificationAccountId, payment_type: 'ach' },
        await idempotencyUuid(`mt-verify-${bankId}`), { ...options, returnsObject: false });
      return [200, { status: 'sent-credit' }];
    }],
    ['PUT', /^\/accounts\/([^/]+)\/bank-accounts\/([^/]+)\/verify$/, async ({ ids: [id, bankId], body, options }) => {
      const amounts = body?.amounts;
      if (!Array.isArray(amounts) || amounts.length !== 2 || amounts.some((n) => !Number.isInteger(n) || n < 1 || n > 99)) {
        refuse(422, 'two_deposit_amounts_required');
      }
      await bankOf(id, bankId, options);
      const bank = await client.post(`/api/external_accounts/${bankId}/complete_verification`, { amounts }, randomUUID(), options);
      return [200, { status: bank.verification_status === 'verified' ? 'successful' : 'sent-credit' }];
    }],

    ['GET', /^\/accounts\/([^/]+)\/invoices$/, async ({ ids: [id], options }) => {
      const owner = await invoiceOwner(id, options);
      const rows = await client.list('/api/invoices', { 'metadata[checksops_tenant_id]': owner.external_id }, options);
      return [200, rows.filter((i) => i.metadata?.checksops_tenant_id === owner.external_id).map((i) => moovInvoice(i))];
    }],
    ['POST', /^\/accounts\/([^/]+)\/invoices$/, async ({ ids: [id], body, key, options }) => {
      if (!isId(key)) refuse(422, 'idempotency_key_required');
      const owner = await invoiceOwner(id, options);
      const [wallets, customer] = await Promise.all([walletsOf(owner, options), openParty(body?.customerAccountID, options)]);
      if (customer.metadata?.checksops_invoice_customer !== 'true') refuse(422, 'not_an_invoice_customer');
      const main = wallets.filter((w) => walletType(w) === 'default');
      if (main.length !== 1) refuse(422, 'wallet_required');
      const request = buildInvoice({ body, tenantId: owner.external_id, companyName: owner.name, walletId: main[0].id, customer });
      return [201, moovInvoice(await client.post('/api/invoices', request, key, options))];
    }],
    ['GET', /^\/accounts\/([^/]+)\/invoices\/([^/]+)$/, async ({ ids: [id, invoiceId], options }) => {
      const invoice = await invoiceOf(id, invoiceId, options);
      return [200, moovInvoice(invoice, await client.list(`/api/invoices/${invoiceId}/invoice_line_items`, {}, options))];
    }],
    ['PATCH', /^\/accounts\/([^/]+)\/invoices\/([^/]+)$/, async ({ ids: [id, invoiceId], body, key, options }) => {
      if (Object.keys(body ?? {}).join() !== 'status' || body.status !== 'unpaid') refuse(422, 'not_supported_by_modern_treasury');
      const invoice = await invoiceOf(id, invoiceId, options);
      // The same send again (it carries a key) is already done. Any other send of a sent invoice is refused, as at Moov.
      if (invoice.status === 'unpaid' && isId(key)) return [200, moovInvoice(invoice)];
      if (invoice.status !== 'draft') refuse(422, 'An invoice can only be sent while it is a draft');
      return [200, moovInvoice(await client.patch(`/api/invoices/${invoiceId}`, { status: 'unpaid' }, key ?? randomUUID(), options))];
    }],
    ['DELETE', /^\/accounts\/([^/]+)\/invoices\/([^/]+)$/, async ({ ids: [id, invoiceId], options }) => {
      const invoice = await invoiceOf(id, invoiceId, options);
      // Modern Treasury would void a paid invoice. That would hide money that came in.
      if (invoice.amount_paid > 0 || !['draft', 'unpaid', 'voided'].includes(invoice.status)) refuse(422, 'This invoice has a payment and cannot be canceled');
      if (invoice.status !== 'voided') await client.patch(`/api/invoices/${invoiceId}`, { status: 'voided' }, randomUUID(), options);
      return [204, null];
    }],

    // Moov's fee plans are how Moov bills each company. There are none here, and that is the true answer.
    ['GET', /^\/accounts\/[^/]+\/fee-plans$/, async () => [200, []]],
    ['GET', /^\/accounts\/[^/]+\/fee-plan-agreements$/, async () => [200, []]],

    ['POST', /^\/accounts\/[^/]+\/transfers$/, createTransfer],
    ['GET', /^\/accounts\/[^/]+\/transfers\/([^/]+)$/, async ({ ids: [id], options }) => {
      if (!isId(id)) notFound();
      return [200, moovTransfer(await client.get(`/api/payment_orders/${id}`, options))];
    }],
  ];

  const answer = (status, body) => new Response(body === null ? null : JSON.stringify(body), {
    status, headers: { 'Content-Type': 'application/json' },
  });

  async function modernTreasuryAsMoov(url, init = {}) {
    const { origin, pathname, searchParams } = new URL(String(url));
    if (origin !== ADAPTER_HOST) throw new Error('modern_treasury_adapter_unexpected_host');
    // The last check: work tagged as Moov's stops here, even if something wrapped this function and hid its name.
    if (paymentProvider() !== 'modern_treasury') throw new Error('wrong_payment_provider');
    const method = String(init.method || 'GET').toUpperCase();
    // moovFetch asks for a token first. It keeps tokens by scope, so this one must already be expired:
    // a saved stand-in would later be sent to the real Moov.
    if (pathname === '/oauth2/token') return answer(200, { access_token: 'not-a-moov-token', expires_in: 0 });

    const moneyMove = method === 'POST' && /\/transfers$/.test(pathname);
    try {
      const own = isId(platformWalletId) && method === 'GET' && pathname.startsWith(`/accounts/${platformWalletId}`)
        ? PLATFORM_ROUTES[pathname.slice(`/accounts/${platformWalletId}`.length)] : null;
      if (own) return answer(200, await own({ query: searchParams, options: { signal: init.signal } }));
      for (const [verb, pattern, run] of ROUTES) {
        const match = verb === method ? pattern.exec(pathname) : null;
        if (match) {
          const headers = new Headers(init.headers);
          const [status, body] = await run({
            ids: match.slice(1),
            query: searchParams,
            body: typeof init.body === 'string' ? JSON.parse(init.body) : null,
            form: init.body instanceof FormData ? init.body : null,
            key: headers.get('x-idempotency-key'),
            headers,
            options: { signal: init.signal },
          });
          return answer(status, body);
        }
      }
      return answer(422, { error: 'not_supported_by_modern_treasury' });
    } catch (error) {
      if (error instanceof Refusal) return answer(error.status, { error: error.code, ...error.fields });
      if (!(error instanceof ModernTreasuryError)) throw error;
      // moov-send.mjs reads 4xx (not 408, 409, 429) as "refused, nothing was sent" and everything else as
      // "unknown, never retry". An uncertain result must stay unknown; one that stopped before the payment
      // was created must read as refused.
      const refused = error.status >= 400 && error.status < 500 && ![408, 409, 429].includes(error.status);
      if (moneyMove && !error.uncertain) return answer(refused ? error.status : 422, { error: error.code ?? 'refused' });
      if (error.status && !(error.status < 400)) {
        // Fee collection looks for the word "unknown" to hold a payment for a person to check.
        return answer(error.status, { error: moneyMove ? 'unknown_result' : (error.code ?? 'provider_error') });
      }
      throw error;
    }
  }
  // Requests about Modern Treasury records may only be made by this function (providers/payment-provider.mjs).
  modernTreasuryAsMoov.paymentProvider = 'modern_treasury';
  return modernTreasuryAsMoov;
}

/**
 * A verified Modern Treasury webhook (webhook.mjs) as the Moov event ChecksOps already confirms and
 * applies: moov-webhook-confirm.mjs reads the payment back through the adapter, so the event is a hint only.
 */
export function moovEventFrom(webhook) {
  if (!webhook?.ok || webhook.ignored || webhook.resource?.kind !== 'payment_order') return null;
  return { type: 'transfer.updated', eventID: webhook.deliveryId ?? null, data: { transferID: webhook.resource.id } };
}

/** The same for a company's or payee's review: the Moov event that makes ChecksOps read the account again. */
export async function moovAccountEventFrom(webhook, client) {
  if (!webhook?.ok || webhook.ignored || webhook.resource?.kind !== 'legal_entity') return null;
  const parties = (await client.list('/api/counterparties', { legal_entity_id: webhook.resource.id })).filter((p) => live(p) && (isTenant(p) || isPayee(p)));
  return parties.length === 1 ? { type: 'account.updated', accountID: parties[0].id, eventID: webhook.deliveryId ?? null, data: { accountID: parties[0].id } } : null;
}
