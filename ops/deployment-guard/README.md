# ChecksOps deployment guard

Permanent repository-level safeguard so independent Cursor chats, agents,
branches, and workstreams cannot overwrite, restore, regress, or silently
replace each other's staging or production work.

This directory does **not** deploy, change staging, change production, change
database data, or change AWS resources. It is source-only enforcement.

## Relationship to release-locks

`ops/release-locks/` remains the **source / evidence lock**:

- protected-path hashes
- SQL apply ledger
- PR path overlap
- production SPA baseline pins
- `scripts/production-deploy-guard.mjs` candidate fingerprints

This guard is the **live concurrent-deploy lock**. It does not replace
release-locks. Future chats must satisfy **both**.

| Concern | release-locks | deployment-guard |
|---|---|---|
| Concurrent source edits | PR path overlap | allowed |
| Shared-target deploy | fingerprint vs locked artifact | lease + live TOCTOU + overlay membership |
| Lambda overlay CAS | not implemented | CodeSha256 + RevisionId |
| Stale ZIP/dist | superseded SPA bundles (prod) | reject all old packages |
| Same-file Lambda member | not implemented | `SOURCE_RECONCILIATION_REQUIRED` |
| Accepted feature contracts | implicit via tests/locks | extensible registry |
| Staging lease | none | short-lived local lease |
| Cursor inheritance | OPERATOR.md (human) | `.cursor/rules` + `AGENTS.md` |

## Core rule

Independent **source** work may happen concurrently.

Independent **deployment** to a shared target may not overwrite another
workstream.

If live state changed after a workstream's preflight: **STOP**. Never restore,
reclaim, redeploy an old baseline, put an old dist back, reuse an old Lambda
ZIP, or overwrite newer live state.

## Official commands

