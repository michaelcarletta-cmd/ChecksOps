/**
 * Safe non-financial write RPC bridges for AWS staging.
 *
 * Calls replicate SECURITY DEFINER semantics under Cognito → request.app_user_id → auth.uid(),
 * without GRANT EXECUTE on production DEFINER functions and without provider/financial side effects.
 *
 * Classification for every rpc_disabled name lives in SAFE_WRITE_RPC_CLASSIFICATION.
 */
import { ignoredSpoof, IS_PLATFORM_OWNER_SQL, parseBody, withIdentity, withIdentityWrite } from './data.mjs';
import { USER_ROLES_SQL } from './identity.mjs';
import { applicationWorkflowWritesEnabled } from './workflow-flags.mjs';
import { writesEnabled } from './write-allowlist.mjs';
import { executeClaimSettlementBreakdownWrite, SAVE_CLAIM_SETTLEMENT_BREAKDOWN } from './write-claim-settlement.mjs';
import { executeAdminOverrideCheckStatus } from './admin-override-check-status.mjs';
import { maskAccountNumber } from './providers/checkalt-account-mask.mjs';
import { checkTenantDepositsEnabled } from './tenant-deposits-gate.mjs';
import {
  MORTGAGE_DESK_RPCS,
  afterMortgageDeskStatusUpdate,
  executeMortgageDeskRpc,
  runMortgageDeskReturnEmail,
} from './mortgage-desk-return.mjs';
import { sendFirstEndorsementEmailsAfterCommit } from './first-endorsement-emails.mjs';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const isUuid = (value) => UUID_RE.test(String(value || ''));

/**
 * Actions allowed on loss_draft_action. None of them moves money: the escrow and
 * draw actions only record, on a monitored file, amounts the mortgage company
 * reports (owner decision 2026-10-30: the file stays open in Loss Draft to
 * document escrow and disbursements).
 */
export const SAFE_LOSS_DRAFT_ACTIONS = new Set([
  'set_monitoring_type',
  'mark_sent',
  'mark_received_back',
  'send_for_endorsements',
  'admin_reset_status',
  'mark_escrowed',
  'request_draw',
  'record_release',
  'record_holdback',
  'mark_final_release',
]);

/** Escrow and draw records: monitored files only, same tenant gate as the override. */
export const LOSS_DRAFT_ESCROW_ACTIONS = new Set([
  'mark_escrowed',
  'request_draw',
  'record_release',
  'record_holdback',
  'mark_final_release',
]);

/** Escrow actions that need an amount (numeric(12,2), positive). */
const LOSS_DRAFT_AMOUNT_ACTIONS = new Set([
  'mark_escrowed',
  'request_draw',
  'record_release',
  'record_holdback',
]);

/** Override target that closes the loss-draft file and returns its check to Review. */
export const LOSS_DRAFT_REVIEW_TARGET = 'review';

const SAFE_LOSS_DRAFT_RESET_STATUSES = new Set([
  'pending_send',
  'sent_to_lender',
  'received_by_lender',
  'check_received_back',
  'endorsing',
  LOSS_DRAFT_REVIEW_TARGET,
]);

/** escrow_status values loss_draft_dashboard hides: the file is closed. */
const CLOSED_LOSS_DRAFT_STATUSES = new Set(['endorsing', 'final_release_complete']);

/** The tenant of a loss draft: its check's tenant, else its claim's org. */
export const LOSS_DRAFT_TENANT_SQL = `SELECT COALESCE(ci.tenant_id, c.org_id) AS tenant_id
         FROM public.loss_draft_tracking ld
         LEFT JOIN public.check_intake_items ci ON ci.id = ld.check_intake_item_id
         LEFT JOIN public.claims c ON c.id = ld.claim_id
        WHERE ld.id = $1::uuid`;

/**
 * The endorsed back of the check is on file: EndorsedCheckUpload (Loss Draft
 * Actions tab) records back_image_reuploaded when it replaces the back image.
 */
export const ENDORSED_BACK_IMAGE_SQL = `SELECT 1 FROM public.check_audit_log
        WHERE check_id = $1::uuid AND event_type = 'back_image_reuploaded'
        LIMIT 1`;

/**
 * A positive amount that fits loss_draft_tracking's numeric(12,2) exactly:
 * at most 10 whole digits and 2 decimals, no rounding. Returns the decimal
 * text bound as ::numeric, or null.
 */
export const parseLossDraftAmount = (value) => {
  if (value === null || value === undefined || typeof value === 'boolean') return null;
  if (typeof value === 'number' && !Number.isFinite(value)) return null;
  const text = String(value).trim();
  const match = /^(\d{1,10})(?:\.(\d{1,2}))?$/.exec(text);
  if (!match) return null;
  const whole = match[1].replace(/^0+(?=\d)/, '');
  const cents = (match[2] || '').padEnd(2, '0');
  if (/^0+$/.test(whole) && cents === '00') return null;
  return `${whole}.${cents}`;
};

/**
 * Full classification of the 42 audit rpc_disabled names for this remediation batch.
 * safe_now — implemented here (or already bridged / read allowlisted)
 * already_bridged — client redirect already existed
 * read_only — added to READ_RPCS
 * provider_dependent — must stay disabled
 * financial_sensitive — must stay disabled
 */
export const SAFE_WRITE_RPC_CLASSIFICATION = {
  submit_check_review_decision_safe: 'already_bridged',
  get_or_create_notification_preferences: 'already_bridged',
  get_tenant_users_with_profiles: 'read_only',
  is_approval_required: 'read_only',
  accept_mortgage_handling_request: 'safe_now',
  update_mortgage_handling_request_status: 'safe_now',
  // SQL 122: the assigned mortgage agent (or the platform owner) returns its work
  // to the tenant: messages, documents and shipping details on the request's check.
  mortgage_desk_post_message: 'safe_now',
  mortgage_desk_attach_file: 'safe_now',
  mortgage_desk_update_shipping: 'safe_now',
  // SQL 166 (owner 2026-11-14): the same agent (or the platform owner) switches the request's loss draft between
  // Monitored and Not Monitored; the tenant sees a check-thread message. No money, no provider.
  mortgage_desk_set_monitoring: 'safe_now',
  log_audit: 'safe_now',
  init_loss_draft_documents: 'safe_now',
  loss_draft_set_lender: 'safe_now',
  loss_draft_action: 'safe_now', // escrow/draw actions record amounts only (owner decision 2026-10-30)
  submit_homeowner_intro_request: 'safe_now',
  register_session: 'safe_now',
  validate_session: 'safe_now',
  invalidate_session: 'safe_now',
  resolve_check_case: 'safe_now',
  admin_set_contractor_pro: 'safe_now',
  admin_set_check_claim: 'safe_now',
  record_check_return: 'safe_now',
  resolve_check_return: 'safe_now',
  get_payment_direction_by_token: 'financial_sensitive',
  admin_override_check_status: 'safe_now',
  admin_delete_check: 'already_bridged', // client → DELETE /workflow/checks
  deposit_action: 'safe_now_subset', // provider-sensitive actions remain disabled; mark_manual_deposit is the non-CheckAlt close
  assign_deposit_owner: 'financial_sensitive',
  bulk_deposit_closeout: 'financial_sensitive',
  bulk_resolve_deposit_exceptions: 'financial_sensitive',
  bulk_sync_deposit_accounting: 'financial_sensitive',
  mark_deposit_closeout: 'financial_sensitive',
  generate_next_deposit_action: 'financial_sensitive',
  generate_deposit_daily_digest: 'financial_sensitive',
  refresh_all_deposit_next_actions: 'financial_sensitive',
  rebalance_deposit_workload: 'financial_sensitive',
  run_deposit_escalation_check: 'financial_sensitive',
  save_deposit_manager_snapshot: 'financial_sensitive',
  resolve_deposit_exception: 'financial_sensitive',
  submit_manager_approval: 'financial_sensitive',
  review_manager_approval: 'financial_sensitive',
  backfill_check_billing_events: 'financial_sensitive',
  submit_payment_direction_by_token: 'financial_sensitive',
  decide_stakeholder_limit_request: 'financial_sensitive',
  // SQL 111: the redeem runs inside aws_apply_referral_code (SECURITY DEFINER, member check,
  // one referral_events INSERT); it never moves money or changes a tenants row.
  apply_referral_code: 'safe_now',
  // SQL 148: Send to Mortgage Desk, 2nd mortgagee. aws_link_second_mortgagee (SECURITY DEFINER, member
  // check) marks the 1st request 1 of 2 and the 2nd 2 of 2; no money, no provider.
  link_second_mortgagee: 'safe_now',
  // SQL 185 (owner 2026-12-05, Monitored Claims): the tenant sends a completed Mortgage Desk request back to
  // the same agent. aws_loss_draft_return_to_mortgage_agent (SECURITY DEFINER, member check) reopens it and
  // audits the return; no money, no provider.
  loss_draft_return_to_mortgage_agent: 'safe_now',
  // SQL 186 (owner 2026-12-07, a check made out to two mortgage companies): the tenant adds the 2nd mortgage
  // company's loss draft to the check's 1st. aws_add_second_loss_draft (SECURITY DEFINER, member check, tenant
  // from the 1st loss draft's check) writes loss_draft_tracking and the audit logs only; no money, no provider.
  loss_draft_add_second: 'safe_now',
  // SQL 188 (owner 2026-12-08, the loss draft Docs tab's Add document): a member of the loss draft's check tenant,
  // or a mortgage agent on an open or assigned request for the check, adds one not-required document.
  // aws_add_loss_draft_document (SECURITY DEFINER) writes loss_draft_documents and one loss_draft_audit_log row
  // only; no money, no provider.
  loss_draft_add_document: 'safe_now',
  // SQL 141 / SQL 165 (owner 2026-11-13, vendor payments): a member adds or removes a vendor payee by
  // Partner Code (aws_vendor_payee_add / aws_vendor_payee_remove, SECURITY DEFINER, member check, write
  // only tenant_vendor_payees) and lists its live payees (aws_vendor_payees_for_tenant, read only). No
  // money moves here; paying a vendor is moov-disburse.
  vendor_payee_add: 'safe_now',
  vendor_payee_remove: 'safe_now',
  vendor_payees_list: 'safe_now',
  add_partner_stakeholder_to_check: 'provider_dependent',
  ensure_partner_stakeholders: 'provider_dependent',
  save_checkalt_settings: 'safe_now',
  save_checkalt_tenant_auto_deposit: 'safe_now',
  save_claim_settlement_breakdown: 'safe_now',
  // SQL 167 (owner 2026-11-14, "Need to be able to change/correct claim number once edited for ledger to link
  // to existing claim"): claim_ledger_relink_check (SECURITY DEFINER, EXECUTE for checksops only) moves one
  // linked, not yet deposited check, with its loss draft and signature request rows, to the same-tenant claim
  // the corrected number names. No money, no provider; the tenant and actor come from the verified sign-in.
  claim_ledger_relink_check: 'safe_now',
};

/** RPCs executed via POST /data/rpc write path. */
export const SAFE_WRITE_RPCS = new Set([
  'accept_mortgage_handling_request',
  'update_mortgage_handling_request_status',
  ...MORTGAGE_DESK_RPCS,
  'log_audit',
  'init_loss_draft_documents',
  'loss_draft_set_lender',
  'loss_draft_action',
  'submit_homeowner_intro_request',
  'register_session',
  'validate_session',
  'invalidate_session',
  'resolve_check_case',
  'admin_set_contractor_pro',
  'admin_set_check_claim',
  'record_check_return',
  'resolve_check_return',
  'deposit_action',
  'save_checkalt_settings',
  'save_checkalt_tenant_auto_deposit',
  'claim_ledger_link_or_create',
  'claim_ledger_relink_check',
  'admin_override_check_status',
  'apply_referral_code',
  SAVE_CLAIM_SETTLEMENT_BREAKDOWN,
  'link_second_mortgagee',
  'loss_draft_return_to_mortgage_agent',
  'loss_draft_add_second',
  'loss_draft_add_document',
  'vendor_payee_add',
  'vendor_payee_remove',
  'vendor_payees_list',
]);

const SESSION_RPCS = new Set(['register_session', 'validate_session', 'invalidate_session', 'log_audit']);

/**
 * Deposit after payout (owner, 2026-11-11): a check that money already went out of belongs in Funds
 * Released, not Deposited. The database moves a check to Funds Released only when a payout split
 * changes (recompute_check_release_stage, fired by the split/batch triggers), so a check paid out
 * first and marked deposited afterwards (paid by outside check 2026-09-24, marked deposited at the
 * branch 2026-11-10) was left in Deposited for good. Run right after the deposit
 * write, in the same transaction, this applies the same rule as recompute_check_release_stage: at
 * least one split in a paid status and none still in flight -> funds_released, on the check and on
 * its claim_checks rows. A check with no payouts, or a payout still pending, stays deposited.
 */
export const RELEASE_AFTER_DEPOSIT_SQL = {
  // The check's payout splits: paid (submitted .. processed) and still in flight (anything not paid and not ended).
  payouts: `SELECT count(*) FILTER (
             WHERE lower(coalesce(s.status, '')) IN ('submitted', 'settled', 'completed', 'paid', 'sent', 'cleared', 'processed')
           )::int AS paid,
           count(*) FILTER (
             WHERE lower(coalesce(s.status, '')) NOT IN (
               'submitted', 'settled', 'completed', 'paid', 'sent', 'cleared', 'processed',
               'failed', 'returned', 'rejected', 'declined', 'canceled', 'cancelled', 'voided')
           )::int AS outstanding
      FROM public.disbursement_splits s
      JOIN public.disbursement_batches b ON b.id = s.batch_id
     WHERE b.check_intake_item_id = $1::uuid`,
  check: `UPDATE public.check_intake_items
       SET check_stage = 'funds_released'::public.check_stage, updated_at = now()
     WHERE id = $1::uuid
       AND check_stage IS DISTINCT FROM 'funds_released'::public.check_stage
    RETURNING id`,
  claimChecks: `UPDATE public.claim_checks
       SET check_stage = 'funds_released'::public.check_stage, updated_at = now()
     WHERE check_intake_item_id = $1::uuid
       AND check_stage IS DISTINCT FROM 'funds_released'::public.check_stage`,
};

