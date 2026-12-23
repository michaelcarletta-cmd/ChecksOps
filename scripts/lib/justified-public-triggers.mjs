import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const PUBLIC_TRIGGER_IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
export const PUBLIC_TRIGGER_ENABLED = new Set(['O', 'D', 'R', 'A']);
export const PUBLIC_TRIGGER_DEFINITION_RE = /^CREATE (CONSTRAINT )?TRIGGER /;
export const PUBLIC_TRIGGER_DEFINITION_MAX = 2048;

export const sanitizePublicTriggerRow = (row = {}) => {
  const table = String(row.table_name || '');
  const trigger = String(row.trigger_name || '');
  const enabled = String(row.enabled || '');
  const functionName = String(row.function_name || '');
  if (!PUBLIC_TRIGGER_IDENT_RE.test(table)
      || !PUBLIC_TRIGGER_IDENT_RE.test(trigger)
      || !PUBLIC_TRIGGER_ENABLED.has(enabled)
      || !PUBLIC_TRIGGER_IDENT_RE.test(functionName)) {
    return null;
  }
  const result = { table, trigger, enabled, functionName };
  const definition = String(row.definition || '');
  if (definition
      && definition.length <= PUBLIC_TRIGGER_DEFINITION_MAX
      && PUBLIC_TRIGGER_DEFINITION_RE.test(definition)) {
    result.definition = definition;
  }
  return result;
};

const CLASSIFIED_PATH = fileURLToPath(new URL(
  '../../aws/db-copy/analysis/triggers_classified.json',
  import.meta.url,
));

export const RESTORE_PUBLIC_TRIGGER_COUNT = 164;

export const STEPUP_TRIGGER = Object.freeze({
  table: 'financial_stepup_log',
  trigger: 'trg_financial_stepup_log_updated_at',
  functionName: 'set_updated_at_generic',
});

export const SUPERSEDED_PUBLIC_TRIGGERS = Object.freeze([
  Object.freeze({
    table: 'check_endorsements',
    trigger: 'trg_advance_on_endorsement_complete',
    functionName: 'advance_check_on_endorsement_complete',
  }),
  // SQL 95 (95_remove_freedom_claims_bridge.sql) drops the Freedom bridge trigger.
  Object.freeze({
    table: 'check_intake_items',
    trigger: 'trg_notify_freedom_status_change',
    functionName: 'notify_freedom_status_change',
  }),
]);

