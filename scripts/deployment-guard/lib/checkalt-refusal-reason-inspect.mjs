/**
 * Read-only production inspect of why Check Alt refused a deposit (inspect only; there is no apply).
 * Owner 2026-12-29, about Condition One's refused deposit: "Why did it fail", then "yes, build the look-only check for
 * the bank's reason".
 *
 * A deposit press that Check Alt answers not-ok leaves its checkalt_deposits row with status 'error', failure_class
 * 'provider_error', no checkalt_reference and Check Alt's own words in last_error: statusDescription, else error, else
 * message (since the 2026-12-29 refusal message fix), else the literal 'provider_error', cut to 300 characters (providers/production/checkalt-submit.mjs). The literal means that
 * Check Alt sent no words; the names of the fields it did send are in last_status_payload.response_keys.
 *
 * SQL 201's and SQL 211's resets clear last_error, so this is read before such a reset is applied.
 *
 * One transaction: BEGIN READ ONLY, search_path pg_catalog, statement and lock timeouts, TimeZone UTC, then the fixed
 * SELECTs in Q, then ROLLBACK. Nothing else is ever sent: there is no SQL argument and every statement text is a
 * constant of this file. The only bind value is the table list.
 *
 * Output:
 *   - refused: one entry per refused row (at most 20, newest first): the first 8 hex characters of the tenant id, the
 *     business unit name saved for that tenant, minute timestamps (the deposit's and the registration's), Check Alt's
 *     words after redactReason, whether they are only the default, the response field names and the response status;
 *   - history: the other deposits of those tenants (at most 50, newest first): status, whether it has a reference, and
 *     minute timestamps.
 * Never an id, amount, reference or idempotency key. redactReason removes e-mail addresses, links, uuids, long tokens
 * and every run of 4 or more digits. It cannot recognize a person's name: the text is Check Alt's own free text, so read
 * the output before it is recorded in the repository.
 *
 * A failure (connecting included) reports the stage and the error's code / SQLSTATE only.
 */
import fs from 'node:fs';
import path from 'node:path';
import { CODES, fail, ok } from './errors.mjs';
import { safeErrorCode } from './mortgage-desk-access-inspect.mjs';

export { safeErrorCode };

export const INSPECT_ID = 'checkalt-refusal-reason-inspect';
export const CONFIG_REL = 'ops/deployment-guard/checkalt-refusal-reason-inspect.json';
export const REFUSED_LIMIT = 20;
export const HISTORY_LIMIT = 50;
/** What checkalt-submit.mjs saves when Check Alt's answer has neither statusDescription nor error. */
export const DEFAULT_REASON = 'provider_error';

const MINUTE = (expr) => `COALESCE(pg_catalog.to_char(pg_catalog.date_trunc('minute', ${expr}), 'YYYY-MM-DD"T"HH24:MI"Z"'), '')`;
/** SQL 201's and SQL 211's refused attempt, without their minute, check or only-row conditions. */
const REFUSED = (d) => `${d}.checkalt_reference IS NULL AND ${d}.status = 'error' AND ${d}.failure_class = 'provider_error'
    AND ${d}.last_error IS NOT NULL AND ${d}.provider_http_attempted_at IS NOT NULL`;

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
  refused: `SELECT pg_catalog.left(d.tenant_id::text, 8) AS tenant_ref,
  COALESCE((SELECT pg_catalog.min(a.bus_unit_name) FROM public.checkalt_tenant_accounts a WHERE a.tenant_id = d.tenant_id), '') AS bus_unit_name,
  ${MINUTE('(SELECT pg_catalog.max(a.registered_at) FROM public.checkalt_tenant_accounts a WHERE a.tenant_id = d.tenant_id)')} AS registered_minute,
  ${MINUTE('(SELECT pg_catalog.max(a.updated_at) FROM public.checkalt_tenant_accounts a WHERE a.tenant_id = d.tenant_id)')} AS registration_updated_minute,
  ${MINUTE('d.created_at')} AS created_minute,
  ${MINUTE('d.provider_http_attempted_at')} AS attempted_minute,
  pg_catalog.left(d.last_error, 300) AS reason,
  CASE WHEN pg_catalog.jsonb_typeof(d.last_status_payload->'response_keys') = 'array'
    THEN d.last_status_payload->'response_keys' ELSE NULL END AS response_keys,
  COALESCE(d.last_status_payload->>'status_code', '') AS response_status
  FROM public.checkalt_deposits d
  WHERE ${REFUSED('d')}
  ORDER BY d.provider_http_attempted_at DESC, d.id LIMIT ${REFUSED_LIMIT}`,
  history: `SELECT pg_catalog.left(h.tenant_id::text, 8) AS tenant_ref,
  h.status::text AS status,
  (h.checkalt_reference IS NOT NULL) AS has_reference,
  ${MINUTE('h.created_at')} AS created_minute,
  ${MINUTE('h.submitted_at')} AS submitted_minute,
  ${MINUTE('h.cleared_at')} AS cleared_minute
  FROM public.checkalt_deposits h
  WHERE h.tenant_id IN (SELECT d.tenant_id FROM public.checkalt_deposits d WHERE ${REFUSED('d')})
    AND (${REFUSED('h')}) IS NOT TRUE
  ORDER BY h.created_at DESC, h.id LIMIT ${HISTORY_LIMIT}`,
  rollback: 'ROLLBACK',
});

/** Every statement the inspect may send, for the tests' allowlist. */
export const INSPECT_STATEMENTS = Object.freeze(Object.values(Q));

