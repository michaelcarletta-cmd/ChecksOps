/**
 * Partner webhook sender (aws/functions/api/partner-webhook-sender.mjs).
 * No network and no database: HTTPS is a scripted fake of node:https request, DNS a scripted lookup,
 * Postgres a fake client that answers SQL 187's two sender functions.
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  PARTNER_WEBHOOK_BATCH,
  PARTNER_HOOKS_INSTALLED_SQL, PARTNER_HOOK_CLAIM_SQL, PARTNER_HOOK_FINISH_SQL, PARTNER_WEBHOOK_CLAIM_SQL,
  PARTNER_WEBHOOK_DEADLINE_MS,
  PARTNER_WEBHOOK_FINISH_SQL,
  PARTNER_WEBHOOK_REQUEST_TIMEOUT_MS,
  PARTNER_WEBHOOK_SECRET_IDS,
  PARTNER_WEBHOOK_SEND_JOB,
  buildPartnerWebhookBody,
  connectionSigningSecret,
  deliverPartnerWebhook,
  handlePartnerWebhookSendJob,
  isPartnerWebhookSendInvocation,
  isPublicAddress,
  parsePartnerWebhookSecret,
  parsePartnerWebhookUrl,
  resolvePublicAddress,
  runPartnerWebhookSend,
  signPartnerWebhook,
} from '../functions/api/partner-webhook-sender.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (relative) => fs.readFileSync(path.join(ROOT, relative), 'utf8');
const KEY = 'k'.repeat(48);
const SECRET = JSON.stringify({ signing_key: KEY });
const CONN_A = '11111111-1111-4111-8111-111111111111';
const CONN_B = '22222222-2222-4222-8222-222222222222';
const PUBLIC_IP = '93.184.216.34';

const event = (n, extra = {}) => ({
  event_id: `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`,
  sequence: String(n),
  connection_id: CONN_A,
  event_type: 'check.created',
  payload: { check: { id: 'c1', status: 'uploaded' } },
  created_at: new Date('2026-12-09T12:00:00.000Z'),
  webhook_url: 'https://hooks.partner.example/checksops?source=1',
  webhook_secret_version: 1,
  attempt: 1,
  ...extra,
});

/** Fake node:https request. script(options, body) -> { status } | { error: code } | { hang: true }. */
function fakeRequest(script, log = []) {
  return (options, onResponse) => {
    const req = new EventEmitter();
    req.destroy = () => { req.destroyed = true; setImmediate(() => req.emit('close')); };
    req.end = (body) => {
      const entry = { options, body };
      log.push(entry);
      const answer = script(options, body) || { status: 200 };
      if (answer.hang) return;
      setImmediate(() => {
        if (answer.error) {
          req.emit('error', Object.assign(new Error(answer.error), { code: answer.error }));
          req.emit('close');
          return;
        }
        const res = new EventEmitter();
        res.statusCode = answer.status;
        res.resume = () => {};
        onResponse(res);
        res.emit('data', 'ignored');
        res.emit('end');
        req.emit('close');
      });
    };
    return req;
  };
}

const lookupOf = (table) => async (host) => {
  if (!(host in table)) throw Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' });
  return table[host].map((address) => ({ address, family: address.includes(':') ? 6 : 4 }));
};
const PUBLIC_LOOKUP = lookupOf({ 'hooks.partner.example': [PUBLIC_IP], 'other.partner.example': ['2606:4700::1111', PUBLIC_IP] });

/** Fake pg client: hands out `queue` in claim-sized pieces, records every finish. `alerts` is SQL 209's queue (null: not applied). */
function fakeClient(queue, { attemptsLeft = () => true, alerts = null, alertError = null } = {}) {
  const pending = [...queue];
  const alertsPending = [...(alerts || [])];
  const calls = { claims: [], finish: [], alertClaims: [], alertFinish: [], order: [], queries: [] };
  return {
    calls,
    async query(sql, params) {
      calls.queries.push(sql);
      if (sql === PARTNER_WEBHOOK_CLAIM_SQL) {
        calls.claims.push(params[0]);
        calls.order.push('events');
        return { rows: pending.splice(0, params[0]) };
      }
      if (sql === PARTNER_WEBHOOK_FINISH_SQL) {
        const [id, delivered, statusCode, error] = params;
        calls.finish.push({ id, delivered, statusCode, error });
        return { rows: [{ status: delivered ? 'delivered' : (attemptsLeft(id) ? 'pending' : 'failed') }] };
      }
      if (sql === PARTNER_HOOKS_INSTALLED_SQL) return { rows: [{ installed: alerts !== null }] };
      if (alerts && sql === PARTNER_HOOK_CLAIM_SQL) {
        if (alertError) throw alertError;
        calls.alertClaims.push(params[0]);
        calls.order.push('alerts');
        return { rows: alertsPending.splice(0, params[0]) };
      }
      if (alerts && sql === PARTNER_HOOK_FINISH_SQL) {
        const [id, delivered, statusCode, error] = params;
        calls.alertFinish.push({ id, delivered, statusCode, error });
        return { rows: [{ status: delivered ? 'delivered' : (statusCode === 410 || !attemptsLeft(id) ? 'failed' : 'pending') }] };
      }
      throw new Error(`unexpected query ${sql}`);
    },
  };
}

