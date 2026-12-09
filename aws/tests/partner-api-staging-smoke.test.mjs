// The partner API staging smoke (owner 2026-12-09): the script's checks, against a stand-in for the API.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { inflateSync } from 'node:zlib';

import { KEY_RE, READ_RESULTS, STAGING_BASE, SmokeFailure, runSmoke, testImage } from '../../scripts/partner-api-staging-smoke.mjs';
import { PARTNER_API_IMAGE_TYPES, PARTNER_API_KEY_RE, matchPartnerApiRoute, parseCreateRequest } from '../functions/api/partner-api.mjs';
import { generatePartnerKey } from '../functions/api/partner-connections.mjs';

const read = (path) => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8');
const KEY = generatePartnerKey().apiKey;
const CHECK_ID = '0b8f6c1e-1111-4111-8111-111111111111';
const UPLOAD = 'https://files.example.invalid/put?signature=abc';

/** A stand-in that answers as docs/PARTNER_API.md says, with switches for what can go wrong. */
const fakeApi = (overrides = {}) => {
  const calls = [];
  let filed = null;
  const json = (status, body) => ({ status, json: async () => body });
  const fetchImpl = async (url, options = {}) => {
    const method = options.method || 'GET';
    calls.push({ url, method, headers: options.headers || {}, body: options.body });
    if (url === UPLOAD) return { status: overrides.putStatus ?? 200, json: async () => { throw new Error('no body'); } };
    assert.ok(url.startsWith(`${STAGING_BASE}/partner/v1/`), url);
    assert.equal(options.headers.authorization, `Bearer ${KEY}`);
    const { pathname, searchParams } = new URL(url);
    const path = pathname.replace('/staging', '');
    const route = matchPartnerApiRoute(path, method);
    if (overrides.authStatus) return json(overrides.authStatus, { ok: false, error: 'invalid_key' });
    if (route.name === 'list_events') {
      const after = Number(searchParams.get('after') || 0);
      const events = filed && after >= 7 && !overrides.noEvent
        ? [{ id: 'e1', sequence: 8, type: 'check.created', payload: { type: 'check.created', check: { id: CHECK_ID } } }]
        : [];
      return json(200, { ok: true, events, last_sequence: events.length ? 8 : Math.max(after, 7) });
    }
    if (route.name === 'create') {
      const parsed = parseCreateRequest({ headers: options.headers, body: options.body });
      assert.equal(parsed.error, undefined);
      const body = JSON.parse(options.body);
      const check = { id: CHECK_ID, external_claim_id: body.external_claim_id, read_status: 'pending', status: 'uploaded', stage: 'review' };
      const uploads = { front: { method: 'PUT', url: UPLOAD, headers: { 'content-type': 'image/png' }, size: body.front.size, expires_in_seconds: 900 } };
      if (filed) return json(200, { ok: true, replayed: overrides.noReplay ? false : true, check, uploads });
      filed = body;
      return json(201, { ok: true, replayed: false, check, uploads });
    }
    const check = { id: CHECK_ID, external_claim_id: filed?.external_claim_id, read_status: 'failed', status: 'uploaded', stage: 'review' };
    if (route.name === 'submit') return json(200, { ok: true, already_submitted: false, read: overrides.read ?? 'not_read', check });
    if (route.name === 'get_check') return json(200, { ok: true, check });
    if (route.name === 'list_checks') return json(200, { ok: true, checks: searchParams.get('external_claim_id') === filed?.external_claim_id ? [check] : [] });
    return json(404, { ok: false, error: 'not_found' });
  };
  return { calls, fetchImpl };
};

test('a pass makes the documented calls in order and reports the check without the key or the upload address', async () => {
  const api = fakeApi();
  const lines = [];
  const result = await runSmoke({ key: KEY, runId: '48300000000-1', fetchImpl: api.fetchImpl, log: (line) => lines.push(line) });
  assert.deepEqual(result, {
    ok: true, check_id: CHECK_ID, external_claim_id: 'SMOKE-48300000000-1', read: 'not_read',
    read_status: 'failed', status: 'uploaded', stage: 'review', event_types: ['check.created'],
  });
  assert.deepEqual(api.calls.map((call) => `${call.method} ${call.url.replace(STAGING_BASE, '').split('?')[0]}`), [
    'GET /partner/v1/events', 'POST /partner/v1/checks', 'POST /partner/v1/checks', `PUT ${UPLOAD.split('?')[0]}`,
    `POST /partner/v1/checks/${CHECK_ID}/submit`, `GET /partner/v1/checks/${CHECK_ID}`, 'GET /partner/v1/checks', 'GET /partner/v1/events',
  ]);
  // The two filing requests are the same request: same Idempotency-Key, same body.
  assert.equal(api.calls[1].headers['idempotency-key'], api.calls[2].headers['idempotency-key']);
  assert.equal(api.calls[1].body, api.calls[2].body);
  // The upload goes to storage with the given header, the exact bytes, and no key.
  const put = api.calls[3];
  assert.deepEqual(put.headers, { 'content-type': 'image/png' });
  assert.equal(put.body.length, JSON.parse(api.calls[1].body).front.size);
  // The last event read starts after the events that were already there.
  assert.ok(api.calls[7].url.endsWith('after=7'));
  const printed = `${lines.join('\n')}\n${JSON.stringify(result)}`;
  assert.equal(printed.includes(KEY), false);
  assert.equal(printed.includes('signature=abc') || printed.includes('files.example.invalid'), false);
  assert.equal(lines.length, 8);
});

