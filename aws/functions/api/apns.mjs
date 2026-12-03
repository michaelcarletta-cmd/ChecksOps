/**
 * Apple Push Notification service (APNs) client for the push sender (push-sender.mjs).
 *
 * - Token-based auth: an ES256 JWT signed with the APNs key (.p8) from Secrets Manager, cached
 *   for 40 minutes (Apple accepts a token for up to 60 minutes and refuses one refreshed more
 *   than once every 20).
 * - HTTP/2 to api.push.apple.com (the app's aps-environment is production; TestFlight and App
 *   Store builds both use it).
 * - Never returns or logs the key, the JWT or a device token: results carry status codes,
 *   Apple's reason strings and counts only.
 *
 * Node built-ins only (node:crypto, node:http2); no new dependency.
 */
import crypto from 'node:crypto';
import http2 from 'node:http2';

export const APNS_PRODUCTION_ORIGIN = 'https://api.push.apple.com';
export const APNS_DEFAULT_TOPIC = 'com.checksops.app';
/** Secret names by environment (Lambda variable AWS_PUSH_APNS_ENVIRONMENT picks one). */
export const APNS_SECRET_IDS = Object.freeze({
  production: 'checksops/production/apns',
  staging: 'checksops/staging/apns',
});
export const APNS_JWT_TTL_MS = 40 * 60 * 1000;
export const APNS_REQUEST_TIMEOUT_MS = 10000;

/** Accepted field names in the secret's JSON (first present wins). */
const FIELD_ALIASES = Object.freeze({
  teamId: ['team_id', 'teamId', 'APNS_TEAM_ID', 'TEAM_ID'],
  keyId: ['key_id', 'keyId', 'APNS_KEY_ID', 'KEY_ID'],
  privateKey: ['private_key', 'privateKey', 'p8', 'key', 'APNS_PRIVATE_KEY', 'APNS_KEY', 'PRIVATE_KEY'],
  topic: ['bundle_id', 'bundleId', 'topic', 'APNS_BUNDLE_ID', 'APNS_TOPIC', 'BUNDLE_ID'],
});

