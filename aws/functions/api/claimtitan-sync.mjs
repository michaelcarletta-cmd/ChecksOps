/**
 * ClaimTitan sync job (claimtitan-sync): sends the check-update notes SQL 204 queues in
 * public.claimtitan_note_outbox to the linked ClaimTitan claims. Design: docs/CLAIMTITAN_PHASE_B_NOTES_DESIGN.md
 * §5 (what a note says) and §7 (sending), step 3 of §10. After the notes, the same run refreshes each active
 * connection's claim links (docs/CLAIMTITAN_CLAIM_REFRESH_DESIGN.md §3-4, slice 1; runClaimTitanRefresh below), so
 * there is one ClaimTitan schedule, not two.
 *
 * Runs as the scheduled job 'claimtitan-sync' (EventBridge Scheduler invoking the API Lambda directly,
 * isClaimTitanSyncInvocation below, routed by index.mjs), every 5 minutes (decision B4):
 *   1. aws_claimtitan_notes_claim(limit): due notes, at most 20 per connection, with the check fields a note needs
 *      (notes whose connection is no longer active with notes on, or whose link is stale, are closed there);
 *   2. per connection, its token from Secrets Manager (checksops/<env>/claimtitan-tenant/<tenant_id>), read once,
 *      then one POST /claims/{id}/notes per note, one at a time (ClaimTitan allows 60 requests a minute per user);
 *   3. aws_claimtitan_note_finish(id, sent, status, error, ct_note_id, retry_after) per note.
 * Both functions are SECURITY DEFINER with EXECUTE for checksops only, so the job needs no actor. Each call commits
 * on its own: a note claimed and not finished (a crash) is claimed again after 5 minutes.
 *
 * ClaimTitan's answers (design §7):
 *   2xx      sent (ClaimTitan's note id kept when it gives one)
 *   401      the connection is marked needs_reconnect (SQL 202's aws_claimtitan_connection_refresh_result); the note
 *            is closed switched_off, and the connection's other notes in this run are not sent (the next claim
 *            closes them, as the connection is no longer active)
 *   403      failed at once: the connected ClaimTitan user cannot add notes (shown on the card)
 *   404      the link is marked stale (SQL 202's aws_claimtitan_claim_link_mark_stale); closed stale_link
 *   429      this connection stops for the run; its notes wait for Retry-After (not counted as an attempt)
 *   other    retried at 1, 5 and 30 minutes, then failed (SQL 204)
 *
 * Notes are off unless AWS_CLAIMTITAN_SYNC_ENABLED is exactly 'true', the refresh unless AWS_CLAIMTITAN_REFRESH_ENABLED
 * is (decision R1: either can be turned off alone), and both only where CHECKSOPS_ENV names a ClaimTitan environment
 * (claimTitanConfig). With notes off the job claims nothing and the queue is untouched. The refresh's field updates
 * (slice 2, SQL 207) have a switch of their own, AWS_CLAIMTITAN_FIELD_UPDATES_ENABLED, read only when the refresh is on:
 * with it off the refresh links claims as in slice 1 and changes no claim field.
 * The token is read only here and in claimtitan.mjs, and is never returned, logged or stored elsewhere. Results carry
 * counts and outcome codes only: never a token, the note text or ClaimTitan's response body.
 */
import pg from 'pg';
import { parseBody, ignoredSpoof } from './data.mjs';
import { loadDatabaseCredentials } from './secrets.mjs';
import { buildWriteClientConfig, sanitizePublicError } from './db-health.mjs';
import {
  CLAIMTITAN_LINK_RECORD_SQL,
  CLAIMTITAN_PAGE_BUDGET,
  CLAIMTITAN_PER_PAGE,
  CLAIMTITAN_REFRESH_RESULT_SQL,
  classifyClaimTitanClaims,
  claimTitanConfig,
  ctRequest,
  hasToken,
  mapClaimTitanSqlError,
  normalizeClaimNumber,
  pickCtClaim,
  positiveId,
  readTenantSecret,
} from './claimtitan.mjs';

const { Client } = pg;

export const CLAIMTITAN_SYNC_JOB = 'claimtitan-sync';
/** Notes claimed per call (SQL 204 allows 1-100, at most 20 per connection) and per run. */
export const CLAIMTITAN_SYNC_BATCH = 10;
export const CLAIMTITAN_SYNC_MAX_NOTES = 40;
/**
 * The API Lambda runs for at most 29 seconds and one ClaimTitan request for at most 8 (CLAIMTITAN_HTTP_TIMEOUT_MS):
 * no claim and no request starts after this many milliseconds. A claimed note left unsent is finished as
 * not_attempted and tried again a minute later.
 */
export const CLAIMTITAN_SYNC_DEADLINE_MS = 18_000;
export const CLAIMTITAN_NOTE_FLAGS = '2';
export const CLAIMTITAN_NOTE_MAX_LENGTH = 1000;

export const CLAIMTITAN_NOTES_CLAIM_SQL = 'SELECT note_id, tenant_id, connection_id, team_id, ct_claim_id, check_id, milestone, attempt, queued_at, carrier_name, check_number, amount::text AS amount, issue_date::text AS issue_date FROM public.aws_claimtitan_notes_claim($1)';
export const CLAIMTITAN_NOTE_FINISH_SQL = 'SELECT public.aws_claimtitan_note_finish($1::uuid, $2::boolean, $3::integer, $4::text, $5::bigint, $6::integer) AS status';
export const CLAIMTITAN_MARK_STALE_SQL = 'SELECT public.aws_claimtitan_claim_link_mark_stale($1::uuid, $2::bigint) AS marked';

