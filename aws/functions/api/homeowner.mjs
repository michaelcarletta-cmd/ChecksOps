/**
 * HomeownerOps Class A services (non-financial).
 * Public token routes + staff send/upload helpers.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import pg from 'pg';
import {
  CopyObjectCommand, GetObjectCommand, HeadObjectCommand, PutObjectCommand, S3Client,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { withIdentity, withIdentityWrite, parseBody, ignoredSpoof } from './data.mjs';
import { APP_USER_EMAIL_GUC, APP_USER_ID_GUC } from './cognito.mjs';
import { loadDatabaseCredentials } from './secrets.mjs';
import { buildClientConfig, buildWriteClientConfig, sanitizePublicError } from './db-health.mjs';
import { normalizePath, s3KeyFor } from './storage-paths.mjs';
import { sendViaSesOrSink } from './email.mjs';
import { renderTransactionalTemplate } from './email-templates.mjs';
import { normalizeEmail } from './email-policy.mjs';
import { emailAssetOrigin, resolveEmailBranding } from './email-branding.mjs';
import {
  loadPendingSignaturesForHomeowner,
  runHomeownerLedgerDocumentSignLink,
} from './homeowner-signing-integration.mjs';
import { loadSharedDocumentsSafely } from './tenant-library.mjs';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const { Client } = pg;
const s3 = () => new S3Client({ region: process.env.AWS_REGION || 'us-east-1' });
const filesBucket = () => process.env.FILES_BUCKET || '';

const publicDb = async (write = false) => {
  const credentials = await loadDatabaseCredentials();
  const config = write
    ? buildWriteClientConfig(credentials, { queryTimeoutMillis: 12000 })
    : buildClientConfig(credentials, { queryTimeoutMillis: 12000 });
  const client = new Client(config);
  await client.connect();
  return client;
};

// Per-environment allow-lists. Production matches the production API CORS AllowOrigins
// (aws/production/api-template.yaml); every other environment accepts only the staging SPA.
// A request-supplied origin outside the list is never reflected.
export const HOMEOWNER_LINK_ORIGINS = Object.freeze({
  production: Object.freeze(['https://checksops.com', 'https://www.checksops.com']),
  nonProduction: Object.freeze(['https://staging.checksops.com']),
});

// Same environment test as email-branding.mjs isProductionChecksopsEnv (emailAssetOrigin).
const isProductionChecksopsEnv = (env = process.env.CHECKSOPS_ENV) => {
  const value = String(env || '').trim().toLowerCase();
  return value === 'production' || value === 'production-prep';
};

const allowedLinkOrigin = (override) => {
  const raw = String(override || '').trim();
  if (!raw) return null;
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    return null;
  }
  if (parsed.username || parsed.password) return null;
  const origin = parsed.origin.toLowerCase();
  const allowed = isProductionChecksopsEnv()
    ? HOMEOWNER_LINK_ORIGINS.production
    : HOMEOWNER_LINK_ORIGINS.nonProduction;
  return allowed.includes(origin) ? origin : null;
};

/**
 * Link origin: an allow-listed request origin, else the environment's canonical
 * origin (emailAssetOrigin: SIGN_BASE_URL, APP_PUBLIC_URL, VITE_APP_URL; production
 * never staging).
 */
export const appOrigin = (override) => String(
  allowedLinkOrigin(override) || emailAssetOrigin(),
).replace(/\/$/, '');

const loadLedgerTokenStaffRow = async (client, token) => {
  try {
    return (await client.query(
      `SELECT id, tenant_id, claim_id, sent_by_user_id, created_by,
              homeowner_email, homeowner_name, partner_code
       FROM public.homeowner_ledger_tokens WHERE token = $1 LIMIT 1`,
      [token],
    )).rows[0] || null;
  } catch {
    return (await client.query(
      `SELECT id, tenant_id, claim_id, created_by,
              homeowner_email, homeowner_name, partner_code
       FROM public.homeowner_ledger_tokens WHERE token = $1 LIMIT 1`,
      [token],
    )).rows[0] || null;
  }
};

const profileEmail = async (client, userId) => {
  if (!userId) return null;
  const row = (await client.query(
    `SELECT email, full_name FROM public.profiles WHERE id = $1::uuid LIMIT 1`,
    [userId],
  )).rows[0];
  return {
    email: normalizeEmail(row?.email),
    fullName: row?.full_name || null,
  };
};

export const notifyStaffOfHomeownerLedgerUpload = async ({
  client, token, uploadId, origin, homeownerNote, amountEstimate, send,
}) => {
  const meta = await loadLedgerTokenStaffRow(client, token);
  if (!meta) return { notified: false, reason: 'token_not_found' };
  const staffUserId = meta.sent_by_user_id || meta.created_by || null;
  const staff = await profileEmail(client, staffUserId);
  const to = staff?.email;
  if (!to) return { notified: false, reason: 'missing_staff_email' };

  const branding = await resolveEmailBranding(client, { tenantId: meta.tenant_id });
  const inboxUrl = `${appOrigin(origin)}/checks`;
  const rendered = renderTransactionalTemplate('homeowner-upload-alert', {
    staff_name: staff.fullName,
    homeowner_name: meta.homeowner_name,
    homeowner_email: meta.homeowner_email,
    partner_code: meta.partner_code,
    amount_estimate: amountEstimate ?? null,
    homeowner_note: homeownerNote || null,
    inbox_url: inboxUrl,
    claimId: meta.claim_id,
    branding,
  });
  const mailer = send || sendViaSesOrSink;
  await mailer({
    to,
    subject: rendered.subject,
    html: rendered.html,
    text: rendered.text,
    from: branding.from,
    replyTo: branding.replyTo,
  });
  return { notified: true, recipient: to, uploadId: uploadId || null };
};

const nameWords = (name) => String(name || '').toLowerCase().split(/[^a-z0-9]+/);

/**
 * Same rule as SQL 82/83: the homeowner name needs at least two parts of 2+
 * letters and every one must be a whole word of the payee name. One shared
 * surname, or 'ada' inside 'adam', is not a match.
 */
export const homeownerNameMatches = (homeownerName, payeeName) => {
  const parts = nameWords(homeownerName).filter((part) => part.length >= 2);
  if (parts.length < 2) return false;
  const words = new Set(nameWords(payeeName));
  return parts.every((part) => words.has(part));
};

/**
 * An insured endorsement is this homeowner's when the contact email or the
 * full homeowner name matches, or when it is the only open insured
 * endorsement on that check (claim-scoped sole insured). An empty homeowner
 * email is never a match-all.
 */
export const isHomeownerEndorsementParty = (endorsement, homeowner = {}, ctx = {}) => {
  if (String(endorsement?.payee_type || '') !== 'insured') return false;
  const email = String(homeowner.email || '').toLowerCase().trim();
  const contactEmail = String(endorsement?.contact_email || '').toLowerCase().trim();
  const emailHit = Boolean(email) && contactEmail === email;
  const nameHit = homeownerNameMatches(homeowner.name, endorsement?.payee_name);
  if (emailHit || nameHit) return true;
  // Sole-insured fallback only when nothing contradicts it (same rule as the
  // SQL 83 mint, which also counts every insured endorsement on the check).
  const emailConflict = Boolean(email) && Boolean(contactEmail) && contactEmail !== email;
  const nameConflict = Boolean(String(endorsement?.payee_name || '').trim()) && !nameHit;
  if (emailConflict || nameConflict) return false;
  const openInsuredCount = Number(ctx.openInsuredCount);
  return Number.isInteger(openInsuredCount) && openInsuredCount === 1;
};

/** /endorse may only send the homeowner back to this ledger. */
export const safeHomeownerReturnTo = (value, ledgerToken) => {
  const token = String(ledgerToken || '').trim();
  if (!token) return null;
  const raw = String(value || '').trim();
  if (!raw) return `/h/ledger/${token}`;
  if (raw.includes('://') || raw.includes('//') || raw.includes('\\') || raw.includes('..')) {
    return null;
  }
  if (raw === `/h/ledger/${token}` || raw === `/ledger/${token}`) return raw;
  return null;
};

const publicEndorsementParty = (party = {}, homeowner = {}, ctx = {}) => {
  const payeeType = String(party?.payee_type || '');
  const email = String(homeowner.email || '').toLowerCase().trim();
  const recomputed = isHomeownerEndorsementParty({
    payee_type: payeeType,
    payee_name: party?.payee_name,
    contact_email: party?.contact_email,
  }, homeowner, ctx);
  // SQL 82 still marks every insured row is_homeowner when the token email
  // is empty. Ignore that match-all unless the homeowner email is present or
  // this check has exactly one open insured endorsement.
  const sqlSaysHomeowner = party?.is_homeowner === true && payeeType === 'insured';
  const isHomeowner = email ? Boolean(recomputed || sqlSaysHomeowner) : recomputed;
  return {
    endorsement_id: party.endorsement_id || party.id || null,
    payee_name: party.payee_name ?? null,
    payee_type: payeeType,
    status: party.status ?? null,
    sent_at: party.sent_at || party.request_sent_at || null,
    is_homeowner: isHomeowner,
    // An open insured endorsement, emailed ('sent') or not yet ('pending'), matching
    // the SQL 127 allow-list: the claim portal link is enough to sign.
    can_sign: Boolean(isHomeowner && payeeType === 'insured'
      && ['pending', 'sent'].includes(String(party.status || '').toLowerCase().trim())),
    // Never return a raw check_endorsements.token. The endorse doorway mints at click.
    sign_url: null,
  };
};

