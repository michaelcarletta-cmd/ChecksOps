#!/usr/bin/env node
/**
 * Create or update ONLY checksops-staging-guarded-sql-executor.
 * Cannot be retargeted at shared APIs or checksops-staging-sql44-2d41.
 * Does not apply SQL. Does not modify checksops-staging-api.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs, printResult } from './lib/cli.mjs';
import { CODES, GuardError, fail, ok } from './lib/errors.mjs';
import { enforceSharedLambdaTarget } from './require-guard.mjs';
import { SQL_EXECUTOR_FUNCTION } from './lib/sql-executor-auth.mjs';
import { repoRootFrom } from './lib/paths.mjs';

const AWS = process.env.AWS_CLI || process.env.AWS || 'aws';
const REGION = process.env.AWS_REGION || 'us-east-1';
const ACCOUNT = '806168576068';
// Lambda runtime for the executor. nodejs20.x was deprecated on 2026-04-30
// (ops/security/NODE_RUNTIME_PLAN_2026_11.md); CI already packs and tests on Node 22.
export const EXECUTOR_RUNTIME = 'nodejs22.x';
const FORBIDDEN = new Set([
  'checksops-staging-api',
  'checksops-staging-sql44-2d41',
  'checksops-production-prep-api',
  'checksops-production-origin-verify',
]);

function awsJson(args, env = process.env) {
  const out = execFileSync(AWS, ['--region', REGION, '--output', 'json', ...args], {
    encoding: 'utf8',
    env,
  });
  return out.trim() ? JSON.parse(out) : {};
}

// [source path in the repo, member path in the executor zip]
export const EXECUTOR_PACK_MEMBERS = Object.freeze([
  ['aws/write-path/guarded-sql-executor/index.mjs', 'index.mjs'],
  ['aws/write-path/guarded-sql-executor/package.json', 'package.json'],
  ['aws/write-path/sql/44_claim_ledger_link_or_create.sql', 'sql/44_claim_ledger_link_or_create.sql'],
  ['aws/workflows/sql/53_claim_settlement_breakdown.sql', 'sql/53_claim_settlement_breakdown.sql'],
  ['aws/write-path/guarded-sql-executor/sql/39_tmp_write_policy_reconcile.sql', 'sql/39_tmp_write_policy_reconcile.sql'],
  ['aws/write-path/guarded-sql-executor/sql/40_collection_v2_synthetic_uat_cleanup.sql', 'sql/40_collection_v2_synthetic_uat_cleanup.sql'],
  ['supabase/migrations/20261001231500_tenant_users_same_check_permissions.sql', 'sql/20261001231500_tenant_users_same_check_permissions.sql'],
  ['supabase/migrations/20261001193100_tenant_users_can_override_check_status.sql', 'sql/20261001193100_tenant_users_can_override_check_status.sql'],
  ['supabase/migrations/20261007193200_skip_claim_ledger_event_for_endorsement_stage.sql', 'sql/20261007193200_skip_claim_ledger_event_for_endorsement_stage.sql'],
  ['aws/workflows/sql/71_review_amount_column_grant.sql', 'sql/71_review_amount_column_grant.sql'],
  ['aws/workflows/sql/72_member_payment_writes.sql', 'sql/72_member_payment_writes.sql'],
  ['aws/workflows/sql/76_tenant_partnership_invitee_consent.sql', 'sql/76_tenant_partnership_invitee_consent.sql'],
  ['aws/workflows/sql/77_check_stakeholders_write_grant.sql', 'sql/77_check_stakeholders_write_grant.sql'],
  ['aws/workflows/sql/78_check_partner_stakeholder_removals.sql', 'sql/78_check_partner_stakeholder_removals.sql'],
  ['aws/workflows/sql/79_member_stakeholder_writes.sql', 'sql/79_member_stakeholder_writes.sql'],
  ['aws/workflows/sql/80_checkalt_member_auto_deposit.sql', 'sql/80_checkalt_member_auto_deposit.sql'],
  ['aws/workflows/sql/81_checkalt_production_register.sql', 'sql/81_checkalt_production_register.sql'],
  ['aws/workflows/sql/82_homeowner_ledger_view.sql', 'sql/82_homeowner_ledger_view.sql'],
  ['aws/workflows/sql/83_homeowner_signing_capabilities.sql', 'sql/83_homeowner_signing_capabilities.sql'],
  ['aws/workflows/sql/84_mortgage_return_to_queue.sql', 'sql/84_mortgage_return_to_queue.sql'],
  ['aws/workflows/sql/85_mortgage_compensation_adjust.sql', 'sql/85_mortgage_compensation_adjust.sql'],
  ['aws/workflows/sql/86_mortgage_compensation_owner_only.sql', 'sql/86_mortgage_compensation_owner_only.sql'],
  ['aws/workflows/sql/87_resolve_check_case_tenant_scope.sql', 'sql/87_resolve_check_case_tenant_scope.sql'],
  ['aws/workflows/sql/88_claim_id_assign_case_tenant_scope.sql', 'sql/88_claim_id_assign_case_tenant_scope.sql'],
  ['aws/workflows/sql/89_check_intake_items_column_update.sql', 'sql/89_check_intake_items_column_update.sql'],
  ['aws/rls/sql/29_mortgage_ops_library_parity.sql', 'sql/29_mortgage_ops_library_parity.sql'],
  ['aws/rls/sql/30_tenant_documents_mortgage_doc_type.sql', 'sql/30_tenant_documents_mortgage_doc_type.sql'],
  ['aws/workflows/sql/90_users_only_tenant_roles.sql', 'sql/90_users_only_tenant_roles.sql'],
  ['aws/workflows/sql/91_moov_onboarding.sql', 'sql/91_moov_onboarding.sql'],
  ['aws/workflows/sql/92_signature_request_check_files_link_grant.sql', 'sql/92_signature_request_check_files_link_grant.sql'],
  ['aws/workflows/sql/93_tenant_company_info.sql', 'sql/93_tenant_company_info.sql'],
  ['aws/workflows/sql/94_document_library_restore.sql', 'sql/94_document_library_restore.sql'],
  ['aws/workflows/sql/95_remove_freedom_claims_bridge.sql', 'sql/95_remove_freedom_claims_bridge.sql'],
  ['aws/workflows/sql/96_platform_owner_tenant_pricing.sql', 'sql/96_platform_owner_tenant_pricing.sql'],
  ['aws/workflows/sql/97_financial_stepup_log_server_writer.sql', 'sql/97_financial_stepup_log_server_writer.sql'],
  ['aws/workflows/sql/98_tenant_fee_collection.sql', 'sql/98_tenant_fee_collection.sql'],
  ['aws/workflows/sql/99_mortgage_desk_completion_messages.sql', 'sql/99_mortgage_desk_completion_messages.sql'],
  ['aws/workflows/sql/100_mortgage_desk_live_access.sql', 'sql/100_mortgage_desk_live_access.sql'],
  ['aws/workflows/sql/101_invite_identity_insert_order.sql', 'sql/101_invite_identity_insert_order.sql'],
  ['aws/workflows/sql/102_platform_owner_tenant_profile.sql', 'sql/102_platform_owner_tenant_profile.sql'],
  ['aws/workflows/sql/103_share_library_trigger_acl.sql', 'sql/103_share_library_trigger_acl.sql'],
  ['aws/workflows/sql/104_payment_idempotency_keys_grant.sql', 'sql/104_payment_idempotency_keys_grant.sql'],
  ['aws/workflows/sql/105_onboarding_payment_table_grants.sql', 'sql/105_onboarding_payment_table_grants.sql'],
  ['aws/workflows/sql/106_financial_stepup_log_append_only.sql', 'sql/106_financial_stepup_log_append_only.sql'],
  ['aws/workflows/sql/108_check_intake_items_funds_type_values.sql', 'sql/108_check_intake_items_funds_type_values.sql'],
  ['aws/workflows/sql/109_moov_transfer_webhook_status.sql', 'sql/109_moov_transfer_webhook_status.sql'],
  ['aws/workflows/sql/110_homeowner_preclaim_links.sql', 'sql/110_homeowner_preclaim_links.sql'],
  ['aws/workflows/sql/111_tenant_referral_codes.sql', 'sql/111_tenant_referral_codes.sql'],
  ['aws/workflows/sql/112_moov_invoice_table_grants.sql', 'sql/112_moov_invoice_table_grants.sql'],
  ['aws/workflows/sql/113_payee_setup.sql', 'sql/113_payee_setup.sql'],
  ['aws/workflows/sql/114_stakeholder_accounts_settings_update_grant.sql', 'sql/114_stakeholder_accounts_settings_update_grant.sql'],
  ['aws/workflows/sql/115_provider_stakeholder_one_partner_payout.sql', 'sql/115_provider_stakeholder_one_partner_payout.sql'],
  ['aws/workflows/sql/116_moov_onboarding_profile_industry.sql', 'sql/116_moov_onboarding_profile_industry.sql'],
  ['aws/workflows/sql/117_platform_owner_tenant_lifecycle.sql', 'sql/117_platform_owner_tenant_lifecycle.sql'],
  ['aws/workflows/sql/118_platform_owner_tenant_lifecycle.sql', 'sql/118_platform_owner_tenant_lifecycle.sql'],
  ['aws/workflows/sql/119_provider_stakeholder_sync_acl.sql', 'sql/119_provider_stakeholder_sync_acl.sql'],
  ['aws/workflows/sql/120_usage_events_at_approval_and_send.sql', 'sql/120_usage_events_at_approval_and_send.sql'],
  ['aws/workflows/sql/121_cash_jobs_production_grants.sql', 'sql/121_cash_jobs_production_grants.sql'],
  ['aws/workflows/sql/122_mortgage_desk_return_to_tenant.sql', 'sql/122_mortgage_desk_return_to_tenant.sql'],
  ['aws/workflows/sql/123_checkalt_deposit_check_status.sql', 'sql/123_checkalt_deposit_check_status.sql'],
  ['aws/workflows/sql/124_mortgage_desk_signature_and_reads.sql', 'sql/124_mortgage_desk_signature_and_reads.sql'],
  ['aws/workflows/sql/125_deposit_views_security_invoker.sql', 'sql/125_deposit_views_security_invoker.sql'],
  ['aws/workflows/sql/126_definer_reads_caller_gates.sql', 'sql/126_definer_reads_caller_gates.sql'],
  ['aws/workflows/sql/127_homeowner_portal_signing.sql', 'sql/127_homeowner_portal_signing.sql'],
  ['aws/workflows/sql/128_contractor_verification_from_compliance.sql', 'sql/128_contractor_verification_from_compliance.sql'],
  ['aws/workflows/sql/129_financial_totp_rate_limit_code_check.sql', 'sql/129_financial_totp_rate_limit_code_check.sql'],
  ['aws/workflows/sql/130_financial_totp_rate_limit_code_check_no_public.sql', 'sql/130_financial_totp_rate_limit_code_check_no_public.sql'],
  ['aws/workflows/sql/131_financial_totp_functions_no_public.sql', 'sql/131_financial_totp_functions_no_public.sql'],
  ['aws/workflows/sql/132_financial_totp_code_check_lockout.sql', 'sql/132_financial_totp_code_check_lockout.sql'],
  ['aws/workflows/sql/133_financial_totp_admin_reset_enrollment.sql', 'sql/133_financial_totp_admin_reset_enrollment.sql'],
  ['aws/workflows/sql/134_loss_draft_escrow_write_grants.sql', 'sql/134_loss_draft_escrow_write_grants.sql'],
  ['aws/workflows/sql/135_check_create_insert_grant.sql', 'sql/135_check_create_insert_grant.sql'],
  ['aws/workflows/sql/136_money_write_restrictive_policies.sql', 'sql/136_money_write_restrictive_policies.sql'],
  ['aws/workflows/sql/137_platform_owner_identity.sql', 'sql/137_platform_owner_identity.sql'],
  ['aws/workflows/sql/138_payee_setup_link_closed_after_verification.sql', 'sql/138_payee_setup_link_closed_after_verification.sql'],
  ['aws/workflows/sql/139_tenant_billing_accounts_write_policy_reconcile.sql', 'sql/139_tenant_billing_accounts_write_policy_reconcile.sql'],
  ['aws/workflows/sql/140_wallet_funding_settings_write_grants.sql', 'sql/140_wallet_funding_settings_write_grants.sql'],
  ['aws/workflows/sql/141_permanent_vendor_payees.sql', 'sql/141_permanent_vendor_payees.sql'],
  ['aws/workflows/sql/142_mortgage_companies_tenant_admin_write.sql', 'sql/142_mortgage_companies_tenant_admin_write.sql'],
  ['aws/workflows/sql/143_mortgage_companies_member_delete_unused.sql', 'sql/143_mortgage_companies_member_delete_unused.sql'],
  ['aws/workflows/sql/144_tenant_incoming_transfers.sql', 'sql/144_tenant_incoming_transfers.sql'],
  ['aws/workflows/sql/145_platform_owner_billing_collection_leg.sql', 'sql/145_platform_owner_billing_collection_leg.sql'],
  ['aws/workflows/sql/146_moov_status_catch_up_writes.sql', 'sql/146_moov_status_catch_up_writes.sql'],
  ['aws/workflows/sql/147_external_disbursement_record.sql', 'sql/147_external_disbursement_record.sql'],
  ['aws/workflows/sql/148_second_mortgagee_link.sql', 'sql/148_second_mortgagee_link.sql'],
  ['aws/workflows/sql/150_external_disbursement_up_to_check_amount.sql', 'sql/150_external_disbursement_up_to_check_amount.sql'],
  ['aws/workflows/sql/152_invoice_and_failed_deposit_fees.sql', 'sql/152_invoice_and_failed_deposit_fees.sql'],
  ['aws/workflows/sql/153_second_mortgagee_fee.sql', 'sql/153_second_mortgagee_fee.sql'],
  ['aws/workflows/sql/154_tenant_starter_package.sql', 'sql/154_tenant_starter_package.sql'],
  ['aws/workflows/sql/155_claim_owner_org_stamp.sql', 'sql/155_claim_owner_org_stamp.sql'],
  ['aws/workflows/sql/156_mortgage_desk_shared_check_library_documents.sql', 'sql/156_mortgage_desk_shared_check_library_documents.sql'],
  ['aws/workflows/sql/158_mortgage_desk_oversight_and_agent_notes.sql', 'sql/158_mortgage_desk_oversight_and_agent_notes.sql'],
  ['aws/workflows/sql/159_homeowner_intro_requests_select_grant.sql', 'sql/159_homeowner_intro_requests_select_grant.sql'],
  ['aws/workflows/sql/160_no_additional_check_mortgage_charge_or_manual_deposit_fee.sql', 'sql/160_no_additional_check_mortgage_charge_or_manual_deposit_fee.sql'],
  ['aws/workflows/sql/161_tg_mortgage_handling_billing_checksops_execute.sql', 'sql/161_tg_mortgage_handling_billing_checksops_execute.sql'],
  ['aws/workflows/sql/162_shared_check_source_sends.sql', 'sql/162_shared_check_source_sends.sql'],
  ['aws/workflows/sql/163_mortgage_desk_check_timeline_homeowner_link.sql', 'sql/163_mortgage_desk_check_timeline_homeowner_link.sql'],
  ['aws/workflows/sql/164_wallet_withdrawal_leg_and_limits.sql', 'sql/164_wallet_withdrawal_leg_and_limits.sql'],
  ['aws/workflows/sql/165_vendor_payee_lookup_and_payroll_vendor.sql', 'sql/165_vendor_payee_lookup_and_payroll_vendor.sql'],
  ['aws/workflows/sql/166_mortgage_desk_set_monitoring.sql', 'sql/166_mortgage_desk_set_monitoring.sql'],
  ['aws/workflows/sql/167_claim_ledger_relink_check.sql', 'sql/167_claim_ledger_relink_check.sql'],
  ['aws/workflows/sql/168_mortgage_desk_same_agent_new_check.sql', 'sql/168_mortgage_desk_same_agent_new_check.sql'],
  ['aws/workflows/sql/169_check_billing_events_keep_charge_on_check_delete.sql', 'sql/169_check_billing_events_keep_charge_on_check_delete.sql'],
  ['aws/workflows/sql/170_check_endorsement_email_status.sql', 'sql/170_check_endorsement_email_status.sql'],
  ['aws/workflows/sql/171_device_push_tokens.sql', 'sql/171_device_push_tokens.sql'],
  ['aws/workflows/sql/172_check_endorsement_email_engagement.sql', 'sql/172_check_endorsement_email_engagement.sql'],
  ['aws/workflows/sql/173_job_expenses.sql', 'sql/173_job_expenses.sql'],
  ['aws/workflows/sql/174_checkalt_reset_stranded_attempt.sql', 'sql/174_checkalt_reset_stranded_attempt.sql'],
  ['aws/workflows/sql/175_tenant_company_type.sql', 'sql/175_tenant_company_type.sql'],
  ['aws/workflows/sql/176_push_notification_outbox.sql', 'sql/176_push_notification_outbox.sql'],
  ['aws/workflows/sql/177_bank_account_number_ciphertext.sql', 'sql/177_bank_account_number_ciphertext.sql'],
  ['aws/workflows/sql/178_partner_shared_check_messages.sql', 'sql/178_partner_shared_check_messages.sql'],
  ['aws/workflows/sql/179_checkalt_tenant_business_unit.sql', 'sql/179_checkalt_tenant_business_unit.sql'],
  ['aws/workflows/sql/180_push_notification_names.sql', 'sql/180_push_notification_names.sql'],
  ['aws/workflows/sql/181_push_outstanding_reminders.sql', 'sql/181_push_outstanding_reminders.sql'],
  ['aws/workflows/sql/182_claim_settlements_supplement_expected.sql', 'sql/182_claim_settlements_supplement_expected.sql'],
  ['aws/workflows/sql/183_loss_draft_inspection_progress.sql', 'sql/183_loss_draft_inspection_progress.sql'],
  ['aws/workflows/sql/184_cash_job_delete.sql', 'sql/184_cash_job_delete.sql'],
  ['aws/workflows/sql/185_loss_draft_inspection_progress_grants.sql', 'sql/185_loss_draft_inspection_progress_grants.sql'],
  ['aws/workflows/sql/186_second_loss_draft.sql', 'sql/186_second_loss_draft.sql'],
  ['aws/workflows/sql/187_partner_api_connections.sql', 'sql/187_partner_api_connections.sql'],
  ['aws/workflows/sql/188_loss_draft_add_document.sql', 'sql/188_loss_draft_add_document.sql'],
  ['aws/workflows/sql/189_internal_check_messages_owner_only.sql', 'sql/189_internal_check_messages_owner_only.sql'],
  ['aws/workflows/sql/190_check_access_non_partner.sql', 'sql/190_check_access_non_partner.sql'],
  ['aws/workflows/sql/191_push_outstanding_from_deposit.sql', 'sql/191_push_outstanding_from_deposit.sql'],
  ['aws/workflows/sql/192_external_disbursement_past_check_amount.sql', 'sql/192_external_disbursement_past_check_amount.sql'],
  ['aws/workflows/sql/193_endorsement_daily_reminders.sql', 'sql/193_endorsement_daily_reminders.sql'],
  ['aws/workflows/sql/194_review_fees_link_days_email_message.sql', 'sql/194_review_fees_link_days_email_message.sql'],
  ['aws/workflows/sql/195_tenant_auto_deposit_optin.sql', 'sql/195_tenant_auto_deposit_optin.sql'],
  ['aws/workflows/sql/196_check_auto_payouts.sql', 'sql/196_check_auto_payouts.sql'],
  ['aws/workflows/sql/197_auto_payout_deposit_age_fallback.sql', 'sql/197_auto_payout_deposit_age_fallback.sql'],
  ['aws/workflows/sql/198_standard_send_fee.sql', 'sql/198_standard_send_fee.sql'],
  ['aws/workflows/sql/199_wallet_topup.sql', 'sql/199_wallet_topup.sql'],
  ['aws/workflows/sql/200_procore_project_links.sql', 'sql/200_procore_project_links.sql'],
  ['aws/workflows/sql/201_checkalt_reset_error_attempt.sql', 'sql/201_checkalt_reset_error_attempt.sql'],
  ['aws/workflows/sql/202_claimtitan_connections.sql', 'sql/202_claimtitan_connections.sql'],
  ['aws/workflows/sql/203_partner_payment_account.sql', 'sql/203_partner_payment_account.sql'],
  ['aws/workflows/sql/204_claimtitan_note_outbox.sql', 'sql/204_claimtitan_note_outbox.sql'],
  ['aws/workflows/sql/205_claimtitan_refresh_reads.sql', 'sql/205_claimtitan_refresh_reads.sql'],
  ['aws/workflows/sql/206_endorsement_fewer_reminders.sql', 'sql/206_endorsement_fewer_reminders.sql'],
  ['aws/workflows/sql/207_claimtitan_claim_refresh_fields.sql', 'sql/207_claimtitan_claim_refresh_fields.sql'],
  ['aws/workflows/sql/209_partner_company_hooks.sql', 'sql/209_partner_company_hooks.sql'],
  ['aws/workflows/sql/211_checkalt_reset_refused_attempt.sql', 'sql/211_checkalt_reset_refused_attempt.sql'],
  ['aws/functions/api/rds-global-bundle.pem', 'rds-global-bundle.pem'],
  ['scripts/deployment-guard/lib/sql-apply.mjs', 'lib/sql-apply.mjs'],
  ['scripts/deployment-guard/lib/sql-executor-auth.mjs', 'lib/sql-executor-auth.mjs'],
  ['scripts/deployment-guard/lib/release-sql-state.mjs', 'lib/release-sql-state.mjs'],
  ['scripts/deployment-guard/lib/release-sql-specs.mjs', 'lib/release-sql-specs.mjs'],
  ['scripts/deployment-guard/lib/errors.mjs', 'lib/errors.mjs'],
  ['scripts/deployment-guard/lib/identity.mjs', 'lib/identity.mjs'],
  ['scripts/deployment-guard/lib/function-def-lookup.mjs', 'lib/function-def-lookup.mjs'],
  ['scripts/deployment-guard/lib/collection-v2-synthetic-uat-cleanup.mjs', 'lib/collection-v2-synthetic-uat-cleanup.mjs'],
  ['scripts/deployment-guard/lib/tmp-rls-catalog.mjs', 'lib/tmp-rls-catalog.mjs'],
]);

/** Environment the executor runs with, derived from the staging rehearsal function. */
export function executorEnvironment(rehearsal = {}) {
  return {
    Variables: {
      ADMIN_SECRET_ARN: rehearsal.Environment?.Variables?.ADMIN_SECRET_ARN
        || 'arn:aws:secretsmanager:us-east-1:806168576068:secret:rds-db-credentials/checksops-staging/checksops_admin/1788286368527-Kv5tBt',
      RDS_HOST: rehearsal.Environment?.Variables?.RDS_HOST || 'checksops-staging.cyr0q4kcop3c.us-east-1.rds.amazonaws.com',
      DATABASE_NAME: 'checksops',
      EXECUTOR_IDENTITY: SQL_EXECUTOR_FUNCTION,
      SECRETS_MANAGER_ENDPOINT: rehearsal.Environment?.Variables?.SECRETS_MANAGER_ENDPOINT || '',
    },
  };
}

