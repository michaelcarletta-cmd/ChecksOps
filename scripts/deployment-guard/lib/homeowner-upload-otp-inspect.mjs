/**
 * Read-only production inspect of the public homeowner check-upload sign-in (one-time codes) in
 * one time window (inspect only; there is no apply). Incident 2026-12-07 07:27-08:28 UTC: the
 * production API Gateway access log shows one outside address calling homeowner-upload-otp-start
 * 18 times, sending 599 wrong homeowner-upload-otp-verify guesses, getting 6 verify 200s, 4
 * homeowner-upload-session 200s and one homeowner-upload-check 200. The owner has never sent a
 * homeowner to that flow. The questions: which emails got codes, were any tied to a lead or a
 * contractor, did any belong to someone who existed before the window, and what did the visitor
 * create or get shown.
 *
 * What the Lambda does (aws/functions/api/homeowner-otp.mjs, homeowner.mjs; SQL 68 and 69):
 *   - otp-start inserts a public.homeowner_upload_otp_challenges row (email lower-cased and
 *     trimmed, optional lead_id / contractor_profile_id) and mails the code to that email;
 *   - otp-verify (aws_public_homeowner_upload_otp_verify) marks the challenge used, inserts a
 *     public.homeowner_upload_sessions row and RETURNS the lead (name, email, zip, loss type),
 *     the contractor profile and the 20 newest public.homeowner_check_uploads rows whose
 *     lower(homeowner_email) is that email (id, file_path, status, note); a wrong guess writes
 *     nothing;
 *   - upload-session returns the same lead, contractor and uploads again;
 *   - upload-check stores a file and inserts a public.homeowner_check_uploads row.
 *
 * One transaction: BEGIN READ ONLY, search_path pg_catalog, statement and lock timeouts,
 * TimeZone UTC, then the fixed SELECTs in Q, then ROLLBACK. Nothing else is ever sent. The only
 * inputs are the two instants of the window [from, to), always bound as $1 and $2; every
 * statement text is a constant of this file.
 *
 * Output: counts, booleans, code labels, minute timestamps and MASKED emails (the first
 * character of the local part, '***@' and the domain, built in SQL: the full address never
 * leaves the database). Never a full email, a name, a phone, an id, a token, a hash, a code, a
 * file path or a note. The per-email statements share one ranking (first challenge, then email)
 * and return its ordinal n, which is how their rows are put together without the address.
 *
 * A failure (connecting included) reports the stage and the error's code / SQLSTATE only.
 */
import fs from 'node:fs';
import path from 'node:path';
import { CODES, fail, ok } from './errors.mjs';
import { safeErrorCode } from './mortgage-desk-access-inspect.mjs';

export { safeErrorCode };

export const INSPECT_ID = 'homeowner-upload-otp-inspect';
export const CONFIG_REL = 'ops/deployment-guard/homeowner-upload-otp-inspect.json';
/** The most distinct emails listed one by one (the totals still count all of them). */
export const EMAIL_LIMIT = 50;
/** The longest window accepted. */
export const MAX_WINDOW_HOURS = 48;
/** aws_public_homeowner_upload_otp_verify returns at most this many earlier uploads. */
export const VERIFY_UPLOADS_SHOWN_LIMIT = 20;

/** Strictly YYYY-MM-DDTHH:MM:SSZ (UTC, seconds, no fraction, no offset). */
export const INSTANT_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;

/** The instant in canonical form, or null when it is not a real YYYY-MM-DDTHH:MM:SSZ instant. */
export function parseInstant(value) {
  if (typeof value !== 'string' || !INSTANT_RE.test(value)) return null;
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) return null;
  // A date that does not exist (2026-02-30) parses to another day: refuse it.
  return new Date(ms).toISOString() === `${value.slice(0, -1)}.000Z` ? value : null;
}

/** { from, to } or { error: 'instant_invalid' | 'window_empty' | 'window_too_long' }. */
export function parseWindow(fromValue, toValue) {
  const from = parseInstant(fromValue);
  const to = parseInstant(toValue);
  if (!from || !to) return { error: 'instant_invalid' };
  const span = Date.parse(to) - Date.parse(from);
  if (span <= 0) return { error: 'window_empty' };
  if (span > MAX_WINDOW_HOURS * 3600 * 1000) return { error: 'window_too_long' };
  return { from, to };
}

