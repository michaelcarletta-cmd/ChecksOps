import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

import { CODES } from '../../scripts/deployment-guard/lib/errors.mjs';
import {
  FUNCTION_NAME,
  approvalPhrase,
  loadPlan,
  localImports,
  resolvePlannedMember,
  run,
} from '../../scripts/deployment-guard/github-production-lambda-overlay.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const PLAN = loadPlan(ROOT);
const MANIFEST = JSON.parse(fs.readFileSync(path.join(ROOT, PLAN.source), 'utf8'));
const WORKFLOW = fs.readFileSync(path.join(ROOT, '.github/workflows/guarded-production-lambda-overlay.yml'), 'utf8');
const sha = (rel) => createHash('sha256').update(fs.readFileSync(path.join(ROOT, rel))).digest('hex');
const ACCEPTANCE = 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/37973071977';

const ENV = {
  GITHUB_SHA: 'a'.repeat(40),
  GITHUB_REF_NAME: 'main',
  GITHUB_ACTOR: 'owner',
  GITHUB_RUN_ID: '12345',
};

const API = path.join(ROOT, 'aws/functions/api');
// SQL 177 bank numbers API (2026-12-04, planning only, intended for the guarded full-package rebuild): ADD
// providers/onboarding/checkalt-reveal.mjs and REPLACE auth-financial-totp.mjs, data.mjs, secret-columns.mjs,
// providers/onboarding/handlers.mjs and providers/catalog.mjs from main's bytes as their rows recorded them; its own
// test is at the end. sql177Main is a member's bytes before that plan (its live_sha256 for a REPLACE it moved on, else
// main's). PLAN_PRE_SQL177 restates the plan as it stood before it: the ADD row absent, each REPLACE row back on its
// previous record (accepted, expected live and operation from that record), handlers.mjs back on its SQL 105 hold, and
// SQL 177 not yet a prerequisite. Tests of earlier work read their rows and bytes through these two.
const SQL177_API_REL = 'aws/tests/fixtures/production-sql177-bank-numbers-api-manifest-2026-12-04.json';
const SQL177_API = JSON.parse(fs.readFileSync(path.join(ROOT, SQL177_API_REL), 'utf8'));
const SQL177_FILE = 'aws/workflows/sql/177_bank_account_number_ciphertext.sql';
const SQL105_FILE = 'aws/workflows/sql/105_onboarding_payment_table_grants.sql';
const SQL177_HANDLERS = 'providers/onboarding/handlers.mjs';
const sql177Main = (member) => (SQL177_API.members[member]?.operation === 'replace' ? SQL177_API.members[member].live_sha256 : sha(`aws/functions/api/${member}`));
const sql177Pre = (plan) => {
  plan.order = plan.order.filter((name) => SQL177_API.members[name]?.operation !== 'add');
  for (const [name, entry] of Object.entries(SQL177_API.members)) {
    if (entry.operation === 'add') {
      delete plan.members[name];
      continue;
    }
    const previous = JSON.parse(fs.readFileSync(path.join(ROOT, entry.previous_manifest), 'utf8')).members[name];
    plan.members[name] = {
      operation: previous.operation,
      accepted_sha256: previous.accepted_sha256,
      expected_live_sha256: previous.live_sha256,
      sql_before: name === SQL177_HANDLERS ? SQL105_FILE : plan.members[name].sql_before,
      manifest: entry.previous_manifest,
    };
  }
  delete plan.sql_prerequisites[SQL177_FILE];
  return plan;
};
const PLAN_PRE_SQL177 = sql177Pre(structuredClone(PLAN));
// (Replayed with main's bytes, as other replays are: the guard accepts only main's bytes, so the REPLACE rows accept them.)
const PLAN_PRE_SQL177_REPLAY = (() => {
  const plan = structuredClone(PLAN_PRE_SQL177);
  for (const [name, entry] of Object.entries(SQL177_API.members)) if (entry.operation === 'replace') plan.members[name].accepted_sha256 = sha(`aws/functions/api/${name}`);
  return plan;
})();
// Mortgage company editor (2026-11-04): write-allowlist.mjs and write-app-metadata.mjs REPLACEd the
// 2026-10-25 stakeholder settings edit applied bytes (production runs 41903718714 and 41905275534; its
// own test). For those two members the 2026-10-25 applied bytes are the planned manifest's live_sha256,
// no longer main's, and the rows now expect main's bytes and name the applied record.
const MORTGAGE_EDITOR_REL = 'aws/tests/fixtures/production-mortgage-company-editor-manifest-2026-11-04.json';
const MORTGAGE_EDITOR = JSON.parse(fs.readFileSync(path.join(ROOT, MORTGAGE_EDITOR_REL), 'utf8'));
const appliedBytes = (member) => MORTGAGE_EDITOR.members[member]?.live_sha256 ?? deskSendLive(member);
const MORTGAGE_EDITOR_APPLIED_REL = 'aws/tests/fixtures/production-mortgage-company-editor-applied-manifest-2026-11-04.json';
// Mortgage company delete (2026-11-05): write-allowlist.mjs and write-app-metadata.mjs REPLACE the 2026-11-04 editor
// applied bytes, planning only (its own test). For those two members the editor's applied bytes are the delete
// manifest's live_sha256, no longer main's, and their rows name the delete manifest, which chains back to the
// editor's applied record.
const MORTGAGE_DELETE_REL = 'aws/tests/fixtures/production-mortgage-company-delete-manifest-2026-11-05.json';
const MORTGAGE_DELETE = JSON.parse(fs.readFileSync(path.join(ROOT, MORTGAGE_DELETE_REL), 'utf8'));
const editorBytes = (member) => MORTGAGE_DELETE.members[member]?.live_sha256 ?? sha(`aws/functions/api/${member}`);
// Mortgage company delete applied 2026-11-05 (production runs 42057609583 and 42058501143): both rows expect main's
// bytes and name the delete applied record, which chains to the delete plan and from there to the editor's record.
const MORTGAGE_DELETE_APPLIED_REL = 'aws/tests/fixtures/production-mortgage-company-delete-applied-manifest-2026-11-05.json';
// Mortgage Desk send (owner report 2026-11-10): write-allowlist.mjs and write-check-workflow.mjs REPLACE their
// recorded applied bytes, planning only (its own test, at the end). For those two members the recorded applied
// bytes are that manifest's live_sha256, no longer main's, and their rows name that manifest, which chains back
// to the applied records (mortgage company delete 2026-11-05, stakeholder settings edit 2026-10-25).
const MORTGAGE_DESK_SEND_REL = 'aws/tests/fixtures/production-mortgage-desk-send-allowlist-manifest-2026-11-10.json';
const MORTGAGE_DESK_SEND = JSON.parse(fs.readFileSync(path.join(ROOT, MORTGAGE_DESK_SEND_REL), 'utf8'));
const deskSendLive = (member) => MORTGAGE_DESK_SEND.members[member]?.live_sha256 ?? sha(`aws/functions/api/${member}`);
// Mortgage Desk send applied 2026-11-10 (production runs 42881220799 and 42881616413, VERIFIED): both rows expect
// main's bytes and name the Mortgage Desk send applied record, which chains to the planning manifest above (it keeps
// the pre-apply state). Replays of the plan as it stood before the apply start from deskSendPre.
const MORTGAGE_DESK_SEND_APPLIED_REL = 'aws/tests/fixtures/production-mortgage-desk-send-allowlist-applied-manifest-2026-11-10.json';
const deskSendPre = (plan) => {
  for (const member of Object.keys(MORTGAGE_DESK_SEND.members)) {
    plan.members[member] = { ...plan.members[member], expected_live_sha256: deskSendLive(member), manifest: MORTGAGE_DESK_SEND_REL };
  }
  return plan;
};
const editorRowManifest = (member) => (MORTGAGE_DESK_SEND.members[member]
  ? MORTGAGE_DESK_SEND_APPLIED_REL
  : (MORTGAGE_DELETE.members[member] ? MORTGAGE_DELETE_APPLIED_REL : MORTGAGE_EDITOR_APPLIED_REL));
const editorRowLive = (member) => sha(`aws/functions/api/${member}`);
// Payroll send (2026-11-04): moov-send.mjs REPLACEs the 2026-10-26 payee sends applied bytes, planning only
// (its own test). Those applied bytes are the planned manifest's live_sha256, no longer main's.
const PAYROLL_SEND_REL = 'aws/tests/fixtures/production-payroll-send-manifest-2026-11-04.json';
const PAYROLL_SEND = JSON.parse(fs.readFileSync(path.join(ROOT, PAYROLL_SEND_REL), 'utf8'));
const PAYROLL_SEND_MEMBER = 'providers/production/moov-send.mjs';
// DB validator SQL 143 trigger (2026-11-05): db-readonly-validate.mjs REPLACEs the SQL 123 applied bytes, planning only
// (its own test), after SQL 143 in production. Those applied bytes are the planned manifest's live_sha256, no longer main's.
const VALIDATOR_SQL143_REL = 'aws/tests/fixtures/production-db-validator-sql143-trigger-manifest-2026-11-05.json';
const VALIDATOR_SQL143 = JSON.parse(fs.readFileSync(path.join(ROOT, VALIDATOR_SQL143_REL), 'utf8'));
// Applied 2026-11-05 (production run 42058917794): the row expects main's bytes and names this record.
const VALIDATOR_SQL143_APPLIED_REL = 'aws/tests/fixtures/production-db-validator-sql143-trigger-applied-manifest-2026-11-05.json';
// DB validator SQL 152 triggers (2026-11-11): db-readonly-validate.mjs REPLACEs the SQL 143 applied bytes (its own test);
// SQL 152 is already live in production. Those applied bytes are the planned manifest's live_sha256, no longer main's.
const VALIDATOR_SQL152_REL = 'aws/tests/fixtures/production-db-validator-sql152-trigger-manifest-2026-11-11.json';
const VALIDATOR_SQL152 = JSON.parse(fs.readFileSync(path.join(ROOT, VALIDATOR_SQL152_REL), 'utf8'));
// Applied 2026-11-11 (production run 43034879124): the row expected main's bytes and named this record.
const VALIDATOR_SQL152_APPLIED_REL = 'aws/tests/fixtures/production-db-validator-sql152-trigger-applied-manifest-2026-11-11.json';
// DB validator SQL 154 triggers (2026-11-11): db-readonly-validate.mjs REPLACEs the SQL 152 applied bytes, planning only
// (its own test); SQL 154 is applied in staging only. Those applied bytes are the planned manifest's live_sha256, no longer main's.
const VALIDATOR_SQL154_REL = 'aws/tests/fixtures/production-db-validator-sql154-trigger-manifest-2026-11-11.json';
const VALIDATOR_SQL154 = JSON.parse(fs.readFileSync(path.join(ROOT, VALIDATOR_SQL154_REL), 'utf8'));
// DB validator SQL 155 trigger (2026-11-11): db-readonly-validate.mjs REPLACEs the SQL 152 applied bytes with main's,
// planning only (its own test). It supersedes the SQL 154 validator plan, whose bytes (25d0ee50) were never applied to
// production; both manifests record the same live_sha256, the SQL 152 applied bytes.
const VALIDATOR_SQL155_REL = 'aws/tests/fixtures/production-db-validator-sql155-trigger-manifest-2026-11-11.json';
const VALIDATOR_SQL155 = JSON.parse(fs.readFileSync(path.join(ROOT, VALIDATOR_SQL155_REL), 'utf8'));
// Payroll send applied 2026-11-04 (production run 41937571704): the row expects main's bytes and names this record.
const PAYROLL_SEND_APPLIED_REL = 'aws/tests/fixtures/production-payroll-send-applied-manifest-2026-11-04.json';
// Partner send from a shared check (owner 2026-11-12): moov-send.mjs moves on from the payroll send applied bytes.
const PARTNER_SEND_REL = 'aws/tests/fixtures/production-partner-send-shared-check-manifest-2026-11-12.json';
const PARTNER_SEND = JSON.parse(fs.readFileSync(path.join(ROOT, PARTNER_SEND_REL), 'utf8'));
// Applied 2026-11-13 (production run 43354757238, VERIFIED): the moov-send.mjs row expects main's bytes and names this record.
const PARTNER_SEND_APPLIED_REL = 'aws/tests/fixtures/production-partner-send-shared-check-applied-manifest-2026-11-13.json';
// Security audit finding 3 (2026-10-29): planned REPLACE of storage-write-auth.mjs, then storage-write.mjs.
const PARTNER_STORAGE_WRITES_REL = 'aws/tests/fixtures/production-partner-storage-writes-manifest-2026-10-29.json';
// Security audit findings 2-4, applied in production 2026-10-29 (one run per member, in plan order).
const SECURITY_HARDENING_APPLIED_REL = 'aws/tests/fixtures/production-security-hardening-applied-manifest-2026-10-29.json';
// Storage legacy uploader folder (2026-11-24, planning only): storage-write-auth.mjs REPLACE from the bytes the security
// hardening apply put live (production run 40908770516). Tests of earlier workstreams read the row as it stood before that
// plan (legacyUploaderPre), and STORAGE_WRITE_AUTH_APPLIED_BYTES (that plan's live_sha256) stands for main's bytes there.
const STORAGE_LEGACY_UPLOADER_REL = 'aws/tests/fixtures/production-storage-legacy-uploader-folder-api-manifest-2026-11-24.json';
const STORAGE_LEGACY_UPLOADER = JSON.parse(fs.readFileSync(path.join(ROOT, STORAGE_LEGACY_UPLOADER_REL), 'utf8'));
const STORAGE_WRITE_AUTH_APPLIED_BYTES = STORAGE_LEGACY_UPLOADER.members['storage-write-auth.mjs'].live_sha256;
// Applied 2026-11-24 (production run 45473553080, VERIFIED): the row expects the applied bytes and names the applied
// record, which chains to the planning manifest. legacyUploaderRecordPre reads the row as it stood before that apply;
// STORAGE_LEGACY_UPLOADER_RELS names the row in either state.
const STORAGE_LEGACY_UPLOADER_APPLIED_REL = 'aws/tests/fixtures/production-storage-legacy-uploader-folder-api-applied-manifest-2026-11-24.json';
const STORAGE_LEGACY_UPLOADER_RELS = [STORAGE_LEGACY_UPLOADER_REL, STORAGE_LEGACY_UPLOADER_APPLIED_REL];
const legacyUploaderRecordPre = (plan) => {
  const record = JSON.parse(fs.readFileSync(path.join(ROOT, STORAGE_LEGACY_UPLOADER_APPLIED_REL), 'utf8'));
  for (const [name, entry] of Object.entries(record.members)) {
    if (plan.members[name]?.manifest !== STORAGE_LEGACY_UPLOADER_APPLIED_REL) continue;
    assert.equal(entry.previous_manifest, STORAGE_LEGACY_UPLOADER_REL, name);
    plan.members[name] = { ...plan.members[name], expected_live_sha256: STORAGE_LEGACY_UPLOADER.members[name].live_sha256, manifest: entry.previous_manifest };
  }
  return plan;
};
const legacyUploaderPre = (plan0) => {
  const plan = legacyUploaderRecordPre(plan0);
  for (const [name, entry] of Object.entries(STORAGE_LEGACY_UPLOADER.members)) {
    if (plan.members[name]?.manifest !== STORAGE_LEGACY_UPLOADER_REL) continue;
    plan.members[name] = { ...plan.members[name], accepted_sha256: entry.live_sha256, expected_live_sha256: entry.live_sha256, manifest: entry.previous_manifest };
  }
  return plan;
};
// Check Alt sign-in before the claim (2026-11-24, planning only): checkalt-submit.mjs REPLACE from the bytes the Check Alt
// hold Option 1 apply put live (production run 41535714283). Tests of earlier workstreams read the row as it stood before
// that plan (authBeforeAttemptPre), and CHECKALT_SUBMIT_APPLIED_BYTES (that plan's live_sha256) stands for main's bytes there.
const CHECKALT_AUTH_BEFORE_ATTEMPT_REL = 'aws/tests/fixtures/production-checkalt-auth-before-attempt-api-manifest-2026-11-24.json';
const CHECKALT_AUTH_BEFORE_ATTEMPT = JSON.parse(fs.readFileSync(path.join(ROOT, CHECKALT_AUTH_BEFORE_ATTEMPT_REL), 'utf8'));
const CHECKALT_SUBMIT_APPLIED_BYTES = CHECKALT_AUTH_BEFORE_ATTEMPT.members['providers/production/checkalt-submit.mjs'].live_sha256;
// Applied 2026-11-24 (production run 45487777493, VERIFIED): the row expects the applied bytes and names the applied
// record, which chains to the planning manifest. authBeforeAttemptRecordPre reads the row as it stood before that apply;
// CHECKALT_AUTH_BEFORE_ATTEMPT_RELS names the row in either state.
const CHECKALT_AUTH_BEFORE_ATTEMPT_APPLIED_REL = 'aws/tests/fixtures/production-checkalt-auth-before-attempt-api-applied-manifest-2026-11-24.json';
const CHECKALT_AUTH_BEFORE_ATTEMPT_RELS = [CHECKALT_AUTH_BEFORE_ATTEMPT_REL, CHECKALT_AUTH_BEFORE_ATTEMPT_APPLIED_REL];
const authBeforeAttemptRecordPre = (plan) => {
  const record = JSON.parse(fs.readFileSync(path.join(ROOT, CHECKALT_AUTH_BEFORE_ATTEMPT_APPLIED_REL), 'utf8'));
  for (const [name, entry] of Object.entries(record.members)) {
    if (plan.members[name]?.manifest !== CHECKALT_AUTH_BEFORE_ATTEMPT_APPLIED_REL) continue;
    assert.equal(entry.previous_manifest, CHECKALT_AUTH_BEFORE_ATTEMPT_REL, name);
    plan.members[name] = { ...plan.members[name], expected_live_sha256: CHECKALT_AUTH_BEFORE_ATTEMPT.members[name].live_sha256, manifest: entry.previous_manifest };
  }
  return plan;
};
const authBeforeAttemptPre = (plan0) => {
  const plan = authBeforeAttemptRecordPre(plan0);
  for (const [name, entry] of Object.entries(CHECKALT_AUTH_BEFORE_ATTEMPT.members)) {
    if (plan.members[name]?.manifest !== CHECKALT_AUTH_BEFORE_ATTEMPT_REL) continue;
    plan.members[name] = { ...plan.members[name], accepted_sha256: entry.live_sha256, expected_live_sha256: entry.live_sha256, manifest: entry.previous_manifest };
  }
  return plan;
};
// Platform Finance P&L from collected money (2026-11-26, planning only): providers/parity/platform-finance.mjs REPLACE from
// the bytes the P&L accuracy apply put live (production run 40001351087). Tests of that workstream read the row as it stood
// before this plan (platformPnlCollectedPre), and PLATFORM_PNL_APPLIED_BYTES (this plan's live_sha256) stands for main's bytes there.
const PLATFORM_PNL_COLLECTED_REL = 'aws/tests/fixtures/production-platform-pnl-collected-manifest-2026-11-26.json';
const PLATFORM_PNL_COLLECTED = JSON.parse(fs.readFileSync(path.join(ROOT, PLATFORM_PNL_COLLECTED_REL), 'utf8'));
const PLATFORM_PNL_APPLIED_BYTES = PLATFORM_PNL_COLLECTED.members['providers/parity/platform-finance.mjs'].live_sha256;
// Applied 2026-11-26 (production run 45744634576, VERIFIED): the row expects the applied bytes and names the applied
// record, which chains to the planning manifest. platformPnlCollectedRecordPre reads the row as it stood before that
// apply; PLATFORM_PNL_COLLECTED_RELS names the row in either state.
const PLATFORM_PNL_COLLECTED_APPLIED_REL = 'aws/tests/fixtures/production-platform-pnl-collected-applied-manifest-2026-11-26.json';
const PLATFORM_PNL_COLLECTED_RELS = [PLATFORM_PNL_COLLECTED_REL, PLATFORM_PNL_COLLECTED_APPLIED_REL];
// Platform Finance P&L provider cost from per-item fees only (2026-11-26, planning only): the member REPLACE again, from
// the bytes the P&L from collected money apply put live (production run 45744634576). Tests of that workstream read the
// row as it stood before this plan (platformPnlPerItemCostPre, which the two helpers below apply first), and
// PLATFORM_PNL_COLLECTED_APPLIED_BYTES (this plan's live_sha256) stands for main's bytes there.
const PLATFORM_PNL_PER_ITEM_COST_REL = 'aws/tests/fixtures/production-platform-pnl-per-item-cost-manifest-2026-11-26.json';
const PLATFORM_PNL_PER_ITEM_COST = JSON.parse(fs.readFileSync(path.join(ROOT, PLATFORM_PNL_PER_ITEM_COST_REL), 'utf8'));
const PLATFORM_PNL_COLLECTED_APPLIED_BYTES = PLATFORM_PNL_PER_ITEM_COST.members['providers/parity/platform-finance.mjs'].live_sha256;
// Applied 2026-11-26 (production run 45819277560, VERIFIED): the row expects the applied bytes and names the applied
// record, which chains to the planning manifest. platformPnlPerItemCostRecordPre reads the row as it stood before that
// apply; PLATFORM_PNL_PER_ITEM_COST_RELS names the row in either state.
const PLATFORM_PNL_PER_ITEM_COST_APPLIED_REL = 'aws/tests/fixtures/production-platform-pnl-per-item-cost-applied-manifest-2026-11-26.json';
const PLATFORM_PNL_PER_ITEM_COST_RELS = [PLATFORM_PNL_PER_ITEM_COST_REL, PLATFORM_PNL_PER_ITEM_COST_APPLIED_REL];
// Platform Finance P&L check activity per organization (2026-11-29, planning only): the member REPLACE again, from the
// bytes the per-item provider cost apply put live (production run 45819277560). Tests of that workstream read the row
// as it stood before this plan (platformPnlCheckActivityPre, which platformPnlPerItemCostRecordPre applies first), and
// PLATFORM_PNL_PER_ITEM_COST_APPLIED_BYTES (this plan's live_sha256) stands for main's bytes there.
const PLATFORM_PNL_CHECK_ACTIVITY_REL = 'aws/tests/fixtures/production-platform-pnl-check-activity-manifest-2026-11-29.json';
const PLATFORM_PNL_CHECK_ACTIVITY = JSON.parse(fs.readFileSync(path.join(ROOT, PLATFORM_PNL_CHECK_ACTIVITY_REL), 'utf8'));
const PLATFORM_PNL_PER_ITEM_COST_APPLIED_BYTES = PLATFORM_PNL_CHECK_ACTIVITY.members['providers/parity/platform-finance.mjs'].live_sha256;
// Applied 2026-11-29 (production run 46313787492, VERIFIED): the row expects the applied bytes and names the applied
// record, which chains to the planning manifest. platformPnlCheckActivityRecordPre reads the row as it stood before that
// apply; PLATFORM_PNL_CHECK_ACTIVITY_RELS names the row in either state.
const PLATFORM_PNL_CHECK_ACTIVITY_APPLIED_REL = 'aws/tests/fixtures/production-platform-pnl-check-activity-applied-manifest-2026-11-29.json';
const PLATFORM_PNL_CHECK_ACTIVITY_RELS = [PLATFORM_PNL_CHECK_ACTIVITY_REL, PLATFORM_PNL_CHECK_ACTIVITY_APPLIED_REL];
const platformPnlCheckActivityRecordPre = (plan) => {
  const record = JSON.parse(fs.readFileSync(path.join(ROOT, PLATFORM_PNL_CHECK_ACTIVITY_APPLIED_REL), 'utf8'));
  for (const [name, entry] of Object.entries(record.members)) {
    if (plan.members[name]?.manifest !== PLATFORM_PNL_CHECK_ACTIVITY_APPLIED_REL) continue;
    assert.equal(entry.previous_manifest, PLATFORM_PNL_CHECK_ACTIVITY_REL, name);
    plan.members[name] = { ...plan.members[name], expected_live_sha256: PLATFORM_PNL_CHECK_ACTIVITY.members[name].live_sha256, manifest: entry.previous_manifest };
  }
  return plan;
};
const platformPnlCheckActivityPre = (plan0) => {
  const plan = platformPnlCheckActivityRecordPre(plan0);
  for (const [name, entry] of Object.entries(PLATFORM_PNL_CHECK_ACTIVITY.members)) {
    if (plan.members[name]?.manifest !== PLATFORM_PNL_CHECK_ACTIVITY_REL) continue;
    plan.members[name] = { ...plan.members[name], accepted_sha256: entry.live_sha256, expected_live_sha256: entry.live_sha256, manifest: entry.previous_manifest };
  }
  return plan;
};
const platformPnlPerItemCostRecordPre = (plan0) => {
  const plan = platformPnlCheckActivityPre(plan0);
  const record = JSON.parse(fs.readFileSync(path.join(ROOT, PLATFORM_PNL_PER_ITEM_COST_APPLIED_REL), 'utf8'));
  for (const [name, entry] of Object.entries(record.members)) {
    if (plan.members[name]?.manifest !== PLATFORM_PNL_PER_ITEM_COST_APPLIED_REL) continue;
    assert.equal(entry.previous_manifest, PLATFORM_PNL_PER_ITEM_COST_REL, name);
    plan.members[name] = { ...plan.members[name], expected_live_sha256: PLATFORM_PNL_PER_ITEM_COST.members[name].live_sha256, manifest: entry.previous_manifest };
  }
  return plan;
};
const platformPnlPerItemCostPre = (plan0) => {
  const plan = platformPnlPerItemCostRecordPre(plan0);
  for (const [name, entry] of Object.entries(PLATFORM_PNL_PER_ITEM_COST.members)) {
    if (plan.members[name]?.manifest !== PLATFORM_PNL_PER_ITEM_COST_REL) continue;
    plan.members[name] = { ...plan.members[name], accepted_sha256: entry.live_sha256, expected_live_sha256: entry.live_sha256, manifest: entry.previous_manifest };
  }
  return plan;
};
const platformPnlCollectedRecordPre = (plan0) => {
  const plan = platformPnlPerItemCostPre(plan0);
  const record = JSON.parse(fs.readFileSync(path.join(ROOT, PLATFORM_PNL_COLLECTED_APPLIED_REL), 'utf8'));
  for (const [name, entry] of Object.entries(record.members)) {
    if (plan.members[name]?.manifest !== PLATFORM_PNL_COLLECTED_APPLIED_REL) continue;
    assert.equal(entry.previous_manifest, PLATFORM_PNL_COLLECTED_REL, name);
    plan.members[name] = { ...plan.members[name], expected_live_sha256: PLATFORM_PNL_COLLECTED.members[name].live_sha256, manifest: entry.previous_manifest };
  }
  return plan;
};
const platformPnlCollectedPre = (plan0) => {
  const plan = platformPnlCollectedRecordPre(plan0);
  for (const [name, entry] of Object.entries(PLATFORM_PNL_COLLECTED.members)) {
    if (plan.members[name]?.manifest !== PLATFORM_PNL_COLLECTED_REL) continue;
    plan.members[name] = { ...plan.members[name], accepted_sha256: entry.live_sha256, expected_live_sha256: entry.live_sha256, manifest: entry.previous_manifest };
  }
  return plan;
};
// Homeowner upload status, applied in production 2026-10-29 (workflow-transitions.mjs, then homeowner.mjs).
const HOMEOWNER_UPLOAD_STATUS_APPLIED_REL = 'aws/tests/fixtures/production-homeowner-upload-status-applied-manifest-2026-10-29.json';
// Homeowner timeline link (2026-10-29): planned REPLACE of workflow.mjs from the cash-jobs applied bytes.
const HOMEOWNER_TIMELINE_LINK_REL = 'aws/tests/fixtures/production-homeowner-timeline-link-manifest-2026-10-29.json';
// Homeowner timeline link and endorsement email, applied in production 2026-10-29 (workflow.mjs, then endorsement-parity.mjs).
const TIMELINE_ENDORSEMENT_APPLIED_REL = 'aws/tests/fixtures/production-homeowner-timeline-endorsement-applied-manifest-2026-10-29.json';
// Delete Check keeps a deleted check's charges (2026-11-16, owner "Delete, keep charge (Recommended)"; planning only):
// workflow.mjs REPLACEs the homeowner timeline applied bytes, held on SQL 169. The earlier workflow.mjs tests keep the
// bytes they recorded as applied (still live); main has moved on to the planned bytes.
const DELETE_KEEP_CHARGES_REL = 'aws/tests/fixtures/production-delete-check-keep-charges-api-manifest-2026-11-16.json';
const SQL169_FILE = 'aws/workflows/sql/169_check_billing_events_keep_charge_on_check_delete.sql';
const WORKFLOW_TIMELINE_APPLIED = 'be56953fb4db1d89a7738beb0710fd801b8e056c0d95caba3a4a02cea5707bb8';
/** A member's bytes as the 2026-10-29 record applied them: main's, except workflow.mjs (moved on, planning only). */
const timelineAppliedBytes = (member) => {
  const onMain = sha(`aws/functions/api/${member}`);
  if (member !== 'workflow.mjs') return onMain;
  const planned = JSON.parse(fs.readFileSync(path.join(ROOT, DELETE_KEEP_CHARGES_REL), 'utf8')).members[member];
  // The keep-charges plan's accepted bytes were main's until the deposit-queue plan (2026-11-17) moved main on from them.
  assert.equal(planned.accepted_sha256, keepChargesAppliedBytes());
  assert.notEqual(onMain, WORKFLOW_TIMELINE_APPLIED);
  assert.equal(planned.live_sha256, WORKFLOW_TIMELINE_APPLIED);
  return WORKFLOW_TIMELINE_APPLIED;
};
// Applied 2026-11-16 (production run 43958640422, VERIFIED by re-inspect run 43958924860): the row expects main's bytes and
// names the applied record, which chains to the planning manifest (it keeps the pre-apply state). keepChargesRecordPre
// restates the plan as it stood before that apply (expected_live back to the planning live bytes, manifest back to the
// planning manifest).
const DELETE_KEEP_CHARGES_APPLIED_REL = 'aws/tests/fixtures/production-delete-check-keep-charges-api-applied-manifest-2026-11-16.json';
// Delete Check and a deposit record that never left the deposit queue (2026-11-17, planning only): workflow.mjs REPLACEs the
// keep-charges applied bytes (still live), hold unchanged (SQL 169). The keep-charges tests keep the bytes their record
// applied (keepChargesAppliedBytes, read from that record); main has moved on to the planned bytes, which the restated
// pre-apply rows (keepChargesRecordPre, KEEP_CHARGES_PLANNING_ROW) carry as accepted.
const DELETE_DEPOSIT_QUEUE_REL = 'aws/tests/fixtures/production-delete-check-deposit-queue-api-manifest-2026-11-17.json';
/** workflow.mjs as the 2026-11-16 keep-charges record applied it (the record's own bytes; main's are the deposit-queue plan's). */
const keepChargesAppliedBytes = () => {
  const applied = JSON.parse(fs.readFileSync(path.join(ROOT, DELETE_KEEP_CHARGES_APPLIED_REL), 'utf8')).members['workflow.mjs'].accepted_sha256;
  const planned = JSON.parse(fs.readFileSync(path.join(ROOT, DELETE_DEPOSIT_QUEUE_REL), 'utf8')).members['workflow.mjs'];
  // The deposit-queue plan's accepted bytes were main's until the refusal-message plan (2026-11-17) moved main on from them.
  assert.equal(planned.accepted_sha256, depositQueueAppliedBytes());
  assert.equal(planned.live_sha256, applied);
  assert.match(applied, /^[0-9a-f]{64}$/);
  return applied;
};
// Applied 2026-11-17 (production run 43997883052, VERIFIED by its verify step and by re-inspect run 43998074499): the row
// expects main's bytes and names the applied record, which chains to the planning manifest (it keeps the pre-apply state).
// depositQueueRecordPre restates the plan as it stood before that apply.
const DELETE_DEPOSIT_QUEUE_APPLIED_REL = 'aws/tests/fixtures/production-delete-check-deposit-queue-api-applied-manifest-2026-11-17.json';
const DEPOSIT_QUEUE_ROW = () => ({ operation: 'replace', accepted_sha256: sha('aws/functions/api/workflow.mjs'), expected_live_sha256: sha('aws/functions/api/workflow.mjs'), sql_before: SQL169_FILE, manifest: DELETE_DEPOSIT_QUEUE_APPLIED_REL });
const DEPOSIT_QUEUE_PLANNING_ROW = () => ({ operation: 'replace', accepted_sha256: sha('aws/functions/api/workflow.mjs'), expected_live_sha256: keepChargesAppliedBytes(), sql_before: SQL169_FILE, manifest: DELETE_DEPOSIT_QUEUE_REL });
// Delete Check refusal says what the deposit record reached (2026-11-17, planning only): workflow.mjs REPLACEs the
// deposit-queue applied bytes (still live), hold unchanged (SQL 169). The deposit-queue tests keep the bytes their record
// applied (depositQueueAppliedBytes, read from that record); main has moved on to the planned bytes, which the restated
// pre-apply rows (depositQueueRecordPre, DEPOSIT_QUEUE_PLANNING_ROW) carry as accepted.
const DELETE_REACHED_MESSAGE_REL = 'aws/tests/fixtures/production-delete-check-reached-message-api-manifest-2026-11-17.json';
/** workflow.mjs as the 2026-11-17 deposit-queue record applied it (the record's own bytes; main's are the refusal-message plan's). */
const depositQueueAppliedBytes = () => {
  const applied = JSON.parse(fs.readFileSync(path.join(ROOT, DELETE_DEPOSIT_QUEUE_APPLIED_REL), 'utf8')).members['workflow.mjs'].accepted_sha256;
  const planned = JSON.parse(fs.readFileSync(path.join(ROOT, DELETE_REACHED_MESSAGE_REL), 'utf8')).members['workflow.mjs'];
  // The refusal-message plan's accepted bytes were main's until the assigned-deposit plan (2026-11-17) moved main on from them.
  assert.equal(planned.accepted_sha256, reachedMessageAppliedBytes());
  assert.equal(planned.live_sha256, applied);
  assert.match(applied, /^[0-9a-f]{64}$/);
  return applied;
};
// Applied 2026-11-17 (production run 44093405113, VERIFIED by its verify step and by re-inspect run 44093709935): the row
// expects main's bytes and names the applied record, which chains to the planning manifest (it keeps the pre-apply state).
// reachedMessageRecordPre restates the plan as it stood before that apply.
const DELETE_REACHED_MESSAGE_APPLIED_REL = 'aws/tests/fixtures/production-delete-check-reached-message-api-applied-manifest-2026-11-17.json';
const REACHED_MESSAGE_ROW = () => ({ operation: 'replace', accepted_sha256: sha('aws/functions/api/workflow.mjs'), expected_live_sha256: sha('aws/functions/api/workflow.mjs'), sql_before: SQL169_FILE, manifest: DELETE_REACHED_MESSAGE_APPLIED_REL });
const REACHED_MESSAGE_PLANNING_ROW = () => ({ operation: 'replace', accepted_sha256: sha('aws/functions/api/workflow.mjs'), expected_live_sha256: depositQueueAppliedBytes(), sql_before: SQL169_FILE, manifest: DELETE_REACHED_MESSAGE_REL });
const reachedMessageRecordPre = (plan) => {
  plan.members['workflow.mjs'] = { ...plan.members['workflow.mjs'], expected_live_sha256: depositQueueAppliedBytes(), manifest: DELETE_REACHED_MESSAGE_REL };
  return plan;
};
// Delete Check and a deposit record that was only assigned (2026-11-17, planning only): workflow.mjs REPLACEs the
// refusal-message applied bytes (still live), hold unchanged (SQL 169). The refusal-message tests keep the bytes their
// record applied (reachedMessageAppliedBytes, read from that record); main has moved on to the planned bytes.
const DELETE_ASSIGNED_DEPOSIT_REL = 'aws/tests/fixtures/production-delete-check-assigned-deposit-api-manifest-2026-11-17.json';
/** workflow.mjs as the 2026-11-17 refusal-message record applied it (the record's own bytes; main's are the assigned-deposit plan's). */
const reachedMessageAppliedBytes = () => {
  const applied = JSON.parse(fs.readFileSync(path.join(ROOT, DELETE_REACHED_MESSAGE_APPLIED_REL), 'utf8')).members['workflow.mjs'].accepted_sha256;
  const planned = JSON.parse(fs.readFileSync(path.join(ROOT, DELETE_ASSIGNED_DEPOSIT_REL), 'utf8')).members['workflow.mjs'];
  // The assigned-deposit plan's accepted bytes were main's until the Check Alt plan (2026-11-17) moved main on from them.
  assert.equal(planned.accepted_sha256, assignedDepositAppliedBytes());
  assert.equal(planned.live_sha256, applied);
  assert.match(applied, /^[0-9a-f]{64}$/);
  return applied;
};
// Applied 2026-11-17 (production run 44103825531, VERIFIED by its verify step and by re-inspect run 44104153669): the row
// expects main's bytes and names the applied record, which chains to the planning manifest (it keeps the pre-apply state).
// assignedDepositRecordPre restates the plan as it stood before that apply.
const DELETE_ASSIGNED_DEPOSIT_APPLIED_REL = 'aws/tests/fixtures/production-delete-check-assigned-deposit-api-applied-manifest-2026-11-17.json';
const ASSIGNED_DEPOSIT_ROW = () => ({ operation: 'replace', accepted_sha256: sha('aws/functions/api/workflow.mjs'), expected_live_sha256: sha('aws/functions/api/workflow.mjs'), sql_before: SQL169_FILE, manifest: DELETE_ASSIGNED_DEPOSIT_APPLIED_REL });
const ASSIGNED_DEPOSIT_PLANNING_ROW = () => ({ operation: 'replace', accepted_sha256: sha('aws/functions/api/workflow.mjs'), expected_live_sha256: reachedMessageAppliedBytes(), sql_before: SQL169_FILE, manifest: DELETE_ASSIGNED_DEPOSIT_REL });
const assignedDepositRecordPre = (plan) => {
  plan.members['workflow.mjs'] = { ...plan.members['workflow.mjs'], expected_live_sha256: reachedMessageAppliedBytes(), manifest: DELETE_ASSIGNED_DEPOSIT_REL };
  return plan;
};
// Delete Check and a Check Alt deposit record that Check Alt never took (2026-11-17, planning only): workflow.mjs REPLACEs
// the assigned-deposit applied bytes (still live), hold unchanged (SQL 169). The assigned-deposit tests keep the bytes
// their record applied (assignedDepositAppliedBytes, read from that record); main has moved on to the planned bytes.
const DELETE_CHECKALT_NOT_TAKEN_REL = 'aws/tests/fixtures/production-delete-check-checkalt-not-taken-api-manifest-2026-11-17.json';
/** workflow.mjs as the 2026-11-17 assigned-deposit record applied it (the record's own bytes; main's are the Check Alt plan's). */
const assignedDepositAppliedBytes = () => {
  const applied = JSON.parse(fs.readFileSync(path.join(ROOT, DELETE_ASSIGNED_DEPOSIT_APPLIED_REL), 'utf8')).members['workflow.mjs'].accepted_sha256;
  const planned = JSON.parse(fs.readFileSync(path.join(ROOT, DELETE_CHECKALT_NOT_TAKEN_REL), 'utf8')).members['workflow.mjs'];
  assert.equal(planned.accepted_sha256, sha('aws/functions/api/workflow.mjs'), 'main\'s workflow.mjs is the Check Alt plan\'s accepted bytes');
  assert.equal(planned.live_sha256, applied);
  assert.match(applied, /^[0-9a-f]{64}$/);
  return applied;
};
// Applied 2026-11-17 (production run 44114061250, VERIFIED by its verify step and by re-inspect run 44114386188): the row
// expects main's bytes and names the applied record, which chains to the planning manifest (it keeps the pre-apply state).
// checkAltNotTakenRecordPre restates the plan as it stood before that apply.
const DELETE_CHECKALT_NOT_TAKEN_APPLIED_REL = 'aws/tests/fixtures/production-delete-check-checkalt-not-taken-api-applied-manifest-2026-11-17.json';
const CHECKALT_NOT_TAKEN_ROW = () => ({ operation: 'replace', accepted_sha256: sha('aws/functions/api/workflow.mjs'), expected_live_sha256: sha('aws/functions/api/workflow.mjs'), sql_before: SQL169_FILE, manifest: DELETE_CHECKALT_NOT_TAKEN_APPLIED_REL });
const CHECKALT_NOT_TAKEN_PLANNING_ROW = () => ({ operation: 'replace', accepted_sha256: sha('aws/functions/api/workflow.mjs'), expected_live_sha256: assignedDepositAppliedBytes(), sql_before: SQL169_FILE, manifest: DELETE_CHECKALT_NOT_TAKEN_REL });
const checkAltNotTakenRecordPre = (plan) => {
  plan.members['workflow.mjs'] = { ...plan.members['workflow.mjs'], expected_live_sha256: assignedDepositAppliedBytes(), manifest: DELETE_CHECKALT_NOT_TAKEN_REL };
  return plan;
};
const depositQueueRecordPre = (plan) => {
  plan.members['workflow.mjs'] = { ...plan.members['workflow.mjs'], expected_live_sha256: keepChargesAppliedBytes(), manifest: DELETE_DEPOSIT_QUEUE_REL };
  return plan;
};
const KEEP_CHARGES_PLANNING_ROW = () => ({ operation: 'replace', accepted_sha256: sha('aws/functions/api/workflow.mjs'), expected_live_sha256: WORKFLOW_TIMELINE_APPLIED, sql_before: SQL169_FILE, manifest: DELETE_KEEP_CHARGES_REL });
const keepChargesRecordPre = (plan) => {
  plan.members['workflow.mjs'] = { ...plan.members['workflow.mjs'], expected_live_sha256: WORKFLOW_TIMELINE_APPLIED, manifest: DELETE_KEEP_CHARGES_REL };
  return plan;
};
// Homeowner portal signing (2026-10-29): planned REPLACEs of homeowner-signing-integration.mjs, storage.mjs,
// signature-submit.mjs and homeowner.mjs, each held on SQL 127 (applied in production 2026-10-29, #1412).
const PORTAL_SIGNING_REL = 'aws/tests/fixtures/production-homeowner-portal-signing-manifest-2026-10-29.json';
// Homeowner portal signing, applied in production 2026-10-29/30 (homeowner-signing-integration.mjs, storage.mjs,
// signature-submit.mjs, then homeowner.mjs; one run per member, in plan order).
const PORTAL_SIGNING_APPLIED_REL = 'aws/tests/fixtures/production-homeowner-portal-signing-applied-manifest-2026-10-29.json';
const SQL127_FILE = 'aws/workflows/sql/127_homeowner_portal_signing.sql';
// Contractor verification status gate (2026-10-29): planned REPLACE of data.mjs from the security hardening applied bytes.
const CONTRACTOR_GATE_REL = 'aws/tests/fixtures/production-contractor-verification-gate-manifest-2026-10-29.json';
// data.mjs as security hardening production run 40907296471 applied it (the RPC access gates).
const DATA_GATES_APPLIED = 'c7dd822951344d0fb3d3833597eb6292a4a5073754fab659903cedc2c7437aaa';
// Contractor verification status gate, applied in production 2026-10-29 (data.mjs, run 40945542902).
const CONTRACTOR_GATE_APPLIED_REL = 'aws/tests/fixtures/production-contractor-verification-gate-applied-manifest-2026-10-29.json';
// Billing apply-event staging only (2026-10-30, finding 6): planned REPLACE of tenant-billing-handlers.mjs.
const APPLY_EVENT_STAGING_ONLY_REL = 'aws/tests/fixtures/production-billing-apply-event-staging-only-manifest-2026-10-30.json';
// Billing apply-event staging only, applied in production 2026-10-30 (tenant-billing-handlers.mjs, run 40992697854).
const APPLY_EVENT_STAGING_ONLY_APPLIED_REL = 'aws/tests/fixtures/production-billing-apply-event-staging-only-applied-manifest-2026-10-30.json';
// tenant-billing-handlers.mjs as the tenant lifecycle production run 40425235000 applied it.
const TENANT_LIFECYCLE_APPLIED_BYTES = 'b3d8594416e257a8ff6658c677c9d8435ad18f92e0ad34968838f2b275ccb824';
// Money-write flag (2026-10-31, finding 14 step 1 of 2): planned ADD of money-write-flag.mjs and REPLACE of
// seven members from the bytes their rows recorded (its own test below). Earlier tests whose row it moved on
// follow the row there with assertMovedToMoneyWrite.
const MONEY_WRITE_FLAG_REL = 'aws/tests/fixtures/production-money-write-flag-manifest-2026-10-31.json';
const MONEY_WRITE_FLAG = JSON.parse(fs.readFileSync(path.join(ROOT, MONEY_WRITE_FLAG_REL), 'utf8'));
// Fee pull savepoints (production incident 2026-11-06): the collection v2 and billing engine rows moved on again,
// from the money-write bytes the fourth production rebuild put live (apply 41469896446) to main's bytes, naming
// their own manifest (its own test below). The money-write manifest keeps the bytes it recorded.
const FEE_PULL_SAVEPOINTS_REL = 'aws/tests/fixtures/production-fee-pull-savepoints-manifest-2026-11-06.json';
// Applied 2026-11-06 in plan order (production runs 42302929689, 42303279340): both rows expect main's bytes and
// name this record; the planning manifest keeps the pre-apply state.
const FEE_PULL_SAVEPOINTS_APPLIED_REL = 'aws/tests/fixtures/production-fee-pull-savepoints-applied-manifest-2026-11-06.json';
const FEE_PULL_SAVEPOINTS_MEMBERS = ['tenant-collection-v2.mjs', 'tenant-billing-engine.mjs'];
// Fee leg API (SQL 145, 2026-11-07): the collection v2 row moved on again, from the fee pull savepoints bytes (applied
// 2026-11-06, production run 42302929689) to main's bytes, held for SQL 145 (its own test below). The fee pull
// savepoints manifests keep the bytes they recorded.
const FEE_LEG_API_REL = 'aws/tests/fixtures/production-fee-leg-api-manifest-2026-11-07.json';
// Applied 2026-11-07 (production run 42366401914, VERIFIED): the row expects main's bytes and names this record.
const FEE_LEG_API_APPLIED_REL = 'aws/tests/fixtures/production-fee-leg-api-applied-manifest-2026-11-07.json';
const FEE_LEG_MEMBER = 'tenant-collection-v2.mjs';
const FEE_PULL_COLLECTION_BYTES = JSON.parse(fs.readFileSync(path.join(ROOT, FEE_PULL_SAVEPOINTS_REL), 'utf8')).members[FEE_LEG_MEMBER].accepted_sha256;
const SQL145_FILE = 'aws/workflows/sql/145_platform_owner_billing_collection_leg.sql';
const assertMovedToMoneyWrite = (member, { live, previous }) => {
  const row = PLAN_1111_PRE.members[member];
  assert.equal(row.operation, 'replace', member);
  if (FEE_PULL_SAVEPOINTS_MEMBERS.includes(member)) {
    const recorded = MONEY_WRITE_FLAG.members[member];
    assert.deepEqual(recorded, {
      live_sha256: live, accepted_sha256: recorded.accepted_sha256, operation: 'replace', previous_manifest: previous,
    }, member);
    assert.notEqual(recorded.accepted_sha256, live, member);
    // Collection v2's row has since moved on to the fee leg REPLACE (SQL 145), which started from the applied bytes
    // and was applied 2026-11-07 (production run 42366401914): main's bytes expected live, naming its applied record.
    const feeLeg = member === FEE_LEG_MEMBER;
    // The engine's row has since moved on to the usage fees REPLACE (2026-11-10, held on SQL 152, planning only),
    // which starts from the fee pull savepoints applied bytes and names its own manifest.
    const later = laterPlan(member);
    assert.equal(row.manifest, feeLeg ? FEE_LEG_API_APPLIED_REL : later ? later.rel : FEE_PULL_SAVEPOINTS_APPLIED_REL, member);
    // (Main's bytes until the no additional-check charge plan moved the engine on: noAdditionalApplied.)
    assert.equal(row.accepted_sha256, noAdditionalApplied(member), member);
    assert.equal(row.expected_live_sha256, later ? later.entry.live_sha256 : row.accepted_sha256, member);
    if (later) assert.equal(later.entry.previous_manifest, FEE_PULL_SAVEPOINTS_APPLIED_REL, member);
    if (feeLeg) assert.equal(JSON.parse(fs.readFileSync(path.join(ROOT, FEE_LEG_API_REL), 'utf8')).members[member].live_sha256, FEE_PULL_COLLECTION_BYTES, member);
    assert.notEqual(row.accepted_sha256, recorded.accepted_sha256, member);
    return;
  }
  const later = laterPlan(member);
  if (later) {
    // Moved on to a pending plan (planning only), which starts from the money-write bytes: the fourth production
    // rebuild (apply 41469896446) put them live.
    const recorded = MONEY_WRITE_FLAG.members[member];
    assert.deepEqual(recorded, {
      live_sha256: live, accepted_sha256: recorded.accepted_sha256, operation: 'replace', previous_manifest: previous,
    }, member);
    assert.notEqual(recorded.accepted_sha256, live, member);
    assert.equal(row.manifest, later.rel, member);
    assert.equal(row.expected_live_sha256, recorded.accepted_sha256, member);
    assert.deepEqual([later.entry.live_sha256, later.entry.previous_manifest], [recorded.accepted_sha256, MONEY_WRITE_FLAG_REL], member);
    assert.equal(row.accepted_sha256, sha(`aws/functions/api/${member}`), member);
    return;
  }
  assert.equal(row.manifest, MONEY_WRITE_FLAG_REL, member);
  assert.equal(row.accepted_sha256, sha(`aws/functions/api/${member}`), member);
  assert.notEqual(row.accepted_sha256, live, member);
  assert.equal(row.expected_live_sha256, live, member);
  assert.deepEqual(MONEY_WRITE_FLAG.members[member], {
    live_sha256: live, accepted_sha256: row.accepted_sha256, operation: 'replace', previous_manifest: previous,
  }, member);
};
// data.mjs as production run 40945542902 applied it (the contractor verification status gate).
const CONTRACTOR_GATE_BYTES = 'e2415f9046e3288e2bf3e296bf716a9f3e0c2777fe930590b316c8aec79559eb';
// Public partner codes (2026-10-29, finding 9): planned REPLACE of data.mjs from the contractor gate's applied bytes.
const PUBLIC_PARTNER_CODES_REL = 'aws/tests/fixtures/production-public-partner-codes-manifest-2026-10-29.json';
// Public partner codes, applied in production 2026-10-29 (data.mjs, run 40963109952).
const PUBLIC_PARTNER_CODES_APPLIED_REL = 'aws/tests/fixtures/production-public-partner-codes-applied-manifest-2026-10-29.json';
// data.mjs as production run 40963109952 applied it (the public partner codes).
const PUBLIC_PARTNER_CODES_BYTES = 'c652e317e2de5a14b32bf6aecfc5b76438b2ff23d6c3a282f3c1cbaedf115fe0';
// auth.email() verified email only (2026-10-31, finding 17): planned REPLACE of data.mjs from the public partner codes' applied bytes.
const AUTH_EMAIL_VERIFIED_REL = 'aws/tests/fixtures/production-auth-email-verified-manifest-2026-10-31.json';
// Applied 2026-10-31 (production run 41234874570, revision 91745cda), recorded 2026-11-02.
const AUTH_EMAIL_VERIFIED_APPLIED_REL = 'aws/tests/fixtures/production-auth-email-verified-applied-manifest-2026-10-31.json';
// data.mjs as production run 41234874570 applied it (auth.email() verified email only), from its applied record.
const AUTH_EMAIL_VERIFIED_BYTES = JSON.parse(fs.readFileSync(path.join(ROOT, AUTH_EMAIL_VERIFIED_APPLIED_REL), 'utf8')).members['data.mjs'].accepted_sha256;
// Login MFA (2026-11-06, planning only): ADD login-mfa.mjs, REPLACE data.mjs from the auth.email() applied bytes and
// auth-financial-totp.mjs from the bytes the fourth production rebuild put live.
const LOGIN_MFA_REL = 'aws/tests/fixtures/production-login-mfa-manifest-2026-11-06.json';
// data.mjs as the login MFA REPLACE accepted it; production overlay run 42284228921 put these bytes live (that
// workstream's applied record is still pending).
const LOGIN_MFA_DATA_BYTES = JSON.parse(fs.readFileSync(path.join(ROOT, LOGIN_MFA_REL), 'utf8')).members['data.mjs'].accepted_sha256;
// Incoming transfers API (SQL 144, 2026-11-07, planning only): REPLACE data.mjs from the login MFA bytes.
const INCOMING_TRANSFERS_API_REL = 'aws/tests/fixtures/production-incoming-transfers-api-manifest-2026-11-07.json';
// Applied 2026-11-07 (production run 42323230515, VERIFIED): the row expects main's bytes and names this record.
const INCOMING_TRANSFERS_API_APPLIED_REL = 'aws/tests/fixtures/production-incoming-transfers-api-applied-manifest-2026-11-07.json';
// data.mjs as production run 42323230515 applied it (the incoming transfers API), from its applied record.
const INCOMING_TRANSFERS_DATA_BYTES = JSON.parse(fs.readFileSync(path.join(ROOT, INCOMING_TRANSFERS_API_APPLIED_REL), 'utf8')).members['data.mjs'].accepted_sha256;
// Shared check source sends API (SQL 162, 2026-11-13, planning only): REPLACE data.mjs from the incoming transfers applied bytes.
const SHARED_SOURCE_SENDS_API_REL = 'aws/tests/fixtures/production-shared-check-source-sends-api-manifest-2026-11-13.json';
const SHARED_SOURCE_SENDS_API = JSON.parse(fs.readFileSync(path.join(ROOT, SHARED_SOURCE_SENDS_API_REL), 'utf8'));
// Applied 2026-11-13 (production run 43353745389, VERIFIED): the row expects main's bytes and names this record.
const SHARED_SOURCE_SENDS_API_APPLIED_REL = 'aws/tests/fixtures/production-shared-check-source-sends-api-applied-manifest-2026-11-13.json';
// The data.mjs row now: main's bytes accepted and expected live (the shared check source sends apply), naming its applied
// record, which chains to the planning manifest (whose previous manifest is the incoming transfers applied record).
// (The SQL 177 bank numbers API plan, 2026-12-04, planning only, has since moved main and the row on: read back.)
const dataRowNow = () => ({
  operation: 'replace',
  accepted_sha256: sql177Main('data.mjs'),
  expected_live_sha256: sql177Main('data.mjs'),
  sql_before: 'aws/workflows/sql/53_claim_settlement_breakdown.sql',
  manifest: SHARED_SOURCE_SENDS_API_APPLIED_REL,
});
function repoModules(dir = API, prefix = '') {
  const out = {};
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules') continue;
    const rel = prefix + entry.name;
    if (entry.isDirectory()) Object.assign(out, repoModules(path.join(dir, entry.name), `${rel}/`));
    else if (entry.name.endsWith('.mjs')) out[rel] = fs.readFileSync(path.join(dir, entry.name), 'utf8');
  }
  return out;
}
// Production also carries modules main does not (checked live on 2026-10-12).
const REPO_MODULES = {
  ...repoModules(),
  'mortgage-ops-usage.mjs': 'export async function accrueMortgageOpsAcceptedRequest() {}\n',
};

// Live ZIP stand-in: main's modules, with planned members before `member` already on the
// accepted bytes, later ones still on the reconciled pre-deploy bytes, and ADD members absent.
// `plan` replays an earlier state of the plan (a member's pre-apply bytes as expected_live).
function liveFor(member, { sha256 = undefined, present = undefined, extra = [], pending = [], sources = {}, plan = PLAN } = {}) {
  const row = plan.members[member];
  const memberSha = sha256 !== undefined ? sha256 : row.expected_live_sha256;
  const isPresent = present !== undefined ? present : memberSha !== null;
  const index = plan.order.indexOf(member);
  const liveSources = { ...REPO_MODULES, ...sources };
  const memberHashes = {};
  for (const name of Object.keys(liveSources)) {
    const planned = plan.members[name];
    if (!planned) { memberHashes[name] = createHash('sha256').update(liveSources[name]).digest('hex'); continue; }
    const position = plan.order.indexOf(name);
    if (name === member) {
      if (isPresent) memberHashes[name] = memberSha;
    } else if (position < index && !pending.includes(name)) {
      memberHashes[name] = planned.accepted_sha256;
    } else if (planned.operation === 'replace') {
      memberHashes[name] = planned.expected_live_sha256;
    } else if (extra.includes(name)) {
      memberHashes[name] = planned.accepted_sha256;
    }
  }
  for (const name of Object.keys(liveSources)) if (!Object.hasOwn(memberHashes, name)) delete liveSources[name];
  return async () => ({
    functionName: FUNCTION_NAME,
    codeSha256: 'oQDCIRFyreTPe781aeSFLdXNfU3M2ZUQo5Wcgi0EqWI=',
    revisionId: 'f4904e55-61b3-46c4-bf1f-da178e84911b',
    member,
    memberState: isPresent ? 'PRESENT' : 'ABSENT',
    memberSha256: isPresent ? memberSha : null,
    members: Object.keys(memberHashes),
    memberHashes,
    sources: liveSources,
  });
}

// providers.mjs records its applied Production Invoices bytes live (production run 39955069311,
// 2026-10-23): every apply replay of it starts from the pre-apply live bytes (51fa3109, the invoice
// manifest's live_sha256), the REPLACE that had to pass the order, link and SQL 98 gates.
const PROVIDERS_PRE = JSON.parse(fs.readFileSync(path.join(ROOT, 'aws/tests/fixtures/production-moov-invoice-manifest-2026-10-22.json'), 'utf8')).members['providers.mjs'].live_sha256;
const providersPre = (plan) => { plan.members['providers.mjs'].expected_live_sha256 = PROVIDERS_PRE; return plan; };
// workflow.mjs REPLACEd its applied Delete Check bytes (c7159c4d, production run 40530367414) with the
// cash-job check link, held on SQL 121 (production run 40617806077, 2026-10-28): the generic REPLACE tests
// replay it from those pre-apply bytes with SQL 121 recorded live, a REPLACE that still has to pass the
// drift, approval, order and link gates.
const WORKFLOW_PRE = 'c7159c4d9a74342f2a0f59a2836def78376c84d2781bbeb56dbb35ba83ed9337';
// The three Mortgage Desk return REPLACEs record their applied bytes live (production runs 40618897308,
// 40620579635 and 40621229388, 2026-10-28): every apply replay of them starts from the pre-apply live bytes
// (the planning manifest's live_sha256).
const MORTGAGE_DESK_PRE = Object.freeze(Object.fromEntries(Object.entries(JSON.parse(fs.readFileSync(path.join(ROOT, 'aws/tests/fixtures/production-mortgage-desk-return-manifest-2026-10-27.json'), 'utf8')).members)
  .filter(([, row]) => row.operation === 'replace').map(([name, row]) => [name, row.live_sha256])));
const mortgageDeskPre = (plan) => { for (const [name, pre] of Object.entries(MORTGAGE_DESK_PRE)) plan.members[name].expected_live_sha256 = pre; return plan; };
// auth-financial-totp.mjs records its applied TOTP shared rate limit bytes live (production run 40992441506,
// 2026-10-30): every apply replay of it starts from the pre-apply live bytes (ccfe06bb, the planning
// manifest's live_sha256).
// SQL 132 (financial TOTP lockout): auth-financial-totp.mjs and checkalt-register.mjs pend a REPLACE from their
// applied bytes; the committed plan records SQL 132 verified live (the SQL 132 record change, from its 2026-10-30
// production apply), and a replay of either apply still runs on a plan copy that states it, as PLAN_SQL98_LIVE
// does for SQL 98.
const SQL132_FILE = 'aws/workflows/sql/132_financial_totp_code_check_lockout.sql';
const LOCKOUT_REL = 'aws/tests/fixtures/production-financial-totp-lockout-manifest-2026-10-30.json';
const LOCKOUT_MANIFEST = JSON.parse(fs.readFileSync(path.join(ROOT, LOCKOUT_REL), 'utf8'));
// The lockout REPLACEs record their applied bytes live (production run 41156679208 for checkalt-register.mjs,
// 2026-10-31): every apply replay starts from the pre-apply live bytes (the planning manifest's live_sha256).
const LOCKOUT_APPLIED_REL = 'aws/tests/fixtures/production-financial-totp-lockout-applied-manifest-2026-10-31.json';
const withSql132 = (plan) => { plan.sql_prerequisites[SQL132_FILE] = { verified_live: true, evidence: 'test' }; return plan; };
// Finding 8 (first financial authenticator enrollment needs a fresh email code): auth-financial-totp.mjs pends a
// REPLACE from the applied lockout bytes; every apply replay of it starts from those bytes (the planning
// manifest's live_sha256, the committed row's expected_live_sha256).
const ENROLL_EMAIL_REL = 'aws/tests/fixtures/production-financial-totp-enroll-email-code-manifest-2026-10-31.json';
const ENROLL_EMAIL_MANIFEST = JSON.parse(fs.readFileSync(path.join(ROOT, ENROLL_EMAIL_REL), 'utf8'));
const TOTP_PRE = ENROLL_EMAIL_MANIFEST.members['auth-financial-totp.mjs'].live_sha256;
// The finding 8 bytes: the fourth production rebuild (apply run 41469896446, VERIFIED 2026-11-02) put them live, and
// the login MFA REPLACE (2026-11-06, planning only) starts from them.
const FINDING8_BYTES = ENROLL_EMAIL_MANIFEST.members['auth-financial-totp.mjs'].accepted_sha256;
const totpPre = (plan) => { plan.members['auth-financial-totp.mjs'].expected_live_sha256 = TOTP_PRE; return withSql132(plan); };
// checkalt-register.mjs records its applied finding 13 bytes live (production run 41047251544, 2026-10-30):
// every apply replay of it starts from the pre-apply live bytes (8f06c079, the planning manifest's
// live_sha256).
const REGISTER_PRE = LOCKOUT_MANIFEST.members['providers/production/checkalt-register.mjs'].live_sha256;
const registerPre = (plan) => { plan.members['providers/production/checkalt-register.mjs'].expected_live_sha256 = REGISTER_PRE; return withSql132(plan); };
// SQL 133 (financial TOTP teammate reset): admin-reset-totp.mjs pends a REPLACE from the live 9e85ae9a bytes (the release 2026-10-17 accepted
// bytes; the committed plan records SQL 133 verified live (the SQL 133 record change, from its 2026-10-31 production
// apply), and a replay of its apply still runs on a plan copy that states it, as PLAN_SQL98_LIVE does for SQL 98.
const SQL133_FILE = 'aws/workflows/sql/133_financial_totp_admin_reset_enrollment.sql';
const ADMIN_RESET_REL = 'aws/tests/fixtures/production-financial-totp-admin-reset-manifest-2026-10-30.json';
const ADMIN_RESET_MANIFEST = JSON.parse(fs.readFileSync(path.join(ROOT, ADMIN_RESET_REL), 'utf8'));
const withSql133 = (plan) => { plan.sql_prerequisites[SQL133_FILE] = { verified_live: true, evidence: 'test' }; return plan; };
// admin-reset-totp.mjs records its applied teammate reset bytes live (production run 41189659812, 2026-10-31):
// every apply replay of it starts from the pre-apply live bytes (9e85ae9a, the planning manifest's live_sha256).
const ADMIN_RESET_APPLIED_REL = 'aws/tests/fixtures/production-financial-totp-admin-reset-applied-manifest-2026-10-31.json';
const ADMIN_RESET_PRE = ADMIN_RESET_MANIFEST.members['admin-reset-totp.mjs'].live_sha256;
const adminResetPre = (plan) => { plan.members['admin-reset-totp.mjs'].expected_live_sha256 = ADMIN_RESET_PRE; return withSql133(plan); };
// Teammate reset savepoint (2026-11-05): admin-reset-totp.mjs REPLACEs the 2026-10-31 applied bytes, planning only
// (its own test). Those applied bytes are the savepoint manifest's live_sha256, no longer main's, and the row names it.
const TOTP_SAVEPOINT_REL = 'aws/tests/fixtures/production-totp-reset-savepoint-manifest-2026-11-05.json';
const TOTP_SAVEPOINT = JSON.parse(fs.readFileSync(path.join(ROOT, TOTP_SAVEPOINT_REL), 'utf8'));
// Applied 2026-11-05 (production run 42058117752): the row expects main's bytes and names this record.
const TOTP_SAVEPOINT_APPLIED_REL = 'aws/tests/fixtures/production-totp-reset-savepoint-applied-manifest-2026-11-05.json';
// The Moov webhook body confirmation REPLACEs record their applied bytes live (production runs 41219106461 for
// providers/webhooks.mjs and 41223513762 for tenant-collection-v2-settlement.mjs, 2026-10-31): every apply replay
// starts from the pre-apply live bytes (the planning manifest's live_sha256).
const MOOV_WEBHOOK_BODY_AUTH_MANIFEST = JSON.parse(fs.readFileSync(path.join(ROOT, 'aws/tests/fixtures/production-moov-webhook-body-auth-manifest-2026-10-31.json'), 'utf8'));
const MOOV_WEBHOOK_PRE = Object.freeze(Object.fromEntries(['providers/webhooks.mjs', 'tenant-collection-v2-settlement.mjs']
  .map((name) => [name, MOOV_WEBHOOK_BODY_AUTH_MANIFEST.members[name].live_sha256])));
// Moov webhook receipt key (owner 2026-11-07): REPLACE providers/webhooks.mjs from the bytes production run
// 41219106461 applied (the body confirmation record).
const MOOV_WEBHOOK_RECEIPT_KEY_REL = 'aws/tests/fixtures/production-moov-webhook-receipt-key-manifest-2026-11-07.json';
// Applied 2026-11-07 (production run 42330359623, VERIFIED): the row expects main's bytes and names this record.
const MOOV_WEBHOOK_RECEIPT_KEY_APPLIED_REL = 'aws/tests/fixtures/production-moov-webhook-receipt-key-applied-manifest-2026-11-07.json';
const MOOV_WEBHOOK_RECEIPT_KEY_PRE = JSON.parse(fs.readFileSync(path.join(ROOT, 'aws/tests/fixtures/production-moov-webhook-body-auth-applied-manifest-2026-10-31.json'), 'utf8')).members['providers/webhooks.mjs'].accepted_sha256;
const moovWebhookPre = (plan) => { for (const [name, pre] of Object.entries(MOOV_WEBHOOK_PRE)) plan.members[name].expected_live_sha256 = pre; return plan; };
// Moov status catch-up (2026-11-07): planning manifest; the scheduled.mjs REPLACE was applied 2026-11-07 (production
// run 42370751130, VERIFIED) and its row names the catch-up applied record (the catch-up test checks it).
const MOOV_STATUS_CATCH_UP_REL = 'aws/tests/fixtures/production-moov-status-catch-up-manifest-2026-11-07.json';
// Moov status catch-up update fix (SQL 146, owner 2026-11-07 "build the catch-up update fix"): the catch-up row moved on
// from the ADD production run 42370581114 applied (its applied record) to a REPLACE of main's bytes, held for SQL 146 (its
// own test below). The catch-up manifests keep what they recorded.
const CATCH_UP_MEMBER = 'providers/moov-status-catch-up.mjs';
const CATCH_UP_UPDATE_FIX_REL = 'aws/tests/fixtures/production-moov-status-catch-up-update-fix-manifest-2026-11-07.json';
// Applied 2026-11-07 (production run 42412965676, VERIFIED): the row expects main's bytes and names this record.
const CATCH_UP_UPDATE_FIX_APPLIED_REL = 'aws/tests/fixtures/production-moov-status-catch-up-update-fix-applied-manifest-2026-11-07.json';
const CATCH_UP_APPLIED_REL = 'aws/tests/fixtures/production-moov-status-catch-up-applied-manifest-2026-11-07.json';
const CATCH_UP_APPLIED_BYTES = JSON.parse(fs.readFileSync(path.join(ROOT, CATCH_UP_APPLIED_REL), 'utf8')).members[CATCH_UP_MEMBER].accepted_sha256;
const SQL146_FILE = 'aws/workflows/sql/146_moov_status_catch_up_writes.sql';
// The plan as it stood before the update fix: the catch-up row the ADD (replayed with main's bytes, as other replays are).
const catchUpAddPre = (plan) => {
  plan.members[CATCH_UP_MEMBER] = {
    operation: 'add', accepted_sha256: sha(`aws/functions/api/${CATCH_UP_MEMBER}`), expected_live_sha256: null, sql_before: null, manifest: MOOV_STATUS_CATCH_UP_REL,
  };
  return plan;
};
// Pay to the order of tenant name (owner 2026-11-09): the planning manifest; applied 2026-11-09 (production run
// 42698388215, VERIFIED): the row expects main's bytes and names the applied record.
const ENDORSEMENT_MEMBER = 'endorsement-composite.mjs';
const ENDORSEMENT_PAY_TO_ORDER_REL = 'aws/tests/fixtures/production-endorsement-pay-to-order-tenant-name-manifest-2026-11-09.json';
const ENDORSEMENT_PAY_TO_ORDER_APPLIED_REL = 'aws/tests/fixtures/production-endorsement-pay-to-order-tenant-name-applied-manifest-2026-11-09.json';
// Public demo request (#1635, owner 2026-11-05): ADD public-demo-request.mjs and REPLACE app-services.mjs e63cfe2d ->
// 1cb62ccc, applied 2026-11-05 (production runs 42104477391 and 42105010522, VERIFIED) and recorded 2026-11-10, after
// the read-only production inspect run 42849448973 stopped on the live router bytes (SOURCE_RECONCILIATION_REQUIRED).
// The external disbursement router REPLACE (#1729) now starts from those applied bytes, restated in its reconciled
// planning manifest.
const PUBLIC_DEMO_REQUEST_APPLIED_REL = 'aws/tests/fixtures/production-public-demo-request-applied-manifest-2026-11-05.json';
const EXTERNAL_DISBURSEMENT_ROUTER_REL = 'aws/tests/fixtures/production-external-disbursement-router-reconciled-manifest-2026-11-10.json';
const DEMO_REQUEST_ROUTER_BYTES = JSON.parse(fs.readFileSync(path.join(ROOT, PUBLIC_DEMO_REQUEST_APPLIED_REL), 'utf8')).members['app-services.mjs'].accepted_sha256;
// External disbursement record (#1729, owner 2026-11-10): ADD external-disbursement.mjs, then REPLACE app-services.mjs
// 1cb62ccc -> 8b91a644, applied 2026-11-10 (production runs 42878793968 and 42879179121, VERIFIED): the router row
// expects the applied bytes and names the applied record; the ADD row keeps its planning manifest. Replays of the plan
// as it stood before the apply start from the reconciled router pre-state (the applied demo request bytes).
const EXTERNAL_DISBURSEMENT_APPLIED_REL = 'aws/tests/fixtures/production-external-disbursement-applied-manifest-2026-11-10.json';
const EXTERNAL_DISBURSEMENT_ROUTER_BYTES = JSON.parse(fs.readFileSync(path.join(ROOT, EXTERNAL_DISBURSEMENT_APPLIED_REL), 'utf8')).members['app-services.mjs'].accepted_sha256;
const externalDisbursementPre = (plan) => {
  plan.members['app-services.mjs'] = { ...plan.members['app-services.mjs'], expected_live_sha256: DEMO_REQUEST_ROUTER_BYTES, manifest: EXTERNAL_DISBURSEMENT_ROUTER_REL };
  return plan;
};
// The fee pull savepoint REPLACEs (production runs 42302929689, 42303279340, 2026-11-06), the incoming transfers
// data.mjs REPLACE (production run 42323230515, 2026-11-07), the Moov webhook receipt key providers/webhooks.mjs
// REPLACE (production run 42330359623, 2026-11-07), the Moov status catch-up scheduled.mjs REPLACE (production run
// 42370751130, 2026-11-07), the catch-up update fix providers/moov-status-catch-up.mjs REPLACE (production run
// 42412965676, 2026-11-07), the pay to the order of tenant name endorsement-composite.mjs REPLACE (production run
// 42698388215, 2026-11-09) and the DB validator SQL 152 db-readonly-validate.mjs REPLACE (production run 43034879124,
// 2026-11-11) record their applied bytes live: replays of the plan as it stood before them start from the
// pre-apply live bytes (each planning manifest's live_sha256), naming that manifest.
const RECORDED_2026_11_PRE = Object.freeze(Object.fromEntries([
  ...FEE_PULL_SAVEPOINTS_MEMBERS.map((name) => [name, FEE_PULL_SAVEPOINTS_REL]),
  ['data.mjs', INCOMING_TRANSFERS_API_REL],
  ['providers/webhooks.mjs', MOOV_WEBHOOK_RECEIPT_KEY_REL],
  ['scheduled.mjs', MOOV_STATUS_CATCH_UP_REL],
  [CATCH_UP_MEMBER, CATCH_UP_UPDATE_FIX_REL],
  [ENDORSEMENT_MEMBER, ENDORSEMENT_PAY_TO_ORDER_REL],
  ['db-readonly-validate.mjs', VALIDATOR_SQL152_REL],
].map(([name, rel]) => [name, { expected_live_sha256: JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8')).members[name].live_sha256, manifest: rel }])));
const recorded2026_11Pre = (plan) => {
  for (const [name, pre] of Object.entries(RECORDED_2026_11_PRE)) plan.members[name] = { ...plan.members[name], ...pre };
  return plan;
};
const SQL121_FILE = 'aws/workflows/sql/121_cash_jobs_production_grants.sql';
const WORKFLOW_PRE_PLAN = (() => {
  const plan = structuredClone(PLAN);
  plan.members['workflow.mjs'].expected_live_sha256 = WORKFLOW_PRE;
  plan.sql_prerequisites[SQL121_FILE] = { ...plan.sql_prerequisites[SQL121_FILE], verified_live: true, evidence: 'test' };
  return plan;
})();

function applyDeps(member, liveOpts = {}) {
  if (member === 'providers.mjs' && liveOpts.sha256 === undefined) liveOpts = { ...liveOpts, sha256: PROVIDERS_PRE };
  if (member === 'workflow.mjs' && liveOpts.plan === undefined) liveOpts = { ...liveOpts, plan: WORKFLOW_PRE_PLAN };
  if (Object.hasOwn(MORTGAGE_DESK_PRE, member) && liveOpts.plan === undefined) liveOpts = { ...liveOpts, plan: mortgageDeskPre(structuredClone(PLAN)) };
  if (member === 'auth-financial-totp.mjs' && liveOpts.plan === undefined) liveOpts = { ...liveOpts, plan: totpPre(structuredClone(PLAN)) };
  if (member === 'providers/production/checkalt-register.mjs' && liveOpts.plan === undefined) liveOpts = { ...liveOpts, plan: registerPre(structuredClone(PLAN)) };
  if (member === 'admin-reset-totp.mjs' && liveOpts.plan === undefined) liveOpts = { ...liveOpts, plan: adminResetPre(structuredClone(PLAN)) };
  if (Object.hasOwn(MOOV_WEBHOOK_PRE, member) && liveOpts.plan === undefined) liveOpts = { ...liveOpts, plan: moovWebhookPre(structuredClone(PLAN)) };
  if (Object.hasOwn(RECORD_2026_11_11, member) && liveOpts.plan === undefined) liveOpts = { ...liveOpts, plan: recorded2026_11Pre(record1111Pre(structuredClone(PLAN))) };
  if (Object.hasOwn(RECORDED_2026_11_PRE, member) && liveOpts.plan === undefined) liveOpts = { ...liveOpts, plan: recorded2026_11Pre(structuredClone(PLAN)) };
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'prod-overlay-'));
  fs.mkdirSync(path.join(root, 'ops/deployment-guard'), { recursive: true });
  fs.mkdirSync(path.join(root, 'aws/functions/api'), { recursive: true });
  fs.copyFileSync(path.join(ROOT, 'ops/deployment-guard/production-api-overlay-plan.json'), path.join(root, 'ops/deployment-guard/production-api-overlay-plan.json'));
  for (const name of PLAN.order) {
    fs.mkdirSync(path.dirname(path.join(root, 'aws/functions/api', name)), { recursive: true });
    fs.copyFileSync(path.join(ROOT, 'aws/functions/api', name), path.join(root, 'aws/functions/api', name));
  }
  const calls = {};
  return {
    calls,
    deps: {
      root,
      inspectLive: liveFor(member, liveOpts),
      ...(liveOpts.plan ? { plan: liveOpts.plan } : {}),
      acquireLease: (_root, input) => { calls.lease = input; return { ok: true, details: { lease: { id: 'lease-1', ...input } } }; },
      issueReceipt: (_root, input) => { calls.receipt = input; return { ok: true, details: { file: path.join(root, 'receipt.json') } }; },
    },
  };
}

// providers.mjs (and workflow-rpc.mjs) wait for SQL 98 (the deposits gate fails closed without it; fee
// collection test below). Tests about member order and links run them with SQL 98 recorded live.
const SQL98_FILE = 'aws/workflows/sql/98_tenant_fee_collection.sql';
// Second mortgagee (owner 2026-11-10): workflow-rpc.mjs REPLACEs the Loss Draft escrow close applied bytes, held on
// SQL 148 (recorded live 2026-11-10); production run 42912070859 applied it (its own test, at the end). Until then its row was held on SQL 98 (live).
const SECOND_MORTGAGEE_REL = 'aws/tests/fixtures/production-second-mortgagee-link-manifest-2026-11-10.json';
const SECOND_MORTGAGEE = JSON.parse(fs.readFileSync(path.join(ROOT, SECOND_MORTGAGEE_REL), 'utf8'));
const SQL148_FILE = 'aws/workflows/sql/148_second_mortgagee_link.sql';
/** A row's hold now: SQL 148 for a member the second mortgagee plan moved on, else the hold it had. */
const holdNow = (member, was) => (SECOND_MORTGAGEE.members[member] ? SQL148_FILE : was);
/** The bytes the Loss Draft escrow close applied (2026-10-31): main's, until the second mortgagee plan moved them on. */
// (Main's bytes as they stood before the vendor payments API plan, 2026-11-13: vendorApiApplied.)
const escrowApplied = (member) => SECOND_MORTGAGEE.members[member]?.live_sha256 ?? vendorApiApplied(member);
// Usage fees (owner 2026-11-10): tenant-fee-invoice-email.mjs and tenant-billing-engine.mjs REPLACE their live bytes,
// held on SQL 152 (recorded live 2026-11-11, the SQL 152 record change), planning only (its own test, at the end).
const USAGE_FEES_REL = 'aws/tests/fixtures/production-usage-fees-manifest-2026-11-10.json';
const USAGE_FEES = JSON.parse(fs.readFileSync(path.join(ROOT, USAGE_FEES_REL), 'utf8'));
const SQL152_FILE = 'aws/workflows/sql/152_invoice_and_failed_deposit_fees.sql';
// Starter Package (owner 2026-11-10): tenant-billing-engine.mjs (superseding the usage fees plan's unapplied bytes) and
// tenant-billing-handlers.mjs REPLACE their live bytes, held on SQL 151 (not live), planning only (its own test, at the end).
const STARTER_PACKAGE_REL = 'aws/tests/fixtures/production-starter-package-manifest-2026-11-10.json';
const STARTER_PACKAGE = JSON.parse(fs.readFileSync(path.join(ROOT, STARTER_PACKAGE_REL), 'utf8'));
// (SQL 154 since 2026-11-11: it replaces SQL 151, never applied, which gave checksops no EXECUTE on aws_starter_package_checks_used.)
const SQL154_FILE = 'aws/workflows/sql/154_tenant_starter_package.sql';
// Second mortgage company fee (owner 2026-11-11, "it should be an additional $5 if 2 mortgage companies are on check",
// then "Merge it"): tenant-billing-engine.mjs (combining the Starter Package's unapplied bytes) and
// tenant-fee-invoice-email.mjs (combining the usage fees plan's unapplied bytes) REPLACE their live bytes with the $5,
// holds unchanged (SQL 151, SQL 152), planning only (its own test, at the end).
const SECOND_MORTGAGEE_FEE_REL = 'aws/tests/fixtures/production-second-mortgagee-fee-manifest-2026-11-11.json';
const SECOND_MORTGAGEE_FEE = JSON.parse(fs.readFileSync(path.join(ROOT, SECOND_MORTGAGEE_FEE_REL), 'utf8'));
const SECOND_MORTGAGEE_FEE_HOLDS = Object.freeze({ 'tenant-billing-engine.mjs': SQL154_FILE, 'tenant-fee-invoice-email.mjs': SQL152_FILE });
/** The pending plan that holds a member now (planning only): the 2nd mortgagee fee's, else SQL 151's, else SQL 152's, else null. */
const laterPlan = (member) => {
  if (SECOND_MORTGAGEE_FEE.members[member]) return { rel: SECOND_MORTGAGEE_FEE_REL, entry: SECOND_MORTGAGEE_FEE.members[member], sql: SECOND_MORTGAGEE_FEE_HOLDS[member] };
  if (STARTER_PACKAGE.members[member]) return { rel: STARTER_PACKAGE_REL, entry: STARTER_PACKAGE.members[member], sql: SQL154_FILE };
  if (USAGE_FEES.members[member]) return { rel: USAGE_FEES_REL, entry: USAGE_FEES.members[member], sql: SQL152_FILE };
  return null;
};
// Transfer to bank to the settlement bank (owner 2026-11-15, "build the transfer-to-bank fix"; "The default bank should be the
// settlement bank that each tenant sets up"): providers/production/moov-wallet-withdraw.mjs (its row moves from the 2026-11-13
// ADD, put live by the seventh production rebuild, to a REPLACE) REPLACEs those bytes, no hold, planning only; its own test is
// at the end. It is the latest plan: settlementApplied is a member's bytes before it (its live_sha256 for the member it moved
// on, else main's), and settlementPre restates the row as it stood before it (the ADD on the transfer to bank manifest). The
// desk set monitoring restatement below, and so every older one, starts from these.
const SETTLEMENT_REL = 'aws/tests/fixtures/production-transfer-to-bank-settlement-api-manifest-2026-11-15.json';
const SETTLEMENT = JSON.parse(fs.readFileSync(path.join(ROOT, SETTLEMENT_REL), 'utf8'));
const SETTLEMENT_PREVIOUS_ROWS = Object.freeze({
  'providers/production/moov-wallet-withdraw.mjs': Object.freeze({
    operation: 'add', expected_live_sha256: null, sql_before: null,
    manifest: 'aws/tests/fixtures/production-wallet-transfer-to-bank-manifest-2026-11-13.json',
  }),
});
/** The local imports the settlement change added to a member (none before it): the tile's own selection function. */
const SETTLEMENT_ADDED_IMPORTS = Object.freeze({ 'providers/production/moov-wallet-withdraw.mjs': Object.freeze(['providers/parity/sweep-read.mjs']) });
// DB validator SQL 168 triggers (2026-11-16, owner "fix the staging validator"; planning only): db-readonly-validate.mjs
// REPLACEs the SQL 155 validator applied bytes (096aae7a, live since production run 43101262577) with main's (the named
// 192-set), held on SQL 168, applied in staging and not yet in production. It is the newest plan for that member:
// validatorSql168Applied gives the member's bytes before it (the SQL 155 applied bytes for the validator, else main's) and
// validatorSql168Pre restates its row as it stood before it, under every older restatement (settlementPre, settlementApplied).
const VALIDATOR_SQL168_REL = 'aws/tests/fixtures/production-db-validator-sql168-trigger-manifest-2026-11-16.json';
const VALIDATOR_SQL168 = JSON.parse(fs.readFileSync(path.join(ROOT, VALIDATOR_SQL168_REL), 'utf8'));
const VALIDATOR_SQL155_APPLIED_REL = 'aws/tests/fixtures/production-db-validator-sql155-trigger-applied-manifest-2026-11-11.json';
const VALIDATOR_SQL155_APPLIED = '096aae7abfc96b72635c01ea8dcbf2c5898d18820b1d0b876e82863d154c84d7';
const SQL168_FILE = 'aws/workflows/sql/168_mortgage_desk_same_agent_new_check.sql';
const validatorSql168Applied = (member) => {
  const onMain = sha(`aws/functions/api/${member}`);
  const entry = VALIDATOR_SQL168.members[member];
  if (!entry) return onMain;
  // Main has moved on to the SQL 176 validator plan's bytes (2026-12-03): the SQL 168 plan's accepted bytes are that plan's live bytes.
  assert.equal(entry.accepted_sha256, validatorSql176Applied(member), 'the SQL 168 validator plan\'s accepted bytes are the SQL 176 plan\'s live bytes');
  assert.equal(entry.live_sha256, VALIDATOR_SQL155_APPLIED);
  return entry.live_sha256;
};
const validatorSql168Pre = (plan) => {
  for (const [name, entry] of Object.entries(VALIDATOR_SQL168.members)) {
    plan.members[name] = {
      operation: 'replace', accepted_sha256: entry.live_sha256, expected_live_sha256: entry.live_sha256,
      sql_before: SQL154_FILE, manifest: entry.previous_manifest,
    };
  }
  return plan;
};
// Applied 2026-11-16 (production run 43966510078, VERIFIED by re-inspect run 43966782927): the row expects main's bytes and
// names the applied record, which chains to the planning manifest (it keeps the pre-apply state). validatorSql168RecordPre
// restates the plan as it stood before that apply (expected_live back to the SQL 155 applied bytes, manifest back to the
// planning manifest).
const VALIDATOR_SQL168_APPLIED_REL = 'aws/tests/fixtures/production-db-validator-sql168-trigger-applied-manifest-2026-11-16.json';
const validatorSql168RecordPre = (plan) => {
  for (const [name, entry] of Object.entries(VALIDATOR_SQL168.members)) {
    plan.members[name] = { ...plan.members[name], expected_live_sha256: entry.live_sha256, manifest: VALIDATOR_SQL168_REL };
  }
  return plan;
};
/** A replay of an older plan for the validator: main's bytes (the SQL 168 plan's) stand in for the applied ones. */
const validatorMainStandsIn = (plan0) => {
  const plan = structuredClone(plan0);
  for (const name of Object.keys(VALIDATOR_SQL168.members)) plan.members[name] = { ...plan.members[name], accepted_sha256: sha(`aws/functions/api/${name}`) };
  return plan;
};
// DB validator SQL 176 triggers (2026-12-03, owner "Yes step 1"; planning only): db-readonly-validate.mjs REPLACEs the SQL 168
// validator applied bytes (bdb818b5, live since production run 43966510078) with main's (the named 197-set), held on SQL 176,
// recorded live in production (#2160) and staging. It is the newest plan for that member: validatorSql176Applied gives the
// member's bytes before it (the SQL 168 applied bytes for the validator, else main's) and validatorSql176Pre restates its row as
// it stood before it (the SQL 168 applied record's row).
const VALIDATOR_SQL176_REL = 'aws/tests/fixtures/production-db-validator-sql176-trigger-manifest-2026-12-03.json';
const VALIDATOR_SQL176 = JSON.parse(fs.readFileSync(path.join(ROOT, VALIDATOR_SQL176_REL), 'utf8'));
const SQL176_FILE = 'aws/workflows/sql/176_push_notification_outbox.sql';
function validatorSql176Applied(member) {
  const onMain = sha(`aws/functions/api/${member}`);
  const entry = VALIDATOR_SQL176.members[member];
  if (!entry) return onMain;
  assert.equal(entry.accepted_sha256, onMain, 'main\'s db-readonly-validate.mjs is the SQL 176 validator plan\'s accepted bytes');
  return entry.live_sha256;
}
const validatorSql176Pre = (plan) => {
  for (const [name, entry] of Object.entries(VALIDATOR_SQL176.members)) {
    plan.members[name] = {
      operation: 'replace', accepted_sha256: entry.live_sha256, expected_live_sha256: entry.live_sha256,
      sql_before: SQL168_FILE, manifest: entry.previous_manifest,
    };
  }
  return plan;
};
// Applied 2026-12-03 (production run 47201100245, VERIFIED by its verify step): the row expects main's bytes and names the applied
// record, which chains to the planning manifest (it keeps the pre-apply state). validatorSql176RecordPre restates the plan as it
// stood before that apply (expected_live back to the SQL 168 applied bytes, manifest back to the planning manifest).
const VALIDATOR_SQL176_APPLIED_REL = 'aws/tests/fixtures/production-db-validator-sql176-trigger-applied-manifest-2026-12-03.json';
const validatorSql176RecordPre = (plan) => {
  for (const [name, entry] of Object.entries(VALIDATOR_SQL176.members)) {
    plan.members[name] = { ...plan.members[name], expected_live_sha256: entry.live_sha256, manifest: VALIDATOR_SQL176_REL };
  }
  return plan;
};
const settlementApplied = (member) => SETTLEMENT.members[member]?.live_sha256 ?? validatorSql168Applied(member);
// Applied 2026-11-15 (production run 43707362722, VERIFIED by re-inspect run 43707456129): the row expects main's bytes and
// names the applied record, which chains to the planning manifest (it keeps the pre-apply state). settlementRecordPre
// restates the plan as it stood before that apply (expected_live back to the planning live bytes, manifest back to the
// planning manifest); settlementPre, which rewrites the row whole, needs nothing first.
const SETTLEMENT_APPLIED_REL = 'aws/tests/fixtures/production-transfer-to-bank-settlement-api-applied-manifest-2026-11-15.json';
const settlementRecordPre = (plan) => {
  for (const [name, entry] of Object.entries(SETTLEMENT.members)) {
    plan.members[name] = { ...plan.members[name], expected_live_sha256: entry.live_sha256, manifest: SETTLEMENT_REL };
  }
  return plan;
};
const settlementPre = (plan0) => {
  const plan = validatorSql168Pre(plan0);
  for (const [name, entry] of Object.entries(SETTLEMENT.members)) {
    const previous = SETTLEMENT_PREVIOUS_ROWS[name];
    plan.members[name] = {
      operation: previous.operation,
      accepted_sha256: entry.live_sha256,
      expected_live_sha256: previous.expected_live_sha256,
      sql_before: previous.sql_before,
      manifest: previous.manifest,
    };
  }
  return plan;
};
// Mortgage Desk set monitoring API (owner 2026-11-14, "Mortgage agent needs to be able to change the claim from monitor to not
// monitored, so the tenants see that type of update"; SQL 166): mortgage-desk-return.mjs (its row moves from the SQL 122 ADD,
// applied 2026-10-28, to a REPLACE) and workflow-rpc.mjs (from its vendor payments applied bytes) REPLACE their applied bytes,
// both held on SQL 166, planning only; its own test is at the end. It is the latest plan: deskMonitoringApplied is a member's
// bytes before it (its live_sha256 for a member it moved on, else main's), and deskMonitoringPre restates each row as it stood
// before it (DESK_MONITORING_PREVIOUS_ROWS: the ADD row on its planning manifest, the REPLACE row on its applied record). The
// no additional-check charge restatement below, and so every older one, starts from these.
const DESK_MONITORING_REL = 'aws/tests/fixtures/production-desk-set-monitoring-api-manifest-2026-11-14.json';
const DESK_MONITORING = JSON.parse(fs.readFileSync(path.join(ROOT, DESK_MONITORING_REL), 'utf8'));
const SQL166_FILE = 'aws/workflows/sql/166_mortgage_desk_set_monitoring.sql';
const DESK_MONITORING_PREVIOUS_ROWS = Object.freeze({
  'mortgage-desk-return.mjs': Object.freeze({
    operation: 'add', expected_live_sha256: null, sql_before: 'aws/workflows/sql/122_mortgage_desk_return_to_tenant.sql',
    manifest: 'aws/tests/fixtures/production-mortgage-desk-return-manifest-2026-10-27.json',
  }),
  // workflow-rpc.mjs moved on from the Claim Ledger relink row (#1911, held on SQL 167, its planning bytes accepted).
  'workflow-rpc.mjs': Object.freeze({
    operation: 'replace', sql_before: 'aws/workflows/sql/167_claim_ledger_relink_check.sql',
    manifest: 'aws/tests/fixtures/production-claim-ledger-relink-api-manifest-2026-11-14.json', accepted_from_manifest: true,
  }),
});
// A previous row's accepted bytes: its own manifest's for a planning row that moved on, else the applied bytes.
const deskMonitoringPreviousAccepted = (name) => (DESK_MONITORING_PREVIOUS_ROWS[name]?.accepted_from_manifest
  ? JSON.parse(fs.readFileSync(path.join(ROOT, DESK_MONITORING_PREVIOUS_ROWS[name].manifest), 'utf8')).members[name].accepted_sha256
  : DESK_MONITORING.members[name]?.live_sha256);
// (Read with the transfer to bank settlement plan, which came later, undone: settlementApplied, settlementPre.)
const deskMonitoringApplied = (member) => deskMonitoringPreviousAccepted(member) ?? settlementApplied(member);
// Applied 2026-11-14 in plan order (production runs 43645016323 and 43645128104, each VERIFIED): both rows expect main's bytes
// and name the applied record, which chains to the planning manifest above (it keeps the pre-apply state). deskRecordPre
// restates the plan as it stood before those applies (expected_live back to the planning live bytes, manifest back to the
// planning manifest); deskMonitoringPre, which rewrites both rows whole, needs nothing first.
const DESK_RELINK_APPLIED_REL = 'aws/tests/fixtures/production-desk-monitoring-relink-api-applied-manifest-2026-11-14.json';
const deskRecordPre = (plan) => {
  for (const [name, entry] of Object.entries(DESK_MONITORING.members)) {
    plan.members[name] = { ...plan.members[name], expected_live_sha256: entry.live_sha256, manifest: DESK_MONITORING_REL };
  }
  return plan;
};
const deskMonitoringPre = (plan0) => {
  const plan = settlementPre(plan0);
  for (const [name, entry] of Object.entries(DESK_MONITORING.members)) {
    const previous = DESK_MONITORING_PREVIOUS_ROWS[name];
    plan.members[name] = {
      operation: previous.operation,
      accepted_sha256: deskMonitoringPreviousAccepted(name),
      expected_live_sha256: 'expected_live_sha256' in previous ? previous.expected_live_sha256 : entry.live_sha256,
      sql_before: previous.sql_before,
      manifest: previous.manifest,
    };
  }
  delete plan.sql_prerequisites[SQL166_FILE];
  return plan;
};
// No additional-check charge in the API (owner 2026-11-12, "There will be no more $5 charge ... do not allow that charge to
// occur"; SQL 160 live): tenant-billing-engine.mjs REPLACEs the bytes its row records live (the second mortgagee fee billing
// engine applied record), keeping its SQL 154 hold, planning only; its own test is at the end. noAdditionalApplied is a member's
// bytes before that plan: its live_sha256 for a member it moved on, else main's. noAdditionalPre restates the plan as it stood
// before it (the row back on its applied record: accepted and expected live, the previous manifest named); the history checks
// below (and the vendor payments API restatement, which came earlier) read the row through it.
// Claim Ledger relink API (owner 2026-11-14, "Need to be able to change/correct claim number once edited for ledger to link
// to existing claim"; SQL 167): workflow-rpc.mjs REPLACEs the bytes its row records live (the vendor payments API applied
// record, still live after the eighth production rebuild), held on SQL 167, planning only; its own test is at the end.
// relinkApplied is a member's bytes before that plan: its live_sha256 for a member it moved on, else main's. relinkPre restates
// the plan as it stood before it (the row back on its applied record: accepted and expected live, the SQL 165 hold and the
// previous manifest named); the no additional-check restatement below, and through it every older one, reads the row through it.
const RELINK_API_REL = 'aws/tests/fixtures/production-claim-ledger-relink-api-manifest-2026-11-14.json';
const RELINK_API = JSON.parse(fs.readFileSync(path.join(ROOT, RELINK_API_REL), 'utf8'));
const SQL167_FILE = 'aws/workflows/sql/167_claim_ledger_relink_check.sql';
const RELINK_API_PREVIOUS_HOLDS = Object.freeze({ 'workflow-rpc.mjs': 'aws/workflows/sql/165_vendor_payee_lookup_and_payroll_vendor.sql' });
const relinkApplied = (member) => RELINK_API.members[member]?.live_sha256 ?? deskMonitoringApplied(member);
// (Read with the desk set monitoring plan, which came later and moved workflow-rpc.mjs on from this row, undone first.)
const relinkPre = (plan0) => {
  const plan = deskMonitoringPre(plan0);
  for (const [name, entry] of Object.entries(RELINK_API.members)) {
    plan.members[name] = {
      ...plan.members[name], accepted_sha256: entry.live_sha256, expected_live_sha256: entry.live_sha256,
      sql_before: RELINK_API_PREVIOUS_HOLDS[name], manifest: entry.previous_manifest,
    };
  }
  delete plan.sql_prerequisites[SQL167_FILE];
  return plan;
};
const NO_ADDITIONAL_REL = 'aws/tests/fixtures/production-no-additional-check-api-manifest-2026-11-14.json';
const NO_ADDITIONAL = JSON.parse(fs.readFileSync(path.join(ROOT, NO_ADDITIONAL_REL), 'utf8'));
// (Read with the Claim Ledger relink plan, which came later, also undone: relinkApplied, relinkPre.)
const noAdditionalApplied = (member) => NO_ADDITIONAL.members[member]?.live_sha256 ?? relinkApplied(member);
const noAdditionalPre = (plan0) => {
  const plan = relinkPre(plan0);
  for (const [name, entry] of Object.entries(NO_ADDITIONAL.members)) {
    plan.members[name] = { ...plan.members[name], accepted_sha256: entry.live_sha256, expected_live_sha256: entry.live_sha256, manifest: entry.previous_manifest };
  }
  return plan;
};
// Production record (2026-11-11): tenant-fee-invoice-email.mjs, tenant-billing-engine.mjs, tenant-billing-handlers.mjs
// and db-readonly-validate.mjs were applied (runs 43094320664, 43094857413, 43100747668, 43101262577; VERIFIED): each
// row expects its applied bytes and names its applied record. Replays of the plan as it stood before that record start
// from each planning manifest's live_sha256, naming that manifest (its own test, at the end).
const RECORD_2026_11_11 = Object.freeze({
  'tenant-fee-invoice-email.mjs': Object.freeze({ applied: 'aws/tests/fixtures/production-second-mortgagee-fee-invoice-email-applied-manifest-2026-11-11.json', planned: SECOND_MORTGAGEE_FEE_REL, run: '43094320664' }),
  'tenant-billing-engine.mjs': Object.freeze({ applied: 'aws/tests/fixtures/production-second-mortgagee-fee-billing-engine-applied-manifest-2026-11-11.json', planned: SECOND_MORTGAGEE_FEE_REL, run: '43094857413' }),
  'tenant-billing-handlers.mjs': Object.freeze({ applied: 'aws/tests/fixtures/production-starter-package-billing-handlers-applied-manifest-2026-11-11.json', planned: STARTER_PACKAGE_REL, run: '43100747668' }),
  'db-readonly-validate.mjs': Object.freeze({ applied: 'aws/tests/fixtures/production-db-validator-sql155-trigger-applied-manifest-2026-11-11.json', planned: VALIDATOR_SQL155_REL, run: '43101262577' }),
});
const record1111Pre = (plan) => {
  for (const [name, { planned }] of Object.entries(RECORD_2026_11_11)) {
    const live = JSON.parse(fs.readFileSync(path.join(ROOT, planned), 'utf8')).members[name].live_sha256;
    plan.members[name] = { ...plan.members[name], expected_live_sha256: live, manifest: planned };
  }
  return plan;
};
// (Read with the no additional-check charge plan, which came later, undone.)
const PLAN_1111_PRE = record1111Pre(noAdditionalPre(structuredClone(PLAN)));
/** The bytes live before the pending plans: main's, until one moved the member on. */
const beforeUsageFees = (member) => laterPlan(member)?.entry.live_sha256 ?? sha(`aws/functions/api/${member}`);
/**
 * A plan row as it stood before the usage fees plan moved it on: the row, with its live bytes accepted and expected,
 * its previous manifest named and its previous hold restored (`row` is the row before, as each test states it).
 */
const usageFeesPre = (plan, member, row) => {
  if (USAGE_FEES.members[member]) plan.members[member] = { ...row };
  return plan;
};
// Second mortgagee applied 2026-11-10 (production run 42912070859, VERIFIED): the row expects main's bytes and names the
// second mortgagee applied record, which chains to the planning manifest above (it keeps the pre-apply state). Replays
// of the plan as it stood before the apply start from secondMortgageePre.
const SECOND_MORTGAGEE_APPLIED_REL = 'aws/tests/fixtures/production-second-mortgagee-link-applied-manifest-2026-11-10.json';
const secondMortgageePre = (plan) => {
  for (const member of Object.keys(SECOND_MORTGAGEE.members)) {
    plan.members[member] = { ...plan.members[member], expected_live_sha256: escrowApplied(member), manifest: SECOND_MORTGAGEE_REL };
  }
  return plan;
};
// Deposit after payout (owner 2026-11-11, "Yes, start with step 1"): workflow-rpc.mjs REPLACEs the second mortgagee
// applied bytes again, planning only, hold unchanged (SQL 148, live); its own test is at the end. smApplied is the
// second mortgagee applied bytes: main's, until this plan moved the member on (its live_sha256).
const DEPOSIT_RELEASE_REL = 'aws/tests/fixtures/production-deposit-release-after-payout-manifest-2026-11-11.json';
const DEPOSIT_RELEASE = JSON.parse(fs.readFileSync(path.join(ROOT, DEPOSIT_RELEASE_REL), 'utf8'));
const smApplied = (member) => DEPOSIT_RELEASE.members[member]?.live_sha256 ?? vendorApiApplied(member);
/** The row's manifest after the second mortgagee apply: that applied record, or the deposit-release plan chained to it. */
const DEPOSIT_RELEASE_APPLIED_REL = 'aws/tests/fixtures/production-deposit-release-after-payout-applied-manifest-2026-11-11.json';
// Deposit after payout applied 2026-11-11 (production run 43038036742, VERIFIED): the row expects main's bytes and names
// the applied record, which chains to the planning manifest above (it keeps the pre-apply state). Replays of the plan as
// it stood before that apply start from depositReleasePre.
const smManifest = (member) => (DEPOSIT_RELEASE.members[member] ? DEPOSIT_RELEASE_APPLIED_REL : SECOND_MORTGAGEE_APPLIED_REL);
/** What the row expects live now: main's bytes for a member the deposit-release record applied, else smApplied. */
const smRowLive = (member) => (DEPOSIT_RELEASE.members[member] ? vendorApiApplied(member) : smApplied(member));
const depositReleasePre = (plan) => {
  for (const member of Object.keys(DEPOSIT_RELEASE.members)) {
    plan.members[member] = { ...plan.members[member], expected_live_sha256: smApplied(member), manifest: DEPOSIT_RELEASE_REL };
  }
  return plan;
};
// Mortgage Desk shared-check library (owner 2026-11-11, "Start the API change"): mortgage-desk-esign.mjs REPLACEs its SQL
// 124 applied bytes and storage.mjs its homeowner portal signing applied bytes, both held on SQL 156 (recorded live
// 2026-11-11, #1793), planning only; its own test is at the end. deskLibApplied is a member's bytes before that plan:
// main's, until the plan moved the member on (its live_sha256). The rows name the plan's manifest and hold on SQL 156.
const SHARED_LIBRARY_REL = 'aws/tests/fixtures/production-desk-shared-check-library-manifest-2026-11-11.json';
const SHARED_LIBRARY = JSON.parse(fs.readFileSync(path.join(ROOT, SHARED_LIBRARY_REL), 'utf8'));
const SQL156_FILE = 'aws/workflows/sql/156_mortgage_desk_shared_check_library_documents.sql';
const deskLibApplied = (member) => SHARED_LIBRARY.members[member]?.live_sha256 ?? sha(`aws/functions/api/${member}`);
// Applied 2026-11-12 (production runs 43141364648 and 43141692961, VERIFIED): each row expects main's bytes and names the
// applied record, which chains to the planning manifest above (it keeps the pre-apply state). Replays of the plan as it
// stood before those applies start from sharedLibraryPre.
const SHARED_LIBRARY_APPLIED_REL = 'aws/tests/fixtures/production-desk-shared-check-library-applied-manifest-2026-11-12.json';
// Tenant Management desk view (owner 2026-11-12, "start the Tenant Management API"): mortgage-desk-esign.mjs REPLACEs its
// shared-check library applied bytes again, held on SQL 158 (recorded live 2026-11-12, #1816), planning only; its own test
// is at the end. deskOversightApplied is a member's bytes before that plan: main's, until the plan moved the member on (its
// live_sha256). deskOversightPre restates the plan as it stood before it: the shared-check library applied row.
const DESK_OVERSIGHT_REL = 'aws/tests/fixtures/production-desk-oversight-agent-notes-manifest-2026-11-12.json';
const DESK_OVERSIGHT = JSON.parse(fs.readFileSync(path.join(ROOT, DESK_OVERSIGHT_REL), 'utf8'));
const SQL158_FILE = 'aws/workflows/sql/158_mortgage_desk_oversight_and_agent_notes.sql';
// Applied 2026-11-12 (production run 43263031311, VERIFIED): the row expects main's bytes and names the applied record,
// which chains to the planning manifest above (it keeps the pre-apply state). deskOversightRecordPre restates the plan as it
// stood before that apply.
const DESK_OVERSIGHT_APPLIED_REL = 'aws/tests/fixtures/production-desk-oversight-agent-notes-applied-manifest-2026-11-12.json';
const deskOversightRecordPre = (plan) => {
  for (const member of Object.keys(DESK_OVERSIGHT.members)) {
    plan.members[member] = { ...plan.members[member], expected_live_sha256: DESK_OVERSIGHT.members[member].live_sha256, manifest: DESK_OVERSIGHT_REL };
  }
  return plan;
};
// Mortgage Desk agent check, contact log and homeowner link (owner 2026-11-13, "Start the desk API and website PRs"):
// mortgage-desk-esign.mjs REPLACEs its Tenant Management desk view applied bytes, held on SQL 163 (recorded live 2026-11-13),
// planning only; its own test is at the end. deskCheckLinkApplied is a member's bytes before that plan (its live_sha256);
// deskCheckLinkPre restates the plan as it stood before it: the Tenant Management desk view applied row.
const DESK_CHECK_LINK_REL = 'aws/tests/fixtures/production-desk-check-timeline-link-manifest-2026-11-13.json';
const DESK_CHECK_LINK = JSON.parse(fs.readFileSync(path.join(ROOT, DESK_CHECK_LINK_REL), 'utf8'));
const SQL163_FILE = 'aws/workflows/sql/163_mortgage_desk_check_timeline_homeowner_link.sql';
const deskCheckLinkApplied = (member) => DESK_CHECK_LINK.members[member]?.live_sha256 ?? sha(`aws/functions/api/${member}`);
const deskCheckLinkPre = (plan) => {
  for (const member of Object.keys(DESK_CHECK_LINK.members)) {
    const bytes = deskCheckLinkApplied(member);
    plan.members[member] = { operation: 'replace', accepted_sha256: bytes, expected_live_sha256: bytes, sql_before: SQL158_FILE, manifest: DESK_OVERSIGHT_APPLIED_REL };
  }
  return plan;
};
// Applied 2026-11-13 (production run 43432666872, VERIFIED): the row expects main's bytes and names the applied record, which
// chains to the planning manifest above (it keeps the pre-apply state). deskCheckLinkRecordPre restates the plan as it stood
// before that apply (expected_live back to the recorded live bytes, manifest back to the planning manifest).
const DESK_CHECK_LINK_APPLIED_REL = 'aws/tests/fixtures/production-desk-check-timeline-link-applied-manifest-2026-11-13.json';
const deskCheckLinkRecordPre = (plan) => {
  for (const member of Object.keys(DESK_CHECK_LINK.members)) {
    plan.members[member] = { ...plan.members[member], expected_live_sha256: DESK_CHECK_LINK.members[member].live_sha256, manifest: DESK_CHECK_LINK_REL };
  }
  return plan;
};
// Vendor payments API (owner 2026-11-13, "Start the vendor payments API and screens"): providers/production/moov-send.mjs,
// workflow-rpc.mjs and tenant-billing-handlers.mjs REPLACE the bytes their rows record live (each an applied record), held on
// SQL 165, SQL 165 and (unchanged) SQL 154, all recorded live, planning only; its own test is at the end. vendorApiApplied is a member's
// bytes before that plan: its live_sha256 for a member it moved on, else main's. PLAN_PRE_VENDOR_API restates the plan as it
// stood before it: each of the three rows back on its applied record (accepted and expected live, its previous hold and
// manifest named). The history tests below read those three rows from it.
const VENDOR_API_REL = 'aws/tests/fixtures/production-vendor-payments-api-manifest-2026-11-13.json';
const VENDOR_API = JSON.parse(fs.readFileSync(path.join(ROOT, VENDOR_API_REL), 'utf8'));
const VENDOR_API_HOLDS = Object.freeze({
  'providers/production/moov-send.mjs': 'aws/workflows/sql/165_vendor_payee_lookup_and_payroll_vendor.sql',
  'workflow-rpc.mjs': 'aws/workflows/sql/165_vendor_payee_lookup_and_payroll_vendor.sql',
  'tenant-billing-handlers.mjs': SQL154_FILE,
});
const VENDOR_API_PREVIOUS_HOLDS = Object.freeze({
  'providers/production/moov-send.mjs': null,
  'workflow-rpc.mjs': SQL148_FILE,
  'tenant-billing-handlers.mjs': SQL154_FILE,
});
// (Read with the no additional-check charge plan, which came later, also undone: noAdditionalApplied, noAdditionalPre.)
const vendorApiApplied = (member) => VENDOR_API.members[member]?.live_sha256 ?? noAdditionalApplied(member);
const vendorApiPre = (plan0) => {
  const plan = noAdditionalPre(plan0);
  for (const [name, entry] of Object.entries(VENDOR_API.members)) {
    plan.members[name] = {
      ...plan.members[name], accepted_sha256: entry.live_sha256, expected_live_sha256: entry.live_sha256,
      sql_before: VENDOR_API_PREVIOUS_HOLDS[name], manifest: entry.previous_manifest,
    };
  }
  return plan;
};
const PLAN_PRE_VENDOR_API = vendorApiPre(structuredClone(PLAN));
// Applied 2026-11-14 in plan order (production runs 43548581455, 43548654658 and 43548826506, each VERIFIED): each of the
// three rows expects main's bytes and names the applied record, which chains to the planning manifest above (it keeps the
// pre-apply state). vendorApiRecordPre restates the plan as it stood before those applies (expected_live back to the
// recorded live bytes, manifest back to the planning manifest).
const VENDOR_API_APPLIED_REL = 'aws/tests/fixtures/production-vendor-payments-api-applied-manifest-2026-11-14.json';
const vendorApiRecordPre = (plan) => {
  for (const [name, entry] of Object.entries(VENDOR_API.members)) {
    plan.members[name] = { ...plan.members[name], expected_live_sha256: entry.live_sha256, manifest: VENDOR_API_REL };
  }
  return plan;
};
// Tenant company type API field (2026-12-02, planning only; SQL 175): tenant-billing-handlers.mjs REPLACE again, from the bytes
// the vendor payments API apply put live (production run 43548654658), its hold moved from SQL 154 to SQL 175 (recorded live in
// sql_prerequisites); its own test is at the end. The vendor payments API test reads the row as it stood before this plan
// (companyTypeApiPre: the row back on the applied record, accepted and expected live, the SQL 154 hold and the previous
// manifest named, the SQL 175 prerequisite absent), and VENDOR_API_HANDLERS_APPLIED_BYTES (this plan's live_sha256) stands for
// main's bytes there.
const COMPANY_TYPE_API_REL = 'aws/tests/fixtures/production-tenant-company-type-api-manifest-2026-12-02.json';
const COMPANY_TYPE_API = JSON.parse(fs.readFileSync(path.join(ROOT, COMPANY_TYPE_API_REL), 'utf8'));
const SQL175_FILE = 'aws/workflows/sql/175_tenant_company_type.sql';
const COMPANY_TYPE_API_PREVIOUS_HOLDS = Object.freeze({ 'tenant-billing-handlers.mjs': SQL154_FILE });
const VENDOR_API_HANDLERS_APPLIED_BYTES = COMPANY_TYPE_API.members['tenant-billing-handlers.mjs'].live_sha256;
// Applied 2026-12-02 (production run 46922051673, VERIFIED): the row expects the applied bytes and names the applied
// record, which chains to the planning manifest. companyTypeApiRecordPre reads the row as it stood before that apply (the
// SQL 175 hold stays on the row either way); COMPANY_TYPE_API_RELS names the row in either state.
const COMPANY_TYPE_API_APPLIED_REL = 'aws/tests/fixtures/production-tenant-company-type-api-applied-manifest-2026-12-02.json';
const COMPANY_TYPE_API_RELS = [COMPANY_TYPE_API_REL, COMPANY_TYPE_API_APPLIED_REL];
const companyTypeApiRecordPre = (plan) => {
  const record = JSON.parse(fs.readFileSync(path.join(ROOT, COMPANY_TYPE_API_APPLIED_REL), 'utf8'));
  for (const [name, entry] of Object.entries(record.members)) {
    if (plan.members[name]?.manifest !== COMPANY_TYPE_API_APPLIED_REL) continue;
    assert.equal(entry.previous_manifest, COMPANY_TYPE_API_REL, name);
    plan.members[name] = { ...plan.members[name], expected_live_sha256: COMPANY_TYPE_API.members[name].live_sha256, manifest: entry.previous_manifest };
  }
  return plan;
};
const companyTypeApiPre = (plan0) => {
  const plan = companyTypeApiRecordPre(plan0);
  for (const [name, entry] of Object.entries(COMPANY_TYPE_API.members)) {
    if (plan.members[name]?.manifest !== COMPANY_TYPE_API_REL) continue;
    plan.members[name] = {
      ...plan.members[name], accepted_sha256: entry.live_sha256, expected_live_sha256: entry.live_sha256,
      sql_before: COMPANY_TYPE_API_PREVIOUS_HOLDS[name], manifest: entry.previous_manifest,
    };
    delete plan.sql_prerequisites[SQL175_FILE];
  }
  return plan;
};
/** For replays that run main's bytes: only the holds the vendor payments API plan moved on, put back (accepted stays main's). */
const vendorApiHoldPre = (plan) => {
  for (const name of Object.keys(VENDOR_API.members)) plan.members[name] = { ...plan.members[name], sql_before: VENDOR_API_PREVIOUS_HOLDS[name] };
  return plan;
};
/**
 * A history replay on today's plan: bytes an applied record put live are ALREADY_ACCEPTED, or, for a member the vendor
 * payments API REPLACEd from them (applied 2026-11-14), a reconciliation stop (and main's bytes ALREADY_ACCEPTED); on the
 * plan as it stood before those applies (vendorApiRecordPre) they were READY.
 */
const assertAppliedNow = async (inspect, member, bytes) => {
  const state = async (sha256, plan) => (await run(inspect, plan
    ? { root: ROOT, plan, inspectLive: liveFor(member, { sha256, plan }) }
    : { root: ROOT, inspectLive: liveFor(member, { sha256 }) })).state;
  if (VENDOR_API.members[member]) {
    assert.equal(bytes, VENDOR_API.members[member].live_sha256, member);
    assert.equal(await state(bytes, vendorApiRecordPre(structuredClone(PLAN))), 'READY', member);
    await assert.rejects(state(bytes), (error) => error.code === CODES.SOURCE_RECONCILIATION_REQUIRED, member);
    assert.equal(await state(sha(`aws/functions/api/${member}`)), 'ALREADY_ACCEPTED', member);
    return;
  }
  if (VALIDATOR_SQL168.members[member]) {
    // The DB validator SQL 168 REPLACE (applied 2026-11-16, production run 43966510078) started from these applied bytes:
    // READY on the plan before that apply (validatorSql168RecordPre), a reconciliation stop now, and main's bytes ALREADY_ACCEPTED.
    assert.equal(bytes, VALIDATOR_SQL168.members[member].live_sha256, member);
    assert.equal(await state(bytes, validatorSql168RecordPre(structuredClone(PLAN))), 'READY', member);
    await assert.rejects(state(bytes), (error) => error.code === CODES.SOURCE_RECONCILIATION_REQUIRED, member);
    assert.equal(await state(sha(`aws/functions/api/${member}`)), 'ALREADY_ACCEPTED', member);
    return;
  }
  if (NO_ADDITIONAL.members[member]) {
    // The no additional-check charge plan (planning only) REPLACEs these applied bytes: on today's plan they are the
    // expected live bytes, READY for that REPLACE (the plan as it stood before it, with main's bytes no longer its
    // accepted bytes, cannot be replayed here; its row is checked by the plan's own test).
    assert.equal(bytes, NO_ADDITIONAL.members[member].live_sha256, member);
    assert.equal(await state(bytes), 'READY', member);
    assert.equal(await state(sha(`aws/functions/api/${member}`)), 'ALREADY_ACCEPTED', member);
    return;
  }
  assert.equal(await state(bytes), 'ALREADY_ACCEPTED', member);
};
// Transfer to bank (owner 2026-11-13, "Start the transfer to bank API"): ADD wallet-withdraw-limits.mjs, fed-holidays.mjs and
// providers/production/moov-wallet-withdraw.mjs, and REPLACE app-services.mjs, providers/catalog.mjs,
// providers/moov-status-catch-up.mjs and providers.mjs from the bytes their rows record live (each an applied record), planning
// only, intended for the guarded full-package rebuild; its own test is at the end. t2bApplied is a member's bytes before that
// plan: its live_sha256 for a REPLACE it moved on, else main's. PLAN_PRE_T2B restates the plan as it stood before it: the three
// ADD rows absent, each REPLACE row back on its applied record (accepted and expected live, the previous manifest named).
const T2B_REL = 'aws/tests/fixtures/production-wallet-transfer-to-bank-manifest-2026-11-13.json';
const T2B = JSON.parse(fs.readFileSync(path.join(ROOT, T2B_REL), 'utf8'));
const T2B_ADDS = Object.freeze(Object.keys(T2B.members).filter((name) => T2B.members[name].operation === 'add'));
// (Read with the vendor payments API plan, which came later, also undone: vendorApiApplied.)
const t2bApplied = (member) => (T2B.members[member]?.operation === 'replace' ? T2B.members[member].live_sha256 : vendorApiApplied(member));
const t2bPre = (plan) => {
  plan.order = plan.order.filter((name) => !T2B_ADDS.includes(name));
  for (const name of T2B_ADDS) delete plan.members[name];
  for (const [name, entry] of Object.entries(T2B.members)) {
    if (entry.operation !== 'replace') continue;
    plan.members[name] = { ...plan.members[name], accepted_sha256: entry.live_sha256, expected_live_sha256: entry.live_sha256, manifest: entry.previous_manifest };
  }
  return plan;
};
// ACH authorization route (owner 2026-11-19, "Go with A"): ADD ach-authorization.mjs, then REPLACE app-services.mjs from the
// transfer to bank router bytes (T2B_ROUTER_BYTES, the transfer to bank manifest's accepted, which the seventh production
// rebuild put live), planning only; its own test is at the end. achPre restates the plan as it stood before it: the ADD
// absent (row and order), each REPLACE row back on its previous manifest (accepted and expected live as that manifest
// recorded them, that manifest named). WORKFLOW_PRE_ACH is the workflow's member list without the ADD's choice.
const ACH_REL = 'aws/tests/fixtures/production-ach-authorization-route-manifest-2026-11-19.json';
const ACH = JSON.parse(fs.readFileSync(path.join(ROOT, ACH_REL), 'utf8'));
const ACH_ADDS = Object.freeze(Object.keys(ACH.members).filter((name) => ACH.members[name].operation === 'add'));
const T2B_ROUTER_BYTES = T2B.members['app-services.mjs'].accepted_sha256;
// App push registration (2026-11-19, planning only; SQL 171), combined with the ACH router (owner 2026-11-20, "Merge 2029 and
// 2030"): ADD push-register-device.mjs (held on SQL 171), then REPLACE app-services.mjs from the applied ACH router bytes
// (4a66482f, recorded applied 2026-11-20) to main's router, which carries both save-ach-authorization and push-register-device;
// its own test is at the end. pushPre restates the plan as it stood before it (the ADD row, its order place and the SQL 171
// prerequisite absent; the router row back on the ACH applied record); PLAN_PUSH_REPLAY is the same with main's router bytes
// accepted. pushApplied is a member's bytes before that plan. achPre, which reads further back, applies pushPre first.
const PUSH_REL = 'aws/tests/fixtures/production-push-register-device-api-manifest-2026-11-19.json';
const PUSH = JSON.parse(fs.readFileSync(path.join(ROOT, PUSH_REL), 'utf8'));
const PUSH_ADD = 'push-register-device.mjs';
const SQL171_FILE = 'aws/workflows/sql/171_device_push_tokens.sql';
const pushApplied = (member) => (PUSH.members[member]?.operation === 'replace' ? PUSH.members[member].live_sha256 : sha(`aws/functions/api/${member}`));
const pushPre = (plan, { replay = false } = {}) => {
  plan.order = plan.order.filter((name) => name !== PUSH_ADD);
  delete plan.members[PUSH_ADD];
  delete plan.sql_prerequisites[SQL171_FILE];
  for (const [name, entry] of Object.entries(PUSH.members)) {
    if (entry.operation !== 'replace') continue;
    plan.members[name] = {
      ...plan.members[name],
      accepted_sha256: replay ? entry.accepted_sha256 : entry.live_sha256,
      expected_live_sha256: entry.live_sha256,
      manifest: entry.previous_manifest,
    };
  }
  return plan;
};
// (Read with the SQL 177 bank numbers API plan, which came later, also undone: sql177Pre.)
const PLAN_PRE_PUSH = pushPre(sql177Pre(structuredClone(PLAN)));
const PLAN_PUSH_REPLAY = pushPre(structuredClone(PLAN), { replay: true });
/** A member's bytes before the ACH authorization route plan: its live_sha256 for a REPLACE it moved on, else main's. */
// (Read with the SQL 177 bank numbers API plan, which came later, also undone: sql177Main.)
const achApplied = (member) => (ACH.members[member]?.operation === 'replace' ? ACH.members[member].live_sha256 : sql177Main(member));
const achPre = (plan) => {
  // (The app push registration plan and the SQL 177 bank numbers API plan came later: undone first.)
  sql177Pre(plan);
  pushPre(plan);
  plan.order = plan.order.filter((name) => !ACH_ADDS.includes(name));
  for (const name of ACH_ADDS) delete plan.members[name];
  for (const [name, entry] of Object.entries(ACH.members)) {
    if (entry.operation !== 'replace') continue;
    const previous = JSON.parse(fs.readFileSync(path.join(ROOT, entry.previous_manifest), 'utf8')).members[name];
    plan.members[name] = { ...plan.members[name], accepted_sha256: previous.accepted_sha256, expected_live_sha256: previous.live_sha256, manifest: entry.previous_manifest };
  }
  return plan;
};
const PLAN_PRE_ACH = achPre(structuredClone(PLAN));
// (Replayed with main's bytes, as other replays are: the guard accepts only main's bytes, so the REPLACE rows accept them.)
const PLAN_PRE_ACH_REPLAY = (() => {
  const plan = structuredClone(PLAN_PRE_ACH);
  for (const [name, entry] of Object.entries(ACH.members)) if (entry.operation === 'replace') plan.members[name].accepted_sha256 = sha(`aws/functions/api/${name}`);
  return plan;
})();
const WORKFLOW_PRE_ACH = ACH_ADDS.reduce((text, name) => text.replace(`          - ${name}\n`, ''), WORKFLOW);
// (Read with the ACH authorization route plan, which came later, undone: achPre.)
const PLAN_PRE_T2B = t2bPre(vendorApiPre(achPre(structuredClone(PLAN))));
const deskOversightApplied = (member) => DESK_OVERSIGHT.members[member]?.live_sha256 ?? sha(`aws/functions/api/${member}`);
const deskOversightPre = (plan) => {
  for (const member of Object.keys(DESK_OVERSIGHT.members)) {
    const bytes = deskOversightApplied(member);
    plan.members[member] = { operation: 'replace', accepted_sha256: bytes, expected_live_sha256: bytes, sql_before: SQL156_FILE, manifest: SHARED_LIBRARY_APPLIED_REL };
  }
  return plan;
};
/** What the row expected live after the shared-check library record: its applied bytes (deskOversightApplied), else deskLibApplied. */
const deskLibRowLive = (member) => (SHARED_LIBRARY.members[member] ? deskOversightApplied(member) : deskLibApplied(member));
const sharedLibraryPre = (plan) => {
  deskOversightPre(plan);
  for (const member of Object.keys(SHARED_LIBRARY.members)) {
    plan.members[member] = { ...plan.members[member], expected_live_sha256: deskLibApplied(member), manifest: SHARED_LIBRARY_REL };
  }
  return plan;
};
const PLAN_SQL98_LIVE = (() => {
  const plan = providersPre(structuredClone(PLAN));
  plan.sql_prerequisites[SQL98_FILE] = { verified_live: true, evidence: 'test' };
  return plan;
})();
const withSql98 = (member, deps) => (PLAN.members[member]?.sql_before === SQL98_FILE ? { ...deps, plan: PLAN_SQL98_LIVE } : deps);
// tenant-collection-v2.mjs waits for SQL 145 (fee leg API, its own test below): the committed plan records SQL 145
// verified live (the SQL 145 record change, from its 2026-11-07 production apply), and apply replays still run on a
// plan copy that states it, as PLAN_SQL98_LIVE does for SQL 98.
const withSql145 = (member, deps) => {
  if (PLAN.members[member]?.sql_before !== SQL145_FILE) return deps;
  const plan = structuredClone(deps.plan || PLAN);
  plan.sql_prerequisites[SQL145_FILE] = { verified_live: true, evidence: 'test' };
  return { ...deps, plan };
};
// The usage fees members wait for SQL 152 (recorded live 2026-11-11) or SQL 151 (not live), planning only: apply replays
// of older workstreams run on a plan copy that states both live, as withSql145 does for SQL 145.
const withSql149 = (member, deps) => {
  if (![SQL152_FILE, SQL154_FILE].includes(PLAN.members[member]?.sql_before)) return deps;
  const plan = structuredClone(deps.plan || PLAN);
  plan.sql_prerequisites[SQL152_FILE] = { verified_live: true, evidence: 'test' };
  plan.sql_prerequisites[SQL154_FILE] = { verified_live: true, evidence: 'test' };
  return { ...deps, plan };
};
// providers/moov-status-catch-up.mjs waits for SQL 146 (the catch-up update fix, its own test below): the committed
// plan records SQL 146 verified live (the SQL 146 record change, from its 2026-11-07 production apply), so its apply
// replay runs on the committed plan; the refusal it had before is replayed there on a plan copy where it is pending.
// The plan before SQL 98 was recorded verified live (2026-10-19): the held-member refusals start from it.
const PLAN_SQL98_PENDING = (() => {
  const plan = providersPre(structuredClone(PLAN));
  plan.sql_prerequisites[SQL98_FILE] = { ...plan.sql_prerequisites[SQL98_FILE], verified_live: false, evidence: null };
  return plan;
})();

const applyEnv = (member, extra = {}) => ({
  ...ENV,
  CHECKSOPS_PRODUCTION_DEPLOY_MODE: 'apply',
  CHECKSOPS_PRODUCTION_OVERLAY_MEMBER: member,
  CHECKSOPS_EXPECTED_LIVE_MEMBER_SHA256: (member === 'providers.mjs' ? PROVIDERS_PRE : member === 'workflow.mjs' ? WORKFLOW_PRE : member === 'auth-financial-totp.mjs' ? TOTP_PRE : member === 'providers/production/checkalt-register.mjs' ? REGISTER_PRE : member === 'admin-reset-totp.mjs' ? ADMIN_RESET_PRE : MORTGAGE_DESK_PRE[member] ?? MOOV_WEBHOOK_PRE[member] ?? RECORDED_2026_11_PRE[member]?.expected_live_sha256 ?? (RECORD_2026_11_11[member] ? PLAN_1111_PRE.members[member].expected_live_sha256 : undefined) ?? PLAN.members[member].expected_live_sha256) || '',
  CHECKSOPS_STAGING_ACCEPTANCE_REFERENCE: ACCEPTANCE,
  CHECKSOPS_PRODUCTION_APPROVAL: approvalPhrase(member),
  ...extra,
});

test('plan pins main bytes to the accepted reconciliation and excludes ocr/index/delete-check', () => {
  assert.equal(PLAN.function_name, 'checksops-production-prep-api');
  for (const name of PLAN.order) {
    const row = PLAN.members[name];
    // Members from a later reconciliation name their own manifest; the rest come from the 2026-10-08 one.
    if (row.manifest) assert.match(row.manifest, /^aws\/tests\/fixtures\/production-[a-z0-9-]+-manifest-\d{4}-\d{2}-\d{2}\.json$/, name);
    const manifest = row.manifest ? JSON.parse(fs.readFileSync(path.join(ROOT, row.manifest), 'utf8')) : MANIFEST;
    assert.ok(manifest.members[name], name);
    assert.equal(sha(`aws/functions/api/${name}`), row.accepted_sha256, name);
    assert.equal(row.accepted_sha256, manifest.members[name].accepted_sha256, name);
    assert.equal(row.expected_live_sha256, manifest.members[name].live_sha256, name);
    assert.equal(row.operation, manifest.members[name].live_sha256 === null ? 'add' : 'replace', name);
  }
  for (const name of ['ocr.mjs', 'index.mjs', 'workflow-delete-check.mjs']) {
    assert.ok(!PLAN.order.includes(name), name);
    assert.equal(resolvePlannedMember(name, { root: ROOT, plan: PLAN }).code, CODES.UNRELATED_MUTATION, name);
  }
  // Added members land before any planned member that imports them.
  for (const [index, name] of PLAN.order.entries()) {
    const imports = localImports(fs.readFileSync(path.join(ROOT, 'aws/functions/api', name), 'utf8'), name);
    for (const dep of imports.filter((dep) => PLAN.members[dep]?.operation === 'add')) {
      assert.ok(PLAN.order.indexOf(dep) < index, `${dep} before ${name}`);
    }
  }
});

test('workflow is main-only, production-environment gated and offers exactly the planned members', () => {
  assert.match(WORKFLOW, /environment: production\n/);
  assert.match(WORKFLOW, /refs\/heads\/main/);
  assert.match(WORKFLOW, /DEPLOY \$INPUT_MEMBER TO PRODUCTION/);
  assert.match(WORKFLOW, /ChecksOpsGitHubProductionLambdaOverlay/);
  const options = WORKFLOW.split('member:')[1].split('approved_commit:')[0]
    .split('\n').map((line) => line.trim()).filter((line) => line.startsWith('- ')).map((line) => line.slice(2));
  assert.deepEqual(options, PLAN.order);
  for (const line of WORKFLOW.split('\n').filter((row) => row.includes('${{ inputs.'))) {
    assert.match(line, /^\s+([A-Z0-9_]+: \$\{\{ inputs\.[a-z0-9_]+ \}\}|if: \$\{\{ inputs\.mode == 'apply' \}\})$/, `inputs reach scripts through env only: ${line.trim()}`);
  }
});

test('inspect reports READY for reconciled live bytes and ALREADY_ACCEPTED when nothing is left to do', async () => {
  const ready = await run({ ...ENV, CHECKSOPS_PRODUCTION_DEPLOY_MODE: 'inspect', CHECKSOPS_PRODUCTION_OVERLAY_MEMBER: 'workflow.mjs' }, { root: ROOT, plan: WORKFLOW_PRE_PLAN, inspectLive: liveFor('workflow.mjs', { plan: WORKFLOW_PRE_PLAN }) });
  assert.equal(ready.state, 'READY');
  assert.equal(ready.mutation, false);
  const done = await run({ ...ENV, CHECKSOPS_PRODUCTION_DEPLOY_MODE: 'inspect', CHECKSOPS_PRODUCTION_OVERLAY_MEMBER: 'check-deposited.mjs' }, { root: ROOT, inspectLive: liveFor('check-deposited.mjs') });
  assert.equal(done.state, 'ALREADY_ACCEPTED');
  await assert.rejects(
    run(applyEnv('check-deposited.mjs'), applyDeps('check-deposited.mjs').deps),
    (error) => error.code === CODES.UNRELATED_MUTATION,
  );
});

test('replace refuses a live member that drifted from the reconciled bytes', async () => {
  await assert.rejects(
    run({ ...ENV, CHECKSOPS_PRODUCTION_DEPLOY_MODE: 'inspect', CHECKSOPS_PRODUCTION_OVERLAY_MEMBER: 'workflow.mjs' }, { root: ROOT, plan: WORKFLOW_PRE_PLAN, inspectLive: liveFor('workflow.mjs', { sha256: 'c'.repeat(64), plan: WORKFLOW_PRE_PLAN }) }),
    (error) => error.code === CODES.SOURCE_RECONCILIATION_REQUIRED,
  );
  await assert.rejects(
    run(applyEnv('workflow.mjs', { CHECKSOPS_EXPECTED_LIVE_MEMBER_SHA256: 'd'.repeat(64) }), applyDeps('workflow.mjs').deps),
    (error) => error.code === CODES.SOURCE_RECONCILIATION_REQUIRED,
  );
});

test('add refuses when the member already exists live', async () => {
  await assert.rejects(
    run(applyEnv('claim-settlement-rpc.mjs'), applyDeps('claim-settlement-rpc.mjs', { sha256: 'e'.repeat(64), present: true }).deps),
    (error) => error.code === CODES.DEPLOYMENT_COLLISION,
  );
});

test('apply requires the exact approval phrase and a staging acceptance URL', async () => {
  await assert.rejects(
    run(applyEnv('workflow.mjs', { CHECKSOPS_PRODUCTION_APPROVAL: 'yes' }), applyDeps('workflow.mjs').deps),
    (error) => error.code === CODES.PRODUCTION_APPROVAL_REQUIRED,
  );
  await assert.rejects(
    run(applyEnv('workflow.mjs', { CHECKSOPS_STAGING_ACCEPTANCE_REFERENCE: 'trust me' }), applyDeps('workflow.mjs').deps),
    (error) => error.code === CODES.PRODUCTION_APPROVAL_REQUIRED,
  );
});

test('workflow-transitions waits for the ledger migration; data waits for claim-settlement-rpc', async () => {
  const LEDGER = 'supabase/migrations/20261007193200_skip_claim_ledger_event_for_endorsement_stage.sql';
  // workflow-transitions.mjs now records its applied Loss Draft bytes live (2026-10-24), so the
  // ledger gate is replayed from the pre-apply live bytes (f11206b4): a REPLACE that still has to pass it.
  const TRANSITIONS_PRE = 'f11206b4ac7239b6d75eb62e739d3c83f3dc8c568aa5c6d2be98f8335166c350';
  const transitionsPre = structuredClone(PLAN);
  transitionsPre.members['workflow-transitions.mjs'].expected_live_sha256 = TRANSITIONS_PRE;
  const transitionsEnv = applyEnv('workflow-transitions.mjs', { CHECKSOPS_EXPECTED_LIVE_MEMBER_SHA256: TRANSITIONS_PRE });
  const transitionsDeps = () => applyDeps('workflow-transitions.mjs', { sha256: TRANSITIONS_PRE }).deps;
  const unverified = structuredClone(transitionsPre);
  unverified.sql_prerequisites[LEDGER] = { verified_live: false, evidence: null };
  await assert.rejects(
    run(transitionsEnv, { ...transitionsDeps(), plan: unverified }),
    (error) => error.code === CODES.PRODUCTION_APPROVAL_REQUIRED,
  );
  assert.equal(PLAN.sql_prerequisites[LEDGER].verified_live, true);
  const transitions = await run(transitionsEnv, { ...transitionsDeps(), plan: transitionsPre });
  assert.equal(transitions.state, 'READY');
  // data.mjs now records its applied Refer & Earn bytes live (2026-10-23), so the ordering gate is
  // replayed from the pre-apply live bytes (75fe96fc): a REPLACE that still has to pass it.
  const DATA_PRE = '75fe96fc3a3f782a0e69e30f7dd4c4f5a1c5f64a93915bd40a0eaf6bd3ddde31';
  const dataPre = structuredClone(PLAN);
  dataPre.members['data.mjs'].expected_live_sha256 = DATA_PRE;
  const dataEnv = applyEnv('data.mjs', { CHECKSOPS_EXPECTED_LIVE_MEMBER_SHA256: DATA_PRE });
  await assert.rejects(
    run(dataEnv, { ...applyDeps('data.mjs', { sha256: DATA_PRE, pending: ['claim-settlement-rpc.mjs'] }).deps, plan: dataPre }),
    (error) => error.code === CODES.DEPLOYMENT_COLLISION && error.details.missing.includes('claim-settlement-rpc.mjs'),
  );
  const result = await run(dataEnv, { ...applyDeps('data.mjs', { sha256: DATA_PRE }).deps, plan: dataPre });
  assert.equal(result.state, 'READY');
});

test('apply issues a production receipt bound to this run, the live fingerprint and staging acceptance', async () => {
  const { deps, calls } = applyDeps('workflow.mjs');
  const result = await run(applyEnv('workflow.mjs'), deps);
  assert.equal(result.mutation, false);
  assert.equal(calls.lease.environment, 'production');
  assert.equal(calls.lease.component, FUNCTION_NAME);
  assert.equal(calls.receipt.target_environment, 'production');
  assert.deepEqual(calls.receipt.owned_member_ops, { replace: ['workflow.mjs'], add: [] });
  assert.deepEqual(calls.receipt.production_fingerprint, calls.receipt.immediately_before_fingerprint);
  assert.equal(calls.receipt.approval.workstream_id, 'github-production-overlay-12345');
  const input = JSON.parse(fs.readFileSync(result.authorization.overlayInput, 'utf8'));
  assert.equal(input.function_name, FUNCTION_NAME);
  assert.deepEqual(input.member_sources, { 'workflow.mjs': 'aws/functions/api/workflow.mjs' });
  assert.equal(input.staging_acceptance.reference, ACCEPTANCE);
  assert.equal(input.approval.workstream_id, 'github-production-overlay-12345');
});

test('apply refuses out of plan order and when imported names would not link', async () => {
  await assert.rejects(
    // (A later member without a SQL hold: workflow-rpc.mjs now waits for SQL 90 first.)
    run(applyEnv('providers/parity/checkalt-functions.mjs'), applyDeps('providers/parity/checkalt-functions.mjs', { pending: ['workflow.mjs'], plan: WORKFLOW_PRE_PLAN }).deps),
    (error) => error.code === CODES.DEPLOYMENT_COLLISION && error.details.pending.includes('workflow.mjs'),
  );
  // workflow.mjs imports withIdentity from data.mjs; a live data.mjs without it must block the write.
  await assert.rejects(
    run(applyEnv('workflow.mjs'), applyDeps('workflow.mjs', { sources: { 'data.mjs': 'export const parseBody = () => ({});\n' } }).deps),
    (error) => error.code === CODES.DEPLOYMENT_COLLISION && error.details.problems.some((row) => /data\.mjs does not export/.test(row)),
  );
});

test('staging acceptance must be a bare ChecksOps run or PR URL', async () => {
  for (const bad of ['https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/1garbage', 'https://github.com/other/repo/pull/1', 'https://github.com/michaelcarletta-cmd/ChecksOps/pull/1 extra']) {
    await assert.rejects(
      run(applyEnv('workflow.mjs', { CHECKSOPS_STAGING_ACCEPTANCE_REFERENCE: bad }), applyDeps('workflow.mjs').deps),
      (error) => error.code === CODES.PRODUCTION_APPROVAL_REQUIRED,
      bad,
    );
  }
});

test('verify fails unless the live member is the accepted bytes', async () => {
  const accepted = PLAN.members['workflow.mjs'].accepted_sha256;
  const ok = await run({ ...ENV, CHECKSOPS_PRODUCTION_DEPLOY_MODE: 'verify', CHECKSOPS_PRODUCTION_OVERLAY_MEMBER: 'workflow.mjs' }, { root: ROOT, inspectLive: liveFor('workflow.mjs', { sha256: accepted }) });
  assert.equal(ok.state, 'VERIFIED');
  await assert.rejects(
    run({ ...ENV, CHECKSOPS_PRODUCTION_DEPLOY_MODE: 'verify', CHECKSOPS_PRODUCTION_OVERLAY_MEMBER: 'workflow.mjs' }, { root: ROOT, inspectLive: liveFor('workflow.mjs', { sha256: WORKFLOW_PRE }) }),
    (error) => error.code === CODES.DEPLOYMENT_COLLISION,
  );
});

test('non-main identity is refused', async () => {
  await assert.rejects(
    run({ ...ENV, GITHUB_REF_NAME: 'feature', CHECKSOPS_PRODUCTION_DEPLOY_MODE: 'inspect', CHECKSOPS_PRODUCTION_OVERLAY_MEMBER: 'workflow.mjs' }, { root: ROOT, inspectLive: liveFor('workflow.mjs') }),
    (error) => error.code === CODES.UNRELATED_MUTATION,
  );
});

const SMOKE = WORKFLOW.match(/- name: Public production smoke[\s\S]*?node --input-type=module <<'NODE'\n([\s\S]*?)\n          NODE/)[1];

async function runProductionSmoke(responses) {
  const logs = [];
  const context = vm.createContext({
    AbortSignal,
    console: { log: (line) => logs.push(JSON.parse(line)) },
    fetch: async (url, options) => {
      assert.equal(options.method, 'GET');
      assert.equal(new URL(url).origin, 'https://checksops.com');
      const route = new URL(url).pathname.replace('/prep', '');
      const response = responses[route];
      return new Response(response.raw ?? JSON.stringify(response.body), { status: response.status || 200 });
    },
  });
  try {
    await new vm.Script(`(async () => {${SMOKE}\n})()`).runInContext(context);
    return { logs };
  } catch (error) {
    return { logs, error };
  }
}

test('production smoke accepts both the current probe body and the redacted status body', async () => {
  const health = { body: { status: 'ok' } };
  const probe = { body: { service: 'checksops-api', secretsManager: 'ok', networkTls: 'ok', authentication: 'ok', select1: 'ok' } };
  const redacted = { body: { service: 'checksops-api', status: 'ok' } };
  for (const dbHealth of [probe, redacted]) {
    const result = await runProductionSmoke({ '/health': health, '/db-health': dbHealth });
    assert.equal(result.error, undefined, JSON.stringify(result.logs));
    assert.deepEqual(result.logs.map((row) => row.healthy), [true, true]);
  }
});

test('production smoke fails on unhealthy, partial or malformed /db-health and logs no bodies', async () => {
  const health = { body: { status: 'ok' } };
  for (const dbHealth of [
    { status: 503, body: { service: 'checksops-api', status: 'unhealthy' } },
    { status: 200, body: { select1: 'ok', authentication: 'failed' } },
    { status: 200, body: { select1: 'failed', authentication: 'ok', currentUser: 'checksops' } },
    { status: 200, raw: 'not json' },
  ]) {
    const result = await runProductionSmoke({ '/health': health, '/db-health': dbHealth });
    assert.match(String(result.error?.message), /\/db-health is not healthy/, JSON.stringify(dbHealth));
    const row = result.logs.at(-1);
    assert.deepEqual(Object.keys(row).sort(), ['authentication', 'healthy', 'httpStatus', 'path', 'select1', 'status']);
    assert.equal(row.currentUser, undefined);
  }
});

test('read-only Moov wallet sync members apply in order with nested ZIP paths', async () => {
  const MOOV = ['providers/parity/moov-wallet.mjs', 'providers/production/moov-wallet-sync.mjs', 'providers.mjs'];
  const positions = MOOV.map((member) => PLAN.order.indexOf(member));
  assert.deepEqual([...positions].sort((a, b) => a - b), positions);
  assert.ok(!positions.includes(-1));
  for (const member of MOOV) {
    const { deps, calls } = applyDeps(member);
    const result = await run(applyEnv(member), withSql149(member, withSql145(member, withSql98(member, deps))));
    assert.equal(result.mutation, false, member);
    const op = PLAN.members[member].operation;
    assert.deepEqual(calls.receipt.owned_member_ops, { replace: op === 'replace' ? [member] : [], add: op === 'add' ? [member] : [] }, member);
    const input = JSON.parse(fs.readFileSync(result.authorization.overlayInput, 'utf8'));
    assert.deepEqual(input.member_sources, { [member]: `aws/functions/api/${member}` }, member);
  }
  // Imports resolve against the member's directory, including ../ and dynamic imports.
  const syncImports = localImports(fs.readFileSync(path.join(ROOT, 'aws/functions/api/providers/production/moov-wallet-sync.mjs'), 'utf8'), 'providers/production/moov-wallet-sync.mjs');
  for (const dep of ['data.mjs', 'sandbox-credentials.mjs', 'providers/parity/caller.mjs', 'providers/parity/moov-wallet.mjs']) {
    assert.ok(syncImports.includes(dep), dep);
  }
  assert.ok(localImports(fs.readFileSync(path.join(ROOT, 'aws/functions/api/providers.mjs'), 'utf8'), 'providers.mjs')
    .includes('providers/production/moov-wallet-sync.mjs'));
});

test('read-only Moov wallet sync members refuse to apply out of order', async () => {
  await assert.rejects(
    run(applyEnv('providers/production/moov-wallet-sync.mjs'), applyDeps('providers/production/moov-wallet-sync.mjs', { pending: ['providers/parity/moov-wallet.mjs'] }).deps),
    (error) => error.code === CODES.DEPLOYMENT_COLLISION,
  );
  // providers.mjs before the added module: its import is not in the live ZIP yet.
  await assert.rejects(
    run(applyEnv('providers.mjs'), withSql98('providers.mjs', applyDeps('providers.mjs', { pending: ['providers/production/moov-wallet-sync.mjs'] }).deps)),
    (error) => error.code === CODES.DEPLOYMENT_COLLISION,
  );
});

test('Moov send members apply in order: the send module, then providers.mjs last', async () => {
  const SEND = ['providers/production/moov-send.mjs', 'providers.mjs'];
  assert.deepEqual(PLAN_PRE_T2B.order.slice(-2), SEND);
  // Live since overlay run 31; later send fixes replace it.
  assert.equal(PLAN.members['providers/production/moov-send.mjs'].operation, 'replace');
  // moov-send.mjs records the staging sends bytes production run 40222560555 applied: its apply is
  // replayed on the plan as it stood before that run, expecting the pre-apply bytes (f82c1e08).
  const SEND_PRE = JSON.parse(fs.readFileSync(path.join(ROOT, 'aws/tests/fixtures/production-sandbox-send-manifest-2026-10-25.json'), 'utf8')).members[SEND[0]].live_sha256;
  const SEND_PLAN = structuredClone(PLAN);
  SEND_PLAN.members[SEND[0]].expected_live_sha256 = SEND_PRE;
  for (const member of SEND) {
    const pre = member === SEND[0];
    const { deps, calls } = pre ? applyDeps(member, { sha256: SEND_PRE, plan: SEND_PLAN }) : applyDeps(member);
    const env = pre ? applyEnv(member, { CHECKSOPS_EXPECTED_LIVE_MEMBER_SHA256: SEND_PRE }) : applyEnv(member);
    const result = await run(env, pre ? { ...deps, plan: SEND_PLAN } : withSql98(member, deps));
    assert.equal(result.mutation, false, member);
    const op = PLAN.members[member].operation;
    assert.deepEqual(calls.receipt.owned_member_ops, { replace: op === 'replace' ? [member] : [], add: op === 'add' ? [member] : [] }, member);
  }
  // The send module imports only members that are already live.
  const sendImports = localImports(fs.readFileSync(path.join(ROOT, 'aws/functions/api/providers/production/moov-send.mjs'), 'utf8'), 'providers/production/moov-send.mjs');
  const sendAt = PLAN.order.indexOf('providers/production/moov-send.mjs');
  for (const dep of sendImports.filter((dep) => PLAN.members[dep]?.operation === 'add')) {
    assert.ok(PLAN.order.indexOf(dep) < sendAt, dep);
  }
  assert.ok(sendImports.includes('providers/production/moov-wallet-fund.mjs'));
  // providers.mjs before the send module is live (the send module still on its pre-apply bytes).
  const SEND_PLAN_SQL98 = structuredClone(PLAN_SQL98_LIVE);
  SEND_PLAN_SQL98.members[SEND[0]].expected_live_sha256 = SEND_PRE;
  await assert.rejects(
    run(applyEnv('providers.mjs'), { ...applyDeps('providers.mjs', { pending: [SEND[0]], plan: SEND_PLAN_SQL98 }).deps, plan: SEND_PLAN_SQL98 }),
    (error) => error.code === CODES.DEPLOYMENT_COLLISION,
  );
});

test('Moov wallet funding members apply in order: wallet sync, added modules, providers.mjs last', async () => {
  const FUND = [
    'providers/production/moov-wallet-sync.mjs',
    'providers/production/moov-fund-authz.mjs',
    'cognito.mjs',
    'auth-financial-totp.mjs',
    'providers/production/moov-wallet-fund.mjs',
    'providers.mjs',
  ];
  const positions = FUND.map((member) => PLAN.order.indexOf(member));
  assert.ok(positions.every((pos, i) => pos >= 0 && (i === 0 || pos > positions[i - 1])), JSON.stringify(positions));
  for (const member of FUND) {
    const { deps, calls } = applyDeps(member);
    const result = await run(applyEnv(member), withSql149(member, withSql145(member, withSql98(member, deps))));
    assert.equal(result.mutation, false, member);
    const op = PLAN.members[member].operation;
    assert.deepEqual(calls.receipt.owned_member_ops, { replace: op === 'replace' ? [member] : [], add: op === 'add' ? [member] : [] }, member);
  }
  const fundImports = localImports(fs.readFileSync(path.join(ROOT, 'aws/functions/api/providers/production/moov-wallet-fund.mjs'), 'utf8'), 'providers/production/moov-wallet-fund.mjs');
  for (const dep of ['providers/production/moov-fund-authz.mjs', 'cognito.mjs', 'data.mjs', 'providers/parity/moov-wallet.mjs']) {
    assert.ok(fundImports.includes(dep), dep);
  }
  assert.ok(localImports(fs.readFileSync(path.join(ROOT, 'aws/functions/api/auth-financial-totp.mjs'), 'utf8'), 'auth-financial-totp.mjs')
    .includes('providers/production/moov-fund-authz.mjs'));
  await assert.rejects(
    run(applyEnv('providers.mjs'), withSql98('providers.mjs', applyDeps('providers.mjs', { pending: ['providers/production/moov-wallet-fund.mjs'] }).deps)),
    (error) => error.code === CODES.DEPLOYMENT_COLLISION,
  );
  await assert.rejects(
    run(applyEnv('auth-financial-totp.mjs'), applyDeps('auth-financial-totp.mjs', { pending: ['providers/production/moov-fund-authz.mjs'] }).deps),
    (error) => error.code === CODES.DEPLOYMENT_COLLISION,
  );
});

test('the SQL 85 hold on mortgage-agent-compensation.mjs does not block homeowner.mjs', async () => {
  const MORTGAGE = 'mortgage-agent-compensation.mjs';
  const SQL85 = 'aws/workflows/sql/85_mortgage_compensation_adjust.sql';
  assert.equal(PLAN.members[MORTGAGE].sql_before, SQL85);
  assert.equal(PLAN.sql_prerequisites[SQL85]?.verified_live, true, 'SQL 85 is recorded live in production (2026-10-16 one-shot)');
  // Simulate the plan as it stood before run 38901611978 applied the member: expected_live on the
  // pre-SQL 85 bytes (c3898615). The committed plan records the applied bytes (see the next test).
  const PRE_SQL85 = 'c38986152765e1d43443c82a779627bd55f96b3c2c246988f4697a3565166512';
  const preApply = structuredClone(PLAN);
  preApply.members[MORTGAGE].expected_live_sha256 = PRE_SQL85;
  // homeowner.mjs REPLACEd the homeowner upload status bytes production run 40930253261 applied
  // (ea522429) for the portal signing (SQL 127, recorded live), applied 2026-10-30 (production run
  // 40979800002); the replay simulates the row on those pre-apply bytes. Its row has since moved late in
  // order (after this member, which is applied and whose SQL 85 is live), so the replay puts it back
  // before the mortgage member, where it stood when the SQL 85 hold was live.
  const PRE_HOMEOWNER = 'ea5224291c57ab367f511c75bc6e639fb9faeb04fe7139e27460c51ae3ea72b1';
  assert.equal(PLAN.members['homeowner.mjs'].manifest, PORTAL_SIGNING_APPLIED_REL);
  preApply.members['homeowner.mjs'].expected_live_sha256 = PRE_HOMEOWNER;
  preApply.order = preApply.order.filter((name) => name !== 'homeowner.mjs');
  preApply.order.splice(preApply.order.indexOf(MORTGAGE), 0, 'homeowner.mjs');
  const unverified = structuredClone(preApply);
  unverified.sql_prerequisites[SQL85] = { verified_live: false, evidence: null };
  // Held members sit after every member they must not block; providers.mjs stays last.
  assert.ok(PLAN.order.indexOf(MORTGAGE) > PLAN.order.indexOf('app-services.mjs'));
  assert.ok(preApply.order.indexOf(MORTGAGE) > preApply.order.indexOf('homeowner.mjs'));
  assert.equal(PLAN.order.at(-1), 'providers.mjs');

  // The mortgage member is still on its pre-SQL 85 bytes: homeowner.mjs applies anyway.
  const { deps, calls } = applyDeps('homeowner.mjs', { pending: [MORTGAGE], sha256: PRE_HOMEOWNER, plan: preApply });
  const live = await deps.inspectLive();
  live.memberHashes[MORTGAGE] = PRE_SQL85;
  deps.inspectLive = async () => live;
  const result = await run(applyEnv('homeowner.mjs', { CHECKSOPS_EXPECTED_LIVE_MEMBER_SHA256: PRE_HOMEOWNER }), { ...deps, plan: preApply });
  assert.equal(result.mutation, false);
  assert.deepEqual(calls.receipt.owned_member_ops, { replace: ['homeowner.mjs'], add: [] });

  // The mortgage member is refused while SQL 85 is not recorded verified live ...
  await assert.rejects(
    run(applyEnv(MORTGAGE, { CHECKSOPS_EXPECTED_LIVE_MEMBER_SHA256: PRE_SQL85 }), { ...applyDeps(MORTGAGE, { sha256: PRE_SQL85, plan: preApply }).deps, plan: unverified }),
    (error) => error.code === CODES.PRODUCTION_APPROVAL_REQUIRED && error.details.sql_before === SQL85,
  );
  // ... and allowed once SQL 85 is verified live (as run 38901611978 did).
  const mortgage = await run(applyEnv(MORTGAGE, { CHECKSOPS_EXPECTED_LIVE_MEMBER_SHA256: PRE_SQL85 }), { ...applyDeps(MORTGAGE, { sha256: PRE_SQL85, plan: preApply }).deps, plan: preApply });
  assert.equal(mortgage.mutation, false);
  // With the committed plan the live member already holds the accepted bytes: nothing to apply.
  await assert.rejects(
    run(applyEnv(MORTGAGE), applyDeps(MORTGAGE).deps),
    (error) => error.code === CODES.UNRELATED_MUTATION,
  );
});

test('mortgage-agent-compensation.mjs expected_live records the bytes production run 38901611978 applied', async () => {
  const MORTGAGE = 'mortgage-agent-compensation.mjs';
  const LIVE = 'efc4ae28488b3c9fccb7d8e76d3becd9789e129a6f6b04c434f9c01c08f873d6';
  const BEFORE = 'c38986152765e1d43443c82a779627bd55f96b3c2c246988f4697a3565166512';
  const APPLIED = 'aws/tests/fixtures/production-review-followups-manifest-2026-10-16.json';
  const PLATFORM_OWNER = 'aws/tests/fixtures/production-mortgage-compensation-platform-owner-manifest-2026-10-15.json';
  const readJson = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
  // Applied 2026-10-16 (run 38901611978, VERIFIED) and found still live by the read-only inspect
  // run 39488779934 (ALREADY_ACCEPTED), so the ordered rollout skipped it without an apply.
  assert.match(PLAN.notes, /run 38901611978/);
  assert.match(PLAN.notes, /inspect run 39488779934/);
  const row = PLAN.members[MORTGAGE];
  assert.equal(row.operation, 'replace');
  assert.equal(row.manifest, APPLIED);
  assert.equal(row.expected_live_sha256, LIVE);
  assert.equal(row.accepted_sha256, LIVE);
  assert.equal(sha(`aws/functions/api/${MORTGAGE}`), LIVE);
  const applied = readJson(APPLIED).members[MORTGAGE];
  assert.equal(applied.live_sha256, LIVE);
  assert.equal(applied.accepted_sha256, LIVE);
  assert.equal(applied.previous_manifest, PLATFORM_OWNER);
  // The pre-apply bytes stay recorded as the platform-owner manifest's accepted value.
  assert.equal(readJson(PLATFORM_OWNER).members[MORTGAGE].accepted_sha256, BEFORE);
  assert.equal(resolvePlannedMember(MORTGAGE, { root: ROOT, plan: PLAN }).ok, true);
  const done = await run({ ...ENV, CHECKSOPS_PRODUCTION_DEPLOY_MODE: 'inspect', CHECKSOPS_PRODUCTION_OVERLAY_MEMBER: MORTGAGE }, { root: ROOT, inspectLive: liveFor(MORTGAGE) });
  assert.equal(done.state, 'ALREADY_ACCEPTED');
  assert.equal(done.mutation, false);
  // The stale pre-apply bytes are no longer an accepted live state.
  await assert.rejects(
    run({ ...ENV, CHECKSOPS_PRODUCTION_DEPLOY_MODE: 'inspect', CHECKSOPS_PRODUCTION_OVERLAY_MEMBER: MORTGAGE }, { root: ROOT, inspectLive: liveFor(MORTGAGE, { sha256: BEFORE }) }),
    (error) => error.code === CODES.SOURCE_RECONCILIATION_REQUIRED,
  );
});

test('checkalt-eligibility.mjs expected_live records the bytes production run 39663019340 applied', async () => {
  const ELIGIBILITY = 'providers/production/checkalt-eligibility.mjs';
  const LIVE = 'e681b0a02736d45a1984a6c61805e92f5966aae8060079630ef35d5226015329';
  const BEFORE = '7c3a1eb9b75c8dcea1fbad9e2862bda8cb5eb82d42241ab7f89349a450a02e57';
  const MANIFEST_REL = 'aws/tests/fixtures/production-checkalt-eligibility-select-manifest-2026-10-21.json';
  // Staging apply run 39662525342 (the staging acceptance), production inspect run 39662846247
  // (READY on the pre-apply bytes), production apply run 39663019340 (VERIFIED).
  assert.match(PLAN.notes, /staging apply run 39662525342/);
  assert.match(PLAN.notes, /inspect run 39662846247/);
  assert.match(PLAN.notes, /production apply run 39663019340/);
  // First again since 2026-11-11 (owner: "B"): db-readonly-validate.mjs, briefly at the head of the order, now
  // follows tenant-billing-handlers.mjs.
  assert.equal(PLAN.order[0], ELIGIBILITY);
  const row = PLAN.members[ELIGIBILITY];
  assert.equal(row.operation, 'replace');
  assert.equal(row.manifest, MANIFEST_REL);
  assert.equal(row.sql_before, null);
  assert.equal(row.expected_live_sha256, LIVE);
  assert.equal(row.accepted_sha256, LIVE);
  assert.equal(sha(`aws/functions/api/${ELIGIBILITY}`), LIVE);
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, MANIFEST_REL), 'utf8'));
  assert.equal(manifest.members[ELIGIBILITY].live_sha256, LIVE);
  assert.equal(manifest.members[ELIGIBILITY].accepted_sha256, LIVE);
  assert.match(manifest.notes, /run 39663019340/);
  assert.equal(resolvePlannedMember(ELIGIBILITY, { root: ROOT, plan: PLAN }).ok, true);
  const done = await run({ ...ENV, CHECKSOPS_PRODUCTION_DEPLOY_MODE: 'inspect', CHECKSOPS_PRODUCTION_OVERLAY_MEMBER: ELIGIBILITY }, { root: ROOT, inspectLive: liveFor(ELIGIBILITY) });
  assert.equal(done.state, 'ALREADY_ACCEPTED');
  assert.equal(done.mutation, false);
  // The pre-apply bytes are no longer an accepted live state.
  await assert.rejects(
    run({ ...ENV, CHECKSOPS_PRODUCTION_DEPLOY_MODE: 'inspect', CHECKSOPS_PRODUCTION_OVERLAY_MEMBER: ELIGIBILITY }, { root: ROOT, inspectLive: liveFor(ELIGIBILITY, { sha256: BEFORE }) }),
    (error) => error.code === CODES.SOURCE_RECONCILIATION_REQUIRED,
  );
});

// Storage upload signed size (2026-10-31, audit finding 26): planned REPLACE of storage-write.mjs from the
// bytes production run 40911380838 applied (partner storage writes, finding 3).
const STORAGE_UPLOAD_SIGNED_SIZE_REL = 'aws/tests/fixtures/production-storage-upload-signed-size-manifest-2026-10-31.json';
const STORAGE_WRITE_APPLIED_BYTES = '04dac9a46334ec2b219623c41ca620524546bcc3343c163da306f2ca1d42395f';
// storage-write.mjs records its applied signed upload size bytes live (production run 41218291776, 2026-10-31).
const STORAGE_UPLOAD_SIGNED_SIZE_APPLIED_REL = 'aws/tests/fixtures/production-storage-upload-signed-size-applied-manifest-2026-10-31.json';

test('storage-write.mjs expected_live records the bytes production run 39707778256 applied', async () => {
  const STORAGE_WRITE = 'storage-write.mjs';
  const LIVE = 'ccc72b14288580740bd57602543caaca558ba76d18c26c1bd5565c9841becf9e';
  const BEFORE = 'c397c52202b564917cd9d2b62853566c765b92aa6a8cd2304b6a09e74a3ed73f';
  const MANIFEST_REL = 'aws/tests/fixtures/production-upload-url-rear-stamp-manifest-2026-10-22.json';
  // Staging apply run 39707666098 (the staging acceptance), production inspect run 39707520750
  // (pre-apply bytes live), production apply run 39707778256, post-apply inspect run 39707882981.
  assert.match(PLAN.notes, /staging apply run 39707666098/);
  assert.match(PLAN.notes, /inspect run 39707520750/);
  assert.match(PLAN.notes, /production apply run 39707778256/);
  assert.match(PLAN.notes, /inspect run 39707882981/);
  assert.ok(PLAN.order.includes(STORAGE_WRITE));
  const row = PLAN.members[STORAGE_WRITE];
  assert.equal(row.operation, 'replace');
  assert.equal(row.sql_before, 'aws/workflows/sql/94_document_library_restore.sql');
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, MANIFEST_REL), 'utf8'));
  assert.equal(manifest.members[STORAGE_WRITE].live_sha256, LIVE);
  assert.equal(manifest.members[STORAGE_WRITE].accepted_sha256, LIVE);
  assert.match(manifest.notes, /run 39707778256/);
  // The plan row moved on to the partner storage writes change (checked in its own test), planned
  // over the bytes this apply put live and applied 2026-10-29 (production run 40911380838), and then
  // to the signed upload size REPLACE from those applied bytes (finding 26, its own test), applied
  // 2026-10-31 (production run 41218291776): the row expects those bytes and names their applied record.
  assert.equal(row.expected_live_sha256, row.accepted_sha256);
  assert.equal(row.manifest, STORAGE_UPLOAD_SIGNED_SIZE_APPLIED_REL);
  const next = JSON.parse(fs.readFileSync(path.join(ROOT, PARTNER_STORAGE_WRITES_REL), 'utf8'));
  assert.equal(next.members[STORAGE_WRITE].live_sha256, LIVE);
  assert.equal(next.members[STORAGE_WRITE].previous_manifest, MANIFEST_REL);
  assert.equal(resolvePlannedMember(STORAGE_WRITE, { root: ROOT, plan: PLAN }).ok, true);
  const done = await run({ ...ENV, CHECKSOPS_PRODUCTION_DEPLOY_MODE: 'inspect', CHECKSOPS_PRODUCTION_OVERLAY_MEMBER: STORAGE_WRITE }, { root: ROOT, inspectLive: liveFor(STORAGE_WRITE, { sha256: row.accepted_sha256 }) });
  assert.equal(done.state, 'ALREADY_ACCEPTED');
  assert.equal(done.mutation, false);
  // Neither this apply's bytes nor the bytes before it are an accepted live state any more.
  for (const other of [LIVE, BEFORE]) {
    await assert.rejects(
      run({ ...ENV, CHECKSOPS_PRODUCTION_DEPLOY_MODE: 'inspect', CHECKSOPS_PRODUCTION_OVERLAY_MEMBER: STORAGE_WRITE }, { root: ROOT, inspectLive: liveFor(STORAGE_WRITE, { sha256: other }) }),
      (error) => error.code === CODES.SOURCE_RECONCILIATION_REQUIRED,
      other,
    );
  }
});

test('partner storage writes: storage-write-auth.mjs then storage-write.mjs replaced their applied bytes; production runs 40908770516 and 40911380838 applied main\'s bytes', async () => {
  const AUTH = 'storage-write-auth.mjs';
  const WRITE = 'storage-write.mjs';
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, PARTNER_STORAGE_WRITES_REL), 'utf8'));
  assert.equal(manifest.workstream_id, 'partner-storage-writes');
  assert.equal(manifest.deploy_authorized, false);
  assert.match(manifest.authorization, /^Pending owner review/);
  assert.deepEqual(Object.keys(manifest.members), [AUTH, WRITE]);
  const PREVIOUS = {
    [AUTH]: 'aws/tests/fixtures/production-mortgage-desk-return-applied-manifest-2026-10-28.json',
    [WRITE]: 'aws/tests/fixtures/production-upload-url-rear-stamp-manifest-2026-10-22.json',
  };
  for (const member of [AUTH, WRITE]) {
    // storage-write-auth.mjs has moved on to the storage legacy uploader folder REPLACE (2026-11-24, planning only) from
    // the bytes this plan put live (production run 40908770516): its row is read as it stood before that plan, and
    // those applied bytes stand for main's.
    // (Applied 2026-11-24, production run 45473553080: the applied record is read back to the plan it applied.)
    const authMovedOn = member === AUTH && STORAGE_LEGACY_UPLOADER_RELS.includes(PLAN.members[member].manifest);
    const row = legacyUploaderPre(structuredClone(PLAN)).members[member];
    // From the bytes the previous manifest recorded applied, to main's bytes.
    const applied = JSON.parse(fs.readFileSync(path.join(ROOT, PREVIOUS[member]), 'utf8')).members[member].accepted_sha256;
    // storage-write.mjs has moved on to the signed upload size REPLACE (finding 26, its own test) from the
    // bytes this plan put live (production run 40911380838), applied 2026-10-31 (production run 41218291776).
    const movedOn = member === WRITE;
    const thisPlan = movedOn ? STORAGE_WRITE_APPLIED_BYTES : authMovedOn ? STORAGE_WRITE_AUTH_APPLIED_BYTES : sha(`aws/functions/api/${member}`);
    assert.deepEqual(manifest.members[member], { live_sha256: applied, accepted_sha256: thisPlan, operation: 'replace', previous_manifest: PREVIOUS[member] }, member);
    assert.equal(row.operation, 'replace', member);
    // Applied 2026-10-29: the row records the applied bytes and names the applied manifest.
    assert.equal(row.manifest, movedOn ? STORAGE_UPLOAD_SIGNED_SIZE_APPLIED_REL : SECURITY_HARDENING_APPLIED_REL, member);
    assert.equal(row.expected_live_sha256, movedOn ? row.accepted_sha256 : thisPlan, member);
    assert.equal(row.accepted_sha256, authMovedOn ? thisPlan : sha(`aws/functions/api/${member}`), member);
    assert.notEqual(row.accepted_sha256, applied, member);
    // (resolvePlannedMember checks main's bytes, so it reads the committed plan.)
    assert.equal(resolvePlannedMember(member, { root: ROOT, plan: PLAN }).ok, true, member);
    const inspect = { ...ENV, CHECKSOPS_PRODUCTION_DEPLOY_MODE: 'inspect', CHECKSOPS_PRODUCTION_OVERLAY_MEMBER: member };
    // Before the apply the pre-apply bytes were READY; now they are refused and main's are done.
    if (!movedOn) {
      // (Replayed with main's bytes, as other replays are: the guard accepts only main's bytes.)
      const before = structuredClone(PLAN);
      before.members[member] = { ...row, accepted_sha256: sha(`aws/functions/api/${member}`), expected_live_sha256: applied, manifest: PARTNER_STORAGE_WRITES_REL };
      assert.equal((await run(inspect, { root: ROOT, plan: before, inspectLive: liveFor(member, { plan: before }) })).state, 'READY', member);
    }
    if (authMovedOn) {
      // The bytes this plan applied were the legacy uploader folder REPLACE's expected live bytes: READY for it as it
      // stood before its apply (production run 45473553080), and main's bytes ALREADY_ACCEPTED.
      const beforeLegacyApply = legacyUploaderRecordPre(structuredClone(PLAN));
      assert.equal(beforeLegacyApply.members[member].expected_live_sha256, thisPlan, member);
      assert.equal((await run(inspect, { root: ROOT, plan: beforeLegacyApply, inspectLive: liveFor(member, { sha256: thisPlan }) })).state, 'READY', member);
      assert.equal((await run(inspect, { root: ROOT, inspectLive: liveFor(member, { sha256: sha(`aws/functions/api/${member}`) }) })).state, 'ALREADY_ACCEPTED', member);
    } else {
      assert.equal((await run(inspect, { root: ROOT, inspectLive: liveFor(member, { sha256: row.accepted_sha256 }) })).state, 'ALREADY_ACCEPTED', member);
    }
    await assert.rejects(
      run(inspect, { root: ROOT, inspectLive: liveFor(member, { sha256: applied }) }),
      (error) => error.code === CODES.SOURCE_RECONCILIATION_REQUIRED,
      member,
    );
  }
  // storage-write.mjs imports the new authorizeObjectWrite from storage-write-auth.mjs: that member goes first.
  assert.ok(localImports(fs.readFileSync(path.join(API, WRITE), 'utf8'), WRITE).includes(AUTH));
  assert.match(fs.readFileSync(path.join(API, WRITE), 'utf8'), /import \{ authorizeObjectWrite, authorizeStorageWritePath \} from '\.\/storage-write-auth\.mjs'/);
  assert.ok(PLAN.order.indexOf(AUTH) < PLAN.order.indexOf(WRITE));
  assert.match(PLAN.notes, /Partner storage writes \(2026-10-29, security audit finding 3, pending owner review\)/);
});

test('Storage upload signed size (finding 26): storage-write.mjs REPLACE from the bytes production run 40911380838 applied, SQL 94 still first, applied 2026-10-31', async () => {
  const MEMBER = 'storage-write.mjs';
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, STORAGE_UPLOAD_SIGNED_SIZE_REL), 'utf8'));
  const accepted = sha(`aws/functions/api/${MEMBER}`);
  assert.equal(manifest.workstream_id, 'storage-upload-signed-size');
  assert.equal(manifest.deploy_authorized, false);
  assert.match(manifest.authorization, /^Pending owner review/);
  assert.equal(manifest.live_lambda, 'checksops-production-prep-api');
  assert.match(manifest.notes, /finding 26/);
  assert.deepEqual(manifest.members, { [MEMBER]: { live_sha256: STORAGE_WRITE_APPLIED_BYTES, accepted_sha256: accepted, operation: 'replace', previous_manifest: SECURITY_HARDENING_APPLIED_REL } });
  // The previous record holds these bytes as applied (finding 3, production run 40911380838).
  const previous = JSON.parse(fs.readFileSync(path.join(ROOT, SECURITY_HARDENING_APPLIED_REL), 'utf8'));
  assert.equal(previous.members[MEMBER].accepted_sha256, STORAGE_WRITE_APPLIED_BYTES);
  assert.match(previous.notes, /production apply run 40911380838 VERIFIED 04dac9a4/);
  assert.notEqual(accepted, STORAGE_WRITE_APPLIED_BYTES);
  // Applied 2026-10-31 (production run 41218291776): the record names the runs and the verified state; the row
  // records the applied bytes live and names the record.
  const applied = JSON.parse(fs.readFileSync(path.join(ROOT, STORAGE_UPLOAD_SIGNED_SIZE_APPLIED_REL), 'utf8'));
  assert.equal(applied.workstream_id, 'storage-upload-signed-size-applied');
  assert.equal(applied.deploy_authorized, false);
  assert.match(applied.authorization, /^Record only/);
  assert.equal(applied.live_lambda, 'checksops-production-prep-api');
  for (const evidence of ['run 41203723098', 'run 41203840880', 'run 41217214392', 'run 41218025198', 'run 41218291776', 'job 124587341747', '#1481', '22b5801e', '"DEPLOY storage-write.mjs TO PRODUCTION"', 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/41203723098', 'uzM4I3iOU+rcTBdwcF9JbpML78IeA+AyQ1GwVBlQwJ8=', 'ed75889d-102a-4584-b7b9-9001aaf5abe8', '+RCObzSB6Q/VJLhlNg4GuoaonCCp6LLBvFCv+5gZdrc=', '6a93f3ed-e8cf-469d-96e1-6f67912579cd', '6b15a47c-dc5b-449e-bb1a-b50c0c41a4b8', 'VERIFIED', 'SQL 135', 'finding 26', 'Not verified']) {
    assert.ok(applied.notes.includes(evidence), evidence);
  }
  assert.deepEqual(applied.members, { [MEMBER]: { live_sha256: accepted, accepted_sha256: accepted, operation: 'replace', previous_manifest: STORAGE_UPLOAD_SIGNED_SIZE_REL } });
  assert.deepEqual(PLAN.members[MEMBER], {
    operation: 'replace',
    accepted_sha256: accepted,
    expected_live_sha256: accepted,
    sql_before: 'aws/workflows/sql/94_document_library_restore.sql',
    manifest: STORAGE_UPLOAD_SIGNED_SIZE_APPLIED_REL,
  });
  assert.ok(PLAN.notes.includes('Storage upload signed size storage-write.mjs applied 2026-10-31 (production run 41218291776'));
  assert.equal(resolvePlannedMember(MEMBER, { root: ROOT, plan: PLAN }).ok, true);
  // Still after storage-write-auth.mjs (its authorizeObjectWrite import, finding 3), which is unchanged.
  assert.ok(PLAN.order.indexOf('storage-write-auth.mjs') < PLAN.order.indexOf(MEMBER));
  const inspect = { ...ENV, CHECKSOPS_PRODUCTION_DEPLOY_MODE: 'inspect', CHECKSOPS_PRODUCTION_OVERLAY_MEMBER: MEMBER };
  // Before the apply, the planned row read READY on the bytes production held (production inspect run 41218025198).
  const before = structuredClone(PLAN);
  before.members[MEMBER] = { ...before.members[MEMBER], expected_live_sha256: STORAGE_WRITE_APPLIED_BYTES, manifest: STORAGE_UPLOAD_SIGNED_SIZE_REL };
  const ready = await run(inspect, { root: ROOT, plan: before, inspectLive: liveFor(MEMBER, { plan: before, sha256: STORAGE_WRITE_APPLIED_BYTES }) });
  assert.equal(ready.state, 'READY');
  assert.equal(ready.mutation, false);
  const done = await run(inspect, { root: ROOT, inspectLive: liveFor(MEMBER) });
  assert.equal(done.state, 'ALREADY_ACCEPTED');
  assert.equal(done.mutation, false);
  // The pre-apply 04dac9a4 bytes, or anything else, live: a reconciliation stop, never an apply.
  for (const other of [STORAGE_WRITE_APPLIED_BYTES, 'c'.repeat(64)]) {
    await assert.rejects(
      run(inspect, { root: ROOT, inspectLive: liveFor(MEMBER, { sha256: other }) }),
      (error) => error.code === CODES.SOURCE_RECONCILIATION_REQUIRED,
      other,
    );
  }
  const source = fs.readFileSync(path.join(API, MEMBER), 'utf8');
  assert.match(source, /export const UPLOAD_MAX_BYTES_BY_BUCKET/);
  assert.match(source, /ContentLength: contentLength,\n/);
});

test('tenant-management-v2.mjs comes just before app-services.mjs, which imports it statically', async () => {
  const TMV2 = 'tenant-management-v2.mjs';
  const ROUTER = 'app-services.mjs';
  // Planned under the release manifest; its provider-status labels change (2026-10-27) moved the row
  // to its own planning-only manifest, and production run 40576842354 applied it over the release
  // bytes (b4596d10). The row records the applied bytes; the REPLACE is replayed from b4596d10 below.
  const PRE = 'b4596d1078b9acb64d333eb2f241713ec42c5a3a2188eda69c5654fad8485835';
  const MANIFEST = 'aws/tests/fixtures/production-tenant-management-v2-provider-status-applied-manifest-2026-10-27.json';
  const row = PLAN.members[TMV2];
  assert.equal(row.operation, 'replace');
  assert.equal(row.expected_live_sha256, row.accepted_sha256);
  assert.equal(row.sql_before, null);
  assert.equal(row.manifest, MANIFEST);
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, MANIFEST), 'utf8'));
  assert.equal(manifest.deploy_authorized, false);
  assert.equal(manifest.members[TMV2].accepted_sha256, row.accepted_sha256);
  // app-services.mjs replays from its pre-apply bytes too (Mortgage Desk return, production run 40621229388).
  const prePlan = mortgageDeskPre(structuredClone(PLAN));
  prePlan.members[TMV2].expected_live_sha256 = PRE;
  const preEnv = (member) => applyEnv(member, member === TMV2 ? { CHECKSOPS_EXPECTED_LIVE_MEMBER_SHA256: PRE } : {});
  assert.equal(row.accepted_sha256, sha(`aws/functions/api/${TMV2}`));
  // (Order as it stood before the ACH authorization route plan (2026-11-19, planning only), which puts its ADD between them.)
  assert.equal(PLAN_PRE_ACH.order.indexOf(TMV2) + 1, PLAN_PRE_ACH.order.indexOf(ROUTER));
  assert.ok(localImports(fs.readFileSync(path.join(ROOT, 'aws/functions/api', ROUTER), 'utf8'), ROUTER).includes(TMV2));
  // Its only import is data.mjs, an earlier member.
  const deps = localImports(fs.readFileSync(path.join(ROOT, 'aws/functions/api', TMV2), 'utf8'), TMV2);
  assert.deepEqual(deps, ['data.mjs']);
  assert.ok(PLAN.order.indexOf('data.mjs') < PLAN.order.indexOf(TMV2));

  // While tenant-management-v2.mjs is not yet the accepted bytes, app-services.mjs is refused.
  await assert.rejects(
    run(applyEnv(ROUTER), applyDeps(ROUTER, { pending: [TMV2], plan: prePlan }).deps),
    (error) => error.code === CODES.DEPLOYMENT_COLLISION,
  );
  // The REPLACE itself applies over the live release bytes ...
  const { deps: replaceDeps, calls } = applyDeps(TMV2, { plan: prePlan });
  const replaced = await run(preEnv(TMV2), replaceDeps);
  assert.equal(replaced.mutation, false);
  assert.deepEqual(calls.receipt.owned_member_ops, { replace: [TMV2], add: [] });
  // ... and app-services.mjs then links.
  const router = await run(applyEnv(ROUTER), applyDeps(ROUTER).deps);
  assert.equal(router.mutation, false);
});

test('#901 Review financial edits: write-allowlist.mjs, then write-check-workflow.mjs, held for SQL 89', async () => {
  const ALLOWLIST = 'write-allowlist.mjs';
  const WORKFLOW_WRITES = 'write-check-workflow.mjs';
  const SQL71 = 'aws/workflows/sql/71_review_amount_column_grant.sql';
  const SQL52 = 'aws/workflows/sql/52_verified_ocr_micr_column_grant.sql';
  const SQL89 = 'aws/workflows/sql/89_check_intake_items_column_update.sql';
  const MANIFEST_901 = 'aws/tests/fixtures/production-review-financial-edits-manifest-2026-10-16.json';

  const MANIFEST_RELEASE = 'aws/tests/fixtures/production-release-lock-pin-manifest-2026-10-17.json';
  const MANIFEST_STAKEHOLDER_SETTINGS_APPLIED = 'aws/tests/fixtures/production-stakeholder-settings-edit-applied-manifest-2026-10-25.json';
  const SQL93 = 'aws/workflows/sql/93_tenant_company_info.sql';

  // #901 planned both as REPLACE of the 2026-10-11 production bytes; that manifest stays as evidence.
  const manifest901 = JSON.parse(fs.readFileSync(path.join(ROOT, MANIFEST_901), 'utf8'));
  const release = JSON.parse(fs.readFileSync(path.join(ROOT, MANIFEST_RELEASE), 'utf8'));
  for (const [member, accepted, live] of [
    [ALLOWLIST, '9fdce9c64e5750de88a0dc2360a1383168c3f79fe20c90312689d9f74ed655b7', '0fdc95bd7be8137d87f581ba3468d04c9581edf20933fec39dc4872076d4fea0'],
    [WORKFLOW_WRITES, '1f5e9444afc2bf193110e48c05447af4a26346d69445abc8f96e8e1e29be787d', 'd9a9ce68d10691fdb21e5050de532d918017497d69e5c4278d6ecd3b06634c76'],
  ]) {
    assert.equal(manifest901.members[member].accepted_sha256, accepted, member);
    assert.equal(manifest901.members[member].live_sha256, live, member);
    // #901 was applied in production (inspect run 39179890402, 2026-10-19): release 2026-10-17 builds on
    // it, so its live bytes are #901's accepted bytes and the branch's bytes are accepted.
    const row = PLAN.members[member];
    assert.equal(row.operation, 'replace', member);
    assert.equal(release.members[member].previous_manifest, MANIFEST_901, member);
    assert.equal(release.members[member].supersedes_unapplied_manifest, undefined, member);
    assert.equal(release.members[member].live_sha256, accepted, member);
    // The release bytes went live with the 2026-10-21 production rebuilds; the stakeholder settings
    // edit replaced them in production (2026-10-25), so the row now expects that edit's applied bytes.
    // write-allowlist.mjs has moved on again: the mortgage company editor (2026-11-04, production run
    // 41903718714) REPLACEd those applied bytes; the row expects main's bytes and names that record.
    const movedOn = MORTGAGE_EDITOR.members[member];
    // It moves on once more: the mortgage company delete plan (2026-11-05) REPLACEs the editor's applied
    // bytes, planning only, expecting them live.
    // The Mortgage Desk send plan (2026-11-10) moved both on again, applied 2026-11-10 (production runs 42881220799
    // and 42881616413): main's bytes expected live, the applied record named (editorRowManifest / editorRowLive).
    assert.equal(row.manifest, movedOn || MORTGAGE_DESK_SEND.members[member] ? editorRowManifest(member) : MANIFEST_STAKEHOLDER_SETTINGS_APPLIED, member);
    if (movedOn) assert.equal(movedOn.previous_manifest, MANIFEST_STAKEHOLDER_SETTINGS_APPLIED, member);
    assert.equal(row.expected_live_sha256, editorRowLive(member), member);
    assert.notEqual(row.expected_live_sha256, release.members[member].accepted_sha256, member);
    assert.notEqual(row.expected_live_sha256, live, member);
    assert.equal(sha(`aws/functions/api/${member}`), row.accepted_sha256, member);
    assert.equal(resolvePlannedMember(member, { root: ROOT, plan: PLAN }).ok, true, member);
  }
  assert.equal(PLAN.members[ALLOWLIST].sql_before, SQL93);
  assert.equal(PLAN.members[WORKFLOW_WRITES].sql_before, SQL89);

  // The allowlist goes first (the new workflow writer imports REVIEW_* from it);
  // the Moov send module and providers.mjs stay last.
  assert.ok(localImports(fs.readFileSync(path.join(API, WORKFLOW_WRITES), 'utf8'), WORKFLOW_WRITES).includes(ALLOWLIST));
  assert.ok(PLAN.order.indexOf(WORKFLOW_WRITES) > PLAN.order.indexOf(ALLOWLIST));
  assert.deepEqual(PLAN_PRE_T2B.order.slice(-2), ['providers/production/moov-send.mjs', 'providers.mjs']);

  // SQL prerequisites: SQL 89, 71 and 52 recorded live from the SQL 89 apply; SQL 77-79 recorded applied.
  // SQL 89 applied in production (2026-10-16 one-shot); it produced SQL 71's and SQL 52's state.
  for (const sql of [SQL89, SQL71, SQL52]) {
    assert.equal(PLAN.sql_prerequisites[sql]?.verified_live, true, sql);
    assert.match(PLAN.sql_prerequisites[sql].evidence, /SSM c6c05ba9-dc58-4ab3-bdca-1b9996a7dc77/, sql);
  }
  assert.match(PLAN.sql_prerequisites[SQL71].evidence, /not by a SQL 71 apply/);
  for (const sql of [
    'aws/workflows/sql/77_check_stakeholders_write_grant.sql',
    'aws/workflows/sql/78_check_partner_stakeholder_removals.sql',
    'aws/workflows/sql/79_member_stakeholder_writes.sql',
  ]) {
    assert.equal(PLAN.sql_prerequisites[sql]?.verified_live, true, sql);
    const record = PLAN.sql_prerequisites[sql].evidence.match(/ops\/deployment-guard\/(sql\d+-[a-z0-9-]+-production-apply\.json)/)[1];
    const applied = JSON.parse(fs.readFileSync(path.join(ROOT, 'ops/deployment-guard', record), 'utf8'));
    assert.equal(applied.filename, sql, record);
    assert.equal(applied.applied?.result, 'applied', record);
  }

  // Both rows record the stakeholder settings edit's applied bytes live (2026-10-25), so the gates below
  // are replayed on the plan as it stood before that apply: each row expecting its pre-apply bytes.
  const STAKEHOLDER_PRE_APPLY = { [ALLOWLIST]: '5f84c5634190ebade1ee6ae10d3420e09548efac78f2a72eb98886d2f0341189', [WORKFLOW_WRITES]: 'fa2c6aef0e4e6c8713f60a24804309b4cf7f9e4b9d69a379498ef9acaf621fc2' };
  const PRE = structuredClone(PLAN);
  for (const [member, before] of Object.entries(STAKEHOLDER_PRE_APPLY)) PRE.members[member].expected_live_sha256 = before;
  const preEnv = (member) => applyEnv(member, { CHECKSOPS_EXPECTED_LIVE_MEMBER_SHA256: STAKEHOLDER_PRE_APPLY[member] });
  const preDeps = (member, opts = {}) => applyDeps(member, { ...opts, plan: PRE });

  // write-allowlist.mjs is held for SQL 93 (release 2026-10-17): SQL 93 is recorded live in
  // production since 2026-10-19 (#1061); its pre-record copy (SQL 93 not live) still refuses ...
  assert.equal(PLAN.sql_prerequisites[SQL93].verified_live, true);
  assert.match(PLAN.sql_prerequisites[SQL93].evidence, /SSM a3696b55-52c2-4674-bd11-35153197191c/);
  const without93 = structuredClone(PRE);
  without93.sql_prerequisites[SQL93] = { verified_live: false, evidence: null };
  await assert.rejects(
    run(preEnv(ALLOWLIST), { ...preDeps(ALLOWLIST).deps, plan: without93 }),
    (error) => error.code === CODES.PRODUCTION_APPROVAL_REQUIRED && error.details.sql_before === SQL93,
  );
  // ... and, once SQL 93 is recorded live, applies while write-check-workflow.mjs is still on its live bytes.
  const with93 = structuredClone(PRE);
  with93.sql_prerequisites[SQL93] = { verified_live: true, evidence: 'test' };
  const { deps, calls } = preDeps(ALLOWLIST);
  const live = await deps.inspectLive();
  assert.equal(live.memberHashes[WORKFLOW_WRITES], STAKEHOLDER_PRE_APPLY[WORKFLOW_WRITES]);
  const allowlist = await run(preEnv(ALLOWLIST), { ...deps, plan: with93 });
  assert.equal(allowlist.mutation, false);
  assert.deepEqual(calls.receipt.owned_member_ops, { replace: [ALLOWLIST], add: [] });

  // write-check-workflow.mjs is refused while SQL 89 is not recorded verified live ...
  const unverified = structuredClone(PRE);
  unverified.sql_prerequisites[SQL89] = { verified_live: false, evidence: null };
  await assert.rejects(
    run(preEnv(WORKFLOW_WRITES), { ...preDeps(WORKFLOW_WRITES).deps, plan: unverified }),
    (error) => error.code === CODES.PRODUCTION_APPROVAL_REQUIRED && error.details.sql_before === SQL89,
  );
  // ... and recording SQL 71 alone does not satisfy it ...
  const only71 = structuredClone(unverified);
  only71.sql_prerequisites[SQL71] = { verified_live: true, evidence: 'test' };
  await assert.rejects(
    run(preEnv(WORKFLOW_WRITES), { ...preDeps(WORKFLOW_WRITES).deps, plan: only71 }),
    (error) => error.code === CODES.PRODUCTION_APPROVAL_REQUIRED && error.details.sql_before === SQL89,
  );
  const verified = PRE;
  // ... and, once it is, still refused before write-allowlist.mjs is live ...
  await assert.rejects(
    run(preEnv(WORKFLOW_WRITES), { ...preDeps(WORKFLOW_WRITES, { pending: [ALLOWLIST] }).deps, plan: verified }),
    (error) => error.code === CODES.DEPLOYMENT_COLLISION && error.details.pending.includes(ALLOWLIST),
  );
  // ... or against an allowlist that does not export the REVIEW_* names ...
  await assert.rejects(
    run(preEnv(WORKFLOW_WRITES), { ...preDeps(WORKFLOW_WRITES, { sources: { [ALLOWLIST]: 'export const WRITE_ALLOWLIST = {};\n' } }).deps, plan: verified }),
    (error) => error.code === CODES.DEPLOYMENT_COLLISION
      && error.details.problems.some((row) => row === `${ALLOWLIST} does not export REVIEW_CHECK_STAGE`),
  );
  // ... and allowed after both.
  const writes = preDeps(WORKFLOW_WRITES);
  const result = await run(preEnv(WORKFLOW_WRITES), { ...writes.deps, plan: verified });
  assert.equal(result.mutation, false);
  assert.deepEqual(writes.calls.receipt.owned_member_ops, { replace: [WORKFLOW_WRITES], add: [] });

  // The SQL 89 hold does not block members before it (mortgage-agent-compensation.mjs, simulated on its
  // pre-apply bytes, since its committed expected_live is already accepted). homeowner.mjs used to be
  // one of them; its portal signing row now sits after this member, late in order.
  const PRE_APPLY = {
    'mortgage-agent-compensation.mjs': 'c38986152765e1d43443c82a779627bd55f96b3c2c246988f4697a3565166512',
  };
  assert.ok(PLAN.order.indexOf('homeowner.mjs') > PLAN.order.indexOf(WORKFLOW_WRITES));
  for (const member of ['mortgage-agent-compensation.mjs']) {
    assert.ok(PLAN.order.indexOf(member) < PLAN.order.indexOf(WORKFLOW_WRITES), member);
    const plan = structuredClone(PLAN);
    if (PRE_APPLY[member]) plan.members[member].expected_live_sha256 = PRE_APPLY[member];
    const env = PRE_APPLY[member] ? applyEnv(member, { CHECKSOPS_EXPECTED_LIVE_MEMBER_SHA256: PRE_APPLY[member] }) : applyEnv(member);
    const ahead = await run(env, { ...applyDeps(member, { pending: [WORKFLOW_WRITES], sha256: PRE_APPLY[member] }).deps, plan });
    assert.equal(ahead.mutation, false, member);
  }
});

test('fee collection: eleven members on the fee manifest, collection-v2 then destination then invoice email then billing, held for SQL 98 (handlers: SQL 102)', async () => {
  const MANIFEST_FEES = 'aws/tests/fixtures/production-fee-collection-pin-manifest-2026-10-17.json';
  const MANIFEST_RELEASE = 'aws/tests/fixtures/production-release-lock-pin-manifest-2026-10-17.json';
  const SQL96 = 'aws/workflows/sql/96_platform_owner_tenant_pricing.sql';
  const SQL98 = 'aws/workflows/sql/98_tenant_fee_collection.sql';
  const SQL102 = 'aws/workflows/sql/102_platform_owner_tenant_profile.sql';
  const COLLECTION = 'tenant-collection-v2.mjs';
  const DESTINATION = 'tenant-billing-destination.mjs';
  const ENGINE = 'tenant-billing-engine.mjs';
  const HANDLERS = 'tenant-billing-handlers.mjs';
  const INVOICE_EMAIL = 'tenant-fee-invoice-email.mjs';
  const DEPOSITS_GATE = 'tenant-deposits-gate.mjs';
  const WORKFLOW_RPC = 'workflow-rpc.mjs';
  const PROVIDERS = 'providers.mjs';
  const ADDS = new Set([INVOICE_EMAIL, DEPOSITS_GATE]);
  const fees = JSON.parse(fs.readFileSync(path.join(ROOT, MANIFEST_FEES), 'utf8'));
  const release = JSON.parse(fs.readFileSync(path.join(ROOT, MANIFEST_RELEASE), 'utf8'));
  assert.equal(fees.deploy_authorized, false);

  const superseded = ['providers/parity/moov-functions.mjs', 'providers/parity/moov-money.mjs', 'providers/catalog.mjs', ENGINE, HANDLERS, WORKFLOW_RPC, PROVIDERS];
  assert.deepEqual(Object.keys(fees.members).sort(), [...superseded, COLLECTION, DESTINATION, INVOICE_EMAIL, DEPOSITS_GATE].sort());
  // The engine and workflow-rpc.mjs were re-pinned after the fee work (referral billing credit and
  // Refer & Earn routes, 2026-10-23), and providers/catalog.mjs for the Moov payee names (2026-10-23):
  // this manifest still records their fee-branch bytes; the plan rows moved on (checked in their own
  // tests below).
  // tenant-billing-handlers.mjs was re-pinned for the tenant lifecycle actions (SQL 117, 2026-10-26).
  const REPINNED = new Set([ENGINE, WORKFLOW_RPC, 'providers/catalog.mjs', HANDLERS]);
  for (const member of Object.keys(fees.members)) {
    if (REPINNED.has(member)) continue;
    // providers.mjs has since moved on to the transfer to bank REPLACE (planning only, from the staging sends applied bytes,
    // its own test at the end): its row is read as it stood before that plan.
    const row = member === PROVIDERS ? PLAN_PRE_T2B.members[member] : PLAN_1111_PRE.members[member];
    if (member === PROVIDERS) {
      // providers.mjs moved on to the production invoice route (moov-invoice manifest, applied by
      // production run 39955069311): its fee bytes are the live bytes that REPLACE started from, the
      // invoice manifest keeps that record, and the plan row now names the applied manifest.
      const invoice = JSON.parse(fs.readFileSync(path.join(ROOT, 'aws/tests/fixtures/production-moov-invoice-manifest-2026-10-22.json'), 'utf8'));
      // Then on to the production Platform Finance route, which REPLACE took from the invoice bytes
      // production run 39955069311 applied; then on to the Moov payee routes (REPLACE from the bytes
      // production run 39988166380 applied), applied by production run 40140208837: the plan row now
      // names the Moov payees applied manifest and expects its applied bytes; then on to the staging
      // sandbox send route, whose REPLACE started from those applied bytes and was applied by production
      // run 40222801952: the row now names the staging sends applied manifest and expects its bytes.
      const pf = JSON.parse(fs.readFileSync(path.join(ROOT, 'aws/tests/fixtures/production-platform-finance-manifest-2026-10-23.json'), 'utf8'));
      const payees = JSON.parse(fs.readFileSync(path.join(ROOT, 'aws/tests/fixtures/production-moov-payees-manifest-2026-10-23.json'), 'utf8'));
      const sends = JSON.parse(fs.readFileSync(path.join(ROOT, 'aws/tests/fixtures/production-sandbox-send-manifest-2026-10-25.json'), 'utf8'));
      assert.equal(row.manifest, 'aws/tests/fixtures/production-sandbox-send-applied-manifest-2026-10-25.json');
      assert.equal(pf.members[member].live_sha256, invoice.members[member].accepted_sha256);
      assert.equal(payees.members[member].live_sha256, pf.members[member].accepted_sha256);
      assert.equal(sends.members[member].live_sha256, payees.members[member].accepted_sha256);
      assert.equal(row.expected_live_sha256, sends.members[member].accepted_sha256);
      assert.equal(invoice.members[member].live_sha256, fees.members[member].accepted_sha256);
      assert.equal(row.sql_before, SQL98);
      continue;
    }
    if (MONEY_WRITE_FLAG.members[member]) {
      // Moved on to the money-write flag REPLACE (finding 14 step 1), which starts from the fee bytes.
      assertMovedToMoneyWrite(member, { live: fees.members[member].accepted_sha256, previous: MANIFEST_FEES });
      assert.equal(resolvePlannedMember(member, { root: ROOT, plan: PLAN }).ok, true, member);
      continue;
    }
    if (USAGE_FEES.members[member]) {
      // Moved on to the usage fees REPLACE (2026-11-10, held on SQL 152), which starts from this manifest's bytes.
      const usage = USAGE_FEES.members[member];
      assert.deepEqual(usage, {
        live_sha256: fees.members[member].accepted_sha256, accepted_sha256: usage.accepted_sha256,
        operation: 'replace', previous_manifest: MANIFEST_FEES,
      }, member);
      // Then on to the second mortgagee fee REPLACE (2026-11-11), which supersedes those unapplied bytes (and keeps
      // them, adding the $5 line) from the same live bytes and hold: the row names it and accepts main's bytes.
      assert.deepEqual(SECOND_MORTGAGEE_FEE.members[member], {
        live_sha256: fees.members[member].accepted_sha256, accepted_sha256: row.accepted_sha256,
        operation: 'replace', previous_manifest: MANIFEST_FEES, supersedes_unapplied_manifest: USAGE_FEES_REL,
      }, member);
      assert.notEqual(usage.accepted_sha256, row.accepted_sha256, member);
      assert.equal(row.manifest, SECOND_MORTGAGEE_FEE_REL, member);
      assert.equal(row.expected_live_sha256, fees.members[member].accepted_sha256, member);
      assert.equal(row.sql_before, SQL152_FILE, member);
      assert.equal(sha(`aws/functions/api/${member}`), row.accepted_sha256, member);
      assert.equal(resolvePlannedMember(member, { root: ROOT, plan: PLAN }).ok, true, member);
      continue;
    }
    assert.equal(row.manifest, MANIFEST_FEES, member);
    assert.equal(row.operation, ADDS.has(member) ? 'add' : 'replace', member);
    assert.equal(sha(`aws/functions/api/${member}`), row.accepted_sha256, member);
    assert.equal(resolvePlannedMember(member, { root: ROOT, plan: PLAN }).ok, true, member);
  }
  // The release's planned bytes were never applied: same live values, the fee branch's accepted bytes.
  for (const member of superseded) {
    assert.equal(fees.members[member].supersedes_unapplied_manifest, MANIFEST_RELEASE, member);
    assert.equal(fees.members[member].live_sha256, release.members[member].live_sha256, member);
  }
  // New to the plan: the 2026-10-11 live snapshot values (the collection row has since moved on to the
  // money-write flag REPLACE, which expects the fee bytes live; checked above).
  assert.equal(fees.members[COLLECTION].live_sha256, '8a66f54d3c2785162a1643218e18b4d3c251230cf2a7f98a1ecb4ede8939fb66');
  assert.equal(PLAN.members[DESTINATION].expected_live_sha256, '7f9f24569d8d3112bcb829380de17b56ac5076fe8a8b38fd6a7633b44bcdfd80');
  // provider-flags.mjs (locked) is main's bytes and never an overlay member. The 2026-10-21 full-package
  // rebuilds (lambda-rebuild-plan.json) put main's 122b8769... bytes live in both environments; the
  // Plaid/Actum/QuickBooks removal changes it again and ships through the next rebuild, not an overlay.
  // identity-env.mjs is not a member either: the destination imports only names it already exports live
  // and on main.
  assert.equal(sha('aws/functions/api/provider-flags.mjs'), '0c903e5442cc3987e3727d51e4b61bbb4e12bcddbe7e21c2bff6058ea349b1c8');
  assert.ok(!PLAN.order.includes('identity-env.mjs'));
  assert.ok(!PLAN.order.includes('provider-flags.mjs'));
  assert.equal(PLAN.members['provider-flags.mjs'], undefined);

  // Order: collection-v2 (PRODUCTION_FEE_DESTINATION, bankOnly) -> destination -> engine -> handlers.
  const at = (name) => PLAN.order.indexOf(name);
  assert.ok(at(COLLECTION) >= 0 && at(COLLECTION) < at(DESTINATION));
  assert.ok(at(DESTINATION) < at(INVOICE_EMAIL) && at(INVOICE_EMAIL) < at(ENGINE) && at(ENGINE) < at(HANDLERS));
  assert.ok(localImports(fs.readFileSync(path.join(API, DESTINATION), 'utf8'), DESTINATION).includes(COLLECTION));
  // The invoice email module was new (ADD), imports the destination and is imported by the engine. The usage fees
  // plan (2026-11-10) moved its row on to a REPLACE of these ADD bytes, held on SQL 152 (checked above); the ADD
  // below is replayed on the row as it stood, with main's bytes.
  const addRow = { operation: 'add', accepted_sha256: sha(`aws/functions/api/${INVOICE_EMAIL}`), expected_live_sha256: null, sql_before: null, manifest: MANIFEST_FEES };
  const emailAddPlan = () => usageFeesPre(structuredClone(PLAN), INVOICE_EMAIL, addRow);
  assert.equal(emailAddPlan().members[INVOICE_EMAIL].expected_live_sha256, null);
  assert.equal(emailAddPlan().members[INVOICE_EMAIL].sql_before, null);
  assert.ok(localImports(fs.readFileSync(path.join(API, INVOICE_EMAIL), 'utf8'), INVOICE_EMAIL).includes(DESTINATION));
  assert.ok(localImports(fs.readFileSync(path.join(API, ENGINE), 'utf8'), ENGINE).includes(INVOICE_EMAIL));
  // Its email imports are names the live bundle already exports (email.mjs and email-layout.mjs
  // are not members; email-branding.mjs is planned earlier). email-policy.mjs is replaced later
  // (production email to every recipient) and still exports normalizeEmail, which it imports.
  for (const dep of ['email.mjs', 'email-layout.mjs']) assert.ok(!PLAN.order.includes(dep), dep);
  assert.ok(at('email-policy.mjs') > at(INVOICE_EMAIL));
  assert.match(fs.readFileSync(path.join(API, 'email-policy.mjs'), 'utf8'), /^export const normalizeEmail\b/m);
  assert.ok(at('email-branding.mjs') >= 0 && at('email-branding.mjs') < at(INVOICE_EMAIL));
  const invoiceApply = await run(applyEnv(INVOICE_EMAIL), applyDeps(INVOICE_EMAIL, { plan: emailAddPlan() }).deps);
  assert.equal(invoiceApply.mutation, false);
  await assert.rejects(
    run(applyEnv(INVOICE_EMAIL), applyDeps(INVOICE_EMAIL, { plan: emailAddPlan(), sources: { 'email.mjs': 'export const handleSendEmail = async () => ({});\n' } }).deps),
    (error) => error.code === CODES.DEPLOYMENT_COLLISION
      && error.details.problems.some((row) => row === 'email.mjs does not export sendViaSesOrSink'),
  );
  assert.deepEqual(PLAN_PRE_T2B.order.slice(-2), ['providers/production/moov-send.mjs', 'providers.mjs']);

  // The deposits gate (ADD, no local imports) lands before both deposit choke points that import it,
  // and both are held for SQL 98: the gate fails closed without SQL 98's reader.
  assert.deepEqual(localImports(fs.readFileSync(path.join(API, DEPOSITS_GATE), 'utf8'), DEPOSITS_GATE), []);
  // workflow-rpc.mjs now records its applied Refer & Earn bytes live (2026-10-23): its hold is replayed
  // from the pre-apply live bytes (79b7e4de, this manifest's accepted bytes).
  const WR_PRE = fees.members[WORKFLOW_RPC].accepted_sha256;
  // (The second mortgagee plan, 2026-11-10, moved its hold on to SQL 148; the replay restores the SQL 98 hold.)
  const wrPre = (plan) => { plan.members[WORKFLOW_RPC].expected_live_sha256 = WR_PRE; plan.members[WORKFLOW_RPC].sql_before = SQL98; return plan; };
  const memberEnv = (member) => (member === WORKFLOW_RPC ? applyEnv(member, { CHECKSOPS_EXPECTED_LIVE_MEMBER_SHA256: WR_PRE }) : applyEnv(member));
  const memberDeps = (member, liveOpts = {}) => (member === WORKFLOW_RPC ? applyDeps(member, { sha256: WR_PRE, ...liveOpts }) : applyDeps(member, liveOpts));
  for (const member of [WORKFLOW_RPC, PROVIDERS]) {
    assert.ok(localImports(fs.readFileSync(path.join(API, member), 'utf8'), member).includes(DEPOSITS_GATE), member);
    assert.ok(at(DEPOSITS_GATE) >= 0 && at(DEPOSITS_GATE) < at(member), member);
    assert.equal(PLAN_PRE_VENDOR_API.members[member].sql_before, holdNow(member, SQL98), member);
    await assert.rejects(
      run(memberEnv(member), { ...memberDeps(member).deps, plan: wrPre(structuredClone(PLAN_SQL98_PENDING)) }),
      (error) => error.code === CODES.PRODUCTION_APPROVAL_REQUIRED && error.details.sql_before === SQL98,
      member,
    );
    const held = await run(memberEnv(member), { ...memberDeps(member).deps, plan: wrPre(structuredClone(PLAN_SQL98_LIVE)) });
    assert.equal(held.mutation, false, member);
  }
  assert.equal(PLAN.members[DEPOSITS_GATE].expected_live_sha256, null);
  assert.equal(PLAN.members[DEPOSITS_GATE].sql_before, null);
  assert.equal((await run(applyEnv(DEPOSITS_GATE), applyDeps(DEPOSITS_GATE).deps)).mutation, false);
  // SQL 120 (send-time fees, after SQL 98) now holds the engine; the handlers (profile-update,
  // member-remove) wait on SQL 102, which requires SQL 98 (SQL 98 itself requires SQL 96).
  // (The usage fees plan, 2026-11-10, moved the engine's hold on to SQL 152, which needs SQL 120.)
  assert.equal(PLAN.members[ENGINE].sql_before, (laterPlan(ENGINE)?.sql ?? 'aws/workflows/sql/120_usage_events_at_approval_and_send.sql'));
  assert.equal(PLAN_PRE_VENDOR_API.members[HANDLERS].sql_before, laterPlan(HANDLERS)?.sql ?? SQL102);
  // SQL 102 is recorded live in production since its guarded apply of 2026-10-20 (#1079).
  const pre102 = PLAN.sql_prerequisites[SQL102];
  assert.equal(pre102.verified_live, true);
  assert.match(pre102.evidence, /SSM fdf84b2e-8f53-4e9f-b6a4-37a56054175b/);
  assert.match(pre102.evidence, /#1079/);
  const pin102 = JSON.parse(fs.readFileSync(path.join(ROOT, pre102.pin), 'utf8'));
  assert.equal(pin102.execute, false);
  assert.match(pin102.authorization, /^Applied to production on 2026-10-20; execute is false again/);
  assert.equal(pin102.applied.result, 'applied');
  assert.equal(pin102.applied.apply_ssm_command_id, 'fdf84b2e-8f53-4e9f-b6a4-37a56054175b');
  assert.equal(pin102.filename, SQL102);
  assert.equal(PLAN.members[DESTINATION].sql_before, null, DESTINATION);
  // Collection v2 has since moved on to the fee leg REPLACE, which waits for SQL 145 (its own test).
  assert.equal(PLAN.members[COLLECTION].sql_before, SQL145_FILE, COLLECTION);
  const pre = PLAN.sql_prerequisites[SQL98];
  // SQL 98 is recorded live in production since its guarded apply of 2026-10-19 (#1072).
  assert.equal(pre.verified_live, true);
  assert.match(pre.evidence, /SSM 817865e7-2684-4f87-9f56-e57ed5386add/);
  assert.match(pre.evidence, /#1072/);
  // SQL 96 is recorded live in production since 2026-10-19 (#1064).
  assert.equal(PLAN.sql_prerequisites[SQL96].verified_live, true);
  assert.match(PLAN.sql_prerequisites[SQL96].evidence, /SSM df0acdce-9d1f-401c-a0f6-f6232e5d3f74/);
  const pin = JSON.parse(fs.readFileSync(path.join(ROOT, pre.pin), 'utf8'));
  // SQL 98's production pin is applied (2026-10-19, #1071) and retired; the plan records it verified live.
  assert.equal(pin.execute, false);
  assert.match(pin.authorization, /^Applied to production on 2026-10-19; execute is false again/);
  assert.equal(pin.applied.result, 'applied');
  assert.equal(pin.filename, SQL98);
  assert.equal(pin.source_sha256, sha(SQL98));
  assert.deepEqual(pin.predecessors, ['sql96']);
  assert.equal(pin.expected_live_definition_sha256, 'd64218dc145fc7b55632c7d5cfdef3fdbbb02592a79f6ff339c4814fc4ae6dbc');
  assert.equal(pin.staging_acceptance.ok, true);
  assert.equal(pin.staging_acceptance.reference, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/39085677318');
  const { AUTHORIZED_SQL98_TENANT_FEE_COLLECTION: reg, FEE_COLLECTION_PENDING_SQL_PINS } = await import('../../scripts/deployment-guard/lib/sql-executor-auth.mjs');
  assert.equal(FEE_COLLECTION_PENDING_SQL_PINS.sql98, reg);
  // The staging pin is wave 3 (owner approved); the production pin above is applied and retired.
  const { assertStagingPinState } = await import('./helpers/staging-sql-wave1.mjs');
  assertStagingPinState(assert, 'sql98', reg);
  assert.equal(reg.source_sha256, pin.source_sha256);
  assert.equal(reg.commit, pin.staging_pin_commit);
  assert.deepEqual([...reg.function_identities], pin.function_identities);
  assert.match(fs.readFileSync(path.join(ROOT, SQL98), 'utf8'), /to_regprocedure\('public\.aws_platform_owner_set_tenant_pricing\(uuid, jsonb\)'\) IS NULL/);

  // Held while SQL 98 (the engine) or SQL 102 (the handlers) is not recorded live (the plan before
  // their 2026-10-19 and 2026-10-20 records) ...
  // The engine's plan row now records its applied referral-credit bytes live (2026-10-23), so the holds
  // are replayed from the pre-apply live bytes (338f93e1, the fee branch's accepted bytes): a REPLACE
  // that still has to pass every gate.
  const ENGINE_PRE = fees.members[ENGINE].accepted_sha256;
  // The row has since moved on to SQL 120 (send-fee billing, 2026-10-27); the replay restores the
  // SQL 98 hold it had then.
  const enginePre = (plan) => {
    plan.members[ENGINE].expected_live_sha256 = ENGINE_PRE;
    plan.members[ENGINE].sql_before = SQL98;
    return plan;
  };
  const engineEnv = () => applyEnv(ENGINE, { CHECKSOPS_EXPECTED_LIVE_MEMBER_SHA256: ENGINE_PRE });
  const engineDeps = (liveOpts = {}) => applyDeps(ENGINE, { sha256: ENGINE_PRE, ...liveOpts });
  // The handlers' row likewise records its applied tenant lifecycle bytes live (2026-10-27), so their
  // hold is replayed from the fee branch's accepted bytes (2f8ca3c5) too.
  const HANDLERS_PRE = fees.members[HANDLERS].accepted_sha256;
  const plan102Pending = enginePre(structuredClone(PLAN_SQL98_PENDING));
  plan102Pending.members[HANDLERS].expected_live_sha256 = HANDLERS_PRE;
  // (The Starter Package plan, 2026-11-10, moved the handlers' hold on to SQL 151; the replay restores the SQL 102 hold.)
  plan102Pending.members[HANDLERS].sql_before = SQL102;
  plan102Pending.sql_prerequisites[SQL102] = { ...plan102Pending.sql_prerequisites[SQL102], verified_live: false, evidence: null };
  const handlersEnv = () => applyEnv(HANDLERS, { CHECKSOPS_EXPECTED_LIVE_MEMBER_SHA256: HANDLERS_PRE });
  const handlersDeps = () => applyDeps(HANDLERS, { sha256: HANDLERS_PRE });
  for (const [member, sqlBefore] of [[ENGINE, SQL98], [HANDLERS, SQL102]]) {
    await assert.rejects(
      run(member === ENGINE ? engineEnv() : handlersEnv(), { ...(member === ENGINE ? engineDeps() : handlersDeps()).deps, plan: plan102Pending }),
      (error) => error.code === CODES.PRODUCTION_APPROVAL_REQUIRED && error.details.sql_before === sqlBefore,
      member,
    );
  }
  const with98 = enginePre(structuredClone(PLAN));
  with98.sql_prerequisites[SQL98] = { verified_live: true, evidence: 'test' };
  // ... then the engine still waits for collection-v2 and the destination ...
  await assert.rejects(
    run(engineEnv(), { ...engineDeps({ pending: [COLLECTION] }).deps, plan: with98 }),
    (error) => error.code === CODES.DEPLOYMENT_COLLISION && error.details.pending.includes(COLLECTION),
  );
  // ... and applies once they are live.
  const engine = engineDeps();
  const applied = await run(engineEnv(), { ...engine.deps, plan: with98 });
  assert.equal(applied.mutation, false);
  assert.deepEqual(engine.calls.receipt.owned_member_ops, { replace: [ENGINE], add: [] });

  // collection-v2 and the destination need no SQL. The destination links against live identity-env.mjs
  // (identityEnvFromChecksopsEnv, IDENTITY_ENV_PRODUCTION) and no longer imports provider-flags.mjs.
  assert.ok(!localImports(fs.readFileSync(path.join(API, DESTINATION), 'utf8'), DESTINATION).includes('provider-flags.mjs'));
  assert.ok(localImports(fs.readFileSync(path.join(API, DESTINATION), 'utf8'), DESTINATION).includes('identity-env.mjs'));
  // Collection v2 now waits for SQL 145 (fee leg API): its replay runs on a plan copy that records SQL 145 live.
  const collection = await run(applyEnv(COLLECTION), withSql145(COLLECTION, applyDeps(COLLECTION).deps));
  assert.equal(collection.mutation, false);
  const destination = await run(applyEnv(DESTINATION), applyDeps(DESTINATION).deps);
  assert.equal(destination.mutation, false);
  await assert.rejects(
    run(applyEnv(DESTINATION), applyDeps(DESTINATION, { sources: { 'identity-env.mjs': "export const IDENTITY_ENV_PRODUCTION = 'production';\n" } }).deps),
    (error) => error.code === CODES.DEPLOYMENT_COLLISION
      && error.details.problems.some((row) => row === 'identity-env.mjs does not export identityEnvFromChecksopsEnv'),
  );
});

test('linkProblems refuses a member whose new bytes drop a name a live file imports (static or dynamic)', async () => {
  const { linkProblems, namedImports } = await import('../../scripts/deployment-guard/github-production-lambda-overlay.mjs');
  const live = {
    'app-services.mjs': "import { handleA, handleB } from './x.mjs';\nexport const route = 1;\n",
    'providers/caller-user.mjs': "export const go = async () => { const { isPlatformAdmin } = await import('../x.mjs'); return isPlatformAdmin; };\n",
    'x.mjs': 'export const handleA = 1; export const handleB = 2; export const isPlatformAdmin = 3;\n',
  };
  // The new x.mjs keeps every name: links.
  assert.deepEqual(linkProblems('x.mjs', 'export const handleA = 1; export const handleB = 2; export async function isPlatformAdmin() {}\n', live), []);
  // Dropping a statically imported name is refused.
  const dropStatic = linkProblems('x.mjs', 'export const handleA = 1; export const isPlatformAdmin = 3;\n', live);
  assert.deepEqual(dropStatic, ['app-services.mjs imports handleB from x.mjs, which the new bytes drop']);
  // Dropping a name a live file takes through a destructured dynamic import is refused too.
  const dropDynamic = linkProblems('x.mjs', 'export const handleA = 1; export const handleB = 2;\n', live);
  assert.deepEqual(dropDynamic, ['providers/caller-user.mjs imports isPlatformAdmin from x.mjs, which the new bytes drop']);
  // The new member's own dynamic imports must exist in the live modules.
  const forward = linkProblems('y.mjs', "export const f = async () => { const { missingName } = await import('./x.mjs'); };\n", live);
  assert.deepEqual(forward, ['x.mjs does not export missingName']);
  assert.deepEqual(namedImports("const { a, b: c } = await import('./z.mjs');", 'dir/m.mjs'), [{ module: 'dir/z.mjs', names: ['a', 'b'] }]);
});

test('namedImports fails closed on a binding it cannot read', async () => {
  const { namedImports } = await import('../../scripts/deployment-guard/github-production-lambda-overlay.mjs');
  for (const src of [
    "const { a = 1 } = await import('./x.mjs');",
    "const { a: { b } } = await import('./x.mjs');",
    "const { ...rest } = await import('./x.mjs');",
    "import { a /* b */ } from './x.mjs';",
  ]) {
    assert.throws(() => namedImports(src, 'm.mjs'), (error) => error.code === CODES.DEPLOYMENT_COLLISION && /cannot verify imported names/.test(error.message), src);
  }
  assert.deepEqual(namedImports("import { a, b as c } from './x.mjs';", 'm.mjs'), [{ module: 'x.mjs', names: ['a', 'b'] }]);
});

test('live reconciliation 2026-10-19: ten members expect the bytes inspect run 39179890402 recorded live', async () => {
  const FX = 'aws/tests/fixtures';
  const RELEASE = `${FX}/production-release-lock-pin-manifest-2026-10-17.json`;
  const FEES = `${FX}/production-fee-collection-pin-manifest-2026-10-17.json`;
  const ONBOARDING = `${FX}/production-checkalt-onboarding-manifest-2026-10-15.json`;
  const REGISTER = 'providers/production/checkalt-register.mjs';
  // member -> [pre-apply bytes the plan expected, live bytes (2026-10-19), plan manifest, manifest that applied them]
  const RECONCILED = {
    'workflow-rpc.mjs': ['9a630bdb5d3b42a411e7fe4043d4e4d5eb1f2e3f59b4ed1066e72351333cd075', '37cab8d6aac8ee1d9af70481b29dcda1e108904b68a2bc8e525d444e60ddf907', FEES, `${FX}/production-check-case-tenant-scope-manifest-2026-10-16.json`],
    'providers/parity/checkalt-functions.mjs': ['3d6a0495dbd797ce59ef8b553a074acdff6fd6c557a27a502587f0fa728954a7', '31e08908e587aa21552f2f6dd1a2a7bbacca88e08d4febbaf64f3368f3511357', RELEASE, `${FX}/production-checkalt-parity-functions-manifest-2026-10-15.json`],
    'homeowner.mjs': ['f9f993a71ea55f98681931e6d51ae283c0da84cde8e39e659db52b08a3c11897', '0cb700f158e01e8bf8ef5d02808fd8dd96c3710a2eebcee650db01dcc6717a95', RELEASE, `${FX}/production-review-followups-manifest-2026-10-16.json`],
    'write-signature.mjs': ['dee6b7d507d25853cc95a3de104c0c2b60bd0a87595c0976beb7fa23bc52db26', '867ab4e06cb1cda29802f1463f9af6c731898738e42d748da14b1780f7ad8b9c', RELEASE, `${FX}/production-signature-request-repairs-manifest-2026-10-15.json`],
    'email-branding.mjs': ['54cb79d1a62e9b62618d54c0f1e86e8ec43d9e1860a77bec32adde171a7b88cb', 'f248bc3fa04fdaa5221275c5812567dd701c19fd5b834e6ea391e84655d49fc0', RELEASE, `${FX}/production-signature-request-repairs-manifest-2026-10-15.json`],
    'esign.mjs': ['7c60b6462f7e0caa21800481a68735a44fc38bde19d74f78c64bc5ca97956b74', '953ef45cb9f79e4cec5309feb971490162ac23df1b5721c025da6f7a63f40b83', RELEASE, `${FX}/production-signature-request-repairs-manifest-2026-10-15.json`],
    'app-services.mjs': ['cce9d0ff48ce7644083e5aa04aec77c5100246b93a440c20ddb1ba5701bcc0c5', '51b2b4dc86b009dac49fc24ecbb412fe66a6e470f0173b4e5249fb3eaf7907fa', RELEASE, `${FX}/production-homeowner-signing-links-manifest-2026-10-15.json`],
    'write-allowlist.mjs': ['0fdc95bd7be8137d87f581ba3468d04c9581edf20933fec39dc4872076d4fea0', '9fdce9c64e5750de88a0dc2360a1383168c3f79fe20c90312689d9f74ed655b7', RELEASE, `${FX}/production-review-financial-edits-manifest-2026-10-16.json`],
    'write-check-workflow.mjs': ['d9a9ce68d10691fdb21e5050de532d918017497d69e5c4278d6ecd3b06634c76', '1f5e9444afc2bf193110e48c05447af4a26346d69445abc8f96e8e1e29be787d', RELEASE, `${FX}/production-review-financial-edits-manifest-2026-10-16.json`],
    // ADD accepted and applied by the Check Alt production onboarding (6f1c77c18); now a REPLACE.
    [REGISTER]: [null, '2264e34cc1d824d5f1c3a89c822a489bb35f90fc85b0ed90f68ebdbd1117b501', ONBOARDING, null],
  };
  const readJson = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
  assert.match(PLAN.notes, /inspect run 39179890402/);
  assert.equal(Object.keys(RECONCILED).length, 10);
  // homeowner.mjs moved on: its c51ea27a release bytes went live (inspect run 39828391789,
  // ALREADY_ACCEPTED) and the plan row replaced them for the pre-claim upload (1fa4950c, observed live by
  // the production rebuild inspect run 40741101459); the row now replaces those for the homeowner upload
  // status (next tests).
  // workflow-rpc.mjs moved on the same way: its fee-branch 79b7e4de bytes went live (inspect run
  // 39935902507, ALREADY_ACCEPTED), the plan row replaced them for the Refer & Earn routes, and production
  // run 39942182669 applied those (6902fe6f); production run 40618897308 then replaced them for the
  // Mortgage Desk return (acb5fc06), and production run 41190658796 (2026-10-31) replaced those for the
  // Loss Draft escrow records and file close (0e77f1f6, now recorded live).
  // write-allowlist.mjs and write-check-workflow.mjs moved on too: their release bytes went live with
  // the 2026-10-21 production rebuilds, and production runs 40189236116 and 40189657073 replaced them
  // for the stakeholder settings edit (1fc4a43e and e1227c96); production run 41903718714 (2026-11-04)
  // then replaced write-allowlist.mjs for the mortgage company editor (4eb9c025), and production run 42057609583
  // (2026-11-05) for the mortgage company delete (3f9259d2); production runs 42881220799 and 42881616413
  // (2026-11-10) replaced both for the Mortgage Desk send (8c2a6886 and e11a5a0e, recorded applied).
  const MOVED_ON = {
    // Production run 40930253261 (2026-10-29) applied the homeowner upload status bytes (ea522429), and
    // production run 40979800002 (2026-10-30) replaced them with the homeowner portal signing bytes.
    'homeowner.mjs': { accepted: 'c51ea27a37a72b18aed7881ae349212257b790e6ff400cbe675949574504a80c', liveNow: 'd7117e18fb42efb0ab6cf2b1847b2d57f22878927ceda5155d4165dcd1f442a2' },
    'write-allowlist.mjs': { accepted: '5f84c5634190ebade1ee6ae10d3420e09548efac78f2a72eb98886d2f0341189', liveNow: '8c2a688652feec4bb97eb7032a0f5d3b6a1661a4d8e99c73f255ed6161a80e21' },
    'write-check-workflow.mjs': { accepted: 'fa2c6aef0e4e6c8713f60a24804309b4cf7f9e4b9d69a379498ef9acaf621fc2', liveNow: 'e11a5a0ec86b43f67c320e8ec6ec09d4ca7e9c0392e2529b8a39d8574bc4ff78' },
    // workflow-rpc.mjs: production run 42912070859 (2026-11-10) replaced the Loss Draft escrow close bytes (0e77f1f6)
    // for the second mortgagee link (b2976326, recorded applied).
    // (production run 43038036742, 2026-11-11, then replaced those for the deposit after payout bytes, 44874858, recorded applied;
    // production run 43548581455, 2026-11-14, replaced those for the vendor payments API bytes, 6ec0fd5a, recorded applied;
    // production run 43645128104, 2026-11-14, replaced those for the desk monitoring and relink bytes, 72eed9c7, recorded applied).
    'workflow-rpc.mjs': { accepted: '79b7e4de653eb9d391afca9d27769b3b7c8e3d10d67af43e829ee32398797485', liveNow: '72eed9c7108f77874b11c549ff39e2fc0205d54271eb1cfcd68f076e103ccb77' },
    // app-services.mjs moved on too: its daab02f7 release bytes were live (the order gate of production
    // run 40577608750), and production run 40621229388 replaced them for the Mortgage Desk return email
    // route (d1faa212); production run 40778196802 then replaced those for the Mortgage Desk e-sign route
    // (dd6e1797); the fourth production rebuild (apply run 41469896446, VERIFIED 2026-11-02) then put the wallet
    // funding settings route bytes live (e63cfe2d, the rebuild section's accepted), and production run 42105010522
    // (2026-11-05, recorded 2026-11-10) replaced them with the public demo request bytes (1cb62ccc); production run
    // 42879179121 (2026-11-10) replaced those with the external disbursement router bytes (8b91a644, recorded applied).
    'app-services.mjs': { accepted: 'daab02f7199fef3a66b727ed0ac4ebc8315c675ea9b5025f18c1a53b197555f7', liveNow: EXTERNAL_DISBURSEMENT_ROUTER_BYTES },
    // checkalt-register.mjs moved on: its 8f06c079 onboarding re-pin went live (read-only production
    // overlay inspect run 41045502925, 2026-10-30; the applying run is not identified), and production run
    // 41047251544 (2026-10-30) replaced it with the deposit account change step-up (finding 13, d011e50b);
    // production run 41156679208 (2026-10-31) replaced those with the SQL 132 lockout bytes (bea07991, now
    // recorded live).
    [REGISTER]: { accepted: '8f06c079293a5e495043e87ad0d5aa6c01aa3fda182957efb745efa3c855f870', liveNow: 'bea07991f94e02e6de7ce1f724cef7d7833989ebe5e960b7025c0fbb4d97ee12' },
  };
  for (const [member, [before, live, manifestRel, appliedRel]] of Object.entries(RECONCILED)) {
    if (MOVED_ON[member]) {
      assert.equal(readJson(manifestRel).members[member].live_sha256, live, member);
      assert.equal(readJson(manifestRel).members[member].accepted_sha256, MOVED_ON[member].accepted, member);
      // (Read as it stood before the ACH authorization route plan (2026-11-19, planning only), which moved app-services.mjs on.)
      assert.equal(PLAN_PRE_ACH.members[member].expected_live_sha256, MOVED_ON[member].liveNow, member);
      continue;
    }
    const row = PLAN.members[member];
    assert.equal(row.operation, 'replace', member);
    assert.equal(row.expected_live_sha256, live, member);
    assert.notEqual(row.accepted_sha256, live, member);
    assert.equal(sha(`aws/functions/api/${member}`), row.accepted_sha256, member);
    assert.equal(row.manifest, manifestRel, member);
    const manifestRow = readJson(manifestRel).members[member];
    assert.equal(manifestRow.live_sha256, live, member);
    assert.equal(manifestRow.operation, 'replace', member);
    if (appliedRel) {
      // The live bytes are exactly what the earlier guarded production deploy accepted.
      const applied = readJson(appliedRel).members[member];
      assert.equal(applied.accepted_sha256, live, member);
      assert.equal(applied.live_sha256, before, member);
      const releaseRow = readJson(RELEASE).members[member];
      assert.equal(releaseRow.live_sha256, live, member);
      assert.equal(releaseRow.previous_manifest, appliedRel, member);
      assert.equal(releaseRow.supersedes_unapplied_manifest, undefined, member);
    }
    // Inspect accepts the recorded live bytes and refuses the stale pre-apply bytes.
    const inspect = { ...ENV, CHECKSOPS_PRODUCTION_DEPLOY_MODE: 'inspect', CHECKSOPS_PRODUCTION_OVERLAY_MEMBER: member };
    const ready = await run(inspect, { root: ROOT, inspectLive: liveFor(member) });
    assert.equal(ready.state, 'READY', member);
    assert.equal(ready.mutation, false, member);
    if (before) {
      await assert.rejects(
        run(inspect, { root: ROOT, inspectLive: liveFor(member, { sha256: before }) }),
        (error) => error.code === CODES.SOURCE_RECONCILIATION_REQUIRED,
        member,
      );
    }
  }
  // The row moved on again (SQL 132 lockout) and keeps SQL 81, its recorded dependency.
  assert.equal(PLAN.members[REGISTER].sql_before, 'aws/workflows/sql/81_checkalt_production_register.sql');
  // The row now names the SQL 132 lockout applied record (production run 41156679208).
  assert.equal(PLAN.members[REGISTER].manifest, LOCKOUT_APPLIED_REL);
});

test('Check Alt approve reconcile history: four REPLACE members, status-read and poll before submit', async () => {
  const STATUS_READ = 'providers/production/checkalt-status-read.mjs';
  const POLL = 'providers/production/checkalt-poll.mjs';
  const SUBMIT = 'providers/production/checkalt-submit.mjs';
  const APPROVE = 'providers/production/checkalt-approve.mjs';
  const MANIFEST_REL = 'aws/tests/fixtures/production-checkalt-approve-reconcile-history-manifest-2026-10-22.json';
  // Main's bytes at 008af40e2, live since the third full-package rebuild (production run 39669873076).
  const LIVE = {
    [STATUS_READ]: '10ac13a3c6c58df43d1a1dafbd8e0415c487125b2132b1cbc1caf9c3a0d18dee',
    [POLL]: 'cd083282e328caadb1b38598aa5f15ae7eda41708978afd06094ff62a24e4e56',
    [SUBMIT]: '68b0b9a8406ac1ea6ee39641eefc4fc3522d2ca6f4de0f5d8f2b46f1bff67f7d',
    [APPROVE]: 'd2aec271955373ec24cace5bf3b08116b26511aed30810499e5e15d439f9b161',
  };
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, MANIFEST_REL), 'utf8'));
  assert.equal(manifest.deploy_authorized, false);
  assert.match(manifest.notes, /run 39669873076/);
  // Submit was re-pinned after this deploy (Check Alt auto-approve always on, 2026-10-22):
  // this manifest still records its 68b0b9a8 -> 955b27e4 replace; the plan row moved on.
  assert.deepEqual(manifest.members[SUBMIT], {
    live_sha256: LIVE[SUBMIT],
    accepted_sha256: '955b27e43eea1a1aea38fc888e9e8152a248306458fd70a6d02c2cda4232e2ba',
    operation: 'replace',
  });
  // The always-on replace then started from exactly these bytes (and its bytes are what Option A replaces).
  const alwaysOn = JSON.parse(fs.readFileSync(path.join(ROOT, 'aws/tests/fixtures/production-checkalt-auto-approve-always-on-manifest-2026-10-22.json'), 'utf8'));
  assert.equal(alwaysOn.members[SUBMIT].live_sha256, manifest.members[SUBMIT].accepted_sha256);
  const optionA = JSON.parse(fs.readFileSync(path.join(ROOT, 'aws/tests/fixtures/production-checkalt-auto-approve-option-a-manifest-2026-10-24.json'), 'utf8'));
  assert.equal(optionA.members[SUBMIT].live_sha256, alwaysOn.members[SUBMIT].accepted_sha256);
  // Poll was re-pinned after this deploy (Check Alt scheduled status check, 2026-10-22):
  // this manifest still records its cd083282 -> b7a2a7f9 replace; the plan row moved on.
  assert.deepEqual(manifest.members[POLL], {
    live_sha256: LIVE[POLL],
    accepted_sha256: 'b7a2a7f9b33913625d454630939e1df3c2fe44aebbaca77f944f22e6a95af51e',
    operation: 'replace',
  });
  // The next poll replace (scheduled status check) started from exactly these bytes.
  const scheduledManifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'aws/tests/fixtures/production-checkalt-scheduled-reconcile-manifest-2026-10-22.json'), 'utf8'));
  assert.equal(scheduledManifest.members[POLL].live_sha256, manifest.members[POLL].accepted_sha256);
  const REPINNED = new Set([SUBMIT, POLL]);
  for (const [name, live] of Object.entries(LIVE)) {
    if (REPINNED.has(name)) continue;
    const row = PLAN.members[name];
    assert.equal(row.operation, 'replace', name);
    assert.equal(row.manifest, MANIFEST_REL, name);
    assert.equal(row.sql_before, null, name);
    assert.equal(row.expected_live_sha256, live, name);
    assert.equal(row.accepted_sha256, sha(`aws/functions/api/${name}`), name);
    assert.notEqual(row.accepted_sha256, live, name);
    assert.deepEqual(manifest.members[name], { live_sha256: live, accepted_sha256: row.accepted_sha256, operation: 'replace' }, name);
    assert.equal(approvalPhrase(name), `DEPLOY ${name} TO PRODUCTION`);
  }
  // The release 2026-10-17 pre-deploy values for submit and approve stay recorded in that manifest.
  const release = JSON.parse(fs.readFileSync(path.join(ROOT, 'aws/tests/fixtures/production-release-lock-pin-manifest-2026-10-17.json'), 'utf8'));
  assert.equal(release.members[SUBMIT].live_sha256, 'dd164667b1968cd487cf82b908ac3b8f2763152e700c649b53620e70425388d2');
  assert.equal(release.members[APPROVE].live_sha256, '4f19b9a7d582fd4132e7a9b6f65180268ccf41100e733ec63ba7bcf761f331ba');
  // Order: status-read (allow-list) -> poll (exports resolveSsoKey) -> submit (imports it) -> approve.
  const at = (name) => PLAN.order.indexOf(name);
  assert.ok(at(STATUS_READ) >= 0 && at(STATUS_READ) < at(POLL) && at(POLL) < at(SUBMIT) && at(SUBMIT) < at(APPROVE));
  assert.ok(localImports(fs.readFileSync(path.join(API, SUBMIT), 'utf8'), SUBMIT).includes(POLL));
  assert.ok(localImports(fs.readFileSync(path.join(API, POLL), 'utf8'), POLL).includes(STATUS_READ));
  for (const name of Object.keys(LIVE).filter((member) => !REPINNED.has(member))) {
    const ready = await run({ ...ENV, CHECKSOPS_PRODUCTION_DEPLOY_MODE: 'inspect', CHECKSOPS_PRODUCTION_OVERLAY_MEMBER: name }, { root: ROOT, inspectLive: liveFor(name) });
    assert.equal(ready.state, 'READY', name);
    assert.equal(ready.mutation, false, name);
  }
  // Submit refuses to link against a live poll that does not export resolveSsoKey yet.
  // The submit row now records its applied Option A bytes live (2026-10-24), so the check is replayed
  // from the pre-apply live bytes (d35e7841, the always-on accepted bytes): a REPLACE that still has to link.
  const oldPoll = fs.readFileSync(path.join(API, POLL), 'utf8')
    .replace('export async function resolveSsoKey(', 'async function resolveSsoKey(');
  const SUBMIT_PRE = alwaysOn.members[SUBMIT].accepted_sha256;
  const submitPre = structuredClone(PLAN);
  submitPre.members[SUBMIT].expected_live_sha256 = SUBMIT_PRE;
  await assert.rejects(
    run(
      applyEnv(SUBMIT, { CHECKSOPS_EXPECTED_LIVE_MEMBER_SHA256: SUBMIT_PRE }),
      { ...applyDeps(SUBMIT, { sha256: SUBMIT_PRE, sources: { [POLL]: oldPoll } }).deps, plan: submitPre },
    ),
    (error) => error.code === CODES.DEPLOYMENT_COLLISION
      && error.details.problems.some((row) => row === `${POLL} does not export resolveSsoKey`),
  );
});

test('Check Alt auto-approve always on: checkalt-submit.mjs REPLACE expects the bytes PR #1151 put live', async () => {
  const SUBMIT = 'providers/production/checkalt-submit.mjs';
  const POLL = 'providers/production/checkalt-poll.mjs';
  const MANIFEST_REL = 'aws/tests/fixtures/production-checkalt-auto-approve-always-on-manifest-2026-10-22.json';
  // Guarded production apply run 39778247008 (PR #1151); read-only production inspect run 39778871528.
  const LIVE = '955b27e43eea1a1aea38fc888e9e8152a248306458fd70a6d02c2cda4232e2ba';
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, MANIFEST_REL), 'utf8'));
  assert.equal(manifest.workstream_id, 'checkalt-auto-approve-always-on');
  assert.equal(manifest.deploy_authorized, false);
  assert.match(manifest.notes, /apply run 39778247008/);
  assert.match(manifest.notes, /inspect run 39778871528/);
  assert.match(PLAN.notes, /inspect run 39778871528/);
  // Submit was re-pinned before this replace was applied (Check Alt auto-approve Option A, 2026-10-24):
  // this manifest still records its 955b27e4 -> d35e7841 replace; the plan row moved on.
  assert.deepEqual(Object.keys(manifest.members), [SUBMIT]);
  assert.deepEqual(manifest.members[SUBMIT], {
    live_sha256: LIVE,
    accepted_sha256: 'd35e784179f98c2580ab2088aa4204340b727161eab55f301b91230daec19d69',
    operation: 'replace',
  });
  const row = PLAN.members[SUBMIT];
  assert.equal(row.operation, 'replace');
  assert.notEqual(row.manifest, MANIFEST_REL);
  // The always-on bytes went live (inspect run 40052246065); the Option A replace started from them.
  const optionA = JSON.parse(fs.readFileSync(path.join(ROOT, 'aws/tests/fixtures/production-checkalt-auto-approve-option-a-manifest-2026-10-24.json'), 'utf8'));
  assert.equal(optionA.members[SUBMIT].live_sha256, manifest.members[SUBMIT].accepted_sha256);
  assert.equal(approvalPhrase(SUBMIT), `DEPLOY ${SUBMIT} TO PRODUCTION`);
  assert.ok(PLAN.order.indexOf(POLL) < PLAN.order.indexOf(SUBMIT));
  assert.ok(localImports(fs.readFileSync(path.join(API, SUBMIT), 'utf8'), SUBMIT).includes(POLL));
  // The pre-#1151 bytes are no longer an accepted live state.
  await assert.rejects(
    run({ ...ENV, CHECKSOPS_PRODUCTION_DEPLOY_MODE: 'inspect', CHECKSOPS_PRODUCTION_OVERLAY_MEMBER: SUBMIT }, { root: ROOT, inspectLive: liveFor(SUBMIT, { sha256: '68b0b9a8406ac1ea6ee39641eefc4fc3522d2ca6f4de0f5d8f2b46f1bff67f7d' }) }),
    (error) => error.code === CODES.SOURCE_RECONCILIATION_REQUIRED,
  );
});

test('Check Alt auto-approve Option A: checkalt-submit.mjs expected_live records the bytes production run 40054316712 applied', async () => {
  const SUBMIT = 'providers/production/checkalt-submit.mjs';
  const POLL = 'providers/production/checkalt-poll.mjs';
  const MANIFEST_REL = 'aws/tests/fixtures/production-checkalt-auto-approve-option-a-manifest-2026-10-24.json';
  const APPLIED_REL = 'aws/tests/fixtures/production-checkalt-auto-approve-option-a-applied-manifest-2026-10-24.json';
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, MANIFEST_REL), 'utf8'));
  const applied = JSON.parse(fs.readFileSync(path.join(ROOT, APPLIED_REL), 'utf8'));
  // Always-on bytes, live in production before the apply: read-only production overlay inspect run 40052246065.
  const BEFORE = 'd35e784179f98c2580ab2088aa4204340b727161eab55f301b91230daec19d69';
  // Option A bytes, live after production apply run 40054316712 (post-apply inspect run 40055825626).
  const LIVE = '1b98060beb0645f31dabd7d366d914c95017028b993b01093de0c4d1422e47d1';
  // PR #1151 bytes (apply run 39778247008), no longer live.
  const PRE_ALWAYS_ON = '955b27e43eea1a1aea38fc888e9e8152a248306458fd70a6d02c2cda4232e2ba';
  // (The row has moved on once more, to the Check Alt sign-in before the claim REPLACE, 2026-11-24, planning only:
  // it is read as it stood before that plan.)
  const row = authBeforeAttemptPre(structuredClone(PLAN)).members[SUBMIT];
  for (const runId of ['40052246065', '40054175726', '40054260101', '40054316712', '40055825626']) {
    assert.match(PLAN.notes, new RegExp(runId), runId);
    assert.match(applied.notes, new RegExp(`run ${runId}`), runId);
  }
  assert.equal(applied.workstream_id, 'production-checkalt-auto-approve-option-a-applied');
  assert.equal(applied.deploy_authorized, false);
  assert.deepEqual(Object.keys(applied.members), [SUBMIT]);
  assert.deepEqual(applied.members[SUBMIT], { live_sha256: LIVE, accepted_sha256: LIVE, operation: 'replace', previous_manifest: MANIFEST_REL });
  // The Option A manifest keeps the pre-apply record.
  assert.equal(manifest.workstream_id, 'checkalt-auto-approve-option-a');
  assert.equal(manifest.deploy_authorized, false);
  assert.match(manifest.notes, /Yes option A/);
  assert.match(manifest.notes, /inspect run 40052246065/);
  assert.deepEqual(Object.keys(manifest.members), [SUBMIT]);
  assert.deepEqual(manifest.members[SUBMIT], { live_sha256: BEFORE, accepted_sha256: LIVE, operation: 'replace' });
  assert.match(PLAN.notes, /Check Alt auto-approve Option A/);
  // The row has moved on: the Check Alt hold Option 1 plan (2026-11-02) REPLACEd these applied bytes
  // (production run 41535714283) and names its applied record (its own tests below).
  const OPTION1_REL = 'aws/tests/fixtures/production-checkalt-hold-option1-manifest-2026-11-02.json';
  const OPTION1_APPLIED_REL = 'aws/tests/fixtures/production-checkalt-hold-option1-applied-manifest-2026-11-02.json';
  const option1 = JSON.parse(fs.readFileSync(path.join(ROOT, OPTION1_REL), 'utf8'));
  assert.equal(row.operation, 'replace');
  assert.equal(row.manifest, OPTION1_APPLIED_REL);
  assert.equal(option1.members[SUBMIT].previous_manifest, APPLIED_REL);
  assert.equal(row.sql_before, null);
  assert.equal(row.expected_live_sha256, row.accepted_sha256);
  assert.notEqual(row.accepted_sha256, LIVE);
  assert.equal(approvalPhrase(SUBMIT), `DEPLOY ${SUBMIT} TO PRODUCTION`);
  assert.ok(PLAN.order.indexOf(POLL) < PLAN.order.indexOf(SUBMIT));
  assert.ok(localImports(fs.readFileSync(path.join(API, SUBMIT), 'utf8'), SUBMIT).includes(POLL));
  const inspect = { ...ENV, CHECKSOPS_PRODUCTION_DEPLOY_MODE: 'inspect', CHECKSOPS_PRODUCTION_OVERLAY_MEMBER: SUBMIT };
  for (const stale of [LIVE, BEFORE, PRE_ALWAYS_ON]) {
    await assert.rejects(
      run(inspect, { root: ROOT, inspectLive: liveFor(SUBMIT, { sha256: stale }) }),
      (error) => error.code === CODES.SOURCE_RECONCILIATION_REQUIRED,
      stale,
    );
  }
});

test('Check Alt hold Option 1 (owner 2026-11-02): checkalt-submit.mjs REPLACE from the applied Option A bytes, no SQL; production run 41535714283 applied it', async () => {
  const SUBMIT = 'providers/production/checkalt-submit.mjs';
  const REL = 'aws/tests/fixtures/production-checkalt-hold-option1-manifest-2026-11-02.json';
  const APPLIED_REL = 'aws/tests/fixtures/production-checkalt-hold-option1-applied-manifest-2026-11-02.json';
  const PREVIOUS = 'aws/tests/fixtures/production-checkalt-auto-approve-option-a-applied-manifest-2026-10-24.json';
  // The Option A bytes, applied 2026-10-24 (production run 40054316712).
  const LIVE = '1b98060beb0645f31dabd7d366d914c95017028b993b01093de0c4d1422e47d1';
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, REL), 'utf8'));
  // The row has moved on to the Check Alt sign-in before the claim REPLACE (2026-11-24, planning only) from the bytes
  // this plan applied: the row is read as it stood before that plan, and those applied bytes stand for main's.
  // (Applied 2026-11-24, production run 45487777493: the applied record is read back to the plan it applied.)
  const authMovedOn = CHECKALT_AUTH_BEFORE_ATTEMPT_RELS.includes(PLAN.members[SUBMIT].manifest);
  const onMain = sha(`aws/functions/api/${SUBMIT}`);
  const accepted = authMovedOn ? CHECKALT_SUBMIT_APPLIED_BYTES : onMain;
  const row = authBeforeAttemptPre(structuredClone(PLAN)).members[SUBMIT];
  assert.notEqual(accepted, LIVE);
  assert.equal(manifest.workstream_id, 'checkalt-hold-option1');
  assert.equal(manifest.deploy_authorized, false);
  assert.match(manifest.authorization, /^Pending owner review/);
  assert.match(manifest.notes, /Option 1/);
  assert.match(manifest.notes, /SSM 8a7dd73f-a20a-4acc-b68b-71ee4283711a/);
  assert.deepEqual(manifest.members, { [SUBMIT]: { live_sha256: LIVE, accepted_sha256: accepted, operation: 'replace', previous_manifest: PREVIOUS } });
  const previous = JSON.parse(fs.readFileSync(path.join(ROOT, PREVIOUS), 'utf8')).members[SUBMIT];
  assert.deepEqual([previous.live_sha256, previous.accepted_sha256], [LIVE, LIVE], 'the previous manifest is its applied record');
  // Applied 2026-11-02: the row records the applied bytes live and names the applied record.
  assert.deepEqual(row, { operation: 'replace', accepted_sha256: accepted, expected_live_sha256: accepted, sql_before: null, manifest: APPLIED_REL });
  assert.ok(PLAN.notes.includes(`Check Alt hold Option 1 (2026-11-02, owner "Option 1"): REPLACE ${SUBMIT} ${LIVE.slice(0, 8)} -> ${accepted.slice(0, 8)}`));
  assert.equal(resolvePlannedMember(SUBMIT, { root: ROOT, plan: PLAN }).ok, true);
  const inspect = { ...ENV, CHECKSOPS_PRODUCTION_DEPLOY_MODE: 'inspect', CHECKSOPS_PRODUCTION_OVERLAY_MEMBER: SUBMIT };
  // Before the apply, the planned row took the Option A applied bytes as READY.
  // (Replayed with main's bytes, as other replays are: the guard accepts only main's bytes.)
  const before = structuredClone(PLAN);
  before.members[SUBMIT] = { ...row, accepted_sha256: onMain, expected_live_sha256: LIVE, manifest: REL };
  const ready = await run(inspect, { root: ROOT, plan: before, inspectLive: liveFor(SUBMIT, { sha256: LIVE, plan: before }) });
  assert.equal(ready.state, 'READY');
  if (authMovedOn) {
    // The bytes this plan applied were the sign-in before the claim REPLACE's expected live bytes: READY for it as it
    // stood before its apply (production run 45487777493), and main's bytes ALREADY_ACCEPTED.
    const beforeAuthApply = authBeforeAttemptRecordPre(structuredClone(PLAN));
    assert.equal(beforeAuthApply.members[SUBMIT].expected_live_sha256, accepted);
    assert.equal((await run(inspect, { root: ROOT, plan: beforeAuthApply, inspectLive: liveFor(SUBMIT, { sha256: accepted }) })).state, 'READY');
    assert.equal((await run(inspect, { root: ROOT, inspectLive: liveFor(SUBMIT, { sha256: onMain }) })).state, 'ALREADY_ACCEPTED');
  } else {
    const done = await run(inspect, { root: ROOT, inspectLive: liveFor(SUBMIT, { sha256: accepted }) });
    assert.equal(done.state, 'ALREADY_ACCEPTED');
  }
  for (const other of [LIVE, 'c'.repeat(64)]) {
    await assert.rejects(
      run(inspect, { root: ROOT, inspectLive: liveFor(SUBMIT, { sha256: other }) }),
      (error) => error.code === CODES.SOURCE_RECONCILIATION_REQUIRED,
      other,
    );
  }
  const applied = JSON.parse(fs.readFileSync(path.join(ROOT, APPLIED_REL), 'utf8'));
  assert.equal(applied.workstream_id, 'checkalt-hold-option1-applied');
  assert.equal(applied.deploy_authorized, false);
  assert.match(applied.authorization, /^Record only/);
  assert.deepEqual(applied.members, { [SUBMIT]: { live_sha256: accepted, accepted_sha256: accepted, operation: 'replace', previous_manifest: REL } });
  assert.ok(applied.notes.includes(`"DEPLOY ${SUBMIT} TO PRODUCTION"`));
  for (const evidence of ['41535714283', '41535567459', '41534326934', 'd282dc1f-38c4-4c6e-8d5b-ad88c1cf9e41']) {
    assert.ok(applied.notes.includes(evidence), evidence);
    assert.ok(PLAN.notes.includes(evidence), evidence);
  }
  const source = fs.readFileSync(path.join(API, SUBMIT), 'utf8');
  assert.match(source, /export const depositHoldReason = /);
  assert.match(source, /'held_risk_decline'/);
});

test('Check Alt scheduled status check: poll, status-reconcile, scheduled REPLACE the bytes found in the live package', async () => {
  const POLL = 'providers/production/checkalt-poll.mjs';
  const RECONCILE = 'providers/production/checkalt-status-reconcile.mjs';
  const SCHEDULED = 'scheduled.mjs';
  const MANIFEST_REL = 'aws/tests/fixtures/production-checkalt-scheduled-reconcile-manifest-2026-10-22.json';
  // Members of the live package (lambda:GetFunction, CodeSha256 L1s1+KyN4s/4nSgniwePGsv4NrjBdJwrv3Id1QRMEO0=,
  // 2026-10-22 14:18Z); each equals main at ea9b36500. Poll b7a2a7f9 is the reconcile-history accepted bytes.
  const LIVE = {
    [POLL]: 'b7a2a7f9b33913625d454630939e1df3c2fe44aebbaca77f944f22e6a95af51e',
    [RECONCILE]: 'e3ee3d433b5fae826311709b6cb142fdee308e2770047e532c450d16675785b5',
    [SCHEDULED]: '4b06d4cd578720a3996dc090cc396bda273c8de07e80cd7064d755af2b214abb',
  };
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, MANIFEST_REL), 'utf8'));
  assert.equal(manifest.workstream_id, 'checkalt-scheduled-reconcile-bank-deposits');
  assert.equal(manifest.deploy_authorized, false);
  assert.match(manifest.notes, /L1s1\+KyN4s\/4nSgniwePGsv4NrjBdJwrv3Id1QRMEO0=/);
  assert.match(PLAN.notes, /Check Alt scheduled status check/);
  assert.deepEqual(Object.keys(manifest.members), [POLL, RECONCILE, SCHEDULED]);
  for (const [name, live] of Object.entries(LIVE)) {
    if (name === POLL) {
      // Poll moved on to the time-budget bytes (next test); this manifest keeps its record.
      assert.deepEqual(manifest.members[name], { live_sha256: live, accepted_sha256: 'b2e7faa1b641f8898a3dc04c41f7f3e4723f0723157aeb6b95f2d146ee74c01e', operation: 'replace' });
      continue;
    }
    if (name === SCHEDULED) {
      // scheduled.mjs moved on to the Moov status catch-up hook (its own test); this manifest keeps its record.
      // Its accepted 458ba424 went live on 2026-10-22 (overlay apply run 39806472626, inspect 39806888970) and was the
      // catch-up planning manifest's live bytes; the catch-up REPLACE was applied 2026-11-07 (production run
      // 42370751130), so the row now expects main's bytes and names the catch-up applied record.
      assert.deepEqual(manifest.members[name], { live_sha256: live, accepted_sha256: '458ba42455afe324ba4e8169bf23cdbd15498b180ada279286a8a92be6193791', operation: 'replace' });
      assert.equal(JSON.parse(fs.readFileSync(path.join(ROOT, 'aws/tests/fixtures/production-moov-status-catch-up-manifest-2026-11-07.json'), 'utf8')).members[name].live_sha256, manifest.members[name].accepted_sha256);
      assert.equal(PLAN.members[name].manifest, 'aws/tests/fixtures/production-moov-status-catch-up-applied-manifest-2026-11-07.json');
      assert.equal(PLAN.members[name].expected_live_sha256, sha(`aws/functions/api/${name}`));
      continue;
    }
    const row = PLAN.members[name];
    assert.equal(row.operation, 'replace', name);
    assert.equal(row.manifest, MANIFEST_REL, name);
    assert.equal(row.sql_before, null, name);
    assert.equal(row.expected_live_sha256, live, name);
    assert.equal(row.accepted_sha256, sha(`aws/functions/api/${name}`), name);
    assert.notEqual(row.accepted_sha256, live, name);
    assert.deepEqual(manifest.members[name], { live_sha256: live, accepted_sha256: row.accepted_sha256, operation: 'replace' }, name);
    assert.equal(approvalPhrase(name), `DEPLOY ${name} TO PRODUCTION`);
    assert.equal(resolvePlannedMember(name, { root: ROOT, plan: PLAN }).ok, true, name);
    const ready = await run({ ...ENV, CHECKSOPS_PRODUCTION_DEPLOY_MODE: 'inspect', CHECKSOPS_PRODUCTION_OVERLAY_MEMBER: name }, { root: ROOT, inspectLive: liveFor(name) });
    assert.equal(ready.state, 'READY', name);
    assert.equal(ready.mutation, false, name);
  }
  // poll -> status-reconcile (imports its new exports) -> scheduled (reaches the job through it).
  const at = (name) => PLAN.order.indexOf(name);
  assert.ok(at(POLL) >= 0 && at(POLL) < at(RECONCILE) && at(RECONCILE) < at(SCHEDULED));
  assert.ok(localImports(fs.readFileSync(path.join(API, RECONCILE), 'utf8'), RECONCILE).includes(POLL));
  assert.ok(localImports(fs.readFileSync(path.join(API, SCHEDULED), 'utf8'), SCHEDULED).includes(RECONCILE));
  // index.mjs is never overlaid and is unchanged: the scheduler event routes through the live /scheduled branch.
  assert.ok(PLAN.do_not_overlay.includes('index.mjs'));
  // status-reconcile refuses to link against a live poll without the new exports.
  const oldPoll = fs.readFileSync(path.join(API, POLL), 'utf8')
    .replace('export async function refreshDepositRow(', 'async function refreshDepositRow(');
  await assert.rejects(
    run(applyEnv(RECONCILE), applyDeps(RECONCILE, { sources: { [POLL]: oldPoll } }).deps),
    (error) => error.code === CODES.DEPLOYMENT_COLLISION
      && error.details.problems.some((row) => row === `${POLL} does not export refreshDepositRow`),
  );
});

test('Check Alt Poll Now time budget: poll REPLACEs the scheduled-reconcile bytes now live', async () => {
  const POLL = 'providers/production/checkalt-poll.mjs';
  const MANIFEST_REL = 'aws/tests/fixtures/production-checkalt-poll-time-budget-manifest-2026-10-22.json';
  // Live since the scheduled-reconcile production apply (2026-10-22).
  const LIVE = 'b2e7faa1b641f8898a3dc04c41f7f3e4723f0723157aeb6b95f2d146ee74c01e';
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, MANIFEST_REL), 'utf8'));
  assert.equal(manifest.workstream_id, 'checkalt-poll-time-budget');
  assert.equal(manifest.deploy_authorized, false);
  assert.match(manifest.notes, /2ba4b662-556b-4d09-819b-6121d47d9455/);
  assert.deepEqual(Object.keys(manifest.members), [POLL]);
  const row = PLAN.members[POLL];
  assert.equal(row.operation, 'replace');
  assert.equal(row.manifest, MANIFEST_REL);
  assert.equal(row.sql_before, null);
  assert.equal(row.expected_live_sha256, LIVE);
  assert.equal(row.accepted_sha256, sha(`aws/functions/api/${POLL}`));
  assert.notEqual(row.accepted_sha256, LIVE);
  assert.deepEqual(manifest.members[POLL], { live_sha256: LIVE, accepted_sha256: row.accepted_sha256, operation: 'replace' });
  assert.equal(resolvePlannedMember(POLL, { root: ROOT, plan: PLAN }).ok, true);
  const ready = await run({ ...ENV, CHECKSOPS_PRODUCTION_DEPLOY_MODE: 'inspect', CHECKSOPS_PRODUCTION_OVERLAY_MEMBER: POLL }, { root: ROOT, inspectLive: liveFor(POLL) });
  assert.equal(ready.state, 'READY');
  assert.equal(ready.mutation, false);
  // status-reconcile still links: the exports it imports are unchanged.
  const src = fs.readFileSync(path.join(API, POLL), 'utf8');
  for (const name of ['refreshDepositRow', 'loadDepositsForStatusRefresh', 'bindStatusRefreshGucs', 'batchDepositSummary']) {
    assert.match(src, new RegExp(`export (async )?(function|const) ${name}\\b`), name);
  }
});

test('homeowner pre-claim upload: homeowner.mjs REPLACEs the live c51ea27a bytes (no SQL hold; degrades until SQL 110)', async () => {
  const MEMBER = 'homeowner.mjs';
  const MANIFEST_REL = 'aws/tests/fixtures/production-homeowner-preclaim-upload-manifest-2026-10-22.json';
  // Live since the release lock pin apply (inspect run 39828391789: ALREADY_ACCEPTED, live c51ea27a).
  const LIVE = 'c51ea27a37a72b18aed7881ae349212257b790e6ff400cbe675949574504a80c';
  // The pre-claim upload accepted bytes (main's homeowner.mjs from 7693f07cc until the upload status fix).
  const PRECLAIM = '1fa4950c42bf26ff70bc04acd05ca8c784a970d2573178599859c8d682ce5849';
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, MANIFEST_REL), 'utf8'));
  assert.equal(manifest.workstream_id, 'homeowner-preclaim-upload');
  assert.equal(manifest.deploy_authorized, false);
  assert.match(manifest.notes, /upload_unavailable/);
  // The pre-claim manifest keeps its planning record.
  assert.deepEqual(manifest.members[MEMBER], { live_sha256: LIVE, accepted_sha256: PRECLAIM, operation: 'replace' });
  // The row has since moved on to the homeowner upload status (planned 2026-10-29 over the pre-claim
  // bytes, which the production rebuild inspect run 40741101459 observed live; its own test below),
  // applied by production run 40930253261 (homeowner upload status applied manifest); the row then moved
  // on to the portal signing (planned 2026-10-29 over those applied bytes, held on SQL 127; its own test
  // below), applied 2026-10-30 by production run 40979800002: expected_live records main's bytes, the
  // portal signing applied record names the row, and the planning manifest keeps the chain.
  const UPLOAD_STATUS_REL = 'aws/tests/fixtures/production-homeowner-upload-status-manifest-2026-10-29.json';
  const UPLOAD_STATUS_APPLIED = JSON.parse(fs.readFileSync(path.join(ROOT, HOMEOWNER_UPLOAD_STATUS_APPLIED_REL), 'utf8')).members[MEMBER].accepted_sha256;
  const row = PLAN.members[MEMBER];
  assert.equal(row.operation, 'replace');
  assert.equal(row.manifest, PORTAL_SIGNING_APPLIED_REL);
  assert.equal(JSON.parse(fs.readFileSync(path.join(ROOT, PORTAL_SIGNING_APPLIED_REL), 'utf8')).members[MEMBER].previous_manifest, PORTAL_SIGNING_REL);
  assert.equal(JSON.parse(fs.readFileSync(path.join(ROOT, PORTAL_SIGNING_REL), 'utf8')).members[MEMBER].previous_manifest, HOMEOWNER_UPLOAD_STATUS_APPLIED_REL);
  assert.equal(JSON.parse(fs.readFileSync(path.join(ROOT, PORTAL_SIGNING_REL), 'utf8')).members[MEMBER].live_sha256, UPLOAD_STATUS_APPLIED);
  assert.equal(JSON.parse(fs.readFileSync(path.join(ROOT, UPLOAD_STATUS_REL), 'utf8')).members[MEMBER].previous_manifest, MANIFEST_REL);
  assert.equal(row.sql_before, SQL127_FILE);
  assert.equal(row.accepted_sha256, sha(`aws/functions/api/${MEMBER}`));
  assert.equal(row.expected_live_sha256, row.accepted_sha256);
  assert.notEqual(row.accepted_sha256, UPLOAD_STATUS_APPLIED);
  assert.notEqual(row.accepted_sha256, PRECLAIM);
  assert.notEqual(row.accepted_sha256, LIVE);
  const inspect = { ...ENV, CHECKSOPS_PRODUCTION_DEPLOY_MODE: 'inspect', CHECKSOPS_PRODUCTION_OVERLAY_MEMBER: MEMBER };
  const done = await run(inspect, { root: ROOT, inspectLive: liveFor(MEMBER, { sha256: row.accepted_sha256 }) });
  assert.equal(done.state, 'ALREADY_ACCEPTED');
  assert.equal(done.mutation, false);
  // Neither the upload status bytes, the pre-claim bytes nor the release bytes before them are an
  // accepted live state any more.
  for (const other of [UPLOAD_STATUS_APPLIED, PRECLAIM, LIVE]) {
    await assert.rejects(
      run(inspect, { root: ROOT, inspectLive: liveFor(MEMBER, { sha256: other }) }),
      (error) => error.code === CODES.SOURCE_RECONCILIATION_REQUIRED,
      other,
    );
  }
});

test('referral billing credit: tenant-billing-engine.mjs expected_live records the bytes production run 39932114735 applied', async () => {
  const ENGINE = 'tenant-billing-engine.mjs';
  const MANIFEST_REL = 'aws/tests/fixtures/production-referral-billing-engine-manifest-2026-10-23.json';
  const MANIFEST_FEES = 'aws/tests/fixtures/production-fee-collection-pin-manifest-2026-10-17.json';
  const LIVE = '43d9a162445bf8e84824d4f60180cbcfab7b0cdae54cee1caf127a9fbb17f7f3';
  // The pre-apply member of the live package (lambda:GetFunction 2026-10-23T01:44Z, CodeSha256
  // 6YGMbhu9T8uw9tVJcMx12/x/GguD4vtGlUBrQes/kj4=): the fee branch's accepted bytes, main since f039ad6c3.
  const BEFORE = '338f93e1122d35e4929655b7418d65a6d14b51f5f61fe38812c1f2234be81d94';
  // Staging inspect 39930856507, staging apply 39931140922 (the staging acceptance), staging inspect
  // 39931640633, production apply 39932114735, production post-apply inspect 39932636916.
  for (const run of ['39930856507', '39931140922', '39931640633', '39932114735', '39932636916']) {
    assert.match(PLAN.notes, new RegExp(`run ${run}`), run);
  }
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, MANIFEST_REL), 'utf8'));
  assert.equal(manifest.workstream_id, 'referral-billing-engine-credit');
  assert.equal(manifest.deploy_authorized, false);
  assert.match(manifest.notes, /6YGMbhu9T8uw9tVJcMx12\/x\/GguD4vtGlUBrQes\/kj4=/);
  assert.match(manifest.notes, /run 39932114735/);
  assert.deepEqual(Object.keys(manifest.members), [ENGINE]);
  assert.deepEqual(manifest.members[ENGINE], { live_sha256: LIVE, accepted_sha256: LIVE, operation: 'replace' });
  // The plan row moved on to the send-fee billing change (checked in its own test below), planned
  // over the bytes this apply put live.
  const row = PLAN.members[ENGINE];
  assert.equal(row.operation, 'replace');
  const sendFee = JSON.parse(fs.readFileSync(path.join(ROOT, 'aws/tests/fixtures/production-billing-send-fee-events-manifest-2026-10-27.json'), 'utf8'));
  assert.equal(sendFee.members[ENGINE].live_sha256, LIVE);
  // The fee manifest's accepted bytes are the pre-apply bytes.
  const fees = JSON.parse(fs.readFileSync(path.join(ROOT, MANIFEST_FEES), 'utf8'));
  assert.equal(fees.members[ENGINE].accepted_sha256, BEFORE);
  // The pre-apply bytes are not an accepted live state.
  await assert.rejects(
    run({ ...ENV, CHECKSOPS_PRODUCTION_DEPLOY_MODE: 'inspect', CHECKSOPS_PRODUCTION_OVERLAY_MEMBER: ENGINE }, { root: ROOT, inspectLive: liveFor(ENGINE, { sha256: BEFORE }) }),
    (error) => error.code === CODES.SOURCE_RECONCILIATION_REQUIRED,
  );
  // The bytes now on main still read the SQL 111 credit and export the discount rule.
  const source = fs.readFileSync(path.join(API, ENGINE), 'utf8');
  assert.match(source, /aws_tenant_referral_credit_cents\(\$1::uuid\)/);
  assert.match(source, /export const maintenanceDiscountCents/);
});

// tenant-billing-engine.mjs records its applied billing database error redaction bytes live (production run
// 41227499349, 2026-10-31).
const BILLING_DB_ERROR_REDACTION_REL = 'aws/tests/fixtures/production-billing-db-error-redaction-manifest-2026-10-31.json';
const BILLING_DB_ERROR_REDACTION_APPLIED_REL = 'aws/tests/fixtures/production-billing-db-error-redaction-applied-manifest-2026-10-31.json';

test('send-fee billing: tenant-billing-engine.mjs replaced the 43d9a162 bytes; production run 40577608750 applied main\'s bytes (after SQL 120)', async () => {
  const ENGINE = 'tenant-billing-engine.mjs';
  const MANIFEST_REL = 'aws/tests/fixtures/production-billing-send-fee-events-manifest-2026-10-27.json';
  const APPLIED_REL = 'aws/tests/fixtures/production-billing-send-fee-events-applied-manifest-2026-10-27.json';
  // The member of the live package before the apply (read-only production overlay inspect run 40566119078,
  // ALREADY_ACCEPTED, CodeSha256 5w11XWe+2lgTnWTm5zQBrVWJftLs74DnwW6sZmoYbl8=): the referral credit bytes.
  const BEFORE = '43d9a162445bf8e84824d4f60180cbcfab7b0cdae54cee1caf127a9fbb17f7f3';
  const LIVE = 'bccffbe7aa9b21d3052a832f1d2c4b9ec4b333b1727156773b1ac034be96860c';
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, MANIFEST_REL), 'utf8'));
  assert.equal(manifest.workstream_id, 'billing-send-fee-events');
  assert.equal(manifest.deploy_authorized, false);
  assert.match(manifest.notes, /run 40566119078/);
  assert.match(manifest.notes, /5w11XWe\+2lgTnWTm5zQBrVWJftLs74DnwW6sZmoYbl8=/);
  assert.deepEqual(Object.keys(manifest.members), [ENGINE]);
  assert.deepEqual(manifest.members[ENGINE], { live_sha256: BEFORE, accepted_sha256: LIVE, operation: 'replace' });
  // Applied 2026-10-27: staging apply 40572754273, pre-apply inspect 40577454374, apply 40577608750 (VERIFIED).
  const applied = JSON.parse(fs.readFileSync(path.join(ROOT, APPLIED_REL), 'utf8'));
  for (const runId of ['40572754273', '40577454374', '40577608750']) {
    assert.match(PLAN.notes, new RegExp(runId), runId);
    assert.match(applied.notes, new RegExp(runId), runId);
  }
  assert.match(applied.notes, /fZPpTRW8dupjAOWnu6VKqvJ5SNaj2x7IYIaCdY4Rmfw=/);
  assert.equal(applied.workstream_id, 'billing-send-fee-events-applied');
  assert.equal(applied.deploy_authorized, false);
  assert.match(applied.authorization, /^Record only/);
  assert.deepEqual(applied.members[ENGINE], { live_sha256: LIVE, accepted_sha256: LIVE, operation: 'replace', previous_manifest: MANIFEST_REL });
  const row = PLAN.members[ENGINE];
  assert.equal(row.operation, 'replace');
  // The row then followed the finding 25 REPLACE (billing database errors redacted, its own test),
  // which started from these applied bytes and was applied 2026-10-31 (production run 41227499349),
  // and then the money-write flag REPLACE (finding 14 step 1, its own test), which starts from the
  // finding 25 applied bytes.
  const redacted = JSON.parse(fs.readFileSync(path.join(ROOT, BILLING_DB_ERROR_REDACTION_APPLIED_REL), 'utf8')).members[ENGINE].accepted_sha256;
  assertMovedToMoneyWrite(ENGINE, { live: redacted, previous: BILLING_DB_ERROR_REDACTION_APPLIED_REL });
  assert.notEqual(row.accepted_sha256, LIVE);
  // The engine bills the fee SQL 120 writes at send time: SQL 120 stays its prerequisite (through SQL 152, which needs
  // SQL 120, once the usage fees plan moved the row on).
  assert.equal(row.sql_before, (laterPlan(ENGINE)?.sql ?? 'aws/workflows/sql/120_usage_events_at_approval_and_send.sql'));
  if (USAGE_FEES.members[ENGINE]) assert.match(fs.readFileSync(path.join(ROOT, SQL152_FILE), 'utf8'), /aws_record_checkalt_billing_event\(\) \(SQL 120\)/);
  assert.equal(resolvePlannedMember(ENGINE, { root: ROOT, plan: PLAN }).ok, true);
  const inspect = { ...ENV, CHECKSOPS_PRODUCTION_DEPLOY_MODE: 'inspect', CHECKSOPS_PRODUCTION_OVERLAY_MEMBER: ENGINE };
  // The applied bytes were the finding 25 REPLACE's starting point: READY on the pre-apply row (production
  // inspect run 41224111276).
  const before = structuredClone(PLAN);
  before.members[ENGINE] = { ...before.members[ENGINE], expected_live_sha256: LIVE, manifest: BILLING_DB_ERROR_REDACTION_REL };
  const done = await run(inspect, { root: ROOT, plan: before, inspectLive: liveFor(ENGINE, { plan: before, sha256: LIVE }) });
  assert.equal(done.state, 'READY');
  assert.equal(done.mutation, false);
  // With that REPLACE applied, these bytes and the 43d9a162 bytes live are a reconciliation stop.
  for (const other of [LIVE, BEFORE]) {
    await assert.rejects(
      run(inspect, { root: ROOT, inspectLive: liveFor(ENGINE, { sha256: other }) }),
      (error) => error.code === CODES.SOURCE_RECONCILIATION_REQUIRED,
      other,
    );
  }
  const source = fs.readFileSync(path.join(API, ENGINE), 'utf8');
  assert.match(source, /export const sendRecipientKey/);
  assert.match(source, /NOT_A_SEND_LEG_ROLES = \['wallet_funding', 'parent', 'platform_fee'\]/);
});

test('Refer & Earn routes: data.mjs and workflow-rpc.mjs expected_live record the bytes production runs 39941822534 and 39942182669 applied', async () => {
  const MANIFEST_REL = 'aws/tests/fixtures/production-referral-api-routes-manifest-2026-10-23.json';
  const APPLIED_REL = 'aws/tests/fixtures/production-referral-api-routes-applied-manifest-2026-10-23.json';
  // Each row keeps its hold: workflow-rpc.mjs imports the deposits gate (SQL 98). The routes call SQL 111's
  // functions, applied in staging (run 39877945144) and production (SSM c006d74b, #1178) before this change.
  const SQL_BEFORE = {
    'data.mjs': 'aws/workflows/sql/53_claim_settlement_breakdown.sql',
    'workflow-rpc.mjs': 'aws/workflows/sql/98_tenant_fee_collection.sql',
  };
  // The bytes the guarded production applies put live (data.mjs run 39941822534, workflow-rpc.mjs run
  // 39942182669, both VERIFIED; post-apply inspects 39942016826 and 39942390776 ALREADY_ACCEPTED).
  const LIVE = {
    'data.mjs': 'c14a83e7c099150b8f6e489a6b318abc850b2868beeb3a9a981eea71fc38fae0',
    'workflow-rpc.mjs': '6902fe6f89f91c52f251ae1218257a387d6d7dd1fdb0e07687f6c99dfd5591d3',
  };
  // The pre-apply members of the live package (production preflight inspects 39941445627 and 39941608245,
  // READY, CodeSha256 busOVhKmeePCymsRvvyRdoDeF7FCmQwXhE9CJ24vpuc=).
  const BEFORE = {
    'data.mjs': '75fe96fc3a3f782a0e69e30f7dd4c4f5a1c5f64a93915bd40a0eaf6bd3ddde31',
    'workflow-rpc.mjs': '79b7e4de653eb9d391afca9d27769b3b7c8e3d10d67af43e829ee32398797485',
  };
  // The routes manifest builds on the manifest whose accepted bytes were live before the apply and keeps
  // the pre-apply bytes as live_sha256: both members are in the 2026-10-08 reconciliation and that row is
  // the chain's link (production-lambda-source-reconciliation.test.mjs). The applied manifest, which the
  // plan rows now name, records the applied bytes as live and accepted and chains to the routes manifest.
  const PREVIOUS = {
    'data.mjs': 'aws/tests/fixtures/production-checkalt-onboarding-manifest-2026-10-15.json',
    'workflow-rpc.mjs': 'aws/tests/fixtures/production-fee-collection-pin-manifest-2026-10-17.json',
  };
  for (const run of ['39940353716', '39940700184', '39941078707', '39940527401', '39940893969', '39941245219', '39941445627', '39941608245', '39941822534', '39942016826', '39942182669', '39942390776']) {
    assert.match(PLAN.notes, new RegExp(`run ${run}`), run);
  }
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, MANIFEST_REL), 'utf8'));
  assert.equal(manifest.workstream_id, 'referral-api-routes');
  assert.equal(manifest.deploy_authorized, false);
  assert.match(manifest.notes, /busOVhKmeePCymsRvvyRdoDeF7FCmQwXhE9CJ24vpuc=/);
  assert.match(manifest.notes, /39941822534/);
  assert.match(manifest.notes, /39942182669/);
  assert.deepEqual(Object.keys(manifest.members), Object.keys(LIVE));
  // Members whose plan row has since moved on to a later REPLACE that started from these applied bytes
  // (the later manifest) and was applied in turn (the row's manifest now).
  const MOVED_ON = {
    'data.mjs': {
      manifest: 'aws/tests/fixtures/production-data-secret-columns-manifest-2026-10-24.json',
      applied: 'aws/tests/fixtures/production-data-secret-columns-applied-manifest-2026-10-24.json',
    },
    // workflow-rpc.mjs moved on to the Mortgage Desk return, planned over these bytes and applied
    // 2026-10-28 (production run 40618897308).
    'workflow-rpc.mjs': {
      manifest: 'aws/tests/fixtures/production-mortgage-desk-return-manifest-2026-10-27.json',
      applied: 'aws/tests/fixtures/production-mortgage-desk-return-applied-manifest-2026-10-28.json',
    },
  };
  const appliedManifest = JSON.parse(fs.readFileSync(path.join(ROOT, APPLIED_REL), 'utf8'));
  assert.equal(appliedManifest.workstream_id, 'referral-api-routes-applied');
  assert.equal(appliedManifest.deploy_authorized, false);
  for (const run of ['39941822534', '39942016826', '39942182669', '39942390776']) assert.match(appliedManifest.notes, new RegExp(`run ${run}`), run);
  assert.deepEqual(Object.keys(appliedManifest.members), Object.keys(LIVE));
  for (const [member, live] of Object.entries(LIVE)) {
    const row = PLAN_PRE_VENDOR_API.members[member];
    assert.deepEqual(manifest.members[member], { live_sha256: BEFORE[member], accepted_sha256: live, operation: 'replace', previous_manifest: PREVIOUS[member] }, member);
    assert.equal(JSON.parse(fs.readFileSync(path.join(ROOT, PREVIOUS[member]), 'utf8')).members[member].accepted_sha256, BEFORE[member], member);
    assert.deepEqual(appliedManifest.members[member], { live_sha256: live, accepted_sha256: live, operation: 'replace', previous_manifest: MANIFEST_REL }, member);
    assert.equal(row.operation, 'replace', member);
    // workflow-rpc.mjs is held on SQL 148 now (the second mortgagee plan, 2026-11-10; recorded live 2026-11-10).
    assert.equal(row.sql_before, holdNow(member, SQL_BEFORE[member]), member);
    assert.equal(PLAN.sql_prerequisites[row.sql_before].verified_live, true, member);
    assert.equal(resolvePlannedMember(member, { root: ROOT, plan: PLAN }).ok, true, member);
    assert.ok(PLAN.order.includes(member), member);
    const inspect = { ...ENV, CHECKSOPS_PRODUCTION_DEPLOY_MODE: 'inspect', CHECKSOPS_PRODUCTION_OVERLAY_MEMBER: member };
    if (MOVED_ON[member]) {
      // data.mjs moved on to the credential-column guard (applied 2026-10-24) and workflow-rpc.mjs to the
      // Mortgage Desk return (applied 2026-10-28), each a REPLACE that started from the bytes this apply put
      // live (their own tests below): these bytes are no longer accepted live.
      const later = MOVED_ON[member];
      // The row names that applied manifest, or a later planning manifest chained to it
      // (data.mjs: the RPC access gates, planned 2026-10-29 over the credential-column bytes).
      const chain = [];
      for (let rel = row.manifest; rel && !chain.includes(rel); rel = JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8')).members[member]?.previous_manifest) {
        chain.push(rel);
        if (rel === later.applied) break;
      }
      assert.equal(chain.at(-1), later.applied, member);
      assert.notEqual(row.accepted_sha256, live, member);
      assert.notEqual(row.expected_live_sha256, live, member);
      assert.equal(JSON.parse(fs.readFileSync(path.join(ROOT, later.applied), 'utf8')).members[member].previous_manifest, later.manifest, member);
      const moved = JSON.parse(fs.readFileSync(path.join(ROOT, later.manifest), 'utf8')).members[member];
      assert.equal(moved.previous_manifest, APPLIED_REL, member);
      assert.equal(moved.live_sha256, live, member);
      await assert.rejects(
        run(inspect, { root: ROOT, inspectLive: liveFor(member, { sha256: live }) }),
        (error) => error.code === CODES.SOURCE_RECONCILIATION_REQUIRED,
        member,
      );
    } else {
      assert.equal(row.expected_live_sha256, live, member);
      assert.equal(row.manifest, APPLIED_REL, member);
      assert.equal(row.accepted_sha256, live, member);
      assert.equal(sha(`aws/functions/api/${member}`), live, member);
      // Inspect accepts the live bytes as done; the pre-apply bytes are no longer an accepted live state.
      const done = await run(inspect, { root: ROOT, inspectLive: liveFor(member) });
      assert.equal(done.state, 'ALREADY_ACCEPTED', member);
      assert.equal(done.mutation, false, member);
    }
    await assert.rejects(
      run(inspect, { root: ROOT, inspectLive: liveFor(member, { sha256: BEFORE[member] }) }),
      (error) => error.code === CODES.SOURCE_RECONCILIATION_REQUIRED,
      member,
    );
  }
  // The live bytes: the redeem is a safe write RPC, the summary and the overview are read RPCs.
  assert.match(fs.readFileSync(path.join(API, 'workflow-rpc.mjs'), 'utf8'), /aws_apply_referral_code\(\$1::uuid, \$2::text\)/);
  const data = fs.readFileSync(path.join(API, 'data.mjs'), 'utf8');
  assert.match(data, /'aws_tenant_referral_summary'/);
  assert.match(data, /'aws_platform_owner_referral_overview'/);
});

test('Production Invoices: providers.mjs expected_live records the bytes production run 39955069311 applied; the added module is live', async () => {
  const INVOICE = 'providers/production/moov-invoice.mjs';
  const MANIFEST_REL = 'aws/tests/fixtures/production-moov-invoice-manifest-2026-10-22.json';
  const APPLIED_REL = 'aws/tests/fixtures/production-moov-invoice-applied-manifest-2026-10-23.json';
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, MANIFEST_REL), 'utf8'));
  const applied = JSON.parse(fs.readFileSync(path.join(ROOT, APPLIED_REL), 'utf8'));
  // The bytes the guarded production applies put live (ADD run 39954831032, REPLACE run 39955069311,
  // both VERIFIED; post-apply inspects 39955314383 and 39955539299 ALREADY_ACCEPTED).
  const LIVE = {
    [INVOICE]: 'f6d4dab35dc7bccf0a55ec7e7595a0d823ab3cd7a66279efb5663dd99baecb62',
    'providers.mjs': 'c1718779778a3b58f00b9bfa92d83b629aadc9e4b106ab4e8c460a946566b45f',
  };
  // The pre-apply providers.mjs (production inspect run 39950875106, ALREADY_ACCEPTED on the fee bytes).
  const PROVIDERS_BEFORE = '51fa3109f06470c09fc9598c5b29c92085c0833a5dd0894a1478e30db5f6423a';
  assert.equal(PROVIDERS_PRE, PROVIDERS_BEFORE);
  for (const run of ['39953598125', '39953857056', '39954096337', '39954273009', '39954302396', '39954831032', '39955069311', '39955314383', '39955539299']) {
    assert.match(PLAN.notes, new RegExp(run), run);
  }
  assert.equal(applied.workstream_id, 'moov-production-invoice-applied');
  assert.equal(applied.deploy_authorized, false);
  for (const run of ['39954831032', '39955069311', '39955314383', '39955539299']) assert.match(applied.notes, new RegExp(`run ${run}`), run);
  assert.deepEqual(Object.keys(applied.members), ['providers.mjs']);
  assert.deepEqual(applied.members['providers.mjs'], { live_sha256: LIVE['providers.mjs'], accepted_sha256: LIVE['providers.mjs'], operation: 'replace', previous_manifest: MANIFEST_REL });
  // The invoice manifest keeps the pre-apply record: providers.mjs from 51fa3109, the module absent.
  assert.equal(manifest.members['providers.mjs'].live_sha256, PROVIDERS_BEFORE);
  assert.equal(manifest.members['providers.mjs'].accepted_sha256, LIVE['providers.mjs']);
  assert.equal(manifest.members[INVOICE].live_sha256, null);
  assert.equal(manifest.members[INVOICE].accepted_sha256, LIVE[INVOICE]);
  // providers.mjs has since moved on to the Platform Finance route, whose REPLACE started from the
  // bytes this apply put live; the ADD row stays on the invoice manifest with expected_live null, as
  // applied ADD members do.
  const pf = JSON.parse(fs.readFileSync(path.join(ROOT, 'aws/tests/fixtures/production-platform-finance-manifest-2026-10-23.json'), 'utf8'));
  assert.equal(pf.members['providers.mjs'].live_sha256, LIVE['providers.mjs']);
  const add = PLAN.members[INVOICE];
  assert.equal(add.manifest, MANIFEST_REL);
  assert.equal(add.operation, 'add');
  assert.equal(add.expected_live_sha256, null);
  assert.equal(add.accepted_sha256, LIVE[INVOICE]);
  assert.equal(sha(`aws/functions/api/${INVOICE}`), LIVE[INVOICE]);
  assert.ok(PLAN.order.indexOf(INVOICE) < PLAN.order.indexOf('providers.mjs'));
  // Inspect accepts the added module as done; the pre-apply providers.mjs bytes are no longer an
  // accepted live state (providers.mjs itself: the Platform Finance test below).
  for (const member of [INVOICE]) {
    const inspect = { ...ENV, CHECKSOPS_PRODUCTION_DEPLOY_MODE: 'inspect', CHECKSOPS_PRODUCTION_OVERLAY_MEMBER: member };
    const done = await run(inspect, { root: ROOT, inspectLive: liveFor(member, { sha256: LIVE[member] }) });
    assert.equal(done.state, 'ALREADY_ACCEPTED', member);
    assert.equal(done.mutation, false, member);
  }
  const inspect = { ...ENV, CHECKSOPS_PRODUCTION_DEPLOY_MODE: 'inspect', CHECKSOPS_PRODUCTION_OVERLAY_MEMBER: 'providers.mjs' };
  await assert.rejects(
    run(inspect, { root: ROOT, inspectLive: liveFor('providers.mjs', { sha256: PROVIDERS_BEFORE }) }),
    (error) => error.code === CODES.SOURCE_RECONCILIATION_REQUIRED,
  );
});

test('Production Platform Finance: providers.mjs expected_live records the bytes production run 39988166380 applied; the added module is live', async () => {
  const PF = 'providers/production/platform-finance.mjs';
  const MANIFEST_REL = 'aws/tests/fixtures/production-platform-finance-manifest-2026-10-23.json';
  const APPLIED_REL = 'aws/tests/fixtures/production-platform-finance-applied-manifest-2026-10-23.json';
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, MANIFEST_REL), 'utf8'));
  const applied = JSON.parse(fs.readFileSync(path.join(ROOT, APPLIED_REL), 'utf8'));
  // The bytes the guarded production applies put live (ADD run 39987995317 VERIFIED, REPLACE run
  // 39988166380; post-apply inspect 39988303670 ALREADY_ACCEPTED).
  const LIVE = {
    [PF]: '2096af29aa7c0fcdbc5edf418877dabef7004e145ae7570baf793259acda8d0d',
    'providers.mjs': 'a72a583af99efff5cf9d5bba9f139080f947e04ed50a0f20ce3c2275037b40dc',
  };
  // The pre-apply providers.mjs (read-only production inspects 39983773878 / 39983961992).
  const PROVIDERS_BEFORE = 'c1718779778a3b58f00b9bfa92d83b629aadc9e4b106ab4e8c460a946566b45f';
  for (const run of ['39983773878', '39983961992', '39987501459', '39987661725', '39987878446', '39987995317', '39988166380', '39988303670']) {
    assert.match(PLAN.notes, new RegExp(run), run);
  }
  assert.equal(applied.workstream_id, 'production-platform-finance-applied');
  assert.equal(applied.deploy_authorized, false);
  for (const run of ['39987501459', '39987661725', '39987878446', '39987995317', '39988166380', '39988303670']) assert.match(applied.notes, new RegExp(`run ${run}`), run);
  assert.deepEqual(Object.keys(applied.members), ['providers.mjs']);
  assert.deepEqual(applied.members['providers.mjs'], { live_sha256: LIVE['providers.mjs'], accepted_sha256: LIVE['providers.mjs'], operation: 'replace', previous_manifest: MANIFEST_REL });
  // The Platform Finance manifest keeps the pre-apply record: providers.mjs from c1718779, the module absent.
  assert.equal(manifest.members['providers.mjs'].live_sha256, PROVIDERS_BEFORE);
  assert.equal(manifest.members['providers.mjs'].accepted_sha256, LIVE['providers.mjs']);
  assert.equal(manifest.members[PF].live_sha256, null);
  assert.equal(manifest.members[PF].accepted_sha256, LIVE[PF]);
  // The plan: providers.mjs has since moved on to the Moov payee routes, whose REPLACE started from the
  // bytes this apply put live and was applied 2026-10-24 (production run 40140208837, its own test
  // below), then on to the staging sandbox send route (applied 2026-10-25, its own test below); the ADD row stays
  // on the Platform Finance manifest with expected_live null.
  const PAYEES_REL = 'aws/tests/fixtures/production-moov-payees-manifest-2026-10-23.json';
  const PAYEES_APPLIED_REL = 'aws/tests/fixtures/production-moov-payees-applied-manifest-2026-10-24.json';
  // Then on to the transfer to bank REPLACE (planning only, its own test at the end): the row is read as it stood before it.
  const row = PLAN_PRE_T2B.members['providers.mjs'];
  assert.equal(row.manifest, 'aws/tests/fixtures/production-sandbox-send-applied-manifest-2026-10-25.json');
  assert.notEqual(row.expected_live_sha256, LIVE['providers.mjs']);
  assert.equal(JSON.parse(fs.readFileSync(path.join(ROOT, PAYEES_APPLIED_REL), 'utf8')).members['providers.mjs'].previous_manifest, PAYEES_REL);
  const payees = JSON.parse(fs.readFileSync(path.join(ROOT, PAYEES_REL), 'utf8'));
  assert.equal(payees.members['providers.mjs'].live_sha256, LIVE['providers.mjs']);
  const add = PLAN.members[PF];
  assert.equal(add.manifest, MANIFEST_REL);
  assert.equal(add.operation, 'add');
  assert.equal(add.expected_live_sha256, null);
  assert.equal(add.accepted_sha256, LIVE[PF]);
  assert.equal(sha(`aws/functions/api/${PF}`), LIVE[PF]);
  assert.ok(PLAN.order.indexOf('providers/production/moov-invoice.mjs') < PLAN.order.indexOf(PF));
  assert.ok(PLAN.order.indexOf(PF) < PLAN.order.indexOf('providers.mjs'));
  assert.equal(PLAN.order.at(-1), 'providers.mjs');
  // Inspect accepts the added module as done; neither the bytes this apply put live (since replaced by
  // the payee REPLACE) nor the pre-apply providers.mjs bytes are an accepted live state any more.
  const pfInspect = { ...ENV, CHECKSOPS_PRODUCTION_DEPLOY_MODE: 'inspect', CHECKSOPS_PRODUCTION_OVERLAY_MEMBER: PF };
  const done = await run(pfInspect, { root: ROOT, inspectLive: liveFor(PF, { sha256: LIVE[PF] }) });
  assert.equal(done.state, 'ALREADY_ACCEPTED');
  assert.equal(done.mutation, false);
  const inspect = { ...ENV, CHECKSOPS_PRODUCTION_DEPLOY_MODE: 'inspect', CHECKSOPS_PRODUCTION_OVERLAY_MEMBER: 'providers.mjs' };
  await assert.rejects(
    run(inspect, { root: ROOT, inspectLive: liveFor('providers.mjs', { sha256: LIVE['providers.mjs'] }) }),
    (error) => error.code === CODES.SOURCE_RECONCILIATION_REQUIRED,
  );
  await assert.rejects(
    run(inspect, { root: ROOT, inspectLive: liveFor('providers.mjs', { sha256: PROVIDERS_BEFORE }) }),
    (error) => error.code === CODES.SOURCE_RECONCILIATION_REQUIRED,
  );
});

test('Moov payees: four added modules, providers/catalog.mjs and providers.mjs record the bytes production runs 40139504036 to 40140208837 applied', async () => {
  const MANIFEST_REL = 'aws/tests/fixtures/production-moov-payees-manifest-2026-10-23.json';
  const APPLIED_REL = 'aws/tests/fixtures/production-moov-payees-applied-manifest-2026-10-24.json';
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, MANIFEST_REL), 'utf8'));
  const applied = JSON.parse(fs.readFileSync(path.join(ROOT, APPLIED_REL), 'utf8'));
  const CATALOG = 'providers/catalog.mjs';
  const ADDS = ['providers/payees/flags.mjs', 'providers/payees/moov.mjs', 'providers/payees/email.mjs', 'providers/payees/handlers.mjs'];
  // Before: providers.mjs from production run 39988166380 (Platform Finance applied manifest), the
  // catalog from the 2026-10-21 production rebuild run 39636816351 (lambda-rebuild-plan.json history[1]).
  const BEFORE = {
    'providers.mjs': 'a72a583af99efff5cf9d5bba9f139080f947e04ed50a0f20ce3c2275037b40dc',
    [CATALOG]: '43ada7ec092497fabfcd127db37d7ca25dbfe9063a61a8be713e2b62167dd561',
  };
  const rebuild = JSON.parse(fs.readFileSync(path.join(ROOT, 'ops/deployment-guard/lambda-rebuild-plan.json'), 'utf8'));
  assert.equal(rebuild.environments.production.history[1].members[CATALOG].accepted_sha256, BEFORE[CATALOG]);
  const pfApplied = JSON.parse(fs.readFileSync(path.join(ROOT, 'aws/tests/fixtures/production-platform-finance-applied-manifest-2026-10-23.json'), 'utf8'));
  assert.equal(pfApplied.members['providers.mjs'].live_sha256, BEFORE['providers.mjs']);
  // Production preflight inspect, production apply and staging acceptance runs, in plan order (catalog
  // first); 40133588929 is the flags.mjs apply refused in preflight while the catalog was pending.
  const RUNS = {
    [CATALOG]: ['40126753113', '40139504036', '40126543954'],
    'providers/payees/flags.mjs': ['40126279422', '40133588929', '40139632951', '40126294550'],
    'providers/payees/moov.mjs': ['40126604674', '40139845109', '40125754577'],
    'providers/payees/email.mjs': ['40126644269', '40140006753', '40126471286'],
    'providers/payees/handlers.mjs': ['40126695520', '40140113163', '40123293289'],
    'providers.mjs': ['40126804899', '40140208837', '40126301381'],
  };
  for (const [name, runs] of Object.entries(RUNS)) {
    for (const runId of runs) {
      assert.match(PLAN.notes, new RegExp(runId), `${name} ${runId}`);
      assert.match(applied.notes, new RegExp(`run ${runId}`), `${name} ${runId}`);
    }
  }
  assert.match(applied.notes, /No separate post-apply inspect run was made/);
  assert.match(applied.notes, /AWS_MOOV_PAYEES_PRODUCTION_ENABLED is not set/);
  assert.equal(applied.workstream_id, 'production-moov-payees-applied');
  assert.equal(applied.deploy_authorized, false);
  assert.match(applied.authorization, /^Record only/);
  assert.deepEqual(Object.keys(applied.members), [...ADDS, CATALOG, 'providers.mjs']);
  // The Moov payees manifest keeps the pre-apply record: the four modules absent, the old bytes live.
  assert.equal(manifest.deploy_authorized, false);
  assert.match(manifest.authorization, /Planning only/);
  assert.deepEqual(Object.keys(manifest.members), [...ADDS, CATALOG, 'providers.mjs']);
  assert.match(PLAN.notes, /Moov payees \(2026-10-23, SQL 113; planning only, not authorized\)/);

  const at = (name) => PLAN.order.indexOf(name);
  assert.deepEqual(PLAN.order.slice(at('providers/production/platform-finance.mjs') + 1, at('providers/production/platform-finance.mjs') + 5), ADDS);
  assert.ok(at(CATALOG) < at(ADDS[0]));
  assert.equal(PLAN.order.at(-1), 'providers.mjs');
  const inspect = (name) => ({ ...ENV, CHECKSOPS_PRODUCTION_DEPLOY_MODE: 'inspect', CHECKSOPS_PRODUCTION_OVERLAY_MEMBER: name });
  // handlers.mjs has since moved on to the payee bank-add verified guard (2026-11-01), whose REPLACE starts
  // from these applied bytes (its own test below): its row expects them live and accepts main's newer bytes.
  const ADDS_MOVED_ON = { 'providers/payees/handlers.mjs': 'aws/tests/fixtures/production-payee-bank-add-verified-guard-manifest-2026-11-01.json' };
  for (const name of ADDS) {
    const LIVE = applied.members[name].accepted_sha256;
    if (!ADDS_MOVED_ON[name]) assert.equal(sha(`aws/functions/api/${name}`), LIVE, name);
    assert.equal(manifest.members[name].live_sha256, null, name);
    assert.equal(manifest.members[name].accepted_sha256, LIVE, name);
    assert.deepEqual(applied.members[name], { live_sha256: LIVE, accepted_sha256: LIVE, operation: 'add', previous_manifest: MANIFEST_REL }, name);
    if (ADDS_MOVED_ON[name]) {
      assert.deepEqual(PLAN.members[name], { operation: 'replace', accepted_sha256: sha(`aws/functions/api/${name}`), expected_live_sha256: LIVE, sql_before: null, manifest: ADDS_MOVED_ON[name] }, name);
      assert.equal((await run(inspect(name), { root: ROOT, inspectLive: liveFor(name, { sha256: LIVE }) })).state, 'READY', name);
    } else {
      // The ADD rows stay as planned (precedent: secret-columns.mjs); inspect of the live module is a no-op.
      assert.deepEqual(PLAN.members[name], { operation: 'add', accepted_sha256: LIVE, expected_live_sha256: null, sql_before: null, manifest: MANIFEST_REL }, name);
      assert.equal((await run(inspect(name), { root: ROOT, inspectLive: liveFor(name, { sha256: LIVE }) })).state, 'ALREADY_ACCEPTED', name);
    }
    // Each added module imports only members that are live or planned earlier.
    for (const dep of localImports(fs.readFileSync(path.join(API, name), 'utf8'), name)) {
      if (PLAN.members[dep]?.operation === 'add') assert.ok(at(dep) < at(name), `${dep} before ${name}`);
      assert.ok(fs.existsSync(path.join(API, dep)), dep);
    }
    for (const dep of manifest.members[name].required_imports) {
      assert.ok(localImports(fs.readFileSync(path.join(API, name), 'utf8'), name).includes(dep), `${name} imports ${dep}`);
    }
  }
  // providers.mjs has since moved on to the staging sandbox send route, whose REPLACE started from these
  // applied bytes and was applied by production run 40222801952 (its own test below): its row expects
  // main's newer bytes live.
  const SENDS = JSON.parse(fs.readFileSync(path.join(ROOT, 'aws/tests/fixtures/production-sandbox-send-manifest-2026-10-25.json'), 'utf8'));
  const MOVED_ON = { 'providers.mjs': 'aws/tests/fixtures/production-sandbox-send-applied-manifest-2026-10-25.json' };
  // Both have since moved on again, to the transfer to bank REPLACE (planning only, its own test at the end), which starts
  // from the bytes their rows recorded live: the rows are read as they stood before it, and main's bytes as t2bApplied.
  for (const [name, before] of Object.entries(BEFORE)) {
    const LIVE = applied.members[name].accepted_sha256;
    if (!MOVED_ON[name]) assert.equal(t2bApplied(name), LIVE, name);
    assert.deepEqual(manifest.members[name], { live_sha256: before, accepted_sha256: LIVE, operation: 'replace' }, name);
    assert.deepEqual(applied.members[name], { live_sha256: LIVE, accepted_sha256: LIVE, operation: 'replace', previous_manifest: MANIFEST_REL }, name);
    const row = PLAN_PRE_T2B.members[name];
    assert.equal(row.operation, 'replace', name);
    assert.equal(row.manifest, MOVED_ON[name] || APPLIED_REL, name);
    if (MOVED_ON[name]) assert.equal(SENDS.members[name].live_sha256, LIVE, name);
    assert.equal(row.expected_live_sha256, MOVED_ON[name] ? row.accepted_sha256 : LIVE, name);
    assert.equal(row.accepted_sha256, t2bApplied(name), name);
    assert.equal(T2B.members[name].live_sha256, row.accepted_sha256, name);
    // (providers/catalog.mjs has since moved on again, to the SQL 177 bank numbers API plan, 2026-12-04, planning only, which
    // starts from the transfer to bank bytes: the rows are read and replayed as they stood before it.)
    const today = PLAN_PRE_SQL177_REPLAY;
    assert.equal(PLAN_PRE_SQL177.members[name].expected_live_sha256, row.accepted_sha256, name);
    assert.equal(resolvePlannedMember(name, { root: ROOT, plan: PLAN }).ok, true, name);
    const done = await run(inspect(name), { root: ROOT, plan: today, inspectLive: liveFor(name, { sha256: PLAN.members[name].accepted_sha256, plan: today }) });
    assert.equal(done.state, 'ALREADY_ACCEPTED', name);
    assert.equal(done.mutation, false, name);
    const ready = await run(inspect(name), { root: ROOT, plan: today, inspectLive: liveFor(name, { sha256: row.accepted_sha256, plan: today }) });
    assert.equal(ready.state, 'READY', name);
    await assert.rejects(
      run(inspect(name), { root: ROOT, plan: today, inspectLive: liveFor(name, { sha256: before, plan: today }) }),
      (error) => error.code === CODES.SOURCE_RECONCILIATION_REQUIRED,
      name,
    );
  }
  assert.equal(PLAN.members['providers.mjs'].sql_before, 'aws/workflows/sql/98_tenant_fee_collection.sql');
  assert.equal(PLAN.members[CATALOG].sql_before, null);
  assert.ok(localImports(fs.readFileSync(path.join(API, 'providers.mjs'), 'utf8'), 'providers.mjs').includes('providers/payees/handlers.mjs'));
});

test('Platform Finance P&L accuracy: providers/parity/platform-finance.mjs expected_live records the bytes production run 40001351087 applied', async () => {
  const MEMBER = 'providers/parity/platform-finance.mjs';
  const MANIFEST_REL = 'aws/tests/fixtures/production-platform-pnl-manifest-2026-10-23.json';
  const APPLIED_REL = 'aws/tests/fixtures/production-platform-pnl-applied-manifest-2026-10-23.json';
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, MANIFEST_REL), 'utf8'));
  const applied = JSON.parse(fs.readFileSync(path.join(ROOT, APPLIED_REL), 'utf8'));
  const BEFORE = '746c89a69077463abd97f3f1a0beed23ba2d0eb17462c19ca75defd6e6fed0fb';
  const LIVE = '5b1ccfdb010d2ca3aab4ec22d3e958e7738623825c076d9531cb95c59c23d7e8';
  for (const run of ['40000973350', '40001083285', '40001243234', '40001351087']) {
    assert.match(PLAN.notes, new RegExp(run), run);
    assert.match(applied.notes, new RegExp(`run ${run}`), run);
  }
  assert.equal(applied.workstream_id, 'production-platform-pnl-applied');
  assert.equal(applied.deploy_authorized, false);
  assert.deepEqual(applied.members[MEMBER], { live_sha256: LIVE, accepted_sha256: LIVE, operation: 'replace', previous_manifest: MANIFEST_REL });
  // The P&L manifest keeps the pre-apply record.
  assert.deepEqual(manifest.members[MEMBER], { live_sha256: BEFORE, accepted_sha256: LIVE, operation: 'replace' });
  // The row has moved on to the P&L from collected money REPLACE (2026-11-26, planning only) from the bytes this
  // plan applied: the row is read as it stood before that plan, and those applied bytes stand for main's.
  // (Applied 2026-11-26, production run 45744634576: the applied record is read back to the plan it applied.)
  // (The row has since moved on again, to the per-item provider cost REPLACE, 2026-11-26, planning only: that plan is
  // read back first.)
  const collectedMovedOn = PLATFORM_PNL_COLLECTED_RELS.includes(platformPnlPerItemCostPre(structuredClone(PLAN)).members[MEMBER].manifest);
  const onMain = sha(`aws/functions/api/${MEMBER}`);
  const row = platformPnlCollectedPre(structuredClone(PLAN)).members[MEMBER];
  assert.equal(row.operation, 'replace');
  assert.equal(row.manifest, APPLIED_REL);
  assert.equal(row.expected_live_sha256, LIVE);
  assert.equal(row.accepted_sha256, LIVE);
  assert.equal(collectedMovedOn ? PLATFORM_PNL_APPLIED_BYTES : onMain, LIVE);
  assert.ok(PLAN.order.indexOf(MEMBER) < PLAN.order.indexOf('providers/production/platform-finance.mjs'));
  assert.equal(PLAN.order.at(-1), 'providers.mjs');
  const inspect = { ...ENV, CHECKSOPS_PRODUCTION_DEPLOY_MODE: 'inspect', CHECKSOPS_PRODUCTION_OVERLAY_MEMBER: MEMBER };
  // The bytes this plan applied were the P&L from collected money REPLACE's expected live bytes: READY for it as it
  // stood before its apply (production run 45744634576), and main's bytes ALREADY_ACCEPTED.
  const beforeCollectedApply = platformPnlCollectedRecordPre(structuredClone(PLAN));
  // (Replayed with main's bytes, as other replays are: the guard accepts only main's bytes.)
  beforeCollectedApply.members[MEMBER] = { ...beforeCollectedApply.members[MEMBER], accepted_sha256: onMain };
  const done = await run(inspect, { root: ROOT, plan: beforeCollectedApply, inspectLive: liveFor(MEMBER, { sha256: LIVE }) });
  if (collectedMovedOn) {
    assert.equal(beforeCollectedApply.members[MEMBER].expected_live_sha256, LIVE);
    assert.equal(done.state, 'READY');
    assert.equal((await run(inspect, { root: ROOT, inspectLive: liveFor(MEMBER, { sha256: onMain }) })).state, 'ALREADY_ACCEPTED');
  } else {
    assert.equal(done.state, 'ALREADY_ACCEPTED');
  }
  assert.equal(done.mutation, false);
  await assert.rejects(
    run(inspect, { root: ROOT, inspectLive: liveFor(MEMBER, { sha256: BEFORE }) }),
    (error) => error.code === CODES.SOURCE_RECONCILIATION_REQUIRED,
  );
});

test('Mortgage agent login: tenant-admin.mjs expected_live records the bytes production run 40013182981 applied', async () => {
  const MEMBER = 'tenant-admin.mjs';
  const MANIFEST_REL = 'aws/tests/fixtures/production-mortgage-agent-login-manifest-2026-10-23.json';
  const APPLIED_REL = 'aws/tests/fixtures/production-mortgage-agent-login-applied-manifest-2026-10-23.json';
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, MANIFEST_REL), 'utf8'));
  const applied = JSON.parse(fs.readFileSync(path.join(ROOT, APPLIED_REL), 'utf8'));
  const BEFORE = 'e111223d673e26e27a91b24620dc8e97576b5f2a012d349e02ad3e666e35c906';
  const LIVE = '93fc41776f70c4c29349c74c4130bbafb2b87fdd7e353989ed2911be19893ed8';
  const row = PLAN.members[MEMBER];
  for (const runId of ['40011746459', '40011854288', '40012184072', '40013182981', '40013344042']) {
    assert.match(PLAN.notes, new RegExp(runId), runId);
    assert.match(applied.notes, new RegExp(`run ${runId}`), runId);
  }
  assert.equal(applied.workstream_id, 'production-mortgage-agent-login-applied');
  assert.equal(applied.deploy_authorized, false);
  assert.deepEqual(applied.members[MEMBER], { live_sha256: LIVE, accepted_sha256: LIVE, operation: 'replace', previous_manifest: MANIFEST_REL });
  // The login manifest keeps the pre-apply record.
  assert.deepEqual(manifest.members[MEMBER], { live_sha256: BEFORE, accepted_sha256: LIVE, operation: 'replace' });
  // The row has moved on: the mortgage agent production lock (2026-11-03, production run 41668926439)
  // REPLACEd these applied bytes (its own test below).
  const LOCK_REL = 'aws/tests/fixtures/production-mortgage-agent-production-lock-manifest-2026-11-03.json';
  const lockPlan = JSON.parse(fs.readFileSync(path.join(ROOT, LOCK_REL), 'utf8'));
  assert.equal(row.operation, 'replace');
  assert.equal(lockPlan.members[MEMBER].previous_manifest, APPLIED_REL);
  assert.notEqual(row.expected_live_sha256, LIVE);
  assert.notEqual(row.accepted_sha256, LIVE);
  assert.equal(row.sql_before, 'aws/workflows/sql/90_users_only_tenant_roles.sql');
  assert.equal(PLAN.order.at(-1), 'providers.mjs');
  const inspect = { ...ENV, CHECKSOPS_PRODUCTION_DEPLOY_MODE: 'inspect', CHECKSOPS_PRODUCTION_OVERLAY_MEMBER: MEMBER };
  // The pre-apply bytes of that record stay refused.
  const before = structuredClone(PLAN);
  before.members[MEMBER] = { ...PLAN.members[MEMBER], accepted_sha256: LIVE, manifest: APPLIED_REL };
  await assert.rejects(
    run(inspect, { root: ROOT, plan: before, inspectLive: liveFor(MEMBER, { sha256: BEFORE, plan: before }) }),
    (error) => error.code === CODES.SOURCE_RECONCILIATION_REQUIRED,
  );
});

test('Mortgage agent production lock (owner report 2026-11-03): tenant-admin.mjs REPLACE from the 2026-10-23 applied bytes, no SQL; production run 41668926439 applied it', async () => {
  const MEMBER = 'tenant-admin.mjs';
  const REL = 'aws/tests/fixtures/production-mortgage-agent-production-lock-manifest-2026-11-03.json';
  const APPLIED_REL = 'aws/tests/fixtures/production-mortgage-agent-production-lock-applied-manifest-2026-11-03.json';
  const PREVIOUS = 'aws/tests/fixtures/production-mortgage-agent-login-applied-manifest-2026-10-23.json';
  // The bytes production run 40013182981 applied (2026-10-23).
  const LIVE = '93fc41776f70c4c29349c74c4130bbafb2b87fdd7e353989ed2911be19893ed8';
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, REL), 'utf8'));
  const accepted = sha(`aws/functions/api/${MEMBER}`);
  assert.notEqual(accepted, LIVE);
  assert.equal(manifest.workstream_id, 'mortgage-agent-production-lock');
  assert.equal(manifest.deploy_authorized, false);
  assert.match(manifest.authorization, /^Pending owner review/);
  assert.match(manifest.notes, /identity_not_linked/);
  assert.match(manifest.notes, /identity_production_cognito_locks/);
  assert.deepEqual(manifest.members, { [MEMBER]: { live_sha256: LIVE, accepted_sha256: accepted, operation: 'replace', previous_manifest: PREVIOUS } });
  const previous = JSON.parse(fs.readFileSync(path.join(ROOT, PREVIOUS), 'utf8')).members[MEMBER];
  assert.deepEqual([previous.live_sha256, previous.accepted_sha256], [LIVE, LIVE], 'the previous manifest is its applied record');
  // Applied 2026-11-03: the row records the applied bytes live and names the applied record.
  assert.deepEqual(PLAN.members[MEMBER], {
    operation: 'replace',
    accepted_sha256: accepted,
    expected_live_sha256: accepted,
    sql_before: 'aws/workflows/sql/90_users_only_tenant_roles.sql',
    manifest: APPLIED_REL,
  });
  assert.ok(PLAN.notes.includes(`Mortgage agent production lock (2026-11-03, owner report identity_not_linked): REPLACE ${MEMBER} ${LIVE.slice(0, 8)} -> ${accepted.slice(0, 8)}`));
  assert.equal(resolvePlannedMember(MEMBER, { root: ROOT, plan: PLAN }).ok, true);
  assert.equal(approvalPhrase(MEMBER), `DEPLOY ${MEMBER} TO PRODUCTION`);
  const inspect = { ...ENV, CHECKSOPS_PRODUCTION_DEPLOY_MODE: 'inspect', CHECKSOPS_PRODUCTION_OVERLAY_MEMBER: MEMBER };
  // Before the apply, the planned row took the 2026-10-23 applied bytes as READY.
  const before = structuredClone(PLAN);
  before.members[MEMBER] = { ...PLAN.members[MEMBER], expected_live_sha256: LIVE, manifest: REL };
  const ready = await run(inspect, { root: ROOT, plan: before, inspectLive: liveFor(MEMBER, { sha256: LIVE, plan: before }) });
  assert.equal(ready.state, 'READY');
  const done = await run(inspect, { root: ROOT, inspectLive: liveFor(MEMBER, { sha256: accepted }) });
  assert.equal(done.state, 'ALREADY_ACCEPTED');
  for (const other of [LIVE, 'c'.repeat(64)]) {
    await assert.rejects(
      run(inspect, { root: ROOT, inspectLive: liveFor(MEMBER, { sha256: other }) }),
      (error) => error.code === CODES.SOURCE_RECONCILIATION_REQUIRED,
      other,
    );
  }
  const applied = JSON.parse(fs.readFileSync(path.join(ROOT, APPLIED_REL), 'utf8'));
  assert.equal(applied.workstream_id, 'mortgage-agent-production-lock-applied');
  assert.equal(applied.deploy_authorized, false);
  assert.match(applied.authorization, /^Record only/);
  assert.deepEqual(applied.members, { [MEMBER]: { live_sha256: accepted, accepted_sha256: accepted, operation: 'replace', previous_manifest: REL } });
  assert.ok(applied.notes.includes(`"DEPLOY ${MEMBER} TO PRODUCTION"`));
  for (const evidence of ['41668926439', '41667259310', '41666807323', '41669137138', 'c46785b4-bf2d-48c3-b3bd-a1de6eb93ffd']) {
    assert.ok(applied.notes.includes(evidence), evidence);
    assert.ok(PLAN.notes.includes(evidence), evidence);
  }
});

test('Data API credential columns: data.mjs expected_live records the bytes production run 40086704439 applied, keeping its SQL 53 hold', async () => {
  const MEMBER = 'data.mjs';
  const MANIFEST_REL = 'aws/tests/fixtures/production-data-secret-columns-manifest-2026-10-24.json';
  const APPLIED_REL = 'aws/tests/fixtures/production-data-secret-columns-applied-manifest-2026-10-24.json';
  const PREVIOUS_REL = 'aws/tests/fixtures/production-referral-api-routes-applied-manifest-2026-10-23.json';
  // Before: the bytes production run 39941822534 applied. Live: production apply run 40086704439,
  // post-apply inspect run 40086776532 (ALREADY_ACCEPTED).
  const BEFORE = 'c14a83e7c099150b8f6e489a6b318abc850b2868beeb3a9a981eea71fc38fae0';
  const LIVE = '4baa46e564aadf24d700aa4992180f845152d5e4ef423eb5ffa8d08c3b614517';
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, MANIFEST_REL), 'utf8'));
  const applied = JSON.parse(fs.readFileSync(path.join(ROOT, APPLIED_REL), 'utf8'));
  for (const runId of ['40086524626', '40086567392', '40086639131', '40086704439', '40086776532']) {
    assert.match(PLAN.notes, new RegExp(runId), runId);
    assert.match(applied.notes, new RegExp(`run ${runId}`), runId);
  }
  assert.equal(applied.workstream_id, 'production-data-secret-columns-applied');
  assert.equal(applied.deploy_authorized, false);
  assert.deepEqual(applied.members[MEMBER], { live_sha256: LIVE, accepted_sha256: LIVE, operation: 'replace', previous_manifest: MANIFEST_REL });
  // The secret-columns manifest keeps the pre-apply record.
  assert.equal(manifest.workstream_id, 'data-secret-columns');
  assert.deepEqual(manifest.members[MEMBER], { live_sha256: BEFORE, accepted_sha256: LIVE, operation: 'replace', previous_manifest: PREVIOUS_REL });
  assert.equal(JSON.parse(fs.readFileSync(path.join(ROOT, PREVIOUS_REL), 'utf8')).members[MEMBER].accepted_sha256, BEFORE);
  // The row has since moved on to the RPC access gates (planned 2026-10-29 over these applied
  // bytes, their own test below), applied by production run 40907296471: the row now records main's
  // bytes live and names the security hardening applied manifest. It has since moved on again, to the
  // contractor verification status gate (its own test below), whose REPLACE started from those bytes and
  // was applied 2026-10-29 (production run 40945542902), and on again to the public partner codes
  // REPLACE (its own test below), which started from the contractor gate's applied bytes and was applied
  // 2026-10-29 (production run 40963109952), and on again to the auth.email() verified email only
  // REPLACE (finding 17, its own test below), which started from the public partner codes' applied bytes
  // and was applied 2026-10-31 (production run 41234874570), and on again to the login MFA REPLACE
  // (2026-11-06) from those applied bytes, which production overlay run 42284228921 put live (record pending), and
  // on again to the incoming transfers REPLACE (SQL 144, 2026-11-07) from the login MFA bytes, applied 2026-11-07
  // (production run 42323230515), and on again to the shared check source sends REPLACE (SQL 162) from those applied
  // bytes, applied 2026-11-13 (production run 43353745389): main's bytes accepted and expected live, naming its record.
  const GATES_REL = 'aws/tests/fixtures/production-data-rpc-access-gates-manifest-2026-10-29.json';
  // (The SQL 177 bank numbers API plan, 2026-12-04, planning only, has since moved main and the row on from these bytes: read back.)
  const row = PLAN_PRE_SQL177.members[MEMBER];
  assert.equal(row.operation, 'replace');
  assert.equal(row.manifest, SHARED_SOURCE_SENDS_API_APPLIED_REL);
  assert.equal(JSON.parse(fs.readFileSync(path.join(ROOT, GATES_REL), 'utf8')).members[MEMBER].previous_manifest, APPLIED_REL);
  assert.notEqual(row.expected_live_sha256, INCOMING_TRANSFERS_DATA_BYTES);
  assert.equal(row.expected_live_sha256, row.accepted_sha256);
  assert.notEqual(row.accepted_sha256, LIVE);
  assert.equal(sql177Main(MEMBER), row.accepted_sha256);
  assert.equal(row.sql_before, 'aws/workflows/sql/53_claim_settlement_breakdown.sql');
  assert.equal(PLAN.sql_prerequisites[row.sql_before].verified_live, true);
  assert.equal(resolvePlannedMember(MEMBER, { root: ROOT, plan: PLAN }).ok, true);
  assert.ok(PLAN.order.indexOf('claim-settlement-rpc.mjs') < PLAN.order.indexOf(MEMBER));
  const inspect = { ...ENV, CHECKSOPS_PRODUCTION_DEPLOY_MODE: 'inspect', CHECKSOPS_PRODUCTION_OVERLAY_MEMBER: MEMBER };
  // Main's bytes are live since the shared check source sends apply (production run 43353745389): done. The incoming
  // transfers bytes (its pre-state) and the login MFA bytes are no longer an accepted live state.
  // (Since the SQL 177 bank numbers API plan, 2026-12-04, planning only, those live bytes are its starting point: READY on
  // today's plan, and main's bytes ALREADY_ACCEPTED.)
  const done = await run(inspect, { root: ROOT, inspectLive: liveFor(MEMBER) });
  assert.equal(done.state, 'READY');
  assert.equal(PLAN.members[MEMBER].expected_live_sha256, sql177Main(MEMBER));
  assert.equal((await run(inspect, { root: ROOT, inspectLive: liveFor(MEMBER, { sha256: sha(`aws/functions/api/${MEMBER}`) }) })).state, 'ALREADY_ACCEPTED');
  await assert.rejects(
    run(inspect, { root: ROOT, inspectLive: liveFor(MEMBER, { sha256: INCOMING_TRANSFERS_DATA_BYTES }) }),
    (error) => error.code === CODES.SOURCE_RECONCILIATION_REQUIRED,
  );
  assert.equal(done.mutation, false);
  for (const other of [LIVE, BEFORE, LOGIN_MFA_DATA_BYTES]) {
    await assert.rejects(
      run(inspect, { root: ROOT, inspectLive: liveFor(MEMBER, { sha256: other }) }),
      (error) => error.code === CODES.SOURCE_RECONCILIATION_REQUIRED,
      other,
    );
  }
  // main's bytes still refuse credential columns by name and strip them from * rows.
  const data = fs.readFileSync(path.join(API, MEMBER), 'utf8');
  assert.match(data, /export const SECRET_COLUMNS = Object\.freeze\(/);
  assert.match(data, /denySecretColumnQuery\(rawTable, parsedSelect, body\.filters, body\.order\)/);
  assert.match(data, /stripSecretColumns\(\(await client\.query\(sql, params\)\)\.rows, requested, table\)/);
});

test('Data API RPC access gates: data.mjs REPLACE planned over the bytes production run 40086704439 applied, keeping its SQL 53 hold; production runs 40907296471 and 40912263545 applied main\'s data.mjs and check-reconciliation.mjs', async () => {
  const MEMBER = 'data.mjs';
  const MANIFEST_REL = 'aws/tests/fixtures/production-data-rpc-access-gates-manifest-2026-10-29.json';
  const PREVIOUS_REL = 'aws/tests/fixtures/production-data-secret-columns-applied-manifest-2026-10-24.json';
  // Live: the credential-column bytes (production apply run 40086704439, post-apply inspect run
  // 40086776532 ALREADY_ACCEPTED). Before them: the Refer & Earn bytes.
  const LIVE = '4baa46e564aadf24d700aa4992180f845152d5e4ef423eb5ffa8d08c3b614517';
  const OLDER = 'c14a83e7c099150b8f6e489a6b318abc850b2868beeb3a9a981eea71fc38fae0';
  // The bytes production run 40907296471 applied; main has since moved on to the contractor gate.
  const accepted = DATA_GATES_APPLIED;
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, MANIFEST_REL), 'utf8'));
  assert.equal(manifest.workstream_id, 'data-rpc-access-gates');
  assert.equal(manifest.deploy_authorized, false);
  assert.match(manifest.notes, /40086704439/);
  assert.deepEqual(manifest.members[MEMBER], { live_sha256: LIVE, accepted_sha256: accepted, operation: 'replace', previous_manifest: PREVIOUS_REL });
  assert.equal(JSON.parse(fs.readFileSync(path.join(ROOT, PREVIOUS_REL), 'utf8')).members[MEMBER].accepted_sha256, LIVE);
  assert.match(PLAN.notes, /Data API RPC access gates \(2026-10-29; planning only, not authorized\)/);
  // Applied 2026-10-29 (production run 40907296471): the row records main's bytes live and names the
  // security hardening applied manifest; the planning manifest keeps the pre-apply state. The row now
  // follows the contractor verification status gate, whose REPLACE started from these applied bytes and
  // was applied 2026-10-29 (production run 40945542902); it now follows the public partner codes
  // REPLACE, which started from the contractor gate's applied bytes and was applied 2026-10-29
  // (production run 40963109952); it now follows the auth.email() verified email only REPLACE
  // (finding 17), which started from the public partner codes' applied bytes and was applied 2026-10-31
  // (production run 41234874570).
  const row = PLAN_PRE_SQL177.members[MEMBER]; // (as it stood before the SQL 177 bank numbers API plan)
  // The login MFA REPLACE (2026-11-06, planning only) then moved the row on from the auth.email() applied bytes.
  assert.deepEqual(row, dataRowNow());
  assert.equal(JSON.parse(fs.readFileSync(path.join(ROOT, CONTRACTOR_GATE_REL), 'utf8')).members[MEMBER].previous_manifest, SECURITY_HARDENING_APPLIED_REL);
  assert.equal(resolvePlannedMember(MEMBER, { root: ROOT, plan: PLAN }).ok, true);
  const inspect = { ...ENV, CHECKSOPS_PRODUCTION_DEPLOY_MODE: 'inspect', CHECKSOPS_PRODUCTION_OVERLAY_MEMBER: MEMBER };
  // Before the apply, the planned row took the applied credential-column bytes as READY.
  // (Replayed with main's bytes accepted, as other replays are: the guard accepts only main's bytes.)
  const before = structuredClone(PLAN);
  before.members[MEMBER] = { ...row, accepted_sha256: sha(`aws/functions/api/${MEMBER}`), expected_live_sha256: LIVE, manifest: MANIFEST_REL };
  const ready = await run(inspect, { root: ROOT, plan: before, inspectLive: liveFor(MEMBER, { plan: before }) });
  assert.equal(ready.state, 'READY');
  // These applied bytes were the contractor gate's starting point; production has moved on, so they are
  // no longer an accepted live state.
  for (const other of [LIVE, OLDER, accepted]) {
    await assert.rejects(
      run(inspect, { root: ROOT, inspectLive: liveFor(MEMBER, { sha256: other }) }),
      (error) => error.code === CODES.SOURCE_RECONCILIATION_REQUIRED,
      other,
    );
  }
  // The planned bytes check the caller before the gated RPCs run.
  const data = fs.readFileSync(path.join(API, MEMBER), 'utf8');
  assert.match(data, /export const RPC_ACCESS_GATES = Object\.freeze\(/);
  assert.match(data, /const denial = await rpcAccessDenial\(client, name, args, mapping\.application_user_id\);/);

  // check-reconciliation.mjs joins the plan: main's bytes before this change (eae0171e) are the live
  // member the production rebuild inspect run 40741101459 observed.
  const RECON = 'check-reconciliation.mjs';
  const RECON_LIVE = 'eae0171e282c879b49f9756715c0096fc6d2aea65c57826dcf0910410e56720f';
  const reconAccepted = sha(`aws/functions/api/${RECON}`);
  assert.match(manifest.notes, /40741101459/);
  assert.deepEqual(manifest.members[RECON], { live_sha256: RECON_LIVE, accepted_sha256: reconAccepted, operation: 'replace' });
  // Applied 2026-10-29 (production run 40912263545).
  assert.deepEqual(PLAN.members[RECON], {
    operation: 'replace',
    accepted_sha256: reconAccepted,
    expected_live_sha256: reconAccepted,
    sql_before: null,
    manifest: SECURITY_HARDENING_APPLIED_REL,
  });
  assert.ok(PLAN.order.indexOf(MEMBER) < PLAN.order.indexOf(RECON));
  // The validator follows tenant-billing-handlers.mjs since 2026-11-11 (owner: "B"); its SQL 154 REPLACE ships with
  // the members held on SQL 154.
  assert.equal(PLAN.order.indexOf('db-readonly-validate.mjs'), PLAN.order.indexOf('tenant-billing-handlers.mjs') + 1);
  assert.ok(PLAN.order.indexOf('db-readonly-validate.mjs') < PLAN.order.indexOf(RECON));
  assert.match(fs.readFileSync(path.join(ROOT, '.github/workflows/guarded-production-lambda-overlay.yml'), 'utf8'), /\n {10}- check-reconciliation\.mjs\n/);
  const reconInspect = { ...ENV, CHECKSOPS_PRODUCTION_DEPLOY_MODE: 'inspect', CHECKSOPS_PRODUCTION_OVERLAY_MEMBER: RECON };
  const reconBefore = structuredClone(PLAN);
  reconBefore.members[RECON] = { ...PLAN.members[RECON], expected_live_sha256: RECON_LIVE, manifest: MANIFEST_REL };
  assert.equal((await run(reconInspect, { root: ROOT, plan: reconBefore, inspectLive: liveFor(RECON, { plan: reconBefore }) })).state, 'READY');
  assert.equal((await run(reconInspect, { root: ROOT, inspectLive: liveFor(RECON, { sha256: reconAccepted }) })).state, 'ALREADY_ACCEPTED');
  await assert.rejects(
    run(reconInspect, { root: ROOT, inspectLive: liveFor(RECON, { sha256: RECON_LIVE }) }),
    (error) => error.code === CODES.SOURCE_RECONCILIATION_REQUIRED,
  );
  const recon = fs.readFileSync(path.join(API, RECON), 'utf8');
  assert.match(recon, /WHERE c\.id = ANY\(\$1::uuid\[\]\) AND c\.tenant_id = ANY\(\$2::uuid\[\]\)/);
  assert.doesNotMatch(recon, /!row\.tenant_id \|\|/);
});

test('Loss Draft from uploaded: workflow-transitions.mjs expected_live records the bytes production run 40089521986 applied', async () => {
  const MEMBER = 'workflow-transitions.mjs';
  const MANIFEST_REL = 'aws/tests/fixtures/production-loss-draft-from-uploaded-manifest-2026-10-24.json';
  const APPLIED_REL = 'aws/tests/fixtures/production-loss-draft-from-uploaded-applied-manifest-2026-10-24.json';
  const RELEASE = 'aws/tests/fixtures/production-release-lock-pin-manifest-2026-10-17.json';
  const LEDGER = 'supabase/migrations/20261007193200_skip_claim_ledger_event_for_endorsement_stage.sql';
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, MANIFEST_REL), 'utf8'));
  const applied = JSON.parse(fs.readFileSync(path.join(ROOT, APPLIED_REL), 'utf8'));
  const release = JSON.parse(fs.readFileSync(path.join(ROOT, RELEASE), 'utf8'));
  const BEFORE = 'f11206b4ac7239b6d75eb62e739d3c83f3dc8c568aa5c6d2be98f8335166c350';
  const LIVE = 'ed39e3c38d6f64f0b3a939ec2f741790406d913565fda6c399abe6ec6378ffe8';
  for (const runId of ['40088973289', '40089167308', '40089449374', '40089521986', '40089953478']) {
    assert.match(PLAN.notes, new RegExp(runId), runId);
    assert.match(applied.notes, new RegExp(`run ${runId}`), runId);
  }
  assert.equal(applied.workstream_id, 'production-loss-draft-from-uploaded-applied');
  assert.equal(applied.deploy_authorized, false);
  assert.deepEqual(applied.members[MEMBER], { live_sha256: LIVE, accepted_sha256: LIVE, operation: 'replace', previous_manifest: MANIFEST_REL });
  // The Loss Draft manifest keeps the pre-apply record, which chains to the release 2026-10-17 bytes.
  assert.deepEqual(manifest.members[MEMBER], { live_sha256: BEFORE, accepted_sha256: LIVE, operation: 'replace', previous_manifest: RELEASE });
  assert.equal(release.members[MEMBER].accepted_sha256, BEFORE);
  // The row has since moved on to the homeowner upload status (planned 2026-10-29 over these applied
  // bytes, its own test below), applied by production run 40929865650: the row now records main's
  // bytes live and names the homeowner upload status applied manifest.
  const UPLOAD_STATUS_REL = 'aws/tests/fixtures/production-homeowner-upload-status-manifest-2026-10-29.json';
  const row = PLAN.members[MEMBER];
  assert.equal(row.operation, 'replace');
  assert.equal(row.manifest, HOMEOWNER_UPLOAD_STATUS_APPLIED_REL);
  assert.equal(JSON.parse(fs.readFileSync(path.join(ROOT, UPLOAD_STATUS_REL), 'utf8')).members[MEMBER].previous_manifest, APPLIED_REL);
  assert.equal(row.expected_live_sha256, row.accepted_sha256);
  assert.notEqual(row.accepted_sha256, LIVE);
  assert.equal(sha(`aws/functions/api/${MEMBER}`), row.accepted_sha256);
  assert.equal(row.sql_before, LEDGER);
  assert.equal(PLAN.sql_prerequisites[LEDGER].verified_live, true);
  assert.equal(PLAN.order.at(-1), 'providers.mjs');
  assert.equal(resolvePlannedMember(MEMBER, { root: ROOT, plan: PLAN }).ok, true);
  const inspect = { ...ENV, CHECKSOPS_PRODUCTION_DEPLOY_MODE: 'inspect', CHECKSOPS_PRODUCTION_OVERLAY_MEMBER: MEMBER };
  const done = await run(inspect, { root: ROOT, inspectLive: liveFor(MEMBER) });
  assert.equal(done.state, 'ALREADY_ACCEPTED');
  assert.equal(done.mutation, false);
  // Neither this apply's bytes nor the bytes before it are an accepted live state any more.
  for (const other of [LIVE, BEFORE]) {
    await assert.rejects(
      run(inspect, { root: ROOT, inspectLive: liveFor(MEMBER, { sha256: other }) }),
      (error) => error.code === CODES.SOURCE_RECONCILIATION_REQUIRED,
      other,
    );
  }
});

test('Homeowner upload status: workflow-transitions.mjs and homeowner.mjs REPLACE planned over the bytes production run 40089521986 applied and the pre-claim bytes rebuild inspect run 40741101459 found live; production runs 40929865650 and 40930253261 applied main\'s bytes', async () => {
  const MANIFEST_REL = 'aws/tests/fixtures/production-homeowner-upload-status-manifest-2026-10-29.json';
  const TRANSITIONS = 'workflow-transitions.mjs';
  const HOMEOWNER = 'homeowner.mjs';
  const LEDGER = 'supabase/migrations/20261007193200_skip_claim_ledger_event_for_endorsement_stage.sql';
  // Live: the Loss Draft bytes (production apply run 40089521986, post-apply inspect run 40089953478
  // ALREADY_ACCEPTED). Before them: the release 2026-10-17 bytes.
  const TRANSITIONS_APPLIED_REL = 'aws/tests/fixtures/production-loss-draft-from-uploaded-applied-manifest-2026-10-24.json';
  const TRANSITIONS_LIVE = 'ed39e3c38d6f64f0b3a939ec2f741790406d913565fda6c399abe6ec6378ffe8';
  const TRANSITIONS_OLDER = 'f11206b4ac7239b6d75eb62e739d3c83f3dc8c568aa5c6d2be98f8335166c350';
  // Live: the pre-claim upload accepted bytes, observed by the read-only production rebuild inspect run
  // 40741101459 (202 of 203 source members equal to main e3823b5c5). Before them: the release bytes.
  const PRECLAIM_REL = 'aws/tests/fixtures/production-homeowner-preclaim-upload-manifest-2026-10-22.json';
  const VALIDATOR_REL = 'aws/tests/fixtures/production-db-validator-sql123-trigger-manifest-2026-10-28.json';
  const HOMEOWNER_LIVE = '1fa4950c42bf26ff70bc04acd05ca8c784a970d2573178599859c8d682ce5849';
  const HOMEOWNER_OLDER = 'c51ea27a37a72b18aed7881ae349212257b790e6ff400cbe675949574504a80c';
  const readJson = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
  const manifest = readJson(MANIFEST_REL);
  assert.equal(manifest.workstream_id, 'homeowner-upload-status');
  assert.equal(manifest.deploy_authorized, false);
  assert.deepEqual(Object.keys(manifest.members), [TRANSITIONS, HOMEOWNER]);
  for (const evidence of ['Invalid status transition: pending -> endorsements_in_progress', '40089521986', '40741101459', 'workflow-transitions.mjs first']) {
    assert.ok(manifest.notes.includes(evidence), evidence);
  }
  assert.match(readJson(VALIDATOR_REL).notes, /40741101459/);
  assert.match(PLAN.notes, /Homeowner upload status \(2026-10-29; planning only, not authorized\)/);
  const inspect = (member) => ({ ...ENV, CHECKSOPS_PRODUCTION_DEPLOY_MODE: 'inspect', CHECKSOPS_PRODUCTION_OVERLAY_MEMBER: member });
  const cases = [
    [TRANSITIONS, TRANSITIONS_LIVE, TRANSITIONS_OLDER, TRANSITIONS_APPLIED_REL, LEDGER],
    [HOMEOWNER, HOMEOWNER_LIVE, HOMEOWNER_OLDER, PRECLAIM_REL, null],
  ];
  // homeowner.mjs has since moved on to the portal signing (planned 2026-10-29 over the bytes production
  // run 40930253261 applied, held on SQL 127; its own test below), applied 2026-10-30 (production run
  // 40979800002): main's bytes are no longer these.
  const MOVED_ON = { [HOMEOWNER]: readJson(HOMEOWNER_UPLOAD_STATUS_APPLIED_REL).members[HOMEOWNER].accepted_sha256 };
  for (const [member, live, older, previousRel, sqlBefore] of cases) {
    const accepted = MOVED_ON[member] ?? sha(`aws/functions/api/${member}`);
    assert.notEqual(accepted, live, member);
    assert.deepEqual(manifest.members[member], { live_sha256: live, accepted_sha256: accepted, operation: 'replace', previous_manifest: previousRel }, member);
    assert.equal(readJson(previousRel).members[member].accepted_sha256, live, member);
    // Applied 2026-10-29: the row records main's bytes live and names the homeowner upload status
    // applied manifest; the planning manifest keeps the pre-apply state.
    const row = PLAN.members[member];
    if (MOVED_ON[member]) {
      // The portal signing REPLACE started from the applied bytes (its planning manifest chains to the
      // applied manifest) and is applied: the row records main's bytes live and names its record.
      assert.notEqual(sha(`aws/functions/api/${member}`), accepted, member);
      assert.deepEqual(row, {
        operation: 'replace',
        accepted_sha256: sha(`aws/functions/api/${member}`),
        expected_live_sha256: sha(`aws/functions/api/${member}`),
        sql_before: SQL127_FILE,
        manifest: PORTAL_SIGNING_APPLIED_REL,
      }, member);
      assert.equal(readJson(PORTAL_SIGNING_REL).members[member].previous_manifest, HOMEOWNER_UPLOAD_STATUS_APPLIED_REL, member);
      assert.equal(sqlBefore, null, member);
    } else {
      assert.deepEqual(row, {
        operation: 'replace',
        accepted_sha256: accepted,
        expected_live_sha256: accepted,
        sql_before: sqlBefore,
        manifest: HOMEOWNER_UPLOAD_STATUS_APPLIED_REL,
      }, member);
    }
    assert.equal(resolvePlannedMember(member, { root: ROOT, plan: PLAN }).ok, true, member);
    if (!MOVED_ON[member]) {
      // Before the apply, the planned row took the pre-apply bytes as READY.
      const before = structuredClone(PLAN);
      before.members[member] = { ...row, expected_live_sha256: live, manifest: MANIFEST_REL };
      const ready = await run(inspect(member), { root: ROOT, plan: before, inspectLive: liveFor(member, { plan: before }) });
      assert.equal(ready.state, 'READY', member);
      assert.equal(ready.mutation, false, member);
    }
    // The applied bytes: accepted live, or (moved on and applied again) no longer an accepted live state.
    if (MOVED_ON[member]) {
      await assert.rejects(
        run(inspect(member), { root: ROOT, inspectLive: liveFor(member, { sha256: accepted }) }),
        (error) => error.code === CODES.SOURCE_RECONCILIATION_REQUIRED,
        member,
      );
    } else {
      const done = await run(inspect(member), { root: ROOT, inspectLive: liveFor(member, { sha256: accepted }) });
      assert.equal(done.state, 'ALREADY_ACCEPTED', member);
      assert.equal(done.mutation, false, member);
    }
    for (const other of [live, older]) {
      await assert.rejects(
        run(inspect(member), { root: ROOT, inspectLive: liveFor(member, { sha256: other }) }),
        (error) => error.code === CODES.SOURCE_RECONCILIATION_REQUIRED,
        `${member} ${other}`,
      );
    }
  }
  assert.equal(PLAN.sql_prerequisites[LEDGER].verified_live, true);
  // workflow-transitions.mjs goes first: plan order already puts it ahead of homeowner.mjs.
  assert.ok(PLAN.order.indexOf(TRANSITIONS) < PLAN.order.indexOf(HOMEOWNER));
  // The planned bytes: 'pending' starts a transition wherever 'uploaded' does; homeowner uploads file as 'uploaded'.
  const transitions = fs.readFileSync(path.join(API, TRANSITIONS), 'utf8');
  assert.match(transitions, /export const LEGACY_HOMEOWNER_UPLOAD_STATUS = 'pending';/);
  for (const action of ['start_review', 'start_endorsing', 'route_loss_draft', 'return_to_review']) {
    const block = transitions.split(`  ${action}: {`)[1].split('\n  },')[0];
    assert.match(block, /fromStatus: \[\s*'uploaded',\s*LEGACY_HOMEOWNER_UPLOAD_STATUS[,\]]/, action);
  }
  assert.doesNotMatch(transitions.split('  mark_ready_for_deposit: {')[1].split('\n  },')[0], /LEGACY_HOMEOWNER_UPLOAD_STATUS/);
  const homeowner = fs.readFileSync(path.join(API, HOMEOWNER), 'utf8');
  assert.equal((homeowner.match(/\$6, 'uploaded', 'review', 'insurance'\)/g) || []).length, 2);
  assert.doesNotMatch(homeowner, /'pending', 'review', 'insurance'/);
});

test('Write echo secret columns: secret-columns.mjs, write-app-metadata.mjs and write.mjs record the bytes production runs 40089644649, 40089767778 and 40089891244 applied', async () => {
  const MANIFEST_REL = 'aws/tests/fixtures/production-write-echo-secret-columns-manifest-2026-10-24.json';
  const APPLIED_REL = 'aws/tests/fixtures/production-write-echo-secret-columns-applied-manifest-2026-10-24.json';
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, MANIFEST_REL), 'utf8'));
  const applied = JSON.parse(fs.readFileSync(path.join(ROOT, APPLIED_REL), 'utf8'));
  const ADD = 'secret-columns.mjs';
  const APP = 'write-app-metadata.mjs';
  const WRITE = 'write.mjs';
  const BEFORE = {
    [APP]: '32b805080a38f222ad99b8d558b16ce05795f6eb3a6d7a86b60d9fe2493766d5',
    [WRITE]: '24dbccf4d0b0aaf9b95b233efd66b44aadfd9eda6e7bf5d30c869cedb64c1f37',
  };
  const RUNS = {
    [ADD]: ['40089027682', '40089214719', '40089588106', '40089644649', '40090005596'],
    [APP]: ['40089072770', '40089257086', '40089712744', '40089767778', '40090050691'],
    [WRITE]: ['40089117635', '40089303182', '40089835380', '40089891244', '40090091796'],
  };
  for (const [name, runs] of Object.entries(RUNS)) {
    for (const runId of runs) {
      assert.match(PLAN.notes, new RegExp(runId), `${name} ${runId}`);
      assert.match(applied.notes, new RegExp(`run ${runId}`), `${name} ${runId}`);
    }
  }
  assert.equal(applied.workstream_id, 'production-write-echo-secret-columns-applied');
  assert.equal(applied.deploy_authorized, false);
  assert.deepEqual(Object.keys(applied.members), [ADD, APP, WRITE]);
  // The write echo manifest keeps the pre-apply record: secret-columns.mjs absent, the old bytes live.
  assert.deepEqual(Object.keys(manifest.members), [ADD, APP, WRITE]);
  // (The SQL 177 bank numbers API plan, 2026-12-04, planning only, has since moved main on: a REPLACE from these bytes.)
  assert.deepEqual(manifest.members[ADD], { live_sha256: null, accepted_sha256: sql177Main(ADD), operation: 'add', required_imports: [] });
  const LIVE_ADD = sql177Main(ADD);
  assert.deepEqual(applied.members[ADD], { live_sha256: LIVE_ADD, accepted_sha256: LIVE_ADD, operation: 'add', previous_manifest: MANIFEST_REL });
  // The ADD row stayed as planned (precedent: moov-invoice.mjs) until the SQL 177 plan made it a REPLACE from these bytes:
  // READY on them today, and main's bytes ALREADY_ACCEPTED.
  assert.deepEqual(PLAN_PRE_SQL177.members[ADD], { operation: 'add', accepted_sha256: LIVE_ADD, expected_live_sha256: null, sql_before: null, manifest: MANIFEST_REL });
  const inspect = (name) => ({ ...ENV, CHECKSOPS_PRODUCTION_DEPLOY_MODE: 'inspect', CHECKSOPS_PRODUCTION_OVERLAY_MEMBER: name });
  assert.equal((await run(inspect(ADD), { root: ROOT, inspectLive: liveFor(ADD, { sha256: LIVE_ADD }) })).state, 'READY');
  assert.deepEqual(PLAN.members[ADD], { operation: 'replace', accepted_sha256: sha(`aws/functions/api/${ADD}`), expected_live_sha256: LIVE_ADD, sql_before: null, manifest: SQL177_API_REL });
  assert.equal((await run(inspect(ADD), { root: ROOT, inspectLive: liveFor(ADD, { sha256: sha(`aws/functions/api/${ADD}`) }) })).state, 'ALREADY_ACCEPTED');

  const at = (name) => PLAN.order.indexOf(name);
  assert.deepEqual(PLAN.order.slice(at(ADD), at(ADD) + 3), [ADD, APP, WRITE]);
  assert.equal(PLAN.order.at(-1), 'providers.mjs');
  // write-app-metadata.mjs moved on: the stakeholder settings edit replaced the applied bytes in
  // production (run 40189560481, 2026-10-25), so its row expects that edit's applied bytes, which are
  // main's; write.mjs is unchanged.
  const MOVED_ON = { [APP]: 'aws/tests/fixtures/production-stakeholder-settings-edit-applied-manifest-2026-10-25.json' };
  for (const name of [APP, WRITE]) {
    const LIVE = applied.members[name].accepted_sha256;
    if (!MOVED_ON[name]) assert.equal(LIVE, sha(`aws/functions/api/${name}`), name);
    assert.ok(localImports(fs.readFileSync(path.join(API, name), 'utf8'), name).includes(ADD), `${name} imports ${ADD}`);
    assert.deepEqual(manifest.members[name], { live_sha256: BEFORE[name], accepted_sha256: LIVE, operation: 'replace' }, name);
    assert.deepEqual(applied.members[name], { live_sha256: LIVE, accepted_sha256: LIVE, operation: 'replace', previous_manifest: MANIFEST_REL }, name);
    const row = PLAN.members[name];
    // write-app-metadata.mjs moved on again: the mortgage company editor (2026-11-04, production run
    // 41905275534) REPLACEd the stakeholder settings edit applied bytes; the row expects main's bytes.
    const editor = MORTGAGE_EDITOR.members[name];
    assert.equal(row.operation, 'replace', name);
    // The mortgage company delete plan (2026-11-05) moves it on again, planning only, expecting the editor's
    // applied bytes live.
    assert.equal(row.manifest, editor ? editorRowManifest(name) : MOVED_ON[name] || APPLIED_REL, name);
    if (editor) assert.equal(editor.previous_manifest, MOVED_ON[name], name);
    assert.equal(row.accepted_sha256, sha(`aws/functions/api/${name}`), name);
    assert.equal(row.expected_live_sha256, MOVED_ON[name] ? editorRowLive(name) : LIVE, name);
    const done = await run(inspect(name), { root: ROOT, inspectLive: liveFor(name, { sha256: row.accepted_sha256 }) });
    assert.equal(done.state, 'ALREADY_ACCEPTED', name);
    await assert.rejects(
      run(inspect(name), { root: ROOT, inspectLive: liveFor(name, { sha256: BEFORE[name] }) }),
      (error) => error.code === CODES.SOURCE_RECONCILIATION_REQUIRED,
      name,
    );
  }
  assert.equal(PLAN.members[APP].sql_before, 'aws/workflows/sql/93_tenant_company_info.sql');
  assert.equal(PLAN.members[WRITE].sql_before, null);
});

test('Stakeholder settings edit: write-allowlist.mjs, write-app-metadata.mjs and write-check-workflow.mjs replace the bytes production runs 39636816351 and 40089767778 put live', async () => {
  const MANIFEST_REL = 'aws/tests/fixtures/production-stakeholder-settings-edit-manifest-2026-10-25.json';
  const APPLIED_REL = 'aws/tests/fixtures/production-stakeholder-settings-edit-applied-manifest-2026-10-25.json';
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, MANIFEST_REL), 'utf8'));
  const readJson = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
  const ALLOWLIST = 'write-allowlist.mjs';
  const APP = 'write-app-metadata.mjs';
  const WORKFLOW_WRITES = 'write-check-workflow.mjs';
  // The live bytes, each from its recorded evidence: the production rebuild section that accepted
  // write-allowlist.mjs, the applied write echo manifest, and the release manifest whose
  // write-check-workflow.mjs bytes the deterministic rebuilds of main put live.
  const rebuild = readJson('ops/deployment-guard/lambda-rebuild-plan.json').environments.production.history[1];
  assert.equal(rebuild.applied.run_id, '39636816351');
  const LIVE = {
    [ALLOWLIST]: rebuild.members[ALLOWLIST].accepted_sha256,
    [APP]: readJson('aws/tests/fixtures/production-write-echo-secret-columns-applied-manifest-2026-10-24.json').members[APP].accepted_sha256,
    [WORKFLOW_WRITES]: readJson('aws/tests/fixtures/production-release-lock-pin-manifest-2026-10-17.json').members[WORKFLOW_WRITES].accepted_sha256,
  };
  const SQL_BEFORE = {
    [ALLOWLIST]: 'aws/workflows/sql/93_tenant_company_info.sql',
    [APP]: 'aws/workflows/sql/93_tenant_company_info.sql',
    [WORKFLOW_WRITES]: 'aws/workflows/sql/89_check_intake_items_column_update.sql',
  };
  assert.equal(manifest.workstream_id, 'production-stakeholder-settings-edit');
  assert.equal(manifest.deploy_authorized, false);
  assert.match(manifest.authorization, /^Pending owner review \(2026-10-25\)/);
  assert.deepEqual(Object.keys(manifest.members), [ALLOWLIST, APP, WORKFLOW_WRITES]);
  for (const runId of ['39636816351', '39669873076', '40089767778']) {
    assert.match(manifest.notes, new RegExp(runId), runId);
    assert.match(PLAN.notes, new RegExp(runId), runId);
  }
  const inspect = (name) => ({ ...ENV, CHECKSOPS_PRODUCTION_DEPLOY_MODE: 'inspect', CHECKSOPS_PRODUCTION_OVERLAY_MEMBER: name });
  for (const name of [ALLOWLIST, APP, WORKFLOW_WRITES]) {
    // The bytes this edit accepted and applied: main's, except where the mortgage company editor
    // (2026-11-04) has since replaced them; that row expects main's bytes and names its applied record.
    const onMain = appliedBytes(name);
    const editor = MORTGAGE_EDITOR.members[name];
    assert.notEqual(onMain, LIVE[name], name);
    assert.deepEqual(manifest.members[name], { live_sha256: LIVE[name], accepted_sha256: onMain, operation: 'replace' }, name);
    // Applied 2026-10-25 (next test): the row expects the applied bytes, so the pre-apply bytes this
    // manifest planned to replace are now drift.
    assert.deepEqual(PLAN.members[name], {
      operation: 'replace',
      accepted_sha256: sha(`aws/functions/api/${name}`),
      expected_live_sha256: editorRowLive(name),
      sql_before: SQL_BEFORE[name],
      // write-check-workflow.mjs moves on with the Mortgage Desk send plan (2026-11-10), planning only.
      manifest: editor || MORTGAGE_DESK_SEND.members[name] ? editorRowManifest(name) : APPLIED_REL,
    }, name);
    assert.equal(resolvePlannedMember(name, { root: ROOT, plan: PLAN }).ok, true, name);
    await assert.rejects(
      run(inspect(name), { root: ROOT, inspectLive: liveFor(name, { sha256: LIVE[name] }) }),
      (error) => error.code === CODES.SOURCE_RECONCILIATION_REQUIRED,
      name,
    );
    if (editor) {
      // The bytes this edit applied are now drift; main's are accepted.
      await assert.rejects(
        run(inspect(name), { root: ROOT, inspectLive: liveFor(name, { sha256: onMain }) }),
        (error) => error.code === CODES.SOURCE_RECONCILIATION_REQUIRED,
        name,
      );
    }
    const accepted = sha(`aws/functions/api/${name}`);
    assert.equal((await run(inspect(name), { root: ROOT, inspectLive: liveFor(name, { sha256: accepted }) })).state, 'ALREADY_ACCEPTED', name);
  }
  // Each in its existing place: the allowlist, then the writer, then the forwarder that opens the
  // route; the Moov send module and providers.mjs stay last.
  const at = (name) => PLAN.order.indexOf(name);
  assert.ok(at(ALLOWLIST) < at(APP) && at(APP) < at(WORKFLOW_WRITES));
  assert.deepEqual(PLAN_PRE_T2B.order.slice(-2), ['providers/production/moov-send.mjs', 'providers.mjs']);
  // SQL 114 is not yet a recorded prerequisite: the plan names it in the notes, not as a hold.
  assert.equal(PLAN.sql_prerequisites['aws/workflows/sql/114_stakeholder_accounts_settings_update_grant.sql'], undefined);
  assert.match(PLAN.notes, /apply production SQL 114 before write-check-workflow\.mjs/);
});

test('Staging sends: moov-send.mjs and providers.mjs record the bytes production runs 40222560555 and 40222801952 applied', async () => {
  const MANIFEST_REL = 'aws/tests/fixtures/production-sandbox-send-manifest-2026-10-25.json';
  const APPLIED_REL = 'aws/tests/fixtures/production-sandbox-send-applied-manifest-2026-10-25.json';
  const readJson = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
  const manifest = readJson(MANIFEST_REL);
  const applied = readJson(APPLIED_REL);
  const SEND = 'providers/production/moov-send.mjs';
  const PROVIDERS = 'providers.mjs';
  // The pre-apply live bytes, each from its recorded evidence: the 2026-10-13 send manifest's accepted
  // bytes (main's file as of #1187, observed live by read-only production inspect 40221211781) and the
  // Moov payees applied bytes.
  const BEFORE = {
    [SEND]: readJson('aws/tests/fixtures/production-moov-send-manifest-2026-10-13.json').members[SEND].accepted_sha256,
    [PROVIDERS]: readJson('aws/tests/fixtures/production-moov-payees-applied-manifest-2026-10-24.json').members[PROVIDERS].accepted_sha256,
  };
  // Staging acceptance, production preflight inspect and production apply, per member.
  const RUNS = {
    [SEND]: ['40197877443', '40222492629', '40222560555'],
    [PROVIDERS]: ['40198273983', '40222650555', '40222801952'],
  };
  assert.equal(manifest.workstream_id, 'production-sandbox-send');
  assert.equal(manifest.deploy_authorized, false);
  assert.equal(applied.workstream_id, 'production-sandbox-send-applied');
  assert.equal(applied.deploy_authorized, false);
  assert.match(applied.authorization, /^Record only \(2026-10-25\)/);
  assert.deepEqual(Object.keys(manifest.members), [SEND, PROVIDERS]);
  assert.deepEqual(Object.keys(applied.members), [SEND, PROVIDERS]);
  assert.match(PLAN.notes, /Staging sends applied 2026-10-25 on main 8d8235be9/);
  const inspect = (name) => ({ ...ENV, CHECKSOPS_PRODUCTION_DEPLOY_MODE: 'inspect', CHECKSOPS_PRODUCTION_OVERLAY_MEMBER: name });
  // moov-send.mjs has since moved on to payee sends (applied 2026-10-26, its own test below): its row
  // expects main's newer bytes live and names the onboarding and payee sends applied manifest.
  const MOVED_ON = { [SEND]: 'aws/tests/fixtures/production-onboarding-payee-send-applied-manifest-2026-10-26.json' };
  // providers.mjs has since moved on to the transfer to bank REPLACE (planning only, its own test at the end), which starts
  // from these applied bytes: its row is read as it stood before that plan, and main's bytes as t2bApplied.
  for (const name of [SEND, PROVIDERS]) {
    const LIVE = applied.members[name].accepted_sha256;
    if (!MOVED_ON[name]) assert.equal(t2bApplied(name), LIVE, name);
    assert.notEqual(LIVE, BEFORE[name], name);
    // The planned manifest keeps the pre-apply state; the applied manifest chains to it.
    assert.deepEqual(manifest.members[name], { live_sha256: BEFORE[name], accepted_sha256: LIVE, operation: 'replace' }, name);
    assert.deepEqual(applied.members[name], { live_sha256: LIVE, accepted_sha256: LIVE, operation: 'replace', previous_manifest: MANIFEST_REL }, name);
    // The plan row expects the applied bytes and names the applied manifest (or the one it moved on to).
    const row = PLAN_PRE_T2B.members[name];
    // moov-send.mjs moved on again: the payroll send (2026-11-04, production run 41937571704) REPLACEd the
    // payee sends applied bytes; the row expects main's bytes and names the payroll send applied record.
    // And again: the partner send from a shared check REPLACEd the payroll send applied bytes, applied 2026-11-13
    // (production run 43354757238); the row expects main's bytes and names the partner send applied record.
    const payroll = name === PAYROLL_SEND_MEMBER ? PAYROLL_SEND.members[name] : null;
    const partnerSend = name === PAYROLL_SEND_MEMBER ? PARTNER_SEND.members[name] : null;
    assert.equal(row.operation, 'replace', name);
    assert.equal(row.manifest, partnerSend ? PARTNER_SEND_APPLIED_REL : MOVED_ON[name] || APPLIED_REL, name);
    if (payroll) assert.equal(payroll.previous_manifest, MOVED_ON[name], name);
    if (partnerSend) assert.equal(partnerSend.previous_manifest, PAYROLL_SEND_APPLIED_REL, name);
    assert.equal(row.expected_live_sha256, MOVED_ON[name] ? row.accepted_sha256 : LIVE, name);
    assert.equal(row.accepted_sha256, t2bApplied(name), name);
    assert.equal(resolvePlannedMember(name, { root: ROOT, plan: PLAN }).ok, true, name);
    for (const runId of RUNS[name]) {
      assert.match(applied.notes, new RegExp(`run ${runId}`), `${name} ${runId}`);
      assert.match(PLAN.notes, new RegExp(runId), `${name} ${runId}`);
    }
    const done = await run(inspect(name), { root: ROOT, inspectLive: liveFor(name, { sha256: PLAN.members[name].accepted_sha256 }) });
    assert.equal(done.state, 'ALREADY_ACCEPTED', name);
    assert.equal(done.mutation, false, name);
    if (T2B.members[name]) {
      // The transfer to bank REPLACE starts from these applied bytes: READY on them.
      assert.equal(PLAN.members[name].expected_live_sha256, LIVE, name);
      assert.equal((await run(inspect(name), { root: ROOT, inspectLive: liveFor(name, { sha256: LIVE }) })).state, 'READY', name);
    }
    // The pre-apply bytes are no longer an accepted live state.
    await assert.rejects(
      run(inspect(name), { root: ROOT, inspectLive: liveFor(name, { sha256: BEFORE[name] }) }),
      (error) => error.code === CODES.SOURCE_RECONCILIATION_REQUIRED,
      name,
    );
  }
  assert.match(applied.notes, /run 40222963538/);
  assert.deepEqual(PLAN_PRE_T2B.order.slice(-2), [SEND, PROVIDERS]);
  assert.ok(localImports(fs.readFileSync(path.join(ROOT, 'aws/functions/api', SEND), 'utf8'), SEND).includes('providers/parity/caller.mjs'));
});

test('Payee sends: moov-send.mjs replaced the bytes production run 40222560555 applied; production run 40391523374 applied main\'s bytes', async () => {
  const APPLIED_REL = 'aws/tests/fixtures/production-onboarding-payee-send-applied-manifest-2026-10-26.json';
  const MANIFEST_REL = 'aws/tests/fixtures/production-payee-send-manifest-2026-10-26.json';
  const readJson = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
  const manifest = readJson(MANIFEST_REL);
  const SEND = 'providers/production/moov-send.mjs';
  // The live bytes, from their recorded evidence: the staging sends applied manifest.
  const LIVE = readJson('aws/tests/fixtures/production-sandbox-send-applied-manifest-2026-10-25.json').members[SEND].accepted_sha256;
  // The bytes this change applied: main's until the payroll send plan (2026-11-04) moved the row on.
  const onMain = PAYROLL_SEND.members[SEND].live_sha256;
  assert.equal(manifest.workstream_id, 'production-payee-send');
  assert.equal(manifest.deploy_authorized, false);
  assert.match(manifest.authorization, /^Pending owner review \(2026-10-26\)/);
  assert.deepEqual(Object.keys(manifest.members), [SEND]);
  assert.match(PLAN.notes, /Payee sends \(2026-10-26, planning only, not authorized\)/);
  assert.notEqual(onMain, LIVE);
  assert.deepEqual(manifest.members[SEND], { live_sha256: LIVE, accepted_sha256: onMain, operation: 'replace' });
  // Applied 2026-10-26: the applied manifest chains to the planned one; the row expects main's bytes.
  const applied = readJson(APPLIED_REL);
  assert.deepEqual(applied.members[SEND], { live_sha256: onMain, accepted_sha256: onMain, operation: 'replace', previous_manifest: MANIFEST_REL });
  assert.match(applied.notes, /production apply run 40391523374/);
  assert.match(applied.notes, /staging apply run 40381567460/);
  // (Read as it stood before the vendor payments API plan, 2026-11-13, which REPLACEs the partner send applied bytes.)
  const row = PLAN_PRE_VENDOR_API.members[SEND];
  // The row has moved on twice: the payroll send (production run 41937571704) replaced these applied bytes,
  // and the partner send from a shared check replaced the payroll send applied bytes with main's, applied 2026-11-13
  // (production run 43354757238); the row expects main's bytes and names the partner send applied record.
  assert.equal(PAYROLL_SEND.members[SEND].previous_manifest, APPLIED_REL);
  const payrollApplied = PARTNER_SEND.members[SEND].live_sha256;
  assert.equal(payrollApplied, PAYROLL_SEND.members[SEND].accepted_sha256);
  assert.deepEqual(row, { operation: 'replace', accepted_sha256: vendorApiApplied(SEND), expected_live_sha256: vendorApiApplied(SEND), sql_before: null, manifest: PARTNER_SEND_APPLIED_REL });
  assert.equal(resolvePlannedMember(SEND, { root: ROOT, plan: PLAN }).ok, true);
  const inspect = { ...ENV, CHECKSOPS_PRODUCTION_DEPLOY_MODE: 'inspect', CHECKSOPS_PRODUCTION_OVERLAY_MEMBER: SEND };
  // The pre-apply bytes are no longer an accepted live state.
  await assert.rejects(run(inspect, { root: ROOT, inspectLive: liveFor(SEND, { sha256: LIVE }) }), (error) => error.code === CODES.SOURCE_RECONCILIATION_REQUIRED);
  // The bytes this change applied are now drift too; main's are accepted.
  await assert.rejects(run(inspect, { root: ROOT, inspectLive: liveFor(SEND, { sha256: onMain }) }), (error) => error.code === CODES.SOURCE_RECONCILIATION_REQUIRED);
  const done = await run(inspect, { root: ROOT, inspectLive: liveFor(SEND, { sha256: sha(`aws/functions/api/${SEND}`) }) });
  assert.equal(done.state, 'ALREADY_ACCEPTED');
  assert.deepEqual(PLAN_PRE_T2B.order.slice(-2), [SEND, 'providers.mjs']);
});

test('Onboarding reconciliation: four live onboarding members replaced the bytes the 2026-10-21 rebuild put live; production runs applied main\'s bytes', async () => {
  const APPLIED_REL = 'aws/tests/fixtures/production-onboarding-payee-send-applied-manifest-2026-10-26.json';
  const APPLY_RUNS = { 'providers/onboarding/store.mjs': '40390899889', 'providers/onboarding/documents.mjs': '40391039339', 'providers/onboarding/moov-sync.mjs': '40391217210', 'providers/onboarding/handlers.mjs': '40391366018' };
  const MANIFEST_REL = 'aws/tests/fixtures/production-moov-onboarding-reconcile-manifest-2026-10-26.json';
  const readJson = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
  const manifest = readJson(MANIFEST_REL);
  const RELEASE = readJson('aws/tests/fixtures/production-release-lock-pin-manifest-2026-10-17.json');
  // Read-only production inspect that observed each live member.
  const RUNS = {
    'providers/onboarding/store.mjs': '40384161502',
    'providers/onboarding/documents.mjs': '40382966241',
    'providers/onboarding/moov-sync.mjs': '40383433363',
    'providers/onboarding/handlers.mjs': '40383259853',
  };
  const NAMES = Object.keys(RUNS);
  assert.equal(manifest.workstream_id, 'production-moov-onboarding-reconcile');
  assert.equal(manifest.deploy_authorized, false);
  assert.match(manifest.authorization, /^Pending owner review \(2026-10-26\)/);
  assert.deepEqual(Object.keys(manifest.members), NAMES);
  assert.match(manifest.notes, /run 39669873076/);
  assert.match(PLAN.notes, /Onboarding reconciliation \(2026-10-26, planning only, not authorized\)/);
  const inspect = (name) => ({ ...ENV, CHECKSOPS_PRODUCTION_DEPLOY_MODE: 'inspect', CHECKSOPS_PRODUCTION_OVERLAY_MEMBER: name });
  // The bank verified-means-linked plan (2026-11-20, planning only) has since moved handlers.mjs on: its applied bytes
  // are read from that plan's manifest (live_sha256), and its row as it stood before that plan.
  const LATER = readJson('aws/tests/fixtures/production-bank-verified-connected-manifest-2026-11-20.json').members;
  for (const name of NAMES) {
    const moved = LATER[name];
    if (moved) assert.equal(moved.previous_manifest, APPLIED_REL, name);
    const onMain = moved ? moved.live_sha256 : sha(`aws/functions/api/${name}`);
    if (moved) {
      // Applied and recorded: the row expects the later plan's applied bytes and names its applied record.
      const BANK_APPLIED_REL = 'aws/tests/fixtures/production-bank-verified-connected-applied-manifest-2026-11-20.json';
      assert.deepEqual(readJson(BANK_APPLIED_REL).members[name], { live_sha256: moved.accepted_sha256, accepted_sha256: moved.accepted_sha256, operation: 'replace', previous_manifest: 'aws/tests/fixtures/production-bank-verified-connected-manifest-2026-11-20.json' }, name);
      // (Read as it stood before the SQL 177 bank numbers API plan, 2026-12-04, planning only, which moved it on again.)
      const pre177 = PLAN_PRE_SQL177.members[name];
      assert.deepEqual([pre177.accepted_sha256, pre177.expected_live_sha256, pre177.manifest], [moved.accepted_sha256, moved.accepted_sha256, BANK_APPLIED_REL], name);
    }
    const row = moved
      ? { ...PLAN_PRE_SQL177.members[name], accepted_sha256: moved.live_sha256, expected_live_sha256: moved.live_sha256, manifest: moved.previous_manifest }
      : PLAN.members[name];
    const entry = manifest.members[name];
    // The live bytes, from their recorded evidence: the 2026-10-17 release manifest's accepted bytes
    // (main's file at 008af40e2, which the 2026-10-21 rebuild deployed; observed by RUNS[name]).
    const live = RELEASE.members[name].accepted_sha256;
    assert.notEqual(onMain, live, name);
    assert.deepEqual(entry, { live_sha256: live, accepted_sha256: onMain, operation: 'replace', previous_manifest: entry.previous_manifest }, name);
    // The manifest that planned main's bytes still records them as accepted.
    assert.equal(readJson(entry.previous_manifest).members[name].accepted_sha256, onMain, name);
    // Applied 2026-10-26: the applied manifest chains to the planned one; the row expects main's bytes.
    assert.deepEqual(readJson(APPLIED_REL).members[name], { live_sha256: onMain, accepted_sha256: onMain, operation: 'replace', previous_manifest: MANIFEST_REL }, name);
    assert.match(readJson(APPLIED_REL).notes, new RegExp(`production apply run ${APPLY_RUNS[name]}`), name);
    assert.equal(row.operation, 'replace', name);
    assert.equal(row.accepted_sha256, onMain, name);
    assert.equal(row.expected_live_sha256, onMain, name);
    assert.equal(row.manifest, APPLIED_REL, name);
    assert.match(manifest.notes, new RegExp(`run ${RUNS[name]}`), name);
    assert.equal(resolvePlannedMember(name, { root: ROOT, plan: PLAN }).ok, true, name);
    // The pre-apply bytes are no longer an accepted live state.
    await assert.rejects(run(inspect(name), { root: ROOT, inspectLive: liveFor(name, { sha256: live }) }), (error) => error.code === CODES.SOURCE_RECONCILIATION_REQUIRED, name);
    // A member a later plan moved on (and that plan applied, 2026-11-20, recorded) no longer accepts these bytes live: a
    // reconciliation stop; the later plan's applied bytes are the accepted state.
    if (moved) {
      await assert.rejects(run(inspect(name), { root: ROOT, inspectLive: liveFor(name, { sha256: onMain }) }), (error) => error.code === CODES.SOURCE_RECONCILIATION_REQUIRED, name);
      // (Since the SQL 177 bank numbers API plan, 2026-12-04, planning only, those applied bytes are its starting point: READY,
      // and main's bytes ALREADY_ACCEPTED.)
      assert.equal((await run(inspect(name), { root: ROOT, inspectLive: liveFor(name, { sha256: moved.accepted_sha256 }) })).state, SQL177_API.members[name] ? 'READY' : 'ALREADY_ACCEPTED', name);
      assert.equal((await run(inspect(name), { root: ROOT, inspectLive: liveFor(name, { sha256: sha(`aws/functions/api/${name}`) }) })).state, 'ALREADY_ACCEPTED', name);
    } else {
      const done = await run(inspect(name), { root: ROOT, inspectLive: liveFor(name, { sha256: onMain }) });
      assert.equal(done.state, 'ALREADY_ACCEPTED', name);
    }
  }
  // Plan order: the four members in this order, before the send module and providers.mjs.
  const at = (name) => PLAN.order.indexOf(name);
  for (let i = 1; i < NAMES.length; i += 1) assert.ok(at(NAMES[i - 1]) < at(NAMES[i]), NAMES[i]);
  assert.ok(at(NAMES[NAMES.length - 1]) < at('providers/production/moov-send.mjs'));
  const applied = readJson(APPLIED_REL);
  assert.equal(applied.workstream_id, 'production-onboarding-payee-send-applied');
  assert.equal(applied.deploy_authorized, false);
  assert.match(applied.authorization, /^Record only \(2026-10-26\)/);
  assert.deepEqual(Object.keys(applied.members), [...NAMES, 'providers/production/moov-send.mjs']);
  assert.match(applied.notes, /SSM 8a72e2fc-c769-4ebf-9f00-64feb23d1df4/);
  assert.match(PLAN.notes, /Onboarding and payee sends applied 2026-10-26 on main 31a84414a/);
});

test('Tenant lifecycle: tenant-billing-handlers.mjs replaced the bytes production ran; production run 40425235000 applied main\'s bytes', async () => {
  const MANIFEST_REL = 'aws/tests/fixtures/production-tenant-lifecycle-manifest-2026-10-26.json';
  const APPLIED_REL = 'aws/tests/fixtures/production-tenant-lifecycle-applied-manifest-2026-10-27.json';
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, MANIFEST_REL), 'utf8'));
  const HANDLERS = 'tenant-billing-handlers.mjs';
  // The live bytes: the fee-collection pin's accepted bytes, which read-only production overlay
  // inspect run 40422339860 reported live (ALREADY_ACCEPTED).
  const fees = JSON.parse(fs.readFileSync(path.join(ROOT, 'aws/tests/fixtures/production-fee-collection-pin-manifest-2026-10-17.json'), 'utf8'));
  const LIVE = fees.members[HANDLERS].accepted_sha256;
  // The bytes production run 40425235000 applied; main has since moved on to finding 6 (its own test).
  const onMain = TENANT_LIFECYCLE_APPLIED_BYTES;
  assert.equal(manifest.workstream_id, 'production-tenant-lifecycle');
  assert.equal(manifest.deploy_authorized, false);
  assert.match(manifest.authorization, /^Pending owner review \(2026-10-26\)/);
  assert.match(manifest.notes, /run 40422339860/);
  assert.deepEqual(Object.keys(manifest.members), [HANDLERS]);
  assert.match(PLAN.notes, /Tenant lifecycle \(2026-10-26, planning only, not authorized\)/);
  assert.notEqual(onMain, LIVE);
  assert.deepEqual(manifest.members[HANDLERS], { live_sha256: LIVE, accepted_sha256: onMain, operation: 'replace' });
  // Not held for SQL 117: the new actions answer 'needs database update SQL 117' until it is applied.
  const SQL102 = 'aws/workflows/sql/102_platform_owner_tenant_profile.sql';
  // Applied 2026-10-27: the applied manifest chains to the planned one; the row expects main's bytes.
  const applied = JSON.parse(fs.readFileSync(path.join(ROOT, APPLIED_REL), 'utf8'));
  assert.equal(applied.workstream_id, 'production-tenant-lifecycle-applied');
  assert.equal(applied.deploy_authorized, false);
  assert.match(applied.authorization, /^Record only \(2026-10-27\)/);
  assert.deepEqual(applied.members[HANDLERS], { live_sha256: onMain, accepted_sha256: onMain, operation: 'replace', previous_manifest: MANIFEST_REL });
  for (const runId of ['40424663073', '40425119783', '40425235000', '40425379817']) assert.match(applied.notes, new RegExp(`run ${runId}`), runId);
  assert.match(applied.notes, /RevisionId 70379dc2-6a82-4deb-944a-3de6b2bda245/);
  assert.match(PLAN.notes, /Tenant lifecycle applied 2026-10-27 on main 89159a7e2/);
  // The row then followed the finding 6 REPLACE, which started from these applied bytes and was applied
  // 2026-10-30 (production run 40992697854), and then the money-write flag REPLACE (finding 14 step 1,
  // its own test), which starts from the finding 6 applied bytes.
  const finding6 = JSON.parse(fs.readFileSync(path.join(ROOT, APPLY_EVENT_STAGING_ONLY_APPLIED_REL), 'utf8')).members[HANDLERS].accepted_sha256;
  assertMovedToMoneyWrite(HANDLERS, { live: finding6, previous: APPLY_EVENT_STAGING_ONLY_APPLIED_REL });
  assert.equal(PLAN_PRE_VENDOR_API.members[HANDLERS].sql_before, laterPlan(HANDLERS)?.sql ?? SQL102);
  assert.match(fs.readFileSync(path.join(API, HANDLERS), 'utf8'), /needs database update SQL 117/);
  assert.equal(resolvePlannedMember(HANDLERS, { root: ROOT, plan: PLAN }).ok, true);
  const inspect = { ...ENV, CHECKSOPS_PRODUCTION_DEPLOY_MODE: 'inspect', CHECKSOPS_PRODUCTION_OVERLAY_MEMBER: HANDLERS };
  // Neither the pre-apply bytes nor these applied bytes are an accepted live state any more.
  for (const other of [LIVE, onMain]) {
    await assert.rejects(run(inspect, { root: ROOT, inspectLive: liveFor(HANDLERS, { sha256: other }) }), (error) => error.code === CODES.SOURCE_RECONCILIATION_REQUIRED, other);
  }
  const now = await run(inspect, { root: ROOT, inspectLive: liveFor(HANDLERS, { sha256: PLAN.members[HANDLERS].accepted_sha256 }) });
  assert.equal(now.state, 'ALREADY_ACCEPTED');
});

test('Stakeholder settings edit: the three members record the bytes production runs 40189236116, 40189560481 and 40189657073 applied', () => {
  const PLANNED_REL = 'aws/tests/fixtures/production-stakeholder-settings-edit-manifest-2026-10-25.json';
  const APPLIED_REL = 'aws/tests/fixtures/production-stakeholder-settings-edit-applied-manifest-2026-10-25.json';
  const planned = JSON.parse(fs.readFileSync(path.join(ROOT, PLANNED_REL), 'utf8'));
  const applied = JSON.parse(fs.readFileSync(path.join(ROOT, APPLIED_REL), 'utf8'));
  // Staging acceptance, production preflight inspect and production apply, per member.
  const RUNS = {
    'write-allowlist.mjs': ['40187607327', '40189124128', '40189236116'],
    'write-app-metadata.mjs': ['40187714948', '40189305061', '40189560481'],
    'write-check-workflow.mjs': ['40187824410', '40189127903', '40189657073'],
  };
  assert.deepEqual(Object.keys(applied.members), Object.keys(RUNS));
  for (const [member, runs] of Object.entries(RUNS)) {
    const onMain = appliedBytes(member);
    const row = PLAN.members[member];
    // The plan row expects the applied bytes and names the applied manifest, or, for the two members the
    // mortgage company editor plan (2026-11-04) moves on, that plan, which chains back to this record.
    const editor = MORTGAGE_EDITOR.members[member];
    assert.equal(row.operation, 'replace', member);
    assert.equal(row.accepted_sha256, sha(`aws/functions/api/${member}`), member);
    // write-check-workflow.mjs moved on with the Mortgage Desk send (2026-11-10, production run 42881616413,
    // recorded applied): main's bytes expected live, that applied record named.
    assert.equal(row.expected_live_sha256, editor || MORTGAGE_DESK_SEND.members[member] ? editorRowLive(member) : onMain, member);
    assert.equal(row.manifest, editor || MORTGAGE_DESK_SEND.members[member] ? editorRowManifest(member) : APPLIED_REL, member);
    if (editor) assert.equal(editor.previous_manifest, APPLIED_REL, member);
    assert.deepEqual(applied.members[member], {
      live_sha256: onMain, accepted_sha256: onMain, operation: 'replace', previous_manifest: PLANNED_REL,
    }, member);
    // The planned manifest keeps the pre-apply state.
    assert.notEqual(planned.members[member].live_sha256, onMain, member);
    assert.equal(planned.members[member].accepted_sha256, onMain, member);
    for (const runId of runs) {
      assert.match(applied.notes, new RegExp(`run ${runId}`), `${member} ${runId}`);
      assert.match(PLAN.notes, new RegExp(runId), `${member} ${runId}`);
    }
  }
  assert.equal(applied.workstream_id, 'production-stakeholder-settings-edit-applied');
  assert.equal(applied.deploy_authorized, false);
  assert.match(applied.authorization, /^Record only/);
});

test('Production email to every recipient: email-policy.mjs records the bytes production run 40151123531 applied', () => {
  const MEMBER = 'email-policy.mjs';
  const PLANNED_REL = 'aws/tests/fixtures/production-email-any-recipient-manifest-2026-10-25.json';
  const APPLIED_REL = 'aws/tests/fixtures/production-email-any-recipient-applied-manifest-2026-10-25.json';
  const planned = JSON.parse(fs.readFileSync(path.join(ROOT, PLANNED_REL), 'utf8'));
  const applied = JSON.parse(fs.readFileSync(path.join(ROOT, APPLIED_REL), 'utf8'));
  const row = PLAN.members[MEMBER];
  const onMain = sha(`aws/functions/api/${MEMBER}`);
  // The plan row expects the applied bytes, which are main's bytes, and names the applied manifest.
  assert.equal(row.operation, 'replace');
  assert.equal(row.accepted_sha256, onMain);
  assert.equal(row.expected_live_sha256, onMain);
  assert.equal(row.manifest, APPLIED_REL);
  assert.deepEqual(applied.members[MEMBER], {
    live_sha256: onMain, accepted_sha256: onMain, operation: 'replace', previous_manifest: PLANNED_REL,
  });
  // The planned manifest keeps the pre-apply state: the bytes main had before #1230.
  assert.equal(planned.members[MEMBER].live_sha256, '83d73511e751130a939c2e92c0b995b45d5f9d3bdaa02d5ac04c5322a39fd3a6');
  assert.equal(planned.members[MEMBER].accepted_sha256, onMain);
  // Staging inspect and apply, production preflight inspect and apply.
  for (const runId of ['40150778782', '40150895108', '40151011646', '40151123531']) {
    assert.match(applied.notes, new RegExp(`run ${runId}`), runId);
  }
  for (const runId of ['40150895108', '40151011646', '40151123531']) assert.match(PLAN.notes, new RegExp(runId), runId);
  assert.equal(applied.workstream_id, 'production-email-any-recipient-applied');
  assert.equal(applied.deploy_authorized, false);
  assert.match(applied.authorization, /^Record only/);
});

test('Delete Check: workflow.mjs replaced the release 2026-10-17 bytes; production run 40530367414 applied main\'s bytes', async () => {
  const MEMBER = 'workflow.mjs';
  const MANIFEST_REL = 'aws/tests/fixtures/production-delete-check-shared-delete-manifest-2026-10-27.json';
  const APPLIED_REL = 'aws/tests/fixtures/production-delete-check-applied-manifest-2026-10-27.json';
  const RELEASE = 'aws/tests/fixtures/production-release-lock-pin-manifest-2026-10-17.json';
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, MANIFEST_REL), 'utf8'));
  const applied = JSON.parse(fs.readFileSync(path.join(ROOT, APPLIED_REL), 'utf8'));
  const release = JSON.parse(fs.readFileSync(path.join(ROOT, RELEASE), 'utf8'));
  const STALE = 'ecd6f716d6a2203a05446afd24eb1bf9e5849e70e49a0ee86bde708fd36c1968';
  const BEFORE = '753ae14a0d04ded5782c653bd67c308067311f4fcebf835c0aac4e6659188138';
  const LIVE = 'c7159c4d9a74342f2a0f59a2836def78376c84d2781bbeb56dbb35ba83ed9337';
  // Reconcile (#1296): inspect run 40528072440 found the release 2026-10-17 bytes live, not the stale pre-apply ones.
  assert.match(PLAN.notes, /inspect run 40528072440/);
  assert.match(manifest.notes, /inspect run 40528072440/);
  assert.deepEqual([release.members[MEMBER].live_sha256, release.members[MEMBER].accepted_sha256], [STALE, BEFORE]);
  assert.equal(manifest.deploy_authorized, false);
  assert.deepEqual(manifest.members[MEMBER], { live_sha256: BEFORE, accepted_sha256: LIVE, operation: 'replace', previous_manifest: RELEASE });
  // Applied 2026-10-27: staging apply 40526348308, pre-apply inspect 40530101746, apply 40530367414, inspect 40530792383.
  for (const runId of ['40526348308', '40530101746', '40530367414', '40530792383']) {
    assert.match(PLAN.notes, new RegExp(runId), runId);
    assert.match(applied.notes, new RegExp(runId), runId);
  }
  assert.equal(applied.workstream_id, 'production-delete-check-applied');
  assert.equal(applied.deploy_authorized, false);
  assert.deepEqual(applied.members[MEMBER], { live_sha256: LIVE, accepted_sha256: LIVE, operation: 'replace', previous_manifest: MANIFEST_REL });
  // workflow.mjs moved on to the cash-job check link (its own test below), whose REPLACE started from
  // these applied bytes and was applied 2026-10-28 (production run 40617806077): they are no longer live.
  // The plan row has since moved on again, to the homeowner timeline link (its own test below), now applied, and then to
  // the Delete Check keep-charges REPLACE (its own test below), applied 2026-11-16 and recorded, and then to the Delete Check
  // deposit-queue REPLACE (its own test below), applied 2026-11-17 and recorded.
  const row = PLAN.members[MEMBER];
  assert.equal(row.operation, 'replace');
  // Since the Check Alt REPLACE was applied (2026-11-17) the row names that applied record.
  assert.equal(row.manifest, DELETE_CHECKALT_NOT_TAKEN_APPLIED_REL);
  assert.equal(JSON.parse(fs.readFileSync(path.join(ROOT, 'aws/tests/fixtures/production-cash-jobs-check-link-manifest-2026-10-27.json'), 'utf8')).members[MEMBER].live_sha256, LIVE);
  assert.notEqual(row.expected_live_sha256, LIVE);
  assert.notEqual(row.accepted_sha256, LIVE);
  const inspect = { ...ENV, CHECKSOPS_PRODUCTION_DEPLOY_MODE: 'inspect', CHECKSOPS_PRODUCTION_OVERLAY_MEMBER: MEMBER };
  await assert.rejects(
    run(inspect, { root: ROOT, inspectLive: liveFor(MEMBER, { sha256: BEFORE }) }),
    (error) => error.code === CODES.SOURCE_RECONCILIATION_REQUIRED,
  );
});

test('Cash jobs: workflow.mjs replaced the applied Delete Check bytes with the cash-job check link, held on SQL 121 (recorded live, #1321); production run 40617806077 applied main\'s bytes', async () => {
  const MEMBER = 'workflow.mjs';
  const MANIFEST_REL = 'aws/tests/fixtures/production-cash-jobs-check-link-manifest-2026-10-27.json';
  const APPLIED_REL = 'aws/tests/fixtures/production-cash-jobs-check-link-applied-manifest-2026-10-28.json';
  const PREVIOUS = 'aws/tests/fixtures/production-delete-check-applied-manifest-2026-10-27.json';
  const BEFORE = 'c7159c4d9a74342f2a0f59a2836def78376c84d2781bbeb56dbb35ba83ed9337';
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, MANIFEST_REL), 'utf8'));
  // The bytes production run 40617806077 applied; main has since moved on to the homeowner timeline link.
  const accepted = '0a8d1218eff03bc2f1785fd64d8f854ed17eef254f71bf9e91b270f86009d6e6';
  assert.equal(manifest.deploy_authorized, false);
  assert.match(manifest.authorization, /^Pending owner review/);
  assert.deepEqual(manifest.members[MEMBER], { live_sha256: BEFORE, accepted_sha256: accepted, operation: 'replace', previous_manifest: PREVIOUS });
  assert.equal(JSON.parse(fs.readFileSync(path.join(ROOT, PREVIOUS), 'utf8')).members[MEMBER].accepted_sha256, BEFORE);
  // Applied 2026-10-28: staging apply 40617170536, pre-apply inspect 40617322899, apply 40617806077 (VERIFIED).
  const appliedManifest = JSON.parse(fs.readFileSync(path.join(ROOT, APPLIED_REL), 'utf8'));
  for (const runId of ['40617170536', '40617322899', '40617806077']) {
    assert.match(PLAN.notes, new RegExp(runId), runId);
    assert.match(appliedManifest.notes, new RegExp(runId), runId);
  }
  assert.match(appliedManifest.notes, /ajOU0mbuCWhgoZUL5ARyOgtEXTy2NSe\+KUfAe7lVYd8=/);
  assert.match(appliedManifest.notes, /DEPLOY workflow\.mjs TO PRODUCTION/);
  assert.equal(appliedManifest.workstream_id, 'cash-jobs-check-link-applied');
  assert.equal(appliedManifest.deploy_authorized, false);
  assert.match(appliedManifest.authorization, /^Record only/);
  assert.deepEqual(appliedManifest.members, { [MEMBER]: { live_sha256: accepted, accepted_sha256: accepted, operation: 'replace', previous_manifest: MANIFEST_REL } });
  // The row moved on to the homeowner timeline link, whose REPLACE started from these applied bytes
  // and was applied 2026-10-29 (production run 40938518776).
  const row = PLAN.members[MEMBER];
  // Then on to the Delete Check keep-charges REPLACE, held on SQL 169, from those applied bytes (applied 2026-11-16), and on
  // to the deposit-queue REPLACE from the keep-charges applied bytes (applied 2026-11-17).
  // ... and on again to the refusal-message REPLACE (applied 2026-11-17), from the deposit-queue applied bytes, and to the
  // assigned-deposit REPLACE (applied 2026-11-17) from the refusal-message applied bytes, and then to the Check Alt
  // REPLACE (applied 2026-11-17) from the assigned-deposit applied bytes.
  assert.deepEqual(row, CHECKALT_NOT_TAKEN_ROW());
  assert.equal(JSON.parse(fs.readFileSync(path.join(ROOT, HOMEOWNER_TIMELINE_LINK_REL), 'utf8')).members[MEMBER].previous_manifest, APPLIED_REL);
  // SQL 121 is applied in staging (run 40591140684) and recorded live in production from its applied pin
  // (one-shot run 0ba96971, SSM 6bfda4a6, #1321).
  const pre = PLAN.sql_prerequisites[SQL121_FILE];
  assert.equal(pre.verified_live, true);
  assert.equal(pre.pin, 'ops/deployment-guard/sql121-cash-jobs-grants-production-apply.json');
  const applied = JSON.parse(fs.readFileSync(path.join(ROOT, pre.pin), 'utf8')).applied;
  assert.equal(applied.result, 'applied');
  assert.ok(pre.evidence.includes(`SSM ${applied.apply_ssm_command_id}`));
  assert.ok(pre.evidence.includes(applied.one_use_id));
  assert.ok(pre.evidence.includes('#1321'));
  assert.equal(resolvePlannedMember(MEMBER, { root: ROOT, plan: PLAN }).ok, true);
  const inspect = { ...ENV, CHECKSOPS_PRODUCTION_DEPLOY_MODE: 'inspect', CHECKSOPS_PRODUCTION_OVERLAY_MEMBER: MEMBER };
  // Neither these applied bytes nor the pre-apply bytes are an accepted live state any more.
  await assert.rejects(
    run(inspect, { root: ROOT, inspectLive: liveFor(MEMBER, { sha256: accepted }) }),
    (error) => error.code === CODES.SOURCE_RECONCILIATION_REQUIRED,
  );
  await assert.rejects(
    run(inspect, { root: ROOT, inspectLive: liveFor(MEMBER, { sha256: BEFORE }) }),
    (error) => error.code === CODES.SOURCE_RECONCILIATION_REQUIRED,
  );
  // The apply refused until SQL 121 was recorded verified live in production (the plan before that record,
  // over the pre-apply bytes).
  const before = structuredClone(PLAN);
  before.members[MEMBER].expected_live_sha256 = BEFORE;
  // The row as it stood then: held on SQL 121 (it now waits for SQL 169, the keep-charges REPLACE).
  before.members[MEMBER].sql_before = SQL121_FILE;
  before.sql_prerequisites[SQL121_FILE] = { ...pre, verified_live: false, evidence: null };
  await assert.rejects(
    run(applyEnv(MEMBER), applyDeps(MEMBER, { plan: before }).deps),
    (error) => error.code === CODES.PRODUCTION_APPROVAL_REQUIRED && error.details.sql_before === SQL121_FILE,
  );
});

test('Planned ADDs already live: tenant-management-v2.mjs and webhook-status.mjs replaced the bytes inspect runs 40574248610 and 40574427787 found; production runs 40576842354 and 40577212139 applied them', async () => {
  for (const [member, before, accepted, inspectRun, applyRun, manifestRel, appliedRel] of [
    ['tenant-management-v2.mjs', 'b4596d1078b9acb64d333eb2f241713ec42c5a3a2188eda69c5654fad8485835', '64539881783add1157d186e8504b86831ce4e6151a7b00c0ee8a892839735cb9', '40574248610', '40576842354', 'aws/tests/fixtures/production-tenant-management-v2-provider-status-manifest-2026-10-27.json', 'aws/tests/fixtures/production-tenant-management-v2-provider-status-applied-manifest-2026-10-27.json'],
    ['providers/onboarding/webhook-status.mjs', '45ac151c468ade3ed161ddd279545ffd58dd4b7dbe52f6769137f8fc51b4237f', '2f9570fa00d92898c1c4d656bede432def7ad02a05a8c428d50d7ff34ec917e7', '40574427787', '40577212139', 'aws/tests/fixtures/production-moov-webhook-verification-read-manifest-2026-10-27.json', 'aws/tests/fixtures/production-moov-webhook-verification-read-applied-manifest-2026-10-27.json'],
  ]) {
    const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, manifestRel), 'utf8'));
    const applied = JSON.parse(fs.readFileSync(path.join(ROOT, appliedRel), 'utf8'));
    assert.match(PLAN.notes, /inspect runs 40574248610 and 40574427787/);
    assert.match(PLAN.notes, new RegExp(`production apply run ${applyRun} VERIFIED`), member);
    assert.match(manifest.notes, new RegExp(`inspect run ${inspectRun}`), member);
    assert.equal(manifest.deploy_authorized, false, member);
    assert.deepEqual(manifest.members[member], { live_sha256: before, accepted_sha256: accepted, operation: 'replace' }, member);
    assert.match(applied.authorization, /^Record only/, member);
    assert.equal(applied.deploy_authorized, false, member);
    assert.match(applied.notes, new RegExp(`apply run ${applyRun}`), member);
    assert.deepEqual(applied.members[member], { live_sha256: accepted, accepted_sha256: accepted, operation: 'replace', previous_manifest: manifestRel }, member);
    const row = PLAN.members[member];
    assert.equal(row.operation, 'replace', member);
    assert.equal(row.expected_live_sha256, accepted, member);
    assert.equal(row.accepted_sha256, accepted, member);
    assert.equal(row.manifest, appliedRel, member);
    assert.equal(sha(`aws/functions/api/${member}`), accepted, member);
    const inspect = { ...ENV, CHECKSOPS_PRODUCTION_DEPLOY_MODE: 'inspect', CHECKSOPS_PRODUCTION_OVERLAY_MEMBER: member };
    const done = await run(inspect, { root: ROOT, inspectLive: liveFor(member, { sha256: accepted }) });
    assert.equal(done.state, 'ALREADY_ACCEPTED', member);
    assert.equal(done.mutation, false, member);
    // The pre-apply bytes are no longer an accepted live state.
    await assert.rejects(run(inspect, { root: ROOT, inspectLive: liveFor(member, { sha256: before }) }), member);
  }
});

test('Mortgage Desk return: ADD mortgage-desk-return.mjs held on SQL 122 (recorded live, #1324), then workflow-rpc.mjs, storage-write-auth.mjs and app-services.mjs replaced their accepted live bytes; production runs 40618256980 to 40621229388 applied main\'s bytes', async () => {
  const ADD = 'mortgage-desk-return.mjs';
  const REPLACES = ['workflow-rpc.mjs', 'storage-write-auth.mjs', 'app-services.mjs'];
  const SQL122 = 'aws/workflows/sql/122_mortgage_desk_return_to_tenant.sql';
  const MANIFEST_REL = 'aws/tests/fixtures/production-mortgage-desk-return-manifest-2026-10-27.json';
  const APPLIED_REL = 'aws/tests/fixtures/production-mortgage-desk-return-applied-manifest-2026-10-28.json';
  // The bytes each REPLACE starts from: the member's previously accepted bytes, live since
  // tenant-billing-engine.mjs's production apply (run 40577608750) passed the order gate.
  const LIVE = {
    'workflow-rpc.mjs': '6902fe6f89f91c52f251ae1218257a387d6d7dd1fdb0e07687f6c99dfd5591d3',
    'storage-write-auth.mjs': '593afcd11f9bcd50d0cef9ee5abdec5dea2ec9493d81e514aad46cfd19e461b8',
    'app-services.mjs': 'daab02f7199fef3a66b727ed0ac4ebc8315c675ea9b5025f18c1a53b197555f7',
  };
  const PREVIOUS = {
    'workflow-rpc.mjs': 'aws/tests/fixtures/production-referral-api-routes-applied-manifest-2026-10-23.json',
    'storage-write-auth.mjs': 'aws/tests/fixtures/production-release-lock-pin-manifest-2026-10-17.json',
    'app-services.mjs': 'aws/tests/fixtures/production-release-lock-pin-manifest-2026-10-17.json',
  };
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, MANIFEST_REL), 'utf8'));
  assert.equal(manifest.deploy_authorized, false);
  assert.match(manifest.authorization, /^Pending owner review/);
  assert.match(PLAN.notes, /run 40577608750/);
  const appliedManifest = JSON.parse(fs.readFileSync(path.join(ROOT, APPLIED_REL), 'utf8'));
  // The bytes each member was applied at (2026-10-28). app-services.mjs has since moved on: the Mortgage
  // Desk e-sign plan (production-mortgage-desk-esign-manifest-2026-10-28.json) REPLACEd it from these
  // applied bytes (production run 40778196802), so its row now names the e-sign applied manifest and
  // expects main's bytes live; the rest are main's too.
  const NEXT_REL = 'aws/tests/fixtures/production-mortgage-desk-esign-manifest-2026-10-28.json';
  const NEXT_APPLIED_REL = 'aws/tests/fixtures/production-mortgage-desk-esign-applied-manifest-2026-10-28.json';
  const MOVED_ON = ['app-services.mjs'];
  // storage-write-auth.mjs has moved on too: the partner storage writes plan REPLACEd it from these
  // applied bytes (production run 40908770516), recorded in the security hardening applied manifest.
  const PENDING = { 'storage-write-auth.mjs': PARTNER_STORAGE_WRITES_REL };
  // workflow-rpc.mjs moved on from these applied bytes: the Loss Draft escrow records and file close plan
  // (owner decisions 2026-10-30) REPLACEd it (production run 41190658796, 2026-10-31), recorded applied.
  const LOSS_DRAFT = { 'workflow-rpc.mjs': ['aws/tests/fixtures/production-loss-draft-escrow-close-manifest-2026-10-30.json', 'aws/tests/fixtures/production-loss-draft-escrow-close-applied-manifest-2026-10-31.json'] };
  const appliedAt = (member) => appliedManifest.members[member].accepted_sha256;
  // (The desk set monitoring plan, planning only, has since moved the ADD row on to a REPLACE held on SQL 166: the row is
  // read as it stood before it, and its applied bytes as deskMonitoringApplied.)
  const PLAN_PRE_MONITORING = deskMonitoringPre(structuredClone(PLAN));
  const addRow = PLAN_PRE_MONITORING.members[ADD];
  assert.deepEqual(addRow, { operation: 'add', accepted_sha256: deskMonitoringApplied(ADD), expected_live_sha256: null, sql_before: SQL122, manifest: MANIFEST_REL });
  const imports = localImports(fs.readFileSync(path.join(ROOT, 'aws/functions/api', ADD), 'utf8'), ADD);
  assert.deepEqual({ ...manifest.members[ADD], required_imports: [...manifest.members[ADD].required_imports].sort() }, { live_sha256: null, accepted_sha256: addRow.accepted_sha256, operation: 'add', required_imports: [...imports].sort() });
  // Its planned imports are live at their accepted bytes: before tenant-billing-engine.mjs in order (whose
  // production apply, run 40577608750, passed the order gate) or recorded applied (expected = accepted).
  for (const name of imports.filter((dep) => PLAN.members[dep])) {
    const row = PLAN.members[name];
    assert.ok(PLAN.order.indexOf(name) < PLAN.order.indexOf('tenant-billing-engine.mjs') || row.expected_live_sha256 === row.accepted_sha256, name);
  }
  // app-services.mjs has since moved on once more, to the transfer to bank REPLACE (planning only, its own test at the end):
  // the rows are read as they stood before that plan, and main's bytes as t2bApplied.
  // (storage-write-auth.mjs has moved on once more, to the storage legacy uploader folder REPLACE, 2026-11-24, planning
  // only: its row is read as it stood before that plan, and the bytes that plan moves on from stand for main's.)
  const preLegacyUploader = legacyUploaderPre(structuredClone(PLAN_PRE_T2B));
  const legacyUploaderApplied = (member) => (STORAGE_LEGACY_UPLOADER_RELS.includes(PLAN.members[member].manifest) ? STORAGE_LEGACY_UPLOADER.members[member].live_sha256 : t2bApplied(member));
  for (const member of REPLACES) {
    const row = preLegacyUploader.members[member];
    assert.equal(row.operation, 'replace', member);
    if (LOSS_DRAFT[member]) {
      const [plannedRel, appliedRel] = LOSS_DRAFT[member];
      // The second mortgagee plan (2026-11-10) moved it on again, applied 2026-11-10 (production run 42912070859):
      // main's bytes expected live, the second mortgagee applied record named.
      const moved = SECOND_MORTGAGEE.members[member];
      // (The deposit-release plan, 2026-11-11, moved it on once more, applied 2026-11-11: smRowLive, smManifest.)
      assert.equal(row.expected_live_sha256, moved ? smRowLive(member) : escrowApplied(member), member);
      assert.notEqual(row.accepted_sha256, appliedAt(member), member);
      assert.equal(row.manifest, moved ? smManifest(member) : appliedRel, member);
      if (moved) assert.equal(moved.previous_manifest, appliedRel, member);
      const next = JSON.parse(fs.readFileSync(path.join(ROOT, plannedRel), 'utf8')).members[member];
      assert.deepEqual(next, { live_sha256: appliedAt(member), accepted_sha256: escrowApplied(member), operation: 'replace', previous_manifest: APPLIED_REL }, member);
      assert.equal(JSON.parse(fs.readFileSync(path.join(ROOT, appliedRel), 'utf8')).members[member].previous_manifest, plannedRel, member);
    } else if (PENDING[member]) {
      assert.equal(row.expected_live_sha256, row.accepted_sha256, member);
      assert.equal(row.manifest, SECURITY_HARDENING_APPLIED_REL, member);
      const next = JSON.parse(fs.readFileSync(path.join(ROOT, PENDING[member]), 'utf8')).members[member];
      assert.deepEqual(next, { live_sha256: appliedAt(member), accepted_sha256: row.accepted_sha256, operation: 'replace', previous_manifest: APPLIED_REL }, member);
      assert.equal(JSON.parse(fs.readFileSync(path.join(ROOT, SECURITY_HARDENING_APPLIED_REL), 'utf8')).members[member].previous_manifest, PENDING[member], member);
    } else if (MOVED_ON.includes(member)) {
      // Applied 2026-10-28; the next REPLACE started from those applied bytes and is recorded applied too
      // (the e-sign applied manifest). The row has since moved on again: the wallet funding settings route
      // (2026-11-02, its own test below) REPLACEd it from the applied e-sign bytes; the fourth production rebuild
      // (apply 41469896446) put those bytes live, the public demo request REPLACEd them (production run 42105010522,
      // 2026-11-05, recorded applied), and the external disbursement record (its own test below) REPLACEd those
      // applied bytes (production run 42879179121, 2026-11-10): the row expects main's bytes and names its applied record.
      const nextApplied = JSON.parse(fs.readFileSync(path.join(ROOT, NEXT_APPLIED_REL), 'utf8')).members[member];
      const walletFundingBytes = JSON.parse(fs.readFileSync(path.join(ROOT, 'aws/tests/fixtures/production-wallet-funding-settings-route-manifest-2026-11-02.json'), 'utf8')).members[member].accepted_sha256;
      assert.equal(JSON.parse(fs.readFileSync(path.join(ROOT, 'aws/tests/fixtures/production-public-demo-request-manifest-2026-11-05.json'), 'utf8')).members[member].live_sha256, walletFundingBytes, member);
      assert.equal(row.expected_live_sha256, EXTERNAL_DISBURSEMENT_ROUTER_BYTES, member);
      assert.equal(row.expected_live_sha256, row.accepted_sha256, member);
      assert.notEqual(row.accepted_sha256, nextApplied.accepted_sha256, member);
      assert.equal(row.manifest, EXTERNAL_DISBURSEMENT_APPLIED_REL, member);
      const next = JSON.parse(fs.readFileSync(path.join(ROOT, NEXT_REL), 'utf8')).members[member];
      assert.deepEqual(next, { live_sha256: appliedAt(member), accepted_sha256: nextApplied.accepted_sha256, operation: 'replace', previous_manifest: APPLIED_REL }, member);
      assert.equal(nextApplied.previous_manifest, NEXT_REL, member);
    } else {
      // Applied 2026-10-28: the row records the applied bytes and names the applied manifest.
      assert.equal(row.expected_live_sha256, row.accepted_sha256, member);
      assert.equal(row.manifest, APPLIED_REL, member);
      assert.equal(appliedAt(member), row.accepted_sha256, member);
    }
    assert.equal(row.accepted_sha256, legacyUploaderApplied(member), member);
    assert.notEqual(appliedAt(member), LIVE[member], member);
    assert.deepEqual(manifest.members[member], { live_sha256: LIVE[member], accepted_sha256: appliedAt(member), operation: 'replace', previous_manifest: PREVIOUS[member] }, member);
    assert.equal(JSON.parse(fs.readFileSync(path.join(ROOT, PREVIOUS[member]), 'utf8')).members[member].accepted_sha256, LIVE[member], member);
    // Each imports the ADD and follows it in order, so the order gate holds it behind SQL 122 too.
    assert.ok(localImports(fs.readFileSync(path.join(ROOT, 'aws/functions/api', member), 'utf8'), member).includes(ADD), member);
    assert.ok(PLAN.order.indexOf(ADD) < PLAN.order.indexOf(member), member);
    assert.equal(resolvePlannedMember(member, { root: ROOT, plan: PLAN }).ok, true, member);
  }
  // Applied 2026-10-28 in plan order, each member with its own staging apply, pre-apply inspect and VERIFIED
  // production apply; the first ADD apply (run 40616679703) was refused before any write, pending workflow.mjs.
  assert.equal(appliedManifest.workstream_id, 'mortgage-desk-return-applied');
  assert.equal(appliedManifest.deploy_authorized, false);
  assert.match(appliedManifest.authorization, /^Record only/);
  assert.deepEqual(Object.keys(appliedManifest.members), [ADD, ...REPLACES]);
  for (const member of [ADD, ...REPLACES]) {
    const accepted = MOVED_ON.includes(member) || PENDING[member] || LOSS_DRAFT[member] ? manifest.members[member].accepted_sha256 : deskMonitoringApplied(member);
    assert.deepEqual(appliedManifest.members[member], { live_sha256: accepted, accepted_sha256: accepted, operation: PLAN_PRE_MONITORING.members[member].operation, previous_manifest: MANIFEST_REL }, member);
    assert.ok(appliedManifest.notes.includes(`"DEPLOY ${member} TO PRODUCTION"`), member);
  }
  for (const runId of ['40613955451', '40616049509', '40618256980', '40614473141', '40618584612', '40618897308', '40615193221', '40619214845', '40620579635', '40615533243', '40620929526', '40621229388', '40616679703']) {
    assert.match(PLAN.notes, new RegExp(runId), runId);
    assert.match(appliedManifest.notes, new RegExp(runId), runId);
  }
  // SQL 122 is applied in staging (run 40591701699) and recorded live in production from its applied pin
  // (one-shot run 4ec757d1, SSM e01f11f2, #1324).
  const pre = PLAN.sql_prerequisites[SQL122];
  assert.equal(pre.verified_live, true);
  assert.equal(pre.pin, 'ops/deployment-guard/sql122-mortgage-desk-return-to-tenant-production-apply.json');
  const applied = JSON.parse(fs.readFileSync(path.join(ROOT, pre.pin), 'utf8')).applied;
  assert.equal(applied.result, 'applied');
  assert.ok(pre.evidence.includes(`SSM ${applied.apply_ssm_command_id}`));
  assert.ok(pre.evidence.includes(applied.one_use_id));
  assert.ok(pre.evidence.includes('#1324'));
  assert.equal(resolvePlannedMember(ADD, { root: ROOT, plan: PLAN }).ok, true);
  // The ADD was refused until SQL 122 was recorded verified live in production (the plan before this record) ...
  // (Replayed with main's bytes, as other replays are: the row as it stood then, accepting main's bytes.)
  const before = structuredClone(PLAN_PRE_MONITORING);
  before.members[ADD].accepted_sha256 = sha(`aws/functions/api/${ADD}`);
  before.sql_prerequisites[SQL122] = { ...pre, verified_live: false, evidence: null };
  const withAddEnv = (member) => applyEnv(member, member === ADD ? { CHECKSOPS_EXPECTED_LIVE_MEMBER_SHA256: '' } : {});
  await assert.rejects(
    run(withAddEnv(ADD), applyDeps(ADD, { plan: before }).deps),
    (error) => error.code === CODES.PRODUCTION_APPROVAL_REQUIRED && error.details.sql_before === SQL122,
  );
  // ... and every importer was refused while the ADD was not yet live (replayed from its pre-apply bytes).
  // The absent ADD is caught by the import check (missing) or, once present, by the order gate (pending).
  // (workflow-rpc.mjs is held on SQL 148 now, the second mortgagee plan: the replay states it live, as SQL 98.)
  const replayPlan = () => {
    // (The desk monitoring and relink rows, applied 2026-11-14, read as they stood before that record: deskRecordPre.)
    const plan = mortgageDeskPre(deskRecordPre(structuredClone(PLAN_SQL98_LIVE)));
    plan.sql_prerequisites[SQL148_FILE] = { verified_live: true, evidence: 'test' };
    // (And on SQL 166 since the desk set monitoring plan, planning only: stated live here as well.)
    plan.sql_prerequisites[SQL166_FILE] = { verified_live: true, evidence: 'test' };
    // (Held on SQL 167 since the Claim Ledger relink plan, 2026-11-14, not yet recorded live: stated live the same way.)
    plan.sql_prerequisites[SQL167_FILE] = { verified_live: true, evidence: 'test' };
    return plan;
  };
  for (const member of REPLACES) {
    await assert.rejects(
      run(applyEnv(member), applyDeps(member, { pending: [ADD], plan: replayPlan() }).deps),
      (error) => error.code === CODES.DEPLOYMENT_COLLISION && [error.details?.missing, error.details?.pending].some((names) => Array.isArray(names) && names.includes(ADD)),
      member,
    );
  }
});

test('Mortgage Desk e-sign: ADD mortgage-desk-esign.mjs held on SQL 124 (recorded live, #1351), then app-services.mjs replaced its applied Mortgage Desk return bytes; production runs 40777808084 and 40778196802 applied main\'s bytes', async () => {
  const ADD = 'mortgage-desk-esign.mjs';
  const ROUTER = 'app-services.mjs';
  const SQL124 = 'aws/workflows/sql/124_mortgage_desk_signature_and_reads.sql';
  const MANIFEST_REL = 'aws/tests/fixtures/production-mortgage-desk-esign-manifest-2026-10-28.json';
  const RETURN_APPLIED_REL = 'aws/tests/fixtures/production-mortgage-desk-return-applied-manifest-2026-10-28.json';
  const APPLIED_REL = 'aws/tests/fixtures/production-mortgage-desk-esign-applied-manifest-2026-10-28.json';
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, MANIFEST_REL), 'utf8'));
  assert.equal(manifest.deploy_authorized, false);
  assert.match(manifest.authorization, /^Pending owner review/);
  assert.deepEqual(Object.keys(manifest.members), [ADD, ROUTER]);
  // The ADD: main's bytes, held on SQL 124; its imports are what the bytes import. Applied 2026-10-28, the
  // ADD row kept its planning manifest, as mortgage-desk-return.mjs's did. The Mortgage Desk shared-check library plan
  // (2026-11-11, planning only) moved the row on: a REPLACE from these applied bytes (deskLibApplied), held on SQL 156,
  // naming that plan's manifest, which chains to the e-sign applied record. Main's newer bytes import the same modules.
  // (The Tenant Management desk view plan moved the row on again, to SQL 158; deskOversightPre restates the row before it.)
  const ADD_BYTES = deskLibApplied(ADD);
  const addRow = deskOversightPre(structuredClone(PLAN)).members[ADD];
  assert.deepEqual(addRow, SHARED_LIBRARY.members[ADD]
    // (Applied 2026-11-12, production run 43141364648: the applied bytes expected live, the applied record named.)
    ? { operation: 'replace', accepted_sha256: deskOversightApplied(ADD), expected_live_sha256: deskLibRowLive(ADD), sql_before: SQL156_FILE, manifest: SHARED_LIBRARY_APPLIED_REL }
    : { operation: 'add', accepted_sha256: ADD_BYTES, expected_live_sha256: null, sql_before: SQL124, manifest: MANIFEST_REL });
  if (SHARED_LIBRARY.members[ADD]) assert.equal(SHARED_LIBRARY.members[ADD].previous_manifest, APPLIED_REL);
  // (Main's bytes also import email-layout.mjs and mortgage-ops-usage.mjs since the Tenant Management desk view plan, modules
  // already live; its test checks them.)
  const imports = localImports(fs.readFileSync(path.join(API, ADD), 'utf8'), ADD)
    .filter((name) => !DESK_OVERSIGHT.members[ADD] || !['email-layout.mjs', 'mortgage-ops-usage.mjs'].includes(name))
    // (Since the desk check and homeowner link plan they also import email-templates.mjs and homeowner.mjs, modules already
    // live; its test checks them.)
    .filter((name) => !DESK_CHECK_LINK.members[ADD] || !['email-templates.mjs', 'homeowner.mjs'].includes(name));
  assert.deepEqual({ ...manifest.members[ADD], required_imports: [...manifest.members[ADD].required_imports].sort() }, { live_sha256: null, accepted_sha256: ADD_BYTES, operation: 'add', required_imports: [...imports].sort() });
  // Its planned imports come earlier in order and are recorded live at their accepted bytes (applied, or
  // earlier than app-services.mjs, whose applied Mortgage Desk return bytes passed the order gate).
  for (const name of imports.filter((dep) => PLAN.members[dep])) {
    const row = PLAN.members[name];
    assert.ok(PLAN.order.indexOf(name) < PLAN.order.indexOf(ADD), name);
    assert.ok(row.expected_live_sha256 === row.accepted_sha256 || PLAN.order.indexOf(name) < PLAN.order.indexOf(ROUTER), name);
  }
  // The router: main's bytes, from the bytes the Mortgage Desk return apply left live (run 40621229388).
  // Applied 2026-10-28: the row records the applied bytes and names the applied manifest.
  // (The transfer to bank plan, planning only, has since moved the row on from the external disbursement applied bytes; its own
  // test is at the end. The row is read as it stood before that plan, main's bytes as t2bApplied.)
  const routerRow = PLAN_PRE_T2B.members[ROUTER];
  const appliedAt = JSON.parse(fs.readFileSync(path.join(ROOT, RETURN_APPLIED_REL), 'utf8')).members[ROUTER].accepted_sha256;
  // app-services.mjs has since moved on: the wallet funding settings route (2026-11-02, its own test below)
  // REPLACEs it from these applied e-sign bytes, so its row keeps them as expected_live, accepts main's newer
  // bytes and names that manifest; the e-sign manifests keep their recorded bytes.
  const ESIGN_BYTES = JSON.parse(fs.readFileSync(path.join(ROOT, APPLIED_REL), 'utf8')).members[ROUTER].accepted_sha256;
  const WALLET_FUNDING_REL = 'aws/tests/fixtures/production-wallet-funding-settings-route-manifest-2026-11-02.json';
  // The fourth production rebuild (apply 41469896446) put the wallet funding bytes live; the public demo request
  // REPLACEd them (production run 42105010522, 2026-11-05, recorded applied) and the external disbursement record
  // REPLACEd those applied bytes (production run 42879179121, 2026-11-10, recorded applied): main's bytes are accepted
  // and expected live, its applied record is named.
  const DEMO_REQUEST_REL = 'aws/tests/fixtures/production-public-demo-request-manifest-2026-11-05.json';
  const EXTERNAL_DISBURSEMENT_REL = 'aws/tests/fixtures/production-external-disbursement-manifest-2026-11-09.json';
  const WALLET_FUNDING_BYTES = JSON.parse(fs.readFileSync(path.join(ROOT, WALLET_FUNDING_REL), 'utf8')).members[ROUTER].accepted_sha256;
  assert.deepEqual(routerRow, { operation: 'replace', accepted_sha256: t2bApplied(ROUTER), expected_live_sha256: EXTERNAL_DISBURSEMENT_ROUTER_BYTES, sql_before: null, manifest: EXTERNAL_DISBURSEMENT_APPLIED_REL });
  assert.equal(JSON.parse(fs.readFileSync(path.join(ROOT, EXTERNAL_DISBURSEMENT_APPLIED_REL), 'utf8')).members[ROUTER].live_sha256, routerRow.accepted_sha256);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(ROOT, DEMO_REQUEST_REL), 'utf8')).members[ROUTER], { live_sha256: WALLET_FUNDING_BYTES, accepted_sha256: DEMO_REQUEST_ROUTER_BYTES, operation: 'replace', previous_manifest: WALLET_FUNDING_REL });
  assert.equal(JSON.parse(fs.readFileSync(path.join(ROOT, EXTERNAL_DISBURSEMENT_REL), 'utf8')).members[ROUTER].previous_manifest, WALLET_FUNDING_REL);
  assert.notEqual(routerRow.accepted_sha256, ESIGN_BYTES);
  assert.notEqual(ESIGN_BYTES, appliedAt);
  assert.deepEqual(manifest.members[ROUTER], { live_sha256: appliedAt, accepted_sha256: ESIGN_BYTES, operation: 'replace', previous_manifest: RETURN_APPLIED_REL });
  assert.ok(localImports(fs.readFileSync(path.join(API, ROUTER), 'utf8'), ROUTER).includes(ADD));
  assert.ok(PLAN.order.indexOf(ADD) < PLAN.order.indexOf(ROUTER));
  // (Order and workflow as they stood before the ACH authorization route plan (2026-11-19, planning only), whose ADD comes
  // just before the router.)
  assert.equal(PLAN_PRE_ACH.order.indexOf('tenant-management-v2.mjs') + 1, PLAN_PRE_ACH.order.indexOf(ROUTER));
  assert.ok(WORKFLOW_PRE_ACH.includes(`          - ${ADD}\n          - tenant-management-v2.mjs\n          - ${ROUTER}\n`));
  // Nothing else of the Desk e-sign change is a planned member's bytes: storage.mjs and esign.mjs keep theirs.
  for (const name of ['storage.mjs', 'esign.mjs', 'storage-write-auth.mjs', 'mortgage-desk-return.mjs']) {
    assert.equal(sha(`aws/functions/api/${name}`), PLAN.members[name].accepted_sha256, name);
  }
  // SQL 124 is recorded verified live in production from its applied pin (one-shot run 4b59c99e, SSM 35de8528, #1351).
  const pre = PLAN.sql_prerequisites[SQL124];
  assert.equal(pre.verified_live, true);
  assert.equal(pre.pin, 'ops/deployment-guard/sql124-mortgage-desk-signature-and-reads-production-apply.json');
  const applied = JSON.parse(fs.readFileSync(path.join(ROOT, pre.pin), 'utf8')).applied;
  assert.equal(applied.result, 'applied');
  assert.ok(pre.evidence.includes(`SSM ${applied.apply_ssm_command_id}`));
  assert.ok(pre.evidence.includes(applied.one_use_id));
  assert.ok(pre.evidence.includes(`${applied.receipt.before_hash.slice(0, 8)}… -> ${applied.receipt.after_hash.slice(0, 8)}…`));
  assert.ok(pre.evidence.includes('#1351'));
  // (No row holds on SQL 124 since the shared-check library plan moved the ADD's row on to SQL 156; the record stays.)
  assert.deepEqual(Object.keys(PLAN.members).filter((m) => PLAN.members[m].sql_before === SQL124), SHARED_LIBRARY.members[ADD] ? [] : [ADD]);
  assert.equal(resolvePlannedMember(ADD, { root: ROOT, plan: PLAN }).ok, true);
  assert.equal(resolvePlannedMember(ROUTER, { root: ROOT, plan: PLAN }).ok, true);
  // Applied 2026-10-28 in plan order on main ddf74b5b2, each member with its own staging apply, pre-apply
  // inspect and VERIFIED production apply.
  const appliedManifest = JSON.parse(fs.readFileSync(path.join(ROOT, APPLIED_REL), 'utf8'));
  assert.equal(appliedManifest.workstream_id, 'mortgage-desk-esign-applied');
  assert.equal(appliedManifest.deploy_authorized, false);
  assert.match(appliedManifest.authorization, /^Record only/);
  assert.deepEqual(Object.keys(appliedManifest.members), [ADD, ROUTER]);
  for (const member of [ADD, ROUTER]) {
    const accepted = member === ROUTER ? ESIGN_BYTES : ADD_BYTES;
    assert.deepEqual(appliedManifest.members[member], { live_sha256: accepted, accepted_sha256: accepted, operation: manifest.members[member].operation, previous_manifest: MANIFEST_REL }, member);
    assert.ok(appliedManifest.notes.includes(`"DEPLOY ${member} TO PRODUCTION"`), member);
  }
  for (const runId of ['40774766885', '40774906409', '40777675037', '40777808084', '40775035802', '40775541446', '40777980903', '40778196802']) {
    assert.match(PLAN.notes, new RegExp(runId), runId);
    assert.match(appliedManifest.notes, new RegExp(`run ${runId}`), runId);
  }
  for (const evidence of [
    'ddf74b5b2977abd7a97f55ba9d13a33bf3960ab7',
    // ADD pre-apply inspect, then its verify (= the router's pre-apply inspect).
    'hxOfJbEhwGz1cGJ/DaQlJ6ABMg069YFcEBISf8U6DIo=', 'caf1b784-3e52-4264-8ad6-55bbe1b7f8d6',
    'd1wFCeCpr8bNXQaXhkmt3APYQP6NGM0FGzAdIjvj3Tk=', '4cbcd30a-b7ac-46b3-b4ca-507b0f410992',
    // Router verify and the read-only GetFunctionConfiguration afterwards.
    'xS83i1iAu2xuvIQjQwLSfy7xxfSHmPmno8uiGwzaFAk=', '57792294-a40d-43bc-a647-4d9652eaf257', '2026-10-28T22:13:22Z',
  ]) {
    assert.ok(appliedManifest.notes.includes(evidence), evidence);
  }
  assert.ok(appliedManifest.notes.includes(Buffer.from('xS83i1iAu2xuvIQjQwLSfy7xxfSHmPmno8uiGwzaFAk=', 'base64').toString('hex')));
  // The plan before this record (the ADD absent, the router at its applied Mortgage Desk return bytes). The ADD row is
  // restored as it stood (main's bytes stand in for the applied ones, which the shared-check library plan moved on).
  const addRowBefore = { operation: 'add', accepted_sha256: sha(`aws/functions/api/${ADD}`), expected_live_sha256: null, sql_before: SQL124, manifest: MANIFEST_REL };
  const before = structuredClone(PLAN);
  before.members[ADD] = { ...addRowBefore };
  before.members[ROUTER] = { ...before.members[ROUTER], expected_live_sha256: appliedAt, manifest: MANIFEST_REL };
  // The ADD was refused while SQL 124 was not recorded live ...
  const held = structuredClone(before);
  held.sql_prerequisites[SQL124] = { ...pre, verified_live: false, evidence: null };
  await assert.rejects(
    run(applyEnv(ADD, { CHECKSOPS_EXPECTED_LIVE_MEMBER_SHA256: '' }), applyDeps(ADD, { plan: held }).deps),
    (error) => error.code === CODES.PRODUCTION_APPROVAL_REQUIRED && error.details.sql_before === SQL124,
  );
  // ... and the router was refused while the ADD was not live (import check or order gate).
  const beforeSql98 = structuredClone(PLAN_SQL98_LIVE);
  beforeSql98.members[ADD] = { ...addRowBefore };
  beforeSql98.members[ROUTER] = { ...beforeSql98.members[ROUTER], expected_live_sha256: appliedAt, manifest: MANIFEST_REL };
  await assert.rejects(
    run(applyEnv(ROUTER, { CHECKSOPS_EXPECTED_LIVE_MEMBER_SHA256: appliedAt }), applyDeps(ROUTER, { pending: [ADD], plan: beforeSql98 }).deps),
    (error) => error.code === CODES.DEPLOYMENT_COLLISION && [error.details?.missing, error.details?.pending].some((names) => Array.isArray(names) && names.includes(ADD)),
  );
  // Before the applies the ADD was absent and READY (inspect run 40777675037) ...
  const inspect = (member) => ({ ...ENV, CHECKSOPS_PRODUCTION_DEPLOY_MODE: 'inspect', CHECKSOPS_PRODUCTION_OVERLAY_MEMBER: member });
  const inspectAdd = await run(inspect(ADD), { root: ROOT, plan: before, inspectLive: liveFor(ADD, { plan: before }) });
  assert.equal(inspectAdd.mutation, false);
  // ... and, once the ADD was live, the router at d1faa212 was READY (inspect run 40777980903).
  assert.equal((await run(inspect(ROUTER), { root: ROOT, plan: before, inspectLive: liveFor(ROUTER, { plan: before }) })).state, 'READY');
  // Now inspect accepts the router's current accepted bytes as done; its pre-apply bytes are no longer an accepted live state.
  const done = await run(inspect(ROUTER), { root: ROOT, inspectLive: liveFor(ROUTER, { sha256: PLAN.members[ROUTER].accepted_sha256 }) });
  assert.equal(done.state, 'ALREADY_ACCEPTED');
  assert.equal(done.mutation, false);
  for (const other of [appliedAt, 'e'.repeat(64)]) {
    await assert.rejects(
      run(inspect(ROUTER), { root: ROOT, inspectLive: liveFor(ROUTER, { sha256: other }) }),
      (error) => error.code === CODES.SOURCE_RECONCILIATION_REQUIRED,
      other,
    );
  }
});

test('DB validator SQL 123 trigger: db-readonly-validate.mjs replaced the bytes rebuild inspect run 40741101459 found live; production run 40743616203 applied main\'s bytes', async () => {
  const MEMBER = 'db-readonly-validate.mjs';
  const LIVE = '71cc313ed9e4156be1bf2513bd8829621ffa63579c445563e1a12eb056bc1147';
  const MANIFEST_REL = 'aws/tests/fixtures/production-db-validator-sql123-trigger-manifest-2026-10-28.json';
  const APPLIED_REL = 'aws/tests/fixtures/production-db-validator-sql123-trigger-applied-manifest-2026-10-28.json';
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, MANIFEST_REL), 'utf8'));
  // The #1338 bytes (184 public triggers) production run 40743616203 applied. Main moved on to SQL 143's trigger
  // (185, 2026-11-05): the applied bytes are the SQL 143 validator manifest's live_sha256, which chains back here.
  const accepted = VALIDATOR_SQL143.members[MEMBER].live_sha256;
  assert.equal(accepted, 'd897c206e07a90c06815689e9926eb70a5aabb9fe10efdc74048991e146a850c');
  assert.equal(VALIDATOR_SQL143.members[MEMBER].previous_manifest, APPLIED_REL);
  // Applied 2026-10-28: the row recorded the applied bytes and named the applied manifest. It has moved on: the SQL
  // 143 validator (production run 42058917794, 2026-11-05) replaced these bytes, then the SQL 152 validator (production
  // run 43034879124, 2026-11-11) replaced those, and the row is now the SQL 154 validator plan (2026-11-11), which
  // expects the SQL 152 applied bytes live.
  assert.deepEqual(PLAN_1111_PRE.members[MEMBER], { operation: 'replace', accepted_sha256: validatorSql168Applied(MEMBER), expected_live_sha256: VALIDATOR_SQL154.members[MEMBER].live_sha256, sql_before: 'aws/workflows/sql/154_tenant_starter_package.sql', manifest: VALIDATOR_SQL155_REL });
  // Staging overlay 40739554272, pre-apply inspect 40743427458, apply 40743616203 (VERIFIED), rebuild inspect 40741101459.
  const appliedManifest = JSON.parse(fs.readFileSync(path.join(ROOT, APPLIED_REL), 'utf8'));
  assert.equal(appliedManifest.workstream_id, 'production-db-validator-sql123-trigger-applied');
  assert.equal(appliedManifest.deploy_authorized, false);
  assert.match(appliedManifest.authorization, /^Record only/);
  assert.deepEqual(appliedManifest.members, { [MEMBER]: { live_sha256: accepted, accepted_sha256: accepted, operation: 'replace', previous_manifest: MANIFEST_REL } });
  for (const runId of ['40739554272', '40743427458', '40743616203', '40741101459']) {
    assert.match(PLAN.notes, new RegExp(runId), runId);
    assert.match(appliedManifest.notes, new RegExp(`run ${runId}`), runId);
  }
  for (const evidence of ['"DEPLOY db-readonly-validate.mjs TO PRODUCTION"', 'hxOfJbEhwGz1cGJ/DaQlJ6ABMg069YFcEBISf8U6DIo=', 'caf1b784-3e52-4264-8ad6-55bbe1b7f8d6', 'WV2B9GAvLcd7R+NgSPDS/gt+X3xHipLm2LSc/xCtm98=', '7413f101-ef5a-4f8c-949a-781fa1959e60']) {
    assert.ok(appliedManifest.notes.includes(evidence), evidence);
  }
  // The live CodeSha256 after the apply is the rebuild inspect's candidate zip of main e3823b5c5.
  const CANDIDATE_ZIP = '87139f25b121c06cf570627f0da42527a001320d3af5815c1012127fc53a0c8a';
  assert.equal(Buffer.from('hxOfJbEhwGz1cGJ/DaQlJ6ABMg069YFcEBISf8U6DIo=', 'base64').toString('hex'), CANDIDATE_ZIP);
  assert.ok(appliedManifest.notes.includes(CANDIDATE_ZIP));
  // The planned manifest keeps the pre-apply state.
  assert.equal(manifest.deploy_authorized, false);
  assert.deepEqual(manifest.members[MEMBER], { live_sha256: LIVE, accepted_sha256: accepted, operation: 'replace' });
  for (const evidence of ['#1338', '40739554272', '40741101459', 'WV2B9GAvLcd7R+NgSPDS/gt+X3xHipLm2LSc/xCtm98=', '7413f101-ef5a-4f8c-949a-781fa1959e60', '"open the validator plan PR"']) {
    assert.ok(manifest.notes.includes(evidence), evidence);
  }
  // Production keeps the Moov send tail last; the validator imports no planned member and none imports it.
  assert.deepEqual(PLAN_PRE_T2B.order.slice(-3), ['providers/production/moov-wallet-fund.mjs', 'providers/production/moov-send.mjs', 'providers.mjs']);
  assert.ok(!localImports(fs.readFileSync(path.join(API, MEMBER), 'utf8'), MEMBER).some((dep) => PLAN.members[dep]));
  for (const name of PLAN.order) assert.ok(!localImports(fs.readFileSync(path.join(API, name), 'utf8'), name).includes(MEMBER), name);
  const inspect = { ...ENV, CHECKSOPS_PRODUCTION_DEPLOY_MODE: 'inspect', CHECKSOPS_PRODUCTION_OVERLAY_MEMBER: MEMBER };
  // The SQL 143 validator (production run 42058917794) replaced the applied bytes: main's are accepted, and the
  // bytes this record applied, like the pre-apply bytes, are no longer an accepted live state.
  const done = await run(inspect, { root: ROOT, inspectLive: liveFor(MEMBER, { sha256: sha(`aws/functions/api/${MEMBER}`) }) });
  assert.equal(done.state, 'ALREADY_ACCEPTED');
  assert.equal(done.mutation, false);
  for (const other of [LIVE, accepted, 'e'.repeat(64)]) {
    await assert.rejects(
      run(inspect, { root: ROOT, inspectLive: liveFor(MEMBER, { sha256: other }) }),
      (error) => error.code === CODES.SOURCE_RECONCILIATION_REQUIRED,
      other,
    );
  }
  // The plan before this record (over the pre-apply bytes) was READY, and its apply was ready with every
  // earlier member at its accepted bytes (the rebuild inspect found all other members at main's bytes).
  const before = structuredClone(PLAN);
  // (That plan had no sql_before: SQL 123 was already live; the SQL 143 row's hold is not part of the replay.)
  before.members[MEMBER] = { ...before.members[MEMBER], expected_live_sha256: LIVE, sql_before: null, manifest: MANIFEST_REL };
  assert.equal((await run(inspect, { root: ROOT, plan: before, inspectLive: liveFor(MEMBER, { plan: before }) })).state, 'READY');
  const { deps, calls } = applyDeps(MEMBER, { plan: before });
  const result = await run(applyEnv(MEMBER, { CHECKSOPS_EXPECTED_LIVE_MEMBER_SHA256: LIVE }), deps);
  assert.equal(result.mutation, false);
  assert.deepEqual(calls.receipt.owned_member_ops, { replace: [MEMBER], add: [] });
});

test('DB validator SQL 143 trigger (2026-11-05): db-readonly-validate.mjs REPLACE from the SQL 123 applied bytes, after the SQL 143 production record; production run 42058917794 applied it', async () => {
  const MEMBER = 'db-readonly-validate.mjs';
  const SQL143 = 'aws/workflows/sql/143_mortgage_companies_member_delete_unused.sql';
  const PREVIOUS = 'aws/tests/fixtures/production-db-validator-sql123-trigger-applied-manifest-2026-10-28.json';
  const previous = JSON.parse(fs.readFileSync(path.join(ROOT, PREVIOUS), 'utf8')).members[MEMBER];
  const LIVE = previous.accepted_sha256;
  assert.equal(previous.live_sha256, LIVE, 'the previous manifest is its applied record');
  // The #1621 bytes (185 public triggers) production run 42058917794 applied. Main moved on to SQL 152's two triggers
  // (187, 2026-11-11): the applied bytes are the SQL 152 validator manifest's live_sha256, which chains back here.
  const accepted = VALIDATOR_SQL152.members[MEMBER].live_sha256;
  assert.equal(accepted, 'c7aa9f1bfbcf99fe84e8fd56ba932d98d7db2c706d4e98e45b469d444590c55a');
  assert.equal(VALIDATOR_SQL152.members[MEMBER].previous_manifest, VALIDATOR_SQL143_APPLIED_REL);
  assert.notEqual(accepted, LIVE);
  assert.notEqual(sha(`aws/functions/api/${MEMBER}`), accepted);
  // Main's bytes still justify SQL 143's trigger by name.
  const bytes = fs.readFileSync(path.join(API, MEMBER), 'utf8');
  assert.match(bytes, /trigger: 'aws_mortgage_company_in_use_guard',\n\s+functionName: 'aws_mortgage_company_in_use_guard'/);
  const manifest = VALIDATOR_SQL143;
  assert.equal(manifest.workstream_id, 'production-db-validator-sql143-trigger');
  assert.equal(manifest.deploy_authorized, false);
  assert.match(manifest.authorization, /^Pending owner review \(2026-11-05\)/);
  assert.match(manifest.authorization, /only after SQL 143 is recorded verified live in production/);
  for (const evidence of ['run 42023495275', 'read-live run 42023847018', 'run 42024185549', '4a3f4658e', 'run 40743616203']) {
    assert.ok(manifest.notes.includes(evidence), evidence);
  }
  assert.deepEqual(manifest.members, { [MEMBER]: { live_sha256: LIVE, accepted_sha256: accepted, operation: 'replace', previous_manifest: PREVIOUS } });
  // Applied 2026-11-05 (production run 42058917794): the row records the applied bytes live and names the applied record.
  const applied = JSON.parse(fs.readFileSync(path.join(ROOT, VALIDATOR_SQL143_APPLIED_REL), 'utf8'));
  assert.equal(applied.workstream_id, 'db-validator-sql143-trigger-applied');
  assert.equal(applied.deploy_authorized, false);
  assert.match(applied.authorization, /^Record only/);
  assert.deepEqual(applied.members, { [MEMBER]: { live_sha256: accepted, accepted_sha256: accepted, operation: 'replace', previous_manifest: VALIDATOR_SQL143_REL } });
  for (const runId of ['42026743112', '42058788689', '42058917794', '42059079959', '42049692474', '42057312568']) {
    assert.match(applied.notes, new RegExp(`run ${runId}`), runId);
    assert.match(PLAN.notes, new RegExp(runId), runId);
  }
  for (const evidence of ['"DEPLOY db-readonly-validate.mjs TO PRODUCTION"', 'tmsZPM6ruXLfwLH8pryWP3YC7uJoULSlMU8ilDIZpTY=', 'cad4286d-58c1-4047-9ebc-4cd5d5795b8e', 'VERIFIED']) {
    assert.ok(applied.notes.includes(evidence), evidence);
  }
  // The row recorded the applied bytes and named the applied record; it moved on to the SQL 152 validator plan, which
  // expected these applied bytes live, and that REPLACE was applied (production run 43034879124); the row is now the SQL
  // 154 validator plan, which expects the SQL 152 applied bytes live.
  assert.deepEqual(PLAN_1111_PRE.members[MEMBER], { operation: 'replace', accepted_sha256: validatorSql168Applied(MEMBER), expected_live_sha256: VALIDATOR_SQL154.members[MEMBER].live_sha256, sql_before: 'aws/workflows/sql/154_tenant_starter_package.sql', manifest: VALIDATOR_SQL155_REL });
  // The plan as it stood before the apply (the SQL 123 applied bytes expected live, SQL 143 first, the planning manifest
  // named); main's bytes stand in for the applied ones.
  const before = structuredClone(PLAN);
  before.members[MEMBER] = { ...PLAN.members[MEMBER], expected_live_sha256: LIVE, sql_before: SQL143, manifest: VALIDATOR_SQL143_REL };
  assert.ok(manifest.notes.includes(`${MEMBER} ${LIVE.slice(0, 8)} -> ${accepted.slice(0, 8)}`));
  assert.ok(PLAN.notes.includes(`DB validator SQL 143 trigger (2026-11-05): REPLACE ${MEMBER} ${LIVE.slice(0, 8)} -> ${accepted.slice(0, 8)}`));
  assert.equal(resolvePlannedMember(MEMBER, { root: ROOT, plan: PLAN }).ok, true);
  assert.equal(approvalPhrase(MEMBER), `DEPLOY ${MEMBER} TO PRODUCTION`);
  // The SQL 143 production record (2026-11-05, SSM fecb38b8) states it verified live: inspect reports READY and the
  // apply is ready; without that record the apply is refused before any write.
  assert.equal(PLAN.sql_prerequisites[SQL143].verified_live, true);
  assert.equal(PLAN.sql_prerequisites[SQL143].pin, 'ops/deployment-guard/sql143-mortgage-companies-member-delete-unused-production-apply.json');
  assert.match(PLAN.sql_prerequisites[SQL143].evidence, /SSM fecb38b8-9305-41e2-a44b-6e3a0a928f06/);
  const inspect = { ...ENV, CHECKSOPS_PRODUCTION_DEPLOY_MODE: 'inspect', CHECKSOPS_PRODUCTION_OVERLAY_MEMBER: MEMBER };
  assert.equal((await run(inspect, { root: ROOT, plan: before, inspectLive: liveFor(MEMBER, { sha256: LIVE, plan: before }) })).state, 'READY');
  // Inspect found the applied bytes READY for the SQL 152 REPLACE (production inspect run 43032257671, replayed on the
  // plan as it stood before that apply); now the pre-apply bytes and these applied bytes are no longer an accepted live state.
  const sql152Before = recorded2026_11Pre(structuredClone(PLAN));
  assert.equal((await run(inspect, { root: ROOT, plan: sql152Before, inspectLive: liveFor(MEMBER, { sha256: accepted, plan: sql152Before }) })).state, 'READY');
  for (const other of [LIVE, accepted, 'c'.repeat(64)]) {
    await assert.rejects(
      run(inspect, { root: ROOT, inspectLive: liveFor(MEMBER, { sha256: other }) }),
      (error) => error.code === CODES.SOURCE_RECONCILIATION_REQUIRED,
      other,
    );
  }
  const unrecorded = structuredClone(before);
  delete unrecorded.sql_prerequisites[SQL143];
  const held = applyDeps(MEMBER, { plan: unrecorded });
  await assert.rejects(
    run(applyEnv(MEMBER, { CHECKSOPS_EXPECTED_LIVE_MEMBER_SHA256: LIVE }), held.deps),
    (error) => error.code === CODES.PRODUCTION_APPROVAL_REQUIRED,
  );
  // With the SQL 143 production record, the apply as it stood (run 42058917794) was ready.
  const { deps, calls } = applyDeps(MEMBER, { plan: before });
  const result = await run(applyEnv(MEMBER, { CHECKSOPS_EXPECTED_LIVE_MEMBER_SHA256: LIVE }), deps);
  assert.equal(result.mutation, false);
  assert.deepEqual(calls.receipt.owned_member_ops, { replace: [MEMBER], add: [] });
});

test('DB validator SQL 152 triggers (2026-11-11): db-readonly-validate.mjs REPLACE from the SQL 143 applied bytes, SQL 152 already recorded live in production; production run 43034879124 applied it', async () => {
  const MEMBER = 'db-readonly-validate.mjs';
  const SQL152 = 'aws/workflows/sql/152_invoice_and_failed_deposit_fees.sql';
  const previous = JSON.parse(fs.readFileSync(path.join(ROOT, VALIDATOR_SQL143_APPLIED_REL), 'utf8')).members[MEMBER];
  const LIVE = previous.accepted_sha256;
  assert.equal(previous.live_sha256, LIVE, 'the previous manifest is its applied record');
  // The #1766 bytes (187 public triggers) production run 43034879124 applied. Main moved on to SQL 154's two triggers
  // (189, 2026-11-11): the applied bytes are the SQL 154 validator manifest's live_sha256, which chains back here.
  const accepted = VALIDATOR_SQL154.members[MEMBER].live_sha256;
  assert.equal(VALIDATOR_SQL154.members[MEMBER].previous_manifest, VALIDATOR_SQL152_APPLIED_REL);
  assert.notEqual(accepted, LIVE);
  assert.notEqual(sha(`aws/functions/api/${MEMBER}`), accepted);
  // Main's bytes still justify SQL 152's two triggers by name.
  const bytes = fs.readFileSync(path.join(API, MEMBER), 'utf8');
  assert.match(bytes, /table: 'moov_invoices',\n\s+trigger: 'aws_moov_invoice_fee',\n\s+functionName: 'aws_record_invoice_fee'/);
  assert.match(bytes, /table: 'checkalt_deposits',\n\s+trigger: 'aws_checkalt_deposit_failed_fee',\n\s+functionName: 'aws_record_failed_deposit_fee'/);
  const manifest = VALIDATOR_SQL152;
  assert.equal(manifest.workstream_id, 'production-db-validator-sql152-trigger');
  assert.equal(manifest.deploy_authorized, false);
  assert.match(manifest.authorization, /^Pending owner review \(2026-11-11\)/);
  assert.match(manifest.authorization, /SQL 152, is already recorded verified live in production/);
  for (const evidence of ['run 43005316840', 'read-live run 43005694458', 'SSM cae61362-0534-417e-b45c-a8d6175ce3a2', 'run 43014723425', '3255c1de4', 'run 42058917794', '1b57eaa9c']) {
    assert.ok(manifest.notes.includes(evidence), evidence);
  }
  assert.deepEqual(manifest.members, { [MEMBER]: { live_sha256: LIVE, accepted_sha256: accepted, operation: 'replace', previous_manifest: VALIDATOR_SQL143_APPLIED_REL } });
  // Applied 2026-11-11 from main a21972a85 (production run 43034879124): the record keeps the run evidence and the
  // production /db-readonly-validate 503 observed after the apply; the planning manifest keeps what it recorded.
  const applied = JSON.parse(fs.readFileSync(path.join(ROOT, VALIDATOR_SQL152_APPLIED_REL), 'utf8'));
  assert.equal(applied.workstream_id, 'db-validator-sql152-trigger-applied');
  assert.equal(applied.deploy_authorized, false);
  assert.match(applied.authorization, /^Record only \(2026-11-11\)/);
  assert.equal(applied.live_lambda, FUNCTION_NAME);
  assert.deepEqual(applied.members, { [MEMBER]: { live_sha256: accepted, accepted_sha256: accepted, operation: 'replace', previous_manifest: VALIDATOR_SQL152_REL } });
  assert.equal(accepted, 'aef88b3b7af8962c832f7200c59b84d01823d28e7b8185ab0b5fdf26e1112c2f');
  for (const runId of ['43027654768', '43027793805', '43028883524', '43032257671', '43034879124', '43036534292']) {
    assert.match(applied.notes, new RegExp(`run ${runId}`), runId);
    assert.match(PLAN.notes, new RegExp(runId), runId);
  }
  for (const evidence of ['"DEPLOY db-readonly-validate.mjs TO PRODUCTION"', '"Open the record PR for the production validator apply"',
    'a21972a8540aa24df65623822b1fba2b66d6c468', 'job 130570978776', 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/43027793805',
    '708c019d-4189-4db9-81b2-3c3063af126d', 'TWO/b+hTsd935FcQlljwiZhOzxC+f9Y4Ttwmq79Vf7I=', 'f8732282-ce62-460f-a0a5-acd2391c6da9',
    'J1bywipLZy09m/cYU2Zx6Zpb2UKFDtztrgbu4S4YEmk=', 'errors []', 'VERIFIED', 'ALREADY_ACCEPTED', `${LIVE.slice(0, 8)} -> ${accepted.slice(0, 8)}`,
    'still answered HTTP 503', 'The cause is not known']) {
    assert.ok(applied.notes.includes(evidence), evidence);
  }
  // The row expected the applied bytes and named the record (sql_before kept, as the SQL 143 record kept SQL 143); it
  // has moved on to the SQL 154 validator plan, which expects these applied bytes live.
  assert.deepEqual(PLAN_1111_PRE.members[MEMBER], { operation: 'replace', accepted_sha256: validatorSql168Applied(MEMBER), expected_live_sha256: accepted, sql_before: 'aws/workflows/sql/154_tenant_starter_package.sql', manifest: VALIDATOR_SQL155_REL });
  assert.equal(PLAN.order.indexOf(MEMBER), PLAN.order.indexOf('tenant-billing-handlers.mjs') + 1);
  assert.ok(PLAN.notes.includes('the row expects the applied bytes and names the DB validator SQL 152 applied record'));
  assert.ok(PLAN.notes.includes('production /db-readonly-validate still answers 503'));
  // The plan as it stood before the apply (the SQL 143 applied bytes expected live, SQL 152 first, the planning manifest
  // named); main's bytes stand in for the applied ones. The shared replay helper restores the live bytes and the manifest.
  const before = structuredClone(PLAN);
  before.members[MEMBER] = { ...PLAN.members[MEMBER], expected_live_sha256: LIVE, sql_before: SQL152, manifest: VALIDATOR_SQL152_REL };
  assert.deepEqual(recorded2026_11Pre(structuredClone(PLAN)).members[MEMBER], { ...before.members[MEMBER], sql_before: PLAN.members[MEMBER].sql_before });
  assert.ok(manifest.notes.includes(`${MEMBER} ${LIVE.slice(0, 8)} -> ${accepted.slice(0, 8)}`));
  assert.ok(PLAN.notes.includes(`DB validator SQL 152 triggers (2026-11-11): REPLACE ${MEMBER} ${LIVE.slice(0, 8)} -> ${accepted.slice(0, 8)}`));
  assert.equal(resolvePlannedMember(MEMBER, { root: ROOT, plan: PLAN }).ok, true);
  assert.equal(approvalPhrase(MEMBER), `DEPLOY ${MEMBER} TO PRODUCTION`);
  // The SQL 152 production record (#1764, SSM cae61362) states it verified live, so the hold is satisfied: inspect
  // reports READY and the apply is ready; without that record the apply would be refused before any write.
  assert.equal(PLAN.sql_prerequisites[SQL152].verified_live, true);
  assert.match(PLAN.sql_prerequisites[SQL152].evidence, /SSM cae61362-0534-417e-b45c-a8d6175ce3a2/);
  // Inspect: READY on the SQL 143 applied bytes before the apply (inspect run 43032257671, replayed on the pre-apply
  // plan); the applied bytes were ALREADY_ACCEPTED (re-inspect run 43036534292) and are now READY for the SQL 154
  // REPLACE; c7aa9f1b or anything else is a reconciliation stop.
  const inspect = { ...ENV, CHECKSOPS_PRODUCTION_DEPLOY_MODE: 'inspect', CHECKSOPS_PRODUCTION_OVERLAY_MEMBER: MEMBER };
  assert.equal((await run(inspect, { root: ROOT, plan: before, inspectLive: liveFor(MEMBER, { sha256: LIVE, plan: before }) })).state, 'READY');
  // (Replayed on the plan as it stood before the 2026-11-11 production record, which applied the SQL 155 validator bytes;
  // main's bytes, the SQL 168 validator plan's since 2026-11-16, stand in for the applied ones.)
  const pre1111 = validatorMainStandsIn(PLAN_1111_PRE);
  assert.equal((await run(inspect, { root: ROOT, plan: pre1111, inspectLive: liveFor(MEMBER, { sha256: accepted, plan: pre1111 }) })).state, 'READY');
  for (const other of [LIVE, 'c'.repeat(64)]) {
    await assert.rejects(
      run(inspect, { root: ROOT, inspectLive: liveFor(MEMBER, { sha256: other }) }),
      (error) => error.code === CODES.SOURCE_RECONCILIATION_REQUIRED,
      other,
    );
  }
  const unrecorded = structuredClone(before);
  delete unrecorded.sql_prerequisites[SQL152];
  const held = applyDeps(MEMBER, { plan: unrecorded });
  await assert.rejects(
    run(applyEnv(MEMBER, { CHECKSOPS_EXPECTED_LIVE_MEMBER_SHA256: LIVE }), held.deps),
    (error) => error.code === CODES.PRODUCTION_APPROVAL_REQUIRED,
  );
  // With the SQL 152 production record, the apply as it stood (run 43034879124) was ready (the pre-apply plan).
  const { deps, calls } = applyDeps(MEMBER, { plan: before });
  const result = await run(applyEnv(MEMBER, { CHECKSOPS_EXPECTED_LIVE_MEMBER_SHA256: LIVE }), deps);
  assert.equal(result.mutation, false);
  assert.deepEqual(calls.receipt.owned_member_ops, { replace: [MEMBER], add: [] });
});

test('DB validator SQL 154 triggers and SQL 155 trigger (2026-11-11): db-readonly-validate.mjs REPLACE from the SQL 152 applied bytes, planning only; the SQL 155 plan supersedes the SQL 154 plan (never applied to production); held until SQL 154 was recorded live in production (the SQL 154 record, 2026-11-11)', async () => {
  const MEMBER = 'db-readonly-validate.mjs';
  const SQL154 = 'aws/workflows/sql/154_tenant_starter_package.sql';
  const previous = JSON.parse(fs.readFileSync(path.join(ROOT, VALIDATOR_SQL152_APPLIED_REL), 'utf8')).members[MEMBER];
  const LIVE = previous.accepted_sha256;
  assert.equal(previous.live_sha256, LIVE, 'the previous manifest is its applied record');
  // The bytes production run 43034879124 applied, main's at a21972a85 (the applied commit).
  assert.equal(LIVE, 'aef88b3b7af8962c832f7200c59b84d01823d28e7b8185ab0b5fdf26e1112c2f');
  // The SQL 155 validator bytes (applied, production run 43101262577); main has moved on to the SQL 168 validator plan's.
  const accepted = validatorSql168Applied(MEMBER);
  assert.equal(accepted, VALIDATOR_SQL155_APPLIED);
  assert.notEqual(accepted, LIVE);
  // The SQL 154 validator plan's bytes (the named 189-set, #1778): overlaid in staging (run 43089038461), never applied
  // to production, superseded by main's bytes.
  const superseded = VALIDATOR_SQL154.members[MEMBER].accepted_sha256;
  assert.equal(superseded, '25d0ee50b7b204504f87b9bc5c8d868a8a4536f9e66017afd6fbb59e8d6e3a77');
  assert.notEqual(accepted, superseded);
  // Main's bytes (the SQL 176 validator plan's, 2026-12-03) still justify SQL 154's two triggers and SQL 155's trigger by
  // name; with SQL 168's two and SQL 176's five they expect 197 public triggers (the SQL 155 bytes expected 190).
  const bytes = fs.readFileSync(path.join(API, MEMBER), 'utf8');
  assert.match(bytes, /^export const EXPECTED_PUBLIC_TRIGGERS = 197;$/m);
  assert.match(bytes, /table: 'claims',\n\s+trigger: 'trg_aws_stamp_claim_org_id',\n\s+functionName: 'aws_stamp_claim_org_id'/);
  assert.match(bytes, /table: 'check_billing_events',\n\s+trigger: 'aws_check_billing_event_starter_package',\n\s+functionName: 'aws_apply_starter_package_to_event'/);
  assert.match(bytes, /table: 'tenants',\n\s+trigger: 'aws_tenant_starter_package_audit',\n\s+functionName: 'aws_tenant_starter_package_audit_row'/);
  const manifest = VALIDATOR_SQL154;
  assert.equal(manifest.workstream_id, 'production-db-validator-sql154-trigger');
  assert.equal(manifest.deploy_authorized, false);
  assert.equal(manifest.live_lambda, FUNCTION_NAME);
  assert.match(manifest.authorization, /^Pending owner review \(2026-11-11\)/);
  assert.match(manifest.authorization, /SQL 154, is NOT recorded verified live in production/);
  for (const evidence of ['#1771', 'wave 46', 'run 43062554159', 'read-live run 43063089164', 'apply run 43063499920', 'read-live run 43064000809',
    '05fb0b99… -> a50c631a…', '9e81beda3', 'run 43034879124', 'a21972a85', '#1774', 'not known']) {
    assert.ok(manifest.notes.includes(evidence), evidence);
  }
  assert.deepEqual(manifest.members, { [MEMBER]: { live_sha256: LIVE, accepted_sha256: superseded, operation: 'replace', previous_manifest: VALIDATOR_SQL152_APPLIED_REL } });
  // The SQL 155 validator plan: the same live bytes to main's, chained to the SQL 152 applied record, naming the plan
  // it supersedes.
  const current = VALIDATOR_SQL155;
  assert.equal(current.workstream_id, 'production-db-validator-sql155-trigger');
  assert.equal(current.deploy_authorized, false);
  assert.equal(current.live_lambda, FUNCTION_NAME);
  assert.match(current.authorization, /^Pending owner review \(2026-11-11\)/);
  for (const evidence of ['apply run 43082131132', 'wave 47', '373a7d5c-32b9-49f4-86c0-9ab41537f542', '#1783', '#1778', 'run 43089038461', 'run 43089785273',
    'run 43034879124', 'run 43085438087', '"write the validator fix for SQL 155\'s trigger"', 'is not verified']) {
    assert.ok(current.notes.includes(evidence), evidence);
  }
  assert.deepEqual(current.members, { [MEMBER]: { live_sha256: LIVE, accepted_sha256: accepted, operation: 'replace', previous_manifest: VALIDATOR_SQL152_APPLIED_REL, supersedes_unapplied_manifest: VALIDATOR_SQL154_REL } });
  assert.ok(current.notes.includes(`${MEMBER} ${LIVE.slice(0, 8)} -> ${accepted.slice(0, 8)}`));
  assert.ok(PLAN.notes.includes(`DB validator SQL 155 trigger (2026-11-11): REPLACE ${MEMBER} ${LIVE.slice(0, 8)} -> ${accepted.slice(0, 8)}`));
  assert.deepEqual(PLAN_1111_PRE.members[MEMBER], { operation: 'replace', accepted_sha256: accepted, expected_live_sha256: LIVE, sql_before: SQL154, manifest: VALIDATOR_SQL155_REL });
  // Owner "B" (2026-11-11): just after tenant-billing-handlers.mjs, with the other members held on SQL 154; the
  // invoice email and every earlier member are not held behind it.
  assert.equal(PLAN.order.indexOf(MEMBER), PLAN.order.indexOf('tenant-billing-handlers.mjs') + 1);
  assert.ok(PLAN.order.indexOf('tenant-fee-invoice-email.mjs') < PLAN.order.indexOf(MEMBER));
  assert.ok(PLAN.notes.includes('The validator follows tenant-billing-handlers.mjs in the order (owner 2026-11-11: "B")'));
  assert.ok(manifest.notes.includes(`${MEMBER} ${LIVE.slice(0, 8)} -> ${superseded.slice(0, 8)}`));
  assert.ok(PLAN.notes.includes(`DB validator SQL 154 triggers (2026-11-11): REPLACE ${MEMBER} ${LIVE.slice(0, 8)} -> ${superseded.slice(0, 8)}`));
  assert.equal(resolvePlannedMember(MEMBER, { root: ROOT, plan: PLAN }).ok, true);
  assert.equal(approvalPhrase(MEMBER), `DEPLOY ${MEMBER} TO PRODUCTION`);
  // The plan was written while SQL 154 was applied in staging only (the manifest says so). The SQL 154 record change
  // (2026-11-11, production SSM ca26f381) has since recorded it verified live from its retired pin, which lifts the hold.
  assert.equal(PLAN.sql_prerequisites[SQL154].verified_live, true);
  assert.equal(PLAN.sql_prerequisites[SQL154].pin, 'ops/deployment-guard/sql154-tenant-starter-package-production-apply.json');
  assert.ok(PLAN.sql_prerequisites[SQL154].evidence.includes('ca26f381-f12f-41c8-a31e-2313a1a4c18b'));
  const inspect = { ...ENV, CHECKSOPS_PRODUCTION_DEPLOY_MODE: 'inspect', CHECKSOPS_PRODUCTION_OVERLAY_MEMBER: MEMBER };
  // READY on the SQL 152 applied bytes as the plan stood before the 2026-11-11 production record (production inspect run
  // 43101112807; main's bytes stand in for the applied ones); the applied bytes were ALREADY_ACCEPTED (re-inspect run
  // 43101419901), then READY for the SQL 168 validator REPLACE (validatorSql168RecordPre) and, since that apply (production run
  // 43966510078), a reconciliation stop, with main's bytes ALREADY_ACCEPTED.
  const pre1111 = validatorMainStandsIn(PLAN_1111_PRE);
  assert.equal((await run(inspect, { root: ROOT, plan: pre1111, inspectLive: liveFor(MEMBER, { sha256: LIVE, plan: pre1111 }) })).state, 'READY');
  const pre168 = validatorSql168RecordPre(structuredClone(PLAN));
  assert.equal((await run(inspect, { root: ROOT, plan: pre168, inspectLive: liveFor(MEMBER, { sha256: accepted, plan: pre168 }) })).state, 'READY');
  await assert.rejects(
    run(inspect, { root: ROOT, inspectLive: liveFor(MEMBER, { sha256: accepted }) }),
    (error) => error.code === CODES.SOURCE_RECONCILIATION_REQUIRED,
  );
  assert.equal((await run(inspect, { root: ROOT, inspectLive: liveFor(MEMBER, { sha256: sha(`aws/functions/api/${MEMBER}`) }) })).state, 'ALREADY_ACCEPTED');
  await assert.rejects(
    run(inspect, { root: ROOT, inspectLive: liveFor(MEMBER, { sha256: 'c'.repeat(64) }) }),
    (error) => error.code === CODES.SOURCE_RECONCILIATION_REQUIRED,
  );
  // As the plan stood before that record (SQL 154 verified_live false): inspect reported READY but the apply was
  // refused before any write. (Replayed on the plan as it stood before the 2026-11-11 production record.)
  const before = validatorMainStandsIn(PLAN_1111_PRE);
  before.sql_prerequisites[SQL154] = { verified_live: false, evidence: null };
  const held = applyDeps(MEMBER, { plan: before });
  await assert.rejects(
    run(applyEnv(MEMBER, { CHECKSOPS_EXPECTED_LIVE_MEMBER_SHA256: LIVE }), held.deps),
    (error) => error.code === CODES.PRODUCTION_APPROVAL_REQUIRED,
  );
  // With the SQL 154 production record, the apply was ready (production run 43101262577 applied it).
  const { deps, calls } = applyDeps(MEMBER, { plan: validatorMainStandsIn(PLAN_1111_PRE) });
  const result = await run(applyEnv(MEMBER, { CHECKSOPS_EXPECTED_LIVE_MEMBER_SHA256: LIVE }), deps);
  assert.equal(result.mutation, false);
  assert.deepEqual(calls.receipt.owned_member_ops, { replace: [MEMBER], add: [] });
  // Until these bytes were live, an apply of any member after the validator refused (earlier members not at their
  // accepted bytes), shown on the first later REPLACE that is still pending and not itself held on SQL (replayed on the
  // plan as it stood before the 2026-11-11 production record).
  const NEXT = PLAN.order.slice(PLAN.order.indexOf(MEMBER) + 1).find((name) => {
    const row = PLAN.members[name];
    return row.operation === 'replace' && row.expected_live_sha256 !== row.accepted_sha256
      && (!row.sql_before || PLAN.sql_prerequisites[row.sql_before]?.verified_live === true);
  });
  assert.ok(NEXT);
  const blocked = applyDeps(NEXT, { pending: [MEMBER], plan: structuredClone(PLAN_1111_PRE) });
  await assert.rejects(
    run(applyEnv(NEXT, { CHECKSOPS_EXPECTED_LIVE_MEMBER_SHA256: PLAN.members[NEXT].expected_live_sha256 }), blocked.deps),
    (error) => error.code === CODES.DEPLOYMENT_COLLISION && error.details?.pending?.includes(MEMBER),
  );
});

test('Branding logo served types (security audit finding 2): REPLACE storage.mjs planned at main\'s bytes over the release 2026-10-17 bytes production held; production run 40910519696 applied main\'s bytes', async () => {
  const MEMBER = 'storage.mjs';
  const MANIFEST_REL = 'aws/tests/fixtures/production-branding-logo-served-types-manifest-2026-10-29.json';
  const RELEASE_REL = 'aws/tests/fixtures/production-release-lock-pin-manifest-2026-10-17.json';
  // The release 2026-10-17 accepted bytes, observed live by the guarded production overlay inspect run
  // 40902942196 (main 025b4b8), which refused the earlier planned pre-release value 77714d51.
  const PRE_DEPLOY = 'd92f34ca0dbba5b7b5b4c406d1a7cdf4b2e9c0a900ceddd1217dbebf3cd017d1';
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, MANIFEST_REL), 'utf8'));
  assert.equal(manifest.workstream_id, 'branding-logo-served-types');
  assert.equal(manifest.deploy_authorized, false);
  assert.match(manifest.authorization, /^Pending owner review/);
  assert.deepEqual(Object.keys(manifest.members), [MEMBER]);
  // Applied 2026-10-29 (security hardening applied manifest). The row has since moved on to the portal
  // signing (planned 2026-10-29 over these applied bytes, held on SQL 127; its own test below), applied
  // 2026-10-30 (production run 40979415490): expected_live records main's bytes, named by the portal
  // signing applied record.
  const APPLIED = JSON.parse(fs.readFileSync(path.join(ROOT, SECURITY_HARDENING_APPLIED_REL), 'utf8')).members[MEMBER].accepted_sha256;
  const row = PLAN.members[MEMBER];
  // (The Mortgage Desk shared-check library plan, 2026-11-11, moves it on from the portal signing applied bytes,
  // planning only: main's bytes accepted, those applied bytes expected live, held on SQL 156, its manifest named.)
  assert.deepEqual(row, {
    operation: 'replace',
    accepted_sha256: sha(`aws/functions/api/${MEMBER}`),
    // (Applied 2026-11-12, production run 43141692961: main's bytes expected live, the applied record named.)
    expected_live_sha256: deskLibRowLive(MEMBER),
    sql_before: SHARED_LIBRARY.members[MEMBER] ? SQL156_FILE : SQL127_FILE,
    manifest: SHARED_LIBRARY.members[MEMBER] ? SHARED_LIBRARY_APPLIED_REL : PORTAL_SIGNING_APPLIED_REL,
  });
  if (SHARED_LIBRARY.members[MEMBER]) assert.equal(SHARED_LIBRARY.members[MEMBER].previous_manifest, PORTAL_SIGNING_APPLIED_REL);
  assert.notEqual(row.accepted_sha256, APPLIED);
  assert.equal(JSON.parse(fs.readFileSync(path.join(ROOT, PORTAL_SIGNING_REL), 'utf8')).members[MEMBER].previous_manifest, SECURITY_HARDENING_APPLIED_REL);
  // The release 2026-10-17 manifest accepted these bytes for storage.mjs (its live_sha256 is the pre-release value).
  const release = JSON.parse(fs.readFileSync(path.join(ROOT, RELEASE_REL), 'utf8')).members[MEMBER];
  assert.equal(release.accepted_sha256, PRE_DEPLOY);
  assert.notEqual(release.live_sha256, PRE_DEPLOY);
  assert.notEqual(release.accepted_sha256, APPLIED);
  assert.match(manifest.notes, /run 40902942196/);
  assert.match(PLAN.notes, /run 40902942196/);
  assert.deepEqual(manifest.members[MEMBER], { live_sha256: PRE_DEPLOY, accepted_sha256: APPLIED, operation: 'replace', previous_manifest: RELEASE_REL });
  assert.match(PLAN.notes, /Branding logo served types \(security audit finding 2/);
  assert.ok(WORKFLOW.includes(`          - ${MEMBER}\n`));
  assert.equal(resolvePlannedMember(MEMBER, { root: ROOT, plan: PLAN }).ok, true);
  const inspect = { ...ENV, CHECKSOPS_PRODUCTION_DEPLOY_MODE: 'inspect', CHECKSOPS_PRODUCTION_OVERLAY_MEMBER: MEMBER };
  // The applied bytes were the READY start of the portal signing REPLACE (the plan before its record);
  // now only the portal signing bytes are accepted.
  const pre = structuredClone(PLAN);
  pre.members[MEMBER].expected_live_sha256 = APPLIED;
  assert.equal((await run(inspect, { root: ROOT, plan: pre, inspectLive: liveFor(MEMBER, { plan: pre }) })).state, 'READY');
  // (The portal signing bytes were READY for the Mortgage Desk shared-check library plan, replayed on the plan before its
  // apply; since that apply, production run 43141692961, main's bytes are ALREADY_ACCEPTED and the portal signing bytes
  // are a reconciliation stop too.)
  const beforeDeskLib = sharedLibraryPre(structuredClone(PLAN));
  assert.equal((await run(inspect, { root: ROOT, plan: beforeDeskLib, inspectLive: liveFor(MEMBER, { sha256: deskLibApplied(MEMBER), plan: beforeDeskLib }) })).state, SHARED_LIBRARY.members[MEMBER] ? 'READY' : 'ALREADY_ACCEPTED');
  assert.equal((await run(inspect, { root: ROOT, inspectLive: liveFor(MEMBER, { sha256: sha(`aws/functions/api/${MEMBER}`) }) })).state, 'ALREADY_ACCEPTED');
  for (const stale of [APPLIED, PRE_DEPLOY, ...(SHARED_LIBRARY.members[MEMBER] ? [deskLibApplied(MEMBER)] : [])]) {
    await assert.rejects(
      run(inspect, { root: ROOT, inspectLive: liveFor(MEMBER, { sha256: stale }) }),
      (error) => error.code === CODES.SOURCE_RECONCILIATION_REQUIRED,
      stale,
    );
  }
});

test('Security hardening 2026-10-29 (audit findings 2-4): five members applied in plan order, each on its own phrase, recorded in one applied manifest', async () => {
  const MEMBERS = {
    'data.mjs': 'aws/tests/fixtures/production-data-rpc-access-gates-manifest-2026-10-29.json',
    'storage-write-auth.mjs': PARTNER_STORAGE_WRITES_REL,
    'storage.mjs': 'aws/tests/fixtures/production-branding-logo-served-types-manifest-2026-10-29.json',
    'storage-write.mjs': PARTNER_STORAGE_WRITES_REL,
    'check-reconciliation.mjs': 'aws/tests/fixtures/production-data-rpc-access-gates-manifest-2026-10-29.json',
  };
  const applied = JSON.parse(fs.readFileSync(path.join(ROOT, SECURITY_HARDENING_APPLIED_REL), 'utf8'));
  assert.equal(applied.workstream_id, 'security-hardening-applied');
  assert.equal(applied.deploy_authorized, false);
  assert.match(applied.authorization, /^Record only/);
  assert.equal(applied.live_lambda, 'checksops-production-prep-api');
  // Members in the order they were applied in, which was plan order.
  const names = Object.keys(MEMBERS);
  assert.deepEqual(Object.keys(applied.members), names);
  // storage.mjs has since moved on to the portal signing (planned 2026-10-29 over its applied bytes, held on
  // SQL 127; its own test below), applied 2026-10-30 (production run 40979415490): main's bytes are newer,
  // and the row now sits late in plan order with the other portal signing rows. The others keep plan order.
  const movedOn = new Set(['storage.mjs']);
  const kept = names.filter((name) => !movedOn.has(name));
  assert.deepEqual([...kept].sort((a, b) => PLAN.order.indexOf(a) - PLAN.order.indexOf(b)), kept);
  assert.ok(PLAN.order.indexOf('storage.mjs') > Math.max(...kept.map((name) => PLAN.order.indexOf(name))));
  for (const [member, planningRel] of Object.entries(MEMBERS)) {
    // data.mjs has since moved on to the contractor verification status gate, whose REPLACE started from
    // the bytes applied here and was applied 2026-10-29 (production run 40945542902); the row now
    // follows the public partner codes REPLACE from the contractor gate's applied bytes, applied
    // 2026-10-29 (production run 40963109952), and now follows the auth.email() verified email only
    // REPLACE (finding 17) planned from those applied bytes.
    const dataMovedOn = member === 'data.mjs';
    // storage-write.mjs now follows the signed upload size REPLACE (finding 26) from the bytes applied here.
    const writeMovedOn = member === 'storage-write.mjs';
    // storage-write-auth.mjs now follows the storage legacy uploader folder REPLACE (2026-11-24, planning only) from the
    // bytes applied here: those bytes are its expected live bytes, and main's are newer.
    // (Applied 2026-11-24, production run 45473553080: the row is read back through the applied record to that plan.)
    const authMovedOn = member === 'storage-write-auth.mjs' && STORAGE_LEGACY_UPLOADER_RELS.includes(PLAN.members[member].manifest);
    const accepted = movedOn.has(member) ? applied.members[member].accepted_sha256 : dataMovedOn ? DATA_GATES_APPLIED : writeMovedOn ? STORAGE_WRITE_APPLIED_BYTES : authMovedOn ? STORAGE_WRITE_AUTH_APPLIED_BYTES : sha(`aws/functions/api/${member}`);
    const row = dataMovedOn ? PLAN_PRE_SQL177.members[member] : PLAN.members[member]; // (data.mjs: before the SQL 177 bank numbers API plan)
    assert.deepEqual(applied.members[member], { live_sha256: accepted, accepted_sha256: accepted, operation: 'replace', previous_manifest: planningRel }, member);
    if (movedOn.has(member)) {
      // (The Mortgage Desk shared-check library plan, 2026-11-11, moves it on from the portal signing applied bytes,
      // planning only.)
      // (Applied 2026-11-12, production run 43141692961.)
      assert.equal(row.expected_live_sha256, deskLibRowLive(member), member);
      assert.equal(row.accepted_sha256, sha(`aws/functions/api/${member}`), member);
      assert.notEqual(row.accepted_sha256, accepted, member);
      assert.equal(row.manifest, SHARED_LIBRARY.members[member] ? SHARED_LIBRARY_APPLIED_REL : PORTAL_SIGNING_APPLIED_REL, member);
    } else if (writeMovedOn) {
      // The signed upload size REPLACE from these bytes was applied 2026-10-31 (production run 41218291776).
      assert.equal(row.accepted_sha256, sha(`aws/functions/api/${member}`), member);
      assert.notEqual(row.accepted_sha256, accepted, member);
      assert.equal(row.expected_live_sha256, row.accepted_sha256, member);
      assert.equal(row.manifest, STORAGE_UPLOAD_SIGNED_SIZE_APPLIED_REL, member);
    } else if (authMovedOn) {
      assert.equal(row.accepted_sha256, sha(`aws/functions/api/${member}`), member);
      assert.notEqual(row.accepted_sha256, accepted, member);
      assert.equal(legacyUploaderRecordPre(structuredClone(PLAN)).members[member].expected_live_sha256, accepted, member);
      assert.equal(STORAGE_LEGACY_UPLOADER.members[member].previous_manifest, SECURITY_HARDENING_APPLIED_REL, member);
    } else {
      assert.equal(row.accepted_sha256, dataMovedOn ? sql177Main(member) : accepted, member);
      // data.mjs: the auth.email() REPLACE from the public partner codes' bytes was applied 2026-10-31 (run 41234874570);
      // the login MFA REPLACE (2026-11-06) started from those applied bytes and overlay run 42284228921 put its bytes
      // live; the incoming transfers REPLACE (SQL 144) started from them and was applied 2026-11-07 (run 42323230515);
      // the shared check source sends REPLACE (SQL 162) started from those applied bytes and was applied 2026-11-13
      // (run 43353745389): the row expects main's bytes.
      assert.equal(row.expected_live_sha256, dataMovedOn ? sql177Main(member) : accepted, member);
      assert.equal(row.manifest, dataMovedOn ? SHARED_SOURCE_SENDS_API_APPLIED_REL : SECURITY_HARDENING_APPLIED_REL, member);
    }
    // The planning manifest keeps the pre-apply state, and that state is not an accepted live state any more.
    const planned = JSON.parse(fs.readFileSync(path.join(ROOT, planningRel), 'utf8')).members[member];
    assert.equal(planned.accepted_sha256, accepted, member);
    assert.notEqual(planned.live_sha256, accepted, member);
    assert.ok(applied.notes.includes(`"DEPLOY ${member} TO PRODUCTION"`), member);
    assert.ok(applied.notes.includes(`${planned.live_sha256.slice(0, 8)} -> ${accepted.slice(0, 8)}`), member);
    assert.ok(PLAN.notes.includes(`${member} ${planned.live_sha256.slice(0, 8)} -> ${accepted.slice(0, 8)}`), member);
    const inspect = { ...ENV, CHECKSOPS_PRODUCTION_DEPLOY_MODE: 'inspect', CHECKSOPS_PRODUCTION_OVERLAY_MEMBER: member };
    // The applied bytes are accepted live. data.mjs, storage.mjs and storage-write.mjs (moved on, and applied
    // again) are inspected at their current accepted live bytes (the public partner codes, the portal signing,
    // the signed upload size, the auth.email() REPLACE applied 2026-10-31 by production run 41234874570).
    const appliedAgain = dataMovedOn || writeMovedOn || movedOn.has(member);
    // data.mjs: its row now plans the incoming transfers REPLACE, so its accepted bytes (main's) are what ALREADY_ACCEPTED means.
    // storage.mjs: likewise since the Mortgage Desk shared-check library plan (2026-11-11).
    const doneLive = dataMovedOn || authMovedOn || SHARED_LIBRARY.members[member] ? liveFor(member, { sha256: sha(`aws/functions/api/${member}`) }) : appliedAgain ? liveFor(member) : liveFor(member, { sha256: accepted });
    const done = await run(inspect, { root: ROOT, inspectLive: doneLive });
    assert.equal(done.state, 'ALREADY_ACCEPTED', member);
    assert.equal(done.mutation, false, member);
    for (const other of appliedAgain ? [planned.live_sha256, accepted] : [planned.live_sha256]) {
      await assert.rejects(
        run(inspect, { root: ROOT, inspectLive: liveFor(member, { sha256: other }) }),
        (error) => error.code === CODES.SOURCE_RECONCILIATION_REQUIRED,
        member,
      );
    }
    // storage-write-auth.mjs: the bytes applied here were READY for the legacy uploader folder REPLACE (as the row stood
    // before its apply, production run 45473553080).
    if (authMovedOn) assert.equal((await run(inspect, { root: ROOT, plan: legacyUploaderRecordPre(structuredClone(PLAN)), inspectLive: liveFor(member, { sha256: accepted }) })).state, 'READY', member);
  }
  // Staging inspect and apply, production inspect and apply for each member, plus the two refused runs.
  for (const runId of [
    '40905968523', '40906234218', '40906504524', '40907296471',
    '40903141869', '40903578969', '40907652626', '40908770516',
    '40902092276', '40902478793', '40902942196', '40905353992', '40909001691', '40910519696',
    '40904776551', '40904980873', '40910959725', '40911380838',
    '40905974183', '40906239827', '40911804852', '40912263545',
  ]) {
    assert.match(applied.notes, new RegExp(`run ${runId}`), runId);
  }
  for (const runId of ['40906234218', '40907296471', '40908770516', '40910519696', '40911380838', '40912263545']) {
    assert.match(PLAN.notes, new RegExp(runId), runId);
  }
  for (const evidence of [
    'fd141a17bdf221474cf7f37ed8e2fa2200e0fc0f', '6a333e035733d92c78219aa6de03388b398bee01', '1e73a2360c19605ceb94b1a74f68722aa243efcb',
    // Each verify; the next member's pre-apply inspect read the same CodeSha256 and RevisionId.
    'ZfOywmCa97yWEcKGnP2NT63da61fdOcoMdAaNhB0pIs=', 'be3266c0-4c30-4ce9-b468-eeb62130a647',
    '5TpFwgUtgYUyeCAiDGIfiUMiuyXa5L23uNXoWSPlNnc=', '0d7ec549-f275-466b-9cf1-3b39b10af251',
    'slwmCHHH5iqb6T3eIMZCo63f9guVQKuiGu/HjBM1TwQ=', '4ac2890d-feb8-4147-a9e3-f8bc7b573134',
    'FBGgkpmi2fEtKbLXBHsdDaRtHTqSFPOa9nXF5yLmBfo=', '7b32f210-e6b4-4d9d-906f-5f06b5dcf7fb',
    // The last verify and the read-only GetFunctionConfiguration afterwards.
    'TPyZ2fUUVERHh1WHUM9y4WMC3e+Cf/IqRybyI7jIBzc=', 'c119508b-a561-4f74-a4ff-88fcfbf84a15', '2026-10-29T16:31:12Z',
  ]) {
    assert.ok(applied.notes.includes(evidence), evidence);
  }
  assert.ok(applied.notes.includes(Buffer.from('TPyZ2fUUVERHh1WHUM9y4WMC3e+Cf/IqRybyI7jIBzc=', 'base64').toString('hex').slice(0, 8)));
});

test('Homeowner upload status 2026-10-29: workflow-transitions.mjs then homeowner.mjs applied in plan order, each on its own phrase, recorded in one applied manifest', async () => {
  const PLANNING_REL = 'aws/tests/fixtures/production-homeowner-upload-status-manifest-2026-10-29.json';
  const MEMBERS = ['workflow-transitions.mjs', 'homeowner.mjs'];
  const applied = JSON.parse(fs.readFileSync(path.join(ROOT, HOMEOWNER_UPLOAD_STATUS_APPLIED_REL), 'utf8'));
  const planning = JSON.parse(fs.readFileSync(path.join(ROOT, PLANNING_REL), 'utf8'));
  assert.equal(applied.workstream_id, 'homeowner-upload-status-applied');
  assert.equal(applied.deploy_authorized, false);
  assert.match(applied.authorization, /^Record only/);
  assert.equal(applied.live_lambda, 'checksops-production-prep-api');
  // The planning manifest keeps its planning record.
  assert.match(planning.authorization, /^Pending owner review/);
  // Members in plan order, which is the order they were applied in.
  assert.deepEqual(Object.keys(applied.members), MEMBERS);
  assert.deepEqual([...MEMBERS].sort((a, b) => PLAN.order.indexOf(a) - PLAN.order.indexOf(b)), MEMBERS);
  // homeowner.mjs has since moved on to the portal signing (planned 2026-10-29 over its applied bytes, held
  // on SQL 127; its own test below), applied 2026-10-30 (production run 40979800002): main's bytes are newer.
  const movedOn = new Set(['homeowner.mjs']);
  for (const member of MEMBERS) {
    const accepted = movedOn.has(member) ? applied.members[member].accepted_sha256 : sha(`aws/functions/api/${member}`);
    const row = PLAN.members[member];
    assert.deepEqual(applied.members[member], { live_sha256: accepted, accepted_sha256: accepted, operation: 'replace', previous_manifest: PLANNING_REL }, member);
    if (movedOn.has(member)) {
      assert.equal(row.expected_live_sha256, sha(`aws/functions/api/${member}`), member);
      assert.equal(row.accepted_sha256, sha(`aws/functions/api/${member}`), member);
      assert.notEqual(row.accepted_sha256, accepted, member);
      assert.equal(row.manifest, PORTAL_SIGNING_APPLIED_REL, member);
    } else {
      assert.equal(row.expected_live_sha256, accepted, member);
      assert.equal(row.accepted_sha256, accepted, member);
      assert.equal(row.manifest, HOMEOWNER_UPLOAD_STATUS_APPLIED_REL, member);
    }
    // The planning manifest keeps the pre-apply state, and that state is not an accepted live state any more.
    const planned = planning.members[member];
    assert.equal(planned.accepted_sha256, accepted, member);
    assert.notEqual(planned.live_sha256, accepted, member);
    assert.ok(applied.notes.includes(`"DEPLOY ${member} TO PRODUCTION"`), member);
    assert.ok(applied.notes.includes(`${member} ${planned.live_sha256.slice(0, 8)} -> ${accepted.slice(0, 8)}`), member);
    assert.ok(PLAN.notes.includes(`${member} ${planned.live_sha256.slice(0, 8)} -> ${accepted.slice(0, 8)}`), member);
    const inspect = { ...ENV, CHECKSOPS_PRODUCTION_DEPLOY_MODE: 'inspect', CHECKSOPS_PRODUCTION_OVERLAY_MEMBER: member };
    // The applied bytes are accepted live; homeowner.mjs (moved on, and applied again) is inspected at its
    // current accepted live bytes (the portal signing), and its upload status bytes are stale too.
    const done = await run(inspect, { root: ROOT, inspectLive: movedOn.has(member) ? liveFor(member) : liveFor(member, { sha256: accepted }) });
    assert.equal(done.state, 'ALREADY_ACCEPTED', member);
    assert.equal(done.mutation, false, member);
    for (const other of movedOn.has(member) ? [planned.live_sha256, accepted] : [planned.live_sha256]) {
      await assert.rejects(
        run(inspect, { root: ROOT, inspectLive: liveFor(member, { sha256: other }) }),
        (error) => error.code === CODES.SOURCE_RECONCILIATION_REQUIRED,
        member,
      );
    }
  }
  // Staging inspect and apply, production inspect and apply, for each member in turn.
  for (const runId of [
    '40926450157', '40926664565', '40929713106', '40929865650',
    '40926834961', '40926966235', '40930110061', '40930253261',
  ]) {
    assert.match(applied.notes, new RegExp(`run ${runId}`), runId);
    assert.match(PLAN.notes, new RegExp(runId), runId);
  }
  for (const evidence of [
    '67a0ed2147e7d87c113b1ea08dedb52fc630d186',
    // The first pre-apply inspect read the CodeSha256 and RevisionId the security hardening record ends on.
    'TPyZ2fUUVERHh1WHUM9y4WMC3e+Cf/IqRybyI7jIBzc=', 'c119508b-a561-4f74-a4ff-88fcfbf84a15',
    // Each verify; the second pre-apply inspect read the first verify's CodeSha256 and RevisionId.
    'IV2PdRWXf2hJtFfMI9hXyao2XrcD2yb9fEyER1pj+1U=', '24ba4188-8dd3-4e90-88c8-69a3db9f223a',
    'tUtgefks7a4r5e1TgV8xH9eG2jPi034LOiTDyVt6p/U=', 'cbdd5ef4-6d78-4ded-a670-d3c4905d35d7',
  ]) {
    assert.ok(applied.notes.includes(evidence), evidence);
  }
  const security = JSON.parse(fs.readFileSync(path.join(ROOT, SECURITY_HARDENING_APPLIED_REL), 'utf8'));
  assert.ok(security.notes.includes('TPyZ2fUUVERHh1WHUM9y4WMC3e+Cf/IqRybyI7jIBzc=, RevisionId c119508b-a561-4f74-a4ff-88fcfbf84a15'));
  assert.ok(applied.notes.includes(Buffer.from('tUtgefks7a4r5e1TgV8xH9eG2jPi034LOiTDyVt6p/U=', 'base64').toString('hex')));
});

test('Homeowner timeline link: workflow.mjs REPLACE from the cash-jobs applied bytes, planning only, SQL 121 still first', async () => {
  const MEMBER = 'workflow.mjs';
  const LIVE = '0a8d1218eff03bc2f1785fd64d8f854ed17eef254f71bf9e91b270f86009d6e6';
  const PREVIOUS = 'aws/tests/fixtures/production-cash-jobs-check-link-applied-manifest-2026-10-28.json';
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, HOMEOWNER_TIMELINE_LINK_REL), 'utf8'));
  const accepted = timelineAppliedBytes(MEMBER);
  assert.equal(manifest.workstream_id, 'homeowner-timeline-link');
  assert.equal(manifest.deploy_authorized, false);
  assert.match(manifest.authorization, /^Pending owner review/);
  assert.match(manifest.notes, /homeowner_upload_needs_claim/);
  assert.deepEqual(manifest.members, { [MEMBER]: { live_sha256: LIVE, accepted_sha256: accepted, operation: 'replace', previous_manifest: PREVIOUS } });
  assert.equal(JSON.parse(fs.readFileSync(path.join(ROOT, PREVIOUS), 'utf8')).members[MEMBER].accepted_sha256, LIVE);
  // Applied 2026-10-29 (production run 40938518776): the row recorded the accepted bytes as live; it has since moved on to the
  // Delete Check keep-charges REPLACE, which started from those bytes (applied 2026-11-16; keepChargesRecordPre restates the
  // plan as it stood before that apply). The row then moved on to the deposit-queue REPLACE (applied 2026-11-17).
  assert.deepEqual(PLAN.members[MEMBER], CHECKALT_NOT_TAKEN_ROW());
  assert.equal(keepChargesRecordPre(structuredClone(PLAN)).members[MEMBER].expected_live_sha256, accepted);
  assert.match(PLAN.notes, /Homeowner timeline link \(2026-10-29\)/);
  assert.equal(resolvePlannedMember(MEMBER, { root: ROOT, plan: PLAN }).ok, true);
  const inspect = { ...ENV, CHECKSOPS_PRODUCTION_DEPLOY_MODE: 'inspect', CHECKSOPS_PRODUCTION_OVERLAY_MEMBER: MEMBER };
  // The plan before this record took the pre-apply bytes as ready.
  const pre = structuredClone(PLAN);
  pre.members[MEMBER].expected_live_sha256 = LIVE;
  const ready = await run(inspect, { root: ROOT, plan: pre, inspectLive: liveFor(MEMBER, { sha256: LIVE, plan: pre }) });
  assert.equal(ready.state, 'READY');
  assert.equal(ready.mutation, false);
  await assert.rejects(
    run(inspect, { root: ROOT, inspectLive: liveFor(MEMBER, { sha256: LIVE }) }),
    (error) => error.code === CODES.SOURCE_RECONCILIATION_REQUIRED,
  );
  // Its applied bytes were the keep-charges REPLACE's starting point (READY on the plan before that apply,
  // keepChargesRecordPre); since that apply (2026-11-16) they are a reconciliation stop and main's bytes ALREADY_ACCEPTED.
  const keepPre = keepChargesRecordPre(structuredClone(PLAN));
  assert.equal((await run(inspect, { root: ROOT, plan: keepPre, inspectLive: liveFor(MEMBER, { sha256: accepted, plan: keepPre }) })).state, 'READY');
  await assert.rejects(
    run(inspect, { root: ROOT, inspectLive: liveFor(MEMBER, { sha256: accepted }) }),
    (error) => error.code === CODES.SOURCE_RECONCILIATION_REQUIRED,
  );
  const done = await run(inspect, { root: ROOT, inspectLive: liveFor(MEMBER, { sha256: sha(`aws/functions/api/${MEMBER}`) }) });
  assert.equal(done.state, 'ALREADY_ACCEPTED');
  await assert.rejects(
    run(inspect, { root: ROOT, inspectLive: liveFor(MEMBER, { sha256: 'c'.repeat(64) }) }),
    (error) => error.code === CODES.SOURCE_RECONCILIATION_REQUIRED,
  );
});

test('Endorsement email to every recipient: endorsement-parity.mjs replaces the bytes rebuild inspect run 40741101459 found live', async () => {
  const MEMBER = 'endorsement-parity.mjs';
  const LIVE = 'db2d5448ab1d3e0bdf107ce21c9ecd55af4339e7369de0ecfd75124e55ded1ea';
  const MANIFEST_REL = 'aws/tests/fixtures/production-endorsement-any-recipient-manifest-2026-10-29.json';
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, MANIFEST_REL), 'utf8'));
  const accepted = sha(`aws/functions/api/${MEMBER}`);
  assert.match(fs.readFileSync(path.join(API, MEMBER), 'utf8'), /isProductionEmailEnv\(\)\n  \|\| String\(process\.env\.AWS_ENDORSEMENT_RESEND_ALLOW_ANY_RECIPIENT/);
  // Applied 2026-10-29 (production run 40939753926): the row records the accepted bytes as live.
  assert.deepEqual(PLAN.members[MEMBER], { operation: 'replace', accepted_sha256: accepted, expected_live_sha256: accepted, sql_before: null, manifest: TIMELINE_ENDORSEMENT_APPLIED_REL });
  assert.equal(manifest.deploy_authorized, false);
  assert.match(manifest.authorization, /^Pending owner review/);
  assert.deepEqual(manifest.members, { [MEMBER]: { live_sha256: LIVE, accepted_sha256: accepted, operation: 'replace' } });
  for (const evidence of ['40741101459', 'endorsement_recipient_not_allowlisted', 'eaf2a33a']) {
    assert.ok(manifest.notes.includes(evidence), evidence);
  }
  assert.match(PLAN.notes, /Endorsement email to every recipient \(2026-10-29\)/);
  // Its one planned import, email-policy.mjs, is already live at its accepted bytes and exports isProductionEmailEnv.
  const deps = localImports(fs.readFileSync(path.join(API, MEMBER), 'utf8'), MEMBER).filter((dep) => PLAN.members[dep]);
  assert.deepEqual(deps, ['email-policy.mjs']);
  assert.equal(PLAN.members['email-policy.mjs'].expected_live_sha256, PLAN.members['email-policy.mjs'].accepted_sha256);
  assert.match(fs.readFileSync(path.join(API, 'email-policy.mjs'), 'utf8'), /^export const isProductionEmailEnv = /m);
  assert.ok(PLAN.order.indexOf(MEMBER) > PLAN.order.indexOf('email-policy.mjs'));
  assert.deepEqual(PLAN_PRE_T2B.order.slice(-3), ['providers/production/moov-wallet-fund.mjs', 'providers/production/moov-send.mjs', 'providers.mjs']);
  const inspect = { ...ENV, CHECKSOPS_PRODUCTION_DEPLOY_MODE: 'inspect', CHECKSOPS_PRODUCTION_OVERLAY_MEMBER: MEMBER };
  // The plan before this record took the pre-apply bytes as ready; now only the applied bytes are accepted.
  const pre = structuredClone(PLAN);
  pre.members[MEMBER].expected_live_sha256 = LIVE;
  assert.equal((await run(inspect, { root: ROOT, plan: pre, inspectLive: liveFor(MEMBER, { sha256: LIVE, plan: pre }) })).state, 'READY');
  assert.equal((await run(inspect, { root: ROOT, inspectLive: liveFor(MEMBER, { sha256: accepted }) })).state, 'ALREADY_ACCEPTED');
  for (const stale of [LIVE, 'e'.repeat(64)]) {
    await assert.rejects(
      run(inspect, { root: ROOT, inspectLive: liveFor(MEMBER, { sha256: stale }) }),
      (error) => error.code === CODES.SOURCE_RECONCILIATION_REQUIRED,
    );
  }
});

test('Homeowner timeline and endorsement email record: workflow.mjs then endorsement-parity.mjs applied 2026-10-29, production runs 40938518776 and 40939753926', () => {
  const record = JSON.parse(fs.readFileSync(path.join(ROOT, TIMELINE_ENDORSEMENT_APPLIED_REL), 'utf8'));
  assert.equal(record.workstream_id, 'homeowner-timeline-endorsement-applied');
  assert.equal(record.deploy_authorized, false);
  assert.match(record.authorization, /^Record only/);
  const planned = {
    'workflow.mjs': HOMEOWNER_TIMELINE_LINK_REL,
    'endorsement-parity.mjs': 'aws/tests/fixtures/production-endorsement-any-recipient-manifest-2026-10-29.json',
  };
  assert.deepEqual(Object.keys(record.members), Object.keys(planned));
  for (const [member, previous] of Object.entries(planned)) {
    const accepted = timelineAppliedBytes(member);
    assert.deepEqual(record.members[member], { live_sha256: accepted, accepted_sha256: accepted, operation: 'replace', previous_manifest: previous });
    // workflow.mjs's row has since moved on to the keep-charges REPLACE from these applied bytes, applied 2026-11-16
    // (keepChargesRecordPre restates the plan before that apply).
    const before = keepChargesRecordPre(structuredClone(PLAN));
    assert.equal(before.members[member].expected_live_sha256, accepted, member);
    assert.equal(before.members[member].manifest, member === 'workflow.mjs' ? DELETE_KEEP_CHARGES_REL : TIMELINE_ENDORSEMENT_APPLIED_REL, member);
    // Since the deposit-queue REPLACE was applied (2026-11-17) workflow.mjs's row names that applied record.
    assert.equal(PLAN.members[member].manifest, member === 'workflow.mjs' ? DELETE_CHECKALT_NOT_TAKEN_APPLIED_REL : TIMELINE_ENDORSEMENT_APPLIED_REL, member);
    // The planning manifest keeps the pre-apply state.
    assert.equal(JSON.parse(fs.readFileSync(path.join(ROOT, previous), 'utf8')).members[member].accepted_sha256, accepted, member);
  }
  for (const evidence of ['40936679416', '40938405913', '40938105920', '40938518776', 'BkxVa3fQ5g5SfISQEqkCQd77AVcVeJTZeeFBIKjKD14=', 'a51cb382-0523-469e-8ea9-ea91d9123b62',
    '40939518620', '40939644697', '40939753926', 'okmC+E2goawrpRO3xMHr15xmQMfJXxP2Iwk9UVjuykg=', '40cfe898-d1fc-424c-b9fb-6ac7956d9eb4',
    'DEPLOY workflow.mjs TO PRODUCTION', 'DEPLOY endorsement-parity.mjs TO PRODUCTION']) {
    assert.ok(record.notes.includes(evidence), evidence);
  }
  for (const runId of ['40938518776', '40939753926']) assert.match(PLAN.notes, new RegExp(runId));
});

test('Homeowner portal signing: four REPLACEs held on SQL 127 (now recorded live), planning only, placed late in order', async () => {
  const HSI = 'homeowner-signing-integration.mjs';
  const STORAGE = 'storage.mjs';
  const SUBMIT = 'signature-submit.mjs';
  const HOMEOWNER = 'homeowner.mjs';
  const readJson = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
  // Live: storage.mjs and homeowner.mjs are the rows' recorded applied bytes; homeowner-signing-integration.mjs
  // and signature-submit.mjs are main's bytes at e3823b5c5, which the read-only production rebuild inspect
  // run 40741101459 observed live (202 of 203 source members equal to main).
  const LIVE = {
    [HSI]: '4deac31f61ebf797a4123d99ae4a2166da81c54dbdad0faccc5cafdb3dbbf7c3',
    [STORAGE]: '0f7c1b3e5cbf3e048273228031a3c211cfe4ddd42216c46f6c021c5ebdbad190',
    [SUBMIT]: '24845b4cfbce74de6163a7f94174d5c56af2e5828cfbdeca99c791175150f38d',
    [HOMEOWNER]: 'ea5224291c57ab367f511c75bc6e639fb9faeb04fe7139e27460c51ae3ea72b1',
  };
  const PREVIOUS = {
    [HSI]: 'aws/tests/fixtures/production-homeowner-signing-links-manifest-2026-10-15.json',
    [STORAGE]: SECURITY_HARDENING_APPLIED_REL,
    [SUBMIT]: undefined,
    [HOMEOWNER]: HOMEOWNER_UPLOAD_STATUS_APPLIED_REL,
  };
  const manifest = readJson(PORTAL_SIGNING_REL);
  assert.equal(manifest.workstream_id, 'homeowner-portal-signing');
  assert.equal(manifest.deploy_authorized, false);
  assert.match(manifest.authorization, /^Pending owner review/);
  assert.equal(manifest.live_lambda, FUNCTION_NAME);
  for (const evidence of ['"Portal link is enough"', '40741101459', '202 of 203', 'e3823b5c5', 'SQL 127', '127_homeowner_portal_signing.sql', '{ledger_token, signer_id}', '40952161383', 'd9f2fb05-303a-4623-9a5c-f50033a2757c', '8fb91070-b2d7-4584-a899-60afed92ebcc', '#1412', '197749e9b']) {
    assert.ok(manifest.notes.includes(evidence), evidence);
  }
  assert.match(PLAN.notes, /Homeowner portal signing \(2026-10-29/);
  // Members in plan order.
  assert.deepEqual(Object.keys(manifest.members), [HSI, STORAGE, SUBMIT, HOMEOWNER]);
  assert.deepEqual([...Object.keys(LIVE)].sort((a, b) => PLAN.order.indexOf(a) - PLAN.order.indexOf(b)), [HSI, STORAGE, SUBMIT, HOMEOWNER]);
  // SQL 127 is applied in staging (run 40952161383) and in production (2026-10-29, #1412), and the plan
  // records it verified live from its retired pin: the same file bytes the pin and the one-shot hashed.
  const PIN127 = 'ops/deployment-guard/sql127-homeowner-portal-signing-production-apply.json';
  const pin = readJson(PIN127);
  assert.equal(pin.source_sha256, sha(SQL127_FILE));
  assert.equal(pin.applied.migration_source_sha256, sha(SQL127_FILE));
  assert.equal(pin.execute, false);
  assert.equal(pin.applied.result, 'applied');
  assert.equal(pin.applied.receipt.before_hash, pin.expected_live_definition_sha256);
  assert.equal(pin.applied.receipt.after_hash, pin.intended_replacement_sha256);
  assert.equal(pin.staging_acceptance.reference, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/40952161383');
  const prerequisite = PLAN.sql_prerequisites[SQL127_FILE];
  assert.equal(prerequisite.verified_live, true);
  assert.equal(prerequisite.pin, PIN127);
  const fromTo = `${pin.expected_live_definition_sha256.slice(0, 8)}… -> ${pin.intended_replacement_sha256.slice(0, 8)}…`;
  for (const evidence of [pin.applied.apply_ssm_command_id, pin.applied.one_shot_run_id, pin.applied.workstream_id, pin.applied.one_use_id, pin.applied.runner, fromTo, 'staging acceptance run 40952161383', PIN127, '#1412']) {
    assert.ok(prerequisite.evidence.includes(evidence), evidence);
  }
  const staging = readJson('ops/deployment-guard/staging-sql-live.json').sql[SQL127_FILE];
  assert.equal(staging.verified_live, true);
  for (const evidence of ['run 40952161383', 'read-live run 40952453984', `receipt before ${pin.expected_live_definition_sha256.slice(0, 8)}…`, `after ${pin.intended_replacement_sha256.slice(0, 8)}…`]) {
    assert.ok(staging.evidence.includes(evidence), evidence);
  }
  // Applied 2026-10-29/30 (portal signing applied record): every row records main's bytes live. The
  // replays below run on the plan as it stood before the applies (each row on its pre-apply live bytes).
  // (storage.mjs's row has since moved on to the Mortgage Desk shared-check library plan, 2026-11-11, held on SQL 156:
  // the replay restores the SQL 127 hold it had; main's bytes stand in for the portal signing applied bytes.)
  const pre = structuredClone(PLAN);
  for (const [member, live] of Object.entries(LIVE)) pre.members[member] = { ...pre.members[member], expected_live_sha256: live, sql_before: SQL127_FILE, manifest: PORTAL_SIGNING_REL };
  // Replays of the hold: that plan with SQL 127 not recorded live.
  const sql127Pending = structuredClone(pre);
  sql127Pending.sql_prerequisites[SQL127_FILE] = { ...prerequisite, verified_live: false, evidence: null };
  const inspect = (member) => ({ ...ENV, CHECKSOPS_PRODUCTION_DEPLOY_MODE: 'inspect', CHECKSOPS_PRODUCTION_OVERLAY_MEMBER: member });
  for (const [member, live] of Object.entries(LIVE)) {
    // The bytes the portal signing applied: main's, until the shared-check library plan moved storage.mjs on.
    const accepted = deskLibApplied(member);
    const deskLibMoved = SHARED_LIBRARY.members[member];
    assert.notEqual(accepted, live, member);
    assert.deepEqual(manifest.members[member], {
      live_sha256: live, accepted_sha256: accepted, operation: 'replace', ...(PREVIOUS[member] ? { previous_manifest: PREVIOUS[member] } : {}),
    }, member);
    if (PREVIOUS[member]) assert.equal(readJson(PREVIOUS[member]).members[member].accepted_sha256, live, member);
    assert.deepEqual(PLAN.members[member], deskLibMoved
      ? { operation: 'replace', accepted_sha256: sha(`aws/functions/api/${member}`), expected_live_sha256: deskLibRowLive(member), sql_before: SQL156_FILE, manifest: SHARED_LIBRARY_APPLIED_REL }
      : { operation: 'replace', accepted_sha256: accepted, expected_live_sha256: accepted, sql_before: SQL127_FILE, manifest: PORTAL_SIGNING_APPLIED_REL }, member);
    if (deskLibMoved) assert.equal(deskLibMoved.previous_manifest, PORTAL_SIGNING_APPLIED_REL, member);
    assert.ok(WORKFLOW.includes(`          - ${member}\n`), member);
    assert.equal(resolvePlannedMember(member, { root: ROOT, plan: PLAN }).ok, true, member);
    // Inspect before the apply: the expected live bytes were READY.
    const ready = await run(inspect(member), { root: ROOT, plan: pre, inspectLive: liveFor(member, { plan: pre }) });
    assert.equal(ready.state, 'READY', member);
    assert.equal(ready.mutation, false, member);
    // Now: main's bytes ALREADY_ACCEPTED; the pre-apply bytes and anything else refused. storage.mjs's portal signing bytes
    // were READY for the shared-check library plan (replayed on the plan before its apply) and, since that apply (production
    // run 43141692961), are a reconciliation stop too.
    if (deskLibMoved) {
      const beforeDeskLib = sharedLibraryPre(structuredClone(PLAN));
      assert.equal((await run(inspect(member), { root: ROOT, plan: beforeDeskLib, inspectLive: liveFor(member, { sha256: accepted, plan: beforeDeskLib }) })).state, 'READY', member);
    }
    assert.equal((await run(inspect(member), { root: ROOT, inspectLive: liveFor(member, { sha256: sha(`aws/functions/api/${member}`) }) })).state, 'ALREADY_ACCEPTED', member);
    for (const stale of [live, ...(deskLibMoved ? [accepted] : []), 'e'.repeat(64)]) {
      await assert.rejects(
        run(inspect(member), { root: ROOT, inspectLive: liveFor(member, { sha256: stale }) }),
        (error) => error.code === CODES.SOURCE_RECONCILIATION_REQUIRED,
        member,
      );
    }
    // Apply (replayed from the pre-apply plan): with SQL 127 recorded live and every earlier member
    // accepted, the member applies on its own.
    const ok = applyDeps(member, { plan: pre });
    const applied = await run(applyEnv(member, { CHECKSOPS_EXPECTED_LIVE_MEMBER_SHA256: live }), ok.deps);
    assert.equal(applied.mutation, false, member);
    assert.deepEqual(ok.calls.receipt.owned_member_ops, { replace: [member], add: [] }, member);
    // Had SQL 127 not been recorded live, the same apply is refused before any lease or receipt.
    const held = applyDeps(member, { plan: sql127Pending });
    await assert.rejects(
      run(applyEnv(member, { CHECKSOPS_EXPECTED_LIVE_MEMBER_SHA256: live }), { ...held.deps, plan: sql127Pending }),
      (error) => error.code === CODES.PRODUCTION_APPROVAL_REQUIRED && error.details.sql_before === SQL127_FILE,
      member,
    );
    assert.equal(held.calls.lease, undefined, member);
    assert.equal(held.calls.receipt, undefined, member);
  }
  // The four sit as late as they can, just before the Moov send tail, so a pending row holds as few
  // unrelated members as possible: signature-submit.mjs imports storage.mjs (its portal signer exports)
  // and homeowner.mjs imports homeowner-signing-integration.mjs, each after what it imports.
  assert.ok(localImports(fs.readFileSync(path.join(API, SUBMIT), 'utf8'), SUBMIT).includes(STORAGE));
  assert.ok(localImports(fs.readFileSync(path.join(API, HOMEOWNER), 'utf8'), HOMEOWNER).includes(HSI));
  assert.deepEqual(PLAN_PRE_T2B.order.slice(-7), [HSI, STORAGE, SUBMIT, HOMEOWNER, 'providers/production/moov-wallet-fund.mjs', 'providers/production/moov-send.mjs', 'providers.mjs']);
  // signature-submit.mjs waited for storage.mjs, and homeowner.mjs for homeowner-signing-integration.mjs.
  for (const [member, before] of [[SUBMIT, STORAGE], [HOMEOWNER, HSI]]) {
    await assert.rejects(
      run(applyEnv(member, { CHECKSOPS_EXPECTED_LIVE_MEMBER_SHA256: LIVE[member] }), applyDeps(member, { pending: [before], plan: pre }).deps),
      (error) => error.code === CODES.DEPLOYMENT_COLLISION && error.details.pending.includes(before),
      member,
    );
  }
});

test('Homeowner portal signing record: homeowner-signing-integration.mjs, storage.mjs, signature-submit.mjs then homeowner.mjs applied 2026-10-29/30, production runs 40968414068, 40979415490, 40979609965 and 40979800002', () => {
  const record = JSON.parse(fs.readFileSync(path.join(ROOT, PORTAL_SIGNING_APPLIED_REL), 'utf8'));
  const planning = JSON.parse(fs.readFileSync(path.join(ROOT, PORTAL_SIGNING_REL), 'utf8'));
  assert.equal(record.workstream_id, 'homeowner-portal-signing-applied');
  assert.equal(record.deploy_authorized, false);
  assert.match(record.authorization, /^Record only/);
  assert.equal(record.live_lambda, 'checksops-production-prep-api');
  // The planning manifest keeps its planning record.
  assert.match(planning.authorization, /^Pending owner review/);
  const MEMBERS = ['homeowner-signing-integration.mjs', 'storage.mjs', 'signature-submit.mjs', 'homeowner.mjs'];
  // Members in plan order, which is the order they were applied in.
  assert.deepEqual(Object.keys(record.members), MEMBERS);
  assert.deepEqual([...MEMBERS].sort((a, b) => PLAN.order.indexOf(a) - PLAN.order.indexOf(b)), MEMBERS);
  for (const member of MEMBERS) {
    // The applied bytes: main's, until the Mortgage Desk shared-check library plan (2026-11-11, planning only) moved
    // storage.mjs on from them; its row then names that plan's manifest.
    const accepted = deskLibApplied(member);
    assert.deepEqual(record.members[member], { live_sha256: accepted, accepted_sha256: accepted, operation: 'replace', previous_manifest: PORTAL_SIGNING_REL }, member);
    // (storage.mjs: applied again 2026-11-12, production run 43141692961: main's bytes expected live, that record named.)
    assert.equal(PLAN.members[member].expected_live_sha256, deskLibRowLive(member), member);
    assert.equal(PLAN.members[member].manifest, SHARED_LIBRARY.members[member] ? SHARED_LIBRARY_APPLIED_REL : PORTAL_SIGNING_APPLIED_REL, member);
    // The planning manifest keeps the pre-apply state.
    const planned = planning.members[member];
    assert.equal(planned.accepted_sha256, accepted, member);
    assert.notEqual(planned.live_sha256, accepted, member);
    assert.ok(record.notes.includes(`"DEPLOY ${member} TO PRODUCTION"`), member);
    assert.ok(record.notes.includes(`${member} ${planned.live_sha256.slice(0, 8)} -> ${accepted.slice(0, 8)}`), member);
    assert.ok(PLAN.notes.includes(`${member} ${accepted.slice(0, 8)} (production apply run`), member);
  }
  // Staging inspect and apply (and the refused staging apply), production inspect and apply, member by member.
  for (const runId of [
    '40966975676', '40967367206', '40968290590', '40968414068',
    '40967052945', '40967459787', '40979333544', '40979415490',
    '40967123784', '40967570329', '40967667465', '40979528749', '40979609965',
    '40967195993', '40967780612', '40979705061', '40979800002',
  ]) {
    assert.match(record.notes, new RegExp(`run ${runId}`), runId);
  }
  for (const runId of ['40967367206', '40968414068', '40967459787', '40979415490', '40967667465', '40979609965', '40967780612', '40979800002']) {
    assert.match(PLAN.notes, new RegExp(runId), runId);
  }
  for (const evidence of [
    '9aca421b7d07f3abe216d42eef10ff94a4031be7', '864d9f6c7b755f306f8507c0d6d76b461c02d732',
    // The pre-apply inspect of the first member, then each member's identity after its apply.
    'W+UPxMWbyAS0tFNdlBQxKBcGBM7juAS8W3VN0og3oRA=', '9fa0f26f-4edd-4302-bfef-742331676253',
    '4e6dvxyx0iZCxFv2TXKfnBfK/ifSDOjNSO88TsjQkGc=', 'a8120c77-be64-47ee-b063-48c1ca7e914b', '2026-10-29T22:47:20Z',
    'B4h1ZVou+AoQovdZtHhtZQhac4etjazRWYhyOkvIhvs=', '81e0dd3a-d104-4623-aedb-c2b6e52200b5', '2026-10-30T00:24:25Z',
    '7B96l1qNxIIgLI6FExNmZFeD5n4oaTpveRCR/Om57Uw=', 'cc283c17-72f7-4c05-b6ad-2e51f1c0c881', '2026-10-30T00:26:13Z',
    'T2y60mG7PWGRUltrOxHuDNeyh56059o1/xc2ERFj+gc=', 'd9535b87-2590-46c2-baa1-c95e7e7a00ac', '2026-10-30T00:28:04Z',
    'lambda:GetFunctionConfiguration', 'not read in full',
  ]) {
    assert.ok(record.notes.includes(evidence), evidence);
  }
});

test('Contractor verification status gate: data.mjs REPLACE planned from the security hardening applied bytes, keeping its SQL 53 hold; production run 40945542902 applied it', async () => {
  const MEMBER = 'data.mjs';
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, CONTRACTOR_GATE_REL), 'utf8'));
  // The bytes production run 40945542902 applied; main has since moved on to the public partner codes.
  const accepted = CONTRACTOR_GATE_BYTES;
  // The planning manifest keeps the pre-apply state.
  assert.equal(manifest.workstream_id, 'contractor-verification-gate');
  assert.equal(manifest.deploy_authorized, false);
  assert.match(manifest.authorization, /^Pending owner review/);
  assert.match(manifest.notes, /40907296471/);
  assert.match(manifest.notes, /aws_is_cross_tenant_reader/);
  assert.deepEqual(manifest.members, { [MEMBER]: { live_sha256: DATA_GATES_APPLIED, accepted_sha256: accepted, operation: 'replace', previous_manifest: SECURITY_HARDENING_APPLIED_REL } });
  assert.equal(JSON.parse(fs.readFileSync(path.join(ROOT, SECURITY_HARDENING_APPLIED_REL), 'utf8')).members[MEMBER].accepted_sha256, DATA_GATES_APPLIED);
  assert.ok(PLAN.notes.includes(`Contractor verification status gate (2026-10-29): REPLACE data.mjs ${DATA_GATES_APPLIED.slice(0, 8)} -> ${accepted.slice(0, 8)}`));
  // Applied 2026-10-29; the row has since moved on to the public partner codes REPLACE, which starts
  // from these applied bytes and was applied 2026-10-29 (production run 40963109952), and on again to the
  // auth.email() verified email only REPLACE (finding 17) from the public partner codes' applied bytes,
  // applied 2026-10-31 (production run 41234874570).
  const row = PLAN_PRE_SQL177.members[MEMBER]; // (as it stood before the SQL 177 bank numbers API plan)
  // The login MFA REPLACE (2026-11-06, planning only) then moved the row on from the auth.email() applied bytes.
  assert.deepEqual(row, dataRowNow());
  assert.equal(JSON.parse(fs.readFileSync(path.join(ROOT, PUBLIC_PARTNER_CODES_REL), 'utf8')).members[MEMBER].previous_manifest, CONTRACTOR_GATE_APPLIED_REL);
  assert.equal(resolvePlannedMember(MEMBER, { root: ROOT, plan: PLAN }).ok, true);
  const inspect = { ...ENV, CHECKSOPS_PRODUCTION_DEPLOY_MODE: 'inspect', CHECKSOPS_PRODUCTION_OVERLAY_MEMBER: MEMBER };
  // Before the apply, the planned row took the security hardening applied bytes as READY.
  // (Replayed with main's bytes accepted, as other replays are: the guard accepts only main's bytes.)
  const before = structuredClone(PLAN);
  before.members[MEMBER] = { ...row, accepted_sha256: sha(`aws/functions/api/${MEMBER}`), expected_live_sha256: DATA_GATES_APPLIED, manifest: CONTRACTOR_GATE_REL };
  const ready = await run(inspect, { root: ROOT, plan: before, inspectLive: liveFor(MEMBER, { plan: before }) });
  assert.equal(ready.state, 'READY');
  assert.equal(ready.mutation, false);
  // Production has moved on from these applied bytes, so they are no longer an accepted live state.
  // The row has since moved on and that REPLACE was applied too (production run 41234874570), then the login MFA
  // bytes (overlay run 42284228921), the incoming transfers bytes (production run 42323230515) and the shared check
  // source sends bytes (production run 43353745389): main's bytes are done.
  // (Since the SQL 177 bank numbers API plan, 2026-12-04, planning only, those live bytes are its starting point: READY on
  // today's plan, and main's bytes ALREADY_ACCEPTED.)
  const now = await run(inspect, { root: ROOT, inspectLive: liveFor(MEMBER) });
  assert.equal(now.state, 'READY');
  assert.equal(PLAN.members[MEMBER].expected_live_sha256, sql177Main(MEMBER));
  assert.equal((await run(inspect, { root: ROOT, inspectLive: liveFor(MEMBER, { sha256: sha(`aws/functions/api/${MEMBER}`) }) })).state, 'ALREADY_ACCEPTED');
  assert.equal(now.mutation, false);
  for (const other of [DATA_GATES_APPLIED, accepted, 'c'.repeat(64)]) {
    await assert.rejects(
      run(inspect, { root: ROOT, inspectLive: liveFor(MEMBER, { sha256: other }) }),
      (error) => error.code === CODES.SOURCE_RECONCILIATION_REQUIRED,
      other,
    );
  }
  // The applied bytes gate contractor_verification_status on the caller's own profile or a cross-tenant reader.
  const data = fs.readFileSync(path.join(API, MEMBER), 'utf8');
  assert.match(data, /contractor_verification_status: \{ contractor: 'p_contractor_id' \}/);
  assert.match(data, /public\.aws_is_cross_tenant_reader\(\)/);
});

test('Contractor verification status gate 2026-10-29: data.mjs applied on its own phrase, recorded in an applied manifest', () => {
  const MEMBER = 'data.mjs';
  const applied = JSON.parse(fs.readFileSync(path.join(ROOT, CONTRACTOR_GATE_APPLIED_REL), 'utf8'));
  const accepted = CONTRACTOR_GATE_BYTES;
  assert.equal(applied.workstream_id, 'contractor-verification-gate-applied');
  assert.equal(applied.deploy_authorized, false);
  assert.match(applied.authorization, /^Record only/);
  assert.equal(applied.live_lambda, 'checksops-production-prep-api');
  assert.deepEqual(applied.members, { [MEMBER]: { live_sha256: accepted, accepted_sha256: accepted, operation: 'replace', previous_manifest: CONTRACTOR_GATE_REL } });
  assert.equal(JSON.parse(fs.readFileSync(path.join(ROOT, CONTRACTOR_GATE_REL), 'utf8')).members[MEMBER].accepted_sha256, accepted);
  assert.ok(applied.notes.includes('"DEPLOY data.mjs TO PRODUCTION"'));
  assert.ok(applied.notes.includes(`data.mjs ${DATA_GATES_APPLIED.slice(0, 8)} -> ${accepted.slice(0, 8)}`));
  // Staging inspect and apply, both production inspects, the refused first apply and the apply.
  for (const runId of ['40944351419', '40944529734', '40944701948', '40944961619', '40945360271', '40945542902']) {
    assert.match(applied.notes, new RegExp(`run ${runId}`), runId);
  }
  for (const runId of ['40944529734', '40945360271', '40945542902', '40944961619']) {
    assert.match(PLAN.notes, new RegExp(runId), runId);
  }
  for (const evidence of [
    '5d27a10b5d1c23bba68b0dc91804b08a36665c69', 'main moved or approved commit does not match workflow SHA',
    // The pre-apply inspect and the verify.
    'okmC+E2goawrpRO3xMHr15xmQMfJXxP2Iwk9UVjuykg=', '40cfe898-d1fc-424c-b9fb-6ac7956d9eb4',
    'US0hDuVJBs39Mi4StyrmiVQQyY7BTaUISEQL8h2t5qc=', 'ea23b00d-4d47-4432-a159-876e34cde47c',
  ]) {
    assert.ok(applied.notes.includes(evidence), evidence);
  }
  assert.ok(PLAN.notes.includes('Applied 2026-10-29 (production-contractor-verification-gate-applied-manifest-2026-10-29.json): data.mjs e2415f90'));
  assert.ok(PLAN.notes.includes('US0hDuVJBs39Mi4StyrmiVQQyY7BTaUISEQL8h2t5qc=, RevisionId ea23b00d-4d47-4432-a159-876e34cde47c'));
});

test('Public partner codes (finding 9): data.mjs REPLACE from the contractor gate applied bytes, SQL 53 still first; production run 40963109952 applied it', async () => {
  const MEMBER = 'data.mjs';
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, PUBLIC_PARTNER_CODES_REL), 'utf8'));
  // The bytes production run 40963109952 applied; main has since moved on to the auth.email() REPLACE.
  const accepted = PUBLIC_PARTNER_CODES_BYTES;
  assert.equal(manifest.workstream_id, 'public-partner-codes');
  assert.equal(manifest.deploy_authorized, false);
  assert.match(manifest.authorization, /^Pending owner review/);
  assert.match(manifest.notes, /40945542902/);
  assert.match(manifest.notes, /aws_connect_partner_by_code\) is unchanged/);
  assert.deepEqual(manifest.members, { [MEMBER]: { live_sha256: CONTRACTOR_GATE_BYTES, accepted_sha256: accepted, operation: 'replace', previous_manifest: CONTRACTOR_GATE_APPLIED_REL } });
  assert.equal(JSON.parse(fs.readFileSync(path.join(ROOT, CONTRACTOR_GATE_APPLIED_REL), 'utf8')).members[MEMBER].accepted_sha256, CONTRACTOR_GATE_BYTES);
  // Applied 2026-10-29: the row recorded the applied bytes live. It then planned the auth.email() verified
  // email only REPLACE (finding 17) from them, applied 2026-10-31 (production run 41234874570).
  // The login MFA REPLACE (2026-11-06, planning only) then moved the row on from the auth.email() applied bytes.
  assert.deepEqual(PLAN_PRE_SQL177.members[MEMBER], dataRowNow());
  assert.equal(JSON.parse(fs.readFileSync(path.join(ROOT, AUTH_EMAIL_VERIFIED_REL), 'utf8')).members[MEMBER].live_sha256, accepted);
  assert.ok(PLAN.notes.includes(`Public partner codes (2026-10-29, finding 9): REPLACE data.mjs ${CONTRACTOR_GATE_BYTES.slice(0, 8)} -> ${accepted.slice(0, 8)}`));
  assert.equal(resolvePlannedMember(MEMBER, { root: ROOT, plan: PLAN }).ok, true);
  const inspect = { ...ENV, CHECKSOPS_PRODUCTION_DEPLOY_MODE: 'inspect', CHECKSOPS_PRODUCTION_OVERLAY_MEMBER: MEMBER };
  // Before the apply, the planned row took the contractor gate's applied bytes as READY.
  const before = structuredClone(PLAN);
  before.members[MEMBER] = { ...PLAN.members[MEMBER], expected_live_sha256: CONTRACTOR_GATE_BYTES, manifest: PUBLIC_PARTNER_CODES_REL };
  const ready = await run(inspect, { root: ROOT, plan: before, inspectLive: liveFor(MEMBER, { plan: before }) });
  assert.equal(ready.state, 'READY');
  assert.equal(ready.mutation, false);
  // The auth.email() REPLACE planned from these bytes was applied 2026-10-31 (production run 41234874570); those
  // applied bytes were the login MFA REPLACE's pre-state, and the incoming transfers apply (production run
  // 42323230515) and the shared check source sends apply (production run 43353745389) have since put main's bytes live: done.
  // (Since the SQL 177 bank numbers API plan, 2026-12-04, planning only, those live bytes are its starting point: READY on
  // today's plan, and main's bytes ALREADY_ACCEPTED.)
  const done = await run(inspect, { root: ROOT, inspectLive: liveFor(MEMBER) });
  assert.equal(done.state, 'READY');
  assert.equal(PLAN.members[MEMBER].expected_live_sha256, sql177Main(MEMBER));
  assert.equal((await run(inspect, { root: ROOT, inspectLive: liveFor(MEMBER, { sha256: sha(`aws/functions/api/${MEMBER}`) }) })).state, 'ALREADY_ACCEPTED');
  for (const other of [CONTRACTOR_GATE_BYTES, 'c'.repeat(64)]) {
    await assert.rejects(
      run(inspect, { root: ROOT, inspectLive: liveFor(MEMBER, { sha256: other }) }),
      (error) => error.code === CODES.SOURCE_RECONCILIATION_REQUIRED,
      other,
    );
  }
  // Main's bytes still keep partner codes off the public tenant list, signed in or not.
  const data = fs.readFileSync(path.join(API, MEMBER), 'utf8');
  assert.match(data, /tenants_public: Object\.freeze\(\['partner_code'\]\)/);
  assert.match(data, /const columnDeny = denySecretColumnQuery\('tenants_public', parseSelect\(body\.select\), body\.filters, body\.order\);/);
});

test('Public partner codes 2026-10-29: data.mjs applied on its own phrase, recorded in an applied manifest', () => {
  const MEMBER = 'data.mjs';
  const applied = JSON.parse(fs.readFileSync(path.join(ROOT, PUBLIC_PARTNER_CODES_APPLIED_REL), 'utf8'));
  const accepted = PUBLIC_PARTNER_CODES_BYTES;
  assert.equal(applied.workstream_id, 'public-partner-codes-applied');
  assert.equal(applied.deploy_authorized, false);
  assert.match(applied.authorization, /^Record only/);
  assert.equal(applied.live_lambda, 'checksops-production-prep-api');
  assert.deepEqual(applied.members, { [MEMBER]: { live_sha256: accepted, accepted_sha256: accepted, operation: 'replace', previous_manifest: PUBLIC_PARTNER_CODES_REL } });
  assert.equal(JSON.parse(fs.readFileSync(path.join(ROOT, PUBLIC_PARTNER_CODES_REL), 'utf8')).members[MEMBER].accepted_sha256, accepted);
  assert.ok(applied.notes.includes('"DEPLOY data.mjs TO PRODUCTION"'));
  assert.ok(applied.notes.includes(`data.mjs ${CONTRACTOR_GATE_BYTES.slice(0, 8)} -> ${accepted.slice(0, 8)}`));
  // Staging inspect and apply, the production inspect and the apply.
  for (const runId of ['40962722955', '40962845158', '40962982248', '40963109952']) {
    assert.match(applied.notes, new RegExp(`run ${runId}`), runId);
  }
  for (const runId of ['40962845158', '40962982248', '40963109952']) {
    assert.match(PLAN.notes, new RegExp(runId), runId);
  }
  for (const evidence of [
    'd2a20b9cefcb1743a83029a669d9dbf25cc31991', 'secret_column_denied',
    // The pre-apply inspect and the verify.
    'US0hDuVJBs39Mi4StyrmiVQQyY7BTaUISEQL8h2t5qc=', 'ea23b00d-4d47-4432-a159-876e34cde47c',
    'W+UPxMWbyAS0tFNdlBQxKBcGBM7juAS8W3VN0og3oRA=', '9fa0f26f-4edd-4302-bfef-742331676253',
  ]) {
    assert.ok(applied.notes.includes(evidence), evidence);
  }
  assert.ok(PLAN.notes.includes('Applied 2026-10-29 (production-public-partner-codes-applied-manifest-2026-10-29.json): data.mjs c652e317'));
  assert.ok(PLAN.notes.includes('W+UPxMWbyAS0tFNdlBQxKBcGBM7juAS8W3VN0og3oRA=, RevisionId 9fa0f26f-4edd-4302-bfef-742331676253'));
});

test('auth.email() verified email only (finding 17): data.mjs REPLACE from the public partner codes applied bytes, SQL 53 still first, applied 2026-10-31 (production run 41234874570, revision 91745cda)', async () => {
  const MEMBER = 'data.mjs';
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, AUTH_EMAIL_VERIFIED_REL), 'utf8'));
  // The bytes this REPLACE accepted and production run 41234874570 applied; main has since moved on (login MFA).
  const accepted = AUTH_EMAIL_VERIFIED_BYTES;
  assert.notEqual(accepted, sha(`aws/functions/api/${MEMBER}`));
  assert.equal(manifest.workstream_id, 'auth-email-verified');
  assert.equal(manifest.deploy_authorized, false);
  assert.match(manifest.authorization, /^Pending owner review/);
  assert.equal(manifest.live_lambda, 'checksops-production-prep-api');
  assert.match(manifest.notes, /40963109952/);
  assert.match(manifest.notes, /No SQL\./);
  assert.deepEqual(manifest.members, { [MEMBER]: { live_sha256: PUBLIC_PARTNER_CODES_BYTES, accepted_sha256: accepted, operation: 'replace', previous_manifest: PUBLIC_PARTNER_CODES_APPLIED_REL } });
  assert.equal(JSON.parse(fs.readFileSync(path.join(ROOT, PUBLIC_PARTNER_CODES_APPLIED_REL), 'utf8')).members[MEMBER].accepted_sha256, PUBLIC_PARTNER_CODES_BYTES);
  assert.notEqual(accepted, PUBLIC_PARTNER_CODES_BYTES);
  // Applied 2026-10-31 (production run 41234874570): the row recorded the applied bytes live and named the
  // applied record; the planning manifest keeps the pre-apply state. The login MFA REPLACE (2026-11-06, planning
  // only) has since moved the row on from these applied bytes.
  assert.deepEqual(PLAN_PRE_SQL177.members[MEMBER], dataRowNow());
  assert.equal(JSON.parse(fs.readFileSync(path.join(ROOT, LOGIN_MFA_REL), 'utf8')).members[MEMBER].previous_manifest, AUTH_EMAIL_VERIFIED_APPLIED_REL);
  assert.ok(PLAN.notes.includes(`auth.email() verified email only (2026-10-31, finding 17; planning only, not authorized): REPLACE data.mjs ${PUBLIC_PARTNER_CODES_BYTES.slice(0, 8)} -> ${accepted.slice(0, 8)}`));
  assert.ok(PLAN.notes.includes(`Applied 2026-10-31 (production-auth-email-verified-applied-manifest-2026-10-31.json, recorded 2026-11-02): data.mjs ${PUBLIC_PARTNER_CODES_BYTES.slice(0, 8)} -> ${accepted.slice(0, 8)}`));
  assert.ok(PLAN.notes.includes('RevisionId 91745cda-2b27-4ff4-9655-1f5754d00e7a'));
  assert.ok(PLAN.do_not_overlay.every((name) => name !== MEMBER));
  assert.equal(resolvePlannedMember(MEMBER, { root: ROOT, plan: PLAN }).ok, true);
  const record = JSON.parse(fs.readFileSync(path.join(ROOT, AUTH_EMAIL_VERIFIED_APPLIED_REL), 'utf8'));
  assert.equal(record.workstream_id, 'auth-email-verified-applied');
  assert.equal(record.deploy_authorized, false);
  assert.match(record.authorization, /^Record only/);
  assert.deepEqual(record.members, { [MEMBER]: { live_sha256: accepted, accepted_sha256: accepted, operation: 'replace', previous_manifest: AUTH_EMAIL_VERIFIED_REL } });
  for (const evidence of ['"DEPLOY data.mjs TO PRODUCTION"', '41233117705', '41233363981', '41233507938', '41234724020', '41234874570', '41461531605',
    '+X7Idizd5DT2QbQJAzC3oi8l52es021M3z/zh5R5Wuc=', '91745cda-2b27-4ff4-9655-1f5754d00e7a', '112742af-91d9-4595-9c9b-cc39e0b0a71c', '7d845915e89c6ea21b98a0ed720c93a871b974aa', 'No SQL change']) {
    assert.ok(record.notes.includes(evidence), evidence);
  }
  const inspect = { ...ENV, CHECKSOPS_PRODUCTION_DEPLOY_MODE: 'inspect', CHECKSOPS_PRODUCTION_OVERLAY_MEMBER: MEMBER };
  // Before the apply (inspect run 41234724020), the planned row took the public partner codes' applied bytes as READY.
  const before = structuredClone(PLAN);
  before.members[MEMBER] = { ...PLAN.members[MEMBER], expected_live_sha256: PUBLIC_PARTNER_CODES_BYTES, manifest: AUTH_EMAIL_VERIFIED_REL };
  const ready = await run(inspect, { root: ROOT, plan: before, inspectLive: liveFor(MEMBER, { plan: before }) });
  assert.equal(ready.state, 'READY');
  assert.equal(ready.mutation, false);
  // The applied bytes were done (re-inspect run 41461531605) and were the login MFA REPLACE's pre-state; overlay run
  // 42284228921 then put the login MFA bytes live, the incoming transfers REPLACE's pre-state, and production run
  // 42323230515 applied that REPLACE, and production run 43353745389 the shared check source sends REPLACE: main's
  // bytes are done. These applied bytes, the login MFA bytes, the incoming transfers bytes and the pre-apply bytes are
  // no longer an accepted live state.
  const done = await run(inspect, { root: ROOT, inspectLive: liveFor(MEMBER, { sha256: sha(`aws/functions/api/${MEMBER}`) }) });
  assert.equal(done.state, 'ALREADY_ACCEPTED');
  for (const other of [accepted, LOGIN_MFA_DATA_BYTES, INCOMING_TRANSFERS_DATA_BYTES, PUBLIC_PARTNER_CODES_BYTES, CONTRACTOR_GATE_BYTES, 'c'.repeat(64)]) {
    await assert.rejects(
      run(inspect, { root: ROOT, inspectLive: liveFor(MEMBER, { sha256: other }) }),
      (error) => error.code === CODES.SOURCE_RECONCILIATION_REQUIRED,
      other,
    );
  }
  // The planned bytes set auth.email() from the mapping, or a verified Cognito email, never a raw token email.
  const data = fs.readFileSync(path.join(API, MEMBER), 'utf8');
  assert.match(data, /\[APP_USER_EMAIL_GUC, appUserEmailForGuc\(mapping, claimsResult\.claims\)\]/);
  assert.doesNotMatch(data, /mapping\.email \|\| claimsResult\.claims\.email/);
});

test('Billing apply-event staging only (finding 6): tenant-billing-handlers.mjs REPLACE from the tenant lifecycle applied bytes, SQL 102 still first, applied 2026-10-30', async () => {
  const MEMBER = 'tenant-billing-handlers.mjs';
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, APPLY_EVENT_STAGING_ONLY_REL), 'utf8'));
  // The bytes the finding 6 apply put live (its record); main has since moved on to the money-write flag.
  const accepted = JSON.parse(fs.readFileSync(path.join(ROOT, APPLY_EVENT_STAGING_ONLY_APPLIED_REL), 'utf8')).members[MEMBER].accepted_sha256;
  assert.notEqual(accepted, sha(`aws/functions/api/${MEMBER}`));
  const PREVIOUS = 'aws/tests/fixtures/production-tenant-lifecycle-applied-manifest-2026-10-27.json';
  const SQL102 = 'aws/workflows/sql/102_platform_owner_tenant_profile.sql';
  // The planning manifest keeps the pre-apply state.
  assert.equal(manifest.workstream_id, 'billing-apply-event-staging-only');
  assert.equal(manifest.deploy_authorized, false);
  assert.match(manifest.authorization, /^Pending owner review/);
  assert.match(manifest.notes, /apply_event_staging_only/);
  assert.deepEqual(manifest.members, { [MEMBER]: { live_sha256: TENANT_LIFECYCLE_APPLIED_BYTES, accepted_sha256: accepted, operation: 'replace', previous_manifest: PREVIOUS } });
  assert.equal(JSON.parse(fs.readFileSync(path.join(ROOT, PREVIOUS), 'utf8')).members[MEMBER].accepted_sha256, TENANT_LIFECYCLE_APPLIED_BYTES);
  assert.ok(PLAN.notes.includes(`Billing apply-event staging only (2026-10-30, finding 6): REPLACE ${MEMBER} ${TENANT_LIFECYCLE_APPLIED_BYTES.slice(0, 8)} -> ${accepted.slice(0, 8)}`));
  // Applied 2026-10-30 (production run 40992697854): the record names the runs and the verified state.
  const applied = JSON.parse(fs.readFileSync(path.join(ROOT, APPLY_EVENT_STAGING_ONLY_APPLIED_REL), 'utf8'));
  assert.equal(applied.workstream_id, 'billing-apply-event-staging-only-applied');
  assert.equal(applied.deploy_authorized, false);
  assert.match(applied.authorization, /^Record only/);
  for (const evidence of ['run 40992084024', 'run 40992446437', 'run 40992576344', 'run 40992697854', 'DEPLOY tenant-billing-handlers.mjs TO PRODUCTION', 'VERIFIED', '57Uu/6j0DMVfX2C1R0zNFlRdmIuKuKklHIxZN/R/QVc=', '804f02eb-d2a8-4601-afbb-ad11b6a00a10', 'Not verified']) {
    assert.ok(applied.notes.includes(evidence), evidence);
  }
  assert.deepEqual(applied.members, { [MEMBER]: { live_sha256: accepted, accepted_sha256: accepted, operation: 'replace', previous_manifest: APPLY_EVENT_STAGING_ONLY_REL } });
  // The row then moved on to the money-write flag REPLACE (finding 14 step 1), which starts from these bytes.
  assertMovedToMoneyWrite(MEMBER, { live: accepted, previous: APPLY_EVENT_STAGING_ONLY_APPLIED_REL });
  assert.equal(PLAN_PRE_VENDOR_API.members[MEMBER].sql_before, laterPlan(MEMBER)?.sql ?? SQL102);
  assert.ok(PLAN.notes.includes('Billing apply-event staging only applied 2026-10-30 (production run 40992697854'));
  assert.equal(resolvePlannedMember(MEMBER, { root: ROOT, plan: PLAN }).ok, true);
  const inspect = { ...ENV, CHECKSOPS_PRODUCTION_DEPLOY_MODE: 'inspect', CHECKSOPS_PRODUCTION_OVERLAY_MEMBER: MEMBER };
  // Before the apply, the planned row read READY on the bytes production held.
  const before = structuredClone(PLAN);
  before.members[MEMBER] = { ...before.members[MEMBER], expected_live_sha256: TENANT_LIFECYCLE_APPLIED_BYTES, manifest: APPLY_EVENT_STAGING_ONLY_REL };
  const ready = await run(inspect, { root: ROOT, plan: before, inspectLive: liveFor(MEMBER, { plan: before, sha256: TENANT_LIFECYCLE_APPLIED_BYTES }) });
  assert.equal(ready.state, 'READY');
  assert.equal(ready.mutation, false);
  // The applied bytes are now the money-write flag REPLACE's starting point: READY, not done. (Replayed on the row as
  // that REPLACE planned it: the Starter Package plan, 2026-11-10, has since moved it on from the bytes the fourth
  // production rebuild put live.)
  const moneyWrite = structuredClone(PLAN);
  moneyWrite.members[MEMBER] = { ...moneyWrite.members[MEMBER], expected_live_sha256: accepted, manifest: MONEY_WRITE_FLAG_REL, sql_before: SQL102 };
  const done = await run(inspect, { root: ROOT, plan: moneyWrite, inspectLive: liveFor(MEMBER, { plan: moneyWrite, sha256: accepted }) });
  assert.equal(done.state, 'READY');
  assert.equal(done.mutation, false);
  // The pre-apply bytes are no longer an accepted live state.
  for (const other of [TENANT_LIFECYCLE_APPLIED_BYTES, 'c'.repeat(64)]) {
    await assert.rejects(
      run(inspect, { root: ROOT, inspectLive: liveFor(MEMBER, { sha256: other }) }),
      (error) => error.code === CODES.SOURCE_RECONCILIATION_REQUIRED,
      other,
    );
  }
  assert.match(fs.readFileSync(path.join(API, MEMBER), 'utf8'), /error: 'apply_event_staging_only'/);
});

test('TOTP shared rate limit (finding 7): auth-financial-totp.mjs REPLACE from the bytes inspect run 40990003881 found live, applied 2026-10-30', async () => {
  const MEMBER = 'auth-financial-totp.mjs';
  const REL = 'aws/tests/fixtures/production-totp-shared-rate-limit-manifest-2026-10-30.json';
  const APPLIED_REL = 'aws/tests/fixtures/production-totp-shared-rate-limit-applied-manifest-2026-10-30.json';
  const PREVIOUS = 'aws/tests/fixtures/production-release-lock-pin-manifest-2026-10-17.json';
  // The release-2026-10-17 bytes, which read-only production overlay inspect run 40990003881 reported
  // live (ALREADY_ACCEPTED); the row had still expected c625e8c2.
  const LIVE = 'ccfe06bb1164212ba6fb0d2b6f42eed282f5d1bc59a0c075a267a6afecd5b393';
  const STALE = 'c625e8c2b0efa5a5093c983bcd89f3660f017e22d8143bd6a2b4d88df9ab4c4d';
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, REL), 'utf8'));
  // The bytes this change planned and applied (main's bytes at #1422). Main has since moved on: the SQL 132
  // lockout REPLACE (below) starts from these bytes, which the committed row now expects live.
  const accepted = 'db939888c6c0d237ee805ed3cd6924e2a8bef199ee76afa8fac2a8bd96687b91';
  assert.equal(LOCKOUT_MANIFEST.members[MEMBER].live_sha256, accepted);
  assert.equal(LOCKOUT_MANIFEST.members[MEMBER].previous_manifest, APPLIED_REL);
  // The planning manifest keeps the pre-apply state.
  assert.equal(manifest.workstream_id, 'totp-shared-rate-limit');
  assert.equal(manifest.deploy_authorized, false);
  assert.match(manifest.authorization, /^Pending owner review/);
  assert.match(manifest.notes, /run 40990003881/);
  assert.match(manifest.notes, /T2y60mG7PWGRUltrOxHuDNeyh56059o1\/xc2ERFj\+gc=/);
  assert.deepEqual(manifest.members, { [MEMBER]: { live_sha256: LIVE, accepted_sha256: accepted, operation: 'replace', previous_manifest: PREVIOUS } });
  const previous = JSON.parse(fs.readFileSync(path.join(ROOT, PREVIOUS), 'utf8')).members[MEMBER];
  assert.equal(previous.accepted_sha256, LIVE);
  assert.equal(previous.live_sha256, STALE);
  assert.ok(PLAN.notes.includes(`TOTP shared rate limit (2026-10-30, finding 7): REPLACE ${MEMBER} ${LIVE.slice(0, 8)} -> ${accepted.slice(0, 8)}`));
  // Applied 2026-10-30 (production run 40992441506): the record names the run and the verified state.
  const applied = JSON.parse(fs.readFileSync(path.join(ROOT, APPLIED_REL), 'utf8'));
  assert.equal(applied.workstream_id, 'totp-shared-rate-limit-applied');
  assert.equal(applied.deploy_authorized, false);
  assert.match(applied.authorization, /^Record only/);
  for (const evidence of ['run 40992081009', 'run 40992267013', 'run 40992293311', 'run 40992441506', 'DEPLOY auth-financial-totp.mjs TO PRODUCTION', 'VERIFIED', 'AIwLrEimESQenf3Su3uCVRuLDy1NVpoo/fxqvzChVx0=', '17808565-859e-46d2-bad5-51d89a3bb5ed', 'Not verified']) {
    assert.ok(applied.notes.includes(evidence), evidence);
  }
  assert.deepEqual(applied.members, { [MEMBER]: { live_sha256: accepted, accepted_sha256: accepted, operation: 'replace', previous_manifest: REL } });
  // The SQL 132 lockout REPLACE started from these applied bytes and was applied 2026-10-31 (production run
  // 41190246725): the committed row expects the lockout bytes live and names the lockout applied record.
  const LOCKOUT_ACCEPTED = '3edfea2a0328eda03466cad4c13c1075aa2a020c4164eee0564ade2dee06319b';
  // The row then followed the finding 8 REPLACE (first enrollment needs an email code, its own test), which
  // started from the lockout bytes; the fourth production rebuild put the finding 8 bytes live, and the row now
  // follows the login MFA REPLACE (2026-11-06, planning only) from them. Main has moved on.
  assert.equal(ENROLL_EMAIL_MANIFEST.members[MEMBER].live_sha256, LOCKOUT_ACCEPTED);
  // (As it stood before the SQL 177 bank numbers API plan, 2026-12-04, planning only, which moved the row on again.)
  assert.equal(PLAN_PRE_SQL177.members[MEMBER].expected_live_sha256, FINDING8_BYTES);
  assert.equal(PLAN_PRE_SQL177.members[MEMBER].manifest, LOGIN_MFA_REL);
  assert.ok(PLAN.notes.includes('TOTP shared rate limit applied 2026-10-30 (production run 40992441506'));
  assert.equal(resolvePlannedMember(MEMBER, { root: ROOT, plan: PLAN }).ok, true);
  const inspect = { ...ENV, CHECKSOPS_PRODUCTION_DEPLOY_MODE: 'inspect', CHECKSOPS_PRODUCTION_OVERLAY_MEMBER: MEMBER };
  // Before the apply, the planned row read READY on the bytes production held.
  const before = structuredClone(PLAN);
  before.members[MEMBER] = { ...before.members[MEMBER], expected_live_sha256: LIVE, manifest: REL };
  const ready = await run(inspect, { root: ROOT, plan: before, inspectLive: liveFor(MEMBER, { plan: before, sha256: LIVE }) });
  assert.equal(ready.state, 'READY');
  assert.equal(ready.mutation, false);
  // The lockout bytes live: the committed row is READY for the finding 8 REPLACE that starts from them.
  const done = await run(inspect, { root: ROOT, inspectLive: liveFor(MEMBER) });
  assert.equal(done.state, 'READY');
  assert.equal(done.mutation, false);
  // Neither these applied bytes (the lockout pre-state), the pre-apply bytes nor the stale expectation is an
  // accepted live state any more.
  for (const other of [accepted, LIVE, STALE, 'c'.repeat(64)]) {
    await assert.rejects(
      run(inspect, { root: ROOT, inspectLive: liveFor(MEMBER, { sha256: other }) }),
      (error) => error.code === CODES.SOURCE_RECONCILIATION_REQUIRED,
      other,
    );
  }
  assert.match(fs.readFileSync(path.join(API, MEMBER), 'utf8'), /export const TOTP_CODE_CHECK_RATE_ACTION = 'code_check';/);
});

test('Check Alt deposit account change step-up (finding 13): checkalt-register.mjs REPLACE from the live 8f06c079 bytes, SQL 81 still first, applied 2026-10-30', async () => {
  const MEMBER = 'providers/production/checkalt-register.mjs';
  const REL = 'aws/tests/fixtures/production-checkalt-account-change-stepup-manifest-2026-10-30.json';
  const APPLIED_REL = 'aws/tests/fixtures/production-checkalt-account-change-stepup-applied-manifest-2026-10-30.json';
  const PREVIOUS = 'aws/tests/fixtures/production-checkalt-onboarding-manifest-2026-10-15.json';
  // The 2026-10-15 onboarding re-pin bytes, which read-only production overlay inspect run 41045502925
  // (2026-10-30) found live; the row had expected 2264e34c.
  const LIVE = '8f06c079293a5e495043e87ad0d5aa6c01aa3fda182957efb745efa3c855f870';
  // The bytes the Check Alt production onboarding ADD applied (live reconciliation inspect run 39179890402),
  // no longer live.
  const STALE = '2264e34cc1d824d5f1c3a89c822a489bb35f90fc85b0ed90f68ebdbd1117b501';
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, REL), 'utf8'));
  // The bytes this change planned and applied (main's bytes at #1430). Main has since moved on: the SQL 132
  // lockout REPLACE (below) starts from these bytes, which the committed row now expects live.
  const accepted = 'd011e50b788cd019e5072d2258c5f7b4e4476e1d7d31f781d13f1f4c538e45fa';
  assert.equal(LOCKOUT_MANIFEST.members[MEMBER].live_sha256, accepted);
  assert.equal(LOCKOUT_MANIFEST.members[MEMBER].previous_manifest, APPLIED_REL);
  // The planning manifest keeps the pre-apply state.
  assert.equal(manifest.workstream_id, 'checkalt-account-change-stepup');
  assert.equal(manifest.deploy_authorized, false);
  assert.match(manifest.authorization, /^Pending owner review/);
  assert.match(manifest.notes, /finding 13/);
  assert.match(manifest.notes, /inspect run 39179890402/);
  assert.match(manifest.notes, /inspect run 41045502925/);
  assert.deepEqual(manifest.members, { [MEMBER]: { live_sha256: LIVE, accepted_sha256: accepted, operation: 'replace', previous_manifest: PREVIOUS } });
  const previous = JSON.parse(fs.readFileSync(path.join(ROOT, PREVIOUS), 'utf8')).members[MEMBER];
  assert.equal(previous.live_sha256, STALE);
  assert.equal(previous.accepted_sha256, LIVE);
  // Applied 2026-10-30 (production run 41047251544): the record names the runs and the verified state.
  const applied = JSON.parse(fs.readFileSync(path.join(ROOT, APPLIED_REL), 'utf8'));
  assert.equal(applied.workstream_id, 'checkalt-account-change-stepup-applied');
  assert.equal(applied.deploy_authorized, false);
  assert.match(applied.authorization, /^Record only/);
  for (const evidence of ['run 41045374167', 'run 41045492490', 'run 41045502925', 'run 41046629319', 'run 41047251544', 'DEPLOY providers/production/checkalt-register.mjs TO PRODUCTION', 'VERIFIED', 'tv4MPH9krg8AAQSJGNSP/j4aWyUfEQn4pZ6SCwr/QXI=', '71a89043-17b0-4ff7-bf76-31f518429e20', 'Not verified']) {
    assert.ok(applied.notes.includes(evidence), evidence);
  }
  assert.deepEqual(applied.members, { [MEMBER]: { live_sha256: accepted, accepted_sha256: accepted, operation: 'replace', previous_manifest: REL } });
  // The SQL 132 lockout REPLACE started from these applied bytes and was applied 2026-10-31 (production run
  // 41156679208): the committed row expects the lockout bytes live and names the lockout applied record.
  const LOCKOUT_ACCEPTED = 'bea07991f94e02e6de7ce1f724cef7d7833989ebe5e960b7025c0fbb4d97ee12';
  assert.equal(PLAN.members[MEMBER].expected_live_sha256, LOCKOUT_ACCEPTED);
  assert.equal(PLAN.members[MEMBER].manifest, LOCKOUT_APPLIED_REL);
  assert.ok(PLAN.notes.includes('Check Alt deposit account change step-up applied 2026-10-30 (production run 41047251544'));
  // The planning note recorded the stale expectation; the correction note names the inspect that found 8f06c079.
  assert.ok(PLAN.notes.includes(`Check Alt deposit account change step-up (2026-10-30, finding 13): REPLACE ${MEMBER} ${STALE.slice(0, 8)} -> ${accepted.slice(0, 8)}`));
  assert.ok(PLAN.notes.includes(`inspect run 41045502925 (main b809a69) refused with SOURCE_RECONCILIATION_REQUIRED, live ${MEMBER} ${LIVE.slice(0, 8)}`));
  assert.equal(resolvePlannedMember(MEMBER, { root: ROOT, plan: PLAN }).ok, true);
  // Every local import is a module the live package already has; none is a member planned after this one
  // with new bytes, so the member links against the live production modules on its own.
  const imports = localImports(fs.readFileSync(path.join(API, MEMBER), 'utf8'), MEMBER);
  for (const dep of ['auth-financial-totp.mjs', 'financial-totp.mjs', 'auth-totp-code.mjs', 'email.mjs', 'email-layout.mjs', 'email-branding.mjs', 'providers/production/checkalt-idempotency.mjs', 'providers/production/moov-fund-authz.mjs']) {
    assert.ok(imports.includes(dep), dep);
  }
  // (As it stood before the SQL 177 bank numbers API plan, 2026-12-04, planning only, which moved the row on again.)
  const totp = PLAN_PRE_SQL177.members['auth-financial-totp.mjs'];
  // auth-financial-totp.mjs: the SQL 132 lockout bytes went live (production run 41190246725, below); the fourth production
  // rebuild (apply run 41469896446) then put the finding 8 bytes live, the login MFA REPLACE's pre-state.
  assert.equal(ENROLL_EMAIL_MANIFEST.members['auth-financial-totp.mjs'].live_sha256, '3edfea2a0328eda03466cad4c13c1075aa2a020c4164eee0564ade2dee06319b');
  assert.equal(totp.expected_live_sha256, FINDING8_BYTES, 'auth-financial-totp.mjs: the finding 8 bytes are live (fourth production rebuild)');
  const inspect = { ...ENV, CHECKSOPS_PRODUCTION_DEPLOY_MODE: 'inspect', CHECKSOPS_PRODUCTION_OVERLAY_MEMBER: MEMBER };
  // Before the apply, the planned row read READY on the bytes production held.
  const before = structuredClone(PLAN);
  before.members[MEMBER] = { ...before.members[MEMBER], expected_live_sha256: LIVE, manifest: REL };
  const ready = await run(inspect, { root: ROOT, plan: before, inspectLive: liveFor(MEMBER, { plan: before, sha256: LIVE }) });
  assert.equal(ready.state, 'READY');
  assert.equal(ready.mutation, false);
  // The lockout bytes live: nothing is left to do for the committed row.
  const done = await run(inspect, { root: ROOT, inspectLive: liveFor(MEMBER) });
  assert.equal(done.state, 'ALREADY_ACCEPTED');
  assert.equal(done.mutation, false);
  // Neither these applied bytes (the lockout pre-state), the pre-apply bytes nor the stale expectation is an
  // accepted live state any more.
  for (const other of [accepted, LIVE, STALE, 'c'.repeat(64)]) {
    await assert.rejects(
      run(inspect, { root: ROOT, inspectLive: liveFor(MEMBER, { sha256: other }) }),
      (error) => error.code === CODES.SOURCE_RECONCILIATION_REQUIRED,
      other,
    );
  }
  // The lockout REPLACE replayed from these applied bytes (its pre-apply state, SQL 132 recorded live in the
  // replay plan) passes the order and link gates.
  const { deps, calls } = applyDeps(MEMBER);
  const replay = await run(applyEnv(MEMBER), deps);
  assert.equal(replay.mutation, false);
  assert.deepEqual(calls.receipt.owned_member_ops, { replace: [MEMBER], add: [] });
  const source = fs.readFileSync(path.join(API, MEMBER), 'utf8');
  assert.match(source, /export const CHECKALT_ACCOUNT_CHANGE_ACTION = 'checkalt\.deposit_account\.change';/);
  assert.match(source, /'account_change_code_required'/);
});

test('Financial TOTP lockout (SQL 132): auth-financial-totp.mjs and checkalt-register.mjs REPLACE from their applied bytes, SQL 132 first, applied 2026-10-31', async () => {
  const MEMBERS = {
    'auth-financial-totp.mjs': {
      // Applied 2026-10-30 (finding 7, production run 40992441506).
      live: 'db939888c6c0d237ee805ed3cd6924e2a8bef199ee76afa8fac2a8bd96687b91',
      previous: 'aws/tests/fixtures/production-totp-shared-rate-limit-applied-manifest-2026-10-30.json',
      // The bytes before that apply: no longer an accepted live state.
      stale: 'ccfe06bb1164212ba6fb0d2b6f42eed282f5d1bc59a0c075a267a6afecd5b393',
      // Waits for SQL 132 (the gate every apply below is checked against).
      sqlBefore: SQL132_FILE,
    },
    'providers/production/checkalt-register.mjs': {
      // Applied 2026-10-30 (finding 13, production run 41047251544).
      live: 'd011e50b788cd019e5072d2258c5f7b4e4476e1d7d31f781d13f1f4c538e45fa',
      previous: 'aws/tests/fixtures/production-checkalt-account-change-stepup-applied-manifest-2026-10-30.json',
      stale: '8f06c079293a5e495043e87ad0d5aa6c01aa3fda182957efb745efa3c855f870',
      // Keeps SQL 81, its recorded dependency (one sql_before per row); it tolerates SQL 132's absence and
      // is deployed after SQL 132 and after auth-financial-totp.mjs by the order of work.
      sqlBefore: 'aws/workflows/sql/81_checkalt_production_register.sql',
    },
  };
  const CALL = 'SELECT allowed, failed_attempts, retry_after_seconds FROM public.financial_totp_count_code_check($1::uuid)';
  const PRESENT = 'SELECT pg_catalog.to_regprocedure($1) IS NOT NULL AS present';
  assert.equal(LOCKOUT_MANIFEST.workstream_id, 'financial-totp-lockout');
  assert.equal(LOCKOUT_MANIFEST.deploy_authorized, false);
  assert.match(LOCKOUT_MANIFEST.authorization, /^Pending owner review/);
  assert.match(LOCKOUT_MANIFEST.notes, /SQL 132/);
  assert.match(LOCKOUT_MANIFEST.notes, /never answer 500/);
  assert.deepEqual(Object.keys(LOCKOUT_MANIFEST.members).sort(), Object.keys(MEMBERS).sort());
  // SQL 132 is recorded verified live in production (2026-10-30, the SQL 132 record change) from its retired pin:
  // the same file bytes the pin and the one-shot hashed. The gate every apply below is checked against is shown
  // on a plan copy where it is not yet recorded.
  const PIN132 = 'ops/deployment-guard/sql132-financial-totp-code-check-lockout-production-apply.json';
  const readJson = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
  const pin132 = readJson(PIN132);
  assert.equal(pin132.source_sha256, sha(SQL132_FILE));
  assert.equal(pin132.applied.migration_source_sha256, sha(SQL132_FILE));
  assert.equal(pin132.execute, false);
  assert.equal(pin132.applied.result, 'applied');
  assert.equal(pin132.applied.receipt.before_hash, pin132.expected_live_definition_sha256);
  assert.equal(pin132.applied.receipt.after_hash, pin132.intended_replacement_sha256);
  assert.equal(pin132.staging_acceptance.reference, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/41117004966');
  const prerequisite132 = PLAN.sql_prerequisites[SQL132_FILE];
  assert.equal(prerequisite132.verified_live, true);
  assert.equal(prerequisite132.pin, PIN132);
  const fromTo132 = `${pin132.expected_live_definition_sha256.slice(0, 8)}… -> ${pin132.intended_replacement_sha256.slice(0, 8)}…`;
  for (const evidence of [pin132.applied.apply_ssm_command_id, pin132.applied.one_shot_run_id, pin132.applied.workstream_id, pin132.applied.one_use_id, pin132.applied.runner, fromTo132, 'staging acceptance run 41117004966', PIN132]) {
    assert.ok(prerequisite132.evidence.includes(evidence), evidence);
  }
  const staging132 = readJson('ops/deployment-guard/staging-sql-live.json').sql[SQL132_FILE];
  assert.equal(staging132.verified_live, true);
  for (const evidence of ['run 41117004966', 'read-live run 41117375887', `receipt before ${pin132.expected_live_definition_sha256.slice(0, 8)}…`, `after ${pin132.intended_replacement_sha256.slice(0, 8)}…`]) {
    assert.ok(staging132.evidence.includes(evidence), evidence);
  }
  const sql132Pending = structuredClone(PLAN);
  sql132Pending.sql_prerequisites[SQL132_FILE] = { verified_live: false, evidence: null };
  assert.ok(PLAN.notes.includes('Financial TOTP lockout (2026-10-30, SQL 132; owner "restart SQL 131 and the lockout fix")'));
  // Applied 2026-10-31, one member per run (the applied record names each run and the verified state).
  const LOCKOUT_APPLIED = JSON.parse(fs.readFileSync(path.join(ROOT, LOCKOUT_APPLIED_REL), 'utf8'));
  assert.equal(LOCKOUT_APPLIED.workstream_id, 'financial-totp-lockout-applied');
  assert.equal(LOCKOUT_APPLIED.deploy_authorized, false);
  assert.match(LOCKOUT_APPLIED.authorization, /^Record only/);
  assert.equal(LOCKOUT_APPLIED.live_lambda, 'checksops-production-prep-api');
  const APPLIED_RUNS = {
    'providers/production/checkalt-register.mjs': ['run 41156144977', 'run 41156288333', 'run 41156370512', 'run 41156543446', 'run 41156679208', 'run 41156757476', '"DEPLOY providers/production/checkalt-register.mjs TO PRODUCTION"', 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/41156288333', 'FCH9QF9y2neoSe7FmyzMC/L/XUJbMwXhHmlxYcm1n3U=', '36ccf76b-378b-4d13-b349-b20638e9f4d2', '4015e4b6-6c4d-4840-bafc-67fe53123424', 'ALREADY_ACCEPTED'],
    // The first apply (run 41155864533) was refused by the order gate before any write.
    'auth-financial-totp.mjs': ['run 41154473153', 'run 41155379330', 'run 41155497402', 'run 41189990452', 'run 41190246725', 'run 41190321264', '"DEPLOY auth-financial-totp.mjs TO PRODUCTION"', 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/41155379330', 'xLOIV0T/QaL2Ja0ftVQkiyOgtvWY3JAzqK/zCRZZaEs=', '9299e302-7bb7-44f2-add0-dbf2c2c44171', '969702e9-ee4c-4182-a937-306ab9a7d506', '74ce06ca-eb54-4735-887d-4fa9d2a4b9bb', 'run 41155864533', 'DEPLOYMENT_COLLISION'],
  };
  assert.deepEqual(Object.keys(LOCKOUT_APPLIED.members).sort(), Object.keys(APPLIED_RUNS).sort());
  for (const evidence of ['SQL 132', 'Not verified']) assert.ok(LOCKOUT_APPLIED.notes.includes(evidence), evidence);
  for (const [MEMBER, { live, previous, stale, sqlBefore }] of Object.entries(MEMBERS)) {
    // auth-financial-totp.mjs has moved on to the finding 8 REPLACE (first enrollment needs an email code, its
    // own test), which starts from the lockout bytes applied here (production run 41190246725).
    const movedOn = MEMBER === 'auth-financial-totp.mjs';
    const accepted = movedOn ? LOCKOUT_MANIFEST.members[MEMBER].accepted_sha256 : sha(`aws/functions/api/${MEMBER}`);
    if (movedOn) assert.equal(accepted, TOTP_PRE, MEMBER);
    assert.notEqual(accepted, live, MEMBER);
    // The planning manifest keeps the pre-apply state.
    assert.deepEqual(LOCKOUT_MANIFEST.members[MEMBER], { live_sha256: live, accepted_sha256: accepted, operation: 'replace', previous_manifest: previous }, MEMBER);
    const applied = JSON.parse(fs.readFileSync(path.join(ROOT, previous), 'utf8')).members[MEMBER];
    assert.deepEqual([applied.live_sha256, applied.accepted_sha256], [live, live], `${MEMBER}: the previous manifest is its applied record`);
    const isApplied = Object.hasOwn(APPLIED_RUNS, MEMBER);
    if (isApplied) {
      assert.deepEqual(LOCKOUT_APPLIED.members[MEMBER], { live_sha256: accepted, accepted_sha256: accepted, operation: 'replace', previous_manifest: LOCKOUT_REL }, MEMBER);
      for (const evidence of APPLIED_RUNS[MEMBER]) assert.ok(LOCKOUT_APPLIED.notes.includes(evidence), `${MEMBER}: ${evidence}`);
      assert.ok(PLAN.notes.includes(`Financial TOTP lockout ${MEMBER.split('/').pop()} applied 2026-10-31 (production run ${APPLIED_RUNS[MEMBER][4].slice(4)}`), MEMBER);
    }
    // The committed row records the applied bytes live and names the applied record; the pre-apply row is
    // replayed on a plan copy.
    assert.deepEqual((movedOn ? PLAN_PRE_SQL177 : PLAN).members[MEMBER], movedOn
      // auth-financial-totp.mjs moved on twice: the finding 8 bytes (live since the fourth production rebuild), then the
      // login MFA REPLACE (2026-11-06, planning only) from them (read back as it stood before the SQL 177 bank numbers
      // API plan, 2026-12-04, which moved it on again).
      ? { operation: 'replace', accepted_sha256: sql177Main(MEMBER), expected_live_sha256: FINDING8_BYTES, sql_before: sqlBefore, manifest: LOGIN_MFA_REL }
      : { operation: 'replace', accepted_sha256: accepted, expected_live_sha256: isApplied ? accepted : live, sql_before: sqlBefore, manifest: isApplied ? LOCKOUT_APPLIED_REL : LOCKOUT_REL }, MEMBER);
    const before = structuredClone(PLAN);
    before.members[MEMBER] = { ...before.members[MEMBER], expected_live_sha256: live, manifest: LOCKOUT_REL };
    assert.ok(PLAN.notes.includes(`REPLACE ${MEMBER} ${live.slice(0, 8)} -> ${accepted.slice(0, 8)}`), MEMBER);
    assert.equal(resolvePlannedMember(MEMBER, { root: ROOT, plan: PLAN }).ok, true, MEMBER);
    // The accepted bytes ask the catalog for the function, then send the one call; no new local import.
    const source = fs.readFileSync(path.join(API, MEMBER), 'utf8');
    assert.ok(source.includes(PRESENT), MEMBER);
    assert.ok(source.includes(CALL), MEMBER);
    assert.ok(source.includes("'public.financial_totp_count_code_check(uuid)'"), MEMBER);
    // checkalt-register.mjs imports auth-financial-totp.mjs, but none of the exports this change adds to it
    // (it inlines the same SQL), so either member deploys on its own, in either order.
    if (MEMBER === 'providers/production/checkalt-register.mjs') {
      assert.ok(localImports(source, MEMBER).includes('auth-financial-totp.mjs'));
      assert.doesNotMatch(source, /countCodeCheck|TOTP_CODE_CHECK_LOCKOUT_/);
    }
    const inspect = { ...ENV, CHECKSOPS_PRODUCTION_DEPLOY_MODE: 'inspect', CHECKSOPS_PRODUCTION_OVERLAY_MEMBER: MEMBER };
    // Before the apply, the planned row read READY on the bytes production held.
    const ready = await run(inspect, { root: ROOT, plan: before, inspectLive: liveFor(MEMBER, { plan: before, sha256: live }) });
    assert.equal(ready.state, 'READY', MEMBER);
    assert.equal(ready.mutation, false);
    // The lockout bytes live: done for checkalt-register.mjs. auth-financial-totp.mjs has moved past them (the fourth
    // production rebuild put the finding 8 bytes live; the login MFA REPLACE starts there), so they are a stop.
    if (movedOn) {
      await assert.rejects(
        run(inspect, { root: ROOT, inspectLive: liveFor(MEMBER, { sha256: accepted }) }),
        (error) => error.code === CODES.SOURCE_RECONCILIATION_REQUIRED,
        MEMBER,
      );
    } else {
      const done = await run(inspect, { root: ROOT, inspectLive: liveFor(MEMBER, { sha256: accepted }) });
      assert.equal(done.state, 'ALREADY_ACCEPTED', MEMBER);
      assert.equal(done.mutation, false);
    }
    // Once applied, the pre-apply bytes are no longer an accepted live state either.
    for (const other of [...(isApplied ? [live] : []), stale, 'c'.repeat(64)]) {
      await assert.rejects(
        run(inspect, { root: ROOT, inspectLive: liveFor(MEMBER, { sha256: other }) }),
        (error) => error.code === CODES.SOURCE_RECONCILIATION_REQUIRED,
        `${MEMBER} ${other}`,
      );
    }
    if (sqlBefore === SQL132_FILE) {
      // The apply was refused while SQL 132 was not recorded verified live (the pre-apply plan before the SQL 132
      // record change, replayed on a copy) ...
      const pending = structuredClone(before);
      pending.sql_prerequisites[SQL132_FILE] = structuredClone(sql132Pending.sql_prerequisites[SQL132_FILE]);
      await assert.rejects(
        // The pre-apply live bytes, stated explicitly (TOTP_PRE now names the finding 8 starting point).
        run(applyEnv(MEMBER, { CHECKSOPS_EXPECTED_LIVE_MEMBER_SHA256: live }), { ...applyDeps(MEMBER, { sha256: live, plan: pending }).deps, plan: pending }),
        (error) => error.code === CODES.PRODUCTION_APPROVAL_REQUIRED && error.details.sql_before === SQL132_FILE,
        MEMBER,
      );
    }
    assert.equal(PLAN.sql_prerequisites[sqlBefore].verified_live, true, `${MEMBER}: ${sqlBefore} is recorded live`);
    // ... and passes the order and link gates now that it is (the committed plan, as the replay copy states).
    const { deps, calls } = applyDeps(MEMBER);
    const applied2 = await run(applyEnv(MEMBER), deps);
    assert.equal(applied2.mutation, false, MEMBER);
    assert.deepEqual(calls.receipt.owned_member_ops, { replace: [MEMBER], add: [] }, MEMBER);
  }
  // The lockout answers like a wrong code: no rate_limited answer is left on a locked enrollment.
  const totp = fs.readFileSync(path.join(API, 'auth-financial-totp.mjs'), 'utf8');
  assert.match(totp, /if \(gate\.locked \|\| \(row\.locked_until && new Date\(row\.locked_until\)\.getTime\(\) > Date\.now\(\)\)\) return codeRejected\(\);/);
  assert.doesNotMatch(totp, /statusCode: 429, error: 'rate_limited', \.\.\.financialGate\(\) \}/);
  const register = fs.readFileSync(path.join(API, 'providers/production/checkalt-register.mjs'), 'utf8');
  assert.match(register, /if \(gate\.allowed !== true\) return rejected;/);
  assert.match(register, /if \(enrollment\.locked_until && new Date\(enrollment\.locked_until\)\.getTime\(\) > Date\.now\(\)\) return rejected;/);
});

test('Loss Draft escrow records and file close (owner decisions 2026-10-30): workflow-rpc.mjs REPLACE from the applied Mortgage Desk return bytes, SQL 98 still first; production run 41190658796 applied it', async () => {
  const MEMBER = 'workflow-rpc.mjs';
  const REL = 'aws/tests/fixtures/production-loss-draft-escrow-close-manifest-2026-10-30.json';
  const APPLIED_REL = 'aws/tests/fixtures/production-loss-draft-escrow-close-applied-manifest-2026-10-31.json';
  const PREVIOUS = 'aws/tests/fixtures/production-mortgage-desk-return-applied-manifest-2026-10-28.json';
  // The Mortgage Desk return bytes, applied 2026-10-28 (production run 40618897308, VERIFIED).
  const LIVE = 'acb5fc06ca01ddb5ad3294ee5840443c1747798f06c1990c174c469dbb5534e0';
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, REL), 'utf8'));
  // The bytes this plan accepted and production applied: main's, until the second mortgagee plan (2026-11-10)
  // moved workflow-rpc.mjs on (escrowApplied is that plan's live_sha256, this record's bytes).
  const accepted = escrowApplied(MEMBER);
  const moved = SECOND_MORTGAGEE.members[MEMBER];
  assert.notEqual(accepted, LIVE);
  assert.equal(manifest.workstream_id, 'loss-draft-escrow-close');
  assert.equal(manifest.deploy_authorized, false);
  assert.match(manifest.authorization, /^Pending owner review/);
  assert.match(manifest.notes, /run 40618897308/);
  assert.deepEqual(manifest.members, { [MEMBER]: { live_sha256: LIVE, accepted_sha256: accepted, operation: 'replace', previous_manifest: PREVIOUS } });
  const previous = JSON.parse(fs.readFileSync(path.join(ROOT, PREVIOUS), 'utf8')).members[MEMBER];
  assert.deepEqual([previous.live_sha256, previous.accepted_sha256], [LIVE, LIVE], 'the previous manifest is its applied record');
  // Applied 2026-10-31: the row records the applied bytes live and names the applied record, or, once the second
  // mortgagee plan moved it on (held on SQL 148; applied 2026-11-10, production run 42912070859), main's bytes and the
  // second mortgagee applied record, which chains back through that plan to this record.
  // (Read as it stood before the vendor payments API plan, 2026-11-13, which REPLACEs the deposit-release applied bytes.)
  assert.deepEqual(PLAN_PRE_VENDOR_API.members[MEMBER], {
    operation: 'replace',
    accepted_sha256: vendorApiApplied(MEMBER),
    expected_live_sha256: moved ? smRowLive(MEMBER) : accepted,
    sql_before: holdNow(MEMBER, 'aws/workflows/sql/98_tenant_fee_collection.sql'),
    manifest: moved ? smManifest(MEMBER) : APPLIED_REL,
  });
  if (moved) assert.equal(moved.previous_manifest, APPLIED_REL);
  assert.equal(PLAN.sql_prerequisites['aws/workflows/sql/98_tenant_fee_collection.sql'].verified_live, true);
  assert.ok(PLAN.notes.includes(`Loss Draft escrow records and file close (2026-10-30, owner decisions): REPLACE ${MEMBER} ${LIVE.slice(0, 8)} -> ${accepted.slice(0, 8)}`));
  assert.equal(resolvePlannedMember(MEMBER, { root: ROOT, plan: PLAN }).ok, true);
  // No local import changed: the accepted bytes import exactly the modules the live acb5fc06 bytes import.
  const imports = localImports(fs.readFileSync(path.join(API, MEMBER), 'utf8'), MEMBER);
  assert.deepEqual([...imports].sort(), [
    'admin-override-check-status.mjs',
    'data.mjs',
    'identity.mjs',
    'mortgage-desk-return.mjs',
    'mortgage-ops-usage.mjs',
    'providers/checkalt-account-mask.mjs',
    'tenant-deposits-gate.mjs',
    'workflow-flags.mjs',
    'write-allowlist.mjs',
    'write-claim-settlement.mjs',
  ]);
  const inspect = { ...ENV, CHECKSOPS_PRODUCTION_DEPLOY_MODE: 'inspect', CHECKSOPS_PRODUCTION_OVERLAY_MEMBER: MEMBER };
  // Before the apply, the planned row took the Mortgage Desk return applied bytes as READY.
  const before = structuredClone(PLAN);
  before.members[MEMBER] = { ...PLAN.members[MEMBER], expected_live_sha256: LIVE, manifest: REL };
  // (The replay's plan states the row's hold live: SQL 98 then, SQL 148 for the second mortgagee plan.)
  before.sql_prerequisites[before.members[MEMBER].sql_before] = { verified_live: true, evidence: 'test' };
  const ready = await run(inspect, { root: ROOT, plan: before, inspectLive: liveFor(MEMBER, { sha256: LIVE, plan: before }) });
  assert.equal(ready.state, 'READY');
  assert.equal(ready.mutation, false);
  // The escrow close bytes: accepted live, or READY for the second mortgagee plan (replayed on the plan as it stood
  // before that apply); since it (production run 42912070859), main's bytes are ALREADY_ACCEPTED and the escrow close
  // bytes a reconciliation stop.
  if (moved) {
    const beforeSecond = secondMortgageePre(structuredClone(PLAN));
    assert.equal((await run(inspect, { root: ROOT, plan: beforeSecond, inspectLive: liveFor(MEMBER, { sha256: accepted, plan: beforeSecond }) })).state, 'READY');
  }
  // (Since the deposit-release apply, 2026-11-11, production run 43038036742, main's bytes are ALREADY_ACCEPTED and the
  // second mortgagee bytes a reconciliation stop too.)
  await assertAppliedNow(inspect, MEMBER, smRowLive(MEMBER));
  for (const other of moved ? [LIVE, accepted, ...(DEPOSIT_RELEASE.members[MEMBER] ? [smApplied(MEMBER)] : []), '6902fe6f89f91c52f251ae1218257a387d6d7dd1fdb0e07687f6c99dfd5591d3', 'c'.repeat(64)] : [LIVE, '6902fe6f89f91c52f251ae1218257a387d6d7dd1fdb0e07687f6c99dfd5591d3', 'c'.repeat(64)]) {
    await assert.rejects(
      run(inspect, { root: ROOT, inspectLive: liveFor(MEMBER, { sha256: other }) }),
      (error) => error.code === CODES.SOURCE_RECONCILIATION_REQUIRED,
      other,
    );
  }
  // The apply replays from the pre-apply plan (expected_live acb5fc06): it passes the order, SQL 98 and
  // link gates from the live acb5fc06 bytes.
  const { deps, calls } = applyDeps(MEMBER, { sha256: LIVE, plan: structuredClone(before) });
  const applied = await run(applyEnv(MEMBER, { CHECKSOPS_EXPECTED_LIVE_MEMBER_SHA256: LIVE }), deps);
  assert.equal(applied.mutation, false);
  assert.deepEqual(calls.receipt.owned_member_ops, { replace: [MEMBER], add: [] });
  const source = fs.readFileSync(path.join(API, MEMBER), 'utf8');
  assert.match(source, /export const LOSS_DRAFT_REVIEW_TARGET = 'review';/);
  assert.match(source, /error: 'monitored_no_endorsing'/);
});

test('Loss Draft escrow records and file close 2026-10-31: workflow-rpc.mjs applied on its own phrase after SQL 134, recorded in an applied manifest', () => {
  const MEMBER = 'workflow-rpc.mjs';
  const REL = 'aws/tests/fixtures/production-loss-draft-escrow-close-manifest-2026-10-30.json';
  const APPLIED_REL = 'aws/tests/fixtures/production-loss-draft-escrow-close-applied-manifest-2026-10-31.json';
  const applied = JSON.parse(fs.readFileSync(path.join(ROOT, APPLIED_REL), 'utf8'));
  // The applied bytes: main's, until the second mortgagee plan (2026-11-10) moved workflow-rpc.mjs on.
  const accepted = escrowApplied(MEMBER);
  assert.equal(applied.workstream_id, 'loss-draft-escrow-close-applied');
  assert.equal(applied.deploy_authorized, false);
  assert.match(applied.authorization, /^Record only/);
  assert.equal(applied.live_lambda, 'checksops-production-prep-api');
  assert.deepEqual(applied.members, { [MEMBER]: { live_sha256: accepted, accepted_sha256: accepted, operation: 'replace', previous_manifest: REL } });
  assert.equal(JSON.parse(fs.readFileSync(path.join(ROOT, REL), 'utf8')).members[MEMBER].accepted_sha256, accepted);
  assert.ok(applied.notes.includes('"DEPLOY workflow-rpc.mjs TO PRODUCTION"'));
  // The apply, its pre-apply inspect and staging acceptance, the VERIFIED bytes, the refused earlier attempt, and SQL 134.
  for (const evidence of ['41190658796', '41190590950', '41118383982', '41155563959', 'ed75889d-102a-4584-b7b9-9001aaf5abe8', 'uzM4I3iOU+rcTBdwcF9JbpML78IeA+AyQ1GwVBlQwJ8=', 'SQL 134']) {
    assert.ok(applied.notes.includes(evidence), evidence);
  }
  for (const evidence of ['41190658796', '41190590950', '41118383982', 'ed75889d-102a-4584-b7b9-9001aaf5abe8']) {
    assert.ok(PLAN.notes.includes(evidence), evidence);
  }
  // SQL 134 is recorded applied in production.
  const sql134 = JSON.parse(fs.readFileSync(path.join(ROOT, 'ops/deployment-guard/sql134-loss-draft-escrow-write-grants-production-apply.json'), 'utf8'));
  assert.equal(sql134.applied.result, 'applied');
  assert.equal(sql134.execute, false);
});

test('Financial TOTP teammate reset (SQL 133): admin-reset-totp.mjs REPLACE from the live 9e85ae9a bytes (the release 2026-10-17 accepted bytes), SQL 133 first, applied 2026-10-31', async () => {
  const MEMBER = 'admin-reset-totp.mjs';
  const RELEASE = 'aws/tests/fixtures/production-release-lock-pin-manifest-2026-10-17.json';
  // The release 2026-10-17 accepted bytes (that manifest's REPLACE a1d8a54a -> 9e85ae9a), which read-only
  // production overlay inspect run 41157189136 (2026-10-31) found live; the row had expected a1d8a54a.
  const LIVE = '9e85ae9a1393a73aa83ed8df12f26544bd47f44de6db0c234fb56c29ee9f2a09';
  // The release 2026-10-17 reconciliation bytes the row first recorded as live, no longer live.
  const STALE = 'a1d8a54a0f686be926498cf823cfd55bfc1fe4caf919ab66ce49810d63bcb450';
  const CALL = 'SELECT cleared FROM public.financial_totp_admin_reset_enrollment($1::uuid, $2::uuid)';
  const PRESENT = 'SELECT pg_catalog.to_regprocedure($1) IS NOT NULL AS present';
  const release = JSON.parse(fs.readFileSync(path.join(ROOT, RELEASE), 'utf8'));
  assert.equal(ADMIN_RESET_MANIFEST.workstream_id, 'financial-totp-admin-reset');
  assert.equal(ADMIN_RESET_MANIFEST.deploy_authorized, false);
  assert.match(ADMIN_RESET_MANIFEST.authorization, /^Pending owner review/);
  assert.match(ADMIN_RESET_MANIFEST.notes, /SQL 133/);
  assert.match(ADMIN_RESET_MANIFEST.notes, /never answers 500/);
  assert.match(ADMIN_RESET_MANIFEST.notes, /No self-service reset; the platform owner stays protected/);
  assert.deepEqual(Object.keys(ADMIN_RESET_MANIFEST.members), [MEMBER]);
  // SQL 133 is recorded verified live in production (2026-10-31, the SQL 133 record change) from its retired pin:
  // the same file bytes the pin and the one-shot hashed. The gate the apply below is checked against is shown on a
  // plan copy where it is not yet recorded.
  const PIN133 = 'ops/deployment-guard/sql133-financial-totp-admin-reset-enrollment-production-apply.json';
  const readJson = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
  const pin133 = readJson(PIN133);
  assert.equal(pin133.source_sha256, sha(SQL133_FILE));
  assert.equal(pin133.applied.migration_source_sha256, sha(SQL133_FILE));
  assert.equal(pin133.execute, false);
  assert.equal(pin133.applied.result, 'applied');
  assert.equal(pin133.applied.receipt.before_hash, pin133.expected_live_definition_sha256);
  assert.equal(pin133.applied.receipt.after_hash, pin133.intended_replacement_sha256);
  assert.equal(pin133.staging_acceptance.reference, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/41133471065');
  const prerequisite133 = PLAN.sql_prerequisites[SQL133_FILE];
  assert.equal(prerequisite133.verified_live, true);
  assert.equal(prerequisite133.pin, PIN133);
  const fromTo133 = `${pin133.expected_live_definition_sha256.slice(0, 8)}… -> ${pin133.intended_replacement_sha256.slice(0, 8)}…`;
  for (const evidence of [pin133.applied.apply_ssm_command_id, pin133.applied.one_shot_run_id, pin133.applied.workstream_id, pin133.applied.one_use_id, pin133.applied.runner, fromTo133, 'staging acceptance run 41133471065', PIN133]) {
    assert.ok(prerequisite133.evidence.includes(evidence), evidence);
  }
  const staging133 = readJson('ops/deployment-guard/staging-sql-live.json').sql[SQL133_FILE];
  assert.equal(staging133.verified_live, true);
  for (const evidence of ['run 41133471065', 'read-live run 41133803430', `receipt before ${pin133.expected_live_definition_sha256.slice(0, 8)}…`, `after ${pin133.intended_replacement_sha256.slice(0, 8)}…`]) {
    assert.ok(staging133.evidence.includes(evidence), evidence);
  }
  const sql133Pending = structuredClone(PLAN);
  sql133Pending.sql_prerequisites[SQL133_FILE] = { verified_live: false, evidence: null };
  assert.ok(PLAN.notes.includes('Financial TOTP teammate reset (2026-10-30, SQL 133; owner "ok build the reset after SQL 131 and the lockout fix")'));
  // The bytes the reset applied (2026-10-31): main's, until the savepoint plan (2026-11-05) moved the row on.
  const accepted = TOTP_SAVEPOINT.members[MEMBER].live_sha256;
  assert.notEqual(accepted, LIVE);
  assert.notEqual(accepted, STALE);
  assert.match(ADMIN_RESET_MANIFEST.notes, /inspect run 41157189136/);
  assert.deepEqual(ADMIN_RESET_MANIFEST.members[MEMBER], { live_sha256: LIVE, accepted_sha256: accepted, operation: 'replace', previous_manifest: RELEASE });
  assert.deepEqual([release.members[MEMBER].live_sha256, release.members[MEMBER].accepted_sha256], [STALE, LIVE], "the previous manifest's accepted bytes are the live bytes");
  // Applied 2026-10-31 (production run 41189659812): the record names the runs and the verified state; the row
  // records the applied bytes live and names the record.
  const applied = JSON.parse(fs.readFileSync(path.join(ROOT, ADMIN_RESET_APPLIED_REL), 'utf8'));
  assert.equal(applied.workstream_id, 'financial-totp-admin-reset-applied');
  assert.equal(applied.deploy_authorized, false);
  assert.match(applied.authorization, /^Record only/);
  assert.equal(applied.live_lambda, 'checksops-production-prep-api');
  for (const evidence of ['run 41156823635', 'run 41156965405', 'run 41157044386', 'run 41158705237', 'run 41189659812', 'run 41189746193', 'run 41157189136', '#1476', '#1474', '"DEPLOY admin-reset-totp.mjs TO PRODUCTION"', 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/41156965405', '4fmmLtjN0X4G0Lb6cKpMFUtndJFVUiG7DVcziaSpBdQ=', '75d90879-582c-4c18-b9d1-b28be0c3d6ae', 'a590b7a7-1fe5-421d-a899-aab0767c7cc0', 'SQL 133', 'Not verified']) {
    assert.ok(applied.notes.includes(evidence), evidence);
  }
  assert.deepEqual(applied.members, { [MEMBER]: { live_sha256: accepted, accepted_sha256: accepted, operation: 'replace', previous_manifest: ADMIN_RESET_REL } });
  // The savepoint fix (production run 42058117752, 2026-11-05) moved the row on: main's bytes accepted and expected
  // live, the savepoint applied record named; the savepoint plan chains back to this record.
  assert.deepEqual(PLAN.members[MEMBER], { operation: 'replace', accepted_sha256: sha(`aws/functions/api/${MEMBER}`), expected_live_sha256: sha(`aws/functions/api/${MEMBER}`), sql_before: SQL133_FILE, manifest: TOTP_SAVEPOINT_APPLIED_REL });
  assert.equal(TOTP_SAVEPOINT.members[MEMBER].previous_manifest, ADMIN_RESET_APPLIED_REL);
  assert.ok(PLAN.notes.includes('Financial TOTP teammate reset admin-reset-totp.mjs applied 2026-10-31 (production run 41189659812'));
  const before = structuredClone(PLAN);
  before.members[MEMBER] = { ...before.members[MEMBER], expected_live_sha256: LIVE, manifest: ADMIN_RESET_REL };
  assert.ok(PLAN.notes.includes(`REPLACE ${MEMBER} ${LIVE.slice(0, 8)} -> ${accepted.slice(0, 8)}`));
  // The correction note names the inspect that found 9e85ae9a live where the row had recorded a1d8a54a.
  assert.ok(PLAN.notes.includes(`inspect run 41157189136 (2026-10-31, main 79ebc9ab0) refused with SOURCE_RECONCILIATION_REQUIRED, live ${MEMBER} ${LIVE.slice(0, 8)}`));
  assert.equal(resolvePlannedMember(MEMBER, { root: ROOT, plan: PLAN }).ok, true);
  // The accepted bytes ask the catalog for the function, then send the one call, after the step-up consumption
  // and before Cognito; every success answer says whether the authenticator was cleared; no new local import.
  const source = fs.readFileSync(path.join(API, MEMBER), 'utf8');
  assert.ok(source.includes(PRESENT));
  assert.ok(source.includes(CALL));
  assert.ok(source.includes("'public.financial_totp_admin_reset_enrollment(uuid, uuid)'"));
  assert.ok(source.indexOf('await consumeResetStepUp(') < source.indexOf('await clearFinancialTotpEnrollment('));
  assert.ok(source.indexOf('await clearFinancialTotpEnrollment(') < source.indexOf('new AdminGetUserCommand('));
  assert.equal([...source.matchAll(/financialTotpCleared: financial\.cleared/g)].length, 3);
  assert.deepEqual(localImports(source, MEMBER).sort(), ['data.mjs', 'providers/production/moov-fund-authz.mjs']);
  const inspect = { ...ENV, CHECKSOPS_PRODUCTION_DEPLOY_MODE: 'inspect', CHECKSOPS_PRODUCTION_OVERLAY_MEMBER: MEMBER };
  // Before the apply, the planned row read READY on the bytes production held.
  const ready = await run(inspect, { root: ROOT, plan: before, inspectLive: liveFor(MEMBER, { plan: before, sha256: LIVE }) });
  assert.equal(ready.state, 'READY');
  assert.equal(ready.mutation, false);
  // The savepoint fix (production run 42058117752, 2026-11-05) replaced the applied bytes: main's are accepted.
  const done = await run(inspect, { root: ROOT, inspectLive: liveFor(MEMBER, { sha256: sha(`aws/functions/api/${MEMBER}`) }) });
  assert.equal(done.state, 'ALREADY_ACCEPTED');
  assert.equal(done.mutation, false);
  // The bytes this record applied, the pre-apply 9e85ae9a bytes, the stale a1d8a54a bytes the row first recorded,
  // or anything else, live: a reconciliation stop, never an apply.
  for (const other of [accepted, LIVE, STALE, 'c'.repeat(64)]) {
    await assert.rejects(
      run(inspect, { root: ROOT, inspectLive: liveFor(MEMBER, { sha256: other }) }),
      (error) => error.code === CODES.SOURCE_RECONCILIATION_REQUIRED,
      other,
    );
  }
  // The apply was refused while SQL 133 was not recorded verified live (the pre-apply plan before the SQL 133
  // record change, replayed on a copy) ...
  const pending = structuredClone(before);
  pending.sql_prerequisites[SQL133_FILE] = structuredClone(sql133Pending.sql_prerequisites[SQL133_FILE]);
  await assert.rejects(
    run(applyEnv(MEMBER), { ...applyDeps(MEMBER, { sha256: LIVE, plan: pending }).deps, plan: pending }),
    (error) => error.code === CODES.PRODUCTION_APPROVAL_REQUIRED && error.details.sql_before === SQL133_FILE,
  );
  // ... and, replayed from the pre-apply bytes, passes the order and link gates now that it is.
  assert.equal(PLAN.sql_prerequisites[SQL133_FILE].verified_live, true);
  const { deps, calls } = applyDeps(MEMBER);
  const replay = await run(applyEnv(MEMBER), deps);
  assert.equal(replay.mutation, false);
  assert.deepEqual(calls.receipt.owned_member_ops, { replace: [MEMBER], add: [] });
});

test('Moov webhook body confirmation (2026-10-31): ADD moov-webhook-confirm.mjs before webhooks.mjs, REPLACE webhooks.mjs and tenant-collection-v2-settlement.mjs from the third rebuild bytes, applied 2026-10-31', async () => {
  const REL = 'aws/tests/fixtures/production-moov-webhook-body-auth-manifest-2026-10-31.json';
  const CONFIRM = 'providers/moov-webhook-confirm.mjs';
  const WEBHOOKS = 'providers/webhooks.mjs';
  const SETTLEMENT = 'tenant-collection-v2-settlement.mjs';
  // The bytes the third full-package production rebuild put live (run 39669873076 of main 008af40e2).
  const WEBHOOKS_LIVE = 'f7353ee1673364d45ce564dd8b7f102273e9a871c63f8398d03bd7226360d97f';
  const SETTLEMENT_LIVE = '075d96d0826beb55a36261a799b80aa4898486b6322949b705017769151d7b40';
  const PREVIOUS = 'aws/tests/fixtures/production-moov-transfer-returns-manifest-2026-10-21.json';
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, REL), 'utf8'));
  const accepted = Object.fromEntries([CONFIRM, WEBHOOKS, SETTLEMENT].map((m) => [m, sha(`aws/functions/api/${m}`)]));
  // Settlement: the bytes its apply put live (the record); main has since moved on to the money-write flag.
  accepted[SETTLEMENT] = JSON.parse(fs.readFileSync(path.join(ROOT, 'aws/tests/fixtures/production-moov-webhook-body-auth-applied-manifest-2026-10-31.json'), 'utf8')).members[SETTLEMENT].accepted_sha256;
  assert.notEqual(accepted[SETTLEMENT], sha(`aws/functions/api/${SETTLEMENT}`));
  // webhooks.mjs: likewise the applied bytes; main has since moved on to the receipt key REPLACE (2026-11-07, its own
  // test), applied 2026-11-07 (production run 42330359623).
  accepted[WEBHOOKS] = MOOV_WEBHOOK_RECEIPT_KEY_PRE;
  assert.notEqual(accepted[WEBHOOKS], sha(`aws/functions/api/${WEBHOOKS}`));
  assert.equal(manifest.workstream_id, 'moov-webhook-body-auth');
  assert.equal(manifest.deploy_authorized, false);
  assert.match(manifest.authorization, /^Pending owner review/);
  assert.equal(manifest.live_lambda, FUNCTION_NAME);
  for (const evidence of ['39669873076', '008af40e2', 'X-Webhook-ID', 'not the body']) assert.ok(manifest.notes.includes(evidence), evidence);
  assert.deepEqual(manifest.members, {
    [CONFIRM]: { live_sha256: null, accepted_sha256: accepted[CONFIRM], operation: 'add' },
    [WEBHOOKS]: { live_sha256: WEBHOOKS_LIVE, accepted_sha256: accepted[WEBHOOKS], operation: 'replace', previous_manifest: PREVIOUS },
    [SETTLEMENT]: { live_sha256: SETTLEMENT_LIVE, accepted_sha256: accepted[SETTLEMENT], operation: 'replace' },
  });
  // webhooks.mjs live is what the transfer returns manifest accepted; the rebuild plan records both live bytes.
  assert.equal(JSON.parse(fs.readFileSync(path.join(ROOT, PREVIOUS), 'utf8')).members[WEBHOOKS].accepted_sha256, WEBHOOKS_LIVE);
  // The third production rebuild (now history[2]; the fourth section accepts inspect 41463084601).
  const rebuildPlan = JSON.parse(fs.readFileSync(path.join(ROOT, 'ops/deployment-guard/lambda-rebuild-plan.json'), 'utf8')).environments.production;
  const rebuild = { ...rebuildPlan.history[2], history: rebuildPlan.history.slice(0, 2) };
  assert.equal(rebuild.applied.run_id, '39669873076');
  assert.equal(rebuild.members[WEBHOOKS].accepted_sha256, WEBHOOKS_LIVE);
  assert.equal(rebuild.applied.main_commit, '008af40e2465eb68fdfeab72eaf06f2efb1d5b45');
  // Settlement was the same live and on main at every production rebuild (never a changed member) ...
  for (const section of [rebuild, ...rebuild.history]) {
    assert.equal(section.members[SETTLEMENT], undefined);
    assert.equal(section.added[SETTLEMENT], undefined);
  }
  // ... and these are the bytes its production ADD accepted (collection-v2-settlement-prod-compose.test.mjs).
  assert.match(fs.readFileSync(path.join(ROOT, 'aws/tests/collection-v2-settlement-prod-compose.test.mjs'), 'utf8'), new RegExp(`ACCEPTED_SETTLEMENT_SHA = '${SETTLEMENT_LIVE}'`));
  // Applied 2026-10-31 one member per run in plan order (PR #1483): the record names the runs and the verified
  // state. An applied REPLACE row expects the applied bytes and names the record; the applied ADD row keeps its
  // planning manifest, as mortgage-desk-esign.mjs's did.
  const APPLIED_REL = 'aws/tests/fixtures/production-moov-webhook-body-auth-applied-manifest-2026-10-31.json';
  const APPLIED_MEMBERS = [CONFIRM, WEBHOOKS, SETTLEMENT];
  const applied = JSON.parse(fs.readFileSync(path.join(ROOT, APPLIED_REL), 'utf8'));
  assert.equal(applied.workstream_id, 'moov-webhook-body-auth-applied');
  assert.equal(applied.deploy_authorized, false);
  assert.match(applied.authorization, /^Record only/);
  assert.equal(applied.live_lambda, FUNCTION_NAME);
  assert.deepEqual(Object.keys(applied.members), APPLIED_MEMBERS);
  for (const member of APPLIED_MEMBERS) {
    assert.deepEqual(applied.members[member], { live_sha256: accepted[member], accepted_sha256: accepted[member], operation: PLAN.members[member].operation, previous_manifest: REL }, member);
    assert.ok(applied.notes.includes(`"DEPLOY ${member} TO PRODUCTION"`), member);
  }
  for (const evidence of [
    '#1483', 'b6a682161a3ef40c5b2948a90cff9fba02edde7b',
    // moov-webhook-confirm.mjs: staging ADD apply and confirming inspect, the refused first production apply, the
    // production inspect (ABSENT), the apply and its verify.
    'run 41201497188', 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/41201497188', 'run 41202758188',
    'run 41203444636', 'DEPLOYMENT_COLLISION', 'pending ["storage-write.mjs"]',
    'run 41218515028', '11d2a12cd57cb0d8e2c25f6a4abe7e8f1950bbc2', 'member ABSENT', '6b15a47c-dc5b-449e-bb1a-b50c0c41a4b8',
    'run 41218725024', 'job 124588625700', '482607a1c96ddc92be4a1efd3c547c5dc70e8725', 'O00YMSncwpLhBJ5AKnXoojLaBzWRnGkrKeJr+tDDDm0=',
    '3f4ad017-ded1-4222-8dd1-661e55453c8a', '8c0f8c69-cc00-498e-95ec-03a0664fdd60', 'errors []', 'VERIFIED',
    // webhooks.mjs: staging apply, the production inspect (f7353ee1 live), the apply and its verify.
    'run 41202670517', 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/41202670517', 'Isn4LTclYBy/62acTNhrxBbNt5nWucF5EqHwOZl9zO0=',
    'run 41218865288', 'member PRESENT f7353ee1', 'run 41219106461', 'job 124589757529', '8mXH1fquI6TeidgsPbka93Ct6K8Au2U4pm+zv+XOWIY=',
    '95e49b41-36af-409c-92b4-86f7a52dd20d', '940f0bf8-d2c9-477b-b108-184f66144303', 'member PRESENT 59b58674',
    // tenant-collection-v2-settlement.mjs: staging apply and confirming inspect, the production inspect (075d96d0
    // live), the apply on main 2c00a1876 and its verify.
    'run 41203177999', 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/41203177999', 'run 41203266307',
    'dSzfyMFXMQjPchrpsSr57FavZhS6qwhfsjRi+770DTA=', 'run 41219228317', 'member PRESENT 075d96d0', 'run 41223513762', 'job 124602783737',
    '2c00a18767e852ab9c57d5e97087224df87ac9e4', 'ZOEV957sqD2oNWTJ9C7cYwviuT0a+JIqkT1xl+XDiVk=', '0ed1e8da-e580-43e9-b56d-7fb5f7edd029',
    '07c4efde-ad8d-4b90-9f6f-1d9a931518dd', 'member PRESENT dece31d7', 'run 41203723098',
  ]) {
    assert.ok(applied.notes.includes(evidence), evidence);
  }
  assert.ok(PLAN.notes.includes('Moov webhook body confirmation providers/moov-webhook-confirm.mjs applied 2026-10-31 (production run 41218725024'));
  assert.ok(PLAN.notes.includes('Moov webhook body confirmation providers/webhooks.mjs applied 2026-10-31 (production run 41219106461'));
  assert.ok(PLAN.notes.includes('Moov webhook body confirmation tenant-collection-v2-settlement.mjs applied 2026-10-31 (production run 41223513762'));
  // The settlement apply's package equals the staging package the storage-write.mjs staging apply recorded.
  const storageApplied = JSON.parse(fs.readFileSync(path.join(ROOT, STORAGE_UPLOAD_SIGNED_SIZE_APPLIED_REL), 'utf8'));
  assert.ok(storageApplied.notes.includes('staging apply run 41203723098 on main b6a682161a3ef40c5b2948a90cff9fba02edde7b (the staging acceptance, https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/41203723098; CodeSha256 ZOEV957sqD2oNWTJ9C7cYwviuT0a+JIqkT1xl+XDiVk=)'));
  for (const member of [CONFIRM, WEBHOOKS, SETTLEMENT]) {
    const live = manifest.members[member].live_sha256;
    const recorded = live !== null && APPLIED_MEMBERS.includes(member);
    if (member === SETTLEMENT) {
      // Moved on to the money-write flag REPLACE (finding 14 step 1), which starts from the applied bytes.
      assertMovedToMoneyWrite(member, { live: accepted[member], previous: APPLIED_REL });
      assert.equal(PLAN.members[member].sql_before, null);
      assert.equal(resolvePlannedMember(member, { root: ROOT, plan: PLAN }).ok, true, member);
      continue;
    }
    if (member === WEBHOOKS) {
      // Moved on to the receipt key REPLACE (2026-11-07), which started from the applied bytes and was applied
      // (production run 42330359623): main's bytes expected live, naming the receipt key applied record.
      assert.equal(RECORDED_2026_11_PRE[member].expected_live_sha256, accepted[member]);
      assert.equal(JSON.parse(fs.readFileSync(path.join(ROOT, MOOV_WEBHOOK_RECEIPT_KEY_REL), 'utf8')).members[member].live_sha256, accepted[member]);
      assert.equal(PLAN.members[member].expected_live_sha256, sha(`aws/functions/api/${member}`));
      assert.equal(PLAN.members[member].manifest, MOOV_WEBHOOK_RECEIPT_KEY_APPLIED_REL);
      assert.equal(resolvePlannedMember(member, { root: ROOT, plan: PLAN }).ok, true, member);
      continue;
    }
    assert.deepEqual(PLAN.members[member], {
      operation: live === null ? 'add' : 'replace',
      accepted_sha256: accepted[member],
      expected_live_sha256: recorded ? accepted[member] : live,
      sql_before: null,
      manifest: recorded ? APPLIED_REL : REL,
    }, member);
    assert.equal(resolvePlannedMember(member, { root: ROOT, plan: PLAN }).ok, true, member);
  }
  // The plan before these records: each REPLACE row expects the planning manifest's live bytes.
  const before = structuredClone(PLAN);
  for (const member of [WEBHOOKS, SETTLEMENT]) {
    before.members[member] = { ...before.members[member], expected_live_sha256: manifest.members[member].live_sha256, manifest: REL };
  }
  assert.ok(PLAN.notes.includes(`Moov webhook body confirmation (2026-10-31, security audit 2026-10-29): ADD ${CONFIRM} ${accepted[CONFIRM].slice(0, 8)}, REPLACE ${SETTLEMENT} ${SETTLEMENT_LIVE.slice(0, 8)} -> ${accepted[SETTLEMENT].slice(0, 8)} and REPLACE ${WEBHOOKS} ${WEBHOOKS_LIVE.slice(0, 8)} -> ${accepted[WEBHOOKS].slice(0, 8)}`));
  // webhooks.mjs imports the added module at load, so it comes first; settlement follows webhooks.mjs.
  assert.ok(localImports(fs.readFileSync(path.join(API, WEBHOOKS), 'utf8'), WEBHOOKS).includes(CONFIRM));
  assert.equal(PLAN.order.indexOf(CONFIRM) + 1, PLAN.order.indexOf(WEBHOOKS));
  assert.equal(PLAN.order.indexOf(WEBHOOKS) + 1, PLAN.order.indexOf(SETTLEMENT));
  // The added module imports only modules already in the live ZIP (no planned ADD among them).
  const confirmImports = localImports(fs.readFileSync(path.join(API, CONFIRM), 'utf8'), CONFIRM);
  assert.deepEqual(confirmImports.sort(), ['providers/onboarding/webhook-status.mjs', 'providers/parity/moov-client.mjs', 'sandbox-credentials.mjs', 'tenant-billing-destination.mjs']);
  for (const dep of confirmImports) assert.notEqual(PLAN.members[dep]?.operation, 'add', dep);
  const inspect = (member) => ({ ...ENV, CHECKSOPS_PRODUCTION_DEPLOY_MODE: 'inspect', CHECKSOPS_PRODUCTION_OVERLAY_MEMBER: member });
  // Before its apply the added module was absent and READY (production inspect run 41218515028); now its accepted
  // bytes read as done, and any other bytes present are refused.
  const ready = await run(inspect(CONFIRM), { root: ROOT, inspectLive: liveFor(CONFIRM) });
  assert.equal(ready.state, 'READY');
  assert.equal(ready.mutation, false);
  const added = await run(inspect(CONFIRM), { root: ROOT, inspectLive: liveFor(CONFIRM, { sha256: accepted[CONFIRM] }) });
  assert.equal(added.state, 'ALREADY_ACCEPTED');
  assert.equal(added.mutation, false);
  await assert.rejects(
    run(inspect(CONFIRM), { root: ROOT, inspectLive: liveFor(CONFIRM, { sha256: 'c'.repeat(64) }) }),
    (error) => error.code === CODES.DEPLOYMENT_COLLISION,
  );
  for (const [member, live] of [[WEBHOOKS, WEBHOOKS_LIVE], [SETTLEMENT, SETTLEMENT_LIVE]]) {
    // Before its apply the planned row read READY on the bytes production held.
    const pre = await run(inspect(member), { root: ROOT, plan: before, inspectLive: liveFor(member, { plan: before, sha256: live, extra: [CONFIRM] }) });
    assert.equal(pre.state, 'READY', member);
    assert.equal(pre.mutation, false, member);
    // Both applied bytes were a later REPLACE's starting point (settlement: the money-write flag; webhooks.mjs: the
    // receipt key, replayed as the plan stood before its 2026-11-07 apply, production run 42330359623).
    const later = member === WEBHOOKS ? recorded2026_11Pre(structuredClone(PLAN)) : PLAN;
    const done = await run(inspect(member), { root: ROOT, plan: later, inspectLive: liveFor(member, { plan: later, sha256: accepted[member], extra: [CONFIRM] }) });
    assert.equal(done.state, 'READY', member);
    // Once applied, the pre-apply bytes are a reconciliation stop too, never an apply; since the receipt key apply,
    // so are this workstream's webhooks.mjs bytes.
    for (const other of [...(APPLIED_MEMBERS.includes(member) ? [live] : []), ...(member === WEBHOOKS ? [accepted[member]] : []), 'c'.repeat(64)]) {
      await assert.rejects(
        run(inspect(member), { root: ROOT, inspectLive: liveFor(member, { sha256: other, extra: [CONFIRM] }) }),
        (error) => error.code === CODES.SOURCE_RECONCILIATION_REQUIRED,
        `${member} ${other}`,
      );
    }
  }
  // Applies replay in order; webhooks.mjs is refused while the added module is not live yet.
  for (const member of [CONFIRM, WEBHOOKS, SETTLEMENT]) {
    const { deps, calls } = applyDeps(member);
    const result = await run(applyEnv(member), deps);
    assert.equal(result.mutation, false, member);
    const op = PLAN.members[member].operation;
    assert.deepEqual(calls.receipt.owned_member_ops, { replace: op === 'replace' ? [member] : [], add: op === 'add' ? [member] : [] }, member);
  }
  await assert.rejects(
    run(applyEnv(WEBHOOKS), applyDeps(WEBHOOKS, { pending: [CONFIRM] }).deps),
    (error) => error.code === CODES.DEPLOYMENT_COLLISION,
  );
  // The first production ADD apply (run 41203444636) was refused by the order gate before any write, while
  // storage-write.mjs was still on its pre-apply bytes (replayed on a plan copy that states them).
  const storagePending = structuredClone(PLAN);
  storagePending.members['storage-write.mjs'] = { ...storagePending.members['storage-write.mjs'], expected_live_sha256: STORAGE_WRITE_APPLIED_BYTES };
  await assert.rejects(
    run(applyEnv(CONFIRM), { ...applyDeps(CONFIRM, { pending: ['storage-write.mjs'], plan: storagePending }).deps, plan: storagePending }),
    (error) => error.code === CODES.DEPLOYMENT_COLLISION && JSON.stringify(error.details.pending) === JSON.stringify(['storage-write.mjs']),
  );
  const source = fs.readFileSync(path.join(API, WEBHOOKS), 'utf8');
  assert.match(source, /confirmMoovWebhookPayload/);
  // The header-only receipt key this workstream applied (59b58674) is replaced by the event key (2026-11-07).
  assert.match(source, /provider === 'moov'\n    \? moovReceiptKey\(payload, rawBody\)/);
  assert.equal(/notes LIKE/.test(fs.readFileSync(path.join(API, SETTLEMENT), 'utf8')), false);
});

test('Billing route no silent no-op (2026-11-01): REPLACE tenant-settings-handlers.mjs from the production live bytes, superseding #1498\'s unapplied c813c6dc, planning only', async () => {
  const REL = 'aws/tests/fixtures/production-billing-route-no-silent-noop-manifest-2026-11-01.json';
  const MEMBER = 'tenant-settings-handlers.mjs';
  const PREVIOUS = 'aws/tests/fixtures/production-release-lock-pin-manifest-2026-10-17.json';
  // Production's bytes (what the release-lock pin manifest accepted; #1498's manifest started from them too).
  const LIVE = '9766306dfccffbb515c6dd1f0a329b91a407f53eb97c1ed148c9dcc5b9f24717';
  // #1498's accepted bytes: live in staging (overlay run 41309896387), never applied in production.
  const MONEY_WRITE_BYTES = 'c813c6dc5dac144f2d10d9409a4cb31cb47789080969e1c2e35f0579004d3caa';
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, REL), 'utf8'));
  assert.equal(manifest.workstream_id, 'billing-route-no-silent-noop');
  assert.equal(manifest.deploy_authorized, false);
  assert.match(manifest.authorization, /^Pending owner review/);
  assert.equal(manifest.live_lambda, FUNCTION_NAME);
  for (const evidence of ['billing_update_not_applied', '41309896387', MONEY_WRITE_BYTES, '#1511', 'No SQL change']) assert.ok(manifest.notes.includes(evidence), evidence);
  assert.equal(JSON.parse(fs.readFileSync(path.join(ROOT, PREVIOUS), 'utf8')).members[MEMBER].accepted_sha256, LIVE);
  assert.equal(MONEY_WRITE_FLAG.members[MEMBER].live_sha256, LIVE);
  assert.equal(MONEY_WRITE_FLAG.members[MEMBER].accepted_sha256, MONEY_WRITE_BYTES);
  // This manifest's recorded bytes (live in staging by overlay run 41343492201). The member has since moved on to
  // the billing route diagnostic (2026-11-01, its own test below): its row keeps this manifest's production live
  // value and accepts main's newer bytes; this manifest keeps its recorded bytes.
  const NOOP_BYTES = '976f8f14158757af0d1865da9bce70e5812a939502bdc2586209dfac67cccc65';
  const accepted = sha(`aws/functions/api/${MEMBER}`);
  for (const other of [LIVE, MONEY_WRITE_BYTES, NOOP_BYTES]) assert.notEqual(accepted, other);
  assert.deepEqual(Object.keys(manifest.members), [MEMBER]);
  assert.deepEqual(manifest.members[MEMBER], { live_sha256: LIVE, accepted_sha256: NOOP_BYTES, operation: 'replace', previous_manifest: PREVIOUS });
  assert.deepEqual(PLAN.members[MEMBER], { operation: 'replace', accepted_sha256: accepted, expected_live_sha256: LIVE, sql_before: null, manifest: 'aws/tests/fixtures/production-wallet-funding-settings-route-manifest-2026-11-02.json' });
  assert.equal(resolvePlannedMember(MEMBER, { root: ROOT, plan: PLAN }).ok, true);
  // Still after money-write-flag.mjs in plan order (it imports it at load).
  assert.ok(PLAN.order.indexOf('money-write-flag.mjs') < PLAN.order.indexOf(MEMBER));
  const inspect = { ...ENV, CHECKSOPS_PRODUCTION_DEPLOY_MODE: 'inspect', CHECKSOPS_PRODUCTION_OVERLAY_MEMBER: MEMBER };
  const ready = await run(inspect, { root: ROOT, inspectLive: liveFor(MEMBER, { sha256: LIVE, extra: ['money-write-flag.mjs'] }) });
  assert.equal(ready.state, 'READY');
  assert.equal(ready.mutation, false);
  assert.equal((await run(inspect, { root: ROOT, inspectLive: liveFor(MEMBER, { sha256: accepted, extra: ['money-write-flag.mjs'] }) })).state, 'ALREADY_ACCEPTED');
  // #1498's unapplied bytes, and this manifest's own (staging-only) bytes, are not a production pre-state.
  for (const notLive of [MONEY_WRITE_BYTES, NOOP_BYTES]) {
    await assert.rejects(
      run(inspect, { root: ROOT, inspectLive: liveFor(MEMBER, { sha256: notLive, extra: ['money-write-flag.mjs'] }) }),
      (error) => error.code === CODES.SOURCE_RECONCILIATION_REQUIRED,
      notLive,
    );
  }
  const source = fs.readFileSync(path.join(API, MEMBER), 'utf8');
  assert.equal((source.match(/error: 'billing_update_not_applied'/g) || []).length, 2);
  assert.ok(PLAN.notes.includes('Billing route no silent no-op (2026-11-01'));
});

test('Billing route diagnostic (2026-11-01): REPLACE tenant-settings-handlers.mjs from the production live bytes, superseding the staging-only no-silent-no-op bytes, planning only', async () => {
  const REL = 'aws/tests/fixtures/production-billing-route-diagnostic-manifest-2026-11-01.json';
  const MEMBER = 'tenant-settings-handlers.mjs';
  const PREVIOUS = 'aws/tests/fixtures/production-release-lock-pin-manifest-2026-10-17.json';
  const LIVE = '9766306dfccffbb515c6dd1f0a329b91a407f53eb97c1ed148c9dcc5b9f24717';
  // The no-silent-no-op bytes (PR #1512): live in staging (overlay run 41343492201), never applied in production.
  const NOOP_BYTES = '976f8f14158757af0d1865da9bce70e5812a939502bdc2586209dfac67cccc65';
  const MONEY_WRITE_BYTES = 'c813c6dc5dac144f2d10d9409a4cb31cb47789080969e1c2e35f0579004d3caa';
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, REL), 'utf8'));
  assert.equal(manifest.workstream_id, 'billing-route-diagnostic');
  assert.equal(manifest.deploy_authorized, false);
  assert.match(manifest.authorization, /^Pending owner review/);
  assert.equal(manifest.live_lambda, FUNCTION_NAME);
  for (const evidence of ['billing_update_not_applied', '41343492201', NOOP_BYTES, '#1512', 'No SQL change', 'no ids']) assert.ok(manifest.notes.includes(evidence), evidence);
  // This manifest's recorded bytes (live in staging by overlay run 41345784259). The member has since moved on to
  // the billing trigger diagnostic (2026-11-01, its own test below): its row keeps this manifest's production live
  // value and accepts main's newer bytes; this manifest keeps its recorded bytes.
  const DIAG_BYTES = '2fd838410f41287f75181ec3597bde89f27144e466a7a8847128ef34cbbd18a1';
  const accepted = sha(`aws/functions/api/${MEMBER}`);
  for (const other of [LIVE, NOOP_BYTES, MONEY_WRITE_BYTES, DIAG_BYTES]) assert.notEqual(accepted, other);
  assert.deepEqual(Object.keys(manifest.members), [MEMBER]);
  assert.deepEqual(manifest.members[MEMBER], { live_sha256: LIVE, accepted_sha256: DIAG_BYTES, operation: 'replace', previous_manifest: PREVIOUS });
  assert.deepEqual(PLAN.members[MEMBER], { operation: 'replace', accepted_sha256: accepted, expected_live_sha256: LIVE, sql_before: null, manifest: 'aws/tests/fixtures/production-wallet-funding-settings-route-manifest-2026-11-02.json' });
  assert.equal(resolvePlannedMember(MEMBER, { root: ROOT, plan: PLAN }).ok, true);
  assert.ok(PLAN.order.indexOf('money-write-flag.mjs') < PLAN.order.indexOf(MEMBER));
  const inspect = { ...ENV, CHECKSOPS_PRODUCTION_DEPLOY_MODE: 'inspect', CHECKSOPS_PRODUCTION_OVERLAY_MEMBER: MEMBER };
  const ready = await run(inspect, { root: ROOT, inspectLive: liveFor(MEMBER, { sha256: LIVE, extra: ['money-write-flag.mjs'] }) });
  assert.equal(ready.state, 'READY');
  assert.equal(ready.mutation, false);
  assert.equal((await run(inspect, { root: ROOT, inspectLive: liveFor(MEMBER, { sha256: accepted, extra: ['money-write-flag.mjs'] }) })).state, 'ALREADY_ACCEPTED');
  // #1498's, #1512's and this manifest's own (staging-only) bytes are not a production pre-state.
  for (const notLive of [MONEY_WRITE_BYTES, NOOP_BYTES, DIAG_BYTES]) {
    await assert.rejects(
      run(inspect, { root: ROOT, inspectLive: liveFor(MEMBER, { sha256: notLive, extra: ['money-write-flag.mjs'] }) }),
      (error) => error.code === CODES.SOURCE_RECONCILIATION_REQUIRED,
      notLive,
    );
  }
  const source = fs.readFileSync(path.join(API, MEMBER), 'utf8');
  // Both refusals carry the diagnostic; the probes are SELECTs only.
  assert.equal((source.match(/diagnostic: await billingWriteDiagnostic\(client, \{ tenantId, userId, returned: /g) || []).length, 2);
  // The catalog probe list ends at its closing `]);`; the trigger diagnostic's no-op trial update follows it (its own
  // test below). Apart from comment lines and the event-kind labels the trigger probe reports (THEN 'UPDATE' END),
  // no probe writes.
  const probesAt = source.indexOf('const BILLING_DIAGNOSTIC_PROBES');
  const probes = source.slice(probesAt, source.indexOf('\n]);\n', probesAt))
    .replace(/^\s*\/\/.*$/gm, '').replace(/THEN '(INSERT|DELETE|UPDATE|TRUNCATE)' END/g, "THEN '' END");
  assert.doesNotMatch(probes, /\b(INSERT|UPDATE|DELETE|TRUNCATE|ALTER|GRANT|REVOKE|CREATE|DROP)\b/);
  assert.doesNotMatch(probes, /\bqual\b|with_check/);
  assert.ok(PLAN.notes.includes('Billing route diagnostic (2026-11-01'));
});

test('Billing trigger diagnostic (2026-11-01): REPLACE tenant-settings-handlers.mjs from the production live bytes, superseding the staging-only billing route diagnostic bytes, planning only', async () => {
  const REL = 'aws/tests/fixtures/production-billing-trigger-diagnostic-manifest-2026-11-01.json';
  const MEMBER = 'tenant-settings-handlers.mjs';
  const PREVIOUS = 'aws/tests/fixtures/production-release-lock-pin-manifest-2026-10-17.json';
  const LIVE = '9766306dfccffbb515c6dd1f0a329b91a407f53eb97c1ed148c9dcc5b9f24717';
  // The billing route diagnostic bytes (PR #1513): live in staging (overlay run 41345784259), never applied in production.
  const DIAG_BYTES = '2fd838410f41287f75181ec3597bde89f27144e466a7a8847128ef34cbbd18a1';
  const NOOP_BYTES = '976f8f14158757af0d1865da9bce70e5812a939502bdc2586209dfac67cccc65';
  const MONEY_WRITE_BYTES = 'c813c6dc5dac144f2d10d9409a4cb31cb47789080969e1c2e35f0579004d3caa';
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, REL), 'utf8'));
  assert.equal(manifest.workstream_id, 'billing-trigger-diagnostic');
  assert.equal(manifest.deploy_authorized, false);
  assert.match(manifest.authorization, /^Pending owner review/);
  assert.equal(manifest.live_lambda, FUNCTION_NAME);
  for (const evidence of ['add the trigger diagnostic', '41345784259', DIAG_BYTES, '#1513', 'ret:no/-', 'No SQL change', 'no ids']) assert.ok(manifest.notes.includes(evidence), evidence);
  // This manifest's recorded bytes (live in staging by overlay run 41348983031). The member has since moved on to
  // the billing policy diagnostic (2026-11-01, its own test below): its row keeps this manifest's production live
  // value and accepts main's newer bytes; this manifest keeps its recorded bytes.
  const TRIGGER_DIAG_BYTES = 'd57b15dc664a0a82fbbfa50beafe01861a8acf137204b66afa8bf218ab9e03b8';
  const accepted = sha(`aws/functions/api/${MEMBER}`);
  for (const other of [LIVE, DIAG_BYTES, NOOP_BYTES, MONEY_WRITE_BYTES, TRIGGER_DIAG_BYTES]) assert.notEqual(accepted, other);
  assert.deepEqual(Object.keys(manifest.members), [MEMBER]);
  assert.deepEqual(manifest.members[MEMBER], { live_sha256: LIVE, accepted_sha256: TRIGGER_DIAG_BYTES, operation: 'replace', previous_manifest: PREVIOUS });
  assert.deepEqual(PLAN.members[MEMBER], { operation: 'replace', accepted_sha256: accepted, expected_live_sha256: LIVE, sql_before: null, manifest: 'aws/tests/fixtures/production-wallet-funding-settings-route-manifest-2026-11-02.json' });
  assert.equal(resolvePlannedMember(MEMBER, { root: ROOT, plan: PLAN }).ok, true);
  assert.ok(PLAN.order.indexOf('money-write-flag.mjs') < PLAN.order.indexOf(MEMBER));
  const inspect = { ...ENV, CHECKSOPS_PRODUCTION_DEPLOY_MODE: 'inspect', CHECKSOPS_PRODUCTION_OVERLAY_MEMBER: MEMBER };
  const ready = await run(inspect, { root: ROOT, inspectLive: liveFor(MEMBER, { sha256: LIVE, extra: ['money-write-flag.mjs'] }) });
  assert.equal(ready.state, 'READY');
  assert.equal(ready.mutation, false);
  assert.equal((await run(inspect, { root: ROOT, inspectLive: liveFor(MEMBER, { sha256: accepted, extra: ['money-write-flag.mjs'] }) })).state, 'ALREADY_ACCEPTED');
  // #1498's, #1512's, #1513's and this manifest's own (staging-only) bytes are not a production pre-state.
  for (const notLive of [MONEY_WRITE_BYTES, NOOP_BYTES, DIAG_BYTES, TRIGGER_DIAG_BYTES]) {
    await assert.rejects(
      run(inspect, { root: ROOT, inspectLive: liveFor(MEMBER, { sha256: notLive, extra: ['money-write-flag.mjs'] }) }),
      (error) => error.code === CODES.SOURCE_RECONCILIATION_REQUIRED,
      notLive,
    );
  }
  const source = fs.readFileSync(path.join(API, MEMBER), 'utf8');
  assert.equal((source.match(/diagnostic: await billingWriteDiagnostic\(client, \{ tenantId, userId, returned: /g) || []).length, 2);
  // The trigger and rule probes read catalog names and flags, never a function body or a rule definition.
  assert.match(source, /\['triggers', `SELECT /);
  assert.match(source, /\['rules', `SELECT /);
  assert.match(source, /WHERE t\.tgrelid = 'public\.tenant_billing_accounts'::regclass AND NOT t\.tgisinternal/);
  // The one write is the no-op trial, flagged and bound by parameter, always rolled back to its own savepoint.
  const diagnostic = source.slice(source.indexOf('export const billingWriteDiagnostic'), source.indexOf('const loadAuthorization'));
  assert.equal((diagnostic.match(/\bUPDATE public\.tenant_billing_accounts\b/g) || []).length, 1);
  assert.match(diagnostic, /await client\.query\('SAVEPOINT billing_diag_trial_update'\);\s*try \{\s*await setMoneyWriteFlag\(client\);\s*const result = await client\.query\(\s*'UPDATE public\.tenant_billing_accounts SET updated_at = updated_at WHERE tenant_id = \$1::uuid RETURNING 1',\s*\[tenantId\],\s*\);/);
  assert.match(diagnostic, /await client\.query\('ROLLBACK TO SAVEPOINT billing_diag_trial_update'\);/);
  assert.doesNotMatch(source, /RELEASE SAVEPOINT billing_diag_trial_update/);
  assert.doesNotMatch(source, /session_replication_role/);
  assert.ok(PLAN.notes.includes('Billing trigger diagnostic (2026-11-01'));
});

test('Billing policy diagnostic (2026-11-01): REPLACE tenant-settings-handlers.mjs from the production live bytes, superseding the staging-only billing trigger diagnostic bytes, planning only', async () => {
  const REL = 'aws/tests/fixtures/production-billing-policy-diagnostic-manifest-2026-11-01.json';
  const MEMBER = 'tenant-settings-handlers.mjs';
  const PREVIOUS = 'aws/tests/fixtures/production-release-lock-pin-manifest-2026-10-17.json';
  const LIVE = '9766306dfccffbb515c6dd1f0a329b91a407f53eb97c1ed148c9dcc5b9f24717';
  // The billing trigger diagnostic bytes (PR #1514): live in staging (overlay run 41348983031), never applied in production.
  const TRIGGER_DIAG_BYTES = 'd57b15dc664a0a82fbbfa50beafe01861a8acf137204b66afa8bf218ab9e03b8';
  const DIAG_BYTES = '2fd838410f41287f75181ec3597bde89f27144e466a7a8847128ef34cbbd18a1';
  const NOOP_BYTES = '976f8f14158757af0d1865da9bce70e5812a939502bdc2586209dfac67cccc65';
  const MONEY_WRITE_BYTES = 'c813c6dc5dac144f2d10d9409a4cb31cb47789080969e1c2e35f0579004d3caa';
  // This manifest's recorded bytes (live in staging, #1515). The member has since moved on to the wallet funding
  // settings route (2026-11-02, its own test below): its row keeps this manifest's production live value and
  // accepts main's newer bytes; this manifest keeps its recorded bytes.
  const POLICY_DIAG_BYTES = '12aff321a2d703e1c45c3cd0cf3751ff051888332ce01b0570dadfe05458de58';
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, REL), 'utf8'));
  assert.equal(manifest.workstream_id, 'billing-policy-diagnostic');
  assert.equal(manifest.deploy_authorized, false);
  assert.match(manifest.authorization, /^Pending owner review/);
  assert.equal(manifest.live_lambda, FUNCTION_NAME);
  for (const evidence of ['add the policy diagnostic', '41348983031', TRIGGER_DIAG_BYTES, '#1514', 'rules:none trial:0', 'No SQL change', 'no ids']) assert.ok(manifest.notes.includes(evidence), evidence);
  const accepted = sha(`aws/functions/api/${MEMBER}`);
  for (const other of [LIVE, TRIGGER_DIAG_BYTES, DIAG_BYTES, NOOP_BYTES, MONEY_WRITE_BYTES, POLICY_DIAG_BYTES]) assert.notEqual(accepted, other);
  assert.deepEqual(Object.keys(manifest.members), [MEMBER]);
  assert.deepEqual(manifest.members[MEMBER], { live_sha256: LIVE, accepted_sha256: POLICY_DIAG_BYTES, operation: 'replace', previous_manifest: PREVIOUS });
  assert.deepEqual(PLAN.members[MEMBER], { operation: 'replace', accepted_sha256: accepted, expected_live_sha256: LIVE, sql_before: null, manifest: 'aws/tests/fixtures/production-wallet-funding-settings-route-manifest-2026-11-02.json' });
  assert.equal(resolvePlannedMember(MEMBER, { root: ROOT, plan: PLAN }).ok, true);
  assert.ok(PLAN.order.indexOf('money-write-flag.mjs') < PLAN.order.indexOf(MEMBER));
  const inspect = { ...ENV, CHECKSOPS_PRODUCTION_DEPLOY_MODE: 'inspect', CHECKSOPS_PRODUCTION_OVERLAY_MEMBER: MEMBER };
  const ready = await run(inspect, { root: ROOT, inspectLive: liveFor(MEMBER, { sha256: LIVE, extra: ['money-write-flag.mjs'] }) });
  assert.equal(ready.state, 'READY');
  assert.equal(ready.mutation, false);
  assert.equal((await run(inspect, { root: ROOT, inspectLive: liveFor(MEMBER, { sha256: accepted, extra: ['money-write-flag.mjs'] }) })).state, 'ALREADY_ACCEPTED');
  for (const notLive of [MONEY_WRITE_BYTES, NOOP_BYTES, DIAG_BYTES, TRIGGER_DIAG_BYTES, POLICY_DIAG_BYTES]) {
    await assert.rejects(
      run(inspect, { root: ROOT, inspectLive: liveFor(MEMBER, { sha256: notLive, extra: ['money-write-flag.mjs'] }) }),
      (error) => error.code === CODES.SOURCE_RECONCILIATION_REQUIRED,
      notLive,
    );
  }
  const source = fs.readFileSync(path.join(API, MEMBER), 'utf8');
  assert.equal((source.match(/diagnostic: await billingWriteDiagnostic\(client, \{ tenantId, userId, returned: /g) || []).length, 2);
  // The policy, trigger-function and overload probes read catalog names, flags and sha256 prefixes, never the
  // expression or function text.
  assert.match(source, /\['policy_detail', `SELECT /);
  assert.match(source, /\['trigger_fn_detail', `SELECT /);
  assert.match(source, /\['fn_overloads', `SELECT /);
  assert.match(source, /'qual_sha256', left\(encode\(sha256\(convert_to\(pg_get_expr\(p\.polqual, p\.polrelid\), 'UTF8'\)\), 'hex'\), 12\)/);
  assert.match(source, /'check_sha256', left\(encode\(sha256\(convert_to\(pg_get_expr\(p\.polwithcheck, p\.polrelid\), 'UTF8'\)\), 'hex'\), 12\)/);
  assert.match(source, /'prosrc_sha256', left\(encode\(sha256\(convert_to\(p\.prosrc, 'UTF8'\)\), 'hex'\), 12\)/);
  assert.doesNotMatch(source, /'(qual|check|expr|body|prosrc|definition)', pg_get_expr|'(body|prosrc|source)', p\.prosrc/);
  // The lock probe is a SELECT ... FOR UPDATE of this tenant's row, bound by parameter, always rolled back.
  const diagnostic = source.slice(source.indexOf('export const billingWriteDiagnostic'), source.indexOf('const loadAuthorization'));
  assert.match(diagnostic, /await client\.query\('SAVEPOINT billing_diag_lock_probe'\);\s*try \{\s*const row = \(await client\.query\(\s*'SELECT count\(\*\)::int AS v FROM \(SELECT 1 FROM public\.tenant_billing_accounts WHERE tenant_id = \$1::uuid FOR UPDATE\) s',\s*\[tenantId\],\s*\)\)\.rows\?\.\[0\];/);
  assert.match(diagnostic, /await client\.query\('ROLLBACK TO SAVEPOINT billing_diag_lock_probe'\);/);
  assert.doesNotMatch(source, /RELEASE SAVEPOINT billing_diag_lock_probe/);
  // Still one write in the diagnostic: the no-op trial.
  assert.equal((diagnostic.match(/\bUPDATE public\.tenant_billing_accounts\b/g) || []).length, 1);
  assert.doesNotMatch(source, /session_replication_role/);
  assert.ok(PLAN.notes.includes('Billing policy diagnostic (2026-11-01'));
});

test('Payee bank-add verified guard (finding 18, SQL 138 API half): REPLACE providers/payees/handlers.mjs from the Moov payees applied bytes, planning only', async () => {
  const REL = 'aws/tests/fixtures/production-payee-bank-add-verified-guard-manifest-2026-11-01.json';
  const MEMBER = 'providers/payees/handlers.mjs';
  const PREVIOUS = 'aws/tests/fixtures/production-moov-payees-manifest-2026-10-23.json';
  const APPLIED = JSON.parse(fs.readFileSync(path.join(ROOT, 'aws/tests/fixtures/production-moov-payees-applied-manifest-2026-10-24.json'), 'utf8'));
  // The bytes the Moov payees production overlay applied (run 40140113163): what the previous manifest accepted.
  const LIVE = '8b44e120a8d9b611c1892a7b4e7e9dce2fb5950287d1ccba50c8215b2357992d';
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, REL), 'utf8'));
  assert.equal(manifest.workstream_id, 'payee-bank-add-verified-guard');
  assert.equal(manifest.deploy_authorized, false);
  assert.match(manifest.authorization, /^Pending owner review/);
  assert.equal(manifest.live_lambda, FUNCTION_NAME);
  for (const evidence of ['finding 18', 'SQL 138', 'already_verified', '40140113163', 'No SQL change']) assert.ok(manifest.notes.includes(evidence), evidence);
  assert.equal(APPLIED.members[MEMBER].accepted_sha256, LIVE);
  assert.equal(JSON.parse(fs.readFileSync(path.join(ROOT, PREVIOUS), 'utf8')).members[MEMBER].accepted_sha256, LIVE);
  const accepted = sha(`aws/functions/api/${MEMBER}`);
  assert.notEqual(accepted, LIVE);
  assert.deepEqual(Object.keys(manifest.members), [MEMBER]);
  assert.deepEqual(manifest.members[MEMBER], { live_sha256: LIVE, accepted_sha256: accepted, operation: 'replace', previous_manifest: PREVIOUS });
  assert.deepEqual(PLAN.members[MEMBER], { operation: 'replace', accepted_sha256: accepted, expected_live_sha256: LIVE, sql_before: null, manifest: REL });
  assert.equal(resolvePlannedMember(MEMBER, { root: ROOT, plan: PLAN }).ok, true);
  const inspect = { ...ENV, CHECKSOPS_PRODUCTION_DEPLOY_MODE: 'inspect', CHECKSOPS_PRODUCTION_OVERLAY_MEMBER: MEMBER };
  const ready = await run(inspect, { root: ROOT, inspectLive: liveFor(MEMBER, { sha256: LIVE }) });
  assert.equal(ready.state, 'READY');
  assert.equal(ready.mutation, false);
  assert.equal((await run(inspect, { root: ROOT, inspectLive: liveFor(MEMBER, { sha256: accepted }) })).state, 'ALREADY_ACCEPTED');
  await assert.rejects(
    run(inspect, { root: ROOT, inspectLive: liveFor(MEMBER, { sha256: 'c'.repeat(64) }) }),
    (error) => error.code === CODES.SOURCE_RECONCILIATION_REQUIRED,
  );
  // The guard: bank add refuses a verified payee before its first provider call.
  const source = fs.readFileSync(path.join(API, MEMBER), 'utf8');
  const bankAdd = source.slice(source.indexOf('async function publicBankAdd'), source.indexOf('async function publicBankVerify'));
  assert.ok(bankAdd.indexOf("if (rec.verified_at) return fail('already_verified'") < bankAdd.indexOf('readPayeeLive('));
  assert.ok(PLAN.notes.includes('Payee bank-add verified guard (2026-11-01, security audit finding 18'));
});

test('Money step-up window (finding 7): REPLACE moov-fund-authz.mjs then checkalt-authz.mjs from the third rebuild bytes, planning only', async () => {
  const REL = 'aws/tests/fixtures/production-money-stepup-window-manifest-2026-10-31.json';
  const FUND = 'providers/production/moov-fund-authz.mjs';
  const CHECKALT = 'providers/production/checkalt-authz.mjs';
  const PREVIOUS = {
    [FUND]: 'aws/tests/fixtures/production-moov-wallet-fund-manifest-2026-10-13.json',
    [CHECKALT]: 'aws/tests/fixtures/production-release-lock-pin-manifest-2026-10-17.json',
  };
  // The bytes the third full-package production rebuild put live (run 39669873076 of main 008af40e2):
  // what each previous manifest accepted, unchanged on main until this change.
  const LIVE = {
    [FUND]: '290da0d4c085cfc93b849d33ec8606f61f48f128c14a17ddf484f69b9c7c7afb',
    [CHECKALT]: '259802f8f0af515d75b139f8bf6a4bbe24a9d7b9ae12b11b3eeae879b7107c71',
  };
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, REL), 'utf8'));
  assert.equal(manifest.workstream_id, 'money-stepup-window');
  assert.equal(manifest.deploy_authorized, false);
  assert.match(manifest.authorization, /^Pending owner review/);
  assert.equal(manifest.live_lambda, FUNCTION_NAME);
  for (const evidence of ['finding 7', '15 minutes', '39669873076', '008af40e2', 'totp_required', 'step_up_required', 'No SQL change']) {
    assert.ok(manifest.notes.includes(evidence), evidence);
  }
  // The third production rebuild (now history[2]; the fourth section accepts inspect 41463084601).
  const rebuildPlan = JSON.parse(fs.readFileSync(path.join(ROOT, 'ops/deployment-guard/lambda-rebuild-plan.json'), 'utf8')).environments.production;
  const rebuild = { ...rebuildPlan.history[2], history: rebuildPlan.history.slice(0, 2) };
  assert.equal(rebuild.applied.run_id, '39669873076');
  assert.equal(rebuild.applied.state, 'VERIFIED');
  assert.equal(rebuild.applied.main_commit, '008af40e2465eb68fdfeab72eaf06f2efb1d5b45');
  assert.deepEqual(Object.keys(manifest.members), [FUND, CHECKALT]);
  for (const member of [FUND, CHECKALT]) {
    const accepted = sha(`aws/functions/api/${member}`);
    assert.notEqual(accepted, LIVE[member], member);
    assert.equal(JSON.parse(fs.readFileSync(path.join(ROOT, PREVIOUS[member]), 'utf8')).members[member].accepted_sha256, LIVE[member], member);
    assert.deepEqual(manifest.members[member], { live_sha256: LIVE[member], accepted_sha256: accepted, operation: 'replace', previous_manifest: PREVIOUS[member] }, member);
    assert.deepEqual(PLAN.members[member], { operation: 'replace', accepted_sha256: accepted, expected_live_sha256: LIVE[member], sql_before: null, manifest: REL }, member);
    assert.equal(resolvePlannedMember(member, { root: ROOT, plan: PLAN }).ok, true, member);
    const inspect = { ...ENV, CHECKSOPS_PRODUCTION_DEPLOY_MODE: 'inspect', CHECKSOPS_PRODUCTION_OVERLAY_MEMBER: member };
    const ready = await run(inspect, { root: ROOT, inspectLive: liveFor(member, { sha256: LIVE[member] }) });
    assert.equal(ready.state, 'READY', member);
    assert.equal(ready.mutation, false, member);
    assert.equal((await run(inspect, { root: ROOT, inspectLive: liveFor(member, { sha256: accepted }) })).state, 'ALREADY_ACCEPTED', member);
    await assert.rejects(
      run(inspect, { root: ROOT, inspectLive: liveFor(member, { sha256: 'c'.repeat(64) }) }),
      (error) => error.code === CODES.SOURCE_RECONCILIATION_REQUIRED,
      member,
    );
  }
  // checkalt-authz.mjs imports the window from moov-fund-authz.mjs at load: moov-fund-authz.mjs goes first.
  assert.ok(localImports(fs.readFileSync(path.join(API, CHECKALT), 'utf8'), CHECKALT).includes(FUND));
  assert.ok(PLAN.order.indexOf(FUND) < PLAN.order.indexOf(CHECKALT));
  assert.match(fs.readFileSync(path.join(API, FUND), 'utf8'), /export const FINANCIAL_STEPUP_MAX_AGE_SECONDS = 15 \* 60;/);
  assert.match(fs.readFileSync(path.join(API, CHECKALT), 'utf8'), /AND \$\{financialStepUpFreshSql\(5\)\}/);
  assert.ok(PLAN.notes.includes('Money step-up window (2026-10-31, security audit finding 7, pending owner review'));
});

test('Billing database errors redacted (finding 25): tenant-billing-engine.mjs REPLACE from the send-fee billing applied bytes, SQL 120 still first, applied 2026-10-31', async () => {
  const MEMBER = 'tenant-billing-engine.mjs';
  const MANIFEST_REL = BILLING_DB_ERROR_REDACTION_REL;
  const PREVIOUS = 'aws/tests/fixtures/production-billing-send-fee-events-applied-manifest-2026-10-27.json';
  // tenant-billing-engine.mjs as the send-fee billing production run 40577608750 applied it.
  const SEND_FEE_APPLIED_BYTES = 'bccffbe7aa9b21d3052a832f1d2c4b9ec4b333b1727156773b1ac034be96860c';
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, MANIFEST_REL), 'utf8'));
  // The bytes the finding 25 apply put live (its record); main has since moved on to the money-write flag.
  const accepted = JSON.parse(fs.readFileSync(path.join(ROOT, BILLING_DB_ERROR_REDACTION_APPLIED_REL), 'utf8')).members[MEMBER].accepted_sha256;
  assert.notEqual(accepted, sha(`aws/functions/api/${MEMBER}`));
  assert.notEqual(accepted, SEND_FEE_APPLIED_BYTES);
  assert.equal(manifest.workstream_id, 'billing-db-error-redaction');
  assert.equal(manifest.deploy_authorized, false);
  assert.match(manifest.authorization, /^Pending owner review/);
  assert.match(manifest.notes, /finding 25/);
  assert.deepEqual(manifest.members, { [MEMBER]: { live_sha256: SEND_FEE_APPLIED_BYTES, accepted_sha256: accepted, operation: 'replace', previous_manifest: PREVIOUS } });
  assert.equal(JSON.parse(fs.readFileSync(path.join(ROOT, PREVIOUS), 'utf8')).members[MEMBER].accepted_sha256, SEND_FEE_APPLIED_BYTES);
  // Applied 2026-10-31 (production run 41227499349): the record names the runs and the verified state; the row
  // records the applied bytes live and names the record.
  const applied = JSON.parse(fs.readFileSync(path.join(ROOT, BILLING_DB_ERROR_REDACTION_APPLIED_REL), 'utf8'));
  assert.equal(applied.workstream_id, 'billing-db-error-redaction-applied');
  assert.equal(applied.deploy_authorized, false);
  assert.match(applied.authorization, /^Record only/);
  assert.equal(applied.live_lambda, 'checksops-production-prep-api');
  for (const evidence of [
    'run 41223836219', 'run 41223964144', 'run 41224109079', 'run 41224111276', 'run 41227499349', 'job 124614599777', '#1482', '276af746', '#1488',
    '"DEPLOY tenant-billing-engine.mjs TO PRODUCTION"', 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/41223964144',
    '2c00a18767e852ab9c57d5e97087224df87ac9e4', 'c58c394078bc2462e1ee7c96ae756a03b2114dd2', 'ZOEV957sqD2oNWTJ9C7cYwviuT0a+JIqkT1xl+XDiVk=',
    '07c4efde-ad8d-4b90-9f6f-1d9a931518dd', 'pOltcVT66IPbtWJR0R+LlDBZcNiggUDtAyLi/ZM19nM=', '509517d7-9aa2-46ca-bc94-73d7b31d375d',
    '398d8f2a-212d-4579-802c-7c88df7a8184', 'VERIFIED', 'SQL 120', 'finding 25', 'Not verified',
  ]) {
    assert.ok(applied.notes.includes(evidence), evidence);
  }
  assert.deepEqual(applied.members, { [MEMBER]: { live_sha256: accepted, accepted_sha256: accepted, operation: 'replace', previous_manifest: MANIFEST_REL } });
  // The row then moved on to the money-write flag REPLACE (finding 14 step 1), which starts from these bytes.
  assertMovedToMoneyWrite(MEMBER, { live: accepted, previous: BILLING_DB_ERROR_REDACTION_APPLIED_REL });
  // (SQL 152 since the usage fees plan, 2026-11-10, moved the row on; SQL 152 needs SQL 120.)
  assert.equal(PLAN.members[MEMBER].sql_before, (laterPlan(MEMBER)?.sql ?? 'aws/workflows/sql/120_usage_events_at_approval_and_send.sql'));
  assert.ok(PLAN.notes.includes('Billing database errors redacted tenant-billing-engine.mjs applied 2026-10-31 (production run 41227499349'));
  // The one new import (data.mjs, for sanitizeLogText) is a member recorded live (the public partner codes'
  // applied bytes, which export it; the planned auth.email() REPLACE keeps the export).
  const source = fs.readFileSync(path.join(API, MEMBER), 'utf8');
  assert.ok(localImports(source, MEMBER).includes('data.mjs'));
  // (Since 2026-10-31 data.mjs is the auth.email() bytes, production run 41234874570, since overlay run 42284228921
  // the login MFA bytes, since production run 42323230515 the incoming transfers bytes, and since production run
  // 43353745389 main's bytes; sanitizeLogText is in all four.)
  assert.equal(PLAN_PRE_SQL177.members['data.mjs'].expected_live_sha256, sql177Main('data.mjs'));
  assert.equal(JSON.parse(fs.readFileSync(path.join(ROOT, PUBLIC_PARTNER_CODES_APPLIED_REL), 'utf8')).members['data.mjs'].live_sha256, PUBLIC_PARTNER_CODES_BYTES);
  assert.match(fs.readFileSync(path.join(API, 'data.mjs'), 'utf8'), /export const sanitizeLogText/);
  assert.equal(resolvePlannedMember(MEMBER, { root: ROOT, plan: PLAN }).ok, true);
  const inspect = { ...ENV, CHECKSOPS_PRODUCTION_DEPLOY_MODE: 'inspect', CHECKSOPS_PRODUCTION_OVERLAY_MEMBER: MEMBER };
  // Before the apply, the planned row read READY on the bytes production held (production inspect run 41224111276).
  const before = structuredClone(PLAN);
  before.members[MEMBER] = { ...before.members[MEMBER], expected_live_sha256: SEND_FEE_APPLIED_BYTES, manifest: MANIFEST_REL };
  const ready = await run(inspect, { root: ROOT, plan: before, inspectLive: liveFor(MEMBER, { plan: before, sha256: SEND_FEE_APPLIED_BYTES }) });
  assert.equal(ready.state, 'READY');
  assert.equal(ready.mutation, false);
  // The applied bytes were the money-write flag REPLACE's starting point; the fourth production rebuild (apply
  // 41469896446) then put the money-write bytes live, and the fee pull savepoints REPLACE (2026-11-06) started from
  // those and was applied (production run 42303279340): main's bytes are done, and the money-write bytes and the
  // finding 25 applied bytes are now a reconciliation stop like anything older.
  const moneyWriteBytes = MONEY_WRITE_FLAG.members[MEMBER].accepted_sha256;
  const done = await run(inspect, { root: ROOT, inspectLive: liveFor(MEMBER, { sha256: sha(`aws/functions/api/${MEMBER}`) }) });
  assert.equal(done.state, 'ALREADY_ACCEPTED');
  assert.equal(done.mutation, false);
  // The pre-apply bccffbe7 bytes, the finding 25 applied bytes, the money-write bytes, or anything else, live: a
  // reconciliation stop, never an apply.
  for (const other of [SEND_FEE_APPLIED_BYTES, accepted, moneyWriteBytes, 'c'.repeat(64)]) {
    await assert.rejects(
      run(inspect, { root: ROOT, inspectLive: liveFor(MEMBER, { sha256: other }) }),
      (error) => error.code === CODES.SOURCE_RECONCILIATION_REQUIRED,
      other,
    );
  }
  assert.doesNotMatch(source, /detail:\s*error\.message/);
  assert.match(source, /export const logBillingDbFailure/);
});

test('Wallet funding settings route (2026-11-02): REPLACE tenant-settings-handlers.mjs from the production live bytes and app-services.mjs from its applied e-sign bytes, the handlers first, planning only', async () => {
  const REL = 'aws/tests/fixtures/production-wallet-funding-settings-route-manifest-2026-11-02.json';
  const HANDLERS = 'tenant-settings-handlers.mjs';
  const ROUTER = 'app-services.mjs';
  const LIVE_HANDLERS = '9766306dfccffbb515c6dd1f0a329b91a407f53eb97c1ed148c9dcc5b9f24717';
  const LIVE_ROUTER = 'dd6e1797dc00dc2beaf15585b481c76a33c415212e7be5d2efe3fd170d48121e';
  // The billing policy diagnostic bytes (PR #1515): live in staging, never applied in production.
  const POLICY_DIAG_BYTES = '12aff321a2d703e1c45c3cd0cf3751ff051888332ce01b0570dadfe05458de58';
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, REL), 'utf8'));
  assert.equal(manifest.workstream_id, 'wallet-funding-settings-route');
  assert.equal(manifest.deploy_authorized, false);
  assert.match(manifest.authorization, /^Pending owner review/);
  assert.equal(manifest.live_lambda, FUNCTION_NAME);
  for (const evidence of ["Couldn't save target wallet balance", '41387219884', 'save-tenant-wallet-funding-settings', 'table_not_allowlisted', 'wallet_funding_update_not_applied', 'request.money_write', 'No SQL change', 'No release-lock change']) {
    assert.ok(manifest.notes.includes(evidence), evidence);
  }
  assert.deepEqual(Object.keys(manifest.members), [HANDLERS, ROUTER]);
  const acceptedHandlers = sha(`aws/functions/api/${HANDLERS}`);
  // The wallet funding router bytes as this manifest recorded them; main has since moved on (the public demo
  // request, 2026-11-05, REPLACEs them), checked below.
  const acceptedRouter = manifest.members[ROUTER].accepted_sha256;
  assert.notEqual(acceptedRouter, sha(`aws/functions/api/${ROUTER}`));
  for (const other of [LIVE_HANDLERS, POLICY_DIAG_BYTES]) assert.notEqual(acceptedHandlers, other);
  assert.notEqual(acceptedRouter, LIVE_ROUTER);
  // Each REPLACE starts from the bytes its previous manifest accepted: production's live handlers bytes and the
  // applied Mortgage Desk e-sign router bytes.
  assert.deepEqual(manifest.members[HANDLERS], { live_sha256: LIVE_HANDLERS, accepted_sha256: acceptedHandlers, operation: 'replace', previous_manifest: 'aws/tests/fixtures/production-release-lock-pin-manifest-2026-10-17.json' });
  assert.deepEqual(manifest.members[ROUTER], { live_sha256: LIVE_ROUTER, accepted_sha256: acceptedRouter, operation: 'replace', previous_manifest: 'aws/tests/fixtures/production-mortgage-desk-esign-applied-manifest-2026-10-28.json' });
  for (const member of [HANDLERS, ROUTER]) {
    const entry = manifest.members[member];
    assert.equal(JSON.parse(fs.readFileSync(path.join(ROOT, entry.previous_manifest), 'utf8')).members[member].accepted_sha256, entry.live_sha256, member);
    if (member === ROUTER) {
      // The fourth production rebuild (apply 41469896446) put these accepted bytes live; the public demo request
      // REPLACEd them (production run 42105010522, 2026-11-05, recorded applied), and the external disbursement record
      // REPLACEd those applied bytes (production run 42879179121, 2026-11-10, recorded applied): main's bytes accepted
      // and expected live, the applied record named. (Since then the transfer to bank plan, planning only, REPLACEs those
      // applied bytes; the row is read as it stood before it.)
      const demo = JSON.parse(fs.readFileSync(path.join(ROOT, 'aws/tests/fixtures/production-public-demo-request-manifest-2026-11-05.json'), 'utf8')).members[member];
      assert.equal(demo.live_sha256, entry.accepted_sha256, member);
      assert.equal(demo.accepted_sha256, DEMO_REQUEST_ROUTER_BYTES, member);
      assert.deepEqual(PLAN_PRE_T2B.members[member], { operation: 'replace', accepted_sha256: t2bApplied(member), expected_live_sha256: EXTERNAL_DISBURSEMENT_ROUTER_BYTES, sql_before: null, manifest: EXTERNAL_DISBURSEMENT_APPLIED_REL }, member);
    } else {
      assert.deepEqual(PLAN.members[member], { operation: 'replace', accepted_sha256: entry.accepted_sha256, expected_live_sha256: entry.live_sha256, sql_before: null, manifest: REL }, member);
    }
    assert.equal(resolvePlannedMember(member, { root: ROOT, plan: PLAN }).ok, true, member);
  }
  // The router imports the new handler name statically, so the handlers come first in order, after what they
  // import (data.mjs, tenant-email-domain.mjs, the money-write flag ADD), and the Desk e-sign trio stays adjacent.
  assert.ok(localImports(fs.readFileSync(path.join(API, ROUTER), 'utf8'), ROUTER).includes(HANDLERS));
  assert.match(fs.readFileSync(path.join(API, ROUTER), 'utf8'), /handleSaveTenantWalletFundingSettings,\n\} from '\.\/tenant-settings-handlers\.mjs';/);
  assert.ok(PLAN.order.indexOf(HANDLERS) < PLAN.order.indexOf(ROUTER));
  for (const dep of localImports(fs.readFileSync(path.join(API, HANDLERS), 'utf8'), HANDLERS).filter((name) => PLAN.members[name])) {
    assert.ok(PLAN.order.indexOf(dep) < PLAN.order.indexOf(HANDLERS), dep);
  }
  assert.equal(PLAN.order.indexOf('tenant-email-domain.mjs') + 1, PLAN.order.indexOf(HANDLERS));
  // (Order and workflow as they stood before the ACH authorization route plan (2026-11-19, planning only), whose ADD comes
  // just before the router.)
  assert.equal(PLAN_PRE_ACH.order.indexOf('tenant-management-v2.mjs') + 1, PLAN_PRE_ACH.order.indexOf(ROUTER));
  assert.ok(WORKFLOW_PRE_ACH.includes(`          - tenant-email-domain.mjs\n          - ${HANDLERS}\n          - mortgage-desk-esign.mjs\n          - tenant-management-v2.mjs\n          - ${ROUTER}\n`));
  // Inspect: each member READY from its recorded pre-state, ALREADY_ACCEPTED at the accepted bytes; the
  // superseded staging-only policy diagnostic bytes are not a production pre-state.
  const inspect = (member) => ({ ...ENV, CHECKSOPS_PRODUCTION_DEPLOY_MODE: 'inspect', CHECKSOPS_PRODUCTION_OVERLAY_MEMBER: member });
  const readyHandlers = await run(inspect(HANDLERS), { root: ROOT, inspectLive: liveFor(HANDLERS, { sha256: LIVE_HANDLERS }) });
  assert.equal(readyHandlers.state, 'READY');
  assert.equal(readyHandlers.mutation, false);
  assert.equal((await run(inspect(HANDLERS), { root: ROOT, inspectLive: liveFor(HANDLERS, { sha256: acceptedHandlers }) })).state, 'ALREADY_ACCEPTED');
  await assert.rejects(
    run(inspect(HANDLERS), { root: ROOT, inspectLive: liveFor(HANDLERS, { sha256: POLICY_DIAG_BYTES }) }),
    (error) => error.code === CODES.SOURCE_RECONCILIATION_REQUIRED,
  );
  // The router row has moved on (the public demo request, applied 2026-11-05, then the external disbursement record,
  // applied 2026-11-10): main's bytes are live and accepted (ALREADY_ACCEPTED); the applied demo request bytes, the
  // wallet funding bytes the fourth production rebuild put live and the pre-rebuild bytes are reconciliation stops.
  // Before the external disbursement apply, the applied demo request bytes were its pre-state (READY).
  for (const other of [LIVE_ROUTER, acceptedRouter, DEMO_REQUEST_ROUTER_BYTES]) {
    await assert.rejects(
      run(inspect(ROUTER), { root: ROOT, inspectLive: liveFor(ROUTER, { sha256: other }) }),
      (error) => error.code === CODES.SOURCE_RECONCILIATION_REQUIRED,
      other,
    );
  }
  const beforeExternalDisbursement = externalDisbursementPre(structuredClone(PLAN));
  const readyRouter = await run(inspect(ROUTER), { root: ROOT, plan: beforeExternalDisbursement, inspectLive: liveFor(ROUTER, { sha256: DEMO_REQUEST_ROUTER_BYTES, plan: beforeExternalDisbursement }) });
  assert.equal(readyRouter.state, 'READY');
  assert.equal(readyRouter.mutation, false);
  assert.equal((await run(inspect(ROUTER), { root: ROOT, inspectLive: liveFor(ROUTER, { sha256: sha(`aws/functions/api/${ROUTER}`) }) })).state, 'ALREADY_ACCEPTED');
  // Apply: the router is refused while the handlers are not yet the accepted bytes (its import would not link) ...
  await assert.rejects(
    run(applyEnv(ROUTER), applyDeps(ROUTER, { pending: [HANDLERS] }).deps),
    (error) => error.code === CODES.DEPLOYMENT_COLLISION,
  );
  // ... the handlers REPLACE applies over the live production bytes ...
  const { deps: replaceDeps, calls } = applyDeps(HANDLERS);
  const replaced = await run(applyEnv(HANDLERS), replaceDeps);
  assert.equal(replaced.mutation, false);
  assert.deepEqual(calls.receipt.owned_member_ops, { replace: [HANDLERS], add: [] });
  // ... and the router then links.
  const router = await run(applyEnv(ROUTER), applyDeps(ROUTER).deps);
  assert.equal(router.mutation, false);
  // The bytes: one flagged upsert of the money table in the handlers, the route registered and dispatched, and
  // the generic write route still refusing the table.
  const source = fs.readFileSync(path.join(API, HANDLERS), 'utf8');
  assert.equal((source.match(/INSERT INTO public\.tenant_wallet_funding_settings/g) || []).length, 1);
  const save = source.slice(source.indexOf('export const saveTenantWalletFundingSettings'), source.indexOf('export const runSaveTenantWalletFundingSettings'));
  assert.ok(save.indexOf('await setMoneyWriteFlag(client);') > 0);
  assert.ok(save.indexOf('await setMoneyWriteFlag(client);') < save.indexOf('INSERT INTO public.tenant_wallet_funding_settings'));
  assert.match(save, /ON CONFLICT \(tenant_id\) DO UPDATE SET /);
  assert.match(save, /error: 'wallet_funding_update_not_applied'/);
  assert.match(source, /export const handleSaveTenantWalletFundingSettings = withSettingsWrite\(runSaveTenantWalletFundingSettings\);/);
  const routerSource = fs.readFileSync(path.join(API, ROUTER), 'utf8');
  assert.match(routerSource, /^  'save-tenant-wallet-funding-settings',$/m);
  assert.match(routerSource, /case 'save-tenant-wallet-funding-settings':\n\s+return handleSaveTenantWalletFundingSettings\(event\);/);
  const allowlist = fs.readFileSync(path.join(API, 'write-allowlist.mjs'), 'utf8');
  assert.doesNotMatch(allowlist.slice(0, allowlist.indexOf('export const FINANCIAL_OR_PROVIDER_TABLES')), /tenant_wallet_funding_settings/);
  assert.ok(PLAN.notes.includes('Wallet funding settings route (2026-11-02'));
});

test('Money-write flag (finding 14 step 1, 2026-10-31): ADD money-write-flag.mjs before its first importer, REPLACE seven members from their recorded bytes, planning only', async () => {
  const ADD = 'money-write-flag.mjs';
  const REPLACES = [
    'providers/production/moov-wallet-sync.mjs',
    'providers/parity/moov-functions.mjs',
    'tenant-settings-handlers.mjs',
    'tenant-collection-v2-settlement.mjs',
    'tenant-collection-v2.mjs',
    'tenant-billing-engine.mjs',
    'tenant-billing-handlers.mjs',
  ];
  const manifest = MONEY_WRITE_FLAG;
  assert.equal(manifest.workstream_id, 'money-write-flag');
  assert.equal(manifest.deploy_authorized, false);
  assert.match(manifest.authorization, /^Pending owner review \(2026-10-31\)/);
  assert.equal(manifest.live_lambda, FUNCTION_NAME);
  for (const evidence of ['finding 14', 'request.money_write', 'SQL 136', '39669873076', 'behavior-neutral']) assert.ok(manifest.notes.includes(evidence), evidence);
  assert.deepEqual(Object.keys(manifest.members), [ADD, ...REPLACES]);
  assert.deepEqual(manifest.members[ADD], { live_sha256: null, accepted_sha256: sha(`aws/functions/api/${ADD}`), operation: 'add' });
  assert.deepEqual(PLAN.members[ADD], { operation: 'add', accepted_sha256: sha(`aws/functions/api/${ADD}`), expected_live_sha256: null, sql_before: null, manifest: MONEY_WRITE_FLAG_REL });
  // tenant-settings-handlers.mjs has since moved on (2026-11-01: the billing route no-silent-no-op fix, its diagnostic, the trigger diagnostic, the policy diagnostic; 2026-11-02: the wallet funding settings route), whose
  // REPLACE starts from the same production live bytes (its own test below): its row keeps this manifest's live
  // value and accepts main's newer bytes; this manifest keeps its recorded #1498 bytes.
  const MOVED_ON = { 'tenant-settings-handlers.mjs': 'aws/tests/fixtures/production-wallet-funding-settings-route-manifest-2026-11-02.json' };
  for (const member of REPLACES) {
    const entry = manifest.members[member];
    // Each REPLACE starts from the bytes its previous manifest accepted (live by the third rebuild or a recorded apply).
    assert.equal(JSON.parse(fs.readFileSync(path.join(ROOT, entry.previous_manifest), 'utf8')).members[member].accepted_sha256, entry.live_sha256, member);
    if (MOVED_ON[member]) {
      const row = PLAN.members[member];
      assert.deepEqual(row, { operation: 'replace', accepted_sha256: sha(`aws/functions/api/${member}`), expected_live_sha256: entry.live_sha256, sql_before: null, manifest: MOVED_ON[member] }, member);
      assert.notEqual(entry.accepted_sha256, row.accepted_sha256, member);
    } else {
      assertMovedToMoneyWrite(member, { live: entry.live_sha256, previous: entry.previous_manifest });
    }
    assert.equal(resolvePlannedMember(member, { root: ROOT, plan: PLAN }).ok, true, member);
    // Every member imports the added module at load, which comes earlier in plan order.
    assert.ok(localImports(fs.readFileSync(path.join(API, member), 'utf8'), member).includes(ADD), member);
    assert.ok(PLAN.order.indexOf(ADD) < PLAN.order.indexOf(member), member);
  }
  // SQL holds are unchanged (SQL 120 for the engine, SQL 102 for the handlers); nothing waits for SQL 136. (The usage
  // fees plan, 2026-11-10, has since moved the engine's hold on to SQL 152, which needs SQL 120.)
  assert.equal(PLAN.members['tenant-billing-engine.mjs'].sql_before, (laterPlan('tenant-billing-engine.mjs')?.sql ?? 'aws/workflows/sql/120_usage_events_at_approval_and_send.sql'));
  assert.equal(PLAN_PRE_VENDOR_API.members['tenant-billing-handlers.mjs'].sql_before, laterPlan('tenant-billing-handlers.mjs')?.sql ?? 'aws/workflows/sql/102_platform_owner_tenant_profile.sql');
  for (const member of [ADD, 'providers/production/moov-wallet-sync.mjs', 'providers/parity/moov-functions.mjs', 'tenant-settings-handlers.mjs', 'tenant-collection-v2-settlement.mjs']) {
    assert.equal(PLAN.members[member].sql_before, null, member);
  }
  // Collection v2's row has since moved on to the fee leg REPLACE, which waits for SQL 145 (its own test below).
  assert.equal(PLAN.members[FEE_LEG_MEMBER].sql_before, SQL145_FILE);
  // The added module is placed just before the first member that imports it and imports nothing itself.
  assert.equal(PLAN.order.indexOf(ADD) + 1, PLAN.order.indexOf('providers/production/moov-wallet-sync.mjs'));
  assert.deepEqual(localImports(fs.readFileSync(path.join(API, ADD), 'utf8'), ADD), []);
  // (Later importers: the transfer to bank ADDs, 2026-11-13, the Delete Check keep-charges REPLACE of workflow.mjs,
  // 2026-11-16, and the ACH authorization route ADD (2026-11-19, planning only), which set the flag themselves; checked in
  // their own tests.)
  for (const name of PLAN.order) {
    if (localImports(fs.readFileSync(path.join(API, name), 'utf8'), name).includes(ADD)) assert.ok(REPLACES.includes(name) || T2B_ADDS.includes(name) || ACH_ADDS.includes(name) || name === 'workflow.mjs', name);
  }
  assert.ok(WORKFLOW.includes(`          - ${ADD}\n          - providers/production/moov-wallet-sync.mjs\n`));
  // The non-member writers that changed reach a function only with a rebuilt ZIP.
  for (const name of ['invoice-provider.mjs', 'mortgage-ops-usage.mjs', 'tenant-collection-v2-uat.mjs']) {
    assert.equal(PLAN.order.includes(name), false, name);
    assert.ok(PLAN.notes.includes(name), name);
  }
  assert.ok(PLAN.notes.includes('Money-write flag (2026-10-31, security audit finding 14 step 1 of 2; planning only, pending owner review)'));
  const inspect = (member) => ({ ...ENV, CHECKSOPS_PRODUCTION_DEPLOY_MODE: 'inspect', CHECKSOPS_PRODUCTION_OVERLAY_MEMBER: member });
  // Not applied: the added module is absent (READY), and each REPLACE reads READY on its recorded live bytes. The
  // fee pull rows are replayed as they stood before their 2026-11-06 applies (they record main's bytes live now).
  const absent = await run(inspect(ADD), { root: ROOT, inspectLive: liveFor(ADD) });
  assert.equal(absent.state, 'READY');
  assert.equal(absent.mutation, false);
  const pre = recorded2026_11Pre(record1111Pre(structuredClone(PLAN)));
  for (const member of REPLACES) {
    const ready = await run(inspect(member), { root: ROOT, plan: pre, inspectLive: liveFor(member, { extra: [ADD], plan: pre }) });
    assert.equal(ready.state, 'READY', member);
    await assert.rejects(
      run(inspect(member), { root: ROOT, plan: pre, inspectLive: liveFor(member, { sha256: 'c'.repeat(64), extra: [ADD], plan: pre }) }),
      (error) => error.code === CODES.SOURCE_RECONCILIATION_REQUIRED,
      member,
    );
  }
  // An importer is refused while the added module is not live yet.
  await assert.rejects(
    run(applyEnv('providers/production/moov-wallet-sync.mjs'), applyDeps('providers/production/moov-wallet-sync.mjs', { pending: [ADD] }).deps),
    (error) => error.code === CODES.DEPLOYMENT_COLLISION,
  );
  // Each apply replays in plan order (dry: no mutation), one receipt per member.
  for (const member of [ADD, ...REPLACES]) {
    const { deps, calls } = applyDeps(member, member === ADD ? {} : { extra: [ADD] });
    const result = await run(applyEnv(member), withSql149(member, withSql145(member, withSql98(member, deps))));
    assert.equal(result.mutation, false, member);
    const op = PLAN.members[member].operation;
    assert.deepEqual(calls.receipt.owned_member_ops, { replace: op === 'replace' ? [member] : [], add: op === 'add' ? [member] : [] }, member);
  }
});

test('First financial authenticator enrollment needs a fresh email code (finding 8): auth-financial-totp.mjs REPLACE from the applied lockout bytes, planning only, SQL 132 still first', async () => {
  const MEMBER = 'auth-financial-totp.mjs';
  // auth-financial-totp.mjs as the SQL 132 lockout production run 41190246725 applied it.
  const LOCKOUT_APPLIED_BYTES = '3edfea2a0328eda03466cad4c13c1075aa2a020c4164eee0564ade2dee06319b';
  // The bytes this REPLACE accepted; the fourth production rebuild (apply run 41469896446) put them live, and main has
  // since moved on to the login MFA bytes.
  const accepted = FINDING8_BYTES;
  assert.notEqual(accepted, LOCKOUT_APPLIED_BYTES);
  assert.notEqual(accepted, sql177Main(MEMBER));
  // The fourth production rebuild (apply 41469896446) is history[3] since the fifth section (inspect 43210883811).
  const rebuildPlan4 = JSON.parse(fs.readFileSync(path.join(ROOT, 'ops/deployment-guard/lambda-rebuild-plan.json'), 'utf8')).environments.production;
  const rebuild = { ...rebuildPlan4.history[3], history: rebuildPlan4.history.slice(0, 3) };
  assert.equal(rebuild.applied.run_id, '41469896446');
  assert.deepEqual([rebuild.members[MEMBER].live_sha256, rebuild.members[MEMBER].accepted_sha256], [LOCKOUT_APPLIED_BYTES, accepted]);
  assert.equal(ENROLL_EMAIL_MANIFEST.workstream_id, 'financial-totp-enroll-email-code');
  assert.equal(ENROLL_EMAIL_MANIFEST.deploy_authorized, false);
  assert.match(ENROLL_EMAIL_MANIFEST.authorization, /^Pending owner review/);
  for (const evidence of ['finding 8', 'First-time financial authenticator enrollment: whether it should require a fresh email code. - yes', 'No SQL', 'run 41190246725']) {
    assert.ok(ENROLL_EMAIL_MANIFEST.notes.includes(evidence), evidence);
  }
  assert.deepEqual(ENROLL_EMAIL_MANIFEST.members, { [MEMBER]: { live_sha256: LOCKOUT_APPLIED_BYTES, accepted_sha256: accepted, operation: 'replace', previous_manifest: LOCKOUT_APPLIED_REL } });
  assert.equal(JSON.parse(fs.readFileSync(path.join(ROOT, LOCKOUT_APPLIED_REL), 'utf8')).members[MEMBER].accepted_sha256, LOCKOUT_APPLIED_BYTES);
  // The row has moved on: the login MFA REPLACE (2026-11-06, planning only) from the bytes the rebuild put live (read back
  // as it stood before the SQL 177 bank numbers API plan, 2026-12-04, which moved it on again).
  assert.deepEqual(PLAN_PRE_SQL177.members[MEMBER], {
    operation: 'replace',
    accepted_sha256: sql177Main(MEMBER),
    expected_live_sha256: accepted,
    sql_before: SQL132_FILE,
    manifest: LOGIN_MFA_REL,
  });
  // The new static imports link against modules the live package already has: email.mjs and email-layout.mjs
  // are not overlay members, email-policy.mjs is live at its accepted bytes, and email-branding.mjs
  // platformBranding is what the live checkalt-register.mjs already imports.
  const source = fs.readFileSync(path.join(API, MEMBER), 'utf8');
  const imports = localImports(source, MEMBER);
  for (const dep of ['email.mjs', 'email-layout.mjs', 'email-branding.mjs', 'email-policy.mjs']) assert.ok(imports.includes(dep), dep);
  assert.equal(PLAN.members['email.mjs'], undefined);
  assert.equal(PLAN.members['email-layout.mjs'], undefined);
  assert.equal(PLAN.members['email-policy.mjs'].expected_live_sha256, PLAN.members['email-policy.mjs'].accepted_sha256);
  const register = fs.readFileSync(path.join(API, 'providers/production/checkalt-register.mjs'), 'utf8');
  assert.match(register, /import \{ platformBranding, resolveEmailBranding \} from '\.\.\/\.\.\/email-branding\.mjs';/);
  assert.equal(PLAN.members['providers/production/checkalt-register.mjs'].expected_live_sha256, PLAN.members['providers/production/checkalt-register.mjs'].accepted_sha256);
  // No new rate-limit action: enroll_start and enroll_confirm are accepted by the live SQL 130 function.
  assert.match(source, /export const ENROLL_EMAIL_CODE_RATE_ACTION = 'enroll_confirm';/);
  assert.match(fs.readFileSync(path.join(ROOT, 'aws/workflows/sql/130_financial_totp_rate_limit_code_check_no_public.sql'), 'utf8'),
    /p_action NOT IN \('enroll_start', 'enroll_confirm', 'step_up', 'code_check'\)/);
  assert.equal(resolvePlannedMember(MEMBER, { root: ROOT, plan: PLAN }).ok, true);
  const inspect = { ...ENV, CHECKSOPS_PRODUCTION_DEPLOY_MODE: 'inspect', CHECKSOPS_PRODUCTION_OVERLAY_MEMBER: MEMBER };
  // These bytes are live (the rebuild): the login MFA REPLACE's pre-state, READY; the lockout bytes are a stop.
  // (Replayed on the plan as it stood before the SQL 177 bank numbers API plan, 2026-12-04, with main's bytes accepted as
  // other replays are: that later plan moved the row on to start from the login MFA bytes.)
  const preSql177 = structuredClone(PLAN_PRE_SQL177);
  preSql177.members[MEMBER].accepted_sha256 = sha(`aws/functions/api/${MEMBER}`);
  const now = await run(inspect, { root: ROOT, plan: preSql177, inspectLive: liveFor(MEMBER, { sha256: accepted, plan: preSql177 }) });
  assert.equal(now.state, 'READY');
  for (const other of [LOCKOUT_APPLIED_BYTES, 'c'.repeat(64)]) {
    await assert.rejects(
      run(inspect, { root: ROOT, inspectLive: liveFor(MEMBER, { sha256: other }) }),
      (error) => error.code === CODES.SOURCE_RECONCILIATION_REQUIRED,
      other,
    );
  }
  // An apply replay on a plan copy that expects the lockout bytes live (totpPre) still passes the order and link gates.
  const { deps, calls } = applyDeps(MEMBER);
  const replay = await run(applyEnv(MEMBER), deps);
  assert.equal(replay.mutation, false);
  assert.deepEqual(calls.receipt.owned_member_ops, { replace: [MEMBER], add: [] });
});

test('Mortgage company editor (owner report 2026-11-04): write-allowlist.mjs, then write-app-metadata.mjs REPLACE the 2026-10-25 applied bytes, no SQL; production runs 41903718714 and 41905275534 applied them', async () => {
  const PREVIOUS = 'aws/tests/fixtures/production-stakeholder-settings-edit-applied-manifest-2026-10-25.json';
  const previous = JSON.parse(fs.readFileSync(path.join(ROOT, PREVIOUS), 'utf8'));
  const applied = JSON.parse(fs.readFileSync(path.join(ROOT, MORTGAGE_EDITOR_APPLIED_REL), 'utf8'));
  const manifest = MORTGAGE_EDITOR;
  assert.equal(manifest.workstream_id, 'mortgage-company-editor');
  assert.equal(manifest.deploy_authorized, false);
  assert.match(manifest.authorization, /^Pending owner review \(2026-11-04\)/);
  assert.match(manifest.notes, /Failed to update company/);
  assert.match(manifest.notes, /column_not_allowlisted/);
  assert.deepEqual(Object.keys(manifest.members), ['write-app-metadata.mjs', 'write-allowlist.mjs']);
  // Applied in plan order (the guard refused write-app-metadata.mjs first, run 41901274411, before any write).
  const at = (name) => PLAN.order.indexOf(name);
  assert.ok(at('write-allowlist.mjs') < at('write-app-metadata.mjs'));
  assert.equal(applied.workstream_id, 'mortgage-company-editor-applied');
  assert.equal(applied.deploy_authorized, false);
  assert.match(applied.authorization, /^Record only/);
  assert.deepEqual(Object.keys(applied.members), ['write-allowlist.mjs', 'write-app-metadata.mjs']);
  // Staging acceptance, production preflight inspect and production apply, per member.
  const RUNS = {
    'write-allowlist.mjs': ['41903168079', '41903408880', '41903718714'],
    'write-app-metadata.mjs': ['41900776989', '41903906669', '41905275534'],
  };
  assert.match(applied.notes, /run 41901274411/);
  assert.match(applied.notes, /RevisionId d2596333-8468-4548-bc03-23a026ea42f3/);
  const inspect = (name) => ({ ...ENV, CHECKSOPS_PRODUCTION_DEPLOY_MODE: 'inspect', CHECKSOPS_PRODUCTION_OVERLAY_MEMBER: name });
  for (const [name, runs] of Object.entries(RUNS)) {
    // The bytes production runs 40189236116 and 40189560481 applied (2026-10-25).
    const LIVE = previous.members[name].accepted_sha256;
    assert.equal(previous.members[name].live_sha256, LIVE, `${name}: the previous manifest is its applied record`);
    // The bytes the editor accepted and applied: main's, until the delete plan (2026-11-05) moved the row on.
    const accepted = editorBytes(name);
    const deletePlan = MORTGAGE_DELETE.members[name];
    assert.notEqual(accepted, LIVE, name);
    assert.deepEqual(manifest.members[name], { live_sha256: LIVE, accepted_sha256: accepted, operation: 'replace', previous_manifest: PREVIOUS }, name);
    assert.deepEqual(applied.members[name], { live_sha256: accepted, accepted_sha256: accepted, operation: 'replace', previous_manifest: MORTGAGE_EDITOR_REL }, name);
    for (const runId of runs) {
      assert.match(applied.notes, new RegExp(`run ${runId}`), `${name} ${runId}`);
      assert.match(PLAN.notes, new RegExp(runId), `${name} ${runId}`);
    }
    // Applied 2026-11-04: the row records the applied bytes live and names the applied record, or, once the
    // delete plan (2026-11-05) moves it on, that plan, which chains back to this record.
    assert.deepEqual(PLAN.members[name], {
      operation: 'replace',
      accepted_sha256: sha(`aws/functions/api/${name}`),
      expected_live_sha256: editorRowLive(name),
      sql_before: 'aws/workflows/sql/93_tenant_company_info.sql',
      manifest: editorRowManifest(name),
    }, name);
    if (deletePlan) assert.equal(deletePlan.previous_manifest, MORTGAGE_EDITOR_APPLIED_REL, name);
    assert.ok(manifest.notes.includes(`${name} ${LIVE.slice(0, 8)} -> ${accepted.slice(0, 8)}`), name);
    assert.ok(PLAN.notes.includes(`${name} ${LIVE.slice(0, 8)} -> ${accepted.slice(0, 8)}`), name);
    assert.equal(resolvePlannedMember(name, { root: ROOT, plan: PLAN }).ok, true, name);
    assert.equal(approvalPhrase(name), `DEPLOY ${name} TO PRODUCTION`);
    // Before the apply, the planned row took the 2026-10-25 applied bytes as READY.
    const before = structuredClone(PLAN);
    before.members[name] = { ...PLAN.members[name], expected_live_sha256: LIVE, manifest: MORTGAGE_EDITOR_REL };
    assert.equal((await run(inspect(name), { root: ROOT, plan: before, inspectLive: liveFor(name, { sha256: LIVE, plan: before }) })).state, 'READY', name);
    // The delete (production runs 42057609583 and 42058501143, 2026-11-05) replaced the editor's applied bytes: main's
    // are accepted and the editor's are drift now.
    // The Mortgage Desk send (2026-11-10, production run 42881220799) moved write-allowlist.mjs on again: main's
    // bytes are accepted and the delete's applied bytes are drift now too.
    assert.equal((await run(inspect(name), { root: ROOT, inspectLive: liveFor(name, { sha256: editorRowLive(name) }) })).state, 'ALREADY_ACCEPTED', name);
    const deskSendDrift = MORTGAGE_DESK_SEND.members[name] ? [deskSendLive(name)] : [];
    for (const other of deletePlan ? [LIVE, accepted, ...deskSendDrift, 'c'.repeat(64)] : [LIVE, 'c'.repeat(64)]) {
      await assert.rejects(
        run(inspect(name), { root: ROOT, inspectLive: liveFor(name, { sha256: other }) }),
        (error) => error.code === CODES.SOURCE_RECONCILIATION_REQUIRED,
        name,
      );
    }
  }
  assert.ok(PLAN.notes.includes('Mortgage company editor (2026-11-04, owner report "Failed to update company"): REPLACE write-app-metadata.mjs'));
  assert.ok(PLAN.notes.includes('Mortgage company editor applied (2026-11-04)'));
});

test('Payroll send (owner report 2026-11-04): moov-send.mjs REPLACE from the 2026-10-26 applied bytes, no SQL; production run 41937571704 applied it', async () => {
  const MEMBER = PAYROLL_SEND_MEMBER;
  const PREVIOUS = 'aws/tests/fixtures/production-onboarding-payee-send-applied-manifest-2026-10-26.json';
  const previous = JSON.parse(fs.readFileSync(path.join(ROOT, PREVIOUS), 'utf8')).members[MEMBER];
  const LIVE = previous.accepted_sha256;
  assert.equal(previous.live_sha256, LIVE, 'the previous manifest is its applied record');
  // The bytes this change applied: main's until the partner send plan (2026-11-12) moved the row on.
  const accepted = PARTNER_SEND.members[MEMBER].live_sha256;
  assert.notEqual(accepted, LIVE);
  const manifest = PAYROLL_SEND;
  assert.equal(manifest.workstream_id, 'payroll-send');
  assert.equal(manifest.deploy_authorized, false);
  assert.match(manifest.authorization, /^Pending owner review \(2026-11-04\)/);
  assert.match(manifest.notes, /action_mismatch/);
  assert.match(manifest.notes, /9a8a8e10-a970-45da-8681-72298c5f5adf/);
  assert.deepEqual(manifest.members, { [MEMBER]: { live_sha256: LIVE, accepted_sha256: accepted, operation: 'replace', previous_manifest: PREVIOUS } });
  const applied = JSON.parse(fs.readFileSync(path.join(ROOT, PAYROLL_SEND_APPLIED_REL), 'utf8'));
  assert.equal(applied.workstream_id, 'payroll-send-applied');
  assert.equal(applied.deploy_authorized, false);
  assert.match(applied.authorization, /^Record only/);
  assert.deepEqual(applied.members, { [MEMBER]: { live_sha256: accepted, accepted_sha256: accepted, operation: 'replace', previous_manifest: PAYROLL_SEND_REL } });
  for (const runId of ['41934510831', '41937438871', '41937571704']) {
    assert.match(applied.notes, new RegExp(`run ${runId}`), runId);
    assert.match(PLAN.notes, new RegExp(runId), runId);
  }
  assert.match(applied.notes, /RevisionId 15005d35-03bd-4e8e-89f7-44d99762372f/);
  assert.match(applied.notes, /"Payroll worked"/);
  // Applied 2026-11-04. The row has since moved on (the partner send from a shared check, applied 2026-11-13, its own
  // test below): it expects main's bytes and names that applied record; its planning manifest chains to this one.
  assert.equal(PARTNER_SEND.members[MEMBER].previous_manifest, PAYROLL_SEND_APPLIED_REL);
  // (Read as it stood before the vendor payments API plan, 2026-11-13, which REPLACEs the partner send applied bytes.)
  assert.deepEqual(PLAN_PRE_VENDOR_API.members[MEMBER], {
    operation: 'replace', accepted_sha256: vendorApiApplied(MEMBER), expected_live_sha256: vendorApiApplied(MEMBER), sql_before: null, manifest: PARTNER_SEND_APPLIED_REL,
  });
  assert.ok(manifest.notes.includes(`${MEMBER} ${LIVE.slice(0, 8)} -> ${accepted.slice(0, 8)}`));
  assert.ok(PLAN.notes.includes(`Payroll send (2026-11-04, owner report \"authenticator not accepting the code\"): REPLACE ${MEMBER} ${LIVE.slice(0, 8)} -> ${accepted.slice(0, 8)}`));
  assert.ok(PLAN.notes.includes('Payroll send applied (2026-11-04)'));
  assert.equal(resolvePlannedMember(MEMBER, { root: ROOT, plan: PLAN }).ok, true);
  assert.equal(approvalPhrase(MEMBER), `DEPLOY ${MEMBER} TO PRODUCTION`);
  assert.deepEqual(PLAN_PRE_T2B.order.slice(-2), [MEMBER, 'providers.mjs']);
  const inspect = { ...ENV, CHECKSOPS_PRODUCTION_DEPLOY_MODE: 'inspect', CHECKSOPS_PRODUCTION_OVERLAY_MEMBER: MEMBER };
  // Before the apply, the planned row took the 2026-10-26 applied bytes as READY.
  const before = structuredClone(PLAN);
  before.members[MEMBER] = { ...PLAN.members[MEMBER], expected_live_sha256: LIVE, manifest: PAYROLL_SEND_REL };
  assert.equal((await run(inspect, { root: ROOT, plan: before, inspectLive: liveFor(MEMBER, { sha256: LIVE, plan: before }) })).state, 'READY');
  // The applied bytes were the partner send REPLACE's pre-state; production run 43354757238 replaced them: no longer an
  // accepted live state, like the 2026-10-26 bytes.
  for (const other of [accepted, LIVE, 'c'.repeat(64)]) {
    await assert.rejects(
      run(inspect, { root: ROOT, inspectLive: liveFor(MEMBER, { sha256: other }) }),
      (error) => error.code === CODES.SOURCE_RECONCILIATION_REQUIRED,
    );
  }
});

test('Partner send from a shared check (owner 2026-11-12): moov-send.mjs REPLACE from the payroll send applied bytes, no SQL; production run 43354757238 applied it', async () => {
  const MEMBER = PAYROLL_SEND_MEMBER;
  const applied = JSON.parse(fs.readFileSync(path.join(ROOT, PAYROLL_SEND_APPLIED_REL), 'utf8')).members[MEMBER];
  const LIVE = applied.accepted_sha256;
  assert.equal(applied.live_sha256, LIVE, 'the previous manifest is its applied record');
  // The bytes this change applied: main's until the vendor payments API plan (2026-11-13) moved the row on.
  const accepted = vendorApiApplied(MEMBER);
  assert.notEqual(accepted, LIVE);
  const manifest = PARTNER_SEND;
  assert.equal(manifest.workstream_id, 'partner-send-shared-check');
  assert.equal(manifest.deploy_authorized, false);
  assert.match(manifest.authorization, /^Pending owner review \(2026-11-12\)/);
  assert.match(manifest.notes, /the payment out from the partner should show in payment released/);
  assert.match(manifest.notes, /"Yes for 1, 2, and run the inspect"/);
  assert.match(manifest.notes, /No SQL\. Not authorized, not applied\./);
  assert.deepEqual(manifest.members, { [MEMBER]: { live_sha256: LIVE, accepted_sha256: accepted, operation: 'replace', previous_manifest: PAYROLL_SEND_APPLIED_REL } });
  // Applied 2026-11-13: the applied record chains to the planning manifest; the row expects main's bytes and names it.
  const record = JSON.parse(fs.readFileSync(path.join(ROOT, PARTNER_SEND_APPLIED_REL), 'utf8'));
  assert.equal(record.workstream_id, 'partner-send-shared-check-applied');
  assert.equal(record.deploy_authorized, false);
  assert.match(record.authorization, /^Record only \(2026-11-13\)/);
  assert.deepEqual(record.members, { [MEMBER]: { live_sha256: accepted, accepted_sha256: accepted, operation: 'replace', previous_manifest: PARTNER_SEND_REL } });
  for (const runId of ['43348616847', '43349535422', '43350142801', '43351584514', '43352300486', '43354757238', '43355452969']) {
    assert.match(record.notes, new RegExp(`run ${runId}`), runId);
    assert.match(PLAN.notes, new RegExp(runId), runId);
  }
  for (const text of ['VERIFIED', 'fd050f1f-7a45-416d-8e11-bd1edf3a5c85', 'INVALID_MANIFEST', '"run the moov-send production deploy"', 'No partner send from a shared check has run']) {
    assert.ok(record.notes.includes(text), text);
  }
  assert.deepEqual(PLAN_PRE_VENDOR_API.members[MEMBER], {
    operation: 'replace', accepted_sha256: accepted, expected_live_sha256: accepted, sql_before: null, manifest: PARTNER_SEND_APPLIED_REL,
  });
  assert.equal(PLAN.sql_prerequisites?.[`aws/functions/api/${MEMBER}`], undefined);
  assert.ok(manifest.notes.includes(`${MEMBER} ${LIVE.slice(0, 8)} -> ${accepted.slice(0, 8)}`));
  assert.ok(PLAN.notes.includes(`Partner send from a shared check (2026-11-12, owner "the payment out from the partner should show in payment released"): REPLACE ${MEMBER} ${LIVE.slice(0, 8)} -> ${accepted.slice(0, 8)}, planning only`));
  assert.ok(PLAN.notes.includes('Partner send from a shared check applied (2026-11-13, owner "DEPLOY providers/production/moov-send.mjs TO PRODUCTION")'));
  assert.equal(resolvePlannedMember(MEMBER, { root: ROOT, plan: PLAN }).ok, true);
  assert.equal(approvalPhrase(MEMBER), `DEPLOY ${MEMBER} TO PRODUCTION`);
  assert.deepEqual(PLAN_PRE_T2B.order.slice(-2), [MEMBER, 'providers.mjs']);
  // The change is the check rule only: the sender's own check, or one its owner shares with the sender now.
  const source = fs.readFileSync(path.join(ROOT, `aws/functions/api/${MEMBER}`), 'utf8');
  assert.match(source, /s\.check_id = c\.id AND s\.source_tenant_id = c\.tenant_id\s+AND s\.target_tenant_id = \$2::uuid AND s\.revoked_at IS NULL/);
  assert.match(source, /if \(!check \|\| !\(ownCheck \|\| check\.shared_with_sender === true\)\) return fail\('check_not_found', 404/);
  const inspect = { ...ENV, CHECKSOPS_PRODUCTION_DEPLOY_MODE: 'inspect', CHECKSOPS_PRODUCTION_OVERLAY_MEMBER: MEMBER };
  // Before the apply the planned row took the payroll send applied bytes as READY; now main's bytes are done.
  const before = structuredClone(PLAN);
  before.members[MEMBER] = { ...PLAN.members[MEMBER], expected_live_sha256: LIVE, manifest: PARTNER_SEND_REL };
  assert.equal((await run(inspect, { root: ROOT, plan: before, inspectLive: liveFor(MEMBER, { sha256: LIVE, plan: before }) })).state, 'READY');
  // The vendor payments API REPLACE started from these applied bytes (READY on the plan as it stood before its apply) and
  // production run 43548826506 (2026-11-14) replaced them: main's bytes are done, these applied bytes a reconciliation stop.
  const preVendor = vendorApiRecordPre(structuredClone(PLAN));
  assert.equal(preVendor.members[MEMBER].expected_live_sha256, accepted);
  assert.equal((await run(inspect, { root: ROOT, plan: preVendor, inspectLive: liveFor(MEMBER, { sha256: accepted, plan: preVendor }) })).state, 'READY');
  assert.equal(PLAN.members[MEMBER].expected_live_sha256, sha(`aws/functions/api/${MEMBER}`));
  assert.equal((await run(inspect, { root: ROOT, inspectLive: liveFor(MEMBER, { sha256: sha(`aws/functions/api/${MEMBER}`) }) })).state, 'ALREADY_ACCEPTED');
  for (const other of [accepted, LIVE, 'c'.repeat(64)]) {
    await assert.rejects(
      run(inspect, { root: ROOT, inspectLive: liveFor(MEMBER, { sha256: other }) }),
      (error) => error.code === CODES.SOURCE_RECONCILIATION_REQUIRED,
    );
  }
});

test('Mortgage company delete (owner decisions 2026-11-05): write-allowlist.mjs, then write-app-metadata.mjs REPLACE the 2026-11-04 editor applied bytes, SQL 143 first; production runs 42057609583 and 42058501143 applied them', async () => {
  const applied = JSON.parse(fs.readFileSync(path.join(ROOT, MORTGAGE_EDITOR_APPLIED_REL), 'utf8'));
  const manifest = MORTGAGE_DELETE;
  const deleteApplied = JSON.parse(fs.readFileSync(path.join(ROOT, MORTGAGE_DELETE_APPLIED_REL), 'utf8'));
  assert.equal(manifest.workstream_id, 'mortgage-company-delete');
  assert.equal(manifest.deploy_authorized, false);
  assert.match(manifest.authorization, /^Pending owner review \(2026-11-05\)/);
  assert.match(manifest.authorization, /Apply only after SQL 143 is applied in the same environment/);
  assert.match(manifest.notes, /Remove should delete it/);
  assert.match(manifest.notes, /409 mortgage_company_in_use/);
  assert.match(manifest.notes, /SQL 143 must be applied first/);
  assert.deepEqual(Object.keys(manifest.members), ['write-allowlist.mjs', 'write-app-metadata.mjs']);
  // Plan order: the allowlist first. Until the writer follows, a delete the allowlist lets through reaches the
  // old writer, which treats it as an update without values and refuses it (missing_required_field): no row
  // changes.
  const at = (name) => PLAN.order.indexOf(name);
  assert.ok(at('write-allowlist.mjs') < at('write-app-metadata.mjs'));
  const inspect = (name) => ({ ...ENV, CHECKSOPS_PRODUCTION_DEPLOY_MODE: 'inspect', CHECKSOPS_PRODUCTION_OVERLAY_MEMBER: name });
  for (const name of Object.keys(manifest.members)) {
    // The bytes production runs 41903718714 and 41905275534 applied (2026-11-04).
    const LIVE = applied.members[name].accepted_sha256;
    assert.equal(applied.members[name].live_sha256, LIVE, `${name}: the previous manifest is its applied record`);
    // The bytes the delete accepted and applied: main's, until the Mortgage Desk send plan (2026-11-10) moved
    // write-allowlist.mjs on (deskSendLive is that plan's live_sha256, this record's bytes).
    const accepted = deskSendLive(name);
    const deskSend = MORTGAGE_DESK_SEND.members[name];
    assert.notEqual(accepted, LIVE, name);
    assert.deepEqual(manifest.members[name], { live_sha256: LIVE, accepted_sha256: accepted, operation: 'replace', previous_manifest: MORTGAGE_EDITOR_APPLIED_REL }, name);
    assert.deepEqual(deleteApplied.members[name], { live_sha256: accepted, accepted_sha256: accepted, operation: 'replace', previous_manifest: MORTGAGE_DELETE_REL }, name);
    // Applied 2026-11-05: the row records the applied bytes live and names the applied record, or, once the
    // Mortgage Desk send plan moved it on (applied 2026-11-10, production run 42881220799), main's bytes and the
    // Mortgage Desk send applied record, which chains back through that plan to this record.
    assert.deepEqual(PLAN.members[name], {
      operation: 'replace',
      accepted_sha256: sha(`aws/functions/api/${name}`),
      expected_live_sha256: editorRowLive(name),
      sql_before: 'aws/workflows/sql/93_tenant_company_info.sql',
      manifest: editorRowManifest(name),
    }, name);
    if (deskSend) assert.equal(deskSend.previous_manifest, MORTGAGE_DELETE_APPLIED_REL, name);
    const before = structuredClone(PLAN);
    before.members[name] = { ...PLAN.members[name], expected_live_sha256: LIVE, manifest: MORTGAGE_DELETE_REL };
    assert.ok(manifest.notes.includes(`${name} ${LIVE.slice(0, 8)} -> ${accepted.slice(0, 8)}`), name);
    assert.ok(PLAN.notes.includes(`${name} ${LIVE.slice(0, 8)} -> ${accepted.slice(0, 8)}`), name);
    assert.equal(resolvePlannedMember(name, { root: ROOT, plan: PLAN }).ok, true, name);
    assert.equal(approvalPhrase(name), `DEPLOY ${name} TO PRODUCTION`);
    // Before the apply, the planned row took the editor's applied bytes as READY.
    assert.equal((await run(inspect(name), { root: ROOT, plan: before, inspectLive: liveFor(name, { sha256: LIVE, plan: before }) })).state, 'READY', name);
    // The delete's applied bytes were READY for the Mortgage Desk send (replayed on the plan as it stood before that
    // apply); since it, main's bytes are ALREADY_ACCEPTED and the delete's applied bytes a reconciliation stop.
    if (deskSend) {
      const beforeDeskSend = deskSendPre(structuredClone(PLAN));
      assert.equal((await run(inspect(name), { root: ROOT, plan: beforeDeskSend, inspectLive: liveFor(name, { sha256: accepted, plan: beforeDeskSend }) })).state, 'READY', name);
    }
    assert.equal((await run(inspect(name), { root: ROOT, inspectLive: liveFor(name, { sha256: sha(`aws/functions/api/${name}`) }) })).state, 'ALREADY_ACCEPTED', name);
    for (const other of deskSend ? [LIVE, accepted, 'c'.repeat(64)] : [LIVE, 'c'.repeat(64)]) {
      await assert.rejects(
        run(inspect(name), { root: ROOT, inspectLive: liveFor(name, { sha256: other }) }),
        (error) => error.code === CODES.SOURCE_RECONCILIATION_REQUIRED,
        name,
      );
    }
  }
  assert.ok(PLAN.notes.includes('Mortgage company delete (2026-11-05, owner decisions "Remove should delete it" and "1", delete only when unused): REPLACE write-allowlist.mjs'));
  assert.equal(deleteApplied.workstream_id, 'mortgage-company-delete-applied');
  assert.equal(deleteApplied.deploy_authorized, false);
  assert.match(deleteApplied.authorization, /^Record only/);
  for (const runId of ['42027076925', '42057508967', '42057609583', '42057771491', '42027400258', '42058372359', '42058501143', '42058660529', '42049692474', '42057312568']) {
    assert.match(deleteApplied.notes, new RegExp(`run ${runId}`), runId);
    assert.match(PLAN.notes, new RegExp(runId), runId);
  }
  for (const evidence of ['"DEPLOY write-allowlist.mjs TO PRODUCTION"', '"DEPLOY write-app-metadata.mjs TO PRODUCTION"', 'fecb38b8-9305-41e2-a44b-6e3a0a928f06', 'a51375cd-b94d-42ab-8c1e-d04f76fc51e9', 'VERIFIED']) {
    assert.ok(deleteApplied.notes.includes(evidence), evidence);
  }
});

test('Teammate reset savepoint (owner report 2026-11-05): admin-reset-totp.mjs REPLACE from the 2026-10-31 applied bytes, SQL 133 first; production run 42058117752 applied it', async () => {
  const MEMBER = 'admin-reset-totp.mjs';
  const manifest = TOTP_SAVEPOINT;
  const accepted = sha(`aws/functions/api/${MEMBER}`);
  const applied = JSON.parse(fs.readFileSync(path.join(ROOT, ADMIN_RESET_APPLIED_REL), 'utf8')).members[MEMBER].accepted_sha256;
  assert.equal(manifest.workstream_id, 'totp-reset-savepoint');
  assert.equal(manifest.deploy_authorized, false);
  assert.match(manifest.authorization, /^Pending owner review/);
  for (const evidence of ['42703', 'totp_enrolled_at', 'write_transaction_not_committed', 'SAVEPOINT admin_reset_totp_optional', `${applied.slice(0, 8)} -> ${accepted.slice(0, 8)}`]) {
    assert.ok(manifest.notes.includes(evidence), evidence);
  }
  assert.deepEqual(manifest.members, { [MEMBER]: { live_sha256: applied, accepted_sha256: accepted, operation: 'replace', previous_manifest: ADMIN_RESET_APPLIED_REL } });
  // Applied 2026-11-05 (production run 42058117752): the row records the applied bytes live and names the applied record.
  const record = JSON.parse(fs.readFileSync(path.join(ROOT, TOTP_SAVEPOINT_APPLIED_REL), 'utf8'));
  assert.equal(record.workstream_id, 'totp-reset-savepoint-applied');
  assert.equal(record.deploy_authorized, false);
  assert.match(record.authorization, /^Record only/);
  assert.deepEqual(record.members, { [MEMBER]: { live_sha256: accepted, accepted_sha256: accepted, operation: 'replace', previous_manifest: TOTP_SAVEPOINT_REL } });
  for (const runId of ['42047282542', '42057900927', '42058117752', '42058268344', '42049692474', '42057312568']) {
    assert.match(record.notes, new RegExp(`run ${runId}`), runId);
    assert.match(PLAN.notes, new RegExp(runId), runId);
  }
  for (const evidence of ['"DEPLOY admin-reset-totp.mjs TO PRODUCTION"', 'd264b0aa-6b7a-4caf-b4e9-a6fb08eae27c', '6fa6f05d-bbf2-4c11-8d02-d55dc3a7734a', 'VERIFIED']) {
    assert.ok(record.notes.includes(evidence), evidence);
  }
  assert.deepEqual(PLAN.members[MEMBER], { operation: 'replace', accepted_sha256: accepted, expected_live_sha256: accepted, sql_before: SQL133_FILE, manifest: TOTP_SAVEPOINT_APPLIED_REL });
  const before = structuredClone(PLAN);
  before.members[MEMBER] = { ...PLAN.members[MEMBER], expected_live_sha256: applied, manifest: TOTP_SAVEPOINT_REL };
  assert.ok(PLAN.notes.includes(`REPLACE ${MEMBER} ${applied.slice(0, 8)} -> ${accepted.slice(0, 8)}, planning only`));
  assert.equal(PLAN.sql_prerequisites[SQL133_FILE].verified_live, true);
  assert.equal(resolvePlannedMember(MEMBER, { root: ROOT, plan: PLAN }).ok, true);
  const source = fs.readFileSync(path.join(API, MEMBER), 'utf8');
  assert.ok(source.includes('SAVEPOINT ${OPTIONAL_QUERY_SAVEPOINT}'));
  assert.ok(source.includes('ROLLBACK TO SAVEPOINT ${OPTIONAL_QUERY_SAVEPOINT}'));
  assert.deepEqual(localImports(source, MEMBER).sort(), ['data.mjs', 'providers/production/moov-fund-authz.mjs']);
  const inspect = { ...ENV, CHECKSOPS_PRODUCTION_DEPLOY_MODE: 'inspect', CHECKSOPS_PRODUCTION_OVERLAY_MEMBER: MEMBER };
  // Before the apply, the planned row took the 2026-10-31 applied bytes as READY.
  const ready = await run(inspect, { root: ROOT, plan: before, inspectLive: liveFor(MEMBER, { sha256: applied, plan: before }) });
  assert.equal(ready.state, 'READY');
  assert.equal(ready.mutation, false);
  assert.equal((await run(inspect, { root: ROOT, inspectLive: liveFor(MEMBER, { sha256: accepted }) })).state, 'ALREADY_ACCEPTED');
  for (const other of [applied, 'c'.repeat(64)]) {
    await assert.rejects(
      run(inspect, { root: ROOT, inspectLive: liveFor(MEMBER, { sha256: other }) }),
      (error) => error.code === CODES.SOURCE_RECONCILIATION_REQUIRED,
      other,
    );
  }
});

test('Public demo request (owner 2026-11-05): ADD public-demo-request.mjs, then app-services.mjs REPLACE from the wallet funding bytes the fourth production rebuild put live; production runs 42104477391 and 42105010522 applied them', async () => {
  const REL = 'aws/tests/fixtures/production-public-demo-request-manifest-2026-11-05.json';
  const WALLET_FUNDING_REL = 'aws/tests/fixtures/production-wallet-funding-settings-route-manifest-2026-11-02.json';
  const ADD = 'public-demo-request.mjs';
  const ROUTER = 'app-services.mjs';
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, REL), 'utf8'));
  const walletFunding = JSON.parse(fs.readFileSync(path.join(ROOT, WALLET_FUNDING_REL), 'utf8')).members[ROUTER];
  const acceptedAdd = sha(`aws/functions/api/${ADD}`);
  // The router bytes as this manifest recorded them, applied 2026-11-05; main has since moved on (the external
  // disbursement record, 2026-11-09, REPLACEs the router from these applied bytes; its own test below).
  const acceptedRouter = manifest.members[ROUTER].accepted_sha256;
  const applied = JSON.parse(fs.readFileSync(path.join(ROOT, PUBLIC_DEMO_REQUEST_APPLIED_REL), 'utf8'));
  const mainRouter = sha(`aws/functions/api/${ROUTER}`);
  assert.notEqual(acceptedRouter, mainRouter);
  assert.equal(manifest.workstream_id, 'public-demo-request');
  assert.equal(manifest.deploy_authorized, false);
  assert.match(manifest.authorization, /^Pending owner review/);
  assert.equal(manifest.live_lambda, FUNCTION_NAME);
  for (const evidence of ['401', 'support@checksops.com', '41469896446', 'index.mjs is untouched', 'No SQL', `${walletFunding.accepted_sha256.slice(0, 8)} -> ${acceptedRouter.slice(0, 8)}`]) {
    assert.ok(manifest.notes.includes(evidence), evidence);
    assert.ok(PLAN.notes.includes(evidence), evidence);
  }
  // The pre-state is the wallet funding bytes, live since the fourth production rebuild (apply 41469896446,
  // VERIFIED), which accepted exactly them; the wallet funding manifest comes before this one.
  // The fourth production rebuild (apply 41469896446) is history[3] since the fifth section (inspect 43210883811).
  const rebuildPlan4 = JSON.parse(fs.readFileSync(path.join(ROOT, 'ops/deployment-guard/lambda-rebuild-plan.json'), 'utf8')).environments.production;
  const rebuild = { ...rebuildPlan4.history[3], history: rebuildPlan4.history.slice(0, 3) };
  assert.equal(rebuild.status, 'applied');
  assert.equal(rebuild.applied.run_id, '41469896446');
  assert.equal(rebuild.applied.state, 'VERIFIED');
  assert.equal(rebuild.members[ROUTER].accepted_sha256, walletFunding.accepted_sha256);
  const PRE = walletFunding.accepted_sha256;
  assert.deepEqual(manifest.members[ROUTER], { live_sha256: PRE, accepted_sha256: acceptedRouter, operation: 'replace', previous_manifest: WALLET_FUNDING_REL });
  assert.notEqual(acceptedRouter, PRE);
  // Applied 2026-11-05 on main 19b9e82ce, recorded 2026-11-10 (owner "DEPLOY app-services.mjs TO PRODUCTION", then
  // "build the demo-request reconciliation record"): the record keeps the run evidence; the planning manifest keeps
  // what it recorded. The ADD row keeps its planning manifest; the router row expects the applied bytes and names the
  // external disbursement router manifest reconciled to them.
  assert.equal(applied.workstream_id, 'public-demo-request-applied');
  assert.equal(applied.deploy_authorized, false);
  assert.match(applied.authorization, /^Record only \(2026-11-10\)/);
  assert.equal(applied.live_lambda, FUNCTION_NAME);
  assert.deepEqual(applied.members, {
    [ADD]: { live_sha256: acceptedAdd, accepted_sha256: acceptedAdd, operation: 'add', previous_manifest: REL },
    [ROUTER]: { live_sha256: acceptedRouter, accepted_sha256: acceptedRouter, operation: 'replace', previous_manifest: REL },
  });
  assert.equal(acceptedAdd, '5e0998742fe1fa258f2b835c6c4dc07e5809406560fa3f93116c71972aab469f');
  assert.equal(acceptedRouter, '1cb62cccf0c2fe96d47eeef04fc6b7d43ef1cfef137b94a76370991e7ce6b607');
  assert.equal(acceptedRouter, DEMO_REQUEST_ROUTER_BYTES);
  assert.equal(PRE, 'e63cfe2d48cd1f428513bc8de4d8a2934bd6c4889c9d1ffd71660ac089938713');
  for (const runId of ['42100191121', '42101159617', '42103646042', '42104477391', '42100196662', '42101714512', '42103651880', '42105010522', '42849448973', '42849617748', '42849280072']) {
    assert.match(applied.notes, new RegExp(`run ${runId}`), runId);
    assert.match(PLAN.notes, new RegExp(runId), runId);
  }
  for (const evidence of ['"DEPLOY public-demo-request.mjs TO PRODUCTION"', '"DEPLOY app-services.mjs TO PRODUCTION"', '"build the demo-request reconciliation record"',
    '19b9e82ceaf7ee710ca2e85194e740b4aa4ed126', 'a402a17b72b72c3df91a5f24bf412cc5bb35a0d1', 'job 127515566060', 'job 127517663589', 'job 129945753304', 'job 129946365298',
    'cad4286d-58c1-4047-9ebc-4cd5d5795b8e', '84721bf7-816f-4e72-8159-d7ec97505cc7', 'f5d6e0fa-f4ae-4aa4-8165-da7e98151d61', '537f94fa-803e-4ba6-8103-940fbf9552df', '8b2aa74a-a0df-4ef7-9a26-cd4f22fa4551',
    'b3c30742-2342-4bf6-b2be-026c5b369eb2', 'ee08e73a-b8a1-41d6-b725-8a38f23ea876', 'a0bf2cfd-60e0-42f1-813c-e7eb3bc123f5', '21e51685-a31c-4741-815f-8b0104964d44', '8179e535-6127-4016-96f3-2da63567f289',
    'tmsZPM6ruXLfwLH8pryWP3YC7uJoULSlMU8ilDIZpTY=', 'SWoi8VO55SGrwtUV7jUvlhT0ZRV+YhSBhn29Zc8dQU4=', '/FpP3YaTsEFjyDR9PAiRLKaVwvRoDjeMHEt4rJZQBOA=', 'ydY9gzAljz9Zg4JfxHv3JCN5rMoEfFap0jFd9xZ3Sys=',
    'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/42101159617', 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/42101714512',
    'errors []', 'VERIFIED', 'ALREADY_ACCEPTED', 'SOURCE_RECONCILIATION_REQUIRED', '#1636', `${PRE.slice(0, 8)} -> ${acceptedRouter.slice(0, 8)}`, 'No SQL']) {
    assert.ok(applied.notes.includes(evidence), evidence);
  }
  assert.ok(PLAN.notes.includes('Recorded in aws/tests/fixtures/production-public-demo-request-applied-manifest-2026-11-05.json. The public-demo-request.mjs row keeps its planning manifest and expected_live null'));
  // The router row has since moved on again: the external disbursement record applied main's bytes from these applied
  // demo request bytes (production run 42879179121, 2026-11-10); the plan as it stood before that apply named the
  // reconciled router manifest and expected these bytes. (The transfer to bank plan, 2026-11-13, planning only, has since
  // moved the row on from the external disbursement applied bytes, externalRouter: the rows are read as they stood before it.)
  const externalRouter = t2bApplied(ROUTER);
  assert.deepEqual(PLAN_PRE_T2B.members[ROUTER], { operation: 'replace', accepted_sha256: externalRouter, expected_live_sha256: externalRouter, sql_before: null, manifest: EXTERNAL_DISBURSEMENT_APPLIED_REL });
  assert.deepEqual(externalDisbursementPre(structuredClone(PLAN_PRE_T2B)).members[ROUTER], { operation: 'replace', accepted_sha256: externalRouter, expected_live_sha256: acceptedRouter, sql_before: null, manifest: EXTERNAL_DISBURSEMENT_ROUTER_REL });
  // (Replays run on the committed plan's router row, which accepts main's bytes.)
  const beforeExternalDisbursement = externalDisbursementPre(structuredClone(PLAN));
  const addImports = localImports(fs.readFileSync(path.join(API, ADD), 'utf8'), ADD).sort();
  assert.deepEqual(manifest.members[ADD], { live_sha256: null, accepted_sha256: acceptedAdd, operation: 'add', required_imports: addImports });
  assert.deepEqual(PLAN.members[ADD], { operation: 'add', accepted_sha256: acceptedAdd, expected_live_sha256: null, sql_before: null, manifest: REL });
  for (const member of [ADD, ROUTER]) assert.equal(resolvePlannedMember(member, { root: ROOT, plan: PLAN }).ok, true, member);
  // The ADD comes before the router that imports it; index.mjs (never overlaid) is untouched.
  assert.ok(localImports(fs.readFileSync(path.join(API, ROUTER), 'utf8'), ROUTER).includes(ADD));
  assert.ok(PLAN.order.indexOf(ADD) < PLAN.order.indexOf(ROUTER));
  assert.ok(PLAN.do_not_overlay.includes('index.mjs'));
  assert.ok(!fs.readFileSync(path.join(API, 'index.mjs'), 'utf8').includes('demo-request'));
  // (The external disbursement ADD, 2026-11-09, follows it in the workflow's list.)
  assert.ok(WORKFLOW.includes(`          - tax-profiles.mjs\n          - ${ADD}\n`));
  const inspect = (member) => ({ ...ENV, CHECKSOPS_PRODUCTION_DEPLOY_MODE: 'inspect', CHECKSOPS_PRODUCTION_OVERLAY_MEMBER: member });
  // The ADD: READY while absent, ALREADY_ACCEPTED at the accepted bytes, a collision for anything else present.
  const readyAdd = await run(inspect(ADD), { root: ROOT, inspectLive: liveFor(ADD) });
  assert.equal(readyAdd.state, 'READY');
  assert.equal(readyAdd.mutation, false);
  assert.equal((await run(inspect(ADD), { root: ROOT, inspectLive: liveFor(ADD, { sha256: acceptedAdd }) })).state, 'ALREADY_ACCEPTED');
  await assert.rejects(
    run(inspect(ADD), { root: ROOT, inspectLive: liveFor(ADD, { sha256: 'c'.repeat(64) }) }),
    (error) => error.code === CODES.DEPLOYMENT_COLLISION,
  );
  // The router row has moved on (the external disbursement record): before its apply, READY from these applied demo
  // request bytes (the live bytes inspect run 42849448973 read, replayed on the pre-apply plan); now ALREADY_ACCEPTED at
  // main's bytes, and these applied demo request bytes, the pre-apply wallet funding bytes, or anything else, a
  // reconciliation stop.
  const readyRouter = await run(inspect(ROUTER), { root: ROOT, plan: beforeExternalDisbursement, inspectLive: liveFor(ROUTER, { sha256: acceptedRouter, plan: beforeExternalDisbursement }) });
  assert.equal(readyRouter.state, 'READY');
  assert.equal(readyRouter.mutation, false);
  assert.equal((await run(inspect(ROUTER), { root: ROOT, inspectLive: liveFor(ROUTER, { sha256: mainRouter }) })).state, 'ALREADY_ACCEPTED');
  // The external disbursement applied bytes are the transfer to bank REPLACE's pre-state (READY).
  // (Replayed on the plan as it stood before the ACH authorization route plan (2026-11-19, planning only), which moved the row on.)
  assert.equal((await run(inspect(ROUTER), { root: ROOT, plan: PLAN_PRE_ACH_REPLAY, inspectLive: liveFor(ROUTER, { sha256: externalRouter, plan: PLAN_PRE_ACH_REPLAY }) })).state, 'READY');
  for (const other of [acceptedRouter, PRE, 'c'.repeat(64)]) {
    await assert.rejects(
      run(inspect(ROUTER), { root: ROOT, inspectLive: liveFor(ROUTER, { sha256: other }) }),
      (error) => error.code === CODES.SOURCE_RECONCILIATION_REQUIRED,
      other,
    );
  }
  // The plan as it stood before this record (the router row expecting e63cfe2d, naming the external disbursement
  // manifest) stops on the live demo request bytes exactly as inspect run 42849448973 did.
  const beforeRecord = structuredClone(PLAN);
  beforeRecord.members[ROUTER] = { ...PLAN.members[ROUTER], expected_live_sha256: PRE, manifest: 'aws/tests/fixtures/production-external-disbursement-manifest-2026-11-09.json' };
  await assert.rejects(
    run(inspect(ROUTER), { root: ROOT, plan: beforeRecord, inspectLive: liveFor(ROUTER, { sha256: acceptedRouter, plan: beforeRecord }) }),
    (error) => error.code === CODES.SOURCE_RECONCILIATION_REQUIRED
      && error.details.expected_live_sha256 === PRE && error.details.actual_live_sha256 === acceptedRouter,
  );
  // The ADD is live at the accepted bytes (inspect run 42849617748): nothing left to apply.
  assert.equal((await run(inspect(ADD), { root: ROOT, inspectLive: liveFor(ADD, { sha256: acceptedAdd }) })).state, 'ALREADY_ACCEPTED');
  // Apply replay (as production run 42104477391 did): the ADD applies into the live package while absent (the router's
  // own apply is covered by the external disbursement test).
  const { deps: addDeps, calls } = applyDeps(ADD);
  const added = await run(applyEnv(ADD), addDeps);
  assert.equal(added.mutation, false);
  assert.deepEqual(calls.receipt.owned_member_ops, { replace: [], add: [ADD] });
  // The bytes: a fixed recipient, no identity, no database, the Class A name dispatched to the public handler.
  const source = fs.readFileSync(path.join(API, ADD), 'utf8');
  assert.match(source, /export const DEMO_REQUEST_RECIPIENT = 'support@checksops\.com';/);
  assert.doesNotMatch(source, /withIdentity|resolveClaims|loadDatabaseCredentials|from 'pg'/);
  const routerSource = fs.readFileSync(path.join(API, ROUTER), 'utf8');
  assert.match(routerSource, /case 'demo-request':\n\s+return handlePublicDemoRequest\(event\);/);
});

test('OCR payee address split (2026-11-06, check 2f676a72): ocr-parse.mjs, check-ocr-provider.mjs, ocr-descriptive-persist.mjs REPLACE the bytes the fourth production rebuild put live; production runs 42258672351, 42259071814 and 42259434861 applied them', async () => {
  const MEMBERS = ['ocr-parse.mjs', 'check-ocr-provider.mjs', 'ocr-descriptive-persist.mjs'];
  const MANIFEST_REL = 'aws/tests/fixtures/production-ocr-payee-address-split-manifest-2026-11-06.json';
  const APPLIED_REL = 'aws/tests/fixtures/production-ocr-payee-address-split-applied-manifest-2026-11-06.json';
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, MANIFEST_REL), 'utf8'));
  const applied = JSON.parse(fs.readFileSync(path.join(ROOT, APPLIED_REL), 'utf8'));
  assert.equal(manifest.workstream_id, 'production-ocr-payee-address-split');
  assert.equal(manifest.deploy_authorized, false);
  assert.match(manifest.authorization, /^Pending owner review \(2026-11-06\)\. Planning only/);
  for (const evidence of ['2f676a72', 'date_1_ins_1_skip_0_multi_0', 'f6a45889f', 'run 41469896446', '1364af787', 'TQowoiwSTGO+SBFVbzpKabESHfDOF5+pLOBXwT7Y0No=', '870cc791-522b-49ee-bb04-4dd4fecc8510', '41463084601', 'SQL 89', 'Staging acceptance: not yet run']) {
    assert.ok(manifest.notes.includes(evidence), evidence);
  }
  assert.deepEqual(Object.keys(manifest.members), MEMBERS);
  // Applied 2026-11-06 in plan order: the record keeps the run evidence; the rows expect the applied bytes and name it.
  assert.equal(applied.workstream_id, 'production-ocr-payee-address-split-applied');
  assert.equal(applied.deploy_authorized, false);
  assert.match(applied.authorization, /^Record only \(2026-11-06\)/);
  assert.deepEqual(Object.keys(applied.members), MEMBERS);
  for (const runId of ['42257524035', '42258549317', '42258672351', '42258823388', '42257917195', '42258980823', '42259071814', '42259223932', '42258265261', '42259339583', '42259434861', '42259553132']) {
    assert.match(applied.notes, new RegExp(`run ${runId}`), runId);
    assert.match(PLAN.notes, new RegExp(runId), runId);
  }
  for (const evidence of ['"DEPLOY ocr-parse.mjs TO PRODUCTION"', '"DEPLOY check-ocr-provider.mjs TO PRODUCTION"', '"DEPLOY ocr-descriptive-persist.mjs TO PRODUCTION"', '8b2aa74a-a0df-4ef7-9a26-cd4f22fa4551', '4ec10aab-fa71-4b6b-a937-43fa3d9b0184', '11e8573d-1aef-4c68-8a3e-e9d9c98f7464', '66d48b29-71b7-411f-b638-99ca45b48514', 'j3KolFXf7WfYAn0vnr3EXVK0kTrZFJOJJJaFXpPCz9I=', 'VERIFIED']) {
    assert.ok(applied.notes.includes(evidence), evidence);
  }
  assert.ok(PLAN.notes.includes('The three OCR rows expect the applied bytes and name the applied record.'));
  // The OCR members come directly before the portal-signing members (which wait on them in plan order),
  // ocr-parse.mjs first (the other two import separatePayeeAddress from it); the Moov send tail stays last.
  const at = PLAN.order.indexOf('homeowner-signing-integration.mjs');
  assert.deepEqual(PLAN.order.slice(at - 3, at), MEMBERS);
  assert.ok(PLAN.notes.includes('the four portal-signing members (held on SQL 127) now wait on the OCR members in plan order'));
  assert.deepEqual(PLAN_PRE_T2B.order.slice(-3), ['providers/production/moov-wallet-fund.mjs', 'providers/production/moov-send.mjs', 'providers.mjs']);
  // The plan as it stood before the applies (the rebuild's bytes expected live, the planning manifest named).
  const before = structuredClone(PLAN);
  for (const member of MEMBERS) {
    const accepted = sha(`aws/functions/api/${member}`);
    const live = manifest.members[member].live_sha256;
    assert.notEqual(accepted, live, member);
    assert.deepEqual(manifest.members[member], { live_sha256: live, accepted_sha256: accepted, operation: 'replace' }, member);
    assert.deepEqual(applied.members[member], { live_sha256: accepted, accepted_sha256: accepted, operation: 'replace', previous_manifest: MANIFEST_REL }, member);
    assert.deepEqual(PLAN.members[member], { operation: 'replace', accepted_sha256: accepted, expected_live_sha256: accepted, sql_before: null, manifest: APPLIED_REL }, member);
    before.members[member] = { ...PLAN.members[member], expected_live_sha256: live, manifest: MANIFEST_REL };
    assert.ok(manifest.notes.includes(`${member} ${live.slice(0, 8)} -> ${accepted.slice(0, 8)}`), member);
    assert.ok(applied.notes.includes(`${live.slice(0, 8)} -> ${accepted.slice(0, 8)}`), member);
    assert.ok(PLAN.notes.includes(`${member} ${live.slice(0, 8)} -> ${accepted.slice(0, 8)}`), member);
    assert.equal(resolvePlannedMember(member, { root: ROOT, plan: PLAN }).ok, true, member);
  }
  for (const member of MEMBERS.slice(1)) {
    const source = fs.readFileSync(path.join(API, member), 'utf8');
    assert.ok(localImports(source, member).includes('ocr-parse.mjs'), member);
    assert.match(source, /separatePayeeAddress/, member);
  }
  // ocr.mjs is never overlaid and is not changed by this plan.
  assert.ok(PLAN.do_not_overlay.includes('ocr.mjs'));
  assert.ok(PLAN.notes.includes('OCR payee address split (2026-11-06'));
  for (const member of MEMBERS) {
    const live = manifest.members[member].live_sha256;
    const inspect = { ...ENV, CHECKSOPS_PRODUCTION_DEPLOY_MODE: 'inspect', CHECKSOPS_PRODUCTION_OVERLAY_MEMBER: member };
    // Before the apply, the planned row took the rebuild's bytes as READY.
    assert.equal((await run(inspect, { root: ROOT, plan: before, inspectLive: liveFor(member, { plan: before }) })).state, 'READY', member);
    // Now the applied bytes are accepted; the pre-apply bytes, or anything else, are a reconciliation stop.
    assert.equal((await run(inspect, { root: ROOT, inspectLive: liveFor(member, { sha256: sha(`aws/functions/api/${member}`) }) })).state, 'ALREADY_ACCEPTED', member);
    for (const other of [live, 'e'.repeat(64)]) {
      await assert.rejects(
        run(inspect, { root: ROOT, inspectLive: liveFor(member, { sha256: other }) }),
        (error) => error.code === CODES.SOURCE_RECONCILIATION_REQUIRED,
        member,
      );
    }
    // The apply as it stood (with every earlier member at its accepted bytes) was ready (test doubles: no mutation).
    const { deps, calls } = applyDeps(member, { plan: before });
    const result = await run(applyEnv(member, { CHECKSOPS_EXPECTED_LIVE_MEMBER_SHA256: live }), deps);
    assert.equal(result.mutation, false, member);
    assert.deepEqual(calls.receipt.owned_member_ops, { replace: [member], add: [] }, member);
  }
  // check-ocr-provider.mjs waited for ocr-parse.mjs: until ocr-parse.mjs was the accepted bytes, the order gate refused.
  const held = applyDeps('check-ocr-provider.mjs', { plan: before, pending: ['ocr-parse.mjs'] });
  await assert.rejects(
    run(applyEnv('check-ocr-provider.mjs', { CHECKSOPS_EXPECTED_LIVE_MEMBER_SHA256: manifest.members['check-ocr-provider.mjs'].live_sha256 }), held.deps),
    (error) => error.code === CODES.DEPLOYMENT_COLLISION && error.details.pending.includes('ocr-parse.mjs'),
  );
});

test('Login MFA (owner 2026-11-06): ADD login-mfa.mjs, then data.mjs REPLACE from the auth.email() applied bytes and auth-financial-totp.mjs REPLACE from the bytes the fourth production rebuild put live, planning only', async () => {
  const ADD = 'login-mfa.mjs';
  const DATA = 'data.mjs';
  const TOTP = 'auth-financial-totp.mjs';
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, LOGIN_MFA_REL), 'utf8'));
  const acceptedAdd = sha(`aws/functions/api/${ADD}`);
  // The data.mjs bytes this REPLACE accepted (overlay run 42284228921 put them live; the record is still pending in
  // this workstream). Main has since moved on (incoming transfers, SQL 144, its own test below).
  const acceptedData = LOGIN_MFA_DATA_BYTES;
  assert.notEqual(acceptedData, sha(`aws/functions/api/${DATA}`));
  // (The SQL 177 bank numbers API plan, 2026-12-04, planning only, has since moved main and the row on from these bytes.)
  const acceptedTotp = sql177Main(TOTP);
  assert.equal(manifest.workstream_id, 'login-mfa');
  assert.equal(manifest.deploy_authorized, false);
  assert.match(manifest.authorization, /^Pending owner review \(2026-11-06\)/);
  assert.equal(manifest.live_lambda, FUNCTION_NAME);
  for (const evidence of ['Login MFA - yes for everyone', 'AWS_LOGIN_MFA_REQUIRED', 'MfaConfiguration OPTIONAL', '41469896446', 'No SQL', 'index.mjs is untouched',
    `${AUTH_EMAIL_VERIFIED_BYTES.slice(0, 8)} -> ${acceptedData.slice(0, 8)}`, `${FINDING8_BYTES.slice(0, 8)} -> ${acceptedTotp.slice(0, 8)}`]) {
    assert.ok(manifest.notes.includes(evidence), evidence);
    assert.ok(PLAN.notes.includes(evidence), evidence);
  }
  // The pre-states: data.mjs as production run 41234874570 applied it; auth-financial-totp.mjs as the fourth production
  // rebuild (apply 41469896446, VERIFIED) put it live, which accepted exactly the finding 8 bytes.
  // The fourth production rebuild (apply 41469896446) is history[3] since the fifth section (inspect 43210883811).
  const rebuildPlan4 = JSON.parse(fs.readFileSync(path.join(ROOT, 'ops/deployment-guard/lambda-rebuild-plan.json'), 'utf8')).environments.production;
  const rebuild = { ...rebuildPlan4.history[3], history: rebuildPlan4.history.slice(0, 3) };
  assert.equal(rebuild.status, 'applied');
  assert.equal(rebuild.applied.run_id, '41469896446');
  assert.equal(rebuild.applied.state, 'VERIFIED');
  assert.equal(rebuild.members[TOTP].accepted_sha256, FINDING8_BYTES);
  assert.equal(rebuild.members[DATA], undefined);
  assert.deepEqual(manifest.members[DATA], { live_sha256: AUTH_EMAIL_VERIFIED_BYTES, accepted_sha256: acceptedData, operation: 'replace', previous_manifest: AUTH_EMAIL_VERIFIED_APPLIED_REL });
  assert.deepEqual(manifest.members[TOTP], { live_sha256: FINDING8_BYTES, accepted_sha256: acceptedTotp, operation: 'replace', previous_manifest: ENROLL_EMAIL_REL });
  // The data.mjs row has moved on from these bytes to the incoming transfers REPLACE (SQL 144), which started from them
  // and was applied 2026-11-07 (production run 42323230515); this workstream's manifest keeps what it recorded.
  assert.deepEqual(PLAN_PRE_SQL177.members[DATA], dataRowNow());
  assert.equal(RECORDED_2026_11_PRE[DATA].expected_live_sha256, acceptedData);
  assert.deepEqual(PLAN_PRE_SQL177.members[TOTP], { operation: 'replace', accepted_sha256: acceptedTotp, expected_live_sha256: FINDING8_BYTES, sql_before: SQL132_FILE, manifest: LOGIN_MFA_REL });
  const addImports = localImports(fs.readFileSync(path.join(API, ADD), 'utf8'), ADD).sort();
  assert.deepEqual(addImports, ['ops-readiness.mjs', 'providers/production/moov-fund-authz.mjs']);
  assert.deepEqual(manifest.members[ADD], { live_sha256: null, accepted_sha256: acceptedAdd, operation: 'add', required_imports: addImports });
  assert.deepEqual(PLAN.members[ADD], { operation: 'add', accepted_sha256: acceptedAdd, expected_live_sha256: null, sql_before: null, manifest: LOGIN_MFA_REL });
  for (const member of [ADD, DATA, TOTP]) assert.equal(resolvePlannedMember(member, { root: ROOT, plan: PLAN }).ok, true, member);
  // The ADD comes before both members that import it; index.mjs (never overlaid) is untouched.
  for (const importer of [DATA, TOTP]) {
    assert.ok(localImports(fs.readFileSync(path.join(API, importer), 'utf8'), importer).includes(ADD), importer);
    assert.ok(PLAN.order.indexOf(ADD) < PLAN.order.indexOf(importer), importer);
  }
  assert.ok(PLAN.do_not_overlay.includes('index.mjs'));
  assert.ok(!fs.readFileSync(path.join(API, 'index.mjs'), 'utf8').includes('login-mfa'));
  assert.ok(WORKFLOW.includes(`          - providers/checkalt-account-mask.mjs\n          - ${ADD}\n          - ${DATA}\n`));
  const inspect = (member) => ({ ...ENV, CHECKSOPS_PRODUCTION_DEPLOY_MODE: 'inspect', CHECKSOPS_PRODUCTION_OVERLAY_MEMBER: member });
  // The ADD: READY while absent, ALREADY_ACCEPTED at the accepted bytes, a collision for anything else present.
  assert.equal((await run(inspect(ADD), { root: ROOT, inspectLive: liveFor(ADD) })).state, 'READY');
  assert.equal((await run(inspect(ADD), { root: ROOT, inspectLive: liveFor(ADD, { sha256: acceptedAdd }) })).state, 'ALREADY_ACCEPTED');
  await assert.rejects(
    run(inspect(ADD), { root: ROOT, inspectLive: liveFor(ADD, { sha256: 'c'.repeat(64) }) }),
    (error) => error.code === CODES.DEPLOYMENT_COLLISION,
  );
  // Each REPLACE: READY from its recorded pre-state, ALREADY_ACCEPTED at main's bytes, a stop for anything else.
  // data.mjs: before the incoming transfers apply its row started from this REPLACE's accepted bytes (READY on them);
  // main's bytes are live now, and this REPLACE's bytes and the auth.email() bytes are a reconciliation stop like
  // anything older.
  const dataPre = recorded2026_11Pre(structuredClone(PLAN));
  const dataReady = await run(inspect(DATA), { root: ROOT, plan: dataPre, inspectLive: liveFor(DATA, { sha256: acceptedData, plan: dataPre }) });
  assert.equal(dataReady.state, 'READY');
  assert.equal(dataReady.mutation, false);
  assert.equal((await run(inspect(DATA), { root: ROOT, inspectLive: liveFor(DATA, { sha256: sha(`aws/functions/api/${DATA}`) }) })).state, 'ALREADY_ACCEPTED');
  for (const other of [acceptedData, AUTH_EMAIL_VERIFIED_BYTES, 'c'.repeat(64)]) {
    await assert.rejects(
      run(inspect(DATA), { root: ROOT, inspectLive: liveFor(DATA, { sha256: other }) }),
      (error) => error.code === CODES.SOURCE_RECONCILIATION_REQUIRED,
      other,
    );
  }
  // auth-financial-totp.mjs: replayed on the plan as it stood before the SQL 177 bank numbers API plan, with main's bytes
  // accepted as other replays are. Its accepted bytes are what that later plan starts from: READY on today's plan, and
  // main's bytes ALREADY_ACCEPTED.
  const totpPre = structuredClone(PLAN_PRE_SQL177);
  totpPre.members[TOTP].accepted_sha256 = sha(`aws/functions/api/${TOTP}`);
  for (const [member, pre, accepted] of [[TOTP, FINDING8_BYTES, acceptedTotp]]) {
    const ready = await run(inspect(member), { root: ROOT, plan: totpPre, inspectLive: liveFor(member, { sha256: pre, plan: totpPre }) });
    assert.equal(ready.state, 'READY', member);
    assert.equal(ready.mutation, false, member);
    assert.equal((await run(inspect(member), { root: ROOT, inspectLive: liveFor(member, { sha256: accepted }) })).state, 'READY', member);
    assert.equal((await run(inspect(member), { root: ROOT, inspectLive: liveFor(member, { sha256: sha(`aws/functions/api/${member}`) }) })).state, 'ALREADY_ACCEPTED', member);
    await assert.rejects(
      run(inspect(member), { root: ROOT, inspectLive: liveFor(member, { sha256: 'c'.repeat(64) }) }),
      (error) => error.code === CODES.SOURCE_RECONCILIATION_REQUIRED,
      member,
    );
  }
  // Apply: data.mjs is refused while the ADD is not live (its import would not link) ...
  await assert.rejects(
    run(applyEnv(DATA), applyDeps(DATA, { pending: [ADD] }).deps),
    (error) => error.code === CODES.DEPLOYMENT_COLLISION,
  );
  // ... the ADD applies into the live package ...
  const { deps: addDeps, calls } = applyDeps(ADD);
  const added = await run(applyEnv(ADD), addDeps);
  assert.equal(added.mutation, false);
  assert.deepEqual(calls.receipt.owned_member_ops, { replace: [], add: [ADD] });
  // ... and data.mjs then links.
  const data = await run(applyEnv(DATA), applyDeps(DATA).deps);
  assert.equal(data.mutation, false);
  // The bytes: off unless the flag is 'true'; the gate sits in withIdentity between the mapping and the handler.
  const source = fs.readFileSync(path.join(API, ADD), 'utf8');
  assert.match(source, /export const LOGIN_MFA_FLAG = 'AWS_LOGIN_MFA_REQUIRED';/);
  assert.match(source, /export const LOGIN_MFA_ACTION = 'login\.mfa';/);
  assert.match(fs.readFileSync(path.join(API, DATA), 'utf8'), /const loginMfaRefusal = await \(deps\.enforceLoginMfa \|\| enforceLoginMfa\)\(\{/);
});

test('Fee pull savepoints (production incident 2026-11-06): tenant-collection-v2.mjs then tenant-billing-engine.mjs REPLACE from the money-write bytes the fourth production rebuild put live; production runs 42302929689 and 42303279340 applied them', async () => {
  const COLLECTION = 'tenant-collection-v2.mjs';
  const ENGINE = 'tenant-billing-engine.mjs';
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, FEE_PULL_SAVEPOINTS_REL), 'utf8'));
  const applied = JSON.parse(fs.readFileSync(path.join(ROOT, FEE_PULL_SAVEPOINTS_APPLIED_REL), 'utf8'));
  assert.equal(manifest.workstream_id, 'fee-pull-savepoints');
  assert.equal(manifest.deploy_authorized, false);
  assert.match(manifest.authorization, /^Pending owner review/);
  assert.equal(manifest.live_lambda, FUNCTION_NAME);
  assert.deepEqual(Object.keys(manifest.members), FEE_PULL_SAVEPOINTS_MEMBERS);
  // The pre-state of each row is what the fourth production rebuild (apply 41469896446, VERIFIED) accepted and put
  // live: the money-write flag bytes.
  // The fourth production rebuild (apply 41469896446) is history[3] since the fifth section (inspect 43210883811).
  const rebuildPlan4 = JSON.parse(fs.readFileSync(path.join(ROOT, 'ops/deployment-guard/lambda-rebuild-plan.json'), 'utf8')).environments.production;
  const rebuild = { ...rebuildPlan4.history[3], history: rebuildPlan4.history.slice(0, 3) };
  assert.equal(rebuild.status, 'applied');
  assert.equal(rebuild.applied.run_id, '41469896446');
  assert.equal(rebuild.applied.state, 'VERIFIED');
  // Applied 2026-11-06 in plan order: the record keeps the run evidence; the rows expect the applied bytes and name it.
  assert.equal(applied.workstream_id, 'fee-pull-savepoints-applied');
  assert.equal(applied.deploy_authorized, false);
  assert.match(applied.authorization, /^Record only \(2026-11-06\)/);
  assert.equal(applied.live_lambda, FUNCTION_NAME);
  assert.deepEqual(Object.keys(applied.members), FEE_PULL_SAVEPOINTS_MEMBERS);
  for (const runId of ['42283798092', '42283910495', '42284040646', '42302831040', '42302929689', '42303127509', '42284171581', '42284255536', '42284361398', '42303201743', '42303279340', '42303399650']) {
    assert.match(applied.notes, new RegExp(`run ${runId}`), runId);
    assert.match(PLAN.notes, new RegExp(runId), runId);
  }
  for (const evidence of ['"DEPLOY tenant-collection-v2.mjs TO PRODUCTION"', '"DEPLOY tenant-billing-engine.mjs TO PRODUCTION"', 'acb086d6-0f43-487d-b4eb-eac260c1c6f8', 'b3550adb-920c-46f4-92f1-2da9ea4b1e55', 'VERIFIED', 'aae6dda62', '2db02f2b6']) {
    assert.ok(applied.notes.includes(evidence), evidence);
  }
  assert.ok(PLAN.notes.includes('The two fee pull rows expect the applied bytes and name the applied record.'));
  // The plan as it stood before the applies (the money-write bytes expected live, the planning manifest named).
  const before = structuredClone(PLAN);
  for (const member of FEE_PULL_SAVEPOINTS_MEMBERS) {
    const pre = MONEY_WRITE_FLAG.members[member].accepted_sha256;
    // Collection v2's row has since moved on to the fee leg REPLACE (SQL 145, its own test below): this manifest's
    // accepted bytes are that row's pre-state, and main has moved on from them.
    // The engine's row has since moved on to the usage fees REPLACE (2026-11-10, SQL 152, planning only), which starts
    // from the applied bytes: main has moved on from them too.
    const accepted = member === FEE_LEG_MEMBER ? FEE_PULL_COLLECTION_BYTES : beforeUsageFees(member);
    if (member === FEE_LEG_MEMBER || laterPlan(member)) assert.notEqual(sha(`aws/functions/api/${member}`), accepted, member);
    assert.equal(rebuild.members[member].accepted_sha256, pre, member);
    assert.notEqual(accepted, pre, member);
    assert.deepEqual(manifest.members[member], { live_sha256: pre, accepted_sha256: accepted, operation: 'replace', previous_manifest: MONEY_WRITE_FLAG_REL }, member);
    assert.deepEqual(applied.members[member], { live_sha256: accepted, accepted_sha256: accepted, operation: 'replace', previous_manifest: FEE_PULL_SAVEPOINTS_REL }, member);
    if (member === FEE_LEG_MEMBER) {
      // The row has since moved on to the fee leg REPLACE (SQL 145), which started from the applied bytes (its planning
      // manifest's live bytes) and was applied 2026-11-07 (production run 42366401914): main's bytes expected live,
      // naming the fee leg applied record.
      assert.equal(JSON.parse(fs.readFileSync(path.join(ROOT, FEE_LEG_API_REL), 'utf8')).members[member].live_sha256, accepted, member);
      assert.equal(PLAN.members[member].manifest, FEE_LEG_API_APPLIED_REL, member);
      assert.equal(PLAN.members[member].expected_live_sha256, sha(`aws/functions/api/${member}`), member);
    } else if (laterPlan(member)) {
      // (Since moved on again by the Starter Package plan, SQL 151, which supersedes the usage fees bytes, never applied,
      // and then by the second mortgagee fee plan, which supersedes the Starter Package bytes, never applied.)
      // (The engine's applied second mortgagee fee bytes stand for main's: the no additional-check charge plan, planning
      // only, has moved the row on from them since: noAdditionalApplied.)
      const later = laterPlan(member);
      assert.deepEqual(PLAN_1111_PRE.members[member], {
        operation: 'replace',
        accepted_sha256: noAdditionalApplied(member),
        expected_live_sha256: accepted,
        sql_before: later.sql,
        manifest: later.rel,
      }, member);
      assert.deepEqual(
        [later.entry.live_sha256, later.entry.accepted_sha256, later.entry.operation, later.entry.previous_manifest],
        [accepted, noAdditionalApplied(member), 'replace', FEE_PULL_SAVEPOINTS_APPLIED_REL], member);
      if (later.rel === STARTER_PACKAGE_REL && USAGE_FEES.members[member]) {
        assert.equal(later.entry.supersedes_unapplied_manifest, USAGE_FEES_REL, member);
        assert.equal(USAGE_FEES.members[member].live_sha256, accepted, member);
        assert.notEqual(USAGE_FEES.members[member].accepted_sha256, sha(`aws/functions/api/${member}`), member);
      }
      if (later.rel === SECOND_MORTGAGEE_FEE_REL) {
        // (And on again by the second mortgagee fee plan, 2026-11-11, which supersedes the Starter Package's unapplied
        // bytes, themselves superseding the usage fees plan's: same live bytes, same hold.)
        assert.equal(later.entry.supersedes_unapplied_manifest, STARTER_PACKAGE_REL, member);
        assert.equal(STARTER_PACKAGE.members[member].live_sha256, accepted, member);
        assert.equal(STARTER_PACKAGE.members[member].supersedes_unapplied_manifest, USAGE_FEES_REL, member);
        assert.notEqual(STARTER_PACKAGE.members[member].accepted_sha256, sha(`aws/functions/api/${member}`), member);
      }
    } else {
      assert.deepEqual(PLAN.members[member], {
        operation: 'replace',
        accepted_sha256: accepted,
        expected_live_sha256: accepted,
        sql_before: member === ENGINE ? 'aws/workflows/sql/120_usage_events_at_approval_and_send.sql' : null,
        manifest: FEE_PULL_SAVEPOINTS_APPLIED_REL,
      }, member);
    }
    before.members[member] = { ...PLAN.members[member], expected_live_sha256: pre, manifest: FEE_PULL_SAVEPOINTS_REL };
    assert.deepEqual(RECORDED_2026_11_PRE[member], { expected_live_sha256: pre, manifest: FEE_PULL_SAVEPOINTS_REL }, member);
    const evidence = `${member} ${pre.slice(0, 8)} -> ${accepted.slice(0, 8)}`;
    assert.ok(manifest.notes.includes(evidence), evidence);
    assert.ok(applied.notes.includes(`${pre.slice(0, 8)} -> ${accepted.slice(0, 8)}`), evidence);
    assert.ok(PLAN.notes.includes(evidence), evidence);
    assert.equal(resolvePlannedMember(member, { root: ROOT, plan: PLAN }).ok, true, member);
  }
  for (const evidence of ['a4d1ca95', '25P02', '41469896446', 'No SQL', 'Planning only']) {
    assert.ok(PLAN.notes.includes(evidence), evidence);
  }
  for (const evidence of ['a4d1ca95', '25P02', '41469896446', 'No SQL', 'billing_pull_statement_failed']) {
    assert.ok(manifest.notes.includes(evidence), evidence);
  }
  // The engine imports the new savepoint and replay helpers from collection v2: collection v2 goes first.
  assert.ok(PLAN.order.indexOf(COLLECTION) < PLAN.order.indexOf(ENGINE));
  const engineSource = fs.readFileSync(path.join(API, ENGINE), 'utf8');
  assert.match(engineSource, /idempotentReplayTransfer,\n\s+logPullStatementFailure,\n\s+receivedCentsFromLegs,\n\s+savepointQuery,\n\s+withSavepoint,\n\} from '\.\/tenant-collection-v2\.mjs';/);
  // Collection v2's one new import is sanitizeLogText from data.mjs. Production's data.mjs (the auth.email() bytes,
  // run 41234874570) exports it: the live engine bytes already import it from there (finding 25); the login MFA
  // data.mjs (live since overlay run 42284228921) and the incoming transfers data.mjs (live since production run
  // 42323230515) keep it. Neither order nor the data.mjs row changed for this workstream.
  const collectionSource = fs.readFileSync(path.join(API, COLLECTION), 'utf8');
  assert.deepEqual(localImports(collectionSource, COLLECTION).sort(), ['data.mjs', 'money-write-flag.mjs', 'providers/parity/moov-wallet.mjs']);
  assert.match(collectionSource, /^import \{ sanitizeLogText \} from '\.\/data\.mjs';$/m);
  assert.equal(PLAN_PRE_SQL177.members['data.mjs'].expected_live_sha256, sql177Main('data.mjs'));
  assert.match(fs.readFileSync(path.join(API, 'data.mjs'), 'utf8'), /export const sanitizeLogText/);
  // Inspect: before the applies, READY on the rebuild's bytes; now ALREADY_ACCEPTED on main's, and the rebuild's
  // bytes, or anything else, a reconciliation stop.
  for (const member of FEE_PULL_SAVEPOINTS_MEMBERS) {
    const inspect = { ...ENV, CHECKSOPS_PRODUCTION_DEPLOY_MODE: 'inspect', CHECKSOPS_PRODUCTION_OVERLAY_MEMBER: member };
    const pre = before.members[member].expected_live_sha256;
    const ready = await run(inspect, { root: ROOT, plan: before, inspectLive: liveFor(member, { sha256: pre, plan: before }) });
    assert.equal(ready.state, 'READY', member);
    assert.equal(ready.mutation, false, member);
    assert.equal((await run(inspect, { root: ROOT, inspectLive: liveFor(member, { sha256: sha(`aws/functions/api/${member}`) }) })).state, 'ALREADY_ACCEPTED', member);
    for (const other of [pre, MONEY_WRITE_FLAG.members[member].live_sha256, 'c'.repeat(64)]) {
      await assert.rejects(
        run(inspect, { root: ROOT, inspectLive: liveFor(member, { sha256: other }) }),
        (error) => error.code === CODES.SOURCE_RECONCILIATION_REQUIRED,
        `${member} ${other}`,
      );
    }
  }
});

test('Incoming transfers API (SQL 144, 2026-11-07): data.mjs REPLACE from the login MFA bytes overlay run 42284228921 put live, SQL 53 still first; production run 42323230515 applied it', async () => {
  const MEMBER = 'data.mjs';
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, INCOMING_TRANSFERS_API_REL), 'utf8'));
  const applied = JSON.parse(fs.readFileSync(path.join(ROOT, INCOMING_TRANSFERS_API_APPLIED_REL), 'utf8'));
  // The bytes this change applied: main's until the shared check source sends plan (2026-11-13) moved the row on.
  const accepted = SHARED_SOURCE_SENDS_API.members[MEMBER].live_sha256;
  assert.notEqual(accepted, sha(`aws/functions/api/${MEMBER}`));
  assert.equal(manifest.workstream_id, 'incoming-transfers-api');
  assert.equal(manifest.deploy_authorized, false);
  assert.match(manifest.authorization, /^Pending owner review \(2026-11-07\)/);
  assert.equal(manifest.live_lambda, FUNCTION_NAME);
  // The pre-state is the login MFA REPLACE's accepted bytes; that workstream's manifest keeps what it recorded.
  const loginMfa = JSON.parse(fs.readFileSync(path.join(ROOT, LOGIN_MFA_REL), 'utf8')).members[MEMBER];
  assert.deepEqual(loginMfa, { live_sha256: AUTH_EMAIL_VERIFIED_BYTES, accepted_sha256: LOGIN_MFA_DATA_BYTES, operation: 'replace', previous_manifest: AUTH_EMAIL_VERIFIED_APPLIED_REL });
  assert.notEqual(accepted, LOGIN_MFA_DATA_BYTES);
  assert.deepEqual(manifest.members, { [MEMBER]: { live_sha256: LOGIN_MFA_DATA_BYTES, accepted_sha256: accepted, operation: 'replace', previous_manifest: LOGIN_MFA_REL } });
  // Applied 2026-11-07: the record keeps the run evidence; the row expects the applied bytes and names it. The login
  // MFA apply of data.mjs (overlay run 42284228921) stays that workstream's record.
  assert.equal(applied.workstream_id, 'incoming-transfers-api-applied');
  assert.equal(applied.deploy_authorized, false);
  assert.match(applied.authorization, /^Record only \(2026-11-07\)/);
  assert.equal(applied.live_lambda, FUNCTION_NAME);
  assert.deepEqual(applied.members, { [MEMBER]: { live_sha256: accepted, accepted_sha256: accepted, operation: 'replace', previous_manifest: INCOMING_TRANSFERS_API_REL } });
  assert.equal(INCOMING_TRANSFERS_DATA_BYTES, accepted);
  for (const runId of ['42322960352', '42323031961', '42323105900', '42323176072', '42323230515', '42323297612']) {
    assert.match(applied.notes, new RegExp(`run ${runId}`), runId);
    assert.match(PLAN.notes, new RegExp(runId), runId);
  }
  for (const evidence of ['"DEPLOY data.mjs TO PRODUCTION"', 'b3550adb-920c-46f4-92f1-2da9ea4b1e55', '58f1d917-b324-4a90-952d-8e4a43cf50d1', 'VERIFIED', '914f87bb5', `${LOGIN_MFA_DATA_BYTES.slice(0, 8)} -> ${accepted.slice(0, 8)}`, 'production-login-mfa-manifest-2026-11-06.json keeps what it recorded']) {
    assert.ok(applied.notes.includes(evidence), evidence);
  }
  assert.ok(PLAN.notes.includes('The data.mjs row expects the applied bytes and names the incoming transfers applied record'));
  // The row has since moved on (the shared check source sends REPLACE, its own test below): it expects these applied
  // bytes live and names that planning manifest, which chains to this applied record.
  assert.equal(SHARED_SOURCE_SENDS_API.members[MEMBER].previous_manifest, INCOMING_TRANSFERS_API_APPLIED_REL);
  assert.deepEqual(PLAN_PRE_SQL177.members[MEMBER], dataRowNow());
  // (As it stood before the SQL 177 bank numbers API plan, 2026-12-04, planning only, which moved main and the row on.)
  assert.deepEqual(PLAN_PRE_SQL177.members[MEMBER], {
    operation: 'replace',
    accepted_sha256: sql177Main(MEMBER),
    expected_live_sha256: sql177Main(MEMBER),
    sql_before: 'aws/workflows/sql/53_claim_settlement_breakdown.sql',
    manifest: SHARED_SOURCE_SENDS_API_APPLIED_REL,
  });
  // The plan as it stood before the apply (the login MFA bytes expected live, the planning manifest named).
  const before = structuredClone(PLAN);
  before.members[MEMBER] = { ...PLAN.members[MEMBER], expected_live_sha256: LOGIN_MFA_DATA_BYTES, manifest: INCOMING_TRANSFERS_API_REL };
  assert.deepEqual(RECORDED_2026_11_PRE[MEMBER], { expected_live_sha256: LOGIN_MFA_DATA_BYTES, manifest: INCOMING_TRANSFERS_API_REL });
  assert.equal(PLAN.sql_prerequisites[PLAN.members[MEMBER].sql_before].verified_live, true);
  const evidence = `REPLACE data.mjs ${LOGIN_MFA_DATA_BYTES.slice(0, 8)} -> ${accepted.slice(0, 8)}`;
  assert.ok(manifest.notes.includes(evidence), evidence);
  assert.ok(PLAN.notes.includes(evidence), evidence);
  for (const text of ['42284228921', 'SQL 144', 'get_tenant_incoming_transfers', 'still pending', 'No SQL']) {
    assert.ok(manifest.notes.includes(text), text);
    assert.ok(PLAN.notes.includes(text), text);
  }
  assert.ok(PLAN.notes.includes('Planning only'));
  // No new import: the order is unchanged (login-mfa.mjs and claim-settlement-rpc.mjs still before data.mjs).
  assert.ok(PLAN.order.indexOf('login-mfa.mjs') < PLAN.order.indexOf(MEMBER));
  assert.ok(PLAN.order.indexOf('claim-settlement-rpc.mjs') < PLAN.order.indexOf(MEMBER));
  assert.equal(resolvePlannedMember(MEMBER, { root: ROOT, plan: PLAN }).ok, true);
  const source = fs.readFileSync(path.join(API, MEMBER), 'utf8');
  assert.match(source, /'get_tenant_incoming_transfers',/);
  assert.match(source, /get_tenant_incoming_transfers: \{ tenant: '_tenant_id' \},/);
  // Inspect: before the apply, READY on the login MFA bytes; now these applied bytes were replaced by the shared check
  // source sends apply (production run 43353745389): they, the login MFA bytes, or anything else, a reconciliation stop.
  const inspect = { ...ENV, CHECKSOPS_PRODUCTION_DEPLOY_MODE: 'inspect', CHECKSOPS_PRODUCTION_OVERLAY_MEMBER: MEMBER };
  const ready = await run(inspect, { root: ROOT, plan: before, inspectLive: liveFor(MEMBER, { sha256: LOGIN_MFA_DATA_BYTES, plan: before }) });
  assert.equal(ready.state, 'READY');
  assert.equal(ready.mutation, false);
  for (const other of [accepted, LOGIN_MFA_DATA_BYTES, AUTH_EMAIL_VERIFIED_BYTES, 'c'.repeat(64)]) {
    await assert.rejects(
      run(inspect, { root: ROOT, inspectLive: liveFor(MEMBER, { sha256: other }) }),
      (error) => error.code === CODES.SOURCE_RECONCILIATION_REQUIRED,
      other,
    );
  }
});

test('Shared check source sends API (SQL 162, 2026-11-13): data.mjs REPLACE from the incoming transfers applied bytes, SQL 53 still first, no SQL; production run 43353745389 applied it', async () => {
  const MEMBER = 'data.mjs';
  const LIVE = JSON.parse(fs.readFileSync(path.join(ROOT, INCOMING_TRANSFERS_API_APPLIED_REL), 'utf8')).members[MEMBER].accepted_sha256;
  // (The bytes production run 43353745389 applied; the SQL 177 bank numbers API plan, 2026-12-04, has since moved main on.)
  const accepted = sql177Main(MEMBER);
  assert.equal(LIVE, INCOMING_TRANSFERS_DATA_BYTES);
  assert.notEqual(accepted, LIVE);
  const manifest = SHARED_SOURCE_SENDS_API;
  assert.equal(manifest.workstream_id, 'shared-check-source-sends-api');
  assert.equal(manifest.deploy_authorized, false);
  assert.match(manifest.authorization, /^Pending owner review \(2026-11-13\)/);
  assert.equal(manifest.live_lambda, FUNCTION_NAME);
  assert.deepEqual(manifest.members, { [MEMBER]: { live_sha256: LIVE, accepted_sha256: accepted, operation: 'replace', previous_manifest: INCOMING_TRANSFERS_API_APPLIED_REL } });
  for (const text of ['"Sends to someone other than the partner"', 'SQL 162', 'get_shared_check_source_sends', '92eafa26-5f02-4067-b25e-b93671aafb18', 'No SQL', 'Not authorized, not applied.']) {
    assert.ok(manifest.notes.includes(text), text);
  }
  assert.ok(manifest.notes.includes(`REPLACE data.mjs ${LIVE.slice(0, 8)} -> ${accepted.slice(0, 8)}`));
  assert.ok(PLAN.notes.includes(`Shared check source sends API (2026-11-13, owner "Sends to someone other than the partner"; SQL 162 applied in staging and in production 2026-11-13): REPLACE data.mjs ${LIVE.slice(0, 8)} -> ${accepted.slice(0, 8)}, planning only`));
  assert.ok(PLAN.notes.includes('Shared check source sends API applied (2026-11-13, owner "DEPLOY data.mjs TO PRODUCTION")'));
  // Applied 2026-11-13: the applied record chains to the planning manifest; the row expects main's bytes and names it.
  const record = JSON.parse(fs.readFileSync(path.join(ROOT, SHARED_SOURCE_SENDS_API_APPLIED_REL), 'utf8'));
  assert.equal(record.workstream_id, 'shared-check-source-sends-api-applied');
  assert.equal(record.deploy_authorized, false);
  assert.match(record.authorization, /^Record only \(2026-11-13\)/);
  assert.deepEqual(record.members, { [MEMBER]: { live_sha256: accepted, accepted_sha256: accepted, operation: 'replace', previous_manifest: SHARED_SOURCE_SENDS_API_REL } });
  for (const runId of ['43351564378', '43352295407', '43353097101', '43353100820', '43353745389', '43354396250']) {
    assert.match(record.notes, new RegExp(`run ${runId}`), runId);
    assert.match(PLAN.notes, new RegExp(runId), runId);
  }
  for (const text of ['VERIFIED', 'e07dba65-259c-467d-b2b6-f8d49eaeef12', '"DEPLOY data.mjs TO PRODUCTION"', 'SQL 162 was applied in production first']) {
    assert.ok(record.notes.includes(text), text);
  }
  assert.deepEqual(PLAN_PRE_SQL177.members[MEMBER], dataRowNow());
  assert.equal(PLAN.sql_prerequisites[PLAN.members[MEMBER].sql_before].verified_live, true);
  // No new import: the order is unchanged.
  assert.ok(PLAN.order.indexOf('login-mfa.mjs') < PLAN.order.indexOf(MEMBER));
  assert.ok(PLAN.order.indexOf('claim-settlement-rpc.mjs') < PLAN.order.indexOf(MEMBER));
  assert.equal(resolvePlannedMember(MEMBER, { root: ROOT, plan: PLAN }).ok, true);
  assert.equal(approvalPhrase(MEMBER), `DEPLOY ${MEMBER} TO PRODUCTION`);
  // The change is the read list and its tenant gate only.
  const source = fs.readFileSync(path.join(API, MEMBER), 'utf8');
  assert.match(source, /'get_shared_check_source_sends',/);
  assert.match(source, /get_shared_check_source_sends: \{ tenant: '_tenant_id' \},/);
  assert.equal([...source.matchAll(/get_shared_check_source_sends/g)].length, 2);
  const inspect = { ...ENV, CHECKSOPS_PRODUCTION_DEPLOY_MODE: 'inspect', CHECKSOPS_PRODUCTION_OVERLAY_MEMBER: MEMBER };
  // Before the apply the planned row took the incoming transfers applied bytes as READY; now main's bytes are done.
  const before = structuredClone(PLAN);
  before.members[MEMBER] = { ...PLAN.members[MEMBER], expected_live_sha256: LIVE, manifest: SHARED_SOURCE_SENDS_API_REL };
  assert.equal((await run(inspect, { root: ROOT, plan: before, inspectLive: liveFor(MEMBER, { sha256: LIVE, plan: before }) })).state, 'READY');
  // (Since the SQL 177 bank numbers API plan, those applied bytes are its starting point: READY; main's bytes ALREADY_ACCEPTED.)
  assert.equal((await run(inspect, { root: ROOT, inspectLive: liveFor(MEMBER, { sha256: accepted }) })).state, 'READY');
  assert.equal((await run(inspect, { root: ROOT, inspectLive: liveFor(MEMBER, { sha256: sha(`aws/functions/api/${MEMBER}`) }) })).state, 'ALREADY_ACCEPTED');
  for (const other of [LIVE, LOGIN_MFA_DATA_BYTES, 'c'.repeat(64)]) {
    await assert.rejects(
      run(inspect, { root: ROOT, inspectLive: liveFor(MEMBER, { sha256: other }) }),
      (error) => error.code === CODES.SOURCE_RECONCILIATION_REQUIRED,
      other,
    );
  }
});

test('Fee leg API (SQL 145, 2026-11-07): tenant-collection-v2.mjs REPLACE from the fee pull savepoints bytes, held for SQL 145; production run 42366401914 applied it', async () => {
  const MEMBER = FEE_LEG_MEMBER;
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, FEE_LEG_API_REL), 'utf8'));
  const applied = JSON.parse(fs.readFileSync(path.join(ROOT, FEE_LEG_API_APPLIED_REL), 'utf8'));
  const accepted = sha(`aws/functions/api/${MEMBER}`);
  assert.equal(manifest.workstream_id, 'fee-leg-api');
  assert.equal(manifest.deploy_authorized, false);
  assert.match(manifest.authorization, /^Pending owner review \(2026-11-07\)/);
  assert.equal(manifest.live_lambda, FUNCTION_NAME);
  // The pre-state is the fee pull savepoints REPLACE's accepted bytes, applied 2026-11-06 (production run 42302929689,
  // its applied record); both of that workstream's manifests keep what they recorded.
  const feePull = JSON.parse(fs.readFileSync(path.join(ROOT, FEE_PULL_SAVEPOINTS_REL), 'utf8')).members[MEMBER];
  assert.deepEqual(feePull, { live_sha256: MONEY_WRITE_FLAG.members[MEMBER].accepted_sha256, accepted_sha256: FEE_PULL_COLLECTION_BYTES, operation: 'replace', previous_manifest: MONEY_WRITE_FLAG_REL });
  const feePullApplied = JSON.parse(fs.readFileSync(path.join(ROOT, FEE_PULL_SAVEPOINTS_APPLIED_REL), 'utf8')).members[MEMBER];
  assert.deepEqual(feePullApplied, { live_sha256: FEE_PULL_COLLECTION_BYTES, accepted_sha256: FEE_PULL_COLLECTION_BYTES, operation: 'replace', previous_manifest: FEE_PULL_SAVEPOINTS_REL });
  assert.notEqual(accepted, FEE_PULL_COLLECTION_BYTES);
  assert.deepEqual(manifest.members, { [MEMBER]: { live_sha256: FEE_PULL_COLLECTION_BYTES, accepted_sha256: accepted, operation: 'replace', previous_manifest: FEE_PULL_SAVEPOINTS_APPLIED_REL } });
  // Applied 2026-11-07: the record keeps the run evidence; the row expects the applied bytes and names it (sql_before
  // SQL 145 stays). The planning manifest and the fee pull savepoints records keep what they recorded.
  assert.equal(applied.workstream_id, 'fee-leg-api-applied');
  assert.equal(applied.deploy_authorized, false);
  assert.match(applied.authorization, /^Record only \(2026-11-07\)/);
  assert.equal(applied.live_lambda, FUNCTION_NAME);
  assert.deepEqual(applied.members, { [MEMBER]: { live_sha256: accepted, accepted_sha256: accepted, operation: 'replace', previous_manifest: FEE_LEG_API_REL } });
  assert.equal(FEE_PULL_COLLECTION_BYTES, '45a78f0e66acb4cbd94b991f530870362644068a3b0e3ced8e88530e37083592');
  assert.equal(accepted, 'f22fd96b72551714b3ab3320290ffbac6ae87524c7c5df0daa7a54d243892fb0');
  for (const runId of ['42366166239', '42366214743', '42366274627', '42366340686', '42366401914', '42366470388']) {
    assert.match(applied.notes, new RegExp(`run ${runId}`), runId);
    assert.match(PLAN.notes, new RegExp(runId), runId);
  }
  for (const evidence of ['"DEPLOY tenant-collection-v2.mjs TO PRODUCTION"', '"merge 1686 then DEPLOY tenant-collection-v2.mjs TO PRODUCTION"', '"build the fee leg fix"', 'job 128385278866', 'b5705836-d6b3-407a-b0aa-af2b201a7d03', 'cfea9832-29e2-4952-b58f-efddd195b980', 'jWDF00z34DTzkxE83oUJoFvVrwKyZS5ErjmIN2gG3Ks=', 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/42366214743', 'VERIFIED', 'ALREADY_ACCEPTED', '408abe705', `${FEE_PULL_COLLECTION_BYTES.slice(0, 8)} -> ${accepted.slice(0, 8)}`, 'production-fee-pull-savepoints-applied-manifest-2026-11-06.json keeps what it recorded', 'SQL 145']) {
    assert.ok(applied.notes.includes(evidence), evidence);
  }
  assert.ok(PLAN.notes.includes('the tenant-collection-v2.mjs row expects the applied bytes and names the fee leg API applied record'));
  assert.deepEqual(PLAN.members[MEMBER], {
    operation: 'replace',
    accepted_sha256: accepted,
    expected_live_sha256: accepted,
    sql_before: SQL145_FILE,
    manifest: FEE_LEG_API_APPLIED_REL,
  });
  // The plan as it stood before the apply (the fee pull savepoints bytes expected live, the planning manifest named).
  const before = structuredClone(PLAN);
  before.members[MEMBER] = { ...PLAN.members[MEMBER], expected_live_sha256: FEE_PULL_COLLECTION_BYTES, manifest: FEE_LEG_API_REL };
  // SQL 145 is recorded verified live in production (2026-11-07, the SQL 145 record change) from its retired pin: the
  // same file bytes the pin and the one-shot hashed. The gate the apply below is checked against is shown on a plan
  // copy where it is not yet recorded.
  assert.ok(fs.existsSync(path.join(ROOT, SQL145_FILE)));
  const PIN145 = 'ops/deployment-guard/sql145-platform-owner-billing-collection-leg-production-apply.json';
  const readJson = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
  const pin145 = readJson(PIN145);
  assert.equal(pin145.source_sha256, sha(SQL145_FILE));
  assert.equal(pin145.applied.migration_source_sha256, sha(SQL145_FILE));
  assert.equal(pin145.execute, false);
  assert.equal(pin145.applied.result, 'applied');
  assert.equal(pin145.applied.receipt.before_hash, pin145.expected_live_definition_sha256);
  assert.equal(pin145.applied.receipt.after_hash, pin145.intended_replacement_sha256);
  assert.equal(pin145.staging_acceptance.reference, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/42334108246');
  const prerequisite145 = PLAN.sql_prerequisites[SQL145_FILE];
  assert.equal(prerequisite145.verified_live, true);
  assert.equal(prerequisite145.pin, PIN145);
  const fromTo145 = `${pin145.expected_live_definition_sha256.slice(0, 8)}… -> ${pin145.intended_replacement_sha256.slice(0, 8)}…`;
  for (const evidence of [pin145.applied.apply_ssm_command_id, pin145.applied.one_shot_run_id, pin145.applied.workstream_id, pin145.applied.one_use_id, pin145.applied.runner, fromTo145, 'staging acceptance run 42334108246', PIN145]) {
    assert.ok(prerequisite145.evidence.includes(evidence), evidence);
  }
  assert.ok(prerequisite145.note.includes(`REPLACE ${FEE_PULL_COLLECTION_BYTES.slice(0, 8)}… -> ${accepted.slice(0, 8)}…`));
  assert.ok(prerequisite145.note.includes('"DEPLOY tenant-collection-v2.mjs TO PRODUCTION"'));
  const staging145 = readJson('ops/deployment-guard/staging-sql-live.json').sql[SQL145_FILE];
  assert.equal(staging145.verified_live, true);
  for (const evidence of ['run 42334108246', 'read-live run 42334267158', `receipt before ${pin145.expected_live_definition_sha256.slice(0, 8)}…`, `after ${pin145.intended_replacement_sha256.slice(0, 8)}…`]) {
    assert.ok(staging145.evidence.includes(evidence), evidence);
  }
  const sql145Pending = structuredClone(PLAN);
  sql145Pending.sql_prerequisites[SQL145_FILE] = { verified_live: false, evidence: null };
  const evidence = `REPLACE tenant-collection-v2.mjs ${FEE_PULL_COLLECTION_BYTES.slice(0, 8)} -> ${accepted.slice(0, 8)}`;
  assert.ok(manifest.notes.includes(evidence), evidence);
  assert.ok(PLAN.notes.includes(evidence), evidence);
  for (const text of ['2026-11-06T22:53:11Z', 'collection_insert_leg', 'SQL 145', 'aws_platform_owner_insert_billing_collection_leg', '42302929689', 'Planning only']) {
    assert.ok(manifest.notes.includes(text), text);
    assert.ok(PLAN.notes.includes(text), text);
  }
  // No new import: the order is unchanged (collection v2 still before the engine that imports it).
  const source = fs.readFileSync(path.join(API, MEMBER), 'utf8');
  assert.deepEqual(localImports(source, MEMBER).sort(), ['data.mjs', 'money-write-flag.mjs', 'providers/parity/moov-wallet.mjs']);
  assert.ok(PLAN.order.indexOf(MEMBER) < PLAN.order.indexOf('tenant-billing-engine.mjs'));
  assert.equal(resolvePlannedMember(MEMBER, { root: ROOT, plan: PLAN }).ok, true);
  assert.match(source, /SELECT \* FROM public\.aws_platform_owner_insert_billing_collection_leg\(/);
  assert.doesNotMatch(source, /INSERT INTO public\.payment_transfers/);
  // Inspect: before the apply, READY on the fee pull savepoints bytes; now ALREADY_ACCEPTED on main's, and the fee pull
  // savepoints bytes, or anything else, a reconciliation stop.
  const inspect = { ...ENV, CHECKSOPS_PRODUCTION_DEPLOY_MODE: 'inspect', CHECKSOPS_PRODUCTION_OVERLAY_MEMBER: MEMBER };
  const ready = await run(inspect, { root: ROOT, plan: before, inspectLive: liveFor(MEMBER, { sha256: FEE_PULL_COLLECTION_BYTES, plan: before }) });
  assert.equal(ready.state, 'READY');
  assert.equal(ready.mutation, false);
  assert.equal((await run(inspect, { root: ROOT, inspectLive: liveFor(MEMBER, { sha256: accepted }) })).state, 'ALREADY_ACCEPTED');
  for (const other of [FEE_PULL_COLLECTION_BYTES, MONEY_WRITE_FLAG.members[MEMBER].accepted_sha256, 'c'.repeat(64)]) {
    await assert.rejects(
      run(inspect, { root: ROOT, inspectLive: liveFor(MEMBER, { sha256: other }) }),
      (error) => error.code === CODES.SOURCE_RECONCILIATION_REQUIRED,
      other,
    );
  }
  // Apply: it was refused while SQL 145 was not recorded verified live (the plan before the SQL 145 record change,
  // replayed on a copy) ...
  // (applyDeps starts the committed plan's replays from the fee pull savepoints pre-apply bytes; the same here).
  const pending = recorded2026_11Pre(structuredClone(sql145Pending));
  await assert.rejects(
    run(applyEnv(MEMBER), { ...applyDeps(MEMBER, { plan: pending }).deps, plan: pending }),
    (error) => error.code === CODES.PRODUCTION_APPROVAL_REQUIRED && error.details?.sql_before === SQL145_FILE,
  );
  // ... and passes the SQL gate now that the committed plan records it (the same replay without a plan override of
  // SQL 145; dry: no mutation), one receipt for this member.
  assert.equal(PLAN.sql_prerequisites[SQL145_FILE].verified_live, true);
  const { deps, calls } = applyDeps(MEMBER);
  assert.equal(deps.plan.sql_prerequisites[SQL145_FILE].verified_live, true);
  const replay = await run(applyEnv(MEMBER), deps);
  assert.equal(replay.mutation, false);
  assert.deepEqual(calls.receipt.owned_member_ops, { replace: [MEMBER], add: [] });
});

test('Moov webhook receipt key (owner 2026-11-07): providers/webhooks.mjs REPLACE from the body confirmation bytes production run 41219106461 applied, no SQL; production run 42330359623 applied it', async () => {
  const MEMBER = 'providers/webhooks.mjs';
  const CONFIRM = 'providers/moov-webhook-confirm.mjs';
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, MOOV_WEBHOOK_RECEIPT_KEY_REL), 'utf8'));
  const applied = JSON.parse(fs.readFileSync(path.join(ROOT, MOOV_WEBHOOK_RECEIPT_KEY_APPLIED_REL), 'utf8'));
  const accepted = sha(`aws/functions/api/${MEMBER}`);
  const PREVIOUS = 'aws/tests/fixtures/production-moov-webhook-body-auth-applied-manifest-2026-10-31.json';
  assert.equal(MOOV_WEBHOOK_RECEIPT_KEY_PRE, '59b586744332df62524a25b4602966686c9ba9ae869cc644ab9046bfc1ae63b0');
  assert.notEqual(accepted, MOOV_WEBHOOK_RECEIPT_KEY_PRE);
  assert.equal(manifest.workstream_id, 'moov-webhook-receipt-key');
  assert.equal(manifest.deploy_authorized, false);
  assert.match(manifest.authorization, /^Pending owner review \(2026-11-07\)/);
  assert.equal(manifest.live_lambda, FUNCTION_NAME);
  assert.deepEqual(manifest.members, { [MEMBER]: { live_sha256: MOOV_WEBHOOK_RECEIPT_KEY_PRE, accepted_sha256: accepted, operation: 'replace', previous_manifest: PREVIOUS } });
  const evidence = `REPLACE ${MEMBER} ${MOOV_WEBHOOK_RECEIPT_KEY_PRE.slice(0, 8)} -> ${accepted.slice(0, 8)}`;
  for (const text of [evidence, 'build the webhook receipt fix', '6db9b33b-e076-4735-96ba-0c1dd545030c', '41219106461', 'X-Webhook-ID', 'No SQL', 'Planning only']) {
    assert.ok(manifest.notes.includes(text), text);
  }
  // Applied 2026-11-07: the record keeps the run evidence; the row expects the applied bytes and names it. The body
  // confirmation record keeps what it recorded.
  assert.equal(applied.workstream_id, 'moov-webhook-receipt-key-applied');
  assert.equal(applied.deploy_authorized, false);
  assert.match(applied.authorization, /^Record only \(2026-11-07\)/);
  assert.equal(applied.live_lambda, FUNCTION_NAME);
  assert.deepEqual(applied.members, { [MEMBER]: { live_sha256: accepted, accepted_sha256: accepted, operation: 'replace', previous_manifest: MOOV_WEBHOOK_RECEIPT_KEY_REL } });
  assert.equal(accepted, '117495bc5285a6fb39fb5e4b20526a0e24b00f67f8bf7ed78d0d5fff84b8f471');
  for (const runId of ['42330157047', '42330201248', '42330272158', '42330315951', '42330359623', '42330438648']) {
    assert.match(applied.notes, new RegExp(`run ${runId}`), runId);
    assert.match(PLAN.notes, new RegExp(runId), runId);
  }
  for (const evidence of ['"DEPLOY providers/webhooks.mjs TO PRODUCTION"', '"build the webhook receipt fix"', 'job 128275254271', '58f1d917-b324-4a90-952d-8e4a43cf50d1', 'b5705836-d6b3-407a-b0aa-af2b201a7d03', 'BaKgiVcDSnQpxq3V/hofgn205iOKRvNhW0ar4phe0Dw=', 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/42330201248', 'VERIFIED', 'ALREADY_ACCEPTED', 'a55bd4180', `${MOOV_WEBHOOK_RECEIPT_KEY_PRE.slice(0, 8)} -> ${accepted.slice(0, 8)}`, 'production-moov-webhook-body-auth-applied-manifest-2026-10-31.json keeps what it recorded']) {
    assert.ok(applied.notes.includes(evidence), evidence);
  }
  assert.ok(PLAN.notes.includes('the providers/webhooks.mjs row expects the applied bytes and names the Moov webhook receipt key applied record'));
  assert.deepEqual(PLAN.members[MEMBER], {
    operation: 'replace',
    accepted_sha256: accepted,
    expected_live_sha256: accepted,
    sql_before: null,
    manifest: MOOV_WEBHOOK_RECEIPT_KEY_APPLIED_REL,
  });
  // The plan as it stood before the apply (the body confirmation bytes expected live, the planning manifest named).
  const before = structuredClone(PLAN);
  before.members[MEMBER] = { ...PLAN.members[MEMBER], expected_live_sha256: MOOV_WEBHOOK_RECEIPT_KEY_PRE, manifest: MOOV_WEBHOOK_RECEIPT_KEY_REL };
  assert.deepEqual(RECORDED_2026_11_PRE[MEMBER], { expected_live_sha256: MOOV_WEBHOOK_RECEIPT_KEY_PRE, manifest: MOOV_WEBHOOK_RECEIPT_KEY_REL });
  // No new module: the same ten local imports as the applied bytes. The one new name, moovWebhookResource, is
  // exported by the confirmation module production already runs (its applied bytes are main's, unchanged).
  const imports = localImports(fs.readFileSync(path.join(API, MEMBER), 'utf8'), MEMBER).sort();
  assert.deepEqual(imports, [
    'db-health.mjs', 'provider-flags.mjs', 'provider-secrets.mjs', 'providers/hmac.mjs', CONFIRM,
    'providers/moov-transfer-webhook.mjs', 'providers/onboarding/flags.mjs', 'providers/onboarding/webhook-status.mjs',
    'providers/webhook-apply.mjs', 'secrets.mjs', 'tenant-billing-destination.mjs', 'tenant-collection-v2-settlement.mjs',
  ].sort());
  assert.equal(JSON.parse(fs.readFileSync(path.join(ROOT, PREVIOUS), 'utf8')).members[CONFIRM].accepted_sha256, sha(`aws/functions/api/${CONFIRM}`));
  assert.match(fs.readFileSync(path.join(API, CONFIRM), 'utf8'), /^export function moovWebhookResource\(/m);
  assert.equal(PLAN.order.indexOf(CONFIRM) + 1, PLAN.order.indexOf(MEMBER));
  assert.equal(resolvePlannedMember(MEMBER, { root: ROOT, plan: PLAN }).ok, true);
  const source = fs.readFileSync(path.join(API, MEMBER), 'utf8');
  assert.match(source, /export const moovReceiptKey = /);
  assert.match(source, /eventId: String\(externalEventId\)/);
  // Inspect: before the apply, READY on the applied body confirmation bytes; now ALREADY_ACCEPTED on main's, and the
  // body confirmation bytes, or anything else, a reconciliation stop.
  const inspect = { ...ENV, CHECKSOPS_PRODUCTION_DEPLOY_MODE: 'inspect', CHECKSOPS_PRODUCTION_OVERLAY_MEMBER: MEMBER };
  const ready = await run(inspect, { root: ROOT, plan: before, inspectLive: liveFor(MEMBER, { sha256: MOOV_WEBHOOK_RECEIPT_KEY_PRE, extra: [CONFIRM], plan: before }) });
  assert.equal(ready.state, 'READY');
  assert.equal(ready.mutation, false);
  assert.equal((await run(inspect, { root: ROOT, inspectLive: liveFor(MEMBER, { sha256: accepted, extra: [CONFIRM] }) })).state, 'ALREADY_ACCEPTED');
  for (const other of [MOOV_WEBHOOK_RECEIPT_KEY_PRE, 'f7353ee1673364d45ce564dd8b7f102273e9a871c63f8398d03bd7226360d97f', 'c'.repeat(64)]) {
    await assert.rejects(
      run(inspect, { root: ROOT, inspectLive: liveFor(MEMBER, { sha256: other, extra: [CONFIRM] }) }),
      (error) => error.code === CODES.SOURCE_RECONCILIATION_REQUIRED,
      other,
    );
  }
});

test('Moov status catch-up (2026-11-07): ADD providers/moov-status-catch-up.mjs, then REPLACE scheduled.mjs from the bytes the fourth rebuild left live; production runs 42370581114 and 42370751130 applied them', async () => {
  const REL = MOOV_STATUS_CATCH_UP_REL;
  // Applied 2026-11-07: the ADD row keeps its planning manifest; the scheduled.mjs row expects the applied bytes and
  // names this record.
  const APPLIED_REL = 'aws/tests/fixtures/production-moov-status-catch-up-applied-manifest-2026-11-07.json';
  const PREVIOUS = 'aws/tests/fixtures/production-checkalt-scheduled-reconcile-manifest-2026-10-22.json';
  const ADD = 'providers/moov-status-catch-up.mjs';
  const SCHEDULED = 'scheduled.mjs';
  // Live since overlay apply run 39806472626 (2026-10-22, 4b06d4cd -> 458ba424, inspect 39806888970 ALREADY_ACCEPTED),
  // and what the fourth full-package production rebuild (run 41469896446, main 1364af787) left live: scheduled.mjs is
  // not one of that section's changed members, and main's scheduled.mjs at 1364af787 is these bytes.
  const SCHEDULED_LIVE = '458ba42455afe324ba4e8169bf23cdbd15498b180ada279286a8a92be6193791';
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, REL), 'utf8'));
  // The catch-up row has since moved on to the update fix REPLACE (SQL 146, its own test below): the ADD's accepted bytes
  // are the applied record's, and main has moved on from them.
  const accepted = { [ADD]: CATCH_UP_APPLIED_BYTES, [SCHEDULED]: sha(`aws/functions/api/${SCHEDULED}`) };
  assert.notEqual(sha(`aws/functions/api/${ADD}`), accepted[ADD]);
  assert.equal(manifest.workstream_id, 'moov-status-catch-up');
  assert.equal(manifest.deploy_authorized, false);
  assert.match(manifest.authorization, /^Pending owner review \(2026-11-07\)\. Planning only/);
  assert.equal(manifest.live_lambda, FUNCTION_NAME);
  assert.deepEqual(manifest.members, {
    [ADD]: { live_sha256: null, accepted_sha256: accepted[ADD], operation: 'add' },
    [SCHEDULED]: { live_sha256: SCHEDULED_LIVE, accepted_sha256: accepted[SCHEDULED], operation: 'replace', previous_manifest: PREVIOUS },
  });
  for (const evidence of ['build the Moov status catch-up', 'Dedicated limited role for status catch up', '41469896446', '1364af787',
    '39806472626', '39806888970', 'ALREADY_ACCEPTED', 'isMoovStatusCatchUpInvocation', 'LIVE_MEMBER_SHA256 458ba424', `ABSENT for ${ADD}`]) {
    assert.ok(manifest.notes.includes(evidence), evidence);
  }
  // The live bytes come from the record: the Check Alt manifest accepted them, the fourth rebuild section leaves
  // scheduled.mjs out of its changed members, and the applied rebuild names main 1364af787.
  assert.equal(JSON.parse(fs.readFileSync(path.join(ROOT, PREVIOUS), 'utf8')).members[SCHEDULED].accepted_sha256, SCHEDULED_LIVE);
  // The fourth production rebuild (apply 41469896446) is history[3] since the fifth section (inspect 43210883811).
  const rebuildPlan4 = JSON.parse(fs.readFileSync(path.join(ROOT, 'ops/deployment-guard/lambda-rebuild-plan.json'), 'utf8')).environments.production;
  const rebuild = { ...rebuildPlan4.history[3], history: rebuildPlan4.history.slice(0, 3) };
  assert.equal(rebuild.applied.run_id, '41469896446');
  assert.equal(rebuild.applied.main_commit, '1364af787f2e00b8578a6fbed3c52989eca7121a');
  assert.equal(rebuild.members[SCHEDULED], undefined);
  assert.equal(rebuild.added[SCHEDULED], undefined);
  assert.equal(rebuild.added[ADD], undefined);
  assert.notEqual(accepted[SCHEDULED], SCHEDULED_LIVE);
  // Applied 2026-11-07 from main 050db7b33, one member per run in plan order (the ADD first): the record keeps the run
  // evidence, and the planning manifest and the Check Alt manifest keep what they recorded.
  const applied = JSON.parse(fs.readFileSync(path.join(ROOT, APPLIED_REL), 'utf8'));
  assert.equal(applied.workstream_id, 'moov-status-catch-up-applied');
  assert.equal(applied.deploy_authorized, false);
  assert.match(applied.authorization, /^Record only \(2026-11-07\)/);
  assert.equal(applied.live_lambda, FUNCTION_NAME);
  assert.deepEqual(applied.members, {
    [ADD]: { live_sha256: accepted[ADD], accepted_sha256: accepted[ADD], operation: 'add', previous_manifest: REL },
    [SCHEDULED]: { live_sha256: accepted[SCHEDULED], accepted_sha256: accepted[SCHEDULED], operation: 'replace', previous_manifest: REL },
  });
  assert.equal(accepted[ADD], '502995f6b75266be1ab304e4633c898d30a2679c9cd6de0dfe71cc64e4dabc57');
  assert.equal(accepted[SCHEDULED], '39d7c56852dfeb2fc59692230f7feb75dd22ee03ddb0bc089da92a5340a6d5df');
  for (const runId of ['42370229773', '42370270563', '42370318594', '42370515427', '42370581114', '42370641735',
    '42370366982', '42370407042', '42370467864', '42370698741', '42370751130', '42370821197']) {
    assert.match(applied.notes, new RegExp(`run ${runId}`), runId);
    assert.match(PLAN.notes, new RegExp(runId), runId);
  }
  for (const evidence of ['"DEPLOY providers/moov-status-catch-up.mjs TO PRODUCTION"', '"DEPLOY scheduled.mjs TO PRODUCTION"',
    '"build the Moov status catch-up"', '"merge 1689"', '050db7b33b0cb1d02100e505739a881233c74930', 'job 128397689948', 'job 128398182926',
    'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/42370270563', 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/42370407042',
    'member ABSENT', 'cfea9832-29e2-4952-b58f-efddd195b980', 'fc455d6b-08fe-49a7-8778-f48277024986', '7e1f59d3-8940-4894-ac0f-910c436cc8d2',
    'ee1d4a21-cd4a-4772-b4f7-6c915cad565d', 'wZtZ6C0XoPQhK86cZYU5EagaMDm5Oc4IfMrv8JLdR1M=', 'QsN8hapGWLu8pplhRS+SWIlZ1eRZykeKuAV/skP2UKw=',
    'errors []', 'VERIFIED', 'ALREADY_ACCEPTED', `absent -> ${accepted[ADD].slice(0, 8)}`, `${SCHEDULED_LIVE.slice(0, 8)} -> ${accepted[SCHEDULED].slice(0, 8)}`,
    'run 39806472626', 'run 39806888970', 'is not recorded by this manifest', 'production-fee-leg-api-applied-manifest-2026-11-07.json keeps what it recorded']) {
    assert.ok(applied.notes.includes(evidence), evidence);
  }
  for (const member of [ADD, SCHEDULED]) {
    // The ADD row moved on to the update fix REPLACE (held for SQL 146), which started from the applied bytes (its
    // planning manifest's live bytes) and was applied 2026-11-07 (production run 42412965676): main's bytes expected
    // live, naming the update fix applied record.
    // (The transfer to bank plan, 2026-11-13, planning only, has since moved it on from those applied bytes: the row is read
    // as it stood before it, main's bytes as t2bApplied.)
    if (member === ADD) assert.equal(JSON.parse(fs.readFileSync(path.join(ROOT, CATCH_UP_UPDATE_FIX_REL), 'utf8')).members[ADD].live_sha256, accepted[ADD]);
    assert.deepEqual(PLAN_PRE_T2B.members[member], member === ADD ? {
      operation: 'replace',
      accepted_sha256: t2bApplied(ADD),
      expected_live_sha256: t2bApplied(ADD),
      sql_before: SQL146_FILE,
      manifest: CATCH_UP_UPDATE_FIX_APPLIED_REL,
    } : {
      operation: 'replace',
      accepted_sha256: accepted[member],
      expected_live_sha256: accepted[member],
      sql_before: null,
      manifest: APPLIED_REL,
    }, member);
    assert.equal(resolvePlannedMember(member, { root: ROOT, plan: PLAN }).ok, true, member);
    assert.equal(approvalPhrase(member), `DEPLOY ${member} TO PRODUCTION`);
  }
  assert.ok(PLAN.notes.includes(`Moov status catch-up (2026-11-07, planning only): ADD ${ADD} ${accepted[ADD].slice(0, 8)}, then REPLACE ${SCHEDULED} ${SCHEDULED_LIVE.slice(0, 8)} -> ${accepted[SCHEDULED].slice(0, 8)}`));
  assert.ok(PLAN.notes.includes('the scheduled.mjs row expects the applied bytes and names the Moov status catch-up applied record'));
  // The plan as it stood before the applies (the planning manifest named, 458ba424 expected live for scheduled.mjs):
  // the shared replay helper states exactly that.
  const before = structuredClone(PLAN);
  before.members[SCHEDULED] = { ...PLAN.members[SCHEDULED], expected_live_sha256: SCHEDULED_LIVE, manifest: REL };
  assert.deepEqual(recorded2026_11Pre(structuredClone(PLAN)).members[SCHEDULED], before.members[SCHEDULED]);

  // scheduled.mjs: only the import and the one dispatch line differ from the live bytes; the dispatch sits after
  // the Check Alt scheduler check and before the shared-secret check.
  const source = fs.readFileSync(path.join(API, SCHEDULED), 'utf8');
  assert.ok(source.includes("import { handleMoovStatusCatchUp, isMoovStatusCatchUpInvocation } from './providers/moov-status-catch-up.mjs';\n"));
  const hook = '  if (isMoovStatusCatchUpInvocation(event)) return handleMoovStatusCatchUp(event, deps);\n';
  assert.ok(source.indexOf('if (isSchedulerDirectInvocation(event))') < source.indexOf(hook));
  assert.ok(source.indexOf(hook) < source.indexOf('if (!authorized(event))'));
  const liveText = source
    .replace("import { handleMoovStatusCatchUp, isMoovStatusCatchUpInvocation } from './providers/moov-status-catch-up.mjs';\n", '')
    .replace(hook, '');
  assert.equal(createHash('sha256').update(liveText).digest('hex'), SCHEDULED_LIVE);

  // Order: the ADD lands after the planned ADD rows it imports and before scheduled.mjs, which imports it at load.
  const addImports = localImports(fs.readFileSync(path.join(API, ADD), 'utf8'), ADD).sort();
  assert.deepEqual(addImports, [
    'db-health.mjs', 'provider-flags.mjs', 'provider-secrets.mjs', 'providers/moov-transfer-webhook.mjs', 'providers/moov-webhook-confirm.mjs',
    'secrets.mjs', 'tenant-billing-destination.mjs', 'tenant-collection-v2-settlement.mjs', 'tenant-collection-v2.mjs',
  ]);
  for (const dep of addImports.filter((dep) => PLAN.members[dep])) assert.ok(PLAN.order.indexOf(dep) < PLAN.order.indexOf(ADD), dep);
  assert.ok(localImports(source, SCHEDULED).includes(ADD));
  assert.equal(PLAN.order.indexOf(ADD) + 1, PLAN.order.indexOf(SCHEDULED));

  // Inspect: the ADD was READY while absent (production inspect run 42370515427) and now reads ALREADY_ACCEPTED at its
  // accepted bytes (re-inspect run 42370641735), other bytes present a collision. scheduled.mjs was READY on 458ba424
  // before its apply (inspect run 42370698741, replayed on the pre-apply plan) and is ALREADY_ACCEPTED on main's
  // (re-inspect run 42370821197); 458ba424, 4b06d4cd (the row's old expectation) or anything else is a reconciliation stop.
  // Replayed on the plan as it stood before the update fix (the ADD row, main's bytes).
  const addPlan = catchUpAddPre(structuredClone(PLAN));
  const inspect = (member) => ({ ...ENV, CHECKSOPS_PRODUCTION_DEPLOY_MODE: 'inspect', CHECKSOPS_PRODUCTION_OVERLAY_MEMBER: member });
  const absent = await run(inspect(ADD), { root: ROOT, plan: addPlan, inspectLive: liveFor(ADD, { plan: addPlan }) });
  assert.equal(absent.state, 'READY');
  assert.equal(absent.mutation, false);
  const added = await run(inspect(ADD), { root: ROOT, plan: addPlan, inspectLive: liveFor(ADD, { plan: addPlan, sha256: addPlan.members[ADD].accepted_sha256 }) });
  assert.equal(added.state, 'ALREADY_ACCEPTED');
  assert.equal(added.mutation, false);
  await assert.rejects(
    run(inspect(ADD), { root: ROOT, plan: addPlan, inspectLive: liveFor(ADD, { plan: addPlan, sha256: 'c'.repeat(64) }) }),
    (error) => error.code === CODES.DEPLOYMENT_COLLISION,
  );
  const ready = await run(inspect(SCHEDULED), { root: ROOT, plan: before, inspectLive: liveFor(SCHEDULED, { plan: before, sha256: SCHEDULED_LIVE, extra: [ADD] }) });
  assert.equal(ready.state, 'READY');
  assert.equal(ready.mutation, false);
  assert.equal((await run(inspect(SCHEDULED), { root: ROOT, inspectLive: liveFor(SCHEDULED, { sha256: accepted[SCHEDULED], extra: [ADD] }) })).state, 'ALREADY_ACCEPTED');
  for (const other of [SCHEDULED_LIVE, '4b06d4cd578720a3996dc090cc396bda273c8de07e80cd7064d755af2b214abb', 'c'.repeat(64)]) {
    await assert.rejects(
      run(inspect(SCHEDULED), { root: ROOT, inspectLive: liveFor(SCHEDULED, { sha256: other, extra: [ADD] }) }),
      (error) => error.code === CODES.SOURCE_RECONCILIATION_REQUIRED,
      other,
    );
  }
  // Applies replay in order (scheduled.mjs on the pre-apply plan, through the shared replay helper); scheduled.mjs is
  // refused while the added module is not live yet.
  for (const member of [ADD, SCHEDULED]) {
    const { deps, calls } = applyDeps(member, member === ADD ? { plan: addPlan } : {});
    const result = await run(applyEnv(member), deps);
    assert.equal(result.mutation, false, member);
    const op = (member === ADD ? addPlan : PLAN).members[member].operation;
    assert.deepEqual(calls.receipt.owned_member_ops, { replace: op === 'replace' ? [member] : [], add: op === 'add' ? [member] : [] }, member);
  }
  await assert.rejects(
    run(applyEnv(SCHEDULED), applyDeps(SCHEDULED, { pending: [ADD] }).deps),
    (error) => error.code === CODES.DEPLOYMENT_COLLISION,
  );
});

test('Moov status catch-up update fix (SQL 146, 2026-11-07): providers/moov-status-catch-up.mjs REPLACE from the bytes production run 42370581114 applied, held for SQL 146; production run 42412965676 applied it', async () => {
  const MEMBER = CATCH_UP_MEMBER;
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, CATCH_UP_UPDATE_FIX_REL), 'utf8'));
  const appliedFix = JSON.parse(fs.readFileSync(path.join(ROOT, CATCH_UP_UPDATE_FIX_APPLIED_REL), 'utf8'));
  // The bytes this fix applied; main has since moved on (the transfer to bank plan, 2026-11-13, planning only, REPLACEs them:
  // its own test at the end), so the row is read as it stood before that plan.
  const accepted = t2bApplied(MEMBER);
  assert.equal(manifest.workstream_id, 'moov-status-catch-up-update-fix');
  assert.equal(manifest.deploy_authorized, false);
  assert.match(manifest.authorization, /^Pending owner review \(2026-11-07\)\. Planning only/);
  assert.equal(manifest.live_lambda, FUNCTION_NAME);
  // The pre-state is the ADD's accepted bytes, applied 2026-11-07 (production run 42370581114, its applied record); both
  // catch-up manifests keep what they recorded.
  const applied = JSON.parse(fs.readFileSync(path.join(ROOT, CATCH_UP_APPLIED_REL), 'utf8')).members[MEMBER];
  assert.deepEqual(applied, { live_sha256: CATCH_UP_APPLIED_BYTES, accepted_sha256: CATCH_UP_APPLIED_BYTES, operation: 'add', previous_manifest: MOOV_STATUS_CATCH_UP_REL });
  assert.equal(JSON.parse(fs.readFileSync(path.join(ROOT, MOOV_STATUS_CATCH_UP_REL), 'utf8')).members[MEMBER].accepted_sha256, CATCH_UP_APPLIED_BYTES);
  assert.equal(CATCH_UP_APPLIED_BYTES, '502995f6b75266be1ab304e4633c898d30a2679c9cd6de0dfe71cc64e4dabc57');
  assert.notEqual(accepted, CATCH_UP_APPLIED_BYTES);
  assert.deepEqual(manifest.members, { [MEMBER]: { live_sha256: CATCH_UP_APPLIED_BYTES, accepted_sha256: accepted, operation: 'replace', previous_manifest: CATCH_UP_APPLIED_REL } });
  // Applied 2026-11-07: the record keeps the run evidence; the row expects the applied bytes and names it (sql_before
  // SQL 146 stays). The planning manifest and the ADD applied record keep what they recorded.
  assert.equal(appliedFix.workstream_id, 'moov-status-catch-up-update-fix-applied');
  assert.equal(appliedFix.deploy_authorized, false);
  assert.match(appliedFix.authorization, /^Record only \(2026-11-07\)/);
  assert.equal(appliedFix.live_lambda, FUNCTION_NAME);
  assert.deepEqual(appliedFix.members, { [MEMBER]: { live_sha256: accepted, accepted_sha256: accepted, operation: 'replace', previous_manifest: CATCH_UP_UPDATE_FIX_REL } });
  assert.equal(accepted, '6083f54bbaf1a72395ab45495b90c3b4f5136b8adbf33d386f7584ea2e95b9ab');
  for (const runId of ['42412723325', '42412784059', '42412841971', '42412902290', '42412965676', '42413039185']) {
    assert.match(appliedFix.notes, new RegExp(`run ${runId}`), runId);
    assert.match(PLAN.notes, new RegExp(runId), runId);
  }
  for (const evidence of ['"DEPLOY providers/moov-status-catch-up.mjs TO PRODUCTION"', '"merge 1695"', '"build the catch-up update fix"',
    'ecf56739de2aea545400f53c9a72e382e2228643', 'job 128524843832', 'ee1d4a21-cd4a-4772-b4f7-6c915cad565d', '3db7861f-3055-4609-b30c-232ab493e4fc',
    '6bd20885-4561-421f-8c0b-8b7ba18aa549', '9d00d8a0-983c-4b31-a24d-9c6b1fc94107', '7b093f02-0ee2-477f-addd-8201cdb0d81f', '86ea4ce1-5d49-461d-b83b-040c6191b0f7',
    'QsN8hapGWLu8pplhRS+SWIlZ1eRZykeKuAV/skP2UKw=', 'Z7NVFUyRIkay+iCBRgH/fSx2HGv6KNRBu46LaZ9AW3c=',
    'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/42412784059', 'errors []', 'VERIFIED', 'ALREADY_ACCEPTED',
    `${CATCH_UP_APPLIED_BYTES.slice(0, 8)} -> ${accepted.slice(0, 8)}`, 'production-moov-status-catch-up-applied-manifest-2026-11-07.json keeps what it recorded']) {
    assert.ok(appliedFix.notes.includes(evidence), evidence);
  }
  assert.ok(PLAN.notes.includes('the providers/moov-status-catch-up.mjs row expects the applied bytes and names the Moov status catch-up update fix applied record'));
  assert.deepEqual(PLAN_PRE_T2B.members[MEMBER], {
    operation: 'replace',
    accepted_sha256: accepted,
    expected_live_sha256: accepted,
    sql_before: SQL146_FILE,
    manifest: CATCH_UP_UPDATE_FIX_APPLIED_REL,
  });
  // The plan as it stood before the apply (the ADD's applied bytes expected live, the planning manifest named): the
  // shared replay helper states exactly that.
  const before = structuredClone(PLAN);
  before.members[MEMBER] = { ...PLAN.members[MEMBER], expected_live_sha256: CATCH_UP_APPLIED_BYTES, manifest: CATCH_UP_UPDATE_FIX_REL };
  assert.deepEqual(recorded2026_11Pre(structuredClone(PLAN)).members[MEMBER], before.members[MEMBER]);
  // SQL 146 is recorded verified live in production (2026-11-07, the SQL 146 record change) from its retired pin: the
  // same file bytes the pin and the one-shot hashed. The gate the apply below is checked against is shown on a plan
  // copy where it is not yet recorded.
  assert.ok(fs.existsSync(path.join(ROOT, SQL146_FILE)));
  const PIN146 = 'ops/deployment-guard/sql146-moov-status-catch-up-writes-production-apply.json';
  const readJson = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
  const pin146 = readJson(PIN146);
  assert.equal(pin146.source_sha256, sha(SQL146_FILE));
  assert.equal(pin146.applied.migration_source_sha256, sha(SQL146_FILE));
  assert.equal(pin146.execute, false);
  assert.equal(pin146.applied.result, 'applied');
  assert.equal(pin146.applied.receipt.before_hash, pin146.expected_live_definition_sha256);
  assert.equal(pin146.applied.receipt.after_hash, pin146.intended_replacement_sha256);
  assert.equal(pin146.staging_acceptance.reference, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/42405866540');
  const prerequisite146 = PLAN.sql_prerequisites[SQL146_FILE];
  assert.equal(prerequisite146.verified_live, true);
  assert.equal(prerequisite146.pin, PIN146);
  const fromTo146 = `${pin146.expected_live_definition_sha256.slice(0, 8)}… -> ${pin146.intended_replacement_sha256.slice(0, 8)}…`;
  for (const evidence of [pin146.applied.apply_ssm_command_id, pin146.applied.one_shot_run_id, pin146.applied.workstream_id, pin146.applied.one_use_id, pin146.applied.runner, fromTo146, 'staging acceptance run 42405866540', PIN146]) {
    assert.ok(prerequisite146.evidence.includes(evidence), evidence);
  }
  assert.ok(prerequisite146.note.includes(`REPLACE ${CATCH_UP_APPLIED_BYTES.slice(0, 8)}… -> ${accepted.slice(0, 8)}…`));
  assert.ok(prerequisite146.note.includes('"DEPLOY providers/moov-status-catch-up.mjs TO PRODUCTION"'));
  const staging146 = readJson('ops/deployment-guard/staging-sql-live.json').sql[SQL146_FILE];
  assert.equal(staging146.verified_live, true);
  for (const evidence of ['run 42405866540', 'read-live run 42406066179', `receipt before ${pin146.expected_live_definition_sha256.slice(0, 8)}…`, `after ${pin146.intended_replacement_sha256.slice(0, 8)}…`]) {
    assert.ok(staging146.evidence.includes(evidence), evidence);
  }
  const sql146Pending = structuredClone(PLAN);
  sql146Pending.sql_prerequisites[SQL146_FILE] = { verified_live: false, evidence: null };
  const evidence = `REPLACE ${MEMBER} ${CATCH_UP_APPLIED_BYTES.slice(0, 8)} -> ${accepted.slice(0, 8)}`;
  assert.ok(manifest.notes.includes(evidence), evidence);
  assert.ok(PLAN.notes.includes(evidence), evidence);
  for (const text of ['build the catch-up update fix', '42395949680', 'catch_up_state_changed_since_plan', 'aws_moov_catch_up_lock_rows',
    'aws_moov_apply_collection_leg_status', '42370581114', 'Planning only']) {
    assert.ok(manifest.notes.includes(text), text);
    assert.ok(PLAN.notes.includes(text), text);
  }
  for (const text of ['42395703811', '236f3dd28e0e108219f75e566acbac4bb60a80ddfb8e673b1df0c6422c8b2331', 'FOR UPDATE']) {
    assert.ok(manifest.notes.includes(text), text);
  }
  // No new import: the order is unchanged (still after the members it imports and just before scheduled.mjs).
  const source = fs.readFileSync(path.join(API, MEMBER), 'utf8');
  assert.deepEqual(localImports(source, MEMBER).sort(), [
    'db-health.mjs', 'provider-flags.mjs', 'provider-secrets.mjs', 'providers/moov-transfer-webhook.mjs', 'providers/moov-webhook-confirm.mjs',
    'secrets.mjs', 'tenant-billing-destination.mjs', 'tenant-collection-v2-settlement.mjs', 'tenant-collection-v2.mjs',
  ]);
  assert.equal(PLAN.order.indexOf(MEMBER) + 1, PLAN.order.indexOf('scheduled.mjs'));
  assert.equal(resolvePlannedMember(MEMBER, { root: ROOT, plan: PLAN }).ok, true);
  assert.match(source, /SELECT public\.aws_moov_catch_up_lock_rows\(\$1, \$2, \$3::uuid\[\]\) AS locked/);
  assert.match(source, /SELECT public\.aws_moov_apply_collection_leg_status\(/);
  assert.doesNotMatch(source, /FOR UPDATE`/);
  // Inspect: before the apply, READY on the applied ADD bytes (production inspect run 42412902290, replayed on the
  // pre-apply plan); now ALREADY_ACCEPTED on main's (re-inspect run 42413039185), and the applied ADD bytes, or anything
  // else, a reconciliation stop.
  const inspect = { ...ENV, CHECKSOPS_PRODUCTION_DEPLOY_MODE: 'inspect', CHECKSOPS_PRODUCTION_OVERLAY_MEMBER: MEMBER };
  const ready = await run(inspect, { root: ROOT, plan: before, inspectLive: liveFor(MEMBER, { sha256: CATCH_UP_APPLIED_BYTES, plan: before }) });
  assert.equal(ready.state, 'READY');
  assert.equal(ready.mutation, false);
  // (Since the transfer to bank plan: ALREADY_ACCEPTED on main's newer bytes, READY on these applied bytes, its pre-state.)
  assert.equal((await run(inspect, { root: ROOT, inspectLive: liveFor(MEMBER, { sha256: PLAN.members[MEMBER].accepted_sha256 }) })).state, 'ALREADY_ACCEPTED');
  assert.equal((await run(inspect, { root: ROOT, inspectLive: liveFor(MEMBER, { sha256: accepted }) })).state, 'READY');
  for (const other of [CATCH_UP_APPLIED_BYTES, 'c'.repeat(64)]) {
    await assert.rejects(
      run(inspect, { root: ROOT, inspectLive: liveFor(MEMBER, { sha256: other }) }),
      (error) => error.code === CODES.SOURCE_RECONCILIATION_REQUIRED,
      other,
    );
  }
  // Apply: it was refused while SQL 146 was not recorded verified live (the plan before the SQL 146 record change,
  // replayed on a copy) ...
  // (applyDeps starts the committed plan's replays from the pre-apply bytes, 502995f6; the same here).
  const pending = recorded2026_11Pre(structuredClone(sql146Pending));
  await assert.rejects(
    run(applyEnv(MEMBER), { ...applyDeps(MEMBER, { plan: pending }).deps, plan: pending }),
    (error) => error.code === CODES.PRODUCTION_APPROVAL_REQUIRED && error.details?.sql_before === SQL146_FILE,
  );
  // ... and passes the SQL gate now that the committed plan records it (the same replay without a plan override of
  // SQL 146; dry: no mutation), one receipt for this member. The member row and its hashes are unchanged.
  assert.equal(PLAN.sql_prerequisites[SQL146_FILE].verified_live, true);
  // applyDeps replays from the pre-apply plan (the shared replay helper), which keeps SQL 146 recorded verified live.
  const { deps, calls } = applyDeps(MEMBER);
  assert.equal(deps.plan.members[MEMBER].expected_live_sha256, CATCH_UP_APPLIED_BYTES);
  assert.equal(deps.plan.sql_prerequisites[SQL146_FILE].verified_live, true);
  assert.equal(applyEnv(MEMBER).CHECKSOPS_EXPECTED_LIVE_MEMBER_SHA256, CATCH_UP_APPLIED_BYTES);
  const replay = await run(applyEnv(MEMBER), deps);
  assert.equal(replay.mutation, false);
  assert.deepEqual(calls.receipt.owned_member_ops, { replace: [MEMBER], add: [] });
});

test('External disbursement record (owner 2026-11-09): ADD external-disbursement.mjs held on SQL 147, then app-services.mjs REPLACE from the applied public demo request bytes (reconciled 2026-11-10); production runs 42878793968 and 42879179121 applied them', async () => {
  const REL = 'aws/tests/fixtures/production-external-disbursement-manifest-2026-11-09.json';
  const WALLET_FUNDING_REL = 'aws/tests/fixtures/production-wallet-funding-settings-route-manifest-2026-11-02.json';
  const DEMO_REL = 'aws/tests/fixtures/production-public-demo-request-manifest-2026-11-05.json';
  const SQL147_FILE = 'aws/workflows/sql/147_external_disbursement_record.sql';
  const ADD = 'external-disbursement.mjs';
  const ROUTER = 'app-services.mjs';
  const DEMO_ADD = 'public-demo-request.mjs';
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, REL), 'utf8'));
  const PRE = JSON.parse(fs.readFileSync(path.join(ROOT, WALLET_FUNDING_REL), 'utf8')).members[ROUTER].accepted_sha256;
  const DEMO_ROUTER = JSON.parse(fs.readFileSync(path.join(ROOT, DEMO_REL), 'utf8')).members[ROUTER].accepted_sha256;
  const acceptedAdd = sha(`aws/functions/api/${ADD}`);
  // The router bytes this record applied; main has since moved on (the transfer to bank plan, 2026-11-13, planning only,
  // REPLACEs them: its own test at the end), so the router row is read as it stood before that plan.
  const acceptedRouter = t2bApplied(ROUTER);
  assert.equal(manifest.workstream_id, 'external-disbursement-record');
  assert.equal(manifest.deploy_authorized, false);
  assert.match(manifest.authorization, /^Pending owner review/);
  assert.equal(manifest.live_lambda, FUNCTION_NAME);
  for (const evidence of ['table_not_allowlisted', '16:56:46Z', 'SQL 147', 'demo-request 200', 'SOURCE_RECONCILIATION_REQUIRED', 'index.mjs is untouched', `${PRE.slice(0, 8)} -> ${acceptedRouter.slice(0, 8)}`]) {
    assert.ok(manifest.notes.includes(evidence), evidence);
    assert.ok(PLAN.notes.includes(evidence), evidence);
  }
  // The router: this manifest planned it from the pre-state the plan recorded then (the wallet funding bytes the fourth
  // production rebuild put live) to main's bytes, which carry the demo request route too, so its ADD comes first as
  // well. The read-only production inspect run 42849448973 (2026-11-10) found the demo request bytes live instead
  // (SOURCE_RECONCILIATION_REQUIRED): production run 42105010522 applied them on 2026-11-05, recorded applied since.
  // The row then started from them and named the reconciled manifest (applied since, below); this manifest keeps what
  // it recorded.
  assert.deepEqual(manifest.members[ROUTER], { live_sha256: PRE, accepted_sha256: acceptedRouter, operation: 'replace', previous_manifest: WALLET_FUNDING_REL });
  assert.equal(DEMO_ROUTER, DEMO_REQUEST_ROUTER_BYTES);
  const reconciled = JSON.parse(fs.readFileSync(path.join(ROOT, EXTERNAL_DISBURSEMENT_ROUTER_REL), 'utf8'));
  assert.equal(reconciled.workstream_id, 'external-disbursement-router-reconciled');
  assert.equal(reconciled.deploy_authorized, false);
  assert.match(reconciled.authorization, /^Pending owner review \(2026-11-10\)\. Planning only/);
  assert.equal(reconciled.live_lambda, FUNCTION_NAME);
  assert.deepEqual(reconciled.members, { [ROUTER]: { live_sha256: DEMO_ROUTER, accepted_sha256: acceptedRouter, operation: 'replace', previous_manifest: PUBLIC_DEMO_REQUEST_APPLIED_REL } });
  assert.equal(JSON.parse(fs.readFileSync(path.join(ROOT, PUBLIC_DEMO_REQUEST_APPLIED_REL), 'utf8')).members[ROUTER].live_sha256, DEMO_ROUTER);
  for (const evidence of ['42849448973', 'job 129945753304', 'SOURCE_RECONCILIATION_REQUIRED', '42105010522', `${DEMO_ROUTER.slice(0, 8)} -> ${acceptedRouter.slice(0, 8)}`, 'SQL 147', 'index.mjs is untouched', 'Planning only']) {
    assert.ok(reconciled.notes.includes(evidence), evidence);
  }
  assert.ok(PLAN.notes.includes(`names ${EXTERNAL_DISBURSEMENT_ROUTER_REL} (REPLACE app-services.mjs ${DEMO_ROUTER.slice(0, 8)} -> ${acceptedRouter.slice(0, 8)})`));
  // Applied 2026-11-10 on main 031e10d5a (owner "DEPLOY external-disbursement.mjs TO PRODUCTION", then "DEPLOY
  // app-services.mjs TO PRODUCTION"): the record keeps the run evidence; the planning manifests keep what they recorded.
  // The ADD row keeps its planning manifest and expected_live null; the router row expects the applied bytes and names
  // the applied record. The plan as it stood before the apply is the shared replay helper's.
  const applied = JSON.parse(fs.readFileSync(path.join(ROOT, EXTERNAL_DISBURSEMENT_APPLIED_REL), 'utf8'));
  assert.equal(applied.workstream_id, 'external-disbursement-applied');
  assert.equal(applied.deploy_authorized, false);
  assert.match(applied.authorization, /^Record only \(2026-11-10\)/);
  assert.equal(applied.live_lambda, FUNCTION_NAME);
  assert.deepEqual(applied.members, {
    [ADD]: { live_sha256: acceptedAdd, accepted_sha256: acceptedAdd, operation: 'add', previous_manifest: REL },
    [ROUTER]: { live_sha256: acceptedRouter, accepted_sha256: acceptedRouter, operation: 'replace', previous_manifest: EXTERNAL_DISBURSEMENT_ROUTER_REL },
  });
  assert.equal(acceptedAdd, '344f8d9586694d4524e276913146543cfd8237b69266d4f711e8b54480184d06');
  assert.equal(acceptedRouter, '8b91a6444e8b05c7fc5fec9b4d1883b4e042f6c0efeb045f777c934223b22199');
  assert.equal(acceptedRouter, EXTERNAL_DISBURSEMENT_ROUTER_BYTES);
  assert.equal(DEMO_ROUTER, '1cb62cccf0c2fe96d47eeef04fc6b7d43ef1cfef137b94a76370991e7ce6b607');
  for (const runId of ['42877876419', '42878012511', '42878201885', '42878692354', '42878793968', '42878952309',
    '42878338756', '42878449209', '42878593953', '42879081016', '42879179121', '42879310317']) {
    assert.match(applied.notes, new RegExp(`run ${runId}`), runId);
    assert.match(PLAN.notes, new RegExp(runId), runId);
  }
  for (const evidence of ['"DEPLOY external-disbursement.mjs TO PRODUCTION"', '"DEPLOY app-services.mjs TO PRODUCTION"', '"merge the record PRs when green"',
    '031e10d5a8e74bcc57ab5385d650e554e5137f2c', '#1738', 'job 130049180264', 'job 130050551683',
    'c1320344-c6a0-417e-be21-9fd2fdf4f6de', 'f3f47535-ab9c-403f-9295-76233681e917', 'af332db2-77a3-4678-854a-87bf09e35ebb', '8179e535-6127-4016-96f3-2da63567f289',
    '00b46db2-1661-4721-ad4d-c913f2a4f436', 'c020cea9-af6e-45e8-a3e4-8c3289f040d6', '9750d0f5-fd8a-46ea-ab72-690e7ee1befb', '6cf8020b-ac29-42f7-8dbd-d168f56bc172',
    '320645ad-36be-4bce-9c47-cbe5fd2b8a09', '56b51b78-498b-414f-af39-d271d3ff8ffc',
    'ydY9gzAljz9Zg4JfxHv3JCN5rMoEfFap0jFd9xZ3Sys=', 'TaZ/Rp+gakgScj33NQE7GS74UwI61tZIL1spX6NrKFc=', 'Q08lsenEy+rsnLYm+EoiesFDd39fhcUIho1182aw7kc=',
    'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/42878012511', 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/42878449209',
    'errors []', 'VERIFIED', 'ALREADY_ACCEPTED', `ADD ${acceptedAdd.slice(0, 8)}`, `${DEMO_ROUTER.slice(0, 8)} -> ${acceptedRouter.slice(0, 8)}`, 'No SQL', 'index.mjs is untouched']) {
    assert.ok(applied.notes.includes(evidence), evidence);
  }
  assert.ok(PLAN.notes.includes('Recorded in aws/tests/fixtures/production-external-disbursement-applied-manifest-2026-11-10.json. The external-disbursement.mjs row keeps its planning manifest, expected_live null and its SQL 147 hold; the app-services.mjs row expects the applied bytes and names the external disbursement applied record.'));
  assert.deepEqual(PLAN_PRE_T2B.members[ROUTER], { operation: 'replace', accepted_sha256: acceptedRouter, expected_live_sha256: acceptedRouter, sql_before: null, manifest: EXTERNAL_DISBURSEMENT_APPLIED_REL });
  assert.deepEqual(externalDisbursementPre(structuredClone(PLAN_PRE_T2B)).members[ROUTER], { operation: 'replace', accepted_sha256: acceptedRouter, expected_live_sha256: DEMO_ROUTER, sql_before: null, manifest: EXTERNAL_DISBURSEMENT_ROUTER_REL });
  // (Replays run on the committed plan's router row, which accepts main's bytes.)
  const before = externalDisbursementPre(structuredClone(PLAN));
  for (const other of [PRE, DEMO_ROUTER]) assert.notEqual(acceptedRouter, other);
  // The ADD: held on SQL 147 (sql_before), now recorded verified live in production (2026-11-10, the SQL 147 record
  // change) from its retired pin: the same file bytes the pin and the one-shot hashed. The gate the apply below is
  // checked against is shown on a plan copy where it is not yet recorded.
  const addImports = localImports(fs.readFileSync(path.join(API, ADD), 'utf8'), ADD).sort();
  assert.deepEqual(addImports, ['data.mjs']);
  assert.deepEqual(manifest.members[ADD], { live_sha256: null, accepted_sha256: acceptedAdd, operation: 'add', required_imports: addImports });
  assert.deepEqual(PLAN.members[ADD], { operation: 'add', accepted_sha256: acceptedAdd, expected_live_sha256: null, sql_before: SQL147_FILE, manifest: REL });
  assert.ok(fs.existsSync(path.join(ROOT, SQL147_FILE)));
  const PIN147 = 'ops/deployment-guard/sql147-external-disbursement-record-production-apply.json';
  const readJson = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
  const pin147 = readJson(PIN147);
  assert.equal(pin147.source_sha256, sha(SQL147_FILE));
  assert.equal(pin147.applied.migration_source_sha256, sha(SQL147_FILE));
  assert.equal(pin147.execute, false);
  assert.equal(pin147.applied.result, 'applied');
  assert.equal(pin147.applied.receipt.before_hash, pin147.expected_live_definition_sha256);
  assert.equal(pin147.applied.receipt.after_hash, pin147.intended_replacement_sha256);
  assert.equal(pin147.staging_acceptance.reference, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/42838778413');
  const prerequisite147 = PLAN.sql_prerequisites[SQL147_FILE];
  assert.equal(prerequisite147.verified_live, true);
  assert.equal(prerequisite147.pin, PIN147);
  const fromTo147 = `${pin147.expected_live_definition_sha256.slice(0, 8)}… -> ${pin147.intended_replacement_sha256.slice(0, 8)}…`;
  for (const evidence of [pin147.applied.apply_ssm_command_id, pin147.applied.one_shot_run_id, pin147.applied.workstream_id, pin147.applied.one_use_id, pin147.applied.runner, fromTo147, 'staging acceptance run 42838778413', PIN147]) {
    assert.ok(prerequisite147.evidence.includes(evidence), evidence);
  }
  assert.ok(prerequisite147.note.includes(`ADD ${acceptedAdd.slice(0, 8)}…`));
  assert.ok(prerequisite147.note.includes('"DEPLOY external-disbursement.mjs TO PRODUCTION"'));
  const staging147 = readJson('ops/deployment-guard/staging-sql-live.json').sql[SQL147_FILE];
  assert.equal(staging147.verified_live, true);
  for (const evidence of ['run 42838778413', 'read-live run 42839223253', `receipt before ${pin147.expected_live_definition_sha256.slice(0, 8)}…`, `after ${pin147.intended_replacement_sha256.slice(0, 8)}…`]) {
    assert.ok(staging147.evidence.includes(evidence), evidence);
  }
  const sql147Pending = structuredClone(PLAN);
  sql147Pending.sql_prerequisites[SQL147_FILE] = { verified_live: false, evidence: null };
  for (const member of [ADD, ROUTER]) assert.equal(resolvePlannedMember(member, { root: ROOT, plan: PLAN }).ok, true, member);
  const routerImports = localImports(fs.readFileSync(path.join(API, ROUTER), 'utf8'), ROUTER);
  for (const added of [DEMO_ADD, ADD]) {
    assert.ok(routerImports.includes(added), added);
    assert.ok(PLAN.order.indexOf(added) < PLAN.order.indexOf(ROUTER), added);
  }
  assert.ok(PLAN.do_not_overlay.includes('index.mjs'));
  assert.ok(!fs.readFileSync(path.join(API, 'index.mjs'), 'utf8').includes('record-external-disbursement'));
  // (The app push registration ADD, 2026-11-19, follows it in the workflow's list.)
  assert.ok(WORKFLOW.includes(`          - ${DEMO_ADD}\n          - ${ADD}\n          - ${PUSH_ADD}\n          - tenant-email-domain.mjs\n`));
  const inspect = (member) => ({ ...ENV, CHECKSOPS_PRODUCTION_DEPLOY_MODE: 'inspect', CHECKSOPS_PRODUCTION_OVERLAY_MEMBER: member });
  // Inspect: the ADD was READY while absent (production inspect run 42878692354) and is ALREADY_ACCEPTED at its
  // accepted bytes (re-inspect run 42878952309); anything else present is a collision.
  const readyAdd = await run(inspect(ADD), { root: ROOT, inspectLive: liveFor(ADD) });
  assert.equal(readyAdd.state, 'READY');
  assert.equal(readyAdd.mutation, false);
  assert.equal((await run(inspect(ADD), { root: ROOT, inspectLive: liveFor(ADD, { sha256: acceptedAdd }) })).state, 'ALREADY_ACCEPTED');
  await assert.rejects(
    run(inspect(ADD), { root: ROOT, inspectLive: liveFor(ADD, { sha256: 'c'.repeat(64) }) }),
    (error) => error.code === CODES.DEPLOYMENT_COLLISION,
  );
  // The router: before the apply, READY only from the reconciled pre-state (the applied demo request bytes; production
  // inspect run 42879081016, replayed on the pre-apply plan); now ALREADY_ACCEPTED at main's bytes (re-inspect run
  // 42879310317), and the demo request bytes, the superseded wallet funding pre-state or anything else a reconciliation
  // stop.
  const readyRouter = await run(inspect(ROUTER), { root: ROOT, plan: before, inspectLive: liveFor(ROUTER, { sha256: DEMO_ROUTER, plan: before }) });
  assert.equal(readyRouter.state, 'READY');
  assert.equal(readyRouter.mutation, false);
  // (Since the transfer to bank plan: ALREADY_ACCEPTED at main's newer bytes, READY at these applied bytes, its pre-state.
  // The READY is replayed on the plan as it stood before the ACH authorization route plan (2026-11-19, planning only), which
  // moved the row on from the transfer to bank bytes.)
  assert.equal((await run(inspect(ROUTER), { root: ROOT, inspectLive: liveFor(ROUTER, { sha256: PLAN.members[ROUTER].accepted_sha256 }) })).state, 'ALREADY_ACCEPTED');
  assert.equal((await run(inspect(ROUTER), { root: ROOT, plan: PLAN_PRE_ACH_REPLAY, inspectLive: liveFor(ROUTER, { sha256: acceptedRouter, plan: PLAN_PRE_ACH_REPLAY }) })).state, 'READY');
  for (const other of [DEMO_ROUTER, PRE, 'c'.repeat(64)]) {
    await assert.rejects(
      run(inspect(ROUTER), { root: ROOT, inspectLive: liveFor(ROUTER, { sha256: other }) }),
      (error) => error.code === CODES.SOURCE_RECONCILIATION_REQUIRED,
      other,
    );
  }
  // Apply as production stood before the apply (the router at the demo request bytes, public-demo-request.mjs live,
  // external-disbursement.mjs not yet added): refused before any write, the new router's
  // import of external-disbursement.mjs is not in the live package.
  // (Replayed on the pre-apply plan, not the shared Mortgage Desk pre-apply helper.)
  const today = applyDeps(ROUTER, { sha256: DEMO_ROUTER, pending: [ADD], plan: before });
  assert.equal(today.deps.plan.members[ROUTER].expected_live_sha256, DEMO_ROUTER);
  await assert.rejects(
    run(applyEnv(ROUTER, { CHECKSOPS_EXPECTED_LIVE_MEMBER_SHA256: DEMO_ROUTER }), today.deps),
    (error) => error.code === CODES.DEPLOYMENT_COLLISION && error.details.missing.includes(ADD),
  );
  // Once external-disbursement.mjs is live at its accepted bytes, the same apply from the demo request bytes proceeds
  // (as production run 42879179121 did, after run 42878793968 added it).
  const later = applyDeps(ROUTER, { sha256: DEMO_ROUTER, plan: before });
  const fromDemo = await run(applyEnv(ROUTER, { CHECKSOPS_EXPECTED_LIVE_MEMBER_SHA256: DEMO_ROUTER }), later.deps);
  assert.equal(fromDemo.mutation, false);
  assert.deepEqual(later.calls.receipt.owned_member_ops, { replace: [ROUTER], add: [] });
  // Apply: the ADD was refused while SQL 147 was not recorded verified live (the plan before the SQL 147 record change,
  // replayed on a copy) ...
  await assert.rejects(
    run(applyEnv(ADD), { ...applyDeps(ADD, { plan: sql147Pending }).deps, plan: sql147Pending }),
    (error) => error.code === CODES.PRODUCTION_APPROVAL_REQUIRED && error.details.sql_before === SQL147_FILE,
  );
  // ... and passes the SQL gate now that the committed plan records it (the same replay without a plan override of
  // SQL 147; dry: no mutation), one receipt for this member. The member row and its hashes are unchanged. The router is
  // refused while either ADD is not live, and links once both are.
  assert.equal(PLAN.sql_prerequisites[SQL147_FILE].verified_live, true);
  // applyDeps copies the committed plan file and passes no plan override for this member.
  const { deps: addDeps, calls } = applyDeps(ADD);
  assert.equal(addDeps.plan, undefined);
  const added = await run(applyEnv(ADD), addDeps);
  assert.equal(added.mutation, false);
  assert.deepEqual(calls.receipt.owned_member_ops, { replace: [], add: [ADD] });
  // (The router has no sql_before; its apply runs on the helper's own plan copy.)
  for (const pending of [ADD, DEMO_ADD]) {
    await assert.rejects(
      run(applyEnv(ROUTER), applyDeps(ROUTER, { pending: [pending] }).deps),
      (error) => error.code === CODES.DEPLOYMENT_COLLISION,
      pending,
    );
  }
  const router = await run(applyEnv(ROUTER), applyDeps(ROUTER).deps);
  assert.equal(router.mutation, false);
  const routerSource = fs.readFileSync(path.join(API, ROUTER), 'utf8');
  assert.match(routerSource, /case 'record-external-disbursement':\n\s+return handleRecordExternalDisbursement\(event\);/);
});

test('Pay to the order of tenant name (owner 2026-11-09): endorsement-composite.mjs REPLACE from the recorded live bytes, no SQL; production run 42698388215 applied it', async () => {
  const MEMBER = ENDORSEMENT_MEMBER;
  const REL = ENDORSEMENT_PAY_TO_ORDER_REL;
  const PREVIOUS = 'aws/tests/fixtures/production-release-lock-pin-manifest-2026-10-17.json';
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, REL), 'utf8'));
  const applied = JSON.parse(fs.readFileSync(path.join(ROOT, ENDORSEMENT_PAY_TO_ORDER_APPLIED_REL), 'utf8'));
  const pre = JSON.parse(fs.readFileSync(path.join(ROOT, PREVIOUS), 'utf8')).members[MEMBER].accepted_sha256;
  const accepted = sha(`aws/functions/api/${MEMBER}`);
  assert.notEqual(accepted, pre);
  assert.equal(manifest.workstream_id, 'endorsement-pay-to-order-tenant-name');
  assert.equal(manifest.deploy_authorized, false);
  assert.match(manifest.authorization, /^Pending owner review \(2026-11-09\)/);
  assert.equal(manifest.live_lambda, FUNCTION_NAME);
  assert.deepEqual(manifest.members, { [MEMBER]: { live_sha256: pre, accepted_sha256: accepted, operation: 'replace', previous_manifest: PREVIOUS } });
  const evidence = `REPLACE ${MEMBER} ${pre.slice(0, 8)} -> ${accepted.slice(0, 8)}`;
  for (const text of [evidence, 'Company Name in Company Profile', 'public.tenants.name', 'No SQL', 'Planning only']) {
    assert.ok(manifest.notes.includes(text), text);
  }
  // Applied 2026-11-09: the record keeps the run evidence; the row expects the applied bytes and names it. The planning
  // manifest keeps what it recorded.
  assert.equal(applied.workstream_id, 'endorsement-pay-to-order-tenant-name-applied');
  assert.equal(applied.deploy_authorized, false);
  assert.match(applied.authorization, /^Record only \(2026-11-09\)/);
  assert.equal(applied.live_lambda, FUNCTION_NAME);
  assert.deepEqual(applied.members, { [MEMBER]: { live_sha256: accepted, accepted_sha256: accepted, operation: 'replace', previous_manifest: REL } });
  assert.equal(accepted, '15e3f691c547b70da9790872944da67664649bce4b07a3265d020a52e6c6623b');
  assert.equal(pre, '9fc79f57dbbbcba134fd8e0c7d7936415fd6c1c83f98fcf18bf50e73def25a80');
  for (const runId of ['42697885552', '42698003156', '42698142494', '42698258472', '42698388215', '42698545198']) {
    assert.match(applied.notes, new RegExp(`run ${runId}`), runId);
    assert.match(PLAN.notes, new RegExp(runId), runId);
  }
  for (const evidence of ['"DEPLOY endorsement-composite.mjs TO PRODUCTION"', '"merge 1728"',
    '902d0690e803f7ac721af93ba7d91ed1634611d7', 'job 129436265849', '6bd20885-4561-421f-8c0b-8b7ba18aa549', 'b0ccdd4a-6325-47d8-a8f7-e1766765980b',
    '8179e535-6127-4016-96f3-2da63567f289', '86ea4ce1-5d49-461d-b83b-040c6191b0f7', 'f47608d3-b179-49c4-8997-e7155042f2be', 'c1320344-c6a0-417e-be21-9fd2fdf4f6de',
    'Z7NVFUyRIkay+iCBRgH/fSx2HGv6KNRBu46LaZ9AW3c=', 'ydY9gzAljz9Zg4JfxHv3JCN5rMoEfFap0jFd9xZ3Sys=',
    'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/42698003156', 'errors []', 'VERIFIED', 'ALREADY_ACCEPTED',
    `${pre.slice(0, 8)} -> ${accepted.slice(0, 8)}`, 'No SQL']) {
    assert.ok(applied.notes.includes(evidence), evidence);
  }
  assert.ok(PLAN.notes.includes('the endorsement-composite.mjs row expects the applied bytes and names the Pay to the order of tenant name applied record'));
  assert.deepEqual(PLAN.members[MEMBER], {
    operation: 'replace',
    accepted_sha256: accepted,
    expected_live_sha256: accepted,
    sql_before: null,
    manifest: ENDORSEMENT_PAY_TO_ORDER_APPLIED_REL,
  });
  // The plan as it stood before the apply (the recorded live bytes expected, the planning manifest named): the shared
  // replay helper states exactly that.
  const before = structuredClone(PLAN);
  before.members[MEMBER] = { ...PLAN.members[MEMBER], expected_live_sha256: pre, manifest: REL };
  assert.deepEqual(recorded2026_11Pre(structuredClone(PLAN)).members[MEMBER], before.members[MEMBER]);
  // No new module: the same local imports as the recorded live bytes.
  assert.deepEqual(localImports(fs.readFileSync(path.join(API, MEMBER), 'utf8'), MEMBER).sort(), [
    'providers/production/checkalt-eligibility.mjs',
    'providers/production/checkalt-idempotency.mjs',
    'providers/production/checkalt-image-compliance.mjs',
    'providers/production/checkalt-images.mjs',
    'storage-paths.mjs',
  ]);
  assert.equal(resolvePlannedMember(MEMBER, { root: ROOT, plan: PLAN }).ok, true);
  assert.equal(approvalPhrase(MEMBER), 'DEPLOY endorsement-composite.mjs TO PRODUCTION');
  const source = fs.readFileSync(path.join(API, MEMBER), 'utf8');
  assert.match(source, /export const resolveEndorsementCompanyName = /);
  assert.doesNotMatch(source, /'Freedom Adjustment'/);
  // Inspect: before the apply, READY on the recorded live bytes (production inspect run 42698258472, replayed on the
  // pre-apply plan); now ALREADY_ACCEPTED on main's (re-inspect run 42698545198), and the pre-apply bytes, or anything
  // else, a reconciliation stop.
  const inspect = { ...ENV, CHECKSOPS_PRODUCTION_DEPLOY_MODE: 'inspect', CHECKSOPS_PRODUCTION_OVERLAY_MEMBER: MEMBER };
  const ready = await run(inspect, { root: ROOT, plan: before, inspectLive: liveFor(MEMBER, { sha256: pre, plan: before }) });
  assert.equal(ready.state, 'READY');
  assert.equal(ready.mutation, false);
  assert.equal((await run(inspect, { root: ROOT, inspectLive: liveFor(MEMBER, { sha256: accepted }) })).state, 'ALREADY_ACCEPTED');
  for (const other of [pre, 'c'.repeat(64)]) {
    await assert.rejects(
      run(inspect, { root: ROOT, inspectLive: liveFor(MEMBER, { sha256: other }) }),
      (error) => error.code === CODES.SOURCE_RECONCILIATION_REQUIRED,
      other,
    );
  }
  // Apply replays start from the pre-apply plan (the shared replay helper): the expected live bytes are the pre-state.
  assert.equal(applyEnv(MEMBER).CHECKSOPS_EXPECTED_LIVE_MEMBER_SHA256, pre);
  const { deps, calls } = applyDeps(MEMBER);
  assert.equal(deps.plan.members[MEMBER].expected_live_sha256, pre);
  const replay = await run(applyEnv(MEMBER), deps);
  assert.equal(replay.mutation, false);
  assert.deepEqual(calls.receipt.owned_member_ops, { replace: [MEMBER], add: [] });
});

test('Mortgage Desk send (owner report 2026-11-10): write-allowlist.mjs, then write-check-workflow.mjs REPLACE the recorded applied bytes, no SQL; production runs 42881220799 and 42881616413 applied them', async () => {
  const manifest = MORTGAGE_DESK_SEND;
  const ALLOWLIST = 'write-allowlist.mjs';
  const WORKFLOW_WRITES = 'write-check-workflow.mjs';
  const PREVIOUS = {
    [ALLOWLIST]: MORTGAGE_DELETE_APPLIED_REL,
    [WORKFLOW_WRITES]: 'aws/tests/fixtures/production-stakeholder-settings-edit-applied-manifest-2026-10-25.json',
  };
  const SQL_BEFORE = {
    [ALLOWLIST]: 'aws/workflows/sql/93_tenant_company_info.sql',
    [WORKFLOW_WRITES]: 'aws/workflows/sql/89_check_intake_items_column_update.sql',
  };
  assert.equal(manifest.workstream_id, 'mortgage-desk-send-allowlist');
  assert.equal(manifest.deploy_authorized, false);
  assert.match(manifest.authorization, /^Pending owner review \(2026-11-10\)/);
  assert.equal(manifest.live_lambda, FUNCTION_NAME);
  assert.deepEqual(Object.keys(manifest.members), [ALLOWLIST, WORKFLOW_WRITES]);
  for (const text of ['column-not_allowlisted', 'homeowner_ssn_last_four', 'predecessor_request_id', 'insert-only', 'No SQL', 'Planning only']) {
    assert.ok(manifest.notes.includes(text), text);
  }
  // Plan order: the allowlist first. Until the writer follows, the old writer inserts only the columns it
  // knew and ignores the new ones (the request is created without them); nothing is refused that was allowed.
  const at = (name) => PLAN.order.indexOf(name);
  assert.ok(at(ALLOWLIST) < at(WORKFLOW_WRITES));
  const inspect = (name) => ({ ...ENV, CHECKSOPS_PRODUCTION_DEPLOY_MODE: 'inspect', CHECKSOPS_PRODUCTION_OVERLAY_MEMBER: name });
  // Applied 2026-11-10 on main 9856a07a4 (#1739 merge; owner "DEPLOY write-allowlist.mjs TO PRODUCTION", then "DEPLOY
  // write-check-workflow.mjs TO PRODUCTION"): the record keeps the run evidence; this planning manifest keeps what it
  // recorded. Both rows expect the applied bytes and name the applied record; deskSendPre restates the plan as it
  // stood before the apply.
  const applied = JSON.parse(fs.readFileSync(path.join(ROOT, MORTGAGE_DESK_SEND_APPLIED_REL), 'utf8'));
  assert.equal(applied.workstream_id, 'mortgage-desk-send-allowlist-applied');
  assert.equal(applied.deploy_authorized, false);
  assert.match(applied.authorization, /^Record only \(2026-11-10\)/);
  assert.equal(applied.live_lambda, FUNCTION_NAME);
  assert.deepEqual(Object.keys(applied.members), [ALLOWLIST, WORKFLOW_WRITES]);
  assert.equal(sha(`aws/functions/api/${ALLOWLIST}`), '8c2a688652feec4bb97eb7032a0f5d3b6a1661a4d8e99c73f255ed6161a80e21');
  assert.equal(sha(`aws/functions/api/${WORKFLOW_WRITES}`), 'e11a5a0ec86b43f67c320e8ec6ec09d4ca7e9c0392e2529b8a39d8574bc4ff78');
  for (const runId of ['42880416295', '42880514994', '42880638936', '42881088457', '42881220799', '42881348638',
    '42880734390', '42880864396', '42880982280', '42881483011', '42881616413', '42881803003']) {
    assert.match(applied.notes, new RegExp(`run ${runId}`), runId);
    assert.match(PLAN.notes, new RegExp(runId), runId);
  }
  for (const evidence of ['"merge it when green" (#1739)', '"DEPLOY write-allowlist.mjs TO PRODUCTION"', '"DEPLOY write-check-workflow.mjs TO PRODUCTION"', '"merge the record PRs when green"',
    '9856a07a44a02d2b61a686591cd5b7d4f6c83c17', 'job 130057689389', 'job 130059075476',
    '6cf8020b-ac29-42f7-8dbd-d168f56bc172', 'e6044c5b-afe4-42c2-a630-d297a9f8b3cf', '610946cf-b99a-4782-8ded-de169d0fa99a', 'feedd55a-b788-4661-b6bf-2a1ae9ca7ec7', '9a3f1d8e-6e82-4596-ab97-13d6b5dcfea3',
    '56b51b78-498b-414f-af39-d271d3ff8ffc', '9a9d770e-979b-4f14-aaa9-52d1e0d60f90', '6774f7cf-2036-4941-9eae-62fe35fee747', '4d14f9d9-b670-4174-8071-5e1ab75fda06', '7494ae68-30ab-485d-a2dc-682036954556',
    'Q08lsenEy+rsnLYm+EoiesFDd39fhcUIho1182aw7kc=', 'u1Gte4ttOKwzIyWbLHjVJzpVbZ5JKul+KKNnbHke5Eo=', '6zwgYoaKVapErFmIZdD2QvILz3+7Wqg56AEYtHjYz4s=',
    'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/42880514994', 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/42880864396',
    'errors []', 'VERIFIED', 'ALREADY_ACCEPTED', 'No SQL', 'index.mjs is untouched']) {
    assert.ok(applied.notes.includes(evidence), evidence);
  }
  assert.ok(PLAN.notes.includes(`Recorded in ${MORTGAGE_DESK_SEND_APPLIED_REL}. Both rows expect the applied bytes and name the Mortgage Desk send applied record; their SQL 93 and SQL 89 holds are unchanged.`));
  const before = deskSendPre(structuredClone(PLAN));
  for (const name of [ALLOWLIST, WORKFLOW_WRITES]) {
    // The pre-state: the bytes the last guarded production apply of this member put live, as recorded.
    const live = JSON.parse(fs.readFileSync(path.join(ROOT, PREVIOUS[name]), 'utf8')).members[name];
    assert.equal(live.live_sha256, live.accepted_sha256, `${name}: the previous manifest is an applied record`);
    const accepted = sha(`aws/functions/api/${name}`);
    assert.notEqual(accepted, live.accepted_sha256, name);
    assert.deepEqual(manifest.members[name], {
      live_sha256: live.accepted_sha256, accepted_sha256: accepted, operation: 'replace', previous_manifest: PREVIOUS[name],
    }, name);
    assert.deepEqual(applied.members[name], {
      live_sha256: accepted, accepted_sha256: accepted, operation: 'replace', previous_manifest: MORTGAGE_DESK_SEND_REL,
    }, name);
    assert.deepEqual(PLAN.members[name], {
      operation: 'replace',
      accepted_sha256: accepted,
      expected_live_sha256: accepted,
      sql_before: SQL_BEFORE[name],
      manifest: MORTGAGE_DESK_SEND_APPLIED_REL,
    }, name);
    assert.deepEqual(before.members[name], {
      operation: 'replace',
      accepted_sha256: accepted,
      expected_live_sha256: live.accepted_sha256,
      sql_before: SQL_BEFORE[name],
      manifest: MORTGAGE_DESK_SEND_REL,
    }, name);
    const evidence = `REPLACE ${name} ${live.accepted_sha256.slice(0, 8)} -> ${accepted.slice(0, 8)}`;
    assert.ok(manifest.notes.includes(evidence), evidence);
    assert.ok(PLAN.notes.includes(evidence), evidence);
    const appliedEvidence = `${name} REPLACE ${live.accepted_sha256.slice(0, 8)} -> ${accepted.slice(0, 8)}`;
    assert.ok(applied.notes.includes(appliedEvidence), appliedEvidence);
    assert.ok(PLAN.notes.includes(appliedEvidence), appliedEvidence);
    assert.equal(resolvePlannedMember(name, { root: ROOT, plan: PLAN }).ok, true, name);
    assert.equal(approvalPhrase(name), `DEPLOY ${name} TO PRODUCTION`);
    // No new module: the same local imports as the recorded live bytes.
    const source = fs.readFileSync(path.join(API, name), 'utf8');
    assert.deepEqual(localImports(source, name).sort(), name === ALLOWLIST
      ? ['workflow-flags.mjs']
      : ['check-deposited.mjs', 'data.mjs', 'endorsement-material-invalidation.mjs', 'storage-paths.mjs', 'write-allowlist.mjs', 'write-app-metadata.mjs', 'write-signature.mjs']);
    // Inspect: before the apply, READY on the recorded live bytes (production inspect runs 42881088457 and
    // 42881483011, replayed on the pre-apply plan); now ALREADY_ACCEPTED on main's (re-inspect runs 42881348638 and
    // 42881803003), and the pre-apply bytes or anything else a reconciliation stop.
    const ready = await run(inspect(name), { root: ROOT, plan: before, inspectLive: liveFor(name, { sha256: live.accepted_sha256, plan: before }) });
    assert.equal(ready.state, 'READY', name);
    assert.equal(ready.mutation, false, name);
    assert.equal((await run(inspect(name), { root: ROOT, inspectLive: liveFor(name, { sha256: accepted }) })).state, 'ALREADY_ACCEPTED', name);
    for (const other of [live.accepted_sha256, 'c'.repeat(64)]) {
      await assert.rejects(
        run(inspect(name), { root: ROOT, inspectLive: liveFor(name, { sha256: other }) }),
        (error) => error.code === CODES.SOURCE_RECONCILIATION_REQUIRED,
        name,
      );
    }
  }
  const allowlist = fs.readFileSync(path.join(API, ALLOWLIST), 'utf8');
  for (const column of ['policy_number', 'loss_type', 'date_of_loss', 'homeowner_ssn_last_four', 'endorsement_order', 'total_mortgagees', 'predecessor_request_id']) {
    assert.match(allowlist, new RegExp(`'${column}'`), column);
  }
  assert.match(fs.readFileSync(path.join(API, WORKFLOW_WRITES), 'utf8'), /const MORTGAGE_REQUEST_INSERT_ONLY = \[/);
});

test('Second mortgagee (owner 2026-11-10): workflow-rpc.mjs REPLACE from the Loss Draft escrow close applied bytes, held on SQL 148 (recorded live 2026-11-10); production run 42912070859 applied it', async () => {
  const MEMBER = 'workflow-rpc.mjs';
  const manifest = SECOND_MORTGAGEE;
  const PREVIOUS = 'aws/tests/fixtures/production-loss-draft-escrow-close-applied-manifest-2026-10-31.json';
  assert.equal(manifest.workstream_id, 'second-mortgagee-link');
  assert.equal(manifest.deploy_authorized, false);
  assert.match(manifest.authorization, /^Pending owner review \(2026-11-10\)/);
  assert.equal(manifest.live_lambda, FUNCTION_NAME);
  assert.deepEqual(Object.keys(manifest.members), [MEMBER]);
  for (const text of ['build the second-mortgagee fix', 'link_second_mortgagee', 'SQL 148', 'mortgage_handling_requests_one_open_per_check', 'SendToMortgageDeskButton.tsx', 'Planning only']) {
    assert.ok(manifest.notes.includes(text), text);
  }
  // The pre-state: the bytes the last guarded production apply of this member put live, as recorded.
  const live = JSON.parse(fs.readFileSync(path.join(ROOT, PREVIOUS), 'utf8')).members[MEMBER];
  assert.equal(live.live_sha256, live.accepted_sha256, 'the previous manifest is an applied record');
  // The applied bytes: main's, until the deposit-release plan (2026-11-11) moved workflow-rpc.mjs on.
  const accepted = smApplied(MEMBER);
  const depositMoved = DEPOSIT_RELEASE.members[MEMBER];
  assert.notEqual(accepted, live.accepted_sha256);
  assert.deepEqual(manifest.members[MEMBER], { live_sha256: live.accepted_sha256, accepted_sha256: accepted, operation: 'replace', previous_manifest: PREVIOUS });
  // Applied 2026-11-10 on main a30955a8b (#1749 merge; owner "DEPLOY workflow-rpc.mjs TO PRODUCTION"): the record keeps
  // the run evidence; this planning manifest keeps what it recorded. The row expects the applied bytes and names the
  // applied record; secondMortgageePre restates the plan as it stood before the apply.
  const appliedRecord = JSON.parse(fs.readFileSync(path.join(ROOT, SECOND_MORTGAGEE_APPLIED_REL), 'utf8'));
  assert.equal(appliedRecord.workstream_id, 'second-mortgagee-link-applied');
  assert.equal(appliedRecord.deploy_authorized, false);
  assert.match(appliedRecord.authorization, /^Record only \(2026-11-10\)/);
  assert.equal(appliedRecord.live_lambda, FUNCTION_NAME);
  assert.deepEqual(appliedRecord.members, { [MEMBER]: { live_sha256: accepted, accepted_sha256: accepted, operation: 'replace', previous_manifest: SECOND_MORTGAGEE_REL } });
  for (const runId of ['42911590660', '42911728437', '42911843219', '42911952545', '42912070859', '42912192599']) {
    assert.match(appliedRecord.notes, new RegExp(`run ${runId}`), runId);
    assert.match(PLAN.notes, new RegExp(runId), runId);
  }
  for (const text of ['"DEPLOY workflow-rpc.mjs TO PRODUCTION then DEPLOY WEBSITE TO PRODUCTION"', '"merge the record PRs when green"',
    'a30955a8b96f7c5bdb8fd5b7aa39316bdf03cf8f', 'job 130164994503',
    '9a3f1d8e-6e82-4596-ab97-13d6b5dcfea3', '8b47e079-0c38-4b6c-a3e8-cf5104f8c76a', '2a725ea4-7c91-4c7b-b36a-88765d70e0f5',
    '7494ae68-30ab-485d-a2dc-682036954556', 'fa0a12e3-ee8d-42fe-811f-f5afa69c7d3c', '708c019d-4189-4db9-81b2-3c3063af126d',
    '6zwgYoaKVapErFmIZdD2QvILz3+7Wqg56AEYtHjYz4s=', 'TWO/b+hTsd935FcQlljwiZhOzxC+f9Y4Ttwmq79Vf7I=',
    'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/42911728437', 'errors []', 'VERIFIED', 'ALREADY_ACCEPTED',
    `${MEMBER} REPLACE ${live.accepted_sha256.slice(0, 8)} -> ${accepted.slice(0, 8)}`, 'index.mjs is untouched']) {
    assert.ok(appliedRecord.notes.includes(text), text);
  }
  assert.ok(PLAN.notes.includes(`Recorded in ${SECOND_MORTGAGEE_APPLIED_REL}. The row expects the applied bytes and names the second mortgagee link applied record; its SQL 148 hold is unchanged.`));
  // (The deposit-release plan, 2026-11-11, moved it on from these applied bytes and was applied the same day: main's bytes
  // accepted and expected live, its applied record named, SQL 148 hold unchanged.)
  // (Read as it stood before the vendor payments API plan, 2026-11-13, which REPLACEs the deposit-release applied bytes.)
  assert.deepEqual(PLAN_PRE_VENDOR_API.members[MEMBER], {
    operation: 'replace',
    accepted_sha256: vendorApiApplied(MEMBER),
    expected_live_sha256: smRowLive(MEMBER),
    sql_before: SQL148_FILE,
    manifest: smManifest(MEMBER),
  });
  if (depositMoved) assert.equal(depositMoved.previous_manifest, SECOND_MORTGAGEE_APPLIED_REL);
  // (Replays run main's bytes; vendorApiHoldPre puts back the SQL 148 hold the vendor payments API plan moved on.)
  const before = secondMortgageePre(vendorApiHoldPre(structuredClone(PLAN)));
  assert.deepEqual(before.members[MEMBER], {
    operation: 'replace',
    accepted_sha256: sha(`aws/functions/api/${MEMBER}`),
    expected_live_sha256: live.accepted_sha256,
    sql_before: SQL148_FILE,
    manifest: SECOND_MORTGAGEE_REL,
  });
  const evidence = `REPLACE ${MEMBER} ${live.accepted_sha256.slice(0, 8)} -> ${accepted.slice(0, 8)}`;
  assert.ok(manifest.notes.includes(evidence), evidence);
  assert.ok(PLAN.notes.includes(evidence), evidence);
  // SQL 148 (sql_before) is now recorded verified live in production (2026-11-10, the SQL 148 record change) from its
  // retired pin: the same file bytes the pin and the one-shot hashed. The gate is shown below on a plan copy where it is
  // not yet recorded.
  assert.ok(fs.existsSync(path.join(ROOT, SQL148_FILE)));
  const PIN148 = 'ops/deployment-guard/sql148-second-mortgagee-link-production-apply.json';
  const pin148 = JSON.parse(fs.readFileSync(path.join(ROOT, PIN148), 'utf8'));
  assert.equal(pin148.source_sha256, sha(SQL148_FILE));
  assert.equal(pin148.applied.migration_source_sha256, sha(SQL148_FILE));
  assert.equal(pin148.execute, false);
  assert.equal(pin148.applied.result, 'applied');
  assert.equal(pin148.applied.receipt.before_hash, pin148.expected_live_definition_sha256);
  assert.equal(pin148.applied.receipt.after_hash, pin148.intended_replacement_sha256);
  assert.equal(pin148.staging_acceptance.reference, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/42905846810');
  const prerequisite148 = PLAN.sql_prerequisites[SQL148_FILE];
  assert.equal(prerequisite148.verified_live, true);
  assert.equal(prerequisite148.pin, PIN148);
  const fromTo148 = `${pin148.expected_live_definition_sha256.slice(0, 8)}… -> ${pin148.intended_replacement_sha256.slice(0, 8)}…`;
  for (const evidence of [pin148.applied.apply_ssm_command_id, pin148.applied.one_shot_run_id, pin148.applied.workstream_id, pin148.applied.one_use_id, pin148.applied.runner, fromTo148, 'staging acceptance run 42905846810', PIN148]) {
    assert.ok(prerequisite148.evidence.includes(evidence), evidence);
  }
  assert.ok(prerequisite148.note.includes(`REPLACE ${live.accepted_sha256.slice(0, 8)}… -> ${accepted.slice(0, 8)}…`));
  assert.ok(prerequisite148.note.includes('"DEPLOY workflow-rpc.mjs TO PRODUCTION"'));
  const staging148 = JSON.parse(fs.readFileSync(path.join(ROOT, 'ops/deployment-guard/staging-sql-live.json'), 'utf8')).sql[SQL148_FILE];
  assert.equal(staging148.verified_live, true);
  for (const text of ['run 42905846810', 'read-live run 42906285342', `receipt before ${pin148.expected_live_definition_sha256.slice(0, 8)}…`, `after ${pin148.intended_replacement_sha256.slice(0, 8)}…`]) {
    assert.ok(staging148.evidence.includes(text), text);
  }
  const sql148Pending = structuredClone(before);
  sql148Pending.sql_prerequisites[SQL148_FILE] = { verified_live: false, evidence: null };
  assert.equal(resolvePlannedMember(MEMBER, { root: ROOT, plan: PLAN }).ok, true);
  assert.equal(approvalPhrase(MEMBER), `DEPLOY ${MEMBER} TO PRODUCTION`);
  // No new module: the same local imports as the escrow close bytes.
  assert.deepEqual(localImports(fs.readFileSync(path.join(API, MEMBER), 'utf8'), MEMBER).sort(), [
    'admin-override-check-status.mjs', 'data.mjs', 'identity.mjs', 'mortgage-desk-return.mjs', 'mortgage-ops-usage.mjs',
    'providers/checkalt-account-mask.mjs', 'tenant-deposits-gate.mjs', 'workflow-flags.mjs', 'write-allowlist.mjs',
    'write-claim-settlement.mjs',
  ]);
  const inspect = { ...ENV, CHECKSOPS_PRODUCTION_DEPLOY_MODE: 'inspect', CHECKSOPS_PRODUCTION_OVERLAY_MEMBER: MEMBER };
  // Inspect: before the apply, READY on the recorded live bytes (production inspect run 42911952545, replayed on the
  // pre-apply plan); now ALREADY_ACCEPTED on main's (re-inspect run 42912192599), and the escrow close bytes are drift.
  const ready = await run(inspect, { root: ROOT, plan: before, inspectLive: liveFor(MEMBER, { sha256: live.accepted_sha256, plan: before }) });
  assert.equal(ready.state, 'READY');
  assert.equal(ready.mutation, false);
  // (READY for the deposit-release plan, 2026-11-11, replayed on the plan before its apply; since that apply, production
  // run 43038036742, these bytes are a reconciliation stop.)
  if (depositMoved) {
    const beforeDeposit = depositReleasePre(structuredClone(PLAN));
    assert.equal((await run(inspect, { root: ROOT, plan: beforeDeposit, inspectLive: liveFor(MEMBER, { sha256: accepted, plan: beforeDeposit }) })).state, 'READY');
    await assert.rejects(
      run(inspect, { root: ROOT, inspectLive: liveFor(MEMBER, { sha256: accepted }) }),
      (error) => error.code === CODES.SOURCE_RECONCILIATION_REQUIRED,
    );
  } else {
    assert.equal((await run(inspect, { root: ROOT, inspectLive: liveFor(MEMBER, { sha256: accepted }) })).state, 'ALREADY_ACCEPTED');
  }
  for (const other of [live.accepted_sha256, 'c'.repeat(64)]) {
    await assert.rejects(
      run(inspect, { root: ROOT, inspectLive: liveFor(MEMBER, { sha256: other }) }),
      (error) => error.code === CODES.SOURCE_RECONCILIATION_REQUIRED,
      other,
    );
  }
  // An apply was refused while SQL 148 was not recorded live in production (the plan before the SQL 148 record change,
  // replayed on a copy) ...
  await assert.rejects(
    run(applyEnv(MEMBER, { CHECKSOPS_EXPECTED_LIVE_MEMBER_SHA256: live.accepted_sha256 }), applyDeps(MEMBER, { sha256: live.accepted_sha256, plan: sql148Pending }).deps),
    (error) => error.code === CODES.PRODUCTION_APPROVAL_REQUIRED && error.details.sql_before === SQL148_FILE,
  );
  // ... and passed the SQL gate once the plan recorded it (the pre-apply plan with SQL 148 recorded; dry: no mutation),
  // one receipt for this member.
  const { deps: liveDeps, calls: liveCalls } = applyDeps(MEMBER, { sha256: live.accepted_sha256, plan: structuredClone(before) });
  const applied = await run(applyEnv(MEMBER, { CHECKSOPS_EXPECTED_LIVE_MEMBER_SHA256: live.accepted_sha256 }), liveDeps);
  assert.equal(applied.mutation, false);
  assert.deepEqual(liveCalls.receipt.owned_member_ops, { replace: [MEMBER], add: [] });
  const source = fs.readFileSync(path.join(API, MEMBER), 'utf8');
  assert.match(source, /'SELECT public\.aws_link_second_mortgagee\(\$1::uuid, \$2::uuid\) AS result'/);
});

test('Deposit after payout (owner 2026-11-11): workflow-rpc.mjs REPLACE from the second mortgagee applied bytes, hold unchanged (SQL 148, live); production run 43038036742 applied it', async () => {
  const MEMBER = 'workflow-rpc.mjs';
  const manifest = DEPOSIT_RELEASE;
  assert.equal(manifest.workstream_id, 'deposit-release-after-payout');
  assert.equal(manifest.deploy_authorized, false);
  assert.match(manifest.authorization, /^Pending owner review \(2026-11-11\)/);
  assert.equal(manifest.live_lambda, FUNCTION_NAME);
  assert.deepEqual(Object.keys(manifest.members), [MEMBER]);
  for (const text of ['"Yes, start with step 1"', 'mark_manual_deposit', 'RELEASE_AFTER_DEPOSIT_SQL', 'recompute_check_release_stage',
    'savepoint', 'SQL 148', 'No SQL', 'separate, numbered SQL correction', 'Planning only']) {
    assert.ok(manifest.notes.includes(text), text);
  }
  // The pre-state: the second mortgagee applied record's bytes (production run 42912070859).
  const live = JSON.parse(fs.readFileSync(path.join(ROOT, SECOND_MORTGAGEE_APPLIED_REL), 'utf8')).members[MEMBER];
  assert.equal(live.live_sha256, live.accepted_sha256, 'the previous manifest is an applied record');
  // The bytes this change applied: main's until the vendor payments API plan (2026-11-13) moved the row on.
  const accepted = vendorApiApplied(MEMBER);
  assert.notEqual(accepted, live.accepted_sha256);
  assert.deepEqual(manifest.members[MEMBER], {
    live_sha256: live.accepted_sha256, accepted_sha256: accepted, operation: 'replace', previous_manifest: SECOND_MORTGAGEE_APPLIED_REL,
  });
  // Applied 2026-11-11 on main a21972a85 (owner "DEPLOY workflow-rpc.mjs TO PRODUCTION."): the record keeps the run
  // evidence; the planning manifest keeps what it recorded. The row expects the applied bytes and names the applied
  // record; depositReleasePre restates the plan as it stood before the apply.
  const appliedRecord = JSON.parse(fs.readFileSync(path.join(ROOT, DEPOSIT_RELEASE_APPLIED_REL), 'utf8'));
  assert.equal(appliedRecord.workstream_id, 'deposit-release-after-payout-applied');
  assert.equal(appliedRecord.deploy_authorized, false);
  assert.match(appliedRecord.authorization, /^Record only \(2026-11-11\)/);
  assert.equal(appliedRecord.live_lambda, FUNCTION_NAME);
  assert.deepEqual(appliedRecord.members, { [MEMBER]: { live_sha256: accepted, accepted_sha256: accepted, operation: 'replace', previous_manifest: DEPOSIT_RELEASE_REL } });
  for (const runId of ['43037250117', '43037342549', '43037487759', '43037588447', '43037911261', '43038036742', '43038224762']) {
    assert.match(appliedRecord.notes, new RegExp(`run ${runId}`), runId);
    assert.match(PLAN.notes, new RegExp(runId), runId);
  }
  for (const text of ['"DEPLOY workflow-rpc.mjs TO PRODUCTION."', '"merge the record PRs when green"', 'a21972a8540aa24df65623822b1fba2b66d6c468',
    'job 130582045727', '870b587b-775c-4c64-a216-bbd2b2facdef', 'b0849457-dcab-497d-8fb7-98837bb279e7', 'f8732282-ce62-460f-a0a5-acd2391c6da9',
    '70Wc3+LpnouyRYL21ipZFJUQQnfbGldR28ThkZHu12I=', 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/43037342549',
    'errors []', 'VERIFIED', 'ALREADY_ACCEPTED', `${MEMBER} REPLACE ${live.accepted_sha256.slice(0, 8)} -> ${accepted.slice(0, 8)}`, 'index.mjs is untouched']) {
    assert.ok(appliedRecord.notes.includes(text), text);
  }
  assert.ok(PLAN.notes.includes(`Recorded in ${DEPOSIT_RELEASE_APPLIED_REL}. The row expects the applied bytes and names the deposit after payout applied record; its SQL 148 hold is unchanged.`));
  assert.deepEqual(PLAN_PRE_VENDOR_API.members[MEMBER], {
    operation: 'replace',
    accepted_sha256: accepted,
    expected_live_sha256: accepted,
    sql_before: SQL148_FILE,
    manifest: DEPOSIT_RELEASE_APPLIED_REL,
  });
  // (Replays run main's bytes; vendorApiHoldPre puts back the SQL 148 hold the vendor payments API plan moved on.)
  const before = depositReleasePre(vendorApiHoldPre(structuredClone(PLAN)));
  assert.deepEqual(before.members[MEMBER], {
    operation: 'replace',
    accepted_sha256: sha(`aws/functions/api/${MEMBER}`),
    expected_live_sha256: live.accepted_sha256,
    sql_before: SQL148_FILE,
    manifest: DEPOSIT_RELEASE_REL,
  });
  assert.equal(PLAN.sql_prerequisites[SQL148_FILE].verified_live, true);
  const evidence = `REPLACE ${MEMBER} ${live.accepted_sha256.slice(0, 8)} -> ${accepted.slice(0, 8)}`;
  assert.ok(manifest.notes.includes(evidence), evidence);
  assert.ok(PLAN.notes.includes(evidence), evidence);
  assert.ok(PLAN.notes.includes(`Manifest ${DEPOSIT_RELEASE_REL}. Planning only.`));
  assert.equal(resolvePlannedMember(MEMBER, { root: ROOT, plan: PLAN }).ok, true);
  assert.equal(approvalPhrase(MEMBER), `DEPLOY ${MEMBER} TO PRODUCTION`);
  // No new module, order unchanged.
  assert.deepEqual(localImports(fs.readFileSync(path.join(API, MEMBER), 'utf8'), MEMBER).sort(), [
    'admin-override-check-status.mjs', 'data.mjs', 'identity.mjs', 'mortgage-desk-return.mjs', 'mortgage-ops-usage.mjs',
    'providers/checkalt-account-mask.mjs', 'tenant-deposits-gate.mjs', 'workflow-flags.mjs', 'write-allowlist.mjs',
    'write-claim-settlement.mjs',
  ]);
  const inspect = { ...ENV, CHECKSOPS_PRODUCTION_DEPLOY_MODE: 'inspect', CHECKSOPS_PRODUCTION_OVERLAY_MEMBER: MEMBER };
  // Inspect: before the apply, READY on the recorded live bytes (production inspect runs 43037588447 and 43037911261,
  // replayed on the pre-apply plan); now ALREADY_ACCEPTED on main's (re-inspect run 43038224762), and the second mortgagee
  // bytes are drift.
  const ready = await run(inspect, { root: ROOT, plan: before, inspectLive: liveFor(MEMBER, { sha256: live.accepted_sha256, plan: before }) });
  assert.equal(ready.state, 'READY');
  assert.equal(ready.mutation, false);
  await assertAppliedNow(inspect, MEMBER, accepted);
  for (const other of [live.accepted_sha256, escrowApplied(MEMBER), 'c'.repeat(64)]) {
    await assert.rejects(
      run(inspect, { root: ROOT, inspectLive: liveFor(MEMBER, { sha256: other }) }),
      (error) => error.code === CODES.SOURCE_RECONCILIATION_REQUIRED,
      other,
    );
  }
  // The apply as it stood (dry: no mutation, the pre-apply plan) passed the gates from the recorded live bytes, one receipt.
  const { deps, calls } = applyDeps(MEMBER, { sha256: live.accepted_sha256, plan: structuredClone(before) });
  const applied = await run(applyEnv(MEMBER, { CHECKSOPS_EXPECTED_LIVE_MEMBER_SHA256: live.accepted_sha256 }), deps);
  assert.equal(applied.mutation, false);
  assert.deepEqual(calls.receipt.owned_member_ops, { replace: [MEMBER], add: [] });
  const source = fs.readFileSync(path.join(API, MEMBER), 'utf8');
  assert.match(source, /const fundsReleased = await releaseIfPaidOut\(client, item\.check_id\);/);
  assert.match(source, /'SELECT public\.aws_link_second_mortgagee\(\$1::uuid, \$2::uuid\) AS result'/);
});

test('the three workflows that write the production API Lambda share one queue, renamed -v2 after run 43095094757 stuck the old one (2026-11-11)', () => {
  const group = (name) => {
    const text = fs.readFileSync(path.join(ROOT, `.github/workflows/guarded-production-lambda-${name}.yml`), 'utf8');
    const match = text.match(/^concurrency:\n {2}group: (\S+)\n {2}cancel-in-progress: (\S+)$/m);
    assert.ok(match, name);
    return [match[1], match[2]];
  };
  for (const name of ['overlay', 'config', 'rebuild']) {
    assert.deepEqual(group(name), ['guarded-production-lambda-overlay-v2', 'false'], name);
  }
  assert.doesNotMatch(WORKFLOW, /group: guarded-production-lambda-overlay\n/);
});

test('Production record (2026-11-11): the invoice email, billing engine, billing handlers and DB validator REPLACEs were applied in plan order, VERIFIED; each row expects the applied bytes and names its applied record', async () => {
  const EVIDENCE = {
    'tenant-fee-invoice-email.mjs': ['43094140385', '43094320664', '43094587614', '43093570364', '"DEPLOY tenant-fee-invoice-email.mjs TO PRODUCTION"', 'substitute evidence'],
    'tenant-billing-engine.mjs': ['43094703755', '43094857413', '43093051520', '"DEPLOY tenant-billing-engine.mjs TO PRODUCTION"', '43095094757', 'never started', '43100479327'],
    'tenant-billing-handlers.mjs': ['43100479327', '43100747668', '43100955632', '43093299289', '"DEPLOY tenant-billing-handlers.mjs TO PRODUCTION"', '#1785'],
    'db-readonly-validate.mjs': ['43101112807', '43101262577', '43101419901', '43092572792', '"DEPLOY db-readonly-validate.mjs TO PRODUCTION"', 'answered HTTP 200'],
  };
  for (const [member, { applied, planned, run: applyRun }] of Object.entries(RECORD_2026_11_11)) {
    // (Main's bytes until the vendor payments API plan, 2026-11-13, moved tenant-billing-handlers.mjs on: vendorApiApplied.)
    const accepted = vendorApiApplied(member);
    const plannedEntry = JSON.parse(fs.readFileSync(path.join(ROOT, planned), 'utf8')).members[member];
    assert.equal(plannedEntry.accepted_sha256, accepted, member);
    assert.notEqual(plannedEntry.live_sha256, accepted, member);
    const record = JSON.parse(fs.readFileSync(path.join(ROOT, applied), 'utf8'));
    assert.equal(record.deploy_authorized, false, member);
    assert.equal(record.live_lambda, FUNCTION_NAME, member);
    assert.match(record.authorization, /^Record only \(2026-11-11\): the bytes below are live\./, member);
    assert.deepEqual(record.members, { [member]: { live_sha256: accepted, accepted_sha256: accepted, operation: 'replace', previous_manifest: planned } }, member);
    assert.ok(record.notes.includes(`REPLACE ${plannedEntry.live_sha256.slice(0, 8)} -> ${accepted.slice(0, 8)}`), member);
    for (const evidence of [applyRun, 'VERIFIED', 'errors []', 'does not claim it', ...EVIDENCE[member]]) {
      assert.ok(record.notes.includes(evidence), `${member}: ${evidence}`);
    }
    // The row expects the applied bytes and names the record; the hold is kept and recorded live.
    const row = PLAN_PRE_VENDOR_API.members[member];
    assert.deepEqual([row.operation, row.accepted_sha256, row.expected_live_sha256, row.manifest], ['replace', accepted, accepted, applied], member);
    assert.equal(PLAN.sql_prerequisites[row.sql_before].verified_live, true, member);
    // Inspect: ALREADY_ACCEPTED on the applied bytes; the pre-apply bytes are now a reconciliation stop; on the plan as
    // it stood before the record they were READY.
    const inspect = { ...ENV, CHECKSOPS_PRODUCTION_DEPLOY_MODE: 'inspect', CHECKSOPS_PRODUCTION_OVERLAY_MEMBER: member };
    await assertAppliedNow(inspect, member, accepted);
    await assert.rejects(
      run(inspect, { root: ROOT, inspectLive: liveFor(member, { sha256: plannedEntry.live_sha256 }) }),
      (error) => error.code === CODES.SOURCE_RECONCILIATION_REQUIRED,
      member,
    );
    assert.deepEqual(record1111Pre(structuredClone(PLAN_PRE_VENDOR_API)).members[member], { ...row, expected_live_sha256: plannedEntry.live_sha256, manifest: planned }, member);
  }
  // Plan order: the invoice email, then the engine, then the handlers, then the validator.
  const positions = Object.keys(RECORD_2026_11_11).map((member) => PLAN.order.indexOf(member));
  assert.deepEqual([...positions].sort((a, b) => a - b), positions);
  assert.ok(PLAN.notes.includes('Production record (2026-11-11): tenant-fee-invoice-email.mjs (c7c1921b -> 21cd87fc, apply run 43094320664)'));
  assert.ok(PLAN.notes.includes('#1785 moved the production Lambda queue to guarded-production-lambda-overlay-v2'));
});

test('Mortgage Desk shared-check library (owner 2026-11-11): mortgage-desk-esign.mjs and storage.mjs REPLACE their applied bytes, held on SQL 156 (recorded live, #1793); production runs 43141364648 and 43141692961 applied them', async () => {
  const ESIGN = 'mortgage-desk-esign.mjs';
  const STORAGE = 'storage.mjs';
  const PREVIOUS = {
    [ESIGN]: 'aws/tests/fixtures/production-mortgage-desk-esign-applied-manifest-2026-10-28.json',
    [STORAGE]: PORTAL_SIGNING_APPLIED_REL,
  };
  const manifest = SHARED_LIBRARY;
  assert.equal(manifest.workstream_id, 'desk-shared-check-library');
  assert.equal(manifest.deploy_authorized, false);
  assert.match(manifest.authorization, /^Pending owner review \(2026-11-11\)/);
  assert.equal(manifest.live_lambda, FUNCTION_NAME);
  assert.deepEqual(Object.keys(manifest.members), [ESIGN, STORAGE]);
  for (const text of ['"Start the API change"', 'shared_library_documents', 'aws_mortgage_desk_shared_library_documents(uuid)',
    'aws_mortgage_agent_can_read_shared_library_path(text[], text, uuid)', 'SQL 156', 'No other member, no new module', 'Planning only']) {
    assert.ok(manifest.notes.includes(text), text);
  }
  // SQL 156 is recorded verified live in production (one-shot SSM 0554bc94, record #1793) and in staging (run 43114784372).
  const pre = PLAN.sql_prerequisites[SQL156_FILE];
  assert.equal(pre.verified_live, true);
  for (const evidence of ['SSM 0554bc94-f383-4aee-a024-24f4458a00f3', 'record #1793', 'ops/production-sql-156-apply.md']) {
    assert.ok(pre.evidence.includes(evidence), evidence);
  }
  const staging = JSON.parse(fs.readFileSync(path.join(ROOT, 'ops/deployment-guard/staging-sql-live.json'), 'utf8')).sql[SQL156_FILE];
  assert.equal(staging.verified_live, true);
  assert.match(staging.evidence, /run 43114784372/);
  // (The Tenant Management desk view plan moved mortgage-desk-esign.mjs on to SQL 158; deskOversightPre restates the plan
  // after the shared-check library applies and before that plan.)
  const afterApply = deskOversightPre(structuredClone(PLAN));
  assert.deepEqual(Object.keys(afterApply.members).filter((m) => afterApply.members[m].sql_before === SQL156_FILE).sort(), [ESIGN, STORAGE]);
  assert.ok(PLAN.notes.includes(`Manifest ${SHARED_LIBRARY_REL}. Planning only.`));
  // Applied 2026-11-12 on main 48b80b065 (owner "DEPLOY mortgage-desk-esign.mjs TO PRODUCTION" and "DEPLOY storage.mjs TO
  // PRODUCTION"): the record keeps the run evidence; the planning manifest keeps what it recorded. The rows expect the
  // applied bytes and name the applied record; sharedLibraryPre restates the plan as it stood before the applies.
  const appliedRecord = JSON.parse(fs.readFileSync(path.join(ROOT, SHARED_LIBRARY_APPLIED_REL), 'utf8'));
  assert.equal(appliedRecord.workstream_id, 'desk-shared-check-library-applied');
  assert.equal(appliedRecord.deploy_authorized, false);
  assert.match(appliedRecord.authorization, /^Record only \(2026-11-12\)/);
  assert.equal(appliedRecord.live_lambda, FUNCTION_NAME);
  assert.deepEqual(Object.keys(appliedRecord.members), [ESIGN, STORAGE]);
  for (const runId of ['43137635814', '43137751086', '43137900773', '43137981548', '43138073611', '43138185294',
    '43141248239', '43141364648', '43141514427', '43141596963', '43141692961', '43141814845']) {
    assert.match(appliedRecord.notes, new RegExp(`run ${runId}`), runId);
    assert.match(PLAN.notes, new RegExp(runId), runId);
  }
  for (const text of ['"DEPLOY mortgage-desk-esign.mjs TO PRODUCTION"', '"DEPLOY storage.mjs TO PRODUCTION"', '"merge the record PRs when green"',
    '48b80b0652d82ae20b3cb4096af3bee97c641cad', 'job 130928872675', 'job 130929950852',
    '9ccfc636-a5a8-4f12-94a7-494e0ba3eee6', 'be53437a-4f32-4574-9f88-b3d2dfd79bc0', '2dbf8ae9-07a8-4e7e-8c72-e4a28b8612db', '0810fadd-1ef4-4b0f-84cb-9c57533ea727',
    'd5724faa-6d77-4032-a6b8-5bb76d2d41c5', 'h61Wj04O7/bX0pUFLdBgD6bb2u9iWygLdfBynxuQtzU=', 'UWR5ZSeBSAGV1msYNmueRZQvlt+S2n2gcJAJgC/CaYA=',
    'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/43137751086', 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/43138073611',
    'errors []', 'VERIFIED', 'ALREADY_ACCEPTED', 'index.mjs is untouched']) {
    assert.ok(appliedRecord.notes.includes(text), text);
  }
  assert.ok(PLAN.notes.includes(`Recorded in ${SHARED_LIBRARY_APPLIED_REL}. The rows expect the applied bytes and name the shared-check library applied record; their SQL 156 hold is unchanged.`));
  const before = sharedLibraryPre(structuredClone(PLAN));
  const inspect = (member) => ({ ...ENV, CHECKSOPS_PRODUCTION_DEPLOY_MODE: 'inspect', CHECKSOPS_PRODUCTION_OVERLAY_MEMBER: member });
  for (const member of [ESIGN, STORAGE]) {
    // The pre-state: the bytes the last guarded production apply of this member put live, as recorded.
    const live = JSON.parse(fs.readFileSync(path.join(ROOT, PREVIOUS[member]), 'utf8')).members[member];
    assert.equal(live.live_sha256, live.accepted_sha256, `${member}: the previous manifest is an applied record`);
    const accepted = deskOversightApplied(member);
    assert.notEqual(accepted, live.accepted_sha256, member);
    assert.deepEqual(manifest.members[member], { live_sha256: live.accepted_sha256, accepted_sha256: accepted, operation: 'replace', previous_manifest: PREVIOUS[member] }, member);
    assert.deepEqual(appliedRecord.members[member], { live_sha256: accepted, accepted_sha256: accepted, operation: 'replace', previous_manifest: SHARED_LIBRARY_REL }, member);
    assert.deepEqual(afterApply.members[member], { operation: 'replace', accepted_sha256: accepted, expected_live_sha256: accepted, sql_before: SQL156_FILE, manifest: SHARED_LIBRARY_APPLIED_REL }, member);
    assert.deepEqual(before.members[member], { operation: 'replace', accepted_sha256: accepted, expected_live_sha256: live.accepted_sha256, sql_before: SQL156_FILE, manifest: SHARED_LIBRARY_REL }, member);
    assert.ok(appliedRecord.notes.includes(`${member} REPLACE ${live.accepted_sha256.slice(0, 8)} -> ${accepted.slice(0, 8)}`), member);
    const evidence = `REPLACE ${member} ${live.accepted_sha256.slice(0, 8)} -> ${accepted.slice(0, 8)}`;
    assert.ok(manifest.notes.includes(evidence), evidence);
    assert.ok(PLAN.notes.includes(evidence), evidence);
    assert.ok(WORKFLOW.includes(`          - ${member}\n`), member);
    assert.equal(resolvePlannedMember(member, { root: ROOT, plan: PLAN }).ok, true, member);
    assert.equal(approvalPhrase(member), `DEPLOY ${member} TO PRODUCTION`);
    // Main has moved mortgage-desk-esign.mjs on (the Tenant Management desk view plan): its replays of the plans before that
    // one cannot reconcile with main's bytes any more; that plan's own test replays it from these applied bytes.
    if (DESK_OVERSIGHT.members[member]) continue;
    // Inspect: before the applies, READY on the recorded live bytes (production inspect runs 43141248239 and 43141596963,
    // replayed on the pre-apply plan); after them ALREADY_ACCEPTED on the applied bytes (re-inspect runs 43141514427 and
    // 43141814845, replayed on the plan before the Tenant Management desk view plan), and the pre-apply bytes are drift.
    const ready = await run(inspect(member), { root: ROOT, plan: before, inspectLive: liveFor(member, { sha256: live.accepted_sha256, plan: before }) });
    assert.equal(ready.state, 'READY', member);
    assert.equal(ready.mutation, false, member);
    assert.equal((await run(inspect(member), { root: ROOT, plan: afterApply, inspectLive: liveFor(member, { sha256: accepted, plan: afterApply }) })).state, 'ALREADY_ACCEPTED', member);
    for (const other of [live.accepted_sha256, 'c'.repeat(64)]) {
      await assert.rejects(
        run(inspect(member), { root: ROOT, plan: afterApply, inspectLive: liveFor(member, { sha256: other, plan: afterApply }) }),
        (error) => error.code === CODES.SOURCE_RECONCILIATION_REQUIRED,
        member,
      );
    }
    // The apply as it stood (dry: no mutation, the pre-apply plan) passed the gates from the recorded live bytes, one receipt ...
    const { deps, calls } = applyDeps(member, { sha256: live.accepted_sha256, plan: structuredClone(before) });
    const applied = await run(applyEnv(member, { CHECKSOPS_EXPECTED_LIVE_MEMBER_SHA256: live.accepted_sha256 }), deps);
    assert.equal(applied.mutation, false, member);
    assert.deepEqual(calls.receipt.owned_member_ops, { replace: [member], add: [] }, member);
    // ... and is refused before any lease or receipt had SQL 156 not been recorded live.
    const unrecorded = structuredClone(before);
    unrecorded.sql_prerequisites[SQL156_FILE] = { ...pre, verified_live: false, evidence: null };
    const held = applyDeps(member, { sha256: live.accepted_sha256, plan: unrecorded });
    await assert.rejects(
      run(applyEnv(member, { CHECKSOPS_EXPECTED_LIVE_MEMBER_SHA256: live.accepted_sha256 }), held.deps),
      (error) => error.code === CODES.PRODUCTION_APPROVAL_REQUIRED && error.details.sql_before === SQL156_FILE,
      member,
    );
    assert.equal(held.calls.lease, undefined, member);
    assert.equal(held.calls.receipt, undefined, member);
  }
  // No new module: neither imports the other (main's mortgage-desk-esign.mjs bytes are the Tenant Management plan's; see its test).
  assert.ok(!localImports(fs.readFileSync(path.join(API, ESIGN), 'utf8'), ESIGN).includes(STORAGE));
  assert.ok(!localImports(fs.readFileSync(path.join(API, STORAGE), 'utf8'), STORAGE).includes(ESIGN));
  // The bytes call SQL 156's two functions.
  assert.match(fs.readFileSync(path.join(API, ESIGN), 'utf8'), /'SELECT \* FROM public\.aws_mortgage_desk_shared_library_documents\(\$1::uuid\)'/);
  assert.match(fs.readFileSync(path.join(API, STORAGE), 'utf8'), /public\.aws_mortgage_agent_can_read_shared_library_path\(\$1::text\[\], \$2::text, \$3::uuid\)/);
});

test('Tenant Management desk view (owner 2026-11-12): mortgage-desk-esign.mjs REPLACEs its shared-check library applied bytes, held on SQL 158 (recorded live, #1816); production run 43263031311 applied it', async () => {
  const ESIGN = 'mortgage-desk-esign.mjs';
  const manifest = DESK_OVERSIGHT;
  assert.equal(manifest.workstream_id, 'desk-oversight-agent-notes');
  assert.equal(manifest.deploy_authorized, false);
  assert.match(manifest.authorization, /^Pending owner review \(2026-11-12\)/);
  assert.equal(manifest.live_lambda, FUNCTION_NAME);
  assert.deepEqual(Object.keys(manifest.members), [ESIGN]);
  for (const text of ['"start the Tenant Management API"', '"Tenant Management desk view plus \'Message agent\'"', 'desk_overview', 'desk_agents',
    'assign_agent', 'message_agent', 'agent_notes', 'SQL 158', 'No other member, no new module', 'Planning only']) {
    assert.ok(manifest.notes.includes(text), text);
  }
  // SQL 158 is recorded verified live in production (one-shot SSM 2e121d9e, record #1816) and in staging (run 43228829366).
  const pre = PLAN.sql_prerequisites[SQL158_FILE];
  assert.equal(pre.verified_live, true);
  for (const evidence of ['SSM 2e121d9e-c29a-4b16-b53f-1802b75dcafe', 'record #1816', 'ops/production-sql-158-apply.md']) {
    assert.ok(pre.evidence.includes(evidence), evidence);
  }
  const pin = JSON.parse(fs.readFileSync(path.join(ROOT, 'ops/deployment-guard/sql158-mortgage-desk-oversight-and-agent-notes-production-apply.json'), 'utf8'));
  assert.equal(pin.applied.result, 'applied');
  assert.ok(pre.evidence.includes(pin.applied.apply_ssm_command_id));
  assert.ok(pre.evidence.includes(pin.applied.one_use_id));
  assert.ok(pre.evidence.includes(`${pin.applied.receipt.before_hash.slice(0, 8)}…, after ${pin.applied.receipt.after_hash.slice(0, 8)}…`));
  const staging = JSON.parse(fs.readFileSync(path.join(ROOT, 'ops/deployment-guard/staging-sql-live.json'), 'utf8')).sql[SQL158_FILE];
  assert.equal(staging.verified_live, true);
  assert.match(staging.evidence, /run 43228829366/);
  // (The desk check and homeowner link plan, 2026-11-13, moved the row on to SQL 163; beforeCheckLink restates the plan
  // before it, with this plan's applied row.)
  const beforeCheckLink = deskCheckLinkPre(structuredClone(PLAN));
  assert.deepEqual(Object.keys(beforeCheckLink.members).filter((m) => beforeCheckLink.members[m].sql_before === SQL158_FILE), [ESIGN]);
  assert.ok(PLAN.notes.includes(`Manifest ${DESK_OVERSIGHT_REL}. Planning only.`));
  // The pre-state: the bytes the shared-check library apply put live (production run 43141364648), as recorded.
  const live = JSON.parse(fs.readFileSync(path.join(ROOT, SHARED_LIBRARY_APPLIED_REL), 'utf8')).members[ESIGN];
  assert.equal(live.live_sha256, live.accepted_sha256, 'the previous manifest is an applied record');
  const accepted = deskCheckLinkApplied(ESIGN);
  assert.notEqual(accepted, live.accepted_sha256);
  assert.deepEqual(manifest.members[ESIGN], { live_sha256: live.accepted_sha256, accepted_sha256: accepted, operation: 'replace', previous_manifest: SHARED_LIBRARY_APPLIED_REL });
  // Applied 2026-11-12 on main 9337a3228 (owner "DEPLOY mortgage-desk-esign.mjs TO PRODUCTION"): the record keeps the run
  // evidence; the planning manifest keeps what it recorded. The row expects the applied bytes and names the applied record;
  // deskOversightRecordPre restates the plan as it stood before the apply.
  const appliedRecord = JSON.parse(fs.readFileSync(path.join(ROOT, DESK_OVERSIGHT_APPLIED_REL), 'utf8'));
  assert.equal(appliedRecord.workstream_id, 'desk-oversight-agent-notes-applied');
  assert.equal(appliedRecord.deploy_authorized, false);
  assert.match(appliedRecord.authorization, /^Record only \(2026-11-12\)/);
  assert.equal(appliedRecord.live_lambda, FUNCTION_NAME);
  assert.deepEqual(appliedRecord.members, { [ESIGN]: { live_sha256: accepted, accepted_sha256: accepted, operation: 'replace', previous_manifest: DESK_OVERSIGHT_REL } });
  for (const runId of ['43243394147', '43243529690', '43243714390', '43250665667', '43250849317', '43251021646', '43262833932', '43263031311', '43263215082']) {
    assert.match(appliedRecord.notes, new RegExp(`run ${runId}`), runId);
    assert.match(PLAN.notes, new RegExp(runId), runId);
  }
  for (const text of ['"DEPLOY mortgage-desk-esign.mjs TO PRODUCTION then DEPLOY WEBSITE TO PRODUCTION"', '9337a322829d59b0a7ddb5b170ce87beaa05e54a', 'job 131339095392',
    '27206d2d-b0e4-43f8-93d6-ad0da538091c', '0b9ce779-3ebb-4428-80ac-873ea2c2274e', '33191134-ba7f-438a-954e-421918b0dae8',
    'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/43250849317', 'errors []', 'VERIFIED', 'ALREADY_ACCEPTED', 'index.mjs is untouched',
    'reached staging only and never production', 'Not verified by these runs: the Mortgage Ops accrual']) {
    assert.ok(appliedRecord.notes.includes(text), text);
  }
  assert.ok(PLAN.notes.includes(`Recorded in ${DESK_OVERSIGHT_APPLIED_REL}. The row expects the applied bytes and names the Tenant Management desk view applied record; its SQL 158 hold is unchanged.`));
  assert.deepEqual(beforeCheckLink.members[ESIGN], { operation: 'replace', accepted_sha256: accepted, expected_live_sha256: accepted, sql_before: SQL158_FILE, manifest: DESK_OVERSIGHT_APPLIED_REL });
  const preApply = deskOversightRecordPre(deskCheckLinkPre(structuredClone(PLAN)));
  assert.deepEqual(preApply.members[ESIGN], { operation: 'replace', accepted_sha256: accepted, expected_live_sha256: live.accepted_sha256, sql_before: SQL158_FILE, manifest: DESK_OVERSIGHT_REL });
  const evidence = `REPLACE ${ESIGN} ${live.accepted_sha256.slice(0, 8)} -> ${accepted.slice(0, 8)}`;
  assert.ok(manifest.notes.includes(evidence), evidence);
  assert.ok(PLAN.notes.includes(evidence), evidence);
  assert.ok(WORKFLOW.includes(`          - ${ESIGN}\n`));
  assert.equal(resolvePlannedMember(ESIGN, { root: ROOT, plan: PLAN }).ok, true);
  assert.equal(approvalPhrase(ESIGN), `DEPLOY ${ESIGN} TO PRODUCTION`);
  // Main has moved mortgage-desk-esign.mjs on (the desk check and homeowner link plan, 2026-11-13): the guard replays below
  // compare main's bytes with this plan's accepted bytes and cannot reconcile any more; that plan's own test replays the
  // member from these applied bytes. The recorded evidence above stays checked.
  if (DESK_CHECK_LINK.members[ESIGN]) return;
  // Inspect: before the apply READY on the recorded live bytes (production inspect run 43262833932, replayed on the
  // pre-apply plan); now ALREADY_ACCEPTED on main's (re-inspect run 43263215082), and the pre-apply bytes are drift.
  const inspect = { ...ENV, CHECKSOPS_PRODUCTION_DEPLOY_MODE: 'inspect', CHECKSOPS_PRODUCTION_OVERLAY_MEMBER: ESIGN };
  const ready = await run(inspect, { root: ROOT, plan: preApply, inspectLive: liveFor(ESIGN, { sha256: live.accepted_sha256, plan: preApply }) });
  assert.equal(ready.state, 'READY');
  assert.equal(ready.mutation, false);
  assert.equal((await run(inspect, { root: ROOT, plan: beforeCheckLink, inspectLive: liveFor(ESIGN, { sha256: accepted, plan: beforeCheckLink }) })).state, 'ALREADY_ACCEPTED');
  for (const other of [live.accepted_sha256, SHARED_LIBRARY.members[ESIGN].live_sha256, 'c'.repeat(64)]) {
    await assert.rejects(
      run(inspect, { root: ROOT, plan: beforeCheckLink, inspectLive: liveFor(ESIGN, { sha256: other, plan: beforeCheckLink }) }),
      (error) => error.code === CODES.SOURCE_RECONCILIATION_REQUIRED,
      other,
    );
  }
  // The apply as it stood (dry: no mutation, the pre-apply plan) passed the gates from the recorded live bytes, one receipt ...
  const { deps, calls } = applyDeps(ESIGN, { sha256: live.accepted_sha256, plan: structuredClone(preApply) });
  const applied = await run(applyEnv(ESIGN, { CHECKSOPS_EXPECTED_LIVE_MEMBER_SHA256: live.accepted_sha256 }), deps);
  assert.equal(applied.mutation, false);
  assert.deepEqual(calls.receipt.owned_member_ops, { replace: [ESIGN], add: [] });
  // ... and is refused before any lease or receipt had SQL 158 not been recorded live.
  const unrecorded = structuredClone(preApply);
  unrecorded.sql_prerequisites[SQL158_FILE] = { ...pre, verified_live: false, evidence: null };
  const held = applyDeps(ESIGN, { sha256: live.accepted_sha256, plan: unrecorded });
  await assert.rejects(
    run(applyEnv(ESIGN, { CHECKSOPS_EXPECTED_LIVE_MEMBER_SHA256: live.accepted_sha256 }), held.deps),
    (error) => error.code === CODES.PRODUCTION_APPROVAL_REQUIRED && error.details.sql_before === SQL158_FILE,
  );
  assert.equal(held.calls.lease, undefined);
  assert.equal(held.calls.receipt, undefined);
  // No new module: the only imports the applied bytes lacked are email-layout.mjs, which esign.mjs (live) already imports,
  // and mortgage-ops-usage.mjs (the assign's accrual, "go with the accrual fix"), which workflow-rpc.mjs's accept already
  // imports for the same accrual.
  const before = new Set(JSON.parse(fs.readFileSync(path.join(ROOT, 'aws/tests/fixtures/production-mortgage-desk-esign-manifest-2026-10-28.json'), 'utf8')).members[ESIGN].required_imports);
  const now = localImports(fs.readFileSync(path.join(API, ESIGN), 'utf8'), ESIGN);
  assert.deepEqual(now.filter((name) => !before.has(name)).sort(), ['email-layout.mjs', 'mortgage-ops-usage.mjs']);
  assert.ok(localImports(fs.readFileSync(path.join(API, 'esign.mjs'), 'utf8'), 'esign.mjs').includes('email-layout.mjs'));
  assert.ok(localImports(fs.readFileSync(path.join(API, 'workflow-rpc.mjs'), 'utf8'), 'workflow-rpc.mjs').includes('mortgage-ops-usage.mjs'));
  assert.ok(manifest.notes.includes('"go with the accrual fix"'));
  assert.ok(PLAN.notes.includes(`Tenant Management assign accrual fix (owner 2026-11-12, "go with the accrual fix"): ${evidence}`));
  // The bytes call SQL 158's six functions.
  const text = fs.readFileSync(path.join(API, ESIGN), 'utf8');
  for (const fn of ['aws_mortgage_desk_overview\\(\\$1::uuid, \\$2::text, \\$3::integer, \\$4::integer\\)', 'aws_mortgage_desk_assignable_agents\\(\\)',
    'aws_mortgage_desk_assign_agent\\(\\$1::uuid, \\$2::uuid\\)', 'aws_mortgage_desk_add_agent_note\\(\\$1::uuid, \\$2::text\\)',
    'aws_mortgage_desk_record_agent_note_email\\(\\$1::uuid, \\$2::text\\)', 'aws_mortgage_desk_agent_notes\\(\\$1::uuid\\)']) {
    assert.match(text, new RegExp(`public\\.${fn}`), fn);
  }
});

test('Mortgage Desk agent check, contact log and homeowner link (owner 2026-11-13): mortgage-desk-esign.mjs REPLACEs its Tenant Management desk view applied bytes, held on SQL 163 (recorded live, #1861); production run 43432666872 applied it', async () => {
  const ESIGN = 'mortgage-desk-esign.mjs';
  const manifest = DESK_CHECK_LINK;
  assert.equal(manifest.workstream_id, 'desk-check-timeline-link');
  assert.equal(manifest.deploy_authorized, false);
  assert.match(manifest.authorization, /^Pending owner review \(2026-11-13\)/);
  assert.equal(manifest.live_lambda, FUNCTION_NAME);
  assert.deepEqual(Object.keys(manifest.members), [ESIGN]);
  for (const text of ['"Start the desk API and website PRs"', '"Yes but make sure the check images have void on it"', '"They can send the link whenever"',
    'homeowner_timeline', 'send_tracking_link', '60 seconds', 'VOID', 'SQL 163', 'No other member, no new module', 'Planning only']) {
    assert.ok(manifest.notes.includes(text), text);
  }
  // SQL 163 is recorded verified live in production (one-shot SSM 7ac690d7, record #1861) and in staging (run 43361518188).
  const pre = PLAN.sql_prerequisites[SQL163_FILE];
  assert.equal(pre.verified_live, true);
  for (const evidence of ['SSM 7ac690d7-02c5-4d2b-8615-4fb60ae9fea8', 'run ff02a75e-8eb6-4dbb-8135-eca122148c01',
    'one_use_id sql163-prod-3abeb1bd-42b2-4f37-827e-c692bf050c59', 'before 23d41c10…, after ef536373…', 'record #1861', 'ops/production-sql-163-apply.md']) {
    assert.ok(pre.evidence.includes(evidence), evidence);
  }
  const staging = JSON.parse(fs.readFileSync(path.join(ROOT, 'ops/deployment-guard/staging-sql-live.json'), 'utf8')).sql[SQL163_FILE];
  assert.equal(staging.verified_live, true);
  assert.match(staging.evidence, /run 43361518188/);
  assert.deepEqual(Object.keys(PLAN.members).filter((m) => PLAN.members[m].sql_before === SQL163_FILE), [ESIGN]);
  assert.ok(PLAN.notes.includes(`Manifest ${DESK_CHECK_LINK_REL}. Planning only.`));
  // The pre-state: the bytes the Tenant Management desk view apply put live (production run 43263031311), as recorded;
  // production rebuild inspect run 43371290665 read production equal to main except providers/parity/sweep-read.mjs.
  const live = JSON.parse(fs.readFileSync(path.join(ROOT, DESK_OVERSIGHT_APPLIED_REL), 'utf8')).members[ESIGN];
  assert.equal(live.live_sha256, live.accepted_sha256, 'the previous manifest is an applied record');
  const accepted = sha(`aws/functions/api/${ESIGN}`);
  assert.notEqual(accepted, live.accepted_sha256);
  assert.deepEqual(manifest.members[ESIGN], { live_sha256: live.accepted_sha256, accepted_sha256: accepted, operation: 'replace', previous_manifest: DESK_OVERSIGHT_APPLIED_REL });
  // Applied 2026-11-13 on main f06f59f7e (owner "DEPLOY mortgage-desk-esign.mjs TO PRODUCTION"): the row expects the applied
  // bytes and names the applied record; the planning manifest keeps what it recorded. deskCheckLinkRecordPre restates the plan
  // as it stood before the apply.
  const appliedRecord = JSON.parse(fs.readFileSync(path.join(ROOT, DESK_CHECK_LINK_APPLIED_REL), 'utf8'));
  assert.equal(appliedRecord.workstream_id, 'desk-check-timeline-link-applied');
  assert.equal(appliedRecord.deploy_authorized, false);
  assert.match(appliedRecord.authorization, /^Record only \(2026-11-13\)/);
  assert.equal(appliedRecord.live_lambda, FUNCTION_NAME);
  assert.deepEqual(appliedRecord.members, { [ESIGN]: { live_sha256: accepted, accepted_sha256: accepted, operation: 'replace', previous_manifest: DESK_CHECK_LINK_REL } });
  for (const runId of ['43432378966', '43432513146', '43432362704', '43432666872']) {
    assert.match(appliedRecord.notes, new RegExp(`run ${runId}`), runId);
    assert.match(PLAN.notes, new RegExp(runId), runId);
  }
  for (const text of ['"DEPLOY mortgage-desk-esign.mjs TO PRODUCTION"', 'f06f59f7ef80dd6e361d343e4873f5678af1a0c4', 'job 131909811211',
    '429a3086-859f-4da3-a486-ef589d1ebadf', '654bf538-6605-4ad0-89e8-3b3b6945dfab', '8e6bb1be-7e8b-4234-a7ef-458e2acd0371',
    'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/43432513146', 'errors []', 'VERIFIED', 'index.mjs is untouched',
    'Not verified by this record']) {
    assert.ok(appliedRecord.notes.includes(text), text);
  }
  assert.ok(PLAN.notes.includes(`Recorded in ${DESK_CHECK_LINK_APPLIED_REL}. The row expects the applied bytes and names the Mortgage Desk agent check/timeline/homeowner-link applied record; its SQL 163 hold is unchanged.`));
  assert.deepEqual(PLAN.members[ESIGN], { operation: 'replace', accepted_sha256: accepted, expected_live_sha256: accepted, sql_before: SQL163_FILE, manifest: DESK_CHECK_LINK_APPLIED_REL });
  const preApply = deskCheckLinkRecordPre(structuredClone(PLAN));
  assert.deepEqual(preApply.members[ESIGN], { operation: 'replace', accepted_sha256: accepted, expected_live_sha256: live.accepted_sha256, sql_before: SQL163_FILE, manifest: DESK_CHECK_LINK_REL });
  assert.equal(deskCheckLinkPre(structuredClone(PLAN)).members[ESIGN].manifest, DESK_OVERSIGHT_APPLIED_REL);
  const evidence = `REPLACE ${ESIGN} ${live.accepted_sha256.slice(0, 8)} -> ${accepted.slice(0, 8)}`;
  assert.ok(manifest.notes.includes(evidence), evidence);
  assert.ok(PLAN.notes.includes(evidence), evidence);
  assert.ok(WORKFLOW.includes(`          - ${ESIGN}\n`));
  assert.equal(resolvePlannedMember(ESIGN, { root: ROOT, plan: PLAN }).ok, true);
  assert.equal(approvalPhrase(ESIGN), `DEPLOY ${ESIGN} TO PRODUCTION`);
  // Inspect: before the apply READY on the recorded live bytes (production inspect run 43432362704, replayed on the pre-apply
  // plan); now ALREADY_ACCEPTED on main's, and the pre-apply bytes are drift.
  const inspect = { ...ENV, CHECKSOPS_PRODUCTION_DEPLOY_MODE: 'inspect', CHECKSOPS_PRODUCTION_OVERLAY_MEMBER: ESIGN };
  const ready = await run(inspect, { root: ROOT, plan: preApply, inspectLive: liveFor(ESIGN, { sha256: live.accepted_sha256, plan: preApply }) });
  assert.equal(ready.state, 'READY');
  assert.equal(ready.mutation, false);
  assert.equal((await run(inspect, { root: ROOT, inspectLive: liveFor(ESIGN, { sha256: accepted }) })).state, 'ALREADY_ACCEPTED');
  for (const other of [live.accepted_sha256, DESK_OVERSIGHT.members[ESIGN].live_sha256, 'c'.repeat(64)]) {
    await assert.rejects(
      run(inspect, { root: ROOT, inspectLive: liveFor(ESIGN, { sha256: other }) }),
      (error) => error.code === CODES.SOURCE_RECONCILIATION_REQUIRED,
      other,
    );
  }
  // The apply as it stood (dry: no mutation, the pre-apply plan) passed the gates from the recorded live bytes, one receipt ...
  const { deps, calls } = applyDeps(ESIGN, { sha256: live.accepted_sha256, plan: structuredClone(preApply) });
  const applied = await run(applyEnv(ESIGN, { CHECKSOPS_EXPECTED_LIVE_MEMBER_SHA256: live.accepted_sha256 }), deps);
  assert.equal(applied.mutation, false);
  assert.deepEqual(calls.receipt.owned_member_ops, { replace: [ESIGN], add: [] });
  // ... and is refused before any lease or receipt had SQL 163 not been recorded live.
  const unrecorded = structuredClone(preApply);
  unrecorded.sql_prerequisites[SQL163_FILE] = { ...pre, verified_live: false, evidence: null };
  const held = applyDeps(ESIGN, { sha256: live.accepted_sha256, plan: unrecorded });
  await assert.rejects(
    run(applyEnv(ESIGN, { CHECKSOPS_EXPECTED_LIVE_MEMBER_SHA256: live.accepted_sha256 }), held.deps),
    (error) => error.code === CODES.PRODUCTION_APPROVAL_REQUIRED && error.details.sql_before === SQL163_FILE,
  );
  assert.equal(held.calls.lease, undefined);
  assert.equal(held.calls.receipt, undefined);
  // No new module: the only imports the applied bytes lacked are email-templates.mjs and homeowner.mjs, existing modules the
  // live function already carries (production equal to main except sweep-read.mjs, run 43371290665).
  const appliedImports = new Set([
    ...JSON.parse(fs.readFileSync(path.join(ROOT, 'aws/tests/fixtures/production-mortgage-desk-esign-manifest-2026-10-28.json'), 'utf8')).members[ESIGN].required_imports,
    'email-layout.mjs', 'mortgage-ops-usage.mjs',
  ]);
  const now = localImports(fs.readFileSync(path.join(API, ESIGN), 'utf8'), ESIGN);
  assert.deepEqual(now.filter((name) => !appliedImports.has(name)).sort(), ['email-templates.mjs', 'homeowner.mjs']);
  for (const name of ['email-templates.mjs', 'homeowner.mjs']) assert.ok(fs.existsSync(path.join(API, name)), name);
  // The bytes call SQL 163's three functions.
  const text = fs.readFileSync(path.join(API, ESIGN), 'utf8');
  for (const fn of ['aws_mortgage_desk_request_check\\(\\$1::uuid\\)', 'aws_mortgage_desk_homeowner_timeline\\(\\$1::uuid\\)',
    'aws_mortgage_desk_homeowner_link\\(\\$1::uuid, \\$2::text\\)']) {
    assert.match(text, new RegExp(`public\\.${fn}`), fn);
  }
});

test('Transfer to bank (owner 2026-11-13): ADD wallet-withdraw-limits.mjs, fed-holidays.mjs and moov-wallet-withdraw.mjs, REPLACE app-services.mjs, providers/catalog.mjs, providers/moov-status-catch-up.mjs and providers.mjs from their recorded live bytes; planning only, intended for the full-package rebuild', async () => {
  const LIMITS = 'wallet-withdraw-limits.mjs';
  const HOLIDAYS = 'fed-holidays.mjs';
  const WITHDRAW = 'providers/production/moov-wallet-withdraw.mjs';
  const ROUTER = 'app-services.mjs';
  const CATALOG = 'providers/catalog.mjs';
  const CATCH_UP = 'providers/moov-status-catch-up.mjs';
  const PROVIDERS = 'providers.mjs';
  const ADDS = [LIMITS, HOLIDAYS, WITHDRAW];
  const REPLACES = [ROUTER, CATALOG, CATCH_UP, PROVIDERS];
  assert.deepEqual([...T2B_ADDS], ADDS);
  assert.equal(T2B.workstream_id, 'wallet-transfer-to-bank');
  assert.equal(T2B.deploy_authorized, false);
  assert.match(T2B.authorization, /^Pending owner review \(2026-11-13\)\. Planning only/);
  assert.equal(T2B.live_lambda, FUNCTION_NAME);
  assert.deepEqual(Object.keys(T2B.members), [...ADDS, ...REPLACES]);
  for (const text of ['Start the transfer to bank API', 'no fee', 'default_bank_required', '16:45 ET', 'same wallet.fund two-factor',
    'record #1875', 'no sql_before', 'full-package API rebuild', 'SHOW_WALLET_WITHDRAW = false', 'index.mjs is untouched', 'Planning only']) {
    assert.ok(T2B.notes.includes(text), text);
  }
  assert.ok(PLAN.notes.includes(`Transfer to bank (2026-11-13, planning only, intended for the guarded full-package API rebuild)`));
  assert.ok(PLAN.notes.includes(T2B_REL));
  // The ADDs: main's bytes, absent live, their imports exactly what the bytes import.
  // (The settlement bank plan, 2026-11-15, planning only, has since moved moov-wallet-withdraw.mjs on to a REPLACE that also
  // imports sweep-read.mjs: its row is read as it stood before that plan, and its ADD bytes as settlementApplied.)
  const PLAN_PRE_SETTLEMENT = settlementPre(structuredClone(PLAN));
  for (const name of ADDS) {
    const imports = localImports(fs.readFileSync(path.join(API, name), 'utf8'), name)
      .filter((dep) => !(SETTLEMENT_ADDED_IMPORTS[name] || []).includes(dep));
    assert.deepEqual({ ...T2B.members[name], required_imports: [...T2B.members[name].required_imports].sort() },
      { live_sha256: null, accepted_sha256: settlementApplied(name), operation: 'add', required_imports: [...imports].sort() }, name);
    assert.deepEqual(PLAN_PRE_SETTLEMENT.members[name], { operation: 'add', accepted_sha256: settlementApplied(name), expected_live_sha256: null, sql_before: null, manifest: T2B_REL }, name);
    for (const dep of imports) assert.ok(fs.existsSync(path.join(API, dep)), `${name} imports ${dep}`);
  }
  assert.deepEqual(T2B.members[HOLIDAYS].required_imports, []);
  // The REPLACEs: each from the bytes its row recorded live (its applied record, named as previous_manifest), to main's.
  for (const name of REPLACES) {
    const entry = T2B.members[name];
    const before = PLAN_PRE_T2B.members[name];
    assert.equal(before.expected_live_sha256, before.accepted_sha256, name);
    // (app-services.mjs: the ACH authorization route plan (2026-11-19, planning only) has since moved main and the row on from
    // these accepted bytes; main's bytes are read as achApplied and the row as it stood before that plan.)
    assert.deepEqual(entry, { live_sha256: before.accepted_sha256, accepted_sha256: achApplied(name), operation: 'replace', previous_manifest: before.manifest }, name);
    const previous = JSON.parse(fs.readFileSync(path.join(ROOT, entry.previous_manifest), 'utf8')).members[name];
    assert.deepEqual([previous.live_sha256, previous.accepted_sha256], [entry.live_sha256, entry.live_sha256], name);
    assert.deepEqual(PLAN_PRE_ACH.members[name], { ...before, accepted_sha256: entry.accepted_sha256, expected_live_sha256: entry.live_sha256, manifest: T2B_REL }, name);
    assert.notEqual(entry.accepted_sha256, entry.live_sha256, name);
    const evidence = `${name} ${entry.live_sha256.slice(0, 8)} -> ${entry.accepted_sha256.slice(0, 8)}`;
    assert.ok(T2B.notes.includes(evidence), evidence);
  }
  // Holds: SQL 164 is live in both environments and is not a prerequisite row; the REPLACE rows keep the holds they had.
  assert.equal(PLAN.sql_prerequisites['aws/workflows/sql/164_wallet_withdrawal_leg_and_limits.sql'], undefined);
  for (const name of REPLACES) assert.equal(PLAN.members[name].sql_before, PLAN_PRE_T2B.members[name].sql_before, name);
  // Order: each ADD before every member that imports it; providers.mjs stays last, after the funding and send modules.
  const at = (name) => PLAN.order.indexOf(name);
  assert.ok(localImports(fs.readFileSync(path.join(API, ROUTER), 'utf8'), ROUTER).includes(LIMITS));
  assert.ok(localImports(fs.readFileSync(path.join(API, WITHDRAW), 'utf8'), WITHDRAW).includes(HOLIDAYS));
  assert.ok(localImports(fs.readFileSync(path.join(API, WITHDRAW), 'utf8'), WITHDRAW).includes('providers/production/moov-wallet-fund.mjs'));
  assert.match(fs.readFileSync(path.join(API, PROVIDERS), 'utf8'), /await import\('\.\/providers\/production\/moov-wallet-withdraw\.mjs'\)/);
  assert.ok(at(LIMITS) < at(ROUTER));
  assert.deepEqual(PLAN.order.slice(-5), ['providers/production/moov-wallet-fund.mjs', 'providers/production/moov-send.mjs', HOLIDAYS, WITHDRAW, PROVIDERS]);
  // (Read as it stood before the ACH authorization route plan (2026-11-19, planning only), which adds ach-authorization.mjs.)
  assert.deepEqual(PLAN_PRE_ACH.order.filter((name) => !ADDS.includes(name)), PLAN_PRE_T2B.order);
  assert.ok(WORKFLOW.includes(`          - documents.mjs\n          - ${LIMITS}\n          - tax-secrets.mjs\n`));
  assert.ok(WORKFLOW.includes(`          - providers/production/moov-send.mjs\n          - ${HOLIDAYS}\n          - ${WITHDRAW}\n          - ${PROVIDERS}\n`));
  for (const name of [...ADDS, ...REPLACES]) {
    assert.equal(resolvePlannedMember(name, { root: ROOT, plan: PLAN }).ok, true, name);
    assert.equal(approvalPhrase(name), `DEPLOY ${name} TO PRODUCTION`);
  }
  // Inspect: each ADD READY while absent and ALREADY_ACCEPTED at main's bytes; each REPLACE READY on its recorded live bytes,
  // ALREADY_ACCEPTED on main's (as after a verified full-package rebuild), anything else a reconciliation stop.
  const inspect = (member) => ({ ...ENV, CHECKSOPS_PRODUCTION_DEPLOY_MODE: 'inspect', CHECKSOPS_PRODUCTION_OVERLAY_MEMBER: member });
  // (Replayed with main's bytes, as other replays are: moov-wallet-withdraw.mjs on its ADD row, accepting main's bytes.)
  const addReplay = structuredClone(PLAN_PRE_SETTLEMENT);
  for (const name of ADDS) addReplay.members[name].accepted_sha256 = sha(`aws/functions/api/${name}`);
  for (const name of ADDS) {
    assert.equal((await run(inspect(name), { root: ROOT, plan: addReplay, inspectLive: liveFor(name, { plan: addReplay }) })).state, 'READY', name);
    assert.equal((await run(inspect(name), { root: ROOT, plan: addReplay, inspectLive: liveFor(name, { sha256: addReplay.members[name].accepted_sha256, plan: addReplay }) })).state, 'ALREADY_ACCEPTED', name);
  }
  for (const name of REPLACES) {
    // (app-services.mjs: replayed on the plan as it stood before the ACH authorization route plan (2026-11-19, planning only),
    // with main's bytes as the accepted bytes; the transfer to bank accepted bytes are that plan's READY pre-state, its own test.)
    // (providers/catalog.mjs: likewise replayed on the plan as it stood before the SQL 177 bank numbers API plan, 2026-12-04,
    // planning only, which starts from the transfer to bank accepted bytes.)
    const plan = ACH.members[name] ? PLAN_PRE_ACH_REPLAY : SQL177_API.members[name] ? PLAN_PRE_SQL177_REPLAY : PLAN;
    const accepted = ACH.members[name] || SQL177_API.members[name] ? sha(`aws/functions/api/${name}`) : T2B.members[name].accepted_sha256;
    const ready = await run(inspect(name), { root: ROOT, plan, inspectLive: liveFor(name, { sha256: T2B.members[name].live_sha256, plan }) });
    assert.equal(ready.state, 'READY', name);
    assert.equal(ready.mutation, false, name);
    assert.equal((await run(inspect(name), { root: ROOT, plan, inspectLive: liveFor(name, { sha256: accepted, plan }) })).state, 'ALREADY_ACCEPTED', name);
    await assert.rejects(
      run(inspect(name), { root: ROOT, plan, inspectLive: liveFor(name, { sha256: 'c'.repeat(64), plan }) }),
      (error) => error.code === CODES.SOURCE_RECONCILIATION_REQUIRED,
      name,
    );
  }
  // Apply (dry): the router and providers.mjs are refused while the module they import is not live.
  // (On the committed plan: the shared replay helpers start app-services.mjs from older recorded bytes.)
  // (app-services.mjs replayed on the plan as it stood before the ACH authorization route plan, 2026-11-19, planning only.)
  const routerPlan = structuredClone(PLAN_PRE_ACH_REPLAY);
  await assert.rejects(
    run(applyEnv(ROUTER, { CHECKSOPS_EXPECTED_LIVE_MEMBER_SHA256: T2B.members[ROUTER].live_sha256 }), { ...applyDeps(ROUTER, { sha256: T2B.members[ROUTER].live_sha256, pending: [LIMITS], plan: routerPlan }).deps, plan: routerPlan }),
    (error) => error.code === CODES.DEPLOYMENT_COLLISION,
  );
  // Once every ADD is live, each REPLACE passes the gates from its recorded live bytes (dry: no mutation), one receipt each.
  for (const name of [ROUTER, CATALOG, CATCH_UP]) {
    // (app-services.mjs: as it stood before the ACH authorization route plan, 2026-11-19, planning only; providers/catalog.mjs:
    // as it stood before the SQL 177 bank numbers API plan, 2026-12-04, planning only.)
    const plan = structuredClone(ACH.members[name] ? PLAN_PRE_ACH_REPLAY : SQL177_API.members[name] ? PLAN_PRE_SQL177_REPLAY : PLAN);
    const { deps, calls } = applyDeps(name, { sha256: T2B.members[name].live_sha256, plan });
    const result = await run(applyEnv(name, { CHECKSOPS_EXPECTED_LIVE_MEMBER_SHA256: T2B.members[name].live_sha256 }), { ...deps, plan });
    assert.equal(result.mutation, false, name);
    assert.deepEqual(calls.receipt.owned_member_ops, { replace: [name], add: [] }, name);
  }
  // (The settlement bank row, applied 2026-11-15 and recorded, reads as it stood before that record: settlementRecordPre.)
  const providersPlan = settlementRecordPre(structuredClone(PLAN_SQL98_LIVE));
  providersPlan.members[PROVIDERS].expected_live_sha256 = T2B.members[PROVIDERS].live_sha256;
  await assert.rejects(
    run(applyEnv(PROVIDERS, { CHECKSOPS_EXPECTED_LIVE_MEMBER_SHA256: T2B.members[PROVIDERS].live_sha256 }), { ...applyDeps(PROVIDERS, { sha256: T2B.members[PROVIDERS].live_sha256, pending: [WITHDRAW], plan: providersPlan }).deps, plan: providersPlan }),
    (error) => error.code === CODES.DEPLOYMENT_COLLISION,
  );
  // The handler never reads a destination from the browser and never emails; no index.mjs change.
  // (Since the settlement bank plan, 2026-11-15, the browser may name one of the tenant's own bank rows by body.bank_id,
  // checked against the rows of the tenant from the verified identity; no other destination field is read.)
  const withdraw = fs.readFileSync(path.join(API, WITHDRAW), 'utf8');
  assert.doesNotMatch(withdraw, /body\.(destination|payment_method)|body\.bank(?!_id\b)/);
  assert.doesNotMatch(withdraw, /email-templates|sendEmail|resend|client-ses/i);
  assert.ok(PLAN.do_not_overlay.includes('index.mjs'));
  assert.ok(!fs.readFileSync(path.join(API, 'index.mjs'), 'utf8').includes('moov-wallet-withdraw'));
});

test('Vendor payments API (owner 2026-11-13): moov-send.mjs, workflow-rpc.mjs and tenant-billing-handlers.mjs REPLACE their applied bytes, held on SQL 165 / SQL 165 / SQL 154 (SQL 141 and SQL 165 recorded live); production runs 43548581455, 43548654658 and 43548826506 applied them', async () => {
  const SEND = 'providers/production/moov-send.mjs';
  const RPC = 'workflow-rpc.mjs';
  const HANDLERS = 'tenant-billing-handlers.mjs';
  const SQL141 = 'aws/workflows/sql/141_permanent_vendor_payees.sql';
  const SQL165 = 'aws/workflows/sql/165_vendor_payee_lookup_and_payroll_vendor.sql';
  const REPLACES = [SEND, RPC, HANDLERS];
  assert.equal(VENDOR_API.workstream_id, 'vendor-payments-api');
  assert.equal(VENDOR_API.deploy_authorized, false);
  assert.match(VENDOR_API.authorization, /^Pending owner review \(2026-11-13\)\. Planning only/);
  assert.equal(VENDOR_API.live_lambda, FUNCTION_NAME);
  assert.deepEqual(Object.keys(VENDOR_API.members), REPLACES);
  for (const text of ['Start the vendor payments API and screens', 'wallet only', 'vendor_setup_required', 'never the vendor\'s bank',
    'records #1884, #1889', 'No member is added', 'index.mjs is untouched', 'Planning only']) {
    assert.ok(VENDOR_API.notes.includes(text), text);
  }
  assert.ok(PLAN.notes.includes('Vendor payments API (2026-11-13, owner "Start the vendor payments API and screens"; planning only, nothing deployed)'));
  assert.ok(PLAN.notes.includes(`Manifest ${VENDOR_API_REL}. Planning only.`));
  // Each REPLACE: from the bytes its row recorded live (its applied record, named as previous_manifest), to main's.
  // tenant-billing-handlers.mjs keeps its SQL 154 hold: its vendor actions use SQL 141, recorded live below and SQL 165's
  // predecessor (one hold per row).
  assert.deepEqual(VENDOR_API_HOLDS, { [SEND]: SQL165, [RPC]: SQL165, [HANDLERS]: SQL154_FILE });
  assert.equal(VENDOR_API_PREVIOUS_HOLDS[HANDLERS], SQL154_FILE);
  // Applied 2026-11-14 on main 394e0349e in plan order (owner "DEPLOY workflow-rpc.mjs TO PRODUCTION", "DEPLOY
  // tenant-billing-handlers.mjs TO PRODUCTION", "DEPLOY providers/production/moov-send.mjs TO PRODUCTION"): the applied record
  // chains each member to the planning manifest; each row expects main's bytes and names it. vendorApiRecordPre restates the
  // plan as it stood before the applies.
  const record = JSON.parse(fs.readFileSync(path.join(ROOT, VENDOR_API_APPLIED_REL), 'utf8'));
  assert.equal(record.workstream_id, 'vendor-payments-api-applied');
  assert.equal(record.deploy_authorized, false);
  assert.match(record.authorization, /^Record only \(2026-11-14\)/);
  assert.equal(record.live_lambda, FUNCTION_NAME);
  assert.deepEqual(Object.keys(record.members), REPLACES);
  for (const runId of ['43521590146', '43521668097', '43521749825', '43521846730', '43521960307', '43522106984', '43522229211',
    '43522341451', '43522419343', '43548270279', '43548343637', '43548416240', '43548510308', '43548581455', '43548654658',
    '43548755291', '43548826506']) {
    assert.match(record.notes, new RegExp(`\\b${runId}\\b`), runId);
    assert.match(PLAN.notes, new RegExp(runId), runId);
  }
  for (const text of ['394e0349e6dbf4c94297583369bfd6afb7fefc59', '"DEPLOY workflow-rpc.mjs TO PRODUCTION"',
    '"DEPLOY tenant-billing-handlers.mjs TO PRODUCTION"', '"DEPLOY providers/production/moov-send.mjs TO PRODUCTION"',
    'DEPLOYMENT_COLLISION', 'earlier members are not yet the accepted bytes', 'job 132305528494', 'job 132305756425', 'job 132306303035',
    '07adfbcb-361a-4c7c-b5d2-65885ff9e66c', '9f3f8bb7-c4e3-4a81-9afa-4bd9efb45f68', 'ad27bc27-9305-4029-bb0e-b11f05963f4c',
    '429f587c-e750-49b8-8195-86f00004a0cf', 'VERIFIED', 'errors []', 'index.mjs is untouched', 'Not verified by this record']) {
    assert.ok(record.notes.includes(text), text);
  }
  assert.ok(PLAN.notes.includes(`Recorded in ${VENDOR_API_APPLIED_REL}. The three rows expect the applied bytes and name the vendor payments API applied record; their holds (SQL 165, SQL 165, SQL 154) are unchanged.`));
  // (Read with the Claim Ledger relink plan, which came later and moved workflow-rpc.mjs on from the applied bytes, undone:
  // relinkPre, relinkApplied; its own test is at the end.)
  // (And with the tenant company type API field plan, 2026-12-02, planning only, which moved tenant-billing-handlers.mjs on
  // from the applied bytes, undone first: companyTypeApiPre; those applied bytes, VENDOR_API_HANDLERS_APPLIED_BYTES, stand for
  // main's there. Its own test is at the end.)
  // (Applied 2026-12-02, production run 46922051673: the applied record is read back to the plan it applied.)
  const companyTypeMovedOn = COMPANY_TYPE_API_RELS.includes(PLAN.members[HANDLERS].manifest);
  assert.equal(VENDOR_API_HANDLERS_APPLIED_BYTES, record.members[HANDLERS].accepted_sha256);
  const acceptedThen = (name) => (companyTypeMovedOn && COMPANY_TYPE_API.members[name] ? COMPANY_TYPE_API.members[name].live_sha256 : relinkApplied(name));
  const planNow = relinkPre(companyTypeApiPre(structuredClone(PLAN)));
  const preApply = vendorApiRecordPre(relinkPre(companyTypeApiPre(structuredClone(PLAN))));
  for (const name of REPLACES) {
    const entry = VENDOR_API.members[name];
    const before = PLAN_PRE_VENDOR_API.members[name];
    assert.deepEqual(record.members[name], { live_sha256: entry.accepted_sha256, accepted_sha256: entry.accepted_sha256, operation: 'replace', previous_manifest: VENDOR_API_REL }, name);
    assert.equal(before.expected_live_sha256, before.accepted_sha256, name);
    assert.deepEqual(entry, { live_sha256: before.accepted_sha256, accepted_sha256: acceptedThen(name), operation: 'replace', previous_manifest: before.manifest }, name);
    const previous = JSON.parse(fs.readFileSync(path.join(ROOT, entry.previous_manifest), 'utf8')).members[name];
    assert.deepEqual([previous.live_sha256, previous.accepted_sha256], [entry.live_sha256, entry.live_sha256], `${name}: the previous manifest is an applied record`);
    assert.deepEqual(planNow.members[name], {
      operation: 'replace', accepted_sha256: entry.accepted_sha256, expected_live_sha256: entry.accepted_sha256, sql_before: VENDOR_API_HOLDS[name], manifest: VENDOR_API_APPLIED_REL,
    }, name);
    assert.deepEqual(preApply.members[name], {
      operation: 'replace', accepted_sha256: entry.accepted_sha256, expected_live_sha256: entry.live_sha256, sql_before: VENDOR_API_HOLDS[name], manifest: VENDOR_API_REL,
    }, name);
    assert.notEqual(entry.accepted_sha256, entry.live_sha256, name);
    const evidence = `${name} ${entry.live_sha256.slice(0, 8)} -> ${entry.accepted_sha256.slice(0, 8)}`;
    assert.ok(VENDOR_API.notes.includes(evidence), evidence);
    assert.ok(PLAN.notes.includes(evidence), evidence);
    // No new local import: the bytes import exactly what the applied bytes did (no ADD needed, order unchanged).
    // (On today's plan: main's bytes are the Claim Ledger relink plan's accepted bytes for workflow-rpc.mjs.)
    assert.equal(resolvePlannedMember(name, { root: ROOT, plan: PLAN }).ok, true, name);
    assert.equal(approvalPhrase(name), `DEPLOY ${name} TO PRODUCTION`);
  }
  // moov-send.mjs starts from the partner send applied bytes (#1854's record, production run 43354757238).
  assert.equal(VENDOR_API.members[SEND].live_sha256, 'c973d09e4b28496d0856a0d06fdaa2c9f3386a24ba165149b443fb031b4b174d');
  assert.equal(VENDOR_API.members[SEND].previous_manifest, PARTNER_SEND_APPLIED_REL);
  assert.deepEqual(PLAN.order, PLAN_PRE_VENDOR_API.order);
  // SQL 141 and SQL 165, each recorded verified live in production (its one-shot record); SQL 165 (a hold) in staging too.
  const staging = JSON.parse(fs.readFileSync(path.join(ROOT, 'ops/deployment-guard/staging-sql-live.json'), 'utf8')).sql;
  assert.equal(staging[SQL141], undefined, 'the staging record lists only sql_before files');
  for (const [file, key, ssm, run, record, stagingRun] of [
    [SQL141, 'sql141', 'e0a2b83b-5833-4bcd-89fa-ea519691e93c', '176f296c-ad68-4139-92d9-9f9ced92c6b5', '#1884', '43479218106'],
    [SQL165, 'sql165', '2e31f0c1-23d2-4947-8296-d6d66eaefdf8', '01fe9718-5448-4aab-b72f-07bb146cfcdf', '#1889', '43510673897'],
  ]) {
    const pinRel = fs.readdirSync(path.join(ROOT, 'ops/deployment-guard')).find((f) => f.startsWith(`${key}-`) && f.endsWith('-production-apply.json'));
    const pin = JSON.parse(fs.readFileSync(path.join(ROOT, 'ops/deployment-guard', pinRel), 'utf8'));
    assert.equal(pin.source_sha256, sha(file), file);
    assert.equal(pin.execute, false, file);
    assert.equal(pin.applied.result, 'applied', file);
    assert.equal(pin.applied.apply_ssm_command_id, ssm, file);
    assert.equal(pin.applied.one_shot_run_id, run, file);
    assert.equal(pin.applied.receipt.after_hash, pin.intended_replacement_sha256, file);
    const pre = PLAN.sql_prerequisites[file];
    assert.equal(pre.verified_live, true, file);
    for (const text of [ssm, run, pin.applied.workstream_id, pin.applied.one_use_id, record, `${pin.applied.receipt.before_hash.slice(0, 8)}…`, `${pin.intended_replacement_sha256.slice(0, 8)}…`]) {
      assert.ok(pre.evidence.includes(text), `${file}: ${text}`);
    }
    assert.ok(pin.staging_acceptance.reference.endsWith(`/runs/${stagingRun}`), file);
    if (file !== SQL165) continue;
    assert.equal(staging[file].verified_live, true, file);
    assert.ok(staging[file].evidence.includes(`run ${stagingRun}`), file);
    assert.ok(staging[file].evidence.includes(`after ${pin.intended_replacement_sha256.slice(0, 8)}…`), file);
  }
  // What each member needs from those files.
  assert.match(fs.readFileSync(path.join(API, SEND), 'utf8'), /public\.aws_vendor_payees_for_tenant\(\$1::uuid\)/);
  assert.match(fs.readFileSync(path.join(API, SEND), 'utf8'), /\(tenant_id, stakeholder_account_id, vendor_tenant_id, disbursement_batch_id, amount, speed, memo, initiated_by, status\)/);
  assert.match(fs.readFileSync(path.join(API, RPC), 'utf8'), /public\.aws_vendor_payees_for_tenant\(\$1::uuid\)/);
  assert.match(fs.readFileSync(path.join(API, RPC), 'utf8'), /public\.aws_vendor_payee_add\(\$1::uuid, \$2::text\)/);
  assert.match(fs.readFileSync(path.join(API, HANDLERS), 'utf8'), /public\.aws_platform_owner_set_tenant_vendor\(\$1::uuid, \$2::boolean\)/);
  assert.doesNotMatch(fs.readFileSync(path.join(API, HANDLERS), 'utf8'), /aws_vendor_payees_for_tenant/);
  // Inspect: before the applies READY on the recorded live bytes (production inspect runs 43548270279, 43548343637 and
  // 43548416240, replayed on the pre-apply plan); now ALREADY_ACCEPTED on main's, and the pre-apply bytes, or anything else,
  // a reconciliation stop.
  // (Replayed with main's bytes, as other replays are: workflow-rpc.mjs's main bytes are the desk set monitoring ones now.
  // On today's plan its applied vendor bytes are that REPLACE's expected live bytes: READY, not ALREADY_ACCEPTED.)
  for (const name of REPLACES) if (DESK_MONITORING.members[name]) preApply.members[name].accepted_sha256 = sha(`aws/functions/api/${name}`);
  // (Likewise tenant-billing-handlers.mjs since the tenant company type API field plan: the guard accepts only main's bytes.)
  for (const name of REPLACES) if (companyTypeMovedOn && COMPANY_TYPE_API.members[name]) preApply.members[name].accepted_sha256 = sha(`aws/functions/api/${name}`);
  const inspect = (member) => ({ ...ENV, CHECKSOPS_PRODUCTION_DEPLOY_MODE: 'inspect', CHECKSOPS_PRODUCTION_OVERLAY_MEMBER: member });
  for (const name of REPLACES) {
    if (RELINK_API.members[name]) {
      // The Claim Ledger relink plan REPLACEd these applied bytes, through the desk monitoring row that carries both RPCs
      // (production run 43645128104, 2026-11-14, recorded applied): on the plan as it stood before that record
      // (deskRecordPre) they were the expected live bytes, READY; now main's are ALREADY_ACCEPTED and these a reconciliation
      // stop (the plans as they stood before the relink plan, with main's bytes no longer their accepted bytes, cannot be
      // replayed here; the row is checked by the relink plan's own test).
      assert.equal(RELINK_API.members[name].live_sha256, VENDOR_API.members[name].accepted_sha256, name);
      const preRecord = deskRecordPre(structuredClone(PLAN));
      assert.equal((await run(inspect(name), { root: ROOT, plan: preRecord, inspectLive: liveFor(name, { sha256: VENDOR_API.members[name].accepted_sha256, plan: preRecord }) })).state, 'READY', name);
      assert.equal((await run(inspect(name), { root: ROOT, inspectLive: liveFor(name, { sha256: sha(`aws/functions/api/${name}`) }) })).state, 'ALREADY_ACCEPTED', name);
      for (const other of [VENDOR_API.members[name].accepted_sha256, VENDOR_API.members[name].live_sha256, 'c'.repeat(64)]) {
        await assert.rejects(
          run(inspect(name), { root: ROOT, inspectLive: liveFor(name, { sha256: other }) }),
          (error) => error.code === CODES.SOURCE_RECONCILIATION_REQUIRED,
          `${name} ${other}`,
        );
      }
      continue;
    }
    const ready = await run(inspect(name), { root: ROOT, plan: preApply, inspectLive: liveFor(name, { sha256: VENDOR_API.members[name].live_sha256, plan: preApply }) });
    assert.equal(ready.state, 'READY', name);
    assert.equal(ready.mutation, false, name);
    if (companyTypeMovedOn && COMPANY_TYPE_API.members[name]) {
      // The tenant company type API field plan REPLACEd these applied bytes (production run 46922051673, 2026-12-02,
      // recorded applied): on the plan as it stood before that record (companyTypeApiRecordPre) they were that REPLACE's
      // expected live bytes, READY; now main's bytes are ALREADY_ACCEPTED and these, the pre-apply bytes, or anything else, a
      // reconciliation stop (the plan as it stood before that plan, with main's bytes no longer its accepted bytes, cannot be
      // replayed here; planNow's row is checked above).
      assert.equal(COMPANY_TYPE_API.members[name].live_sha256, VENDOR_API.members[name].accepted_sha256, name);
      const preCompanyTypeRecord = companyTypeApiRecordPre(structuredClone(PLAN));
      assert.equal((await run(inspect(name), { root: ROOT, plan: preCompanyTypeRecord, inspectLive: liveFor(name, { sha256: VENDOR_API.members[name].accepted_sha256, plan: preCompanyTypeRecord }) })).state, 'READY', name);
      assert.equal((await run(inspect(name), { root: ROOT, inspectLive: liveFor(name, { sha256: sha(`aws/functions/api/${name}`) }) })).state, 'ALREADY_ACCEPTED', name);
      for (const other of [VENDOR_API.members[name].accepted_sha256, VENDOR_API.members[name].live_sha256, 'c'.repeat(64)]) {
        await assert.rejects(
          run(inspect(name), { root: ROOT, inspectLive: liveFor(name, { sha256: other }) }),
          (error) => error.code === CODES.SOURCE_RECONCILIATION_REQUIRED,
          `${name} ${other}`,
        );
      }
      continue;
    }
    assert.equal((await run(inspect(name), { root: ROOT, plan: planNow, inspectLive: liveFor(name, { sha256: VENDOR_API.members[name].accepted_sha256, plan: planNow }) })).state, 'ALREADY_ACCEPTED', name);
    for (const other of [VENDOR_API.members[name].live_sha256, 'c'.repeat(64)]) {
      await assert.rejects(
        run(inspect(name), { root: ROOT, plan: planNow, inspectLive: liveFor(name, { sha256: other, plan: planNow }) }),
        (error) => error.code === CODES.SOURCE_RECONCILIATION_REQUIRED,
        `${name} ${other}`,
      );
    }
  }
  // Apply as it stood (dry, the pre-apply plan): refused while its SQL is not recorded live; with it recorded, passes the
  // gates from the recorded live bytes with no mutation and one receipt each.
  for (const name of REPLACES) {
    if (RELINK_API.members[name]) continue; // (main's bytes moved on: the relink plan's own test runs its apply.)
    const live = VENDOR_API.members[name].live_sha256;
    const pending = structuredClone(preApply);
    pending.sql_prerequisites[VENDOR_API_HOLDS[name]] = { verified_live: false, evidence: null };
    await assert.rejects(
      run(applyEnv(name, { CHECKSOPS_EXPECTED_LIVE_MEMBER_SHA256: live }), { ...applyDeps(name, { sha256: live, plan: pending }).deps, plan: pending }),
      (error) => error.code === CODES.PRODUCTION_APPROVAL_REQUIRED && error.details.sql_before === VENDOR_API_HOLDS[name],
      name,
    );
    const plan = structuredClone(preApply);
    const { deps, calls } = applyDeps(name, { sha256: live, plan });
    const result = await run(applyEnv(name, { CHECKSOPS_EXPECTED_LIVE_MEMBER_SHA256: live }), { ...deps, plan });
    assert.equal(result.mutation, false, name);
    assert.deepEqual(calls.receipt.owned_member_ops, { replace: [name], add: [] }, name);
  }
  assert.ok(PLAN.do_not_overlay.includes('index.mjs'));
});

test('No additional-check charge in the API (owner 2026-11-12, SQL 160 live): tenant-billing-engine.mjs REPLACEs its applied bytes, SQL 154 hold kept; planning only', async () => {
  const ENGINE = 'tenant-billing-engine.mjs';
  const SQL160 = 'aws/workflows/sql/160_no_additional_check_mortgage_charge_or_manual_deposit_fee.sql';
  const ENGINE_APPLIED_REL = 'aws/tests/fixtures/production-second-mortgagee-fee-billing-engine-applied-manifest-2026-11-11.json';
  assert.equal(NO_ADDITIONAL.workstream_id, 'no-additional-check-api');
  assert.equal(NO_ADDITIONAL.deploy_authorized, false);
  assert.match(NO_ADDITIONAL.authorization, /^Pending owner review \(2026-11-14\)\. Planning only/);
  assert.equal(NO_ADDITIONAL.live_lambda, FUNCTION_NAME);
  assert.deepEqual(Object.keys(NO_ADDITIONAL.members), [ENGINE]);
  for (const text of ['There will be no more $5 charge', 'Stop paying it', "{ skipped: 'additional_check_not_charged', claim_id }",
    'accrueDeskAssignment', 'executeAcceptMortgage', 'keeps its SQL 154 hold', 'mortgage-ops-usage.mjs', 'is not an overlay member',
    'No member is added', 'index.mjs is untouched', 'Planning only']) {
    assert.ok(NO_ADDITIONAL.notes.includes(text), text);
  }
  assert.ok(PLAN.notes.includes('No additional-check charge in the API (2026-11-14, owner 2026-11-12'));
  assert.ok(PLAN.notes.includes(`Manifest ${NO_ADDITIONAL_REL}. Planning only.`));
  // The REPLACE: from the bytes the row recorded live (the 2026-11-11 billing engine applied record, named as
  // previous_manifest), to main's; the hold and the order are unchanged.
  const entry = NO_ADDITIONAL.members[ENGINE];
  const before = noAdditionalPre(structuredClone(PLAN)).members[ENGINE];
  assert.deepEqual(before, {
    operation: 'replace', accepted_sha256: entry.live_sha256, expected_live_sha256: entry.live_sha256, sql_before: SQL154_FILE, manifest: ENGINE_APPLIED_REL,
  });
  assert.deepEqual(entry, { live_sha256: before.accepted_sha256, accepted_sha256: sha(`aws/functions/api/${ENGINE}`), operation: 'replace', previous_manifest: ENGINE_APPLIED_REL });
  const previous = JSON.parse(fs.readFileSync(path.join(ROOT, entry.previous_manifest), 'utf8')).members[ENGINE];
  assert.deepEqual([previous.live_sha256, previous.accepted_sha256], [entry.live_sha256, entry.live_sha256], 'the previous manifest is an applied record');
  assert.deepEqual(PLAN.members[ENGINE], {
    operation: 'replace', accepted_sha256: entry.accepted_sha256, expected_live_sha256: entry.live_sha256, sql_before: SQL154_FILE, manifest: NO_ADDITIONAL_REL,
  });
  assert.notEqual(entry.accepted_sha256, entry.live_sha256);
  const evidence = `${ENGINE} ${entry.live_sha256.slice(0, 8)} -> ${entry.accepted_sha256.slice(0, 8)}`;
  assert.ok(NO_ADDITIONAL.notes.includes(evidence), evidence);
  assert.ok(PLAN.notes.includes(evidence), evidence);
  assert.equal(PLAN.sql_prerequisites[SQL154_FILE].verified_live, true);
  // SQL 160 is applied in production (its pin's applied record); the bytes need nothing from it, so it is not a hold.
  const pin = JSON.parse(fs.readFileSync(path.join(ROOT, 'ops/deployment-guard/sql160-no-additional-check-or-manual-deposit-fee-production-apply.json'), 'utf8'));
  assert.equal(pin.source_sha256, sha(SQL160));
  assert.equal(pin.execute, false);
  assert.equal(pin.applied.result, 'applied');
  // No new local import (no ADD needed, order unchanged); the overlay resolves the member.
  assert.equal(resolvePlannedMember(ENGINE, { root: ROOT, plan: PLAN }).ok, true);
  assert.equal(approvalPhrase(ENGINE), `DEPLOY ${ENGINE} TO PRODUCTION`);
  assert.deepEqual(PLAN.order, noAdditionalPre(structuredClone(PLAN)).order);
  // mortgage-ops-usage.mjs carries the same change and is not an overlay member (full-package rebuild only): from the bytes
  // the fifth production rebuild put live (apply 43215807509) to main's.
  assert.ok(NO_ADDITIONAL.notes.includes(`abd5fe7a -> ${sha('aws/functions/api/mortgage-ops-usage.mjs').slice(0, 8)}`));
  assert.equal(PLAN.members['mortgage-ops-usage.mjs'], undefined);
  assert.equal(PLAN.order.includes('mortgage-ops-usage.mjs'), false);
  // What the bytes do: the accrual never records or prices an additional check; recorded ones are still invoiced.
  const source = fs.readFileSync(path.join(API, ENGINE), 'utf8');
  const accrual = source.slice(source.indexOf('async function accrueCheckMortgageOpsEvent'));
  assert.doesNotMatch(accrual.slice(0, accrual.indexOf('\n}\n')), /FEE_MORTGAGE_ADDITIONAL|resolveMortgageAdditionalRateCents/);
  assert.match(source, /additional: rows\.filter\(\(row\) => row\.event_type === FEE_MORTGAGE_ADDITIONAL\)/);
  // Inspect: READY on the recorded live bytes; main's ALREADY_ACCEPTED; anything else a reconciliation stop.
  const inspect = { ...ENV, CHECKSOPS_PRODUCTION_DEPLOY_MODE: 'inspect', CHECKSOPS_PRODUCTION_OVERLAY_MEMBER: ENGINE };
  const ready = await run(inspect, { root: ROOT, inspectLive: liveFor(ENGINE, { sha256: entry.live_sha256 }) });
  assert.equal(ready.state, 'READY');
  assert.equal(ready.mutation, false);
  assert.equal((await run(inspect, { root: ROOT, inspectLive: liveFor(ENGINE, { sha256: entry.accepted_sha256 }) })).state, 'ALREADY_ACCEPTED');
  await assert.rejects(
    run(inspect, { root: ROOT, inspectLive: liveFor(ENGINE, { sha256: 'c'.repeat(64) }) }),
    (error) => error.code === CODES.SOURCE_RECONCILIATION_REQUIRED,
  );
  // Apply (dry): refused while its hold is not recorded live; with it recorded, passes the gates from the recorded live
  // bytes with no mutation and one receipt.
  const pending = structuredClone(PLAN);
  pending.sql_prerequisites[SQL154_FILE] = { verified_live: false, evidence: null };
  await assert.rejects(
    run(applyEnv(ENGINE, { CHECKSOPS_EXPECTED_LIVE_MEMBER_SHA256: entry.live_sha256 }), { ...applyDeps(ENGINE, { sha256: entry.live_sha256, plan: pending }).deps, plan: pending }),
    (error) => error.code === CODES.PRODUCTION_APPROVAL_REQUIRED && error.details.sql_before === SQL154_FILE,
  );
  const plan = structuredClone(PLAN);
  const { deps, calls } = applyDeps(ENGINE, { sha256: entry.live_sha256, plan });
  const result = await run(applyEnv(ENGINE, { CHECKSOPS_EXPECTED_LIVE_MEMBER_SHA256: entry.live_sha256 }), { ...deps, plan });
  assert.equal(result.mutation, false);
  assert.deepEqual(calls.receipt.owned_member_ops, { replace: [ENGINE], add: [] });
  assert.ok(PLAN.do_not_overlay.includes('index.mjs'));
});

test('Mortgage Desk set monitoring API (owner 2026-11-14, SQL 166): mortgage-desk-return.mjs and workflow-rpc.mjs REPLACE their applied bytes, held on SQL 166 and SQL 167 (both recorded live in production, record #1910); workflow-rpc.mjs carries the Claim Ledger relink RPC too; production runs 43645016323 and 43645128104 applied them', async () => {
  const DESK = 'mortgage-desk-return.mjs';
  const RPC = 'workflow-rpc.mjs';
  const MEMBERS = [DESK, RPC];
  const DESK_APPLIED_REL = 'aws/tests/fixtures/production-mortgage-desk-return-applied-manifest-2026-10-28.json';
  assert.equal(DESK_MONITORING.workstream_id, 'desk-set-monitoring-api');
  assert.equal(DESK_MONITORING.deploy_authorized, false);
  assert.match(DESK_MONITORING.authorization, /^Pending owner review \(2026-11-14\)\. Planning only/);
  assert.equal(DESK_MONITORING.live_lambda, FUNCTION_NAME);
  assert.deepEqual(Object.keys(DESK_MONITORING.members), MEMBERS);
  for (const text of ['Mortgage agent needs to be able to change the claim from monitor to not monitored', 'mortgage_desk_set_monitoring',
    'loadMortgageDeskWorkingRequest', 'escrow_or_draws_recorded', 'request_has_no_loss_draft 409', 'loss_draft_closed 409',
    'eighth production rebuild (apply 43606264549, main aa107d30)', 'No member is added', 'index.mjs is untouched', 'Planning only']) {
    assert.ok(DESK_MONITORING.notes.includes(text), text);
  }
  assert.ok(PLAN.notes.includes('Mortgage Desk set monitoring API (2026-11-14, owner 2026-11-14'));
  assert.ok(PLAN.notes.includes(`Manifest ${DESK_MONITORING_REL}. Planning only.`));
  // Applied 2026-11-14 on main 9cb083e42 in plan order (owner "DEPLOY mortgage-desk-return.mjs TO PRODUCTION", "DEPLOY
  // workflow-rpc.mjs TO PRODUCTION"): the applied record chains each member to the planning manifest; each row expects main's
  // bytes and names it. deskRecordPre restates the plan as it stood before the applies.
  const record = JSON.parse(fs.readFileSync(path.join(ROOT, DESK_RELINK_APPLIED_REL), 'utf8'));
  assert.equal(record.workstream_id, 'desk-monitoring-relink-api-applied');
  assert.equal(record.deploy_authorized, false);
  assert.match(record.authorization, /^Record only \(2026-11-14\)/);
  assert.equal(record.live_lambda, FUNCTION_NAME);
  assert.deepEqual(Object.keys(record.members), MEMBERS);
  for (const runId of ['43644379445', '43644392593', '43644516471', '43644625759', '43644702225', '43644720000', '43644886183',
    '43644905131', '43645016323', '43645128104', '43645233654', '43645251748']) {
    assert.match(record.notes, new RegExp(`\\b${runId}\\b`), runId);
    assert.match(PLAN.notes, new RegExp(runId), runId);
  }
  for (const text of ['9cb083e42f41eeb79bd35659a9c35c7453763281', '"DEPLOY mortgage-desk-return.mjs TO PRODUCTION"',
    '"DEPLOY workflow-rpc.mjs TO PRODUCTION"', 'e116e629-9b3a-41f2-bfbc-1e19a37f2301', '142e60dd-5ed5-4a9c-9ccf-dad6e7dcc24e',
    'a354e0c0-8839-4dfb-bae5-f6a94af59a12', '65TrtxCSbqreeUtP8mf1RioBT+sYCcroh0xnzi2QESI=', 'VERIFIED', 'errors []',
    'index.mjs is untouched', 'Not verified by this record']) {
    assert.ok(record.notes.includes(text), text);
  }
  assert.ok(PLAN.notes.includes(`Recorded in ${DESK_RELINK_APPLIED_REL}. The two rows expect the applied bytes and name the desk monitoring and relink applied record; their holds (SQL 166, SQL 167) are unchanged.`));
  const preApply = deskRecordPre(structuredClone(PLAN));
  // Each REPLACE: from the bytes its applied record put live (named as previous_manifest), to main's. mortgage-desk-return.mjs
  // is held on SQL 166; workflow-rpc.mjs moves on from the Claim Ledger relink row (#1911, SQL 167, its planning bytes
  // 961a1866), so its accepted bytes carry both RPCs and it stays on SQL 167.
  const before = deskMonitoringPre(structuredClone(PLAN));
  const beforeRelink = relinkPre(structuredClone(PLAN));
  assert.deepEqual(before.members[DESK], {
    operation: 'add', accepted_sha256: DESK_MONITORING.members[DESK].live_sha256, expected_live_sha256: null,
    sql_before: 'aws/workflows/sql/122_mortgage_desk_return_to_tenant.sql', manifest: 'aws/tests/fixtures/production-mortgage-desk-return-manifest-2026-10-27.json',
  });
  assert.deepEqual(before.members[RPC], {
    operation: 'replace', accepted_sha256: RELINK_API.members[RPC].accepted_sha256, expected_live_sha256: DESK_MONITORING.members[RPC].live_sha256,
    sql_before: SQL167_FILE, manifest: RELINK_API_REL,
  });
  assert.equal(RELINK_API.members[RPC].live_sha256, DESK_MONITORING.members[RPC].live_sha256, 'both plans start from the same applied bytes');
  assert.ok(DESK_MONITORING.notes.includes(`supersedes that manifest's ${RELINK_API.members[RPC].accepted_sha256.slice(0, 8)}`));
  assert.ok(PLAN.notes.includes(`supersedes ${RELINK_API.members[RPC].accepted_sha256.slice(0, 8)}`));
  assert.match(fs.readFileSync(path.join(API, RPC), 'utf8'), /case 'claim_ledger_relink_check':\n\s*return executeClaimLedgerRelinkCheck/);
  for (const name of MEMBERS) {
    const entry = DESK_MONITORING.members[name];
    assert.deepEqual(entry, {
      live_sha256: beforeRelink.members[name].accepted_sha256, accepted_sha256: sha(`aws/functions/api/${name}`), operation: 'replace',
      previous_manifest: name === DESK ? DESK_APPLIED_REL : VENDOR_API_APPLIED_REL,
    }, name);
    const previous = JSON.parse(fs.readFileSync(path.join(ROOT, entry.previous_manifest), 'utf8')).members[name];
    assert.deepEqual([previous.live_sha256, previous.accepted_sha256], [entry.live_sha256, entry.live_sha256], `${name}: the previous manifest is an applied record`);
    assert.deepEqual(record.members[name], { live_sha256: entry.accepted_sha256, accepted_sha256: entry.accepted_sha256, operation: 'replace', previous_manifest: DESK_MONITORING_REL }, name);
    assert.deepEqual(PLAN.members[name], {
      operation: 'replace', accepted_sha256: entry.accepted_sha256, expected_live_sha256: entry.accepted_sha256, sql_before: name === DESK ? SQL166_FILE : SQL167_FILE, manifest: DESK_RELINK_APPLIED_REL,
    }, name);
    assert.deepEqual(preApply.members[name], {
      operation: 'replace', accepted_sha256: entry.accepted_sha256, expected_live_sha256: entry.live_sha256, sql_before: name === DESK ? SQL166_FILE : SQL167_FILE, manifest: DESK_MONITORING_REL,
    }, name);
    assert.notEqual(entry.accepted_sha256, entry.live_sha256, name);
    const evidence = `${name} ${entry.live_sha256.slice(0, 8)} -> ${entry.accepted_sha256.slice(0, 8)}`;
    assert.ok(DESK_MONITORING.notes.includes(evidence), evidence);
    assert.ok(PLAN.notes.includes(evidence), evidence);
    // No new local import: the bytes import what the applied bytes did (no ADD needed, order unchanged).
    assert.equal(resolvePlannedMember(name, { root: ROOT, plan: PLAN }).ok, true, name);
    assert.equal(approvalPhrase(name), `DEPLOY ${name} TO PRODUCTION`);
  }
  assert.deepEqual(PLAN.order, before.order);
  assert.ok(PLAN.order.indexOf(DESK) < PLAN.order.indexOf(RPC), 'the Desk module before the router that dispatches to it');
  // SQL 166: live in staging (the staging record, from the production pin's staging acceptance) and applied in production (the
  // pin's applied record, #1910), which sql_prerequisites cites.
  const pin = JSON.parse(fs.readFileSync(path.join(ROOT, 'ops/deployment-guard/sql166-mortgage-desk-set-monitoring-production-apply.json'), 'utf8'));
  assert.equal(pin.source_sha256, sha(SQL166_FILE));
  assert.equal(pin.staging_acceptance.ok, true);
  assert.ok(pin.staging_acceptance.reference.endsWith('/runs/43627727453'));
  const staging = JSON.parse(fs.readFileSync(path.join(ROOT, 'ops/deployment-guard/staging-sql-live.json'), 'utf8')).sql[SQL166_FILE];
  assert.equal(staging.verified_live, true);
  assert.ok(staging.evidence.includes('run 43627727453'));
  assert.ok(staging.evidence.includes(`after ${pin.intended_replacement_sha256.slice(0, 8)}…`));
  assert.equal(pin.applied.result, 'applied');
  assert.equal(pin.execute, false);
  assert.equal(PLAN.sql_prerequisites[SQL166_FILE].verified_live, true);
  for (const text of [pin.applied.apply_ssm_command_id, pin.applied.one_shot_run_id, pin.applied.one_use_id, '#1910',
    `before ${pin.expected_live_definition_sha256?.slice(0, 8) ?? '11a10b33'}…`, `after ${pin.intended_replacement_sha256.slice(0, 8)}…`]) {
    assert.ok(PLAN.sql_prerequisites[SQL166_FILE].evidence.includes(text), text);
  }
  assert.equal(PLAN.sql_prerequisites[SQL167_FILE].verified_live, true);
  // What the bytes call: SQL 166's function behind the SQL 122 gate; the router dispatches the new name to the Desk module.
  assert.match(fs.readFileSync(path.join(API, DESK), 'utf8'), /public\.aws_mortgage_desk_set_monitoring\(\$1::uuid, \$2::text\)/);
  assert.match(fs.readFileSync(path.join(API, RPC), 'utf8'), /case 'mortgage_desk_set_monitoring':\n\s*return executeMortgageDeskRpc/);
  // Inspect: before the applies READY on the applied live bytes (production inspect runs 43644886183 and 43644905131,
  // replayed on the pre-apply plan); now ALREADY_ACCEPTED on main's, and the pre-apply bytes, or anything else, a
  // reconciliation stop.
  const inspect = (member) => ({ ...ENV, CHECKSOPS_PRODUCTION_DEPLOY_MODE: 'inspect', CHECKSOPS_PRODUCTION_OVERLAY_MEMBER: member });
  for (const name of MEMBERS) {
    const entry = DESK_MONITORING.members[name];
    const ready = await run(inspect(name), { root: ROOT, plan: preApply, inspectLive: liveFor(name, { sha256: entry.live_sha256, plan: preApply }) });
    assert.equal(ready.state, 'READY', name);
    assert.equal(ready.mutation, false, name);
    assert.equal((await run(inspect(name), { root: ROOT, inspectLive: liveFor(name, { sha256: entry.accepted_sha256 }) })).state, 'ALREADY_ACCEPTED', name);
    for (const other of [entry.live_sha256, 'c'.repeat(64)]) {
      await assert.rejects(
        run(inspect(name), { root: ROOT, inspectLive: liveFor(name, { sha256: other }) }),
        (error) => error.code === CODES.SOURCE_RECONCILIATION_REQUIRED,
        `${name} ${other}`,
      );
    }
  }
  // Apply as it stood (dry, the pre-apply plan): refused while a member's hold is not recorded live; with both recorded,
  // passes the gates from the applied live bytes with no mutation and one receipt.
  for (const name of MEMBERS) {
    const live = DESK_MONITORING.members[name].live_sha256;
    const hold = PLAN.members[name].sql_before;
    const pending = structuredClone(preApply);
    pending.sql_prerequisites[hold] = { verified_live: false, evidence: null };
    await assert.rejects(
      run(applyEnv(name, { CHECKSOPS_EXPECTED_LIVE_MEMBER_SHA256: live }), { ...applyDeps(name, { sha256: live, plan: pending }).deps, plan: pending }),
      (error) => error.code === CODES.PRODUCTION_APPROVAL_REQUIRED && error.details.sql_before === hold,
      name,
    );
    const plan = structuredClone(preApply);
    const { deps, calls } = applyDeps(name, { sha256: live, plan });
    const result = await run(applyEnv(name, { CHECKSOPS_EXPECTED_LIVE_MEMBER_SHA256: live }), { ...deps, plan });
    assert.equal(result.mutation, false, name);
    assert.deepEqual(calls.receipt.owned_member_ops, { replace: [name], add: [] }, name);
  }
  // workflow-rpc.mjs, later in order, waited for the Desk module at its accepted bytes (the first production apply was the
  // Desk module's, run 43645016323).
  {
    const plan = structuredClone(preApply);
    const live = DESK_MONITORING.members[RPC].live_sha256;
    await assert.rejects(
      run(applyEnv(RPC, { CHECKSOPS_EXPECTED_LIVE_MEMBER_SHA256: live }), { ...applyDeps(RPC, { sha256: live, plan, pending: [DESK] }).deps, plan }),
      (error) => error.code === CODES.DEPLOYMENT_COLLISION,
    );
  }
  assert.ok(PLAN.do_not_overlay.includes('index.mjs'));
});

test('Claim Ledger relink API (owner 2026-11-14, SQL 167): workflow-rpc.mjs REPLACEs its applied bytes, held on SQL 167; its row since superseded by the desk set monitoring row (both RPCs); planning only', async () => {
  const RPC = 'workflow-rpc.mjs';
  const SQL165 = 'aws/workflows/sql/165_vendor_payee_lookup_and_payroll_vendor.sql';
  assert.equal(RELINK_API.workstream_id, 'claim-ledger-relink-api');
  assert.equal(RELINK_API.deploy_authorized, false);
  assert.match(RELINK_API.authorization, /^Pending owner review \(2026-11-14\)\. Planning only/);
  assert.equal(RELINK_API.live_lambda, FUNCTION_NAME);
  assert.deepEqual(Object.keys(RELINK_API.members), [RPC]);
  for (const text of ['Need to be able to change/correct claim number once edited for ledger to link to existing claim',
    'claim_ledger_relink_check', 'p_tenant_id and p_actor_id in the body are ignored', 'p_action inspect or relink only',
    'held on SQL 167', 'apply 43606264549', 'No member is added', 'index.mjs is untouched', 'Planning only']) {
    assert.ok(RELINK_API.notes.includes(text), text);
  }
  assert.ok(PLAN.notes.includes('Claim Ledger relink API (2026-11-14, owner 2026-11-14'));
  assert.ok(PLAN.notes.includes(`Manifest ${RELINK_API_REL}. Planning only.`));
  // The REPLACE: from the bytes the row recorded live (the vendor payments API applied record, named as previous_manifest),
  // to main's; the hold moves from SQL 165 to SQL 167 and the order is unchanged.
  // (The desk set monitoring plan, later, moved the row on to bytes carrying both RPCs: read the plan as it stood before it.)
  const relinkPlan = deskMonitoringPre(structuredClone(PLAN));
  const entry = RELINK_API.members[RPC];
  const before = relinkPre(structuredClone(PLAN)).members[RPC];
  assert.deepEqual(before, {
    operation: 'replace', accepted_sha256: entry.live_sha256, expected_live_sha256: entry.live_sha256, sql_before: SQL165, manifest: VENDOR_API_APPLIED_REL,
  });
  assert.deepEqual(entry, { live_sha256: before.accepted_sha256, accepted_sha256: entry.accepted_sha256, operation: 'replace', previous_manifest: VENDOR_API_APPLIED_REL });
  // Main's bytes are now the desk set monitoring plan's, which carry this RPC too.
  assert.equal(DESK_MONITORING.members[RPC].accepted_sha256, sha(`aws/functions/api/${RPC}`));
  assert.notEqual(entry.accepted_sha256, DESK_MONITORING.members[RPC].accepted_sha256);
  const previous = JSON.parse(fs.readFileSync(path.join(ROOT, entry.previous_manifest), 'utf8')).members[RPC];
  assert.deepEqual([previous.live_sha256, previous.accepted_sha256], [entry.live_sha256, entry.live_sha256], 'the previous manifest is an applied record');
  assert.deepEqual(relinkPlan.members[RPC], {
    operation: 'replace', accepted_sha256: entry.accepted_sha256, expected_live_sha256: entry.live_sha256, sql_before: SQL167_FILE, manifest: RELINK_API_REL,
  });
  assert.notEqual(entry.accepted_sha256, entry.live_sha256);
  const evidence = `${RPC} ${entry.live_sha256.slice(0, 8)} -> ${entry.accepted_sha256.slice(0, 8)}`;
  assert.ok(RELINK_API.notes.includes(evidence), evidence);
  assert.ok(PLAN.notes.includes(evidence), evidence);
  // Still live after the eighth production rebuild (apply 43606264549): it changed only mortgage-ops-usage.mjs and
  // tenant-billing-engine.mjs, so its inspect counted workflow-rpc.mjs as same; no reconcile is needed for this row.
  // The eighth section is history[7] since the ninth production section (inspect 44152135321, the Secrets Manager read
  // cache), which does not list workflow-rpc.mjs either.
  const rebuildPlan = JSON.parse(fs.readFileSync(path.join(ROOT, 'ops/deployment-guard/lambda-rebuild-plan.json'), 'utf8')).environments.production;
  const rebuild = rebuildPlan.history[7];
  assert.equal(rebuild.applied.run_id, '43606264549');
  assert.equal(rebuild.applied.state, 'VERIFIED');
  assert.deepEqual(Object.keys(rebuild.members).sort(), ['mortgage-ops-usage.mjs', 'tenant-billing-engine.mjs']);
  assert.equal(rebuild.members[RPC], undefined);
  assert.equal(rebuildPlan.members[RPC], undefined);
  // SQL 167: applied in staging (recorded in its production pin's staging_acceptance and the staging SQL record) and in
  // production (its applied record, #1910), which sql_prerequisites cites.
  const pin = JSON.parse(fs.readFileSync(path.join(ROOT, 'ops/deployment-guard/sql167-claim-ledger-relink-check-production-apply.json'), 'utf8'));
  assert.equal(pin.source_sha256, sha(SQL167_FILE));
  assert.equal(pin.staging_acceptance.ok, true);
  assert.ok(pin.staging_acceptance.reference.endsWith('/runs/43628481801'));
  const staging = JSON.parse(fs.readFileSync(path.join(ROOT, 'ops/deployment-guard/staging-sql-live.json'), 'utf8')).sql[SQL167_FILE];
  assert.equal(staging.verified_live, true);
  assert.ok(staging.evidence.includes('run 43628481801'));
  assert.ok(staging.evidence.includes(`after ${pin.intended_replacement_sha256.slice(0, 8)}…`));
  assert.equal(pin.applied.result, 'applied');
  assert.equal(PLAN.sql_prerequisites[SQL167_FILE].verified_live, true);
  // What the bytes need from SQL 167: its function, with the check's tenant and the caller as actor.
  const source = fs.readFileSync(path.join(API, RPC), 'utf8');
  assert.match(source, /public\.claim_ledger_relink_check\(\$1::uuid, \$2::uuid, \$3::text, \$4::text, \$5::uuid\)/);
  // No new local import (no ADD needed, order unchanged); the overlay resolves the member.
  assert.equal(resolvePlannedMember(RPC, { root: ROOT, plan: PLAN }).ok, true);
  assert.equal(approvalPhrase(RPC), `DEPLOY ${RPC} TO PRODUCTION`);
  assert.deepEqual(PLAN.order, relinkPre(structuredClone(PLAN)).order);
  // The guarded runs for workflow-rpc.mjs (inspect and apply, from these same applied bytes) are the desk set monitoring
  // row's: its test above. This row, as it stood (relinkPlan), can no longer run: main's bytes are not its accepted bytes,
  // so the guard stops it for reconciliation, which the desk set monitoring row did (its bytes carry both RPCs).
  const inspect = { ...ENV, CHECKSOPS_PRODUCTION_DEPLOY_MODE: 'inspect', CHECKSOPS_PRODUCTION_OVERLAY_MEMBER: RPC };
  await assert.rejects(
    run(inspect, { root: ROOT, plan: relinkPlan, inspectLive: liveFor(RPC, { sha256: entry.live_sha256, plan: relinkPlan }) }),
    (error) => error.code === CODES.SOURCE_RECONCILIATION_REQUIRED,
  );
  // The desk set monitoring row put both RPCs live (production run 43645128104, 2026-11-14, recorded applied): before that
  // record the row expected these applied vendor bytes; now it expects main's.
  assert.equal(deskRecordPre(structuredClone(PLAN)).members[RPC].expected_live_sha256, entry.live_sha256);
  assert.equal(PLAN.members[RPC].expected_live_sha256, sha(`aws/functions/api/${RPC}`));
  assert.equal(PLAN.members[RPC].sql_before, SQL167_FILE);
  assert.ok(PLAN.do_not_overlay.includes('index.mjs'));
});

test('Transfer to bank settlement bank API (owner 2026-11-15): moov-wallet-withdraw.mjs REPLACEs the bytes the seventh production rebuild put live, no hold; production run 43707362722 applied it', async () => {
  const WITHDRAW = 'providers/production/moov-wallet-withdraw.mjs';
  const SWEEP_READ = 'providers/parity/sweep-read.mjs';
  const T2B_PLANNING_REL = 'aws/tests/fixtures/production-wallet-transfer-to-bank-manifest-2026-11-13.json';
  assert.equal(SETTLEMENT.workstream_id, 'transfer-to-bank-settlement-api');
  assert.equal(SETTLEMENT.deploy_authorized, false);
  assert.match(SETTLEMENT.authorization, /^Pending owner review \(2026-11-15\)\. Planning only/);
  assert.equal(SETTLEMENT.live_lambda, FUNCTION_NAME);
  assert.deepEqual(Object.keys(SETTLEMENT.members), [WITHDRAW]);
  for (const text of ['build the transfer-to-bank fix', 'The default bank should be the settlement bank that each tenant sets up',
    'pickSettlementMethod', 'bank_id', 'bank_not_found 404', 'default_bank_required is gone', 'apply run 43464046767',
    'apply 43606264549', 'sweep-read.mjs is not changed', 'No member is added', 'index.mjs is untouched', 'needs this API live first', 'Planning only']) {
    assert.ok(SETTLEMENT.notes.includes(text), text);
  }
  assert.ok(PLAN.notes.includes('Transfer to bank settlement bank API (2026-11-15, owner "build the transfer-to-bank fix"'));
  assert.ok(PLAN.notes.includes(`Manifest ${SETTLEMENT_REL}. Planning only.`));
  // Applied 2026-11-15 on main 9856b25b2 (owner "DEPLOY providers/production/moov-wallet-withdraw.mjs TO PRODUCTION"): the
  // applied record chains the member to the planning manifest; the row expects main's bytes and names it. settlementRecordPre
  // restates the plan as it stood before the apply.
  const record = JSON.parse(fs.readFileSync(path.join(ROOT, SETTLEMENT_APPLIED_REL), 'utf8'));
  assert.equal(record.workstream_id, 'transfer-to-bank-settlement-api-applied');
  assert.equal(record.deploy_authorized, false);
  assert.match(record.authorization, /^Record only \(2026-11-15\)/);
  assert.equal(record.live_lambda, FUNCTION_NAME);
  assert.deepEqual(Object.keys(record.members), [WITHDRAW]);
  for (const runId of ['43706864876', '43706944586', '43707022275', '43707281247', '43707362722', '43707456129']) {
    assert.match(record.notes, new RegExp(`\\b${runId}\\b`), runId);
    assert.match(PLAN.notes, new RegExp(runId), runId);
  }
  for (const text of ['9856b25b2f35b52f27742dfd7182f8ca58d34a88', '"DEPLOY providers/production/moov-wallet-withdraw.mjs TO PRODUCTION"',
    'a354e0c0-8839-4dfb-bae5-f6a94af59a12', '5480c999-a830-4761-be0e-9b4ee5347d05', 'efd1147c-3134-43c2-9e23-17fdc50a13d6',
    'bFVkLXRtMWejwcR0CRB7srmtJjUXfnIpf4NNyYkjvws=', 'VERIFIED', 'errors []', 'index.mjs is untouched', 'Not verified by this record']) {
    assert.ok(record.notes.includes(text), text);
  }
  assert.ok(PLAN.notes.includes(`Recorded in ${SETTLEMENT_APPLIED_REL}. The row expects the applied bytes and names the transfer to bank settlement applied record; no hold.`));
  const preApply = settlementRecordPre(structuredClone(PLAN));
  // The REPLACE: from the ADD's bytes (the transfer to bank planning manifest), to main's; the row moves from that ADD.
  const before = settlementPre(structuredClone(PLAN));
  const t2bEntry = JSON.parse(fs.readFileSync(path.join(ROOT, T2B_PLANNING_REL), 'utf8')).members[WITHDRAW];
  assert.deepEqual(before.members[WITHDRAW], {
    operation: 'add', accepted_sha256: t2bEntry.accepted_sha256, expected_live_sha256: null, sql_before: null, manifest: T2B_PLANNING_REL,
  });
  const entry = SETTLEMENT.members[WITHDRAW];
  assert.deepEqual(entry, {
    live_sha256: t2bEntry.accepted_sha256, accepted_sha256: sha(`aws/functions/api/${WITHDRAW}`), operation: 'replace', previous_manifest: T2B_PLANNING_REL,
  });
  assert.deepEqual(record.members[WITHDRAW], { live_sha256: entry.accepted_sha256, accepted_sha256: entry.accepted_sha256, operation: 'replace', previous_manifest: SETTLEMENT_REL });
  assert.deepEqual(PLAN.members[WITHDRAW], {
    operation: 'replace', accepted_sha256: entry.accepted_sha256, expected_live_sha256: entry.accepted_sha256, sql_before: null, manifest: SETTLEMENT_APPLIED_REL,
  });
  assert.deepEqual(preApply.members[WITHDRAW], {
    operation: 'replace', accepted_sha256: entry.accepted_sha256, expected_live_sha256: entry.live_sha256, sql_before: null, manifest: SETTLEMENT_REL,
  });
  assert.notEqual(entry.accepted_sha256, entry.live_sha256);
  const evidence = `${WITHDRAW} ${entry.live_sha256.slice(0, 8)} -> ${entry.accepted_sha256.slice(0, 8)}`;
  assert.ok(SETTLEMENT.notes.includes(evidence), evidence);
  assert.ok(PLAN.notes.includes(evidence), evidence);
  // The live bytes: the seventh production rebuild ADDed exactly these and was VERIFIED; no later section lists the file
  // (the eighth production rebuild counted it as same), so production runs the bytes this REPLACE expects.
  const rebuild = JSON.parse(fs.readFileSync(path.join(ROOT, 'ops/deployment-guard/lambda-rebuild-plan.json'), 'utf8')).environments.production;
  const sections = [...rebuild.history, rebuild];
  const seventh = sections.findIndex((section) => section.applied?.run_id === '43464046767');
  assert.ok(seventh >= 0, 'the seventh production rebuild is recorded');
  assert.equal(sections[seventh].added[WITHDRAW], entry.live_sha256);
  assert.equal(sections[seventh].applied.state, 'VERIFIED');
  for (const section of sections.slice(seventh + 1)) {
    for (const key of ['members', 'added', 'removed']) assert.equal(section[key]?.[WITHDRAW], undefined, `${section.applied?.run_id} ${key}`);
  }
  // The eighth production rebuild is history[7] since the ninth section (inspect 44152135321), checked by the loop above too.
  assert.equal(rebuild.history[7].applied.run_id, '43606264549');
  // One new local import, the tile's own selection function: sweep-read.mjs, not an overlay member, unchanged on main since
  // the sixth production rebuild put it live; no ADD is needed and the order is unchanged.
  const imports = localImports(fs.readFileSync(path.join(API, WITHDRAW), 'utf8'), WITHDRAW);
  assert.deepEqual(imports.filter((dep) => !t2bEntry.required_imports.includes(dep)), [...SETTLEMENT_ADDED_IMPORTS[WITHDRAW]]);
  assert.equal(PLAN.members[SWEEP_READ], undefined);
  assert.ok(!PLAN.order.includes(SWEEP_READ));
  const sixth = sections.find((section) => section.applied?.run_id === '43430080268');
  assert.equal(sixth.members[SWEEP_READ].accepted_sha256, sha(`aws/functions/api/${SWEEP_READ}`));
  assert.match(fs.readFileSync(path.join(API, WITHDRAW), 'utf8'), /import \{ pickSettlementMethod \} from '\.\.\/parity\/sweep-read\.mjs';/);
  assert.deepEqual(PLAN.order, before.order);
  assert.equal(resolvePlannedMember(WITHDRAW, { root: ROOT, plan: PLAN }).ok, true);
  assert.equal(approvalPhrase(WITHDRAW), `DEPLOY ${WITHDRAW} TO PRODUCTION`);
  // Inspect: before the apply READY on the rebuild's live bytes (production inspect run 43707281247, replayed on the pre-apply
  // plan); now ALREADY_ACCEPTED on main's, and the pre-apply bytes, or anything else, a reconciliation stop.
  const inspect = (member) => ({ ...ENV, CHECKSOPS_PRODUCTION_DEPLOY_MODE: 'inspect', CHECKSOPS_PRODUCTION_OVERLAY_MEMBER: member });
  const ready = await run(inspect(WITHDRAW), { root: ROOT, plan: preApply, inspectLive: liveFor(WITHDRAW, { sha256: entry.live_sha256, plan: preApply }) });
  assert.equal(ready.state, 'READY');
  assert.equal(ready.mutation, false);
  assert.equal((await run(inspect(WITHDRAW), { root: ROOT, inspectLive: liveFor(WITHDRAW, { sha256: entry.accepted_sha256 }) })).state, 'ALREADY_ACCEPTED');
  for (const other of [entry.live_sha256, 'c'.repeat(64)]) {
    await assert.rejects(
      run(inspect(WITHDRAW), { root: ROOT, inspectLive: liveFor(WITHDRAW, { sha256: other }) }),
      (error) => error.code === CODES.SOURCE_RECONCILIATION_REQUIRED,
    );
  }
  // Apply as it stood (dry, the pre-apply plan): no hold, so it passes the gates from the live bytes with no mutation and one
  // receipt, REPLACE only.
  const plan = structuredClone(preApply);
  const { deps, calls } = applyDeps(WITHDRAW, { sha256: entry.live_sha256, plan });
  const result = await run(applyEnv(WITHDRAW, { CHECKSOPS_EXPECTED_LIVE_MEMBER_SHA256: entry.live_sha256 }), { ...deps, plan });
  assert.equal(result.mutation, false);
  assert.deepEqual(calls.receipt.owned_member_ops, { replace: [WITHDRAW], add: [] });
  assert.ok(PLAN.do_not_overlay.includes('index.mjs'));
  assert.ok(!fs.readFileSync(path.join(API, 'index.mjs'), 'utf8').includes('moov-wallet-withdraw'));
});

test('Delete Check keeps charges (2026-11-16): workflow.mjs REPLACEs the homeowner timeline applied bytes, held on SQL 169 (recorded live), importing money-write-flag.mjs; production run 43958640422 applied it', async () => {
  const MEMBER = 'workflow.mjs';
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, DELETE_KEEP_CHARGES_REL), 'utf8'));
  // The bytes this record applied; main has since moved on to the deposit-queue plan's bytes (planning only).
  const accepted = keepChargesAppliedBytes();
  assert.notEqual(accepted, sha(`aws/functions/api/${MEMBER}`));
  assert.equal(manifest.workstream_id, 'delete-check-keep-charges-api');
  assert.equal(manifest.deploy_authorized, false);
  assert.match(manifest.authorization, /^Pending owner review \(2026-11-16\)/);
  assert.equal(manifest.live_lambda, FUNCTION_NAME);
  for (const evidence of ['Delete, keep charge (Recommended)', 'build the delete-check change', 'SQL 169', '#1950', '43923431127', 'money-write flag', 'billing_events_kept']) {
    assert.ok(manifest.notes.includes(evidence), evidence);
  }
  assert.deepEqual(manifest.members, { [MEMBER]: { live_sha256: WORKFLOW_TIMELINE_APPLIED, accepted_sha256: accepted, operation: 'replace', previous_manifest: TIMELINE_ENDORSEMENT_APPLIED_REL } });
  // It starts from the bytes the homeowner timeline record applied (still live: no rebuild section lists workflow.mjs).
  assert.equal(JSON.parse(fs.readFileSync(path.join(ROOT, TIMELINE_ENDORSEMENT_APPLIED_REL), 'utf8')).members[MEMBER].accepted_sha256, WORKFLOW_TIMELINE_APPLIED);
  assert.notEqual(accepted, WORKFLOW_TIMELINE_APPLIED);
  // Applied 2026-11-16 on main e81328645 (owner "DEPLOY workflow.mjs TO PRODUCTION"): the applied record chains the member to
  // the planning manifest; the row expects main's bytes and names it. keepChargesRecordPre restates the plan before the apply.
  const record = JSON.parse(fs.readFileSync(path.join(ROOT, DELETE_KEEP_CHARGES_APPLIED_REL), 'utf8'));
  assert.equal(record.workstream_id, 'delete-check-keep-charges-api-applied');
  assert.equal(record.deploy_authorized, false);
  assert.match(record.authorization, /^Record only \(2026-11-16\)/);
  assert.equal(record.live_lambda, FUNCTION_NAME);
  assert.deepEqual(record.members, { [MEMBER]: { live_sha256: accepted, accepted_sha256: accepted, operation: 'replace', previous_manifest: DELETE_KEEP_CHARGES_REL } });
  for (const runId of ['43943414468', '43957615067', '43957842556', '43958032690', '43958153894', '43958925142', '43958463313', '43958640422', '43958924860']) {
    assert.match(record.notes, new RegExp(`\\b${runId}\\b`), runId);
    assert.match(PLAN.notes, new RegExp(runId), runId);
  }
  for (const text of ['e81328645bbcc9755e5e9693e07a769b92349b9e', '"DEPLOY workflow.mjs TO PRODUCTION"', 'efd1147c-3134-43c2-9e23-17fdc50a13d6',
    'd39bc799-8d17-45fc-8cf8-4144b6cd8a24', 'KsKuydSyUOdyH2DUUF3T32mXO99XFk6HuIoeCJS6pWo=', 'VERIFIED', 'errors []', 'index.mjs is untouched', 'Not verified by this record']) {
    assert.ok(record.notes.includes(text), text);
  }
  assert.ok(PLAN.notes.includes(`Recorded in ${DELETE_KEEP_CHARGES_APPLIED_REL}. The row expects the applied bytes and names the delete check keep-charges applied record; its hold, SQL 169, is recorded live.`));
  // The row has moved on to the deposit-queue REPLACE (applied 2026-11-17): before that apply it expected the bytes this
  // record applied, as that REPLACE's starting point (depositQueueRecordPre); its planning manifest chains back to this record.
  assert.deepEqual(PLAN.members[MEMBER], CHECKALT_NOT_TAKEN_ROW());
  const depositPre = depositQueueRecordPre(structuredClone(PLAN));
  assert.equal(depositPre.members[MEMBER].expected_live_sha256, accepted);
  assert.equal(JSON.parse(fs.readFileSync(path.join(ROOT, DELETE_DEPOSIT_QUEUE_REL), 'utf8')).members[MEMBER].previous_manifest, DELETE_KEEP_CHARGES_APPLIED_REL);
  const preApply = keepChargesRecordPre(structuredClone(PLAN));
  assert.deepEqual(preApply.members[MEMBER], KEEP_CHARGES_PLANNING_ROW());
  assert.ok(PLAN.notes.includes('Delete Check keeps charges (2026-11-16'));
  // SQL 169 is recorded live in production (its applied pin, record #1950) and in staging (run 43923431127).
  const pre = PLAN.sql_prerequisites[SQL169_FILE];
  assert.equal(pre.verified_live, true);
  const applied = JSON.parse(fs.readFileSync(path.join(ROOT, 'ops/deployment-guard/sql169-check-billing-events-keep-charge-on-check-delete-production-apply.json'), 'utf8')).applied;
  assert.equal(applied.result, 'applied');
  assert.ok(pre.evidence.includes(`SSM ${applied.apply_ssm_command_id}`));
  assert.ok(pre.evidence.includes(applied.one_use_id));
  assert.ok(pre.evidence.includes('#1950'));
  const staging = JSON.parse(fs.readFileSync(path.join(ROOT, 'ops/deployment-guard/staging-sql-live.json'), 'utf8')).sql[SQL169_FILE];
  assert.equal(staging.verified_live, true);
  assert.match(staging.evidence, /run 43923431127/);
  // SQL 121, its earlier hold, stays recorded live.
  assert.equal(PLAN.sql_prerequisites[SQL121_FILE].verified_live, true);
  // It imports the money-write flag module, which comes earlier in plan order and is live in production at main's bytes
  // (the fourth production rebuild, history[3], ADDed it; the plan row stays the 2026-10-31 ADD).
  const ADD = 'money-write-flag.mjs';
  assert.ok(localImports(fs.readFileSync(path.join(API, MEMBER), 'utf8'), MEMBER).includes(ADD));
  assert.ok(PLAN.order.indexOf(ADD) < PLAN.order.indexOf(MEMBER));
  assert.equal(PLAN.members[ADD].accepted_sha256, sha(`aws/functions/api/${ADD}`));
  const rebuild = JSON.parse(fs.readFileSync(path.join(ROOT, 'ops/deployment-guard/lambda-rebuild-plan.json'), 'utf8'));
  assert.equal(rebuild.environments.production.history[3].status, 'applied');
  assert.equal(rebuild.environments.production.history[3].added[ADD], sha(`aws/functions/api/${ADD}`));
  // workflow-delete-check.mjs stays out of the overlay.
  assert.ok(PLAN.do_not_overlay.includes('workflow-delete-check.mjs'));
  assert.equal(resolvePlannedMember(MEMBER, { root: ROOT, plan: PLAN }).ok, true);
  const inspect = { ...ENV, CHECKSOPS_PRODUCTION_DEPLOY_MODE: 'inspect', CHECKSOPS_PRODUCTION_OVERLAY_MEMBER: MEMBER };
  // Inspect: before the apply READY on the homeowner timeline applied bytes (production inspect run 43958463313, replayed on
  // the pre-apply plan); the applied bytes were the deposit-queue REPLACE's starting point (READY on the plan before that
  // apply) and are a reconciliation stop since it (2026-11-17), main's bytes ALREADY_ACCEPTED, anything else a stop.
  const ready = await run(inspect, { root: ROOT, plan: preApply, inspectLive: liveFor(MEMBER, { sha256: WORKFLOW_TIMELINE_APPLIED, plan: preApply }) });
  assert.equal(ready.state, 'READY');
  assert.equal(ready.mutation, false);
  assert.equal((await run(inspect, { root: ROOT, plan: depositPre, inspectLive: liveFor(MEMBER, { sha256: accepted, plan: depositPre }) })).state, 'READY');
  assert.equal((await run(inspect, { root: ROOT, inspectLive: liveFor(MEMBER, { sha256: sha(`aws/functions/api/${MEMBER}`) }) })).state, 'ALREADY_ACCEPTED');
  for (const other of [accepted, WORKFLOW_TIMELINE_APPLIED, 'd'.repeat(64)]) {
    await assert.rejects(
      run(inspect, { root: ROOT, inspectLive: liveFor(MEMBER, { sha256: other }) }),
      (error) => error.code === CODES.SOURCE_RECONCILIATION_REQUIRED,
    );
  }
  // The apply as it stood (the pre-apply plan) waited for SQL 169: with it recorded not live, the apply is refused.
  const held = structuredClone(preApply);
  held.sql_prerequisites[SQL169_FILE] = { ...pre, verified_live: false, evidence: null };
  await assert.rejects(
    run(applyEnv(MEMBER, { CHECKSOPS_EXPECTED_LIVE_MEMBER_SHA256: WORKFLOW_TIMELINE_APPLIED }), applyDeps(MEMBER, { plan: held }).deps),
    (error) => error.code === CODES.PRODUCTION_APPROVAL_REQUIRED && error.details.sql_before === SQL169_FILE,
  );
});

test('Delete Check deposit queue (2026-11-17): workflow.mjs REPLACEs the keep-charges applied bytes, hold unchanged (SQL 169, recorded live), no new import; production run 43997883052 applied it', async () => {
  const MEMBER = 'workflow.mjs';
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, DELETE_DEPOSIT_QUEUE_REL), 'utf8'));
  // The bytes this record applied; main has since moved on to the refusal-message plan's bytes (planning only).
  const accepted = depositQueueAppliedBytes();
  assert.notEqual(accepted, sha(`aws/functions/api/${MEMBER}`));
  const live = keepChargesAppliedBytes();
  assert.equal(manifest.workstream_id, 'delete-check-deposit-queue-api');
  assert.equal(manifest.deploy_authorized, false);
  assert.match(manifest.authorization, /^Pending owner review \(2026-11-17\)/);
  assert.equal(manifest.live_lambda, FUNCTION_NAME);
  for (const evidence of ['owner 2026-11-17', 'never left the deposit queue', 'pending_assignment', 'prepare_deposit', 'deposit_queue_removed',
    'deposit_provider_attempts', 'deposit_exceptions', 'deposit_webhook_events', 'deposit_escalation_events', 'deposit_attachments',
    'deposit_cleanup_denied', 'deposit_cleanup_incomplete', 'Not verified', '43958640422', '43958924860', 'index.mjs is untouched', 'Planning only']) {
    assert.ok(manifest.notes.includes(evidence), evidence);
  }
  assert.ok(manifest.notes.includes(`workflow.mjs ${live.slice(0, 8)} -> ${accepted.slice(0, 8)}`));
  assert.deepEqual(manifest.members, { [MEMBER]: { live_sha256: live, accepted_sha256: accepted, operation: 'replace', previous_manifest: DELETE_KEEP_CHARGES_APPLIED_REL } });
  assert.notEqual(accepted, live);
  // It starts from the bytes the keep-charges record applied and verified live (no rebuild section lists workflow.mjs).
  const keepRecord = JSON.parse(fs.readFileSync(path.join(ROOT, DELETE_KEEP_CHARGES_APPLIED_REL), 'utf8'));
  assert.deepEqual(keepRecord.members[MEMBER], { live_sha256: live, accepted_sha256: live, operation: 'replace', previous_manifest: DELETE_KEEP_CHARGES_REL });
  // Applied 2026-11-17 on main 964d339ec (owner "DEPLOY workflow.mjs TO PRODUCTION"): the applied record chains the member to
  // the planning manifest; the row expects main's bytes and names it. depositQueueRecordPre restates the plan before the apply.
  const record = JSON.parse(fs.readFileSync(path.join(ROOT, DELETE_DEPOSIT_QUEUE_APPLIED_REL), 'utf8'));
  assert.equal(record.workstream_id, 'delete-check-deposit-queue-api-applied');
  assert.equal(record.deploy_authorized, false);
  assert.match(record.authorization, /^Record only \(2026-11-17\)/);
  assert.equal(record.live_lambda, FUNCTION_NAME);
  assert.deepEqual(record.members, { [MEMBER]: { live_sha256: accepted, accepted_sha256: accepted, operation: 'replace', previous_manifest: DELETE_DEPOSIT_QUEUE_REL } });
  for (const runId of ['43996198165', '43996450013', '43996636614', '43997635806', '43997883052', '43998074499']) {
    assert.match(record.notes, new RegExp(`\\b${runId}\\b`), runId);
    assert.match(PLAN.notes, new RegExp(runId), runId);
  }
  for (const text of ['964d339ec5b2c7e18f4f37b24188e8b97ee5d238', '"the API staging overlay"', '"DEPLOY workflow.mjs TO PRODUCTION"', '6d6b3cd7-2f27-4b56-ab50-78aec85848ac',
    'd00257c3-d5cd-4e3d-9c96-ca0997dffba3', 'cQKr48bneW52pHHiWeJA65QnZUc17sbFYgGV7GQxU9o=', 'VERIFIED', 'ALREADY_ACCEPTED', 'errors []', 'index.mjs is untouched', 'Not verified by this record']) {
    assert.ok(record.notes.includes(text), text);
  }
  assert.ok(PLAN.notes.includes(`Recorded in ${DELETE_DEPOSIT_QUEUE_APPLIED_REL}. The row expects the applied bytes and names the delete check deposit queue applied record; its hold, SQL 169, is recorded live.`));
  assert.deepEqual(PLAN.members[MEMBER], CHECKALT_NOT_TAKEN_ROW());
  const preApply = depositQueueRecordPre(structuredClone(PLAN));
  assert.deepEqual(preApply.members[MEMBER], DEPOSIT_QUEUE_PLANNING_ROW());
  assert.ok(PLAN.notes.includes(`Delete Check deposit queue (2026-11-17, planning only): workflow.mjs REPLACE ${live.slice(0, 8)} -> ${accepted.slice(0, 8)}`));
  assert.ok(PLAN.notes.includes(`Manifest ${DELETE_DEPOSIT_QUEUE_REL}. Nothing deployed.`));
  // The hold is unchanged and recorded live: these bytes still rely on SQL 169's SET NULL, and need no SQL of their own.
  assert.equal(PLAN.sql_prerequisites[SQL169_FILE].verified_live, true);
  // The two helpers live in workflow.mjs itself: its local imports are the keep-charges bytes' (nothing new to overlay first).
  const source = fs.readFileSync(path.join(API, MEMBER), 'utf8');
  for (const name of ['planDepositQueueForCheckDelete', 'removeDepositQueueForCheckDelete', 'depositQueueProgress', 'DEPOSIT_QUEUE_RELATED_BLOCKERS']) {
    assert.match(source, new RegExp(`export (async function|const) ${name}\\b`), name);
  }
  for (const dep of localImports(source, MEMBER)) {
    assert.ok(PLAN.do_not_overlay.includes(dep) || !PLAN.members[dep] || PLAN.order.indexOf(dep) < PLAN.order.indexOf(MEMBER) || PLAN.members[dep].operation !== 'add', dep);
  }
  // workflow-delete-check.mjs follows the rule by importing the helpers and stays out of the overlay.
  assert.ok(PLAN.do_not_overlay.includes('workflow-delete-check.mjs'));
  const parity = fs.readFileSync(path.join(API, 'workflow-delete-check.mjs'), 'utf8');
  assert.match(parity, /planDepositQueueForCheckDelete,\n\s+removeDepositQueueForCheckDelete,\n\s+settleBillingEventsForCheckDelete,\n\} from '\.\/workflow\.mjs'/);
  assert.equal(resolvePlannedMember(MEMBER, { root: ROOT, plan: PLAN }).ok, true);
  const inspect = { ...ENV, CHECKSOPS_PRODUCTION_DEPLOY_MODE: 'inspect', CHECKSOPS_PRODUCTION_OVERLAY_MEMBER: MEMBER };
  // Inspect: before the apply READY on the keep-charges applied bytes (production inspect run 43997635806, replayed on the
  // pre-apply plan); now ALREADY_ACCEPTED on main's (re-inspect run 43998074499), and the pre-apply bytes, or anything else, a stop.
  const ready = await run(inspect, { root: ROOT, plan: preApply, inspectLive: liveFor(MEMBER, { sha256: live, plan: preApply }) });
  assert.equal(ready.state, 'READY');
  assert.equal(ready.mutation, false);
  // The applied bytes were the refusal-message REPLACE's starting point (READY on the plan before that apply) and are a
  // reconciliation stop since it (2026-11-17); main's bytes ALREADY_ACCEPTED.
  const reachedPre = reachedMessageRecordPre(structuredClone(PLAN));
  assert.equal((await run(inspect, { root: ROOT, plan: reachedPre, inspectLive: liveFor(MEMBER, { sha256: accepted, plan: reachedPre }) })).state, 'READY');
  assert.equal((await run(inspect, { root: ROOT, inspectLive: liveFor(MEMBER, { sha256: sha(`aws/functions/api/${MEMBER}`) }) })).state, 'ALREADY_ACCEPTED');
  for (const other of [accepted, live, WORKFLOW_TIMELINE_APPLIED, 'e'.repeat(64)]) {
    await assert.rejects(
      run(inspect, { root: ROOT, inspectLive: liveFor(MEMBER, { sha256: other }) }),
      (error) => error.code === CODES.SOURCE_RECONCILIATION_REQUIRED,
    );
  }
  // The apply as it stood (the pre-apply plan) waited for SQL 169: with it recorded not live, the apply is refused.
  const held = structuredClone(preApply);
  held.sql_prerequisites[SQL169_FILE] = { ...PLAN.sql_prerequisites[SQL169_FILE], verified_live: false, evidence: null };
  await assert.rejects(
    run(applyEnv(MEMBER, { CHECKSOPS_EXPECTED_LIVE_MEMBER_SHA256: live }), applyDeps(MEMBER, { plan: held }).deps),
    (error) => error.code === CODES.PRODUCTION_APPROVAL_REQUIRED && error.details.sql_before === SQL169_FILE,
  );
});

test('Delete Check refusal message (2026-11-17): workflow.mjs REPLACEs the deposit-queue applied bytes, hold unchanged (SQL 169, recorded live), no new import; production run 44093405113 applied it', async () => {
  const MEMBER = 'workflow.mjs';
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, DELETE_REACHED_MESSAGE_REL), 'utf8'));
  // The bytes this record applied; main has since moved on to the assigned-deposit plan's bytes (planning only).
  const accepted = reachedMessageAppliedBytes();
  assert.notEqual(accepted, sha(`aws/functions/api/${MEMBER}`));
  const live = depositQueueAppliedBytes();
  assert.equal(manifest.workstream_id, 'delete-check-reached-message-api');
  assert.equal(manifest.deploy_authorized, false);
  assert.match(manifest.authorization, /^Pending owner review \(2026-11-17\)/);
  assert.equal(manifest.live_lambda, FUNCTION_NAME);
  for (const evidence of ['owner 2026-11-17', '(deposit_items)', 'describeDepositQueueProgress', 'status provider_assigned; set: batch_id, provider',
    'no stored value', 'the same records are refused', '43997883052', '43998074499', 'index.mjs is untouched', 'Planning only']) {
    assert.ok(manifest.notes.includes(evidence), evidence);
  }
  assert.ok(manifest.notes.includes(`workflow.mjs ${live.slice(0, 8)} -> ${accepted.slice(0, 8)}`));
  assert.deepEqual(manifest.members, { [MEMBER]: { live_sha256: live, accepted_sha256: accepted, operation: 'replace', previous_manifest: DELETE_DEPOSIT_QUEUE_APPLIED_REL } });
  assert.notEqual(accepted, live);
  // Applied 2026-11-17 on main 0c36e4066 (owner "DEPLOY workflow.mjs TO PRODUCTION"): the applied record chains the member to
  // the planning manifest; the row expects main's bytes and names it. reachedMessageRecordPre restates the plan before the apply.
  const record = JSON.parse(fs.readFileSync(path.join(ROOT, DELETE_REACHED_MESSAGE_APPLIED_REL), 'utf8'));
  assert.equal(record.workstream_id, 'delete-check-reached-message-api-applied');
  assert.equal(record.deploy_authorized, false);
  assert.match(record.authorization, /^Record only \(2026-11-17\)/);
  assert.equal(record.live_lambda, FUNCTION_NAME);
  assert.deepEqual(record.members, { [MEMBER]: { live_sha256: accepted, accepted_sha256: accepted, operation: 'replace', previous_manifest: DELETE_REACHED_MESSAGE_REL } });
  for (const runId of ['44091846060', '44092164251', '44092444673', '44093091193', '44093405113', '44093709935']) {
    assert.match(record.notes, new RegExp(`\\b${runId}\\b`), runId);
    assert.match(PLAN.notes, new RegExp(runId), runId);
  }
  for (const text of ['0c36e40664edc4cef653ca2a48a932c10a174bbe', '"run the API staging overlay"', '"DEPLOY workflow.mjs TO PRODUCTION"', 'd00257c3-d5cd-4e3d-9c96-ca0997dffba3',
    'f6bfd74d-2d3b-4a2a-b3d9-15d99892e255', 'Q62pODPcv8HPJZOdon/dWEkduFk5cEsFOLLC2CSTjMM=', 'VERIFIED', 'ALREADY_ACCEPTED', 'errors []', 'index.mjs is untouched', 'Not verified by this record']) {
    assert.ok(record.notes.includes(text), text);
  }
  assert.ok(PLAN.notes.includes(`Recorded in ${DELETE_REACHED_MESSAGE_APPLIED_REL}. The row expects the applied bytes and names the delete check refusal message applied record; its hold, SQL 169, is recorded live.`));
  assert.deepEqual(PLAN.members[MEMBER], CHECKALT_NOT_TAKEN_ROW());
  const preApply = reachedMessageRecordPre(structuredClone(PLAN));
  assert.deepEqual(preApply.members[MEMBER], REACHED_MESSAGE_PLANNING_ROW());
  assert.ok(PLAN.notes.includes(`Delete Check refusal message (2026-11-17, planning only): workflow.mjs REPLACE ${live.slice(0, 8)} -> ${accepted.slice(0, 8)}`));
  assert.ok(PLAN.notes.includes(`Manifest ${DELETE_REACHED_MESSAGE_REL}. Nothing deployed.`));
  assert.equal(PLAN.sql_prerequisites[SQL169_FILE].verified_live, true);
  // Only the message changes: the helper is in workflow.mjs itself, and the handler adds it to the deposit_items refusal.
  const source = fs.readFileSync(path.join(API, MEMBER), 'utf8');
  assert.match(source, /export const describeDepositQueueProgress = \(reached\) =>/);
  assert.match(source, /Its deposit record went beyond the deposit queue \(\$\{describeDepositQueueProgress\(depositQueue\.reached\)\}\)\./);
  for (const dep of localImports(source, MEMBER)) {
    assert.ok(PLAN.do_not_overlay.includes(dep) || !PLAN.members[dep] || PLAN.order.indexOf(dep) < PLAN.order.indexOf(MEMBER) || PLAN.members[dep].operation !== 'add', dep);
  }
  assert.ok(PLAN.do_not_overlay.includes('workflow-delete-check.mjs'));
  assert.equal(resolvePlannedMember(MEMBER, { root: ROOT, plan: PLAN }).ok, true);
  const inspect = { ...ENV, CHECKSOPS_PRODUCTION_DEPLOY_MODE: 'inspect', CHECKSOPS_PRODUCTION_OVERLAY_MEMBER: MEMBER };
  // Inspect: before the apply READY on the deposit-queue applied bytes (production inspect run 44093091193, replayed on the
  // pre-apply plan); now ALREADY_ACCEPTED on main's (re-inspect run 44093709935), and the pre-apply bytes, or anything else, a stop.
  const ready = await run(inspect, { root: ROOT, plan: preApply, inspectLive: liveFor(MEMBER, { sha256: live, plan: preApply }) });
  assert.equal(ready.state, 'READY');
  assert.equal(ready.mutation, false);
  // The applied bytes were the assigned-deposit REPLACE's starting point (READY on the plan before that apply) and are a
  // reconciliation stop since it (2026-11-17); main's bytes ALREADY_ACCEPTED.
  const assignedPre = assignedDepositRecordPre(structuredClone(PLAN));
  assert.equal((await run(inspect, { root: ROOT, plan: assignedPre, inspectLive: liveFor(MEMBER, { sha256: accepted, plan: assignedPre }) })).state, 'READY');
  assert.equal((await run(inspect, { root: ROOT, inspectLive: liveFor(MEMBER, { sha256: sha(`aws/functions/api/${MEMBER}`) }) })).state, 'ALREADY_ACCEPTED');
  for (const other of [accepted, live, keepChargesAppliedBytes(), WORKFLOW_TIMELINE_APPLIED, 'f'.repeat(64)]) {
    await assert.rejects(
      run(inspect, { root: ROOT, inspectLive: liveFor(MEMBER, { sha256: other }) }),
      (error) => error.code === CODES.SOURCE_RECONCILIATION_REQUIRED,
    );
  }
  // The apply as it stood (the pre-apply plan) waited for SQL 169: with it recorded not live, the apply is refused.
  const held = structuredClone(preApply);
  held.sql_prerequisites[SQL169_FILE] = { ...PLAN.sql_prerequisites[SQL169_FILE], verified_live: false, evidence: null };
  await assert.rejects(
    run(applyEnv(MEMBER, { CHECKSOPS_EXPECTED_LIVE_MEMBER_SHA256: live }), applyDeps(MEMBER, { plan: held }).deps),
    (error) => error.code === CODES.PRODUCTION_APPROVAL_REQUIRED && error.details.sql_before === SQL169_FILE,
  );
});

test('Delete Check assigned deposit record (2026-11-17): workflow.mjs REPLACEs the refusal-message applied bytes, hold unchanged (SQL 169, recorded live), no new import; production run 44103825531 applied it', async () => {
  const MEMBER = 'workflow.mjs';
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, DELETE_ASSIGNED_DEPOSIT_REL), 'utf8'));
  // The bytes this record applied; main has since moved on to the Check Alt plan's bytes (planning only).
  const accepted = assignedDepositAppliedBytes();
  assert.notEqual(accepted, sha(`aws/functions/api/${MEMBER}`));
  const live = reachedMessageAppliedBytes();
  assert.equal(manifest.workstream_id, 'delete-check-assigned-deposit-api');
  assert.equal(manifest.deploy_authorized, false);
  assert.match(manifest.authorization, /^Pending owner review \(2026-11-17\)/);
  assert.equal(manifest.live_lambda, FUNCTION_NAME);
  for (const evidence of ['owner 2026-11-17', 'status provider_assigned; set: batch_id, provider', '"still cant delete"', 'depositBlockingProgress', 'depositBatchProgress',
    'assign_provider', 'the batch row stays (never deleted)', 'deposit_batches_adjusted', 'Its deposit batch is no longer open', '44093405113', '44093709935',
    'index.mjs is untouched', 'Not verified', 'Planning only']) {
    assert.ok(manifest.notes.includes(evidence), evidence);
  }
  assert.ok(manifest.notes.includes(`workflow.mjs ${live.slice(0, 8)} -> ${accepted.slice(0, 8)}`));
  assert.deepEqual(manifest.members, { [MEMBER]: { live_sha256: live, accepted_sha256: accepted, operation: 'replace', previous_manifest: DELETE_REACHED_MESSAGE_APPLIED_REL } });
  assert.notEqual(accepted, live);
  // Applied 2026-11-17 on main a9b5b91e0 (owner "DEPLOY workflow.mjs TO PRODUCTION"): the applied record chains the member to
  // the planning manifest; the row expects main's bytes and names it. assignedDepositRecordPre restates the plan before the apply.
  const record = JSON.parse(fs.readFileSync(path.join(ROOT, DELETE_ASSIGNED_DEPOSIT_APPLIED_REL), 'utf8'));
  assert.equal(record.workstream_id, 'delete-check-assigned-deposit-api-applied');
  assert.equal(record.deploy_authorized, false);
  assert.match(record.authorization, /^Record only \(2026-11-17\)/);
  assert.equal(record.live_lambda, FUNCTION_NAME);
  assert.deepEqual(record.members, { [MEMBER]: { live_sha256: accepted, accepted_sha256: accepted, operation: 'replace', previous_manifest: DELETE_ASSIGNED_DEPOSIT_REL } });
  for (const runId of ['44101961075', '44102271721', '44102536164', '44103524267', '44103825531', '44104153669']) {
    assert.match(record.notes, new RegExp(`\\b${runId}\\b`), runId);
    assert.match(PLAN.notes, new RegExp(runId), runId);
  }
  for (const text of ['a9b5b91e0b8ba26ed6e7248a121a79ec2d176370', '"run the API staging overlay"', '"DEPLOY workflow.mjs TO PRODUCTION"', 'f6bfd74d-2d3b-4a2a-b3d9-15d99892e255',
    'f4d349cc-3213-473e-9b3b-b415624efc9b', 'svKL0Zeq7fLj46W+RTXYWjodPiEKw9Jv6Ohj+MRebjk=', 'VERIFIED', 'ALREADY_ACCEPTED', 'errors []', 'index.mjs is untouched', 'Not verified by this record']) {
    assert.ok(record.notes.includes(text), text);
  }
  assert.ok(PLAN.notes.includes(`Recorded in ${DELETE_ASSIGNED_DEPOSIT_APPLIED_REL}. The row expects the applied bytes and names the delete check assigned deposit applied record; its hold, SQL 169, is recorded live.`));
  assert.deepEqual(PLAN.members[MEMBER], CHECKALT_NOT_TAKEN_ROW());
  const preApply = assignedDepositRecordPre(structuredClone(PLAN));
  assert.deepEqual(preApply.members[MEMBER], ASSIGNED_DEPOSIT_PLANNING_ROW());
  assert.ok(PLAN.notes.includes(`Delete Check assigned deposit record (2026-11-17, planning only): workflow.mjs REPLACE ${live.slice(0, 8)} -> ${accepted.slice(0, 8)}`));
  assert.ok(PLAN.notes.includes(`Manifest ${DELETE_ASSIGNED_DEPOSIT_REL}. Nothing deployed.`));
  assert.equal(PLAN.sql_prerequisites[SQL169_FILE].verified_live, true);
  // The rule lives in workflow.mjs itself: assigned-only progress, the batch test, the totals update, and no batch delete.
  const source = fs.readFileSync(path.join(API, MEMBER), 'utf8');
  assert.match(source, /export const DEPOSIT_ASSIGNED_ONLY_PROGRESS = Object\.freeze\(\['status:provider_assigned', 'batch_id', 'provider'\]\);/);
  assert.match(source, /export const depositBlockingProgress = \(row\) =>/);
  assert.match(source, /export const depositBatchProgress = \(batch\) =>/);
  assert.match(source, /UPDATE public\.deposit_batches b\n\s+SET total_items = GREATEST\(b\.total_items - 1, 0\)/);
  assert.match(source, /WHERE b\.id = \$1::uuid AND b\.status = 'open' AND b\.submitted_at IS NULL AND b\.cleared_at IS NULL/);
  assert.doesNotMatch(source, /DELETE FROM public\.deposit_batches/);
  assert.match(source, /a\.action IN \('prepare_deposit', 'assign_provider'\)/);
  for (const dep of localImports(source, MEMBER)) {
    assert.ok(PLAN.do_not_overlay.includes(dep) || !PLAN.members[dep] || PLAN.order.indexOf(dep) < PLAN.order.indexOf(MEMBER) || PLAN.members[dep].operation !== 'add', dep);
  }
  assert.ok(PLAN.do_not_overlay.includes('workflow-delete-check.mjs'));
  assert.equal(resolvePlannedMember(MEMBER, { root: ROOT, plan: PLAN }).ok, true);
  const inspect = { ...ENV, CHECKSOPS_PRODUCTION_DEPLOY_MODE: 'inspect', CHECKSOPS_PRODUCTION_OVERLAY_MEMBER: MEMBER };
  // Inspect: before the apply READY on the refusal-message applied bytes (production inspect run 44103524267, replayed on the
  // pre-apply plan); now ALREADY_ACCEPTED on main's (re-inspect run 44104153669), and the pre-apply bytes, or anything else, a stop.
  const ready = await run(inspect, { root: ROOT, plan: preApply, inspectLive: liveFor(MEMBER, { sha256: live, plan: preApply }) });
  assert.equal(ready.state, 'READY');
  assert.equal(ready.mutation, false);
  // The applied bytes were the Check Alt REPLACE's starting point (READY on the plan before that apply) and are a
  // reconciliation stop since it (2026-11-17); main's bytes ALREADY_ACCEPTED.
  const checkAltPre = checkAltNotTakenRecordPre(structuredClone(PLAN));
  assert.equal((await run(inspect, { root: ROOT, plan: checkAltPre, inspectLive: liveFor(MEMBER, { sha256: accepted, plan: checkAltPre }) })).state, 'READY');
  assert.equal((await run(inspect, { root: ROOT, inspectLive: liveFor(MEMBER, { sha256: sha(`aws/functions/api/${MEMBER}`) }) })).state, 'ALREADY_ACCEPTED');
  for (const other of [accepted, live, depositQueueAppliedBytes(), keepChargesAppliedBytes(), WORKFLOW_TIMELINE_APPLIED, 'a'.repeat(64)]) {
    await assert.rejects(
      run(inspect, { root: ROOT, inspectLive: liveFor(MEMBER, { sha256: other }) }),
      (error) => error.code === CODES.SOURCE_RECONCILIATION_REQUIRED,
    );
  }
  // The apply as it stood (the pre-apply plan) waited for SQL 169: with it recorded not live, the apply is refused.
  const held = structuredClone(preApply);
  held.sql_prerequisites[SQL169_FILE] = { ...PLAN.sql_prerequisites[SQL169_FILE], verified_live: false, evidence: null };
  await assert.rejects(
    run(applyEnv(MEMBER, { CHECKSOPS_EXPECTED_LIVE_MEMBER_SHA256: live }), applyDeps(MEMBER, { plan: held }).deps),
    (error) => error.code === CODES.PRODUCTION_APPROVAL_REQUIRED && error.details.sql_before === SQL169_FILE,
  );
});

test('Delete Check Check Alt record not taken (2026-11-17): workflow.mjs REPLACEs the assigned-deposit applied bytes, hold unchanged (SQL 169, recorded live), no new import; production run 44114061250 applied it', async () => {
  const MEMBER = 'workflow.mjs';
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, DELETE_CHECKALT_NOT_TAKEN_REL), 'utf8'));
  const accepted = sha(`aws/functions/api/${MEMBER}`);
  const live = assignedDepositAppliedBytes();
  assert.equal(manifest.workstream_id, 'delete-check-checkalt-not-taken-api');
  assert.equal(manifest.deploy_authorized, false);
  assert.match(manifest.authorization, /^Pending owner review \(2026-11-17\)/);
  assert.equal(manifest.live_lambda, FUNCTION_NAME);
  for (const evidence of ['owner 2026-11-17', '"Stil can\'t delete checkalt_deposits"', '"We tried to deposit but the image wasn\'t accepted"', 'checkAltDepositProgress',
    'planCheckAltDepositsForCheckDelete', 'ON DELETE CASCADE', 'checkalt_deposits_removed', 'wallet_funding_queue', 'Check Alt took this deposit or may have',
    '44103825531', '44104153669', 'index.mjs is untouched', 'Not verified', 'Planning only']) {
    assert.ok(manifest.notes.includes(evidence), evidence);
  }
  assert.ok(manifest.notes.includes(`workflow.mjs ${live.slice(0, 8)} -> ${accepted.slice(0, 8)}`));
  assert.deepEqual(manifest.members, { [MEMBER]: { live_sha256: live, accepted_sha256: accepted, operation: 'replace', previous_manifest: DELETE_ASSIGNED_DEPOSIT_APPLIED_REL } });
  assert.notEqual(accepted, live);
  // Applied 2026-11-17 on main d07c1aaf7 (owner "DEPLOY workflow.mjs TO PRODUCTION"): the applied record chains the member to
  // the planning manifest; the row expects main's bytes and names it. checkAltNotTakenRecordPre restates the plan before the apply.
  const record = JSON.parse(fs.readFileSync(path.join(ROOT, DELETE_CHECKALT_NOT_TAKEN_APPLIED_REL), 'utf8'));
  assert.equal(record.workstream_id, 'delete-check-checkalt-not-taken-api-applied');
  assert.equal(record.deploy_authorized, false);
  assert.match(record.authorization, /^Record only \(2026-11-17\)/);
  assert.equal(record.live_lambda, FUNCTION_NAME);
  assert.deepEqual(record.members, { [MEMBER]: { live_sha256: accepted, accepted_sha256: accepted, operation: 'replace', previous_manifest: DELETE_CHECKALT_NOT_TAKEN_REL } });
  for (const runId of ['44112635478', '44112953362', '44113237598', '44113710412', '44114061250', '44114386188']) {
    assert.match(record.notes, new RegExp(`\\b${runId}\\b`), runId);
    assert.match(PLAN.notes, new RegExp(runId), runId);
  }
  for (const text of ['d07c1aaf7bbceadfe08b79b9d79282920bc78cec', '"run the API staging overlay"', '"DEPLOY workflow.mjs TO PRODUCTION"', 'f4d349cc-3213-473e-9b3b-b415624efc9b',
    'ec669170-3bc4-418d-ba9b-c66ab20eb3c4', 'B9zvTiOUXAEPuhVBmx6Q7WvHDYyeymK8Uebbg/LD3Vs=', 'VERIFIED', 'ALREADY_ACCEPTED', 'errors []', 'index.mjs is untouched', 'Not verified by this record']) {
    assert.ok(record.notes.includes(text), text);
  }
  assert.ok(PLAN.notes.includes(`Recorded in ${DELETE_CHECKALT_NOT_TAKEN_APPLIED_REL}. The row expects the applied bytes and names the delete check Check Alt not taken applied record; its hold, SQL 169, is recorded live.`));
  assert.deepEqual(PLAN.members[MEMBER], CHECKALT_NOT_TAKEN_ROW());
  const preApply = checkAltNotTakenRecordPre(structuredClone(PLAN));
  assert.deepEqual(preApply.members[MEMBER], CHECKALT_NOT_TAKEN_PLANNING_ROW());
  assert.ok(PLAN.notes.includes(`Delete Check Check Alt record not taken (2026-11-17, planning only): workflow.mjs REPLACE ${live.slice(0, 8)} -> ${accepted.slice(0, 8)}`));
  assert.ok(PLAN.notes.includes(`Manifest ${DELETE_CHECKALT_NOT_TAKEN_REL}. Nothing deployed.`));
  assert.equal(PLAN.sql_prerequisites[SQL169_FILE].verified_live, true);
  // The rule lives in workflow.mjs itself; the handler no longer blocks on the mere existence of a Check Alt record, and
  // never writes the table (the rows leave through their cascading key).
  const source = fs.readFileSync(path.join(API, MEMBER), 'utf8');
  assert.match(source, /export const checkAltDepositProgress = \(row\) =>/);
  assert.match(source, /export async function planCheckAltDepositsForCheckDelete\(client, checkId\)/);
  assert.match(source, /const checkAlt = await planCheckAltDepositsForCheckDelete\(client, looked\.check\.id\);/);
  assert.doesNotMatch(source, /SELECT 1 FROM public\.checkalt_deposits WHERE check_intake_item_id = \$1::uuid LIMIT 1/);
  assert.doesNotMatch(source, /(DELETE FROM|UPDATE|INSERT INTO) public\.checkalt_deposits/);
  assert.match(source, /checkalt_deposits_removed: checkAlt\.deposits/);
  for (const dep of localImports(source, MEMBER)) {
    assert.ok(PLAN.do_not_overlay.includes(dep) || !PLAN.members[dep] || PLAN.order.indexOf(dep) < PLAN.order.indexOf(MEMBER) || PLAN.members[dep].operation !== 'add', dep);
  }
  assert.ok(PLAN.do_not_overlay.includes('workflow-delete-check.mjs'));
  assert.equal(resolvePlannedMember(MEMBER, { root: ROOT, plan: PLAN }).ok, true);
  const inspect = { ...ENV, CHECKSOPS_PRODUCTION_DEPLOY_MODE: 'inspect', CHECKSOPS_PRODUCTION_OVERLAY_MEMBER: MEMBER };
  // Inspect: before the apply READY on the assigned-deposit applied bytes (production inspect run 44113710412, replayed on the
  // pre-apply plan); now ALREADY_ACCEPTED on main's (re-inspect run 44114386188), and the pre-apply bytes, or anything else, a stop.
  const ready = await run(inspect, { root: ROOT, plan: preApply, inspectLive: liveFor(MEMBER, { sha256: live, plan: preApply }) });
  assert.equal(ready.state, 'READY');
  assert.equal(ready.mutation, false);
  assert.equal((await run(inspect, { root: ROOT, inspectLive: liveFor(MEMBER, { sha256: accepted }) })).state, 'ALREADY_ACCEPTED');
  for (const other of [live, reachedMessageAppliedBytes(), depositQueueAppliedBytes(), keepChargesAppliedBytes(), WORKFLOW_TIMELINE_APPLIED, 'b'.repeat(64)]) {
    await assert.rejects(
      run(inspect, { root: ROOT, inspectLive: liveFor(MEMBER, { sha256: other }) }),
      (error) => error.code === CODES.SOURCE_RECONCILIATION_REQUIRED,
    );
  }
  // The apply as it stood (the pre-apply plan) waited for SQL 169: with it recorded not live, the apply is refused.
  const held = structuredClone(preApply);
  held.sql_prerequisites[SQL169_FILE] = { ...PLAN.sql_prerequisites[SQL169_FILE], verified_live: false, evidence: null };
  await assert.rejects(
    run(applyEnv(MEMBER, { CHECKSOPS_EXPECTED_LIVE_MEMBER_SHA256: live }), applyDeps(MEMBER, { plan: held }).deps),
    (error) => error.code === CODES.PRODUCTION_APPROVAL_REQUIRED && error.details.sql_before === SQL169_FILE,
  );
});

test('DB validator SQL 168 triggers (2026-11-16): db-readonly-validate.mjs REPLACE from the SQL 155 applied bytes, held on SQL 168 until its production record (2026-11-16, SSM 6781f116); production run 43966510078 applied it', async () => {
  const MEMBER = 'db-readonly-validate.mjs';
  // The SQL 168 validator bytes (applied, production run 43966510078); main has moved on to the SQL 176 validator plan's.
  const accepted = VALIDATOR_SQL168.members[MEMBER].accepted_sha256;
  assert.equal(accepted, validatorSql176Applied(MEMBER));
  assert.equal(accepted, 'bdb818b523c20c95544c5f3b1d5d144fa7f5cd649e55cf2713f7f24454e4549e');
  const LIVE = VALIDATOR_SQL155_APPLIED;
  assert.notEqual(accepted, LIVE);
  // The previous manifest is the SQL 155 applied record (production run 43101262577): its bytes are this plan's live bytes.
  const previous = JSON.parse(fs.readFileSync(path.join(ROOT, VALIDATOR_SQL155_APPLIED_REL), 'utf8')).members[MEMBER];
  assert.deepEqual([previous.live_sha256, previous.accepted_sha256], [LIVE, LIVE]);
  // Main's bytes (the SQL 176 validator plan's, 2026-12-03) still name SQL 168's two triggers (both run
  // aws_mortgage_desk_route_same_agent_trigger); with SQL 176's five they expect 197 (the SQL 168 bytes expected 192).
  const bytes = fs.readFileSync(path.join(API, MEMBER), 'utf8');
  assert.match(bytes, /^export const EXPECTED_PUBLIC_TRIGGERS = 197;$/m);
  assert.match(bytes, /table: 'loss_draft_tracking',\n\s+trigger: 'aws_loss_draft_route_same_agent',\n\s+functionName: 'aws_mortgage_desk_route_same_agent_trigger'/);
  assert.match(bytes, /table: 'check_intake_items',\n\s+trigger: 'aws_check_claim_route_same_agent',\n\s+functionName: 'aws_mortgage_desk_route_same_agent_trigger'/);
  const manifest = VALIDATOR_SQL168;
  assert.equal(manifest.workstream_id, 'production-db-validator-sql168-trigger');
  assert.equal(manifest.deploy_authorized, false);
  assert.equal(manifest.live_lambda, FUNCTION_NAME);
  assert.match(manifest.authorization, /^Pending owner review \(2026-11-16\)/);
  for (const evidence of ['apply run 43882991880', 'wave 60', 'read-live run 43883462531', '"fix the staging validator"', 'run 43943414468',
    '/db-readonly-validate 503', 'run 43101262577', 'auth.users', 'is not verified']) {
    assert.ok(manifest.notes.includes(evidence), evidence);
  }
  assert.deepEqual(manifest.members, { [MEMBER]: { live_sha256: LIVE, accepted_sha256: accepted, operation: 'replace', previous_manifest: VALIDATOR_SQL155_APPLIED_REL } });
  assert.ok(manifest.notes.includes(`${MEMBER} ${LIVE.slice(0, 8)} -> ${accepted.slice(0, 8)}`));
  assert.ok(PLAN.notes.includes(`DB validator SQL 168 triggers (2026-11-16): REPLACE ${MEMBER} ${LIVE.slice(0, 8)} -> ${accepted.slice(0, 8)}`));
  // Applied 2026-11-16 on main 5ab2147d3 (owner "DEPLOY db-readonly-validate.mjs TO PRODUCTION"): the applied record chains the
  // member to the planning manifest; the row expects main's bytes and names it. validatorSql168RecordPre restates the plan before it.
  const record = JSON.parse(fs.readFileSync(path.join(ROOT, VALIDATOR_SQL168_APPLIED_REL), 'utf8'));
  assert.equal(record.workstream_id, 'production-db-validator-sql168-trigger-applied');
  assert.equal(record.deploy_authorized, false);
  assert.match(record.authorization, /^Record only \(2026-11-16\)/);
  assert.equal(record.live_lambda, FUNCTION_NAME);
  assert.deepEqual(record.members, { [MEMBER]: { live_sha256: accepted, accepted_sha256: accepted, operation: 'replace', previous_manifest: VALIDATOR_SQL168_REL } });
  for (const runId of ['43957615067', '43957842556', '43966782435', '43966383825', '43966510078', '43966782927']) {
    assert.match(record.notes, new RegExp(`\\b${runId}\\b`), runId);
    assert.match(PLAN.notes, new RegExp(runId), runId);
  }
  for (const text of ['5ab2147d3c0ed8fb6a22754a26d77e94e9aab9d1', '"DEPLOY db-readonly-validate.mjs TO PRODUCTION"', 'd39bc799-8d17-45fc-8cf8-4144b6cd8a24',
    '6d6b3cd7-2f27-4b56-ab50-78aec85848ac', 'KzGEei6MrdExlE2jCqFAoGp4i4/zg+s04tlW86bq9ys=', 'VERIFIED', 'errors []', 'index.mjs is untouched', 'Not verified by this record']) {
    assert.ok(record.notes.includes(text), text);
  }
  assert.ok(PLAN.notes.includes(`Recorded in ${VALIDATOR_SQL168_APPLIED_REL}. The row expects the applied bytes and names the DB validator SQL 168 applied record; its hold, SQL 168, is recorded live.`));
  // The row as it stood after that apply and before the SQL 176 validator plan (validatorSql176Pre).
  const recorded168 = validatorSql176Pre(structuredClone(PLAN));
  assert.deepEqual(recorded168.members[MEMBER], { operation: 'replace', accepted_sha256: accepted, expected_live_sha256: accepted, sql_before: SQL168_FILE, manifest: VALIDATOR_SQL168_APPLIED_REL });
  const preApply = validatorSql168RecordPre(structuredClone(recorded168));
  assert.deepEqual(preApply.members[MEMBER], { operation: 'replace', accepted_sha256: accepted, expected_live_sha256: LIVE, sql_before: SQL168_FILE, manifest: VALIDATOR_SQL168_REL });
  // Same place in the order: right after tenant-billing-handlers.mjs.
  assert.equal(PLAN.order.indexOf(MEMBER), PLAN.order.indexOf('tenant-billing-handlers.mjs') + 1);
  assert.equal(resolvePlannedMember(MEMBER, { root: ROOT, plan: PLAN }).ok, true);
  assert.equal(approvalPhrase(MEMBER), `DEPLOY ${MEMBER} TO PRODUCTION`);
  // The row as it stood before this plan (validatorSql168Pre): the SQL 155 applied bytes, held on SQL 154 (recorded live).
  assert.deepEqual(validatorSql168Pre(structuredClone(PLAN)).members[MEMBER], { operation: 'replace', accepted_sha256: LIVE, expected_live_sha256: LIVE, sql_before: SQL154_FILE, manifest: VALIDATOR_SQL155_APPLIED_REL });
  // SQL 168 is live in staging (the staging overlay may run) and, since its production record-and-retire change (SSM 6781f116,
  // 2026-11-16), recorded live in production too, so the validator is no longer held.
  const staging168 = JSON.parse(fs.readFileSync(path.join(ROOT, 'ops/deployment-guard/staging-sql-live.json'), 'utf8')).sql[SQL168_FILE];
  assert.equal(staging168.verified_live, true);
  assert.match(staging168.evidence, /run 43882991880/);
  assert.equal(PLAN.sql_prerequisites[SQL168_FILE].verified_live, true);
  assert.match(PLAN.sql_prerequisites[SQL168_FILE].evidence, /SSM 6781f116-8801-4164-a110-80ccbcb8f437/);
  // Inspect: before the apply READY on the SQL 155 applied bytes (production inspect run 43966383825, replayed on the pre-apply
  // plan; main's bytes stand in for the applied ones); the applied bytes were READY for the SQL 176 validator REPLACE (production
  // inspect run 47200857121, replayed on the plan before its apply, validatorSql176RecordPre); now main's are ALREADY_ACCEPTED and
  // the SQL 168 bytes, the pre-apply bytes, or anything else, a reconciliation stop.
  const inspect = { ...ENV, CHECKSOPS_PRODUCTION_DEPLOY_MODE: 'inspect', CHECKSOPS_PRODUCTION_OVERLAY_MEMBER: MEMBER };
  const preApplyMain = validatorMainStandsIn(preApply);
  assert.equal((await run(inspect, { root: ROOT, plan: preApplyMain, inspectLive: liveFor(MEMBER, { sha256: LIVE, plan: preApplyMain }) })).state, 'READY');
  const pre176 = validatorSql176RecordPre(structuredClone(PLAN));
  assert.equal((await run(inspect, { root: ROOT, plan: pre176, inspectLive: liveFor(MEMBER, { sha256: accepted, plan: pre176 }) })).state, 'READY');
  assert.equal((await run(inspect, { root: ROOT, inspectLive: liveFor(MEMBER, { sha256: sha(`aws/functions/api/${MEMBER}`) }) })).state, 'ALREADY_ACCEPTED');
  for (const other of [LIVE, accepted, 'c'.repeat(64)]) {
    await assert.rejects(
      run(inspect, { root: ROOT, inspectLive: liveFor(MEMBER, { sha256: other }) }),
      (error) => error.code === CODES.SOURCE_RECONCILIATION_REQUIRED,
    );
  }
  // Without SQL 168's production record (replayed: the pre-apply plan as it stood before it), the production apply is refused before any write.
  const unrecorded = structuredClone(preApplyMain);
  delete unrecorded.sql_prerequisites[SQL168_FILE];
  const held = applyDeps(MEMBER, { plan: unrecorded });
  await assert.rejects(
    run(applyEnv(MEMBER, { CHECKSOPS_EXPECTED_LIVE_MEMBER_SHA256: LIVE }), held.deps),
    (error) => error.code === CODES.PRODUCTION_APPROVAL_REQUIRED,
  );
  assert.equal(held.calls.receipt, undefined);
  // With that record (the pre-apply plan), the apply was ready.
  const { deps, calls } = applyDeps(MEMBER, { plan: structuredClone(preApplyMain) });
  const result = await run(applyEnv(MEMBER, { CHECKSOPS_EXPECTED_LIVE_MEMBER_SHA256: LIVE }), deps);
  assert.equal(result.mutation, false);
  assert.deepEqual(calls.receipt.owned_member_ops, { replace: [MEMBER], add: [] });
});

test('ACH authorization route (owner 2026-11-19, "Go with A"): ADD ach-authorization.mjs, then app-services.mjs REPLACE from the transfer to bank router bytes the seventh production rebuild put live; planning only', async () => {
  const ADD = 'ach-authorization.mjs';
  const ROUTER = 'app-services.mjs';
  assert.deepEqual([...ACH_ADDS], [ADD]);
  assert.equal(ACH.workstream_id, 'ach-authorization-route');
  assert.equal(ACH.deploy_authorized, false);
  assert.match(ACH.authorization, /^Pending owner review \(2026-11-19\)/);
  assert.equal(ACH.live_lambda, FUNCTION_NAME);
  for (const text of ['Go with A', 'writes_disabled', 'save-ach-authorization', 'money-write-flag.mjs', 'Nothing is debited', '43464046767',
    'read-only production overlay inspect must confirm', 'No SQL change', 'No release-lock change']) {
    assert.ok(ACH.notes.includes(text), text);
  }
  assert.deepEqual(Object.keys(ACH.members), [ADD, ROUTER]);
  const acceptedAdd = sha(`aws/functions/api/${ADD}`);
  // (The app push registration plan, 2026-11-19, planning only, combined with this router on 2026-11-20 ("Merge 2029 and 2030"),
  // has since moved main's router and the row on: this plan's router bytes are read as pushApplied, the committed plan as
  // PLAN_PRE_PUSH (the recorded row), and the runs, which read main's files, replay with main's router bytes accepted.)
  const acceptedRouter = pushApplied(ROUTER);
  const mainRouter = sha(`aws/functions/api/${ROUTER}`);
  const RECORDED = PLAN_PRE_PUSH;
  // Applied 2026-11-20 (production runs 44654350821 and 44656016371, recorded): the router row now expects the applied bytes
  // and names the applied record. PLANNED is the plan as this planning change left it; the checks below run on it.
  const ACH_APPLIED_REL = 'aws/tests/fixtures/production-ach-authorization-route-applied-manifest-2026-11-20.json';
  const ACH_APPLIED = JSON.parse(fs.readFileSync(path.join(ROOT, ACH_APPLIED_REL), 'utf8'));
  const PLANNED = structuredClone(RECORDED);
  PLANNED.members[ROUTER] = { ...RECORDED.members[ROUTER], expected_live_sha256: ACH.members[ROUTER].live_sha256, manifest: ACH_REL };
  assert.deepEqual(RECORDED.members[ROUTER], { ...PLANNED.members[ROUTER], expected_live_sha256: acceptedRouter, manifest: ACH_APPLIED_REL });
  const PLANNED_REPLAY = structuredClone(PLANNED);
  PLANNED_REPLAY.members[ROUTER].accepted_sha256 = mainRouter;
  assert.equal(ACH_APPLIED.workstream_id, 'ach-authorization-route-applied');
  assert.equal(ACH_APPLIED.deploy_authorized, false);
  assert.match(ACH_APPLIED.authorization, /^Record only \(2026-11-20\)/);
  assert.deepEqual(ACH_APPLIED.members, {
    [ADD]: { live_sha256: acceptedAdd, accepted_sha256: acceptedAdd, operation: 'add', previous_manifest: ACH_REL },
    [ROUTER]: { live_sha256: acceptedRouter, accepted_sha256: acceptedRouter, operation: 'replace', previous_manifest: ACH_REL },
  });
  for (const text of ['DEPLOY ach-authorization.mjs TO PRODUCTION', 'DEPLOY app-services.mjs TO PRODUCTION', 'production apply run 44654350821',
    'production apply run 44656016371', 'actions/runs/44653472240', 'actions/runs/44653688697', 'VERIFIED', 'ALREADY_ACCEPTED']) {
    assert.ok(ACH_APPLIED.notes.includes(text), text);
  }
  assert.ok(PLAN.notes.includes(`ACH debit authorization route applied 2026-11-20`));
  assert.ok(PLAN.notes.includes(ACH_APPLIED_REL));
  // The ADD: main's bytes, absent live. The REPLACE: from the transfer to bank router bytes (that manifest's accepted, put live by
  // the seventh production rebuild, apply 43464046767) to main's; the transfer to bank manifest is its previous manifest.
  assert.deepEqual(ACH.members[ADD], { live_sha256: null, accepted_sha256: acceptedAdd, operation: 'add', previous_manifest: null });
  assert.deepEqual(ACH.members[ROUTER], { live_sha256: T2B_ROUTER_BYTES, accepted_sha256: acceptedRouter, operation: 'replace', previous_manifest: T2B_REL });
  assert.notEqual(acceptedRouter, T2B_ROUTER_BYTES);
  assert.equal(achApplied(ROUTER), T2B_ROUTER_BYTES);
  const rebuild = JSON.parse(fs.readFileSync(path.join(ROOT, 'ops/deployment-guard/lambda-rebuild-plan.json'), 'utf8')).environments.production.history[6];
  assert.equal(rebuild.applied.run_id, '43464046767');
  assert.equal(rebuild.members[ROUTER].accepted_sha256, T2B_ROUTER_BYTES);
  // The plan rows: the ADD on main's bytes, no hold; the router row moved on from the transfer to bank row, its hold unchanged.
  assert.deepEqual(PLAN.members[ADD], { operation: 'add', accepted_sha256: acceptedAdd, expected_live_sha256: null, sql_before: null, manifest: ACH_REL });
  assert.deepEqual(PLANNED.members[ROUTER], { ...PLAN_PRE_ACH.members[ROUTER], accepted_sha256: acceptedRouter, expected_live_sha256: T2B_ROUTER_BYTES, manifest: ACH_REL });
  assert.deepEqual(PLAN_PRE_ACH.members[ROUTER], { operation: 'replace', accepted_sha256: T2B_ROUTER_BYTES, expected_live_sha256: T2B.members[ROUTER].live_sha256, sql_before: null, manifest: T2B_REL });
  assert.ok(PLAN.notes.includes('ACH debit authorization route (owner 2026-11-19, "Go with A")'));
  assert.ok(PLAN.notes.includes(`app-services.mjs REPLACE ${T2B_ROUTER_BYTES.slice(0, 8)} -> ${acceptedRouter.slice(0, 8)}`));
  assert.ok(PLAN.notes.includes(`ADD ${ADD} ${acceptedAdd.slice(0, 8)}`));
  assert.ok(PLAN.notes.includes(ACH_REL));
  // Order: the ADD immediately before the router, which imports it statically; otherwise the order as it stood before.
  assert.ok(localImports(fs.readFileSync(path.join(API, ROUTER), 'utf8'), ROUTER).includes(ADD));
  assert.equal(PLAN.order.indexOf(ADD) + 1, PLAN.order.indexOf(ROUTER));
  assert.deepEqual(RECORDED.order.filter((name) => name !== ADD), PLAN_PRE_ACH.order);
  const addImports = localImports(fs.readFileSync(path.join(API, ADD), 'utf8'), ADD);
  assert.deepEqual([...addImports].sort(), ['data.mjs', 'money-write-flag.mjs', 'tenant-email-domain.mjs']);
  for (const dep of addImports) assert.ok(PLAN.order.indexOf(dep) >= 0 && PLAN.order.indexOf(dep) < PLAN.order.indexOf(ADD), dep);
  assert.ok(WORKFLOW.includes(`          - tenant-management-v2.mjs\n          - ${ADD}\n          - ${ROUTER}\n`));
  assert.equal(WORKFLOW.replace(`          - ${ADD}\n`, ''), WORKFLOW_PRE_ACH);
  for (const name of [ADD, ROUTER]) {
    assert.equal(resolvePlannedMember(name, { root: ROOT, plan: PLAN }).ok, true, name);
    assert.equal(resolvePlannedMember(name, { root: ROOT, plan: PLANNED_REPLAY }).ok, true, name);
    assert.equal(approvalPhrase(name), `DEPLOY ${name} TO PRODUCTION`);
  }
  assert.ok(PLAN.do_not_overlay.includes('index.mjs'));
  assert.ok(!fs.readFileSync(path.join(API, 'index.mjs'), 'utf8').includes('ach-authorization'));
  const routerSource = fs.readFileSync(path.join(API, ROUTER), 'utf8');
  assert.match(routerSource, /'save-ach-authorization'/);
  // Inspect: the ADD READY while absent, ALREADY_ACCEPTED at main's bytes, a collision for anything else present.
  const inspect = (member) => ({ ...ENV, CHECKSOPS_PRODUCTION_DEPLOY_MODE: 'inspect', CHECKSOPS_PRODUCTION_OVERLAY_MEMBER: member });
  const readyAdd = await run(inspect(ADD), { root: ROOT, plan: PLANNED_REPLAY, inspectLive: liveFor(ADD, { plan: PLANNED_REPLAY }) });
  assert.equal(readyAdd.state, 'READY');
  assert.equal(readyAdd.mutation, false);
  assert.equal((await run(inspect(ADD), { root: ROOT, plan: PLANNED_REPLAY, inspectLive: liveFor(ADD, { sha256: acceptedAdd, plan: PLANNED_REPLAY }) })).state, 'ALREADY_ACCEPTED');
  await assert.rejects(
    run(inspect(ADD), { root: ROOT, plan: PLANNED_REPLAY, inspectLive: liveFor(ADD, { sha256: 'c'.repeat(64), plan: PLANNED_REPLAY }) }),
    (error) => error.code === CODES.DEPLOYMENT_COLLISION,
  );
  // The REPLACE: READY on the transfer to bank bytes, ALREADY_ACCEPTED on main's; the external disbursement bytes (the transfer
  // to bank REPLACE's pre-state) or anything else a reconciliation stop.
  const readyRouter = await run(inspect(ROUTER), { root: ROOT, plan: PLANNED_REPLAY, inspectLive: liveFor(ROUTER, { sha256: T2B_ROUTER_BYTES, plan: PLANNED_REPLAY }) });
  assert.equal(readyRouter.state, 'READY');
  assert.equal(readyRouter.mutation, false);
  assert.equal((await run(inspect(ROUTER), { root: ROOT, plan: PLANNED_REPLAY, inspectLive: liveFor(ROUTER, { sha256: mainRouter, plan: PLANNED_REPLAY }) })).state, 'ALREADY_ACCEPTED');
  for (const other of [T2B.members[ROUTER].live_sha256, 'c'.repeat(64)]) {
    await assert.rejects(
      run(inspect(ROUTER), { root: ROOT, plan: PLANNED_REPLAY, inspectLive: liveFor(ROUTER, { sha256: other, plan: PLANNED_REPLAY }) }),
      (error) => error.code === CODES.SOURCE_RECONCILIATION_REQUIRED,
      other,
    );
  }
  // Apply (dry): the router is refused while the ADD is not live (its import would not link); the ADD applies while absent;
  // the router then passes from the transfer to bank bytes. (On the committed plan: the shared replay helpers start
  // app-services.mjs from older recorded bytes.)
  const env = applyEnv(ROUTER, { CHECKSOPS_EXPECTED_LIVE_MEMBER_SHA256: T2B_ROUTER_BYTES });
  const pendingPlan = structuredClone(PLANNED_REPLAY);
  await assert.rejects(
    run(env, { ...applyDeps(ROUTER, { sha256: T2B_ROUTER_BYTES, pending: [ADD], plan: pendingPlan }).deps, plan: pendingPlan }),
    (error) => error.code === CODES.DEPLOYMENT_COLLISION,
  );
  const { deps: addDeps, calls: addCalls } = applyDeps(ADD, { plan: structuredClone(PLANNED_REPLAY) });
  const added = await run(applyEnv(ADD), addDeps);
  assert.equal(added.mutation, false);
  assert.deepEqual(addCalls.receipt.owned_member_ops, { replace: [], add: [ADD] });
  const routerPlan = structuredClone(PLANNED_REPLAY);
  const { deps: routerDeps, calls: routerCalls } = applyDeps(ROUTER, { sha256: T2B_ROUTER_BYTES, plan: routerPlan });
  const replaced = await run(env, { ...routerDeps, plan: routerPlan });
  assert.equal(replaced.mutation, false);
  assert.deepEqual(routerCalls.receipt.owned_member_ops, { replace: [ROUTER], add: [] });
  // On the committed (recorded) plan: both members are already accepted at the applied bytes; the transfer to bank router
  // bytes are no longer an accepted live state.
  assert.equal((await run(inspect(ADD), { root: ROOT, inspectLive: liveFor(ADD, { sha256: acceptedAdd }) })).state, 'ALREADY_ACCEPTED');
  // (Replayed on the plan before the app push registration plan, main's router bytes accepted: PLAN_PUSH_REPLAY.)
  assert.equal((await run(inspect(ROUTER), { root: ROOT, plan: PLAN_PUSH_REPLAY, inspectLive: liveFor(ROUTER, { sha256: mainRouter, plan: PLAN_PUSH_REPLAY }) })).state, 'ALREADY_ACCEPTED');
  await assert.rejects(
    run(inspect(ROUTER), { root: ROOT, plan: PLAN_PUSH_REPLAY, inspectLive: liveFor(ROUTER, { sha256: T2B_ROUTER_BYTES, plan: PLAN_PUSH_REPLAY }) }),
    (error) => error.code === CODES.SOURCE_RECONCILIATION_REQUIRED,
  );
});

test('App push registration (2026-11-19, planning only), combined with the ACH router (owner 2026-11-20, "Merge 2029 and 2030"): ADD push-register-device.mjs held on SQL 171, then app-services.mjs REPLACE from the applied ACH router bytes to the router carrying both routes', async () => {
  const ROUTER = 'app-services.mjs';
  const ACH_ADD = 'ach-authorization.mjs';
  const ACH_APPLIED_REL = 'aws/tests/fixtures/production-ach-authorization-route-applied-manifest-2026-11-20.json';
  const ACH_ROUTER = JSON.parse(fs.readFileSync(path.join(ROOT, ACH_APPLIED_REL), 'utf8')).members[ROUTER];
  const readJson = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
  // The manifest: planning only, both members on main's bytes; the router from the ACH router bytes applied 2026-11-20
  // (production apply run 44656016371, recorded VERIFIED) to main's router, which carries save-ach-authorization and
  // push-register-device. The ACH manifests keep what they recorded.
  assert.equal(PUSH.workstream_id, 'push-register-device-api');
  assert.equal(PUSH.deploy_authorized, false);
  assert.match(PUSH.authorization, /^Pending owner review \(2026-11-19\)\. Planning only/);
  assert.equal(PUSH.live_lambda, FUNCTION_NAME);
  assert.deepEqual(Object.keys(PUSH.members), [PUSH_ADD, ROUTER]);
  const imports = localImports(fs.readFileSync(path.join(API, PUSH_ADD), 'utf8'), PUSH_ADD);
  assert.deepEqual(imports, ['data.mjs']);
  assert.deepEqual(PUSH.members[PUSH_ADD], { live_sha256: null, accepted_sha256: sha(`aws/functions/api/${PUSH_ADD}`), operation: 'add', required_imports: imports });
  assert.deepEqual(ACH_ROUTER, { live_sha256: ACH_ROUTER.accepted_sha256, accepted_sha256: ACH_ROUTER.accepted_sha256, operation: 'replace', previous_manifest: ACH_REL });
  assert.deepEqual(PUSH.members[ROUTER], { live_sha256: ACH_ROUTER.accepted_sha256, accepted_sha256: sha(`aws/functions/api/${ROUTER}`), operation: 'replace', previous_manifest: ACH_APPLIED_REL });
  assert.notEqual(PUSH.members[ROUTER].live_sha256, PUSH.members[ROUTER].accepted_sha256);
  // Applied 2026-11-20 (production runs 44746906815 and 44748599628, recorded): the router row now expects the applied bytes
  // and names the applied record. PLANNED is the plan as this planning change left it; the checks below run on it.
  const PUSH_APPLIED_REL = 'aws/tests/fixtures/production-push-register-device-applied-manifest-2026-11-20.json';
  const PUSH_APPLIED = readJson(PUSH_APPLIED_REL);
  const acceptedAdd = sha(`aws/functions/api/${PUSH_ADD}`);
  const acceptedRouter = sha(`aws/functions/api/${ROUTER}`);
  const PLANNED = structuredClone(PLAN);
  PLANNED.members[ROUTER] = { ...PLAN.members[ROUTER], expected_live_sha256: PUSH.members[ROUTER].live_sha256, manifest: PUSH_REL };
  assert.deepEqual(PLAN.members[ROUTER], { ...PLANNED.members[ROUTER], expected_live_sha256: acceptedRouter, manifest: PUSH_APPLIED_REL });
  assert.equal(PUSH_APPLIED.workstream_id, 'push-register-device-applied');
  assert.equal(PUSH_APPLIED.deploy_authorized, false);
  assert.equal(PUSH_APPLIED.live_lambda, FUNCTION_NAME);
  assert.match(PUSH_APPLIED.authorization, /^Record only \(2026-11-20\)/);
  assert.deepEqual(PUSH_APPLIED.members, {
    [PUSH_ADD]: { live_sha256: acceptedAdd, accepted_sha256: acceptedAdd, operation: 'add', previous_manifest: PUSH_REL },
    [ROUTER]: { live_sha256: acceptedRouter, accepted_sha256: acceptedRouter, operation: 'replace', previous_manifest: PUSH_REL },
  });
  for (const text of ['DEPLOY push-register-device.mjs TO PRODUCTION', 'DEPLOY app-services.mjs TO PRODUCTION', 'deploy push-register-device to staging',
    'production apply run 44746906815', 'production apply run 44748599628', 'actions/runs/44742631391', 'actions/runs/44742884491', 'VERIFIED',
    '4801a4e88039a3a14b56f02bfc78647276ed458a', 'expected live 4a66482f', 'index.mjs is untouched', 're-inspect run 44750691843', 're-inspect run 44750744943',
    'ALREADY_ACCEPTED', 'push-register-device with body {} answered 401']) {
    assert.ok(PUSH_APPLIED.notes.includes(text), text);
  }
  assert.ok(PLAN.notes.includes('App push registration applied 2026-11-20'));
  assert.ok(PLAN.notes.includes('each VERIFIED and re-inspected ALREADY_ACCEPTED (runs 44750691843, 44750744943)'));
  assert.ok(PLAN.notes.includes(PUSH_APPLIED_REL));
  // The combined router: both Class A names routed, the ACH lines as the ACH router had them.
  const routerSource = fs.readFileSync(path.join(API, ROUTER), 'utf8');
  for (const line of ["import { handleSaveAchAuthorization } from './ach-authorization.mjs';", "import { handlePushRegisterDevice } from './push-register-device.mjs';",
    "  'save-ach-authorization',", "  'push-register-device',", '      return handleSaveAchAuthorization(event);', '      return handlePushRegisterDevice(event);']) {
    assert.ok(routerSource.includes(`${line}\n`), line);
  }
  for (const text of ['PR 2016', 'aws_push_register_device', 'aws_push_unregister_device', 'held on SQL 171', 'SOURCE_RECONCILIATION_REQUIRED', 'record #2028',
    'Merge 2029 and 2030', 'save-ach-authorization', '44656016371', 'index.mjs is untouched', 'Nothing deployed',
    `${ACH_ROUTER.accepted_sha256.slice(0, 8)} -> ${sha(`aws/functions/api/${ROUTER}`).slice(0, 8)}`]) {
    assert.ok(PUSH.notes.includes(text), text);
    assert.ok(PLAN.notes.includes(text), text);
  }
  assert.ok(PLAN.notes.includes(`Manifest ${PUSH_REL}.`));
  assert.ok(PLAN.notes.includes('Combined router (owner 2026-11-20, "Merge 2029 and 2030")'));
  // The plan rows: the ADD held on SQL 171, the router REPLACE on the applied ACH router bytes; the ACH ADD row as it was.
  assert.deepEqual(PLAN.members[PUSH_ADD], { operation: 'add', accepted_sha256: PUSH.members[PUSH_ADD].accepted_sha256, expected_live_sha256: null, sql_before: SQL171_FILE, manifest: PUSH_REL });
  assert.deepEqual(PLANNED.members[ROUTER], { operation: 'replace', accepted_sha256: PUSH.members[ROUTER].accepted_sha256, expected_live_sha256: PUSH.members[ROUTER].live_sha256, sql_before: null, manifest: PUSH_REL });
  assert.deepEqual(PLAN.members[ACH_ADD], PLAN_PRE_PUSH.members[ACH_ADD]);
  assert.equal(PLAN.members[ACH_ADD].manifest, ACH_REL);
  // Before this plan: the router row on the ACH applied record, no ADD row, no SQL 171 prerequisite.
  assert.deepEqual(PLAN_PRE_PUSH.members[ROUTER], { operation: 'replace', accepted_sha256: ACH_ROUTER.accepted_sha256, expected_live_sha256: ACH_ROUTER.accepted_sha256, sql_before: null, manifest: ACH_APPLIED_REL });
  assert.equal(PLAN_PRE_PUSH.sql_prerequisites[SQL171_FILE], undefined);
  // SQL 171 recorded live in production and staging, with its pins' evidence.
  const pin171 = readJson('ops/deployment-guard/sql171-device-push-tokens-production-apply.json');
  assert.equal(pin171.applied.result, 'applied');
  const prerequisite = PLAN.sql_prerequisites[SQL171_FILE];
  assert.equal(prerequisite.verified_live, true);
  for (const text of [pin171.applied.apply_ssm_command_id, pin171.applied.one_shot_run_id, pin171.applied.one_use_id, 'record #2028',
    `receipt before ${pin171.expected_live_definition_sha256.slice(0, 8)}…`, `after ${pin171.intended_replacement_sha256.slice(0, 8)}…`]) {
    assert.ok(prerequisite.evidence.includes(text), text);
  }
  const staging171 = readJson('ops/deployment-guard/staging-sql-live.json').sql[SQL171_FILE];
  assert.equal(staging171.verified_live, true);
  for (const text of ['run 44614240107', 'read-live run 44614848373', `${pin171.intended_replacement_sha256.slice(0, 8)}…`]) assert.ok(staging171.evidence.includes(text), text);
  // Order and workflow: both ADDs before the router that imports them (this ADD just after external-disbursement.mjs, the ACH
  // ADD where its plan put it, just before the router); nothing else moved.
  for (const added of [PUSH_ADD, ACH_ADD]) {
    assert.ok(localImports(routerSource, ROUTER).includes(added), added);
    assert.ok(PLAN.order.indexOf(added) < PLAN.order.indexOf(ROUTER), added);
  }
  assert.equal(PLAN.order.indexOf(ACH_ADD) + 1, PLAN.order.indexOf(ROUTER));
  assert.equal(PLAN.order[PLAN.order.indexOf('external-disbursement.mjs') + 1], PUSH_ADD);
  assert.deepEqual(PLAN_PRE_SQL177.order.filter((name) => name !== PUSH_ADD), PLAN_PRE_PUSH.order);
  assert.ok(WORKFLOW.includes(`          - external-disbursement.mjs\n          - ${PUSH_ADD}\n          - tenant-email-domain.mjs\n`));
  assert.ok(PLAN.do_not_overlay.includes('index.mjs'));
  assert.ok(!fs.readFileSync(path.join(API, 'index.mjs'), 'utf8').includes('push-register-device'));
  assert.ok(WORKFLOW.includes(`          - tenant-management-v2.mjs\n          - ${ACH_ADD}\n          - ${ROUTER}\n`));
  for (const name of [PUSH_ADD, ROUTER]) {
    assert.equal(resolvePlannedMember(name, { root: ROOT, plan: PLAN }).ok, true, name);
    assert.equal(resolvePlannedMember(name, { root: ROOT, plan: PLANNED }).ok, true, name);
    assert.equal(approvalPhrase(name), `DEPLOY ${name} TO PRODUCTION`);
  }
  const inspect = (member) => ({ ...ENV, CHECKSOPS_PRODUCTION_DEPLOY_MODE: 'inspect', CHECKSOPS_PRODUCTION_OVERLAY_MEMBER: member });
  // Inspect: the ADD READY while absent, ALREADY_ACCEPTED at its bytes, a collision for anything else present.
  const readyAdd = await run(inspect(PUSH_ADD), { root: ROOT, plan: PLANNED, inspectLive: liveFor(PUSH_ADD, { plan: PLANNED }) });
  assert.equal(readyAdd.state, 'READY');
  assert.equal(readyAdd.mutation, false);
  assert.equal((await run(inspect(PUSH_ADD), { root: ROOT, plan: PLANNED, inspectLive: liveFor(PUSH_ADD, { sha256: PUSH.members[PUSH_ADD].accepted_sha256, plan: PLANNED }) })).state, 'ALREADY_ACCEPTED');
  await assert.rejects(
    run(inspect(PUSH_ADD), { root: ROOT, plan: PLANNED, inspectLive: liveFor(PUSH_ADD, { sha256: 'c'.repeat(64), plan: PLANNED }) }),
    (error) => error.code === CODES.DEPLOYMENT_COLLISION,
  );
  // The router: READY only from the applied ACH router bytes, ALREADY_ACCEPTED at the combined bytes; a router with only the push
  // route (de4fb39d, this plan before the combination), the transfer to bank bytes (6735d88f), the older 8b91a644 or anything
  // else a reconciliation stop (a read-only production inspect must confirm the live bytes first).
  const PUSH_ONLY_ROUTER = 'de4fb39d56fc21ec5ef3070d85734d213d763fe9bd4b5dea4da67bcb201d58fb';
  const readyRouter = await run(inspect(ROUTER), { root: ROOT, plan: PLANNED, inspectLive: liveFor(ROUTER, { sha256: ACH_ROUTER.accepted_sha256, plan: PLANNED }) });
  assert.equal(readyRouter.state, 'READY');
  assert.equal(readyRouter.mutation, false);
  assert.equal((await run(inspect(ROUTER), { root: ROOT, plan: PLANNED, inspectLive: liveFor(ROUTER, { sha256: PUSH.members[ROUTER].accepted_sha256, plan: PLANNED }) })).state, 'ALREADY_ACCEPTED');
  for (const other of [PUSH_ONLY_ROUTER, T2B.members[ROUTER].accepted_sha256, T2B.members[ROUTER].live_sha256, 'c'.repeat(64)]) {
    await assert.rejects(
      run(inspect(ROUTER), { root: ROOT, plan: PLANNED, inspectLive: liveFor(ROUTER, { sha256: other, plan: PLANNED }) }),
      (error) => error.code === CODES.SOURCE_RECONCILIATION_REQUIRED,
      other,
    );
  }
  // Apply (dry): the ADD is refused while SQL 171 is not recorded verified live (a copy) and passes the SQL gate on the
  // committed plan, one receipt for this member.
  const sql171Pending = structuredClone(PLANNED);
  sql171Pending.sql_prerequisites[SQL171_FILE] = { verified_live: false, evidence: null };
  await assert.rejects(
    run(applyEnv(PUSH_ADD), { ...applyDeps(PUSH_ADD, { plan: sql171Pending }).deps, plan: sql171Pending }),
    (error) => error.code === CODES.PRODUCTION_APPROVAL_REQUIRED && error.details.sql_before === SQL171_FILE,
  );
  const { deps: addDeps, calls } = applyDeps(PUSH_ADD, { plan: structuredClone(PLANNED) });
  const added = await run(applyEnv(PUSH_ADD), addDeps);
  assert.equal(added.mutation, false);
  assert.deepEqual(calls.receipt.owned_member_ops, { replace: [], add: [PUSH_ADD] });
  // The router is refused while either ADD is not live (its imports), and links once both are.
  const routerEnv = applyEnv(ROUTER, { CHECKSOPS_EXPECTED_LIVE_MEMBER_SHA256: ACH_ROUTER.accepted_sha256 });
  for (const pending of [PUSH_ADD, ACH_ADD]) {
    const pendingPlan = structuredClone(PLANNED);
    await assert.rejects(
      run(routerEnv, { ...applyDeps(ROUTER, { sha256: ACH_ROUTER.accepted_sha256, pending: [pending], plan: pendingPlan }).deps, plan: pendingPlan }),
      (error) => error.code === CODES.DEPLOYMENT_COLLISION && error.details.missing.includes(pending),
      pending,
    );
  }
  const routerPlan = structuredClone(PLANNED);
  const { deps: routerDeps, calls: routerCalls } = applyDeps(ROUTER, { sha256: ACH_ROUTER.accepted_sha256, plan: routerPlan });
  const router = await run(routerEnv, { ...routerDeps, plan: routerPlan });
  assert.equal(router.mutation, false);
  assert.deepEqual(routerCalls.receipt.owned_member_ops, { replace: [ROUTER], add: [] });
  assert.match(fs.readFileSync(path.join(API, ROUTER), 'utf8'), /case 'push-register-device':\n\s+return handlePushRegisterDevice\(event\);/);
  // On the committed (recorded) plan: both members are already accepted at the applied bytes; the applied ACH router bytes are
  // no longer an accepted live state.
  assert.equal((await run(inspect(PUSH_ADD), { root: ROOT, inspectLive: liveFor(PUSH_ADD, { sha256: acceptedAdd }) })).state, 'ALREADY_ACCEPTED');
  assert.equal((await run(inspect(ROUTER), { root: ROOT, inspectLive: liveFor(ROUTER, { sha256: acceptedRouter }) })).state, 'ALREADY_ACCEPTED');
  await assert.rejects(
    run(inspect(ROUTER), { root: ROOT, inspectLive: liveFor(ROUTER, { sha256: ACH_ROUTER.accepted_sha256 }) }),
    (error) => error.code === CODES.SOURCE_RECONCILIATION_REQUIRED,
  );
});

test('Storage legacy uploader folder (2026-11-24, planning only): storage-write-auth.mjs REPLACE from the bytes production run 40908770516 applied, SQL 94 still first', async () => {
  const MEMBER = 'storage-write-auth.mjs';
  const manifest = STORAGE_LEGACY_UPLOADER;
  const onMain = sha(`aws/functions/api/${MEMBER}`);
  const previous = JSON.parse(fs.readFileSync(path.join(ROOT, SECURITY_HARDENING_APPLIED_REL), 'utf8'));
  const applied = previous.members[MEMBER].accepted_sha256;
  assert.equal(manifest.workstream_id, 'storage-legacy-uploader-folder-api');
  assert.equal(manifest.deploy_authorized, false);
  assert.match(manifest.authorization, /^Pending owner review \(2026-11-24\)\. Planning only/);
  assert.equal(manifest.live_lambda, 'checksops-production-prep-api');
  for (const text of ['checks/<uploader user id>/', '.checkalt.jpg', 'lookupWritableCheckByImagePath', 'canWriteCheck', '40908770516',
    'read-only production overlay inspect must confirm', 'No release-lock change']) {
    assert.ok(manifest.notes.includes(text), text);
  }
  // From the bytes the security hardening apply put live (VERIFIED, production run 40908770516) to main's bytes.
  assert.match(previous.notes, /production apply run 40908770516 VERIFIED 1e821ea0/);
  assert.equal(previous.members[MEMBER].live_sha256, applied);
  assert.deepEqual(manifest.members, { [MEMBER]: { live_sha256: applied, accepted_sha256: onMain, operation: 'replace', previous_manifest: SECURITY_HARDENING_APPLIED_REL } });
  assert.notEqual(onMain, applied);
  // No new hold: SQL 94 stays first, recorded verified live.
  // Applied 2026-11-24 (production run 45473553080): the row expects main's bytes and names the applied record, which
  // chains to this planning manifest; read the row back as it stood before the apply.
  const record = JSON.parse(fs.readFileSync(path.join(ROOT, STORAGE_LEGACY_UPLOADER_APPLIED_REL), 'utf8'));
  const beforeApply = { ...PLAN.members[MEMBER], expected_live_sha256: manifest.members[MEMBER].live_sha256, manifest: record.members[MEMBER].previous_manifest };
  assert.deepEqual(beforeApply, { operation: 'replace', accepted_sha256: onMain, expected_live_sha256: applied, sql_before: 'aws/workflows/sql/94_document_library_restore.sql', manifest: STORAGE_LEGACY_UPLOADER_REL });
  assert.equal(PLAN.sql_prerequisites['aws/workflows/sql/94_document_library_restore.sql'].verified_live, true);
  assert.equal(resolvePlannedMember(MEMBER, { root: ROOT, plan: PLAN }).ok, true);
  assert.ok(PLAN.notes.includes(`storage-write-auth.mjs REPLACE ${applied.slice(0, 8)} -> ${onMain.slice(0, 8)}`));
  assert.ok(PLAN.notes.includes(`Manifest ${STORAGE_LEGACY_UPLOADER_REL}. Nothing deployed.`));
  // Inspect (as the row stood before the apply): the applied bytes are READY, main's bytes ALREADY_ACCEPTED, any other
  // bytes a reconciliation stop.
  const inspect = { ...ENV, CHECKSOPS_PRODUCTION_DEPLOY_MODE: 'inspect', CHECKSOPS_PRODUCTION_OVERLAY_MEMBER: MEMBER };
  const planBeforeApply = legacyUploaderRecordPre(structuredClone(PLAN));
  assert.deepEqual(planBeforeApply.members[MEMBER], beforeApply);
  const ready = await run(inspect, { root: ROOT, plan: planBeforeApply, inspectLive: liveFor(MEMBER, { sha256: applied }) });
  assert.equal(ready.state, 'READY');
  assert.equal(ready.mutation, false);
  assert.equal((await run(inspect, { root: ROOT, inspectLive: liveFor(MEMBER, { sha256: onMain }) })).state, 'ALREADY_ACCEPTED');
  const before = JSON.parse(fs.readFileSync(path.join(ROOT, PARTNER_STORAGE_WRITES_REL), 'utf8')).members[MEMBER].live_sha256;
  await assert.rejects(
    run(inspect, { root: ROOT, inspectLive: liveFor(MEMBER, { sha256: before }) }),
    (error) => error.code === CODES.SOURCE_RECONCILIATION_REQUIRED,
  );
  // storage-write.mjs, which imports it, still follows it in plan order.
  assert.ok(PLAN.order.indexOf(MEMBER) < PLAN.order.indexOf('storage-write.mjs'));
  // The record (2026-11-24): main's bytes are live and the row expects them; the bytes it replaced are now refused.
  assert.equal(record.workstream_id, 'storage-legacy-uploader-folder-api-applied');
  assert.equal(record.deploy_authorized, false);
  assert.match(record.authorization, /^Record only \(2026-11-24\)/);
  assert.equal(record.live_lambda, 'checksops-production-prep-api');
  assert.deepEqual(record.members, { [MEMBER]: { live_sha256: onMain, accepted_sha256: onMain, operation: 'replace', previous_manifest: STORAGE_LEGACY_UPLOADER_REL } });
  assert.deepEqual(PLAN.members[MEMBER], { operation: 'replace', accepted_sha256: onMain, expected_live_sha256: onMain, sql_before: 'aws/workflows/sql/94_document_library_restore.sql', manifest: STORAGE_LEGACY_UPLOADER_APPLIED_REL });
  assert.equal(resolvePlannedMember(MEMBER, { root: ROOT, plan: PLAN }).ok, true);
  assert.equal((await run(inspect, { root: ROOT, inspectLive: liveFor(MEMBER, { sha256: onMain }) })).state, 'ALREADY_ACCEPTED');
  await assert.rejects(
    run(inspect, { root: ROOT, inspectLive: liveFor(MEMBER, { sha256: applied }) }),
    (error) => error.code === CODES.SOURCE_RECONCILIATION_REQUIRED,
  );
  for (const runId of ['45472305667', '45472476695', '45472773814', '45473313699', '45473553080']) {
    assert.match(record.notes, new RegExp(`\\b${runId}\\b`), runId);
    assert.match(PLAN.notes, new RegExp(runId), runId);
  }
  for (const text of ['92d84da8a24408d0917a996c5506e3f445e46be6', '"DEPLOY storage-write-auth.mjs TO PRODUCTION"',
    'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/45472476695', 'lS4Nu/Vn8lEH8f9hePemxQA5P2jzbUat2YuS7VgV5wA=',
    'c77e3ba0-f6d4-48c4-ac77-2b57d98adcfc', 'UdTxHKGrUt/YfxIQTzC4Ezm9o19BPRfygoW7zTNMmtI=', 'f10c4ade-5175-48af-8294-c20badad78fa', 'VERIFIED',
    'errors []', 'index.mjs is untouched', 'Not verified by this record']) {
    assert.ok(record.notes.includes(text), text);
  }
  assert.ok(PLAN.notes.includes(`Recorded in ${STORAGE_LEGACY_UPLOADER_APPLIED_REL}. The row expects the applied bytes and names the storage legacy uploader folder applied record.`));
});

test('Check Alt sign-in before the claim (2026-11-24, planning only): checkalt-submit.mjs REPLACE from the bytes production run 41535714283 applied, no SQL', async () => {
  const MEMBER = 'providers/production/checkalt-submit.mjs';
  const PREVIOUS_REL = 'aws/tests/fixtures/production-checkalt-hold-option1-applied-manifest-2026-11-02.json';
  const manifest = CHECKALT_AUTH_BEFORE_ATTEMPT;
  const onMain = sha(`aws/functions/api/${MEMBER}`);
  const previous = JSON.parse(fs.readFileSync(path.join(ROOT, PREVIOUS_REL), 'utf8'));
  const applied = previous.members[MEMBER].accepted_sha256;
  assert.equal(manifest.workstream_id, 'checkalt-auth-before-attempt-api');
  assert.equal(manifest.deploy_authorized, false);
  assert.match(manifest.authorization, /^Pending owner review \(2026-11-24\)\. Planning only/);
  assert.equal(manifest.live_lambda, 'checksops-production-prep-api');
  for (const text of ['CheckAlt auth failed [504]', 'markHttpAttempted', 'checkalt_auth_unavailable', 'provider_http_attempted_at NULL',
    '41535714283', 'read-only production overlay inspect must confirm', 'No release-lock change']) {
    assert.ok(manifest.notes.includes(text), text);
  }
  // From the bytes the Check Alt hold Option 1 apply put live (VERIFIED, production run 41535714283) to main's bytes.
  assert.match(previous.notes, /production apply run 41535714283 VERIFIED/);
  assert.equal(previous.members[MEMBER].live_sha256, applied);
  assert.deepEqual(manifest.members, { [MEMBER]: { live_sha256: applied, accepted_sha256: onMain, operation: 'replace', previous_manifest: PREVIOUS_REL } });
  assert.notEqual(onMain, applied);
  // No hold: no SQL before it.
  // Applied 2026-11-24 (production run 45487777493): the row expects main's bytes and names the applied record, which
  // chains to this planning manifest; read the row back as it stood before the apply.
  const record = JSON.parse(fs.readFileSync(path.join(ROOT, CHECKALT_AUTH_BEFORE_ATTEMPT_APPLIED_REL), 'utf8'));
  const beforeApply = { ...PLAN.members[MEMBER], expected_live_sha256: manifest.members[MEMBER].live_sha256, manifest: record.members[MEMBER].previous_manifest };
  assert.deepEqual(beforeApply, { operation: 'replace', accepted_sha256: onMain, expected_live_sha256: applied, sql_before: null, manifest: CHECKALT_AUTH_BEFORE_ATTEMPT_REL });
  assert.equal(resolvePlannedMember(MEMBER, { root: ROOT, plan: PLAN }).ok, true);
  assert.equal(approvalPhrase(MEMBER), `DEPLOY ${MEMBER} TO PRODUCTION`);
  assert.ok(PLAN.notes.includes(`checkalt-submit.mjs REPLACE ${applied.slice(0, 8)} -> ${onMain.slice(0, 8)}`));
  assert.ok(PLAN.notes.includes(`Manifest ${CHECKALT_AUTH_BEFORE_ATTEMPT_REL}. Nothing deployed.`));
  // Inspect (as the row stood before the apply): the applied bytes are READY, main's bytes ALREADY_ACCEPTED, any other
  // bytes a reconciliation stop.
  const inspect = { ...ENV, CHECKSOPS_PRODUCTION_DEPLOY_MODE: 'inspect', CHECKSOPS_PRODUCTION_OVERLAY_MEMBER: MEMBER };
  const planBeforeApply = authBeforeAttemptRecordPre(structuredClone(PLAN));
  assert.deepEqual(planBeforeApply.members[MEMBER], beforeApply);
  const ready = await run(inspect, { root: ROOT, plan: planBeforeApply, inspectLive: liveFor(MEMBER, { sha256: applied }) });
  assert.equal(ready.state, 'READY');
  assert.equal(ready.mutation, false);
  assert.equal((await run(inspect, { root: ROOT, inspectLive: liveFor(MEMBER, { sha256: onMain }) })).state, 'ALREADY_ACCEPTED');
  const optionABytes = JSON.parse(fs.readFileSync(path.join(ROOT, 'aws/tests/fixtures/production-checkalt-hold-option1-manifest-2026-11-02.json'), 'utf8')).members[MEMBER].live_sha256;
  await assert.rejects(
    run(inspect, { root: ROOT, inspectLive: liveFor(MEMBER, { sha256: optionABytes }) }),
    (error) => error.code === CODES.SOURCE_RECONCILIATION_REQUIRED,
  );
  // Poll (exports resolveSsoKey) still precedes submit in plan order; the sign-in now precedes the claim.
  assert.ok(PLAN.order.indexOf('providers/production/checkalt-poll.mjs') < PLAN.order.indexOf(MEMBER));
  const source = fs.readFileSync(path.join(API, MEMBER), 'utf8');
  const at = (needle) => source.indexOf(needle);
  assert.ok(at('jwt = await getCheckAltJwt(') > 0);
  assert.ok(at('jwt = await getCheckAltJwt(') < at('await markHttpAttempted(client, queued.row.id)'));
  assert.ok(at('await markHttpAttempted(client, queued.row.id)') < at("path: '/fincapture/deposit/process'"));
  // The record (2026-11-24): main's bytes are live and the row expects them; the bytes it replaced are now refused.
  assert.equal(record.workstream_id, 'checkalt-auth-before-attempt-api-applied');
  assert.equal(record.deploy_authorized, false);
  assert.match(record.authorization, /^Record only \(2026-11-24\)/);
  assert.equal(record.live_lambda, 'checksops-production-prep-api');
  assert.deepEqual(record.members, { [MEMBER]: { live_sha256: onMain, accepted_sha256: onMain, operation: 'replace', previous_manifest: CHECKALT_AUTH_BEFORE_ATTEMPT_REL } });
  assert.deepEqual(PLAN.members[MEMBER], { operation: 'replace', accepted_sha256: onMain, expected_live_sha256: onMain, sql_before: null, manifest: CHECKALT_AUTH_BEFORE_ATTEMPT_APPLIED_REL });
  assert.equal(resolvePlannedMember(MEMBER, { root: ROOT, plan: PLAN }).ok, true);
  assert.equal((await run(inspect, { root: ROOT, inspectLive: liveFor(MEMBER, { sha256: onMain }) })).state, 'ALREADY_ACCEPTED');
  await assert.rejects(
    run(inspect, { root: ROOT, inspectLive: liveFor(MEMBER, { sha256: applied }) }),
    (error) => error.code === CODES.SOURCE_RECONCILIATION_REQUIRED,
  );
  for (const runId of ['45486738591', '45486931546', '45487109921', '45487546112', '45487777493']) {
    assert.match(record.notes, new RegExp(`\\b${runId}\\b`), runId);
    assert.match(PLAN.notes, new RegExp(runId), runId);
  }
  for (const text of ['9b3c9d49e2f48cd9ef0c2eb0ad6f1ef27d9e688d', '"DEPLOY providers/production/checkalt-submit.mjs TO PRODUCTION"',
    'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/45486931546', 'UdTxHKGrUt/YfxIQTzC4Ezm9o19BPRfygoW7zTNMmtI=',
    'f10c4ade-5175-48af-8294-c20badad78fa', 'wyne27HeTJzvUw4QxG6UF50pW2isbcard0/RRMkx3/8=', '816840fe-6c3e-4587-9b05-6ebc2897bb9c', 'VERIFIED',
    'errors []', 'index.mjs is untouched', 'Not verified by this record']) {
    assert.ok(record.notes.includes(text), text);
  }
  assert.ok(PLAN.notes.includes(`Recorded in ${CHECKALT_AUTH_BEFORE_ATTEMPT_APPLIED_REL}. The row expects the applied bytes and names the Check Alt sign-in before the claim applied record.`));
});

test('Platform Finance P&L from collected money (2026-11-26, planning only): providers/parity/platform-finance.mjs REPLACE from the bytes production run 40001351087 applied, no SQL', async () => {
  const MEMBER = 'providers/parity/platform-finance.mjs';
  const PREVIOUS_REL = 'aws/tests/fixtures/production-platform-pnl-applied-manifest-2026-10-23.json';
  const manifest = PLATFORM_PNL_COLLECTED;
  // The row has moved on to the per-item provider cost REPLACE (2026-11-26, planning only) from the bytes this plan
  // applied (production run 45744634576): the row is read as it stood before that plan (rowBeforePerItem), and those
  // applied bytes (accepted) stand for main's.
  // (Applied 2026-11-26, production run 45819277560: the applied record is read back to the plan it applied.)
  // (The row has since moved on again, to the check activity REPLACE, 2026-11-29, planning only: that plan is read
  // back first.)
  const perItemMovedOn = PLATFORM_PNL_PER_ITEM_COST_RELS.includes(platformPnlCheckActivityPre(structuredClone(PLAN)).members[MEMBER].manifest);
  const onMain = sha(`aws/functions/api/${MEMBER}`);
  const accepted = perItemMovedOn ? PLATFORM_PNL_COLLECTED_APPLIED_BYTES : onMain;
  const rowBeforePerItem = platformPnlPerItemCostPre(structuredClone(PLAN)).members[MEMBER];
  const previous = JSON.parse(fs.readFileSync(path.join(ROOT, PREVIOUS_REL), 'utf8'));
  const applied = previous.members[MEMBER].accepted_sha256;
  assert.equal(manifest.workstream_id, 'production-platform-pnl-collected');
  assert.equal(manifest.deploy_authorized, false);
  assert.match(manifest.authorization, /^Pending owner review \(2026-11-26\)\. Planning only/);
  assert.equal(manifest.live_lambda, 'checksops-production-prep-api');
  for (const text of ['Revenue is what we collected.', 'completed payouts to recipients only each counted once', 'Check alt charges $0.68 per check.',
    'Moov charges $500 minimum.', 'tenant_maintenance_payments', 'billing_verification', 'sendRecipientKey', 'moov_minimum_topup_cents',
    'sources_unavailable', 'PROVIDER_COST_RATES', '40001351087', 'read-only production overlay inspect must confirm', 'No release-lock change']) {
    assert.ok(manifest.notes.includes(text), text);
  }
  // From the bytes the P&L accuracy apply put live (VERIFIED, production run 40001351087) to main's bytes.
  assert.match(previous.notes, /production apply run 40001351087 /);
  assert.match(previous.notes, /VERIFIED, 5b1ccfdb live/);
  assert.equal(previous.members[MEMBER].live_sha256, applied);
  assert.deepEqual(manifest.members, { [MEMBER]: { live_sha256: applied, accepted_sha256: accepted, operation: 'replace', previous_manifest: PREVIOUS_REL } });
  assert.notEqual(accepted, applied);
  // No hold: no SQL before it.
  // Applied 2026-11-26 (production run 45744634576): the row expects main's bytes and names the applied record, which
  // chains to this planning manifest; read the row back as it stood before the apply.
  const record = JSON.parse(fs.readFileSync(path.join(ROOT, PLATFORM_PNL_COLLECTED_APPLIED_REL), 'utf8'));
  const beforeApply = { ...rowBeforePerItem, expected_live_sha256: manifest.members[MEMBER].live_sha256, manifest: record.members[MEMBER].previous_manifest };
  assert.deepEqual(beforeApply, { operation: 'replace', accepted_sha256: accepted, expected_live_sha256: applied, sql_before: null, manifest: PLATFORM_PNL_COLLECTED_REL });
  assert.equal(resolvePlannedMember(MEMBER, { root: ROOT, plan: PLAN }).ok, true);
  assert.equal(approvalPhrase(MEMBER), `DEPLOY ${MEMBER} TO PRODUCTION`);
  assert.ok(PLAN.notes.includes(`${MEMBER} REPLACE ${applied.slice(0, 8)} -> ${accepted.slice(0, 8)}`));
  assert.ok(PLAN.notes.includes(`Manifest ${PLATFORM_PNL_COLLECTED_REL}. Nothing deployed.`));
  // Inspect (as the row stood before the apply): the applied bytes are READY, main's bytes ALREADY_ACCEPTED, any other
  // bytes a reconciliation stop.
  const inspect = { ...ENV, CHECKSOPS_PRODUCTION_DEPLOY_MODE: 'inspect', CHECKSOPS_PRODUCTION_OVERLAY_MEMBER: MEMBER };
  const planBeforeApply = platformPnlCollectedRecordPre(structuredClone(PLAN));
  assert.deepEqual(planBeforeApply.members[MEMBER], beforeApply);
  // (Replayed with main's bytes, as other replays are: the guard accepts only main's bytes.)
  const replay = structuredClone(planBeforeApply);
  replay.members[MEMBER] = { ...beforeApply, accepted_sha256: onMain };
  const ready = await run(inspect, { root: ROOT, plan: replay, inspectLive: liveFor(MEMBER, { sha256: applied }) });
  assert.equal(ready.state, 'READY');
  assert.equal(ready.mutation, false);
  assert.equal((await run(inspect, { root: ROOT, inspectLive: liveFor(MEMBER, { sha256: onMain }) })).state, 'ALREADY_ACCEPTED');
  const preAccuracyBytes = JSON.parse(fs.readFileSync(path.join(ROOT, 'aws/tests/fixtures/production-platform-pnl-manifest-2026-10-23.json'), 'utf8')).members[MEMBER].live_sha256;
  await assert.rejects(
    run(inspect, { root: ROOT, inspectLive: liveFor(MEMBER, { sha256: preAccuracyBytes }) }),
    (error) => error.code === CODES.SOURCE_RECONCILIATION_REQUIRED,
  );
  // The read model still precedes the production handler that imports it, and imports nothing new: the same five
  // modules as the applied bytes (two static, three loaded on demand), not the billing engine whose rules it mirrors.
  assert.ok(PLAN.order.indexOf(MEMBER) < PLAN.order.indexOf('providers/production/platform-finance.mjs'));
  const source = fs.readFileSync(path.join(API, MEMBER), 'utf8');
  assert.deepEqual(localImports(source, MEMBER).sort(), ['data.mjs', 'provider-secrets.mjs', 'providers/parity/caller.mjs', 'providers/parity/moov-client.mjs', 'sandbox-credentials.mjs']);
  // The legacy fee ledger and the per-transfer fee columns are no longer read.
  for (const gone of ['platform_fee_line_items', 'platform_fee_cents', 'provider_fee_cents']) assert.equal(source.includes(gone), false, gone);
  // The record (2026-11-26): main's bytes are live and the row expects them; the bytes it replaced are now refused.
  assert.equal(record.workstream_id, 'production-platform-pnl-collected-applied');
  assert.equal(record.deploy_authorized, false);
  assert.match(record.authorization, /^Record only \(2026-11-26\)/);
  assert.equal(record.live_lambda, 'checksops-production-prep-api');
  assert.deepEqual(record.members, { [MEMBER]: { live_sha256: accepted, accepted_sha256: accepted, operation: 'replace', previous_manifest: PLATFORM_PNL_COLLECTED_REL } });
  assert.deepEqual(rowBeforePerItem, { operation: 'replace', accepted_sha256: accepted, expected_live_sha256: accepted, sql_before: null, manifest: PLATFORM_PNL_COLLECTED_APPLIED_REL });
  assert.equal(resolvePlannedMember(MEMBER, { root: ROOT, plan: PLAN }).ok, true);
  await assert.rejects(
    run(inspect, { root: ROOT, inspectLive: liveFor(MEMBER, { sha256: applied }) }),
    (error) => error.code === CODES.SOURCE_RECONCILIATION_REQUIRED,
  );
  for (const runId of ['45743472466', '45743754116', '45744443663', '45744235978', '45744634576']) {
    assert.match(record.notes, new RegExp(`\\b${runId}\\b`), runId);
    assert.match(PLAN.notes, new RegExp(runId), runId);
  }
  for (const text of ['c11e4ddc2513a316b20e159239bfb8d804e0c483', '"DEPLOY providers/parity/platform-finance.mjs TO PRODUCTION"',
    'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/45743754116', 'SCTaeQ8sLpsMRXTc6NkswBu30/Zg8aiIyvJjxmcIC/Y=',
    '1a13d5a7-c07a-4429-a796-832c0afdd849', 'B7pnMSPcBWmcRl2cZfO4YNV9nIpOselmkH7nwP/h2Bk=', '3b503ebd-8222-437e-aefa-ccabad6a8337', 'VERIFIED',
    'errors []', 'Not read for this record', 'Not verified by this record']) {
    assert.ok(record.notes.includes(text), text);
  }
  assert.ok(PLAN.notes.includes(`Recorded in ${PLATFORM_PNL_COLLECTED_APPLIED_REL}. The row expects the applied bytes and names the Platform Finance P&L from collected money applied record.`));
});

test('Platform Finance P&L provider cost from per-item fees only (2026-11-26, planning only): providers/parity/platform-finance.mjs REPLACE from the bytes production run 45744634576 applied, no SQL', async () => {
  const MEMBER = 'providers/parity/platform-finance.mjs';
  const PREVIOUS_REL = PLATFORM_PNL_COLLECTED_APPLIED_REL;
  const manifest = PLATFORM_PNL_PER_ITEM_COST;
  // The row has moved on to the check activity REPLACE (2026-11-29, planning only) from the bytes this plan applied
  // (production run 45819277560): the row is read as it stood before that plan (rowBeforeCheckActivity), and those
  // applied bytes (accepted) stand for main's.
  // (Applied 2026-11-29, production run 46313787492: the applied record is read back to the plan it applied.)
  const checkActivityMovedOn = PLATFORM_PNL_CHECK_ACTIVITY_RELS.includes(PLAN.members[MEMBER].manifest);
  const onMain = sha(`aws/functions/api/${MEMBER}`);
  const accepted = checkActivityMovedOn ? PLATFORM_PNL_PER_ITEM_COST_APPLIED_BYTES : onMain;
  const rowBeforeCheckActivity = platformPnlCheckActivityPre(structuredClone(PLAN)).members[MEMBER];
  const previous = JSON.parse(fs.readFileSync(path.join(ROOT, PREVIOUS_REL), 'utf8'));
  const applied = previous.members[MEMBER].accepted_sha256;
  assert.equal(manifest.workstream_id, 'production-platform-pnl-per-item-cost');
  assert.equal(manifest.deploy_authorized, false);
  assert.match(manifest.authorization, /^Pending owner review \(2026-11-26\)\. Planning only/);
  assert.equal(manifest.live_lambda, 'checksops-production-prep-api');
  for (const text of ['Show 2 column for provider costs, one for disbursements ( $0.25 and $0.40) and one for check processing ($0.68).',
    'The minimum for Check Alt is $1000 and Moov is $500 but we still charge our fees and collect profit based on the fees above',
    'apply no monthly minimum', 'provider_cost_cents = checkalt_cost_cents + moov_cost_cents', 'profit_cents = revenue_cents - provider_cost_cents',
    'check_processing_cost_cents', 'disbursement_cost_cents', 'moov_minimum_topup_cents stays on months and totals', 'always 0',
    'checkalt_monthly_minimum_cents 100000', 'moov_monthly_minimum_cents 50000', 'provider_minimums', 'no key is removed', '45744634576',
    'read-only production overlay inspect must confirm', 'No frontend change', 'No release-lock change', 'Nothing deployed.']) {
    assert.ok(manifest.notes.includes(text), text);
  }
  // From the bytes the P&L from collected money apply put live (VERIFIED, production run 45744634576) to main's bytes.
  assert.match(previous.notes, /apply run 45744634576 /);
  assert.match(previous.notes, /read dee78f11 live, VERIFIED/);
  assert.equal(previous.members[MEMBER].live_sha256, applied);
  assert.equal(applied, PLATFORM_PNL_COLLECTED_APPLIED_BYTES);
  assert.deepEqual(manifest.members, { [MEMBER]: { live_sha256: applied, accepted_sha256: accepted, operation: 'replace', previous_manifest: PREVIOUS_REL } });
  assert.notEqual(accepted, applied);
  // No hold: no SQL before it.
  // Applied 2026-11-26 (production run 45819277560): the row expects main's bytes and names the applied record, which
  // chains to this planning manifest; read the row back as it stood before the apply.
  const record = JSON.parse(fs.readFileSync(path.join(ROOT, PLATFORM_PNL_PER_ITEM_COST_APPLIED_REL), 'utf8'));
  const beforeApply = { ...rowBeforeCheckActivity, expected_live_sha256: manifest.members[MEMBER].live_sha256, manifest: record.members[MEMBER].previous_manifest };
  assert.deepEqual(beforeApply, { operation: 'replace', accepted_sha256: accepted, expected_live_sha256: applied, sql_before: null, manifest: PLATFORM_PNL_PER_ITEM_COST_REL });
  assert.equal(resolvePlannedMember(MEMBER, { root: ROOT, plan: PLAN }).ok, true);
  assert.equal(approvalPhrase(MEMBER), `DEPLOY ${MEMBER} TO PRODUCTION`);
  assert.ok(manifest.notes.includes(`${MEMBER} REPLACE ${applied.slice(0, 8)} -> ${accepted.slice(0, 8)}`));
  assert.ok(PLAN.notes.includes(`${MEMBER} REPLACE ${applied.slice(0, 8)} -> ${accepted.slice(0, 8)}`));
  assert.ok(PLAN.notes.includes(`Manifest ${PLATFORM_PNL_PER_ITEM_COST_REL}. Nothing deployed.`));
  // Read back, the row is the applied record's.
  assert.deepEqual(platformPnlPerItemCostPre(structuredClone(PLAN)).members[MEMBER],
    { operation: 'replace', accepted_sha256: applied, expected_live_sha256: applied, sql_before: null, manifest: PREVIOUS_REL });
  // Inspect (as the row stood before the apply): the applied bytes are READY, main's bytes ALREADY_ACCEPTED, any other
  // bytes a reconciliation stop.
  const inspect = { ...ENV, CHECKSOPS_PRODUCTION_DEPLOY_MODE: 'inspect', CHECKSOPS_PRODUCTION_OVERLAY_MEMBER: MEMBER };
  const planBeforeApply = platformPnlPerItemCostRecordPre(structuredClone(PLAN));
  assert.deepEqual(planBeforeApply.members[MEMBER], beforeApply);
  // (Replayed with main's bytes, as other replays are: the guard accepts only main's bytes.)
  const replay = structuredClone(planBeforeApply);
  replay.members[MEMBER] = { ...beforeApply, accepted_sha256: onMain };
  const ready = await run(inspect, { root: ROOT, plan: replay, inspectLive: liveFor(MEMBER, { sha256: applied }) });
  assert.equal(ready.state, 'READY');
  assert.equal(ready.mutation, false);
  assert.equal((await run(inspect, { root: ROOT, inspectLive: liveFor(MEMBER, { sha256: onMain }) })).state, 'ALREADY_ACCEPTED');
  const accuracyBytes = PLATFORM_PNL_APPLIED_BYTES;
  const preAccuracyBytes = JSON.parse(fs.readFileSync(path.join(ROOT, 'aws/tests/fixtures/production-platform-pnl-manifest-2026-10-23.json'), 'utf8')).members[MEMBER].live_sha256;
  for (const older of [accuracyBytes, preAccuracyBytes, 'c'.repeat(64)]) {
    assert.notEqual(older, applied);
    await assert.rejects(
      run(inspect, { root: ROOT, inspectLive: liveFor(MEMBER, { sha256: older }) }),
      (error) => error.code === CODES.SOURCE_RECONCILIATION_REQUIRED,
      older,
    );
  }
  // The read model still precedes the production handler that imports it, and imports nothing new.
  assert.ok(PLAN.order.indexOf(MEMBER) < PLAN.order.indexOf('providers/production/platform-finance.mjs'));
  const source = fs.readFileSync(path.join(API, MEMBER), 'utf8');
  assert.deepEqual(localImports(source, MEMBER).sort(), ['data.mjs', 'provider-secrets.mjs', 'providers/parity/caller.mjs', 'providers/parity/moov-client.mjs', 'sandbox-credentials.mjs']);
  // No monthly minimum is computed any more: the top-up key is the constant 0 and the minimums are only named in the rates.
  assert.match(source, /moov_minimum_topup_cents: 0 \}/);
  for (const gone of ['topupByMonth', 'firstPayoutMonth', 'pnlNextMonth']) assert.equal(source.includes(gone), false, gone);
  for (const key of ['check_processing_cost_cents', 'disbursement_cost_cents', 'checkalt_monthly_minimum_cents: 100000', 'moov_monthly_minimum_cents: 50000', 'provider_minimums']) {
    assert.ok(source.includes(key), key);
  }
  // The record (2026-11-26): main's bytes are live and the row expects them; the bytes it replaced are now refused.
  assert.equal(record.workstream_id, 'production-platform-pnl-per-item-cost-applied');
  assert.equal(record.deploy_authorized, false);
  assert.match(record.authorization, /^Record only \(2026-11-26\)/);
  assert.equal(record.live_lambda, 'checksops-production-prep-api');
  assert.deepEqual(record.members, { [MEMBER]: { live_sha256: accepted, accepted_sha256: accepted, operation: 'replace', previous_manifest: PLATFORM_PNL_PER_ITEM_COST_REL } });
  assert.deepEqual(rowBeforeCheckActivity, { operation: 'replace', accepted_sha256: accepted, expected_live_sha256: accepted, sql_before: null, manifest: PLATFORM_PNL_PER_ITEM_COST_APPLIED_REL });
  assert.equal(resolvePlannedMember(MEMBER, { root: ROOT, plan: PLAN }).ok, true);
  await assert.rejects(
    run(inspect, { root: ROOT, inspectLive: liveFor(MEMBER, { sha256: applied }) }),
    (error) => error.code === CODES.SOURCE_RECONCILIATION_REQUIRED,
  );
  for (const runId of ['45817550107', '45817685011', '45818192750', '45818197991', '45819277560']) {
    assert.match(record.notes, new RegExp(`\\b${runId}\\b`), runId);
    assert.match(PLAN.notes, new RegExp(runId), runId);
  }
  // The first staging inspect (failed at its smoke, nothing applied) is in the record only.
  assert.match(record.notes, /\b45812481347\b/);
  for (const text of ['235b0f6f66cc917b268573bcaa1f80e0d4ff9ffb', '"DEPLOY providers/parity/platform-finance.mjs TO PRODUCTION"', '"deploy it to staging"',
    'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/45817685011', 'B7pnMSPcBWmcRl2cZfO4YNV9nIpOselmkH7nwP/h2Bk=',
    '3b503ebd-8222-437e-aefa-ccabad6a8337', '0BAQzmST+x//JqZcPFX6jdkgDS6lKSlsZBMgHK4qV1o=', '55fc8834-701f-4d10-8bc2-641beed8aef5', 'VERIFIED',
    'errors []', 'Not read for this record', 'Not verified by this record']) {
    assert.ok(record.notes.includes(text), text);
  }
  assert.ok(PLAN.notes.includes(`Recorded in ${PLATFORM_PNL_PER_ITEM_COST_APPLIED_REL}. The row expects the applied bytes and names the Platform Finance P&L provider cost from per-item fees only applied record.`));
});

test('Platform Finance P&L check activity per organization (2026-11-29, planning only): providers/parity/platform-finance.mjs REPLACE from the bytes production run 45819277560 applied, no SQL', async () => {
  const MEMBER = 'providers/parity/platform-finance.mjs';
  const PREVIOUS_REL = PLATFORM_PNL_PER_ITEM_COST_APPLIED_REL;
  const manifest = PLATFORM_PNL_CHECK_ACTIVITY;
  const onMain = sha(`aws/functions/api/${MEMBER}`);
  const previous = JSON.parse(fs.readFileSync(path.join(ROOT, PREVIOUS_REL), 'utf8'));
  const applied = previous.members[MEMBER].accepted_sha256;
  assert.equal(manifest.workstream_id, 'production-platform-pnl-check-activity');
  assert.equal(manifest.deploy_authorized, false);
  assert.match(manifest.authorization, /^Pending owner review \(2026-11-29\)\. Planning only/);
  assert.equal(manifest.live_lambda, 'checksops-production-prep-api');
  for (const text of ['"All time totals"', '"Do not count returned"', '"completed payments only"', 'check_intake_items', 'source_check_id',
    'shared_checks is not joined', 'a returned one included', 'check_stage not returned', 'checks_deposited_undated_count', 'pnlTransferIsCompleted',
    'a payroll or free-form send has no check_id', 'disbursement_splits', 'disbursement_batches', 'checks_released_cents is the two together',
    'check_activity { scope all_time, totals, notes }', 'totals and months are the 12-month window and are unchanged', 'no key is removed',
    'check_activity, check_releases_sent and check_releases_recorded', 'null, never 0', 'test-account organizations are left out',
    'platform owner check', 'Not verified by this manifest', '45819277560', 'read-only production overlay inspect must confirm',
    'No frontend change', 'No release-lock change', 'Nothing deployed.']) {
    assert.ok(manifest.notes.includes(text), text);
  }
  // From the bytes the per-item provider cost apply put live (VERIFIED, production run 45819277560) to main's bytes.
  assert.match(previous.notes, /apply run 45819277560 /);
  assert.match(previous.notes, /read 94a67690 live, VERIFIED/);
  assert.equal(previous.members[MEMBER].live_sha256, applied);
  assert.equal(applied, PLATFORM_PNL_PER_ITEM_COST_APPLIED_BYTES);
  assert.deepEqual(manifest.members, { [MEMBER]: { live_sha256: applied, accepted_sha256: onMain, operation: 'replace', previous_manifest: PREVIOUS_REL } });
  assert.notEqual(onMain, applied);
  // No hold: no SQL before it.
  // Applied 2026-11-29 (production run 46313787492): the row expects main's bytes and names the applied record, which
  // chains to this planning manifest; read the row back as it stood before the apply.
  const record = JSON.parse(fs.readFileSync(path.join(ROOT, PLATFORM_PNL_CHECK_ACTIVITY_APPLIED_REL), 'utf8'));
  const beforeApply = { ...PLAN.members[MEMBER], expected_live_sha256: manifest.members[MEMBER].live_sha256, manifest: record.members[MEMBER].previous_manifest };
  assert.deepEqual(beforeApply, { operation: 'replace', accepted_sha256: onMain, expected_live_sha256: applied, sql_before: null, manifest: PLATFORM_PNL_CHECK_ACTIVITY_REL });
  assert.equal(resolvePlannedMember(MEMBER, { root: ROOT, plan: PLAN }).ok, true);
  assert.equal(approvalPhrase(MEMBER), `DEPLOY ${MEMBER} TO PRODUCTION`);
  assert.ok(manifest.notes.includes(`${MEMBER} REPLACE ${applied.slice(0, 8)} -> ${onMain.slice(0, 8)}`));
  assert.ok(PLAN.notes.includes(`${MEMBER} REPLACE ${applied.slice(0, 8)} -> ${onMain.slice(0, 8)}`));
  assert.ok(PLAN.notes.includes(`Manifest ${PLATFORM_PNL_CHECK_ACTIVITY_REL}. Nothing deployed.`));
  // Read back, the row is the applied record's.
  assert.deepEqual(platformPnlCheckActivityPre(structuredClone(PLAN)).members[MEMBER],
    { operation: 'replace', accepted_sha256: applied, expected_live_sha256: applied, sql_before: null, manifest: PREVIOUS_REL });
  // Inspect (as the row stood before the apply): the applied bytes are READY, main's bytes ALREADY_ACCEPTED, any other
  // bytes a reconciliation stop.
  const inspect = { ...ENV, CHECKSOPS_PRODUCTION_DEPLOY_MODE: 'inspect', CHECKSOPS_PRODUCTION_OVERLAY_MEMBER: MEMBER };
  const planBeforeApply = platformPnlCheckActivityRecordPre(structuredClone(PLAN));
  assert.deepEqual(planBeforeApply.members[MEMBER], beforeApply);
  const ready = await run(inspect, { root: ROOT, plan: planBeforeApply, inspectLive: liveFor(MEMBER, { sha256: applied }) });
  assert.equal(ready.state, 'READY');
  assert.equal(ready.mutation, false);
  assert.equal((await run(inspect, { root: ROOT, inspectLive: liveFor(MEMBER, { sha256: onMain }) })).state, 'ALREADY_ACCEPTED');
  const preAccuracyBytes = JSON.parse(fs.readFileSync(path.join(ROOT, 'aws/tests/fixtures/production-platform-pnl-manifest-2026-10-23.json'), 'utf8')).members[MEMBER].live_sha256;
  for (const older of [PLATFORM_PNL_COLLECTED_APPLIED_BYTES, PLATFORM_PNL_APPLIED_BYTES, preAccuracyBytes, 'c'.repeat(64)]) {
    assert.notEqual(older, applied);
    await assert.rejects(
      run(inspect, { root: ROOT, inspectLive: liveFor(MEMBER, { sha256: older }) }),
      (error) => error.code === CODES.SOURCE_RECONCILIATION_REQUIRED,
      older,
    );
  }
  // The read model still precedes the production handler that imports it, and imports nothing new.
  assert.ok(PLAN.order.indexOf(MEMBER) < PLAN.order.indexOf('providers/production/platform-finance.mjs'));
  const source = fs.readFileSync(path.join(API, MEMBER), 'utf8');
  assert.deepEqual(localImports(source, MEMBER).sort(), ['data.mjs', 'provider-secrets.mjs', 'providers/parity/caller.mjs', 'providers/parity/moov-client.mjs', 'sandbox-credentials.mjs']);
  // The three all-time reads, each through pnlRead under its own source name; shares are not read.
  for (const key of ["'check_activity', 'check_releases_sent', 'check_releases_recorded'", 'FROM public.check_intake_items', "(external_origin->>'source_check_id') IS NULL",
    'WHERE check_id IS NOT NULL', 'FROM public.disbursement_splits s', 'JOIN public.disbursement_batches b ON b.id = s.batch_id', "scope: 'all_time'",
    'checks_received_count', 'checks_received_cents', 'checks_deposited_count', 'checks_deposited_cents', 'checks_deposited_undated_count',
    'checks_released_cents', 'checks_released_sent_cents', 'checks_released_recorded_cents']) {
    assert.ok(source.includes(key), key);
  }
  assert.equal(source.includes('shared_checks'), false);
  // The read model is still read-only: no statement that writes.
  assert.equal(/\b(INSERT INTO|UPDATE public\.|DELETE FROM)\b/.test(source), false);
  // The record (2026-11-29): main's bytes are live and the row expects them; the bytes it replaced are now refused.
  assert.equal(record.workstream_id, 'production-platform-pnl-check-activity-applied');
  assert.equal(record.deploy_authorized, false);
  assert.match(record.authorization, /^Record only \(2026-11-29\)/);
  assert.equal(record.live_lambda, 'checksops-production-prep-api');
  assert.deepEqual(record.members, { [MEMBER]: { live_sha256: onMain, accepted_sha256: onMain, operation: 'replace', previous_manifest: PLATFORM_PNL_CHECK_ACTIVITY_REL } });
  assert.deepEqual(PLAN.members[MEMBER], { operation: 'replace', accepted_sha256: onMain, expected_live_sha256: onMain, sql_before: null, manifest: PLATFORM_PNL_CHECK_ACTIVITY_APPLIED_REL });
  assert.equal(resolvePlannedMember(MEMBER, { root: ROOT, plan: PLAN }).ok, true);
  await assert.rejects(
    run(inspect, { root: ROOT, inspectLive: liveFor(MEMBER, { sha256: applied }) }),
    (error) => error.code === CODES.SOURCE_RECONCILIATION_REQUIRED,
  );
  for (const runId of ['46302857892', '46304085370', '46304637855', '46304646014', '46313787492', '46314280322']) {
    assert.match(record.notes, new RegExp(`\\b${runId}\\b`), runId);
    assert.match(PLAN.notes, new RegExp(runId), runId);
  }
  for (const text of ['8765844d0bfc492068fc4195646d248ccdce3bb9', '"DEPLOY providers/parity/platform-finance.mjs TO PRODUCTION"', '"deploy it to staging"',
    'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/46304085370', '0BAQzmST+x//JqZcPFX6jdkgDS6lKSlsZBMgHK4qV1o=',
    '55fc8834-701f-4d10-8bc2-641beed8aef5', 'Ow+f7wgrzyV0genfcBgOnFab1Y0B1x9U7P2Z0BYYkQo=', 'd290cc5d-978e-40a3-a7d4-8f7c3162bf2e', 'VERIFIED',
    'ALREADY_ACCEPTED', '2b45183ae7cc67fc21363090db8c3c4d83d38318c3e230a6dc5718bfd64e3476', '6790 other members preserved', 'errors []',
    'as observed by the operator', 'Not read for this record', 'Not verified by this record']) {
    assert.ok(record.notes.includes(text), text);
  }
  assert.ok(PLAN.notes.includes(`Recorded in ${PLATFORM_PNL_CHECK_ACTIVITY_APPLIED_REL}. The row expects the applied bytes and names the Platform Finance P&L check activity per organization applied record.`));
});

test('Tenant company type API field (2026-12-02, planning only): tenant-billing-handlers.mjs REPLACE from the bytes production run 43548654658 applied, held on SQL 175 (recorded live in staging and production)', async () => {
  const MEMBER = 'tenant-billing-handlers.mjs';
  const PREVIOUS_REL = VENDOR_API_APPLIED_REL;
  const manifest = COMPANY_TYPE_API;
  const onMain = sha(`aws/functions/api/${MEMBER}`);
  const previous = JSON.parse(fs.readFileSync(path.join(ROOT, PREVIOUS_REL), 'utf8'));
  const applied = previous.members[MEMBER].accepted_sha256;
  assert.equal(manifest.workstream_id, 'production-tenant-company-type-api');
  assert.equal(manifest.deploy_authorized, false);
  assert.match(manifest.authorization, /^Pending owner review \(2026-12-02\)\. Planning only/);
  assert.equal(manifest.live_lambda, 'checksops-production-prep-api');
  for (const text of ['"For deductible build option A company settings. Platform tenant sets it. There should be a drop down to select the type of company. If a company does both we will leave it as contractor so they see the deductible."',
    'profile-update', 'TENANT_PROFILE_KEYS gains company_type', 'contractor and public_adjuster', 'refused before any SQL', '400 invalid_value, field company_type',
    'tenantProfileError', '403 platform_owner_required', 'No key is removed and no import is added', 'A company that does both stays a contractor',
    'sql_before aws/workflows/sql/175_tenant_company_type.sql', '46881135966', '46882035713', '19bc3e23-6f7f-4fa6-9cb8-291089e73e5b', 'record #2139',
    'Not verified by this manifest', '43548654658', 'read-only production overlay inspect must confirm', 'No frontend change', 'drop down on the platform owner\'s tenant page is a later, separate step',
    'No release-lock change', 'No owner approval exists for any overlay run of this member', 'Nothing deployed.']) {
    assert.ok(manifest.notes.includes(text), text);
  }
  // No approval is recorded anywhere for this plan: the owner's words are the decision to build it, not a deploy approval.
  assert.doesNotMatch(manifest.notes, /DEPLOY tenant-billing-handlers\.mjs TO PRODUCTION/);
  // From the bytes the vendor payments API apply put live (VERIFIED, production run 43548654658) to main's bytes.
  assert.match(previous.notes, /production apply run 43548654658 /);
  assert.match(previous.notes, /VERIFIED with 7d606a2b live/);
  assert.equal(previous.members[MEMBER].live_sha256, applied);
  assert.equal(applied, VENDOR_API_HANDLERS_APPLIED_BYTES);
  assert.deepEqual(manifest.members, { [MEMBER]: { live_sha256: applied, accepted_sha256: onMain, operation: 'replace', previous_manifest: PREVIOUS_REL } });
  assert.notEqual(onMain, applied);
  // The hold: SQL 175 (the column and the setter's company_type branch), in place of SQL 154; one hold per row.
  // Applied 2026-12-02 (production run 46922051673): the row expects main's bytes and names the applied record, which
  // chains to this planning manifest; read the row back as it stood before the apply.
  const record = JSON.parse(fs.readFileSync(path.join(ROOT, COMPANY_TYPE_API_APPLIED_REL), 'utf8'));
  const beforeApply = { ...PLAN.members[MEMBER], expected_live_sha256: manifest.members[MEMBER].live_sha256, manifest: record.members[MEMBER].previous_manifest };
  assert.deepEqual(beforeApply, { operation: 'replace', accepted_sha256: onMain, expected_live_sha256: applied, sql_before: SQL175_FILE, manifest: COMPANY_TYPE_API_REL });
  assert.equal(resolvePlannedMember(MEMBER, { root: ROOT, plan: PLAN }).ok, true);
  assert.equal(approvalPhrase(MEMBER), `DEPLOY ${MEMBER} TO PRODUCTION`);
  assert.ok(manifest.notes.includes(`${MEMBER} REPLACE ${applied.slice(0, 8)} -> ${onMain.slice(0, 8)}`));
  assert.ok(PLAN.notes.includes(`${MEMBER} REPLACE ${applied.slice(0, 8)} -> ${onMain.slice(0, 8)}`));
  assert.ok(PLAN.notes.includes(`Manifest ${COMPANY_TYPE_API_REL}. Nothing deployed.`));
  assert.ok(PLAN.notes.includes('Tenant company type API field (2026-12-02, planning only; owner 2026-12-01 "For deductible build option A company settings.'));
  assert.ok(PLAN.notes.includes('No owner approval exists for any overlay run of it.'));
  // Read back, the row is the applied record's, on its SQL 154 hold, and nothing waits on SQL 175; no member added, order unchanged.
  const before = companyTypeApiPre(structuredClone(PLAN));
  assert.deepEqual(before.members[MEMBER], { operation: 'replace', accepted_sha256: applied, expected_live_sha256: applied, sql_before: SQL154_FILE, manifest: PREVIOUS_REL });
  assert.equal(before.sql_prerequisites[SQL175_FILE], undefined);
  assert.deepEqual(before.order, PLAN.order);
  assert.deepEqual(Object.keys(before.members), Object.keys(PLAN.members));
  assert.deepEqual(Object.keys(PLAN.members).filter((name) => PLAN.members[name].sql_before === SQL175_FILE), [MEMBER]);
  // SQL 175 is recorded verified live in production from its retired pin's applied record (#2139), and in staging from its
  // guarded staging SQL executor apply run (the pin's staging acceptance).
  const pin = JSON.parse(fs.readFileSync(path.join(ROOT, 'ops/deployment-guard/sql175-tenant-company-type-production-apply.json'), 'utf8'));
  assert.equal(pin.filename, SQL175_FILE);
  assert.equal(pin.source_sha256, sha(SQL175_FILE));
  assert.equal(pin.execute, false);
  assert.equal(pin.applied.result, 'applied');
  assert.equal(pin.applied.receipt.after_hash, pin.intended_replacement_sha256);
  const pre = PLAN.sql_prerequisites[SQL175_FILE];
  assert.equal(pre.verified_live, true);
  for (const text of [`${pin.applied.date} guarded production SQL one-shot`, `SSM ${pin.applied.apply_ssm_command_id}`, `run ${pin.applied.one_shot_run_id}`, pin.applied.workstream_id,
    `main ${pin.applied.source_commit.slice(0, 9)}`, pin.applied.one_use_id, `before ${pin.applied.receipt.before_hash.slice(0, 8)}…`, `after ${pin.intended_replacement_sha256.slice(0, 8)}…`,
    `SSM ${pin.applied.post_apply_inspect_ssm_command_id}`, 'ops/production-sql-175-apply.md', 'ops/deployment-guard/sql175-tenant-company-type-production-apply.json', 'record #2139',
    'Its predecessor SQL 102 is recorded live above.']) {
    assert.ok(pre.evidence.includes(text), text);
  }
  assert.deepEqual(pin.predecessors, ['sql102']);
  assert.equal(PLAN.sql_prerequisites['aws/workflows/sql/102_platform_owner_tenant_profile.sql'].verified_live, true);
  assert.ok(Object.keys(PLAN.sql_prerequisites).indexOf('aws/workflows/sql/102_platform_owner_tenant_profile.sql') < Object.keys(PLAN.sql_prerequisites).indexOf(SQL175_FILE));
  const staging = JSON.parse(fs.readFileSync(path.join(ROOT, 'ops/deployment-guard/staging-sql-live.json'), 'utf8')).sql[SQL175_FILE];
  assert.equal(staging.verified_live, true);
  const stagingRun = pin.staging_acceptance.reference.split('/runs/')[1];
  assert.match(stagingRun, /^[0-9]{11}$/);
  for (const text of ['Guarded staging SQL executor apply of sql175-tenant-company-type on 2026-12-02', `run ${stagingRun}`, 'read-live run 46882035713 already_applied true',
    `before ${pin.expected_live_definition_sha256.slice(0, 8)}…`, `after ${pin.intended_replacement_sha256.slice(0, 8)}…`]) {
    assert.ok(staging.evidence.includes(text), text);
  }
  // The same runs and hashes as the pin's staging acceptance records them.
  for (const text of [`Guarded staging SQL executor apply of sql175-tenant-company-type, run ${stagingRun} `, 'Read-live run 46882035713 then reported already_applied true',
    `before ${pin.expected_live_definition_sha256}`, `after ${pin.intended_replacement_sha256}`]) {
    assert.ok(pin.staging_acceptance.basis.includes(text), text);
  }
  // What the member needs from that file: the setter, which takes company_type since SQL 175; the two values are the CHECK's.
  const source = fs.readFileSync(path.join(API, MEMBER), 'utf8');
  for (const key of ['public.aws_platform_owner_set_tenant_profile($1::uuid, $2::jsonb)', "'kyc_status', 'kyc_notes', 'internal_notes', 'company_type',",
    "export const TENANT_COMPANY_TYPES = Object.freeze(['contractor', 'public_adjuster']);", "company_type: 'Company type',",
    "tenantProfileError({ code: '22023', message: 'invalid_value', detail: 'company_type' })"]) {
    assert.ok(source.includes(key), key);
  }
  assert.match(fs.readFileSync(path.join(ROOT, SQL175_FILE), 'utf8'), /company_type IN \('contractor', 'public_adjuster'\)/);
  // Inspect (as the row stood before the apply): the applied bytes are READY, main's bytes ALREADY_ACCEPTED, any other
  // bytes a reconciliation stop.
  const inspect = { ...ENV, CHECKSOPS_PRODUCTION_DEPLOY_MODE: 'inspect', CHECKSOPS_PRODUCTION_OVERLAY_MEMBER: MEMBER };
  const planBeforeApply = companyTypeApiRecordPre(structuredClone(PLAN));
  assert.deepEqual(planBeforeApply.members[MEMBER], beforeApply);
  const ready = await run(inspect, { root: ROOT, plan: planBeforeApply, inspectLive: liveFor(MEMBER, { sha256: applied, plan: planBeforeApply }) });
  assert.equal(ready.state, 'READY');
  assert.equal(ready.mutation, false);
  assert.equal((await run(inspect, { root: ROOT, inspectLive: liveFor(MEMBER, { sha256: onMain }) })).state, 'ALREADY_ACCEPTED');
  for (const older of [VENDOR_API.members[MEMBER].live_sha256, TENANT_LIFECYCLE_APPLIED_BYTES, 'c'.repeat(64)]) {
    assert.notEqual(older, applied);
    await assert.rejects(
      run(inspect, { root: ROOT, inspectLive: liveFor(MEMBER, { sha256: older }) }),
      (error) => error.code === CODES.SOURCE_RECONCILIATION_REQUIRED,
      older,
    );
  }
  // Apply (dry): refused while SQL 175 is not recorded verified live, or has no record at all; refused without the exact
  // approval phrase; with the record as committed it passes the gates from the applied bytes with no mutation and one receipt.
  // (Each on the plan as it stood before the apply, planBeforeApply: on today's row those bytes are a reconciliation stop.)
  const applyRun = (plan, extra = {}) => run(applyEnv(MEMBER, { CHECKSOPS_EXPECTED_LIVE_MEMBER_SHA256: applied, ...extra }), { ...applyDeps(MEMBER, { sha256: applied, plan }).deps, plan });
  const pending = structuredClone(planBeforeApply);
  pending.sql_prerequisites[SQL175_FILE] = { verified_live: false, evidence: null };
  const absent = structuredClone(planBeforeApply);
  delete absent.sql_prerequisites[SQL175_FILE];
  for (const plan of [pending, absent]) {
    await assert.rejects(applyRun(plan), (error) => error.code === CODES.PRODUCTION_APPROVAL_REQUIRED && error.details.sql_before === SQL175_FILE);
  }
  for (const approval of ['', 'What is next to get this all live?', 'DEPLOY tenant-billing-handlers.mjs TO STAGING', `${approvalPhrase(MEMBER)} `.toLowerCase()]) {
    await assert.rejects(applyRun(structuredClone(planBeforeApply), { CHECKSOPS_PRODUCTION_APPROVAL: approval }), (error) => error.code === CODES.PRODUCTION_APPROVAL_REQUIRED, approval);
  }
  const plan = structuredClone(planBeforeApply);
  const { deps, calls } = applyDeps(MEMBER, { sha256: applied, plan });
  const result = await run(applyEnv(MEMBER, { CHECKSOPS_EXPECTED_LIVE_MEMBER_SHA256: applied }), { ...deps, plan });
  assert.equal(result.mutation, false);
  assert.deepEqual(calls.receipt.owned_member_ops, { replace: [MEMBER], add: [] });
  // The member still follows money-write-flag.mjs, which it imports, and imports nothing new.
  assert.ok(PLAN.order.indexOf('money-write-flag.mjs') < PLAN.order.indexOf(MEMBER));
  assert.ok(PLAN.do_not_overlay.includes('index.mjs'));
  // The record (2026-12-02): main's bytes are live and the row expects them, still on its SQL 175 hold; the bytes it
  // replaced are now refused.
  assert.equal(record.workstream_id, 'production-tenant-company-type-api-applied');
  assert.equal(record.deploy_authorized, false);
  assert.match(record.authorization, /^Record only \(2026-12-02\)/);
  assert.equal(record.live_lambda, 'checksops-production-prep-api');
  assert.deepEqual(record.members, { [MEMBER]: { live_sha256: onMain, accepted_sha256: onMain, operation: 'replace', previous_manifest: COMPANY_TYPE_API_REL } });
  assert.deepEqual(PLAN.members[MEMBER], { operation: 'replace', accepted_sha256: onMain, expected_live_sha256: onMain, sql_before: SQL175_FILE, manifest: COMPANY_TYPE_API_APPLIED_REL });
  assert.equal(PLAN.sql_prerequisites[SQL175_FILE].verified_live, true);
  await assert.rejects(
    run(inspect, { root: ROOT, inspectLive: liveFor(MEMBER, { sha256: applied }) }),
    (error) => error.code === CODES.SOURCE_RECONCILIATION_REQUIRED,
  );
  for (const runId of ['46918955566', '46920841235', '46921080650', '46921084828', '46922051673', '46923182048']) {
    assert.match(record.notes, new RegExp(`\\b${runId}\\b`), runId);
    assert.match(PLAN.notes, new RegExp(runId), runId);
  }
  for (const text of ['07030fa5b6cfd207563d36fc4c5133c45c9cd5b5', '"DEPLOY tenant-billing-handlers.mjs TO PRODUCTION"', '"deploy it to staging"', '"Merge 2140"',
    'before the operator had reported it', 'without a further message from the owner',
    'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/46920841235', 'Ow+f7wgrzyV0genfcBgOnFab1Y0B1x9U7P2Z0BYYkQo=',
    'd290cc5d-978e-40a3-a7d4-8f7c3162bf2e', 'EEJA8iUJgbeLqOZVbu7Ctm/fFt4B1gd5Qi+mT5uWGzY=', 'c7280eab-580e-4f02-993b-e60a68f40f91',
    '67dccb57-7035-4cd3-a0c6-fa5c9eee56af', 'ebeb2184-548b-419a-bc72-2091832ae01e', '81d668fa-311d-41fe-aad9-dd72a0a66701',
    'b589812c-d5c4-415a-9e5b-7cf7d4ab30e2', 'why was not investigated', 'VERIFIED', 'ALREADY_ACCEPTED',
    '9034728c0292e3339e8c6eab0ffbf1ed4976f1e48e4179e1b1c98bcee07860e4', 'd8d994be76ad7aabb5defada9b3779acdef63e2c40273f80a93961707ed722db',
    '6790 other members preserved', 'errors []', `${MEMBER} REPLACE ${applied.slice(0, 8)} -> ${onMain.slice(0, 8)}`,
    'sql_before aws/workflows/sql/175_tenant_company_type.sql stays on the row', 'No hands-on staging test of the field was possible or made',
    'as observed by the operator', 'Not read for this record', 'Not verified by this record']) {
    assert.ok(record.notes.includes(text), text);
  }
  assert.ok(PLAN.notes.includes(`Recorded in ${COMPANY_TYPE_API_APPLIED_REL}. The row expects the applied bytes and names the Tenant company type API field applied record.`));
});

test('DB validator SQL 176 triggers (2026-12-03): db-readonly-validate.mjs REPLACE from the SQL 168 applied bytes, not held (SQL 176 recorded live in production and staging); production run 47201100245 applied it', async () => {
  const MEMBER = 'db-readonly-validate.mjs';
  const accepted = sha(`aws/functions/api/${MEMBER}`);
  const LIVE = VALIDATOR_SQL168.members[MEMBER].accepted_sha256;
  assert.equal(LIVE, 'bdb818b523c20c95544c5f3b1d5d144fa7f5cd649e55cf2713f7f24454e4549e');
  assert.notEqual(accepted, LIVE);
  // The previous manifest is the SQL 168 applied record (production run 43966510078): its bytes are this plan's live bytes.
  const previous = JSON.parse(fs.readFileSync(path.join(ROOT, VALIDATOR_SQL168_APPLIED_REL), 'utf8')).members[MEMBER];
  assert.deepEqual([previous.live_sha256, previous.accepted_sha256], [LIVE, LIVE]);
  // Main's bytes name SQL 176's five triggers and expect 197.
  const bytes = fs.readFileSync(path.join(API, MEMBER), 'utf8');
  assert.match(bytes, /^export const EXPECTED_PUBLIC_TRIGGERS = 197;$/m);
  for (const [table, name, fn] of [['check_endorsements', 'aws_push_endorsement_signed', 'aws_push_on_endorsement_signed'],
    ['signature_signers', 'aws_push_signer_signed', 'aws_push_on_signer_signed'], ['payment_transfers', 'aws_push_transfer_status', 'aws_push_on_transfer_status'],
    ['check_messages', 'aws_push_check_message', 'aws_push_on_check_message'], ['shared_check_messages', 'aws_push_shared_check_message', 'aws_push_on_shared_check_message']]) {
    assert.match(bytes, new RegExp(`table: '${table}',\\n\\s+trigger: '${name}',\\n\\s+functionName: '${fn}'`), name);
  }
  const manifest = VALIDATOR_SQL176;
  assert.equal(manifest.workstream_id, 'production-db-validator-sql176-trigger');
  assert.equal(manifest.deploy_authorized, false);
  assert.equal(manifest.live_lambda, FUNCTION_NAME);
  assert.match(manifest.authorization, /^Pending owner review \(2026-12-03\)/);
  for (const evidence of ['apply run 47102815772', 'wave 68', 'read-live run 47103302786', 'd9476ad4-0f1e-4b83-afb0-b15ea99891b6', '#2160',
    '"Yes step 1"', 'run 47191606431', 'run 47191636412', '/db-readonly-validate 503', 'recorded 192 public triggers before it', 'is not verified']) {
    assert.ok(manifest.notes.includes(evidence), evidence);
  }
  assert.deepEqual(manifest.members, { [MEMBER]: { live_sha256: LIVE, accepted_sha256: accepted, operation: 'replace', previous_manifest: VALIDATOR_SQL168_APPLIED_REL } });
  assert.ok(manifest.notes.includes(`${MEMBER} ${LIVE.slice(0, 8)} -> ${accepted.slice(0, 8)}`));
  assert.ok(PLAN.notes.includes(`DB validator SQL 176 triggers (2026-12-03): REPLACE ${MEMBER} ${LIVE.slice(0, 8)} -> ${accepted.slice(0, 8)}`));
  // Applied 2026-12-03 on main 38c58bff6 (owner "DEPLOY db-readonly-validate.mjs TO PRODUCTION"): the applied record chains the
  // member to the planning manifest; the row expects main's bytes and names it. validatorSql176RecordPre restates the plan before it.
  const record = JSON.parse(fs.readFileSync(path.join(ROOT, VALIDATOR_SQL176_APPLIED_REL), 'utf8'));
  assert.equal(record.workstream_id, 'production-db-validator-sql176-trigger-applied');
  assert.equal(record.deploy_authorized, false);
  assert.match(record.authorization, /^Record only \(2026-12-03\)/);
  assert.equal(record.live_lambda, FUNCTION_NAME);
  assert.deepEqual(record.members, { [MEMBER]: { live_sha256: accepted, accepted_sha256: accepted, operation: 'replace', previous_manifest: VALIDATOR_SQL176_REL } });
  for (const runId of ['47195761923', '47195972141', '47200857121', '47201100245', '47201321908']) {
    assert.match(record.notes, new RegExp(`\\b${runId}\\b`), runId);
    assert.match(PLAN.notes, new RegExp(runId), runId);
  }
  for (const text of ['38c58bff65099102cd37160103b7062f09242000', '"DEPLOY db-readonly-validate.mjs TO PRODUCTION"', '67dccb57-7035-4cd3-a0c6-fa5c9eee56af',
    'a23e0e32-04ef-4ef1-ac4a-d3b02a7a5448', '9S6mD76dCS4s1BiLPgASekdiHA0SdiqJ3F96YCK7g/w=', 'VERIFIED', 'errors []', 'answered 200', 'index.mjs is untouched', 'Not verified by this record']) {
    assert.ok(record.notes.includes(text), text);
  }
  assert.ok(PLAN.notes.includes(`Recorded in ${VALIDATOR_SQL176_APPLIED_REL}. The row expects the applied bytes and names the DB validator SQL 176 applied record; its hold, SQL 176, is recorded live.`));
  assert.deepEqual(PLAN.members[MEMBER], { operation: 'replace', accepted_sha256: accepted, expected_live_sha256: accepted, sql_before: SQL176_FILE, manifest: VALIDATOR_SQL176_APPLIED_REL });
  const preApply = validatorSql176RecordPre(structuredClone(PLAN));
  assert.deepEqual(preApply.members[MEMBER], { operation: 'replace', accepted_sha256: accepted, expected_live_sha256: LIVE, sql_before: SQL176_FILE, manifest: VALIDATOR_SQL176_REL });
  // Same place in the order: right after tenant-billing-handlers.mjs.
  assert.equal(PLAN.order.indexOf(MEMBER), PLAN.order.indexOf('tenant-billing-handlers.mjs') + 1);
  assert.equal(resolvePlannedMember(MEMBER, { root: ROOT, plan: PLAN }).ok, true);
  assert.equal(approvalPhrase(MEMBER), `DEPLOY ${MEMBER} TO PRODUCTION`);
  // The row as it stood before this plan (validatorSql176Pre): the SQL 168 applied bytes and record, held on SQL 168.
  assert.deepEqual(validatorSql176Pre(structuredClone(PLAN)).members[MEMBER], { operation: 'replace', accepted_sha256: LIVE, expected_live_sha256: LIVE, sql_before: SQL168_FILE, manifest: VALIDATOR_SQL168_APPLIED_REL });
  // SQL 176 is recorded live in staging and in production (#2160).
  const staging176 = JSON.parse(fs.readFileSync(path.join(ROOT, 'ops/deployment-guard/staging-sql-live.json'), 'utf8')).sql[SQL176_FILE];
  assert.equal(staging176.verified_live, true);
  assert.match(staging176.evidence, /run 47102815772/);
  assert.equal(PLAN.sql_prerequisites[SQL176_FILE].verified_live, true);
  assert.match(PLAN.sql_prerequisites[SQL176_FILE].evidence, /SSM d9476ad4-0f1e-4b83-afb0-b15ea99891b6/);
  // Inspect: before the apply READY on the SQL 168 applied bytes (production inspect run 47200857121, replayed on the pre-apply
  // plan); now ALREADY_ACCEPTED on main's, and the pre-apply bytes, or anything else, a reconciliation stop.
  const inspect = { ...ENV, CHECKSOPS_PRODUCTION_DEPLOY_MODE: 'inspect', CHECKSOPS_PRODUCTION_OVERLAY_MEMBER: MEMBER };
  assert.equal((await run(inspect, { root: ROOT, plan: preApply, inspectLive: liveFor(MEMBER, { sha256: LIVE, plan: preApply }) })).state, 'READY');
  assert.equal((await run(inspect, { root: ROOT, inspectLive: liveFor(MEMBER, { sha256: accepted }) })).state, 'ALREADY_ACCEPTED');
  for (const other of [LIVE, VALIDATOR_SQL155_APPLIED, 'c'.repeat(64)]) {
    await assert.rejects(
      run(inspect, { root: ROOT, inspectLive: liveFor(MEMBER, { sha256: other }) }),
      (error) => error.code === CODES.SOURCE_RECONCILIATION_REQUIRED,
    );
  }
  // Without SQL 176's production record (replayed on the pre-apply plan), the production apply is refused before any write.
  const unrecorded = structuredClone(preApply);
  delete unrecorded.sql_prerequisites[SQL176_FILE];
  const held = applyDeps(MEMBER, { plan: unrecorded });
  await assert.rejects(
    run(applyEnv(MEMBER, { CHECKSOPS_EXPECTED_LIVE_MEMBER_SHA256: LIVE }), held.deps),
    (error) => error.code === CODES.PRODUCTION_APPROVAL_REQUIRED,
  );
  assert.equal(held.calls.receipt, undefined);
  // With it (the pre-apply plan), the apply was ready (receipt for this one member, no write in the test).
  const { deps, calls } = applyDeps(MEMBER, { plan: structuredClone(preApply) });
  const result = await run(applyEnv(MEMBER, { CHECKSOPS_EXPECTED_LIVE_MEMBER_SHA256: LIVE }), deps);
  assert.equal(result.mutation, false);
  assert.deepEqual(calls.receipt.owned_member_ops, { replace: [MEMBER], add: [] });
});

test('SQL 177 bank numbers API (2026-12-04, planning only): ADD providers/onboarding/checkalt-reveal.mjs, REPLACE auth-financial-totp.mjs, data.mjs, secret-columns.mjs, providers/onboarding/handlers.mjs and providers/catalog.mjs from main\'s recorded bytes; handlers.mjs held on SQL 177 (recorded live); intended for the full-package rebuild', async () => {
  const REVEAL = 'providers/onboarding/checkalt-reveal.mjs';
  const HANDLERS = SQL177_HANDLERS;
  const REPLACES = ['auth-financial-totp.mjs', 'data.mjs', 'secret-columns.mjs', HANDLERS, 'providers/catalog.mjs'];
  const manifest = SQL177_API;
  assert.equal(manifest.workstream_id, 'production-sql177-bank-numbers-api');
  assert.equal(manifest.deploy_authorized, false);
  assert.match(manifest.authorization, /^Pending owner review \(2026-12-04\)\. Planning only/);
  assert.equal(manifest.live_lambda, FUNCTION_NAME);
  assert.deepEqual(Object.keys(manifest.members), [REVEAL, ...REPLACES]);
  for (const text of ['"i send a form direclty to check alt which is why i need to see the EIN, account and routing number.', '"start the SQL 177 API step"',
    'bank_account_number and bank_routing_number', '503 pii_encryption_unavailable', 'before Moov is called', 'account_number_on_file false',
    'moov-checkalt-bank-reveal', '403 platform_owner_required', 'platform.checkalt_bank_reveal', 'at most 5 minutes old', 'single use', 'per-user advisory lock',
    'onboarding.checkalt_bank_details_revealed (last fours only)', 'returns nothing if either write fails', 'the 2026-10-17 rule', 'through this route only',
    '404 tenant_not_found', 'keeps its own copy of the action key', 'apply run 47216240312', 'Not verified by this manifest',
    'sql_before aws/workflows/sql/105_onboarding_payment_table_grants.sql to sql_before aws/workflows/sql/177_bank_account_number_ciphertext.sql',
    'record #2175', 'run 47235838216', 'full-package API rebuild', 'No frontend change', 'index.mjs is untouched', 'No release-lock change',
    'No owner approval exists for any overlay or rebuild run of these members', 'Nothing deployed.']) {
    assert.ok(manifest.notes.includes(text), text);
  }
  assert.doesNotMatch(manifest.notes, /DEPLOY [^ ]+ TO PRODUCTION|DEPLOY FULL API PACKAGE/);
  // The ADD: main's bytes, absent live, no imports; before handlers.mjs, its only importer.
  const revealImports = localImports(fs.readFileSync(path.join(API, REVEAL), 'utf8'), REVEAL);
  assert.deepEqual(revealImports, []);
  assert.deepEqual(manifest.members[REVEAL], { live_sha256: null, accepted_sha256: sha(`aws/functions/api/${REVEAL}`), operation: 'add', required_imports: revealImports });
  assert.deepEqual(PLAN.members[REVEAL], { operation: 'add', accepted_sha256: sha(`aws/functions/api/${REVEAL}`), expected_live_sha256: null, sql_before: null, manifest: SQL177_API_REL });
  const importers = PLAN.order.filter((name) => localImports(fs.readFileSync(path.join(API, name), 'utf8'), name).includes(REVEAL));
  assert.deepEqual(importers, [HANDLERS]);
  assert.equal(PLAN.order.indexOf(REVEAL) + 1, PLAN.order.indexOf(HANDLERS));
  assert.deepEqual(PLAN.order.filter((name) => name !== REVEAL), PLAN_PRE_SQL177.order);
  assert.ok(WORKFLOW.includes(`          - providers/onboarding/webhook-status.mjs\n          - ${REVEAL}\n          - ${HANDLERS}\n`));
  // auth-financial-totp.mjs keeps its own copy of the action key: no import of the ADD, static or dynamic.
  assert.ok(!localImports(fs.readFileSync(path.join(API, 'auth-financial-totp.mjs'), 'utf8'), 'auth-financial-totp.mjs').includes(REVEAL));
  // The REPLACEs: each from the bytes its row recorded (accepted and, by the twelfth production rebuild, live), to main's.
  for (const name of REPLACES) {
    const entry = manifest.members[name];
    const before = PLAN_PRE_SQL177.members[name];
    assert.deepEqual(entry, { live_sha256: before.accepted_sha256, accepted_sha256: sha(`aws/functions/api/${name}`), operation: 'replace', previous_manifest: before.manifest }, name);
    assert.equal(JSON.parse(fs.readFileSync(path.join(ROOT, entry.previous_manifest), 'utf8')).members[name].accepted_sha256, entry.live_sha256, name);
    assert.notEqual(entry.accepted_sha256, entry.live_sha256, name);
    assert.deepEqual(PLAN.members[name], { operation: 'replace', accepted_sha256: entry.accepted_sha256, expected_live_sha256: entry.live_sha256, sql_before: name === HANDLERS ? SQL177_FILE : before.sql_before, manifest: SQL177_API_REL }, name);
    const evidence = `${name} REPLACE ${entry.live_sha256.slice(0, 8)} -> ${entry.accepted_sha256.slice(0, 8)}`;
    assert.ok(manifest.notes.includes(evidence), evidence);
    assert.ok(PLAN.notes.includes(evidence), evidence);
  }
  assert.ok(manifest.notes.includes(`ADD ${REVEAL} ${sha(`aws/functions/api/${REVEAL}`).slice(0, 8)} (no imports) before ${HANDLERS}`));
  // The read-back restores each row exactly as its previous record left it.
  assert.deepEqual(PLAN_PRE_SQL177.members['auth-financial-totp.mjs'], { operation: 'replace', accepted_sha256: manifest.members['auth-financial-totp.mjs'].live_sha256, expected_live_sha256: FINDING8_BYTES, sql_before: SQL132_FILE, manifest: LOGIN_MFA_REL });
  assert.deepEqual(PLAN_PRE_SQL177.members['secret-columns.mjs'], { operation: 'add', accepted_sha256: manifest.members['secret-columns.mjs'].live_sha256, expected_live_sha256: null, sql_before: null, manifest: 'aws/tests/fixtures/production-write-echo-secret-columns-manifest-2026-10-24.json' });
  assert.deepEqual(PLAN_PRE_SQL177.members[HANDLERS], { operation: 'replace', accepted_sha256: manifest.members[HANDLERS].live_sha256, expected_live_sha256: manifest.members[HANDLERS].live_sha256, sql_before: SQL105_FILE, manifest: 'aws/tests/fixtures/production-bank-verified-connected-applied-manifest-2026-11-20.json' });
  assert.deepEqual(PLAN_PRE_SQL177.members['data.mjs'], dataRowNow());
  // The twelfth production rebuild (VERIFIED) read every other member the same as main: these bytes were live then.
  // (The twelfth production rebuild section is history[11] since the thirteenth, inspect 47383818208.)
  const rebuild = JSON.parse(fs.readFileSync(path.join(ROOT, 'ops/deployment-guard/lambda-rebuild-plan.json'), 'utf8')).environments.production.history[11];
  assert.equal(rebuild.applied.run_id, '47216240312');
  assert.equal(rebuild.applied.state, 'VERIFIED');
  for (const name of REPLACES) assert.equal(rebuild.members[name], undefined, name);
  // The hold: SQL 177 for handlers.mjs only (its INSERT writes the two columns), recorded live in production from the retired
  // pin's applied record and in staging from its guarded executor apply.
  assert.deepEqual(Object.keys(PLAN.members).filter((name) => PLAN.members[name].sql_before === SQL177_FILE), [HANDLERS]);
  assert.match(fs.readFileSync(path.join(API, HANDLERS), 'utf8'), /account_number_ciphertext, routing_number_ciphertext/);
  const pin = JSON.parse(fs.readFileSync(path.join(ROOT, 'ops/deployment-guard/sql177-bank-account-number-ciphertext-production-apply.json'), 'utf8'));
  assert.equal(pin.filename, SQL177_FILE);
  assert.equal(pin.source_sha256, sha(SQL177_FILE));
  assert.equal(pin.execute, false);
  assert.equal(pin.applied.result, 'applied');
  assert.equal(pin.applied.receipt.after_hash, pin.intended_replacement_sha256);
  const pre = PLAN.sql_prerequisites[SQL177_FILE];
  assert.equal(pre.verified_live, true);
  for (const text of [`${pin.applied.date} guarded production SQL one-shot`, `SSM ${pin.applied.apply_ssm_command_id}`, `run ${pin.applied.one_shot_run_id}`, pin.applied.workstream_id,
    `main ${pin.applied.source_commit.slice(0, 9)}`, pin.applied.one_use_id, `before ${pin.applied.receipt.before_hash.slice(0, 8)}…`, `after ${pin.intended_replacement_sha256.slice(0, 8)}…`,
    `SSM ${pin.applied.post_apply_inspect_ssm_command_id}`, 'ops/production-sql-177-apply.md', 'ops/deployment-guard/sql177-bank-account-number-ciphertext-production-apply.json',
    'record #2175', 'Its predecessor SQL 91 is recorded live above.']) {
    assert.ok(pre.evidence.includes(text), text);
  }
  assert.deepEqual(pin.predecessors, ['sql91']);
  assert.equal(PLAN.sql_prerequisites['aws/workflows/sql/91_moov_onboarding.sql'].verified_live, true);
  assert.ok(Object.keys(PLAN.sql_prerequisites).indexOf('aws/workflows/sql/91_moov_onboarding.sql') < Object.keys(PLAN.sql_prerequisites).indexOf(SQL177_FILE));
  const staging = JSON.parse(fs.readFileSync(path.join(ROOT, 'ops/deployment-guard/staging-sql-live.json'), 'utf8')).sql[SQL177_FILE];
  assert.equal(staging.verified_live, true);
  const stagingRun = pin.staging_acceptance.reference.split('/runs/')[1];
  assert.equal(stagingRun, '47235838216');
  for (const text of ['Guarded staging SQL executor apply of sql177-bank-account-number-ciphertext on 2026-12-04', `run ${stagingRun}`, 'read-live run 47236324956 already_applied true',
    `before ${pin.expected_live_definition_sha256.slice(0, 8)}…`, `after ${pin.intended_replacement_sha256.slice(0, 8)}…`]) {
    assert.ok(staging.evidence.includes(text), text);
  }
  // The same runs and hashes as the pin's staging acceptance records them.
  for (const text of [`Guarded staging SQL executor apply of sql177-bank-account-number-ciphertext, run ${stagingRun} `, 'Read-live run 47236324956 then reported already_applied true',
    `before ${pin.expected_live_definition_sha256}`, `after ${pin.intended_replacement_sha256}`]) {
    assert.ok(pin.staging_acceptance.basis.includes(text), text);
  }
  assert.ok(PLAN.notes.includes('SQL 177 bank numbers API (2026-12-04, planning only, intended for the guarded full-package API rebuild'));
  assert.ok(PLAN.notes.includes(`Manifest ${SQL177_API_REL}. No owner approval exists for any overlay or rebuild run of these members. Nothing deployed.`));
  for (const name of [REVEAL, ...REPLACES]) {
    assert.equal(resolvePlannedMember(name, { root: ROOT, plan: PLAN }).ok, true, name);
    assert.equal(approvalPhrase(name), `DEPLOY ${name} TO PRODUCTION`);
  }
  assert.ok(PLAN.do_not_overlay.includes('index.mjs'));
  // Inspect: the ADD READY while absent and ALREADY_ACCEPTED at main's bytes; each REPLACE READY on its recorded live bytes,
  // ALREADY_ACCEPTED on main's (as after a verified full-package rebuild), anything else a reconciliation stop.
  const inspect = (member) => ({ ...ENV, CHECKSOPS_PRODUCTION_DEPLOY_MODE: 'inspect', CHECKSOPS_PRODUCTION_OVERLAY_MEMBER: member });
  assert.equal((await run(inspect(REVEAL), { root: ROOT, inspectLive: liveFor(REVEAL) })).state, 'READY');
  assert.equal((await run(inspect(REVEAL), { root: ROOT, inspectLive: liveFor(REVEAL, { sha256: sha(`aws/functions/api/${REVEAL}`) }) })).state, 'ALREADY_ACCEPTED');
  await assert.rejects(run(inspect(REVEAL), { root: ROOT, inspectLive: liveFor(REVEAL, { sha256: 'c'.repeat(64) }) }), (error) => error.code === CODES.DEPLOYMENT_COLLISION);
  for (const name of REPLACES) {
    const ready = await run(inspect(name), { root: ROOT, inspectLive: liveFor(name, { sha256: manifest.members[name].live_sha256 }) });
    assert.equal(ready.state, 'READY', name);
    assert.equal(ready.mutation, false, name);
    assert.equal((await run(inspect(name), { root: ROOT, inspectLive: liveFor(name, { sha256: sha(`aws/functions/api/${name}`) }) })).state, 'ALREADY_ACCEPTED', name);
    await assert.rejects(run(inspect(name), { root: ROOT, inspectLive: liveFor(name, { sha256: 'c'.repeat(64) }) }), (error) => error.code === CODES.SOURCE_RECONCILIATION_REQUIRED, name);
  }
  // Apply (dry): handlers.mjs is refused while the ADD is not live (its import would not link), while SQL 177 is not recorded
  // verified live or has no record, and without the exact approval phrase; with the ADD live and the record as committed it
  // passes the gates from its recorded bytes with no mutation and one receipt. Every REPLACE likewise.
  const live = (name) => manifest.members[name].live_sha256;
  const applyRun = (name, plan, extra = {}, liveOpts = {}) => run(applyEnv(name, { CHECKSOPS_EXPECTED_LIVE_MEMBER_SHA256: live(name), ...extra }), { ...applyDeps(name, { sha256: live(name), plan, ...liveOpts }).deps, plan });
  await assert.rejects(applyRun(HANDLERS, structuredClone(PLAN), {}, { pending: [REVEAL] }), (error) => error.code === CODES.DEPLOYMENT_COLLISION);
  const pending = structuredClone(PLAN);
  pending.sql_prerequisites[SQL177_FILE] = { verified_live: false, evidence: null };
  const absent = structuredClone(PLAN);
  delete absent.sql_prerequisites[SQL177_FILE];
  for (const plan of [pending, absent]) {
    await assert.rejects(applyRun(HANDLERS, plan), (error) => error.code === CODES.PRODUCTION_APPROVAL_REQUIRED && error.details.sql_before === SQL177_FILE);
  }
  for (const approval of ['', 'start the SQL 177 API step', `DEPLOY ${HANDLERS} TO STAGING`, 'DEPLOY FULL API PACKAGE TO PRODUCTION', `${approvalPhrase(HANDLERS)} `.toLowerCase()]) {
    await assert.rejects(applyRun(HANDLERS, structuredClone(PLAN), { CHECKSOPS_PRODUCTION_APPROVAL: approval }), (error) => error.code === CODES.PRODUCTION_APPROVAL_REQUIRED, approval);
  }
  const { deps: addDeps, calls: addCalls } = applyDeps(REVEAL);
  assert.equal((await run(applyEnv(REVEAL), addDeps)).mutation, false);
  assert.deepEqual(addCalls.receipt.owned_member_ops, { replace: [], add: [REVEAL] });
  for (const name of REPLACES) {
    const plan = structuredClone(PLAN);
    const { deps, calls } = applyDeps(name, { sha256: live(name), plan });
    const result = await run(applyEnv(name, { CHECKSOPS_EXPECTED_LIVE_MEMBER_SHA256: live(name) }), { ...deps, plan });
    assert.equal(result.mutation, false, name);
    assert.deepEqual(calls.receipt.owned_member_ops, { replace: [name], add: [] }, name);
  }
});
