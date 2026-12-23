/**
 * Partner API routes (aws/functions/api/partner-api.mjs) on a recording database client that answers as SQL 187's
 * functions do. The functions themselves run on PostgreSQL 16 in aws/tests/sql187-partner-api-connections-pg.test.mjs.
 *
 *   - the key: `Authorization: Bearer cops_<key id>_<secret>`; only the key id and the secret's SHA-256 reach the database;
 *   - routing: an unknown path or method is answered before any connection is opened; app-services.mjs and index.mjs
 *     reach the module without a signed-in person;
 *   - authenticate runs in its own committed transaction; invalid_key, connection_suspended and rate_limited stop there;
 *   - filing a check: the acting user is bound, the row is the one a ChecksOps upload creates, the storage rule is
 *     asked, the link is made, and only then COMMIT; presigned PUTs carry the declared type and size;
 *   - idempotency: the same key and body replay the first check; the same key with another body is refused;
 *   - submit: refuses until the images are in S3, then runs OCR as the acting user; a second submit does not read again;
 *   - reads: one check, the list, the events; a database refusal never leaks SQL;
 *   - company access and alert addresses (SQL 209): asked for only where SQL 209 is applied; without it every connection reads
 *     as before. The same calls run on PostgreSQL 16 in aws/tests/partner-api-company-hooks-pg.test.mjs.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  PARTNER_API_HOOK_EVENTS,
  PARTNER_API_IMAGE_TYPES,
  PARTNER_API_KEY_RE,
  handlePartnerApiRequest,
  isPartnerApiPath,
  matchPartnerApiRoute,
  parseCreateRequest,
  parseHookRequest,
  partnerKeyFromEvent,
} from '../functions/api/partner-api.mjs';
import { handleAppServiceRequest } from '../functions/api/app-services.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '../..');
const TENANT = '11111111-1111-4111-8111-111111111111';
const USER = '22222222-2222-4222-8222-222222222222';
const CONNECTION = '33333333-3333-4333-8333-333333333333';
const CHECK = '44444444-4444-4444-8444-444444444444';
const KEY_ID = 'AbCdEfGhIjKlMnOp1234';
const SECRET = 'S'.repeat(48);
const KEY = `cops_${KEY_ID}_${SECRET}`;
const SECRET_HASH = createHash('sha256').update(SECRET, 'utf8').digest('hex');

process.env.FILES_BUCKET = process.env.FILES_BUCKET || 'test-files-bucket';

const AUTH_OK = { ok: true, connection_id: CONNECTION, tenant_id: TENANT, acting_user_id: USER, partner: 'ClaimTitan', webhook_configured: false };
const SNAPSHOT = { id: CHECK, external_claim_id: 'CT-1001', external_reference: null, status: 'uploaded', stage: 'review', read_status: 'pending' };

/** A client that records every statement and answers by the first matching needle. */
const recordingDb = (handlers = {}) => {
  const calls = [];
  let ended = 0;
  return {
    calls,
    get ended() { return ended; },
    texts: () => calls.map((c) => c.text.replace(/\s+/g, ' ').trim()),
    async query(sql, params) {
      const text = String(sql);
      calls.push({ text, params });
      for (const [needle, reply] of Object.entries(handlers)) {
        if (text.includes(needle)) return typeof reply === 'function' ? reply(text, params) : reply;
      }
      return { rows: [], rowCount: 0 };
    },
    async end() { ended += 1; },
  };
};

const result = (value) => ({ rows: [{ result: value }], rowCount: 1 });

const event = ({ key = KEY, body, headers = {}, query } = {}) => ({
  headers: { ...(key ? { Authorization: `Bearer ${key}` } : {}), ...headers },
  body: body === undefined ? undefined : JSON.stringify(body),
  queryStringParameters: query,
  requestContext: { requestId: 'req-1' },
});

const CREATE_BODY = { external_claim_id: 'CT-1001', front: { content_type: 'image/jpeg', size: 120000 } };
const createEvent = (extra = {}) => event({ body: CREATE_BODY, headers: { 'Idempotency-Key': 'idem-1' }, ...extra });

const createDeps = (db, extra = {}) => ({
  connect: async () => db,
  forceWrites: true,
  newId: () => CHECK,
  authorizeStorageWritePath: async () => ({ ok: true }),
  getSignedUrl: async (_s3, command, options) => `https://s3.test/${command.input.Key}?len=${command.input.ContentLength}&exp=${options.expiresIn}`,
  ...extra,
});

const createHandlers = (extra = {}) => ({
  aws_partner_api_authenticate: result(AUTH_OK),
  aws_partner_api_find_request: result({ found: false }),
  'INSERT INTO public.check_intake_items': (_t, params) => ({
    rows: [{ id: params[0], front_image_path: params[5], back_image_path: params[6], ocr_status: 'pending' }], rowCount: 1,
  }),
  aws_partner_api_link_check: result({ ok: true, link_id: 'link', check_id: CHECK, check: SNAPSHOT }),
  ...extra,
});

test('key: only cops_<key id>_<secret> is a partner key; the database gets the key id and the SHA-256 of the secret', () => {
  assert.deepEqual(partnerKeyFromEvent(event()), { keyId: KEY_ID, keyHash: SECRET_HASH });
  assert.deepEqual(partnerKeyFromEvent({ headers: { authorization: `bearer ${KEY}` } }), { keyId: KEY_ID, keyHash: SECRET_HASH });
  for (const bad of [null, '', 'eyJhbGciOi.a.b', `cops_short_${SECRET}`, `cops_${KEY_ID}_short`, `cops_${KEY_ID}_${SECRET}!`, `xops_${KEY_ID}_${SECRET}`]) {
    assert.equal(partnerKeyFromEvent(event({ key: bad })), null, String(bad));
  }
  assert.equal(partnerKeyFromEvent({ headers: { Authorization: KEY } }), null, 'no Bearer');
  // The key id is the shape SQL 187 stores (16 to 40 letters and digits).
  assert.match(PARTNER_API_KEY_RE.source, /\[A-Za-z0-9\]\{16,40\}/);
});

