import { createHash } from 'node:crypto';
import pg from 'pg';
import { loadDatabaseCredentials } from './secrets.mjs';
import { evaluateForceRls, summarizeRlsMatrix, TENANT_COLUMNS } from './rls-audit.mjs';
import {
  buildClientConfig,
  classifyDbError,
  EXPECTED_APPLICATION_ROLE,
  IDENTITY_PROBE,
  sanitizePublicError,
} from './db-health.mjs';

const { Client } = pg;

export const CORE_TABLES = [
  'tenants',
  'profiles',
  'tenant_users',
  'user_roles',
  'claims',
  'check_intake_items',
  'check_endorsements',
  'deposit_batches',
  'deposit_items',
  'checkalt_deposits',
  'disbursement_batches',
  'disbursement_splits',
  'payment_provider_accounts',
  'payment_wallets',
  'payment_webhook_events',
  'homeowner_ledger_events',
];

export const EXPECTED_ROW_COUNTS = {
  tenants: 6,
  profiles: 8,
  tenant_users: 7,
  user_roles: 10,
  claims: 180,
  check_intake_items: 182,
  check_endorsements: 502,
  deposit_batches: 115,
  deposit_items: 114,
  checkalt_deposits: 58,
  disbursement_batches: 109,
  disbursement_splits: 108,
  payment_provider_accounts: 3,
  payment_wallets: 1,
  payment_webhook_events: 227,
  homeowner_ledger_events: 657,
};

export const EXPECTED_DATABASE = 'checksops';
export const EXPECTED_SKIPPED_AUTH_USERS_FKS = 47;
export const EXPECTED_PUBLIC_TRIGGERS = 201;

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

export const REQUIRED_PUBLIC_TRIGGERS = Object.freeze([
  ...POST_RESTORE_PUBLIC_TRIGGERS,
  Object.freeze({
    table: 'financial_stepup_log',
    trigger: 'trg_financial_stepup_log_updated_at',
    functionName: 'set_updated_at_generic',
  }),
]);
/**
 * SQL 209 (209_partner_company_hooks.sql), applied to staging 2026-12-23 (apply run 51227498027, wave 99); production not yet
 * applied. Until it is, a database has all three of its triggers or none, and both are right: they are counted on top of
 * EXPECTED_PUBLIC_TRIGGERS only when all three are there under these names. One or two of them is an error, and so is any other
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
export const PUBLIC_TRIGGER_INVENTORY_LIMIT = 256;
export const PUBLIC_TRIGGER_DEFINITION_MAX = 2048;
export const PUBLIC_TRIGGER_IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
export const PUBLIC_TRIGGER_ENABLED = new Set(['O', 'D', 'R', 'A']);
export const PUBLIC_TRIGGER_DEFINITION_RE = /^CREATE (CONSTRAINT )?TRIGGER /;

export const PUBLIC_TRIGGER_INVENTORY_SQL = `SELECT c.relname AS table_name,
       t.tgname AS trigger_name,
       t.tgenabled AS enabled,
       p.proname AS function_name,
       pg_get_triggerdef(t.oid) AS definition
FROM pg_trigger t
JOIN pg_class c ON c.oid = t.tgrelid
JOIN pg_namespace n ON n.oid = c.relnamespace
JOIN pg_proc p ON p.oid = t.tgfoid
WHERE n.nspname = 'public' AND NOT t.tgisinternal
ORDER BY c.relname, t.tgname
LIMIT ${PUBLIC_TRIGGER_INVENTORY_LIMIT + 1}`;

/**
 * Official pg_proc identity lookup. Matches scripts/deployment-guard/lib/function-def-lookup.mjs.
 * The handler hashes pg_get_functiondef in process and never returns the body.
 */
export const FUNCTION_DEF_INSPECT_SQL = `
SELECT n.nspname AS schema_name,
       p.proname AS function_name,
       pg_get_functiondef(p.oid) AS def
FROM pg_proc p
JOIN pg_namespace n ON n.oid = p.pronamespace
WHERE n.nspname = $1::text
  AND p.proname = $2::text
  AND p.pronargs = COALESCE(cardinality($3::text[]), 0)
  AND (
    SELECT COALESCE(ARRAY_AGG(proc_t.typ ORDER BY proc_t.ord), ARRAY[]::oid[])
    FROM unnest(p.proargtypes::oid[]) WITH ORDINALITY AS proc_t(typ, ord)
  ) = (
    SELECT COALESCE(ARRAY_AGG(u.typ::regtype::oid ORDER BY u.ord), ARRAY[]::oid[])
    FROM unnest(COALESCE($3::text[], ARRAY[]::text[])) WITH ORDINALITY AS u(typ, ord)
  )
`.trim();

