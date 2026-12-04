/**
 * Push sender (aws/functions/api/push-sender.mjs, apns.mjs, the 'push-send' scheduler job in scheduled.mjs).
 * No network and no database: APNs is a scripted fake HTTP/2 session, Postgres a fake client that
 * answers SQL 176's three sender functions.
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  APNS_SECRET_IDS,
  buildApnsPayload,
  classifyApnsResponse,
  parseApnsSecret,
  resetApnsJwtCacheForTests,
  signApnsJwt,
} from '../functions/api/apns.mjs';
import { PUSH_SEND_JOB, handlePushSendJob, isPushSendInvocation, runPushSend } from '../functions/api/push-sender.mjs';
import { SCHEDULER_DIRECT_JOBS } from '../functions/api/scheduled.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
const PEM = privateKey.export({ type: 'pkcs8', format: 'pem' });
const SECRET = JSON.stringify({ team_id: 'TEAM123456', key_id: 'KEY1234567', private_key: PEM });
const tok = (c) => c.repeat(64);
const T_OK = tok('a');
const T_GONE = tok('b');
const T_BUSY = tok('c');
const T_OK2 = tok('d');
const T_ANDROID = 'android-fcm-token';

/** Fake node:http2 connect: answers per device token from `script`, records requests. */
function fakeConnect(script, log = []) {
  return () => {
    const session = new EventEmitter();
    session.closed = false;
    session.close = () => { session.closed = true; };
    session.request = (headers) => {
      const req = new EventEmitter();
      req.setTimeout = () => {};
      req.setEncoding = () => {};
      req.end = (payload) => {
        const token = headers[':path'].replace('/3/device/', '');
        log.push({ headers, payload, token });
        const answer = script[token] || { status: 200 };
        setImmediate(() => {
          req.emit('response', { ':status': answer.status });
          if (answer.reason) req.emit('data', JSON.stringify({ reason: answer.reason }));
          req.emit('end');
        });
      };
      return req;
    };
    log.session = session;
    return session;
  };
}

/** Fake pg client for the three SQL 176 sender functions. */
function fakeClient(rows) {
  const calls = { finish: [], remove: [], claimLimit: null, queries: [] };
  return {
    calls,
    async query(sql, params) {
      calls.queries.push(sql);
      if (sql.includes('aws_push_outbox_claim')) { calls.claimLimit = params[0]; return { rows }; }
      if (sql.includes('aws_push_outbox_finish')) {
        const [id, sent, failed, error] = params;
        calls.finish.push({ id, sent, failed, error });
        return { rows: [{ status: sent > 0 ? 'sent' : (error ? 'pending' : 'failed') }] };
      }
      if (sql.includes('aws_push_remove_tokens')) { calls.remove.push(params[0]); return { rows: [{ n: params[0].length }] }; }
      throw new Error(`unexpected query ${sql}`);
    },
  };
}

const row = (id, devices, extra = {}) => ({ outbox_id: id, kind: 'money', title: 'Payment received', body: '$12.00 from Acme', data: { transfer_id: 'x' }, devices, ...extra });
const ios = (token) => ({ platform: 'ios', token });

