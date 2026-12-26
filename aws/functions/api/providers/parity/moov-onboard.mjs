/**
 * Production onboarding, bank, recipient, file, and admin Moov functions.
 * Source: supabase/functions/moov-account-onboard, moov-bank-*, moov-micro-deposit-*,
 * moov-recipient-*, moov-account-file-*, moov-onboarding-link,
 * moov-sweep-config, moov-invoice, moov-platform-bank, fee schedules, public-invoice,
 * homeowner-deductible-pay, stakeholder-resend-verification.
 */
import { paymentProvider } from '../payment-provider.mjs';
import { randomUUID } from 'node:crypto';
import {
  MoovError,
  facilitatorAccountId,
  lastMoovRequestHeaders,
  moovFetch,
  moovToken,
  normalizeTransferStatus,
  safeLastFour,
  scopes,
} from './moov-client.mjs';
import { fail, jsonResult } from './caller.mjs';
import {
  MERCHANT_CAPABILITIES,
  MOOV_CAPABILITIES_API_VERSION,
  RECIPIENT_CAPABILITIES,
} from './moov-capabilities.mjs';
import { sendViaSesOrSink } from '../../email.mjs';
import { renderTransactionalTemplate } from '../../email-templates.mjs';
import { emailAssetOrigin, resolveEmailBranding } from '../../email-branding.mjs';
import { normalizeEmail } from '../../email-policy.mjs';
import {
  loadConnectedMethod,
  loadMoovAccount,
  logPaymentEvent,
  sanitize,
  secureToken,
} from './db.mjs';
import { readWallet, syncWallet } from './moov-wallet.mjs';
import {
  SWEEP_PULL_RAIL,
  SWEEP_PUSH_RAIL_PREFERENCE,
  matchSweepForWallet,
  pickSettlementMethod,
  railsFromPaymentMethods,
  readSweepHistory,
  readSweepSnapshot,
  resolveSweepAccount,
} from './sweep-read.mjs';
import {
  buildIndividualKycPatch,
  dropTokenFromBody,
  identityRequirementsOutstanding,
  kycStatusFromMoov,
  liveAccountReadFailed,
  liveBankVerified,
  liveTosAccepted,
  moovInstantVerifyBody,
  recipientBankVerifyBlocked,
  recipientOnboardingCompleteFromMoov,
  rejectBrowserBankSubstitution,
  rejectForgedRecipientTos,
  shouldInitiateInstantMicroDeposit,
  shouldResumeExistingBank,
  interpretRecipientBankVerification,
  initiateAlreadyOpenError,
  providerVerifySuccessIsNotComplete,
  tosBoundToRecipientAccount,
  tosConfirmedByMoov,
  tosRequirementOutstanding,
} from '../moov-recipient-tos-policy.mjs';

const BUSINESS_TYPES = [
  'soleProprietorship', 'unincorporatedAssociation', 'trust', 'llc',
  'publicCorporation', 'privateCorporation', 'partnership',
  'unincorporatedNonProfit', 'incorporatedNonProfit',
];

const str = (v, max = 200) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null);
const digits = (v, max = 20) => {
  if (typeof v === 'string' || typeof v === 'number') {
    return String(v).replace(/\D/g, '').slice(0, max) || null;
  }
  return null;
};

const normalizeAddress = (a) => {
  if (!a) return null;
  const line1 = str(a.addressLine1, 100);
  const city = str(a.city, 60);
  const state = str(a.stateOrProvince, 2);
  const postal = digits(a.postalCode, 5);
  if (!line1 || !city || !state || !postal) return null;
  return {
    addressLine1: line1,
    ...(str(a.addressLine2, 100) ? { addressLine2: str(a.addressLine2, 100) } : {}),
    city,
    stateOrProvince: state.toUpperCase(),
    postalCode: postal,
    country: 'US',
  };
};

const buildRepresentative = (rep) => {
  const firstName = str(rep.firstName, 60);
  const lastName = str(rep.lastName, 60);
  if (!firstName || !lastName) throw new Error('Each person needs a first and last name.');
  const address = normalizeAddress(rep.address);
  if (!address) throw new Error(`Provide a full home address for ${firstName} ${lastName}.`);
  const ssn = digits(rep.ssn, 9);
  if (!ssn || ssn.length !== 9) throw new Error(`Provide a valid 9-digit SSN for ${firstName} ${lastName}.`);
  const dob = str(rep.birthDate, 10);
  const m = dob?.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) throw new Error(`Provide a date of birth for ${firstName} ${lastName}.`);
  const phone = digits(rep.phone, 10);
  const pct = Number(rep.ownershipPercentage ?? 0);
  return {
    name: { firstName, lastName },
    email: str(rep.email, 120) ?? undefined,
    ...(phone ? { phone: { number: phone, countryCode: '1' } } : {}),
    address,
    birthDate: { year: Number(m[1]), month: Number(m[2]), day: Number(m[3]) },
    governmentID: { ssn: { full: ssn } },
    responsibilities: {
      isController: !!rep.isController,
      isOwner: !!rep.isOwner,
      ...(rep.isOwner && pct > 0 ? { ownershipPercentage: Math.min(100, Math.round(pct)) } : {}),
      jobTitle: str(rep.jobTitle, 60) ?? 'Owner',
    },
  };
};

export const accountOnboard = {
  requireAdmin: true,
  run: async ({ client, mapping, body, ctx, fetchImpl }) => {
    const account = await loadMoovAccount(client, ctx.tenantId, 'sandbox');
    const accountId = account?.provider_account_id;
    if (!accountId) return fail('Create the payment account first.', 409);
    const b = body?.business ?? {};
    const legalBusinessName = str(b.legalBusinessName, 120);
    if (!legalBusinessName) return fail('Legal business name is required.', 400);
    const businessType = str(b.businessType, 40);
    if (!businessType || !BUSINESS_TYPES.includes(businessType)) return fail('Choose a valid business type.', 400);
    const address = normalizeAddress(b.address);
    if (!address) return fail('Provide a complete business address.', 400);
    const phone = digits(b.phone, 10);
    if (!phone || phone.length !== 10) return fail('Provide a 10-digit business phone.', 400);
    const email = str(b.email, 120);
    if (!email || !email.includes('@')) return fail('Provide a business email.', 400);
    const ein = digits(b.ein, 9);
    if (businessType !== 'soleProprietorship' && (!ein || ein.length !== 9)) {
      return fail('Provide a valid 9-digit EIN.', 400);
    }
    const website = str(b.website, 200);
    const description = str(b.description, 300);
    if (!website && !description) return fail('Provide a website or a short business description.', 400);
    const businessProfile = {
      legalBusinessName,
      ...(str(b.doingBusinessAs, 120) ? { doingBusinessAs: str(b.doingBusinessAs, 120) } : {}),
      businessType, address,
      phone: { number: phone, countryCode: '1' },
      email,
      ...(website ? { website: website.startsWith('http') ? website : `https://${website}` } : {}),
      ...(description ? { description } : {}),
      ...(ein && ein.length === 9 ? { taxID: { ein: { number: ein } } } : {}),
    };
    const repsInput = Array.isArray(body?.representatives) ? body.representatives.slice(0, 6) : [];
    if (repsInput.length > 0 && !repsInput.some((r) => r.isController)) {
      return fail('One person must be marked as the controller.', 400);
    }
    const repBodies = repsInput.map((rep) => buildRepresentative(rep));
    await moovFetch(`/accounts/${accountId}`, {
      method: 'PATCH', scopes: scopes.accountWrite(accountId),
      body: { profile: { business: businessProfile } }, fetchImpl,
    });
    let repsCreated = 0;
    if (repBodies.length > 0) {
      const existing = await moovFetch(`/accounts/${accountId}/representatives`, {
        scopes: scopes.representativesRead(accountId), fetchImpl,
      }).catch(() => []);
      const known = new Set((existing ?? []).map((r) => `${r?.name?.firstName ?? ''} ${r?.name?.lastName ?? ''}`.trim().toLowerCase()));
      for (const repBody of repBodies) {
        const key = `${repBody.name.firstName} ${repBody.name.lastName}`.toLowerCase();
        if (known.has(key)) continue;
        await moovFetch(`/accounts/${accountId}/representatives`, {
          method: 'POST', scopes: scopes.representativesWrite(accountId), body: repBody, fetchImpl,
        });
        repsCreated += 1;
      }
      if (body?.ownersProvided !== false) {
        await moovFetch(`/accounts/${accountId}`, {
          method: 'PATCH', scopes: scopes.accountWrite(accountId),
          body: { profile: { business: { ownersProvided: true } } }, fetchImpl,
        }).catch(() => {});
      }
    }
    await moovFetch(`/accounts/${accountId}/capabilities`, {
      method: 'POST', scopes: scopes.capabilitiesWrite(accountId),
      apiVersion: MOOV_CAPABILITIES_API_VERSION,
      body: { capabilities: [...MERCHANT_CAPABILITIES] }, fetchImpl,
    }).catch(() => {});
    await client.query(
      `UPDATE public.payment_provider_accounts SET onboarding_status = 'verification_pending', last_synced_at = now() WHERE id = $1::uuid`,
      [account.id],
    );
    await logPaymentEvent(client, {
      tenant_id: ctx.tenantId, event_type: 'payment_account.onboarding_submitted', environment: 'sandbox',
      provider_metadata: { account_id: accountId, representatives_added: repsCreated, by: mapping.application_user_id },
    });
    return jsonResult({ success: true, representatives_added: repsCreated, liveProviderCalled: true });
  },
};

