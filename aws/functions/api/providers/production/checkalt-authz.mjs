import { membershipForTenant } from '../../financial-ownership.mjs';
import { financialPermissionsActivated } from '../../financial-flags.mjs';
import { formatCheckAltUserAmount } from '../amounts.mjs';
import { productionCheckAltExecutionAllowed } from './checkalt-holds.mjs';
import {
  FINANCIAL_STEPUP_MAX_AGE_SECONDS,
  financialStepUpFreshSql,
  loginSessionBinding,
} from './moov-fund-authz.mjs';

export const CHECKALT_TOTP_ACTION = 'deposit.submit';
export const CHECKALT_APPROVE_ACTION = 'deposit.approve';
/**
 * Check Alt financial TOTP actions. The same window as Moov wallet fund and
 * send: one successful step-up for any of these actions, recorded with the
 * caller's login (loginSessionBinding), authorizes Check Alt actions for the
 * check's tenant in that login for FINANCIAL_STEPUP_MAX_AGE_SECONDS (15
 * minutes); after that the server answers step_up_required and the app asks
 * for a new code. The step-up request still names a check, only so the tenant
 * is taken from the server-side check and the check and amount are kept in
 * the audit log.
 */
export const FINANCIAL_CHECKALT_STEPUP_ACTIONS = Object.freeze([
  CHECKALT_TOTP_ACTION,
  CHECKALT_APPROVE_ACTION,
]);
/**
 * What authorizes the scheduled auto-deposit job (owner 2026-12-22, replacing 2026-12-15's "Code per check"): the
 * company's automatic deposit switch and nothing per check. The switch is turned on by a member with their own
 * authenticator check under this action key, and SQL 195 keeps who, when and that step-up row with it. It is deliberately
 * not one of FINANCIAL_CHECKALT_STEPUP_ACTIONS: the switch never counts as a Deposit button step-up, nor the reverse.
 */
export const AUTO_DEPOSIT_OPTIN_TOTP_ACTION = 'deposit.auto_optin';
/**
 * The former per-check authorization (owner 2026-12-15 to 2026-12-22). The review screen still records it; it no longer
 * decides anything here.
 */
export const AUTO_DEPOSIT_CHECK_TOTP_ACTION = 'deposit.auto_authorize';
/** The only automation the submit accepts, and only as a handler argument a scheduled job passes (never from a request). */
export const AUTO_DEPOSIT_AUTOMATION_KIND = 'auto_deposit';
export const isAutoDepositAutomation = (automation) => (
  automation !== null && typeof automation === 'object' && !Array.isArray(automation)
  && automation.kind === AUTO_DEPOSIT_AUTOMATION_KIND
);
export const AUTO_DEPOSIT_OPTIN_SQL = 'SELECT public.aws_tenant_auto_deposit_optin($1::uuid) AS enabled';
export const ERROR_AUTO_DEPOSIT_NOT_OPTED_IN = 'not_opted_in';
/** The switch reads on, but who turned it on cannot be read, or it is not the user the job acts as. */
export const ERROR_AUTO_DEPOSIT_OPTIN_NOT_AUTHORIZED = 'opt_in_not_authorized';
export const ERROR_CHECK_NOT_AUTHORIZED = 'check_not_authorized';
export const ERROR_CHECK_AUTHORIZATION_AMOUNT_CHANGED = 'check_authorization_amount_changed';

/**
 * Removed feature: Check Alt dual control (second-person approval) no longer
 * authorizes anything. Rows with this action_key are never read. The constant
 * stays exported only so a live checkalt-dual-control.mjs that still imports
 * it keeps linking until that member is overlaid with the 410 refusal.
 */
export const CHECKALT_DUAL_CONTROL_ACTION = 'checkalt.dual_control';

export const denyCheckAltAuthz = (error, extra = {}) => ({
  ok: false,
  statusCode: extra.statusCode || 403,
  error,
  provider: 'checkalt',
  liveProviderCalled: false,
  productionExecution: false,
  message: extra.message || 'Financial authorization denied. Cognito login is not money-movement authority.',
  ...extra,
});