export const openInsuredCountFromPendingEndorsements = (pending = []) => {
  const counts = {};
  if (!Array.isArray(pending)) return counts;
  for (const check of pending) {
    const checkId = String(check?.check_id || '');
    if (!checkId) continue;
    const parties = Array.isArray(check.parties) ? check.parties : [];
    counts[checkId] = parties.filter((party) => String(party?.payee_type || '') === 'insured').length;
  }
  return counts;
};

/** Whitelists check + party fields; drops sign_url / tokens / contact emails. */
export const sanitizePendingEndorsementsForHomeowner = (
  pending = [],
  homeowner = {},
  openInsuredByCheck = openInsuredCountFromPendingEndorsements(pending),
) => {
  if (!Array.isArray(pending)) return [];
  return pending.map((check) => {
    const checkId = String(check?.check_id || '');
    const openInsuredCount = openInsuredByCheck[checkId];
    return {
      check_id: check?.check_id ?? null,
      check_number: check?.check_number ?? null,
      check_amount: check?.check_amount ?? null,
      parties: Array.isArray(check?.parties)
        ? check.parties.map((party) => publicEndorsementParty(party, homeowner, { openInsuredCount }))
        : [],
    };
  });
};

export const assembleHomeownerLedgerView = (doc, spoof, { pendingSignatures = [], sharedDocuments = [] } = {}) => {
  const tokenMeta = doc.token && typeof doc.token === 'object' ? doc.token : {};
  const mode = doc.mode || (tokenMeta.claim_id || doc.claim?.id ? 'claim' : 'pre_claim');
  const homeowner = doc.homeowner || {
    name: tokenMeta.homeowner_name || null,
    email: tokenMeta.homeowner_email || null,
  };
  return {
    ok: true,
    statusCode: 200,
    ...doc,
    mode,
    homeowner,
    totals: doc.totals || { received: 0, deposited: 0, released: 0, remaining: 0 },
    // Only the sanitized, claim-scoped list loaded by the Lambda (SQL 83).
    // Never pass RPC-supplied signer rows or sign URLs through.
    pending_signatures: Array.isArray(pendingSignatures) ? pendingSignatures : [],
    pending_endorsements: sanitizePendingEndorsementsForHomeowner(
      Array.isArray(doc.pending_endorsements) ? doc.pending_endorsements : [],
      homeowner,
    ),
    // Only this claim's shared library documents loaded by the Lambda (SQL 94):
    // metadata, never a path or URL (homeowner-shared-document-url mints those).
    shared_documents: Array.isArray(sharedDocuments) ? sharedDocuments : [],
    pending_upload_count: Number(doc.pending_upload_count || 0),
    can_upload: doc.can_upload !== false,
    allow_deductible_payment: false,
    money: null,
    deductible_payments: [],
    spoofFieldsIgnored: spoof,
  };
};

/**
 * Claim-scoped Signature Requests for this homeowner (SQL 83 reader). The
 * reader may be absent until SQL 83 is applied; a SAVEPOINT keeps that
 * failure from aborting the ledger transaction (and last_viewed_at).
 */
export const loadPendingSignaturesSafely = async (client, token, doc) => {
  const tokenMeta = doc?.token && typeof doc.token === 'object' ? doc.token : {};
  if (!tokenMeta.claim_id && doc?.mode !== 'claim') return [];
  const homeowner = doc.homeowner || {
    name: tokenMeta.homeowner_name || null,
    email: tokenMeta.homeowner_email || null,
  };
  await client.query('SAVEPOINT homeowner_pending_signatures');
  try {
    const rows = await loadPendingSignaturesForHomeowner(client, token, homeowner);
    await client.query('RELEASE SAVEPOINT homeowner_pending_signatures');
    return rows;
  } catch {
    await client.query('ROLLBACK TO SAVEPOINT homeowner_pending_signatures');
    return [];
  }
};

export const handleHomeownerLedgerView = async (event) => {
  const body = parseBody(event);
  const spoof = ignoredSpoof(event, body);
  const qs = event.queryStringParameters || {};
  const token = String(body.token || qs.token || '').trim();
  if (!token || token.length < 8) {
    return { ok: false, statusCode: 400, error: 'invalid_token', spoofFieldsIgnored: spoof };
  }
  let client;
  try {
    client = await publicDb(true);
    await client.query('BEGIN');
    await client.query('SET TRANSACTION READ WRITE');
    const doc = (await client.query(
      'SELECT public.aws_public_homeowner_ledger_by_token($1) AS doc',
      [token],
    )).rows[0]?.doc;
    if (!doc) {
      await client.query('ROLLBACK');
      return { ok: false, statusCode: 404, error: 'not_found', spoofFieldsIgnored: spoof };
    }
    if (doc.error) {
      await client.query('ROLLBACK');
      const status = doc.error === 'revoked' || doc.error === 'expired' ? 410 : 400;
      return { ok: false, statusCode: status, error: doc.error, spoofFieldsIgnored: spoof };
    }
    const pendingSignatures = await loadPendingSignaturesSafely(client, token, doc);
    const sharedDocuments = await loadSharedDocumentsSafely(client, token);
    await client.query('COMMIT');
    return assembleHomeownerLedgerView(doc, spoof, { pendingSignatures, sharedDocuments });
  } catch (error) {
    if (client) {
      try { await client.query('ROLLBACK'); } catch { /* ignore */ }
    }
    return {
      ok: false,
      statusCode: 503,
      error: 'ledger_view_failed',
      message: sanitizePublicError(error),
      spoofFieldsIgnored: spoof,
    };
  } finally {
    if (client) {
      try { await client.end(); } catch { /* ignore */ }
    }
  }
};

export const handleHomeownerClaimPortal = async (event) => {
  const body = parseBody(event);
  const spoof = ignoredSpoof(event, body);
  const token = String(body.token || '').trim();
  const action = body.action || 'get';
  if (!/^[a-f0-9]{32,80}$/i.test(token)) {
    return { ok: false, statusCode: 400, error: 'invalid body', spoofFieldsIgnored: spoof };
  }

  let client;
  try {
    client = await publicDb(true);
    await client.query('BEGIN');
    await client.query('SET TRANSACTION READ WRITE');
    const doc = (await client.query(
      'SELECT public.aws_public_homeowner_claim_by_token($1) AS doc',
      [token],
    )).rows[0]?.doc;
    if (!doc) {
      await client.query('ROLLBACK');
      return { ok: false, statusCode: 404, error: 'invalid or expired link', spoofFieldsIgnored: spoof };
    }

    if (doc.pending) {
      if (action === 'get') {
        await client.query('COMMIT');
        return {
          ok: true,
          statusCode: 200,
          pending: true,
          lead: {
            id: doc.lead?.id,
            homeowner_name: doc.lead?.homeowner_name,
            status: doc.lead?.status,
            accepted_at: doc.lead?.accepted_at,
            created_at: doc.lead?.created_at,
          },
          contractor: doc.contractor
            ? { id: doc.contractor.id, display_name: doc.contractor.display_name, tier: doc.contractor.tier }
            : null,
          spoofFieldsIgnored: spoof,
        };
      }
      await client.query('ROLLBACK');
      return {
        ok: false,
        statusCode: 403,
        error: 'contractor has not accepted this request yet',
        spoofFieldsIgnored: spoof,
      };
    }

    if (action === 'get' || action === 'list_actions') {
      await client.query('COMMIT');
      return {
        ok: true,
        statusCode: 200,
        pending: false,
        lead: doc.lead,
        contractor: doc.contractor,
        uploads: doc.uploads || [],
        actions: action === 'list_actions' ? [] : undefined,
        allow_deductible_payment: false,
        spoofFieldsIgnored: spoof,
      };
    }

    if (action === 'upload_check') {
      const b64 = String(body.file_base64 || '');
      if (b64.length < 100) {
        await client.query('ROLLBACK');
        return { ok: false, statusCode: 400, error: 'missing_file', spoofFieldsIgnored: spoof };
      }
      const mime = String(body.file_mime || 'image/jpeg').slice(0, 120);
      const allowed = new Set(['image/jpeg', 'image/png', 'image/webp', 'application/pdf']);
      if (!allowed.has(mime)) {
        await client.query('ROLLBACK');
        return { ok: false, statusCode: 400, error: 'unsupported_mime', spoofFieldsIgnored: spoof };
      }
      const clean = b64.includes(',') ? b64.split(',').pop() : b64;
      const bytes = Buffer.from(clean, 'base64');
      if (bytes.length > 15 * 1024 * 1024) {
        await client.query('ROLLBACK');
        return { ok: false, statusCode: 400, error: 'file_too_large', spoofFieldsIgnored: spoof };
      }
      const filename = String(body.filename || `homeowner-upload-${Date.now()}.jpg`).slice(0, 200);
      const rel = `homeowner/${doc.lead.id}/${Date.now()}_${filename.replace(/[^a-zA-Z0-9._-]/g, '_')}`;
      const key = s3KeyFor('homeowner-uploads', rel);
      if (!filesBucket() || !key) {
        await client.query('ROLLBACK');
        return { ok: false, statusCode: 503, error: 's3_not_configured', spoofFieldsIgnored: spoof };
      }
      await s3().send(new PutObjectCommand({
        Bucket: filesBucket(),
        Key: key,
        Body: bytes,
        ContentType: mime,
      }));
      const inserted = (await client.query(
        `INSERT INTO public.homeowner_check_uploads (lead_id, file_path, status, note, created_at)
         VALUES ($1::uuid, $2, 'uploaded', $3, now())
         RETURNING id, file_path, status, created_at`,
        [doc.lead.id, rel, body.note || null],
      )).rows[0];
      await client.query('COMMIT');
      return {
        ok: true,
        statusCode: 200,
        upload: inserted,
        spoofFieldsIgnored: spoof,
      };
    }

    if (action === 'submit_mortgage_intake' || action === 'sign_dtp' || action === 'complete_action' || action === 'sign_document') {
      // Non-financial form/sign metadata only — keep narrow.
      if (action === 'sign_dtp') {
        const name = String(body.signature_name || '').trim();
        if (name.length < 2) {
          await client.query('ROLLBACK');
          return { ok: false, statusCode: 400, error: 'missing_signature_name', spoofFieldsIgnored: spoof };
        }
        await client.query(
          `UPDATE public.homeowner_intro_requests SET
             dtp_signed_at = now(),
             dtp_signature_name = $2,
             dtp_insurance_carrier = COALESCE($3, dtp_insurance_carrier),
             dtp_claim_number = COALESCE($4, dtp_claim_number),
             dtp_policy_number = COALESCE($5, dtp_policy_number),
             dtp_property_address = COALESCE($6, dtp_property_address)
           WHERE id = $1::uuid`,
          [
            doc.lead.id,
            name,
            body.insurance_carrier || null,
            body.claim_number || null,
            body.policy_number || null,
            body.property_address || null,
          ],
        );
        await client.query('COMMIT');
        return { ok: true, statusCode: 200, signed: true, spoofFieldsIgnored: spoof };
      }
      await client.query('ROLLBACK');
      return {
        ok: false,
        statusCode: 501,
        error: 'action_not_ported',
        message: `Action ${action} is not fully ported on AWS staging yet`,
        spoofFieldsIgnored: spoof,
      };
    }

    await client.query('ROLLBACK');
    return { ok: false, statusCode: 400, error: 'unsupported_action', spoofFieldsIgnored: spoof };
  } catch (error) {
    if (client) {
      try { await client.query('ROLLBACK'); } catch { /* ignore */ }
    }
    return {
      ok: false,
      statusCode: 503,
      error: 'claim_portal_failed',
      message: sanitizePublicError(error),
      spoofFieldsIgnored: spoof,
    };
  } finally {
    if (client) {
      try { await client.end(); } catch { /* ignore */ }
    }
  }
};