export const bankAccountAdd = {
  requireAdmin: true,
  run: async ({ client, mapping, body, ctx, fetchImpl }) => {
    const holderName = String(body?.holder_name ?? '').trim();
    const holderType = body?.holder_type === 'individual' ? 'individual' : 'business';
    const bankAccountType = body?.bank_account_type === 'savings' ? 'savings' : 'checking';
    const routingNumber = String(body?.routing_number ?? '').replace(/\D/g, '');
    const accountNumber = String(body?.account_number ?? '').replace(/\D/g, '');
    if (holderName.length < 2 || holderName.length > 128) {
      return fail('Enter the account holder name as it appears at the bank.', 400);
    }
    if (!/^\d+$/.test(routingNumber) || routingNumber.length !== 9) {
      return fail('Routing number must be exactly 9 digits.', 400);
    }
    if (!/^\d+$/.test(accountNumber) || accountNumber.length < 4 || accountNumber.length > 17) {
      return fail('Account number must be between 4 and 17 digits.', 400);
    }
    const account = await loadMoovAccount(client, ctx.tenantId, 'sandbox');
    const accountId = account?.provider_account_id;
    if (!accountId) return fail('Set up the payment account first.', 409);
    const created = await moovFetch(`/accounts/${accountId}/bank-accounts`, {
      method: 'POST',
      scopes: scopes.bankAccountsWrite(accountId),
      fetchImpl,
      body: {
        account: { holderName, holderType, accountNumber, routingNumber, bankAccountType },
      },
    });
    const bankAccountId = created?.bankAccountID ?? created?.bankAccountId ?? null;
    if (!bankAccountId) return fail('The provider did not return a bank account id.', 502);
    const bankName = created?.bankName ?? null;
    const lastFour = created?.lastFourAccountNumber ?? safeLastFour(accountNumber);
    const status = String(created?.status ?? 'new').toLowerCase();
    const method = (await client.query(
      `INSERT INTO public.payment_provider_methods
        (tenant_id, provider, environment, provider_account_id, provider_bank_account_id,
         bank_name, account_type, last_four, holder_name, verification_status, connection_status,
         can_send, can_receive, is_default, connected_at, provider_metadata)
       VALUES ($1::uuid, '${paymentProvider()}', 'sandbox', $2, $3, $4, $5, $6, $7, $8, 'connected', true, true, true, now(), $9::jsonb)
       ON CONFLICT (provider, environment, provider_bank_account_id) DO UPDATE SET
         bank_name = EXCLUDED.bank_name, last_four = EXCLUDED.last_four,
         verification_status = EXCLUDED.verification_status, connection_status = 'connected',
         connected_at = now()
       RETURNING *`,
      [
        ctx.tenantId, accountId, bankAccountId, bankName, bankAccountType, lastFour, holderName,
        status === 'verified' ? 'verified' : 'unverified',
        JSON.stringify(sanitize({ status, source: 'manual_entry' })),
      ],
    )).rows[0];
    await client.query(
      `UPDATE public.payment_provider_accounts SET last_synced_at = now() WHERE id = $1::uuid`,
      [account.id],
    );
    await logPaymentEvent(client, {
      tenant_id: ctx.tenantId, event_type: 'bank_account.connected', new_status: status, environment: 'sandbox',
      provider_metadata: sanitize({ bankName, lastFour, source: 'manual_entry', by: mapping.application_user_id }),
    });
    return jsonResult({
      success: true, payment_method_id: method?.id ?? null, bank_account_id: bankAccountId,
      bank_name: bankName, last_four: lastFour, status, liveProviderCalled: true,
    });
  },
};

export const bankLinkToken = {
  requireAdmin: true,
  run: async ({ client, ctx, fetchImpl }) => {
    const account = await loadMoovAccount(client, ctx.tenantId, 'sandbox');
    if (!account?.provider_account_id) return fail('Set up the payment account first.', 409);
    const accountId = account.provider_account_id;
    const token = await moovToken(scopes.dropBankLink(accountId), undefined, fetchImpl);
    return jsonResult({
      success: true, account_id: accountId, token, environment: 'sandbox',
      public_key: null, liveProviderCalled: true,
      message: 'Sandbox public key is not returned to the browser. INTENTIONAL AWS SECURITY IMPROVEMENT.',
    });
  },
};

export const microDepositInitiate = {
  run: async ({ client, mapping, body, ctx, fetchImpl }) => {
    let method;
    if (body.payment_method_id) {
      method = (await client.query(
        `SELECT * FROM public.payment_provider_methods WHERE id = $1::uuid AND provider = '${paymentProvider()}' AND environment = 'sandbox'`,
        [body.payment_method_id],
      )).rows[0];
    } else {
      method = (await client.query(
        `SELECT * FROM public.payment_provider_methods
         WHERE tenant_id = $1::uuid AND provider = '${paymentProvider()}' AND environment = 'sandbox'
           AND external_recipient_id IS NULL AND connection_status <> 'disconnected'
         ORDER BY created_at DESC NULLS LAST LIMIT 1`,
        [ctx.tenantId],
      )).rows[0];
    }
    if (!method) return fail('Bank account not found.', 404);
    if (method.tenant_id && method.tenant_id !== ctx.tenantId) return fail('Forbidden', 403);
    const accountId = method.provider_account_id;
    const bankAccountId = method.provider_bank_account_id;
    if (!accountId || !bankAccountId) return fail('This bank account is not ready for verification yet.', 409);
    try {
      const bank = await moovFetch(`/accounts/${accountId}/bank-accounts/${bankAccountId}`, {
        scopes: scopes.bankAccountsRead(accountId), fetchImpl,
      });
      if (String(bank?.status ?? '').toLowerCase() === 'verified') {
        await client.query(
          `UPDATE public.payment_provider_methods SET verification_status = 'verified', connection_status = 'connected' WHERE id = $1::uuid`,
          [method.id],
        );
        return jsonResult({ success: true, already_verified: true, environment: 'sandbox', liveProviderCalled: true });
      }
    } catch { /* initiate below is authoritative */ }
    try {
      await moovFetch(`/accounts/${accountId}/bank-accounts/${bankAccountId}/verify`, {
        method: 'POST', scopes: scopes.bankAccountsWrite(accountId), fetchImpl,
      });
    } catch {
      return fail('initiate_failed', 502, {
        message: 'Could not start bank verification with the payment provider. Reconnect the bank account and try again.',
        liveProviderCalled: true,
      });
    }
    const verification = (await client.query(
      `INSERT INTO public.payment_method_verifications
        (tenant_id, payment_method_id, external_recipient_id, provider, environment,
         provider_account_id, provider_bank_account_id, method, status, attempts, initiated_by)
       VALUES ($1::uuid, $2::uuid, $3, '${paymentProvider()}', 'sandbox', $4, $5, 'micro_deposit', 'pending', 0, $6::uuid)
       RETURNING *`,
      [ctx.tenantId, method.id, body.external_recipient_id ?? null, accountId, bankAccountId, mapping.application_user_id],
    )).rows[0];
    await client.query(
      `UPDATE public.payment_provider_methods SET verification_status = 'pending_micro_deposit' WHERE id = $1::uuid`,
      [method.id],
    );
    await logPaymentEvent(client, {
      tenant_id: ctx.tenantId, recipient_id: body.external_recipient_id,
      event_type: 'bank_account.micro_deposit.initiated', new_status: 'pending', environment: 'sandbox',
      provider_metadata: sanitize({ bank_account: bankAccountId }),
    });
    return jsonResult({ success: true, verification, environment: 'sandbox', liveProviderCalled: true });
  },
};

export const microDepositConfirm = {
  run: async ({ client, body, ctx, fetchImpl }) => {
    const { verification_id, code } = body ?? {};
    if (!verification_id) return fail('verification_id is required', 400);
    if (!code || typeof code !== 'string' || !/^\d{4}$/.test(code)) {
      return fail('Enter the 4-digit verification code.', 400);
    }
    const verification = (await client.query(
      `SELECT * FROM public.payment_method_verifications
       WHERE id = $1::uuid AND tenant_id = $2::uuid AND environment = 'sandbox'`,
      [verification_id, ctx.tenantId],
    )).rows[0];
    if (!verification) return fail('Verification not found.', 404);
    let providerStatus = null;
    try {
      const bank = await moovFetch(
        `/accounts/${verification.provider_account_id}/bank-accounts/${verification.provider_bank_account_id}`,
        { scopes: scopes.bankAccountsRead(verification.provider_account_id), fetchImpl },
      );
      providerStatus = String(bank?.status ?? '').toLowerCase();
    } catch { /* PUT is authoritative */ }
    if (providerStatus === 'verified') {
      await client.query(
        `UPDATE public.payment_method_verifications SET status = 'verified', verified_at = now(), failure_reason = null WHERE id = $1::uuid`,
        [verification_id],
      );
      if (verification.payment_method_id) {
        await client.query(
          `UPDATE public.payment_provider_methods SET verification_status = 'verified', connection_status = 'connected' WHERE id = $1::uuid`,
          [verification.payment_method_id],
        );
      }
      return jsonResult({ success: true, already_verified: true, environment: 'sandbox', liveProviderCalled: true });
    }
    const maxAttempts = verification.max_attempts ?? 3;
    if (verification.attempts >= maxAttempts) {
      await client.query(
        `UPDATE public.payment_method_verifications SET status = 'max_attempts_exceeded' WHERE id = $1::uuid`,
        [verification_id],
      );
      return fail('max_attempts_exceeded', 409, {
        requires_restart: true,
        message: 'Too many incorrect attempts. Restart verification to receive a new deposit code.',
      });
    }
    const attempts = verification.attempts + 1;
    try {
      await moovFetch(
        `/accounts/${verification.provider_account_id}/bank-accounts/${verification.provider_bank_account_id}/verify`,
        {
          method: 'PUT',
          scopes: scopes.bankAccountsWrite(verification.provider_account_id),
          body: { code },
          fetchImpl,
        },
      );
    } catch (e) {
      await client.query(
        `UPDATE public.payment_method_verifications SET attempts = $2, failure_reason = $3 WHERE id = $1::uuid`,
        [verification_id, attempts, e.message],
      );
      const raw = `${e.message}`.toLowerCase();
      if (raw.includes('max') && raw.includes('attempt')) {
        return fail('max_attempts_exceeded', 409, {
          requires_restart: true,
          message: 'Too many incorrect attempts. Restart verification to receive a new deposit code.',
          liveProviderCalled: true,
        });
      }
      return fail('invalid_code', 400, {
        message: 'That code did not match. Check the $0.01 deposit descriptor and try again.',
        liveProviderCalled: true,
      });
    }
    await client.query(
      `UPDATE public.payment_method_verifications SET status = 'verified', verified_at = now(), attempts = $2, failure_reason = null WHERE id = $1::uuid`,
      [verification_id, attempts],
    );
    if (verification.payment_method_id) {
      await client.query(
        `UPDATE public.payment_provider_methods SET verification_status = 'verified', connection_status = 'connected' WHERE id = $1::uuid`,
        [verification.payment_method_id],
      );
    }
    await logPaymentEvent(client, {
      tenant_id: ctx.tenantId, event_type: 'bank_account.micro_deposit.verified', new_status: 'verified', environment: 'sandbox',
    });
    return jsonResult({ success: true, verified: true, environment: 'sandbox', liveProviderCalled: true });
  },
};

