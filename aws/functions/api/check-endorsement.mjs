/**
 * Check Command Center / public Endorse workflow (Class A).
 * Ports Lovable check-endorsement actions onto Cognito + Resend (gated) / sink.
 * Auto-advance to Ready for Deposit is gated by AWS_ENDORSEMENT_AUTO_ADVANCE.
 * Official endorsed rear JPEG must exist before workflow Ready is applied.
 * Does not trigger payment-direction disbursement, CheckAlt, or Moov.
 */
import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import pg from 'pg';
import { parseBody, ignoredSpoof, withIdentity, withIdentityWrite } from './data.mjs';
import { APP_USER_ID_GUC } from './cognito.mjs';
import { loadDatabaseCredentials } from './secrets.mjs';
import { loadProviderSecrets } from './provider-secrets.mjs';
import { buildClientConfig, buildWriteClientConfig, sanitizePublicError } from './db-health.mjs';
import { sendViaSesOrSink } from './email.mjs';
import { renderTransactionalTemplate } from './email-templates.mjs';
import { renderChecksOpsEmail } from './email-layout.mjs';
import { resolveEmailBranding } from './email-branding.mjs';
import {
  allowDepositAdvance,
  endorsementAutoAdvanceEnabled,
  endorsementFromAddress,
  endorsementResendEnabled,
  INELIGIBLE_AUTO_ADVANCE_STATUSES,
  isSuccessfulEndorsementDelivery,
  sendViaResend,
} from './endorsement-parity.mjs';
import {
  afterGenuineEndorsementSigned,
  compositeEndorsementSignatures,
  invalidateOfficialRearImage,
  requireDrawnSignature,
} from './endorsement-composite.mjs';
import { isCheckAltArtifactPath } from './providers/production/checkalt-image-compliance.mjs';
import { downloadClaimFileBytes } from './providers/production/checkalt-images.mjs';
import {
  evaluateRearImageFreshness,
  loadCheckEndorsements,
  loadCheckPayees,
} from './providers/production/checkalt-eligibility.mjs';
import {
  decideReadyTransition,
  evaluateEndorsementMath,
  isActiveLossDraft,
  isContractorPayee as isContractorPayeeType,
  isEndorsementSatisfied,
} from './endorsement-completion.mjs';

const { Client } = pg;

export const PUBLIC_ENDORSEMENT_ACTIONS = new Set([
  'get_endorsement_data',
  'submit_endorsement',
  'reject_endorsement',
]);

export const AUTH_ENDORSEMENT_ACTIONS = new Set([
  'send_endorsement_request',
  'sign_in_person',
  'mark_internal_signed',
  'waive_endorsement',
  'force_complete_endorsements',
  'finalize_existing_endorsements',
]);

export const DEFAULT_CONSENT_TEXT = 'I agree to use electronic records and electronic signatures for this endorsement. I confirm my identity as the named payee, intend my electronic signature to be legally binding, and authorize the electronic endorsement of this insurance check payment. I understand I may decline to sign electronically and request another process.';

export const RATE_LIMIT_MS = 5 * 60 * 1000;

/**
 * A public /endorse link is valid for 30 days from when it was (re)sent
 * (owner decision 2026-10-31, audit 2026-10-29 finding 22). Sending or
 * resending stamps check_endorsements.token_expires_at (and the payee's
 * endorsement_token_expires_at) to send time + 30 days, so a resend restarts
 * the clock for the same token. The public routes refuse a link at or past
 * that time with 410 link_expired.
 */
export const ENDORSEMENT_LINK_TTL_DAYS = 30;
export const ENDORSEMENT_LINK_TTL_MS = ENDORSEMENT_LINK_TTL_DAYS * 24 * 60 * 60 * 1000;
export const ENDORSEMENT_LINK_EXPIRED_CODE = 'link_expired';
export const ENDORSEMENT_LINK_EXPIRED_MESSAGE = 'This endorsement link has expired. Ask the sender to resend it.';

/**
 * SQL 194 (owner 2026-12-14: "Edit expiration days here"): a check may set how many days its links work
 * (check_intake_items.endorsement_link_days, 1-365); anything else is the 30 days above.
 */
export const ENDORSEMENT_LINK_MIN_DAYS = 1;
export const ENDORSEMENT_LINK_MAX_DAYS = 365;
export const endorsementLinkDays = (value) => {
  const days = Number(value);
  return Number.isInteger(days) && days >= ENDORSEMENT_LINK_MIN_DAYS && days <= ENDORSEMENT_LINK_MAX_DAYS
    ? days
    : ENDORSEMENT_LINK_TTL_DAYS;
};

export const endorsementLinkExpiresAt = (issuedAt = Date.now(), days = ENDORSEMENT_LINK_TTL_DAYS) => (
  new Date(new Date(issuedAt).getTime() + endorsementLinkDays(days) * 24 * 60 * 60 * 1000).toISOString()
);

/** SQL 194: the most an edited endorsement email message may hold (check_endorsements.email_message CHECK). */
export const ENDORSEMENT_MESSAGE_MAX_LENGTH = 2000;

const timeMs = (value) => {
  if (value === null || value === undefined || value === '') return null;
  const ms = new Date(value).getTime();
  return Number.isNaN(ms) ? Number.NaN : ms;
};

/**
 * When the row's link stops working (epoch ms), or null when the row carries no
 * issue time at all. token_expires_at wins; a link sent before expiry was stamped
 * falls back to request_sent_at + 30 days. An unreadable timestamp fails closed.
 */
export const endorsementLinkExpiryMs = (row) => {
  const explicit = timeMs(row?.token_expires_at);
  if (explicit !== null) return Number.isNaN(explicit) ? 0 : explicit;
  const sent = timeMs(row?.request_sent_at);
  if (sent === null) return null;
  return Number.isNaN(sent) ? 0 : sent + ENDORSEMENT_LINK_TTL_MS;
};

export const isEndorsementLinkExpired = (row, now = Date.now()) => {
  const expiry = endorsementLinkExpiryMs(row);
  return expiry !== null && now >= expiry;
};

const linkExpiredResult = (spoof) => ({
  ok: false,
  statusCode: 410,
  error: ENDORSEMENT_LINK_EXPIRED_MESSAGE,
  code: ENDORSEMENT_LINK_EXPIRED_CODE,
  spoofFieldsIgnored: spoof,
});

const nowFrom = (deps = {}) => (typeof deps.now === 'function' ? deps.now() : Date.now());

export const denyDepositAdvance = () => ({
  depositAdvanceDenied: true,
  advance_check_on_endorsement_complete: 'denied',
  newStatus: null,
  readyForDeposit: false,
  approvedForDeposit: false,
  paymentDirectionTriggered: false,
});

export const evaluateEndorsementCompletion = (rows = []) => {
  const math = evaluateEndorsementMath(rows);
  if (!rows.length) return { allSigned: false, anyRejected: false, ...denyDepositAdvance() };
  return {
    allSigned: math.allRequiredSatisfied && !math.anyRejected,
    anyRejected: math.anyRejected,
    ...denyDepositAdvance(),
  };
};

export const isContractorPayee = isContractorPayeeType;

export const endorsementRateLimited = (requestSentAt, now = Date.now()) => {
  if (!requestSentAt) return false;
  const last = new Date(requestSentAt).getTime();
  if (Number.isNaN(last)) return false;
  return (now - last) < RATE_LIMIT_MS;
};

export const clientIpFromEvent = (event) => {
  const headers = event?.headers || {};
  const lower = Object.fromEntries(Object.entries(headers).map(([k, v]) => [String(k).toLowerCase(), v]));
  const forwarded = String(lower['x-forwarded-for'] || '').split(',')[0].trim();
  return forwarded || lower['cf-connecting-ip'] || null;
};

export const userAgentFromEvent = (event) => {
  const headers = event?.headers || {};
  const lower = Object.fromEntries(Object.entries(headers).map(([k, v]) => [String(k).toLowerCase(), v]));
  return lower['user-agent'] || null;
};

const appUrl = () => String(
  process.env.APP_PUBLIC_URL || process.env.SIGN_BASE_URL || 'https://staging.checksops.com',
).replace(/\/$/, '');

const publicDb = async (write, deps = {}) => {
  if (deps.client) return { client: deps.client, owned: false };
  const loadCredentials = deps.loadDatabaseCredentials || loadDatabaseCredentials;
  const createClient = deps.createClient || ((config) => new Client(config));
  const credentials = await loadCredentials();
  const config = write
    ? buildWriteClientConfig(credentials, { queryTimeoutMillis: 12000 })
    : buildClientConfig(credentials, { queryTimeoutMillis: 8000 });
  const client = createClient(config);
  await client.connect();
  return { client, owned: true };
};

const safeQuery = async (client, sql, params = []) => {
  try {
    return await client.query(sql, params);
  } catch {
    return { rows: [], rowCount: 0 };
  }
};

/**
 * Email status next to each payee (owner 2026-11-19: "Yeah build 1 and 2": delivered or bounced, and when
 * the payee opened the link). Both are bookkeeping and never change what the request or the endorsement
 * page answers: a missing SQL 170 function, a read-only connection or any other error is swallowed. Inside
 * a transaction the call runs under a savepoint, so its failure cannot abort the caller's transaction.
 */
const bestEffortCall = async (client, sql, params) => {
  let savepoint = false;
  try {
    await client.query('SAVEPOINT endorsement_email_status');
    savepoint = true;
  } catch { /* not in a transaction block: a failed statement aborts nothing */ }
  try {
    const result = await client.query(sql, params);
    if (savepoint) await client.query('RELEASE SAVEPOINT endorsement_email_status');
    return { ok: true, rows: result?.rows || [] };
  } catch {
    if (savepoint) {
      try {
        await client.query('ROLLBACK TO SAVEPOINT endorsement_email_status');
        await client.query('RELEASE SAVEPOINT endorsement_email_status');
      } catch { /* ignore */ }
    }
    return { ok: false, rows: [] };
  }
};

// The Resend email id of the payee's request, so its delivery reports (email-queue.mjs handleResendWebhook)
// find the row. Only a real Resend send has one; a sink or SES send is not tracked.
export const recordEndorsementEmailSent = async (client, endorsementId, sendResult) => {
  const messageId = typeof sendResult?.messageId === 'string' ? sendResult.messageId.trim() : '';
  if (!endorsementId || sendResult?.mode !== 'resend' || !messageId) return false;
  const result = await bestEffortCall(
    client,
    'SELECT public.aws_endorsement_email_sent($1::uuid, $2) AS tracked',
    [endorsementId, messageId],
  );
  return result.ok && result.rows[0]?.tracked === true;
};