// Homeowner pre-claim uploads (owner, 2026-10-22). The browser PUTs each
// image straight to S3 through a presigned URL (action "upload_url"), so a
// phone photo never passes through Lambda (the old base64 JSON body hit the
// 6 MB request limit: "entity too large"). The commit then records the upload
// through SQL 110 public.aws_public_homeowner_ledger_upload (SECURITY DEFINER:
// this session has no app identity and RLS refuses a direct INSERT), files a
// check into Review as the staff member who sent the link, and runs OCR/MICR.
export const HOMEOWNER_UPLOAD_TYPES = Object.freeze({
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/heic': 'heic',
  'image/heif': 'heic',
  'application/pdf': 'pdf',
});
export const HOMEOWNER_UPLOAD_MAX_BYTES = 15 * 1024 * 1024;
const HOMEOWNER_OCR_WAIT_MS = 18_000;

const homeownerUploadPrefix = (doc) => `ledger/${doc.token.claim_id || doc.token.id}/`;

const presignHomeownerUpload = ({ key, contentType, contentLength }) => getSignedUrl(
  s3(),
  new PutObjectCommand({
    Bucket: filesBucket(),
    Key: key,
    ContentType: contentType,
    ContentLength: contentLength,
  }),
  { expiresIn: 900 },
);

const homeownerUploadExists = async (rel) => {
  const key = s3KeyFor('homeowner-uploads', rel);
  if (!key || !filesBucket()) return false;
  try {
    await s3().send(new HeadObjectCommand({ Bucket: filesBucket(), Key: key }));
    return true;
  } catch {
    return false;
  }
};

/**
 * File a homeowner check into Review as the link's sender: the same rows
 * staff "Process to Review" writes (claim file copy, check_intake_items in
 * stage review, upload marked attached). Runs inside a savepoint; when the
 * sender cannot write the tenant (RLS) the upload simply stays pending_review
 * in the Homeowner Uploads inbox.
 */
const fileHomeownerUploadToReview = async (client, upload, deps = {}) => {
  const senderId = upload.sent_by_user_id;
  if (!senderId) return { filed: false, reason: 'no_sender' };
  await client.query('SAVEPOINT homeowner_upload_review');
  try {
    await client.query('SELECT set_config($1, $2, true)', [APP_USER_ID_GUC, String(senderId)]);
    await client.query('SELECT set_config($1, $2, true)', [APP_USER_EMAIL_GUC, '']);
    const copy = deps.copyToClaimFiles || copyHomeownerUploadToClaimFiles;
    const claimKey = upload.claim_id || 'unlinked';
    const front = await copy(upload.tenant_id, claimKey, upload.front_path);
    const back = upload.back_path ? await copy(upload.tenant_id, claimKey, upload.back_path) : null;
    const check = (await client.query(
      `INSERT INTO public.check_intake_items (
         claim_id, tenant_id, uploaded_by, front_image_path, back_image_path,
         amount, status, check_stage, check_source
       ) VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5, $6, 'uploaded', 'review', 'insurance')
       RETURNING id`,
      [upload.claim_id || null, upload.tenant_id, senderId, front, back, upload.amount_estimate ?? null],
    )).rows[0];
    const marked = await client.query(
      `UPDATE public.homeowner_ledger_check_uploads
       SET status = 'attached', attached_check_id = $2::uuid, reviewed_at = now()
       WHERE id = $1::uuid`,
      [upload.upload_id, check.id],
    );
    if (!marked.rowCount) throw new Error('upload_not_marked');
    await client.query('RELEASE SAVEPOINT homeowner_upload_review');
    return { filed: true, checkId: check.id };
  } catch (error) {
    try { await client.query('ROLLBACK TO SAVEPOINT homeowner_upload_review'); } catch { /* ignore */ }
    return { filed: false, reason: sanitizePublicError(error) };
  } finally {
    // Back to the identity-free public session for anything that follows.
    try { await client.query('SELECT set_config($1, $2, true)', [APP_USER_ID_GUC, '']); } catch { /* ignore */ }
  }
};

/** OCR/MICR on the new check, as the link's sender, best-effort and time-boxed. */
const runHomeownerUploadOcr = async ({ checkId, senderId, deps = {} }) => {
  const runOcr = deps.runOcr || (async (event, injected) => (await import('./ocr.mjs')).handleCheckOcrIntake(event, injected));
  const connect = deps.connectWrite || (() => publicDb(true));
  let client;
  const work = (async () => {
    client = await connect();
    await client.query('BEGIN');
    await client.query('SET TRANSACTION READ WRITE');
    await client.query('SELECT set_config($1, $2, true)', [APP_USER_ID_GUC, String(senderId)]);
    await client.query('SELECT set_config($1, $2, true)', [APP_USER_EMAIL_GUC, '']);
    const result = await runOcr(
      { body: JSON.stringify({ check_id: checkId }) },
      {
        withIdentity: async (_event, fn) => fn({
          client,
          mapping: { application_user_id: String(senderId), email: '' },
          body: { check_id: checkId },
          spoof: {},
        }),
      },
    );
    await client.query('COMMIT');
    return result?.ocr_success === true || result?.success === true;
  })();
  try {
    return await Promise.race([
      work,
      new Promise((resolve) => { setTimeout(() => resolve(false), deps.ocrWaitMs ?? HOMEOWNER_OCR_WAIT_MS); }),
    ]);
  } catch {
    if (client) { try { await client.query('ROLLBACK'); } catch { /* ignore */ } }
    return false;
  } finally {
    // A late OCR keeps running on its own client; end it when it settles.
    work.finally(async () => { if (client) { try { await client.end(); } catch { /* ignore */ } } }).catch(() => {});
  }
};