export const recipientCreate = {
  run: async ({ client, mapping, body, ctx, fetchImpl }) => {
    const name = String(body.name || '').trim();
    if (name.length < 2) return fail('Recipient name is required', 400);
    const email = body.email ? String(body.email).trim() : null;
    const recipientType = body.recipient_type || 'individual';
    if (email) {
      const memberTenant = (await client.query(
        `SELECT id, name, email_reply_to FROM public.tenants WHERE email_reply_to ILIKE $1 LIMIT 1`,
        [email],
      )).rows[0];
      if (memberTenant) {
        const theirAccount = await loadMoovAccount(client, memberTenant.id, 'sandbox');
        return jsonResult({
          success: true, is_existing_member: true,
          recipient_tenant_id: memberTenant.id, recipient_tenant_name: memberTenant.name,
          provider_account_id: theirAccount?.provider_account_id ?? null,
          can_receive_payments: !!theirAccount?.can_receive_payments,
          message: theirAccount?.provider_account_id
            ? 'This payee already has a ChecksOps payment account — it will be used directly.'
            : 'This payee is a ChecksOps organization but has not finished payment setup.',
        });
      }
      const dupe = (await client.query(
        `SELECT * FROM public.external_payment_recipients WHERE tenant_id = $1::uuid AND provider = '${paymentProvider()}' AND email ILIKE $2 LIMIT 1`,
        [ctx.tenantId, email],
      )).rows[0];
      if (dupe) return jsonResult({ success: true, already_existed: true, recipient: dupe });
    }
    const token = secureToken();
    const expiresAt = new Date(Date.now() + Number(body.expires_in_days ?? 14) * 86_400_000).toISOString();
    const recipient = (await client.query(
      `INSERT INTO public.external_payment_recipients
        (tenant_id, provider, environment, display_name, email, phone, recipient_type, relationship,
         claim_id, check_id, secure_token, token_expires_at, created_by)
       VALUES ($1::uuid, '${paymentProvider()}', 'sandbox', $2, $3, $4, $5, $6, $7, $8, $9, $10::timestamptz, $11::uuid)
       RETURNING *`,
      [
        ctx.tenantId, name, email, body.phone ?? null, recipientType, body.relationship ?? 'one_time',
        body.claim_id ?? null, body.check_id ?? null, token, expiresAt, mapping.application_user_id,
      ],
    )).rows[0];
    const [first, ...rest] = name.split(/\s+/);
    const created = await moovFetch('/accounts', {
      method: 'POST', scopes: scopes.accountsWrite(),
      idempotencyKey: `checksops-recipient-sandbox-${recipient.id}`,
      apiVersion: MOOV_CAPABILITIES_API_VERSION,
      fetchImpl,
      body: recipientType === 'business'
        ? {
          accountType: 'business',
          profile: { business: { legalBusinessName: name, email: email ?? undefined } },
          capabilities: [...RECIPIENT_CAPABILITIES],
          foreignID: recipient.id,
          metadata: { checksops_recipient_id: recipient.id, checksops_tenant_id: ctx.tenantId },
        }
        : {
          accountType: 'individual',
          profile: { individual: { name: { firstName: first, lastName: rest.join(' ') || first }, email: email ?? undefined } },
          capabilities: [...RECIPIENT_CAPABILITIES],
          foreignID: recipient.id,
          metadata: { checksops_recipient_id: recipient.id, checksops_tenant_id: ctx.tenantId },
        },
    });
    const providerAccountId = created?.accountID ?? created?.accountId ?? null;
    const saved = (await client.query(
      `UPDATE public.external_payment_recipients
       SET provider_account_id = $2, onboarding_status = $3 WHERE id = $1::uuid RETURNING *`,
      [recipient.id, providerAccountId, providerAccountId ? 'awaiting_kyc' : 'not_started'],
    )).rows[0];
    await logPaymentEvent(client, {
      tenant_id: ctx.tenantId, recipient_id: recipient.id, event_type: 'recipient.created', environment: 'sandbox',
      provider_metadata: { account_id: providerAccountId },
    });
    return jsonResult({ success: true, already_existed: false, recipient: saved, setup_token: token, liveProviderCalled: true });
  },
};

export const recipientSession = {
  run: async ({ client, body, fetchImpl }) => {
    const token = body.token;
    if (!token || typeof token !== 'string') return fail('token is required', 400);
    const recipient = (await client.query(
      `SELECT id, tenant_id, display_name, provider_account_id, token_expires_at, onboarding_status,
              environment, bank_linked_at, provider_bank_name, provider_last_four
       FROM public.external_payment_recipients WHERE secure_token = $1`,
      [token],
    )).rows[0];
    if (!recipient) return fail('This link is not valid.', 404);
    if (recipient.token_expires_at && new Date(recipient.token_expires_at) < new Date()) {
      return fail('This link has expired. Ask the sender for a new one.', 410);
    }
    if (!recipient.provider_account_id) return fail('This payment setup is not ready yet. Try again shortly.', 409);
    const accountId = String(recipient.provider_account_id);
    const account = await moovFetch(`/accounts/${accountId}`, { scopes: scopes.accountRead(accountId), fetchImpl }).catch(() => null);
    if (liveAccountReadFailed(account)) return fail('moov_account_get_failed', 502);
    const verificationStatus = kycStatusFromMoov(account || {});
    const tosAccepted = liveTosAccepted(account || {});
    let capabilities = [];
    let capabilitiesReadOk = false;
    try {
      const caps = await moovFetch(`/accounts/${accountId}/capabilities`, { scopes: scopes.capabilitiesRead(accountId), fetchImpl });
      capabilities = Array.isArray(caps) ? caps : caps?.capabilities || [];
      capabilitiesReadOk = true;
    } catch { /* unread */ }
    let banks = [];
    try {
      const bankPayload = await moovFetch(`/accounts/${accountId}/bank-accounts`, { scopes: scopes.bankAccountsRead(accountId), fetchImpl });
      banks = Array.isArray(bankPayload) ? bankPayload : bankPayload?.bankAccounts || [];
    } catch { /* unread */ }
    const dropToken = tosAccepted ? null : await moovToken(scopes.dropTos(accountId), undefined, fetchImpl);
    const tenant = (await client.query(
      `SELECT name, logo_url, primary_color, secondary_color FROM public.tenants WHERE id = $1::uuid`,
      [recipient.tenant_id],
    )).rows[0];
    return jsonResult({
      success: true,
      recipient: {
        id: recipient.id, name: recipient.display_name, status: recipient.onboarding_status,
        bank_linked: banks.length > 0, bank_name: recipient.provider_bank_name ?? null,
        last_four: recipient.provider_last_four ?? null,
      },
      onboarding: {
        terms_accepted: tosAccepted,
        tos_requirement_outstanding: capabilitiesReadOk ? tosRequirementOutstanding(capabilities) : true,
        verification_status: verificationStatus,
        identity_requirements_outstanding: capabilitiesReadOk ? identityRequirementsOutstanding(capabilities) : [],
        identity_requirements_known: capabilitiesReadOk,
        bank_verified: liveBankVerified(banks),
        complete: recipientOnboardingCompleteFromMoov({ account, banks, capabilities, capabilitiesReadOk }),
        live: true,
      },
      payer: {
        name: tenant?.name ?? 'ChecksOps', logo_url: tenant?.logo_url ?? null,
        primary_color: tenant?.primary_color ?? null, secondary_color: tenant?.secondary_color ?? null,
      },
      account_id: accountId, environment: recipient.environment || 'sandbox', token: dropToken,
      public_key: null, liveProviderCalled: true,
    });
  },
};

export const recipientTosAccept = {
  run: async ({ client, body, fetchImpl }) => {
    const token = String(body?.token ?? '');
    if (!token) return fail('token is required', 400);
    const forged = rejectForgedRecipientTos(body);
    if (forged) return fail(forged.error, forged.statusCode);
    const dropToken = dropTokenFromBody(body);
    const recipient = (await client.query(
      `SELECT id, tenant_id, provider_account_id, token_expires_at, environment
       FROM public.external_payment_recipients WHERE secure_token = $1`,
      [token],
    )).rows[0];
    if (!recipient) return fail('This link is not valid.', 404);
    if (recipient.token_expires_at && new Date(recipient.token_expires_at) < new Date()) {
      return fail('This link has expired. Ask the sender for a new one.', 410);
    }
    if (!recipient.provider_account_id) return fail('This payment setup is not ready yet.', 409);
    const bound = tosBoundToRecipientAccount({
      recipientAccountId: String(recipient.provider_account_id),
      requestedAccountId: body.account_id ?? body.accountId ?? null,
      environment: recipient.environment || 'sandbox',
    });
    if (!bound.ok) return fail(bound.error, 400);
    const accountId = bound.account_id;
    const current = await moovFetch(`/accounts/${accountId}`, { scopes: scopes.accountRead(accountId), fetchImpl });
    let capabilitiesBefore = [];
    let capsReadOk = false;
    try {
      const caps = await moovFetch(`/accounts/${accountId}/capabilities`, { scopes: scopes.capabilitiesRead(accountId), fetchImpl });
      capabilitiesBefore = Array.isArray(caps) ? caps : caps?.capabilities || [];
      capsReadOk = true;
    } catch { /* unread */ }
    const outstandingBefore = capsReadOk ? tosRequirementOutstanding(capabilitiesBefore) : null;
    const alreadyAccepted = tosConfirmedByMoov({
      account: current, capabilities: capabilitiesBefore, capabilitiesReadOk: capsReadOk,
    });
    if (!alreadyAccepted) {
      await moovFetch(`/accounts/${accountId}`, {
        method: 'PATCH', scopes: scopes.accountWrite(accountId),
        body: { termsOfService: { token: dropToken } }, fetchImpl,
      });
    }
    const refreshed = await moovFetch(`/accounts/${accountId}`, { scopes: scopes.accountRead(accountId), fetchImpl });
    let capabilitiesAfter = [];
    let capsAfterOk = false;
    try {
      const caps = await moovFetch(`/accounts/${accountId}/capabilities`, { scopes: scopes.capabilitiesRead(accountId), fetchImpl });
      capabilitiesAfter = Array.isArray(caps) ? caps : caps?.capabilities || [];
      capsAfterOk = true;
    } catch { /* unread */ }
    const confirmed = tosConfirmedByMoov({
      account: refreshed,
      capabilities: capabilitiesAfter,
      capabilitiesReadOk: capsAfterOk,
      tosOutstandingBefore: outstandingBefore === true,
    });
    if (!confirmed) return fail('tos_not_recorded', 502);
    await client.query(
      `UPDATE public.external_payment_recipients SET tos_accepted_at = now() WHERE id = $1::uuid`,
      [recipient.id],
    );
    return jsonResult({
      success: true, already_accepted: alreadyAccepted, terms_accepted: true,
      account_id: accountId, environment: recipient.environment || 'sandbox', liveProviderCalled: true,
    });
  },
};

export const recipientKycUpdate = {
  run: async ({ client, body, fetchImpl }) => {
    const token = String(body?.token ?? '');
    if (!token) return fail('token is required', 400);
    const patch = buildIndividualKycPatch(body);
    if (!patch.ok) return fail(patch.error, 400);
    const recipient = (await client.query(
      `SELECT * FROM public.external_payment_recipients WHERE secure_token = $1`,
      [token],
    )).rows[0];
    if (!recipient?.provider_account_id) return fail('This payment setup is not ready yet.', 409);
    const accountId = recipient.provider_account_id;
    await moovFetch(`/accounts/${accountId}`, {
      method: 'PATCH', scopes: scopes.accountWrite(accountId),
      body: patch.body, fetchImpl,
    });
    return jsonResult({ success: true, liveProviderCalled: true, account_id: accountId });
  },
};

