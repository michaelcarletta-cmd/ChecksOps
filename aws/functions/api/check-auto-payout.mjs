/**
 * Automatic payout for one check (check-auto-payout): the API side of SQL 196
 * (aws/workflows/sql/196_check_auto_payouts.sql).
 *
 * Once a check's deposit has cleared, a scheduled job is to send each stakeholder the share set on
 * the check. A member of the check's company turns that on for one check, once, with a two-factor
 * code they have just entered; the shares as they stand at that moment are recorded with it.
 *
 * - action "get": public.aws_check_auto_payout(uuid), run as the signed-in user (withIdentity sets
 *   request.app_user_id, so auth.uid() in the function is the caller). The function decides who may
 *   read: the members of the check's company and the platform owner.
 * - action "set": public.aws_set_check_auto_payout(uuid, boolean, uuid), run as the signed-in user.
 *   The function is the authority: any member turns it on with their own fresh payout.auto_arm
 *   step-up (within 900 seconds) or off with none; the platform owner may only turn it off.
 * - The login. SQL 196 takes the step-up row's id and cannot compare the row's login with the
 *   caller's (its header: "the equality stays with the API route"). So for a turn-on this file reads
 *   the check's company through the reader, then looks up the caller's most recent server-written
 *   payout.auto_arm row for that company and THIS login (loginSessionBinding of the token's claims,
 *   the lookup providers/production/moov-fund-authz.mjs loadSessionFundStepUp makes for wallet.fund)
 *   and passes that row's id. No such row: 401 totp_required, and the setter is not called. A
 *   turn-off passes no row.
 * - The step-up is recorded by POST /auth/mfa/step-up (auth-financial-totp.mjs) with the action key
 *   below, bound to the company and this login like deposit.auto_optin.
 * - Where SQL 196 is not applied (42883 / 42P01) the route answers 503 check_auto_payout_not_ready
 *   and writes nothing.
 *
 * This file sends no money and adds no job or schedule. It names no company: which companies the
 * job runs for is the job's own input.
 */
import { withIdentity } from './data.mjs';
import { loginSessionBinding } from './providers/production/moov-fund-authz.mjs';

/** financial_stepup_log.action_key SQL 196's setter requires of the row that turns a payout on. */
export const CHECK_AUTO_PAYOUT_TOTP_ACTION = 'payout.auto_arm';
/** The app-services function name of this route. */
export const CHECK_AUTO_PAYOUT_FUNCTION = 'check-auto-payout';
/** How old the step-up row may be, in seconds: SQL 196's own limit (and the one every money action uses). */
export const CHECK_AUTO_PAYOUT_STEPUP_MAX_AGE_SECONDS = 900;

export const CHECK_AUTO_PAYOUT_READ_SQL = 'SELECT public.aws_check_auto_payout($1::uuid) AS payout';
export const CHECK_AUTO_PAYOUT_SET_SQL = 'SELECT public.aws_set_check_auto_payout($1::uuid, $2::boolean, $3::uuid) AS result';
export const CHECK_AUTO_PAYOUT_NAME_SQL = `SELECT COALESCE(NULLIF(btrim(p.full_name), ''), p.email) AS name
  FROM public.profiles p WHERE p.id = $1::uuid`;
/**
 * The caller's most recent payout.auto_arm step-up for this company in this login, written by the
 * server (SQL 97) and still fresh. The same conditions as loadSessionFundStepUp, with this action key.
 */
export const CHECK_AUTO_PAYOUT_STEPUP_SQL = `SELECT id, created_at
     FROM public.financial_stepup_log
     WHERE user_id = $1::uuid
       AND tenant_id = $2::uuid
       AND action_key = $3
       AND succeeded IS TRUE
       AND factor_type = 'totp'
       AND (metadata->>'source') = 'app_financial_totp'
       AND (metadata->>'login_session') = $4
       AND created_at > now() - make_interval(secs => $5::int)
     ORDER BY created_at DESC
     LIMIT 1`;

export const CHECK_AUTO_PAYOUT_NOT_READY_MESSAGE = 'Automatic payout is not ready yet. Nothing was changed.';
const TOTP_REQUIRED_MESSAGE = 'Enter your two-factor code to turn on automatic payout for this check.';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const isUuid = (value) => UUID_RE.test(String(value || ''));

const refuse = (spoof, statusCode, error, extra = {}) => ({
  ok: false, statusCode, error, spoofFieldsIgnored: spoof, ...extra,
});
const totpRequired = (spoof) => refuse(spoof, 401, 'totp_required', {
  actionKey: CHECK_AUTO_PAYOUT_TOTP_ACTION, message: TOTP_REQUIRED_MESSAGE,
});

/** SQL 196's objects are missing: undefined function (42883) or undefined table (42P01). */
const isNotReady = (error) => error?.code === '42883' || error?.code === '42P01';