const withEnv = async (vars, fn) => {
  const saved = {};
  for (const [k, v] of Object.entries(vars)) { saved[k] = process.env[k]; if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  try { return await fn(); } finally {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
};

test('APNs secret: field aliases, literal \\n, bare base64 key; missing and malformed fields named without values', () => {
  const ok = parseApnsSecret(SECRET);
  assert.equal(ok.ok, true);
  assert.equal(ok.config.topic, 'com.checksops.app');
  assert.equal(parseApnsSecret(JSON.stringify({ teamId: 'TEAM123456', keyId: 'KEY1234567', p8: PEM.replace(/\n/g, '\\n'), bundle_id: 'com.example.x' })).config.topic, 'com.example.x');
  const bare = PEM.replace(/-----[A-Z ]+-----/g, '').replace(/\s+/g, '');
  assert.equal(parseApnsSecret(JSON.stringify({ APNS_TEAM_ID: 'TEAM123456', APNS_KEY_ID: 'KEY1234567', APNS_PRIVATE_KEY: bare })).ok, true);
  const missing = parseApnsSecret(JSON.stringify({ key_id: 'KEY1234567', note: 'hunter2' }));
  assert.deepEqual([missing.ok, missing.error, missing.missing], [false, 'apns_secret_incomplete', ['team_id', 'private_key']]);
  assert.doesNotMatch(JSON.stringify(missing), /KEY1234567|hunter2/);
  assert.equal(parseApnsSecret('not json').error, 'apns_secret_not_json');
  assert.equal(parseApnsSecret(JSON.stringify({ team_id: 'TEAM123456', key_id: 'KEY1234567', private_key: 'garbage' })).error, 'apns_private_key_unreadable');
  const notEc = crypto.generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' });
  assert.equal(parseApnsSecret(JSON.stringify({ team_id: 'TEAM123456', key_id: 'KEY1234567', private_key: notEc })).error, 'apns_private_key_not_ec');
  assert.equal(parseApnsSecret(JSON.stringify({ team_id: 'team', key_id: 'KEY1234567', private_key: PEM })).error, 'apns_ids_malformed');
  assert.deepEqual(APNS_SECRET_IDS, { production: 'checksops/production/apns', staging: 'checksops/staging/apns' });
});

test('provider token: ES256 JWT with kid and iss, verifiable with the public key', () => {
  const { config } = parseApnsSecret(SECRET);
  const jwt = signApnsJwt(config, 1_800_000_000_000);
  const [h, c, s] = jwt.split('.');
  assert.deepEqual(JSON.parse(Buffer.from(h, 'base64url')), { alg: 'ES256', kid: 'KEY1234567' });
  assert.deepEqual(JSON.parse(Buffer.from(c, 'base64url')), { iss: 'TEAM123456', iat: 1_800_000_000 });
  assert.equal(crypto.verify('sha256', Buffer.from(`${h}.${c}`), { key: publicKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(s, 'base64url')), true);
});

test('response classes and payload', () => {
  assert.equal(classifyApnsResponse(200, null), 'sent');
  assert.equal(classifyApnsResponse(410, 'Unregistered'), 'dead_token');
  assert.equal(classifyApnsResponse(400, 'BadDeviceToken'), 'dead_token');
  assert.equal(classifyApnsResponse(400, 'DeviceTokenNotForTopic'), 'dead_token');
  assert.equal(classifyApnsResponse(403, 'InvalidProviderToken'), 'config');
  assert.equal(classifyApnsResponse(400, 'BadTopic'), 'config');
  assert.equal(classifyApnsResponse(429, 'TooManyRequests'), 'retry');
  assert.equal(classifyApnsResponse(503, 'ServiceUnavailable'), 'retry');
  assert.equal(classifyApnsResponse(0, 'timeout'), 'retry');
  assert.equal(classifyApnsResponse(413, 'PayloadTooLarge'), 'rejected');
  const p = JSON.parse(buildApnsPayload(row('r1', [])));
  assert.deepEqual(p.aps, { alert: { title: 'Payment received', body: '$12.00 from Acme' }, sound: 'default' });
  assert.deepEqual([p.kind, p.outbox_id, p.data], ['money', 'r1', { transfer_id: 'x' }]);
  const big = JSON.parse(buildApnsPayload(row('r2', [], { data: { blob: 'x'.repeat(5000) } })));
  assert.deepEqual(big.data, {});
});

test('one run: sends to iOS phones, retries what may succeed, finishes every row, removes dead tokens; no token in the result', async () => {
  resetApnsJwtCacheForTests();
  const client = fakeClient([
    row('r1', [ios(T_OK), ios(T_GONE), { platform: 'android', token: T_ANDROID }]),
    row('r2', [ios(T_BUSY)]),
    row('r3', [{ platform: 'android', token: T_ANDROID }]),
    row('r4', [ios('not-a-token')]),
  ]);
  const log = [];
  const result = await runPushSend({
    client,
    config: parseApnsSecret(SECRET).config,
    deps: { connect: fakeConnect({ [T_GONE]: { status: 410, reason: 'Unregistered' }, [T_BUSY]: { status: 429, reason: 'TooManyRequests' } }, log) },
    limit: 500,
  });
  assert.equal(client.calls.claimLimit, 100);
  assert.deepEqual(client.calls.finish, [
    { id: 'r1', sent: 1, failed: 1, error: null },
    { id: 'r2', sent: 0, failed: 1, error: 'apns_TooManyRequests' },
    { id: 'r3', sent: 0, failed: 0, error: null },
    { id: 'r4', sent: 0, failed: 1, error: null },
  ]);
  assert.deepEqual(client.calls.remove, [[T_GONE, 'not-a-token']]);
  assert.equal(log.session.closed, true);
  assert.deepEqual(log.map((l) => l.token), [T_OK, T_GONE, T_BUSY]);
  const h = log[0].headers;
  assert.deepEqual([h[':method'], h['apns-topic'], h['apns-push-type'], h['apns-priority']], ['POST', 'com.checksops.app', 'alert', '10']);
  assert.match(h.authorization, /^bearer [\w-]+\.[\w-]+\.[\w-]+$/);
  assert.deepEqual(JSON.parse(log[0].payload).aps.alert, { title: 'Payment received', body: '$12.00 from Acme' });
  assert.equal(result.ok, true);
  assert.deepEqual(
    [result.claimed, result.sent_rows, result.retry_rows, result.failed_rows, result.devices_sent, result.devices_failed, result.devices_skipped_android, result.tokens_removed, result.stopped],
    [4, 1, 1, 2, 1, 3, 2, 2, null],
  );
  assert.deepEqual(result.reasons, { Unregistered: 1, TooManyRequests: 1, MalformedToken: 1 });
  const text = JSON.stringify(result);
  for (const secret of [T_OK, T_GONE, T_BUSY, T_ANDROID, 'not-a-token', h.authorization.slice(7), 'PRIVATE KEY']) assert.ok(!text.includes(secret));
});

test('Apple refusing our credentials stops the run: every later row is handed back for retry, nothing removed', async () => {
  resetApnsJwtCacheForTests();
  const client = fakeClient([row('r1', [ios(T_OK), ios(T_OK2)]), row('r2', [ios(T_OK2)])]);
  const log = [];
  const result = await runPushSend({ client, config: parseApnsSecret(SECRET).config, deps: { connect: fakeConnect({ [T_OK]: { status: 403, reason: 'InvalidProviderToken' } }, log) } });
  assert.equal(result.stopped, 'apns_InvalidProviderToken');
  assert.deepEqual(log.map((l) => l.token), [T_OK]);
  assert.deepEqual(client.calls.finish, [
    { id: 'r1', sent: 0, failed: 1, error: 'sender_stopped:apns_InvalidProviderToken' },
    { id: 'r2', sent: 0, failed: 0, error: 'sender_stopped:apns_InvalidProviderToken' },
  ]);
  assert.deepEqual(client.calls.remove, []);
  assert.equal(result.retry_rows, 2);
});

test('past the deadline, rows are handed back unsent; an empty queue opens no APNs session', async () => {
  resetApnsJwtCacheForTests();
  let t = 0;
  const client = fakeClient([row('r1', [ios(T_OK)]), row('r2', [ios(T_OK2)])]);
  const log = [];
  const result = await runPushSend({ client, config: parseApnsSecret(SECRET).config, deadlineMs: 1000, deps: { now: () => (t += 600), connect: fakeConnect({}, log) } });
  assert.deepEqual(log.map((l) => l.token), [T_OK]);
  assert.deepEqual(client.calls.finish.map((f) => [f.id, f.sent, f.error]), [['r1', 1, null], ['r2', 0, 'sender_stopped:deadline']]);
  assert.equal(result.stopped, 'deadline');

  let connected = false;
  const empty = await runPushSend({ client: fakeClient([]), config: parseApnsSecret(SECRET).config, deps: { connect: () => { connected = true; } } });
  assert.deepEqual([empty.claimed, empty.queueTouched, connected], [0, false, false]);
});

test('the job is off by default, needs its environment and a complete secret, and touches nothing otherwise', async () => {
  let dbOpened = 0;
  const createClient = () => { dbOpened += 1; return fakeClient([]); };
  const base = { checksops_scheduler: 'eventbridge-scheduler', job: PUSH_SEND_JOB };
  await withEnv({ AWS_PUSH_SENDER_ENABLED: undefined, AWS_PUSH_APNS_ENVIRONMENT: 'production' }, async () => {
    const r = await handlePushSendJob(base, { createClient, getSecretString: async () => SECRET });
    assert.deepEqual([r.ok, r.statusCode, r.error, r.queueTouched], [false, 403, 'push_sender_disabled', false]);
  });
  await withEnv({ AWS_PUSH_SENDER_ENABLED: 'true', AWS_PUSH_APNS_ENVIRONMENT: 'dev' }, async () => {
    assert.equal((await handlePushSendJob(base, { createClient, getSecretString: async () => SECRET })).error, 'push_sender_not_configured');
  });
  await withEnv({ AWS_PUSH_SENDER_ENABLED: 'true', AWS_PUSH_APNS_ENVIRONMENT: 'production' }, async () => {
    const asked = [];
    const missing = await handlePushSendJob(base, { createClient, getSecretString: async (id) => { asked.push(id); return '{"key_id":"KEY1234567"}'; } });
    assert.deepEqual(asked, ['checksops/production/apns']);
    assert.deepEqual([missing.error, missing.missing, missing.secretId], ['apns_secret_incomplete', ['team_id', 'private_key'], 'checksops/production/apns']);
    const gone = await handlePushSendJob(base, { createClient, getSecretString: async () => { throw new Error('AccessDeniedException'); } });
    assert.equal(gone.error, 'apns_secret_unavailable');
    assert.equal(dbOpened, 0);
    const ran = await handlePushSendJob(base, { createClient, getSecretString: async () => SECRET, connect: fakeConnect({}) });
    assert.deepEqual([ran.ok, ran.claimed, dbOpened], [true, 0, 1]);
  });
});

test('routing: index.mjs sends only a scheduler-direct push-send event to the sender; scheduled.mjs is unchanged', async () => {
  // scheduled.mjs (auto-deposit lock group) is not touched: push-send is not one of its jobs.
  assert.deepEqual([...SCHEDULER_DIRECT_JOBS], ['checkalt-poll-deposits']);
  const event = { checksops_scheduler: 'eventbridge-scheduler', job: 'push-send', rawPath: '/scheduled/push-send', requestContext: { http: { method: 'POST' } } };
  assert.equal(isPushSendInvocation(event), true);
  for (const forged of [
    { ...event, headers: {} },
    { ...event, version: '2.0' },
    { ...event, routeKey: 'POST /scheduled/push-send' },
    { ...event, body: '{}' },
    { ...event, requestContext: { ...event.requestContext, apiId: 'x' } },
    { ...event, requestContext: { ...event.requestContext, requestId: 'x' } },
    { ...event, job: 'checkalt-poll-deposits' },
    { ...event, checksops_scheduler: 'other' },
    { ...event, rawPath: '/scheduled/other' },
    null,
    [],
  ]) assert.equal(isPushSendInvocation(forged), false, JSON.stringify(forged));
  const index = fs.readFileSync(path.join(ROOT, 'functions/api/index.mjs'), 'utf8');
  const hook = index.indexOf("if (path === '/scheduled/push-send')");
  assert.ok(hook > 0 && hook < index.indexOf("if (path.startsWith('/scheduled'))"));
  assert.match(index.slice(hook, hook + 400), /if \(isPushSendInvocation\(event\)\) \{\n\s+const sent = await handlePushSendJob\(event\);/);
  const { handler } = await import('../functions/api/index.mjs');
  await withEnv({ AWS_PUSH_SENDER_ENABLED: undefined }, async () => {
    const res = await handler(event);
    assert.equal(res.statusCode, 403);
    assert.equal(JSON.parse(res.body).error, 'push_sender_disabled');
  });
});

test('the production schedule (aws/production/push-send-schedule.yaml) sends an event the sender accepts', () => {
  const template = fs.readFileSync(path.join(ROOT, 'production/push-send-schedule.yaml'), 'utf8');
  const event = JSON.parse(template.match(/^\s+Input: '(\{.*\})'$/m)[1]);
  assert.equal(isPushSendInvocation(event), true);
  assert.deepEqual(event, { checksops_scheduler: 'eventbridge-scheduler', job: 'push-send', rawPath: '/scheduled/push-send', requestContext: { http: { method: 'POST' } } });
});

test('modules: built-ins and the existing helpers only; no logging', () => {
  const apns = fs.readFileSync(path.join(ROOT, 'functions/api/apns.mjs'), 'utf8');
  const sender = fs.readFileSync(path.join(ROOT, 'functions/api/push-sender.mjs'), 'utf8');
  assert.deepEqual([...apns.matchAll(/^import .* from '([^']+)';$/gm)].map((m) => m[1]), ['node:crypto', 'node:http2']);
  assert.deepEqual([...sender.matchAll(/^} from '([^']+)';$|^import .* from '([^']+)';$/gm)].map((m) => m[1] || m[2]).sort(),
    ['./apns.mjs', './data.mjs', './db-health.mjs', './secrets.mjs', 'pg']);
  for (const src of [apns, sender]) assert.doesNotMatch(src, /console\.|fetch\(/);
  assert.match(sender, /aws_push_outbox_claim\(\$1\)/);
  assert.doesNotMatch(sender, /device_push_tokens\s+(SET|WHERE)|INSERT INTO|DELETE FROM|UPDATE public/);
});
