#!/usr/bin/env node
/**
 * Partner API staging smoke (owner 2026-12-09): one real pass through docs/PARTNER_API.md against staging,
 * with a staging partner key the owner created in Tenant Management and saved as a GitHub secret.
 *
 *   1. GET  /partner/v1/events                 the key authenticates
 *   2. POST /partner/v1/checks                 files one test check (a new Idempotency-Key per run)
 *   3. POST /partner/v1/checks (same request)  answers the same check, replayed
 *   4. PUT  the front image                    to the presigned address
 *   5. POST /partner/v1/checks/{id}/submit     the check is read (completed, processing or not_read)
 *   6. GET  /partner/v1/checks/{id}            the check is readable and carries the claim id
 *   7. GET  /partner/v1/checks?external_claim_id=  the check is listed
 *   8. GET  /partner/v1/events?after=<before>  a check.created event for the check exists
 *
 * It writes to staging only: each run leaves one test check in the key's company, with claim id
 * SMOKE-<run>. The base address is fixed; a production address is refused. The key and the upload
 * address are never printed.
 */
import { randomUUID } from 'node:crypto';
import { deflateSync } from 'node:zlib';
import { pathToFileURL } from 'node:url';

export const STAGING_BASE = 'https://psr19uhop4.execute-api.us-east-1.amazonaws.com/staging';
export const KEY_RE = /^cops_[A-Za-z0-9]{16,40}_[A-Za-z0-9]{32,128}$/;
export const READ_RESULTS = Object.freeze(['completed', 'processing', 'not_read']);