export const recipientBankAdd = {
  run: async ({ client, mapping, body, fetchImpl }) => {
    const token = String(body?.token ?? '');
    if (!token) return fail('token is required', 400);
    const recipient = (await client.query(
      `SELECT * FROM public.external_payment_recipients WHERE secure_token = $1`,
      [token],
    )).rows[0];
    if (!recipient?.provider_account_id) return fail('This payment setup is not ready yet.', 409);
    const accountId = recipient.provider_account_id;
    const account = await moovFetch(`/accounts/${accountId}`, { scopes: scopes.accountRead(accountId), fetchImpl });
    let capabilities = [];
    let capsOk = false;
    try {
      const caps = await moovFetch(`/accounts/${accountId}/capabilities`, { scopes: scopes.capabilitiesRead(accountId), fetchImpl });
      capabilities = Array.isArray(caps) ? caps : caps?.capabilities || [];
      capsOk = true;
    } catch { /* unread */ }
    if (!liveTosAccepted(account) && (capsOk ? tosRequirementOutstanding(capabilities) : true)) {
      return fail('tos_required', 409);
    }
    const identityOutstanding = capsOk ? identityRequirementsOutstanding(capabilities) : [];
    if (identityOutstanding.length) return fail('kyc_incomplete', 409);
    let existingBanks = [];
    try {
      const payload = await moovFetch(`/accounts/${accountId}/bank-accounts`, { scopes: scopes.bankAccountsRead(accountId), fetchImpl });
      existingBanks = Array.isArray(payload) ? payload : payload?.bankAccounts || [];
    } catch {
      return fail('moov_bank_list_failed', 502);
    }
    if (shouldResumeExistingBank({ banks: existingBanks, replaceBank: body.replace_bank === true || body.replaceBank === true })) {
      const existing = existingBanks[0];
      return jsonResult({
        success: true, resumed: true,
        bank_name: existing?.bankName ?? null,
        last_four: existing?.lastFourAccountNumber ?? null,
        status: String(existing?.status ?? 'new').toLowerCase(),
        complete: liveBankVerified(existingBanks),
        account_id: accountId, liveProviderCalled: true,
      });
    }
    const holderName = String(body?.holder_name ?? '').trim();
    const holderType = body?.holder_type === 'business' ? 'business' : 'individual';
    const bankAccountType = body?.bank_account_type === 'savings' ? 'savings' : 'checking';
    const routingNumber = String(body?.routing_number ?? '').replace(/\D/g, '');
    const accountNumber = String(body?.account_number ?? '').replace(/\D/g, '');
    if (holderName.length < 2) return fail('Enter the account holder name as it appears at the bank.', 400);
    if (!/^\d{9}$/.test(routingNumber)) return fail('Routing number must be exactly 9 digits.', 400);
    if (!/^\d{4,17}$/.test(accountNumber)) return fail('Account number must be between 4 and 17 digits.', 400);
    const created = await moovFetch(`/accounts/${accountId}/bank-accounts`, {
      method: 'POST', scopes: scopes.bankAccountsWrite(accountId), fetchImpl,
      body: { account: { holderName, holderType, accountNumber, routingNumber, bankAccountType } },
    });
    const bankAccountId = created?.bankAccountID ?? created?.bankAccountId;
    const lastFour = created?.lastFourAccountNumber ?? safeLastFour(accountNumber);
    const bankName = created?.bankName ?? null;
    await client.query(
      `INSERT INTO public.payment_provider_methods
        (tenant_id, provider, environment, provider_account_id, provider_bank_account_id,
         external_recipient_id, bank_name, account_type, last_four, holder_name,
         verification_status, connection_status, can_send, can_receive, connected_at, provider_metadata)
       VALUES ($1::uuid, '${paymentProvider()}', 'sandbox', $2, $3, $4::uuid, $5, $6, $7, $8, 'unverified', 'connected', false, true, now(), $9::jsonb)
       ON CONFLICT (provider, environment, provider_bank_account_id) DO UPDATE SET last_four = EXCLUDED.last_four`,
      [
        recipient.tenant_id, accountId, bankAccountId, recipient.id, bankName, bankAccountType, lastFour, holderName,
        JSON.stringify(sanitize({ status: created?.status, source: 'recipient_manual_entry' })),
      ],
    );
    await client.query(
      `UPDATE public.external_payment_recipients
       SET bank_linked_at = now(), provider_bank_name = $2, provider_last_four = $3, onboarding_status = 'awaiting_verification'
       WHERE id = $1::uuid`,
      [recipient.id, bankName, lastFour],
    );
    return jsonResult({
      success: true, bank_account_id: bankAccountId, bank_name: bankName, last_four: lastFour, liveProviderCalled: true,
    });
  },
};

export const recipientBankVerify = {
  run: async ({ client, body, fetchImpl }) => {
    const token = String(body?.token ?? '');
    const action = String(body?.action ?? '').toLowerCase();
    if (!token) return fail('token is required', 400);
    if (action !== 'initiate' && action !== 'confirm') return fail('action must be initiate or confirm.', 400);
    const recipient = (await client.query(
      `SELECT * FROM public.external_payment_recipients WHERE secure_token = $1`,
      [token],
    )).rows[0];
    if (!recipient) return fail('This link is not valid.', 404);
    if (recipient.token_expires_at && new Date(recipient.token_expires_at) < new Date()) {
      return fail('This link has expired. Ask the sender for a new one.', 410);
    }
    if (!recipient.provider_account_id) return fail('This payment setup is not ready yet.', 409);
    const accountId = recipient.provider_account_id;
    const account = await moovFetch(`/accounts/${accountId}`, { scopes: scopes.accountRead(accountId), fetchImpl });
    let capabilities = [];
    let capsOk = false;
    try {
      const caps = await moovFetch(`/accounts/${accountId}/capabilities`, { scopes: scopes.capabilitiesRead(accountId), fetchImpl });
      capabilities = Array.isArray(caps) ? caps : caps?.capabilities || [];
      capsOk = true;
    } catch { /* unread */ }
    const blocked = recipientBankVerifyBlocked({
      tosAccepted: liveTosAccepted(account),
      tosOutstanding: capsOk ? tosRequirementOutstanding(capabilities) : true,
      identityOutstanding: capsOk ? identityRequirementsOutstanding(capabilities) : [],
    });
    if (blocked) return fail(blocked.error, blocked.statusCode);
    let banks = [];
    try {
      const payload = await moovFetch(`/accounts/${accountId}/bank-accounts`, { scopes: scopes.bankAccountsRead(accountId), fetchImpl });
      banks = Array.isArray(payload) ? payload : payload?.bankAccounts || [];
    } catch {
      return fail('moov_bank_list_failed', 502);
    }
    const liveBank = banks[0];
    const liveBankId = String(liveBank?.bankAccountID ?? liveBank?.bankAccountId ?? '');
    if (!liveBankId) return fail('bank_required', 409);
    const swapped = rejectBrowserBankSubstitution({
      recipientAccountId: accountId,
      liveBankAccountId: liveBankId,
      requestedAccountId: body.account_id ?? body.accountId ?? null,
      requestedBankAccountId: body.bank_account_id ?? body.bankAccountId ?? null,
    });
    if (swapped) return fail(swapped.error, swapped.statusCode);
    let liveVerify = null;
    try {
      liveVerify = await moovFetch(`/accounts/${accountId}/bank-accounts/${liveBankId}/verify`, {
        scopes: scopes.bankAccountsRead(accountId), fetchImpl,
      });
    } catch { /* not initiated */ }
    const interpreted = interpretRecipientBankVerification({ bank: liveBank, verification: liveVerify });
    if (action === 'initiate') {
      if (interpreted.verified) {
        return jsonResult({
          success: true, already_verified: true,
          complete: recipientOnboardingCompleteFromMoov({
            account, banks, capabilities, capabilitiesReadOk: capsOk,
          }),
          liveProviderCalled: true, account_id: accountId,
        });
      }
      if (!shouldInitiateInstantMicroDeposit({ bank: liveBank, verification: liveVerify })) {
        return jsonResult({
          success: true, already_initiated: true, initiated: interpreted.initiated,
          complete: false, liveProviderCalled: true, account_id: accountId,
        });
      }
      try {
        await moovFetch(`/accounts/${accountId}/bank-accounts/${liveBankId}/verify`, {
          method: 'POST', scopes: scopes.bankAccountsWrite(accountId), fetchImpl,
        });
      } catch (e) {
        if (!initiateAlreadyOpenError(e.message)) return fail('initiate_failed', 502);
      }
      return jsonResult({ success: true, initiated: true, complete: false, liveProviderCalled: true, account_id: accountId });
    }
    const verifyBody = moovInstantVerifyBody(body?.code);
    if (!verifyBody) return fail('Enter the 4-digit verification code.', 400);
    if (interpreted.verified) {
      return jsonResult({ success: true, already_verified: true, complete: true, liveProviderCalled: true, account_id: accountId });
    }
    try {
      await moovFetch(`/accounts/${accountId}/bank-accounts/${liveBankId}/verify`, {
        method: 'PUT', scopes: scopes.bankAccountsWrite(accountId), body: verifyBody, fetchImpl,
      });
    } catch {
      return fail('verification_failed', 409, { message: 'That code did not match. Check the $0.01 deposit descriptor and try again.' });
    }
    const refreshed = await moovFetch(`/accounts/${accountId}/bank-accounts/${liveBankId}`, {
      scopes: scopes.bankAccountsRead(accountId), fetchImpl,
    }).catch(() => null);
    if (!refreshed) return fail('moov_bank_get_failed', 502);
    if (providerVerifySuccessIsNotComplete({ httpOk: true, bank: refreshed }) || !liveBankVerified([refreshed])) {
      return fail('bank_not_verified', 502);
    }
    return jsonResult({
      success: true,
      complete: recipientOnboardingCompleteFromMoov({
        account, banks: [refreshed], capabilities, capabilitiesReadOk: capsOk,
      }),
      bank_status: 'verified',
      liveProviderCalled: true,
      account_id: accountId,
    });
  },
};

export const recipientDisconnect = {
  run: async ({ client, body, ctx, fetchImpl }) => {
    const id = body.recipient_id || body.external_recipient_id;
    if (!id) return fail('recipient_id is required', 400);
    const recipient = (await client.query(
      `SELECT * FROM public.external_payment_recipients WHERE id = $1::uuid AND tenant_id = $2::uuid`,
      [id, ctx.tenantId],
    )).rows[0];
    if (!recipient) return fail('Recipient not found.', 404);
    if (recipient.provider_account_id) {
      await moovFetch(`/accounts/${recipient.provider_account_id}`, {
        method: 'PATCH', scopes: scopes.accountWrite(recipient.provider_account_id),
        body: { metadata: { checksops_disconnected: 'true' } }, fetchImpl,
      }).catch(() => {});
    }
    await client.query(
      `UPDATE public.external_payment_recipients SET onboarding_status = 'disconnected', disconnected_at = now() WHERE id = $1::uuid`,
      [id],
    );
    await client.query(
      `UPDATE public.payment_provider_methods SET connection_status = 'disconnected' WHERE external_recipient_id = $1::uuid`,
      [id],
    );
    return jsonResult({ success: true, liveProviderCalled: Boolean(recipient.provider_account_id) });
  },
};

