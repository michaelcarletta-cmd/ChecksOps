/**
 * ClaimTitan sync job (claimtitan-sync): sends the check-update notes SQL 204 queues in
 * public.claimtitan_note_outbox to the linked ClaimTitan claims. Design: docs/CLAIMTITAN_PHASE_B_NOTES_DESIGN.md
 * §5 (what a note says) and §7 (sending), step 3 of §10. Phase A's refresh (not built) will run in this job later,
 * so there is one ClaimTitan schedule, not two.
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
 * Off unless AWS_CLAIMTITAN_SYNC_ENABLED is exactly 'true', and only where CHECKSOPS_ENV names a ClaimTitan
 * environment (claimTitanConfig). Otherwise the job claims nothing and the queue is untouched.
 * The token is read only here and in claimtitan.mjs, and is never returned, logged or stored elsewhere. Results carry
 * counts and outcome codes only: never a token, the note text or ClaimTitan's response body.
 */
import pg from 'pg';
import { parseBody, ignoredSpoof } from './data.mjs';
import { loadDatabaseCredentials } from './secrets.mjs';
import { buildWriteClientConfig, sanitizePublicError } from './db-health.mjs';
import {
  CLAIMTITAN_REFRESH_RESULT_SQL,
  claimTitanConfig,
  ctRequest,
  hasToken,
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

/** One run of the sender on a connected client. deps: fetch, secretsManager (tests), now, env. */
export async function runClaimTitanSync({
  client, config, deps = {}, limit = CLAIMTITAN_SYNC_MAX_NOTES, batch = CLAIMTITAN_SYNC_BATCH,
  deadlineMs = CLAIMTITAN_SYNC_DEADLINE_MS,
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
        let secret = null;
        let secretError = null;
        try {
          secret = await readTenantSecret(config, row.tenant_id, deps);
        } catch {
          secretError = 'secret_unreadable';
        }
        const teamId = positiveId(row.team_id);
        if (secretError) {
          tokens.set(connectionId, { error: secretError });
        } else if (!hasToken(secret) || secret.pending === true || positiveId(secret.team_id) !== teamId) {
          // No saved sign-in for this team: the connection needs a reconnect (the same rule as claimtitan.mjs).
          await client.query(CLAIMTITAN_REFRESH_RESULT_SQL, [connectionId, 'unauthorized', null, 'claimtitan_token_missing']);
          tokens.set(connectionId, { error: 'claimtitan_token_missing' });
        } else {
          tokens.set(connectionId, { token: secret.token, teamId });
        }
      }
      const auth = tokens.get(connectionId);
      if (auth.error) {
        const outcome = { sent: false, statusCode: null, error: auth.error };
        stoppedConnections.set(connectionId, outcome);
        await finish(row, outcome);
        continue;
      }

      let outcome;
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

const UNTOUCHED = Object.freeze({ claimed: 0, sent: 0, retry: 0, closed: 0, queueTouched: false });

export async function handleClaimTitanSyncJob(event, deps = {}) {
  const body = parseBody(event);
  const spoof = ignoredSpoof(event, body);
  const base = { job: CLAIMTITAN_SYNC_JOB, spoofFieldsIgnored: spoof };
  const env = deps.env || process.env;
  if (!claimTitanSyncEnabled(env)) {
    return { ok: false, statusCode: 403, error: 'claimtitan_sync_disabled', ...UNTOUCHED, ...base };
  }
  const config = claimTitanConfig(env.CHECKSOPS_ENV);
  if (!config) {
    return { ok: false, statusCode: 503, error: 'claimtitan_sync_not_configured', ...UNTOUCHED, ...base };
  }

  const createClient = deps.createClient || ((clientConfig) => new Client(clientConfig));
  const loadCredentials = deps.loadDatabaseCredentials || loadDatabaseCredentials;
  let client;
  try {
    client = deps.createClient
      ? createClient({})
      : createClient(buildWriteClientConfig(await loadCredentials(), { queryTimeoutMillis: 15000 }));
    if (client.connect) await client.connect();
    const result = await runClaimTitanSync({ client, config, deps, limit: event?.limit ?? body.limit });
    return { ...result, environment: config.environment, spoofFieldsIgnored: spoof };
  } catch (error) {
    return { ok: false, statusCode: 503, error: 'claimtitan_sync_failed', message: sanitizePublicError(error), ...base };
  } finally {
    if (client?.end) {
      try { await client.end(); } catch { /* ignore */ }
    }
  }
}