test('each thing that can go wrong fails at its own step', async () => {
  const failsAt = async (overrides, step, extra = {}) => {
    const api = fakeApi(overrides);
    await assert.rejects(runSmoke({ key: KEY, runId: 'r', fetchImpl: api.fetchImpl, ...extra }),
      (error) => error instanceof SmokeFailure && error.step === step && !error.message.includes(KEY), step);
    return api.calls.length;
  };
  assert.equal(await failsAt({ authStatus: 401 }, '1 authenticate'), 1);
  assert.equal(await failsAt({ noReplay: true }, '3 replay'), 3);
  assert.equal(await failsAt({ putStatus: 403 }, '4 upload'), 4);
  assert.equal(await failsAt({ read: 'something_else' }, '5 submit'), 5);
  assert.equal(await failsAt({ noEvent: true }, '8 events'), 8);
  // Nothing is called without a partner key, or for any address other than staging's.
  assert.equal(await failsAt({}, 'setup', { key: '' }), 0);
  assert.equal(await failsAt({}, 'setup', { key: 'cops_short_key' }), 0);
  assert.equal(await failsAt({}, 'setup', { base: 'https://api.checksops.com' }), 0);
  assert.equal(await failsAt({}, 'setup', { base: `${STAGING_BASE}/../production` }), 0);
});

test('the test image is a valid PNG of a type the API accepts; the key rule is the API\'s', () => {
  const png = testImage();
  assert.deepEqual([...png.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  assert.equal(png.subarray(12, 16).toString('ascii'), 'IHDR');
  assert.equal(png.readUInt32BE(16), 320);
  assert.equal(png.readUInt32BE(20), 140);
  const idatLength = png.readUInt32BE(33);
  assert.equal(png.subarray(37, 41).toString('ascii'), 'IDAT');
  assert.equal(inflateSync(png.subarray(41, 41 + idatLength)).length, 140 * 321);
  assert.equal(png.subarray(png.length - 8, png.length - 4).toString('ascii'), 'IEND');
  assert.ok(png.length < 2000);
  assert.ok(Object.hasOwn(PARTNER_API_IMAGE_TYPES, 'image/png'));
  assert.equal(KEY_RE.source, PARTNER_API_KEY_RE.source.replace('([A-Za-z0-9]{16,40})', '[A-Za-z0-9]{16,40}').replace('([A-Za-z0-9]{32,128})', '[A-Za-z0-9]{32,128}'));
  assert.deepEqual([...READ_RESULTS], ['completed', 'processing', 'not_read']);
  assert.ok(read('docs/PARTNER_API.md').includes(STAGING_BASE));
});

test('the workflow starts by hand, from main, in the staging environment, and gives the script only the staging key', () => {
  const workflow = read('.github/workflows/partner-api-staging-smoke.yml');
  assert.match(workflow, /^on:\n  workflow_dispatch:\n\npermissions:\n  contents: read\n/m);
  for (const trigger of ['pull_request', 'push:', 'schedule', 'workflow_run']) assert.equal(workflow.includes(trigger), false, trigger);
  assert.ok(workflow.includes('environment: staging'));
  assert.ok(workflow.includes('test "$GITHUB_REF" = "refs/heads/main"'));
  assert.deepEqual([...workflow.matchAll(/\$\{\{ secrets\.([A-Z_]+) \}\}/g)].map((match) => match[1]), ['CHECKSOPS_STAGING_PARTNER_API_KEY']);
  assert.equal(workflow.includes('id-token'), false);
  assert.equal(/aws-actions|role-to-assume/.test(workflow), false);
  for (const line of workflow.split('\n').filter((entry) => entry.includes('uses:'))) assert.match(line, /@[0-9a-f]{40}$/, line);
  const install = workflow.indexOf('npm ci --prefix aws/functions/api');
  assert.ok(install > 0 && install < workflow.indexOf('node --test aws/tests/partner-api-staging-smoke.test.mjs'), 'the API dependencies are installed before the unit test that loads them');
  const script = read('scripts/partner-api-staging-smoke.mjs');
  assert.equal(/console\.(log|error)\([^)]*\bkey\b/.test(script), false);
  assert.equal(script.includes('upload.url}'), false);
});