export function packExecutor(root) {
  const staging = fs.mkdtempSync(path.join(os.tmpdir(), 'checksops-guarded-sql-executor-'));
  fs.mkdirSync(path.join(staging, 'sql'), { recursive: true });
  fs.mkdirSync(path.join(staging, 'lib'), { recursive: true });
  for (const [from, to] of EXECUTOR_PACK_MEMBERS) {
    fs.copyFileSync(path.join(root, from), path.join(staging, to));
  }
  installExecutorDependencies(staging);
  const zip = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'checksops-guarded-sql-executor-zip-')), 'package.zip');
  execFileSync('zip', ['-qr', zip, '.'], { cwd: staging });
  return { zip, staging };
}

function installExecutorDependencies(staging) {
  const npmCache = fs.mkdtempSync(path.join(os.tmpdir(), 'checksops-executor-npm-cache-'));
  const args = ['install', '--omit=dev', '--no-audit', '--no-fund', '--no-progress', '--cache', npmCache];
  const env = {
    ...process.env,
    npm_config_cache: npmCache,
    npm_config_audit: 'false',
    npm_config_fund: 'false',
    npm_config_update_notifier: 'false',
  };
  let lastError = null;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      execFileSync('npm', args, {
        cwd: staging,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        env,
      });
      return;
    } catch (error) {
      lastError = error;
    }
  }
  const detail = String(lastError?.stderr || lastError?.stdout || lastError?.message || '').slice(0, 800);
  throw new Error(`executor package install failed: ${detail}`);
}

