/**
 * Wallet top-up robots, a company's switches (tenant-wallet-topup): the API side of SQL 199
 * (aws/workflows/sql/199_wallet_topup.sql).
 *
 * Owner 2026-12-17 ("Build Part 2"): "daily" keeps the money above the target in the wallet and tops the wallet up to
 * the target from the company's bank each banking day; "early" pulls a check's payout from the bank when Check Alt
 * accepts its deposit. Each company turns a robot on itself, with a member's authenticator code.
 *
 * - action "get": the company's row of public.tenant_wallet_topup (both switches, who turned each on and when, and why
 *   both stopped, if they did) and its last pulls. For a member of the company or the platform owner.
 * - action "set" { kind: 'daily' | 'early', enabled }: public.aws_set_wallet_topup(uuid, text, boolean, uuid), run as
 *   the signed-in user. The function is the authority: any member turns a robot on with their own fresh
 *   wallet.topup_authorize step-up (within 900 seconds) or off with none; the platform owner may only turn off. SQL 199
 *   takes the step-up row's id; this route passes only the caller's most recent row of THIS login (as
 *   check-auto-payout.mjs does for payout.auto_arm). No such row: 401 totp_required, and the setter is not called.
 * - The step-up is recorded by POST /auth/mfa/step-up (auth-financial-totp.mjs) with the action key below, bound to
 *   the company and this login.
 * - Where SQL 199 is not applied (42883 / 42P01) the route answers 503 wallet_topup_not_ready and writes nothing.
 *
 * This file moves no money and adds no job or schedule.
 */
import { IS_PLATFORM_OWNER_SQL, withIdentity } from './data.mjs';
import { loginSessionBinding } from './providers/production/moov-fund-authz.mjs';
import { resolveTenantAccess } from './tenant-email-domain.mjs';

/** financial_stepup_log.action_key SQL 199's setter requires of the row that turns a robot on. */
export const WALLET_TOPUP_TOTP_ACTION = 'wallet.topup_authorize';
/** The app-services function name of this route. */
export const WALLET_TOPUP_FUNCTION = 'tenant-wallet-topup';
/** How old the step-up row may be, in seconds: SQL 199's own limit. */
export const WALLET_TOPUP_STEPUP_MAX_AGE_SECONDS = 900;
/** Pulls the card lists. */
export const WALLET_TOPUP_RECENT_PULLS = 10;

export const WALLET_TOPUP_ROW_SQL = `SELECT w.daily_enabled, w.daily_enabled_by::text AS daily_enabled_by, w.daily_enabled_at,
       w.early_enabled, w.early_enabled_by::text AS early_enabled_by, w.early_enabled_at,
       w.stopped_at, w.stopped_reason
  FROM public.tenant_wallet_topup w WHERE w.tenant_id = $1::uuid`;
export const WALLET_TOPUP_PULLS_SQL = `SELECT p.id::text AS id, p.kind, p.check_id::text AS check_id, p.amount_cents,
       p.status, p.business_date, p.created_at, p.finished_at, p.last_error
  FROM public.wallet_topup_pulls p
 WHERE p.tenant_id = $1::uuid
 ORDER BY p.created_at DESC
 LIMIT $2`;
export const WALLET_TOPUP_SET_SQL = 'SELECT public.aws_set_wallet_topup($1::uuid, $2, $3::boolean, $4::uuid) AS result';
export const WALLET_TOPUP_NAME_SQL = `SELECT COALESCE(NULLIF(btrim(p.full_name), ''), p.email) AS name
  FROM public.profiles p WHERE p.id = $1::uuid`;
