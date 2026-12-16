/**
 * Read-only production lookup of the ids the production automation schedules are created with
 * (inspect only; there is no apply).
 *
 * Owner 2026-12-16: "Then start turning on the robot in production", then "Yes" to looking up the
 * production company ids. The production schedule workflows
 * (guarded-production-auto-{deposit,payout}{,-dry-run}-schedule.yml) take two inputs that are
 * "read from production: they are given for the run and committed nowhere"
 * (ops/auto-deposit-dry-run-schedule.md, ## Production):
 *   - actor_application_user_id: the platform owner's application_user_id, the one
 *     public.is_platform_owner() is true for (SQL 137: an identity_accounts row, status active or
 *     isolated_test, whose lower(email) is the platform-owner mailbox);
 *   - tenant_ids: the production companies the owner named for the automation, Freedom Adjustment
 *     and Property Pros Consulting (aws/functions/api/auto-deposit-dry-run.mjs).
 * The live production website has no company id field yet, and no other inspect prints an id, so
 * this tool is the read.
 *
 * Unlike the other inspects, this one prints ids: they are the answer. It prints nothing else that
 * identifies a person: no email, no name of a person, no amount, no bank detail. For each target
 * it prints the matching organizations (at most 5) with their id, which name field matched, whether
 * the tenant is a test account, its member count and its created minute; for the platform owner,
 * the matching identity count and the application_user_id when exactly one matches. The ids are
 * passed to the schedule run by the owner and are committed nowhere (the record keeps only the
 * output's sha256 and the match counts).
 *
 * One transaction: BEGIN READ ONLY, search_path pg_catalog, statement and lock timeouts,
 * TimeZone UTC, then the fixed SELECTs in Q, then ROLLBACK. The name keys and the mailbox are bind
 * parameters fixed in this file; there is no SQL argument.
 */
import fs from 'node:fs';
import path from 'node:path';
import { CODES, fail, ok } from './errors.mjs';
import { safeErrorCode } from './mortgage-desk-access-inspect.mjs';

export { safeErrorCode };

export const INSPECT_ID = 'schedule-ids-production-inspect';
export const CONFIG_REL = 'ops/deployment-guard/schedule-ids-production-inspect.json';
/** The platform-owner mailbox of SQL 137 (aws/workflows/sql/137_platform_owner_identity.sql), a bind parameter only. */
export const PLATFORM_OWNER_EMAIL = 'checksopsadmin@gmail.com';
/** The organizations the owner named, as name-key prefixes (lower-cased, a-z0-9 only). */
export const TARGETS = Object.freeze({
  'freedom-adjustment': 'freedomadjustment',
  'property-pros-consulting': 'propertyprosconsulting',
});
export const MAX_MATCHES = 5;

const MINUTE = (expr) => `COALESCE(pg_catalog.to_char(pg_catalog.date_trunc('minute', ${expr}), 'YYYY-MM-DD"T"HH24:MI"Z"'), '')`;
const KEY = (expr) => `pg_catalog.regexp_replace(pg_catalog.lower(COALESCE(${expr}, '')), '[^a-z0-9]', '', 'g')`;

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
  tenants: `SELECT t.id::text AS tenant_id,
  (${KEY('t.name')} LIKE $1 || '%') AS name_matches,
  (${KEY('t.legal_business_name')} LIKE $1 || '%') AS legal_name_matches,
  t.is_test_account AS is_test_account,
  (SELECT count(*)::int FROM public.tenant_users u WHERE u.tenant_id = t.id) AS members,
  ${MINUTE('t.created_at')} AS created_minute
  FROM public.tenants t
  WHERE ${KEY('t.name')} LIKE $1 || '%' OR ${KEY('t.legal_business_name')} LIKE $1 || '%'
  ORDER BY t.created_at NULLS LAST, t.id LIMIT ${MAX_MATCHES + 1}`,
  owner: `SELECT ia.application_user_id::text AS application_user_id, ia.status::text AS identity_status
  FROM public.identity_accounts ia
  WHERE ia.status IN ('active', 'isolated_test') AND pg_catalog.lower(ia.email) = $1
  ORDER BY ia.application_user_id LIMIT 3`,
  rollback: 'ROLLBACK',
});

/** Every statement the inspect may send, for the tests' allowlist. */
export const INSPECT_STATEMENTS = Object.freeze(Object.values(Q));