const ACCOUNTS = ['tenant_id', 'bus_unit_name', 'registered_at', 'updated_at'];
const REFUSED_COLUMNS = ['id', 'tenant_id', 'checkalt_reference', 'status', 'failure_class', 'last_error', 'provider_http_attempted_at', 'created_at'];
export const INSPECT_TABLES = Object.freeze(['checkalt_deposits', 'checkalt_tenant_accounts']);
/** The columns each data statement reads. */
export const STATEMENT_REQUIRES = Object.freeze({
  refused: { checkalt_deposits: [...REFUSED_COLUMNS, 'last_status_payload'], checkalt_tenant_accounts: ACCOUNTS },
  history: { checkalt_deposits: [...REFUSED_COLUMNS, 'submitted_at', 'cleared_at'] },
});

/**
 * Check Alt's words with everything that identifies an account, person or secret by shape removed. Links and e-mail
 * addresses go first, then uuids and tokens, then digits (separators inside a number do not hide it).
 */
export function redactReason(value) {
  return String(value ?? '')
    .replace(/[^\x20-\x7e]+/g, ' ')
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, '[link]')
    .replace(/[^\s@<>"']+@[^\s@<>"']+/g, '[email]')
    .replace(/\b[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}\b/gi, '[id]')
    .replace(/\d(?:[ .,-]?\d){3,}/g, '[number]')
    .replace(/[A-Za-z0-9_+/=-]{25,}(?:\.[A-Za-z0-9_+/=-]+)*/g, '[token]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 300);
}

const pick = (re) => (v) => (v === '' || v == null ? '(none)' : re.test(String(v)) ? String(v) : 'other');
const label = pick(/^[a-z][a-z0-9_]{0,40}$/);
const minute = pick(/^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])T([01]\d|2[0-3]):[0-5]\dZ$/);
const tenantRef = pick(/^[0-9a-f]{8}$/);
const fieldName = pick(/^[A-Za-z][A-Za-z0-9_]{0,40}$/);
const responseStatus = pick(/^(\d{1,3}|[A-Za-z][A-Za-z _-]{0,40})$/);
const BUS_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9 &.,'()/-]{0,79}$/;
/** A business unit name: never a run of 5+ digits (an account number) or a uuid-shaped key. */
const busName = (v) => (v != null && (/\d{5,}/.test(String(v)) || /^[0-9a-f]{8}-?[0-9a-f]{4}/i.test(String(v))) ? 'other' : pick(BUS_NAME_RE)(v));
const section = (r, key, map) => (r[key] === undefined
  ? { read: false, reason: r.skipped?.[key] || 'not_read' }
  : { read: true, rows: r[key].map(map) });

/** Pure: one refused row as printed. */
export const refusedRow = (x) => ({
  tenant_ref: tenantRef(x.tenant_ref),
  bus_unit_name: busName(x.bus_unit_name),
  registered_minute: minute(x.registered_minute),
  registration_updated_minute: minute(x.registration_updated_minute),
  created_minute: minute(x.created_minute),
  attempted_minute: minute(x.attempted_minute),
  reason: redactReason(x.reason),
  reason_is_default: x.reason === DEFAULT_REASON,
  response_keys: Array.isArray(x.response_keys) ? x.response_keys.slice(0, 40).map(fieldName) : null,
  response_status: responseStatus(x.response_status),
});

/** Pure: one earlier deposit as printed. */
export const historyRow = (x) => ({
  tenant_ref: tenantRef(x.tenant_ref),
  status: label(x.status),
  has_reference: x.has_reference === true,
  created_minute: minute(x.created_minute),
  submitted_minute: minute(x.submitted_minute),
  cleared_minute: minute(x.cleared_minute),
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
    question: 'what did Check Alt say when it refused a deposit that is still blocked, whose is it, and how did that tenant\'s other deposits go?',
    timestamps: 'UTC, truncated to the minute',
    limits: { refused: REFUSED_LIMIT, history: HISTORY_LIMIT },
    row_security: r.rowSecurity === undefined
      ? { read: false, reason: 'not_read' }
      : Object.fromEntries(r.rowSecurity.map((x) => [label(x.table_name), x.row_security_active === true])),
    refused: section(r, 'refused', refusedRow),
    history: section(r, 'history', historyRow),
  };
}

export function loadInspectConfig(root) {
  return JSON.parse(fs.readFileSync(path.join(root, CONFIG_REL), 'utf8'));
}

/**
 * Runs the inspect on a connected client: BEGIN READ ONLY ... ROLLBACK of the fixed statements in Q only. A data
 * statement runs only when every table and column it reads exists. Returns the structured result; never throws.
 */
export async function inspectCheckAltRefusalReason({ connect }) {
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
      return fail(CODES.UNRELATED_MUTATION, 'checkalt refusal reason inspect refused: the transaction is not read-only');
    }
    r.columns = await rows(Q.columns, [[...INSPECT_TABLES]]);
    r.rowSecurity = await rows(Q.rowSecurity, [[...INSPECT_TABLES]]);
    const have = new Set(r.columns.map((c) => `${c.table_name}.${c.column_name}`));
    for (const [key, requires] of Object.entries(STATEMENT_REQUIRES)) {
      const gone = Object.entries(requires).flatMap(([t, cols]) => cols.map((c) => `${t}.${c}`)).filter((c) => !have.has(c));
      if (gone.length) { r.skipped[key] = `columns_missing:${gone.join(',')}`; continue; }
      r[key] = await rows(Q[key]);
    }
    return ok(buildReport(r));
  } catch (error) {
    return fail(CODES.UNRELATED_MUTATION, 'checkalt refusal reason inspect failed', {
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
