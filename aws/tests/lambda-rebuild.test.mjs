import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { run as preflight, validateApplyInputs, approvalPhrase } from '../../scripts/deployment-guard/github-lambda-rebuild.mjs';
import { CODES } from '../../scripts/deployment-guard/lib/errors.mjs';
import { SQL53_READONLY_INSPECT_SECRETS_SHA256 } from '../functions/api/sql53-production-readonly-inspect.mjs';
import { DEPLOYMENT_TYPES } from '../../scripts/deployment-guard/lib/identity.mjs';
import { applyLambdaRebuild, resolveCandidateZip } from '../../scripts/deployment-guard/lib/lambda-rebuild-apply.mjs';
import {
  REBUILD_DEPLOYMENT_TYPE,
  REBUILD_PLAN_REL,
  buildCandidatePackage,
  diffDependencies,
  diffMembers,
  evaluateRebuild,
  fullPackageComponent,
  loadRebuildPlan,
  packageInventory,
  parseFullPackageComponent,
  readPackage,
} from '../../scripts/deployment-guard/lib/lambda-rebuild.mjs';
import { acquireLease } from '../../scripts/deployment-guard/lib/lease.mjs';
import { issueReceipt } from '../../scripts/deployment-guard/lib/receipt.mjs';
import { writeZipMembers } from '../../scripts/deployment-guard/lib/zip-members.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const SHA = 'a'.repeat(40);
const NOW = Date.parse('2026-10-21T12:00:00.000Z');
const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

// The first 2026-10-21 rebuilds are applied: the history[0] of each section records them, and their
// accepted hashes are the bytes those rebuilds put live (sha256 at the inspect's main_commit) and stay
// as recorded evidence. Files main changed after those rebuilds are listed here, one reviewed entry
// each; every other accepted hash must still be the bytes on main. A listed path that no longer exists
// must be marked deleted. The staging section accepts every one of them from inspect 39630308266 and
// the production section from inspect 39633975144 (members or removed); see
// ops/production-lambda-rebuild.md.
const CHANGED_SINCE_APPLIED_REBUILD = {
  // Plaid/Actum/QuickBooks removal.
  'allowed-tables.json': 'changed',
  'data.mjs': 'changed',
  'financial-flags.mjs': 'changed',
  'index.mjs': 'changed',
  'provider-authz.mjs': 'changed',
  'provider-flags.mjs': 'changed',
  'provider-secrets.mjs': 'changed',
  'providers/actum.mjs': 'deleted',
  'providers/hmac.mjs': 'changed',
  'providers/moov.mjs': 'changed',
  'providers/plaid-sandbox.mjs': 'deleted',
  'providers/plaid.mjs': 'deleted',
  'providers/quickbooks.mjs': 'deleted',
  'sandbox-credentials.mjs': 'changed',
  'sandbox.mjs': 'changed',
};
// Files main changed after the second rebuilds were applied (staging run 39633656412 of main fd1e059b5,
// production run 39636816351 of main e4daedefe, both live at CodeSha256 Bh/f7zaI...), one reviewed
// entry each. The applied sections keep their recorded hashes as evidence: a listed file is either
// absent from a section, or a member whose accepted hash (the bytes those rebuilds put live) is no
// longer main's bytes. Each environment takes the new bytes through the overlay plan (where they are
// members) or a new inspect and plan section. checkalt-eligibility.mjs reached staging and production
// through the #1124 overlay runs (staging 39662525342, production 39663019340); the third staging
// section (inspect 39663300105) and the third production section (inspect 39666717878) accept
// providers/webhooks.mjs and add providers/moov-transfer-webhook.mjs.
const CHANGED_SINCE_SECOND_REBUILD = {
  // Check Alt eligibility SELECT without front_image_deposit_path (an overlay plan REPLACE member).
  'providers/production/checkalt-eligibility.mjs': 'changed',
  // Moov transfer returns (#1116): production transfer.* events go to providers/moov-transfer-webhook.mjs.
  'providers/webhooks.mjs': 'changed',
  // Check Alt approve reconcile history fix (2026-10-22): changed after the third rebuild
  // (production run 39669873076 of main 008af40e2), taken through the production overlay plan
  // (REPLACE members), not a rebuild section.
  'providers/production/checkalt-poll.mjs': 'changed',
  'providers/production/checkalt-status-read.mjs': 'changed',
  // Check Alt scheduled status check (2026-10-22): the reconcile job runs as the platform-owner
  // actor with per-row savepoints, and scheduled.mjs accepts the EventBridge Scheduler direct
  // invocation; both REPLACE members of the production overlay plan, not a rebuild section.
  'providers/production/checkalt-status-reconcile.mjs': 'changed',
  'scheduled.mjs': 'changed',
  // Referral billing credit (2026-10-23, SQL 111): a REPLACE member of the production overlay plan,
  // not a rebuild section.
  'tenant-billing-engine.mjs': 'changed',
  // Refer & Earn routes (2026-10-23, SQL 111): REPLACE members of the production overlay plan,
  // not a rebuild section.
  'data.mjs': 'changed',
  'workflow-rpc.mjs': 'changed',
  // Production Invoices (2026-10-22): providers.mjs routes moov-invoice to the added
  // providers/production/moov-invoice.mjs before the production hard block; a REPLACE member of
  // the production overlay plan, not a rebuild section.
  'providers.mjs': 'changed',
  // Platform Finance P&L accuracy (2026-10-23): calendar-month buckets, production money only;
  // a REPLACE member of the production overlay plan, not a rebuild section.
  'providers/parity/platform-finance.mjs': 'changed',
  // Moov payees (2026-10-23, SQL 113): the catalog adds moov-recipient-link-resend and opens
  // homeowner-bank-link-send for the added providers/payees handlers; a REPLACE member of the
  // production overlay plan when it is deployed, not a rebuild section.
  'providers/catalog.mjs': 'changed',
  // Write echo secret columns (2026-10-24): handleWrite strips the written table's secret columns
  // (the added secret-columns.mjs) from the rows it returns; a REPLACE member of the production
  // overlay plan when it is deployed, not a rebuild section.
  'write.mjs': 'changed',
  // Production email to every recipient (2026-10-25): SES mode on production delivers every
  // recipient instead of the staging allowlist; a REPLACE member of the production overlay plan,
  // not a rebuild section.
  'email-policy.mjs': 'changed',
  // Pen test PT-47865 (2026-11-25, planning only): /health tells an anonymous caller only {"status":"ok"} and every
  // response carries the hardening headers (index.mjs); the retired /auth/login reply names no sign-in method
  // (auth-cognito.mjs). Rebuild-only changes (see OVERLAY_PLAN_CHANGES). The tenth staging section (inspect 45623998343)
  // lists both, with authorization.mjs, and is applied (run 45628951828); the tenth production section (inspect
  // 45630323564) lists the same three and is applied (run 45633410707).
  'index.mjs': 'changed',
  'auth-cognito.mjs': 'changed',
  // Endorsement request wording (2026-11-25, planning only): the email says who is asking, why the reader is a
  // payee and how to reach the company, after requests landed in Gmail spam with SPF, DKIM and DMARC passing.
  // A rebuild-only change (see OVERLAY_PLAN_CHANGES). The eleventh staging section (inspect 45659053880) lists it and
  // is applied (run 45664041653); the eleventh production section (inspect 45664834020) lists it and is applied
  // (run 45672485106), so both environments have these bytes.
  'email-templates.mjs': 'changed',
  // Stakeholder settings edit (2026-10-25): WRITE_ALLOWLIST.stakeholder_accounts for Settings >
  // Stakeholder Accounts (remove a non-payee, change type); a REPLACE member of the production
  // overlay plan, not a rebuild section.
  'write-allowlist.mjs': 'changed',
  // DB validator SQL 120 triggers (2026-10-27): the two usage-event triggers SQL 120 added join the
  // justified public trigger set (182); deployed to staging by the guarded overlay, not a rebuild
  // section. SQL 121 and SQL 123 (#1338) raised it to 184; a REPLACE member of the production
  // overlay plan (2026-10-28). SQL 143's trigger raised it to 185 (planned REPLACE, 2026-11-05); SQL 152's two triggers to 187 (planned REPLACE, 2026-11-11); SQL 154's two to 189 and SQL 155's to 190 (planned REPLACE, 2026-11-11); SQL 168's two to 192 (planned REPLACE, 2026-11-16); SQL 176's five to 197 (planned REPLACE, 2026-12-03); SQL 180's one to 198 (planned for the full-package rebuild, 2026-12-06); SQL 187's one to 199 (planned REPLACE, 2026-12-08, held on SQL 187); SQL 195's one to 200 (planned REPLACE, 2026-12-15, held on SQL 195).
  'db-readonly-validate.mjs': 'changed',
  // Check reconciliation tenant scope (2026-10-29, security audit finding 4): a non-owner keeps only
  // the stuck checks of its own tenants (get_stuck_checks returns no tenant_id); a REPLACE member of
  // the production overlay plan, not a rebuild section.
  'check-reconciliation.mjs': 'changed',
  // Endorsement email to every recipient (2026-10-29): on production the Resend endorsement mailer
  // sends to every recipient and keeps every CC; a REPLACE member of the production overlay plan,
  // not a rebuild section.
  'endorsement-parity.mjs': 'changed',
  // Homeowner portal signing (2026-10-29, SQL 127): the portal pair {ledger_token, signer_id} signs
  // documents (signature-submit.mjs, now importing storage.mjs) and an expired homeowner signer stays
  // listed (homeowner-signing-integration.mjs); REPLACE members of the production overlay plan, not a
  // rebuild section.
  'signature-submit.mjs': 'changed',
  'homeowner-signing-integration.mjs': 'changed',
  // Moov webhook body confirmation (2026-10-31, security audit finding): Collection V2 settlement
  // matches the ` · moov:<id>` notes token exactly instead of LIKE '%id%'; a REPLACE row of the
  // production overlay plan, not a rebuild section.
  'tenant-collection-v2-settlement.mjs': 'changed',
  // Money-write flag (2026-10-31, security audit finding 14, step 1 of 2): the money-table writers
  // set the server-only request.money_write flag (the added money-write-flag.mjs) before they
  // write; REPLACE rows of the production overlay plan where they are members, otherwise a later
  // rebuild, not a rebuild section. (tenant-billing-engine.mjs and
  // tenant-collection-v2-settlement.mjs are listed above.)
  'invoice-provider.mjs': 'changed',
  'mortgage-ops-usage.mjs': 'changed',
  'providers/parity/moov-functions.mjs': 'changed',
  'providers/production/moov-wallet-sync.mjs': 'changed',
  'tenant-billing-handlers.mjs': 'changed',
  'tenant-collection-v2.mjs': 'changed',
  'tenant-collection-v2-uat.mjs': 'changed',
  'tenant-settings-handlers.mjs': 'changed',
  // Money step-up window (2026-10-31, security audit finding 7): every money step-up must be
  // verified within 15 minutes; a REPLACE row of the production overlay plan, not a rebuild section.
  'providers/production/moov-fund-authz.mjs': 'changed',
  // OCR payee address split (2026-11-06, production check 2f676a72): the payee names stay on
  // payee_line and the scanned mailing address goes to payee_address; REPLACE rows of the production
  // overlay plan, not a rebuild section.
  'ocr-parse.mjs': 'changed',
  'check-ocr-provider.mjs': 'changed',
  'ocr-descriptive-persist.mjs': 'changed',
  // Settlement bank (2026-11-12, owner: Condition One's settlement bank showed nothing): a failing
  // Moov read no longer fails the whole sweep snapshot; the bank from the database still shows. A
  // rebuild-only change (see OVERLAY_PLAN_CHANGES), not a member of the current rebuild section.
  'providers/parity/sweep-read.mjs': 'changed',
  // Delete Check keeps a deleted check's charges (2026-11-16, planning only): workflow-delete-check.mjs (do_not_overlay,
  // not routed) follows the deployed delete's rule by importing workflow.mjs's helper. A rebuild-only change (see
  // OVERLAY_PLAN_CHANGES), not a member of the current rebuild section; workflow.mjs itself is an overlay REPLACE row.
  'workflow-delete-check.mjs': 'changed',
  // Secrets Manager reads cached per container for five minutes (2026-11-17 cost review, item 3, planning only):
  // one GetSecretValue per secret per TTL instead of one per request. sql53-production-readonly-inspect.mjs
  // changes with it because it pins the bytes of secrets.mjs (SQL53_READONLY_INSPECT_SECRETS_SHA256).
  // Rebuild-only changes (see OVERLAY_PLAN_CHANGES), not members of the current rebuild section.
  'secrets.mjs': 'changed',
  'sql53-production-readonly-inspect.mjs': 'changed',
  // JWKS check text (2026-11-17, planning only): the `networking` string of /authorization/jwks-check said PrivateLink
  // after the Cognito interface endpoint was removed. A rebuild-only change (see OVERLAY_PLAN_CHANGES), not a member of
  // the current rebuild section: live still returns the old text until the next rebuild.
  'authorization.mjs': 'changed',
  // Contractor payee is a required signer (2026-11-18, planning only; owner: "Required like the insured"): a contractor
  // row is satisfied only when signed or waived. A REPLACE row of the production overlay plan (see OVERLAY_PLAN_CHANGES),
  // placed before check-endorsement.mjs, its only importer; not a member of the current rebuild section.
  'endorsement-completion.mjs': 'changed',
  // (Bedrock helper, 2026-12-14, listed package.json and package-lock.json here as changed. The Bedrock removal plan,
  // 2026-12-16, puts both back to the bytes the first rebuild sections accepted, so they are no longer listed.)
  // Automatic payout sweep save (2026-12-16, planning only): the sweep save sends the provider's shape and binds the
  // production context behind AWS_MOOV_SWEEP_WRITE_PRODUCTION_ENABLED. A REPLACE row of the production overlay plan (see
  // OVERLAY_PLAN_CHANGES), not a member of the current rebuild section.
  'providers/parity/moov-onboard.mjs': 'changed',
  // Negative Moov wallet balance (2026-12-18, planning only): a provider balance below zero is saved as 0. A REPLACE row of
  // the production overlay plan (see OVERLAY_PLAN_CHANGES), not a member of the current rebuild section.
  'providers/parity/moov-wallet.mjs': 'changed',
};
// Members of the current (third) rebuild sections that main changed after those rebuilds were
// applied (staging run 39666390516, production run 39669873076 of main 008af40e2). The sections keep
// the accepted hash they recorded as evidence; the new bytes go through the production overlay plan.
const CHANGED_SINCE_THIRD_REBUILD = new Set([
  // Moov webhook body confirmation (2026-10-31): a REPLACE row of the production overlay plan.
  'providers/webhooks.mjs',
]);
const assertThirdSectionAccepted = (apiRoot, name, accepted) => {
  const onMain = sha256(fs.readFileSync(path.join(apiRoot, name)));
  if (CHANGED_SINCE_THIRD_REBUILD.has(name)) assert.notEqual(onMain, accepted, `${name} is listed as changed since the third rebuild but main still has the accepted bytes`);
  else assert.equal(onMain, accepted, name);
};
// Members of the tenth sections (pen test API hardening; staging apply 45628951828, production apply 45633410707) that main
// changed since. The sections keep the accepted hash they recorded as evidence; the new bytes reach a function only with
// a later reviewed deploy.
const CHANGED_SINCE_TENTH_SECTION = new Set([
  // Push sender (2026-12-03, owner "build the push sender"): index.mjs routes the EventBridge Scheduler job 'push-send'
  // to push-sender.mjs (off unless AWS_PUSH_SENDER_ENABLED is 'true'). Not deployed by that change: staging has it from its
  // overlay (run 47198779715); the twelfth production section (inspect 47207508363, applied by run 47216240312) lists it.
  'index.mjs',
]);
const assertTenthSectionAccepted = (apiRoot, name, accepted) => {
  const onMain = sha256(fs.readFileSync(path.join(apiRoot, name)));
  if (CHANGED_SINCE_TENTH_SECTION.has(name)) assert.notEqual(onMain, accepted, `${name} is listed as changed since the tenth section but main still has the accepted bytes`);
  else assert.equal(onMain, accepted, name);
};
// Members of the fourth production rebuild section (apply run 41469896446, 2026-11-02) that main changed after
// it was applied. The section keeps the accepted hash it recorded as evidence; the new bytes go through the
// production overlay plan, whose row expects the bytes the rebuild put live.
const CHANGED_SINCE_FOURTH_PRODUCTION_REBUILD = new Set([
  // Public marketing demo request (2026-11-05): the Class A name demo-request routed to public-demo-request.mjs.
  'app-services.mjs',
  // Login MFA (2026-11-06): the login.mfa step-up binding and loginMfa in /auth/mfa/status.
  'auth-financial-totp.mjs',
  // Fee pull savepoints (production incident 2026-11-06): every pull statement after the provider call under its
  // own savepoint, and a Moov 409 idempotent replay recorded as the leg.
  'tenant-billing-engine.mjs',
  'tenant-collection-v2.mjs',
  // Starter Package (2026-11-10, SQL 151, planning only): tenant-billing-admin update passes starter_package.
  'tenant-billing-handlers.mjs',
  // Second mortgage company fee (2026-11-11, SQL 153, planning only): the 2nd company's accept records the check's
  // normal charge and the flat $5. Not an overlay member: it reaches a function only with a rebuild.
  'mortgage-ops-usage.mjs',
  // Contractor payee can be sent the endorsement request (2026-11-18, planning only): send_endorsement_request no
  // longer refuses a contractor payee. The row expects edd20078, the bytes this rebuild put live (the endorsement
  // link expiry change); before this plan it recorded 7c6ae301, the recording error this section's notes describe.
  'check-endorsement.mjs',
  // Invoice resend (2026-12-03, owner "i also need to be able to resend invoices"): resend of an invoice the provider
  // already sent emails the customer from ChecksOps instead of the provider PATCH it refuses. Not an overlay member: it
  // reaches a function only with a rebuild, whose sections are written from their own inspects.
  'invoice-provider.mjs',
]);
// Members of the fourth staging section (history[3], inspect 41311016111) that main changed since: the section keeps
// the accepted hash it recorded as evidence; the new bytes are the fifth staging section's (inspect 43207489743).
const CHANGED_SINCE_FOURTH_STAGING_SECTION = new Set([
  // Second mortgage company fee (2026-11-11, SQL 153, planning only).
  'mortgage-ops-usage.mjs',
  // Invoice resend (2026-12-03): the provider-sent invoice is emailed by ChecksOps. Reaches a function only with a rebuild.
  'invoice-provider.mjs',
]);
// Of those, the members whose overlay REPLACE has since been applied in production and recorded: the row expects main's
// bytes and names the applied record, whose previous_manifest (the planning manifest) started from the rebuild's bytes.
// Fee pull savepoints: production runs 42302929689 and 42303279340 (2026-11-06). Public demo request: production run
// 42105010522 (2026-11-05, recorded 2026-11-10).
const APPLIED_SINCE_FOURTH_PRODUCTION_REBUILD = {
  'app-services.mjs': 'aws/tests/fixtures/production-public-demo-request-applied-manifest-2026-11-05.json',
  'tenant-billing-engine.mjs': 'aws/tests/fixtures/production-fee-pull-savepoints-applied-manifest-2026-11-06.json',
  'tenant-collection-v2.mjs': 'aws/tests/fixtures/production-fee-pull-savepoints-applied-manifest-2026-11-06.json',
  // Contractor payee endorsement (2026-11-18): production run 44320098887 applied it, VERIFIED (re-inspect run 44320302787).
  'check-endorsement.mjs': 'aws/tests/fixtures/production-contractor-payee-endorsement-api-applied-manifest-2026-11-18.json',
};
// Transfer to bank (2026-11-13, owner "Start the transfer to bank API"): app-services.mjs, providers.mjs, providers/catalog.mjs
// and providers/moov-status-catch-up.mjs change and wallet-withdraw-limits.mjs, fed-holidays.mjs and
// providers/production/moov-wallet-withdraw.mjs are added. Planning only: the overlay plan rows (this manifest) keep main's bytes
// accepted from the bytes each row recorded live; the change is intended for the next full-package rebuild, whose staging and
// production sections are written from their own inspects. The seventh staging section (inspect 43458069245) lists all seven;
// no applied section does.
const TRANSFER_TO_BANK_MANIFEST = 'aws/tests/fixtures/production-wallet-transfer-to-bank-manifest-2026-11-13.json';
// Vendor payments API (2026-11-13, owner "Start the vendor payments API and screens"): providers/production/moov-send.mjs,
// workflow-rpc.mjs and tenant-billing-handlers.mjs REPLACE their applied bytes through the production overlay plan (held on
// SQL 165 / SQL 165 / SQL 154, unchanged), planning only. Not a member of any recorded rebuild section; the history checks read each row
// as it stood before that plan (vendorApiPre).
const VENDOR_API_MANIFEST = 'aws/tests/fixtures/production-vendor-payments-api-manifest-2026-11-13.json';
// Applied 2026-11-14 (production runs 43548581455, 43548654658 and 43548826506, VERIFIED): the three rows expect main's bytes
// and name the applied record, whose previous_manifest is the planning manifest. vendorApiRecordPre reads such a row as it
// stood before those applies (the planning row); vendorApiPre reads it as it stood before the plan.
const VENDOR_API_APPLIED_MANIFEST = 'aws/tests/fixtures/production-vendor-payments-api-applied-manifest-2026-11-14.json';
const vendorApiRecordPre = (row) => {
  if (!row || row.manifest !== VENDOR_API_APPLIED_MANIFEST) return row;
  const applied = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, VENDOR_API_APPLIED_MANIFEST), 'utf8')).members;
  const entry = Object.values(applied).find((e) => e.accepted_sha256 === row.accepted_sha256 && e.live_sha256 === row.expected_live_sha256);
  assert.ok(entry, 'a vendor payments API applied row names its record entry');
  const planned = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, entry.previous_manifest), 'utf8')).members;
  const plannedEntry = Object.values(planned).find((e) => e.accepted_sha256 === row.accepted_sha256);
  assert.ok(plannedEntry, 'the applied record chains to its planning entry');
  return { ...row, expected_live_sha256: plannedEntry.live_sha256, manifest: entry.previous_manifest };
};
// No additional-check charge in the API (2026-11-14, owner 2026-11-12 "There will be no more $5 charge ... do not allow
// that charge to occur"; SQL 160 live): tenant-billing-engine.mjs REPLACEs its applied bytes through the production overlay
// plan (SQL 154 hold unchanged), planning only. mortgage-ops-usage.mjs carries the same change and is not an overlay
// member: it reaches a function only with a full-package rebuild. noAdditionalPre reads a row as it stood before that plan
// (vendorApiPre, which reads further back, applies it first). The eighth sections (staging inspect 43602853354, applied
// 43604345243; production inspect 43604759009, applied 43606264549) list both with these bytes; no earlier section does.
const NO_ADDITIONAL_MANIFEST = 'aws/tests/fixtures/production-no-additional-check-api-manifest-2026-11-14.json';
// Mortgage Desk set monitoring API (2026-11-14, owner 2026-11-14 "Mortgage agent needs to be able to change the claim from
// monitor to not monitored, so the tenants see that type of update"; SQL 166): mortgage-desk-return.mjs (its row moves from
// the SQL 122 ADD to a REPLACE) and workflow-rpc.mjs REPLACE their applied bytes through the production overlay plan, both
// held on SQL 166, planning only. Not a member of any recorded rebuild section: the eighth sections count both as same (live
// with their applied bytes). deskMonitoringPre reads a row as it stood before that plan; noAdditionalPre applies it first.
const DESK_MONITORING_MANIFEST = 'aws/tests/fixtures/production-desk-set-monitoring-api-manifest-2026-11-14.json';
const DESK_MONITORING_PREVIOUS_ROWS = Object.freeze({
  'mortgage-desk-return.mjs': Object.freeze({
    operation: 'add', expected_live_sha256: null, sql_before: 'aws/workflows/sql/122_mortgage_desk_return_to_tenant.sql',
    manifest: 'aws/tests/fixtures/production-mortgage-desk-return-manifest-2026-10-27.json',
  }),
  // workflow-rpc.mjs moved on from the Claim Ledger relink row (#1911, held on SQL 167): its accepted bytes carry both RPCs.
  'workflow-rpc.mjs': Object.freeze({
    operation: 'replace', sql_before: 'aws/workflows/sql/167_claim_ledger_relink_check.sql',
    manifest: 'aws/tests/fixtures/production-claim-ledger-relink-api-manifest-2026-11-14.json', accepted_from_manifest: true,
  }),
});
// Applied 2026-11-14 (production runs 43645016323 and 43645128104, VERIFIED): both rows expect main's bytes and name the
// applied record, whose previous_manifest is the planning manifest. deskRecordPre reads such a row as it stood before those
// applies (the planning row); deskMonitoringPre reads it as it stood before the plan.
const DESK_RELINK_APPLIED_MANIFEST = 'aws/tests/fixtures/production-desk-monitoring-relink-api-applied-manifest-2026-11-14.json';
// SQL 177 bank numbers API (2026-12-04, planning only, intended for the full-package rebuild; owner 2026-12-03 "i send a form
// direclty to check alt which is why i need to see the EIN, account and routing number."): ADD
// providers/onboarding/checkalt-reveal.mjs and REPLACE auth-financial-totp.mjs, data.mjs, secret-columns.mjs,
// providers/onboarding/handlers.mjs (its hold moves from SQL 105 to SQL 177, recorded live) and providers/catalog.mjs from
// main's bytes as their rows recorded them. No recorded rebuild section lists them yet. sql177Before is a file's bytes before
// that plan (its live_sha256 for a REPLACE, else main's); sql177RowPre reads a row as it stood before it (its previous record's
// row), and is the newest read-back, so companyTypeApiPre, and through it every older one, applies it first.
// Check Alt business unit API (SQL 179, 2026-12-04, planning only, intended for the full-package rebuild; owner 2026-12-04
// "Under each individual tenant go to integrations and add areas for FI Key, busUnitID, busUnitName."): ADD
// providers/checkalt-business-unit.mjs and REPLACE providers/production/checkalt-register.mjs (its hold moves from SQL 81 to
// SQL 179, not applied anywhere), providers/parity/checkalt-functions.mjs and providers/catalog.mjs from main's bytes as their
// rows recorded them. No applied rebuild section lists them yet (the fourteenth staging section, inspect 47448529898, accepts
// them, planning only). checkaltBuBefore is a file's bytes before that plan (its
// live_sha256 for a REPLACE, else main's); checkaltBuRowPre reads a row as it stood before it (its previous record's row), and
// is the newest read-back, so sql177RowPre, and through it every older one, applies it first.
// Check Alt tenant FI key API (2026-12-05, planning only, intended for the full-package rebuild after the IAM policy of PR
// #2215 is live; owner 2026-12-05 "Each tenant gets its on FI key, not api username and password."): ADD
// providers/checkalt-tenant-fi-key.mjs and REPLACE providers/production/checkalt-register.mjs, -poll.mjs,
// -status-reconcile.mjs, -submit.mjs, -approve.mjs, providers/parity/checkalt-functions.mjs and providers/catalog.mjs from
// main's bytes as their rows recorded them; no hold moves. No rebuild section lists them yet. tenantFiKeyBefore is a file's
// bytes before that plan (its live_sha256 for a REPLACE, else main's); tenantFiKeyRowPre reads a row as it stood before it
// (its previous record's row), and is the newest read-back, so checkaltBuRowPre, and through it every older one, applies it
// first.
const TENANT_FI_KEY_API_MANIFEST = 'aws/tests/fixtures/production-checkalt-tenant-fi-key-api-manifest-2026-12-05.json';
const TENANT_FI_KEY_API = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, TENANT_FI_KEY_API_MANIFEST), 'utf8'));
const tenantFiKeyBefore = (name, onMain) => {
  const entry = TENANT_FI_KEY_API.members[name];
  if (!entry || entry.operation !== 'replace') return onMain;
  assert.equal(entry.accepted_sha256, onMain, `${name}: main's bytes are the Check Alt tenant FI key API plan's accepted bytes`);
  return entry.live_sha256;
};
// Check Alt require own FI key (2026-12-11, planning only; owner 2026-12-11 "each tenant will have their own FI key"):
// REPLACE providers/checkalt-tenant-fi-key.mjs, providers/production/checkalt-register.mjs and -submit.mjs from the bytes the
// 2026-12-07 applied record put live (inspect runs 48863391288, 48863686496, 48863433893). No rebuild section lists the new
// bytes. ownFiKeyBefore is a file's bytes before that plan (its live_sha256, else main's).
const OWN_FI_KEY_MANIFEST = 'aws/tests/fixtures/production-checkalt-require-own-fi-key-manifest-2026-12-11.json';
const OWN_FI_KEY = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, OWN_FI_KEY_MANIFEST), 'utf8'));
// Check Alt verify with the tenant own FI key (2026-12-14, planning only; owner 2026-12-14 "Yes start the Verify change"):
// REPLACE providers/production/checkalt-register.mjs from the bytes the 2026-12-11 applied record put live (inspect run
// 49342629575). No rebuild section lists the new bytes. verifyKeyBefore is a file's bytes before that plan (its live_sha256,
// else main's); ownFiKeyBefore applies it first. verifyKeyRowPre reads its row back on the applied record (accepting and
// expecting those bytes); ownFiKeyRecordRowPre applies it first.
const VERIFY_KEY_MANIFEST = 'aws/tests/fixtures/production-checkalt-verify-own-fi-key-manifest-2026-12-14.json';
const VERIFY_KEY = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, VERIFY_KEY_MANIFEST), 'utf8'));
// Review and endorsing API (2026-12-14, planning only; owner 2026-12-14): check-endorsement.mjs, write-allowlist.mjs and
// write-check-workflow.mjs REPLACE from the bytes their applied records put live, on their previous holds (they work before
// SQL 194 is applied); email-templates.mjs and endorsement-reminder-sender.mjs (not overlay members) move on from the bytes the
// rebuild sections recorded. The nineteenth staging rebuild section (inspect 49428234240) lists the new bytes; the earlier sections
// keep the hashes they recorded as evidence.
// reviewEndorseBefore is a file's bytes before that plan (its live_sha256, else main's); verifyKeyBefore applies it first.
// reviewEndorseRowPre reads its rows back on their applied records (accepting and expecting those bytes, on their previous
// hold) and is the newest read-back: verifyKeyRecordRowPre applies it first.
const REVIEW_ENDORSE_MANIFEST = 'aws/tests/fixtures/production-review-endorse-api-manifest-2026-12-14.json';
const REVIEW_ENDORSE = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, REVIEW_ENDORSE_MANIFEST), 'utf8'));
const REVIEW_ENDORSE_PREVIOUS_HOLD = Object.freeze({
  'check-endorsement.mjs': null,
  'write-allowlist.mjs': 'aws/workflows/sql/185_loss_draft_inspection_progress_grants.sql',
  'write-check-workflow.mjs': 'aws/workflows/sql/185_loss_draft_inspection_progress_grants.sql',
});
// Automatic payout for one check API (2026-12-15, planning only): check-auto-payout.mjs is a new ADD row, and app-services.mjs
// and auth-financial-totp.mjs REPLACE the same live bytes the automatic check deposits opt-in API plan's rows expected
// (31841d2d, 18907fbf), superseding that plan's bytes (2a555e32, aa2373ac), which no production section or overlay applied;
// no rebuild section lists the new bytes. payoutApiBefore is a file's bytes before that plan (the opt-in plan's accepted
// bytes when main's are this plan's); payoutApiRowPre reads such a row as it stood before that plan (the opt-in plan's row;
// the ADD row did not exist). It is the newest plan, so it is read back first.
const PAYOUT_API_MANIFEST = 'aws/tests/fixtures/production-check-auto-payout-api-manifest-2026-12-15.json';
const PAYOUT_API = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, PAYOUT_API_MANIFEST), 'utf8'));
const payoutApiSuperseded = (name) => JSON.parse(fs.readFileSync(path.join(REPO_ROOT, PAYOUT_API.members[name].supersedes_unapplied_manifest), 'utf8')).members[name];
// Automatic check deposit job (2026-12-15, planning only): auth-financial-totp.mjs REPLACEs the same live bytes the automatic
// payout API plan's row expected, superseding that plan's bytes, which no production section or overlay applied;
// providers/production/checkalt-authz.mjs, providers/production/checkalt-submit.mjs and providers/parity/checkalt-functions.mjs
// REPLACE the bytes their rows accepted. The twenty-sixth staging section (inspect 49629913566) lists the new bytes; no
// production section does. autoDepositJobBefore is a file's bytes before
// that plan (the superseded plan's accepted bytes, else the plan's live bytes, when main's are this plan's);
// autoDepositJobRowPre reads such a row as it stood before that plan (the superseded plan's row, else the row its previous
// manifest records). payoutApiBefore and payoutApiRowPre apply it first (and, through it, the automatic payout job plan's).
const AUTO_DEPOSIT_JOB_MANIFEST = 'aws/tests/fixtures/production-auto-deposit-job-manifest-2026-12-15.json';
const AUTO_DEPOSIT_JOB = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, AUTO_DEPOSIT_JOB_MANIFEST), 'utf8'));
const autoDepositJobSuperseded = (name) => {
  const entry = AUTO_DEPOSIT_JOB.members[name];
  return entry.supersedes_unapplied_manifest ? JSON.parse(fs.readFileSync(path.join(REPO_ROOT, entry.supersedes_unapplied_manifest), 'utf8')).members[name] : null;
};
// Wallet-aware payout speeds (2026-12-17, planning only): providers/production/moov-send.mjs and tenant-fee-invoice-email.mjs
// REPLACE the bytes their rows accepted (applied records: the sixteenth production section's for moov-send.mjs, the 2026-11-11
// record's for the invoice email); tenant-billing-engine.mjs REPLACEs the same live bytes the no additional-check charge API
// plan's row expected, superseding that plan's accepted bytes (ea380af7, which the eighth sections put live by rebuild). The
// thirty-first staging section (inspect 50069763626) lists the new bytes; the sections keep the hashes they recorded as
// evidence. walletSpeedsBefore is a file's bytes
// before that plan (the superseded plan's accepted bytes, else its live_sha256, when main's are this plan's);
// walletSpeedsRowPre reads such a row as it stood before that plan (the superseded plan's row, else the row its previous
// manifest records). Only the Procore connection API plan is newer; it is read back first. sweepSaveBefore and sweepRecordRowPre apply it.
// Procore connection API (2026-12-17, planning only): procore.mjs is a new ADD row, and app-services.mjs REPLACEs the bytes
// the sixteenth production section put live (its applied record's, 29f7b8d9). The thirty-second staging section (inspect
// 50114434679) lists the new bytes; the sections keep the hashes they recorded as evidence. procoreBefore is a file's bytes before that plan (its live_sha256, when
// main's are this plan's; null for the ADD, which main did not have); procoreRowPre reads such a row as it stood before that
// plan (on the applied record, accepting and expecting those bytes; the ADD row did not exist). It was the newest layer until
// the wallet top-up robot plan (read back first, through it): walletSpeedsBefore and walletSpeedsRowPre apply it.
// Procore side panel API (2026-12-17, planning only, owner "start the API step for the side panel"): procore.mjs REPLACEs
// the bytes the Procore connection API plan's ADD row accepted (334ac722, which the nineteenth production section put live),
// so that row becomes a REPLACE. The thirty-seventh staging section (inspect 50437105122) and the twenty-third production
// section (inspect 50495398763) list the new bytes; no other rebuild section does, and the sections keep the hashes they
// recorded as evidence. procorePanelBefore is a file's bytes before that plan (its live_sha256, when main's are this plan's);
// procorePanelRowPre reads such a row as it stood before that plan (the ADD row it replaced). It was the newest layer until
// the partner saved account plan (read back first, through it): negWalletBefore and negWalletRowPre apply it.
// Partner paid on its saved Moov account (2026-12-19, planning only, owner "Create the fix"): providers/production/moov-send.mjs
// REPLACEs the bytes production runs (the wallet-aware payout speeds bytes, which the nineteenth production section put live;
// the row still named that planning manifest). The thirty-seventh staging section (inspect 50437105122) and the twenty-third
// production section (inspect 50495398763) list the new bytes; no other rebuild section does, and the sections keep the
// hashes they recorded as evidence. partnerSavedBefore is a file's bytes before that plan (its live_sha256, when main's are this plan's);
// partnerSavedRowPre reads such a row as it stood before that plan (on its previous manifest, accepting the bytes this plan
// starts from and expecting that manifest's live bytes). It was the newest layer until the ClaimTitan connection API plan
// (read back first, through it): procorePanelBefore and procorePanelRowPre apply it.
// ClaimTitan connection API (2026-12-19, planning only, owner "start the ClaimTitan API routes PR"): claimtitan.mjs is a new
// ADD row, and app-services.mjs REPLACEs the bytes production runs (the wallet top-up robot bytes, which the twentieth
// production section put live; the row still named that planning manifest). Only the thirty-ninth staging section
// (inspect 50532731043) lists the new bytes; the other sections keep the hashes they recorded as evidence. claimTitanBefore is a file's bytes before that plan (its live_sha256,
// when main's are this plan's; null for the ADD, which main did not have); claimTitanRowPre reads such a row as it stood
// before that plan (on its previous manifest, accepting the bytes this plan starts from and expecting that manifest's live
// bytes; the ADD row did not exist). It was the newest layer until the ClaimTitan production-prep fix (read back first, through it):
// partnerSavedBefore and partnerSavedRowPre apply it.
// Production record (2026-12-20): the twenty-fourth production section (apply run 50566338369, VERIFIED) put main's accepted
// bytes live for the ClaimTitan rows of the production overlay plan; the app-services.mjs REPLACE row now expects the applied
// bytes and names the applied record (the claimtitan.mjs ADD row keeps its planning row). rebuild24RecordRowPre reads such a
// row as planned (its previous manifest, expecting that manifest's live bytes). It is the newest layer, so it is read back
// first: ctPrepRowPre applies it.
// Login-only MFA (2026-12-20, planning only, owner 2026-12-20 "Only login"): auth-financial-totp.mjs REPLACEs the bytes
// production runs (the wallet top-up robot bytes, which the twentieth production section put live; the row still named that
// planning manifest). No rebuild section lists the new bytes; the sections keep the hashes they recorded as evidence.
// loginOnlyBefore is a file's bytes before that plan (its live_sha256, when main's are this plan's); loginOnlyRowPre reads
// such a row as it stood before that plan (on its previous manifest, accepting the bytes this plan starts from and expecting
// that manifest's live bytes). It is the newest layer, so it is read back first: rebuild24RecordRowPre and ctPrepBefore apply it.
// ClaimTitan check-update notes API (2026-12-20, planning only, owner "Yes" to starting the Phase B note sender and switch):
// claimtitan.mjs REPLACEs the bytes the twenty-fourth production rebuild put live (its ADD row, which kept its planning row,
// becomes a REPLACE on the new manifest), and index.mjs, which is never overlaid, moves on from the bytes the wallet top-up
// route plan accepted in its own route manifest; claimtitan-sync.mjs is new and in no overlay plan. No rebuild section lists
// the new bytes. ctNotesBefore is a file's bytes before that plan (its live_sha256, when main's are this plan's);
// ctNotesRowPre reads the claimtitan.mjs row as it stood before it (the ADD planning row the twenty-fourth record kept);
// ctNotesRouteBefore is index.mjs before the route plan. Only the SQL 204 validator plan is newer; ctNotes is read back next: loginOnlyBefore,
// loginOnlyRowPre and walletTopupRouteBefore apply it.
// DB validator SQL 204 trigger (2026-12-20, planning only, owner "Yes" to the validator PR after the staging notes rebuild's
// smoke answered 503): db-readonly-validate.mjs REPLACEs the SQL 195 validator bytes (3d85465f, the named 200-set, which the
// sixteenth production rebuild recorded live) with main's (the named 201-set), held on SQL 204 until the overlay plan's
// sql_prerequisites record it; no rebuild section lists the new bytes. validatorSql204Before is a file's bytes before that plan
// (its live_sha256, else main's); validatorSql204RowPre reads the row as it stood before it (the sixteenth rebuild's applied
// row, held on SQL 195). It is the newest layer, so it is read back first: ctNotesBefore and ctNotesRowPre apply it.
// Production record (2026-12-21): the twenty-sixth production section (apply run 50710323132, VERIFIED) put main's accepted
// bytes live for the ClaimTitan notes and DB validator rows of the production overlay plan; both REPLACE rows now expect the
// applied bytes and name the applied record. rebuild26RecordRowPre reads such a row as planned (its previous manifest,
// expecting that manifest's live bytes). It is the newest layer, so it is read back first: validatorSql204RowPre applies it.
// Check Alt scheduled job time budget (2026-12-21, planning only, owner "Draft the fix"): checkalt-status-reconcile.mjs REPLACEs
// the tenant FI key bytes the 2026-12-07 applied record says production runs with main's (the scheduled job gets Poll Now's
// batch budget and request deadline); no SQL and no rebuild section lists the new bytes. scheduledBudgetBefore is a file's
// bytes before that plan (its live_sha256, when main's are this plan's); scheduledBudgetRowPre reads the row as it stood before
// it (the applied record's row). It is the newest layer, so it is read back first: validatorSql204Before and
// rebuild26RecordRowPre apply it.
// Production record (2026-12-21): guarded overlay run 50815385778 (VERIFIED) put the Check Alt scheduled time-budget bytes live;
// the REPLACE row expects them and names the applied record. scheduledBudgetRecordRowPre reads such a row as planned (its
// previous manifest, expecting that manifest's live bytes). It is the newest layer: scheduledBudgetRowPre applies it.
const SCHEDULED_BUDGET_APPLIED_MANIFEST = 'aws/tests/fixtures/production-checkalt-scheduled-time-budget-applied-manifest-2026-12-21.json';
const SCHEDULED_BUDGET_APPLIED = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, SCHEDULED_BUDGET_APPLIED_MANIFEST), 'utf8'));
const scheduledBudgetRecordRowPre = (row) => {
  if (!row || row.manifest !== SCHEDULED_BUDGET_APPLIED_MANIFEST) return row;
  const found = Object.entries(SCHEDULED_BUDGET_APPLIED.members).find(([, e]) => e.accepted_sha256 === row.accepted_sha256 && e.live_sha256 === row.expected_live_sha256);
  assert.ok(found, 'a Check Alt scheduled time-budget applied row names its applied record entry');
  const [name, entry] = found;
  const planned = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, entry.previous_manifest), 'utf8')).members[name];
  assert.equal(planned.accepted_sha256, entry.accepted_sha256, name);
  return { ...row, expected_live_sha256: planned.live_sha256, manifest: entry.previous_manifest };
};
const SCHEDULED_BUDGET_MANIFEST = 'aws/tests/fixtures/production-checkalt-scheduled-time-budget-manifest-2026-12-21.json';
const SCHEDULED_BUDGET = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, SCHEDULED_BUDGET_MANIFEST), 'utf8'));
const scheduledBudgetBefore = (name, onMain) => {
  const entry = SCHEDULED_BUDGET.members[name];
  if (!entry) return onMain;
  assert.equal(entry.accepted_sha256, onMain, `${name}: main's bytes are the Check Alt scheduled time-budget plan's accepted bytes`);
  return entry.live_sha256;
};
const scheduledBudgetRowPre = (row0) => {
  // (The production record, which came later, is read back first.)
  const row = scheduledBudgetRecordRowPre(row0);
  if (!row || row.manifest !== SCHEDULED_BUDGET_MANIFEST) return row;
  const found = Object.entries(SCHEDULED_BUDGET.members).find(([, e]) => e.accepted_sha256 === row.accepted_sha256 && e.live_sha256 === row.expected_live_sha256);
  assert.ok(found, 'a Check Alt scheduled time-budget row names its manifest entry');
  const [name, entry] = found;
  const previous = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, entry.previous_manifest), 'utf8')).members[name];
  assert.equal(previous.accepted_sha256, entry.live_sha256, name);
  return { ...row, accepted_sha256: previous.accepted_sha256, expected_live_sha256: previous.live_sha256, manifest: entry.previous_manifest };
};
const REBUILD26_APPLIED_MANIFEST = 'aws/tests/fixtures/production-twenty-sixth-rebuild-applied-manifest-2026-12-21.json';
const REBUILD26_APPLIED = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, REBUILD26_APPLIED_MANIFEST), 'utf8'));
const rebuild26RecordRowPre = (row0) => {
  // (The Check Alt scheduled time-budget plan, which came later, is read back first.)
  const row = scheduledBudgetRowPre(row0);
  if (!row || row.manifest !== REBUILD26_APPLIED_MANIFEST) return row;
  const found = Object.entries(REBUILD26_APPLIED.members).find(([, e]) => e.accepted_sha256 === row.accepted_sha256 && e.live_sha256 === row.expected_live_sha256);
  assert.ok(found, 'a twenty-sixth rebuild applied row names its applied record entry');
  const [name, entry] = found;
  const planned = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, entry.previous_manifest), 'utf8')).members[name];
  assert.equal(planned.accepted_sha256, entry.accepted_sha256, name);
  return { ...row, expected_live_sha256: planned.live_sha256, manifest: entry.previous_manifest };
};
const VALIDATOR_SQL204_MANIFEST = 'aws/tests/fixtures/production-db-validator-sql204-trigger-manifest-2026-12-20.json';
const VALIDATOR_SQL204 = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, VALIDATOR_SQL204_MANIFEST), 'utf8'));
const validatorSql204Before = (name, onMain0) => {
  // (The Check Alt scheduled time-budget plan, which came later, is read back first.)
  const onMain = scheduledBudgetBefore(name, onMain0);
  const entry = VALIDATOR_SQL204.members[name];
  if (!entry) return onMain;
  assert.equal(entry.accepted_sha256, onMain, `${name}: main's bytes are the SQL 204 validator plan's accepted bytes`);
  return entry.live_sha256;
};
const validatorSql204RowPre = (row0) => {
  // (The twenty-sixth production rebuild record, which came later, is read back first.)
  const row = rebuild26RecordRowPre(row0);
  if (!row || row.manifest !== VALIDATOR_SQL204_MANIFEST) return row;
  const found = Object.entries(VALIDATOR_SQL204.members).find(([, e]) => e.accepted_sha256 === row.accepted_sha256 && e.live_sha256 === row.expected_live_sha256);
  assert.ok(found, 'a SQL 204 validator row names its manifest entry');
  const [name, entry] = found;
  const previous = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, entry.previous_manifest), 'utf8')).members[name];
  assert.equal(previous.accepted_sha256, entry.live_sha256, name);
  return {
    ...row, accepted_sha256: previous.accepted_sha256, expected_live_sha256: previous.live_sha256,
    sql_before: 'aws/workflows/sql/195_tenant_auto_deposit_optin.sql', manifest: entry.previous_manifest,
  };
};
const CT_NOTES_MANIFEST = 'aws/tests/fixtures/production-claimtitan-notes-manifest-2026-12-20.json';
const CT_NOTES = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, CT_NOTES_MANIFEST), 'utf8'));
const CT_NOTES_ROUTE_MANIFEST = 'aws/tests/fixtures/claimtitan-notes-route-manifest-2026-12-20.json';
const CT_NOTES_ROUTE = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, CT_NOTES_ROUTE_MANIFEST), 'utf8'));
const ctNotesBefore = (name, onMain0) => {
  // (The SQL 204 validator plan, which came later, is read back first.)
  const onMain = validatorSql204Before(name, onMain0);
  const entry = CT_NOTES.members[name];
  if (!entry) return onMain;
  assert.equal(entry.operation, 'replace', name);
  assert.equal(entry.accepted_sha256, onMain, `${name}: main's bytes are the ClaimTitan notes API plan's accepted bytes`);
  return entry.live_sha256;
};
const ctNotesRowPre = (row0) => {
  // (The SQL 204 validator plan, which came later, is read back first.)
  const row = validatorSql204RowPre(row0);
  if (!row || row.manifest !== CT_NOTES_MANIFEST) return row;
  const found = Object.entries(CT_NOTES.members).find(([, e]) => e.accepted_sha256 === row.accepted_sha256 && e.live_sha256 === row.expected_live_sha256);
  assert.ok(found, 'a ClaimTitan notes API row names its manifest entry');
  const [name, entry] = found;
  // The live bytes are the twenty-fourth production record's; the row before this plan was the ADD planning row it kept.
  const record = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, entry.previous_manifest), 'utf8')).members[name];
  assert.equal(record.accepted_sha256, entry.live_sha256, name);
  assert.equal(record.operation, 'add', name);
  return { ...row, operation: 'add', accepted_sha256: entry.live_sha256, expected_live_sha256: null, manifest: record.previous_manifest };
};
const ctNotesRouteBefore = (name, onMain) => {
  const entry = CT_NOTES_ROUTE.members[name];
  if (!entry) return onMain;
  assert.equal(entry.accepted_sha256, onMain, `${name}: main's bytes are the ClaimTitan notes route plan's accepted bytes`);
  return entry.live_sha256;
};
const LOGIN_ONLY_MANIFEST = 'aws/tests/fixtures/production-login-only-mfa-manifest-2026-12-20.json';
const LOGIN_ONLY = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, LOGIN_ONLY_MANIFEST), 'utf8'));
const loginOnlyBefore = (name, onMain0) => {
  // (The ClaimTitan notes API plan, which came later, is read back first.)
  const onMain = ctNotesBefore(name, onMain0);
  const entry = LOGIN_ONLY.members[name];
  if (!entry) return onMain;
  assert.equal(entry.operation, 'replace', name);
  assert.equal(entry.accepted_sha256, onMain, `${name}: main's bytes are the login-only MFA plan's accepted bytes`);
  return entry.live_sha256;
};
const loginOnlyRowPre = (row0) => {
  // (The ClaimTitan notes API plan, which came later, is read back first.)
  const row = ctNotesRowPre(row0);
  if (!row || row.manifest !== LOGIN_ONLY_MANIFEST) return row;
  const found = Object.entries(LOGIN_ONLY.members).find(([, e]) => e.accepted_sha256 === row.accepted_sha256 && e.live_sha256 === row.expected_live_sha256);
  assert.ok(found, 'a login-only MFA row names its manifest entry');
  const [name, entry] = found;
  const previous = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, entry.previous_manifest), 'utf8')).members[name];
  assert.equal(previous.accepted_sha256, entry.live_sha256, name);
  return { ...row, accepted_sha256: entry.live_sha256, expected_live_sha256: previous.live_sha256, manifest: entry.previous_manifest };
};
const REBUILD24_APPLIED_MANIFEST = 'aws/tests/fixtures/production-twenty-fourth-rebuild-applied-manifest-2026-12-20.json';
const REBUILD24_APPLIED = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, REBUILD24_APPLIED_MANIFEST), 'utf8'));
const rebuild24RecordRowPre = (row0) => {
  // (The login-only MFA plan, which came later, is read back first.)
  const row = loginOnlyRowPre(row0);
  if (!row || row.manifest !== REBUILD24_APPLIED_MANIFEST) return row;
  const found = Object.entries(REBUILD24_APPLIED.members).find(([, e]) => e.accepted_sha256 === row.accepted_sha256 && e.live_sha256 === row.expected_live_sha256);
  assert.ok(found, 'a twenty-fourth rebuild applied row names its applied record entry');
  const [name, entry] = found;
  const planned = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, entry.previous_manifest), 'utf8')).members[name];
  assert.equal(planned.accepted_sha256, entry.accepted_sha256, name);
  return { ...row, expected_live_sha256: planned.live_sha256, manifest: entry.previous_manifest };
};
// ClaimTitan production-prep fix (2026-12-20, planning only, owner "Yes" to opening it): the claimtitan.mjs ADD moves on from
// the bytes the ClaimTitan connection API plan accepted to main's, which read CHECKSOPS_ENV production-prep (the production
// API's) as production. No rebuild section lists the new bytes yet; the thirty-ninth staging section keeps the earlier bytes
// it recorded as evidence. ctPrepBefore is a file's bytes before the fix (the earlier accepted bytes, when main's are the
// fix's); ctPrepRowPre reads the row as it stood before it (on the ClaimTitan manifest, accepting the earlier bytes). It is
// the newest layer, so it is read back first: claimTitanBefore and claimTitanRowPre apply it. (The twenty-fourth production
// rebuild record, 2026-12-20, is the newest layer now: ctPrepRowPre applies rebuild24RecordRowPre first.)
const CT_PREP_MANIFEST = 'aws/tests/fixtures/production-claimtitan-production-prep-manifest-2026-12-20.json';
const CT_PREP = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, CT_PREP_MANIFEST), 'utf8'));
const ctPrepBefore = (name, onMain0) => {
  // (The login-only MFA plan, which came later, is read back first.)
  const onMain = loginOnlyBefore(name, onMain0);
  const entry = CT_PREP.members[name];
  if (!entry) return onMain;
  assert.equal(entry.accepted_sha256, onMain, `${name}: main's bytes are the ClaimTitan production-prep fix's accepted bytes`);
  return entry.previous_accepted_sha256;
};
const ctPrepRowPre = (row0) => {
  // (The twenty-fourth production rebuild record, which came later, is read back first.)
  const row = rebuild24RecordRowPre(row0);
  if (!row || row.manifest !== CT_PREP_MANIFEST) return row;
  const found = Object.entries(CT_PREP.members).find(([, e]) => e.accepted_sha256 === row.accepted_sha256);
  assert.ok(found, 'a ClaimTitan production-prep row names its manifest entry');
  const [name, entry] = found;
  const previous = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, entry.previous_manifest), 'utf8')).members[name];
  assert.equal(previous.accepted_sha256, entry.previous_accepted_sha256, name);
  return { ...row, accepted_sha256: entry.previous_accepted_sha256, manifest: entry.previous_manifest };
};
const CLAIMTITAN_MANIFEST = 'aws/tests/fixtures/production-claimtitan-connection-api-manifest-2026-12-19.json';
const CLAIMTITAN = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, CLAIMTITAN_MANIFEST), 'utf8'));
const claimTitanBefore = (name, onMain0) => {
  // (The ClaimTitan production-prep fix, which came later, is read back first.)
  const onMain = ctPrepBefore(name, onMain0);
  const entry = CLAIMTITAN.members[name];
  if (!entry) return onMain;
  assert.equal(entry.accepted_sha256, onMain, `${name}: main's bytes are the ClaimTitan connection API plan's accepted bytes`);
  if (entry.operation === 'add') return null;
  assert.equal(entry.operation, 'replace', name);
  return entry.live_sha256;
};
const claimTitanRowPre = (row0) => {
  // (The ClaimTitan production-prep fix, which came later, is read back first.)
  const row = ctPrepRowPre(row0);
  if (!row || row.manifest !== CLAIMTITAN_MANIFEST) return row;
  const found = Object.entries(CLAIMTITAN.members).find(([, e]) => e.accepted_sha256 === row.accepted_sha256 && (e.live_sha256 ?? null) === (row.expected_live_sha256 ?? null));
  assert.ok(found, 'a ClaimTitan connection API row names its manifest entry');
  const [name, entry] = found;
  if (entry.operation === 'add') return undefined;
  const previous = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, entry.previous_manifest), 'utf8')).members[name];
  assert.equal(previous.accepted_sha256, entry.live_sha256, name);
  return { ...row, accepted_sha256: entry.live_sha256, expected_live_sha256: previous.live_sha256, manifest: entry.previous_manifest };
};
const PARTNER_SAVED_MANIFEST = 'aws/tests/fixtures/production-partner-saved-account-manifest-2026-12-19.json';
const PARTNER_SAVED = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, PARTNER_SAVED_MANIFEST), 'utf8'));
const partnerSavedBefore = (name, onMain0) => {
  // (The ClaimTitan connection API plan, which came later, is read back first.)
  const onMain = claimTitanBefore(name, onMain0);
  const entry = PARTNER_SAVED.members[name];
  if (!entry) return onMain;
  assert.equal(entry.operation, 'replace', name);
  assert.equal(entry.accepted_sha256, onMain, `${name}: main's bytes are the partner saved account plan's accepted bytes`);
  return entry.live_sha256;
};
const partnerSavedRowPre = (row0) => {
  // (The ClaimTitan connection API plan, which came later, is read back first.)
  const row = claimTitanRowPre(row0);
  if (!row || row.manifest !== PARTNER_SAVED_MANIFEST) return row;
  const found = Object.entries(PARTNER_SAVED.members).find(([, e]) => e.accepted_sha256 === row.accepted_sha256 && e.live_sha256 === row.expected_live_sha256);
  assert.ok(found, 'a partner saved account row names its manifest entry');
  const [name, entry] = found;
  const previous = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, entry.previous_manifest), 'utf8')).members[name];
  assert.equal(previous.accepted_sha256, entry.live_sha256, name);
  return { ...row, accepted_sha256: entry.live_sha256, expected_live_sha256: previous.live_sha256, manifest: entry.previous_manifest };
};
const PROCORE_PANEL_MANIFEST = 'aws/tests/fixtures/production-procore-panel-api-manifest-2026-12-17.json';
const PROCORE_PANEL = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, PROCORE_PANEL_MANIFEST), 'utf8'));
const procorePanelBefore = (name, onMain0) => {
  // (The partner saved account plan, which came later, is read back first.)
  const onMain = partnerSavedBefore(name, onMain0);
  const entry = PROCORE_PANEL.members[name];
  if (!entry) return onMain;
  assert.equal(entry.operation, 'replace', name);
  assert.equal(entry.accepted_sha256, onMain, `${name}: main's bytes are the Procore side panel API plan's accepted bytes`);
  return entry.live_sha256;
};
const procorePanelRowPre = (row0) => {
  // (The partner saved account plan, which came later, is read back first.)
  const row = partnerSavedRowPre(row0);
  if (!row || row.manifest !== PROCORE_PANEL_MANIFEST) return row;
  const found = Object.entries(PROCORE_PANEL.members).find(([, e]) => e.accepted_sha256 === row.accepted_sha256 && e.live_sha256 === row.expected_live_sha256);
  assert.ok(found, 'a Procore side panel API row names its manifest entry');
  const [name, entry] = found;
  const previous = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, entry.previous_manifest), 'utf8')).members[name];
  assert.equal(previous.operation, 'add', name);
  assert.equal(previous.accepted_sha256, entry.live_sha256, name);
  return { ...row, operation: 'add', accepted_sha256: entry.live_sha256, expected_live_sha256: null, manifest: entry.previous_manifest };
};
// Wallet top-up robot (2026-12-17, planning only, owner "Build Part 2"): wallet-topup-settings.mjs is a new ADD row;
// app-services.mjs REPLACEs the same live bytes the Procore connection API plan's row expected (29f7b8d9), superseding that
// plan's bytes (10804f9c), which no section or overlay applied; auth-financial-totp.mjs REPLACEs the bytes the sixteenth
// production section put live (its applied record's, 7a0a6340); providers/production/moov-wallet-fund.mjs REPLACEs the bytes
// its 2026-10-13 ADD row accepted (33708347). index.mjs, not an overlay member, REPLACEs the bytes the Bedrock removal plan
// accepted (abbf6a47, applied by the twenty-eighth staging section) to route the scheduler-direct jobs wallet-topup-dry-run
// and wallet-topup (its own route manifest). The thirty-third staging section (inspect 50151636919) lists the new bytes and
// the new files; the sections keep the hashes they
// recorded as evidence. walletTopupRouteBefore reads index.mjs back (its live_sha256, else main's); bedrockRemovalBefore, the
// index.mjs read-back chain, applies it first. walletTopupBefore is an overlay member's bytes before that plan (the superseded plan's accepted bytes, else its
// live_sha256, when main's are this plan's; null for the ADD, which main did not have); walletTopupRowPre reads such a row as
// it stood before that plan (the superseded plan's row, else the row its previous manifest records; the ADD row did not
// exist). It was the newest layer until the Procore side panel API plan (read back first, through it): procoreBefore and
// procoreRowPre apply it.
// First endorsement emails API (2026-12-18, planning only): ADD first-endorsement-emails.mjs just before workflow.mjs, then
// workflow.mjs and workflow-rpc.mjs REPLACE from the bytes their applied records put live, holds kept; no SQL. The
// thirty-fourth staging section (inspect 50352441705) lists the new bytes and the new file; no other rebuild section does.
// firstEmailsBefore is an overlay member's bytes before that plan (its live_sha256 when main's are
// this plan's; null for the ADD, which main did not have); firstEmailsRowPre reads such a row as it stood before that plan
// (the row its applied record states; the ADD row did not exist). It is the newest layer, so it is read back first:
// walletTopupBefore and walletTopupRowPre apply it.
// Negative Moov wallet balance (2026-12-18, planning only): providers/parity/moov-wallet.mjs REPLACEs the bytes production runs
// (the first production section put them live; the row still named the planning manifest those bytes came from). The
// thirty-sixth staging section (inspect 50398897473) and the twenty-second production section (inspect 50402561398) list the new
// bytes; no other rebuild section does, and the sections keep the hashes they recorded as evidence. negWalletBefore is a file's bytes before that
// plan (its live_sha256, when main's are this plan's); negWalletRowPre reads such a row as it stood before that plan (on its
// previous manifest, accepting the bytes this plan starts from and expecting that manifest's live bytes). It was the newest
// layer until the Procore side panel API plan (read back first, through it): payToAlwaysBefore and payToAlwaysRowPre apply it.
const NEG_WALLET_MANIFEST = 'aws/tests/fixtures/production-negative-wallet-balance-manifest-2026-12-18.json';
const NEG_WALLET = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, NEG_WALLET_MANIFEST), 'utf8'));
const negWalletBefore = (name, onMain0) => {
  // (The Procore side panel API plan, which came later, is read back first.)
  const onMain = procorePanelBefore(name, onMain0);
  const entry = NEG_WALLET.members[name];
  if (!entry) return onMain;
  assert.equal(entry.operation, 'replace', name);
  assert.equal(entry.accepted_sha256, onMain, `${name}: main's bytes are the negative wallet balance plan's accepted bytes`);
  return entry.live_sha256;
};
const negWalletRowPre = (row0) => {
  // (The Procore side panel API plan, which came later, is read back first.)
  const row = procorePanelRowPre(row0);
  if (!row || row.manifest !== NEG_WALLET_MANIFEST) return row;
  const found = Object.entries(NEG_WALLET.members).find(([, e]) => e.accepted_sha256 === row.accepted_sha256 && e.live_sha256 === row.expected_live_sha256);
  assert.ok(found, 'a negative wallet balance row names its manifest entry');
  const [name, entry] = found;
  const previous = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, entry.previous_manifest), 'utf8')).members[name];
  assert.equal(previous.accepted_sha256, entry.live_sha256, name);
  return { ...row, accepted_sha256: entry.live_sha256, expected_live_sha256: previous.live_sha256, manifest: entry.previous_manifest };
};
// Endorsement pay to the order always on (2026-12-18, planning only): endorsement-composite.mjs REPLACEs the bytes the
// seventeenth production rebuild put live (its applied record's); no SQL. The thirty-fifth staging section (inspect
// 50389911342) and the twenty-second production section (inspect 50402561398) list the new bytes; no other rebuild section does.
// payToAlwaysBefore is an overlay member's bytes before that plan (its live_sha256 when main's are this plan's);
// payToAlwaysRowPre reads such a row as it stood before that plan (the row its applied record states). It was the newest
// layer until the Procore side panel API plan (read back first, through it): firstEmailsBefore and firstEmailsRowPre apply it.
const PAY_TO_ALWAYS_MANIFEST = 'aws/tests/fixtures/production-endorsement-pay-to-order-always-manifest-2026-12-18.json';
const PAY_TO_ALWAYS = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, PAY_TO_ALWAYS_MANIFEST), 'utf8'));
const payToAlwaysBefore = (name, onMain0) => {
  // (The negative wallet balance plan, which came later, is read back first.)
  const onMain = negWalletBefore(name, onMain0);
  const entry = PAY_TO_ALWAYS.members[name];
  if (!entry) return onMain;
  assert.equal(entry.accepted_sha256, onMain, `${name}: main's bytes are the pay to the order always plan's accepted bytes`);
  assert.equal(entry.operation, 'replace', name);
  return entry.live_sha256;
};
const payToAlwaysRowPre = (row0) => {
  // (The negative wallet balance plan, which came later, is read back first.)
  const row = negWalletRowPre(row0);
  if (!row || row.manifest !== PAY_TO_ALWAYS_MANIFEST) return row;
  const found = Object.entries(PAY_TO_ALWAYS.members).find(([, e]) => e.accepted_sha256 === row.accepted_sha256 && e.live_sha256 === row.expected_live_sha256);
  assert.ok(found, 'a pay to the order always row names its manifest entry');
  const [name, entry] = found;
  const applied = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, entry.previous_manifest), 'utf8')).members[name];
  assert.deepEqual([applied.live_sha256, applied.accepted_sha256], [entry.live_sha256, entry.live_sha256], name);
  return { ...row, accepted_sha256: entry.live_sha256, expected_live_sha256: entry.live_sha256, manifest: entry.previous_manifest };
};
const FIRST_EMAILS_MANIFEST = 'aws/tests/fixtures/production-first-endorsement-emails-api-manifest-2026-12-18.json';
const FIRST_EMAILS = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, FIRST_EMAILS_MANIFEST), 'utf8'));
const firstEmailsBefore = (name, onMain0) => {
  // (The pay to the order always plan, which came later, is read back first.)
  const onMain = payToAlwaysBefore(name, onMain0);
  const entry = FIRST_EMAILS.members[name];
  if (!entry) return onMain;
  assert.equal(entry.accepted_sha256, onMain, `${name}: main's bytes are the first endorsement emails API plan's accepted bytes`);
  if (entry.operation === 'add') return null;
  assert.equal(entry.operation, 'replace', name);
  return entry.live_sha256;
};
const firstEmailsRowPre = (row0) => {
  // (The pay to the order always plan, which came later, is read back first.)
  const row = payToAlwaysRowPre(row0);
  if (!row || row.manifest !== FIRST_EMAILS_MANIFEST) return row;
  const found = Object.entries(FIRST_EMAILS.members).find(([, e]) => e.accepted_sha256 === row.accepted_sha256 && (e.live_sha256 ?? null) === (row.expected_live_sha256 ?? null));
  assert.ok(found, 'a first endorsement emails API row names its manifest entry');
  const [name, entry] = found;
  if (entry.operation === 'add') return undefined;
  const applied = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, entry.previous_manifest), 'utf8')).members[name];
  assert.deepEqual([applied.live_sha256, applied.accepted_sha256], [entry.live_sha256, entry.live_sha256], name);
  return { ...row, accepted_sha256: entry.live_sha256, expected_live_sha256: entry.live_sha256, manifest: entry.previous_manifest };
};
// The thirty-fourth staging section (inspect 50352441705) is the first rebuild section to list the first endorsement emails
// bytes: workflow.mjs and workflow-rpc.mjs from the bytes their applied records put live to main's, and the ADD. Tests that
// say no rebuild section lists those members skip it and check it here instead.
const FIRST_EMAILS_STAGING_INSPECT = '50352441705';
const firstEmailsStagingSection = (raw) => {
  const staging = raw.environments.staging;
  const found = [...staging.history, staging].filter((section) => section.inspect?.run_id === FIRST_EMAILS_STAGING_INSPECT);
  assert.equal(found.length, 1);
  return found[0];
};
const assertFirstEmailsStagingRow = (raw, name) => {
  const section = firstEmailsStagingSection(raw);
  const entry = FIRST_EMAILS.members[name];
  if (!entry) {
    for (const key of ['members', 'added', 'removed']) assert.equal(section[key]?.[name], undefined, `${FIRST_EMAILS_STAGING_INSPECT} ${key} ${name}`);
  } else if (entry.operation === 'add') {
    assert.equal(section.added[name], entry.accepted_sha256, name);
  } else {
    assert.deepEqual(section.members[name], { live_sha256: entry.live_sha256, accepted_sha256: entry.accepted_sha256 }, name);
  }
};
// The twenty-first production section (inspect 50358459353) lists the same rows as the thirty-fourth staging section, from the
// same live bytes: the second rebuild section to list them. Tests that skip the staging section skip it too and check it here.
const FIRST_EMAILS_PRODUCTION_INSPECT = '50358459353';
const FIRST_EMAILS_INSPECTS = [FIRST_EMAILS_STAGING_INSPECT, FIRST_EMAILS_PRODUCTION_INSPECT];
const assertFirstEmailsRows = (raw, name) => {
  assertFirstEmailsStagingRow(raw, name);
  const production = raw.environments.production;
  const found = [...production.history, production].filter((section) => section.inspect?.run_id === FIRST_EMAILS_PRODUCTION_INSPECT);
  assert.equal(found.length, 1);
  const staging = firstEmailsStagingSection(raw);
  for (const key of ['members', 'added', 'removed']) assert.deepEqual(found[0][key]?.[name], staging[key]?.[name], `${FIRST_EMAILS_PRODUCTION_INSPECT} ${key} ${name}`);
};
const WALLET_TOPUP_MANIFEST = 'aws/tests/fixtures/production-wallet-topup-manifest-2026-12-17.json';
const WALLET_TOPUP = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, WALLET_TOPUP_MANIFEST), 'utf8'));
const WALLET_TOPUP_ROUTE_MANIFEST = 'aws/tests/fixtures/wallet-topup-route-manifest-2026-12-17.json';
const WALLET_TOPUP_ROUTE = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, WALLET_TOPUP_ROUTE_MANIFEST), 'utf8'));
const walletTopupSuperseded = (name) => {
  const entry = WALLET_TOPUP.members[name];
  return entry?.supersedes_unapplied_manifest ? JSON.parse(fs.readFileSync(path.join(REPO_ROOT, entry.supersedes_unapplied_manifest), 'utf8')).members[name] : null;
};
const walletTopupBefore = (name, onMain0) => {
  // (The first endorsement emails API plan, which came later, is read back first.)
  const onMain = firstEmailsBefore(name, onMain0);
  const entry = WALLET_TOPUP.members[name];
  if (!entry) return onMain;
  assert.equal(entry.accepted_sha256, onMain, `${name}: main's bytes are the wallet top-up robot plan's accepted bytes`);
  if (entry.operation === 'add') return null;
  assert.equal(entry.operation, 'replace', name);
  return walletTopupSuperseded(name)?.accepted_sha256 ?? entry.live_sha256;
};
const walletTopupRowPre = (row0) => {
  // (The first endorsement emails API plan, which came later, is read back first.)
  const row = firstEmailsRowPre(row0);
  if (!row || row.manifest !== WALLET_TOPUP_MANIFEST) return row;
  const found = Object.entries(WALLET_TOPUP.members).find(([, e]) => e.accepted_sha256 === row.accepted_sha256 && (e.live_sha256 ?? null) === (row.expected_live_sha256 ?? null));
  assert.ok(found, 'a wallet top-up robot row names its manifest entry');
  const [name, entry] = found;
  if (entry.operation === 'add') return undefined;
  const superseded = walletTopupSuperseded(name);
  if (superseded) {
    assert.equal(superseded.live_sha256, entry.live_sha256, name);
    return { ...row, accepted_sha256: superseded.accepted_sha256, expected_live_sha256: superseded.live_sha256, manifest: entry.supersedes_unapplied_manifest };
  }
  const previous = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, entry.previous_manifest), 'utf8')).members[name];
  assert.equal(previous.accepted_sha256, entry.live_sha256, name);
  // The 2026-10-13 ADD row (moov-wallet-fund.mjs) expected no live bytes; an applied record expects its accepted bytes.
  if (previous.operation === 'add') return { ...row, operation: 'add', accepted_sha256: entry.live_sha256, expected_live_sha256: null, manifest: entry.previous_manifest };
  return { ...row, accepted_sha256: entry.live_sha256, expected_live_sha256: entry.live_sha256, manifest: entry.previous_manifest };
};
const PROCORE_MANIFEST = 'aws/tests/fixtures/production-procore-connection-api-manifest-2026-12-17.json';
const PROCORE = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, PROCORE_MANIFEST), 'utf8'));
const procoreBefore = (name, onMain0) => {
  // (The wallet top-up robot plan, which came later, is read back first.)
  const onMain = walletTopupBefore(name, onMain0);
  const entry = PROCORE.members[name];
  if (!entry) return onMain;
  assert.equal(entry.accepted_sha256, onMain, `${name}: main's bytes are the Procore connection API plan's accepted bytes`);
  if (entry.operation === 'add') return null;
  assert.equal(entry.operation, 'replace', name);
  return entry.live_sha256;
};
const procoreRowPre = (row0) => {
  // (The wallet top-up robot plan, which came later, is read back first.)
  const row = walletTopupRowPre(row0);
  if (!row || row.manifest !== PROCORE_MANIFEST) return row;
  const found = Object.entries(PROCORE.members).find(([, e]) => e.accepted_sha256 === row.accepted_sha256 && (e.live_sha256 ?? null) === (row.expected_live_sha256 ?? null));
  assert.ok(found, 'a Procore connection API row names its manifest entry');
  const [name, entry] = found;
  if (entry.operation === 'add') return undefined;
  const applied = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, entry.previous_manifest), 'utf8')).members[name];
  assert.equal(applied.accepted_sha256, entry.live_sha256, name);
  return { ...row, accepted_sha256: entry.live_sha256, expected_live_sha256: entry.live_sha256, manifest: entry.previous_manifest };
};
const WALLET_SPEEDS_MANIFEST = 'aws/tests/fixtures/production-wallet-aware-speeds-manifest-2026-12-17.json';
const WALLET_SPEEDS = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, WALLET_SPEEDS_MANIFEST), 'utf8'));
const walletSpeedsSuperseded = (name) => {
  const entry = WALLET_SPEEDS.members[name];
  return entry?.supersedes_unapplied_manifest ? JSON.parse(fs.readFileSync(path.join(REPO_ROOT, entry.supersedes_unapplied_manifest), 'utf8')).members[name] : null;
};
const walletSpeedsBefore = (name, onMain0) => {
  // (The Procore connection API plan, which came later, is read back first.)
  const onMain = procoreBefore(name, onMain0);
  const entry = WALLET_SPEEDS.members[name];
  if (!entry) return onMain;
  assert.equal(entry.operation, 'replace', name);
  assert.equal(entry.accepted_sha256, onMain, `${name}: main's bytes are the wallet-aware payout speeds plan's accepted bytes`);
  return walletSpeedsSuperseded(name)?.accepted_sha256 ?? entry.live_sha256;
};
const walletSpeedsRowPre = (row0) => {
  // (The Procore connection API plan, which came later, is read back first.)
  const row = procoreRowPre(row0);
  if (!row || row.manifest !== WALLET_SPEEDS_MANIFEST) return row;
  const found = Object.entries(WALLET_SPEEDS.members).find(([, e]) => e.accepted_sha256 === row.accepted_sha256 && e.live_sha256 === row.expected_live_sha256);
  assert.ok(found, 'a wallet-aware payout speeds row names its manifest entry');
  const [name, entry] = found;
  const superseded = walletSpeedsSuperseded(name);
  if (superseded) {
    assert.equal(superseded.live_sha256, entry.live_sha256, name);
    return { ...row, accepted_sha256: superseded.accepted_sha256, expected_live_sha256: superseded.live_sha256, manifest: entry.supersedes_unapplied_manifest };
  }
  const previous = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, entry.previous_manifest), 'utf8')).members[name];
  assert.equal(previous.accepted_sha256, entry.live_sha256, name);
  return { ...row, accepted_sha256: previous.accepted_sha256, expected_live_sha256: previous.live_sha256, manifest: entry.previous_manifest };
};
// Production record (2026-12-16): the automatic payout sweep save, providers/parity/moov-onboard.mjs (production overlay run
// 49867491435) and providers.mjs (run 49867840925), VERIFIED; each row now expects the applied bytes and names the applied
// record. sweepRecordRowPre reads such a row as planned (the planning manifest, expecting its live bytes). It is the newest
// layer but the wallet-aware payout speeds plan's (sweepRecordRowPre applies walletSpeedsRowPre first), so it is read back
// first: rebuild17RecordRowPre applies it.
const SWEEP_APPLIED_MANIFEST = 'aws/tests/fixtures/production-moov-sweep-save-applied-manifest-2026-12-16.json';
const SWEEP_APPLIED = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, SWEEP_APPLIED_MANIFEST), 'utf8'));
const sweepRecordRowPre = (row0) => {
  // (The wallet-aware payout speeds plan, which came later, is read back first.)
  const row = walletSpeedsRowPre(row0);
  if (!row || row.manifest !== SWEEP_APPLIED_MANIFEST) return row;
  const found = Object.entries(SWEEP_APPLIED.members).find(([, e]) => e.accepted_sha256 === row.accepted_sha256 && e.live_sha256 === row.expected_live_sha256);
  assert.ok(found, 'a sweep save applied row names its applied record entry');
  const [name, entry] = found;
  const planned = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, entry.previous_manifest), 'utf8')).members[name];
  assert.equal(planned.accepted_sha256, entry.accepted_sha256, name);
  return { ...row, expected_live_sha256: planned.live_sha256, manifest: entry.previous_manifest };
};
// Production record (2026-12-16): the seventeenth production section (apply run 49855695519, VERIFIED) put main's accepted
// bytes live for the endorsement stamp grows the box REPLACE row of the production overlay plan; that row now expects the
// applied bytes and names the applied record. rebuild17RecordRowPre reads such a row as planned (its previous manifest,
// expecting that manifest's live bytes). It is the newest layer, so it is read back first: sweepSaveRowPre applies it.
const REBUILD17_APPLIED_MANIFEST = 'aws/tests/fixtures/production-seventeenth-rebuild-applied-manifest-2026-12-16.json';
const REBUILD17_APPLIED = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, REBUILD17_APPLIED_MANIFEST), 'utf8'));
const rebuild17RecordRowPre = (row0) => {
  const row = sweepRecordRowPre(row0);
  if (!row || row.manifest !== REBUILD17_APPLIED_MANIFEST) return row;
  const found = Object.entries(REBUILD17_APPLIED.members).find(([, e]) => e.accepted_sha256 === row.accepted_sha256 && e.live_sha256 === row.expected_live_sha256);
  assert.ok(found, 'a seventeenth rebuild applied row names its applied record entry');
  const [name, entry] = found;
  const planned = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, entry.previous_manifest), 'utf8')).members[name];
  assert.equal(planned.accepted_sha256, entry.accepted_sha256, name);
  return { ...row, expected_live_sha256: planned.live_sha256, manifest: entry.previous_manifest };
};
// Automatic payout sweep save (2026-12-16, planning only): providers.mjs and providers/parity/moov-onboard.mjs REPLACE the
// bytes production runs (the seventh and second production sections put them live; each row still names the planning
// manifest those bytes came from). No section lists the new bytes yet; the sections keep the hashes they recorded as
// evidence. sweepSaveBefore is a file's bytes before that plan (its live_sha256, when main's are this plan's); sweepSaveRowPre
// reads such a row as it stood before that plan (on its previous manifest, accepting the bytes this plan starts from and
// expecting that manifest's live bytes). (The seventeenth production rebuild record, 2026-12-16, is the newest layer now:
// sweepSaveRowPre applies rebuild17RecordRowPre first.) stampGrowBefore and stampGrowRowPre apply it.
const SWEEP_SAVE_MANIFEST = 'aws/tests/fixtures/production-moov-sweep-save-manifest-2026-12-16.json';
const SWEEP_SAVE = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, SWEEP_SAVE_MANIFEST), 'utf8'));
const sweepSaveBefore = (name, onMain0) => {
  // (The wallet-aware payout speeds plan, which came later, is read back first.)
  const onMain = walletSpeedsBefore(name, onMain0);
  const entry = SWEEP_SAVE.members[name];
  if (!entry) return onMain;
  assert.equal(entry.operation, 'replace', name);
  assert.equal(entry.accepted_sha256, onMain, `${name}: main's bytes are the automatic payout sweep save plan's accepted bytes`);
  return entry.live_sha256;
};
const sweepSaveRowPre = (row0) => {
  // (The seventeenth production rebuild record, which came later, is read back first.)
  const row = rebuild17RecordRowPre(row0);
  if (!row || row.manifest !== SWEEP_SAVE_MANIFEST) return row;
  const found = Object.entries(SWEEP_SAVE.members).find(([, e]) => e.accepted_sha256 === row.accepted_sha256 && e.live_sha256 === row.expected_live_sha256);
  assert.ok(found, 'an automatic payout sweep save row names its manifest entry');
  const [name, entry] = found;
  const previous = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, entry.previous_manifest), 'utf8')).members[name];
  assert.equal(previous.accepted_sha256, entry.live_sha256, name);
  return { ...row, accepted_sha256: entry.live_sha256, expected_live_sha256: previous.live_sha256, manifest: entry.previous_manifest };
};
// Endorsement stamp grows the box (2026-12-16, planning only): endorsement-composite.mjs REPLACEs the bytes the sixteenth
// production section put live (its applied record's, 33f0a40c). The twenty-ninth staging section (inspect 49840598166) lists
// the new bytes; the sections keep the hashes they recorded as evidence. stampGrowBefore is a file's bytes before that plan
// (its live_sha256, when main's are this plan's); stampGrowRowPre reads such a row back on the applied record (accepting and
// expecting those bytes). (The automatic payout sweep save plan and the seventeenth production rebuild record, 2026-12-16,
// came later: stampGrowRowPre applies sweepSaveRowPre first.) autoPayoutJobBefore and rebuild16RecordRowPre apply it.
const STAMP_GROW_MANIFEST = 'aws/tests/fixtures/production-endorsement-stamp-grows-box-manifest-2026-12-16.json';
const STAMP_GROW = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, STAMP_GROW_MANIFEST), 'utf8'));
const stampGrowBefore = (name, onMain0) => {
  // (The automatic payout sweep save plan, 2026-12-16, which came later, is read back first.)
  const onMain = sweepSaveBefore(name, onMain0);
  const entry = STAMP_GROW.members[name];
  if (!entry) return onMain;
  assert.equal(entry.operation, 'replace', name);
  assert.equal(entry.accepted_sha256, onMain, `${name}: main's bytes are the endorsement stamp grows the box plan's accepted bytes`);
  return entry.live_sha256;
};
const stampGrowRowPre = (row0) => {
  // (The automatic payout sweep save plan, which came later, is read back first.)
  const row = sweepSaveRowPre(row0);
  if (!row || row.manifest !== STAMP_GROW_MANIFEST) return row;
  const found = Object.entries(STAMP_GROW.members).find(([, e]) => e.accepted_sha256 === row.accepted_sha256 && e.live_sha256 === row.expected_live_sha256);
  assert.ok(found, 'an endorsement stamp grows the box row names its manifest entry');
  const [name, entry] = found;
  const applied = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, entry.previous_manifest), 'utf8')).members[name];
  assert.deepEqual([applied.live_sha256, applied.accepted_sha256], [entry.live_sha256, entry.live_sha256], name);
  return { ...row, accepted_sha256: entry.live_sha256, expected_live_sha256: entry.live_sha256, manifest: entry.previous_manifest };
};
// Production record (2026-12-16): the sixteenth production section (apply run 49696437587, VERIFIED) put main's accepted
// bytes live for eleven REPLACE rows of the production overlay plan; those rows now expect the applied bytes and name the
// applied record (the two ADD rows keep their planning rows). rebuild16RecordRowPre reads such a row as planned (its previous
// manifest, expecting that manifest's live bytes). (The endorsement stamp grows the box plan, 2026-12-16, is the newest layer
// now: rebuild16RecordRowPre applies stampGrowRowPre first.) autoPayoutJobRowPre applies it.
const REBUILD16_APPLIED_MANIFEST = 'aws/tests/fixtures/production-sixteenth-rebuild-applied-manifest-2026-12-16.json';
const REBUILD16_APPLIED = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, REBUILD16_APPLIED_MANIFEST), 'utf8'));
const rebuild16RecordRowPre = (row0) => {
  // (The endorsement stamp grows the box plan, which came later, is read back first.)
  const row = stampGrowRowPre(row0);
  if (!row || row.manifest !== REBUILD16_APPLIED_MANIFEST) return row;
  const found = Object.entries(REBUILD16_APPLIED.members).find(([, e]) => e.accepted_sha256 === row.accepted_sha256 && e.live_sha256 === row.expected_live_sha256);
  assert.ok(found, 'a sixteenth rebuild applied row names its applied record entry');
  const [name, entry] = found;
  const planned = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, entry.previous_manifest), 'utf8')).members[name];
  return { ...row, expected_live_sha256: planned.live_sha256, manifest: entry.previous_manifest };
};
// Automatic payout job (2026-12-15, planning only): providers/production/moov-send.mjs REPLACEs the bytes its row accepted
// (the vendor payments API applied record's). The twenty-seventh staging section (inspect 49648041013) lists the new bytes;
// no production section does. autoPayoutJobBefore is a file's bytes
// before that plan (its live_sha256, when main's are this plan's); autoPayoutJobRowPre reads such a row as it stood before
// that plan (the row its previous manifest records). It is the newest plan (after it, only the sixteenth rebuild record), so
// it is read back first: autoDepositJobBefore and autoDepositJobRowPre apply it.
const AUTO_PAYOUT_JOB_MANIFEST = 'aws/tests/fixtures/production-auto-payout-job-manifest-2026-12-15.json';
const AUTO_PAYOUT_JOB = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, AUTO_PAYOUT_JOB_MANIFEST), 'utf8'));
const autoPayoutJobBefore = (name, onMain0) => {
  // (The endorsement stamp grows the box plan, 2026-12-16, which came later, is read back first.)
  const onMain = stampGrowBefore(name, onMain0);
  const entry = AUTO_PAYOUT_JOB.members[name];
  if (!entry) return onMain;
  assert.equal(entry.operation, 'replace', name);
  assert.equal(entry.accepted_sha256, onMain, `${name}: main's bytes are the automatic payout job plan's accepted bytes`);
  return entry.live_sha256;
};
const autoPayoutJobRowPre = (row0) => {
  // (The sixteenth production rebuild record, which came later, is read back first.)
  const row = rebuild16RecordRowPre(row0);
  if (!row || row.manifest !== AUTO_PAYOUT_JOB_MANIFEST) return row;
  const found = Object.entries(AUTO_PAYOUT_JOB.members).find(([, e]) => e.accepted_sha256 === row.accepted_sha256 && e.live_sha256 === row.expected_live_sha256);
  assert.ok(found, 'an automatic payout job row names its manifest entry');
  const [name, entry] = found;
  const previous = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, entry.previous_manifest), 'utf8')).members[name];
  assert.equal(previous.accepted_sha256, entry.live_sha256, name);
  return { ...row, accepted_sha256: previous.accepted_sha256, expected_live_sha256: previous.live_sha256, manifest: entry.previous_manifest };
};
const autoDepositJobBefore = (name, onMain0) => {
  // (The automatic payout job plan, which came later, is read back first.)
  const onMain = autoPayoutJobBefore(name, onMain0);
  const entry = AUTO_DEPOSIT_JOB.members[name];
  if (!entry) return onMain;
  assert.equal(entry.operation, 'replace', name);
  assert.equal(entry.accepted_sha256, onMain, `${name}: main's bytes are the automatic check deposit job plan's accepted bytes`);
  const superseded = autoDepositJobSuperseded(name);
  if (!superseded) return entry.live_sha256;
  assert.equal(superseded.live_sha256, entry.live_sha256, `${name}: the automatic check deposit job plan starts from the live bytes the plan it supersedes started from`);
  return superseded.accepted_sha256;
};
const autoDepositJobRowPre = (row0) => {
  // (The automatic payout job plan, which came later, is read back first.)
  const row = autoPayoutJobRowPre(row0);
  if (!row || row.manifest !== AUTO_DEPOSIT_JOB_MANIFEST) return row;
  const found = Object.entries(AUTO_DEPOSIT_JOB.members).find(([, e]) => e.accepted_sha256 === row.accepted_sha256 && e.live_sha256 === row.expected_live_sha256);
  assert.ok(found, 'an automatic check deposit job row names its manifest entry');
  const [name, entry] = found;
  const superseded = autoDepositJobSuperseded(name);
  if (superseded) return { ...row, accepted_sha256: superseded.accepted_sha256, expected_live_sha256: superseded.live_sha256, manifest: entry.supersedes_unapplied_manifest };
  const previous = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, entry.previous_manifest), 'utf8')).members[name];
  assert.equal(previous.accepted_sha256, entry.live_sha256, name);
  return { ...row, accepted_sha256: previous.accepted_sha256, expected_live_sha256: previous.live_sha256, manifest: entry.previous_manifest };
};
const payoutApiBefore = (name, onMain0) => {
  // (The automatic check deposit job plan, which came later, is read back first.)
  const onMain = autoDepositJobBefore(name, onMain0);
  const entry = PAYOUT_API.members[name];
  if (!entry || entry.operation !== 'replace') return onMain;
  assert.equal(entry.accepted_sha256, onMain, `${name}: main's bytes are the automatic payout API plan's accepted bytes`);
  const superseded = payoutApiSuperseded(name);
  assert.equal(superseded.live_sha256, entry.live_sha256, `${name}: the automatic payout API plan starts from the live bytes the plan it supersedes started from`);
  return superseded.accepted_sha256;
};
const payoutApiRowPre = (row0) => {
  // (The automatic check deposit job plan, which came later, is read back first.)
  const row = autoDepositJobRowPre(row0);
  if (!row || row.manifest !== PAYOUT_API_MANIFEST) return row;
  const found = Object.entries(PAYOUT_API.members).find(([, e]) => e.accepted_sha256 === row.accepted_sha256 && e.live_sha256 === row.expected_live_sha256);
  assert.ok(found, 'an automatic payout API row names its manifest entry');
  const [name, entry] = found;
  if (entry.operation === 'add') return undefined;
  const superseded = payoutApiSuperseded(name);
  return { ...row, accepted_sha256: superseded.accepted_sha256, expected_live_sha256: superseded.live_sha256, manifest: entry.supersedes_unapplied_manifest };
};
// DB validator SQL 195 trigger (2026-12-15, planning only): db-readonly-validate.mjs REPLACEs the SQL 187 validator bytes
// (a3e16399, the named 199-set, which the fifteenth production rebuild section recorded live) with main's (the named
// 200-set), held on SQL 195 (recorded live in staging, not in production); no rebuild section lists the new bytes.
// validatorSql195Before is a file's bytes before that plan (its live_sha256, else main's); validatorSql195RowPre reads the
// row as it stood before it (the SQL 187 validator plan's row, held on SQL 187). Only the automatic payout API plan is newer;
// it is read back first.
const VALIDATOR_SQL195_MANIFEST = 'aws/tests/fixtures/production-db-validator-sql195-trigger-manifest-2026-12-15.json';
const VALIDATOR_SQL195 = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, VALIDATOR_SQL195_MANIFEST), 'utf8'));
const validatorSql195Before = (name, onMain0) => {
  // (The automatic payout API plan, which came later, is read back first.)
  const onMain = payoutApiBefore(name, onMain0);
  const entry = VALIDATOR_SQL195.members[name];
  if (!entry) return onMain;
  assert.equal(entry.accepted_sha256, onMain, `${name}: main's bytes are the SQL 195 validator plan's accepted bytes`);
  return entry.live_sha256;
};
const validatorSql195RowPre = (row0) => {
  // (The automatic payout API plan, which came later, is read back first.)
  const row = payoutApiRowPre(row0);
  if (!row || row.manifest !== VALIDATOR_SQL195_MANIFEST) return row;
  const found = Object.entries(VALIDATOR_SQL195.members).find(([, e]) => e.accepted_sha256 === row.accepted_sha256 && e.live_sha256 === row.expected_live_sha256);
  assert.ok(found, 'a SQL 195 validator row names its manifest entry');
  const [name, entry] = found;
  const previous = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, entry.previous_manifest), 'utf8')).members[name];
  assert.equal(previous.accepted_sha256, entry.live_sha256, name);
  return {
    ...row, accepted_sha256: previous.accepted_sha256, expected_live_sha256: previous.live_sha256,
    sql_before: 'aws/workflows/sql/187_partner_api_connections.sql', manifest: entry.previous_manifest,
  };
};
// Automatic check deposits opt-in API (2026-12-15, planning only): app-services.mjs REPLACEs the applied partner API router
// bytes (31841d2d) to dispatch the Class A route tenant-auto-deposit-optin, auth-financial-totp.mjs REPLACEs the bytes the
// thirteenth production rebuild left live (18907fbf) to bind the deposit.auto_optin step-up, and auto-deposit-optin.mjs is a
// new ADD row; no rebuild section lists the new bytes. autoOptinBefore is a file's bytes before that plan (the manifest's
// live bytes when main's are its accepted bytes); autoOptinRowPre reads such a row as it stood before that plan (the row its
// previous manifest records; the ADD row did not exist). Only the SQL 195 validator plan is newer; it is read back first.
const AUTO_OPTIN_MANIFEST = 'aws/tests/fixtures/production-auto-deposit-optin-api-manifest-2026-12-15.json';
const AUTO_OPTIN = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, AUTO_OPTIN_MANIFEST), 'utf8'));
const autoOptinBefore = (name, onMain0) => {
  // (The SQL 195 validator plan, which came later, is read back first.)
  const onMain = validatorSql195Before(name, onMain0);
  const entry = AUTO_OPTIN.members[name];
  if (!entry || entry.operation !== 'replace') return onMain;
  assert.equal(entry.accepted_sha256, onMain, `${name}: main's bytes are the automatic check deposits opt-in API plan's accepted bytes`);
  return entry.live_sha256;
};
const autoOptinRowPre = (row0) => {
  // (The SQL 195 validator plan, which came later, is read back first.)
  const row = validatorSql195RowPre(row0);
  if (!row || row.manifest !== AUTO_OPTIN_MANIFEST) return row;
  const found = Object.entries(AUTO_OPTIN.members).find(([, e]) => e.accepted_sha256 === row.accepted_sha256 && e.live_sha256 === row.expected_live_sha256);
  assert.ok(found, 'an automatic check deposits opt-in API row names its manifest entry');
  const [name, entry] = found;
  if (entry.operation === 'add') return undefined;
  const previous = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, entry.previous_manifest), 'utf8')).members[name];
  return { ...row, accepted_sha256: previous.accepted_sha256, expected_live_sha256: previous.live_sha256, manifest: entry.previous_manifest };
};
const reviewEndorseBefore = (name, onMain0) => {
  // (The automatic check deposits opt-in API plan, which came later, is read back first.)
  const onMain = autoOptinBefore(name, onMain0);
  const entry = REVIEW_ENDORSE.members[name];
  if (!entry) return onMain;
  assert.equal(entry.accepted_sha256, onMain, `${name}: main's bytes are the review and endorsing API plan's accepted bytes`);
  return entry.live_sha256;
};
const reviewEndorseRowPre = (row0) => {
  // (The automatic check deposits opt-in API plan, which came later, is read back first.)
  const row = autoOptinRowPre(row0);
  if (!row || row.manifest !== REVIEW_ENDORSE_MANIFEST) return row;
  const found = Object.entries(REVIEW_ENDORSE.members).find(([, e]) => e.accepted_sha256 === row.accepted_sha256 && e.live_sha256 === row.expected_live_sha256);
  assert.ok(found, 'a review and endorsing API row names its manifest entry');
  const [name, entry] = found;
  return { ...row, accepted_sha256: entry.live_sha256, expected_live_sha256: entry.live_sha256, sql_before: REVIEW_ENDORSE_PREVIOUS_HOLD[name], manifest: entry.previous_manifest };
};
const verifyKeyBefore = (name, onMain0) => {
  // (The review and endorsing API plan, which came later, is read back first.)
  const onMain = reviewEndorseBefore(name, onMain0);
  const entry = VERIFY_KEY.members[name];
  if (!entry) return onMain;
  assert.equal(entry.accepted_sha256, onMain, `${name}: main's bytes are the verify-own-FI-key plan's accepted bytes`);
  return entry.live_sha256;
};
// (Production record, 2026-12-14: the verify-own-FI-key row was applied by production run 49350596347; it now expects the
// applied bytes and names the applied record. verifyKeyRecordRowPre reads it as planned (the planning manifest, expecting its
// live bytes); verifyKeyRowPre applies it first.)
const VERIFY_KEY_APPLIED_MANIFEST = 'aws/tests/fixtures/production-checkalt-verify-own-fi-key-applied-manifest-2026-12-14.json';
const VERIFY_KEY_APPLIED = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, VERIFY_KEY_APPLIED_MANIFEST), 'utf8'));
const verifyKeyRecordRowPre = (row0) => {
  // (The review and endorsing API plan, which came later, is read back first.)
  const row = reviewEndorseRowPre(row0);
  if (!row || row.manifest !== VERIFY_KEY_APPLIED_MANIFEST) return row;
  const found = Object.entries(VERIFY_KEY_APPLIED.members).find(([, e]) => e.accepted_sha256 === row.accepted_sha256 && e.live_sha256 === row.expected_live_sha256);
  assert.ok(found, 'a verify-own-FI-key applied row names its applied record entry');
  const [name, entry] = found;
  const planned = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, entry.previous_manifest), 'utf8')).members[name];
  return { ...row, expected_live_sha256: planned.live_sha256, manifest: entry.previous_manifest };
};
const verifyKeyRowPre = (row0) => {
  const row = verifyKeyRecordRowPre(row0);
  if (!row || row.manifest !== VERIFY_KEY_MANIFEST) return row;
  const found = Object.entries(VERIFY_KEY.members).find(([, e]) => e.accepted_sha256 === row.accepted_sha256 && e.live_sha256 === row.expected_live_sha256);
  assert.ok(found, 'a verify-own-FI-key row names its manifest entry');
  const [, entry] = found;
  return { ...row, accepted_sha256: entry.live_sha256, expected_live_sha256: entry.live_sha256, manifest: entry.previous_manifest };
};
const ownFiKeyBefore = (name, onMain0) => {
  const onMain = verifyKeyBefore(name, onMain0);
  const entry = OWN_FI_KEY.members[name];
  if (!entry) return onMain;
  assert.equal(entry.accepted_sha256, onMain, `${name}: main's bytes are the require-own-FI-key plan's accepted bytes`);
  return entry.live_sha256;
};
// Partner webhook sender route (2026-12-09, planning only): index.mjs REPLACEs the bytes the twelfth production rebuild
// section put live (inspect 47207508363, apply 47216240312) to route the scheduler job 'partner-webhook-send'. index.mjs is
// not an overlay member; no rebuild section lists the new bytes yet. partnerWebhookRouteBefore is a file's bytes before that
// plan (its live_sha256, else main's).
const PARTNER_WEBHOOK_ROUTE_MANIFEST = 'aws/tests/fixtures/partner-webhook-sender-route-manifest-2026-12-09.json';
const PARTNER_WEBHOOK_ROUTE = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, PARTNER_WEBHOOK_ROUTE_MANIFEST), 'utf8'));
const partnerWebhookRouteBefore = (name, onMain) => {
  const entry = PARTNER_WEBHOOK_ROUTE.members[name];
  if (!entry) return onMain;
  assert.equal(entry.accepted_sha256, onMain, `${name}: main's bytes are the partner webhook sender route plan's accepted bytes`);
  return entry.live_sha256;
};
// Bedrock test route (2026-12-14, planning only): index.mjs REPLACEs the bytes the partner webhook sender route plan accepted
// (applied by the sixteenth staging section and the current production section) to route POST /functions/v1/bedrock-test.
// index.mjs is not an overlay member; no rebuild section lists the new bytes yet. bedrockRouteBefore is a file's bytes
// before that plan (its live_sha256, else main's); the sections keep the hashes they recorded as evidence.
const BEDROCK_ROUTE_MANIFEST = 'aws/tests/fixtures/bedrock-test-route-manifest-2026-12-14.json';
const BEDROCK_ROUTE = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, BEDROCK_ROUTE_MANIFEST), 'utf8'));
const bedrockRouteBefore = (name, onMain) => {
  const entry = BEDROCK_ROUTE.members[name];
  if (!entry) return onMain;
  assert.equal(entry.accepted_sha256, onMain, `${name}: main's bytes are the Bedrock test route plan's accepted bytes`);
  return entry.live_sha256;
};
// Daily endorsement reminders (2026-12-14, planning only): index.mjs REPLACEs the bytes the Bedrock test route plan accepted
// (applied by the seventeenth staging section) to route the scheduler-direct job endorsement-reminders. index.mjs is not an
// overlay member; no rebuild section lists the new bytes yet. reminderRouteBefore is a file's bytes before that plan (its
// live_sha256, else main's); the sections keep the hashes they recorded as evidence.
const REMINDER_ROUTE_MANIFEST = 'aws/tests/fixtures/endorsement-reminders-route-manifest-2026-12-14.json';
const REMINDER_ROUTE = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, REMINDER_ROUTE_MANIFEST), 'utf8'));
const reminderRouteBefore = (name, onMain) => {
  const entry = REMINDER_ROUTE.members[name];
  if (!entry) return onMain;
  assert.equal(entry.accepted_sha256, onMain, `${name}: main's bytes are the endorsement reminders route plan's accepted bytes`);
  return entry.live_sha256;
};
// Auto-deposit dry run (2026-12-15, planning only): index.mjs REPLACEs the bytes the endorsement reminders route plan accepted
// (applied by the eighteenth staging section) to route the scheduler-direct job auto-deposit-dry-run. index.mjs is not an
// overlay member; no rebuild section lists the new bytes yet. dryRunRouteBefore is a file's bytes before that plan (its
// live_sha256, else main's); the sections keep the hashes they recorded as evidence.
const DRY_RUN_ROUTE_MANIFEST = 'aws/tests/fixtures/auto-deposit-dry-run-route-manifest-2026-12-15.json';
const DRY_RUN_ROUTE = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, DRY_RUN_ROUTE_MANIFEST), 'utf8'));
// Auto-payout dry run (2026-12-15, planning only): index.mjs REPLACEs the bytes the auto-deposit dry run route plan accepted
// (applied by the twentieth staging section) to route the scheduler-direct job auto-payout-dry-run. index.mjs is not an
// overlay member; no rebuild section lists the new bytes yet. payoutDryRunRouteBefore is a file's bytes before that plan
// (its live_sha256, else main's). It is the newest plan that moves index.mjs, so dryRunRouteBefore reads it back first.
const PAYOUT_DRY_RUN_ROUTE_MANIFEST = 'aws/tests/fixtures/auto-payout-dry-run-route-manifest-2026-12-15.json';
const PAYOUT_DRY_RUN_ROUTE = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, PAYOUT_DRY_RUN_ROUTE_MANIFEST), 'utf8'));
// Automatic check deposit job route (2026-12-15, planning only): index.mjs REPLACEs the bytes the auto-payout dry run route
// plan accepted to route the scheduler-direct job auto-deposit. index.mjs is not an overlay member; the twenty-sixth staging
// section (inspect 49629913566) lists the new bytes. autoDepositRouteBefore is a file's bytes before that plan (its live_sha256, else main's). It was the
// newest plan that moves index.mjs until the automatic payout job route plan; payoutDryRunRouteBefore reads it back first.
const AUTO_DEPOSIT_ROUTE_MANIFEST = 'aws/tests/fixtures/auto-deposit-route-manifest-2026-12-15.json';
const AUTO_DEPOSIT_ROUTE = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, AUTO_DEPOSIT_ROUTE_MANIFEST), 'utf8'));
// Automatic payout job route (2026-12-15, planning only): index.mjs REPLACEs the bytes the automatic check deposit job route
// plan accepted (applied by the twenty-sixth staging section) to route the scheduler-direct job auto-payout. index.mjs is
// not an overlay member; the twenty-seventh staging section (inspect 49648041013) lists the new bytes. autoPayoutRouteBefore is a file's bytes before that
// plan (its live_sha256, else main's). It is the newest plan that moves index.mjs, so autoDepositRouteBefore reads it back
// first.
const AUTO_PAYOUT_ROUTE_MANIFEST = 'aws/tests/fixtures/auto-payout-route-manifest-2026-12-15.json';
const AUTO_PAYOUT_ROUTE = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, AUTO_PAYOUT_ROUTE_MANIFEST), 'utf8'));
// Bedrock AI taken off main (2026-12-16, planning only; owner "Leave out bedrock AI", "Yes, take Bedrock off main and save it
// on a branch"; main with Bedrock is kept on claude/bedrock-saved): index.mjs REPLACEs the bytes the automatic payout job
// route plan accepted (applied by the twenty-seventh staging section) to drop POST /functions/v1/bedrock-test; bedrock.mjs and
// bedrock-test.mjs are removed; package.json and package-lock.json go back to their bytes before the Bedrock helper. None is
// an overlay member; the twenty-eighth staging section (inspect 49687536157) lists the new bytes. mainBytes is a file's sha256 on
// main (null when main does not have it); bedrockRemovalBefore is a file's bytes before that plan (its live_sha256, else main's). It is the newest plan, so
// autoPayoutRouteBefore reads it back first. The sections keep the hashes they recorded as evidence.
const BEDROCK_REMOVAL_MANIFEST = 'aws/tests/fixtures/bedrock-removal-manifest-2026-12-16.json';
const BEDROCK_REMOVAL = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, BEDROCK_REMOVAL_MANIFEST), 'utf8'));
const mainBytes = (name) => {
  const abs = path.join(REPO_ROOT, 'aws/functions/api', name);
  return fs.existsSync(abs) ? sha256(fs.readFileSync(abs)) : null;
};
// Invoices show the company, not Moov (2026-12-16, planning only): invoice-provider.mjs REPLACEs the bytes the twelfth staging
// and production sections applied, so the resend email links to the company's own /invoice/<token> page. It is not an overlay
// member; the thirtieth staging section (inspect 49956447868) lists the new bytes. invoiceLinkBefore is a file's bytes before
// that plan (its live_sha256, else main's). It is the newest plan, so bedrockRemovalBefore reads it back first.
const INVOICE_LINK_MANIFEST = 'aws/tests/fixtures/invoice-branded-link-manifest-2026-12-16.json';
const INVOICE_LINK = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, INVOICE_LINK_MANIFEST), 'utf8'));
const invoiceLinkBefore = (name, onMain0) => {
  // (The wallet-aware payout speeds plan, 2026-12-17, which came later and moved three overlay members on, is read back first.)
  const onMain = walletSpeedsBefore(name, onMain0);
  const entry = INVOICE_LINK.members[name];
  if (!entry) return onMain;
  assert.equal(entry.accepted_sha256, onMain, `${name}: main's bytes are the invoice branded link plan's accepted bytes`);
  return entry.live_sha256;
};
// Pull early waits two business days and pulls only the review shares (2026-12-19, planning only): wallet-topup-plan.mjs and
// wallet-topup.mjs REPLACE the bytes the thirty-third staging section and the twentieth production section added. They are
// not overlay members; the thirty-eighth staging section (inspect 50488219426) and the twenty-third production section
// (inspect 50495398763) list the new bytes, no other rebuild section does. pullWaitBefore is a file's bytes before that plan (its
// live_sha256, else main's).
const PULL_WAIT_MANIFEST = 'aws/tests/fixtures/pull-early-wait-manifest-2026-12-19.json';
const PULL_WAIT = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, PULL_WAIT_MANIFEST), 'utf8'));
const pullWaitBefore = (name, onMain) => {
  const entry = PULL_WAIT.members[name];
  if (!entry) return onMain;
  assert.equal(entry.operation, 'replace', name);
  assert.equal(entry.accepted_sha256, onMain, `${name}: main's bytes are the pull early wait plan's accepted bytes`);
  return entry.live_sha256;
};
const walletTopupRouteBefore = (name, onMain0) => {
  // (The ClaimTitan notes route plan, 2026-12-20, planning only, the newest plan that moves index.mjs, is read back first.)
  const onMain = ctNotesRouteBefore(name, onMain0);
  const entry = WALLET_TOPUP_ROUTE.members[name];
  if (!entry) return onMain;
  assert.equal(entry.accepted_sha256, onMain, `${name}: main's bytes are the wallet top-up route plan's accepted bytes`);
  return entry.live_sha256;
};
const bedrockRemovalBefore = (name, onMain0) => {
  // (The invoice branded link plan, which came later, is read back first; and before it the wallet top-up route plan,
  // 2026-12-17, planning only, the newest plan that moves index.mjs.)
  const onMain = invoiceLinkBefore(name, walletTopupRouteBefore(name, onMain0));
  const entry = BEDROCK_REMOVAL.members[name];
  if (!entry) return onMain;
  if (entry.operation === 'remove') assert.equal(onMain, null, `${name}: the Bedrock removal plan removes it, so main does not have it`);
  else assert.equal(entry.accepted_sha256, onMain, `${name}: main's bytes are the Bedrock removal plan's accepted bytes`);
  return entry.live_sha256;
};
const autoPayoutRouteBefore = (name, onMain0) => {
  // (The Bedrock removal plan, which came later, is read back first.)
  const onMain = bedrockRemovalBefore(name, onMain0);
  const entry = AUTO_PAYOUT_ROUTE.members[name];
  if (!entry) return onMain;
  assert.equal(entry.accepted_sha256, onMain, `${name}: main's bytes are the automatic payout job route plan's accepted bytes`);
  return entry.live_sha256;
};
const autoDepositRouteBefore = (name, onMain0) => {
  // (The automatic payout job route plan, which came later, is read back first.)
  const onMain = autoPayoutRouteBefore(name, onMain0);
  const entry = AUTO_DEPOSIT_ROUTE.members[name];
  if (!entry) return onMain;
  assert.equal(entry.accepted_sha256, onMain, `${name}: main's bytes are the automatic check deposit job route plan's accepted bytes`);
  return entry.live_sha256;
};
const payoutDryRunRouteBefore = (name, onMain0) => {
  // (The automatic check deposit job route plan, which came later, is read back first.)
  const onMain = autoDepositRouteBefore(name, onMain0);
  const entry = PAYOUT_DRY_RUN_ROUTE.members[name];
  if (!entry) return onMain;
  assert.equal(entry.accepted_sha256, onMain, `${name}: main's bytes are the auto-payout dry run route plan's accepted bytes`);
  return entry.live_sha256;
};
const dryRunRouteBefore = (name, onMain0) => {
  // (The auto-payout dry run route plan, which came later, is read back first.)
  const onMain = payoutDryRunRouteBefore(name, onMain0);
  const entry = DRY_RUN_ROUTE.members[name];
  if (!entry) return onMain;
  assert.equal(entry.accepted_sha256, onMain, `${name}: main's bytes are the auto-deposit dry run route plan's accepted bytes`);
  return entry.live_sha256;
};
// Auto-deposit dry run, listed companies only (2026-12-15, planning only): auto-deposit-dry-run.mjs REPLACEs the bytes the
// twentieth staging section added (apply 49439797541) to read only the tenant ids its schedule lists. The twenty-first
// staging section (inspect 49449472355) lists the new bytes. dryRunTenantsBefore is a file's bytes before that plan (its live_sha256, else main's).
const DRY_RUN_TENANTS_MANIFEST = 'aws/tests/fixtures/auto-deposit-dry-run-tenants-manifest-2026-12-15.json';
const DRY_RUN_TENANTS = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, DRY_RUN_TENANTS_MANIFEST), 'utf8'));
const dryRunTenantsBefore = (name, onMain) => {
  const entry = DRY_RUN_TENANTS.members[name];
  if (!entry) return onMain;
  assert.equal(entry.accepted_sha256, onMain, `${name}: main's bytes are the auto-deposit dry run tenants plan's accepted bytes`);
  return entry.live_sha256;
};
// Production record (2026-12-09): partner-api.mjs and partner-connections.mjs (ADD) and app-services.mjs (REPLACE) applied by
// production runs 48371038673, 48372293414 and 48372985805; providers/onboarding/handlers.mjs and providers/catalog.mjs (REPLACE)
// by 48374428942 and 48375680680. Each REPLACE row now expects the applied bytes and names its applied record; main's bytes do
// not move. record1209RowPre reads such a row as planned (its planning manifest, expecting that manifest's live bytes) and is
// the newest read-back: bankRemoveRowPre applies it first.
const RECORD_1209_APPLIED_MANIFESTS = [
  'aws/tests/fixtures/production-partner-api-routes-applied-manifest-2026-12-09.json',
  'aws/tests/fixtures/production-moov-bank-account-remove-api-applied-manifest-2026-12-09.json',
];
const RECORD_1209_APPLIED = Object.fromEntries(RECORD_1209_APPLIED_MANIFESTS.map((rel) => [rel, JSON.parse(fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8'))]));
// Loss draft mortgage company link fix (2026-12-10, planning only): write-check-workflow.mjs REPLACE from its 2026-12-07
// applied bytes; no hold moves; no rebuild section lists the new bytes. mortgageLinkBefore is a file's bytes before that plan
// (its live_sha256, else main's) and lossDraftAddDocumentBefore applies it first; mortgageLinkRowPre reads a row as it stood
// before it (back on its applied record) and is the newest read-back, so record1209RowPre, and through it every older one,
// applies it first.
const MORTGAGE_LINK_MANIFEST = 'aws/tests/fixtures/production-loss-draft-mortgage-company-link-uuid-manifest-2026-12-10.json';
const MORTGAGE_LINK = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, MORTGAGE_LINK_MANIFEST), 'utf8'));
const mortgageLinkBefore = (name, onMain) => {
  const entry = MORTGAGE_LINK.members[name];
  if (!entry) return onMain;
  assert.equal(entry.accepted_sha256, onMain, `${name}: main's bytes are the mortgage company link fix's accepted bytes`);
  return entry.live_sha256;
};
// Production record (2026-12-10): write-check-workflow.mjs applied by production run 48638121088; its row now expects the
// applied bytes and names its applied record. mortgageLinkRecordRowPre reads that row as planned (the planning manifest,
// expecting its live bytes); mortgageLinkRowPre applies it first.
const MORTGAGE_LINK_APPLIED_MANIFEST = 'aws/tests/fixtures/production-loss-draft-mortgage-company-link-uuid-applied-manifest-2026-12-10.json';
const MORTGAGE_LINK_APPLIED = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, MORTGAGE_LINK_APPLIED_MANIFEST), 'utf8'));
// (The require-own-FI-key plan, 2026-12-11, planning only, is the newest row change: ownFiKeyRowPre reads its rows back as
// the 2026-12-07 applied record left them, each accepting and expecting its applied bytes; mortgageLinkRecordRowPre applies it
// first.)
// (Production record, 2026-12-11: the three require-own-FI-key rows were applied by production runs 48877094689, 48877227973
// and 48877404127; each now expects the applied bytes and names the applied record. ownFiKeyRecordRowPre reads such a row as
// planned (the planning manifest, expecting its live bytes); ownFiKeyRowPre applies it first.)
const OWN_FI_KEY_APPLIED_MANIFEST = 'aws/tests/fixtures/production-checkalt-require-own-fi-key-applied-manifest-2026-12-11.json';
const OWN_FI_KEY_APPLIED = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, OWN_FI_KEY_APPLIED_MANIFEST), 'utf8'));
const ownFiKeyRecordRowPre = (row0) => {
  const row = verifyKeyRowPre(row0);
  if (!row || row.manifest !== OWN_FI_KEY_APPLIED_MANIFEST) return row;
  const found = Object.entries(OWN_FI_KEY_APPLIED.members).find(([, e]) => e.accepted_sha256 === row.accepted_sha256 && e.live_sha256 === row.expected_live_sha256);
  assert.ok(found, 'a require-own-FI-key applied row names its applied record entry');
  const [name, entry] = found;
  const planned = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, entry.previous_manifest), 'utf8')).members[name];
  return { ...row, expected_live_sha256: planned.live_sha256, manifest: entry.previous_manifest };
};
const ownFiKeyRowPre = (row0) => {
  const row = ownFiKeyRecordRowPre(row0);
  if (!row || row.manifest !== OWN_FI_KEY_MANIFEST) return row;
  const found = Object.entries(OWN_FI_KEY.members).find(([, e]) => e.accepted_sha256 === row.accepted_sha256 && e.live_sha256 === row.expected_live_sha256);
  assert.ok(found, 'a require-own-FI-key row names its manifest entry');
  const [, entry] = found;
  return { ...row, accepted_sha256: entry.live_sha256, expected_live_sha256: entry.live_sha256, manifest: entry.previous_manifest };
};
const mortgageLinkRecordRowPre = (row0) => {
  const row = ownFiKeyRowPre(row0);
  if (!row || row.manifest !== MORTGAGE_LINK_APPLIED_MANIFEST) return row;
  const found = Object.entries(MORTGAGE_LINK_APPLIED.members).find(([, e]) => e.accepted_sha256 === row.accepted_sha256 && e.live_sha256 === row.expected_live_sha256);
  assert.ok(found, 'the mortgage company link applied row names its applied record entry');
  const [name, entry] = found;
  const planned = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, entry.previous_manifest), 'utf8')).members[name];
  return { ...row, expected_live_sha256: planned.live_sha256, manifest: entry.previous_manifest };
};
const mortgageLinkRowPre = (row0) => {
  const row = mortgageLinkRecordRowPre(row0);
  if (!row || row.manifest !== MORTGAGE_LINK_MANIFEST) return row;
  const found = Object.entries(MORTGAGE_LINK.members).find(([, e]) => e.accepted_sha256 === row.accepted_sha256 && e.live_sha256 === row.expected_live_sha256);
  assert.ok(found, 'a mortgage company link fix row names its manifest entry');
  const [, entry] = found;
  return { ...row, accepted_sha256: entry.live_sha256, expected_live_sha256: entry.live_sha256, manifest: entry.previous_manifest };
};
const record1209RowPre = (row0) => {
  // (The mortgage company link fix, which came later, is read back first.)
  const row = mortgageLinkRowPre(row0);
  if (!row || !RECORD_1209_APPLIED[row.manifest]) return row;
  const found = Object.entries(RECORD_1209_APPLIED[row.manifest].members).find(([, e]) => e.operation === 'replace' && e.accepted_sha256 === row.accepted_sha256 && e.live_sha256 === row.expected_live_sha256);
  assert.ok(found, 'a 2026-12-09 applied row names its applied record entry');
  const [name, entry] = found;
  const planned = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, entry.previous_manifest), 'utf8')).members[name];
  return { ...row, expected_live_sha256: planned.live_sha256, manifest: entry.previous_manifest };
};
// Remove bank account API (2026-12-09, planning only): providers/onboarding/handlers.mjs and providers/catalog.mjs REPLACE from
// the bytes their 2026-12-07 applied records put live; no hold moves; no rebuild section lists the new bytes. bankRemoveBefore
// is a file's bytes before that plan (its live_sha256, else main's), applied to main's bytes before the fee plan agreement API
// read (feePlanBefore(name, bankRemoveBefore(name, ...))); bankRemoveRowPre reads a row as it stood before it (back on its
// applied record) and is the newest read-back.
const BANK_REMOVE_API_MANIFEST = 'aws/tests/fixtures/production-moov-bank-account-remove-api-manifest-2026-12-09.json';
const BANK_REMOVE_API = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, BANK_REMOVE_API_MANIFEST), 'utf8'));
const bankRemoveBefore = (name, onMain) => {
  const entry = BANK_REMOVE_API.members[name];
  if (!entry) return onMain;
  assert.equal(entry.accepted_sha256, onMain, `${name}: main's bytes are the remove bank account API plan's accepted bytes`);
  return entry.live_sha256;
};
const bankRemoveRowPre = (row0) => {
  // (The 2026-12-09 production record, which came later, is read back first.)
  const row = record1209RowPre(row0);
  if (!row || row.manifest !== BANK_REMOVE_API_MANIFEST) return row;
  const found = Object.entries(BANK_REMOVE_API.members).find(([, e]) => e.accepted_sha256 === row.accepted_sha256 && e.live_sha256 === row.expected_live_sha256);
  assert.ok(found, 'a remove bank account API row names its manifest entry');
  const [, entry] = found;
  return { ...row, accepted_sha256: entry.live_sha256, expected_live_sha256: entry.live_sha256, manifest: entry.previous_manifest };
};
// Fee plan agreement API (2026-12-07, planning only, intended for the full-package rebuild): ADD
// providers/onboarding/fee-plan-agreement.mjs and REPLACE providers/onboarding/handlers.mjs and providers/catalog.mjs from
// main's bytes as their rows recorded them; no hold moves. No rebuild section lists the new bytes. feePlanBefore is a file's
// bytes before that plan (its live_sha256 for a REPLACE, else main's), applied to main's bytes before every older read
// (tenantFiKeyBefore(name, feePlanBefore(name, ...))); feePlanRowPre reads a row as it stood before it (its previous record's
// row) and is the newest read-back, so monitoredClaimsRowPre, and through it every older one, applies it first.
const FEE_PLAN_API_MANIFEST = 'aws/tests/fixtures/production-moov-fee-plan-agreement-api-manifest-2026-12-07.json';
const FEE_PLAN_API = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, FEE_PLAN_API_MANIFEST), 'utf8'));
const feePlanBefore = (name, onMain) => {
  const entry = FEE_PLAN_API.members[name];
  if (!entry || entry.operation !== 'replace') return onMain;
  assert.equal(entry.accepted_sha256, onMain, `${name}: main's bytes are the fee plan agreement API plan's accepted bytes`);
  return entry.live_sha256;
};
// Fee plan catalog reconciliation (2026-12-07, planning only): providers/catalog.mjs's overlay row names its own manifest and
// expects production's live bytes; main's bytes do not move. feeCatalogReconRowPre reads the row as the fee plan agreement
// API plan recorded it; feePlanRowPre applies it first.
const FEE_CATALOG_RECON_MANIFEST = 'aws/tests/fixtures/production-fee-plan-catalog-reconciliation-manifest-2026-12-07.json';
const FEE_CATALOG_RECON = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, FEE_CATALOG_RECON_MANIFEST), 'utf8'));
// Second loss draft API (2026-12-08, SQL 186, planning only): workflow-rpc.mjs REPLACE from the Monitored Claims applied bytes;
// no hold moves; no rebuild section lists the new bytes. secondLossDraftBefore is a file's bytes before that plan (its
// live_sha256, else main's); secondLossDraftRowPre reads a row as it stood before it (back on its applied record) and is the
// newest read-back, so overlayRecordRowPre, and through it every older one, applies it first.
const SECOND_LOSS_DRAFT_API_MANIFEST = 'aws/tests/fixtures/production-second-loss-draft-api-manifest-2026-12-08.json';
const SECOND_LOSS_DRAFT_API = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, SECOND_LOSS_DRAFT_API_MANIFEST), 'utf8'));
// Loss draft Add document API (2026-12-08, SQL 188, planning only): workflow-rpc.mjs REPLACE from the second loss draft API
// applied bytes; no hold moves; no rebuild section lists the new bytes. lossDraftAddDocumentBefore is a file's bytes before that
// plan (its live_sha256, else main's) and secondLossDraftBefore applies it first; lossDraftAddDocumentRowPre reads a row as it
// stood before it (back on the second loss draft applied record) and is the newest read-back, so secondLossDraftRecordRowPre,
// and through it every older one, applies it first.
const LOSS_DRAFT_ADD_DOCUMENT_API_MANIFEST = 'aws/tests/fixtures/production-loss-draft-add-document-api-manifest-2026-12-08.json';
const LOSS_DRAFT_ADD_DOCUMENT_API = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, LOSS_DRAFT_ADD_DOCUMENT_API_MANIFEST), 'utf8'));
const lossDraftAddDocumentBefore = (name, onMain0) => {
  // (The mortgage company link fix, which came later, is read back first.)
  const onMain = mortgageLinkBefore(name, onMain0);
  const entry = LOSS_DRAFT_ADD_DOCUMENT_API.members[name];
  if (!entry) return onMain;
  assert.equal(entry.accepted_sha256, onMain, `${name}: main's bytes are the loss draft Add document API plan's accepted bytes`);
  return entry.live_sha256;
};
// Production record (2026-12-08): workflow-rpc.mjs applied by production run 48188914228; its row now expects the applied bytes
// and names its applied record. lossDraftAddDocumentRecordRowPre reads that row as planned (the planning manifest, expecting
// its live bytes); lossDraftAddDocumentRowPre applies it first.
const LOSS_DRAFT_ADD_DOCUMENT_APPLIED_MANIFEST = 'aws/tests/fixtures/production-loss-draft-add-document-api-applied-manifest-2026-12-08.json';
const LOSS_DRAFT_ADD_DOCUMENT_APPLIED = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, LOSS_DRAFT_ADD_DOCUMENT_APPLIED_MANIFEST), 'utf8'));
const lossDraftAddDocumentRecordRowPre = (row0) => {
  // (The remove bank account API plan, which came later, is read back first.)
  const row = bankRemoveRowPre(row0);
  if (!row || row.manifest !== LOSS_DRAFT_ADD_DOCUMENT_APPLIED_MANIFEST) return row;
  const found = Object.entries(LOSS_DRAFT_ADD_DOCUMENT_APPLIED.members).find(([, e]) => e.accepted_sha256 === row.accepted_sha256 && e.live_sha256 === row.expected_live_sha256);
  assert.ok(found, 'the loss draft Add document applied row names its applied record entry');
  const [name, entry] = found;
  const planned = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, entry.previous_manifest), 'utf8')).members[name];
  return { ...row, expected_live_sha256: planned.live_sha256, manifest: entry.previous_manifest };
};
const lossDraftAddDocumentRowPre = (row0) => {
  const row = lossDraftAddDocumentRecordRowPre(row0);
  if (!row || row.manifest !== LOSS_DRAFT_ADD_DOCUMENT_API_MANIFEST) return row;
  const found = Object.entries(LOSS_DRAFT_ADD_DOCUMENT_API.members).find(([, e]) => e.accepted_sha256 === row.accepted_sha256 && e.live_sha256 === row.expected_live_sha256);
  assert.ok(found, 'a loss draft Add document API row names its manifest entry');
  const [, entry] = found;
  return { ...row, accepted_sha256: entry.live_sha256, expected_live_sha256: entry.live_sha256, manifest: entry.previous_manifest };
};
const secondLossDraftBefore = (name, onMain0) => {
  const onMain = lossDraftAddDocumentBefore(name, onMain0);
  const entry = SECOND_LOSS_DRAFT_API.members[name];
  if (!entry) return onMain;
  assert.equal(entry.accepted_sha256, onMain, `${name}: main's bytes are the second loss draft API plan's accepted bytes`);
  return entry.live_sha256;
};
// Production record (2026-12-08): workflow-rpc.mjs applied by production run 47979777499; its row now expects the applied bytes
// and names its applied record. secondLossDraftRecordRowPre reads that row as planned (the planning manifest, expecting its
// live bytes); secondLossDraftRowPre applies it first.
const SECOND_LOSS_DRAFT_APPLIED_MANIFEST = 'aws/tests/fixtures/production-second-loss-draft-api-applied-manifest-2026-12-08.json';
const SECOND_LOSS_DRAFT_APPLIED = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, SECOND_LOSS_DRAFT_APPLIED_MANIFEST), 'utf8'));
const secondLossDraftRecordRowPre = (row0) => {
  const row = lossDraftAddDocumentRowPre(row0);
  if (!row || row.manifest !== SECOND_LOSS_DRAFT_APPLIED_MANIFEST) return row;
  const found = Object.entries(SECOND_LOSS_DRAFT_APPLIED.members).find(([, e]) => e.accepted_sha256 === row.accepted_sha256 && e.live_sha256 === row.expected_live_sha256);
  assert.ok(found, 'the second loss draft applied row names its applied record entry');
  const [name, entry] = found;
  const planned = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, entry.previous_manifest), 'utf8')).members[name];
  return { ...row, expected_live_sha256: planned.live_sha256, manifest: entry.previous_manifest };
};
const secondLossDraftRowPre = (row0) => {
  const row = secondLossDraftRecordRowPre(row0);
  if (!row || row.manifest !== SECOND_LOSS_DRAFT_API_MANIFEST) return row;
  const found = Object.entries(SECOND_LOSS_DRAFT_API.members).find(([, e]) => e.accepted_sha256 === row.accepted_sha256 && e.live_sha256 === row.expected_live_sha256);
  assert.ok(found, 'a second loss draft API row names its manifest entry');
  const [, entry] = found;
  return { ...row, accepted_sha256: entry.live_sha256, expected_live_sha256: entry.live_sha256, manifest: entry.previous_manifest };
};
// DB validator SQL 187 trigger (2026-12-08, owner "Fix it"): db-readonly-validate.mjs REPLACE from the SQL 180 applied bytes
// (the named 199-set), held on SQL 187 (recorded live in staging, not in production); no rebuild section lists the new bytes.
// validatorSql187Before is a file's bytes before that plan (its live_sha256, else main's); validatorSql187RowPre reads the
// row as it stood before it (back on the SQL 180 applied record, held on SQL 180) and is the newest read-back, so
// overlayRecordRowPre applies it first.
const VALIDATOR_SQL187_MANIFEST = 'aws/tests/fixtures/production-db-validator-sql187-trigger-manifest-2026-12-08.json';
const VALIDATOR_SQL187 = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, VALIDATOR_SQL187_MANIFEST), 'utf8'));
const validatorSql187Before = (name, onMain) => {
  const entry = VALIDATOR_SQL187.members[name];
  if (!entry) return onMain;
  assert.equal(entry.accepted_sha256, onMain, `${name}: main's bytes are the SQL 187 validator plan's accepted bytes`);
  return entry.live_sha256;
};
const validatorSql187RowPre = (row) => {
  if (!row || row.manifest !== VALIDATOR_SQL187_MANIFEST) return row;
  const found = Object.entries(VALIDATOR_SQL187.members).find(([, e]) => e.accepted_sha256 === row.accepted_sha256 && e.live_sha256 === row.expected_live_sha256);
  assert.ok(found, 'a SQL 187 validator row names its manifest entry');
  const [, entry] = found;
  return {
    ...row, accepted_sha256: entry.live_sha256, expected_live_sha256: entry.live_sha256,
    sql_before: 'aws/workflows/sql/180_push_notification_names.sql', manifest: entry.previous_manifest,
  };
};
// Production overlay record (2026-12-07): the applied REPLACE rows expect main's bytes and name their applied manifest.
// overlayRecordRowPre reads such a row as planned (previous manifest's live bytes and name); it is the head of the chain.
const OVERLAY_RECORDS = [
  'aws/tests/fixtures/production-checkalt-tenant-fi-key-api-applied-manifest-2026-12-07.json',
  'aws/tests/fixtures/production-monitored-claims-api-applied-manifest-2026-12-07.json',
  'aws/tests/fixtures/production-endorsement-request-subject-api-applied-manifest-2026-12-07.json',
  // Second production record (2026-12-07): six members from main e475e0f8, read back the same way.
  'aws/tests/fixtures/production-moov-fee-plan-agreement-api-applied-manifest-2026-12-07.json',
  'aws/tests/fixtures/production-fee-plan-catalog-reconciliation-applied-manifest-2026-12-07.json',
  'aws/tests/fixtures/production-db-validator-sql180-trigger-applied-manifest-2026-12-07.json',
  'aws/tests/fixtures/production-monitored-claims-api-write-check-workflow-applied-manifest-2026-12-07.json',
  'aws/tests/fixtures/production-claim-timeline-subject-api-applied-manifest-2026-12-07.json',
].map((rel) => [rel, JSON.parse(fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8'))]);
const overlayRecordRowPre = (row0) => {
  // (The second loss draft API and SQL 187 validator plans, which came later, are read back first.)
  const row = secondLossDraftRowPre(validatorSql187RowPre(row0));
  const record = row && OVERLAY_RECORDS.find(([rel]) => rel === row.manifest)?.[1];
  if (!record) return row;
  const found = Object.entries(record.members).find(([, e]) => e.accepted_sha256 === row.accepted_sha256 && e.live_sha256 === row.expected_live_sha256);
  assert.ok(found, 'an applied overlay row names its applied record entry');
  const [name, entry] = found;
  const planned = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, entry.previous_manifest), 'utf8')).members[name];
  assert.equal(planned.accepted_sha256, entry.accepted_sha256, `${name}: the record applied the planned bytes`);
  return { ...row, expected_live_sha256: planned.live_sha256, manifest: entry.previous_manifest };
};
const feeCatalogReconRowPre = (row0) => {
  // (The production overlay record, which came later, is read back first.)
  const row = overlayRecordRowPre(row0);
  if (!row || row.manifest !== FEE_CATALOG_RECON_MANIFEST) return row;
  const found = Object.entries(FEE_CATALOG_RECON.members).find(([, e]) => e.accepted_sha256 === row.accepted_sha256 && e.live_sha256 === row.expected_live_sha256);
  assert.ok(found, 'a fee plan catalog reconciliation row names its manifest entry');
  const [name, entry] = found;
  const previous = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, entry.previous_manifest), 'utf8')).members[name];
  return { ...row, expected_live_sha256: previous.live_sha256, manifest: entry.previous_manifest };
};
const feePlanRowPre = (row0) => {
  const row = feeCatalogReconRowPre(row0);
  if (!row || row.manifest !== FEE_PLAN_API_MANIFEST) return row;
  const found = Object.entries(FEE_PLAN_API.members).find(([, e]) => e.accepted_sha256 === row.accepted_sha256 && e.live_sha256 === row.expected_live_sha256);
  assert.ok(found, 'a fee plan agreement API row names its manifest entry');
  const [name, entry] = found;
  if (entry.operation === 'add') return undefined;
  const previous = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, entry.previous_manifest), 'utf8')).members[name];
  return {
    operation: previous.operation,
    accepted_sha256: previous.accepted_sha256,
    expected_live_sha256: previous.live_sha256,
    sql_before: row.sql_before,
    manifest: entry.previous_manifest,
  };
};
// Monitored Claims API (2026-12-07, owner 2026-12-05; SQL 185; planning only): REPLACE write-allowlist.mjs, workflow-rpc.mjs and
// write-check-workflow.mjs from their applied bytes, each moved to the SQL 185 hold. monitoredClaimsBefore is a member's bytes
// before that plan; monitoredClaimsRowPre reads a row as it stood before it (the head of the chain: every later read-back
// starts from it).
const MONITORED_CLAIMS_API_MANIFEST = 'aws/tests/fixtures/production-monitored-claims-api-manifest-2026-12-07.json';
const MONITORED_CLAIMS_API = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, MONITORED_CLAIMS_API_MANIFEST), 'utf8'));
const MONITORED_CLAIMS_PREVIOUS_HOLD = Object.freeze({
  'write-allowlist.mjs': 'aws/workflows/sql/93_tenant_company_info.sql',
  'write-check-workflow.mjs': 'aws/workflows/sql/89_check_intake_items_column_update.sql',
  'workflow-rpc.mjs': 'aws/workflows/sql/167_claim_ledger_relink_check.sql',
});
const monitoredClaimsBefore = (name, onMain) => {
  const entry = MONITORED_CLAIMS_API.members[name];
  if (!entry) return onMain;
  assert.equal(entry.accepted_sha256, onMain, `${name}: main's bytes are the Monitored Claims API plan's accepted bytes`);
  return entry.live_sha256;
};
const monitoredClaimsRowPre = (row0) => {
  // (The fee plan agreement API plan, which came later, is read back first.)
  const row = feePlanRowPre(row0);
  if (!row || row.manifest !== MONITORED_CLAIMS_API_MANIFEST) return row;
  const found = Object.entries(MONITORED_CLAIMS_API.members).find(([, e]) => e.accepted_sha256 === row.accepted_sha256 && e.live_sha256 === row.expected_live_sha256);
  assert.ok(found, 'a Monitored Claims API row names its manifest entry');
  const [name, entry] = found;
  const previous = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, entry.previous_manifest), 'utf8')).members[name];
  return {
    operation: previous.operation,
    accepted_sha256: previous.accepted_sha256,
    expected_live_sha256: previous.live_sha256,
    sql_before: MONITORED_CLAIMS_PREVIOUS_HOLD[name],
    manifest: entry.previous_manifest,
  };
};
const tenantFiKeyRowPre = (row0) => {
  // (The Monitored Claims API plan, which came later, is read back first.)
  const row = monitoredClaimsRowPre(row0);
  if (!row || row.manifest !== TENANT_FI_KEY_API_MANIFEST) return row;
  const found = Object.entries(TENANT_FI_KEY_API.members).find(([, e]) => e.accepted_sha256 === row.accepted_sha256 && e.live_sha256 === row.expected_live_sha256);
  assert.ok(found, 'a Check Alt tenant FI key API row names its manifest entry');
  const [name, entry] = found;
  if (entry.operation === 'add') return undefined;
  const previous = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, entry.previous_manifest), 'utf8')).members[name];
  return {
    operation: previous.operation,
    accepted_sha256: previous.accepted_sha256,
    expected_live_sha256: previous.live_sha256,
    sql_before: row.sql_before,
    manifest: entry.previous_manifest,
  };
};
const CHECKALT_BU_API_MANIFEST = 'aws/tests/fixtures/production-checkalt-business-unit-api-manifest-2026-12-04.json';
const CHECKALT_BU_API = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, CHECKALT_BU_API_MANIFEST), 'utf8'));
const checkaltBuBefore = (name, onMain) => {
  const entry = CHECKALT_BU_API.members[name];
  if (!entry || entry.operation !== 'replace') return onMain;
  assert.equal(entry.accepted_sha256, onMain, `${name}: main's bytes are the Check Alt business unit API plan's accepted bytes`);
  return entry.live_sha256;
};
const checkaltBuRowPre = (row0) => {
  // (The Check Alt tenant FI key API plan, which came later, is read back first.)
  const row = tenantFiKeyRowPre(row0);
  if (!row || row.manifest !== CHECKALT_BU_API_MANIFEST) return row;
  const found = Object.entries(CHECKALT_BU_API.members).find(([, e]) => e.accepted_sha256 === row.accepted_sha256 && e.live_sha256 === row.expected_live_sha256);
  assert.ok(found, 'a Check Alt business unit API row names its manifest entry');
  const [name, entry] = found;
  if (entry.operation === 'add') return undefined;
  const previous = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, entry.previous_manifest), 'utf8')).members[name];
  return {
    operation: previous.operation,
    accepted_sha256: previous.accepted_sha256,
    expected_live_sha256: previous.live_sha256,
    sql_before: name === 'providers/production/checkalt-register.mjs' ? 'aws/workflows/sql/81_checkalt_production_register.sql' : row.sql_before,
    manifest: entry.previous_manifest,
  };
};
const SQL177_API_MANIFEST = 'aws/tests/fixtures/production-sql177-bank-numbers-api-manifest-2026-12-04.json';
const SQL177_API = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, SQL177_API_MANIFEST), 'utf8'));
const sql177Before = (name, onMain) => {
  const entry = SQL177_API.members[name];
  if (!entry || entry.operation !== 'replace') return onMain;
  assert.equal(entry.accepted_sha256, onMain, `${name}: main's bytes are the SQL 177 bank numbers API plan's accepted bytes`);
  return entry.live_sha256;
};
const sql177RowPre = (row0) => {
  // (The Check Alt business unit API plan, which came later, is read back first.)
  const row = checkaltBuRowPre(row0);
  if (!row || row.manifest !== SQL177_API_MANIFEST) return row;
  const found = Object.entries(SQL177_API.members).find(([, e]) => e.accepted_sha256 === row.accepted_sha256 && e.live_sha256 === row.expected_live_sha256);
  assert.ok(found, 'a SQL 177 bank numbers API row names its manifest entry');
  const [name, entry] = found;
  if (entry.operation === 'add') return undefined;
  const previous = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, entry.previous_manifest), 'utf8')).members[name];
  return {
    operation: previous.operation,
    accepted_sha256: previous.accepted_sha256,
    expected_live_sha256: previous.live_sha256,
    sql_before: name === 'providers/onboarding/handlers.mjs' ? 'aws/workflows/sql/105_onboarding_payment_table_grants.sql' : row.sql_before,
    manifest: entry.previous_manifest,
  };
};
// Tenant company type API field (2026-12-02, planning only; SQL 175; owner 2026-12-01 "Platform tenant sets it. There should be
// a drop down to select the type of company."): tenant-billing-handlers.mjs REPLACEs its vendor payments API applied bytes
// through the production overlay plan (its hold moves from SQL 154 to SQL 175, recorded live), planning only. Not a member of
// any recorded rebuild section. companyTypeApiPre reads such a row as it stood before that plan (the vendor payments API
// applied row, held on SQL 154); it is the newest plan for that row, so deskRecordPre, and through it every older read-back,
// applies it first.
const COMPANY_TYPE_API_MANIFEST = 'aws/tests/fixtures/production-tenant-company-type-api-manifest-2026-12-02.json';
const COMPANY_TYPE_API_PREVIOUS_HOLD = 'aws/workflows/sql/154_tenant_starter_package.sql';
// Applied 2026-12-02 (production run 46922051673, VERIFIED): the row expects main's bytes and names the applied record,
// whose previous_manifest is the planning manifest. companyTypeApiRecordPre reads such a row as it stood before that apply
// (the planning row); companyTypeApiPre reads it as it stood before the plan.
const COMPANY_TYPE_API_APPLIED_MANIFEST = 'aws/tests/fixtures/production-tenant-company-type-api-applied-manifest-2026-12-02.json';
const companyTypeApiRecordPre = (row) => {
  if (!row || row.manifest !== COMPANY_TYPE_API_APPLIED_MANIFEST) return row;
  const applied = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, COMPANY_TYPE_API_APPLIED_MANIFEST), 'utf8')).members;
  const entry = Object.values(applied).find((e) => e.accepted_sha256 === row.accepted_sha256 && e.live_sha256 === row.expected_live_sha256);
  assert.ok(entry, 'a tenant company type API applied row names its record entry');
  assert.equal(entry.previous_manifest, COMPANY_TYPE_API_MANIFEST);
  const planned = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, entry.previous_manifest), 'utf8')).members;
  const plannedEntry = Object.values(planned).find((e) => e.accepted_sha256 === row.accepted_sha256);
  assert.ok(plannedEntry, 'the applied record chains to its planning entry');
  return { ...row, expected_live_sha256: plannedEntry.live_sha256, manifest: entry.previous_manifest };
};
const companyTypeApiPre = (row0) => {
  const row = companyTypeApiRecordPre(sql177RowPre(row0));
  if (!row || row.manifest !== COMPANY_TYPE_API_MANIFEST) return row;
  const planned = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, COMPANY_TYPE_API_MANIFEST), 'utf8')).members;
  const entry = Object.values(planned).find((e) => e.accepted_sha256 === row.accepted_sha256 && e.live_sha256 === row.expected_live_sha256);
  assert.ok(entry, 'a tenant company type API row names its manifest entry');
  return { ...row, accepted_sha256: entry.live_sha256, expected_live_sha256: entry.live_sha256, sql_before: COMPANY_TYPE_API_PREVIOUS_HOLD, manifest: entry.previous_manifest };
};
const deskRecordPre = (row0) => {
  const row = companyTypeApiPre(row0);
  if (!row || row.manifest !== DESK_RELINK_APPLIED_MANIFEST) return row;
  const applied = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, DESK_RELINK_APPLIED_MANIFEST), 'utf8')).members;
  const entry = Object.values(applied).find((e) => e.accepted_sha256 === row.accepted_sha256 && e.live_sha256 === row.expected_live_sha256);
  assert.ok(entry, 'a desk monitoring and relink applied row names its record entry');
  const planned = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, entry.previous_manifest), 'utf8')).members;
  const plannedEntry = Object.values(planned).find((e) => e.accepted_sha256 === row.accepted_sha256);
  assert.ok(plannedEntry, 'the applied record chains to its planning entry');
  return { ...row, expected_live_sha256: plannedEntry.live_sha256, manifest: entry.previous_manifest };
};
const deskMonitoringPre = (row0) => {
  const row = deskRecordPre(row0);
  if (!row || row.manifest !== DESK_MONITORING_MANIFEST) return row;
  const planned = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, DESK_MONITORING_MANIFEST), 'utf8')).members;
  const [name, entry] = Object.entries(planned).find(([, e]) => e.accepted_sha256 === row.accepted_sha256 && e.live_sha256 === row.expected_live_sha256) || [];
  assert.ok(entry, 'a desk set monitoring row names its manifest entry');
  const previous = DESK_MONITORING_PREVIOUS_ROWS[name];
  return {
    operation: previous.operation,
    // The previous row's accepted bytes: its own manifest's (a planning row that moved on), else the applied bytes.
    accepted_sha256: previous.accepted_from_manifest
      ? JSON.parse(fs.readFileSync(path.join(REPO_ROOT, previous.manifest), 'utf8')).members[name].accepted_sha256
      : entry.live_sha256,
    expected_live_sha256: 'expected_live_sha256' in previous ? previous.expected_live_sha256 : entry.live_sha256,
    sql_before: previous.sql_before,
    manifest: previous.manifest,
  };
};
const noAdditionalPre = (row0) => {
  const row = deskMonitoringPre(row0);
  if (!row || row.manifest !== NO_ADDITIONAL_MANIFEST) return row;
  const planned = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, NO_ADDITIONAL_MANIFEST), 'utf8')).members;
  const entry = Object.values(planned).find((e) => e.accepted_sha256 === row.accepted_sha256 && e.live_sha256 === row.expected_live_sha256);
  assert.ok(entry, 'a no additional-check charge row names its manifest entry');
  return { ...row, accepted_sha256: entry.live_sha256, expected_live_sha256: entry.live_sha256, manifest: entry.previous_manifest };
};
// Members of the fifth rebuild sections (staging inspect 43207489743, production inspect 43210883811) that main changed
// since: the sections keep the accepted hash they recorded as evidence; the new bytes need a later rebuild.
const CHANGED_SINCE_FIFTH_SECTION = new Set([
  // No additional-check charge (2026-11-14, planning only): an additional check's accept records nothing.
  'mortgage-ops-usage.mjs',
]);
// Transfer to bank to the settlement bank (2026-11-15, owner "build the transfer-to-bank fix"; "The default bank should be the
// settlement bank that each tenant sets up"): providers/production/moov-wallet-withdraw.mjs REPLACEs the bytes the seventh
// production rebuild ADDed (apply 43464046767) through the production overlay plan, no hold, planning only. The seventh
// sections keep the hash they recorded as evidence (listed here as changed since); the eighth count it as same.
const SETTLEMENT_API_MANIFEST = 'aws/tests/fixtures/production-transfer-to-bank-settlement-api-manifest-2026-11-15.json';
// ACH authorization route (2026-11-19, owner "Go with A", planning only): app-services.mjs REPLACEs the bytes the seventh
// rebuild put live (the transfer to bank router bytes) through the production overlay plan, after the ach-authorization.mjs
// ADD, no hold. The seventh sections keep the hash they recorded as evidence (listed here as changed since).
const ACH_AUTHORIZATION_MANIFEST = 'aws/tests/fixtures/production-ach-authorization-route-manifest-2026-11-19.json';
const ACH_AUTHORIZATION_APPLIED_MANIFEST = 'aws/tests/fixtures/production-ach-authorization-route-applied-manifest-2026-11-20.json';
// App push registration (2026-11-19, planning only; SQL 171), combined with the ACH router (owner 2026-11-20, "Merge 2029 and
// 2030"): app-services.mjs REPLACEs the applied ACH router bytes (4a66482f) to also route push-register-device (a new ADD row,
// held on SQL 171). beforePushRegister is a router file's bytes before that plan (the push manifest's live bytes when main's
// are its accepted bytes); pushRegisterPre reads such a row as it stood before that plan (the ACH applied row).
const PUSH_REGISTER_API_MANIFEST = 'aws/tests/fixtures/production-push-register-device-api-manifest-2026-11-19.json';
const PUSH_REGISTER_API = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, PUSH_REGISTER_API_MANIFEST), 'utf8'));
// Applied 2026-11-20 (production runs 44746906815 and 44748599628, VERIFIED) and recorded: the router row expects the applied
// bytes and names the applied record, whose previous_manifest is the planning manifest.
const PUSH_REGISTER_APPLIED_MANIFEST = 'aws/tests/fixtures/production-push-register-device-applied-manifest-2026-11-20.json';
const beforePushRegister = (name, onMain) => {
  const entry = PUSH_REGISTER_API.members[name];
  if (!entry || entry.operation !== 'replace') return onMain;
  assert.equal(entry.accepted_sha256, onMain, `${name}: main's bytes are the push registration plan's accepted bytes`);
  return entry.live_sha256;
};
const pushRegisterPre = (row, name) => {
  if (!row || row.manifest !== PUSH_REGISTER_API_MANIFEST) return row;
  const entry = PUSH_REGISTER_API.members[name];
  assert.deepEqual([row.accepted_sha256, row.expected_live_sha256], [entry.accepted_sha256, entry.live_sha256], name);
  return { ...row, accepted_sha256: entry.live_sha256, expected_live_sha256: entry.live_sha256, manifest: entry.previous_manifest };
};
// Partner API routes (2026-12-08, planning only; SQL 187): app-services.mjs REPLACEs the applied app push registration router
// bytes (b235327f) to hand /partner/v1 paths to partner-api.mjs (a new ADD row, held on SQL 187); no rebuild section lists the
// new bytes. partnerApiBefore is a router file's bytes before that plan (the manifest's live bytes when main's are its accepted
// bytes); partnerApiRowPre reads such a row as it stood before that plan (the app push registration applied row).
const PARTNER_API_MANIFEST = 'aws/tests/fixtures/production-partner-api-routes-manifest-2026-12-08.json';
const PARTNER_API = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, PARTNER_API_MANIFEST), 'utf8'));
const partnerApiBefore = (name, onMain) => {
  const entry = PARTNER_API.members[name];
  if (!entry || entry.operation !== 'replace') return onMain;
  assert.equal(entry.accepted_sha256, onMain, `${name}: main's bytes are the partner API routes plan's accepted bytes`);
  return entry.live_sha256;
};
const partnerApiRowPre = (row, name) => {
  if (!row || row.manifest !== PARTNER_API_MANIFEST) return row;
  const entry = PARTNER_API.members[name];
  assert.deepEqual([row.accepted_sha256, row.expected_live_sha256], [entry.accepted_sha256, entry.live_sha256], name);
  return { ...row, accepted_sha256: entry.live_sha256, expected_live_sha256: entry.live_sha256, manifest: entry.previous_manifest };
};
/** Members changed since the seventh sections -> the manifest whose REPLACE moved them on from the section's bytes. */
const CHANGED_SINCE_SEVENTH_SECTION = new Map([
  ['providers/production/moov-wallet-withdraw.mjs', SETTLEMENT_API_MANIFEST],
  ['app-services.mjs', ACH_AUTHORIZATION_MANIFEST],
]);
// Applied 2026-11-15 (production run 43707362722, VERIFIED by re-inspect run 43707456129): the row expects main's bytes and
// names the applied record, whose previous_manifest is the planning manifest. settlementRecordPre reads such a row as it
// stood before that apply (the planning row).
const SETTLEMENT_API_APPLIED_MANIFEST = 'aws/tests/fixtures/production-transfer-to-bank-settlement-api-applied-manifest-2026-11-15.json';
const settlementRecordPre = (row) => {
  if (!row || row.manifest !== SETTLEMENT_API_APPLIED_MANIFEST) return row;
  const applied = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, SETTLEMENT_API_APPLIED_MANIFEST), 'utf8')).members;
  const entry = Object.values(applied).find((e) => e.accepted_sha256 === row.accepted_sha256 && e.live_sha256 === row.expected_live_sha256);
  assert.ok(entry, 'a transfer to bank settlement applied row names its record entry');
  const planned = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, entry.previous_manifest), 'utf8')).members;
  const plannedEntry = Object.values(planned).find((e) => e.accepted_sha256 === row.accepted_sha256);
  assert.ok(plannedEntry, 'the applied record chains to its planning entry');
  return { ...row, expected_live_sha256: plannedEntry.live_sha256, manifest: entry.previous_manifest };
};
/** A seventh-section file's bytes as that section accepted them: main's, unless listed as changed since. */
const seventhSectionBytes = (apiRoot, name) => {
  // (Read through the app push registration plan first: the ACH router bytes it moves on from stand for main's.)
  // (And through the SQL 177 bank numbers API plan, which came later: its pre-state bytes stand for main's.)
  // (And through the Check Alt business unit API plan, newer still: checkaltBuBefore.)
  // (And through the partner API routes plan, 2026-12-08: partnerApiBefore.)
  // (And through the automatic check deposits opt-in API plan, 2026-12-15, the newest: autoOptinBefore.)
  const onMain = beforePushRegister(name, sql177Before(name, checkaltBuBefore(name, tenantFiKeyBefore(name, feePlanBefore(name, bankRemoveBefore(name, partnerApiBefore(name, autoOptinBefore(name, sha256(fs.readFileSync(path.join(apiRoot, name)))))))))));
  if (!CHANGED_SINCE_SEVENTH_SECTION.has(name)) return onMain;
  const planned = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, CHANGED_SINCE_SEVENTH_SECTION.get(name)), 'utf8')).members[name];
  assert.equal(planned.accepted_sha256, onMain, `${name}: main's bytes are the later plan's accepted bytes`);
  assert.notEqual(planned.live_sha256, onMain, `${name} is listed as changed but main still has the section's bytes`);
  return planned.live_sha256;
};
// Claim Ledger relink API (2026-11-14, owner "Need to be able to change/correct claim number once edited for ledger to link
// to existing claim"; SQL 167): workflow-rpc.mjs REPLACEs its vendor payments API applied bytes through the production overlay
// plan (held on SQL 167), planning only. The eighth sections count workflow-rpc.mjs as same (those applied bytes); no
// section lists it. relinkPre reads a row as it stood before that plan (vendorApiPre, which reads further back, applies it first).
const RELINK_API_MANIFEST = 'aws/tests/fixtures/production-claim-ledger-relink-api-manifest-2026-11-14.json';
const RELINK_API_PREVIOUS_HOLD = 'aws/workflows/sql/165_vendor_payee_lookup_and_payroll_vendor.sql';
const relinkPre = (row0) => {
  // The desk set monitoring plan moved workflow-rpc.mjs on from this plan's row: read it back first.
  const row = deskMonitoringPre(row0);
  if (!row || row.manifest !== RELINK_API_MANIFEST) return row;
  const planned = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, RELINK_API_MANIFEST), 'utf8')).members;
  const entry = Object.values(planned).find((e) => e.accepted_sha256 === row.accepted_sha256 && e.live_sha256 === row.expected_live_sha256);
  assert.ok(entry, 'a Claim Ledger relink row names its manifest entry');
  return { ...row, accepted_sha256: entry.live_sha256, expected_live_sha256: entry.live_sha256, sql_before: RELINK_API_PREVIOUS_HOLD, manifest: entry.previous_manifest };
};
const vendorApiPre = (row0) => {
  const row = vendorApiRecordPre(noAdditionalPre(relinkPre(row0)));
  if (!row || row.manifest !== VENDOR_API_MANIFEST) return row;
  const planned = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, VENDOR_API_MANIFEST), 'utf8')).members;
  const entry = Object.values(planned).find((e) => e.accepted_sha256 === row.accepted_sha256 && e.live_sha256 === row.expected_live_sha256);
  assert.ok(entry, 'a vendor payments API row names its manifest entry');
  return { ...row, accepted_sha256: entry.live_sha256, expected_live_sha256: entry.live_sha256, manifest: entry.previous_manifest };
};
// Listed changes that go through the production overlay plan, never the current rebuild section.
const OVERLAY_PLAN_CHANGES = new Set([
  // Partner paid on its saved Moov account (2026-12-19, planning only): a REPLACE row of the production plan; no section lists it yet.
  'providers/production/moov-send.mjs',
  // Negative Moov wallet balance (2026-12-18, planning only): a REPLACE row of the production plan; no section lists it yet.
  'providers/parity/moov-wallet.mjs',
  // Automatic payout sweep save (2026-12-16, planning only): a REPLACE row of the production plan; no section lists it yet.
  'providers/parity/moov-onboard.mjs',
  // (package.json and package-lock.json were listed here for the Bedrock helper, 2026-12-14; the Bedrock removal plan,
  // 2026-12-16, puts both back to the bytes the first rebuild sections accepted.)
  // Settlement bank fallback (2026-11-12): a Moov read failure no longer hides the bank on file. Not an overlay
  // member: it reaches a function only with a rebuild. Production inspect 43308083143 (main 83a508fb1,
  // ALREADY_ACCEPTED, 0 changed) shows production runs main's previous bytes 4da8e0c0...; the sixth staging
  // section (inspect 43416770262) lists it.
  'providers/parity/sweep-read.mjs',
  // Transfer to bank to the settlement bank (2026-11-15, planning only): a REPLACE row of the production plan.
  'providers/production/moov-wallet-withdraw.mjs',
  // Delete Check keeps charges (2026-11-16, planning only): workflow-delete-check.mjs is not an overlay member (do_not_overlay):
  // it reaches a function only with a rebuild. workflow.mjs is a REPLACE row of the production plan.
  'workflow-delete-check.mjs',
  // Secrets Manager read cache (2026-11-17, planning only): neither file is an overlay member. They reach a
  // function together, only with a rebuild: the inspect refuses when the live secrets.mjs is not the pinned bytes.
  'secrets.mjs',
  'sql53-production-readonly-inspect.mjs',
  // JWKS check text (2026-11-17, planning only): not an overlay member; it reaches a function only with a rebuild.
  'authorization.mjs',
  // Pen test PT-47865 (2026-11-25, planning only): liveness-only /health and hardening headers (index.mjs, never
  // overlaid) and the generic retired-login reply (auth-cognito.mjs, not an overlay member). They reach a function
  // only with a rebuild: the tenth staging section (inspect 45623998343) lists them, with authorization.mjs.
  'index.mjs',
  'auth-cognito.mjs',
  // Endorsement request wording (2026-11-25): not an overlay member; it reaches a function only with a rebuild: the
  // eleventh staging section (inspect 45659053880, applied by run 45664041653) and the eleventh production section
  // (inspect 45664834020, applied by run 45672485106) list it, so both environments have these bytes.
  'email-templates.mjs',
  // Contractor payee is a required signer (2026-11-18, planning only): a REPLACE row of the production plan.
  'endorsement-completion.mjs',
  'providers/production/checkalt-eligibility.mjs',
  'providers/production/checkalt-poll.mjs',
  'providers/production/checkalt-status-read.mjs',
  'providers/production/checkalt-status-reconcile.mjs',
  'scheduled.mjs',
  'tenant-billing-engine.mjs',
  'data.mjs',
  'workflow-rpc.mjs',
  'providers.mjs',
  'providers/parity/platform-finance.mjs',
  'providers/catalog.mjs',
  'write.mjs',
  'email-policy.mjs',
  'write-allowlist.mjs',
  // Deployed by the guarded overlay (staging run 40739554272; a REPLACE row of the production plan).
  'db-readonly-validate.mjs',
  // Security audit finding 4 (2026-10-29): a REPLACE row of the production plan.
  'check-reconciliation.mjs',
  // Endorsement email to every recipient (2026-10-29): a REPLACE row of the production plan.
  'endorsement-parity.mjs',
  // Homeowner portal signing (2026-10-29): REPLACE rows of the production plan, held on SQL 127.
  'signature-submit.mjs',
  'homeowner-signing-integration.mjs',
  // Moov webhook body confirmation (2026-10-31): a REPLACE row of the production plan.
  'tenant-collection-v2-settlement.mjs',
  // Money-write flag (2026-10-31, finding 14 step 1): REPLACE rows of the production plan
  // (moov-functions, moov-wallet-sync, tenant-billing-handlers, tenant-collection-v2,
  // tenant-settings-handlers). invoice-provider.mjs, mortgage-ops-usage.mjs and
  // tenant-collection-v2-uat.mjs are not overlay members: they reach a function only with a
  // rebuild (the fourth staging section, inspect 41311016111, lists exactly these three).
  'invoice-provider.mjs',
  'mortgage-ops-usage.mjs',
  'providers/parity/moov-functions.mjs',
  'providers/production/moov-wallet-sync.mjs',
  'tenant-billing-handlers.mjs',
  'tenant-collection-v2.mjs',
  'tenant-collection-v2-uat.mjs',
  'tenant-settings-handlers.mjs',
  // Money step-up window (2026-10-31, finding 7): a REPLACE row of the production plan.
  'providers/production/moov-fund-authz.mjs',
  // OCR payee address split (2026-11-06): REPLACE rows of the production plan.
  'ocr-parse.mjs',
  'check-ocr-provider.mjs',
  'ocr-descriptive-persist.mjs',
]);
const assertSectionAcceptedIsMain = (apiRoot, name, accepted) => {
  const onMain = sha256(fs.readFileSync(path.join(apiRoot, name)));
  if (CHANGED_SINCE_SECOND_REBUILD[name]) assert.notEqual(onMain, accepted, `${name} is listed as changed but main still has the accepted bytes`);
  else assert.equal(onMain, accepted, name);
};

const assertAcceptedIsMainUnlessChangedSince = (apiRoot, name, accepted) => {
  const abs = path.join(apiRoot, name);
  const listed = CHANGED_SINCE_APPLIED_REBUILD[name] || CHANGED_SINCE_SECOND_REBUILD[name];
  if (!fs.existsSync(abs)) {
    assert.equal(listed, 'deleted', `${name} is gone from main but not listed as deleted`);
    return;
  }
  const onMain = sha256(fs.readFileSync(abs));
  if (onMain === accepted) {
    assert.equal(listed, undefined, `${name} is listed as changed but main still has the accepted bytes`);
    return;
  }
  assert.equal(listed, 'changed', `${name}: main's bytes are not the accepted bytes and the file is not listed`);
};

const LIVE_FILES = {
  'index.mjs': 'export const handler = "live";\n',
  'package.json': '{"name":"api","version":"0.1.0"}\n',
  'package-lock.json': '{"name":"api","lockfileVersion":3}\n',
  'ocr.mjs': 'export const ocr = "same";\n',
  'write.mjs': 'export const write = "live";\n',
  'live-only.mjs': 'export const liveOnly = true;\n',
  'node_modules/pg/package.json': '{"name":"pg","version":"8.23.0"}\n',
  'node_modules/pg/index.js': 'module.exports = {};\n',
  'node_modules/@aws-sdk/client-s3/package.json': '{"name":"@aws-sdk/client-s3","version":"3.1124.0"}\n',
};
const CANDIDATE_FILES = {
  ...LIVE_FILES,
  'write.mjs': 'export const write = "main";\n',
  'new-on-main.mjs': 'export const added = true;\n',
  'node_modules/@aws-sdk/client-kms/package.json': '{"name":"@aws-sdk/client-kms","version":"3.1124.0"}\n',
  'node_modules/@aws-sdk/client-kms/index.js': 'module.exports = {};\n',
};
delete CANDIDATE_FILES['live-only.mjs'];

const hashes = (files) => Object.fromEntries(Object.entries(files).map(([name, text]) => [name, sha256(text)]));
const inventoryOf = (files) => packageInventory(Object.fromEntries(Object.entries(files).map(([name, text]) => [name, Buffer.from(text)])));

const FULL_PLAN = {
  function_name: 'checksops-staging-api',
  members: { 'write.mjs': { live_sha256: sha256(LIVE_FILES['write.mjs']), accepted_sha256: sha256(CANDIDATE_FILES['write.mjs']) } },
  added: { 'new-on-main.mjs': sha256(CANDIDATE_FILES['new-on-main.mjs']) },
  removed: { 'live-only.mjs': sha256(LIVE_FILES['live-only.mjs']) },
  dependencies: { added: { 'node_modules/@aws-sdk/client-kms': '3.1124.0' }, removed: {}, changed: {} },
};
const planFor = (section) => ({ environments: { staging: section } });

function writeTree(root, files) {
  for (const [name, text] of Object.entries(files)) {
    const abs = path.join(root, name);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, text);
  }
}

function tmpRepo({ candidate = CANDIDATE_FILES, plan = FULL_PLAN } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'checksops-rebuild-'));
  fs.mkdirSync(path.join(root, 'ops/deployment-guard'), { recursive: true });
  fs.copyFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/accepted-contracts.json'), path.join(root, 'ops/deployment-guard/accepted-contracts.json'));
  fs.writeFileSync(path.join(root, REBUILD_PLAN_REL), JSON.stringify({ environments: { staging: plan, production: { ...plan, function_name: 'checksops-production-prep-api' } } }));
  writeTree(path.join(root, 'aws/functions/api'), candidate);
  return root;
}

test('lambda-rebuild is a registered deployment type and the component carries the candidate hash', () => {
  assert.ok(DEPLOYMENT_TYPES.includes(REBUILD_DEPLOYMENT_TYPE));
  const component = fullPackageComponent('b'.repeat(64));
  assert.equal(parseFullPackageComponent(component), 'b'.repeat(64));
  assert.equal(parseFullPackageComponent('write.mjs'), null);
  assert.throws(() => fullPackageComponent('short'), /candidate ZIP SHA-256/);
});

test('the committed plan loads for both environments', () => {
  for (const environment of ['staging', 'production']) {
    const section = loadRebuildPlan(REPO_ROOT, environment);
    assert.ok(section.function_name.startsWith('checksops-'));
  }
});

test('the production history keeps the first rebuild (inspect 39587583692, apply 39588578627) and every accepted hash is the bytes on main or a listed later change', () => {
  const raw = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/lambda-rebuild-plan.json'), 'utf8'));
  assert.equal(raw.environments.production.history.length, 25);
  const production = raw.environments.production.history[0];
  assert.equal(production.status, 'applied');
  assert.equal(production.applied.run_id, '39588578627');
  assert.equal(production.applied.code_sha256_after, 'sxodWyRpUr0LbETU0YhBayaqYe1VsfNBQi1OoMZpd4U=');
  assert.equal(production.applied.candidate_zip_sha256, production.inspect.candidate_zip_sha256);
  assert.equal(production.inspect.run_id, '39587583692');
  assert.equal(production.inspect.live_code_sha256, 'ephceZY0Zjg7Dscil3D2cdtZzzAWellnHprPDYZ/50w=');
  assert.equal(production.inspect.candidate_zip_sha256, raw.environments.staging.history[0].inspect.candidate_zip_sha256);
  assert.equal(production.inspect.staging_acceptance, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/39587414391');
  const section = production;
  assert.equal(Object.keys(section.members).length, 13);
  assert.equal(Object.keys(section.added).length, 9);
  assert.deepEqual(section.removed, {});
  assert.deepEqual(section.dependencies, { added: { 'node_modules/@aws-sdk/client-kms': '3.1124.0' }, removed: {}, changed: {} });
  const apiRoot = path.join(REPO_ROOT, 'aws/functions/api');
  for (const [name, entry] of Object.entries(section.members)) {
    assertAcceptedIsMainUnlessChangedSince(apiRoot, name, entry.accepted_sha256);
  }
  for (const [name, hash] of Object.entries(section.added)) {
    assertAcceptedIsMainUnlessChangedSince(apiRoot, name, hash);
  }
  const live = {};
  const candidate = {};
  for (const [name, entry] of Object.entries(section.members)) { live[name] = entry.live_sha256; candidate[name] = entry.accepted_sha256; }
  for (const [name, hash] of Object.entries(section.added)) candidate[name] = hash;
  // The recorded section still made the first inspected live package READY, not BLOCKED.
  const plan = { environments: { production: { function_name: raw.environments.production.function_name, ...production } } };
  const result = evaluateRebuild({ plan, environment: 'production', liveMemberHashes: live, candidateMemberHashes: candidate, liveInventory: {}, candidateInventory: { 'node_modules/@aws-sdk/client-kms': '3.1124.0' } });
  assert.equal(result.ok, true);
  assert.equal(result.details.state, 'READY');
});

test('the production history keeps the second rebuild (inspect 39633975144, apply 39636816351): the Plaid/Actum/QuickBooks removal, the same 19 changed and 4 removed as staging', () => {
  const raw = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/lambda-rebuild-plan.json'), 'utf8'));
  const production = raw.environments.production.history[1];
  const staging = raw.environments.staging;
  const first = raw.environments.production.history[0];
  assert.equal(production.status, 'applied');
  assert.equal(production.applied.run_id, '39636816351');
  assert.equal(production.applied.code_sha256_after, 'Bh/f7zaIFGDECA1jTWgMeR/2qRMOUaABRWP1lQbREOc=');
  assert.equal(production.applied.candidate_zip_sha256, production.inspect.candidate_zip_sha256);
  assert.equal(production.inspect.run_id, '39633975144');
  assert.equal(production.inspect.main_commit, 'fd1e059b573ce16dfe51c07c37827aad2fb9bd04');
  assert.equal(production.inspect.live_code_sha256, 'sxodWyRpUr0LbETU0YhBayaqYe1VsfNBQi1OoMZpd4U=');
  assert.equal(production.inspect.live_revision_id, '6cb46f3a-e10d-4645-b18d-6e5b156d65d9');
  assert.equal(production.inspect.candidate_zip_sha256, '061fdfef36881460c4080d634d680c791ff6a9130e51a0014563f59506d110e7');
  assert.equal(production.inspect.staging_acceptance, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/39633656412');
  // The package the rebuild starts from is the one the first rebuild left live, and the candidate is
  // the ZIP staging accepted.
  assert.equal(production.inspect.live_code_sha256, first.applied.code_sha256_after);
  assert.equal(production.inspect.candidate_zip_sha256, staging.history[1].inspect.candidate_zip_sha256);
  const section = production;
  assert.equal(Object.keys(section.members).length, 19);
  assert.deepEqual(section.added, {});
  assert.deepEqual(Object.keys(section.removed).sort(), ['providers/actum.mjs', 'providers/plaid-sandbox.mjs', 'providers/plaid.mjs', 'providers/quickbooks.mjs']);
  assert.deepEqual(section.dependencies, { added: {}, removed: {}, changed: {} });
  assert.equal(production.inspect.changed, 19);
  assert.equal(production.inspect.added, 0);
  assert.equal(production.inspect.removed, 4);
  // Production and staging ran the same package after the first rebuild, so the differences match.
  assert.deepEqual(section.members, staging.history[1].members);
  assert.deepEqual(section.removed, staging.history[1].removed);
  const apiRoot = path.join(REPO_ROOT, 'aws/functions/api');
  // Both first rebuilds put the same ZIP live; a file either section listed has those accepted bytes.
  const firstAccepted = (name) => first.members[name]?.accepted_sha256 || first.added[name]
    || staging.history[0].members[name]?.accepted_sha256 || staging.history[0].added[name] || null;
  for (const [name, entry] of Object.entries(section.members)) {
    assertSectionAcceptedIsMain(apiRoot, name, entry.accepted_sha256);
    const before = firstAccepted(name);
    if (before) assert.equal(entry.live_sha256, before, name);
  }
  for (const [name, hash] of Object.entries(section.removed)) {
    assert.equal(fs.existsSync(path.join(apiRoot, name)), false, `${name} is listed as removed but main still has it`);
    assert.equal(hash, firstAccepted(name), name);
  }
  for (const [name, kind] of Object.entries(CHANGED_SINCE_APPLIED_REBUILD)) {
    if (kind === 'deleted') assert.ok(section.removed[name], `${name} is deleted on main but not listed as removed`);
    else assert.ok(section.members[name], `${name} changed on main but is not a production member`);
  }
  // Files changed after the applied second rebuild are either not in its section (a new inspect moves
  // them into its own section) or members whose recorded accepted hash is not main's bytes (checked above).
  for (const name of Object.keys(CHANGED_SINCE_SECOND_REBUILD)) {
    if (!section.members[name]) assert.equal(section.removed[name] || section.added[name], undefined, name);
  }
  // The plan as committed makes the inspected live package READY, not BLOCKED.
  const live = {};
  const candidate = {};
  for (const [name, entry] of Object.entries(section.members)) { live[name] = entry.live_sha256; candidate[name] = entry.accepted_sha256; }
  for (const [name, hash] of Object.entries(section.removed)) live[name] = hash;
  // The recorded section still made the second inspected live package READY, not BLOCKED.
  const plan = { environments: { production: { function_name: raw.environments.production.function_name, ...production } } };
  const result = evaluateRebuild({ plan, environment: 'production', liveMemberHashes: live, candidateMemberHashes: candidate, liveInventory: {}, candidateInventory: {} });
  assert.equal(result.ok, true, result.message);
  assert.equal(result.details.state, 'READY');
});

test('the production history keeps the third rebuild (inspect 39666717878, apply 39669873076): Moov transfer returns, the same 1 changed and 1 added as staging', () => {
  const raw = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/lambda-rebuild-plan.json'), 'utf8'));
  const production = raw.environments.production.history[2];
  const staging = raw.environments.staging;
  const second = raw.environments.production.history[1];
  assert.equal(production.status, 'applied');
  assert.equal(production.applied.run_id, '39669873076');
  const stagingThird = staging.history[2];
  assert.equal(production.applied.staging_acceptance, stagingThird.applied.run_url);
  assert.equal(production.applied.code_sha256_before, production.inspect.live_code_sha256);
  assert.equal(production.applied.code_sha256_after, stagingThird.applied.code_sha256_after);
  assert.equal(production.applied.candidate_zip_sha256, production.inspect.candidate_zip_sha256);
  assert.equal(production.inspect.run_id, '39666717878');
  assert.equal(production.inspect.main_commit, '96361081c5458bf4de46330b87285fa954b25bbb');
  assert.equal(production.inspect.live_code_sha256, '+cyvVRtA46woHP4FwFBBZoN80aXR4A8Vo6adu5E1/NE=');
  assert.equal(production.inspect.live_revision_id, 'e8820705-bb70-45ab-ae84-8cc43ee8fd86');
  assert.equal(production.inspect.candidate_zip_sha256, 'a4d09ec006855355b523a176669028ec4970127d6f145997bdfb7d8fabecaff7');
  assert.equal(production.inspect.staging_acceptance, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/39666390516');
  // The package the rebuild starts from is the second rebuild's plus the #1124 overlay (production
  // overlay run 39663019340): the same package staging inspected before its third rebuild. The
  // candidate is the ZIP staging accepted.
  assert.notEqual(production.inspect.live_code_sha256, second.applied.code_sha256_after);
  assert.equal(production.inspect.live_code_sha256, stagingThird.inspect.live_code_sha256);
  assert.equal(production.inspect.candidate_zip_sha256, stagingThird.inspect.candidate_zip_sha256);
  const section = production;
  assert.deepEqual(Object.keys(section.members), ['providers/webhooks.mjs']);
  assert.deepEqual(Object.keys(section.added), ['providers/moov-transfer-webhook.mjs']);
  assert.deepEqual(section.removed, {});
  assert.deepEqual(section.dependencies, { added: {}, removed: {}, changed: {} });
  assert.equal(production.inspect.changed, 1);
  assert.equal(production.inspect.added, 1);
  assert.equal(production.inspect.removed, 0);
  assert.deepEqual(production.inspect.dependency_counts, { live: 54, candidate: 54 });
  // Production and staging ran the same package before this rebuild, so the differences match.
  assert.deepEqual(section.members, stagingThird.members);
  assert.deepEqual(section.added, stagingThird.added);
  const apiRoot = path.join(REPO_ROOT, 'aws/functions/api');
  for (const [name, entry] of Object.entries(section.members)) {
    assertThirdSectionAccepted(apiRoot, name, entry.accepted_sha256);
    assert.equal(entry.live_sha256, second.members[name].accepted_sha256, name);
  }
  for (const [name, hash] of Object.entries(section.added)) {
    assert.equal(sha256(fs.readFileSync(path.join(apiRoot, name))), hash, name);
    assert.equal(second.members[name] || second.added[name], undefined, name);
  }
  for (const name of Object.keys(CHANGED_SINCE_SECOND_REBUILD)) {
    if (OVERLAY_PLAN_CHANGES.has(name)) assert.equal(section.members[name], undefined, name);
    else assert.ok(section.members[name], `${name} changed on main but is not a production member`);
  }
  // The recorded section still made the third inspected live package READY, not BLOCKED.
  const live = {};
  const candidate = {};
  for (const [name, entry] of Object.entries(section.members)) { live[name] = entry.live_sha256; candidate[name] = entry.accepted_sha256; }
  for (const [name, hash] of Object.entries(section.added)) candidate[name] = hash;
  const result = evaluateRebuild({ plan: { environments: { production: { function_name: raw.environments.production.function_name, ...production } } }, environment: 'production', liveMemberHashes: live, candidateMemberHashes: candidate, liveInventory: {}, candidateInventory: {} });
  assert.equal(result.ok, true, result.message);
  assert.equal(result.details.state, 'READY');
});

test('the production history keeps the fourth rebuild (inspect 41463084601, apply 41469896446): the fourth rebuild (16 changed, 1 added, 0 removed), staging already on the same candidate', () => {
  const raw = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/lambda-rebuild-plan.json'), 'utf8'));
  // The fifth section (inspect 43210883811) moved the fourth into history[3] verbatim.
  const production = raw.environments.production.history[3];
  const third = raw.environments.production.history[2];
  const staging = raw.environments.staging;
  // Applied 2026-11-02 (run 41469896446) on the owner's phrase, from the staging reference the section names.
  assert.equal(production.status, 'applied');
  assert.equal(production.applied.run_id, '41469896446');
  assert.equal(production.applied.main_commit, '1364af787f2e00b8578a6fbed3c52989eca7121a');
  assert.equal(production.applied.approval_phrase, 'DEPLOY FULL API PACKAGE TO PRODUCTION');
  assert.equal(production.applied.staging_acceptance, production.inspect.staging_acceptance);
  assert.equal(production.applied.code_sha256_before, production.inspect.live_code_sha256);
  assert.equal(production.applied.revision_id_before, production.inspect.live_revision_id);
  assert.equal(production.applied.candidate_zip_sha256, production.inspect.candidate_zip_sha256);
  assert.equal(production.applied.code_sha256_after, 'TQowoiwSTGO+SBFVbzpKabESHfDOF5+pLOBXwT7Y0No=');
  assert.equal(production.applied.revision_id_after, '870cc791-522b-49ee-bb04-4dd4fecc8510');
  assert.equal(production.applied.state, 'VERIFIED');
  assert.deepEqual(production.applied.smoke, ['/health', '/db-health']);
  for (const evidence of ['41468682423', '125360398863', '57321d90-58b5-46ec-98ea-8fa5873591c9', 'TQowoiwS', 'no error-level event', 'SQL 136', 'SQL 140', 'Not verified']) {
    assert.ok(production.applied.notes.includes(evidence), evidence);
  }
  // Production now runs the package staging runs (staging rebuild inspect 41463556950, ALREADY_ACCEPTED on the same candidate).
  assert.ok(production.inspect.notes.includes('TQowoiwSTGO+SBFVbzpKabESHfDOF5+pLOBXwT7Y0No='));
  assert.equal(production.inspect.run_id, '41463084601');
  assert.equal(production.inspect.main_commit, 'ba78d1ddf7a68ac42ff2bfe49e5f07ccd4f8bb11');
  assert.equal(production.inspect.live_code_sha256, '+X7Idizd5DT2QbQJAzC3oi8l52es021M3z/zh5R5Wuc=');
  assert.equal(production.inspect.live_revision_id, '91745cda-2b27-4ff4-9655-1f5754d00e7a');
  assert.equal(production.inspect.candidate_zip_sha256, '4d0a30a22c124c63be4811556f3a4a69b1121df0ce179fa92ce057c13ed8d0da');
  // The staging reference is the staging rebuild inspect of the same main commit: staging already runs that
  // exact candidate (ALREADY_ACCEPTED), through its fourth rebuild (run 41313204838) and overlays since.
  assert.equal(production.inspect.staging_acceptance, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/41463556950');
  for (const evidence of ['41463556950', 'ALREADY_ACCEPTED', 'TQowoiwSTGO+SBFVbzpKabESHfDOF5+pLOBXwT7Y0No=', '41313204838', '41234874570', '#1529', 'DEPLOY FULL API PACKAGE TO PRODUCTION', 'SQL 136', 'SQL 140']) {
    assert.ok(production.inspect.notes.includes(evidence), evidence);
  }
  // The package the rebuild starts from is the third rebuild's plus the production overlays since.
  assert.notEqual(production.inspect.live_code_sha256, third.applied.code_sha256_after);
  const section = production;
  const SIXTEEN = [
    'app-services.mjs', 'auth-financial-totp.mjs', 'check-endorsement.mjs', 'invoice-provider.mjs', 'mortgage-ops-usage.mjs',
    'providers/parity/moov-functions.mjs', 'providers/payees/handlers.mjs', 'providers/production/checkalt-authz.mjs',
    'providers/production/moov-fund-authz.mjs', 'providers/production/moov-wallet-sync.mjs', 'tenant-billing-engine.mjs',
    'tenant-billing-handlers.mjs', 'tenant-collection-v2-settlement.mjs', 'tenant-collection-v2-uat.mjs', 'tenant-collection-v2.mjs',
    'tenant-settings-handlers.mjs',
  ];
  assert.deepEqual(Object.keys(section.members), SIXTEEN);
  assert.deepEqual(Object.keys(section.added), ['money-write-flag.mjs']);
  assert.deepEqual(section.removed, {});
  assert.deepEqual(section.dependencies, { added: {}, removed: {}, changed: {} });
  assert.equal(production.inspect.same, 189);
  assert.equal(production.inspect.changed, 16);
  assert.equal(production.inspect.added, 1);
  assert.equal(production.inspect.removed, 0);
  assert.deepEqual(production.inspect.dependency_counts, { live: 54, candidate: 54 });
  const apiRoot = path.join(REPO_ROOT, 'aws/functions/api');
  // Accepted is main's bytes, unless main changed the member since (listed); live is what production ran before.
  // (The automatic check deposit job plan, 2026-12-15, planning only, moved providers/production/checkalt-authz.mjs on from
  // the bytes this rebuild put live: main's bytes are read as they stood before that plan.)
  for (const [name, entry] of Object.entries(section.members)) {
    const onMain = autoDepositJobBefore(name, sha256(fs.readFileSync(path.join(apiRoot, name))));
    if (CHANGED_SINCE_FOURTH_PRODUCTION_REBUILD.has(name)) assert.notEqual(onMain, entry.accepted_sha256, `${name} is listed as changed but main still has the accepted bytes`);
    else assert.equal(onMain, entry.accepted_sha256, name);
    assert.notEqual(entry.live_sha256, entry.accepted_sha256, name);
  }
  for (const [name, hash] of Object.entries(section.added)) assert.equal(sha256(fs.readFileSync(path.join(apiRoot, name))), hash, name);
  // Where the production overlay plan has a row, the live bytes are that row's expected_live. (check-endorsement.mjs
  // was the exception until 2026-11-18: production ran 85f4bec4 before this rebuild, main's bytes at the third rebuild's
  // commit, while the row recorded 7c6ae301. The contractor payee plan moved the row on: it is listed as changed since.)
  // (Read as the plan stood before the wallet-aware payout speeds plan, 2026-12-17, planning only, which moved three rows on:
  // walletSpeedsRowPre; main's bytes are read before it the same way, through ownFiKeyBefore's chain.)
  const overlay = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/production-api-overlay-plan.json'), 'utf8'));
  for (const name of Object.keys(overlay.members)) overlay.members[name] = walletSpeedsRowPre(overlay.members[name]);
  for (const [name, entry] of Object.entries(section.members)) {
    // The production record of 2026-11-11 (tenant-billing-engine.mjs, tenant-billing-handlers.mjs and two other members
    // applied, VERIFIED) moved those rows to their applied records; the checks below read each row as it stood before
    // that record: the applied record's planning manifest and its live bytes.
    let row = vendorApiPre(overlay.members[name]);
    if (row && /-applied-manifest-2026-11-11\.json$/.test(row.manifest) && /second-mortgagee-fee|starter-package/.test(row.manifest)) {
      const applied = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, row.manifest), 'utf8')).members[name];
      assert.deepEqual([applied.live_sha256, applied.accepted_sha256], [row.accepted_sha256, row.accepted_sha256], name);
      const planned0 = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, applied.previous_manifest), 'utf8')).members[name];
      row = { ...row, expected_live_sha256: planned0.live_sha256, manifest: applied.previous_manifest };
    }
    if (!row) { assert.ok(['invoice-provider.mjs', 'mortgage-ops-usage.mjs', 'tenant-collection-v2-uat.mjs'].includes(name), name); continue; }
    // The transfer to bank plan (2026-11-13, planning only, intended for the full-package rebuild) moved app-services.mjs on
    // from its external disbursement applied bytes: the checks below read the row as it stood before that plan, and those
    // applied bytes stand for main's.
    // (And the SQL 177 bank numbers API plan, 2026-12-04, planning only: the bytes it moves on from stand for main's; the row
    // read-backs below apply sql177RowPre first.)
    // (And the Check Alt business unit API plan, 2026-12-04, planning only, newer still: checkaltBuBefore.)
    let mainBytes = sql177Before(name, checkaltBuBefore(name, tenantFiKeyBefore(name, feePlanBefore(name, bankRemoveBefore(name, ownFiKeyBefore(name, sha256(fs.readFileSync(path.join(apiRoot, name)))))))));
    // (And the endorsement copy notice plan, 2026-11-18, planning only: the contractor payee applied bytes it moves on
    // from stand for main's, and the row is read as it stood before that plan.)
    // (Applied 2026-11-18, production run 44386297099: its applied record is read back to the plan it applied.)
    // (Applied 2026-12-07, production run 47920460086, recorded by the overlay record: read back to the subject plan first.)
    let copyNoticeRow = overlayRecordRowPre(overlay.members[name]);
    // (And the endorsement email status plan, 2026-11-19, planning only: the copy notice applied bytes it moves on from
    // stand for main's, and the row is read as it stood before that plan.)
    // (Applied 2026-11-19, production run 44589744829: its applied record is read back to the plan it applied.)
    // (And the endorsement email engagement plan, 2026-11-23, planning only: the email status applied bytes it moves on
    // from stand for main's, and the row is read as it stood before that plan.)
    // (Applied 2026-11-23, production run 45290080896: its applied record is read back to the plan it applied.)
    // (And the endorsement request subject plan, 2026-12-07, planning only: the engagement applied bytes it moves on
    // from stand for main's, and the row is read as it stood before that plan.)
    if (copyNoticeRow?.manifest === 'aws/tests/fixtures/production-endorsement-request-subject-api-manifest-2026-12-07.json') {
      assert.equal(copyNoticeRow.accepted_sha256, mainBytes, name);
      const subject = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, copyNoticeRow.manifest), 'utf8')).members[name];
      assert.equal(subject.live_sha256, copyNoticeRow.expected_live_sha256, name);
      copyNoticeRow = { ...copyNoticeRow, accepted_sha256: subject.live_sha256, expected_live_sha256: subject.live_sha256, manifest: subject.previous_manifest };
      mainBytes = subject.live_sha256;
    }
    if (copyNoticeRow?.manifest === 'aws/tests/fixtures/production-endorsement-email-engagement-api-applied-manifest-2026-11-23.json') {
      const appliedEngagement = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, copyNoticeRow.manifest), 'utf8')).members[name];
      assert.deepEqual([appliedEngagement.live_sha256, appliedEngagement.accepted_sha256], [copyNoticeRow.accepted_sha256, copyNoticeRow.expected_live_sha256], name);
      const plannedEngagement = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, appliedEngagement.previous_manifest), 'utf8')).members[name];
      copyNoticeRow = { ...copyNoticeRow, expected_live_sha256: plannedEngagement.live_sha256, manifest: appliedEngagement.previous_manifest };
    }
    if (copyNoticeRow?.manifest === 'aws/tests/fixtures/production-endorsement-email-engagement-api-manifest-2026-11-23.json') {
      assert.equal(copyNoticeRow.accepted_sha256, mainBytes, name);
      const engagement = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, copyNoticeRow.manifest), 'utf8')).members[name];
      assert.equal(engagement.live_sha256, copyNoticeRow.expected_live_sha256, name);
      copyNoticeRow = { ...copyNoticeRow, accepted_sha256: engagement.live_sha256, expected_live_sha256: engagement.live_sha256, manifest: engagement.previous_manifest };
      mainBytes = engagement.live_sha256;
    }
    if (copyNoticeRow?.manifest === 'aws/tests/fixtures/production-endorsement-email-status-api-applied-manifest-2026-11-19.json') {
      const appliedStatus = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, copyNoticeRow.manifest), 'utf8')).members[name];
      assert.deepEqual([appliedStatus.live_sha256, appliedStatus.accepted_sha256], [copyNoticeRow.accepted_sha256, copyNoticeRow.expected_live_sha256], name);
      const plannedStatus = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, appliedStatus.previous_manifest), 'utf8')).members[name];
      copyNoticeRow = { ...copyNoticeRow, expected_live_sha256: plannedStatus.live_sha256, manifest: appliedStatus.previous_manifest };
    }
    if (copyNoticeRow?.manifest === 'aws/tests/fixtures/production-endorsement-email-status-api-manifest-2026-11-19.json') {
      assert.equal(copyNoticeRow.accepted_sha256, mainBytes, name);
      const planned = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, copyNoticeRow.manifest), 'utf8')).members[name];
      assert.equal(planned.live_sha256, copyNoticeRow.expected_live_sha256, name);
      copyNoticeRow = { ...copyNoticeRow, accepted_sha256: planned.live_sha256, expected_live_sha256: planned.live_sha256, manifest: planned.previous_manifest };
      mainBytes = planned.live_sha256;
    }
    if (copyNoticeRow?.manifest === 'aws/tests/fixtures/production-endorsement-copy-notice-api-applied-manifest-2026-11-18.json') {
      const applied = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, copyNoticeRow.manifest), 'utf8')).members[name];
      assert.deepEqual([applied.live_sha256, applied.accepted_sha256], [copyNoticeRow.accepted_sha256, copyNoticeRow.expected_live_sha256], name);
      const planned0 = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, applied.previous_manifest), 'utf8')).members[name];
      copyNoticeRow = { ...copyNoticeRow, expected_live_sha256: planned0.live_sha256, manifest: applied.previous_manifest };
    }
    if (copyNoticeRow?.manifest === 'aws/tests/fixtures/production-endorsement-copy-notice-api-manifest-2026-11-18.json') {
      assert.equal(copyNoticeRow.accepted_sha256, mainBytes, name);
      const planned = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, copyNoticeRow.manifest), 'utf8')).members[name];
      assert.equal(planned.live_sha256, copyNoticeRow.expected_live_sha256, name);
      row = { ...row, accepted_sha256: planned.live_sha256, expected_live_sha256: planned.live_sha256, manifest: planned.previous_manifest };
      mainBytes = planned.live_sha256;
    }
    // (And the tenant company type API field plan, 2026-12-02, applied 2026-12-02 and recorded: the vendor payments API
    // applied bytes it moves on from stand for main's; the read-backs below read the row as it stood before that plan.)
    if (companyTypeApiRecordPre(overlay.members[name])?.manifest === COMPANY_TYPE_API_MANIFEST) {
      assert.equal(overlay.members[name].accepted_sha256, mainBytes, name);
      mainBytes = companyTypeApiPre(overlay.members[name]).accepted_sha256;
    }
    // (And the desk set monitoring plan, applied 2026-11-14 and recorded: the row it moved on from stands for main's.)
    if (deskRecordPre(overlay.members[name])?.manifest === DESK_MONITORING_MANIFEST) {
      assert.equal(overlay.members[name].accepted_sha256, mainBytes, name);
      mainBytes = deskMonitoringPre(overlay.members[name]).accepted_sha256;
    }
    // (And the Claim Ledger relink plan, planning only: the applied bytes it starts from stand for main's.)
    if (deskMonitoringPre(overlay.members[name])?.manifest === RELINK_API_MANIFEST) {
      assert.equal(deskMonitoringPre(overlay.members[name]).accepted_sha256, mainBytes, name);
      mainBytes = relinkPre(overlay.members[name]).accepted_sha256;
    }
    // (Likewise the vendor payments API plan: the applied bytes it starts from stand for main's.)
    if (vendorApiRecordPre(relinkPre(overlay.members[name]))?.manifest === VENDOR_API_MANIFEST) {
      assert.equal(relinkPre(overlay.members[name]).accepted_sha256, mainBytes, name);
      mainBytes = vendorApiPre(overlay.members[name]).accepted_sha256;
    }
    // (And the no additional-check charge plan, planning only: the applied bytes it starts from stand for main's.)
    if (overlay.members[name]?.manifest === NO_ADDITIONAL_MANIFEST) {
      assert.equal(overlay.members[name].accepted_sha256, mainBytes, name);
      mainBytes = noAdditionalPre(overlay.members[name]).accepted_sha256;
    }
    // (And the partner API routes plan, 2026-12-08, planning only: the applied app push registration router bytes it starts
    // from stand for main's, and the row is read as it stood before that plan, on that applied record.)
    if (row && row.manifest === PARTNER_API_MANIFEST) {
      assert.equal(row.accepted_sha256, mainBytes, name);
      row = partnerApiRowPre(row, name);
      mainBytes = row.accepted_sha256;
    }
    // (And the app push registration plan, 2026-11-19, combined with the ACH router and applied 2026-11-20, recorded: the applied
    // record's row is read as the planning row it chains to, the applied ACH router bytes it moved on from stand for main's, and
    // the row is read as it stood before that plan, on the ACH applied record.)
    if (row && row.manifest === PUSH_REGISTER_APPLIED_MANIFEST) {
      const applied = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, row.manifest), 'utf8')).members[name];
      assert.deepEqual(applied, { live_sha256: mainBytes, accepted_sha256: mainBytes, operation: 'replace', previous_manifest: PUSH_REGISTER_API_MANIFEST }, name);
      assert.deepEqual([row.accepted_sha256, row.expected_live_sha256], [mainBytes, mainBytes], name);
      row = { ...row, expected_live_sha256: PUSH_REGISTER_API.members[name].live_sha256, manifest: PUSH_REGISTER_API_MANIFEST };
    }
    if (row && row.manifest === PUSH_REGISTER_API_MANIFEST) {
      assert.equal(row.accepted_sha256, mainBytes, name);
      row = pushRegisterPre(row, name);
      mainBytes = row.accepted_sha256;
    }
    // (And the ACH authorization route plan, 2026-11-19, applied 2026-11-20 and recorded: the applied record's row is read as the
    // planning row it chains to, the transfer to bank router bytes it moved on from stand for main's, and the row is read as it
    // stood before that plan, on the transfer to bank manifest.)
    if (row && row.manifest === ACH_AUTHORIZATION_APPLIED_MANIFEST) {
      const applied = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, row.manifest), 'utf8')).members[name];
      assert.deepEqual(applied, { live_sha256: mainBytes, accepted_sha256: mainBytes, operation: 'replace', previous_manifest: ACH_AUTHORIZATION_MANIFEST }, name);
      assert.deepEqual([row.accepted_sha256, row.expected_live_sha256], [mainBytes, mainBytes], name);
      const planned = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, ACH_AUTHORIZATION_MANIFEST), 'utf8')).members[name];
      row = { ...row, expected_live_sha256: planned.live_sha256, manifest: ACH_AUTHORIZATION_MANIFEST };
    }
    if (row && row.manifest === ACH_AUTHORIZATION_MANIFEST) {
      const planned = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, row.manifest), 'utf8')).members[name];
      assert.deepEqual([row.accepted_sha256, row.expected_live_sha256], [mainBytes, planned.live_sha256], name);
      assert.equal(planned.accepted_sha256, mainBytes, name);
      const previous = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, planned.previous_manifest), 'utf8')).members[name];
      assert.equal(previous.accepted_sha256, planned.live_sha256, name);
      row = { ...row, accepted_sha256: previous.accepted_sha256, expected_live_sha256: previous.live_sha256, manifest: planned.previous_manifest };
      mainBytes = planned.live_sha256;
    }
    if (row && row.manifest === TRANSFER_TO_BANK_MANIFEST) {
      const planned = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, row.manifest), 'utf8')).members[name];
      assert.deepEqual([row.accepted_sha256, row.expected_live_sha256], [mainBytes, planned.live_sha256], name);
      assert.equal(planned.accepted_sha256, mainBytes, name);
      row = { ...row, accepted_sha256: planned.live_sha256, expected_live_sha256: planned.live_sha256, manifest: planned.previous_manifest };
      mainBytes = planned.live_sha256;
    }
    if (CHANGED_SINCE_FOURTH_PRODUCTION_REBUILD.has(name)) {
      // The row moved on after the rebuild: main's bytes accepted, the bytes the rebuild put live expected ...
      assert.equal(row.accepted_sha256, mainBytes, name);
      const appliedRel = APPLIED_SINCE_FOURTH_PRODUCTION_REBUILD[name];
      if (name === 'tenant-collection-v2.mjs') {
        // Moved on twice: the fee pull savepoints REPLACE from the rebuild's bytes, applied 2026-11-06 (its applied
        // record), then the fee leg REPLACE (SQL 145) from those applied bytes, applied 2026-11-07 (production run
        // 42366401914): main's bytes expected live, naming the fee leg applied record.
        const recorded = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, appliedRel), 'utf8')).members[name];
        const planned = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, recorded.previous_manifest), 'utf8')).members[name];
        assert.equal(planned.live_sha256, entry.accepted_sha256, name);
        assert.equal(row.expected_live_sha256, row.accepted_sha256, name);
        assert.equal(row.manifest, 'aws/tests/fixtures/production-fee-leg-api-applied-manifest-2026-11-07.json', name);
        const feeLegApplied = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, row.manifest), 'utf8')).members[name];
        assert.equal(feeLegApplied.live_sha256, row.accepted_sha256, name);
        const feeLeg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, feeLegApplied.previous_manifest), 'utf8')).members[name];
        assert.equal(feeLeg.live_sha256, recorded.accepted_sha256, name);
        assert.equal(feeLeg.previous_manifest, appliedRel, name);
        continue;
      }
      if (name === 'app-services.mjs') {
        // Moved on twice: the public demo request REPLACE from the rebuild's bytes, applied 2026-11-05 (production run
        // 42105010522, its applied record), then the external disbursement REPLACE (#1729) from those applied bytes,
        // applied 2026-11-10 (production run 42879179121): main's bytes expected live, naming the external disbursement
        // applied record, whose reconciled planning manifest started from the applied demo request bytes.
        const recorded = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, appliedRel), 'utf8')).members[name];
        const planned = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, recorded.previous_manifest), 'utf8')).members[name];
        assert.equal(planned.live_sha256, entry.accepted_sha256, name);
        assert.equal(recorded.live_sha256, recorded.accepted_sha256, name);
        assert.equal(row.expected_live_sha256, row.accepted_sha256, name);
        assert.notEqual(row.accepted_sha256, recorded.accepted_sha256, name);
        assert.equal(row.manifest, 'aws/tests/fixtures/production-external-disbursement-applied-manifest-2026-11-10.json', name);
        const externalApplied = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, row.manifest), 'utf8')).members[name];
        assert.deepEqual(externalApplied, { live_sha256: row.accepted_sha256, accepted_sha256: row.accepted_sha256, operation: 'replace', previous_manifest: 'aws/tests/fixtures/production-external-disbursement-router-reconciled-manifest-2026-11-10.json' }, name);
        const next = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, externalApplied.previous_manifest), 'utf8')).members[name];
        assert.deepEqual(next, { live_sha256: recorded.accepted_sha256, accepted_sha256: row.accepted_sha256, operation: 'replace', previous_manifest: appliedRel }, name);
        continue;
      }
      if (name === 'tenant-billing-engine.mjs' && [
        'aws/tests/fixtures/production-usage-fees-manifest-2026-11-10.json',
        'aws/tests/fixtures/production-starter-package-manifest-2026-11-10.json',
        'aws/tests/fixtures/production-second-mortgagee-fee-manifest-2026-11-11.json',
      ].includes(row.manifest)) {
        // Moved on twice: the fee pull savepoints REPLACE from the rebuild's bytes, applied 2026-11-06 (its applied
        // record), then the usage fees REPLACE (SQL 149, 2026-11-10, planning only) from those applied bytes, which the
        // Starter Package REPLACE (SQL 151, planning only) supersedes from the same applied bytes, and the second
        // mortgagee fee REPLACE (2026-11-11, planning only) supersedes in turn.
        const recorded = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, appliedRel), 'utf8')).members[name];
        const planned = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, recorded.previous_manifest), 'utf8')).members[name];
        assert.equal(planned.live_sha256, entry.accepted_sha256, name);
        assert.equal(recorded.live_sha256, recorded.accepted_sha256, name);
        assert.equal(row.expected_live_sha256, recorded.accepted_sha256, name);
        assert.notEqual(row.accepted_sha256, recorded.accepted_sha256, name);
        const usageFees = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, row.manifest), 'utf8')).members[name];
        const { supersedes_unapplied_manifest: superseded, ...planned2 } = usageFees;
        assert.deepEqual(planned2, { live_sha256: recorded.accepted_sha256, accepted_sha256: row.accepted_sha256, operation: 'replace', previous_manifest: appliedRel }, name);
        if (row.manifest === 'aws/tests/fixtures/production-second-mortgagee-fee-manifest-2026-11-11.json') {
          assert.equal(superseded, 'aws/tests/fixtures/production-starter-package-manifest-2026-11-10.json', name);
          const starter = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, superseded), 'utf8')).members[name];
          assert.deepEqual([starter.live_sha256, starter.previous_manifest, starter.supersedes_unapplied_manifest],
            [recorded.accepted_sha256, appliedRel, 'aws/tests/fixtures/production-usage-fees-manifest-2026-11-10.json'], name);
          assert.notEqual(starter.accepted_sha256, row.accepted_sha256, name);
        } else if (superseded) assert.equal(superseded, 'aws/tests/fixtures/production-usage-fees-manifest-2026-11-10.json', name);
        continue;
      }
      if (name === 'tenant-billing-handlers.mjs') {
        // Not applied since the rebuild: the Starter Package REPLACE (SQL 151, planning only) starts from the bytes the
        // rebuild put live, main's bytes accepted.
        assert.equal(row.expected_live_sha256, entry.accepted_sha256, name);
        assert.equal(row.manifest, 'aws/tests/fixtures/production-starter-package-manifest-2026-11-10.json', name);
        const planned3 = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, row.manifest), 'utf8')).members[name];
        assert.deepEqual([planned3.live_sha256, planned3.accepted_sha256], [entry.accepted_sha256, row.accepted_sha256], name);
        continue;
      }
      if (appliedRel) {
        // ... unless that REPLACE has been applied since: main's bytes expected live, naming the applied record,
        // whose planning manifest started from the bytes the rebuild put live.
        assert.equal(row.expected_live_sha256, row.accepted_sha256, name);
        assert.equal(row.manifest, appliedRel, name);
        const recorded = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, appliedRel), 'utf8')).members[name];
        assert.equal(recorded.live_sha256, row.accepted_sha256, name);
        const planned = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, recorded.previous_manifest), 'utf8')).members[name];
        assert.equal(planned.live_sha256, entry.accepted_sha256, name);
        continue;
      }
      assert.equal(row.expected_live_sha256, entry.accepted_sha256, name);
      continue;
    }
    assert.equal(row.accepted_sha256, entry.accepted_sha256, name);
    assert.equal(row.expected_live_sha256, entry.live_sha256, name);
  }
  // check-endorsement.mjs: production ran 85f4bec4 before this rebuild and edd20078 after it, the link expiry bytes.
  assert.equal(section.members['check-endorsement.mjs'].live_sha256, '85f4bec43620e574498a289e6d245ddd02301603fd6698a1d6bacb915e922677');
  assert.equal(section.members['check-endorsement.mjs'].accepted_sha256, 'edd20078ffdfcdb2ae44bf25542ab3068f606e1abdc12fbbc638ddb9a678047d');
  // The three files that are not overlay members start from the bytes the staging fourth section (history[3]) started from.
  for (const name of ['invoice-provider.mjs', 'mortgage-ops-usage.mjs', 'tenant-collection-v2-uat.mjs']) {
    assert.equal(section.members[name].live_sha256, staging.history[3].members[name].live_sha256, name);
  }
  // providers/webhooks.mjs: the third section listed it at f7353ee1; production runs main's 59b58674 since the
  // guarded overlay of the Moov webhook body confirmation, so it is not a member and is not drifted any more.
  assert.equal(section.members['providers/webhooks.mjs'], undefined);
  assert.equal(third.members['providers/webhooks.mjs'].accepted_sha256, 'f7353ee1673364d45ce564dd8b7f102273e9a871c63f8398d03bd7226360d97f');
  // The plan as committed makes the inspected live package READY, not BLOCKED.
  const live = {};
  const candidate = {};
  for (const [name, entry] of Object.entries(section.members)) { live[name] = entry.live_sha256; candidate[name] = entry.accepted_sha256; }
  for (const [name, hash] of Object.entries(section.added)) candidate[name] = hash;
  const webhooks = sha256(fs.readFileSync(path.join(apiRoot, 'providers/webhooks.mjs')));
  live['providers/webhooks.mjs'] = webhooks;
  candidate['providers/webhooks.mjs'] = webhooks;
  const result = evaluateRebuild({ plan: { environments: { production: { function_name: raw.environments.production.function_name, ...production } } }, environment: 'production', liveMemberHashes: live, candidateMemberHashes: candidate, liveInventory: {}, candidateInventory: {} });
  assert.equal(result.ok, true, result.message);
  assert.equal(result.details.state, 'READY');
});

test('the production history keeps the fifth section (inspect 43210883811, apply 43215807509): the second mortgage company fee rebuild (1 changed, 0 added, 0 removed), the candidate staging applied and verified', () => {
  const raw = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/lambda-rebuild-plan.json'), 'utf8'));
  // The sixth section (inspect 43425291017) moved the fifth into history[4] verbatim.
  const production = raw.environments.production.history[4];
  const fourth = raw.environments.production.history[3];
  // The staging fifth section (inspect 43207489743, apply 43210074311) is history[4] since the sixth (inspect 43416770262).
  const staging = raw.environments.staging.history[4];
  // Applied 2026-11-12 (run 43215807509) on the owner's phrase, from the staging reference the section names.
  assert.equal(production.status, 'applied');
  assert.equal(production.applied.run_id, '43215807509');
  assert.equal(production.applied.run_url, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/43215807509');
  assert.equal(production.applied.main_commit, 'f6506083c4fa16f9620764d9aa480ff2ba8794a9');
  assert.equal(production.applied.approval_phrase, 'DEPLOY FULL API PACKAGE TO PRODUCTION');
  assert.equal(production.applied.staging_acceptance, production.inspect.staging_acceptance);
  assert.equal(production.applied.code_sha256_before, production.inspect.live_code_sha256);
  assert.equal(production.applied.revision_id_before, production.inspect.live_revision_id);
  assert.equal(production.applied.candidate_zip_sha256, production.inspect.candidate_zip_sha256);
  assert.equal(production.applied.code_sha256_after, '2NKoKhkxtfOpsoTGA3/9SekMHMH8EcmSchqWFMVWoIw=');
  assert.equal(production.applied.revision_id_after, '27206d2d-b0e4-43f8-93d6-ad0da538091c');
  assert.equal(production.applied.state, 'VERIFIED');
  assert.deepEqual(production.applied.smoke, ['/health', '/db-health']);
  // Production now runs the package staging runs since its fifth rebuild.
  assert.equal(production.applied.code_sha256_after, staging.applied.code_sha256_after);
  for (const evidence of ['131174636675', 'db5b3cc4-3a57-4876-9399-8b239990c00e', '6786 members', 'LastUpdateStatus Successful', 'trailing full stop', 'Not verified by this record']) {
    assert.ok(production.applied.notes.includes(evidence), evidence);
  }
  assert.equal(production.inspect.run_id, '43210883811');
  assert.equal(production.inspect.run_url, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/43210883811');
  assert.equal(production.inspect.main_commit, '60b8c734f7dd5f71f5b2bc94faa9633aca5d81d7');
  assert.equal(production.inspect.live_code_sha256, 'UWR5ZSeBSAGV1msYNmueRZQvlt+S2n2gcJAJgC/CaYA=');
  assert.equal(production.inspect.live_revision_id, '0810fadd-1ef4-4b0f-84cb-9c57533ea727');
  assert.equal(production.inspect.live_member_count, 6786);
  assert.equal(production.inspect.candidate_member_count, 6786);
  assert.equal(production.inspect.same, 209);
  assert.equal(production.inspect.changed, 1);
  assert.equal(production.inspect.added, 0);
  assert.equal(production.inspect.removed, 0);
  assert.deepEqual(production.inspect.dependency_counts, { live: 54, candidate: 54 });
  // Production ran the package staging ran before its fifth rebuild; the candidate is the ZIP staging applied and verified.
  assert.equal(production.inspect.live_code_sha256, staging.inspect.live_code_sha256);
  assert.equal(production.inspect.candidate_zip_sha256, staging.applied.candidate_zip_sha256);
  assert.equal(production.inspect.staging_acceptance, staging.applied.run_url);
  assert.equal(staging.applied.state, 'VERIFIED');
  // The package the rebuild starts from is the fourth rebuild's plus the production overlays since.
  assert.notEqual(production.inspect.live_code_sha256, fourth.applied.code_sha256_after);
  for (const evidence of ['SQL 153', '#1797', '43210074311', 'listed_member_drifted', 'history[3]', 'DEPLOY FULL API PACKAGE TO PRODUCTION']) {
    assert.ok(production.inspect.notes.includes(evidence), evidence);
  }
  const section = production;
  // The recorded section still made the fifth inspected live package READY, not BLOCKED.
  const plan = { environments: { production: { function_name: raw.environments.production.function_name, ...production } } };
  assert.deepEqual(Object.keys(section.members), ['mortgage-ops-usage.mjs']);
  assert.deepEqual(section.added, {});
  assert.deepEqual(section.removed, {});
  assert.deepEqual(section.dependencies, { added: {}, removed: {}, changed: {} });
  // Same difference as staging's fifth section: live is the bytes the fourth rebuild accepted, accepted is main's.
  assert.deepEqual(section.members, staging.members);
  const entry = section.members['mortgage-ops-usage.mjs'];
  assert.equal(entry.live_sha256, fourth.members['mortgage-ops-usage.mjs'].accepted_sha256);
  // Accepted was main's bytes; main has changed it since (listed), the section keeps the hash it recorded.
  const onMain = sha256(fs.readFileSync(path.join(REPO_ROOT, 'aws/functions/api/mortgage-ops-usage.mjs')));
  if (CHANGED_SINCE_FIFTH_SECTION.has('mortgage-ops-usage.mjs')) assert.notEqual(onMain, entry.accepted_sha256, 'mortgage-ops-usage.mjs is listed as changed but main still has the accepted bytes');
  else assert.equal(entry.accepted_sha256, onMain);
  // The five members the inspect reported as drifted against the fourth section are main's bytes now (counted as same),
  // and none of them is a member of this section.
  for (const name of ['app-services.mjs', 'auth-financial-totp.mjs', 'tenant-billing-engine.mjs', 'tenant-billing-handlers.mjs', 'tenant-collection-v2.mjs']) {
    assert.ok(fourth.members[name], name);
    assert.equal(section.members[name], undefined, name);
    assert.ok(CHANGED_SINCE_FOURTH_PRODUCTION_REBUILD.has(name), name);
  }
  // The plan as committed makes the inspected live package READY; the old live bytes and an unlisted member refuse.
  const live = { 'mortgage-ops-usage.mjs': entry.live_sha256 };
  const candidate = { 'mortgage-ops-usage.mjs': entry.accepted_sha256 };
  const result = evaluateRebuild({ plan, environment: 'production', liveMemberHashes: live, candidateMemberHashes: candidate, liveInventory: {}, candidateInventory: {} });
  assert.equal(result.ok, true, result.message);
  assert.equal(result.details.state, 'READY');
  const drifted = evaluateRebuild({ plan, environment: 'production', liveMemberHashes: { 'mortgage-ops-usage.mjs': fourth.members['mortgage-ops-usage.mjs'].live_sha256 }, candidateMemberHashes: candidate, liveInventory: {}, candidateInventory: {} });
  assert.equal(drifted.ok, false);
  assert.equal(drifted.code, 'DEPLOYMENT_COLLISION');
  const extra = evaluateRebuild({ plan, environment: 'production', liveMemberHashes: { ...live, 'storage.mjs': 'a'.repeat(64) }, candidateMemberHashes: { ...candidate, 'storage.mjs': 'b'.repeat(64) }, liveInventory: {}, candidateInventory: {} });
  assert.equal(extra.ok, false);
  assert.equal(extra.code, 'SOURCE_RECONCILIATION_REQUIRED');
});

test('the staging history keeps the first rebuild (inspect 39585059839, apply 39587414391) and every accepted hash is the bytes on main or a listed later change', () => {
  const raw = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/lambda-rebuild-plan.json'), 'utf8'));
  const staging = raw.environments.staging;
  assert.equal(staging.history.length, 42);
  const first = staging.history[0];
  assert.equal(first.status, 'applied');
  assert.equal(first.applied.run_id, '39587414391');
  assert.equal(first.applied.code_sha256_after, 'sxodWyRpUr0LbETU0YhBayaqYe1VsfNBQi1OoMZpd4U=');
  assert.equal(first.inspect.run_id, '39585059839');
  assert.equal(first.inspect.live_code_sha256, 'nKVEeB8BhnflTfCenx7eUKXBpYoF/dkF6eKZthJ7B1k=');
  assert.equal(first.inspect.candidate_zip_sha256, 'b31a1d5b246952bd0b6c44d4d188416b26aa61ed55b1f341422d4ea0c6697785');
  assert.equal(Object.keys(first.members).length, 122);
  assert.equal(Object.keys(first.added).length, 4);
  assert.deepEqual(first.removed, {});
  assert.deepEqual(first.dependencies, { added: {}, removed: {}, changed: {} });
  const apiRoot = path.join(REPO_ROOT, 'aws/functions/api');
  for (const [name, entry] of Object.entries(first.members)) {
    assertAcceptedIsMainUnlessChangedSince(apiRoot, name, entry.accepted_sha256);
  }
  for (const [name, hash] of Object.entries(first.added)) {
    assertAcceptedIsMainUnlessChangedSince(apiRoot, name, hash);
  }
  // The recorded section still made the first inspected live package READY, not BLOCKED.
  const plan = { environments: { staging: { function_name: staging.function_name, ...first } } };
  const live = {};
  const candidate = {};
  for (const [name, entry] of Object.entries(first.members)) { live[name] = entry.live_sha256; candidate[name] = entry.accepted_sha256; }
  for (const [name, hash] of Object.entries(first.added)) candidate[name] = hash;
  const result = evaluateRebuild({ plan, environment: 'staging', liveMemberHashes: live, candidateMemberHashes: candidate, liveInventory: {}, candidateInventory: {} });
  assert.equal(result.ok, true);
  assert.equal(result.details.state, 'READY');
});

test('the staging history keeps the second rebuild (inspect 39630308266, apply 39633656412): the Plaid/Actum/QuickBooks removal (19 changed, 0 added, 4 removed)', () => {
  const raw = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/lambda-rebuild-plan.json'), 'utf8'));
  const staging = raw.environments.staging;
  const first = staging.history[0];
  const second = staging.history[1];
  assert.equal(second.status, 'applied');
  assert.equal(second.applied.run_id, '39633656412');
  assert.equal(second.applied.code_sha256_after, 'Bh/f7zaIFGDECA1jTWgMeR/2qRMOUaABRWP1lQbREOc=');
  assert.equal(second.inspect.run_id, '39630308266');
  assert.equal(second.inspect.main_commit, '333b54576f3405cdbe5de6bd1503c9be8e7a4b5e');
  assert.equal(second.inspect.live_code_sha256, 'sxodWyRpUr0LbETU0YhBayaqYe1VsfNBQi1OoMZpd4U=');
  assert.equal(second.inspect.live_revision_id, 'b2e6a162-79ad-4c8e-9177-6f33080a9ded');
  assert.equal(second.inspect.candidate_zip_sha256, '061fdfef36881460c4080d634d680c791ff6a9130e51a0014563f59506d110e7');
  // The package the rebuild started from is the one the first rebuild left live.
  assert.equal(second.inspect.live_code_sha256, first.applied.code_sha256_after);
  const section = second;
  assert.equal(Object.keys(section.members).length, 19);
  assert.deepEqual(section.added, {});
  assert.deepEqual(Object.keys(section.removed).sort(), ['providers/actum.mjs', 'providers/plaid-sandbox.mjs', 'providers/plaid.mjs', 'providers/quickbooks.mjs']);
  assert.deepEqual(section.dependencies, { added: {}, removed: {}, changed: {} });
  assert.equal(second.inspect.changed, 19);
  assert.equal(second.inspect.added, 0);
  assert.equal(second.inspect.removed, 4);
  const apiRoot = path.join(REPO_ROOT, 'aws/functions/api');
  const firstAccepted = (name) => first.members[name]?.accepted_sha256 || first.added[name] || null;
  for (const [name, entry] of Object.entries(section.members)) {
    // Accepted is main's bytes; live is what the first rebuild accepted wherever it listed the file.
    assertSectionAcceptedIsMain(apiRoot, name, entry.accepted_sha256);
    const before = firstAccepted(name);
    if (before) assert.equal(entry.live_sha256, before, name);
  }
  for (const [name, hash] of Object.entries(section.removed)) {
    assert.equal(fs.existsSync(path.join(apiRoot, name)), false, `${name} is listed as removed but main still has it`);
    assert.equal(hash, firstAccepted(name), name);
  }
  // Every reviewed post-rebuild change is now covered by the section.
  for (const [name, kind] of Object.entries(CHANGED_SINCE_APPLIED_REBUILD)) {
    if (kind === 'deleted') assert.ok(section.removed[name], `${name} is deleted on main but not listed as removed`);
    else assert.ok(section.members[name], `${name} changed on main but is not a staging member`);
  }
  // Files changed after the applied second rebuild are either not in its section (a new inspect moves
  // them into its own section) or members whose recorded accepted hash is not main's bytes (checked above).
  for (const name of Object.keys(CHANGED_SINCE_SECOND_REBUILD)) {
    if (!section.members[name]) assert.equal(section.removed[name] || section.added[name], undefined, name);
  }
  // The plan as committed makes the inspected live package READY, not BLOCKED.
  const live = {};
  const candidate = {};
  for (const [name, entry] of Object.entries(section.members)) { live[name] = entry.live_sha256; candidate[name] = entry.accepted_sha256; }
  for (const [name, hash] of Object.entries(section.removed)) live[name] = hash;
  // The recorded section still made the second inspected live package READY, not BLOCKED.
  const plan = { environments: { staging: { function_name: staging.function_name, ...second } } };
  const result = evaluateRebuild({ plan, environment: 'staging', liveMemberHashes: live, candidateMemberHashes: candidate, liveInventory: {}, candidateInventory: {} });
  assert.equal(result.ok, true, result.message);
  assert.equal(result.details.state, 'READY');
});

test('the staging history keeps the third rebuild (inspect 39663300105, apply 39666390516): Moov transfer returns (1 changed, 1 added, 0 removed)', () => {
  const raw = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/lambda-rebuild-plan.json'), 'utf8'));
  const staging = raw.environments.staging;
  const second = staging.history[1];
  const third = staging.history[2];
  assert.equal(third.status, 'applied');
  assert.equal(third.applied.run_id, '39666390516');
  assert.equal(third.applied.code_sha256_before, third.inspect.live_code_sha256);
  assert.equal(third.applied.code_sha256_after, 'pNCewAaFU1W1I6F2ZpAo7ElwEn1vFFmXvft9j6vsr/c=');
  assert.equal(third.applied.candidate_zip_sha256, third.inspect.candidate_zip_sha256);
  assert.equal(third.inspect.run_id, '39663300105');
  assert.equal(third.inspect.main_commit, 'c92fe457b13ca49340dfbd0239f0cf72f029f6fb');
  assert.equal(third.inspect.live_code_sha256, '+cyvVRtA46woHP4FwFBBZoN80aXR4A8Vo6adu5E1/NE=');
  assert.equal(third.inspect.live_revision_id, '3686cef2-0dd1-4fa2-9976-f6dbc139a46e');
  assert.equal(third.inspect.candidate_zip_sha256, 'a4d09ec006855355b523a176669028ec4970127d6f145997bdfb7d8fabecaff7');
  // The package the rebuild starts from is the second rebuild's, plus the #1124 overlay of
  // checkalt-eligibility.mjs (staging overlay run 39662525342), which already equals main.
  assert.notEqual(third.inspect.live_code_sha256, second.applied.code_sha256_after);
  const section = third;
  assert.deepEqual(Object.keys(section.members), ['providers/webhooks.mjs']);
  assert.deepEqual(Object.keys(section.added), ['providers/moov-transfer-webhook.mjs']);
  assert.deepEqual(section.removed, {});
  assert.deepEqual(section.dependencies, { added: {}, removed: {}, changed: {} });
  assert.equal(third.inspect.changed, 1);
  assert.equal(third.inspect.added, 1);
  assert.equal(third.inspect.removed, 0);
  assert.deepEqual(third.inspect.dependency_counts, { live: 54, candidate: 54 });
  const apiRoot = path.join(REPO_ROOT, 'aws/functions/api');
  for (const [name, entry] of Object.entries(section.members)) {
    // Accepted is main's bytes (unless main changed it since); live is the bytes the second rebuild accepted and put live.
    assertThirdSectionAccepted(apiRoot, name, entry.accepted_sha256);
    assert.equal(entry.live_sha256, second.members[name].accepted_sha256, name);
  }
  for (const [name, hash] of Object.entries(section.added)) {
    assert.equal(sha256(fs.readFileSync(path.join(apiRoot, name))), hash, name);
    assert.equal(second.members[name] || second.added[name], undefined, name);
  }
  // Every file main changed after the second rebuild is a member here, or already live at main's bytes
  // through the overlay (checkalt-eligibility.mjs, counted as same by the inspect).
  for (const name of Object.keys(CHANGED_SINCE_SECOND_REBUILD)) {
    if (OVERLAY_PLAN_CHANGES.has(name)) assert.equal(section.members[name], undefined, name);
    else assert.ok(section.members[name], `${name} changed on main but is not a staging member`);
  }
  // The recorded section still made the third inspected live package READY, not BLOCKED.
  const live = {};
  const candidate = {};
  for (const [name, entry] of Object.entries(section.members)) { live[name] = entry.live_sha256; candidate[name] = entry.accepted_sha256; }
  for (const [name, hash] of Object.entries(section.added)) candidate[name] = hash;
  const result = evaluateRebuild({ plan: { environments: { staging: { function_name: staging.function_name, ...third } } }, environment: 'staging', liveMemberHashes: live, candidateMemberHashes: candidate, liveInventory: {}, candidateInventory: {} });
  assert.equal(result.ok, true, result.message);
  assert.equal(result.details.state, 'READY');
});

test('the staging history keeps the fourth section (inspect 41311016111): the money-write flag rebuild (3 changed, 0 added, 0 removed)', () => {
  const raw = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/lambda-rebuild-plan.json'), 'utf8'));
  const staging = raw.environments.staging;
  const third = staging.history[2];
  // The fifth section (inspect 43207489743) moved the fourth into history[3] verbatim.
  const fourth = staging.history[3];
  assert.equal(fourth.status, 'accepted');
  assert.equal(fourth.applied, undefined);
  assert.equal(fourth.inspect.run_id, '41311016111');
  assert.equal(fourth.inspect.main_commit, '2caf8b22ebbc1009c7d0be6f687e6e8cb4f21fca');
  assert.equal(fourth.inspect.live_code_sha256, 'Zj7edKlGxXAEuB9OuHTdVlTH3rUkK5gPBUW+CuC7srg=');
  assert.equal(fourth.inspect.live_revision_id, '5aa9b001-cc57-42d2-a0fd-12e0466ef711');
  assert.equal(fourth.inspect.candidate_zip_sha256, '5c6a710d58c7b44d9eb9efd533cf974938d6f98937bd0091054ebabf24267ab6');
  // The package the rebuild starts from is the third rebuild's plus later single-member overlays
  // (each VERIFIED and already main's bytes, counted as same), not the third rebuild's own package.
  assert.notEqual(fourth.inspect.live_code_sha256, third.applied.code_sha256_after);
  for (const run of ['41309572005', '41310178084', '41310941335', '41202670517']) assert.match(fourth.inspect.notes, new RegExp(run), run);
  const section = fourth;
  const THREE = ['invoice-provider.mjs', 'mortgage-ops-usage.mjs', 'tenant-collection-v2-uat.mjs'];
  assert.deepEqual(Object.keys(section.members), THREE);
  assert.deepEqual(section.added, {});
  assert.deepEqual(section.removed, {});
  assert.deepEqual(section.dependencies, { added: {}, removed: {}, changed: {} });
  assert.equal(fourth.inspect.same, 203);
  assert.equal(fourth.inspect.changed, 3);
  assert.equal(fourth.inspect.added, 0);
  assert.equal(fourth.inspect.removed, 0);
  assert.deepEqual(fourth.inspect.dependency_counts, { live: 54, candidate: 54 });
  const apiRoot = path.join(REPO_ROOT, 'aws/functions/api');
  // Accepted is main's bytes: the money-write flag (#1498) in the three files that are not overlay members, unless
  // main changed the member since (listed).
  for (const [name, entry] of Object.entries(section.members)) {
    const onMain = sha256(fs.readFileSync(path.join(apiRoot, name)));
    if (CHANGED_SINCE_FOURTH_STAGING_SECTION.has(name)) assert.notEqual(onMain, entry.accepted_sha256, `${name} is listed as changed but main still has the accepted bytes`);
    else assert.equal(onMain, entry.accepted_sha256, name);
    assert.notEqual(entry.live_sha256, entry.accepted_sha256, name);
    assert.ok(OVERLAY_PLAN_CHANGES.has(name), name);
  }
  // providers/webhooks.mjs was a third-section member at f7353ee1...; the guarded staging overlay of
  // the Moov webhook body confirmation (run 41202670517) put main's bytes live, so it is not a member here.
  assert.equal(section.members['providers/webhooks.mjs'], undefined);
  assert.equal(third.members['providers/webhooks.mjs'].accepted_sha256, 'f7353ee1673364d45ce564dd8b7f102273e9a871c63f8398d03bd7226360d97f');
  // Those bytes (59b58674, production run 41219106461) are what the receipt key REPLACE (2026-11-07) started from;
  // main has moved on to its bytes, which production run 42330359623 applied (2026-11-07).
  assert.equal(JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'aws/tests/fixtures/production-moov-webhook-body-auth-applied-manifest-2026-10-31.json'), 'utf8')).members['providers/webhooks.mjs'].accepted_sha256, '59b586744332df62524a25b4602966686c9ba9ae869cc644ab9046bfc1ae63b0');
  // The recorded section still made the fourth inspected live package READY, not BLOCKED.
  const plan = { environments: { staging: { function_name: staging.function_name, ...fourth } } };
  const live = {};
  const candidate = {};
  for (const [name, entry] of Object.entries(section.members)) { live[name] = entry.live_sha256; candidate[name] = entry.accepted_sha256; }
  const result = evaluateRebuild({ plan, environment: 'staging', liveMemberHashes: live, candidateMemberHashes: candidate, liveInventory: {}, candidateInventory: {} });
  assert.equal(result.ok, true, result.message);
  assert.equal(result.details.state, 'READY');
  // The webhooks.mjs bytes the inspect reported as drifted against the third section now read as same.
  const withWebhooks = evaluateRebuild({ plan, environment: 'staging', liveMemberHashes: { ...live, 'providers/webhooks.mjs': '59b586744332df62524a25b4602966686c9ba9ae869cc644ab9046bfc1ae63b0' }, candidateMemberHashes: { ...candidate, 'providers/webhooks.mjs': '59b586744332df62524a25b4602966686c9ba9ae869cc644ab9046bfc1ae63b0' }, liveInventory: {}, candidateInventory: {} });
  assert.equal(withWebhooks.details.state, 'READY', withWebhooks.message);
});

test('the staging history keeps the fifth section (inspect 43207489743, apply 43210074311): the second mortgage company fee rebuild (1 changed, 0 added, 0 removed)', () => {
  const raw = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/lambda-rebuild-plan.json'), 'utf8'));
  // The sixth section (inspect 43416770262) moved the fifth into history[4] verbatim.
  const staging = raw.environments.staging.history[4];
  const fourth = raw.environments.staging.history[3];
  // Applied 2026-11-12 (run 43210074311) on the owner's "DEPLOY FULL API PACKAGE TO STAGING".
  assert.equal(staging.status, 'applied');
  assert.equal(staging.applied.run_id, '43210074311');
  assert.equal(staging.applied.run_url, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/43210074311');
  assert.equal(staging.applied.main_commit, '60b8c734f7dd5f71f5b2bc94faa9633aca5d81d7');
  assert.equal(staging.applied.approval_phrase, 'DEPLOY FULL API PACKAGE TO STAGING');
  assert.equal(staging.applied.code_sha256_before, staging.inspect.live_code_sha256);
  assert.equal(staging.applied.revision_id_before, staging.inspect.live_revision_id);
  assert.equal(staging.applied.candidate_zip_sha256, staging.inspect.candidate_zip_sha256);
  assert.equal(staging.applied.code_sha256_after, '2NKoKhkxtfOpsoTGA3/9SekMHMH8EcmSchqWFMVWoIw=');
  assert.equal(staging.applied.revision_id_after, '3f35c0cf-22e2-460d-a37f-e093bd0f0c0c');
  assert.equal(staging.applied.state, 'VERIFIED');
  assert.deepEqual(staging.applied.smoke, ['/health', '/db-health', '/db-readonly-validate']);
  for (const evidence of ['131155134067', 'f947cef5-9cc5-431c-869c-8892599746a0', '6786 members', 'LastUpdateStatus Successful', 'Not verified by this record']) {
    assert.ok(staging.applied.notes.includes(evidence), evidence);
  }
  assert.equal(staging.inspect.run_id, '43207489743');
  assert.equal(staging.inspect.run_url, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/43207489743');
  assert.equal(staging.inspect.main_commit, 'c3d3959386319faf2be6d152388125bbcc263adf');
  assert.equal(staging.inspect.live_code_sha256, 'UWR5ZSeBSAGV1msYNmueRZQvlt+S2n2gcJAJgC/CaYA=');
  assert.equal(staging.inspect.live_revision_id, '4a206861-aa78-4bda-963a-2dfe2069be47');
  assert.equal(staging.inspect.candidate_zip_sha256, 'd8d2a82a1931b5f3a9b284c6037ffd49e90c1cc1fc11c992721a9614c556a08c');
  assert.equal(staging.inspect.live_member_count, 6786);
  assert.equal(staging.inspect.candidate_member_count, 6786);
  assert.equal(staging.inspect.same, 209);
  assert.equal(staging.inspect.changed, 1);
  assert.equal(staging.inspect.added, 0);
  assert.equal(staging.inspect.removed, 0);
  assert.deepEqual(staging.inspect.dependency_counts, { live: 54, candidate: 54 });
  // Only the second mortgage company fee's accrual: no other workstream's file (SQL 156's two members were overlaid
  // in staging first, runs 43137751086 and 43138073611, which left the RevisionId this inspect reads).
  for (const evidence of ['SQL 153', '#1761', '43137751086', '43138073611', '43132621878', '41313204838', 'DEPLOY FULL API PACKAGE TO STAGING', 'Production is unchanged']) {
    assert.ok(staging.inspect.notes.includes(evidence), evidence);
  }
  const section = staging;
  // The recorded section still made the fifth inspected live package READY, not BLOCKED.
  const plan = { environments: { staging: { function_name: raw.environments.staging.function_name, ...staging } } };
  assert.deepEqual(Object.keys(section.members), ['mortgage-ops-usage.mjs']);
  assert.deepEqual(section.added, {});
  assert.deepEqual(section.removed, {});
  assert.deepEqual(section.dependencies, { added: {}, removed: {}, changed: {} });
  const entry = section.members['mortgage-ops-usage.mjs'];
  // Accepted was main's bytes (main has changed it since, listed: the section keeps the hash it recorded); live is the
  // bytes the fourth section accepted and put live.
  const apiRoot = path.join(REPO_ROOT, 'aws/functions/api');
  const onMain = sha256(fs.readFileSync(path.join(apiRoot, 'mortgage-ops-usage.mjs')));
  if (CHANGED_SINCE_FIFTH_SECTION.has('mortgage-ops-usage.mjs')) assert.notEqual(onMain, entry.accepted_sha256, 'mortgage-ops-usage.mjs is listed as changed but main still has the accepted bytes');
  else assert.equal(entry.accepted_sha256, onMain);
  assert.equal(entry.accepted_sha256, 'abd5fe7a8caba4cf9c48ff4ce0d2cb5ab7cb6e1d122a1c389ac66ede44acb044');
  assert.equal(entry.live_sha256, fourth.members['mortgage-ops-usage.mjs'].accepted_sha256);
  assert.ok(CHANGED_SINCE_FOURTH_STAGING_SECTION.has('mortgage-ops-usage.mjs'));
  assert.ok(OVERLAY_PLAN_CHANGES.has('mortgage-ops-usage.mjs'));
  // Still not a production overlay member: it reaches a function only with a rebuild.
  const overlayPlan = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/production-api-overlay-plan.json'), 'utf8'));
  assert.equal(overlayPlan.members['mortgage-ops-usage.mjs'], undefined);
  assert.equal(overlayPlan.order.includes('mortgage-ops-usage.mjs'), false);
  // Another live hash is a collision.
  const live = { 'mortgage-ops-usage.mjs': entry.live_sha256 };
  const candidate = { 'mortgage-ops-usage.mjs': entry.accepted_sha256 };
  const result = evaluateRebuild({ plan, environment: 'staging', liveMemberHashes: live, candidateMemberHashes: candidate, liveInventory: {}, candidateInventory: {} });
  assert.equal(result.ok, true, result.message);
  assert.equal(result.details.state, 'READY');
  const drifted = evaluateRebuild({ plan, environment: 'staging', liveMemberHashes: { 'mortgage-ops-usage.mjs': fourth.members['mortgage-ops-usage.mjs'].live_sha256 }, candidateMemberHashes: candidate, liveInventory: {}, candidateInventory: {} });
  assert.equal(drifted.ok, false);
  assert.equal(drifted.code, 'DEPLOYMENT_COLLISION');
  assert.deepEqual(drifted.details.problems.map((p) => p.reason), ['live_mismatch']);
  // Another changed member (for example an unplanned overlay member) still blocks.
  const extra = evaluateRebuild({ plan, environment: 'staging', liveMemberHashes: { ...live, 'storage.mjs': 'a'.repeat(64) }, candidateMemberHashes: { ...candidate, 'storage.mjs': 'b'.repeat(64) }, liveInventory: {}, candidateInventory: {} });
  assert.equal(extra.ok, false);
  assert.equal(extra.code, 'SOURCE_RECONCILIATION_REQUIRED');
  assert.deepEqual(extra.details.problems.map((p) => p.reason), ['unlisted_change']);
});

test('the staging history keeps the sixth section (inspect 43416770262, apply 43420512528): the settlement bank fallback rebuild (1 changed, 0 added, 0 removed)', () => {
  const raw = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/lambda-rebuild-plan.json'), 'utf8'));
  // The seventh section (inspect 43458069245) moved the sixth into history[5] verbatim.
  const staging = raw.environments.staging.history[5];
  const fifth = raw.environments.staging.history[4];
  // Applied 2026-11-13 (run 43420512528) on the owner's "DEPLOY FULL API PACKAGE TO STAGING"; owner: "Staging looks good".
  assert.equal(staging.status, 'applied');
  assert.equal(staging.applied.run_id, '43420512528');
  assert.equal(staging.applied.run_url, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/43420512528');
  assert.equal(staging.applied.main_commit, '78f05e98e53472f4c24866bfa074386018d24149');
  assert.equal(staging.applied.approval_phrase, 'DEPLOY FULL API PACKAGE TO STAGING');
  assert.equal(staging.applied.code_sha256_before, staging.inspect.live_code_sha256);
  assert.equal(staging.applied.revision_id_before, staging.inspect.live_revision_id);
  assert.equal(staging.applied.candidate_zip_sha256, staging.inspect.candidate_zip_sha256);
  assert.equal(staging.applied.code_sha256_after, 'EaCUx/sRQV1qNZC8g11cpzLIuWVea/cfZiTWZ3sdPvQ=');
  assert.equal(staging.applied.revision_id_after, '6df662ee-e9e6-437b-9a73-c126cdc4252d');
  assert.equal(staging.applied.state, 'VERIFIED');
  assert.deepEqual(staging.applied.smoke, ['/health', '/db-health', '/db-readonly-validate']);
  for (const evidence of ['131869037804', 'c4abca88-561a-4a2e-8701-f08a9ddc679b', '43420370488', '6786 members', 'LastUpdateStatus Successful', 'Staging looks good']) {
    assert.ok(staging.applied.notes.includes(evidence), evidence);
  }
  assert.equal(staging.inspect.run_id, '43416770262');
  assert.equal(staging.inspect.run_url, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/43416770262');
  assert.equal(staging.inspect.main_commit, '8d6488e0fef93d3ff3697a6423603d546e7faa08');
  assert.equal(staging.inspect.live_code_sha256, 'Dif2IETi/w3MYw50go94GVDr3iuD505RCSuWiLTs72s=');
  assert.equal(staging.inspect.live_revision_id, '7f83a725-cc3b-4266-b27f-7cd3cf00c3b7');
  assert.equal(staging.inspect.candidate_zip_sha256, '11a094c7fb11415d6a3590bc835d5ca732c8b9655e6bf71f6624d6677b1d3ef4');
  assert.equal(staging.inspect.live_member_count, 6786);
  assert.equal(staging.inspect.candidate_member_count, 6786);
  assert.equal(staging.inspect.same, 209);
  assert.equal(staging.inspect.changed, 1);
  assert.equal(staging.inspect.added, 0);
  assert.equal(staging.inspect.removed, 0);
  assert.deepEqual(staging.inspect.dependency_counts, { live: 54, candidate: 54 });
  // The package the rebuild starts from is the fifth rebuild's plus the guarded overlays since (the partner-send
  // workstream's moov-send.mjs and data.mjs, counted as same), not the fifth rebuild's own package.
  assert.notEqual(staging.inspect.live_code_sha256, fifth.applied.code_sha256_after);
  for (const evidence of ['#1838', '#1844', '#1850', '43348784836', '43348781774', '43371290665', 'history[4]', 'DEPLOY FULL API PACKAGE TO STAGING', 'Production is unchanged']) {
    assert.ok(staging.inspect.notes.includes(evidence), evidence);
  }
  const section = staging;
  // The recorded section still made the sixth inspected live package READY, not BLOCKED.
  const plan = { environments: { staging: { function_name: raw.environments.staging.function_name, ...staging } } };
  assert.deepEqual(Object.keys(section.members), ['providers/parity/sweep-read.mjs']);
  assert.deepEqual(section.added, {});
  assert.deepEqual(section.removed, {});
  assert.deepEqual(section.dependencies, { added: {}, removed: {}, changed: {} });
  const entry = section.members['providers/parity/sweep-read.mjs'];
  // Accepted is main's bytes; live is main's bytes before #1838 (977bfedbd^1), which no rebuild section listed.
  const apiRoot = path.join(REPO_ROOT, 'aws/functions/api');
  assert.equal(entry.accepted_sha256, sha256(fs.readFileSync(path.join(apiRoot, 'providers/parity/sweep-read.mjs'))));
  assert.equal(entry.accepted_sha256, '32d7ffaaeffc27a13615e1c310666e87bdccf619c12c15ddb5823921035a44f4');
  assert.equal(entry.live_sha256, '4da8e0c0e1b3bb6c78248cde67738f953044b065dde75cfc4885d6fac2bae02f');
  assert.equal(entry.live_sha256, raw.environments.staging.history[0].members['providers/parity/sweep-read.mjs'].accepted_sha256);
  assert.equal(CHANGED_SINCE_SECOND_REBUILD['providers/parity/sweep-read.mjs'], 'changed');
  assert.ok(OVERLAY_PLAN_CHANGES.has('providers/parity/sweep-read.mjs'));
  // Not a production overlay member: it reaches a function only with a rebuild.
  const overlayPlan = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/production-api-overlay-plan.json'), 'utf8'));
  assert.equal(overlayPlan.members['providers/parity/sweep-read.mjs'], undefined);
  assert.equal(overlayPlan.order.includes('providers/parity/sweep-read.mjs'), false);
  // Another live hash is a collision.
  const live = { 'providers/parity/sweep-read.mjs': entry.live_sha256 };
  const candidate = { 'providers/parity/sweep-read.mjs': entry.accepted_sha256 };
  const result = evaluateRebuild({ plan, environment: 'staging', liveMemberHashes: live, candidateMemberHashes: candidate, liveInventory: {}, candidateInventory: {} });
  assert.equal(result.ok, true, result.message);
  assert.equal(result.details.state, 'READY');
  const drifted = evaluateRebuild({ plan, environment: 'staging', liveMemberHashes: { 'providers/parity/sweep-read.mjs': 'c'.repeat(64) }, candidateMemberHashes: candidate, liveInventory: {}, candidateInventory: {} });
  assert.equal(drifted.ok, false);
  assert.equal(drifted.code, 'DEPLOYMENT_COLLISION');
  assert.deepEqual(drifted.details.problems.map((p) => p.reason), ['live_mismatch']);
  // Another changed member (for example the fifth section's accrual, or an unplanned overlay member) still blocks.
  const extra = evaluateRebuild({ plan, environment: 'staging', liveMemberHashes: { ...live, 'mortgage-ops-usage.mjs': 'a'.repeat(64) }, candidateMemberHashes: { ...candidate, 'mortgage-ops-usage.mjs': 'b'.repeat(64) }, liveInventory: {}, candidateInventory: {} });
  assert.equal(extra.ok, false);
  assert.equal(extra.code, 'SOURCE_RECONCILIATION_REQUIRED');
  assert.deepEqual(extra.details.problems.map((p) => p.reason), ['unlisted_change']);
});

test('the staging history keeps the seventh section (inspect 43458069245, apply 43460848634): the transfer to bank API rebuild (4 changed, 3 added, 0 removed)', () => {
  const raw = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/lambda-rebuild-plan.json'), 'utf8'));
  // The eighth section (inspect 43602853354) moved the seventh into history[6] verbatim.
  const staging = raw.environments.staging.history[6];
  const sixth = raw.environments.staging.history[5];
  // Applied 2026-11-13 (run 43460848634) on the owner's "DEPLOY FULL API PACKAGE TO STAGING". The staging acceptance is
  // the guarded apply and its verification: no person has looked at Transfer to bank on staging.
  assert.equal(staging.status, 'applied');
  assert.equal(staging.applied.run_id, '43460848634');
  assert.equal(staging.applied.run_url, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/43460848634');
  assert.equal(staging.applied.main_commit, '338323b0b1e010a13cfb296ef4e8922cb7c2e5cd');
  assert.equal(staging.applied.approval_phrase, 'DEPLOY FULL API PACKAGE TO STAGING');
  assert.equal(staging.applied.code_sha256_before, staging.inspect.live_code_sha256);
  assert.equal(staging.applied.revision_id_before, staging.inspect.live_revision_id);
  assert.equal(staging.applied.candidate_zip_sha256, staging.inspect.candidate_zip_sha256);
  assert.equal(staging.applied.code_sha256_after, 'DvQOhuCiv/Li3EeVjr+WsErARsPA4S95lgBMgwsGEhg=');
  assert.equal(staging.applied.revision_id_after, '84e074cf-987a-4d4f-a3c7-0c3c813c27d6');
  assert.equal(staging.applied.state, 'VERIFIED');
  assert.deepEqual(staging.applied.smoke, ['/health', '/db-health', '/db-readonly-validate']);
  for (const evidence of ['132007064054', '69ff264f-8dbf-4499-9249-220baa0fe765', '43460684842', '6789 members', 'no person has looked at Transfer to bank on staging', 'Not verified by this record']) {
    assert.ok(staging.applied.notes.includes(evidence), evidence);
  }
  assert.ok(!staging.applied.notes.includes('Staging looks good'));
  assert.equal(staging.inspect.run_id, '43458069245');
  assert.equal(staging.inspect.run_url, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/43458069245');
  assert.equal(staging.inspect.main_commit, '9c1cf295a12627ec06a31e9c66fd330d65a86a55');
  assert.equal(staging.inspect.live_code_sha256, 'bphhLdCS8TSGIfwC4lGAbFkMFF9GXInjD3Cx9TDKneY=');
  assert.equal(staging.inspect.live_revision_id, 'db0c3cd4-6d07-49d8-94e9-0daea4e3933f');
  assert.equal(staging.inspect.candidate_zip_sha256, '0ef40e86e0a2bff2e2dc47958ebf96b04ac046c3c0e12f7996004c830b061218');
  assert.equal(staging.inspect.live_member_count, 6786);
  assert.equal(staging.inspect.candidate_member_count, 6789);
  assert.equal(staging.inspect.same, 206);
  assert.equal(staging.inspect.changed, 4);
  assert.equal(staging.inspect.added, 3);
  assert.equal(staging.inspect.removed, 0);
  assert.deepEqual(staging.inspect.dependency_counts, { live: 54, candidate: 54 });
  // The package the rebuild starts from is the sixth rebuild's plus the guarded desk overlay since (#1865,
  // mortgage-desk-esign.mjs, staging run 43432513146, counted as same), not the sixth rebuild's own package.
  assert.notEqual(staging.inspect.live_code_sha256, sixth.applied.code_sha256_after);
  for (const evidence of ['#1876', '#1875', '#1865', '43432513146', 'history[5]', 'Start the transfer to bank API', 'DEPLOY FULL API PACKAGE TO STAGING', 'Production is unchanged']) {
    assert.ok(staging.inspect.notes.includes(evidence), evidence);
  }
  const section = staging;
  // The recorded section still made the seventh inspected live package READY, not BLOCKED.
  const plan = { environments: { staging: { function_name: raw.environments.staging.function_name, ...staging } } };
  const CHANGED = ['app-services.mjs', 'providers.mjs', 'providers/catalog.mjs', 'providers/moov-status-catch-up.mjs'];
  const ADDED = ['fed-holidays.mjs', 'providers/production/moov-wallet-withdraw.mjs', 'wallet-withdraw-limits.mjs'];
  assert.deepEqual(Object.keys(section.members), CHANGED);
  assert.deepEqual(Object.keys(section.added), ADDED);
  assert.deepEqual(section.removed, {});
  assert.deepEqual(section.dependencies, { added: {}, removed: {}, changed: {} });
  // Accepted is main's bytes; live is main's bytes before #1876 (9c1cf295a^1), as the inspect printed them.
  const apiRoot = path.join(REPO_ROOT, 'aws/functions/api');
  const INSPECTED = {
    'app-services.mjs': ['8b91a6444e8b05c7fc5fec9b4d1883b4e042f6c0efeb045f777c934223b22199', '6735d88fc0aeaf5789fbf96ec2f33b980a1f85a6f71d9224ec4f93272810e769'],
    'providers.mjs': ['58207e5e8762a1a912c2e2fc5e143f0df90205e5e16be604dc3c1cdf19ca73d9', '19f6a19bde07f67a33b50fbef883b9bf6f893f018d8995172003d0d1942225f6'],
    'providers/catalog.mjs': ['91f9ea543d484f6daa584ec76a99218fecfccb8f628546c165a448e968bcc969', 'b912585f4ab6014af4a4a6da69cbe8f565c2882eefa61f3aa71975c825e3ceed'],
    'providers/moov-status-catch-up.mjs': ['6083f54bbaf1a72395ab45495b90c3b4f5136b8adbf33d386f7584ea2e95b9ab', '8d82adf4ea29dbb6fc17d75c4e469643c8daf5dbf251eae9911e2e2994ff09f2'],
    'fed-holidays.mjs': [null, '162580f1a9b0a99b93e5ba1512fc00fed86f1edd6dda033cced72c56115a1638'],
    'providers/production/moov-wallet-withdraw.mjs': [null, '22c6c77990c54042ecd82ce13a119dadc84f34adcc9883df17d522e7471f64e0'],
    'wallet-withdraw-limits.mjs': [null, 'aa3f2f0ec07e2d30c0555683a41de5deea3643add006a7ed1e516077206d07c9'],
  };
  for (const [name, [live, accepted]] of Object.entries(INSPECTED)) {
    const listed = live === null ? section.added[name] : section.members[name].accepted_sha256;
    assert.equal(listed, accepted, name);
    assert.equal(seventhSectionBytes(apiRoot, name), accepted, name);
    if (live !== null) assert.equal(section.members[name].live_sha256, live, name);
  }
  // Another live hash is a collision.
  const live = Object.fromEntries(CHANGED.map((name) => [name, section.members[name].live_sha256]));
  const candidate = {
    ...Object.fromEntries(CHANGED.map((name) => [name, section.members[name].accepted_sha256])),
    ...section.added,
  };
  const result = evaluateRebuild({ plan, environment: 'staging', liveMemberHashes: live, candidateMemberHashes: candidate, liveInventory: {}, candidateInventory: {} });
  assert.equal(result.ok, true, result.message);
  assert.equal(result.details.state, 'READY');
  const drifted = evaluateRebuild({ plan, environment: 'staging', liveMemberHashes: { ...live, 'providers.mjs': 'c'.repeat(64) }, candidateMemberHashes: candidate, liveInventory: {}, candidateInventory: {} });
  assert.equal(drifted.ok, false);
  assert.equal(drifted.code, 'DEPLOYMENT_COLLISION');
  assert.deepEqual(drifted.details.problems.map((p) => p.reason), ['live_mismatch']);
  // Another changed member (for example the sixth section's sweep-read.mjs, or an unplanned overlay member) still blocks.
  const extra = evaluateRebuild({ plan, environment: 'staging', liveMemberHashes: { ...live, 'providers/parity/sweep-read.mjs': 'a'.repeat(64) }, candidateMemberHashes: { ...candidate, 'providers/parity/sweep-read.mjs': 'b'.repeat(64) }, liveInventory: {}, candidateInventory: {} });
  assert.equal(extra.ok, false);
  assert.equal(extra.code, 'SOURCE_RECONCILIATION_REQUIRED');
  assert.deepEqual(extra.details.problems.map((p) => p.reason), ['unlisted_change']);
});

test('the staging history keeps the eighth section (inspect 43602853354, apply 43604345243): the no additional-check charge API rebuild (2 changed, 0 added, 0 removed)', () => {
  const raw = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/lambda-rebuild-plan.json'), 'utf8'));
  // The ninth section (inspect 44146738768) moved the eighth into history[7] verbatim.
  const staging = raw.environments.staging.history[7];
  const seventh = raw.environments.staging.history[6];
  const fifth = raw.environments.staging.history[4];
  // Applied 2026-11-14 (run 43604345243) on the owner's "DEPLOY FULL API PACKAGE TO STAGING". The staging acceptance is
  // the guarded apply and its verification: no person-run additional-check accept on staging is recorded.
  assert.equal(staging.status, 'applied');
  assert.equal(staging.applied.run_id, '43604345243');
  assert.equal(staging.applied.run_url, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/43604345243');
  assert.equal(staging.applied.main_commit, '49f34426ed26471b17b76bbb64d0dab044731bbe');
  assert.equal(staging.applied.approval_phrase, 'DEPLOY FULL API PACKAGE TO STAGING');
  assert.equal(staging.applied.code_sha256_before, staging.inspect.live_code_sha256);
  assert.equal(staging.applied.revision_id_before, staging.inspect.live_revision_id);
  assert.equal(staging.applied.candidate_zip_sha256, staging.inspect.candidate_zip_sha256);
  assert.equal(staging.applied.code_sha256_after, 'g5DY/ZDwgUB8G62jiOYpSLG6BKcyKxHirKl4dG0oiWg=');
  assert.equal(staging.applied.revision_id_after, 'bae75dd3-dac3-448a-9e5a-18d798173521');
  assert.equal(staging.applied.state, 'VERIFIED');
  assert.deepEqual(staging.applied.smoke, ['/health', '/db-health', '/db-readonly-validate']);
  for (const evidence of ['#1900', '0eb57a97-7d4d-4747-800c-90298751b507', 'github-staging-rebuild-43604345243', '6789 members', 'no person-run additional-check accept on staging', 'Not verified by this record']) {
    assert.ok(staging.applied.notes.includes(evidence), evidence);
  }
  assert.equal(staging.inspect.run_id, '43602853354');
  assert.equal(staging.inspect.run_url, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/43602853354');
  assert.equal(staging.inspect.main_commit, '3f888db790ef53c9f64a0684a3227545044489da');
  assert.equal(staging.inspect.live_code_sha256, '7GMBgbERmU7uZr9wPeAwrfeEZJKVUGMCFiP4z73JSFs=');
  assert.equal(staging.inspect.live_revision_id, 'aefe1437-3fea-4de7-b1de-437541bdf98b');
  assert.equal(staging.inspect.candidate_zip_sha256, '8390d8fd90f081407c1bada388e62948b1ba04a7322b11e2aca978746d288968');
  assert.equal(staging.inspect.live_member_count, 6789);
  assert.equal(staging.inspect.candidate_member_count, 6789);
  assert.equal(staging.inspect.same, 211);
  assert.equal(staging.inspect.changed, 2);
  assert.equal(staging.inspect.added, 0);
  assert.equal(staging.inspect.removed, 0);
  assert.deepEqual(staging.inspect.dependency_counts, { live: 54, candidate: 54 });
  // The package the rebuild starts from is the seventh rebuild's plus the vendor payments API's guarded staging overlays
  // since (#1890; moov-send.mjs, workflow-rpc.mjs and tenant-billing-handlers.mjs, the last of them staging run
  // 43522106984, counted as same), not the seventh rebuild's own package.
  assert.notEqual(staging.inspect.live_code_sha256, seventh.applied.code_sha256_after);
  const vendor = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, VENDOR_API_APPLIED_MANIFEST), 'utf8'));
  assert.ok(vendor.notes.includes(`staging apply run 43522106984 (tenant-billing-handlers.mjs; -> ${staging.inspect.live_code_sha256})`));
  assert.ok(vendor.notes.includes(`RevisionId ${staging.inspect.live_revision_id}`));
  for (const evidence of ['#1899', '#1890', '#1895', 'SQL 160', 'accrueMortgageOpsAcceptedRequest', 'workflow-rpc.mjs', 'mortgage-desk-esign.mjs', 'mortgage_ops_additional_check', 'check_billing_events', '43521846730', '43521960307', '43522106984', 'history[6]', 'Work in 1 and 2', 'merge #1898 and #1899', 'DEPLOY FULL API PACKAGE TO STAGING', 'Production is unchanged']) {
    assert.ok(staging.inspect.notes.includes(evidence), evidence);
  }
  const section = staging;
  const plan = { environments: { staging: { function_name: raw.environments.staging.function_name, ...staging } } };
  const CHANGED = ['mortgage-ops-usage.mjs', 'tenant-billing-engine.mjs'];
  assert.deepEqual(Object.keys(section.members), CHANGED);
  assert.deepEqual(section.added, {});
  assert.deepEqual(section.removed, {});
  assert.deepEqual(section.dependencies, { added: {}, removed: {}, changed: {} });
  // Accepted is main's bytes; live is main's bytes before #1899 (3f888db79^1), as the inspect printed them.
  const apiRoot = path.join(REPO_ROOT, 'aws/functions/api');
  const INSPECTED = {
    'mortgage-ops-usage.mjs': ['abd5fe7a8caba4cf9c48ff4ce0d2cb5ab7cb6e1d122a1c389ac66ede44acb044', '6e60d033efda9a308bc3a3b8367781e0562cbfabca6fe6d29e4a2064f27ccbdd'],
    'tenant-billing-engine.mjs': ['5859fc13399bad9c8f603fee893819ca330f074e7e7c63773beda7899f59a4c8', 'ea380af7abc61941cce5c0ed9d2857f3deab71043440c2f3f83c5f8a8aac1001'],
  };
  for (const [name, [live, accepted]] of Object.entries(INSPECTED)) {
    assert.equal(section.members[name].accepted_sha256, accepted, name);
    // (Main's bytes before the wallet-aware payout speeds plan, 2026-12-17, planning only, which moved the engine on.)
    assert.equal(walletSpeedsBefore(name, sha256(fs.readFileSync(path.join(apiRoot, name)))), accepted, name);
    assert.equal(section.members[name].live_sha256, live, name);
  }
  // The live accrual is the bytes the fifth section accepted and put live (main has changed it since, listed).
  assert.equal(section.members['mortgage-ops-usage.mjs'].live_sha256, fifth.members['mortgage-ops-usage.mjs'].accepted_sha256);
  assert.ok(CHANGED_SINCE_FIFTH_SECTION.has('mortgage-ops-usage.mjs'));
  // The live engine is the bytes the no additional-check manifest records live; the section accepts the bytes it plans.
  const noAdditional = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, NO_ADDITIONAL_MANIFEST), 'utf8')).members;
  assert.deepEqual(Object.keys(noAdditional), ['tenant-billing-engine.mjs']);
  assert.equal(section.members['tenant-billing-engine.mjs'].live_sha256, noAdditional['tenant-billing-engine.mjs'].live_sha256);
  assert.equal(section.members['tenant-billing-engine.mjs'].accepted_sha256, noAdditional['tenant-billing-engine.mjs'].accepted_sha256);
  // The recorded section still makes the inspected live package READY, not BLOCKED; another live hash is a collision.
  const live = Object.fromEntries(CHANGED.map((name) => [name, section.members[name].live_sha256]));
  const candidate = Object.fromEntries(CHANGED.map((name) => [name, section.members[name].accepted_sha256]));
  const result = evaluateRebuild({ plan, environment: 'staging', liveMemberHashes: live, candidateMemberHashes: candidate, liveInventory: {}, candidateInventory: {} });
  assert.equal(result.ok, true, result.message);
  assert.equal(result.details.state, 'READY');
  const drifted = evaluateRebuild({ plan, environment: 'staging', liveMemberHashes: { ...live, 'tenant-billing-engine.mjs': 'c'.repeat(64) }, candidateMemberHashes: candidate, liveInventory: {}, candidateInventory: {} });
  assert.equal(drifted.ok, false);
  assert.equal(drifted.code, 'DEPLOYMENT_COLLISION');
  assert.deepEqual(drifted.details.problems.map((p) => p.reason), ['live_mismatch']);
  // Another changed member (for example the vendor payments API's workflow-rpc.mjs, or an unplanned overlay member) still blocks.
  const extra = evaluateRebuild({ plan, environment: 'staging', liveMemberHashes: { ...live, 'workflow-rpc.mjs': 'a'.repeat(64) }, candidateMemberHashes: { ...candidate, 'workflow-rpc.mjs': 'b'.repeat(64) }, liveInventory: {}, candidateInventory: {} });
  assert.equal(extra.ok, false);
  assert.equal(extra.code, 'SOURCE_RECONCILIATION_REQUIRED');
  assert.deepEqual(extra.details.problems.map((p) => p.reason), ['unlisted_change']);
});


test('the staging history keeps the ninth section (inspect 44146738768, apply 44151849515): the Secrets Manager read cache rebuild (3 changed, 0 added, 0 removed)', () => {
  const raw = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/lambda-rebuild-plan.json'), 'utf8'));
  // The tenth section (inspect 45623998343, the pen test API hardening) moved the ninth into history[8] verbatim.
  const staging = raw.environments.staging.history[8];
  const first = raw.environments.staging.history[0];
  const eighth = raw.environments.staging.history[7];
  // Applied 2026-11-17 (run 44151849515) on the owner's "DEPLOY FULL API PACKAGE TO STAGING". The staging acceptance is
  // the guarded apply and its verification: no person has exercised Delete Check or a password rotation on staging.
  assert.equal(staging.status, 'applied');
  assert.equal(staging.applied.run_id, '44151849515');
  assert.equal(staging.applied.run_url, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/44151849515');
  assert.equal(staging.applied.main_commit, '37699e14b0a642e11a5fbb36489402786047d1ba');
  assert.equal(staging.applied.approval_phrase, 'DEPLOY FULL API PACKAGE TO STAGING');
  assert.equal(staging.applied.code_sha256_before, staging.inspect.live_code_sha256);
  assert.equal(staging.applied.revision_id_before, staging.inspect.live_revision_id);
  assert.equal(staging.applied.candidate_zip_sha256, staging.inspect.candidate_zip_sha256);
  assert.equal(staging.applied.code_sha256_after, 'j52pJCHg9Cfu2ruowBO7xzXEFfyo1ROl+6lT7GYjzjA=');
  assert.equal(staging.applied.revision_id_after, 'a8a0d167-4398-42c7-bb85-9c9655380ee8');
  assert.equal(staging.applied.applied_at, '2026-11-17T18:49:27.710Z');
  assert.equal(staging.applied.state, 'VERIFIED');
  assert.deepEqual(staging.applied.smoke, ['/health', '/db-health', '/db-readonly-validate']);
  for (const evidence of ['#1982', '854f4286-7bc8-49ec-b6d0-5ab224337a90', 'github-staging-rebuild-44151849515', '61a8a01f9ba8ccac3c0d32ab33b5d10e59837a9e9a9dcde626549e41f018a832', '6789 members', 'TracingConfig PassThrough', 'subnet-0df2518070c5b9ff0', 'Not verified by this record']) {
    assert.ok(staging.applied.notes.includes(evidence), evidence);
  }
  assert.equal(staging.inspect.run_id, '44146738768');
  assert.equal(staging.inspect.run_url, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/44146738768');
  assert.equal(staging.inspect.main_commit, 'd0131434a7cedc8e0160e3a32c3a3ca269d9b265');
  assert.equal(staging.inspect.live_code_sha256, 'B9zvTiOUXAEPuhVBmx6Q7WvHDYyeymK8Uebbg/LD3Vs=');
  assert.equal(staging.inspect.live_revision_id, 'd2fc1ab8-3a9e-4dc9-9dbb-5cf10b93a644');
  assert.equal(staging.inspect.candidate_zip_sha256, '8f9da92421e0f427eedabba8c013bbc735c415fca8d513a5fba953ec6623ce30');
  assert.equal(staging.inspect.live_member_count, 6789);
  assert.equal(staging.inspect.candidate_member_count, 6789);
  assert.equal(staging.inspect.same, 210);
  assert.equal(staging.inspect.changed, 3);
  assert.equal(staging.inspect.added, 0);
  assert.equal(staging.inspect.removed, 0);
  assert.deepEqual(staging.inspect.dependency_counts, { live: 54, candidate: 54 });
  // The package the rebuild starts from is not the eighth rebuild's own package.
  assert.notEqual(staging.inspect.live_code_sha256, eighth.applied.code_sha256_after);
  for (const evidence of ['#1980', '53,265', 'SQL53_READONLY_INSPECT_SECRETS_SHA256', 'workflow-delete-check.mjs', '#1970', 'do_not_overlay', 'land the secrets cache and move both pins', 'run the staging inspect', 'ship all three to staging', 'history[7]', 'BLOCKED', 'Not verified by this record']) {
    assert.ok(staging.inspect.notes.includes(evidence), evidence);
  }
  const section = staging;
  const plan = { environments: { staging: { function_name: raw.environments.staging.function_name, ...staging } } };
  const CHANGED = ['secrets.mjs', 'sql53-production-readonly-inspect.mjs', 'workflow-delete-check.mjs'];
  assert.deepEqual(Object.keys(section.members), CHANGED);
  assert.deepEqual(section.added, {});
  assert.deepEqual(section.removed, {});
  assert.deepEqual(section.dependencies, { added: {}, removed: {}, changed: {} });
  // Accepted is main's bytes; live is what the inspect printed, which for all three is still the first rebuild's bytes.
  const apiRoot = path.join(REPO_ROOT, 'aws/functions/api');
  const INSPECTED = {
    'secrets.mjs': ['f8fa9ee63cb56bd0de49a746afbb18322c9376b0277aaf057a748f0c1ba0dba3', 'a4d589fd37ecc1a5a57aa3bcfd4aedac2df06d55fb88ada10c8e47715318db58'],
    'sql53-production-readonly-inspect.mjs': ['4e356350e4abdf58fdb6ba3ab4e62efbe1aa21f7720a49f1f0128860870edb68', 'e31a2d1794ae7c085e46d48ef8f567414abff63b97fc51990f0806917656a57d'],
    'workflow-delete-check.mjs': ['bdfd5f3a380a81bc192959b59541a6cf98c82da5b04dd64b670cb8166e0ada9f', 'c0430309e9bcbb29defb03ee69be096f4f3e3ee8234e12f26e61e60098645b88'],
  };
  for (const [name, [live, accepted]] of Object.entries(INSPECTED)) {
    assert.equal(section.members[name].accepted_sha256, accepted, name);
    assert.equal(sha256(fs.readFileSync(path.join(apiRoot, name))), accepted, name);
    assert.equal(section.members[name].live_sha256, live, name);
    assert.equal((first.members[name] || {}).accepted_sha256 || first.added[name], live, name);
    assert.equal(CHANGED_SINCE_SECOND_REBUILD[name], 'changed', name);
    assert.ok(OVERLAY_PLAN_CHANGES.has(name), name);
  }
  // The inspect's own pin and the file it pins travel together.
  assert.equal(SQL53_READONLY_INSPECT_SECRETS_SHA256, section.members['secrets.mjs'].accepted_sha256);
  // None of the three is an overlay member: a rebuild is the only way they reach a function.
  const overlayPlan = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/production-api-overlay-plan.json'), 'utf8'));
  for (const name of CHANGED) {
    assert.equal(overlayPlan.members[name], undefined, name);
    assert.equal(overlayPlan.order.includes(name), false, name);
  }
  assert.ok(overlayPlan.do_not_overlay.includes('workflow-delete-check.mjs'));
  // The recorded section still makes the inspected live package READY, not BLOCKED; another live hash is a collision.
  const live = Object.fromEntries(CHANGED.map((name) => [name, section.members[name].live_sha256]));
  const candidate = Object.fromEntries(CHANGED.map((name) => [name, section.members[name].accepted_sha256]));
  const result = evaluateRebuild({ plan, environment: 'staging', liveMemberHashes: live, candidateMemberHashes: candidate, liveInventory: {}, candidateInventory: {} });
  assert.equal(result.ok, true, result.message);
  assert.equal(result.details.state, 'READY');
  const drifted = evaluateRebuild({ plan, environment: 'staging', liveMemberHashes: { ...live, 'secrets.mjs': 'c'.repeat(64) }, candidateMemberHashes: candidate, liveInventory: {}, candidateInventory: {} });
  assert.equal(drifted.ok, false);
  assert.equal(drifted.code, 'DEPLOYMENT_COLLISION');
  assert.deepEqual(drifted.details.problems.map((p) => p.reason), ['live_mismatch']);
  // Another changed member still blocks.
  const extra = evaluateRebuild({ plan, environment: 'staging', liveMemberHashes: { ...live, 'workflow-rpc.mjs': 'a'.repeat(64) }, candidateMemberHashes: { ...candidate, 'workflow-rpc.mjs': 'b'.repeat(64) }, liveInventory: {}, candidateInventory: {} });
  assert.equal(extra.ok, false);
  assert.equal(extra.code, 'SOURCE_RECONCILIATION_REQUIRED');
  assert.deepEqual(extra.details.problems.map((p) => p.reason), ['unlisted_change']);
});
test('the staging history keeps the tenth section (inspect 45623998343, apply 45628951828): the pen test API hardening rebuild (3 changed, 0 added, 0 removed)', () => {
  const raw = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/lambda-rebuild-plan.json'), 'utf8'));
  // The eleventh section (inspect 45659053880, the endorsement request email wording) moved the tenth into history[9]
  // verbatim.
  const staging = raw.environments.staging.history[9];
  const ninth = raw.environments.staging.history[8];
  // Applied 2026-11-25 (run 45628951828) on the owner's "DEPLOY FULL API PACKAGE TO STAGING". The staging acceptance is
  // the guarded apply, its verification and unauthenticated reads of the three changed behaviours: no person has signed
  // in to staging since.
  assert.equal(staging.status, 'applied');
  assert.equal(staging.applied.run_id, '45628951828');
  assert.equal(staging.applied.run_url, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/45628951828');
  assert.equal(staging.applied.main_commit, '508ef7e40937b26b7cfdbc4a96483810ff892088');
  assert.equal(staging.applied.approval_phrase, 'DEPLOY FULL API PACKAGE TO STAGING');
  assert.equal(staging.applied.code_sha256_before, staging.inspect.live_code_sha256);
  assert.equal(staging.applied.revision_id_before, staging.inspect.live_revision_id);
  assert.equal(staging.applied.candidate_zip_sha256, staging.inspect.candidate_zip_sha256);
  assert.equal(staging.applied.code_sha256_after, 'N9/GF3IOU7lFPtxYHu8MrtA7mwn04NX4Ai6RaoIYGMI=');
  assert.equal(staging.applied.revision_id_after, '7f32fa17-6cda-472d-8280-520795a1bb75');
  assert.equal(staging.applied.applied_at, '2026-11-25T13:58:33.281Z');
  assert.equal(staging.applied.state, 'VERIFIED');
  assert.deepEqual(staging.applied.smoke, ['/health', '/db-health', '/db-readonly-validate']);
  for (const evidence of ['#2077', 'github-staging-rebuild-45628951828', '9dbcfc0877d66becaf92ede4fcedba0dbcab30d184ccecdd0114cb069676d334', '1820a769-4f20-46d3-8dac-7c82eca78984', 'fb2994d9d5c17218d482c181796b40b4725b3e48328036faaf227d6204041b1b', '6791 members', '{"status":"ok"}', 'Not verified by this record']) {
    assert.ok(staging.applied.notes.includes(evidence), evidence);
  }
  assert.equal(staging.inspect.run_id, '45623998343');
  assert.equal(staging.inspect.run_url, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/45623998343');
  assert.equal(staging.inspect.main_commit, '51794430a35d58c4406a61505a7e8ba11a2ec690');
  assert.equal(staging.inspect.live_code_sha256, 'wyne27HeTJzvUw4QxG6UF50pW2isbcard0/RRMkx3/8=');
  assert.equal(staging.inspect.live_revision_id, 'ed916294-137a-449e-851b-5a9f1c7edee7');
  assert.equal(staging.inspect.candidate_zip_sha256, '37dfc617720e53b9453edc581eef0caed03b9b09f4e0d5f8022e916a821818c2');
  assert.equal(staging.inspect.live_member_count, 6791);
  assert.equal(staging.inspect.candidate_member_count, 6791);
  assert.equal(staging.inspect.same, 212);
  assert.equal(staging.inspect.changed, 3);
  assert.equal(staging.inspect.added, 0);
  assert.equal(staging.inspect.removed, 0);
  assert.deepEqual(staging.inspect.dependency_counts, { live: 54, candidate: 54 });
  // The package the rebuild starts from is not the ninth rebuild's own package (overlay runs since).
  assert.equal(ninth.inspect.run_id, '44146738768');
  assert.equal(ninth.applied.run_id, '44151849515');
  assert.notEqual(staging.inspect.live_code_sha256, ninth.applied.code_sha256_after);
  for (const evidence of ['PT-47865', '#2074', 'F-01', 'F-03', 'F-09', 'Proceed with fixes', 'never overlaid', 'authorization.mjs', 'history[8]', 'BLOCKED', 'Not verified by this record']) {
    assert.ok(staging.inspect.notes.includes(evidence), evidence);
  }
  const section = staging;
  const plan = { environments: { staging: { function_name: raw.environments.staging.function_name, ...staging } } };
  const CHANGED = ['auth-cognito.mjs', 'authorization.mjs', 'index.mjs'];
  assert.deepEqual(Object.keys(section.members), CHANGED);
  assert.deepEqual(section.added, {});
  assert.deepEqual(section.removed, {});
  assert.deepEqual(section.dependencies, { added: {}, removed: {}, changed: {} });
  // Accepted is main's bytes; live is what the inspect printed.
  const apiRoot = path.join(REPO_ROOT, 'aws/functions/api');
  const INSPECTED = {
    'auth-cognito.mjs': ['5478b83b467c2f46d578ddbe9bfd1091a69b54a32e3009cddf8a97ffa7344d1d', '0223b4b1672c9ceeb2c50c4fb2c1a5952567e45da03f7ded95dcfdcb6c61e1ea'],
    'authorization.mjs': ['2555f1f22b83049291eaecc3c32d8da36bf78a1ae2e9a6efb6424134ccd6b646', '9d9a985e7462997d9d87330c51da47200f74e4e185fb3f91ef8f08357c0e1ac4'],
    'index.mjs': ['ec092b24bae29c4a0243f9f6fa36dc05942fe082051104e63b1201f1b8f699e1', '2861d4335227ecb80e2717a6967cf9fc012d1fdde877d0c644daebaacfb7946b'],
  };
  for (const [name, [live, accepted]] of Object.entries(INSPECTED)) {
    assert.equal(section.members[name].accepted_sha256, accepted, name);
    assertTenthSectionAccepted(apiRoot, name, accepted);
    assert.equal(section.members[name].live_sha256, live, name);
    assert.equal(CHANGED_SINCE_SECOND_REBUILD[name], 'changed', name);
    assert.ok(OVERLAY_PLAN_CHANGES.has(name), name);
  }
  // None of the three is an overlay member: a rebuild is the only way they reach a function.
  const overlayPlan = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/production-api-overlay-plan.json'), 'utf8'));
  for (const name of CHANGED) {
    assert.equal(overlayPlan.members[name], undefined, name);
    assert.equal(overlayPlan.order.includes(name), false, name);
  }
  // The recorded section still makes the inspected live package READY, not BLOCKED; another live hash is a collision.
  const live = Object.fromEntries(CHANGED.map((name) => [name, section.members[name].live_sha256]));
  const candidate = Object.fromEntries(CHANGED.map((name) => [name, section.members[name].accepted_sha256]));
  const result = evaluateRebuild({ plan, environment: 'staging', liveMemberHashes: live, candidateMemberHashes: candidate, liveInventory: {}, candidateInventory: {} });
  assert.equal(result.ok, true, result.message);
  assert.equal(result.details.state, 'READY');
  const drifted = evaluateRebuild({ plan, environment: 'staging', liveMemberHashes: { ...live, 'index.mjs': 'c'.repeat(64) }, candidateMemberHashes: candidate, liveInventory: {}, candidateInventory: {} });
  assert.equal(drifted.ok, false);
  assert.equal(drifted.code, 'DEPLOYMENT_COLLISION');
  assert.deepEqual(drifted.details.problems.map((p) => p.reason), ['live_mismatch']);
  // Another changed member still blocks.
  const extra = evaluateRebuild({ plan, environment: 'staging', liveMemberHashes: { ...live, 'workflow-rpc.mjs': 'a'.repeat(64) }, candidateMemberHashes: { ...candidate, 'workflow-rpc.mjs': 'b'.repeat(64) }, liveInventory: {}, candidateInventory: {} });
  assert.equal(extra.ok, false);
  assert.equal(extra.code, 'SOURCE_RECONCILIATION_REQUIRED');
  assert.deepEqual(extra.details.problems.map((p) => p.reason), ['unlisted_change']);
});
test('the staging history keeps the eleventh section (inspect 45659053880, apply 45664041653): the endorsement request email wording rebuild (1 changed, 0 added, 0 removed)', () => {
  const raw = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/lambda-rebuild-plan.json'), 'utf8'));
  // The twelfth section (inspect 47203539094, the invoice resend and the push sender) moved the eleventh into
  // history[10] verbatim.
  const staging = raw.environments.staging.history[10];
  const tenth = raw.environments.staging.history[9];
  // Applied 2026-11-25 (run 45664041653) on the owner's "DEPLOY FULL API PACKAGE TO STAGING". The staging acceptance is
  // the guarded apply and its verification: staging email is in sink mode and no endorsement request with the new
  // wording was sent.
  assert.equal(staging.status, 'applied');
  assert.equal(staging.applied.run_id, '45664041653');
  assert.equal(staging.applied.run_url, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/45664041653');
  assert.equal(staging.applied.main_commit, 'c773bd13fed877e7f8cd6da486272d2a45822326');
  assert.equal(staging.applied.approval_phrase, 'DEPLOY FULL API PACKAGE TO STAGING');
  assert.equal(staging.applied.code_sha256_before, staging.inspect.live_code_sha256);
  assert.equal(staging.applied.revision_id_before, staging.inspect.live_revision_id);
  assert.equal(staging.applied.candidate_zip_sha256, staging.inspect.candidate_zip_sha256);
  assert.equal(staging.applied.code_sha256_after, 'SCTaeQ8sLpsMRXTc6NkswBu30/Zg8aiIyvJjxmcIC/Y=');
  assert.equal(staging.applied.revision_id_after, '383b96c4-c449-4b09-b4af-27102c0fb951');
  assert.equal(staging.applied.applied_at, '2026-11-25T17:22:51.538Z');
  assert.equal(staging.applied.state, 'VERIFIED');
  assert.deepEqual(staging.applied.smoke, ['/health', '/db-health', '/db-readonly-validate']);
  // A Lambda CodeSha256 is the base64 of the package's SHA-256: the live package is the candidate ZIP.
  assert.equal(Buffer.from(staging.applied.code_sha256_after, 'base64').toString('hex'), staging.applied.candidate_zip_sha256);
  for (const evidence of ['#2083', 'github-staging-rebuild-45664041653', '139381239505', '11450da7a3f9f023ed7e0c597849d6d30553d7d29e6c8c4c9c0748316113f6d9', 'b549d271-a82b-42f0-a1b9-b8b176a1d474', 'fb2994d9d5c17218d482c181796b40b4725b3e48328036faaf227d6204041b1b', '6791 members', 'sink', 'Not verified by this record']) {
    assert.ok(staging.applied.notes.includes(evidence), evidence);
  }
  assert.equal(staging.inspect.run_id, '45659053880');
  assert.equal(staging.inspect.run_url, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/45659053880');
  assert.equal(staging.inspect.main_commit, '353a6a189cbdac2fbd179752fc2b8fd11bb40f94');
  assert.equal(staging.inspect.live_code_sha256, 'N9/GF3IOU7lFPtxYHu8MrtA7mwn04NX4Ai6RaoIYGMI=');
  assert.equal(staging.inspect.live_revision_id, '7f32fa17-6cda-472d-8280-520795a1bb75');
  assert.equal(staging.inspect.candidate_zip_sha256, '4824da790f2c2e9b0c4574dce8d92cc01bb7d3f660f1a888caf263c667080bf6');
  assert.equal(staging.inspect.live_member_count, 6791);
  assert.equal(staging.inspect.candidate_member_count, 6791);
  assert.equal(staging.inspect.same, 214);
  assert.equal(staging.inspect.changed, 1);
  assert.equal(staging.inspect.added, 0);
  assert.equal(staging.inspect.removed, 0);
  assert.deepEqual(staging.inspect.dependency_counts, { live: 54, candidate: 54 });
  // The package the rebuild starts from is the tenth rebuild's own package: no code change on staging since its apply.
  assert.equal(tenth.inspect.run_id, '45623998343');
  assert.equal(tenth.applied.run_id, '45628951828');
  assert.equal(staging.inspect.live_code_sha256, tenth.applied.code_sha256_after);
  assert.equal(staging.inspect.live_revision_id, tenth.applied.revision_id_after);
  for (const evidence of ['#2082', 'Gmail spam', 'SPF, DKIM and DMARC', 'not an overlay member', '139363589201', 'history[9]', 'BLOCKED', 'Planning only until applied', 'Not verified by this record']) {
    assert.ok(staging.inspect.notes.includes(evidence), evidence);
  }
  const section = staging;
  const plan = { environments: { staging: { function_name: raw.environments.staging.function_name, ...staging } } };
  const CHANGED = ['email-templates.mjs'];
  assert.deepEqual(Object.keys(section.members), CHANGED);
  assert.deepEqual(section.added, {});
  assert.deepEqual(section.removed, {});
  assert.deepEqual(section.dependencies, { added: {}, removed: {}, changed: {} });
  // Accepted is main's bytes; live is what the inspect printed.
  const apiRoot = path.join(REPO_ROOT, 'aws/functions/api');
  const INSPECTED = {
    'email-templates.mjs': ['f7f79f6d270e3d2e738ee9c54190dd1de1f972437721c839f025520afaa26ef0', 'ac065f2854bc9fa0443a7cde990fb0772f6bfb8168558c782003705828c7bd72'],
  };
  for (const [name, [live, accepted]] of Object.entries(INSPECTED)) {
    assert.equal(section.members[name].accepted_sha256, accepted, name);
    assert.equal(reviewEndorseBefore(name, sha256(fs.readFileSync(path.join(apiRoot, name)))), accepted, name);
    assert.equal(section.members[name].live_sha256, live, name);
    assert.equal(CHANGED_SINCE_SECOND_REBUILD[name], 'changed', name);
    assert.ok(OVERLAY_PLAN_CHANGES.has(name), name);
  }
  // Not an overlay member: a rebuild is the only way it reaches a function.
  const overlayPlan = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/production-api-overlay-plan.json'), 'utf8'));
  for (const name of CHANGED) {
    assert.equal(overlayPlan.members[name], undefined, name);
    assert.equal(overlayPlan.order.includes(name), false, name);
  }
  // No production section in history lists it. The eleventh production section (inspect 45664834020) lists it and is
  // applied (run 45672485106): production has these bytes.
  // (The eleventh production section is history[10] since the twelfth, inspect 47207508363.)
  for (const production of raw.environments.production.history.slice(0, 10)) {
    assert.equal(production.status, 'applied');
    assert.equal(production.members['email-templates.mjs'], undefined);
    assert.equal(production.added['email-templates.mjs'], undefined);
  }
  assert.equal(raw.environments.production.history[10].status, 'applied');
  assert.equal(raw.environments.production.history[10].applied.run_id, '45672485106');
  assert.deepEqual(raw.environments.production.history[10].members, staging.members);
  // The plan as committed makes the inspected live package READY, not BLOCKED; another live hash is a collision.
  const live = Object.fromEntries(CHANGED.map((name) => [name, section.members[name].live_sha256]));
  const candidate = Object.fromEntries(CHANGED.map((name) => [name, section.members[name].accepted_sha256]));
  const result = evaluateRebuild({ plan, environment: 'staging', liveMemberHashes: live, candidateMemberHashes: candidate, liveInventory: {}, candidateInventory: {} });
  assert.equal(result.ok, true, result.message);
  assert.equal(result.details.state, 'READY');
  const drifted = evaluateRebuild({ plan, environment: 'staging', liveMemberHashes: { ...live, 'email-templates.mjs': 'c'.repeat(64) }, candidateMemberHashes: candidate, liveInventory: {}, candidateInventory: {} });
  assert.equal(drifted.ok, false);
  assert.equal(drifted.code, 'DEPLOYMENT_COLLISION');
  assert.deepEqual(drifted.details.problems.map((p) => p.reason), ['live_mismatch']);
  // Another changed member still blocks.
  const extra = evaluateRebuild({ plan, environment: 'staging', liveMemberHashes: { ...live, 'workflow-rpc.mjs': 'a'.repeat(64) }, candidateMemberHashes: { ...candidate, 'workflow-rpc.mjs': 'b'.repeat(64) }, liveInventory: {}, candidateInventory: {} });
  assert.equal(extra.ok, false);
  assert.equal(extra.code, 'SOURCE_RECONCILIATION_REQUIRED');
  assert.deepEqual(extra.details.problems.map((p) => p.reason), ['unlisted_change']);
});

test('the staging history keeps the twelfth section (inspect 47203539094, apply 47207215857): the invoice resend and push sender rebuild (1 changed, 0 added, 0 removed)', () => {
  const raw = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/lambda-rebuild-plan.json'), 'utf8'));
  // The thirteenth section (inspect 47378869567, the SQL 177 API) moved the twelfth into history[11] verbatim.
  const staging = raw.environments.staging.history[11];
  const eleventh = raw.environments.staging.history[10];
  // Applied 2026-12-03 (run 47207215857) on the owner's "DEPLOY FULL API PACKAGE TO STAGING". The staging acceptance is
  // the guarded apply and its verification: no invoice was resent and the push sender is off in staging.
  assert.equal(staging.status, 'applied');
  assert.equal(staging.applied.run_id, '47207215857');
  assert.equal(staging.applied.run_url, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/47207215857');
  assert.equal(staging.applied.main_commit, '8b2c1bbd23296bfdb4ee13a5e2ce69b3bc41cebb');
  assert.equal(staging.applied.approval_phrase, 'DEPLOY FULL API PACKAGE TO STAGING');
  assert.equal(staging.applied.code_sha256_before, staging.inspect.live_code_sha256);
  assert.equal(staging.applied.revision_id_before, staging.inspect.live_revision_id);
  assert.equal(staging.applied.candidate_zip_sha256, staging.inspect.candidate_zip_sha256);
  assert.equal(staging.applied.code_sha256_after, '03/lTkHhU/+qZw/MZEAsJPbaY3eZ9opOCPrT29/j5Zk=');
  assert.equal(staging.applied.revision_id_after, 'c3ff9455-40f6-4695-8dc6-c7fdcd7f6302');
  assert.equal(staging.applied.applied_at, '2026-12-03T21:30:24.413Z');
  assert.equal(staging.applied.state, 'VERIFIED');
  assert.deepEqual(staging.applied.smoke, ['/health', '/db-health', '/db-readonly-validate']);
  // A Lambda CodeSha256 is the base64 of the package's SHA-256: the live package is the candidate ZIP.
  assert.equal(Buffer.from(staging.applied.code_sha256_after, 'base64').toString('hex'), staging.applied.candidate_zip_sha256);
  for (const evidence of ['#2165', 'github-staging-rebuild-47207215857', '144614631844', '3a8d215f21bd7f914c2ca3bdbaa22e6a31402a289b739afe60df2d1da3fb34aa', '18eb021a-c294-4418-a763-c97a4f9b6c50', 'fb2994d9d5c17218d482c181796b40b4725b3e48328036faaf227d6204041b1b', '6793 members', 'Not verified by this record']) {
    assert.ok(staging.applied.notes.includes(evidence), evidence);
  }
  assert.equal(staging.inspect.run_id, '47203539094');
  assert.equal(staging.inspect.run_url, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/47203539094');
  assert.equal(staging.inspect.main_commit, '38c58bff65099102cd37160103b7062f09242000');
  assert.equal(staging.inspect.live_code_sha256, '6L99i/2gPKo1y7T80da2JZPEFZxxVmDdB8uxNB9H690=');
  assert.equal(staging.inspect.live_revision_id, 'fac0ea47-01fe-4e73-91c4-55e2c6e25ce9');
  assert.equal(staging.inspect.candidate_zip_sha256, 'd37fe54e41e153ffaa670fcc64402c24f6da637799f68a4e08fad3dbdfe3e599');
  assert.equal(staging.inspect.live_member_count, 6793);
  assert.equal(staging.inspect.candidate_member_count, 6793);
  assert.equal(staging.inspect.same, 216);
  assert.equal(staging.inspect.changed, 1);
  assert.equal(staging.inspect.added, 0);
  assert.equal(staging.inspect.removed, 0);
  assert.deepEqual(staging.inspect.dependency_counts, { live: 54, candidate: 54 });
  // The package the rebuild starts from is not the eleventh rebuild's own: guarded staging overlays changed it since
  // (the SQL 176 validator, the push sender's three members).
  assert.equal(eleventh.inspect.run_id, '45659053880');
  assert.equal(eleventh.applied.run_id, '45664041653');
  assert.notEqual(staging.inspect.live_code_sha256, eleventh.applied.code_sha256_after);
  for (const evidence of ['Carry both', 'cfeb2ff47', 'resend invoices', '#2161', 'build the push sender', 'do_not_overlay', '144601404028', '47198202951', '47198477077', '47198779715', '#2162', 'history[10]', 'BLOCKED', 'Planning only until applied', 'Not verified by this record']) {
    assert.ok(staging.inspect.notes.includes(evidence), evidence);
  }
  const section = staging;
  const plan = { environments: { staging: { function_name: raw.environments.staging.function_name, ...staging } } };
  const CHANGED = ['invoice-provider.mjs'];
  assert.deepEqual(Object.keys(section.members), CHANGED);
  assert.deepEqual(section.added, {});
  assert.deepEqual(section.removed, {});
  assert.deepEqual(section.dependencies, { added: {}, removed: {}, changed: {} });
  // Accepted is main's bytes; live is what the inspect printed (the money-write flag bytes main had before the resend).
  const apiRoot = path.join(REPO_ROOT, 'aws/functions/api');
  const INSPECTED = {
    'invoice-provider.mjs': ['27ee5709505eace64dc9a47fbbeee1eab9050922a11cc5f8431172f8ddcabf6e', '083b286dc42d35cb312dba4f383bf28b608e9946a46ed60824c3934a92556d21'],
  };
  for (const [name, [live, accepted]] of Object.entries(INSPECTED)) {
    assert.equal(section.members[name].accepted_sha256, accepted, name);
    // (invoice-provider.mjs moved on with the invoice branded link plan, 2026-12-16, planning only: read through it.)
    assert.equal(invoiceLinkBefore(name, sha256(fs.readFileSync(path.join(apiRoot, name)))), accepted, name);
    assert.equal(section.members[name].live_sha256, live, name);
    assert.equal(CHANGED_SINCE_SECOND_REBUILD[name], 'changed', name);
    assert.ok(CHANGED_SINCE_FOURTH_PRODUCTION_REBUILD.has(name), name);
  }
  // Not an overlay member: a rebuild is the only way it reaches a function. The push sender's index.mjs is never overlaid
  // in production either; staging already has it (and apns.mjs, push-sender.mjs) from its overlays, so they are same here.
  const overlayPlan = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/production-api-overlay-plan.json'), 'utf8'));
  for (const name of CHANGED) {
    assert.equal(overlayPlan.members[name], undefined, name);
    assert.equal(overlayPlan.order.includes(name), false, name);
  }
  assert.ok(overlayPlan.do_not_overlay.includes('index.mjs'));
  assert.ok(CHANGED_SINCE_TENTH_SECTION.has('index.mjs'));
  // No production section in history lists main's bytes of any of them (an earlier section recorded older
  // invoice-provider.mjs bytes). The twelfth production section (inspect 47207508363) lists them and is applied (run
  // 47216240312): production has these bytes.
  const onMain = Object.fromEntries(['invoice-provider.mjs', 'apns.mjs', 'push-sender.mjs', 'index.mjs'].map((name) => [name, sha256(fs.readFileSync(path.join(apiRoot, name)))]));
  // (The twelfth production section is history[11] since the thirteenth, inspect 47383818208.)
  assert.equal(raw.environments.production.history[11].status, 'applied');
  assert.equal(raw.environments.production.history[11].applied.run_id, '47216240312');
  for (const production of raw.environments.production.history.slice(0, 11)) {
    assert.equal(production.status, 'applied');
    for (const [name, bytes] of Object.entries(onMain)) {
      assert.notEqual(production.members[name]?.accepted_sha256, bytes, name);
      assert.notEqual(production.added[name], bytes, name);
    }
  }
  // The plan as committed makes the inspected live package READY, not BLOCKED; another live hash is a collision.
  const live = Object.fromEntries(CHANGED.map((name) => [name, section.members[name].live_sha256]));
  const candidate = Object.fromEntries(CHANGED.map((name) => [name, section.members[name].accepted_sha256]));
  const result = evaluateRebuild({ plan, environment: 'staging', liveMemberHashes: live, candidateMemberHashes: candidate, liveInventory: {}, candidateInventory: {} });
  assert.equal(result.ok, true, result.message);
  assert.equal(result.details.state, 'READY');
  const drifted = evaluateRebuild({ plan, environment: 'staging', liveMemberHashes: { ...live, 'invoice-provider.mjs': 'c'.repeat(64) }, candidateMemberHashes: candidate, liveInventory: {}, candidateInventory: {} });
  assert.equal(drifted.ok, false);
  assert.equal(drifted.code, 'DEPLOYMENT_COLLISION');
  assert.deepEqual(drifted.details.problems.map((p) => p.reason), ['live_mismatch']);
  // Another changed member still blocks.
  const extra = evaluateRebuild({ plan, environment: 'staging', liveMemberHashes: { ...live, 'workflow-rpc.mjs': 'a'.repeat(64) }, candidateMemberHashes: { ...candidate, 'workflow-rpc.mjs': 'b'.repeat(64) }, liveInventory: {}, candidateInventory: {} });
  assert.equal(extra.ok, false);
  assert.equal(extra.code, 'SOURCE_RECONCILIATION_REQUIRED');
  assert.deepEqual(extra.details.problems.map((p) => p.reason), ['unlisted_change']);
});

test('the staging history keeps the thirteenth section (inspect 47378869567, apply 47383582753): the SQL 177 API rebuild (5 changed, 1 added, 0 removed)', () => {
  const raw = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/lambda-rebuild-plan.json'), 'utf8'));
  // The fourteenth section (inspect 47448529898, the Check Alt business unit API) moved the thirteenth into history[12] verbatim.
  const staging = raw.environments.staging.history[12];
  const twelfth = raw.environments.staging.history[11];
  // Applied 2026-12-04 (run 47383582753) on the owner's "DEPLOY FULL API PACKAGE TO STAGING". The staging acceptance is
  // the guarded apply and its verification: no bank was added and no reveal requested in staging.
  assert.equal(staging.status, 'applied');
  assert.equal(staging.history, undefined);
  assert.equal(staging.applied.run_id, '47383582753');
  assert.equal(staging.applied.run_url, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/47383582753');
  assert.equal(staging.applied.main_commit, '3b3671caa8b8829144e85c97ecddbe16dec0ca43');
  assert.equal(staging.applied.approval_phrase, 'DEPLOY FULL API PACKAGE TO STAGING');
  assert.equal(staging.applied.code_sha256_before, staging.inspect.live_code_sha256);
  assert.equal(staging.applied.revision_id_before, staging.inspect.live_revision_id);
  assert.equal(staging.applied.candidate_zip_sha256, staging.inspect.candidate_zip_sha256);
  assert.equal(staging.applied.code_sha256_after, '3FzBEMWZfCYeGiOeqowog7cgMTSffp1118mjtGJDxm8=');
  assert.equal(staging.applied.revision_id_after, '762e5365-29cc-40f0-9d3e-d61e34a95da4');
  assert.equal(staging.applied.applied_at, '2026-12-04T17:08:11.493Z');
  assert.equal(staging.applied.state, 'VERIFIED');
  assert.deepEqual(staging.applied.smoke, ['/health', '/db-health', '/db-readonly-validate']);
  // A Lambda CodeSha256 is the base64 of the package's SHA-256: the live package is the candidate ZIP.
  assert.equal(Buffer.from(staging.applied.code_sha256_after, 'base64').toString('hex'), staging.applied.candidate_zip_sha256);
  for (const evidence of ['#2184', 'github-staging-rebuild-47383582753', '145217865869', '359c606e918c701839e6d6e8f5935f6a942a2e070c37f5b055197fecd398bb6f', '788f2bdc-4f7a-45a8-95c9-e6aabbd3fab8', 'fb2994d9d5c17218d482c181796b40b4725b3e48328036faaf227d6204041b1b', '6794 members', 'Not verified by this record']) {
    assert.ok(staging.applied.notes.includes(evidence), evidence);
  }
  assert.equal(staging.inspect.run_id, '47378869567');
  assert.equal(staging.inspect.run_url, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/47378869567');
  assert.equal(staging.inspect.main_commit, '9458477b5c77de0ce902caa70cd7583896b8aa89');
  assert.equal(staging.inspect.live_code_sha256, '03/lTkHhU/+qZw/MZEAsJPbaY3eZ9opOCPrT29/j5Zk=');
  assert.equal(staging.inspect.live_revision_id, 'c3ff9455-40f6-4695-8dc6-c7fdcd7f6302');
  assert.equal(staging.inspect.candidate_zip_sha256, 'dc5cc110c5997c261e1a239eaa8c2883b72031349f7e9d75d7c9a3b46243c66f');
  assert.equal(staging.inspect.live_member_count, 6793);
  assert.equal(staging.inspect.candidate_member_count, 6794);
  assert.equal(staging.inspect.same, 212);
  assert.equal(staging.inspect.changed, 5);
  assert.equal(staging.inspect.added, 1);
  assert.equal(staging.inspect.removed, 0);
  assert.deepEqual(staging.inspect.dependency_counts, { live: 54, candidate: 54 });
  // The rebuild starts from the twelfth rebuild's own package: the live CodeSha256 and RevisionId its apply recorded.
  assert.equal(twelfth.inspect.run_id, '47203539094');
  assert.equal(twelfth.applied.run_id, '47207215857');
  assert.equal(staging.inspect.live_code_sha256, twelfth.applied.code_sha256_after);
  assert.equal(staging.inspect.live_revision_id, twelfth.applied.revision_id_after);
  for (const evidence of ['#2183', 'i send a form direclty to check alt', 'start the SQL 177 API step', 'Merge 2183', 'start the full-package API rebuild', '145201278633', '73a4d9068', '47235838216', '#2175', 'account_number_on_file false', 'Show for Check Alt form', 'history[11]', 'BLOCKED', 'Planning only until applied', 'Not verified by this record']) {
    assert.ok(staging.inspect.notes.includes(evidence), evidence);
  }
  const section = staging;
  const plan = { environments: { staging: { function_name: raw.environments.staging.function_name, ...staging } } };
  const ADD = 'providers/onboarding/checkalt-reveal.mjs';
  const CHANGED = ['auth-financial-totp.mjs', 'data.mjs', 'providers/catalog.mjs', 'providers/onboarding/handlers.mjs', 'secret-columns.mjs'];
  assert.deepEqual(Object.keys(section.members), CHANGED);
  assert.deepEqual(Object.keys(section.added), [ADD]);
  assert.deepEqual(section.removed, {});
  assert.deepEqual(section.dependencies, { added: {}, removed: {}, changed: {} });
  // Accepted is main's bytes, the SQL 177 API manifest's; live is what the inspect printed, each REPLACE's pre-plan bytes
  // (main before #2183), which the manifest recorded live.
  const apiRoot = path.join(REPO_ROOT, 'aws/functions/api');
  const INSPECTED = {
    'auth-financial-totp.mjs': ['f5104282e508cffd88d8994b208e75846e27ce284c5de1884474d8dc803e5883', '18907fbfb41cd375665c28b761caa46a23f771787b4b40212ff1f6e9dbef68f0'],
    'data.mjs': ['743348d9f570facff370c75f737eef58fe8ab2deec0b087c3a3747e0cf56e61c', '2d92f3427ee1f006fe7a217d52ad5ad611eba7caac9ed860d059c7d62294fdc3'],
    'providers/catalog.mjs': ['b912585f4ab6014af4a4a6da69cbe8f565c2882eefa61f3aa71975c825e3ceed', 'b18636fb1cee9ad9b19338b58d3c31821f34c4ec8ba77368545697a53b7a1d56'],
    'providers/onboarding/handlers.mjs': ['0d8531a653a804a6262bc128308736fbb52e3863e19a30af6468664fe6bdd61d', '4a291d458da248a86e2a281cfae8c0c27626bc660f831ba7cd78062bbd2e6865'],
    'secret-columns.mjs': ['4f6c4c11805cb2d969f2fe49ed77a7c1d1fd7c712981b651d5af7c0a575ee3da', '6880f780d6336ef205adf23657aa438de1a1b1791df064af4962973fdb999dbf'],
  };
  for (const [name, [live, accepted]] of Object.entries(INSPECTED)) {
    assert.equal(section.members[name].accepted_sha256, accepted, name);
    // (providers/catalog.mjs: the Check Alt business unit API plan, 2026-12-04, planning only, has since moved main on.)
    assert.equal(checkaltBuBefore(name, tenantFiKeyBefore(name, feePlanBefore(name, bankRemoveBefore(name, ownFiKeyBefore(name, sha256(fs.readFileSync(path.join(apiRoot, name)))))))), accepted, name);
    assert.equal(section.members[name].live_sha256, live, name);
    assert.equal(SQL177_API.members[name].accepted_sha256, accepted, name);
    assert.equal(SQL177_API.members[name].live_sha256, live, name);
  }
  assert.equal(section.added[ADD], 'bd2310d3ccd4a2039c8820ebb4f11281d0776448653bb14706c69939c81ac61b');
  assert.equal(sha256(fs.readFileSync(path.join(apiRoot, ADD))), section.added[ADD]);
  assert.equal(SQL177_API.members[ADD].accepted_sha256, section.added[ADD]);
  // No production section in history lists main's bytes of any of the six. The thirteenth production section (inspect
  // 47383818208) lists them and is applied (run 47387423274): production has these bytes.
  // (The thirteenth production section is history[12] since the fourteenth, inspect 47455233898.)
  assert.equal(raw.environments.production.history[12].status, 'applied');
  assert.equal(raw.environments.production.history[12].applied.run_id, '47387423274');
  for (const production of raw.environments.production.history.slice(0, 12)) {
    for (const name of [...CHANGED, ADD]) {
      const bytes = sha256(fs.readFileSync(path.join(apiRoot, name)));
      assert.notEqual(production.members[name]?.accepted_sha256, bytes, name);
      assert.notEqual(production.added[name], bytes, name);
    }
  }
  // The plan as committed makes the inspected live package READY, not BLOCKED; another live hash is a collision.
  const live = Object.fromEntries(CHANGED.map((name) => [name, section.members[name].live_sha256]));
  const candidate = { ...Object.fromEntries(CHANGED.map((name) => [name, section.members[name].accepted_sha256])), [ADD]: section.added[ADD] };
  const result = evaluateRebuild({ plan, environment: 'staging', liveMemberHashes: live, candidateMemberHashes: candidate, liveInventory: {}, candidateInventory: {} });
  assert.equal(result.ok, true, result.message);
  assert.equal(result.details.state, 'READY');
  const drifted = evaluateRebuild({ plan, environment: 'staging', liveMemberHashes: { ...live, 'providers/onboarding/handlers.mjs': 'c'.repeat(64) }, candidateMemberHashes: candidate, liveInventory: {}, candidateInventory: {} });
  assert.equal(drifted.ok, false);
  assert.equal(drifted.code, 'DEPLOYMENT_COLLISION');
  assert.deepEqual(drifted.details.problems.map((p) => p.reason), ['live_mismatch']);
  // Another changed member still blocks.
  const extra = evaluateRebuild({ plan, environment: 'staging', liveMemberHashes: { ...live, 'workflow-rpc.mjs': 'a'.repeat(64) }, candidateMemberHashes: { ...candidate, 'workflow-rpc.mjs': 'b'.repeat(64) }, liveInventory: {}, candidateInventory: {} });
  assert.equal(extra.ok, false);
  assert.equal(extra.code, 'SOURCE_RECONCILIATION_REQUIRED');
  assert.deepEqual(extra.details.problems.map((p) => p.reason), ['unlisted_change']);
});


test('the staging history keeps the fourteenth section (inspect 47448529898, apply 47454405694): the Check Alt business unit API rebuild (3 changed, 1 added, 0 removed)', () => {
  const raw = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/lambda-rebuild-plan.json'), 'utf8'));
  // The fifteenth section (inspect 47650663042, the Check Alt tenant FI key API) moved the fourteenth into history[13] verbatim.
  const staging = raw.environments.staging.history[13];
  const thirteenth = raw.environments.staging.history[12];
  // Applied 2026-12-05 (run 47454405694) on the owner's "DEPLOY FULL API PACKAGE TO STAGING." (passed without the period: the
  // workflow takes the phrase exactly). The staging acceptance is the guarded apply and its verification.
  assert.equal(staging.status, 'applied');
  assert.equal(staging.history, undefined);
  assert.equal(staging.applied.run_id, '47454405694');
  assert.equal(staging.applied.run_url, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/47454405694');
  assert.equal(staging.applied.main_commit, 'd67fff0bd584fc0208eceef2019cb18582293b6b');
  assert.equal(staging.applied.approval_phrase, 'DEPLOY FULL API PACKAGE TO STAGING');
  assert.equal(staging.applied.code_sha256_before, staging.inspect.live_code_sha256);
  assert.equal(staging.applied.revision_id_before, staging.inspect.live_revision_id);
  assert.equal(staging.applied.candidate_zip_sha256, staging.inspect.candidate_zip_sha256);
  assert.equal(staging.applied.code_sha256_after, 'V3vw4FDTyE6gkrl8jNuWzZgkPhZT1Ody6yMMcbByCG8=');
  assert.equal(staging.applied.revision_id_after, '57772ff0-6b9f-42b6-a158-e6bcfbb48c33');
  assert.equal(staging.applied.applied_at, '2026-12-05T00:27:09.733Z');
  assert.equal(staging.applied.state, 'VERIFIED');
  assert.deepEqual(staging.applied.smoke, ['/health', '/db-health', '/db-readonly-validate']);
  // A Lambda CodeSha256 is the base64 of the package's SHA-256: the live package is the candidate ZIP.
  assert.equal(Buffer.from(staging.applied.code_sha256_after, 'base64').toString('hex'), staging.applied.candidate_zip_sha256);
  for (const evidence of ['#2198', 'github-staging-rebuild-47454405694', '145464091415', 'b3930f026632110b936cad85a25271ed10d2150fb7ebb24782405e4e56ae1b9b', '05c00063-2674-44c7-b5e6-61bc37c9accd', 'fb2994d9d5c17218d482c181796b40b4725b3e48328036faaf227d6204041b1b', '6795 members', 'without the closing period', 'Not verified by this record']) {
    assert.ok(staging.applied.notes.includes(evidence), evidence);
  }
  assert.equal(staging.inspect.run_id, '47448529898');
  assert.equal(staging.inspect.run_url, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/47448529898');
  assert.equal(staging.inspect.main_commit, '1f9dc52fa1a932ddb8d7ac574e7d5827c19f105f');
  assert.equal(staging.inspect.live_code_sha256, '3FzBEMWZfCYeGiOeqowog7cgMTSffp1118mjtGJDxm8=');
  assert.equal(staging.inspect.live_revision_id, '762e5365-29cc-40f0-9d3e-d61e34a95da4');
  assert.equal(staging.inspect.candidate_zip_sha256, '577bf0e050d3c84ea092b97c8cdb96cd98243e1653d4e772eb230c71b072086f');
  assert.equal(staging.inspect.live_member_count, 6794);
  assert.equal(staging.inspect.candidate_member_count, 6795);
  assert.equal(staging.inspect.same, 215);
  assert.equal(staging.inspect.changed, 3);
  assert.equal(staging.inspect.added, 1);
  assert.equal(staging.inspect.removed, 0);
  assert.deepEqual(staging.inspect.dependency_counts, { live: 54, candidate: 54 });
  // The rebuild starts from the thirteenth rebuild's own package: the live CodeSha256 and RevisionId its apply recorded.
  assert.equal(thirteenth.inspect.run_id, '47378869567');
  assert.equal(thirteenth.applied.run_id, '47383582753');
  assert.equal(staging.inspect.live_code_sha256, thirteenth.applied.code_sha256_after);
  assert.equal(staging.inspect.live_revision_id, thirteenth.applied.revision_id_after);
  for (const evidence of ['#2195', 'Under each individual tenant go to integrations and add areas for FI Key, busUnitID, busUnitName.', 'start the API PR', 'Merge 2195 when green', 'Proceed with api rebuild', '145444087301', '9ebbc87f6', '47427754483', '#2197', 'history[12]', 'BLOCKED', 'Planning only until applied', 'Not verified by this record']) {
    assert.ok(staging.inspect.notes.includes(evidence), evidence);
  }
  const section = staging;
  const plan = { environments: { staging: { function_name: raw.environments.staging.function_name, ...staging } } };
  const ADD = 'providers/checkalt-business-unit.mjs';
  const CHANGED = ['providers/catalog.mjs', 'providers/parity/checkalt-functions.mjs', 'providers/production/checkalt-register.mjs'];
  assert.deepEqual(Object.keys(section.members), CHANGED);
  assert.deepEqual(Object.keys(section.added), [ADD]);
  assert.deepEqual(section.removed, {});
  assert.deepEqual(section.dependencies, { added: {}, removed: {}, changed: {} });
  // Accepted is main's bytes, the Check Alt business unit API manifest's; live is what the inspect printed, each REPLACE's
  // pre-plan bytes (main before #2195), which the manifest recorded live. providers/catalog.mjs's live bytes are the ones the
  // thirteenth section accepted.
  const apiRoot = path.join(REPO_ROOT, 'aws/functions/api');
  const INSPECTED = {
    'providers/catalog.mjs': ['b18636fb1cee9ad9b19338b58d3c31821f34c4ec8ba77368545697a53b7a1d56', '6509bb4c45cb973b52b358fbac6172e1277f9d2a170557351f1f92404e542bcb'],
    'providers/parity/checkalt-functions.mjs': ['e794dda662db6bf26413a9744390ac67f0e2aa70687240e5dbd298784cc8007e', '47ff9c324c51f8658ad6bb91b3cc918e46df69f7fc75c832dbf15b794843ec46'],
    'providers/production/checkalt-register.mjs': ['bea07991f94e02e6de7ce1f724cef7d7833989ebe5e960b7025c0fbb4d97ee12', 'fd36a71440fbab4f7ac1bbab97de6b22ac959e05d378b9c6b8fdfa7605ea831b'],
  };
  for (const [name, [live, accepted]] of Object.entries(INSPECTED)) {
    assert.equal(section.members[name].accepted_sha256, accepted, name);
    // (The Check Alt tenant FI key API plan, 2026-12-05, planning only, has since moved main on from these bytes.)
    // (The require-own-FI-key plan, 2026-12-11, planning only, moved checkalt-register.mjs on again: ownFiKeyBefore.)
    assert.equal(tenantFiKeyBefore(name, feePlanBefore(name, bankRemoveBefore(name, ownFiKeyBefore(name, sha256(fs.readFileSync(path.join(apiRoot, name))))))), accepted, name);
    assert.equal(section.members[name].live_sha256, live, name);
    assert.equal(CHECKALT_BU_API.members[name].accepted_sha256, accepted, name);
    assert.equal(CHECKALT_BU_API.members[name].live_sha256, live, name);
  }
  assert.equal(section.members['providers/catalog.mjs'].live_sha256, thirteenth.members['providers/catalog.mjs'].accepted_sha256);
  assert.equal(section.added[ADD], 'b8ad78dc192d00e64ad67b647170f1e894e5514cd932b80cf1b806a526c1b50a');
  assert.equal(sha256(fs.readFileSync(path.join(apiRoot, ADD))), section.added[ADD]);
  assert.equal(CHECKALT_BU_API.members[ADD].accepted_sha256, section.added[ADD]);
  // No production section in history lists main's bytes of any of the four. The fourteenth production section (inspect
  // 47455233898) lists them and is applied (run 47457490843): production has these bytes.
  // It is history[13] since the fifteenth production section (inspect 48584011141, the partner webhook rebuild).
  assert.equal(raw.environments.production.history[13].status, 'applied');
  assert.equal(raw.environments.production.history[13].applied.run_id, '47457490843');
  for (const production of raw.environments.production.history.slice(0, 13)) {
    for (const name of [...CHANGED, ADD]) {
      const bytes = sha256(fs.readFileSync(path.join(apiRoot, name)));
      assert.notEqual(production.members[name]?.accepted_sha256, bytes, name);
      assert.notEqual(production.added[name], bytes, name);
    }
  }
  // The plan as committed makes the inspected live package READY, not BLOCKED; another live hash is a collision.
  const live = Object.fromEntries(CHANGED.map((name) => [name, section.members[name].live_sha256]));
  const candidate = { ...Object.fromEntries(CHANGED.map((name) => [name, section.members[name].accepted_sha256])), [ADD]: section.added[ADD] };
  const result = evaluateRebuild({ plan, environment: 'staging', liveMemberHashes: live, candidateMemberHashes: candidate, liveInventory: {}, candidateInventory: {} });
  assert.equal(result.ok, true, result.message);
  assert.equal(result.details.state, 'READY');
  // The thirteenth section's live catalog hash (b912585f...) is a collision now, as the inspect read it.
  const stale = evaluateRebuild({ plan, environment: 'staging', liveMemberHashes: { ...live, 'providers/catalog.mjs': thirteenth.members['providers/catalog.mjs'].live_sha256 }, candidateMemberHashes: candidate, liveInventory: {}, candidateInventory: {} });
  assert.equal(stale.ok, false);
  assert.equal(stale.code, 'DEPLOYMENT_COLLISION');
  assert.deepEqual(stale.details.problems.map((p) => p.reason), ['live_mismatch']);
  const drifted = evaluateRebuild({ plan, environment: 'staging', liveMemberHashes: { ...live, 'providers/production/checkalt-register.mjs': 'c'.repeat(64) }, candidateMemberHashes: candidate, liveInventory: {}, candidateInventory: {} });
  assert.equal(drifted.ok, false);
  assert.equal(drifted.code, 'DEPLOYMENT_COLLISION');
  assert.deepEqual(drifted.details.problems.map((p) => p.reason), ['live_mismatch']);
  // Another changed member still blocks.
  const extra = evaluateRebuild({ plan, environment: 'staging', liveMemberHashes: { ...live, 'workflow-rpc.mjs': 'a'.repeat(64) }, candidateMemberHashes: { ...candidate, 'workflow-rpc.mjs': 'b'.repeat(64) }, liveInventory: {}, candidateInventory: {} });
  assert.equal(extra.ok, false);
  assert.equal(extra.code, 'SOURCE_RECONCILIATION_REQUIRED');
  assert.deepEqual(extra.details.problems.map((p) => p.reason), ['unlisted_change']);
});

test('the staging history keeps the fifteenth section (inspect 47650663042, apply 47657803869): the Check Alt tenant FI key API and DB validator rebuild (8 changed, 1 added, 0 removed)', () => {
  const raw = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/lambda-rebuild-plan.json'), 'utf8'));
  // The sixteenth section (inspect 48377463103, the partner webhook sender) moved the fifteenth into history[14] and recorded
  // its apply, which had not been recorded, from the log of run 47657803869 (job 146108169518).
  const staging = raw.environments.staging.history[14];
  const fourteenth = raw.environments.staging.history[13];
  assert.equal(staging.status, 'applied');
  assert.equal(staging.history, undefined);
  assert.equal(staging.applied.run_id, '47657803869');
  assert.equal(staging.applied.run_url, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/47657803869');
  assert.equal(staging.applied.main_commit, 'fe11446346971a178097aa8d0a675aa606179cee');
  assert.equal(staging.applied.approval_phrase, 'DEPLOY FULL API PACKAGE TO STAGING');
  assert.equal(staging.applied.code_sha256_before, staging.inspect.live_code_sha256);
  assert.equal(staging.applied.revision_id_before, staging.inspect.live_revision_id);
  assert.equal(staging.applied.candidate_zip_sha256, staging.inspect.candidate_zip_sha256);
  assert.equal(staging.applied.code_sha256_after, 'lntIr/ccBa3B4R1jd1gMzYfNzfPYMA9kwkSKeTW9nh8=');
  assert.equal(staging.applied.revision_id_after, '0f5bc0a6-fea1-4f9e-bf52-e6f76e7a6e1e');
  assert.equal(staging.applied.applied_at, '2026-12-06T13:56:10.160Z');
  assert.equal(staging.applied.state, 'VERIFIED');
  assert.deepEqual(staging.applied.smoke, ['/health', '/db-health', '/db-readonly-validate']);
  // A Lambda CodeSha256 is the base64 of the package's SHA-256: the live package was the candidate ZIP.
  assert.equal(Buffer.from(staging.applied.code_sha256_after, 'base64').toString('hex'), staging.applied.candidate_zip_sha256);
  for (const evidence of ['#2218', '#2221', '146108169518', 'github-staging-rebuild-47657803869', 'a59eb61639563d649f08c9f762b798e2b79605ec72d531348fc72661d0815be7', '1afa7411-7dc9-41d5-82a9-0f550d6c376e', 'fb2994d9d5c17218d482c181796b40b4725b3e48328036faaf227d6204041b1b', '6796 members', '47873372553', 'Recorded late', 'Yes, open the single reconcile plan PR', 'are not quoted here', 'Not verified by this record']) {
    assert.ok(staging.applied.notes.includes(evidence), evidence);
  }
  assert.equal(staging.inspect.run_id, '47650663042');
  assert.equal(staging.inspect.run_url, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/47650663042');
  assert.equal(staging.inspect.main_commit, '0eff48340a4cb6ad8e91eb1a16cecb95551fc649');
  assert.equal(staging.inspect.live_code_sha256, 'V3vw4FDTyE6gkrl8jNuWzZgkPhZT1Ody6yMMcbByCG8=');
  assert.equal(staging.inspect.live_revision_id, '57772ff0-6b9f-42b6-a158-e6bcfbb48c33');
  assert.equal(staging.inspect.candidate_zip_sha256, '967b48aff71c05adc1e11d6377580ccd87cdcdf3d8300f64c2448a7935bd9e1f');
  assert.equal(staging.inspect.live_member_count, 6795);
  assert.equal(staging.inspect.candidate_member_count, 6796);
  assert.equal(staging.inspect.same, 211);
  assert.equal(staging.inspect.changed, 8);
  assert.equal(staging.inspect.added, 1);
  assert.equal(staging.inspect.removed, 0);
  assert.deepEqual(staging.inspect.dependency_counts, { live: 54, candidate: 54 });
  // The rebuild starts from the fourteenth rebuild's own package: the live CodeSha256 and RevisionId its apply recorded.
  assert.equal(fourteenth.inspect.run_id, '47448529898');
  assert.equal(fourteenth.applied.run_id, '47454405694');
  assert.equal(staging.inspect.live_code_sha256, fourteenth.applied.code_sha256_after);
  assert.equal(staging.inspect.live_revision_id, fourteenth.applied.revision_id_after);
  for (const evidence of ['#2218', '#2221', 'Each tenant gets its on FI key', 'Yes, confirmed', 'Use platform key', 'Yes, start it', 'Yes start fix', 'Merge 2221', '146085713070', 'be8971028', '0eff48340', '6f5d45c9-70d5-4bca-8870-31483081f99d', '06068d5f-c9f1-4072-8df5-ec05cecfcbc9', '#2220', '47646249056', '47647030330', '/db-readonly-validate 503', 'DEPLOY FULL API PACKAGE TO STAGING', 'history[13]', 'BLOCKED', 'Planning only until applied', 'Not verified by this record']) {
    assert.ok(staging.inspect.notes.includes(evidence), evidence);
  }
  const section = staging;
  const plan = { environments: { staging: { function_name: raw.environments.staging.function_name, ...staging } } };
  const ADD = 'providers/checkalt-tenant-fi-key.mjs';
  const CHANGED = ['db-readonly-validate.mjs', 'providers/catalog.mjs', 'providers/parity/checkalt-functions.mjs', 'providers/production/checkalt-approve.mjs', 'providers/production/checkalt-poll.mjs', 'providers/production/checkalt-register.mjs', 'providers/production/checkalt-status-reconcile.mjs', 'providers/production/checkalt-submit.mjs'];
  assert.deepEqual(Object.keys(section.members), CHANGED);
  assert.deepEqual(Object.keys(section.added), [ADD]);
  assert.deepEqual(section.removed, {});
  assert.deepEqual(section.dependencies, { added: {}, removed: {}, changed: {} });
  // Accepted is main's bytes; live is what the inspect printed: main before #2218 (be8971028^1), or before #2221 (0eff48340^1)
  // for db-readonly-validate.mjs. The Check Alt catalog, parity and register live bytes are the ones the fourteenth section
  // accepted.
  const apiRoot = path.join(REPO_ROOT, 'aws/functions/api');
  const INSPECTED = {
    'db-readonly-validate.mjs': ['9ee508817c227d13600c5259e0018bbb0c1426e275aeee02e1a60bee81d32faa', '56e4c631a1cb62d0bc539df0ecfe67d83cf2a21740d9fea3ceb283f79b4c37d4'],
    'providers/catalog.mjs': ['6509bb4c45cb973b52b358fbac6172e1277f9d2a170557351f1f92404e542bcb', 'f9a2dd81db0ca6e9be2a99d6406d9a1b1fa1922ce4064ad5b795fb616129fd06'],
    'providers/parity/checkalt-functions.mjs': ['47ff9c324c51f8658ad6bb91b3cc918e46df69f7fc75c832dbf15b794843ec46', 'c54a58c921426f06dd5b8eee4e84ed2bfedf79eca2bedf5385abeb04be111fde'],
    'providers/production/checkalt-approve.mjs': ['f8805b18076619fc52c2fb210fe200407a9d6891307262047f7c9b3742d6ce5b', '9899923a7a7e41c4a2d8091b0424c42a1263bd36b0d398ea4577f1a26af0e21d'],
    'providers/production/checkalt-poll.mjs': ['70f7252275b56e065f329785f2792c98a8cdea26c909907709958d3c261377da', 'c7819080a7f4ca3d41701073f6836822c7482e98ff0cd28f930b86b8e4805dde'],
    'providers/production/checkalt-register.mjs': ['fd36a71440fbab4f7ac1bbab97de6b22ac959e05d378b9c6b8fdfa7605ea831b', 'd407f88f16d93770742caeecdef60023cdd79ace1bdd3d9949b8ce0cc95e9365'],
    'providers/production/checkalt-status-reconcile.mjs': ['a7842b7bffa1f850a965cfb503059116a2f0b09a80845afe172c4c69e17c4676', '15167f3dd8b0b654eff31a84309280774af8041e0ad302fad22b30aca884f297'],
    'providers/production/checkalt-submit.mjs': ['397cd03716222466e1dc7a9763a9cd24118da7e4dd686b58ef97af8a34993e42', '419520a725d52eaf376ee90d1d0dabc2e9df21fdb25f4f1f1d3556e1127bde58'],
  };
  for (const [name, [live, accepted]] of Object.entries(INSPECTED)) {
    assert.equal(section.members[name].accepted_sha256, accepted, name);
    // (providers/catalog.mjs: the fee plan agreement API plan, 2026-12-07, planning only, has since moved main on from the
    // bytes this inspect accepted, so a rebuild from main needs a fresh inspect before any apply.)
    // (db-readonly-validate.mjs: the SQL 187 validator plan, 2026-12-08, has since moved main on from these bytes too.)
    // (The require-own-FI-key plan, 2026-12-11, planning only, moved three Check Alt members on from these bytes: ownFiKeyBefore.)
    // (And the SQL 195 validator plan, 2026-12-15, moved db-readonly-validate.mjs on again: ownFiKeyBefore reads through it.)
    assert.equal(feePlanBefore(name, bankRemoveBefore(name, validatorSql187Before(name, ownFiKeyBefore(name, sha256(fs.readFileSync(path.join(apiRoot, name))))))), accepted, name);
    assert.equal(section.members[name].live_sha256, live, name);
    if (TENANT_FI_KEY_API.members[name]) {
      assert.equal(TENANT_FI_KEY_API.members[name].accepted_sha256, accepted, name);
      assert.equal(TENANT_FI_KEY_API.members[name].live_sha256, live, name);
    }
  }
  for (const name of ['providers/catalog.mjs', 'providers/parity/checkalt-functions.mjs', 'providers/production/checkalt-register.mjs']) {
    assert.equal(section.members[name].live_sha256, fourteenth.members[name].accepted_sha256, name);
  }
  assert.equal(section.added[ADD], '490dc71ee99371f12d17f5389136886be8ccdca4aca0291d3d27df8847c524ec');
  // (Main's bytes read before the require-own-FI-key plan, 2026-12-11, planning only, which moved the module on.)
  assert.equal(ownFiKeyBefore(ADD, sha256(fs.readFileSync(path.join(apiRoot, ADD)))), section.added[ADD]);
  assert.equal(TENANT_FI_KEY_API.members[ADD].accepted_sha256, section.added[ADD]);
  // No production section in history lists main's bytes of any of the nine, apart from db-readonly-validate.mjs in the
  // fifteenth production section (inspect 48584011141, the partner webhook rebuild, applied by run 48590589163; history[14]
  // since the sixteenth, inspect 49693064485), which accepts main's validator as it stood before the SQL 195 validator plan
  // (2026-12-15) moved it on. The sixteenth production section lists main's bytes of some of them and is applied
  // (run 49696437587; history[15] since the seventeenth, inspect 49846575163, which lists none of the nine).
  const fifteenthProduction = raw.environments.production.history[14];
  assert.equal(fifteenthProduction.inspect.run_id, '48584011141');
  assert.equal(fifteenthProduction.members['db-readonly-validate.mjs'].accepted_sha256, validatorSql195Before('db-readonly-validate.mjs', sha256(fs.readFileSync(path.join(apiRoot, 'db-readonly-validate.mjs')))));
  assertSixteenthProductionApplied(raw);
  assertSeventeenthProductionApplied(raw);
  // The twenty-sixth production section (inspect 50703045307) lists db-readonly-validate.mjs alone of the nine, at main's
  // bytes after the SQL 204 validator plan (2026-12-20) moved it on: read back, they are the SQL 195 validator bytes.
  for (const name of [...CHANGED, ADD]) {
    if (name === 'db-readonly-validate.mjs') {
      assert.equal(raw.environments.production.inspect.run_id, '50703045307');
      assert.equal(validatorSql204Before(name, raw.environments.production.members[name].accepted_sha256), raw.environments.production.members[name].live_sha256);
      continue;
    }
    assert.equal(raw.environments.production.members[name], undefined, name);
    assert.equal(raw.environments.production.added[name], undefined, name);
  }
  for (const production of raw.environments.production.history.slice(0, 15)) {
    for (const name of [...CHANGED, ADD]) {
      if (production === fifteenthProduction && name === 'db-readonly-validate.mjs') continue;
      const bytes = sha256(fs.readFileSync(path.join(apiRoot, name)));
      assert.notEqual(production.members[name]?.accepted_sha256, bytes, name);
      assert.notEqual(production.added[name], bytes, name);
    }
  }
  // The plan as committed makes the inspected live package READY, not BLOCKED; another live hash is a collision.
  const live = Object.fromEntries(CHANGED.map((name) => [name, section.members[name].live_sha256]));
  const candidate = { ...Object.fromEntries(CHANGED.map((name) => [name, section.members[name].accepted_sha256])), [ADD]: section.added[ADD] };
  const result = evaluateRebuild({ plan, environment: 'staging', liveMemberHashes: live, candidateMemberHashes: candidate, liveInventory: {}, candidateInventory: {} });
  assert.equal(result.ok, true, result.message);
  assert.equal(result.details.state, 'READY');
  // The fourteenth section's live register hash (bea07991...) is a collision now, as the inspect read it.
  const stale = evaluateRebuild({ plan, environment: 'staging', liveMemberHashes: { ...live, 'providers/production/checkalt-register.mjs': fourteenth.members['providers/production/checkalt-register.mjs'].live_sha256 }, candidateMemberHashes: candidate, liveInventory: {}, candidateInventory: {} });
  assert.equal(stale.ok, false);
  assert.equal(stale.code, 'DEPLOYMENT_COLLISION');
  assert.deepEqual(stale.details.problems.map((p) => p.reason), ['live_mismatch']);
  const drifted = evaluateRebuild({ plan, environment: 'staging', liveMemberHashes: { ...live, 'db-readonly-validate.mjs': 'c'.repeat(64) }, candidateMemberHashes: candidate, liveInventory: {}, candidateInventory: {} });
  assert.equal(drifted.ok, false);
  assert.equal(drifted.code, 'DEPLOYMENT_COLLISION');
  assert.deepEqual(drifted.details.problems.map((p) => p.reason), ['live_mismatch']);
  // Another changed member still blocks.
  const extra = evaluateRebuild({ plan, environment: 'staging', liveMemberHashes: { ...live, 'workflow-rpc.mjs': 'a'.repeat(64) }, candidateMemberHashes: { ...candidate, 'workflow-rpc.mjs': 'b'.repeat(64) }, liveInventory: {}, candidateInventory: {} });
  assert.equal(extra.ok, false);
  assert.equal(extra.code, 'SOURCE_RECONCILIATION_REQUIRED');
  assert.deepEqual(extra.details.problems.map((p) => p.reason), ['unlisted_change']);
});

test('the staging plan section accepts inspect run 50664106030 and records apply 50686024143: the DB validator SQL 204 trigger rebuild (1 changed, 0 added, 0 removed, no dependency change), its validator smoke 200', () => {
  const raw = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/lambda-rebuild-plan.json'), 'utf8'));
  const staging = raw.environments.staging;
  const fortySecond = staging.history[41];
  // Applied 2026-12-20 (run 50686024143, job 156402204052) with the phrase "DEPLOY FULL API PACKAGE TO STAGING", given after
  // this plan merged. The package is live and verified, and the smoke that answered 503 on /db-readonly-validate after the
  // forty-second apply answered 200 on these bytes.
  assert.equal(staging.status, 'applied');
  assert.equal(staging.applied.run_id, '50686024143');
  assert.equal(staging.applied.run_url, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/50686024143');
  assert.equal(staging.applied.main_commit, '063ba30b530ec55819b5c08c3b7eaa143efb019a');
  assert.equal(staging.applied.approval_phrase, 'DEPLOY FULL API PACKAGE TO STAGING');
  assert.equal(staging.applied.code_sha256_before, staging.inspect.live_code_sha256);
  assert.equal(staging.applied.revision_id_before, staging.inspect.live_revision_id);
  assert.equal(staging.applied.candidate_zip_sha256, staging.inspect.candidate_zip_sha256);
  assert.equal(staging.applied.code_sha256_after, 'D9B/0eAp0eTRaiKTXqzbCVnUDtxgDcucS6q6Czm3j0M=');
  // The after read and the verify step's RevisionId, not the in-progress one the update returned (70afda4d...).
  assert.equal(staging.applied.revision_id_after, '34a8345d-7791-41b4-8fe9-a79cbb1a91df');
  assert.equal(staging.applied.applied_at, '2026-12-20T22:04:52.060Z');
  assert.equal(staging.applied.state, 'VERIFIED');
  assert.deepEqual(staging.applied.smoke, ['/health', '/db-health', '/db-readonly-validate']);
  assert.equal(staging.applied.smoke_failed, undefined);
  // A Lambda CodeSha256 is the base64 of the package's SHA-256: the live package is the candidate ZIP.
  assert.equal(Buffer.from(staging.applied.code_sha256_after, 'base64').toString('hex'), staging.applied.candidate_zip_sha256);
  for (const evidence of ['#2661', '#2663', '063ba30b5', '5bee4b0a', '156402204052', '24 of 24', 'github-staging-rebuild-50686024143',
    'd6e8c649642c64139864646040d49fb89341f033c68f9f116d5a1d34c284e053', '70afda4d-8a9d-4b5c-b257-0f180d44b3ea',
    '58f255f125da2170d839f06580a7afa37ce14a2497fb793a787fe4e440524fec', '6815 members', 'same 55 variable names',
    'answered 200 ok for /health, /db-health and /db-readonly-validate', 'was not acted on', 'Not verified by this record',
    'Production does not have these bytes']) {
    assert.ok(staging.applied.notes.includes(evidence), evidence);
  }
  assert.equal(staging.history.length, 42);
  assert.equal(fortySecond.inspect.run_id, '50656194341');
  assert.equal(fortySecond.applied.run_id, '50658634192');
  assert.equal(staging.inspect.run_id, '50664106030');
  assert.equal(staging.inspect.run_url, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/50664106030');
  assert.equal(staging.inspect.main_commit, '62905196368572ab98075aa78fb00a9e00c51ce8');
  assert.equal(staging.inspect.candidate_zip_sha256, '0fd07fd1e029d1e4d16a22935eacdb0959d40edc600dcb9c4baaba0b39b78f43');
  assert.equal(staging.inspect.live_member_count, 6815);
  assert.equal(staging.inspect.candidate_member_count, 6815);
  assert.equal(staging.inspect.same, 238);
  assert.equal(staging.inspect.changed, 1);
  assert.equal(staging.inspect.added, 0);
  assert.equal(staging.inspect.removed, 0);
  assert.deepEqual(staging.inspect.dependency_counts, { live: 54, candidate: 54 });
  // The live package is exactly what the forty-second apply left: code and RevisionId both, so nothing moved in between.
  assert.equal(staging.inspect.live_code_sha256, '97aWi6K+/GqNAHdVXKXnyQbotMjU76wfvklGBFjORTI=');
  assert.equal(staging.inspect.live_code_sha256, fortySecond.applied.code_sha256_after);
  assert.equal(staging.inspect.live_revision_id, 'f89e19ff-512e-4d82-8e29-b3fdaa2ecab2');
  assert.equal(staging.inspect.live_revision_id, fortySecond.applied.revision_id_after);
  for (const evidence of [
    '#2661', '#2662', '62905196', '8 of 8 checks green on b5b7fa4a', 'BLOCKED with 1 problem',
    'unlisted_change db-readonly-validate.mjs 3d85465f... -> 0ee4d194...', 'no DEPLOYMENT_COLLISION', 'among the 238 same', 'history[41]', 'not drift',
    '503 on /db-readonly-validate', 'smoke_failed', VALIDATOR_SQL204_MANIFEST, 'no SQL, IAM, secret, configuration, schedule or flag change',
    'expected_live_code_sha256 97aWi6K+/GqNAHdVXKXnyQbotMjU76wfvklGBFjORTI=', 'given anew after this plan merges', 'it was not acted on',
    'The apply has not run yet', 'Planning only until applied', 'Not verified by this record', 'Production does not have these bytes',
  ]) {
    assert.ok(staging.inspect.notes.includes(evidence), evidence);
  }
  const section = loadRebuildPlan(REPO_ROOT, 'staging');
  const NAME = 'db-readonly-validate.mjs';
  assert.deepEqual(Object.keys(section.members), [NAME]);
  assert.deepEqual(section.added, {});
  assert.deepEqual(section.removed, {});
  assert.deepEqual(section.dependencies, { added: {}, removed: {}, changed: {} });
  assert.equal(VALIDATOR_SQL204.deploy_authorized, false);
  // Accepted is main's bytes, the planning manifest's; live is the bytes the manifest starts from, the SQL 195 validator bytes
  // the twenty-third staging section put live and no later section changed.
  assert.deepEqual(section.members[NAME], { live_sha256: VALIDATOR_SQL204.members[NAME].live_sha256, accepted_sha256: mainBytes(NAME) });
  assert.equal(VALIDATOR_SQL204.members[NAME].accepted_sha256, mainBytes(NAME));
  assert.equal(validatorSql204Before(NAME, mainBytes(NAME)), section.members[NAME].live_sha256);
  assert.equal(staging.history[22].inspect.run_id, '49570309367');
  assert.equal(staging.history[22].members[NAME].accepted_sha256, section.members[NAME].live_sha256);
  for (const later of staging.history.slice(23)) assert.equal(later.members?.[NAME], undefined, later.inspect?.run_id);
  // What the inspect read, replayed: against the applied forty-second section, the new bytes are an unlisted_change.
  const live = { [NAME]: section.members[NAME].live_sha256 };
  const candidate = { [NAME]: section.members[NAME].accepted_sha256 };
  const carried = Object.fromEntries(Object.entries(fortySecond.members).map(([name, row]) => [name, row.accepted_sha256]));
  const carriedAdded = { ...fortySecond.added };
  const fortySecondPlan = { environments: { staging: { function_name: staging.function_name, ...fortySecond } } };
  const asInspected = evaluateRebuild({ plan: fortySecondPlan, environment: 'staging', liveMemberHashes: { ...live, ...carried, ...carriedAdded }, candidateMemberHashes: { ...candidate, ...carried, ...carriedAdded }, liveInventory: {}, candidateInventory: {} });
  assert.equal(asInspected.ok, false);
  assert.deepEqual(asInspected.details.problems.map((p) => [p.code, p.reason, p.name]), [['SOURCE_RECONCILIATION_REQUIRED', 'unlisted_change', NAME]]);
  // The plan as committed makes the inspected live package READY, not BLOCKED; another live hash is a collision.
  const result = evaluateRebuild({ plan: raw, environment: 'staging', liveMemberHashes: { ...live, ...carried, ...carriedAdded }, candidateMemberHashes: { ...candidate, ...carried, ...carriedAdded }, liveInventory: {}, candidateInventory: {} });
  assert.equal(result.ok, true, result.message);
  assert.equal(result.details.state, 'READY');
  const drifted = evaluateRebuild({ plan: raw, environment: 'staging', liveMemberHashes: { [NAME]: 'c'.repeat(64) }, candidateMemberHashes: candidate, liveInventory: {}, candidateInventory: {} });
  assert.equal(drifted.ok, false);
  assert.equal(drifted.code, 'DEPLOYMENT_COLLISION');
  // Another changed member, addition or dependency still blocks.
  const extra = evaluateRebuild({ plan: raw, environment: 'staging', liveMemberHashes: { ...live, 'check-endorsement.mjs': 'a'.repeat(64) }, candidateMemberHashes: { ...candidate, 'check-endorsement.mjs': 'b'.repeat(64) }, liveInventory: {}, candidateInventory: {} });
  assert.equal(extra.ok, false);
  assert.deepEqual(extra.details.problems.map((p) => p.reason), ['unlisted_change']);
  const extraAdd = evaluateRebuild({ plan: raw, environment: 'staging', liveMemberHashes: live, candidateMemberHashes: { ...candidate, 'bedrock.mjs': 'a'.repeat(64) }, liveInventory: {}, candidateInventory: {} });
  assert.equal(extraAdd.ok, false);
  assert.deepEqual(extraAdd.details.problems.map((p) => p.reason), ['unlisted_add']);
  const dep = evaluateRebuild({ plan: raw, environment: 'staging', liveMemberHashes: live, candidateMemberHashes: candidate, liveInventory: { 'node_modules/@smithy/types': '4.17.2' }, candidateInventory: { 'node_modules/@smithy/types': '4.22.0' } });
  assert.equal(dep.ok, false);
  assert.deepEqual(dep.details.problems.map((p) => p.reason), ['unlisted_dependency_change']);
});

test('the staging history keeps the forty-second section (inspect 50656194341, apply 50658634192): the ClaimTitan check-update notes rebuild (2 changed, 1 added, 0 removed, no dependency change), its validator smoke 503', () => {
  const raw = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/lambda-rebuild-plan.json'), 'utf8'));
  // The forty-third section (inspect 50664106030) moved the forty-second into history[41] verbatim.
  const top = raw.environments.staging;
  const staging = top.history[41];
  const fortyFirst = top.history[40];
  const fortySecondPlan = { environments: { staging: { function_name: top.function_name, ...staging } } };
  // Applied 2026-12-20 (run 50658634192, job 156316217001) with the phrase "DEPLOY FULL API PACKAGE TO STAGING". The package
  // is live and verified; the run's smoke failed on /db-readonly-validate (503), which the record keeps apart from the two
  // that passed.
  assert.equal(staging.status, 'applied');
  assert.equal(staging.applied.run_id, '50658634192');
  assert.equal(staging.applied.run_url, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/50658634192');
  assert.equal(staging.applied.main_commit, '9f912fa4296b8873b2b5b9f3942b0b3730df49e5');
  assert.equal(staging.applied.approval_phrase, 'DEPLOY FULL API PACKAGE TO STAGING');
  assert.equal(staging.applied.code_sha256_before, staging.inspect.live_code_sha256);
  assert.equal(staging.applied.revision_id_before, staging.inspect.live_revision_id);
  assert.equal(staging.applied.candidate_zip_sha256, staging.inspect.candidate_zip_sha256);
  assert.equal(staging.applied.code_sha256_after, '97aWi6K+/GqNAHdVXKXnyQbotMjU76wfvklGBFjORTI=');
  // The after read and the verify step's RevisionId, not the in-progress one the update returned (4cf213ab...).
  assert.equal(staging.applied.revision_id_after, 'f89e19ff-512e-4d82-8e29-b3fdaa2ecab2');
  assert.equal(staging.applied.applied_at, '2026-12-20T17:46:17.041Z');
  assert.equal(staging.applied.state, 'VERIFIED');
  assert.deepEqual(staging.applied.smoke, ['/health', '/db-health']);
  assert.deepEqual(staging.applied.smoke_failed, ['/db-readonly-validate']);
  // A Lambda CodeSha256 is the base64 of the package's SHA-256: the live package is the candidate ZIP.
  assert.equal(Buffer.from(staging.applied.code_sha256_after, 'base64').toString('hex'), staging.applied.candidate_zip_sha256);
  for (const evidence of ['#2658', '#2659', '#2660', '#2661', '9f912fa42', '9579472e', '156316217001', '21 success', 'github-staging-rebuild-50658634192',
    'ced914504e690bbf269955891dc45fdbbf287ba9bc6c76e977e436c06995637c', '4cf213ab-3319-4f30-883e-b4fa488c18a8',
    '58f255f125da2170d839f06580a7afa37ce14a2497fb793a787fe4e440524fec', '503 unhealthy for /db-readonly-validate', 'inferred, not observed',
    'run 50633411233', 'Production does not have these bytes']) {
    assert.ok(staging.applied.notes.includes(evidence), evidence);
  }
  assert.equal(top.history.length, 42);
  assert.equal(fortyFirst.inspect.run_id, '50629870113');
  assert.equal(fortyFirst.applied.run_id, '50632985471');
  assert.equal(staging.inspect.run_id, '50656194341');
  assert.equal(staging.inspect.run_url, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/50656194341');
  assert.equal(staging.inspect.main_commit, '8ed7f97e07daa41052a0265ff6e8f4ccec10228e');
  assert.equal(staging.inspect.candidate_zip_sha256, 'f7b6968ba2befc6a8d0077555ca5e7c906e8b4c8d4efac1fbe49460458ce4532');
  assert.equal(staging.inspect.live_member_count, 6814);
  assert.equal(staging.inspect.candidate_member_count, 6815);
  assert.equal(staging.inspect.same, 236);
  assert.equal(staging.inspect.changed, 2);
  assert.equal(staging.inspect.added, 1);
  assert.equal(staging.inspect.removed, 0);
  assert.deepEqual(staging.inspect.dependency_counts, { live: 54, candidate: 54 });
  // The live package is exactly what the forty-first apply left: code and RevisionId both, so nothing moved in between.
  assert.equal(staging.inspect.live_code_sha256, 'R1blRjOeHUExzeYaVqWh/Ub0x2TJAJFuWopF1OhAyNc=');
  assert.equal(staging.inspect.live_code_sha256, fortyFirst.applied.code_sha256_after);
  assert.equal(staging.inspect.live_revision_id, '457dccda-9507-44e6-9e1f-8646ef668a4e');
  assert.equal(staging.inspect.live_revision_id, fortyFirst.applied.revision_id_after);
  for (const evidence of [
    '#2658', '#2659', '82c0b9ec3', '8ed7f97e0', '8 of 8 checks green on 4ce1b153', '8 of 8 checks green on 03de268b', 'BLOCKED with 3 problems',
    'unlisted_change claimtitan.mjs e2be6e80... -> 55b465fe...', 'unlisted_change index.mjs cae01f95... -> 842b8f85...',
    'unlisted_add claimtitan-sync.mjs 1ccb2914...', 'no DEPLOYMENT_COLLISION', 'among the 236 same', 'history[40]', 'not drift',
    CT_NOTES_MANIFEST, CT_NOTES_ROUTE_MANIFEST, "AWS_CLAIMTITAN_SYNC_ENABLED is set nowhere", 'no schedule exists for the job',
    'expected_live_code_sha256 R1blRjOeHUExzeYaVqWh/Ub0x2TJAJFuWopF1OhAyNc=', 'which the owner has not given for this rebuild yet',
    'The apply has not run yet', 'Planning only until applied', 'Not verified by this record', 'Production does not have these bytes',
  ]) {
    assert.ok(staging.inspect.notes.includes(evidence), evidence);
  }
  const section = staging;
  const CT = 'claimtitan.mjs';
  const INDEX = 'index.mjs';
  const JOB = 'claimtitan-sync.mjs';
  assert.deepEqual(Object.keys(section.members), [CT, INDEX]);
  assert.deepEqual(Object.keys(section.added), [JOB]);
  assert.deepEqual(section.removed, {});
  assert.deepEqual(section.dependencies, { added: {}, removed: {}, changed: {} });
  assert.equal(CT_NOTES.deploy_authorized, false);
  assert.equal(CT_NOTES_ROUTE.deploy_authorized, false);
  // Accepted is main's bytes, each the planning manifest's; live is the bytes each manifest starts from, the ones the
  // earlier sections put live.
  assert.deepEqual(section.members[CT], { live_sha256: CT_NOTES.members[CT].live_sha256, accepted_sha256: mainBytes(CT) });
  assert.deepEqual(section.members[INDEX], { live_sha256: CT_NOTES_ROUTE.members[INDEX].live_sha256, accepted_sha256: mainBytes(INDEX) });
  assert.equal(section.added[JOB], mainBytes(JOB));
  assert.equal(top.history[39].members[CT].accepted_sha256, section.members[CT].live_sha256);
  assert.equal(top.history[32].members[INDEX].accepted_sha256, section.members[INDEX].live_sha256);
  for (const later of top.history.slice(40, 41)) assert.equal(later.members?.[CT], undefined, later.inspect?.run_id);
  for (const later of top.history.slice(33, 41)) assert.equal(later.members?.[INDEX], undefined, later.inspect?.run_id);
  // What the inspect read, replayed: against the applied forty-first section, the two files are unlisted_change and the new
  // file an unlisted_add.
  const live = { [CT]: section.members[CT].live_sha256, [INDEX]: section.members[INDEX].live_sha256 };
  const candidate = { [CT]: section.members[CT].accepted_sha256, [INDEX]: section.members[INDEX].accepted_sha256, [JOB]: section.added[JOB] };
  const carried = Object.fromEntries(Object.entries(fortyFirst.members).map(([name, row]) => [name, row.accepted_sha256]));
  const fortyFirstPlan = { environments: { staging: { function_name: top.function_name, ...fortyFirst } } };
  const asInspected = evaluateRebuild({ plan: fortyFirstPlan, environment: 'staging', liveMemberHashes: { ...live, ...carried }, candidateMemberHashes: { ...candidate, ...carried }, liveInventory: {}, candidateInventory: {} });
  assert.equal(asInspected.ok, false);
  assert.deepEqual(asInspected.details.problems.map((p) => [p.code, p.reason, p.name]).sort(), [
    ['SOURCE_RECONCILIATION_REQUIRED', 'unlisted_add', JOB],
    ['SOURCE_RECONCILIATION_REQUIRED', 'unlisted_change', CT],
    ['SOURCE_RECONCILIATION_REQUIRED', 'unlisted_change', INDEX],
  ]);
  // The section as committed made the inspected live package READY, not BLOCKED; another live hash is a collision.
  const result = evaluateRebuild({ plan: fortySecondPlan, environment: 'staging', liveMemberHashes: { ...live, ...carried }, candidateMemberHashes: { ...candidate, ...carried }, liveInventory: {}, candidateInventory: {} });
  assert.equal(result.ok, true, result.message);
  assert.equal(result.details.state, 'READY');
  const drifted = evaluateRebuild({ plan: fortySecondPlan, environment: 'staging', liveMemberHashes: { ...live, [CT]: 'c'.repeat(64) }, candidateMemberHashes: candidate, liveInventory: {}, candidateInventory: {} });
  assert.equal(drifted.ok, false);
  assert.equal(drifted.code, 'DEPLOYMENT_COLLISION');
  // Another changed member, addition or dependency still blocks.
  const extra = evaluateRebuild({ plan: fortySecondPlan, environment: 'staging', liveMemberHashes: { ...live, 'check-endorsement.mjs': 'a'.repeat(64) }, candidateMemberHashes: { ...candidate, 'check-endorsement.mjs': 'b'.repeat(64) }, liveInventory: {}, candidateInventory: {} });
  assert.equal(extra.ok, false);
  assert.deepEqual(extra.details.problems.map((p) => p.reason), ['unlisted_change']);
  const extraAdd = evaluateRebuild({ plan: fortySecondPlan, environment: 'staging', liveMemberHashes: live, candidateMemberHashes: { ...candidate, 'bedrock.mjs': 'a'.repeat(64) }, liveInventory: {}, candidateInventory: {} });
  assert.equal(extraAdd.ok, false);
  assert.deepEqual(extraAdd.details.problems.map((p) => p.reason), ['unlisted_add']);
  const dep = evaluateRebuild({ plan: fortySecondPlan, environment: 'staging', liveMemberHashes: live, candidateMemberHashes: candidate, liveInventory: { 'node_modules/@smithy/types': '4.17.2' }, candidateInventory: { 'node_modules/@smithy/types': '4.22.0' } });
  assert.equal(dep.ok, false);
  assert.deepEqual(dep.details.problems.map((p) => p.reason), ['unlisted_dependency_change']);
});

test('the staging history keeps the forty-first section (inspect 50629870113, apply 50632985471): the login-only MFA rebuild (1 changed, 0 added, 0 removed, no dependency change)', () => {
  const raw = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/lambda-rebuild-plan.json'), 'utf8'));
  // The forty-second section (inspect 50656194341) moved the forty-first into history[40] verbatim.
  const top = raw.environments.staging;
  const staging = top.history[40];
  const fortieth = top.history[39];
  const fortyFirstPlan = { environments: { staging: { function_name: top.function_name, ...staging } } };
  // Applied 2026-12-20 (run 50632985471, job 156235844129) with the phrase "DEPLOY FULL API PACKAGE TO STAGING". The staging
  // acceptance is the guarded apply and its verification.
  assert.equal(staging.status, 'applied');
  assert.equal(staging.applied.run_id, '50632985471');
  assert.equal(staging.applied.run_url, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/50632985471');
  assert.equal(staging.applied.main_commit, '994e7f54370dd1b88c1cbba87b1e5ebe2ad5189b');
  assert.equal(staging.applied.approval_phrase, 'DEPLOY FULL API PACKAGE TO STAGING');
  assert.equal(staging.applied.code_sha256_before, staging.inspect.live_code_sha256);
  assert.equal(staging.applied.revision_id_before, staging.inspect.live_revision_id);
  assert.equal(staging.applied.candidate_zip_sha256, staging.inspect.candidate_zip_sha256);
  assert.equal(staging.applied.code_sha256_after, 'R1blRjOeHUExzeYaVqWh/Ub0x2TJAJFuWopF1OhAyNc=');
  // The after read and the verify step's RevisionId, not the in-progress one the update returned (2961b1e7...).
  assert.equal(staging.applied.revision_id_after, '457dccda-9507-44e6-9e1f-8646ef668a4e');
  assert.equal(staging.applied.applied_at, '2026-12-20T13:45:40.368Z');
  assert.equal(staging.applied.state, 'VERIFIED');
  assert.deepEqual(staging.applied.smoke, ['/health', '/db-health', '/db-readonly-validate']);
  // A Lambda CodeSha256 is the base64 of the package's SHA-256: the live package is the candidate ZIP.
  assert.equal(Buffer.from(staging.applied.code_sha256_after, 'base64').toString('hex'), staging.applied.candidate_zip_sha256);
  for (const evidence of ['#2649', '#2651', '994e7f543', '4285119b', '156235844129', '24 of 24', 'github-staging-rebuild-50632985471', 'ed2f6e48b9e7291d15be8991a12eb6870ad777bebd7519f7719061784474fa8f', '2961b1e7-2bf1-4625-a0df-9a59d33d0692', '58f255f125da2170d839f06580a7afa37ce14a2497fb793a787fe4e440524fec', '6814 members', 'same 55 variable names', 'answered 200 ok for /health, /db-health and /db-readonly-validate', '50633492488', 'Staging works, go to production', 'Not verified by this record']) {
    assert.ok(staging.applied.notes.includes(evidence), evidence);
  }
  assert.equal(top.history.length, 42);
  assert.equal(fortieth.inspect.run_id, '50559017505');
  assert.equal(fortieth.applied.run_id, '50562823838');
  assert.equal(staging.inspect.run_id, '50629870113');
  assert.equal(staging.inspect.run_url, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/50629870113');
  assert.equal(staging.inspect.main_commit, '1f6a803ee3c380005e8eb6a026b5778531ac7047');
  assert.equal(staging.inspect.candidate_zip_sha256, '4756e546339e1d4131cde61a56a5a1fd46f4c764c900916e5a8a45d4e840c8d7');
  assert.equal(staging.inspect.live_member_count, 6814);
  assert.equal(staging.inspect.candidate_member_count, 6814);
  assert.equal(staging.inspect.same, 237);
  assert.equal(staging.inspect.changed, 1);
  assert.equal(staging.inspect.added, 0);
  assert.equal(staging.inspect.removed, 0);
  assert.deepEqual(staging.inspect.dependency_counts, { live: 54, candidate: 54 });
  // The live package is exactly what the fortieth apply left: code and RevisionId both, so nothing moved in between.
  assert.equal(staging.inspect.live_code_sha256, 'GSR7aNAYaOBq1cFKf1f3noVz79jrv1oLIo4nhoBMicI=');
  assert.equal(staging.inspect.live_code_sha256, fortieth.applied.code_sha256_after);
  assert.equal(staging.inspect.live_revision_id, 'f925d669-b609-41ce-94aa-9d0258c763b5');
  assert.equal(staging.inspect.live_revision_id, fortieth.applied.revision_id_after);
  for (const evidence of [
    '#2649', '1f6a803ee', '8 of 8 checks green on 4032c48b', '"Only login"', '"Merge"', 'BLOCKED with 1 problem',
    'SOURCE_RECONCILIATION_REQUIRED unlisted_change auth-financial-totp.mjs d9aa4f9a... -> a5e4489c...', 'no DEPLOYMENT_COLLISION',
    'among the 237 same', 'history[39]', 'not drift', LOGIN_ONLY_MANIFEST, 'no configuration, schedule or flag change',
    'expected_live_code_sha256 GSR7aNAYaOBq1cFKf1f3noVz79jrv1oLIo4nhoBMicI=', 'which the owner has not given for this rebuild yet',
    'The apply has not run yet', 'Planning only until applied', 'Not verified by this record', 'Production does not have these bytes',
  ]) {
    assert.ok(staging.inspect.notes.includes(evidence), evidence);
  }
  const section = staging;
  const NAME = 'auth-financial-totp.mjs';
  assert.deepEqual(Object.keys(section.members), [NAME]);
  assert.deepEqual(section.added, {});
  assert.deepEqual(section.removed, {});
  assert.deepEqual(section.dependencies, { added: {}, removed: {}, changed: {} });
  assert.equal(LOGIN_ONLY.deploy_authorized, false);
  assert.equal(section.members[NAME].accepted_sha256, 'a5e4489c9cbab1208731065c917ff35584fa5f306182bcf6d61090b2e445d79c');
  assert.equal(section.members[NAME].live_sha256, 'd9aa4f9aeb57bf2b20d2327b1d83a8bd6a051aaa6fb4b08a6fe8d5a3d842ddb0');
  // Accepted is main's bytes; live is the plan's starting bytes, the wallet top-up robot bytes (thirty-third section) carried since.
  assert.equal(section.members[NAME].accepted_sha256, mainBytes(NAME));
  assert.equal(loginOnlyBefore(NAME, mainBytes(NAME)), section.members[NAME].live_sha256);
  assert.equal(top.history[32].members[NAME].accepted_sha256, section.members[NAME].live_sha256);
  for (const later of top.history.slice(33, 40)) assert.equal(later.members?.[NAME], undefined, later.inspect?.run_id);
  // What the inspect read, replayed: against the applied fortieth section, the new bytes are an unlisted_change.
  const live = { [NAME]: section.members[NAME].live_sha256 };
  const candidate = { [NAME]: section.members[NAME].accepted_sha256 };
  const carried = Object.fromEntries(Object.entries(fortieth.members).map(([name, row]) => [name, row.accepted_sha256]));
  const fortiethPlan = { environments: { staging: { function_name: top.function_name, ...fortieth } } };
  const asInspected = evaluateRebuild({ plan: fortiethPlan, environment: 'staging', liveMemberHashes: { ...live, ...carried }, candidateMemberHashes: { ...candidate, ...carried }, liveInventory: {}, candidateInventory: {} });
  assert.equal(asInspected.ok, false);
  assert.deepEqual(asInspected.details.problems.map((p) => [p.code, p.reason, p.name]), [['SOURCE_RECONCILIATION_REQUIRED', 'unlisted_change', NAME]]);
  // The section as committed made the inspected live package READY, not BLOCKED; another live hash is a collision.
  const result = evaluateRebuild({ plan: fortyFirstPlan, environment: 'staging', liveMemberHashes: { ...live, ...carried }, candidateMemberHashes: { ...candidate, ...carried }, liveInventory: {}, candidateInventory: {} });
  assert.equal(result.ok, true, result.message);
  assert.equal(result.details.state, 'READY');
  const drifted = evaluateRebuild({ plan: fortyFirstPlan, environment: 'staging', liveMemberHashes: { [NAME]: 'c'.repeat(64) }, candidateMemberHashes: candidate, liveInventory: {}, candidateInventory: {} });
  assert.equal(drifted.ok, false);
  assert.equal(drifted.code, 'DEPLOYMENT_COLLISION');
  // Another changed member, addition or dependency still blocks.
  const extra = evaluateRebuild({ plan: fortyFirstPlan, environment: 'staging', liveMemberHashes: { ...live, 'check-endorsement.mjs': 'a'.repeat(64) }, candidateMemberHashes: { ...candidate, 'check-endorsement.mjs': 'b'.repeat(64) }, liveInventory: {}, candidateInventory: {} });
  assert.equal(extra.ok, false);
  assert.deepEqual(extra.details.problems.map((p) => p.reason), ['unlisted_change']);
  const extraAdd = evaluateRebuild({ plan: fortyFirstPlan, environment: 'staging', liveMemberHashes: live, candidateMemberHashes: { ...candidate, 'bedrock.mjs': 'a'.repeat(64) }, liveInventory: {}, candidateInventory: {} });
  assert.equal(extraAdd.ok, false);
  assert.deepEqual(extraAdd.details.problems.map((p) => p.reason), ['unlisted_add']);
  const dep = evaluateRebuild({ plan: fortyFirstPlan, environment: 'staging', liveMemberHashes: live, candidateMemberHashes: candidate, liveInventory: { 'node_modules/@smithy/types': '4.17.2' }, candidateInventory: { 'node_modules/@smithy/types': '4.22.0' } });
  assert.equal(dep.ok, false);
  assert.deepEqual(dep.details.problems.map((p) => p.reason), ['unlisted_dependency_change']);
});

test('the staging history keeps the fortieth section (inspect 50559017505, apply 50562823838): the ClaimTitan production-prep fix rebuild (1 changed, 0 added, 0 removed, no dependency change)', () => {
  const raw = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/lambda-rebuild-plan.json'), 'utf8'));
  // The forty-first section (inspect 50629870113) moved the fortieth into history[39] verbatim.
  const staging = raw.environments.staging.history[39];
  const thirtyNinth = raw.environments.staging.history[38];
  const fortiethPlan = { environments: { staging: { function_name: raw.environments.staging.function_name, ...staging } } };
  // Applied 2026-12-20 (run 50562823838, job 156017028933) with the phrase "DEPLOY FULL API PACKAGE TO STAGING". The staging
  // acceptance is the guarded apply and its verification.
  assert.equal(staging.status, 'applied');
  assert.equal(staging.applied.run_id, '50562823838');
  assert.equal(staging.applied.run_url, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/50562823838');
  assert.equal(staging.applied.main_commit, '63560dfa5622f6cf16076e843401a191181c7785');
  assert.equal(staging.applied.approval_phrase, 'DEPLOY FULL API PACKAGE TO STAGING');
  assert.equal(staging.applied.code_sha256_before, staging.inspect.live_code_sha256);
  assert.equal(staging.applied.revision_id_before, staging.inspect.live_revision_id);
  assert.equal(staging.applied.candidate_zip_sha256, staging.inspect.candidate_zip_sha256);
  assert.equal(staging.applied.code_sha256_after, 'GSR7aNAYaOBq1cFKf1f3noVz79jrv1oLIo4nhoBMicI=');
  // The after read and the verify step's RevisionId, not the in-progress one the update returned (0aef19fd...).
  assert.equal(staging.applied.revision_id_after, 'f925d669-b609-41ce-94aa-9d0258c763b5');
  assert.equal(staging.applied.applied_at, '2026-12-20T01:04:58.128Z');
  assert.equal(staging.applied.state, 'VERIFIED');
  assert.deepEqual(staging.applied.smoke, ['/health', '/db-health', '/db-readonly-validate']);
  // A Lambda CodeSha256 is the base64 of the package's SHA-256: the live package is the candidate ZIP.
  assert.equal(Buffer.from(staging.applied.code_sha256_after, 'base64').toString('hex'), staging.applied.candidate_zip_sha256);
  for (const evidence of ['#2638', '#2640', '63560dfa5', '7daf8ff0', '156017028933', '24 of 24', 'github-staging-rebuild-50562823838', '910604f2133032ca395b63e4bbbc23eddb0ba04eb36cd8fd220b81402ff9477e', '0aef19fd-7087-4c7a-b356-daafaed7421b', '58f255f125da2170d839f06580a7afa37ce14a2497fb793a787fe4e440524fec', '6814 members', 'same 55 variable names', 'answered 200 ok for /health, /db-health and /db-readonly-validate', 'Not verified by this record']) {
    assert.ok(staging.applied.notes.includes(evidence), evidence);
  }
  assert.equal(raw.environments.staging.history.length, 42);
  assert.equal(thirtyNinth.inspect.run_id, '50532731043');
  assert.equal(thirtyNinth.applied.run_id, '50534864451');
  assert.equal(staging.inspect.run_id, '50559017505');
  assert.equal(staging.inspect.run_url, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/50559017505');
  assert.equal(staging.inspect.main_commit, '2eaf03d18f0cfbd7833cf88a953a120f480bae66');
  assert.equal(staging.inspect.candidate_zip_sha256, '19247b68d01868e06ad5c14a7f57f79e8573efd8ebbf5a0b228e2786804c89c2');
  assert.equal(staging.inspect.live_member_count, 6814);
  assert.equal(staging.inspect.candidate_member_count, 6814);
  assert.equal(staging.inspect.same, 237);
  assert.equal(staging.inspect.changed, 1);
  assert.equal(staging.inspect.added, 0);
  assert.equal(staging.inspect.removed, 0);
  assert.deepEqual(staging.inspect.dependency_counts, { live: 54, candidate: 54 });
  // The live package is exactly what the thirty-ninth apply left: code and RevisionId both, so nothing moved in between.
  assert.equal(staging.inspect.live_code_sha256, 'QsJsTP+5b4jDhndsNpOGI2PwLQUaXiCRJO7X2r2kvr4=');
  assert.equal(staging.inspect.live_code_sha256, thirtyNinth.applied.code_sha256_after);
  assert.equal(staging.inspect.live_revision_id, '541e9cb9-0a93-4222-a049-f334d22bc3ef');
  assert.equal(staging.inspect.live_revision_id, thirtyNinth.applied.revision_id_after);
  for (const evidence of [
    '#2638', '2eaf03d18', '8 of 8 checks green on 74c775ae', '156005038543', 'inspect 50557117764',
    '"Start the production rollout"', '"Merge 2638 when green"', 'BLOCKED with 1 problem',
    'SOURCE_RECONCILIATION_REQUIRED unlisted_change claimtitan.mjs 7077264f... -> e2be6e80...', 'no DEPLOYMENT_COLLISION',
    'among the 237 same', 'history[38]', '283c9fcbd', 'the thirty-ninth apply\'s code_sha256_after', 'not drift',
    CT_PREP_MANIFEST, 'no configuration, schedule or flag change',
    'answered 200 ok for /health, /db-health and /db-readonly-validate',
    'expected_live_code_sha256 QsJsTP+5b4jDhndsNpOGI2PwLQUaXiCRJO7X2r2kvr4=', 'which the owner has not given for this rebuild yet',
    'The apply has not run yet', 'Planning only until applied', 'Not verified by this record', 'Production does not have these bytes',
  ]) {
    assert.ok(staging.inspect.notes.includes(evidence), evidence);
  }
  const section = staging;
  const NAME = 'claimtitan.mjs';
  assert.deepEqual(Object.keys(section.members), [NAME]);
  assert.deepEqual(section.added, {});
  assert.deepEqual(section.removed, {});
  assert.deepEqual(section.dependencies, { added: {}, removed: {}, changed: {} });
  assert.equal(CT_PREP.deploy_authorized, false);
  assert.equal(section.members[NAME].accepted_sha256, 'e2be6e80023bcec62f28c8cc3892ffcbccb470f3f32a542e346380676c451563');
  assert.equal(section.members[NAME].live_sha256, '7077264fbe51035dcd2fe00c2ae620e83a9e6f1499cf735ee2b76472f428b2e9');
  // Accepted is main's bytes, the fix's; live is the bytes the thirty-ninth section added, the fix's previous accepted bytes.
  // (Main's bytes read before the ClaimTitan notes API plan, 2026-12-20, planning only, which moved claimtitan.mjs on.)
  assert.equal(section.members[NAME].accepted_sha256, ctNotesBefore(NAME, mainBytes(NAME)));
  assert.equal(section.members[NAME].live_sha256, thirtyNinth.added[NAME]);
  assert.equal(ctPrepBefore(NAME, mainBytes(NAME)), section.members[NAME].live_sha256);
  assert.equal(CT_PREP.members[NAME].accepted_sha256, section.members[NAME].accepted_sha256);
  // The overlay row is the fix's, planning only.
  const overlayPlan = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/production-api-overlay-plan.json'), 'utf8'));
  // (Read back through the ClaimTitan notes API plan, 2026-12-20, planning only, which made the row a REPLACE.)
  assert.equal(ctNotesRowPre(overlayPlan.members[NAME]).manifest, CT_PREP_MANIFEST);
  assert.equal(ctNotesRowPre(overlayPlan.members[NAME]).accepted_sha256, ctNotesBefore(NAME, mainBytes(NAME)));
  // What the inspect read, replayed: against the applied thirty-ninth section, which lists claimtitan.mjs only as added at the
  // live bytes, the new bytes are an unlisted_change; the router that section changed is the same on both sides.
  const live = { [NAME]: section.members[NAME].live_sha256 };
  const candidate = { [NAME]: section.members[NAME].accepted_sha256 };
  const carried = Object.fromEntries(Object.entries(thirtyNinth.members).map(([name, row]) => [name, row.accepted_sha256]));
  const thirtyNinthPlan = { environments: { staging: { function_name: raw.environments.staging.function_name, ...thirtyNinth } } };
  const asInspected = evaluateRebuild({ plan: thirtyNinthPlan, environment: 'staging', liveMemberHashes: { ...live, ...carried }, candidateMemberHashes: { ...candidate, ...carried }, liveInventory: {}, candidateInventory: {} });
  assert.equal(asInspected.ok, false);
  assert.deepEqual(asInspected.details.problems.map((p) => [p.code, p.reason, p.name]), [['SOURCE_RECONCILIATION_REQUIRED', 'unlisted_change', NAME]]);
  assert.equal(asInspected.details.problems[0].live_sha256, live[NAME]);
  assert.equal(asInspected.details.problems[0].candidate_sha256, candidate[NAME]);
  // The section as committed made the inspected live package READY, not BLOCKED; another live hash is a collision.
  const result = evaluateRebuild({ plan: fortiethPlan, environment: 'staging', liveMemberHashes: { ...live, ...carried }, candidateMemberHashes: { ...candidate, ...carried }, liveInventory: {}, candidateInventory: {} });
  assert.equal(result.ok, true, result.message);
  assert.equal(result.details.state, 'READY');
  const drifted = evaluateRebuild({ plan: fortiethPlan, environment: 'staging', liveMemberHashes: { [NAME]: 'c'.repeat(64) }, candidateMemberHashes: candidate, liveInventory: {}, candidateInventory: {} });
  assert.equal(drifted.ok, false);
  assert.equal(drifted.code, 'DEPLOYMENT_COLLISION');
  // Another changed member, addition or dependency still blocks.
  const extra = evaluateRebuild({ plan: fortiethPlan, environment: 'staging', liveMemberHashes: { ...live, 'check-endorsement.mjs': 'a'.repeat(64) }, candidateMemberHashes: { ...candidate, 'check-endorsement.mjs': 'b'.repeat(64) }, liveInventory: {}, candidateInventory: {} });
  assert.equal(extra.ok, false);
  assert.equal(extra.code, 'SOURCE_RECONCILIATION_REQUIRED');
  assert.deepEqual(extra.details.problems.map((p) => p.reason), ['unlisted_change']);
  const extraAdd = evaluateRebuild({ plan: fortiethPlan, environment: 'staging', liveMemberHashes: live, candidateMemberHashes: { ...candidate, 'bedrock.mjs': 'a'.repeat(64) }, liveInventory: {}, candidateInventory: {} });
  assert.equal(extraAdd.ok, false);
  assert.deepEqual(extraAdd.details.problems.map((p) => p.reason), ['unlisted_add']);
  const dep = evaluateRebuild({ plan: fortiethPlan, environment: 'staging', liveMemberHashes: live, candidateMemberHashes: candidate, liveInventory: { 'node_modules/@smithy/types': '4.17.2' }, candidateInventory: { 'node_modules/@smithy/types': '4.22.0' } });
  assert.equal(dep.ok, false);
  assert.deepEqual(dep.details.problems.map((p) => p.reason), ['unlisted_dependency_change']);
});

test('the staging history keeps the thirty-ninth section (inspect 50532731043, apply 50534864451): the ClaimTitan connection API rebuild (1 changed, 1 added, 0 removed, no dependency change)', () => {
  const raw = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/lambda-rebuild-plan.json'), 'utf8'));
  // The fortieth section (inspect 50559017505) moved the thirty-ninth into history[38] verbatim.
  const staging = raw.environments.staging.history[38];
  const thirtyEighth = raw.environments.staging.history[37];
  const thirtyThird = raw.environments.staging.history[32];
  const thirtyNinthPlan = { environments: { staging: { function_name: raw.environments.staging.function_name, ...staging } } };
  // Applied 2026-12-19 (run 50534864451, job 155929357211) with the phrase "DEPLOY FULL API PACKAGE TO STAGING". The staging
  // acceptance is the guarded apply and its verification.
  assert.equal(staging.status, 'applied');
  assert.equal(staging.applied.run_id, '50534864451');
  assert.equal(staging.applied.run_url, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/50534864451');
  assert.equal(staging.applied.main_commit, '283c9fcbde0b6fa511b22297014f0bf691ff0857');
  assert.equal(staging.applied.approval_phrase, 'DEPLOY FULL API PACKAGE TO STAGING');
  assert.equal(staging.applied.code_sha256_before, staging.inspect.live_code_sha256);
  assert.equal(staging.applied.revision_id_before, staging.inspect.live_revision_id);
  assert.equal(staging.applied.candidate_zip_sha256, staging.inspect.candidate_zip_sha256);
  assert.equal(staging.applied.code_sha256_after, 'QsJsTP+5b4jDhndsNpOGI2PwLQUaXiCRJO7X2r2kvr4=');
  // The after read and the verify step's RevisionId, not the in-progress one the update returned (4cfb682c...).
  assert.equal(staging.applied.revision_id_after, '541e9cb9-0a93-4222-a049-f334d22bc3ef');
  assert.equal(staging.applied.applied_at, '2026-12-19T20:18:22.875Z');
  assert.equal(staging.applied.state, 'VERIFIED');
  assert.deepEqual(staging.applied.smoke, ['/health', '/db-health', '/db-readonly-validate']);
  // A Lambda CodeSha256 is the base64 of the package's SHA-256: the live package is the candidate ZIP.
  assert.equal(Buffer.from(staging.applied.code_sha256_after, 'base64').toString('hex'), staging.applied.candidate_zip_sha256);
  for (const evidence of ['#2631', '#2633', '283c9fcbd', '168a7bd0', '155929357211', '24 of 24', 'github-staging-rebuild-50534864451', 'e95849f06a5028529906a33e771a7e476e9e533598fa0113494f9f190b09efad', '4cfb682c-e075-4d80-90a2-1ac759fa599c', '58f255f125da2170d839f06580a7afa37ce14a2497fb793a787fe4e440524fec', '6814 members', 'same 55 variable names', 'answered 200 ok for /health, /db-health and /db-readonly-validate', 'Not verified by this record']) {
    assert.ok(staging.applied.notes.includes(evidence), evidence);
  }
  assert.equal(raw.environments.staging.history.length, 42);
  assert.equal(thirtyEighth.inspect.run_id, '50488219426');
  assert.equal(thirtyEighth.applied.run_id, '50491913609');
  assert.equal(thirtyThird.inspect.run_id, '50151636919');
  assert.equal(staging.inspect.run_id, '50532731043');
  assert.equal(staging.inspect.run_url, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/50532731043');
  assert.equal(staging.inspect.main_commit, '1801b70a5700c081165a5d2edf5ceee74b17a664');
  assert.equal(staging.inspect.candidate_zip_sha256, '42c26c4cffb96f88c386776c3693862363f02d051a5e209124eed7dabda4bebe');
  assert.equal(staging.inspect.live_member_count, 6813);
  assert.equal(staging.inspect.candidate_member_count, 6814);
  assert.equal(staging.inspect.same, 236);
  assert.equal(staging.inspect.changed, 1);
  assert.equal(staging.inspect.added, 1);
  assert.equal(staging.inspect.removed, 0);
  assert.deepEqual(staging.inspect.dependency_counts, { live: 54, candidate: 54 });
  // The live package is exactly what the thirty-eighth apply left: code and RevisionId both, so nothing moved in between.
  assert.equal(staging.inspect.live_code_sha256, 'unEElBXFmxNuoSm7deK1YQlm18AUln82z1SJvd0f0i4=');
  assert.equal(staging.inspect.live_code_sha256, thirtyEighth.applied.code_sha256_after);
  assert.equal(staging.inspect.live_revision_id, 'dfcfbde5-e631-41ad-af4c-90cb59ecddfd');
  assert.equal(staging.inspect.live_revision_id, thirtyEighth.applied.revision_id_after);
  for (const evidence of [
    '#2631', '4d894956c', '8 of 8 checks green on 388e0db2', '#2632', '1801b70a5', '155922693182',
    '"start the ClaimTitan API routes PR"', 'BLOCKED with 2 problems',
    'SOURCE_RECONCILIATION_REQUIRED unlisted_change app-services.mjs f8f34cfe... -> 50d3b0c7...',
    'unlisted_add claimtitan.mjs 7077264f...', 'no DEPLOYMENT_COLLISION',
    'among the 236 same', 'history[37]', '130d102d5', 'the thirty-eighth apply\'s code_sha256_after', 'not drift',
    CLAIMTITAN_MANIFEST, 'SQL prerequisite met', 'no configuration, schedule or flag change',
    'answered 200 ok for /health, /db-health and /db-readonly-validate',
    'expected_live_code_sha256 unEElBXFmxNuoSm7deK1YQlm18AUln82z1SJvd0f0i4=', 'which the owner has not given for this rebuild yet',
    'The apply has not run yet', 'Planning only until applied', 'Not verified by this record', 'Production does not have these bytes',
  ]) {
    assert.ok(staging.inspect.notes.includes(evidence), evidence);
  }
  const section = staging;
  const ROUTER = 'app-services.mjs';
  const ADD = 'claimtitan.mjs';
  assert.deepEqual(Object.keys(section.members), [ROUTER]);
  assert.deepEqual(Object.keys(section.added), [ADD]);
  assert.deepEqual(section.removed, {});
  assert.deepEqual(section.dependencies, { added: {}, removed: {}, changed: {} });
  assert.equal(CLAIMTITAN.deploy_authorized, false);
  assert.equal(section.members[ROUTER].accepted_sha256, '50d3b0c7cee3f5a5e2d100e67e1dbcf9d748462cce80d1eb0b03d20a5c2d3f44');
  assert.equal(section.members[ROUTER].live_sha256, 'f8f34cfe662f35dde6666803b3f4c4374551fd60b737c48fd5178ba620b16c6e');
  assert.equal(section.added[ADD], '7077264fbe51035dcd2fe00c2ae620e83a9e6f1499cf735ee2b76472f428b2e9');
  // Accepted is main's bytes. The router's live bytes are main's before the ClaimTitan plan (read back through its manifest),
  // the bytes the thirty-third section (the wallet top-up robot rebuild) accepted; the ADD did not exist before.
  assert.equal(section.members[ROUTER].accepted_sha256, mainBytes(ROUTER));
  // (The ADD's bytes as they stood before the ClaimTitan production-prep fix, which came later and no section lists yet.)
  assert.equal(section.added[ADD], ctPrepBefore(ADD, mainBytes(ADD)));
  assert.equal(claimTitanBefore(ROUTER, mainBytes(ROUTER)), section.members[ROUTER].live_sha256);
  assert.equal(claimTitanBefore(ADD, mainBytes(ADD)), null);
  assert.equal(thirtyThird.members[ROUTER].accepted_sha256, section.members[ROUTER].live_sha256);
  assert.equal(CLAIMTITAN.members[ROUTER].live_sha256, section.members[ROUTER].live_sha256);
  assert.equal(CLAIMTITAN.members[ROUTER].accepted_sha256, section.members[ROUTER].accepted_sha256);
  assert.equal(CLAIMTITAN.members[ADD].accepted_sha256, section.added[ADD]);
  // The overlay rows are the ClaimTitan plan's, planning only.
  const overlayPlan = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/production-api-overlay-plan.json'), 'utf8'));
  for (const NAME of [ROUTER, ADD]) {
    // (Read back through the ClaimTitan production-prep fix, which came later.)
    assert.equal(ctPrepRowPre(overlayPlan.members[NAME]).manifest, CLAIMTITAN_MANIFEST, NAME);
    assert.equal(ctPrepRowPre(overlayPlan.members[NAME]).accepted_sha256, ctPrepBefore(NAME, mainBytes(NAME)), NAME);
  }
  // (Read before the twenty-fourth production rebuild record, 2026-12-20, which moved the row on to expect the applied bytes: rebuild24RecordRowPre.)
  assert.equal(rebuild24RecordRowPre(overlayPlan.members[ROUTER]).expected_live_sha256, section.members[ROUTER].live_sha256);
  // No other rebuild section, in either environment, lists the new bytes or the new file.
  // The fortieth staging section (inspect 50559017505) lists claimtitan.mjs only as moving on from these bytes.
  // The twenty-fourth production section (inspect 50564950840, staging acceptance the fortieth staging apply) lists the same
  // router row and claimtitan.mjs as added at the production-prep fix's bytes.
  // (history[23] since the twenty-fifth production section, inspect 50636331779.)
  assert.equal(raw.environments.production.history[23].inspect.run_id, '50564950840');
  assert.deepEqual(raw.environments.production.history[23].members[ROUTER], section.members[ROUTER]);
  // (The fortieth staging section, history[39] since the forty-first moved it there.)
  assert.equal(raw.environments.production.history[23].added[ADD], raw.environments.staging.history[39].members[ADD].accepted_sha256);
  // (The twenty-fifth production section is history[24] since the twenty-sixth, inspect 50703045307, which moves claimtitan.mjs
  // on from the production-prep fix's bytes for the check-update notes and does not list the router.)
  assert.equal(raw.environments.production.inspect.run_id, '50703045307');
  assert.equal(raw.environments.production.members[ROUTER], undefined);
  assert.equal(raw.environments.production.members[ADD].live_sha256, raw.environments.production.history[23].added[ADD]);
  for (const other of [...raw.environments.staging.history.slice(0, 38), ...raw.environments.production.history.slice(0, 23), raw.environments.production.history[24]]) {
    assert.notEqual(other.members?.[ROUTER]?.accepted_sha256, mainBytes(ROUTER), other.inspect?.run_id);
    for (const where of ['members', 'added', 'removed']) assert.equal(other[where]?.[ADD], undefined, `${where} ${other.inspect?.run_id}`);
  }
  assert.equal(raw.environments.staging.history[39].members[ROUTER], undefined);
  assert.equal(raw.environments.staging.history[39].members[ADD].live_sha256, section.added[ADD]);
  // What the inspect read, replayed: against the applied thirty-eighth section, which lists neither file, the router is an
  // unlisted_change and claimtitan.mjs an unlisted_add; the files that section listed are the same on both sides.
  const live = { [ROUTER]: section.members[ROUTER].live_sha256 };
  const candidate = { [ROUTER]: section.members[ROUTER].accepted_sha256, [ADD]: section.added[ADD] };
  const carried = {
    ...Object.fromEntries(Object.entries(thirtyEighth.members).map(([name, row]) => [name, row.accepted_sha256])),
    ...thirtyEighth.added,
  };
  const thirtyEighthPlan = { environments: { staging: { function_name: raw.environments.staging.function_name, ...thirtyEighth } } };
  const asInspected = evaluateRebuild({ plan: thirtyEighthPlan, environment: 'staging', liveMemberHashes: { ...live, ...carried }, candidateMemberHashes: { ...candidate, ...carried }, liveInventory: {}, candidateInventory: {} });
  assert.equal(asInspected.ok, false);
  assert.deepEqual(asInspected.details.problems.map((p) => [p.code, p.reason, p.name]).sort(), [['SOURCE_RECONCILIATION_REQUIRED', 'unlisted_add', ADD], ['SOURCE_RECONCILIATION_REQUIRED', 'unlisted_change', ROUTER]]);
  for (const problem of asInspected.details.problems) {
    assert.equal(problem.candidate_sha256, candidate[problem.name]);
    if (problem.reason === 'unlisted_change') assert.equal(problem.live_sha256, live[problem.name]);
  }
  // The section as committed makes the inspected live package READY, not BLOCKED; another live hash is a collision.
  const result = evaluateRebuild({ plan: thirtyNinthPlan, environment: 'staging', liveMemberHashes: { ...live, ...carried }, candidateMemberHashes: { ...candidate, ...carried }, liveInventory: {}, candidateInventory: {} });
  assert.equal(result.ok, true, result.message);
  assert.equal(result.details.state, 'READY');
  const drifted = evaluateRebuild({ plan: thirtyNinthPlan, environment: 'staging', liveMemberHashes: { ...live, [ROUTER]: 'c'.repeat(64) }, candidateMemberHashes: candidate, liveInventory: {}, candidateInventory: {} });
  assert.equal(drifted.ok, false);
  assert.equal(drifted.code, 'DEPLOYMENT_COLLISION');
  // A claimtitan.mjs already live with other bytes is not an addition this section accepts.
  const liveAdd = evaluateRebuild({ plan: thirtyNinthPlan, environment: 'staging', liveMemberHashes: { ...live, [ADD]: 'd'.repeat(64) }, candidateMemberHashes: candidate, liveInventory: {}, candidateInventory: {} });
  assert.equal(liveAdd.ok, false);
  // Another changed member, addition or dependency still blocks.
  const extra = evaluateRebuild({ plan: thirtyNinthPlan, environment: 'staging', liveMemberHashes: { ...live, 'check-endorsement.mjs': 'a'.repeat(64) }, candidateMemberHashes: { ...candidate, 'check-endorsement.mjs': 'b'.repeat(64) }, liveInventory: {}, candidateInventory: {} });
  assert.equal(extra.ok, false);
  assert.equal(extra.code, 'SOURCE_RECONCILIATION_REQUIRED');
  assert.deepEqual(extra.details.problems.map((p) => p.reason), ['unlisted_change']);
  const extraAdd = evaluateRebuild({ plan: thirtyNinthPlan, environment: 'staging', liveMemberHashes: live, candidateMemberHashes: { ...candidate, 'bedrock.mjs': 'a'.repeat(64) }, liveInventory: {}, candidateInventory: {} });
  assert.equal(extraAdd.ok, false);
  assert.deepEqual(extraAdd.details.problems.map((p) => p.reason), ['unlisted_add']);
  const dep = evaluateRebuild({ plan: thirtyNinthPlan, environment: 'staging', liveMemberHashes: live, candidateMemberHashes: candidate, liveInventory: { 'node_modules/@smithy/types': '4.17.2' }, candidateInventory: { 'node_modules/@smithy/types': '4.22.0' } });
  assert.equal(dep.ok, false);
  assert.deepEqual(dep.details.problems.map((p) => p.reason), ['unlisted_dependency_change']);
});

test('the staging history keeps the thirty-eighth section (inspect 50488219426, apply 50491913609): the pull early two business days rebuild (2 changed, 0 added, 0 removed, no dependency change)', () => {
  const raw = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/lambda-rebuild-plan.json'), 'utf8'));
  // The thirty-ninth section (inspect 50532731043) moved the thirty-eighth into history[37] verbatim.
  const staging = raw.environments.staging.history[37];
  const thirtySeventh = raw.environments.staging.history[36];
  const thirtyThird = raw.environments.staging.history[32];
  const thirtyEighthPlan = { environments: { staging: { function_name: raw.environments.staging.function_name, ...staging } } };
  // Applied 2026-12-19 (run 50491913609, job 155796181395) with the phrase "DEPLOY FULL API PACKAGE TO STAGING". The staging
  // acceptance is the guarded apply and its verification.
  assert.equal(staging.status, 'applied');
  assert.equal(staging.applied.run_id, '50491913609');
  assert.equal(staging.applied.run_url, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/50491913609');
  assert.equal(staging.applied.main_commit, '130d102d58d5e06d83661ecce03605fffd851742');
  assert.equal(staging.applied.approval_phrase, 'DEPLOY FULL API PACKAGE TO STAGING');
  assert.equal(staging.applied.code_sha256_before, staging.inspect.live_code_sha256);
  assert.equal(staging.applied.revision_id_before, staging.inspect.live_revision_id);
  assert.equal(staging.applied.candidate_zip_sha256, staging.inspect.candidate_zip_sha256);
  assert.equal(staging.applied.code_sha256_after, 'unEElBXFmxNuoSm7deK1YQlm18AUln82z1SJvd0f0i4=');
  // The after read and the verify step's RevisionId, not the in-progress one the update returned (1103cbf1...).
  assert.equal(staging.applied.revision_id_after, 'dfcfbde5-e631-41ad-af4c-90cb59ecddfd');
  assert.equal(staging.applied.applied_at, '2026-12-19T13:16:22.541Z');
  assert.equal(staging.applied.state, 'VERIFIED');
  assert.deepEqual(staging.applied.smoke, ['/health', '/db-health', '/db-readonly-validate']);
  // A Lambda CodeSha256 is the base64 of the package's SHA-256: the live package is the candidate ZIP.
  assert.equal(Buffer.from(staging.applied.code_sha256_after, 'base64').toString('hex'), staging.applied.candidate_zip_sha256);
  for (const evidence of ['#2610', '#2612', '130d102d5', 'c404827c', '155796181395', '24 of 24', 'github-staging-rebuild-50491913609', '79d247ce10045b7753daa937966dbf29d9cb118ed36bd76cb6de6738a35edae7', '1103cbf1-2704-481c-a89e-6a26cadf6da9', '58f255f125da2170d839f06580a7afa37ce14a2497fb793a787fe4e440524fec', '6813 members', 'same 55 variable names', 'answered 200 ok for /health, /db-health and /db-readonly-validate', 'Not verified by this record']) {
    assert.ok(staging.applied.notes.includes(evidence), evidence);
  }
  assert.equal(raw.environments.staging.history.length, 42);
  assert.equal(thirtySeventh.inspect.run_id, '50437105122');
  assert.equal(thirtySeventh.applied.run_id, '50439148394');
  assert.equal(thirtyThird.inspect.run_id, '50151636919');
  assert.equal(staging.inspect.run_id, '50488219426');
  assert.equal(staging.inspect.run_url, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/50488219426');
  assert.equal(staging.inspect.main_commit, 'e6d129f64aee729a10fcfa06ad59537bbe0c931a');
  assert.equal(staging.inspect.candidate_zip_sha256, 'ba71049415c59b136ea129bb75e2b5610966d7c014967f36cf5489bddd1fd22e');
  assert.equal(staging.inspect.live_member_count, 6813);
  assert.equal(staging.inspect.candidate_member_count, 6813);
  assert.equal(staging.inspect.same, 235);
  assert.equal(staging.inspect.changed, 2);
  assert.equal(staging.inspect.added, 0);
  assert.equal(staging.inspect.removed, 0);
  assert.deepEqual(staging.inspect.dependency_counts, { live: 54, candidate: 54 });
  // The live package is exactly what the thirty-seventh apply left: code and RevisionId both, so nothing moved in between.
  assert.equal(staging.inspect.live_code_sha256, 'w/el2mJAv26yoGvZFDfdIHCEp8VyfSvZ5tt6WQr+Kso=');
  assert.equal(staging.inspect.live_code_sha256, thirtySeventh.applied.code_sha256_after);
  assert.equal(staging.inspect.live_revision_id, '93334230-ae0e-4d91-a62d-32479f1b91db');
  assert.equal(staging.inspect.live_revision_id, thirtySeventh.applied.revision_id_after);
  for (const evidence of [
    '#2610', 'e6d129f64', '8 of 8 checks green on e687e6d2', '155784888649',
    '"Merge PR 2610 and deploy to staging"', 'BLOCKED with 2 problems',
    'SOURCE_RECONCILIATION_REQUIRED unlisted_change wallet-topup-plan.mjs 93fd64b6... -> 764b5bd5...',
    'unlisted_change wallet-topup.mjs f2188852... -> fb71cf64...', 'no DEPLOYMENT_COLLISION',
    'among the 235 same', 'history[36]', 'fc6dc7716', 'the thirty-seventh apply\'s code_sha256_after', 'not drift',
    PULL_WAIT_MANIFEST, 'No SQL prerequisite', 'no configuration, schedule or flag change',
    'answered 200 ok for /health, /db-health and /db-readonly-validate',
    'expected_live_code_sha256 w/el2mJAv26yoGvZFDfdIHCEp8VyfSvZ5tt6WQr+Kso=', 'which the owner has not given for this rebuild yet',
    'The apply has not run yet', 'Planning only until applied', 'Not verified by this record', 'Production does not have these bytes',
  ]) {
    assert.ok(staging.inspect.notes.includes(evidence), evidence);
  }
  const section = staging;
  const PLAN = 'wallet-topup-plan.mjs';
  const ROBOT = 'wallet-topup.mjs';
  assert.deepEqual(Object.keys(section.members), [PLAN, ROBOT]);
  assert.deepEqual(section.added, {});
  assert.deepEqual(section.removed, {});
  assert.deepEqual(section.dependencies, { added: {}, removed: {}, changed: {} });
  assert.equal(PULL_WAIT.deploy_authorized, false);
  assert.equal(section.members[PLAN].accepted_sha256, '764b5bd5c06a3fc127570ca4683dc9c8fc996852492749e238b1c17ab55891da');
  assert.equal(section.members[PLAN].live_sha256, '93fd64b692fef38f27cc22c29162f1273307ab54481d0be1c84f4a01da72db6e');
  assert.equal(section.members[ROBOT].accepted_sha256, 'fb71cf642cf78391b9dee13bf1eada1e0888d6ce6035689b953a093321065518');
  assert.equal(section.members[ROBOT].live_sha256, 'f218885220183c55df01180f4d308d427e06a208f6afd7da67e57c4a47655668');
  const overlayPlan = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/production-api-overlay-plan.json'), 'utf8'));
  for (const NAME of [PLAN, ROBOT]) {
    const member = section.members[NAME];
    // Accepted is main's bytes; live is main's bytes before the plan (read back through its manifest), the bytes the
    // thirty-third section (the wallet top-up robot rebuild) added.
    assert.equal(member.accepted_sha256, mainBytes(NAME), NAME);
    assert.equal(pullWaitBefore(NAME, mainBytes(NAME)), member.live_sha256, NAME);
    assert.equal(PULL_WAIT.members[NAME].live_sha256, member.live_sha256, NAME);
    assert.equal(PULL_WAIT.members[NAME].accepted_sha256, member.accepted_sha256, NAME);
    assert.equal(thirtyThird.added[NAME], member.live_sha256, NAME);
    assert.ok(staging.inspect.notes.includes(`${NAME} ${member.live_sha256.slice(0, 8)}... -> ${member.accepted_sha256.slice(0, 8)}...`), NAME);
    // Not an overlay member, and no other rebuild section, in either environment, lists the new bytes, apart from the
    // twenty-third production section (inspect 50495398763, which names this apply as its staging acceptance), which lists
    // the same row.
    assert.equal(overlayPlan.members[NAME], undefined, NAME);
    // (history[22] since the twenty-fourth production section, inspect 50564950840.)
    assert.equal(raw.environments.production.history[22].inspect.run_id, '50495398763');
    assert.deepEqual(raw.environments.production.history[22].members[NAME], member, NAME);
    for (const other of [...raw.environments.staging.history.slice(0, 37), raw.environments.staging, ...raw.environments.production.history.slice(0, 22), raw.environments.production]) {
      assert.notEqual(other.members?.[NAME]?.accepted_sha256, member.accepted_sha256, `${NAME} ${other.inspect?.run_id}`);
      assert.notEqual(other.added?.[NAME], member.accepted_sha256, `${NAME} ${other.inspect?.run_id}`);
    }
  }
  // What the inspect read, replayed: against the applied thirty-seventh section, which lists neither file, both changes are
  // unlisted_change; the files that section listed are the same on both sides.
  const live = { [PLAN]: section.members[PLAN].live_sha256, [ROBOT]: section.members[ROBOT].live_sha256 };
  const candidate = { [PLAN]: section.members[PLAN].accepted_sha256, [ROBOT]: section.members[ROBOT].accepted_sha256 };
  const carried = {
    ...Object.fromEntries(Object.entries(thirtySeventh.members).map(([name, row]) => [name, row.accepted_sha256])),
    ...thirtySeventh.added,
  };
  const thirtySeventhPlan = { environments: { staging: { function_name: raw.environments.staging.function_name, ...thirtySeventh } } };
  const asInspected = evaluateRebuild({ plan: thirtySeventhPlan, environment: 'staging', liveMemberHashes: { ...live, ...carried }, candidateMemberHashes: { ...candidate, ...carried }, liveInventory: {}, candidateInventory: {} });
  assert.equal(asInspected.ok, false);
  assert.deepEqual(asInspected.details.problems.map((p) => [p.code, p.reason, p.name]).sort(), [['SOURCE_RECONCILIATION_REQUIRED', 'unlisted_change', PLAN], ['SOURCE_RECONCILIATION_REQUIRED', 'unlisted_change', ROBOT]]);
  for (const problem of asInspected.details.problems) {
    assert.equal(problem.live_sha256, live[problem.name]);
    assert.equal(problem.candidate_sha256, candidate[problem.name]);
  }
  // The plan as committed makes the inspected live package READY, not BLOCKED; another live hash is a collision.
  const result = evaluateRebuild({ plan: thirtyEighthPlan, environment: 'staging', liveMemberHashes: { ...live, ...carried }, candidateMemberHashes: { ...candidate, ...carried }, liveInventory: {}, candidateInventory: {} });
  assert.equal(result.ok, true, result.message);
  assert.equal(result.details.state, 'READY');
  const drifted = evaluateRebuild({ plan: thirtyEighthPlan, environment: 'staging', liveMemberHashes: { ...live, [ROBOT]: 'c'.repeat(64) }, candidateMemberHashes: candidate, liveInventory: {}, candidateInventory: {} });
  assert.equal(drifted.ok, false);
  assert.equal(drifted.code, 'DEPLOYMENT_COLLISION');
  // Another changed member, addition or dependency still blocks.
  const extra = evaluateRebuild({ plan: thirtyEighthPlan, environment: 'staging', liveMemberHashes: { ...live, 'check-endorsement.mjs': 'a'.repeat(64) }, candidateMemberHashes: { ...candidate, 'check-endorsement.mjs': 'b'.repeat(64) }, liveInventory: {}, candidateInventory: {} });
  assert.equal(extra.ok, false);
  assert.equal(extra.code, 'SOURCE_RECONCILIATION_REQUIRED');
  assert.deepEqual(extra.details.problems.map((p) => p.reason), ['unlisted_change']);
  const extraAdd = evaluateRebuild({ plan: thirtyEighthPlan, environment: 'staging', liveMemberHashes: live, candidateMemberHashes: { ...candidate, 'bedrock.mjs': 'a'.repeat(64) }, liveInventory: {}, candidateInventory: {} });
  assert.equal(extraAdd.ok, false);
  assert.deepEqual(extraAdd.details.problems.map((p) => p.reason), ['unlisted_add']);
  const dep = evaluateRebuild({ plan: thirtyEighthPlan, environment: 'staging', liveMemberHashes: live, candidateMemberHashes: candidate, liveInventory: { 'node_modules/@smithy/types': '4.17.2' }, candidateInventory: { 'node_modules/@smithy/types': '4.22.0' } });
  assert.equal(dep.ok, false);
  assert.deepEqual(dep.details.problems.map((p) => p.reason), ['unlisted_dependency_change']);
});

test('the staging history keeps the thirty-seventh section (inspect 50437105122, apply 50439148394): the partner saved Moov account and Procore side panel rebuild (2 changed, 0 added, 0 removed, no dependency change)', () => {
  const raw = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/lambda-rebuild-plan.json'), 'utf8'));
  // The thirty-eighth section (inspect 50488219426) moved the thirty-seventh into history[36] verbatim.
  const staging = raw.environments.staging.history[36];
  const thirtySixth = raw.environments.staging.history[35];
  const thirtySecond = raw.environments.staging.history[31];
  const thirtyFirst = raw.environments.staging.history[30];
  const thirtySeventhPlan = { environments: { staging: { function_name: raw.environments.staging.function_name, ...staging } } };
  // Applied 2026-12-19 (run 50439148394, job 155630962313) with the phrase "DEPLOY FULL API PACKAGE TO STAGING". The staging
  // acceptance is the guarded apply and its verification.
  assert.equal(staging.status, 'applied');
  assert.equal(staging.applied.run_id, '50439148394');
  assert.equal(staging.applied.run_url, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/50439148394');
  assert.equal(staging.applied.main_commit, 'fc6dc7716a5bf01fc600b93c1f31b21df812f1cc');
  assert.equal(staging.applied.approval_phrase, 'DEPLOY FULL API PACKAGE TO STAGING');
  assert.equal(staging.applied.code_sha256_before, staging.inspect.live_code_sha256);
  assert.equal(staging.applied.revision_id_before, staging.inspect.live_revision_id);
  assert.equal(staging.applied.candidate_zip_sha256, staging.inspect.candidate_zip_sha256);
  assert.equal(staging.applied.code_sha256_after, 'w/el2mJAv26yoGvZFDfdIHCEp8VyfSvZ5tt6WQr+Kso=');
  // The after read and the verify step's RevisionId, not the in-progress one the update returned (e174d3dd...).
  assert.equal(staging.applied.revision_id_after, '93334230-ae0e-4d91-a62d-32479f1b91db');
  assert.equal(staging.applied.applied_at, '2026-12-19T03:43:19.016Z');
  assert.equal(staging.applied.state, 'VERIFIED');
  assert.deepEqual(staging.applied.smoke, ['/health', '/db-health', '/db-readonly-validate']);
  // A Lambda CodeSha256 is the base64 of the package's SHA-256: the live package is the candidate ZIP.
  assert.equal(Buffer.from(staging.applied.code_sha256_after, 'base64').toString('hex'), staging.applied.candidate_zip_sha256);
  for (const evidence of ['#2604', '#2552', '#2606', 'fc6dc7716', '718dae60', '155630962313', '24 of 24', 'github-staging-rebuild-50439148394', '6e4550e719fa75faaf1ab5354c11939ea124b1799125388c72971867fc88058a', 'e174d3dd-4346-45f5-9a87-e74f811a39c3', '58f255f125da2170d839f06580a7afa37ce14a2497fb793a787fe4e440524fec', '6813 members', 'same 55 variable names', 'answered 200 ok for /health, /db-health and /db-readonly-validate', 'Not verified by this record']) {
    assert.ok(staging.applied.notes.includes(evidence), evidence);
  }
  assert.equal(raw.environments.staging.history.length, 42);
  assert.equal(thirtySixth.inspect.run_id, '50398897473');
  assert.equal(thirtySixth.applied.run_id, '50402094483');
  assert.equal(thirtySecond.inspect.run_id, '50114434679');
  assert.equal(thirtyFirst.inspect.run_id, '50069763626');
  assert.equal(staging.inspect.run_id, '50437105122');
  assert.equal(staging.inspect.run_url, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/50437105122');
  assert.equal(staging.inspect.main_commit, 'd7c92b1b20c61003633f6fe568ced721e0d55da1');
  assert.equal(staging.inspect.candidate_zip_sha256, 'c3f7a5da6240bf6eb2a06bd91437dd207084a7c5727d2bd9e6db7a590afe2aca');
  assert.equal(staging.inspect.live_member_count, 6813);
  assert.equal(staging.inspect.candidate_member_count, 6813);
  assert.equal(staging.inspect.same, 235);
  assert.equal(staging.inspect.changed, 2);
  assert.equal(staging.inspect.added, 0);
  assert.equal(staging.inspect.removed, 0);
  assert.deepEqual(staging.inspect.dependency_counts, { live: 54, candidate: 54 });
  // The live package is exactly what the thirty-sixth apply left: code and RevisionId both, so nothing moved in between.
  assert.equal(staging.inspect.live_code_sha256, 'x+Rk2J1Nq+XAa0pe+uk3WjMZp91rIqQ94QEhpr7LgJw=');
  assert.equal(staging.inspect.live_code_sha256, thirtySixth.applied.code_sha256_after);
  assert.equal(staging.inspect.live_revision_id, 'a0cb8238-362f-42cd-ac72-23ffdb8000dd');
  assert.equal(staging.inspect.live_revision_id, thirtySixth.applied.revision_id_after);
  for (const evidence of [
    '#2604', '#2552', 'd7c92b1b2', 'f763cd020', '8 of 8 checks green on d9b7bf23', '"Create the fix"',
    '"Merge PR 2604 when green and deploy to staging"', '"Yes"', 'BLOCKED with 2 problems',
    'SOURCE_RECONCILIATION_REQUIRED unlisted_change procore.mjs 334ac722... -> eaa3b6b8...',
    'unlisted_change providers/production/moov-send.mjs b2fb86e4... -> 9eb3eb1b...', 'no DEPLOYMENT_COLLISION',
    'among the 235 same', 'history[35]', '703a9f538', 'the thirty-sixth apply\'s code_sha256_after', 'not drift',
    PROCORE_PANEL_MANIFEST, PARTNER_SAVED_MANIFEST, 'No SQL prerequisite', 'no configuration, schedule or flag change',
    'answered 200 ok for /health, /db-health and /db-readonly-validate',
    'expected_live_code_sha256 x+Rk2J1Nq+XAa0pe+uk3WjMZp91rIqQ94QEhpr7LgJw=', 'which the owner has not given for this rebuild yet',
    'The apply has not run yet', 'Planning only until applied', 'Not verified by this record', 'Production does not have these bytes',
  ]) {
    assert.ok(staging.inspect.notes.includes(evidence), evidence);
  }
  const section = staging;
  const PANEL = 'procore.mjs';
  const SEND = 'providers/production/moov-send.mjs';
  assert.deepEqual(Object.keys(section.members), [PANEL, SEND]);
  assert.deepEqual(section.added, {});
  assert.deepEqual(section.removed, {});
  assert.deepEqual(section.dependencies, { added: {}, removed: {}, changed: {} });
  assert.equal(PROCORE_PANEL.deploy_authorized, false);
  assert.equal(PARTNER_SAVED.deploy_authorized, false);
  // Accepted is main's bytes; live is main's bytes before each plan (read back through its manifest) and the bytes the
  // overlay REPLACE row expects live.
  assert.equal(section.members[PANEL].accepted_sha256, 'eaa3b6b83f685990cdbb14222c4b4c465bf60fdd69a6f15af430e57ce2fce848');
  assert.equal(section.members[PANEL].live_sha256, '334ac722b9fda207d008c0ec73c79e860a23272c27a863c488e84918db35fb40');
  assert.equal(section.members[SEND].accepted_sha256, '9eb3eb1b4bfef90c289f98846f3a04ce34786951126c62a5b71fb61218a1c22e');
  assert.equal(section.members[SEND].live_sha256, 'b2fb86e48fec0fc14f7452f52b9460cc606d4ddfc71ddd7e7ab51f35b26baa30');
  assert.equal(procorePanelBefore(PANEL, mainBytes(PANEL)), section.members[PANEL].live_sha256);
  assert.equal(partnerSavedBefore(SEND, mainBytes(SEND)), section.members[SEND].live_sha256);
  // procore.mjs: the bytes the thirty-second section (the Procore connection rebuild) added. moov-send.mjs: the bytes the
  // thirty-first section (the wallet-aware payout speeds rebuild) accepted.
  assert.equal(thirtySecond.added[PANEL], section.members[PANEL].live_sha256);
  assert.equal(thirtyFirst.members[SEND].accepted_sha256, section.members[SEND].live_sha256);
  const overlayPlan = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/production-api-overlay-plan.json'), 'utf8'));
  for (const [NAME, MANIFEST] of [[PANEL, PROCORE_PANEL_MANIFEST], [SEND, PARTNER_SAVED_MANIFEST]]) {
    const member = section.members[NAME];
    assert.equal(member.accepted_sha256, mainBytes(NAME), NAME);
    assert.ok(staging.inspect.notes.includes(`${NAME} ${member.live_sha256.slice(0, 8)}... -> ${member.accepted_sha256.slice(0, 8)}...`), NAME);
    assert.equal(overlayPlan.members[NAME].operation, 'replace', NAME);
    assert.equal(overlayPlan.members[NAME].accepted_sha256, member.accepted_sha256, NAME);
    assert.equal(overlayPlan.members[NAME].expected_live_sha256, member.live_sha256, NAME);
    assert.equal(overlayPlan.members[NAME].manifest, MANIFEST, NAME);
    // No other rebuild section, in either environment, lists the new bytes, apart from the twenty-third production section
    // (inspect 50495398763), which lists the same row.
    // (history[22] since the twenty-fourth production section, inspect 50564950840.)
    assert.deepEqual(raw.environments.production.history[22].members[NAME], member, NAME);
    for (const other of [...raw.environments.staging.history.slice(0, 36), raw.environments.staging, ...raw.environments.production.history.slice(0, 22), raw.environments.production]) {
      assert.notEqual(other.members?.[NAME]?.accepted_sha256, member.accepted_sha256, `${NAME} ${other.inspect?.run_id}`);
    }
  }
  // What the inspect read, replayed: against the applied thirty-sixth section, which lists neither file, both changes are
  // unlisted_change; the file that section listed is the same on both sides.
  const live = { [PANEL]: section.members[PANEL].live_sha256, [SEND]: section.members[SEND].live_sha256 };
  const candidate = { [PANEL]: section.members[PANEL].accepted_sha256, [SEND]: section.members[SEND].accepted_sha256 };
  const carried = {
    ...Object.fromEntries(Object.entries(thirtySixth.members).map(([name, row]) => [name, row.accepted_sha256])),
    ...thirtySixth.added,
  };
  const thirtySixthPlan = { environments: { staging: { function_name: raw.environments.staging.function_name, ...thirtySixth } } };
  const asInspected = evaluateRebuild({ plan: thirtySixthPlan, environment: 'staging', liveMemberHashes: { ...live, ...carried }, candidateMemberHashes: { ...candidate, ...carried }, liveInventory: {}, candidateInventory: {} });
  assert.equal(asInspected.ok, false);
  assert.deepEqual(asInspected.details.problems.map((p) => [p.code, p.reason, p.name]).sort(), [['SOURCE_RECONCILIATION_REQUIRED', 'unlisted_change', PANEL], ['SOURCE_RECONCILIATION_REQUIRED', 'unlisted_change', SEND]]);
  for (const problem of asInspected.details.problems) {
    assert.equal(problem.live_sha256, live[problem.name]);
    assert.equal(problem.candidate_sha256, candidate[problem.name]);
  }
  // The plan as committed makes the inspected live package READY, not BLOCKED; another live hash is a collision.
  const result = evaluateRebuild({ plan: thirtySeventhPlan, environment: 'staging', liveMemberHashes: { ...live, ...carried }, candidateMemberHashes: { ...candidate, ...carried }, liveInventory: {}, candidateInventory: {} });
  assert.equal(result.ok, true, result.message);
  assert.equal(result.details.state, 'READY');
  const drifted = evaluateRebuild({ plan: thirtySeventhPlan, environment: 'staging', liveMemberHashes: { ...live, [SEND]: 'c'.repeat(64) }, candidateMemberHashes: candidate, liveInventory: {}, candidateInventory: {} });
  assert.equal(drifted.ok, false);
  assert.equal(drifted.code, 'DEPLOYMENT_COLLISION');
  // Another changed member, addition or dependency still blocks.
  const extra = evaluateRebuild({ plan: thirtySeventhPlan, environment: 'staging', liveMemberHashes: { ...live, 'check-endorsement.mjs': 'a'.repeat(64) }, candidateMemberHashes: { ...candidate, 'check-endorsement.mjs': 'b'.repeat(64) }, liveInventory: {}, candidateInventory: {} });
  assert.equal(extra.ok, false);
  assert.equal(extra.code, 'SOURCE_RECONCILIATION_REQUIRED');
  assert.deepEqual(extra.details.problems.map((p) => p.reason), ['unlisted_change']);
  const extraAdd = evaluateRebuild({ plan: thirtySeventhPlan, environment: 'staging', liveMemberHashes: live, candidateMemberHashes: { ...candidate, 'bedrock.mjs': 'a'.repeat(64) }, liveInventory: {}, candidateInventory: {} });
  assert.equal(extraAdd.ok, false);
  assert.deepEqual(extraAdd.details.problems.map((p) => p.reason), ['unlisted_add']);
  const dep = evaluateRebuild({ plan: thirtySeventhPlan, environment: 'staging', liveMemberHashes: live, candidateMemberHashes: candidate, liveInventory: { 'node_modules/@smithy/types': '4.17.2' }, candidateInventory: { 'node_modules/@smithy/types': '4.22.0' } });
  assert.equal(dep.ok, false);
  assert.deepEqual(dep.details.problems.map((p) => p.reason), ['unlisted_dependency_change']);
});

test('the staging history keeps the thirty-sixth section (inspect 50398897473, apply 50402094483): the negative Moov wallet balance rebuild (1 changed, 0 added, 0 removed, no dependency change)', () => {
  const raw = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/lambda-rebuild-plan.json'), 'utf8'));
  // The thirty-seventh section (inspect 50437105122) moved the thirty-sixth into history[35] verbatim.
  const staging = raw.environments.staging.history[35];
  const thirtyFifth = raw.environments.staging.history[34];
  const first = raw.environments.staging.history[0];
  const thirtySixthPlan = { environments: { staging: { function_name: raw.environments.staging.function_name, ...staging } } };
  // Applied 2026-12-18 (run 50402094483, job 155507047428) with the phrase "DEPLOY FULL API PACKAGE TO STAGING". The staging
  // acceptance is the guarded apply and its verification.
  assert.equal(staging.status, 'applied');
  assert.equal(staging.applied.run_id, '50402094483');
  assert.equal(staging.applied.run_url, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/50402094483');
  assert.equal(staging.applied.main_commit, '703a9f5380ed66c60c851ee28330969cf0fd73e8');
  assert.equal(staging.applied.approval_phrase, 'DEPLOY FULL API PACKAGE TO STAGING');
  assert.equal(staging.applied.code_sha256_before, staging.inspect.live_code_sha256);
  assert.equal(staging.applied.revision_id_before, staging.inspect.live_revision_id);
  assert.equal(staging.applied.candidate_zip_sha256, staging.inspect.candidate_zip_sha256);
  assert.equal(staging.applied.code_sha256_after, 'x+Rk2J1Nq+XAa0pe+uk3WjMZp91rIqQ94QEhpr7LgJw=');
  // The after read and the verify step's RevisionId, not the in-progress one the update returned (1b5bbf2b...).
  assert.equal(staging.applied.revision_id_after, 'a0cb8238-362f-42cd-ac72-23ffdb8000dd');
  assert.equal(staging.applied.applied_at, '2026-12-18T22:31:29.113Z');
  assert.equal(staging.applied.state, 'VERIFIED');
  assert.deepEqual(staging.applied.smoke, ['/health', '/db-health', '/db-readonly-validate']);
  // A Lambda CodeSha256 is the base64 of the package's SHA-256: the live package is the candidate ZIP.
  assert.equal(Buffer.from(staging.applied.code_sha256_after, 'base64').toString('hex'), staging.applied.candidate_zip_sha256);
  for (const evidence of ['#2592', '#2595', '703a9f538', '6ae887fb', '155507047428', '24 of 24', 'github-staging-rebuild-50402094483', 'e7fd4bf2e12ff3aa6dbda60e504d36961b8ce48970ad4fb1b4319fab599f043b', '1b5bbf2b-69e4-4fe7-938f-44c493924307', '58f255f125da2170d839f06580a7afa37ce14a2497fb793a787fe4e440524fec', '6813 members', 'same 55 variable names', 'answered 200 ok for /health, /db-health and /db-readonly-validate', 'Not verified by this record']) {
    assert.ok(staging.applied.notes.includes(evidence), evidence);
  }
  assert.equal(raw.environments.staging.history.length, 42);
  assert.equal(thirtyFifth.inspect.run_id, '50389911342');
  assert.equal(thirtyFifth.applied.run_id, '50392429025');
  assert.equal(first.inspect.run_id, '39585059839');
  assert.equal(staging.inspect.run_id, '50398897473');
  assert.equal(staging.inspect.run_url, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/50398897473');
  assert.equal(staging.inspect.main_commit, 'f4ad521c8ad42a2d3ac140b7dd7595b1460f45ac');
  assert.equal(staging.inspect.candidate_zip_sha256, 'c7e464d89d4dabe5c06b4a5efae9375a3319a7dd6b22a43de10121a6becb809c');
  assert.equal(staging.inspect.live_member_count, 6813);
  assert.equal(staging.inspect.candidate_member_count, 6813);
  assert.equal(staging.inspect.same, 236);
  assert.equal(staging.inspect.changed, 1);
  assert.equal(staging.inspect.added, 0);
  assert.equal(staging.inspect.removed, 0);
  assert.deepEqual(staging.inspect.dependency_counts, { live: 54, candidate: 54 });
  // The live package is exactly what the thirty-fifth apply left: code and RevisionId both, so nothing moved in between.
  assert.equal(staging.inspect.live_code_sha256, '2Yt23CwA8HQJnaShKEemDDSXnB+yIXA5q9IHf0MU2j4=');
  assert.equal(staging.inspect.live_code_sha256, thirtyFifth.applied.code_sha256_after);
  assert.equal(staging.inspect.live_revision_id, '2fc25ba3-ac59-4beb-82c9-d5e8cf8e17d3');
  assert.equal(staging.inspect.live_revision_id, thirtyFifth.applied.revision_id_after);
  for (const evidence of [
    '#2592', 'f4ad521c8', '6982e201', '8 of 8 checks green', '"Why can\'t condition one send a payment. Received error unable to send payment"',
    '"Yes build the fix"', 'BLOCKED with 1 problem',
    'SOURCE_RECONCILIATION_REQUIRED unlisted_change providers/parity/moov-wallet.mjs 100d7214... -> 0fee86a3...', 'no DEPLOYMENT_COLLISION',
    'among the 236 same', 'history[34]', 'f4ad521c8^1', '8767cf3ec', 'the thirty-fifth apply\'s code_sha256_after', 'not drift',
    NEG_WALLET_MANIFEST, 'no configuration, schedule or flag change', 'answered 200 ok for /health, /db-health and /db-readonly-validate',
    'expected_live_code_sha256 2Yt23CwA8HQJnaShKEemDDSXnB+yIXA5q9IHf0MU2j4=', 'which the owner has not given for this rebuild yet',
    'The apply has not run yet', 'Planning only until applied', 'Not verified by this record', 'Production does not have these bytes',
  ]) {
    assert.ok(staging.inspect.notes.includes(evidence), evidence);
  }
  const section = staging;
  const NAME = 'providers/parity/moov-wallet.mjs';
  assert.deepEqual(Object.keys(section.members), [NAME]);
  assert.deepEqual(section.added, {});
  assert.deepEqual(section.removed, {});
  assert.deepEqual(section.dependencies, { added: {}, removed: {}, changed: {} });
  assert.equal(NEG_WALLET.deploy_authorized, false);
  // Accepted is main's bytes; live is main's bytes before the negative wallet balance plan (read back through its manifest),
  // the first staging section's accepted bytes and the bytes the overlay REPLACE row expects live.
  const member = section.members[NAME];
  assert.equal(member.accepted_sha256, mainBytes(NAME));
  assert.equal(member.accepted_sha256, '0fee86a3b8bdf0191427ccf5c9429f9cdd5f9164a5db8698db9b8d2345aff796');
  assert.equal(member.live_sha256, '100d7214ecab2860158654b9e52b5f430c2cb53f2794b690a9cfd3247bff6882');
  assert.equal(negWalletBefore(NAME, mainBytes(NAME)), member.live_sha256);
  assert.equal(first.members[NAME].accepted_sha256, member.live_sha256);
  assert.ok(staging.inspect.notes.includes(`${NAME} ${member.live_sha256.slice(0, 8)}... -> ${member.accepted_sha256.slice(0, 8)}...`));
  const overlayPlan = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/production-api-overlay-plan.json'), 'utf8'));
  assert.equal(overlayPlan.members[NAME].accepted_sha256, member.accepted_sha256);
  assert.equal(overlayPlan.members[NAME].expected_live_sha256, member.live_sha256);
  assert.equal(overlayPlan.members[NAME].manifest, NEG_WALLET_MANIFEST);
  // No other rebuild section, in either environment, lists the new bytes, apart from the twenty-second production section
  // (inspect 50402561398, which names this apply as its staging acceptance; history[21] since the twenty-third, inspect
  // 50495398763), which lists the same row.
  assert.equal(raw.environments.production.history[21].inspect.run_id, '50402561398');
  assert.deepEqual(raw.environments.production.history[21].members[NAME], member);
  for (const other of [...raw.environments.staging.history.slice(0, 35), raw.environments.staging, ...raw.environments.production.history.slice(0, 21), raw.environments.production]) {
    assert.notEqual(other.members?.[NAME]?.accepted_sha256, member.accepted_sha256, `${other.inspect?.run_id}`);
  }
  // What the inspect read, replayed: against the applied thirty-fifth section, which does not list moov-wallet.mjs, the
  // change is unlisted_change; the file that section listed is the same on both sides.
  const live = { [NAME]: member.live_sha256 };
  const candidate = { [NAME]: member.accepted_sha256 };
  const carried = {
    ...Object.fromEntries(Object.entries(thirtyFifth.members).map(([name, row]) => [name, row.accepted_sha256])),
    ...thirtyFifth.added,
  };
  const thirtyFifthPlan = { environments: { staging: { function_name: raw.environments.staging.function_name, ...thirtyFifth } } };
  const asInspected = evaluateRebuild({ plan: thirtyFifthPlan, environment: 'staging', liveMemberHashes: { ...live, ...carried }, candidateMemberHashes: { ...candidate, ...carried }, liveInventory: {}, candidateInventory: {} });
  assert.equal(asInspected.ok, false);
  assert.deepEqual(asInspected.details.problems.map((p) => [p.code, p.reason, p.name]), [['SOURCE_RECONCILIATION_REQUIRED', 'unlisted_change', NAME]]);
  assert.equal(asInspected.details.problems[0].live_sha256, live[NAME]);
  assert.equal(asInspected.details.problems[0].candidate_sha256, candidate[NAME]);
  // The plan as committed makes the inspected live package READY, not BLOCKED; another live hash is a collision.
  const result = evaluateRebuild({ plan: thirtySixthPlan, environment: 'staging', liveMemberHashes: { ...live, ...carried }, candidateMemberHashes: { ...candidate, ...carried }, liveInventory: {}, candidateInventory: {} });
  assert.equal(result.ok, true, result.message);
  assert.equal(result.details.state, 'READY');
  const drifted = evaluateRebuild({ plan: thirtySixthPlan, environment: 'staging', liveMemberHashes: { [NAME]: 'c'.repeat(64) }, candidateMemberHashes: candidate, liveInventory: {}, candidateInventory: {} });
  assert.equal(drifted.ok, false);
  assert.equal(drifted.code, 'DEPLOYMENT_COLLISION');
  // Another changed member, addition or dependency still blocks.
  const extra = evaluateRebuild({ plan: thirtySixthPlan, environment: 'staging', liveMemberHashes: { ...live, 'check-endorsement.mjs': 'a'.repeat(64) }, candidateMemberHashes: { ...candidate, 'check-endorsement.mjs': 'b'.repeat(64) }, liveInventory: {}, candidateInventory: {} });
  assert.equal(extra.ok, false);
  assert.equal(extra.code, 'SOURCE_RECONCILIATION_REQUIRED');
  assert.deepEqual(extra.details.problems.map((p) => p.reason), ['unlisted_change']);
  const extraAdd = evaluateRebuild({ plan: thirtySixthPlan, environment: 'staging', liveMemberHashes: live, candidateMemberHashes: { ...candidate, 'bedrock.mjs': 'a'.repeat(64) }, liveInventory: {}, candidateInventory: {} });
  assert.equal(extraAdd.ok, false);
  assert.deepEqual(extraAdd.details.problems.map((p) => p.reason), ['unlisted_add']);
  const dep = evaluateRebuild({ plan: thirtySixthPlan, environment: 'staging', liveMemberHashes: live, candidateMemberHashes: candidate, liveInventory: { 'node_modules/@smithy/types': '4.17.2' }, candidateInventory: { 'node_modules/@smithy/types': '4.22.0' } });
  assert.equal(dep.ok, false);
  assert.deepEqual(dep.details.problems.map((p) => p.reason), ['unlisted_dependency_change']);
});

test('the staging history keeps the thirty-fifth section (inspect 50389911342, apply 50392429025): the endorsement pay to the order always rebuild (1 changed, 0 added, 0 removed, no dependency change)', () => {
  const raw = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/lambda-rebuild-plan.json'), 'utf8'));
  // The thirty-sixth section (inspect 50398897473) moved the thirty-fifth into history[34] verbatim.
  const staging = raw.environments.staging.history[34];
  const thirtyFourth = raw.environments.staging.history[33];
  const twentyNinth = raw.environments.staging.history[28];
  const thirtyFifthPlan = { environments: { staging: { function_name: raw.environments.staging.function_name, ...staging } } };
  // Applied 2026-12-18 (run 50392429025, job 155473658893) with the phrase "DEPLOY FULL API PACKAGE TO STAGING". The staging
  // acceptance is the guarded apply and its verification.
  assert.equal(staging.status, 'applied');
  assert.equal(staging.applied.run_id, '50392429025');
  assert.equal(staging.applied.run_url, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/50392429025');
  assert.equal(staging.applied.main_commit, '8767cf3ec27505cca9c2d319574b5f976c62367b');
  assert.equal(staging.applied.approval_phrase, 'DEPLOY FULL API PACKAGE TO STAGING');
  assert.equal(staging.applied.code_sha256_before, staging.inspect.live_code_sha256);
  assert.equal(staging.applied.revision_id_before, staging.inspect.live_revision_id);
  assert.equal(staging.applied.candidate_zip_sha256, staging.inspect.candidate_zip_sha256);
  assert.equal(staging.applied.code_sha256_after, '2Yt23CwA8HQJnaShKEemDDSXnB+yIXA5q9IHf0MU2j4=');
  // The after read and the verify step's RevisionId, not the in-progress one the update returned (3ea2bf02...).
  assert.equal(staging.applied.revision_id_after, '2fc25ba3-ac59-4beb-82c9-d5e8cf8e17d3');
  assert.equal(staging.applied.applied_at, '2026-12-18T21:31:13.872Z');
  assert.equal(staging.applied.state, 'VERIFIED');
  assert.deepEqual(staging.applied.smoke, ['/health', '/db-health', '/db-readonly-validate']);
  // A Lambda CodeSha256 is the base64 of the package's SHA-256: the live package is the candidate ZIP.
  assert.equal(Buffer.from(staging.applied.code_sha256_after, 'base64').toString('hex'), staging.applied.candidate_zip_sha256);
  for (const evidence of ['#2590', '#2591', '8767cf3ec', '7c62fabd', '155473658893', '24 of 24', 'github-staging-rebuild-50392429025', '5abcf19ab6a8d2380458e584408f0a5f3fa61f2c82567184cdb60a4411c6c359', '3ea2bf02-203f-402c-868c-e131587b9402', '58f255f125da2170d839f06580a7afa37ce14a2497fb793a787fe4e440524fec', '6813 members', 'same 55 variable names', 'answered 200 ok for /health, /db-health and /db-readonly-validate', 'Not verified by this record']) {
    assert.ok(staging.applied.notes.includes(evidence), evidence);
  }
  assert.equal(raw.environments.staging.history.length, 42);
  assert.equal(thirtyFourth.inspect.run_id, '50352441705');
  assert.equal(thirtyFourth.applied.run_id, '50356351382');
  assert.equal(twentyNinth.inspect.run_id, '49840598166');
  assert.equal(staging.inspect.run_id, '50389911342');
  assert.equal(staging.inspect.run_url, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/50389911342');
  assert.equal(staging.inspect.main_commit, 'bb5665148dab8f0cb6f627555cf73ea219cf2791');
  assert.equal(staging.inspect.candidate_zip_sha256, 'd98b76dc2c00f074099da4a12847a60c34979c1fb2217039abd2077f4314da3e');
  assert.equal(staging.inspect.live_member_count, 6813);
  assert.equal(staging.inspect.candidate_member_count, 6813);
  assert.equal(staging.inspect.same, 236);
  assert.equal(staging.inspect.changed, 1);
  assert.equal(staging.inspect.added, 0);
  assert.equal(staging.inspect.removed, 0);
  assert.deepEqual(staging.inspect.dependency_counts, { live: 54, candidate: 54 });
  // The live package is exactly what the thirty-fourth apply left: code and RevisionId both, so nothing moved in between.
  assert.equal(staging.inspect.live_code_sha256, 'JGUmrEQEY/2ohEWljcKxxE7gx8SjqIeYLPPazr1KFeI=');
  assert.equal(staging.inspect.live_code_sha256, thirtyFourth.applied.code_sha256_after);
  assert.equal(staging.inspect.live_revision_id, 'b951a242-bed5-470f-9d8f-fafcfa702a5a');
  assert.equal(staging.inspect.live_revision_id, thirtyFourth.applied.revision_id_after);
  for (const evidence of [
    '#2590', 'bb5665148', '5667b274', '8 of 8 checks green', '"Pay to the order should be on every automated check"', '"Remove the button"',
    '"Start server release for pay to the order"', 'BLOCKED with 1 problem',
    'SOURCE_RECONCILIATION_REQUIRED unlisted_change endorsement-composite.mjs 73383d74... -> 58cd61d9...', 'no DEPLOYMENT_COLLISION',
    'among the 236 same', 'history[33]', 'bb5665148^1', 'ce1a6f414', 'the thirty-fourth apply\'s code_sha256_after', 'not drift',
    PAY_TO_ALWAYS_MANIFEST, 'no configuration, schedule or flag change', 'answered 200 ok for /health, /db-health and /db-readonly-validate',
    'expected_live_code_sha256 JGUmrEQEY/2ohEWljcKxxE7gx8SjqIeYLPPazr1KFeI=', 'which the owner has not given for this rebuild yet',
    'The apply has not run yet', 'Planning only until applied', 'Not verified by this record', 'Production does not have these bytes',
  ]) {
    assert.ok(staging.inspect.notes.includes(evidence), evidence);
  }
  const section = staging;
  const NAME = 'endorsement-composite.mjs';
  assert.deepEqual(Object.keys(section.members), [NAME]);
  assert.deepEqual(section.added, {});
  assert.deepEqual(section.removed, {});
  assert.deepEqual(section.dependencies, { added: {}, removed: {}, changed: {} });
  assert.equal(PAY_TO_ALWAYS.deploy_authorized, false);
  // Accepted is main's bytes; live is main's bytes before the pay to the order always plan (read back through its manifest),
  // the twenty-ninth staging section's accepted bytes and the bytes the overlay REPLACE row expects live.
  const member = section.members[NAME];
  assert.equal(member.accepted_sha256, mainBytes(NAME));
  assert.equal(member.accepted_sha256, '58cd61d9bb3160c3c48537bf7cc001d4c5318dd0d0932b182bcc3a80f821a68c');
  assert.equal(member.live_sha256, '73383d7447cc1cfcb898488c8fcb1cdc27ccda44bb577cb3434ca8988525888e');
  assert.equal(payToAlwaysBefore(NAME, mainBytes(NAME)), member.live_sha256);
  assert.equal(twentyNinth.members[NAME].accepted_sha256, member.live_sha256);
  assert.ok(staging.inspect.notes.includes(`${NAME} ${member.live_sha256.slice(0, 8)}... -> ${member.accepted_sha256.slice(0, 8)}...`));
  const overlayPlan = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/production-api-overlay-plan.json'), 'utf8'));
  assert.equal(overlayPlan.members[NAME].accepted_sha256, member.accepted_sha256);
  assert.equal(overlayPlan.members[NAME].expected_live_sha256, member.live_sha256);
  assert.equal(overlayPlan.members[NAME].manifest, PAY_TO_ALWAYS_MANIFEST);
  // No other rebuild section, in either environment, lists the new bytes, apart from the twenty-second production section
  // (inspect 50402561398; history[21] since the twenty-third, inspect 50495398763), which lists the same row.
  assert.deepEqual(raw.environments.production.history[21].members[NAME], member);
  for (const other of [...raw.environments.staging.history.slice(0, 34), raw.environments.staging, ...raw.environments.production.history.slice(0, 21), raw.environments.production]) {
    assert.notEqual(other.members?.[NAME]?.accepted_sha256, member.accepted_sha256, `${other.inspect?.run_id}`);
  }
  // What the inspect read, replayed: against the applied thirty-fourth section, which does not list endorsement-composite.mjs,
  // the change is unlisted_change; the three files that section listed are the same on both sides.
  const live = { [NAME]: member.live_sha256 };
  const candidate = { [NAME]: member.accepted_sha256 };
  const carried = {
    ...Object.fromEntries(Object.entries(thirtyFourth.members).map(([name, row]) => [name, row.accepted_sha256])),
    ...thirtyFourth.added,
  };
  const thirtyFourthPlan = { environments: { staging: { function_name: raw.environments.staging.function_name, ...thirtyFourth } } };
  const asInspected = evaluateRebuild({ plan: thirtyFourthPlan, environment: 'staging', liveMemberHashes: { ...live, ...carried }, candidateMemberHashes: { ...candidate, ...carried }, liveInventory: {}, candidateInventory: {} });
  assert.equal(asInspected.ok, false);
  assert.deepEqual(asInspected.details.problems.map((p) => [p.code, p.reason, p.name]), [['SOURCE_RECONCILIATION_REQUIRED', 'unlisted_change', NAME]]);
  assert.equal(asInspected.details.problems[0].live_sha256, live[NAME]);
  assert.equal(asInspected.details.problems[0].candidate_sha256, candidate[NAME]);
  // The plan as committed makes the inspected live package READY, not BLOCKED; another live hash is a collision.
  const result = evaluateRebuild({ plan: thirtyFifthPlan, environment: 'staging', liveMemberHashes: { ...live, ...carried }, candidateMemberHashes: { ...candidate, ...carried }, liveInventory: {}, candidateInventory: {} });
  assert.equal(result.ok, true, result.message);
  assert.equal(result.details.state, 'READY');
  const drifted = evaluateRebuild({ plan: thirtyFifthPlan, environment: 'staging', liveMemberHashes: { [NAME]: 'c'.repeat(64) }, candidateMemberHashes: candidate, liveInventory: {}, candidateInventory: {} });
  assert.equal(drifted.ok, false);
  assert.equal(drifted.code, 'DEPLOYMENT_COLLISION');
  // Another changed member, addition or dependency still blocks.
  const extra = evaluateRebuild({ plan: thirtyFifthPlan, environment: 'staging', liveMemberHashes: { ...live, 'check-endorsement.mjs': 'a'.repeat(64) }, candidateMemberHashes: { ...candidate, 'check-endorsement.mjs': 'b'.repeat(64) }, liveInventory: {}, candidateInventory: {} });
  assert.equal(extra.ok, false);
  assert.equal(extra.code, 'SOURCE_RECONCILIATION_REQUIRED');
  assert.deepEqual(extra.details.problems.map((p) => p.reason), ['unlisted_change']);
  const extraAdd = evaluateRebuild({ plan: thirtyFifthPlan, environment: 'staging', liveMemberHashes: live, candidateMemberHashes: { ...candidate, 'bedrock.mjs': 'a'.repeat(64) }, liveInventory: {}, candidateInventory: {} });
  assert.equal(extraAdd.ok, false);
  assert.deepEqual(extraAdd.details.problems.map((p) => p.reason), ['unlisted_add']);
  const dep = evaluateRebuild({ plan: thirtyFifthPlan, environment: 'staging', liveMemberHashes: live, candidateMemberHashes: candidate, liveInventory: { 'node_modules/@smithy/types': '4.17.2' }, candidateInventory: { 'node_modules/@smithy/types': '4.22.0' } });
  assert.equal(dep.ok, false);
  assert.deepEqual(dep.details.problems.map((p) => p.reason), ['unlisted_dependency_change']);
});

test('the staging history keeps the thirty-fourth section (inspect 50352441705, apply 50356351382): the first endorsement emails rebuild (2 changed, 1 added, 0 removed, no dependency change)', () => {
  const raw = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/lambda-rebuild-plan.json'), 'utf8'));
  // The thirty-fifth section (inspect 50389911342) moved the thirty-fourth into history[33] verbatim.
  const staging = raw.environments.staging.history[33];
  const thirtyThird = raw.environments.staging.history[32];
  const thirtyFourthPlan = { environments: { staging: { function_name: raw.environments.staging.function_name, ...staging } } };
  // Applied 2026-12-18 (run 50356351382, job 155346620394) with the phrase "DEPLOY FULL API PACKAGE TO STAGING". The staging
  // acceptance is the guarded apply and its verification.
  assert.equal(staging.status, 'applied');
  assert.equal(staging.applied.run_id, '50356351382');
  assert.equal(staging.applied.run_url, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/50356351382');
  assert.equal(staging.applied.main_commit, 'ce1a6f4148be21b7f20a6b12a2afd7ce6a7101d9');
  assert.equal(staging.applied.approval_phrase, 'DEPLOY FULL API PACKAGE TO STAGING');
  assert.equal(staging.applied.code_sha256_before, staging.inspect.live_code_sha256);
  assert.equal(staging.applied.revision_id_before, staging.inspect.live_revision_id);
  assert.equal(staging.applied.candidate_zip_sha256, staging.inspect.candidate_zip_sha256);
  assert.equal(staging.applied.code_sha256_after, 'JGUmrEQEY/2ohEWljcKxxE7gx8SjqIeYLPPazr1KFeI=');
  // The after read and the verify step's RevisionId, not the in-progress one the update returned (dfb3713a...).
  assert.equal(staging.applied.revision_id_after, 'b951a242-bed5-470f-9d8f-fafcfa702a5a');
  assert.equal(staging.applied.applied_at, '2026-12-18T18:05:01.266Z');
  assert.equal(staging.applied.state, 'VERIFIED');
  assert.deepEqual(staging.applied.smoke, ['/health', '/db-health', '/db-readonly-validate']);
  // A Lambda CodeSha256 is the base64 of the package's SHA-256: the live package is the candidate ZIP.
  assert.equal(Buffer.from(staging.applied.code_sha256_after, 'base64').toString('hex'), staging.applied.candidate_zip_sha256);
  for (const evidence of ['#2580', '#2581', 'ce1a6f414', '491ab30d', '155346620394', '24 of 24', 'github-staging-rebuild-50356351382', '60727cec9f5bc987bc73ad47570db2b7e6fb9a64789dba1f6d84529d2592af32', 'dfb3713a-e412-4360-a48d-7483ea710db6', '58f255f125da2170d839f06580a7afa37ce14a2497fb793a787fe4e440524fec', '6813 members', 'same 55 variable names', 'AWS_WALLET_TOPUP_DRY_RUN_ENABLED, set by the recorded configuration apply 50208335072', 'answered 200 ok for /health, /db-health and /db-readonly-validate', 'Not verified by this record']) {
    assert.ok(staging.applied.notes.includes(evidence), evidence);
  }
  assert.equal(raw.environments.staging.history.length, 42);
  assert.equal(thirtyThird.inspect.run_id, '50151636919');
  assert.equal(thirtyThird.applied.run_id, '50156700910');
  assert.equal(staging.inspect.run_id, '50352441705');
  assert.equal(staging.inspect.run_url, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/50352441705');
  assert.equal(staging.inspect.main_commit, '17c8097596f0128a00691370db7a7cf3cb2ae1c4');
  assert.equal(staging.inspect.candidate_zip_sha256, '246526ac440463fda88445a58dc2b1c44ee0c7c4a3a887982cf3dacebd4a15e2');
  assert.equal(staging.inspect.live_member_count, 6812);
  assert.equal(staging.inspect.candidate_member_count, 6813);
  assert.equal(staging.inspect.same, 234);
  assert.equal(staging.inspect.changed, 2);
  assert.equal(staging.inspect.added, 1);
  assert.equal(staging.inspect.removed, 0);
  assert.deepEqual(staging.inspect.dependency_counts, { live: 54, candidate: 54 });
  // The live code is the thirty-third apply's. The RevisionId moved once since, by the recorded staging configuration apply
  // 50208335072 (AWS_WALLET_TOPUP_DRY_RUN_ENABLED), which left the code as it was: not drift.
  assert.equal(staging.inspect.live_code_sha256, '8BqBvLT1Tq9o6tVb+Otu5DYy15A6URjbJ1DYb97kaew=');
  assert.equal(staging.inspect.live_code_sha256, thirtyThird.applied.code_sha256_after);
  assert.equal(staging.inspect.live_revision_id, '6c722574-c875-4744-8721-1cbe317bdae9');
  assert.notEqual(staging.inspect.live_revision_id, thirtyThird.applied.revision_id_after);
  // (Found by its apply run id: the ClaimTitan sync flag plan, inspect 50794042494, moved it into the config plan's history[12].)
  const configSection = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/lambda-config-plan.json'), 'utf8')).environments.staging;
  const configs = [...configSection.history, configSection].filter((entry) => entry.applied?.run_id === '50208335072');
  assert.equal(configs.length, 1);
  const config = configs[0].applied;
  assert.equal(config.run_id, '50208335072');
  assert.equal(config.revision_id_before, thirtyThird.applied.revision_id_after);
  assert.equal(config.revision_id_after, staging.inspect.live_revision_id);
  assert.equal(config.code_sha256, staging.inspect.live_code_sha256);
  assert.equal(config.state, 'VERIFIED');
  for (const evidence of [
    '#2580', '17c809759', '25ac20f0', '8 of 8 checks green', '"Merge it when green and deploy to staging"', '"DEPLOY FULL API PACKAGE TO STAGING"',
    'BLOCKED with 3 problems', 'SOURCE_RECONCILIATION_REQUIRED unlisted_change workflow-rpc.mjs 4c0b69c0... -> 48462d3a...',
    'workflow.mjs 333baf22... -> 10a1fc3f...', 'SOURCE_RECONCILIATION_REQUIRED unlisted_add first-endorsement-emails.mjs ba6fe8d7...',
    'no DEPLOYMENT_COLLISION', 'among the 234 same', 'history[32]', '17c809759^1', 'checked against main\'s bytes only',
    'the thirty-third apply\'s code_sha256_after', '50208335072', 'not drift', FIRST_EMAILS_MANIFEST,
    'no configuration, schedule or flag change', 'answered 200 ok for /health, /db-health and /db-readonly-validate',
    'expected_live_code_sha256 8BqBvLT1Tq9o6tVb+Otu5DYy15A6URjbJ1DYb97kaew=', 'The apply has not run yet', 'Planning only until applied',
    'Not verified by this record', 'Production does not have these bytes',
  ]) {
    assert.ok(staging.inspect.notes.includes(evidence), evidence);
  }
  const section = staging;
  const RPC = 'workflow-rpc.mjs';
  const WORKFLOW = 'workflow.mjs';
  const ADD = 'first-endorsement-emails.mjs';
  const CHANGED = [RPC, WORKFLOW];
  assert.deepEqual(Object.keys(section.members), CHANGED);
  assert.deepEqual(Object.keys(section.added), [ADD]);
  assert.deepEqual(section.removed, {});
  assert.deepEqual(section.dependencies, { added: {}, removed: {}, changed: {} });
  assert.equal(FIRST_EMAILS.deploy_authorized, false);
  const overlayPlan = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/production-api-overlay-plan.json'), 'utf8'));
  // Accepted is main's bytes; live is main's bytes before the first endorsement emails plan (read back through its manifest),
  // the bytes the overlay REPLACE rows expect live.
  for (const NAME of CHANGED) {
    const member = section.members[NAME];
    assert.equal(member.accepted_sha256, mainBytes(NAME), NAME);
    assert.notEqual(member.live_sha256, member.accepted_sha256, NAME);
    assert.equal(firstEmailsBefore(NAME, mainBytes(NAME)), member.live_sha256, NAME);
    assert.ok(staging.inspect.notes.includes(`${NAME} ${member.live_sha256.slice(0, 8)}... -> ${member.accepted_sha256.slice(0, 8)}...`), NAME);
    assert.equal(overlayPlan.members[NAME].accepted_sha256, member.accepted_sha256, NAME);
    assert.equal(overlayPlan.members[NAME].expected_live_sha256, member.live_sha256, NAME);
    assert.equal(overlayPlan.members[NAME].manifest, FIRST_EMAILS_MANIFEST, NAME);
    assertFirstEmailsStagingRow(raw, NAME);
  }
  assert.equal(section.added[ADD], mainBytes(ADD));
  assert.equal(firstEmailsBefore(ADD, mainBytes(ADD)), null);
  assert.equal(overlayPlan.members[ADD].operation, 'add');
  assert.equal(overlayPlan.members[ADD].accepted_sha256, section.added[ADD]);
  assertFirstEmailsStagingRow(raw, ADD);
  // No earlier rebuild section, in either environment, lists these files: the live hashes are checked against main's bytes only.
  // The twenty-first production section (inspect 50358459353, which names this apply as its staging acceptance; history[20]
  // since the twenty-second) lists the same members and addition, from the same live bytes.
  const twentyFirstProduction = raw.environments.production.history[20];
  assert.deepEqual(twentyFirstProduction.members, section.members);
  assert.deepEqual(twentyFirstProduction.added, section.added);
  assert.equal(twentyFirstProduction.inspect.staging_acceptance, staging.applied.run_url);
  assert.equal(twentyFirstProduction.inspect.candidate_zip_sha256, staging.applied.candidate_zip_sha256);
  for (const other of [...raw.environments.staging.history.slice(0, 33), ...raw.environments.production.history.slice(0, 20), raw.environments.production]) {
    for (const NAME of [...CHANGED, ADD]) {
      for (const key of ['members', 'added', 'removed']) assert.equal(other[key]?.[NAME], undefined, `${NAME} ${other.inspect?.run_id}`);
    }
  }
  // What the inspect read, replayed: against the applied thirty-third section, which lists none of these files, the two changes
  // are unlisted_change and the new file unlisted_add; the eight files that section listed are the same on both sides.
  const live = Object.fromEntries(CHANGED.map((name) => [name, section.members[name].live_sha256]));
  const candidate = { ...Object.fromEntries(CHANGED.map((name) => [name, section.members[name].accepted_sha256])), ...section.added };
  const carried = {
    ...Object.fromEntries(Object.entries(thirtyThird.members).map(([name, row]) => [name, row.accepted_sha256])),
    ...thirtyThird.added,
  };
  const thirtyThirdPlan = { environments: { staging: { function_name: raw.environments.staging.function_name, ...thirtyThird } } };
  const asInspected = evaluateRebuild({ plan: thirtyThirdPlan, environment: 'staging', liveMemberHashes: { ...live, ...carried }, candidateMemberHashes: { ...candidate, ...carried }, liveInventory: {}, candidateInventory: {} });
  assert.equal(asInspected.ok, false);
  assert.deepEqual(asInspected.details.problems.map((p) => [p.code, p.reason, p.name]), [
    ['SOURCE_RECONCILIATION_REQUIRED', 'unlisted_change', RPC],
    ['SOURCE_RECONCILIATION_REQUIRED', 'unlisted_change', WORKFLOW],
    ['SOURCE_RECONCILIATION_REQUIRED', 'unlisted_add', ADD],
  ]);
  assert.equal(asInspected.details.problems[0].live_sha256, live[RPC]);
  assert.equal(asInspected.details.problems[0].candidate_sha256, candidate[RPC]);
  assert.equal(asInspected.details.problems[1].live_sha256, live[WORKFLOW]);
  assert.equal(asInspected.details.problems[1].candidate_sha256, candidate[WORKFLOW]);
  assert.equal(asInspected.details.problems[2].candidate_sha256, section.added[ADD]);
  // The plan as committed makes the inspected live package READY, not BLOCKED; another live hash is a collision.
  const result = evaluateRebuild({ plan: thirtyFourthPlan, environment: 'staging', liveMemberHashes: { ...live, ...carried }, candidateMemberHashes: { ...candidate, ...carried }, liveInventory: {}, candidateInventory: {} });
  assert.equal(result.ok, true, result.message);
  assert.equal(result.details.state, 'READY');
  const drifted = evaluateRebuild({ plan: thirtyFourthPlan, environment: 'staging', liveMemberHashes: { ...live, [WORKFLOW]: 'c'.repeat(64) }, candidateMemberHashes: candidate, liveInventory: {}, candidateInventory: {} });
  assert.equal(drifted.ok, false);
  assert.equal(drifted.code, 'DEPLOYMENT_COLLISION');
  // Another changed member, addition or dependency still blocks.
  const extra = evaluateRebuild({ plan: thirtyFourthPlan, environment: 'staging', liveMemberHashes: { ...live, 'check-endorsement.mjs': 'a'.repeat(64) }, candidateMemberHashes: { ...candidate, 'check-endorsement.mjs': 'b'.repeat(64) }, liveInventory: {}, candidateInventory: {} });
  assert.equal(extra.ok, false);
  assert.equal(extra.code, 'SOURCE_RECONCILIATION_REQUIRED');
  assert.deepEqual(extra.details.problems.map((p) => p.reason), ['unlisted_change']);
  const extraAdd = evaluateRebuild({ plan: thirtyFourthPlan, environment: 'staging', liveMemberHashes: live, candidateMemberHashes: { ...candidate, 'bedrock.mjs': 'a'.repeat(64) }, liveInventory: {}, candidateInventory: {} });
  assert.equal(extraAdd.ok, false);
  assert.deepEqual(extraAdd.details.problems.map((p) => p.reason), ['unlisted_add']);
  const dep = evaluateRebuild({ plan: thirtyFourthPlan, environment: 'staging', liveMemberHashes: live, candidateMemberHashes: candidate, liveInventory: { 'node_modules/@smithy/types': '4.17.2' }, candidateInventory: { 'node_modules/@smithy/types': '4.22.0' } });
  assert.equal(dep.ok, false);
  assert.equal(dep.code, 'SOURCE_RECONCILIATION_REQUIRED');
  assert.deepEqual(dep.details.problems.map((p) => p.reason), ['unlisted_dependency_change']);
});

test('the staging history keeps the thirty-third section (inspect 50151636919, apply 50156700910): the wallet top-up robot rebuild (4 changed, 4 added, 0 removed, no dependency change)', () => {
  const raw = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/lambda-rebuild-plan.json'), 'utf8'));
  // The thirty-fourth section (inspect 50352441705) moved the thirty-third into history[32] verbatim.
  const staging = raw.environments.staging.history[32];
  const thirtySecond = raw.environments.staging.history[31];
  const twentySixth = raw.environments.staging.history[25];
  const twentyEighth = raw.environments.staging.history[27];
  // Applied 2026-12-17 (run 50156700910, job 154668411597) with the phrase "DEPLOY FULL API PACKAGE TO STAGING". The staging
  // acceptance is the guarded apply and its verification.
  assert.equal(staging.status, 'applied');
  assert.equal(staging.applied.run_id, '50156700910');
  assert.equal(staging.applied.run_url, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/50156700910');
  assert.equal(staging.applied.main_commit, '51cbc86023c43326d278803d1578f615122dad48');
  assert.equal(staging.applied.approval_phrase, 'DEPLOY FULL API PACKAGE TO STAGING');
  assert.equal(staging.applied.code_sha256_before, staging.inspect.live_code_sha256);
  assert.equal(staging.applied.revision_id_before, staging.inspect.live_revision_id);
  assert.equal(staging.applied.candidate_zip_sha256, staging.inspect.candidate_zip_sha256);
  assert.equal(staging.applied.code_sha256_after, '8BqBvLT1Tq9o6tVb+Otu5DYy15A6URjbJ1DYb97kaew=');
  // The after read and the verify step's RevisionId, not the in-progress one the update returned (f8179f1f...).
  assert.equal(staging.applied.revision_id_after, 'bbe4daed-86d0-4242-b6a7-dc62aa080219');
  assert.equal(staging.applied.applied_at, '2026-12-17T21:01:57.226Z');
  assert.equal(staging.applied.state, 'VERIFIED');
  assert.deepEqual(staging.applied.smoke, ['/health', '/db-health', '/db-readonly-validate']);
  // A Lambda CodeSha256 is the base64 of the package's SHA-256: the live package is the candidate ZIP.
  assert.equal(Buffer.from(staging.applied.code_sha256_after, 'base64').toString('hex'), staging.applied.candidate_zip_sha256);
  for (const evidence of ['#2547', '#2557', '51cbc8602', '88bf2192', '154668411597', '24 of 24', 'github-staging-rebuild-50156700910', '2012065269a53dfdda1a6afff1dae86284911970b015712f52e1527b154b9fc9', 'f8179f1f-cd76-4244-a0a7-15859e62e511', 'f2942f4811506d51356ea0e8486db88ddb57b9e9f06ae3115276f17e7094b94d', '6812 members', 'same 54 variable names', 'Neither AWS_WALLET_TOPUP_DRY_RUN_ENABLED nor AWS_WALLET_TOPUP_ENABLED is among the 54 names', 'answered 200 ok for /health, /db-health and /db-readonly-validate', 'Not verified by this record']) {
    assert.ok(staging.applied.notes.includes(evidence), evidence);
  }
  assert.equal(raw.environments.staging.history.length, 42);
  assert.equal(thirtySecond.inspect.run_id, '50114434679');
  assert.equal(thirtySecond.applied.run_id, '50118593579');
  assert.equal(twentySixth.inspect.run_id, '49629913566');
  assert.equal(twentySixth.applied.run_id, '49634774076');
  assert.equal(twentyEighth.inspect.run_id, '49687536157');
  assert.equal(twentyEighth.applied.run_id, '49692899801');
  assert.equal(staging.inspect.run_id, '50151636919');
  assert.equal(staging.inspect.run_url, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/50151636919');
  assert.equal(staging.inspect.main_commit, 'c7809e81141d57a33ed49b9edb3e22533ab92735');
  assert.equal(staging.inspect.candidate_zip_sha256, 'f01a81bcb4f54eaf68ead55bf8eb6ee43632d7903a5118db2750d86fdee469ec');
  assert.equal(staging.inspect.live_member_count, 6808);
  assert.equal(staging.inspect.candidate_member_count, 6812);
  assert.equal(staging.inspect.same, 228);
  assert.equal(staging.inspect.changed, 4);
  assert.equal(staging.inspect.added, 4);
  assert.equal(staging.inspect.removed, 0);
  assert.deepEqual(staging.inspect.dependency_counts, { live: 54, candidate: 54 });
  // The live package is the thirty-second apply's: nothing moved the code or the configuration in between.
  assert.equal(staging.inspect.live_code_sha256, 'T8SAbC/eMmAchWcpj69wlNqTL4omJDSKVvLP/jejv2E=');
  assert.equal(staging.inspect.live_code_sha256, thirtySecond.applied.code_sha256_after);
  assert.equal(staging.inspect.live_revision_id, 'f56125fc-6b07-4e46-88f2-d5b0d1c42aec');
  assert.equal(staging.inspect.live_revision_id, thirtySecond.applied.revision_id_after);
  for (const evidence of [
    '#2547', '9a84e4e65', 'e960cf57', '8 of 8 checks green', '"Build Part 2"', '"Start staging api"', '"Record it and continue"',
    '#2545', '#2542', '#2554', '#2555', '154650597887', 'BLOCKED with 8 problems',
    'DEPLOYMENT_COLLISION live_mismatch app-services.mjs 10804f9c... -> f8f34cfe... (expected live 29f7b8d9...)',
    'SOURCE_RECONCILIATION_REQUIRED unlisted_change auth-financial-totp.mjs', 'SOURCE_RECONCILIATION_REQUIRED unlisted_add wallet-topup-balance.mjs 306a97b5...',
    'Why live_mismatch', 'It is not drift', 'there is no other DEPLOYMENT_COLLISION', 'history[31]', 'history[25]', 'history[27]',
    '9a84e4e65^1', 'is checked against main\'s bytes only: no rebuild section in either environment lists that file',
    'the thirty-second apply\'s code_sha256_after and revision_id_after (apply 50118593579)', 'among the 228 same', 'do_not_overlay',
    '50149355942', '50150158324', 'already_applied true', 'AWS_WALLET_TOPUP_DRY_RUN_ENABLED', 'AWS_WALLET_TOPUP_ENABLED', 'no configuration change',
    'answered 200 ok for /health, /db-health and /db-readonly-validate', 'expected_live_code_sha256 T8SAbC/eMmAchWcpj69wlNqTL4omJDSKVvLP/jejv2E=',
    'which the owner has not given for this rebuild yet', 'Planning only until applied', 'Not verified by this record', 'Production does not have these bytes',
  ]) {
    assert.ok(staging.inspect.notes.includes(evidence), evidence);
  }
  assert.ok(staging.inspect.notes.includes(WALLET_TOPUP_MANIFEST));
  assert.ok(staging.inspect.notes.includes(WALLET_TOPUP_ROUTE_MANIFEST));
  const section = staging;
  const ROUTER = 'app-services.mjs';
  const TOTP = 'auth-financial-totp.mjs';
  const INDEX = 'index.mjs';
  const FUND = 'providers/production/moov-wallet-fund.mjs';
  const CHANGED = [ROUTER, TOTP, INDEX, FUND];
  const ADDED = ['wallet-topup-balance.mjs', 'wallet-topup-plan.mjs', 'wallet-topup-settings.mjs', 'wallet-topup.mjs'];
  assert.deepEqual(Object.keys(section.members), CHANGED);
  assert.deepEqual(Object.keys(section.added), ADDED);
  assert.deepEqual(section.removed, {});
  assert.deepEqual(section.dependencies, { added: {}, removed: {}, changed: {} });
  assert.equal(WALLET_TOPUP.deploy_authorized, false);
  assert.equal(WALLET_TOPUP_ROUTE.deploy_authorized, false);
  const overlayPlan = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/production-api-overlay-plan.json'), 'utf8'));
  // Accepted is main's bytes; live is main's bytes before the wallet top-up robot plan (read back through its manifests).
  for (const NAME of CHANGED) {
    const member = section.members[NAME];
    // (Main's bytes read before the ClaimTitan connection API plan, 2026-12-19, which moved app-services.mjs on.)
    // (index.mjs read before the ClaimTitan notes route plan, 2026-12-20, planning only.)
    assert.equal(member.accepted_sha256, claimTitanBefore(NAME, ctNotesRouteBefore(NAME, mainBytes(NAME))), NAME);
    assert.notEqual(member.live_sha256, member.accepted_sha256, NAME);
    assert.ok(staging.inspect.notes.includes(`${NAME} ${member.live_sha256.slice(0, 8)}... -> ${member.accepted_sha256.slice(0, 8)}...`), NAME);
    const before = NAME === INDEX ? walletTopupRouteBefore(NAME, mainBytes(NAME)) : walletTopupBefore(NAME, mainBytes(NAME));
    assert.equal(before, member.live_sha256, NAME);
  }
  assert.equal(WALLET_TOPUP_ROUTE.members[INDEX].accepted_sha256, section.members[INDEX].accepted_sha256);
  assert.equal(WALLET_TOPUP_ROUTE.members[INDEX].live_sha256, section.members[INDEX].live_sha256);
  assert.ok(overlayPlan.do_not_overlay.includes(INDEX));
  // (The overlay rows read before the ClaimTitan connection API plan, 2026-12-19, which moved the app-services.mjs row on.)
  const rowPre = (NAME) => claimTitanRowPre(overlayPlan.members[NAME]);
  for (const NAME of [ROUTER, TOTP, FUND]) {
    assert.equal(WALLET_TOPUP.members[NAME].operation, 'replace', NAME);
    assert.equal(WALLET_TOPUP.members[NAME].accepted_sha256, section.members[NAME].accepted_sha256, NAME);
    assert.equal(rowPre(NAME).accepted_sha256, section.members[NAME].accepted_sha256, NAME);
    assert.equal(rowPre(NAME).manifest, WALLET_TOPUP_MANIFEST, NAME);
  }
  // The overlay rows of auth-financial-totp.mjs and moov-wallet-fund.mjs expect this section's live bytes. The app-services.mjs
  // row (and its manifest) still expects 29f7b8d9..., the bytes before the Procore connection: staging runs the Procore bytes
  // (10804f9c..., the thirty-second apply's), which the row's superseded Procore plan accepted. This plan does not change it.
  for (const NAME of [TOTP, FUND]) assert.equal(rowPre(NAME).expected_live_sha256, section.members[NAME].live_sha256, NAME);
  assert.equal(rowPre(ROUTER).expected_live_sha256, thirtySecond.members[ROUTER].live_sha256);
  assert.equal(PROCORE.members[ROUTER].accepted_sha256, section.members[ROUTER].live_sha256);
  // The ADDs: main's bytes; main did not have the files before #2547. Only wallet-topup-settings.mjs is an overlay member.
  for (const NAME of ADDED) {
    // (Main's bytes read before the pull early wait plan, 2026-12-19, which moved two of them on.)
    assert.equal(section.added[NAME], pullWaitBefore(NAME, mainBytes(NAME)), NAME);
    assert.ok(staging.inspect.notes.includes(`${NAME} ${section.added[NAME].slice(0, 8)}...`), NAME);
  }
  assert.equal(walletTopupBefore('wallet-topup-settings.mjs', mainBytes('wallet-topup-settings.mjs')), null);
  assert.equal(overlayPlan.members['wallet-topup-settings.mjs'].operation, 'add');
  assert.equal(overlayPlan.members['wallet-topup-settings.mjs'].accepted_sha256, section.added['wallet-topup-settings.mjs']);
  for (const NAME of ['wallet-topup-balance.mjs', 'wallet-topup-plan.mjs', 'wallet-topup.mjs']) assert.equal(overlayPlan.members[NAME], undefined, NAME);
  // No earlier rebuild section, in either environment, lists the new bytes or the new files. The twentieth production section
  // (inspect 50316872565, which names this apply as its staging acceptance; history[19] since the twenty-first, inspect
  // 50358459353) lists the same members and additions, from the same live bytes.
  const twentiethProduction = raw.environments.production.history[19];
  assert.deepEqual(twentiethProduction.members, section.members);
  assert.deepEqual(twentiethProduction.added, section.added);
  assert.equal(twentiethProduction.inspect.staging_acceptance, staging.applied.run_url);
  assert.equal(twentiethProduction.inspect.candidate_zip_sha256, staging.applied.candidate_zip_sha256);
  for (const other of [...raw.environments.staging.history.slice(0, 32), ...raw.environments.production.history.slice(0, 19)]) {
    for (const NAME of CHANGED) assert.notEqual(other.members?.[NAME]?.accepted_sha256, section.members[NAME].accepted_sha256, NAME);
    for (const NAME of ADDED) {
      assert.equal(other.members?.[NAME], undefined, NAME);
      assert.equal(other.added?.[NAME], undefined, NAME);
      assert.equal(other.removed?.[NAME], undefined, NAME);
    }
  }
  // Where the live hashes come from. app-services.mjs: the thirty-second section's accepted bytes (history[31]).
  // auth-financial-totp.mjs: the twenty-sixth section's (history[25]); index.mjs: the twenty-eighth section's (history[27]);
  // no later staging section lists either file. moov-wallet-fund.mjs: main's bytes only; no rebuild section lists it.
  assert.equal(section.members[ROUTER].live_sha256, thirtySecond.members[ROUTER].accepted_sha256);
  assert.equal(section.members[TOTP].live_sha256, twentySixth.members[TOTP].accepted_sha256);
  assert.equal(section.members[INDEX].live_sha256, twentyEighth.members[INDEX].accepted_sha256);
  for (const [NAME, from] of [[TOTP, 26], [INDEX, 28]]) {
    for (const between of raw.environments.staging.history.slice(from, 32)) {
      assert.equal(between.members[NAME], undefined, NAME);
      assert.equal(between.added[NAME], undefined, NAME);
      assert.equal(between.removed[NAME], undefined, NAME);
    }
  }
  // (The twentieth production section, inspect 50316872565, history[19], lists it, from these live bytes; no other one does.)
  for (const other of [raw.environments.staging, ...raw.environments.staging.history.slice(0, 32), raw.environments.production, ...raw.environments.production.history.slice(0, 19)]) {
    assert.equal(other.members?.[FUND], undefined);
    assert.equal(other.added?.[FUND], undefined);
    assert.equal(other.removed?.[FUND], undefined);
  }
  // What the inspect read, replayed: against the applied thirty-second section, which still lists app-services.mjs with its
  // earlier live 29f7b8d9..., the live Procore bytes stop as DEPLOYMENT_COLLISION live_mismatch; the other three changed files
  // are unlisted_change and the four new files unlisted_add. procore.mjs, which that section added, is the same on both sides.
  const live = Object.fromEntries(CHANGED.map((name) => [name, section.members[name].live_sha256]));
  const candidate = { ...Object.fromEntries(CHANGED.map((name) => [name, section.members[name].accepted_sha256])), ...section.added };
  const carried = { 'procore.mjs': thirtySecond.added['procore.mjs'] };
  assert.deepEqual(Object.keys(thirtySecond.members), [ROUTER]);
  const thirtySecondPlan = { environments: { staging: { function_name: raw.environments.staging.function_name, ...thirtySecond } } };
  const asInspected = evaluateRebuild({ plan: thirtySecondPlan, environment: 'staging', liveMemberHashes: { ...live, ...carried }, candidateMemberHashes: { ...candidate, ...carried }, liveInventory: {}, candidateInventory: {} });
  assert.equal(asInspected.ok, false);
  assert.deepEqual(asInspected.details.problems.map((p) => [p.code, p.reason, p.name]), [
    ['DEPLOYMENT_COLLISION', 'live_mismatch', ROUTER],
    ['SOURCE_RECONCILIATION_REQUIRED', 'unlisted_change', TOTP],
    ['SOURCE_RECONCILIATION_REQUIRED', 'unlisted_change', INDEX],
    ['SOURCE_RECONCILIATION_REQUIRED', 'unlisted_change', FUND],
    ...ADDED.map((name) => ['SOURCE_RECONCILIATION_REQUIRED', 'unlisted_add', name]),
  ]);
  assert.equal(asInspected.details.problems[0].live_sha256, section.members[ROUTER].live_sha256);
  assert.equal(asInspected.details.problems[0].candidate_sha256, section.members[ROUTER].accepted_sha256);
  assert.equal(asInspected.details.problems[0].expected_live_sha256, thirtySecond.members[ROUTER].live_sha256);
  for (const [i, name] of [TOTP, INDEX, FUND].entries()) {
    assert.equal(asInspected.details.problems[i + 1].live_sha256, live[name], name);
    assert.equal(asInspected.details.problems[i + 1].candidate_sha256, candidate[name], name);
  }
  for (const [i, name] of ADDED.entries()) assert.equal(asInspected.details.problems[i + 4].candidate_sha256, section.added[name], name);
  // The recorded section still makes the inspected live package READY, not BLOCKED; another live hash is a collision.
  const thirtyThirdPlan = { environments: { staging: { function_name: raw.environments.staging.function_name, ...staging } } };
  const result = evaluateRebuild({ plan: thirtyThirdPlan, environment: 'staging', liveMemberHashes: { ...live, ...carried }, candidateMemberHashes: { ...candidate, ...carried }, liveInventory: {}, candidateInventory: {} });
  assert.equal(result.ok, true, result.message);
  assert.equal(result.details.state, 'READY');
  const drifted = evaluateRebuild({ plan: thirtyThirdPlan, environment: 'staging', liveMemberHashes: { ...live, [ROUTER]: thirtySecond.members[ROUTER].live_sha256 }, candidateMemberHashes: candidate, liveInventory: {}, candidateInventory: {} });
  assert.equal(drifted.ok, false);
  assert.equal(drifted.code, 'DEPLOYMENT_COLLISION');
  // Another changed member, addition or dependency still blocks.
  const extra = evaluateRebuild({ plan: thirtyThirdPlan, environment: 'staging', liveMemberHashes: { ...live, 'workflow-rpc.mjs': 'a'.repeat(64) }, candidateMemberHashes: { ...candidate, 'workflow-rpc.mjs': 'b'.repeat(64) }, liveInventory: {}, candidateInventory: {} });
  assert.equal(extra.ok, false);
  assert.equal(extra.code, 'SOURCE_RECONCILIATION_REQUIRED');
  assert.deepEqual(extra.details.problems.map((p) => p.reason), ['unlisted_change']);
  const extraAdd = evaluateRebuild({ plan: thirtyThirdPlan, environment: 'staging', liveMemberHashes: live, candidateMemberHashes: { ...candidate, 'bedrock.mjs': 'a'.repeat(64) }, liveInventory: {}, candidateInventory: {} });
  assert.equal(extraAdd.ok, false);
  assert.deepEqual(extraAdd.details.problems.map((p) => p.reason), ['unlisted_add']);
  const dep = evaluateRebuild({ plan: thirtyThirdPlan, environment: 'staging', liveMemberHashes: live, candidateMemberHashes: candidate, liveInventory: { 'node_modules/@smithy/types': '4.17.2' }, candidateInventory: { 'node_modules/@smithy/types': '4.22.0' } });
  assert.equal(dep.ok, false);
  assert.equal(dep.code, 'SOURCE_RECONCILIATION_REQUIRED');
  assert.deepEqual(dep.details.problems.map((p) => p.reason), ['unlisted_dependency_change']);
});

test('the staging history keeps the thirty-second section (inspect 50114434679, apply 50118593579): the Procore connection rebuild (1 changed, 1 added, 0 removed, no dependency change)', () => {
  const raw = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/lambda-rebuild-plan.json'), 'utf8'));
  // The thirty-third section (inspect 50151636919) moved the thirty-second into history[31] verbatim.
  const staging = raw.environments.staging.history[31];
  const thirtyFirst = raw.environments.staging.history[30];
  const twentyFourth = raw.environments.staging.history[23];
  // Applied 2026-12-17 (run 50118593579, job 154534392561) with the phrase "DEPLOY FULL API PACKAGE TO STAGING". The staging
  // acceptance is the guarded apply and its verification.
  assert.equal(staging.status, 'applied');
  assert.equal(staging.applied.run_id, '50118593579');
  assert.equal(staging.applied.run_url, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/50118593579');
  assert.equal(staging.applied.main_commit, '1518f24f3d1d3a958c14ffe3cb4ccde14ebb7c58');
  assert.equal(staging.applied.approval_phrase, 'DEPLOY FULL API PACKAGE TO STAGING');
  assert.equal(staging.applied.code_sha256_before, staging.inspect.live_code_sha256);
  assert.equal(staging.applied.revision_id_before, staging.inspect.live_revision_id);
  assert.equal(staging.applied.candidate_zip_sha256, staging.inspect.candidate_zip_sha256);
  assert.equal(staging.applied.code_sha256_after, 'T8SAbC/eMmAchWcpj69wlNqTL4omJDSKVvLP/jejv2E=');
  // The after read and the verify step's RevisionId, not the in-progress one the update returned (1054a4a7...).
  assert.equal(staging.applied.revision_id_after, 'f56125fc-6b07-4e46-88f2-d5b0d1c42aec');
  assert.equal(staging.applied.applied_at, '2026-12-17T17:50:58.127Z');
  assert.equal(staging.applied.state, 'VERIFIED');
  assert.deepEqual(staging.applied.smoke, ['/health', '/db-health', '/db-readonly-validate']);
  // A Lambda CodeSha256 is the base64 of the package's SHA-256: the live package is the candidate ZIP.
  assert.equal(Buffer.from(staging.applied.code_sha256_after, 'base64').toString('hex'), staging.applied.candidate_zip_sha256);
  for (const evidence of ['#2537', '#2541', '1518f24f3', '771f7f0b', '154534392561', '24 of 24', 'github-staging-rebuild-50118593579', 'e588cb7b19ff0d4aee6367ff6646d93215ba73cef4dd7cce93373f7be7c50683', '1054a4a7-0a42-4cf1-b267-025a2918ab8d', 'f2942f4811506d51356ea0e8486db88ddb57b9e9f06ae3115276f17e7094b94d', '6808 members', 'same 54 variable names', 'answered 200 ok for /health, /db-health and /db-readonly-validate', 'ProcoreStagingSecrets policy as planned, not applied', 'Not verified by this record']) {
    assert.ok(staging.applied.notes.includes(evidence), evidence);
  }
  assert.equal(raw.environments.staging.history.length, 42);
  assert.equal(thirtyFirst.inspect.run_id, '50069763626');
  assert.equal(thirtyFirst.applied.run_id, '50078838519');
  assert.equal(twentyFourth.inspect.run_id, '49594479345');
  assert.equal(twentyFourth.applied.run_id, '49599871283');
  assert.equal(staging.inspect.run_id, '50114434679');
  assert.equal(staging.inspect.run_url, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/50114434679');
  assert.equal(staging.inspect.main_commit, 'f7ef5c999e8f08155df2581875c8cd0e514f5acf');
  assert.equal(staging.inspect.candidate_zip_sha256, '4fc4806c2fde32601c8567298faf7094da932f8a2624348a56f2cffe37a3bf61');
  assert.equal(staging.inspect.live_member_count, 6807);
  assert.equal(staging.inspect.candidate_member_count, 6808);
  assert.equal(staging.inspect.same, 230);
  assert.equal(staging.inspect.changed, 1);
  assert.equal(staging.inspect.added, 1);
  assert.equal(staging.inspect.removed, 0);
  assert.deepEqual(staging.inspect.dependency_counts, { live: 54, candidate: 54 });
  // The live package is the thirty-first apply's: nothing moved the code or the configuration in between.
  assert.equal(staging.inspect.live_code_sha256, 'mdsjFQ81hgdk2SYpMV88NNktpaVqTiFpulg5M4Xmm8I=');
  assert.equal(staging.inspect.live_code_sha256, thirtyFirst.applied.code_sha256_after);
  assert.equal(staging.inspect.live_revision_id, 'f2779aa0-f10a-4c16-84cc-471e7e428060');
  assert.equal(staging.inspect.live_revision_id, thirtyFirst.applied.revision_id_after);
  for (const evidence of [
    '#2537', 'c0116fa41', '#2538', 'f7ef5c999', '6eca8733', '90a96c5a', '8 of 8 checks green',
    'I want to work on integration with Procore', 'yes start building the connect procore PR', '"DEPLOY FULL API PACKAGE TO STAGING" for this rebuild',
    'the Procore change from #2537 and the wallet speed files', 'among the 230 same', '154519754799', 'BLOCKED with 2 problems',
    'SOURCE_RECONCILIATION_REQUIRED unlisted_change app-services.mjs', 'SOURCE_RECONCILIATION_REQUIRED unlisted_add procore.mjs 334ac722...',
    'Why unlisted_change and unlisted_add and no live_mismatch', 'no DEPLOYMENT_COLLISION', 'history[30]', 'history[23]',
    'c0116fa41^1, 74d2106cf', '49696437587', 'Both files are overlay members',
    'the thirty-first apply\'s code_sha256_after and revision_id_after (apply 50078838519)',
    'answered 200 ok for /health, /db-health and /db-readonly-validate', 'expected_live_code_sha256 mdsjFQ81hgdk2SYpMV88NNktpaVqTiFpulg5M4Xmm8I=',
    'which the owner gave in exactly those words for this rebuild', 'ProcoreStagingSecrets', 'planned, not applied', 'Planning only until applied',
    'Not verified by this record', 'Production does not have these bytes',
  ]) {
    assert.ok(staging.inspect.notes.includes(evidence), evidence);
  }
  assert.ok(staging.inspect.notes.includes(PROCORE_MANIFEST));
  const section = staging;
  const ROUTER = 'app-services.mjs';
  const ADDED = 'procore.mjs';
  assert.deepEqual(Object.keys(section.members), [ROUTER]);
  assert.deepEqual(Object.keys(section.added), [ADDED]);
  assert.deepEqual(section.removed, {});
  assert.deepEqual(section.dependencies, { added: {}, removed: {}, changed: {} });
  assert.equal(PROCORE.deploy_authorized, false);
  assert.deepEqual(Object.keys(PROCORE.members).sort(), [ROUTER, ADDED]);
  const overlayPlan = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/production-api-overlay-plan.json'), 'utf8'));
  // The REPLACE: accepted is main's bytes and the Procore connection plan's; live is main's bytes before that plan.
  const member = section.members[ROUTER];
  // (The wallet top-up robot plan, which came later, changed app-services.mjs on main: read its bytes back first.)
  assert.equal(member.accepted_sha256, walletTopupBefore(ROUTER, mainBytes(ROUTER)));
  assert.notEqual(member.live_sha256, member.accepted_sha256);
  assert.equal(PROCORE.members[ROUTER].operation, 'replace');
  assert.equal(PROCORE.members[ROUTER].accepted_sha256, member.accepted_sha256);
  assert.equal(procoreBefore(ROUTER, mainBytes(ROUTER)), member.live_sha256);
  assert.ok(staging.inspect.notes.includes(`${ROUTER} ${member.live_sha256.slice(0, 8)}... -> ${member.accepted_sha256.slice(0, 8)}...`));
  const routerRow = walletTopupRowPre(overlayPlan.members[ROUTER]);
  assert.equal(routerRow.accepted_sha256, member.accepted_sha256);
  assert.equal(routerRow.expected_live_sha256, member.live_sha256);
  assert.equal(routerRow.manifest, PROCORE_MANIFEST);
  // The ADD: main's bytes and the Procore connection plan's; main did not have the file before that plan.
  // (The Procore side panel API plan, which came later, moved procore.mjs on: main's bytes before it, and its row before it.)
  assert.equal(section.added[ADDED], procorePanelBefore(ADDED, mainBytes(ADDED)));
  assert.equal(PROCORE.members[ADDED].operation, 'add');
  assert.equal(PROCORE.members[ADDED].accepted_sha256, section.added[ADDED]);
  assert.equal(procoreBefore(ADDED, mainBytes(ADDED)), null);
  assert.equal(procorePanelRowPre(overlayPlan.members[ADDED]).operation, 'add');
  assert.equal(procorePanelRowPre(overlayPlan.members[ADDED]).accepted_sha256, section.added[ADDED]);
  assert.equal(procorePanelRowPre(overlayPlan.members[ADDED]).manifest, PROCORE_MANIFEST);
  assert.ok(overlayPlan.order.indexOf(ADDED) >= 0 && overlayPlan.order.indexOf(ADDED) < overlayPlan.order.indexOf(ROUTER));
  // No earlier rebuild section, in either environment, lists the new bytes or the new file. The nineteenth production section
  // (inspect 50119923177, which names this apply as its staging acceptance; history[18] since the twentieth, inspect
  // 50316872565) lists the same member and addition, from the same live bytes.
  const nineteenthProduction = raw.environments.production.history[18];
  assert.deepEqual(nineteenthProduction.members[ROUTER], member);
  assert.equal(nineteenthProduction.added[ADDED], section.added[ADDED]);
  assert.equal(nineteenthProduction.inspect.staging_acceptance, staging.applied.run_url);
  assert.equal(nineteenthProduction.inspect.candidate_zip_sha256, staging.applied.candidate_zip_sha256);
  for (const other of [...raw.environments.staging.history.slice(0, 31), ...raw.environments.production.history.slice(0, 18)]) {
    assert.notEqual(other.members?.[ROUTER]?.accepted_sha256, member.accepted_sha256);
    assert.equal(other.members?.[ADDED], undefined);
    assert.equal(other.added?.[ADDED], undefined);
    assert.equal(other.removed?.[ADDED], undefined);
  }
  // Where the live hash comes from: the twenty-fourth staging section's accepted bytes, which no later staging section lists,
  // and the bytes the sixteenth production section (history[15], apply 49696437587) put live, which the overlay row expects live.
  assert.equal(member.live_sha256, twentyFourth.members[ROUTER].accepted_sha256);
  for (const between of raw.environments.staging.history.slice(24, 31)) {
    assert.equal(between.members[ROUTER], undefined);
    assert.equal(between.added[ROUTER], undefined);
    assert.equal(between.removed[ROUTER], undefined);
  }
  assert.equal(raw.environments.production.history[15].applied.run_id, '49696437587');
  assert.equal(raw.environments.production.history[15].members[ROUTER].accepted_sha256, member.live_sha256);
  // What the inspect read, replayed: against the applied thirty-first section, which lists neither file, the live package
  // and main's candidate stop as unlisted_change for app-services.mjs and unlisted_add for procore.mjs. There is no
  // live_mismatch: the three files that section changed are among the same.
  const live = { [ROUTER]: member.live_sha256 };
  const candidate = { [ROUTER]: member.accepted_sha256, [ADDED]: section.added[ADDED] };
  const carried = Object.fromEntries(Object.entries(thirtyFirst.members).map(([name, entry]) => [name, entry.accepted_sha256]));
  assert.deepEqual(Object.keys(carried), ['providers/production/moov-send.mjs', 'tenant-billing-engine.mjs', 'tenant-fee-invoice-email.mjs']);
  assert.equal(thirtyFirst.members[ROUTER], undefined);
  assert.equal(thirtyFirst.added[ADDED], undefined);
  const thirtyFirstPlan = { environments: { staging: { function_name: raw.environments.staging.function_name, ...thirtyFirst } } };
  const asInspected = evaluateRebuild({ plan: thirtyFirstPlan, environment: 'staging', liveMemberHashes: { ...live, ...carried }, candidateMemberHashes: { ...candidate, ...carried }, liveInventory: {}, candidateInventory: {} });
  assert.equal(asInspected.ok, false);
  assert.deepEqual(asInspected.details.problems.map((p) => [p.code, p.reason, p.name]), [
    ['SOURCE_RECONCILIATION_REQUIRED', 'unlisted_change', ROUTER],
    ['SOURCE_RECONCILIATION_REQUIRED', 'unlisted_add', ADDED],
  ]);
  assert.equal(asInspected.details.problems[0].live_sha256, member.live_sha256);
  assert.equal(asInspected.details.problems[0].candidate_sha256, member.accepted_sha256);
  assert.equal(asInspected.details.problems[1].candidate_sha256, section.added[ADDED]);
  // The recorded section still makes the inspected live package READY, not BLOCKED; another live hash is a collision.
  const thirtySecondPlan = { environments: { staging: { function_name: raw.environments.staging.function_name, ...staging } } };
  const result = evaluateRebuild({ plan: thirtySecondPlan, environment: 'staging', liveMemberHashes: { ...live, ...carried }, candidateMemberHashes: { ...candidate, ...carried }, liveInventory: {}, candidateInventory: {} });
  assert.equal(result.ok, true, result.message);
  assert.equal(result.details.state, 'READY');
  const drifted = evaluateRebuild({ plan: thirtySecondPlan, environment: 'staging', liveMemberHashes: { [ROUTER]: 'c'.repeat(64) }, candidateMemberHashes: candidate, liveInventory: {}, candidateInventory: {} });
  assert.equal(drifted.ok, false);
  assert.equal(drifted.code, 'DEPLOYMENT_COLLISION');
  // Another changed member, addition or dependency still blocks.
  const extra = evaluateRebuild({ plan: thirtySecondPlan, environment: 'staging', liveMemberHashes: { ...live, 'workflow-rpc.mjs': 'a'.repeat(64) }, candidateMemberHashes: { ...candidate, 'workflow-rpc.mjs': 'b'.repeat(64) }, liveInventory: {}, candidateInventory: {} });
  assert.equal(extra.ok, false);
  assert.equal(extra.code, 'SOURCE_RECONCILIATION_REQUIRED');
  assert.deepEqual(extra.details.problems.map((p) => p.reason), ['unlisted_change']);
  const extraAdd = evaluateRebuild({ plan: thirtySecondPlan, environment: 'staging', liveMemberHashes: live, candidateMemberHashes: { ...candidate, 'bedrock.mjs': 'a'.repeat(64) }, liveInventory: {}, candidateInventory: {} });
  assert.equal(extraAdd.ok, false);
  assert.deepEqual(extraAdd.details.problems.map((p) => p.reason), ['unlisted_add']);
  const dep = evaluateRebuild({ plan: thirtySecondPlan, environment: 'staging', liveMemberHashes: live, candidateMemberHashes: candidate, liveInventory: { 'node_modules/@smithy/types': '4.17.2' }, candidateInventory: { 'node_modules/@smithy/types': '4.22.0' } });
  assert.equal(dep.ok, false);
  assert.equal(dep.code, 'SOURCE_RECONCILIATION_REQUIRED');
  assert.deepEqual(dep.details.problems.map((p) => p.reason), ['unlisted_dependency_change']);
});

test('the staging history keeps the thirty-first section (inspect 50069763626, apply 50078838519): the wallet-aware payout speeds rebuild (3 changed, 0 added, 0 removed, no dependency change)', () => {
  const raw = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/lambda-rebuild-plan.json'), 'utf8'));
  // The thirty-second section (inspect 50114434679) moved the thirty-first into history[30] verbatim.
  const staging = raw.environments.staging.history[30];
  const thirtieth = raw.environments.staging.history[29];
  const twentySeventh = raw.environments.staging.history[26];
  const eighth = raw.environments.staging.history[7];
  // Applied 2026-12-17 (run 50078838519, job 154393735447) with the phrase "DEPLOY FULL API PACKAGE TO STAGING". The staging
  // acceptance is the guarded apply and its verification.
  assert.equal(staging.status, 'applied');
  assert.equal(staging.applied.run_id, '50078838519');
  assert.equal(staging.applied.run_url, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/50078838519');
  assert.equal(staging.applied.main_commit, '33f7e4faf2c911bd286780cb3e3f7dde0ef1b96c');
  assert.equal(staging.applied.approval_phrase, 'DEPLOY FULL API PACKAGE TO STAGING');
  assert.equal(staging.applied.code_sha256_before, staging.inspect.live_code_sha256);
  assert.equal(staging.applied.revision_id_before, staging.inspect.live_revision_id);
  assert.equal(staging.applied.candidate_zip_sha256, staging.inspect.candidate_zip_sha256);
  assert.equal(staging.applied.code_sha256_after, 'mdsjFQ81hgdk2SYpMV88NNktpaVqTiFpulg5M4Xmm8I=');
  // The after read and the verify step's RevisionId, not the in-progress one the update returned (cb2b6527...).
  assert.equal(staging.applied.revision_id_after, 'f2779aa0-f10a-4c16-84cc-471e7e428060');
  assert.equal(staging.applied.applied_at, '2026-12-17T14:42:47.635Z');
  assert.equal(staging.applied.state, 'VERIFIED');
  assert.deepEqual(staging.applied.smoke, ['/health', '/db-health', '/db-readonly-validate']);
  // A Lambda CodeSha256 is the base64 of the package's SHA-256: the live package is the candidate ZIP.
  assert.equal(Buffer.from(staging.applied.code_sha256_after, 'base64').toString('hex'), staging.applied.candidate_zip_sha256);
  for (const evidence of ['#2528', '#2532', '33f7e4faf', 'af79521b', 'Merge both when green and deploy to staging', '154393735447', '24 of 24', 'github-staging-rebuild-50078838519', '786bceb572d24f04f5dce7d0b7ba959a1f38cf55fec469cb5771f70f058bbc25', 'cb2b6527-6830-4e24-a0a0-94df3ef0b527', 'f2942f4811506d51356ea0e8486db88ddb57b9e9f06ae3115276f17e7094b94d', '6807 members', 'same 54 variable names', 'answered 200 ok for /health, /db-health and /db-readonly-validate', 'Not verified by this record']) {
    assert.ok(staging.applied.notes.includes(evidence), evidence);
  }
  assert.equal(raw.environments.staging.history.length, 42);
  assert.equal(thirtieth.inspect.run_id, '49956447868');
  assert.equal(thirtieth.applied.run_id, '49961053513');
  assert.equal(twentySeventh.inspect.run_id, '49648041013');
  assert.equal(twentySeventh.applied.run_id, '49651323633');
  assert.equal(eighth.inspect.run_id, '43602853354');
  assert.equal(eighth.applied.run_id, '43604345243');
  assert.equal(staging.inspect.run_id, '50069763626');
  assert.equal(staging.inspect.run_url, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/50069763626');
  assert.equal(staging.inspect.main_commit, '1745dffc37857452556510d27ad3faa5eff2f61a');
  assert.equal(staging.inspect.candidate_zip_sha256, '99db23150f35860764d92629315f3c34d92da5a56a4e2169ba58393385e69bc2');
  assert.equal(staging.inspect.live_member_count, 6807);
  assert.equal(staging.inspect.candidate_member_count, 6807);
  assert.equal(staging.inspect.same, 228);
  assert.equal(staging.inspect.changed, 3);
  assert.equal(staging.inspect.added, 0);
  assert.equal(staging.inspect.removed, 0);
  assert.deepEqual(staging.inspect.dependency_counts, { live: 54, candidate: 54 });
  // The live package is the thirtieth apply's: nothing moved the code or the configuration in between.
  assert.equal(staging.inspect.live_code_sha256, 'eUQKfZgjBGXX7flgV4RGPx4EbELrPKXwX8b8xE497QA=');
  assert.equal(staging.inspect.live_code_sha256, thirtieth.applied.code_sha256_after);
  assert.equal(staging.inspect.live_revision_id, '8c49a059-0be9-473d-b042-d12f6a859a6c');
  assert.equal(staging.inspect.live_revision_id, thirtieth.applied.revision_id_after);
  for (const evidence of [
    '#2528', '1745dffc3', '#2527', 'f1571e4f4', 'cc7921a2', '8 of 8 checks green',
    'If the system sees that the wallet has enough money can it show same day and next day disbursements but if it sees there is not enough money in wallet it shows standard disbursement?',
    '$1.00 / $0.75 / $0.50', 'Same Day if funded', 'Merge both when green and deploy to staging', '154361904811', 'BLOCKED with 3 problems',
    'SOURCE_RECONCILIATION_REQUIRED unlisted_change providers/production/moov-send.mjs', 'Why unlisted_change and no live_mismatch', 'no DEPLOYMENT_COLLISION',
    'history[29]', 'history[26]', 'history[7]', '1745dffc3^1, f1571e4f4', '49696437587', '43606264549', '3f888db79', 'are overlay members',
    'the thirtieth apply\'s code_sha256_after and revision_id_after (apply 49961053513)', 'SQL 198 is not on main',
    'answered 200 ok for /health, /db-health and /db-readonly-validate', 'expected_live_code_sha256 eUQKfZgjBGXX7flgV4RGPx4EbELrPKXwX8b8xE497QA=',
    'which the owner has not given yet', 'Planning only until applied', 'Not verified by this record', 'Production does not have these bytes',
  ]) {
    assert.ok(staging.inspect.notes.includes(evidence), evidence);
  }
  assert.ok(staging.inspect.notes.includes(WALLET_SPEEDS_MANIFEST));
  const section = staging;
  const NAMES = ['providers/production/moov-send.mjs', 'tenant-billing-engine.mjs', 'tenant-fee-invoice-email.mjs'];
  assert.deepEqual(Object.keys(section.members), NAMES);
  assert.deepEqual(section.added, {});
  assert.deepEqual(section.removed, {});
  assert.deepEqual(section.dependencies, { added: {}, removed: {}, changed: {} });
  assert.equal(WALLET_SPEEDS.deploy_authorized, false);
  assert.deepEqual(Object.keys(WALLET_SPEEDS.members), NAMES);
  const overlayPlan = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/production-api-overlay-plan.json'), 'utf8'));
  for (const NAME of NAMES) {
    // Accepted is main's bytes and the wallet-aware payout speeds plan's; live is main's bytes before that plan.
    // (Main's bytes read before the partner saved account plan, 2026-12-19, which moved moov-send.mjs on.)
    const member = section.members[NAME];
    assert.equal(member.accepted_sha256, partnerSavedBefore(NAME, mainBytes(NAME)));
    assert.notEqual(member.live_sha256, member.accepted_sha256);
    assert.equal(WALLET_SPEEDS.members[NAME].operation, 'replace');
    assert.equal(WALLET_SPEEDS.members[NAME].accepted_sha256, member.accepted_sha256);
    assert.equal(walletSpeedsBefore(NAME, mainBytes(NAME)), member.live_sha256);
    assert.ok(staging.inspect.notes.includes(`${NAME} ${member.live_sha256.slice(0, 8)}... -> ${member.accepted_sha256.slice(0, 8)}...`), NAME);
    // An overlay member: the production overlay plan's row accepts the same bytes, planning only (read as it stood before
    // the partner saved account plan, 2026-12-19, which moved moov-send.mjs on).
    assert.equal(partnerSavedRowPre(overlayPlan.members[NAME]).accepted_sha256, member.accepted_sha256);
    assert.equal(partnerSavedRowPre(overlayPlan.members[NAME]).manifest, WALLET_SPEEDS_MANIFEST);
    assert.equal(overlayPlan.order.includes(NAME), true);
    // No earlier rebuild section, in either environment, lists the new bytes. The nineteenth production section (inspect
    // 50119923177; history[18] since the twentieth, inspect 50316872565) lists the same member, from the same live bytes; its
    // staging acceptance is the thirty-second staging apply (50118593579), which carried these bytes among its same.
    assert.deepEqual(raw.environments.production.history[18].members[NAME], member);
    for (const other of [raw.environments.staging, ...raw.environments.staging.history.filter((entry) => entry !== staging), raw.environments.production, ...raw.environments.production.history.slice(0, 18)]) {
      assert.notEqual(other.members?.[NAME]?.accepted_sha256, member.accepted_sha256);
      assert.notEqual(other.added?.[NAME], member.accepted_sha256);
    }
  }
  // Where the live hashes come from. moov-send.mjs: the twenty-seventh staging section's accepted bytes, which no later
  // staging section lists, and the bytes the sixteenth production section (history[15], apply 49696437587) put live, which the
  // overlay row expects live.
  const SEND = 'providers/production/moov-send.mjs';
  assert.equal(section.members[SEND].live_sha256, twentySeventh.members[SEND].accepted_sha256);
  assert.equal(raw.environments.production.history[15].applied.run_id, '49696437587');
  assert.equal(raw.environments.production.history[15].members[SEND].accepted_sha256, section.members[SEND].live_sha256);
  // (The row as it stood before the partner saved account plan, 2026-12-19, which moved moov-send.mjs on.)
  assert.equal(partnerSavedRowPre(overlayPlan.members[SEND]).expected_live_sha256, section.members[SEND].live_sha256);
  // tenant-billing-engine.mjs: the eighth staging section's accepted bytes, which no later staging section lists, and the bytes
  // the eighth production section (history[7], apply 43606264549) put live: the no additional-check charge plan's accepted
  // bytes, which the wallet-aware payout speeds plan supersedes (its overlay row still expects that plan's live bytes).
  const ENGINE = 'tenant-billing-engine.mjs';
  assert.equal(section.members[ENGINE].live_sha256, eighth.members[ENGINE].accepted_sha256);
  assert.equal(raw.environments.production.history[7].applied.run_id, '43606264549');
  assert.equal(raw.environments.production.history[7].members[ENGINE].accepted_sha256, section.members[ENGINE].live_sha256);
  assert.equal(walletSpeedsSuperseded(ENGINE).accepted_sha256, section.members[ENGINE].live_sha256);
  assert.equal(overlayPlan.members[ENGINE].expected_live_sha256, WALLET_SPEEDS.members[ENGINE].live_sha256);
  assert.notEqual(overlayPlan.members[ENGINE].expected_live_sha256, section.members[ENGINE].live_sha256);
  // tenant-fee-invoice-email.mjs: no rebuild section in either environment lists it; its live bytes are the ones the overlay
  // row expects live.
  const EMAIL = 'tenant-fee-invoice-email.mjs';
  assert.equal(overlayPlan.members[EMAIL].expected_live_sha256, section.members[EMAIL].live_sha256);
  for (const [NAME, from] of [[SEND, 27], [ENGINE, 8], [EMAIL, 0]]) {
    for (const between of raw.environments.staging.history.slice(from, 30)) {
      assert.equal(between.members[NAME], undefined, NAME);
      assert.equal(between.added[NAME], undefined, NAME);
      assert.equal(between.removed[NAME], undefined, NAME);
    }
  }
  // (The nineteenth production section, inspect 50119923177, history[18], lists it, from these live bytes; no other one does.)
  for (const other of [raw.environments.production, ...raw.environments.production.history.slice(0, 18)]) {
    assert.equal(other.members?.[EMAIL], undefined);
    assert.equal(other.added?.[EMAIL], undefined);
  }
  // What the inspect read, replayed: against the applied thirtieth section, which lists none of the three files, the live
  // package and main's candidate stop as unlisted_change for the three alone. There is no live_mismatch: the file that
  // section changed is among the same.
  const live = Object.fromEntries(NAMES.map((name) => [name, section.members[name].live_sha256]));
  const candidate = Object.fromEntries(NAMES.map((name) => [name, section.members[name].accepted_sha256]));
  const carried = Object.fromEntries(Object.entries(thirtieth.members).map(([name, entry]) => [name, entry.accepted_sha256]));
  assert.deepEqual(Object.keys(carried), ['invoice-provider.mjs']);
  for (const name of NAMES) assert.equal(thirtieth.members[name], undefined);
  const thirtiethPlan = { environments: { staging: { function_name: raw.environments.staging.function_name, ...thirtieth } } };
  const asInspected = evaluateRebuild({ plan: thirtiethPlan, environment: 'staging', liveMemberHashes: { ...live, ...carried }, candidateMemberHashes: { ...candidate, ...carried }, liveInventory: {}, candidateInventory: {} });
  assert.equal(asInspected.ok, false);
  assert.deepEqual(asInspected.details.problems.map((p) => [p.code, p.reason, p.name]), NAMES.map((name) => ['SOURCE_RECONCILIATION_REQUIRED', 'unlisted_change', name]));
  for (const [i, name] of NAMES.entries()) {
    assert.equal(asInspected.details.problems[i].live_sha256, live[name]);
    assert.equal(asInspected.details.problems[i].candidate_sha256, candidate[name]);
  }
  // The recorded section still makes the inspected live package READY, not BLOCKED; another live hash is a collision.
  const thirtyFirstPlan = { environments: { staging: { function_name: raw.environments.staging.function_name, ...staging } } };
  const result = evaluateRebuild({ plan: thirtyFirstPlan, environment: 'staging', liveMemberHashes: { ...live, ...carried }, candidateMemberHashes: { ...candidate, ...carried }, liveInventory: {}, candidateInventory: {} });
  assert.equal(result.ok, true, result.message);
  assert.equal(result.details.state, 'READY');
  const drifted = evaluateRebuild({ plan: thirtyFirstPlan, environment: 'staging', liveMemberHashes: { ...live, [ENGINE]: 'c'.repeat(64) }, candidateMemberHashes: candidate, liveInventory: {}, candidateInventory: {} });
  assert.equal(drifted.ok, false);
  assert.equal(drifted.code, 'DEPLOYMENT_COLLISION');
  // The billing engine bytes the overlay row expects live (5859fc13...) are not the rebuild's live bytes: a collision too.
  const overlayLive = evaluateRebuild({ plan: thirtyFirstPlan, environment: 'staging', liveMemberHashes: { ...live, [ENGINE]: overlayPlan.members[ENGINE].expected_live_sha256 }, candidateMemberHashes: candidate, liveInventory: {}, candidateInventory: {} });
  assert.equal(overlayLive.ok, false);
  assert.equal(overlayLive.code, 'DEPLOYMENT_COLLISION');
  // Another changed member, addition or dependency still blocks.
  const extra = evaluateRebuild({ plan: thirtyFirstPlan, environment: 'staging', liveMemberHashes: { ...live, 'workflow-rpc.mjs': 'a'.repeat(64) }, candidateMemberHashes: { ...candidate, 'workflow-rpc.mjs': 'b'.repeat(64) }, liveInventory: {}, candidateInventory: {} });
  assert.equal(extra.ok, false);
  assert.equal(extra.code, 'SOURCE_RECONCILIATION_REQUIRED');
  assert.deepEqual(extra.details.problems.map((p) => p.reason), ['unlisted_change']);
  const extraAdd = evaluateRebuild({ plan: thirtyFirstPlan, environment: 'staging', liveMemberHashes: live, candidateMemberHashes: { ...candidate, 'bedrock.mjs': 'a'.repeat(64) }, liveInventory: {}, candidateInventory: {} });
  assert.equal(extraAdd.ok, false);
  assert.deepEqual(extraAdd.details.problems.map((p) => p.reason), ['unlisted_add']);
  const dep = evaluateRebuild({ plan: thirtyFirstPlan, environment: 'staging', liveMemberHashes: live, candidateMemberHashes: candidate, liveInventory: { 'node_modules/@smithy/types': '4.17.2' }, candidateInventory: { 'node_modules/@smithy/types': '4.22.0' } });
  assert.equal(dep.ok, false);
  assert.equal(dep.code, 'SOURCE_RECONCILIATION_REQUIRED');
  assert.deepEqual(dep.details.problems.map((p) => p.reason), ['unlisted_dependency_change']);
});

test('the staging history keeps the thirtieth section (inspect 49956447868, apply 49961053513): the invoice branded link rebuild (1 changed, 0 added, 0 removed, no dependency change)', () => {
  const raw = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/lambda-rebuild-plan.json'), 'utf8'));
  // The thirty-first section (inspect 50069763626) moved the thirtieth into history[29] verbatim.
  const staging = raw.environments.staging.history[29];
  const twentyNinth = raw.environments.staging.history[28];
  const twelfth = raw.environments.staging.history[11];
  // Applied 2026-12-17 (run 49961053513, job 153996149869) with the phrase "DEPLOY FULL API PACKAGE TO STAGING". The staging
  // acceptance is the guarded apply and its verification.
  assert.equal(staging.status, 'applied');
  assert.equal(staging.applied.run_id, '49961053513');
  assert.equal(staging.applied.run_url, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/49961053513');
  assert.equal(staging.applied.main_commit, 'c2307f3f9f078f893884a97a911e3e2e88c6bab9');
  assert.equal(staging.applied.approval_phrase, 'DEPLOY FULL API PACKAGE TO STAGING');
  assert.equal(staging.applied.code_sha256_before, staging.inspect.live_code_sha256);
  assert.equal(staging.applied.revision_id_before, staging.inspect.live_revision_id);
  assert.equal(staging.applied.candidate_zip_sha256, staging.inspect.candidate_zip_sha256);
  assert.equal(staging.applied.code_sha256_after, 'eUQKfZgjBGXX7flgV4RGPx4EbELrPKXwX8b8xE497QA=');
  // The after read and the verify step's RevisionId, not the in-progress one the update returned (50acda2d...).
  assert.equal(staging.applied.revision_id_after, '8c49a059-0be9-473d-b042-d12f6a859a6c');
  assert.equal(staging.applied.applied_at, '2026-12-17T02:39:47.274Z');
  assert.equal(staging.applied.state, 'VERIFIED');
  assert.deepEqual(staging.applied.smoke, ['/health', '/db-health', '/db-readonly-validate']);
  // A Lambda CodeSha256 is the base64 of the package's SHA-256: the live package is the candidate ZIP.
  assert.equal(Buffer.from(staging.applied.code_sha256_after, 'base64').toString('hex'), staging.applied.candidate_zip_sha256);
  for (const evidence of ['#2499', '#2519', 'c2307f3f9', '96530a81', 'Merge 2519 and deploy', '153996149869', '24 of 24', 'github-staging-rebuild-49961053513', '80500149c1806342caac4665afffc5ed902f55c648ad33f7b42a9f4cd4ef5a48', '50acda2d-537d-40b5-93c4-5d6dc4f53201', 'f2942f4811506d51356ea0e8486db88ddb57b9e9f06ae3115276f17e7094b94d', '6807 members', 'same 54 variable names', '49955397158', 'answered 200 ok for /health, /db-health and /db-readonly-validate', 'Not verified by this record']) {
    assert.ok(staging.applied.notes.includes(evidence), evidence);
  }
  assert.equal(raw.environments.staging.history.length, 42);
  assert.equal(twentyNinth.inspect.run_id, '49840598166');
  assert.equal(twentyNinth.applied.run_id, '49846230950');
  assert.equal(twelfth.inspect.run_id, '47203539094');
  assert.equal(twelfth.applied.run_id, '47207215857');
  assert.equal(staging.inspect.run_id, '49956447868');
  assert.equal(staging.inspect.run_url, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/49956447868');
  assert.equal(staging.inspect.main_commit, '6084f7c17612801c88408a5d0e76e043589bf1ed');
  assert.equal(staging.inspect.candidate_zip_sha256, '79440a7d98230465d7edf9605784463f1e046c42eb3ca5f05fc6fcc44e3ded00');
  assert.equal(staging.inspect.live_member_count, 6807);
  assert.equal(staging.inspect.candidate_member_count, 6807);
  assert.equal(staging.inspect.same, 230);
  assert.equal(staging.inspect.changed, 1);
  assert.equal(staging.inspect.added, 0);
  assert.equal(staging.inspect.removed, 0);
  assert.deepEqual(staging.inspect.dependency_counts, { live: 54, candidate: 54 });
  // The live package is not the twenty-ninth apply's: two guarded staging overlay applies for the sweep save (49864019372,
  // then 49864288861) moved it in between; the runs' own before and after reads are in the notes.
  assert.equal(staging.inspect.live_code_sha256, 'Eb7ed3akQD0pvb1G7yIhutewVXIPl1Vy/LVaQKl0QCY=');
  assert.notEqual(staging.inspect.live_code_sha256, twentyNinth.applied.code_sha256_after);
  assert.equal(staging.inspect.live_revision_id, 'f7ec0005-e2bb-4328-a175-fec2ad1842e7');
  assert.notEqual(staging.inspect.live_revision_id, twentyNinth.applied.revision_id_after);
  for (const evidence of [
    '#2499', '6084f7c17', 'we can remove powered by Moov and have customers see each tenants name?', 'Page and both links', 'Merge it',
    'Start staging website', '49955397158', 'Start staging api', '153980719600', 'BLOCKED with 1 problem',
    'SOURCE_RECONCILIATION_REQUIRED unlisted_change invoice-provider.mjs', 'Why unlisted_change and no live_mismatch', 'no DEPLOYMENT_COLLISION',
    'history[28]', 'history[11]', 'a01dc7fb^1', '47216240312', 'is not an overlay member',
    `49864019372 (job 153656212164, providers/parity/moov-onboard.mjs; CodeSha256 ${twentyNinth.applied.code_sha256_after.slice(0, 8)}... RevisionId ${twentyNinth.applied.revision_id_after.slice(0, 8)}...`,
    '49864288861 (job 153657173026, providers.mjs', `${staging.inspect.live_revision_id.slice(0, 8)}...)`, '49806584563',
    'answered 200 ok for /health, /db-health and /db-readonly-validate', 'expected_live_code_sha256 Eb7ed3akQD0pvb1G7yIhutewVXIPl1Vy/LVaQKl0QCY=',
    'which the owner has not given yet', 'Planning only until applied', 'Not verified by this record', 'Production does not have these bytes',
  ]) {
    assert.ok(staging.inspect.notes.includes(evidence), evidence);
  }
  assert.ok(staging.inspect.notes.includes(INVOICE_LINK_MANIFEST));
  const section = staging;
  const NAME = 'invoice-provider.mjs';
  assert.deepEqual(Object.keys(section.members), [NAME]);
  assert.deepEqual(section.added, {});
  assert.deepEqual(section.removed, {});
  assert.deepEqual(section.dependencies, { added: {}, removed: {}, changed: {} });
  // Accepted is main's bytes and the invoice branded link plan's; live is that plan's live, the bytes before it.
  const member = section.members[NAME];
  assert.equal(member.accepted_sha256, mainBytes(NAME));
  assert.notEqual(member.live_sha256, member.accepted_sha256);
  assert.equal(INVOICE_LINK.deploy_authorized, false);
  assert.deepEqual(Object.keys(INVOICE_LINK.members), [NAME]);
  assert.equal(INVOICE_LINK.members[NAME].operation, 'replace');
  assert.equal(INVOICE_LINK.members[NAME].accepted_sha256, member.accepted_sha256);
  assert.equal(INVOICE_LINK.members[NAME].live_sha256, member.live_sha256);
  assert.equal(invoiceLinkBefore(NAME, mainBytes(NAME)), member.live_sha256);
  assert.ok(staging.inspect.notes.includes(`${NAME} ${member.live_sha256.slice(0, 8)}... -> ${member.accepted_sha256.slice(0, 8)}...`));
  // Where the live hash comes from: the twelfth staging section's accepted bytes, which no later staging section lists, and
  // the bytes the twelfth production section (history[11], applied by run 47216240312) put live.
  assert.equal(member.live_sha256, twelfth.members[NAME].accepted_sha256);
  for (const between of raw.environments.staging.history.slice(12, 29)) {
    assert.equal(between.members[NAME], undefined);
    assert.equal(between.added[NAME], undefined);
    assert.equal(between.removed[NAME], undefined);
  }
  const twelfthProduction = raw.environments.production.history[11];
  assert.equal(twelfthProduction.applied.run_id, '47216240312');
  assert.equal(twelfthProduction.members[NAME].accepted_sha256, member.live_sha256);
  // Not an overlay member: a rebuild is the only way it reaches a function.
  const overlayPlan = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/production-api-overlay-plan.json'), 'utf8'));
  assert.equal(overlayPlan.members[NAME], undefined);
  assert.equal(overlayPlan.order.includes(NAME), false);
  // No earlier rebuild section, in either environment, lists the new bytes. The eighteenth production section (inspect
  // 49966420626, which names this apply as its staging acceptance; history[17] since the nineteenth, inspect 50119923177) lists
  // the same member, from the same live bytes.
  assert.deepEqual(raw.environments.production.history[17].members[NAME], member);
  assert.equal(raw.environments.production.history[17].inspect.staging_acceptance, staging.applied.run_url);
  assert.equal(raw.environments.production.history[17].inspect.candidate_zip_sha256, staging.applied.candidate_zip_sha256);
  assertEighteenthProductionApplied(raw);
  for (const other of [raw.environments.staging, ...raw.environments.staging.history.filter((entry) => entry !== staging), raw.environments.production, ...raw.environments.production.history.slice(0, 17)]) {
    assert.notEqual(other.members?.[NAME]?.accepted_sha256, member.accepted_sha256);
    // (The first production section added the file, with older bytes.)
    assert.notEqual(other.added?.[NAME], member.accepted_sha256);
  }
  // What the inspect read, replayed: against the applied twenty-ninth section, which does not list the file, the live package
  // and main's candidate stop as unlisted_change for invoice-provider.mjs alone. There is no live_mismatch: the file that
  // section changed is among the same.
  const live = { [NAME]: member.live_sha256 };
  const candidate = { [NAME]: member.accepted_sha256 };
  const carried = Object.fromEntries(Object.entries(twentyNinth.members).map(([name, entry]) => [name, entry.accepted_sha256]));
  assert.deepEqual(Object.keys(carried), ['endorsement-composite.mjs']);
  assert.equal(twentyNinth.members[NAME], undefined);
  const twentyNinthPlan = { environments: { staging: { function_name: raw.environments.staging.function_name, ...twentyNinth } } };
  const asInspected = evaluateRebuild({ plan: twentyNinthPlan, environment: 'staging', liveMemberHashes: { ...live, ...carried }, candidateMemberHashes: { ...candidate, ...carried }, liveInventory: {}, candidateInventory: {} });
  assert.equal(asInspected.ok, false);
  assert.deepEqual(asInspected.details.problems.map((p) => [p.code, p.reason, p.name]), [
    ['SOURCE_RECONCILIATION_REQUIRED', 'unlisted_change', NAME],
  ]);
  assert.equal(asInspected.details.problems[0].live_sha256, member.live_sha256);
  assert.equal(asInspected.details.problems[0].candidate_sha256, member.accepted_sha256);
  // The recorded section still makes the inspected live package READY, not BLOCKED; another live hash is a collision.
  const thirtiethPlan = { environments: { staging: { function_name: raw.environments.staging.function_name, ...staging } } };
  const result = evaluateRebuild({ plan: thirtiethPlan, environment: 'staging', liveMemberHashes: { ...live, ...carried }, candidateMemberHashes: { ...candidate, ...carried }, liveInventory: {}, candidateInventory: {} });
  assert.equal(result.ok, true, result.message);
  assert.equal(result.details.state, 'READY');
  const drifted = evaluateRebuild({ plan: thirtiethPlan, environment: 'staging', liveMemberHashes: { [NAME]: 'c'.repeat(64) }, candidateMemberHashes: candidate, liveInventory: {}, candidateInventory: {} });
  assert.equal(drifted.ok, false);
  assert.equal(drifted.code, 'DEPLOYMENT_COLLISION');
  // Another changed member, addition or dependency still blocks.
  const extra = evaluateRebuild({ plan: thirtiethPlan, environment: 'staging', liveMemberHashes: { ...live, 'workflow-rpc.mjs': 'a'.repeat(64) }, candidateMemberHashes: { ...candidate, 'workflow-rpc.mjs': 'b'.repeat(64) }, liveInventory: {}, candidateInventory: {} });
  assert.equal(extra.ok, false);
  assert.equal(extra.code, 'SOURCE_RECONCILIATION_REQUIRED');
  assert.deepEqual(extra.details.problems.map((p) => p.reason), ['unlisted_change']);
  const extraAdd = evaluateRebuild({ plan: thirtiethPlan, environment: 'staging', liveMemberHashes: live, candidateMemberHashes: { ...candidate, 'bedrock.mjs': 'a'.repeat(64) }, liveInventory: {}, candidateInventory: {} });
  assert.equal(extraAdd.ok, false);
  assert.deepEqual(extraAdd.details.problems.map((p) => p.reason), ['unlisted_add']);
  const dep = evaluateRebuild({ plan: thirtiethPlan, environment: 'staging', liveMemberHashes: live, candidateMemberHashes: candidate, liveInventory: { 'node_modules/@smithy/types': '4.17.2' }, candidateInventory: { 'node_modules/@smithy/types': '4.22.0' } });
  assert.equal(dep.ok, false);
  assert.equal(dep.code, 'SOURCE_RECONCILIATION_REQUIRED');
  assert.deepEqual(dep.details.problems.map((p) => p.reason), ['unlisted_dependency_change']);
});

test('the staging history keeps the twenty-ninth section (inspect 49840598166, apply 49846230950): the endorsement stamp grows the box rebuild (1 changed, 0 added, 0 removed, no dependency change)', () => {
  const raw = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/lambda-rebuild-plan.json'), 'utf8'));
  // The thirtieth section (inspect 49956447868) moved the twenty-ninth into history[28] verbatim.
  const staging = raw.environments.staging.history[28];
  const twentyEighth = raw.environments.staging.history[27];
  const twentySecond = raw.environments.staging.history[21];
  // Applied 2026-12-16 (run 49846230950, job 153592875738) with the phrase "DEPLOY FULL API PACKAGE TO STAGING". The staging
  // acceptance is the guarded apply and its verification.
  assert.equal(staging.status, 'applied');
  assert.equal(staging.applied.run_id, '49846230950');
  assert.equal(staging.applied.run_url, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/49846230950');
  assert.equal(staging.applied.main_commit, '651ff717b469666774abcc24198c8916fd5e03cc');
  assert.equal(staging.applied.approval_phrase, 'DEPLOY FULL API PACKAGE TO STAGING');
  assert.equal(staging.applied.code_sha256_before, staging.inspect.live_code_sha256);
  assert.equal(staging.applied.revision_id_before, staging.inspect.live_revision_id);
  assert.equal(staging.applied.candidate_zip_sha256, staging.inspect.candidate_zip_sha256);
  assert.equal(staging.applied.code_sha256_after, '823HTv7NX3oAbHKcYhM+grYAFGkDAv9SlNtBrhsCn1s=');
  // The after read and the verify step's RevisionId, not the in-progress one the update returned (3ae3ebc6...).
  assert.equal(staging.applied.revision_id_after, 'a8d8d9fc-02c9-4340-b642-c84c77517c13');
  assert.equal(staging.applied.applied_at, '2026-12-16T16:28:09.412Z');
  assert.equal(staging.applied.state, 'VERIFIED');
  assert.deepEqual(staging.applied.smoke, ['/health', '/db-health', '/db-readonly-validate']);
  // A Lambda CodeSha256 is the base64 of the package's SHA-256: the live package is the candidate ZIP.
  assert.equal(Buffer.from(staging.applied.code_sha256_after, 'base64').toString('hex'), staging.applied.candidate_zip_sha256);
  // The seventeenth production section (history[16] since the eighteenth, inspect 49966420626) names this apply as its staging
  // acceptance, with the same candidate ZIP.
  assert.equal(raw.environments.production.history[16].inspect.staging_acceptance, staging.applied.run_url);
  assert.equal(raw.environments.production.history[16].inspect.candidate_zip_sha256, staging.applied.candidate_zip_sha256);
  for (const evidence of ['#2485', '#2486', '651ff717b', '71347fc68', 'Yes, merge both when green and run it', '153592875738', 'github-staging-rebuild-49846230950', '11b52925068e01604bd2f88f165be1fb3a0f955e10ef044e074c3843579ef3b8', '3ae3ebc6-7836-4a29-bc02-a93e6e008720', 'f2942f4811506d51356ea0e8486db88ddb57b9e9f06ae3115276f17e7094b94d', '6807 members', 'same 54 variable names', '49806584563', 'answered 200 ok for /health, /db-health and /db-readonly-validate', 'Not verified by this record']) {
    assert.ok(staging.applied.notes.includes(evidence), evidence);
  }
  assert.equal(raw.environments.staging.history.length, 42);
  assert.equal(twentyEighth.inspect.run_id, '49687536157');
  assert.equal(twentyEighth.applied.run_id, '49692899801');
  assert.equal(twentySecond.inspect.run_id, '49507335695');
  assert.equal(twentySecond.applied.run_id, '49535596847');
  assert.equal(staging.inspect.run_id, '49840598166');
  assert.equal(staging.inspect.run_url, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/49840598166');
  assert.equal(staging.inspect.main_commit, '5fa12655d6733a6188759ba2f3f9c44ff468f499');
  assert.equal(staging.inspect.candidate_zip_sha256, 'f36dc74efecd5f7a006c729c62133e82b60014690302ff5294db41ae1b029f5b');
  assert.equal(staging.inspect.live_member_count, 6807);
  assert.equal(staging.inspect.candidate_member_count, 6807);
  assert.equal(staging.inspect.same, 230);
  assert.equal(staging.inspect.changed, 1);
  assert.equal(staging.inspect.added, 0);
  assert.equal(staging.inspect.removed, 0);
  assert.deepEqual(staging.inspect.dependency_counts, { live: 54, candidate: 54 });
  // The live package is the twenty-eighth apply's package. Its RevisionId is not that apply's: one staging configuration
  // apply (49806584563, code unchanged) moved it in between, and the configuration plan records it.
  assert.equal(staging.inspect.live_code_sha256, 'eeAS+XMVdr6ac04qEvvKa5Njhkgcug5boFxdhYRGYHo=');
  assert.equal(staging.inspect.live_code_sha256, twentyEighth.applied.code_sha256_after);
  assert.equal(staging.inspect.live_revision_id, 'e3684a92-f8b9-4ac1-9c36-194b1116a52a');
  assert.notEqual(staging.inspect.live_revision_id, twentyEighth.applied.revision_id_after);
  const configStaging = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/lambda-config-plan.json'), 'utf8')).environments.staging;
  const reminderSwitch = [configStaging, ...configStaging.history].find((entry) => entry.applied?.run_id === '49806584563');
  assert.equal(reminderSwitch.applied.revision_id_before, twentyEighth.applied.revision_id_after);
  assert.equal(reminderSwitch.applied.revision_id_after, staging.inspect.live_revision_id);
  assert.equal(reminderSwitch.applied.code_sha256, staging.inspect.live_code_sha256);
  assert.deepEqual(Object.keys(reminderSwitch.applied.applied_change.set), ['AWS_ENDORSEMENT_REMINDERS_ENABLED']);
  for (const evidence of ['#2485', '5fa12655d', 'Is there a way to allow the system to adjust the stamp to fit or if it needs to go outside of the box it can so it doesn\'t get refused', 'Yes build it', 'Yes, merge both when green and run it', '"DEPLOY FULL API PACKAGE TO STAGING" for this staging rebuild', '153572881662', 'BLOCKED with 1 problem', 'SOURCE_RECONCILIATION_REQUIRED unlisted_change endorsement-composite.mjs', 'Why unlisted_change and no live_mismatch', 'no DEPLOYMENT_COLLISION', 'history[27]', 'history[21]', '253492e52', '49806584563', 'AWS_ENDORSEMENT_REMINDERS_ENABLED', 'is an overlay member', 'answered 200 ok for /health, /db-health and /db-readonly-validate', 'DEPLOY FULL API PACKAGE TO STAGING, which the owner gave for this rebuild on 2026-12-16', 'expected_live_code_sha256 eeAS+XMVdr6ac04qEvvKa5Njhkgcug5boFxdhYRGYHo=', 'Planning only until applied', 'Not verified by this record', 'Production does not have these bytes']) {
    assert.ok(staging.inspect.notes.includes(evidence), evidence);
  }
  assert.ok(staging.inspect.notes.includes(STAMP_GROW_MANIFEST));
  const section = staging;
  const NAME = 'endorsement-composite.mjs';
  assert.deepEqual(Object.keys(section.members), [NAME]);
  assert.deepEqual(section.added, {});
  assert.deepEqual(section.removed, {});
  assert.deepEqual(section.dependencies, { added: {}, removed: {}, changed: {} });
  // Accepted is main's bytes and the endorsement stamp grows the box plan's; live is that plan's live, the bytes before it.
  // (Main's bytes read before the pay to the order always plan, 2026-12-18, planning only, which moved the file on.)
  const member = section.members[NAME];
  assert.equal(member.accepted_sha256, payToAlwaysBefore(NAME, mainBytes(NAME)));
  assert.notEqual(member.live_sha256, member.accepted_sha256);
  assert.equal(STAMP_GROW.deploy_authorized, false);
  assert.deepEqual(Object.keys(STAMP_GROW.members), [NAME]);
  assert.equal(STAMP_GROW.members[NAME].operation, 'replace');
  assert.equal(STAMP_GROW.members[NAME].accepted_sha256, member.accepted_sha256);
  assert.equal(STAMP_GROW.members[NAME].live_sha256, member.live_sha256);
  assert.equal(stampGrowBefore(NAME, mainBytes(NAME)), member.live_sha256);
  assert.ok(staging.inspect.notes.includes(`${NAME} ${member.live_sha256.slice(0, 8)}... -> ${member.accepted_sha256.slice(0, 8)}...`));
  // Where the live hash comes from: the twenty-second section's accepted bytes, which no later staging section lists, and the
  // bytes the sixteenth production section (inspect 49693064485, applied by run 49696437587; history[15] since the
  // seventeenth, inspect 49846575163) put live.
  assert.equal(member.live_sha256, twentySecond.members[NAME].accepted_sha256);
  for (const between of raw.environments.staging.history.slice(22, 28)) {
    assert.equal(between.members[NAME], undefined);
    assert.equal(between.added[NAME], undefined);
    assert.equal(between.removed[NAME], undefined);
  }
  assertSixteenthProductionApplied(raw);
  assert.equal(raw.environments.production.history[15].members[NAME].accepted_sha256, member.live_sha256);
  // The file is an overlay member; the overlay plan lists the accepted bytes as planning only, expecting the live bytes.
  const overlayPlan = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/production-api-overlay-plan.json'), 'utf8'));
  assert.ok(overlayPlan.order.includes(NAME));
  assert.ok(!overlayPlan.do_not_overlay.includes(NAME));
  assert.equal(overlayPlan.members[NAME].operation, 'replace');
  // (Read before the seventeenth production rebuild record, 2026-12-16, which put these bytes live: rebuild17RecordRowPre.
  // The committed row expects the accepted bytes and names the applied record.)
  const plannedRow = rebuild17RecordRowPre(overlayPlan.members[NAME]);
  assert.equal(plannedRow.manifest, STAMP_GROW_MANIFEST);
  assert.equal(plannedRow.accepted_sha256, member.accepted_sha256);
  assert.equal(plannedRow.expected_live_sha256, member.live_sha256);
  // (The committed row, read before the pay to the order always plan, 2026-12-18, planning only, which moved it on.)
  const recordedRow = payToAlwaysRowPre(overlayPlan.members[NAME]);
  assert.equal(recordedRow.manifest, REBUILD17_APPLIED_MANIFEST);
  assert.equal(recordedRow.expected_live_sha256, member.accepted_sha256);
  // The seventeenth production section (inspect 49846575163, applied by run 49855695519) accepts the same bytes, from the
  // same live bytes: the candidate this section's staging apply uploaded, which that apply put live. No other rebuild
  // section, in either environment, lists the new bytes.
  // (It is history[16] since the eighteenth, inspect 49966420626.)
  assertSeventeenthProductionApplied(raw);
  assert.deepEqual(raw.environments.production.history[16].members[NAME], member);
  for (const other of [raw.environments.staging, ...raw.environments.staging.history.filter((entry) => entry !== staging), raw.environments.production, ...raw.environments.production.history.slice(0, 16)]) {
    assert.notEqual(other.members?.[NAME]?.accepted_sha256, member.accepted_sha256);
    assert.equal(other.added?.[NAME], undefined);
  }
  // What the inspect read, replayed: against the applied twenty-eighth section, which does not list the file, the live package
  // that section's apply left and main's candidate stop as unlisted_change for endorsement-composite.mjs alone. There is no
  // live_mismatch: the three files that section changed are among the same.
  const live = { [NAME]: member.live_sha256 };
  const candidate = { [NAME]: member.accepted_sha256 };
  const carried = Object.fromEntries(Object.entries(twentyEighth.members).map(([name, entry]) => [name, entry.accepted_sha256]));
  assert.equal(Object.keys(carried).length, 3);
  assert.equal(twentyEighth.members[NAME], undefined);
  const twentyEighthPlan = { environments: { staging: { function_name: raw.environments.staging.function_name, ...twentyEighth } } };
  const asInspected = evaluateRebuild({ plan: twentyEighthPlan, environment: 'staging', liveMemberHashes: { ...live, ...carried }, candidateMemberHashes: { ...candidate, ...carried }, liveInventory: {}, candidateInventory: {} });
  assert.equal(asInspected.ok, false);
  assert.deepEqual(asInspected.details.problems.map((p) => [p.code, p.reason, p.name]), [
    ['SOURCE_RECONCILIATION_REQUIRED', 'unlisted_change', NAME],
  ]);
  assert.equal(asInspected.details.problems[0].live_sha256, member.live_sha256);
  assert.equal(asInspected.details.problems[0].candidate_sha256, member.accepted_sha256);
  // The recorded section still makes the inspected live package READY, not BLOCKED; another live hash is a collision.
  const twentyNinthPlan = { environments: { staging: { function_name: raw.environments.staging.function_name, ...staging } } };
  const result = evaluateRebuild({ plan: twentyNinthPlan, environment: 'staging', liveMemberHashes: { ...live, ...carried }, candidateMemberHashes: { ...candidate, ...carried }, liveInventory: {}, candidateInventory: {} });
  assert.equal(result.ok, true, result.message);
  assert.equal(result.details.state, 'READY');
  const drifted = evaluateRebuild({ plan: twentyNinthPlan, environment: 'staging', liveMemberHashes: { [NAME]: 'c'.repeat(64) }, candidateMemberHashes: candidate, liveInventory: {}, candidateInventory: {} });
  assert.equal(drifted.ok, false);
  assert.equal(drifted.code, 'DEPLOYMENT_COLLISION');
  // Another changed member, addition or dependency still blocks.
  const extra = evaluateRebuild({ plan: twentyNinthPlan, environment: 'staging', liveMemberHashes: { ...live, 'workflow-rpc.mjs': 'a'.repeat(64) }, candidateMemberHashes: { ...candidate, 'workflow-rpc.mjs': 'b'.repeat(64) }, liveInventory: {}, candidateInventory: {} });
  assert.equal(extra.ok, false);
  assert.equal(extra.code, 'SOURCE_RECONCILIATION_REQUIRED');
  assert.deepEqual(extra.details.problems.map((p) => p.reason), ['unlisted_change']);
  const extraAdd = evaluateRebuild({ plan: twentyNinthPlan, environment: 'staging', liveMemberHashes: live, candidateMemberHashes: { ...candidate, 'bedrock.mjs': 'a'.repeat(64) }, liveInventory: {}, candidateInventory: {} });
  assert.equal(extraAdd.ok, false);
  assert.deepEqual(extraAdd.details.problems.map((p) => p.reason), ['unlisted_add']);
  const dep = evaluateRebuild({ plan: twentyNinthPlan, environment: 'staging', liveMemberHashes: live, candidateMemberHashes: candidate, liveInventory: { 'node_modules/@smithy/types': '4.17.2' }, candidateInventory: { 'node_modules/@smithy/types': '4.22.0' } });
  assert.equal(dep.ok, false);
  assert.equal(dep.code, 'SOURCE_RECONCILIATION_REQUIRED');
  assert.deepEqual(dep.details.problems.map((p) => p.reason), ['unlisted_dependency_change']);
});

test('the staging history keeps the twenty-eighth section (inspect 49687536157, apply 49692899801): the Bedrock removal rebuild (3 changed, 0 added, 2 removed, 5 dependencies removed, 7 changed)', () => {
  const raw = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/lambda-rebuild-plan.json'), 'utf8'));
  // The twenty-ninth section (inspect 49840598166) moved the twenty-eighth into history[27] verbatim.
  const staging = raw.environments.staging.history[27];
  const twentySeventh = raw.environments.staging.history[26];
  const seventeenth = raw.environments.staging.history[16];
  // Applied 2026-12-16 (run 49692899801, job 153070848852) with the phrase "DEPLOY FULL API PACKAGE TO STAGING". The staging
  // acceptance is the guarded apply and its verification.
  assert.equal(staging.status, 'applied');
  assert.equal(staging.applied.run_id, '49692899801');
  assert.equal(staging.applied.run_url, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/49692899801');
  assert.equal(staging.applied.main_commit, 'c02cfabbb6e0a3a84e4fc44370636ccb1aa9513f');
  assert.equal(staging.applied.approval_phrase, 'DEPLOY FULL API PACKAGE TO STAGING');
  assert.equal(staging.applied.code_sha256_before, staging.inspect.live_code_sha256);
  assert.equal(staging.applied.revision_id_before, staging.inspect.live_revision_id);
  assert.equal(staging.applied.candidate_zip_sha256, staging.inspect.candidate_zip_sha256);
  assert.equal(staging.applied.code_sha256_after, 'eeAS+XMVdr6ac04qEvvKa5Njhkgcug5boFxdhYRGYHo=');
  // The after read and the verify step's RevisionId, not the in-progress one the update returned (56a8733a...).
  assert.equal(staging.applied.revision_id_after, '8ddfde57-47af-4445-b365-9bbc600bd9f0');
  assert.equal(staging.applied.applied_at, '2026-12-16T01:27:57.376Z');
  assert.equal(staging.applied.state, 'VERIFIED');
  assert.deepEqual(staging.applied.smoke, ['/health', '/db-health', '/db-readonly-validate']);
  // A Lambda CodeSha256 is the base64 of the package's SHA-256: the live package is the candidate ZIP.
  assert.equal(Buffer.from(staging.applied.code_sha256_after, 'base64').toString('hex'), staging.applied.candidate_zip_sha256);
  // The sixteenth production section (history[15] since the seventeenth, inspect 49846575163) names this apply as its staging
  // acceptance, with the same candidate ZIP.
  assert.equal(raw.environments.production.history[15].inspect.staging_acceptance, staging.applied.run_url);
  assert.equal(raw.environments.production.history[15].inspect.candidate_zip_sha256, staging.applied.candidate_zip_sha256);
  for (const evidence of ['#2466', '#2467', 'c02cfabbb', 'be7fa601', 'trailing period', '153070848852', 'github-staging-rebuild-49692899801', '889e06d16a3db65bcb8baf109b90f780dfed211718935a5d5566c31adf070872', '56a8733a-7e45-480c-a3b9-05f9063d0fc4', 'f0adbf991d8554000270df55c25b4d29024930fff64b2c8aa77d3123eadb875a', '6807 members', 'same 53 variable names', 'answered 200 ok for /health, /db-health and /db-readonly-validate', 'claude/bedrock-saved', 'Not verified by this record']) {
    assert.ok(staging.applied.notes.includes(evidence), evidence);
  }
  assert.equal(raw.environments.staging.history.length, 42);
  assert.equal(twentySeventh.inspect.run_id, '49648041013');
  assert.equal(twentySeventh.applied.run_id, '49651323633');
  assert.equal(seventeenth.inspect.run_id, '49187725360');
  assert.equal(seventeenth.applied.run_id, '49191355477');
  assert.equal(staging.inspect.run_id, '49687536157');
  assert.equal(staging.inspect.run_url, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/49687536157');
  assert.equal(staging.inspect.main_commit, '55b39ba35ce707d671cf643a34cc0f0bb4f91ac2');
  assert.equal(staging.inspect.candidate_zip_sha256, '79e012f9731576be9a734e2a12fbca6b936386481cba0e5ba05c5d858446607a');
  assert.equal(staging.inspect.live_member_count, 7069);
  assert.equal(staging.inspect.candidate_member_count, 6807);
  assert.equal(staging.inspect.same, 228);
  assert.equal(staging.inspect.changed, 3);
  assert.equal(staging.inspect.added, 0);
  assert.equal(staging.inspect.removed, 2);
  assert.deepEqual(staging.inspect.dependency_counts, { live: 59, candidate: 54 });
  // The live package is the twenty-seventh apply's package. Its RevisionId is not that apply's: two staging configuration
  // applies (49661153022 and 49673578343, code unchanged) moved it in between, and the configuration plan records both.
  assert.equal(staging.inspect.live_code_sha256, '8C9LpSkUAqae13PZaQM8n6TjXl0Zlthx6VGXRAyxrQM=');
  assert.equal(staging.inspect.live_code_sha256, twentySeventh.applied.code_sha256_after);
  assert.equal(staging.inspect.live_revision_id, '1b412dcd-d60f-43bf-ae1a-103c21122c08');
  assert.notEqual(staging.inspect.live_revision_id, twentySeventh.applied.revision_id_after);
  const configStaging = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/lambda-config-plan.json'), 'utf8')).environments.staging;
  const configApplies = [configStaging, ...configStaging.history];
  const payoutSwitch = configApplies.find((entry) => entry.applied?.run_id === '49661153022');
  const autoAdvance = configApplies.find((entry) => entry.applied?.run_id === '49673578343');
  assert.equal(payoutSwitch.applied.revision_id_before, twentySeventh.applied.revision_id_after);
  assert.equal(autoAdvance.applied.revision_id_before, payoutSwitch.applied.revision_id_after);
  assert.equal(autoAdvance.applied.revision_id_after, staging.inspect.live_revision_id);
  for (const entry of [payoutSwitch, autoAdvance]) assert.equal(entry.applied.code_sha256, staging.inspect.live_code_sha256);
  for (const evidence of ['#2466', '55b39ba', 'Leave out bedrock AI', 'Yes, take Bedrock off main and save it on a branch', '"Yes" to merging #2466', 'claude/bedrock-saved (a5658511)', '153052615844', 'BLOCKED with 17 problems', 'DEPLOYMENT_COLLISION live_mismatch index.mjs', 'unlisted_change', 'unlisted_removal', 'unlisted_dependency_removal', 'unlisted_dependency_change', 'Why live_mismatch for index.mjs and not unlisted_change', 'not drift', 'history[26]', 'history[16]', 'reversed', '49661153022', '49673578343', 'do_not_overlay', 'BedrockErgoInvokeAccess', 'answered 200 ok for /health, /db-health and /db-readonly-validate', 'DEPLOY FULL API PACKAGE TO STAGING, which the owner has not yet given for this rebuild', 'expected_live_code_sha256 8C9LpSkUAqae13PZaQM8n6TjXl0Zlthx6VGXRAyxrQM=', 'Planning only until applied', 'Not verified by this record', 'Production does not have the Bedrock code']) {
    assert.ok(staging.inspect.notes.includes(evidence), evidence);
  }
  assert.ok(staging.inspect.notes.includes(BEDROCK_REMOVAL_MANIFEST));
  const section = staging;
  const CHANGED = ['index.mjs', 'package-lock.json', 'package.json'];
  const REMOVED = ['bedrock-test.mjs', 'bedrock.mjs'];
  assert.deepEqual(Object.keys(section.members), CHANGED);
  assert.deepEqual(section.added, {});
  assert.deepEqual(Object.keys(section.removed), REMOVED);
  // Accepted is main's bytes and the Bedrock removal plan's; live is that plan's live, the bytes before it.
  assert.equal(BEDROCK_REMOVAL.deploy_authorized, false);
  assert.deepEqual(Object.keys(BEDROCK_REMOVAL.members).sort(), [...CHANGED, ...REMOVED].sort());
  // (The wallet top-up route plan, 2026-12-17, planning only, moved index.mjs on from the bytes this section applied: onMain is
  // a file's bytes before that plan. This section does not cover a main that carries it.)
  const onMain = (name) => walletTopupRouteBefore(name, mainBytes(name));
  assert.equal(WALLET_TOPUP_ROUTE.deploy_authorized, false);
  assert.equal(WALLET_TOPUP_ROUTE.members['index.mjs'].previous_manifest, BEDROCK_REMOVAL_MANIFEST);
  assert.equal(WALLET_TOPUP_ROUTE.members['index.mjs'].live_sha256, section.members['index.mjs'].accepted_sha256);
  assert.notEqual(mainBytes('index.mjs'), section.members['index.mjs'].accepted_sha256);
  for (const name of CHANGED) {
    assert.equal(section.members[name].accepted_sha256, onMain(name), name);
    assert.notEqual(section.members[name].live_sha256, section.members[name].accepted_sha256, name);
    assert.equal(BEDROCK_REMOVAL.members[name].operation, 'replace', name);
    assert.equal(BEDROCK_REMOVAL.members[name].accepted_sha256, section.members[name].accepted_sha256, name);
    assert.equal(BEDROCK_REMOVAL.members[name].live_sha256, section.members[name].live_sha256, name);
    assert.equal(bedrockRemovalBefore(name, mainBytes(name)), section.members[name].live_sha256, name);
    assert.ok(staging.inspect.notes.includes(`${name} ${section.members[name].live_sha256.slice(0, 8)}... -> ${section.members[name].accepted_sha256.slice(0, 8)}...`), name);
  }
  for (const name of REMOVED) {
    assert.equal(mainBytes(name), null, `${name}: main does not have it`);
    assert.equal(BEDROCK_REMOVAL.members[name].operation, 'remove', name);
    assert.equal(BEDROCK_REMOVAL.members[name].live_sha256, section.removed[name], name);
    assert.ok(staging.inspect.notes.includes(`${name} ${section.removed[name].slice(0, 8)}...`), name);
  }
  // Where each live hash comes from. index.mjs: the twenty-seventh section's accepted bytes. package.json and
  // package-lock.json: the seventeenth section's accepted bytes, and the new bytes are that section's live bytes.
  // bedrock.mjs and bedrock-test.mjs: the seventeenth section's added bytes.
  assert.equal(section.members['index.mjs'].live_sha256, twentySeventh.members['index.mjs'].accepted_sha256);
  for (const name of ['package.json', 'package-lock.json']) {
    assert.equal(section.members[name].live_sha256, seventeenth.members[name].accepted_sha256, name);
    assert.equal(section.members[name].accepted_sha256, seventeenth.members[name].live_sha256, name);
  }
  for (const name of REMOVED) assert.equal(section.removed[name], seventeenth.added[name], name);
  // No section after the seventeenth listed the package files or the two Bedrock files before this one.
  for (const between of raw.environments.staging.history.slice(17, 27)) {
    for (const name of ['package.json', 'package-lock.json', ...REMOVED]) {
      assert.equal(between.members[name], undefined, name);
      assert.equal(between.added[name], undefined, name);
      assert.equal(between.removed[name], undefined, name);
    }
  }
  // The dependencies are the seventeenth section's, reversed, and the Bedrock removal plan's; main's lock carries them.
  assert.deepEqual(section.dependencies, {
    added: {},
    removed: seventeenth.dependencies.added,
    changed: Object.fromEntries(Object.entries(seventeenth.dependencies.changed).map(([name, { from, to }]) => [name, { from: to, to: from }])),
  });
  assert.deepEqual(section.dependencies, BEDROCK_REMOVAL.dependencies);
  assert.equal(Object.keys(section.dependencies.removed).length, 5);
  assert.equal(Object.keys(section.dependencies.changed).length, 7);
  const apiRoot = path.join(REPO_ROOT, 'aws/functions/api');
  assert.equal(JSON.parse(fs.readFileSync(path.join(apiRoot, 'package.json'), 'utf8')).dependencies['@aws-sdk/client-bedrock-runtime'], undefined);
  const lock = JSON.parse(fs.readFileSync(path.join(apiRoot, 'package-lock.json'), 'utf8')).packages;
  for (const name of Object.keys(section.dependencies.removed)) assert.equal(lock[name], undefined, name);
  for (const [name, { to }] of Object.entries(section.dependencies.changed)) assert.equal(lock[name]?.version, to, name);
  // None of these files is an overlay member; index.mjs is never overlaid.
  const overlayPlan = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/production-api-overlay-plan.json'), 'utf8'));
  for (const name of [...CHANGED, ...REMOVED]) {
    assert.ok(!overlayPlan.order.includes(name), name);
    assert.equal(overlayPlan.members[name], undefined, name);
  }
  assert.ok(overlayPlan.do_not_overlay.includes('index.mjs'));
  // No production section lists the Bedrock bytes: production never had them. No other section lists the new index.mjs.
  for (const production of [raw.environments.production, ...raw.environments.production.history]) {
    for (const name of REMOVED) {
      assert.equal(production.members?.[name], undefined, name);
      assert.equal(production.added?.[name], undefined, name);
    }
    for (const name of ['package.json', 'package-lock.json']) assert.notEqual(production.members?.[name]?.accepted_sha256, section.members[name].live_sha256, name);
  }
  // The sixteenth production section (inspect 49693064485, applied by run 49696437587; history[15] since the seventeenth,
  // inspect 49846575163) accepts the same index.mjs: the
  // candidate this section's staging apply uploads. No earlier production section does.
  assertSixteenthProductionApplied(raw);
  assert.equal(raw.environments.production.history[15].members['index.mjs'].accepted_sha256, section.members['index.mjs'].accepted_sha256);
  for (const other of [raw.environments.staging, ...raw.environments.staging.history.filter((entry) => entry !== staging), ...raw.environments.production.history.slice(0, 15)]) {
    assert.notEqual(other.members?.['index.mjs']?.accepted_sha256, section.members['index.mjs'].accepted_sha256);
  }
  // What the inspect read, replayed: against the applied twenty-seventh section, the live package that section's apply
  // left and main's candidate stop as live_mismatch for index.mjs, the one changed file that section lists (its live_sha256
  // is the bytes from before its own apply), as unlisted_change for the two package files, as unlisted_removal for the two
  // Bedrock files and with every dependency delta unlisted. index.mjs live is that section's accepted bytes, so it is the
  // applied section meeting a newer main, not drift.
  const live = { ...Object.fromEntries(CHANGED.map((name) => [name, section.members[name].live_sha256])), ...section.removed };
  const candidate = Object.fromEntries(CHANGED.map((name) => [name, section.members[name].accepted_sha256]));
  const carried = { ...Object.fromEntries(Object.entries(twentySeventh.members).filter(([name]) => name !== 'index.mjs').map(([name, entry]) => [name, entry.accepted_sha256])), ...twentySeventh.added };
  assert.equal(Object.keys(carried).length, 2);
  const liveInventory = {
    ...Object.fromEntries(Object.entries(section.dependencies.changed).map(([name, { from }]) => [name, from])),
    ...section.dependencies.removed,
  };
  const candidateInventory = Object.fromEntries(Object.entries(section.dependencies.changed).map(([name, { to }]) => [name, to]));
  const twentySeventhPlan = { environments: { staging: { function_name: raw.environments.staging.function_name, ...twentySeventh } } };
  const asInspected = evaluateRebuild({ plan: twentySeventhPlan, environment: 'staging', liveMemberHashes: { ...live, ...carried }, candidateMemberHashes: { ...candidate, ...carried }, liveInventory, candidateInventory });
  assert.equal(asInspected.ok, false);
  assert.deepEqual(asInspected.details.problems.map((p) => [p.code, p.reason, p.name]), [
    ['DEPLOYMENT_COLLISION', 'live_mismatch', 'index.mjs'],
    ['SOURCE_RECONCILIATION_REQUIRED', 'unlisted_change', 'package-lock.json'],
    ['SOURCE_RECONCILIATION_REQUIRED', 'unlisted_change', 'package.json'],
    ['SOURCE_RECONCILIATION_REQUIRED', 'unlisted_removal', 'bedrock-test.mjs'],
    ['SOURCE_RECONCILIATION_REQUIRED', 'unlisted_removal', 'bedrock.mjs'],
    ...Object.keys(section.dependencies.removed).map((name) => ['SOURCE_RECONCILIATION_REQUIRED', 'unlisted_dependency_removal', name]),
    ...Object.keys(section.dependencies.changed).map((name) => ['SOURCE_RECONCILIATION_REQUIRED', 'unlisted_dependency_change', name]),
  ]);
  assert.equal(asInspected.details.problems.length, 17);
  const mismatch = asInspected.details.problems[0];
  assert.equal(mismatch.expected_live_sha256, twentySeventh.members['index.mjs'].live_sha256);
  assert.equal(mismatch.live_sha256, twentySeventh.members['index.mjs'].accepted_sha256);
  assert.ok(staging.inspect.notes.includes(`(expected live ${mismatch.expected_live_sha256.slice(0, 8)}...)`));
  // The recorded section still makes the inspected live package READY, not BLOCKED; another live hash is a collision.
  const twentyEighthPlan = { environments: { staging: { function_name: raw.environments.staging.function_name, ...staging } } };
  const result = evaluateRebuild({ plan: twentyEighthPlan, environment: 'staging', liveMemberHashes: { ...live, ...carried }, candidateMemberHashes: { ...candidate, ...carried }, liveInventory, candidateInventory });
  assert.equal(result.ok, true, result.message);
  assert.equal(result.details.state, 'READY');
  const drifted = evaluateRebuild({ plan: twentyEighthPlan, environment: 'staging', liveMemberHashes: { ...live, 'index.mjs': 'c'.repeat(64) }, candidateMemberHashes: candidate, liveInventory, candidateInventory });
  assert.equal(drifted.ok, false);
  assert.equal(drifted.code, 'DEPLOYMENT_COLLISION');
  const removedDrift = evaluateRebuild({ plan: twentyEighthPlan, environment: 'staging', liveMemberHashes: { ...live, 'bedrock.mjs': 'd'.repeat(64) }, candidateMemberHashes: candidate, liveInventory, candidateInventory });
  assert.equal(removedDrift.ok, false);
  assert.equal(removedDrift.code, 'DEPLOYMENT_COLLISION');
  // Another changed member, removal or dependency still blocks.
  const extra = evaluateRebuild({ plan: twentyEighthPlan, environment: 'staging', liveMemberHashes: { ...live, 'workflow-rpc.mjs': 'a'.repeat(64) }, candidateMemberHashes: { ...candidate, 'workflow-rpc.mjs': 'b'.repeat(64) }, liveInventory, candidateInventory });
  assert.equal(extra.ok, false);
  assert.equal(extra.code, 'SOURCE_RECONCILIATION_REQUIRED');
  assert.deepEqual(extra.details.problems.map((p) => p.reason), ['unlisted_change']);
  const extraRemoval = evaluateRebuild({ plan: twentyEighthPlan, environment: 'staging', liveMemberHashes: { ...live, 'auto-payout.mjs': 'a'.repeat(64) }, candidateMemberHashes: candidate, liveInventory, candidateInventory });
  assert.equal(extraRemoval.ok, false);
  assert.deepEqual(extraRemoval.details.problems.map((p) => p.reason), ['unlisted_removal']);
  const dep = evaluateRebuild({ plan: twentyEighthPlan, environment: 'staging', liveMemberHashes: live, candidateMemberHashes: candidate, liveInventory, candidateInventory: { ...candidateInventory, 'node_modules/@smithy/types': '4.22.0' } });
  assert.equal(dep.ok, false);
  assert.equal(dep.code, 'SOURCE_RECONCILIATION_REQUIRED');
  assert.deepEqual(dep.details.problems.map((p) => p.reason), ['unlisted_dependency_change']);
  const otherDepRemoved = evaluateRebuild({ plan: twentyEighthPlan, environment: 'staging', liveMemberHashes: live, candidateMemberHashes: candidate, liveInventory: { ...liveInventory, 'node_modules/@aws-sdk/client-kms': '3.975.0' }, candidateInventory });
  assert.equal(otherDepRemoved.ok, false);
  assert.deepEqual(otherDepRemoved.details.problems.map((p) => p.reason), ['unlisted_dependency_removal']);
});

test('the staging history keeps the twenty-seventh section (inspect 49648041013, apply 49651323633): the automatic payout job rebuild (2 changed, 1 added, 0 removed, no dependency change)', () => {
  const raw = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/lambda-rebuild-plan.json'), 'utf8'));
  // The twenty-eighth section (inspect 49687536157) moved the twenty-seventh into history[26] verbatim.
  const staging = raw.environments.staging.history[26];
  const twentySixth = raw.environments.staging.history[25];
  // Applied 2026-12-15 (run 49651323633, job 152924628487) with the phrase "DEPLOY FULL API PACKAGE TO STAGING". The staging
  // acceptance is the guarded apply and its verification.
  assert.equal(staging.status, 'applied');
  assert.equal(staging.applied.run_id, '49651323633');
  assert.equal(staging.applied.run_url, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/49651323633');
  assert.equal(staging.applied.main_commit, 'ddea20f0fff772d9ae94eeb5a8c4270226b4a299');
  assert.equal(staging.applied.approval_phrase, 'DEPLOY FULL API PACKAGE TO STAGING');
  assert.equal(staging.applied.code_sha256_before, staging.inspect.live_code_sha256);
  assert.equal(staging.applied.revision_id_before, staging.inspect.live_revision_id);
  assert.equal(staging.applied.candidate_zip_sha256, staging.inspect.candidate_zip_sha256);
  assert.equal(staging.applied.code_sha256_after, '8C9LpSkUAqae13PZaQM8n6TjXl0Zlthx6VGXRAyxrQM=');
  assert.equal(staging.applied.revision_id_after, '7e3ee9cb-daab-45a3-8999-596c19bf0285');
  assert.equal(staging.applied.applied_at, '2026-12-15T21:26:26.778Z');
  assert.equal(staging.applied.state, 'VERIFIED');
  assert.deepEqual(staging.applied.smoke, ['/health', '/db-health', '/db-readonly-validate']);
  // A Lambda CodeSha256 is the base64 of the package's SHA-256: the live package is the candidate ZIP.
  assert.equal(Buffer.from(staging.applied.code_sha256_after, 'base64').toString('hex'), staging.applied.candidate_zip_sha256);
  for (const evidence of ['#2454', '#2452', 'Then deploy the auto payout job to staging', 'Yes, merge the payout plan and record PRs when green', 'ddea20f', '7c5a50b', '49651105211', '152923842612', '152924628487', 'github-staging-rebuild-49651323633', '9c3611bc69cceda09c14b0962929b273a53a15911d85978f994391c6433a91e2', 'fa173126-d7c6-4170-a2aa-0fdc4fc08dd1', '8326668ef8419f47886a8b3742319acfe1973be3a42cc858440bda9fcbad41b9', '49646007170', '7069 members', 'AWS_AUTO_PAYOUT_ENABLED is not among the 51 names', 'answered 200 ok for /health, /db-health and /db-readonly-validate', 'Not verified by this record']) {
    assert.ok(staging.applied.notes.includes(evidence), evidence);
  }
  assert.equal(raw.environments.staging.history.length, 42);
  assert.equal(twentySixth.inspect.run_id, '49629913566');
  assert.equal(twentySixth.applied.run_id, '49634774076');
  assert.equal(staging.inspect.run_id, '49648041013');
  assert.equal(staging.inspect.run_url, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/49648041013');
  assert.equal(staging.inspect.main_commit, '08049cb10ecdc98a7bfc1c59fd136200f8aa23b6');
  assert.equal(staging.inspect.candidate_zip_sha256, 'f02f4ba5291402a69ed773d969033c9fa4e35e5d1996d871e95197440cb1ad03');
  assert.equal(staging.inspect.live_member_count, 7068);
  assert.equal(staging.inspect.candidate_member_count, 7069);
  assert.equal(staging.inspect.same, 230);
  assert.equal(staging.inspect.changed, 2);
  assert.equal(staging.inspect.added, 1);
  assert.equal(staging.inspect.removed, 0);
  assert.deepEqual(staging.inspect.dependency_counts, { live: 59, candidate: 59 });
  // The live package is the twenty-sixth apply's package. Its RevisionId is not that apply's: the staging configuration
  // apply 49646007170 (AWS_AUTO_DEPOSIT_ENABLED, code unchanged) moved it once in between. The configuration plan holds
  // that change from the twenty-sixth apply's RevisionId; once its apply is recorded there, the record's after is this one.
  assert.equal(staging.inspect.live_code_sha256, 'c3Jbj1c4NeuoXX2nEND3cWvEezrs/HMfLqnQsYG5YpM=');
  assert.equal(staging.inspect.live_code_sha256, twentySixth.applied.code_sha256_after);
  assert.equal(staging.inspect.live_revision_id, '5419df5c-b98c-4caf-91d4-3e8a8f195832');
  assert.notEqual(staging.inspect.live_revision_id, twentySixth.applied.revision_id_after);
  const configStaging = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/lambda-config-plan.json'), 'utf8')).environments.staging;
  const depositFlag = [configStaging, ...configStaging.history].find((entry) => entry.inspect?.run_id === '49635660460');
  assert.equal(depositFlag.inspect.live_revision_id, twentySixth.applied.revision_id_after);
  assert.equal(depositFlag.inspect.live_code_sha256, staging.inspect.live_code_sha256);
  if (depositFlag.applied) {
    assert.equal(depositFlag.applied.run_id, '49646007170');
    assert.equal(depositFlag.applied.revision_id_after, staging.inspect.live_revision_id);
    assert.equal(depositFlag.applied.code_sha256, staging.inspect.live_code_sha256);
  }
  for (const evidence of ['#2452', '08049cb', 'Then deploy the auto payout job to staging', 'Yes, merge the payout plan and record PRs when green', '152912833546', 'BLOCKED with 3 problems', 'DEPLOYMENT_COLLISION live_mismatch index.mjs', 'unlisted_change', 'unlisted_add', 'Why live_mismatch for index.mjs and not unlisted_change', 'not drift', 'history[25]', '49646007170', 'do_not_overlay', 'This is not the practice job', 'aws_auto_payouts_claim', 'AWS_AUTO_PAYOUT_ENABLED', 'no schedule invokes it', 'answered 200 ok for /health, /db-health and /db-readonly-validate', 'DEPLOY FULL API PACKAGE TO STAGING, which the owner gave for this rebuild on 2026-12-15', 'expected_live_code_sha256 c3Jbj1c4NeuoXX2nEND3cWvEezrs/HMfLqnQsYG5YpM=', 'Planning only until applied', 'Not verified by this record']) {
    assert.ok(staging.inspect.notes.includes(evidence), evidence);
  }
  const section = staging;
  const CHANGED = ['index.mjs', 'providers/production/moov-send.mjs'];
  const ADDED = 'auto-payout.mjs';
  assert.deepEqual(Object.keys(section.members), CHANGED);
  assert.deepEqual(Object.keys(section.added), [ADDED]);
  assert.deepEqual(section.removed, {});
  assert.deepEqual(section.dependencies, { added: {}, removed: {}, changed: {} });
  // Accepted and added are main's bytes, and the bytes the two 2026-12-15 plans of the job accepted.
  const apiRoot = path.join(REPO_ROOT, 'aws/functions/api');
  // (The Bedrock removal plan, 2026-12-16, moved index.mjs on from the bytes this section applied: onMain is a file's bytes
  // before that plan. The twenty-eighth section lists the bytes of a main that carries it.)
  const onMain = (name) => bedrockRemovalBefore(name, mainBytes(name));
  assert.equal(BEDROCK_REMOVAL.deploy_authorized, false);
  assert.equal(BEDROCK_REMOVAL.members['index.mjs'].previous_manifest, AUTO_PAYOUT_ROUTE_MANIFEST);
  assert.equal(BEDROCK_REMOVAL.members['index.mjs'].live_sha256, section.members['index.mjs'].accepted_sha256);
  // (Main's index.mjs moved on again with the wallet top-up route plan, 2026-12-17, planning only: read back through it.)
  assert.equal(BEDROCK_REMOVAL.members['index.mjs'].accepted_sha256, walletTopupRouteBefore('index.mjs', mainBytes('index.mjs')));
  assert.notEqual(mainBytes('index.mjs'), section.members['index.mjs'].accepted_sha256);
  for (const name of ['providers/production/moov-send.mjs', ADDED]) assert.equal(BEDROCK_REMOVAL.members[name], undefined, name);
  const PLANNED = { 'index.mjs': AUTO_PAYOUT_ROUTE, 'providers/production/moov-send.mjs': AUTO_PAYOUT_JOB };
  for (const name of CHANGED) {
    assert.equal(section.members[name].accepted_sha256, onMain(name), name);
    assert.notEqual(section.members[name].live_sha256, section.members[name].accepted_sha256, name);
    assert.ok(staging.inspect.notes.includes(`${name} ${section.members[name].live_sha256.slice(0, 8)}... -> ${section.members[name].accepted_sha256.slice(0, 8)}...`), name);
    assert.equal(PLANNED[name].deploy_authorized, false, name);
    assert.equal(PLANNED[name].members[name].accepted_sha256, section.members[name].accepted_sha256, name);
    assert.equal(PLANNED[name].members[name].live_sha256, section.members[name].live_sha256, name);
  }
  assert.equal(section.added[ADDED], onMain(ADDED));
  assert.ok(staging.inspect.notes.includes(`${ADDED} ${section.added[ADDED].slice(0, 8)}...`));
  assert.ok(staging.inspect.notes.includes(AUTO_PAYOUT_ROUTE_MANIFEST));
  assert.ok(staging.inspect.notes.includes(AUTO_PAYOUT_JOB_MANIFEST));
  // Where each live hash comes from. index.mjs: the twenty-sixth section's accepted bytes.
  assert.equal(section.members['index.mjs'].live_sha256, twentySixth.members['index.mjs'].accepted_sha256);
  // providers/production/moov-send.mjs: no rebuild section in either environment lists it; the bytes are the ones the
  // vendor payments API applied record left on production, which the job plan's row starts from.
  // (The sixteenth production section, inspect 49693064485, lists it from these same live bytes to main's, applied by run
  // 49696437587; history[15] since the seventeenth.)
  assertSixteenthProductionApplied(raw);
  assert.equal(raw.environments.production.history[15].members['providers/production/moov-send.mjs'].live_sha256, section.members['providers/production/moov-send.mjs'].live_sha256);
  for (const other of [...raw.environments.staging.history.slice(0, 26), ...raw.environments.production.history.slice(0, 15)]) {
    assert.equal(other.members?.['providers/production/moov-send.mjs'], undefined);
    assert.equal(other.added?.['providers/production/moov-send.mjs'], undefined);
  }
  const vendorPaymentsApplied = 'aws/tests/fixtures/production-vendor-payments-api-applied-manifest-2026-11-14.json';
  assert.equal(AUTO_PAYOUT_JOB.members['providers/production/moov-send.mjs'].previous_manifest, vendorPaymentsApplied);
  assert.equal(JSON.parse(fs.readFileSync(path.join(REPO_ROOT, vendorPaymentsApplied), 'utf8')).members['providers/production/moov-send.mjs'].accepted_sha256, section.members['providers/production/moov-send.mjs'].live_sha256);
  assert.ok(staging.inspect.notes.includes(vendorPaymentsApplied));
  // moov-send.mjs is an overlay member (planning only); index.mjs is never overlaid and the new file is in no overlay plan.
  const overlayPlan = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/production-api-overlay-plan.json'), 'utf8'));
  assert.ok(overlayPlan.order.includes('providers/production/moov-send.mjs'));
  assert.equal(overlayPlan.members['providers/production/moov-send.mjs'].operation, 'replace');
  // (Read before the sixteenth production rebuild record, 2026-12-16, which put these bytes live: rebuild16RecordRowPre.)
  assert.equal(rebuild16RecordRowPre(overlayPlan.members['providers/production/moov-send.mjs']).manifest, AUTO_PAYOUT_JOB_MANIFEST);
  // (And before the wallet-aware payout speeds plan, 2026-12-17, planning only, which moved the row on: walletSpeedsRowPre.)
  assert.equal(walletSpeedsRowPre(overlayPlan.members['providers/production/moov-send.mjs']).accepted_sha256, section.members['providers/production/moov-send.mjs'].accepted_sha256);
  for (const name of ['index.mjs', ADDED]) {
    assert.ok(!overlayPlan.order.includes(name), name);
    assert.equal(overlayPlan.members[name], undefined, name);
  }
  assert.ok(overlayPlan.do_not_overlay.includes('index.mjs'));
  // No other rebuild section, in either environment, lists these bytes: production does not have them.
  // (The sixteenth production section, inspect 49693064485, lists main's bytes and is applied by run 49696437587; history[15]
  // since the seventeenth.)
  assertSixteenthProductionApplied(raw);
  for (const other of [raw.environments.staging, ...raw.environments.staging.history.filter((entry) => entry !== staging), ...raw.environments.production.history.slice(0, 15)]) {
    for (const name of CHANGED) assert.notEqual(other.members?.[name]?.accepted_sha256, section.members[name].accepted_sha256, name);
    assert.equal(other.members?.[ADDED], undefined);
    assert.equal(other.added?.[ADDED], undefined);
  }
  // The switch the job reads: only the exact string "true" turns it on.
  assert.match(fs.readFileSync(path.join(apiRoot, ADDED), 'utf8'), /export const autoPayoutEnabled = \(\) => process\.env\.AWS_AUTO_PAYOUT_ENABLED === 'true';/);
  // What the inspect read, replayed: against the applied twenty-sixth section, the live package that section's apply left
  // and main's candidate stop as live_mismatch for index.mjs, the one changed file that section lists (its live_sha256 is
  // the bytes from before its own apply), as unlisted_change for moov-send.mjs and as unlisted_add for the new file.
  // index.mjs live is that section's accepted bytes, so it is the applied section meeting a newer main, not drift.
  const live = Object.fromEntries(CHANGED.map((name) => [name, section.members[name].live_sha256]));
  const candidate = { ...Object.fromEntries(CHANGED.map((name) => [name, section.members[name].accepted_sha256])), [ADDED]: section.added[ADDED] };
  const carried = { ...Object.fromEntries(Object.entries(twentySixth.members).filter(([name]) => name !== 'index.mjs').map(([name, entry]) => [name, entry.accepted_sha256])), ...twentySixth.added };
  assert.equal(Object.keys(carried).length, 5);
  const twentySixthPlan = { environments: { staging: { function_name: raw.environments.staging.function_name, ...twentySixth } } };
  const asInspected = evaluateRebuild({ plan: twentySixthPlan, environment: 'staging', liveMemberHashes: { ...live, ...carried }, candidateMemberHashes: { ...candidate, ...carried }, liveInventory: {}, candidateInventory: {} });
  assert.equal(asInspected.ok, false);
  assert.deepEqual(asInspected.details.problems.map((p) => [p.code, p.reason, p.name]), [
    ['DEPLOYMENT_COLLISION', 'live_mismatch', 'index.mjs'],
    ['SOURCE_RECONCILIATION_REQUIRED', 'unlisted_change', 'providers/production/moov-send.mjs'],
    ['SOURCE_RECONCILIATION_REQUIRED', 'unlisted_add', ADDED],
  ]);
  const mismatch = asInspected.details.problems[0];
  assert.equal(mismatch.expected_live_sha256, twentySixth.members['index.mjs'].live_sha256);
  assert.equal(mismatch.live_sha256, twentySixth.members['index.mjs'].accepted_sha256);
  assert.ok(staging.inspect.notes.includes(`(expected live ${mismatch.expected_live_sha256.slice(0, 8)}...)`));
  // The recorded section still makes the inspected live package READY, not BLOCKED; another live hash is a collision.
  const twentySeventhPlan = { environments: { staging: { function_name: raw.environments.staging.function_name, ...staging } } };
  const result = evaluateRebuild({ plan: twentySeventhPlan, environment: 'staging', liveMemberHashes: { ...live, ...carried }, candidateMemberHashes: { ...candidate, ...carried }, liveInventory: {}, candidateInventory: {} });
  assert.equal(result.ok, true, result.message);
  assert.equal(result.details.state, 'READY');
  const drifted = evaluateRebuild({ plan: twentySeventhPlan, environment: 'staging', liveMemberHashes: { ...live, 'index.mjs': 'c'.repeat(64) }, candidateMemberHashes: candidate, liveInventory: {}, candidateInventory: {} });
  assert.equal(drifted.ok, false);
  assert.equal(drifted.code, 'DEPLOYMENT_COLLISION');
  // Another changed member or dependency still blocks.
  const extra = evaluateRebuild({ plan: twentySeventhPlan, environment: 'staging', liveMemberHashes: { ...live, 'workflow-rpc.mjs': 'a'.repeat(64) }, candidateMemberHashes: { ...candidate, 'workflow-rpc.mjs': 'b'.repeat(64) }, liveInventory: {}, candidateInventory: {} });
  assert.equal(extra.ok, false);
  assert.equal(extra.code, 'SOURCE_RECONCILIATION_REQUIRED');
  assert.deepEqual(extra.details.problems.map((p) => p.reason), ['unlisted_change']);
  const dep = evaluateRebuild({ plan: twentySeventhPlan, environment: 'staging', liveMemberHashes: live, candidateMemberHashes: candidate, liveInventory: { 'node_modules/@smithy/types': '4.21.0' }, candidateInventory: { 'node_modules/@smithy/types': '4.22.0' } });
  assert.equal(dep.ok, false);
  assert.equal(dep.code, 'SOURCE_RECONCILIATION_REQUIRED');
  assert.deepEqual(dep.details.problems.map((p) => p.reason), ['unlisted_dependency_change']);
});

test('the staging history keeps the twenty-sixth section (inspect 49629913566, apply 49634774076): the automatic check deposit job rebuild (5 changed, 1 added, 0 removed, no dependency change)', () => {
  const raw = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/lambda-rebuild-plan.json'), 'utf8'));
  // The twenty-seventh section (inspect 49648041013) moved the twenty-sixth into history[25] verbatim.
  const staging = raw.environments.staging.history[25];
  const twentyFifth = raw.environments.staging.history[24];
  const twentyFourth = raw.environments.staging.history[23];
  const fifteenth = raw.environments.staging.history[14];
  // Applied 2026-12-15 (run 49634774076, job 152865321395) with the phrase "DEPLOY FULL API PACKAGE TO STAGING". The staging
  // acceptance is the guarded apply and its verification.
  assert.equal(staging.status, 'applied');
  assert.equal(staging.applied.run_id, '49634774076');
  assert.equal(staging.applied.run_url, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/49634774076');
  assert.equal(staging.applied.main_commit, '5a6b86f24ea2d595005263237ecb3ebbb4cfd9bc');
  assert.equal(staging.applied.approval_phrase, 'DEPLOY FULL API PACKAGE TO STAGING');
  assert.equal(staging.applied.code_sha256_before, staging.inspect.live_code_sha256);
  assert.equal(staging.applied.revision_id_before, staging.inspect.live_revision_id);
  assert.equal(staging.applied.candidate_zip_sha256, staging.inspect.candidate_zip_sha256);
  assert.equal(staging.applied.code_sha256_after, 'c3Jbj1c4NeuoXX2nEND3cWvEezrs/HMfLqnQsYG5YpM=');
  assert.equal(staging.applied.revision_id_after, '4d147efd-bf9b-4d67-b94c-58f8fedecd86');
  assert.equal(staging.applied.applied_at, '2026-12-15T20:04:13.549Z');
  assert.equal(staging.applied.state, 'VERIFIED');
  assert.deepEqual(staging.applied.smoke, ['/health', '/db-health', '/db-readonly-validate']);
  // A Lambda CodeSha256 is the base64 of the package's SHA-256: the live package is the candidate ZIP.
  assert.equal(Buffer.from(staging.applied.code_sha256_after, 'base64').toString('hex'), staging.applied.candidate_zip_sha256);
  for (const evidence of ['#2448', '#2446', 'Then deploy the auto-deposit job to staging', 'Yes, merge the plan and record PRs when green', '5a6b86f', '2290568', '49634570011', '152864577796', '152865321395', 'github-staging-rebuild-49634774076', 'a74fd98517bae107e2a29530f3a73bf3b26a2b28b8e49fac8b2a2a07da5c098d', '2d0bdefd-bba1-4c6d-b0be-6ff60b650a61', 'fccfb1e462d87e7c8cb8c487d9b80efc3d6a278d739ad670808971b90ed1805d', '49611429093', '7068 members', 'AWS_AUTO_DEPOSIT_ENABLED is not among the 50 names', 'answered 200 ok for /health, /db-health and /db-readonly-validate', 'Not verified by this record']) {
    assert.ok(staging.applied.notes.includes(evidence), evidence);
  }
  assert.equal(raw.environments.staging.history.length, 42);
  assert.equal(twentyFifth.inspect.run_id, '49603094722');
  assert.equal(twentyFifth.applied.run_id, '49606788394');
  assert.equal(staging.inspect.run_id, '49629913566');
  assert.equal(staging.inspect.run_url, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/49629913566');
  assert.equal(staging.inspect.main_commit, 'aaecee3edfb46f1444bb509767cce029fc81ab72');
  assert.equal(staging.inspect.candidate_zip_sha256, '73725b8f573835eba85d7da710d0f7716bc47b3aecfc731f2ea9d0b181b96293');
  assert.equal(staging.inspect.live_member_count, 7067);
  assert.equal(staging.inspect.candidate_member_count, 7068);
  assert.equal(staging.inspect.same, 226);
  assert.equal(staging.inspect.changed, 5);
  assert.equal(staging.inspect.added, 1);
  assert.equal(staging.inspect.removed, 0);
  assert.deepEqual(staging.inspect.dependency_counts, { live: 59, candidate: 59 });
  // The live package is the twenty-fifth apply's package. Its RevisionId is not that apply's: the staging configuration
  // apply 49611429093 (AWS_AUTO_PAYOUT_DRY_RUN_ENABLED, code unchanged) moved it once in between, and recorded it.
  assert.equal(staging.inspect.live_code_sha256, 'al+NGDSPSbvfFjG9gGxy8t5Qff0YwDOiq9/rCNxQugA=');
  assert.equal(staging.inspect.live_code_sha256, twentyFifth.applied.code_sha256_after);
  assert.equal(staging.inspect.live_revision_id, '6fc296fe-f163-4a62-a244-268e90520fe4');
  assert.notEqual(staging.inspect.live_revision_id, twentyFifth.applied.revision_id_after);
  const configStaging = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/lambda-config-plan.json'), 'utf8')).environments.staging;
  const configApply = [configStaging, ...configStaging.history].map((entry) => entry.applied).find((applied) => applied?.run_id === '49611429093');
  assert.equal(configApply.revision_id_before, twentyFifth.applied.revision_id_after);
  assert.equal(configApply.revision_id_after, staging.inspect.live_revision_id);
  assert.equal(configApply.code_sha256, staging.inspect.live_code_sha256);
  for (const evidence of ['#2446', 'aaecee3', 'Then deploy the auto-deposit job to staging', 'The owner has not yet said to merge this plan PR', '152847879901', 'BLOCKED with 6 problems', 'DEPLOYMENT_COLLISION live_mismatch index.mjs', 'unlisted_change', 'unlisted_add', 'Why live_mismatch for index.mjs and not unlisted_change', 'not drift', 'history[24]', 'history[23]', 'history[14]', '48870377655', '49611429093', 'do_not_overlay', 'AWS_AUTO_DEPOSIT_ENABLED', 'no schedule invokes it', 'answered 200 ok for /health, /db-health and /db-readonly-validate', 'DEPLOY FULL API PACKAGE TO STAGING', 'expected_live_code_sha256 al+NGDSPSbvfFjG9gGxy8t5Qff0YwDOiq9/rCNxQugA=', 'Planning only until applied', 'Not verified by this record']) {
    assert.ok(staging.inspect.notes.includes(evidence), evidence);
  }
  const section = staging;
  const CHANGED = ['auth-financial-totp.mjs', 'index.mjs', 'providers/parity/checkalt-functions.mjs', 'providers/production/checkalt-authz.mjs', 'providers/production/checkalt-submit.mjs'];
  const ADDED = 'auto-deposit.mjs';
  assert.deepEqual(Object.keys(section.members), CHANGED);
  assert.deepEqual(Object.keys(section.added), [ADDED]);
  assert.deepEqual(section.removed, {});
  assert.deepEqual(section.dependencies, { added: {}, removed: {}, changed: {} });
  // Accepted and added are main's bytes, and the bytes the two 2026-12-15 plans of the job accepted.
  const apiRoot = path.join(REPO_ROOT, 'aws/functions/api');
  // (The automatic payout job route plan, 2026-12-15, moved index.mjs on from the bytes this section applied: onMain is
  // a file's bytes before that plan. The twenty-seventh section lists the bytes of a main that carries it.)
  // (And the Bedrock removal plan, 2026-12-16, planning only, moved it on again: mainNow is a file's bytes before that plan.)
  const mainNow = (name) => bedrockRemovalBefore(name, mainBytes(name));
  const onMain = (name) => autoPayoutRouteBefore(name, mainBytes(name));
  assert.equal(AUTO_PAYOUT_ROUTE.deploy_authorized, false);
  assert.equal(AUTO_PAYOUT_ROUTE.members['index.mjs'].previous_manifest, AUTO_DEPOSIT_ROUTE_MANIFEST);
  assert.equal(AUTO_PAYOUT_ROUTE.members['index.mjs'].live_sha256, section.members['index.mjs'].accepted_sha256);
  assert.equal(AUTO_PAYOUT_ROUTE.members['index.mjs'].accepted_sha256, mainNow('index.mjs'));
  assert.notEqual(mainNow('index.mjs'), section.members['index.mjs'].accepted_sha256);
  assert.equal(AUTO_PAYOUT_JOB.deploy_authorized, false);
  for (const name of CHANGED) assert.equal(AUTO_PAYOUT_JOB.members[name], undefined, name);
  for (const name of CHANGED) {
    assert.equal(section.members[name].accepted_sha256, onMain(name), name);
    assert.notEqual(section.members[name].live_sha256, section.members[name].accepted_sha256, name);
    assert.ok(staging.inspect.notes.includes(`${name} ${section.members[name].live_sha256.slice(0, 8)}... -> ${section.members[name].accepted_sha256.slice(0, 8)}...`), name);
    const planned = name === 'index.mjs' ? AUTO_DEPOSIT_ROUTE : AUTO_DEPOSIT_JOB;
    assert.equal(planned.members[name].accepted_sha256, section.members[name].accepted_sha256, name);
  }
  assert.equal(section.added[ADDED], onMain(ADDED));
  assert.ok(staging.inspect.notes.includes(`${ADDED} ${section.added[ADDED].slice(0, 8)}...`));
  assert.ok(staging.inspect.notes.includes(AUTO_DEPOSIT_ROUTE_MANIFEST));
  assert.ok(staging.inspect.notes.includes(AUTO_DEPOSIT_JOB_MANIFEST));
  // Where each live hash comes from. index.mjs: the twenty-fifth section's accepted bytes (the route plan's live_sha256).
  assert.equal(section.members['index.mjs'].live_sha256, twentyFifth.members['index.mjs'].accepted_sha256);
  assert.equal(section.members['index.mjs'].live_sha256, AUTO_DEPOSIT_ROUTE.members['index.mjs'].live_sha256);
  // auth-financial-totp.mjs: the twenty-fourth section's accepted bytes, which production never had (the job plan's row
  // starts from production's bytes, not staging's).
  assert.equal(section.members['auth-financial-totp.mjs'].live_sha256, twentyFourth.members['auth-financial-totp.mjs'].accepted_sha256);
  assert.equal(twentyFifth.members['auth-financial-totp.mjs'], undefined);
  assert.notEqual(AUTO_DEPOSIT_JOB.members['auth-financial-totp.mjs'].live_sha256, section.members['auth-financial-totp.mjs'].live_sha256);
  // providers/parity/checkalt-functions.mjs: the fifteenth section's accepted bytes; no later section lists the file.
  assert.equal(section.members['providers/parity/checkalt-functions.mjs'].live_sha256, fifteenth.members['providers/parity/checkalt-functions.mjs'].accepted_sha256);
  for (const between of raw.environments.staging.history.slice(15, 25)) assert.equal(between.members['providers/parity/checkalt-functions.mjs'], undefined);
  // providers/production/checkalt-submit.mjs: the bytes the 2026-12-11 staging overlay left (after the fifteenth section).
  const ownFiKeyApplied = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'aws/tests/fixtures/production-checkalt-require-own-fi-key-applied-manifest-2026-12-11.json'), 'utf8'));
  assert.equal(section.members['providers/production/checkalt-submit.mjs'].live_sha256, ownFiKeyApplied.members['providers/production/checkalt-submit.mjs'].accepted_sha256);
  assert.ok(ownFiKeyApplied.notes.includes('48869981754') && ownFiKeyApplied.notes.includes('48870377655 (a5bf5466 live)'));
  assert.equal(ownFiKeyApplied.members['providers/production/checkalt-submit.mjs'].live_sha256.slice(0, 8), 'a5bf5466');
  for (const between of raw.environments.staging.history.slice(15, 25)) assert.equal(between.members['providers/production/checkalt-submit.mjs'], undefined);
  // providers/production/checkalt-authz.mjs: no staging section lists it; the fourth production section accepted these bytes.
  for (const earlier of raw.environments.staging.history.slice(0, 25)) assert.equal(earlier.members['providers/production/checkalt-authz.mjs'], undefined);
  assert.equal(section.members['providers/production/checkalt-authz.mjs'].live_sha256, raw.environments.production.history[3].members['providers/production/checkalt-authz.mjs'].accepted_sha256);
  // For the three providers files staging and production run the same bytes today, so the job plan's rows start from them.
  for (const name of CHANGED.slice(2)) assert.equal(AUTO_DEPOSIT_JOB.members[name].live_sha256, section.members[name].live_sha256, name);
  // Four are overlay members (planning only); index.mjs is never overlaid and the new file is in no overlay plan.
  const overlayPlan = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/production-api-overlay-plan.json'), 'utf8'));
  assert.equal(AUTO_DEPOSIT_JOB.deploy_authorized, false);
  assert.equal(AUTO_DEPOSIT_ROUTE.deploy_authorized, false);
  for (const name of CHANGED.filter((entry) => entry !== 'index.mjs')) {
    assert.ok(overlayPlan.order.includes(name), name);
    assert.equal(overlayPlan.members[name].operation, 'replace', name);
    // (Read before the sixteenth production rebuild record, 2026-12-16, which put these bytes live: rebuild16RecordRowPre.)
    assert.equal(rebuild16RecordRowPre(overlayPlan.members[name]).manifest, AUTO_DEPOSIT_JOB_MANIFEST, name);
    // (Read before the wallet top-up robot plan, 2026-12-17, planning only, which moved auth-financial-totp.mjs on from these
    // bytes: walletTopupRowPre.)
    assert.equal(walletTopupRowPre(overlayPlan.members[name]).accepted_sha256, section.members[name].accepted_sha256, name);
  }
  for (const name of ['index.mjs', ADDED]) {
    assert.ok(!overlayPlan.order.includes(name), name);
    assert.equal(overlayPlan.members[name], undefined, name);
  }
  assert.ok(overlayPlan.do_not_overlay.includes('index.mjs'));
  // No other rebuild section, in either environment, lists these bytes: production does not have them.
  // (The sixteenth production section, inspect 49693064485, lists main's bytes and is applied by run 49696437587; history[15]
  // since the seventeenth.)
  assertSixteenthProductionApplied(raw);
  for (const other of [raw.environments.staging, ...raw.environments.staging.history.filter((entry) => entry !== staging), ...raw.environments.production.history.slice(0, 15)]) {
    for (const name of CHANGED) assert.notEqual(other.members?.[name]?.accepted_sha256, section.members[name].accepted_sha256, name);
    assert.equal(other.members?.[ADDED], undefined);
    assert.equal(other.added?.[ADDED], undefined);
  }
  // What the inspect read, replayed: against the applied twenty-fifth section, the live package that section's apply left
  // and main's candidate stop as live_mismatch for index.mjs, the one changed file that section lists (its live_sha256 is
  // the bytes from before its own apply), as unlisted_change for the other four and as unlisted_add for the new file.
  // index.mjs live is that section's accepted bytes, so it is the applied section meeting a newer main, not drift.
  const live = Object.fromEntries(CHANGED.map((name) => [name, section.members[name].live_sha256]));
  const candidate = { ...Object.fromEntries(CHANGED.map((name) => [name, section.members[name].accepted_sha256])), [ADDED]: section.added[ADDED] };
  const carried = { 'auto-payout-dry-run.mjs': twentyFifth.added['auto-payout-dry-run.mjs'] };
  const twentyFifthPlan = { environments: { staging: { function_name: staging.function_name, ...twentyFifth } } };
  const asInspected = evaluateRebuild({ plan: twentyFifthPlan, environment: 'staging', liveMemberHashes: { ...live, ...carried }, candidateMemberHashes: { ...candidate, ...carried }, liveInventory: {}, candidateInventory: {} });
  assert.equal(asInspected.ok, false);
  assert.deepEqual(asInspected.details.problems.map((p) => [p.code, p.reason, p.name]), [
    ['SOURCE_RECONCILIATION_REQUIRED', 'unlisted_change', 'auth-financial-totp.mjs'],
    ['DEPLOYMENT_COLLISION', 'live_mismatch', 'index.mjs'],
    ['SOURCE_RECONCILIATION_REQUIRED', 'unlisted_change', 'providers/parity/checkalt-functions.mjs'],
    ['SOURCE_RECONCILIATION_REQUIRED', 'unlisted_change', 'providers/production/checkalt-authz.mjs'],
    ['SOURCE_RECONCILIATION_REQUIRED', 'unlisted_change', 'providers/production/checkalt-submit.mjs'],
    ['SOURCE_RECONCILIATION_REQUIRED', 'unlisted_add', ADDED],
  ]);
  const mismatch = asInspected.details.problems[1];
  assert.equal(mismatch.expected_live_sha256, twentyFifth.members['index.mjs'].live_sha256);
  assert.equal(mismatch.live_sha256, twentyFifth.members['index.mjs'].accepted_sha256);
  assert.ok(staging.inspect.notes.includes(`(expected live ${mismatch.expected_live_sha256.slice(0, 8)}...)`));
  // The recorded section still makes the inspected live package READY, not BLOCKED; another live hash is a collision.
  const twentySixthPlan = { environments: { staging: { function_name: raw.environments.staging.function_name, ...staging } } };
  const result = evaluateRebuild({ plan: twentySixthPlan, environment: 'staging', liveMemberHashes: { ...live, ...carried }, candidateMemberHashes: { ...candidate, ...carried }, liveInventory: {}, candidateInventory: {} });
  assert.equal(result.ok, true, result.message);
  assert.equal(result.details.state, 'READY');
  const drifted = evaluateRebuild({ plan: twentySixthPlan, environment: 'staging', liveMemberHashes: { ...live, 'index.mjs': 'c'.repeat(64) }, candidateMemberHashes: candidate, liveInventory: {}, candidateInventory: {} });
  assert.equal(drifted.ok, false);
  assert.equal(drifted.code, 'DEPLOYMENT_COLLISION');
  // Another changed member or dependency still blocks.
  const extra = evaluateRebuild({ plan: twentySixthPlan, environment: 'staging', liveMemberHashes: { ...live, 'workflow-rpc.mjs': 'a'.repeat(64) }, candidateMemberHashes: { ...candidate, 'workflow-rpc.mjs': 'b'.repeat(64) }, liveInventory: {}, candidateInventory: {} });
  assert.equal(extra.ok, false);
  assert.equal(extra.code, 'SOURCE_RECONCILIATION_REQUIRED');
  assert.deepEqual(extra.details.problems.map((p) => p.reason), ['unlisted_change']);
  const dep = evaluateRebuild({ plan: twentySixthPlan, environment: 'staging', liveMemberHashes: live, candidateMemberHashes: candidate, liveInventory: { 'node_modules/@smithy/types': '4.21.0' }, candidateInventory: { 'node_modules/@smithy/types': '4.22.0' } });
  assert.equal(dep.ok, false);
  assert.equal(dep.code, 'SOURCE_RECONCILIATION_REQUIRED');
  assert.deepEqual(dep.details.problems.map((p) => p.reason), ['unlisted_dependency_change']);
});

test('the staging history keeps the twenty-fifth section (inspect 49603094722, apply 49606788394): the practice-mode automatic payout job rebuild (1 changed, 1 added, 0 removed, no dependency change)', () => {
  const raw = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/lambda-rebuild-plan.json'), 'utf8'));
  // The twenty-sixth section (inspect 49629913566) moved the twenty-fifth into history[24] verbatim.
  const staging = raw.environments.staging.history[24];
  const twentyFourth = raw.environments.staging.history[23];
  const twentieth = raw.environments.staging.history[19];
  // Applied 2026-12-15 (run 49606788394, job 152764827338) with the phrase "DEPLOY FULL API PACKAGE TO STAGING". The staging
  // acceptance is the guarded apply and its verification.
  assert.equal(staging.status, 'applied');
  assert.equal(staging.applied.run_id, '49606788394');
  assert.equal(staging.applied.run_url, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/49606788394');
  assert.equal(staging.applied.main_commit, 'a1a9bfb97935734f20227ed18b17c08a02d61518');
  assert.equal(staging.applied.approval_phrase, 'DEPLOY FULL API PACKAGE TO STAGING');
  assert.equal(staging.applied.code_sha256_before, staging.inspect.live_code_sha256);
  assert.equal(staging.applied.revision_id_before, staging.inspect.live_revision_id);
  assert.equal(staging.applied.candidate_zip_sha256, staging.inspect.candidate_zip_sha256);
  assert.equal(staging.applied.code_sha256_after, 'al+NGDSPSbvfFjG9gGxy8t5Qff0YwDOiq9/rCNxQugA=');
  assert.equal(staging.applied.revision_id_after, 'f1d5a6ed-7710-4433-9f5a-cff26da51364');
  assert.equal(staging.applied.applied_at, '2026-12-15T17:48:00.657Z');
  assert.equal(staging.applied.state, 'VERIFIED');
  assert.deepEqual(staging.applied.smoke, ['/health', '/db-health', '/db-readonly-validate']);
  // A Lambda CodeSha256 is the base64 of the package's SHA-256: the live package is the candidate ZIP.
  assert.equal(Buffer.from(staging.applied.code_sha256_after, 'base64').toString('hex'), staging.applied.candidate_zip_sha256);
  for (const evidence of ['#2441', '#2439', 'Then deploy the practice-mode job to staging', 'Yes, merge the plan and record PRs when green', 'a1a9bfb', '3c632e4', '152764827338', 'github-staging-rebuild-49606788394', 'f11bfcebddfa241c86c52a1ba52b341f535b2002ec874fa4c9b947f922d6177d', '50af23bd-d9df-4161-ad47-dc2f5707120a', '718b0a83a4118375ad85e0f5da8d9c9bed92dbcafb0e338097c6e47dcf8684e9', '7067 members', 'AWS_AUTO_PAYOUT_DRY_RUN_ENABLED', 'answered 200 ok for /health, /db-health and /db-readonly-validate', 'Not verified by this record']) {
    assert.ok(staging.applied.notes.includes(evidence), evidence);
  }
  assert.equal(raw.environments.staging.history.length, 42);
  assert.equal(twentyFourth.inspect.run_id, '49594479345');
  assert.equal(twentyFourth.applied.run_id, '49599871283');
  assert.equal(staging.inspect.run_id, '49603094722');
  assert.equal(staging.inspect.run_url, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/49603094722');
  assert.equal(staging.inspect.main_commit, 'cf826c02491b69fa3ddd1e2bcf595d88a7dddcc5');
  assert.equal(staging.inspect.candidate_zip_sha256, '6a5f8d18348f49bbdf1631bd806c72f2de507dfd18c033a2abdfeb08dc50ba00');
  assert.equal(staging.inspect.live_member_count, 7066);
  assert.equal(staging.inspect.candidate_member_count, 7067);
  assert.equal(staging.inspect.same, 229);
  assert.equal(staging.inspect.changed, 1);
  assert.equal(staging.inspect.added, 1);
  assert.equal(staging.inspect.removed, 0);
  assert.deepEqual(staging.inspect.dependency_counts, { live: 59, candidate: 59 });
  // The live package and its RevisionId are the twenty-fourth apply's own after state.
  assert.equal(staging.inspect.live_code_sha256, 'ZhJItcOTVxYEy8s6oi8ooz3cGIC2zW8y4vEgQ+NgE4Y=');
  assert.equal(staging.inspect.live_code_sha256, twentyFourth.applied.code_sha256_after);
  assert.equal(staging.inspect.live_revision_id, 'ab91b9f2-ce41-4bd7-9f8b-427ad2c2f7c6');
  assert.equal(staging.inspect.live_revision_id, twentyFourth.applied.revision_id_after);
  for (const evidence of ['#2439', '56db060', 'cf826c0', 'Then deploy the practice-mode job to staging', '152751532885', 'BLOCKED', 'unlisted_change', 'unlisted_add', 'history[23]', 'history[19]', 'do_not_overlay', 'READ ONLY', 'aws_auto_payouts_claim', 'AWS_AUTO_PAYOUT_DRY_RUN_ENABLED', 'no schedule invokes it', 'answered 200 ok for /health, /db-health and /db-readonly-validate', 'DEPLOY FULL API PACKAGE TO STAGING', 'expected_live_code_sha256 ZhJItcOTVxYEy8s6oi8ooz3cGIC2zW8y4vEgQ+NgE4Y=', 'Planning only until applied', 'Not verified by this record']) {
    assert.ok(staging.inspect.notes.includes(evidence), evidence);
  }
  const section = staging;
  assert.deepEqual(Object.keys(section.members), ['index.mjs']);
  assert.deepEqual(Object.keys(section.added), ['auto-payout-dry-run.mjs']);
  assert.deepEqual(section.removed, {});
  assert.deepEqual(section.dependencies, { added: {}, removed: {}, changed: {} });
  // Accepted and added are main's bytes; index.mjs live is the bytes the twentieth section applied (the auto-payout dry
  // run route manifest's live_sha256). The twenty-first to twenty-fourth sections did not touch index.mjs.
  const apiRoot = path.join(REPO_ROOT, 'aws/functions/api');
  // (The automatic check deposit job route plan, 2026-12-15, moved index.mjs on from the bytes this section applied:
  // onMain is a file's bytes before that plan. The twenty-sixth section lists the bytes of a main that carries it.)
  // (And the automatic payout job route plan, 2026-12-15, planning only, moved it on again: mainNow is a file's bytes
  // before that plan.)
  const mainNow = (name) => autoPayoutRouteBefore(name, sha256(fs.readFileSync(path.join(apiRoot, name))));
  const onMain = (name) => autoDepositRouteBefore(name, sha256(fs.readFileSync(path.join(apiRoot, name))));
  assert.equal(AUTO_DEPOSIT_ROUTE.deploy_authorized, false);
  assert.equal(AUTO_DEPOSIT_ROUTE.members['index.mjs'].previous_manifest, PAYOUT_DRY_RUN_ROUTE_MANIFEST);
  assert.equal(AUTO_DEPOSIT_ROUTE.members['index.mjs'].live_sha256, section.members['index.mjs'].accepted_sha256);
  assert.equal(AUTO_DEPOSIT_ROUTE.members['index.mjs'].accepted_sha256, mainNow('index.mjs'));
  assert.notEqual(mainNow('index.mjs'), section.members['index.mjs'].accepted_sha256);
  const member = section.members['index.mjs'];
  assert.equal(member.accepted_sha256, onMain('index.mjs'));
  assert.equal(section.added['auto-payout-dry-run.mjs'], onMain('auto-payout-dry-run.mjs'));
  assert.equal(member.live_sha256, twentieth.members['index.mjs'].accepted_sha256);
  assert.equal(PAYOUT_DRY_RUN_ROUTE.deploy_authorized, false);
  assert.equal(PAYOUT_DRY_RUN_ROUTE.members['index.mjs'].live_sha256, member.live_sha256);
  assert.equal(PAYOUT_DRY_RUN_ROUTE.members['index.mjs'].accepted_sha256, member.accepted_sha256);
  assert.ok(staging.inspect.notes.includes(PAYOUT_DRY_RUN_ROUTE_MANIFEST));
  for (const between of raw.environments.staging.history.slice(20, 24)) assert.equal(between.members['index.mjs'], undefined);
  assert.notEqual(member.live_sha256, member.accepted_sha256);
  assert.ok(staging.inspect.notes.includes(`index.mjs ${member.live_sha256.slice(0, 8)}... -> ${member.accepted_sha256.slice(0, 8)}...`));
  assert.ok(staging.inspect.notes.includes(`auto-payout-dry-run.mjs ${section.added['auto-payout-dry-run.mjs'].slice(0, 8)}...`));
  // Neither file is an overlay member.
  const overlayPlan = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/production-api-overlay-plan.json'), 'utf8'));
  for (const name of ['index.mjs', 'auto-payout-dry-run.mjs']) {
    assert.ok(!overlayPlan.order.includes(name), name);
    assert.equal(overlayPlan.members[name], undefined, name);
  }
  assert.ok(overlayPlan.do_not_overlay.includes('index.mjs'));
  // No other rebuild section, in either environment, lists these bytes: production does not have them.
  // (The sixteenth production section, inspect 49693064485, lists main's bytes and is applied by run 49696437587; history[15]
  // since the seventeenth.)
  assertSixteenthProductionApplied(raw);
  for (const other of [raw.environments.staging, ...raw.environments.staging.history.filter((entry) => entry !== staging), ...raw.environments.production.history.slice(0, 15)]) {
    assert.notEqual(other.members?.['index.mjs']?.accepted_sha256, member.accepted_sha256);
    assert.equal(other.added?.['auto-payout-dry-run.mjs'], undefined);
  }
  // The recorded section still makes the inspected live package READY, not BLOCKED; another live hash is a collision.
  const twentyFifthPlan = { environments: { staging: { function_name: raw.environments.staging.function_name, ...staging } } };
  const live = { 'index.mjs': member.live_sha256 };
  const candidate = { 'index.mjs': member.accepted_sha256, 'auto-payout-dry-run.mjs': section.added['auto-payout-dry-run.mjs'] };
  const result = evaluateRebuild({ plan: twentyFifthPlan, environment: 'staging', liveMemberHashes: live, candidateMemberHashes: candidate, liveInventory: {}, candidateInventory: {} });
  assert.equal(result.ok, true, result.message);
  assert.equal(result.details.state, 'READY');
  const drifted = evaluateRebuild({ plan: twentyFifthPlan, environment: 'staging', liveMemberHashes: { 'index.mjs': 'c'.repeat(64) }, candidateMemberHashes: candidate, liveInventory: {}, candidateInventory: {} });
  assert.equal(drifted.ok, false);
  assert.equal(drifted.code, 'DEPLOYMENT_COLLISION');
  // Another changed member or dependency still blocks.
  const extra = evaluateRebuild({ plan: twentyFifthPlan, environment: 'staging', liveMemberHashes: { ...live, 'workflow-rpc.mjs': 'a'.repeat(64) }, candidateMemberHashes: { ...candidate, 'workflow-rpc.mjs': 'b'.repeat(64) }, liveInventory: {}, candidateInventory: {} });
  assert.equal(extra.ok, false);
  assert.equal(extra.code, 'SOURCE_RECONCILIATION_REQUIRED');
  assert.deepEqual(extra.details.problems.map((p) => p.reason), ['unlisted_change']);
  const dep = evaluateRebuild({ plan: twentyFifthPlan, environment: 'staging', liveMemberHashes: live, candidateMemberHashes: candidate, liveInventory: { 'node_modules/@smithy/types': '4.21.0' }, candidateInventory: { 'node_modules/@smithy/types': '4.22.0' } });
  assert.equal(dep.ok, false);
  assert.equal(dep.code, 'SOURCE_RECONCILIATION_REQUIRED');
  assert.deepEqual(dep.details.problems.map((p) => p.reason), ['unlisted_dependency_change']);
});

test('the staging history keeps the twenty-fourth section (inspect 49594479345, apply 49599871283): the automatic payout API for one check rebuild (2 changed, 1 added, 0 removed, no dependency change)', () => {
  const raw = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/lambda-rebuild-plan.json'), 'utf8'));
  // The twenty-fifth section (inspect 49603094722) moved the twenty-fourth into history[23] verbatim.
  const staging = raw.environments.staging.history[23];
  const twentyThird = raw.environments.staging.history[22];
  // Applied 2026-12-15 (run 49599871283, job 152739926610) with the phrase "DEPLOY FULL API PACKAGE TO STAGING". The staging
  // acceptance is the guarded apply and its verification.
  assert.equal(staging.status, 'applied');
  assert.equal(staging.applied.run_id, '49599871283');
  assert.equal(staging.applied.run_url, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/49599871283');
  assert.equal(staging.applied.main_commit, '696b1c1a148227ab5a2dec5782951a2066fbb69c');
  assert.equal(staging.applied.approval_phrase, 'DEPLOY FULL API PACKAGE TO STAGING');
  assert.equal(staging.applied.code_sha256_before, staging.inspect.live_code_sha256);
  assert.equal(staging.applied.revision_id_before, staging.inspect.live_revision_id);
  assert.equal(staging.applied.candidate_zip_sha256, staging.inspect.candidate_zip_sha256);
  assert.equal(staging.applied.code_sha256_after, 'ZhJItcOTVxYEy8s6oi8ooz3cGIC2zW8y4vEgQ+NgE4Y=');
  assert.equal(staging.applied.revision_id_after, 'ab91b9f2-ce41-4bd7-9f8b-427ad2c2f7c6');
  assert.equal(staging.applied.applied_at, '2026-12-15T17:15:25.721Z');
  assert.equal(staging.applied.state, 'VERIFIED');
  assert.deepEqual(staging.applied.smoke, ['/health', '/db-health', '/db-readonly-validate']);
  // A Lambda CodeSha256 is the base64 of the package's SHA-256: the live package is the candidate ZIP.
  assert.equal(Buffer.from(staging.applied.code_sha256_after, 'base64').toString('hex'), staging.applied.candidate_zip_sha256);
  for (const evidence of ['#2438', '#2436', 'Then deploy the auto payout API to staging', 'Yes, merge the plan and record PRs when green', '696b1c1', '5f4dbe2', '152739926610', 'github-staging-rebuild-49599871283', '907269c745d931a8b459592ee76edbdc75c378361cae3f445c253cfa4a5c7c26', 'cbe725f2-6f3f-4e6a-b1b8-3465c61aa750', '718b0a83a4118375ad85e0f5da8d9c9bed92dbcafb0e338097c6e47dcf8684e9', '7066 members', 'live_mismatch', 'answered 200 ok for /health, /db-health and /db-readonly-validate', '#2437', 'Not verified by this record']) {
    assert.ok(staging.applied.notes.includes(evidence), evidence);
  }
  assert.equal(raw.environments.staging.history.length, 42);
  assert.equal(twentyThird.inspect.run_id, '49570309367');
  assert.equal(twentyThird.applied.run_id, '49574604454');
  assert.equal(staging.inspect.run_id, '49594479345');
  assert.equal(staging.inspect.run_url, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/49594479345');
  assert.equal(staging.inspect.main_commit, '6c2d2107c570f99ea8a2be474405edea589065e2');
  assert.equal(staging.inspect.candidate_zip_sha256, '661248b5c393571604cbcb3aa22f28a33ddc1880b6cd6f32e2f12043e3601386');
  assert.equal(staging.inspect.live_member_count, 7065);
  assert.equal(staging.inspect.candidate_member_count, 7066);
  assert.equal(staging.inspect.same, 227);
  assert.equal(staging.inspect.changed, 2);
  assert.equal(staging.inspect.added, 1);
  assert.equal(staging.inspect.removed, 0);
  assert.deepEqual(staging.inspect.dependency_counts, { live: 59, candidate: 59 });
  // The live package and its RevisionId are the twenty-third apply's own after state.
  assert.equal(staging.inspect.live_code_sha256, '+jSFxTRClBbuSBMBW3fbRdavllXa1PINP0CdZKW4/IU=');
  assert.equal(staging.inspect.live_code_sha256, twentyThird.applied.code_sha256_after);
  assert.equal(staging.inspect.live_revision_id, '5f7d7092-89ed-401f-a205-9d5407666621');
  assert.equal(staging.inspect.live_revision_id, twentyThird.applied.revision_id_after);
  for (const evidence of ['#2436', '6c2d210', 'Then deploy the auto payout API to staging', 'Yes, merge the plan and record PRs when green', '152720602488', 'BLOCKED', 'DEPLOYMENT_COLLISION live_mismatch', 'unlisted_add', 'Why live_mismatch and not unlisted_change', 'not drift', 'history[22]', 'check-auto-payout', 'payout.auto_arm', '196_check_auto_payouts.sql', 'overlay members', '49583948109', '49584705754', 'check_auto_payout_not_ready', 'answered 200 ok for /health, /db-health and /db-readonly-validate', 'DEPLOY FULL API PACKAGE TO STAGING', 'expected_live_code_sha256 +jSFxTRClBbuSBMBW3fbRdavllXa1PINP0CdZKW4/IU=', 'Planning only until applied', 'Not verified by this record', 'The route sends no money', 'Production does not have these bytes']) {
    assert.ok(staging.inspect.notes.includes(evidence), evidence);
  }
  const section = staging;
  const CHANGED = ['app-services.mjs', 'auth-financial-totp.mjs'];
  const ADDED = 'check-auto-payout.mjs';
  assert.deepEqual(Object.keys(section.members), CHANGED);
  assert.deepEqual(Object.keys(section.added), [ADDED]);
  assert.deepEqual(section.removed, {});
  assert.deepEqual(section.dependencies, { added: {}, removed: {}, changed: {} });
  // Accepted and added are main's bytes and the payout manifest's accepted bytes; each live hash is the bytes the
  // twenty-third section accepted and its apply put on staging. All three are overlay members; the overlay plan lists the
  // accepted bytes as planning only, from the bytes production has (the twenty-third section's own live bytes), which
  // staging has moved on from.
  const apiRoot = path.join(REPO_ROOT, 'aws/functions/api');
  // (The automatic check deposit job plan, 2026-12-15, planning only, superseded the auth-financial-totp.mjs row with main's
  // newer bytes, the same live bytes expected: onMain is a file's bytes before that plan and overlayPlan the rows as they
  // stood before it. This section does not cover a main that carries that plan.)
  const mainNow = (name) => sha256(fs.readFileSync(path.join(apiRoot, name)));
  const onMain = (name) => autoDepositJobBefore(name, mainNow(name));
  const committedOverlayPlan = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/production-api-overlay-plan.json'), 'utf8'));
  const overlayPlan = { ...committedOverlayPlan, members: Object.fromEntries(Object.entries(committedOverlayPlan.members).map(([name, row]) => [name, autoDepositJobRowPre(row)])) };
  assert.equal(AUTO_DEPOSIT_JOB.deploy_authorized, false);
  assert.equal(AUTO_DEPOSIT_JOB.members['auth-financial-totp.mjs'].supersedes_unapplied_manifest, PAYOUT_API_MANIFEST);
  // (Read before the sixteenth production rebuild record, 2026-12-16, which put these bytes live: rebuild16RecordRowPre.)
  assert.equal(rebuild16RecordRowPre(committedOverlayPlan.members['auth-financial-totp.mjs']).manifest, AUTO_DEPOSIT_JOB_MANIFEST);
  assert.equal(committedOverlayPlan.members['auth-financial-totp.mjs'].accepted_sha256, mainNow('auth-financial-totp.mjs'));
  assert.notEqual(mainNow('auth-financial-totp.mjs'), section.members['auth-financial-totp.mjs'].accepted_sha256);
  assert.equal(PAYOUT_API.deploy_authorized, false);
  assert.ok(staging.inspect.notes.includes(PAYOUT_API_MANIFEST));
  for (const name of CHANGED) {
    const member = section.members[name];
    assert.equal(member.accepted_sha256, onMain(name), name);
    assert.notEqual(member.live_sha256, member.accepted_sha256, name);
    assert.equal(member.live_sha256, twentyThird.members[name].accepted_sha256, name);
    assert.equal(PAYOUT_API.members[name].operation, 'replace', name);
    assert.equal(PAYOUT_API.members[name].accepted_sha256, member.accepted_sha256, name);
    assert.ok(overlayPlan.order.includes(name), name);
    assert.equal(overlayPlan.members[name].manifest, PAYOUT_API_MANIFEST, name);
    assert.equal(overlayPlan.members[name].accepted_sha256, member.accepted_sha256, name);
    assert.equal(overlayPlan.members[name].expected_live_sha256, twentyThird.members[name].live_sha256, name);
    assert.notEqual(overlayPlan.members[name].expected_live_sha256, member.live_sha256, name);
    assert.ok(staging.inspect.notes.includes(`${name} ${member.live_sha256.slice(0, 8)}... -> ${member.accepted_sha256.slice(0, 8)}... (expected live ${twentyThird.members[name].live_sha256.slice(0, 8)}...)`), name);
  }
  assert.equal(section.added[ADDED], onMain(ADDED));
  assert.equal(PAYOUT_API.members[ADDED].operation, 'add');
  assert.equal(PAYOUT_API.members[ADDED].live_sha256, null);
  assert.equal(PAYOUT_API.members[ADDED].accepted_sha256, section.added[ADDED]);
  assert.ok(overlayPlan.order.includes(ADDED));
  assert.equal(overlayPlan.members[ADDED].operation, 'add');
  assert.equal(overlayPlan.members[ADDED].manifest, PAYOUT_API_MANIFEST);
  assert.equal(overlayPlan.members[ADDED].accepted_sha256, section.added[ADDED]);
  assert.ok(staging.inspect.notes.includes(`${ADDED} ${section.added[ADDED].slice(0, 8)}...`));
  // No other rebuild section, in either environment, lists the new bytes or the added file: no production rebuild
  // carries them.
  // (The sixteenth production section, inspect 49693064485, lists main's bytes and is applied by run 49696437587; history[15]
  // since the seventeenth.)
  assertSixteenthProductionApplied(raw);
  for (const other of [raw.environments.staging, ...raw.environments.staging.history.filter((entry) => entry !== staging), ...raw.environments.production.history.slice(0, 15)]) {
    for (const name of CHANGED) assert.notEqual(other.members?.[name]?.accepted_sha256, section.members[name].accepted_sha256, name);
    assert.equal(other.members?.[ADDED], undefined);
    assert.equal(other.added?.[ADDED], undefined);
  }
  // What the inspect read, replayed: against the applied twenty-third section, the live package that section's apply left
  // (its accepted bytes) and main's candidate stop as live_mismatch for the two files that section lists, because its
  // live_sha256 is the bytes from before its own apply, and as unlisted_add for the new file. The live bytes are that
  // section's accepted bytes, so it is the applied section meeting a newer main, not drift.
  const live = Object.fromEntries(CHANGED.map((name) => [name, section.members[name].live_sha256]));
  const candidate = { ...Object.fromEntries(CHANGED.map((name) => [name, section.members[name].accepted_sha256])), [ADDED]: section.added[ADDED] };
  const carried = { 'db-readonly-validate.mjs': twentyThird.members['db-readonly-validate.mjs'].accepted_sha256, 'auto-deposit-optin.mjs': twentyThird.added['auto-deposit-optin.mjs'] };
  const twentyThirdPlan = { environments: { staging: { function_name: staging.function_name, ...twentyThird } } };
  const asInspected = evaluateRebuild({ plan: twentyThirdPlan, environment: 'staging', liveMemberHashes: { ...live, ...carried }, candidateMemberHashes: { ...candidate, ...carried }, liveInventory: {}, candidateInventory: {} });
  assert.equal(asInspected.ok, false);
  assert.deepEqual(asInspected.details.problems.map((p) => [p.code, p.reason, p.name]), [
    ['DEPLOYMENT_COLLISION', 'live_mismatch', 'app-services.mjs'],
    ['DEPLOYMENT_COLLISION', 'live_mismatch', 'auth-financial-totp.mjs'],
    ['SOURCE_RECONCILIATION_REQUIRED', 'unlisted_add', ADDED],
  ]);
  for (const problem of asInspected.details.problems.slice(0, 2)) {
    assert.equal(problem.expected_live_sha256, twentyThird.members[problem.name].live_sha256, problem.name);
    assert.equal(problem.live_sha256, twentyThird.members[problem.name].accepted_sha256, problem.name);
  }
  // The recorded section still makes the inspected live package READY, not BLOCKED; another live hash is a collision.
  const twentyFourthPlan = { environments: { staging: { function_name: raw.environments.staging.function_name, ...staging } } };
  const result = evaluateRebuild({ plan: twentyFourthPlan, environment: 'staging', liveMemberHashes: { ...live, ...carried }, candidateMemberHashes: { ...candidate, ...carried }, liveInventory: {}, candidateInventory: {} });
  assert.equal(result.ok, true, result.message);
  assert.equal(result.details.state, 'READY');
  const drifted = evaluateRebuild({ plan: twentyFourthPlan, environment: 'staging', liveMemberHashes: { ...live, 'app-services.mjs': 'c'.repeat(64) }, candidateMemberHashes: candidate, liveInventory: {}, candidateInventory: {} });
  assert.equal(drifted.ok, false);
  assert.equal(drifted.code, 'DEPLOYMENT_COLLISION');
  // The bytes from before the twenty-third apply are not what this section starts from either.
  const stale = evaluateRebuild({ plan: twentyFourthPlan, environment: 'staging', liveMemberHashes: { ...live, 'app-services.mjs': twentyThird.members['app-services.mjs'].live_sha256 }, candidateMemberHashes: candidate, liveInventory: {}, candidateInventory: {} });
  assert.equal(stale.ok, false);
  assert.equal(stale.code, 'DEPLOYMENT_COLLISION');
  // Another changed member or dependency still blocks.
  const extra = evaluateRebuild({ plan: twentyFourthPlan, environment: 'staging', liveMemberHashes: { ...live, 'workflow-rpc.mjs': 'a'.repeat(64) }, candidateMemberHashes: { ...candidate, 'workflow-rpc.mjs': 'b'.repeat(64) }, liveInventory: {}, candidateInventory: {} });
  assert.equal(extra.ok, false);
  assert.equal(extra.code, 'SOURCE_RECONCILIATION_REQUIRED');
  assert.deepEqual(extra.details.problems.map((p) => p.reason), ['unlisted_change']);
  const dep = evaluateRebuild({ plan: twentyFourthPlan, environment: 'staging', liveMemberHashes: live, candidateMemberHashes: candidate, liveInventory: { 'node_modules/@smithy/types': '4.21.0' }, candidateInventory: { 'node_modules/@smithy/types': '4.22.0' } });
  assert.equal(dep.ok, false);
  assert.equal(dep.code, 'SOURCE_RECONCILIATION_REQUIRED');
  assert.deepEqual(dep.details.problems.map((p) => p.reason), ['unlisted_dependency_change']);
});

test('the staging history keeps the twenty-third section (inspect 49570309367, apply 49574604454): the automatic check deposits opt-in API and SQL 195 validator rebuild (3 changed, 1 added, 0 removed, no dependency change)', () => {
  const raw = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/lambda-rebuild-plan.json'), 'utf8'));
  // The twenty-fourth section (inspect 49594479345) moved the twenty-third into history[22] verbatim.
  const staging = raw.environments.staging.history[22];
  const twentySecond = raw.environments.staging.history[21];
  const thirteenth = raw.environments.staging.history[12];
  // Applied 2026-12-15 (run 49574604454, job 152649104135) on the owner's "DEPLOY FULL API PACKAGE TO STAGING". The staging
  // acceptance is the guarded apply and its verification.
  assert.equal(staging.status, 'applied');
  assert.equal(staging.applied.run_id, '49574604454');
  assert.equal(staging.applied.run_url, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/49574604454');
  assert.equal(staging.applied.main_commit, 'daca822cbb1f70ec3a9a5ed4f9394a373167192b');
  assert.equal(staging.applied.approval_phrase, 'DEPLOY FULL API PACKAGE TO STAGING');
  assert.equal(staging.applied.code_sha256_before, staging.inspect.live_code_sha256);
  assert.equal(staging.applied.revision_id_before, staging.inspect.live_revision_id);
  assert.equal(staging.applied.candidate_zip_sha256, staging.inspect.candidate_zip_sha256);
  assert.equal(staging.applied.code_sha256_after, '+jSFxTRClBbuSBMBW3fbRdavllXa1PINP0CdZKW4/IU=');
  assert.equal(staging.applied.revision_id_after, '5f7d7092-89ed-401f-a205-9d5407666621');
  assert.equal(staging.applied.applied_at, '2026-12-15T15:21:22.086Z');
  assert.equal(staging.applied.state, 'VERIFIED');
  assert.deepEqual(staging.applied.smoke, ['/health', '/db-health', '/db-readonly-validate']);
  // A Lambda CodeSha256 is the base64 of the package's SHA-256: the live package is the candidate ZIP.
  assert.equal(Buffer.from(staging.applied.code_sha256_after, 'base64').toString('hex'), staging.applied.candidate_zip_sha256);
  // /db-readonly-validate answered 200 again with this apply; the notes keep the cause as inferred.
  for (const evidence of ['#2433', '#2430', '#2432', 'Then deploy the opt-in card to staging', 'Merge plan PR when green', 'daca822', '1522723', '152649104135', 'github-staging-rebuild-49574604454', 'cc31d9c001b51635ea66f7664574371b7f6f7408aa699f508d64c0ebfd4a21f9', 'be555310-ad58-4937-9f5d-92f07f1e81f7', '718b0a83a4118375ad85e0f5da8d9c9bed92dbcafb0e338097c6e47dcf8684e9', '7065 members', 'answered 200 ok for /health, /db-health and /db-readonly-validate', 'turned green with this apply', 'consistent with the inferred trigger-count cause', '49574825233', '49574947533', 'index-CY8P1F2E.js', 'not in the run log', 'Not verified by this record', 'not verified by this record']) {
    assert.ok(staging.applied.notes.includes(evidence), evidence);
  }
  assert.equal(raw.environments.staging.history.length, 42);
  assert.equal(twentySecond.inspect.run_id, '49507335695');
  assert.equal(twentySecond.applied.run_id, '49535596847');
  assert.equal(staging.inspect.run_id, '49570309367');
  assert.equal(staging.inspect.run_url, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/49570309367');
  assert.equal(staging.inspect.main_commit, 'f076e95ad0d38fc7ebd0ed99ee1549d41166a6f4');
  assert.equal(staging.inspect.candidate_zip_sha256, 'fa3485c534429416ee4813015b77db45d6af9655dad4f20d3f409d64a5b8fc85');
  assert.equal(staging.inspect.live_member_count, 7064);
  assert.equal(staging.inspect.candidate_member_count, 7065);
  assert.equal(staging.inspect.same, 225);
  assert.equal(staging.inspect.changed, 3);
  assert.equal(staging.inspect.added, 1);
  assert.equal(staging.inspect.removed, 0);
  assert.deepEqual(staging.inspect.dependency_counts, { live: 59, candidate: 59 });
  // The live package and its RevisionId are the twenty-second apply's own after state.
  assert.equal(staging.inspect.live_code_sha256, 'hFZrfesf1zWDLee3etto2KfqDIibZA3q8zun7mPpTc4=');
  assert.equal(staging.inspect.live_code_sha256, twentySecond.applied.code_sha256_after);
  assert.equal(staging.inspect.live_revision_id, 'd9efa77d-d51d-4fd8-9db9-c9b4d98caff9');
  assert.equal(staging.inspect.live_revision_id, twentySecond.applied.revision_id_after);
  // The run's smoke did not pass (/db-readonly-validate 503), and the notes say so instead of claiming three 200s.
  for (const evidence of ['#2430', 'c970794', '#2432', 'f076e95', 'Then deploy the opt-in card to staging', 'Merge fix when green', 'Merge plan PR when green', '152633738187', '49563204271', 'history[15]', 'staging-sql-live.json', '49535596847', 'The cause is inferred, not observed', 'expects 200', 'the apply\'s own smoke is the proof either way', 'BLOCKED', 'unlisted_change', 'unlisted_add', 'history[21]', 'history[12]', 'tenant-auto-deposit-optin', 'deposit.auto_optin', '195_tenant_auto_deposit_optin.sql', 'overlay members', '48196972350', '/db-health answered 200 ok', '/db-readonly-validate answered 503 unhealthy', 'exit code 1', '49550379507', 'DEPLOY FULL API PACKAGE TO STAGING', 'expected_live_code_sha256 hFZrfesf1zWDLee3etto2KfqDIibZA3q8zun7mPpTc4=', 'Planning only until applied', 'Not verified by this record', 'Production does not have these bytes']) {
    assert.ok(staging.inspect.notes.includes(evidence), evidence);
  }
  assert.ok(!staging.inspect.notes.includes('answered 200 ok for /health, /db-health and /db-readonly-validate'));
  const section = staging;
  const CHANGED = ['app-services.mjs', 'auth-financial-totp.mjs', 'db-readonly-validate.mjs'];
  const MANIFESTS = { 'app-services.mjs': [AUTO_OPTIN, AUTO_OPTIN_MANIFEST], 'auth-financial-totp.mjs': [AUTO_OPTIN, AUTO_OPTIN_MANIFEST], 'db-readonly-validate.mjs': [VALIDATOR_SQL195, VALIDATOR_SQL195_MANIFEST] };
  const ADDED = 'auto-deposit-optin.mjs';
  assert.deepEqual(Object.keys(section.members), CHANGED);
  assert.deepEqual(Object.keys(section.added), [ADDED]);
  assert.deepEqual(section.removed, {});
  assert.deepEqual(section.dependencies, { added: {}, removed: {}, changed: {} });
  // Accepted and added are main's bytes at the inspected commit (f076e95); each live hash is its planning manifest's
  // live_sha256, which is also what the production overlay plan expects live. All four are overlay members; the overlay plan
  // listed the accepted bytes as planning only.
  // (Since the automatic payout API plan, 2026-12-15, planning only, main's app-services.mjs and auth-financial-totp.mjs
  // have moved on from the bytes this section accepts, and that plan's rows supersede the opt-in plan's in the overlay plan:
  // onMain is a file's bytes before that plan and overlayRow a row as it stood before it. This section is the inspect of
  // f076e95; it does not cover a main that carries that plan, as the last assertions of this test show.)
  const apiRoot = path.join(REPO_ROOT, 'aws/functions/api');
  const mainNow = (name) => sha256(fs.readFileSync(path.join(apiRoot, name)));
  const onMain = (name) => payoutApiBefore(name, mainNow(name));
  const committedOverlayPlan = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/production-api-overlay-plan.json'), 'utf8'));
  const overlayPlan = { ...committedOverlayPlan, members: Object.fromEntries(Object.entries(committedOverlayPlan.members).map(([name, row]) => [name, payoutApiRowPre(row)]).filter(([, row]) => row)) };
  assert.equal(AUTO_OPTIN.deploy_authorized, false);
  assert.equal(VALIDATOR_SQL195.deploy_authorized, false);
  assert.ok(staging.inspect.notes.includes(AUTO_OPTIN_MANIFEST));
  assert.ok(staging.inspect.notes.includes(VALIDATOR_SQL195_MANIFEST));
  for (const name of CHANGED) {
    const member = section.members[name];
    const [manifest, manifestPath] = MANIFESTS[name];
    assert.equal(member.accepted_sha256, onMain(name), name);
    assert.notEqual(member.live_sha256, member.accepted_sha256, name);
    assert.equal(manifest.members[name].operation, 'replace', name);
    assert.equal(manifest.members[name].live_sha256, member.live_sha256, name);
    assert.equal(manifest.members[name].accepted_sha256, member.accepted_sha256, name);
    assert.ok(overlayPlan.order.includes(name), name);
    assert.equal(overlayPlan.members[name].manifest, manifestPath, name);
    assert.equal(overlayPlan.members[name].expected_live_sha256, member.live_sha256, name);
    assert.equal(overlayPlan.members[name].accepted_sha256, member.accepted_sha256, name);
    assert.ok(staging.inspect.notes.includes(`${name} ${member.live_sha256.slice(0, 8)}... -> ${member.accepted_sha256.slice(0, 8)}...`), name);
  }
  assert.equal(section.added[ADDED], onMain(ADDED));
  assert.equal(AUTO_OPTIN.members[ADDED].operation, 'add');
  assert.equal(AUTO_OPTIN.members[ADDED].live_sha256, null);
  assert.equal(AUTO_OPTIN.members[ADDED].accepted_sha256, section.added[ADDED]);
  assert.ok(overlayPlan.order.includes(ADDED));
  assert.equal(overlayPlan.members[ADDED].operation, 'add');
  assert.equal(overlayPlan.members[ADDED].manifest, AUTO_OPTIN_MANIFEST);
  assert.equal(overlayPlan.members[ADDED].accepted_sha256, section.added[ADDED]);
  assert.ok(staging.inspect.notes.includes(`${ADDED} ${section.added[ADDED].slice(0, 8)}...`));
  // auth-financial-totp.mjs live is the bytes the thirteenth staging section applied. No staging rebuild section accepted
  // the app-services.mjs or db-readonly-validate.mjs live bytes: the partner API applied manifest records the staging
  // overlay run that put the router there, and the sixteenth section's notes read the validator bytes live. The validator
  // row of the overlay plan is held on SQL 195, which staging-sql-live.json records verified live in staging.
  for (const name of ['app-services.mjs', 'db-readonly-validate.mjs']) {
    for (const earlier of raw.environments.staging.history.slice(0, 22)) assert.notEqual(earlier.members?.[name]?.accepted_sha256, section.members[name].live_sha256, name);
  }
  assert.ok(raw.environments.staging.history[15].inspect.notes.includes('db-readonly-validate.mjs (live ' + section.members['db-readonly-validate.mjs'].live_sha256.slice(0, 8) + '...'));
  const SQL195 = 'aws/workflows/sql/195_tenant_auto_deposit_optin.sql';
  assert.equal(overlayPlan.members['db-readonly-validate.mjs'].sql_before, SQL195);
  const stagingSqlLive = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/staging-sql-live.json'), 'utf8'));
  assert.ok(JSON.stringify(stagingSqlLive).includes('run 49550379507'));
  assert.equal(section.members['auth-financial-totp.mjs'].live_sha256, thirteenth.members['auth-financial-totp.mjs'].accepted_sha256);
  const partnerAppliedPath = 'aws/tests/fixtures/production-partner-api-routes-applied-manifest-2026-12-09.json';
  const partnerApplied = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, partnerAppliedPath), 'utf8'));
  assert.equal(partnerApplied.members['app-services.mjs'].accepted_sha256, section.members['app-services.mjs'].live_sha256);
  assert.ok(partnerApplied.notes.includes('app-services.mjs apply run 48196972350'));
  assert.ok(staging.inspect.notes.includes(partnerAppliedPath));
  // No other rebuild section, in either environment, accepts these bytes or adds the file: no production rebuild
  // carries them. (The twenty-fourth section starts from them: they are its live bytes.)
  // (The sixteenth production section, inspect 49693064485, lists main's bytes and is applied by run 49696437587; history[15]
  // since the seventeenth.)
  assertSixteenthProductionApplied(raw);
  for (const other of [raw.environments.staging, ...raw.environments.staging.history.filter((entry) => entry !== staging), ...raw.environments.production.history.slice(0, 15)]) {
    for (const name of CHANGED) assert.notEqual(other.members?.[name]?.accepted_sha256, section.members[name].accepted_sha256, name);
    assert.equal(other.members?.[ADDED], undefined);
    assert.equal(other.added?.[ADDED], undefined);
  }
  // The recorded section still makes the inspected live package READY, not BLOCKED; another live hash is a collision.
  const twentyThirdPlan = { environments: { staging: { function_name: raw.environments.staging.function_name, ...staging } } };
  const live = Object.fromEntries(CHANGED.map((name) => [name, section.members[name].live_sha256]));
  const candidate = { ...Object.fromEntries(CHANGED.map((name) => [name, section.members[name].accepted_sha256])), [ADDED]: section.added[ADDED] };
  const result = evaluateRebuild({ plan: twentyThirdPlan, environment: 'staging', liveMemberHashes: live, candidateMemberHashes: candidate, liveInventory: {}, candidateInventory: {} });
  assert.equal(result.ok, true, result.message);
  assert.equal(result.details.state, 'READY');
  const drifted = evaluateRebuild({ plan: twentyThirdPlan, environment: 'staging', liveMemberHashes: { ...live, 'app-services.mjs': 'c'.repeat(64) }, candidateMemberHashes: candidate, liveInventory: {}, candidateInventory: {} });
  assert.equal(drifted.ok, false);
  assert.equal(drifted.code, 'DEPLOYMENT_COLLISION');
  // Another changed member or dependency still blocks.
  const extra = evaluateRebuild({ plan: twentyThirdPlan, environment: 'staging', liveMemberHashes: { ...live, 'workflow-rpc.mjs': 'a'.repeat(64) }, candidateMemberHashes: { ...candidate, 'workflow-rpc.mjs': 'b'.repeat(64) }, liveInventory: {}, candidateInventory: {} });
  assert.equal(extra.ok, false);
  assert.equal(extra.code, 'SOURCE_RECONCILIATION_REQUIRED');
  assert.deepEqual(extra.details.problems.map((p) => p.reason), ['unlisted_change']);
  const dep = evaluateRebuild({ plan: twentyThirdPlan, environment: 'staging', liveMemberHashes: live, candidateMemberHashes: candidate, liveInventory: { 'node_modules/@smithy/types': '4.21.0' }, candidateInventory: { 'node_modules/@smithy/types': '4.22.0' } });
  assert.equal(dep.ok, false);
  assert.equal(dep.code, 'SOURCE_RECONCILIATION_REQUIRED');
  assert.deepEqual(dep.details.problems.map((p) => p.reason), ['unlisted_dependency_change']);
  // A candidate built from a main that carries the automatic payout API (its newer app-services.mjs and
  // auth-financial-totp.mjs, and check-auto-payout.mjs added) is not what this section accepts: it stops, and needs an
  // inspect of its own (run 49594479345, the twenty-fourth section).
  const PAYOUT_ADDED = 'check-auto-payout.mjs';
  assert.equal(PAYOUT_API.members[PAYOUT_ADDED].operation, 'add');
  assert.equal(section.added[PAYOUT_ADDED], undefined);
  for (const name of ['app-services.mjs', 'auth-financial-totp.mjs']) assert.notEqual(mainNow(name), section.members[name].accepted_sha256, name);
  const moved = evaluateRebuild({
    plan: twentyThirdPlan, environment: 'staging', liveMemberHashes: live,
    candidateMemberHashes: { ...candidate, 'app-services.mjs': mainNow('app-services.mjs'), 'auth-financial-totp.mjs': mainNow('auth-financial-totp.mjs'), [PAYOUT_ADDED]: mainNow(PAYOUT_ADDED) },
    liveInventory: {}, candidateInventory: {},
  });
  assert.equal(moved.ok, false);
  assert.equal(moved.code, 'STALE_PACKAGE');
  assert.deepEqual(moved.details.problems.map((p) => p.reason), ['candidate_mismatch', 'candidate_mismatch', 'unlisted_add']);
});

test('the staging history keeps the twenty-second section (inspect 49507335695, apply 49535596847): the endorsement stamp fits-the-box rebuild (1 changed, 0 added, 0 removed, no dependency change)', () => {
  const raw = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/lambda-rebuild-plan.json'), 'utf8'));
  // The twenty-third section (inspect 49570309367) moved the twenty-second into history[21] verbatim.
  const staging = raw.environments.staging.history[21];
  const twentyFirst = raw.environments.staging.history[20];
  // Applied 2026-12-15 (run 49535596847, job 152510947418) on the owner's "DEPLOY FULL API PACKAGE TO STAGING". The staging
  // acceptance is the guarded apply and its verification.
  assert.equal(staging.status, 'applied');
  assert.equal(staging.applied.run_id, '49535596847');
  assert.equal(staging.applied.run_url, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/49535596847');
  assert.equal(staging.applied.main_commit, '1a6ba67bfd786f5b2300387e03501dada63804bf');
  assert.equal(staging.applied.approval_phrase, 'DEPLOY FULL API PACKAGE TO STAGING');
  assert.equal(staging.applied.code_sha256_before, staging.inspect.live_code_sha256);
  assert.equal(staging.applied.revision_id_before, staging.inspect.live_revision_id);
  assert.equal(staging.applied.candidate_zip_sha256, staging.inspect.candidate_zip_sha256);
  assert.equal(staging.applied.code_sha256_after, 'hFZrfesf1zWDLee3etto2KfqDIibZA3q8zun7mPpTc4=');
  assert.equal(staging.applied.revision_id_after, 'd9efa77d-d51d-4fd8-9db9-c9b4d98caff9');
  assert.equal(staging.applied.applied_at, '2026-12-15T12:03:57.959Z');
  assert.equal(staging.applied.state, 'VERIFIED');
  assert.deepEqual(staging.applied.smoke, ['/health', '/db-health', '/db-readonly-validate']);
  // A Lambda CodeSha256 is the base64 of the package's SHA-256: the live package is the candidate ZIP.
  assert.equal(Buffer.from(staging.applied.code_sha256_after, 'base64').toString('hex'), staging.applied.candidate_zip_sha256);
  for (const evidence of ['#2424', 'Then deploy the stamp and crop screen to staging', 'Merge 2424 when it\'s green, DEPLOY FULL API PACKAGE TO STAGING', '1a6ba67', '152510947418', 'github-staging-rebuild-49535596847', '87f6bbdf375bdf784e26ae26e453b2b8cb382db2d10c46cd6760bfe0294f2fd3', '45c969d2-15c2-4d21-9726-13a74f0e3cf1', '718b0a83a4118375ad85e0f5da8d9c9bed92dbcafb0e338097c6e47dcf8684e9', '49508395276', 'Operator observation', '7064 members', 'Not verified by this record', 'not verified by this record']) {
    assert.ok(staging.applied.notes.includes(evidence), evidence);
  }
  assert.equal(raw.environments.staging.history.length, 42);
  assert.equal(twentyFirst.inspect.run_id, '49449472355');
  assert.equal(twentyFirst.applied.run_id, '49453095067');
  assert.equal(staging.inspect.run_id, '49507335695');
  assert.equal(staging.inspect.run_url, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/49507335695');
  assert.equal(staging.inspect.main_commit, '1a979779ad6e37901611e732adfee4577b402740');
  assert.equal(staging.inspect.candidate_zip_sha256, '84566b7deb1fd735832de7b77adb68d8a7ea0c889b640deaf33ba7ee63e94dce');
  assert.equal(staging.inspect.live_member_count, 7064);
  assert.equal(staging.inspect.candidate_member_count, 7064);
  assert.equal(staging.inspect.same, 227);
  assert.equal(staging.inspect.changed, 1);
  assert.equal(staging.inspect.added, 0);
  assert.equal(staging.inspect.removed, 0);
  assert.deepEqual(staging.inspect.dependency_counts, { live: 59, candidate: 59 });
  // The live package and its RevisionId are the twenty-first apply's own after state.
  assert.equal(staging.inspect.live_code_sha256, 'cUNMChqF2cQG0r4ml2IofFkvXV8G+CkawjZYJFzzKtk=');
  assert.equal(staging.inspect.live_code_sha256, twentyFirst.applied.code_sha256_after);
  assert.equal(staging.inspect.live_revision_id, 'd2bcc4cc-34c4-4c93-a510-06e9bef374eb');
  assert.equal(staging.inspect.live_revision_id, twentyFirst.applied.revision_id_after);
  // The run's smoke did not pass (/db-health 503), and the notes say so instead of claiming three 200s.
  for (const evidence of ['#2421', '19340d7', 'Build the stamp fits the box now', 'Merge 2421, 2422 and 2423', 'Then deploy the stamp and crop screen to staging', '152412794129', '1a97977', 'BLOCKED', 'unlisted_change', 'history[20]', 'endorsement_override.box', 'is an overlay member', '/db-health answered 503 unhealthy', '/db-readonly-validate was not requested', '#2423', 'DEPLOY FULL API PACKAGE TO STAGING', 'expected_live_code_sha256 cUNMChqF2cQG0r4ml2IofFkvXV8G+CkawjZYJFzzKtk=', 'Planning only until applied', 'Not verified by this record', 'Production does not have these bytes']) {
    assert.ok(staging.inspect.notes.includes(evidence), evidence);
  }
  assert.ok(!staging.inspect.notes.includes('answered 200 ok for /health, /db-health and /db-readonly-validate'));
  const section = staging;
  assert.deepEqual(Object.keys(section.members), ['endorsement-composite.mjs']);
  assert.deepEqual(section.added, {});
  assert.deepEqual(section.removed, {});
  assert.deepEqual(section.dependencies, { added: {}, removed: {}, changed: {} });
  // Accepted is main's bytes; live is the stamp-fits-box manifest's live_sha256, which is also what the production overlay
  // plan expects live. The file is an overlay member; the overlay plan lists the accepted bytes as planning only.
  const member = section.members['endorsement-composite.mjs'];
  // (Main's bytes read before the endorsement stamp grows the box plan, 2026-12-16, which moved the file on. The twenty-ninth
  // section lists the bytes of a main that carries it.)
  const onMain = stampGrowBefore('endorsement-composite.mjs', sha256(fs.readFileSync(path.join(REPO_ROOT, 'aws/functions/api/endorsement-composite.mjs'))));
  assert.equal(member.accepted_sha256, onMain);
  assert.notEqual(member.live_sha256, member.accepted_sha256);
  const stampManifestPath = 'aws/tests/fixtures/production-endorsement-stamp-fits-box-manifest-2026-12-15.json';
  const stampManifest = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, stampManifestPath), 'utf8'));
  assert.equal(stampManifest.deploy_authorized, false);
  assert.equal(stampManifest.members['endorsement-composite.mjs'].live_sha256, member.live_sha256);
  assert.equal(stampManifest.members['endorsement-composite.mjs'].accepted_sha256, member.accepted_sha256);
  const overlayPlan = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/production-api-overlay-plan.json'), 'utf8'));
  assert.ok(overlayPlan.order.includes('endorsement-composite.mjs'));
  // (Read before the sixteenth production rebuild record, 2026-12-16, which put these bytes live: rebuild16RecordRowPre.)
  assert.equal(rebuild16RecordRowPre(overlayPlan.members['endorsement-composite.mjs']).manifest, stampManifestPath);
  assert.equal(rebuild16RecordRowPre(overlayPlan.members['endorsement-composite.mjs']).expected_live_sha256, member.live_sha256);
  // (Read before the endorsement stamp grows the box plan, 2026-12-16, which moved the row on: stampGrowRowPre.)
  assert.equal(stampGrowRowPre(overlayPlan.members['endorsement-composite.mjs']).accepted_sha256, member.accepted_sha256);
  assert.ok(staging.inspect.notes.includes(stampManifestPath));
  assert.ok(staging.inspect.notes.includes(`endorsement-composite.mjs ${member.live_sha256.slice(0, 8)}... -> ${member.accepted_sha256.slice(0, 8)}...`));
  // No other rebuild section, in either environment, lists the file: no production rebuild carries these bytes.
  // (The sixteenth production section, inspect 49693064485, lists main's bytes and is applied by run 49696437587; history[15]
  // since the seventeenth. The
  // twenty-ninth staging section, inspect 49840598166, lists the file again, from these accepted bytes to the endorsement
  // stamp grows the box plan's; history[28] since the thirtieth, inspect 49956447868.)
  assertSixteenthProductionApplied(raw);
  const twentyNinth = raw.environments.staging.history[28];
  assert.equal(twentyNinth.inspect.run_id, '49840598166');
  assert.equal(twentyNinth.members['endorsement-composite.mjs'].live_sha256, member.accepted_sha256);
  // The thirty-fifth staging section (inspect 50389911342, the pay to the order always rebuild) lists it once more, from the
  // twenty-ninth's accepted bytes to main's; history[34] since the thirty-sixth, inspect 50398897473.
  const thirtyFifth = raw.environments.staging.history[34];
  assert.equal(thirtyFifth.inspect.run_id, '50389911342');
  assert.equal(thirtyFifth.members['endorsement-composite.mjs'].live_sha256, twentyNinth.members['endorsement-composite.mjs'].accepted_sha256);
  assert.equal(raw.environments.staging.members['endorsement-composite.mjs'], undefined);
  for (const other of raw.environments.staging.history.filter((entry) => entry !== staging && entry !== twentyNinth && entry !== thirtyFifth).concat(raw.environments.production.history.slice(0, 15))) {
    assert.equal(other.members?.['endorsement-composite.mjs'], undefined);
    assert.equal(other.added?.['endorsement-composite.mjs'], undefined);
  }
  // The recorded section still makes the inspected live package READY, not BLOCKED; another live hash is a collision.
  const twentySecondPlan = { environments: { staging: { function_name: raw.environments.staging.function_name, ...staging } } };
  const live = { 'endorsement-composite.mjs': member.live_sha256 };
  const candidate = { 'endorsement-composite.mjs': member.accepted_sha256 };
  const result = evaluateRebuild({ plan: twentySecondPlan, environment: 'staging', liveMemberHashes: live, candidateMemberHashes: candidate, liveInventory: {}, candidateInventory: {} });
  assert.equal(result.ok, true, result.message);
  assert.equal(result.details.state, 'READY');
  const drifted = evaluateRebuild({ plan: twentySecondPlan, environment: 'staging', liveMemberHashes: { 'endorsement-composite.mjs': 'c'.repeat(64) }, candidateMemberHashes: candidate, liveInventory: {}, candidateInventory: {} });
  assert.equal(drifted.ok, false);
  assert.equal(drifted.code, 'DEPLOYMENT_COLLISION');
  // Another changed member or dependency still blocks.
  const extra = evaluateRebuild({ plan: twentySecondPlan, environment: 'staging', liveMemberHashes: { ...live, 'workflow-rpc.mjs': 'a'.repeat(64) }, candidateMemberHashes: { ...candidate, 'workflow-rpc.mjs': 'b'.repeat(64) }, liveInventory: {}, candidateInventory: {} });
  assert.equal(extra.ok, false);
  assert.equal(extra.code, 'SOURCE_RECONCILIATION_REQUIRED');
  assert.deepEqual(extra.details.problems.map((p) => p.reason), ['unlisted_change']);
  const dep = evaluateRebuild({ plan: twentySecondPlan, environment: 'staging', liveMemberHashes: live, candidateMemberHashes: candidate, liveInventory: { 'node_modules/@smithy/types': '4.21.0' }, candidateInventory: { 'node_modules/@smithy/types': '4.22.0' } });
  assert.equal(dep.ok, false);
  assert.equal(dep.code, 'SOURCE_RECONCILIATION_REQUIRED');
  assert.deepEqual(dep.details.problems.map((p) => p.reason), ['unlisted_dependency_change']);
});

test('the staging history keeps the twenty-first section (inspect 49449472355, apply 49453095067): the auto-deposit dry run listed-companies rebuild (1 changed, 0 added, 0 removed, no dependency change)', () => {
  const raw = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/lambda-rebuild-plan.json'), 'utf8'));
  // The twenty-second section (inspect 49507335695) moved the twenty-first into history[20] verbatim.
  const staging = raw.environments.staging.history[20];
  const twentieth = raw.environments.staging.history[19];
  // Applied 2026-12-15 (run 49453095067, job 152231203401) on the owner's "DEPLOY FULL API PACKAGE TO STAGING". The staging
  // acceptance is the guarded apply and its verification.
  assert.equal(staging.status, 'applied');
  assert.equal(staging.applied.run_id, '49453095067');
  assert.equal(staging.applied.run_url, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/49453095067');
  assert.equal(staging.applied.main_commit, '1c8232d84d3d278dfa8bcd52ae2706cf4f8484da');
  assert.equal(staging.applied.approval_phrase, 'DEPLOY FULL API PACKAGE TO STAGING');
  assert.equal(staging.applied.code_sha256_before, staging.inspect.live_code_sha256);
  assert.equal(staging.applied.revision_id_before, staging.inspect.live_revision_id);
  assert.equal(staging.applied.candidate_zip_sha256, staging.inspect.candidate_zip_sha256);
  assert.equal(staging.applied.code_sha256_after, 'cUNMChqF2cQG0r4ml2IofFkvXV8G+CkawjZYJFzzKtk=');
  assert.equal(staging.applied.revision_id_after, 'd2bcc4cc-34c4-4c93-a510-06e9bef374eb');
  assert.equal(staging.applied.applied_at, '2026-12-15T03:12:53.743Z');
  assert.equal(staging.applied.state, 'VERIFIED');
  assert.deepEqual(staging.applied.smoke, ['/health', '/db-health', '/db-readonly-validate']);
  // A Lambda CodeSha256 is the base64 of the package's SHA-256: the live package is the candidate ZIP.
  assert.equal(Buffer.from(staging.applied.code_sha256_after, 'base64').toString('hex'), staging.applied.candidate_zip_sha256);
  for (const evidence of ['#2417', 'Then deploy 2414 to staging', 'Merge the plan PR when it\'s green', '1c8232d', '152231203401', 'github-staging-rebuild-49453095067', 'aee8ba5665f2c04bb0b923dc78d5078347aaecac92ce8140d98d3ab5fd42e272', '175152ae-7379-4d3a-8c64-4a000b6f15d5', '718b0a83a4118375ad85e0f5da8d9c9bed92dbcafb0e338097c6e47dcf8684e9', '7064 members', 'Not verified by this record']) {
    assert.ok(staging.applied.notes.includes(evidence), evidence);
  }
  assert.equal(raw.environments.staging.history.length, 42);
  assert.equal(twentieth.inspect.run_id, '49437482411');
  assert.equal(twentieth.applied.run_id, '49439797541');
  assert.equal(staging.inspect.run_id, '49449472355');
  assert.equal(staging.inspect.run_url, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/49449472355');
  assert.equal(staging.inspect.main_commit, '3511d64cea8da5c19f3e3f8509a47809b217c099');
  assert.equal(staging.inspect.candidate_zip_sha256, '71434c0a1a85d9c406d2be269762287c592f5d5f06f8291ac23658245cf32ad9');
  assert.equal(staging.inspect.live_member_count, 7064);
  assert.equal(staging.inspect.candidate_member_count, 7064);
  assert.equal(staging.inspect.same, 227);
  assert.equal(staging.inspect.changed, 1);
  assert.equal(staging.inspect.added, 0);
  assert.equal(staging.inspect.removed, 0);
  assert.deepEqual(staging.inspect.dependency_counts, { live: 59, candidate: 59 });
  // The live package is the twentieth apply's own; the RevisionId is the one the staging configuration apply 49445452196
  // left (it set the dry run flag and changed no code).
  assert.equal(staging.inspect.live_code_sha256, twentieth.applied.code_sha256_after);
  // (That apply's record is in the configuration plan's staging history since the auto-payout dry run flag plan, inspect
  // 49607748729: it is found by its run id.)
  const configStaging = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/lambda-config-plan.json'), 'utf8')).environments.staging;
  const config = [configStaging, ...configStaging.history].find((entry) => entry.applied?.run_id === '49445452196');
  assert.equal(config.applied.run_id, '49445452196');
  assert.equal(config.applied.revision_id_before, twentieth.applied.revision_id_after);
  assert.equal(config.applied.code_sha256, staging.inspect.live_code_sha256);
  assert.equal(staging.inspect.live_revision_id, config.applied.revision_id_after);
  for (const evidence of ['#2414', '3511d64', 'Temporarily until it works I want those two companies to get the automation', 'Then deploy 2414 to staging', 'Merge the plan PR when it\'s green', '152219039718', 'BLOCKED', 'unlisted_change', 'history[19]', 'READ ONLY', 'scheduled_tenants_required', '49445452196', 'DEPLOY FULL API PACKAGE TO STAGING', 'Planning only until applied', 'Not verified by this record']) {
    assert.ok(staging.inspect.notes.includes(evidence), evidence);
  }
  const section = staging;
  assert.deepEqual(Object.keys(section.members), ['auto-deposit-dry-run.mjs']);
  assert.deepEqual(section.added, {});
  assert.deepEqual(section.removed, {});
  assert.deepEqual(section.dependencies, { added: {}, removed: {}, changed: {} });
  // Accepted is main's bytes; live is the bytes the twentieth section added (the listed-companies manifest's live_sha256).
  const member = section.members['auto-deposit-dry-run.mjs'];
  const onMain = sha256(fs.readFileSync(path.join(REPO_ROOT, 'aws/functions/api/auto-deposit-dry-run.mjs')));
  assert.equal(member.accepted_sha256, onMain);
  assert.equal(member.live_sha256, dryRunTenantsBefore('auto-deposit-dry-run.mjs', onMain));
  assert.equal(member.live_sha256, twentieth.added['auto-deposit-dry-run.mjs']);
  assert.notEqual(member.live_sha256, member.accepted_sha256);
  assert.ok(staging.inspect.notes.includes(`auto-deposit-dry-run.mjs ${member.live_sha256.slice(0, 8)}... -> ${member.accepted_sha256.slice(0, 8)}...`));
  // No earlier production rebuild section lists these bytes.
  // The sixteenth production section (inspect 49693064485) lists main's bytes and is applied (run 49696437587; history[15]
  // since the seventeenth):
  // production has them. Every earlier production section is history.
  assertSixteenthProductionApplied(raw);
  for (const production of raw.environments.production.history.slice(0, 15)) {
    assert.equal(production.members?.['auto-deposit-dry-run.mjs'], undefined);
    assert.equal(production.added?.['auto-deposit-dry-run.mjs'], undefined);
  }
  // The recorded section still makes the inspected live package READY, not BLOCKED; another live hash is a collision.
  const twentyFirstPlan = { environments: { staging: { function_name: raw.environments.staging.function_name, ...staging } } };
  const live = { 'auto-deposit-dry-run.mjs': member.live_sha256 };
  const candidate = { 'auto-deposit-dry-run.mjs': member.accepted_sha256 };
  const result = evaluateRebuild({ plan: twentyFirstPlan, environment: 'staging', liveMemberHashes: live, candidateMemberHashes: candidate, liveInventory: {}, candidateInventory: {} });
  assert.equal(result.ok, true, result.message);
  assert.equal(result.details.state, 'READY');
  const drifted = evaluateRebuild({ plan: twentyFirstPlan, environment: 'staging', liveMemberHashes: { 'auto-deposit-dry-run.mjs': 'c'.repeat(64) }, candidateMemberHashes: candidate, liveInventory: {}, candidateInventory: {} });
  assert.equal(drifted.ok, false);
  assert.equal(drifted.code, 'DEPLOYMENT_COLLISION');
  // Another changed member or dependency still blocks.
  const extra = evaluateRebuild({ plan: twentyFirstPlan, environment: 'staging', liveMemberHashes: { ...live, 'workflow-rpc.mjs': 'a'.repeat(64) }, candidateMemberHashes: { ...candidate, 'workflow-rpc.mjs': 'b'.repeat(64) }, liveInventory: {}, candidateInventory: {} });
  assert.equal(extra.ok, false);
  assert.equal(extra.code, 'SOURCE_RECONCILIATION_REQUIRED');
  assert.deepEqual(extra.details.problems.map((p) => p.reason), ['unlisted_change']);
  const dep = evaluateRebuild({ plan: twentyFirstPlan, environment: 'staging', liveMemberHashes: live, candidateMemberHashes: candidate, liveInventory: { 'node_modules/@smithy/types': '4.21.0' }, candidateInventory: { 'node_modules/@smithy/types': '4.22.0' } });
  assert.equal(dep.ok, false);
  assert.equal(dep.code, 'SOURCE_RECONCILIATION_REQUIRED');
  assert.deepEqual(dep.details.problems.map((p) => p.reason), ['unlisted_dependency_change']);
});

test('the staging history keeps the twentieth section (inspect 49437482411, apply 49439797541): the auto-deposit dry run job rebuild (1 changed, 1 added, 0 removed, no dependency change)', () => {
  const raw = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/lambda-rebuild-plan.json'), 'utf8'));
  // The twenty-first section (inspect 49449472355) moved the twentieth into history[19] verbatim.
  const staging = raw.environments.staging.history[19];
  const nineteenth = raw.environments.staging.history[18];
  const eighteenth = raw.environments.staging.history[17];
  // Applied 2026-12-15 (run 49439797541, job 152186002563) on the owner's "DEPLOY FULL API PACKAGE TO STAGING". The staging
  // acceptance is the guarded apply and its verification.
  assert.equal(staging.status, 'applied');
  assert.equal(staging.applied.run_id, '49439797541');
  assert.equal(staging.applied.run_url, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/49439797541');
  assert.equal(staging.applied.main_commit, 'e1ca97d5f84720bfd3282eb728e13240c2d6def8');
  assert.equal(staging.applied.approval_phrase, 'DEPLOY FULL API PACKAGE TO STAGING');
  assert.equal(staging.applied.code_sha256_before, staging.inspect.live_code_sha256);
  assert.equal(staging.applied.revision_id_before, staging.inspect.live_revision_id);
  assert.equal(staging.applied.candidate_zip_sha256, staging.inspect.candidate_zip_sha256);
  assert.equal(staging.applied.code_sha256_after, 'ogVqa7faVpxOPKXDg95iQneGMsYwK3OmP8IPYF4NYYY=');
  assert.equal(staging.applied.revision_id_after, '1f377329-1b55-4a94-99a3-f59be6fa0828');
  assert.equal(staging.applied.applied_at, '2026-12-15T01:37:37.392Z');
  assert.equal(staging.applied.state, 'VERIFIED');
  assert.deepEqual(staging.applied.smoke, ['/health', '/db-health', '/db-readonly-validate']);
  // A Lambda CodeSha256 is the base64 of the package's SHA-256: the live package is the candidate ZIP.
  assert.equal(Buffer.from(staging.applied.code_sha256_after, 'base64').toString('hex'), staging.applied.candidate_zip_sha256);
  for (const evidence of ['#2409', 'Merge 2409 when green, DEPLOY FULL API PACKAGE TO STAGING', 'e1ca97d', '152186002563', 'github-staging-rebuild-49439797541', '70b4777a6cb7009d1c884cee8a0aa2c614c2ace913c3ccd30585526ad61e9432', 'c4e36a5d-0acc-4f40-aeeb-9313dfef8fa7', '6a84042790cebeafcde7988655a698c099d7084a3edca4d4aafa9d25339692a7', '7064 members', 'on staging and off', 'Not verified by this record']) {
    assert.ok(staging.applied.notes.includes(evidence), evidence);
  }
  assert.equal(raw.environments.staging.history.length, 42);
  assert.equal(nineteenth.inspect.run_id, '49428234240');
  assert.equal(nineteenth.applied.run_id, '49432160526');
  assert.equal(staging.inspect.run_id, '49437482411');
  assert.equal(staging.inspect.run_url, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/49437482411');
  assert.equal(staging.inspect.main_commit, 'ef71e368ff47705aeeee42b7584e740ddc9ff509');
  assert.equal(staging.inspect.candidate_zip_sha256, 'a2056a6bb7da569c4e3ca5c383de6242778632c6302b73a63fc20f605e0d6186');
  assert.equal(staging.inspect.live_member_count, 7063);
  assert.equal(staging.inspect.candidate_member_count, 7064);
  assert.equal(staging.inspect.same, 226);
  assert.equal(staging.inspect.changed, 1);
  assert.equal(staging.inspect.added, 1);
  assert.equal(staging.inspect.removed, 0);
  assert.deepEqual(staging.inspect.dependency_counts, { live: 59, candidate: 59 });
  // The live package is the nineteenth apply's own after state: nothing moved it in between.
  assert.equal(staging.inspect.live_code_sha256, nineteenth.applied.code_sha256_after);
  assert.equal(staging.inspect.live_revision_id, nineteenth.applied.revision_id_after);
  for (const evidence of ['#2408', 'ef71e36', 'Yes build dry-run auto-deposit job next', 'Merge 2408 when it\'s green', 'Then deploy the dry-run job to staging', 'Open the plan PR when the inspect finishes', '152178110576', 'BLOCKED', 'unlisted_change', 'unlisted_add', 'history[18]', 'READ ONLY', 'AWS_AUTO_DEPOSIT_DRY_RUN_ENABLED', 'DEPLOY FULL API PACKAGE TO STAGING', 'Planning only until applied', 'Not verified by this record']) {
    assert.ok(staging.inspect.notes.includes(evidence), evidence);
  }
  const section = staging;
  assert.deepEqual(Object.keys(section.members), ['index.mjs']);
  assert.deepEqual(Object.keys(section.added), ['auto-deposit-dry-run.mjs']);
  assert.deepEqual(section.removed, {});
  assert.deepEqual(section.dependencies, { added: {}, removed: {}, changed: {} });
  // Accepted and added are main's bytes; index.mjs live is the bytes the eighteenth section applied (the auto-deposit dry
  // run route manifest's live_sha256). The nineteenth section did not touch index.mjs.
  const apiRoot = path.join(REPO_ROOT, 'aws/functions/api');
  // (auto-deposit-dry-run.mjs moved on with the listed-companies plan, the twenty-first section: onMain reads through it.)
  // (index.mjs moved on with the auto-payout dry run route plan, 2026-12-15, planning only: onMain reads through it too.)
  const mainNow = (name) => sha256(fs.readFileSync(path.join(apiRoot, name)));
  const onMain = (name) => dryRunTenantsBefore(name, payoutDryRunRouteBefore(name, mainNow(name)));
  assert.equal(section.members['index.mjs'].accepted_sha256, onMain('index.mjs'));
  assert.equal(section.added['auto-deposit-dry-run.mjs'], onMain('auto-deposit-dry-run.mjs'));
  assert.equal(section.members['index.mjs'].live_sha256, dryRunRouteBefore('index.mjs', mainNow('index.mjs')));
  assert.equal(PAYOUT_DRY_RUN_ROUTE.deploy_authorized, false);
  assert.equal(PAYOUT_DRY_RUN_ROUTE.members['index.mjs'].previous_manifest, DRY_RUN_ROUTE_MANIFEST);
  assert.equal(PAYOUT_DRY_RUN_ROUTE.members['index.mjs'].live_sha256, section.members['index.mjs'].accepted_sha256);
  assert.equal(section.members['index.mjs'].live_sha256, eighteenth.members['index.mjs'].accepted_sha256);
  assert.equal(nineteenth.members['index.mjs'], undefined);
  assert.notEqual(section.members['index.mjs'].live_sha256, section.members['index.mjs'].accepted_sha256);
  assert.ok(staging.inspect.notes.includes(`index.mjs ${section.members['index.mjs'].live_sha256.slice(0, 8)}... -> ${section.members['index.mjs'].accepted_sha256.slice(0, 8)}...`));
  assert.ok(staging.inspect.notes.includes(`auto-deposit-dry-run.mjs ${section.added['auto-deposit-dry-run.mjs'].slice(0, 8)}...`));
  // No earlier production rebuild section lists these bytes.
  // The sixteenth production section (inspect 49693064485) lists main's bytes and is applied (run 49696437587; history[15]
  // since the seventeenth):
  // production has them. Every earlier production section is history.
  assertSixteenthProductionApplied(raw);
  for (const production of raw.environments.production.history.slice(0, 15)) {
    assert.notEqual(production.members?.['index.mjs']?.accepted_sha256, section.members['index.mjs'].accepted_sha256);
    assert.equal(production.added?.['auto-deposit-dry-run.mjs'], undefined);
  }
  // The recorded section still makes the inspected live package READY, not BLOCKED; another live hash is a collision.
  const twentiethPlan = { environments: { staging: { function_name: raw.environments.staging.function_name, ...staging } } };
  const live = { 'index.mjs': section.members['index.mjs'].live_sha256 };
  const candidate = { 'index.mjs': section.members['index.mjs'].accepted_sha256, 'auto-deposit-dry-run.mjs': section.added['auto-deposit-dry-run.mjs'] };
  const result = evaluateRebuild({ plan: twentiethPlan, environment: 'staging', liveMemberHashes: live, candidateMemberHashes: candidate, liveInventory: {}, candidateInventory: {} });
  assert.equal(result.ok, true, result.message);
  assert.equal(result.details.state, 'READY');
  const drifted = evaluateRebuild({ plan: twentiethPlan, environment: 'staging', liveMemberHashes: { 'index.mjs': 'c'.repeat(64) }, candidateMemberHashes: candidate, liveInventory: {}, candidateInventory: {} });
  assert.equal(drifted.ok, false);
  assert.equal(drifted.code, 'DEPLOYMENT_COLLISION');
  // Another changed member or dependency still blocks.
  const extra = evaluateRebuild({ plan: twentiethPlan, environment: 'staging', liveMemberHashes: { ...live, 'workflow-rpc.mjs': 'a'.repeat(64) }, candidateMemberHashes: { ...candidate, 'workflow-rpc.mjs': 'b'.repeat(64) }, liveInventory: {}, candidateInventory: {} });
  assert.equal(extra.ok, false);
  assert.equal(extra.code, 'SOURCE_RECONCILIATION_REQUIRED');
  assert.deepEqual(extra.details.problems.map((p) => p.reason), ['unlisted_change']);
  const dep = evaluateRebuild({ plan: twentiethPlan, environment: 'staging', liveMemberHashes: live, candidateMemberHashes: candidate, liveInventory: { 'node_modules/@smithy/types': '4.21.0' }, candidateInventory: { 'node_modules/@smithy/types': '4.22.0' } });
  assert.equal(dep.ok, false);
  assert.equal(dep.code, 'SOURCE_RECONCILIATION_REQUIRED');
  assert.deepEqual(dep.details.problems.map((p) => p.reason), ['unlisted_dependency_change']);
});

test('the staging history keeps the nineteenth section (inspect 49428234240, apply 49432160526): the review and endorsing API rebuild (5 changed, 0 added, 0 removed, no dependency change)', () => {
  const raw = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/lambda-rebuild-plan.json'), 'utf8'));
  // The twentieth section (inspect 49437482411) moved the nineteenth into history[18] verbatim.
  const staging = raw.environments.staging.history[18];
  const eighteenth = raw.environments.staging.history[17];
  // Applied 2026-12-15 (run 49432160526, job 152159793788) on the owner's "DEPLOY FULL API PACKAGE TO STAGING". The staging
  // acceptance is the guarded apply and its verification.
  assert.equal(staging.status, 'applied');
  assert.equal(staging.applied.run_id, '49432160526');
  assert.equal(staging.applied.run_url, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/49432160526');
  assert.equal(staging.applied.main_commit, '2089c997128b78869da0f7a1d130fb945408768d');
  assert.equal(staging.applied.approval_phrase, 'DEPLOY FULL API PACKAGE TO STAGING');
  assert.equal(staging.applied.code_sha256_before, staging.inspect.live_code_sha256);
  assert.equal(staging.applied.revision_id_before, staging.inspect.live_revision_id);
  assert.equal(staging.applied.candidate_zip_sha256, staging.inspect.candidate_zip_sha256);
  assert.equal(staging.applied.code_sha256_after, 'fQwdgtEmeYI8P98KYAT736VYPremISfu3/TiHq933PQ=');
  assert.equal(staging.applied.revision_id_after, '6dad4820-2ed1-48ea-bf6b-c519f4a148ff');
  assert.equal(staging.applied.applied_at, '2026-12-15T00:46:56.531Z');
  assert.equal(staging.applied.state, 'VERIFIED');
  assert.deepEqual(staging.applied.smoke, ['/health', '/db-health', '/db-readonly-validate']);
  // A Lambda CodeSha256 is the base64 of the package's SHA-256: the live package is the candidate ZIP.
  assert.equal(Buffer.from(staging.applied.code_sha256_after, 'base64').toString('hex'), staging.applied.candidate_zip_sha256);
  for (const evidence of ['#2406', 'Merge 2406, DEPLOY FULL API PACKAGE TO STAGING', '2089c99', '152159793788', 'github-staging-rebuild-49432160526', '5bd77137d2a81853143ca4fb3bec3a09998f2fab34ed0835cc5a9bf6671dab01', 'a5d95998-7ca6-4869-8375-5a2086cf5783', '6a84042790cebeafcde7988655a698c099d7084a3edca4d4aafa9d25339692a7', '7063 members', '49429399055', 'Not verified by this record']) {
    assert.ok(staging.applied.notes.includes(evidence), evidence);
  }
  assert.equal(raw.environments.staging.history.length, 42);
  assert.equal(eighteenth.inspect.run_id, '49390174765');
  assert.equal(eighteenth.applied.run_id, '49393590626');
  assert.equal(staging.inspect.run_id, '49428234240');
  assert.equal(staging.inspect.run_url, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/49428234240');
  assert.equal(staging.inspect.main_commit, 'fc2c95319ad1d9f83fc85017c8cf98853014887d');
  assert.equal(staging.inspect.candidate_zip_sha256, '7d0c1d82d12679823c3fdf0a6004fbdfa5583eb7a62127eedff4e21eaf77dcf4');
  assert.equal(staging.inspect.live_member_count, 7063);
  assert.equal(staging.inspect.candidate_member_count, 7063);
  assert.equal(staging.inspect.same, 222);
  assert.equal(staging.inspect.changed, 5);
  assert.equal(staging.inspect.added, 0);
  assert.equal(staging.inspect.removed, 0);
  assert.deepEqual(staging.inspect.dependency_counts, { live: 59, candidate: 59 });
  // The live package is the eighteenth apply's own after state: nothing moved it in between.
  assert.equal(staging.inspect.live_code_sha256, eighteenth.applied.code_sha256_after);
  assert.equal(staging.inspect.live_revision_id, eighteenth.applied.revision_id_after);
  for (const evidence of ['#2402', 'fc2c953', 'I want all of these built', 'Then merge 2401 and 2402', 'Then deploy both to staging', '152146203671', 'BLOCKED', 'unlisted_change', 'history[17]', '49415249428', '#2405', 'DEPLOY FULL API PACKAGE TO STAGING', 'Planning only until applied', 'Not verified by this record']) {
    assert.ok(staging.inspect.notes.includes(evidence), evidence);
  }
  const section = staging;
  const NAMES = ['check-endorsement.mjs', 'email-templates.mjs', 'endorsement-reminder-sender.mjs', 'write-allowlist.mjs', 'write-check-workflow.mjs'];
  assert.deepEqual(Object.keys(section.members), NAMES);
  assert.deepEqual(section.added, {});
  assert.deepEqual(section.removed, {});
  assert.deepEqual(section.dependencies, { added: {}, removed: {}, changed: {} });
  // Accepted is main's bytes; live is the bytes before the review and endorsing API change (its manifest's live_sha256).
  const apiRoot = path.join(REPO_ROOT, 'aws/functions/api');
  for (const name of NAMES) {
    const onMain = sha256(fs.readFileSync(path.join(apiRoot, name)));
    assert.equal(section.members[name].accepted_sha256, onMain, name);
    assert.equal(section.members[name].live_sha256, reviewEndorseBefore(name, onMain), name);
    assert.notEqual(section.members[name].live_sha256, section.members[name].accepted_sha256, name);
    assert.ok(staging.inspect.notes.includes(`${name} ${section.members[name].live_sha256.slice(0, 8)}... -> ${section.members[name].accepted_sha256.slice(0, 8)}...`), name);
  }
  assert.deepEqual(Object.keys(REVIEW_ENDORSE.members).sort(), NAMES);
  // The sender's live bytes are the ones the eighteenth section added.
  assert.equal(section.members['endorsement-reminder-sender.mjs'].live_sha256, eighteenth.added['endorsement-reminder-sender.mjs']);
  // No earlier production rebuild section lists these bytes.
  // The sixteenth production section (inspect 49693064485) lists main's bytes and is applied (run 49696437587; history[15]
  // since the seventeenth):
  // production has them. Every earlier production section is history.
  assertSixteenthProductionApplied(raw);
  for (const production of raw.environments.production.history.slice(0, 15)) {
    for (const name of NAMES) {
      assert.notEqual(production.members?.[name]?.accepted_sha256, section.members[name].accepted_sha256, name);
      assert.notEqual(production.added?.[name], section.members[name].accepted_sha256, name);
    }
  }
  // The recorded section still makes the inspected live package READY, not BLOCKED; another live hash is a collision.
  const nineteenthPlan = { environments: { staging: { function_name: raw.environments.staging.function_name, ...staging } } };
  const live = Object.fromEntries(NAMES.map((name) => [name, section.members[name].live_sha256]));
  const candidate = Object.fromEntries(NAMES.map((name) => [name, section.members[name].accepted_sha256]));
  const result = evaluateRebuild({ plan: nineteenthPlan, environment: 'staging', liveMemberHashes: live, candidateMemberHashes: candidate, liveInventory: {}, candidateInventory: {} });
  assert.equal(result.ok, true, result.message);
  assert.equal(result.details.state, 'READY');
  const drifted = evaluateRebuild({ plan: nineteenthPlan, environment: 'staging', liveMemberHashes: { ...live, 'write-allowlist.mjs': 'c'.repeat(64) }, candidateMemberHashes: candidate, liveInventory: {}, candidateInventory: {} });
  assert.equal(drifted.ok, false);
  assert.equal(drifted.code, 'DEPLOYMENT_COLLISION');
  // Another changed member or dependency still blocks.
  const extra = evaluateRebuild({ plan: nineteenthPlan, environment: 'staging', liveMemberHashes: { ...live, 'workflow-rpc.mjs': 'a'.repeat(64) }, candidateMemberHashes: { ...candidate, 'workflow-rpc.mjs': 'b'.repeat(64) }, liveInventory: {}, candidateInventory: {} });
  assert.equal(extra.ok, false);
  assert.equal(extra.code, 'SOURCE_RECONCILIATION_REQUIRED');
  assert.deepEqual(extra.details.problems.map((p) => p.reason), ['unlisted_change']);
  const dep = evaluateRebuild({ plan: nineteenthPlan, environment: 'staging', liveMemberHashes: live, candidateMemberHashes: candidate, liveInventory: { 'node_modules/@smithy/types': '4.21.0' }, candidateInventory: { 'node_modules/@smithy/types': '4.22.0' } });
  assert.equal(dep.ok, false);
  assert.equal(dep.code, 'SOURCE_RECONCILIATION_REQUIRED');
  assert.deepEqual(dep.details.problems.map((p) => p.reason), ['unlisted_dependency_change']);
});

test('the staging history keeps the eighteenth section (inspect 49390174765, apply 49393590626): the endorsement reminder job rebuild (1 changed, 1 added, 0 removed, no dependency change)', () => {
  const raw = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/lambda-rebuild-plan.json'), 'utf8'));
  // The nineteenth section (inspect 49428234240) moved the eighteenth into history[17] verbatim.
  const staging = raw.environments.staging.history[17];
  const seventeenth = raw.environments.staging.history[16];
  // Applied 2026-12-14 (run 49393590626, job 152024110296) on the owner's "DEPLOY FULL API PACKAGE TO STAGING". The staging
  // acceptance is the guarded apply and its verification.
  assert.equal(staging.status, 'applied');
  assert.equal(staging.applied.run_id, '49393590626');
  assert.equal(staging.applied.run_url, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/49393590626');
  assert.equal(staging.applied.main_commit, '81bd4466093218960eaf5497f29da3974e0095a2');
  assert.equal(staging.applied.approval_phrase, 'DEPLOY FULL API PACKAGE TO STAGING');
  assert.equal(staging.applied.code_sha256_before, staging.inspect.live_code_sha256);
  assert.equal(staging.applied.revision_id_before, staging.inspect.live_revision_id);
  assert.equal(staging.applied.candidate_zip_sha256, staging.inspect.candidate_zip_sha256);
  assert.equal(staging.applied.code_sha256_after, 'TX85wk0xh7GwrVkWlSHcBlQxHmu/y82zFQbBivHdrBM=');
  assert.equal(staging.applied.revision_id_after, 'f1f3aeda-0ce4-487c-8506-4bdccfae3a4c');
  assert.equal(staging.applied.applied_at, '2026-12-14T21:10:47.924Z');
  assert.equal(staging.applied.state, 'VERIFIED');
  assert.deepEqual(staging.applied.smoke, ['/health', '/db-health', '/db-readonly-validate']);
  // A Lambda CodeSha256 is the base64 of the package's SHA-256: the live package is the candidate ZIP.
  assert.equal(Buffer.from(staging.applied.code_sha256_after, 'base64').toString('hex'), staging.applied.candidate_zip_sha256);
  for (const evidence of ['#2398', 'Merge 2398 when green', '81bd446', '152024110296', 'github-staging-rebuild-49393590626', '8aeb04c6e79791a73dbc5463ebb5f28f04c0b8c060f2abeb3bb20fddbb17c986', 'f7bc5381-c2cf-4a9b-b3cf-483fa46ee135', '6a84042790cebeafcde7988655a698c099d7084a3edca4d4aafa9d25339692a7', '7063 members', 'Not verified by this record', 'no reminder email has been sent']) {
    assert.ok(staging.applied.notes.includes(evidence), evidence);
  }
  assert.equal(raw.environments.staging.history.length, 42);
  assert.equal(seventeenth.inspect.run_id, '49187725360');
  assert.equal(seventeenth.applied.run_id, '49191355477');
  assert.equal(staging.inspect.run_id, '49390174765');
  assert.equal(staging.inspect.run_url, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/49390174765');
  assert.equal(staging.inspect.main_commit, '6ea80649d234a3ab8f6e3a08c0a6ae4e9ee7ddf8');
  assert.equal(staging.inspect.live_code_sha256, '2C4taKU7Q0kJT/AncMLcE2qnAQI2yKq8L54dgIT2vmg=');
  assert.equal(staging.inspect.live_revision_id, '25cc2aba-38b1-439e-94bb-e33f65e15e0f');
  assert.equal(staging.inspect.candidate_zip_sha256, '4d7f39c24d3187b1b0ad59169521dc0654311e6bbfcbcdb31506c18af1ddac13');
  assert.equal(staging.inspect.live_member_count, 7062);
  assert.equal(staging.inspect.candidate_member_count, 7063);
  assert.equal(staging.inspect.same, 225);
  assert.equal(staging.inspect.changed, 1);
  assert.equal(staging.inspect.added, 1);
  assert.equal(staging.inspect.removed, 0);
  assert.deepEqual(staging.inspect.dependency_counts, { live: 59, candidate: 59 });
  // The live package is not the seventeenth apply's own: another workstream's staging overlay moved it in between, and the
  // record names it.
  assert.notEqual(staging.inspect.live_code_sha256, seventeenth.applied.code_sha256_after);
  for (const evidence of ['#2390', 'b5cd35e', 'Start Lambda rebuild', 'merge 2390 when green too', '152011933996', '6ea8064', 'BLOCKED', 'live_mismatch', 'unlisted_add', 'history[16]', '49346241067', 'checkalt-register.mjs', 'AWS_ENDORSEMENT_REMINDERS_ENABLED', 'DEPLOY FULL API PACKAGE TO STAGING', 'Planning only until applied', 'Not verified by this record']) {
    assert.ok(staging.inspect.notes.includes(evidence), evidence);
  }
  const section = staging;
  assert.deepEqual(Object.keys(section.members), ['index.mjs']);
  assert.deepEqual(Object.keys(section.added), ['endorsement-reminder-sender.mjs']);
  assert.deepEqual(section.removed, {});
  assert.deepEqual(section.dependencies, { added: {}, removed: {}, changed: {} });
  // Accepted and added are main's bytes; index.mjs live is the bytes the seventeenth section applied.
  const apiRoot = path.join(REPO_ROOT, 'aws/functions/api');
  // (index.mjs moved on with the auto-deposit dry run route plan, 2026-12-15, planning only: onMain reads through it.)
  const onMain = (name) => reviewEndorseBefore(name, dryRunRouteBefore(name, sha256(fs.readFileSync(path.join(apiRoot, name)))));
  assert.equal(section.members['index.mjs'].accepted_sha256, onMain('index.mjs'));
  assert.equal(section.added['endorsement-reminder-sender.mjs'], onMain('endorsement-reminder-sender.mjs'));
  assert.equal(section.members['index.mjs'].live_sha256, seventeenth.members['index.mjs'].accepted_sha256);
  assert.equal(section.members['index.mjs'].live_sha256, reminderRouteBefore('index.mjs', onMain('index.mjs')));
  assert.notEqual(section.members['index.mjs'].live_sha256, section.members['index.mjs'].accepted_sha256);
  // No production section lists these bytes: production does not have them.
  // The sixteenth production section (inspect 49693064485) lists main's bytes and is applied (run 49696437587; history[15]
  // since the seventeenth):
  // production has them. Every earlier production section is history.
  assertSixteenthProductionApplied(raw);
  for (const production of raw.environments.production.history.slice(0, 15)) {
    assert.equal(production.added?.['endorsement-reminder-sender.mjs'], undefined);
    assert.notEqual(production.members?.['index.mjs']?.accepted_sha256, section.members['index.mjs'].accepted_sha256);
  }
  // The recorded section still makes the inspected live package READY, not BLOCKED; another live hash is a collision.
  const eighteenthPlan = { environments: { staging: { function_name: raw.environments.staging.function_name, ...staging } } };
  const live = { 'index.mjs': section.members['index.mjs'].live_sha256 };
  const candidate = { 'index.mjs': section.members['index.mjs'].accepted_sha256, ...section.added };
  const result = evaluateRebuild({ plan: eighteenthPlan, environment: 'staging', liveMemberHashes: live, candidateMemberHashes: candidate, liveInventory: {}, candidateInventory: {} });
  assert.equal(result.ok, true, result.message);
  assert.equal(result.details.state, 'READY');
  const drifted = evaluateRebuild({ plan: eighteenthPlan, environment: 'staging', liveMemberHashes: { 'index.mjs': 'c'.repeat(64) }, candidateMemberHashes: candidate, liveInventory: {}, candidateInventory: {} });
  assert.equal(drifted.ok, false);
  assert.equal(drifted.code, 'DEPLOYMENT_COLLISION');
  // Another changed member or dependency still blocks.
  const extra = evaluateRebuild({ plan: eighteenthPlan, environment: 'staging', liveMemberHashes: { ...live, 'workflow-rpc.mjs': 'a'.repeat(64) }, candidateMemberHashes: { ...candidate, 'workflow-rpc.mjs': 'b'.repeat(64) }, liveInventory: {}, candidateInventory: {} });
  assert.equal(extra.ok, false);
  assert.equal(extra.code, 'SOURCE_RECONCILIATION_REQUIRED');
  assert.deepEqual(extra.details.problems.map((p) => p.reason), ['unlisted_change']);
  const dep = evaluateRebuild({ plan: eighteenthPlan, environment: 'staging', liveMemberHashes: live, candidateMemberHashes: candidate, liveInventory: { 'node_modules/@smithy/types': '4.21.0' }, candidateInventory: { 'node_modules/@smithy/types': '4.22.0' } });
  assert.equal(dep.ok, false);
  assert.equal(dep.code, 'SOURCE_RECONCILIATION_REQUIRED');
  assert.deepEqual(dep.details.problems.map((p) => p.reason), ['unlisted_dependency_change']);
});

test('the staging history keeps the seventeenth section (inspect 49187725360, apply 49191355477): the Bedrock helper and test route rebuild (3 changed, 2 added, 0 removed, 5 dependencies added, 7 changed)', () => {
  const raw = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/lambda-rebuild-plan.json'), 'utf8'));
  // The eighteenth section (inspect 49390174765) moved the seventeenth into history[16] verbatim.
  const staging = raw.environments.staging.history[16];
  const sixteenth = raw.environments.staging.history[15];
  // Applied 2026-12-14 (run 49191355477, job 151327065930) on the owner's "DEPLOY FULL API PACKAGE TO STAGING". The staging
  // acceptance is the guarded apply and its verification.
  assert.equal(staging.status, 'applied');
  assert.equal(staging.applied.run_id, '49191355477');
  assert.equal(staging.applied.run_url, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/49191355477');
  assert.equal(staging.applied.main_commit, 'a898d37bc13cdc11d0481557432da973ba0404b5');
  assert.equal(staging.applied.approval_phrase, 'DEPLOY FULL API PACKAGE TO STAGING');
  assert.equal(staging.applied.code_sha256_before, staging.inspect.live_code_sha256);
  assert.equal(staging.applied.revision_id_before, staging.inspect.live_revision_id);
  assert.equal(staging.applied.candidate_zip_sha256, staging.inspect.candidate_zip_sha256);
  assert.equal(staging.applied.code_sha256_after, 'a7muMBASI09XnvfL923SypUlhu9DuTC4tXyTd4opTeE=');
  assert.equal(staging.applied.revision_id_after, '4b40570a-a070-4c19-a259-ad90f1b4e59a');
  assert.equal(staging.applied.applied_at, '2026-12-14T01:23:39.200Z');
  assert.equal(staging.applied.state, 'VERIFIED');
  assert.deepEqual(staging.applied.smoke, ['/health', '/db-health', '/db-readonly-validate']);
  // A Lambda CodeSha256 is the base64 of the package's SHA-256: the live package is the candidate ZIP.
  assert.equal(Buffer.from(staging.applied.code_sha256_after, 'base64').toString('hex'), staging.applied.candidate_zip_sha256);
  for (const evidence of ['#2375', 'Merge 2375', 'a898d37', '151327065930', 'github-staging-rebuild-49191355477', '144546409cd34614317a07ec07e2b75579a5f068ccd73ec7f25ca9ef7c7afcd3', '9133df57-80b1-40d2-a645-e4d8189a3e30', '6a84042790cebeafcde7988655a698c099d7084a3edca4d4aafa9d25339692a7', '7062 members', 'Not verified by this record', 'no Bedrock call']) {
    assert.ok(staging.applied.notes.includes(evidence), evidence);
  }
  assert.equal(raw.environments.staging.history.length, 42);
  assert.equal(sixteenth.inspect.run_id, '48377463103');
  assert.equal(sixteenth.applied.run_id, '48383258836');
  assert.equal(staging.inspect.run_id, '49187725360');
  assert.equal(staging.inspect.run_url, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/49187725360');
  assert.equal(staging.inspect.main_commit, 'ec1451f6024a0c1d178b232ac3472efb6370601f');
  assert.equal(staging.inspect.live_code_sha256, 'h+Ub9tLDdaNXtGLPxIRL8k6pU7GCy76izDDJhmOKjhs=');
  assert.equal(staging.inspect.live_revision_id, '58565765-9a04-46fb-bbf0-ad3ea83397f1');
  assert.equal(staging.inspect.candidate_zip_sha256, '6bb9ae301012234f579ef7cbf76dd2ca952586ef43b930b8b57c93778a294de1');
  assert.equal(staging.inspect.live_member_count, 6800);
  assert.equal(staging.inspect.candidate_member_count, 7062);
  assert.equal(staging.inspect.same, 221);
  assert.equal(staging.inspect.changed, 3);
  assert.equal(staging.inspect.added, 2);
  assert.equal(staging.inspect.removed, 0);
  assert.deepEqual(staging.inspect.dependency_counts, { live: 54, candidate: 59 });
  // The live package is not the sixteenth apply's own: staging moved in between, and the record says so.
  assert.notEqual(staging.inspect.live_code_sha256, sixteenth.applied.code_sha256_after);
  for (const evidence of ['#2373', '#2374', 'I want to use both Ergo and Claude', 'Add a test route that calls Ergo and Claude', 'Merge 2373', 'Merge 2374', '151315301021', 'ec1451f', 'BLOCKED', 'live_mismatch', 'history[15]', 'BedrockErgoInvokeAccess', 'DEPLOY FULL API PACKAGE TO STAGING', 'Planning only until applied', 'Not verified by this record', 'does not trace']) {
    assert.ok(staging.inspect.notes.includes(evidence), evidence);
  }
  const section = staging;
  assert.deepEqual(Object.keys(section.members), ['index.mjs', 'package-lock.json', 'package.json']);
  assert.deepEqual(Object.keys(section.added), ['bedrock-test.mjs', 'bedrock.mjs']);
  assert.deepEqual(section.removed, {});
  // Accepted and added are main's bytes. index.mjs live is the bytes the sixteenth section applied (the Bedrock test route
  // manifest's live); package.json and package-lock.json live are the bytes the inspect printed (main before #2373).
  // (index.mjs moved on with the endorsement reminders route plan, 2026-12-14, planning only: onMain reads through it.)
  // (The Bedrock removal plan, 2026-12-16, planning only, takes all five files back off main: onMain reads through it too,
  // as dryRunRouteBefore reads it back first. The twenty-eighth section lists the bytes of a main that carries it.)
  const apiRoot = path.join(REPO_ROOT, 'aws/functions/api');
  const onMain = (name) => reminderRouteBefore(name, dryRunRouteBefore(name, mainBytes(name)));
  assert.deepEqual(Object.keys(BEDROCK_REMOVAL.members).sort(), [...Object.keys(section.members), ...Object.keys(section.added)].sort());
  for (const name of Object.keys(section.added)) {
    assert.equal(mainBytes(name), null, `${name}: the Bedrock removal plan removes it`);
    assert.equal(BEDROCK_REMOVAL.members[name].operation, 'remove', name);
  }
  for (const name of ['package.json', 'package-lock.json']) {
    // The removal puts both back to the bytes this section recorded live (main before #2373).
    assert.equal(BEDROCK_REMOVAL.members[name].accepted_sha256, section.members[name].live_sha256, name);
    assert.equal(mainBytes(name), section.members[name].live_sha256, name);
  }
  for (const [name, entry] of Object.entries(section.members)) {
    assert.equal(entry.accepted_sha256, onMain(name), name);
    assert.notEqual(entry.live_sha256, entry.accepted_sha256, name);
  }
  for (const [name, hash] of Object.entries(section.added)) assert.equal(hash, onMain(name), name);
  assert.equal(section.members['index.mjs'].live_sha256, sixteenth.members['index.mjs'].accepted_sha256);
  assert.equal(section.members['index.mjs'].live_sha256, bedrockRouteBefore('index.mjs', onMain('index.mjs')));
  assert.equal(section.members['package.json'].live_sha256, 'd03dd31c3ad0b915438281380593caab92bdd1a82544c0cdff6c9a81b3e88ac2');
  assert.equal(section.members['package-lock.json'].live_sha256, '0f901adbe95830e228a5d515c37f9e2607c0627ed9551b6de6101b85c9abc6e5');
  // The dependencies are the Bedrock client, the event-stream packages it adds, and the shared SDK internals it moves.
  // (Main no longer has them: the Bedrock removal plan, 2026-12-16, takes the client off and the lock back.)
  const pkg = JSON.parse(fs.readFileSync(path.join(apiRoot, 'package.json'), 'utf8'));
  assert.equal(pkg.dependencies['@aws-sdk/client-bedrock-runtime'], undefined);
  assert.deepEqual(section.dependencies, {
    added: {
      'node_modules/@aws-sdk/client-bedrock-runtime': '3.1124.0',
      'node_modules/@aws-sdk/client-bedrock-runtime/node_modules/@aws-sdk/token-providers': '3.1124.0',
      'node_modules/@aws-sdk/eventstream-handler-node': '3.972.44',
      'node_modules/@aws-sdk/middleware-eventstream': '3.972.40',
      'node_modules/@aws-sdk/middleware-websocket': '3.972.70',
    },
    removed: {},
    changed: {
      'node_modules/@aws-sdk/core': { from: '3.977.9', to: '3.981.4' },
      'node_modules/@aws-sdk/types': { from: '3.974.5', to: '3.975.2' },
      'node_modules/@aws-sdk/xml-builder': { from: '3.972.40', to: '3.972.45' },
      'node_modules/@smithy/core': { from: '3.33.3', to: '3.42.1' },
      'node_modules/@smithy/fetch-http-handler': { from: '5.7.2', to: '5.8.1' },
      'node_modules/@smithy/signature-v4': { from: '5.7.3', to: '5.7.6' },
      'node_modules/@smithy/types': { from: '4.17.2', to: '4.21.0' },
    },
  });
  // The Bedrock removal plan's dependencies are the exact reverse of this section's, and main's lock carries them.
  assert.deepEqual(BEDROCK_REMOVAL.dependencies, {
    added: {},
    removed: section.dependencies.added,
    changed: Object.fromEntries(Object.entries(section.dependencies.changed).map(([name, { from, to }]) => [name, { from: to, to: from }])),
  });
  const lock = JSON.parse(fs.readFileSync(path.join(apiRoot, 'package-lock.json'), 'utf8')).packages;
  for (const name of Object.keys(section.dependencies.added)) assert.equal(lock[name], undefined, name);
  for (const [name, { from }] of Object.entries(section.dependencies.changed)) assert.equal(lock[name]?.version, from, name);
  // No production section lists these bytes: production does not have them.
  for (const production of [raw.environments.production, ...raw.environments.production.history]) {
    for (const name of Object.keys(section.added)) assert.equal(production.added?.[name], undefined, name);
    assert.notEqual(production.members?.['index.mjs']?.accepted_sha256, section.members['index.mjs'].accepted_sha256);
  }
  // The recorded section still makes the inspected live package READY, not BLOCKED; another live hash is a collision.
  const seventeenthPlan = { environments: { staging: { function_name: raw.environments.staging.function_name, ...staging } } };
  const live = Object.fromEntries(Object.entries(section.members).map(([name, entry]) => [name, entry.live_sha256]));
  const candidate = { ...Object.fromEntries(Object.entries(section.members).map(([name, entry]) => [name, entry.accepted_sha256])), ...section.added };
  const liveInventory = Object.fromEntries(Object.entries(section.dependencies.changed).map(([name, { from }]) => [name, from]));
  const candidateInventory = {
    ...Object.fromEntries(Object.entries(section.dependencies.changed).map(([name, { to }]) => [name, to])),
    ...section.dependencies.added,
  };
  const result = evaluateRebuild({ plan: seventeenthPlan, environment: 'staging', liveMemberHashes: live, candidateMemberHashes: candidate, liveInventory, candidateInventory });
  assert.equal(result.ok, true, result.message);
  assert.equal(result.details.state, 'READY');
  const drifted = evaluateRebuild({ plan: seventeenthPlan, environment: 'staging', liveMemberHashes: { ...live, 'index.mjs': 'c'.repeat(64) }, candidateMemberHashes: candidate, liveInventory, candidateInventory });
  assert.equal(drifted.ok, false);
  assert.equal(drifted.code, 'DEPLOYMENT_COLLISION');
  // Another dependency version still blocks.
  const extra = evaluateRebuild({ plan: seventeenthPlan, environment: 'staging', liveMemberHashes: live, candidateMemberHashes: candidate, liveInventory, candidateInventory: { ...candidateInventory, 'node_modules/@smithy/types': '4.22.0' } });
  assert.equal(extra.ok, false);
  assert.equal(extra.code, 'SOURCE_RECONCILIATION_REQUIRED');
  assert.deepEqual(extra.details.problems.map((p) => p.reason), ['unlisted_dependency_change']);
});

test('the staging history keeps the sixteenth section (inspect 48377463103, apply 48383258836): the partner webhook sender rebuild (1 changed, 1 added, 0 removed)', () => {
  const raw = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/lambda-rebuild-plan.json'), 'utf8'));
  // The seventeenth section (inspect 49187725360) moved the sixteenth into history[15] verbatim.
  const staging = raw.environments.staging.history[15];
  const fifteenth = raw.environments.staging.history[14];
  // Applied 2026-12-09 (run 48383258836, job 148586747425) on the owner's "DEPLOY FULL API PACKAGE TO STAGING". The staging
  // acceptance is the guarded apply and its verification.
  assert.equal(staging.status, 'applied');
  assert.equal(staging.applied.run_id, '48383258836');
  assert.equal(staging.applied.run_url, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/48383258836');
  assert.equal(staging.applied.main_commit, '3423be32e979541f433630c430c0115950f232d4');
  assert.equal(staging.applied.approval_phrase, 'DEPLOY FULL API PACKAGE TO STAGING');
  assert.equal(staging.applied.code_sha256_before, staging.inspect.live_code_sha256);
  assert.equal(staging.applied.revision_id_before, staging.inspect.live_revision_id);
  assert.equal(staging.applied.candidate_zip_sha256, staging.inspect.candidate_zip_sha256);
  assert.equal(staging.applied.code_sha256_after, 'VvBVrNFLXgcJsip5yc4fFlsRmD24MSJYO9ql4TBT0GY=');
  assert.equal(staging.applied.revision_id_after, 'e541441d-2efe-4a01-930b-eeb96a3bcc02');
  assert.equal(staging.applied.applied_at, '2026-12-09T19:13:42.456Z');
  assert.equal(staging.applied.state, 'VERIFIED');
  assert.deepEqual(staging.applied.smoke, ['/health', '/db-health', '/db-readonly-validate']);
  // A Lambda CodeSha256 is the base64 of the package's SHA-256: the live package is the candidate ZIP.
  assert.equal(Buffer.from(staging.applied.code_sha256_after, 'base64').toString('hex'), staging.applied.candidate_zip_sha256);
  for (const evidence of ['#2314', '3423be32e', '148586747425', 'github-staging-rebuild-48383258836', '6d2cb6bd9007c99496e5723004cfe02dd9d9c66ef3569618bb0d5494e6841c17', '85e61a41-a409-4b99-809d-6906be45b436', 'fb2994d9d5c17218d482c181796b40b4725b3e48328036faaf227d6204041b1b', '6800 members', 'Not verified by this record']) {
    assert.ok(staging.applied.notes.includes(evidence), evidence);
  }
  assert.equal(raw.environments.staging.history.length, 42);
  assert.equal(staging.inspect.run_id, '48377463103');
  assert.equal(staging.inspect.run_url, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/48377463103');
  assert.equal(staging.inspect.main_commit, '1b072233ce74a7c38b717402dd2d91af7e4771fa');
  assert.equal(staging.inspect.live_code_sha256, 'q+Oz1+B2st6795xw0zJVL+c1YujMZCDFAYpLrK0FnFI=');
  assert.equal(staging.inspect.live_revision_id, 'e7f4ba3d-54e1-4ee5-887a-f6e2118b4ec3');
  assert.equal(staging.inspect.candidate_zip_sha256, '56f055acd14b5e0709b22a79c9ce1f165b11983db83122583bdaa5e13053d066');
  assert.equal(staging.inspect.live_member_count, 6799);
  assert.equal(staging.inspect.candidate_member_count, 6800);
  assert.equal(staging.inspect.same, 222);
  assert.equal(staging.inspect.changed, 1);
  assert.equal(staging.inspect.added, 1);
  assert.equal(staging.inspect.removed, 0);
  assert.deepEqual(staging.inspect.dependency_counts, { live: 54, candidate: 54 });
  // The live package is not the fifteenth apply's own: staging moved in between through other workstreams' runs, and the
  // record says so rather than claiming a chain.
  assert.equal(fifteenth.inspect.run_id, '47650663042');
  assert.equal(fifteenth.applied.run_id, '47657803869');
  assert.notEqual(staging.inspect.live_code_sha256, fifteenth.applied.code_sha256_after);
  for (const evidence of ['#2311', '#2313', 'Build the webhook sender next', 'Use the main entry file with a rebuild', 'Run the staging inspect after 2313 merges', 'Open the plan PR after the inspect', 'Yes, open the single reconcile plan PR', '148566018133', '1b07223', 'BLOCKED', 'listed_member_drifted', 'a3e16399', 'd590d8f2', '47657803869', 'history[14]', 'partner_webhook_sender_disabled', 'DEPLOY FULL API PACKAGE TO STAGING', 'Planning only until applied', 'Not verified by this record', 'does not trace']) {
    assert.ok(staging.inspect.notes.includes(evidence), evidence);
  }
  const section = staging;
  const ADD = 'partner-webhook-sender.mjs';
  const CHANGED = ['index.mjs'];
  assert.deepEqual(Object.keys(section.members), CHANGED);
  assert.deepEqual(Object.keys(section.added), [ADD]);
  assert.deepEqual(section.removed, {});
  assert.deepEqual(section.dependencies, { added: {}, removed: {}, changed: {} });
  // Accepted is main's bytes; live is what the inspect printed: index.mjs before #2313, the bytes the twelfth production
  // section accepted and the planning manifest recorded.
  const apiRoot = path.join(REPO_ROOT, 'aws/functions/api');
  // (index.mjs moved on with the Bedrock test route plan, 2026-12-14, planning only: read through it.)
  // (And through the endorsement reminders route plan, 2026-12-14, newer still: reminderRouteBefore.)
  const accepted = bedrockRouteBefore('index.mjs', reminderRouteBefore('index.mjs', dryRunRouteBefore('index.mjs', sha256(fs.readFileSync(path.join(apiRoot, 'index.mjs'))))));
  assert.equal(section.members['index.mjs'].accepted_sha256, accepted);
  assert.equal(section.members['index.mjs'].live_sha256, partnerWebhookRouteBefore('index.mjs', accepted));
  assert.notEqual(section.members['index.mjs'].live_sha256, accepted);
  assert.equal(section.members['index.mjs'].live_sha256, raw.environments.production.history[11].members['index.mjs'].accepted_sha256);
  assert.equal(section.added[ADD], sha256(fs.readFileSync(path.join(apiRoot, ADD))));
  // The two files the inspect read as drifted against the fifteenth section are main's bytes on staging already (the
  // hashes the inspect printed as live), so this section does not list them.
  for (const [name, live] of [['db-readonly-validate.mjs', 'a3e16399ff650dbae617e47c67689441485cf8db3983adae579574983a1effd6'], ['providers/catalog.mjs', 'd590d8f2b2a166ef1d94d48c3d515a66fb968d33e6b456cd752413602d3c5321']]) {
    assert.equal(section.members[name], undefined, name);
    assert.notEqual(fifteenth.members[name].accepted_sha256, live, name);
    assert.ok(staging.inspect.notes.includes(live.slice(0, 8)), name);
  }
  // No production section before the fifteenth lists these bytes. The fifteenth production section (inspect 48584011141)
  // lists both and is applied (run 48590589163): production has these bytes. It is history[14] since the sixteenth
  // (inspect 49693064485).
  for (const production of raw.environments.production.history.slice(0, 14)) {
    assert.notEqual(production.members['index.mjs']?.accepted_sha256, accepted);
    assert.equal(production.added[ADD], undefined);
  }
  const fifteenthProduction = raw.environments.production.history[14];
  assert.equal(fifteenthProduction.inspect.run_id, '48584011141');
  assert.equal(fifteenthProduction.applied.run_id, '48590589163');
  assert.deepEqual(fifteenthProduction.members['index.mjs'], section.members['index.mjs']);
  assert.equal(fifteenthProduction.added[ADD], section.added[ADD]);
  // The recorded section still makes the inspected live package READY, not BLOCKED; another live hash is a collision.
  const sixteenthPlan = { environments: { staging: { function_name: raw.environments.staging.function_name, ...staging } } };
  const live = { 'index.mjs': section.members['index.mjs'].live_sha256 };
  const candidate = { 'index.mjs': accepted, [ADD]: section.added[ADD] };
  const result = evaluateRebuild({ plan: sixteenthPlan, environment: 'staging', liveMemberHashes: live, candidateMemberHashes: candidate, liveInventory: {}, candidateInventory: {} });
  assert.equal(result.ok, true, result.message);
  assert.equal(result.details.state, 'READY');
  const drifted = evaluateRebuild({ plan: sixteenthPlan, environment: 'staging', liveMemberHashes: { 'index.mjs': 'c'.repeat(64) }, candidateMemberHashes: candidate, liveInventory: {}, candidateInventory: {} });
  assert.equal(drifted.ok, false);
  assert.equal(drifted.code, 'DEPLOYMENT_COLLISION');
  // Another changed member still blocks.
  const extra = evaluateRebuild({ plan: sixteenthPlan, environment: 'staging', liveMemberHashes: { ...live, 'workflow-rpc.mjs': 'a'.repeat(64) }, candidateMemberHashes: { ...candidate, 'workflow-rpc.mjs': 'b'.repeat(64) }, liveInventory: {}, candidateInventory: {} });
  assert.equal(extra.ok, false);
  assert.equal(extra.code, 'SOURCE_RECONCILIATION_REQUIRED');
  assert.deepEqual(extra.details.problems.map((p) => p.reason), ['unlisted_change']);
});

test('the production history keeps the sixth section (inspect 43425291017, apply 43430080268): the settlement bank fallback rebuild (1 changed, 0 added, 0 removed), the candidate staging applied and verified', () => {
  const raw = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/lambda-rebuild-plan.json'), 'utf8'));
  // The seventh section (inspect 43461114623) moved the sixth into history[5] verbatim.
  const production = raw.environments.production.history[5];
  const fifth = raw.environments.production.history[4];
  // The staging sixth section (inspect 43416770262, apply 43420512528) is history[5] since the seventh (inspect 43458069245).
  const staging = raw.environments.staging.history[5];
  // Applied 2026-11-13 (run 43430080268) on the owner's phrase, from the staging reference the section names.
  assert.equal(production.status, 'applied');
  assert.equal(production.applied.run_id, '43430080268');
  assert.equal(production.applied.run_url, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/43430080268');
  assert.equal(production.applied.main_commit, 'ccd98eae935dfe28002b31e553052dd07a514c71');
  assert.equal(production.applied.approval_phrase, 'DEPLOY FULL API PACKAGE TO PRODUCTION');
  assert.equal(production.applied.staging_acceptance, production.inspect.staging_acceptance);
  assert.equal(production.applied.code_sha256_before, production.inspect.live_code_sha256);
  assert.equal(production.applied.revision_id_before, production.inspect.live_revision_id);
  assert.equal(production.applied.candidate_zip_sha256, production.inspect.candidate_zip_sha256);
  assert.equal(production.applied.code_sha256_after, 'EaCUx/sRQV1qNZC8g11cpzLIuWVea/cfZiTWZ3sdPvQ=');
  assert.equal(production.applied.revision_id_after, '429a3086-859f-4da3-a486-ef589d1ebadf');
  assert.equal(production.applied.state, 'VERIFIED');
  assert.deepEqual(production.applied.smoke, ['/health', '/db-health']);
  // Production now runs the package staging runs since its sixth rebuild.
  assert.equal(production.applied.code_sha256_after, staging.applied.code_sha256_after);
  for (const evidence of ['131901086048', 'a23acf16-ec27-4c53-86a6-3ffa0ca33f79', '6786 members', 'LastUpdateStatus Successful', 'Staging looks good', 'Not verified by this record']) {
    assert.ok(production.applied.notes.includes(evidence), evidence);
  }
  assert.equal(production.inspect.run_id, '43425291017');
  assert.equal(production.inspect.run_url, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/43425291017');
  assert.equal(production.inspect.main_commit, '37d50181c3e28911bd06b5a930fde9ab218c3ec3');
  assert.equal(production.inspect.live_code_sha256, 'Dif2IETi/w3MYw50go94GVDr3iuD505RCSuWiLTs72s=');
  assert.equal(production.inspect.live_revision_id, 'fd050f1f-7a45-416d-8e11-bd1edf3a5c85');
  assert.equal(production.inspect.live_member_count, 6786);
  assert.equal(production.inspect.candidate_member_count, 6786);
  assert.equal(production.inspect.same, 209);
  assert.equal(production.inspect.changed, 1);
  assert.equal(production.inspect.added, 0);
  assert.equal(production.inspect.removed, 0);
  assert.deepEqual(production.inspect.dependency_counts, { live: 54, candidate: 54 });
  // Production runs the package staging ran before its sixth rebuild; the candidate is the ZIP staging applied and verified.
  assert.equal(production.inspect.live_code_sha256, staging.inspect.live_code_sha256);
  assert.equal(production.inspect.candidate_zip_sha256, staging.applied.candidate_zip_sha256);
  assert.equal(production.inspect.staging_acceptance, staging.applied.run_url);
  assert.equal(staging.applied.state, 'VERIFIED');
  // The package the rebuild starts from is the fifth rebuild's plus the production overlays since.
  assert.notEqual(production.inspect.live_code_sha256, fifth.applied.code_sha256_after);
  for (const evidence of ['#1838', 'Staging looks good', '43420512528', 'history[4]', 'unlisted_change', 'DEPLOY FULL API PACKAGE TO PRODUCTION']) {
    assert.ok(production.inspect.notes.includes(evidence), evidence);
  }
  const section = production;
  // The recorded section still made the sixth inspected live package READY, not BLOCKED.
  const plan = { environments: { production: { function_name: raw.environments.production.function_name, ...production } } };
  assert.deepEqual(Object.keys(section.members), ['providers/parity/sweep-read.mjs']);
  assert.deepEqual(section.added, {});
  assert.deepEqual(section.removed, {});
  assert.deepEqual(section.dependencies, { added: {}, removed: {}, changed: {} });
  // Same difference as staging's sixth section.
  assert.deepEqual(section.members, staging.members);
  const entry = section.members['providers/parity/sweep-read.mjs'];
  assert.equal(entry.accepted_sha256, sha256(fs.readFileSync(path.join(REPO_ROOT, 'aws/functions/api/providers/parity/sweep-read.mjs'))));
  // The plan as committed makes the inspected live package READY; other live bytes and an unlisted member refuse.
  const live = { 'providers/parity/sweep-read.mjs': entry.live_sha256 };
  const candidate = { 'providers/parity/sweep-read.mjs': entry.accepted_sha256 };
  const result = evaluateRebuild({ plan, environment: 'production', liveMemberHashes: live, candidateMemberHashes: candidate, liveInventory: {}, candidateInventory: {} });
  assert.equal(result.ok, true, result.message);
  assert.equal(result.details.state, 'READY');
  const drifted = evaluateRebuild({ plan, environment: 'production', liveMemberHashes: { 'providers/parity/sweep-read.mjs': 'c'.repeat(64) }, candidateMemberHashes: candidate, liveInventory: {}, candidateInventory: {} });
  assert.equal(drifted.ok, false);
  assert.equal(drifted.code, 'DEPLOYMENT_COLLISION');
  const extra = evaluateRebuild({ plan, environment: 'production', liveMemberHashes: { ...live, 'mortgage-ops-usage.mjs': 'a'.repeat(64) }, candidateMemberHashes: { ...candidate, 'mortgage-ops-usage.mjs': 'b'.repeat(64) }, liveInventory: {}, candidateInventory: {} });
  assert.equal(extra.ok, false);
  assert.equal(extra.code, 'SOURCE_RECONCILIATION_REQUIRED');
});

test('the production history keeps the seventh section (inspect 43461114623, apply 43464046767): the transfer to bank API rebuild (4 changed, 3 added, 0 removed), the candidate staging applied and verified', () => {
  const raw = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/lambda-rebuild-plan.json'), 'utf8'));
  // The eighth section (inspect 43604759009) moved the seventh into history[6] verbatim.
  const production = raw.environments.production.history[6];
  const sixth = raw.environments.production.history[5];
  // The staging seventh section (inspect 43458069245, apply 43460848634) is history[6] since the eighth (inspect 43602853354).
  const staging = raw.environments.staging.history[6];
  // Applied 2026-11-13 (run 43464046767) on the owner's phrase, from the staging reference the section names.
  assert.equal(production.status, 'applied');
  assert.equal(production.applied.run_id, '43464046767');
  assert.equal(production.applied.run_url, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/43464046767');
  assert.equal(production.applied.main_commit, '4bcdd8db2e4279bfd298aaad27c632d0dfea7579');
  assert.equal(production.applied.approval_phrase, 'DEPLOY FULL API PACKAGE TO PRODUCTION');
  assert.equal(production.applied.staging_acceptance, production.inspect.staging_acceptance);
  assert.equal(production.applied.code_sha256_before, production.inspect.live_code_sha256);
  assert.equal(production.applied.revision_id_before, production.inspect.live_revision_id);
  assert.equal(production.applied.candidate_zip_sha256, production.inspect.candidate_zip_sha256);
  assert.equal(production.applied.code_sha256_after, 'DvQOhuCiv/Li3EeVjr+WsErARsPA4S95lgBMgwsGEhg=');
  assert.equal(production.applied.revision_id_after, '17f6bd67-f508-421f-abb7-7c5c3441741e');
  assert.equal(production.applied.state, 'VERIFIED');
  assert.deepEqual(production.applied.smoke, ['/health', '/db-health']);
  // Production now runs the package staging runs since its seventh rebuild.
  assert.equal(production.applied.code_sha256_after, staging.applied.code_sha256_after);
  for (const evidence of ['132018292125', '43463908901', '48c6785c-718e-4217-9655-232d52860e15', '6789 members', 'LastUpdateStatus Successful', 'no person exercised Transfer to bank on staging', 'Not verified by this record']) {
    assert.ok(production.applied.notes.includes(evidence), evidence);
  }
  assert.equal(production.inspect.run_id, '43461114623');
  assert.equal(production.inspect.run_url, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/43461114623');
  assert.equal(production.inspect.main_commit, '338323b0b1e010a13cfb296ef4e8922cb7c2e5cd');
  assert.equal(production.inspect.live_code_sha256, 'bphhLdCS8TSGIfwC4lGAbFkMFF9GXInjD3Cx9TDKneY=');
  assert.equal(production.inspect.live_revision_id, '8e6bb1be-7e8b-4234-a7ef-458e2acd0371');
  assert.equal(production.inspect.live_member_count, 6786);
  assert.equal(production.inspect.candidate_member_count, 6789);
  assert.equal(production.inspect.same, 206);
  assert.equal(production.inspect.changed, 4);
  assert.equal(production.inspect.added, 3);
  assert.equal(production.inspect.removed, 0);
  assert.deepEqual(production.inspect.dependency_counts, { live: 54, candidate: 54 });
  // Production runs the package staging ran before its seventh rebuild; the candidate is the ZIP staging applied and verified.
  assert.equal(production.inspect.live_code_sha256, staging.inspect.live_code_sha256);
  assert.equal(production.inspect.candidate_zip_sha256, staging.applied.candidate_zip_sha256);
  assert.equal(production.inspect.staging_acceptance, staging.applied.run_url);
  assert.equal(staging.applied.state, 'VERIFIED');
  // The package the rebuild starts from is the sixth rebuild's plus the guarded desk overlay since (#1865, production
  // apply 43432666872, counted as same), not the sixth rebuild's own package.
  assert.notEqual(production.inspect.live_code_sha256, sixth.applied.code_sha256_after);
  const desk = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'aws/tests/fixtures/production-desk-check-timeline-link-applied-manifest-2026-11-13.json'), 'utf8'));
  assert.ok(desk.notes.includes(`after RevisionId ${production.inspect.live_revision_id}, CodeSha256 ${production.inspect.live_code_sha256}`));
  for (const evidence of ['#1876', '#1875', '#1865', '43432666872', '43460848634', 'history[5]', 'unlisted_add', 'no person has looked at Transfer to bank on staging', 'DEPLOY FULL API PACKAGE TO PRODUCTION']) {
    assert.ok(production.inspect.notes.includes(evidence), evidence);
  }
  const section = production;
  // The recorded section still made the seventh inspected live package READY, not BLOCKED.
  const plan = { environments: { production: { function_name: raw.environments.production.function_name, ...production } } };
  const CHANGED = ['app-services.mjs', 'providers.mjs', 'providers/catalog.mjs', 'providers/moov-status-catch-up.mjs'];
  const ADDED = ['fed-holidays.mjs', 'providers/production/moov-wallet-withdraw.mjs', 'wallet-withdraw-limits.mjs'];
  assert.deepEqual(Object.keys(section.members), CHANGED);
  assert.deepEqual(Object.keys(section.added), ADDED);
  assert.deepEqual(section.removed, {});
  assert.deepEqual(section.dependencies, { added: {}, removed: {}, changed: {} });
  // Same difference as staging's seventh section; accepted is main's bytes.
  assert.deepEqual(section.members, staging.members);
  assert.deepEqual(section.added, staging.added);
  const apiRoot = path.join(REPO_ROOT, 'aws/functions/api');
  // (app-services.mjs: the ACH authorization route plan (2026-11-19, planning only) moved main on; seventhSectionBytes.)
  for (const name of CHANGED) assert.equal(section.members[name].accepted_sha256, seventhSectionBytes(apiRoot, name), name);
  for (const name of ADDED) assert.equal(section.added[name], seventhSectionBytes(apiRoot, name), name);
  // The plan as committed makes the inspected live package READY; other live bytes and an unlisted member refuse.
  const live = Object.fromEntries(CHANGED.map((name) => [name, section.members[name].live_sha256]));
  const candidate = {
    ...Object.fromEntries(CHANGED.map((name) => [name, section.members[name].accepted_sha256])),
    ...section.added,
  };
  const result = evaluateRebuild({ plan, environment: 'production', liveMemberHashes: live, candidateMemberHashes: candidate, liveInventory: {}, candidateInventory: {} });
  assert.equal(result.ok, true, result.message);
  assert.equal(result.details.state, 'READY');
  const drifted = evaluateRebuild({ plan, environment: 'production', liveMemberHashes: { ...live, 'app-services.mjs': 'c'.repeat(64) }, candidateMemberHashes: candidate, liveInventory: {}, candidateInventory: {} });
  assert.equal(drifted.ok, false);
  assert.equal(drifted.code, 'DEPLOYMENT_COLLISION');
  assert.deepEqual(drifted.details.problems.map((p) => p.reason), ['live_mismatch']);
  const extra = evaluateRebuild({ plan, environment: 'production', liveMemberHashes: { ...live, 'providers/parity/sweep-read.mjs': 'a'.repeat(64) }, candidateMemberHashes: { ...candidate, 'providers/parity/sweep-read.mjs': 'b'.repeat(64) }, liveInventory: {}, candidateInventory: {} });
  assert.equal(extra.ok, false);
  assert.equal(extra.code, 'SOURCE_RECONCILIATION_REQUIRED');
  assert.deepEqual(extra.details.problems.map((p) => p.reason), ['unlisted_change']);
});

test('the production history keeps the eighth section (inspect 43604759009, apply 43606264549): the no additional-check charge API rebuild (2 changed, 0 added, 0 removed), the candidate staging applied and verified', () => {
  const raw = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/lambda-rebuild-plan.json'), 'utf8'));
  // The ninth section (inspect 44152135321) moved the eighth into history[7] verbatim.
  const production = raw.environments.production.history[7];
  const seventh = raw.environments.production.history[6];
  const fifth = raw.environments.production.history[4];
  // The staging eighth section (inspect 43602853354, apply 43604345243) is history[7] since the ninth (inspect 44146738768).
  const staging = raw.environments.staging.history[7];
  // Applied 2026-11-14 (run 43606264549) on the owner's phrase, from the staging reference the section names.
  assert.equal(production.status, 'applied');
  assert.equal(production.applied.run_id, '43606264549');
  assert.equal(production.applied.run_url, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/43606264549');
  assert.equal(production.applied.main_commit, 'aa107d30997f3aa1db6570949211181c083f12cd');
  assert.equal(production.applied.approval_phrase, 'DEPLOY FULL API PACKAGE TO PRODUCTION');
  assert.equal(production.applied.staging_acceptance, production.inspect.staging_acceptance);
  assert.equal(production.applied.code_sha256_before, production.inspect.live_code_sha256);
  assert.equal(production.applied.revision_id_before, production.inspect.live_revision_id);
  assert.equal(production.applied.candidate_zip_sha256, production.inspect.candidate_zip_sha256);
  assert.equal(production.applied.code_sha256_after, 'g5DY/ZDwgUB8G62jiOYpSLG6BKcyKxHirKl4dG0oiWg=');
  assert.equal(production.applied.revision_id_after, 'e116e629-9b3a-41f2-bfbc-1e19a37f2301');
  assert.equal(production.applied.state, 'VERIFIED');
  assert.deepEqual(production.applied.smoke, ['/health', '/db-health']);
  // Production now runs the package staging runs since its eighth rebuild.
  assert.equal(production.applied.code_sha256_after, staging.applied.code_sha256_after);
  for (const evidence of ['90d494ba-69ea-49d1-8368-f63385b40164', 'github-production-rebuild-43606264549', '6430005b15a252881da2db9b3455ad14966387231ece2cfba81a01802d2c56ff', '#1901', 'no person-run additional-check accept on staging', 'Not verified by this record']) {
    assert.ok(production.applied.notes.includes(evidence), evidence);
  }
  assert.equal(production.inspect.run_id, '43604759009');
  assert.equal(production.inspect.run_url, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/43604759009');
  assert.equal(production.inspect.main_commit, '49f34426ed26471b17b76bbb64d0dab044731bbe');
  assert.equal(production.inspect.live_code_sha256, '7GMBgbERmU7uZr9wPeAwrfeEZJKVUGMCFiP4z73JSFs=');
  assert.equal(production.inspect.live_revision_id, '429f587c-e750-49b8-8195-86f00004a0cf');
  assert.equal(production.inspect.live_member_count, 6789);
  assert.equal(production.inspect.candidate_member_count, 6789);
  assert.equal(production.inspect.same, 211);
  assert.equal(production.inspect.changed, 2);
  assert.equal(production.inspect.added, 0);
  assert.equal(production.inspect.removed, 0);
  assert.deepEqual(production.inspect.dependency_counts, { live: 54, candidate: 54 });
  // Production runs the package staging ran before its eighth rebuild; the candidate is the ZIP staging applied and verified.
  assert.equal(production.inspect.live_code_sha256, staging.inspect.live_code_sha256);
  assert.equal(production.inspect.candidate_zip_sha256, staging.applied.candidate_zip_sha256);
  assert.equal(production.inspect.staging_acceptance, staging.applied.run_url);
  assert.equal(staging.applied.state, 'VERIFIED');
  // The package the rebuild starts from is the seventh rebuild's plus the vendor payments API's guarded production overlays
  // since (#1890; production apply runs 43548581455, 43548654658, 43548826506, counted as same), not the seventh rebuild's own.
  assert.notEqual(production.inspect.live_code_sha256, seventh.applied.code_sha256_after);
  const vendor = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, VENDOR_API_APPLIED_MANIFEST), 'utf8'));
  assert.ok(vendor.notes.includes(`returned RevisionId ${production.inspect.live_revision_id}, CodeSha256 ${production.inspect.live_code_sha256}`));
  for (const evidence of ['#1899', '#1890', '#1895', 'SQL 160', 'accrueMortgageOpsAcceptedRequest', '43548581455', '43548654658', '43548826506', '43604345243', 'history[6]', 'merge #1900', 'run the production API rebuild inspect', 'unlisted_change', 'no person-run additional-check accept on staging', 'DEPLOY FULL API PACKAGE TO PRODUCTION']) {
    assert.ok(production.inspect.notes.includes(evidence), evidence);
  }
  const section = production;
  const plan = { environments: { production: { function_name: raw.environments.production.function_name, ...production } } };
  const CHANGED = ['mortgage-ops-usage.mjs', 'tenant-billing-engine.mjs'];
  assert.deepEqual(Object.keys(section.members), CHANGED);
  assert.deepEqual(section.added, {});
  assert.deepEqual(section.removed, {});
  assert.deepEqual(section.dependencies, { added: {}, removed: {}, changed: {} });
  // Same difference as staging's eighth section; accepted is main's bytes.
  assert.deepEqual(section.members, staging.members);
  const apiRoot = path.join(REPO_ROOT, 'aws/functions/api');
  // (Main's bytes before the wallet-aware payout speeds plan, 2026-12-17, planning only, which moved the engine on.)
  for (const name of CHANGED) assert.equal(section.members[name].accepted_sha256, walletSpeedsBefore(name, sha256(fs.readFileSync(path.join(apiRoot, name)))), name);
  // The live accrual is the bytes the fifth production section accepted and put live; the live engine is the bytes the
  // no additional-check manifest records live, and the section accepts the bytes it plans.
  assert.equal(section.members['mortgage-ops-usage.mjs'].live_sha256, fifth.members['mortgage-ops-usage.mjs'].accepted_sha256);
  const noAdditional = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, NO_ADDITIONAL_MANIFEST), 'utf8')).members;
  assert.equal(section.members['tenant-billing-engine.mjs'].live_sha256, noAdditional['tenant-billing-engine.mjs'].live_sha256);
  assert.equal(section.members['tenant-billing-engine.mjs'].accepted_sha256, noAdditional['tenant-billing-engine.mjs'].accepted_sha256);
  // The plan as committed makes the inspected live package READY; other live bytes and an unlisted member refuse.
  const live = Object.fromEntries(CHANGED.map((name) => [name, section.members[name].live_sha256]));
  const candidate = Object.fromEntries(CHANGED.map((name) => [name, section.members[name].accepted_sha256]));
  const result = evaluateRebuild({ plan, environment: 'production', liveMemberHashes: live, candidateMemberHashes: candidate, liveInventory: {}, candidateInventory: {} });
  assert.equal(result.ok, true, result.message);
  assert.equal(result.details.state, 'READY');
  const drifted = evaluateRebuild({ plan, environment: 'production', liveMemberHashes: { ...live, 'tenant-billing-engine.mjs': 'c'.repeat(64) }, candidateMemberHashes: candidate, liveInventory: {}, candidateInventory: {} });
  assert.equal(drifted.ok, false);
  assert.equal(drifted.code, 'DEPLOYMENT_COLLISION');
  assert.deepEqual(drifted.details.problems.map((p) => p.reason), ['live_mismatch']);
  const extra = evaluateRebuild({ plan, environment: 'production', liveMemberHashes: { ...live, 'workflow-rpc.mjs': 'a'.repeat(64) }, candidateMemberHashes: { ...candidate, 'workflow-rpc.mjs': 'b'.repeat(64) }, liveInventory: {}, candidateInventory: {} });
  assert.equal(extra.ok, false);
  assert.equal(extra.code, 'SOURCE_RECONCILIATION_REQUIRED');
  assert.deepEqual(extra.details.problems.map((p) => p.reason), ['unlisted_change']);
});


test('the production history keeps the ninth section (inspect 44152135321, apply 44155016281): the Secrets Manager read cache rebuild (3 changed, 0 added, 0 removed), the candidate staging applied and verified', () => {
  const raw = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/lambda-rebuild-plan.json'), 'utf8'));
  // The tenth section (inspect 45630323564, the pen test API hardening) moved the ninth into history[8] verbatim.
  const production = raw.environments.production.history[8];
  // The staging ninth section is history[8] since the tenth (inspect 45623998343, the pen test API hardening).
  const staging = raw.environments.staging.history[8];
  const first = raw.environments.production.history[0];
  const eighth = raw.environments.production.history[7];
  // Applied 2026-11-17 (run 44155016281) on the owner's "DEPLOY FULL API PACKAGE TO PRODUCTION", from the staging
  // reference the section names.
  assert.equal(production.status, 'applied');
  assert.equal(production.applied.run_id, '44155016281');
  assert.equal(production.applied.run_url, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/44155016281');
  assert.equal(production.applied.main_commit, '762d5aaf12fbabfeeb9a8e62509530764cd3d627');
  assert.equal(production.applied.approval_phrase, 'DEPLOY FULL API PACKAGE TO PRODUCTION');
  assert.equal(production.applied.staging_acceptance, production.inspect.staging_acceptance);
  assert.equal(production.applied.code_sha256_before, production.inspect.live_code_sha256);
  assert.equal(production.applied.revision_id_before, production.inspect.live_revision_id);
  assert.equal(production.applied.candidate_zip_sha256, production.inspect.candidate_zip_sha256);
  assert.equal(production.applied.code_sha256_after, 'j52pJCHg9Cfu2ruowBO7xzXEFfyo1ROl+6lT7GYjzjA=');
  assert.equal(production.applied.revision_id_after, '825bfc82-e261-42b2-be7c-5077ab496b9f');
  assert.equal(production.applied.applied_at, '2026-11-17T19:07:12.806Z');
  assert.equal(production.applied.state, 'VERIFIED');
  assert.deepEqual(production.applied.smoke, ['/health', '/db-health']);
  // Production now runs the package staging runs since its ninth rebuild.
  assert.equal(production.applied.code_sha256_after, staging.applied.code_sha256_after);
  for (const evidence of ['#1984', '6e47bcc7-b30d-4bb1-beef-77ccc2687bc3', 'github-production-rebuild-44155016281', 'f0cf3b066e90aed0b86e61af1b167e5850dac64e21bf2fb3244b38af1db1fd5f', '6789 members', 'TracingConfig PassThrough', '60 at 19:10 for 1,442 invocations', 'Not verified by this record']) {
    assert.ok(production.applied.notes.includes(evidence), evidence);
  }
  assert.equal(production.inspect.run_id, '44152135321');
  assert.equal(production.inspect.run_url, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/44152135321');
  assert.equal(production.inspect.main_commit, '37699e14b0a642e11a5fbb36489402786047d1ba');
  assert.equal(production.inspect.live_code_sha256, 'B9zvTiOUXAEPuhVBmx6Q7WvHDYyeymK8Uebbg/LD3Vs=');
  assert.equal(production.inspect.live_revision_id, 'a1441c7d-6379-4adc-adae-266b60304af6');
  assert.equal(production.inspect.live_member_count, 6789);
  assert.equal(production.inspect.candidate_member_count, 6789);
  assert.equal(production.inspect.same, 210);
  assert.equal(production.inspect.changed, 3);
  assert.equal(production.inspect.added, 0);
  assert.equal(production.inspect.removed, 0);
  assert.deepEqual(production.inspect.dependency_counts, { live: 54, candidate: 54 });
  // The candidate is the ZIP staging applied and verified, and the staging acceptance is that green apply run.
  assert.equal(staging.status, 'applied');
  assert.equal(staging.applied.state, 'VERIFIED');
  assert.equal(production.inspect.candidate_zip_sha256, staging.applied.candidate_zip_sha256);
  assert.equal(production.inspect.staging_acceptance, staging.applied.run_url);
  // Production starts from the package staging ran before its ninth rebuild, not from the eighth rebuild's own package.
  assert.equal(production.inspect.live_code_sha256, staging.applied.code_sha256_before);
  assert.notEqual(production.inspect.live_code_sha256, eighth.applied.code_sha256_after);
  for (const evidence of ['#1980', '53,265', 'SQL53_READONLY_INSPECT_SECRETS_SHA256', 'workflow-delete-check.mjs', '#1970', 'do_not_overlay', '44114061250', '44151849515', 'ship all three to staging', 'DEPLOY FULL API PACKAGE TO STAGING', 'history[7]', 'BLOCKED', 'Not verified by this record']) {
    assert.ok(production.inspect.notes.includes(evidence), evidence);
  }
  const section = production;
  const plan = { environments: { production: { function_name: raw.environments.production.function_name, ...production } } };
  const CHANGED = ['secrets.mjs', 'sql53-production-readonly-inspect.mjs', 'workflow-delete-check.mjs'];
  assert.deepEqual(Object.keys(section.members), CHANGED);
  assert.deepEqual(section.added, {});
  assert.deepEqual(section.removed, {});
  assert.deepEqual(section.dependencies, { added: {}, removed: {}, changed: {} });
  // Same difference as staging's ninth section; accepted is main's bytes.
  assert.deepEqual(section.members, staging.members);
  const apiRoot = path.join(REPO_ROOT, 'aws/functions/api');
  for (const name of CHANGED) {
    assert.equal(reviewEndorseBefore(name, sha256(fs.readFileSync(path.join(apiRoot, name)))), section.members[name].accepted_sha256, name);
    assert.equal(CHANGED_SINCE_SECOND_REBUILD[name], 'changed', name);
    assert.ok(OVERLAY_PLAN_CHANGES.has(name), name);
  }
  assert.equal(SQL53_READONLY_INSPECT_SECRETS_SHA256, section.members['secrets.mjs'].accepted_sha256);
  // The recorded section still makes the inspected live package READY, not BLOCKED; another live hash is a collision.
  const live = Object.fromEntries(CHANGED.map((name) => [name, section.members[name].live_sha256]));
  const candidate = Object.fromEntries(CHANGED.map((name) => [name, section.members[name].accepted_sha256]));
  const result = evaluateRebuild({ plan, environment: 'production', liveMemberHashes: live, candidateMemberHashes: candidate, liveInventory: {}, candidateInventory: {} });
  assert.equal(result.ok, true, result.message);
  assert.equal(result.details.state, 'READY');
  const drifted = evaluateRebuild({ plan, environment: 'production', liveMemberHashes: { ...live, 'secrets.mjs': 'c'.repeat(64) }, candidateMemberHashes: candidate, liveInventory: {}, candidateInventory: {} });
  assert.equal(drifted.ok, false);
  assert.equal(drifted.code, 'DEPLOYMENT_COLLISION');
  assert.deepEqual(drifted.details.problems.map((p) => p.reason), ['live_mismatch']);
  const extra = evaluateRebuild({ plan, environment: 'production', liveMemberHashes: { ...live, 'workflow-rpc.mjs': 'a'.repeat(64) }, candidateMemberHashes: { ...candidate, 'workflow-rpc.mjs': 'b'.repeat(64) }, liveInventory: {}, candidateInventory: {} });
  assert.equal(extra.ok, false);
  assert.equal(extra.code, 'SOURCE_RECONCILIATION_REQUIRED');
  assert.deepEqual(extra.details.problems.map((p) => p.reason), ['unlisted_change']);
  assert.ok(first);
});
test('the production history keeps the tenth section (inspect 45630323564, apply 45633410707): the pen test API hardening rebuild (3 changed, 0 added, 0 removed), the candidate staging applied and verified', () => {
  const raw = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/lambda-rebuild-plan.json'), 'utf8'));
  // The eleventh section (inspect 45664834020, the endorsement request email wording) moved the tenth into history[9]
  // verbatim.
  const production = raw.environments.production.history[9];
  // The staging tenth section is history[9] since the eleventh (inspect 45659053880, the endorsement request email wording).
  const staging = raw.environments.staging.history[9];
  const ninth = raw.environments.production.history[8];
  // Applied 2026-11-25 (run 45633410707) on the owner's "DEPLOY FULL API PACKAGE TO PRODUCTION", from the staging
  // reference the section names.
  assert.equal(production.status, 'applied');
  assert.equal(production.applied.run_id, '45633410707');
  assert.equal(production.applied.run_url, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/45633410707');
  assert.equal(production.applied.main_commit, 'b31f7cdf1a03bb4f7937a2a2d4fbcef30e6eccdc');
  assert.equal(production.applied.approval_phrase, 'DEPLOY FULL API PACKAGE TO PRODUCTION');
  assert.equal(production.applied.staging_acceptance, production.inspect.staging_acceptance);
  assert.equal(production.applied.code_sha256_before, production.inspect.live_code_sha256);
  assert.equal(production.applied.revision_id_before, production.inspect.live_revision_id);
  assert.equal(production.applied.candidate_zip_sha256, production.inspect.candidate_zip_sha256);
  assert.equal(production.applied.code_sha256_after, 'N9/GF3IOU7lFPtxYHu8MrtA7mwn04NX4Ai6RaoIYGMI=');
  assert.equal(production.applied.revision_id_after, '9ec432f2-5d07-4e7c-84d0-885ccc417517');
  assert.equal(production.applied.applied_at, '2026-11-25T14:23:19.689Z');
  assert.equal(production.applied.state, 'VERIFIED');
  assert.deepEqual(production.applied.smoke, ['/health', '/db-health']);
  // Production now runs the package staging runs.
  assert.equal(production.applied.code_sha256_after, staging.applied.code_sha256_after);
  for (const evidence of ['#2078', 'github-production-rebuild-45633410707', 'b697b63e8dfb5679c95a8935b6e0f827414450413570245a584158397ea2c13e', '622280ff-7449-4756-a8c6-ff70902c1a48', '2250a467ebdf07d8499ec0588998c29607a59bdb45d7fba174b96630dd5c8be9', '6791 members', '{"status":"ok"}', 'SAMEORIGIN', 'www.checksops.com', 'Not verified by this record']) {
    assert.ok(production.applied.notes.includes(evidence), evidence);
  }
  assert.equal(production.inspect.run_id, '45630323564');
  assert.equal(production.inspect.run_url, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/45630323564');
  assert.equal(production.inspect.main_commit, '508ef7e40937b26b7cfdbc4a96483810ff892088');
  assert.equal(production.inspect.live_code_sha256, 'wyne27HeTJzvUw4QxG6UF50pW2isbcard0/RRMkx3/8=');
  assert.equal(production.inspect.live_revision_id, '816840fe-6c3e-4587-9b05-6ebc2897bb9c');
  assert.equal(production.inspect.candidate_zip_sha256, '37dfc617720e53b9453edc581eef0caed03b9b09f4e0d5f8022e916a821818c2');
  assert.equal(production.inspect.live_member_count, 6791);
  assert.equal(production.inspect.candidate_member_count, 6791);
  assert.equal(production.inspect.same, 212);
  assert.equal(production.inspect.changed, 3);
  assert.equal(production.inspect.added, 0);
  assert.equal(production.inspect.removed, 0);
  assert.deepEqual(production.inspect.dependency_counts, { live: 54, candidate: 54 });
  // The candidate is the ZIP staging applied and verified, and the staging acceptance is that green apply run.
  assert.equal(staging.status, 'applied');
  assert.equal(staging.applied.state, 'VERIFIED');
  assert.equal(production.inspect.candidate_zip_sha256, staging.applied.candidate_zip_sha256);
  assert.equal(production.inspect.staging_acceptance, staging.applied.run_url);
  // Production starts from the package staging ran before its tenth rebuild, not from the ninth rebuild's own package.
  assert.equal(production.inspect.live_code_sha256, staging.applied.code_sha256_before);
  assert.equal(ninth.inspect.run_id, '44152135321');
  assert.equal(ninth.applied.run_id, '44155016281');
  assert.notEqual(production.inspect.live_code_sha256, ninth.applied.code_sha256_after);
  for (const evidence of ['PT-47865', '#2074', 'F-01', 'F-03', 'F-09', 'Proceed with fixes', '45628951828', 'authorization.mjs', 'history[8]', 'BLOCKED', 'Not verified by this record']) {
    assert.ok(production.inspect.notes.includes(evidence), evidence);
  }
  const section = production;
  const plan = { environments: { production: { function_name: raw.environments.production.function_name, ...production } } };
  const CHANGED = ['auth-cognito.mjs', 'authorization.mjs', 'index.mjs'];
  assert.deepEqual(Object.keys(section.members), CHANGED);
  assert.deepEqual(section.added, {});
  assert.deepEqual(section.removed, {});
  assert.deepEqual(section.dependencies, { added: {}, removed: {}, changed: {} });
  // Same difference as staging's tenth section; accepted is main's bytes, apart from members changed since.
  assert.deepEqual(section.members, staging.members);
  const apiRoot = path.join(REPO_ROOT, 'aws/functions/api');
  for (const name of CHANGED) {
    assertTenthSectionAccepted(apiRoot, name, section.members[name].accepted_sha256);
    assert.equal(CHANGED_SINCE_SECOND_REBUILD[name], 'changed', name);
    assert.ok(OVERLAY_PLAN_CHANGES.has(name), name);
  }
  // The recorded section still makes the inspected live package READY, not BLOCKED; another live hash is a collision.
  const live = Object.fromEntries(CHANGED.map((name) => [name, section.members[name].live_sha256]));
  const candidate = Object.fromEntries(CHANGED.map((name) => [name, section.members[name].accepted_sha256]));
  const result = evaluateRebuild({ plan, environment: 'production', liveMemberHashes: live, candidateMemberHashes: candidate, liveInventory: {}, candidateInventory: {} });
  assert.equal(result.ok, true, result.message);
  assert.equal(result.details.state, 'READY');
  const drifted = evaluateRebuild({ plan, environment: 'production', liveMemberHashes: { ...live, 'index.mjs': 'c'.repeat(64) }, candidateMemberHashes: candidate, liveInventory: {}, candidateInventory: {} });
  assert.equal(drifted.ok, false);
  assert.equal(drifted.code, 'DEPLOYMENT_COLLISION');
  assert.deepEqual(drifted.details.problems.map((p) => p.reason), ['live_mismatch']);
  const extra = evaluateRebuild({ plan, environment: 'production', liveMemberHashes: { ...live, 'workflow-rpc.mjs': 'a'.repeat(64) }, candidateMemberHashes: { ...candidate, 'workflow-rpc.mjs': 'b'.repeat(64) }, liveInventory: {}, candidateInventory: {} });
  assert.equal(extra.ok, false);
  assert.equal(extra.code, 'SOURCE_RECONCILIATION_REQUIRED');
  assert.deepEqual(extra.details.problems.map((p) => p.reason), ['unlisted_change']);
});
test('the production history keeps the eleventh section (inspect 45664834020, apply 45672485106): the endorsement request email wording rebuild (1 changed, 0 added, 0 removed), the candidate staging applied and verified', () => {
  const raw = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/lambda-rebuild-plan.json'), 'utf8'));
  // The twelfth section (inspect 47207508363, the invoice resend and the push sender) moved the eleventh into history[10]
  // verbatim.
  const production = raw.environments.production.history[10];
  // The staging eleventh section is history[10] since the twelfth (inspect 47203539094, the invoice resend and the push sender).
  const staging = raw.environments.staging.history[10];
  const tenth = raw.environments.production.history[9];
  // Applied 2026-11-25 (run 45672485106) on the owner's "DEPLOY FULL API PACKAGE TO PRODUCTION", from the staging
  // reference the section names.
  assert.equal(production.status, 'applied');
  assert.equal(production.applied.run_id, '45672485106');
  assert.equal(production.applied.run_url, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/45672485106');
  assert.equal(production.applied.main_commit, 'c9fac5015341f5f110a7f3db9453545028769ce4');
  assert.equal(production.applied.approval_phrase, 'DEPLOY FULL API PACKAGE TO PRODUCTION');
  assert.equal(production.applied.staging_acceptance, production.inspect.staging_acceptance);
  assert.equal(production.applied.code_sha256_before, production.inspect.live_code_sha256);
  assert.equal(production.applied.revision_id_before, production.inspect.live_revision_id);
  assert.equal(production.applied.candidate_zip_sha256, production.inspect.candidate_zip_sha256);
  assert.equal(production.applied.code_sha256_after, 'SCTaeQ8sLpsMRXTc6NkswBu30/Zg8aiIyvJjxmcIC/Y=');
  assert.equal(production.applied.revision_id_after, '1a13d5a7-c07a-4429-a796-832c0afdd849');
  assert.equal(production.applied.applied_at, '2026-11-25T18:11:38.071Z');
  assert.equal(production.applied.state, 'VERIFIED');
  assert.deepEqual(production.applied.smoke, ['/health', '/db-health']);
  // Production now runs the package staging runs.
  assert.equal(production.applied.code_sha256_after, staging.applied.code_sha256_after);
  for (const evidence of ['#2084', 'github-production-rebuild-45672485106', '423193107746257ad05e88825eb4d4fea34860324e68fc5ba3ebcb6295d2a2ae', 'da82ff64-1326-4ed3-b326-ee546bf6b6d8', '2250a467ebdf07d8499ec0588998c29607a59bdb45d7fba174b96630dd5c8be9', '6791 members', '2026-11-25T18:15:35Z', 'Gmail', 'www.checksops.com', 'Not verified by this record']) {
    assert.ok(production.applied.notes.includes(evidence), evidence);
  }
  assert.equal(production.inspect.run_id, '45664834020');
  assert.equal(production.inspect.run_url, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/45664834020');
  assert.equal(production.inspect.main_commit, 'c773bd13fed877e7f8cd6da486272d2a45822326');
  assert.equal(production.inspect.live_code_sha256, 'N9/GF3IOU7lFPtxYHu8MrtA7mwn04NX4Ai6RaoIYGMI=');
  assert.equal(production.inspect.live_revision_id, '9ec432f2-5d07-4e7c-84d0-885ccc417517');
  assert.equal(production.inspect.candidate_zip_sha256, '4824da790f2c2e9b0c4574dce8d92cc01bb7d3f660f1a888caf263c667080bf6');
  assert.equal(production.inspect.live_member_count, 6791);
  assert.equal(production.inspect.candidate_member_count, 6791);
  assert.equal(production.inspect.same, 214);
  assert.equal(production.inspect.changed, 1);
  assert.equal(production.inspect.added, 0);
  assert.equal(production.inspect.removed, 0);
  assert.deepEqual(production.inspect.dependency_counts, { live: 54, candidate: 54 });
  // The candidate is the ZIP staging applied and verified, and the staging acceptance is that green apply run.
  assert.equal(staging.status, 'applied');
  assert.equal(staging.applied.state, 'VERIFIED');
  assert.equal(production.inspect.candidate_zip_sha256, staging.applied.candidate_zip_sha256);
  assert.equal(production.inspect.staging_acceptance, staging.applied.run_url);
  // Production starts from the tenth rebuild's own package, the package staging ran before its eleventh rebuild.
  assert.equal(production.inspect.live_code_sha256, staging.applied.code_sha256_before);
  assert.equal(tenth.inspect.run_id, '45630323564');
  assert.equal(tenth.applied.run_id, '45633410707');
  assert.equal(production.inspect.live_code_sha256, tenth.applied.code_sha256_after);
  assert.equal(production.inspect.live_revision_id, tenth.applied.revision_id_after);
  for (const evidence of ['#2082', 'Gmail spam', 'SPF, DKIM and DMARC', 'not an overlay member', '139384067306', '45664041653', '45633410707', 'sink mode', 'history[9]', 'BLOCKED', 'Not verified by this record']) {
    assert.ok(production.inspect.notes.includes(evidence), evidence);
  }
  const section = production;
  const plan = { environments: { production: { function_name: raw.environments.production.function_name, ...production } } };
  const CHANGED = ['email-templates.mjs'];
  assert.deepEqual(Object.keys(section.members), CHANGED);
  assert.deepEqual(section.added, {});
  assert.deepEqual(section.removed, {});
  assert.deepEqual(section.dependencies, { added: {}, removed: {}, changed: {} });
  // Same difference as staging's eleventh section; accepted is main's bytes.
  assert.deepEqual(section.members, staging.members);
  const apiRoot = path.join(REPO_ROOT, 'aws/functions/api');
  for (const name of CHANGED) {
    assert.equal(reviewEndorseBefore(name, sha256(fs.readFileSync(path.join(apiRoot, name)))), section.members[name].accepted_sha256, name);
    assert.equal(CHANGED_SINCE_SECOND_REBUILD[name], 'changed', name);
    assert.ok(OVERLAY_PLAN_CHANGES.has(name), name);
  }
  // The plan as committed makes the inspected live package READY, not BLOCKED; another live hash is a collision.
  const live = Object.fromEntries(CHANGED.map((name) => [name, section.members[name].live_sha256]));
  const candidate = Object.fromEntries(CHANGED.map((name) => [name, section.members[name].accepted_sha256]));
  const result = evaluateRebuild({ plan, environment: 'production', liveMemberHashes: live, candidateMemberHashes: candidate, liveInventory: {}, candidateInventory: {} });
  assert.equal(result.ok, true, result.message);
  assert.equal(result.details.state, 'READY');
  const drifted = evaluateRebuild({ plan, environment: 'production', liveMemberHashes: { ...live, 'email-templates.mjs': 'c'.repeat(64) }, candidateMemberHashes: candidate, liveInventory: {}, candidateInventory: {} });
  assert.equal(drifted.ok, false);
  assert.equal(drifted.code, 'DEPLOYMENT_COLLISION');
  assert.deepEqual(drifted.details.problems.map((p) => p.reason), ['live_mismatch']);
  const extra = evaluateRebuild({ plan, environment: 'production', liveMemberHashes: { ...live, 'workflow-rpc.mjs': 'a'.repeat(64) }, candidateMemberHashes: { ...candidate, 'workflow-rpc.mjs': 'b'.repeat(64) }, liveInventory: {}, candidateInventory: {} });
  assert.equal(extra.ok, false);
  assert.equal(extra.code, 'SOURCE_RECONCILIATION_REQUIRED');
  assert.deepEqual(extra.details.problems.map((p) => p.reason), ['unlisted_change']);
});
test('the production history keeps the twelfth section (inspect 47207508363, apply 47216240312): the invoice resend and push sender rebuild (2 changed, 2 added, 0 removed), the candidate staging applied and verified', () => {
  const raw = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/lambda-rebuild-plan.json'), 'utf8'));
  // The thirteenth section (inspect 47383818208, the SQL 177 API) moved the twelfth into history[11] verbatim.
  const production = raw.environments.production.history[11];
  // The staging twelfth section is history[11] since the thirteenth (inspect 47378869567, the SQL 177 API).
  const staging = raw.environments.staging.history[11];
  const eleventh = raw.environments.production.history[10];
  // Applied 2026-12-03 (run 47216240312) on the owner's "DEPLOY FULL API PACKAGE TO PRODUCTION", from the staging
  // reference the section names.
  assert.equal(production.status, 'applied');
  assert.equal(production.applied.run_id, '47216240312');
  assert.equal(production.applied.run_url, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/47216240312');
  assert.equal(production.applied.main_commit, 'f72ea6d540090d2fc086fa086136e14c65ae870f');
  assert.equal(production.applied.approval_phrase, 'DEPLOY FULL API PACKAGE TO PRODUCTION');
  assert.equal(production.applied.staging_acceptance, production.inspect.staging_acceptance);
  assert.equal(production.applied.code_sha256_before, production.inspect.live_code_sha256);
  assert.equal(production.applied.revision_id_before, production.inspect.live_revision_id);
  assert.equal(production.applied.candidate_zip_sha256, production.inspect.candidate_zip_sha256);
  assert.equal(production.applied.code_sha256_after, '03/lTkHhU/+qZw/MZEAsJPbaY3eZ9opOCPrT29/j5Zk=');
  assert.equal(production.applied.revision_id_after, 'c13731c0-8498-4698-8a7e-fa89ad9a1707');
  assert.equal(production.applied.applied_at, '2026-12-03T22:20:41.680Z');
  assert.equal(production.applied.state, 'VERIFIED');
  assert.deepEqual(production.applied.smoke, ['/health', '/db-health']);
  // A Lambda CodeSha256 is the base64 of the package's SHA-256: production runs the candidate ZIP, the package staging runs.
  assert.equal(Buffer.from(production.applied.code_sha256_after, 'base64').toString('hex'), production.applied.candidate_zip_sha256);
  assert.equal(production.applied.code_sha256_after, staging.applied.code_sha256_after);
  for (const evidence of ['#2166', 'github-production-rebuild-47216240312', '144646422436', '4c4c2437d0bd4dbd906f949b795dbe8d3caccdf2760ff00de511ec6fe836c2ae', '8756c3ae-c163-4788-991c-9fe9ced6f212', '2250a467ebdf07d8499ec0588998c29607a59bdb45d7fba174b96630dd5c8be9', 'sends nothing', 'no overlay row', 'Not verified by this record']) {
    assert.ok(production.applied.notes.includes(evidence), evidence);
  }
  assert.equal(production.inspect.run_id, '47207508363');
  assert.equal(production.inspect.run_url, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/47207508363');
  assert.equal(production.inspect.main_commit, '8b2c1bbd23296bfdb4ee13a5e2ce69b3bc41cebb');
  assert.equal(production.inspect.live_code_sha256, '9S6mD76dCS4s1BiLPgASekdiHA0SdiqJ3F96YCK7g/w=');
  assert.equal(production.inspect.live_revision_id, 'a23e0e32-04ef-4ef1-ac4a-d3b02a7a5448');
  assert.equal(production.inspect.candidate_zip_sha256, 'd37fe54e41e153ffaa670fcc64402c24f6da637799f68a4e08fad3dbdfe3e599');
  assert.equal(production.inspect.live_member_count, 6791);
  assert.equal(production.inspect.candidate_member_count, 6793);
  assert.equal(production.inspect.same, 213);
  assert.equal(production.inspect.changed, 2);
  assert.equal(production.inspect.added, 2);
  assert.equal(production.inspect.removed, 0);
  assert.deepEqual(production.inspect.dependency_counts, { live: 54, candidate: 54 });
  // The candidate is the ZIP staging applied and verified, and the staging acceptance is that green apply run.
  assert.equal(staging.status, 'applied');
  assert.equal(staging.applied.state, 'VERIFIED');
  assert.equal(production.inspect.candidate_zip_sha256, staging.applied.candidate_zip_sha256);
  assert.equal(production.inspect.staging_acceptance, staging.applied.run_url);
  // Production does not start from the eleventh rebuild's own package: guarded overlays changed it since (the last the SQL
  // 176 validator).
  assert.equal(eleventh.inspect.run_id, '45664834020');
  assert.equal(eleventh.applied.run_id, '45672485106');
  assert.notEqual(production.inspect.live_code_sha256, eleventh.applied.code_sha256_after);
  for (const evidence of ['Carry both', 'cfeb2ff47', '#2161', 'do_not_overlay', '144615649182', '47207215857', '#2163', 'AWS_PUSH_SENDER_ENABLED', 'checksops/production/apns', 'sends nothing', 'history[10]', 'BLOCKED', 'Planning only until applied', 'Not verified by this record']) {
    assert.ok(production.inspect.notes.includes(evidence), evidence);
  }
  const section = production;
  const plan = { environments: { production: { function_name: raw.environments.production.function_name, ...production } } };
  const CHANGED = ['index.mjs', 'invoice-provider.mjs'];
  const ADDED = ['apns.mjs', 'push-sender.mjs'];
  assert.deepEqual(Object.keys(section.members), CHANGED);
  assert.deepEqual(Object.keys(section.added), ADDED);
  assert.deepEqual(section.removed, {});
  assert.deepEqual(section.dependencies, { added: {}, removed: {}, changed: {} });
  // Accepted is main's bytes; live is what the inspect printed.
  const apiRoot = path.join(REPO_ROOT, 'aws/functions/api');
  const INSPECTED = {
    'index.mjs': ['2861d4335227ecb80e2717a6967cf9fc012d1fdde877d0c644daebaacfb7946b', '718b57eb8595d494060cc7d4b3fdca4b26fb717495a302746da67ad64aa5554b'],
    'invoice-provider.mjs': ['27ee5709505eace64dc9a47fbbeee1eab9050922a11cc5f8431172f8ddcabf6e', '083b286dc42d35cb312dba4f383bf28b608e9946a46ed60824c3934a92556d21'],
  };
  for (const [name, [live, accepted]] of Object.entries(INSPECTED)) {
    assert.equal(section.members[name].accepted_sha256, accepted, name);
    // (index.mjs moved on with the partner webhook sender route plan, 2026-12-09, planning only: read through it.)
    // (And through the Bedrock test route plan, 2026-12-14, newer still: bedrockRouteBefore.)
    // (And through the endorsement reminders route plan, 2026-12-14, newest: reminderRouteBefore.)
    assert.equal(partnerWebhookRouteBefore(name, bedrockRouteBefore(name, reminderRouteBefore(name, dryRunRouteBefore(name, sha256(fs.readFileSync(path.join(apiRoot, name))))))), accepted, name);
    assert.equal(section.members[name].live_sha256, live, name);
  }
  assert.equal(section.added['apns.mjs'], 'b7a0f9c46dadd05b8c106735509cb64af5fcb0ea5488ccc17522ebc8c3ee4aa8');
  assert.equal(section.added['push-sender.mjs'], '1a7ee5f403756d18ad0e36116ce4e7928d008e535bde2b4ff7c0648d2a4fc6ae');
  for (const name of ADDED) assert.equal(sha256(fs.readFileSync(path.join(apiRoot, name))), section.added[name], name);
  // index.mjs live is what the tenth production section put live; the push sender changed it since.
  assert.equal(section.members['index.mjs'].live_sha256, raw.environments.production.history[9].members['index.mjs'].accepted_sha256);
  assert.ok(CHANGED_SINCE_TENTH_SECTION.has('index.mjs'));
  // invoice-provider.mjs live is the bytes staging also had before its twelfth rebuild.
  assert.deepEqual(section.members['invoice-provider.mjs'], staging.members['invoice-provider.mjs']);
  // None is a production overlay member: index.mjs is never overlaid, and the others are not rows of the plan.
  const overlayPlan = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/production-api-overlay-plan.json'), 'utf8'));
  assert.ok(overlayPlan.do_not_overlay.includes('index.mjs'));
  for (const name of [...CHANGED, ...ADDED]) {
    assert.equal(overlayPlan.members[name], undefined, name);
    assert.equal(overlayPlan.order.includes(name), false, name);
  }
  // The plan as committed makes the inspected live package READY; other live bytes and an unlisted member refuse.
  const live = Object.fromEntries(CHANGED.map((name) => [name, section.members[name].live_sha256]));
  const candidate = {
    ...Object.fromEntries(CHANGED.map((name) => [name, section.members[name].accepted_sha256])),
    ...section.added,
  };
  const result = evaluateRebuild({ plan, environment: 'production', liveMemberHashes: live, candidateMemberHashes: candidate, liveInventory: {}, candidateInventory: {} });
  assert.equal(result.ok, true, result.message);
  assert.equal(result.details.state, 'READY');
  const drifted = evaluateRebuild({ plan, environment: 'production', liveMemberHashes: { ...live, 'index.mjs': 'c'.repeat(64) }, candidateMemberHashes: candidate, liveInventory: {}, candidateInventory: {} });
  assert.equal(drifted.ok, false);
  assert.equal(drifted.code, 'DEPLOYMENT_COLLISION');
  assert.deepEqual(drifted.details.problems.map((p) => p.reason), ['live_mismatch']);
  const extra = evaluateRebuild({ plan, environment: 'production', liveMemberHashes: { ...live, 'workflow-rpc.mjs': 'a'.repeat(64) }, candidateMemberHashes: { ...candidate, 'workflow-rpc.mjs': 'b'.repeat(64) }, liveInventory: {}, candidateInventory: {} });
  assert.equal(extra.ok, false);
  assert.equal(extra.code, 'SOURCE_RECONCILIATION_REQUIRED');
  assert.deepEqual(extra.details.problems.map((p) => p.reason), ['unlisted_change']);
});

test('the production history keeps the thirteenth section (inspect 47383818208, apply 47387423274): the SQL 177 API rebuild (5 changed, 1 added, 0 removed), the candidate staging applied and verified', () => {
  const raw = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/lambda-rebuild-plan.json'), 'utf8'));
  // The fourteenth section (inspect 47455233898, the Check Alt business unit API) moved the thirteenth into history[12] verbatim.
  const production = raw.environments.production.history[12];
  // The staging thirteenth section is history[12] since the fourteenth (inspect 47448529898, the Check Alt business unit API).
  const staging = raw.environments.staging.history[12];
  const twelfth = raw.environments.production.history[11];
  // Applied 2026-12-04 (run 47387423274) on the owner's "DEPLOY FULL API PACKAGE TO PRODUCTION", from the staging
  // reference the section names.
  assert.equal(production.status, 'applied');
  assert.equal(production.history, undefined);
  assert.equal(production.applied.run_id, '47387423274');
  assert.equal(production.applied.run_url, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/47387423274');
  assert.equal(production.applied.main_commit, '495020e810cdb75d5c27c75d446987ed61bf7e23');
  assert.equal(production.applied.approval_phrase, 'DEPLOY FULL API PACKAGE TO PRODUCTION');
  assert.equal(production.applied.staging_acceptance, production.inspect.staging_acceptance);
  assert.equal(production.applied.code_sha256_before, production.inspect.live_code_sha256);
  assert.equal(production.applied.revision_id_before, production.inspect.live_revision_id);
  assert.equal(production.applied.candidate_zip_sha256, production.inspect.candidate_zip_sha256);
  assert.equal(production.applied.code_sha256_after, '3FzBEMWZfCYeGiOeqowog7cgMTSffp1118mjtGJDxm8=');
  assert.equal(production.applied.revision_id_after, '06cb6fc9-ddd8-4317-a7f8-2e2dbe777590');
  assert.equal(production.applied.applied_at, '2026-12-04T17:29:12.334Z');
  assert.equal(production.applied.state, 'VERIFIED');
  assert.deepEqual(production.applied.smoke, ['/health', '/db-health']);
  // A Lambda CodeSha256 is the base64 of the package's SHA-256: production runs the candidate ZIP, the package staging runs.
  assert.equal(Buffer.from(production.applied.code_sha256_after, 'base64').toString('hex'), production.applied.candidate_zip_sha256);
  assert.equal(production.applied.code_sha256_after, staging.applied.code_sha256_after);
  for (const evidence of ['#2185', 'github-production-rebuild-47387423274', '145231411936', '3b77af289a8112f693375725d1cc95f955b8e0e4d94d8c3e8f3937e55a59e011', '75244438-5ed0-4f02-b57e-8e561f00233a', '10e08acf7cd01c1a7ef54063a3118755308f9cfbecc6c2034f8fe21059d1cc19', 'ProductionApiRoleFieldEncryption', 'plan reconcile PR', 'Not verified by this record']) {
    assert.ok(production.applied.notes.includes(evidence), evidence);
  }
  assert.equal(production.function_name, 'checksops-production-prep-api');
  assert.equal(production.inspect.run_id, '47383818208');
  assert.equal(production.inspect.run_url, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/47383818208');
  assert.equal(production.inspect.main_commit, '3b3671caa8b8829144e85c97ecddbe16dec0ca43');
  assert.equal(production.inspect.live_code_sha256, '03/lTkHhU/+qZw/MZEAsJPbaY3eZ9opOCPrT29/j5Zk=');
  assert.equal(production.inspect.live_revision_id, '76fd8805-c516-4323-9e91-9209b4abafd5');
  assert.equal(production.inspect.candidate_zip_sha256, 'dc5cc110c5997c261e1a239eaa8c2883b72031349f7e9d75d7c9a3b46243c66f');
  assert.equal(production.inspect.live_member_count, 6793);
  assert.equal(production.inspect.candidate_member_count, 6794);
  assert.equal(production.inspect.same, 212);
  assert.equal(production.inspect.changed, 5);
  assert.equal(production.inspect.added, 1);
  assert.equal(production.inspect.removed, 0);
  assert.deepEqual(production.inspect.dependency_counts, { live: 54, candidate: 54 });
  // The candidate is the ZIP staging applied and verified, and the staging acceptance is that green apply run.
  assert.equal(staging.status, 'applied');
  assert.equal(staging.applied.state, 'VERIFIED');
  assert.equal(production.inspect.candidate_zip_sha256, staging.applied.candidate_zip_sha256);
  assert.equal(production.inspect.staging_acceptance, staging.applied.run_url);
  // Production runs the twelfth apply's code; only a guarded configuration change moved its RevisionId since.
  assert.equal(twelfth.applied.run_id, '47216240312');
  assert.equal(production.inspect.live_code_sha256, twelfth.applied.code_sha256_after);
  assert.notEqual(production.inspect.live_revision_id, twelfth.applied.revision_id_after);
  for (const evidence of ['#2183', 'start the full-package API rebuild', '145218711940', '47383582753', '47245047934', 'AWS_PUSH_SENDER_ENABLED', '73a4d9068', '#2175', 'account_number_on_file false', 'KMS', 'Show for Check Alt form', 'history[11]', 'BLOCKED', 'Planning only until applied', 'Not verified by this record']) {
    assert.ok(production.inspect.notes.includes(evidence), evidence);
  }
  // The same six members, live and accepted bytes, as the staging section staging applied.
  const section = production;
  const plan = { environments: { production: { function_name: raw.environments.production.function_name, ...production } } };
  assert.deepEqual(section.members, staging.members);
  assert.deepEqual(section.added, staging.added);
  assert.deepEqual(section.removed, {});
  assert.deepEqual(section.dependencies, { added: {}, removed: {}, changed: {} });
  const apiRoot = path.join(REPO_ROOT, 'aws/functions/api');
  for (const [name, entry] of Object.entries(section.members)) {
    // (providers/catalog.mjs: the Check Alt business unit API plan, 2026-12-04, planning only, has since moved main on.)
    assert.equal(checkaltBuBefore(name, tenantFiKeyBefore(name, feePlanBefore(name, bankRemoveBefore(name, ownFiKeyBefore(name, sha256(fs.readFileSync(path.join(apiRoot, name)))))))), entry.accepted_sha256, name);
    assert.equal(SQL177_API.members[name].live_sha256, entry.live_sha256, name);
  }
  for (const [name, bytes] of Object.entries(section.added)) assert.equal(sha256(fs.readFileSync(path.join(apiRoot, name))), bytes, name);
  // The plan as committed makes the inspected live package READY; other live bytes and an unlisted member refuse.
  const CHANGED = Object.keys(section.members);
  const live = Object.fromEntries(CHANGED.map((name) => [name, section.members[name].live_sha256]));
  const candidate = { ...Object.fromEntries(CHANGED.map((name) => [name, section.members[name].accepted_sha256])), ...section.added };
  const result = evaluateRebuild({ plan, environment: 'production', liveMemberHashes: live, candidateMemberHashes: candidate, liveInventory: {}, candidateInventory: {} });
  assert.equal(result.ok, true, result.message);
  assert.equal(result.details.state, 'READY');
  const drifted = evaluateRebuild({ plan, environment: 'production', liveMemberHashes: { ...live, 'data.mjs': 'c'.repeat(64) }, candidateMemberHashes: candidate, liveInventory: {}, candidateInventory: {} });
  assert.equal(drifted.ok, false);
  assert.equal(drifted.code, 'DEPLOYMENT_COLLISION');
  assert.deepEqual(drifted.details.problems.map((p) => p.reason), ['live_mismatch']);
  const extra = evaluateRebuild({ plan, environment: 'production', liveMemberHashes: { ...live, 'workflow-rpc.mjs': 'a'.repeat(64) }, candidateMemberHashes: { ...candidate, 'workflow-rpc.mjs': 'b'.repeat(64) }, liveInventory: {}, candidateInventory: {} });
  assert.equal(extra.ok, false);
  assert.equal(extra.code, 'SOURCE_RECONCILIATION_REQUIRED');
  assert.deepEqual(extra.details.problems.map((p) => p.reason), ['unlisted_change']);
});


test('the production history keeps the fourteenth section (inspect 47455233898, apply 47457490843): the Check Alt business unit API rebuild (3 changed, 1 added, 0 removed), the candidate staging applied and verified', () => {
  const raw = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/lambda-rebuild-plan.json'), 'utf8'));
  // The fifteenth section (inspect 48584011141, the partner webhook rebuild) moved the fourteenth into history[13] verbatim.
  const production = raw.environments.production.history[13];
  // The staging fourteenth section is history[13] since the fifteenth (inspect 47650663042, the Check Alt tenant FI key API).
  const staging = raw.environments.staging.history[13];
  const thirteenth = raw.environments.production.history[12];
  // Applied 2026-12-05 (run 47457490843) on the owner's "DEPLOY FULL API PACKAGE TO PRODUCTION", from the staging
  // reference the section names.
  assert.equal(production.status, 'applied');
  assert.equal(production.history, undefined);
  assert.equal(production.applied.run_id, '47457490843');
  assert.equal(production.applied.run_url, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/47457490843');
  assert.equal(production.applied.main_commit, 'e9bd424320c3618c566cfdcd2311fd34a31a6a41');
  assert.equal(production.applied.approval_phrase, 'DEPLOY FULL API PACKAGE TO PRODUCTION');
  assert.equal(production.applied.staging_acceptance, production.inspect.staging_acceptance);
  assert.equal(production.applied.code_sha256_before, production.inspect.live_code_sha256);
  assert.equal(production.applied.revision_id_before, production.inspect.live_revision_id);
  assert.equal(production.applied.candidate_zip_sha256, production.inspect.candidate_zip_sha256);
  assert.equal(production.applied.code_sha256_after, 'V3vw4FDTyE6gkrl8jNuWzZgkPhZT1Ody6yMMcbByCG8=');
  assert.equal(production.applied.revision_id_after, '26314b76-8e92-4f78-a4ce-8d583592e3d6');
  assert.equal(production.applied.applied_at, '2026-12-05T00:53:02.761Z');
  assert.equal(production.applied.state, 'VERIFIED');
  assert.deepEqual(production.applied.smoke, ['/health', '/db-health']);
  // A Lambda CodeSha256 is the base64 of the package's SHA-256: production runs the candidate ZIP, the package staging runs.
  assert.equal(Buffer.from(production.applied.code_sha256_after, 'base64').toString('hex'), production.applied.candidate_zip_sha256);
  assert.equal(production.applied.code_sha256_after, staging.applied.code_sha256_after);
  for (const evidence of ['#2199', 'github-production-rebuild-47457490843', '145474530231', '4778b444a4941c4c5b7a1b76ed453634a88c630d01055d4181408455d388b113', '66c3be15-595e-4da3-8800-2655134c8b16', '10e08acf7cd01c1a7ef54063a3118755308f9cfbecc6c2034f8fe21059d1cc19', '#2197', 'plan reconcile PR', 'Not verified by this record']) {
    assert.ok(production.applied.notes.includes(evidence), evidence);
  }
  assert.equal(production.function_name, 'checksops-production-prep-api');
  assert.equal(production.inspect.run_id, '47455233898');
  assert.equal(production.inspect.run_url, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/47455233898');
  assert.equal(production.inspect.main_commit, 'd67fff0bd584fc0208eceef2019cb18582293b6b');
  assert.equal(production.inspect.live_code_sha256, '3FzBEMWZfCYeGiOeqowog7cgMTSffp1118mjtGJDxm8=');
  assert.equal(production.inspect.live_revision_id, '06cb6fc9-ddd8-4317-a7f8-2e2dbe777590');
  assert.equal(production.inspect.candidate_zip_sha256, '577bf0e050d3c84ea092b97c8cdb96cd98243e1653d4e772eb230c71b072086f');
  assert.equal(production.inspect.live_member_count, 6794);
  assert.equal(production.inspect.candidate_member_count, 6795);
  assert.equal(production.inspect.same, 215);
  assert.equal(production.inspect.changed, 3);
  assert.equal(production.inspect.added, 1);
  assert.equal(production.inspect.removed, 0);
  assert.deepEqual(production.inspect.dependency_counts, { live: 54, candidate: 54 });
  // The candidate is the ZIP staging applied and verified, and the staging acceptance is that green apply run.
  assert.equal(staging.status, 'applied');
  assert.equal(staging.applied.state, 'VERIFIED');
  assert.equal(production.inspect.candidate_zip_sha256, staging.applied.candidate_zip_sha256);
  assert.equal(production.inspect.staging_acceptance, staging.applied.run_url);
  // Production runs the thirteenth apply's package, unchanged since: its CodeSha256 and RevisionId.
  assert.equal(thirteenth.applied.run_id, '47387423274');
  assert.equal(production.inspect.live_code_sha256, thirteenth.applied.code_sha256_after);
  assert.equal(production.inspect.live_revision_id, thirteenth.applied.revision_id_after);
  for (const evidence of ['#2195', 'Under each individual tenant go to integrations and add areas for FI Key, busUnitID, busUnitName.', 'Proceed with api rebuild', '145466894091', '47454405694', '#2197', '9ebbc87f6', 'history[12]', 'BLOCKED', 'Planning only until applied', 'Not verified by this record']) {
    assert.ok(production.inspect.notes.includes(evidence), evidence);
  }
  // The same four members, live and accepted bytes, as the staging section staging applied, and the manifest's.
  const section = production;
  const plan = { environments: { production: { function_name: raw.environments.production.function_name, ...production } } };
  assert.deepEqual(section.members, staging.members);
  assert.deepEqual(section.added, staging.added);
  assert.deepEqual(section.removed, {});
  assert.deepEqual(section.dependencies, { added: {}, removed: {}, changed: {} });
  const apiRoot = path.join(REPO_ROOT, 'aws/functions/api');
  for (const [name, entry] of Object.entries(section.members)) {
    // (The Check Alt tenant FI key API plan, 2026-12-05, planning only, has since moved main on from these bytes.)
    assert.equal(tenantFiKeyBefore(name, feePlanBefore(name, bankRemoveBefore(name, ownFiKeyBefore(name, sha256(fs.readFileSync(path.join(apiRoot, name))))))), entry.accepted_sha256, name);
    assert.equal(CHECKALT_BU_API.members[name].accepted_sha256, entry.accepted_sha256, name);
    assert.equal(CHECKALT_BU_API.members[name].live_sha256, entry.live_sha256, name);
  }
  for (const [name, bytes] of Object.entries(section.added)) {
    assert.equal(sha256(fs.readFileSync(path.join(apiRoot, name))), bytes, name);
    assert.equal(CHECKALT_BU_API.members[name].accepted_sha256, bytes, name);
  }
  assert.equal(section.members['providers/catalog.mjs'].live_sha256, thirteenth.members['providers/catalog.mjs'].accepted_sha256);
  // The plan as committed makes the inspected live package READY; other live bytes and an unlisted member refuse.
  const CHANGED = Object.keys(section.members);
  const live = Object.fromEntries(CHANGED.map((name) => [name, section.members[name].live_sha256]));
  const candidate = { ...Object.fromEntries(CHANGED.map((name) => [name, section.members[name].accepted_sha256])), ...section.added };
  const result = evaluateRebuild({ plan, environment: 'production', liveMemberHashes: live, candidateMemberHashes: candidate, liveInventory: {}, candidateInventory: {} });
  assert.equal(result.ok, true, result.message);
  assert.equal(result.details.state, 'READY');
  const drifted = evaluateRebuild({ plan, environment: 'production', liveMemberHashes: { ...live, 'providers/production/checkalt-register.mjs': 'c'.repeat(64) }, candidateMemberHashes: candidate, liveInventory: {}, candidateInventory: {} });
  assert.equal(drifted.ok, false);
  assert.equal(drifted.code, 'DEPLOYMENT_COLLISION');
  assert.deepEqual(drifted.details.problems.map((p) => p.reason), ['live_mismatch']);
  const extra = evaluateRebuild({ plan, environment: 'production', liveMemberHashes: { ...live, 'workflow-rpc.mjs': 'a'.repeat(64) }, candidateMemberHashes: { ...candidate, 'workflow-rpc.mjs': 'b'.repeat(64) }, liveInventory: {}, candidateInventory: {} });
  assert.equal(extra.ok, false);
  assert.equal(extra.code, 'SOURCE_RECONCILIATION_REQUIRED');
  assert.deepEqual(extra.details.problems.map((p) => p.reason), ['unlisted_change']);
});
test('the production history keeps the fifteenth section (inspect 48584011141, apply 48590589163): the partner webhook rebuild (3 changed, 1 added, 0 removed), the candidate staging runs member for member', () => {
  const raw = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/lambda-rebuild-plan.json'), 'utf8'));
  // The sixteenth section (inspect 49693064485, the robot code rebuild) moved the fifteenth into history[14] verbatim.
  const production = raw.environments.production.history[14];
  // The sixteenth staging section is history[15] since the seventeenth (inspect 49187725360).
  const staging = raw.environments.staging.history[15];
  const fourteenth = raw.environments.production.history[13];
  // Applied 2026-12-10 (run 48590589163) on the owner's "DEPLOY FULL API PACKAGE TO PRODUCTION", from the staging
  // reference the section names.
  assert.equal(production.status, 'applied');
  assert.equal(production.applied.run_id, '48590589163');
  assert.equal(production.applied.run_url, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/48590589163');
  assert.equal(production.applied.main_commit, '6996a6f924045804af1c1b016baa0325298bbe82');
  assert.equal(production.applied.approval_phrase, 'DEPLOY FULL API PACKAGE TO PRODUCTION');
  assert.equal(production.applied.staging_acceptance, production.inspect.staging_acceptance);
  assert.equal(production.applied.code_sha256_before, production.inspect.live_code_sha256);
  assert.equal(production.applied.revision_id_before, production.inspect.live_revision_id);
  assert.equal(production.applied.candidate_zip_sha256, production.inspect.candidate_zip_sha256);
  assert.equal(production.applied.code_sha256_after, '2Xaxxhjo94iFwXjrTOShRyhM27aB1pp6xjhTI6rEeNk=');
  assert.equal(production.applied.revision_id_after, '0bb2bf47-d7c7-4afd-9160-9ee2bd9338a5');
  assert.equal(production.applied.applied_at, '2026-12-10T16:16:43.404Z');
  assert.equal(production.applied.state, 'VERIFIED');
  assert.deepEqual(production.applied.smoke, ['/health', '/db-health']);
  // A Lambda CodeSha256 is the base64 of the package's SHA-256: production runs the candidate ZIP.
  assert.equal(Buffer.from(production.applied.code_sha256_after, 'base64').toString('hex'), production.applied.candidate_zip_sha256);
  for (const evidence of ['#2330', '48587532903', '149309082508', 'github-production-rebuild-48590589163', '363e18a0cce5951ee57a1a32513bed8767a9e0912af15961ddd8f37110e3fb46', '23602d68-6896-4f98-bd35-3f389fba6d4c', '10e08acf7cd01c1a7ef54063a3118755308f9cfbecc6c2034f8fe21059d1cc19', 'plan reconcile PR', 'The sender stays off', 'Not verified by this record']) {
    assert.ok(production.applied.notes.includes(evidence), evidence);
  }
  assert.equal(production.history, undefined);
  assert.equal(raw.environments.production.history.length, 25);
  assert.equal(fourteenth.status, 'applied');
  assert.equal(fourteenth.applied.run_id, '47457490843');
  assert.equal(production.function_name, 'checksops-production-prep-api');
  assert.equal(production.inspect.run_id, '48584011141');
  assert.equal(production.inspect.run_url, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/48584011141');
  assert.equal(production.inspect.main_commit, 'dc916b409ac9f6d1472b3c81805623542eacbc7b');
  assert.equal(production.inspect.live_code_sha256, 'Z5cDcYv1QqQSnwO/E/a0w9jv8WAPhLm/zfN5nUTDG58=');
  assert.equal(production.inspect.live_revision_id, '5d8341dc-fe9f-4fe2-b193-c1b166c86f60');
  assert.equal(production.inspect.candidate_zip_sha256, 'd976b1c618e8f78885c178eb4ce4a147284cdbb681d69a7ac6385323aac478d9');
  assert.equal(production.inspect.live_member_count, 6799);
  assert.equal(production.inspect.candidate_member_count, 6800);
  assert.equal(production.inspect.same, 220);
  assert.equal(production.inspect.changed, 3);
  assert.equal(production.inspect.added, 1);
  assert.equal(production.inspect.removed, 0);
  assert.deepEqual(production.inspect.dependency_counts, { live: 54, candidate: 54 });
  // Production moved on from the fourteenth apply's package through other runs: the inspect read another CodeSha256.
  assert.notEqual(production.inspect.live_code_sha256, fourteenth.applied.code_sha256_after);
  // Staging was not rebuilt to this ZIP in one step (its sixteenth rebuild applied another ZIP and an overlay followed), so
  // the staging acceptance is the read-only staging inspect that read ALREADY_ACCEPTED for this same candidate, not an apply.
  assert.equal(production.inspect.staging_acceptance, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/48584006073');
  assert.match(production.inspect.staging_acceptance, /^https:\/\/github\.com\/michaelcarletta-cmd\/ChecksOps\/actions\/runs\/\d+$/);
  assert.equal(staging.status, 'applied');
  assert.notEqual(production.inspect.candidate_zip_sha256, staging.applied.candidate_zip_sha256);
  assert.notEqual(production.inspect.staging_acceptance, staging.applied.run_url);
  for (const evidence of ['#2311', '#2313', '#2328', '#2265', 'Rebuild the production API package', 'Requests are there', '48578543922', '149285247922', 'dc916b4', 'BLOCKED', 'listed_member_drifted', '48584006073', '149285228399', 'ALREADY_ACCEPTED', '48569177938', 'partner_webhook_sender_disabled', 'DEPLOY FULL API PACKAGE TO PRODUCTION', 'history[13]', 'Planning only until applied', 'Not verified by this record']) {
    assert.ok(production.inspect.notes.includes(evidence), evidence);
  }
  const section = production;
  const plan = { environments: { production: { function_name: raw.environments.production.function_name, ...production } } };
  assert.deepEqual(Object.keys(section.members).sort(), ['db-readonly-validate.mjs', 'index.mjs', 'partner-connections.mjs']);
  assert.deepEqual(Object.keys(section.added), ['partner-webhook-sender.mjs']);
  assert.deepEqual(section.removed, {});
  assert.deepEqual(section.dependencies, { added: {}, removed: {}, changed: {} });
  // Every accepted hash is the bytes on main; every live hash is the bytes before the plan that changed the file.
  const apiRoot = path.join(REPO_ROOT, 'aws/functions/api');
  // (index.mjs moved on with the Bedrock test route plan, 2026-12-14, planning only: onMain reads through it.)
  // (And through the endorsement reminders route plan, 2026-12-14, newer still.)
  // (db-readonly-validate.mjs moved on with the SQL 195 validator plan, 2026-12-15, planning only: read through it too.)
  // (db-readonly-validate.mjs moved on again with the SQL 204 validator plan, 2026-12-20, planning only. validatorSql195Before
  // reads every newer layer back first, the SQL 204 one included; the route read-backs, which also read the newer layers back,
  // are for index.mjs, so the validator is read back once, through validatorSql195Before alone.)
  const onMain = (name) => {
    const bytes = sha256(fs.readFileSync(path.join(apiRoot, name)));
    if (name === 'db-readonly-validate.mjs') return validatorSql195Before(name, bytes);
    return bedrockRouteBefore(name, reminderRouteBefore(name, dryRunRouteBefore(name, validatorSql195Before(name, bytes))));
  };
  for (const [name, entry] of Object.entries(section.members)) {
    assert.equal(entry.accepted_sha256, onMain(name), name);
    assert.notEqual(entry.live_sha256, entry.accepted_sha256, name);
  }
  for (const [name, bytes] of Object.entries(section.added)) assert.equal(bytes, onMain(name), name);
  // index.mjs and the sender: the same bytes the sixteenth staging section applied and verified.
  assert.deepEqual(section.members['index.mjs'], staging.members['index.mjs']);
  assert.deepEqual(section.added, staging.added);
  assert.equal(section.members['index.mjs'].live_sha256, partnerWebhookRouteBefore('index.mjs', onMain('index.mjs')));
  assert.equal(section.members['index.mjs'].live_sha256, raw.environments.production.history[11].members['index.mjs'].accepted_sha256);
  // The DB validator: from the bytes before the SQL 187 trigger plan (#2265) to main's.
  assert.equal(section.members['db-readonly-validate.mjs'].live_sha256, validatorSql187Before('db-readonly-validate.mjs', onMain('db-readonly-validate.mjs')));
  // partner-connections.mjs: the production overlay plan's REPLACE row for the webhook screen names the same two hashes.
  const overlay = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/production-api-overlay-plan.json'), 'utf8'));
  for (const name of ['partner-connections.mjs', 'db-readonly-validate.mjs']) {
    // (db-readonly-validate.mjs: read before the SQL 195 validator plan, 2026-12-15, which moved its row on from these bytes.)
    const overlayRow = validatorSql195RowPre(overlay.members[name]);
    assert.equal(overlayRow.operation, 'replace', name);
    assert.equal(overlayRow.expected_live_sha256, section.members[name].live_sha256, name);
    assert.equal(overlayRow.accepted_sha256, section.members[name].accepted_sha256, name);
  }
  // The three members the fourteenth section listed are not listed: the inspect read their live bytes as the candidate's.
  for (const name of Object.keys(fourteenth.members)) assert.equal(section.members[name], undefined, name);
  // The plan as committed makes the inspected live package READY; other live bytes and an unlisted member refuse.
  const CHANGED = Object.keys(section.members);
  const live = Object.fromEntries(CHANGED.map((name) => [name, section.members[name].live_sha256]));
  const candidate = { ...Object.fromEntries(CHANGED.map((name) => [name, section.members[name].accepted_sha256])), ...section.added };
  const result = evaluateRebuild({ plan, environment: 'production', liveMemberHashes: live, candidateMemberHashes: candidate, liveInventory: {}, candidateInventory: {} });
  assert.equal(result.ok, true, result.message);
  assert.equal(result.details.state, 'READY');
  const drifted = evaluateRebuild({ plan, environment: 'production', liveMemberHashes: { ...live, 'partner-connections.mjs': 'c'.repeat(64) }, candidateMemberHashes: candidate, liveInventory: {}, candidateInventory: {} });
  assert.equal(drifted.ok, false);
  assert.equal(drifted.code, 'DEPLOYMENT_COLLISION');
  assert.deepEqual(drifted.details.problems.map((p) => p.reason), ['live_mismatch']);
  const extra = evaluateRebuild({ plan, environment: 'production', liveMemberHashes: { ...live, 'workflow-rpc.mjs': 'a'.repeat(64) }, candidateMemberHashes: { ...candidate, 'workflow-rpc.mjs': 'b'.repeat(64) }, liveInventory: {}, candidateInventory: {} });
  assert.equal(extra.ok, false);
  assert.equal(extra.code, 'SOURCE_RECONCILIATION_REQUIRED');
  assert.deepEqual(extra.details.problems.map((p) => p.reason), ['unlisted_change']);
});
test('the production history keeps the sixteenth section (inspect 49693064485, apply 49696437587): the robot code rebuild (13 changed, 7 added, 0 removed, no dependency change), the candidate the staging apply 49692899801 verified', () => {
  const raw = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/lambda-rebuild-plan.json'), 'utf8'));
  // The seventeenth section (inspect 49846575163, the endorsement stamp grows the box rebuild) moved the sixteenth into
  // history[15] verbatim.
  const production = raw.environments.production.history[15];
  const fifteenth = raw.environments.production.history[14];
  // Applied 2026-12-16 (run 49696437587, job 153082757844) on the owner's "DEPLOY FULL API PACKAGE TO PRODUCTION", from the
  // staging reference the section names.
  assertSixteenthProductionApplied(raw);
  assert.equal(production.applied.run_url, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/49696437587');
  assert.equal(production.applied.main_commit, '88af2946a6a8ca74e005f0147d2db37a9036fd74');
  assert.equal(production.applied.approval_phrase, 'DEPLOY FULL API PACKAGE TO PRODUCTION');
  assert.equal(production.applied.staging_acceptance, production.inspect.staging_acceptance);
  assert.equal(production.applied.code_sha256_before, production.inspect.live_code_sha256);
  assert.equal(production.applied.revision_id_before, production.inspect.live_revision_id);
  assert.equal(production.applied.candidate_zip_sha256, production.inspect.candidate_zip_sha256);
  assert.equal(production.applied.code_sha256_after, 'eeAS+XMVdr6ac04qEvvKa5Njhkgcug5boFxdhYRGYHo=');
  // The after read and the verify step's RevisionId, not the in-progress one the update returned (80f0bd5a...).
  assert.equal(production.applied.revision_id_after, '890b9f97-59c2-4489-9cbf-2e4a0103fba8');
  assert.equal(production.applied.applied_at, '2026-12-16T01:52:20.262Z');
  assert.equal(production.applied.state, 'VERIFIED');
  // The workflow smokes /health and /db-health only; the operator's read of /db-readonly-validate is in the notes.
  assert.deepEqual(production.applied.smoke, ['/health', '/db-health']);
  // A Lambda CodeSha256 is the base64 of the package's SHA-256: production runs the candidate ZIP.
  assert.equal(Buffer.from(production.applied.code_sha256_after, 'base64').toString('hex'), production.applied.candidate_zip_sha256);
  for (const evidence of ['#2468', '88af2946', '34f54615', '153082757844', 'github-production-rebuild-49696437587', 'ead9cf3b7ac6aeadbdaada3dbeb6fa1bc4418156ec5c08c576b5c9e462ab7731', '80f0bd5a-7afa-488a-b7c8-28d8435a1695', 'e074e3756b20185305869da2d54a5f20d117ffb5b9117cccc19cf67922987263', 'same 55 variable names', '6807 members', 'answered 200 ok for /health and /db-health', 'Read by the operator after the apply, not a workflow smoke', 'SQL 196 (check auto payouts) is NOT applied in production', 'AWS_ENDORSEMENT_AUTO_ADVANCE is among the 55 names', 'plan reconcile PR', 'Not verified by this record']) {
    assert.ok(production.applied.notes.includes(evidence), evidence);
  }
  assert.equal(production.history, undefined);
  assert.equal(raw.environments.production.history.length, 25);
  assert.equal(fifteenth.status, 'applied');
  assert.equal(fifteenth.applied.run_id, '48590589163');
  assert.equal(production.function_name, 'checksops-production-prep-api');
  assert.equal(production.inspect.run_url, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/49693064485');
  assert.equal(production.inspect.main_commit, 'c02cfabbb6e0a3a84e4fc44370636ccb1aa9513f');
  assert.equal(production.inspect.live_code_sha256, '+aqo6wbzd7fk/yHwkHgDKR+oqApYawAZ44uhiegk3Zc=');
  assert.equal(production.inspect.live_revision_id, '6300f728-d03a-42bd-a796-d36294ea165e');
  assert.equal(production.inspect.candidate_zip_sha256, '79e012f9731576be9a734e2a12fbca6b936386481cba0e5ba05c5d858446607a');
  assert.equal(production.inspect.live_member_count, 6800);
  assert.equal(production.inspect.candidate_member_count, 6807);
  assert.equal(production.inspect.same, 211);
  assert.equal(production.inspect.changed, 13);
  assert.equal(production.inspect.added, 7);
  assert.equal(production.inspect.removed, 0);
  assert.deepEqual(production.inspect.dependency_counts, { live: 54, candidate: 54 });
  // Production moved on from the fifteenth apply's package through recorded overlay runs: the inspect read the CodeSha256
  // and RevisionId the last of them (run 49350596347, checkalt-register.mjs) recorded after its apply.
  assert.notEqual(production.inspect.live_code_sha256, fifteenth.applied.code_sha256_after);
  const verifyOwnFiKey = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'aws/tests/fixtures/production-checkalt-verify-own-fi-key-applied-manifest-2026-12-14.json'), 'utf8'));
  assert.ok(verifyOwnFiKey.notes.includes(`production apply run 49350596347`));
  assert.ok(verifyOwnFiKey.notes.includes(`after CodeSha256 ${production.inspect.live_code_sha256} RevisionId ${production.inspect.live_revision_id}`));
  // The staging acceptance is the staging apply run that uploaded and verified this same candidate ZIP.
  assert.equal(production.inspect.staging_acceptance, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/49692899801');
  assert.match(production.inspect.staging_acceptance, /^https:\/\/github\.com\/michaelcarletta-cmd\/ChecksOps\/actions\/runs\/\d+$/);
  for (const evidence of ['#2390', '#2402', '#2408', '#2414', '#2421', '#2430', '#2432', '#2436', '#2439', '#2446', '#2452', '#2466', '#2374', '#2343', '#2357', '#2464',
    'Then start uploading the robot code to production', 'Leave out bedrock AI', 'Yes, take Bedrock off main and save it on a branch', 'DEPLOY FULL API PACKAGE TO STAGING',
    '153071421022', 'c02cfabbb', 'BLOCKED', 'unlisted_change', 'unlisted_add', 'DEPLOYMENT_COLLISION live_mismatch', 'dc916b4', '48638121088', '48877404127', '49350596347', '48606344958',
    '153070848852', '8C9LpSkU', 'eeAS+XMV', '/db-readonly-validate', 'SQL 196 (check auto payouts) is NOT applied in production', 'AWS_AUTO_PAYOUT_ENABLED', 'check_auto_payout_not_ready',
    'DEPLOY FULL API PACKAGE TO PRODUCTION', 'history[14]', 'plan reconcile PR', 'Planning only until applied', 'Not verified by this record']) {
    assert.ok(production.inspect.notes.includes(evidence), evidence);
  }
  const section = production;
  const plan = { environments: { production: { function_name: raw.environments.production.function_name, ...production } } };
  const CHANGED = ['app-services.mjs', 'auth-financial-totp.mjs', 'check-endorsement.mjs', 'db-readonly-validate.mjs', 'email-templates.mjs', 'endorsement-composite.mjs', 'index.mjs', 'providers/parity/checkalt-functions.mjs', 'providers/production/checkalt-authz.mjs', 'providers/production/checkalt-submit.mjs', 'providers/production/moov-send.mjs', 'write-allowlist.mjs', 'write-check-workflow.mjs'];
  const ADDED = ['auto-deposit-dry-run.mjs', 'auto-deposit-optin.mjs', 'auto-deposit.mjs', 'auto-payout-dry-run.mjs', 'auto-payout.mjs', 'check-auto-payout.mjs', 'endorsement-reminder-sender.mjs'];
  assert.deepEqual(Object.keys(section.members).sort(), CHANGED);
  assert.deepEqual(Object.keys(section.added).sort(), ADDED);
  assert.deepEqual(section.removed, {});
  assert.deepEqual(section.dependencies, { added: {}, removed: {}, changed: {} });
  // The Bedrock helper is not in this package (#2466 took it off main before the inspect).
  for (const name of [...CHANGED, ...ADDED]) assert.doesNotMatch(name, /bedrock/i);
  assert.ok(!fs.existsSync(path.join(REPO_ROOT, 'aws/functions/api/bedrock-test.mjs')));
  assert.doesNotMatch(fs.readFileSync(path.join(REPO_ROOT, 'aws/functions/api/package.json'), 'utf8'), /bedrock/i);
  // Every accepted hash is the bytes on main (assertSixteenthProductionApplied); every live hash differs from it.
  for (const name of CHANGED) assert.notEqual(section.members[name].live_sha256, section.members[name].accepted_sha256, name);
  // The two DEPLOYMENT_COLLISION rows: the live bytes are the fifteenth section's accepted bytes, which its apply put live.
  for (const name of ['index.mjs', 'db-readonly-validate.mjs']) {
    assert.equal(section.members[name].live_sha256, fifteenth.members[name].accepted_sha256, name);
    assert.notEqual(section.members[name].live_sha256, fifteenth.members[name].live_sha256, name);
    assert.ok(production.inspect.notes.includes(`${name} (live ${section.members[name].live_sha256.slice(0, 8)}..., listed ${fifteenth.members[name].live_sha256.slice(0, 8)}...)`), name);
  }
  // The fifteenth section's other two files are among the same: not listed.
  for (const name of ['partner-connections.mjs', 'partner-webhook-sender.mjs']) {
    assert.equal(section.members[name], undefined, name);
    assert.equal(section.added[name], undefined, name);
  }
  // write-check-workflow.mjs and checkalt-submit.mjs: the bytes the recorded production overlay applies put live.
  for (const [name, fixture] of [['write-check-workflow.mjs', 'production-loss-draft-mortgage-company-link-uuid-applied-manifest-2026-12-10.json'], ['providers/production/checkalt-submit.mjs', 'production-checkalt-require-own-fi-key-applied-manifest-2026-12-11.json']]) {
    const applied = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'aws/tests/fixtures', fixture), 'utf8'));
    assert.equal(applied.members[name].accepted_sha256, section.members[name].live_sha256, name);
    assert.equal(applied.members[name].live_sha256, section.members[name].live_sha256, name);
    assert.ok(production.inspect.notes.includes(fixture.replace(/\.json$/, '')), name);
  }
  // The production overlay plan's planned rows name the same bytes: eleven REPLACE rows from these live bytes to main's,
  // two ADD rows with main's bytes. email-templates.mjs and index.mjs are not overlay members (index.mjs is never overlaid).
  // (Since the overlay plan's record of this apply, 2026-12-16, the REPLACE rows expect main's bytes and name the applied
  // record; rebuild16RecordRowPre reads each back to its planned row.)
  const overlay = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/production-api-overlay-plan.json'), 'utf8'));
  for (const name of CHANGED.filter((name) => !['email-templates.mjs', 'index.mjs'].includes(name))) {
    const planned = rebuild16RecordRowPre(overlay.members[name]);
    assert.equal(planned.operation, 'replace', name);
    assert.equal(planned.expected_live_sha256, section.members[name].live_sha256, name);
    assert.equal(planned.accepted_sha256, section.members[name].accepted_sha256, name);
    // (The row as the record left it, read before the endorsement stamp grows the box plan, 2026-12-16, planning only,
    // which moved endorsement-composite.mjs on: stampGrowRowPre.)
    const recorded = stampGrowRowPre(overlay.members[name]);
    assert.equal(recorded.manifest, REBUILD16_APPLIED_MANIFEST, name);
    assert.equal(recorded.expected_live_sha256, section.members[name].accepted_sha256, name);
    assert.deepEqual(REBUILD16_APPLIED.members[name], { live_sha256: section.members[name].accepted_sha256, accepted_sha256: section.members[name].accepted_sha256, operation: 'replace', previous_manifest: planned.manifest }, name);
  }
  for (const name of ['auto-deposit-optin.mjs', 'check-auto-payout.mjs']) {
    assert.equal(overlay.members[name].operation, 'add', name);
    assert.equal(overlay.members[name].accepted_sha256, section.added[name], name);
    // (The ADD rows keep their planning rows; the applied record lists them.)
    assert.equal(overlay.members[name].expected_live_sha256, null, name);
    assert.deepEqual(REBUILD16_APPLIED.members[name], { live_sha256: section.added[name], accepted_sha256: section.added[name], operation: 'add', previous_manifest: overlay.members[name].manifest }, name);
  }
  for (const name of ['email-templates.mjs', 'index.mjs', 'auto-deposit-dry-run.mjs', 'auto-deposit.mjs', 'auto-payout-dry-run.mjs', 'auto-payout.mjs', 'endorsement-reminder-sender.mjs']) assert.equal(overlay.members[name], undefined, name);
  assert.ok(overlay.do_not_overlay.includes('index.mjs'));
  // SQL prerequisites as the notes give them: 193, 194 and 195 carry a production applied record, 196 did not when
  // inspect run 49693064485 read production (2026-12-16). SQL 196's pin moves on through its own guarded steps (pin,
  // apply, record), so its row is held only to that moment: no applied record dated before the inspect.
  for (const [pin, applied] of [['sql193-endorsement-daily-reminders', '2026-12-14'], ['sql194-review-fees-link-days-email-message', '2026-12-14'], ['sql195-tenant-auto-deposit-optin', '2026-12-15']]) {
    const row = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, `ops/deployment-guard/${pin}-production-apply.json`), 'utf8'));
    assert.equal(row.execute, false, pin);
    assert.equal(row.applied?.date ?? null, applied, pin);
  }
  {
    const row = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/sql196-check-auto-payouts-production-apply.json'), 'utf8'));
    const appliedDate = row.applied?.date ?? null;
    assert.ok(appliedDate === null || appliedDate >= '2026-12-16', `sql196 applied ${appliedDate}`);
  }
  // The switches the notes name are the ones the code reads, and production's configuration plan had never set them
  // when this rebuild was applied: the ten production config sections up to then (since kept as history[0..9]; the
  // production practice-run flags plan, inspect 49789450235, is the first to list two of them, after the rebuild).
  const apiRoot = path.join(REPO_ROOT, 'aws/functions/api');
  const config = JSON.stringify(JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/lambda-config-plan.json'), 'utf8')).environments.production.history.slice(0, 10));
  for (const [file, key] of [['auto-deposit.mjs', 'AWS_AUTO_DEPOSIT_ENABLED'], ['auto-deposit-dry-run.mjs', 'AWS_AUTO_DEPOSIT_DRY_RUN_ENABLED'], ['auto-payout.mjs', 'AWS_AUTO_PAYOUT_ENABLED'], ['auto-payout-dry-run.mjs', 'AWS_AUTO_PAYOUT_DRY_RUN_ENABLED'], ['endorsement-reminder-sender.mjs', 'AWS_ENDORSEMENT_REMINDERS_ENABLED'], ['endorsement-parity.mjs', 'AWS_ENDORSEMENT_AUTO_ADVANCE']]) {
    assert.ok(fs.readFileSync(path.join(apiRoot, file), 'utf8').includes(`process.env.${key}`), key);
    assert.ok(!config.includes(key), key);
    assert.ok(production.inspect.notes.includes(key), key);
  }
  assert.ok(fs.readFileSync(path.join(apiRoot, 'check-auto-payout.mjs'), 'utf8').includes("'check_auto_payout_not_ready'"));
  // The plan as committed makes the inspected live package READY; other live bytes and an unlisted member refuse.
  const live = Object.fromEntries(CHANGED.map((name) => [name, section.members[name].live_sha256]));
  const candidate = { ...Object.fromEntries(CHANGED.map((name) => [name, section.members[name].accepted_sha256])), ...section.added };
  const result = evaluateRebuild({ plan, environment: 'production', liveMemberHashes: live, candidateMemberHashes: candidate, liveInventory: {}, candidateInventory: {} });
  assert.equal(result.ok, true, result.message);
  assert.equal(result.details.state, 'READY');
  // The live bytes the fifteenth section listed for index.mjs are a collision now, as the inspect read the reverse.
  const stale = evaluateRebuild({ plan, environment: 'production', liveMemberHashes: { ...live, 'index.mjs': fifteenth.members['index.mjs'].live_sha256 }, candidateMemberHashes: candidate, liveInventory: {}, candidateInventory: {} });
  assert.equal(stale.ok, false);
  assert.equal(stale.code, 'DEPLOYMENT_COLLISION');
  assert.deepEqual(stale.details.problems.map((p) => p.reason), ['live_mismatch']);
  const extra = evaluateRebuild({ plan, environment: 'production', liveMemberHashes: { ...live, 'workflow-rpc.mjs': 'a'.repeat(64) }, candidateMemberHashes: { ...candidate, 'workflow-rpc.mjs': 'b'.repeat(64) }, liveInventory: {}, candidateInventory: {} });
  assert.equal(extra.ok, false);
  assert.equal(extra.code, 'SOURCE_RECONCILIATION_REQUIRED');
  assert.deepEqual(extra.details.problems.map((p) => p.reason), ['unlisted_change']);
});
test('the production history keeps the seventeenth section (inspect 49846575163, apply 49855695519): the endorsement stamp grows the box rebuild (1 changed, 0 added, 0 removed, no dependency change), the candidate the staging apply 49846230950 verified', () => {
  const raw = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/lambda-rebuild-plan.json'), 'utf8'));
  // The eighteenth section (inspect 49966420626, the invoice branded link rebuild) moved the seventeenth into history[16]
  // verbatim.
  const production = raw.environments.production.history[16];
  const sixteenth = raw.environments.production.history[15];
  const plan = { environments: { production: { function_name: raw.environments.production.function_name, ...production } } };
  // (The twenty-ninth staging section, apply 49846230950, is history[28] since the thirtieth, inspect 49956447868.)
  const staging = raw.environments.staging.history[28];
  // Applied 2026-12-16 (run 49855695519, job 153626686522) on the owner's "DEPLOY FULL API PACKAGE TO PRODUCTION", from the
  // staging reference the section names.
  assertSeventeenthProductionApplied(raw);
  assert.equal(production.applied.run_url, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/49855695519');
  assert.equal(production.applied.main_commit, 'ca42c5d3ff107b8d555dc6b3a773a172dba90c58');
  assert.equal(production.applied.approval_phrase, 'DEPLOY FULL API PACKAGE TO PRODUCTION');
  assert.equal(production.applied.staging_acceptance, production.inspect.staging_acceptance);
  assert.equal(production.applied.code_sha256_before, production.inspect.live_code_sha256);
  assert.equal(production.applied.revision_id_before, production.inspect.live_revision_id);
  assert.equal(production.applied.candidate_zip_sha256, production.inspect.candidate_zip_sha256);
  assert.equal(production.applied.code_sha256_after, '823HTv7NX3oAbHKcYhM+grYAFGkDAv9SlNtBrhsCn1s=');
  // The after read and the verify step's RevisionId, not the in-progress one the update returned (24df27f7...).
  assert.equal(production.applied.revision_id_after, '48070a97-29d4-4f14-93b8-f6aa7eb1b8b4');
  assert.equal(production.applied.applied_at, '2026-12-16T17:11:25.933Z');
  assert.equal(production.applied.state, 'VERIFIED');
  // The workflow smokes /health and /db-health only; the operator's read-back of the function configuration is in the notes.
  assert.deepEqual(production.applied.smoke, ['/health', '/db-health']);
  // A Lambda CodeSha256 is the base64 of the package's SHA-256: production runs the candidate ZIP, the package staging runs.
  assert.equal(Buffer.from(production.applied.code_sha256_after, 'base64').toString('hex'), production.applied.candidate_zip_sha256);
  assert.equal(production.applied.code_sha256_after, staging.applied.code_sha256_after);
  for (const evidence of ['#2489', 'ca42c5d3', '06d99026', '153626686522', 'github-production-rebuild-49855695519', '43d1ddad0e581024bbc4bc1c42b8b88ef6f7f67d24715e027f504acbc8a90e3f', '24df27f7-d9e6-41a6-a4ed-249a84e23d21', 'a057685bd9d9358ae1c333d15301531a10c8c33a7dd6c3e96b9aeb49aa60a9eb', 'same 60 variable names', '6807 members', 'answered 200 ok for /health and /db-health', 'Read by the operator after the apply, not a workflow step', 'LastUpdateStatus Successful', 'plan reconcile PR', 'Not verified by this record']) {
    assert.ok(production.applied.notes.includes(evidence), evidence);
  }
  assertSixteenthProductionApplied(raw);
  assert.equal(production.history, undefined);
  assert.equal(raw.environments.production.history.length, 25);
  assert.equal(sixteenth.status, 'applied');
  assert.equal(sixteenth.applied.run_id, '49696437587');
  assert.equal(production.function_name, 'checksops-production-prep-api');
  assert.equal(production.inspect.run_url, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/49846575163');
  assert.equal(production.inspect.main_commit, '651ff717b469666774abcc24198c8916fd5e03cc');
  assert.equal(production.inspect.live_code_sha256, 'eeAS+XMVdr6ac04qEvvKa5Njhkgcug5boFxdhYRGYHo=');
  assert.equal(production.inspect.live_revision_id, 'b6736996-8d92-4a9c-8c29-e8594442ee66');
  assert.equal(production.inspect.candidate_zip_sha256, 'f36dc74efecd5f7a006c729c62133e82b60014690302ff5294db41ae1b029f5b');
  assert.equal(production.inspect.live_member_count, 6807);
  assert.equal(production.inspect.candidate_member_count, 6807);
  assert.equal(production.inspect.same, 230);
  assert.equal(production.inspect.changed, 1);
  assert.equal(production.inspect.added, 0);
  assert.equal(production.inspect.removed, 0);
  assert.deepEqual(production.inspect.dependency_counts, { live: 54, candidate: 54 });
  // The live package is the sixteenth apply's package. Its RevisionId is not that apply's: two production configuration
  // applies (49792465608, then 49818248843, code unchanged) moved it in between, and the configuration plan records both.
  assert.equal(production.inspect.live_code_sha256, sixteenth.applied.code_sha256_after);
  assert.notEqual(production.inspect.live_revision_id, sixteenth.applied.revision_id_after);
  const configProduction = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/lambda-config-plan.json'), 'utf8')).environments.production;
  const configApplied = (runId) => [configProduction, ...configProduction.history].find((entry) => entry.applied?.run_id === runId).applied;
  const practiceRuns = configApplied('49792465608');
  const switches = configApplied('49818248843');
  assert.equal(practiceRuns.revision_id_before, sixteenth.applied.revision_id_after);
  assert.equal(practiceRuns.revision_id_after, switches.revision_id_before);
  assert.equal(switches.revision_id_after, production.inspect.live_revision_id);
  for (const applied of [practiceRuns, switches]) assert.equal(applied.code_sha256, production.inspect.live_code_sha256);
  // The staging acceptance is the staging apply run that uploaded and verified this same candidate ZIP.
  assert.equal(production.inspect.staging_acceptance, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/49846230950');
  assert.match(production.inspect.staging_acceptance, /^https:\/\/github\.com\/michaelcarletta-cmd\/ChecksOps\/actions\/runs\/\d+$/);
  assert.equal(staging.applied.run_url, production.inspect.staging_acceptance);
  assert.equal(staging.applied.state, 'VERIFIED');
  assert.equal(staging.applied.candidate_zip_sha256, production.inspect.candidate_zip_sha256);
  assert.equal(staging.inspect.candidate_zip_sha256, production.inspect.candidate_zip_sha256);
  for (const evidence of ['#2485', '5fa12655d', '#2487', '112e4e97', 'Is there a way to allow the system to adjust the stamp to fit or if it needs to go outside of the box it can so it doesn\'t get refused', 'Yes build it', 'Yes, start the production steps', '"Yes"',
    '"DEPLOY FULL API PACKAGE TO PRODUCTION" was given 2026-12-16 for this production rebuild', '153594131841', '651ff717b', 'BLOCKED with 1 problem', 'DEPLOYMENT_COLLISION live_mismatch for endorsement-composite.mjs (live 33f0a40c..., listed 15e3f691...)',
    '253492e52', '49696437587', '49792465608', '49818248843', '153592875738', '823HTv7N', 'a8d8d9fc-02c9-4340-b642-c84c77517c13', '/db-readonly-validate', 'answered 200 ok for /health and /db-health',
    'is an overlay member', 'expected_live_code_sha256 eeAS+XMVdr6ac04qEvvKa5Njhkgcug5boFxdhYRGYHo=', 'approval phrase DEPLOY FULL API PACKAGE TO PRODUCTION', 'history[15]', 'plan reconcile PR', 'Planning only until applied', 'Not verified by this record']) {
    assert.ok(production.inspect.notes.includes(evidence), evidence);
  }
  assert.ok(production.inspect.notes.includes(STAMP_GROW_MANIFEST));
  const section = production;
  const NAME = 'endorsement-composite.mjs';
  assert.deepEqual(Object.keys(section.members), [NAME]);
  assert.deepEqual(section.added, {});
  assert.deepEqual(section.removed, {});
  assert.deepEqual(section.dependencies, { added: {}, removed: {}, changed: {} });
  // The same member, from the same live bytes to the same accepted bytes, as the twenty-ninth staging section.
  const member = section.members[NAME];
  assert.deepEqual(member, staging.members[NAME]);
  // (Main's bytes read before the pay to the order always plan, 2026-12-18, planning only, which moved the file on.)
  assert.equal(member.accepted_sha256, payToAlwaysBefore(NAME, mainBytes(NAME)));
  assert.equal(stampGrowBefore(NAME, mainBytes(NAME)), member.live_sha256);
  assert.ok(production.inspect.notes.includes(`${NAME} 33f0a40c... -> 73383d74...`));
  // The DEPLOYMENT_COLLISION row: the live bytes are the sixteenth section's accepted bytes, which its apply put live; the
  // sixteenth section listed the bytes from before that apply.
  assert.equal(member.live_sha256, sixteenth.members[NAME].accepted_sha256);
  assert.notEqual(member.live_sha256, sixteenth.members[NAME].live_sha256);
  assert.ok(production.inspect.notes.includes(`(live ${member.live_sha256.slice(0, 8)}..., listed ${sixteenth.members[NAME].live_sha256.slice(0, 8)}...)`));
  // The production overlay plan's planned row names the same bytes: a REPLACE from these live bytes to main's, planning only.
  const overlay = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/production-api-overlay-plan.json'), 'utf8'));
  assert.equal(overlay.members[NAME].operation, 'replace');
  // (Read before the seventeenth production rebuild record, 2026-12-16, which records this section's apply: rebuild17RecordRowPre.
  // The committed row expects the applied bytes and names the applied record, chained to the planning manifest.)
  const plannedRow = rebuild17RecordRowPre(overlay.members[NAME]);
  assert.equal(plannedRow.manifest, STAMP_GROW_MANIFEST);
  assert.equal(plannedRow.expected_live_sha256, member.live_sha256);
  assert.equal(plannedRow.accepted_sha256, member.accepted_sha256);
  // (The committed row read before the pay to the order always plan, 2026-12-18, planning only, which moved it on.)
  assert.deepEqual(payToAlwaysRowPre(overlay.members[NAME]), { ...plannedRow, expected_live_sha256: member.accepted_sha256, manifest: REBUILD17_APPLIED_MANIFEST });
  assert.deepEqual(REBUILD17_APPLIED.members[NAME], { live_sha256: member.accepted_sha256, accepted_sha256: member.accepted_sha256, operation: 'replace', previous_manifest: STAMP_GROW_MANIFEST });
  assert.equal(STAMP_GROW.deploy_authorized, false);
  assert.deepEqual(STAMP_GROW.members[NAME], { live_sha256: member.live_sha256, accepted_sha256: member.accepted_sha256, operation: 'replace', previous_manifest: REBUILD16_APPLIED_MANIFEST });
  assert.equal(REBUILD16_APPLIED.members[NAME].accepted_sha256, member.live_sha256);
  // What the inspect read, replayed: against the applied sixteenth section, which listed endorsement-composite.mjs from the
  // bytes before its apply, the live package and main's candidate stop as live_mismatch for that file alone.
  const live = { [NAME]: member.live_sha256 };
  const candidate = { [NAME]: member.accepted_sha256 };
  const sixteenthPlan = { environments: { production: { function_name: production.function_name, ...sixteenth } } };
  const sixteenthCarried = Object.fromEntries(Object.entries(sixteenth.members).filter(([name]) => name !== NAME).map(([name, entry]) => [name, entry.accepted_sha256]));
  const sixteenthAdded = { ...sixteenth.added };
  const asInspected = evaluateRebuild({ plan: sixteenthPlan, environment: 'production', liveMemberHashes: { ...live, ...sixteenthCarried, ...sixteenthAdded }, candidateMemberHashes: { ...candidate, ...sixteenthCarried, ...sixteenthAdded }, liveInventory: {}, candidateInventory: {} });
  assert.equal(asInspected.ok, false);
  assert.equal(asInspected.code, 'DEPLOYMENT_COLLISION');
  assert.deepEqual(asInspected.details.problems.map((p) => [p.code, p.reason, p.name]), [['DEPLOYMENT_COLLISION', 'live_mismatch', NAME]]);
  assert.equal(asInspected.details.problems[0].expected_live_sha256, sixteenth.members[NAME].live_sha256);
  // The plan as committed makes the inspected live package READY; other live bytes and an unlisted member refuse.
  const result = evaluateRebuild({ plan, environment: 'production', liveMemberHashes: live, candidateMemberHashes: candidate, liveInventory: {}, candidateInventory: {} });
  assert.equal(result.ok, true, result.message);
  assert.equal(result.details.state, 'READY');
  // The live bytes the sixteenth section listed for the file are a collision now, as the inspect read the reverse.
  const stale = evaluateRebuild({ plan, environment: 'production', liveMemberHashes: { [NAME]: sixteenth.members[NAME].live_sha256 }, candidateMemberHashes: candidate, liveInventory: {}, candidateInventory: {} });
  assert.equal(stale.ok, false);
  assert.equal(stale.code, 'DEPLOYMENT_COLLISION');
  assert.deepEqual(stale.details.problems.map((p) => p.reason), ['live_mismatch']);
  const extra = evaluateRebuild({ plan, environment: 'production', liveMemberHashes: { ...live, 'workflow-rpc.mjs': 'a'.repeat(64) }, candidateMemberHashes: { ...candidate, 'workflow-rpc.mjs': 'b'.repeat(64) }, liveInventory: {}, candidateInventory: {} });
  assert.equal(extra.ok, false);
  assert.equal(extra.code, 'SOURCE_RECONCILIATION_REQUIRED');
  assert.deepEqual(extra.details.problems.map((p) => p.reason), ['unlisted_change']);
});

test('the production history keeps the eighteenth section (inspect 49966420626, apply 50054523273): the invoice branded link rebuild (1 changed, 0 added, 0 removed, no dependency change), the candidate the staging apply 49961053513 verified', () => {
  const raw = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/lambda-rebuild-plan.json'), 'utf8'));
  // The nineteenth section (inspect 50119923177, the wallet-aware payout speeds and Procore connection rebuild) moved the
  // eighteenth into history[17] verbatim.
  const production = raw.environments.production.history[17];
  const seventeenth = raw.environments.production.history[16];
  const plan = { environments: { production: { function_name: raw.environments.production.function_name, ...production } } };
  // (The thirtieth staging section, apply 49961053513, is history[29] since the thirty-first, inspect 50069763626.)
  const staging = raw.environments.staging.history[29];
  const NAME = 'invoice-provider.mjs';
  // Applied 2026-12-17 (run 50054523273, job 154309193128) on the owner's "DEPLOY FULL API PACKAGE TO PRODUCTION", from the
  // staging reference the section names.
  assert.equal(production.status, 'applied');
  assert.equal(production.applied.run_id, '50054523273');
  assert.equal(production.applied.run_url, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/50054523273');
  assert.equal(production.applied.main_commit, '8563ba616853770210f8ac19b9ddced33b8e5105');
  assert.equal(production.applied.approval_phrase, 'DEPLOY FULL API PACKAGE TO PRODUCTION');
  assert.equal(production.applied.staging_acceptance, production.inspect.staging_acceptance);
  assert.equal(production.applied.code_sha256_before, production.inspect.live_code_sha256);
  assert.equal(production.applied.revision_id_before, production.inspect.live_revision_id);
  assert.equal(production.applied.candidate_zip_sha256, production.inspect.candidate_zip_sha256);
  assert.equal(production.applied.code_sha256_after, 'eUQKfZgjBGXX7flgV4RGPx4EbELrPKXwX8b8xE497QA=');
  // The after read and the verify step's RevisionId, not the in-progress one the update returned (cffdda87...).
  assert.equal(production.applied.revision_id_after, '5303a4db-b745-4ede-8b23-667b7b70e15b');
  assert.equal(production.applied.applied_at, '2026-12-17T12:38:09.806Z');
  assert.equal(production.applied.state, 'VERIFIED');
  assert.deepEqual(production.applied.smoke, ['/health', '/db-health']);
  // A Lambda CodeSha256 is the base64 of the package's SHA-256: production runs the candidate ZIP, the package staging runs.
  assert.equal(Buffer.from(production.applied.code_sha256_after, 'base64').toString('hex'), production.applied.candidate_zip_sha256);
  assert.equal(production.applied.code_sha256_after, staging.applied.code_sha256_after);
  for (const evidence of ['#2523', '8563ba61', 'b504c034', '154309193128', 'github-production-rebuild-50054523273', '5a696765808013569d2008906f3d1309faa243f665456daae077b1a390bdc9ee', 'cffdda87-724f-456a-a4c5-06d7720f5c7d', '445963274732373c75908d23ebca49ffc3be7ecd15cd0d47646309d8443f49ae', 'same 61 variable names', '6807 members', 'answered 200 ok for /health and /db-health', 'Not verified by this record']) {
    assert.ok(production.applied.notes.includes(evidence), evidence);
  }
  assert.equal(production.function_name, 'checksops-production-prep-api');
  assertSeventeenthProductionApplied(raw);
  assert.equal(production.history, undefined);
  assert.equal(raw.environments.production.history.length, 25);
  assert.equal(production.inspect.run_id, '49966420626');
  assert.equal(production.inspect.run_url, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/49966420626');
  assert.equal(production.inspect.main_commit, '67c35fa296f9ac7b4d0ca4dd86d155844b97000d');
  assert.equal(production.inspect.live_code_sha256, 'Eb7ed3akQD0pvb1G7yIhutewVXIPl1Vy/LVaQKl0QCY=');
  assert.equal(production.inspect.live_revision_id, '60da76bc-f8ee-4f86-81ef-7522c48c98eb');
  assert.equal(production.inspect.candidate_zip_sha256, '79440a7d98230465d7edf9605784463f1e046c42eb3ca5f05fc6fcc44e3ded00');
  assert.equal(production.inspect.live_member_count, 6807);
  assert.equal(production.inspect.candidate_member_count, 6807);
  assert.equal(production.inspect.same, 230);
  assert.equal(production.inspect.changed, 1);
  assert.equal(production.inspect.added, 0);
  assert.equal(production.inspect.removed, 0);
  assert.deepEqual(production.inspect.dependency_counts, { live: 54, candidate: 54 });
  // The live package: the seventeenth apply's 823HTv7N..., then the two recorded sweep overlay runs (ME4U0XXE..., then
  // Eb7ed3ak...), then the production configuration apply 49876107894 (code unchanged), whose RevisionId the inspect read.
  assert.notEqual(production.inspect.live_code_sha256, seventeenth.applied.code_sha256_after);
  const sweep = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, SWEEP_APPLIED_MANIFEST), 'utf8'));
  for (const evidence of ['49867491435', '49867840925', `CodeSha256 ${seventeenth.applied.code_sha256_after} RevisionId ${seventeenth.applied.revision_id_after}`, `CodeSha256 ${production.inspect.live_code_sha256} RevisionId 2b7662f6-d12d-44e9-8f15-2eabdf9e8a23`]) {
    assert.ok(sweep.notes.includes(evidence), evidence);
  }
  const configProduction = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/lambda-config-plan.json'), 'utf8')).environments.production;
  const config = [configProduction, ...configProduction.history].find((entry) => entry.applied?.run_id === '49876107894').applied;
  assert.equal(config.revision_id_before, '2b7662f6-d12d-44e9-8f15-2eabdf9e8a23');
  assert.equal(config.revision_id_after, production.inspect.live_revision_id);
  assert.equal(config.code_sha256, production.inspect.live_code_sha256);
  // The staging acceptance is the staging apply run that uploaded and verified this same candidate ZIP.
  assert.equal(production.inspect.staging_acceptance, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/49961053513');
  assert.equal(staging.applied.run_url, production.inspect.staging_acceptance);
  assert.equal(staging.applied.state, 'VERIFIED');
  assert.equal(staging.applied.candidate_zip_sha256, production.inspect.candidate_zip_sha256);
  assert.equal(staging.inspect.candidate_zip_sha256, production.inspect.candidate_zip_sha256);
  // Staging ran the same live package before its apply: the sweep overlays reached both functions with the same bytes.
  assert.equal(staging.applied.code_sha256_before, production.inspect.live_code_sha256);
  for (const evidence of ['#2499', '6084f7c17', '#2520', '67c35fa29', '#2521', '76f90fb7', 'we can remove powered by Moov and have customers see each tenants name?', 'Page and both links', 'DEPLOY FULL API PACKAGE TO STAGING',
    'DEPLOY FULL API PACKAGE TO PRODUCTION', '154013840248', 'BLOCKED with 1 problem', 'SOURCE_RECONCILIATION_REQUIRED unlisted_change invoice-provider.mjs 083b286d... -> 46fbbc14...', '47216240312',
    '49867491435', '49867840925', '49876107894', '49955397158', 'is not an overlay member', 'expected_live_code_sha256 Eb7ed3akQD0pvb1G7yIhutewVXIPl1Vy/LVaQKl0QCY=',
    'approval phrase DEPLOY FULL API PACKAGE TO PRODUCTION', 'history[16]', 'Planning only until applied', 'Not verified by this record']) {
    assert.ok(production.inspect.notes.includes(evidence), evidence);
  }
  assert.ok(production.inspect.notes.includes(INVOICE_LINK_MANIFEST));
  assert.ok(production.inspect.notes.includes(SWEEP_APPLIED_MANIFEST.split('/').pop()));
  const section = production;
  assert.deepEqual(Object.keys(section.members), [NAME]);
  assert.deepEqual(section.added, {});
  assert.deepEqual(section.removed, {});
  assert.deepEqual(section.dependencies, { added: {}, removed: {}, changed: {} });
  // The same member, from the same live bytes to the same accepted bytes, as the thirtieth staging section and the planning manifest.
  const member = section.members[NAME];
  assert.deepEqual(member, staging.members[NAME]);
  assert.equal(member.accepted_sha256, sha256(fs.readFileSync(path.join(REPO_ROOT, 'aws/functions/api', NAME))));
  assert.equal(INVOICE_LINK.deploy_authorized, false);
  assert.equal(INVOICE_LINK.members[NAME].live_sha256, member.live_sha256);
  assert.equal(INVOICE_LINK.members[NAME].accepted_sha256, member.accepted_sha256);
  // The live bytes are the twelfth production section's accepted bytes (applied by run 47216240312); no later section lists the file.
  // (The nineteenth section, inspect 50119923177, does not list the file either.)
  assert.equal(raw.environments.production.history[11].applied.run_id, '47216240312');
  assert.equal(raw.environments.production.history[11].members[NAME].accepted_sha256, member.live_sha256);
  for (const later of [...raw.environments.production.history.slice(12, 17), raw.environments.production]) {
    assert.equal(later.members[NAME], undefined);
    assert.equal(later.added[NAME], undefined);
    assert.equal(later.removed[NAME], undefined);
  }
  const overlay = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/production-api-overlay-plan.json'), 'utf8'));
  assert.equal(overlay.members[NAME], undefined);
  // What the inspect read, replayed: against the applied seventeenth section, which does not list the file, the live package
  // and main's candidate stop as unlisted_change for invoice-provider.mjs alone.
  const live = { [NAME]: member.live_sha256 };
  const candidate = { [NAME]: member.accepted_sha256 };
  const carried = Object.fromEntries(Object.entries(seventeenth.members).map(([name, entry]) => [name, entry.accepted_sha256]));
  const seventeenthPlan = { environments: { production: { function_name: production.function_name, ...seventeenth } } };
  const asInspected = evaluateRebuild({ plan: seventeenthPlan, environment: 'production', liveMemberHashes: { ...live, ...carried }, candidateMemberHashes: { ...candidate, ...carried }, liveInventory: {}, candidateInventory: {} });
  assert.equal(asInspected.ok, false);
  assert.equal(asInspected.code, 'SOURCE_RECONCILIATION_REQUIRED');
  assert.deepEqual(asInspected.details.problems.map((p) => [p.code, p.reason, p.name]), [['SOURCE_RECONCILIATION_REQUIRED', 'unlisted_change', NAME]]);
  // The section as recorded makes the inspected live package READY; other live bytes and an unlisted member refuse.
  const result = evaluateRebuild({ plan, environment: 'production', liveMemberHashes: live, candidateMemberHashes: candidate, liveInventory: {}, candidateInventory: {} });
  assert.equal(result.ok, true, result.message);
  assert.equal(result.details.state, 'READY');
  const stale = evaluateRebuild({ plan, environment: 'production', liveMemberHashes: { [NAME]: raw.environments.production.history[3].members[NAME].accepted_sha256 }, candidateMemberHashes: candidate, liveInventory: {}, candidateInventory: {} });
  assert.equal(stale.ok, false);
  assert.equal(stale.code, 'DEPLOYMENT_COLLISION');
  assert.deepEqual(stale.details.problems.map((p) => p.reason), ['live_mismatch']);
  const extra = evaluateRebuild({ plan, environment: 'production', liveMemberHashes: { ...live, 'workflow-rpc.mjs': 'a'.repeat(64) }, candidateMemberHashes: { ...candidate, 'workflow-rpc.mjs': 'b'.repeat(64) }, liveInventory: {}, candidateInventory: {} });
  assert.equal(extra.ok, false);
  assert.equal(extra.code, 'SOURCE_RECONCILIATION_REQUIRED');
  assert.deepEqual(extra.details.problems.map((p) => p.reason), ['unlisted_change']);
});

test('the production history keeps the nineteenth section (inspect 50119923177, apply 50125628887): the wallet-aware payout speeds and Procore connection rebuild (4 changed, 1 added, 0 removed, no dependency change), the candidate the staging apply 50118593579 verified', () => {
  const raw = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/lambda-rebuild-plan.json'), 'utf8'));
  // The twentieth section (inspect 50316872565, the wallet top-up robot rebuild) moved the nineteenth into history[18] verbatim.
  const production = raw.environments.production.history[18];
  const eighteenth = raw.environments.production.history[17];
  const plan = { environments: { production: { function_name: raw.environments.production.function_name, ...production } } };
  // The thirty-third staging section (inspect 50151636919) moved the thirty-second into history[31] verbatim.
  const staging = raw.environments.staging.history[31];
  const thirtyFirst = raw.environments.staging.history[30];
  const ROUTER = 'app-services.mjs';
  const SEND = 'providers/production/moov-send.mjs';
  const ENGINE = 'tenant-billing-engine.mjs';
  const EMAIL = 'tenant-fee-invoice-email.mjs';
  const ADDED = 'procore.mjs';
  const NAMES = [ROUTER, SEND, ENGINE, EMAIL];
  // Applied 2026-12-17 (run 50125628887, job 154559086225) on the owner's "DEPLOY FULL API PACKAGE TO PRODUCTION", from the
  // staging reference the section names.
  assert.equal(production.status, 'applied');
  assert.equal(production.applied.run_id, '50125628887');
  assert.equal(production.applied.run_url, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/50125628887');
  assert.equal(production.applied.main_commit, '2aa6d914e2d29613bab517878b4aacb856200d1d');
  assert.equal(production.applied.approval_phrase, 'DEPLOY FULL API PACKAGE TO PRODUCTION');
  assert.equal(production.applied.staging_acceptance, production.inspect.staging_acceptance);
  assert.equal(production.applied.code_sha256_before, production.inspect.live_code_sha256);
  assert.equal(production.applied.revision_id_before, production.inspect.live_revision_id);
  assert.equal(production.applied.candidate_zip_sha256, production.inspect.candidate_zip_sha256);
  assert.equal(production.applied.code_sha256_after, 'T8SAbC/eMmAchWcpj69wlNqTL4omJDSKVvLP/jejv2E=');
  // The after read and the verify step's RevisionId, not the in-progress one the update returned (e296bec0...).
  assert.equal(production.applied.revision_id_after, 'e60112f9-5c3f-46b9-aa74-5a8d3405d4c7');
  assert.equal(production.applied.applied_at, '2026-12-17T18:24:59.294Z');
  assert.equal(production.applied.state, 'VERIFIED');
  assert.deepEqual(production.applied.smoke, ['/health', '/db-health']);
  // A Lambda CodeSha256 is the base64 of the package's SHA-256: production runs the candidate ZIP, the package staging runs.
  assert.equal(Buffer.from(production.applied.code_sha256_after, 'base64').toString('hex'), production.applied.candidate_zip_sha256);
  assert.equal(production.applied.code_sha256_after, staging.applied.code_sha256_after);
  for (const evidence of ['#2546', '2aa6d914', '44ae6db8', '#2544', '154559086225', 'github-production-rebuild-50125628887', '73b1f1614f0d8a5cd903370c4c850fdf99737ca6ff56e3f82eba3ecdf5914de9', 'e296bec0-db0e-42e8-b146-b33a7aa3ffc6', '445963274732373c75908d23ebca49ffc3be7ecd15cd0d47646309d8443f49ae', 'same 61 variable names', '6808 members', 'answered 200 ok for /health and /db-health', 'SQL 198', 'own owner-approved guarded step', '5859fc13', 'Not verified by this record']) {
    assert.ok(production.applied.notes.includes(evidence), evidence);
  }
  assert.equal(production.function_name, 'checksops-production-prep-api');
  assertEighteenthProductionApplied(raw);
  assert.equal(production.history, undefined);
  assert.equal(raw.environments.production.history.length, 25);
  assert.equal(production.inspect.run_id, '50119923177');
  assert.equal(production.inspect.run_url, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/50119923177');
  assert.equal(production.inspect.main_commit, 'b69e611a4fbb43f7fe60368a94f682a4d279571d');
  assert.equal(production.inspect.live_code_sha256, 'eUQKfZgjBGXX7flgV4RGPx4EbELrPKXwX8b8xE497QA=');
  assert.equal(production.inspect.live_revision_id, '5303a4db-b745-4ede-8b23-667b7b70e15b');
  assert.equal(production.inspect.candidate_zip_sha256, '4fc4806c2fde32601c8567298faf7094da932f8a2624348a56f2cffe37a3bf61');
  assert.equal(production.inspect.live_member_count, 6807);
  assert.equal(production.inspect.candidate_member_count, 6808);
  assert.equal(production.inspect.same, 227);
  assert.equal(production.inspect.changed, 4);
  assert.equal(production.inspect.added, 1);
  assert.equal(production.inspect.removed, 0);
  assert.deepEqual(production.inspect.dependency_counts, { live: 54, candidate: 54 });
  // The live package is the eighteenth apply's: nothing moved the code or the configuration in between.
  assert.equal(production.inspect.live_code_sha256, eighteenth.applied.code_sha256_after);
  assert.equal(production.inspect.live_revision_id, eighteenth.applied.revision_id_after);
  // The staging acceptance is the staging apply run that uploaded and verified this same candidate ZIP.
  assert.equal(production.inspect.staging_acceptance, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/50118593579');
  assert.equal(staging.applied.run_url, production.inspect.staging_acceptance);
  assert.equal(staging.applied.state, 'VERIFIED');
  assert.equal(staging.applied.candidate_zip_sha256, production.inspect.candidate_zip_sha256);
  assert.equal(staging.inspect.candidate_zip_sha256, production.inspect.candidate_zip_sha256);
  assert.equal(Buffer.from(staging.applied.code_sha256_after, 'base64').toString('hex'), production.inspect.candidate_zip_sha256);
  // The wallet speeds files reached staging first with the thirty-first apply; production's live package is the one staging
  // ran before that apply.
  assert.equal(thirtyFirst.applied.run_id, '50078838519');
  assert.equal(thirtyFirst.applied.state, 'VERIFIED');
  assert.equal(thirtyFirst.applied.code_sha256_before, production.inspect.live_code_sha256);
  for (const evidence of ['#2528', '1745dffc3', '#2532', '33f7e4faf', '#2533', '#2537', 'c0116fa41', '#2541', '1518f24f3', '#2539', 'b69e611a4', '#2535',
    'If the system sees that the wallet has enough money can it show same day and next day disbursements but if it sees there is not enough money in wallet it shows standard disbursement?',
    '$1.00 / $0.75 / $0.50', 'Same Day if funded', 'Merge both when green and deploy to staging', 'DEPLOY FULL API PACKAGE TO STAGING',
    'I want to work on integration with Procore', 'yes start building the connect procore PR',
    'Production has no Procore app yet and the API answers not_configured there', 'ops/procore-staging-iam.md',
    'has not been given yet for this rebuild', '154539069565', 'BLOCKED with 5 problems',
    'SOURCE_RECONCILIATION_REQUIRED unlisted_change app-services.mjs', 'SOURCE_RECONCILIATION_REQUIRED unlisted_add procore.mjs 334ac722...',
    'Why unlisted_change and unlisted_add and no live_mismatch', 'no DEPLOYMENT_COLLISION', 'among the 227 same',
    'All five files are overlay members', 'history[15]', 'history[7]', 'history[30]', '49696437587', '43606264549', '5859fc13', 'is stale',
    '1745dffc3^1, f1571e4f4', 'c0116fa41^1, 74d2106cf',
    'the eighteenth apply\'s code_sha256_after and revision_id_after (apply 50054523273)', 'SQL 198', 'The SQL 198 production apply waits for this rebuild',
    'answered 200 ok for /health and /db-health', 'answered 200 ok for /health, /db-health and /db-readonly-validate',
    'expected_live_code_sha256 eUQKfZgjBGXX7flgV4RGPx4EbELrPKXwX8b8xE497QA=', 'approval phrase DEPLOY FULL API PACKAGE TO PRODUCTION',
    'rebuild-diff-production-50119923177', 'ops/production-lambda-rebuild.md step 5', 'history[17]', 'Planning only until applied', 'Not verified by this record']) {
    assert.ok(production.inspect.notes.includes(evidence), evidence);
  }
  assert.ok(production.inspect.notes.includes(WALLET_SPEEDS_MANIFEST));
  assert.ok(production.inspect.notes.includes(PROCORE_MANIFEST));
  // The runbook the notes quote says what they say.
  assert.ok(fs.readFileSync(path.join(REPO_ROOT, 'ops/procore-staging-iam.md'), 'utf8').includes('Production has no Procore app yet and the API answers `not_configured`'));
  const section = production;
  assert.deepEqual(Object.keys(section.members), NAMES);
  assert.deepEqual(Object.keys(section.added), [ADDED]);
  assert.deepEqual(section.removed, {});
  assert.deepEqual(section.dependencies, { added: {}, removed: {}, changed: {} });
  const overlay = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/production-api-overlay-plan.json'), 'utf8'));
  assert.equal(WALLET_SPEEDS.deploy_authorized, false);
  assert.equal(PROCORE.deploy_authorized, false);
  // The member rows are the staging rows, live and accepted: the thirty-second section's for app-services.mjs, the
  // thirty-first's for the three wallet speeds files.
  assert.deepEqual(section.members[ROUTER], staging.members[ROUTER]);
  for (const NAME of [SEND, ENGINE, EMAIL]) assert.deepEqual(section.members[NAME], thirtyFirst.members[NAME], NAME);
  for (const NAME of NAMES) {
    // Accepted is main's bytes and the planning manifests'; live is main's bytes before those plans.
    const member = section.members[NAME];
    // (The wallet top-up robot plan, which came later, changed app-services.mjs on main: read its bytes back first.)
    assert.equal(member.accepted_sha256, walletTopupBefore(NAME, mainBytes(NAME)));
    assert.equal(walletSpeedsBefore(NAME, mainBytes(NAME)), member.live_sha256);
    assert.equal(walletTopupRowPre(overlay.members[NAME]).accepted_sha256, member.accepted_sha256);
    assert.equal((NAME === ROUTER ? PROCORE : WALLET_SPEEDS).members[NAME].accepted_sha256, member.accepted_sha256);
    assert.ok(production.inspect.notes.includes(`${NAME} ${member.live_sha256.slice(0, 8)}... -> ${member.accepted_sha256.slice(0, 8)}...`), NAME);
    // No earlier production section lists the new bytes: production does not have them.
    for (const other of raw.environments.production.history.slice(0, 18)) {
      assert.notEqual(other.members?.[NAME]?.accepted_sha256, member.accepted_sha256, NAME);
      assert.notEqual(other.added?.[NAME], member.accepted_sha256, NAME);
    }
  }
  // The ADD: main's bytes, the thirty-second staging section's, the Procore connection manifest's and the overlay ADD row's;
  // main did not have the file before that plan, and no earlier section in either environment lists it.
  // (The Procore side panel API plan, which came later, moved procore.mjs on: main's bytes before it, and its row before it.)
  assert.equal(section.added[ADDED], procorePanelBefore(ADDED, mainBytes(ADDED)));
  assert.equal(section.added[ADDED], staging.added[ADDED]);
  assert.equal(walletSpeedsBefore(ADDED, mainBytes(ADDED)), null);
  assert.equal(PROCORE.members[ADDED].accepted_sha256, section.added[ADDED]);
  assert.equal(procorePanelRowPre(overlay.members[ADDED]).operation, 'add');
  assert.equal(procorePanelRowPre(overlay.members[ADDED]).accepted_sha256, section.added[ADDED]);
  for (const other of [...raw.environments.staging.history.slice(0, 31), ...raw.environments.production.history.slice(0, 18)]) {
    assert.equal(other.members?.[ADDED], undefined);
    assert.equal(other.added?.[ADDED], undefined);
    assert.equal(other.removed?.[ADDED], undefined);
  }
  // Where the live hashes come from. app-services.mjs and moov-send.mjs: the sixteenth production section's accepted bytes
  // (history[15], apply 49696437587), which their overlay rows expect live.
  assert.equal(raw.environments.production.history[15].applied.run_id, '49696437587');
  for (const NAME of [ROUTER, SEND]) {
    assert.equal(raw.environments.production.history[15].members[NAME].accepted_sha256, section.members[NAME].live_sha256, NAME);
    // (The row as it stood before the partner saved account plan, 2026-12-19, which moved moov-send.mjs on.)
    assert.equal(partnerSavedRowPre(overlay.members[NAME]).expected_live_sha256, section.members[NAME].live_sha256, NAME);
  }
  // tenant-billing-engine.mjs: the eighth production section's accepted bytes (history[7], apply 43606264549). The overlay row
  // still expects the bytes from before that apply (5859fc13...), stale; this plan does not change the overlay plan.
  assert.equal(raw.environments.production.history[7].applied.run_id, '43606264549');
  assert.equal(raw.environments.production.history[7].members[ENGINE].accepted_sha256, section.members[ENGINE].live_sha256);
  assert.equal(overlay.members[ENGINE].expected_live_sha256, raw.environments.production.history[7].members[ENGINE].live_sha256);
  assert.ok(overlay.members[ENGINE].expected_live_sha256.startsWith('5859fc13'));
  assert.notEqual(overlay.members[ENGINE].expected_live_sha256, section.members[ENGINE].live_sha256);
  // tenant-fee-invoice-email.mjs: no production rebuild section lists it; its live bytes are the ones the overlay row expects live.
  assert.equal(overlay.members[EMAIL].expected_live_sha256, section.members[EMAIL].live_sha256);
  for (const [NAME, from] of [[ROUTER, 16], [SEND, 16], [ENGINE, 8], [EMAIL, 0]]) {
    for (const between of raw.environments.production.history.slice(from, 18)) {
      assert.equal(between.members[NAME], undefined, NAME);
      assert.equal(between.added[NAME], undefined, NAME);
      assert.equal(between.removed[NAME], undefined, NAME);
    }
  }
  // What the inspect read, replayed: against the applied eighteenth section, which lists none of the five files, the live
  // package and main's candidate stop as unlisted_change for the four and unlisted_add for procore.mjs. There is no
  // live_mismatch: the file that section changed is among the same.
  const live = Object.fromEntries(NAMES.map((name) => [name, section.members[name].live_sha256]));
  const candidate = { ...Object.fromEntries(NAMES.map((name) => [name, section.members[name].accepted_sha256])), [ADDED]: section.added[ADDED] };
  const carried = Object.fromEntries(Object.entries(eighteenth.members).map(([name, entry]) => [name, entry.accepted_sha256]));
  assert.deepEqual(Object.keys(carried), ['invoice-provider.mjs']);
  const eighteenthPlan = { environments: { production: { function_name: production.function_name, ...eighteenth } } };
  const asInspected = evaluateRebuild({ plan: eighteenthPlan, environment: 'production', liveMemberHashes: { ...live, ...carried }, candidateMemberHashes: { ...candidate, ...carried }, liveInventory: {}, candidateInventory: {} });
  assert.equal(asInspected.ok, false);
  assert.equal(asInspected.code, 'SOURCE_RECONCILIATION_REQUIRED');
  assert.deepEqual(asInspected.details.problems.map((p) => [p.code, p.reason, p.name]).sort(), [
    ...NAMES.map((name) => ['SOURCE_RECONCILIATION_REQUIRED', 'unlisted_change', name]),
    ['SOURCE_RECONCILIATION_REQUIRED', 'unlisted_add', ADDED],
  ].sort());
  for (const problem of asInspected.details.problems) {
    if (problem.reason === 'unlisted_change') assert.equal(problem.live_sha256, live[problem.name], problem.name);
    assert.equal(problem.candidate_sha256, candidate[problem.name], problem.name);
  }
  // The section as recorded makes the inspected live package READY; other live bytes and an unlisted member refuse.
  const result = evaluateRebuild({ plan, environment: 'production', liveMemberHashes: { ...live, ...carried }, candidateMemberHashes: { ...candidate, ...carried }, liveInventory: {}, candidateInventory: {} });
  assert.equal(result.ok, true, result.message);
  assert.equal(result.details.state, 'READY');
  // The billing engine bytes the overlay row expects live (5859fc13...) are not the rebuild's live bytes: a collision.
  const stale = evaluateRebuild({ plan, environment: 'production', liveMemberHashes: { ...live, [ENGINE]: overlay.members[ENGINE].expected_live_sha256 }, candidateMemberHashes: candidate, liveInventory: {}, candidateInventory: {} });
  assert.equal(stale.ok, false);
  assert.equal(stale.code, 'DEPLOYMENT_COLLISION');
  assert.deepEqual(stale.details.problems.map((p) => p.reason), ['live_mismatch']);
  const extra = evaluateRebuild({ plan, environment: 'production', liveMemberHashes: { ...live, 'workflow-rpc.mjs': 'a'.repeat(64) }, candidateMemberHashes: { ...candidate, 'workflow-rpc.mjs': 'b'.repeat(64) }, liveInventory: {}, candidateInventory: {} });
  assert.equal(extra.ok, false);
  assert.equal(extra.code, 'SOURCE_RECONCILIATION_REQUIRED');
  assert.deepEqual(extra.details.problems.map((p) => p.reason), ['unlisted_change']);
  const dep = evaluateRebuild({ plan, environment: 'production', liveMemberHashes: live, candidateMemberHashes: candidate, liveInventory: { 'node_modules/@smithy/types': '4.17.2' }, candidateInventory: { 'node_modules/@smithy/types': '4.22.0' } });
  assert.equal(dep.ok, false);
  assert.equal(dep.code, 'SOURCE_RECONCILIATION_REQUIRED');
  assert.deepEqual(dep.details.problems.map((p) => p.reason), ['unlisted_dependency_change']);
});

test('the production history keeps the twentieth section (inspect 50316872565, apply 50322408537): the wallet top-up robot rebuild (4 changed, 4 added, 0 removed, no dependency change), the candidate the staging apply 50156700910 verified', () => {
  const raw = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/lambda-rebuild-plan.json'), 'utf8'));
  // The twenty-first section (inspect 50358459353, the first endorsement emails rebuild) moved the twentieth into history[19]
  // verbatim.
  const production = raw.environments.production.history[19];
  const nineteenth = raw.environments.production.history[18];
  const sixteenth = raw.environments.production.history[15];
  const plan = { environments: { production: { function_name: raw.environments.production.function_name, ...production } } };
  // The thirty-fourth staging section (inspect 50352441705) moved the thirty-third into history[32] verbatim.
  const staging = raw.environments.staging.history[32];
  const ROUTER = 'app-services.mjs';
  const TOTP = 'auth-financial-totp.mjs';
  const INDEX = 'index.mjs';
  const FUND = 'providers/production/moov-wallet-fund.mjs';
  const CHANGED = [ROUTER, TOTP, INDEX, FUND];
  const ADDED = ['wallet-topup-balance.mjs', 'wallet-topup-plan.mjs', 'wallet-topup-settings.mjs', 'wallet-topup.mjs'];
  // Applied 2026-12-18 (run 50322408537, job 155228426018) on the owner's "DEPLOY FULL API PACKAGE TO PRODUCTION", from the
  // staging reference the section names.
  assert.equal(production.status, 'applied');
  assert.equal(production.applied.run_id, '50322408537');
  assert.equal(production.applied.run_url, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/50322408537');
  assert.equal(production.applied.main_commit, '19d9808026d03f30d3baca77d7c60fefca51eddf');
  assert.equal(production.applied.approval_phrase, 'DEPLOY FULL API PACKAGE TO PRODUCTION');
  assert.equal(production.applied.staging_acceptance, production.inspect.staging_acceptance);
  assert.equal(production.applied.code_sha256_before, production.inspect.live_code_sha256);
  assert.equal(production.applied.revision_id_before, production.inspect.live_revision_id);
  assert.equal(production.applied.candidate_zip_sha256, production.inspect.candidate_zip_sha256);
  assert.equal(production.applied.code_sha256_after, '8BqBvLT1Tq9o6tVb+Otu5DYy15A6URjbJ1DYb97kaew=');
  // The after read and the verify step's RevisionId, not the in-progress one the update returned (6f9fa5db...).
  assert.equal(production.applied.revision_id_after, 'e9e6b672-92c7-403e-a880-0beae5885887');
  assert.equal(production.applied.applied_at, '2026-12-18T15:05:51.182Z');
  assert.equal(production.applied.state, 'VERIFIED');
  assert.deepEqual(production.applied.smoke, ['/health', '/db-health']);
  // A Lambda CodeSha256 is the base64 of the package's SHA-256: production runs the candidate ZIP, the package staging runs.
  assert.equal(Buffer.from(production.applied.code_sha256_after, 'base64').toString('hex'), production.applied.candidate_zip_sha256);
  assert.equal(production.applied.code_sha256_after, staging.applied.code_sha256_after);
  for (const evidence of ['#2570', '19d98080', '776d24ef', '155228426018', '24 of 24', 'github-production-rebuild-50322408537', '1a2d81d6055bd1c607aecdc36854b4d4460a62d1e3189f3bdfb55e370bcf85d7', '6f9fa5db-fe5c-4c66-9f5f-e3d2f17a7ef1', '445963274732373c75908d23ebca49ffc3be7ecd15cd0d47646309d8443f49ae', 'same 61 variable names', '6812 members', 'Neither AWS_WALLET_TOPUP_DRY_RUN_ENABLED nor AWS_WALLET_TOPUP_ENABLED is among the 61 names', 'answered 200 ok for /health and /db-health', 'need a plan reconcile PR', 'Not verified by this record']) {
    assert.ok(production.applied.notes.includes(evidence), evidence);
  }
  // The configuration hash is the nineteenth apply's: the configuration did not change.
  assert.ok(nineteenth.applied.notes.includes('445963274732373c75908d23ebca49ffc3be7ecd15cd0d47646309d8443f49ae'));
  assert.equal(production.function_name, 'checksops-production-prep-api');
  assert.equal(production.history, undefined);
  assert.equal(raw.environments.production.history.length, 25);
  assert.equal(nineteenth.inspect.run_id, '50119923177');
  assert.equal(nineteenth.status, 'applied');
  assert.equal(nineteenth.applied.run_id, '50125628887');
  assert.equal(sixteenth.applied.run_id, '49696437587');
  assert.equal(production.inspect.run_id, '50316872565');
  assert.equal(production.inspect.run_url, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/50316872565');
  assert.equal(production.inspect.main_commit, '385aaa0397618c4048530b7265fdb92f0b34cf03');
  assert.equal(production.inspect.live_code_sha256, 'T8SAbC/eMmAchWcpj69wlNqTL4omJDSKVvLP/jejv2E=');
  assert.equal(production.inspect.live_revision_id, 'e60112f9-5c3f-46b9-aa74-5a8d3405d4c7');
  assert.equal(production.inspect.candidate_zip_sha256, 'f01a81bcb4f54eaf68ead55bf8eb6ee43632d7903a5118db2750d86fdee469ec');
  assert.equal(production.inspect.live_member_count, 6808);
  assert.equal(production.inspect.candidate_member_count, 6812);
  assert.equal(production.inspect.same, 228);
  assert.equal(production.inspect.changed, 4);
  assert.equal(production.inspect.added, 4);
  assert.equal(production.inspect.removed, 0);
  assert.deepEqual(production.inspect.dependency_counts, { live: 54, candidate: 54 });
  // The live package is the nineteenth apply's: nothing moved the code or the configuration in between.
  assert.equal(production.inspect.live_code_sha256, nineteenth.applied.code_sha256_after);
  assert.equal(production.inspect.live_revision_id, nineteenth.applied.revision_id_after);
  // The staging acceptance is the staging apply run that uploaded and verified this same candidate ZIP; staging ran the same
  // package as production before it.
  assert.equal(production.inspect.staging_acceptance, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/50156700910');
  assert.equal(staging.applied.run_url, production.inspect.staging_acceptance);
  assert.equal(staging.applied.state, 'VERIFIED');
  assert.equal(staging.applied.candidate_zip_sha256, production.inspect.candidate_zip_sha256);
  assert.equal(staging.inspect.candidate_zip_sha256, production.inspect.candidate_zip_sha256);
  assert.equal(Buffer.from(staging.applied.code_sha256_after, 'base64').toString('hex'), production.inspect.candidate_zip_sha256);
  assert.equal(staging.applied.code_sha256_before, production.inspect.live_code_sha256);
  for (const evidence of [
    '#2547', '9a84e4e65', '"Build Part 2"', '"DEPLOY FULL API PACKAGE TO STAGING"', '"Yes that matches"', '#2567', '"Skip pull early, start production steps"',
    '2cc5e984-42d1-4ae0-8a47-0aa19875c9bc', '#2569', '155209152447', 'BLOCKED with 8 problems',
    'DEPLOYMENT_COLLISION live_mismatch app-services.mjs 10804f9c... -> f8f34cfe... (expected live 29f7b8d9...)',
    'SOURCE_RECONCILIATION_REQUIRED unlisted_change auth-financial-totp.mjs', 'SOURCE_RECONCILIATION_REQUIRED unlisted_add wallet-topup-balance.mjs 306a97b5...',
    'Why live_mismatch', 'It is not drift', 'there is no other DEPLOYMENT_COLLISION', 'among the 228 same', 'history[18]', 'history[15]',
    'the nineteenth apply\'s code_sha256_after and revision_id_after (apply 50125628887)',
    'is checked against main\'s bytes only: no rebuild section in either environment lists that file', 'do_not_overlay',
    'answered 200 ok for /health and /db-health', 'answered 200 ok for /health, /db-health and /db-readonly-validate',
    'AWS_WALLET_TOPUP_DRY_RUN_ENABLED', 'AWS_WALLET_TOPUP_ENABLED', 'expected_live_code_sha256 T8SAbC/eMmAchWcpj69wlNqTL4omJDSKVvLP/jejv2E=',
    'approval phrase DEPLOY FULL API PACKAGE TO PRODUCTION', 'which the owner has not given for this rebuild yet', 'rebuild-diff-production-50316872565',
    'ops/production-lambda-rebuild.md step 5', 'Planning only until applied', 'Not verified by this record',
  ]) {
    assert.ok(production.inspect.notes.includes(evidence), evidence);
  }
  assert.ok(production.inspect.notes.includes(WALLET_TOPUP_MANIFEST));
  assert.ok(production.inspect.notes.includes(WALLET_TOPUP_ROUTE_MANIFEST));
  const section = production;
  assert.deepEqual(Object.keys(section.members), CHANGED);
  assert.deepEqual(Object.keys(section.added), ADDED);
  assert.deepEqual(section.removed, {});
  assert.deepEqual(section.dependencies, { added: {}, removed: {}, changed: {} });
  // The member rows and additions are the thirty-third staging section's: accepted is main's bytes, live is main's bytes before
  // the wallet top-up robot plan.
  assert.deepEqual(section.members, staging.members);
  assert.deepEqual(section.added, staging.added);
  for (const NAME of CHANGED) {
    const member = section.members[NAME];
    // (Main's bytes read before the ClaimTitan connection API plan, 2026-12-19, which moved app-services.mjs on.)
    // (index.mjs read before the ClaimTitan notes route plan, 2026-12-20, planning only.)
    assert.equal(member.accepted_sha256, claimTitanBefore(NAME, ctNotesRouteBefore(NAME, mainBytes(NAME))), NAME);
    assert.ok(production.inspect.notes.includes(`${NAME} ${member.live_sha256.slice(0, 8)}... -> ${member.accepted_sha256.slice(0, 8)}...`), NAME);
  }
  for (const NAME of ADDED) {
    // (Main's bytes read before the pull early wait plan, 2026-12-19, which moved two of them on.)
    assert.equal(section.added[NAME], pullWaitBefore(NAME, mainBytes(NAME)), NAME);
    assert.ok(production.inspect.notes.includes(`${NAME} ${section.added[NAME].slice(0, 8)}...`), NAME);
  }
  // No earlier production section lists the new bytes or the new files: production did not have them.
  for (const other of raw.environments.production.history.slice(0, 19)) {
    for (const NAME of CHANGED) assert.notEqual(other.members?.[NAME]?.accepted_sha256, section.members[NAME].accepted_sha256, NAME);
    for (const NAME of [...ADDED, FUND]) {
      assert.equal(other.members?.[NAME], undefined, NAME);
      assert.equal(other.added?.[NAME], undefined, NAME);
      assert.equal(other.removed?.[NAME], undefined, NAME);
    }
  }
  // Where the live hashes come from. app-services.mjs: the nineteenth production section's accepted bytes (history[18]).
  // auth-financial-totp.mjs and index.mjs: the sixteenth's (history[15]), which no later production section lists.
  assert.equal(section.members[ROUTER].live_sha256, nineteenth.members[ROUTER].accepted_sha256);
  for (const NAME of [TOTP, INDEX]) {
    assert.equal(section.members[NAME].live_sha256, sixteenth.members[NAME].accepted_sha256, NAME);
    for (const between of raw.environments.production.history.slice(16, 19)) {
      assert.equal(between.members[NAME], undefined, NAME);
      assert.equal(between.added[NAME], undefined, NAME);
      assert.equal(between.removed[NAME], undefined, NAME);
    }
  }
  // The overlay plan is not changed: its app-services.mjs row still expects 29f7b8d9..., the nineteenth section's live bytes.
  const overlayPlan = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/production-api-overlay-plan.json'), 'utf8'));
  // (Read before the ClaimTitan connection API plan, 2026-12-19, which moved the row on to expect the bytes this section put live.)
  assert.equal(claimTitanRowPre(overlayPlan.members[ROUTER]).expected_live_sha256, nineteenth.members[ROUTER].live_sha256);
  // (Read before the twenty-fourth production rebuild record, 2026-12-20, which moved the row on to expect the applied bytes: rebuild24RecordRowPre.)
  assert.equal(rebuild24RecordRowPre(overlayPlan.members[ROUTER]).expected_live_sha256, section.members[ROUTER].accepted_sha256);
  assert.ok(overlayPlan.do_not_overlay.includes(INDEX));
  // What the inspect read, replayed: against the applied nineteenth section, which still lists app-services.mjs with its
  // earlier live 29f7b8d9..., the live bytes stop as DEPLOYMENT_COLLISION live_mismatch; the other three changed files are
  // unlisted_change and the four new files unlisted_add. The files that section changed or added are the same on both sides.
  const live = Object.fromEntries(CHANGED.map((name) => [name, section.members[name].live_sha256]));
  const candidate = { ...Object.fromEntries(CHANGED.map((name) => [name, section.members[name].accepted_sha256])), ...section.added };
  const carried = {
    ...Object.fromEntries(Object.entries(nineteenth.members).filter(([name]) => name !== ROUTER).map(([name, entry]) => [name, entry.accepted_sha256])),
    ...nineteenth.added,
  };
  assert.deepEqual(Object.keys(carried).sort(), ['procore.mjs', 'providers/production/moov-send.mjs', 'tenant-billing-engine.mjs', 'tenant-fee-invoice-email.mjs']);
  const nineteenthPlan = { environments: { production: { function_name: production.function_name, ...nineteenth } } };
  const asInspected = evaluateRebuild({ plan: nineteenthPlan, environment: 'production', liveMemberHashes: { ...live, ...carried }, candidateMemberHashes: { ...candidate, ...carried }, liveInventory: {}, candidateInventory: {} });
  assert.equal(asInspected.ok, false);
  assert.deepEqual(asInspected.details.problems.map((p) => [p.code, p.reason, p.name]), [
    ['DEPLOYMENT_COLLISION', 'live_mismatch', ROUTER],
    ['SOURCE_RECONCILIATION_REQUIRED', 'unlisted_change', TOTP],
    ['SOURCE_RECONCILIATION_REQUIRED', 'unlisted_change', INDEX],
    ['SOURCE_RECONCILIATION_REQUIRED', 'unlisted_change', FUND],
    ...ADDED.map((name) => ['SOURCE_RECONCILIATION_REQUIRED', 'unlisted_add', name]),
  ]);
  assert.equal(asInspected.details.problems[0].live_sha256, section.members[ROUTER].live_sha256);
  assert.equal(asInspected.details.problems[0].candidate_sha256, section.members[ROUTER].accepted_sha256);
  assert.equal(asInspected.details.problems[0].expected_live_sha256, nineteenth.members[ROUTER].live_sha256);
  // The section as recorded makes the inspected live package READY; other live bytes and anything unlisted refuse.
  const result = evaluateRebuild({ plan, environment: 'production', liveMemberHashes: { ...live, ...carried }, candidateMemberHashes: { ...candidate, ...carried }, liveInventory: {}, candidateInventory: {} });
  assert.equal(result.ok, true, result.message);
  assert.equal(result.details.state, 'READY');
  const drifted = evaluateRebuild({ plan, environment: 'production', liveMemberHashes: { ...live, [ROUTER]: nineteenth.members[ROUTER].live_sha256 }, candidateMemberHashes: candidate, liveInventory: {}, candidateInventory: {} });
  assert.equal(drifted.ok, false);
  assert.equal(drifted.code, 'DEPLOYMENT_COLLISION');
  const extra = evaluateRebuild({ plan, environment: 'production', liveMemberHashes: { ...live, 'workflow-rpc.mjs': 'a'.repeat(64) }, candidateMemberHashes: { ...candidate, 'workflow-rpc.mjs': 'b'.repeat(64) }, liveInventory: {}, candidateInventory: {} });
  assert.equal(extra.ok, false);
  assert.equal(extra.code, 'SOURCE_RECONCILIATION_REQUIRED');
  assert.deepEqual(extra.details.problems.map((p) => p.reason), ['unlisted_change']);
  const dep = evaluateRebuild({ plan, environment: 'production', liveMemberHashes: live, candidateMemberHashes: candidate, liveInventory: { 'node_modules/@smithy/types': '4.17.2' }, candidateInventory: { 'node_modules/@smithy/types': '4.22.0' } });
  assert.equal(dep.ok, false);
  assert.equal(dep.code, 'SOURCE_RECONCILIATION_REQUIRED');
  assert.deepEqual(dep.details.problems.map((p) => p.reason), ['unlisted_dependency_change']);
});

test('the production plan section accepts inspect run 50703045307 and records apply 50710323132: the ClaimTitan check-update notes and DB validator SQL 204 trigger rebuild (3 changed, 1 added, 0 removed, no dependency change), the candidate the staging apply 50686024143 verified', () => {
  const raw = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/lambda-rebuild-plan.json'), 'utf8'));
  const production = raw.environments.production;
  const histP = production.history;
  const twentyFifth = histP[24];
  const twentyFourth = histP[23];
  const twentieth = histP[19];
  const sixteenth = histP[15];
  // The staging section it rests on: the forty-third, the staging top (apply 50686024143, the staging acceptance, this same ZIP),
  // and the forty-second (inspect 50656194341, apply 50658634192), history[41], which put the notes files live in staging.
  const staging = raw.environments.staging;
  const fortySecond = staging.history[41];
  assert.equal(staging.inspect.run_id, '50664106030');
  assert.equal(staging.applied.run_id, '50686024143');
  assert.equal(fortySecond.inspect.run_id, '50656194341');
  const CT = 'claimtitan.mjs';
  const VALIDATOR = 'db-readonly-validate.mjs';
  const INDEX = 'index.mjs';
  const JOB = 'claimtitan-sync.mjs';
  // Applied 2026-12-21 (run 50710323132, job 156479140972) with the approval phrase "DEPLOY FULL API PACKAGE TO PRODUCTION",
  // from the staging reference the section names; the twenty-fifth section is kept verbatim as history[24].
  assert.equal(production.status, 'applied');
  assert.equal(production.applied.run_id, '50710323132');
  assert.equal(production.applied.run_url, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/50710323132');
  assert.equal(production.applied.main_commit, '3cc8d67dd23784722ef3089445485a8cdbc83979');
  assert.equal(production.applied.approval_phrase, 'DEPLOY FULL API PACKAGE TO PRODUCTION');
  assert.equal(production.applied.staging_acceptance, production.inspect.staging_acceptance);
  assert.equal(production.applied.code_sha256_before, production.inspect.live_code_sha256);
  assert.equal(production.applied.revision_id_before, production.inspect.live_revision_id);
  assert.equal(production.applied.candidate_zip_sha256, production.inspect.candidate_zip_sha256);
  assert.equal(production.applied.code_sha256_after, 'D9B/0eAp0eTRaiKTXqzbCVnUDtxgDcucS6q6Czm3j0M=');
  // The after read and the verify step's RevisionId, not the in-progress one the update returned (d7f31d34...).
  assert.equal(production.applied.revision_id_after, '287631b9-5f0f-46b5-bd66-7fe580bb825e');
  assert.equal(production.applied.applied_at, '2026-12-21T01:53:02.238Z');
  assert.equal(production.applied.state, 'VERIFIED');
  assert.deepEqual(production.applied.smoke, ['/health', '/db-health']);
  // A Lambda CodeSha256 is the base64 of the package's SHA-256: production runs the candidate ZIP, the package the staging
  // acceptance apply ran (the forty-third staging section).
  assert.equal(Buffer.from(production.applied.code_sha256_after, 'base64').toString('hex'), production.applied.candidate_zip_sha256);
  assert.equal(production.applied.code_sha256_after, raw.environments.staging.applied.code_sha256_after);
  for (const evidence of ['#2666', '3cc8d67dd', 'd90ec9f3', '"Merge when green"', '156479140972', '24 of 24', 'github-production-rebuild-50710323132', '658d1c0863782130d97a1a5911ca19d38ab83f6d0cd131cdb8d6fe43c792aec7', 'd7f31d34-a069-4b05-a642-a93cf5abc241', '445963274732373c75908d23ebca49ffc3be7ecd15cd0d47646309d8443f49ae', 'same 61 variable names', '6815 members', 'answered 200 ok for /health and /db-health', 'AWS_CLAIMTITAN_SYNC_ENABLED is not among them', 'need a plan reconcile PR', 'Not verified by this record']) {
    assert.ok(production.applied.notes.includes(evidence), evidence);
  }
  // The configuration hash is the twenty-fifth apply's: the configuration did not change.
  assert.ok(twentyFifth.applied.notes.includes('445963274732373c75908d23ebca49ffc3be7ecd15cd0d47646309d8443f49ae'));
  assert.equal(production.function_name, 'checksops-production-prep-api');
  assert.equal(histP.length, 25);
  assert.equal(twentyFifth.inspect.run_id, '50636331779');
  assert.equal(twentyFifth.status, 'applied');
  assert.equal(twentyFifth.applied.run_id, '50640294506');
  assert.equal(twentyFifth.history, undefined);
  assert.equal(production.inspect.run_id, '50703045307');
  assert.equal(production.inspect.run_url, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/50703045307');
  assert.equal(production.inspect.main_commit, '3f397fda95ed2dd3dbc0eb40af56bddec712649f');
  assert.equal(production.inspect.live_code_sha256, 'R1blRjOeHUExzeYaVqWh/Ub0x2TJAJFuWopF1OhAyNc=');
  assert.equal(production.inspect.live_revision_id, '7d172b1f-f307-4a58-a231-b27c193d7d76');
  assert.equal(production.inspect.candidate_zip_sha256, '0fd07fd1e029d1e4d16a22935eacdb0959d40edc600dcb9c4baaba0b39b78f43');
  assert.equal(production.inspect.live_member_count, 6814);
  assert.equal(production.inspect.candidate_member_count, 6815);
  assert.equal(production.inspect.same, 235);
  assert.equal(production.inspect.changed, 3);
  assert.equal(production.inspect.added, 1);
  assert.equal(production.inspect.removed, 0);
  assert.deepEqual(production.inspect.dependency_counts, { live: 54, candidate: 54 });
  // The live package is the twenty-fifth apply's: nothing moved the code or the configuration in between.
  assert.equal(production.inspect.live_code_sha256, twentyFifth.applied.code_sha256_after);
  assert.equal(production.inspect.live_revision_id, twentyFifth.applied.revision_id_after);
  // The staging acceptance is the staging apply run that uploaded and verified this same candidate ZIP; main moved after it in
  // plan, record and test files only, so the ZIP hash is the same.
  assert.equal(production.inspect.staging_acceptance, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/50686024143');
  assert.equal(staging.applied.run_url, production.inspect.staging_acceptance);
  assert.equal(staging.applied.state, 'VERIFIED');
  assert.equal(staging.applied.candidate_zip_sha256, production.inspect.candidate_zip_sha256);
  assert.equal(Buffer.from(staging.applied.code_sha256_after, 'base64').toString('hex'), production.inspect.candidate_zip_sha256);
  assert.deepEqual(staging.applied.smoke, ['/health', '/db-health', '/db-readonly-validate']);
  for (const evidence of [
    '#2658', '#2659', '#2660', '#2661', '#2657', '#2665', '50702729959', '156455133717', 'DEPLOYMENT_COLLISION "apply plan members in order',
    '"DEPLOY db-readonly-validate.mjs TO PRODUCTION"', '"deploy the whole notes update and the checker together as one full production package"',
    '156471401371', 'BLOCKED with 4 problems', 'unlisted_change claimtitan.mjs e2be6e80... -> 55b465fe...', 'unlisted_change db-readonly-validate.mjs 3d85465f... -> 0ee4d194...',
    'unlisted_change index.mjs cae01f95... -> 842b8f85...', 'unlisted_add claimtitan-sync.mjs 1ccb2914...', 'there is no DEPLOYMENT_COLLISION', 'It is not drift',
    'history[23]', 'history[19]', 'history[15]', '80229bba3', '50658634192', 'rebuild-diff-production-50703045307', 'ops/production-lambda-rebuild.md step 5',
    'AWS_CLAIMTITAN_SYNC_ENABLED is set nowhere', 'expected_live_code_sha256 R1blRjOeHUExzeYaVqWh/Ub0x2TJAJFuWopF1OhAyNc=',
    'DEPLOY FULL API PACKAGE TO PRODUCTION, which the owner has not given', 'The apply has not run.', 'Planning only until applied', 'Not verified by this record',
    'nothing is applied to production', CT_NOTES_MANIFEST, VALIDATOR_SQL204_MANIFEST, 'history[24], verbatim',
  ]) {
    assert.ok(production.inspect.notes.includes(evidence), evidence);
  }
  // The rows: accepted is main's bytes; live is the bytes an earlier production section accepted and no later one changed.
  assert.deepEqual(Object.keys(production.members).sort(), [CT, VALIDATOR, INDEX].sort());
  assert.deepEqual(production.added, { [JOB]: mainBytes(JOB) });
  assert.deepEqual(production.removed, {});
  assert.deepEqual(production.dependencies, { added: {}, removed: {}, changed: {} });
  for (const name of [CT, VALIDATOR, INDEX]) assert.equal(production.members[name].accepted_sha256, mainBytes(name), name);
  assert.equal(production.members[CT].live_sha256, twentyFourth.added[CT]);
  assert.equal(production.members[INDEX].live_sha256, twentieth.members[INDEX].accepted_sha256);
  assert.equal(production.members[VALIDATOR].live_sha256, sixteenth.members[VALIDATOR].accepted_sha256);
  for (const name of [CT, INDEX]) assert.equal(twentyFifth.members[name], undefined, name);
  assert.equal(twentyFifth.members[VALIDATOR], undefined);
  // The same rows the manifests and the staging sections carry.
  assert.deepEqual(production.members[CT], { live_sha256: CT_NOTES.members[CT].live_sha256, accepted_sha256: CT_NOTES.members[CT].accepted_sha256 });
  assert.deepEqual(production.members[INDEX], { live_sha256: CT_NOTES_ROUTE.members[INDEX].live_sha256, accepted_sha256: CT_NOTES_ROUTE.members[INDEX].accepted_sha256 });
  assert.deepEqual(production.members[VALIDATOR], { live_sha256: VALIDATOR_SQL204.members[VALIDATOR].live_sha256, accepted_sha256: VALIDATOR_SQL204.members[VALIDATOR].accepted_sha256 });
  assert.deepEqual(production.members[VALIDATOR], staging.members[VALIDATOR]);
  assert.deepEqual(production.members[CT], fortySecond.members[CT]);
  assert.deepEqual(production.members[INDEX], fortySecond.members[INDEX]);
  assert.equal(production.added[JOB], fortySecond.added[JOB]);
  // The overlay plan was not changed by this section: the claimtitan.mjs and validator rows were planning-only REPLACEs on their
  // manifests, index.mjs is do_not_overlay, and the job file is not an overlay member. (The twenty-sixth production rebuild
  // record, 2026-12-21, then moved both rows on to expect the applied bytes and name its applied record: rebuild26RecordRowPre.)
  const overlayPlan = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/production-api-overlay-plan.json'), 'utf8'));
  for (const name of [CT, VALIDATOR]) {
    assert.equal(overlayPlan.members[name].manifest, REBUILD26_APPLIED_MANIFEST, name);
    assert.equal(overlayPlan.members[name].expected_live_sha256, production.members[name].accepted_sha256, name);
    assert.deepEqual(REBUILD26_APPLIED.members[name], { live_sha256: production.members[name].accepted_sha256, accepted_sha256: production.members[name].accepted_sha256, operation: 'replace', previous_manifest: name === CT ? CT_NOTES_MANIFEST : VALIDATOR_SQL204_MANIFEST }, name);
  }
  assert.equal(overlayPlan.members[CT].accepted_sha256, production.members[CT].accepted_sha256);
  assert.equal(rebuild26RecordRowPre(overlayPlan.members[CT]).manifest, CT_NOTES_MANIFEST);
  assert.equal(rebuild26RecordRowPre(overlayPlan.members[CT]).expected_live_sha256, production.members[CT].live_sha256);
  assert.equal(overlayPlan.members[VALIDATOR].accepted_sha256, production.members[VALIDATOR].accepted_sha256);
  assert.equal(rebuild26RecordRowPre(overlayPlan.members[VALIDATOR]).manifest, VALIDATOR_SQL204_MANIFEST);
  assert.equal(rebuild26RecordRowPre(overlayPlan.members[VALIDATOR]).expected_live_sha256, production.members[VALIDATOR].live_sha256);
  assert.equal(overlayPlan.members[JOB], undefined);
  // What the inspect read, replayed: against the applied twenty-fifth section, which lists only auth-financial-totp.mjs, the
  // three files are unlisted_change and the job file unlisted_add; the file that section listed is the same on both sides.
  const live = Object.fromEntries(Object.entries(production.members).map(([name, row]) => [name, row.live_sha256]));
  const candidate = { ...Object.fromEntries(Object.entries(production.members).map(([name, row]) => [name, row.accepted_sha256])), ...production.added };
  const carried = Object.fromEntries(Object.entries(twentyFifth.members).map(([name, row]) => [name, row.accepted_sha256]));
  assert.deepEqual(Object.keys(carried), ['auth-financial-totp.mjs']);
  const twentyFifthPlan = { environments: { production: twentyFifth } };
  const asInspected = evaluateRebuild({ plan: twentyFifthPlan, environment: 'production', liveMemberHashes: { ...live, ...carried }, candidateMemberHashes: { ...candidate, ...carried }, liveInventory: {}, candidateInventory: {} });
  assert.equal(asInspected.ok, false);
  const problems = asInspected.details.problems.map((p) => [p.code, p.reason, p.name, p.live_sha256 ?? null, p.candidate_sha256]).sort((a, b) => a[2].localeCompare(b[2]));
  assert.deepEqual(problems, [
    ['SOURCE_RECONCILIATION_REQUIRED', 'unlisted_add', JOB, null, candidate[JOB]],
    ['SOURCE_RECONCILIATION_REQUIRED', 'unlisted_change', CT, live[CT], candidate[CT]],
    ['SOURCE_RECONCILIATION_REQUIRED', 'unlisted_change', VALIDATOR, live[VALIDATOR], candidate[VALIDATOR]],
    ['SOURCE_RECONCILIATION_REQUIRED', 'unlisted_change', INDEX, live[INDEX], candidate[INDEX]],
  ]);
  // The section as committed makes the inspected live package READY; other live bytes and anything unlisted refuse.
  const result = evaluateRebuild({ plan: raw, environment: 'production', liveMemberHashes: { ...live, ...carried }, candidateMemberHashes: { ...candidate, ...carried }, liveInventory: {}, candidateInventory: {} });
  assert.equal(result.ok, true, result.message);
  assert.equal(result.details.state, 'READY');
  const drifted = evaluateRebuild({ plan: raw, environment: 'production', liveMemberHashes: { ...live, [CT]: 'c'.repeat(64) }, candidateMemberHashes: candidate, liveInventory: {}, candidateInventory: {} });
  assert.equal(drifted.ok, false);
  assert.equal(drifted.code, 'DEPLOYMENT_COLLISION');
  const extra = evaluateRebuild({ plan: raw, environment: 'production', liveMemberHashes: { ...live, 'check-endorsement.mjs': 'a'.repeat(64) }, candidateMemberHashes: { ...candidate, 'check-endorsement.mjs': 'b'.repeat(64) }, liveInventory: {}, candidateInventory: {} });
  assert.equal(extra.ok, false);
  assert.equal(extra.code, 'SOURCE_RECONCILIATION_REQUIRED');
  assert.deepEqual(extra.details.problems.map((p) => p.reason), ['unlisted_change']);
  const extraAdd = evaluateRebuild({ plan: raw, environment: 'production', liveMemberHashes: live, candidateMemberHashes: { ...candidate, 'bedrock.mjs': 'a'.repeat(64) }, liveInventory: {}, candidateInventory: {} });
  assert.equal(extraAdd.ok, false);
  assert.deepEqual(extraAdd.details.problems.map((p) => p.reason), ['unlisted_add']);
  const dep = evaluateRebuild({ plan: raw, environment: 'production', liveMemberHashes: live, candidateMemberHashes: candidate, liveInventory: { 'node_modules/@smithy/types': '4.17.2' }, candidateInventory: { 'node_modules/@smithy/types': '4.22.0' } });
  assert.equal(dep.ok, false);
  assert.equal(dep.code, 'SOURCE_RECONCILIATION_REQUIRED');
  assert.deepEqual(dep.details.problems.map((p) => p.reason), ['unlisted_dependency_change']);
});

test('the production history keeps the twenty-fifth section (inspect 50636331779, apply 50640294506): the login-only MFA rebuild (1 changed, 0 added, 0 removed, no dependency change), the candidate the staging apply 50632985471 verified', () => {
  const raw = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/lambda-rebuild-plan.json'), 'utf8'));
  // The twenty-sixth section (inspect 50703045307) moved the twenty-fifth into history[24] verbatim.
  const histP = raw.environments.production.history;
  const production = histP[24];
  const twentyFourth = histP[23];
  const twentieth = histP[19];
  // The staging section it rests on: the forty-first (apply 50632985471, the staging acceptance, this same ZIP), history[40]
  // since the forty-second (inspect 50656194341) moved it there.
  const staging = raw.environments.staging.history[40];
  assert.equal(staging.inspect.run_id, '50629870113');
  assert.equal(staging.applied.run_id, '50632985471');
  const NAME = 'auth-financial-totp.mjs';
  // Applied 2026-12-20 (run 50640294506, job 156258747786) with the approval phrase "DEPLOY FULL API PACKAGE TO PRODUCTION",
  // from the staging reference the section names.
  assert.equal(production.status, 'applied');
  assert.equal(production.applied.run_id, '50640294506');
  assert.equal(production.applied.run_url, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/50640294506');
  assert.equal(production.applied.main_commit, '80229bba3404575d362dbedb620701d43a7eb663');
  assert.equal(production.applied.approval_phrase, 'DEPLOY FULL API PACKAGE TO PRODUCTION');
  assert.equal(production.applied.staging_acceptance, production.inspect.staging_acceptance);
  assert.equal(production.applied.code_sha256_before, production.inspect.live_code_sha256);
  assert.equal(production.applied.revision_id_before, production.inspect.live_revision_id);
  assert.equal(production.applied.candidate_zip_sha256, production.inspect.candidate_zip_sha256);
  assert.equal(production.applied.code_sha256_after, 'R1blRjOeHUExzeYaVqWh/Ub0x2TJAJFuWopF1OhAyNc=');
  // The after read and the verify step's RevisionId, not the in-progress one the update returned (2470d039...).
  assert.equal(production.applied.revision_id_after, '7d172b1f-f307-4a58-a231-b27c193d7d76');
  assert.equal(production.applied.applied_at, '2026-12-20T14:55:28.561Z');
  assert.equal(production.applied.state, 'VERIFIED');
  assert.deepEqual(production.applied.smoke, ['/health', '/db-health']);
  // A Lambda CodeSha256 is the base64 of the package's SHA-256: production runs the candidate ZIP, the package the staging
  // acceptance apply ran (the forty-first staging section).
  assert.equal(Buffer.from(production.applied.code_sha256_after, 'base64').toString('hex'), production.applied.candidate_zip_sha256);
  assert.equal(production.applied.code_sha256_after, staging.applied.code_sha256_after);
  for (const evidence of ['#2654', '80229bba3', '5bef926f', '156258747786', '24 of 24', 'github-production-rebuild-50640294506', '7308a4e967bccb7582fc963b095e933a9427597e83124c9c54ea04bd5b4f3f9c', '2470d039-d19a-4844-861f-31942a5e9690', '445963274732373c75908d23ebca49ffc3be7ecd15cd0d47646309d8443f49ae', 'same 61 variable names', '6814 members', 'answered 200 ok for /health and /db-health', '50640749029', 'needs a plan reconcile PR', 'Not verified by this record']) {
    assert.ok(production.applied.notes.includes(evidence), evidence);
  }
  // The configuration hash is the twenty-fourth apply's: the configuration did not change.
  assert.ok(twentyFourth.applied.notes.includes('445963274732373c75908d23ebca49ffc3be7ecd15cd0d47646309d8443f49ae'));
  assert.equal(production.function_name, 'checksops-production-prep-api');
  assert.equal(production.history, undefined);
  assert.equal(histP.length, 25);
  assert.equal(twentyFourth.inspect.run_id, '50564950840');
  assert.equal(twentyFourth.status, 'applied');
  assert.equal(twentyFourth.applied.run_id, '50566338369');
  assert.equal(twentieth.applied.run_id, '50322408537');
  assert.equal(production.inspect.run_id, '50636331779');
  assert.equal(production.inspect.run_url, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/50636331779');
  assert.equal(production.inspect.main_commit, '994e7f54370dd1b88c1cbba87b1e5ebe2ad5189b');
  assert.equal(production.inspect.live_code_sha256, 'GSR7aNAYaOBq1cFKf1f3noVz79jrv1oLIo4nhoBMicI=');
  assert.equal(production.inspect.live_revision_id, 'de6514a6-8674-48f7-91be-0042bfcdbf32');
  assert.equal(production.inspect.candidate_zip_sha256, '4756e546339e1d4131cde61a56a5a1fd46f4c764c900916e5a8a45d4e840c8d7');
  assert.equal(production.inspect.live_member_count, 6814);
  assert.equal(production.inspect.candidate_member_count, 6814);
  assert.equal(production.inspect.same, 237);
  assert.equal(production.inspect.changed, 1);
  assert.equal(production.inspect.added, 0);
  assert.equal(production.inspect.removed, 0);
  assert.deepEqual(production.inspect.dependency_counts, { live: 54, candidate: 54 });
  // The live package is the twenty-fourth apply's: nothing moved the code or the configuration in between.
  assert.equal(production.inspect.live_code_sha256, twentyFourth.applied.code_sha256_after);
  assert.equal(production.inspect.live_revision_id, twentyFourth.applied.revision_id_after);
  // The staging acceptance is the staging apply run that uploaded and verified this same candidate ZIP, built from the same main.
  assert.equal(production.inspect.staging_acceptance, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/50632985471');
  assert.equal(staging.applied.run_url, production.inspect.staging_acceptance);
  assert.equal(staging.applied.state, 'VERIFIED');
  assert.equal(staging.applied.main_commit, production.inspect.main_commit);
  assert.equal(staging.applied.candidate_zip_sha256, production.inspect.candidate_zip_sha256);
  assert.equal(staging.inspect.candidate_zip_sha256, production.inspect.candidate_zip_sha256);
  assert.equal(Buffer.from(staging.applied.code_sha256_after, 'base64').toString('hex'), production.inspect.candidate_zip_sha256);
  for (const evidence of [
    '#2649', '1f6a803ee', '"Only login"', '"Merge"', '"DEPLOY FULL API PACKAGE TO STAGING"', '50633492488', '"Staging works, go to production"',
    '156246303789', 'BLOCKED with 1 problem', 'SOURCE_RECONCILIATION_REQUIRED unlisted_change auth-financial-totp.mjs d9aa4f9a... -> a5e4489c...',
    'there is no DEPLOYMENT_COLLISION', 'among the 237 same', 'It is not drift', 'history[23]', '6b8c71d14', 'No SQL goes with this rebuild',
    'rebuild-diff-production-50636331779', 'ops/production-lambda-rebuild.md step 5', 'ops/production-spa-deploy.md',
    'expected_live_code_sha256 GSR7aNAYaOBq1cFKf1f3noVz79jrv1oLIo4nhoBMicI=', 'DEPLOY FULL API PACKAGE TO PRODUCTION, which the owner has not given',
    'Planning only until applied', 'Not verified by this record', 'nothing is applied to production', LOGIN_ONLY_MANIFEST,
  ]) {
    assert.ok(production.inspect.notes.includes(evidence), evidence);
  }
  const section = production;
  assert.deepEqual(Object.keys(section.members), [NAME]);
  assert.deepEqual(section.added, {});
  assert.deepEqual(section.removed, {});
  assert.deepEqual(section.dependencies, { added: {}, removed: {}, changed: {} });
  assert.equal(LOGIN_ONLY.deploy_authorized, false);
  // The row is the forty-first staging section's: accepted is main's bytes, live is the bytes the twentieth production section
  // accepted (the wallet top-up robot rebuild), which no later production section changed.
  assert.deepEqual(section.members[NAME], staging.members[NAME]);
  assert.equal(section.members[NAME].accepted_sha256, mainBytes(NAME));
  assert.equal(section.members[NAME].live_sha256, twentieth.members[NAME].accepted_sha256);
  assert.deepEqual(section.members[NAME], { live_sha256: LOGIN_ONLY.members[NAME].live_sha256, accepted_sha256: LOGIN_ONLY.members[NAME].accepted_sha256 });
  for (const other of histP.slice(20, 24)) assert.equal(other.members?.[NAME], undefined, other.inspect?.run_id);
  // The overlay row: the REPLACE on the login-only manifest, planning only.
  const overlayPlan = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/production-api-overlay-plan.json'), 'utf8'));
  assert.equal(overlayPlan.members[NAME].operation, 'replace');
  assert.equal(overlayPlan.members[NAME].accepted_sha256, section.members[NAME].accepted_sha256);
  assert.equal(overlayPlan.members[NAME].expected_live_sha256, section.members[NAME].live_sha256);
  assert.equal(overlayPlan.members[NAME].manifest, LOGIN_ONLY_MANIFEST);
  // What the inspect read, replayed: against the applied twenty-fourth section, which does not list auth-financial-totp.mjs, it
  // is an unlisted_change; the two files that section listed are the same on both sides.
  const live = { [NAME]: section.members[NAME].live_sha256 };
  const candidate = { [NAME]: section.members[NAME].accepted_sha256 };
  const carried = {
    ...Object.fromEntries(Object.entries(twentyFourth.members).map(([name, row]) => [name, row.accepted_sha256])),
    ...twentyFourth.added,
  };
  assert.equal(Object.keys(carried).length, 2);
  const twentyFourthPlan = { environments: { production: twentyFourth } };
  const asInspected = evaluateRebuild({ plan: twentyFourthPlan, environment: 'production', liveMemberHashes: { ...live, ...carried }, candidateMemberHashes: { ...candidate, ...carried }, liveInventory: {}, candidateInventory: {} });
  assert.equal(asInspected.ok, false);
  assert.deepEqual(asInspected.details.problems.map((p) => [p.code, p.reason, p.name, p.live_sha256, p.candidate_sha256]), [['SOURCE_RECONCILIATION_REQUIRED', 'unlisted_change', NAME, live[NAME], candidate[NAME]]]);
  // The section as committed made the inspected live package READY; other live bytes and anything unlisted refuse.
  const twentyFifthPlan = { environments: { production } };
  const result = evaluateRebuild({ plan: twentyFifthPlan, environment: 'production', liveMemberHashes: { ...live, ...carried }, candidateMemberHashes: { ...candidate, ...carried }, liveInventory: {}, candidateInventory: {} });
  assert.equal(result.ok, true, result.message);
  assert.equal(result.details.state, 'READY');
  const drifted = evaluateRebuild({ plan: twentyFifthPlan, environment: 'production', liveMemberHashes: { ...live, [NAME]: 'c'.repeat(64) }, candidateMemberHashes: candidate, liveInventory: {}, candidateInventory: {} });
  assert.equal(drifted.ok, false);
  assert.equal(drifted.code, 'DEPLOYMENT_COLLISION');
  const extra = evaluateRebuild({ plan: twentyFifthPlan, environment: 'production', liveMemberHashes: { ...live, 'check-endorsement.mjs': 'a'.repeat(64) }, candidateMemberHashes: { ...candidate, 'check-endorsement.mjs': 'b'.repeat(64) }, liveInventory: {}, candidateInventory: {} });
  assert.equal(extra.ok, false);
  assert.equal(extra.code, 'SOURCE_RECONCILIATION_REQUIRED');
  assert.deepEqual(extra.details.problems.map((p) => p.reason), ['unlisted_change']);
  const extraAdd = evaluateRebuild({ plan: twentyFifthPlan, environment: 'production', liveMemberHashes: live, candidateMemberHashes: { ...candidate, 'bedrock.mjs': 'a'.repeat(64) }, liveInventory: {}, candidateInventory: {} });
  assert.equal(extraAdd.ok, false);
  assert.deepEqual(extraAdd.details.problems.map((p) => p.reason), ['unlisted_add']);
  const dep = evaluateRebuild({ plan: twentyFifthPlan, environment: 'production', liveMemberHashes: live, candidateMemberHashes: candidate, liveInventory: { 'node_modules/@smithy/types': '4.17.2' }, candidateInventory: { 'node_modules/@smithy/types': '4.22.0' } });
  assert.equal(dep.ok, false);
  assert.equal(dep.code, 'SOURCE_RECONCILIATION_REQUIRED');
  assert.deepEqual(dep.details.problems.map((p) => p.reason), ['unlisted_dependency_change']);
});

test('the production history keeps the twenty-fourth section (inspect 50564950840, apply 50566338369): the ClaimTitan connection API and production-prep fix rebuild (1 changed, 1 added, 0 removed, no dependency change), the candidate the staging apply 50562823838 verified', () => {
  const raw = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/lambda-rebuild-plan.json'), 'utf8'));
  // The twenty-fifth section (inspect 50636331779) moved the twenty-fourth into history[23] verbatim.
  const histP = raw.environments.production.history;
  const production = histP[23];
  const twentyThird = histP[22];
  const twentieth = histP[19];
  // The staging sections it rests on: the fortieth (apply 50562823838, the staging acceptance, this same ZIP) and the
  // thirty-ninth (apply 50534864451, which put app-services.mjs's new bytes on staging first).
  // (The fortieth is history[39] since the forty-first staging section, inspect 50629870113, moved it there.)
  const staging = raw.environments.staging.history[39];
  const thirtyNinth = raw.environments.staging.history[38];
  assert.equal(staging.applied.run_id, '50562823838');
  assert.equal(thirtyNinth.applied.run_id, '50534864451');
  const ROUTER = 'app-services.mjs';
  const ADD = 'claimtitan.mjs';
  // Applied 2026-12-20 (run 50566338369, job 156028009692) with the approval phrase "DEPLOY FULL API PACKAGE TO PRODUCTION",
  // from the staging reference the section names.
  assert.equal(production.status, 'applied');
  assert.equal(production.applied.run_id, '50566338369');
  assert.equal(production.applied.run_url, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/50566338369');
  assert.equal(production.applied.main_commit, '6b8c71d1420a38eeb3591a636ad5976eea93556f');
  assert.equal(production.applied.approval_phrase, 'DEPLOY FULL API PACKAGE TO PRODUCTION');
  assert.equal(production.applied.staging_acceptance, production.inspect.staging_acceptance);
  assert.equal(production.applied.code_sha256_before, production.inspect.live_code_sha256);
  assert.equal(production.applied.revision_id_before, production.inspect.live_revision_id);
  assert.equal(production.applied.candidate_zip_sha256, production.inspect.candidate_zip_sha256);
  assert.equal(production.applied.code_sha256_after, 'GSR7aNAYaOBq1cFKf1f3noVz79jrv1oLIo4nhoBMicI=');
  // The after read and the verify step's RevisionId, not the in-progress one the update returned (b15e720b...).
  assert.equal(production.applied.revision_id_after, 'de6514a6-8674-48f7-91be-0042bfcdbf32');
  assert.equal(production.applied.applied_at, '2026-12-20T01:42:53.928Z');
  assert.equal(production.applied.state, 'VERIFIED');
  assert.deepEqual(production.applied.smoke, ['/health', '/db-health']);
  // A Lambda CodeSha256 is the base64 of the package's SHA-256: production runs the candidate ZIP, the package the staging
  // acceptance apply ran (the fortieth staging section, staging's current one).
  assert.equal(Buffer.from(production.applied.code_sha256_after, 'base64').toString('hex'), production.applied.candidate_zip_sha256);
  assert.equal(production.applied.code_sha256_after, staging.applied.code_sha256_after);
  for (const evidence of ['#2643', '6b8c71d14', '884a57b6', '156028009692', '24 of 24', 'github-production-rebuild-50566338369', 'ca717c39fb5d32b11c9b636fa318165907b6f04511e543979af2adab3e157a7f', 'b15e720b-951f-4e60-b846-61b695596efe', '445963274732373c75908d23ebca49ffc3be7ecd15cd0d47646309d8443f49ae', 'same 61 variable names', '6814 members', 'answered 200 ok for /health and /db-health', 'need a plan reconcile PR', 'Not verified by this record']) {
    assert.ok(production.applied.notes.includes(evidence), evidence);
  }
  // The configuration hash is the twenty-third apply's: the configuration did not change.
  assert.ok(twentyThird.applied.notes.includes('445963274732373c75908d23ebca49ffc3be7ecd15cd0d47646309d8443f49ae'));
  assert.equal(production.function_name, 'checksops-production-prep-api');
  assert.equal(production.history, undefined);
  assert.equal(histP.length, 25);
  assert.equal(twentyThird.inspect.run_id, '50495398763');
  assert.equal(twentyThird.status, 'applied');
  assert.equal(twentyThird.applied.run_id, '50499277181');
  assert.equal(twentieth.applied.run_id, '50322408537');
  assert.equal(production.inspect.run_id, '50564950840');
  assert.equal(production.inspect.run_url, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/50564950840');
  assert.equal(production.inspect.main_commit, 'd06fc783427012ae1eb320084ba2955ede3e0963');
  assert.equal(production.inspect.live_code_sha256, 'unEElBXFmxNuoSm7deK1YQlm18AUln82z1SJvd0f0i4=');
  assert.equal(production.inspect.live_revision_id, 'd9a26a15-c901-4233-a474-a2db1382cc83');
  assert.equal(production.inspect.candidate_zip_sha256, '19247b68d01868e06ad5c14a7f57f79e8573efd8ebbf5a0b228e2786804c89c2');
  assert.equal(production.inspect.live_member_count, 6813);
  assert.equal(production.inspect.candidate_member_count, 6814);
  assert.equal(production.inspect.same, 236);
  assert.equal(production.inspect.changed, 1);
  assert.equal(production.inspect.added, 1);
  assert.equal(production.inspect.removed, 0);
  assert.deepEqual(production.inspect.dependency_counts, { live: 54, candidate: 54 });
  // The live package is the twenty-third apply's: nothing moved the code or the configuration in between.
  assert.equal(production.inspect.live_code_sha256, twentyThird.applied.code_sha256_after);
  assert.equal(production.inspect.live_revision_id, twentyThird.applied.revision_id_after);
  // The staging acceptance is the staging apply run that uploaded and verified this same candidate ZIP. It was built from main
  // 63560dfa5 and this inspect from d06fc7834: aws/functions/api is identical at both (the notes record the comparison), and
  // both produced the same candidate ZIP.
  assert.equal(production.inspect.staging_acceptance, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/50562823838');
  assert.equal(staging.applied.run_url, production.inspect.staging_acceptance);
  assert.equal(staging.applied.state, 'VERIFIED');
  assert.equal(staging.applied.main_commit, '63560dfa5622f6cf16076e843401a191181c7785');
  assert.notEqual(staging.applied.main_commit, production.inspect.main_commit);
  assert.equal(staging.applied.candidate_zip_sha256, production.inspect.candidate_zip_sha256);
  assert.equal(staging.inspect.candidate_zip_sha256, production.inspect.candidate_zip_sha256);
  assert.equal(Buffer.from(staging.applied.code_sha256_after, 'base64').toString('hex'), production.inspect.candidate_zip_sha256);
  assert.equal(thirtyNinth.applied.state, 'VERIFIED');
  for (const evidence of [
    '#2631', '4d894956c', '#2638', '2eaf03d18', '"start the ClaimTitan API routes PR"', '"Start the production rollout"', '"Merge 2638 when green"',
    'inspect 50557117764', '"DEPLOY FULL API PACKAGE TO STAGING"', '156023733604', 'BLOCKED with 2 problems',
    'SOURCE_RECONCILIATION_REQUIRED unlisted_change app-services.mjs f8f34cfe... -> 50d3b0c7...', 'unlisted_add claimtitan.mjs e2be6e80...',
    'there is no DEPLOYMENT_COLLISION', 'among the 236 same', 'It is not drift', 'history[22]', '69a77734e', '50562946713',
    'record #2622', '(#2630)', 'No SQL goes with this rebuild', 'rebuild-diff-production-50564950840', 'ops/production-lambda-rebuild.md step 5',
    'expected_live_code_sha256 unEElBXFmxNuoSm7deK1YQlm18AUln82z1SJvd0f0i4=', 'DEPLOY FULL API PACKAGE TO PRODUCTION, which the owner has not given',
    'Planning only until applied', 'Not verified by this record', 'nothing is applied to production', CLAIMTITAN_MANIFEST, CT_PREP_MANIFEST,
  ]) {
    assert.ok(production.inspect.notes.includes(evidence), evidence);
  }
  const section = production;
  assert.deepEqual(Object.keys(section.members), [ROUTER]);
  assert.deepEqual(Object.keys(section.added), [ADD]);
  assert.deepEqual(section.removed, {});
  assert.deepEqual(section.dependencies, { added: {}, removed: {}, changed: {} });
  assert.equal(CLAIMTITAN.deploy_authorized, false);
  assert.equal(CT_PREP.deploy_authorized, false);
  // The router row is the thirty-ninth staging section's: accepted is main's bytes, live is the bytes the twentieth production
  // section accepted. The ADD is main's bytes, the production-prep fix's, which the fortieth staging section accepted.
  assert.deepEqual(section.members[ROUTER], thirtyNinth.members[ROUTER]);
  assert.equal(section.members[ROUTER].accepted_sha256, mainBytes(ROUTER));
  assert.equal(section.members[ROUTER].live_sha256, twentieth.members[ROUTER].accepted_sha256);
  assert.equal(claimTitanBefore(ROUTER, mainBytes(ROUTER)), section.members[ROUTER].live_sha256);
  // (Main's bytes read before the ClaimTitan notes API plan, 2026-12-20, planning only, which moved claimtitan.mjs on.)
  assert.equal(section.added[ADD], ctNotesBefore(ADD, mainBytes(ADD)));
  assert.equal(section.added[ADD], staging.members[ADD].accepted_sha256);
  assert.equal(section.added[ADD], CT_PREP.members[ADD].accepted_sha256);
  for (const other of histP.slice(0, 23)) {
    assert.notEqual(other.members?.[ROUTER]?.accepted_sha256, mainBytes(ROUTER), other.inspect?.run_id);
    for (const where of ['members', 'added', 'removed']) assert.equal(other[where]?.[ADD], undefined, `${where} ${other.inspect?.run_id}`);
  }
  // The overlay rows: the router REPLACE on the ClaimTitan manifest, the ADD on the production-prep fix's.
  const overlayPlan = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/production-api-overlay-plan.json'), 'utf8'));
  assert.equal(overlayPlan.members[ROUTER].operation, 'replace');
  assert.equal(overlayPlan.members[ROUTER].accepted_sha256, section.members[ROUTER].accepted_sha256);
  // (The row as planned, read before the twenty-fourth production rebuild record, 2026-12-20, which records this section's
  // apply: rebuild24RecordRowPre. The committed row expects the applied bytes and names the applied record, chained to the
  // planning manifest; the ADD row keeps its planning row.)
  const plannedRouter = rebuild24RecordRowPre(overlayPlan.members[ROUTER]);
  assert.equal(plannedRouter.expected_live_sha256, section.members[ROUTER].live_sha256);
  assert.equal(plannedRouter.manifest, CLAIMTITAN_MANIFEST);
  assert.deepEqual(overlayPlan.members[ROUTER], { ...plannedRouter, expected_live_sha256: section.members[ROUTER].accepted_sha256, manifest: REBUILD24_APPLIED_MANIFEST });
  assert.deepEqual(REBUILD24_APPLIED.members[ROUTER], { live_sha256: section.members[ROUTER].accepted_sha256, accepted_sha256: section.members[ROUTER].accepted_sha256, operation: 'replace', previous_manifest: CLAIMTITAN_MANIFEST });
  assert.deepEqual(REBUILD24_APPLIED.members[ADD], { live_sha256: section.added[ADD], accepted_sha256: section.added[ADD], operation: 'add', previous_manifest: CT_PREP_MANIFEST });
  // (The ADD row read before the ClaimTitan notes API plan, 2026-12-20, planning only, which made it a REPLACE from these
  // applied bytes: ctNotesRowPre.)
  const plannedAdd = ctNotesRowPre(overlayPlan.members[ADD]);
  // (Read before the twenty-sixth production rebuild record, 2026-12-21, which moved the row on to expect the notes bytes.)
  assert.equal(rebuild26RecordRowPre(overlayPlan.members[ADD]).expected_live_sha256, section.added[ADD]);
  assert.equal(plannedAdd.operation, 'add');
  assert.equal(plannedAdd.accepted_sha256, section.added[ADD]);
  assert.equal(plannedAdd.expected_live_sha256, null);
  assert.equal(plannedAdd.manifest, CT_PREP_MANIFEST);
  // What the inspect read, replayed: against the applied twenty-third section, which lists neither file, the router is an
  // unlisted_change and claimtitan.mjs an unlisted_add; the four files that section listed are the same on both sides.
  const live = { [ROUTER]: section.members[ROUTER].live_sha256 };
  const candidate = { [ROUTER]: section.members[ROUTER].accepted_sha256, [ADD]: section.added[ADD] };
  const carried = {
    ...Object.fromEntries(Object.entries(twentyThird.members).map(([name, row]) => [name, row.accepted_sha256])),
    ...twentyThird.added,
  };
  assert.equal(Object.keys(carried).length, 4);
  const twentyThirdPlan = { environments: { production: twentyThird } };
  const asInspected = evaluateRebuild({ plan: twentyThirdPlan, environment: 'production', liveMemberHashes: { ...live, ...carried }, candidateMemberHashes: { ...candidate, ...carried }, liveInventory: {}, candidateInventory: {} });
  assert.equal(asInspected.ok, false);
  assert.deepEqual(asInspected.details.problems.map((p) => [p.code, p.reason, p.name]).sort(), [['SOURCE_RECONCILIATION_REQUIRED', 'unlisted_add', ADD], ['SOURCE_RECONCILIATION_REQUIRED', 'unlisted_change', ROUTER]]);
  for (const problem of asInspected.details.problems) {
    assert.equal(problem.candidate_sha256, candidate[problem.name]);
    if (problem.reason === 'unlisted_change') assert.equal(problem.live_sha256, live[problem.name]);
  }
  // The plan as committed makes the inspected live package READY; other live bytes and anything unlisted refuse.
  const twentyFourthPlan = { environments: { production } };
  const result = evaluateRebuild({ plan: twentyFourthPlan, environment: 'production', liveMemberHashes: { ...live, ...carried }, candidateMemberHashes: { ...candidate, ...carried }, liveInventory: {}, candidateInventory: {} });
  assert.equal(result.ok, true, result.message);
  assert.equal(result.details.state, 'READY');
  const drifted = evaluateRebuild({ plan: twentyFourthPlan, environment: 'production', liveMemberHashes: { ...live, [ROUTER]: 'c'.repeat(64) }, candidateMemberHashes: candidate, liveInventory: {}, candidateInventory: {} });
  assert.equal(drifted.ok, false);
  assert.equal(drifted.code, 'DEPLOYMENT_COLLISION');
  const liveAdd = evaluateRebuild({ plan: twentyFourthPlan, environment: 'production', liveMemberHashes: { ...live, [ADD]: 'd'.repeat(64) }, candidateMemberHashes: candidate, liveInventory: {}, candidateInventory: {} });
  assert.equal(liveAdd.ok, false);
  const extra = evaluateRebuild({ plan: twentyFourthPlan, environment: 'production', liveMemberHashes: { ...live, 'check-endorsement.mjs': 'a'.repeat(64) }, candidateMemberHashes: { ...candidate, 'check-endorsement.mjs': 'b'.repeat(64) }, liveInventory: {}, candidateInventory: {} });
  assert.equal(extra.ok, false);
  assert.equal(extra.code, 'SOURCE_RECONCILIATION_REQUIRED');
  assert.deepEqual(extra.details.problems.map((p) => p.reason), ['unlisted_change']);
  const extraAdd = evaluateRebuild({ plan: twentyFourthPlan, environment: 'production', liveMemberHashes: live, candidateMemberHashes: { ...candidate, 'bedrock.mjs': 'a'.repeat(64) }, liveInventory: {}, candidateInventory: {} });
  assert.equal(extraAdd.ok, false);
  assert.deepEqual(extraAdd.details.problems.map((p) => p.reason), ['unlisted_add']);
  const dep = evaluateRebuild({ plan: twentyFourthPlan, environment: 'production', liveMemberHashes: live, candidateMemberHashes: candidate, liveInventory: { 'node_modules/@smithy/types': '4.17.2' }, candidateInventory: { 'node_modules/@smithy/types': '4.22.0' } });
  assert.equal(dep.ok, false);
  assert.equal(dep.code, 'SOURCE_RECONCILIATION_REQUIRED');
  assert.deepEqual(dep.details.problems.map((p) => p.reason), ['unlisted_dependency_change']);
});

test('the production history keeps the twenty-third section (inspect 50495398763, apply 50499277181): the partner saved Moov account, Procore side panel and pull early wait rebuild (4 changed, 0 added, 0 removed, no dependency change), the candidate the staging apply 50491913609 verified', () => {
  const raw = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/lambda-rebuild-plan.json'), 'utf8'));
  // The twenty-fourth section (inspect 50564950840) moved the twenty-third into history[22] verbatim.
  const histP = raw.environments.production.history;
  const production = histP[22];
  const twentySecond = histP[21];
  const twentieth = histP[19];
  const nineteenth = histP[18];
  const twentyThirdPlan = { environments: { production } };
  // The staging sections it rests on: the thirty-eighth (apply 50491913609, the staging acceptance, this same ZIP) and the
  // thirty-seventh (apply 50439148394, which put procore.mjs's and moov-send.mjs's new bytes on staging first). The
  // thirty-ninth staging section (inspect 50532731043) moved the thirty-eighth into history[37] verbatim.
  const staging = raw.environments.staging.history[37];
  const thirtySeventh = raw.environments.staging.history[36];
  assert.equal(staging.applied.run_id, '50491913609');
  assert.equal(thirtySeventh.applied.run_id, '50439148394');
  const PANEL = 'procore.mjs';
  const SEND = 'providers/production/moov-send.mjs';
  const PLAN = 'wallet-topup-plan.mjs';
  const ROBOT = 'wallet-topup.mjs';
  // Applied 2026-12-19 (run 50499277181, job 155818784401) with the approval phrase "DEPLOY FULL API PACKAGE TO PRODUCTION",
  // from the staging reference the section names.
  assert.equal(production.status, 'applied');
  assert.equal(production.applied.run_id, '50499277181');
  assert.equal(production.applied.run_url, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/50499277181');
  assert.equal(production.applied.main_commit, '69a77734ecc4293cac70ca33b048916da174f732');
  assert.equal(production.applied.approval_phrase, 'DEPLOY FULL API PACKAGE TO PRODUCTION');
  assert.equal(production.applied.staging_acceptance, production.inspect.staging_acceptance);
  assert.equal(production.applied.code_sha256_before, production.inspect.live_code_sha256);
  assert.equal(production.applied.revision_id_before, production.inspect.live_revision_id);
  assert.equal(production.applied.candidate_zip_sha256, production.inspect.candidate_zip_sha256);
  assert.equal(production.applied.code_sha256_after, 'unEElBXFmxNuoSm7deK1YQlm18AUln82z1SJvd0f0i4=');
  // The after read and the verify step's RevisionId, not the in-progress one the update returned (978d88b0...).
  assert.equal(production.applied.revision_id_after, 'd9a26a15-c901-4233-a474-a2db1382cc83');
  assert.equal(production.applied.applied_at, '2026-12-19T14:32:07.174Z');
  assert.equal(production.applied.state, 'VERIFIED');
  assert.deepEqual(production.applied.smoke, ['/health', '/db-health']);
  // A Lambda CodeSha256 is the base64 of the package's SHA-256: production runs the candidate ZIP, the package the staging
  // acceptance apply ran (the thirty-eighth staging section, staging's current one).
  assert.equal(Buffer.from(production.applied.code_sha256_after, 'base64').toString('hex'), production.applied.candidate_zip_sha256);
  assert.equal(production.applied.code_sha256_after, staging.applied.code_sha256_after);
  for (const evidence of ['#2616', '69a77734e', '739b9331', '155818784401', '24 of 24', 'github-production-rebuild-50499277181', 'a137cc155c510cd3fd25bf94cefce5fe88f3b35caf96813a42ec71b295d7722e', '978d88b0-6b24-482f-a93d-6e328ddf4f21', '445963274732373c75908d23ebca49ffc3be7ecd15cd0d47646309d8443f49ae', 'same 61 variable names', '6813 members', '"Merge the plan PR when green"', 'answered 200 ok for /health and /db-health', 'need a plan reconcile PR', 'Not verified by this record']) {
    assert.ok(production.applied.notes.includes(evidence), evidence);
  }
  // The configuration hash is the twenty-second apply's: the configuration did not change.
  assert.ok(twentySecond.applied.notes.includes('445963274732373c75908d23ebca49ffc3be7ecd15cd0d47646309d8443f49ae'));
  assert.equal(production.function_name, 'checksops-production-prep-api');
  assert.equal(histP.length, 25);
  assert.equal(twentySecond.inspect.run_id, '50402561398');
  assert.equal(twentySecond.status, 'applied');
  assert.equal(twentySecond.applied.run_id, '50414573691');
  assert.equal(twentieth.inspect.run_id, '50316872565');
  assert.equal(nineteenth.inspect.run_id, '50119923177');
  assert.equal(production.inspect.run_id, '50495398763');
  assert.equal(production.inspect.run_url, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/50495398763');
  assert.equal(production.inspect.main_commit, '10ea376c2464c294e2772f5901203804081c0e75');
  assert.equal(production.inspect.live_code_sha256, 'x+Rk2J1Nq+XAa0pe+uk3WjMZp91rIqQ94QEhpr7LgJw=');
  assert.equal(production.inspect.live_revision_id, '1a993a93-7b36-4249-baa1-abec4d2133b7');
  assert.equal(production.inspect.candidate_zip_sha256, 'ba71049415c59b136ea129bb75e2b5610966d7c014967f36cf5489bddd1fd22e');
  assert.equal(production.inspect.live_member_count, 6813);
  assert.equal(production.inspect.candidate_member_count, 6813);
  assert.equal(production.inspect.same, 233);
  assert.equal(production.inspect.changed, 4);
  assert.equal(production.inspect.added, 0);
  assert.equal(production.inspect.removed, 0);
  assert.deepEqual(production.inspect.dependency_counts, { live: 54, candidate: 54 });
  // The live package is the twenty-second apply's: nothing moved the code or the configuration in between.
  assert.equal(production.inspect.live_code_sha256, twentySecond.applied.code_sha256_after);
  assert.equal(production.inspect.live_revision_id, twentySecond.applied.revision_id_after);
  // The staging acceptance is the staging apply run that uploaded and verified this same candidate ZIP. It was built from main
  // 130d102d5 and this inspect from 10ea376c2: aws/functions/api is identical at both (the notes record the comparison), and
  // both produced the same candidate ZIP.
  assert.equal(production.inspect.staging_acceptance, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/50491913609');
  assert.equal(staging.applied.run_url, production.inspect.staging_acceptance);
  assert.equal(staging.applied.state, 'VERIFIED');
  assert.equal(staging.applied.main_commit, '130d102d58d5e06d83661ecce03605fffd851742');
  assert.notEqual(staging.applied.main_commit, production.inspect.main_commit);
  assert.equal(staging.applied.candidate_zip_sha256, production.inspect.candidate_zip_sha256);
  assert.equal(staging.inspect.candidate_zip_sha256, production.inspect.candidate_zip_sha256);
  assert.equal(Buffer.from(staging.applied.code_sha256_after, 'base64').toString('hex'), production.inspect.candidate_zip_sha256);
  assert.equal(thirtySeventh.applied.state, 'VERIFIED');
  for (const evidence of [
    '#2604', 'd7c92b1b2', '#2552', 'f763cd020', '#2610', 'e6d129f64', '"Create the fix"', '"Merge PR 2604 when green and deploy to staging"',
    '"Merge PR 2610 and deploy to staging"', '"Yes" to "Start the production steps for SQL 203 and the auto pull change?"',
    '"Then start the production deploy plan"', '"Merge the plan PR when green"', '"DEPLOY FULL API PACKAGE TO STAGING"', '155806938072',
    'BLOCKED with 4 problems', 'SOURCE_RECONCILIATION_REQUIRED unlisted_change procore.mjs 334ac722... -> eaa3b6b8...',
    'providers/production/moov-send.mjs b2fb86e4... -> 9eb3eb1b...', 'wallet-topup-plan.mjs 93fd64b6... -> 764b5bd5...',
    'wallet-topup.mjs f2188852... -> fb71cf64...', 'there is no DEPLOYMENT_COLLISION', 'among the 233 same',
    'It is not drift', 'history[21]', 'f763cd020^1', 'd7c92b1b2^1', 'e6d129f64^1', 'b0e668afb',
    'the twenty-second apply\'s code_sha256_after and revision_id_after (apply 50414573691)',
    'whose aws/functions/api trees are identical', '130d102d5',
    'SQL 203 is applied on staging (guarded staging SQL executor run 50494297771) and not yet on production',
    'setup_reason saved_account_lookup_unavailable', 'live in production since 2026-12-18', 'on staging since the guarded staging SQL executor run 50197889133',
    'answered 200 ok for /health and /db-health', 'answered 200 ok for /health, /db-health and /db-readonly-validate',
    'No SQL goes with this rebuild', 'expected_live_code_sha256 x+Rk2J1Nq+XAa0pe+uk3WjMZp91rIqQ94QEhpr7LgJw=',
    'approval phrase DEPLOY FULL API PACKAGE TO PRODUCTION', 'which the owner has not given for this rebuild yet', 'The apply has not run',
    'rebuild-diff-production-50495398763', 'ops/production-lambda-rebuild.md step 5', 'Planning only until applied', 'Not verified by this record',
    'nothing is applied to production', PROCORE_PANEL_MANIFEST, PARTNER_SAVED_MANIFEST, PULL_WAIT_MANIFEST,
  ]) {
    assert.ok(production.inspect.notes.includes(evidence), evidence);
  }
  // SQL 200 is live in both environments; the notes do not say it is applied nowhere.
  assert.doesNotMatch(production.inspect.notes, /SQL 200 is applied nowhere/);
  const sql200 = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/sql200-procore-project-links-production-apply.json'), 'utf8'));
  assert.equal(sql200.applied.result, 'applied');
  assert.equal(sql200.applied.date, '2026-12-18');
  assert.equal(sql200.execute, false);
  assert.equal(sql200.staging_acceptance.reference, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/50197889133');
  const section = production;
  assert.deepEqual(Object.keys(section.members), [PANEL, SEND, PLAN, ROBOT]);
  assert.deepEqual(section.added, {});
  assert.deepEqual(section.removed, {});
  assert.deepEqual(section.dependencies, { added: {}, removed: {}, changed: {} });
  assert.equal(PROCORE_PANEL.deploy_authorized, false);
  assert.equal(PARTNER_SAVED.deploy_authorized, false);
  assert.equal(PULL_WAIT.deploy_authorized, false);
  // The rows are the thirty-seventh and thirty-eighth staging sections' rows: accepted is main's bytes, live is main's bytes
  // before each plan.
  for (const NAME of [PANEL, SEND]) assert.deepEqual(section.members[NAME], thirtySeventh.members[NAME], NAME);
  for (const NAME of [PLAN, ROBOT]) assert.deepEqual(section.members[NAME], staging.members[NAME], NAME);
  assert.equal(procorePanelBefore(PANEL, mainBytes(PANEL)), section.members[PANEL].live_sha256);
  assert.equal(partnerSavedBefore(SEND, mainBytes(SEND)), section.members[SEND].live_sha256);
  for (const NAME of [PLAN, ROBOT]) assert.equal(pullWaitBefore(NAME, mainBytes(NAME)), section.members[NAME].live_sha256, NAME);
  // Where production's bytes came from: the nineteenth section added procore.mjs and accepted moov-send.mjs; the twentieth
  // added the two wallet top-up files.
  assert.equal(nineteenth.added[PANEL], section.members[PANEL].live_sha256);
  assert.equal(nineteenth.members[SEND].accepted_sha256, section.members[SEND].live_sha256);
  for (const NAME of [PLAN, ROBOT]) assert.equal(twentieth.added[NAME], section.members[NAME].live_sha256, NAME);
  const overlayPlan = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/production-api-overlay-plan.json'), 'utf8'));
  for (const NAME of [PANEL, SEND, PLAN, ROBOT]) {
    const member = section.members[NAME];
    assert.equal(member.accepted_sha256, mainBytes(NAME), NAME);
    assert.ok(production.inspect.notes.includes(`${NAME} ${member.live_sha256.slice(0, 8)}... -> ${member.accepted_sha256.slice(0, 8)}...`), NAME);
    // No earlier production section lists the new bytes.
    for (const other of histP.slice(0, 22)) {
      assert.notEqual(other.members?.[NAME]?.accepted_sha256, member.accepted_sha256, `${NAME} ${other.inspect?.run_id}`);
      assert.notEqual(other.added?.[NAME], member.accepted_sha256, `${NAME} ${other.inspect?.run_id}`);
    }
  }
  for (const [NAME, MANIFEST] of [[PANEL, PROCORE_PANEL_MANIFEST], [SEND, PARTNER_SAVED_MANIFEST]]) {
    const member = section.members[NAME];
    assert.equal(overlayPlan.members[NAME].operation, 'replace', NAME);
    assert.equal(overlayPlan.members[NAME].accepted_sha256, member.accepted_sha256, NAME);
    assert.equal(overlayPlan.members[NAME].expected_live_sha256, member.live_sha256, NAME);
    assert.equal(overlayPlan.members[NAME].manifest, MANIFEST, NAME);
  }
  // The wallet top-up files are not overlay members: the pull early wait manifest is rebuild-only.
  for (const NAME of [PLAN, ROBOT]) assert.equal(overlayPlan.members[NAME], undefined, NAME);
  // What the inspect read, replayed: against the applied twenty-second section, which lists none of the four files, all four
  // changes are unlisted_change; the two files that section listed are the same on both sides.
  const live = Object.fromEntries([PANEL, SEND, PLAN, ROBOT].map((name) => [name, section.members[name].live_sha256]));
  const candidate = Object.fromEntries([PANEL, SEND, PLAN, ROBOT].map((name) => [name, section.members[name].accepted_sha256]));
  const carried = {
    ...Object.fromEntries(Object.entries(twentySecond.members).map(([name, row]) => [name, row.accepted_sha256])),
    ...twentySecond.added,
  };
  assert.equal(Object.keys(carried).length, 2);
  const twentySecondPlan = { environments: { production: twentySecond } };
  const asInspected = evaluateRebuild({ plan: twentySecondPlan, environment: 'production', liveMemberHashes: { ...live, ...carried }, candidateMemberHashes: { ...candidate, ...carried }, liveInventory: {}, candidateInventory: {} });
  assert.equal(asInspected.ok, false);
  assert.deepEqual(asInspected.details.problems.map((p) => [p.code, p.reason, p.name]), [
    ['SOURCE_RECONCILIATION_REQUIRED', 'unlisted_change', PANEL],
    ['SOURCE_RECONCILIATION_REQUIRED', 'unlisted_change', SEND],
    ['SOURCE_RECONCILIATION_REQUIRED', 'unlisted_change', PLAN],
    ['SOURCE_RECONCILIATION_REQUIRED', 'unlisted_change', ROBOT],
  ]);
  for (const problem of asInspected.details.problems) {
    assert.equal(problem.live_sha256, live[problem.name]);
    assert.equal(problem.candidate_sha256, candidate[problem.name]);
  }
  // The section as committed makes the inspected live package READY; other live bytes and anything unlisted refuse.
  const result = evaluateRebuild({ plan: twentyThirdPlan, environment: 'production', liveMemberHashes: { ...live, ...carried }, candidateMemberHashes: { ...candidate, ...carried }, liveInventory: {}, candidateInventory: {} });
  assert.equal(result.ok, true, result.message);
  assert.equal(result.details.state, 'READY');
  const drifted = evaluateRebuild({ plan: twentyThirdPlan, environment: 'production', liveMemberHashes: { ...live, [SEND]: 'c'.repeat(64) }, candidateMemberHashes: candidate, liveInventory: {}, candidateInventory: {} });
  assert.equal(drifted.ok, false);
  assert.equal(drifted.code, 'DEPLOYMENT_COLLISION');
  const extra = evaluateRebuild({ plan: twentyThirdPlan, environment: 'production', liveMemberHashes: { ...live, 'check-endorsement.mjs': 'a'.repeat(64) }, candidateMemberHashes: { ...candidate, 'check-endorsement.mjs': 'b'.repeat(64) }, liveInventory: {}, candidateInventory: {} });
  assert.equal(extra.ok, false);
  assert.equal(extra.code, 'SOURCE_RECONCILIATION_REQUIRED');
  assert.deepEqual(extra.details.problems.map((p) => p.reason), ['unlisted_change']);
  const extraAdd = evaluateRebuild({ plan: twentyThirdPlan, environment: 'production', liveMemberHashes: live, candidateMemberHashes: { ...candidate, 'bedrock.mjs': 'a'.repeat(64) }, liveInventory: {}, candidateInventory: {} });
  assert.equal(extraAdd.ok, false);
  assert.deepEqual(extraAdd.details.problems.map((p) => p.reason), ['unlisted_add']);
  const dep = evaluateRebuild({ plan: twentyThirdPlan, environment: 'production', liveMemberHashes: live, candidateMemberHashes: candidate, liveInventory: { 'node_modules/@smithy/types': '4.17.2' }, candidateInventory: { 'node_modules/@smithy/types': '4.22.0' } });
  assert.equal(dep.ok, false);
  assert.equal(dep.code, 'SOURCE_RECONCILIATION_REQUIRED');
  assert.deepEqual(dep.details.problems.map((p) => p.reason), ['unlisted_dependency_change']);
});

test('the production history keeps the twenty-second section (inspect 50402561398, apply 50414573691): the negative Moov wallet balance and pay to the order always rebuild (2 changed, 0 added, 0 removed, no dependency change), the candidate the staging apply 50402094483 verified', () => {
  const raw = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/lambda-rebuild-plan.json'), 'utf8'));
  // The twenty-third section (inspect 50495398763) moved the twenty-second into history[21] verbatim.
  const production = raw.environments.production.history[21];
  const twentyFirst = raw.environments.production.history[20];
  const seventeenth = raw.environments.production.history[16];
  const twentySecondPlan = { environments: { production } };
  // The staging sections it rests on: the thirty-sixth (apply 50402094483, the staging acceptance, this same ZIP) and the
  // thirty-fifth (apply 50392429025, which put endorsement-composite.mjs's new bytes on staging first).
  // (history[35] and history[34] since the thirty-seventh staging section, inspect 50437105122.)
  const staging = raw.environments.staging.history[35];
  const thirtyFifth = raw.environments.staging.history[34];
  assert.equal(staging.applied.run_id, '50402094483');
  assert.equal(thirtyFifth.applied.run_id, '50392429025');
  const STAMP = 'endorsement-composite.mjs';
  const WALLET = 'providers/parity/moov-wallet.mjs';
  // Applied 2026-12-19 (run 50414573691, job 155549236893) on the owner's "DEPLOY FULL API PACKAGE TO PRODUCTION", from the
  // staging reference the section names.
  assert.equal(production.status, 'applied');
  assert.equal(production.applied.run_id, '50414573691');
  assert.equal(production.applied.run_url, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/50414573691');
  assert.equal(production.applied.main_commit, 'b0e668afb270f464d9e477707e09545bb387648f');
  assert.equal(production.applied.approval_phrase, 'DEPLOY FULL API PACKAGE TO PRODUCTION');
  assert.equal(production.applied.staging_acceptance, production.inspect.staging_acceptance);
  assert.equal(production.applied.code_sha256_before, production.inspect.live_code_sha256);
  assert.equal(production.applied.revision_id_before, production.inspect.live_revision_id);
  assert.equal(production.applied.candidate_zip_sha256, production.inspect.candidate_zip_sha256);
  assert.equal(production.applied.code_sha256_after, 'x+Rk2J1Nq+XAa0pe+uk3WjMZp91rIqQ94QEhpr7LgJw=');
  // The after read and the verify step's RevisionId, not the in-progress one the update returned (ff0d4b3a...).
  assert.equal(production.applied.revision_id_after, '1a993a93-7b36-4249-baa1-abec4d2133b7');
  assert.equal(production.applied.applied_at, '2026-12-19T00:00:03.658Z');
  assert.equal(production.applied.state, 'VERIFIED');
  assert.deepEqual(production.applied.smoke, ['/health', '/db-health']);
  // A Lambda CodeSha256 is the base64 of the package's SHA-256: production runs the candidate ZIP, the package the staging
  // acceptance apply ran (staging history[35]; staging has moved on since).
  assert.equal(Buffer.from(production.applied.code_sha256_after, 'base64').toString('hex'), production.applied.candidate_zip_sha256);
  assert.equal(production.applied.code_sha256_after, staging.applied.code_sha256_after);
  for (const evidence of ['#2598', 'b0e668afb', 'ebc1d765', '155549236893', '24 of 24', 'github-production-rebuild-50414573691', 'e9f8123af6c6f22c2a846b6a6398612e3947618a303180576d43fa039059b3ee', 'ff0d4b3a-799d-4dc7-9dd3-c5929470ed33', '445963274732373c75908d23ebca49ffc3be7ecd15cd0d47646309d8443f49ae', 'same 61 variable names', '6813 members', '"Merge PR 2596 and ship both"', 'answered 200 ok for /health and /db-health', 'need a plan reconcile PR', 'Not verified by this record']) {
    assert.ok(production.applied.notes.includes(evidence), evidence);
  }
  // The configuration hash is the twenty-first apply's: the configuration did not change.
  assert.ok(twentyFirst.applied.notes.includes('445963274732373c75908d23ebca49ffc3be7ecd15cd0d47646309d8443f49ae'));
  assert.equal(production.function_name, 'checksops-production-prep-api');
  assert.equal(production.history, undefined);
  assert.equal(raw.environments.production.history.length, 25);
  assert.equal(twentyFirst.inspect.run_id, '50358459353');
  assert.equal(twentyFirst.status, 'applied');
  assert.equal(twentyFirst.applied.run_id, '50364300889');
  assert.equal(seventeenth.inspect.run_id, '49846575163');
  assert.equal(production.inspect.run_id, '50402561398');
  assert.equal(production.inspect.run_url, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/50402561398');
  assert.equal(production.inspect.main_commit, '703a9f5380ed66c60c851ee28330969cf0fd73e8');
  assert.equal(production.inspect.live_code_sha256, 'JGUmrEQEY/2ohEWljcKxxE7gx8SjqIeYLPPazr1KFeI=');
  assert.equal(production.inspect.live_revision_id, '89f5642d-ca65-4f8d-9ad9-04ecbf58388c');
  assert.equal(production.inspect.candidate_zip_sha256, 'c7e464d89d4dabe5c06b4a5efae9375a3319a7dd6b22a43de10121a6becb809c');
  assert.equal(production.inspect.live_member_count, 6813);
  assert.equal(production.inspect.candidate_member_count, 6813);
  assert.equal(production.inspect.same, 235);
  assert.equal(production.inspect.changed, 2);
  assert.equal(production.inspect.added, 0);
  assert.equal(production.inspect.removed, 0);
  assert.deepEqual(production.inspect.dependency_counts, { live: 54, candidate: 54 });
  // The live package is the twenty-first apply's: nothing moved the code or the configuration in between.
  assert.equal(production.inspect.live_code_sha256, twentyFirst.applied.code_sha256_after);
  assert.equal(production.inspect.live_revision_id, twentyFirst.applied.revision_id_after);
  // The staging acceptance is the staging apply run that uploaded and verified this same candidate ZIP, built from the same
  // commit.
  assert.equal(production.inspect.staging_acceptance, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/50402094483');
  assert.equal(staging.applied.run_url, production.inspect.staging_acceptance);
  assert.equal(staging.applied.state, 'VERIFIED');
  assert.equal(staging.applied.main_commit, production.inspect.main_commit);
  assert.equal(staging.applied.candidate_zip_sha256, production.inspect.candidate_zip_sha256);
  assert.equal(staging.inspect.candidate_zip_sha256, production.inspect.candidate_zip_sha256);
  assert.equal(Buffer.from(staging.applied.code_sha256_after, 'base64').toString('hex'), production.inspect.candidate_zip_sha256);
  assert.equal(thirtyFifth.applied.state, 'VERIFIED');
  for (const evidence of [
    '#2592', 'f4ad521c8', '#2590', 'bb5665148', '"Yes build the fix"', '"DEPLOY FULL API PACKAGE TO STAGING"',
    '"Merge PR 2596 and ship both"', '"Start server release for pay to the order"', '155508490096',
    'BLOCKED with 2 problems', 'SOURCE_RECONCILIATION_REQUIRED unlisted_change endorsement-composite.mjs 73383d74... -> 58cd61d9...',
    'providers/parity/moov-wallet.mjs 100d7214... -> 0fee86a3...', 'there is no DEPLOYMENT_COLLISION', 'among the 235 same',
    'It is not drift', 'history[20]', 'bb5665148^1', 'f4ad521c8^1', 'c72f70853',
    'the twenty-first apply\'s code_sha256_after and revision_id_after (apply 50364300889)', 'the seventeenth production section\'s accepted bytes',
    'answered 200 ok for /health and /db-health', 'answered 200 ok for /health, /db-health and /db-readonly-validate',
    'No SQL goes with this rebuild', 'expected_live_code_sha256 JGUmrEQEY/2ohEWljcKxxE7gx8SjqIeYLPPazr1KFeI=',
    'approval phrase DEPLOY FULL API PACKAGE TO PRODUCTION', 'which the owner has not given for this rebuild yet', 'rebuild-diff-production-50402561398',
    'ops/production-lambda-rebuild.md step 5', 'Planning only until applied', 'Not verified by this record', 'nothing is applied to production',
    NEG_WALLET_MANIFEST, PAY_TO_ALWAYS_MANIFEST,
  ]) {
    assert.ok(production.inspect.notes.includes(evidence), evidence);
  }
  const section = production;
  assert.deepEqual(Object.keys(section.members), [STAMP, WALLET]);
  assert.deepEqual(section.added, {});
  assert.deepEqual(section.removed, {});
  assert.deepEqual(section.dependencies, { added: {}, removed: {}, changed: {} });
  assert.equal(NEG_WALLET.deploy_authorized, false);
  assert.equal(PAY_TO_ALWAYS.deploy_authorized, false);
  // The rows are the thirty-fifth and thirty-sixth staging sections' rows: accepted is main's bytes, live is main's bytes before
  // each plan, the bytes the overlay REPLACE rows expect live.
  assert.deepEqual(section.members[STAMP], thirtyFifth.members[STAMP]);
  assert.deepEqual(section.members[WALLET], staging.members[WALLET]);
  assert.equal(payToAlwaysBefore(STAMP, mainBytes(STAMP)), section.members[STAMP].live_sha256);
  assert.equal(negWalletBefore(WALLET, mainBytes(WALLET)), section.members[WALLET].live_sha256);
  assert.equal(seventeenth.members[STAMP].accepted_sha256, section.members[STAMP].live_sha256);
  const overlayPlan = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/production-api-overlay-plan.json'), 'utf8'));
  for (const [NAME, MANIFEST] of [[STAMP, PAY_TO_ALWAYS_MANIFEST], [WALLET, NEG_WALLET_MANIFEST]]) {
    const member = section.members[NAME];
    assert.equal(member.accepted_sha256, mainBytes(NAME), NAME);
    assert.ok(production.inspect.notes.includes(`${NAME} ${member.live_sha256.slice(0, 8)}... -> ${member.accepted_sha256.slice(0, 8)}...`), NAME);
    assert.equal(overlayPlan.members[NAME].accepted_sha256, member.accepted_sha256, NAME);
    assert.equal(overlayPlan.members[NAME].expected_live_sha256, member.live_sha256, NAME);
    assert.equal(overlayPlan.members[NAME].manifest, MANIFEST, NAME);
    // No earlier production section lists the new bytes.
    for (const other of raw.environments.production.history.slice(0, 21)) assert.notEqual(other.members?.[NAME]?.accepted_sha256, member.accepted_sha256, `${NAME} ${other.inspect?.run_id}`);
  }
  // No production section lists the wallet file at all: its live bytes are checked against main's only.
  for (const other of raw.environments.production.history.slice(0, 21)) assert.equal(other.members?.[WALLET], undefined, other.inspect?.run_id);
  // What the inspect read, replayed: against the applied twenty-first section, which lists neither file, both changes are
  // unlisted_change; the three files that section listed are the same on both sides.
  const live = { [STAMP]: section.members[STAMP].live_sha256, [WALLET]: section.members[WALLET].live_sha256 };
  const candidate = { [STAMP]: section.members[STAMP].accepted_sha256, [WALLET]: section.members[WALLET].accepted_sha256 };
  const carried = {
    ...Object.fromEntries(Object.entries(twentyFirst.members).map(([name, row]) => [name, row.accepted_sha256])),
    ...twentyFirst.added,
  };
  assert.equal(Object.keys(carried).length, 3);
  const twentyFirstPlan = { environments: { production: twentyFirst } };
  const asInspected = evaluateRebuild({ plan: twentyFirstPlan, environment: 'production', liveMemberHashes: { ...live, ...carried }, candidateMemberHashes: { ...candidate, ...carried }, liveInventory: {}, candidateInventory: {} });
  assert.equal(asInspected.ok, false);
  assert.deepEqual(asInspected.details.problems.map((p) => [p.code, p.reason, p.name]), [
    ['SOURCE_RECONCILIATION_REQUIRED', 'unlisted_change', STAMP],
    ['SOURCE_RECONCILIATION_REQUIRED', 'unlisted_change', WALLET],
  ]);
  assert.equal(asInspected.details.problems[0].live_sha256, live[STAMP]);
  assert.equal(asInspected.details.problems[0].candidate_sha256, candidate[STAMP]);
  assert.equal(asInspected.details.problems[1].live_sha256, live[WALLET]);
  assert.equal(asInspected.details.problems[1].candidate_sha256, candidate[WALLET]);
  // The plan as committed makes the inspected live package READY; other live bytes and anything unlisted refuse.
  const result = evaluateRebuild({ plan: twentySecondPlan, environment: 'production', liveMemberHashes: { ...live, ...carried }, candidateMemberHashes: { ...candidate, ...carried }, liveInventory: {}, candidateInventory: {} });
  assert.equal(result.ok, true, result.message);
  assert.equal(result.details.state, 'READY');
  const drifted = evaluateRebuild({ plan: twentySecondPlan, environment: 'production', liveMemberHashes: { ...live, [WALLET]: 'c'.repeat(64) }, candidateMemberHashes: candidate, liveInventory: {}, candidateInventory: {} });
  assert.equal(drifted.ok, false);
  assert.equal(drifted.code, 'DEPLOYMENT_COLLISION');
  const extra = evaluateRebuild({ plan: twentySecondPlan, environment: 'production', liveMemberHashes: { ...live, 'check-endorsement.mjs': 'a'.repeat(64) }, candidateMemberHashes: { ...candidate, 'check-endorsement.mjs': 'b'.repeat(64) }, liveInventory: {}, candidateInventory: {} });
  assert.equal(extra.ok, false);
  assert.equal(extra.code, 'SOURCE_RECONCILIATION_REQUIRED');
  assert.deepEqual(extra.details.problems.map((p) => p.reason), ['unlisted_change']);
  const extraAdd = evaluateRebuild({ plan: twentySecondPlan, environment: 'production', liveMemberHashes: live, candidateMemberHashes: { ...candidate, 'bedrock.mjs': 'a'.repeat(64) }, liveInventory: {}, candidateInventory: {} });
  assert.equal(extraAdd.ok, false);
  assert.deepEqual(extraAdd.details.problems.map((p) => p.reason), ['unlisted_add']);
  const dep = evaluateRebuild({ plan: twentySecondPlan, environment: 'production', liveMemberHashes: live, candidateMemberHashes: candidate, liveInventory: { 'node_modules/@smithy/types': '4.17.2' }, candidateInventory: { 'node_modules/@smithy/types': '4.22.0' } });
  assert.equal(dep.ok, false);
  assert.equal(dep.code, 'SOURCE_RECONCILIATION_REQUIRED');
  assert.deepEqual(dep.details.problems.map((p) => p.reason), ['unlisted_dependency_change']);
});

test('the production history keeps the twenty-first section (inspect 50358459353, apply 50364300889): the first endorsement emails rebuild (2 changed, 1 added, 0 removed, no dependency change), the candidate the staging apply 50356351382 verified', () => {
  const raw = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/lambda-rebuild-plan.json'), 'utf8'));
  // The twenty-second section (inspect 50402561398) moved the twenty-first into history[20] verbatim.
  const production = raw.environments.production.history[20];
  const twentieth = raw.environments.production.history[19];
  const twentyFirstPlan = { environments: { production } };
  // The staging section it names is the thirty-fourth (history[33] since the thirty-fifth, inspect 50389911342).
  const staging = raw.environments.staging.history[33];
  assert.equal(staging.applied.run_id, '50356351382');
  const RPC = 'workflow-rpc.mjs';
  const WORKFLOW = 'workflow.mjs';
  const ADD = 'first-endorsement-emails.mjs';
  const CHANGED = [RPC, WORKFLOW];
  // Applied 2026-12-18 (run 50364300889, job 155374247322) on the owner's "DEPLOY FULL API PACKAGE TO PRODUCTION", from the
  // staging reference the section names.
  assert.equal(production.status, 'applied');
  assert.equal(production.applied.run_id, '50364300889');
  assert.equal(production.applied.run_url, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/50364300889');
  assert.equal(production.applied.main_commit, 'c72f70853af3360963bb8f3d091e2ba1d1a2a4d2');
  assert.equal(production.applied.approval_phrase, 'DEPLOY FULL API PACKAGE TO PRODUCTION');
  assert.equal(production.applied.staging_acceptance, production.inspect.staging_acceptance);
  assert.equal(production.applied.code_sha256_before, production.inspect.live_code_sha256);
  assert.equal(production.applied.revision_id_before, production.inspect.live_revision_id);
  assert.equal(production.applied.candidate_zip_sha256, production.inspect.candidate_zip_sha256);
  assert.equal(production.applied.code_sha256_after, 'JGUmrEQEY/2ohEWljcKxxE7gx8SjqIeYLPPazr1KFeI=');
  // The after read and the verify step's RevisionId, not the in-progress one the update returned (269e9fae...).
  assert.equal(production.applied.revision_id_after, '89f5642d-ca65-4f8d-9ad9-04ecbf58388c');
  assert.equal(production.applied.applied_at, '2026-12-18T18:48:33.543Z');
  assert.equal(production.applied.state, 'VERIFIED');
  assert.deepEqual(production.applied.smoke, ['/health', '/db-health']);
  // A Lambda CodeSha256 is the base64 of the package's SHA-256: production runs the candidate ZIP, the package staging runs.
  assert.equal(Buffer.from(production.applied.code_sha256_after, 'base64').toString('hex'), production.applied.candidate_zip_sha256);
  assert.equal(production.applied.code_sha256_after, staging.applied.code_sha256_after);
  for (const evidence of ['#2585', 'c72f70853', '2de0c162', '155374247322', '24 of 24', 'github-production-rebuild-50364300889', 'f75f8911bef60cb88e3dbbc727e8b8ae9416d2ecd143e3b14a8138d5ca523ff0', '269e9fae-de9e-4dd7-8cd8-a08df358bcce', '445963274732373c75908d23ebca49ffc3be7ecd15cd0d47646309d8443f49ae', 'same 61 variable names', '6813 members', 'answered 200 ok for /health and /db-health', 'need a plan reconcile PR', 'Not verified by this record']) {
    assert.ok(production.applied.notes.includes(evidence), evidence);
  }
  // The configuration hash is the twentieth apply's: the configuration did not change.
  assert.ok(twentieth.applied.notes.includes('445963274732373c75908d23ebca49ffc3be7ecd15cd0d47646309d8443f49ae'));
  assert.equal(production.function_name, 'checksops-production-prep-api');
  assert.equal(raw.environments.production.history.length, 25);
  assert.equal(twentieth.inspect.run_id, '50316872565');
  assert.equal(twentieth.status, 'applied');
  assert.equal(twentieth.applied.run_id, '50322408537');
  assert.equal(production.inspect.run_id, FIRST_EMAILS_PRODUCTION_INSPECT);
  assert.equal(production.inspect.run_url, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/50358459353');
  assert.equal(production.inspect.main_commit, 'ce1a6f4148be21b7f20a6b12a2afd7ce6a7101d9');
  assert.equal(production.inspect.live_code_sha256, '8BqBvLT1Tq9o6tVb+Otu5DYy15A6URjbJ1DYb97kaew=');
  assert.equal(production.inspect.live_revision_id, 'e9e6b672-92c7-403e-a880-0beae5885887');
  assert.equal(production.inspect.candidate_zip_sha256, '246526ac440463fda88445a58dc2b1c44ee0c7c4a3a887982cf3dacebd4a15e2');
  assert.equal(production.inspect.live_member_count, 6812);
  assert.equal(production.inspect.candidate_member_count, 6813);
  assert.equal(production.inspect.same, 234);
  assert.equal(production.inspect.changed, 2);
  assert.equal(production.inspect.added, 1);
  assert.equal(production.inspect.removed, 0);
  assert.deepEqual(production.inspect.dependency_counts, { live: 54, candidate: 54 });
  // The live package is the twentieth apply's: nothing moved the code or the configuration in between.
  assert.equal(production.inspect.live_code_sha256, twentieth.applied.code_sha256_after);
  assert.equal(production.inspect.live_revision_id, twentieth.applied.revision_id_after);
  // The staging acceptance is the staging apply run that uploaded and verified this same candidate ZIP; staging ran the same
  // package as production before it.
  assert.equal(production.inspect.staging_acceptance, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/50356351382');
  assert.equal(staging.applied.run_url, production.inspect.staging_acceptance);
  assert.equal(staging.applied.state, 'VERIFIED');
  assert.equal(staging.applied.main_commit, production.inspect.main_commit);
  assert.equal(staging.applied.candidate_zip_sha256, production.inspect.candidate_zip_sha256);
  assert.equal(staging.inspect.candidate_zip_sha256, production.inspect.candidate_zip_sha256);
  assert.equal(Buffer.from(staging.applied.code_sha256_after, 'base64').toString('hex'), production.inspect.candidate_zip_sha256);
  assert.equal(staging.applied.code_sha256_before, production.inspect.live_code_sha256);
  for (const evidence of [
    '#2580', '17c809759', '"I had to send manually from endorsing. It never went out after I sent to endorsing automatically"',
    '"Merge it when green and deploy to staging"', '"DEPLOY FULL API PACKAGE TO STAGING"', '"Start the production steps"', '155353921730',
    'BLOCKED with 3 problems', 'SOURCE_RECONCILIATION_REQUIRED unlisted_change workflow-rpc.mjs 4c0b69c0... -> 48462d3a...',
    'workflow.mjs 333baf22... -> 10a1fc3f...', 'SOURCE_RECONCILIATION_REQUIRED unlisted_add first-endorsement-emails.mjs ba6fe8d7...',
    'there is no DEPLOYMENT_COLLISION', 'among the 234 same', 'It is not drift', 'history[19]', '17c809759^1',
    'the twentieth apply\'s code_sha256_after and revision_id_after (apply 50322408537)', 'checked against main\'s bytes only',
    'answered 200 ok for /health and /db-health', 'answered 200 ok for /health, /db-health and /db-readonly-validate',
    'No SQL goes with this rebuild', 'expected_live_code_sha256 8BqBvLT1Tq9o6tVb+Otu5DYy15A6URjbJ1DYb97kaew=',
    'approval phrase DEPLOY FULL API PACKAGE TO PRODUCTION', 'which the owner has not given for this rebuild yet', 'rebuild-diff-production-50358459353',
    'ops/production-lambda-rebuild.md step 5', 'Planning only until applied', 'Not verified by this record', 'nothing is applied to production',
  ]) {
    assert.ok(production.inspect.notes.includes(evidence), evidence);
  }
  assert.ok(production.inspect.notes.includes(FIRST_EMAILS_MANIFEST));
  const section = production;
  assert.deepEqual(Object.keys(section.members), CHANGED);
  assert.deepEqual(Object.keys(section.added), [ADD]);
  assert.deepEqual(section.removed, {});
  assert.deepEqual(section.dependencies, { added: {}, removed: {}, changed: {} });
  // The member rows and addition are the thirty-fourth staging section's: accepted is main's bytes, live is main's bytes before
  // the first endorsement emails plan, the bytes the overlay REPLACE rows expect live.
  assert.deepEqual(section.members, staging.members);
  assert.deepEqual(section.added, staging.added);
  const overlayPlan = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/production-api-overlay-plan.json'), 'utf8'));
  for (const NAME of CHANGED) {
    const member = section.members[NAME];
    assert.equal(member.accepted_sha256, mainBytes(NAME), NAME);
    assert.equal(firstEmailsBefore(NAME, mainBytes(NAME)), member.live_sha256, NAME);
    assert.ok(production.inspect.notes.includes(`${NAME} ${member.live_sha256.slice(0, 8)}... -> ${member.accepted_sha256.slice(0, 8)}...`), NAME);
    assert.equal(overlayPlan.members[NAME].expected_live_sha256, member.live_sha256, NAME);
    assert.equal(overlayPlan.members[NAME].manifest, FIRST_EMAILS_MANIFEST, NAME);
    assertFirstEmailsRows(raw, NAME);
  }
  assert.equal(section.added[ADD], mainBytes(ADD));
  assert.equal(overlayPlan.members[ADD].operation, 'add');
  assert.equal(overlayPlan.members[ADD].accepted_sha256, section.added[ADD]);
  assertFirstEmailsRows(raw, ADD);
  // No earlier production section lists these files: production does not have the new bytes, and the live bytes are checked
  // against main's only.
  for (const other of raw.environments.production.history.slice(0, 20)) {
    for (const NAME of [...CHANGED, ADD]) {
      for (const key of ['members', 'added', 'removed']) assert.equal(other[key]?.[NAME], undefined, `${NAME} ${other.inspect?.run_id}`);
    }
  }
  // What the inspect read, replayed: against the applied twentieth section, which lists none of these files, the two changes
  // are unlisted_change and the new file unlisted_add; the eight files that section listed are the same on both sides.
  const live = Object.fromEntries(CHANGED.map((name) => [name, section.members[name].live_sha256]));
  const candidate = { ...Object.fromEntries(CHANGED.map((name) => [name, section.members[name].accepted_sha256])), ...section.added };
  const carried = {
    ...Object.fromEntries(Object.entries(twentieth.members).map(([name, row]) => [name, row.accepted_sha256])),
    ...twentieth.added,
  };
  assert.equal(Object.keys(carried).length, 8);
  const twentiethPlan = { environments: { production: { function_name: production.function_name, ...twentieth } } };
  const asInspected = evaluateRebuild({ plan: twentiethPlan, environment: 'production', liveMemberHashes: { ...live, ...carried }, candidateMemberHashes: { ...candidate, ...carried }, liveInventory: {}, candidateInventory: {} });
  assert.equal(asInspected.ok, false);
  assert.deepEqual(asInspected.details.problems.map((p) => [p.code, p.reason, p.name]), [
    ['SOURCE_RECONCILIATION_REQUIRED', 'unlisted_change', RPC],
    ['SOURCE_RECONCILIATION_REQUIRED', 'unlisted_change', WORKFLOW],
    ['SOURCE_RECONCILIATION_REQUIRED', 'unlisted_add', ADD],
  ]);
  assert.equal(asInspected.details.problems[0].live_sha256, live[RPC]);
  assert.equal(asInspected.details.problems[0].candidate_sha256, candidate[RPC]);
  assert.equal(asInspected.details.problems[1].live_sha256, live[WORKFLOW]);
  assert.equal(asInspected.details.problems[1].candidate_sha256, candidate[WORKFLOW]);
  assert.equal(asInspected.details.problems[2].candidate_sha256, section.added[ADD]);
  // The plan as committed makes the inspected live package READY; other live bytes and anything unlisted refuse.
  const result = evaluateRebuild({ plan: twentyFirstPlan, environment: 'production', liveMemberHashes: { ...live, ...carried }, candidateMemberHashes: { ...candidate, ...carried }, liveInventory: {}, candidateInventory: {} });
  assert.equal(result.ok, true, result.message);
  assert.equal(result.details.state, 'READY');
  const drifted = evaluateRebuild({ plan: twentyFirstPlan, environment: 'production', liveMemberHashes: { ...live, [WORKFLOW]: 'c'.repeat(64) }, candidateMemberHashes: candidate, liveInventory: {}, candidateInventory: {} });
  assert.equal(drifted.ok, false);
  assert.equal(drifted.code, 'DEPLOYMENT_COLLISION');
  const extra = evaluateRebuild({ plan: twentyFirstPlan, environment: 'production', liveMemberHashes: { ...live, 'check-endorsement.mjs': 'a'.repeat(64) }, candidateMemberHashes: { ...candidate, 'check-endorsement.mjs': 'b'.repeat(64) }, liveInventory: {}, candidateInventory: {} });
  assert.equal(extra.ok, false);
  assert.equal(extra.code, 'SOURCE_RECONCILIATION_REQUIRED');
  assert.deepEqual(extra.details.problems.map((p) => p.reason), ['unlisted_change']);
  const extraAdd = evaluateRebuild({ plan: twentyFirstPlan, environment: 'production', liveMemberHashes: live, candidateMemberHashes: { ...candidate, 'bedrock.mjs': 'a'.repeat(64) }, liveInventory: {}, candidateInventory: {} });
  assert.equal(extraAdd.ok, false);
  assert.deepEqual(extraAdd.details.problems.map((p) => p.reason), ['unlisted_add']);
  const dep = evaluateRebuild({ plan: twentyFirstPlan, environment: 'production', liveMemberHashes: live, candidateMemberHashes: candidate, liveInventory: { 'node_modules/@smithy/types': '4.17.2' }, candidateInventory: { 'node_modules/@smithy/types': '4.22.0' } });
  assert.equal(dep.ok, false);
  assert.equal(dep.code, 'SOURCE_RECONCILIATION_REQUIRED');
  assert.deepEqual(dep.details.problems.map((p) => p.reason), ['unlisted_dependency_change']);
});

// The sixteenth production section (inspect 49693064485), applied by run 49696437587, lists main's bytes (endorsement-composite.mjs
// as it stood before the endorsement stamp grows the box plan, 2026-12-16, moved it on). It is history[15] since the seventeenth
// (inspect 49846575163).
function assertSixteenthProductionApplied(raw) {
  const production = raw.environments.production.history[15];
  assert.equal(production.inspect.run_id, '49693064485');
  assert.equal(production.status, 'applied');
  assert.equal(production.applied.run_id, '49696437587');
  const apiRoot = path.join(REPO_ROOT, 'aws/functions/api');
  // (index.mjs, which this section lists, moved on with the wallet top-up route plan, 2026-12-17, planning only, and three
  // overlay members with the wallet top-up robot plan: both are read back. This section does not cover a main that carries them.)
  for (const [name, entry] of Object.entries(production.members)) assert.equal(entry.accepted_sha256, stampGrowBefore(name, walletTopupRouteBefore(name, sha256(fs.readFileSync(path.join(apiRoot, name))))), name);
  for (const [name, bytes] of Object.entries(production.added)) assert.equal(bytes, sha256(fs.readFileSync(path.join(apiRoot, name))), name);
}

// The seventeenth production section (inspect 49846575163), applied by run 49855695519, lists main's bytes. It is history[16]
// since the eighteenth (inspect 49966420626).
function assertSeventeenthProductionApplied(raw) {
  const production = raw.environments.production.history[16];
  assert.equal(production.inspect.run_id, '49846575163');
  assert.equal(production.status, 'applied');
  assert.equal(production.applied.run_id, '49855695519');
  const apiRoot = path.join(REPO_ROOT, 'aws/functions/api');
  // (endorsement-composite.mjs moved on with the pay to the order always plan, 2026-12-18, planning only: read back.)
  for (const [name, entry] of Object.entries(production.members)) assert.equal(entry.accepted_sha256, payToAlwaysBefore(name, sha256(fs.readFileSync(path.join(apiRoot, name)))), name);
  for (const [name, bytes] of Object.entries(production.added)) assert.equal(bytes, sha256(fs.readFileSync(path.join(apiRoot, name))), name);
}

// The eighteenth production section (inspect 49966420626), applied by run 50054523273, lists main's bytes. It is history[17]
// since the nineteenth (inspect 50119923177).
function assertEighteenthProductionApplied(raw) {
  const production = raw.environments.production.history[17];
  assert.equal(production.inspect.run_id, '49966420626');
  assert.equal(production.status, 'applied');
  assert.equal(production.applied.run_id, '50054523273');
  const apiRoot = path.join(REPO_ROOT, 'aws/functions/api');
  for (const [name, entry] of Object.entries(production.members)) assert.equal(entry.accepted_sha256, sha256(fs.readFileSync(path.join(apiRoot, name))), name);
  for (const [name, bytes] of Object.entries(production.added)) assert.equal(bytes, sha256(fs.readFileSync(path.join(apiRoot, name))), name);
}
test('member and dependency diffs classify every live-vs-candidate difference', () => {
  const members = diffMembers(hashes(LIVE_FILES), hashes(CANDIDATE_FILES));
  assert.deepEqual(members.changed.map((row) => row.name), ['write.mjs']);
  assert.deepEqual(members.added.map((row) => row.name), ['new-on-main.mjs']);
  assert.deepEqual(members.removed.map((row) => row.name), ['live-only.mjs']);
  assert.ok(members.same.includes('ocr.mjs'));
  assert.ok(!members.same.some((name) => name.startsWith('node_modules/')));
  const deps = diffDependencies(inventoryOf(LIVE_FILES), inventoryOf(CANDIDATE_FILES));
  assert.deepEqual(deps, { added: { 'node_modules/@aws-sdk/client-kms': '3.1124.0' }, removed: {}, changed: {} });
});

test('an empty plan blocks with every difference listed as a problem; a full plan is READY; identical packages are ALREADY_ACCEPTED', () => {
  const base = { liveMemberHashes: hashes(LIVE_FILES), candidateMemberHashes: hashes(CANDIDATE_FILES), liveInventory: inventoryOf(LIVE_FILES), candidateInventory: inventoryOf(CANDIDATE_FILES), environment: 'staging' };
  const empty = evaluateRebuild({ ...base, plan: planFor({ function_name: 'checksops-staging-api', members: {}, added: {}, removed: {}, dependencies: {} }) });
  assert.equal(empty.ok, false);
  assert.equal(empty.code, CODES.SOURCE_RECONCILIATION_REQUIRED);
  assert.deepEqual(empty.details.problems.map((row) => row.reason).sort(), ['unlisted_add', 'unlisted_change', 'unlisted_dependency_add', 'unlisted_removal']);
  const ready = evaluateRebuild({ ...base, plan: planFor(FULL_PLAN) });
  assert.equal(ready.ok, true, ready.message);
  assert.equal(ready.details.state, 'READY');
  const same = evaluateRebuild({ ...base, candidateMemberHashes: hashes(LIVE_FILES), candidateInventory: inventoryOf(LIVE_FILES), plan: planFor({ ...FULL_PLAN, members: {}, added: {}, removed: {}, dependencies: {} }) });
  assert.equal(same.details.state, 'ALREADY_ACCEPTED');
});

test('a listed member whose live bytes drifted, or whose candidate is not the accepted bytes, is refused', () => {
  const base = { liveMemberHashes: hashes(LIVE_FILES), candidateMemberHashes: hashes(CANDIDATE_FILES), liveInventory: inventoryOf(LIVE_FILES), candidateInventory: inventoryOf(CANDIDATE_FILES), environment: 'staging' };
  const drifted = evaluateRebuild({ ...base, plan: planFor({ ...FULL_PLAN, members: { 'write.mjs': { ...FULL_PLAN.members['write.mjs'], live_sha256: 'c'.repeat(64) } } }) });
  assert.equal(drifted.ok, false);
  assert.equal(drifted.code, CODES.DEPLOYMENT_COLLISION);
  assert.equal(drifted.details.problems[0].reason, 'live_mismatch');
  const stale = evaluateRebuild({ ...base, plan: planFor({ ...FULL_PLAN, members: { 'write.mjs': { ...FULL_PLAN.members['write.mjs'], accepted_sha256: 'd'.repeat(64) } } }) });
  assert.equal(stale.code, CODES.STALE_PACKAGE);
  const wrongVersion = evaluateRebuild({ ...base, plan: planFor({ ...FULL_PLAN, dependencies: { added: { 'node_modules/@aws-sdk/client-kms': '3.0.0' } } }) });
  assert.equal(wrongVersion.ok, false);
  assert.equal(wrongVersion.details.problems[0].reason, 'unlisted_dependency_add');
  assert.throws(() => evaluateRebuild({ ...base, plan: planFor({ ...FULL_PLAN, members: { 'write.mjs': { live_sha256: 'e'.repeat(64), accepted_sha256: 'e'.repeat(64) } } }) }), /identical live and accepted/);
});

test('the candidate build is deterministic, needs node_modules, and refuses symlinks', () => {
  const root = tmpRepo();
  const api = path.join(root, 'aws/functions/api');
  const first = buildCandidatePackage(api);
  const second = buildCandidatePackage(api);
  assert.equal(first.zipSha256, second.zipSha256);
  assert.equal(first.fileCount, Object.keys(CANDIDATE_FILES).length);
  assert.deepEqual(readPackage(first.zip).memberHashes, first.memberHashes);
  assert.equal(first.inventory['node_modules/@aws-sdk/client-kms'], '3.1124.0');
  fs.rmSync(path.join(api, 'node_modules'), { recursive: true });
  assert.throws(() => buildCandidatePackage(api), /no node_modules/);
  const sourceCount = Object.keys(CANDIDATE_FILES).filter((name) => !name.startsWith('node_modules/')).length;
  assert.equal(buildCandidatePackage(api, { requireNodeModules: false }).fileCount, sourceCount);
  fs.symlinkSync(path.join(api, 'index.mjs'), path.join(api, 'link.mjs'));
  assert.throws(() => buildCandidatePackage(api, { requireNodeModules: false }), /symlink/);
});

function fakeLambda({ zip, codeSha256 = 'live-code', revisionId = 'rev-1', updateStatus = 'Successful', variables = { KEEP: '1' } }) {
  const state = { zip, codeSha256, revisionId, calls: [], variables: { ...variables } };
  const configuration = () => ({ Role: 'arn:role', Runtime: 'nodejs22.x', Handler: 'index.handler', MemorySize: 1024, Timeout: 30, Environment: { Variables: { ...state.variables } }, VpcConfig: { SubnetIds: ['a'], SecurityGroupIds: ['b'] } });
  const adapter = {
    state,
    authorizeWrites: (details) => { state.calls.push(['authorizeWrites', details]); return { ok: true }; },
    getFunction: async () => ({ ok: true, details: { codeSha256: state.codeSha256, revisionId: state.revisionId, code_location: 'https://example.invalid/zip', configuration: configuration() } }),
    getFunctionConfiguration: async () => ({ ok: true, details: { codeSha256: state.codeSha256, revisionId: state.revisionId, lastUpdateStatus: updateStatus, configuration: configuration() } }),
    downloadFunctionCode: async () => ({ ok: true, details: { zip: state.zip, origin: 'fresh-live-download' } }),
    updateFunctionCode: async ({ zip, revisionId }) => {
      state.calls.push(['updateFunctionCode', revisionId]);
      if (revisionId !== state.revisionId) return { ok: false, code: CODES.DEPLOYMENT_COLLISION, message: 'revision mismatch' };
      state.zip = zip;
      state.codeSha256 = `code-${sha256(zip).slice(0, 8)}`;
      state.revisionId = 'rev-2';
      return { ok: true, details: { codeSha256: state.codeSha256, revisionId: state.revisionId } };
    },
  };
  return adapter;
}

function issueRebuildReceipt(root, { candidateSha256, environment = 'staging', component = 'checksops-staging-api', fingerprint = { codeSha256: 'live-code', revisionId: 'rev-1' } }) {
  const lease = acquireLease(root, { workstream_id: 'ws-rebuild', component, environment, commit: SHA, operator: 'tester' }, NOW);
  assert.equal(lease.ok, true, lease.message);
  const issued = issueReceipt(root, {
    workstream_id: 'ws-rebuild',
    branch: 'main',
    commit: SHA,
    operator: 'tester',
    target_environment: environment,
    target_component: component,
    deployment_type: REBUILD_DEPLOYMENT_TYPE,
    owned_components: [fullPackageComponent(candidateSha256)],
    preflight_live_fingerprint: fingerprint,
    lease: lease.details.lease,
  }, { now: NOW });
  assert.equal(issued.ok, true, issued.message);
  return issued.details;
}

function stageCandidate(root, zip) {
  const dir = path.join(root, '.deployment-guard');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'rebuild-candidate-staging.zip');
  fs.writeFileSync(file, zip);
  return file;
}

const applyInput = (root, receipt, candidatePath, extra = {}) => ({
  apply: true,
  function_name: 'checksops-staging-api',
  target_environment: 'staging',
  workstream_id: 'ws-rebuild',
  commit: SHA,
  receipt_path: receipt.file,
  candidate_zip_path: candidatePath,
  ...extra,
});
const applyCtx = (root, aws, receiptFile = null) => ({
  env: { CHECKSOPS_DEPLOYMENT_GUARD_APPLY: '1', ...(receiptFile ? { CHECKSOPS_DEPLOYMENT_GUARD_RECEIPT: receiptFile } : {}) },
  guardRoot: root,
  repoRoot: root,
  aws,
  now: NOW,
});

test('the writer uploads the receipt-owned candidate, verifies every member and keeps configuration', async () => {
  const root = tmpRepo();
  const candidate = buildCandidatePackage(path.join(root, 'aws/functions/api'));
  const liveZip = writeZipMembers(LIVE_FILES);
  const aws = fakeLambda({ zip: liveZip });
  const receipt = issueRebuildReceipt(root, { candidateSha256: candidate.zipSha256 });
  const file = stageCandidate(root, candidate.zip);
  const result = await applyLambdaRebuild(applyInput(root, receipt, file), applyCtx(root, aws, receipt.file));
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.details.candidate_zip_sha256, candidate.zipSha256);
  assert.deepEqual(readPackage(aws.state.zip).memberHashes, candidate.memberHashes);
  assert.equal(result.details.rebuild.state, 'READY');
  assert.equal(result.details.after.fingerprint.revisionId, 'rev-2');
  // The receipt is consumed: a second apply with the same receipt is refused.
  const again = await applyLambdaRebuild(applyInput(root, receipt, file), applyCtx(root, fakeLambda({ zip: liveZip }), receipt.file));
  assert.equal(again.ok, false);
});

// The rebuild result is printed to the GitHub Actions log: production rebuild run 39636816351
// printed the live CHECKSOPS_DB_BRIDGE_TOKEN through before/after.configuration.
const SECRET_VALUE = 'cobt_live_0d9e8f7a6b5c4d3e2f1a0b9c8d7e6f5a4b3c2d1e';

test('the writer result names environment variables and hashes them, never printing a value', async () => {
  const root = tmpRepo();
  const candidate = buildCandidatePackage(path.join(root, 'aws/functions/api'));
  const aws = fakeLambda({ zip: writeZipMembers(LIVE_FILES), variables: { KEEP: '1', CHECKSOPS_DB_BRIDGE_TOKEN: SECRET_VALUE } });
  const receipt = issueRebuildReceipt(root, { candidateSha256: candidate.zipSha256 });
  const file = stageCandidate(root, candidate.zip);
  const result = await applyLambdaRebuild(applyInput(root, receipt, file), applyCtx(root, aws, receipt.file));
  assert.equal(result.ok, true, result.message);
  assert.equal(JSON.stringify(result, null, 2).includes(SECRET_VALUE), false);
  assert.deepEqual(result.details.before.configuration.Environment.variable_names, ['CHECKSOPS_DB_BRIDGE_TOKEN', 'KEEP']);
  assert.match(result.details.before.configuration.Environment.variables_sha256, /^[0-9a-f]{64}$/);
  assert.deepEqual(result.details.after.configuration, result.details.before.configuration);
});

test('a value-only environment change after the upload fails with key names, never values', async () => {
  const root = tmpRepo();
  const candidate = buildCandidatePackage(path.join(root, 'aws/functions/api'));
  const aws = fakeLambda({ zip: writeZipMembers(LIVE_FILES), variables: { KEEP: '1', CHECKSOPS_DB_BRIDGE_TOKEN: SECRET_VALUE } });
  const rotated = `${SECRET_VALUE}-rotated`;
  const update = aws.updateFunctionCode;
  aws.updateFunctionCode = async (input) => {
    const res = await update(input);
    aws.state.variables.CHECKSOPS_DB_BRIDGE_TOKEN = rotated;
    return res;
  };
  const receipt = issueRebuildReceipt(root, { candidateSha256: candidate.zipSha256 });
  const file = stageCandidate(root, candidate.zip);
  const result = await applyLambdaRebuild(applyInput(root, receipt, file), applyCtx(root, aws, receipt.file));
  assert.equal(result.ok, false);
  assert.equal(result.code, CODES.UNRELATED_MUTATION);
  assert.deepEqual(result.details.changed_environment_keys, ['CHECKSOPS_DB_BRIDGE_TOKEN']);
  assert.deepEqual(result.details.before.Environment.variable_names, result.details.after.Environment.variable_names);
  const printed = JSON.stringify(result, null, 2);
  assert.equal(printed.includes(SECRET_VALUE), false);
  assert.equal(printed.includes(rotated), false);
});

test('the writer refuses a candidate the receipt does not own, a candidate outside the guard state, and live drift', async () => {
  const root = tmpRepo();
  const candidate = buildCandidatePackage(path.join(root, 'aws/functions/api'));
  const liveZip = writeZipMembers(LIVE_FILES);
  const receipt = issueRebuildReceipt(root, { candidateSha256: candidate.zipSha256 });
  const file = stageCandidate(root, candidate.zip);

  const tampered = path.join(root, '.deployment-guard', 'other.zip');
  fs.writeFileSync(tampered, writeZipMembers({ ...CANDIDATE_FILES, 'index.mjs': 'export const handler = "tampered";\n' }));
  const notOwned = await applyLambdaRebuild(applyInput(root, receipt, tampered), applyCtx(root, fakeLambda({ zip: liveZip }), receipt.file));
  assert.equal(notOwned.code, CODES.RECEIPT_MISMATCH);

  const outside = path.join(root, 'outside.zip');
  fs.writeFileSync(outside, candidate.zip);
  assert.equal(resolveCandidateZip(root, outside).code, CODES.UNRELATED_MUTATION);
  const outsideResult = await applyLambdaRebuild(applyInput(root, receipt, outside), applyCtx(root, fakeLambda({ zip: liveZip }), receipt.file));
  assert.equal(outsideResult.code, CODES.UNRELATED_MUTATION);

  const drifted = await applyLambdaRebuild(applyInput(root, receipt, file), applyCtx(root, fakeLambda({ zip: liveZip, revisionId: 'rev-9' }), receipt.file));
  assert.equal(drifted.code, CODES.DEPLOYMENT_COLLISION);

  const unlisted = await applyLambdaRebuild(applyInput(root, receipt, file, { plan: { ...FULL_PLAN, removed: {} } }), applyCtx(root, fakeLambda({ zip: liveZip }), receipt.file));
  assert.equal(unlisted.code, CODES.SOURCE_RECONCILIATION_REQUIRED);

  const noFlag = await applyLambdaRebuild(applyInput(root, receipt, file), { ...applyCtx(root, fakeLambda({ zip: liveZip }), receipt.file), env: { CHECKSOPS_DEPLOYMENT_GUARD_RECEIPT: receipt.file } });
  assert.equal(noFlag.code, CODES.GUARD_APPLY_FORBIDDEN);
  const restore = await applyLambdaRebuild(applyInput(root, receipt, file, { restore: true }), applyCtx(root, fakeLambda({ zip: liveZip }), receipt.file));
  assert.equal(restore.code, CODES.STALE_PACKAGE);
});

test('an overlay receipt cannot authorize a rebuild', async () => {
  const root = tmpRepo();
  const candidate = buildCandidatePackage(path.join(root, 'aws/functions/api'));
  const lease = acquireLease(root, { workstream_id: 'ws-rebuild', component: 'checksops-staging-api', environment: 'staging', commit: SHA }, NOW);
  const overlay = issueReceipt(root, {
    workstream_id: 'ws-rebuild', branch: 'main', commit: SHA, target_environment: 'staging', target_component: 'checksops-staging-api',
    deployment_type: 'lambda-overlay', owned_components: ['write.mjs'], preflight_live_fingerprint: { codeSha256: 'live-code', revisionId: 'rev-1' }, lease: lease.details.lease,
  }, { now: NOW });
  const file = stageCandidate(root, candidate.zip);
  const result = await applyLambdaRebuild(applyInput(root, overlay.details, file), applyCtx(root, fakeLambda({ zip: writeZipMembers(LIVE_FILES) }), overlay.details.file));
  assert.equal(result.code, CODES.RECEIPT_MISMATCH);
});

const ENV = { GITHUB_SHA: SHA, GITHUB_REF_NAME: 'main', GITHUB_ACTOR: 'owner', GITHUB_RUN_ID: '777', CHECKSOPS_REBUILD_ENVIRONMENT: 'staging' };
const liveDeps = (zip, extra = {}) => ({
  inspectLive: async () => ({ functionName: 'checksops-staging-api', codeSha256: 'live-code', revisionId: 'rev-1', ...readPackage(zip) }),
  signer: (unsigned) => unsigned,
  ...extra,
});

test('preflight inspect reports BLOCKED with the unlisted differences and writes the diff file', async () => {
  const root = tmpRepo({ plan: { function_name: 'checksops-staging-api', members: {}, added: {}, removed: {}, dependencies: {} } });
  const result = await preflight({ ...ENV, CHECKSOPS_REBUILD_MODE: 'inspect' }, { root, ...liveDeps(writeZipMembers(LIVE_FILES)) });
  assert.equal(result.state, 'BLOCKED');
  assert.equal(result.mutation, false);
  assert.equal(result.problems.length, 4);
  assert.ok(fs.existsSync(path.join(root, '.deployment-guard/rebuild-diff-staging.json')));
  assert.ok(!fs.existsSync(path.join(root, '.deployment-guard/rebuild-candidate-staging.zip')));
});

test('preflight apply needs the inspect CodeSha256 and the exact phrase, then issues a rebuild receipt and the candidate', async () => {
  const root = tmpRepo();
  const live = writeZipMembers(LIVE_FILES);
  await assert.rejects(
    preflight({ ...ENV, CHECKSOPS_REBUILD_MODE: 'apply', CHECKSOPS_EXPECTED_LIVE_CODE_SHA256: 'live-code', CHECKSOPS_REBUILD_APPROVAL: 'deploy please' }, { root, ...liveDeps(live) }),
    (error) => error.code === CODES.PRODUCTION_APPROVAL_REQUIRED,
  );
  await assert.rejects(
    preflight({ ...ENV, CHECKSOPS_REBUILD_MODE: 'apply', CHECKSOPS_EXPECTED_LIVE_CODE_SHA256: 'stale', CHECKSOPS_REBUILD_APPROVAL: approvalPhrase('staging') }, { root, ...liveDeps(live) }),
    (error) => error.code === CODES.DEPLOYMENT_COLLISION,
  );
  const result = await preflight({ ...ENV, CHECKSOPS_REBUILD_MODE: 'apply', CHECKSOPS_EXPECTED_LIVE_CODE_SHA256: 'live-code', CHECKSOPS_REBUILD_APPROVAL: approvalPhrase('staging') }, { root, ...liveDeps(live) });
  assert.equal(result.state, 'READY');
  const receipt = JSON.parse(fs.readFileSync(result.authorization.receiptFile, 'utf8'));
  assert.equal(receipt.deployment_type, REBUILD_DEPLOYMENT_TYPE);
  assert.deepEqual(receipt.owned_components, [fullPackageComponent(result.candidate_zip_sha256)]);
  assert.equal(sha256(fs.readFileSync(result.authorization.candidateZip)), result.candidate_zip_sha256);
  const input = JSON.parse(fs.readFileSync(result.authorization.rebuildInput, 'utf8'));
  assert.equal(input.candidate_zip_path, result.authorization.candidateZip);
  // The writer accepts exactly what the preflight produced.
  const aws = fakeLambda({ zip: live });
  // The preflight issued the receipt at the real clock; apply at the real clock too.
  const applied = await applyLambdaRebuild({ ...input, apply: true }, { ...applyCtx(root, aws, input.receipt_path), now: Date.now() });
  assert.equal(applied.ok, true, JSON.stringify(applied));
});

test('production apply needs a staging acceptance reference and refuses an unlisted plan', async () => {
  assert.throws(() => validateApplyInputs({ environment: 'production', approval: approvalPhrase('production'), stagingAcceptance: '', expectedLiveCodeSha256: 'x', liveCodeSha256: 'x' }), (error) => error.code === CODES.PRODUCTION_APPROVAL_REQUIRED);
  assert.doesNotThrow(() => validateApplyInputs({ environment: 'production', approval: approvalPhrase('production'), stagingAcceptance: 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/1', expectedLiveCodeSha256: 'x', liveCodeSha256: 'x' }));
  const root = tmpRepo({ plan: { function_name: 'checksops-staging-api', members: {}, added: {}, removed: {}, dependencies: {} } });
  await assert.rejects(
    preflight({ ...ENV, CHECKSOPS_REBUILD_MODE: 'apply', CHECKSOPS_EXPECTED_LIVE_CODE_SHA256: 'live-code', CHECKSOPS_REBUILD_APPROVAL: approvalPhrase('staging') }, { root, ...liveDeps(writeZipMembers(LIVE_FILES)) }),
    (error) => error.code === CODES.SOURCE_RECONCILIATION_REQUIRED,
  );
});

test('preflight verify passes only when the live package equals the candidate', async () => {
  const root = tmpRepo();
  const candidateZip = buildCandidatePackage(path.join(root, 'aws/functions/api')).zip;
  const verified = await preflight({ ...ENV, CHECKSOPS_REBUILD_MODE: 'verify' }, { root, ...liveDeps(candidateZip) });
  assert.equal(verified.state, 'VERIFIED');
  await assert.rejects(
    preflight({ ...ENV, CHECKSOPS_REBUILD_MODE: 'verify' }, { root, ...liveDeps(writeZipMembers(LIVE_FILES)) }),
    (error) => error.code === CODES.DEPLOYMENT_COLLISION,
  );
});

test('transfer to bank (2026-11-13, planning only): its seven API files wait for the full-package rebuild; only the seventh sections list them', () => {
  const raw = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/lambda-rebuild-plan.json'), 'utf8'));
  const manifest = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, TRANSFER_TO_BANK_MANIFEST), 'utf8'));
  const apiRoot = path.join(REPO_ROOT, 'aws/functions/api');
  const ADDS = ['wallet-withdraw-limits.mjs', 'fed-holidays.mjs', 'providers/production/moov-wallet-withdraw.mjs'];
  const REPLACES = ['app-services.mjs', 'providers/catalog.mjs', 'providers/moov-status-catch-up.mjs', 'providers.mjs'];
  assert.deepEqual(Object.keys(manifest.members).sort(), [...ADDS, ...REPLACES].sort());
  assert.equal(manifest.deploy_authorized, false);
  assert.ok(manifest.notes.includes('full-package API rebuild'));
  for (const [name, entry] of Object.entries(manifest.members)) {
    // Main's bytes are the accepted bytes (unless main changed the file since, listed); each REPLACE starts from the bytes its
    // overlay row recorded live, never main's.
    assert.equal(seventhSectionBytes(apiRoot, name), entry.accepted_sha256, name);
    assert.equal(entry.operation, ADDS.includes(name) ? 'add' : 'replace', name);
    if (entry.operation === 'replace') assert.notEqual(entry.live_sha256, entry.accepted_sha256, name);
    else assert.equal(entry.live_sha256, null, name);
  }
  // The applied sixth sections (history[5] in both environments) list only the settlement bank fallback.
  for (const [environment, section] of [['staging', raw.environments.staging.history[5]], ['production', raw.environments.production.history[5]]]) {
    assert.equal(section.status, 'applied', environment);
    for (const name of [...ADDS, ...REPLACES]) {
      assert.equal(section.members[name], undefined, `${environment} ${name}`);
      assert.equal(section.added[name], undefined, `${environment} ${name}`);
    }
  }
  // The seventh sections (staging inspect 43458069245, applied 43460848634; production inspect 43461114623, applied
  // 43464046767; history[6] in both since the eighth) list exactly these seven, from the manifest's live bytes to main's:
  // four changed, three added.
  const staging = raw.environments.staging.history[6];
  const production = raw.environments.production.history[6];
  // The eighth sections (staging inspect 43602853354, applied 43604345243; production inspect 43604759009, applied
  // 43606264549) and every later applied section list none of them: they are live with main's bytes. The thirteenth staging
  // section (inspect 47378869567, the SQL 177 API) and the thirteenth production section (inspect 47383818208) list
  // providers/catalog.mjs again, from those bytes to the SQL 177 API's (the thirteenth staging section is history[12] since the
  // fourteenth, inspect 47448529898, which lists it once more, to the Check Alt business unit API's; the thirteenth production
  // section is history[12] since the fourteenth, inspect 47455233898, which does the same).
  for (const [environment, section] of [...raw.environments.staging.history.slice(7, 12).map((section, i) => [`staging ${i + 8}`, section]), ...raw.environments.production.history.slice(7, 12).map((section, i) => [`production ${i + 8}`, section])]) {
    for (const name of [...ADDS, ...REPLACES]) {
      assert.equal(section.members[name], undefined, `${environment} ${name}`);
      assert.equal(section.added[name], undefined, `${environment} ${name}`);
    }
  }
  assert.equal(staging.status, 'applied');
  assert.equal(production.status, 'applied');
  assert.equal(production.applied.run_id, '43464046767');
  for (const [environment, section] of [['staging', staging], ['production', production]]) {
    assert.deepEqual(Object.keys(section.members).sort(), [...REPLACES].sort(), environment);
    assert.deepEqual(Object.keys(section.added).sort(), [...ADDS].sort(), environment);
    for (const name of REPLACES) {
      assert.equal(section.members[name].live_sha256, manifest.members[name].live_sha256, `${environment} ${name}`);
      assert.equal(section.members[name].accepted_sha256, manifest.members[name].accepted_sha256, `${environment} ${name}`);
    }
    for (const name of ADDS) assert.equal(section.added[name], manifest.members[name].accepted_sha256, `${environment} ${name}`);
  }
  // The manifest stays planning only: the rebuild, not an overlay, carries these files to production.
  assert.equal(manifest.deploy_authorized, false);
  // Already listed as changed since the applied sections that record their older bytes.
  for (const name of ['providers.mjs', 'providers/catalog.mjs']) assert.equal(CHANGED_SINCE_SECOND_REBUILD[name], 'changed', name);
  assert.ok(CHANGED_SINCE_FOURTH_PRODUCTION_REBUILD.has('app-services.mjs'));
});

test('vendor payments API (2026-11-13): its three REPLACEs went through the production overlay plan from their applied bytes (production runs 43548581455, 43548654658, 43548826506, recorded applied); no recorded rebuild section lists them', () => {
  const raw = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/lambda-rebuild-plan.json'), 'utf8'));
  const manifest = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, VENDOR_API_MANIFEST), 'utf8'));
  const overlay = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/production-api-overlay-plan.json'), 'utf8'));
  const apiRoot = path.join(REPO_ROOT, 'aws/functions/api');
  const REPLACES = ['providers/production/moov-send.mjs', 'workflow-rpc.mjs', 'tenant-billing-handlers.mjs'];
  assert.deepEqual(Object.keys(manifest.members), REPLACES);
  assert.equal(manifest.deploy_authorized, false);
  const deskMonitoring = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, DESK_MONITORING_MANIFEST), 'utf8')).members;
  for (const [name, entry] of Object.entries(manifest.members)) {
    // Main's bytes accepted (for workflow-rpc.mjs, until the Claim Ledger relink and then the desk set monitoring plans moved
    // it on: the applied bytes those plans start from); each starts from the bytes its overlay row recorded live (an applied
    // record), never main's.
    // (For tenant-billing-handlers.mjs, until the tenant company type API field plan, 2026-12-02, planning only, moved it on:
    // the applied bytes that plan starts from.)
    const relinkEntry = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, RELINK_API_MANIFEST), 'utf8')).members[name];
    const companyTypeEntry = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, COMPANY_TYPE_API_MANIFEST), 'utf8')).members[name];
    if (companyTypeEntry) assert.equal(companyTypeEntry.accepted_sha256, sha256(fs.readFileSync(path.join(apiRoot, name))), `${name}: main's bytes are the company type plan's accepted bytes`);
    // (For moov-send.mjs, until the automatic payout job plan, 2026-12-15, planning only, moved it on: the applied bytes
    // that plan starts from.)
    // (And main's bytes read before the wallet-aware payout speeds plan, 2026-12-17, planning only, which moved it on again.)
    const payoutJobEntry = AUTO_PAYOUT_JOB.members[name];
    if (payoutJobEntry) assert.equal(payoutJobEntry.accepted_sha256, walletSpeedsBefore(name, sha256(fs.readFileSync(path.join(apiRoot, name)))), `${name}: main's bytes are the automatic payout job plan's accepted bytes`);
    assert.equal(deskMonitoring[name]?.live_sha256 ?? relinkEntry?.live_sha256 ?? companyTypeEntry?.live_sha256 ?? payoutJobEntry?.live_sha256 ?? sha256(fs.readFileSync(path.join(apiRoot, name))), entry.accepted_sha256, name);
    assert.equal(entry.operation, 'replace', name);
    assert.notEqual(entry.live_sha256, entry.accepted_sha256, name);
    // Applied 2026-11-14: the row expects main's bytes and names the applied record; read before the applies, it is the
    // planning row (the bytes it recorded live expected, the planning manifest named).
    // (The automatic payout job plan's row for moov-send.mjs is read back to the row its previous manifest records.)
    const row = relinkPre(autoPayoutJobRowPre(overlay.members[name]));
    assert.deepEqual([row.accepted_sha256, row.expected_live_sha256, row.manifest], [entry.accepted_sha256, entry.accepted_sha256, VENDOR_API_APPLIED_MANIFEST], name);
    const planningRow = vendorApiRecordPre(row);
    assert.deepEqual([planningRow.accepted_sha256, planningRow.expected_live_sha256, planningRow.manifest], [entry.accepted_sha256, entry.live_sha256, VENDOR_API_MANIFEST], name);
    assert.deepEqual(vendorApiPre(row).manifest, entry.previous_manifest, name);
  }
  // The applied seventh sections (history[6] in both environments) list none of them, and neither do the eighth sections
  // (staging inspect 43602853354, applied 43604345243; production inspect 43604759009, applied 43606264549): their inspects count
  // them as same, live with main's bytes.
  for (const [environment, section] of [['staging', raw.environments.staging.history[6]], ['production', raw.environments.production.history[6]]]) {
    assert.equal(section.status, 'applied', environment);
    for (const name of REPLACES) {
      assert.equal(section.members[name], undefined, `${environment} ${name}`);
      assert.equal(section.added[name], undefined, `${environment} ${name}`);
    }
  }
  // The staging eighth section is history[7] since the ninth (inspect 44146738768, the Secrets Manager read cache), which
  // lists none of them either.
  assert.equal(raw.environments.staging.history[7].status, 'applied');
  // The production eighth section is history[7] since the ninth (inspect 44152135321), which lists none of them either.
  assert.equal(raw.environments.production.history[7].status, 'applied');
  // (The entry that read staging's current section reads history[25] since the twenty-seventh staging section, inspect
  // 49648041013: that section lists moov-send.mjs, moved on by the automatic payout job plan from the bytes this plan applied.)
  const twentySeventh = [raw.environments.staging, ...raw.environments.staging.history].find((section) => section.inspect?.run_id === '49648041013');
  assert.equal(twentySeventh.members['providers/production/moov-send.mjs'].live_sha256, manifest.members['providers/production/moov-send.mjs'].accepted_sha256);
  assert.equal(twentySeventh.members['providers/production/moov-send.mjs'].accepted_sha256, AUTO_PAYOUT_JOB.members['providers/production/moov-send.mjs'].accepted_sha256);
  for (const name of REPLACES.slice(1)) assert.equal(twentySeventh.members[name], undefined, name);
  for (const [environment, section] of [['staging', raw.environments.staging.history[7]], ['staging ninth', raw.environments.staging.history[8]], ['staging tenth', raw.environments.staging.history[9]], ['staging eleventh', raw.environments.staging.history[10]], ['staging twelfth', raw.environments.staging.history[11]], ['staging thirteenth', raw.environments.staging.history[12]], ['staging twenty-sixth', raw.environments.staging.history[25]], ['production', raw.environments.production.history[7]], ['production ninth', raw.environments.production.history[8]], ['production tenth', raw.environments.production.history[9]], ['production eleventh', raw.environments.production.history[10]], ['production twelfth', raw.environments.production.history[11]], ['production thirteenth', raw.environments.production.history[12]], ['production fourteenth', raw.environments.production.history[13]], ['production fifteenth', raw.environments.production.history[14]]]) {
    for (const name of REPLACES) {
      assert.equal(section.members[name], undefined, `${environment} ${name}`);
      assert.equal(section.added[name], undefined, `${environment} ${name}`);
    }
  }
  // The sixteenth production section (inspect 49693064485, applied by run 49696437587; history[15] since the seventeenth) lists moov-send.mjs from the
  // bytes this plan applied to main's, as the twenty-seventh staging section does, and none of the other two.
  assertSixteenthProductionApplied(raw);
  assert.deepEqual(raw.environments.production.history[15].members['providers/production/moov-send.mjs'], twentySeventh.members['providers/production/moov-send.mjs']);
  for (const name of REPLACES.slice(1)) assert.equal(raw.environments.production.history[15].members[name], undefined, name);
});

test('desk set monitoring API (2026-11-14, SQL 166): its two REPLACEs went through the production overlay plan from their applied bytes (production runs 43645016323 and 43645128104, recorded applied); no recorded rebuild section lists either member', () => {
  const raw = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/lambda-rebuild-plan.json'), 'utf8'));
  const manifest = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, DESK_MONITORING_MANIFEST), 'utf8'));
  const overlay = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/production-api-overlay-plan.json'), 'utf8'));
  const apiRoot = path.join(REPO_ROOT, 'aws/functions/api');
  const REPLACES = ['mortgage-desk-return.mjs', 'workflow-rpc.mjs'];
  assert.deepEqual(Object.keys(manifest.members), REPLACES);
  assert.equal(manifest.deploy_authorized, false);
  for (const [name, entry] of Object.entries(manifest.members)) {
    // Main's bytes accepted; each starts from the bytes its applied record put live, never main's.
    // (Main's bytes as they stood before the Monitored Claims API plan, 2026-12-07, and the second loss draft API plan,
    // 2026-12-08, moved workflow-rpc.mjs on, and before the first endorsement emails API plan, 2026-12-18, moved it on again.)
    assert.equal(monitoredClaimsBefore(name, secondLossDraftBefore(name, firstEmailsBefore(name, sha256(fs.readFileSync(path.join(apiRoot, name)))))), entry.accepted_sha256, name);
    assert.equal(entry.operation, 'replace', name);
    assert.notEqual(entry.live_sha256, entry.accepted_sha256, name);
    // Applied 2026-11-14: the row expects main's bytes and names the applied record; read before the applies, it is the
    // planning row (the bytes it recorded live expected, the planning manifest named).
    const row = monitoredClaimsRowPre(overlay.members[name]);
    assert.deepEqual([row.operation, row.accepted_sha256, row.expected_live_sha256, row.manifest], ['replace', entry.accepted_sha256, entry.accepted_sha256, DESK_RELINK_APPLIED_MANIFEST], name);
    const planningRow = deskRecordPre(row);
    assert.deepEqual([planningRow.operation, planningRow.accepted_sha256, planningRow.expected_live_sha256, planningRow.manifest], ['replace', entry.accepted_sha256, entry.live_sha256, DESK_MONITORING_MANIFEST], name);
    const before = deskMonitoringPre(row);
    // Before this plan: mortgage-desk-return.mjs's SQL 122 ADD (its applied bytes); workflow-rpc.mjs's Claim Ledger relink row
    // (#1911, its planning bytes, which these accepted bytes include), itself starting from the applied bytes.
    const previousAccepted = DESK_MONITORING_PREVIOUS_ROWS[name].accepted_from_manifest
      ? JSON.parse(fs.readFileSync(path.join(REPO_ROOT, RELINK_API_MANIFEST), 'utf8')).members[name].accepted_sha256
      : entry.live_sha256;
    assert.deepEqual([before.operation, before.accepted_sha256, before.manifest], [DESK_MONITORING_PREVIOUS_ROWS[name].operation, previousAccepted, DESK_MONITORING_PREVIOUS_ROWS[name].manifest], name);
    assert.equal(relinkPre(row).accepted_sha256, entry.live_sha256, name);
  }
  // No section, applied or in history, in either environment lists them: every rebuild inspect (the eighth production one,
  // 43604759009 at main 49f34426e, applied 43606264549 at aa107d30) counted them as same, so production runs the applied
  // bytes each REPLACE expects.
  for (const environment of ['staging', 'production']) {
    const sections = [...(raw.environments[environment].history || []), raw.environments[environment]];
    for (const [index, section] of sections.entries()) {
      // (Except the thirty-fourth staging section, inspect 50352441705, which lists workflow-rpc.mjs from the first endorsement
      // emails plan's live bytes to main's, and the twenty-first production section, inspect 50358459353, which lists the same
      // row; checked below.)
      if (FIRST_EMAILS_INSPECTS.includes(section.inspect?.run_id)) continue;
      for (const name of REPLACES) {
        for (const key of ['members', 'added', 'removed']) assert.equal(section[key]?.[name], undefined, `${environment} ${index} ${key} ${name}`);
      }
    }
  }
  for (const name of REPLACES) assertFirstEmailsRows(raw, name);
});

test('transfer to bank settlement bank API (2026-11-15): moov-wallet-withdraw.mjs REPLACEd the seventh rebuild\'s bytes through the production overlay plan (production run 43707362722, recorded applied); no section after the seventh lists it', () => {
  const raw = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/lambda-rebuild-plan.json'), 'utf8'));
  const manifest = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, SETTLEMENT_API_MANIFEST), 'utf8'));
  const t2b = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, TRANSFER_TO_BANK_MANIFEST), 'utf8'));
  const overlay = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/production-api-overlay-plan.json'), 'utf8'));
  const apiRoot = path.join(REPO_ROOT, 'aws/functions/api');
  const NAME = 'providers/production/moov-wallet-withdraw.mjs';
  assert.deepEqual(Object.keys(manifest.members), [NAME]);
  assert.equal(manifest.deploy_authorized, false);
  const entry = manifest.members[NAME];
  assert.deepEqual(entry, { live_sha256: t2b.members[NAME].accepted_sha256, accepted_sha256: sha256(fs.readFileSync(path.join(apiRoot, NAME))), operation: 'replace', previous_manifest: TRANSFER_TO_BANK_MANIFEST });
  // Applied 2026-11-15: the row expects main's bytes and names the applied record; read before the apply, it is the planning
  // row (the bytes the seventh rebuild put live expected, the planning manifest named).
  assert.deepEqual(overlay.members[NAME], { operation: 'replace', accepted_sha256: entry.accepted_sha256, expected_live_sha256: entry.accepted_sha256, sql_before: null, manifest: SETTLEMENT_API_APPLIED_MANIFEST });
  assert.deepEqual(settlementRecordPre(overlay.members[NAME]), { operation: 'replace', accepted_sha256: entry.accepted_sha256, expected_live_sha256: entry.live_sha256, sql_before: null, manifest: SETTLEMENT_API_MANIFEST });
  assert.ok(OVERLAY_PLAN_CHANGES.has(NAME));
  assert.ok(CHANGED_SINCE_SEVENTH_SECTION.has(NAME));
  // The seventh sections (history[6] in both environments) ADDed the bytes the REPLACE expects live; the eighth and current
  // sections list nothing for it (counted as same), so both functions run those bytes.
  for (const environment of ['staging', 'production']) {
    const env = raw.environments[environment];
    assert.equal(env.history[6].added[NAME], entry.live_sha256, environment);
    assert.equal(env.history[6].status, 'applied', environment);
    for (const section of [...env.history.slice(7), env]) {
      for (const key of ['members', 'added', 'removed']) assert.equal(section[key]?.[NAME], undefined, `${environment} ${key}`);
    }
  }
  // The rebuild plan is not changed by this plan; sweep-read.mjs, which the new bytes import, is unchanged since the sixth
  // sections put it live.
  const sixth = raw.environments.production.history[5];
  assert.equal(sixth.members['providers/parity/sweep-read.mjs'].accepted_sha256, sha256(fs.readFileSync(path.join(apiRoot, 'providers/parity/sweep-read.mjs'))));
});

test('SQL 177 bank numbers API (2026-12-04, planning only): its six API files wait for the full-package rebuild; no recorded section lists them, and each REPLACE starts from the bytes the twelfth rebuild left live', () => {
  const raw = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/lambda-rebuild-plan.json'), 'utf8'));
  const overlay = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/production-api-overlay-plan.json'), 'utf8'));
  const apiRoot = path.join(REPO_ROOT, 'aws/functions/api');
  const ADD = 'providers/onboarding/checkalt-reveal.mjs';
  const REPLACES = ['auth-financial-totp.mjs', 'data.mjs', 'secret-columns.mjs', 'providers/onboarding/handlers.mjs', 'providers/catalog.mjs'];
  assert.deepEqual(Object.keys(SQL177_API.members), [ADD, ...REPLACES]);
  assert.equal(SQL177_API.deploy_authorized, false);
  assert.ok(SQL177_API.notes.includes('full-package API rebuild'));
  for (const [name, entry] of Object.entries(SQL177_API.members)) {
    // Main's bytes are the accepted bytes (read through the Check Alt business unit API plan, which came later and moved
    // providers/catalog.mjs on again); each REPLACE starts from the bytes its overlay row recorded, never main's.
    assert.equal(checkaltBuBefore(name, tenantFiKeyBefore(name, feePlanBefore(name, bankRemoveBefore(name, ownFiKeyBefore(name, sha256(fs.readFileSync(path.join(apiRoot, name)))))))), entry.accepted_sha256, name);
    if (entry.operation === 'replace') {
      assert.notEqual(entry.live_sha256, entry.accepted_sha256, name);
      assert.equal(sql177Before(name, entry.accepted_sha256), entry.live_sha256, name);
    } else assert.equal(entry.live_sha256, null, name);
    // The overlay rows name this manifest (providers/catalog.mjs read back through the Check Alt business unit API plan,
    // which came later); read back, each is its previous record's row.
    assert.equal(checkaltBuRowPre(overlay.members[name]).manifest, SQL177_API_MANIFEST, name);
    const before = sql177RowPre(overlay.members[name]);
    if (entry.operation === 'add') assert.equal(before, undefined, name);
    else assert.deepEqual([before.accepted_sha256, before.manifest], [entry.live_sha256, entry.previous_manifest], name);
  }
  // The twelfth sections (production apply 47216240312, VERIFIED; history[11] in both since the thirteenth sections), list
  // none of the six: they counted them as the same as main, so main's pre-plan bytes were live.
  for (const [environment, section] of [['staging', raw.environments.staging.history[11]], ['production', raw.environments.production.history[11]]]) {
    assert.equal(section.status, 'applied', environment);
    for (const name of [ADD, ...REPLACES]) {
      assert.equal(section.members[name], undefined, `${environment} ${name}`);
      assert.equal(section.added[name], undefined, `${environment} ${name}`);
    }
  }
  assert.equal(raw.environments.production.history[11].status, 'applied');
  assert.equal(raw.environments.production.history[11].applied.run_id, '47216240312');
  assert.equal(raw.environments.production.history[11].applied.state, 'VERIFIED');
});

test('Check Alt business unit API (SQL 179, 2026-12-04, planning only): its four API files go through the full-package rebuild; only the fourteenth sections list the new bytes, and each REPLACE starts from the bytes the thirteenth rebuild left live', () => {
  const raw = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/lambda-rebuild-plan.json'), 'utf8'));
  const overlay = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/production-api-overlay-plan.json'), 'utf8'));
  const apiRoot = path.join(REPO_ROOT, 'aws/functions/api');
  const ADD = 'providers/checkalt-business-unit.mjs';
  const CATALOG = 'providers/catalog.mjs';
  const REPLACES = ['providers/production/checkalt-register.mjs', 'providers/parity/checkalt-functions.mjs', CATALOG];
  assert.deepEqual(Object.keys(CHECKALT_BU_API.members), [ADD, ...REPLACES]);
  assert.equal(CHECKALT_BU_API.deploy_authorized, false);
  assert.ok(CHECKALT_BU_API.notes.includes('full-package API rebuild'));
  for (const [name, entry] of Object.entries(CHECKALT_BU_API.members)) {
    // Main's bytes are the accepted bytes (read through the Check Alt tenant FI key API plan, 2026-12-05, which came later and
    // moved the three REPLACEs on again); each REPLACE starts from the bytes its overlay row recorded, never main's.
    assert.equal(tenantFiKeyBefore(name, feePlanBefore(name, bankRemoveBefore(name, ownFiKeyBefore(name, sha256(fs.readFileSync(path.join(apiRoot, name))))))), entry.accepted_sha256, name);
    if (entry.operation === 'replace') {
      assert.notEqual(entry.live_sha256, entry.accepted_sha256, name);
      assert.equal(checkaltBuBefore(name, entry.accepted_sha256), entry.live_sha256, name);
    } else assert.equal(entry.live_sha256, null, name);
    // The overlay rows name this manifest (read back through the tenant FI key plan); read back, each is its previous
    // record's row.
    assert.equal(tenantFiKeyRowPre(overlay.members[name]).manifest, CHECKALT_BU_API_MANIFEST, name);
    const before = checkaltBuRowPre(overlay.members[name]);
    if (entry.operation === 'add') assert.equal(before, undefined, name);
    else assert.deepEqual([before.accepted_sha256, before.manifest], [entry.live_sha256, entry.previous_manifest], name);
  }
  // The thirteenth sections (production apply 47387423274, VERIFIED; history[12] in both since the fourteenth sections:
  // staging inspect 47448529898, applied 47454405694; production inspect 47455233898, accepted, planning only) put
  // providers/catalog.mjs's SQL 177 bytes live (the REPLACE's starting point) and list none of the other three, so they
  // counted those as the same as main. No section in history lists the new bytes.
  for (const [environment, section] of [['staging', raw.environments.staging.history[12]], ['production', raw.environments.production.history[12]]]) {
    assert.equal(section.status, 'applied', environment);
    assert.equal(section.applied.state, 'VERIFIED', environment);
    assert.equal(section.members[CATALOG].accepted_sha256, CHECKALT_BU_API.members[CATALOG].live_sha256, environment);
    for (const name of [ADD, ...REPLACES.filter((n) => n !== CATALOG)]) {
      assert.equal(section.members[name], undefined, `${environment} ${name}`);
      assert.equal(section.added[name], undefined, `${environment} ${name}`);
    }
    // (The staging history also holds the fourteenth section, history[13] since the fifteenth, inspect 47650663042; it is
    // checked below.)
    for (const past of [...raw.environments[environment].history.slice(0, 13), section]) {
      for (const [name, entry] of Object.entries(CHECKALT_BU_API.members)) {
        assert.notEqual(past.members?.[name]?.accepted_sha256, entry.accepted_sha256, `${environment} ${name}`);
        assert.equal(past.added?.[name], undefined, `${environment} ${name}`);
      }
    }
  }
  assert.equal(raw.environments.production.history[12].applied.run_id, '47387423274');
  // The fourteenth sections list exactly these four, from the manifest's live bytes to main's (staging's is history[13]
  // since the fifteenth section, inspect 47650663042, the Check Alt tenant FI key API; production's is history[13] since
  // its fifteenth, inspect 48584011141, the partner webhook rebuild).
  for (const [environment, current] of [['staging', raw.environments.staging.history[13]], ['production', raw.environments.production.history[13]]]) {
    assert.equal(current.status, 'applied', environment);
    assert.equal(current.applied.state, 'VERIFIED', environment);
    for (const [name, entry] of Object.entries(CHECKALT_BU_API.members)) {
      if (entry.operation === 'add') assert.equal(current.added[name], entry.accepted_sha256, `${environment} ${name}`);
      else assert.deepEqual(current.members[name], { live_sha256: entry.live_sha256, accepted_sha256: entry.accepted_sha256 }, `${environment} ${name}`);
    }
  }
});

test('Check Alt tenant FI key API (2026-12-05, planning only): its eight API files wait for the full-package rebuild; only the fifteenth staging section lists the new bytes, and each REPLACE starts from the bytes its row recorded', () => {
  const raw = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/lambda-rebuild-plan.json'), 'utf8'));
  const overlay = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/production-api-overlay-plan.json'), 'utf8'));
  const apiRoot = path.join(REPO_ROOT, 'aws/functions/api');
  const ADD = 'providers/checkalt-tenant-fi-key.mjs';
  const BU_REPLACES = ['providers/production/checkalt-register.mjs', 'providers/parity/checkalt-functions.mjs', 'providers/catalog.mjs'];
  assert.deepEqual(Object.keys(TENANT_FI_KEY_API.members), [ADD, 'providers/production/checkalt-register.mjs', 'providers/parity/checkalt-functions.mjs',
    'providers/production/checkalt-poll.mjs', 'providers/production/checkalt-status-reconcile.mjs', 'providers/production/checkalt-submit.mjs',
    'providers/production/checkalt-approve.mjs', 'providers/catalog.mjs']);
  assert.equal(TENANT_FI_KEY_API.deploy_authorized, false);
  assert.ok(TENANT_FI_KEY_API.notes.includes('full-package API rebuild'));
  assert.ok(TENANT_FI_KEY_API.notes.includes('CheckAltTenantFiKeySecrets'));
  for (const [name, entry] of Object.entries(TENANT_FI_KEY_API.members)) {
    // Main's bytes are the accepted bytes (read through the fee plan agreement API plan, 2026-12-07, planning only, which
    // came later and moved providers/catalog.mjs on again); each REPLACE starts from the bytes its overlay row recorded.
    assert.equal(feePlanBefore(name, bankRemoveBefore(name, ownFiKeyBefore(name, sha256(fs.readFileSync(path.join(apiRoot, name)))))), entry.accepted_sha256, name);
    if (entry.operation === 'replace') {
      assert.notEqual(entry.live_sha256, entry.accepted_sha256, name);
      assert.equal(tenantFiKeyBefore(name, entry.accepted_sha256), entry.live_sha256, name);
    } else assert.equal(entry.live_sha256, null, name);
    // The overlay rows name this manifest (providers/catalog.mjs read back through the fee plan agreement API plan); read
    // back, each is its previous record's row with its hold unchanged.
    assert.equal(feePlanRowPre(overlay.members[name]).manifest, TENANT_FI_KEY_API_MANIFEST, name);
    const before = tenantFiKeyRowPre(overlay.members[name]);
    if (entry.operation === 'add') assert.equal(before, undefined, name);
    else {
      assert.deepEqual([before.accepted_sha256, before.manifest], [entry.live_sha256, entry.previous_manifest], name);
      assert.equal(before.sql_before, overlay.members[name].sql_before, name);
    }
  }
  // The business unit plan's three REPLACEs start from the bytes the fourteenth sections (VERIFIED in both environments)
  // put live; the other four from the bytes those sections counted as the same as main. Staging's fourteenth section is
  // history[13] since the fifteenth (inspect 47650663042), which accepts these bytes, planning only (checked below).
  for (const [environment, current] of [['staging', raw.environments.staging.history[13]], ['production', raw.environments.production.history[13]]]) {
    assert.equal(current.status, 'applied', environment);
    assert.equal(current.applied.state, 'VERIFIED', environment);
    for (const name of BU_REPLACES) assert.equal(current.members[name].accepted_sha256, TENANT_FI_KEY_API.members[name].live_sha256, `${environment} ${name}`);
    // No applied section, current or past, lists the new bytes, apart from the fifteenth staging section (history[14], applied
    // by run 47657803869 and recorded by the sixteenth section's plan), checked below.
    for (const past of [...raw.environments[environment].history, raw.environments[environment]].filter((section) => section.status === 'applied' && section.inspect.run_id !== '47650663042')) {
      for (const [name, entry] of Object.entries(TENANT_FI_KEY_API.members)) {
        assert.notEqual(past.members?.[name]?.accepted_sha256, entry.accepted_sha256, `${environment} ${name}`);
        assert.equal(past.added?.[name], undefined, `${environment} ${name}`);
      }
    }
  }
  // The fifteenth staging section (inspect 47650663042, applied by run 47657803869; history[14] since the sixteenth, inspect
  // 48377463103) lists exactly these eight, from the manifest's live bytes to main's, plus the DB validator (SQL 180's
  // trigger, #2221).
  const fifteenth = raw.environments.staging.history[14];
  assert.equal(fifteenth.status, 'applied');
  assert.equal(fifteenth.applied.run_id, '47657803869');
  assert.equal(fifteenth.inspect.run_id, '47650663042');
  for (const [name, entry] of Object.entries(TENANT_FI_KEY_API.members)) {
    if (entry.operation === 'add') assert.equal(fifteenth.added[name], entry.accepted_sha256, name);
    else assert.deepEqual(fifteenth.members[name], { live_sha256: entry.live_sha256, accepted_sha256: entry.accepted_sha256 }, name);
  }
  assert.deepEqual(Object.keys(fifteenth.members).filter((name) => !TENANT_FI_KEY_API.members[name]), ['db-readonly-validate.mjs']);
});

test('Monitored Claims API (2026-12-07, SQL 185): its three REPLACEs go through the production overlay plan from their applied bytes, planning only', () => {
  const overlay = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/production-api-overlay-plan.json'), 'utf8'));
  const apiRoot = path.join(REPO_ROOT, 'aws/functions/api');
  const REPLACES = ['write-allowlist.mjs', 'write-check-workflow.mjs', 'workflow-rpc.mjs'];
  assert.deepEqual(Object.keys(MONITORED_CLAIMS_API.members), REPLACES);
  assert.equal(MONITORED_CLAIMS_API.deploy_authorized, false);
  for (const [name, entry] of Object.entries(MONITORED_CLAIMS_API.members)) {
    // Main's bytes accepted; each starts from the bytes its applied record put live, never main's.
    // (Main's bytes as they stood before the second loss draft API plan, 2026-12-08, moved workflow-rpc.mjs on.)
    assert.equal(secondLossDraftBefore(name, reviewEndorseBefore(name, sha256(fs.readFileSync(path.join(apiRoot, name))))), entry.accepted_sha256, name);
    assert.equal(monitoredClaimsBefore(name, entry.accepted_sha256), entry.live_sha256, name);
    assert.notEqual(entry.live_sha256, entry.accepted_sha256, name);
    const previous = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, entry.previous_manifest), 'utf8')).members[name];
    assert.deepEqual([previous.live_sha256, previous.accepted_sha256], [entry.live_sha256, entry.live_sha256], `${name}: the previous manifest is an applied record`);
    // The production record (2026-12-07) applied write-allowlist.mjs and workflow-rpc.mjs: their rows expect main's bytes and
    // name the applied record; write-check-workflow.mjs keeps its planning row.
    // (Read before the second loss draft API plan, 2026-12-08, which moved workflow-rpc.mjs on from the applied bytes.)
    const committed = secondLossDraftRowPre(overlay.members[name]);
    const APPLIED = 'aws/tests/fixtures/production-monitored-claims-api-applied-manifest-2026-12-07.json';
    // (write-check-workflow.mjs was applied later the same day, production run 47938130129: its row names the second record.)
    if (name === 'write-check-workflow.mjs') assert.deepEqual([committed.expected_live_sha256, committed.manifest], [entry.accepted_sha256, 'aws/tests/fixtures/production-monitored-claims-api-write-check-workflow-applied-manifest-2026-12-07.json'], name);
    else {
      assert.deepEqual([committed.expected_live_sha256, committed.manifest], [entry.accepted_sha256, APPLIED], name);
      const applied = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, APPLIED), 'utf8'));
      assert.equal(applied.deploy_authorized, false);
      assert.deepEqual(applied.members[name], { live_sha256: entry.accepted_sha256, accepted_sha256: entry.accepted_sha256, operation: 'replace', previous_manifest: MONITORED_CLAIMS_API_MANIFEST }, name);
    }
    // Read as planned, before the overlay record.
    const row = overlayRecordRowPre(committed);
    assert.deepEqual(row, {
      operation: 'replace', accepted_sha256: entry.accepted_sha256, expected_live_sha256: entry.live_sha256,
      sql_before: 'aws/workflows/sql/185_loss_draft_inspection_progress_grants.sql', manifest: MONITORED_CLAIMS_API_MANIFEST,
    }, name);
    // Read back, the row is the applied one on its previous hold.
    assert.deepEqual(monitoredClaimsRowPre(row), {
      operation: 'replace', accepted_sha256: entry.live_sha256, expected_live_sha256: entry.live_sha256,
      sql_before: MONITORED_CLAIMS_PREVIOUS_HOLD[name], manifest: entry.previous_manifest,
    }, name);
  }
});

test('Fee plan agreement API (2026-12-07, planning only): its three API files wait for the full-package rebuild; no section lists the new bytes, and each REPLACE starts from the bytes its row recorded', () => {
  const raw = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/lambda-rebuild-plan.json'), 'utf8'));
  const overlay = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/production-api-overlay-plan.json'), 'utf8'));
  const apiRoot = path.join(REPO_ROOT, 'aws/functions/api');
  const ADD = 'providers/onboarding/fee-plan-agreement.mjs';
  const HANDLERS = 'providers/onboarding/handlers.mjs';
  const CATALOG = 'providers/catalog.mjs';
  assert.deepEqual(Object.keys(FEE_PLAN_API.members), [ADD, HANDLERS, CATALOG]);
  assert.equal(FEE_PLAN_API.deploy_authorized, false);
  assert.ok(FEE_PLAN_API.notes.includes('full-package API rebuild'));
  for (const [name, entry] of Object.entries(FEE_PLAN_API.members)) {
    // Main's bytes are the accepted bytes; each REPLACE starts from the bytes its overlay row recorded, never main's.
    // (handlers.mjs and catalog.mjs: the remove bank account API plan, 2026-12-09, planning only, has since moved main on.)
    assert.equal(bankRemoveBefore(name, sha256(fs.readFileSync(path.join(apiRoot, name)))), entry.accepted_sha256, name);
    if (entry.operation === 'replace') {
      assert.notEqual(entry.live_sha256, entry.accepted_sha256, name);
      assert.equal(feePlanBefore(name, entry.accepted_sha256), entry.live_sha256, name);
    } else assert.equal(entry.live_sha256, null, name);
    // The overlay rows name this manifest; read back, each is its previous record's row with its hold unchanged.
    assert.equal(feeCatalogReconRowPre(overlay.members[name]).manifest, FEE_PLAN_API_MANIFEST, name);
    const before = feePlanRowPre(overlay.members[name]);
    if (entry.operation === 'add') assert.equal(before, undefined, name);
    else {
      assert.deepEqual([before.accepted_sha256, before.manifest], [entry.live_sha256, entry.previous_manifest], name);
      assert.equal(before.sql_before, overlay.members[name].sql_before, name);
    }
  }
  // handlers.mjs starts from the SQL 177 plan's bytes and catalog.mjs from the tenant FI key plan's.
  assert.equal(FEE_PLAN_API.members[HANDLERS].live_sha256, SQL177_API.members[HANDLERS].accepted_sha256);
  assert.equal(FEE_PLAN_API.members[CATALOG].live_sha256, TENANT_FI_KEY_API.members[CATALOG].accepted_sha256);
  // No section, current or past, applied or accepted, lists the new bytes: nothing is built from them or live.
  for (const environment of ['staging', 'production']) {
    for (const section of [...raw.environments[environment].history, raw.environments[environment]]) {
      for (const [name, entry] of Object.entries(FEE_PLAN_API.members)) {
        assert.notEqual(section.members?.[name]?.accepted_sha256, entry.accepted_sha256, `${environment} ${name}`);
        assert.equal(section.added?.[name], undefined, `${environment} ${name}`);
      }
    }
  }
  // The fifteenth staging section (inspect 47650663042, applied by run 47657803869; history[14] since the sixteenth, inspect
  // 48377463103) lists catalog.mjs at the bytes this plan starts from.
  assert.equal(raw.environments.staging.history[14].status, 'applied');
  assert.equal(raw.environments.staging.history[14].members[CATALOG].accepted_sha256, FEE_PLAN_API.members[CATALOG].live_sha256);
});

test('Second loss draft API (2026-12-08, SQL 186, planning only): workflow-rpc.mjs goes through the production overlay plan from the Monitored Claims applied bytes; no section lists the new bytes', () => {
  const raw = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/lambda-rebuild-plan.json'), 'utf8'));
  const overlay = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/production-api-overlay-plan.json'), 'utf8'));
  const NAME = 'workflow-rpc.mjs';
  const MONITORED_APPLIED = 'aws/tests/fixtures/production-monitored-claims-api-applied-manifest-2026-12-07.json';
  assert.deepEqual(Object.keys(SECOND_LOSS_DRAFT_API.members), [NAME]);
  assert.equal(SECOND_LOSS_DRAFT_API.deploy_authorized, false);
  const entry = SECOND_LOSS_DRAFT_API.members[NAME];
  // (Main's bytes as they stood before the loss draft Add document API plan, 2026-12-08, which moved workflow-rpc.mjs on; read
  // before the first endorsement emails API plan, 2026-12-18, which moved it on again.)
  const mainNow = firstEmailsBefore(NAME, sha256(fs.readFileSync(path.join(REPO_ROOT, 'aws/functions/api', NAME))));
  const onMain = lossDraftAddDocumentBefore(NAME, mainNow);
  assert.notEqual(onMain, mainNow);
  assert.equal(entry.accepted_sha256, onMain);
  assert.equal(secondLossDraftBefore(NAME, mainNow), entry.live_sha256);
  assert.equal(entry.previous_manifest, MONITORED_APPLIED);
  assert.equal(JSON.parse(fs.readFileSync(path.join(REPO_ROOT, MONITORED_APPLIED), 'utf8')).members[NAME].accepted_sha256, entry.live_sha256);
  // Production record (2026-12-08, run 47979777499): the row now expects the applied bytes (main's) and names its applied record;
  // read before that record, it is the planning row. (Read before the loss draft Add document API plan, 2026-12-08.)
  assert.deepEqual(lossDraftAddDocumentRowPre(overlay.members[NAME]), {
    operation: 'replace', accepted_sha256: onMain, expected_live_sha256: onMain,
    sql_before: 'aws/workflows/sql/185_loss_draft_inspection_progress_grants.sql', manifest: SECOND_LOSS_DRAFT_APPLIED_MANIFEST,
  });
  assert.deepEqual(SECOND_LOSS_DRAFT_APPLIED.members[NAME], { live_sha256: onMain, accepted_sha256: onMain, operation: 'replace', previous_manifest: SECOND_LOSS_DRAFT_API_MANIFEST });
  const committed = secondLossDraftRecordRowPre(overlay.members[NAME]);
  assert.deepEqual(committed, {
    operation: 'replace', accepted_sha256: onMain, expected_live_sha256: entry.live_sha256,
    sql_before: 'aws/workflows/sql/185_loss_draft_inspection_progress_grants.sql', manifest: SECOND_LOSS_DRAFT_API_MANIFEST,
  });
  assert.deepEqual(secondLossDraftRowPre(committed), { ...committed, accepted_sha256: entry.live_sha256, manifest: MONITORED_APPLIED });
  // No rebuild section, applied or in history, in either environment lists workflow-rpc.mjs: it goes through the overlay.
  // (Except the thirty-fourth staging section, inspect 50352441705, a full-package rebuild that carries the first endorsement
  // emails plan's bytes from the ones the loss draft Add document apply put live, and the twenty-first production section,
  // inspect 50358459353, which lists the same row; checked below.)
  for (const environment of ['staging', 'production']) {
    const sections = [...(raw.environments[environment].history || []), raw.environments[environment]];
    for (const [index, section] of sections.entries()) {
      if (FIRST_EMAILS_INSPECTS.includes(section.inspect?.run_id)) continue;
      for (const key of ['members', 'added', 'removed']) assert.equal(section[key]?.[NAME], undefined, `${environment} ${index} ${key}`);
    }
  }
  assertFirstEmailsRows(raw, NAME);
});

test('Loss draft Add document API (2026-12-08, SQL 188, planning only): workflow-rpc.mjs goes through the production overlay plan from the second loss draft API applied bytes; no section lists the new bytes', () => {
  const raw = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/lambda-rebuild-plan.json'), 'utf8'));
  const overlay = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/production-api-overlay-plan.json'), 'utf8'));
  const NAME = 'workflow-rpc.mjs';
  assert.deepEqual(Object.keys(LOSS_DRAFT_ADD_DOCUMENT_API.members), [NAME]);
  assert.equal(LOSS_DRAFT_ADD_DOCUMENT_API.deploy_authorized, false);
  const entry = LOSS_DRAFT_ADD_DOCUMENT_API.members[NAME];
  // (Main's bytes as they stood before the first endorsement emails API plan, 2026-12-18, planning only, which moved the row on;
  // read before it, the row is the applied one.)
  const onMain = firstEmailsBefore(NAME, sha256(fs.readFileSync(path.join(REPO_ROOT, 'aws/functions/api', NAME))));
  const row = firstEmailsRowPre(overlay.members[NAME]);
  assert.equal(entry.accepted_sha256, onMain);
  assert.equal(lossDraftAddDocumentBefore(NAME, onMain), entry.live_sha256);
  // It starts from the bytes the second loss draft API apply put live (production run 47979777499).
  assert.equal(entry.previous_manifest, SECOND_LOSS_DRAFT_APPLIED_MANIFEST);
  assert.deepEqual([SECOND_LOSS_DRAFT_APPLIED.members[NAME].live_sha256, SECOND_LOSS_DRAFT_APPLIED.members[NAME].accepted_sha256], [entry.live_sha256, entry.live_sha256]);
  // Production record (2026-12-08, run 48188914228): the row now expects the applied bytes (main's) and names its applied record;
  // read before that record, it is the planning row: main's bytes accepted, the applied bytes expected live, the SQL 185 hold
  // unchanged. Read before this plan, the applied row.
  assert.deepEqual(row, {
    operation: 'replace', accepted_sha256: onMain, expected_live_sha256: onMain,
    sql_before: 'aws/workflows/sql/185_loss_draft_inspection_progress_grants.sql', manifest: LOSS_DRAFT_ADD_DOCUMENT_APPLIED_MANIFEST,
  });
  assert.deepEqual(LOSS_DRAFT_ADD_DOCUMENT_APPLIED.members[NAME], { live_sha256: onMain, accepted_sha256: onMain, operation: 'replace', previous_manifest: LOSS_DRAFT_ADD_DOCUMENT_API_MANIFEST });
  assert.deepEqual(lossDraftAddDocumentRecordRowPre(row), {
    operation: 'replace', accepted_sha256: onMain, expected_live_sha256: entry.live_sha256,
    sql_before: 'aws/workflows/sql/185_loss_draft_inspection_progress_grants.sql', manifest: LOSS_DRAFT_ADD_DOCUMENT_API_MANIFEST,
  });
  assert.deepEqual(lossDraftAddDocumentRowPre(row), {
    operation: 'replace', accepted_sha256: entry.live_sha256, expected_live_sha256: entry.live_sha256,
    sql_before: 'aws/workflows/sql/185_loss_draft_inspection_progress_grants.sql', manifest: SECOND_LOSS_DRAFT_APPLIED_MANIFEST,
  });
  // No rebuild section, applied or in history, in either environment lists workflow-rpc.mjs: it goes through the overlay.
  // (Except the thirty-fourth staging section, inspect 50352441705, a full-package rebuild that carries the first endorsement
  // emails plan's bytes from the ones the loss draft Add document apply put live, and the twenty-first production section,
  // inspect 50358459353, which lists the same row; checked below.)
  for (const environment of ['staging', 'production']) {
    const sections = [...(raw.environments[environment].history || []), raw.environments[environment]];
    for (const [index, section] of sections.entries()) {
      if (FIRST_EMAILS_INSPECTS.includes(section.inspect?.run_id)) continue;
      for (const key of ['members', 'added', 'removed']) assert.equal(section[key]?.[NAME], undefined, `${environment} ${index} ${key}`);
    }
  }
  assertFirstEmailsRows(raw, NAME);
});

test('wallet top-up robot (2026-12-17, planning only): index.mjs moves on from the Bedrock removal bytes the twenty-eighth staging section applied; the thirty-third staging section (inspect 50151636919) is the first rebuild section to list the new bytes and the new files', () => {
  const raw = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/lambda-rebuild-plan.json'), 'utf8'));
  const route = WALLET_TOPUP_ROUTE.members['index.mjs'];
  assert.equal(WALLET_TOPUP_ROUTE.workstream_id, 'wallet-topup-route');
  assert.equal(WALLET_TOPUP_ROUTE.deploy_authorized, false);
  assert.match(WALLET_TOPUP_ROUTE.authorization, /^Pending owner review \(2026-12-17\)\. Planning only/);
  assert.deepEqual(Object.keys(WALLET_TOPUP_ROUTE.members), ['index.mjs']);
  // From the Bedrock removal plan's accepted bytes (the twenty-eighth staging section's, apply 49692899801) to main's.
  const twentyEighth = raw.environments.staging.history[27];
  assert.equal(twentyEighth.inspect.run_id, '49687536157');
  // (Main's index.mjs read before the ClaimTitan notes route plan, 2026-12-20, planning only, which moved it on.)
  assert.deepEqual(route, { live_sha256: BEDROCK_REMOVAL.members['index.mjs'].accepted_sha256, accepted_sha256: ctNotesRouteBefore('index.mjs', mainBytes('index.mjs')), operation: 'replace', previous_manifest: BEDROCK_REMOVAL_MANIFEST });
  assert.equal(twentyEighth.members['index.mjs'].accepted_sha256, route.live_sha256);
  assert.notEqual(route.live_sha256, route.accepted_sha256);
  assert.ok(WALLET_TOPUP_ROUTE.notes.includes(`${route.live_sha256.slice(0, 8)} -> ${route.accepted_sha256.slice(0, 8)}`));
  for (const text of ['"Build Part 2"', '/scheduled/wallet-topup-dry-run', '/scheduled/wallet-topup', "AWS_WALLET_TOPUP_DRY_RUN_ENABLED is exactly 'true'",
    "AWS_WALLET_TOPUP_ENABLED is exactly 'true'", 'do_not_overlay', 'No rebuild section lists the new bytes yet', 'No schedule exists for either job',
    'SQL 199 is not on this main and is applied in neither staging nor production', WALLET_TOPUP_MANIFEST, 'Planning only']) {
    assert.ok(WALLET_TOPUP_ROUTE.notes.includes(text), text);
  }
  // index.mjs loads the job file on demand for exactly the two paths; the job files are new on main.
  const index = fs.readFileSync(path.join(REPO_ROOT, 'aws/functions/api/index.mjs'), 'utf8');
  assert.match(index, /if \(path === '\/scheduled\/wallet-topup-dry-run' \|\| path === '\/scheduled\/wallet-topup'\) \{/);
  assert.match(index, /await import\('\.\/wallet-topup\.mjs'\);/);
  const NEW_FILES = ['wallet-topup.mjs', 'wallet-topup-plan.mjs', 'wallet-topup-balance.mjs', 'wallet-topup-settings.mjs'];
  for (const name of NEW_FILES) assert.ok(mainBytes(name), name);
  // No earlier section, in either environment, lists main's index.mjs, the robot's overlay bytes or the new files; the
  // sections keep the hashes they recorded. (The manifests' "No rebuild section lists the new bytes yet" was written before
  // the thirty-third staging section, inspect 50151636919, which lists them all: it is checked below; the twentieth production
  // section, inspect 50316872565, history[19] since the twenty-first, lists the same rows.)
  const sections = [...raw.environments.staging.history.slice(0, 32), raw.environments.staging, ...raw.environments.production.history.slice(0, 19), raw.environments.production];
  const newBytes = new Set([route.accepted_sha256, ...Object.values(WALLET_TOPUP.members).map((entry) => entry.accepted_sha256)]);
  for (const section of sections) {
    for (const entry of Object.values(section.members ?? {})) assert.ok(!newBytes.has(entry.accepted_sha256), section.inspect?.run_id);
    for (const name of NEW_FILES) assert.equal(section.added?.[name], undefined, `${name} ${section.inspect?.run_id}`);
  }
  // (The thirty-fourth staging section, inspect 50352441705, moved the thirty-third into history[32] verbatim.)
  const thirtyThird = raw.environments.staging.history[32];
  assert.equal(thirtyThird.inspect.run_id, '50151636919');
  assert.deepEqual(thirtyThird.members['index.mjs'], { live_sha256: route.live_sha256, accepted_sha256: route.accepted_sha256 });
  for (const [name, entry] of Object.entries(WALLET_TOPUP.members)) {
    if (entry.operation === 'add') assert.equal(thirtyThird.added[name], entry.accepted_sha256, name);
    else assert.equal(thirtyThird.members[name].accepted_sha256, entry.accepted_sha256, name);
  }
  // (Main's bytes read before the pull early wait plan, 2026-12-19, which moved two of them on.)
  for (const name of NEW_FILES) assert.equal(thirtyThird.added[name], pullWaitBefore(name, mainBytes(name)), name);
  const twentiethProduction = raw.environments.production.history[19];
  assert.equal(twentiethProduction.inspect.run_id, '50316872565');
  assert.deepEqual(twentiethProduction.members, thirtyThird.members);
  assert.deepEqual(twentiethProduction.added, thirtyThird.added);
  // The overlay members read back to the bytes before the plan; index.mjs and the job files are not overlay members.
  const overlay = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/production-api-overlay-plan.json'), 'utf8'));
  assert.ok(overlay.do_not_overlay.includes('index.mjs'));
  for (const name of ['wallet-topup.mjs', 'wallet-topup-plan.mjs', 'wallet-topup-balance.mjs']) assert.equal(overlay.members[name], undefined, name);
  for (const [name, entry] of Object.entries(WALLET_TOPUP.members)) {
    // (Read before the ClaimTitan connection API plan, 2026-12-19, which moved the app-services.mjs row on.)
    assert.equal(claimTitanRowPre(overlay.members[name]).manifest, WALLET_TOPUP_MANIFEST, name);
    assert.equal(claimTitanRowPre(overlay.members[name]).accepted_sha256, claimTitanBefore(name, mainBytes(name)), name);
    assert.equal(walletTopupBefore(name, mainBytes(name)), entry.operation === 'add' ? null : (walletTopupSuperseded(name)?.accepted_sha256 ?? entry.live_sha256), name);
    const pre = walletTopupRowPre(overlay.members[name]);
    if (entry.operation === 'add') assert.equal(pre, undefined, name);
    else assert.notEqual(pre.manifest, WALLET_TOPUP_MANIFEST, name);
  }
});

test('pull early waits two business days and pulls only the review shares (2026-12-19, planning only): wallet-topup-plan.mjs and wallet-topup.mjs move on from the bytes the wallet top-up robot rebuilds added; not overlay members, only the thirty-eighth staging section and the twenty-third production section list the new bytes', () => {
  const raw = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/lambda-rebuild-plan.json'), 'utf8'));
  const overlay = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/production-api-overlay-plan.json'), 'utf8'));
  assert.equal(PULL_WAIT.workstream_id, 'pull-early-two-business-days');
  assert.equal(PULL_WAIT.deploy_authorized, false);
  assert.equal(PULL_WAIT.live_lambda, 'checksops-staging-api');
  assert.deepEqual(Object.keys(PULL_WAIT.members), ['wallet-topup-plan.mjs', 'wallet-topup.mjs']);
  const thirtyThird = raw.environments.staging.history[32];
  const twentieth = raw.environments.production.history[19];
  assert.equal(thirtyThird.inspect.run_id, '50151636919');
  assert.equal(twentieth.inspect.run_id, '50316872565');
  for (const [name, entry] of Object.entries(PULL_WAIT.members)) {
    assert.equal(entry.operation, 'replace', name);
    assert.equal(entry.previous_manifest, null, name);
    // Accepted is main's bytes; live is the bytes both wallet top-up robot rebuilds added.
    assert.equal(entry.accepted_sha256, mainBytes(name), name);
    assert.notEqual(entry.live_sha256, entry.accepted_sha256, name);
    assert.equal(thirtyThird.added[name], entry.live_sha256, name);
    assert.equal(twentieth.added[name], entry.live_sha256, name);
    assert.equal(pullWaitBefore(name, mainBytes(name)), entry.live_sha256, name);
    // Not an overlay member; the thirty-eighth staging section (inspect 50488219426, history[37] since the thirty-ninth) and
    // the twenty-third production section (inspect 50495398763) list the new bytes, and no other rebuild section in either
    // environment does.
    assert.equal(overlay.members[name], undefined, name);
    const thirtyEighth = raw.environments.staging.history[37];
    assert.equal(thirtyEighth.inspect.run_id, '50488219426');
    assert.equal(thirtyEighth.members[name].accepted_sha256, entry.accepted_sha256, name);
    // (history[22] since the twenty-fourth production section, inspect 50564950840.)
    assert.equal(raw.environments.production.history[22].inspect.run_id, '50495398763');
    assert.deepEqual(raw.environments.production.history[22].members[name], { live_sha256: entry.live_sha256, accepted_sha256: entry.accepted_sha256 }, name);
    for (const section of [...raw.environments.staging.history.slice(0, 37), raw.environments.staging, ...raw.environments.production.history.slice(0, 22), raw.environments.production]) {
      assert.notEqual(section.members?.[name]?.accepted_sha256, entry.accepted_sha256, `${name} ${section.inspect?.run_id}`);
      assert.notEqual(section.added?.[name], entry.accepted_sha256, `${name} ${section.inspect?.run_id}`);
    }
  }
});

test('ClaimTitan connection API (2026-12-19, planning only): claimtitan.mjs is an overlay ADD and app-services.mjs moves on from the bytes the twentieth production section put live; only the thirty-ninth staging section lists the new bytes', () => {
  const raw = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/lambda-rebuild-plan.json'), 'utf8'));
  const ADD = 'claimtitan.mjs';
  const ROUTER = 'app-services.mjs';
  assert.equal(CLAIMTITAN.deploy_authorized, false);
  assert.deepEqual(Object.keys(CLAIMTITAN.members), [ADD, ROUTER]);
  assert.equal(claimTitanBefore(ADD, mainBytes(ADD)), null);
  // The router starts from the bytes production runs: the twentieth production section's accepted bytes (history[19]).
  const twentieth = raw.environments.production.history[19];
  assert.equal(twentieth.applied.run_id, '50322408537');
  assert.equal(claimTitanBefore(ROUTER, mainBytes(ROUTER)), twentieth.members[ROUTER].accepted_sha256);
  // No later production section changed the router again until the twenty-fourth (inspect 50564950840), which carries this
  // plan's bytes from those.
  // (The twenty-fourth is history[23] since the twenty-fifth, inspect 50636331779, which does not list the router.)
  for (const later of [...raw.environments.production.history.slice(20, 23), raw.environments.production]) {
    assert.equal(later.members?.[ROUTER], undefined);
  }
  const twentyFourth = raw.environments.production.history[23];
  assert.equal(twentyFourth.inspect.run_id, '50564950840');
  assert.deepEqual(twentyFourth.members[ROUTER], { live_sha256: twentieth.members[ROUTER].accepted_sha256, accepted_sha256: mainBytes(ROUTER) });
  // (Main's bytes read before the ClaimTitan notes API plan, 2026-12-20, planning only, which moved claimtitan.mjs on.)
  assert.equal(twentyFourth.added[ADD], ctNotesBefore(ADD, mainBytes(ADD)));
  // No section in either environment lists the new bytes or the new file, apart from the thirty-ninth staging section
  // (inspect 50532731043, history[38]), the staging rebuild that carries them, and the fortieth (inspect 50559017505), which
  // moves claimtitan.mjs on from them for the ClaimTitan production-prep fix.
  const thirtyNinth = raw.environments.staging.history[38];
  assert.equal(thirtyNinth.inspect.run_id, '50532731043');
  assert.equal(thirtyNinth.members[ROUTER].accepted_sha256, mainBytes(ROUTER));
  // (The ADD's bytes before the ClaimTitan production-prep fix, which came later.)
  assert.equal(thirtyNinth.added[ADD], ctPrepBefore(ADD, mainBytes(ADD)));
  assert.equal(raw.environments.staging.history[39].inspect.run_id, '50559017505');
  assert.equal(raw.environments.staging.history[39].members[ROUTER], undefined);
  assert.deepEqual(raw.environments.staging.history[39].members[ADD], { live_sha256: thirtyNinth.added[ADD], accepted_sha256: ctNotesBefore(ADD, mainBytes(ADD)) });
  for (const env of ['staging', 'production']) {
    // (Production: the twenty-fifth section is history[24] since the twenty-sixth, inspect 50703045307, moved it there; the
    // twenty-sixth moves claimtitan.mjs on from the twenty-fourth's bytes, asserted below.)
    for (const section of env === 'staging' ? raw.environments.staging.history.slice(0, 38) : [...raw.environments[env].history.slice(0, 23), raw.environments[env].history[24]]) {
      assert.notEqual(section.members?.[ROUTER]?.accepted_sha256, mainBytes(ROUTER), env);
      for (const where of ['members', 'added', 'removed']) assert.equal(section[where]?.[ADD], undefined, `${env} ${where}`);
    }
  }
  assert.equal(raw.environments.production.inspect.run_id, '50703045307');
  assert.deepEqual(raw.environments.production.members[ADD], { live_sha256: twentyFourth.added[ADD], accepted_sha256: mainBytes(ADD) });
  assert.equal(raw.environments.production.members[ROUTER], undefined);
  // The overlay rows read back to the plan before it: the ADD row did not exist; the router row was the wallet top-up robot's.
  const overlay = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/production-api-overlay-plan.json'), 'utf8'));
  assert.equal(claimTitanRowPre(overlay.members[ADD]), undefined);
  assert.equal(claimTitanRowPre(overlay.members[ROUTER]).manifest, 'aws/tests/fixtures/production-wallet-topup-manifest-2026-12-17.json');
  // (Read before the twenty-fourth production rebuild record, 2026-12-20, which moved the row on to expect the applied bytes: rebuild24RecordRowPre.)
  assert.equal(rebuild24RecordRowPre(overlay.members[ROUTER]).expected_live_sha256, twentieth.members[ROUTER].accepted_sha256);
});

test('ClaimTitan production-prep fix (2026-12-20, planning only): claimtitan.mjs moves on from the bytes the thirty-ninth staging section put live; only the fortieth staging section and the twenty-fourth production section list the new bytes', () => {
  const raw = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/lambda-rebuild-plan.json'), 'utf8'));
  const ADD = 'claimtitan.mjs';
  const entry = CT_PREP.members[ADD];
  assert.equal(CT_PREP.deploy_authorized, false);
  assert.deepEqual(Object.keys(CT_PREP.members), [ADD]);
  assert.equal(entry.operation, 'add');
  assert.equal(entry.live_sha256, null);
  // (Main's bytes read before the ClaimTitan notes API plan, 2026-12-20, planning only, which moved claimtitan.mjs on.)
  assert.equal(entry.accepted_sha256, ctNotesBefore(ADD, mainBytes(ADD)));
  assert.equal(entry.previous_manifest, CLAIMTITAN_MANIFEST);
  assert.equal(entry.previous_accepted_sha256, CLAIMTITAN.members[ADD].accepted_sha256);
  assert.notEqual(entry.previous_accepted_sha256, entry.accepted_sha256);
  // The thirty-ninth staging section (inspect 50532731043, apply 50534864451, history[38]) recorded the earlier bytes; it keeps
  // them. The fortieth (inspect 50559017505) moves claimtitan.mjs on from them to the new bytes.
  const thirtyNinth = raw.environments.staging.history[38];
  assert.equal(thirtyNinth.inspect.run_id, '50532731043');
  assert.equal(thirtyNinth.applied.run_id, '50534864451');
  assert.equal(thirtyNinth.added[ADD], entry.previous_accepted_sha256);
  assert.equal(raw.environments.staging.history[39].inspect.run_id, '50559017505');
  assert.deepEqual(raw.environments.staging.history[39].members[ADD], { live_sha256: entry.previous_accepted_sha256, accepted_sha256: entry.accepted_sha256 });
  // The twenty-fourth production section (inspect 50564950840, staging acceptance the fortieth staging apply) adds them.
  // (history[23] since the twenty-fifth production section, inspect 50636331779.)
  assert.equal(raw.environments.production.history[23].inspect.run_id, '50564950840');
  assert.equal(raw.environments.production.history[23].added[ADD], entry.accepted_sha256);
  // No other section in either environment lists the new bytes. (The fortieth staging section is history[39] since the
  // forty-first, inspect 50629870113, moved it there.)
  for (const section of [...raw.environments.staging.history.slice(0, 39), ...raw.environments.production.history.slice(0, 23), raw.environments.production]) {
    for (const where of ['members', 'added']) {
      const value = section[where]?.[ADD];
      assert.notEqual(typeof value === 'string' ? value : value?.accepted_sha256, entry.accepted_sha256, `${where} ${section.inspect?.run_id}`);
    }
  }
  // The overlay row is the same ADD on the fix's manifest, and reads back to the ClaimTitan plan's row.
  const overlay = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/production-api-overlay-plan.json'), 'utf8'));
  // (Read back through the ClaimTitan notes API plan, 2026-12-20, planning only, which made the row a REPLACE.)
  assert.deepEqual(ctNotesRowPre(overlay.members[ADD]), { operation: 'add', accepted_sha256: ctNotesBefore(ADD, mainBytes(ADD)), expected_live_sha256: null, sql_before: null, manifest: CT_PREP_MANIFEST });
  assert.deepEqual(ctPrepRowPre(overlay.members[ADD]), { ...ctNotesRowPre(overlay.members[ADD]), accepted_sha256: entry.previous_accepted_sha256, manifest: CLAIMTITAN_MANIFEST });
  assert.equal(claimTitanRowPre(overlay.members[ADD]), undefined);
});

test('Login-only MFA (2026-12-20, planning only): auth-financial-totp.mjs moves on from the bytes the twentieth production section put live; only the forty-first staging section and the twenty-fifth production section list the new bytes', () => {
  const raw = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/lambda-rebuild-plan.json'), 'utf8'));
  const NAME = 'auth-financial-totp.mjs';
  const entry = LOGIN_ONLY.members[NAME];
  assert.equal(LOGIN_ONLY.deploy_authorized, false);
  assert.deepEqual(Object.keys(LOGIN_ONLY.members), [NAME]);
  assert.equal(entry.operation, 'replace');
  assert.equal(entry.accepted_sha256, mainBytes(NAME));
  assert.notEqual(entry.live_sha256, entry.accepted_sha256);
  // The bytes it starts from are the ones the twentieth production section (the wallet top-up robot rebuild) put live.
  const twentieth = raw.environments.production.history.find((section) => section.inspect?.run_id === '50316872565');
  assert.ok(twentieth, 'the twentieth production section is recorded');
  assert.equal(twentieth.members[NAME].accepted_sha256, entry.live_sha256);
  // The forty-first staging section (inspect 50629870113; history[40] since the forty-second moved it there) lists them, from
  // the bytes the fortieth staging apply left live.
  const fortyFirst = raw.environments.staging.history[40];
  assert.equal(fortyFirst.inspect.run_id, '50629870113');
  assert.deepEqual(fortyFirst.members[NAME], { live_sha256: entry.live_sha256, accepted_sha256: entry.accepted_sha256 });
  // The twenty-fifth production section (inspect 50636331779, staging acceptance the forty-first staging apply; history[24]
  // since the twenty-sixth, inspect 50703045307, moved it there) lists the same row.
  const twentyFifth = raw.environments.production.history[24];
  assert.equal(twentyFifth.inspect.run_id, '50636331779');
  assert.deepEqual(twentyFifth.members[NAME], fortyFirst.members[NAME]);
  // No other section in either environment lists the new bytes.
  for (const section of [raw.environments.staging, ...raw.environments.staging.history.slice(0, 40), raw.environments.production, ...raw.environments.production.history.slice(0, 24)]) {
    for (const where of ['members', 'added']) {
      const value = section[where]?.[NAME];
      assert.notEqual(typeof value === 'string' ? value : value?.accepted_sha256, entry.accepted_sha256, `${where} ${section.inspect?.run_id}`);
    }
  }
  // The overlay row is the REPLACE on this plan's manifest, and reads back to the wallet top-up robot row.
  const overlay = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/production-api-overlay-plan.json'), 'utf8'));
  const row = overlay.members[NAME];
  assert.deepEqual(row, { operation: 'replace', accepted_sha256: mainBytes(NAME), expected_live_sha256: entry.live_sha256, sql_before: 'aws/workflows/sql/132_financial_totp_code_check_lockout.sql', manifest: LOGIN_ONLY_MANIFEST });
  const pre = loginOnlyRowPre(row);
  assert.equal(pre.manifest, entry.previous_manifest);
  assert.equal(pre.accepted_sha256, entry.live_sha256);
  assert.equal(loginOnlyBefore(NAME, mainBytes(NAME)), entry.live_sha256);
});

test('ClaimTitan check-update notes API (2026-12-20, planning only): claimtitan.mjs moves on from the bytes the twenty-fourth production section put live, index.mjs from the wallet top-up route bytes; claimtitan-sync.mjs is new; only the forty-second staging section lists the new bytes', () => {
  const raw = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/lambda-rebuild-plan.json'), 'utf8'));
  const NAME = 'claimtitan.mjs';
  const INDEX = 'index.mjs';
  const JOB = 'claimtitan-sync.mjs';
  const entry = CT_NOTES.members[NAME];
  const route = CT_NOTES_ROUTE.members[INDEX];
  for (const manifest of [CT_NOTES, CT_NOTES_ROUTE]) {
    assert.equal(manifest.deploy_authorized, false);
    assert.match(manifest.authorization, /^Pending owner review \(2026-12-20\)\. Planning only/);
  }
  assert.equal(CT_NOTES.workstream_id, 'claimtitan-notes-api');
  assert.equal(CT_NOTES_ROUTE.workstream_id, 'claimtitan-notes-route');
  assert.deepEqual(Object.keys(CT_NOTES.members), [NAME]);
  assert.deepEqual(Object.keys(CT_NOTES_ROUTE.members), [INDEX]);
  // claimtitan.mjs: from the bytes the twenty-fourth production section (inspect 50564950840, apply 50566338369) added, which
  // its applied record keeps, to main's.
  const twentyFourth = raw.environments.production.history[23];
  assert.equal(twentyFourth.inspect.run_id, '50564950840');
  assert.equal(twentyFourth.applied.run_id, '50566338369');
  assert.deepEqual(entry, { live_sha256: twentyFourth.added[NAME], accepted_sha256: mainBytes(NAME), operation: 'replace', previous_manifest: REBUILD24_APPLIED_MANIFEST, required_imports: ['data.mjs', 'tenant-email-domain.mjs'] });
  assert.equal(REBUILD24_APPLIED.members[NAME].accepted_sha256, entry.live_sha256);
  assert.notEqual(entry.live_sha256, entry.accepted_sha256);
  assert.equal(ctNotesBefore(NAME, mainBytes(NAME)), entry.live_sha256);
  // index.mjs: from the wallet top-up route plan's accepted bytes to main's.
  assert.deepEqual(route, { live_sha256: WALLET_TOPUP_ROUTE.members[INDEX].accepted_sha256, accepted_sha256: mainBytes(INDEX), operation: 'replace', previous_manifest: WALLET_TOPUP_ROUTE_MANIFEST });
  assert.notEqual(route.live_sha256, route.accepted_sha256);
  assert.equal(walletTopupRouteBefore(INDEX, mainBytes(INDEX)), WALLET_TOPUP_ROUTE.members[INDEX].live_sha256);
  assert.ok(CT_NOTES.notes.includes(`${entry.live_sha256.slice(0, 8)} -> ${entry.accepted_sha256.slice(0, 8)}`));
  assert.ok(CT_NOTES_ROUTE.notes.includes(`${route.live_sha256.slice(0, 8)} -> ${route.accepted_sha256.slice(0, 8)}`));
  for (const text of ['/scheduled/claimtitan-sync', "AWS_CLAIMTITAN_SYNC_ENABLED is exactly 'true'", 'do_not_overlay', 'No rebuild section lists the new bytes yet',
    'No schedule exists for the job', 'SQL 204 is applied in staging and production', CT_NOTES_MANIFEST, 'Planning only']) {
    assert.ok(CT_NOTES_ROUTE.notes.includes(text), text);
  }
  // index.mjs loads the job file on demand for exactly its path; the job file is new on main.
  const index = fs.readFileSync(path.join(REPO_ROOT, 'aws/functions/api/index.mjs'), 'utf8');
  assert.match(index, /if \(path === '\/scheduled\/claimtitan-sync'\) \{/);
  assert.match(index, /await import\('\.\/claimtitan-sync\.mjs'\);/);
  assert.ok(mainBytes(JOB));
  // The forty-second staging section (inspect 50656194341; history[41] since the forty-third moved it there) lists them,
  // from the bytes production and staging run.
  const fortySecond = raw.environments.staging.history[41];
  assert.equal(fortySecond.inspect.run_id, '50656194341');
  assert.deepEqual(fortySecond.members[NAME], { live_sha256: entry.live_sha256, accepted_sha256: entry.accepted_sha256 });
  assert.deepEqual(fortySecond.members[INDEX], { live_sha256: route.live_sha256, accepted_sha256: route.accepted_sha256 });
  assert.equal(fortySecond.added[JOB], mainBytes(JOB));
  // The twenty-sixth production section (inspect 50703045307, staging acceptance the forty-third staging apply 50686024143)
  // lists the same rows and the same new file, from the bytes production runs.
  const prodTop = raw.environments.production;
  assert.equal(prodTop.inspect.run_id, '50703045307');
  assert.deepEqual(prodTop.members[NAME], { live_sha256: entry.live_sha256, accepted_sha256: entry.accepted_sha256 });
  assert.deepEqual(prodTop.members[INDEX], { live_sha256: route.live_sha256, accepted_sha256: route.accepted_sha256 });
  assert.equal(prodTop.added[JOB], mainBytes(JOB));
  // No other section, in either environment, lists the new bytes or the new file; the sections keep the hashes they recorded.
  // (The forty-third staging section, the staging top, lists db-readonly-validate.mjs alone.)
  const sections = [raw.environments.staging, ...raw.environments.staging.history.slice(0, 41), ...raw.environments.production.history];
  for (const section of sections) {
    for (const where of ['members', 'added']) {
      for (const name of [NAME, INDEX]) {
        const value = section[where]?.[name];
        assert.notEqual(typeof value === 'string' ? value : value?.accepted_sha256, mainBytes(name), `${where} ${name} ${section.inspect?.run_id}`);
      }
    }
    assert.equal(section.added?.[JOB], undefined, section.inspect?.run_id);
  }
  // The overlay row is the REPLACE on this plan's manifest and reads back to the ADD planning row the twenty-fourth record
  // kept; index.mjs and the job file are not overlay members.
  const overlay = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'ops/deployment-guard/production-api-overlay-plan.json'), 'utf8'));
  // (Read before the twenty-sixth production rebuild record, 2026-12-21, which put the new bytes live and names its applied
  // record on the row: rebuild26RecordRowPre.)
  assert.deepEqual(rebuild26RecordRowPre(overlay.members[NAME]), { operation: 'replace', accepted_sha256: mainBytes(NAME), expected_live_sha256: entry.live_sha256, sql_before: null, manifest: CT_NOTES_MANIFEST });
  assert.deepEqual(ctNotesRowPre(overlay.members[NAME]), { operation: 'add', accepted_sha256: entry.live_sha256, expected_live_sha256: null, sql_before: null, manifest: CT_PREP_MANIFEST });
  assert.ok(overlay.do_not_overlay.includes(INDEX));
  assert.equal(overlay.members[JOB], undefined);
  assert.equal(overlay.members[INDEX], undefined);
});
