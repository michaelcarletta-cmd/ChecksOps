/**
 * Partner webhook sender: delivers the events SQL 187 queues in public.partner_api_events to each
 * connection's webhook address, and the alerts SQL 209 queues in public.partner_api_hook_deliveries to
 * the addresses partners turned on themselves (POST /partner/v1/hooks).
 *
 * Runs as the scheduled job 'partner-webhook-send' (EventBridge Scheduler invoking the API Lambda
 * directly, isPartnerWebhookSendInvocation below, routed by index.mjs), once a minute:
 *   1. aws_partner_api_events_claim(limit): due events with their connection's webhook address and
 *      signing secret version (an event with nowhere to go is closed there as no_endpoint);
 *   2. one signed HTTPS POST per event;
 *   3. aws_partner_api_event_finish(id, delivered, status, error) per event. An undelivered event is
 *      retried by SQL 187's schedule (1, 5, 30 minutes, 2, 6, 12, 24 hours: 8 attempts, then failed).
 * Then the same for alerts, a batch of one queue after a batch of the other so neither holds up the other:
 * aws_partner_api_hook_deliveries_claim(limit) and aws_partner_api_hook_delivery_finish(id, ...), on the
 * same retry schedule. An address that answers 410 is removed there (Zapier: the automation was turned
 * off). Where SQL 209 is not applied there is no alert queue and the run is as it was. An error in the
 * alert queue ends only that queue's turn: events are still sent, and the run answers
 * partner_hook_send_failed.
 * All these functions are SECURITY DEFINER with EXECUTE for checksops only, so the job needs no actor.
 * Each call commits on its own: an event claimed and then not finished (a crash) is claimed again
 * after 5 minutes. The run claims a small batch at a time and stops claiming at its deadline, so no
 * event is claimed (and an attempt spent) without being sent.
 *
 * Signing. Nothing in the database can sign. The signing secret of a connection is derived from a
 * key held in Secrets Manager and the connection's id and secret version (connectionSigningSecret);
 * each request carries `ChecksOps-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<body>">`.
 *
 * Where a request may go. A webhook address is supplied by a partner, so before connecting the
 * host is resolved and every address it has must be a public one (isPublicAddress): never
 * loopback, a private network, link-local (the instance metadata address) or any other reserved
 * range. The connection is then made to the address that was checked, not resolved again, and a
 * redirect is never followed.
 *
 * Off unless AWS_PARTNER_WEBHOOK_SENDER_ENABLED is 'true'; AWS_PARTNER_WEBHOOK_ENVIRONMENT
 * ('production' or 'staging') names the signing key's secret. With either missing, or the secret
 * missing or malformed, the job claims nothing and the queue is untouched.
 * Results carry counts and outcome codes only: never a webhook address, a secret or a signature.
 */
import crypto from 'node:crypto';
import dns from 'node:dns';
import https from 'node:https';
import net from 'node:net';
import pg from 'pg';
import { parseBody, ignoredSpoof } from './data.mjs';
import { getSecretStringFromAws, loadDatabaseCredentials } from './secrets.mjs';
import { buildWriteClientConfig, sanitizePublicError } from './db-health.mjs';

const { Client } = pg;

export const PARTNER_WEBHOOK_SEND_JOB = 'partner-webhook-send';
export const PARTNER_WEBHOOK_BATCH = 10;
export const PARTNER_WEBHOOK_MAX_EVENTS = 100;
/** The API Lambda runs for at most 29 seconds: stop claiming at 12, and no request outlives 8. */
export const PARTNER_WEBHOOK_DEADLINE_MS = 12000;
export const PARTNER_WEBHOOK_REQUEST_TIMEOUT_MS = 8000;
export const PARTNER_WEBHOOK_SIGNATURE_HEADER = 'ChecksOps-Signature';
export const PARTNER_WEBHOOK_USER_AGENT = 'ChecksOps-Webhooks/1';
export const PARTNER_WEBHOOK_SECRET_PREFIX = 'whsec_';
export const PARTNER_WEBHOOK_SECRET_IDS = Object.freeze({
  production: 'checksops/production/partner-webhook-signing',
  staging: 'checksops/staging/partner-webhook-signing',
});
export const PARTNER_WEBHOOK_CLAIM_SQL =
  'SELECT event_id, sequence, connection_id, event_type, payload, created_at, webhook_url, webhook_secret_version, attempt FROM public.aws_partner_api_events_claim($1)';