const withEnv = async (vars, fn) => {
  const saved = {};
  for (const [k, v] of Object.entries(vars)) { saved[k] = process.env[k]; if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  try { return await fn(); } finally {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
};

const schedulerEvent = (extra = {}) => ({ checksops_scheduler: 'eventbridge-scheduler', job: PARTNER_WEBHOOK_SEND_JOB, rawPath: `/scheduled/${PARTNER_WEBHOOK_SEND_JOB}`, ...extra });

test('only the scheduler\'s own direct invocation is the job; nothing an HTTP request can carry is', () => {
  assert.equal(isPartnerWebhookSendInvocation(schedulerEvent()), true);
  assert.equal(isPartnerWebhookSendInvocation(schedulerEvent({ limit: 5 })), true);
  for (const bad of [
    null, [], 'x', {},
    schedulerEvent({ job: 'push-send' }),
    schedulerEvent({ checksops_scheduler: 'api' }),
    schedulerEvent({ rawPath: '/scheduled/push-send' }),
    schedulerEvent({ version: '2.0' }), schedulerEvent({ routeKey: 'POST /x' }), schedulerEvent({ headers: {} }),
    schedulerEvent({ httpMethod: 'POST' }), schedulerEvent({ body: '{}' }), schedulerEvent({ isBase64Encoded: false }),
    schedulerEvent({ requestContext: { apiId: 'a' } }), schedulerEvent({ requestContext: { requestId: 'r' } }),
    schedulerEvent({ requestContext: { domainName: 'd' } }), schedulerEvent({ requestContext: { accountId: '1' } }),
    schedulerEvent({ requestContext: { stage: 'staging' } }),
  ]) assert.equal(isPartnerWebhookSendInvocation(bad), false, JSON.stringify(bad));
});

test('the signing key secret: JSON with signing_key of at least 32 characters, nothing else accepted and no value echoed', () => {
  assert.deepEqual(parsePartnerWebhookSecret(SECRET), { ok: true, signingKey: KEY });
  for (const bad of ['', 'not json', '[]', '{}', JSON.stringify({ signing_key: 'short' }), JSON.stringify({ signing_key: ` ${KEY}` }), JSON.stringify({ signing_key: 5 }), JSON.stringify({ signing_key: 'x'.repeat(513) })]) {
    const answer = parsePartnerWebhookSecret(bad);
    assert.deepEqual(answer, { ok: false, error: 'partner_webhook_secret_malformed' });
  }
  assert.deepEqual(PARTNER_WEBHOOK_SECRET_IDS, {
    production: 'checksops/production/partner-webhook-signing',
    staging: 'checksops/staging/partner-webhook-signing',
  });
});

test('a connection\'s signing secret is derived from the key, the connection and its version, and signs "<t>.<body>"', () => {
  const secret = connectionSigningSecret(KEY, CONN_A, 1);
  const expected = `whsec_${crypto.createHmac('sha256', KEY).update(`partner-webhook:v1:${CONN_A}:1`).digest('base64url')}`;
  assert.equal(secret, expected);
  assert.equal(connectionSigningSecret(KEY, CONN_A.toUpperCase(), '1'), secret);
  assert.notEqual(connectionSigningSecret(KEY, CONN_A, 2), secret);
  assert.notEqual(connectionSigningSecret(KEY, CONN_B, 1), secret);
  assert.notEqual(connectionSigningSecret('j'.repeat(48), CONN_A, 1), secret);
  for (const [key, id, version] of [['short', CONN_A, 1], [KEY, 'not-a-uuid', 1], [KEY, CONN_A, 0], [KEY, CONN_A, 1.5], [KEY, CONN_A, null]]) {
    assert.throws(() => connectionSigningSecret(key, id, version));
  }
  const header = signPartnerWebhook(secret, 1_800_000_000, '{"a":1}');
  assert.equal(header, `t=1800000000,v1=${crypto.createHmac('sha256', secret).update('1800000000.{"a":1}').digest('hex')}`);
});

test('the body is the event as the events route lists it, without delivery state', () => {
  const body = JSON.parse(buildPartnerWebhookBody(event(41)));
  assert.deepEqual(body, {
    id: '00000000-0000-4000-8000-000000000041',
    sequence: 41,
    type: 'check.created',
    created_at: '2026-12-09T12:00:00.000Z',
    payload: { check: { id: 'c1', status: 'uploaded' } },
  });
  assert.deepEqual(Object.keys(body), ['id', 'sequence', 'type', 'created_at', 'payload']);
  assert.deepEqual(JSON.parse(buildPartnerWebhookBody(event(1, { payload: null, created_at: '2026-12-09T12:00:00Z' }))).payload, {});
});

test('only public addresses: loopback, private, link-local, metadata, carrier, documentation and mapped ranges are refused', () => {
  for (const address of ['93.184.216.34', '8.8.8.8', '2606:4700::1111', '2a00:1450:4001:81b::200e']) assert.equal(isPublicAddress(address), true, address);
  for (const address of [
    '127.0.0.1', '10.0.0.5', '172.16.0.1', '172.31.255.255', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0',
    '192.0.2.1', '198.18.0.1', '198.51.100.7', '203.0.113.9', '224.0.0.1', '255.255.255.255',
    '::1', '::', '::ffff:127.0.0.1', '::ffff:10.0.0.1', '64:ff9b::a00:1', 'fc00::1', 'fd12:3456::1', 'fe80::1', 'ff02::1', '2001:db8::1', '2002:a00:1::1',
    'not-an-ip', '', null, undefined, '999.1.1.1',
  ]) assert.equal(isPublicAddress(address), false, String(address));
});

test('an address must be https with a host and no credentials; a host is refused unless every address it resolves to is public', async () => {
  const ok = parsePartnerWebhookUrl('https://hooks.partner.example:8443/a/b?c=d');
  assert.deepEqual([ok.ok, ok.host, ok.port, ok.path], [true, 'hooks.partner.example', 8443, '/a/b?c=d']);
  assert.equal(parsePartnerWebhookUrl('https://hooks.partner.example').port, 443);
  assert.equal(parsePartnerWebhookUrl('https://[2606:4700::1111]/x').host, '2606:4700::1111');
  for (const bad of ['http://hooks.partner.example/x', 'ftp://x', 'https://user:pass@hooks.partner.example/x', 'https://', 'not a url', '', null]) {
    assert.deepEqual(parsePartnerWebhookUrl(bad), { ok: false, error: 'address_invalid' }, String(bad));
  }
  assert.deepEqual(await resolvePublicAddress('hooks.partner.example', PUBLIC_LOOKUP), { ok: true, address: PUBLIC_IP, family: 4 });
  assert.deepEqual(await resolvePublicAddress('other.partner.example', PUBLIC_LOOKUP), { ok: true, address: PUBLIC_IP, family: 4 });
  assert.deepEqual(await resolvePublicAddress('missing.example', PUBLIC_LOOKUP), { ok: false, error: 'dns_failed' });
  assert.deepEqual(await resolvePublicAddress('empty.example', async () => []), { ok: false, error: 'dns_failed' });
  const mixed = lookupOf({ 'rebind.example': [PUBLIC_IP, '10.0.0.8'], 'inner.example': ['169.254.169.254'] });
  assert.deepEqual(await resolvePublicAddress('rebind.example', mixed), { ok: false, error: 'address_not_allowed' });
  assert.deepEqual(await resolvePublicAddress('inner.example', mixed), { ok: false, error: 'address_not_allowed' });
  // A literal address is checked without a lookup.
  const never = async () => { throw new Error('lookup must not run'); };
  assert.deepEqual(await resolvePublicAddress('127.0.0.1', never), { ok: false, error: 'address_not_allowed' });
  assert.deepEqual(await resolvePublicAddress('8.8.8.8', never), { ok: true, address: '8.8.8.8', family: 4 });
});

test('one delivery: a signed POST to the address that was checked, never resolved again', async () => {
  const log = [];
  const row = event(7, { attempt: 3 });
  const nowMs = 1_800_000_000_500;
  const out = await deliverPartnerWebhook(row, { signingKey: KEY, nowMs, deps: { lookup: PUBLIC_LOOKUP, request: fakeRequest(() => ({ status: 204 }), log) } });
  assert.deepEqual(out, { delivered: true, statusCode: 204, error: null });
  assert.equal(log.length, 1);
  const { options, body } = log[0];
  assert.deepEqual([options.method, options.host, options.servername, options.port, options.path, options.agent, options.timeout],
    ['POST', 'hooks.partner.example', 'hooks.partner.example', 443, '/checksops?source=1', false, PARTNER_WEBHOOK_REQUEST_TIMEOUT_MS]);
  assert.equal(body, buildPartnerWebhookBody(row));
  const secret = connectionSigningSecret(KEY, CONN_A, 1);
  assert.deepEqual(options.headers, {
    'Content-Type': 'application/json',
    'User-Agent': 'ChecksOps-Webhooks/1',
    'ChecksOps-Signature': signPartnerWebhook(secret, 1_800_000_000, body),
    'ChecksOps-Event-Id': row.event_id,
    'ChecksOps-Event-Type': 'check.created',
    'ChecksOps-Delivery-Attempt': '3',
    Host: 'hooks.partner.example',
    'Content-Length': Buffer.byteLength(body),
  });
  // The socket goes to the checked address whatever DNS says later.
  const pinned = await new Promise((resolve) => options.lookup('hooks.partner.example', {}, (error, address, family) => resolve([error, address, family])));
  assert.deepEqual(pinned, [null, PUBLIC_IP, 4]);
  const pinnedAll = await new Promise((resolve) => options.lookup('hooks.partner.example', { all: true }, (error, list) => resolve([error, list])));
  assert.deepEqual(pinnedAll, [null, [{ address: PUBLIC_IP, family: 4 }]]);
});

test('one delivery: anything but 2xx is not delivered, a redirect is not followed, and nothing is sent to an address that is not allowed', async () => {
  const run = (row, script, lookup = PUBLIC_LOOKUP, extra = {}) => {
    const log = [];
    return deliverPartnerWebhook(row, { signingKey: KEY, deps: { lookup, request: fakeRequest(script, log) }, ...extra }).then((out) => ({ out, sent: log.length }));
  };
  assert.deepEqual(await run(event(1), () => ({ status: 500 })), { out: { delivered: false, statusCode: 500, error: 'http_500' }, sent: 1 });
  assert.deepEqual(await run(event(1), () => ({ status: 302 })), { out: { delivered: false, statusCode: 302, error: 'http_302' }, sent: 1 });
  assert.deepEqual(await run(event(1), () => ({ status: 410 })), { out: { delivered: false, statusCode: 410, error: 'http_410' }, sent: 1 });
  assert.deepEqual(await run(event(1), () => ({ error: 'ECONNREFUSED' })), { out: { delivered: false, statusCode: null, error: 'network_econnrefused' }, sent: 1 });
  assert.deepEqual(await run(event(1), () => ({ hang: true }), PUBLIC_LOOKUP, { timeoutMs: 20 }), { out: { delivered: false, statusCode: null, error: 'timeout' }, sent: 1 });
  const inner = lookupOf({ 'hooks.partner.example': ['10.1.2.3'] });
  assert.deepEqual(await run(event(1), () => ({ status: 200 }), inner), { out: { delivered: false, statusCode: null, error: 'address_not_allowed' }, sent: 0 });
  assert.deepEqual(await run(event(1, { webhook_url: 'https://169.254.169.254/latest/meta-data/' }), () => ({ status: 200 })), { out: { delivered: false, statusCode: null, error: 'address_not_allowed' }, sent: 0 });
  assert.deepEqual(await run(event(1, { webhook_url: 'http://hooks.partner.example/x' }), () => ({ status: 200 })), { out: { delivered: false, statusCode: null, error: 'address_invalid' }, sent: 0 });
  assert.deepEqual(await run(event(1, { webhook_url: 'https://gone.example/x' }), () => ({ status: 200 })), { out: { delivered: false, statusCode: null, error: 'dns_failed' }, sent: 0 });
  assert.deepEqual(await run(event(1, { webhook_secret_version: 0 }), () => ({ status: 200 })), { out: { delivered: false, statusCode: null, error: 'signing_failed' }, sent: 0 });
});

test('one run: every claimed event is sent and finished; outcomes are counted; no address, secret or signature in the result', async () => {
  const rows = [
    event(1),
    event(2, { connection_id: CONN_B, webhook_url: 'https://other.partner.example/hook', webhook_secret_version: 3 }),
    event(3, { webhook_url: 'https://hooks.partner.example/fail' }),
    event(4, { webhook_url: 'https://hooks.partner.example/last', attempt: 8 }),
    event(5, { webhook_url: 'https://10.0.0.9/inner' }),
  ];
  const client = fakeClient(rows, { attemptsLeft: (id) => id !== rows[3].event_id });
  const log = [];
  const request = fakeRequest((options) => (options.path === '/fail' ? { status: 503 } : options.path === '/last' ? { status: 500 } : { status: 200 }), log);
  const result = await runPartnerWebhookSend({ client, signingKey: KEY, deps: { lookup: PUBLIC_LOOKUP, request } });
  assert.deepEqual(result, {
    ok: true, statusCode: 200, job: 'partner-webhook-send',
    claimed: 5, delivered: 2, retry: 2, failed: 1, hooksClaimed: 0,
    outcomes: { delivered: 2, http_503: 1, http_500: 1, address_not_allowed: 1 },
    stopped: null, queueTouched: true,
  });
  assert.deepEqual(client.calls.claims, [PARTNER_WEBHOOK_BATCH]);
  assert.deepEqual(client.calls.finish, [
    { id: rows[0].event_id, delivered: true, statusCode: 200, error: null },
    { id: rows[1].event_id, delivered: true, statusCode: 200, error: null },
    { id: rows[2].event_id, delivered: false, statusCode: 503, error: 'http_503' },
    { id: rows[3].event_id, delivered: false, statusCode: 500, error: 'http_500' },
    { id: rows[4].event_id, delivered: false, statusCode: null, error: 'address_not_allowed' },
  ]);
  assert.equal(log.length, 4);
  // Each connection is signed with its own secret and version.
  const second = log.find((entry) => entry.options.host === 'other.partner.example');
  const stamp = second.options.headers['ChecksOps-Signature'].match(/^t=(\d+),v1=[0-9a-f]{64}$/)[1];
  assert.equal(second.options.headers['ChecksOps-Signature'], signPartnerWebhook(connectionSigningSecret(KEY, CONN_B, 3), stamp, second.body));
  const text = JSON.stringify(result);
  for (const secret of ['partner.example', 'whsec_', KEY, 'v1=', '10.0.0.9']) assert.equal(text.includes(secret), false, secret);
});

test('one run: claims a batch at a time, stops claiming at the deadline, and never claims an event it does not send', async () => {
  const rows = Array.from({ length: 23 }, (_, i) => event(i + 1));
  const request = fakeRequest(() => ({ status: 200 }));
  const all = fakeClient(rows);
  const full = await runPartnerWebhookSend({ client: all, signingKey: KEY, deps: { lookup: PUBLIC_LOOKUP, request } });
  assert.deepEqual([full.claimed, full.delivered, full.stopped], [23, 23, null]);
  assert.deepEqual(all.calls.claims, [10, 10, 10]);
  assert.equal(all.calls.finish.length, 23);

  // The clock passes the deadline after the first batch: the second is never claimed.
  let clock = 0;
  const late = fakeClient(rows);
  const stopped = await runPartnerWebhookSend({ client: late, signingKey: KEY, deps: { lookup: PUBLIC_LOOKUP, request, now: () => { clock += PARTNER_WEBHOOK_DEADLINE_MS / 4; return clock; } } });
  assert.equal(stopped.stopped, 'deadline');
  assert.equal(stopped.claimed, late.calls.finish.length);
  assert.ok(stopped.claimed >= 10 && stopped.claimed < 23, String(stopped.claimed));

  // limit caps the run; an empty queue is left untouched.
  const capped = fakeClient(rows);
  const few = await runPartnerWebhookSend({ client: capped, signingKey: KEY, limit: 12, deps: { lookup: PUBLIC_LOOKUP, request } });
  assert.deepEqual([few.claimed, capped.calls.claims], [12, [10, 2]]);
  const empty = fakeClient([]);
  const none = await runPartnerWebhookSend({ client: empty, signingKey: KEY, deps: { lookup: PUBLIC_LOOKUP, request } });
  assert.deepEqual([none.claimed, none.queueTouched, empty.calls.finish.length], [0, false, 0]);
  assert.ok(PARTNER_WEBHOOK_DEADLINE_MS + PARTNER_WEBHOOK_REQUEST_TIMEOUT_MS < 29000, 'a run ends inside the API Lambda\'s 29 seconds');
});

const alert = (n, extra = {}) => event(n, { delivery_id: `d2090000-0000-4000-8000-${String(n).padStart(12, '0')}`, webhook_url: 'https://other.partner.example/zap', ...extra });

test('alerts (SQL 209): sent like events, finished by delivery id, a 410 counted as failed; without SQL 209 the queue is never asked', async () => {
  const alerts = [alert(1), alert(1, { delivery_id: alert(2).delivery_id, webhook_url: 'https://hooks.partner.example/gone' }), alert(3, { webhook_url: 'https://10.0.0.9/inner' })];
  const client = fakeClient([event(1)], { alerts });
  const log = [];
  const request = fakeRequest((options) => ({ status: options.path === '/gone' ? 410 : 200 }), log);
  const result = await runPartnerWebhookSend({ client, signingKey: KEY, deps: { lookup: PUBLIC_LOOKUP, request } });
  assert.deepEqual(result, {
    ok: true, statusCode: 200, job: 'partner-webhook-send',
    claimed: 4, delivered: 2, retry: 1, failed: 1, hooksClaimed: 3,
    outcomes: { delivered: 2, http_410: 1, address_not_allowed: 1 },
    stopped: null, queueTouched: true,
  });
  assert.deepEqual(client.calls.alertFinish, [
    { id: alerts[0].delivery_id, delivered: true, statusCode: 200, error: null },
    { id: alerts[1].delivery_id, delivered: false, statusCode: 410, error: 'http_410' },
    { id: alerts[2].delivery_id, delivered: false, statusCode: null, error: 'address_not_allowed' },
  ]);
  // The alert carries the event's own id and the key's signature; its delivery id stays inside.
  const sent = log.find((entry) => entry.options.path === '/zap');
  assert.equal(sent.options.headers['ChecksOps-Event-Id'], alerts[0].event_id);
  const stamp = sent.options.headers['ChecksOps-Signature'].match(/^t=(\d+),/)[1];
  assert.equal(sent.options.headers['ChecksOps-Signature'], signPartnerWebhook(connectionSigningSecret(KEY, CONN_A, alerts[0].webhook_secret_version), stamp, sent.body));
  assert.equal(sent.body, buildPartnerWebhookBody(alerts[0]));
  assert.equal(JSON.stringify(result).includes('partner.example'), false);

  const before = fakeClient([event(1)]);
  assert.equal((await runPartnerWebhookSend({ client: before, signingKey: KEY, deps: { lookup: PUBLIC_LOOKUP, request } })).ok, true);
  assert.equal(before.calls.queries.includes(PARTNER_HOOK_CLAIM_SQL), false);
});

test('alerts and events take turns, share the limit and the deadline, and an alert queue error does not stop the events', async () => {
  const events = Array.from({ length: 23 }, (_, i) => event(i + 1));
  const alerts = Array.from({ length: 23 }, (_, i) => alert(i + 1));
  const request = fakeRequest(() => ({ status: 200 }));
  const both = fakeClient(events, { alerts });
  const full = await runPartnerWebhookSend({ client: both, signingKey: KEY, deps: { lookup: PUBLIC_LOOKUP, request } });
  assert.deepEqual([full.claimed, full.hooksClaimed, full.delivered], [46, 23, 46]);
  assert.deepEqual(both.calls.order, ['events', 'alerts', 'events', 'alerts', 'events', 'alerts']);

  const capped = fakeClient(events, { alerts });
  const few = await runPartnerWebhookSend({ client: capped, signingKey: KEY, limit: 12, deps: { lookup: PUBLIC_LOOKUP, request } });
  assert.deepEqual([few.claimed, capped.calls.claims, capped.calls.alertClaims], [12, [10], [2]]);

  let clock = 0;
  const late = fakeClient(events, { alerts });
  const stopped = await runPartnerWebhookSend({ client: late, signingKey: KEY, deps: { lookup: PUBLIC_LOOKUP, request, now: () => { clock += PARTNER_WEBHOOK_DEADLINE_MS / 20; return clock; } } });
  assert.equal(stopped.stopped, 'deadline');
  assert.equal(stopped.claimed, late.calls.finish.length + late.calls.alertFinish.length);
  assert.ok(stopped.hooksClaimed >= 10 && stopped.claimed < 46, JSON.stringify(stopped));

  const broken = fakeClient(events, { alerts, alertError: new Error('permission denied password=hunter2') });
  const partial = await runPartnerWebhookSend({ client: broken, signingKey: KEY, deps: { lookup: PUBLIC_LOOKUP, request } });
  assert.deepEqual([partial.ok, partial.statusCode, partial.error, partial.claimed, partial.delivered, partial.hooksClaimed], [false, 503, 'partner_hook_send_failed', 23, 23, 0]);
  assert.equal(JSON.stringify(partial).includes('hunter2'), false);
});

test('the job is off unless enabled and configured: it then claims nothing', async () => {
  const client = fakeClient([event(1)]);
  const deps = { createClient: () => client, getSecretString: async () => SECRET, lookup: PUBLIC_LOOKUP, request: fakeRequest(() => ({ status: 200 })) };
  const off = await withEnv({ AWS_PARTNER_WEBHOOK_SENDER_ENABLED: undefined, AWS_PARTNER_WEBHOOK_ENVIRONMENT: 'staging' }, () => handlePartnerWebhookSendJob(schedulerEvent(), deps));
  assert.deepEqual([off.ok, off.statusCode, off.error, off.queueTouched], [false, 403, 'partner_webhook_sender_disabled', false]);
  const noEnv = await withEnv({ AWS_PARTNER_WEBHOOK_SENDER_ENABLED: 'true', AWS_PARTNER_WEBHOOK_ENVIRONMENT: 'elsewhere' }, () => handlePartnerWebhookSendJob(schedulerEvent(), deps));
  assert.deepEqual([noEnv.statusCode, noEnv.error, noEnv.queueTouched], [503, 'partner_webhook_sender_not_configured', false]);
  const on = { AWS_PARTNER_WEBHOOK_SENDER_ENABLED: 'true', AWS_PARTNER_WEBHOOK_ENVIRONMENT: 'staging' };
  const badSecret = await withEnv(on, () => handlePartnerWebhookSendJob(schedulerEvent(), { ...deps, getSecretString: async () => '{"signing_key":"short"}' }));
  assert.deepEqual([badSecret.statusCode, badSecret.error, badSecret.secretId, badSecret.queueTouched], [503, 'partner_webhook_secret_malformed', 'checksops/staging/partner-webhook-signing', false]);
  const noSecret = await withEnv(on, () => handlePartnerWebhookSendJob(schedulerEvent(), { ...deps, getSecretString: async () => { throw new Error('ResourceNotFoundException'); } }));
  assert.deepEqual([noSecret.statusCode, noSecret.error, noSecret.queueTouched], [503, 'partner_webhook_secret_unavailable', false]);
  assert.equal(client.calls.queries.length, 0);

  let asked = null;
  const sent = await withEnv(on, () => handlePartnerWebhookSendJob(schedulerEvent({ limit: 3 }), { ...deps, getSecretString: async (id) => { asked = id; return SECRET; } }));
  assert.deepEqual([sent.ok, sent.statusCode, sent.claimed, sent.delivered], [true, 200, 1, 1]);
  assert.equal(asked, 'checksops/staging/partner-webhook-signing');
  assert.deepEqual(client.calls.claims, [3]);

  const broken = await withEnv(on, () => handlePartnerWebhookSendJob(schedulerEvent(), { ...deps, createClient: () => ({ async query() { throw new Error('connection refused to 10.0.0.1 password=hunter2'); } }) }));
  assert.deepEqual([broken.ok, broken.statusCode, broken.error], [false, 503, 'partner_webhook_send_failed']);
});

test('the sender matches SQL 187, and only index.mjs routes the job, to the scheduler\'s own invocation', () => {
  const sql = read('aws/workflows/sql/187_partner_api_connections.sql');
  assert.ok(sql.includes('event_id uuid, sequence bigint, connection_id uuid, event_type text, payload jsonb, created_at timestamptz,\n  webhook_url text, webhook_secret_version integer, attempt integer'));
  assert.ok(sql.includes('aws_partner_api_event_finish(_id uuid, _delivered boolean, _status_code integer, _error text)'));
  for (const column of ['event_id', 'sequence', 'connection_id', 'event_type', 'payload', 'created_at', 'webhook_url', 'webhook_secret_version', 'attempt']) {
    assert.ok(PARTNER_WEBHOOK_CLAIM_SQL.includes(column), column);
  }
  const sql209 = read('aws/workflows/sql/209_partner_company_hooks.sql');
  assert.ok(sql209.includes('delivery_id uuid, event_id uuid, sequence bigint, connection_id uuid, event_type text, payload jsonb,\n  created_at timestamptz, webhook_url text, webhook_secret_version integer, attempt integer'));
  assert.ok(sql209.includes('aws_partner_api_hook_delivery_finish(_id uuid, _delivered boolean, _status_code integer, _error text)'));
  assert.equal(PARTNER_HOOK_CLAIM_SQL, PARTNER_WEBHOOK_CLAIM_SQL.replace('SELECT ', 'SELECT delivery_id, ').replace('events_claim', 'hook_deliveries_claim'));
  const source = read('aws/functions/api/partner-webhook-sender.mjs');
  assert.equal(/console\.(log|error|warn)/.test(source), false);
  assert.equal(/rejectUnauthorized|NODE_TLS_REJECT_UNAUTHORIZED/.test(source), false);
  // index.mjs routes it before /scheduled* goes to scheduled.mjs, and only when the event is the scheduler's own.
  const index = read('aws/functions/api/index.mjs');
  const hook = index.indexOf("if (path === '/scheduled/partner-webhook-send')");
  assert.ok(hook > 0 && hook < index.indexOf("if (path.startsWith('/scheduled'))"));
  assert.match(index.slice(hook, hook + 500), /if \(isPartnerWebhookSendInvocation\(event\)\) \{\n\s+const sent = await handlePartnerWebhookSendJob\(event\);/);
  for (const router of ['aws/functions/api/scheduled.mjs', 'aws/functions/api/app-services.mjs']) {
    assert.equal(read(router).includes('partner-webhook-send'), false, router);
  }
  // The route is planning only: the manifest records main's bytes and the bytes production has, and authorizes nothing.
  const manifest = JSON.parse(read('aws/tests/fixtures/partner-webhook-sender-route-manifest-2026-12-09.json'));
  assert.equal(manifest.deploy_authorized, false);
  assert.deepEqual(Object.keys(manifest.members), ['index.mjs']);
  // index.mjs moved on with the Bedrock test route plan (2026-12-14, planning only): main's bytes are that plan's accepted
  // bytes, and it starts from the bytes this manifest accepted.
  const onMain = crypto.createHash('sha256').update(fs.readFileSync(path.join(ROOT, 'aws/functions/api/index.mjs'))).digest('hex');
  const bedrock = JSON.parse(read('aws/tests/fixtures/bedrock-test-route-manifest-2026-12-14.json'));
  // And again with the endorsement reminders route plan (2026-12-14, planning only), newer still.
  const reminders = JSON.parse(read('aws/tests/fixtures/endorsement-reminders-route-manifest-2026-12-14.json'));
  // And again with the auto-deposit dry run route plan (2026-12-15, planning only), newer still.
  const dryRun = JSON.parse(read('aws/tests/fixtures/auto-deposit-dry-run-route-manifest-2026-12-15.json'));
  // And again with the auto-payout dry run route plan (2026-12-15, planning only), newer still.
  const payoutDryRun = JSON.parse(read('aws/tests/fixtures/auto-payout-dry-run-route-manifest-2026-12-15.json'));
  // And again with the automatic check deposit job route plan (2026-12-15, planning only), newer still.
  const autoDeposit = JSON.parse(read('aws/tests/fixtures/auto-deposit-route-manifest-2026-12-15.json'));
  // And again with the automatic payout job route plan (2026-12-15, planning only), newer still.
  const autoPayout = JSON.parse(read('aws/tests/fixtures/auto-payout-route-manifest-2026-12-15.json'));
  // And again with the Bedrock removal plan (2026-12-16, planning only), newer still.
  const bedrockRemoval = JSON.parse(read('aws/tests/fixtures/bedrock-removal-manifest-2026-12-16.json'));
  // And again with the wallet top-up route plan (2026-12-17, planning only), newer still.
  const walletTopup = JSON.parse(read('aws/tests/fixtures/wallet-topup-route-manifest-2026-12-17.json'));
  // And again with the ClaimTitan notes route plan (2026-12-20, planning only), the newest.
  const ctNotes = JSON.parse(read('aws/tests/fixtures/claimtitan-notes-route-manifest-2026-12-20.json'));
  assert.equal(ctNotes.members['index.mjs'].accepted_sha256, onMain);
  assert.equal(ctNotes.members['index.mjs'].previous_manifest, 'aws/tests/fixtures/wallet-topup-route-manifest-2026-12-17.json');
  assert.equal(walletTopup.members['index.mjs'].accepted_sha256, ctNotes.members['index.mjs'].live_sha256);
  assert.equal(walletTopup.members['index.mjs'].previous_manifest, 'aws/tests/fixtures/bedrock-removal-manifest-2026-12-16.json');
  assert.equal(bedrockRemoval.members['index.mjs'].accepted_sha256, walletTopup.members['index.mjs'].live_sha256);
  assert.equal(bedrockRemoval.members['index.mjs'].previous_manifest, 'aws/tests/fixtures/auto-payout-route-manifest-2026-12-15.json');
  assert.equal(autoPayout.members['index.mjs'].accepted_sha256, bedrockRemoval.members['index.mjs'].live_sha256);
  assert.equal(autoDeposit.members['index.mjs'].accepted_sha256, autoPayout.members['index.mjs'].live_sha256);
  assert.equal(payoutDryRun.members['index.mjs'].accepted_sha256, autoDeposit.members['index.mjs'].live_sha256);
  assert.equal(dryRun.members['index.mjs'].accepted_sha256, payoutDryRun.members['index.mjs'].live_sha256);
  assert.equal(reminders.members['index.mjs'].accepted_sha256, dryRun.members['index.mjs'].live_sha256);
  assert.equal(bedrock.members['index.mjs'].accepted_sha256, reminders.members['index.mjs'].live_sha256);
  assert.equal(bedrock.members['index.mjs'].previous_manifest, 'aws/tests/fixtures/partner-webhook-sender-route-manifest-2026-12-09.json');
  assert.equal(manifest.members['index.mjs'].accepted_sha256, bedrock.members['index.mjs'].live_sha256);
  const plan = JSON.parse(read('ops/deployment-guard/lambda-rebuild-plan.json'));
  const twelfth = plan.environments.production.history.find((section) => section.applied?.run_id === '47216240312');
  assert.equal(manifest.members['index.mjs'].live_sha256, twelfth.members['index.mjs'].accepted_sha256);
  assert.ok(JSON.parse(read('ops/deployment-guard/production-api-overlay-plan.json')).do_not_overlay.includes('index.mjs'));
});

test('the partner document describes the request the sender makes', () => {
  const doc = read('docs/PARTNER_API.md');
  for (const text of [
    'ChecksOps-Signature: t=', 'ChecksOps-Event-Id', 'ChecksOps-Event-Type', 'ChecksOps-Delivery-Attempt', 'User-Agent: ChecksOps-Webhooks/1',
    '`<t>.<raw request body>`', '`whsec_`', 'within 8 seconds', '1, 5 and\n30 minutes, then 2, 6, 12 and 24 hours: 8 attempts', 'Redirects are not followed',
    'on in staging and production', 'runs in staging and in production', 'about once a minute',
  ]) assert.ok(doc.includes(text), text);
  // Staging and production each run the sender on a one-minute schedule (ops/partner-webhook-send-schedule.md).
  assert.match(read('aws/staging/partner-webhook-send-schedule.yaml'), /rate\(1 minute\)/);
  assert.match(read('aws/production/partner-webhook-send-schedule.yaml'), /rate\(1 minute\)/);
  assert.doesNotMatch(doc, /not switched on in production|provided at go-live/);
  assert.ok(doc.includes('| Production | `https://checksops.com/prep` |'));
  assert.doesNotMatch(doc, /not running in any environment/);
  assert.equal(PARTNER_WEBHOOK_REQUEST_TIMEOUT_MS, 8000);
  // The document's verification recipe accepts what the sender signs.
  const secret = connectionSigningSecret(KEY, CONN_A, 1);
  const rawBody = buildPartnerWebhookBody(event(42));
  const header = signPartnerWebhook(secret, 1_796_817_600, rawBody);
  const [t, v1] = header.split(',').map((part) => part.split('=')[1]);
  const expected = crypto.createHmac('sha256', secret).update(`${t}.${rawBody}`).digest('hex');
  assert.equal(v1.length === expected.length && crypto.timingSafeEqual(Buffer.from(v1), Buffer.from(expected)), true);
});

test('the staging schedule (aws/staging/partner-webhook-send-schedule.yaml) sends an event the sender accepts', () => {
  const template = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'staging/partner-webhook-send-schedule.yaml'), 'utf8');
  const event = JSON.parse(template.match(/^\s+Input: '(\{.*\})'$/m)[1]);
  assert.equal(isPartnerWebhookSendInvocation(event), true);
  assert.deepEqual(event, { checksops_scheduler: 'eventbridge-scheduler', job: 'partner-webhook-send', rawPath: '/scheduled/partner-webhook-send' });
});