test('routing: paths and methods are decided before any key is read or connection opened', async () => {
  assert.equal(isPartnerApiPath('/partner/v1/checks'), true);
  for (const other of ['/partner', '/partner/v2/checks', '/partners/v1/checks', '/functions/v1/partner-api', '/workflow/checks']) {
    assert.equal(isPartnerApiPath(other), false, other);
  }
  assert.deepEqual(matchPartnerApiRoute('/partner/v1/checks', 'POST'), { name: 'create' });
  assert.deepEqual(matchPartnerApiRoute('/partner/v1/checks', 'GET'), { name: 'list_checks' });
  assert.deepEqual(matchPartnerApiRoute('/partner/v1/events', 'GET'), { name: 'list_events' });
  assert.deepEqual(matchPartnerApiRoute(`/partner/v1/checks/${CHECK.toUpperCase()}`, 'GET'), { name: 'get_check', checkId: CHECK });
  assert.deepEqual(matchPartnerApiRoute(`/partner/v1/checks/${CHECK}/submit`, 'POST'), { name: 'submit', checkId: CHECK });
  assert.equal(matchPartnerApiRoute('/partner/v1/checks/not-a-uuid', 'GET').name, 'not_found');
  assert.equal(matchPartnerApiRoute('/partner/v1/connections', 'GET').name, 'not_found');
  assert.equal(matchPartnerApiRoute('/partner/v1/checks', 'DELETE').name, 'method_not_allowed');
  assert.equal(matchPartnerApiRoute(`/partner/v1/checks/${CHECK}/submit`, 'GET').name, 'method_not_allowed');

  let opened = 0;
  const deps = { connect: async () => { opened += 1; return recordingDb(); } };
  assert.equal(await handlePartnerApiRequest(event(), '/workflow/checks', 'POST', deps), null);
  assert.equal((await handlePartnerApiRequest(event(), '/partner/v1/nothing', 'GET', deps)).statusCode, 404);
  assert.equal((await handlePartnerApiRequest(event(), '/partner/v1/events', 'POST', deps)).statusCode, 405);
  assert.equal(opened, 0);
});

test('wiring: app-services.mjs hands /partner/v1/* to the module first; index.mjs reaches app-services for it; neither asks for a signed-in person', async () => {
  // A path the module refuses without a connection proves the hand-over (no database is reachable in this test).
  const viaRouter = await handleAppServiceRequest(event(), '/partner/v1/nothing', 'GET');
  assert.deepEqual([viaRouter.statusCode, viaRouter.error], [404, 'not_found']);
  assert.equal(await handleAppServiceRequest(event(), '/functions/v1/partner-api', 'POST'), null);
  const router = fs.readFileSync(path.join(ROOT, 'aws/functions/api/app-services.mjs'), 'utf8');
  const body = router.slice(router.indexOf('export const handleAppServiceRequest'));
  assert.ok(body.indexOf('if (isPartnerApiPath(path)) return handlePartnerApiRequest(event, path, method);') < body.indexOf('functionNameFromPath(path)'));
  // index.mjs is not changed (it is never overlaid in production): its catch-all order already reaches app-services.
  const index = fs.readFileSync(path.join(ROOT, 'aws/functions/api/index.mjs'), 'utf8');
  assert.ok(index.includes('const appService = await handleAppServiceRequest(event, path, method);'));
  assert.equal(index.includes('partner-api'), false);
  const source = fs.readFileSync(path.join(ROOT, 'aws/functions/api/partner-api.mjs'), 'utf8');
  for (const signedIn of ['withIdentity(', 'withIdentityWrite(', 'verifyCognitoIdToken', 'resolveClaims']) {
    assert.equal(source.includes(signedIn), false, signedIn);
  }
});

test('authenticate: its own committed transaction first; a bad key, a suspended connection and a rate limit stop there', async () => {
  // No partner key (none, or a signed-in person's token): answered without opening a connection.
  let opened = 0;
  for (const key of [null, 'eyJhbGciOiJSUzI1NiJ9.e30.sig']) {
    const missing = await handlePartnerApiRequest(event({ key }), '/partner/v1/events', 'GET', { connect: async () => { opened += 1; return recordingDb(); } });
    assert.deepEqual([missing.statusCode, missing.error], [401, 'invalid_key']);
  }
  assert.equal(opened, 0);

  for (const [answer, status, code] of [
    [{ ok: false, error: 'invalid_key' }, 401, 'invalid_key'],
    [{ ok: false, error: 'connection_suspended' }, 403, 'connection_suspended'],
    [{ ok: false, error: 'rate_limited', retry_after_seconds: 17 }, 429, 'rate_limited'],
    [{ ok: false, error: 'something_new' }, 401, 'invalid_key'],
    [null, 401, 'invalid_key'],
  ]) {
    const db = recordingDb({ aws_partner_api_authenticate: result(answer) });
    const out = await handlePartnerApiRequest(event(), '/partner/v1/events', 'GET', { connect: async () => db });
    assert.deepEqual([out.ok, out.statusCode, out.error], [false, status, code]);
    if (code === 'rate_limited') assert.equal(out.retry_after_seconds, 17);
    // BEGIN, read-write, authenticate, COMMIT: the request is counted even though nothing else runs.
    assert.deepEqual(db.texts(), ['BEGIN', 'SET TRANSACTION READ WRITE', 'SELECT public.aws_partner_api_authenticate($1::text, $2::text) AS result', 'COMMIT']);
    assert.deepEqual(db.calls[2].params, [KEY_ID, SECRET_HASH]);
    assert.equal(db.ended, 1);
  }
});