```bash
# Identity + evaluate + receipt (no AWS)
node scripts/deployment-guard/manifest.mjs --input path/to/workstream.json
node scripts/deployment-guard/preflight.mjs --acquire-lease --receipt --input path/to/workstream.json
node scripts/deployment-guard/lease.mjs acquire --workstream-id ID --environment staging --component checksops-staging-api --commit $(git rev-parse HEAD)
node scripts/deployment-guard/lambda-overlay.mjs --input path/to/overlay.json
node scripts/deployment-guard/spa-promote.mjs --input path/to/spa.json
node scripts/deployment-guard/spa-upload.mjs --environment production
node scripts/deployment-guard/sql-apply.mjs --input path/to/sql.json
node scripts/deployment-guard/sql53-production-apply.mjs --input path/to/sql53-production-apply.json
node scripts/deployment-guard/github-sql53-production-apply.mjs
# Production SQL 29 / SQL 30 (Mortgage Ops library; ops/production-sql-29-30-apply.md)
node scripts/deployment-guard/sql29-mortgage-ops-library-parity-production-apply.mjs --inspect
node scripts/deployment-guard/sql30-tenant-documents-doc-type-production-apply.mjs --inspect
# Production SQL 90-102 (release 2026-10-17; ops/production-sql-90-97-apply.md), one tool per migration
node scripts/deployment-guard/sql90-users-only-tenant-roles-production-apply.mjs --inspect
node scripts/deployment-guard/sql98-tenant-fee-collection-production-apply.mjs --inspect
node scripts/deployment-guard/sql100-mortgage-desk-live-access-production-apply.mjs --inspect   # inspect only: a no-op on production
node scripts/deployment-guard/sql101-invite-identity-insert-order-production-apply.mjs --inspect   # after SQL 90, before tenant-admin.mjs
node scripts/deployment-guard/sql102-platform-owner-tenant-profile-production-apply.mjs --inspect   # after SQL 98, before tenant-billing-handlers.mjs
node scripts/deployment-guard/sql103-share-library-trigger-acl-production-apply.mjs --inspect   # immediately before SQL 29 (ops/production-sql-103-apply.md)
node scripts/deployment-guard/sql104-payment-idempotency-keys-grant-production-apply.mjs --inspect   # any time after SQL 91 (ops/production-sql-104-apply.md)
node scripts/deployment-guard/sql105-onboarding-payment-table-grants-production-apply.mjs --inspect   # any time after SQL 91 (ops/production-sql-105-apply.md)
node scripts/deployment-guard/sql106-financial-stepup-log-append-only-production-apply.mjs --inspect   # before SQL 97 (ops/production-sql-106-apply.md)
node scripts/deployment-guard/sql108-check-intake-items-funds-type-values-production-apply.mjs --inspect   # funds_type values (ops/production-sql-108-apply.md)
node scripts/deployment-guard/sql109-moov-transfer-webhook-status-production-apply.mjs --inspect   # any time after SQL 91 (ops/production-sql-109-apply.md)
node scripts/deployment-guard/sql110-homeowner-preclaim-links-production-apply.mjs --inspect   # pre-claim link delete + public upload writer (ops/production-sql-110-apply.md)
node scripts/deployment-guard/sql111-tenant-referral-codes-production-apply.mjs --inspect   # tenant referral code functions (ops/production-sql-111-apply.md)
node scripts/deployment-guard/sql112-moov-invoice-table-grants-production-apply.mjs --inspect   # Moov invoice table grants (ops/production-sql-112-apply.md)
node scripts/deployment-guard/sql113-payee-setup-production-apply.mjs --inspect   # payee setup columns, origin, grant and functions (ops/production-sql-113-apply.md)
node scripts/deployment-guard/sql114-stakeholder-settings-update-grant-production-apply.mjs --inspect   # stakeholder accounts settings column grant (ops/production-sql-114-apply.md)
node scripts/deployment-guard/sql115-provider-stakeholder-one-partner-payout-production-apply.mjs --inspect   # one partner payout per tenant in the provider stakeholder sync (ops/production-sql-115-apply.md)
node scripts/deployment-guard/sql116-moov-onboarding-profile-industry-production-apply.mjs --inspect   # Moov onboarding business profile industry column (ops/production-sql-116-apply.md)
node scripts/deployment-guard/sql117-platform-owner-tenant-lifecycle-production-apply.mjs --inspect   # Tenant deactivate / reactivate / delete-empty (ops/production-sql-117-apply.md)  (retired: SQL 118 replaces it)
node scripts/deployment-guard/sql118-platform-owner-tenant-lifecycle-production-apply.mjs --inspect   # Tenant deactivate / reactivate / delete-empty (ops/production-sql-118-apply.md)
node scripts/deployment-guard/sql119-provider-stakeholder-sync-acl-production-apply.mjs --inspect   # provider stakeholder sync EXECUTE owner only, before SQL 115 (ops/production-sql-119-apply.md)
node scripts/deployment-guard/sql120-usage-events-at-approval-and-send-production-apply.mjs --inspect   # usage events at Check Alt approval and at send time (ops/production-sql-120-apply.md)
node scripts/deployment-guard/sql121-cash-jobs-grants-production-apply.mjs --inspect   # cash-job table grants, definer payment trigger, cash-job payment at Check Alt approval (ops/production-sql-121-apply.md)
node scripts/deployment-guard/sql122-mortgage-desk-return-to-tenant-production-apply.mjs --inspect   # Mortgage Desk returns its work to the tenant: notes, documents, shipping, email claim (ops/production-sql-122-apply.md)
node scripts/deployment-guard/sql123-checkalt-deposit-check-status-production-apply.mjs --inspect   # a Check Alt deposit moves its check to Deposited, a later rejection or return to Returned (ops/production-sql-123-apply.md)
node scripts/deployment-guard/sql124-mortgage-desk-signature-and-reads-production-apply.mjs --inspect   # Mortgage Desk sends for signature, reads the check's thread, files and signature requests, posts timeline updates (ops/production-sql-124-apply.md)
node scripts/deployment-guard/sql125-deposit-views-security-invoker-production-apply.mjs --inspect   # security_invoker on the four Supabase-era deposit views (ops/production-sql-125-apply.md)
node scripts/deployment-guard/sql126-definer-reads-caller-gates-production-apply.mjs --inspect   # the Supabase-era SECURITY DEFINER reads check their caller themselves (ops/production-sql-126-apply.md)
node scripts/deployment-guard/sql127-homeowner-portal-signing-production-apply.mjs --inspect   # homeowners sign their checks and documents from the claim portal (ops/production-sql-127-apply.md)
node scripts/deployment-guard/sql128-contractor-verification-from-compliance-production-apply.mjs --inspect   # contractor verification reads the Compliance & Docs uploads (ops/production-sql-128-apply.md)
node scripts/deployment-guard/sql129-financial-totp-rate-limit-code-check-production-apply.mjs --inspect   # the financial TOTP rate limit accepts code_check (ops/production-sql-129-apply.md)  (retired: SQL 130 replaces it)
node scripts/deployment-guard/sql130-financial-totp-rate-limit-code-check-no-public-production-apply.mjs --inspect   # the financial TOTP rate limit accepts code_check, no PUBLIC EXECUTE (ops/production-sql-130-apply.md)
node scripts/deployment-guard/sql131-financial-totp-functions-no-public-production-apply.mjs --inspect   # the four financial TOTP enrollment functions, no PUBLIC EXECUTE (ops/production-sql-131-apply.md)
node scripts/deployment-guard/sql132-financial-totp-code-check-lockout-production-apply.mjs --inspect   # financial TOTP lockout: ten code checks without a success lock the enrollment for 15 minutes (ops/production-sql-132-apply.md)
node scripts/deployment-guard/sql133-financial-totp-admin-reset-enrollment-production-apply.mjs --inspect   # teammate reset of a financial TOTP enrollment: the DEFINER function re-checks the API's gate and deletes the target's row (ops/production-sql-133-apply.md)
node scripts/deployment-guard/sql134-loss-draft-escrow-write-grants-production-apply.mjs --inspect   # Loss Draft escrow and draw records: column UPDATE on loss_draft_tracking, column INSERT on loss_draft_releases (ops/production-sql-134-apply.md)
node scripts/deployment-guard/sql135-check-create-insert-grant-production-apply.mjs --inspect   # check create: column INSERT on the twenty-four check_intake_items columns the create names, for checksops; authenticated INSERT on them revoked (ops/production-sql-135-apply.md)
node scripts/deployment-guard/sql136-money-write-restrictive-policies-production-apply.mjs --inspect   # money tables: three RESTRICTIVE policies TO authenticated on each of the 24 money tables through aws_money_write_allowed(); not before #1498's API is live (ops/production-sql-136-apply.md)
node scripts/deployment-guard/sql137-platform-owner-identity-production-apply.mjs --inspect   # platform owner: is_platform_owner() from the identity_accounts row only (profiles.email no longer read); UPDATE, DELETE and TRUNCATE on identity_accounts revoked from PUBLIC, anon, authenticated and checksops (ops/production-sql-137-apply.md)
node scripts/deployment-guard/sql138-payee-setup-link-closed-after-verification-production-apply.mjs --inspect   # payee setup link: SQL 113's aws_public_payee_record records no step once the payee is verified (already_verified), so a leaked link cannot swap a verified bank (ops/production-sql-138-apply.md)
node scripts/deployment-guard/sql139-tenant-billing-accounts-write-policy-reconcile-production-apply.mjs --inspect   # billing account write policy: aws_write_tenant_billing_accounts back to the repository's SQL 24 policy (aws_can_write_tenant(tenant_id)), refused unless aws_write_tenant_billing_accounts_job is intact (ops/production-sql-139-apply.md)
node scripts/deployment-guard/sql140-wallet-funding-settings-write-grants-production-apply.mjs --inspect   # WalletOps automatic funding save: column INSERT and UPDATE on the tenant_wallet_funding_settings columns save-tenant-wallet-funding-settings writes, to checksops (ops/production-sql-140-apply.md)
node scripts/deployment-guard/sql141-permanent-vendor-payees-production-apply.mjs --inspect   # permanent vendors and vendor payees by Partner Code: the new vendor_tenants and tenant_vendor_payees (RLS on, SELECT only) and three SECURITY DEFINER functions for checksops; no partnership, no shared record, nothing moves money (ops/production-sql-141-apply.md)
node scripts/deployment-guard/scripts/deployment-guard/sql142-mortgage-companies-tenant-admin-write-production-apply.mjs --inspect   # tenant admins may add and edit the shared mortgage company directory: two PERMISSIVE policies on public.mortgage_companies (INSERT and UPDATE, aws_is_tenant_manager_admin() AND is_active); the platform-owner policy unchanged (ops/production-sql-142-apply.md)
node scripts/deployment-guard/sql143-mortgage-companies-member-delete-unused-production-apply.mjs --inspect   # any tenant member or active mortgage desk agent may add, edit and delete active mortgage companies; a company is deleted only while no claim, loss draft or check case uses it (in-use guard trigger, SQLSTATE MC143); replaces SQL 142's two policies; predecessor SQL 142 (ops/production-sql-143-apply.md)
node scripts/deployment-guard/sql144-tenant-incoming-transfers-production-apply.mjs --inspect   # an organization reads the payments other organizations sent into its wallet: the DEFINER read get_tenant_incoming_transfers(uuid) re-checks the API's tenant gate and returns narrow columns, check context only for a shared check (ops/production-sql-144-apply.md)
node scripts/deployment-guard/sql145-platform-owner-billing-collection-leg-production-apply.mjs --inspect   # the platform owner's fee collection records its payment_transfers leg: the DEFINER writer aws_platform_owner_insert_billing_collection_leg(...) inserts only a tenant-collection-v2 leg of an existing obligation, platform owner on a server write path (ops/production-sql-145-apply.md)
node scripts/deployment-guard/sql146-moov-status-catch-up-writes-production-apply.mjs --inspect   # the Moov status catch-up locks its rows and writes a fee leg's status: the DEFINER functions aws_moov_catch_up_lock_rows(...) and aws_moov_apply_collection_leg_status(...), only in the Moov webhook apply context, the lock for the platform owner only, the leg writer for the platform owner or no user (ops/production-sql-146-apply.md)
node scripts/deployment-guard/sql147-external-disbursement-record-production-apply.mjs --inspect   # a payment made outside ChecksOps is recorded against a check: the DEFINER writer aws_record_external_disbursement(uuid, uuid, jsonb, text) writes one completed batch and one settled external_check split per payee, only for a member of the tenant, the check locked, idempotent by key, never above the amount available (ops/production-sql-147-apply.md)
node scripts/deployment-guard/sql148-second-mortgagee-link-production-apply.mjs --inspect   # a 2nd mortgagee can be sent while the 1st request is open: the unique index mortgage_handling_requests_one_open_per_check is redefined in place from the Supabase definition to (check_intake_item_id, COALESCE(endorsement_order, 1)) for open requests (refused for any other live definition; the inspect reports which is live), and the DEFINER aws_link_second_mortgagee(uuid, uuid) links the two requests 1 of 2 / 2 of 2 for a member of the tenant (ops/production-sql-148-apply.md)
node scripts/deployment-guard/sql76-tenant-partnership-consent-production-apply.mjs --inspect   # only the invitee side can make a tenant_partnerships row live: the BEFORE INSERT OR UPDATE trigger aws_tenant_partnership_consent_guard and its function (EXECUTE for the owner only), the five Supabase-era write and admin policies dropped; applied to staging 2026-10-14 (run 38553052449), production through the release engine (owner 2026-11-11, 'apply SQL 76 to production through the guarded path', then 'Option 1')
node scripts/deployment-guard/sql150-external-disbursement-up-to-check-amount-production-apply.mjs --inspect   # a payment made outside ChecksOps can be recorded up to the check amount: SQL 147's DEFINER writer aws_record_external_disbursement(uuid, uuid, jsonb, text) replaced in place with the saved PA fee no longer subtracted from the amount available, everything else as SQL 147; predecessor and supersedes SQL 147 (ops/production-sql-150-apply.md)
node scripts/deployment-guard/sql152-invoice-and-failed-deposit-fees-production-apply.mjs --inspect   # the $0.30 invoice fee and $2.00 failed deposit fee as usage events: the one-row tenant_usage_fee_launch (no grant to anyone, default-privilege grants revoked as SQL 118), five owner-only functions, the triggers aws_moov_invoice_fee and aws_checkalt_deposit_failed_fee, the partial unique index check_billing_events_usage_source_uidx and four columns on tenant_maintenance_payments; no predecessor, SQL 120 a prerequisite; replaces SQL 149 (never applied)
node scripts/deployment-guard/sql153-second-mortgagee-fee-production-apply.mjs --inspect   # the flat $5 for a check's 2nd mortgage company: the unique index check_billing_events_one_second_mortgagee_per_check and two integer columns on tenant_maintenance_payments; the file's event_type CHECK step is not modelled and the precondition no_event_type_check requires that no such CHECK exists (ops/production-sql-153-apply.md)
node scripts/deployment-guard/sql154-tenant-starter-package-production-apply.mjs --inspect   # the optional Starter Package: four package columns and the CHECK tenants_starter_package_valid on tenants, package_included on check_billing_events, aws_starter_package_checks_used(uuid) and the platform owner's setter (EXECUTE checksops and the owner), the owner-only trigger functions behind aws_check_billing_event_starter_package and aws_tenant_starter_package_audit, and SQL 102's aws_tenants_member_column_guard() replaced in place; predecessor SQL 102 (supersedes SQL 102 and SQL 98), SQL 120 and SQL 152 prerequisites; replaces SQL 151 (never applied)
node scripts/deployment-guard/sql155-claim-owner-org-stamp-production-apply.mjs --inspect   # adopts the claim owner stamp production already runs: aws_claim_owner_tenant_id(), aws_stamp_claim_org_id() and the trigger trg_aws_stamp_claim_org_id on claims (applied there directly on 2026-09-22 from the unmerged PR #429); expected already applied in production (ops/production-sql-155-apply.md)
node scripts/deployment-guard/sql156-mortgage-desk-shared-check-library-production-apply.mjs --inspect   # the Mortgage Desk sees every check tenant's auto-shared library documents: aws_mortgage_desk_shared_library_documents(uuid) and aws_mortgage_agent_can_read_shared_library_path(text[], text, uuid), SECURITY DEFINER, EXECUTE checksops and the owner (ops/production-sql-156-apply.md)
node scripts/deployment-guard/sql158-mortgage-desk-oversight-and-agent-notes-production-apply.mjs --inspect   # Tenant Management Desk oversight, assign and private agent notes (replaces SQL 157, never applied): public.mortgage_desk_agent_notes (no grant) and six SECURITY DEFINER functions, EXECUTE checksops and the owner (ops/production-sql-158-apply.md)
node scripts/deployment-guard/sql159-homeowner-intro-requests-select-grant-production-apply.mjs --inspect   # checksops table SELECT on public.homeowner_intro_requests, so a contractor's Leads list loads; one GRANT, nothing else (ops/production-sql-159-apply.md)
node scripts/deployment-guard/sql160-no-additional-check-or-manual-deposit-fee-production-apply.mjs --inspect   # no Mortgage Ops charge, agent pay or $5 handling event for an additional check on a claim, and no $4 for a check deposited outside ChecksOps: CREATE OR REPLACE of record_check_billing_event(), accrue_mortgage_ops_billing(uuid), earn_mortgage_agent_compensation(uuid) and tg_record_mortgage_handling_billing() from their inspected live bodies; owner, grants and SET options kept (ops/production-sql-160-apply.md)
node scripts/deployment-guard/sql161-tg-mortgage-handling-billing-checksops-execute-production-apply.mjs --inspect   # EXECUTE for checksops on tg_record_mortgage_handling_billing(), the grant staging lacks and production holds, so SQL 160 reaches its intended state in staging; one GRANT, nothing else; a no-op in production (ops/production-sql-161-apply.md)
node scripts/deployment-guard/sql162-shared-check-source-sends-production-apply.mjs --inspect   # a partner learns which checks shared with it the sharing organization paid from by a send to someone else: the DEFINER read get_shared_check_source_sends(uuid) re-checks the API's tenant gate and returns the check, the sharing organization and the newest send's time only (ops/production-sql-162-apply.md)
node scripts/deployment-guard/sql163-mortgage-desk-check-timeline-homeowner-link-production-apply.mjs --inspect   # the Mortgage Desk agent reads the request's check and homeowner timeline and sends the homeowner link for the homeowner on file: three DEFINER functions behind SQL 124's aws_mortgage_desk_readable_request (ops/production-sql-163-apply.md)
node scripts/deployment-guard/sql164-wallet-withdrawal-leg-and-limits-production-apply.mjs --inspect   # transfer to bank: SQL 109's Moov webhook writer owns the wallet_withdrawal leg; the tenant's own withdrawal limits on tenant_wallet_funding_settings (ops/production-sql-164-apply.md)
node scripts/deployment-guard/sql165-vendor-payee-lookup-and-payroll-vendor-production-apply.mjs --inspect   # pay a vendor: the API's member-checked read of the tenant's live SQL 141 vendor payee links (is_vendor, subscription_status); payroll_runs can name a vendor (vendor_tenant_id, stakeholder_account_id nullable, exactly one payee) (ops/production-sql-165-apply.md)
node scripts/deployment-guard/sql166-mortgage-desk-set-monitoring-production-apply.mjs --inspect   # the Mortgage Desk agent switches the loss draft between Monitored and Not Monitored and the tenant sees a check-thread message: one DEFINER function behind SQL 122's aws_mortgage_desk_working_request (ops/production-sql-166-apply.md)
node scripts/deployment-guard/sql167-claim-ledger-relink-check-production-apply.mjs --inspect   # correct a linked check's claim number before deposit: the DEFINER claim_ledger_relink_check(uuid, uuid, text, text, uuid) moves the check, its loss draft and its signature requests to the existing same-tenant claim the corrected number names (SQL 44's match; never creates a claim) with one audit row (ops/production-sql-167-apply.md)
node scripts/deployment-guard/sql168-mortgage-desk-same-agent-new-check-production-apply.mjs --inspect   # a new check on a claim the Mortgage Desk already handles goes to the same agent: the DEFINER aws_mortgage_desk_route_same_agent(uuid, text) and its trigger function (EXECUTE for the owner only) on two new triggers (loss_draft_tracking AFTER INSERT; check_intake_items AFTER UPDATE when claim_id is set or changed): one request accepted for the still-active agent of the claim's in-progress or completed request, details copied, one check-thread message from the agent, one mortgage_ops_request_audit row (ops/production-sql-168-apply.md)
node scripts/deployment-guard/sql169-check-billing-events-keep-charge-on-check-delete-production-apply.mjs --inspect   # deleting a check keeps its ChecksOps charges: check_billing_events_check_intake_item_id_fkey becomes ON DELETE SET NULL (was CASCADE), so a deleted check's check_billing_events rows stay, unlinked (owner 2026-11-16, "Delete, keep charge (Recommended)"); no function, no predecessor (ops/production-sql-169-apply.md)
node scripts/deployment-guard/sql170-check-endorsement-email-status-production-apply.mjs --inspect   # a payee's endorsement request shows the email delivered, bounced or marked as spam and the link opened: eight new columns on check_endorsements, the partial index check_endorsements_email_message_id_idx and three new DEFINER functions, aws_endorsement_email_sent, aws_endorsement_email_event and aws_endorsement_link_opened (EXECUTE checksops and the owner) (owner 2026-11-19, "Yeah build 1 and 2"); no predecessor (ops/production-sql-170-apply.md)
node scripts/deployment-guard/sql171-device-push-tokens-production-apply.mjs --inspect   # where the API keeps the phones a signed-in user receives push notifications on: the new table device_push_tokens (RLS on, no policy, no grant but the owner's) and the DEFINER aws_push_register_device(text, text) / aws_push_unregister_device(text), EXECUTE checksops and the owner (owner 2026-11-19, app notifications; app side PR 2016); no predecessor (ops/production-sql-171-apply.md)
node scripts/deployment-guard/sql172-check-endorsement-email-engagement-production-apply.mjs --inspect   # a payee's endorsement request shows Resend's opened and clicked events next to Delivered: six new columns on check_endorsements and the DEFINER aws_endorsement_email_engagement(text, text, timestamp with time zone), EXECUTE checksops and the owner (owner 2026-11-23, "Yes build opened and clicked"); predecessor SQL 170 (ops/production-sql-172-apply.md)
node scripts/deployment-guard/sql173-job-expenses-production-apply.mjs --inspect   # job costs paid outside ChecksOps against an insurance job (claim) or a cash job, for per-job profit: the new table job_expenses (RLS on, one tenant SELECT policy, SELECT for checksops and authenticated) and the DEFINER aws_job_expense_add / aws_job_expense_delete, EXECUTE checksops and the owner (owner 2026-11-23, "Proceed with the per job build. Make sure it is for insurance jobs and cash jobs"); no predecessor (ops/production-sql-173-apply.md)
node scripts/deployment-guard/sql174-checkalt-reset-stranded-attempt-production-apply.mjs --inspect   # the one Check Alt deposit attempt stranded before the provider sign-in (2026-11-24 19:58 UTC) goes back to queued: the owner-only DEFINER aws_checkalt_reset_stranded_attempt, called once for that minute; exactly one stranded attempt required on production (owner 2026-11-24, "start step 3"); no predecessor (ops/production-sql-174-apply.md)
node scripts/deployment-guard/sql175-tenant-company-type-production-apply.mjs --inspect   # a company type on every tenant, contractor or public adjuster, platform owner only: tenants.company_type (text NOT NULL DEFAULT 'contractor') with the CHECK tenants_company_type_valid, and SQL 102's aws_tenant_profile_columns() and aws_platform_owner_set_tenant_profile(uuid, jsonb) replaced in place (owner 2026-12-01, "For deductible build option A company settings. Platform tenant sets it. There should be a drop down to select the type of company. If a company does both we will leave it as contractor so they see the deductible."); predecessor SQL 102 (ops/production-sql-175-apply.md)
node scripts/deployment-guard/sql176-push-notification-outbox-production-apply.mjs --inspect   # app push notifications queued when a signature is received, money moves, the wallet changes or a message arrives: the new table push_outbox (RLS on, no policy, no grant), five AFTER triggers on check_endorsements, signature_signers, payment_transfers, check_messages and shared_check_messages (SECURITY DEFINER, never failing the write), and the sender's DEFINER aws_push_outbox_claim / aws_push_outbox_finish / aws_push_remove_tokens, EXECUTE checksops and the owner (owner 2026-11-19, decisions 2026-12-03); predecessor SQL 171; nothing sent by the file; ops/production-sql-176-apply.md
node scripts/deployment-guard/sql177-bank-account-number-ciphertext-production-apply.mjs --inspect   # the full bank account and routing numbers of a Moov bank, kept only as KMS ciphertext, so the platform owner can fill in the Check Alt form (owner 2026-12-03): payment_provider_methods.account_number_ciphertext and routing_number_ciphertext (nullable text) with CHECKs NULL or 'kms:v1:%'; no function, policy, trigger or grant change; predecessor SQL 91
node scripts/deployment-guard/sql178-partner-shared-check-messages-production-apply.mjs --inspect   # a partner on an active share of a check posts to its shared thread (owner 2026-12-04: partners got "new row violates row-level security policy for table shared_check_messages"): one PERMISSIVE policy aws_partner_insert_shared_check_messages FOR INSERT TO authenticated on public.shared_check_messages (own message, as a member company on an unrevoked share); no function, table, column, trigger or grant change; no predecessor
node scripts/deployment-guard/sql179-checkalt-tenant-business-unit-production-apply.mjs --inspect   # a Check Alt business unit on each tenant's Check Alt account (owner 2026-12-04: "Under each individual tenant go to integrations and add areas for FI Key, busUnitID, busUnitName."): public.checkalt_tenant_accounts gains bus_unit_id and bus_unit_name (nullable text) with their CHECKs, and the platform-owner-only setter public.aws_platform_owner_set_checkalt_business_unit(uuid, jsonb); no predecessor; phrase SET_CHECKALT_BUSINESS_UNIT; ops/production-sql-179-apply.md
node scripts/deployment-guard/sql180-push-notification-names-production-apply.mjs --inspect   # phone notifications lead with the name: SQL 176's five push trigger functions replaced in place, aws_push_short_name(text), aws_push_insured_from_payee_line(text), aws_push_check_customer(uuid) and aws_push_on_invoice_paid() with its trigger on public.moov_invoices; predecessor and superseded sql176; phrase NAME_PUSH_NOTIFICATIONS; ops/production-sql-180-apply.md
node scripts/deployment-guard/sql181-push-outstanding-reminders-production-apply.mjs --inspect   # outstanding-funds reminders: public.push_outstanding_runs, aws_push_claim_customer(uuid, uuid), aws_push_outstanding_scan(timestamptz), aws_push_outstanding_daily() and SQL 176's aws_push_outbox_claim(integer) replaced in place; predecessors sql176 and sql180, superseded sql176; phrase REMIND_OUTSTANDING_FUNDS; ops/production-sql-181-apply.md
node scripts/deployment-guard/sql182-claim-settlements-supplement-expected-production-apply.mjs --inspect   # claim_settlements.supplement_expected numeric(12,2) NOT NULL DEFAULT 0 (before SQL 181)
node scripts/deployment-guard/sql183-loss-draft-inspection-progress-production-apply.mjs --inspect   # loss_draft_tracking inspection_date and work_complete_* columns; aws_loss_draft_return_to_mortgage_agent (same agent)
node scripts/deployment-guard/sql184-cash-job-delete-production-apply.mjs --inspect   # aws_delete_cash_job (a tenant member deletes any cash job; checks kept, unlinked)
node scripts/deployment-guard/sql185-loss-draft-inspection-progress-grants-production-apply.mjs --inspect   # SQL 183's inspection date, % complete and return-to-agent, for production's loss_draft_tracking grants
node scripts/deployment-guard/sql186-second-loss-draft-production-apply.mjs --inspect   # a check's 2nd mortgage company gets its own loss draft (index on check and order, aws_add_second_loss_draft, SQL 166's set_monitoring per mortgage company)
node scripts/deployment-guard/sql187-partner-api-connections-production-apply.mjs --inspect   # the partner API's database half (four tables with no grant, sixteen functions, the check_intake_items event trigger)
node scripts/deployment-guard/sql188-loss-draft-add-document-production-apply.mjs --inspect   # aws_add_loss_draft_document (a tenant member or the mortgage agent working the check adds a loss draft document)
node scripts/deployment-guard/sql189-internal-check-messages-owner-only-production-apply.mjs --inspect   # a check's internal messages read by the check's own company only (two SELECT policies and get_check_unread_counts() on aws_can_access_check_non_partner)
node scripts/deployment-guard/sql190-check-access-non-partner-production-apply.mjs --inspect   # aws_can_access_check_non_partner (the check read rule without the shared-check partner branch; before SQL 189)
node scripts/deployment-guard/sql191-push-outstanding-from-deposit-production-apply.mjs --inspect   # outstanding-funds reminders count 30 days from the deposit (owner 2026-12-13): SQL 181's aws_push_outstanding_scan(timestamptz) replaced in place (clock = newest deposited_at, else deposit_items.cleared_at; no deposit, no reminder; at most one reminder per claim in 29 days); predecessor and superseded sql181; phrase REMIND_FROM_DEPOSIT; ops/production-sql-191-apply.md
node scripts/deployment-guard/sql192-external-disbursement-past-check-amount-production-apply.mjs --inspect   # an outside payment can be recorded past the check amount (owner 2026-12-14): SQL 150's aws_record_external_disbursement(uuid, uuid, jsonb, text) replaced in place (no external_disbursement_exceeds_available; remaining_cents never below 0); predecessor and superseded SQL 150
node scripts/deployment-guard/sql193-endorsement-daily-reminders-production-apply.mjs --inspect   # daily endorsement reminder emails (owner 2026-12-14): two new SECURITY DEFINER functions, aws_endorsement_reminders_claim(timestamptz, integer) and aws_endorsement_reminder_finish(uuid, boolean, text), row security off, EXECUTE checksops and the owner; no predecessor
node scripts/deployment-guard/sql194-review-fees-link-days-email-message-production-apply.mjs --inspect   # review fees, link days and an edited endorsement email (owner 2026-12-14): check_stakeholders fee columns, check_intake_items.endorsement_link_days, check_endorsements.email_message, a member UPDATE policy on check_stakeholders, SQL 193's reminder claim replaced in place and aws_endorsement_reminder_messages; ops/production-sql-194-apply.md
node scripts/deployment-guard/sql195-tenant-auto-deposit-optin-production-apply.mjs --inspect   # a company's one-time opt-in to automatic check deposits, the database side (owner 2026-12-15): tenant_auto_deposit_optins, the append-only tenant_auto_deposit_optin_audit and its trigger, aws_set_tenant_auto_deposit_optin(uuid, boolean) (any member of the company; turning on needs a deposit.auto_optin TOTP step-up from the last 900 seconds; the platform owner can only turn it off) and aws_tenant_auto_deposit_optin(uuid); predecessors SQL 97 and SQL 106; ops/production-sql-195-apply.md
node scripts/deployment-guard/sql196-check-auto-payouts-production-apply.mjs --inspect   # automatic stakeholder payouts for one check, the database side (2026-12-15): check_auto_payouts, aws_check_auto_payout_shares(uuid), aws_set_check_auto_payout(uuid, boolean, uuid) (any member of the check's company; turning on needs a payout.auto_arm TOTP step-up from the last 900 seconds, shares that fit the check, a check that is not returned or already paid out and nothing sent from it; the platform owner can only turn it off), aws_check_auto_payout(uuid), and the job's aws_auto_payouts_claim(timestamptz, integer, uuid[]) and aws_auto_payout_finish(uuid, text, text) (checksops only); predecessors SQL 97 and SQL 106; ops/production-sql-196-apply.md
node scripts/deployment-guard/sql197-auto-payout-deposit-age-fallback-production-apply.mjs --inspect   # automatic payout after 4 business days when the deposit never shows as cleared (2026-12-17): SQL 196's aws_auto_payouts_claim(timestamptz, integer, uuid[]) replaced in place (checksops only), also taking an armed check whose deposit Check Alt accepted at least 4 business days before the run and that did not come back returned or rejected; predecessor and supersedes SQL 196; ops/production-sql-197-apply.md
node scripts/deployment-guard/sql198-standard-send-fee-production-apply.mjs --inspect   # a Standard send has its own $0.50 fee (owner 2026-12-17: "$1.00 / $0.75 / $0.50"): SQL 120's aws_send_speed_fee_type(text) and aws_send_speed_fee_cents(uuid, text) replaced in place ('standard' -> moov_standard at 50 cents; next-day and same-day unchanged) and tenant_maintenance_payments standard_count / standard_usage_cents; predecessor and supersedes SQL 120; apply only after the API that writes 'next_day' for Next Day is live (ops/production-sql-198-apply.md)
node scripts/deployment-guard/sql199-wallet-topup-production-apply.mjs --inspect   # the wallet top-up robots, the database side (owner 2026-12-17: "add pull early to part 2", "Build Part 2"): tenant_wallet_topup and wallet_topup_pulls, aws_set_wallet_topup(uuid, text, boolean, uuid) (any member of the company; turning a robot on needs a wallet.topup_authorize TOTP step-up from the last 900 seconds; the platform owner can only turn off), the job's aws_wallet_topup_claim / aws_wallet_topup_finish / aws_wallet_topup_open_pulls (checksops only), and SQL 197's aws_auto_payouts_claim replaced in place so that a check whose early pull has not landed waits; predecessors SQL 97, SQL 106 and SQL 197; supersedes SQL 197 and SQL 196; ops/production-sql-199-apply.md
node scripts/deployment-guard/sql200-procore-project-links-production-apply.mjs --inspect   # which ChecksOps job a Procore project goes with, for the Procore side panel (owner 2026-12-17: "side panel next to projects", a Procore project matches "a job/claim"): procore_project_links (one claim or cash job per Procore project per company), aws_procore_project_link_set(uuid, bigint, bigint, uuid, uuid, uuid) and aws_procore_project_link_clear(uuid, bigint, bigint, uuid) (checksops only; the caller is a member who can write the company); no predecessor; ops/production-sql-200-apply.md
node scripts/deployment-guard/sql201-checkalt-reset-error-attempt-production-apply.mjs --inspect   # the one Check Alt deposit attempt answered not-ok because the depositor account was not registered goes back to queued (owner 2026-12-18: "I re-registered it, start SQL 201"): aws_checkalt_reset_error_attempt(timestamptz, timestamptz) (owner only), called once for the minute 2026-12-18 14:25 UTC; production must hold exactly one such attempt, staging none; no predecessor; ops/production-sql-201-apply.md
node scripts/deployment-guard/sql202-claimtitan-connections-production-apply.mjs --inspect   # a company's ClaimTitan connection and which ClaimTitan claim goes with which ChecksOps claim, for the ClaimTitan claim import (owner 2026-12-18/19: "Start the migration PR"; the token stays in AWS Secrets Manager): claimtitan_connections and claimtitan_claim_links (RLS on, one tenant SELECT policy each, no token column), five checksops-only DEFINER functions; no predecessor; reports claims_claim_number_unique; pending
node scripts/deployment-guard/sql203-partner-payment-account-production-apply.mjs --inspect   # a partner's saved Moov account id, for paying a partner whose Moov account was connected outside ChecksOps (owner report 2026-12-19): aws_partner_payment_account(uuid, uuid, uuid, text), read only, checksops-only DEFINER, only while the check is shared with the partner or the partnership is live; no predecessor; pending
node scripts/deployment-guard/sql204-claimtitan-note-outbox-production-apply.mjs --inspect   # ClaimTitan Phase B, check updates as notes on the linked ClaimTitan claim (owner 2026-12-20: "Start phase B", B1-B6 accepted, "Start the migration PR"): claimtitan_note_outbox (RLS on, one tenant SELECT policy, no token or note text), the trigger aws_claimtitan_note_check_change on check_intake_items (never fails the change), aws_claimtitan_connection_set_notes, aws_claimtitan_notes_claim and aws_claimtitan_note_finish (checksops-only DEFINER); no predecessor; nothing sends until the claimtitan-sync job, a later step
node scripts/deployment-guard/sql205-claimtitan-refresh-reads-production-apply.mjs --inspect   # ClaimTitan claim refresh, the two read-only functions the scheduled claimtitan-sync job calls because RLS hides claims and SQL 202's tables from it (owner 2026-12-21: "Start claim refresh", "Accept R1-R6 and merge", "Add SQL 205 first"): aws_claimtitan_refresh_connections(integer) and aws_claimtitan_refresh_candidates(uuid, text[]), SECURITY DEFINER, STABLE, EXECUTE checksops only; no table, policy or trigger
node scripts/deployment-guard/sql206-endorsement-fewer-reminders-production-apply.mjs --inspect   # fewer automatic endorsement reminders (owner 2026-12-21: "send fewer reminders"): SQL 194's aws_endorsement_reminders_claim(timestamptz, integer) and SQL 193's aws_endorsement_reminder_finish(uuid, boolean, text) replaced in place (checksops only), reminders on days 1, 3, 7 and 14 instead of daily up to 30 emails, then escalation_needed; predecessors and supersedes SQL 194 and SQL 193; ops/production-sql-206-apply.md
node scripts/deployment-guard/sql207-claimtitan-refresh-fields-production-apply.mjs --inspect   # ClaimTitan claim refresh field updates on linked claims (owner 2026-12-22: "Start SQL 206 PR", 207 the next free number; design §5, R4 and R5): table claimtitan_claim_field_changes (one audit row per changed field, members read their company's rows) and aws_claimtitan_claim_refresh_apply(uuid, bigint, timestamptz, jsonb), SECURITY DEFINER, EXECUTE checksops only: when ClaimTitan's updated_at is newer, sets only policyholder name and address, state code, insurance company, loss date, type and description, and is_closed (true only); never clears a value, never touches claim_number, claim_amount, contact details or status
node scripts/deployment-guard/sql209-partner-company-hooks-production-apply.mjs --inspect   # partner API keys that see every check of their company, and alert addresses a partner turns on and off, the database side of the Zapier connection (owner 2026-12-22: "The company should always see everything"): tables partner_api_company_scopes, partner_api_hooks and partner_api_hook_deliveries (RLS on, no policy, no grant), twelve functions (EXECUTE checksops on eight), two triggers on check_intake_items and one on SQL 187's partner_api_events (none can fail the change it watches); SQL 187's functions and trigger are not replaced; no predecessor; nothing calls it until later Lambda steps
node scripts/deployment-guard/sql211-checkalt-reset-refused-attempt-production-apply.mjs --inspect   # the one Check Alt deposit attempt answered not-ok on 2026-12-29 at 19:53 UTC goes back to queued (owner 2026-12-29: "yes, write the unlock and open it for review"): aws_checkalt_reset_refused_attempt(timestamptz, timestamptz) (owner only), called once for that minute; production must hold exactly one such attempt, staging none; no predecessor; ops/production-sql-211-apply.md
# Production SQL 71, 77-89 and 90-102 on the runner, one invocation (ops/production-sql-one-shot.md)
node scripts/deployment-guard/production-sql-one-shot.mjs --migration sql80 --phase inspect ...
node scripts/deployment-guard/verify-live.mjs --input path/to/live.json
node scripts/deployment-guard/scan-bypass.mjs

# Legacy script (must not be invoked directly against a shared target)
node scripts/deployment-guard/wrap-legacy.mjs --input path/to/workstream.json -- node aws/cutover/scripts/hardening-batch4-apply.mjs

# Tests (no live AWS)
npm run test:deployment-guard
```