const pick = (obj, names) => {
  for (const name of names) {
    const value = obj?.[name];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return null;
};

/**
 * Parses the APNs secret. Returns { ok, config } or { ok: false, error, missing } where
 * missing names the absent fields (never a value).
 */
export function parseApnsSecret(raw) {
  let obj;
  try {
    obj = typeof raw === 'string' ? JSON.parse(raw) : raw;
  } catch {
    return { ok: false, error: 'apns_secret_not_json', missing: [] };
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return { ok: false, error: 'apns_secret_not_json', missing: [] };
  const teamId = pick(obj, FIELD_ALIASES.teamId);
  const keyId = pick(obj, FIELD_ALIASES.keyId);
  let privateKey = pick(obj, FIELD_ALIASES.privateKey);
  const topic = pick(obj, FIELD_ALIASES.topic) || APNS_DEFAULT_TOPIC;
  const missing = [];
  if (!teamId) missing.push('team_id');
  if (!keyId) missing.push('key_id');
  if (!privateKey) missing.push('private_key');
  if (missing.length) return { ok: false, error: 'apns_secret_incomplete', missing };
  // A key pasted with literal "\n" sequences, or without its PEM armour.
  privateKey = privateKey.replace(/\\n/g, '\n');
  if (!privateKey.includes('BEGIN')) {
    const body = privateKey.replace(/\s+/g, '');
    privateKey = `-----BEGIN PRIVATE KEY-----\n${body.match(/.{1,64}/g)?.join('\n') || body}\n-----END PRIVATE KEY-----\n`;
  }
  let key;
  try {
    key = crypto.createPrivateKey(privateKey);
  } catch {
    return { ok: false, error: 'apns_private_key_unreadable', missing: [] };
  }
  if (key.asymmetricKeyType !== 'ec') return { ok: false, error: 'apns_private_key_not_ec', missing: [] };
  if (!/^[A-Z0-9]{10}$/.test(teamId) || !/^[A-Z0-9]{10}$/.test(keyId)) return { ok: false, error: 'apns_ids_malformed', missing: [] };
  return { ok: true, config: { teamId, keyId, key, topic } };
}

const b64url = (buf) => Buffer.from(buf).toString('base64url');

/** ES256 provider token (JWT) for APNs. */
export function signApnsJwt({ teamId, keyId, key }, nowMs = Date.now()) {
  const header = b64url(JSON.stringify({ alg: 'ES256', kid: keyId }));
  const claims = b64url(JSON.stringify({ iss: teamId, iat: Math.floor(nowMs / 1000) }));
  const input = `${header}.${claims}`;
  const signature = crypto.sign('sha256', Buffer.from(input), { key, dsaEncoding: 'ieee-p1363' });
  return `${input}.${b64url(signature)}`;
}

let jwtCache = null;
export const resetApnsJwtCacheForTests = () => { jwtCache = null; };

export function cachedApnsJwt(config, nowMs = Date.now()) {
  if (jwtCache && jwtCache.keyId === config.keyId && jwtCache.teamId === config.teamId && nowMs - jwtCache.at < APNS_JWT_TTL_MS) {
    return jwtCache.jwt;
  }
  const jwt = signApnsJwt(config, nowMs);
  jwtCache = { jwt, at: nowMs, keyId: config.keyId, teamId: config.teamId };
  return jwt;
}

/** Apple rejected the provider credentials or topic: stop sending this run (no token is at fault). */
export const APNS_CONFIG_REASONS = new Set([
  'BadCertificate', 'BadCertificateEnvironment', 'ExpiredProviderToken', 'Forbidden', 'InvalidProviderToken',
  'MissingProviderToken', 'BadTopic', 'TopicDisallowed', 'MissingTopic', 'TooManyProviderTokenUpdates',
]);
/** The device token is no longer valid for this app: remove it. */
export const APNS_DEAD_TOKEN_REASONS = new Set(['BadDeviceToken', 'DeviceTokenNotForTopic', 'Unregistered']);

/**
 * Classifies one APNs response: 'sent' | 'dead_token' | 'config' | 'retry' | 'rejected'.
 */
export function classifyApnsResponse(status, reason) {
  if (status === 200) return 'sent';
  if (status === 410 || APNS_DEAD_TOKEN_REASONS.has(reason)) return 'dead_token';
  if (status === 403 || APNS_CONFIG_REASONS.has(reason)) return 'config';
  if (status === 429 || status >= 500 || status === 0) return 'retry';
  return 'rejected';
}

/** The JSON body Apple receives. Kept under APNs' 4 KB limit by dropping data if it would not fit. */
export function buildApnsPayload({ outbox_id: outboxId, kind, title, body, data }) {
  const payload = {
    aps: { alert: { title: String(title || ''), body: String(body || '') }, sound: 'default' },
    kind: String(kind || ''),
    outbox_id: outboxId || null,
    data: data && typeof data === 'object' ? data : {},
  };
  let text = JSON.stringify(payload);
  if (Buffer.byteLength(text) > 3800) {
    payload.data = {};
    text = JSON.stringify(payload);
  }
  return text;
}

const DEVICE_TOKEN_RE = /^[0-9a-fA-F]{32,200}$/;
export const isApnsDeviceToken = (token) => typeof token === 'string' && DEVICE_TOKEN_RE.test(token);

/**
 * Opens one HTTP/2 session to APNs and returns { send(deviceToken, payloadText), close() }.
 * send resolves { status, reason } (status 0 for a network error or timeout) and never throws.
 */
export function openApnsSession({ config, jwt, origin = APNS_PRODUCTION_ORIGIN, connect = http2.connect, timeoutMs = APNS_REQUEST_TIMEOUT_MS, nowMs = Date.now() } = {}) {
  const session = connect(origin);
  let sessionError = null;
  session.on?.('error', (error) => { sessionError = error; });
  const expiration = String(Math.floor(nowMs / 1000) + 12 * 3600);
  const send = (deviceToken, payloadText) => new Promise((resolve) => {
    if (sessionError) { resolve({ status: 0, reason: 'session_error' }); return; }
    let done = false;
    const finish = (result) => { if (!done) { done = true; resolve(result); } };
    let req;
    try {
      req = session.request({
        ':method': 'POST',
        ':path': `/3/device/${deviceToken}`,
        authorization: `bearer ${jwt}`,
        'apns-topic': config.topic,
        'apns-push-type': 'alert',
        'apns-priority': '10',
        'apns-expiration': expiration,
        'content-type': 'application/json',
      });
    } catch {
      finish({ status: 0, reason: 'request_error' });
      return;
    }
    let status = 0;
    let text = '';
    req.setTimeout?.(timeoutMs, () => { try { req.close?.(); } catch { /* ignore */ } finish({ status: 0, reason: 'timeout' }); });
    req.on('response', (headers) => { status = Number(headers[':status']) || 0; });
    req.setEncoding?.('utf8');
    req.on('data', (chunk) => { if (text.length < 2000) text += chunk; });
    req.on('end', () => {
      let reason = null;
      if (text) {
        try { reason = JSON.parse(text).reason || null; } catch { reason = null; }
      }
      finish({ status, reason: typeof reason === 'string' ? reason.slice(0, 60) : null });
    });
    req.on('error', () => finish({ status: 0, reason: 'stream_error' }));
    req.end(payloadText);
  });
  const close = () => { try { session.close?.(); } catch { /* ignore */ } };
  return { send, close };
}
