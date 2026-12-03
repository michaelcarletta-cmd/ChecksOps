/**
 * Push sender: delivers the phone notifications SQL 176 queues in public.push_outbox.
 *
 * Runs as the scheduled job 'push-send' (EventBridge Scheduler invoking the API Lambda directly,
 * isPushSendInvocation below, routed by index.mjs), once a minute:
 *   1. aws_push_outbox_claim(limit): due rows with their audience's phones (platform, token);
 *   2. one APNs request per iOS phone (apns.mjs);
 *   3. aws_push_outbox_finish(id, sent, failed, error) per row (sent, retried or failed);
 *   4. aws_push_remove_tokens(tokens) for tokens Apple says are no longer valid.
 * The three functions are SECURITY DEFINER with EXECUTE for checksops only, so the job needs no
 * actor and no row security binding. Each call commits on its own (no surrounding transaction):
 * a row claimed and then not finished (a crash) is reclaimed by the claim after 5 minutes, at
 * most 3 attempts in all, and nothing older than a day is sent.
 *
 * Off unless AWS_PUSH_SENDER_ENABLED is 'true'; AWS_PUSH_APNS_ENVIRONMENT ('production' or
 * 'staging') names the APNs secret (apns.mjs APNS_SECRET_IDS). With either missing, or the secret
 * missing or incomplete, the job claims nothing and the queue is untouched.
 * Android phones are skipped (no Firebase yet); they are counted, never sent.
 * Results carry counts and Apple reason codes only: never a device token, the key or the JWT.
 */
import pg from 'pg';
import { parseBody, ignoredSpoof } from './data.mjs';
import { getSecretStringFromAws, loadDatabaseCredentials } from './secrets.mjs';
import { buildWriteClientConfig, sanitizePublicError } from './db-health.mjs';
import {
  APNS_SECRET_IDS,
  buildApnsPayload,
  cachedApnsJwt,
  classifyApnsResponse,
  isApnsDeviceToken,
  openApnsSession,
  parseApnsSecret,
} from './apns.mjs';

const { Client } = pg;

export const PUSH_SEND_JOB = 'push-send';
export const PUSH_SEND_DEFAULT_LIMIT = 25;
export const PUSH_SEND_DEADLINE_MS = 30000;

/**
 * EventBridge Scheduler invoking the Lambda directly for this job (IAM-authorized
 * lambda:InvokeFunction, no shared secret), the shape scheduled.mjs isSchedulerDirectInvocation
 * accepts for its own jobs. An HTTP API request can never look like this: API Gateway builds the
 * event itself (version, routeKey, headers, requestContext.apiId / requestId / domainName) and a
 * caller cannot add top-level fields. index.mjs checks this before handing /scheduled* to
 * scheduled.mjs (which stays unchanged).
 */
export const isPushSendInvocation = (event) => {
  if (!event || typeof event !== 'object' || Array.isArray(event)) return false;
  if (event.checksops_scheduler !== 'eventbridge-scheduler' || event.job !== PUSH_SEND_JOB) return false;
  if (event.version !== undefined || event.routeKey !== undefined || event.headers !== undefined) return false;
  if (event.httpMethod !== undefined || event.body !== undefined || event.isBase64Encoded !== undefined) return false;
  if (event.rawPath !== `/scheduled/${PUSH_SEND_JOB}`) return false;
  const ctx = event.requestContext;
  if (ctx && (ctx.apiId !== undefined || ctx.requestId !== undefined || ctx.domainName !== undefined
    || ctx.accountId !== undefined || ctx.stage !== undefined)) return false;
  return true;
};

export const pushSenderEnabled = () => String(process.env.AWS_PUSH_SENDER_ENABLED || '') === 'true';
export const pushApnsSecretId = () => APNS_SECRET_IDS[String(process.env.AWS_PUSH_APNS_ENVIRONMENT || '')] || null;

const UNTOUCHED = Object.freeze({ claimed: 0, sent_rows: 0, devices_sent: 0, devices_failed: 0, tokens_removed: 0, queueTouched: false });

const clampLimit = (value) => {
  const n = Number.parseInt(value, 10);
  return Number.isFinite(n) ? Math.min(Math.max(n, 1), 100) : PUSH_SEND_DEFAULT_LIMIT;
};

/**
 * One run of the sender on a connected client. apns: { config } (parsed secret).
 * deps.connect replaces node:http2 connect (tests); deps.now replaces Date.now.
 */