const crcTable = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();
const crc32 = (buffer) => {
  let c = 0xffffffff;
  for (const byte of buffer) c = crcTable[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};
const chunk = (type, data) => {
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const out = Buffer.alloc(8 + data.length + 4);
  out.writeUInt32BE(data.length, 0);
  body.copy(out, 4);
  out.writeUInt32BE(crc32(body), 8 + data.length);
  return out;
};

/** A small plain white PNG: a valid image that is not a check, so nothing real is ever read from it. */
export const testImage = (width = 320, height = 140) => {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8; // bit depth
  header[9] = 0; // greyscale
  const row = Buffer.alloc(1 + width, 0xff);
  row[0] = 0; // filter: none
  const pixels = Buffer.concat(Array.from({ length: height }, () => row));
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(pixels)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
};

export class SmokeFailure extends Error {
  constructor(step, detail) {
    super(`${step}: ${detail}`);
    this.name = 'SmokeFailure';
    this.step = step;
  }
}

const expect = (condition, step, detail) => {
  if (!condition) throw new SmokeFailure(step, detail);
};

/** What of an answer may be printed: never a key, never an upload address. */
const summary = (status, body) => `HTTP ${status} ${body?.error ? `error=${body.error}` : `ok=${body?.ok}`}`;

export async function runSmoke({ base = STAGING_BASE, key, runId, fetchImpl = fetch, log = () => {} }) {
  expect(base === STAGING_BASE, 'setup', 'the smoke test runs against the staging address only');
  expect(typeof key === 'string' && KEY_RE.test(key), 'setup', 'CHECKSOPS_STAGING_PARTNER_API_KEY is not set to a partner API key');
  const claimId = `SMOKE-${String(runId || randomUUID()).slice(0, 60)}`;
  const idempotencyKey = randomUUID();
  const image = testImage();
  const call = async (step, method, path, { body, headers = {} } = {}) => {
    const response = await fetchImpl(`${base}${path}`, {
      method,
      headers: { authorization: `Bearer ${key}`, ...(body ? { 'content-type': 'application/json' } : {}), ...headers },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    let json = null;
    try { json = await response.json(); } catch { /* not JSON */ }
    log(`${step}: ${method} ${path.split('?')[0]} -> ${summary(response.status, json)}`);
    return { status: response.status, json };
  };

  const before = await call('1 authenticate', 'GET', '/partner/v1/events?limit=200');
  expect(before.status === 200 && before.json?.ok === true && Array.isArray(before.json.events), '1 authenticate',
    `the key was not accepted (${summary(before.status, before.json)})`);
  // Start reading events after everything already there, so step 8 sees only this run's.
  let lastSequence = Number(before.json.last_sequence) || 0;
  for (let page = 0; page < 50 && before.json.events.length === 200; page += 1) {
    const more = await call('1 authenticate', 'GET', `/partner/v1/events?limit=200&after=${lastSequence}`);
    expect(more.status === 200 && Array.isArray(more.json?.events), '1 authenticate', 'the event list could not be read to its end');
    if (more.json.events.length === 0) break;
    lastSequence = Number(more.json.last_sequence) || lastSequence;
    if (more.json.events.length < 200) break;
  }

  const request = { external_claim_id: claimId, external_reference: 'partner-api-staging-smoke', front: { content_type: 'image/png', size: image.length } };
  const filed = await call('2 file', 'POST', '/partner/v1/checks', { body: request, headers: { 'idempotency-key': idempotencyKey } });
  expect(filed.status === 201 && filed.json?.replayed === false, '2 file', `the check was not filed (${summary(filed.status, filed.json)})`);
  const check = filed.json.check || {};
  const upload = filed.json.uploads?.front;
  expect(/^[0-9a-f-]{36}$/.test(String(check.id)), '2 file', 'the answer carries no check id');
  expect(check.external_claim_id === claimId && check.read_status === 'pending', '2 file', 'the check does not carry the claim id and a pending read');
  expect(upload?.method === 'PUT' && typeof upload.url === 'string' && upload.url.startsWith('https://') && upload.size === image.length,
    '2 file', 'the answer carries no usable front upload address');

  const replay = await call('3 replay', 'POST', '/partner/v1/checks', { body: request, headers: { 'idempotency-key': idempotencyKey } });
  expect(replay.status === 200 && replay.json?.replayed === true && replay.json.check?.id === check.id, '3 replay',
    `the repeated request did not answer the same check (${summary(replay.status, replay.json)})`);

  const put = await fetchImpl(upload.url, { method: 'PUT', headers: upload.headers || {}, body: image });
  log(`4 upload: PUT front image (${image.length} bytes) -> HTTP ${put.status}`);
  expect(put.status >= 200 && put.status < 300, '4 upload', `storage refused the image (HTTP ${put.status})`);

  const submitted = await call('5 submit', 'POST', `/partner/v1/checks/${check.id}/submit`);
  expect(submitted.status === 200 && submitted.json?.ok === true && READ_RESULTS.includes(submitted.json.read), '5 submit',
    `the check was not submitted (${summary(submitted.status, submitted.json)})`);

  const read = await call('6 read', 'GET', `/partner/v1/checks/${check.id}`);
  expect(read.status === 200 && read.json?.check?.id === check.id && read.json.check.external_claim_id === claimId, '6 read',
    `the check could not be read back (${summary(read.status, read.json)})`);

  const listed = await call('7 list', 'GET', `/partner/v1/checks?external_claim_id=${encodeURIComponent(claimId)}`);
  expect(listed.status === 200 && Array.isArray(listed.json?.checks) && listed.json.checks.length === 1 && listed.json.checks[0].id === check.id,
    '7 list', `the claim's check list is not exactly this check (${summary(listed.status, listed.json)})`);

  const events = await call('8 events', 'GET', `/partner/v1/events?limit=200&after=${lastSequence}`);
  const mine = (events.json?.events || []).filter((event) => event?.payload?.check?.id === check.id);
  expect(events.status === 200 && mine.some((event) => event.type === 'check.created'), '8 events',
    `no check.created event for the check (${summary(events.status, events.json)})`);

  return {
    ok: true,
    check_id: check.id,
    external_claim_id: claimId,
    read: submitted.json.read,
    read_status: read.json.check.read_status,
    status: read.json.check.status,
    stage: read.json.check.stage,
    event_types: mine.map((event) => event.type),
  };
}

const main = async () => {
  try {
    const result = await runSmoke({
      key: process.env.CHECKSOPS_STAGING_PARTNER_API_KEY,
      runId: process.env.GITHUB_RUN_ID ? `${process.env.GITHUB_RUN_ID}-${process.env.GITHUB_RUN_ATTEMPT || '1'}` : undefined,
      log: (line) => console.log(line),
    });
    console.log(JSON.stringify(result, null, 2));
  } catch (error) {
    console.error(error instanceof SmokeFailure ? `SMOKE FAILED at ${error.message}` : `SMOKE FAILED: ${error?.name || 'error'}`);
    process.exitCode = 1;
  }
};

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) await main();