// Only these mean the executor does not exist yet; any other read or update error
// stops the deploy instead of falling through to create-function.
const NOT_FOUND_RE = /ResourceNotFoundException|Function not found/;
const errorText = (error) => String(error?.stderr || error?.stdout || error?.message || '');

/**
 * Update the executor in place, or create it only when Lambda reports it absent.
 * Each update carries the RevisionId read just before it, so Lambda refuses it if
 * the function changed after that read; with expectedCodeSha256 (the deploy workflow's
 * inspected CodeSha256) the live code must also still be the inspected code.
 */
export function deployExecutor({ functionName, zip, environment, roleArn, vpcConfig, expectedCodeSha256 = '', run }) {
  let live = null;
  try {
    live = run(['lambda', 'get-function-configuration', '--function-name', functionName]);
  } catch (error) {
    if (!NOT_FOUND_RE.test(errorText(error))) throw error;
  }
  if (!live) {
    if (expectedCodeSha256) {
      throw new GuardError(CODES.DEPLOYMENT_COLLISION, 'executor is absent but an inspected CodeSha256 was given', { function_name: functionName });
    }
    run([
      'lambda', 'create-function',
      '--function-name', functionName,
      '--runtime', EXECUTOR_RUNTIME,
      '--role', roleArn,
      '--handler', 'index.handler',
      '--timeout', '120',
      '--memory-size', '256',
      '--zip-file', `fileb://${zip}`,
      '--environment', JSON.stringify(environment),
      '--vpc-config', vpcConfig,
    ]);
    return { created: true };
  }
  if (expectedCodeSha256 && live.CodeSha256 !== expectedCodeSha256) {
    throw new GuardError(CODES.DEPLOYMENT_COLLISION, 'live executor code changed since it was inspected', {
      function_name: functionName, expected_code_sha256: expectedCodeSha256, live_code_sha256: live.CodeSha256,
    });
  }
  const updated = run([
    'lambda', 'update-function-code',
    '--function-name', functionName,
    '--zip-file', `fileb://${zip}`,
    '--revision-id', live.RevisionId,
  ]);
  try { run(['lambda', 'wait', 'function-updated', '--function-name', functionName]); } catch { /* checked below */ }
  const afterCode = run(['lambda', 'get-function-configuration', '--function-name', functionName]);
  if (afterCode.CodeSha256 !== updated.CodeSha256) {
    throw new GuardError(CODES.DEPLOYMENT_COLLISION, 'executor code changed after its code update', {
      function_name: functionName, deployed_code_sha256: updated.CodeSha256, live_code_sha256: afterCode.CodeSha256,
    });
  }
  run([
    'lambda', 'update-function-configuration',
    '--function-name', functionName,
    '--runtime', EXECUTOR_RUNTIME,
    '--timeout', '120',
    '--memory-size', '256',
    '--environment', JSON.stringify(environment),
    '--revision-id', afterCode.RevisionId,
  ]);
  return { created: false };
}