// The payee opened their endorsement page (the token link). Staff and tenant views never reach this path.
export const recordEndorsementLinkOpened = async (client, endorsementId) => {
  if (!endorsementId) return false;
  const result = await bestEffortCall(
    client,
    'SELECT public.aws_endorsement_link_opened($1::uuid) AS opens',
    [endorsementId],
  );
  return result.ok && Number(result.rows[0]?.opens || 0) > 0;
};

// The page load reads on a read-only connection; the open is recorded on its own short write connection
// (or the injected client in tests). Never throws.
const recordLinkOpenedFromPage = async (endorsementId, deps = {}) => {
  let opened;
  try {
    opened = await publicDb(true, deps);
    return await recordEndorsementLinkOpened(opened.client, endorsementId);
  } catch {
    return false;
  } finally {
    if (opened?.owned) {
      try { await opened.client.end(); } catch { /* ignore */ }
    }
  }
};

export const classifyPersistFailure = (error, meta = {}) => ({
  statement: meta.statement || null,
  table: meta.table || error?.table || null,
  column: error?.column || null,
  constraint: error?.constraint || null,
  schema: error?.schema || null,
  code: error?.code || null,
  message: sanitizePublicError(error).slice(0, 300),
  transactionState: 'aborted',
});

export const persistAutoAdvanceWrite = async (client, sql, params, meta) => {
  try {
    return await client.query(sql, params);
  } catch (error) {
    const persistError = classifyPersistFailure(error, meta);
    const wrapped = new Error(persistError.message);
    wrapped.code = persistError.code;
    wrapped.persistError = persistError;
    throw wrapped;
  }
};

const persistFailed = (check, result, persistError) => ({
  ...result,
  ok: false,
  statusCode: 503,
  success: false,
  error: 'auto_advance_persist_failed',
  persistError,
  depositAdvanceDenied: true,
  advance_check_on_endorsement_complete: 'persist_failed',
  newStatus: check?.status || null,
  readyForDeposit: false,
  approvedForDeposit: false,
});

export const updateOptionalClaimCheckStage = async (client, checkId) => {
  const linked = await persistAutoAdvanceWrite(
    client,
    `SELECT id FROM public.claim_checks WHERE check_intake_item_id = $1::uuid LIMIT 1`,
    [checkId],
    { statement: 'SELECT claim_checks', table: 'claim_checks' },
  );
  if (!linked.rowCount) {
    return { skipped: true, rowCount: 0 };
  }
  return persistAutoAdvanceWrite(
    client,
    `UPDATE public.claim_checks
     SET check_stage = 'ready_for_deposit', updated_at = now()
     WHERE check_intake_item_id = $1::uuid`,
    [checkId],
    { statement: 'UPDATE claim_checks', table: 'claim_checks' },
  );
};

const canWriteTenant = async (client, tenantId) => {
  if (!tenantId) return false;
  const ok = (await safeQuery(
    client,
    'SELECT public.aws_can_write_tenant($1::uuid) AS ok',
    [tenantId],
  )).rows[0]?.ok;
  return ok === true;
};

const loadCheckForEndorsement = async (client, endorsement) => {
  if (!endorsement?.check_id) return {};
  return (await safeQuery(
    client,
    `SELECT id, tenant_id, claim_id, carrier_name, check_number, amount, status,
            deposit_recommendation, check_stage, deposited_at,
            back_image_path, back_image_original_path, back_image_deposit_path,
            endorsement_render_meta
     FROM public.check_intake_items WHERE id = $1::uuid LIMIT 1`,
    [endorsement.check_id],
  )).rows[0] || {};
};

const loadEndorsementById = async (client, id) => (
  (await client.query(
    `SELECT * FROM public.check_endorsements WHERE id = $1::uuid LIMIT 1`,
    [id],
  )).rows[0] || null
);

const loadEndorsementByPayee = async (client, payeeId) => (
  (await safeQuery(
    client,
    `SELECT * FROM public.check_endorsements
     WHERE payee_id = $1::uuid
     ORDER BY updated_at DESC NULLS LAST
     LIMIT 1`,
    [payeeId],
  )).rows[0] || null
);

const createEndorsementFromPayee = async (client, payee, extras = {}) => {
  const created = (await client.query(
    `INSERT INTO public.check_endorsements (
       check_id, tenant_id, payee_id, payee_name, payee_type,
       status, signature_method, contact_email, contact_phone
     ) VALUES (
       $1::uuid, $2::uuid, $3::uuid, $4, $5, $6, $7, $8, $9
     )
     RETURNING *`,
    [
      payee.check_id,
      payee.tenant_id || extras.tenant_id || null,
      payee.id,
      payee.payee_name,
      payee.payee_type || 'other',
      extras.status || 'pending',
      extras.signature_method || 'portal',
      payee.contact_email || extras.email || null,
      payee.contact_phone || extras.phone || null,
    ],
  )).rows[0];
  return created;
};

const resolveEndorsementId = async (client, body) => {
  let endorsementId = body.endorsementId || body.endorsement_id;
  const payeeId = body.payeeId || body.payee_id;
  if (endorsementId) return endorsementId;
  if (!payeeId) return null;
  const existing = await loadEndorsementByPayee(client, payeeId);
  if (existing) return existing.id;
  const payee = (await safeQuery(
    client,
    `SELECT * FROM public.check_payees WHERE id = $1::uuid LIMIT 1`,
    [payeeId],
  )).rows[0];
  if (!payee) return null;
  const created = await createEndorsementFromPayee(client, payee, body);
  return created?.id || null;
};

const rotateToken = () => randomUUID();

const updatePayeeSigned = async (client, endorsement, { status, token, image, signedAt }) => {
  if (endorsement.payee_id) {
    await safeQuery(
      client,
      `UPDATE public.check_payees
       SET endorsement_status = $2,
           endorsed_at = COALESCE($3::timestamptz, endorsed_at),
           endorsement_image_path = COALESCE($4, endorsement_image_path),
           endorsement_token = COALESCE($5, endorsement_token),
           endorsement_token_expires_at = NULL,
           updated_at = now()
       WHERE id = $1::uuid`,
      [endorsement.payee_id, status, signedAt || null, image || null, token || null],
    );
    return;
  }
  await safeQuery(
    client,
    `UPDATE public.check_payees
     SET endorsement_status = $3,
         endorsed_at = COALESCE($4::timestamptz, endorsed_at),
         endorsement_image_path = COALESCE($5, endorsement_image_path),
         endorsement_token = COALESCE($6, endorsement_token),
         endorsement_token_expires_at = NULL,
         updated_at = now()
     WHERE check_id = $1::uuid AND payee_name = $2`,
    [endorsement.check_id, endorsement.payee_name, status, signedAt || null, image || null, token || null],
  );
};

const auditEndorsement = async (client, row) => {
  await safeQuery(
    client,
    `INSERT INTO public.endorsement_audit_log (
       endorsement_id, check_id, event_type, event_description, event_data, actor_id, ip_address, user_agent
     ) VALUES ($1::uuid, $2::uuid, $3, $4, $5::jsonb, $6::uuid, $7, $8)`,
    [
      row.endorsement_id,
      row.check_id,
      row.event_type,
      row.event_description,
      JSON.stringify(row.event_data || {}),
      row.actor_id || null,
      row.ip_address || null,
      row.user_agent || null,
    ],
  );
  await safeQuery(
    client,
    `INSERT INTO public.check_audit_log (
       check_id, event_type, event_description, event_data, actor_id, tenant_id
     ) VALUES ($1::uuid, $2, $3, $4::jsonb, $5::uuid, $6::uuid)`,
    [
      row.check_id,
      row.check_event_type || row.event_type,
      row.event_description,
      JSON.stringify(row.event_data || {}),
      row.actor_id || null,
      row.tenant_id || null,
    ],
  );
};

const evaluateCompletionState = async (client, checkId) => {
  const rows = (await safeQuery(
    client,
    `SELECT status, payee_type FROM public.check_endorsements WHERE check_id = $1::uuid`,
    [checkId],
  )).rows;
  return evaluateEndorsementCompletion(rows);
};

const applyRejectedWorkflow = async (client, checkId, result) => {
  const check = await loadCheckForEndorsement(client, { check_id: checkId });
  const ineligible = INELIGIBLE_AUTO_ADVANCE_STATUSES.has(String(check.status || ''))
    || Boolean(check.deposited_at);
  if (!ineligible) {
    await safeQuery(
      client,
      `UPDATE public.check_intake_items
       SET status = 'needs_review', updated_at = now()
       WHERE id = $1::uuid
         AND deposited_at IS NULL
         AND status IS DISTINCT FROM 'deposited'`,
      [checkId],
    );
  }
  return { ...result, newStatus: ineligible ? check.status || null : 'needs_review' };
};

