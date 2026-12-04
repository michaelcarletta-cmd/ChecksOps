/**
 * Read-only production inspect of phone push delivery (inspect only; there is no apply).
 * Owner report 2026-12-04: the iPhone app asked for notification permission, the owner allowed
 * it, the sender schedule is live (create run 47330022109), and no push arrived. The question is
 * where the path stops: no registered phone, no queued notification, an audience that leaves
 * out the only phone (the actor), or Apple refusing the send.
 *
 * One transaction: BEGIN READ ONLY, search_path pg_catalog, statement and lock timeouts, then
 * the fixed SELECTs in Q, then ROLLBACK. There is no input at all: every statement is a
 * constant of this file.
 *
 * Output (counts, labels, ages and minute-rounded times only; no id, token, name, title, body,
 * amount or tenant):
 *   - triggers         the SQL 176/178 aws_push_* triggers: table and whether enabled
 *   - devices          device_push_tokens per platform: phones, users, registered and last seen
 *                      within 1 h / 24 h / 7 d, minutes since the newest registration and sighting
 *   - outbox_summary   push_outbox rows of the last 7 days by kind and status, with sent and
 *                      failed totals
 *   - errors           last_error of those rows reduced to an Apple reason label, with counts
 *   - recent           the 25 newest rows of the last 7 days: kind, audience class, source table
 *                      and event, status, attempts, sent / failed counts, error label, minutes
 *                      from creation to claim and finish, created_at rounded to the minute, and
 *                      the audience as aws_push_outbox_claim resolves it today: company members,
 *                      phones with and without the actor, and whether the actor holds a phone
 *
 * The audience SELECT is aws_push_outbox_claim's (SQL 176), unchanged but for counting. Tokens
 * never leave the database; last_error leaves it only as a label (see ERROR_LABEL_SQL).
 *
 * A failure (connecting included) reports the stage and the error's code / SQLSTATE only.
 */
import fs from 'node:fs';
import path from 'node:path';
import { CODES, fail, ok } from './errors.mjs';
import { safeErrorCode } from './mortgage-desk-access-inspect.mjs';

export { safeErrorCode };

export const INSPECT_ID = 'push-delivery-inspect';
export const CONFIG_REL = 'ops/deployment-guard/push-delivery-inspect.json';
export const RECENT_LIMIT = 25;
export const WINDOW_DAYS = 7;

/**
 * last_error as the Lambda's push sender writes it (apns_<reason>, sender_stopped:apns_<reason>;
 * aws_push_outbox_claim: not_finished), reduced in SQL to that shape or 'other'.
 */
export const ERROR_LABEL_SQL = `CASE WHEN o.last_error IS NULL THEN NULL
    WHEN o.last_error ~ '^(sender_stopped:)?apns_[A-Za-z0-9_]{1,40}$' THEN o.last_error
    WHEN o.last_error = 'not_finished' THEN 'not_finished'
    ELSE 'other' END`;

// aws_push_outbox_claim's audience (SQL 176): members of the row's company, plus its user.
const AUDIENCE = `SELECT tu.user_id FROM public.tenant_users tu WHERE o.tenant_id IS NOT NULL AND tu.tenant_id = o.tenant_id
             UNION
             SELECT o.user_id WHERE o.user_id IS NOT NULL`;