export const POST_RESTORE_PUBLIC_TRIGGERS = Object.freeze([
  Object.freeze({
    table: 'check_intake_items',
    trigger: 'trg_guard_check_claim_link',
    functionName: 'trg_guard_check_claim_link',
  }),
  Object.freeze({
    table: 'identity_accounts',
    trigger: 'identity_protect_production_cognito',
    functionName: 'identity_protect_production_cognito',
  }),
  Object.freeze({
    table: 'identity_production_cognito_locks',
    trigger: 'identity_protect_production_cognito_locks',
    functionName: 'identity_protect_production_cognito_locks',
  }),
  Object.freeze({
    table: 'mortgage_agent_compensation_entries',
    trigger: 'tr_protect_mortgage_agent_compensation_facts',
    functionName: 'tg_protect_mortgage_agent_compensation_facts',
  }),
  Object.freeze({
    table: 'mortgage_handling_requests',
    trigger: 'tr_accrue_mortgage_ops_billing',
    functionName: 'tg_accrue_mortgage_ops_billing',
  }),
  Object.freeze({
    table: 'mortgage_handling_requests',
    trigger: 'tr_earn_mortgage_agent_compensation',
    functionName: 'tg_earn_mortgage_agent_compensation',
  }),
  Object.freeze({
    table: 'mortgage_handling_requests',
    trigger: 'tr_reject_inactive_mortgage_agent_accept',
    functionName: 'tg_reject_inactive_mortgage_agent_accept',
  }),
  Object.freeze({
    table: 'tenants',
    trigger: 'trg_apply_tenant_moov_ga_defaults',
    functionName: 'apply_tenant_moov_ga_defaults',
  }),
  // SQL 76 (aws/workflows/sql/76_tenant_partnership_invitee_consent.sql): only the
  // invitee side or Partner Code redemption can make a partnership live.
  Object.freeze({
    table: 'tenant_partnerships',
    trigger: 'aws_tenant_partnership_consent_guard',
    functionName: 'aws_tenant_partnership_consent_guard',
  }),
  // Release migrations 94-102 (aws/workflows/sql/), applied to staging.
  Object.freeze({
    table: 'financial_stepup_log',
    trigger: 'aws_financial_stepup_log_writer_guard',
    functionName: 'aws_financial_stepup_log_writer_guard',
  }),
  Object.freeze({
    table: 'homeowner_shared_documents',
    trigger: 'homeowner_shared_documents_guard',
    functionName: 'aws_homeowner_shared_documents_guard',
  }),
  Object.freeze({
    table: 'mortgage_handling_requests',
    trigger: 'tr_mortgage_desk_completion_messages',
    functionName: 'aws_mortgage_desk_completion_messages',
  }),
  Object.freeze({
    table: 'platform_billing_destination',
    trigger: 'aws_platform_billing_destination_audit',
    functionName: 'aws_platform_billing_destination_audit_row',
  }),
  Object.freeze({
    table: 'tenants',
    trigger: 'aws_tenant_deposits_enabled_audit',
    functionName: 'aws_tenant_deposits_enabled_audit_row',
  }),
  Object.freeze({
    table: 'tenants',
    trigger: 'aws_tenant_pricing_audit',
    functionName: 'aws_tenant_pricing_audit_row',
  }),
  Object.freeze({
    table: 'tenants',
    trigger: 'aws_tenant_profile_audit',
    functionName: 'aws_tenant_profile_audit_row',
  }),
  Object.freeze({
    table: 'tenants',
    trigger: 'aws_tenants_member_column_guard',
    functionName: 'aws_tenants_member_column_guard',
  }),
  // SQL 120 (120_usage_events_at_approval_and_send.sql), applied to staging 2026-10-27
  // (run 40547527832) and production (#1304): usage events at Check Alt approval and send time.
  Object.freeze({
    table: 'checkalt_deposits',
    trigger: 'aws_checkalt_deposit_billing_event',
    functionName: 'aws_record_checkalt_billing_event',
  }),
  Object.freeze({
    table: 'payment_transfers',
    trigger: 'aws_payment_transfer_send_speed_fee',
    functionName: 'aws_record_send_speed_fee',
  }),  // SQL 121 (121_cash_jobs_production_grants.sql), applied to staging 2026-10-27 (run 40591140684):
  // the cash-job payment recorded when a Check Alt deposit is approved or accepted.
  Object.freeze({
    table: 'checkalt_deposits',
    trigger: 'aws_checkalt_deposit_cash_job_payment',
    functionName: 'aws_record_cash_job_checkalt_payment',
  }),  // SQL 123 (123_checkalt_deposit_check_status.sql), applied to staging 2026-10-28 (run 40721665524)
  // and production (#1336): the check's status follows its Check Alt deposit's status.
  Object.freeze({
    table: 'checkalt_deposits',
    trigger: 'aws_checkalt_deposit_apply_check_status',
    functionName: 'aws_apply_checkalt_check_status',
  }),  // SQL 143 (143_mortgage_companies_member_delete_unused.sql), applied to staging 2026-11-05 (run 42023495275):
  // a mortgage company a claim, loss draft or check case uses is not deleted.
  Object.freeze({
    table: 'mortgage_companies',
    trigger: 'aws_mortgage_company_in_use_guard',
    functionName: 'aws_mortgage_company_in_use_guard',
  }),  // SQL 152 (152_invoice_and_failed_deposit_fees.sql), applied to staging 2026-11-11 (run 43005316840)
  // and production (SSM cae61362, #1764): the $0.30 invoice fee once an invoice is sent and the $2.00
  // failed deposit fee once a Check Alt deposit fails.
  Object.freeze({
    table: 'moov_invoices',
    trigger: 'aws_moov_invoice_fee',
    functionName: 'aws_record_invoice_fee',
  }),
  Object.freeze({
    table: 'checkalt_deposits',
    trigger: 'aws_checkalt_deposit_failed_fee',
    functionName: 'aws_record_failed_deposit_fee',
  }),  // SQL 154 (154_tenant_starter_package.sql), applied to staging 2026-11-11 (run 43063499920; production
  // pending): a check fee or failed deposit fee uses one of the Starter Package's included Checks, and a
  // change to a tenant's Starter Package columns is written to tenant_pricing_audit.
  Object.freeze({
    table: 'check_billing_events',
    trigger: 'aws_check_billing_event_starter_package',
    functionName: 'aws_apply_starter_package_to_event',
  }),
  Object.freeze({
    table: 'tenants',
    trigger: 'aws_tenant_starter_package_audit',
    functionName: 'aws_tenant_starter_package_audit_row',
  }),
  // SQL 155 (155_claim_owner_org_stamp.sql), applied to staging 2026-11-11 (run 43082131132, wave 47); production
  // already had it (applied directly on 2026-09-22; verified live as intended, SSM 373a7d5c, nothing applied): a
  // claim's org_id is stamped from its owning tenant.
  Object.freeze({
    table: 'claims',
    trigger: 'trg_aws_stamp_claim_org_id',
    functionName: 'aws_stamp_claim_org_id',
  }),  // SQL 168 (168_mortgage_desk_same_agent_new_check.sql), applied to staging 2026-11-16 (run 43882991880, wave 60;
  // production pending): a new check on a claim the Mortgage Desk already handles is routed to the same active agent,
  // on a new loss draft and when a check is linked to a claim.
  Object.freeze({
    table: 'loss_draft_tracking',
    trigger: 'aws_loss_draft_route_same_agent',
    functionName: 'aws_mortgage_desk_route_same_agent_trigger',
  }),
  Object.freeze({
    table: 'check_intake_items',
    trigger: 'aws_check_claim_route_same_agent',
    functionName: 'aws_mortgage_desk_route_same_agent_trigger',
  }),  // SQL 176 (176_push_notification_outbox.sql), applied to staging 2026-12-03 (run 47102815772, wave 68) and production
  // 2026-12-03 (SSM d9476ad4-0f1e-4b83-afb0-b15ea99891b6, #2160): a signature, a transfer status change and a check message
  // queue a phone notification in push_outbox.
  Object.freeze({
    table: 'check_endorsements',
    trigger: 'aws_push_endorsement_signed',
    functionName: 'aws_push_on_endorsement_signed',
  }),
  Object.freeze({
    table: 'signature_signers',
    trigger: 'aws_push_signer_signed',
    functionName: 'aws_push_on_signer_signed',
  }),
  Object.freeze({
    table: 'payment_transfers',
    trigger: 'aws_push_transfer_status',
    functionName: 'aws_push_on_transfer_status',
  }),
  Object.freeze({
    table: 'check_messages',
    trigger: 'aws_push_check_message',
    functionName: 'aws_push_on_check_message',
  }),
  Object.freeze({
    table: 'shared_check_messages',
    trigger: 'aws_push_shared_check_message',
    functionName: 'aws_push_on_shared_check_message',
  }),  // SQL 180 (180_push_notification_names.sql), applied to staging 2026-12-05 (run 47526366357, wave 72) and production
  // 2026-12-05 (SSM e3ec5056-58fd-49a7-b085-6534de0e63ac, #2210): an invoice that becomes paid queues a phone notification.
  Object.freeze({
    table: 'moov_invoices',
    trigger: 'aws_push_invoice_paid',
    functionName: 'aws_push_on_invoice_paid',
  }),
  // SQL 187 (187_partner_api_connections.sql), applied to staging 2026-12-07 (run 47923346574, wave 79); production not
  // yet applied, so the production overlay of this validator waits on SQL 187 (sql_before): a filed check whose status or
  // OCR status changes queues an event for its partner API connection.
  Object.freeze({
    table: 'check_intake_items',
    trigger: 'aws_partner_api_check_change',
    functionName: 'aws_partner_api_on_check_change',
  }),
  // SQL 195 (195_tenant_auto_deposit_optin.sql), applied to staging 2026-12-15 (apply run 49550379507, wave 87); production
  // not yet applied, so the production overlay of this validator waits on SQL 195 (sql_before): every change to a company's
  // automatic check deposits opt-in row writes one row to its append-only audit table.
  Object.freeze({
    table: 'tenant_auto_deposit_optins',
    trigger: 'aws_tenant_auto_deposit_optin_audit',
    functionName: 'aws_tenant_auto_deposit_optin_audit_row',
  }),
  // SQL 204 (204_claimtitan_note_outbox.sql), applied to staging 2026-12-20 (apply run 50633411233, wave 96) and to production
  // (its production pin's applied record, PR #2657), so the production overlay of this validator follows SQL 204 (sql_before):
  // a check's status, stage or claim change queues one ClaimTitan note when the company has notes switched on.
  Object.freeze({
    table: 'check_intake_items',
    trigger: 'aws_claimtitan_note_check_change',
    functionName: 'aws_claimtitan_on_check_change',
  }),
]);