export const applyAutoAdvanceIfEligible = async (client, checkId, result, { officialRearReady = false } = {}) => {
  const check = await loadCheckForEndorsement(client, { check_id: checkId });
  const ineligible = INELIGIBLE_AUTO_ADVANCE_STATUSES.has(String(check.status || ''))
    || Boolean(check.deposited_at);

  if (result.anyRejected) {
    return applyRejectedWorkflow(client, checkId, result);
  }

  if (!result.allSigned || !endorsementAutoAdvanceEnabled()) {
    return result;
  }
  const readyDecision = decideReadyTransition(check, {
    allRequiredSatisfied: result.allSigned,
    anyRejected: result.anyRejected,
  });
  if (readyDecision.action === 'hold_loss_draft' || isActiveLossDraft(check)) {
    return {
      ...result,
      depositAdvanceDenied: true,
      advance_check_on_endorsement_complete: 'held_loss_draft',
      newStatus: check.status || 'loss_draft_required',
    };
  }
  if (ineligible) {
    return {
      ...result,
      depositAdvanceDenied: true,
      advance_check_on_endorsement_complete: 'skipped_ineligible',
      newStatus: check.status || null,
    };
  }
  if (!officialRearReady) {
    return {
      ...result,
      depositAdvanceDenied: true,
      advance_check_on_endorsement_complete: 'blocked_official_rear_missing',
      officialRearReady: false,
      newStatus: check.status || null,
    };
  }

  if (String(check.deposit_recommendation || '') === 'branch_deposit_recommended') {
    if (check.status === 'branch_deposit_required') {
      return {
        ...result,
        ...allowDepositAdvance('branch_deposit_required'),
        advance_check_on_endorsement_complete: 'already_ready',
      };
    }
    try {
      await persistAutoAdvanceWrite(
        client,
        `UPDATE public.check_intake_items
         SET status = 'branch_deposit_required', updated_at = now()
         WHERE id = $1::uuid
           AND deposited_at IS NULL
           AND status IS DISTINCT FROM 'deposited'`,
        [checkId],
        { statement: 'check_intake_items.update', table: 'check_intake_items' },
      );
      await persistAutoAdvanceWrite(
        client,
        `INSERT INTO public.check_audit_log (
           check_id, event_type, event_description, event_data, tenant_id
         ) VALUES (
           $1::uuid, 'all_endorsements_complete',
           'All endorsements complete — routed to branch deposit workflow',
           $2::jsonb, $3::uuid
         )`,
        [checkId, JSON.stringify({ deposit_path: 'branch_deposit_required' }), check.tenant_id || null],
        { statement: 'INSERT check_audit_log', table: 'check_audit_log' },
      );
    } catch (error) {
      return persistFailed(check, result, error.persistError || classifyPersistFailure(error, {
        statement: 'check_intake_items.update',
        table: 'check_intake_items',
      }));
    }
    return { ...result, ...allowDepositAdvance('branch_deposit_required') };
  }

  const alreadyReady = check.status === 'approved_for_deposit'
    && String(check.deposit_recommendation || '') === 'ready_for_deposit';
  if (alreadyReady) {
    if (String(check.check_stage || '') !== 'ready_for_deposit') {
      try {
        await persistAutoAdvanceWrite(
          client,
          `UPDATE public.check_intake_items
           SET check_stage = 'ready_for_deposit', updated_at = now()
           WHERE id = $1::uuid
             AND deposited_at IS NULL
             AND status IS DISTINCT FROM 'deposited'
             AND status IS DISTINCT FROM 'voided'
             AND status IS DISTINCT FROM 'loss_draft_required'`,
          [checkId],
          { statement: 'check_intake_items.update', table: 'check_intake_items' },
        );
        await updateOptionalClaimCheckStage(client, checkId);
      } catch (error) {
        return persistFailed(check, result, error.persistError || classifyPersistFailure(error, {
          statement: 'check_intake_items.update',
          table: 'check_intake_items',
        }));
      }
    }
    return {
      ...result,
      ...allowDepositAdvance('approved_for_deposit'),
      advance_check_on_endorsement_complete: 'already_ready',
    };
  }

  try {
    await persistAutoAdvanceWrite(
      client,
      `UPDATE public.check_intake_items
       SET status = 'approved_for_deposit',
           deposit_recommendation = 'ready_for_deposit',
           check_stage = 'ready_for_deposit',
           updated_at = now()
       WHERE id = $1::uuid
         AND deposited_at IS NULL
         AND status IS DISTINCT FROM 'deposited'
         AND status IS DISTINCT FROM 'voided'
         AND status IS DISTINCT FROM 'loss_draft_required'
         AND check_stage IS DISTINCT FROM 'loss_draft'`,
      [checkId],
      { statement: 'check_intake_items.update', table: 'check_intake_items' },
    );
    await updateOptionalClaimCheckStage(client, checkId);
    await persistAutoAdvanceWrite(
      client,
      `INSERT INTO public.check_audit_log (
         check_id, event_type, event_description, event_data, tenant_id
       ) VALUES (
         $1::uuid, 'all_endorsements_complete',
         'All endorsements complete — ready for deposit',
         $2::jsonb, $3::uuid
       )`,
      [
        checkId,
        JSON.stringify({
          status: 'approved_for_deposit',
          deposit_recommendation: 'ready_for_deposit',
          check_stage: 'ready_for_deposit',
        }),
        check.tenant_id || null,
      ],
      { statement: 'INSERT check_audit_log', table: 'check_audit_log' },
    );
  } catch (error) {
    return persistFailed(check, result, error.persistError || classifyPersistFailure(error, {
      statement: 'check_intake_items.update',
      table: 'check_intake_items',
    }));
  }
  return { ...result, ...allowDepositAdvance('approved_for_deposit') };
};

const officialRearObjectExists = async (rel, deps = {}) => {
  if (!rel) return false;
  if (typeof deps.objectExists === 'function') {
    return Boolean(await deps.objectExists(rel));
  }
  const download = deps.downloadClaimFile || downloadClaimFileBytes;
  try {
    const bytes = await download(rel, deps);
    return Boolean(bytes?.length);
  } catch {
    return false;
  }
};

/**
 * Reuse a current official rear instead of regenerating.
 * Does not mutate endorsements or payees. Fail-closed when the deposit path
 * is missing, not a CheckAlt artifact, stale vs endorsement fingerprint, or
 * the object does not exist.
 */
export const reuseExistingOfficialRear = async (client, check, deps = {}) => {
  const deposit = check?.back_image_deposit_path;
  if (!deposit || !isCheckAltArtifactPath(deposit)) {
    return { ok: false, error: 'official_rear_missing', reused: false };
  }
  if (!check?.id || !check?.tenant_id) {
    return { ok: false, error: 'official_rear_missing', reused: false };
  }
  const payees = await (deps.loadCheckPayees
    ? deps.loadCheckPayees(check.id, check.tenant_id)
    : loadCheckPayees(client, check.id, check.tenant_id));
  const endorsements = await (deps.loadCheckEndorsements
    ? deps.loadCheckEndorsements(check.id, check.tenant_id)
    : loadCheckEndorsements(client, check.id, check.tenant_id));
  const freshness = evaluateRearImageFreshness(check, payees, endorsements);
  if (!freshness.ok) {
    return { ok: false, error: freshness.error || 'official_rear_stale', reused: false };
  }
  if (!await officialRearObjectExists(deposit, deps)) {
    return { ok: false, error: 'official_rear_missing', reused: false };
  }
  return {
    ok: true,
    reused: true,
    back_image_deposit_path: deposit,
    endorsed_back_image_path: deposit,
  };
};

export const finalizeEndorsementState = async (client, checkId, {
  refreshOfficialRear = false,
  compositeDeps = {},
} = {}) => {
  const evaluation = await evaluateCompletionState(client, checkId);
  const check = await loadCheckForEndorsement(client, { check_id: checkId });
  const ineligible = INELIGIBLE_AUTO_ADVANCE_STATUSES.has(String(check.status || ''))
    || Boolean(check.deposited_at);

  if (ineligible) {
    if (evaluation.anyRejected) {
      return { ...evaluation, newStatus: check.status || null };
    }
    return {
      ...evaluation,
      depositAdvanceDenied: true,
      advance_check_on_endorsement_complete: evaluation.allSigned ? 'skipped_ineligible' : 'denied',
      newStatus: check.status || null,
      officialRearReady: false,
    };
  }

  if (evaluation.anyRejected) {
    if (refreshOfficialRear) {
      await invalidateOfficialRearImage(client, checkId, compositeDeps);
    }
    return applyRejectedWorkflow(client, checkId, evaluation);
  }

  let composited = null;
  if (refreshOfficialRear) {
    const signed = await afterGenuineEndorsementSigned(client, checkId, {
      ...compositeDeps,
      skipComposite: !evaluation.allSigned,
    });
    composited = signed.composited;
  } else if (evaluation.allSigned) {
    const existing = await reuseExistingOfficialRear(client, check, compositeDeps);
    if (existing.ok) {
      composited = existing;
    } else {
      composited = await compositeEndorsementSignatures({
        client,
        checkId,
        deps: compositeDeps,
      });
    }
  }

  const officialRearReady = Boolean(
    composited?.ok
    && (composited.back_image_deposit_path || composited.endorsed_back_image_path),
  );
  const advanced = await applyAutoAdvanceIfEligible(client, checkId, evaluation, { officialRearReady });
  return { ...advanced, composited, officialRearReady };
};

const bindPublicWriter = async (client, endorsement) => {
  const actorId = endorsement?.uploaded_by || endorsement?.actor_id || null;
  if (!actorId) return false;
  await client.query('SELECT set_config($1, $2, true)', [APP_USER_ID_GUC, String(actorId)]);
  return true;
};

// The token lookup function returns token_expires_at but not request_sent_at. A link
// sent before expiry was stamped has token_expires_at NULL; read its send time so the
// 30 days still run from when it was sent. Best effort: an unreadable row keeps NULL.
const withLegacySentAt = async (client, row) => {
  if (!row?.id || row.token_expires_at || row.request_sent_at !== undefined) return row;
  const sent = (await safeQuery(
    client,
    `SELECT request_sent_at FROM public.check_endorsements WHERE id = $1::uuid LIMIT 1`,
    [row.id],
  )).rows[0];
  return sent && sent.request_sent_at !== undefined ? { ...row, request_sent_at: sent.request_sent_at } : row;
};

const lookupPublicEndorsement = async (client, token) => {
  const doc = (await safeQuery(
    client,
    'SELECT public.aws_public_endorsement_by_token($1) AS doc',
    [token],
  )).rows[0]?.doc;
  if (doc?.id) return withLegacySentAt(client, doc);
  const byToken = (await safeQuery(
    client,
    `SELECT * FROM public.check_endorsements WHERE token = $1 LIMIT 1`,
    [token],
  )).rows[0];
  if (byToken) return byToken;
  const payee = (await safeQuery(
    client,
    `SELECT id, check_id FROM public.check_payees WHERE endorsement_token = $1 LIMIT 1`,
    [token],
  )).rows[0];
  if (!payee) return null;
  return (await safeQuery(
    client,
    `SELECT e.*, ci.carrier_name, ci.check_number, ci.amount, ci.claim_id, ci.tenant_id
     FROM public.check_endorsements e
     LEFT JOIN public.check_intake_items ci ON ci.id = e.check_id
     WHERE e.payee_id = $1::uuid
     ORDER BY e.updated_at DESC NULLS LAST
     LIMIT 1`,
    [payee.id],
  )).rows[0] || null;
};

export const runGetEndorsementData = async (client, token, spoof, deps = {}) => {
  if (!token) return { ok: false, statusCode: 400, error: 'Token required', spoofFieldsIgnored: spoof };
  const row = await lookupPublicEndorsement(client, token);
  if (!row) {
    return {
      ok: false,
      statusCode: 404,
      error: 'This endorsement link has already been used or replaced.',
      code: 'token_consumed',
      spoofFieldsIgnored: spoof,
    };
  }
  if (isEndorsementLinkExpired(row, nowFrom(deps))) return linkExpiredResult(spoof);
  return {
    ok: true,
    statusCode: 200,
    id: row.id,
    payee_name: row.payee_name,
    status: row.status,
    carrier_name: row.carrier_name || 'Unknown Carrier',
    check_number: row.check_number || 'N/A',
    amount: row.amount ?? null,
    token: row.token,
    requires_payment_direction: false,
    spoofFieldsIgnored: spoof,
  };
};

