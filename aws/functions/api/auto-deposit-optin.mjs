/**
 * Automatic check deposits, a company's opt-in (tenant-auto-deposit-optin): the API side of SQL 195
 * (aws/workflows/sql/195_tenant_auto_deposit_optin.sql).
 *
 * Owner decisions 2026-12-15: "Any user from those companies can use this automation."; no dollar
 * limit per check; a kill switch must exist.
 *
 * - action "get": the company's flag through SQL 195's reader public.aws_tenant_auto_deposit_optin(uuid)
 *   and, from public.tenant_auto_deposit_optins, who turned it on and when. For a member of the company
 *   or the platform owner; anyone else is refused before any read.
 * - action "set": public.aws_set_tenant_auto_deposit_optin(uuid, boolean), run as the signed-in user
 *   (withIdentity sets request.app_user_id, so auth.uid() in the function is the caller). The function
 *   is the authority: any member turns it on with their own fresh deposit.auto_optin two-factor
 *   step-up (within 900 seconds) or off with none; the platform owner may only turn it off. This file
 *   adds no second rule; it checks the request's shape and maps the function's errors.
 * - The step-up is recorded by POST /auth/mfa/step-up (auth-financial-totp.mjs) with the action key
 *   below, bound to the company and this login like team.reset_totp.
 * - Where SQL 195 is not applied (42883 / 42P01) the route answers 503 auto_deposit_optin_not_ready
 *   and writes nothing.
 *
 * This file starts no deposit and adds no job or schedule.
 */
import { IS_PLATFORM_OWNER_SQL, withIdentity } from './data.mjs';
import { resolveTenantAccess } from './tenant-email-domain.mjs';

/** financial_stepup_log.action_key SQL 195's setter looks for before it turns an opt-in on. */
export const AUTO_DEPOSIT_OPTIN_TOTP_ACTION = 'deposit.auto_optin';
/** The app-services function name of this route. */
export const AUTO_DEPOSIT_OPTIN_FUNCTION = 'tenant-auto-deposit-optin';

export const AUTO_DEPOSIT_OPTIN_READ_SQL = 'SELECT public.aws_tenant_auto_deposit_optin($1::uuid) AS enabled';
export const AUTO_DEPOSIT_OPTIN_ROW_SQL = `SELECT o.enabled_by, o.enabled_at, o.disabled_at
  FROM public.tenant_auto_deposit_optins o WHERE o.tenant_id = $1::uuid`;
export const AUTO_DEPOSIT_OPTIN_NAME_SQL = `SELECT COALESCE(NULLIF(btrim(p.full_name), ''), p.email) AS name
  FROM public.profiles p WHERE p.id = $1::uuid`;
export const AUTO_DEPOSIT_OPTIN_SET_SQL = 'SELECT public.aws_set_tenant_auto_deposit_optin($1::uuid, $2::boolean) AS result';

export const AUTO_DEPOSIT_OPTIN_NOT_READY_MESSAGE = 'Automatic check deposits are not ready yet. Nothing was changed.';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const isUuid = (value) => UUID_RE.test(String(value || ''));

const refuse = (spoof, statusCode, error, extra = {}) => ({
  ok: false, statusCode, error, spoofFieldsIgnored: spoof, ...extra,
});

/** SQL 195's objects are missing: undefined function (42883) or undefined table (42P01). */
const isNotReady = (error) => error?.code === '42883' || error?.code === '42P01';

/**
 * The API answer for an error SQL 195's setter raised, or null when the error is not one of its own.
 * The setter names each refusal in the message; the SQLSTATE alone does not tell forbidden from
 * step-up required (both 42501).
 */
export function mapAutoDepositOptinSqlError(error) {
  const message = String(error?.message || '');
  if (message.includes('auto_deposit_optin_stepup_required')) {
    return {
      statusCode: 401,
      error: 'totp_required',
      actionKey: AUTO_DEPOSIT_OPTIN_TOTP_ACTION,
      message: 'Enter your two-factor code to turn on automatic check deposits.',
    };
  }
  if (message.includes('auto_deposit_optin_forbidden')) {
    return { statusCode: 403, error: 'not_authorized', message: 'Only a member of this company can change automatic check deposits.' };
  }
  if (message.includes('auto_deposit_optin_tenant_not_found')) {
    return { statusCode: 404, error: 'tenant_not_found', message: 'Company not found.' };
  }
  if (message.includes('auto_deposit_optin_invalid')) {
    return { statusCode: 400, error: 'invalid_request', message: 'A company and on or off are required.' };
  }
  if (isNotReady(error)) {
    return { statusCode: 503, error: 'auto_deposit_optin_not_ready', message: AUTO_DEPOSIT_OPTIN_NOT_READY_MESSAGE };
  }
  return null;
}