export const NOT_INSPECTED = Object.freeze({
  api_gateway_access_log: 'The API Gateway access log (source addresses, request times, status codes) is not read by this tool; it reads the database only.',
  failed_verify_attempts: 'A wrong homeowner-upload-otp-verify guess writes no row (aws_public_homeowner_upload_otp_verify returns invalid_code before any write), so the wrong guesses are not visible here.',
  emails_sent: 'Whether each code email was delivered (SES) is not read; a challenge row means the Lambda went on to send one.',
  stored_files: 'The uploaded file itself (S3) is not read; only whether the upload row has a file path.',
  contractor_directory_reads: 'public-contractor-directory only reads contractor_profiles (no row is written), so those calls leave nothing to count.',
});

// --- SQL fragments (constants; the only inputs are $1 = from and $2 = to) -----------------

const norm = (expr) => `pg_catalog.lower(pg_catalog.btrim(${expr}))`;
/** The masked form of a normalized address: first character of the local part, ***@, domain. */
export const maskSql = (expr) => `pg_catalog.substr(pg_catalog.split_part(${expr}, '@', 1), 1, 1) || '***@' || pg_catalog.split_part(${expr}, '@', 2)`;
/** A timestamptz to the minute, in UTC (TimeZone is set to UTC in the transaction). */
const minuteSql = (expr) => `pg_catalog.to_char(pg_catalog.date_trunc('minute', ${expr}), 'YYYY-MM-DD"T"HH24:MI"Z"')`;
const inWindow = (expr) => `${expr} >= $1::timestamptz AND ${expr} < $2::timestamptz`;
const CHALLENGES = 'public.homeowner_upload_otp_challenges';

/** The window's distinct challenge emails, ranked by first challenge then address (n = 1, 2, ...). */
const RANKED = `ranked AS (
    SELECT e.addr, pg_catalog.row_number() OVER (ORDER BY e.first_at, e.addr)::int AS n
    FROM (SELECT ${norm('c.email')} AS addr, pg_catalog.min(c.created_at) AS first_at
          FROM ${CHALLENGES} c
          WHERE ${inWindow('c.created_at')}
          GROUP BY 1) e)`;