export const RELEASE_AFTER_DEPOSIT_SAVEPOINT = 'deposit_release_after_payout';

/**
 * Runs RELEASE_AFTER_DEPOSIT_SQL (payouts, then the check, then its claim_checks rows) inside a savepoint; the
 * deposit's earlier SELECT ... FOR UPDATE already holds the check row. If it cannot run (a grant or policy this login
 * lacks), the deposit itself still stands, as Deposited, exactly as before this step existed; the
 * failure is logged with its SQLSTATE only. Returns true when the check was moved.
 */
export const releaseIfPaidOut = async (client, checkId) => {
  await client.query(`SAVEPOINT ${RELEASE_AFTER_DEPOSIT_SAVEPOINT}`);
  try {
    const payouts = (await client.query(RELEASE_AFTER_DEPOSIT_SQL.payouts, [checkId])).rows[0] || {};
    let moved = false;
    if (Number(payouts.paid) > 0 && Number(payouts.outstanding) === 0) {
      moved = Boolean((await client.query(RELEASE_AFTER_DEPOSIT_SQL.check, [checkId])).rowCount);
      if (moved) await client.query(RELEASE_AFTER_DEPOSIT_SQL.claimChecks, [checkId]);
    }
    await client.query(`RELEASE SAVEPOINT ${RELEASE_AFTER_DEPOSIT_SAVEPOINT}`);
    return moved;
  } catch (error) {
    await client.query(`ROLLBACK TO SAVEPOINT ${RELEASE_AFTER_DEPOSIT_SAVEPOINT}`);
    await client.query(`RELEASE SAVEPOINT ${RELEASE_AFTER_DEPOSIT_SAVEPOINT}`);
    console.warn(JSON.stringify({ event: 'deposit_release_after_payout_skipped', code: error?.code || null }));
    return false;
  }
};

/** Deposit Ops actions that do not move money or call a provider. */
/**
 * mark_manual_deposit records an out-of-band / branch deposit. It never
 * calls CheckAlt and never fabricates a provider transaction id.
 */
export const SAFE_DEPOSIT_ACTIONS = new Set([
  'prepare_deposit',
  'assign_provider',
  'mark_manual_deposit',
]);

const CHECKALT_SETTINGS_COLUMNS = new Set([
  'base_url',
  'merchant',
  'fi_key',
  'business_unit',
  'depositor_account_id',
  'default_enabled',
  'auto_approve_enabled',
  'auto_approve_max_cents',
  'notes',
]);

const CHECKALT_SETTINGS_SECRETS = new Set([
  'cached_jwt',
  'cached_jwt_expires_at',
  'webhook_secret',
]);

const CHECKALT_AUTO_DEPOSIT_COLUMNS = new Set([
  'auto_approve_enabled',
  'auto_approve_max_cents',
]);

export const AWS_SAVE_CHECKALT_TENANT_AUTO_DEPOSIT_SQL =
  'SELECT public.aws_save_checkalt_tenant_auto_deposit($1::uuid, $2::jsonb) AS result';

export { IS_PLATFORM_OWNER_SQL };

const denied = (spoof, extra) => ({
  ok: false,
  statusCode: extra.statusCode || 403,
  spoofFieldsIgnored: spoof,
  providerExecution: false,
  productionSupabaseChanged: false,
  ...extra,
});

const ok = ({ mapping, claims, spoof, data }) => ({
  ok: true,
  statusCode: 200,
  data,
  applicationUserId: mapping.application_user_id,
  authUid: mapping.application_user_id,
  cognitoSub: claims.sub,
  spoofFieldsIgnored: spoof,
  authorizationSource: 'rls',
  providerExecution: false,
  productionSupabaseChanged: false,
  writesEnabled: true,
});

const rolesOf = async (client, userId) => {
  const rows = (await client.query(USER_ROLES_SQL, [userId])).rows;
  return new Set(rows.map((row) => String(row.role || '').toLowerCase()));
};

const requireRole = async (client, userId, allowed) => {
  const roles = await rolesOf(client, userId);
  if (![...allowed].some((role) => roles.has(role))) {
    return { error: 'not_authorized', message: 'Insufficient role for this workflow RPC' };
  }
  return { roles };
};

// Owner policy: every member of the tenant is a user with the same rights; partners and other tenants do not act.
// The tenant must be one of the caller's own tenant_users tenants (the role
// column is ignored); platform admin/staff roles give no shortcut into a tenant.
export const TENANT_MEMBER_SQL = `SELECT 1 FROM public.tenant_users
     WHERE user_id = $1::uuid AND tenant_id = $2::uuid
     LIMIT 1`;

const isTenantMember = async (client, userId, tenantId) => {
  if (!isUuid(tenantId)) return false;
  return (await client.query(TENANT_MEMBER_SQL, [userId, tenantId])).rows.length > 0;
};

const arg = (args, ...keys) => {
  for (const key of keys) {
    if (args[key] !== undefined && args[key] !== null) return args[key];
  }
  return null;
};

const executeLogAudit = async ({ client, mapping, args }) => {
  const action = String(arg(args, 'p_action') || '').trim();
  const recordType = String(arg(args, 'p_record_type') || '').trim();
  if (!action || !recordType) {
    return { error: 'missing_required_field', field: !action ? 'p_action' : 'p_record_type' };
  }
  const parseJson = (value) => {
    if (value == null || value === '') return null;
    if (typeof value === 'object') return value;
    try { return JSON.parse(String(value)); } catch { return null; }
  };
  const rows = (await client.query(
    `INSERT INTO public.audit_logs (
       user_id, action, record_type, record_id, old_values, new_values, metadata
     ) VALUES (
       $1::uuid, $2::text, $3::text, $4::text, $5::jsonb, $6::jsonb, $7::jsonb
     ) RETURNING id`,
    [
      mapping.application_user_id,
      action.slice(0, 120),
      recordType.slice(0, 120),
      arg(args, 'p_record_id') == null ? null : String(arg(args, 'p_record_id')).slice(0, 200),
      parseJson(arg(args, 'p_old_values')),
      parseJson(arg(args, 'p_new_values')),
      parseJson(arg(args, 'p_metadata')),
    ],
  )).rows;
  return { data: rows[0]?.id || null };
};

const executeRegisterSession = async ({ client, mapping, args }) => {
  const token = String(arg(args, 'p_session_token') || '').trim();
  if (!token || token.length > 200) return { error: 'invalid_field', field: 'p_session_token' };
  await client.query(
    `UPDATE public.user_sessions SET is_active = false
     WHERE user_id = $1::uuid AND is_active = true`,
    [mapping.application_user_id],
  );
  const roleVersion = (await client.query(
    'SELECT version FROM public.role_version_tracker WHERE user_id = $1::uuid',
    [mapping.application_user_id],
  )).rows[0]?.version ?? 1;
  const rows = (await client.query(
    `INSERT INTO public.user_sessions (
       user_id, session_token, device_info, ip_address, role_version
     ) VALUES ($1::uuid, $2::text, $3::text, $4::text, $5::int)
     RETURNING id`,
    [
      mapping.application_user_id,
      token,
      arg(args, 'p_device_info') == null ? null : String(arg(args, 'p_device_info')).slice(0, 500),
      arg(args, 'p_ip_address') == null ? null : String(arg(args, 'p_ip_address')).slice(0, 80),
      roleVersion,
    ],
  )).rows;
  return { data: rows[0]?.id || null };
};

const executeValidateSession = async ({ client, mapping, args }) => {
  const token = String(arg(args, 'p_session_token') || '').trim();
  if (!token) return { data: [{ is_valid: false, reason: 'No session token', user_id: null }] };
  const session = (await client.query(
    `SELECT * FROM public.user_sessions
     WHERE session_token = $1::text AND is_active = true AND user_id = $2::uuid`,
    [token, mapping.application_user_id],
  )).rows[0];
  if (!session) {
    return { data: [{ is_valid: false, reason: 'Session not found or inactive', user_id: null }] };
  }
  if (session.expires_at && new Date(session.expires_at) < new Date()) {
    await client.query('UPDATE public.user_sessions SET is_active = false WHERE id = $1::uuid', [session.id]);
    return { data: [{ is_valid: false, reason: 'Session expired', user_id: session.user_id }] };
  }
  if (session.last_activity_at && new Date(session.last_activity_at) < new Date(Date.now() - 30 * 60 * 1000)) {
    await client.query('UPDATE public.user_sessions SET is_active = false WHERE id = $1::uuid', [session.id]);
    return { data: [{ is_valid: false, reason: 'Session timed out due to inactivity', user_id: session.user_id }] };
  }
  await client.query(
    `UPDATE public.user_sessions SET last_activity_at = now() WHERE id = $1::uuid`,
    [session.id],
  );
  return { data: [{ is_valid: true, reason: 'Valid', user_id: session.user_id }] };
};

const executeInvalidateSession = async ({ client, mapping, args }) => {
  const token = String(arg(args, 'p_session_token') || '').trim();
  if (!token) return { data: false };
  const result = await client.query(
    `UPDATE public.user_sessions SET is_active = false
     WHERE session_token = $1::text AND user_id = $2::uuid`,
    [token, mapping.application_user_id],
  );
  return { data: (result.rowCount || 0) > 0 };
};

const executeAcceptMortgage = async ({ client, mapping, args }) => {
  // Owner policy: mortgage agents keep cross-tenant access to mortgage handling
  // requests; platform admin/staff do not.
  const gated = await requireRole(client, mapping.application_user_id, ['mortgage_agent']);
  if (gated.error) return gated;
  const requestId = arg(args, '_request_id', 'request_id');
  if (!isUuid(requestId)) return { error: 'invalid_uuid', field: '_request_id' };
  const rows = (await client.query(
    `UPDATE public.mortgage_handling_requests
     SET assigned_employee_id = $2::uuid,
         status = 'in_progress',
         accepted_at = COALESCE(accepted_at, now()),
         updated_at = now()
     WHERE id = $1::uuid
       AND assigned_employee_id IS NULL
       AND status = 'requested'
     RETURNING *`,
    [requestId, mapping.application_user_id],
  )).rows;
  if (!rows.length) return { error: 'already_taken', message: 'already_taken' };
  // JS accrual .catch() swallows 42501 but still aborts the Postgres
  // transaction. Without a savepoint, COMMIT becomes ROLLBACK and the UI
  // shows "Write transaction did not commit". The DB trigger
  // tr_accrue_mortgage_ops_billing remains the durable $10/$5 path.
  try {
    await client.query('SAVEPOINT mortgage_ops_accrue');
    try {
      const { accrueMortgageOpsAcceptedRequest } = await import('./mortgage-ops-usage.mjs');
      await accrueMortgageOpsAcceptedRequest(client, { request: rows[0], persist: true });
      await client.query('RELEASE SAVEPOINT mortgage_ops_accrue');
    } catch {
      await client.query('ROLLBACK TO SAVEPOINT mortgage_ops_accrue');
    }
  } catch {
    try { await client.query('ROLLBACK TO SAVEPOINT mortgage_ops_accrue'); } catch { /* ignore */ }
  }
  return { data: rows[0] };
};

const executeUpdateMortgageStatus = async ({ client, mapping, args }) => {
  // Mortgage agents only, and only on requests assigned to them.
  const gated = await requireRole(client, mapping.application_user_id, ['mortgage_agent']);
  if (gated.error) return gated;
  const requestId = arg(args, '_request_id', 'request_id');
  const status = String(arg(args, '_status', 'status') || '').trim();
  const notes = arg(args, '_notes', 'notes');
  if (!isUuid(requestId)) return { error: 'invalid_uuid', field: '_request_id' };
  if (!['in_progress', 'completed', 'cancelled'].includes(status)) {
    return { error: 'invalid_status', message: 'invalid_status' };
  }
  const rows = (await client.query(
    `UPDATE public.mortgage_handling_requests
     SET status = $2::text,
         completed_at = CASE WHEN $2::text = 'completed' THEN now() ELSE completed_at END,
         work_notes = CASE
           WHEN $3::text IS NULL OR length(trim($3::text)) = 0 THEN work_notes
           ELSE COALESCE(work_notes || E'\n\n', '') ||
                to_char(now(), 'YYYY-MM-DD HH24:MI') || ' — ' || trim($3::text)
         END,
         updated_at = now()
     WHERE id = $1::uuid
       AND assigned_employee_id = $4::uuid
     RETURNING *`,
    [requestId, status, notes == null ? null : String(notes).slice(0, 4000), mapping.application_user_id],
  )).rows;
  if (!rows.length) return { error: 'not_assigned_to_you', message: 'not_assigned_to_you' };
  // SQL 122: a mid-work note is also posted on the check thread for the tenant;
  // a completion adds the homeowner timeline row. Neither ever fails the update.
  const extra = await afterMortgageDeskStatusUpdate(client, { request: rows[0], status, note: notes });
  return { data: { ...rows[0], ...extra } };
};

const executeInitLossDraftDocuments = async () => ({ data: null });

const executeLossDraftSetLender = async ({ client, mapping, args }) => {
  const draftId = arg(args, 'p_loss_draft_id');
  const lenderName = String(arg(args, 'p_lender_name') || '').trim();
  if (!isUuid(draftId)) return { error: 'invalid_uuid', field: 'p_loss_draft_id' };
  if (!lenderName) return { error: 'invalid_field', field: 'p_lender_name' };
  const draft = (await client.query(
    `SELECT ld.*, ci.tenant_id
     FROM public.loss_draft_tracking ld
     LEFT JOIN public.check_intake_items ci ON ci.id = ld.check_intake_item_id
     WHERE ld.id = $1::uuid`,
    [draftId],
  )).rows[0];
  if (!draft) return { error: 'rls_denied', message: 'Loss draft record not found' };
  if (!(await isTenantMember(client, mapping.application_user_id, draft.tenant_id))) {
    return { error: 'not_authorized', message: 'Not authorized' };
  }
  let companyId = (await client.query(
    `SELECT id FROM public.mortgage_companies WHERE lower(name) = lower($1::text) ORDER BY created_at ASC LIMIT 1`,
    [lenderName],
  )).rows[0]?.id || null;
  if (!companyId) {
    companyId = (await client.query(
      `INSERT INTO public.mortgage_companies (name, is_active)
       VALUES ($1::text, true)
       RETURNING id`,
      [lenderName.slice(0, 200)],
    )).rows[0]?.id;
  }
  const rows = (await client.query(
    `UPDATE public.loss_draft_tracking
     SET mortgage_servicer = $2::text,
         mortgage_company_id = $3::uuid,
         updated_at = now()
     WHERE id = $1::uuid
     RETURNING *`,
    [draftId, lenderName.slice(0, 200), companyId],
  )).rows;
  await client.query(
    `INSERT INTO public.loss_draft_audit_log (loss_draft_id, action, actor_id, notes)
     VALUES ($1::uuid, 'set_lender', $2::uuid, $3::text)`,
    [draftId, mapping.application_user_id, `Lender set to ${lenderName.slice(0, 200)}`],
  );
  return { data: null, row: rows[0] };
};

