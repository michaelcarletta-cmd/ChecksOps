/**
 * Read-only production inspect of each tenant's Check Alt registration (inspect only; there is no apply).
 * Owner question 2026-12-18, comparing Check Alt's own API traffic log: "Confirm that our FI key, business unit ID and
 * business unit name and tenant account information all are accurate with check alt."
 *
 * Check Alt's log showed two 2026-12-04 registrations under Freedom Adjustment's FI key (user mcarletta), made before
 * each tenant had its own key ("that's when I accidentally entered in the beginning and then they said we needed our
 * own F.I. Key"). This inspect prints what ChecksOps holds for every public.checkalt_tenant_accounts row and the
 * platform public.checkalt_config row, so the owner can compare them with what Check Alt holds.
 *
 * FI keys are not read here: they live in Secrets Manager (providers/checkalt-tenant-fi-key.mjs), never in a table
 * this inspect reads. checkalt_config.fi_key is reported only as set / not set.
 *
 * One transaction: BEGIN READ ONLY, search_path pg_catalog, statement and lock timeouts, TimeZone UTC, then the fixed
 * SELECTs in Q, then ROLLBACK. Nothing else is ever sent: there is no SQL argument and every statement text is a
 * constant of this file. The only bind values are the table list and the Property Pros name key.
 *
 * Output, per account row: the first 8 hex characters of the tenant id (the form the repository's records already
 * use, never the whole id), whether the tenant is the system tenant, whether its name or legal business name is
 * Property Pros Consulting, the Check Alt user id (sso_user_id) when it looks like a plain user name, the last 4
 * digits of the deposit account number and its digit count, the business unit id and name, the email's domain,
 * whether first and last names are set (never the names), enabled, registered and updated minutes, and whether the
 * same account number or user id is also on another tenant's row. Platform row: business_unit, merchant, the last 4
 * digits of depositor_account_id, whether fi_key is set, default_enabled.
 * Every printed text value passes a fixed pattern or is printed as 'other'.
 *
 * A failure (connecting included) reports the stage and the error's code / SQLSTATE only.
 */
import fs from 'node:fs';
import path from 'node:path';
import { CODES, fail, ok } from './errors.mjs';
import { safeErrorCode } from './mortgage-desk-access-inspect.mjs';

export { safeErrorCode };

export const INSPECT_ID = 'checkalt-tenant-accounts-inspect';
export const CONFIG_REL = 'ops/deployment-guard/checkalt-tenant-accounts-inspect.json';
/** A name key (lower case, everything but a-z and 0-9 removed) starting with this is Property Pros, as ops/production-schedule-ids-inspect.md matches it. */
export const PROPERTY_PROS_KEY = 'propertyprosconsulting';

const MINUTE = (expr) => `COALESCE(pg_catalog.to_char(pg_catalog.date_trunc('minute', ${expr}), 'YYYY-MM-DD"T"HH24:MI"Z"'), '')`;
const NAME_KEY = (expr) => `pg_catalog.regexp_replace(pg_catalog.lower(COALESCE(${expr}, '')), '[^a-z0-9]', '', 'g')`;
const DIGITS = (expr) => `pg_catalog.regexp_replace(COALESCE(${expr}, ''), '[^0-9]', '', 'g')`;
const LAST4 = (expr) => `pg_catalog.right(${DIGITS(expr)}, 4)`;