export const handleHomeownerLedgerUpload = async (event, deps = {}) => {
  const body = parseBody(event);
  const spoof = ignoredSpoof(event, body);
  const token = String(body.token || '').trim();
  if (!token) return { ok: false, statusCode: 400, error: 'invalid_token', spoofFieldsIgnored: spoof };

  let client;
  try {
    client = deps.client || await publicDb(true);
    if (!deps.client) {
      await client.query('BEGIN');
      await client.query('SET TRANSACTION READ WRITE');
    }
    const doc = (await client.query(
      'SELECT public.aws_public_homeowner_ledger_by_token($1) AS doc',
      [token],
    )).rows[0]?.doc;
    if (!doc?.ok || !doc.token) {
      if (!deps.client) await client.query('ROLLBACK');
      return { ok: false, statusCode: 404, error: doc?.error || 'not_found', spoofFieldsIgnored: spoof };
    }

    if (String(body.action || '') === 'upload_url') {
      if (!deps.client) await client.query('ROLLBACK');
      const contentType = String(body.content_type || '').toLowerCase();
      const ext = HOMEOWNER_UPLOAD_TYPES[contentType];
      if (!ext) return { ok: false, statusCode: 415, error: 'unsupported_type', spoofFieldsIgnored: spoof };
      const size = Number(body.size);
      if (!Number.isFinite(size) || size <= 0) {
        return { ok: false, statusCode: 400, error: 'missing_size', spoofFieldsIgnored: spoof };
      }
      if (size > HOMEOWNER_UPLOAD_MAX_BYTES) {
        return {
          ok: false,
          statusCode: 413,
          error: 'file_too_large',
          message: 'That file is larger than 15 MB. Take the photo again or crop it closer.',
          spoofFieldsIgnored: spoof,
        };
      }
      const side = body.side === 'back' ? 'back' : 'front';
      const rel = `${homeownerUploadPrefix(doc)}${Date.now()}_${side}.${ext}`;
      const key = s3KeyFor('homeowner-uploads', rel);
      if (!key || !filesBucket()) return { ok: false, statusCode: 503, error: 's3_not_configured', spoofFieldsIgnored: spoof };
      const uploadUrl = await (deps.presign || presignHomeownerUpload)({ key, contentType, contentLength: size });
      return {
        ok: true,
        statusCode: 200,
        upload_url: uploadUrl,
        path: rel,
        headers: { 'Content-Type': contentType },
        spoofFieldsIgnored: spoof,
      };
    }

    const prefix = homeownerUploadPrefix(doc);
    const frontPath = String(body.front_path || '').trim();
    const backPath = String(body.back_path || '').trim() || null;
    if (!frontPath) {
      if (!deps.client) await client.query('ROLLBACK');
      return { ok: false, statusCode: 400, error: 'missing_file', spoofFieldsIgnored: spoof };
    }
    for (const rel of [frontPath, backPath].filter(Boolean)) {
      if (!rel.startsWith(prefix) || rel.includes('..')
        || !(await (deps.uploadExists || homeownerUploadExists)(rel))) {
        if (!deps.client) await client.query('ROLLBACK');
        return { ok: false, statusCode: 400, error: 'invalid_path', spoofFieldsIgnored: spoof };
      }
    }
    const kind = body.kind === 'document' ? 'document' : 'check';
    const amount = body.amount_estimate == null || body.amount_estimate === '' ? null : Number(body.amount_estimate);
    const recorded = (await client.query(
      'SELECT public.aws_public_homeowner_ledger_upload($1, $2, $3, $4, $5, $6) AS doc',
      [token, frontPath, backPath, kind, Number.isFinite(amount) ? amount : null, body.homeowner_note || null],
    )).rows[0]?.doc;
    if (!recorded?.ok) {
      if (!deps.client) await client.query('ROLLBACK');
      const error = recorded?.error || 'upload_refused';
      return {
        ok: false,
        statusCode: error === 'rate_limited' ? 429 : 400,
        error,
        spoofFieldsIgnored: spoof,
      };
    }
    const upload = {
      ...recorded,
      front_path: frontPath,
      back_path: backPath,
      amount_estimate: Number.isFinite(amount) ? amount : null,
    };
    const review = kind === 'check'
      ? await fileHomeownerUploadToReview(client, upload, deps)
      : { filed: false, reason: 'document' };
    if (!deps.client) await client.query('COMMIT');

    let ocr = false;
    if (review.filed) {
      ocr = await runHomeownerUploadOcr({ checkId: review.checkId, senderId: upload.sent_by_user_id, deps });
    }
    let notified = false;
    try {
      const notify = await notifyStaffOfHomeownerLedgerUpload({
        client,
        token,
        uploadId: upload.upload_id,
        origin: body.origin,
        homeownerNote: body.homeowner_note,
        amountEstimate: body.amount_estimate,
        send: deps.sendViaSesOrSink,
      });
      notified = notify.notified === true;
    } catch {
      notified = false;
    }
    return {
      ok: true,
      statusCode: 200,
      upload: { id: upload.upload_id, status: review.filed ? 'attached' : 'pending_review' },
      in_review: review.filed,
      ocr_started: ocr,
      notified,
      spoofFieldsIgnored: spoof,
    };
  } catch (error) {
    if (client && !deps.client) {
      try { await client.query('ROLLBACK'); } catch { /* ignore */ }
    }
    // SQL 110 not applied yet: the public upload function is missing.
    if (error?.code === '42883') {
      return { ok: false, statusCode: 503, error: 'upload_unavailable', spoofFieldsIgnored: spoof };
    }
    return {
      ok: false,
      statusCode: 503,
      error: 'ledger_upload_failed',
      message: sanitizePublicError(error),
      spoofFieldsIgnored: spoof,
    };
  } finally {
    if (client && !deps.client) {
      try { await client.end(); } catch { /* ignore */ }
    }
  }
};

const signLinkStatus = (error) => {
  if (error === 'revoked' || error === 'expired') return 410;
  if (error === 'already_signed') return 409;
  if (error === 'mismatch' || error === 'not_your_signature' || error === 'invalid_state') return 403;
  if (error === 'invalid_hash' || error === 'missing_fields') return 400;
  if (error === 'signer_not_found' || error === 'not_found' || error === 'no_claim') return 404;
  return 403;
};

const mapHomeownerCapabilityError = (error, spoof) => {
  const code = String(error || 'not_found');
  const statusCode = code === 'existing_email_link_required' ? 409 : signLinkStatus(code);
  return { ok: false, statusCode, error: code, spoofFieldsIgnored: spoof };
};

/**
 * Review & Sign Check doorway. SQL 83 re-checks the ledger token, exact
 * tenant + claim, insured payee, open status and homeowner identity (or
 * sole open insured), then returns that endorsement's /endorse token. The
 * token is only ever returned here, never in the ledger view.
 */
export const runHomeownerLedgerEndorseLink = async ({ client, token, endorsementId, spoof }) => {
  const ledgerToken = String(token || '').trim();
  const id = String(endorsementId || '').trim();
  if (!ledgerToken || ledgerToken.length < 8 || !id) {
    return { ok: false, statusCode: 400, error: 'missing_fields', spoofFieldsIgnored: spoof };
  }
  if (!UUID_RE.test(id)) {
    return { ok: false, statusCode: 404, error: 'not_found', spoofFieldsIgnored: spoof };
  }

  const cap = (await client.query(
    'SELECT public.aws_public_homeowner_ledger_endorse_capability($1, $2::uuid) AS doc',
    [ledgerToken, id],
  )).rows[0]?.doc;
  if (!cap || cap.error || cap.ok !== true) {
    return mapHomeownerCapabilityError(cap?.error || 'not_found', spoof);
  }

  const endorseToken = String(cap.endorse_token || '').trim();
  const returnTo = safeHomeownerReturnTo(`/h/ledger/${ledgerToken}`, ledgerToken);
  if (!endorseToken || !returnTo) {
    return { ok: false, statusCode: 404, error: 'not_found', spoofFieldsIgnored: spoof };
  }
  return {
    ok: true,
    statusCode: 200,
    sign_url: `/endorse?token=${encodeURIComponent(endorseToken)}&return_to=${encodeURIComponent(returnTo)}`,
    endorsement_id: cap.endorsement_id || id,
    check_id: cap.check_id || null,
    return_to: returnTo,
    spoofFieldsIgnored: spoof,
  };
};

const runPublicTokenTransaction = async (spoof, failure, run) => {
  let client;
  try {
    client = await publicDb(true);
    await client.query('BEGIN');
    await client.query('SET TRANSACTION READ WRITE');
    const result = await run(client);
    await client.query(result.ok ? 'COMMIT' : 'ROLLBACK');
    return result;
  } catch (error) {
    if (client) {
      try { await client.query('ROLLBACK'); } catch { /* ignore */ }
    }
    return {
      ok: false,
      statusCode: 503,
      error: failure,
      message: sanitizePublicError(error),
      spoofFieldsIgnored: spoof,
    };
  } finally {
    if (client) {
      try { await client.end(); } catch { /* ignore */ }
    }
  }
};

export const handleHomeownerLedgerEndorseLink = async (event) => {
  const body = parseBody(event);
  const spoof = ignoredSpoof(event, body);
  const token = String(body.token || '').trim();
  const endorsementId = body.endorsement_id || body.endorsementId;
  if (!token || token.length < 8 || !endorsementId) {
    return { ok: false, statusCode: 400, error: 'missing_fields', spoofFieldsIgnored: spoof };
  }
  return runPublicTokenTransaction(spoof, 'endorse_link_failed', (client) => (
    runHomeownerLedgerEndorseLink({ client, token, endorsementId, spoof })
  ));
};

/**
 * Review & Sign Document doorway (SQL 83). Reuses the signer's existing
 * /sign capability only; never rotates token_hash and never calls the
 * legacy remint RPC.
 */
export const handleHomeownerLedgerDocumentSignLink = async (event) => {
  const body = parseBody(event);
  const spoof = ignoredSpoof(event, body);
  const token = String(body.token || '').trim();
  const signerId = body.signer_id || body.signature_signer_id;
  if (!token || token.length < 8 || !signerId) {
    return { ok: false, statusCode: 400, error: 'missing_fields', spoofFieldsIgnored: spoof };
  }
  return runPublicTokenTransaction(spoof, 'document_sign_link_failed', (client) => (
    runHomeownerLedgerDocumentSignLink({ client, token, signerId, spoof })
  ));
};