/**
 * Every refusal SQL 196's reader and setter raise, by the name in the message (the SQLSTATE alone
 * does not tell them apart: forbidden and step-up required are both 42501, four are 55000, four
 * are 23514): [raised name, HTTP status, the API's error code, a plain message].
 */
const SQL_REFUSALS = Object.freeze([
  ['auto_payout_stepup_required', 401, 'totp_required', TOTP_REQUIRED_MESSAGE],
  ['auto_payout_forbidden', 403, 'not_authorized', 'Only a member of the company that owns this check can change its automatic payout.'],
  ['auto_payout_check_not_found', 404, 'check_not_found', 'Check not found.'],
  ['auto_payout_invalid', 400, 'invalid_request', 'A check and on or off are required.'],
  ['auto_payout_already_processed', 409, 'already_processed', 'Automatic payout has already run for this check. A check is paid automatically at most once.'],
  ['auto_payout_in_progress', 409, 'in_progress', 'The payout for this check is being sent now and cannot be turned off.'],
  ['auto_payout_check_not_payable', 409, 'check_not_payable', 'This check cannot be paid out automatically: it was returned, or its funds were already released or paid outside ChecksOps.'],
  ['auto_payout_prior_payout', 409, 'prior_payout', 'A payment was already sent from this check, so it cannot be paid out automatically.'],
  ['auto_payout_check_amount_missing', 422, 'check_amount_missing', 'This check has no amount yet. Enter the amount, then turn automatic payout on.'],
  ['auto_payout_no_stakeholders', 422, 'no_stakeholders', 'This check has no stakeholders yet. Add them, then turn automatic payout on.'],
  ['auto_payout_no_shares', 422, 'no_shares', 'No stakeholder on this check has a share to be paid. Set the shares, then turn automatic payout on.'],
  ['auto_payout_over_allocated', 422, 'over_allocated', 'The shares add up to more than the check. Lower them, then turn automatic payout on.'],
]);

/**
 * The API answer for an error SQL 196's reader or setter raised, or null when the error is not one
 * of its own.
 */