const LOSS_DRAFT_AUDIT_VALUES_SQL = `SELECT escrow_status, monitoring_type, total_escrowed, draw_amount_released, holdback_amount
     FROM public.loss_draft_tracking WHERE id = $1::uuid`;

const insertCheckAuditLog = (client, { checkId, actorId, eventType, description, eventData }) => client.query(
  `INSERT INTO public.check_audit_log (
     check_id, tenant_id, actor_id, event_type, event_description, event_data
   ) VALUES (
     $1::uuid,
     (SELECT tenant_id FROM public.check_intake_items WHERE id = $1::uuid),
     $2::uuid,
     $3::text,
     $4::text,
     $5::jsonb
   )`,
  [checkId, actorId, eventType, description, JSON.stringify(eventData)],
);

/** Closing a file removes it as production's endorsing override does: tracking, its audit and document rows. */
const deleteLossDraftFile = async (client, draftId) => {
  await client.query('DELETE FROM public.loss_draft_audit_log WHERE loss_draft_id = $1::uuid', [draftId]);
  await client.query('DELETE FROM public.loss_draft_documents WHERE loss_draft_id = $1::uuid', [draftId]);
  await client.query('DELETE FROM public.loss_draft_tracking WHERE id = $1::uuid', [draftId]);
};

/**
 * Each recorded draw is also listed in loss_draft_releases (the Draws tab). A
 * missing grant or RLS refusal there never fails the recorded amount: the insert
 * runs in a savepoint and the response says whether the row was written.
 */
const recordLossDraftReleaseRow = async (client, { draftId, amount, notes, actorId }) => {
  try {
    await client.query('SAVEPOINT loss_draft_release_row');
    try {
      await client.query(
        `INSERT INTO public.loss_draft_releases (
           loss_draft_id, draw_number, amount_requested, amount_released,
           release_date, released_at, status, notes, created_by
         ) VALUES (
           $1::uuid,
           (SELECT COALESCE(MAX(r.draw_number), 0) + 1 FROM public.loss_draft_releases r WHERE r.loss_draft_id = $1::uuid),
           $2::numeric, $2::numeric,
           CURRENT_DATE, now(), 'released', $3::text, $4::uuid
         )`,
        [draftId, amount, notes, actorId],
      );
      await client.query('RELEASE SAVEPOINT loss_draft_release_row');
      return true;
    } catch {
      await client.query('ROLLBACK TO SAVEPOINT loss_draft_release_row');
      return false;
    }
  } catch {
    try { await client.query('ROLLBACK TO SAVEPOINT loss_draft_release_row'); } catch { /* ignore */ }
    return false;
  }
};

const MONITORED_NO_ENDORSING = {
  error: 'monitored_no_endorsing',
  message: 'A monitored loss draft stays in Loss Draft: the bank deposits the check, so it is never sent to Endorsing.',
};

const executeLossDraftAction = async ({ client, mapping, args }) => {
  const draftId = arg(args, 'p_loss_draft_id');
  const action = String(arg(args, 'p_action') || '').trim();
  const notes = arg(args, 'p_notes');
  let extra = arg(args, 'p_extra') || {};
  if (typeof extra === 'string') {
    try { extra = JSON.parse(extra); } catch { extra = {}; }
  }
  if (!isUuid(draftId)) return { error: 'invalid_uuid', field: 'p_loss_draft_id' };
  if (!SAFE_LOSS_DRAFT_ACTIONS.has(action)) {
    return {
      error: 'rpc_financial_disabled',
      message: `loss_draft_action '${action}' is financial/authorization-sensitive and remains disabled on AWS staging`,
      action,
    };
  }
  let amount = null;
  if (LOSS_DRAFT_AMOUNT_ACTIONS.has(action)) {
    amount = parseLossDraftAmount(arg(args, 'p_amount'));
    if (!amount) {
      return {
        error: 'invalid_field',
        field: 'p_amount',
        message: 'Enter a positive amount in dollars and cents (at most 2 decimals).',
      };
    }
  }
  const draft = (await client.query(
    'SELECT * FROM public.loss_draft_tracking WHERE id = $1::uuid FOR UPDATE',
    [draftId],
  )).rows[0];
  if (!draft) return { error: 'rls_denied', message: 'Loss draft record not found' };
  const isMonitored = draft.monitoring_type !== 'not_monitored';
  const actorId = mapping.application_user_id;
  const notesText = notes == null ? null : String(notes).slice(0, 2000);
  const oldValues = {
    escrow_status: draft.escrow_status,
    monitoring_type: draft.monitoring_type,
    total_escrowed: draft.total_escrowed ?? null,
    draw_amount_released: draft.draw_amount_released ?? null,
    holdback_amount: draft.holdback_amount ?? null,
  };
  const tracking = extra?.tracking_number ? String(extra.tracking_number).slice(0, 120) : null;

  // Owner policy: every member of the tenant is a user with the same rights; partners and other
  // tenants do not act. Checked before any write for each action that moves a check, closes the
  // file or records an amount.
  if (action === 'admin_reset_status' || action === 'send_for_endorsements' || LOSS_DRAFT_ESCROW_ACTIONS.has(action)) {
    const draftTenant = (await client.query(LOSS_DRAFT_TENANT_SQL, [draftId])).rows[0]?.tenant_id || null;
    if (!(await isTenantMember(client, actorId, draftTenant))) {
      return {
        error: 'not_authorized',
        message: action === 'admin_reset_status'
          ? 'Not authorized to reset this loss draft'
          : 'Not authorized for this loss draft',
      };
    }
  }
  if (LOSS_DRAFT_ESCROW_ACTIONS.has(action)) {
    if (!isMonitored) {
      return {
        error: 'not_monitored_no_escrow',
        message: 'Escrow and draws are recorded on monitored loss drafts only.',
      };
    }
    if (CLOSED_LOSS_DRAFT_STATUSES.has(draft.escrow_status)) {
      return { error: 'loss_draft_closed', message: 'This loss draft file is closed.' };
    }
  }

  let releaseRecorded = null;
  if (action === 'set_monitoring_type') {
    const monitoringType = String(extra?.monitoring_type || 'monitored');
    if (!['monitored', 'not_monitored'].includes(monitoringType)) {
      return { error: 'invalid_field', field: 'monitoring_type' };
    }
    await client.query(
      `UPDATE public.loss_draft_tracking
       SET monitoring_type = $2::text, updated_at = now()
       WHERE id = $1::uuid`,
      [draftId, monitoringType],
    );
  } else if (action === 'mark_sent') {
    await client.query(
      `UPDATE public.loss_draft_tracking
       SET escrow_status = 'sent_to_lender',
           check_sent_date = COALESCE(check_sent_date, CURRENT_DATE),
           tracking_number_sent = COALESCE($2::text, tracking_number_sent),
           last_contact_at = now(),
           updated_at = now()
       WHERE id = $1::uuid`,
      [draftId, tracking],
    );
  } else if (action === 'mark_received_back') {
    await client.query(
      `UPDATE public.loss_draft_tracking
       SET escrow_status = 'check_received_back',
           check_received_back_date = COALESCE(check_received_back_date, CURRENT_DATE),
           updated_at = now()
       WHERE id = $1::uuid`,
      [draftId],
    );
  } else if (action === 'send_for_endorsements') {
    // Owner decision 2026-10-30: a monitored check never goes to Endorsing (the bank deposits
    // it). A not-monitored check goes once the mortgage company's endorsement is on file: the
    // file was marked received back, or the endorsed back of the check was uploaded (the upload
    // is the evidence the check came back, so the received-back step is not required first).
    if (isMonitored) return MONITORED_NO_ENDORSING;
    if (CLOSED_LOSS_DRAFT_STATUSES.has(draft.escrow_status)) {
      return { error: 'loss_draft_closed', message: 'This loss draft file is closed.' };
    }
    if (draft.escrow_status !== 'check_received_back') {
      const onFile = draft.check_intake_item_id
        ? (await client.query(ENDORSED_BACK_IMAGE_SQL, [draft.check_intake_item_id])).rows.length > 0
        : false;
      if (!onFile) {
        return {
          error: 'endorsed_back_image_required',
          message: 'Upload the endorsed back of the check before sending it to Endorsing.',
        };
      }
    }
    await client.query(
      `UPDATE public.loss_draft_tracking
       SET escrow_status = 'endorsing',
           check_received_back_date = COALESCE(check_received_back_date, CURRENT_DATE),
           updated_at = now()
       WHERE id = $1::uuid`,
      [draftId],
    );
    if (draft.check_intake_item_id) {
      const moved = (await client.query(
        `UPDATE public.check_intake_items
         SET status = 'endorsements_in_progress',
             check_stage = 'endorsing',
             updated_at = now()
         WHERE id = $1::uuid
           AND deposited_at IS NULL
         RETURNING id`,
        [draft.check_intake_item_id],
      )).rows.length > 0;
      await insertCheckAuditLog(client, {
        checkId: draft.check_intake_item_id,
        actorId,
        eventType: 'loss_draft_sent_to_endorsing',
        description: moved
          ? 'Endorsed check from the mortgage company: sent to Endorsing; loss draft file closed.'
          : 'Endorsed check from the mortgage company: loss draft file closed; the check was already deposited and did not move.',
        eventData: { loss_draft_id: draftId, prior_escrow_status: draft.escrow_status, check_moved: moved },
      });
    }
  } else if (action === 'mark_escrowed') {
    await client.query(
      `UPDATE public.loss_draft_tracking
       SET escrow_status = 'escrowed',
           total_escrowed = $2::numeric,
           check_received_date = COALESCE(check_received_date, CURRENT_DATE),
           updated_at = now()
       WHERE id = $1::uuid`,
      [draftId, amount],
    );
  } else if (action === 'request_draw') {
    await client.query(
      `UPDATE public.loss_draft_tracking
       SET escrow_status = 'first_draw_requested',
           draw_amount_requested = COALESCE(draw_amount_requested, 0) + $2::numeric,
           draw_stage = draw_stage + 1,
           updated_at = now()
       WHERE id = $1::uuid`,
      [draftId, amount],
    );
  } else if (action === 'record_release') {
    await client.query(
      `UPDATE public.loss_draft_tracking
       SET escrow_status = CASE
             WHEN COALESCE(draw_amount_released, 0) + $2::numeric >= COALESCE(total_escrowed, 0)
               AND COALESCE(total_escrowed, 0) > 0
             THEN 'final_release_complete'
             ELSE 'partial_release'
           END,
           draw_amount_released = COALESCE(draw_amount_released, 0) + $2::numeric,
           updated_at = now()
       WHERE id = $1::uuid`,
      [draftId, amount],
    );
    releaseRecorded = await recordLossDraftReleaseRow(client, { draftId, amount, notes: notesText, actorId });
  } else if (action === 'record_holdback') {
    await client.query(
      `UPDATE public.loss_draft_tracking
       SET holdback_amount = $2::numeric,
           updated_at = now()
       WHERE id = $1::uuid`,
      [draftId, amount],
    );
  } else if (action === 'mark_final_release') {
    await client.query(
      `UPDATE public.loss_draft_tracking
       SET escrow_status = 'final_release_complete',
           draw_amount_released = COALESCE(total_escrowed, draw_amount_released),
           updated_at = now()
       WHERE id = $1::uuid`,
      [draftId],
    );
  } else if (action === 'admin_reset_status') {
    const target = String(extra?.target_status || '').trim();
    if (!SAFE_LOSS_DRAFT_RESET_STATUSES.has(target)) {
      return {
        error: 'rpc_financial_disabled',
        message: `admin_reset_status to '${target}' is not enabled (financial or unsupported)`,
        target,
      };
    }
    if (target === LOSS_DRAFT_REVIEW_TARGET) {
      // Owner decision 2026-10-30 ("Always close it"): Review closes the loss-draft file and
      // returns its check to Review, the status and stage return_to_review uses.
      if (draft.check_intake_item_id) {
        const moved = (await client.query(
          `UPDATE public.check_intake_items
           SET status = 'needs_review',
               check_stage = 'review',
               updated_at = now()
           WHERE id = $1::uuid AND deposited_at IS NULL
           RETURNING id`,
          [draft.check_intake_item_id],
        )).rows.length > 0;
        await insertCheckAuditLog(client, {
          checkId: draft.check_intake_item_id,
          actorId,
          eventType: 'loss_draft_returned_to_review',
          description: moved
            ? 'Override moved check to Review; loss draft file closed.'
            : 'Override closed the loss draft file; the check was already deposited and did not move.',
          eventData: {
            loss_draft_id: draftId,
            prior_escrow_status: draft.escrow_status,
            monitoring_type: draft.monitoring_type,
            check_moved: moved,
            notes: notesText,
          },
        });
      }
      await deleteLossDraftFile(client, draftId);
      return { data: null };
    }
    if (target === 'endorsing') {
      if (isMonitored) return MONITORED_NO_ENDORSING;
      if (draft.check_intake_item_id) {
        await client.query(
          `UPDATE public.check_intake_items
           SET status = 'endorsements_in_progress',
               check_stage = 'endorsing',
               updated_at = now()
           WHERE id = $1::uuid AND deposited_at IS NULL`,
          [draft.check_intake_item_id],
        );
        await insertCheckAuditLog(client, {
          checkId: draft.check_intake_item_id,
          actorId,
          eventType: 'loss_draft_moved_to_endorsing',
          description: 'Admin reset moved check to Endorsing; loss draft tracking removed.',
          eventData: { loss_draft_id: draftId, prior_escrow_status: draft.escrow_status },
        });
      }
      await deleteLossDraftFile(client, draftId);
      return { data: null };
    }
    await client.query(
      `UPDATE public.loss_draft_tracking
       SET escrow_status = $2::text, updated_at = now()
       WHERE id = $1::uuid`,
      [draftId, target],
    );
  }

  const updated = (await client.query(LOSS_DRAFT_AUDIT_VALUES_SQL, [draftId])).rows[0];
  if (updated) {
    await client.query(
      `INSERT INTO public.loss_draft_audit_log (
         loss_draft_id, action, actor_id, amount, notes, old_values, new_values
       ) VALUES ($1::uuid, $2::text, $3::uuid, $4::numeric, $5::text, $6::jsonb, $7::jsonb)`,
      [
        draftId,
        action,
        actorId,
        amount,
        notesText,
        JSON.stringify(oldValues),
        JSON.stringify(updated),
      ],
    );
  }
  if (releaseRecorded !== null) return { data: { release_recorded: releaseRecorded } };
  return { data: null };
};