/**
 * Retired. The legacy Homeowner sign-link reminted a signer through
 * aws_public_homeowner_ledger_remint_signer, which is not token + claim +
 * homeowner scoped, and echoed a caller-supplied `origin` into the link.
 * The route stays registered so old SPA builds get a clean refusal; it
 * never touches the database. Use homeowner-ledger-document-sign-link.
 */
export const handleHomeownerLedgerSignLink = async (event) => {
  const body = parseBody(event);
  const spoof = ignoredSpoof(event, body);
  return {
    ok: false,
    statusCode: 410,
    error: 'sign_link_retired',
    message: 'Use homeowner-ledger-document-sign-link.',
    spoofFieldsIgnored: spoof,
  };
};

/**
 * The claim timeline invite subject (owner 2026-12-07: "Freedom Adjustment has shared your Claim Check Timeline for your
 * claim with State Farm", specific to the tenant name, their client name and the insurance company). The pre-claim
 * upload link names the tenant and the client too. Missing values fall back to plain words.
 */
export const claimTimelineSubject = ({ tenantName, carrier, clientName, preClaim = false } = {}) => {
  const clean = (v) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim() : '');
  const tenant = clean(tenantName) || 'ChecksOps';
  const client = clean(clientName);
  const insurer = clean(carrier) && !/^unknown$/i.test(clean(carrier)) ? clean(carrier) : '';
  const base = preClaim
    ? `${tenant} - Send us your insurance check`
    : `${tenant} has shared your Claim Check Timeline for your claim${insurer ? ` with ${insurer}` : ''}`;
  return client ? `${base} - ${client}` : base;
};

/** The tenant's name and the claim's insurance company (the claim's, else its latest check's carrier) for the subject. */
export const CLAIM_TIMELINE_SUBJECT_SQL = `SELECT t.name AS tenant_name,
  (SELECT COALESCE(
     NULLIF(trim(c.insurance_company), ''),
     (SELECT NULLIF(trim(ci.carrier_name), '') FROM public.check_intake_items ci
      WHERE ci.claim_id = c.id AND ci.tenant_id = t.id AND NULLIF(trim(ci.carrier_name), '') IS NOT NULL
      ORDER BY ci.created_at DESC LIMIT 1))
   FROM public.claims c WHERE c.id = $2::uuid) AS carrier
FROM public.tenants t
WHERE t.id = $1::uuid`;
/** The pre-claim upload link has no claim: only the tenant's name. */
export const PRE_CLAIM_SUBJECT_SQL = `SELECT t.name AS tenant_name, NULL::text AS carrier FROM public.tenants t WHERE t.id = $1::uuid`;

export const runHomeownerLedgerSend = async ({
  client, mapping, body, spoof, send,
}) => {
  const homeownerEmail = normalizeEmail(body.homeowner_email);
  const homeownerPhone = body.homeowner_phone || null;
  if (!homeownerEmail && !homeownerPhone) {
    return { ok: false, statusCode: 400, error: 'missing_contact', spoofFieldsIgnored: spoof };
  }
  let tenantId = body.tenant_id || null;
  const claimId = body.claim_id || null;
  // claim_id null = pre-claim homeowner upload link (/start-claim); otherwise one claim's tracking link.
  if (claimId && !UUID_RE.test(String(claimId))) {
    return { ok: false, statusCode: 400, error: 'invalid_claim_id', spoofFieldsIgnored: spoof };
  }
  if (tenantId && !UUID_RE.test(String(tenantId))) {
    return { ok: false, statusCode: 400, error: 'invalid_tenant_id', spoofFieldsIgnored: spoof };
  }
  if (claimId && !tenantId) {
    const row = (await client.query(
      `SELECT tenant_id FROM public.check_intake_items
       WHERE claim_id = $1::uuid AND tenant_id IS NOT NULL
       ORDER BY created_at DESC LIMIT 1`,
      [claimId],
    )).rows[0];
    tenantId = row?.tenant_id || null;
  }
  if (!tenantId) {
    const row = (await client.query(
      `SELECT tenant_id FROM public.tenant_users WHERE user_id = $1::uuid LIMIT 1`,
      [mapping.application_user_id],
    )).rows[0];
    tenantId = row?.tenant_id || null;
  }
  if (!tenantId) return { ok: false, statusCode: 400, error: 'no_tenant', spoofFieldsIgnored: spoof };

  const member = (await client.query(
    `SELECT 1 FROM public.tenant_users WHERE user_id = $1::uuid AND tenant_id = $2::uuid LIMIT 1`,
    [mapping.application_user_id, tenantId],
  )).rows[0];
  if (!member) return { ok: false, statusCode: 403, error: 'cross_tenant_denied', spoofFieldsIgnored: spoof };

  // Owner policy: every member of the tenant is a user with the same rights; partners and other tenants do not act. (the membership above is the whole gate).

  // The claim must belong to this tenant (its org, or one of this tenant's checks).
  const claimOwned = !claimId || (await client.query(
    `SELECT 1 FROM public.claims c
     WHERE c.id = $1::uuid
       AND (c.org_id = $2::uuid
         OR (c.org_id IS NULL AND EXISTS (SELECT 1 FROM public.check_intake_items ci
                    WHERE ci.claim_id = c.id AND ci.tenant_id = $2::uuid)))
     LIMIT 1`,
    [claimId, tenantId],
  )).rows[0];
  if (!claimOwned) return { ok: false, statusCode: 403, error: 'claim_not_in_tenant', spoofFieldsIgnored: spoof };

  // A ledger token is one recipient's capability (the signing doorways trust
  // its homeowner_email/name). Reuse only this recipient's own live token on
  // the same tenant + claim; a co-insured or a new address gets a new token.
  const homeownerName = String(body.homeowner_name || '').trim() || null;
  let tokenRow = null;
  if (!body.rotate) {
    tokenRow = (await client.query(
      `SELECT id, token FROM public.homeowner_ledger_tokens
       WHERE tenant_id = $1::uuid
         AND claim_id IS NOT DISTINCT FROM $2::uuid
         AND revoked_at IS NULL
         AND (expires_at IS NULL OR expires_at > now())
         AND lower(trim(COALESCE(homeowner_email, ''))) = lower(trim(COALESCE($3::text, '')))
         AND (
           $4::text IS NULL
           OR NULLIF(trim(COALESCE(homeowner_name, '')), '') IS NULL
           OR lower(trim(homeowner_name)) = lower(trim($4::text))
         )
       ORDER BY created_at DESC LIMIT 1`,
      [tenantId, claimId, homeownerEmail || null, homeownerName],
    )).rows[0];
  }
  if (!tokenRow) {
    const token = randomBytes(24).toString('hex');
    const insertWithSentBy = async () => client.query(
      `INSERT INTO public.homeowner_ledger_tokens (
         tenant_id, claim_id, token, homeowner_email, homeowner_name, created_by, sent_by_user_id, created_at
       ) VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6::uuid, $6::uuid, now())
       RETURNING id, token`,
      [tenantId, claimId, token, homeownerEmail || null, homeownerName, mapping.application_user_id],
    );
    const insertWithoutSentBy = async () => client.query(
      `INSERT INTO public.homeowner_ledger_tokens (
         tenant_id, claim_id, token, homeowner_email, homeowner_name, created_by, created_at
       ) VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6::uuid, now())
       RETURNING id, token`,
      [tenantId, claimId, token, homeownerEmail || null, homeownerName, mapping.application_user_id],
    );
    try {
      tokenRow = (await insertWithSentBy()).rows[0];
    } catch {
      tokenRow = (await insertWithoutSentBy()).rows[0];
    }
  } else {
    try {
      await client.query(
        `UPDATE public.homeowner_ledger_tokens
         SET sent_by_user_id = $2::uuid,
             homeowner_email = COALESCE(NULLIF(trim(COALESCE(homeowner_email, '')), ''), $3),
             homeowner_name = COALESCE(NULLIF(trim(COALESCE(homeowner_name, '')), ''), $4)
         WHERE id = $1::uuid`,
        [tokenRow.id, mapping.application_user_id, homeownerEmail || null, homeownerName],
      );
    } catch {
      /* sent_by_user_id may be absent on older staging dumps */
    }
  }

  const origin = appOrigin(body.origin);
  const url = `${origin}/h/ledger/${tokenRow.token}`;
  if (homeownerEmail) {
    const branding = await resolveEmailBranding(client, {
      tenantId,
      senderOverride: 'checksops',
    });
    const rendered = renderTransactionalTemplate('homeowner-ledger-invite', {
      homeownerName: body.homeowner_name,
      ledgerUrl: url,
      is_pre_claim: body.is_pre_claim === true,
      branding,
    });
    // Best effort under a savepoint: a failed read leaves the plain subject and never fails the send.
    let facts = {};
    try {
      await client.query('SAVEPOINT claim_timeline_subject');
      facts = (claimId
        ? await client.query(CLAIM_TIMELINE_SUBJECT_SQL, [tenantId, claimId])
        : await client.query(PRE_CLAIM_SUBJECT_SQL, [tenantId])).rows[0] || {};
      await client.query('RELEASE SAVEPOINT claim_timeline_subject');
    } catch {
      facts = {};
      try { await client.query('ROLLBACK TO SAVEPOINT claim_timeline_subject'); } catch { /* not in a transaction */ }
    }
    const subject = claimTimelineSubject({
      tenantName: facts.tenant_name,
      carrier: facts.carrier,
      clientName: homeownerName,
      preClaim: body.is_pre_claim === true,
    });
    const mailer = send || sendViaSesOrSink;
    await mailer({
      to: homeownerEmail,
      subject,
      html: rendered.html,
      text: rendered.text,
      from: branding.from,
      replyTo: branding.replyTo,
    });
  }

  return {
    ok: true,
    statusCode: 200,
    token: tokenRow.token,
    url,
    partner_code: body.partner_code || null,
    spoofFieldsIgnored: spoof,
  };
};