The `guarded-staging-lambda-overlay.yml` workflow defaults to read-only `inspect`.

Full-package rebuilds (the whole `aws/functions/api` tree plus a lockfile install, needed when a
dependency or a module the overlay cannot carry must reach a Lambda) go through
`guarded-staging-lambda-rebuild.yml` and `guarded-production-lambda-rebuild.yml`, gated by
`ops/deployment-guard/lambda-rebuild-plan.json`: apply is refused while any live-vs-candidate
difference is not listed there. Runbook: `ops/production-lambda-rebuild.md`.

Environment-variable changes (one reviewed key at a time, never code, never role/memory/timeout/VPC)
go through `guarded-staging-lambda-config.yml` and `guarded-production-lambda-config.yml`, gated by
`ops/deployment-guard/lambda-config-plan.json`: apply is refused unless every listed key still holds
its recorded live value. Credential-like keys are never set; a removal is recorded as
`{ "from_sha256": "<sha256 of the live value>" }` (copied from the inspect's
`live_credential_sha256`), so the value never reaches git or a log. Runbook:
`ops/lambda-configuration-change.md`.

The production HTTP API CORS allow-list (`*` to checksops.com and www.checksops.com, nothing else)
goes through `guarded-production-cors.yml`. Runbook: `ops/production-cors-allowlist.md`.

