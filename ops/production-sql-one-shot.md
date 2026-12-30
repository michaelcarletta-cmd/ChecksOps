# Production SQL one-shot

`scripts/deployment-guard/production-sql-one-shot.mjs` runs one production SQL migration
on the SQL53 runner (`i-0c35557c4e5385406`) as **one** invocation. It replaces the
hand-written SSM scripts used for SQL 77–80 (see `ops/production-sql-77-79-apply.md` and
`ops/production-sql-80-apply.md`). It does not weaken any guard. It only orchestrates
the existing per-migration tools as child processes, and those tools stay the only code
that connects to the database:

| `--migration` | tool it runs |
|---|---|
| `sql29` | `scripts/deployment-guard/sql29-mortgage-ops-library-parity-production-apply.mjs` (`ops/production-sql-29-30-apply.md`; before SQL 90 and SQL 94: the tool refuses with `sql90_not_applied` once SQL 90 is in place, and the one-shot also requires the inspect's `sql90_applied` to be `false`) |
| `sql30` | `scripts/deployment-guard/sql30-tenant-documents-doc-type-production-apply.mjs` (same runbook; before SQL 90, a SQL 90 predecessor, and before SQL 94, whose CHECK it refuses; independent of SQL 29, release order runs SQL 29 first) |
| `sql71` | `scripts/deployment-guard/sql71-review-amount-production-apply.mjs` (`ops/production-sql-71-apply.md`) |
| `sql77`, `sql78`, `sql79` | `scripts/deployment-guard/sql-member-stakeholder-production-apply.mjs --migration <key>` |
| `sql80` | `scripts/deployment-guard/sql80-checkalt-production-apply.mjs` |
| `sql81` | `scripts/deployment-guard/sql81-checkalt-production-apply.mjs` (`ops/production-sql-81-apply.md`) |
| `sql82` | `scripts/deployment-guard/sql82-homeowner-ledger-production-apply.mjs` (`ops/production-sql-82-83-apply.md`) |
| `sql83` | `scripts/deployment-guard/sql83-homeowner-signing-production-apply.mjs` (`ops/production-sql-82-83-apply.md`) |
| `sql84` | `scripts/deployment-guard/sql84-mortgage-return-to-queue-production-apply.mjs` (`ops/production-sql-84-86-apply.md`) |
| `sql85` | `scripts/deployment-guard/sql85-mortgage-compensation-adjust-production-apply.mjs` (`ops/production-sql-84-86-apply.md`) |
| `sql86` | `scripts/deployment-guard/sql86-mortgage-compensation-owner-only-production-apply.mjs` (`ops/production-sql-84-86-apply.md`) |
| `sql87` | `scripts/deployment-guard/sql87-resolve-check-case-tenant-scope-production-apply.mjs` (`ops/production-sql-87-apply.md`) |
| `sql88` | `scripts/deployment-guard/sql88-claim-id-assign-case-tenant-scope-production-apply.mjs` (`ops/production-sql-88-apply.md`) |
| `sql89` | `scripts/deployment-guard/sql89-check-intake-column-update-production-apply.mjs` (`ops/production-sql-89-apply.md`) |
| `sql90` … `sql97` | `scripts/deployment-guard/sql90-users-only-tenant-roles-production-apply.mjs`, `sql91-moov-onboarding-…`, `sql92-signature-request-check-files-link-grant-…`, `sql93-tenant-company-info-…`, `sql94-document-library-restore-…`, `sql95-remove-freedom-claims-bridge-…`, `sql96-platform-owner-tenant-pricing-…`, `sql97-financial-stepup-log-server-writer-production-apply.mjs` (`ops/production-sql-90-97-apply.md`, which also gives their order) |
| `sql98` … `sql100` | `scripts/deployment-guard/sql98-tenant-fee-collection-production-apply.mjs`, `sql99-mortgage-desk-completion-messages-…`, `sql100-mortgage-desk-live-access-production-apply.mjs` (same runbook; SQL 100 is a strict no-op on production and its tool never runs the file there, so its pin never becomes executable and the one-shot refuses it) |
| `sql101` | `scripts/deployment-guard/sql101-invite-identity-insert-order-production-apply.mjs` (same runbook; after SQL 90, before `tenant-admin.mjs`) |
| `sql102` | `scripts/deployment-guard/sql102-platform-owner-tenant-profile-production-apply.mjs` (same runbook; after SQL 98, before `tenant-billing-handlers.mjs`) |
| `sql103` | `scripts/deployment-guard/sql103-share-library-trigger-acl-production-apply.mjs` (`ops/production-sql-103-apply.md`; immediately before SQL 29, `runs_before: ['sql29']`: SQL 29's guard refuses the trigger function's live `checksops` EXECUTE until SQL 103 ran; no predecessor, already in place after SQL 29) |
| `sql104` | `scripts/deployment-guard/sql104-payment-idempotency-keys-grant-production-apply.mjs` (`ops/production-sql-104-apply.md`; any time after SQL 91: the `payment_idempotency_keys` table grant SQL 91 omitted, #1062) |
| `sql105` | `scripts/deployment-guard/sql105-onboarding-payment-table-grants-production-apply.mjs` (`ops/production-sql-105-apply.md`; any time after SQL 91: the table grants SQL 91 omitted on `payment_provider_accounts`, `payment_provider_methods`, `payment_method_verifications` and `payment_event_log`) |
| `sql106` | `scripts/deployment-guard/sql106-financial-stepup-log-append-only-production-apply.mjs` (`ops/production-sql-106-apply.md`; before SQL 97, `runs_before: ['sql97']`: SQL 97's runbook stops its apply unless its inspect's `other_write_grants` is `[]`, which SQL 106 makes it; no predecessor) |
| `sql108` | `scripts/deployment-guard/sql108-check-intake-items-funds-type-values-production-apply.mjs` (`ops/production-sql-108-apply.md`; `check_intake_items_funds_type_check` with the nine SPA funds_type values; no predecessor, no order) |
| `sql109` | `scripts/deployment-guard/sql109-moov-transfer-webhook-status-production-apply.mjs` (`ops/production-sql-109-apply.md`; any time after SQL 91: the SECURITY DEFINER Moov transfer webhook writer, status / ACH return / NOC of a funding or send leg) |
| `sql110` | `scripts/deployment-guard/sql110-homeowner-preclaim-links-production-apply.mjs` (`ops/production-sql-110-apply.md`; DELETE on `homeowner_ledger_tokens` for `checksops` and the SECURITY DEFINER public homeowner upload writer; no predecessor, no order) |
| `sql111` | `scripts/deployment-guard/sql111-tenant-referral-codes-production-apply.mjs` (`ops/production-sql-111-apply.md`; the five SECURITY DEFINER tenant referral code functions; no predecessor, no order) |
| `sql112` | `scripts/deployment-guard/sql112-moov-invoice-table-grants-production-apply.mjs` (`ops/production-sql-112-apply.md`; the table grants of `checksops` and `authenticated` on `moov_invoices` and `moov_invoice_customers`; no predecessor, no order) |
| `sql113` | `scripts/deployment-guard/sql113-payee-setup-production-apply.mjs` (`ops/production-sql-113-apply.md`; the payee state columns on `external_payment_recipients`, origin `provider_recipient`, SELECT on `external_payment_recipients` for `checksops` and `authenticated`, and the six SECURITY DEFINER payee functions; no predecessor, no order) |
| `sql114` | `scripts/deployment-guard/sql114-stakeholder-settings-update-grant-production-apply.mjs` (`ops/production-sql-114-apply.md`; UPDATE on `stakeholder_accounts` `is_active`, `is_primary`, `account_type`, `homeowner_name`, `homeowner_email` and `updated_at` for `checksops` and `authenticated`, column-scoped; no predecessor, no order) |
| `sql115` | `scripts/deployment-guard/sql115-provider-stakeholder-one-partner-payout-production-apply.mjs` (`ops/production-sql-115-apply.md`; `sync_provider_stakeholder_account(uuid)` keeps one active partner payout per tenant, EXECUTE owner only; no predecessor, no order) |
| `sql116` | `scripts/deployment-guard/sql116-moov-onboarding-profile-industry-production-apply.mjs` (`ops/production-sql-116-apply.md`; `moov_onboarding_profiles.industry text`, nullable, no default; after SQL 91, which it supersedes) |
| `sql117` | `scripts/deployment-guard/sql117-platform-owner-tenant-lifecycle-production-apply.mjs` (`ops/production-sql-117-apply.md`; `tenant_deactivations` and the platform-owner deactivate, reactivate, activity, delete-empty and deactivated-list functions; no predecessor; retired, never applied: SQL 118 replaces it) |
| `sql118` | `scripts/deployment-guard/sql118-platform-owner-tenant-lifecycle-production-apply.mjs` (`ops/production-sql-118-apply.md`; SQL 117 plus every non-owner grant on `tenant_deactivations` revoked: the table and the platform-owner deactivate, reactivate, activity, delete-empty and deactivated-list functions; no predecessor; supersedes the retired SQL 117) |
| `sql119` | `scripts/deployment-guard/sql119-provider-stakeholder-sync-acl-production-apply.mjs` (`ops/production-sql-119-apply.md`; EXECUTE on `sync_provider_stakeholder_account(uuid)` for its owner only (`PUBLIC`, `checksops` and, where they exist, `anon`, `authenticated` and `service_role` revoked); no predecessor; `runs_before` `sql115`) |
| `sql120` | `scripts/deployment-guard/sql120-usage-events-at-approval-and-send-production-apply.mjs` (`ops/production-sql-120-apply.md`; usage events at Check Alt approval and at send time: two triggers, five owner-only functions, the one-fee-per-leg unique index and a backfill from 2026-10-01; no predecessor) |
| `sql121` | `scripts/deployment-guard/sql121-cash-jobs-grants-production-apply.mjs` (`ops/production-sql-121-apply.md`; SELECT, INSERT, UPDATE, DELETE on `cash_jobs`, `cash_job_line_items` and `cash_job_attachments` for `checksops` and `authenticated`, `sync_cash_job_check_payment()` SECURITY DEFINER and owner-only, and the cash-job payment at Check Alt approval: one owner-only function and its trigger on `checkalt_deposits`; no predecessor) |
| `sql122` | `scripts/deployment-guard/sql122-mortgage-desk-return-to-tenant-production-apply.mjs` (`ops/production-sql-122-apply.md`; the Mortgage Desk returns its work to the tenant: `mortgage_handling_requests.return_emailed_at` and six SECURITY DEFINER functions, five with EXECUTE for `checksops` (Desk message, Desk document, shipping details, homeowner timeline row, "work returned" email claim) and the owner-only working-request check; no policy, table grant or trigger; no predecessor) |
| `sql123` | `scripts/deployment-guard/sql123-checkalt-deposit-check-status-production-apply.mjs` (`ops/production-sql-123-apply.md`; a Check Alt deposit approved or accepted moves its check to Deposited, rejected, error, duplicate or returned after approval moves it to Returned: two owner-only SECURITY DEFINER functions and one trigger on `checkalt_deposits` that fires before SQL 120's and SQL 121's, and a one-time move of checks already approved and billed; no predecessor) |
| `sql124` | `scripts/deployment-guard/sql124-mortgage-desk-signature-and-reads-production-apply.mjs` (`ops/production-sql-124-apply.md`; the Mortgage Desk sends a check's document for signature, reads the check's thread, files and signature requests, and posts homeowner timeline updates: eight SECURITY DEFINER functions, seven with EXECUTE for `checksops` (messages, check files, signature requests, the storage-read path check, the signature request create, its delivery record, the timeline row) and the owner-only readable-request check; no table, column, policy, table grant or trigger; no predecessor) |
| `sql125` | `scripts/deployment-guard/sql125-deposit-views-security-invoker-production-apply.mjs` (`ops/production-sql-125-apply.md`; security_invoker on the four Supabase-era deposit views `deposit_queue_scored`, `deposit_owner_performance`, `deposit_reminder_queue` and `deposit_aging_dashboard`: no definition, grant or function change) |
| `sql126` | `scripts/deployment-guard/sql126-definer-reads-caller-gates-production-apply.mjs` (`ops/production-sql-126-apply.md`; the thirteen Supabase-era SECURITY DEFINER reads check their caller themselves: owner-only, tenant, check and self gates, `get_stuck_checks` and `get_check_unread_counts` scoped to the caller; same signatures, EXECUTE for `checksops` and the owner) |
| `sql127` | `scripts/deployment-guard/sql127-homeowner-portal-signing-production-apply.mjs` (`ops/production-sql-127-apply.md`; homeowners sign their checks and documents from the claim portal: SQL 83's `aws_public_homeowner_ledger_endorse_capability` opens `pending` as well as `sent` insured endorsements, `aws_public_homeowner_pending_signatures` lists an open homeowner signer whose emailed link expired, and the new `aws_public_homeowner_document_portal_signer` returns the signer's existing token hash and renews its expiry; three SECURITY DEFINER functions, EXECUTE for `checksops` and the owner; no table, column, policy, table grant or trigger; no predecessor) |
| `sql128` | `scripts/deployment-guard/sql128-contractor-verification-from-compliance-production-apply.mjs` (`ops/production-sql-128-apply.md`; contractor verification reads the Compliance & Docs uploads: `contractor_verification_status` takes the W-9 and insurance from the contractor's tenants' `moov_compliance_documents` and `tenant_documents` instead of the dropped `contractor_documents`; EXECUTE for `checksops` and the owner; the orphan `_trg_recompute_contractor_tier_from_docs()` dropped) |
| `sql129` | `scripts/deployment-guard/sql129-financial-totp-rate-limit-code-check-production-apply.mjs` (`ops/production-sql-129-apply.md`; the financial TOTP rate limit accepts `code_check`, the action the API sends for every authenticator-code check since finding 7: `consume_financial_totp_rate_limit` keeps its body except the action allow-list; no grant change; retired, never applied: SQL 130 replaces it) |
| `sql130` | `scripts/deployment-guard/sql130-financial-totp-rate-limit-code-check-no-public-production-apply.mjs` (`ops/production-sql-130-apply.md`; SQL 129's `code_check` allow-list plus EXECUTE revoked from `PUBLIC` and granted to `checksops` on `consume_financial_totp_rate_limit` only: production (PUBLIC granted) and staging (no PUBLIC) reach the same state; supersedes SQL 129) |
| `sql131` | `scripts/deployment-guard/sql131-financial-totp-functions-no-public-production-apply.mjs` (`ops/production-sql-131-apply.md`; EXECUTE revoked from `PUBLIC` and granted to `checksops` on the four financial TOTP enrollment functions `financial_totp_upsert_enrollment`, `_get_enrollment`, `_mark_verified` and `_status`, which the API calls as `checksops`; bodies, owners and the fifth function (SQL 130) unchanged; predecessor `sql130`) |
| `sql132` | `scripts/deployment-guard/sql132-financial-totp-code-check-lockout-production-apply.mjs` (`ops/production-sql-132-apply.md`; the financial TOTP lockout: the new SECURITY DEFINER `financial_totp_count_code_check(uuid)` counts a code check before the API compares the code, locks the enrollment for 15 minutes at the tenth consecutive check without a success and refuses while locked; `financial_totp_mark_verified` clears both on a correct code; EXECUTE for `checksops` and the owner; predecessor SQL 130) |
| `sql133` | `scripts/deployment-guard/sql133-financial-totp-admin-reset-enrollment-production-apply.mjs` (`ops/production-sql-133-apply.md`; the teammate reset of a financial TOTP enrollment: the new SECURITY DEFINER `financial_totp_admin_reset_enrollment(uuid, uuid)` re-checks the API's gate in the database (the caller is `auth.uid()`, not the target, shares a tenant with the target, the target is not the platform owner) and deletes the target's `financial_totp_enrollments` row, `cleared false` when there is none; EXECUTE for `checksops` and the owner; no predecessor) |
| `sql134` | `scripts/deployment-guard/sql134-loss-draft-escrow-write-grants-production-apply.mjs` (`ops/production-sql-134-apply.md`; the Loss Draft escrow and draw records: column UPDATE (`total_escrowed`, `draw_amount_requested`, `draw_stage`, `draw_amount_released`, `holdback_amount`) on `loss_draft_tracking` and column INSERT (`loss_draft_id`, `draw_number`, `amount_requested`, `amount_released`, `release_date`, `released_at`, `status`, `notes`, `created_by`) on `loss_draft_releases`, for `checksops` and `authenticated`; no predecessor, no policy change) |
| `sql135` | `scripts/deployment-guard/sql135-check-create-insert-grant-production-apply.mjs` (`ops/production-sql-135-apply.md`; the check create: column INSERT on the twenty-four `check_intake_items` columns `handleCreateCheck` names (`id` … `amount`, `claim_id`, `cash_job_id`, `check_source`, `cash_job_payment_class`) for `checksops`, and the same columns' INSERT revoked from `authenticated`; no predecessor, no policy change) |
| `sql136` | `scripts/deployment-guard/sql136-money-write-restrictive-policies-production-apply.mjs` (`ops/production-sql-136-apply.md`; security audit 2026-10-29, finding 14, step 2 of 2: three RESTRICTIVE policies TO authenticated (INSERT, UPDATE, DELETE) on each of the 24 money tables, all calling the new SECURITY INVOKER `aws_money_write_allowed()` (`request.money_write`, `request.financial_execution`, SQL 91's onboarding and webhook GUCs); no predecessor; must not run before #1498's API is live in production) |
| `sql137` | `scripts/deployment-guard/sql137-platform-owner-identity-production-apply.mjs` (`ops/production-sql-137-apply.md`; security audit 2026-10-29, finding 15: `is_platform_owner()` decided by the caller's `identity_accounts` row only (status `active` or `isolated_test`, the platform-owner mailbox; the `profiles.email` branch removed), EXECUTE for `checksops`, `authenticated` and the owner, and UPDATE, DELETE and TRUNCATE on `identity_accounts` revoked from PUBLIC, `anon`, `authenticated` and `checksops`; no predecessor) |
| `sql138` | `scripts/deployment-guard/sql138-payee-setup-link-closed-after-verification-production-apply.mjs` (`ops/production-sql-138-apply.md`; the payee setup link: SQL 113's SECURITY DEFINER `aws_public_payee_record(text, text, jsonb)` replaced with the same signature, attributes and EXECUTE ACL (`checksops` and the owner); once the payee is verified every event returns `already_verified` and writes nothing, so a leaked link cannot swap a verified bank; predecessor and supersedes SQL 113) |
| `sql139` | `scripts/deployment-guard/sql139-tenant-billing-accounts-write-policy-reconcile-production-apply.mjs` (`ops/production-sql-139-apply.md`; the billing account write policy: `aws_write_tenant_billing_accounts` on `tenant_billing_accounts` replaced with the repository's SQL 24 policy, `FOR ALL TO authenticated USING / WITH CHECK (public.aws_can_write_tenant(tenant_id))`; refused unless the live-only `aws_write_tenant_billing_accounts_job` (`FOR ALL TO checksops`, `aws_monthly_billing_job()`) is intact; no predecessor; production unverified until a read-only inspect) |
| `sql140` | `scripts/deployment-guard/sql140-wallet-funding-settings-write-grants-production-apply.mjs` (`ops/production-sql-140-apply.md`; the WalletOps automatic funding save: column INSERT on the twelve `tenant_wallet_funding_settings` columns `save-tenant-wallet-funding-settings` inserts and column UPDATE on the twelve it updates, to `checksops`; the restored AWS databases gave `checksops` SELECT only, so the save was refused before row-level security; no predecessor; production unverified until a read-only inspect) |
| `sql141` | `scripts/deployment-guard/sql141-permanent-vendor-payees-production-apply.mjs` (`ops/production-sql-141-apply.md`; permanent vendors and vendor payees by Partner Code (owner decision 2026-11-03): the new `vendor_tenants` and `tenant_vendor_payees` (RLS on, one SELECT policy each to `authenticated`, SELECT only for `checksops` and `authenticated`) and three SECURITY DEFINER functions (`aws_vendor_payee_add`, `aws_vendor_payee_remove`, `aws_platform_owner_set_tenant_vendor`; EXECUTE `checksops` and the owner); no partnership, no shared record, nothing moves money; `public.tenants` unchanged; no predecessor; production unverified until a read-only inspect) |
| `sql142` | `scripts/deployment-guard/sql142-mortgage-companies-tenant-admin-write-production-apply.mjs` (`ops/production-sql-142-apply.md`; tenant admins may add and edit the shared mortgage company directory (owner decision 2026-11-04): two PERMISSIVE policies to `authenticated` on `public.mortgage_companies`, `aws_insert_mortgage_companies_tenant_admin` FOR INSERT and `aws_update_mortgage_companies_tenant_admin` FOR UPDATE, on `public.aws_is_tenant_manager_admin() AND is_active`; the platform-owner policy `aws_write_mortgage_companies` unchanged, so deactivating, reactivating and deleting stay platform-owner only; no predecessor; production unverified until a read-only inspect) |
| `sql143` | `scripts/deployment-guard/sql143-mortgage-companies-member-delete-unused-production-apply.mjs` (`ops/production-sql-143-apply.md`; any tenant member or active mortgage desk agent may add, edit and delete active mortgage companies, and a company is deleted only while unused (owner decisions 2026-11-05): `public.aws_can_edit_mortgage_company_directory()`, the in-use guard `public.aws_mortgage_company_in_use_guard()` and its BEFORE DELETE OR UPDATE OF id trigger (SQLSTATE `MC143`, for every caller), three PERMISSIVE policies to `authenticated` replacing SQL 142's two; the platform-owner policy `aws_write_mortgage_companies` unchanged; predecessor SQL 142, which it supersedes; production unverified until a read-only inspect) |
| `sql144` | `scripts/deployment-guard/sql144-tenant-incoming-transfers-production-apply.mjs` (`ops/production-sql-144-apply.md`; an organization reads the payments other organizations sent into its wallet (owner 2026-11-06): the new SECURITY DEFINER read `public.get_tenant_incoming_transfers(uuid)`, gate `aws_can_access_tenant`, send legs addressed to the organization with narrow columns, check context only for a check the sender shares with it; EXECUTE for `checksops` and the owner; no predecessor; production unverified until a read-only inspect) |
| `sql145` | `scripts/deployment-guard/sql145-platform-owner-billing-collection-leg-production-apply.mjs` (`ops/production-sql-145-apply.md`; the platform owner's fee collection records its `payment_transfers` leg (owner 2026-11-07, "build the fee leg fix"): the new SECURITY DEFINER writer `public.aws_platform_owner_insert_billing_collection_leg(...)`, platform owner (`is_platform_owner()`) on a server write path (`aws_money_write_allowed()`), only a tenant-collection-v2 leg of an existing obligation within its amount; EXECUTE for `checksops` and the owner; no predecessor (SQL 136's gate is a prerequisite); production unverified until a read-only inspect) |
| `sql146` | `scripts/deployment-guard/sql146-moov-status-catch-up-writes-production-apply.mjs` (`ops/production-sql-146-apply.md`; the Moov status catch-up locks its rows and writes a fee collection leg's Moov status (owner 2026-11-07, "build the catch-up update fix"): the new SECURITY DEFINER `public.aws_moov_catch_up_lock_rows(...)` (platform owner only) and `public.aws_moov_apply_collection_leg_status(...)` (platform owner or no user; one tenant-collection-v2 leg, matching transfer id and Moov's amount, never backwards), both only in the Moov webhook apply context (`aws_moov_webhook_apply_active()`); EXECUTE for `checksops` and the owner; no predecessor (SQL 91's helper is a prerequisite); production unverified until a read-only inspect) |
| `sql147` | `scripts/deployment-guard/sql147-external-disbursement-record-production-apply.mjs` (`ops/production-sql-147-apply.md`; a payment made outside ChecksOps is recorded against a check in one server transaction (owner 2026-11-09, "apply SQL 147 in staging"): the new SECURITY DEFINER `public.aws_record_external_disbursement(uuid, uuid, jsonb, text)` writes one completed `disbursement_batches` row and one settled `external_check` `disbursement_splits` row per payee, only for a member of the tenant (`aws_can_write_tenant`), the check locked FOR UPDATE, idempotent by key and never above the amount still available; EXECUTE for `checksops` and the owner; no predecessor (SQL 90's helper is a prerequisite); production unverified until a read-only inspect) |
| `sql148` | `scripts/deployment-guard/sql148-second-mortgagee-link-production-apply.mjs` (`ops/production-sql-148-apply.md`; Send to Mortgage Desk sends a 2nd mortgagee while the 1st request is open (owner 2026-11-10, "build the second-mortgagee fix"): the unique index `public.mortgage_handling_requests_one_open_per_check` is redefined in place from the Supabase definition `(check_intake_item_id)` to `(check_intake_item_id, COALESCE(endorsement_order, 1))` for open requests, refused unless the live index is one of the two (`replaced_indexes_replaceable`; the inspect's `release_sql_inspect.index_definitions` names which is live), and the new SECURITY DEFINER `public.aws_link_second_mortgagee(uuid, uuid)` links the two requests 1 of 2 / 2 of 2 for a member of the tenant (`aws_can_write_tenant`), both rows locked FOR UPDATE; EXECUTE for `checksops` and the owner; no predecessor (SQL 90's helper is a prerequisite); production unverified until a read-only inspect) |
| `sql76` | `scripts/deployment-guard/sql76-tenant-partnership-consent-production-apply.mjs` (`ops/production-sql-76-apply.md`; only the invitee side can make a tenant_partnerships row live: the BEFORE INSERT OR UPDATE trigger aws_tenant_partnership_consent_guard and its function (EXECUTE for the owner only), the five Supabase-era write and admin policies dropped; applied to staging 2026-10-14 (run 38553052449), production through the release engine (owner 2026-11-11, 'apply SQL 76 to production through the guarded path', then 'Option 1')) |
| `sql150` | `scripts/deployment-guard/sql150-external-disbursement-up-to-check-amount-production-apply.mjs` (`ops/production-sql-150-apply.md`; a payment made outside ChecksOps can be recorded up to the check amount (owner 2026-11-10, "I want to be able to record up to the check amount"): SQL 147's SECURITY DEFINER `public.aws_record_external_disbursement(uuid, uuid, jsonb, text)` is replaced in place with one change, the saved PA fee no longer subtracted from the amount available (the check amount less the tenant's live splits and Moov send legs); everything else, EXECUTE for `checksops` and the owner included, as SQL 147; predecessor and supersedes SQL 147 (the pre-state is the function as SQL 147 left it, `predecessors_applied`); production unverified until a read-only inspect) |
| `sql152` | `scripts/deployment-guard/sql152-invoice-and-failed-deposit-fees-production-apply.mjs` (`ops/production-sql-152-apply.md`; the agreement's $0.30 invoice fee and $2.00 failed deposit fee as usage events (owner 2026-11-10, "work on these fixes"; 2026-11-11, "Yes"): the one-row `public.tenant_usage_fee_launch` (RLS on, every non-owner grant revoked, default-privilege grants included), the owner-only functions `aws_usage_fee_launched_at()`, `aws_invoice_fee_cents()`, `aws_failed_deposit_fee_cents()`, `aws_record_invoice_fee()` and `aws_record_failed_deposit_fee()`, the triggers `aws_moov_invoice_fee` on `moov_invoices` and `aws_checkalt_deposit_failed_fee` on `checkalt_deposits`, the partial unique index `check_billing_events_usage_source_uidx` and four integer columns on `tenant_maintenance_payments`; no predecessor, SQL 120 a prerequisite; replaces SQL 149, never applied) |
| `sql153` | `scripts/deployment-guard/sql153-second-mortgagee-fee-production-apply.mjs` (`ops/production-sql-153-apply.md`; the flat $5 for a check's 2nd mortgage company (owner 2026-11-10/11, "Flat $5", "it should be an additional $5 if 2 mortgage companies are on check"; tooling "Option B"): the unique index `check_billing_events_one_second_mortgagee_per_check` (one non-voided `mortgage_ops_second_mortgagee` event per check) and `tenant_maintenance_payments.mortgage_ops_second_mortgagee_count` / `mortgage_ops_second_mortgagee_amount_cents` (integer NOT NULL DEFAULT 0); the file's step 1 (rewrite a live `event_type` CHECK from its live values) is not modelled: the precondition `no_event_type_check` requires that no CHECK on `check_billing_events.event_type` exists, so step 1 is a no-op; no predecessor) |
| `sql154` | `scripts/deployment-guard/sql154-tenant-starter-package-production-apply.mjs` (`ops/production-sql-154-apply.md`; the optional Starter Package (owner 2026-11-10; 2026-11-11, option A): `public.tenants` gains `starter_package_enabled`, `starter_package_starts_on`, `starter_package_maintenance_ends_on`, `starter_package_included_checks` and the CHECK `tenants_starter_package_valid`, `public.check_billing_events` gains `package_included`; `aws_starter_package_checks_used(uuid)` and `aws_platform_owner_set_tenant_starter_package(uuid, boolean, date, date, integer)` (EXECUTE `checksops` and the owner), the owner-only trigger functions `aws_apply_starter_package_to_event()` and `aws_tenant_starter_package_audit_row()` with the triggers `aws_check_billing_event_starter_package` on `check_billing_events` and `aws_tenant_starter_package_audit` on `tenants`, and SQL 102's `aws_tenants_member_column_guard()` replaced in place; predecessor SQL 102 (supersedes SQL 102 and SQL 98), SQL 120 and SQL 152 prerequisites; replaces SQL 151, never applied) |
| `sql155` | `scripts/deployment-guard/sql155-claim-owner-org-stamp-production-apply.mjs` (`ops/production-sql-155-apply.md`; adopts the claim owner stamp production already runs (owner 2026-11-11, "Keep it, adopt it through the guarded path"): `aws_claim_owner_tenant_id()` and `aws_stamp_claim_org_id()` (SECURITY DEFINER, EXECUTE `authenticated`, `checksops` and the owner) and the trigger `trg_aws_stamp_claim_org_id` BEFORE INSERT OR UPDATE ON `claims`, applied to production directly on 2026-09-22 from the unmerged PR #429; expected already applied there, recorded as verified_live) |
| `sql156` | `scripts/deployment-guard/sql156-mortgage-desk-shared-check-library-production-apply.mjs` (`ops/production-sql-156-apply.md`; the Mortgage Desk sees the auto-shared library documents of every tenant on a request's check (owner 2026-11-11): two new SECURITY DEFINER read functions, `aws_mortgage_desk_shared_library_documents(uuid)` and `aws_mortgage_agent_can_read_shared_library_path(text[], text, uuid)`, EXECUTE `checksops` and the owner; nothing replaced) |
| `sql158` | `scripts/deployment-guard/sql158-mortgage-desk-oversight-and-agent-notes-production-apply.mjs` (`ops/production-sql-158-apply.md`; Tenant Management (the platform owner) sees every tenant's Mortgage Desk work with its age, assigns a queued request to an agent and writes private notes only the assigned agent reads (owner 2026-11-12); replaces SQL 157, never applied: one new table, `mortgage_desk_agent_notes`, RLS on, no policy and no grant to anyone, and six SECURITY DEFINER functions, EXECUTE `checksops` and the owner; nothing replaced) |
| `sql159` | `scripts/deployment-guard/sql159-homeowner-intro-requests-select-grant-production-apply.mjs` (`ops/production-sql-159-apply.md`; checksops table SELECT on `public.homeowner_intro_requests`, so a contractor's Leads list loads (owner 2026-11-12, option (a), "A now"; production 2026-11-10 "permission denied for table homeowner_intro_requests"): one GRANT, no write grant, policy or RLS change; every other grant on the table unchanged; no predecessor) |
| `sql160` | `scripts/deployment-guard/sql160-no-additional-check-or-manual-deposit-fee-production-apply.mjs` (`ops/production-sql-160-apply.md`; no Mortgage Ops charge, agent pay or $5 `mortgage_handling` event for an additional check on a claim, and no $4 check fee for a check deposited outside ChecksOps (owner 2026-11-12): CREATE OR REPLACE of `record_check_billing_event()`, `accrue_mortgage_ops_billing(uuid)`, `earn_mortgage_agent_compensation(uuid)` and `tg_record_mortgage_handling_billing()` from the bodies the 2026-11-12 production billing trigger inspect read; owner, EXECUTE grants, SECURITY DEFINER and SET options kept; no table, trigger, policy or grant change) |
| `sql161` | `scripts/deployment-guard/sql161-tg-mortgage-handling-billing-checksops-execute-production-apply.mjs` (`ops/production-sql-161-apply.md`; EXECUTE for `checksops` on `public.tg_record_mortgage_handling_billing()`, the grant staging lacks and production already holds, so SQL 160 can reach its intended state in staging (owner 2026-11-12, "A new SQL 161 that gives staging that one permission, then SQL 160"): one GRANT, no REVOKE, body, owner and the other SQL 160 functions unchanged; production is expected to read as already in the intended state (a no-op there); no predecessor) |
| `sql162` | `scripts/deployment-guard/sql162-shared-check-source-sends-production-apply.mjs` (`ops/production-sql-162-apply.md`; a partner learns which checks shared with it the sharing organization paid from by a send to someone else (owner 2026-11-12, "Sends to someone other than the partner"): the new SECURITY DEFINER read `public.get_shared_check_source_sends(uuid)`, gate `aws_can_access_tenant`, one row per check and sharing organization with the check id, the sharing organization and the newest send's time, never an amount, a payee or a status; EXECUTE for `checksops` and the owner; no predecessor; production unverified until a read-only inspect) |
| `sql163` | `scripts/deployment-guard/sql163-mortgage-desk-check-timeline-homeowner-link-production-apply.mjs` (`ops/production-sql-163-apply.md`; the Mortgage Desk agent sees the request's check and its homeowner timeline and sends the homeowner tracking link (owner 2026-11-12, "The check should be linked", "notes should show on the mortgage agents side", missing_cognito_token; 2026-11-13 "Start the desk fixes"): the new SECURITY DEFINER `public.aws_mortgage_desk_request_check(uuid)`, `public.aws_mortgage_desk_homeowner_timeline(uuid)` and `public.aws_mortgage_desk_homeowner_link(uuid, text)`, gate SQL 124's `aws_mortgage_desk_readable_request`, the check's display fields only (never routing or account numbers), the timeline note only, the link only for the homeowner on file; EXECUTE for `checksops` and the owner; no predecessor; production unverified until a read-only inspect) |
| `sql164` | `scripts/deployment-guard/sql164-wallet-withdrawal-leg-and-limits-production-apply.mjs` (`ops/production-sql-164-apply.md`; transfer to bank (owner 2026-11-13, "Build the transfer to bank"; design `docs/WALLET_TO_BANK_TRANSFER_DESIGN.md`): SQL 109's `public.aws_moov_webhook_apply_transfer_status` replaced in place with `wallet_withdrawal` added to the legs it owns, and two nullable positive limit columns on `public.tenant_wallet_funding_settings` (`wallet_withdraw_max_per_transfer_cents`, `wallet_withdraw_max_per_day_cents`) with column INSERT and UPDATE for `checksops`; EXECUTE for `checksops` and the owner; predecessor and supersedes SQL 109; production unverified until a read-only inspect) |
| `sql165` | `scripts/deployment-guard/sql165-vendor-payee-lookup-and-payroll-vendor-production-apply.mjs` (`ops/production-sql-165-apply.md`; pay a vendor from a check or a payroll payment (owner 2026-11-13, "New migration" and "Record in payroll"): the new SECURITY DEFINER read `public.aws_vendor_payees_for_tenant(uuid)`, a member's live SQL 141 vendor payee links with each vendor's name, `is_vendor` and `subscription_status`; `public.payroll_runs.vendor_tenant_id` (foreign key to `tenants`, partial index, column INSERT for `checksops`), `stakeholder_account_id` nullable and `payroll_runs_one_payee_check` (exactly one payee); EXECUTE for `checksops` and the owner; predecessor SQL 141; production unverified until a read-only inspect) |
| `sql166` | `scripts/deployment-guard/sql166-mortgage-desk-set-monitoring-production-apply.mjs` (`ops/production-sql-166-apply.md`; the Mortgage Desk agent switches the request's loss draft between Monitored and Not Monitored and the tenant sees it on the check (owner 2026-11-14, "Mortgage agent needs to be able to change the claim from monitor to not monitored, so the tenants see that type of update"): the new SECURITY DEFINER `public.aws_mortgage_desk_set_monitoring(uuid, text)`, gate SQL 122's `aws_mortgage_desk_working_request` (in progress only), refused without a loss-draft file or on a closed one, the audit row and one check-thread message per change, `escrow_or_draws_recorded` returned for the Desk warning (never a refusal); EXECUTE for `checksops` and the owner; no predecessor; production unverified until a read-only inspect) |
| `sql167` | `scripts/deployment-guard/sql167-claim-ledger-relink-check-production-apply.mjs` (`ops/production-sql-167-apply.md`; correct a linked check's claim number so the check joins the existing claim the corrected number names (owner 2026-11-14, "Need to be able to change/correct claim number once edited for ledger to link to existing claim"): the new SECURITY DEFINER `public.claim_ledger_relink_check(uuid, uuid, text, text, uuid)`, inspect or relink, before deposit only (SQL 43's lock rule), SQL 44's same-tenant claim match (ambiguous, cross-tenant and no match refused; never creates, renames or deletes a claim), moving the check, its `loss_draft_tracking` and `signature_requests` rows on the old claim, with one `check_audit_log` row; EXECUTE for `checksops` and the owner; no predecessor; production unverified until a read-only inspect) |
| `sql168` | `scripts/deployment-guard/sql168-mortgage-desk-same-agent-new-check-production-apply.mjs` (`ops/production-sql-168-apply.md`; a new check on a claim the Mortgage Desk already handles goes to the same agent (owner 2026-11-16, "We need to make sure once a mortgage agent handles a check, if another check comes in they handle each one for that check file"): the new SECURITY DEFINER `public.aws_mortgage_desk_route_same_agent(uuid, text)` and `public.aws_mortgage_desk_route_same_agent_trigger()`, EXECUTE for the owner only, and the triggers `aws_loss_draft_route_same_agent` (AFTER INSERT ON `loss_draft_tracking`) and `aws_check_claim_route_same_agent` (AFTER UPDATE ON `check_intake_items` when `claim_id` is set or changed): a check with a claim and a loss draft, not deposited, voided or returned, with no request, gets one request accepted for the still-active agent of the same tenant's in-progress (else completed) request on the claim, its details copied, with one `check_messages` row on the check's thread and one `mortgage_ops_request_audit` row; no predecessor; production unverified until a read-only inspect) |
| `sql169` | `scripts/deployment-guard/sql169-check-billing-events-keep-charge-on-check-delete-production-apply.mjs` (`ops/production-sql-169-apply.md`; deleting a check keeps its ChecksOps charges (owner 2026-11-16, "Delete, keep charge (Recommended)"): `check_billing_events_check_intake_item_id_fkey` becomes `ON DELETE SET NULL` (was `CASCADE`), so a deleted check's `check_billing_events` rows stay with `check_intake_item_id` NULL; accepted predecessor exactly the Supabase CASCADE key; no function; no predecessor) |
| `sql170` | `scripts/deployment-guard/sql170-check-endorsement-email-status-production-apply.mjs` (`ops/production-sql-170-apply.md`; a payee's endorsement request shows whether the email was delivered, bounced or marked as spam, and when the payee opened the link (owner 2026-11-19, "Is there anyway for tenants to see if an email has been delivered and opened? For this to show up near the payee signature request", then "Yeah build 1 and 2"): eight new columns on `public.check_endorsements`, the partial index `check_endorsements_email_message_id_idx` and three new SECURITY DEFINER functions, `aws_endorsement_email_sent`, `aws_endorsement_email_event` and `aws_endorsement_link_opened` (EXECUTE `checksops` and the owner); no predecessor) |
| `sql171` | `scripts/deployment-guard/sql171-device-push-tokens-production-apply.mjs` (`ops/production-sql-171-apply.md`; where the API keeps the phones a signed-in user receives ChecksOps push notifications on (owner 2026-11-19: app notifications when signatures are received, funds are disbursed or received, the wallet changes, or a message arrives; the app side is PR 2016): the new table `public.device_push_tokens` (RLS on, no policy, every non-owner grant revoked) and the new SECURITY DEFINER `public.aws_push_register_device(text, text)` and `public.aws_push_unregister_device(text)`, `search_path` public, `row_security` off, EXECUTE `checksops` and the owner; no predecessor; nothing sends a notification or reads the tokens yet) |
| `sql172` | `scripts/deployment-guard/sql172-check-endorsement-email-engagement-production-apply.mjs` (`ops/production-sql-172-apply.md`; a payee's endorsement request shows when Resend reported the request email opened and a link in it clicked, next to Delivered (owner 2026-11-23, "Yes build opened and clicked"): six new columns on `public.check_endorsements` (first and last opened time and open count, first and last clicked time and click count) and the new SECURITY DEFINER `public.aws_endorsement_email_engagement(text, text, timestamp with time zone)`, `search_path` public, `row_security` off, EXECUTE `checksops` and the owner; predecessor SQL 170; no SQL 170 object changes) |
| `sql173` | `scripts/deployment-guard/sql173-job-expenses-production-apply.mjs` (`ops/production-sql-173-apply.md`; job costs paid outside ChecksOps recorded against an insurance job (a claim) or a cash job, for per-job profit (owner 2026-11-23, "Proceed with the per job build. Make sure it is for insurance jobs and cash jobs"): the new table `public.job_expenses` (exactly one of `claim_id` and `cash_job_id`, foreign keys ON DELETE CASCADE; soft delete; an idempotency key unique per tenant; RLS on, one SELECT policy `aws_select_job_expenses` TO `authenticated` in the `12_final_select_policies.sql` form, SELECT for `checksops` and `authenticated` only) and the new SECURITY DEFINER `public.aws_job_expense_add(uuid, uuid, uuid, text, bigint, date, text, text, text, text, text, uuid)` and `public.aws_job_expense_delete(uuid, uuid, uuid)`, `search_path` public, `row_security` off, EXECUTE `checksops` and the owner; no predecessor) |
| `sql174` | `scripts/deployment-guard/sql174-checkalt-reset-stranded-attempt-production-apply.mjs` (`ops/production-sql-174-apply.md`; the one Check Alt deposit attempt stranded before the provider sign-in on 2026-11-24 at 19:58 UTC (sign-in 504, no deposit request sent) goes back to queued so the next Deposit press claims it (owner 2026-11-24, "start step 3"): the new owner-only SECURITY DEFINER `public.aws_checkalt_reset_stranded_attempt(timestamp with time zone, timestamp with time zone)`, `search_path` public, pg_temp, `row_security` off, called once for that minute; the engine requires exactly one stranded attempt in the minute on production (`checkalt_stranded_attempt_in_window`), none on staging; no predecessor) |
| `sql175` | `scripts/deployment-guard/sql175-tenant-company-type-production-apply.mjs` (`ops/production-sql-175-apply.md`; a company type on every tenant, contractor or public adjuster, set only by the platform owner (owner 2026-12-01, "For deductible build option A company settings. Platform tenant sets it. There should be a drop down to select the type of company. If a company does both we will leave it as contractor so they see the deductible."; contractor for every existing company is the operator's stated default, not objected to by the owner): the new column `public.tenants.company_type` (text NOT NULL DEFAULT `'contractor'`) with the CHECK `tenants_company_type_valid`, and SQL 102's `public.aws_tenant_profile_columns()` and `public.aws_platform_owner_set_tenant_profile(uuid, jsonb)` replaced in place (the list gains `company_type`, the setter its branch), EXECUTE `checksops`, `authenticated` and the owner as before; the tenants column guard and the profile audit trigger read the list, so only the platform owner changes it and each change is audited; predecessor SQL 102) |
| `sql176` | `scripts/deployment-guard/sql176-push-notification-outbox-production-apply.mjs` (`ops/production-sql-176-apply.md`; the queue of app push notifications and what fills it (owner 2026-11-19, decisions 2026-12-03: phone notifications when a signature is received, funds are disbursed or received, the wallet changes, or a message arrives, to everyone in the company except the person who did it): the new table `public.push_outbox` (RLS on, no policy, no grant), five AFTER triggers on `check_endorsements`, `signature_signers`, `payment_transfers`, `check_messages` and `shared_check_messages` whose SECURITY DEFINER functions queue one row per notification and audience and never fail the write, the owner-only `aws_push_enqueue`, `aws_push_money_text` and `aws_push_actor`, and the sender's `aws_push_outbox_claim(integer)`, `aws_push_outbox_finish(uuid, integer, integer, text)` and `aws_push_remove_tokens(text[])`, EXECUTE `checksops` and the owner; nothing sent by the file; predecessor SQL 171) |
| `sql177` | `scripts/deployment-guard/sql177-bank-account-number-ciphertext-production-apply.mjs` (`ops/production-sql-177-apply.md`; the full bank account and routing numbers of a Moov bank, kept only as KMS ciphertext, so the platform owner can fill in the Check Alt form (owner 2026-12-03, "I send a form directly to check alt which is why i need to see the EIN, account and routing number. I cant view it in Moov so i need to be able to see it from platform admin compliance and docs for the tenant"): `public.payment_provider_methods` gains `account_number_ciphertext` and `routing_number_ciphertext` (nullable text) and the CHECKs `payment_provider_methods_account_number_ciphertext_check` and `payment_provider_methods_routing_number_ciphertext_check` (NULL or `kms:v1:%`); no function, policy, trigger or grant change; predecessor SQL 91) |
| `sql178` | `scripts/deployment-guard/sql178-partner-shared-check-messages-production-apply.mjs` (`ops/production-sql-178-apply.md`; a partner on an active share of a check posts to its shared thread (owner 2026-12-04: partners got "new row violates row-level security policy for table "shared_check_messages""): one PERMISSIVE policy `aws_partner_insert_shared_check_messages` FOR INSERT TO authenticated on `public.shared_check_messages`, the caller's own message as a member company on an unrevoked share; no predecessor; phrase `ALLOW_PARTNER_MESSAGES`) |
| `sql179` | `scripts/deployment-guard/sql179-checkalt-tenant-business-unit-production-apply.mjs` (`ops/production-sql-179-apply.md`; a Check Alt business unit on each tenant's Check Alt account (owner 2026-12-04: "Under each individual tenant go to integrations and add areas for FI Key, busUnitID, busUnitName."): `public.checkalt_tenant_accounts` gains `bus_unit_id` and `bus_unit_name` (nullable text) with their CHECKs, and the platform-owner-only setter `public.aws_platform_owner_set_checkalt_business_unit(uuid, jsonb)`; no predecessor; phrase `SET_CHECKALT_BUSINESS_UNIT`) |
| `sql180` | `scripts/deployment-guard/sql180-push-notification-names-production-apply.mjs` (`ops/production-sql-180-apply.md`; phone notifications lead with the name: SQL 176's five push trigger functions replaced in place, three invoker helpers and `public.aws_push_on_invoice_paid()` with its trigger `aws_push_invoice_paid` on `public.moov_invoices`; predecessor and superseded SQL 176; phrase `NAME_PUSH_NOTIFICATIONS`) |
| `sql181` | `scripts/deployment-guard/sql181-push-outstanding-reminders-production-apply.mjs` (`ops/production-sql-181-apply.md`; outstanding-funds reminders: `public.push_outstanding_runs`, three owner-only functions and SQL 176's `public.aws_push_outbox_claim(integer)` replaced in place (the daily scan from the sender's claim); predecessors SQL 176 and SQL 180, superseded SQL 176; phrase `REMIND_OUTSTANDING_FUNDS`) |
| `sql182` | `scripts/deployment-guard/sql182-claim-settlements-supplement-expected-production-apply.mjs` (`ops/production-sql-182-apply.md`; the claim's expected supplement total (owner 2026-12-05, "Option 1"): `public.claim_settlements.supplement_expected` numeric(12,2) NOT NULL DEFAULT 0, as `supabase/migrations/20260607000000_claim_check_tracking.sql` defined it; no grant, no function, no row written; no predecessor; before SQL 181, which requires the column (staging read-live run 47529251184); production unverified until a read-only inspect) |
| `sql183` | `scripts/deployment-guard/sql183-loss-draft-inspection-progress-production-apply.mjs` (`ops/production-sql-183-apply.md`; Monitored Claims (owner 2026-12-06): `public.loss_draft_tracking` gains `inspection_date`, `work_complete_pct` (CHECK 0..100), `work_complete_updated_at` and `work_complete_updated_by`, column UPDATE for `checksops` and `authenticated`; new SECURITY DEFINER `public.aws_loss_draft_return_to_mortgage_agent(uuid, text)` (a tenant member reopens the check's completed Mortgage Desk request for the same agent), EXECUTE `checksops` and the owner; no row written; no predecessor; applied to production 2026-12-07, pin retired) |
| `sql184` | `scripts/deployment-guard/sql184-cash-job-delete-production-apply.mjs` (`ops/production-sql-184-apply.md`; delete any cash job (owner 2026-12-06): new SECURITY DEFINER `public.aws_delete_cash_job(uuid)` (a member of the job's tenant deletes the job: its checks kept and unlinked, its payments, line items and attachments deleted and kept in one `audit_logs` row, `job_expenses` cascade), EXECUTE `checksops` and the owner; no table change; no row written; no predecessor; production unverified until a read-only inspect) |
| `sql185` | `scripts/deployment-guard/sql185-loss-draft-inspection-progress-grants-production-apply.mjs` (`ops/production-sql-185-apply.md`; SQL 183's Monitored Claims change (owner 2026-12-06) for production's `loss_draft_tracking` grants (owner 2026-12-07, "Option 1"): four nullable columns on `public.loss_draft_tracking` (`inspection_date`, `work_complete_pct` with CHECK 0..100, `work_complete_updated_at`, `work_complete_updated_by`) with column UPDATE for `checksops` and `authenticated`, and new SECURITY DEFINER `public.aws_loss_draft_return_to_mortgage_agent(uuid, text)`, EXECUTE `checksops` and the owner; refuses only when `checksops` cannot read the table or update `monitoring_type`; no existing grant changes; no row written; no predecessor (production does not have SQL 183); production unverified until a read-only inspect) |
| `sql186` | `scripts/deployment-guard/sql186-second-loss-draft-production-apply.mjs` (`ops/production-sql-186-apply.md`; a check's 2nd mortgage company gets its own loss draft (owner 2026-12-07, the Rossi check): `public.idx_loss_draft_check_id` redefined in place as UNIQUE on (`check_intake_item_id`, `COALESCE(endorsement_order, 1)`), replacing the Supabase one-per-check definition; new SECURITY DEFINER `public.aws_add_second_loss_draft(uuid, text, text)`, EXECUTE `checksops` and the owner; SQL 166's `public.aws_mortgage_desk_set_monitoring(uuid, text)` replaced so the agent's Monitored / Not Monitored acts on the request's own mortgage company's loss draft; no row written; predecessor and supersedes SQL 166; applied to production 2026-12-08, pin retired) |
| `sql187` | `scripts/deployment-guard/sql187-partner-api-connections-production-apply.mjs` (`ops/production-sql-187-apply.md`; the database half of the partner API (owner 2026-12-07, ClaimTitan phase 1): four tables, RLS on, no policy, no grant (`partner_api_connections`, `partner_api_check_links`, `partner_api_events`, `partner_api_rate_windows`); sixteen functions, four internal and twelve SECURITY DEFINER with EXECUTE `checksops` and the owner (the key check, the platform owner's connection management, the acting user's check and event reads, the sender's claim and finish); one `AFTER UPDATE` trigger on `check_intake_items` that queues a partner's events and never fails the change; no row written; no predecessor; applied to production 2026-12-08, pin retired) |
| `sql188` | `scripts/deployment-guard/sql188-loss-draft-add-document-production-apply.mjs` (`ops/production-sql-188-apply.md`; add a document to a loss draft's Docs list (owner 2026-12-08): new SECURITY DEFINER `public.aws_add_loss_draft_document(uuid, text, text)` (a member of the loss draft's check tenant, or a mortgage agent on an open or assigned request for the check, adds one not-required document with one `loss_draft_audit_log` row), EXECUTE `checksops` and the owner; no table change; no row written; no predecessor; applied to production 2026-12-08, pin retired) |
| `sql189` | `scripts/deployment-guard/sql189-internal-check-messages-owner-only-production-apply.mjs` (`ops/production-sql-189-apply.md`; a check's internal messages are read by the check's own company, not by a partner the check is shared with (owner 2026-12-08): the SELECT policies `aws_select_check_messages` on `public.check_messages` and `aws_select_check_message_reads` on `public.check_message_reads` dropped and created again `FOR SELECT TO authenticated USING (public.aws_can_access_check_non_partner(check_id))`, each with its comment, and SQL 126's `public.get_check_unread_counts()` replaced in place with the one `HAVING` call changed (same attributes and grants); no table, grant or row change; predecessor and supersedes SQL 126; production unverified until a read-only inspect) |
| `sql190` | `scripts/deployment-guard/sql190-check-access-non-partner-production-apply.mjs` (`ops/production-sql-190-apply.md`; the check read rule without the shared-check partner branch (owner 2026-12-09): new SECURITY DEFINER `public.aws_can_access_check_non_partner(uuid)` (sql, STABLE, `search_path = public`, `row_security = off`), the ELSE branch of the live `public.aws_can_access_check` (aws/rls 34) word for word, EXECUTE `checksops`, `authenticated` and the owner; `public.aws_can_access_check` answers the same before and after; no table, policy, grant or row change; no predecessor; before SQL 189, which needs the function; applied to production 2026-12-09, pin retired) |
| `sql191` | `scripts/deployment-guard/sql191-push-outstanding-from-deposit-production-apply.mjs` (`ops/production-sql-191-apply.md`; outstanding-funds reminders count 30 days from the deposit (owner 2026-12-13): SQL 181's `public.aws_push_outstanding_scan(timestamptz)` replaced in place, its clock the claim's newest deposit (`check_intake_items.deposited_at`, else `deposit_items.cleared_at`), no reminder without a deposit, at most one per claim in 29 days; predecessor and superseded SQL 181; phrase `REMIND_FROM_DEPOSIT`; applied to production 2026-12-13, pin retired) |
| `sql192` | `scripts/deployment-guard/sql192-external-disbursement-past-check-amount-production-apply.mjs` (`ops/production-sql-192-apply.md`; an outside payment can be recorded past the check amount (owner 2026-12-14): SQL 150's `public.aws_record_external_disbursement(uuid, uuid, jsonb, text)` replaced in place, same signature, result, attributes and grant (EXECUTE `checksops` and the owner): a total above what is left on the check is recorded (no `external_disbursement_exceeds_available`), and `remaining_cents` is never below 0; predecessor and superseded `sql150`; applied to production 2026-12-14, pin retired) |
| `sql193` | `scripts/deployment-guard/sql193-endorsement-daily-reminders-production-apply.mjs` (`ops/production-sql-193-apply.md`; daily endorsement reminder emails (owner 2026-12-14): two new SECURITY DEFINER functions for the scheduled endorsement-reminders job, `public.aws_endorsement_reminders_claim(timestamp with time zone, integer)` and `public.aws_endorsement_reminder_finish(uuid, boolean, text)`, plpgsql, `search_path = public`, `row_security = off`, EXECUTE `checksops` and the owner; no predecessor; applied to production 2026-12-14, pin retired) |
| `sql194` | `scripts/deployment-guard/sql194-review-fees-link-days-email-message-production-apply.mjs` (`ops/production-sql-194-apply.md`; review fees, link days and an edited endorsement email (owner 2026-12-14): `check_stakeholders` `fee_type`, `fee_percent`, `fee_amount`, `check_intake_items.endorsement_link_days`, `check_endorsements.email_message`, column UPDATE for `checksops` and `authenticated`, the member UPDATE policy `aws_member_update_check_stakeholders`, SQL 193's `public.aws_endorsement_reminders_claim(timestamp with time zone, integer)` replaced in place and the new `public.aws_endorsement_reminder_messages(uuid[])`, EXECUTE `checksops` and the owner; predecessor and supersedes `sql193`; applied to production 2026-12-14, pin retired) |
| `sql195` | `scripts/deployment-guard/sql195-tenant-auto-deposit-optin-production-apply.mjs` (`ops/production-sql-195-apply.md`; a company's one-time opt-in to automatic check deposits, the database side (owner 2026-12-15): the new tables `tenant_auto_deposit_optins` and `tenant_auto_deposit_optin_audit` (RLS on, one SELECT policy each, SELECT only for `checksops` and `authenticated`), the audit trigger, `public.aws_set_tenant_auto_deposit_optin(uuid, boolean)` (any member of the company; turning on needs a `deposit.auto_optin` TOTP step-up from the last 900 seconds; the platform owner can only turn it off) and `public.aws_tenant_auto_deposit_optin(uuid)`, EXECUTE `checksops`, `authenticated` and the owner; predecessors `sql97` and `sql106`; applied to production 2026-12-15, pin retired) |
| `sql196` | `scripts/deployment-guard/sql196-check-auto-payouts-production-apply.mjs` (`ops/production-sql-196-apply.md`; automatic stakeholder payouts for one check, the database side (2026-12-15): the new table `check_auto_payouts` (RLS on, one SELECT policy, SELECT only for `checksops` and `authenticated`), `public.aws_check_auto_payout_shares(uuid)` (the owner only), `public.aws_set_check_auto_payout(uuid, boolean, uuid)` (any member of the check's company; turning on needs a `payout.auto_arm` TOTP step-up from the last 900 seconds, shares that fit the check, a check that is not returned or already paid out and nothing sent from it; the platform owner can only turn it off) and `public.aws_check_auto_payout(uuid)`, EXECUTE `checksops`, `authenticated` and the owner, and the job's `public.aws_auto_payouts_claim(timestamptz, integer, uuid[])` and `public.aws_auto_payout_finish(uuid, text, text)`, EXECUTE `checksops` and the owner; predecessors `sql97` and `sql106`; applied to production 2026-12-16, pin retired) |
| `sql197` | `scripts/deployment-guard/sql197-auto-payout-deposit-age-fallback-production-apply.mjs` (`ops/production-sql-197-apply.md`; automatic payout after 4 business days when the deposit never shows as cleared (2026-12-17, the owner's "Automatic after X days", "4 business days"): SQL 196's `public.aws_auto_payouts_claim(timestamptz, integer, uuid[])` replaced in place, same signature, result, attributes and grant (EXECUTE `checksops` and the owner); it also takes an armed check whose own company's deposit Check Alt accepted at least 4 business days (Monday to Friday, UTC dates, no holidays) before the run when no deposit of the check came back returned or rejected; predecessor and supersedes `sql196`; applied to production 2026-12-17, pin retired) |
| `sql198` | `scripts/deployment-guard/sql198-standard-send-fee-production-apply.mjs` (`ops/production-sql-198-apply.md`; a Standard send has its own $0.50 fee (owner 2026-12-17): SQL 120's `public.aws_send_speed_fee_type(text)` and `public.aws_send_speed_fee_cents(uuid, text)` replaced in place (same signatures, results, attributes and grant; `'standard'` becomes `moov_standard` at a flat 50 cents, next-day and same-day unchanged) and `tenant_maintenance_payments.standard_count` / `standard_usage_cents`; predecessor and supersedes SQL 120; no row written; apply only once the API that writes `'next_day'` for a Next Day send is live in the environment; applied to production 2026-12-17, pin retired) |
| `sql199` | `scripts/deployment-guard/sql199-wallet-topup-production-apply.mjs` (`ops/production-sql-199-apply.md`; the wallet top-up robots, the database side (owner 2026-12-17: "add pull early to part 2", "Build Part 2"): the new tables `tenant_wallet_topup` and `wallet_topup_pulls` (RLS on, one SELECT policy each, SELECT only for `checksops` and `authenticated`), `public.aws_set_wallet_topup(uuid, text, boolean, uuid)` (any member of the company turns the daily or early robot on with a `wallet.topup_authorize` TOTP step-up from the last 900 seconds, or off; the platform owner can only turn off), the job's `public.aws_wallet_topup_claim(uuid, text, uuid, bigint, timestamptz)`, `public.aws_wallet_topup_finish(uuid, text, text, text)` and `public.aws_wallet_topup_open_pulls(uuid[])` (EXECUTE `checksops` and the owner), and SQL 197's `public.aws_auto_payouts_claim(timestamptz, integer, uuid[])` replaced in place (same signature, result, attributes and grant) so that a check whose early pull has not landed waits; predecessors SQL 97, SQL 106 and SQL 197; supersedes SQL 197 and SQL 196; no row written; apply only after SQL 197; applied to production 2026-12-18, pin retired) |
| `sql200` | `scripts/deployment-guard/sql200-procore-project-links-production-apply.mjs` (`ops/production-sql-200-apply.md`; which ChecksOps job a Procore project goes with, for the Procore side panel (owner 2026-12-17: "side panel next to projects", a Procore project matches "a job/claim"): the new table `procore_project_links` (RLS on, one SELECT policy, SELECT only for `checksops` and `authenticated`; exactly one of `claim_id` and `cash_job_id`; one job per Procore project per company), `public.aws_procore_project_link_set(uuid, bigint, bigint, uuid, uuid, uuid)` and `public.aws_procore_project_link_clear(uuid, bigint, bigint, uuid)` (EXECUTE `checksops` and the owner; the caller is a member who can write the company); no predecessor; supersedes nothing; no row written; applied to production 2026-12-18, pin retired) |
| `sql201` | `scripts/deployment-guard/sql201-checkalt-reset-error-attempt-production-apply.mjs` (`ops/production-sql-201-apply.md`; the one Check Alt deposit attempt answered not-ok because the depositor account was not registered goes back to `queued` (owner 2026-12-18: "I spoke with Chec Alt and they advise that the account wasn't registered and asked that we re-register it and try the deposit again", then "I re-registered it, start SQL 201"): the new owner-only `public.aws_checkalt_reset_error_attempt(timestamptz, timestamptz)` (SECURITY DEFINER, `search_path` public, pg_temp, `row_security` off), called once for the minute 2026-12-18 14:25 UTC; production must hold exactly one such attempt before the apply, staging none (`checkalt_error_attempt_in_window`); no predecessor; supersedes nothing; applied to production 2026-12-18, pin retired) |
| `sql202` | `scripts/deployment-guard/sql202-claimtitan-connections-production-apply.mjs` (`ops/production-sql-202-apply.md`; a company's ClaimTitan connection and which ClaimTitan claim goes with which ChecksOps claim, for the ClaimTitan claim import (owner 2026-12-18/19: "Start the migration PR"; the token stays in AWS Secrets Manager): the new tables `claimtitan_connections` and `claimtitan_claim_links` (RLS on, one SELECT policy each, SELECT only for `checksops` and `authenticated`; no token column), `public.aws_claimtitan_connection_save(uuid, bigint, text, bigint, text, uuid)`, `public.aws_claimtitan_connection_disconnect(uuid, uuid, uuid)`, `public.aws_claimtitan_connection_refresh_result(uuid, text, timestamp with time zone, text)`, `public.aws_claimtitan_claim_link_record(uuid, bigint, uuid, text, timestamp with time zone, uuid)` and `public.aws_claimtitan_claim_link_mark_stale(uuid, bigint)` (EXECUTE `checksops` and the owner; member actions require a member of the company); no predecessor; supersedes nothing; no row written; applied to production 2026-12-19, pin retired) |
| `sql203` | `scripts/deployment-guard/sql203-partner-payment-account-production-apply.mjs` (`ops/production-sql-203-apply.md`; a partner's saved Moov account id for paying that partner when its Moov account was connected outside ChecksOps and carries no foreignID / metadata tag (owner report 2026-12-19): `public.aws_partner_payment_account(uuid, uuid, uuid, text)` (STABLE, SECURITY DEFINER, read only; EXECUTE `checksops` and the owner; a member of the paying organization, and only while the check is shared with the partner or the partnership is live, moov-send.mjs's rule; returns only `provider_account_id`); no predecessor; supersedes nothing; no row written; applied to production 2026-12-19, pin retired) |
| `sql204` | `scripts/deployment-guard/sql204-claimtitan-note-outbox-production-apply.mjs` (`ops/production-sql-204-apply.md`; ClaimTitan Phase B, check updates as notes on the linked ClaimTitan claim (owner 2026-12-20: "Start phase B", "accept B1–B6 as recommended and merge PR 2646", "Start the migration PR"): the new table `claimtitan_note_outbox` (RLS on, one SELECT policy, SELECT only for `checksops` and `authenticated`; no token, note text or response body), the trigger `aws_claimtitan_note_check_change` on `check_intake_items` (queues a note when a check on a linked claim reaches a milestone; never fails the change), and `aws_claimtitan_connection_set_notes`, `aws_claimtitan_notes_claim` and `aws_claimtitan_note_finish` (SECURITY DEFINER, EXECUTE `checksops`) with the owner-only trigger function `aws_claimtitan_on_check_change`; no predecessor; applied to production 2026-12-20, pin retired) |
| `sql205` | `scripts/deployment-guard/sql205-claimtitan-refresh-reads-production-apply.mjs` (`ops/production-sql-205-apply.md`; ClaimTitan claim refresh, the two read-only functions the scheduled claimtitan-sync job calls because RLS hides claims and SQL 202's tables from it (owner 2026-12-21: "Start claim refresh", "Accept R1-R6 and merge", "Add SQL 205 first"): aws_claimtitan_refresh_connections(integer) and aws_claimtitan_refresh_candidates(uuid, text[]), SECURITY DEFINER, STABLE, EXECUTE checksops only; no table, policy or trigger; applied to production 2026-12-21, pin retired) |
| `sql206` | `scripts/deployment-guard/sql206-endorsement-fewer-reminders-production-apply.mjs` (`ops/production-sql-206-apply.md`; fewer automatic endorsement reminders (owner 2026-12-21: "send fewer reminders"): SQL 194's aws_endorsement_reminders_claim(timestamptz, integer) and SQL 193's aws_endorsement_reminder_finish(uuid, boolean, text) replaced in place (checksops only), reminders on days 1, 3, 7 and 14 instead of daily up to 30 emails, then escalation_needed; predecessors and supersedes SQL 194 and SQL 193) |
| `sql207` | `scripts/deployment-guard/sql207-claimtitan-refresh-fields-production-apply.mjs` (`ops/production-sql-207-apply.md`; ClaimTitan claim refresh field updates on linked claims (owner 2026-12-22: "Start SQL 206 PR", 207 the next free number; design §5, R4 and R5): table claimtitan_claim_field_changes (one audit row per changed field, members read their company's rows) and aws_claimtitan_claim_refresh_apply(uuid, bigint, timestamptz, jsonb), SECURITY DEFINER, EXECUTE checksops only: when ClaimTitan's updated_at is newer, sets only policyholder name and address, state code, insurance company, loss date, type and description, and is_closed (true only); never clears a value, never touches claim_number, claim_amount, contact details or status; applied to production 2026-12-22, pin retired) |
| `sql209` | `scripts/deployment-guard/sql209-partner-company-hooks-production-apply.mjs` (`ops/production-sql-209-apply.md`; partner API keys that see every check of their company, and alert addresses a partner turns on and off, the database side of the Zapier connection (owner 2026-12-22: "The company should always see everything"): tables partner_api_company_scopes, partner_api_hooks and partner_api_hook_deliveries (RLS on, no policy, no grant), twelve functions (EXECUTE checksops on eight), two triggers on check_intake_items and one on SQL 187's partner_api_events (none can fail the change it watches); SQL 187's functions and trigger are not replaced; no predecessor; nothing calls it until later Lambda steps; applied to production 2026-12-27, pin retired) |
| `sql211` | `scripts/deployment-guard/sql211-checkalt-reset-refused-attempt-production-apply.mjs` (`ops/production-sql-211-apply.md`; the one Check Alt deposit attempt answered not-ok on 2026-12-29 at 19:53 UTC goes back to `queued` (owner 2026-12-29: "The deposit still didn't go through", "There is nothing in check alt portal", then "yes, write the unlock and open it for review"): the new owner-only `public.aws_checkalt_reset_refused_attempt(timestamptz, timestamptz)` (SECURITY DEFINER, `search_path` public, pg_temp, `row_security` off), called once for that minute; production must hold exactly one such attempt before the apply, staging none (`checkalt_refused_attempt_in_window`); no predecessor; supersedes nothing; applied to production 2026-12-29, pin retired) |

To add a migration, register its reviewed tool in `ONE_SHOT_TOOLS`
(`scripts/deployment-guard/lib/production-sql-one-shot.mjs`). An entry names only the tool,
its arguments, the pin file and the tool's `<key>_production_apply_allowed`; the file hash
(`source_sha256`) and the fingerprints are always read from the pin, so a reviewed change to
a migration file touches its pin, not the registry. An entry may add `inspect_requires`
(inspect fields that must hold an exact value, e.g. SQL 29's `sql90_applied: false`) and
`runs_before` (informational order). Tests:
`aws/tests/production-sql-one-shot.test.mjs` (in `npm run test:deployment-guard`).

## Flags

| flag | |
|---|---|
| `--migration <key>` | a registered key (`sql29`, `sql30`, `sql71`, `sql76`, `sql77`…`sql89`, `sql90`…`sql106`, `sql108`, `sql109`, `sql110`, `sql111`, `sql112`, `sql113`, `sql114`, `sql115`, `sql116`, `sql117`, `sql118`, `sql119`, `sql120`, `sql121`, `sql122`, `sql123`, `sql124`, `sql125`, `sql126`, `sql127`, `sql128`, `sql129`, `sql130`, `sql131`, `sql132`, `sql133`, `sql134`, `sql135`, `sql136`, `sql137`, `sql138`, `sql139`, `sql140`, `sql141`, `sql142`, `sql143`, `sql144`, `sql145`, `sql146`, `sql147`, `sql148`, `sql150`, `sql152`, `sql153`, `sql154`, `sql155`, `sql156`, `sql158`, `sql159`, `sql160`, `sql161`, `sql162`, `sql163`, `sql164`, `sql165`, `sql166`, `sql167`, `sql168`, `sql169`, `sql170`, `sql171`, `sql172`, `sql173`, `sql174`, `sql175`, `sql176`, `sql177`, `sql178`, `sql179`, `sql180`, `sql181`, `sql182`, `sql183`, `sql184`, `sql185`, `sql186`, `sql187`, `sql188`, `sql189`, `sql190`, `sql191`, `sql192`, `sql193`, `sql194`, `sql195`, `sql196`, `sql197`, `sql198`, `sql199`, `sql200`, `sql201`, `sql202`, `sql203`, `sql204`, `sql205`, `sql206`, `sql207`, `sql209`, `sql211`) |
| `--approval-scope <key>` | the migration the owner approved; must equal `--migration` |
| `--approval-statement "<words>"` or `--approval-statement-b64 <base64>` | the owner's exact words, recorded verbatim. Pass exactly one of the two. Use the base64 form when the words contain quotes or newlines. Must be non-empty. |
| `--commit <sha>` | the full main commit the tarball was built from |
| `--workstream-id <id>` | this workstream (`^[A-Za-z0-9._:-]{8,128}$`) |
| `--operator <login>` | required; recorded in the manifest |
| `--source-tarball <path>` | the downloaded `source-<sha>.tar.gz`, with its `.sha256` next to it |
| `--expected-tarball-sha256 <hex>` | the `TARBALL_SHA256` line printed in the transfer run's log |
| `--phase inspect\|apply` | |
| `--runner <label>` | optional, e.g. the instance id; defaults to the hostname. Either way the source is recorded in `runner_basis`. |

Every other flag is refused, including `--receipt`, `--input` and `--skip-contracts`. The
one-shot never takes a receipt, a manifest or an input file, and it never writes a
receipt itself.

It also refuses to start in any of these cases:

- any `CHECKSOPS_DEPLOYMENT_GUARD_*` variable, or `CHECKSOPS_SKIP_DEPLOYMENT_GUARD`, is
  set. There is no exception: the KMS variables are read only by the GitHub-hosted
  Lambda, SPA and staging-executor scripts, and never by `preflight.mjs` or these tools.
- a node loader variable is set (`NODE_OPTIONS`, `NODE_PATH`, `NODE_REPL_EXTERNAL_MODULE`,
  `NODE_PRESERVE_SYMLINKS*`, `NODE_ICU_DATA`, `NODE_COMPILE_CACHE`, `OPENSSL_CONF`,
  `OPENSSL_MODULES`, `LD_PRELOAD`, `LD_LIBRARY_PATH`, `LD_AUDIT`, `DYLD_*`).
- node itself was started with flags.

Children get only `PATH`, `HOME`, `USER`, `LANG`, `LC_ALL`, `TZ`, `AWS_REGION`,
`AWS_DEFAULT_REGION` and `AWS_ENDPOINT_URL_SECRETS_MANAGER`. The tools read the admin
secret with the instance role in `us-east-1` and connect with the repository's RDS CA
bundle, so they need nothing else.

## What one run does

Each step must pass before the next one starts. The run prints one JSON summary and
exits 1 at the first failure (`details.stopped_at` names the step).

An unexpected exception also ends in one failure summary:
- `code` is `ONE_SHOT_EXCEPTION`;
- `stopped_at` is `<last completed step> (exception)`;
- the steps completed so far are listed;
- if the apply child had started, a `warning` says to run the read-only `--inspect`
  before anything else.

1. **Pin.** Refuses unless the pin has `execute: true`, a staging acceptance
   (`ok: true` plus a reference) and an authorization phrase. SQL 211's pin is `execute: false`
   again since its 2026-12-29 apply (owner statement "yes, run the real unlock once it's merged"; see
   `ops/production-sql-211-apply.md`).
   SQL 209's pin is `execute: false`
   again since its 2026-12-27 apply (owner statement "Yes and what else can we build for Zapier"; see
   `ops/production-sql-209-apply.md`).
   SQL 207's pin is `execute: false`
   again since its 2026-12-22 apply (owner statement "Apply SQL 207 now"; see
   `ops/production-sql-207-apply.md`).
   SQL 205's pin is `execute: false`
   again since its 2026-12-21 apply (owner statement "Apply SQL 205 now"; see
   `ops/production-sql-205-apply.md`).
   SQL 204's pin is `execute: false`
   again since its 2026-12-20 apply (owner statement "Yes"; see
   `ops/production-sql-204-apply.md`).
   SQL 202's pin is `execute: false`
   again since its 2026-12-19 apply (owner statement "Run the SQL 202 production apply, CONNECT_CLAIMTITAN"; see
   `ops/production-sql-202-apply.md`).
   SQL 203's pin is `execute: false`
   again since its 2026-12-19 apply (owner statement "READ_PARTNER_PAYMENT_ACCOUNT"; see
   `ops/production-sql-203-apply.md`).
   SQL 201's pin is `execute: false`
   again since its 2026-12-18 apply (owner statement "yes, start the runner and run the production apply"; see
   `ops/production-sql-201-apply.md`).
   SQL 199's pin is `execute: false`
   again since its 2026-12-18 apply (owner statement "Yes"; see
   `ops/production-sql-199-apply.md`).
   SQL 200's pin is `execute: false`
   again since its 2026-12-18 apply (owner statement "Yes"; see
   `ops/production-sql-200-apply.md`).
   SQL 198's pin is `execute: false`
   again since its 2026-12-17 apply (owner statement "Apply SQL 197 and SQL 198 to production"; see
   `ops/production-sql-198-apply.md`).
   SQL 197's pin is `execute: false`
   again since its 2026-12-17 apply (owner statement "Apply SQL 197 and SQL 198 to production"; see
   `ops/production-sql-197-apply.md`).
   SQL 196's pin is `execute: false`
   again since its 2026-12-16 apply (owner statement "Merge the SQL 196 pin and apply it"; see
   `ops/production-sql-196-apply.md`).
   SQL 195's pin is `execute: false`
   again since its 2026-12-15 apply (owner statement "Yes", the reply to "Should I run the SQL 195 production apply
   now?"; see `ops/production-sql-195-apply.md`).
   SQL 194's pin is `execute: false`
   again since its 2026-12-14 apply (owner statement "Yes", the reply to "Should I run the SQL 194 production apply
   now?"; see `ops/production-sql-194-apply.md`).
   SQL 193's pin is `execute: false`
   again since its 2026-12-14 apply (owner statement "Run the SQL 193 production apply after merging"; see
   `ops/production-sql-193-apply.md`).
   SQL 192's pin is `execute: false`
   again since its 2026-12-14 apply (owner statement "Yes", the reply to "Do you want me to run the SQL 192 production
   apply?"; see `ops/production-sql-192-apply.md`).
   SQL 191's pin is `execute: false`
   again since its 2026-12-13 apply (owner statement "Run the SQL 191 production apply"; see
   `ops/production-sql-191-apply.md`).
   SQL 190's pin is `execute: false`
   again since its 2026-12-09 apply (owner statement "Run the SQL 190 production apply"; see
   `ops/production-sql-190-apply.md`).
   SQL 188's pin is `execute: false`
   again since its 2026-12-08 apply (owner statement "Run the SQL 188 production apply"; see
   `ops/production-sql-188-apply.md`).
   SQL 187's pin is `execute: false`
   again since its 2026-12-08 apply (owner statement "Run the SQL 187 production apply"; see
   `ops/production-sql-187-apply.md`).
   SQL 186's pin is `execute: false`
   again since its 2026-12-08 apply (owner statement "ADD_SECOND_LOSS_DRAFT"; see
   `ops/production-sql-186-apply.md`).
   SQL 184's pin is `execute: false`
   again since its 2026-12-07 apply (owner statement "ADD_CASH_JOB_DELETE"; see
   `ops/production-sql-184-apply.md`).
   SQL 185's pin is `execute: false`
   again since its 2026-12-07 apply (owner statement "Run the SQL 185 production apply, ADD_LOSS_DRAFT_INSPECTION_PROGRESS_GRANTS"; see
   `ops/production-sql-185-apply.md`).
   SQL 181's pin is `execute: false`
   again since its 2026-12-05 apply (owner statement "Run the SQL 181 production apply, REMIND_OUTSTANDING_FUNDS"; see
   `ops/production-sql-181-apply.md`).
   SQL 182's pin is `execute: false`
   again since its 2026-12-05 apply (owner statement "Run the SQL 182 production apply, ADD_SUPPLEMENT_EXPECTED"; see
   `ops/production-sql-182-apply.md`).
   SQL 180's pin is `execute: false`
   again since its 2026-12-05 apply (owner statement "Run the SQL 180 production apply, NAME_PUSH_NOTIFICATIONS"; see
   `ops/production-sql-180-apply.md`).
   SQL 179's pin is `execute: false`
   again since its 2026-12-04 apply (owner statement "SET_CHECKALT_BUSINESS_UNIT"; see
   `ops/production-sql-179-apply.md`).
   SQL 178's pin is `execute: false`
   again since its 2026-12-04 apply (owner statement "Run the SQL 178 production apply, ALLOW_PARTNER_MESSAGES"; see
   `ops/production-sql-178-apply.md`).
   SQL 177's pin is `execute: false`
   again since its 2026-12-04 apply (owner statement "Run the SQL 177 production apply, STORE_BANK_NUMBER_CIPHERTEXT"; see
   `ops/production-sql-177-apply.md`).
   SQL 176's pin is `execute: false`
   again since its 2026-12-03 apply (owner statement "Run the SQL 176 production apply, QUEUE_PUSH_NOTIFICATIONS"; see
   `ops/production-sql-176-apply.md`).
   SQL 175's pin is `execute: false`
   again since its 2026-12-02 apply (owner statement "ADD_TENANT_COMPANY_TYPE"; see
   `ops/production-sql-175-apply.md`).
   SQL 174's pin is `execute: false`
   again since its 2026-11-24 apply (owner statement "RESET_STRANDED_CHECKALT_ATTEMPT"; see
   `ops/production-sql-174-apply.md`).
   SQL 172's pin is `execute: false`
   again since its 2026-11-23 apply (owner statement "SHOW_ENDORSEMENT_EMAIL_OPENED_AND_CLICKED"; see
   `ops/production-sql-172-apply.md`).
   SQL 171's pin is `execute: false`
   again since its 2026-11-19 apply (owner statement "REGISTER_PHONES_FOR_PUSH_NOTIFICATIONS"; see
   `ops/production-sql-171-apply.md`).
   SQL 170's pin is `execute: false`
   again since its 2026-11-19 apply (owner statement "apply SQL 170 in production SHOW_ENDORSEMENT_EMAIL_STATUS"; see
   `ops/production-sql-170-apply.md`).
   SQL 169's pin is `execute: false`
   again since its 2026-11-16 apply (owner statement "apply SQL 169 in production KEEP_CHARGES_WHEN_CHECK_IS_DELETED"; see
   `ops/production-sql-169-apply.md`).
   SQL 168's pin is `execute: false`
   again since its 2026-11-16 apply (owner statement "apply SQL 168 in production ROUTE_NEW_CHECK_TO_SAME_MORTGAGE_AGENT"; see
   `ops/production-sql-168-apply.md`).
   SQL 166's pin is `execute: false`
   again since its 2026-11-14 apply (owner statement "apply SQL 166 and SQL 167 in production"; see
   `ops/production-sql-166-apply.md`).
   SQL 167's pin is `execute: false`
   again since its 2026-11-14 apply (owner statement "apply SQL 166 and SQL 167 in production"; see
   `ops/production-sql-167-apply.md`).
   SQL 160's pin is `execute: false`
   again since its 2026-11-14 apply (owner statement "apply SQL 160 in production"; see
   `ops/production-sql-160-apply.md`).
   SQL 165's pin is `execute: false`
   again since its 2026-11-13 apply (owner statement "apply SQL 165 in production"; see
   `ops/production-sql-165-apply.md`).
   SQL 141's pin is `execute: false`
   again since its 2026-11-13 apply (owner statement "apply SQL 141 in production"; see
   `ops/production-sql-141-apply.md`).
   SQL 164's pin is `execute: false`
   again since its 2026-11-13 apply (owner statement "apply SQL 164 in production"; see
   `ops/production-sql-164-apply.md`).
   SQL 163's pin is `execute: false`
   again since its 2026-11-13 apply (owner statement "apply SQL 163 in production"; see
   `ops/production-sql-163-apply.md`).
   SQL 162's pin is `execute: false`
   again since its 2026-11-13 apply (owner statement "apply SQL 162 in production"; see
   `ops/production-sql-162-apply.md`). SQL 158's pin is `execute: false`
   again since its 2026-11-12 apply (owner statement "record the SQL 158 production pin, merge it when green, and apply SQL 158 in production"; see
   `ops/production-sql-158-apply.md`).
   SQL 159's pin is `execute: false`
   again since its 2026-11-12 apply (owner statement "apply SQL 159 in production"; see
   `ops/production-sql-159-apply.md`). SQL 153's pin is `execute: false`
   again since its 2026-11-12 apply (owner statement "apply SQL 153 in production"; see
   `ops/production-sql-153-apply.md`). SQL 156's pin is `execute: false`
   again since its 2026-11-11 apply (owner statement "record the SQL 156 production pin, merge it when green, and apply SQL 156 in production"; see
   `ops/production-sql-156-apply.md`). SQL 154's pin is `execute: false`
   again since its 2026-11-11 apply (owner statement "merge 1780 when green and apply SQL 154 in production"; see
   `ops/production-sql-154-apply.md`). SQL 76's pin is `execute: false`
   again since its 2026-11-11 apply (owner statement "merge 1775 when green and apply SQL 76 in production"; see
   `ops/production-sql-76-apply.md`).
   SQL 152's pin is `execute: false`
   again since its 2026-11-11 apply (owner statement "merge it when green and apply SQL 152 in production"; see
   `ops/production-sql-152-apply.md`). SQL 150's pin is `execute: false`
   again since its 2026-11-11 apply (owner statement "merge it when green and apply SQL 150 in production"; see
   `ops/production-sql-150-apply.md`). SQL 148's pin is `execute: false`
   again since its 2026-11-10 apply (owner statement "merge it when green and apply SQL 148 in production"; see
   `ops/production-sql-148-apply.md`). SQL 147's pin is `execute: false`
   again since its 2026-11-10 apply (owner statement "apply SQL 147 in production"; see
   `ops/production-sql-147-apply.md`). SQL 146's pin is `execute: false`
   again since its 2026-11-07 apply (owner statement "apply SQL 146 in production"; see
   `ops/production-sql-146-apply.md`). SQL 145's pin is `execute: false`
   again since its 2026-11-07 apply (owner statement "apply SQL 145 in production"; see
   `ops/production-sql-145-apply.md`). SQL 144's pin is `execute: false`
   again since its 2026-11-07 apply (owner statement "apply SQL 144 in production"; see
   `ops/production-sql-144-apply.md`). SQL 143's pin is `execute: false`
   again since its 2026-11-05 apply (owner statement "apply SQL 143 in production"; see
   `ops/production-sql-143-apply.md`). SQL 142's pin is `execute: false`
   again since its 2026-11-05 apply (owner statement "apply SQL 142 in production"; see
   `ops/production-sql-142-apply.md`). SQL 136's pin is `execute: false`
   again since its 2026-11-02 apply (owner statement "apply SQL 136 in production"; see
   `ops/production-sql-136-apply.md`). SQL 140's pin is `execute: false`
   again since its 2026-11-02 apply (owner statement "apply SQL 140 in production"; see
   `ops/production-sql-140-apply.md`). SQL 139's pin is `execute: false`
   again since its 2026-11-02 apply (owner statement "apply SQL 139 in production"; see
   `ops/production-sql-139-apply.md`). SQL 138's pin is `execute: false`
   again since its 2026-11-01 apply (owner statement "apply SQL 138 in production"; see
   `ops/production-sql-138-apply.md`). SQL 137's pin is `execute: false`
   again since its 2026-11-01 apply (owner statement "apply SQL 137 in production"; see
   `ops/production-sql-137-apply.md`). SQL 134's pin is `execute: false`
   again since its 2026-10-31 apply (owner statement "apply SQL 134 in production"; see
   `ops/production-sql-134-apply.md`). SQL 133's pin is `execute: false`
   again since its 2026-10-31 apply (owner statement "apply SQL 133 in production"; see
   `ops/production-sql-133-apply.md`). SQL 132's pin is `execute: false`
   again since its 2026-10-30 apply (owner statement "apply SQL 132 in production"; see
   `ops/production-sql-132-apply.md`). SQL 131's pin is `execute: false`
   again since its 2026-10-30 apply (owner statement "apply SQL 131 in production"; see
   `ops/production-sql-131-apply.md`). SQL 130's pin is `execute: false`
   again since its 2026-10-30 apply (owner statement "apply SQL 130 in production"; see
   `ops/production-sql-130-apply.md`). SQL 128's pin is `execute: false`
   again since its 2026-10-30 apply (owner statement "apply SQL 128 in production"; see
   `ops/production-sql-128-apply.md`). SQL 127's pin is `execute: false`
   again since its 2026-10-29 apply (owner statement "apply SQL 127 into production"; see
   `ops/production-sql-127-apply.md`). SQL 126's pin is `execute: false`
   again since its 2026-10-29 apply (owner statement "apply SQL 126 in production"; see
   `ops/production-sql-126-apply.md`). SQL 125's pin is `execute: false`
   again since its 2026-10-29 apply (owner statement "apply SQL 125 in production after 1382 merges"; see
   `ops/production-sql-125-apply.md`). SQL 124's pin is `execute: false`
   again since its 2026-10-28 apply (owner statement "apply SQL 124 into production"; see
   `ops/production-sql-124-apply.md`). SQL 123's pin is `execute: false`
   again since its 2026-10-28 apply (owner statement "merge 1335 when green and apply SQL 123 into production"; see
   `ops/production-sql-123-apply.md`). SQL 122's pin is `execute: false`
   again since its 2026-10-28 apply (owner statement "then apply SQL 122 in production"; see
   `ops/production-sql-122-apply.md`). SQL 121's pin is `execute: false`
   again since its 2026-10-27 apply (owner statement "then apply SQL 121 in production"; see
   `ops/production-sql-121-apply.md`). SQL 120's pin is `execute: false`
   again since its 2026-10-27 apply (owner statement "Approve bundle prod-sql120-usage-events-20261027. Apply SQL 120 in production. DEPLOY WEBSITE TO PRODUCTION", bundle
   `prod-sql120-usage-events-20261027`; see `ops/production-sql-120-apply.md`). SQL 115's pin is `execute: false`
   again since its 2026-10-27 apply after SQL 119's (owner statement "AWS reconnected, apply SQL 115 in
   production"; see `ops/production-sql-115-apply.md`). SQL 119's pin is `execute: false`
   again since its 2026-10-27 apply (owner statement "Apply in production: SQL 119 first, then SQL
   115"; see `ops/production-sql-119-apply.md`). SQL 118's pin is `execute: false`
   again since its 2026-10-27 apply (owner statement "Apply SQL 118 in production"; see
   `ops/production-sql-118-apply.md`). SQL 116's pin is `execute: false`
   again since its 2026-10-26 apply (owner statement "apply SQL 116 in production"; see
   `ops/production-sql-116-apply.md`). SQL 114's pin is `execute: false`
   again since its 2026-10-25 apply (owner statement "approve SQL 114 production apply"; see
   `ops/production-sql-114-apply.md`). SQL 113's pin is `execute: false`
   again since its 2026-10-23 apply (owner statement "apply SQL 113 in production and merge 1209
   when green"; see `ops/production-sql-113-apply.md`). SQL 112's pin is `execute: false`
   again since its 2026-10-23 apply (owner statement "apply SQL 112 in production"; see
   `ops/production-sql-112-apply.md`). SQL 111's pin is `execute: false`
   again since its 2026-10-23 apply (owner statement "apply SQL 111 in production"; see
   `ops/production-sql-111-apply.md`). SQL 110's pin is `execute: false`
   again since its 2026-10-22 apply (owner statement "apply SQL 110 in production"; see
   `ops/production-sql-110-apply.md`). SQL 109's pin is `execute: false`
   again since its 2026-10-21 apply (owner statement "apply SQL 109 in production"; see
   `ops/production-sql-109-apply.md`). SQL 108's pin is `execute: false`
   again since its 2026-10-21 apply (owner statement "apply SQL 108 in production"; see
   `ops/production-sql-108-apply.md`). SQL 106's and SQL 97's pins are
   `execute: false` again since their 2026-10-21 applies (SQL 106 first, then SQL 97, one owner
   statement "apply SQL 106 and SQL 97 in production"; see `ops/production-sql-106-apply.md` and
   `ops/production-sql-90-97-apply.md`). SQL 95's and SQL 99's pins are `execute: false`
   again since their 2026-10-21 applies (see `ops/production-sql-90-97-apply.md`). SQL 82's to 86's pins are `execute: false` again since their 2026-10-21 record-and-retire
   change (`applied` result `verified_live`: production state verified by read-only inspects,
   see `ops/production-sql-82-83-apply.md` and `ops/production-sql-84-86-apply.md`). SQL 91's, SQL 92's, SQL 90's, SQL 101's, SQL 93's, SQL 96's, SQL 94's,
   SQL 104's and SQL 98's are `execute: false`
   again since their 2026-10-19 applies, and SQL 102's and SQL 105's since their 2026-10-20 applies (see
   `ops/production-sql-90-97-apply.md` and `ops/production-sql-105-apply.md`). Every other pin is `execute: false` (SQL 81's since its
   2026-10-15 record-and-retire change; SQL 87's, SQL 88's and SQL 89's since their
   2026-10-16 applies, see `ops/production-sql-87-apply.md`, `ops/production-sql-88-apply.md`
   and `ops/production-sql-89-apply.md`; SQL 103's, SQL 29's and SQL 30's since their
   2026-10-19 applies, see `ops/production-sql-103-apply.md` and `ops/production-sql-29-30-apply.md`;
   SQL 71's still pending), so a run of it refuses until an owner-merged
   change sets it to true. For a read-only inspect before that change, run the tool's own `--inspect`.
2. **Source.** All of these must hold:
   - The tarball's name is `source-<--commit>.tar.gz`.
   - The tarball is read into memory once. Its sha256 must equal both the `.sha256`
     sidecar and `--expected-tarball-sha256`, and the file index is built from those same
     bytes.
   - `SOURCE_COMMIT` in the tree is `--commit`. Tarballs built before that file existed
     must be staged again.
   - Every file of the running tree is byte-identical to the tarball, with the same
     symlinks and no extra files (`.deployment-guard/` is ignored).
   - No symlink resolves outside the tree, checked both lexically and with the kernel's
     realpath. For example, `s -> .` plus `t -> s/..` is refused, and so is a dangling
     link.
   - The migration file's sha256 equals the pin's `source_sha256`.

   The tree comparison is repeated right before preflight and right before apply. Each
   repeat compares against that cached index; the tarball file on disk is not read
   again, so swapping the tarball and the tree together is caught.
3. **Inspect (read-only).** Runs `<tool> --inspect`. It stops unless all of these hold:
   - `read_only`, `source_ok` and `pin_execute` are true, and there is no `state_error`;
   - no dependencies are missing, and the predecessors are applied;
   - the live hash equals the pin's expected hash, and `live_matches_expected` is true;
   - `already_applied` is false;
   - `precondition_failures` is `[]` and `apply_preconditions_met` is true;
   - every `inspect_requires` field of the registry entry holds its value (SQL 29:
     `sql90_applied` is `false`).
4. **Contracts.** The one-shot runs, on this tree, the test of every accepted contract in
   `ops/deployment-guard/accepted-contracts.json` that applies to a production
   `sql-apply`. Today that is `claim-ledger`, `tenant-isolation` and
   `financial-write-protections` (`aws/tests/api-write.test.mjs`).
   - Each test runs as `node --test --test-reporter=tap`. The counts come from the
     reporter's final summary.
   - The run stops unless every test passes, with none failed, cancelled, skipped or todo.
   - Each recorded result names the runner and how that runner was identified.
   - Preflight does not run tests itself. It only refuses a `sql-apply` manifest that
     lacks a passing result for each of these contracts. These are the results it reads.
   - **`--phase inspect` ends here and writes nothing.**
5. **Manifest.** Written to a fresh `0600` file in a temp directory outside the tree.
   The directory is deleted when the run ends, whether it succeeded or failed; the summary
   keeps `manifest_sha256`. The manifest holds:
   - the pin's file, ids, hashes, staging acceptance and phrase;
   - the inspect's live hash as all three fingerprints;
   - `approval`: `{ approved: true, workstream_id, approved_by: "owner", statement }`;
   - a new `one_use_id` (`<key>-prod-<uuid>`), `build_timestamp` and the contract
     results.
6. **Preflight.** Runs `preflight.mjs --acquire-lease --receipt --input <manifest>`. The
   receipt path comes only from this child's output, and it must sit under
   `.deployment-guard/receipts/`.
7. **Evaluate.** Runs `<tool> --input <manifest>`, which must report
   `member_stakeholder_production_apply_allowed` / `sql71_production_apply_allowed` /
   `sql80_production_apply_allowed` /
   `sql81_production_apply_allowed` / `sql82_production_apply_allowed` /
   `sql83_production_apply_allowed` / `sql84_production_apply_allowed` /
   `sql85_production_apply_allowed` / `sql86_production_apply_allowed` /
   `sql87_production_apply_allowed` / `sql88_production_apply_allowed` /
   `sql89_production_apply_allowed` / `sql29_production_apply_allowed` /
   `sql30_production_apply_allowed` / `sql90_production_apply_allowed` … true (the
   registry entry's `allowed_key`).
8. **Apply.** Runs `<tool> --apply --input <manifest>`.
   - This is the only child that gets `CHECKSOPS_DEPLOYMENT_GUARD_APPLY=1` and
     `CHECKSOPS_DEPLOYMENT_GUARD_RECEIPT`.
   - The tool's own checks still decide: guard, receipt ownership, execute, phrase,
     `one_use_id`, and the re-read inside the transaction.
   - The apply must report `applied` with the pin's before and after hashes.
9. **Post-apply inspect.** It must show the intended hash and `already_applied` true.
   It also runs after a failed apply, because the COMMIT outcome can be unknown.

On success, `details.applied` is a ready-to-paste block for the pin's `applied` record.
It contains only what this run observed. Items the run cannot observe are marked:

- `one_use_id_consumed_basis`: inferred from the successful apply.
- `runner_basis`: the runner label came from `--runner` or from the hostname.
- `owner_approval_basis`: the statement and scope as passed.
- `source_commit_basis`: `SOURCE_COMMIT` and the operator-copied tarball sha256.

`details.not_observed_by_this_run` lists what the operator adds from outside: the SSM
command id and the `sql53-temporary-transfer` run id.

**Replay protection.** A second run cannot apply the same migration twice:

- the tool's inspect and its in-transaction re-read refuse a live state that is already
  the intended one (`already_applied`);
- the record-and-retire change sets the pin's `execute` back to `false`, and step 1 then
  refuses every run.

`one_use_id` does not provide this. Every run mints a fresh id, and the tool's consumed-id
registry lives in the extracted tree's `.deployment-guard/`, which is new for every
extraction.

## The transfer workflow

`.github/workflows/sql53-temporary-transfer.yml` has three jobs:

- `package` (contents read). Archives main, adds the runner dependencies (root `pg` and
  `@aws-sdk/client-secrets-manager`, plus `aws/functions/api`'s own lockfile
  dependencies, so `api-write.test.mjs` loads), writes `SOURCE_COMMIT`, tars and
  hashes, and prints `TARBALL_SHA256 <hex>`. It runs no tests.
- `contracts` (contents read, no AWS token). Re-verifies the handed-off tarball's sha256
  against the `package` job's output, extracts it into a fresh directory, and runs the
  contracts the registry requires for a production `sql-apply`. The list is built with
  command substitution, so a failing node exits the step, and an empty list fails the
  job.
- `upload` (the only job with `id-token: write`). Runs no repository or npm code. It
  re-verifies the tarball and its sidecar against the `package` job's sha256 output,
  then uploads both.

## Runner state: stopped between runs

The runner's instance role (`ChecksOpsSql53TemporaryRunner`) reads the production
`checksops_admin` secret, so the instance stays **stopped** whenever no production inspect or
apply is in progress (security audit finding C, 2026-10-29). Start it for a run and stop it
again when the run is done; the transfer workflow does not need it.

Before the inspect or apply (an administrator, `ec2:StartInstances` on the instance):

```bash
aws ec2 start-instances --instance-ids i-0c35557c4e5385406
aws ec2 wait instance-running --instance-ids i-0c35557c4e5385406
# SSM must report the runner Online before the single SSM command below.
aws ssm describe-instance-information \
  --filters Key=InstanceIds,Values=i-0c35557c4e5385406 \
  --query 'InstanceInformationList[0].PingStatus' --output text
```

After the last command of the run (inspect, apply and post-apply inspect), and before the
record PR:

```bash
aws ec2 stop-instances --instance-ids i-0c35557c4e5385406
aws ec2 wait instance-stopped --instance-ids i-0c35557c4e5385406
```

The record PR notes the start and stop times. A runner found running with no run in
progress is stopped and reported to the owner.

First stop (2026-10-29), owner approval verbatim: "merge 1374 when green and stop the SQL
runner". Precondition: the instance was `running`, named `checksops-sql53-temporary-runner`
with instance profile `ChecksOpsSql53TemporaryRunner`, and no SSM command was pending or in
progress. `ec2:StopInstances` at 2026-10-29 13:18:29 UTC by `user/claude-code`; `stopped` at
13:18:52 UTC (`StateTransitionReason`: "User initiated (2026-10-29 13:18:30 GMT)"). The last
run before it was SQL 124's post-apply inspect, 2026-10-28 20:16 UTC.

## The single SSM command

Stage the reviewed main commit with the transfer workflow first, and copy the
`TARBALL_SHA256` value from its log.

```bash
set -euo pipefail
SHA=<full main sha>
TARBALL_SHA256=<TARBALL_SHA256 from the transfer run log>
WORK=$(mktemp -d /var/tmp/sql-one-shot-XXXXXX)
trap 'cd / && rm -rf "$WORK"' EXIT   # remove the tree on success, failure or set -e exit
cd "$WORK"
aws s3 cp "s3://checksops-sql53-transfer-806168576068/sql53/source-${SHA}.tar.gz" . --no-progress
aws s3 cp "s3://checksops-sql53-transfer-806168576068/sql53/source-${SHA}.tar.gz.sha256" . --no-progress
echo "${TARBALL_SHA256}  source-${SHA}.tar.gz" | sha256sum -c -
mkdir src
tar -xzf "source-${SHA}.tar.gz" -C src
cd src
export AWS_ENDPOINT_URL_SECRETS_MANAGER=https://vpce-01649ea2cdb21a689-tp7fo1qj.secretsmanager.us-east-1.vpce.amazonaws.com
node scripts/deployment-guard/production-sql-one-shot.mjs \
  --migration sql80 \
  --approval-scope sql80 \
  --commit "$SHA" \
  --workstream-id prod-sql80-<name>-<yyyymmdd> \
  --operator michaelcarletta-cmd \
  --approval-statement-b64 '<base64 of the owner'"'"'s exact words>' \
  --source-tarball "$WORK/source-${SHA}.tar.gz" \
  --expected-tarball-sha256 "$TARBALL_SHA256" \
  --runner i-0c35557c4e5385406 \
  --phase inspect          # then, for the approved run, the same command with --phase apply
```

Extract into a fresh, empty directory, because an extra file in the tree stops the run.
The `trap` removes that directory when the command exits, whatever the outcome. Without it every
run left its tarball and extracted tree (about 140–200 MB) in `/var/tmp`: by 2026-11-12 about 80 of them
filled the runner's 16 GiB root volume, the SSM agent failed mid-run (SQL 159's first apply attempt,
SSM `658d76f1`, nothing committed) and could not restart until the disk was freed by hand
(`ops/production-sql-159-apply.md`). Before a run, `df -h /` on the runner should show room for at least
one extracted tree; the one-shot's own output, if kept, belongs outside `$WORK`.
`--phase inspect` may come first and needs no apply approval, since it is read-only.
`--phase apply` runs only after the owner has approved that named run, and it repeats
every check. Afterwards, a reviewed change records `details.applied` in the pin and sets
`execute` back to `false`, as for SQL 77–80.

## Approval bundles

This is the owner's working agreement for running a workstream end to end without a
round trip at every step.

1. **Before work starts, the operator lists the bundle:**
   - the files to change, with the hashes they will have (SQL `source_sha256`, pinned
     expected and intended hashes);
   - the lock and plan changes (pin fields, release-lock or ledger entries);
   - the ordered staging and production steps, each with its exact command. For
     production SQL: the transfer run, this one-shot's `--phase inspect`, the named
     `--phase apply` run (migration key, workstream id, commit), and the
     record-and-retire change.
2. **The owner approves that named list once, for this workstream.** The approval names
   the workstream id and the production runs it covers. For each production apply, the
   operator passes the owner's exact words as `--approval-statement` (or `-b64`), and that
   run's migration key as `--approval-scope`.
3. **The `execute: true` pin change is never part of what the operator self-approves.**
   It is its own reviewed PR, which the owner reviews and merges. The bundle may list it
   as a step, but the operator only opens it and then waits for the owner's merge. Until
   that merge is on main and staged by the transfer workflow, step 1 of the one-shot
   refuses. A read-only `--phase inspect` may run before the apply approval; the apply
   itself runs only for a run the owner named.
4. **The operator runs the list end to end, and stops and returns to the owner on any
   of these:**
   - a hash that differs from the list (source, tarball, live pre-state, after-state);
   - a guard refusal: `DEPLOYMENT_COLLISION`, `SOURCE_RECONCILIATION_REQUIRED`,
     `SOURCE_COMPOSITION_REQUIRED`, or any other refusal code;
   - a failed check, contract or inspect condition;
   - anything that is not on the list, including a new step, a changed command or a
     different target.

   A stop is never worked around, retried with different inputs, or "fixed forward"
   without returning to the owner.

This agreement **does not change the rules in `AGENTS.md`**:

- Production still requires explicit owner approval for **this** workstream plus the
  pin's staging acceptance reference.
- An approval never carries over from an earlier workstream or bundle.
- Receipts come only from `preflight.mjs`; hand-written receipt JSON is `RECEIPT_FORGED`.
- No environment variable bypasses the guard.
- A pin with `execute: false` still refuses.