export const Q = Object.freeze({
  begin: 'BEGIN READ ONLY',
  searchPath: "SELECT pg_catalog.set_config('search_path', 'pg_catalog', true)",
  statementTimeout: "SELECT pg_catalog.set_config('statement_timeout', '20000', true)",
  lockTimeout: "SELECT pg_catalog.set_config('lock_timeout', '2000', true)",
  timeZone: "SELECT pg_catalog.set_config('TimeZone', 'UTC', true)",
  session: `SELECT current_user::text AS current_user, session_user::text AS session_user,
  pg_catalog.current_setting('transaction_read_only') AS transaction_read_only,
  pg_catalog.current_setting('server_version_num')::int AS server_version_num`,
  columns: `SELECT c.relname::text AS table_name, a.attname::text AS column_name
  FROM pg_catalog.pg_attribute a JOIN pg_catalog.pg_class c ON c.oid = a.attrelid JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p') AND c.relname = ANY($1::text[]) AND a.attnum > 0 AND NOT a.attisdropped
  ORDER BY 1, a.attnum`,
  rowSecurity: `SELECT c.relname::text AS table_name, pg_catalog.row_security_active(c.oid) AS row_security_active
  FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p') AND c.relname = ANY($1::text[])
  ORDER BY 1`,
  accounts: `SELECT pg_catalog.left(a.tenant_id::text, 8) AS tenant_ref,
  COALESCE(t.is_system_tenant, false) AS tenant_is_system,
  (pg_catalog.starts_with(${NAME_KEY('t.name')}, $1) OR pg_catalog.starts_with(${NAME_KEY('t.legal_business_name')}, $1)) AS tenant_is_property_pros,
  (t.id IS NOT NULL) AS tenant_found,
  (SELECT count(*)::int FROM public.checkalt_tenant_accounts o WHERE o.tenant_id = a.tenant_id) AS tenant_account_rows,
  COALESCE(a.sso_user_id, '') AS sso_user_id,
  ${LAST4('a.deposit_account_number')} AS account_last4,
  pg_catalog.length(${DIGITS('a.deposit_account_number')})::int AS account_digits,
  COALESCE(a.bus_unit_id, '') AS bus_unit_id,
  COALESCE(a.bus_unit_name, '') AS bus_unit_name,
  pg_catalog.lower(pg_catalog.split_part(COALESCE(a.email, ''), '@', 2)) AS email_domain,
  (pg_catalog.btrim(COALESCE(a.first_name, '')) <> '' AND pg_catalog.btrim(COALESCE(a.last_name, '')) <> '') AS names_set,
  a.enabled AS enabled,
  ${MINUTE('a.registered_at')} AS registered_minute,
  ${MINUTE('a.updated_at')} AS updated_minute,
  EXISTS (SELECT 1 FROM public.checkalt_tenant_accounts o WHERE o.tenant_id <> a.tenant_id
    AND ${DIGITS('o.deposit_account_number')} = ${DIGITS('a.deposit_account_number')}) AS account_on_other_tenant,
  EXISTS (SELECT 1 FROM public.checkalt_tenant_accounts o WHERE o.tenant_id <> a.tenant_id
    AND pg_catalog.lower(o.sso_user_id) = pg_catalog.lower(a.sso_user_id)) AS user_on_other_tenant
  FROM public.checkalt_tenant_accounts a LEFT JOIN public.tenants t ON t.id = a.tenant_id
  ORDER BY COALESCE(t.is_system_tenant, false) DESC, a.tenant_id, a.registered_at NULLS LAST, a.id`,
  platform: `SELECT COALESCE(c.business_unit, '') AS business_unit,
  COALESCE(c.merchant, '') AS merchant,
  ${LAST4('c.depositor_account_id')} AS depositor_account_last4,
  (pg_catalog.btrim(COALESCE(c.fi_key, '')) <> '') AS fi_key_set,
  c.default_enabled AS default_enabled
  FROM public.checkalt_config c WHERE c.singleton IS TRUE`,
  rollback: 'ROLLBACK',
});

/** Every statement the inspect may send, for the tests' allowlist. */
export const INSPECT_STATEMENTS = Object.freeze(Object.values(Q));

const T = Object.freeze({
  checkalt_tenant_accounts: ['id', 'tenant_id', 'sso_user_id', 'deposit_account_number', 'first_name', 'last_name', 'email',
    'enabled', 'registered_at', 'updated_at', 'bus_unit_id', 'bus_unit_name'],
  tenants: ['id', 'name', 'legal_business_name', 'is_system_tenant'],
  checkalt_config: ['singleton', 'business_unit', 'merchant', 'depositor_account_id', 'fi_key', 'default_enabled'],
});
export const INSPECT_TABLES = Object.freeze(Object.keys(T));
/** The columns each data statement reads. */
export const STATEMENT_REQUIRES = Object.freeze({
  accounts: { checkalt_tenant_accounts: T.checkalt_tenant_accounts, tenants: T.tenants },
  platform: { checkalt_config: T.checkalt_config },
});

const LABEL_RE = /^[a-z][a-z0-9_]{0,40}$/;
const label = (v) => (v === '' || v == null ? '(none)' : LABEL_RE.test(String(v)) ? String(v) : 'other');
const pick = (re) => (v) => (v === '' || v == null ? '(none)' : re.test(String(v)) ? String(v) : 'other');
const MINUTE_RE = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])T([01]\d|2[0-3]):[0-5]\dZ$/;
const minute = pick(MINUTE_RE);
/** A plain user name: no @, no spaces, no uuid-length hex. */
const USER_RE = /^[A-Za-z][A-Za-z0-9._-]{0,63}$/;
const user = (v) => (v != null && /^[0-9a-f]{8}-?[0-9a-f]{4}/i.test(String(v)) ? 'other' : pick(USER_RE)(v));
const tenantRef = pick(/^[0-9a-f]{8}$/);
const last4 = pick(/^\d{4}$/);
const busUnitId = pick(/^\d{1,18}$/);
const BUS_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9 &.,'()/-]{0,79}$/;
/** A business unit or merchant name: never a run of 5+ digits (an account number) or a uuid-shaped key. */
const busName = (v) => (v != null && (/\d{5,}/.test(String(v)) || /^[0-9a-f]{8}-?[0-9a-f]{4}/i.test(String(v))) ? 'other' : pick(BUS_NAME_RE)(v));
const domain = pick(/^[a-z0-9](?:[a-z0-9-]{0,62}\.)+[a-z]{2,24}$/);
const int = (v) => (Number.isInteger(v) && v >= 0 ? v : null);
const bool = (v) => (v === true ? true : v === false ? false : null);
const section = (r, key, map) => (r[key] === undefined
  ? { read: false, reason: r.skipped?.[key] || 'not_read' }
  : { read: true, rows: r[key].map(map) });