The production stack `checksops-production-checkalt-status-schedule` (scheduled, read-only Check
Alt status check; template `aws/production/checkalt-status-reconcile-schedule.yaml`, sha256 pinned
in `scripts/deployment-guard/production-checkalt-schedule.mjs`) is created, paused and resumed
through `guarded-production-checkalt-schedule.yml`: `inspect` is read-only; `create` needs the
stack, role and schedule absent and `CREATE CHECKALT STATUS SCHEDULE IN PRODUCTION`; `set-state`
needs `PAUSE ...` or `RESUME CHECKALT STATUS SCHEDULE IN PRODUCTION`. Both take the
`production-checkalt-status-schedule` lease and a KMS-signed `cloudformation` receipt that binds the
whole snapshot and the actor id or target state; the writer never retries or deletes. The scoped
statements in `aws/production-lambda-overlay/policies/permissions-policy.json` were attached to the
deploy role once (owner-approved, manual, 2026-12-17, policy
`ChecksOpsProductionCheckAltStatusScheduleDeploy`), and create run 49969212176 made the stack
(`VERIFIED`, schedule `ENABLED`). Runbook: `ops/checkalt-status-reconcile-schedule.md`.

The production stack `checksops-production-push-send-schedule` (the once-a-minute phone
notification sender, job `push-send`; template `aws/production/push-send-schedule.yaml`, sha256
pinned in `scripts/deployment-guard/production-push-send-schedule.mjs`) is created, paused and
resumed through `guarded-production-push-send-schedule.yml` the same way: `create` needs the stack,
role and schedule absent and `CREATE PUSH SEND SCHEDULE IN PRODUCTION`; `set-state` needs
`PAUSE ...` or `RESUME PUSH SEND SCHEDULE IN PRODUCTION`. The `production-push-send-schedule` lease
and a KMS-signed `cloudformation` receipt bind the whole snapshot and the pinned template or target
state. Its deploy-role statements are a separate inline policy,
`aws/production-lambda-overlay/policies/push-send-schedule-policy.json`, attached once by the owner.
Runbook: `ops/push-send-schedule.md`.