/**
 * Revoke or delete a homeowner upload link (Manager > Homeowner Uploads,
 * "Recent Pre-claim links"). Same tenant only. Delete is permanent and is
 * refused while uploads still point at the link (revoke it instead); it needs
 * SQL 110's DELETE grant on homeowner_ledger_tokens.
 */
export const runHomeownerLinkManage = async ({ client, mapping, body, spoof }) => {
  const action = String(body.action || '');
  const tokenId = String(body.token_id || '').trim();
  if (!/^[0-9a-f-]{36}$/i.test(tokenId)) {
    return { ok: false, statusCode: 400, error: 'missing_token_id', spoofFieldsIgnored: spoof };
  }
  const link = (await client.query(
    `SELECT id, tenant_id FROM public.homeowner_ledger_tokens WHERE id = $1::uuid LIMIT 1`,
    [tokenId],
  )).rows[0];
  if (!link) return { ok: false, statusCode: 404, error: 'link_not_found', spoofFieldsIgnored: spoof };
  const member = (await client.query(
    `SELECT 1 FROM public.tenant_users WHERE user_id = $1::uuid AND tenant_id = $2::uuid LIMIT 1`,
    [mapping.application_user_id, link.tenant_id],
  )).rows[0];
  if (!member) return { ok: false, statusCode: 403, error: 'forbidden', spoofFieldsIgnored: spoof };

  if (action === 'revoke') {
    const done = await client.query(
      `UPDATE public.homeowner_ledger_tokens SET revoked_at = COALESCE(revoked_at, now())
       WHERE id = $1::uuid`,
      [tokenId],
    );
    if (!done.rowCount) return { ok: false, statusCode: 403, error: 'not_allowed', spoofFieldsIgnored: spoof };
    return { ok: true, statusCode: 200, revoked: true, token_id: tokenId, spoofFieldsIgnored: spoof };
  }

  const uploads = Number((await client.query(
    `SELECT count(*)::int AS n FROM public.homeowner_ledger_check_uploads WHERE token_id = $1::uuid`,
    [tokenId],
  )).rows[0]?.n || 0);
  if (uploads > 0) {
    return {
      ok: false,
      statusCode: 409,
      error: 'link_has_uploads',
      message: 'This link has uploads, so it can only be revoked, not deleted.',
      spoofFieldsIgnored: spoof,
    };
  }
  try {
    await client.query('SAVEPOINT homeowner_link_delete');
    const done = await client.query('DELETE FROM public.homeowner_ledger_tokens WHERE id = $1::uuid', [tokenId]);
    await client.query('RELEASE SAVEPOINT homeowner_link_delete');
    if (!done.rowCount) return { ok: false, statusCode: 403, error: 'not_allowed', spoofFieldsIgnored: spoof };
  } catch (error) {
    try { await client.query('ROLLBACK TO SAVEPOINT homeowner_link_delete'); } catch { /* ignore */ }
    if (error?.code === '42501') {
      return { ok: false, statusCode: 503, error: 'delete_unavailable', spoofFieldsIgnored: spoof };
    }
    if (error?.code === '23503') {
      return {
        ok: false,
        statusCode: 409,
        error: 'link_in_use',
        message: 'This link is still referenced, so it can only be revoked, not deleted.',
        spoofFieldsIgnored: spoof,
      };
    }
    throw error;
  }
  return { ok: true, statusCode: 200, deleted: true, token_id: tokenId, spoofFieldsIgnored: spoof };
};

export const handleHomeownerLedgerSend = (event, deps = {}) => withIdentity(event, (ctx) => {
  const action = String(ctx.body?.action || '');
  if (action === 'revoke' || action === 'delete') return runHomeownerLinkManage(ctx);
  return runHomeownerLedgerSend({ ...ctx, send: deps.sendViaSesOrSink });
}, { write: true, commit: true, ...deps });

export const runSendFileToHomeowner = async ({
  client, mapping, body, spoof, send,
}) => {
  const checkFileId = body.check_file_id;
  if (!checkFileId) return { ok: false, statusCode: 400, error: 'missing_check_file_id', spoofFieldsIgnored: spoof };
  const file = (await client.query(
    `SELECT id, check_id, tenant_id, file_path, file_name
     FROM public.check_files WHERE id = $1::uuid LIMIT 1`,
    [checkFileId],
  )).rows[0];
  if (!file) return { ok: false, statusCode: 404, error: 'not_found', spoofFieldsIgnored: spoof };
  const member = (await client.query(
    `SELECT 1 FROM public.tenant_users WHERE user_id = $1::uuid AND tenant_id = $2::uuid LIMIT 1`,
    [mapping.application_user_id, file.tenant_id],
  )).rows[0];
  if (!member) return { ok: false, statusCode: 403, error: 'cross_tenant_denied', spoofFieldsIgnored: spoof };

  // Owner policy: every member of the tenant is a user with the same rights; partners and other tenants do not act. (the membership above is the whole gate).

  const claim = (await client.query(
    `SELECT claim_id FROM public.check_intake_items WHERE id = $1::uuid LIMIT 1`,
    [file.check_id],
  )).rows[0];
  const claimId = claim?.claim_id || null;
  // Only this claim's homeowner: never the tenant's newest token for another claim.
  const tok = claimId ? (await client.query(
    `SELECT token, homeowner_email, homeowner_name
     FROM public.homeowner_ledger_tokens
     WHERE tenant_id = $1::uuid
       AND claim_id = $2::uuid
       AND revoked_at IS NULL
       AND (expires_at IS NULL OR expires_at > now())
     ORDER BY created_at DESC LIMIT 1`,
    [file.tenant_id, claimId],
  )).rows[0] : null;
  const homeownerEmail = normalizeEmail(tok?.homeowner_email);
  if (!homeownerEmail) {
    return {
      ok: false,
      statusCode: 400,
      error: 'missing_recipient',
      reason: 'no_homeowner_link',
      message: 'Send the homeowner their portal link first.',
      spoofFieldsIgnored: spoof,
    };
  }

  if (claimId) {
    await client.query(
      `INSERT INTO public.homeowner_ledger_events (
         tenant_id, claim_id, check_id, event_type, occurred_at, actor_label, payload_json, created_by, amount
       ) VALUES ($1::uuid, $2::uuid, $3::uuid, 'document_shared', now(), 'Document shared', $4::jsonb, $5::uuid, NULL)`,
      [
        file.tenant_id,
        claimId,
        file.check_id,
        JSON.stringify({ file_name: file.file_name, note: body.note || null }),
        mapping.application_user_id,
      ],
    );
  }

  const origin = appOrigin(body.origin);
  const portalUrl = `${origin}/h/ledger/${tok.token}`;
  const branding = await resolveEmailBranding(client, {
    tenantId: file.tenant_id,
    senderOverride: 'checksops',
  });
  const rendered = renderTransactionalTemplate('homeowner-document-shared', {
    homeowner_name: tok.homeowner_name,
    portal_url: portalUrl,
    url: portalUrl,
    document_name: file.file_name,
    note: body.note || null,
    branding,
  });
  const mailer = send || sendViaSesOrSink;
  await mailer({
    to: homeownerEmail,
    subject: rendered.subject,
    html: rendered.html,
    text: rendered.text,
    from: branding.from,
    replyTo: branding.replyTo,
  });

  return {
    ok: true,
    statusCode: 200,
    shared: true,
    emailed: true,
    portal_url: portalUrl,
    spoofFieldsIgnored: spoof,
  };
};

export const handleSendFileToHomeowner = (event, deps = {}) => withIdentity(event, (ctx) => (
  runSendFileToHomeowner({ ...ctx, send: deps.sendViaSesOrSink })
), { write: true, commit: true, ...deps });

export const runSendPortalInvite = async ({
  mapping, body, spoof, client, send,
}) => {
  const email = normalizeEmail(body.email);
  if (!email) return { ok: false, statusCode: 400, error: 'missing_email', spoofFieldsIgnored: spoof };
  const origin = appOrigin(body.appUrl || body.origin);
  const loginUrl = /\/(portal|login)(\/|$)/i.test(origin) ? origin : `${origin}/login`;
  const branding = await resolveEmailBranding(client, {
    tenantId: body.tenant_id || body.tenantId || null,
    senderOverride: body.senderOverride || body.sender_override || null,
  });
  const rendered = renderTransactionalTemplate('portal-invite', {
    tenantName: body.tenantName,
    userName: body.userName,
    userType: body.userType,
    loginUrl,
    branding,
  });
  const mailer = send || sendViaSesOrSink;
  const sendResult = await mailer({
    to: email,
    subject: rendered.subject,
    html: rendered.html,
    text: rendered.text,
    from: branding.from,
    replyTo: branding.replyTo,
  });
  await client.query(
    `INSERT INTO public.email_send_log (
       id, template_name, recipient_email, status, provider, provider_message_id, metadata, created_at
     ) VALUES ($1::uuid, 'send-portal-invite', $2, $3, 'aws_staging', $4, $5::jsonb, now())`,
    [
      randomUUID(),
      email,
      sendResult.results?.[0]?.delivery === 'ses' ? 'sent' : 'sunk',
      sendResult.results?.[0]?.messageId || null,
      JSON.stringify({ application_user_id: mapping.application_user_id, userType: body.userType || null }),
    ],
  ).catch(() => {});
  return {
    ok: true,
    statusCode: 200,
    success: true,
    stagingMode: sendResult.mode,
    spoofFieldsIgnored: spoof,
  };
};