test('file a check: bound to the acting user, the ChecksOps upload row, storage rule, link, then COMMIT; presigned PUTs signed with type and size', async () => {
  const db = recordingDb(createHandlers());
  const asked = [];
  const out = await handlePartnerApiRequest(
    event({ body: { ...CREATE_BODY, external_reference: ' draft 2 ', back: { content_type: 'image/png', size: 90000 } }, headers: { 'idempotency-key': 'idem-1' } }),
    '/partner/v1/checks', 'POST',
    createDeps(db, { authorizeStorageWritePath: async (_c, bucket, rel, user) => { asked.push([bucket, rel, user]); return { ok: true }; } }),
  );
  assert.deepEqual([out.ok, out.statusCode, out.replayed], [true, 201, false]);
  assert.deepEqual(out.check, SNAPSHOT);
  const texts = db.texts();
  // The work transaction opens after authenticate's COMMIT and binds the acting user before anything is read.
  assert.deepEqual(texts.slice(0, 8), [
    'BEGIN', 'SET TRANSACTION READ WRITE', 'SELECT public.aws_partner_api_authenticate($1::text, $2::text) AS result', 'COMMIT',
    'BEGIN', 'SET TRANSACTION READ WRITE', 'SELECT set_config($1, $2, true)', 'SELECT set_config($1, $2, true)',
  ]);
  assert.deepEqual(db.calls[6].params, ['request.app_user_id', USER]);
  assert.deepEqual(db.calls[7].params, ['request.jwt.claim.email', '']);
  const insert = db.calls.find((c) => c.text.includes('INSERT INTO public.check_intake_items'));
  assert.deepEqual(insert.params, [CHECK, TENANT, USER, 'uploaded', 'review', `checks/${CHECK}/partner_front.jpg`, `checks/${CHECK}/partner_back.png`]);
  assert.match(insert.text, /'pending'/);
  assert.deepEqual(asked, [['claim-files', `checks/${CHECK}/partner_front.jpg`, USER], ['claim-files', `checks/${CHECK}/partner_back.png`, USER]]);
  const audit = db.calls.find((c) => c.text.includes('INSERT INTO public.check_audit_log'));
  assert.deepEqual(audit.params.slice(0, 4), [CHECK, TENANT, USER, 'Check filed through the partner API (ClaimTitan).']);
  assert.deepEqual(JSON.parse(audit.params[4]), {
    source: 'partner_api', partner: 'ClaimTitan', connection_id: CONNECTION, external_claim_id: 'CT-1001', external_reference: 'draft 2',
    image_prefix: `checks/${CHECK}/`, ocr_invoked: false, provider_submitted: false,
  });
  const link = db.calls.find((c) => c.text.includes('aws_partner_api_link_check'));
  const requestHash = createHash('sha256').update(JSON.stringify({
    external_claim_id: 'CT-1001', external_reference: 'draft 2', front: { content_type: 'image/jpeg', size: 120000 }, back: { content_type: 'image/png', size: 90000 },
  }), 'utf8').digest('hex');
  assert.deepEqual(link.params, [CONNECTION, CHECK, 'CT-1001', 'draft 2', 'idem-1', requestHash]);
  // Order: row, audit, link, COMMIT last; nothing after it.
  const order = ['INSERT INTO public.check_intake_items', 'INSERT INTO public.check_audit_log', 'aws_partner_api_link_check'].map((n) => db.calls.findIndex((c) => c.text.includes(n)));
  assert.deepEqual(order, [...order].sort((a, b) => a - b));
  assert.equal(texts.at(-1), 'COMMIT');
  assert.equal(texts.filter((t) => t === 'COMMIT').length, 2);
  assert.match(out.uploads.front.url, new RegExp(`claim-files/checks/${CHECK}/partner_front\\.jpg\\?len=120000&exp=900$`));
  assert.deepEqual({ ...out.uploads.front, url: null }, { method: 'PUT', url: null, headers: { 'content-type': 'image/jpeg' }, size: 120000, expires_in_seconds: 900 });
  assert.match(out.uploads.back.url, new RegExp(`claim-files/checks/${CHECK}/partner_back\\.png\\?len=90000&exp=900$`));
  // The secret is in no statement and no answer.
  assert.equal(JSON.stringify(db.calls).includes(SECRET), false);
  assert.equal(JSON.stringify(out).includes(SECRET), false);
  assert.equal(db.ended, 1);
});