/**
 * SQL 209 (209_partner_company_hooks.sql), applied to staging 2026-12-23 (apply run 51227498027, wave 99); production not yet
 * applied. Until it is, a database has all three of its triggers or none, and both are right: they are counted on top of
 * JUSTIFIED_PUBLIC_TRIGGER_COUNT only when all three are there under these names. One or two of them is an error, and so is any other
 * extra trigger. Once production has them they move to POST_RESTORE_PUBLIC_TRIGGERS.
 */
export const PENDING_PUBLIC_TRIGGERS = Object.freeze([
  Object.freeze({
    table: 'check_intake_items',
    trigger: 'aws_partner_api_company_check_added',
    functionName: 'aws_partner_api_on_company_check',
  }),
  Object.freeze({
    table: 'check_intake_items',
    trigger: 'aws_partner_api_company_check_change',
    functionName: 'aws_partner_api_on_company_check',
  }),
  Object.freeze({
    table: 'partner_api_events',
    trigger: 'aws_partner_api_event_hooks',
    functionName: 'aws_partner_api_on_event',
  }),
]);

export const JUSTIFIED_PUBLIC_TRIGGER_COUNT = 201;

const unqualified = (value) => {
  const text = String(value || '');
  const parts = text.split('.');
  return parts[parts.length - 1] || '';
};