export const runSubmitEndorsement = async (client, event, body, spoof, deps = {}) => {
  const token = String(body.token || '').trim();
  if (!token) return { ok: false, statusCode: 400, error: 'Token required', spoofFieldsIgnored: spoof };
  if (body.eSignConsentAccepted !== true) {
    return { ok: false, statusCode: 400, error: 'Electronic signature consent is required', spoofFieldsIgnored: spoof };
  }
  const endorsement = await lookupPublicEndorsement(client, token);
  if (!endorsement) {
    return { ok: false, statusCode: 404, error: 'Invalid or already-used token', spoofFieldsIgnored: spoof };
  }
  if (isEndorsementLinkExpired(endorsement, nowFrom(deps))) return linkExpiredResult(spoof);
  await bindPublicWriter(client, endorsement);
  if (endorsement.status === 'signed') {
    return { ok: true, statusCode: 200, success: true, message: 'Already endorsed', ...denyDepositAdvance(), spoofFieldsIgnored: spoof };
  }
  const required = requireDrawnSignature(body.signatureData);
  if (!required.ok) return { ...required, spoofFieldsIgnored: spoof };
  const signatureData = body.signatureData;
  const signatureImageUrl = signatureData;
  const newToken = rotateToken();
  const ip = clientIpFromEvent(event);
  const ua = userAgentFromEvent(event);
  const consent = typeof body.consentText === 'string' && body.consentText.trim()
    ? body.consentText
    : DEFAULT_CONSENT_TEXT;
  const marked = await client.query(
    `UPDATE public.check_endorsements
     SET status = 'signed',
         signed_at = now(),
         signature_image_url = $2,
         signature_method = 'portal',
         ip_address = $3,
         user_agent = $4,
         consent_text = $5,
         token = $6,
         token_expires_at = NULL,
         updated_at = now()
     WHERE id = $1::uuid AND token = $7
     RETURNING id, status, signed_at`,
    [endorsement.id, signatureImageUrl, ip, ua, consent, newToken, token],
  );
  if (!marked.rowCount) {
    return {
      ok: false,
      statusCode: 503,
      error: 'endorsement_update_not_applied',
      endorsementId: endorsement.id,
      spoofFieldsIgnored: spoof,
    };
  }
  await updatePayeeSigned(client, endorsement, {
    status: 'signed',
    token: newToken,
    image: signatureImageUrl,
    signedAt: new Date().toISOString(),
  });
  await auditEndorsement(client, {
    endorsement_id: endorsement.id,
    check_id: endorsement.check_id,
    tenant_id: endorsement.tenant_id,
    event_type: 'endorsement_signed',
    check_event_type: 'endorsement_completed',
    event_description: `${endorsement.payee_name} endorsed the check`,
    event_data: { has_signature: Boolean(signatureData), e_sign_consent_accepted: true },
    ip_address: ip,
    user_agent: ua,
  });
  const completion = await finalizeEndorsementState(client, endorsement.check_id, {
    refreshOfficialRear: true,
    compositeDeps: deps.compositeDeps || {},
  });
  const next = (await safeQuery(
    client,
    `SELECT token, payee_name FROM public.check_endorsements
     WHERE check_id = $1::uuid AND id <> $2::uuid AND status IN ('pending', 'sent')
       AND contact_email IS NOT NULL AND contact_email = $3
     ORDER BY created_at ASC NULLS LAST
     LIMIT 1`,
    [endorsement.check_id, endorsement.id, endorsement.contact_email],
  )).rows[0];
  return {
    ok: true,
    statusCode: 200,
    success: true,
    next_token: next?.token || null,
    next_payee_name: next?.payee_name || null,
    ...completion,
    spoofFieldsIgnored: spoof,
  };
};

export const runRejectEndorsement = async (client, event, body, spoof, deps = {}) => {
  const token = String(body.token || '').trim();
  if (!token) return { ok: false, statusCode: 400, error: 'Token required', spoofFieldsIgnored: spoof };
  const endorsement = await lookupPublicEndorsement(client, token);
  if (!endorsement) {
    return { ok: false, statusCode: 404, error: 'Invalid or already-used token', spoofFieldsIgnored: spoof };
  }
  if (isEndorsementLinkExpired(endorsement, nowFrom(deps))) return linkExpiredResult(spoof);
  await bindPublicWriter(client, endorsement);
  const newToken = rotateToken();
  const ip = clientIpFromEvent(event);
  const ua = userAgentFromEvent(event);
  await client.query(
    `UPDATE public.check_endorsements
     SET status = 'rejected',
         notes = $2,
         ip_address = $3,
         user_agent = $4,
         token = $5,
         token_expires_at = NULL,
         updated_at = now()
     WHERE id = $1::uuid AND token = $6`,
    [endorsement.id, body.reason || null, ip, ua, newToken, token],
  );
  await updatePayeeSigned(client, endorsement, { status: 'rejected', token: newToken });
  await auditEndorsement(client, {
    endorsement_id: endorsement.id,
    check_id: endorsement.check_id,
    tenant_id: endorsement.tenant_id,
    event_type: 'endorsement_rejected',
    event_description: `${endorsement.payee_name} rejected endorsement`,
    event_data: { reason: body.reason || null },
    ip_address: ip,
    user_agent: ua,
  });
  const completion = await finalizeEndorsementState(client, endorsement.check_id, {
    refreshOfficialRear: true,
    compositeDeps: {},
  });
  return { ok: true, statusCode: 200, success: true, ...completion, spoofFieldsIgnored: spoof };
};

export const runPublicEndorsement = async (event, deps = {}) => {
  const body = parseBody(event);
  const spoof = ignoredSpoof(event, body);
  const action = body.action || 'get_endorsement_data';
  if (!PUBLIC_ENDORSEMENT_ACTIONS.has(action)) {
    return { ok: false, statusCode: 400, error: 'Unknown action', spoofFieldsIgnored: spoof };
  }
  const token = String(body.token || '').trim();
  if (!token) {
    return { ok: false, statusCode: 400, error: 'Token required', spoofFieldsIgnored: spoof };
  }
  const write = action !== 'get_endorsement_data';
  let opened;
  try {
    opened = await publicDb(write, deps);
    const { client } = opened;
    if (write) {
      await client.query('BEGIN');
      await client.query('SET TRANSACTION READ WRITE');
    }
    let result;
    if (action === 'get_endorsement_data') {
      result = await runGetEndorsementData(client, String(body.token || '').trim(), spoof, deps);
      // A valid, unexpired link was opened by the payee: record it (best effort; the response is unchanged).
      if (result.ok && result.id) await recordLinkOpenedFromPage(result.id, deps);
    } else if (action === 'submit_endorsement') {
      result = await runSubmitEndorsement(client, event, body, spoof, deps);
    } else if (action === 'reject_endorsement') {
      result = await runRejectEndorsement(client, event, body, spoof, deps);
    } else {
      result = { ok: false, statusCode: 400, error: 'Unknown action', spoofFieldsIgnored: spoof };
    }
    if (write) {
      if (result.ok !== false && (result.statusCode || 200) < 400) {
        await client.query('COMMIT');
      } else {
        await client.query('ROLLBACK');
      }
    }
    return result;
  } catch (error) {
    if (opened?.client && write) {
      try { await opened.client.query('ROLLBACK'); } catch { /* ignore */ }
    }
    return {
      ok: false,
      statusCode: 503,
      error: 'endorsement_failed',
      message: sanitizePublicError(error),
      spoofFieldsIgnored: spoof,
    };
  } finally {
    if (opened?.owned) {
      try { await opened.client.end(); } catch { /* ignore */ }
    }
  }
};

export const handlePublicEndorsement = (event, deps = {}) => runPublicEndorsement(event, deps);

/**
 * A check amount as the emails show it: "$14,636.33" (owner 2026-11-18: the endorsement emails showed the
 * amount without the dollar sign). Null when there is no usable amount, so the line is left out.
 */
export const formatEmailAmount = (amount) => {
  if (amount == null || amount === '') return null;
  const value = Number(amount);
  if (!Number.isFinite(value)) return null;
  return value.toLocaleString('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: 2 });
};

/**
 * The signature request's subject (owner 2026-12-07: "Endorsement Required - Check # - Client Name" looked like a scam to
 * some recipients; say who received what from whom: "Freedom Adjustment received a Check from State Farm for your Claim -
 * Your Signature is Required"). Tenant name, carrier, then the payee's name. The old global company_branding subject
 * (one row for every tenant, defaulting to the old "Endorsement Required" wording) is no longer used for it.
 */
export const endorsementRequestSubject = ({ companyName, carrier, payeeName } = {}) => {
  const clean = (v) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim() : '');
  const company = clean(companyName) || 'ChecksOps';
  const from = clean(carrier) && !/^unknown$/i.test(clean(carrier)) ? clean(carrier) : 'your insurance company';
  const payee = clean(payeeName);
  const base = `${company} received a Check from ${from} for your Claim - Your Signature is Required`;
  return payee ? `${base} - ${payee}` : base;
};

const sendEndorsementEmail = async ({ endorsement, check, email, url, branding, send, fetchImpl, customMessage = null }) => {
  const useResend = !send && endorsementResendEnabled();
  const mailer = send || (useResend ? sendViaResend : sendViaSesOrSink);
  const rendered = renderTransactionalTemplate('endorsement-request', {
    customMessage,
    payeeName: endorsement.payee_name,
    checkNumber: check.check_number || 'N/A',
    carrier: check.carrier_name || 'Unknown',
    amount: formatEmailAmount(check.amount),
    endorseUrl: url,
    companyName: branding.company_name || 'ChecksOps',
    branding,
  });
  const subject = endorsementRequestSubject({
    companyName: branding.company_name,
    carrier: check.carrier_name,
    payeeName: endorsement.payee_name,
  });
  // The request (with its signing link) goes to the payee alone; anyone copied gets a notice without the
  // link (sendEndorsementCopyNotice).
  const result = await mailer({
    to: email,
    subject,
    html: rendered.html,
    text: rendered.text,
    from: endorsementFromAddress(branding),
    replyTo: branding.replyTo || branding.company_email || null,
    headers: {
      'X-Entity-Ref-ID': String(endorsement.id),
      'X-Endorsement-Payee': String(endorsement.payee_name || ''),
    },
    fetchImpl,
  });
  if (!isSuccessfulEndorsementDelivery(result, { injected: Boolean(send) })) {
    throw new Error(result?.error || 'Email delivery failed');
  }
  return result;
};

/**
 * The copy for a contractor (or anyone in the CC box): that the request went out, with no signing link, so
 * they can tell their client the check is waiting for the endorsement (owner 2026-11-18: "contractor copies
 * should not include the link. It should show that the email went out so contractors can notify their
 * clients of the check"). Sent one address at a time; a failed copy never fails the request itself.
 */