export const onboardingLink = {
  requireAdmin: true,
  run: async ({ client, body, ctx, fetchImpl }) => {
    const account = await loadMoovAccount(client, ctx.tenantId, 'sandbox');
    if (!account?.provider_account_id) return fail('Set up the payment account first.', 409);
    const accountId = account.provider_account_id;
    const platformId = ctx.moovContext.sandboxPlatformAccountId || accountId;
    let feePlanCodes = [];
    try {
      const plans = await moovFetch(`/accounts/${platformId}/fee-plans`, {
        scopes: scopes.accountRead(platformId), fetchImpl,
      });
      const list = Array.isArray(plans) ? plans : plans?.feePlans ?? [];
      feePlanCodes = list.map((p) => p?.planCode ?? p?.code).filter((c) => typeof c === 'string').slice(0, 1);
    } catch { /* continue */ }
    const redirect = typeof body.return_url === 'string' && body.return_url.startsWith('http')
      ? body.return_url
      : 'https://checksops.com/payments?tab=settings';
    const invite = await moovFetch(`/accounts/${accountId}/onboarding-invites`, {
      method: 'POST', scopes: scopes.accountWrite(accountId), fetchImpl,
      apiVersion: MOOV_CAPABILITIES_API_VERSION,
      body: {
        returnURL: redirect,
        capabilities: [...MERCHANT_CAPABILITIES],
        ...(feePlanCodes.length ? { feePlanCodes } : {}),
      },
    }).catch(async (e) => {
      const alt = await moovFetch(`/accounts/${platformId}/onboarding-invites`, {
        method: 'POST', scopes: scopes.accountWrite(platformId), fetchImpl,
        apiVersion: MOOV_CAPABILITIES_API_VERSION,
        body: {
          accountID: accountId,
          returnURL: redirect,
          capabilities: [...MERCHANT_CAPABILITIES],
          ...(feePlanCodes.length ? { feePlanCodes } : {}),
        },
      }).catch(() => { throw e; });
      return alt;
    });
    const url = invite?.inviteURL ?? invite?.url ?? invite?.onboardingURL ?? null;
    await client.query(
      `UPDATE public.payment_provider_accounts SET last_synced_at = now() WHERE id = $1::uuid`,
      [account.id],
    );
    return jsonResult({ success: true, url, liveProviderCalled: true, headers: lastMoovRequestHeaders() });
  },
};

export const accountFiles = {
  run: async ({ client, body, ctx, fetchImpl }) => {
    const account = await loadMoovAccount(client, ctx.tenantId, 'sandbox');
    const accountId = account?.provider_account_id;
    if (!accountId) return fail('Set up your payment account first.', 409);
    const remote = await moovFetch(`/accounts/${accountId}/files`, {
      scopes: scopes.filesRead(accountId), fetchImpl,
    }).catch(() => []);
    const files = Array.isArray(remote) ? remote : remote?.files ?? [];
    if (body.sync !== false) {
      for (const f of files) {
        const fileID = f.fileID ?? f.fileId;
        if (!fileID) continue;
        await client.query(
          `INSERT INTO public.payment_provider_files
            (tenant_id, provider, environment, provider_account_id, provider_file_id,
             file_purpose, file_name, file_size_bytes, provider_status, provider_metadata)
           VALUES ($1::uuid, '${paymentProvider()}', 'sandbox', $2, $3, $4, $5, $6, $7, $8::jsonb)
           ON CONFLICT (provider, environment, provider_file_id) DO UPDATE SET
             provider_status = EXCLUDED.provider_status, file_name = EXCLUDED.file_name`,
          [
            ctx.tenantId, accountId, fileID, f.filePurpose ?? 'business_verification',
            f.fileName ?? 'document', f.fileSizeBytes ?? null, f.status ?? null,
            JSON.stringify(sanitize(f)),
          ],
        ).catch(() => {});
      }
    }
    const local = (await client.query(
      `SELECT * FROM public.payment_provider_files WHERE tenant_id = $1::uuid AND provider = '${paymentProvider()}' AND environment = 'sandbox' ORDER BY created_at DESC`,
      [ctx.tenantId],
    )).rows;
    return jsonResult({ success: true, files: local, liveProviderCalled: true });
  },
};

export const accountFileUpload = {
  requireAdmin: true,
  run: async ({ client, mapping, body, ctx, fetchImpl }) => {
    const account = await loadMoovAccount(client, ctx.tenantId, 'sandbox');
    if (!account?.provider_account_id) return fail('Set up your payment account first.', 409);
    const fileB64 = body.file_base64 || body.file;
    const fileName = body.file_name || 'document.pdf';
    const purpose = body.file_purpose || 'business_verification';
    if (!fileB64) return fail('A document file is required.', 400);
    const accountId = account.provider_account_id;
    const uploaded = await moovFetch(`/accounts/${accountId}/files`, {
      method: 'POST', scopes: scopes.filesWrite(accountId), fetchImpl,
      body: { fileName, filePurpose: purpose, file: fileB64 },
    });
    const fileID = uploaded?.fileID ?? uploaded?.fileId;
    const row = (await client.query(
      `INSERT INTO public.payment_provider_files
        (tenant_id, provider, environment, provider_account_id, provider_file_id,
         file_purpose, file_name, uploaded_by, provider_status, provider_metadata)
       VALUES ($1::uuid, '${paymentProvider()}', 'sandbox', $2, $3, $4, $5, $6::uuid, $7, $8::jsonb)
       RETURNING *`,
      [
        ctx.tenantId, accountId, fileID, purpose, fileName, mapping.application_user_id,
        uploaded?.status ?? 'pending', JSON.stringify(sanitize(uploaded ?? {})),
      ],
    )).rows[0];
    return jsonResult({ success: true, file: row, liveProviderCalled: true });
  },
};

export const accountFileView = {
  run: async ({ client, body, ctx }) => {
    const fileId = String(body?.file_id ?? '');
    if (!fileId) return fail('tenant_id and file_id are required', 400);
    const row = (await client.query(
      `SELECT storage_path, file_name FROM public.payment_provider_files
       WHERE id = $1::uuid AND tenant_id = $2::uuid`,
      [fileId, ctx.tenantId],
    )).rows[0];
    if (!row?.storage_path) return fail('No viewable copy is stored for this document.', 404);
    return jsonResult({
      success: true, file_name: row.file_name ?? 'document',
      url: null, storage_path: row.storage_path,
      message: 'AWS file view returns the stored path. Signed S3 URLs are an INTENTIONAL AWS storage improvement pending the storage bridge.',
      liveProviderCalled: false,
    });
  },
};

/**
 * Moov sweep-config PATCH body.
 * Status values are Moov's documented SweepConfig status enum only:
 * https://docs.moov.io/api/money-movement/sweeps/patch-config/
 * Possible values: `enabled`, `disabled`. Re-enable the existing config;
 * do not POST a replacement.
 */
export function sweepConfigPatchBody(action, body = {}, methods = null) {
  if (action === 'disable') return { status: 'disabled' };
  if (action === 'enable') return { status: 'enabled' };
  // update: only the fields the provider takes, never the request body as sent by the page.
  return sweepSettingsBody(body, methods);
}

/** Dollars as the provider's decimal string ("125.00") from whole cents. */
export function sweepMinimumBalance(cents) {
  const n = Math.max(0, Math.round(Number(cents) || 0));
  return (n / 100).toFixed(2);
}

/** The sweep fields the page chose, in the provider's shape. */
export function sweepSettingsBody(body = {}, methods = null) {
  const out = {
    status: String(body?.status ?? 'enabled').toLowerCase() === 'disabled' ? 'disabled' : 'enabled',
    minimumBalance: sweepMinimumBalance(body?.minimum_balance_cents),
  };
  if (methods?.push) out.pushPaymentMethodID = methods.push;
  if (methods?.pull) out.pullPaymentMethodID = methods.pull;
  const descriptor = typeof body?.statement_descriptor === 'string' ? body.statement_descriptor.trim() : '';
  if (descriptor) out.statementDescriptor = descriptor;
  return out;
}

/**
 * The payment methods of the tenant's own settlement bank for a sweep: push = the payout speed the
 * page chose (one of SWEEP_PUSH_RAIL_PREFERENCE), pull = that bank's ACH debit. Same sources as the
 * sweep snapshot (the stored bank row, then the provider's payment methods for that bank only).
 */
export async function resolveSweepPaymentMethods({ client, tenantId, environment, accountId, pushRail, fetchImpl }) {
  const local = (await client.query(
    `SELECT id, provider_payment_method_id, provider_bank_account_id, bank_name, last_four,
            is_default, connection_status, verification_status, rail_payment_method_ids
     FROM public.payment_provider_methods
     WHERE tenant_id = $1::uuid AND provider = '${paymentProvider()}' AND environment = $2
       AND external_recipient_id IS NULL
     ORDER BY is_default DESC NULLS LAST, created_at DESC NULLS LAST`,
    [tenantId, environment],
  )).rows;
  const bank = pickSettlementMethod(local);
  const methods = await moovFetch(`/accounts/${accountId}/payment-methods`, {
    scopes: scopes.paymentMethodsRead(accountId), fetchImpl,
  });
  const railMap = {
    ...(bank?.rail_payment_method_ids && typeof bank.rail_payment_method_ids === 'object' ? bank.rail_payment_method_ids : {}),
    ...railsFromPaymentMethods(Array.isArray(methods) ? methods : [], bank?.provider_bank_account_id ?? null),
  };
  const rail = SWEEP_PUSH_RAIL_PREFERENCE.includes(pushRail) ? pushRail : null;
  return { push: rail ? railMap[rail] ?? null : null, pull: railMap[SWEEP_PULL_RAIL] ?? null, rail };
}