export const serverAmountCentsFromCheck = (check) => {
  const formatted = formatCheckAltUserAmount(check?.amount);
  if (formatted?.error || !Number.isInteger(formatted?.userAmount)) return null;
  return formatted.userAmount;
};

/**
 * Deprecated: mixes tenant_users with platform user_roles, so it must not
 * decide any Check Alt action. Kept exported only so a live
 * checkalt-dual-control.mjs that still imports it keeps linking until that
 * member is overlaid (it is next in the production plan). Use
 * loadCheckAltTenantRoles.
 */
export async function loadTenantRole(client, userId, tenantId) {
  if (!userId || !tenantId) return [];
  const tenant = (await client.query(
    'SELECT role FROM public.tenant_users WHERE user_id = $1::uuid AND tenant_id = $2::uuid',
    [userId, tenantId],
  )).rows.map((row) => String(row.role || '').toLowerCase());
  const platform = (await client.query(
    'SELECT role FROM public.user_roles WHERE user_id = $1::uuid',
    [userId],
  )).rows.map((row) => String(row.role || '').toLowerCase());
  return [...new Set([...tenant, ...platform])];
}

/** The caller's tenant_users role(s) for one tenant, without platform user_roles. */
export async function loadCheckAltTenantRoles(client, userId, tenantId) {
  if (!userId || !tenantId) return [];
  return (await client.query(
    'SELECT role FROM public.tenant_users WHERE user_id = $1::uuid AND tenant_id = $2::uuid',
    [userId, tenantId],
  )).rows.map((row) => String(row.role || '').toLowerCase());
}

/**
 * The caller's own Check Alt step-up for this tenant in this login, verified
 * within FINANCIAL_STEPUP_MAX_AGE_SECONDS, or null. Bound to user, tenant and
 * login session (sub + origin_jti or auth_time) and to that window, not to a
 * check or an amount: a code older than 15 minutes, a new login, another user,
 * another tenant or another session needs a new code.
 */
export async function loadSessionCheckAltStepUp(client, { userId, tenantId, loginSession } = {}) {
  if (!userId || !tenantId || !loginSession) return null;
  return (await client.query(
    `SELECT id, user_id, tenant_id, action_key, factor_type, succeeded, metadata, created_at
     FROM public.financial_stepup_log
     WHERE user_id = $1::uuid
       AND tenant_id = $2::uuid
       AND action_key = ANY($3::text[])
       AND succeeded IS TRUE
       AND factor_type = 'totp'
       -- Only rows the server wrote after a verified app TOTP (insertAppStepUpLog).
       AND (metadata->>'source') = 'app_financial_totp'
       AND (metadata->>'login_session') = $4
       AND ${financialStepUpFreshSql(5)}
     ORDER BY created_at DESC
     LIMIT 1`,
    [userId, tenantId, [...FINANCIAL_CHECKALT_STEPUP_ACTIONS], loginSession, FINANCIAL_STEPUP_MAX_AGE_SECONDS],
  )).rows[0] || null;
}

/**
 * The newest per-check authorization for one check: a row the server wrote after a verified app TOTP
 * (insertAppStepUpLog; SQL 97 lets only the server write it, SQL 106 makes it append-only) under
 * AUTO_DEPOSIT_CHECK_TOTP_ACTION, for the check's tenant and this check id. With userId, only that user's rows.
 * No longer read by the job or the submit. This and autoDepositAuthorizedCents stay exported only so an auto-deposit.mjs
 * from before 2026-12-22 that still imports them keeps linking.
 */
export async function loadAutoDepositCheckAuthorization(client, { tenantId, checkId, userId = null } = {}) {
  if (!tenantId || !checkId) return null;
  return (await client.query(
    `SELECT id, user_id, tenant_id, action_key, metadata, created_at
     FROM public.financial_stepup_log
     WHERE tenant_id = $1::uuid
       AND action_key = $2
       AND succeeded IS TRUE
       AND factor_type = 'totp'
       AND (metadata->>'source') = 'app_financial_totp'
       AND (metadata->>'check_id') = $3
       AND ($4::uuid IS NULL OR user_id = $4::uuid)
     ORDER BY created_at DESC, id DESC
     LIMIT 1`,
    [tenantId, AUTO_DEPOSIT_CHECK_TOTP_ACTION, String(checkId), userId || null],
  )).rows[0] || null;
}