export const renderEndorsementCopyNotice = ({ endorsement, check, branding = {} }) => {
  const payee = endorsement.payee_name || 'the payee';
  const company = branding.company_name || 'ChecksOps';
  const checkNumber = check.check_number || 'N/A';
  const amount = formatEmailAmount(check.amount);
  const title = 'Endorsement request sent';
  const layout = renderChecksOpsEmail({
    title,
    preview: `${company} sent ${payee} the endorsement request for check #${checkNumber}.`,
    paragraphs: [
      `${company} sent an endorsement request to ${payee} for check #${checkNumber} from ${check.carrier_name || 'the carrier'}.`,
      amount ? `Amount: ${amount}` : null,
      `You are receiving this copy so you can let ${payee} know the check is waiting for their endorsement. Only ${payee} can endorse, from the link in their own email.`,
    ],
    companySubtitle: branding.companySubtitle || branding.company_name || null,
    primaryColor: branding.primaryColor || undefined,
    logoUrl: branding.logoUrl || null,
  });
  return {
    subject: `${title} — Check #${checkNumber} — ${payee}`,
    html: layout.html,
    text: layout.text,
  };
};

const sendEndorsementCopyNotices = async ({ endorsement, check, payeeEmail, cc, branding, send, fetchImpl }) => {
  const useResend = !send && endorsementResendEnabled();
  const mailer = send || (useResend ? sendViaResend : sendViaSesOrSink);
  const notice = renderEndorsementCopyNotice({ endorsement, check, branding });
  const seen = new Set([String(payeeEmail || '').toLowerCase()]);
  let sent = 0;
  let failed = 0;
  for (const raw of cc || []) {
    const to = String(raw || '').trim();
    if (!to || seen.has(to.toLowerCase())) continue;
    seen.add(to.toLowerCase());
    try {
      const result = await mailer({
        to,
        subject: notice.subject,
        html: notice.html,
        text: notice.text,
        from: endorsementFromAddress(branding),
        replyTo: branding.replyTo || branding.company_email || null,
        headers: { 'X-Entity-Ref-ID': `${endorsement.id}:copy` },
        fetchImpl,
      });
      if (isSuccessfulEndorsementDelivery(result, { injected: Boolean(send) })) sent += 1;
      else failed += 1;
    } catch {
      failed += 1;
    }
  }
  return { sent, failed };
};