export const SETTLEMENT_COLUMN_INSPECT_SQL = `SELECT a.attname AS column_name
FROM pg_attribute a
JOIN pg_class c ON c.oid = a.attrelid
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = 'public'
  AND c.relname = 'claim_settlements'
  AND a.attnum > 0
  AND NOT a.attisdropped
  AND a.attname = ANY($1::text[])`;

export const LEDGER_TRIGGER_INSPECT_SQL = `SELECT c.relname AS table_name,
       t.tgname AS trigger_name
FROM pg_trigger t
JOIN pg_class c ON c.oid = t.tgrelid
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = 'public'
  AND NOT t.tgisinternal
  AND c.relname = $1::text
  AND t.tgname = ANY($2::text[])`;

export const PINNED_FUNCTION_LOOKUPS = Object.freeze([
  Object.freeze({
    identity: 'public.save_claim_settlement_breakdown(uuid,uuid,jsonb)',
    schema: 'public',
    name: 'save_claim_settlement_breakdown',
    argTypes: Object.freeze(['uuid', 'uuid', 'jsonb']),
  }),
  Object.freeze({
    identity: 'public.sync_homeowner_ledger_from_check()',
    schema: 'public',
    name: 'sync_homeowner_ledger_from_check',
    argTypes: Object.freeze([]),
  }),
  Object.freeze({
    identity: 'public.aws_can_write_claim(uuid)',
    schema: 'public',
    name: 'aws_can_write_claim',
    argTypes: Object.freeze(['uuid']),
  }),
  Object.freeze({
    identity: 'public.hle_on_check_intake_insert()',
    schema: 'public',
    name: 'hle_on_check_intake_insert',
    argTypes: Object.freeze([]),
  }),
]);

export const REQUIRED_SETTLEMENT_COLUMNS = Object.freeze([
  'replacement_cost_value',
  'recoverable_depreciation',
  'non_recoverable_depreciation',
  'deductible',
  'other_structures_rcv',
  'other_structures_recoverable_depreciation',
  'other_structures_non_recoverable_depreciation',
  'other_structures_deductible',
  'pwi_rcv',
  'pwi_recoverable_depreciation',
  'pwi_non_recoverable_depreciation',
  'personal_property_rcv',
  'personal_property_recoverable_depreciation',
  'personal_property_non_recoverable_depreciation',
  'ale_rcv',
  'ale_recoverable_depreciation',
  'ale_non_recoverable_depreciation',
]);

export const REQUIRED_LEDGER_TRIGGERS = Object.freeze([
  Object.freeze({ table: 'check_intake_items', trigger: 'trg_sync_homeowner_ledger_ins' }),
  Object.freeze({ table: 'check_intake_items', trigger: 'trg_sync_homeowner_ledger_upd' }),
  Object.freeze({ table: 'check_intake_items', trigger: 'trg_hle_check_intake_insert' }),
]);

const SHA256_RE = /^[0-9a-f]{64}$/;

export const hashFunctionDefinition = (text) =>
  createHash('sha256').update(String(text || ''), 'utf8').digest('hex');

const functionInspectRow = (identity, exists, definitionSha256 = null) => ({
  identity,
  exists: exists === true,
  definitionSha256: exists === true && SHA256_RE.test(String(definitionSha256 || ''))
    ? definitionSha256
    : null,
});

const settlementColumnInspectRow = (column, exists) => ({
  table: 'claim_settlements',
  column,
  exists: exists === true,
});

const ledgerTriggerInspectRow = (row, exists) => ({
  table: row.table,
  trigger: row.trigger,
  exists: exists === true,
});

export const emptyFunctionDefInspect = () => ({
  readOnly: true,
  functions: PINNED_FUNCTION_LOOKUPS.map((target) => functionInspectRow(target.identity, false)),
  settlementColumns: REQUIRED_SETTLEMENT_COLUMNS.map((column) => settlementColumnInspectRow(column, false)),
  ledgerTriggers: REQUIRED_LEDGER_TRIGGERS.map((row) => ledgerTriggerInspectRow(row, false)),
});