/**
 * EventBridge Scheduler invoking the Lambda directly for this job (IAM-authorized lambda:InvokeFunction, no shared
 * secret), the shape partner-webhook-sender.mjs accepts for its own job. An HTTP API request can never look like
 * this: API Gateway builds the event itself and a caller cannot add top-level fields.
 */
export const isClaimTitanSyncInvocation = (event) => {
  if (!event || typeof event !== 'object' || Array.isArray(event)) return false;
  if (event.checksops_scheduler !== 'eventbridge-scheduler' || event.job !== CLAIMTITAN_SYNC_JOB) return false;
  if (event.version !== undefined || event.routeKey !== undefined || event.headers !== undefined) return false;
  if (event.httpMethod !== undefined || event.body !== undefined || event.isBase64Encoded !== undefined) return false;
  if (event.rawPath !== `/scheduled/${CLAIMTITAN_SYNC_JOB}`) return false;
  const ctx = event.requestContext;
  if (ctx && (ctx.apiId !== undefined || ctx.requestId !== undefined || ctx.domainName !== undefined
    || ctx.accountId !== undefined || ctx.stage !== undefined)) return false;
  return true;
};

export const claimTitanSyncEnabled = (env = process.env) => String(env.AWS_CLAIMTITAN_SYNC_ENABLED || '') === 'true';
export const claimTitanRefreshEnabled = (env = process.env) => String(env.AWS_CLAIMTITAN_REFRESH_ENABLED || '') === 'true';
export const claimTitanFieldUpdatesEnabled = (env = process.env) => String(env.AWS_CLAIMTITAN_FIELD_UPDATES_ENABLED || '') === 'true';

/**
 * A connection's ClaimTitan sign-in from Secrets Manager: { token, teamId }, or { error } when the secret cannot be
 * read (secret_unreadable) or holds no finished sign-in for the connection's team (claimtitan_token_missing, the same
 * rule as claimtitan.mjs's activeConnection).
 */
const connectionAuth = async (config, tenantId, teamIdValue, deps) => {
  let secret;
  try {
    secret = await readTenantSecret(config, tenantId, deps);
  } catch {
    return { error: 'secret_unreadable' };
  }
  const teamId = positiveId(teamIdValue);
  if (!teamId || !hasToken(secret) || secret.pending === true || positiveId(secret.team_id) !== teamId) {
    return { error: 'claimtitan_token_missing' };
  }
  return { token: secret.token, teamId };
};

// ---------------------------------------------------------------- the note (design §5, decision B2)

/** Milestone: the title's words and the description's sentence. */
export const CLAIMTITAN_NOTE_MILESTONES = Object.freeze({
  received: Object.freeze({ title: 'received', line: 'Received' }),
  signatures_requested: Object.freeze({ title: 'out for signatures', line: 'Sent out for signatures' }),
  approved_for_deposit: Object.freeze({ title: 'approved for deposit', line: 'Approved for deposit' }),
  branch_deposit_required: Object.freeze({ title: 'needs a branch deposit', line: 'Marked as needing a branch deposit' }),
  loss_draft: Object.freeze({ title: 'needs the mortgage company (loss draft)', line: 'Marked as needing the mortgage company (loss draft)' }),
  reissue_requested: Object.freeze({ title: 'reissue requested', line: 'Reissue requested' }),
  voided: Object.freeze({ title: 'voided', line: 'Voided' }),
  deposited: Object.freeze({ title: 'deposited', line: 'Deposited' }),
  funds_released: Object.freeze({ title: 'funds released', line: 'Funds released' }),
});

/** Plain text on one line: no control characters, spaces collapsed, at most `max` characters. */
const plain = (value, max = 120) => {
  if (value === null || value === undefined) return '';
  // eslint-disable-next-line no-control-regex
  return String(value).replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
};

