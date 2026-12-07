/**
 * moov-fee-plan-agreement: the platform owner sets up a tenant's fee plan agreement.
 *
 * A tenant's payment account has no fee plan until one of the plans the payment provider
 * offers the platform is agreed for it (POST /accounts/{accountID}/fee-plan-agreements).
 * Tenants never see or choose a plan; the platform owner does it for each tenant.
 *
 *   action 'status' (default)  read-only: the plans available to this tenant's account and
 *                              the agreements it already has. Nothing is written.
 *   action 'create'            creates the agreement for body.plan_id, then records the plan
 *                              on payment_provider_accounts and an audit row.
 *
 * - Platform owner only, both actions (public.is_platform_owner()); a member of the tenant
 *   is refused. tenant_id is required, as for every onboarding function.
 * - The environment comes from the tenant and server config (handlers.mjs), never the body.
 * - create needs terms_acknowledged: true. The provider requires the merchant to have
 *   accepted the fee plan terms before the agreement is created; the platform owner states
 *   that here and the statement is kept in the audit row.
 * - create is safe to repeat: an existing agreement for the same plan is returned (and the
 *   stored plan repaired) without a second POST. An agreement for a different plan is
 *   refused; replacing an agreement is not supported.
 * - The plan must be one the provider lists; a plan id from the request is never posted
 *   unchecked. Plans belong to the platform's own provider account (that is where they are
 *   created), so they are listed there; the tenant's account is asked too, and what it
 *   lists is added. Agreements are always the tenant account's.
 */
import { fail, jsonResult } from '../parity/caller.mjs';
import { facilitatorAccountId, moovFetch, scopes } from '../parity/moov-client.mjs';
import { isUuid } from './context.mjs';

export const FEE_PLAN_AGREEMENT_FUNCTION = 'moov-fee-plan-agreement';
export const FEE_PLAN_AGREEMENT_ACTIONS = Object.freeze(['status', 'create']);
export const FEE_PLAN_AGREEMENT_CREATED_EVENT = 'onboarding.fee_plan_agreement_created';

export const feePlanAgreementAction = (body) => {
  const raw = body?.action;
  return raw === undefined || raw === null || raw === '' ? 'status' : String(raw).toLowerCase();
};

const loadAccount = async (client, tenantId, environment) => (await client.query(
  `SELECT id, provider_account_id, fee_plan_code, fee_plan_status
   FROM public.payment_provider_accounts
   WHERE tenant_id = $1::uuid AND provider = 'moov' AND environment = $2
   ORDER BY updated_at DESC NULLS LAST LIMIT 1`,
  [tenantId, environment],
)).rows[0] || null;

const text = (value) => (typeof value === 'string' && value.trim() ? value.trim().slice(0, 200) : null);
const listOf = (value, key) => (Array.isArray(value) ? value : (Array.isArray(value?.[key]) ? value[key] : []));
const idOf = (value) => (typeof value === 'string' ? value.toLowerCase() : null);

// Pricing terms are shown to the platform owner as the provider states them (amounts are not
// PII); everything else is reduced to the named fields.
const PRICING_KEYS = ['cardAcquiringModel', 'billableFees', 'minimumCommitment', 'monthlyPlatformFee'];
const pricing = (item) => Object.fromEntries(
  PRICING_KEYS.filter((key) => item?.[key] !== undefined && item?.[key] !== null).map((key) => [key, item[key]]),
);

export const publicFeePlan = (plan) => ({
  plan_id: text(plan?.planID),
  name: text(plan?.name),
  description: text(plan?.description),
  created_at: text(plan?.createdAt),
  ...pricing(plan),
});

export const publicFeePlanAgreement = (agreement) => ({
  agreement_id: text(agreement?.agreementID),
  plan_id: text(agreement?.planID),
  name: text(agreement?.name),
  description: text(agreement?.description),
  status: text(agreement?.status),
  accepted_on: text(agreement?.acceptedOn),
  ...pricing(agreement),
});

/** The value kept in payment_provider_accounts.fee_plan_code: the plan's name, else its id. */
export const feePlanCodeOf = (item) => text(item?.planCode) ?? text(item?.code) ?? text(item?.name) ?? text(item?.planID);

const listPlans = async (id, fetchImpl) => listOf(await moovFetch(`/accounts/${id}/fee-plans`, {
  scopes: scopes.accountRead(id), fetchImpl,
}), 'feePlans');

async function loadProviderState(accountId, fetchImpl) {
  const platformId = await facilitatorAccountId(accountId, fetchImpl);
  const plans = await listPlans(platformId, fetchImpl);
  if (idOf(platformId) !== idOf(accountId)) {
    // Best effort: a tenant account that cannot list plans does not hide the platform's.
    const seen = new Set(plans.map((p) => idOf(p?.planID)));
    for (const plan of await listPlans(accountId, fetchImpl).catch(() => [])) {
      if (!seen.has(idOf(plan?.planID))) plans.push(plan);
    }
  }
  const agreements = listOf(await moovFetch(`/accounts/${accountId}/fee-plan-agreements`, {
    scopes: scopes.accountRead(accountId), fetchImpl,
  }), 'feePlanAgreements');
  return { plans, agreements };
}