/** Whether an address had a challenge in the window. */
const challenged = (expr) => `EXISTS (SELECT 1 FROM ${CHALLENGES} c WHERE ${norm('c.email')} = ${expr} AND ${inWindow('c.created_at')})`;
const perEmail = (columns, lateral = '') => `WITH ${RANKED}
  SELECT r.n, ${maskSql('r.addr')} AS masked_email,
${columns}
  FROM ranked r${lateral}
  WHERE r.n <= ${EMAIL_LIMIT}
  ORDER BY r.n`;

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
  // Whether row-level security filters what this login reads (true would make the counts partial).
  rowSecurity: `SELECT c.relname::text AS table_name, pg_catalog.row_security_active(c.oid) AS row_security_active
  FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p') AND c.relname = ANY($1::text[])
  ORDER BY 1`,
  // 1. The code challenges created in the window.
  challenges: `SELECT pg_catalog.count(*)::int AS challenges,
  pg_catalog.count(*) FILTER (WHERE c.used_at IS NOT NULL)::int AS used,
  pg_catalog.count(*) FILTER (WHERE c.used_at IS NULL)::int AS unused,
  pg_catalog.count(*) FILTER (WHERE c.lead_id IS NOT NULL)::int AS with_lead,
  pg_catalog.count(*) FILTER (WHERE c.contractor_profile_id IS NOT NULL)::int AS with_contractor_profile,
  pg_catalog.count(DISTINCT ${norm('c.email')})::int AS distinct_emails,
  ${minuteSql('pg_catalog.min(c.created_at)')} AS first_created_at,
  ${minuteSql('pg_catalog.max(c.created_at)')} AS last_created_at
  FROM ${CHALLENGES} c
  WHERE ${inWindow('c.created_at')}`,
  // 1. Per distinct email (masked), in the shared ranking.
  emails: perEmail(`  s.challenges, s.used, s.first_created_at, s.last_created_at,
  s.any_lead, s.any_contractor_profile, s.used_with_lead, s.used_with_contractor_profile`, `
  CROSS JOIN LATERAL (
    SELECT pg_catalog.count(*)::int AS challenges,
      pg_catalog.count(*) FILTER (WHERE c.used_at IS NOT NULL)::int AS used,
      ${minuteSql('pg_catalog.min(c.created_at)')} AS first_created_at,
      ${minuteSql('pg_catalog.max(c.created_at)')} AS last_created_at,
      COALESCE(pg_catalog.bool_or(c.lead_id IS NOT NULL), false) AS any_lead,
      COALESCE(pg_catalog.bool_or(c.contractor_profile_id IS NOT NULL), false) AS any_contractor_profile,
      COALESCE(pg_catalog.bool_or(c.used_at IS NOT NULL AND c.lead_id IS NOT NULL), false) AS used_with_lead,
      COALESCE(pg_catalog.bool_or(c.used_at IS NOT NULL AND c.contractor_profile_id IS NOT NULL), false) AS used_with_contractor_profile
    FROM ${CHALLENGES} c
    WHERE ${norm('c.email')} = r.addr AND ${inWindow('c.created_at')}) s`),
  // 2. Per email: what existed for it before the window (and, for what the visitor made, in it).
  emailChallengesBefore: perEmail(`  (SELECT pg_catalog.count(*)::int FROM ${CHALLENGES} p
    WHERE ${norm('p.email')} = r.addr AND p.created_at < $1::timestamptz) AS challenges_before`),
  emailSessions: perEmail(`  (SELECT pg_catalog.count(*)::int FROM public.homeowner_upload_sessions s
    WHERE ${norm('s.email')} = r.addr AND s.created_at < $1::timestamptz) AS sessions_before,
  (SELECT pg_catalog.count(*)::int FROM public.homeowner_upload_sessions s
    WHERE ${norm('s.email')} = r.addr AND ${inWindow('s.created_at')}) AS sessions_in_window`),
  // The verify function's own predicate: lower(homeowner_email) = the challenge email.
  emailUploads: perEmail(`  (SELECT pg_catalog.count(*)::int FROM public.homeowner_check_uploads u
    WHERE pg_catalog.lower(u.homeowner_email) = r.addr AND u.created_at < $1::timestamptz) AS uploads_before,
  (SELECT pg_catalog.count(*)::int FROM public.homeowner_check_uploads u
    WHERE pg_catalog.lower(u.homeowner_email) = r.addr AND ${inWindow('u.created_at')}) AS uploads_in_window`),
  emailIntroRequests: perEmail(`  (SELECT pg_catalog.count(*)::int FROM public.homeowner_intro_requests i
    WHERE ${norm('i.homeowner_email')} = r.addr AND i.created_at < $1::timestamptz) AS intro_requests_before,
  (SELECT pg_catalog.count(*)::int FROM public.homeowner_intro_requests i
    WHERE ${norm('i.homeowner_email')} = r.addr AND ${inWindow('i.created_at')}) AS intro_requests_in_window`),
  emailProfiles: perEmail(`  EXISTS (SELECT 1 FROM public.profiles p WHERE ${norm('p.email')} = r.addr) AS profile_exists`),
  emailIdentityAccounts: perEmail(`  EXISTS (SELECT 1 FROM public.identity_accounts a WHERE ${norm('a.email')} = r.addr) AS identity_account_exists`),
  // 3. The upload sessions created in the window (one per successful verify).
  sessions: `SELECT pg_catalog.count(*)::int AS sessions,
  pg_catalog.count(*) FILTER (WHERE s.revoked_at IS NOT NULL)::int AS revoked,
  pg_catalog.count(DISTINCT ${norm('s.email')})::int AS distinct_emails,
  pg_catalog.count(*) FILTER (WHERE s.lead_id IS NOT NULL)::int AS with_lead,
  pg_catalog.count(*) FILTER (WHERE s.contractor_profile_id IS NOT NULL)::int AS with_contractor_profile,
  pg_catalog.count(*) FILTER (WHERE ${challenged(norm('s.email'))})::int AS from_challenged_emails,
  ${minuteSql('pg_catalog.min(s.created_at)')} AS first_created_at,
  ${minuteSql('pg_catalog.max(s.created_at)')} AS last_created_at
  FROM public.homeowner_upload_sessions s
  WHERE ${inWindow('s.created_at')}`,
  // 4. The check uploads created in the window: by status and whether a file path is present.
  uploads: `SELECT COALESCE(u.status::text, '') AS status,
  (u.file_path IS NOT NULL AND pg_catalog.btrim(u.file_path) <> '') AS file_path_present,
  pg_catalog.count(*)::int AS uploads,
  ${minuteSql('pg_catalog.min(u.created_at)')} AS first_created_at,
  ${minuteSql('pg_catalog.max(u.created_at)')} AS last_created_at
  FROM public.homeowner_check_uploads u
  WHERE ${inWindow('u.created_at')}
  GROUP BY 1, 2 ORDER BY 1, 2`,
  uploadLinks: `SELECT pg_catalog.count(*)::int AS uploads,
  pg_catalog.count(*) FILTER (WHERE u.lead_id IS NOT NULL)::int AS with_lead,
  pg_catalog.count(*) FILTER (WHERE u.contractor_profile_id IS NOT NULL)::int AS with_contractor_profile,
  pg_catalog.count(DISTINCT u.contractor_profile_id)::int AS contractor_profiles,
  pg_catalog.count(DISTINCT pg_catalog.lower(u.homeowner_email))::int AS distinct_emails,
  pg_catalog.count(*) FILTER (WHERE ${challenged('pg_catalog.lower(u.homeowner_email)')})::int AS from_challenged_emails
  FROM public.homeowner_check_uploads u
  WHERE ${inWindow('u.created_at')}`,
  // 5. The intro requests (leads) created in the window.
  introRequests: `SELECT pg_catalog.count(*)::int AS intro_requests,
  pg_catalog.count(DISTINCT ${norm('i.homeowner_email')})::int AS distinct_emails,
  pg_catalog.count(DISTINCT i.contractor_profile_id)::int AS contractor_profiles,
  pg_catalog.count(*) FILTER (WHERE ${challenged(norm('i.homeowner_email'))})::int AS from_challenged_emails,
  ${minuteSql('pg_catalog.min(i.created_at)')} AS first_created_at,
  ${minuteSql('pg_catalog.max(i.created_at)')} AS last_created_at
  FROM public.homeowner_intro_requests i
  WHERE ${inWindow('i.created_at')}`,
  rollback: 'ROLLBACK',
});