/** The amount a per-check authorization row was entered for, in integer cents, or null. */
export const autoDepositAuthorizedCents = (row) => {
  const raw = row?.metadata?.amount_cents;
  if (typeof raw !== 'number' && typeof raw !== 'string') return null;
  const cents = Number(raw);
  return Number.isInteger(cents) && cents > 0 ? cents : null;
};

/** The step-up row behind a company's switch while it is on: who turned it on, and the row's id (SQL 195). */
export const AUTO_DEPOSIT_OPTIN_AUTHORITY_SQL = `SELECT o.stepup_log_id AS id, o.enabled_by AS user_id, o.tenant_id,
            o.enabled_at AS created_at
     FROM public.tenant_auto_deposit_optins o
     WHERE o.tenant_id = $1::uuid
       AND o.enabled IS TRUE
       AND o.enabled_by IS NOT NULL
       AND o.stepup_log_id IS NOT NULL`;

/**
 * The company's switch as the job's authority, or null. SQL 195's setter is the only writer of the row, and it turns the
 * switch on only for a member with a fresh server-verified AUTO_DEPOSIT_OPTIN_TOTP_ACTION step-up, so the row is the proof.
 */
export async function loadAutoDepositOptinAuthority(client, tenantId) {
  if (!tenantId) return null;
  const row = (await client.query(AUTO_DEPOSIT_OPTIN_AUTHORITY_SQL, [tenantId])).rows[0];
  return row ? { ...row, action_key: AUTO_DEPOSIT_OPTIN_TOTP_ACTION } : null;
}

/**
 * What stands in for the caller's fresh step-up when the scheduled auto-deposit job submits: the company's switch is on
 * (SQL 195's reader) AND this user is the member who turned it on. The amount deposited is the check's current server
 * amount. Membership of the check's tenant is checked by the caller, as for every submit.
 */
export async function authorizeAutoDepositAutomation(client, { userId, check, amountCents } = {}) {
  if (!userId || !check?.id || !check.tenant_id) return { ok: false, error: ERROR_CHECK_NOT_AUTHORIZED };
  const optedIn = (await client.query(AUTO_DEPOSIT_OPTIN_SQL, [check.tenant_id])).rows[0]?.enabled === true;
  if (!optedIn) return { ok: false, error: ERROR_AUTO_DEPOSIT_NOT_OPTED_IN };
  const row = await loadAutoDepositOptinAuthority(client, check.tenant_id);
  if (!row || String(row.user_id) !== String(userId)) return { ok: false, error: ERROR_AUTO_DEPOSIT_OPTIN_NOT_AUTHORIZED };
  if (!Number.isInteger(amountCents)) return { ok: false, error: 'invalid_amount' };
  return { ok: true, row };
}

/**
 * Owner policy: every member of the tenant is a user with the same rights; partners and other tenants do not act.
 * `roles` holds one entry per tenant_users row of the caller for the check's
 * tenant (loadCheckAltTenantRoles); any row allows, whatever the role value.
 * Platform user_roles are not consulted. Partners (members of another tenant
 * the check is shared with) have no row for the check's tenant and are refused.
 */
export const roleAllowsCheckAlt = (roles = []) => Array.isArray(roles) && roles.length > 0;

/**
 * Server-side CheckAlt production authorization.
 * Does not flip evaluateFinancialAuthorization().canExecuteProduction.
 *
 * Product policy: any member of the check's tenant (verified server-side from
 * tenant_users, never from the browser; the role column is ignored) may
 * submit, approve and refresh Check Alt deposits. Members of other tenants
 * (including partner tenants a check is shared with) may not. Money actions still need the caller's own step-up: there is no
 * second-person (dual-control) alternative.
 */