const executeHomeownerIntro = async ({ client, args }) => {
  const profileId = arg(args, '_contractor_profile_id', 'contractor_profile_id');
  const name = String(arg(args, '_homeowner_name', 'homeowner_name') || '').trim();
  const email = String(arg(args, '_homeowner_email', 'homeowner_email') || '').trim().toLowerCase();
  const phone = arg(args, '_homeowner_phone', 'homeowner_phone');
  const zip = arg(args, '_property_zip', 'property_zip');
  const lossType = arg(args, '_loss_type', 'loss_type');
  const message = arg(args, '_message', 'message');
  if (!isUuid(profileId)) return { error: 'invalid_uuid', field: '_contractor_profile_id' };
  if (name.length < 2) return { error: 'invalid_field', field: 'homeowner_name' };
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return { error: 'invalid_field', field: 'homeowner_email' };
  const contractor = (await client.query(
    `SELECT id, user_id FROM public.contractor_profiles
     WHERE id = $1::uuid AND is_directory_listed = true AND directory_opt_in = true`,
    [profileId],
  )).rows[0];
  if (!contractor?.user_id) {
    return { error: 'contractor_not_accepting_leads', message: 'contractor not accepting leads' };
  }
  const rows = (await client.query(
    `INSERT INTO public.homeowner_intro_requests (
       contractor_profile_id, contractor_user_id,
       homeowner_name, homeowner_email, homeowner_phone,
       property_zip, loss_type, message
     ) VALUES (
       $1::uuid, $2::uuid, $3::text, $4::text, $5::text, $6::text, $7::text, $8::text
     ) RETURNING id, access_token`,
    [
      profileId,
      contractor.user_id,
      name.slice(0, 120),
      email.slice(0, 255),
      phone == null || phone === '' ? null : String(phone).slice(0, 30),
      zip == null || zip === '' ? null : String(zip).slice(0, 10),
      lossType == null || lossType === '' ? null : String(lossType).slice(0, 80),
      message == null || message === '' ? null : String(message).slice(0, 1000),
    ],
  )).rows;
  return { data: rows[0] ? [{ id: rows[0].id, access_token: rows[0].access_token }] : [] };
};

const executeResolveCheckCase = async ({ client, mapping, args }) => {
  const tenantId = arg(args, '_tenant_id', 'tenant_id');
  if (!isUuid(tenantId)) return { error: 'invalid_uuid', field: '_tenant_id' };
  const claimId = arg(args, '_claim_id', 'claim_id');
  const externalClaimId = arg(args, '_external_claim_id', 'external_claim_id');
  if (claimId && !isUuid(claimId)) return { error: 'invalid_uuid', field: '_claim_id' };
  if (externalClaimId && !isUuid(externalClaimId)) return { error: 'invalid_uuid', field: '_external_claim_id' };
  // Owner policy: every member of the tenant is a user with the same rights; partners and other tenants do not act.
  // Platform admin/staff without a membership do not.
  const member = (await client.query(TENANT_MEMBER_SQL, [mapping.application_user_id, tenantId])).rows[0];
  if (!member) return { error: 'not_authorized', message: 'Not a member of tenant' };
  const claimNumber = arg(args, '_claim_number', 'claim_number');
  const insuredName = arg(args, '_insured_name', 'insured_name');
  const propertyAddress = arg(args, '_property_address', 'property_address');
  const carrierName = arg(args, '_carrier_name', 'carrier_name');
  const vExt = claimId || externalClaimId;
  // When vExt names a claim, the claim must belong to this tenant (its org,
  // or one of this tenant's checks) before any case is looked up or inserted.
  // The org-less branch is broader than RLS (aws_can_access_claim in
  // 11_access_helpers.sql treats NULL org_id claims as owner-only); it is
  // acceptable because check_intake_items.claim_id links are set server-side
  // only, so a tenant cannot attach a foreign claim to its own check.
  // A _claim_id must be such a claim; an _external_claim_id with no claims
  // row is allowed as before.
  let claim = null;
  if (vExt) {
    const found = (await client.query(
      `SELECT c.*, (c.org_id = $2::uuid
           OR (c.org_id IS NULL AND EXISTS (SELECT 1 FROM public.check_intake_items ci
                      WHERE ci.claim_id = c.id AND ci.tenant_id = $2::uuid))) AS in_tenant
       FROM public.claims c
       WHERE c.id = $1::uuid
       LIMIT 1`,
      [vExt, tenantId],
    )).rows[0] || null;
    if ((found && found.in_tenant !== true) || (!found && claimId)) {
      return { error: 'claim_not_in_tenant', message: 'Claim does not belong to this tenant' };
    }
    if (claimId) {
      const { in_tenant: _inTenant, ...row } = found;
      claim = row;
    }
  }
  if (vExt) {
    const existing = (await client.query(
      `SELECT id FROM public.check_cases
       WHERE tenant_id = $1::uuid AND external_system = 'freedom_crm' AND external_claim_id = $2::uuid
       LIMIT 1`,
      [tenantId, vExt],
    )).rows[0];
    if (existing) return { data: existing.id };
  }
  if (!vExt && !claimNumber) return { data: null };
  if (!vExt && claimNumber) {
    const byNumber = (await client.query(
      `SELECT id FROM public.check_cases
       WHERE tenant_id = $1::uuid AND external_claim_id IS NULL
         AND claim_number IS NOT DISTINCT FROM $2::text
       LIMIT 1`,
      [tenantId, claimNumber],
    )).rows[0];
    if (byNumber) return { data: byNumber.id };
  }
  const inserted = (await client.query(
    `INSERT INTO public.check_cases (
       tenant_id, external_system, external_claim_id, claim_number, insured_name,
       insured_email, insured_phone, property_address, carrier_name, policy_number,
       mortgage_company_id, loan_number, loss_date
     ) VALUES (
       $1::uuid, $2::text, $3::uuid, $4::text, $5::text,
       $6::text, $7::text, $8::text, $9::text, $10::text,
       $11::uuid, $12::text, $13::date
     )
     ON CONFLICT DO NOTHING
     RETURNING id`,
    [
      tenantId,
      vExt ? 'freedom_crm' : 'checksops',
      vExt || null,
      claim?.claim_number || claimNumber || null,
      claim?.policyholder_name || insuredName || null,
      claim?.policyholder_email || null,
      claim?.policyholder_phone || null,
      claim?.policyholder_address || propertyAddress || null,
      claim?.insurance_company || carrierName || null,
      claim?.policy_number || null,
      claim?.mortgage_company_id || null,
      claim?.loan_number || null,
      claim?.loss_date || null,
    ],
  )).rows[0];
  if (inserted) return { data: inserted.id };
  if (vExt) {
    const again = (await client.query(
      `SELECT id FROM public.check_cases
       WHERE tenant_id = $1::uuid AND external_system = 'freedom_crm' AND external_claim_id = $2::uuid
       LIMIT 1`,
      [tenantId, vExt],
    )).rows[0];
    // check_cases_external_claim_uidx is global, so the conflicting row may
    // be another tenant's case; never return its id.
    if (!again) return { error: 'check_case_conflict', message: 'Case could not be resolved' };
    return { data: again.id };
  }
  return { data: null };
};

const sameClaimId = (left, right) => {
  if (left == null && right == null) return true;
  if (left == null || right == null) return false;
  return String(left) === String(right);
};

export const executeAdminSetCheckClaim = async ({ client, mapping, args }) => {
  const checkId = arg(args, 'p_check_id', 'check_id');
  if (!isUuid(checkId)) return { error: 'invalid_uuid', field: 'p_check_id' };

  const hasClaim = Object.prototype.hasOwnProperty.call(args || {}, 'p_claim_id')
    || Object.prototype.hasOwnProperty.call(args || {}, 'claim_id');
  if (!hasClaim) return { error: 'missing_required_field', field: 'p_claim_id' };

  const rawClaim = arg(args, 'p_claim_id', 'claim_id');
  const clearing = rawClaim === null || rawClaim === '' || rawClaim === 'null';
  let newClaimId = null;
  if (!clearing) {
    if (!isUuid(rawClaim)) return { error: 'invalid_uuid', field: 'p_claim_id' };
    newClaimId = rawClaim;
  }

  const check = (await client.query(
    `SELECT id, tenant_id, claim_id, deposited_at, amount, status
       FROM public.check_intake_items
      WHERE id = $1::uuid`,
    [checkId],
  )).rows[0];
  if (!check) return { error: 'not_authorized', message: 'check not found or not writable' };

  // Owner policy: every member of the tenant is a user with the same rights; partners and other tenants do not act.
  if (!(await isTenantMember(client, mapping.application_user_id, check.tenant_id))) {
    return { error: 'not_authorized', message: 'Check is not in the caller tenant' };
  }

  if (check.deposited_at) {
    return { error: 'already_deposited', message: 'claim_id cannot change after deposit' };
  }

  const priorClaimId = check.claim_id || null;
  if (sameClaimId(priorClaimId, newClaimId)) {
    return {
      data: {
        ok: true,
        noop: true,
        check_id: checkId,
        prior_claim_id: priorClaimId,
        new_claim_id: newClaimId,
        claim_id: priorClaimId,
      },
    };
  }

  if (newClaimId) {
    const claim = (await client.query(
      `SELECT id, org_id AS tenant_id
         FROM public.claims
        WHERE id = $1::uuid`,
      [newClaimId],
    )).rows[0];
    if (claim && String(claim.tenant_id) !== String(check.tenant_id)) {
      return { error: 'cross_tenant_denied', message: 'Target claim is not in the check tenant' };
    }
  }

  const executed = (await client.query(
    `SELECT public.admin_set_check_claim($1::uuid, $2::uuid, $3::uuid) AS result`,
    [mapping.application_user_id, checkId, newClaimId],
  )).rows[0]?.result;
  const payload = typeof executed === 'string' ? JSON.parse(executed) : executed;
  if (!payload || payload.error) {
    return payload || { error: 'rls_denied', message: 'claim association was not written' };
  }
  return { data: payload };
};

// Contractor Pro approval is a platform-level directory decision: the
// platform owner only (a global user_roles admin is not enough).
const executeAdminSetContractorPro = async ({ client, mapping, args }) => {
  const gated = await requirePlatformOwner(client);
  if (gated.error) return { error: 'not_authorized', message: 'Platform owner required for Contractor Pro approval' };
  const contractorId = arg(args, 'p_contractor_id', 'contractor_id');
  const approve = arg(args, 'p_approve', 'approve');
  if (!isUuid(contractorId)) return { error: 'invalid_uuid', field: 'p_contractor_id' };
  const approveBool = approve === true || approve === 'true';
  if (approveBool) {
    await client.query(
      `UPDATE public.contractor_profiles
       SET tier = 'pro',
           pro_approved_at = now(),
           pro_approved_by = $2::uuid,
           verified_at = COALESCE(verified_at, now()),
           updated_at = now()
       WHERE id = $1::uuid`,
      [contractorId, mapping.application_user_id],
    );
  } else {
    await client.query(
      `UPDATE public.contractor_profiles
       SET pro_approved_at = NULL,
           pro_approved_by = NULL,
           updated_at = now()
       WHERE id = $1::uuid`,
      [contractorId],
    );
  }
  const status = (await client.query(
    'SELECT * FROM public.contractor_verification_status($1::uuid)',
    [contractorId],
  )).rows[0];
  return { data: status || { ok: true } };
};

const executeRecordCheckReturn = async ({ client, mapping, args }) => {
  const checkId = arg(args, 'p_check_id', 'check_id');
  if (!isUuid(checkId)) return { error: 'invalid_uuid', field: 'p_check_id' };
  const check = (await client.query(
    `SELECT id, tenant_id, check_stage, status FROM public.check_intake_items WHERE id = $1::uuid`,
    [checkId],
  )).rows[0];
  if (!check) return { error: 'rls_denied', message: 'Check not found' };
  if (!(await isTenantMember(client, mapping.application_user_id, check.tenant_id))) {
    return { error: 'not_authorized', message: 'Not authorized to record a return for this check' };
  }
  if (check.check_stage === 'returned') {
    return { data: { ok: true, already_returned: true, check_id: checkId } };
  }
  const returnCode = arg(args, 'p_return_code') == null ? null : String(arg(args, 'p_return_code')).slice(0, 80);
  const returnReason = arg(args, 'p_return_reason') == null ? null : String(arg(args, 'p_return_reason')).slice(0, 500);
  const notes = arg(args, 'p_notes') == null ? null : String(arg(args, 'p_notes')).slice(0, 2000);
  const source = String(arg(args, 'p_source') || 'manual').slice(0, 40);
  await client.query(
    `UPDATE public.check_intake_items
     SET check_stage = 'returned'::public.check_stage,
         status = 'returned',
         pre_return_stage = $2::public.check_stage,
         returned_at = COALESCE($3::timestamptz, now()),
         return_code = $4::text,
         return_reason = $5::text,
         return_notes = $6::text,
         return_recorded_by = $7::uuid,
         return_source = $8::text,
         return_resolved_at = NULL,
         return_resolution = NULL,
         updated_at = now()
     WHERE id = $1::uuid`,
    [
      checkId,
      check.check_stage,
      arg(args, 'p_returned_at'),
      returnCode,
      returnReason,
      notes,
      mapping.application_user_id,
      source,
    ],
  );
  await client.query(
    `UPDATE public.claim_checks SET deposit_status = 'returned' WHERE check_intake_item_id = $1::uuid`,
    [checkId],
  ).catch(() => {});
  await client.query(
    `INSERT INTO public.check_audit_log (
       check_id, tenant_id, actor_id, event_type, event_description, event_data
     ) VALUES (
       $1::uuid, $2::uuid, $3::uuid, 'check_returned',
       $4::text, $5::jsonb
     )`,
    [
      checkId,
      check.tenant_id,
      mapping.application_user_id,
      `Check returned: ${returnReason || returnCode || 'unspecified'}`,
      JSON.stringify({
        return_code: returnCode,
        return_reason: returnReason,
        previous_stage: check.check_stage,
        source,
        notes,
        provider_execution: false,
      }),
    ],
  );
  return { data: { ok: true, check_id: checkId, previous_stage: check.check_stage } };
};