/** The caller's most recent wallet.topup_authorize step-up for this company in this login, server-written and fresh. */
export const WALLET_TOPUP_STEPUP_SQL = `SELECT id, created_at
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

export const WALLET_TOPUP_NOT_READY_MESSAGE = 'Wallet top-up is not ready yet. Nothing was changed.';
const TOTP_REQUIRED_MESSAGE = 'Enter your two-factor code to turn this on.';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const isUuid = (value) => UUID_RE.test(String(value || ''));
const KINDS = new Set(['daily', 'early']);

const refuse = (spoof, statusCode, error, extra = {}) => ({ ok: false, statusCode, error, spoofFieldsIgnored: spoof, ...extra });
const isNotReady = (error) => error?.code === '42883' || error?.code === '42P01';

const SQL_REFUSALS = Object.freeze([
  ['wallet_topup_stepup_required', 401, 'totp_required', TOTP_REQUIRED_MESSAGE],
  ['wallet_topup_forbidden', 403, 'not_authorized', 'Only a member of this company can change its wallet top-up.'],
  ['wallet_topup_invalid', 400, 'invalid_request', 'A company, daily or early, and on or off are required.'],
]);

/** The API answer for an error SQL 199's setter raised, or null when it is not one of its own. */
export function mapWalletTopupSqlError(error) {
  const message = String(error?.message || '');
  for (const [raised, statusCode, code, text] of SQL_REFUSALS) {
    if (!new RegExp(`(^|[^a-z_])${raised}([^a-z_]|$)`).test(message)) continue;
    return { statusCode, error: code, ...(code === 'totp_required' ? { actionKey: WALLET_TOPUP_TOTP_ACTION } : {}), message: text };
  }
  if (isNotReady(error)) return { statusCode: 503, error: 'wallet_topup_not_ready', message: WALLET_TOPUP_NOT_READY_MESSAGE };
  return null;
}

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
const dateOrNull = (value) => {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}/.test(String(value)) ? String(value).slice(0, 10) : null;
};

const nameOf = async (client, userId) => {
  if (!userId) return null;
  try {
    return await inSavepoint(client, 'wallet_topup_name', async () => (
      (await client.query(WALLET_TOPUP_NAME_SQL, [userId])).rows[0]?.name || null
    ));
  } catch {
    return null;
  }
};

/** The company's switches and last pulls, as the card shows them. */
export async function readWalletTopup(client, mapping, tenantId) {
  const row = (await client.query(WALLET_TOPUP_ROW_SQL, [tenantId])).rows[0] || null;
  const pulls = (await client.query(WALLET_TOPUP_PULLS_SQL, [tenantId, WALLET_TOPUP_RECENT_PULLS])).rows;
  const robot = async (kind) => {
    const enabled = row?.[`${kind}_enabled`] === true;
    const by = enabled ? row?.[`${kind}_enabled_by`] || null : null;
    return {
      enabled,
      enabled_at: enabled ? isoOrNull(row?.[`${kind}_enabled_at`]) : null,
      enabled_by_name: await nameOf(client, by),
      enabled_by_you: Boolean(by && by === mapping.application_user_id),
    };
  };
  return {
    tenant_id: tenantId,
    daily: await robot('daily'),
    early: await robot('early'),
    stopped_at: isoOrNull(row?.stopped_at),
    stopped_reason: typeof row?.stopped_reason === 'string' ? row.stopped_reason : null,
    pulls: pulls.map((p) => ({
      id: p.id,
      kind: p.kind,
      check_id: p.check_id || null,
      amount_cents: Number(p.amount_cents),
      status: p.status,
      business_date: dateOrNull(p.business_date),
      created_at: isoOrNull(p.created_at),
      finished_at: isoOrNull(p.finished_at),
      last_error: typeof p.last_error === 'string' ? p.last_error : null,
    })),
  };
}

export const runTenantWalletTopup = async ({ client, mapping, claims, body, spoof }) => {
  const tenantId = String(body.tenantId || body.tenant_id || '').trim().toLowerCase();
  if (!isUuid(tenantId)) return refuse(spoof, 400, 'missing_tenant');
  const action = String(body.action || 'get').toLowerCase();
  if (action !== 'get' && action !== 'set') return refuse(spoof, 400, 'invalid_action', { message: 'action must be get or set' });

  if (action === 'get') {
    const access = await resolveTenantAccess(client, mapping, tenantId);
    const allowed = access?.canView === true
      || (await client.query(IS_PLATFORM_OWNER_SQL)).rows[0]?.is_owner === true;
    if (!allowed) return refuse(spoof, 403, 'cross_tenant_denied', { message: 'Not authorized' });
    try {
      const topup = await inSavepoint(client, 'wallet_topup_read', () => readWalletTopup(client, mapping, tenantId));
      return { ok: true, statusCode: 200, topup, spoofFieldsIgnored: spoof };
    } catch (error) {
      if (isNotReady(error)) return refuse(spoof, 503, 'wallet_topup_not_ready', { message: WALLET_TOPUP_NOT_READY_MESSAGE });
      throw error;
    }
  }

  const kind = String(body.kind || '').toLowerCase();
  if (!KINDS.has(kind)) return refuse(spoof, 400, 'invalid_field', { field: 'kind', message: 'kind must be daily or early' });
  // Only a real true or false: "false" as text must never read as on, nor a missing value as off.
  if (typeof body.enabled !== 'boolean') {
    return refuse(spoof, 400, 'invalid_field', { field: 'enabled', message: 'enabled must be true or false' });
  }

  let stepUpId = null;
  if (body.enabled) {
    const loginSession = loginSessionBinding(claims || {});
    const stepUp = loginSession
      ? (await client.query(WALLET_TOPUP_STEPUP_SQL, [
        mapping.application_user_id, tenantId, WALLET_TOPUP_TOTP_ACTION, loginSession, WALLET_TOPUP_STEPUP_MAX_AGE_SECONDS,
      ])).rows[0] || null
      : null;
    if (!stepUp) {
      return refuse(spoof, 401, 'totp_required', { actionKey: WALLET_TOPUP_TOTP_ACTION, message: TOTP_REQUIRED_MESSAGE });
    }
    stepUpId = String(stepUp.id);
  }

  let result;
  try {
    result = await inSavepoint(client, 'wallet_topup_set', async () => (
      (await client.query(WALLET_TOPUP_SET_SQL, [tenantId, kind, body.enabled, stepUpId])).rows[0]?.result || null
    ));
  } catch (error) {
    const mapped = mapWalletTopupSqlError(error);
    if (!mapped) throw error;
    const { statusCode, error: code, ...extra } = mapped;
    return refuse(spoof, statusCode, code, extra);
  }
  if (result?.ok !== true || result[`${kind}_enabled`] !== body.enabled) {
    return refuse(spoof, 409, 'wallet_topup_not_applied');
  }
  const topup = await readWalletTopup(client, mapping, tenantId);
  return { ok: true, statusCode: 200, topup, spoofFieldsIgnored: spoof };
};

export const handleTenantWalletTopup = (event, deps = {}) => withIdentity(
  event, runTenantWalletTopup, { write: true, commit: true, ...deps },
);