export const PARTNER_WEBHOOK_FINISH_SQL = 'SELECT public.aws_partner_api_event_finish($1::uuid, $2::boolean, $3::integer, $4::text) AS status';
export const PARTNER_HOOKS_INSTALLED_SQL =
  "SELECT to_regprocedure('public.aws_partner_api_hook_deliveries_claim(integer)') IS NOT NULL AS installed";
export const PARTNER_HOOK_CLAIM_SQL =
  'SELECT delivery_id, event_id, sequence, connection_id, event_type, payload, created_at, webhook_url, webhook_secret_version, attempt FROM public.aws_partner_api_hook_deliveries_claim($1)';
export const PARTNER_HOOK_FINISH_SQL = 'SELECT public.aws_partner_api_hook_delivery_finish($1::uuid, $2::boolean, $3::integer, $4::text) AS status';

/**
 * EventBridge Scheduler invoking the Lambda directly for this job (IAM-authorized
 * lambda:InvokeFunction, no shared secret), the shape push-sender.mjs isPushSendInvocation accepts
 * for its own job. An HTTP API request can never look like this: API Gateway builds the event
 * itself and a caller cannot add top-level fields.
 */
export const isPartnerWebhookSendInvocation = (event) => {
  if (!event || typeof event !== 'object' || Array.isArray(event)) return false;
  if (event.checksops_scheduler !== 'eventbridge-scheduler' || event.job !== PARTNER_WEBHOOK_SEND_JOB) return false;
  if (event.version !== undefined || event.routeKey !== undefined || event.headers !== undefined) return false;
  if (event.httpMethod !== undefined || event.body !== undefined || event.isBase64Encoded !== undefined) return false;
  if (event.rawPath !== `/scheduled/${PARTNER_WEBHOOK_SEND_JOB}`) return false;
  const ctx = event.requestContext;
  if (ctx && (ctx.apiId !== undefined || ctx.requestId !== undefined || ctx.domainName !== undefined
    || ctx.accountId !== undefined || ctx.stage !== undefined)) return false;
  return true;
};

export const partnerWebhookSenderEnabled = () => String(process.env.AWS_PARTNER_WEBHOOK_SENDER_ENABLED || '') === 'true';
export const partnerWebhookSecretId = () => PARTNER_WEBHOOK_SECRET_IDS[String(process.env.AWS_PARTNER_WEBHOOK_ENVIRONMENT || '')] || null;