export function mapCheckAutoPayoutSqlError(error) {
  const message = String(error?.message || '');
  for (const [raised, statusCode, code, text] of SQL_REFUSALS) {
    // The whole name: auto_payout_invalid must not answer for another function's auto_payout_finish_invalid.
    if (!new RegExp(`(^|[^a-z_])${raised}([^a-z_]|$)`).test(message)) continue;
    return {
      statusCode,
      error: code,
      ...(code === 'totp_required' ? { actionKey: CHECK_AUTO_PAYOUT_TOTP_ACTION } : {}),
      message: text,
    };
  }
  if (isNotReady(error)) {
    return { statusCode: 503, error: 'check_auto_payout_not_ready', message: CHECK_AUTO_PAYOUT_NOT_READY_MESSAGE };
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
const centsOrNull = (value) => {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isSafeInteger(n) ? n : null;
};
const textOrNull = (value) => (typeof value === 'string' && value ? value : null);

/** The shares as SQL 196 states them (the snapshot, or the shares now), or null. */
const publicShares = (shares) => {
  if (!shares || typeof shares !== 'object') return null;
  return {
    check_amount_cents: centsOrNull(shares.check_amount_cents),
    total_cents: centsOrNull(shares.total_cents) ?? 0,
    stakeholders: (Array.isArray(shares.stakeholders) ? shares.stakeholders : []).map((s) => ({
      check_stakeholder_id: textOrNull(s?.check_stakeholder_id),
      stakeholder_account_id: textOrNull(s?.stakeholder_account_id),
      partner_tenant_id: textOrNull(s?.partner_tenant_id),
      cents: centsOrNull(s?.cents) ?? 0,
    })),
  };
};

/** The reader's own answer (jsonb), or what it raised. */
const readRaw = async (client, checkId) => (
  (await client.query(CHECK_AUTO_PAYOUT_READ_SQL, [checkId])).rows[0]?.payout || null
);

/** The check's automatic payout as the screen shows it; anything but a real true is off, false or null. */
async function publicPayout(client, mapping, checkId, raw) {
  const enabled = raw?.enabled === true;
  const enabledBy = textOrNull(raw?.enabled_by);
  let enabledByName = null;
  if (enabledBy) {
    try {
      enabledByName = await inSavepoint(client, 'check_auto_payout_name', async () => (
        (await client.query(CHECK_AUTO_PAYOUT_NAME_SQL, [enabledBy])).rows[0]?.name || null
      ));
    } catch {
      enabledByName = null;
    }
  }
  return {
    check_id: checkId,
    tenant_id: textOrNull(raw?.tenant_id),
    enabled,
    status: textOrNull(raw?.status) || 'off',
    // What was recorded at the last turn-on, and the shares as they stand now.
    snapshot: publicShares(raw?.snapshot),
    current: publicShares(raw?.current),
    matches_snapshot: typeof raw?.matches_snapshot === 'boolean' ? raw.matches_snapshot : null,
    over_allocated: raw?.over_allocated === true,
    check_payable: raw?.check_payable === true,
    prior_payout: raw?.prior_payout === true,
    // Who last turned it on, and when (kept after a turn-off as the record of that turn-on).
    enabled_at: isoOrNull(raw?.enabled_at),
    enabled_by_name: enabledByName,
    enabled_by_you: Boolean(enabledBy && enabledBy === mapping.application_user_id),
    claimed_at: isoOrNull(raw?.claimed_at),
    finished_at: isoOrNull(raw?.finished_at),
    last_error: textOrNull(raw?.last_error),
  };
}

const refuseMapped = (spoof, error) => {
  const mapped = mapCheckAutoPayoutSqlError(error);
  if (!mapped) return null;
  const { statusCode, error: code, ...extra } = mapped;
  return refuse(spoof, statusCode, code, extra);
};

/**
 * The id of the caller's own fresh payout.auto_arm step-up for this company in this login, or null.
 * Null with no login binding in the token (the caller fails closed, as every money gate does).
 */
export async function loadSessionAutoArmStepUp(client, { userId, tenantId, loginSession }) {
  if (!userId || !tenantId || !loginSession) return null;
  return (await client.query(CHECK_AUTO_PAYOUT_STEPUP_SQL, [
    userId, tenantId, CHECK_AUTO_PAYOUT_TOTP_ACTION, loginSession, CHECK_AUTO_PAYOUT_STEPUP_MAX_AGE_SECONDS,
  ])).rows[0] || null;
}

export const runCheckAutoPayout = async ({ client, mapping, claims, body, spoof }) => {
  const checkId = String(body.checkId || body.check_id || body.check_intake_item_id || '').trim().toLowerCase();
  if (!isUuid(checkId)) return refuse(spoof, 400, 'missing_check');
  const action = String(body.action || 'get').toLowerCase();
  if (action !== 'get' && action !== 'set') {
    return refuse(spoof, 400, 'invalid_action', { message: 'action must be get or set' });
  }

  if (action === 'get') {
    try {
      const payout = await inSavepoint(client, 'check_auto_payout_read', async () => (
        publicPayout(client, mapping, checkId, await readRaw(client, checkId))
      ));
      return { ok: true, statusCode: 200, payout, spoofFieldsIgnored: spoof };
    } catch (error) {
      const refused = refuseMapped(spoof, error);
      if (!refused) throw error;
      return refused;
    }
  }

  // Only a real true or false: "false" as text must never read as on, nor a missing value as off.
  if (typeof body.enabled !== 'boolean') {
    return refuse(spoof, 400, 'invalid_field', { field: 'enabled', message: 'enabled must be true or false' });
  }

  let stepUpId = null;
  if (body.enabled) {
    // The check's company, from the database (never from the request): the reader also refuses anyone
    // who is not a member of it or the platform owner, before any step-up is looked for.
    let tenantId;
    try {
      tenantId = textOrNull((await inSavepoint(client, 'check_auto_payout_tenant', () => readRaw(client, checkId)))?.tenant_id);
    } catch (error) {
      const refused = refuseMapped(spoof, error);
      if (!refused) throw error;
      return refused;
    }
    // The caller's own code, entered in this login: a row of another login of the same user is not it.
    const stepUp = await loadSessionAutoArmStepUp(client, {
      userId: mapping.application_user_id, tenantId, loginSession: loginSessionBinding(claims || {}),
    });
    if (!stepUp) return totpRequired(spoof);
    stepUpId = String(stepUp.id);
  }

  let result;
  try {
    result = await inSavepoint(client, 'check_auto_payout_set', async () => (
      (await client.query(CHECK_AUTO_PAYOUT_SET_SQL, [checkId, body.enabled, stepUpId])).rows[0]?.result || null
    ));
  } catch (error) {
    const refused = refuseMapped(spoof, error);
    if (!refused) throw error;
    return refused;
  }
  if (result?.ok !== true || result.enabled !== body.enabled) {
    return refuse(spoof, 409, 'check_auto_payout_not_applied');
  }
  const payout = await publicPayout(client, mapping, checkId, await readRaw(client, checkId));
  return {
    ok: true, statusCode: 200, payout, stepup_id: body.enabled ? (result.stepup_log_id ?? null) : null, spoofFieldsIgnored: spoof,
  };
};

export const handleCheckAutoPayout = (event, deps = {}) => withIdentity(
  event, runCheckAutoPayout, { write: true, commit: true, ...deps },
);