export function main(argv = process.argv.slice(2), env = process.env, root = repoRootFrom(import.meta.url)) {
  const { opts } = parseArgs(argv);
  const functionName = opts['function-name'] || SQL_EXECUTOR_FUNCTION;
  if (FORBIDDEN.has(functionName) || functionName !== SQL_EXECUTOR_FUNCTION) {
    return printResult(fail(
      CODES.UNRELATED_MUTATION,
      'sql-executor-ensure may only create/update checksops-staging-guarded-sql-executor',
      { function_name: functionName },
    ));
  }
  enforceSharedLambdaTarget({
    script: import.meta.url,
    functionName,
    workstream_id: opts['workstream-id'],
    commit: opts.commit,
  });

  const packed = packExecutor(root);
  const rehearsal = awsJson(['lambda', 'get-function-configuration', '--function-name', 'checksops-staging-rehearsal-oneshot'], env);
  const api = awsJson(['lambda', 'get-function-configuration', '--function-name', 'checksops-staging-api'], env);
  const vpc = api.VpcConfig || {};
  const roleArn = opts.role || rehearsal.Role || `arn:aws:iam::${ACCOUNT}:role/checksops-staging-rehearsal-oneshot`;
  const environment = executorEnvironment(rehearsal);
  const vpcConfig = `SubnetIds=${(vpc.SubnetIds || []).join(',')},SecurityGroupIds=${(vpc.SecurityGroupIds || []).join(',')}`;

  let created;
  try {
    ({ created } = deployExecutor({
      functionName,
      zip: packed.zip,
      environment,
      roleArn,
      vpcConfig,
      expectedCodeSha256: opts['expected-code-sha256'] || '',
      run: (args) => awsJson(args, env),
    }));
  } catch (error) {
    if (error instanceof GuardError) return printResult(fail(error.code, error.message, error.details));
    throw error;
  }
  try {
    execFileSync(AWS, ['--region', REGION, 'lambda', 'wait', 'function-active', '--function-name', functionName], { env });
  } catch { /* ok */ }
  const config = awsJson(['lambda', 'get-function-configuration', '--function-name', functionName], env);
  return printResult(ok({
    function_name: functionName,
    created,
    role: config.Role,
    code_sha256: config.CodeSha256,
    revision_id: config.RevisionId,
    vpc: config.VpcConfig || vpc,
    staging_api_untouched: true,
    billing_sql44_untouched: true,
  }));
}

const isDirect = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirect) process.exitCode = main();