export const evaluateCheckAltProductionAuthorization = ({
  identityOk,
  membershipOk,
  roles = [],
  totpOk = false,
} = {}) => {
  const roleOk = Boolean(membershipOk) && roleAllowsCheckAlt(roles);
  const stepUpOk = Boolean(totpOk);
  const flagsOk = productionCheckAltExecutionAllowed();
  const canExecute = Boolean(identityOk && membershipOk && roleOk && stepUpOk && flagsOk);
  return {
    identityOk: Boolean(identityOk),
    membershipOk: Boolean(membershipOk),
    roleOk,
    totpOk: Boolean(totpOk),
    stepUpOk,
    flagsOk,
    financialPermissionActivated: financialPermissionsActivated(),
    canExecuteProductionCheckAlt: canExecute,
    canExecuteProduction: false,
    message: !identityOk
      ? 'Cognito identity is required.'
      : !membershipOk
        ? 'Tenant membership of the check is required.'
        : !roleOk
          ? 'Membership of the check tenant is required.'
          : !stepUpOk
            ? 'Your own Cognito TOTP step-up from the last 15 minutes is required.'
            : !flagsOk
              ? 'Production CheckAlt holds remain on.'
              : 'CheckAlt production authorization satisfied. Holds must still be lifted by a human.',
  };
};

export async function authorizeCheckAltProduction({
  client,
  mapping,
  claims,
  memberships,
  check,
  requireStepUp = true,
  automation = null,
} = {}) {
  const userId = mapping?.application_user_id;
  if (!userId) return denyCheckAltAuthz('identity_required', { statusCode: 401 });
  // Anything other than no automation or the one known kind is refused, never read as "no step-up needed".
  const automated = isAutoDepositAutomation(automation);
  if (automation != null && !automated) return denyCheckAltAuthz('automation_unsupported');
  const ownership = membershipForTenant(memberships, check?.tenant_id);
  if (!check?.id || !check.tenant_id || !ownership) {
    return denyCheckAltAuthz('cross_tenant_denied', {
      message: 'Authenticated user is not a member of the check tenant. Browser tenant_id is ignored.',
    });
  }
  const amountCents = serverAmountCentsFromCheck(check);
  if (requireStepUp && !Number.isInteger(amountCents)) {
    return denyCheckAltAuthz('invalid_amount', {
      statusCode: 400,
      message: 'Server-derived check amount is required for financial step-up. Browser amount is ignored.',
    });
  }
  // Only the caller's tenant_users membership of the check's tenant decides. A
  // platform user_roles admin/staff never lets a non-member act.
  const roles = await loadCheckAltTenantRoles(client, userId, check.tenant_id);
  // Only the caller's own Check Alt step-up for this tenant, entered in this
  // login within the last 15 minutes, counts. A second person's approval
  // never substitutes for it.
  let totpOk = false;
  let totpRow = null;
  let automationError = null;
  if (requireStepUp && automated) {
    // The scheduled auto-deposit job: no one is signed in, so the company's switch, turned on by this member, stands in
    // for the fresh step-up. Read only for a member; a non-member is refused below whatever the switch says.
    if (roleAllowsCheckAlt(roles)) {
      const authority = await authorizeAutoDepositAutomation(client, { userId, check, amountCents });
      totpOk = authority.ok === true;
      totpRow = authority.row || null;
      automationError = authority.ok ? null : authority.error;
    }
  } else if (requireStepUp) {
    totpRow = await loadSessionCheckAltStepUp(client, {
      userId,
      tenantId: check.tenant_id,
      loginSession: loginSessionBinding(claims),
    });
    totpOk = Boolean(totpRow);
  }
  const evaluation = evaluateCheckAltProductionAuthorization({
    identityOk: true,
    membershipOk: true,
    roles,
    totpOk: requireStepUp ? totpOk : true,
  });
  if (!evaluation.canExecuteProductionCheckAlt) {
    const error = !evaluation.roleOk
      ? 'financial_unauthorized'
      : !evaluation.stepUpOk
        ? 'step_up_required'
        : 'production_execution_blocked';
    // The job has no one to ask for a code: it reports why the company's switch did not hold.
    const jobError = automated && error === 'step_up_required' ? (automationError || ERROR_CHECK_NOT_AUTHORIZED) : error;
    return denyCheckAltAuthz(jobError, {
      evaluation,
      tenantRole: ownership.role,
    });
  }
  return {
    ok: true,
    evaluation,
    membership: ownership,
    roles,
    totpRow,
    amountCents,
  };
}