/** Every statement the inspect may send, for the tests' allowlist. */
export const INSPECT_STATEMENTS = Object.freeze(Object.values(Q));

const RANKED_REQUIRES = { homeowner_upload_otp_challenges: ['email', 'created_at'] };
const withRanked = (extra = {}) => Object.fromEntries(Object.keys({ ...RANKED_REQUIRES, ...extra })
  .map((t) => [t, [...new Set([...(RANKED_REQUIRES[t] || []), ...(extra[t] || [])])]]));
const CHALLENGE_COLUMNS = ['email', 'created_at', 'used_at', 'lead_id', 'contractor_profile_id'];
/** The columns each data statement reads; a statement runs only when all of them exist. */
export const STATEMENT_REQUIRES = Object.freeze({
  challenges: { homeowner_upload_otp_challenges: CHALLENGE_COLUMNS },
  emails: { homeowner_upload_otp_challenges: CHALLENGE_COLUMNS },
  emailChallengesBefore: withRanked(),
  emailSessions: withRanked({ homeowner_upload_sessions: ['email', 'created_at'] }),
  emailUploads: withRanked({ homeowner_check_uploads: ['homeowner_email', 'created_at'] }),
  emailIntroRequests: withRanked({ homeowner_intro_requests: ['homeowner_email', 'created_at'] }),
  emailProfiles: withRanked({ profiles: ['email'] }),
  emailIdentityAccounts: withRanked({ identity_accounts: ['email'] }),
  sessions: withRanked({ homeowner_upload_sessions: ['email', 'created_at', 'revoked_at', 'lead_id', 'contractor_profile_id'] }),
  uploads: { homeowner_check_uploads: ['status', 'file_path', 'created_at'] },
  uploadLinks: withRanked({ homeowner_check_uploads: ['homeowner_email', 'created_at', 'lead_id', 'contractor_profile_id'] }),
  introRequests: withRanked({ homeowner_intro_requests: ['homeowner_email', 'created_at', 'contractor_profile_id'] }),
});
export const INSPECT_TABLES = Object.freeze([
  'homeowner_upload_otp_challenges', 'homeowner_upload_sessions', 'homeowner_check_uploads', 'homeowner_intro_requests',
  'profiles', 'identity_accounts',
]);
/** The per-email statements joined onto `emails` by n, and the fields each contributes. */
export const EMAIL_PARTS = Object.freeze({
  emailChallengesBefore: { challenges_before: 'int' },
  emailSessions: { sessions_before: 'int', sessions_in_window: 'int' },
  emailUploads: { uploads_before: 'int', uploads_in_window: 'int' },
  emailIntroRequests: { intro_requests_before: 'int', intro_requests_in_window: 'int' },
  emailProfiles: { profile_exists: 'bool' },
  emailIdentityAccounts: { identity_account_exists: 'bool' },
});