The staging stack `checksops-staging-partner-webhook-send-schedule` (the once-a-minute partner
webhook sender, job `partner-webhook-send`; template `aws/staging/partner-webhook-send-schedule.yaml`,
sha256 pinned in `scripts/deployment-guard/staging-partner-webhook-send-schedule.mjs`) is created,
paused and resumed through `guarded-staging-partner-webhook-send-schedule.yml` the same way, without
the production gate: `create` needs the stack, role and schedule absent and
`CREATE PARTNER WEBHOOK SCHEDULE IN STAGING`; `set-state` needs `PAUSE ...` or
`RESUME PARTNER WEBHOOK SCHEDULE IN STAGING`. The `staging-partner-webhook-send-schedule` lease and
a KMS-signed `cloudformation` receipt bind the whole snapshot and the pinned template or target
state. Its deploy-role statements are a separate inline policy,
`ops/partner-webhook-send-schedule/staging-deploy-policy.json`, attached once by the owner.
Runbook: `ops/partner-webhook-send-schedule.md`.

The staging stack `checksops-staging-claimtitan-sync-schedule` (the every-5-minutes ClaimTitan note
sender, job `claimtitan-sync`; template `aws/staging/claimtitan-sync-schedule.yaml`, sha256 pinned in
`scripts/deployment-guard/staging-claimtitan-sync-schedule.mjs`) is created, paused and resumed through
`guarded-staging-claimtitan-sync-schedule.yml` the same way, without the production gate: `create` needs
the stack, role and schedule absent and `CREATE CLAIMTITAN SYNC SCHEDULE IN STAGING`; `set-state` needs
`PAUSE ...` or `RESUME CLAIMTITAN SYNC SCHEDULE IN STAGING`. The `staging-claimtitan-sync-schedule` lease
and a KMS-signed `cloudformation` receipt bind the whole snapshot and the pinned template or target
state. Its deploy-role statements are a separate inline policy,
`ops/claimtitan-sync-schedule/staging-deploy-policy.json`, attached once by the owner.
Runbook: `ops/claimtitan-sync-schedule.md`.

The production stack `checksops-production-partner-webhook-send-schedule` (the once-a-minute partner
webhook sender, job `partner-webhook-send`; template `aws/production/partner-webhook-send-schedule.yaml`, sha256
pinned in `scripts/deployment-guard/production-partner-webhook-send-schedule.mjs`) is created, paused and
resumed through `guarded-production-partner-webhook-send-schedule.yml` the same way: `create` needs the stack,
role and schedule absent and `CREATE PARTNER WEBHOOK SCHEDULE IN PRODUCTION`; `set-state` needs
`PAUSE ...` or `RESUME PARTNER WEBHOOK SCHEDULE IN PRODUCTION`. The `production-partner-webhook-send-schedule` lease
and a KMS-signed `cloudformation` receipt bind the whole snapshot and the pinned template or target
state. Its deploy-role statements are a separate inline policy,
`aws/production-lambda-overlay/policies/partner-webhook-send-schedule-policy.json`, attached once by the owner.
Runbook: `ops/partner-webhook-send-schedule.md`.