const truthy = (value) => value === true || value === 'true' || value === 1 || value === '1';

// Deposits are check work. Owner policy: every member of the tenant is a user with the same rights; partners and other tenants do not act.
// The caller must belong to some tenant here; each deposit is checked again
// against its own check's tenant (requireDepositManagerForTenant).
const requireTenantUser = async (client, userId) => {
  const member = (await client.query(
    `SELECT 1 FROM public.tenant_users
     WHERE user_id = $1::uuid
     LIMIT 1`,
    [userId],
  )).rows[0];
  if (!member) {
    return { error: 'not_authorized', message: 'Insufficient role for this workflow RPC' };
  }
  return { ok: true };
};

const requirePlatformOwner = async (client) => {
  const row = (await client.query(IS_PLATFORM_OWNER_SQL)).rows[0];
  if (!row?.is_owner) {
    return { error: 'not_authorized', message: 'Platform owner required for CheckAlt settings' };
  }
  return { ok: true };
};

/** SQL 90: creates a one-item batch for a pending deposit item of the caller's tenant. */
export const CREATE_DEPOSIT_BATCH_FOR_ITEM_SQL = `SELECT public.aws_create_deposit_batch_for_item($1::uuid, $2::text)::text AS id`;

export const CHECKALT_TENANT_MEMBER_SQL = `SELECT 1 FROM public.tenant_users
     WHERE user_id = $1::uuid AND tenant_id = $2::uuid`;

/**
 * Auto-Deposit approval threshold is a tenant setting (not Check Alt setup):
 * any tenant_users member of this tenant (the role column is ignored). The
 * platform owner, platform admin/staff without a membership of the tenant,
 * partners and other tenants are refused.
 */
const requireOwnTenantMember = async (client, userId, tenantId) => {
  if (!isUuid(tenantId)) {
    return { error: 'invalid_uuid', field: 'tenant_id' };
  }
  const member = (await client.query(CHECKALT_TENANT_MEMBER_SQL, [userId, tenantId])).rows[0];
  if (!member) {
    return { error: 'not_authorized', message: 'Only members of this tenant can change its Auto-Deposit settings' };
  }
  return { ok: true };
};

const requireDepositManagerForTenant = async (client, userId, tenantId) => {
  if (!isUuid(tenantId)) {
    return { error: 'invalid_uuid', field: 'tenant_id' };
  }
  if (!(await isTenantMember(client, userId, tenantId))) {
    return { error: 'not_authorized', message: 'Insufficient role for this workflow RPC' };
  }
  return { ok: true };
};

const canAccessTenant = (client, userId, tenantId) => isTenantMember(client, userId, tenantId);

const executeResolveCheckReturn = async ({ client, mapping, args }) => {
  const checkId = arg(args, 'p_check_id', 'check_id');
  if (!isUuid(checkId)) return { error: 'invalid_uuid', field: 'p_check_id' };
  const check = (await client.query(
    `SELECT id, tenant_id, check_stage, pre_return_stage, status
     FROM public.check_intake_items WHERE id = $1::uuid`,
    [checkId],
  )).rows[0];
  if (!check) return { error: 'rls_denied', message: 'Check not found' };
  if (!(await isTenantMember(client, mapping.application_user_id, check.tenant_id))) {
    return { error: 'not_authorized', message: 'Not authorized' };
  }
  if (check.check_stage !== 'returned') {
    return { data: { ok: true, already_resolved: true, check_id: checkId } };
  }
  const restoreRequested = truthy(arg(args, 'p_restore_stage', 'restore_stage'));
  const restoreStage = restoreRequested ? (check.pre_return_stage || 'review') : 'returned';
  const resolution = arg(args, 'p_resolution') == null ? 'resolved' : String(arg(args, 'p_resolution')).slice(0, 120);
  if (restoreRequested) {
    await client.query(
      `UPDATE public.check_intake_items
       SET check_stage = $2::public.check_stage,
           status = CASE WHEN $2::text = 'returned' THEN status ELSE COALESCE(status, 'needs_review') END,
           return_resolved_at = now(),
           return_resolution = $3::text,
           updated_at = now()
       WHERE id = $1::uuid`,
      [checkId, restoreStage, resolution],
    );
  } else {
    await client.query(
      `UPDATE public.check_intake_items
       SET return_resolved_at = now(),
           return_resolution = $2::text,
           updated_at = now()
       WHERE id = $1::uuid`,
      [checkId, resolution],
    );
  }
  await client.query(
    `INSERT INTO public.check_audit_log (
       check_id, tenant_id, actor_id, event_type, event_description, event_data
     ) VALUES (
       $1::uuid, $2::uuid, $3::uuid, 'check_return_resolved',
       'Check return resolved', $4::jsonb
     )`,
    [
      checkId,
      check.tenant_id,
      mapping.application_user_id,
      JSON.stringify({
        restored_stage: restoreRequested ? restoreStage : null,
        restore_stage: restoreRequested,
        resolution,
        provider_execution: false,
      }),
    ],
  );
  return {
    data: {
      ok: true,
      check_id: checkId,
      restored_stage: restoreRequested ? restoreStage : null,
      restore_stage: restoreRequested,
      check_stage: restoreStage,
    },
  };
};

const executeSaveCheckaltSettings = async ({ client, mapping, args }) => {
  const gated = await requirePlatformOwner(client);
  if (gated.error) return gated;
  const incoming = args && typeof args === 'object' ? { ...args } : {};
  const nested = incoming.p_settings && typeof incoming.p_settings === 'object' ? incoming.p_settings : incoming;
  const updates = [];
  const params = [];
  for (const [key, value] of Object.entries(nested)) {
    if (key.startsWith('p_') && key !== 'p_settings') continue;
    if (CHECKALT_SETTINGS_SECRETS.has(key)) {
      return { error: 'secret_column_denied', field: key };
    }
    if (!CHECKALT_SETTINGS_COLUMNS.has(key)) continue;
    params.push(value);
    updates.push(`${key} = $${params.length}`);
  }
  if (!updates.length) return { error: 'missing_required_field', field: 'settings' };
  params.push(mapping.application_user_id);
  updates.push(`updated_by = $${params.length}`);
  updates.push('updated_at = now()');
  const rows = (await client.query(
    `UPDATE public.checkalt_config
     SET ${updates.join(', ')}
     WHERE singleton = true
     RETURNING id, singleton, base_url, merchant, fi_key, business_unit,
               depositor_account_id, default_enabled, auto_approve_enabled,
               auto_approve_max_cents, notes, created_at, updated_at, updated_by`,
    params,
  )).rows;
  // The browser sees the legacy global account number as the last four only.
  const row = rows[0] || null;
  return { data: row ? { ...row, depositor_account_id: maskAccountNumber(row.depositor_account_id) } : null };
};

const executeSaveCheckaltTenantAutoDeposit = async ({ client, mapping, args }) => {
  const incoming = args && typeof args === 'object' ? { ...args } : {};
  const nested = incoming.p_settings && typeof incoming.p_settings === 'object'
    ? incoming.p_settings
    : incoming;
  let tenantId = arg(incoming, 'p_tenant_id', 'tenant_id')
    || arg(nested, 'p_tenant_id', 'tenant_id');
  if (!tenantId) {
    const memberships = (await client.query(
      `SELECT tenant_id FROM public.tenant_users WHERE user_id = $1::uuid`,
      [mapping.application_user_id],
    )).rows;
    if (memberships.length !== 1) {
      return { error: 'missing_required_field', field: 'tenant_id' };
    }
    tenantId = memberships[0].tenant_id;
  }
  const gated = await requireOwnTenantMember(client, mapping.application_user_id, tenantId);
  if (gated.error) return gated;
  for (const key of Object.keys(nested)) {
    if (key.startsWith('p_') && key !== 'p_settings') continue;
    if (key === 'tenant_id' || key === 'p_tenant_id' || key === 'p_settings') continue;
    if (!CHECKALT_AUTO_DEPOSIT_COLUMNS.has(key)) {
      return { error: 'invalid_field', field: key };
    }
  }
  const hasEnabled = Object.prototype.hasOwnProperty.call(nested, 'auto_approve_enabled');
  const hasMax = Object.prototype.hasOwnProperty.call(nested, 'auto_approve_max_cents');
  if (!hasEnabled && !hasMax) {
    return { error: 'missing_required_field', field: 'auto_approve_enabled' };
  }
  let maxCents = hasMax ? nested.auto_approve_max_cents : undefined;
  if (maxCents === '' || maxCents === undefined) {
    maxCents = hasMax ? null : undefined;
  }
  if (maxCents != null) {
    // null (no ceiling) or a non-negative whole number of cents that fits the
    // integer column. Fractions, booleans and non-numeric strings are refused.
    const numeric = typeof maxCents === 'number'
      || (typeof maxCents === 'string' && /^\d+$/.test(maxCents.trim()));
    maxCents = numeric ? Number(maxCents) : NaN;
    if (!Number.isSafeInteger(maxCents) || maxCents < 0 || maxCents > 2147483647) {
      return { error: 'invalid_field', field: 'auto_approve_max_cents' };
    }
  }
  if (hasEnabled && typeof nested.auto_approve_enabled !== 'boolean') {
    const raw = nested.auto_approve_enabled;
    if (!['true', 'false', 1, 0, '1', '0'].includes(raw)) {
      return { error: 'invalid_field', field: 'auto_approve_enabled' };
    }
  }
  const settings = {};
  if (hasEnabled) settings.auto_approve_enabled = truthy(nested.auto_approve_enabled);
  if (hasMax) settings.auto_approve_max_cents = maxCents;
  try {
    const rows = (await client.query(AWS_SAVE_CHECKALT_TENANT_AUTO_DEPOSIT_SQL, [
      tenantId,
      settings,
    ])).rows;
    const saved = rows[0]?.result || null;
    if (!saved || String(saved.tenant_id) !== String(tenantId)) {
      // The DEFINER RPC raises when no row changes; never report success
      // without the stored values.
      return { error: 'rls_denied', message: 'Auto-Deposit settings were not saved' };
    }
    return { data: saved };
  } catch (error) {
    const message = String(error?.message || '');
    if (/not_authorized/i.test(message) || error?.code === '42501') {
      return { error: 'not_authorized', message: 'Only members of this tenant can change its Auto-Deposit settings' };
    }
    if (/missing_required_field/i.test(message)) {
      return { error: 'missing_required_field', field: 'auto_approve_enabled' };
    }
    if (/invalid_field/i.test(message) || error?.code === '22023') {
      // SQL 80 names the field in DETAIL; anything else gets a neutral field.
      const detail = `${error?.detail || ''} ${message}`;
      const field = /auto_approve_max_cents/.test(detail)
        ? 'auto_approve_max_cents'
        : /auto_approve_enabled/.test(detail)
          ? 'auto_approve_enabled'
          : 'auto_deposit_settings';
      return { error: 'invalid_field', field };
    }
    if (/not_found/i.test(message) || error?.code === 'P0002') {
      return { error: 'rls_denied', message: 'Auto-Deposit account not found' };
    }
    throw error;
  }
};

/** deposit_action refusal when the tenant's deposits are off (tenant-deposits-gate.mjs). */
const depositsGateError = (gate) => ({
  error: gate.error,
  message: gate.message,
  ...(gate.statusCode ? { statusCode: gate.statusCode } : {}),
});

