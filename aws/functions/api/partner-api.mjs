/**
 * Partner API, version 1: the routes another system (ClaimTitan first) calls for a company with an API key instead of
 * a signed-in person. The database side is SQL 187 (aws/workflows/sql/187_partner_api_connections.sql); nothing here
 * works until the platform owner has created a connection.
 *
 *   POST /partner/v1/checks              file a check: the same check_intake_items row a ChecksOps upload creates
 *                                        (status uploaded, stage review), linked to the partner's claim id, plus
 *                                        presigned S3 PUT addresses for the front and optional back image
 *   POST /partner/v1/checks/{id}/submit  the images are uploaded: read the check (OCR), as ChecksOps does after upload
 *   GET  /partner/v1/checks/{id}         one check this connection filed
 *   GET  /partner/v1/checks              the connection's checks (?external_claim_id=, ?limit=1..100)
 *   GET  /partner/v1/events              the connection's events in order (?after=<sequence>, ?limit=1..200)
 *   GET  /partner/v1/me                  the company this key works for (a connection test, e.g. for Zapier)
 *   POST /partner/v1/hooks               turn an alert on: one https address for one event type
 *   DELETE /partner/v1/hooks/{id}        turn it off
 *
 * Company access (SQL 209, aws/workflows/sql/209_partner_company_hooks.sql): the platform owner can let a connection read
 * every check of its own company, not only the ones it filed. Every other connection reads as before. Where SQL 209 is not
 * applied no connection has it, and the hook routes answer 503 hooks_unavailable; nothing else depends on it.
 *
 * Key: `Authorization: Bearer cops_<key id>_<secret>`. Only the key id and the SHA-256 of the secret reach the
 * database (aws_partner_api_authenticate, which also counts the request against the per-minute limit). Every call then
 * runs as the connection's acting user (request.app_user_id), so row level security, the storage write check and the
 * audit columns apply exactly as for that member in ChecksOps. No image passes through the Lambda.
 *
 * Reached through handleAppServiceRequest (app-services.mjs), before any signed-in route is tried.
 */