The production stack `checksops-production-claimtitan-sync-schedule` (the every-5-minutes ClaimTitan
note sender, job `claimtitan-sync`; template `aws/production/claimtitan-sync-schedule.yaml`, sha256
pinned in `scripts/deployment-guard/production-claimtitan-sync-schedule.mjs`) is created, paused and
resumed through `guarded-production-claimtitan-sync-schedule.yml` the same way: `create` needs the stack,
role and schedule absent, `CREATE CLAIMTITAN SYNC SCHEDULE IN PRODUCTION` and a staging acceptance
reference; `set-state` needs `PAUSE ...` or `RESUME CLAIMTITAN SYNC SCHEDULE IN PRODUCTION`. The
`production-claimtitan-sync-schedule` lease and a KMS-signed `cloudformation` receipt bind the whole
snapshot and the pinned template or target state. Its deploy-role statements are a separate policy,
`aws/production-lambda-overlay/policies/claimtitan-sync-schedule-policy.json`, created once by the owner
as the managed policy `ChecksOpsProductionClaimTitanSyncScheduleDeploy` and attached to the deploy role.
Runbook: `ops/claimtitan-sync-schedule.md`.

The staging stack `checksops-staging-endorsement-reminders-schedule` (the daily endorsement
reminder emails, job `endorsement-reminders`, every morning New York time; template
`aws/staging/endorsement-reminders-schedule.yaml`, sha256 pinned in
`scripts/deployment-guard/staging-endorsement-reminders-schedule.mjs`) is created, paused and
resumed through `guarded-staging-endorsement-reminders-schedule.yml` the same way, without the
production gate: `create` needs the stack, role and schedule absent and
`CREATE ENDORSEMENT REMINDER SCHEDULE IN STAGING`; `set-state` needs `PAUSE ...` or
`RESUME ENDORSEMENT REMINDER SCHEDULE IN STAGING`. The `staging-endorsement-reminders-schedule`
lease and a KMS-signed `cloudformation` receipt bind the whole snapshot and the pinned template or
target state. Its deploy-role statements are a separate inline policy,
`ops/endorsement-reminders-schedule/staging-deploy-policy.json`, attached once by the owner.
Runbook: `ops/endorsement-reminders-schedule.md`.

The staging stack `checksops-staging-auto-deposit-dry-run-schedule` (the daily, read-only
auto-deposit dry run, job `auto-deposit-dry-run`, once every morning New York time; template
`aws/staging/auto-deposit-dry-run-schedule.yaml`, sha256 pinned in
`scripts/deployment-guard/staging-auto-deposit-dry-run-schedule.mjs`) is created, paused and
resumed through `guarded-staging-auto-deposit-dry-run-schedule.yml` the same way, without the
production gate: `create` needs the stack, role and schedule absent, the platform-owner
`actor_application_user_id`, 1 to 25 `tenant_ids` (lower-case UUIDs, no duplicates; neither has
a default or is committed) and `CREATE AUTO DEPOSIT DRY RUN SCHEDULE IN STAGING`; `set-state`
needs `PAUSE ...` or `RESUME AUTO DEPOSIT DRY RUN SCHEDULE IN STAGING`. The
`staging-auto-deposit-dry-run-schedule` lease and a KMS-signed `cloudformation` receipt bind the
whole snapshot and the pinned template with the actor id and tenant ids, or the target state.
Its deploy-role statements are a separate inline policy,
`ops/auto-deposit-dry-run-schedule/staging-deploy-policy.json`, attached once by the owner.
The production stack is below. Runbook: `ops/auto-deposit-dry-run-schedule.md`.

The staging stack `checksops-staging-auto-payout-dry-run-schedule` (the read-only auto-payout
dry run, job `auto-payout-dry-run`, every 30 minutes; template
`aws/staging/auto-payout-dry-run-schedule.yaml`, sha256 pinned in
`scripts/deployment-guard/staging-auto-payout-dry-run-schedule.mjs`) is created, paused and
resumed through `guarded-staging-auto-payout-dry-run-schedule.yml` the same way as the
auto-deposit dry run schedule above: `create` needs the stack, role and schedule absent, the
platform-owner `actor_application_user_id`, 1 to 25 `tenant_ids` (lower-case UUIDs, no
duplicates; neither has a default or is committed) and
`CREATE AUTO PAYOUT DRY RUN SCHEDULE IN STAGING`; `set-state` needs `PAUSE ...` or
`RESUME AUTO PAYOUT DRY RUN SCHEDULE IN STAGING`. The `staging-auto-payout-dry-run-schedule`
lease and a KMS-signed `cloudformation` receipt bind the whole snapshot and the pinned template
with the actor id and tenant ids, or the target state. Its deploy-role statements are a separate
inline policy, `ops/auto-payout-dry-run-schedule/staging-deploy-policy.json`, attached once by
the owner. The production stack is below. Runbook:
`ops/auto-payout-dry-run-schedule.md`.

The staging stack `checksops-staging-wallet-topup-dry-run-schedule` (the read-only wallet top-up
dry run, job `wallet-topup-dry-run`, every 30 minutes; template
`aws/staging/wallet-topup-dry-run-schedule.yaml`, sha256 pinned in
`scripts/deployment-guard/staging-wallet-topup-dry-run-schedule.mjs`) is created, paused and
resumed through `guarded-staging-wallet-topup-dry-run-schedule.yml` the same way as the
auto-payout dry run schedule above: `create` needs the stack, role and schedule absent, the
platform-owner `actor_application_user_id`, 1 to 25 `tenant_ids` (lower-case UUIDs, no
duplicates; neither has a default or is committed) and
`CREATE WALLET TOPUP DRY RUN SCHEDULE IN STAGING`; `set-state` needs `PAUSE ...` or
`RESUME WALLET TOPUP DRY RUN SCHEDULE IN STAGING`. The `staging-wallet-topup-dry-run-schedule`
lease and a KMS-signed `cloudformation` receipt bind the whole snapshot and the pinned template
with the actor id and tenant ids, or the target state. Its deploy-role statements are a separate
policy, `ops/wallet-topup-dry-run-schedule/staging-deploy-policy.json`, attached once by the
owner. There is no production stack for this job. Runbook:
`ops/wallet-topup-dry-run-schedule.md`.

The staging stack `checksops-staging-auto-deposit-schedule` (the live auto-deposit job, job
`auto-deposit`, every 10 minutes: it submits check deposits, to the provider sandbox on staging;
template `aws/staging/auto-deposit-schedule.yaml`, sha256 pinned in
`scripts/deployment-guard/staging-auto-deposit-schedule.mjs`) is created, paused and resumed
through `guarded-staging-auto-deposit-schedule.yml` the same way as the dry run schedules above:
`create` needs the stack, role and schedule absent, the platform-owner
`actor_application_user_id`, 1 to 25 `tenant_ids` (lower-case UUIDs, no duplicates; neither has
a default or is committed) and `CREATE AUTO DEPOSIT SCHEDULE IN STAGING`; `set-state` needs
`PAUSE ...` or `RESUME AUTO DEPOSIT SCHEDULE IN STAGING`. Each phrase is compared whole, so the
dry run schedule's phrases are refused here and these are refused there. The
`staging-auto-deposit-schedule` lease and a KMS-signed `cloudformation` receipt bind the whole
snapshot and the pinned template with the actor id and tenant ids, or the target state. Pausing
the schedule and the function's `AWS_AUTO_DEPOSIT_ENABLED` flag are the two kill switches. Its
deploy-role statements are a separate inline policy,
`ops/auto-deposit-schedule/staging-deploy-policy.json`, attached once by the owner. The production stack is
below. Runbook: `ops/auto-deposit-schedule.md`.

The staging stack `checksops-staging-auto-payout-schedule` (the live auto-payout job, job
`auto-payout`, every 10 minutes at minute 5: it pays the stakeholders of cleared checks, through
the provider sandbox on staging; template `aws/staging/auto-payout-schedule.yaml`, sha256 pinned
in `scripts/deployment-guard/staging-auto-payout-schedule.mjs`) is created, paused and resumed
through `guarded-staging-auto-payout-schedule.yml` the same way as the auto-deposit schedule
above: `create` needs the stack, role and schedule absent, the platform-owner
`actor_application_user_id`, 1 to 25 `tenant_ids` (lower-case UUIDs, no duplicates; neither has
a default or is committed) and `CREATE AUTO PAYOUT SCHEDULE IN STAGING`; `set-state` needs
`PAUSE ...` or `RESUME AUTO PAYOUT SCHEDULE IN STAGING`. Each phrase is compared whole, so the
dry run schedule's phrases are refused here and these are refused there. The
`staging-auto-payout-schedule` lease and a KMS-signed `cloudformation` receipt bind the whole
snapshot and the pinned template with the actor id and tenant ids, or the target state. Pausing
the schedule and the function's `AWS_AUTO_PAYOUT_ENABLED` flag are the two kill switches. Its
deploy-role statements are a separate inline policy,
`ops/auto-payout-schedule/staging-deploy-policy.json`, attached once by the owner. The production stack is
below. Runbook: `ops/auto-payout-schedule.md`.