export const Q = Object.freeze({
  begin: 'BEGIN READ ONLY',
  searchPath: "SELECT pg_catalog.set_config('search_path', 'pg_catalog', true)",
  statementTimeout: "SELECT pg_catalog.set_config('statement_timeout', '20000', true)",
  lockTimeout: "SELECT pg_catalog.set_config('lock_timeout', '2000', true)",
  session: `SELECT current_user::text AS current_user, session_user::text AS session_user,
  pg_catalog.current_setting('transaction_read_only') AS transaction_read_only,
  pg_catalog.current_setting('server_version_num')::int AS server_version_num`,
  columns: `SELECT c.relname::text AS table_name, a.attname::text AS column_name
  FROM pg_catalog.pg_attribute a JOIN pg_catalog.pg_class c ON c.oid = a.attrelid JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p') AND c.relname = ANY($1::text[]) AND a.attnum > 0 AND NOT a.attisdropped
  ORDER BY 1, a.attnum`,
  triggers: `SELECT t.tgname::text AS trigger_name, c.relname::text AS table_name, t.tgenabled::text AS enabled
  FROM pg_catalog.pg_trigger t JOIN pg_catalog.pg_class c ON c.oid = t.tgrelid JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public' AND NOT t.tgisinternal AND t.tgname::text LIKE 'aws\\_push\\_%'
  ORDER BY 1, 2`,
  devices: `SELECT d.platform,
  pg_catalog.count(*)::int AS phones,
  pg_catalog.count(DISTINCT d.user_id)::int AS users,
  pg_catalog.count(*) FILTER (WHERE d.created_at >= pg_catalog.now() - interval '1 hour')::int AS registered_1h,
  pg_catalog.count(*) FILTER (WHERE d.created_at >= pg_catalog.now() - interval '1 day')::int AS registered_24h,
  pg_catalog.count(*) FILTER (WHERE d.created_at >= pg_catalog.now() - interval '7 days')::int AS registered_7d,
  pg_catalog.count(*) FILTER (WHERE d.last_seen_at >= pg_catalog.now() - interval '1 hour')::int AS seen_1h,
  pg_catalog.count(*) FILTER (WHERE d.last_seen_at >= pg_catalog.now() - interval '1 day')::int AS seen_24h,
  pg_catalog.count(*) FILTER (WHERE d.last_seen_at >= pg_catalog.now() - interval '7 days')::int AS seen_7d,
  pg_catalog.floor(EXTRACT(EPOCH FROM pg_catalog.now() - pg_catalog.max(d.created_at)) / 60)::int AS newest_registration_minutes,
  pg_catalog.floor(EXTRACT(EPOCH FROM pg_catalog.now() - pg_catalog.max(d.last_seen_at)) / 60)::int AS newest_seen_minutes
  FROM public.device_push_tokens d
  GROUP BY d.platform
  ORDER BY d.platform`,
  outboxSummary: `SELECT o.kind, o.status, pg_catalog.count(*)::int AS rows,
  pg_catalog.sum(o.sent_count)::int AS sent, pg_catalog.sum(o.failed_count)::int AS failed
  FROM public.push_outbox o
  WHERE o.created_at >= pg_catalog.now() - interval '${WINDOW_DAYS} days'
  GROUP BY o.kind, o.status
  ORDER BY o.kind, o.status`,
  errors: `SELECT ${ERROR_LABEL_SQL} AS error, pg_catalog.count(*)::int AS rows
  FROM public.push_outbox o
  WHERE o.created_at >= pg_catalog.now() - interval '${WINDOW_DAYS} days' AND o.last_error IS NOT NULL
  GROUP BY 1
  ORDER BY 2 DESC, 1`,
  recent: `SELECT o.kind, o.status, o.source_table, o.source_event,
  (o.tenant_id IS NOT NULL) AS to_company, (o.user_id IS NOT NULL) AS to_user, (o.exclude_user_id IS NOT NULL) AS has_actor,
  o.attempts, o.sent_count, o.failed_count, ${ERROR_LABEL_SQL} AS error,
  pg_catalog.date_trunc('minute', o.created_at) AS created_minute,
  pg_catalog.floor(EXTRACT(EPOCH FROM pg_catalog.now() - o.created_at) / 60)::int AS age_minutes,
  pg_catalog.floor(EXTRACT(EPOCH FROM o.claimed_at - o.created_at) / 60)::int AS claimed_after_minutes,
  pg_catalog.floor(EXTRACT(EPOCH FROM o.finished_at - o.created_at) / 60)::int AS finished_after_minutes,
  (SELECT pg_catalog.count(*)::int FROM (${AUDIENCE}) a) AS audience_users,
  (SELECT pg_catalog.count(*)::int FROM public.device_push_tokens d WHERE d.user_id IN (${AUDIENCE})) AS audience_phones_with_actor,
  (SELECT pg_catalog.count(*)::int FROM public.device_push_tokens d WHERE d.user_id IN (${AUDIENCE})
     AND d.user_id IS DISTINCT FROM o.exclude_user_id) AS audience_phones,
  (o.exclude_user_id IS NOT NULL AND EXISTS (SELECT 1 FROM public.device_push_tokens d WHERE d.user_id = o.exclude_user_id)) AS actor_has_phone,
  (o.exclude_user_id IS NOT NULL AND o.exclude_user_id IN (${AUDIENCE})) AS actor_in_audience
  FROM public.push_outbox o
  WHERE o.created_at >= pg_catalog.now() - interval '${WINDOW_DAYS} days'
  ORDER BY o.created_at DESC, o.id DESC
  LIMIT ${RECENT_LIMIT}`,
  rollback: 'ROLLBACK',
});

/** Every statement the inspect may send, for the tests' allowlist. */
export const INSPECT_STATEMENTS = Object.freeze(Object.values(Q));