test('file a check: every refusal before the row leaves nothing committed', async () => {
  const refused = async (ev, extraDeps = {}, handlers = createHandlers()) => {
    const db = recordingDb(handlers);
    const out = await handlePartnerApiRequest(ev, '/partner/v1/checks', 'POST', createDeps(db, extraDeps));
    // Only authenticate's COMMIT.
    assert.equal(db.texts().filter((t) => t === 'COMMIT').length, 1, out.error);
    assert.equal(db.calls.some((c) => c.text.includes('aws_partner_api_link_check')) && out.error !== 'not_filed' && out.error !== 'uploads_unavailable', false, out.error);
    return out;
  };
  const cases = [
    [event({ body: CREATE_BODY }), 400, 'invalid_idempotency_key'],
    [event({ body: CREATE_BODY, headers: { 'Idempotency-Key': 'x'.repeat(201) } }), 400, 'invalid_idempotency_key'],
    [createEvent({ body: { front: CREATE_BODY.front } }), 400, 'invalid_field'],
    [createEvent({ body: { external_claim_id: 'x'.repeat(201), front: CREATE_BODY.front } }), 400, 'invalid_field'],
    [createEvent({ body: { external_claim_id: 'CT-1' } }), 400, 'invalid_field'],
    [createEvent({ body: { external_claim_id: 'CT-1', front: { content_type: 'image/gif', size: 10 } } }), 415, 'unsupported_type'],
    [createEvent({ body: { external_claim_id: 'CT-1', front: { content_type: 'image/svg+xml', size: 10 } } }), 415, 'unsupported_type'],
    [createEvent({ body: { external_claim_id: 'CT-1', front: { content_type: 'image/jpeg', size: 0 } } }), 400, 'invalid_field'],
    [createEvent({ body: { external_claim_id: 'CT-1', front: { content_type: 'image/jpeg', size: '100' } } }), 400, 'invalid_field'],
    [createEvent({ body: { external_claim_id: 'CT-1', front: { content_type: 'image/jpeg', size: 25 * 1024 * 1024 + 1 } } }), 413, 'file_too_large'],
    [createEvent({ body: { external_claim_id: 'CT-1', front: CREATE_BODY.front, back: 'yes' } }), 400, 'invalid_field'],
    [createEvent({ body: { external_claim_id: 'CT-1', front: CREATE_BODY.front, external_reference: 7 } }), 400, 'invalid_field'],
  ];
  for (const [ev, status, code] of cases) {
    const out = await refused(ev);
    assert.deepEqual([out.statusCode, out.error], [status, code]);
  }
  const notJson = await refused({ ...createEvent(), body: '[1,2]' });
  assert.deepEqual([notJson.statusCode, notJson.error], [400, 'invalid_json']);
  // The write switches of the environment apply to a partner as to a person.
  const saved = [process.env.AWS_APPLICATION_WORKFLOW_WRITES_ENABLED, process.env.AWS_STORAGE_WRITES_ENABLED, process.env.AWS_WRITES_ENABLED];
  try {
    delete process.env.AWS_APPLICATION_WORKFLOW_WRITES_ENABLED;
    const off = await refused(createEvent(), { forceWrites: false });
    assert.deepEqual([off.statusCode, off.error], [503, 'uploads_unavailable']);
    process.env.AWS_APPLICATION_WORKFLOW_WRITES_ENABLED = 'true';
    process.env.AWS_STORAGE_WRITES_ENABLED = 'false';
    assert.equal((await refused(createEvent(), { forceWrites: false })).error, 'uploads_unavailable');
  } finally {
    for (const [name, value] of [['AWS_APPLICATION_WORKFLOW_WRITES_ENABLED', saved[0]], ['AWS_STORAGE_WRITES_ENABLED', saved[1]], ['AWS_WRITES_ENABLED', saved[2]]]) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
  }
  // Row level security returned no row; the storage rule said no; the link did not answer ok: all rolled back.
  const noRow = await refused(createEvent(), {}, createHandlers({ 'INSERT INTO public.check_intake_items': { rows: [], rowCount: 0 } }));
  assert.deepEqual([noRow.statusCode, noRow.error], [403, 'not_authorized']);
  const noStorage = await refused(createEvent(), { authorizeStorageWritePath: async () => ({ ok: false, statusCode: 403, error: 'rls_denied' }) });
  assert.deepEqual([noStorage.statusCode, noStorage.error], [403, 'not_authorized']);
  const noLink = await refused(createEvent(), {}, createHandlers({ aws_partner_api_link_check: result(null) }));
  assert.deepEqual([noLink.statusCode, noLink.error], [503, 'not_filed']);
  const savedBucket = process.env.FILES_BUCKET;
  try {
    process.env.FILES_BUCKET = '';
    const noBucket = await refused(createEvent());
    assert.deepEqual([noBucket.statusCode, noBucket.error], [503, 'uploads_unavailable']);
  } finally {
    process.env.FILES_BUCKET = savedBucket;
  }
});

test('idempotency: the same key and body replay the first check with fresh upload addresses; another body under the key is refused', async () => {
  const parsed = parseCreateRequest(createEvent());
  const stored = { id: CHECK, front_image_path: `checks/${CHECK}/partner_front.jpg`, back_image_path: null, ocr_status: 'pending' };
  const replayDb = recordingDb(createHandlers({
    aws_partner_api_find_request: result({ found: true, check_id: CHECK, request_hash: parsed.requestHash, check: SNAPSHOT }),
    'FROM public.check_intake_items WHERE id': { rows: [stored], rowCount: 1 },
  }));
  const replay = await handlePartnerApiRequest(createEvent(), '/partner/v1/checks', 'POST', createDeps(replayDb));
  assert.deepEqual([replay.statusCode, replay.replayed], [200, true]);
  assert.deepEqual(replay.check, SNAPSHOT);
  assert.match(replay.uploads.front.url, new RegExp(`checks/${CHECK}/partner_front\\.jpg\\?len=120000`));
  assert.equal(replayDb.calls.some((c) => c.text.includes('INSERT INTO')), false);
  assert.equal(replayDb.texts().at(-1), 'ROLLBACK');
  assert.deepEqual(replayDb.calls.find((c) => c.text.includes('aws_partner_api_find_request')).params, [CONNECTION, 'idem-1']);

  // Once the check has been read there is nothing to upload again.
  const readDb = recordingDb(createHandlers({
    aws_partner_api_find_request: result({ found: true, check_id: CHECK, request_hash: parsed.requestHash, check: SNAPSHOT }),
    'FROM public.check_intake_items WHERE id': { rows: [{ ...stored, ocr_status: 'completed' }], rowCount: 1 },
  }));
  const afterRead = await handlePartnerApiRequest(createEvent(), '/partner/v1/checks', 'POST', createDeps(readDb));
  assert.deepEqual([afterRead.statusCode, afterRead.replayed, afterRead.uploads], [200, true, undefined]);

  const otherDb = recordingDb(createHandlers({
    aws_partner_api_find_request: result({ found: true, check_id: CHECK, request_hash: 'a'.repeat(64), check: SNAPSHOT }),
  }));
  const other = await handlePartnerApiRequest(createEvent(), '/partner/v1/checks', 'POST', createDeps(otherDb));
  assert.deepEqual([other.statusCode, other.error], [409, 'idempotency_key_reused']);
  assert.equal(otherDb.calls.some((c) => c.text.includes('INSERT INTO')), false);

  // Two requests racing on one key: the unique index refuses the second link (23505) and nothing of it is kept.
  const raceDb = recordingDb(createHandlers({
    aws_partner_api_link_check: () => { throw Object.assign(new Error('duplicate key value violates unique constraint "x"'), { code: '23505' }); },
  }));
  const race = await handlePartnerApiRequest(createEvent(), '/partner/v1/checks', 'POST', createDeps(raceDb));
  assert.deepEqual([race.statusCode, race.error], [409, 'conflict']);
  assert.equal(raceDb.texts().at(-1), 'ROLLBACK');
  assert.equal(JSON.stringify(race).includes('unique constraint'), false);
  // The hash covers the normalized request, not its spelling.
  const spaced = parseCreateRequest(event({ body: { front: { size: 120000, content_type: 'IMAGE/JPEG' }, external_claim_id: ' CT-1001 ' }, headers: { 'Idempotency-Key': 'idem-1' } }));
  assert.equal(spaced.requestHash, parsed.requestHash);
  assert.notEqual(parseCreateRequest(createEvent({ body: { ...CREATE_BODY, front: { content_type: 'image/jpeg', size: 120001 } } })).requestHash, parsed.requestHash);
  assert.deepEqual(Object.keys(PARTNER_API_IMAGE_TYPES), ['image/jpeg', 'image/png', 'image/webp', 'image/heic', 'image/heif', 'application/pdf']);
});