/** Runs fn inside a savepoint so a refused call never aborts the caller's transaction. */
async function inSavepoint(client, name, fn) {
  await client.query(`SAVEPOINT ${name}`);
  try {
    const result = await fn();
    await client.query(`RELEASE SAVEPOINT ${name}`);
    return result;
  } catch (error) {
    await client.query(`ROLLBACK TO SAVEPOINT ${name}`);
    throw error;
  }
}

const isoOrNull = (value) => {
  if (value === null || value === undefined) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
};

/** The company's flag and its last turn-on, as the card shows them. */
async function readOptin(client, mapping, tenantId) {
  const enabled = (await client.query(AUTO_DEPOSIT_OPTIN_READ_SQL, [tenantId])).rows[0]?.enabled === true;
  const row = (await client.query(AUTO_DEPOSIT_OPTIN_ROW_SQL, [tenantId])).rows[0] || null;
  let enabledByName = null;
  if (enabled && row?.enabled_by) {
    try {
      enabledByName = await inSavepoint(client, 'auto_deposit_optin_name', async () => (
        (await client.query(AUTO_DEPOSIT_OPTIN_NAME_SQL, [row.enabled_by])).rows[0]?.name || null
      ));
    } catch {
      enabledByName = null;
    }
  }
  return {
    tenant_id: tenantId,
    enabled,
    enabled_at: enabled ? isoOrNull(row?.enabled_at) : null,
    enabled_by_name: enabledByName,
    enabled_by_you: Boolean(enabled && row?.enabled_by && row.enabled_by === mapping.application_user_id),
  };
}

export const runTenantAutoDepositOptin = async ({ client, mapping, body, spoof }) => {
  const tenantId = String(body.tenantId || body.tenant_id || '').trim().toLowerCase();
  if (!isUuid(tenantId)) return refuse(spoof, 400, 'missing_tenant');
  const action = String(body.action || 'get').toLowerCase();
  if (action !== 'get' && action !== 'set') {
    return refuse(spoof, 400, 'invalid_action', { message: 'action must be get or set' });
  }

  if (action === 'get') {
    const access = await resolveTenantAccess(client, mapping, tenantId);
    const allowed = access?.canView === true
      || (await client.query(IS_PLATFORM_OWNER_SQL)).rows[0]?.is_owner === true;
    if (!allowed) return refuse(spoof, 403, 'cross_tenant_denied', { message: 'Not authorized' });
    try {
      const optin = await inSavepoint(client, 'auto_deposit_optin_read', () => readOptin(client, mapping, tenantId));
      return { ok: true, statusCode: 200, optin, spoofFieldsIgnored: spoof };
    } catch (error) {
      if (isNotReady(error)) {
        return refuse(spoof, 503, 'auto_deposit_optin_not_ready', { message: AUTO_DEPOSIT_OPTIN_NOT_READY_MESSAGE });
      }
      throw error;
    }
  }

  // Only a real true or false: "false" as text must never read as on, nor a missing value as off.
  if (typeof body.enabled !== 'boolean') {
    return refuse(spoof, 400, 'invalid_field', { field: 'enabled', message: 'enabled must be true or false' });
  }
  let result;
  try {
    result = await inSavepoint(client, 'auto_deposit_optin_set', async () => (
      (await client.query(AUTO_DEPOSIT_OPTIN_SET_SQL, [tenantId, body.enabled])).rows[0]?.result || null
    ));
  } catch (error) {
    const mapped = mapAutoDepositOptinSqlError(error);
    if (!mapped) throw error;
    const { statusCode, error: code, ...extra } = mapped;
    return refuse(spoof, statusCode, code, extra);
  }
  if (result?.ok !== true || result.enabled !== body.enabled) {
    return refuse(spoof, 409, 'auto_deposit_optin_not_applied');
  }
  const optin = await readOptin(client, mapping, tenantId);
  return { ok: true, statusCode: 200, optin, stepup_id: result.stepup_log_id ?? null, spoofFieldsIgnored: spoof };
};

export const handleTenantAutoDepositOptin = (event, deps = {}) => withIdentity(
  event, runTenantAutoDepositOptin, { write: true, commit: true, ...deps },
);