// --- report (pure) -----------------------------------------------------------------------

const LABEL_RE = /^[a-z][a-z0-9_]{0,40}$/;
const label = (v) => (v === '' || v == null ? '(none)' : LABEL_RE.test(String(v)) ? String(v) : 'other');
const MINUTE_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}Z$/;
const minute = (v) => (typeof v === 'string' && MINUTE_RE.test(v) ? v : null);
const int = (v) => (Number.isInteger(v) && v >= 0 ? v : null);
const bool = (v) => (v === true ? true : v === false ? false : null);
/** One optional character, ***@, a host name. Anything else a row carries is not printed. */
export const MASKED_EMAIL_RE = /^[a-z0-9._%+-]?\*\*\*@[a-z0-9.-]{1,253}$/;
export const masked = (v) => (typeof v === 'string' && MASKED_EMAIL_RE.test(v) ? v : '(unprintable)');
const skipped = (r, key) => ({ read: false, reason: r.skipped?.[key] || 'not_read' });
const one = (r, key, map) => (r[key] === undefined ? skipped(r, key) : { read: true, ...map(r[key][0] || {}) });

/** Pure: the per-email entries, the per-email statements joined on the ranking ordinal n. */
export function emailEntries(r) {
  const parts = Object.fromEntries(Object.keys(EMAIL_PARTS).map((key) => [key,
    r[key] === undefined ? null : new Map(r[key].map((row) => [row.n, row]))]));
  return (r.emails || []).map((row) => {
    const entry = {
      n: int(row.n),
      masked_email: masked(row.masked_email),
      challenges: int(row.challenges),
      used: int(row.used),
      first_created_at: minute(row.first_created_at),
      last_created_at: minute(row.last_created_at),
      any_lead: bool(row.any_lead),
      any_contractor_profile: bool(row.any_contractor_profile),
      used_with_lead: bool(row.used_with_lead),
      used_with_contractor_profile: bool(row.used_with_contractor_profile),
    };
    for (const [key, fields] of Object.entries(EMAIL_PARTS)) {
      const part = parts[key]?.get(row.n);
      // Each statement has its own snapshot: a row is used only when it is the same address's.
      const same = part && part.masked_email === row.masked_email;
      for (const [field, kind] of Object.entries(fields)) {
        entry[field] = !parts[key] ? 'not_read' : !same ? 'not_matched' : (kind === 'int' ? int(part[field]) : bool(part[field]));
      }
    }
    const before = ['challenges_before', 'sessions_before', 'uploads_before', 'intro_requests_before'].map((f) => entry[f]);
    const exists = [entry.profile_exists, entry.identity_account_exists];
    const known = [...before, ...exists].every((v) => typeof v === 'number' || typeof v === 'boolean');
    const seen = before.some((v) => typeof v === 'number' && v > 0) || exists.some((v) => v === true);
    // true as soon as one read shows it; false only when every read ran and shows nothing.
    entry.known_before_window_or_user = seen ? true : (known ? false : null);
    entry.earlier_uploads_verify_could_show = typeof entry.uploads_before === 'number'
      ? Math.min(entry.uploads_before, VERIFY_UPLOADS_SHOWN_LIMIT) : null;
    return entry;
  });
}