/** Pure: one account row as printed. */
export const accountRow = (x) => ({
  tenant_ref: tenantRef(x.tenant_ref),
  tenant_is_system: x.tenant_is_system === true,
  tenant_is_property_pros: x.tenant_is_property_pros === true,
  tenant_found: x.tenant_found === true,
  tenant_account_rows: int(x.tenant_account_rows),
  sso_user_id: user(x.sso_user_id),
  account_last4: last4(x.account_last4),
  account_digits: int(x.account_digits),
  bus_unit_id: busUnitId(x.bus_unit_id),
  bus_unit_name: busName(x.bus_unit_name),
  email_domain: domain(x.email_domain),
  names_set: x.names_set === true,
  enabled: bool(x.enabled),
  registered_minute: minute(x.registered_minute),
  updated_minute: minute(x.updated_minute),
  account_on_other_tenant: x.account_on_other_tenant === true,
  user_on_other_tenant: x.user_on_other_tenant === true,
});

/** Pure: builds the report from the rows the statements returned. */
export function buildReport(r) {
  const session = r.session?.[0] || {};
  return {
    inspect: INSPECT_ID,
    read_only: true,
    transaction_read_only: session.transaction_read_only === 'on',
    current_user: session.current_user,
    session_user: session.session_user,
    server_major_version: Math.floor(Number(session.server_version_num || 0) / 10000),
    question: 'what does ChecksOps hold for each tenant\'s Check Alt registration (user id, account, business unit) and for the platform Check Alt configuration, to compare with Check Alt?',
    fi_keys: 'not read: FI keys are kept in Secrets Manager, not in these tables; checkalt_config.fi_key is reported as set or not set only',
    timestamps: 'UTC, truncated to the minute',
    row_security: r.rowSecurity === undefined
      ? { read: false, reason: 'not_read' }
      : Object.fromEntries(r.rowSecurity.map((x) => [label(x.table_name), x.row_security_active === true])),
    accounts: section(r, 'accounts', accountRow),
    platform: section(r, 'platform', (x) => ({
      business_unit: busUnitId(x.business_unit) === 'other' ? busName(x.business_unit) : busUnitId(x.business_unit),
      merchant: busName(x.merchant),
      depositor_account_last4: last4(x.depositor_account_last4),
      fi_key_set: x.fi_key_set === true,
      default_enabled: bool(x.default_enabled),
    })),
  };
}

export function loadInspectConfig(root) {
  return JSON.parse(fs.readFileSync(path.join(root, CONFIG_REL), 'utf8'));
}

/**
 * Runs the inspect on a connected client: BEGIN READ ONLY ... ROLLBACK of the fixed statements in Q only. A data
 * statement runs only when every table and column it reads exists. Returns the structured result; never throws.
 */
export async function inspectCheckAltTenantAccounts({ connect }) {
  const names = new Map(Object.entries(Q).map(([k, v]) => [v, k]));
  let client = null;
  let stage = null;
  const rows = async (sql, params) => { stage = names.get(sql); return (await client.query(sql, params)).rows; };
  try {
    stage = 'connect';
    client = await connect();
    await rows(Q.begin);
    await rows(Q.searchPath);
    await rows(Q.statementTimeout);
    await rows(Q.lockTimeout);
    await rows(Q.timeZone);
    const r = { skipped: {} };
    r.session = await rows(Q.session);
    if (r.session?.[0]?.transaction_read_only !== 'on') {
      return fail(CODES.UNRELATED_MUTATION, 'checkalt tenant accounts inspect refused: the transaction is not read-only');
    }
    r.columns = await rows(Q.columns, [[...INSPECT_TABLES]]);
    r.rowSecurity = await rows(Q.rowSecurity, [[...INSPECT_TABLES]]);
    const have = new Set(r.columns.map((c) => `${c.table_name}.${c.column_name}`));
    const missing = (key) => Object.entries(STATEMENT_REQUIRES[key]).flatMap(([t, cols]) => cols.filter((c) => !have.has(`${t}.${c}`)).map((c) => `${t}.${c}`));
    for (const key of Object.keys(STATEMENT_REQUIRES)) {
      const gone = missing(key);
      if (gone.length) { r.skipped[key] = `columns_missing:${gone.join(',')}`; continue; }
      r[key] = await rows(Q[key], key === 'accounts' ? [PROPERTY_PROS_KEY] : undefined);
    }
    return ok(buildReport(r));
  } catch (error) {
    return fail(CODES.UNRELATED_MUTATION, 'checkalt tenant accounts inspect failed', {
      read_only: true,
      stage,
      error_code: safeErrorCode(error),
    });
  } finally {
    if (client) {
      try { await client.query(Q.rollback); } catch { /* closed below */ }
      try { await client.end(); } catch { /* nothing to report */ }
    }
  }
}