The production stack `checksops-production-endorsement-reminders-schedule` (the same job on the
prep Lambda; template `aws/production/endorsement-reminders-schedule.yaml`, sha256 pinned in
`scripts/deployment-guard/production-endorsement-reminders-schedule.mjs`) is created, paused and
resumed through `guarded-production-endorsement-reminders-schedule.yml` the same way: `create`
needs the stack, role and schedule absent, a staging acceptance reference and
`CREATE ENDORSEMENT REMINDER SCHEDULE IN PRODUCTION`; `set-state` needs `PAUSE ...` or
`RESUME ENDORSEMENT REMINDER SCHEDULE IN PRODUCTION`. The
`production-endorsement-reminders-schedule` lease and a KMS-signed `cloudformation` receipt bind
the whole snapshot and the pinned template or target state. Its deploy-role statements are a
separate inline policy,
`aws/production-lambda-overlay/policies/endorsement-reminders-schedule-policy.json`, attached
once by the owner. Runbook: `ops/endorsement-reminders-schedule.md`.

The production stack `checksops-production-auto-deposit-dry-run-schedule` (the daily, read-only auto-deposit dry run, job `auto-deposit-dry-run`, on the
prep Lambda; template `aws/production/auto-deposit-dry-run-schedule.yaml`, sha256 pinned in
`scripts/deployment-guard/production-auto-deposit-dry-run-schedule.mjs`) is created, paused and resumed through
`guarded-production-auto-deposit-dry-run-schedule.yml` the same way as its staging twin, behind the production
gate: `create` needs the stack, role and schedule absent, the platform-owner
`actor_application_user_id`, 1 to 25 `tenant_ids` (neither has a default or is committed), a
staging acceptance reference and `CREATE AUTO DEPOSIT DRY RUN SCHEDULE IN PRODUCTION`; `set-state` needs a
staging acceptance reference and `PAUSE ...` or `RESUME AUTO DEPOSIT DRY RUN SCHEDULE IN PRODUCTION`. The
staging phrases are refused here. The `production-auto-deposit-dry-run-schedule` lease and a KMS-signed
`cloudformation` receipt bind the whole snapshot and the pinned template with the actor id and
tenant ids, or the target state. Pausing the schedule and the function's `AWS_AUTO_DEPOSIT_DRY_RUN_ENABLED` flag are
the two kill switches. Its deploy-role statements are a separate customer-managed policy,
`aws/production-lambda-overlay/policies/auto-deposit-dry-run-schedule-policy.json`, attached once by the owner
as `ChecksOpsProductionAutoDepositDryRunScheduleDeploy`. Runbook: `ops/auto-deposit-dry-run-schedule.md`.

The production stack `checksops-production-auto-payout-dry-run-schedule` (the read-only auto-payout dry run, job `auto-payout-dry-run`, every 30 minutes, on the
prep Lambda; template `aws/production/auto-payout-dry-run-schedule.yaml`, sha256 pinned in
`scripts/deployment-guard/production-auto-payout-dry-run-schedule.mjs`) is created, paused and resumed through
`guarded-production-auto-payout-dry-run-schedule.yml` the same way as its staging twin, behind the production
gate: `create` needs the stack, role and schedule absent, the platform-owner
`actor_application_user_id`, 1 to 25 `tenant_ids` (neither has a default or is committed), a
staging acceptance reference and `CREATE AUTO PAYOUT DRY RUN SCHEDULE IN PRODUCTION`; `set-state` needs a
staging acceptance reference and `PAUSE ...` or `RESUME AUTO PAYOUT DRY RUN SCHEDULE IN PRODUCTION`. The
staging phrases are refused here. The `production-auto-payout-dry-run-schedule` lease and a KMS-signed
`cloudformation` receipt bind the whole snapshot and the pinned template with the actor id and
tenant ids, or the target state. Pausing the schedule and the function's `AWS_AUTO_PAYOUT_DRY_RUN_ENABLED` flag are
the two kill switches. Its deploy-role statements are a separate customer-managed policy,
`aws/production-lambda-overlay/policies/auto-payout-dry-run-schedule-policy.json`, attached once by the owner
as `ChecksOpsProductionAutoPayoutDryRunScheduleDeploy`. Runbook: `ops/auto-payout-dry-run-schedule.md`.

The production stack `checksops-production-auto-deposit-schedule` (the live auto-deposit job, job `auto-deposit`, every 10 minutes: it submits real check deposits through Check Alt, on the
prep Lambda; template `aws/production/auto-deposit-schedule.yaml`, sha256 pinned in
`scripts/deployment-guard/production-auto-deposit-schedule.mjs`) is created, paused and resumed through
`guarded-production-auto-deposit-schedule.yml` the same way as its staging twin, behind the production
gate: `create` needs the stack, role and schedule absent, the platform-owner
`actor_application_user_id`, 1 to 25 `tenant_ids` (neither has a default or is committed), a
staging acceptance reference and `CREATE AUTO DEPOSIT SCHEDULE IN PRODUCTION`; `set-state` needs a
staging acceptance reference and `PAUSE ...` or `RESUME AUTO DEPOSIT SCHEDULE IN PRODUCTION`. The
staging phrases are refused here. The `production-auto-deposit-schedule` lease and a KMS-signed
`cloudformation` receipt bind the whole snapshot and the pinned template with the actor id and
tenant ids, or the target state. Pausing the schedule and the function's `AWS_AUTO_DEPOSIT_ENABLED` flag are
the two kill switches. Its deploy-role statements are a separate customer-managed policy,
`aws/production-lambda-overlay/policies/auto-deposit-schedule-policy.json`, attached once by the owner
as `ChecksOpsProductionAutoDepositScheduleDeploy`. Runbook: `ops/auto-deposit-schedule.md`.

The production stack `checksops-production-auto-payout-schedule` (the live auto-payout job, job `auto-payout`, every 10 minutes at minute 5: it pays the stakeholders of cleared checks through the production Moov send, on the
prep Lambda; template `aws/production/auto-payout-schedule.yaml`, sha256 pinned in
`scripts/deployment-guard/production-auto-payout-schedule.mjs`) is created, paused and resumed through
`guarded-production-auto-payout-schedule.yml` the same way as its staging twin, behind the production
gate: `create` needs the stack, role and schedule absent, the platform-owner
`actor_application_user_id`, 1 to 25 `tenant_ids` (neither has a default or is committed), a
staging acceptance reference and `CREATE AUTO PAYOUT SCHEDULE IN PRODUCTION`; `set-state` needs a
staging acceptance reference and `PAUSE ...` or `RESUME AUTO PAYOUT SCHEDULE IN PRODUCTION`. The
staging phrases are refused here. The `production-auto-payout-schedule` lease and a KMS-signed
`cloudformation` receipt bind the whole snapshot and the pinned template with the actor id and
tenant ids, or the target state. Pausing the schedule and the function's `AWS_AUTO_PAYOUT_ENABLED` flag are
the two kill switches. Its deploy-role statements are a separate customer-managed policy,
`aws/production-lambda-overlay/policies/auto-payout-schedule-policy.json`, attached once by the owner
as `ChecksOpsProductionAutoPayoutScheduleDeploy`. Runbook: `ops/auto-payout-schedule.md`.

The production stack `checksops-production-onboarding-keys` (KMS keys
`alias/checksops-production-compliance-documents` and `alias/checksops-production-moov-onboarding-pii`;
template `aws/production/onboarding-keys.yaml`, sha256 pinned in
`scripts/deployment-guard/production-onboarding-keys.mjs`) is created through
`guarded-production-onboarding-keys.yml`: `inspect` is read-only; `create` needs the stack and both
aliases absent, the prep Lambda unchanged and `CREATE ONBOARDING KEYS IN PRODUCTION`, takes the
`production-onboarding-keys` lease and a KMS-signed `cloudformation` receipt that binds the whole
snapshot, the stack and both aliases. There is no update or delete mode; the writer never retries
or deletes. The deploy role has no rights for it until an operator attaches the `*OnboardingKeys*`
statements once (owner-approved, manual). Setting `COMPLIANCE_DOCUMENTS_KMS_KEY_ARN` and
`MOOV_ONBOARDING_PII_KMS_KEY_ARN` on the Lambda is a later `guarded-production-lambda-config.yml`
change. Runbook: `ops/production-onboarding-keys.md`.
It reports the requested repository member as `PRESENT` (with its SHA-256) or
`ABSENT`, alongside the live Lambda CodeSha256 and RevisionId. Absence is not
deployment authorization. For `apply`, explicitly select `add` for an absent
member or `replace` for a present member; REPLACE still requires the exact
reviewed live member SHA-256. Both require the approved main commit, a lease,
and a KMS-signed receipt bound to a fresh live fingerprint. Issuance also attaches
the local issuer HMAC used as the single-use consumption key; authorization
verifies both the HMAC and the pinned KMS signature before consumption. The receipt owns
exactly one member in `owned_member_ops.add` or `.replace`, never both.
Only the official overlay writer mutates the current live ZIP, preserving all
unrelated member contents and refusing member appearance or fingerprint drift.

`sql_before` holds apply in staging too. A member whose entry in
`ops/deployment-guard/production-api-overlay-plan.json` names `sql_before` is refused
(`DEPLOYMENT_COLLISION`, before any AWS call, lease or receipt) until that SQL file is recorded
with `verified_live: true` in `ops/deployment-guard/staging-sql-live.json`, the staging
equivalent of the plan's `sql_prerequisites[].verified_live` (a missing entry counts as not
live). `inspect` reports the hold (`sql_before`). Record a staging apply there only in a
reviewed change that names the guarded staging SQL executor run.

For source reconciliation, `inspect` with `export_live_member: true` uploads the
live `.mjs`/`.js` member's exact bytes as a 1-day artifact. The bytes are
re-hashed against the inspected SHA-256, and the export is refused if the member
is absent or carries key material. `apply` refuses it before any AWS call.

Never:

- `aws lambda update-function-code` directly
- `aws s3 sync` / `aws s3 cp` of `index.html` or `dist/`
- CloudFront invalidation as a reclaim
- `sam deploy` of a thin `aws/template.yaml` over a live overlay Lambda
- restore / reclaim staging or production