export const runAuthenticatedEndorsement = async ({
  client, mapping, body, spoof, event, send, fetchImpl, compositeDeps = {}, now,
}) => {
  const action = body.action;
  if (!AUTH_ENDORSEMENT_ACTIONS.has(action)) {
    return { ok: false, statusCode: 400, error: 'Unknown action', spoofFieldsIgnored: spoof };
  }

  if (action === 'finalize_existing_endorsements') {
    const checkId = body.checkId || body.check_id;
    if (!checkId) {
      return { ok: false, statusCode: 400, error: 'checkId required', spoofFieldsIgnored: spoof };
    }
    const check = await loadCheckForEndorsement(client, { check_id: checkId });
    if (!check?.id) {
      return { ok: false, statusCode: 404, error: 'Check not found', spoofFieldsIgnored: spoof };
    }
    if (!await canWriteTenant(client, check.tenant_id)) {
      return { ok: false, statusCode: 403, error: 'forbidden', spoofFieldsIgnored: spoof };
    }
    const completion = await finalizeEndorsementState(client, checkId, {
      refreshOfficialRear: false,
      compositeDeps,
    });
    if (completion?.ok === false || completion?.error === 'auto_advance_persist_failed') {
      return {
        ok: false,
        statusCode: Number(completion.statusCode || 503),
        success: false,
        action: 'finalize_existing_endorsements',
        endorsementRowsMutated: false,
        payeeRowsMutated: false,
        providerSubmitted: false,
        liveProviderCalled: false,
        productionExecution: false,
        ...completion,
        ok: false,
        success: false,
        spoofFieldsIgnored: spoof,
      };
    }
    return {
      ok: true,
      statusCode: 200,
      success: true,
      action: 'finalize_existing_endorsements',
      endorsementRowsMutated: false,
      payeeRowsMutated: false,
      providerSubmitted: false,
      liveProviderCalled: false,
      productionExecution: false,
      ...completion,
      spoofFieldsIgnored: spoof,
    };
  }

  if (action === 'force_complete_endorsements') {
    const checkId = body.checkId || body.check_id;
    if (!checkId) {
      return { ok: false, statusCode: 400, error: 'checkId required', spoofFieldsIgnored: spoof };
    }
    const check = await loadCheckForEndorsement(client, { check_id: checkId });
    if (!check?.id) {
      return { ok: false, statusCode: 404, error: 'Check not found', spoofFieldsIgnored: spoof };
    }
    const tenantId = check.tenant_id;
    if (!await canWriteTenant(client, tenantId)) {
      return { ok: false, statusCode: 403, error: 'forbidden', spoofFieldsIgnored: spoof };
    }
    const rows = (await safeQuery(
      client,
      `SELECT id, status, payee_type, signature_image_url, signed_at
       FROM public.check_endorsements WHERE check_id = $1::uuid`,
      [checkId],
    )).rows;
    const incompleteIds = rows
      .filter((row) => !isEndorsementSatisfied(row))
      .map((row) => row.id)
      .filter(Boolean);
    if (incompleteIds.length) {
      await client.query(
        `UPDATE public.check_endorsements
         SET status = 'signed',
             signed_at = COALESCE(signed_at, now()),
             notes = COALESCE(notes, $2),
             signature_method = COALESCE(NULLIF(signature_method, ''), 'manual'),
             updated_at = now()
         WHERE check_id = $1::uuid
           AND id = ANY($3::uuid[])
           AND status IS DISTINCT FROM 'signed'
           AND status IS DISTINCT FROM 'waived'`,
        [checkId, 'Manually marked as received by staff override', incompleteIds],
      );
    }
    await auditEndorsement(client, {
      endorsement_id: null,
      check_id: checkId,
      tenant_id: tenantId,
      event_type: 'endorsements_force_completed',
      check_event_type: 'endorsements_force_completed',
      event_description: `All endorsements manually marked as received (${incompleteIds.length} updated)`,
      event_data: { overridden_ids: incompleteIds },
      actor_id: mapping.application_user_id,
    });
    const completion = await finalizeEndorsementState(client, checkId, {
      refreshOfficialRear: true,
      compositeDeps,
    });
    return { ok: true, statusCode: 200, success: true, ...completion, spoofFieldsIgnored: spoof };
  }

  const endorsementId = await resolveEndorsementId(client, body);
  if (!endorsementId) {
    return { ok: false, statusCode: 400, error: 'endorsementId (or payeeId) required', spoofFieldsIgnored: spoof };
  }
  const endorsement = await loadEndorsementById(client, endorsementId);
  if (!endorsement) {
    return { ok: false, statusCode: 404, error: 'Endorsement not found', spoofFieldsIgnored: spoof };
  }
  const check = await loadCheckForEndorsement(client, endorsement);
  const tenantId = endorsement.tenant_id || check.tenant_id;
  if (!await canWriteTenant(client, tenantId)) {
    return { ok: false, statusCode: 403, error: 'forbidden', spoofFieldsIgnored: spoof };
  }

  if (action === 'send_endorsement_request') {
    // A contractor payee is sent the request like any other payee (owner 2026-11-18); until then the send was
    // refused with contractor_cc_only.
    if (endorsementRateLimited(endorsement.request_sent_at)) {
      return { ok: false, statusCode: 429, error: 'Request was sent recently. Please wait before resending.', spoofFieldsIgnored: spoof };
    }
    // SQL 194: an edited message (body.message; empty clears it) is kept on the endorsement and goes in this email,
    // every resend and the daily reminders; without body.message the saved one is used.
    const hasMessage = Object.prototype.hasOwnProperty.call(body, 'message');
    if (hasMessage && body.message !== null && typeof body.message !== 'string') {
      return { ok: false, statusCode: 400, error: 'invalid_message', spoofFieldsIgnored: spoof };
    }
    const customMessage = hasMessage
      ? (String(body.message ?? '').trim() || null)
      : (typeof endorsement.email_message === 'string' ? endorsement.email_message.trim() || null : null);
    if (customMessage && customMessage.length > ENDORSEMENT_MESSAGE_MAX_LENGTH) {
      return { ok: false, statusCode: 400, error: 'message_too_long', maxLength: ENDORSEMENT_MESSAGE_MAX_LENGTH, spoofFieldsIgnored: spoof };
    }
    const email = String(body.email || endorsement.contact_email || '').trim();
    const phone = String(body.phone || endorsement.contact_phone || '').trim() || null;
    if (body.email || body.phone) {
      await safeQuery(
        client,
        `UPDATE public.check_endorsements
         SET contact_email = COALESCE($2, contact_email),
             contact_phone = COALESCE($3, contact_phone),
             updated_at = now()
         WHERE id = $1::uuid`,
        [endorsement.id, email || null, phone],
      );
    }
    if (!email) {
      return { ok: false, statusCode: 502, success: false, error: 'Email delivery failed', details: { emailError: 'Missing payee email address' }, spoofFieldsIgnored: spoof };
    }
    // Resend keeps the same token and restarts its 30 days, so every link already
    // sent for this endorsement works again until the new expiry. A failed send
    // returns 502 and the write transaction rolls this back.
    let activeToken = endorsement.token || rotateToken();
    // The check's own link days (SQL 194), read under a savepoint: before SQL 194 the column is missing and the
    // link keeps the 30 days.
    const linkDays = (await bestEffortCall(
      client,
      'SELECT endorsement_link_days FROM public.check_intake_items WHERE id = $1::uuid',
      [endorsement.check_id],
    )).rows[0]?.endorsement_link_days;
    const linkExpiresAt = endorsementLinkExpiresAt(typeof now === 'function' ? now() : Date.now(), linkDays);
    if (hasMessage) {
      await bestEffortCall(
        client,
        'UPDATE public.check_endorsements SET email_message = $2, updated_at = now() WHERE id = $1::uuid',
        [endorsement.id, customMessage],
      );
    }
    await client.query(
      `UPDATE public.check_endorsements
       SET token = $2, token_expires_at = $3::timestamptz, updated_at = now()
       WHERE id = $1::uuid`,
      [endorsement.id, activeToken, linkExpiresAt],
    );
    if (endorsement.payee_id) {
      await safeQuery(
        client,
        `UPDATE public.check_payees
         SET endorsement_token = $2, endorsement_token_expires_at = $5::timestamptz,
             contact_email = COALESCE($3, contact_email),
             contact_phone = COALESCE($4, contact_phone),
             updated_at = now()
         WHERE id = $1::uuid`,
        [endorsement.payee_id, activeToken, email, phone, linkExpiresAt],
      );
    }
    const endorsementUrl = `${appUrl()}/endorse?token=${activeToken}`;
    const tenant = tenantId
      ? (await safeQuery(
        client,
        `SELECT name, logo_url, primary_color, email_from_name, business_phone, email_reply_to
         FROM public.tenants WHERE id = $1::uuid LIMIT 1`,
        [tenantId],
      )).rows[0]
      : null;
    const brandingRow = (await safeQuery(
      client,
      `SELECT company_name, company_email, company_phone, endorsement_email_subject
       FROM public.company_branding LIMIT 1`,
    )).rows[0] || {};
    const resolved = await resolveEmailBranding(client, { tenantId });
    const branding = {
      company_name: resolved.companySubtitle || resolved.companyName || tenant?.email_from_name || tenant?.name || brandingRow.company_name,
      company_email: resolved.replyTo || tenant?.email_reply_to || brandingRow.company_email,
      endorsement_email_subject: brandingRow.endorsement_email_subject,
      from: resolved.from,
      usingCustomFrom: resolved.usingCustomFrom === true,
      replyTo: resolved.replyTo,
      primaryColor: resolved.primaryColor,
      logoUrl: resolved.logoUrl,
      companySubtitle: resolved.companySubtitle,
    };
    const ccRaw = body.cc;
    const cc = Array.isArray(ccRaw)
      ? ccRaw.filter((v) => typeof v === 'string' && v.trim()).map((v) => v.trim())
      : (typeof ccRaw === 'string' && ccRaw.trim() ? [ccRaw.trim()] : []);
    const contractors = (await safeQuery(
      client,
      `SELECT contact_email FROM public.check_payees
       WHERE check_id = $1::uuid AND payee_type = 'contractor'`,
      [endorsement.check_id],
    )).rows;
    for (const row of contractors) {
      const em = String(row.contact_email || '').trim();
      if (em && !cc.some((v) => v.toLowerCase() === em.toLowerCase()) && em.toLowerCase() !== email.toLowerCase()) {
        cc.push(em);
      }
    }
    let emailSent = false;
    let emailError = null;
    let sendResult = null;
    try {
      sendResult = await sendEndorsementEmail({
        endorsement: { ...endorsement, contact_email: email },
        check,
        email,
        url: endorsementUrl,
        branding,
        send,
        fetchImpl,
        customMessage,
      });
      emailSent = true;
    } catch (error) {
      emailError = String(error?.message || error).slice(0, 200);
    }
    const deliveryStatus = emailSent
      ? (sendResult?.mode === 'resend' ? 'delivered' : (sendResult?.mode === 'sink' ? 'sunk' : 'delivered'))
      : 'failed';
    const persistedDeliveryStatus = emailSent
      ? (sendResult?.mode === 'sink' ? 'pending' : 'delivered')
      : 'failed';
    if (!emailSent) {
      await safeQuery(
        client,
        `INSERT INTO public.endorsement_requests (
           endorsement_id, check_id, method, sent_by, delivery_status, email_address
         ) VALUES ($1::uuid, $2::uuid, 'email', $3::uuid, 'failed', $4)`,
        [endorsement.id, endorsement.check_id, mapping.application_user_id, email],
      );
      await auditEndorsement(client, {
        endorsement_id: endorsement.id,
        check_id: endorsement.check_id,
        tenant_id: tenantId,
        event_type: 'request_failed',
        check_event_type: 'endorsement_request_failed',
        event_description: `Delivery failed: ${emailError}`,
        event_data: { emailError, delivery_status: 'failed' },
        actor_id: mapping.application_user_id,
      });
      return {
        ok: false,
        statusCode: 502,
        success: false,
        error: 'Email delivery failed',
        emailSent: false,
        delivery_status: 'failed',
        details: { emailError },
        spoofFieldsIgnored: spoof,
      };
    }
    const markedSent = await client.query(
      `UPDATE public.check_endorsements
       SET status = 'sent',
           request_sent_at = now(),
           last_reminder_at = now(),
           reminder_count = COALESCE(reminder_count, 0) + 1,
           contact_email = $2,
           updated_at = now()
       WHERE id = $1::uuid
       RETURNING id, status, request_sent_at`,
      [endorsement.id, email],
    );
    if (!markedSent.rowCount) {
      return {
        ok: false,
        statusCode: 503,
        success: false,
        error: 'endorsement_update_not_applied',
        endorsementId: endorsement.id,
        emailSent: true,
        delivery_status: deliveryStatus,
        spoofFieldsIgnored: spoof,
      };
    }
    await safeQuery(
      client,
      `INSERT INTO public.endorsement_requests (
         endorsement_id, check_id, method, sent_by, delivery_status, email_address
       ) VALUES ($1::uuid, $2::uuid, 'email', $3::uuid, $5, $4)`,
      [endorsement.id, endorsement.check_id, mapping.application_user_id, email, persistedDeliveryStatus],
    );
    await safeQuery(
      client,
      `UPDATE public.check_intake_items
       SET status = 'endorsements_in_progress', updated_at = now()
       WHERE id = $1::uuid
         AND status IS DISTINCT FROM 'approved_for_deposit'
         AND COALESCE(deposit_recommendation, '') IS DISTINCT FROM 'ready_for_deposit'`,
      [endorsement.check_id],
    );
    // The Resend email id, so delivered/bounced reports reach this payee's row (best effort).
    const emailStatusTracking = await recordEndorsementEmailSent(client, endorsement.id, sendResult);
    // Contractor payees and the CC box get a notice that the request went out, without the signing link.
    const copies = await sendEndorsementCopyNotices({
      endorsement, check, payeeEmail: email, cc, branding, send, fetchImpl,
    });
    await auditEndorsement(client, {
      endorsement_id: endorsement.id,
      check_id: endorsement.check_id,
      tenant_id: tenantId,
      event_type: 'request_sent',
      check_event_type: 'endorsement_request_sent',
      event_description: `Endorsement request sent to ${endorsement.payee_name} via email`,
      event_data: {
        method: 'email',
        copy_notices_sent: copies.sent,
        copy_notices_failed: copies.failed,
        email_status_tracking: emailStatusTracking,
      },
      actor_id: mapping.application_user_id,
    });
    return {
      ok: true,
      statusCode: 200,
      success: true,
      endorsementUrl,
      emailSent: true,
      delivery_status: deliveryStatus,
      emailProvider: sendResult?.provider || sendResult?.mode || (endorsementResendEnabled() ? 'resend' : 'sink'),
      copyNoticesSent: copies.sent,
      copyNoticesFailed: copies.failed,
      emailStatusTracking,
      linkExpiresAt,
      ...denyDepositAdvance(),
      spoofFieldsIgnored: spoof,
    };
  }

  if (action === 'sign_in_person') {
    const signatureData = body.signatureData;
    if (!signatureData || !String(signatureData).startsWith('data:image/')) {
      return { ok: false, statusCode: 400, error: 'signatureData (data:image/*) required', spoofFieldsIgnored: spoof };
    }
    if (body.eSignConsentAccepted !== true) {
      return { ok: false, statusCode: 400, error: 'Consent required', spoofFieldsIgnored: spoof };
    }
    const newToken = rotateToken();
    const ip = clientIpFromEvent(event);
    const ua = userAgentFromEvent(event);
    const consent = typeof body.consentText === 'string' && body.consentText.trim()
      ? body.consentText
      : 'In-person electronic signature captured by staff on behalf of the named payee, who consented to sign electronically.';
    await client.query(
      `UPDATE public.check_endorsements
       SET status = 'signed',
           signed_at = now(),
           signature_image_url = $2,
           signature_method = 'in_person',
           ip_address = $3,
           user_agent = $4,
           consent_text = $5,
           token = $6,
           token_expires_at = NULL,
           notes = COALESCE($7, notes),
           updated_at = now()
       WHERE id = $1::uuid`,
      [endorsement.id, signatureData, ip, ua, consent, newToken, body.notes || 'Signed in person, captured by staff'],
    );
    await updatePayeeSigned(client, endorsement, {
      status: 'signed',
      token: newToken,
      image: signatureData,
      signedAt: new Date().toISOString(),
    });
    await auditEndorsement(client, {
      endorsement_id: endorsement.id,
      check_id: endorsement.check_id,
      tenant_id: tenantId,
      event_type: 'endorsement_in_person',
      check_event_type: 'endorsement_completed',
      event_description: `${endorsement.payee_name} signed in person`,
      event_data: { method: 'in_person' },
      actor_id: mapping.application_user_id,
      ip_address: ip,
      user_agent: ua,
    });
    const completion = await finalizeEndorsementState(client, endorsement.check_id, {
      refreshOfficialRear: true,
      compositeDeps,
    });
    return { ok: true, statusCode: 200, success: true, ...completion, spoofFieldsIgnored: spoof };
  }

  if (action === 'mark_internal_signed') {
    const marked = await client.query(
      `UPDATE public.check_endorsements
       SET status = 'signed',
           signed_at = now(),
           signature_method = 'internal',
           signature_image_url = NULL,
           notes = COALESCE($2, notes),
           updated_at = now()
       WHERE id = $1::uuid
       RETURNING id, status, signed_at`,
      [endorsement.id, body.notes || 'Internally endorsed by staff'],
    );
    if (!marked.rowCount) {
      return {
        ok: false,
        statusCode: 503,
        error: 'endorsement_update_not_applied',
        endorsementId: endorsement.id,
        spoofFieldsIgnored: spoof,
      };
    }
    await updatePayeeSigned(client, endorsement, { status: 'signed', signedAt: new Date().toISOString() });
    await auditEndorsement(client, {
      endorsement_id: endorsement.id,
      check_id: endorsement.check_id,
      tenant_id: tenantId,
      event_type: 'internal_endorsement',
      event_description: `${endorsement.payee_name} endorsed internally by staff`,
      actor_id: mapping.application_user_id,
    });
    const completion = await finalizeEndorsementState(client, endorsement.check_id, {
      refreshOfficialRear: true,
      compositeDeps,
    });
    return { ok: true, statusCode: 200, success: true, ...completion, spoofFieldsIgnored: spoof };
  }

  await client.query(
    `UPDATE public.check_endorsements
     SET status = 'waived',
         notes = COALESCE($2, notes),
         updated_at = now()
     WHERE id = $1::uuid`,
    [endorsement.id, body.notes || 'Endorsement waived by staff'],
  );
  await auditEndorsement(client, {
    endorsement_id: endorsement.id,
    check_id: endorsement.check_id,
    tenant_id: tenantId,
    event_type: 'endorsement_waived',
    event_description: `${endorsement.payee_name} endorsement waived`,
    actor_id: mapping.application_user_id,
  });
  const completion = await finalizeEndorsementState(client, endorsement.check_id, {
    refreshOfficialRear: true,
    compositeDeps,
  });
  return { ok: true, statusCode: 200, success: true, ...completion, spoofFieldsIgnored: spoof };
};