export const redactFunctionDefInspect = (inspect = {}) => {
  const empty = emptyFunctionDefInspect();
  const functionsByIdentity = new Map(
    (Array.isArray(inspect.functions) ? inspect.functions : []).map((row) => [row?.identity, row]),
  );
  const columnsByName = new Map(
    (Array.isArray(inspect.settlementColumns) ? inspect.settlementColumns : [])
      .map((row) => [row?.column, row]),
  );
  const triggersByKey = new Map(
    (Array.isArray(inspect.ledgerTriggers) ? inspect.ledgerTriggers : [])
      .map((row) => [`${row?.table}\0${row?.trigger}`, row]),
  );
  return {
    readOnly: true,
    functions: empty.functions.map((row) => {
      const found = functionsByIdentity.get(row.identity);
      return functionInspectRow(row.identity, found?.exists === true, found?.definitionSha256);
    }),
    settlementColumns: empty.settlementColumns.map((row) => (
      settlementColumnInspectRow(row.column, columnsByName.get(row.column)?.exists === true)
    )),
    ledgerTriggers: empty.ledgerTriggers.map((row) => (
      ledgerTriggerInspectRow(row, triggersByKey.get(`${row.table}\0${row.trigger}`)?.exists === true)
    )),
  };
};

const classifyPinnedFunctionDefRows = (rows) => {
  if (!Array.isArray(rows) || rows.length !== 1) {
    return { exists: false, definitionSha256: null };
  }
  const def = rows[0]?.def;
  if (typeof def !== 'string' || !def) {
    return { exists: false, definitionSha256: null };
  }
  return { exists: true, definitionSha256: hashFunctionDefinition(def) };
};

export const inspectPinnedSqlObjects = async (client) => {
  const inspect = emptyFunctionDefInspect();
  for (const [index, target] of PINNED_FUNCTION_LOOKUPS.entries()) {
    try {
      const queryResult = await withSavepoint(client, `p_fn_${index}`, () => (
        client.query(FUNCTION_DEF_INSPECT_SQL, [target.schema, target.name, [...target.argTypes]])
      ));
      const classified = classifyPinnedFunctionDefRows(queryResult.rows);
      inspect.functions[index] = functionInspectRow(
        target.identity,
        classified.exists,
        classified.definitionSha256,
      );
    } catch {
      inspect.functions[index] = functionInspectRow(target.identity, false);
    }
  }

  try {
    const queryResult = await withSavepoint(client, 'p_settlement_cols', () => (
      client.query(SETTLEMENT_COLUMN_INSPECT_SQL, [[...REQUIRED_SETTLEMENT_COLUMNS]])
    ));
    const present = new Set((queryResult.rows || []).map((row) => String(row.column_name || '')));
    inspect.settlementColumns = REQUIRED_SETTLEMENT_COLUMNS.map((column) => (
      settlementColumnInspectRow(column, present.has(column))
    ));
  } catch {
    inspect.settlementColumns = REQUIRED_SETTLEMENT_COLUMNS.map((column) => (
      settlementColumnInspectRow(column, false)
    ));
  }

  try {
    const queryResult = await withSavepoint(client, 'p_ledger_trigs', () => (
      client.query(LEDGER_TRIGGER_INSPECT_SQL, [
        'check_intake_items',
        REQUIRED_LEDGER_TRIGGERS.map((row) => row.trigger),
      ])
    ));
    const present = new Set(
      (queryResult.rows || []).map((row) => `${row.table_name || ''}\0${row.trigger_name || ''}`),
    );
    inspect.ledgerTriggers = REQUIRED_LEDGER_TRIGGERS.map((row) => (
      ledgerTriggerInspectRow(row, present.has(`${row.table}\0${row.trigger}`))
    ));
  } catch {
    inspect.ledgerTriggers = REQUIRED_LEDGER_TRIGGERS.map((row) => ledgerTriggerInspectRow(row, false));
  }

  return redactFunctionDefInspect(inspect);
};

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

export const projectPublicTriggerInventory = (rows = []) => {
  const list = Array.isArray(rows) ? rows : [];
  const truncated = list.length > PUBLIC_TRIGGER_INVENTORY_LIMIT;
  const inventory = [];
  for (const row of list.slice(0, PUBLIC_TRIGGER_INVENTORY_LIMIT)) {
    const sanitized = sanitizePublicTriggerRow(row);
    if (sanitized) inventory.push(sanitized);
  }
  return { inventory, truncated };
};

const triggerKey = (row) => `${row.table}\0${row.trigger}`;