## Phase 1 analysis (read-only, completed before implement)

### A. Existing deployment scripts

In-repo writers that can change Lambda, S3, CloudFront, or SQL:

- `aws/cutover/scripts/hardening-batch3-apply.mjs` / `hardening-batch4-apply.mjs` — live ZIP overlay + `UpdateFunctionCode` on `checksops-production-prep-api` without RevisionId CAS
- `aws/origin-verify/apply-gate3a.mjs` — production authorizer `UpdateFunctionCode`
- `aws/origin-verify/apply-gate3b.mjs` / `operator-apply-gate3b.mjs` — CloudFront distribution update
- `aws/cloudfront/apply-step1.mjs` — CloudFront function + distribution update
- `scripts/staging-partner-integrity-inspect.mjs` / `scripts/c1c-partner-share-aws-inspect.mjs` — oneshot Lambda create/update
- `aws/db-copy/rehearsal/scripts/bridge-db-rehearsal.mjs` / `aws/write-path/scripts/run-parity-schema-rehearsal.mjs` — rehearsal oneshots
- `aws/storage/*.mjs` / `bridge-storage-copy.mjs` — `s3api put-object`
- `scripts/run-hosted-tax-profile-containment.mjs` — authorized hosted SQL
- `aws/cutover/scripts/hardening-batch5-apply.mjs` — CloudFormation monitoring stack

There is **no** centralized SPA upload script in `scripts/`; production SPA
safety today is fingerprint-only in `scripts/lib/production-spa-baseline.mjs`.

### B. Existing release locks / safeguards

Reuse; do not duplicate:

- `ops/release-locks/*`
- `scripts/lib/release-locks.mjs`
- `scripts/production-deploy-guard.mjs`
- `scripts/lib/production-spa-baseline.mjs`
- `.github/workflows/release-locks.yml`

### C. Existing protected-path mechanisms

`ops/release-locks/protected-paths.json` + PR overlap. Protects **git paths**,
not live ZIP members or index.html bytes.

### D. Existing accepted-contract mechanisms

Scattered tests (`aws/tests/*`, OCR lock tests, financial write tests). No
extensible deploy-time contract registry existed.

### E. Direct AWS deployment bypasses

See `bypass-inventory.json`. Classification: SAFE / NEEDS_GUARD / LEGACY/BYPASS.

### F. Staging / production deployment targets

- Lambda: `checksops-staging-api`, `checksops-production-prep-api`
- SPA: staging.checksops.com, checksops.com / `E1B0ZWWO5559U5` / `checksops-production-frontend-806168576068`
- SQL: staging and production application DBs (release-lock ledger + hosted wrapper)

### G. What can be reused

Release-lock fingerprints, production SPA pins, SQL ledger hashes, existing
contract test files (referenced, not copied).

### H. Proposed minimal architecture (implemented)

Sibling of release-locks:

```
ops/deployment-guard/          registries + inventory + this README
scripts/deployment-guard/      official CLIs + pure evaluators
aws/tests/deployment-guard.test.mjs
.cursor/rules/deployment-guard.mdc
AGENTS.md
```

All evaluators are injectable and default to a forbidden AWS adapter.

### I. Files added / changed

Added only. No edits to `ops/release-locks/*`, existing apply scripts, or
feature branches. Local lease state is `.deployment-guard/` (gitignored).

### J. Migration plan for existing deployment scripts

1. Keep scripts in tree (do not delete).
2. Classify in `bypass-inventory.json`.
3. Shared-target writers call `enforceScriptGuard` / `enforceSharedLambdaTarget`
   / `enforceS3Target` before AWS mutation.
4. Overlay scripts must pass through `evaluateLambdaOverlay` (owned members +
   fresh live ZIP + RevisionId CAS) before `UpdateFunctionCode`.
5. Direct invocation without a receipt fails with `DEPLOYMENT_GUARD_REQUIRED`.

## Phase 2 — repository enforcement

Inventoried writers cannot mutate a shared target unless a short-lived
machine-readable receipt exists. Receipts live under
`.deployment-guard/receipts/${environment}::${component}.json` and bind:

- `workstream_id`
- `target_environment`
- `target_component`
- `commit`
- `deployment_type`
- `preflight_live_fingerprint`
- `lease`
- `expiry` (15 minutes default, 60 minutes max)

A staging Lambda receipt cannot authorize staging SPA or production.
`CHECKSOPS_DEPLOYMENT_GUARD_APPLY`, `CHECKSOPS_DEPLOYMENT_GUARD_BYPASS`, and
`CHECKSOPS_SKIP_DEPLOYMENT_GUARD` are not bypasses.

Receipts are HMAC-SHA256-signed with a local issuer key at
`.deployment-guard/issuer.key` (gitignored, never a repo secret). Hand-written
JSON without that MAC is `RECEIPT_FORGED`. This is repository collision
protection, not an AWS security boundary: a process that can read the local
key or call `issueReceipt` after `acquireLease` can still obtain a valid
receipt. Out-of-repo AWS/CloudShell authority is a later IAM phase.

CI runs `scripts/deployment-guard/scan-bypass.mjs` against a reviewed
registry. New unregistered `update-function-code`, SPA `index.html` upload,
CloudFront mutation, CloudFormation mutate, or API Gateway route/integration
writers fail the scan.

`npm run deploy:staging` and `npm run deploy:production` are evaluate-only
guarded entrypoints. They do not write AWS.

## IAM hardening (recommendations only; not applied)

- Deny `lambda:UpdateFunctionCode` on shared functions except a dedicated
  deploy role that requires `RevisionId` compare-and-swap.
- Deny `s3:PutObject` on production `index.html` except that role.
- Deny `cloudfront:CreateInvalidation` / `UpdateDistribution` except that role.
- Do not grant Cursor oneshot roles `UpdateFunctionCode` on
  `checksops-staging-api` or `checksops-production-prep-api`.
- Keep `AWS_*_ENABLED` money flags false unless a reviewed production lock
  says otherwise.

This PR does not change IAM.

## Staging DB diagnostic approval stop

`.github/workflows/staging-db-readonly-diagnostic-deploy.yml` is disabled with a
false job condition until an independent approval boundary is configured and
verified. Do not dispatch it or deploy this diagnostic. Its `approved_commit`
input only compares a caller-supplied value with `GITHUB_SHA`; it is not an
approval record.

The current deployer is create-only, not an updater: its preflight fingerprint
requires `stack_state: must-be-absent`, it refuses a stack returned by
`DescribeStacks`, and it calls CloudFormation `CreateStack`. The diagnostic
function and a published immutable version already exist in staging (reported
for this issue; not independently queried here), so this path cannot safely
deploy to the current target. The stack is registered as a CloudFormation
target, but the generic Lambda overlay only accepts registered shared Lambda
targets; the diagnostic function is not one. Do not work around this mismatch
with CloudFormation update or an unregistered Lambda overlay.

An issue-comment/API verifier in this repository would not be an independent
gate: a principal able to change `main` can change or remove the verifier in
the same commit. Comment records also do not provide an atomic one-time claim
that prevents concurrent or replayed deployment attempts. The Deployment Guard
lease and receipt prevent target collisions; they do not establish human
approval or make the workflow verifier immutable.

Resume only after an authorized administrator establishes and independently
verifies enforcement outside this mutable workflow. Acceptable options include
a supported protected GitHub environment with required independent reviewers
and bypass disabled, or an external promotion controller with a separately
controlled verifier, atomic single-use authorization, and AWS OIDC trust bound
to that controller. Also restrict who can update `main` and the enforcement
configuration, and prevent self-approval. Before enabling any deployment,
independently review and test rejection of a wrong SHA, unapproved/self-
approving actor, replay, branch or tag mismatch, changed verifier/workflow,
missing GitHub permission, and concurrent attempts. Re-verify live staging and
AWS role policies, then separately authorize a single deployment; this
source-only change performs none of those actions.

Any future update path must first have an independently controlled approval
boundary and a dedicated target-only writer. A single reviewed `main` SHA must
be bound to that approval; the writer must freshly read the live target and
fingerprints, acquire its exact staging diagnostic lease/receipt, and compare
the fresh code SHA and revision immediately before mutation, refusing all
drift. It must update only the diagnostic function, preserve its live
configuration and all unrelated resources, verify the exact resulting code
SHA, publish and verify an immutable version, then run only the read-only
version-pinned validation. Old fingerprints are comparison evidence, never
restore authority. Independently review the AWS role and OIDC trust so they
cannot write the staging API, production, SQL, SPA, or other builds.

After review/merge, an authorized administrator must establish and test that
external approval boundary, independently inspect the live stack/function,
version, and role policies, and approve any separately reviewed updater before
any deployment. Following an authorized update, verify its emitted
`version_arn` and `code_sha256`, then update the GitHub Actions variable
`CHECKSOPS_STAGING_DB_DIAGNOSTIC_VERSION_ARN` to that exact immutable version
ARN before invoking the diagnostic. The invoke workflow's existing
`workflow_dispatch` 403 remains an external caller/app/environment permission
blocker; resolve it there without broadening workflow permissions. No current
published version or AWS configuration was read by this source-only change.

The deployer and invocation contract tests
(`aws/tests/staging-db-readonly-diagnostic-deploy.test.mjs` and
`aws/tests/staging-db-readonly-lambda-diagnostic.test.mjs`) are offline: they
cover rejection of an existing target or non-absence drift, missing approval,
version mismatch, unrelated target selection, and allowlisted diagnostic
output. They do not prove live stack state, IAM/OIDC policy, environment
reviewer configuration, or AWS apply behavior; those require fresh AWS and
GitHub administrator evidence before a future authorization.