test('submit: refuses until the images are in S3, then reads the check as the acting user; a second submit does not read again', async () => {
  const paths = { id: CHECK, front_image_path: `checks/${CHECK}/partner_front.jpg`, back_image_path: `checks/${CHECK}/partner_back.png`, ocr_status: 'pending' };
  const handlers = (row = paths, snapshot = SNAPSHOT) => ({
    aws_partner_api_authenticate: result(AUTH_OK),
    aws_partner_api_get_check: result(snapshot),
    'FROM public.check_intake_items WHERE id': { rows: [row], rowCount: 1 },
  });
  const route = `/partner/v1/checks/${CHECK}/submit`;

  let ocrRuns = 0;
  const missingDb = recordingDb(handlers());
  const missing = await handlePartnerApiRequest(event(), route, 'POST', {
    connect: async () => missingDb, objectExists: async (key) => key.endsWith('partner_front.jpg'), runOcr: async () => { ocrRuns += 1; },
  });
  assert.deepEqual([missing.statusCode, missing.error, missing.missing], [409, 'images_missing', ['back']]);
  assert.equal(ocrRuns, 0);

  const mainDb = recordingDb(handlers());
  const ocrDb = recordingDb();
  const clients = [mainDb, ocrDb];
  const seen = [];
  const out = await handlePartnerApiRequest(event(), route, 'POST', {
    connect: async () => clients.shift(),
    objectExists: async (key) => { seen.push(key); return true; },
    runOcr: async (ocrEvent, injected) => injected.withIdentity(ocrEvent, async ({ client, mapping, body }) => {
      assert.equal(client, ocrDb);
      assert.deepEqual([mapping.application_user_id, body.check_id], [USER, CHECK]);
      return { ok: true, ocr_success: true };
    }),
  });
  assert.deepEqual([out.statusCode, out.already_submitted, out.read], [200, false, 'completed']);
  assert.deepEqual(out.check, SNAPSHOT);
  assert.equal(seen.length, 2);
  for (const key of seen) assert.match(key, new RegExp(`claim-files/checks/${CHECK}/partner_(front\\.jpg|back\\.png)$`));
  // OCR ran in its own committed transaction as the acting user.
  assert.deepEqual(ocrDb.texts(), ['BEGIN', 'SET TRANSACTION READ WRITE', 'SELECT set_config($1, $2, true)', 'SELECT set_config($1, $2, true)', 'COMMIT']);
  assert.deepEqual(ocrDb.calls[2].params, ['request.app_user_id', USER]);
  // The partner's own client committed only authenticate.
  assert.equal(mainDb.texts().filter((t) => t === 'COMMIT').length, 1);

  const slowDb = recordingDb(handlers());
  const slow = await handlePartnerApiRequest(event(), route, 'POST', {
    connect: async () => (slowDb.used ? recordingDb() : Object.assign(slowDb, { used: true })),
    objectExists: async () => true, ocrWaitMs: 5,
    runOcr: () => new Promise((resolve) => { setTimeout(() => resolve({ ocr_success: true }), 40); }),
  });
  assert.deepEqual([slow.statusCode, slow.read], [200, 'processing']);
  await new Promise((resolve) => { setTimeout(resolve, 60); });

  const failedDb = recordingDb(handlers());
  const failed = await handlePartnerApiRequest(event(), route, 'POST', {
    connect: async () => (failedDb.used ? recordingDb() : Object.assign(failedDb, { used: true })),
    objectExists: async () => true, runOcr: async () => { throw new Error('textract down'); },
  });
  assert.deepEqual([failed.statusCode, failed.read], [200, 'not_read']);

  const doneDb = recordingDb(handlers({ ...paths, ocr_status: 'completed' }, { ...SNAPSHOT, read_status: 'completed' }));
  const again = await handlePartnerApiRequest(event(), route, 'POST', {
    connect: async () => doneDb, objectExists: async () => { throw new Error('not asked'); }, runOcr: async () => { ocrRuns += 1; },
  });
  assert.deepEqual([again.statusCode, again.already_submitted, again.read], [200, true, 'completed']);
  assert.equal(ocrRuns, 0);

  const foreignDb = recordingDb({ aws_partner_api_authenticate: result(AUTH_OK), aws_partner_api_get_check: result(null) });
  const foreign = await handlePartnerApiRequest(event(), route, 'POST', { connect: async () => foreignDb, runOcr: async () => { ocrRuns += 1; } });
  assert.deepEqual([foreign.statusCode, foreign.error], [404, 'check_not_found']);
  assert.equal(ocrRuns, 0);
});