export const sweepConfig = {
  run: async ({ client, body, ctx, fetchImpl }) => {
    const resolved = await resolveSweepAccount({ client, ctx });
    if (!resolved.ok) {
      return fail(resolved.message || resolved.error, resolved.statusCode, { error: resolved.error });
    }
    const environment = resolved.environment;
    const accountId = resolved.account.provider_account_id;
    const action = String(body?.action ?? 'get');
    const walletType = body?.wallet_type || 'operating';
    if (action === 'list' || action === 'get') {
      const snapshot = await readSweepSnapshot({
        client,
        tenantId: ctx.tenantId,
        accountId,
        environment,
        walletType,
        fetchImpl,
      });
      return jsonResult({
        success: true,
        ...snapshot,
        liveProviderCalled: true,
        environment,
      });
    }
    if (action === 'sweeps') {
      const wallet = await readWallet(client, ctx.tenantId, environment, walletType);
      const history = await readSweepHistory({
        accountId,
        walletId: wallet?.provider_wallet_id,
        fetchImpl,
      });
      return jsonResult({
        success: true,
        sweeps: history.sweeps,
        historyUnavailable: history.historyUnavailable,
        liveProviderCalled: !history.historyUnavailable,
        environment,
      });
    }
    // Owner policy: every member of the tenant is a user with the same rights; partners and other tenants do not act.
    // Only the caller's own membership of ctx.tenantId counts (any role value).
    const member = (ctx.memberships || []).some((m) => String(m?.tenant_id) === String(ctx.tenantId));
    if (!member) {
      return fail('Only a member of this organization can change sweeps', 403, {
        error: 'not_a_member',
      });
    }
    // The page sends a payout speed (push_rail); the provider takes the bank's payment method ids.
    const chooseMethods = async () => {
      const methods = await resolveSweepPaymentMethods({
        client, tenantId: ctx.tenantId, environment, accountId, pushRail: body?.push_rail, fetchImpl,
      });
      if (!methods.rail) return { error: fail('Choose a payout speed first.', 400, { code: 'push_rail_required' }) };
      if (!methods.push || !methods.pull) {
        return {
          error: fail('Your bank is not ready for automatic payouts yet. Connect and verify it first.', 409, {
            code: 'settlement_bank_not_ready',
          }),
        };
      }
      return { methods };
    };
    if (action === 'create') {
      // Production never creates a provider wallet here: it uses the recorded one (WalletOps refresh).
      const wallet = environment === 'production'
        ? await readWallet(client, ctx.tenantId, environment, walletType)
        : await syncWallet(client, { tenantId: ctx.tenantId, accountId, environment, fetchImpl });
      if (!wallet?.provider_wallet_id) {
        return fail('Refresh your wallet first, then turn on automatic payouts.', 409, { code: 'wallet_missing' });
      }
      const chosen = await chooseMethods();
      if (chosen.error) return chosen.error;
      const created = await moovFetch(`/accounts/${accountId}/sweep-configs`, {
        method: 'POST', scopes: [`/accounts/${accountId}/wallets.write`], fetchImpl,
        body: { walletID: wallet.provider_wallet_id, ...sweepSettingsBody(body, chosen.methods) },
      });
      return jsonResult({ success: true, config: created, liveProviderCalled: true, environment });
    }
    if (action === 'update' || action === 'disable' || action === 'enable') {
      const wallet = await readWallet(client, ctx.tenantId, environment, walletType);
      let id = body.sweep_config_id;
      if (!id) {
        const listed = await moovFetch(`/accounts/${accountId}/sweep-configs`, {
          scopes: [`/accounts/${accountId}/wallets.read`], fetchImpl,
        }).catch(() => []);
        const rows = Array.isArray(listed) ? listed : [];
        const match = matchSweepForWallet(rows, wallet?.provider_wallet_id);
        id = match?.sweepConfigID ?? match?.sweepConfigId ?? null;
      }
      if (!id) {
        return fail(
          action === 'enable'
            ? 'There is no automatic payout to turn on.'
            : 'There is no automatic payout to turn off.',
          404,
        );
      }
      let methods = null;
      if (action === 'update') {
        const chosen = await chooseMethods();
        if (chosen.error) return chosen.error;
        methods = chosen.methods;
      }
      const updated = await moovFetch(`/accounts/${accountId}/sweep-configs/${id}`, {
        method: 'PATCH', scopes: [`/accounts/${accountId}/wallets.write`], fetchImpl,
        body: sweepConfigPatchBody(action, body, methods),
      });
      return jsonResult({ success: true, config: updated, liveProviderCalled: true, environment });
    }
    return fail('Unknown sweep action', 400);
  },
};

const INVOICE_API_VERSION = 'v2026.07.00';

const isModuleNotFound = (error) => error?.code === 'ERR_MODULE_NOT_FOUND';

/**
 * Original moov-invoice port (create / list only). Kept as the fallback for a
 * bundle without invoice-actions.mjs / invoice-provider.mjs (production until
 * a rebuilt ZIP), so that bundle keeps today's behavior.
 */
/**
 * Production sweep saves (create / update / disable / enable) on the tenant's own production
 * account: the same sweepConfig code staging runs, bound to the production context. Any member
 * of the tenant (sweepConfig checks it); money tables are written under the money-write flag.
 * providers.mjs routes here only while AWS_MOOV_SWEEP_WRITE_PRODUCTION_ENABLED is "true".
 */
export const SWEEP_WRITE_PRODUCTION_FLAG = 'AWS_MOOV_SWEEP_WRITE_PRODUCTION_ENABLED';
export const moovSweepWriteProductionEnabled = () => (
  String(process.env[SWEEP_WRITE_PRODUCTION_FLAG] || '') === 'true'
);

export async function handleProductionSweepWrite(event, deps = {}) {
  const { withIdentityWrite } = await import('../../data.mjs');
  const { moovProductionReadContext } = await import('./caller.mjs');
  const { withMoovContext } = await import('./moov-client.mjs');
  const { setMoneyWriteFlag } = await import('../../money-write-flag.mjs');
  return withIdentityWrite(event, async ({ client, mapping, claims, body, spoof }) => {
    const ctx = await moovProductionReadContext({
      client,
      mapping,
      body,
      requireAdmin: false,
      loadProviderSecrets: deps.loadProviderSecrets,
    });
    const caller = { spoofFieldsIgnored: spoof, applicationUserId: mapping.application_user_id };
    if (ctx.error) return { ...ctx, ...caller };
    await setMoneyWriteFlag(client);
    const fetchImpl = deps.fetchImpl || fetch;
    let result;
    try {
      result = await withMoovContext({ ...ctx.moovContext, fetchImpl }, () => sweepConfig.run({
        client, body, ctx, fetchImpl,
      }));
    } catch (error) {
      if (!(error instanceof MoovError)) throw error;
      const message = 'The payment provider did not accept the automatic payout settings.';
      result = fail(message, error.status >= 400 && error.status < 500 ? error.status : 502, {
        code: 'payment_provider_error',
      });
    }
    return { ...result, ...caller, authUid: mapping.application_user_id, cognitoSub: claims.sub, environment: 'production' };
  }, deps);
}

export const legacyInvoice = {
  run: async ({ client, body, ctx, fetchImpl }) => {
    const account = await loadMoovAccount(client, ctx.tenantId, 'sandbox');
    if (!account?.provider_account_id) return fail('Set up your payment account first.', 409);
    const accountId = account.provider_account_id;
    const action = body.action || 'create';
    if (action === 'list') {
      const data = await moovFetch(`/accounts/${accountId}/invoices`, {
        scopes: [`/accounts/${accountId}/invoices.read`], apiVersion: INVOICE_API_VERSION, fetchImpl,
      });
      return jsonResult({ success: true, invoices: data, liveProviderCalled: true, apiVersion: INVOICE_API_VERSION });
    }
    const items = Array.isArray(body.line_items) ? body.line_items : [];
    if (!items.length) return fail('At least one line item is required', 400);
    const created = await moovFetch(`/accounts/${accountId}/invoices`, {
      method: 'POST',
      scopes: [`/accounts/${accountId}/invoices.write`],
      apiVersion: INVOICE_API_VERSION,
      fetchImpl,
      body: {
        customer: body.customer || {},
        lineItems: items.map((i) => ({
          name: i.name,
          quantity: i.quantity ?? 1,
          unitPrice: { currency: 'USD', valueDecimal: Number(i.unit_price).toFixed(2) },
        })),
      },
    });
    return jsonResult({
      success: true, invoice: created, liveProviderCalled: true,
      apiVersion: INVOICE_API_VERSION,
      note: 'Production moov-invoice pins v2026.07.00 for invoices only. Platform transfers remain v2024.01.00.',
    });
  },
};

const LEGACY_INVOICE_ACTIONS = new Set(['create', 'list']);

/**
 * Invoice lifecycle (create, create_and_send, send, resend, cancel, delete,
 * sync, recover; persisted to moov_invoices / moov_invoice_customers) through
 * invoice-actions.mjs → invoice-provider.mjs. Any tenant member may act; the
 * identity and tenant checks stay in moovParityContext.
 */
export const invoice = {
  run: async (args) => {
    const { client, body, ctx, fetchImpl } = args;
    try {
      // Optional module (absent from the production bundle until a rebuilt ZIP):
      // a missing module is handled below, so it is not a destructured import.
      const invoiceActions = await import('../../invoice-actions.mjs');
      return await invoiceActions.runInvoiceAction({
        client,
        body,
        tenantId: ctx.tenantId,
        userId: ctx.userId,
        environment: ctx.environment || 'sandbox',
        liveProvider: false,
        fetchImpl,
      });
    } catch (error) {
      if (!isModuleNotFound(error)) throw error;
    }
    // The lifecycle modules are not in this bundle: only create and list exist.
    const action = body?.action || 'create';
    if (!LEGACY_INVOICE_ACTIONS.has(action)) {
      return fail('invoice_lifecycle_unavailable', 503, {
        message: 'This invoice action is not available yet.',
        action: String(action),
        liveProviderCalled: false,
      });
    }
    return legacyInvoice.run(args);
  },
};

/*
 * Platform Finance read views (ported from the live-only platform-finance.mjs
 * read model): status / overview / wallet / pnl on the platform's own Moov
 * account. Read-only; every write is refused. The platform-owner gate stays
 * in platformBank / platformTreasury.
 */
const PLATFORM_FINANCE_READ_ACTIONS = new Set(['status', 'overview', 'wallet', 'pnl']);

const platformFinanceWriteBlocked = (action) => fail(
  'Platform Finance writes are disabled. Bank attach, verification, ACH, and fee collection are not available in this phase.',
  403,
  {
    write_blocked: true,
    action: String(action || ''),
    liveProviderCalled: false,
    ach_initiated: false,
    fee_pull: false,
    bankAccountAddInvoked: false,
  },
);

const centsFromBalance = (balance) => {
  if (!balance) return 0;
  if (balance.valueDecimal != null) return Math.round(Number(balance.valueDecimal) * 100);
  return Number(balance.value ?? 0);
};

const walletIdOf = (wallet) => wallet?.walletID ?? wallet?.walletId ?? wallet?.id ?? null;

const isOperatingWallet = (wallet) => {
  const type = String(wallet?.walletType ?? wallet?.wallet_type ?? wallet?.name ?? '').toLowerCase();
  return type === 'operating' || type === 'default' || type.includes('operating') || type === 'moov-wallet';
};

/** Deterministic platform wallet selection; never wallets[0] when more than one candidate remains. */
const selectPlatformWallet = (wallets, { environment, platformAccountId }) => {
  const rows = Array.isArray(wallets) ? wallets.filter(Boolean) : [];
  const accountFiltered = rows.filter((wallet) => {
    const accountId = wallet?.accountID ?? wallet?.accountId ?? wallet?.provider_account_id ?? null;
    if (!platformAccountId || !accountId) return true;
    return String(accountId) === String(platformAccountId);
  });
  const operating = accountFiltered.filter(isOperatingWallet);
  const pool = operating.length > 0 ? operating : accountFiltered;
  if (pool.length === 0) return { wallet: null, reason: 'not_found', warning: null };
  if (pool.length > 1) {
    return {
      wallet: null,
      reason: 'ambiguous_wallet',
      warning: `Multiple ${environment} platform wallets for the ChecksOps facilitator.`,
    };
  }
  return { wallet: pool[0], reason: 'selected', warning: null };
};

const publicProviderBanks = (banks) => (Array.isArray(banks) ? banks : []).map((bank) => ({
  bank_account_id: bank.bankAccountID ?? bank.bankAccountId ?? null,
  bank_name: bank.bankName ?? null,
  last_four: bank.lastFourAccountNumber ?? null,
  bank_account_type: bank.bankAccountType ?? null,
  holder_name: bank.holderName ?? null,
  status: bank.status ?? null,
}));