export async function runPushSend({ client, config, deps = {}, limit = PUSH_SEND_DEFAULT_LIMIT, deadlineMs = PUSH_SEND_DEADLINE_MS } = {}) {
  const now = typeof deps.now === 'function' ? deps.now : Date.now;
  const started = now();
  const claimed = (await client.query(
    'SELECT outbox_id, kind, title, body, data, devices FROM public.aws_push_outbox_claim($1)',
    [clampLimit(limit)],
  )).rows;
  const summary = {
    ok: true,
    statusCode: 200,
    job: PUSH_SEND_JOB,
    claimed: claimed.length,
    sent_rows: 0,
    retry_rows: 0,
    failed_rows: 0,
    devices_sent: 0,
    devices_failed: 0,
    devices_skipped_android: 0,
    tokens_removed: 0,
    reasons: {},
    stopped: null,
    queueTouched: claimed.length > 0,
  };
  if (!claimed.length) return summary;

  const jwt = cachedApnsJwt(config, started);
  const session = openApnsSession({ config, jwt, connect: deps.connect, nowMs: started });
  const deadTokens = new Set();
  const countReason = (reason) => {
    const key = String(reason || 'unknown').slice(0, 60);
    summary.reasons[key] = (summary.reasons[key] || 0) + 1;
  };
  try {
    for (const row of claimed) {
      let sent = 0;
      let failed = 0;
      let retryError = null;
      if (!summary.stopped && now() - started > deadlineMs) summary.stopped = 'deadline';
      if (summary.stopped) {
        retryError = `sender_stopped:${summary.stopped}`;
      } else {
        const payload = buildApnsPayload(row);
        const devices = Array.isArray(row.devices) ? row.devices : [];
        for (const device of devices) {
          if (summary.stopped) break;
          if (device?.platform !== 'ios') {
            summary.devices_skipped_android += 1;
            continue;
          }
          if (!isApnsDeviceToken(device.token)) {
            failed += 1;
            deadTokens.add(device.token);
            countReason('MalformedToken');
            continue;
          }
          const { status, reason } = await session.send(device.token, payload);
          const outcome = classifyApnsResponse(status, reason);
          if (outcome === 'sent') { sent += 1; continue; }
          failed += 1;
          countReason(reason || `HTTP${status}`);
          if (outcome === 'dead_token') deadTokens.add(device.token);
          else if (outcome === 'retry') retryError = retryError || `apns_${reason || status || 'network'}`;
          else if (outcome === 'config') {
            summary.stopped = `apns_${reason || status}`;
            retryError = `sender_stopped:${summary.stopped}`;
          }
        }
      }
      summary.devices_sent += sent;
      summary.devices_failed += failed;
      // Error only when another attempt could succeed (network, Apple busy, our credentials):
      // the row is retried (at most 3 attempts). A row whose phones were all refused for good
      // finishes as failed; one that reached any phone finishes as sent.
      const status = (await client.query(
        'SELECT public.aws_push_outbox_finish($1, $2, $3, $4) AS status',
        [row.outbox_id, sent, failed, sent > 0 ? null : retryError],
      )).rows[0]?.status;
      if (status === 'sent') summary.sent_rows += 1;
      else if (status === 'pending') summary.retry_rows += 1;
      else summary.failed_rows += 1;
    }
  } finally {
    session.close();
  }
  const dead = [...deadTokens].filter((t) => typeof t === 'string' && t.length > 0);
  for (let i = 0; i < dead.length; i += 500) {
    const removed = (await client.query('SELECT public.aws_push_remove_tokens($1::text[]) AS n', [dead.slice(i, i + 500)])).rows[0]?.n;
    summary.tokens_removed += Number(removed) || 0;
  }
  return summary;
}

export async function handlePushSendJob(event, deps = {}) {
  const body = parseBody(event);
  const spoof = ignoredSpoof(event, body);
  if (!pushSenderEnabled()) {
    return { ok: false, statusCode: 403, error: 'push_sender_disabled', job: PUSH_SEND_JOB, ...UNTOUCHED, spoofFieldsIgnored: spoof };
  }
  const secretId = pushApnsSecretId();
  if (!secretId) {
    return { ok: false, statusCode: 503, error: 'push_sender_not_configured', job: PUSH_SEND_JOB, ...UNTOUCHED, spoofFieldsIgnored: spoof };
  }
  let parsed;
  try {
    const getSecretString = deps.getSecretString || getSecretStringFromAws;
    parsed = parseApnsSecret(await getSecretString(secretId));
  } catch {
    parsed = { ok: false, error: 'apns_secret_unavailable', missing: [] };
  }
  if (!parsed.ok) {
    return { ok: false, statusCode: 503, error: parsed.error, missing: parsed.missing, secretId, job: PUSH_SEND_JOB, ...UNTOUCHED, spoofFieldsIgnored: spoof };
  }

  const createClient = deps.createClient || ((config) => new Client(config));
  const loadCredentials = deps.loadDatabaseCredentials || loadDatabaseCredentials;
  let client;
  try {
    client = deps.createClient
      ? createClient({})
      : createClient(buildWriteClientConfig(await loadCredentials(), { queryTimeoutMillis: 15000 }));
    if (client.connect) await client.connect();
    const result = await runPushSend({ client, config: parsed.config, deps, limit: event?.limit ?? body.limit });
    return { ...result, spoofFieldsIgnored: spoof };
  } catch (error) {
    return {
      ok: false,
      statusCode: 503,
      error: 'push_send_failed',
      message: sanitizePublicError(error),
      job: PUSH_SEND_JOB,
      spoofFieldsIgnored: spoof,
    };
  } finally {
    if (client?.end) {
      try { await client.end(); } catch { /* ignore */ }
    }
  }
}