/** The secret is JSON { "signing_key": "<at least 32 characters>" }. */
export const parsePartnerWebhookSecret = (raw) => {
  let parsed;
  try {
    parsed = JSON.parse(String(raw ?? ''));
  } catch {
    return { ok: false, error: 'partner_webhook_secret_malformed' };
  }
  const key = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed.signing_key : null;
  if (typeof key !== 'string' || key.length < 32 || key.length > 512 || key !== key.trim()) {
    return { ok: false, error: 'partner_webhook_secret_malformed' };
  }
  return { ok: true, signingKey: key };
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The signing secret of one connection at one secret version; the partner is given this value. */
export const connectionSigningSecret = (signingKey, connectionId, secretVersion) => {
  const version = Number(secretVersion);
  if (typeof signingKey !== 'string' || signingKey.length < 32) throw new Error('partner_webhook_signing_key_missing');
  if (!UUID_RE.test(String(connectionId || '')) || !Number.isInteger(version) || version < 1) {
    throw new Error('partner_webhook_connection_invalid');
  }
  const mac = crypto.createHmac('sha256', signingKey)
    .update(`partner-webhook:v1:${String(connectionId).toLowerCase()}:${version}`)
    .digest('base64url');
  return `${PARTNER_WEBHOOK_SECRET_PREFIX}${mac}`;
};

/** `t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<body>" keyed with the connection's signing secret>`. */
export const signPartnerWebhook = (secret, timestampSeconds, body) => {
  const mac = crypto.createHmac('sha256', secret).update(`${timestampSeconds}.${body}`).digest('hex');
  return `t=${timestampSeconds},v1=${mac}`;
};

/** The request body: the event as GET /partner/v1/events lists it, without its delivery state. */
export const buildPartnerWebhookBody = (row) => JSON.stringify({
  id: row.event_id,
  sequence: Number(row.sequence),
  type: row.event_type,
  created_at: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
  payload: row.payload ?? {},
});

const V4_BLOCKED = [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16],
  ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
];
const V6_BLOCKED = [
  ['::', 128], ['::1', 128], ['64:ff9b::', 96], ['64:ff9b:1::', 48], ['100::', 64],
  ['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['fc00::', 7], ['fe80::', 10], ['fec0::', 10], ['ff00::', 8],
];
const BLOCKED = new net.BlockList();
for (const [address, prefix] of V4_BLOCKED) BLOCKED.addSubnet(address, prefix, 'ipv4');
for (const [address, prefix] of V6_BLOCKED) BLOCKED.addSubnet(address, prefix, 'ipv6');
// An IPv4 address written as IPv6 (::ffff:a.b.c.d) is refused outright. It has its own list because a
// BlockList matches an IPv4 address against a mapped IPv6 rule, which would refuse every IPv4 address.
const MAPPED_V4 = new net.BlockList();
MAPPED_V4.addSubnet('::ffff:0:0', 96, 'ipv6');

/** True only for an address on the public internet. */
export const isPublicAddress = (address) => {
  const family = net.isIP(String(address ?? ''));
  if (family === 4) return !BLOCKED.check(address, 'ipv4');
  if (family === 6) return !MAPPED_V4.check(address, 'ipv6') && !BLOCKED.check(address, 'ipv6');
  return false;
};

/** A webhook address as the sender will use it, or the reason it will not. */
export const parsePartnerWebhookUrl = (value) => {
  let url;
  try {
    url = new URL(String(value ?? ''));
  } catch {
    return { ok: false, error: 'address_invalid' };
  }
  if (url.protocol !== 'https:' || !url.hostname || url.username || url.password) return { ok: false, error: 'address_invalid' };
  const host = url.hostname.startsWith('[') ? url.hostname.slice(1, -1) : url.hostname;
  return { ok: true, url, host, port: url.port ? Number(url.port) : 443, path: `${url.pathname}${url.search}` };
};

const lookupAll = (host) => new Promise((resolve, reject) => {
  dns.lookup(host, { all: true, verbatim: true }, (error, addresses) => (error ? reject(error) : resolve(addresses)));
});

/** Resolves the host and returns one address to connect to; refuses unless every address is public. */
export async function resolvePublicAddress(host, lookup = lookupAll) {
  let addresses;
  if (net.isIP(host)) {
    addresses = [{ address: host, family: net.isIP(host) }];
  } else {
    try {
      addresses = await lookup(host);
    } catch {
      return { ok: false, error: 'dns_failed' };
    }
  }
  if (!Array.isArray(addresses) || !addresses.length) return { ok: false, error: 'dns_failed' };
  if (!addresses.every((entry) => isPublicAddress(entry?.address))) return { ok: false, error: 'address_not_allowed' };
  const chosen = addresses.find((entry) => net.isIP(entry.address) === 4) || addresses[0];
  return { ok: true, address: chosen.address, family: net.isIP(chosen.address) };
}

/** One POST to an address already checked. Resolves { status } or { error }; never follows a redirect. */
const postOnce = ({ target, address, family, headers, body, timeoutMs, request = https.request }) => new Promise((resolve) => {
  let settled = false;
  const done = (value) => { if (!settled) { settled = true; resolve(value); } };
  let req;
  try {
    req = request({
      method: 'POST',
      host: target.host,
      servername: net.isIP(target.host) ? undefined : target.host,
      port: target.port,
      path: target.path,
      headers: { ...headers, Host: target.url.host, 'Content-Length': Buffer.byteLength(body) },
      lookup: (_hostname, options, callback) => (options?.all ? callback(null, [{ address, family }]) : callback(null, address, family)),
      agent: false,
      timeout: timeoutMs,
    }, (res) => {
      res.on('data', () => {});
      res.on('end', () => done({ status: res.statusCode }));
      res.on('error', () => done({ status: res.statusCode }));
      res.resume();
    });
  } catch {
    done({ error: 'network_error' });
    return;
  }
  const timer = setTimeout(() => { done({ error: 'timeout' }); req.destroy(); }, timeoutMs);
  req.on('timeout', () => { done({ error: 'timeout' }); req.destroy(); });
  req.on('error', (error) => done({ error: `network_${String(error?.code || 'error').toLowerCase().slice(0, 40)}` }));
  req.on('close', () => { clearTimeout(timer); done({ error: 'network_closed' }); });
  req.end(body);
});

/** Sends one claimed event. Resolves { delivered, statusCode, error }. */
export async function deliverPartnerWebhook(row, { signingKey, deps = {}, nowMs = Date.now(), timeoutMs = PARTNER_WEBHOOK_REQUEST_TIMEOUT_MS } = {}) {
  const target = parsePartnerWebhookUrl(row.webhook_url);
  if (!target.ok) return { delivered: false, statusCode: null, error: target.error };
  let secret;
  try {
    secret = connectionSigningSecret(signingKey, row.connection_id, row.webhook_secret_version);
  } catch {
    return { delivered: false, statusCode: null, error: 'signing_failed' };
  }
  const resolved = await resolvePublicAddress(target.host, deps.lookup);
  if (!resolved.ok) return { delivered: false, statusCode: null, error: resolved.error };
  const body = buildPartnerWebhookBody(row);
  const timestamp = Math.floor(nowMs / 1000);
  const headers = {
    'Content-Type': 'application/json',
    'User-Agent': PARTNER_WEBHOOK_USER_AGENT,
    [PARTNER_WEBHOOK_SIGNATURE_HEADER]: signPartnerWebhook(secret, timestamp, body),
    'ChecksOps-Event-Id': String(row.event_id),
    'ChecksOps-Event-Type': String(row.event_type),
    'ChecksOps-Delivery-Attempt': String(row.attempt),
  };
  const answer = await postOnce({ target, address: resolved.address, family: resolved.family, headers, body, timeoutMs, request: deps.request });
  if (answer.error) return { delivered: false, statusCode: null, error: answer.error };
  const status = Number(answer.status) || null;
  if (status >= 200 && status < 300) return { delivered: true, statusCode: status, error: null };
  return { delivered: false, statusCode: status, error: `http_${status ?? 'unknown'}` };
}

const UNTOUCHED = Object.freeze({ claimed: 0, delivered: 0, retry: 0, failed: 0, hooksClaimed: 0, queueTouched: false });

const clamp = (value, fallback, max) => {
  const n = Number.parseInt(value, 10);
  return Number.isFinite(n) ? Math.min(Math.max(n, 1), max) : fallback;
};

/** One run of the sender on a connected client. deps: lookup, request (tests), now. */
export async function runPartnerWebhookSend({
  client, signingKey, deps = {}, limit = PARTNER_WEBHOOK_MAX_EVENTS, batch = PARTNER_WEBHOOK_BATCH,
  deadlineMs = PARTNER_WEBHOOK_DEADLINE_MS, timeoutMs = PARTNER_WEBHOOK_REQUEST_TIMEOUT_MS,
} = {}) {
  const now = typeof deps.now === 'function' ? deps.now : Date.now;
  const started = now();
  const max = clamp(limit, PARTNER_WEBHOOK_MAX_EVENTS, PARTNER_WEBHOOK_MAX_EVENTS);
  const size = clamp(batch, PARTNER_WEBHOOK_BATCH, 25);
  const summary = {
    ok: true, statusCode: 200, job: PARTNER_WEBHOOK_SEND_JOB,
    claimed: 0, delivered: 0, retry: 0, failed: 0, hooksClaimed: 0, outcomes: {}, stopped: null, queueTouched: false,
  };
  const count = (code) => {
    const key = String(code || 'unknown').slice(0, 60);
    summary.outcomes[key] = (summary.outcomes[key] || 0) + 1;
  };
  /** Claims, sends and finishes one batch of one queue. Resolves whether the queue may hold more. */
  const sendBatch = async ({ claimSql, finishSql, id, hooks }) => {
    const asked = Math.min(size, max - summary.claimed);
    const rows = (await client.query(claimSql, [asked])).rows;
    if (!rows.length) return false;
    summary.claimed += rows.length;
    if (hooks) summary.hooksClaimed += rows.length;
    summary.queueTouched = true;
    const outcomes = await Promise.all(rows.map(async (row) => {
      try {
        return await deliverPartnerWebhook(row, { signingKey, deps, nowMs: now(), timeoutMs });
      } catch {
        return { delivered: false, statusCode: null, error: 'sender_error' };
      }
    }));
    for (let i = 0; i < rows.length; i += 1) {
      const outcome = outcomes[i];
      const status = (await client.query(finishSql, [rows[i][id], outcome.delivered, outcome.statusCode, outcome.error])).rows[0]?.status;
      if (outcome.delivered) summary.delivered += 1;
      else if (status === 'failed') summary.failed += 1;
      else summary.retry += 1;
      count(outcome.delivered ? 'delivered' : outcome.error);
    }
    return rows.length >= asked;
  };
  const mayClaim = () => {
    if (summary.claimed >= max || summary.stopped) return false;
    if (now() - started > deadlineMs) { summary.stopped = 'deadline'; return false; }
    return true;
  };

  let events = true;
  let hooks = true;
  let hooksInstalled = null;
  while ((events || hooks) && mayClaim()) {
    if (events) events = await sendBatch({ claimSql: PARTNER_WEBHOOK_CLAIM_SQL, finishSql: PARTNER_WEBHOOK_FINISH_SQL, id: 'event_id' });
    if (!hooks) continue;
    try {
      hooksInstalled ??= (await client.query(PARTNER_HOOKS_INSTALLED_SQL)).rows[0]?.installed === true;
      if (!hooksInstalled) hooks = false;
      else if (mayClaim()) hooks = await sendBatch({ claimSql: PARTNER_HOOK_CLAIM_SQL, finishSql: PARTNER_HOOK_FINISH_SQL, id: 'delivery_id', hooks: true });
    } catch (error) {
      // Not the events' problem: they are still sent. An alert claimed and not finished is claimed again after 5 minutes.
      hooks = false;
      Object.assign(summary, { ok: false, statusCode: 503, error: 'partner_hook_send_failed', message: sanitizePublicError(error) });
    }
  }
  return summary;
}

export async function handlePartnerWebhookSendJob(event, deps = {}) {
  const body = parseBody(event);
  const spoof = ignoredSpoof(event, body);
  const base = { job: PARTNER_WEBHOOK_SEND_JOB, spoofFieldsIgnored: spoof };
  if (!partnerWebhookSenderEnabled()) {
    return { ok: false, statusCode: 403, error: 'partner_webhook_sender_disabled', ...UNTOUCHED, ...base };
  }
  const secretId = partnerWebhookSecretId();
  if (!secretId) {
    return { ok: false, statusCode: 503, error: 'partner_webhook_sender_not_configured', ...UNTOUCHED, ...base };
  }
  let parsed;
  try {
    const getSecretString = deps.getSecretString || getSecretStringFromAws;
    parsed = parsePartnerWebhookSecret(await getSecretString(secretId));
  } catch {
    parsed = { ok: false, error: 'partner_webhook_secret_unavailable' };
  }
  if (!parsed.ok) {
    return { ok: false, statusCode: 503, error: parsed.error, secretId, ...UNTOUCHED, ...base };
  }

  const createClient = deps.createClient || ((config) => new Client(config));
  const loadCredentials = deps.loadDatabaseCredentials || loadDatabaseCredentials;
  let client;
  try {
    client = deps.createClient
      ? createClient({})
      : createClient(buildWriteClientConfig(await loadCredentials(), { queryTimeoutMillis: 15000 }));
    if (client.connect) await client.connect();
    const result = await runPartnerWebhookSend({ client, signingKey: parsed.signingKey, deps, limit: event?.limit ?? body.limit });
    return { ...result, spoofFieldsIgnored: spoof };
  } catch (error) {
    return { ok: false, statusCode: 503, error: 'partner_webhook_send_failed', message: sanitizePublicError(error), ...base };
  } finally {
    if (client?.end) {
      try { await client.end(); } catch { /* ignore */ }
    }
  }
}