const composePlatformBankDisplay = ({ providerBanks = [], localMethods = [] }) => {
  const byId = new Map();
  for (const bank of providerBanks) {
    const bankAccountId = bank.bank_account_id;
    if (!bankAccountId) continue;
    byId.set(String(bankAccountId), {
      id: bankAccountId,
      bank_account_id: bankAccountId,
      bank_name: bank.bank_name,
      last_four: bank.last_four,
      account_type: bank.bank_account_type,
      holder_name: bank.holder_name,
      verification_status: String(bank.status ?? 'unknown').toLowerCase(),
      connection_status: String(bank.status || '').toLowerCase() === 'verified' ? 'connected' : 'pending',
      is_default: false,
      connected_at: null,
      micro_deposit: null,
      source: 'moov',
    });
  }
  for (const method of localMethods) {
    const bankAccountId = method.bank_account_id || method.id;
    if (!bankAccountId) continue;
    const key = String(bankAccountId);
    const existing = byId.get(key);
    byId.set(key, {
      id: method.id || existing?.id || bankAccountId,
      bank_account_id: key,
      bank_name: existing?.bank_name || method.bank_name || null,
      last_four: existing?.last_four || method.last_four || null,
      account_type: existing?.account_type || method.account_type || null,
      holder_name: existing?.holder_name || method.holder_name || null,
      verification_status: String(existing?.verification_status || method.verification_status || 'unknown').toLowerCase(),
      connection_status: existing?.connection_status || method.connection_status || 'pending',
      is_default: Boolean(method.is_default || existing?.is_default),
      connected_at: method.connected_at || existing?.connected_at || null,
      micro_deposit: method.micro_deposit || existing?.micro_deposit || null,
      source: existing ? 'moov+local' : 'local',
    });
  }
  return [...byId.values()];
};

const loadLocalPlatformMethods = async (client, environment, accountId) => {
  if (!accountId) return [];
  try {
    const { rows } = await client.query(
      `SELECT id, provider_bank_account_id, bank_name, last_four, account_type, holder_name,
              verification_status, connection_status, is_default, connected_at, provider_metadata
         FROM public.payment_provider_methods
        WHERE provider = '${paymentProvider()}'
          AND environment = $1
          AND provider_account_id = $2
          AND is_platform = true
          AND tenant_id IS NULL
          AND external_recipient_id IS NULL
        ORDER BY created_at DESC NULLS LAST`,
      [environment, accountId],
    );
    return (rows || []).map((row) => ({
      id: row.id,
      bank_account_id: row.provider_bank_account_id,
      bank_name: row.bank_name,
      last_four: row.last_four,
      account_type: row.account_type,
      holder_name: row.holder_name,
      verification_status: row.verification_status,
      connection_status: row.connection_status,
      is_default: row.is_default,
      connected_at: row.connected_at,
      micro_deposit: row.provider_metadata?.micro_deposit ?? null,
    }));
  } catch {
    return [];
  }
};

const platformStatusPayload = async ({ client, accountId, environment, fetchImpl }) => {
  const warnings = [];
  let profile = null;
  let capabilities = [];
  let providerBanks = [];
  try {
    profile = await moovFetch(`/accounts/${accountId}`, { scopes: scopes.accountRead(accountId), fetchImpl });
  } catch (error) {
    warnings.push(`profile: ${error.message}`);
  }
  try {
    capabilities = await moovFetch(`/accounts/${accountId}/capabilities`, {
      scopes: scopes.capabilitiesRead(accountId), fetchImpl,
    });
  } catch (error) {
    warnings.push(`capabilities: ${error.message}`);
  }
  try {
    providerBanks = await moovFetch(`/accounts/${accountId}/bank-accounts`, {
      scopes: scopes.bankAccountsRead(accountId), fetchImpl,
    });
  } catch (error) {
    warnings.push(`bank-accounts: ${error.message}`);
  }
  const provider_bank_accounts = publicProviderBanks(providerBanks);
  const localMethods = await loadLocalPlatformMethods(client, environment, accountId);
  return {
    success: true,
    environment,
    platform_account_id: accountId,
    identity: 'checksops_facilitator',
    tenant_context_used: false,
    profile: {
      displayName: profile?.profile?.business?.name ?? profile?.displayName ?? null,
      accountType: profile?.accountType ?? null,
      verificationStatus: profile?.verificationStatus ?? profile?.verification?.status ?? null,
    },
    capabilities: (Array.isArray(capabilities) ? capabilities : []).map((item) => ({
      capability: item.capability,
      status: item.status,
    })),
    provider_bank_accounts,
    methods: composePlatformBankDisplay({ providerBanks: provider_bank_accounts, localMethods }),
    warnings,
    liveProviderCalled: true,
    ach_initiated: false,
    fee_pull: false,
    bankAccountAddInvoked: false,
  };
};

// Wallet and wallet-transaction reads need the wallets read scope (as moov-wallet.mjs),
// not profile.read.
const walletsReadScopes = (id) => [`/accounts/${id}/wallets.read`];

const platformWalletPayload = async ({ accountId, environment, fetchImpl }) => {
  const warnings = [];
  let wallets = [];
  try {
    wallets = await moovFetch(`/accounts/${accountId}/wallets`, { scopes: walletsReadScopes(accountId), fetchImpl });
  } catch (error) {
    warnings.push(`wallets: ${error.message}`);
  }
  const selected = selectPlatformWallet(wallets, { environment, platformAccountId: accountId });
  if (selected.warning) warnings.push(selected.warning);
  const wallet = selected.wallet;
  const walletId = walletIdOf(wallet);
  let transactions = [];
  if (walletId) {
    try {
      transactions = await moovFetch(`/accounts/${accountId}/wallets/${walletId}/transactions?count=25`, {
        scopes: walletsReadScopes(accountId), fetchImpl,
      });
    } catch (error) {
      warnings.push(`transactions: ${error.message}`);
    }
  }
  return {
    wallet_id: walletId,
    available_cents: centsFromBalance(wallet?.availableBalance),
    pending_cents: centsFromBalance(wallet?.pendingBalance),
    currency: wallet?.availableBalance?.currency ?? 'USD',
    setup_required: !walletId,
    selection_reason: selected.reason,
    transactions: (Array.isArray(transactions) ? transactions : []).map((item) => ({
      id: item.walletTransactionID ?? item.transactionID ?? null,
      type: item.transactionType ?? null,
      status: item.status ?? null,
      amount_cents: Number(item.grossAmount ?? item.netAmount ?? 0),
      available_balance_cents: Number(item.availableBalance ?? 0),
      created_at: item.createdOn ?? item.completedOn ?? null,
      memo: item.memo ?? item.sourceType ?? null,
    })),
    warnings,
  };
};

const platformPnlPayload = async (client) => {
  const empty = () => ({
    fees_cents: 0, transfer_fees_cents: 0, provider_cost_cents: 0, volume_cents: 0, transfer_count: 0,
  });
  const since = new Date();
  since.setMonth(since.getMonth() - 11);
  since.setDate(1);
  const sinceIso = new Date(Date.UTC(since.getUTCFullYear(), since.getUTCMonth(), 1)).toISOString();
  let tenants = [];
  let fees = [];
  let transfers = [];
  try {
    tenants = (await client.query('SELECT id, name FROM public.tenants')).rows;
  } catch { /* optional */ }
  try {
    fees = (await client.query(
      `SELECT tenant_id, amount_cents, occurred_at, fee_code, status
         FROM public.platform_fee_line_items
        WHERE occurred_at >= $1`,
      [sinceIso],
    )).rows;
  } catch { /* optional */ }
  try {
    transfers = (await client.query(
      `SELECT tenant_id, amount_cents, provider_fee_cents, platform_fee_cents, status, created_at
         FROM public.payment_transfers
        WHERE created_at >= $1`,
      [sinceIso],
    )).rows;
  } catch { /* optional */ }

  const nameById = new Map((tenants || []).map((row) => [row.id, row.name]));
  // pg returns timestamptz as Date; String(Date) does not start with YYYY-MM.
  const monthOf = (value) => {
    const at = value ? new Date(value) : null;
    return at && !Number.isNaN(at.getTime()) ? at.toISOString().slice(0, 7) : 'unknown';
  };
  const byMonth = new Map();
  const byTenant = new Map();
  const bump = (map, key) => {
    if (!map.has(key)) map.set(key, empty());
    return map.get(key);
  };
  for (const fee of fees || []) {
    if (String(fee.status || '').toLowerCase() === 'void') continue;
    const amount = Number(fee.amount_cents || 0);
    bump(byMonth, monthOf(fee.occurred_at)).fees_cents += amount;
    bump(byTenant, fee.tenant_id || 'unassigned').fees_cents += amount;
  }
  for (const transfer of transfers || []) {
    const status = String(transfer.status || '').toLowerCase();
    if (['failed', 'cancelled', 'canceled'].includes(status)) continue;
    for (const bucket of [bump(byMonth, monthOf(transfer.created_at)), bump(byTenant, transfer.tenant_id || 'unassigned')]) {
      bucket.transfer_fees_cents += Number(transfer.platform_fee_cents || 0);
      bucket.provider_cost_cents += Number(transfer.provider_fee_cents || 0);
      bucket.volume_cents += Number(transfer.amount_cents || 0);
      bucket.transfer_count += 1;
    }
  }
  const shape = (bucket) => {
    const revenue = bucket.fees_cents + bucket.transfer_fees_cents;
    return { ...bucket, revenue_cents: revenue, profit_cents: revenue - bucket.provider_cost_cents };
  };
  const months = [...byMonth.entries()]
    .filter(([key]) => key !== 'unknown')
    .sort(([left], [right]) => (left < right ? -1 : 1))
    .map(([month, bucket]) => ({ month, ...shape(bucket) }));
  const tenantRows = [...byTenant.entries()]
    .map(([id, bucket]) => ({ tenant_id: id, tenant_name: nameById.get(id) ?? 'Unassigned', ...shape(bucket) }))
    .sort((left, right) => right.revenue_cents - left.revenue_cents);
  const totals = shape([...byTenant.values()].reduce((acc, bucket) => {
    acc.fees_cents += bucket.fees_cents;
    acc.transfer_fees_cents += bucket.transfer_fees_cents;
    acc.provider_cost_cents += bucket.provider_cost_cents;
    acc.volume_cents += bucket.volume_cents;
    acc.transfer_count += bucket.transfer_count;
    return acc;
  }, empty()));
  return { since: sinceIso, totals, months, tenants: tenantRows };
};

/** Read-only Platform Finance view for an authorized platform owner. */
const runPlatformFinanceRead = async ({ client, action, ctx, platformId, fetchImpl }) => {
  const environment = ctx.environment || 'sandbox';
  const base = {
    success: true,
    environment,
    identity: 'checksops_facilitator',
    tenant_context_used: false,
    ach_initiated: false,
    fee_pull: false,
  };
  if (action === 'status') {
    return jsonResult(await platformStatusPayload({ client, accountId: platformId, environment, fetchImpl }));
  }
  if (action === 'wallet') {
    return jsonResult({
      ...base,
      platform_account_id: platformId,
      wallet: await platformWalletPayload({ accountId: platformId, environment, fetchImpl }),
      liveProviderCalled: true,
    });
  }
  if (action === 'pnl') {
    return jsonResult({ ...base, pnl: await platformPnlPayload(client), liveProviderCalled: false });
  }
  const wallet = await platformWalletPayload({ accountId: platformId, environment, fetchImpl });
  const pnl = await platformPnlPayload(client);
  return jsonResult({
    ...base,
    platform_account_id: platformId,
    wallet,
    pnl,
    liveProviderCalled: true,
    bankAccountAddInvoked: false,
  });
};