export const handleSendPortalInvite = (event, deps = {}) => withIdentity(event, (ctx) => (
  runSendPortalInvite({ ...ctx, send: deps.sendViaSesOrSink })
), { write: true, commit: true, ...deps });

export const handleHomeownerUploadCheck = async (event) => {
  const body = parseBody(event);
  const spoof = ignoredSpoof(event, body);
  const contractorProfileId = body.contractor_profile_id;
  const fileB64 = String(body.file_base64 || '');
  if (!contractorProfileId || fileB64.length < 100) {
    return { ok: false, statusCode: 400, error: 'invalid body', spoofFieldsIgnored: spoof };
  }
  const mime = String(body.file_mime || 'image/jpeg').slice(0, 60);
  const allowed = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/heic', 'application/pdf']);
  if (!allowed.has(mime)) {
    return { ok: false, statusCode: 400, error: 'unsupported file type', spoofFieldsIgnored: spoof };
  }

  const authHeader = event.headers?.authorization || event.headers?.Authorization || '';
  const bearer = authHeader.match(/^Bearer\s+(.+)$/i)?.[1]?.trim() || '';
  const uploadToken = String(
    body.upload_token
    || body.uploadToken
    || event.headers?.['x-homeowner-upload-token']
    || event.headers?.['X-Homeowner-Upload-Token']
    || '',
  ).trim() || (/^[a-f0-9]{64}$/i.test(bearer) ? bearer : '');

  // Purpose-scoped AWS upload session (replaces Supabase Auth on /h/upload).
  if (uploadToken) {
    let client;
    try {
      const { resolveHomeownerUploadToken } = await import('./homeowner-otp.mjs');
      client = await publicDb(true);
      await client.query('BEGIN');
      await client.query('SET TRANSACTION READ WRITE');
      const session = await resolveHomeownerUploadToken(client, uploadToken);
      if (!session) {
        await client.query('ROLLBACK');
        return { ok: false, statusCode: 401, error: 'invalid session', spoofFieldsIgnored: spoof };
      }
      const result = await insertHomeownerCheckUpload(client, {
        body: {
          ...body,
          lead_id: body.lead_id || session.lead_id,
          contractor_profile_id: contractorProfileId || session.contractor_profile_id,
        },
        homeownerEmail: normalizeEmail(session.email),
        homeownerUserId: null,
        spoof,
        verifiedLead: session.lead
          ? {
            id: session.lead.id,
            homeowner_email: session.lead.homeowner_email || session.email,
            contractor_profile_id: session.lead.contractor_profile_id || session.contractor_profile_id,
          }
          : (session.lead_id ? {
            id: session.lead_id,
            homeowner_email: session.email,
            contractor_profile_id: session.contractor_profile_id,
          } : null),
      });
      if (result.ok) await client.query('COMMIT');
      else await client.query('ROLLBACK');
      return result;
    } catch (error) {
      if (client) {
        try { await client.query('ROLLBACK'); } catch { /* ignore */ }
      }
      return {
        ok: false,
        statusCode: 503,
        error: 'upload failed',
        message: sanitizePublicError(error),
        spoofFieldsIgnored: spoof,
      };
    } finally {
      if (client) {
        try { await client.end(); } catch { /* ignore */ }
      }
    }
  }

  // Prefer Cognito-mapped identity email when present; otherwise require lead access token + email.
  let homeownerEmail = normalizeEmail(body.homeowner_email || body.email);
  let homeownerUserId = null;
  const hasBearer = Boolean(bearer) && bearer.includes('.');

  let client;
  try {
    if (hasBearer) {
      return withIdentity(event, async ({ client: c, mapping, body: b, spoof: s }) => {
        homeownerEmail = normalizeEmail(mapping.email || b.homeowner_email || b.email);
        homeownerUserId = mapping.application_user_id;
        if (!homeownerEmail) {
          return { ok: false, statusCode: 401, error: 'invalid session', spoofFieldsIgnored: s };
        }
        return insertHomeownerCheckUpload(c, {
          body: b,
          homeownerEmail,
          homeownerUserId,
          spoof: s,
        });
      }, { write: true, commit: true });
    }

    // Public staging path: lead access_token proves ownership of the lead email.
    const leadToken = String(body.access_token || body.lead_access_token || '').trim();
    if (!leadToken || !homeownerEmail) {
      return {
        ok: false,
        statusCode: 401,
        error: 'unauthenticated',
        message: 'Upload session token, Cognito session, or lead access_token + homeowner_email required',
        spoofFieldsIgnored: spoof,
      };
    }

    client = await publicDb(true);
    await client.query('BEGIN');
    await client.query('SET TRANSACTION READ WRITE');
    const leadDoc = (await client.query(
      'SELECT public.aws_public_homeowner_claim_by_token($1) AS doc',
      [leadToken],
    )).rows[0]?.doc;
    if (!leadDoc?.ok || !leadDoc.lead) {
      await client.query('ROLLBACK');
      return { ok: false, statusCode: 404, error: 'lead not found', spoofFieldsIgnored: spoof };
    }
    const leadEmail = normalizeEmail(leadDoc.lead.homeowner_email);
    if (leadEmail !== homeownerEmail) {
      await client.query('ROLLBACK');
      return { ok: false, statusCode: 403, error: 'lead does not match this session', spoofFieldsIgnored: spoof };
    }
    if (body.lead_id && String(body.lead_id) !== String(leadDoc.lead.id)) {
      await client.query('ROLLBACK');
      return { ok: false, statusCode: 403, error: 'lead does not match this session', spoofFieldsIgnored: spoof };
    }
    const result = await insertHomeownerCheckUpload(client, {
      body: { ...body, lead_id: body.lead_id || leadDoc.lead.id },
      homeownerEmail,
      homeownerUserId: null,
      spoof,
      verifiedLead: {
        id: leadDoc.lead.id,
        homeowner_email: leadDoc.lead.homeowner_email,
        contractor_profile_id: leadDoc.lead.contractor_profile_id || body.contractor_profile_id,
      },
    });
    if (result.ok) await client.query('COMMIT');
    else await client.query('ROLLBACK');
    return result;
  } catch (error) {
    if (client) {
      try { await client.query('ROLLBACK'); } catch { /* ignore */ }
    }
    return {
      ok: false,
      statusCode: 503,
      error: 'upload failed',
      message: sanitizePublicError(error),
      spoofFieldsIgnored: spoof,
    };
  } finally {
    if (client) {
      try { await client.end(); } catch { /* ignore */ }
    }
  }
};

const insertHomeownerCheckUpload = async (client, {
  body, homeownerEmail, homeownerUserId, spoof, verifiedLead = null,
}) => {
  const profile = (await client.query(
    `SELECT id, user_id, is_directory_listed, directory_opt_in, display_name
     FROM public.contractor_profiles WHERE id = $1::uuid LIMIT 1`,
    [body.contractor_profile_id],
  )).rows[0];
  if (!profile || !profile.is_directory_listed || !profile.directory_opt_in) {
    return { ok: false, statusCode: 403, error: 'contractor not accepting uploads', spoofFieldsIgnored: spoof };
  }

  if (body.lead_id) {
    const lead = verifiedLead || (await client.query(
      `SELECT id, homeowner_email, contractor_profile_id
       FROM public.homeowner_intro_requests WHERE id = $1::uuid LIMIT 1`,
      [body.lead_id],
    )).rows[0];
    if (
      !lead
      || String(lead.contractor_profile_id) !== String(profile.id)
      || normalizeEmail(lead.homeowner_email) !== homeownerEmail
    ) {
      return { ok: false, statusCode: 403, error: 'lead does not match this session', spoofFieldsIgnored: spoof };
    }
  }

  const clean = String(body.file_base64).includes(',')
    ? String(body.file_base64).split(',').pop()
    : String(body.file_base64);
  const bytes = Buffer.from(clean, 'base64');
  if (bytes.length > 15 * 1024 * 1024) {
    return { ok: false, statusCode: 400, error: 'file too large (15 MB max)', spoofFieldsIgnored: spoof };
  }
  const mime = String(body.file_mime || 'image/jpeg').slice(0, 60);
  const ext = String(body.filename || 'upload.jpg').split('.').pop()?.toLowerCase().replace(/[^a-z0-9]/g, '') || 'bin';
  const rel = `homeowner-uploads/${profile.user_id}/${body.lead_id || 'nolead'}/${randomUUID()}.${ext}`;
  const key = s3KeyFor('homeowner-uploads', rel);
  if (!filesBucket() || !key) {
    return { ok: false, statusCode: 503, error: 's3_not_configured', spoofFieldsIgnored: spoof };
  }
  await s3().send(new PutObjectCommand({
    Bucket: filesBucket(),
    Key: key,
    Body: bytes,
    ContentType: mime,
  }));

  const row = (await client.query(
    `SELECT public.aws_public_homeowner_check_upload_insert(
       $1::uuid, $2::uuid, $3::uuid, $4, $5::uuid, $6, $7, $8
     ) AS doc`,
    [
      body.lead_id || null,
      profile.id,
      profile.user_id,
      homeownerEmail,
      homeownerUserId,
      rel,
      mime,
      body.note || null,
    ],
  )).rows[0]?.doc;
  if (!row?.ok || !row.id) {
    return {
      ok: false,
      statusCode: 500,
      error: 'db insert failed',
      detail: row?.error || null,
      spoofFieldsIgnored: spoof,
    };
  }

  return { ok: true, statusCode: 200, id: row.id, spoofFieldsIgnored: spoof };
};