const view = ({ account, plans, agreements }) => ({
  account_ready: true,
  stored: { fee_plan_code: account.fee_plan_code ?? null, fee_plan_status: account.fee_plan_status ?? null },
  plans: plans.map(publicFeePlan),
  agreements: agreements.map(publicFeePlanAgreement),
});

async function recordAgreement(client, ctx, { account, agreement, plan, created, termsAcknowledged }) {
  const code = feePlanCodeOf(agreement) ?? feePlanCodeOf(plan);
  await client.query(
    `UPDATE public.payment_provider_accounts
     SET fee_plan_code = $2, fee_plan_status = 'assigned', last_synced_at = now()
     WHERE id = $1::uuid AND environment = $3`,
    [account.id, code, ctx.environment],
  );
  if (!created) return;
  await client.query(
    `INSERT INTO public.payment_event_log (provider, environment, tenant_id, event_type, provider_metadata)
     VALUES ('moov', $1, $2::uuid, $3, $4::jsonb)`,
    [ctx.environment, ctx.tenantId, FEE_PLAN_AGREEMENT_CREATED_EVENT, JSON.stringify({
      by: ctx.userId,
      platform_owner: ctx.platformOwner,
      terms_acknowledged: termsAcknowledged,
      plan_id: text(agreement?.planID) ?? text(plan?.planID),
      plan_name: text(agreement?.name) ?? text(plan?.name),
      agreement_id: text(agreement?.agreementID),
      agreement_status: text(agreement?.status),
    })],
  );
}

export const feePlanAgreementHandler = {
  access: (body) => (feePlanAgreementAction(body) === 'create' ? 'submit' : 'read'),
  moov: true,
  run: async ({ client, ctx, body, fetchImpl }) => {
    if (ctx.platformOwner !== true) {
      return fail('platform_owner_required', 403, { message: 'Only the platform owner can manage fee plan agreements.' });
    }
    const action = feePlanAgreementAction(body);
    if (!FEE_PLAN_AGREEMENT_ACTIONS.includes(action)) {
      return fail('unsupported_action', 400, { field: 'action', allowed: [...FEE_PLAN_AGREEMENT_ACTIONS] });
    }
    const account = await loadAccount(client, ctx.tenantId, ctx.environment);
    const accountId = account?.provider_account_id || null;

    if (action === 'status') {
      if (!accountId) {
        return jsonResult({ success: true, account_ready: false, stored: null, plans: [], agreements: [], liveProviderCalled: false });
      }
      const state = await loadProviderState(accountId, fetchImpl);
      return jsonResult({ success: true, ...view({ account, ...state }), liveProviderCalled: true });
    }

    // create
    const planId = idOf(body?.plan_id);
    if (!planId || !isUuid(planId)) return fail('invalid_uuid', 400, { field: 'plan_id' });
    if (body?.terms_acknowledged !== true) {
      return fail('terms_acknowledgement_required', 400, {
        field: 'terms_acknowledged',
        message: 'Confirm that this organization has accepted the fee plan terms.',
      });
    }
    if (!accountId) {
      return fail('payment_account_required', 409, { message: 'This organization has no payment account yet.' });
    }
    const { plans, agreements } = await loadProviderState(accountId, fetchImpl);
    const same = agreements.find((a) => idOf(a?.planID) === planId);
    if (same) {
      await recordAgreement(client, ctx, { account, agreement: same, plan: null, created: false, termsAcknowledged: true });
      return jsonResult({
        success: true, created: false, already_exists: true,
        agreement: publicFeePlanAgreement(same), liveProviderCalled: true,
      });
    }
    if (agreements.length > 0) {
      return fail('fee_plan_agreement_exists', 409, {
        message: 'This organization already has a fee plan agreement for another plan. Replacing an agreement is not supported.',
        agreements: agreements.map(publicFeePlanAgreement),
        liveProviderCalled: true,
      });
    }
    const plan = plans.find((p) => idOf(p?.planID) === planId);
    if (!plan) {
      return fail('fee_plan_not_available', 400, {
        field: 'plan_id', message: 'That fee plan is not available for this organization.', liveProviderCalled: true,
      });
    }
    const agreement = await moovFetch(`/accounts/${accountId}/fee-plan-agreements`, {
      method: 'POST',
      scopes: scopes.accountWrite(accountId),
      idempotencyKey: `fee-plan-agreement:${ctx.environment}:${ctx.tenantId}:${accountId}:${planId}`,
      body: { planID: text(plan.planID) },
      fetchImpl,
    });
    await recordAgreement(client, ctx, { account, agreement: agreement ?? {}, plan, created: true, termsAcknowledged: true });
    return jsonResult({
      success: true, created: true, already_exists: false,
      agreement: publicFeePlanAgreement({ planID: plan.planID, name: plan.name, ...(agreement ?? {}) }),
      liveProviderCalled: true,
    });
  },
};