test('reads: one check, the list and the events run as the acting user and commit nothing but authenticate', async () => {
  const run = async (route, ev, handlers) => {
    const db = recordingDb({ aws_partner_api_authenticate: result(AUTH_OK), ...handlers });
    const out = await handlePartnerApiRequest(ev, route, 'GET', { connect: async () => db });
    assert.equal(db.texts().filter((t) => t === 'COMMIT').length, 1);
    assert.equal(db.ended, 1);
    return { db, out };
  };
  const one = await run(`/partner/v1/checks/${CHECK}`, event(), { aws_partner_api_get_check: result(SNAPSHOT) });
  assert.deepEqual([one.out.statusCode, one.out.check], [200, SNAPSHOT]);
  assert.deepEqual(one.db.calls.find((c) => c.text.includes('aws_partner_api_get_check')).params, [CONNECTION, CHECK]);
  assert.deepEqual(one.db.calls[6].params, ['request.app_user_id', USER]);
  const none = await run(`/partner/v1/checks/${CHECK}`, event(), { aws_partner_api_get_check: result(null) });
  assert.deepEqual([none.out.statusCode, none.out.error], [404, 'check_not_found']);

  const list = await run('/partner/v1/checks', event({ query: { external_claim_id: ' CT-1001 ', limit: '25' } }), { aws_partner_api_list_checks: result([SNAPSHOT]) });
  assert.deepEqual([list.out.statusCode, list.out.checks], [200, [SNAPSHOT]]);
  assert.deepEqual(list.db.calls.find((c) => c.text.includes('aws_partner_api_list_checks')).params, [CONNECTION, 'CT-1001', 25]);
  const all = await run('/partner/v1/checks', event(), { aws_partner_api_list_checks: result(null) });
  assert.deepEqual(all.out.checks, []);
  assert.deepEqual(all.db.calls.find((c) => c.text.includes('aws_partner_api_list_checks')).params, [CONNECTION, null, null]);
  assert.equal((await run('/partner/v1/checks', event({ query: { limit: 'ten' } }), {})).out.error, 'invalid_field');

  const events = [{ id: 'e1', sequence: 41, type: 'check.created' }, { id: 'e2', sequence: 42, type: 'check.read' }];
  const page = await run('/partner/v1/events', event({ query: { after: '40', limit: '2' } }), { aws_partner_api_list_events: result(events) });
  assert.deepEqual([page.out.statusCode, page.out.events, page.out.last_sequence], [200, events, 42]);
  assert.deepEqual(page.db.calls.find((c) => c.text.includes('aws_partner_api_list_events')).params, [CONNECTION, 40, 2]);
  const empty = await run('/partner/v1/events', event({ query: { after: '42' } }), { aws_partner_api_list_events: result([]) });
  assert.deepEqual([empty.out.events, empty.out.last_sequence], [[], 42]);
  assert.equal((await run('/partner/v1/events', event({ query: { after: '-1' } }), {})).out.error, 'invalid_field');
});

test('me: names the company of the key as the acting user, commits nothing but authenticate, and gives nothing to a bad key', async () => {
  assert.deepEqual(matchPartnerApiRoute('/partner/v1/me', 'GET'), { name: 'get_me' });
  assert.equal(matchPartnerApiRoute('/partner/v1/me', 'POST').name, 'method_not_allowed');
  assert.equal(matchPartnerApiRoute('/partner/v1/me/x', 'GET').name, 'not_found');

  const db = recordingDb({
    aws_partner_api_authenticate: result(AUTH_OK),
    'FROM public.tenants': { rows: [{ id: TENANT, name: 'Example Adjusting' }], rowCount: 1 },
  });
  assert.deepEqual(await handlePartnerApiRequest(event(), '/partner/v1/me', 'GET', { connect: async () => db }), {
    ok: true,
    statusCode: 200,
    connection: { id: CONNECTION, partner: 'ClaimTitan', reads: 'filed' },
    company: { id: TENANT, name: 'Example Adjusting' },
  });
  const read = db.calls.findIndex((c) => c.text.includes('FROM public.tenants'));
  assert.deepEqual(db.calls[read].params, [TENANT]);
  const bound = db.calls.findIndex((c) => c.text.includes('set_config') && c.params?.[1] === USER);
  assert.ok(bound > -1 && bound < read, 'the acting user is bound before the read');
  assert.equal(db.texts().filter((t) => t === 'COMMIT').length, 1);
  assert.equal(db.texts().at(-1), 'ROLLBACK');
  assert.equal(db.ended, 1);

  const hidden = recordingDb({ aws_partner_api_authenticate: result(AUTH_OK) });
  const unnamed = await handlePartnerApiRequest(event(), '/partner/v1/me', 'GET', { connect: async () => hidden });
  assert.deepEqual([unnamed.statusCode, unnamed.company], [200, { id: TENANT, name: null }]);

  const refused = recordingDb({ aws_partner_api_authenticate: result({ ok: false, error: 'invalid_key' }) });
  const bad = await handlePartnerApiRequest(event(), '/partner/v1/me', 'GET', { connect: async () => refused });
  assert.deepEqual([bad.statusCode, bad.error, bad.company], [401, 'invalid_key', undefined]);
  assert.equal(refused.texts().some((t) => t.includes('public.tenants')), false);
});