const executeDepositAction = async ({ client, mapping, args }) => {
  const action = String(arg(args, 'p_action', 'action') || '').trim();
  if (!action) return { error: 'missing_required_field', field: 'p_action' };
  if (!SAFE_DEPOSIT_ACTIONS.has(action)) {
    return {
      error: 'rpc_financial_disabled',
      message: `deposit_action '${action}' is not enabled (money movement or provider-sensitive)`,
      action,
    };
  }
  const gated = await requireTenantUser(client, mapping.application_user_id);
  if (gated.error) return gated;
  const actorId = mapping.application_user_id;
  const notes = arg(args, 'p_notes', 'notes');

  if (action === 'prepare_deposit') {
    const checkId = arg(args, 'p_check_id', 'check_id');
    if (!isUuid(checkId)) return { error: 'invalid_uuid', field: 'p_check_id' };
    const check = (await client.query(
      `SELECT id, tenant_id, status, amount, check_number, carrier_name, claim_id
       FROM public.check_intake_items WHERE id = $1::uuid FOR UPDATE`,
      [checkId],
    )).rows[0];
    if (!check) return { error: 'rls_denied', message: 'Check not found' };
    if (!(await canAccessTenant(client, actorId, check.tenant_id))) {
      return { error: 'not_authorized', message: 'Not authorized' };
    }
    const depositsGate = await checkTenantDepositsEnabled(client, check.tenant_id);
    if (!depositsGate.ok) return depositsGateError(depositsGate);
    if (check.status !== 'approved_for_deposit') {
      return { error: 'invalid_status', message: `Check must be approved_for_deposit, got: ${check.status}` };
    }
    const existing = (await client.query(
      'SELECT id FROM public.deposit_items WHERE check_id = $1::uuid',
      [checkId],
    )).rows[0];
    if (existing) {
      return { error: 'invalid_status', message: 'duplicate_submission: Check already in deposit pipeline' };
    }
    const item = (await client.query(
      `INSERT INTO public.deposit_items (check_id, amount, check_number, carrier_name, claim_id)
       VALUES ($1::uuid, $2::numeric, $3::text, $4::text, $5::uuid)
       RETURNING id`,
      [checkId, check.amount ?? 0, check.check_number, check.carrier_name, check.claim_id],
    )).rows[0];
    await client.query(
      `INSERT INTO public.deposit_audit_log (deposit_item_id, action, actor_id, amount, notes)
       VALUES ($1::uuid, 'prepare_deposit', $2::uuid, $3::numeric, $4::text)`,
      [item.id, actorId, check.amount, notes == null ? null : String(notes).slice(0, 2000)],
    );
    return { data: { success: true, deposit_item_id: item.id } };
  }

  if (action === 'mark_manual_deposit') {
    const depositItemId = arg(args, 'p_deposit_item_id', 'deposit_item_id');
    if (!isUuid(depositItemId)) return { error: 'invalid_uuid', field: 'p_deposit_item_id' };
    const item = (await client.query(
      `SELECT di.id, di.status, di.amount, di.check_id, di.batch_id, di.provider,
              di.deposit_slip_number, ci.tenant_id, ci.status AS check_status,
              ci.check_stage::text AS check_stage
       FROM public.deposit_items di
       JOIN public.check_intake_items ci ON ci.id = di.check_id
       WHERE di.id = $1::uuid
       FOR UPDATE OF di, ci`,
      [depositItemId],
    )).rows[0];
    if (!item) return { error: 'rls_denied', message: 'Deposit item not found' };
    const tenantGate = await requireDepositManagerForTenant(client, actorId, item.tenant_id);
    if (tenantGate.error) return tenantGate;
    const depositsGate = await checkTenantDepositsEnabled(client, item.tenant_id);
    if (!depositsGate.ok) return depositsGateError(depositsGate);
    const alreadyClosed = item.status === 'succeeded'
      || item.status === 'reconciled'
      || item.check_status === 'deposited'
      || item.check_stage === 'deposited';
    if (alreadyClosed) {
      return { data: { success: true, idempotent: true, deposit_item_id: item.id } };
    }
    if (item.status !== 'provider_assigned' && item.status !== 'pending_assignment') {
      return { error: 'invalid_status', message: `Invalid transition: ${item.status} -> mark_manual_deposit` };
    }
    const extra = args?.p_extra && typeof args.p_extra === 'object' ? args.p_extra : {};
    const slip = extra.deposit_slip_number == null ? item.deposit_slip_number : extra.deposit_slip_number;
    await client.query(
      `UPDATE public.deposit_items
       SET status = 'succeeded',
           provider = 'manual_branch',
           cleared_at = now(),
           deposit_slip_number = COALESCE($2::text, deposit_slip_number),
           updated_at = now()
       WHERE id = $1::uuid`,
      [depositItemId, slip == null ? null : String(slip).slice(0, 200)],
    );
    if (item.batch_id) {
      await client.query(
        `UPDATE public.deposit_batches
         SET cleared_amount = cleared_amount + $2::numeric, updated_at = now()
         WHERE id = $1::uuid`,
        [item.batch_id, item.amount],
      );
    }
    await client.query(
      `UPDATE public.check_intake_items
       SET status = 'deposited',
           check_stage = 'deposited',
           updated_at = now()
       WHERE id = $1::uuid`,
      [item.check_id],
    );
    // Already paid out of: Funds Released, not Deposited (RELEASE_AFTER_DEPOSIT_SQL).
    const fundsReleased = await releaseIfPaidOut(client, item.check_id);
    await client.query(
      `INSERT INTO public.deposit_audit_log (deposit_item_id, batch_id, action, actor_id, amount, notes)
       VALUES ($1::uuid, $2::uuid, 'mark_manual_deposit', $3::uuid, $4::numeric, $5::text)`,
      [depositItemId, item.batch_id || null, actorId, item.amount, notes == null ? null : String(notes).slice(0, 2000)],
    );
    return {
      data: {
        success: true, deposit_item_id: item.id, provider: 'manual_branch', provider_execution: false,
        funds_released: fundsReleased,
      },
    };
  }

  const depositItemId = arg(args, 'p_deposit_item_id', 'deposit_item_id');
  const provider = arg(args, 'p_provider', 'provider');
  if (!isUuid(depositItemId)) return { error: 'invalid_uuid', field: 'p_deposit_item_id' };
  if (!provider) return { error: 'missing_required_field', field: 'p_provider' };
  const item = (await client.query(
    `SELECT di.id, di.status, di.amount, di.check_id, ci.tenant_id
     FROM public.deposit_items di
     JOIN public.check_intake_items ci ON ci.id = di.check_id
     WHERE di.id = $1::uuid
     FOR UPDATE OF di`,
    [depositItemId],
  )).rows[0];
  if (!item) return { error: 'rls_denied', message: 'Deposit item not found' };
  if (!(await canAccessTenant(client, actorId, item.tenant_id))) {
    return { error: 'not_authorized', message: 'Not authorized' };
  }
  const depositsGate = await checkTenantDepositsEnabled(client, item.tenant_id);
  if (!depositsGate.ok) return depositsGateError(depositsGate);
  if (item.status !== 'pending_assignment') {
    return { error: 'invalid_status', message: `Invalid transition: ${item.status} -> assign_provider` };
  }
  const active = (await client.query(
    `SELECT 1 FROM public.deposit_provider_config
     WHERE provider = $1::text AND is_active = true`,
    [String(provider)],
  )).rows[0];
  if (!active) {
    return { error: 'invalid_field', field: 'p_provider', message: `Provider "${provider}" is not active or not configured` };
  }
  const batchId = arg(args, 'p_batch_id', 'batch_id');
  let resolvedBatchId = isUuid(batchId) ? batchId : null;
  if (!resolvedBatchId) {
    // A new batch has no deposit items yet, so RLS (membership through the
    // batch's items) cannot admit it: SQL 90's DEFINER function checks the
    // caller is a member of the item's tenant and creates it.
    resolvedBatchId = (await client.query(
      CREATE_DEPOSIT_BATCH_FOR_ITEM_SQL,
      [depositItemId, String(provider)],
    )).rows[0]?.id;
    if (!resolvedBatchId) return { error: 'rls_denied', message: 'Deposit batch was not created' };
  } else {
    // A client-named batch must already belong to the item's tenant: it must
    // exist, hold at least one item, and every item it holds must be a check
    // of that tenant. An empty or foreign batch is refused.
    const lockedBatch = (await client.query(DEPOSIT_BATCH_LOCK_SQL, [resolvedBatchId])).rows[0];
    const owner = lockedBatch
      ? (await client.query(DEPOSIT_BATCH_TENANT_SQL, [resolvedBatchId, item.tenant_id])).rows[0]
      : null;
    if (!owner || Number(owner.item_count) < 1 || Number(owner.foreign_count) !== 0) {
      return { error: 'batch_not_in_tenant', message: 'Deposit batch does not belong to this company' };
    }
    await client.query(
      `UPDATE public.deposit_batches
       SET total_items = total_items + 1,
           total_amount = total_amount + $2::numeric,
           updated_at = now()
       WHERE id = $1::uuid`,
      [resolvedBatchId, item.amount],
    );
  }
  await client.query(
    `UPDATE public.deposit_items
     SET provider = $2::public.deposit_provider,
         batch_id = $3::uuid,
         status = 'provider_assigned',
         updated_at = now()
     WHERE id = $1::uuid`,
    [depositItemId, String(provider), resolvedBatchId],
  );
  await client.query(
    `INSERT INTO public.deposit_audit_log (
       deposit_item_id, batch_id, action, actor_id, amount, notes, new_values
     ) VALUES (
       $1::uuid, $2::uuid, 'assign_provider', $3::uuid, $4::numeric, $5::text, $6::jsonb
     )`,
    [
      depositItemId,
      resolvedBatchId,
      actorId,
      item.amount,
      notes == null ? null : String(notes).slice(0, 2000),
      JSON.stringify({ provider: String(provider), batch_id: resolvedBatchId }),
    ],
  );
  return { data: { success: true, batch_id: resolvedBatchId } };
};


export const DEPOSIT_BATCH_LOCK_SQL = 'SELECT id FROM public.deposit_batches WHERE id = $1::uuid FOR UPDATE';
export const DEPOSIT_BATCH_TENANT_SQL = `SELECT count(bi.id)::int AS item_count,
       count(bi.id) FILTER (WHERE bc.tenant_id IS DISTINCT FROM $2::uuid)::int AS foreign_count
  FROM public.deposit_items bi
  LEFT JOIN public.check_intake_items bc ON bc.id = bi.check_id
 WHERE bi.batch_id = $1::uuid`;

export const CLAIM_LEDGER_LINK_OR_CREATE_SQL =
  'SELECT public.claim_ledger_link_or_create($1::uuid, $2::uuid, $3::text, $4::text) AS result';

const executeClaimLedgerLinkOrCreate = async ({ client, mapping, args }) => {
  const checkId = arg(args, 'p_check_id', 'check_id');
  const action = String(arg(args, 'p_action', 'action') || '').trim();
  const claimNumber = arg(args, 'p_claim_number', 'claim_number');
  if (!isUuid(checkId)) return { error: 'invalid_uuid', field: 'p_check_id' };
  if (!['inspect', 'link_existing', 'create_new'].includes(action)) {
    return { error: 'invalid_field', field: 'p_action' };
  }
  const check = (await client.query(
    `SELECT id, tenant_id, claim_id, deposited_at, check_stage::text AS check_stage
     FROM public.check_intake_items
     WHERE id = $1::uuid
     FOR UPDATE`,
    [checkId],
  )).rows[0];
  if (!check) return { error: 'rls_denied', message: 'check not found or not writable' };
  if (!isUuid(check.tenant_id)) {
    return { error: 'not_authorized', message: 'This check has no tenant, so it cannot be linked to a claim.' };
  }
  if (!(await isTenantMember(client, mapping.application_user_id, check.tenant_id))) {
    return { error: 'not_authorized', message: 'Not authorized to link this check' };
  }
  const rpc = await client.query(CLAIM_LEDGER_LINK_OR_CREATE_SQL, [
    checkId,
    check.tenant_id,
    claimNumber == null ? null : String(claimNumber),
    action,
  ]);
  const result = rpc.rows?.[0]?.result || {};
  if (result.ok === false) {
    return {
      error: result.code || 'claim_ledger_failed',
      message: `Claim Ledger ${action} failed (${result.code || 'error'})`,
      result,
    };
  }
  return { data: result };
};

export const CLAIM_LEDGER_RELINK_CHECK_SQL =
  'SELECT public.claim_ledger_relink_check($1::uuid, $2::uuid, $3::text, $4::text, $5::uuid) AS result';

export const CLAIM_LEDGER_RELINK_ACTIONS = Object.freeze(['inspect', 'relink']);

/**
 * SQL 167's refusals ({ok: false, code}) as the API answers them: an HTTP status and a message the
 * Claim Ledger card shows as is. The function's own result rides along as `result`.
 */
export const CLAIM_LEDGER_RELINK_REFUSALS = Object.freeze({
  invalid_args: { statusCode: 400, message: 'Enter a claim number.' },
  invalid_action: { statusCode: 400, message: 'Unknown claim number action.' },
  actor_required: { statusCode: 403, message: 'Sign in again to move this check.' },
  check_not_found: { statusCode: 404, message: 'Check not found.' },
  tenant_mismatch: { statusCode: 403, message: 'This check belongs to another company.' },
  locked: {
    statusCode: 409,
    message: 'This check is deposited (or voided or returned), so its claim can no longer be changed.',
  },
  not_linked: {
    statusCode: 409,
    message: 'This check is not linked to a claim yet. Use Find Existing Claim to link it.',
  },
  ambiguous: {
    statusCode: 409,
    message: 'More than one claim has this number. Ask an administrator to merge them before moving the check.',
  },
  cross_tenant: { statusCode: 409, message: 'This claim number belongs to another company.' },
  no_match: {
    statusCode: 409,
    message: 'No claim has this number. Rename the current claim instead.',
  },
});

/** SQL 167 not applied in this environment yet (undefined function): nothing was changed. */
const CLAIM_LEDGER_RELINK_UNAVAILABLE = {
  error: 'claim_ledger_relink_unavailable',
  statusCode: 503,
  message: 'Moving a check to another claim is not available yet.',
};

/**
 * Correct a linked check's claim number so the check joins the claim that number names (owner
 * 2026-11-14; SQL 167). The same gate as claim_ledger_link_or_create: the check is read FOR UPDATE,
 * must have a tenant, and the verified caller must be a member of that tenant. The tenant passed to
 * the function is the check's own and the actor is the verified caller: a tenant or actor id in the
 * body is ignored. p_action is inspect (writes nothing) or relink (moves this check, its
 * loss_draft_tracking and signature_requests rows, and writes one check_audit_log row). A refusal
 * ({ok: false, code}) is answered with its own status and message; no_match on inspect is ok
 * (the screen renames the current claim as before).
 */
const executeClaimLedgerRelinkCheck = async ({ client, mapping, args }) => {
  const checkId = arg(args, 'p_check_id', 'check_id');
  const action = String(arg(args, 'p_action', 'action') || '').trim().toLowerCase();
  const claimNumber = arg(args, 'p_claim_number', 'claim_number');
  if (!isUuid(checkId)) return { error: 'invalid_uuid', field: 'p_check_id' };
  if (!CLAIM_LEDGER_RELINK_ACTIONS.includes(action)) {
    return { error: 'invalid_field', field: 'p_action', message: 'p_action must be inspect or relink' };
  }
  if (typeof claimNumber !== 'string' || !claimNumber.trim()) {
    return { error: 'missing_required_field', field: 'p_claim_number', message: 'Enter a claim number.' };
  }
  const actorId = mapping.application_user_id;
  if (!isUuid(actorId)) return { error: 'not_authorized', message: 'Sign in again to move this check.' };
  const check = (await client.query(
    `SELECT id, tenant_id, claim_id, deposited_at, check_stage::text AS check_stage
     FROM public.check_intake_items
     WHERE id = $1::uuid
     FOR UPDATE`,
    [checkId],
  )).rows[0];
  if (!check) return { error: 'rls_denied', message: 'check not found or not writable' };
  if (!isUuid(check.tenant_id)) {
    return { error: 'not_authorized', message: 'This check has no tenant, so its claim cannot be changed.' };
  }
  if (!(await isTenantMember(client, actorId, check.tenant_id))) {
    return { error: 'not_authorized', message: 'Not authorized to change this check\'s claim' };
  }
  let result;
  try {
    result = (await client.query(CLAIM_LEDGER_RELINK_CHECK_SQL, [
      checkId,
      check.tenant_id,
      claimNumber.trim(),
      action,
      actorId,
    ])).rows?.[0]?.result;
  } catch (error) {
    if (error?.code === '42883') return CLAIM_LEDGER_RELINK_UNAVAILABLE;
    if (/claim_ledger_relink_failed/.test(String(error?.message || ''))) {
      // The guarded UPDATE matched no row: the check changed under us. The transaction rolls back.
      return {
        error: 'claim_ledger_relink_failed',
        statusCode: 409,
        message: 'The check changed while it was being moved. Nothing was moved; refresh and try again.',
      };
    }
    throw error;
  }
  if (!result || typeof result !== 'object') return { error: 'claim_ledger_relink_failed' };
  if (result.ok === false) {
    const code = String(result.code || 'claim_ledger_relink_failed');
    const refusal = CLAIM_LEDGER_RELINK_REFUSALS[code] || { statusCode: 409, message: `Claim number change failed (${code})` };
    return { error: code, statusCode: refusal.statusCode, message: refusal.message, result };
  }
  return { data: result };
};