import { createHash, randomUUID } from 'node:crypto';
import pg from 'pg';
import { HeadObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { APP_USER_EMAIL_GUC, APP_USER_ID_GUC } from './cognito.mjs';
import { loadDatabaseCredentials } from './secrets.mjs';
import { buildWriteClientConfig } from './db-health.mjs';
import { MAX_UPLOAD_BYTES, normalizePath, s3KeyFor } from './storage-paths.mjs';
import { authorizeStorageWritePath } from './storage-write-auth.mjs';
import { storageWritesEnabled } from './write-allowlist.mjs';
import { applicationWorkflowWritesEnabled } from './workflow-flags.mjs';
import { INTERNAL_CREATE_STAGE, INTERNAL_CREATE_STATUS } from './workflow-transitions.mjs';

const { Client } = pg;

export const PARTNER_API_PREFIX = '/partner/v1';
export const PARTNER_API_KEY_RE = /^cops_([A-Za-z0-9]{16,40})_([A-Za-z0-9]{32,128})$/;
export const PARTNER_API_UPLOAD_EXPIRES_SECONDS = 900;
export const PARTNER_API_OCR_WAIT_MS = 18_000;
/** Check images a partner may send, and the file extension each is stored under. */
export const PARTNER_API_IMAGE_TYPES = Object.freeze({
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/heic': 'heic',
  'image/heif': 'heic',
  'application/pdf': 'pdf',
});
const TYPE_BY_EXTENSION = Object.freeze({
  jpg: 'image/jpeg', png: 'image/png', webp: 'image/webp', heic: 'image/heic', pdf: 'application/pdf',
});
const BUCKET = 'claim-files';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
/** The events a hook can be for (SQL 209 aws_partner_api_add_hook). */
export const PARTNER_API_HOOK_EVENTS = Object.freeze(['check.created', 'check.read', 'check.read_failed', 'check.status_changed']);
const HOOK_ROUTE_RE = /^\/partner\/v1\/hooks\/([^/]+)$/;
const CHECK_ROUTE_RE = /^\/partner\/v1\/checks\/([^/]+)(\/submit)?$/;

export const isPartnerApiPath = (path) => {
  const value = String(path || '');
  return value === PARTNER_API_PREFIX || value.startsWith(`${PARTNER_API_PREFIX}/`);
};

const fail = (statusCode, error, message, extra = {}) => ({ ok: false, statusCode, error, message, ...extra });

const header = (event, name) => {
  const headers = event?.headers || {};
  for (const [key, value] of Object.entries(headers)) {
    if (String(key).toLowerCase() === name) return typeof value === 'string' ? value : '';
  }
  return '';
};

/** The key id and the SHA-256 of the secret, or null when the header is not a partner key. The secret goes no further. */
export const partnerKeyFromEvent = (event) => {
  const match = header(event, 'authorization').trim().match(/^Bearer\s+(\S+)$/i);
  const key = match ? match[1].match(PARTNER_API_KEY_RE) : null;
  if (!key) return null;
  return { keyId: key[1], keyHash: createHash('sha256').update(key[2], 'utf8').digest('hex') };
};

const parseJsonBody = (event) => {
  if (!event?.body) return {};
  const raw = event.isBase64Encoded ? Buffer.from(event.body, 'base64').toString('utf8') : event.body;
  if (typeof raw !== 'string') return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
};

const imageSpec = (value, side, required) => {
  if (value === undefined || value === null) {
    return required ? { error: fail(400, 'invalid_field', `${side} is required`, { field: side }) } : { spec: null };
  }
  if (typeof value !== 'object' || Array.isArray(value)) {
    return { error: fail(400, 'invalid_field', `${side} must be an object with content_type and size`, { field: side }) };
  }
  const contentType = String(value.content_type || '').trim().toLowerCase();
  const extension = PARTNER_API_IMAGE_TYPES[contentType];
  if (!extension) {
    return {
      error: fail(415, 'unsupported_type', `${side}.content_type must be one of ${Object.keys(PARTNER_API_IMAGE_TYPES).join(', ')}`, { field: `${side}.content_type` }),
    };
  }
  const size = value.size;
  if (!Number.isInteger(size) || size < 1) {
    return { error: fail(400, 'invalid_field', `${side}.size must be the file's size in bytes`, { field: `${side}.size` }) };
  }
  if (size > MAX_UPLOAD_BYTES) {
    return {
      error: fail(413, 'file_too_large', `${side} is larger than ${MAX_UPLOAD_BYTES} bytes`, { field: `${side}.size`, max_bytes: MAX_UPLOAD_BYTES }),
    };
  }
  return { spec: { contentType: TYPE_BY_EXTENSION[extension], extension, size } };
};

/** The request a partner makes to file a check, validated and in one fixed shape (its hash is the request hash). */
export const parseCreateRequest = (event) => {
  const body = parseJsonBody(event);
  if (!body) return { error: fail(400, 'invalid_json', 'The request body must be a JSON object') };
  const idempotencyKey = header(event, 'idempotency-key').trim();
  if (idempotencyKey.length < 1 || idempotencyKey.length > 200) {
    return { error: fail(400, 'invalid_idempotency_key', 'Send an Idempotency-Key header of 1 to 200 characters', { field: 'Idempotency-Key' }) };
  }
  const claimId = typeof body.external_claim_id === 'string' ? body.external_claim_id.trim() : '';
  if (claimId.length < 1 || claimId.length > 200) {
    return { error: fail(400, 'invalid_field', 'external_claim_id is required (1 to 200 characters)', { field: 'external_claim_id' }) };
  }
  let reference = null;
  if (body.external_reference !== undefined && body.external_reference !== null) {
    if (typeof body.external_reference !== 'string' || body.external_reference.trim().length > 200) {
      return { error: fail(400, 'invalid_field', 'external_reference is text of at most 200 characters', { field: 'external_reference' }) };
    }
    reference = body.external_reference.trim() || null;
  }
  const front = imageSpec(body.front, 'front', true);
  if (front.error) return { error: front.error };
  const back = imageSpec(body.back, 'back', false);
  if (back.error) return { error: back.error };
  const request = {
    external_claim_id: claimId,
    external_reference: reference,
    front: { content_type: front.spec.contentType, size: front.spec.size },
    back: back.spec ? { content_type: back.spec.contentType, size: back.spec.size } : null,
  };
  return {
    request,
    idempotencyKey,
    requestHash: createHash('sha256').update(JSON.stringify(request), 'utf8').digest('hex'),
    front: front.spec,
    back: back.spec,
  };
};

const filesBucket = () => process.env.FILES_BUCKET || '';
const s3Region = () => process.env.AWS_REGION || process.env.AWS_DEFAULT_REGION || 'us-east-1';
const s3Client = (deps) => deps.s3 || new S3Client({ region: s3Region() });

const connectWrite = async (deps) => {
  if (deps.connect) return deps.connect();
  const credentials = await (deps.loadDatabaseCredentials || loadDatabaseCredentials)();
  const client = new Client(buildWriteClientConfig(credentials, { queryTimeoutMillis: 12000 }));
  await client.connect();
  return client;
};

const begin = async (client) => {
  await client.query('BEGIN');
  await client.query('SET TRANSACTION READ WRITE');
};

const rollback = async (client) => {
  try { await client.query('ROLLBACK'); } catch { /* ignore */ }
};

const bindActingUser = async (client, userId) => {
  await client.query('SELECT set_config($1, $2, true)', [APP_USER_ID_GUC, String(userId)]);
  await client.query('SELECT set_config($1, $2, true)', [APP_USER_EMAIL_GUC, '']);
};

const AUTH_FAILURES = Object.freeze({
  invalid_key: [401, 'The API key is missing, unknown or revoked'],
  connection_suspended: [403, 'This connection is suspended: its ChecksOps user is no longer a member of the company'],
  rate_limited: [429, 'Too many requests for this key in the current minute'],
});

/**
 * Authenticates the key in its own committed transaction, so a request that later fails still counts against the
 * per-minute limit. Answers { connection } or { error }.
 */
const authenticate = async (client, key) => {
  await begin(client);
  let answer;
  try {
    answer = (await client.query(
      'SELECT public.aws_partner_api_authenticate($1::text, $2::text) AS result',
      [key.keyId, key.keyHash],
    )).rows[0]?.result;
    await client.query('COMMIT');
  } catch (error) {
    await rollback(client);
    throw error;
  }
  if (answer?.ok === true && answer.connection_id && answer.acting_user_id && answer.tenant_id) {
    return { connection: answer };
  }
  const known = AUTH_FAILURES[answer?.error] || AUTH_FAILURES.invalid_key;
  const code = AUTH_FAILURES[answer?.error] ? answer.error : 'invalid_key';
  const extra = code === 'rate_limited' ? { retry_after_seconds: Number(answer.retry_after_seconds) || 60 } : {};
  return { error: fail(known[0], code, known[1], extra) };
};

/** A database refusal as the partner sees it. Nothing of the SQL or the schema is passed on. */
const fromDatabaseError = (error) => {
  const code = error?.code;
  const name = String(error?.message || '').match(/^[a-z_]{3,60}$/) ? String(error.message) : null;
  if (code === '42501') return fail(403, 'not_authorized', 'This connection may not do that');
  if (code === '22023') return fail(400, name || 'invalid_field', 'A field of the request was refused');
  if (code === 'P0002') return fail(404, name || 'not_found', 'Not found');
  if (code === '23505') return fail(409, 'conflict', 'The request conflicts with one already made');
  return null;
};

const imageRel = (checkId, side, extension) => `checks/${checkId}/partner_${side}.${extension}`;

const extensionOf = (rel) => {
  const match = String(rel || '').match(/\.([a-z0-9]+)$/i);
  return match ? match[1].toLowerCase() : '';
};

const presignPut = async (deps, { rel, contentType, size }) => {
  const key = s3KeyFor(BUCKET, rel);
  if (!key || !filesBucket()) return null;
  const sign = deps.getSignedUrl || getSignedUrl;
  const url = await sign(
    s3Client(deps),
    new PutObjectCommand({ Bucket: filesBucket(), Key: key, ContentType: contentType, ContentLength: size }),
    { expiresIn: PARTNER_API_UPLOAD_EXPIRES_SECONDS },
  );
  return {
    method: 'PUT',
    url,
    headers: { 'content-type': contentType },
    size,
    expires_in_seconds: PARTNER_API_UPLOAD_EXPIRES_SECONDS,
  };
};

/** Presigned PUTs for the paths stored on the check. The size is signed in: S3 refuses a body of another length. */
const uploadsFor = async (deps, row, parsed) => {
  const front = await presignPut(deps, {
    rel: row.front_image_path, contentType: parsed.front.contentType, size: parsed.front.size,
  });
  if (!front) return null;
  const uploads = { front };
  if (row.back_image_path && parsed.back) {
    uploads.back = await presignPut(deps, {
      rel: row.back_image_path, contentType: parsed.back.contentType, size: parsed.back.size,
    });
  }
  return uploads;
};

const objectExists = async (deps, rel) => {
  const key = s3KeyFor(BUCKET, normalizePath(rel, BUCKET));
  if (!key || !filesBucket()) return false;
  if (deps.objectExists) return deps.objectExists(key);
  try {
    await s3Client(deps).send(new HeadObjectCommand({ Bucket: filesBucket(), Key: key }));
    return true;
  } catch {
    return false;
  }
};

const writesDisabled = () => fail(503, 'uploads_unavailable', 'Check uploads are switched off in this environment');

const loadCheckPaths = async (client, checkId) => (await client.query(
  `SELECT id, front_image_path, back_image_path, ocr_status
     FROM public.check_intake_items WHERE id = $1::uuid LIMIT 1`,
  [checkId],
)).rows[0] || null;

const createCheck = async (event, client, connection, deps) => {
  const parsed = parseCreateRequest(event);
  if (parsed.error) return parsed.error;
  if (!(deps.forceWrites === true || (applicationWorkflowWritesEnabled() && storageWritesEnabled()))) {
    return writesDisabled();
  }

  await begin(client);
  await bindActingUser(client, connection.acting_user_id);

  // A repeated request (same Idempotency-Key, same body) answers with the check it filed the first time.
  const earlier = (await client.query(
    'SELECT public.aws_partner_api_find_request($1::uuid, $2::text) AS result',
    [connection.connection_id, parsed.idempotencyKey],
  )).rows[0]?.result;
  if (earlier?.found) {
    if (earlier.request_hash !== parsed.requestHash) {
      await rollback(client);
      return fail(409, 'idempotency_key_reused', 'This Idempotency-Key was used for a different request');
    }
    const row = await loadCheckPaths(client, earlier.check_id);
    await rollback(client);
    const uploads = row && row.ocr_status === 'pending' ? await uploadsFor(deps, row, parsed) : null;
    return { ok: true, statusCode: 200, replayed: true, check: earlier.check, ...(uploads ? { uploads } : {}) };
  }

  const checkId = (deps.newId || randomUUID)();
  const frontRel = imageRel(checkId, 'front', parsed.front.extension);
  const backRel = parsed.back ? imageRel(checkId, 'back', parsed.back.extension) : null;
  const inserted = (await client.query(
    `INSERT INTO public.check_intake_items (
       id, tenant_id, uploaded_by, status, check_stage, ocr_status,
       front_image_path, back_image_path, ocr_needs_verification
     ) VALUES (
       $1::uuid, $2::uuid, $3::uuid, $4::text, $5::check_stage, 'pending',
       $6::text, $7::text, false
     ) RETURNING id, front_image_path, back_image_path, ocr_status`,
    [checkId, connection.tenant_id, connection.acting_user_id, INTERNAL_CREATE_STATUS, INTERNAL_CREATE_STAGE, frontRel, backRel],
  )).rows[0];
  if (!inserted) {
    await rollback(client);
    return fail(403, 'not_authorized', 'This connection may not file checks for the company');
  }
  // The same storage rule a ChecksOps upload passes: a check-scoped path of a check the acting user may write.
  for (const rel of [frontRel, backRel].filter(Boolean)) {
    const allowed = await (deps.authorizeStorageWritePath || authorizeStorageWritePath)(
      client, BUCKET, rel, connection.acting_user_id,
    );
    if (!allowed.ok) {
      await rollback(client);
      return fail(403, 'not_authorized', 'This connection may not upload images for the company');
    }
  }
  await client.query(
    `INSERT INTO public.check_audit_log (
       check_id, tenant_id, actor_id, event_type, event_description, event_data
     ) VALUES ($1::uuid, $2::uuid, $3::uuid, 'aws_workflow_created', $4::text, $5::jsonb)`,
    [
      checkId,
      connection.tenant_id,
      connection.acting_user_id,
      `Check filed through the partner API (${String(connection.partner || 'partner').slice(0, 80)}).`,
      JSON.stringify({
        source: 'partner_api',
        partner: connection.partner || null,
        connection_id: connection.connection_id,
        external_claim_id: parsed.request.external_claim_id,
        external_reference: parsed.request.external_reference,
        image_prefix: `checks/${checkId}/`,
        ocr_invoked: false,
        provider_submitted: false,
      }),
    ],
  );
  const linked = (await client.query(
    `SELECT public.aws_partner_api_link_check($1::uuid, $2::uuid, $3::text, $4::text, $5::text, $6::text) AS result`,
    [
      connection.connection_id, checkId, parsed.request.external_claim_id, parsed.request.external_reference,
      parsed.idempotencyKey, parsed.requestHash,
    ],
  )).rows[0]?.result;
  if (!linked?.ok) {
    await rollback(client);
    return fail(503, 'not_filed', 'The check could not be filed');
  }
  const uploads = await uploadsFor(deps, inserted, parsed);
  if (!uploads) {
    await rollback(client);
    return fail(503, 'uploads_unavailable', 'Image storage is not configured in this environment');
  }
  await client.query('COMMIT');
  return { ok: true, statusCode: 201, replayed: false, check: linked.check, uploads };
};

const snapshotOf = async (client, connection, checkId) => (await client.query(
  'SELECT public.aws_partner_api_get_check($1::uuid, $2::uuid) AS result',
  [connection.connection_id, checkId],
)).rows[0]?.result || null;

/** Whether this connection reads every check of its company. False for all where SQL 209 is not applied. */
const hasCompanyAccess = async (client, connection) => {
  const installed = (await client.query(
    "SELECT to_regprocedure('public.aws_partner_api_has_company_scope(uuid)') IS NOT NULL AS installed",
  )).rows[0]?.installed === true;
  if (!installed) return false;
  return (await client.query(
    'SELECT public.aws_partner_api_has_company_scope($1::uuid) AS result',
    [connection.connection_id],
  )).rows[0]?.result === true;
};

const getCheck = async (client, connection, checkId) => {
  await begin(client);
  await bindActingUser(client, connection.acting_user_id);
  let check = await snapshotOf(client, connection, checkId);
  // Not one this connection filed: a connection with company access may still read it.
  if (!check && await hasCompanyAccess(client, connection)) {
    check = (await client.query(
      'SELECT public.aws_partner_api_company_get_check($1::uuid, $2::uuid) AS result',
      [connection.connection_id, checkId],
    )).rows[0]?.result || null;
  }
  await rollback(client);
  if (!check) return fail(404, 'check_not_found', 'This key can read no check with that id');
  return { ok: true, statusCode: 200, check };
};

/** OCR on the check as the acting user, on its own connection, time-boxed like the homeowner upload's. */
const runOcr = async ({ checkId, connection, deps }) => {
  const run = deps.runOcr
    || (async (event, injected) => (await import('./ocr.mjs')).handleCheckOcrIntake(event, injected));
  let client;
  const work = (async () => {
    client = await connectWrite(deps);
    await begin(client);
    await bindActingUser(client, connection.acting_user_id);
    const result = await run(
      { body: JSON.stringify({ check_id: checkId }) },
      {
        withIdentity: async (_event, fn) => fn({
          client,
          mapping: { application_user_id: String(connection.acting_user_id), email: '' },
          body: { check_id: checkId },
          spoof: {},
        }),
      },
    );
    await client.query('COMMIT');
    return result?.ocr_success === true || result?.success === true ? 'completed' : 'not_read';
  })();
  try {
    return await Promise.race([
      work,
      new Promise((resolve) => { setTimeout(() => resolve('processing'), deps.ocrWaitMs ?? PARTNER_API_OCR_WAIT_MS); }),
    ]);
  } catch {
    if (client) await rollback(client);
    return 'not_read';
  } finally {
    work.finally(async () => { if (client) { try { await client.end(); } catch { /* ignore */ } } }).catch(() => {});
  }
};

const submitCheck = async (client, connection, checkId, deps) => {
  await begin(client);
  await bindActingUser(client, connection.acting_user_id);
  const before = await snapshotOf(client, connection, checkId);
  const row = before ? await loadCheckPaths(client, checkId) : null;
  await rollback(client);
  if (!before || !row) return fail(404, 'check_not_found', 'This connection filed no check with that id');
  if (row.ocr_status !== 'pending') {
    return { ok: true, statusCode: 200, already_submitted: true, read: row.ocr_status, check: before };
  }
  const missing = [];
  if (!(await objectExists(deps, row.front_image_path))) missing.push('front');
  if (row.back_image_path && !(await objectExists(deps, row.back_image_path))) missing.push('back');
  if (missing.length) {
    return fail(409, 'images_missing', `Upload the ${missing.join(' and ')} image before submitting`, { missing });
  }
  const read = await runOcr({ checkId, connection, deps });
  await begin(client);
  await bindActingUser(client, connection.acting_user_id);
  const check = await snapshotOf(client, connection, checkId);
  await rollback(client);
  return { ok: true, statusCode: 200, already_submitted: false, read, check: check || before };
};

const intParam = (value) => {
  if (value === undefined || value === null || value === '') return { value: null };
  const text = String(value);
  if (!/^\d{1,15}$/.test(text)) return { invalid: true };
  return { value: Number(text) };
};

const listChecks = async (event, client, connection) => {
  const query = event?.queryStringParameters || {};
  const limit = intParam(query.limit);
  if (limit.invalid) return fail(400, 'invalid_field', 'limit must be a whole number', { field: 'limit' });
  const claim = typeof query.external_claim_id === 'string' ? query.external_claim_id.trim() : '';
  if (claim.length > 200) return fail(400, 'invalid_field', 'external_claim_id is at most 200 characters', { field: 'external_claim_id' });
  const claimNumber = typeof query.claim_number === 'string' ? query.claim_number.trim() : '';
  if (claimNumber.length > 200) return fail(400, 'invalid_field', 'claim_number is at most 200 characters', { field: 'claim_number' });
  if (claim && claimNumber) return fail(400, 'invalid_field', 'Send external_claim_id or claim_number, not both', { field: 'claim_number' });
  await begin(client);
  await bindActingUser(client, connection.acting_user_id);
  // external_claim_id is the partner's own id, so it only ever finds checks this connection filed.
  const wholeCompany = !claim && await hasCompanyAccess(client, connection);
  if (claimNumber && !wholeCompany) {
    await rollback(client);
    return fail(403, 'company_access_required', 'claim_number needs a key that reads the whole company; use external_claim_id');
  }
  const checks = (await client.query(
    wholeCompany
      ? 'SELECT public.aws_partner_api_company_list_checks($1::uuid, $2::text, $3::integer) AS result'
      : 'SELECT public.aws_partner_api_list_checks($1::uuid, $2::text, $3::integer) AS result',
    [connection.connection_id, (wholeCompany ? claimNumber : claim) || null, limit.value],
  )).rows[0]?.result || [];
  await rollback(client);
  return { ok: true, statusCode: 200, checks };
};

const listEvents = async (event, client, connection) => {
  const query = event?.queryStringParameters || {};
  const limit = intParam(query.limit);
  if (limit.invalid) return fail(400, 'invalid_field', 'limit must be a whole number', { field: 'limit' });
  const after = intParam(query.after);
  if (after.invalid) return fail(400, 'invalid_field', 'after must be an event sequence number', { field: 'after' });
  await begin(client);
  await bindActingUser(client, connection.acting_user_id);
  const events = (await client.query(
    'SELECT public.aws_partner_api_list_events($1::uuid, $2::bigint, $3::integer) AS result',
    [connection.connection_id, after.value, limit.value],
  )).rows[0]?.result || [];
  await rollback(client);
  const last = events.length ? events[events.length - 1].sequence : after.value || 0;
  return { ok: true, statusCode: 200, events, last_sequence: last };
};

/** The company the key works for, read as the acting user. A partner calls it to test a key and label the connection. */
const getMe = async (client, connection) => {
  await begin(client);
  await bindActingUser(client, connection.acting_user_id);
  const company = (await client.query(
    'SELECT id, name FROM public.tenants WHERE id = $1::uuid LIMIT 1',
    [connection.tenant_id],
  )).rows[0];
  const wholeCompany = await hasCompanyAccess(client, connection);
  await rollback(client);
  return {
    ok: true,
    statusCode: 200,
    connection: { id: connection.connection_id, partner: connection.partner, reads: wholeCompany ? 'company' : 'filed' },
    company: { id: connection.tenant_id, name: company?.name ?? null },
  };
};

/** The address and event type of a new hook. The sender resolves the host and refuses a private address before each send. */
export const parseHookRequest = (event) => {
  const body = parseJsonBody(event);
  if (!body) return { error: fail(400, 'invalid_json', 'The request body must be a JSON object') };
  const url = typeof body.url === 'string' ? body.url.trim() : '';
  let parsed = null;
  try { parsed = new URL(url); } catch { /* refused below */ }
  if (!parsed || !/^https:\/\/\S+$/.test(url) || url.length > 2000 || parsed.username || parsed.password) {
    return { error: fail(400, 'invalid_field', 'url must be an https:// address of at most 2000 characters, without a username or password', { field: 'url' }) };
  }
  if (!PARTNER_API_HOOK_EVENTS.includes(body.event_type)) {
    return { error: fail(400, 'invalid_field', `event_type must be one of ${PARTNER_API_HOOK_EVENTS.join(', ')}`, { field: 'event_type' }) };
  }
  return { url, eventType: body.event_type };
};

/** One SQL 209 call as the acting user, committed. A missing function is answered as switched off, not as a fault. */
const changeHook = async (client, connection, sql, params) => {
  await begin(client);
  await bindActingUser(client, connection.acting_user_id);
  try {
    const answer = (await client.query(sql, params)).rows[0]?.result;
    if (!answer?.ok) {
      await rollback(client);
      return { error: fail(503, 'unavailable', 'The request could not be completed; it is safe to retry') };
    }
    await client.query('COMMIT');
    return { answer };
  } catch (error) {
    await rollback(client);
    if (error?.code === '42883') return { error: fail(503, 'hooks_unavailable', 'Alert addresses are switched off in this environment') };
    if (error?.code === '22023' && error.message === 'too_many_hooks') {
      return { error: fail(409, 'too_many_hooks', 'This key has 50 active alert addresses, the most it can have; turn one off first') };
    }
    if (error?.code === 'P0002' && error.message === 'hook_not_found') {
      return { error: fail(404, 'hook_not_found', 'This key has no alert address with that id') };
    }
    throw error;
  }
};

const addHook = async (event, client, connection) => {
  const parsed = parseHookRequest(event);
  if (parsed.error) return parsed.error;
  const { answer, error } = await changeHook(
    client, connection,
    'SELECT public.aws_partner_api_add_hook($1::uuid, $2::text, $3::text) AS result',
    [connection.connection_id, parsed.url, parsed.eventType],
  );
  if (error) return error;
  return { ok: true, statusCode: 201, hook: { id: answer.hook_id, event_type: answer.event_type } };
};

const removeHook = async (client, connection, hookId) => {
  const { answer, error } = await changeHook(
    client, connection,
    'SELECT public.aws_partner_api_remove_hook($1::uuid, $2::uuid) AS result',
    [connection.connection_id, hookId],
  );
  if (error) return error;
  return { ok: true, statusCode: 200, hook: { id: answer.hook_id, removed: true } };
};

/** The route a method and path name, before any key is read: an unknown path is 404 whoever asks. */
export const matchPartnerApiRoute = (path, method) => {
  const upper = String(method || '').toUpperCase();
  const value = String(path || '');
  if (value === `${PARTNER_API_PREFIX}/checks`) {
    if (upper === 'POST') return { name: 'create' };
    if (upper === 'GET') return { name: 'list_checks' };
    return { name: 'method_not_allowed' };
  }
  if (value === `${PARTNER_API_PREFIX}/events`) {
    return upper === 'GET' ? { name: 'list_events' } : { name: 'method_not_allowed' };
  }
  if (value === `${PARTNER_API_PREFIX}/me`) {
    return upper === 'GET' ? { name: 'get_me' } : { name: 'method_not_allowed' };
  }
  if (value === `${PARTNER_API_PREFIX}/hooks`) {
    return upper === 'POST' ? { name: 'add_hook' } : { name: 'method_not_allowed' };
  }
  const hook = value.match(HOOK_ROUTE_RE);
  if (hook) {
    if (!UUID_RE.test(hook[1])) return { name: 'not_found' };
    return upper === 'DELETE' ? { name: 'remove_hook', hookId: hook[1].toLowerCase() } : { name: 'method_not_allowed' };
  }
  const check = value.match(CHECK_ROUTE_RE);
  if (check) {
    if (!UUID_RE.test(check[1])) return { name: 'not_found' };
    const checkId = check[1].toLowerCase();
    if (check[2]) return upper === 'POST' ? { name: 'submit', checkId } : { name: 'method_not_allowed' };
    return upper === 'GET' ? { name: 'get_check', checkId } : { name: 'method_not_allowed' };
  }
  return { name: 'not_found' };
};

export const handlePartnerApiRequest = async (event, path, method, deps = {}) => {
  if (!isPartnerApiPath(path)) return null;
  const route = matchPartnerApiRoute(path, method);
  if (route.name === 'not_found') return fail(404, 'not_found', 'No such partner API route');
  if (route.name === 'method_not_allowed') return fail(405, 'method_not_allowed', 'That method is not available on this route');

  // No partner key in the header: answered without opening a database connection.
  const key = partnerKeyFromEvent(event);
  if (!key) return fail(401, 'invalid_key', AUTH_FAILURES.invalid_key[1]);

  let client;
  try {
    client = await connectWrite(deps);
    const auth = await authenticate(client, key);
    if (auth.error) return auth.error;
    const connection = auth.connection;
    if (route.name === 'create') return await createCheck(event, client, connection, deps);
    if (route.name === 'submit') return await submitCheck(client, connection, route.checkId, deps);
    if (route.name === 'get_check') return await getCheck(client, connection, route.checkId);
    if (route.name === 'get_me') return await getMe(client, connection);
    if (route.name === 'add_hook') return await addHook(event, client, connection);
    if (route.name === 'remove_hook') return await removeHook(client, connection, route.hookId);
    if (route.name === 'list_checks') return await listChecks(event, client, connection);
    return await listEvents(event, client, connection);
  } catch (error) {
    if (client) await rollback(client);
    const known = fromDatabaseError(error);
    if (known) return known;
    console.error(JSON.stringify({
      event: 'partner_api_error',
      route: route.name,
      code: error?.code || null,
      requestId: event?.requestContext?.requestId || null,
    }));
    return fail(503, 'unavailable', 'The request could not be completed; it is safe to retry');
  } finally {
    if (client) { try { await client.end(); } catch { /* ignore */ } }
  }
};