test('a database refusal is answered in the API\'s own words; an unexpected error says only that a retry is safe', async () => {
  const withError = async (error) => {
    const db = recordingDb({ aws_partner_api_authenticate: result(AUTH_OK), aws_partner_api_list_events: () => { throw error; } });
    const out = await handlePartnerApiRequest(event(), '/partner/v1/events', 'GET', { connect: async () => db });
    assert.equal(db.texts().at(-1), 'ROLLBACK');
    assert.equal(db.ended, 1);
    return out;
  };
  const denied = await withError(Object.assign(new Error('not_authorized'), { code: '42501' }));
  assert.deepEqual([denied.statusCode, denied.error], [403, 'not_authorized']);
  const named = await withError(Object.assign(new Error('invalid_external_claim_id'), { code: '22023' }));
  assert.deepEqual([named.statusCode, named.error], [400, 'invalid_external_claim_id']);
  const gone = await withError(Object.assign(new Error('check_not_found'), { code: 'P0002' }));
  assert.deepEqual([gone.statusCode, gone.error], [404, 'check_not_found']);
  const original = console.error;
  const logged = [];
  console.error = (line) => { logged.push(String(line)); };
  try {
    const broken = await withError(Object.assign(new Error('relation "public.partner_api_events" does not exist'), { code: '42P01' }));
    assert.deepEqual([broken.statusCode, broken.error], [503, 'unavailable']);
    assert.equal(JSON.stringify(broken).includes('partner_api_events'), false);
    assert.equal(logged.length, 1);
    assert.deepEqual(JSON.parse(logged[0]), { event: 'partner_api_error', route: 'list_events', code: '42P01', requestId: 'req-1' });
  } finally {
    console.error = original;
  }
  const unreachable = await handlePartnerApiRequest(event(), '/partner/v1/events', 'GET', { connect: async () => { throw new Error('ECONNREFUSED 10.0.0.1'); } }).catch((e) => e);
  assert.deepEqual([unreachable.statusCode, unreachable.error], [503, 'unavailable']);
});

const INSTALLED = { rows: [{ installed: true }], rowCount: 1 };
const COMPANY = { to_regprocedure: INSTALLED, aws_partner_api_has_company_scope: result(true) };
const call = async (method, route, ev, handlers = {}) => {
  // The longer needle first: to_regprocedure names aws_partner_api_has_company_scope too.
  const db = recordingDb({ aws_partner_api_authenticate: result(AUTH_OK), ...handlers });
  const out = await handlePartnerApiRequest(ev, route, method, { connect: async () => db });
  assert.equal(db.ended, 1);
  return { db, out, asked: (name) => db.calls.filter((c) => c.text.includes(name)) };
};

test('company access: read only where SQL 209 is applied and the connection has it; otherwise exactly the checks it filed', async () => {
  const OTHER = { ...SNAPSHOT, external_claim_id: null };
  // Not applied (production today): the function is looked for and never called, and the reads are SQL 187's.
  const without = await call('GET', '/partner/v1/checks', event(), { aws_partner_api_list_checks: result([SNAPSHOT]) });
  assert.deepEqual(without.out.checks, [SNAPSHOT]);
  assert.equal(without.asked('SELECT public.aws_partner_api_has_company_scope').length, 0);
  assert.equal(without.asked('company_list_checks').length, 0);
  // Applied, but this connection has no company access.
  const filed = await call('GET', '/partner/v1/checks', event(), { to_regprocedure: INSTALLED, aws_partner_api_has_company_scope: result(false), aws_partner_api_list_checks: result([SNAPSHOT]) });
  assert.deepEqual(filed.out.checks, [SNAPSHOT]);
  assert.equal(filed.asked('company_list_checks').length, 0);
  // With it: the company's checks, by claim number when asked.
  const all = await call('GET', '/partner/v1/checks', event({ query: { claim_number: ' CLM-9 ', limit: '5' } }), { ...COMPANY, aws_partner_api_company_list_checks: result([OTHER]) });
  assert.deepEqual([all.out.statusCode, all.out.checks], [200, [OTHER]]);
  assert.deepEqual(all.asked('company_list_checks')[0].params, [CONNECTION, 'CLM-9', 5]);
  // external_claim_id is the partner's own id: always SQL 187's list, and access is not even asked.
  const own = await call('GET', '/partner/v1/checks', event({ query: { external_claim_id: 'CT-1001' } }), { ...COMPANY, 'public.aws_partner_api_list_checks': result([SNAPSHOT]) });
  assert.deepEqual(own.out.checks, [SNAPSHOT]);
  assert.equal(own.asked('company').length, 0);
  // claim_number without access is refused, and never both filters.
  const refused = await call('GET', '/partner/v1/checks', event({ query: { claim_number: 'CLM-9' } }));
  assert.deepEqual([refused.out.statusCode, refused.out.error], [403, 'company_access_required']);
  const both = await call('GET', '/partner/v1/checks', event({ query: { claim_number: 'a', external_claim_id: 'b' } }), COMPANY);
  assert.deepEqual([both.out.statusCode, both.out.field], [400, 'claim_number']);

  // One check: its own is answered by SQL 187 alone; another of the company's only with access.
  const mine = await call('GET', `/partner/v1/checks/${CHECK}`, event(), { ...COMPANY, 'public.aws_partner_api_get_check': result(SNAPSHOT) });
  assert.deepEqual(mine.out.check, SNAPSHOT);
  assert.equal(mine.asked('company').length, 0);
  const theirs = await call('GET', `/partner/v1/checks/${CHECK}`, event(), { ...COMPANY, 'public.aws_partner_api_get_check': result(null), aws_partner_api_company_get_check: result(OTHER) });
  assert.deepEqual([theirs.out.statusCode, theirs.out.check], [200, OTHER]);
  const none = await call('GET', `/partner/v1/checks/${CHECK}`, event(), { to_regprocedure: INSTALLED, aws_partner_api_has_company_scope: result(false) });
  assert.deepEqual([none.out.statusCode, none.out.error, none.asked('company_get_check').length], [404, 'check_not_found', 0]);
  // The key test says which it is; every read rolls back.
  const me = await call('GET', '/partner/v1/me', event(), COMPANY);
  assert.equal(me.out.connection.reads, 'company');
  for (const { db } of [without, all, theirs, me]) assert.equal(db.texts().at(-1), 'ROLLBACK');
});

