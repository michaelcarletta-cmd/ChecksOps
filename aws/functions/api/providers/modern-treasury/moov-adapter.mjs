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
import { idempotencyUuid } from '../parity/moov-client.mjs';
import { ModernTreasuryError, isId } from './client.mjs';
import {
  availableCents, balanceCents, buildBankPull, buildBookTransfer, buildCustomerAccount, buildPayout, normalizePaymentStatus,
} from './requests.mjs';

export const ADAPTER_HOST = 'https://api.moov.io';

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
  constructor(status, code) { super(code); this.status = status; this.code = code; }
}
const refuse = (status, code) => { throw new Refusal(status, code); };
const notFound = () => refuse(404, 'not_found');

const live = (object) => Boolean(object) && !object.discarded_at;
const isTenant = (party) => isId(party?.external_id) && party.metadata?.checksops_tenant_id === party.external_id
  && !party.metadata?.checksops_recipient_id;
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
 */
export function createMoovAdapter({ client, bankPulls, connectionId = null, verificationAccountId = null }) {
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
      const [, bank] = await Promise.all([ownWallet(to.id), verifiedBank(from.id)]);
      const owner = await openParty(bank.counterparty_id, options);
      if (!isTenant(owner) || owner.external_id !== tenantId) refuse(422, 'bank_not_owned');
      order = buildBankPull({
        transferId: key, tenantId, toAccountId: to.id, fromExternalAccountId: bank.id, amountCents, holderType: bank.party_type,
      });
    } else {
      refuse(422, 'bank_to_recipient_not_supported');
    }
    return [201, moovTransfer(await client.post('/api/payment_orders', order, key, options))];
  }

  const ROUTES = [
    ['GET', /^\/accounts$/, async ({ query, options }) => {
      const foreign = query.get('foreignID');
      if (!foreign) refuse(422, 'foreign_id_required');
      const rows = await client.list('/api/counterparties', { external_id: foreign }, options);
      return [200, rows.filter((p) => live(p) && p.external_id === foreign).map(moovAccount)];
    }],
    ['POST', /^\/accounts$/, async ({ body, key, options }) => {
      const foreign = body?.foreignID;
      if (!isId(foreign)) refuse(422, 'foreign_id_required');
      const same = await client.list('/api/counterparties', { external_id: foreign }, options);
      if (same.some((p) => live(p) && p.external_id === foreign)) refuse(409, 'account_exists');
      const person = body.profile?.individual;
      const name = body.profile?.business?.legalBusinessName
        ?? [person?.name?.firstName, person?.name?.lastName].filter(Boolean).join(' ');
      if (!name) refuse(422, 'name_required');
      const created = await client.post('/api/counterparties', {
        name, external_id: foreign, email: body.profile?.business?.email ?? person?.email ?? null, metadata: body.metadata ?? {},
      }, key ?? await idempotencyUuid(`mt-account-${foreign}`), options);
      return [201, moovAccount(created)];
    }],
    ['GET', /^\/accounts\/([^/]+)$/, async ({ ids: [id], options }) => [200, moovAccount(await party(id, options))]],

    ['GET', /^\/accounts\/([^/]+)\/wallets$/, async ({ ids: [id], options }) => {
      const accounts = await walletsOf(await openParty(id, options), options);
      return [200, await Promise.all(accounts.map((a) => moovWallet(a, options)))];
    }],
    ['GET', /^\/accounts\/([^/]+)\/wallets\/([^/]+)$/, async ({ ids: [id, walletId], options }) => {
      const account = (await walletsOf(await openParty(id, options), options)).find((a) => a.id === walletId);
      return [200, await moovWallet(account ?? notFound(), options)];
    }],
    ['POST', /^\/accounts\/([^/]+)\/wallets$/, async ({ ids: [id], body, options }) => {
      const owner = await openParty(id, options);
      if (!isTenant(owner)) refuse(422, 'wallet_owner_not_an_organization');
      if (!owner.legal_entity_id) refuse(422, 'business_not_approved');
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

    ['POST', /^\/accounts\/[^/]+\/transfers$/, createTransfer],
    ['GET', /^\/accounts\/[^/]+\/transfers\/([^/]+)$/, async ({ ids: [id], options }) => {
      if (!isId(id)) notFound();
      return [200, moovTransfer(await client.get(`/api/payment_orders/${id}`, options))];
    }],
  ];

  const answer = (status, body) => new Response(body === null ? null : JSON.stringify(body), {
    status, headers: { 'Content-Type': 'application/json' },
  });

  return async function modernTreasuryAsMoov(url, init = {}) {
    const { origin, pathname, searchParams } = new URL(String(url));
    if (origin !== ADAPTER_HOST) throw new Error('modern_treasury_adapter_unexpected_host');
    const method = String(init.method || 'GET').toUpperCase();
    // moovFetch asks for a token first. It keeps tokens by scope, so this one must already be expired:
    // a saved stand-in would later be sent to the real Moov.
    if (pathname === '/oauth2/token') return answer(200, { access_token: 'not-a-moov-token', expires_in: 0 });

    const moneyMove = method === 'POST' && /\/transfers$/.test(pathname);
    try {
      for (const [verb, pattern, run] of ROUTES) {
        const match = verb === method ? pattern.exec(pathname) : null;
        if (match) {
          const headers = new Headers(init.headers);
          const [status, body] = await run({
            ids: match.slice(1),
            query: searchParams,
            body: init.body ? JSON.parse(init.body) : null,
            key: headers.get('x-idempotency-key'),
            options: { signal: init.signal },
          });
          return answer(status, body);
        }
      }
      return answer(422, { error: 'not_supported_by_modern_treasury' });
    } catch (error) {
      if (error instanceof Refusal) return answer(error.status, { error: error.code });
      if (!(error instanceof ModernTreasuryError)) throw error;
      // moov-send.mjs reads 4xx (not 408, 409, 429) as "refused, nothing was sent" and everything else as
      // "unknown, never retry". An uncertain result must stay unknown; one that stopped before the payment
      // was created must read as refused.
      const refused = error.status >= 400 && error.status < 500 && ![408, 409, 429].includes(error.status);
      if (moneyMove && !error.uncertain) return answer(refused ? error.status : 422, { error: error.code ?? 'refused' });
      if (error.status && !(error.status < 400)) return answer(error.status, { error: error.code ?? 'provider_error' });
      throw error;
    }
  };
}

/**
 * A verified Modern Treasury webhook (webhook.mjs) as the Moov event ChecksOps already confirms and
 * applies: moov-webhook-confirm.mjs reads the payment back through the adapter, so the event is a hint only.
 */
export function moovEventFrom(webhook) {
  if (!webhook?.ok || webhook.ignored || webhook.resource?.kind !== 'payment_order') return null;
  return { type: 'transfer.updated', eventID: webhook.deliveryId ?? null, data: { transferID: webhook.resource.id } };
}