export const APPLY_REFERRAL_CODE_SQL ='SELECT public.aws_apply_referral_code($1::uuid, $2::text) AS result';

/**
 * Refer & Earn redeem (owner decisions 2026-10-22, SQL 111). The function checks that the
 * caller (auth.uid()) is a member of the redeeming tenant, validates the code, refuses
 * already_redeemed / invalid_code / own_code / mutual_referral and records one referral
 * event; the referrer's $5.00 monthly credit (at most $25.00) is computed from those events
 * by the billing engine. Its {success, error?, message, referrer_name} answer is returned
 * as data, so the screen shows the function's own message.
 */
const executeApplyReferralCode = async ({ client, args }) => {
  const tenantId = arg(args, 'p_new_tenant_id', 'p_tenant_id', 'tenant_id');
  const code = arg(args, 'p_referring_code', 'p_code', 'code');
  if (!isUuid(tenantId)) return { error: 'invalid_uuid', field: 'p_new_tenant_id' };
  if (typeof code !== 'string' || !code.trim()) return { error: 'missing_required_field', field: 'p_referring_code' };
  const result = (await client.query(APPLY_REFERRAL_CODE_SQL, [tenantId, code.trim()])).rows?.[0]?.result;
  if (!result || typeof result !== 'object') return { error: 'referral_apply_failed' };
  return { data: result };
};

export const LINK_SECOND_MORTGAGEE_SQL = 'SELECT public.aws_link_second_mortgagee($1::uuid, $2::uuid) AS result';

/** SQL 148's refusals, by message prefix; anything else is rethrown (withIdentity answers it). */
export const mapLinkSecondMortgageeError = (error) => {
  const message = String(error?.message || '');
  if (/^mortgagee_link_forbidden/.test(message)) {
    return { error: 'mortgagee_link_forbidden', message: 'Sign in again to link the mortgage requests.' };
  }
  if (/^mortgagee_link_request_not_found/.test(message)) {
    return { error: 'rls_denied', message: 'mortgage request not found or not writable' };
  }
  const invalid = message.match(/^mortgagee_link_invalid: (.*)$/);
  if (invalid) return { error: 'invalid_field', field: 'mortgage_request', message: `Cannot link these requests: ${invalid[1]}` };
  if (/^mortgagee_link_conflict/.test(message)) {
    return { error: 'mortgagee_link_conflict', statusCode: 409, message: 'This check already has a 2nd mortgagee request.' };
  }
  if (error?.code === '42883') {
    // SQL 148 is not applied in this environment yet: nothing was changed.
    return { error: 'mortgagee_link_unavailable', statusCode: 503, message: 'Linking a 2nd mortgagee is not available yet.' };
  }
  throw error;
};

/**
 * Send to Mortgage Desk, 2nd mortgagee (owner 2026-11-10, SQL 148). After the 2nd request is
 * inserted, the screen links it to the 1st: the 1st becomes endorsement_order 1 of 2, the 2nd 2 of 2
 * with the 1st as predecessor. aws_link_second_mortgagee checks, as the verified sign-in, that the
 * caller is a member of the requests' tenant and that both belong to the same check; tenants hold
 * no UPDATE grant or policy on these columns (SQL 100), so the DEFINER is the only writer.
 */
const executeLinkSecondMortgagee = async ({ client, args }) => {
  const first = arg(args, 'p_first_request_id', '_first_request_id', 'first_request_id');
  const second = arg(args, 'p_second_request_id', '_second_request_id', 'second_request_id');
  if (!isUuid(first)) return { error: 'invalid_uuid', field: 'p_first_request_id' };
  if (!isUuid(second)) return { error: 'invalid_uuid', field: 'p_second_request_id' };
  if (String(first).toLowerCase() === String(second).toLowerCase()) {
    return { error: 'invalid_field', field: 'p_second_request_id', message: 'Cannot link a request to itself' };
  }
  let result;
  try {
    result = (await client.query(LINK_SECOND_MORTGAGEE_SQL, [String(first), String(second)])).rows?.[0]?.result;
  } catch (error) {
    return mapLinkSecondMortgageeError(error);
  }
  if (!result || typeof result !== 'object') return { error: 'mortgagee_link_failed' };
  return { data: result };
};

export const LOSS_DRAFT_RETURN_TO_AGENT_SQL = 'SELECT public.aws_loss_draft_return_to_mortgage_agent($1::uuid, $2::text) AS result';

/** SQL 185's refusals, by token; anything else is rethrown (withIdentity answers it). */
export const LOSS_DRAFT_RETURN_TO_AGENT_REFUSALS = Object.freeze({
  not_authorized: { error: 'not_authorized', statusCode: 403, message: 'Only a member of this loss draft\'s company can send it back to the agent.' },
  invalid_note: { error: 'invalid_field', field: 'p_note', statusCode: 400, message: 'The note can be at most 2000 characters.' },
  loss_draft_has_no_check: { error: 'loss_draft_has_no_check', statusCode: 409, message: 'This loss draft has no linked check, so there is no Mortgage Desk request to return.' },
  loss_draft_closed: { error: 'loss_draft_closed', statusCode: 409, message: 'The loss draft is closed (endorsing or final release complete).' },
  request_already_open: { error: 'request_already_open', statusCode: 409, message: 'A Mortgage Desk request for this check is already open.' },
  no_completed_request: { error: 'no_completed_request', statusCode: 409, message: 'There is no completed Mortgage Desk request to send back.' },
  agent_not_active: { error: 'agent_not_active', statusCode: 409, message: 'The agent who completed this request is no longer active. Send it to the Mortgage Desk instead.' },
});

export const mapLossDraftReturnToAgentError = (error) => {
  const message = String(error?.message || '');
  for (const [token, refusal] of Object.entries(LOSS_DRAFT_RETURN_TO_AGENT_REFUSALS)) {
    if (new RegExp(`^${token}\\b`).test(message)) return { ...refusal };
  }
  if (error?.code === '42883') {
    // SQL 185 is not applied in this environment yet: nothing was changed.
    return { error: 'return_to_agent_unavailable', statusCode: 503, message: 'Sending back to the agent is not available yet.' };
  }
  throw error;
};

/**
 * Monitored Claims (owner 2026-12-05, SQL 185): the tenant sends the loss draft's completed Mortgage Desk
 * request back to the agent who completed it. The function checks, as the verified sign-in, that the caller is
 * a member of the loss draft's tenant, reopens the request with the same agent and audits it; tenants hold no
 * UPDATE on mortgage_handling_requests, so the DEFINER is the only writer. A refusal aborts the transaction and
 * the write wrapper rolls back every non-2xx result.
 */
const executeLossDraftReturnToAgent = async ({ client, args }) => {
  const lossDraftId = arg(args, 'p_loss_draft_id', '_loss_draft_id', 'loss_draft_id');
  if (!isUuid(lossDraftId)) return { error: 'invalid_uuid', field: 'p_loss_draft_id' };
  const rawNote = arg(args, 'p_note', '_note', 'note');
  if (rawNote != null && typeof rawNote !== 'string') return { error: 'invalid_field', field: 'p_note' };
  const note = String(rawNote ?? '').trim();
  if (note.length > 2000) return { ...LOSS_DRAFT_RETURN_TO_AGENT_REFUSALS.invalid_note };
  let result;
  try {
    result = (await client.query(LOSS_DRAFT_RETURN_TO_AGENT_SQL, [String(lossDraftId), note])).rows?.[0]?.result;
  } catch (error) {
    return mapLossDraftReturnToAgentError(error);
  }
  if (!result || typeof result !== 'object') return { error: 'return_to_agent_failed' };
  return { data: result };
};

export const LOSS_DRAFT_ADD_SECOND_SQL = 'SELECT public.aws_add_second_loss_draft($1::uuid, $2::text, $3::text) AS result';
export const LOSS_DRAFT_ADD_SECOND_SERVICER_MAX = 200;
export const LOSS_DRAFT_ADD_SECOND_LOAN_MAX = 80;

/** SQL 186's refusals, by token; anything else is rethrown (withIdentity answers it). */
export const LOSS_DRAFT_ADD_SECOND_REFUSALS = Object.freeze({
  not_authorized: { error: 'not_authorized', statusCode: 403, message: 'Sign in again to add a 2nd mortgage company.' },
  loss_draft_not_found: { error: 'loss_draft_not_found', statusCode: 404, message: 'The loss draft was not found.' },
  invalid_mortgage_servicer: { error: 'invalid_field', field: 'p_mortgage_servicer', statusCode: 400, message: 'Enter the 2nd mortgage company\'s name (at most 200 characters).' },
  invalid_loan_number: { error: 'invalid_field', field: 'p_loan_number', statusCode: 400, message: 'The loan number can be at most 80 characters.' },
  second_loss_draft_invalid: { error: 'second_loss_draft_invalid', statusCode: 409, message: 'This loss draft is already the 2nd mortgage company. Add the 2nd mortgage company from the 1st loss draft.' },
  second_loss_draft_exists: { error: 'second_loss_draft_exists', statusCode: 409, message: 'This check already has a 2nd mortgage company.' },
});

export const mapLossDraftAddSecondError = (error) => {
  const message = String(error?.message || '');
  for (const [token, refusal] of Object.entries(LOSS_DRAFT_ADD_SECOND_REFUSALS)) {
    if (new RegExp(`^${token}\\b`).test(message)) return { ...refusal };
  }
  if (error?.code === '23505' && error?.constraint === 'idx_loss_draft_check_id') {
    // Two calls for the same check raced: the index refused the later insert, so nothing was added by it.
    return { ...LOSS_DRAFT_ADD_SECOND_REFUSALS.second_loss_draft_exists };
  }
  if (error?.code === '42883') {
    // SQL 186 is not applied in this environment yet: nothing was changed.
    return { error: 'add_second_loss_draft_unavailable', statusCode: 503, message: 'Adding a 2nd mortgage company is not available yet.' };
  }
  throw error;
};

/**
 * A check made out to two mortgage companies (owner 2026-12-07, SQL 186): the tenant adds the 2nd mortgage
 * company's loss draft to the check's 1st. The function checks, as the verified sign-in, that the caller is a
 * member of the tenant that owns the 1st loss draft's check, marks the 1st endorsement order 1, inserts the 2nd
 * (pending_send, monitored, endorsement order 2) and audits both. The tenant then picks Monitored / Not Monitored
 * and the lender details of the 2nd through the paths every loss draft uses. A refusal aborts the transaction
 * and the write wrapper rolls back every non-2xx result.
 */
const executeLossDraftAddSecond = async ({ client, args }) => {
  const firstLossDraftId = arg(args, 'p_first_loss_draft_id', '_first_loss_draft_id', 'first_loss_draft_id', 'p_loss_draft_id');
  if (!isUuid(firstLossDraftId)) return { error: 'invalid_uuid', field: 'p_first_loss_draft_id' };
  const rawServicer = arg(args, 'p_mortgage_servicer', '_mortgage_servicer', 'mortgage_servicer');
  if (typeof rawServicer !== 'string') return { ...LOSS_DRAFT_ADD_SECOND_REFUSALS.invalid_mortgage_servicer };
  const servicer = rawServicer.trim();
  if (!servicer || servicer.length > LOSS_DRAFT_ADD_SECOND_SERVICER_MAX) return { ...LOSS_DRAFT_ADD_SECOND_REFUSALS.invalid_mortgage_servicer };
  const rawLoan = arg(args, 'p_loan_number', '_loan_number', 'loan_number');
  if (rawLoan != null && typeof rawLoan !== 'string') return { ...LOSS_DRAFT_ADD_SECOND_REFUSALS.invalid_loan_number };
  const loan = String(rawLoan ?? '').trim();
  if (loan.length > LOSS_DRAFT_ADD_SECOND_LOAN_MAX) return { ...LOSS_DRAFT_ADD_SECOND_REFUSALS.invalid_loan_number };
  let result;
  try {
    result = (await client.query(LOSS_DRAFT_ADD_SECOND_SQL, [String(firstLossDraftId), servicer, loan || null])).rows?.[0]?.result;
  } catch (error) {
    return mapLossDraftAddSecondError(error);
  }
  if (!result || typeof result !== 'object') return { error: 'add_second_loss_draft_failed' };
  return { data: result };
};

export const LOSS_DRAFT_ADD_DOCUMENT_SQL = 'SELECT public.aws_add_loss_draft_document($1::uuid, $2::text, $3::text) AS result';
export const LOSS_DRAFT_ADD_DOCUMENT_TYPE_MAX = 100;
export const LOSS_DRAFT_ADD_DOCUMENT_LABEL_MAX = 200;

/** SQL 188's refusals, by token; anything else is rethrown (withIdentity answers it). */
export const LOSS_DRAFT_ADD_DOCUMENT_REFUSALS = Object.freeze({
  not_authorized: { error: 'not_authorized', statusCode: 403, message: 'Sign in again to add a document.' },
  loss_draft_not_found: { error: 'loss_draft_not_found', statusCode: 404, message: 'The loss draft was not found.' },
  invalid_document_type: { error: 'invalid_field', field: 'p_document_type', statusCode: 400, message: 'The document type must be 1 to 100 characters.' },
  invalid_document_label: { error: 'invalid_field', field: 'p_document_label', statusCode: 400, message: 'Enter the document name (at most 200 characters).' },
});