/** Public triggers, and how many of them are PENDING_PUBLIC_TRIGGERS by table, name and function, in one read. */
export const PUBLIC_TRIGGER_COUNT_SQL = `SELECT count(*)::int AS trigger_count,
                     count(*) FILTER (WHERE (c.relname::text, t.tgname::text, p.proname::text) IN (
                       ${PENDING_PUBLIC_TRIGGERS.map((row) => `('${row.table}', '${row.trigger}', '${row.functionName}')`).join(',\n                       ')}
                     ))::int AS pending_count
              FROM pg_trigger t
              JOIN pg_class c ON c.oid = t.tgrelid
              JOIN pg_namespace n ON n.oid = c.relnamespace
              JOIN pg_proc p ON p.oid = t.tgfoid
              WHERE n.nspname = 'public' AND NOT t.tgisinternal`;

/** The trigger count a database should have: SQL 209's three are expected once all three are there. */
export const evaluatePublicTriggerCount = ({ publicTriggers, pendingTriggers = 0 } = {}) => {
  const issues = [];
  const all = PENDING_PUBLIC_TRIGGERS.length;
  const expected = EXPECTED_PUBLIC_TRIGGERS + (pendingTriggers === all ? all : 0);
  if (publicTriggers !== expected) {
    issues.push(issue('trigger', 'error', `public trigger count ${publicTriggers} != expected ${expected}`));
  }
  if (pendingTriggers !== 0 && pendingTriggers !== all) {
    issues.push(issue('trigger', 'error', `SQL 209 public triggers ${pendingTriggers} of ${all} present`));
  }
  return issues;
};

export const evaluatePublicTriggerMembership = ({
  publicTriggers,
  inventory,
  truncated,
} = {}) => {
  const issues = [];
  if (!Array.isArray(inventory) || inventory.length === 0) return issues;
  const keys = new Set(inventory.map((row) => triggerKey(row)));
  for (const row of REQUIRED_PUBLIC_TRIGGERS) {
    if (!keys.has(triggerKey(row))) {
      issues.push(issue(
        'trigger',
        'error',
        `required public trigger ${row.table}.${row.trigger} is missing`,
      ));
    }
  }
  for (const row of SUPERSEDED_PUBLIC_TRIGGERS) {
    if (keys.has(triggerKey(row))) {
      issues.push(issue(
        'trigger',
        'error',
        `superseded public trigger ${row.table}.${row.trigger} is present`,
      ));
    }
  }
  if (
    truncated !== true
    && Number.isSafeInteger(publicTriggers)
    && publicTriggers >= 0
    && inventory.length !== publicTriggers
  ) {
    issues.push(issue(
      'trigger',
      'error',
      `public trigger inventory ${inventory.length} != count ${publicTriggers}`,
    ));
  }
  return issues;
};

const issue = (kind, severity, message, extra = {}) => ({
  kind,
  severity,
  message,
  ...extra,
});

const classifyQueryIssue = (error, extra = {}) => {
  const code = error?.code || '';
  const message = sanitizePublicError(error);
  if (code === '42501') return issue('permission', 'error', message, { code, ...extra });
  if (code === '42P01') return issue('missing_relation', 'error', message, { code, ...extra });
  if (code === '42883') return issue('function', 'error', message, { code, ...extra });
  if (code === '23503') return issue('missing_fk', 'error', message, { code, ...extra });
  return issue('query', 'error', message, { code, ...extra });
};

const quoteIdent = (name) => `"${String(name).replaceAll('"', '""')}"`;

const isExpectedAuthPermission = (error) => {
  const code = error?.code || '';
  const message = String(error?.message || '');
  return code === '42501' && /schema auth|function uid|function auth\.uid/i.test(message);
};

const withSavepoint = async (client, name, fn) => {
  await client.query(`SAVEPOINT ${name}`);
  try {
    const value = await fn();
    await client.query(`RELEASE SAVEPOINT ${name}`);
    return value;
  } catch (error) {
    try {
      await client.query(`ROLLBACK TO SAVEPOINT ${name}`);
    } catch {
      // keep the original error if rollback itself fails
    }
    throw error;
  }
};