/**
 * Resend delivery reports for endorsement request emails (owner 2026-11-19: "Yeah build 1 and 2" — show
 * tenants next to each payee whether the request was delivered or bounced). The Resend webhook points at
 * /functions/v1/check-endorsement; handleCheckEndorsement hands any request carrying Svix headers here,
 * before the public and signed-in actions, so no user session is involved.
 *
 * Resend signs every webhook with Svix: headers svix-id, svix-timestamp and svix-signature, the secret
 * "whsec_<base64>" shown when the webhook is added in the Resend dashboard. The signed content is
 * `${svix-id}.${svix-timestamp}.${raw body}`, HMAC-SHA256 with the base64-decoded secret, sent as one or
 * more space-separated "v1,<base64>" entries. Nothing is read from or written to the database until the
 * signature checks out, and a report older or newer than five minutes is refused (replay).
 *
 * email.delivered, email.bounced and email.complained are passed to public.aws_endorsement_email_event
 * (SQL 170), which stamps the check_endorsements row whose latest request carries that Resend email id;
 * an id that is not an endorsement request matches no row and changes nothing.
 *
 * email.opened and email.clicked (owner 2026-11-23: "Yes build opened and clicked") are passed to
 * public.aws_endorsement_email_engagement (SQL 172), which stamps the first and last time and counts them on the
 * same row. They are Resend's reports: an open is a tracking image the mail app loaded (some apps load it
 * themselves) and a click can come from a mail security scanner; the payee reaching the signing page is the
 * separate link_opened record. Until SQL 172 is applied the function is missing: those two reports are
 * acknowledged (engagement_not_ready) and nothing changes, so Resend does not retry them.
 *
 * Every other event type is acknowledged and ignored. A database failure answers 500 so Resend retries.
 *
 * The signing secret is RESEND_WEBHOOK_SECRET in the provider secrets JSON (PROVIDER_SECRETS_ARN), or the
 * environment variable of the same name. Without it every report is refused (503) and nothing is read.
 */
export const RESEND_WEBHOOK_TOLERANCE_SECONDS = 5 * 60;
export const RESEND_WEBHOOK_EVENTS = Object.freeze({
  'email.delivered': 'delivered',
  'email.bounced': 'bounced',
  'email.complained': 'complained',
});
/** Resend engagement reports, recorded by SQL 172's aws_endorsement_email_engagement. */
export const RESEND_ENGAGEMENT_EVENTS = Object.freeze({
  'email.opened': 'opened',
  'email.clicked': 'clicked',
});
const UNDEFINED_FUNCTION = '42883';

const headerValue = (headers, name) => {
  if (!headers || typeof headers !== 'object') return '';
  const wanted = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (String(key).toLowerCase() === wanted) return String(value ?? '').trim();
  }
  return '';
};

export const rawWebhookBody = (event) => {
  const body = event?.body;
  if (body == null) return '';
  if (typeof body !== 'string') return JSON.stringify(body);
  return event?.isBase64Encoded ? Buffer.from(body, 'base64').toString('utf8') : body;
};

const webhookSecretBytes = (secret) => {
  const value = String(secret || '').trim();
  if (!value) return null;
  const encoded = value.startsWith('whsec_') ? value.slice('whsec_'.length) : value;
  const bytes = Buffer.from(encoded, 'base64');
  return bytes.length ? bytes : null;
};

export const verifyResendSignature = ({ secret, headers, rawBody, nowMs = Date.now() } = {}) => {
  const key = webhookSecretBytes(secret);
  if (!key) return { ok: false, reason: 'secret_missing' };
  const id = headerValue(headers, 'svix-id');
  const timestamp = headerValue(headers, 'svix-timestamp');
  const signature = headerValue(headers, 'svix-signature');
  if (!id || !timestamp || !signature) return { ok: false, reason: 'signature_headers_missing' };
  if (!/^\d{1,12}$/.test(timestamp)) return { ok: false, reason: 'timestamp_invalid' };
  const skew = Math.abs(Math.floor(nowMs / 1000) - Number(timestamp));
  if (skew > RESEND_WEBHOOK_TOLERANCE_SECONDS) return { ok: false, reason: 'timestamp_out_of_tolerance' };
  const expected = createHmac('sha256', key).update(`${id}.${timestamp}.${rawBody ?? ''}`).digest();
  for (const entry of signature.split(' ')) {
    const [version, value] = entry.split(',');
    if (version !== 'v1' || !value) continue;
    const given = Buffer.from(value, 'base64');
    if (given.length === expected.length && timingSafeEqual(given, expected)) return { ok: true, id };
  }
  return { ok: false, reason: 'signature_mismatch' };
};

// The time Resend reports for the event; the email's own created_at only when the event has none.
const eventTime = (body) => {
  for (const value of [body?.created_at, body?.data?.created_at]) {
    const ms = Date.parse(String(value || ''));
    if (Number.isFinite(ms)) return new Date(ms).toISOString();
  }
  return null;
};

const bounceReason = (data) => {
  const bounce = data?.bounce || {};
  const reason = [bounce.message, bounce.subType, bounce.type].find((value) => typeof value === 'string' && value.trim());
  return reason ? reason.trim().slice(0, 300) : null;
};

export const isResendWebhookEvent = (event) => Boolean(
  headerValue(event?.headers, 'svix-id') || headerValue(event?.headers, 'svix-signature'),
);

const resendWebhookSecret = async (deps = {}) => {
  let secrets = {};
  try {
    secrets = await (deps.loadProviderSecrets || loadProviderSecrets)();
  } catch { /* fall back to the environment */ }
  const value = secrets?.RESEND_WEBHOOK_SECRET || process.env.RESEND_WEBHOOK_SECRET || '';
  return String(value).trim() || null;
};

export const handleEndorsementEmailWebhook = async (event, deps = {}) => {
  const secret = await resendWebhookSecret(deps);
  if (!secret) {
    return { ok: false, statusCode: 503, error: 'webhook_not_configured' };
  }
  const rawBody = rawWebhookBody(event);
  const nowMs = typeof deps.now === 'function' ? deps.now() : Date.now();
  const verified = verifyResendSignature({ secret, headers: event?.headers, rawBody, nowMs });
  if (!verified.ok) {
    return { ok: false, statusCode: 401, error: 'invalid_signature', reason: verified.reason };
  }
  let body;
  try {
    body = JSON.parse(rawBody);
  } catch {
    return { ok: false, statusCode: 400, error: 'invalid_json' };
  }
  const type = typeof body?.type === 'string' ? body.type : null;
  const kind = RESEND_WEBHOOK_EVENTS[type];
  const engagement = RESEND_ENGAGEMENT_EVENTS[type];
  const emailId = typeof body?.data?.email_id === 'string' ? body.data.email_id.trim() : '';
  if ((!kind && !engagement) || !emailId) {
    return { ok: true, statusCode: 200, received: true, type, ignored: true };
  }
  let client;
  let owned = false;
  try {
    if (deps.client) {
      client = deps.client;
    } else {
      const loadCredentials = deps.loadDatabaseCredentials || loadDatabaseCredentials;
      const createClient = deps.createClient || ((config) => new Client(config));
      client = createClient(buildWriteClientConfig(await loadCredentials(), { queryTimeoutMillis: 8000 }));
      owned = true;
      await client.connect();
    }
    if (engagement) {
      let engaged;
      try {
        engaged = await client.query(
          'SELECT public.aws_endorsement_email_engagement($1, $2, $3::timestamptz) AS updated',
          [emailId, engagement, eventTime(body)],
        );
      } catch (error) {
        // SQL 172 not applied yet: acknowledge, change nothing.
        if (error?.code === UNDEFINED_FUNCTION) {
          return { ok: true, statusCode: 200, received: true, type, ignored: true, reason: 'engagement_not_ready' };
        }
        throw error;
      }
      return { ok: true, statusCode: 200, received: true, type, updated: engaged.rows?.[0]?.updated === true ? 1 : 0 };
    }
    const result = await client.query(
      'SELECT public.aws_endorsement_email_event($1, $2, $3::timestamptz, $4) AS updated',
      [emailId, kind, eventTime(body), kind === 'bounced' ? bounceReason(body.data) : null],
    );
    return {
      ok: true,
      statusCode: 200,
      received: true,
      type,
      updated: Number(result.rows?.[0]?.updated || 0),
    };
  } catch (error) {
    return { ok: false, statusCode: 500, error: 'webhook_record_failed', message: sanitizePublicError(error) };
  } finally {
    if (owned && client) {
      try { await client.end(); } catch { /* ignore */ }
    }
  }
};

/*
 * First signing-request emails when a check moves into Endorsing (owner 2026-12-18, "server side"). Routing a
 * check to Endorsing only changed its stage; the first email went out only when someone pressed Send on the
 * endorsing screen, and the daily reminders only repeat a request already sent. Now the routing paths
 * (the review decision / start_endorsing transition in workflow.mjs, and the loss draft's "Send for
 * Endorsements" in workflow-rpc.mjs) call sendFirstEndorsementEmailsAfterCommit once the move has committed.
 * Each email goes through the send_endorsement_request action above, under the same signed-in identity and in
 * its own transaction: a failed email never undoes the move, and a move that rolled back never sends.
 */

/** Statuses that mean the payee has endorsed or is out of the request (planEndorsementResend's "signed"). */
const FIRST_EMAIL_DONE_STATUSES = new Set(['signed', 'endorsed', 'complete', 'completed', 'waived', 'rejected', 'declined']);
/** Statuses that mean a request already went out (the endorsing screen shows them as "sent"). */
const FIRST_EMAIL_SENT_STATUSES = new Set(['sent', 'requested', 'awaiting', 'in_progress', 'viewed', 'opened']);

export const FIRST_ENDORSEMENT_EMAIL_SKIP_REASONS = Object.freeze(['signed', 'already_sent', 'mortgage_company', 'no_email']);

const emptyFirstEmailSkips = () => Object.fromEntries(FIRST_ENDORSEMENT_EMAIL_SKIP_REASONS.map((reason) => [reason, 0]));

/**
 * Why a payee row gets no first email, or null when it gets one. The mortgage-company rule is the one
 * planEndorsementResend (src/lib/checkBulkActions.ts) uses: payee_type, trimmed and lower-cased, is
 * 'mortgage_company' (endorsed by mail, never by email).
 */
export const firstEndorsementEmailSkipReason = (row = {}) => {
  const status = String(row.status ?? '').trim().toLowerCase();
  if (row.signed_at || FIRST_EMAIL_DONE_STATUSES.has(status)) return 'signed';
  if (String(row.payee_type ?? '').trim().toLowerCase() === 'mortgage_company') return 'mortgage_company';
  if (row.request_sent_at || FIRST_EMAIL_SENT_STATUSES.has(status)) return 'already_sent';
  if (!String(row.contact_email ?? '').trim()) return 'no_email';
  return null;
};