/** The columns each data statement reads; a statement runs only when all of them exist. */
export const STATEMENT_REQUIRES = Object.freeze({
  tenants: { tenants: ['id', 'name', 'legal_business_name', 'is_test_account', 'created_at'], tenant_users: ['tenant_id'] },
  owner: { identity_accounts: ['application_user_id', 'status', 'email'] },
});
export const INSPECT_TABLES = Object.freeze([...new Set(Object.values(STATEMENT_REQUIRES).flatMap((r) => Object.keys(r)))]);

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const uuid = (v) => (typeof v === 'string' && UUID_RE.test(v) ? v : null);
const MINUTE_RE = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])T([01]\d|2[0-3]):[0-5]\dZ$/;
const minute = (v) => (v === '' || v == null ? '(none)' : MINUTE_RE.test(String(v)) ? String(v) : 'other');
const int = (v) => (Number.isInteger(v) && v >= 0 && v < 1e6 ? v : null);
const bool = (v) => (v === true ? true : v === false ? false : null);
const LABEL_RE = /^[a-z][a-z0-9_]{0,30}$/;
const label = (v) => (typeof v === 'string' && LABEL_RE.test(v) ? v : 'other');

/** Pure: builds the report from the rows the statements returned. */
export function buildReport(r) {
  const session = r.session?.[0] || {};
  const targets = Object.fromEntries(Object.keys(TARGETS).map((key) => {
    const rows = r.tenants?.[key];
    if (rows === undefined) return [key, { read: false, reason: r.skipped?.tenants || 'not_read' }];
    const shown = rows.slice(0, MAX_MATCHES).map((x) => ({
      tenant_id: uuid(x.tenant_id),
      name_matches: bool(x.name_matches),
      legal_name_matches: bool(x.legal_name_matches),
      is_test_account: bool(x.is_test_account),
      members: int(x.members),
      created_minute: minute(x.created_minute),
    }));
    return [key, {
      read: true,
      matches: rows.length > MAX_MATCHES ? `more_than_${MAX_MATCHES}` : rows.length,
      single_match: rows.length === 1,
      rows: shown,
    }];
  }));
  const ownerRows = r.owner;
  return {
    inspect: INSPECT_ID,
    read_only: true,
    transaction_read_only: session.transaction_read_only === 'on',
    current_user: session.current_user,
    session_user: session.session_user,
    server_major_version: Math.floor(Number(session.server_version_num || 0) / 10000),
    question: 'which production tenant ids belong to Freedom Adjustment and Property Pros Consulting, and which application_user_id is the platform owner?',
    timestamps: 'UTC, truncated to the minute',
    targets,
    platform_owner: ownerRows === undefined ? { read: false, reason: r.skipped?.owner || 'not_read' } : {
      read: true,
      identities_matched: ownerRows.length,
      single_match: ownerRows.length === 1,
      application_user_id: ownerRows.length === 1 ? uuid(ownerRows[0].application_user_id) : null,
      identity_status: ownerRows.length === 1 ? label(ownerRows[0].identity_status) : null,
    },
  };
}

export function loadInspectConfig(root) {
  return JSON.parse(fs.readFileSync(path.join(root, CONFIG_REL), 'utf8'));
}

/**
 * Runs the inspect on a connected client: BEGIN READ ONLY ... ROLLBACK of the fixed statements
 * in Q only. A data statement runs only when every table and column it reads exists. Returns
 * the structured result; never throws.
 */
export async function inspectScheduleIds({ connect }) {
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
      return fail(CODES.UNRELATED_MUTATION, 'schedule ids inspect refused: the transaction is not read-only');
    }
    r.columns = await rows(Q.columns, [[...INSPECT_TABLES]]);
    const have = new Set(r.columns.map((c) => `${c.table_name}.${c.column_name}`));
    const missing = (requires) => Object.entries(requires).flatMap(([t, cols]) => cols.filter((c) => !have.has(`${t}.${c}`)).map((c) => `${t}.${c}`));
    const goneTenants = missing(STATEMENT_REQUIRES.tenants);
    if (goneTenants.length) {
      r.skipped.tenants = `columns_missing:${goneTenants.join(',')}`;
    } else {
      r.tenants = {};
      for (const [key, nameKey] of Object.entries(TARGETS)) r.tenants[key] = await rows(Q.tenants, [nameKey]);
    }
    const goneOwner = missing(STATEMENT_REQUIRES.owner);
    if (goneOwner.length) r.skipped.owner = `columns_missing:${goneOwner.join(',')}`;
    else r.owner = await rows(Q.owner, [PLATFORM_OWNER_EMAIL]);
    return ok(buildReport(r));
  } catch (error) {
    return fail(CODES.UNRELATED_MUTATION, 'schedule ids inspect failed', {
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