const triggerKey = (row) => `${row.table}\0${row.trigger}`;

export const loadRestorePublicTriggers = () => {
  const classified = JSON.parse(readFileSync(CLASSIFIED_PATH, 'utf8'));
  return (classified.public || []).map((row) => ({
    table: row.table,
    trigger: row.trigger,
    functionName: unqualified(row.function),
  }));
};

export const loadJustifiedPublicTriggers = () => {
  const restore = loadRestorePublicTriggers();
  const removed = new Set(SUPERSEDED_PUBLIC_TRIGGERS.map(triggerKey));
  const justified = restore.filter((row) => !removed.has(triggerKey(row)));
  const keys = new Set(justified.map(triggerKey));
  for (const row of [...POST_RESTORE_PUBLIC_TRIGGERS, STEPUP_TRIGGER]) {
    const key = triggerKey(row);
    if (keys.has(key)) continue;
    justified.push({ ...row });
    keys.add(key);
  }
  justified.sort((a, b) => triggerKey(a).localeCompare(triggerKey(b)));
  if (justified.length !== JUSTIFIED_PUBLIC_TRIGGER_COUNT
    || new Set(justified.map(triggerKey)).size !== JUSTIFIED_PUBLIC_TRIGGER_COUNT) {
    throw new Error(`justified public trigger catalog ${justified.length} != ${JUSTIFIED_PUBLIC_TRIGGER_COUNT}`);
  }
  return justified;
};

export const comparePublicTriggerInventory = (inventory, justified = loadJustifiedPublicTriggers()) => {
  const expected = new Map(justified.map((row) => [triggerKey(row), row]));
  const actual = new Map();
  for (const row of Array.isArray(inventory) ? inventory : []) {
    if (!row?.table || !row?.trigger) continue;
    actual.set(triggerKey(row), row);
  }
  // SQL 209's triggers are expected once all of them are there; one or two of them are reported as added.
  if (PENDING_PUBLIC_TRIGGERS.every((row) => actual.has(triggerKey(row)))) {
    for (const row of PENDING_PUBLIC_TRIGGERS) expected.set(triggerKey(row), row);
  }
  const added = [];
  const missing = [];
  const changed = [];
  for (const [key, row] of actual) {
    const baseline = expected.get(key);
    if (!baseline) {
      added.push({ table: row.table, trigger: row.trigger, functionName: row.functionName || null });
      continue;
    }
    if (row.functionName && baseline.functionName && row.functionName !== baseline.functionName) {
      changed.push({
        table: row.table,
        trigger: row.trigger,
        expectedFunction: baseline.functionName,
        actualFunction: row.functionName,
      });
    }
  }
  for (const [key, row] of expected) {
    if (!actual.has(key)) {
      missing.push({ table: row.table, trigger: row.trigger, functionName: row.functionName });
    }
  }
  added.sort((a, b) => triggerKey(a).localeCompare(triggerKey(b)));
  missing.sort((a, b) => triggerKey(a).localeCompare(triggerKey(b)));
  changed.sort((a, b) => triggerKey(a).localeCompare(triggerKey(b)));
  return {
    expectedCount: expected.size,
    actualCount: actual.size,
    added,
    missing,
    changed,
  };
};