export const mapLossDraftAddDocumentError = (error) => {
  const message = String(error?.message || '');
  for (const [token, refusal] of Object.entries(LOSS_DRAFT_ADD_DOCUMENT_REFUSALS)) {
    if (new RegExp(`^${token}\\b`).test(message)) return { ...refusal };
  }
  if (error?.code === '42883') {
    // SQL 188 is not applied in this environment yet: nothing was changed.
    return { error: 'add_loss_draft_document_unavailable', statusCode: 503, message: 'Adding a document is not available yet.' };
  }
  throw error;
};

/**
 * The loss draft Docs tab's Add document (owner 2026-12-08, SQL 188). The function checks, as the verified sign-in,
 * that the caller is a member of the tenant that owns the loss draft's check, or a mortgage agent on an open or
 * assigned request for the check, inserts one not-required, not-submitted document with the type and label, and
 * audits it. It answers a draft the caller may not reach as loss_draft_not_found. File, notes and submission are
 * set afterwards through the loss_draft_documents update path. A refusal aborts the transaction and the write
 * wrapper rolls back every non-2xx result.
 */
const executeLossDraftAddDocument = async ({ client, args }) => {
  const lossDraftId = arg(args, 'p_loss_draft_id', '_loss_draft_id', 'loss_draft_id');
  if (!isUuid(lossDraftId)) return { error: 'invalid_uuid', field: 'p_loss_draft_id' };
  const rawType = arg(args, 'p_document_type', '_document_type', 'document_type');
  if (typeof rawType !== 'string') return { ...LOSS_DRAFT_ADD_DOCUMENT_REFUSALS.invalid_document_type };
  const documentType = rawType.trim();
  if (!documentType || documentType.length > LOSS_DRAFT_ADD_DOCUMENT_TYPE_MAX) return { ...LOSS_DRAFT_ADD_DOCUMENT_REFUSALS.invalid_document_type };
  const rawLabel = arg(args, 'p_document_label', '_document_label', 'document_label');
  if (typeof rawLabel !== 'string') return { ...LOSS_DRAFT_ADD_DOCUMENT_REFUSALS.invalid_document_label };
  const documentLabel = rawLabel.trim();
  if (!documentLabel || documentLabel.length > LOSS_DRAFT_ADD_DOCUMENT_LABEL_MAX) return { ...LOSS_DRAFT_ADD_DOCUMENT_REFUSALS.invalid_document_label };
  let result;
  try {
    result = (await client.query(LOSS_DRAFT_ADD_DOCUMENT_SQL, [String(lossDraftId), documentType, documentLabel])).rows?.[0]?.result;
  } catch (error) {
    return mapLossDraftAddDocumentError(error);
  }
  if (!result || typeof result !== 'object') return { error: 'add_loss_draft_document_failed' };
  return { data: result };
};

export const VENDOR_PAYEE_ADD_SQL = 'SELECT public.aws_vendor_payee_add($1::uuid, $2::text) AS result';
export const VENDOR_PAYEE_REMOVE_SQL = 'SELECT public.aws_vendor_payee_remove($1::uuid, $2::uuid) AS result';
export const VENDOR_PAYEES_LIST_SQL = 'SELECT public.aws_vendor_payees_for_tenant($1::uuid) AS result';

/**
 * Vendor payees (owner 2026-11-13; SQL 141, SQL 165). Each function checks, as the verified sign-in
 * (auth.uid()), that the caller is a member of the tenant, and answers a refusal as
 * {ok: false, error} without raising; that answer is returned as data, as apply_referral_code's is,
 * so the screen shows its own message for the code. Arguments: tenant_id (or p_tenant_id /
 * _tenant_id), partner_code (or p_partner_code / _partner_code / code), vendor_tenant_id (or
 * p_vendor_tenant_id / _vendor_tenant_id).
 */
const executeVendorPayeeAdd = async ({ client, args }) => {
  const tenantId = arg(args, 'tenant_id', 'p_tenant_id', '_tenant_id');
  const code = arg(args, 'partner_code', 'p_partner_code', '_partner_code', 'code');
  if (!isUuid(tenantId)) return { error: 'invalid_uuid', field: 'tenant_id' };
  if (typeof code !== 'string' || !code.trim()) return { error: 'missing_required_field', field: 'partner_code' };
  const result = (await client.query(VENDOR_PAYEE_ADD_SQL, [String(tenantId), code])).rows?.[0]?.result;
  if (!result || typeof result !== 'object') return { error: 'vendor_payee_add_failed' };
  return { data: result };
};

const executeVendorPayeeRemove = async ({ client, args }) => {
  const tenantId = arg(args, 'tenant_id', 'p_tenant_id', '_tenant_id');
  const vendorTenantId = arg(args, 'vendor_tenant_id', 'p_vendor_tenant_id', '_vendor_tenant_id');
  if (!isUuid(tenantId)) return { error: 'invalid_uuid', field: 'tenant_id' };
  if (!isUuid(vendorTenantId)) return { error: 'invalid_uuid', field: 'vendor_tenant_id' };
  const result = (await client.query(VENDOR_PAYEE_REMOVE_SQL, [String(tenantId), String(vendorTenantId)])).rows?.[0]?.result;
  if (!result || typeof result !== 'object') return { error: 'vendor_payee_remove_failed' };
  return { data: result };
};

/**
 * The tenant's live vendor payees, by vendor name. Each row is SQL 165's (link_id, vendor_tenant_id,
 * vendor_name, partner_code_used, added_at, is_vendor, subscription_status, payable) plus the names the
 * screens read: created_at (= added_at) and vendor_active (= payable: still a vendor and active).
 */
export const vendorPayeeListRow = (row = {}) => ({
  ...row,
  created_at: row.added_at ?? null,
  vendor_active: row.payable === true,
});

const executeVendorPayeesList = async ({ client, args }) => {
  const tenantId = arg(args, 'tenant_id', 'p_tenant_id', '_tenant_id');
  if (!isUuid(tenantId)) return { error: 'invalid_uuid', field: 'tenant_id' };
  const result = (await client.query(VENDOR_PAYEES_LIST_SQL, [String(tenantId)])).rows?.[0]?.result;
  if (!result || typeof result !== 'object') return { error: 'vendor_payees_list_failed' };
  if (result.ok !== true) return { data: result };
  return { data: { ...result, payees: (Array.isArray(result.payees) ? result.payees : []).map(vendorPayeeListRow) } };
};

export const executeSafeWriteRpc = async ({ client, mapping, name, args }) => {
  switch (name) {
    case 'log_audit':
      return executeLogAudit({ client, mapping, args });
    case 'register_session':
      return executeRegisterSession({ client, mapping, args });
    case 'validate_session':
      return executeValidateSession({ client, mapping, args });
    case 'invalidate_session':
      return executeInvalidateSession({ client, mapping, args });
    case 'accept_mortgage_handling_request':
      return executeAcceptMortgage({ client, mapping, args });
    case 'update_mortgage_handling_request_status':
      return executeUpdateMortgageStatus({ client, mapping, args });
    case 'mortgage_desk_post_message':
    case 'mortgage_desk_attach_file':
    case 'mortgage_desk_update_shipping':
    case 'mortgage_desk_set_monitoring':
      return executeMortgageDeskRpc({ client, mapping, name, args });
    case 'init_loss_draft_documents':
      return executeInitLossDraftDocuments();
    case 'loss_draft_set_lender':
      return executeLossDraftSetLender({ client, mapping, args });
    case 'loss_draft_action':
      return executeLossDraftAction({ client, mapping, args });
    case 'submit_homeowner_intro_request':
      return executeHomeownerIntro({ client, args });
    case 'resolve_check_case':
      return executeResolveCheckCase({ client, mapping, args });
    case 'admin_set_contractor_pro':
      return executeAdminSetContractorPro({ client, mapping, args });
    case 'admin_set_check_claim':
      return executeAdminSetCheckClaim({ client, mapping, args });
    case 'record_check_return':
      return executeRecordCheckReturn({ client, mapping, args });
    case 'resolve_check_return':
      return executeResolveCheckReturn({ client, mapping, args });
    case 'save_checkalt_settings':
      return executeSaveCheckaltSettings({ client, mapping, args });
    case 'save_checkalt_tenant_auto_deposit':
      return executeSaveCheckaltTenantAutoDeposit({ client, mapping, args });
    case 'deposit_action':
      return executeDepositAction({ client, mapping, args });
    case 'claim_ledger_link_or_create':
      return executeClaimLedgerLinkOrCreate({ client, mapping, args });
    case 'claim_ledger_relink_check':
      return executeClaimLedgerRelinkCheck({ client, mapping, args });
    case SAVE_CLAIM_SETTLEMENT_BREAKDOWN:
    case 'save_claim_settlement_breakdown':
      return executeClaimSettlementBreakdownWrite({ client, mapping, args });
    case 'admin_override_check_status':
      return executeAdminOverrideCheckStatus({ client, mapping, args });
    case 'apply_referral_code':
      return executeApplyReferralCode({ client, args });
    case 'link_second_mortgagee':
      return executeLinkSecondMortgagee({ client, args });
    case 'loss_draft_return_to_mortgage_agent':
      return executeLossDraftReturnToAgent({ client, args });
    case 'loss_draft_add_second':
      return executeLossDraftAddSecond({ client, args });
    case 'loss_draft_add_document':
      return executeLossDraftAddDocument({ client, args });
    case 'vendor_payee_add':
      return executeVendorPayeeAdd({ client, args });
    case 'vendor_payee_remove':
      return executeVendorPayeeRemove({ client, args });
    case 'vendor_payees_list':
      return executeVendorPayeesList({ client, args });
    default:
      return { error: 'rpc_disabled', name };
  }
};

export const handleSafeWriteRpc = async (event, deps = {}) => {
  const body = parseBody(event);
  const spoof = ignoredSpoof(event, body);
  let name;
  try {
    name = String(body.name || body.rpc || '').replace(/^public\./, '');
  } catch {
    return denied(spoof, { statusCode: 400, error: 'invalid_rpc' });
  }
  if (!SAFE_WRITE_RPCS.has(name)) {
    return denied(spoof, { error: 'rpc_disabled', name });
  }

  const sessionLike = SESSION_RPCS.has(name);
  const enabled = deps.forceEnabled === true
    || (sessionLike ? writesEnabled() : applicationWorkflowWritesEnabled());
  if (!enabled) {
    return withIdentity(event, async () => denied(spoof, {
      error: sessionLike ? 'writes_disabled' : 'application_workflow_writes_disabled',
      message: sessionLike
        ? 'AWS writes are disabled by AWS_WRITES_ENABLED'
        : 'Application-workflow writes are disabled by AWS_APPLICATION_WORKFLOW_WRITES_ENABLED',
      name,
    }), deps);
  }

  const result = await withIdentityWrite(event, async ({ client, mapping, claims, body, spoof }) => {
    if (body.sql || body.query || body.rawSql) {
      return denied(spoof, { error: 'generic_sql_denied' });
    }
    const args = body.args && typeof body.args === 'object' ? body.args : {};
    const executed = await executeSafeWriteRpc({ client, mapping, name, args });
    if (executed.error) {
      const status = executed.error === 'invalid_uuid'
        || executed.error === 'invalid_field'
        || executed.error === 'missing_required_field'
        || executed.error === 'invalid_status'
        || executed.error === 'unknown_column'
        || executed.error === 'column_not_allowlisted'
        ? 400
        : 403;
      return denied(spoof, { statusCode: status, name, ...executed });
    }
    return ok({ mapping, claims, spoof, data: executed.data });
  }, deps);
  const emailed = await maybeEmailMortgageDeskReturn(event, { name, body, result, deps });
  return maybeEmailFirstEndorsementRequests(event, { name, body, result: emailed, deps });
};

/**
 * After the loss draft's "Send for Endorsements" has committed and moved its check into Endorsing, send the
 * first signing-request email to each payee that never got one (first-endorsement-emails.mjs
 * sendFirstEndorsementEmailsAfterCommit: each email in its own transaction, so a failed email never undoes
 * the move; a check that did not move, e.g. already deposited, is not in Endorsing and gets none). The
 * counts are reported on the response as data.first_endorsement_emails.
 */
const maybeEmailFirstEndorsementRequests = async (event, { name, body, result, deps }) => {
  if (name !== 'loss_draft_action' || !result?.ok) return result;
  const args = body?.args && typeof body.args === 'object' ? body.args : {};
  if (String(arg(args, 'p_action') || '').trim() !== 'send_for_endorsements') return result;
  const lossDraftId = arg(args, 'p_loss_draft_id');
  if (!isUuid(lossDraftId)) return result;
  const firstEmails = await sendFirstEndorsementEmailsAfterCommit(event, { lossDraftId }, deps);
  const data = result.data && typeof result.data === 'object' ? result.data : {};
  return { ...result, data: { ...data, first_endorsement_emails: firstEmails } };
};

/**
 * After a Mortgage Desk completion has committed, email the tenant once (SQL
 * 122) in its own transaction, so a rolled-back completion never sends and a
 * failed email never undoes the completion. The outcome is reported on the
 * response as data.return_email.
 */
const maybeEmailMortgageDeskReturn = async (event, { name, body, result, deps }) => {
  if (name !== 'update_mortgage_handling_request_status' || !result?.ok) return result;
  const args = body?.args && typeof body.args === 'object' ? body.args : {};
  const status = String(args._status ?? args.status ?? '').trim();
  const requestId = result.data?.id;
  if (status !== 'completed' || !isUuid(requestId)) return result;
  let returnEmail;
  try {
    const emailed = await withIdentityWrite(event, ({ client, mapping }) => runMortgageDeskReturnEmail({
      client,
      mapping,
      requestId,
      ...(deps.sendViaSesOrSink ? { send: deps.sendViaSesOrSink } : {}),
    }), deps);
    returnEmail = {
      status: emailed?.status || emailed?.error || 'failed',
      emailed: emailed?.emailed === true,
    };
  } catch (error) {
    returnEmail = { status: 'failed', emailed: false, error: String(error?.message || error).slice(0, 200) };
  }
  return { ...result, data: { ...result.data, return_email: returnEmail } };
};
