/**
 * Inventory of provider-dependent Edge Functions and related payment routes.
 * Classes:
 * 1 read/status-only
 * 2 identity/KYC/KYB setup
 * 3 bank/account connection
 * 4 webhook ingestion
 * 5 deposit submission
 * 6 money movement
 * 7 disbursement
 * 8 provider configuration/admin
 * 9 notification side effect
 */

export const OP_CLASS = {
  READ_STATUS: 1,
  IDENTITY_KYC: 2,
  BANK_CONNECTION: 3,
  WEBHOOK: 4,
  DEPOSIT: 5,
  MONEY_MOVEMENT: 6,
  DISBURSEMENT: 7,
  CONFIG_ADMIN: 8,
  NOTIFICATION: 9,
};

const fn = (name, provider, opClass, aws, notes) => ({
  name,
  provider,
  class: opClass,
  aws,
  notes,
});

export const PROVIDER_FUNCTIONS = [
  fn('moov-account-create', 'moov', OP_CLASS.IDENTITY_KYC, 'sandbox_parity', 'Creates a real Moov account. Execution left disabled.'),
  fn('moov-account-discover', 'moov', OP_CLASS.READ_STATUS, 'sandbox_parity', 'Hits Moov to discover accounts. Live reads stay off.'),
  fn('moov-account-onboard', 'moov', OP_CLASS.IDENTITY_KYC, 'sandbox_parity', 'Creates/changes Moov account + capabilities.'),
  fn('moov-account-files', 'moov', OP_CLASS.IDENTITY_KYC, 'sandbox_parity', 'Lists/uploads KYC files at Moov.'),
  fn('moov-account-file-upload', 'moov', OP_CLASS.IDENTITY_KYC, 'sandbox_parity', 'Uploads KYC documents to Moov.'),
  fn('moov-account-file-view', 'moov', OP_CLASS.READ_STATUS, 'sandbox_parity', 'Fetches KYC file bytes from Moov.'),
  fn('moov-onboarding-link', 'moov', OP_CLASS.IDENTITY_KYC, 'sandbox_parity', 'Creates hosted onboarding session.'),
  fn('moov-onboarding-get', 'moov', OP_CLASS.READ_STATUS, 'sandbox_parity', 'Compliance & Docs masked status from ChecksOps (SQL 91). Members and platform owner read.'),
  fn('moov-onboarding-save', 'moov', OP_CLASS.IDENTITY_KYC, 'sandbox_parity', 'Saves business profile + representatives in ChecksOps (EIN encrypted, SSN last four only), then syncs Moov idempotently.'),
  fn('moov-ein-reveal', 'moov', OP_CLASS.IDENTITY_KYC, 'sandbox_parity', 'Members of the tenant only (not the platform owner). Audit-logged EIN decrypt.'),
  fn('moov-checkalt-bank-reveal', 'moov', OP_CLASS.IDENTITY_KYC, 'sandbox_parity', 'Platform owner only, with a fresh single-use authenticator step-up (platform.checkalt_bank_reveal). Audit-logged decrypt of the EIN and full bank account and routing numbers for the CheckAlt form.'),
  fn('moov-document-upload-url', 'moov', OP_CLASS.IDENTITY_KYC, 'sandbox_parity', 'Presigned SSE-KMS S3 PUT for a compliance document.'),
  fn('moov-document-finalize', 'moov', OP_CLASS.IDENTITY_KYC, 'sandbox_parity', 'Verifies the stored document and sends it to Moov files (multipart).'),
  fn('moov-document-view', 'moov', OP_CLASS.READ_STATUS, 'sandbox_parity', 'Short-lived presigned GET for a stored compliance document.'),
  fn('moov-readiness', 'moov', OP_CLASS.READ_STATUS, 'sandbox_parity', 'Live GET /accounts/{id} + capabilities + banks + fee-plans. Sandbox credentials only.'),
  fn('moov-fee-plan-agreement', 'moov', OP_CLASS.CONFIG_ADMIN, 'sandbox_parity', 'Platform owner only, per tenant. action status (read-only: fee plans available to the tenant account and its agreements) or create (POST /accounts/{id}/fee-plan-agreements for plan_id with terms_acknowledged, then fee_plan_code / fee_plan_status and an audit row). No money moves.'),
  fn('moov-selftest', 'moov', OP_CLASS.CONFIG_ADMIN, 'sandbox_parity', 'Calls Moov with sandbox platform credentials.'),
  fn('moov-sync', 'moov', OP_CLASS.IDENTITY_KYC, 'sandbox_parity', 'Pulls Moov state and writes sandbox payment_provider_accounts.'),
  fn('moov-wallet-sync', 'moov', OP_CLASS.MONEY_MOVEMENT, 'sandbox_parity', 'syncWallet port: provisions/refreshes payment_wallets + ledger.'),
  fn('moov-wallet-fund', 'moov', OP_CLASS.MONEY_MOVEMENT, 'sandbox_parity', 'Creates a real funding transfer.'),
  fn('moov-wallet-withdraw', 'moov', OP_CLASS.MONEY_MOVEMENT, 'sandbox_parity', 'Transfer to bank: tenant operating wallet → its own settlement bank (same-day ACH). Production handler only.'),
  fn('moov-bank-account-add', 'moov', OP_CLASS.BANK_CONNECTION, 'sandbox_parity', 'Adds a bank account at Moov.'),
  fn('moov-bank-account-remove', 'moov', OP_CLASS.BANK_CONNECTION, 'sandbox_parity', 'Removes one of the tenant\'s own unverified settlement banks at Moov and marks it disconnected. Never a verified bank. Two-factor step-up.'),
  fn('moov-bank-link-token', 'moov', OP_CLASS.BANK_CONNECTION, 'sandbox_parity', 'Creates a bank-link token.'),
  fn('moov-micro-deposit-initiate', 'moov', OP_CLASS.BANK_CONNECTION, 'sandbox_parity', 'Initiates micro-deposits (money movement).'),
  fn('moov-micro-deposit-confirm', 'moov', OP_CLASS.BANK_CONNECTION, 'sandbox_parity', 'Confirms micro-deposits.'),
  fn('moov-platform-bank', 'moov', OP_CLASS.CONFIG_ADMIN, 'sandbox_parity', 'Platform treasury bank admin.'),
  fn('moov-tos-token', 'moov', OP_CLASS.IDENTITY_KYC, 'sandbox_parity', 'Creates Platform Agreement / TOS token at Moov.'),
  fn('moov-tos-accept', 'moov', OP_CLASS.IDENTITY_KYC, 'sandbox_parity', 'Records TOS acceptance at Moov.'),
  fn('moov-underwriting', 'moov', OP_CLASS.IDENTITY_KYC, 'sandbox_parity', 'Submits underwriting answers.'),
  fn('moov-recipient-create', 'moov', OP_CLASS.IDENTITY_KYC, 'sandbox_parity', 'Payee (SQL 113, providers/payees): tenant member creates the payee Moov account (transfers), then aws_payee_create, then emails the setup link. Production only with AWS_MOOV_PAYEES_PRODUCTION_ENABLED.'),
  fn('moov-recipient-session', 'moov', OP_CLASS.IDENTITY_KYC, 'sandbox_parity', 'Payee public (link token, no login): payer + safe setup state + live requirements.'),
  fn('moov-recipient-tos-accept', 'moov', OP_CLASS.IDENTITY_KYC, 'sandbox_parity', 'Payee public: server-minted terms token with the payee IP and user agent.'),
  fn('moov-recipient-kyc-update', 'moov', OP_CLASS.IDENTITY_KYC, 'sandbox_parity', 'Payee public: KYC (individual) or KYB + representatives (business); SSN/EIN to Moov only.'),
  fn('moov-recipient-bank-add', 'moov', OP_CLASS.BANK_CONNECTION, 'sandbox_parity', 'Payee public: adds the payee bank; only bank name and last four kept.'),
  fn('moov-recipient-bank-verify', 'moov', OP_CLASS.BANK_CONNECTION, 'sandbox_parity', 'Payee public: instant micro-deposit initiate / confirm. Not a transfer.'),
  fn('moov-recipient-disconnect', 'moov', OP_CLASS.IDENTITY_KYC, 'sandbox_parity', 'Payee: tenant member disconnects (aws_payee_disconnect), then best-effort at Moov.'),
  fn('moov-recipient-link-resend', 'moov', OP_CLASS.NOTIFICATION, 'sandbox_parity', 'Payee: tenant member reissues the setup link (aws_payee_reissue_link) and emails it.'),
  fn('moov-transfer-create', 'moov', OP_CLASS.MONEY_MOVEMENT, 'sandbox_parity', 'Creates ACH/RTP/wallet transfer.'),
  fn('moov-transfer-status', 'moov', OP_CLASS.READ_STATUS, 'sandbox_parity', 'Live GET facilitator transfer + payment_transfers write-back for sandbox rows.'),
  fn('moov-transfer-group-create', 'moov', OP_CLASS.MONEY_MOVEMENT, 'sandbox_parity', 'Creates grouped transfers.'),
  fn('moov-disburse', 'moov', OP_CLASS.DISBURSEMENT, 'sandbox_parity', 'Executes disbursement splits.'),
  fn('moov-tenant-fee-charge', 'moov', OP_CLASS.MONEY_MOVEMENT, 'sandbox_parity', 'Retired: answers 410 use_tenant_billing_pull (tenant fees go through tenant-billing-admin preview + pull).'),
  fn('moov-fee-schedule-upsert', 'moov', OP_CLASS.CONFIG_ADMIN, 'sandbox_parity', 'Mutates fee schedules.'),
  fn('moov-fee-schedule-cancel', 'moov', OP_CLASS.CONFIG_ADMIN, 'sandbox_parity', 'Cancels fee schedules.'),
  fn('moov-fee-rollup', 'moov', OP_CLASS.CONFIG_ADMIN, 'sandbox_parity', 'Fee reporting against provider state.'),
  fn('moov-sweep-config', 'moov', OP_CLASS.CONFIG_ADMIN, 'sandbox_parity', 'Configures sweeps.'),
  fn('moov-invoice', 'moov', OP_CLASS.NOTIFICATION, 'sandbox_parity', 'Invoice generation / send.'),
  fn('moov-bulk-import-preview', 'moov', OP_CLASS.CONFIG_ADMIN, 'sandbox_parity', 'Bulk import preview; may call Moov.'),
  fn('moov-webhook', 'moov', OP_CLASS.WEBHOOK, 'webhook', 'AWS POST /webhooks/moov. Dry-run default.'),

  fn('checkalt-submit-deposit', 'checkalt', OP_CLASS.DEPOSIT, 'sandbox_parity', 'UAT: isolated sandbox rows. Production (dark): checkalt_deposits writer + durable idempotency before FinCapture HTTP. Unreachable while money holds remain on.'),
  fn('checkalt-approve-deposit', 'checkalt', OP_CLASS.DEPOSIT, 'sandbox_parity', 'POST /fincapture/deposit/approve action 1/2 after a status refresh. Production (dark): refreshes checkalt_deposits first; posts approve only if still pending_approval. Unreachable while money holds remain on.'),
  fn('checkalt-poll-status', 'checkalt', OP_CLASS.READ_STATUS, 'sandbox_parity', 'Status-read only when AWS_CHECKALT_STATUS_RECONCILE_ENABLED=true: item/history lookup + persist of reconciliation fields. Independent of money-movement holds. Never process/approve/INSERT.'),
  fn('checkalt-deposit-history', 'checkalt', OP_CLASS.READ_STATUS, 'sandbox_parity', 'Live POST /fincapture/deposit/history with UAT ssoKey.'),
  fn('checkalt-account-status', 'checkalt', OP_CLASS.READ_STATUS, 'sandbox_parity', 'Live getUserAccountInformation for isolated UAT depositor.'),
  fn('checkalt-test-connection', 'checkalt', OP_CLASS.CONFIG_ADMIN, 'sandbox_parity', 'POST /public/fincapture/authenticate { userName, password }.'),
  fn('checkalt-register-account', 'checkalt', OP_CLASS.BANK_CONNECTION, 'sandbox_parity', 'Platform owner. Production: live /fincapture/useraccount/register, then SQL 81 writes checkalt_tenant_accounts (account number last four only in responses). Staging: UAT depositor in aws_provider_sandbox_objects, never production rows. action set_business_unit saves bus_unit_id / bus_unit_name (SQL 179 setter in production, the UAT row in staging); no provider call. action set_fi_key saves the tenant\'s own FI key to Secrets Manager (checksops/<env>/checkalt-tenant-fi-key/<tenant_id>) with a fresh authenticator code; never the database, no provider call.'),
  fn('checkalt-verify-account', 'checkalt', OP_CLASS.BANK_CONNECTION, 'sandbox_parity', 'Platform owner. action status (stored registration, no provider call), user (getUserAccountInformation) or account (getDepositAccountInformation) with the tenant sso_user_id, never the API login. Live answer shown masked; nothing persisted. status also returns bus_unit_id / bus_unit_name once SQL 179 is live.'),
  fn('checkalt-prepare-image', 'checkalt', OP_CLASS.DEPOSIT, 'sandbox_parity', 'Fast-path prepared_path when source is under 450KB. ImageScript re-encode not ported.'),

  fn('initiate-wallet-funding', 'moov', OP_CLASS.MONEY_MOVEMENT, 'sandbox_parity', 'Queues/creates wallet funding.'),
  fn('cancel-wallet-funding', 'moov', OP_CLASS.MONEY_MOVEMENT, 'sandbox_parity', 'Cancels funding; provider-adjacent.'),
  fn('calculate-payment-funding', 'moov', OP_CLASS.MONEY_MOVEMENT, 'sandbox_parity', 'Funding plan used immediately before execution.'),
  fn('process-funded-payment', 'moov', OP_CLASS.MONEY_MOVEMENT, 'sandbox_parity', 'Executes a funded payment.'),
  fn('wallet-fund-on-clear', 'moov', OP_CLASS.MONEY_MOVEMENT, 'sandbox_parity', 'Auto-fund after check clear.'),
  fn('platform-treasury', 'moov', OP_CLASS.CONFIG_ADMIN, 'sandbox_parity', 'Platform treasury operations.'),
  fn('homeowner-deductible-pay', 'moov', OP_CLASS.MONEY_MOVEMENT, 'sandbox_parity', 'Charges a homeowner deductible.'),
  fn('homeowner-bank-link-send', 'moov', OP_CLASS.NOTIFICATION, 'sandbox_parity', 'Payee create for a homeowner (individual, relationship homeowner): same as moov-recipient-create, emails the /pay-setup/:token link.'),
  fn('stakeholder-resend-verification', 'moov', OP_CLASS.NOTIFICATION, 'sandbox_parity', 'Resends stakeholder KYC/verification email.'),
  fn('public-invoice', 'moov', OP_CLASS.NOTIFICATION, 'sandbox_parity', 'Public invoice fetch/pay.'),
];

export const FUNCTION_BY_NAME = Object.fromEntries(PROVIDER_FUNCTIONS.map((item) => [item.name, item]));

export const dbStatusFunctions = () => PROVIDER_FUNCTIONS.filter((item) => item.aws === 'db_status').map((item) => item.name);

export const webhookFunctions = () => PROVIDER_FUNCTIONS.filter((item) => item.aws === 'webhook').map((item) => item.name);

export const classifyFunction = (name) => FUNCTION_BY_NAME[name] || null;