export const validateReadonlyCoreTables = async ({
  loadCredentials = loadDatabaseCredentials,
  createClient = (config) => new Client(config),
} = {}) => {
  const result = {
    ok: false,
    readOnly: true,
    writesAttempted: false,
    currentDatabase: null,
    currentUser: null,
    transactionReadOnly: null,
    defaultTransactionReadOnly: null,
    connectedDatabase: null,
    secretDatabase: null,
    rlsMode: null,
    restoredTablesRlsEnabled: false,
    failClosedWithoutIdentity: false,
    tables: [],
    privileges: [],
    catalog: {},
    issues: [],
  };

  let client;
  try {
    const credentials = await loadCredentials();
    result.connectedDatabase = credentials.database || null;
    result.secretDatabase = credentials.secretDatabase || null;
    client = createClient(buildClientConfig(credentials, { queryTimeoutMillis: 10000 }));
    await client.connect();
    await client.query('BEGIN READ ONLY');

    const identity = (await client.query(IDENTITY_PROBE)).rows[0] || {};
    result.currentDatabase = identity.current_database || null;
    result.currentUser = identity.current_user || null;
    result.transactionReadOnly = identity.transaction_read_only || null;
    result.defaultTransactionReadOnly = identity.default_transaction_read_only || null;

    if (result.currentDatabase !== EXPECTED_DATABASE) {
      result.issues.push(issue(
        'wrong_database',
        'error',
        `connected to ${result.currentDatabase}, expected ${EXPECTED_DATABASE}`,
      ));
    }
    if (result.currentUser !== EXPECTED_APPLICATION_ROLE) {
      result.issues.push(issue(
        'permission',
        'error',
        `connected as ${result.currentUser}, expected ${EXPECTED_APPLICATION_ROLE}`,
      ));
    }

    for (const table of CORE_TABLES) {
      const expected = EXPECTED_ROW_COUNTS[table];
      const row = {
        table,
        present: false,
        rowCount: null,
        expectedCount: expected,
        countMatches: false,
        countMatchesRestore: false,
        failClosedWithoutIdentity: false,
        error: null,
      };
      try {
        const presentResult = await client.query(
          'SELECT to_regclass($1) AS regclass',
          [`public.${table}`],
        );
        row.present = Boolean(presentResult.rows[0]?.regclass);
        if (!row.present) {
          result.issues.push(issue('missing_relation', 'error', `public.${table} is missing`, { table }));
          result.tables.push(row);
          continue;
        }
        const countResult = await client.query(
          `SELECT count(*)::bigint AS row_count FROM public.${quoteIdent(table)}`,
        );
        row.rowCount = Number(countResult.rows[0]?.row_count ?? 0);
        row.countMatchesRestore = row.rowCount === expected;
        row.countMatches = row.countMatchesRestore;
      } catch (error) {
        row.error = sanitizePublicError(error);
        result.issues.push(classifyQueryIssue(error, { table }));
      }
      result.tables.push(row);
    }

    try {
      const privilegeResult = await client.query(
        `SELECT c.relname AS table_name,
                has_table_privilege(current_user, c.oid, 'SELECT') AS can_select,
                has_table_privilege(current_user, c.oid, 'INSERT') AS can_insert,
                has_table_privilege(current_user, c.oid, 'UPDATE') AS can_update,
                has_table_privilege(current_user, c.oid, 'DELETE') AS can_delete,
                c.relrowsecurity AS rls_enabled,
                c.relforcerowsecurity AS rls_forced
         FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = 'public'
           AND c.relkind = 'r'
           AND c.relname = ANY($1::text[])
         ORDER BY c.relname`,
        [CORE_TABLES],
      );
      result.privileges = privilegeResult.rows.map((row) => ({
        table: row.table_name,
        canSelect: row.can_select === true,
        canInsert: row.can_insert === true,
        canUpdate: row.can_update === true,
        canDelete: row.can_delete === true,
        rlsEnabled: row.rls_enabled === true,
        rlsForced: row.rls_forced === true,
      }));
      const enabledCount = result.privileges.filter((row) => row.rlsEnabled).length;
      result.rlsMode = enabledCount === 0
        ? 'off'
        : enabledCount === result.privileges.length
          ? 'on'
          : 'partial';
      result.restoredTablesRlsEnabled = result.rlsMode === 'on';
      result.failClosedWithoutIdentity = false;
      for (const row of result.privileges) {
        if (!row.canSelect) {
          result.issues.push(issue('permission', 'error', `SELECT denied on public.${row.table}`, { table: row.table }));
        }
        if (row.canInsert || row.canUpdate || row.canDelete) {
          result.issues.push(issue(
            'permission',
            row.rlsEnabled ? 'expected' : 'error',
            row.rlsEnabled
              ? `write privilege present on public.${row.table} under RLS`
              : `write privilege present on public.${row.table}`,
            { table: row.table, canInsert: row.canInsert, canUpdate: row.canUpdate, canDelete: row.canDelete },
          ));
        }
        if (row.rlsForced) {
          result.issues.push(issue(
            'permission',
            'error',
            `FORCE ROW LEVEL SECURITY is set on public.${row.table}`,
            { table: row.table },
          ));
        }
      }
      if (result.rlsMode === 'partial') {
        result.issues.push(issue(
          'permission',
          'error',
          `RLS enablement is incomplete on core tables (${enabledCount}/${result.privileges.length})`,
        ));
      }
      if (result.rlsMode === 'off') {
        for (const row of result.tables) {
          if (row.present && !row.countMatchesRestore) {
            result.issues.push(issue(
              'count_mismatch',
              'error',
              `public.${row.table} count ${row.rowCount} != expected ${row.expectedCount}`,
              { table: row.table, rowCount: row.rowCount, expectedCount: row.expectedCount },
            ));
          }
        }
      }
      if (result.rlsMode === 'on') {
        let failClosed = true;
        for (const row of result.tables) {
          if (!row.present) continue;
          if (row.rowCount === 0) {
            row.countMatches = true;
            row.failClosedWithoutIdentity = true;
            continue;
          }
          failClosed = false;
          row.countMatches = false;
          row.failClosedWithoutIdentity = false;
          result.issues.push(issue(
            'permission',
            'error',
            `public.${row.table} is visible to checksops without request.app_user_id after RLS (${row.rowCount} rows)`,
            { table: row.table, rowCount: row.rowCount, expectedCount: row.expectedCount },
          ));
        }
        result.failClosedWithoutIdentity = failClosed;
        if (failClosed) {
          result.issues.push(issue(
            'permission',
            'expected',
            'Application role without identity sees 0 core-table rows (global RLS fail-closed). Restore counts are reconciled as table owner, not here.',
          ));
        }
      }
    } catch (error) {
      result.issues.push(classifyQueryIssue(error, { probe: 'privileges' }));
    }

    const catalog = {
      sentinelPresent: null,
      schemaUsage: {},
      authUsersPresent: null,
      restoredAuthUsersForeignKeys: null,
      skippedAuthUsersForeignKeysExpected: EXPECTED_SKIPPED_AUTH_USERS_FKS,
      publicTriggers: null,
      publicTriggerInventory: [],
      publicTriggerInventoryTruncated: false,
      publicFunctions: null,
      supabaseAuthUidFunctions: null,
      supabaseNetFunctions: null,
      supabaseCronFunctions: null,
      supabaseVaultFunctions: null,
      supabasePgmqFunctions: null,
      canExecuteAuthUid: null,
      authUidResult: null,
    };

    const catalogProbes = [
      {
        key: 'sentinel',
        sql: "SELECT to_regclass('public._checksops_restore_complete') IS NOT NULL AS present",
        apply: (row) => {
          catalog.sentinelPresent = row.present === true;
          if (!catalog.sentinelPresent) {
            result.issues.push(issue('missing_relation', 'error', 'restore sentinel public._checksops_restore_complete is missing'));
          }
        },
      },
      {
        key: 'schema_usage',
        sql: `SELECT nspname AS schema_name,
                     has_schema_privilege(current_user, n.oid, 'USAGE') AS can_usage
              FROM pg_namespace n
              WHERE nspname IN ('public', 'auth', 'storage', 'extensions')
              ORDER BY nspname`,
        applyMany: (rows) => {
          catalog.schemaUsage = Object.fromEntries(rows.map((row) => [row.schema_name, row.can_usage === true]));
          if (catalog.schemaUsage.public !== true) {
            result.issues.push(issue('permission', 'error', 'USAGE denied on schema public'));
          }
          if (catalog.schemaUsage.auth) {
            result.issues.push(issue(
              'permission',
              'expected',
              'USAGE granted on schema auth for the identity-phase auth.uid() shim; auth.users remains unrestored',
            ));
          } else {
            result.issues.push(issue(
              'permission',
              'expected',
              'USAGE denied on schema auth (Auth/Cognito is not in this phase; least-privilege)',
            ));
          }
          if (catalog.schemaUsage.storage) {
            result.issues.push(issue('permission', 'error', 'USAGE unexpectedly granted on schema storage'));
          }
        },
      },
      {
        key: 'auth_users',
        sql: `SELECT EXISTS (
                SELECT 1
                FROM pg_class c
                JOIN pg_namespace n ON n.oid = c.relnamespace
                WHERE n.nspname = 'auth' AND c.relname = 'users' AND c.relkind = 'r'
              ) AS present`,
        apply: (row) => {
          catalog.authUsersPresent = row.present === true;
          if (!catalog.authUsersPresent) {
            result.issues.push(issue(
              'supabase_dependency',
              'expected',
              'auth.users stub is missing (Auth/Cognito not in this phase)',
            ));
          }
        },
      },
      {
        key: 'auth_users_fks',
        sql: `SELECT count(*)::int AS fk_count
              FROM pg_constraint con
              JOIN pg_class ref ON ref.oid = con.confrelid
              JOIN pg_namespace n ON n.oid = ref.relnamespace
              WHERE con.contype = 'f'
                AND n.nspname = 'auth'
                AND ref.relname = 'users'`,
        apply: (row) => {
          catalog.restoredAuthUsersForeignKeys = Number(row.fk_count || 0);
          if (catalog.restoredAuthUsersForeignKeys === 0) {
            result.issues.push(issue(
              'missing_fk',
              'expected',
              `${EXPECTED_SKIPPED_AUTH_USERS_FKS} public FKs to auth.users were skipped on restore and remain absent`,
              { restored: 0, skipped: EXPECTED_SKIPPED_AUTH_USERS_FKS },
            ));
          } else if (catalog.restoredAuthUsersForeignKeys !== EXPECTED_SKIPPED_AUTH_USERS_FKS) {
            result.issues.push(issue(
              'missing_fk',
              'error',
              `unexpected auth.users FK count ${catalog.restoredAuthUsersForeignKeys}`,
              { restored: catalog.restoredAuthUsersForeignKeys, skipped: EXPECTED_SKIPPED_AUTH_USERS_FKS },
            ));
          }
        },
      },
      {
        key: 'triggers',
        sql: PUBLIC_TRIGGER_COUNT_SQL,
        apply: (row) => {
          catalog.publicTriggers = Number(row.trigger_count || 0);
          result.issues.push(...evaluatePublicTriggerCount({
            publicTriggers: catalog.publicTriggers,
            pendingTriggers: Number(row.pending_count || 0),
          }));
        },
      },
      {
        key: 'trigger_inventory',
        sql: PUBLIC_TRIGGER_INVENTORY_SQL,
        applyMany: (rows) => {
          const projected = projectPublicTriggerInventory(rows);
          catalog.publicTriggerInventory = projected.inventory;
          catalog.publicTriggerInventoryTruncated = projected.truncated;
          for (const item of evaluatePublicTriggerMembership({
            publicTriggers: catalog.publicTriggers,
            inventory: projected.inventory,
            truncated: projected.truncated,
          })) {
            result.issues.push(item);
          }
        },
      },
      {
        key: 'functions',
        sql: `SELECT
                count(*) FILTER (WHERE p.prokind IN ('f', 'p'))::int AS function_count,
                count(*) FILTER (WHERE p.prosrc ILIKE '%auth.uid%')::int AS auth_uid_functions,
                count(*) FILTER (WHERE p.prosrc ~* 'net\\.')::int AS net_functions,
                count(*) FILTER (WHERE p.prosrc ~* 'cron\\.')::int AS cron_functions,
                count(*) FILTER (WHERE p.prosrc ~* 'vault\\.|decrypted_secrets')::int AS vault_functions,
                count(*) FILTER (WHERE p.prosrc ~* 'pgmq\\.')::int AS pgmq_functions
              FROM pg_proc p
              JOIN pg_namespace n ON n.oid = p.pronamespace
              WHERE n.nspname = 'public'`,
        apply: (row) => {
          catalog.publicFunctions = Number(row.function_count || 0);
          catalog.supabaseAuthUidFunctions = Number(row.auth_uid_functions || 0);
          catalog.supabaseNetFunctions = Number(row.net_functions || 0);
          catalog.supabaseCronFunctions = Number(row.cron_functions || 0);
          catalog.supabaseVaultFunctions = Number(row.vault_functions || 0);
          catalog.supabasePgmqFunctions = Number(row.pgmq_functions || 0);
          if (catalog.supabaseNetFunctions || catalog.supabaseCronFunctions || catalog.supabaseVaultFunctions || catalog.supabasePgmqFunctions) {
            result.issues.push(issue(
              'supabase_dependency',
              'expected',
              'public function bodies still reference net/cron/vault/pgmq; EXECUTE was not granted to checksops',
              {
                net: catalog.supabaseNetFunctions,
                cron: catalog.supabaseCronFunctions,
                vault: catalog.supabaseVaultFunctions,
                pgmq: catalog.supabasePgmqFunctions,
              },
            ));
          }
          if (catalog.supabaseAuthUidFunctions) {
            result.issues.push(issue(
              'supabase_dependency',
              'expected',
              `${catalog.supabaseAuthUidFunctions} public functions reference auth.uid(); Auth/Cognito is not in this phase`,
            ));
          }
        },
      },
      {
        key: 'auth_uid_privilege',
        sql: "SELECT has_function_privilege(current_user, 'auth.uid()', 'EXECUTE') AS can_execute",
        apply: (row) => {
          catalog.canExecuteAuthUid = row.can_execute === true;
          if (!catalog.canExecuteAuthUid) {
            result.issues.push(issue(
              'function',
              'expected',
              'checksops cannot EXECUTE auth.uid(); least-privilege grants omitted function EXECUTE',
            ));
          }
        },
      },
    ];

    for (const probe of catalogProbes) {
      try {
        const queryResult = await withSavepoint(client, `p_${probe.key}`, () => client.query(probe.sql));
        if (probe.applyMany) probe.applyMany(queryResult.rows);
        else probe.apply(queryResult.rows[0] || {});
      } catch (error) {
        const classified = classifyQueryIssue(error, { probe: probe.key });
        if (isExpectedAuthPermission(error) || (probe.key === 'auth_uid_privilege' && error?.code === '42501')) {
          classified.severity = 'expected';
          classified.kind = probe.key.includes('auth') ? 'supabase_dependency' : classified.kind;
        }
        if (probe.key === 'auth_users_fks' && (error?.code === '42P01' || /does not exist/i.test(String(error?.message || '')))) {
          classified.kind = 'missing_fk';
          classified.severity = 'expected';
        }
        result.issues.push(classified);
      }
    }

    try {
      const uidResult = await withSavepoint(client, 'p_auth_uid', () => client.query('SELECT auth.uid() AS auth_uid'));
      catalog.authUidResult = uidResult.rows[0]?.auth_uid ?? null;
    } catch (error) {
      catalog.authUidResult = null;
      result.issues.push(issue(
        isExpectedAuthPermission(error) ? 'supabase_dependency' : 'function',
        error?.code === '42501' ? 'expected' : 'error',
        sanitizePublicError(error),
        { code: error?.code || '', probe: 'auth.uid()' },
      ));
    }

    result.catalog = catalog;
    if (String(process.env.CHECKSOPS_ENV || '').toLowerCase() !== 'production') {
      try {
        result.inspect = await inspectPinnedSqlObjects(client);
      } catch {
        result.inspect = emptyFunctionDefInspect();
      }
    }
    try {
      const roles = (await client.query(`SELECT rolname, rolsuper, rolbypassrls
        FROM pg_roles
        WHERE rolname IN ('checksops', 'checksops_admin', 'postgres', 'rdsadmin')
        ORDER BY rolname`)).rows;
      const tables = (await client.query(`SELECT c.relname AS table,
        pg_get_userbyid(c.relowner) AS owner,
        c.relrowsecurity AS rls_enabled,
        c.relforcerowsecurity AS rls_forced,
        EXISTS (
          SELECT 1 FROM information_schema.columns col
          WHERE col.table_schema = 'public'
            AND col.table_name = c.relname
            AND col.column_name = ANY($1::text[])
        ) AS has_tenant_column
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relkind = 'r'
        ORDER BY c.relname`, [TENANT_COLUMNS])).rows;
      const policies = (await client.query(`SELECT tablename, cmd, count(*)::int AS n
        FROM pg_policies WHERE schemaname = 'public'
        GROUP BY tablename, cmd ORDER BY tablename, cmd`)).rows;
      const summary = summarizeRlsMatrix(tables, policies);
      result.rlsAudit = {
        roles: roles.map((row) => ({
          rolname: row.rolname,
          rolsuper: row.rolsuper === true,
          rolbypassrls: row.rolbypassrls === true,
        })),
        force: evaluateForceRls({ roles, tables }),
        summary: {
          tableCount: summary.tableCount,
          rlsEnabled: summary.rlsEnabled,
          rlsForced: summary.rlsForced,
          tenantSensitive: summary.tenantSensitive,
          missingRls: summary.missingRls,
          missingSelect: summary.missingSelect,
          unforcedEnabled: summary.unforcedEnabled,
        },
        matrix: summary.matrix,
      };
    } catch (error) {
      result.rlsAudit = { error: sanitizePublicError(error) };
    }
    result.ok = result.issues.every((item) => item.severity !== 'error')
      && result.tables.length === CORE_TABLES.length
      && result.tables.every((row) => row.present && row.countMatches && !row.error);
    return result;
  } catch (error) {
    const classified = classifyDbError(error, error.stage);
    result.issues.push(issue(classified.stage || 'query', 'error', classified.message));
    result.ok = false;
    return result;
  } finally {
    if (client) {
      try {
        await client.query('ROLLBACK');
      } catch {
        // ignore if no transaction is open
      }
      try {
        await client.end();
      } catch {
        // ignore disconnect errors
      }
    }
  }
};