/** Pure: builds the report from the rows the statements returned. */
export function buildReport(r, window) {
  const session = r.session?.[0] || {};
  const entries = r.emails === undefined ? null : emailEntries(r);
  const distinct = int(r.challenges?.[0]?.distinct_emails);
  return {
    inspect: INSPECT_ID,
    read_only: true,
    transaction_read_only: session.transaction_read_only === 'on',
    current_user: session.current_user,
    session_user: session.session_user,
    server_major_version: Math.floor(Number(session.server_version_num || 0) / 10000),
    question: 'in this window, which emails got a homeowner upload code, were any tied to a lead or a contractor or known before the window, and what was created?',
    window: { from: window.from, to: window.to, bounds: 'created_at >= from AND created_at < to (UTC)' },
    row_security: r.rowSecurity === undefined
      ? { read: false, reason: 'not_read' }
      : Object.fromEntries(r.rowSecurity.map((x) => [label(x.table_name), x.row_security_active === true])),
    challenges: one(r, 'challenges', (x) => ({
      challenges: int(x.challenges), used: int(x.used), unused: int(x.unused),
      with_lead: int(x.with_lead), with_contractor_profile: int(x.with_contractor_profile),
      distinct_emails: int(x.distinct_emails),
      first_created_at: minute(x.first_created_at), last_created_at: minute(x.last_created_at),
    })),
    emails: entries === null
      ? skipped(r, 'emails')
      : {
        read: true,
        limit: EMAIL_LIMIT,
        listed: entries.length,
        truncated: distinct == null ? null : distinct > entries.length,
        history: Object.fromEntries(Object.keys(EMAIL_PARTS).map((key) => [key, r[key] === undefined ? skipped(r, key) : { read: true }])),
        rows: entries,
      },
    sessions: one(r, 'sessions', (x) => ({
      sessions: int(x.sessions), revoked: int(x.revoked), distinct_emails: int(x.distinct_emails),
      with_lead: int(x.with_lead), with_contractor_profile: int(x.with_contractor_profile),
      from_challenged_emails: int(x.from_challenged_emails),
      first_created_at: minute(x.first_created_at), last_created_at: minute(x.last_created_at),
    })),
    uploads: r.uploads === undefined
      ? skipped(r, 'uploads')
      : {
        read: true,
        uploads: r.uploads.reduce((sum, x) => sum + (int(x.uploads) || 0), 0),
        rows: r.uploads.map((x) => ({
          status: label(x.status), file_path_present: x.file_path_present === true, uploads: int(x.uploads),
          first_created_at: minute(x.first_created_at), last_created_at: minute(x.last_created_at),
        })),
      },
    upload_links: one(r, 'uploadLinks', (x) => ({
      uploads: int(x.uploads), with_lead: int(x.with_lead), with_contractor_profile: int(x.with_contractor_profile),
      contractor_profiles: int(x.contractor_profiles), distinct_emails: int(x.distinct_emails),
      from_challenged_emails: int(x.from_challenged_emails),
    })),
    intro_requests: one(r, 'introRequests', (x) => ({
      intro_requests: int(x.intro_requests), distinct_emails: int(x.distinct_emails),
      contractor_profiles: int(x.contractor_profiles), from_challenged_emails: int(x.from_challenged_emails),
      first_created_at: minute(x.first_created_at), last_created_at: minute(x.last_created_at),
    })),
    not_inspected: NOT_INSPECTED,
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
export async function inspectHomeownerUploadOtp({ connect, from, to }) {
  const window = parseWindow(from, to);
  if (window.error) {
    return fail(CODES.INVALID_MANIFEST, 'homeowner upload OTP inspect needs --from and --to as YYYY-MM-DDTHH:MM:SSZ, to after from, at most 48 hours apart');
  }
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
      return fail(CODES.UNRELATED_MUTATION, 'homeowner upload OTP inspect refused: the transaction is not read-only');
    }
    r.columns = await rows(Q.columns, [[...INSPECT_TABLES]]);
    r.rowSecurity = await rows(Q.rowSecurity, [[...INSPECT_TABLES]]);
    const have = new Set(r.columns.map((c) => `${c.table_name}.${c.column_name}`));
    const missing = (key) => Object.entries(STATEMENT_REQUIRES[key]).flatMap(([t, cols]) => cols.filter((c) => !have.has(`${t}.${c}`)).map((c) => `${t}.${c}`));
    for (const key of Object.keys(STATEMENT_REQUIRES)) {
      const gone = missing(key);
      if (gone.length) { r.skipped[key] = `columns_missing:${gone.join(',')}`; continue; }
      r[key] = await rows(Q[key], [window.from, window.to]);
    }
    return ok(buildReport(r, window));
  } catch (error) {
    return fail(CODES.UNRELATED_MUTATION, 'homeowner upload OTP inspect failed', {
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