export const handleGetCheckImageUrls = async (event) => withIdentity(event, async ({
  client, body, spoof,
}) => {
  const checkId = body.checkId || body.check_id;
  if (!checkId) return { ok: false, statusCode: 400, error: 'missing_check_id', spoofFieldsIgnored: spoof };
  const row = (await client.query(
    `SELECT id, front_image_path, back_image_path
     FROM public.check_intake_items WHERE id = $1::uuid LIMIT 1`,
    [checkId],
  )).rows[0];
  if (!row) return { ok: false, statusCode: 404, error: 'not_found', spoofFieldsIgnored: spoof };

  const sign = async (path) => {
    if (!path) return null;
    const rel = normalizePath(path, 'claim-files');
    const key = s3KeyFor('claim-files', rel);
    if (!key || !filesBucket()) return null;
    try {
      return await getSignedUrl(
        s3(),
        new GetObjectCommand({ Bucket: filesBucket(), Key: key }),
        { expiresIn: 300 },
      );
    } catch {
      return null;
    }
  };

  const frontUrl = await sign(row.front_image_path);
  const backUrl = await sign(row.back_image_path);
  return {
    ok: true,
    statusCode: 200,
    checkId: row.id,
    check_id: row.id,
    frontUrl,
    backUrl,
    front_url: frontUrl,
    back_url: backUrl,
    spoofFieldsIgnored: spoof,
  };
});

export const handlePublicContractorDirectory = async (event) => {
  const body = parseBody(event);
  const spoof = ignoredSpoof(event, body);
  const action = body.action || 'search';
  let client;
  try {
    client = await publicDb(false);
    if (action === 'get' && body.id) {
      const row = (await client.query(
        `SELECT id, display_name, bio, tier, is_directory_listed, directory_opt_in
         FROM public.contractor_profiles
         WHERE id = $1::uuid AND COALESCE(is_directory_listed, false) = true
         LIMIT 1`,
        [body.id],
      )).rows[0];
      return { ok: true, statusCode: 200, contractor: row || null, spoofFieldsIgnored: spoof };
    }
    const q = String(body.q || body.query || '').trim();
    const rows = (await client.query(
      `SELECT id, display_name, bio, tier
       FROM public.contractor_profiles
       WHERE COALESCE(is_directory_listed, false) = true
         AND COALESCE(directory_opt_in, false) = true
         AND ($1 = '' OR display_name ILIKE '%' || $1 || '%')
       ORDER BY display_name ASC
       LIMIT 50`,
      [q],
    )).rows;
    return { ok: true, statusCode: 200, contractors: rows, spoofFieldsIgnored: spoof };
  } catch (error) {
    return {
      ok: false,
      statusCode: 503,
      error: 'directory_failed',
      message: sanitizePublicError(error),
      spoofFieldsIgnored: spoof,
    };
  } finally {
    if (client) {
      try { await client.end(); } catch { /* ignore */ }
    }
  }
};

export const handleLookupPartnerCodePublic = async (event) => {
  const body = parseBody(event);
  const spoof = ignoredSpoof(event, body);
  const code = String(body.code || body.partner_code || '').trim();
  if (!code) return { ok: false, statusCode: 400, error: 'missing_code', spoofFieldsIgnored: spoof };
  let client;
  try {
    client = await publicDb(false);
    const row = (await client.query(
      `SELECT public.lookup_tenant_by_partner_code($1) AS tenant`,
      [code],
    )).rows[0];
    return { ok: true, statusCode: 200, tenant: row?.tenant || null, spoofFieldsIgnored: spoof };
  } catch (error) {
    return {
      ok: false,
      statusCode: 503,
      error: 'lookup_failed',
      message: sanitizePublicError(error),
      spoofFieldsIgnored: spoof,
    };
  } finally {
    if (client) {
      try { await client.end(); } catch { /* ignore */ }
    }
  }
};

const copyHomeownerUploadToClaimFiles = async (tenantId, claimId, srcPath) => {
  const srcRel = normalizePath(srcPath, 'homeowner-uploads') || String(srcPath || '').replace(/^\/+/, '');
  const filename = srcRel.split('/').pop() || 'check';
  const destRel = `${tenantId}/${claimId}/homeowner-checks/${Date.now()}-${filename}`;
  const fromKey = s3KeyFor('homeowner-uploads', srcRel);
  const toKey = s3KeyFor('claim-files', destRel);
  if (!fromKey || !toKey || !filesBucket()) {
    throw new Error('s3_not_configured');
  }
  await s3().send(new CopyObjectCommand({
    Bucket: filesBucket(),
    CopySource: encodeURI(`${filesBucket()}/${fromKey}`),
    Key: toKey,
  }));
  return destRel;
};

/**
 * Staff attach of a homeowner ledger upload onto a claim/check.
 * Ignores browser-supplied amount; uses homeowner_ledger_check_uploads.amount_estimate.
 * Does not execute deposits.
 */
export const handleHomeownerLedgerAttachUpload = async (event) => withIdentityWrite(event, async ({
  client, mapping, body, spoof,
}) => {
  const uploadId = body.upload_id || body.uploadId;
  const claimId = body.claim_id || body.claimId || null;
  if (!uploadId) {
    return { ok: false, statusCode: 400, error: 'missing_params', spoofFieldsIgnored: spoof };
  }

  const up = (await client.query(
    `SELECT * FROM public.homeowner_ledger_check_uploads WHERE id = $1::uuid LIMIT 1`,
    [uploadId],
  )).rows[0];
  if (!up) return { ok: false, statusCode: 404, error: 'upload_not_found', spoofFieldsIgnored: spoof };
  if (up.status === 'attached') {
    return {
      ok: false,
      statusCode: 409,
      error: 'already_attached',
      check_id: up.attached_check_id,
      spoofFieldsIgnored: spoof,
    };
  }

  let claimNumber = null;
  if (claimId) {
    const claim = (await client.query(
      `SELECT id, org_id AS tenant_id, claim_number FROM public.claims WHERE id = $1::uuid LIMIT 1`,
      [claimId],
    )).rows[0];
    if (!claim) return { ok: false, statusCode: 404, error: 'claim_not_found', spoofFieldsIgnored: spoof };
    if (String(claim.tenant_id) !== String(up.tenant_id)) {
      return { ok: false, statusCode: 403, error: 'tenant_mismatch', spoofFieldsIgnored: spoof };
    }
    claimNumber = claim.claim_number;
  }

  const membership = (await client.query(
    `SELECT user_id FROM public.tenant_users
     WHERE user_id = $1::uuid AND tenant_id = $2::uuid LIMIT 1`,
    [mapping.application_user_id, up.tenant_id],
  )).rows[0];
  if (!membership) return { ok: false, statusCode: 403, error: 'forbidden', spoofFieldsIgnored: spoof };

  const amount = up.amount_estimate ?? null;
  const copied = await copyHomeownerUploadToClaimFiles(
    up.tenant_id,
    claimId || 'unlinked',
    up.front_path,
  );
  const backCopied = up.back_path
    ? await copyHomeownerUploadToClaimFiles(up.tenant_id, claimId || 'unlinked', up.back_path)
    : null;

  const check = (await client.query(
    `INSERT INTO public.check_intake_items (
       claim_id, tenant_id, uploaded_by, front_image_path, back_image_path,
       amount, status, check_stage, check_source
     ) VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5, $6, 'uploaded', 'review', 'insurance')
     RETURNING id`,
    [claimId, up.tenant_id, mapping.application_user_id, copied, backCopied, amount],
  )).rows[0];

  await client.query(
    `UPDATE public.homeowner_ledger_check_uploads
     SET status = 'attached',
         attached_check_id = $2::uuid,
         claim_id = $3::uuid,
         reviewed_by = $4::uuid,
         reviewed_at = now()
     WHERE id = $1::uuid`,
    [uploadId, check.id, claimId, mapping.application_user_id],
  );

  if (up.token_id && claimId) {
    await client.query(
      `UPDATE public.homeowner_ledger_tokens
       SET claim_id = $2::uuid
       WHERE id = $1::uuid AND claim_id IS NULL`,
      [up.token_id, claimId],
    );
  }

  await client.query(
    `INSERT INTO public.homeowner_ledger_events (
       tenant_id, claim_id, event_type, amount, actor_label, payload_json
     ) VALUES ($1::uuid, $2::uuid, 'homeowner_upload_attached', $3, 'Staff', $4::jsonb)`,
    [
      up.tenant_id,
      claimId,
      amount,
      JSON.stringify({ upload_id: uploadId, check_id: check.id, claim_number: claimNumber }),
    ],
  );

  return {
    ok: true,
    statusCode: 200,
    check_id: check.id,
    claim_id: claimId,
    amount_source: 'homeowner_ledger_check_uploads.amount_estimate',
    clientAmountIgnored: Object.prototype.hasOwnProperty.call(body, 'amount'),
    spoofFieldsIgnored: spoof,
  };
});