export const platformBank = {
  requireAdmin: true,
  // Platform-level: the platform owner (is_platform_owner(), by identity)
  // only. Tenant members and global user_roles admins are refused.
  platformOwnerOnly: true,
  run: async ({ client, body, ctx, fetchImpl }) => {
    const owner = (await client.query('SELECT public.is_platform_owner() AS is_owner')).rows[0];
    if (owner?.is_owner !== true) return fail('Platform owner access required', 403);
    const platformId = ctx.moovContext.sandboxPlatformAccountId;
    if (!platformId) return fail('Facilitator account id is not configured.', 409);
    const action = body.action || 'list';
    if (PLATFORM_FINANCE_READ_ACTIONS.has(action)) {
      return runPlatformFinanceRead({ client, action, ctx, platformId, fetchImpl });
    }
    if (action === 'list' || action === 'get') {
      const banks = await moovFetch(`/accounts/${platformId}/bank-accounts`, {
        scopes: scopes.bankAccountsRead(platformId), fetchImpl,
      });
      return jsonResult({ success: true, banks, liveProviderCalled: true });
    }
    if (action === 'add') {
      // The platform bank is the platform's own Moov account. Adding a bank
      // here would go through bankAccountAdd, which targets a tenant's payment
      // account: refused, whether or not a tenant_id is supplied. Tenant banks
      // are added by the tenant's members.
      if (body?.tenant_id || body?.tenantId) {
        return fail('Platform bank actions never target a tenant account', 403, { error: 'tenant_target_refused' });
      }
      return fail('Adding the platform settlement bank is not available here', 409, { error: 'platform_bank_add_unavailable' });
    }
    return platformFinanceWriteBlocked(action);
  },
};

/**
 * Retired (owner decision 2026-10-17): ChecksOps fees are collected by Tenant
 * Management billing (tenant-billing-admin pulls what the tenant owes from the
 * tenant's account). A Moov recurring fee schedule would charge the tenant a
 * second time, so creating or changing one is refused for everyone, the
 * platform owner included. moov-fee-schedule-cancel stays (platform owner
 * only) so an existing schedule can be stopped.
 */
export const feeScheduleUpsert = {
  requireAdmin: true,
  platformOwnerOnly: true,
  run: async () => fail('Recurring Moov fee schedules are retired; fees are billed from Tenant Management.', 410, {
    error: 'fee_schedule_retired',
    liveProviderCalled: false,
  }),
};

export const feeScheduleCancel = {
  requireAdmin: true,
  platformOwnerOnly: true,
  run: async ({ client, body, ctx, fetchImpl }) => {
    // Owner decision (2026-10-17): ChecksOps' fees for a tenant are set by
    // the platform owner only (by email); tenant members never set them.
    if (ctx.isPlatformOwner !== true) {
      return fail('Platform owner access required', 403, { error: 'platform_owner_required' });
    }
    if (!ctx.tenantId) return fail('tenant_id is required', 400, { error: 'invalid_uuid', field: 'tenant_id' });
    const account = await loadMoovAccount(client, ctx.tenantId, 'sandbox');
    const facilitatorId = account?.provider_account_id
      ? await facilitatorAccountId(account.provider_account_id, fetchImpl)
      : null;
    if (body.schedule_id && facilitatorId) {
      await moovFetch(`/accounts/${facilitatorId}/transfers/schedules/${body.schedule_id}`, {
        method: 'DELETE', scopes: scopes.transfersWrite(facilitatorId), fetchImpl,
      }).catch(() => {});
    }
    if (body.fee_code) {
      await client.query(
        `UPDATE public.payment_fee_schedules SET status = 'canceled' WHERE tenant_id = $1::uuid AND fee_code = $2`,
        [ctx.tenantId, body.fee_code],
      ).catch(() => {});
    }
    return jsonResult({ success: true, liveProviderCalled: Boolean(body.schedule_id && facilitatorId) });
  },
};

export const feeRollup = {
  run: async ({ client, ctx }) => {
    const rows = (await client.query(
      `SELECT coalesce(sum(platform_fee_cents), 0)::bigint AS fees, count(*)::int AS transfers
       FROM public.payment_transfers WHERE tenant_id = $1::uuid AND environment = 'sandbox'`,
      [ctx.tenantId],
    )).rows[0];
    return jsonResult({ success: true, fees_cents: Number(rows?.fees || 0), transfers: rows?.transfers || 0, liveProviderCalled: false });
  },
};

export const bulkImportPreview = {
  requireAdmin: true,
  run: async () => jsonResult({
    success: true, rows: [], liveProviderCalled: false,
    message: 'Bulk import preview is diagnostic and not required for the current deposit/disburse flow.',
  }),
};

export const platformTreasury = {
  requireAdmin: true,
  // Platform-level: the platform owner only (see platformBank).
  platformOwnerOnly: true,
  run: async ({ client, body, ctx, fetchImpl }) => {
    const owner = (await client.query('SELECT public.is_platform_owner() AS is_owner')).rows[0];
    if (owner?.is_owner !== true) return fail('Platform owner access required', 403);
    const platformId = ctx.moovContext.sandboxPlatformAccountId;
    if (!platformId) return fail('Facilitator account id is not configured.', 409);
    const action = body?.action || 'list';
    if (PLATFORM_FINANCE_READ_ACTIONS.has(action)) {
      return runPlatformFinanceRead({ client, action, ctx, platformId, fetchImpl });
    }
    if (action !== 'list' && action !== 'get') return platformFinanceWriteBlocked(action);
    const wallets = await moovFetch(`/accounts/${platformId}/wallets`, {
      scopes: walletsReadScopes(platformId), fetchImpl,
    }).catch((e) => ({ error: e.message }));
    return jsonResult({ success: true, wallets, liveProviderCalled: true });
  },
};

export const homeownerDeductiblePay = {
  run: async ({ client, body, fetchImpl }) => {
    const token = String(body?.token ?? '');
    const amount = Number(body?.amount ?? 0);
    if (!token) return fail('token is required', 400);
    if (!Number.isFinite(amount) || amount <= 0) return fail('Amount must be greater than zero.', 400);
    const ledger = (await client.query(
      `SELECT * FROM public.homeowner_ledgers WHERE public_token = $1 LIMIT 1`,
      [token],
    )).rows[0];
    if (!ledger) return fail('This payment link is not valid.', 404);
    const account = await loadMoovAccount(client, ledger.tenant_id, 'sandbox');
    if (!account?.provider_account_id) return fail('The contractor payment account is not ready.', 409);
    const holderName = String(body?.holder_name ?? '').trim();
    const routingNumber = String(body?.routing_number ?? '').replace(/\D/g, '');
    const accountNumber = String(body?.account_number ?? '').replace(/\D/g, '');
    if (holderName.length < 2 || !/^\d{9}$/.test(routingNumber) || !/^\d{4,17}$/.test(accountNumber)) {
      return fail('Enter valid bank details.', 400);
    }
    const createdBank = await moovFetch(`/accounts/${account.provider_account_id}/bank-accounts`, {
      method: 'POST', scopes: scopes.bankAccountsWrite(account.provider_account_id), fetchImpl,
      body: {
        account: {
          holderName, holderType: 'individual', accountNumber, routingNumber,
          bankAccountType: body.bank_account_type === 'savings' ? 'savings' : 'checking',
        },
      },
    });
    return jsonResult({
      success: true, liveProviderCalled: true,
      last_four: createdBank?.lastFourAccountNumber ?? safeLastFour(accountNumber),
      amount_cents: Math.round(amount * 100),
      note: 'Homeowner deductible uses the production ACH debit path. Full account numbers are not stored.',
    });
  },
};

export const stakeholderResendVerification = {
  run: async ({ client, body, ctx, send }) => {
    const id = body.stakeholder_account_id;
    if (!id) return fail('stakeholder_account_id is required', 400);
    const account = (await client.query(
      `SELECT id, tenant_id, nickname, custname, verification_status, verification_recipient_email
       FROM public.stakeholder_accounts
       WHERE id = $1::uuid AND tenant_id = $2::uuid`,
      [id, ctx.tenantId],
    )).rows[0];
    if (!account) return fail('Account not found', 404);

    let to = normalizeEmail(body.recipient_email) || normalizeEmail(account.verification_recipient_email);
    if (!to) {
      let recipientRow = null;
      try {
        recipientRow = (await client.query(
          `SELECT email FROM public.external_payment_recipients
           WHERE stakeholder_account_id = $1::uuid
           ORDER BY updated_at DESC NULLS LAST LIMIT 1`,
          [id],
        )).rows[0];
      } catch {
        recipientRow = (await client.query(
          `SELECT email FROM public.external_payment_recipients
           WHERE stakeholder_account_id = $1::uuid LIMIT 1`,
          [id],
        )).rows[0];
      }
      to = normalizeEmail(recipientRow?.email);
    }
    if (!to) {
      return fail('No recipient email on file — edit the stakeholder and add their email first.', 400);
    }

    const token = randomUUID();
    const expiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();
    await client.query(
      `UPDATE public.stakeholder_accounts
       SET verification_token = $2,
           verification_token_expires_at = $3::timestamptz,
           verification_recipient_email = $4
       WHERE id = $1::uuid`,
      [id, token, expiresAt, to],
    );

    const verifyUrl = `${emailAssetOrigin()}/verify-account/${token}`;
    const branding = await resolveEmailBranding(client, { tenantId: account.tenant_id });
    const rendered = renderTransactionalTemplate('stakeholder-verify-account', {
      nickname: account.nickname,
      custname: account.custname,
      verifyUrl,
      branding,
    });
    const mailer = send || sendViaSesOrSink;
    let sendResult;
    try {
      sendResult = await mailer({
        to,
        subject: rendered.subject,
        html: rendered.html,
        text: rendered.text,
        from: branding.from,
        replyTo: branding.replyTo,
      });
    } catch (error) {
      return fail(String(error?.message || 'Failed to send verification email').slice(0, 240), 502, {
        emailed: false,
        liveProviderCalled: false,
      });
    }
    const invoked = Array.isArray(sendResult?.results) && sendResult.results.length > 0;
    if (!invoked) {
      return fail('Verification email was not sent', 502, {
        emailed: false,
        liveProviderCalled: false,
      });
    }

    await client.query(
      `UPDATE public.stakeholder_accounts SET verification_sent_at = now() WHERE id = $1::uuid`,
      [id],
    );

    return jsonResult({
      success: true,
      liveProviderCalled: false,
      emailed: true,
    });
  },
};

/**
 * Token-only lookup (UUID v4, exact match on moov_invoices.public_token,
 * sanitized response). Never by invoice id. The route itself is answered
 * before identity in moov-functions.mjs wrap.
 */
export const publicInvoice = {
  run: async ({ client, body }) => {
    let invoiceActions;
    try {
      // Optional module, as in invoice.run.
      invoiceActions = await import('../../invoice-actions.mjs');
    } catch (error) {
      if (!isModuleNotFound(error)) throw error;
      return fail('public_invoice_unavailable', 503, { message: 'Public invoice lookup is not available.' });
    }
    return invoiceActions.loadPublicInvoiceByToken(client, body?.token);
  },
};

export { randomUUID, MoovError };