const firstEmailName = (value) => String(value ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
const firstEmailType = (value) => String(value ?? '').trim().toLowerCase();

/**
 * One row per person on the check, as the endorsing screen (EndorsementChecklist mergeEndorsementsWithPayees)
 * lists them: each payee with its endorsement record (by payee id, then name and type, then name), a payee
 * with no record yet (sent by payeeId: send_endorsement_request creates the record, as the website does),
 * then records with no payee; one row per name, preferring the most advanced one.
 */
export const planFirstEndorsementEmails = (payees = [], endorsements = []) => {
  const used = new Set();
  const rows = [];
  for (const payee of payees) {
    const free = (row) => row?.id && !used.has(row.id);
    const match = endorsements.find((row) => free(row) && row.payee_id && row.payee_id === payee.id)
      || endorsements.find((row) => free(row)
        && firstEmailName(row.payee_name) === firstEmailName(payee.payee_name)
        && firstEmailType(row.payee_type) === firstEmailType(payee.payee_type))
      || endorsements.find((row) => free(row) && firstEmailName(row.payee_name) === firstEmailName(payee.payee_name));
    if (match) {
      used.add(match.id);
      const ownEmail = String(match.contact_email ?? '').trim();
      rows.push({
        ...match,
        payee_name: payee.payee_name ?? match.payee_name,
        payee_type: match.payee_type ?? payee.payee_type,
        contact_email: ownEmail || String(payee.contact_email ?? '').trim(),
        endorsementId: match.id,
        emailFromPayee: !ownEmail && Boolean(String(payee.contact_email ?? '').trim()),
      });
    } else {
      rows.push({
        payee_name: payee.payee_name,
        payee_type: payee.payee_type,
        status: payee.endorsement_status,
        signed_at: payee.endorsed_at,
        request_sent_at: null,
        contact_email: String(payee.contact_email ?? '').trim(),
        payeeId: payee.id,
      });
    }
  }
  for (const row of endorsements) {
    if (row?.id && !used.has(row.id)) rows.push({ ...row, endorsementId: row.id });
  }
  const rank = (row) => {
    const status = String(row.status ?? '').trim().toLowerCase();
    let score = 0;
    if (status === 'signed' || row.signed_at) score += 100;
    else if (status === 'waived') score += 80;
    else if (row.request_sent_at || FIRST_EMAIL_SENT_STATUSES.has(status)) score += 40;
    if (row.endorsementId) score += 10;
    if (String(row.contact_email ?? '').trim()) score += 2;
    return score;
  };
  const byName = new Map();
  for (const row of rows) {
    const key = firstEmailName(row.payee_name);
    const prev = byName.get(key);
    if (!prev || rank(row) > rank(prev)) byName.set(key, row);
  }
  const send = [];
  const skipped = emptyFirstEmailSkips();
  for (const row of byName.values()) {
    const reason = firstEndorsementEmailSkipReason(row);
    if (reason) {
      skipped[reason] += 1;
    } else {
      send.push(row.endorsementId
        ? { endorsementId: row.endorsementId, ...(row.emailFromPayee ? { email: row.contact_email } : {}) }
        : { payeeId: row.payeeId });
    }
  }
  return { send, skipped };
};

export const FIRST_EMAIL_CHECK_SQL = `SELECT id, tenant_id, status, check_stage, deposited_at
  FROM public.check_intake_items WHERE id = $1::uuid LIMIT 1`;
export const FIRST_EMAIL_LOSS_DRAFT_CHECK_SQL = `SELECT check_intake_item_id
  FROM public.loss_draft_tracking WHERE id = $1::uuid LIMIT 1`;
export const FIRST_EMAIL_PAYEES_SQL = `SELECT id, check_id, payee_name, payee_type, endorsement_status, endorsed_at, contact_email
  FROM public.check_payees WHERE check_id = $1::uuid ORDER BY created_at, id`;
export const FIRST_EMAIL_ENDORSEMENTS_SQL = `SELECT id, check_id, payee_id, payee_name, payee_type, status, signed_at,
       request_sent_at, contact_email
  FROM public.check_endorsements WHERE check_id = $1::uuid ORDER BY created_at, id`;
const FIRST_EMAIL_LOCK_ENDORSEMENT_SQL = `SELECT id, payee_type, status, signed_at, request_sent_at, contact_email
  FROM public.check_endorsements WHERE id = $1::uuid FOR UPDATE`;
const FIRST_EMAIL_LOCK_PAYEE_SQL = `SELECT id, payee_type, endorsement_status, endorsed_at, contact_email
  FROM public.check_payees WHERE id = $1::uuid FOR UPDATE`;
const FIRST_EMAIL_PAYEE_ENDORSEMENT_SQL = `SELECT id FROM public.check_endorsements WHERE payee_id = $1::uuid LIMIT 1`;

const isInEndorsing = (check) => Boolean(check)
  && check.status === 'endorsements_in_progress'
  && !check.deposited_at;

/**
 * Re-reads the one payee under a row lock in the send's own transaction, so two routings at once, or a payee
 * who signed or was sent a request since the plan was read, never get a second first email. Returns the skip
 * reason, or null to send.
 */
const recheckFirstEmail = async (client, target) => {
  if (target.endorsementId) {
    const row = (await client.query(FIRST_EMAIL_LOCK_ENDORSEMENT_SQL, [target.endorsementId])).rows[0];
    if (!row) return 'already_sent';
    return firstEndorsementEmailSkipReason({ ...row, contact_email: String(row.contact_email ?? '').trim() || target.email });
  }
  const payee = (await client.query(FIRST_EMAIL_LOCK_PAYEE_SQL, [target.payeeId])).rows[0];
  if (!payee) return 'already_sent';
  // A record made for this payee since the plan was read: someone else is handling it.
  if ((await client.query(FIRST_EMAIL_PAYEE_ENDORSEMENT_SQL, [target.payeeId])).rows.length) return 'already_sent';
  return firstEndorsementEmailSkipReason({
    payee_type: payee.payee_type,
    status: payee.endorsement_status,
    signed_at: payee.endorsed_at,
    contact_email: payee.contact_email,
  });
};

/**
 * The first emails of one check, after its move into Endorsing committed. withRead and withWrite each run
 * their callback in a new transaction under the caller's identity (withIdentity / withIdentityWrite); the
 * plan is read in one, and each email is sent in its own. Counts only: no address, name or token is returned.
 */
export const runFirstEndorsementEmails = async ({
  checkId = null, lossDraftId = null, withRead, withWrite, event, send, fetchImpl, now,
}) => {
  const summary = { sent: 0, failed: 0, skipped: emptyFirstEmailSkips() };
  const planned = await withRead(async ({ client }) => {
    let id = checkId;
    if (!id && lossDraftId) {
      id = (await client.query(FIRST_EMAIL_LOSS_DRAFT_CHECK_SQL, [lossDraftId])).rows[0]?.check_intake_item_id || null;
    }
    if (!id) return { ok: true, statusCode: 200, notInEndorsing: true };
    const check = (await client.query(FIRST_EMAIL_CHECK_SQL, [id])).rows[0];
    if (!isInEndorsing(check)) return { ok: true, statusCode: 200, notInEndorsing: true };
    const payees = (await client.query(FIRST_EMAIL_PAYEES_SQL, [id])).rows || [];
    const endorsements = (await client.query(FIRST_EMAIL_ENDORSEMENTS_SQL, [id])).rows || [];
    return { ok: true, statusCode: 200, checkId: id, plan: planFirstEndorsementEmails(payees, endorsements) };
  });
  if (!planned?.ok) return { ...summary, status: 'plan_not_read' };
  if (planned.notInEndorsing) return { ...summary, status: 'not_in_endorsing' };
  Object.assign(summary.skipped, planned.plan.skipped);
  for (const target of planned.plan.send) {
    let outcome;
    try {
      outcome = await withWrite(async (ctx) => {
        const check = (await ctx.client.query(FIRST_EMAIL_CHECK_SQL, [planned.checkId])).rows[0];
        if (!isInEndorsing(check)) return { ok: false, statusCode: 409, skipReason: 'not_in_endorsing' };
        const reason = await recheckFirstEmail(ctx.client, target);
        if (reason) return { ok: false, statusCode: 409, skipReason: reason };
        return runAuthenticatedEndorsement({
          ...ctx,
          body: { action: 'send_endorsement_request', method: 'email', ...target },
          event,
          send,
          fetchImpl,
          now,
        });
      });
    } catch {
      outcome = { ok: false };
    }
    if (outcome?.ok === true) {
      summary.sent += 1;
    } else if (outcome?.skipReason === 'not_in_endorsing') {
      // The check left Endorsing while the emails were going out: stop, and send no more.
      return { ...summary, status: 'left_endorsing' };
    } else if (outcome?.skipReason && Object.hasOwn(summary.skipped, outcome.skipReason)) {
      summary.skipped[outcome.skipReason] += 1;
    } else if (outcome?.statusCode === 429) {
      // Rate limited: a request went out in the last few minutes, so this one is not a first email.
      summary.skipped.already_sent += 1;
    } else {
      summary.failed += 1;
    }
  }
  return { ...summary, status: 'done' };
};

/**
 * Call only after the routing transaction committed (result.ok). Never throws: a failure is reported as
 * { status: 'failed' } and never changes the routing's own result.
 */
export const sendFirstEndorsementEmailsAfterCommit = async (event, { checkId = null, lossDraftId = null } = {}, deps = {}) => {
  try {
    return await runFirstEndorsementEmails({
      checkId,
      lossDraftId,
      event,
      withRead: (fn) => withIdentity(event, fn, deps),
      withWrite: (fn) => withIdentityWrite(event, fn, deps),
      send: deps.sendViaSesOrSink || deps.send,
      fetchImpl: deps.fetchImpl || deps.fetch,
      now: deps.now,
    });
  } catch {
    return { sent: 0, failed: 0, skipped: emptyFirstEmailSkips(), status: 'failed' };
  }
};

export const handleCheckEndorsement = async (event, deps = {}) => {
  // Resend's signed delivery reports (no user session): see handleEndorsementEmailWebhook.
  if (isResendWebhookEvent(event)) return handleEndorsementEmailWebhook(event, deps);
  const body = parseBody(event);
  if (PUBLIC_ENDORSEMENT_ACTIONS.has(body.action || 'get_endorsement_data')) {
    return handlePublicEndorsement(event, deps);
  }
  return withIdentityWrite(event, (ctx) => runAuthenticatedEndorsement({
    ...ctx,
    event,
    send: deps.sendViaSesOrSink || deps.send,
    fetchImpl: deps.fetchImpl || deps.fetch,
    compositeDeps: deps.compositeDeps || {},
    now: deps.now,
  }), deps);
};