const T = Object.freeze({
  device_push_tokens: ['user_id', 'platform', 'created_at', 'last_seen_at'],
  push_outbox: ['id', 'kind', 'status', 'source_table', 'source_event', 'tenant_id', 'user_id', 'exclude_user_id',
    'attempts', 'sent_count', 'failed_count', 'last_error', 'created_at', 'claimed_at', 'finished_at'],
  tenant_users: ['tenant_id', 'user_id'],
});
export const INSPECT_TABLES = Object.freeze(Object.keys(T));
/** The columns each data statement reads. */
export const STATEMENT_REQUIRES = Object.freeze({
  devices: { device_push_tokens: T.device_push_tokens },
  outboxSummary: { push_outbox: ['kind', 'status', 'sent_count', 'failed_count', 'created_at'] },
  errors: { push_outbox: ['last_error', 'created_at'] },
  recent: T,
});

/** The kinds, statuses and platforms SQL 171 / 176 allow; anything else prints as 'other'. */
export const KINDS = Object.freeze(['signature', 'money', 'wallet', 'message']);
export const STATUSES = Object.freeze(['pending', 'sending', 'sent', 'failed', 'no_devices', 'expired']);
export const PLATFORMS = Object.freeze(['ios', 'android']);
const TRIGGER_ENABLED = Object.freeze({ O: 'enabled', D: 'disabled', R: 'replica_only', A: 'always' });

const LABEL_RE = /^[a-z][a-z0-9_]{0,40}$/;
const ERROR_RE = /^(sender_stopped:)?apns_[A-Za-z0-9_]{1,40}$/;
const label = (v) => (v === '' || v == null ? '(none)' : LABEL_RE.test(String(v)) ? String(v) : 'other');
const oneOf = (v, allowed) => (allowed.includes(v) ? v : 'other');
const errorLabel = (v) => (v == null ? null : (ERROR_RE.test(String(v)) || v === 'not_finished' ? String(v) : 'other'));
const int = (v) => (v == null ? null : Number.isFinite(Number(v)) ? Math.trunc(Number(v)) : null);
const minute = (v) => {
  const d = v instanceof Date ? v : (v == null ? null : new Date(v));
  if (!d || Number.isNaN(d.getTime())) return null;
  return `${d.toISOString().slice(0, 16)}Z`;
};

/** One recent outbox row as reported. */
export function recentEntry(row) {
  const audiencePhones = int(row.audience_phones);
  const withActor = int(row.audience_phones_with_actor);
  return {
    kind: oneOf(row.kind, KINDS),
    status: oneOf(row.status, STATUSES),
    source_table: label(row.source_table),
    source_event: label(row.source_event),
    audience: row.to_company === true ? (row.to_user === true ? 'company_and_user' : 'company') : (row.to_user === true ? 'user' : 'none'),
    has_actor: row.has_actor === true,
    attempts: int(row.attempts),
    sent_count: int(row.sent_count),
    failed_count: int(row.failed_count),
    error: errorLabel(row.error),
    created_minute: minute(row.created_minute),
    age_minutes: int(row.age_minutes),
    claimed_after_minutes: int(row.claimed_after_minutes),
    finished_after_minutes: int(row.finished_after_minutes),
    audience_users: int(row.audience_users),
    audience_phones: audiencePhones,
    audience_phones_with_actor: withActor,
    actor_has_phone: row.actor_has_phone === true,
    actor_in_audience: row.actor_in_audience === true,
    // Every phone the company has belongs to the person who made the change.
    only_the_actor_has_a_phone: audiencePhones === 0 && withActor > 0,
  };
}

/**
 * Pure: where delivery stops, the first finding in the order the path meets them. Each finding
 * is a fact the rows show, not a guess about the phone.
 */
export function findings({ triggers, devices, summary, recent }) {
  const out = [];
  if (triggers && triggers.length === 0) out.push('no_push_triggers');
  else if (triggers && triggers.some((t) => t.enabled === 'disabled')) out.push('push_trigger_disabled');
  const ios = devices?.find((d) => d.platform === 'ios');
  if (devices && !ios) out.push('no_ios_phone_registered');
  if (summary && summary.length === 0) out.push('nothing_queued_in_window');
  if (recent && recent.length) {
    if (recent.some((r) => r.status === 'pending' || r.status === 'sending')) out.push('rows_waiting');
    if (recent.some((r) => r.status === 'no_devices' && r.only_the_actor_has_a_phone)) out.push('only_the_actor_has_a_phone');
    if (recent.some((r) => r.status === 'no_devices' && !r.only_the_actor_has_a_phone)) out.push('audience_has_no_phone');
    if (recent.some((r) => r.status === 'failed' || (r.error && r.status !== 'sent'))) out.push('apple_refused_or_failed');
    if (recent.some((r) => r.status === 'expired')) out.push('expired_unsent');
    if (recent.some((r) => r.status === 'sent')) out.push('some_sent');
  }
  return out;
}