test('hooks: routes, the address and event type checked before the database, one committed call as the acting user', async () => {
  const HOOK = '55555555-5555-4555-8555-555555555555';
  assert.deepEqual(matchPartnerApiRoute('/partner/v1/hooks', 'POST'), { name: 'add_hook' });
  assert.deepEqual(matchPartnerApiRoute(`/partner/v1/hooks/${HOOK}`, 'DELETE'), { name: 'remove_hook', hookId: HOOK });
  assert.equal(matchPartnerApiRoute('/partner/v1/hooks', 'GET').name, 'method_not_allowed');
  assert.equal(matchPartnerApiRoute(`/partner/v1/hooks/${HOOK}`, 'POST').name, 'method_not_allowed');
  assert.equal(matchPartnerApiRoute('/partner/v1/hooks/x', 'DELETE').name, 'not_found');
  // The event types are SQL 209's.
  const sql = fs.readFileSync(path.join(ROOT, 'aws/workflows/sql/209_partner_company_hooks.sql'), 'utf8');
  assert.ok(sql.includes(`_event_type NOT IN (${PARTNER_API_HOOK_EVENTS.map((t) => `'${t}'`).join(', ')})`));

  const url = 'https://hooks.zapier.example/abc?x=1';
  assert.deepEqual(parseHookRequest(event({ body: { url: ` ${url} `, event_type: 'check.read' } })), { url, eventType: 'check.read' });
  for (const [body, field] of [
    [{}, 'url'], [{ url: 'http://a.example/', event_type: 'check.read' }, 'url'], [{ url: 'https://u:p@a.example/', event_type: 'check.read' }, 'url'],
    [{ url: 'https://a.example/a b', event_type: 'check.read' }, 'url'], [{ url: `https://a.example/${'x'.repeat(2000)}`, event_type: 'check.read' }, 'url'],
    [{ url: 'not an address', event_type: 'check.read' }, 'url'], [{ url: 7, event_type: 'check.read' }, 'url'],
    [{ url, event_type: 'payment.sent' }, 'event_type'], [{ url }, 'event_type'],
  ]) {
    const { db, out } = await call('POST', '/partner/v1/hooks', event({ body }));
    assert.deepEqual([out.statusCode, out.error, out.field], [400, 'invalid_field', field], JSON.stringify(body).slice(0, 80));
    assert.equal(db.texts().some((t) => t.includes('add_hook')), false);
  }

  const added = await call('POST', '/partner/v1/hooks', event({ body: { url, event_type: 'check.read' } }), { aws_partner_api_add_hook: result({ ok: true, hook_id: HOOK, event_type: 'check.read' }) });
  assert.deepEqual(added.out, { ok: true, statusCode: 201, hook: { id: HOOK, event_type: 'check.read' } });
  assert.deepEqual(added.asked('add_hook')[0].params, [CONNECTION, url, 'check.read']);
  const removed = await call('DELETE', `/partner/v1/hooks/${HOOK}`, event(), { aws_partner_api_remove_hook: result({ ok: true, hook_id: HOOK }) });
  assert.deepEqual(removed.out, { ok: true, statusCode: 200, hook: { id: HOOK, removed: true } });
  assert.deepEqual(removed.asked('remove_hook')[0].params, [CONNECTION, HOOK]);
  for (const { db } of [added, removed]) {
    const texts = db.texts();
    assert.equal(texts.filter((t) => t === 'COMMIT').length, 2);
    assert.equal(texts.at(-1), 'COMMIT');
    const bound = db.calls.findIndex((c) => c.text.includes('set_config') && c.params?.[1] === USER);
    assert.ok(bound > -1 && bound < db.calls.findIndex((c) => c.text.includes('_hook(')));
  }
});

test('hooks: a refusal is answered in the API\'s own words and rolled back; where SQL 209 is not applied they are switched off', async () => {
  const HOOK = '55555555-5555-4555-8555-555555555555';
  const thrown = (message, code) => () => { throw Object.assign(new Error(message), { code }); };
  const body = { url: 'https://a.example/', event_type: 'check.read' };
  for (const [method, route, needle, error, expected] of [
    ['POST', '/partner/v1/hooks', 'add_hook', thrown('too_many_hooks', '22023'), [409, 'too_many_hooks']],
    ['POST', '/partner/v1/hooks', 'add_hook', thrown('function public.aws_partner_api_add_hook(uuid, text, text) does not exist', '42883'), [503, 'hooks_unavailable']],
    ['DELETE', `/partner/v1/hooks/${HOOK}`, 'remove_hook', thrown('hook_not_found', 'P0002'), [404, 'hook_not_found']],
    ['DELETE', `/partner/v1/hooks/${HOOK}`, 'remove_hook', thrown('not_authorized', '42501'), [403, 'not_authorized']],
    ['POST', '/partner/v1/hooks', 'add_hook', result(null), [503, 'unavailable']],
  ]) {
    const { db, out } = await call(method, route, event({ body }), { [needle]: error });
    assert.deepEqual([out.statusCode, out.error], expected);
    assert.equal(db.texts().at(-1), 'ROLLBACK');
    assert.equal(db.texts().filter((t) => t === 'COMMIT').length, 1);
    assert.doesNotMatch(JSON.stringify(out), /aws_partner_api/);
  }
});