const money = (amount) => {
  const n = Number(amount);
  if (amount === null || amount === undefined || amount === '' || !Number.isFinite(n) || n <= 0) return null;
  return `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
};

/** A date as YYYY-MM-DD: a check date as stored (the claim SQL reads it as text), a moment in ChecksOps' business
 * time zone (America/New_York). */
const dateOnly = (value) => (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : null);
const businessDate = (value) => {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).format(date);
};

/**
 * The note for one claimed row, built at send time from the check row (so a check read after it was received
 * shows its number). In: carrier, check number, amount, check date, the milestone and its date. Never payee names,
 * loan numbers, bank details, images, links or anything about who signed.
 */
export const buildClaimTitanNote = (row) => {
  const milestone = CLAIMTITAN_NOTE_MILESTONES[row?.milestone];
  if (!milestone) return null;
  const number = plain(row.check_number, 40);
  const amount = money(row.amount);
  const carrier = plain(row.carrier_name, 120);
  let subject = 'a check';
  if (number) subject = `check ${number}`;
  else if (amount) subject = `a check for ${amount}`;
  const title = `ChecksOps: ${subject} ${milestone.title}`.slice(0, 200);

  let first = number ? `Check ${number}` : 'A check';
  if (carrier) first = `${carrier} ${number ? `check ${number}` : 'check'}`;
  if (amount) first += ` for ${amount}`;
  const dated = dateOnly(row.issue_date);
  if (dated) first += `, dated ${dated}`;
  const when = businessDate(row.queued_at);
  const second = `${milestone.line}${when ? ` ${when}` : ''} in ChecksOps.`;
  const description = [
    `${first}.`,
    second,
    '(Automatic note from ChecksOps. Questions: ask your office\'s ChecksOps users.)',
  ].join('\n').slice(0, CLAIMTITAN_NOTE_MAX_LENGTH);
  return { title, description, flags: CLAIMTITAN_NOTE_FLAGS };
};

// ---------------------------------------------------------------- sending

const retryAfterSeconds = (value) => {
  const seconds = positiveId(value);
  return seconds ? Math.min(Math.max(seconds, 60), 3600) : 60;
};

/** One POST /claims/{id}/notes. Returns what finish records; never ClaimTitan's body or the token. */
export const sendClaimTitanNote = async (config, deps, { token, teamId }, row) => {
  const note = buildClaimTitanNote(row);
  if (!note) return { sent: false, statusCode: null, error: 'milestone_unknown' };
  const ctClaimId = positiveId(row.ct_claim_id);
  if (!ctClaimId) return { sent: false, statusCode: null, error: 'ct_claim_invalid' };
  let res;
  try {
    res = await ctRequest(config, deps, `/claims/${ctClaimId}/notes`, { method: 'POST', token, teamId, body: note });
  } catch {
    return { sent: false, statusCode: null, error: 'claimtitan_unreachable' };
  }
  const status = Number(res.status) || null;
  if (res.ok) return { sent: true, statusCode: status, error: null, ctNoteId: positiveId(res.body?.data?.id ?? res.body?.id) };
  if (status === 401) return { sent: false, statusCode: 401, error: 'claimtitan_unauthorized' };
  if (status === 403) return { sent: false, statusCode: 403, error: 'claimtitan_no_note_permission' };
  if (status === 404) return { sent: false, statusCode: 404, error: 'ct_claim_not_found' };
  if (status === 429) return { sent: false, statusCode: 429, error: 'claimtitan_rate_limited', retryAfter: retryAfterSeconds(res.retryAfter) };
  return { sent: false, statusCode: status, error: `http_${status ?? 'unknown'}` };
};

const clamp = (value, fallback, max) => {
  const n = Number.parseInt(value, 10);
  return Number.isFinite(n) ? Math.min(Math.max(n, 1), max) : fallback;
};

/**
 * One run of the sender on a connected client. deps: fetch, secretsManager (tests), now, env. usage, when given, is a
 * Map that counts the ClaimTitan requests made per connection id (the refresh's budget is what is left of 20).
 */
export async function runClaimTitanSync({
  client, config, deps = {}, limit = CLAIMTITAN_SYNC_MAX_NOTES, batch = CLAIMTITAN_SYNC_BATCH,
  deadlineMs = CLAIMTITAN_SYNC_DEADLINE_MS, usage = null,
} = {}) {
  const now = typeof deps.now === 'function' ? deps.now : Date.now;
  const started = now();
  const pastDeadline = () => now() - started > deadlineMs;
  const max = clamp(limit, CLAIMTITAN_SYNC_MAX_NOTES, 100);
  const size = clamp(batch, CLAIMTITAN_SYNC_BATCH, 20);
  const summary = {
    ok: true, statusCode: 200, job: CLAIMTITAN_SYNC_JOB,
    claimed: 0, sent: 0, retry: 0, closed: 0, outcomes: {}, stopped: null, queueTouched: false,
  };
  const count = (code) => {
    const key = String(code || 'unknown').slice(0, 60);
    summary.outcomes[key] = (summary.outcomes[key] || 0) + 1;
  };
  const finish = async (row, outcome) => {
    const status = (await client.query(CLAIMTITAN_NOTE_FINISH_SQL, [
      row.note_id, outcome.sent === true, outcome.statusCode ?? null, outcome.error ?? null,
      outcome.ctNoteId ?? null, outcome.retryAfter ?? null,
    ])).rows[0]?.status ?? null;
    if (outcome.sent) summary.sent += 1;
    else if (status === 'pending') summary.retry += 1;
    else summary.closed += 1;
    count(outcome.sent ? 'sent' : outcome.error);
  };
  // Connections this run stopped (401, 429, no token): their later notes are finished without a request.
  const stoppedConnections = new Map();
  const tokens = new Map();

  while (summary.claimed < max) {
    if (pastDeadline()) { summary.stopped = 'deadline'; break; }
    const rows = (await client.query(CLAIMTITAN_NOTES_CLAIM_SQL, [Math.min(size, max - summary.claimed)])).rows;
    if (!rows.length) break;
    summary.claimed += rows.length;
    summary.queueTouched = true;
    for (const row of rows) {
      const connectionId = String(row.connection_id);
      const stopped = stoppedConnections.get(connectionId);
      if (stopped) { await finish(row, stopped); continue; }
      if (pastDeadline()) { summary.stopped = 'deadline'; await finish(row, { sent: false, statusCode: null, error: 'not_attempted' }); continue; }

      if (!tokens.has(connectionId)) {
        const auth = await connectionAuth(config, row.tenant_id, row.team_id, deps);
        if (auth.error === 'claimtitan_token_missing') {
          // No saved sign-in for this team: the connection needs a reconnect (the same rule as claimtitan.mjs).
          await client.query(CLAIMTITAN_REFRESH_RESULT_SQL, [connectionId, 'unauthorized', null, 'claimtitan_token_missing']);
        }
        tokens.set(connectionId, auth);
      }
      const auth = tokens.get(connectionId);
      if (auth.error) {
        const outcome = { sent: false, statusCode: null, error: auth.error };
        stoppedConnections.set(connectionId, outcome);
        await finish(row, outcome);
        continue;
      }

      let outcome;
      if (usage) usage.set(connectionId, (usage.get(connectionId) || 0) + 1);
      try {
        outcome = await sendClaimTitanNote(config, deps, auth, row);
      } catch {
        outcome = { sent: false, statusCode: null, error: 'sender_error' };
      }
      if (outcome.statusCode === 401) {
        await client.query(CLAIMTITAN_REFRESH_RESULT_SQL, [connectionId, 'unauthorized', null, 'claimtitan_unauthorized']);
        stoppedConnections.set(connectionId, { sent: false, statusCode: null, error: 'connection_needs_reconnect' });
      } else if (outcome.statusCode === 404) {
        await client.query(CLAIMTITAN_MARK_STALE_SQL, [connectionId, row.ct_claim_id]);
      } else if (outcome.statusCode === 429) {
        stoppedConnections.set(connectionId, { sent: false, statusCode: 429, error: 'claimtitan_rate_limited', retryAfter: outcome.retryAfter });
      }
      await finish(row, outcome);
    }
    if (rows.length < size) break;
  }
  return summary;
}

// ---------------------------------------------------------------- claim refresh (refresh design §3-4, slice 1)

/** Connections refreshed per run (SQL 205 allows 1-50), least recently refreshed first. */
export const CLAIMTITAN_REFRESH_CONNECTIONS = 10;
/** ClaimTitan requests per connection per run, shared with that connection's notes (refresh design §3). */
export const CLAIMTITAN_REFRESH_REQUEST_BUDGET = 20;
export const CLAIMTITAN_REFRESH_CONNECTIONS_SQL = 'SELECT connection_id, tenant_id, team_id, refresh_cursor, last_refresh_at, catch_up FROM public.aws_claimtitan_refresh_connections($1)';
export const CLAIMTITAN_REFRESH_CANDIDATES_SQL = 'SELECT public.aws_claimtitan_refresh_candidates($1::uuid, $2::text[]) AS result';

// ---------------------------------------------------------------- field updates (refresh design §5, slice 2, SQL 207)

/** Linked claims whose fields one connection's refresh applies per run (one database call each, no ClaimTitan request). */
export const CLAIMTITAN_FIELD_UPDATES_PER_CONNECTION = 100;
export const CLAIMTITAN_REFRESH_APPLY_SQL = 'SELECT public.aws_claimtitan_claim_refresh_apply($1::uuid, $2::bigint, $3::timestamptz, $4::jsonb) AS result';
/** SQL 207's answers, counted in the summary's field_updates. */
export const CLAIMTITAN_FIELD_UPDATE_STATUSES = Object.freeze(['updated', 'unchanged', 'not_newer', 'stale', 'not_found', 'not_owned']);

/** One line of text, trimmed, or null when empty or longer than max: a value SQL 207 would refuse is left out, never cut. */
const fieldText = (value, max) => {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  // eslint-disable-next-line no-control-regex
  const text = String(value).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]+/g, ' ').trim();
  return text && text.length <= max ? text : null;
};
const oneLine = (value, max) => {
  const text = fieldText(value, max * 4);
  if (!text) return null;
  const line = text.replace(/\s+/g, ' ');
  return line.length <= max ? line : null;
};

/** ClaimTitan's loss date as YYYY-MM-DD when it is a real calendar date, from a date or a date-time. */
const lossDate = (value) => {
  if (typeof value !== 'string') return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:$|[T ])/.exec(value.trim());
  if (!m) return null;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const date = new Date(Date.UTC(y, mo - 1, d));
  if (date.getUTCFullYear() !== y || date.getUTCMonth() !== mo - 1 || date.getUTCDate() !== d) return null;
  return `${m[1]}-${m[2]}-${m[3]}`;
};

/**
 * The fields SQL 207 may set on a linked claim, mapped from one ClaimTitan claim as GET /claims returns it (design §5,
 * decisions R4 and R5). Only values ClaimTitan gives in a usable shape are included: a missing, empty or unusable value
 * is left out, so it leaves the ChecksOps value as it is (refresh never clears one). Never: the claim number, the
 * estimated loss (R5), email, phone (R4), the mortgage company or the status itself.
 *   policyholder.first_name + last_name      -> policyholder_name
 *   address.street, city, state zip          -> policyholder_address ("street, city, ST zip", the parts given)
 *   address.state (two letters)              -> state_code
 *   insurance_company (text, or its name)    -> insurance_company
 *   loss_date, loss_type, loss_description   -> the same names
 *   status closed or canceled                -> is_closed true (never false: refresh never reopens a claim)
 */
export const claimTitanRefreshFields = (claim) => {
  const fields = {};
  const holder = claim?.policyholder && typeof claim.policyholder === 'object' ? claim.policyholder : {};
  const name = oneLine([oneLine(holder.first_name, 100), oneLine(holder.last_name, 100)].filter(Boolean).join(' '), 200);
  if (name) fields.policyholder_name = name;

  const address = claim?.address && typeof claim.address === 'object' ? claim.address : {};
  const state = oneLine(address.state, 2)?.toUpperCase() ?? null;
  const stateCode = state && /^[A-Z]{2}$/.test(state) ? state : null;
  const tail = [stateCode || oneLine(address.state, 50), oneLine(address.zip, 20)].filter(Boolean).join(' ');
  const line = [oneLine(address.street, 200), oneLine(address.city, 100), tail].filter(Boolean).join(', ');
  const fullAddress = oneLine(line, 500);
  if (fullAddress && (oneLine(address.street, 200) || oneLine(address.city, 100))) fields.policyholder_address = fullAddress;
  if (stateCode) fields.state_code = stateCode;

  const insurer = claim?.insurance_company && typeof claim.insurance_company === 'object'
    ? claim.insurance_company.name : claim?.insurance_company;
  const insurerName = oneLine(insurer, 200);
  if (insurerName) fields.insurance_company = insurerName;

  const date = lossDate(claim?.loss_date);
  if (date) fields.loss_date = date;
  const lossType = claim?.loss_type && typeof claim.loss_type === 'object' ? claim.loss_type.name : claim?.loss_type;
  const type = oneLine(lossType, 100);
  if (type) fields.loss_type = type;
  const description = fieldText(claim?.loss_description, 4000);
  if (description) fields.loss_description = description;

  const status = typeof claim?.status === 'string' ? claim.status.trim().toLowerCase() : '';
  if (status === 'closed' || status === 'canceled' || status === 'cancelled') fields.is_closed = true;
  return fields;
};

/** A link the job may skip: the claim moved, was taken or is not the company's since ClaimTitan was read. */
const SKIPPABLE_LINK_ERRORS = new Set(['link_conflict', 'claim_already_linked', 'claim_not_found']);

const isoOf = (value) => {
  if (value === null || value === undefined || value === '') return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
};

/** Why a ClaimTitan answer stops this connection's refresh: the outcome refresh_result records, if any. */
const ctStop = (res) => {
  if (res.status === 401) return { stop: 'unauthorized', outcome: 'unauthorized', error: 'claimtitan_unauthorized' };
  if (res.status === 429) return { stop: 'rate_limited', outcome: null, error: null };
  if (res.status === 403) return { stop: 'no_permission', outcome: 'error', error: 'claimtitan_no_permission' };
  return { stop: 'http_error', outcome: 'error', error: `http_${Number(res.status) || 'unknown'}`.slice(0, 80) };
};

/**
 * Refreshes one connection: the change scan, then the open-claims catch-up when SQL 205 asks for it, each claim seen
 * matched by classifyClaimTitanClaims and auto-linked only on 'match' through SQL 202's link_record, exactly as the
 * Import button does. Existing links (manual ones included) are never replaced. With fieldUpdates on, each linked claim
 * the change scan reads (not a stale link, not one linked in this run) gets ClaimTitan's mapped fields through SQL 207's
 * aws_claimtitan_claim_refresh_apply, which writes only when ClaimTitan's updated_at is later than the link's, at most
 * CLAIMTITAN_FIELD_UPDATES_PER_CONNECTION per run. The catch-up's reads only link (they are not changes).
 * Returns { stop, outcome, error, cursor, requests, backlog, linked, needs_review, in_claimtitan_only, skipped,
 * field_updates }.
 * The cursor is recorded only with outcome 'ok', that is when this run read everything it set out to.
 */
const refreshConnection = async ({ client, config, deps, connection, auth, budget, pastDeadline, fieldUpdates = false }) => {
  const connectionId = String(connection.connection_id);
  const cursorIso = isoOf(connection.refresh_cursor);
  const cursorMs = cursorIso ? Date.parse(cursorIso) : null;
  const result = {
    stop: null, outcome: null, error: null, cursor: null, requests: 0, backlog: false,
    linked: 0, needs_review: 0, in_claimtitan_only: 0, skipped: 0, field_updates: {}, scanned: 0, field_keys: {},
  };
  const seen = new Set();
  let applied = 0;

  /** SQL 207 for one linked claim; a value it refuses (22023) is counted and the claim left as it is. */
  const applyFields = async (item, raw) => {
    const code = (key) => { result.field_updates[key] = (result.field_updates[key] || 0) + 1; };
    if (!item.updated_at) { code('no_updated_at'); return; }
    if (applied >= CLAIMTITAN_FIELD_UPDATES_PER_CONNECTION) { code('limit'); return; }
    if (pastDeadline()) { code('deadline'); return; }
    applied += 1;
    const fields = claimTitanRefreshFields(raw);
    // Which mapped fields ClaimTitan's list row carried: the names only, never a value.
    for (const key of Object.keys(fields)) result.field_keys[key] = (result.field_keys[key] || 0) + 1;
    let answer;
    try {
      answer = (await client.query(CLAIMTITAN_REFRESH_APPLY_SQL,
        [connectionId, item.ct_claim_id, item.updated_at, JSON.stringify(fields)])).rows[0]?.result ?? null;
    } catch (error) {
      if (error?.code === '22023') { code('refused'); return; }
      throw error;
    }
    const status = CLAIMTITAN_FIELD_UPDATE_STATUSES.includes(answer?.status) ? answer.status : 'unknown';
    code(status);
  };

  const readPage = async (params) => {
    if (result.requests >= budget) { result.stop = 'budget'; return null; }
    if (pastDeadline()) { result.stop = 'deadline'; return null; }
    result.requests += 1;
    let res;
    try {
      res = await ctRequest(config, deps, `/claims?${new URLSearchParams(params).toString()}`, { token: auth.token, teamId: auth.teamId });
    } catch {
      Object.assign(result, { stop: 'unreachable', outcome: 'error', error: 'claimtitan_unreachable' });
      return null;
    }
    if (!res.ok) { Object.assign(result, ctStop(res)); return null; }
    const rows = Array.isArray(res.body?.data) ? res.body.data : [];
    return { rows, lastPage: positiveId(res.body?.meta?.last_page) };
  };

  /**
   * Matches claims not seen before in this run. False when the connection stopped being active. raws, when given, maps
   * a ClaimTitan claim id to the claim as ClaimTitan sent it: its linked claims get their field updates.
   */
  const match = async (claims, raws = null) => {
    const fresh = claims.filter((c) => !seen.has(c.ct_claim_id));
    for (const c of fresh) seen.add(c.ct_claim_id);
    if (!fresh.length) return true;
    const numbers = [...new Set(fresh.map((c) => normalizeClaimNumber(c.claim_number)).filter((n) => n && n.length <= 100))];
    const read = (await client.query(CLAIMTITAN_REFRESH_CANDIDATES_SQL, [connectionId, numbers])).rows[0]?.result ?? null;
    if (!read) { result.stop = 'not_active'; return false; }
    const items = classifyClaimTitanClaims(fresh, Array.isArray(read.links) ? read.links : [],
      Array.isArray(read.candidates) ? read.candidates : []);
    for (const item of items) {
      if (item.category === 'needs_review') result.needs_review += 1;
      else if (item.category === 'new') result.in_claimtitan_only += 1;
      if (item.category === 'linked' && raws && item.stale !== true) {
        await applyFields(item, raws.get(item.ct_claim_id));
        continue;
      }
      if (item.category !== 'match') continue;
      try {
        await client.query(CLAIMTITAN_LINK_RECORD_SQL,
          [connectionId, item.ct_claim_id, item.claim_id, 'matched_claim_number', item.updated_at, null]);
        result.linked += 1;
      } catch (error) {
        const mapped = mapClaimTitanSqlError(error);
        if (mapped && SKIPPABLE_LINK_ERRORS.has(mapped.error)) { result.skipped += 1; continue; }
        if (mapped?.error === 'not_connected') { result.stop = 'not_active'; return false; }
        throw error;
      }
    }
    return true;
  };

  // 1. Change scan: newest first, until a claim at or before the cursor. Without a cursor (never refreshed) one page
  //    sets the starting point; the catch-up below (always asked for then) covers the open claims.
  const pageLimit = cursorMs === null ? 1 : CLAIMTITAN_PAGE_BUDGET;
  let newest = null;
  let scanComplete = false;
  for (let page = 1; page <= pageLimit; page += 1) {
    const read = await readPage({ sort: '-updated_at', per_page: String(CLAIMTITAN_PER_PAGE), page: String(page) });
    if (!read) return result;
    const claims = [];
    const raws = fieldUpdates ? new Map() : null;
    let reachedCursor = false;
    for (const row of read.rows) {
      const claim = pickCtClaim(row);
      if (!claim) continue;
      raws?.set(claim.ct_claim_id, row);
      const updatedMs = claim.updated_at ? Date.parse(claim.updated_at) : null;
      if (cursorMs !== null && updatedMs !== null && updatedMs <= cursorMs) { reachedCursor = true; break; }
      if (updatedMs !== null && (newest === null || updatedMs > newest)) newest = updatedMs;
      claims.push(claim);
    }
    result.scanned += claims.length;
    if (!(await match(claims, raws))) return result;
    if (reachedCursor || read.rows.length === 0 || page >= (read.lastPage || page) || cursorMs === null) {
      scanComplete = true;
      break;
    }
  }
  // The loop ends without finishing only when more than CLAIMTITAN_PAGE_BUDGET pages changed since the cursor (the
  // refresh was off for a long time). Every later run would read the same newest pages and never reach the cursor, so
  // the cursor moves to the newest claim read and this run reads the open claims (step 2), the Import button's own
  // coverage; the claims it skips are closed ones. Counted as 'backlog' in the summary.
  if (!scanComplete) result.backlog = true;
  if (newest !== null) result.cursor = new Date(newest).toISOString();

  // 2. Catch-up (decision R3): the open claims, as the Import button reads them, when SQL 205 says a numbered claim
  //    appeared since the last refresh, the connection was never refreshed, or the change scan had a backlog.
  if (connection.catch_up === true || result.backlog) {
    for (let page = 1; page <= CLAIMTITAN_PAGE_BUDGET; page += 1) {
      const read = await readPage({
        'filter[status]': 'active', sort: '-updated_at', per_page: String(CLAIMTITAN_PER_PAGE), page: String(page),
      });
      if (!read) return result;
      if (!(await match(read.rows.map(pickCtClaim).filter(Boolean)))) return result;
      if (read.rows.length === 0 || page >= (read.lastPage || page)) break;
    }
  }
  result.outcome = 'ok';
  return result;
};

/**
 * One refresh run on a connected client: up to CLAIMTITAN_REFRESH_CONNECTIONS active connections (SQL 205), each
 * with at most CLAIMTITAN_REFRESH_REQUEST_BUDGET requests less those its notes used (usage). Per connection, SQL 202's
 * aws_claimtitan_connection_refresh_result records:
 *   ok             everything this run meant to do was done (last_refresh_at now, the cursor to the newest claim
 *                  the change scan read)
 *   unauthorized   ClaimTitan answered 401, or no saved sign-in: needs_reconnect, refresh stops until a reconnect
 *   error          403, another status, or ClaimTitan unreachable (shown on the card; tried again next run)
 * and nothing when the run stopped early (429, the budget or the deadline): last_refresh_at stays, so the connection
 * comes first again and SQL 205 still asks for the catch-up. Results carry counts and outcome codes only.
 * fieldUpdates (AWS_CLAIMTITAN_FIELD_UPDATES_ENABLED) turns on slice 2's field updates; summary.field_updates counts
 * SQL 207's answers (updated, unchanged, not_newer, stale, not_found, not_owned) and the claims left as they were
 * (refused, limit, deadline, no_updated_at). Never a field's value. scanned counts the claims the change scans read;
 * field_keys counts, per mapped field name, the linked claims whose ClaimTitan list row carried a usable value for it
 * (the names only, never a value).
 */
export async function runClaimTitanRefresh({
  client, config, deps = {}, deadlineMs = CLAIMTITAN_SYNC_DEADLINE_MS, usage = null,
  connections = CLAIMTITAN_REFRESH_CONNECTIONS, fieldUpdates = false,
} = {}) {
  const now = typeof deps.now === 'function' ? deps.now : Date.now;
  const started = now();
  const pastDeadline = () => now() - started > deadlineMs;
  const summary = {
    connections: 0, refreshed: 0, requests: 0, linked: 0, needs_review: 0, in_claimtitan_only: 0, skipped: 0,
    outcomes: {}, stopped: null, fieldUpdates: fieldUpdates === true, field_updates: {}, scanned: 0, field_keys: {},
  };
  const count = (code) => {
    const key = String(code || 'unknown').slice(0, 60);
    summary.outcomes[key] = (summary.outcomes[key] || 0) + 1;
  };
  if (pastDeadline()) { summary.stopped = 'deadline'; return summary; }
  const rows = (await client.query(CLAIMTITAN_REFRESH_CONNECTIONS_SQL, [clamp(connections, CLAIMTITAN_REFRESH_CONNECTIONS, 50)])).rows;
  for (const connection of rows) {
    if (pastDeadline()) { summary.stopped = 'deadline'; break; }
    summary.connections += 1;
    const connectionId = String(connection.connection_id);
    const budget = CLAIMTITAN_REFRESH_REQUEST_BUDGET - (usage?.get(connectionId) || 0);
    if (budget <= 0) { count('budget'); continue; }
    const auth = await connectionAuth(config, connection.tenant_id, connection.team_id, deps);
    if (auth.error) {
      if (auth.error === 'claimtitan_token_missing') {
        await client.query(CLAIMTITAN_REFRESH_RESULT_SQL, [connectionId, 'unauthorized', null, 'claimtitan_token_missing']);
      }
      count(auth.error);
      continue;
    }
    let result;
    try {
      result = await refreshConnection({ client, config, deps, connection, auth, budget, pastDeadline, fieldUpdates: fieldUpdates === true });
    } catch {
      // A database answer the job does not expect: recorded on the connection, and the next one is tried.
      result = { stop: 'refresh_failed', outcome: 'error', error: 'refresh_failed', cursor: null, requests: 0,
        linked: 0, needs_review: 0, in_claimtitan_only: 0, skipped: 0, field_updates: {}, scanned: 0, field_keys: {} };
    }
    if (usage) usage.set(connectionId, (usage.get(connectionId) || 0) + result.requests);
    for (const key of ['requests', 'linked', 'needs_review', 'in_claimtitan_only', 'skipped', 'scanned']) summary[key] += result[key] || 0;
    for (const [key, n] of Object.entries(result.field_updates || {})) summary.field_updates[key] = (summary.field_updates[key] || 0) + n;
    for (const [key, n] of Object.entries(result.field_keys || {})) summary.field_keys[key] = (summary.field_keys[key] || 0) + n;
    if (result.backlog) count('backlog');
    if (result.outcome) {
      await client.query(CLAIMTITAN_REFRESH_RESULT_SQL, [connectionId, result.outcome, result.outcome === 'ok' ? result.cursor : null,
        result.outcome === 'ok' ? null : result.error]);
    }
    if (result.outcome === 'ok') summary.refreshed += 1;
    count(result.outcome === 'ok' ? 'ok' : (result.error || result.stop));
    if (result.stop === 'deadline') { summary.stopped = 'deadline'; break; }
  }
  return summary;
}

const UNTOUCHED = Object.freeze({ claimed: 0, sent: 0, retry: 0, closed: 0, queueTouched: false });

const LOG_CODE = /^[a-z][a-z0-9_]{0,59}$/;
const logCount = (value) => (Number.isSafeInteger(value) && value >= 0 ? value : 0);
/** A map of outcome codes to counts, keeping only keys shaped like a code (a-z, 0-9, _), at most 40. */
const logCodes = (map) => {
  const out = {};
  if (!map || typeof map !== 'object') return out;
  for (const [key, n] of Object.entries(map).slice(0, 40)) if (LOG_CODE.test(key)) out[key] = logCount(n);
  return out;
};

/**
 * The one line each run writes to the Lambda's log: counts and outcome codes from an allow-list, nothing else. No
 * claim number, claim id, field value, name, address, note text, token or error message: the job's summary is read
 * key by key, so a later field added to it is not logged until it is named here.
 */
export const claimTitanSyncLogLine = (result) => {
  const r = result && typeof result === 'object' ? result : {};
  const line = {
    log: 'claimtitan_sync_run',
    job: CLAIMTITAN_SYNC_JOB,
    environment: typeof r.environment === 'string' && LOG_CODE.test(r.environment) ? r.environment : null,
    ok: r.ok === true,
    statusCode: logCount(r.statusCode),
    error: typeof r.error === 'string' && LOG_CODE.test(r.error) ? r.error : null,
    notes: r.notes === 'off' ? 'off' : 'on',
    claimed: logCount(r.claimed), sent: logCount(r.sent), retry: logCount(r.retry), closed: logCount(r.closed),
    outcomes: logCodes(r.outcomes),
    stopped: typeof r.stopped === 'string' && LOG_CODE.test(r.stopped) ? r.stopped : null,
  };
  const f = r.refresh;
  if (f && typeof f === 'object') {
    line.refresh = {
      connections: logCount(f.connections), refreshed: logCount(f.refreshed), requests: logCount(f.requests),
      scanned: logCount(f.scanned), linked: logCount(f.linked), needs_review: logCount(f.needs_review),
      in_claimtitan_only: logCount(f.in_claimtitan_only), skipped: logCount(f.skipped),
      outcomes: logCodes(f.outcomes),
      stopped: typeof f.stopped === 'string' && LOG_CODE.test(f.stopped) ? f.stopped : null,
      fieldUpdates: f.fieldUpdates === true,
      field_updates: logCodes(f.field_updates),
      field_keys: logCodes(f.field_keys),
    };
  }
  return JSON.stringify(line);
};

/**
 * The scheduled job: runs the notes and the refresh (runClaimTitanSyncJob) and writes claimTitanSyncLogLine of the
 * result to the log (deps.log, else the Lambda's standard log), since EventBridge Scheduler discards what the function returns.
 */
export async function handleClaimTitanSyncJob(event, deps = {}) {
  const result = await runClaimTitanSyncJob(event, deps);
  const log = typeof deps.log === 'function' ? deps.log : console.log;
  try { log(claimTitanSyncLogLine(result)); } catch { /* the log line never changes the job's answer */ }
  return result;
}

async function runClaimTitanSyncJob(event, deps = {}) {
  const body = parseBody(event);
  const spoof = ignoredSpoof(event, body);
  const base = { job: CLAIMTITAN_SYNC_JOB, spoofFieldsIgnored: spoof };
  const env = deps.env || process.env;
  const notesOn = claimTitanSyncEnabled(env);
  const refreshOn = claimTitanRefreshEnabled(env);
  if (!notesOn && !refreshOn) {
    return { ok: false, statusCode: 403, error: 'claimtitan_sync_disabled', ...UNTOUCHED, ...base };
  }
  const config = claimTitanConfig(env.CHECKSOPS_ENV);
  if (!config) {
    return { ok: false, statusCode: 503, error: 'claimtitan_sync_not_configured', ...UNTOUCHED, ...base };
  }

  const now = typeof deps.now === 'function' ? deps.now : Date.now;
  const createClient = deps.createClient || ((clientConfig) => new Client(clientConfig));
  const loadCredentials = deps.loadDatabaseCredentials || loadDatabaseCredentials;
  let client;
  try {
    client = deps.createClient
      ? createClient({})
      : createClient(buildWriteClientConfig(await loadCredentials(), { queryTimeoutMillis: 15000 }));
    if (client.connect) await client.connect();
    const started = now();
    const usage = new Map();
    const result = notesOn
      ? await runClaimTitanSync({ client, config, deps, limit: event?.limit ?? body.limit, usage })
      : { ok: true, statusCode: 200, job: CLAIMTITAN_SYNC_JOB, ...UNTOUCHED, outcomes: {}, stopped: null, notes: 'off' };
    if (refreshOn) {
      // Notes first (they are what users see), then the refresh in what is left of the same deadline.
      result.refresh = await runClaimTitanRefresh({
        client, config, deps, usage, deadlineMs: Math.max(0, CLAIMTITAN_SYNC_DEADLINE_MS - (now() - started)),
        fieldUpdates: claimTitanFieldUpdatesEnabled(env),
      });
    }
    return { ...result, environment: config.environment, spoofFieldsIgnored: spoof };
  } catch (error) {
    return { ok: false, statusCode: 503, error: 'claimtitan_sync_failed', message: sanitizePublicError(error), ...base };
  } finally {
    if (client?.end) {
      try { await client.end(); } catch { /* ignore */ }
    }
  }
}