const section = (r, key, value) => (r[key] === undefined ? { read: false, reason: r.skipped?.[key] || 'not_read' } : { read: true, ...value() });

/** Pure: builds the report from the rows. */
export function buildReport(r) {
  const session = r.session?.[0] || {};
  const triggers = r.triggers?.map((t) => ({
    trigger: label(t.trigger_name),
    table: label(t.table_name),
    enabled: TRIGGER_ENABLED[t.enabled] || 'other',
  }));
  const devices = r.devices?.map((d) => ({
    platform: oneOf(d.platform, PLATFORMS),
    phones: int(d.phones),
    users: int(d.users),
    registered_1h: int(d.registered_1h),
    registered_24h: int(d.registered_24h),
    registered_7d: int(d.registered_7d),
    seen_1h: int(d.seen_1h),
    seen_24h: int(d.seen_24h),
    seen_7d: int(d.seen_7d),
    newest_registration_minutes: int(d.newest_registration_minutes),
    newest_seen_minutes: int(d.newest_seen_minutes),
  }));
  const summary = r.outboxSummary?.map((s) => ({
    kind: oneOf(s.kind, KINDS), status: oneOf(s.status, STATUSES), rows: int(s.rows), sent: int(s.sent) ?? 0, failed: int(s.failed) ?? 0,
  }));
  const errors = r.errors?.map((e) => ({ error: errorLabel(e.error), rows: int(e.rows) }));
  const recent = r.recent?.map(recentEntry);
  return {
    inspect: INSPECT_ID,
    read_only: true,
    transaction_read_only: session.transaction_read_only === 'on',
    current_user: session.current_user,
    session_user: session.session_user,
    server_major_version: Math.floor(Number(session.server_version_num || 0) / 10000),
    question: 'where does phone push delivery stop: no registered phone, nothing queued, an audience without another phone, or Apple refusing the send?',
    window_days: WINDOW_DAYS,
    triggers: section(r, 'triggers', () => ({ count: triggers.length, rows: triggers })),
    devices: section(r, 'devices', () => ({ rows: devices })),
    outbox_summary: section(r, 'outboxSummary', () => ({ rows: summary })),
    errors: section(r, 'errors', () => ({ rows: errors })),
    recent: section(r, 'recent', () => ({ limit: RECENT_LIMIT, rows: recent })),
    findings: findings({ triggers, devices, summary, recent }),
    not_inspected: {
      apns_response: 'The sender logs nothing per send; Apple\'s answer is visible only as last_error on a row that was not sent.',
      phone_settings: 'Whether the phone shows notifications (Focus, notification settings, app in foreground) is not visible to the database.',
      removed_tokens: 'A token Apple reported dead is deleted (aws_push_remove_tokens); a deleted token leaves no row.',
    },
  };
}

export function loadInspectConfig(root) {
  return JSON.parse(fs.readFileSync(path.join(root, CONFIG_REL), 'utf8'));
}

/**
 * Runs the inspect on a connected client: BEGIN READ ONLY ... ROLLBACK of the fixed statements
 * in Q only. A data statement runs only when every column it reads exists. Returns the
 * structured result; never throws.
 */
export async function inspectPushDelivery({ connect }) {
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
    const r = { skipped: {} };
    r.session = await rows(Q.session);
    if (r.session?.[0]?.transaction_read_only !== 'on') {
      return fail(CODES.UNRELATED_MUTATION, 'push delivery inspect refused: the transaction is not read-only');
    }
    r.columns = await rows(Q.columns, [[...INSPECT_TABLES]]);
    const have = new Set(r.columns.map((c) => `${c.table_name}.${c.column_name}`));
    const missing = (key) => Object.entries(STATEMENT_REQUIRES[key]).flatMap(([t, cols]) => cols.filter((c) => !have.has(`${t}.${c}`)).map((c) => `${t}.${c}`));
    const read = async (key) => {
      const gone = missing(key);
      if (gone.length) { r.skipped[key] = `columns_missing:${gone.join(',')}`; return; }
      r[key] = await rows(Q[key]);
    };
    r.triggers = await rows(Q.triggers);
    await read('devices');
    await read('outboxSummary');
    await read('errors');
    await read('recent');
    return ok(buildReport(r));
  } catch (error) {
    return fail(CODES.UNRELATED_MUTATION, 'push delivery inspect failed', {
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
