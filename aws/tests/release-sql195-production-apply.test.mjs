/**
 * Production tool for SQL 195 (scripts/deployment-guard/sql195-tenant-auto-deposit-optin-production-apply.mjs on
 * lib/release-sql-production-apply.mjs and lib/release-sql-production-cli.mjs). A company's one-time opt-in to automatic
 * check deposits, the database side. Owner 2026-12-15: a scheduled job with no signed-in user is to submit check deposits
 * for the companies that opted in; a kill switch must exist. release-sql90-97-production-apply.test.mjs runs every
 * release key (SQL 195 included) through the shared refusals; this file covers SQL 195's own:
 *
 *   - the pin has the release pin shape; it was execute-authorized (owner-approved pin change of 2026-12-15, #2463), is
 *     applied (2026-12-15, the owner's "Yes" to "Should I run the SQL 195 production apply now?") and retired (execute
 *     false, the apply run recorded in applied), with the recorded production pre-state (read-only inspect SSM 95cb486e; every object of the file absent, the same as
 *     staging's) and the staging apply (run 49550379507) as its acceptance; it is in step with the staging pin, the
 *     one-shot, the bypass inventory and the test lists;
 *   - predecessors SQL 97 and SQL 106 (two new tables, one trigger, three new functions); the prerequisites are the
 *     file's own list; the overlay plan holds only the DB validator on it (released: its sql_prerequisites record SQL 195); the
 *     runbook, one-shot doc and README name it;
 *   - the pending (pre-authorization) pin refuses before connecting; the committed (retired) pin refuses before
 *     connecting, and an execute-authorized copy of it allows only the manifest bound to its recorded pre-state; an approved, accepted copy evaluates for the manifest built from it,
 *     and refuses with execute false, another live hash, another staging reference or a wrong phrase; the CLI spends no
 *     receipt.
 * The behavior on PostgreSQL 16 is aws/tests/sql195-tenant-auto-deposit-optin-pg.test.mjs; the executor path is
 * aws/tests/release-sql195-executor.test.mjs.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { CODES } from '../../scripts/deployment-guard/lib/errors.mjs';
import { ONE_SHOT_TOOLS } from '../../scripts/deployment-guard/lib/production-sql-one-shot.mjs';
import { RELEASE_2026_10_17_PENDING_SQL_PINS as STAGING } from '../../scripts/deployment-guard/lib/sql-executor-auth.mjs';
import { RELEASE_SQL_SPECS, releaseIntendedHash, releaseStateHash } from '../../scripts/deployment-guard/lib/release-sql-state.mjs';
import {
  RELEASE_PRODUCTION,
  evaluateReleaseProductionApply,
  executeReleaseProductionApply,
  loadReleaseProductionPin,
  precheckReleaseProductionApply,
  readPinnedReleaseSql,
} from '../../scripts/deployment-guard/lib/release-sql-production-apply.mjs';
import { main } from '../../scripts/deployment-guard/sql195-tenant-auto-deposit-optin-production-apply.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '../..');
const KEY = 'sql195';
const SQL195_FILE = 'aws/workflows/sql/195_tenant_auto_deposit_optin.sql';
const FNS = Object.freeze(['public.aws_tenant_auto_deposit_optin_audit_row()', 'public.aws_set_tenant_auto_deposit_optin(uuid, boolean)',
  'public.aws_tenant_auto_deposit_optin(uuid)']);
const sha = (text) => createHash('sha256').update(text).digest('hex');
/** The expected pre-state: both tables, both policies, the trigger and the three functions absent (derived). */
const DERIVED_PRE = releaseStateHash(KEY, {});
const COMMITTED = loadReleaseProductionPin(KEY, ROOT);
// SQL 195's recorded production pre-state (read-only inspect of 2026-12-15, SSM 95cb486e, main c3346c43): every object of
// the file absent; the derived pre-state, the same one staging read before its apply.
const PRODUCTION_PRE = '6d0b0b309d8ac8dcbc9dafd2acad0488e44cad7fe0c62907a6ffc10ba37971ce';
// The guarded staging apply (from the same pre-state).
const STAGING_ACCEPTANCE_REF = 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/49550379507';
// The owner's words for SQL 195, quoted in the authorization.
const OWNER_WORDS = Object.freeze(['"Yes deploy runner for SQL 195"', '"I approve the SQL 195 staging pin and staging apply"', '"Merge 2428"',
  '"Run production inspect"']);
const SQL96_PIN = loadReleaseProductionPin('sql96', ROOT);
const STAGING_REF = 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/0000000000';
const PRE = 'e'.repeat(64);
const readJson = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
const keyPaths = (o, p = '') => Object.entries(o).flatMap(([k, v]) => (v && typeof v === 'object' && !Array.isArray(v) ? keyPaths(v, `${p}${k}.`) : [`${p}${k}`]));
const neverConnect = async () => { throw new Error('should-not-connect'); };
const consumedPath = () => path.join(os.tmpdir(), `sql195-prod-consumed-${process.pid}-${Math.random().toString(16).slice(2)}.json`);

function manifest(pin) {
  const live = pin.expected_live_definition_sha256;
  const fingerprint = { sql: live };
  const workstream = `prod-${KEY}-release-test`;
  return {
    workstream_id: workstream,
    branch: 'main',
    commit: 'a'.repeat(40),
    operator: 'owner',
    target_environment: 'production',
    target_component: 'production-sql',
    deployment_type: 'sql-apply',
    owned_components: [pin.filename],
    filename: pin.filename,
    migration_id: pin.migration_id,
    source_sha256: pin.source_sha256,
    expected_live_definition_sha256: live,
    intended_replacement_sha256: pin.intended_replacement_sha256,
    live_definition_sha256: live,
    preflight_live_fingerprint: fingerprint,
    production_fingerprint: fingerprint,
    immediately_before_fingerprint: fingerprint,
    staging_acceptance: pin.staging_acceptance,
    approval: { approved: true, workstream_id: workstream },
    authorization_phrase: pin.authorization_phrase,
    one_use_id: `${KEY}-prod-${process.pid}-${Math.random().toString(16).slice(2)}`,
    build_timestamp: '2026-12-15T00:00:00.000Z',
  };
}
/** An approved, accepted copy of the committed pin with a recorded pre-state (test only). */
const approved = (extra = {}) => Object.freeze({
  ...COMMITTED,
  authorization: 'Owner approved test fixture',
  execute: true,
  expected_live_definition_sha256: PRE,
  staging_acceptance: { ok: true, reference: STAGING_REF, basis: 'test fixture' },
  ...extra,
});

test('pin: the release pin shape, applied and retired (owner approved 2026-12-15 on the staging apply; applied 2026-12-15), in step with the staging pin, the one-shot, the inventory and the test lists', () => {
  const pin = COMMITTED;
  const staging = STAGING[KEY];
  const shape = new Set(keyPaths(SQL96_PIN).filter((k) => !/^(applied|production_evidence)(\.|$)/.test(k)));
  assert.deepEqual([...shape].filter((k) => !keyPaths(pin).includes(k)), [], 'lacks the engine pin shape');
  // The record-and-retire change adds applied and production_evidence on top of the engine pin shape.
  assert.deepEqual(keyPaths(pin).filter((k) => !shape.has(k) && !/^(applied|production_evidence)(\.|$)/.test(k)), []);
  assert.equal(pin.id, RELEASE_SQL_SPECS[KEY].production_pin_rel.split('/').pop().replace(/\.json$/, ''));
  assert.equal(pin.migration, KEY);
  // Owner-approved pin change of 2026-12-15: the read-only production inspect (SSM 95cb486e, main c3346c43) recorded as
  // the pre-state; the staging apply (run 49550379507, from the same pre-state) as the acceptance.
  // Then applied 2026-12-15 under the owner's own words for that run, and retired.
  assert.equal(pin.execute, false);
  assert.match(pin.authorization, /^Applied to production on 2026-12-15; execute is false again/);
  for (const words of [...OWNER_WORDS, '"Should I merge PR #2463 once its checks pass?"', '"Should I run the SQL 195 production apply now?"', '"Yes, take production off hold and start with SQL 195"']) assert.ok(pin.authorization.includes(words), words);
  assert.ok(pin.authorization.includes('(6d0b0b30 -> 76c69553)'));
  const applied = pin.applied;
  assert.deepEqual([applied.date, applied.result, applied.inspect_ssm_command_id, applied.apply_ssm_command_id, applied.readback_ssm_command_id, applied.one_shot_run_id, applied.one_use_id, applied.one_use_id_consumed, applied.owner_approval],
    ['2026-12-15', 'applied', 'd98839ae-0a54-4adf-aec5-0d4bae32a4a8', '2a40293c-8ca8-46f0-9e46-f91cdee72050', '192da5d4-4345-47eb-953f-7e495d0ea98d', '11d28473-9af6-4cac-b062-7e6011a3ee5d', 'sql195-prod-17382ca8-0386-446b-aa00-2ae313bdf2c3', true, 'Yes']);
  assert.equal(applied.workstream_id, 'prod-sql195-auto-deposit-optin-20261215');
  assert.equal(applied.source_commit, 'a5658511861dae00c63c3540ea3efc10b0bb0117');
  assert.equal(applied.source_tarball.sha256, 'f1c8c2702a3ad808f19bd0f240368661b765aa7cac5d0ec29a037c1d492911de');
  assert.match(applied.source_staged_by, /^sql53-temporary-transfer\.yml run 49677963066 /);
  assert.equal(applied.migration_source_sha256, pin.source_sha256);
  // The whole output was read back from the runner (SSM 192da5d4): manifest_sha256 is recorded.
  assert.equal(applied.manifest_sha256, 'a6a724591a9989b2428c9a05375c14ad05b3aed68daf938598e26620f5329a44');
  assert.equal(applied.manifest_deleted, true);
  assert.deepEqual(applied.steps, ['pin', 'source', 'inspect', 'contracts', 'manifest', 'source-recheck-before-preflight', 'preflight', 'evaluate', 'source-recheck-before-apply', 'apply', 'post-apply-inspect']);
  assert.deepEqual(Object.keys(applied.contract_results), ['claim-ledger', 'tenant-isolation', 'financial-write-protections']);
  for (const c of Object.values(applied.contract_results)) assert.equal(c.ok, true);
  assert.equal(applied.pre_apply_inspect.live_definition_sha256, PRODUCTION_PRE);
  assert.equal(applied.pre_apply_inspect.live_matches_expected, true);
  assert.deepEqual(applied.pre_apply_inspect.precondition_failures, []);
  assert.deepEqual(applied.pre_apply_inspect.predecessors, { sql97: true, sql106: true });
  assert.equal(applied.receipt.before_hash, pin.expected_live_definition_sha256);
  assert.equal(applied.receipt.after_hash, pin.intended_replacement_sha256);
  assert.equal(applied.receipt.result, 'applied');
  assert.equal(applied.receipt.staging_acceptance, pin.staging_acceptance.reference);
  assert.equal(applied.post_apply_inspect.already_applied, true);
  assert.equal(applied.post_apply_inspect.live_definition_sha256, pin.intended_replacement_sha256);
  assert.deepEqual(applied.post_apply_inspect.precondition_failures, []);
  const after = applied.post_apply_inspect.release_sql_inspect;
  assert.deepEqual(after.functions, [
    { name: 'aws_tenant_auto_deposit_optin_audit_row()', state: 'intended' },
    { name: 'aws_set_tenant_auto_deposit_optin(uuid, boolean)', state: 'intended' },
    { name: 'aws_tenant_auto_deposit_optin(uuid)', state: 'intended' },
  ]);
  assert.deepEqual(after.function_acl, [
    { name: 'aws_tenant_auto_deposit_optin_audit_row()', acl: ['owner EXECUTE'] },
    { name: 'aws_set_tenant_auto_deposit_optin(uuid, boolean)', acl: ['authenticated EXECUTE', 'checksops EXECUTE', 'owner EXECUTE'] },
    { name: 'aws_tenant_auto_deposit_optin(uuid)', acl: ['authenticated EXECUTE', 'checksops EXECUTE', 'owner EXECUTE'] },
  ]);
  assert.deepEqual(after.tables.map((t) => [t.name, t.state, t.rls]), [['tenant_auto_deposit_optins', 'intended', true], ['tenant_auto_deposit_optin_audit', 'intended', true]]);
  assert.deepEqual(after.triggers, [{ name: 'tenant_auto_deposit_optins aws_tenant_auto_deposit_optin_audit', state: 'intended' }]);
  for (const c of after.policies) assert.equal(c.state, 'intended', c.name);
  assert.deepEqual([after.columns, after.constraints, after.table_privileges], [[], [], []]);
  assert.deepEqual(applied.receipt.release_sql_inspect, after);
  // The operator's note says what was observed and names the runs; the one-shot's own note is unchanged.
  assert.match(applied.one_shot_note, /^One production-sql-one-shot run verified the source, .* and ran the post-apply inspect\.$/);
  for (const text of ['2a40293c-8ca8-46f0-9e46-f91cdee72050', 'd98839ae-0a54-4adf-aec5-0d4bae32a4a8', 'transfer run 49677963066', '192da5d4-4345-47eb-953f-7e495d0ea98d',
    'bfa6be6d-d74e-42d9-a0af-ed52ee2e9bac', '73961ca6d584235f0fcf25f932fcba211a7c3f3cfd986492c6aed36b99aed2b9', '66beb5170585a630fc67e5495fd033d5184b86c5fa23aac311d0553794c15c65', 'Production acceptance: not reported by the owner when this was recorded']) assert.ok(applied.operator_note.includes(text), text);
  // details.applied is the run's output unchanged: its compact JSON (without the operator's additions) has the recorded hash.
  const own = Object.fromEntries(Object.entries(applied).filter(([k]) => !['source_staged_by', 'migration_source_sha256', 'migration_source_sha256_note', 'inspect_ssm_command_id', 'apply_ssm_command_id', 'readback_ssm_command_id', 'manifest_sha256', 'manifest_deleted', 'steps', 'operator_note'].includes(k)));
  assert.equal(createHash('sha256').update(JSON.stringify(own)).digest('hex'), '66beb5170585a630fc67e5495fd033d5184b86c5fa23aac311d0553794c15c65');
  for (const text of ['d98839ae-0a54-4adf-aec5-0d4bae32a4a8', '2a40293c-8ca8-46f0-9e46-f91cdee72050', '11d28473-9af6-4cac-b062-7e6011a3ee5d', '192da5d4-4345-47eb-953f-7e495d0ea98d']) {
    assert.ok(pin.production_evidence['2026-12-15 apply'].includes(text), text);
  }
  assert.equal(pin.expected_live_definition_sha256, PRODUCTION_PRE);
  assert.equal(PRODUCTION_PRE, DERIVED_PRE);
  // Staging's pre-state is production's: every object of the file absent in both.
  assert.equal(pin.expected_live_definition_sha256, staging.expected_live_definition_sha256);
  assert.notEqual(pin.expected_live_definition_sha256, pin.intended_replacement_sha256);
  assert.equal(pin.production_inspect.status, 'recorded');
  assert.equal(pin.production_inspect.date, '2026-12-15');
  assert.equal(pin.production_inspect.live_definition_sha256, PRODUCTION_PRE);
  assert.equal(pin.production_inspect.ssm_command_id, '95cb486e-5f44-4af2-acb3-ea2fc8671a78');
  assert.equal(pin.production_inspect.source_commit, 'c3346c436c10fac90388f319a1f3e36f768a3817');
  assert.equal(pin.production_inspect.read_only, true);
  assert.equal(pin.production_inspect.connected_as, 'checksops_admin');
  assert.equal(pin.production_inspect.apply_preconditions_met, false);
  assert.deepEqual(pin.production_inspect.precondition_failures, []);
  for (const text of ['b31c254e4b24b55f1f88c591685154b783dcb4f04b6bd153d5a890d3c5cc70e8', 'run 49552137588',
    'already_applied false, missing_dependencies [], prerequisites_missing [], predecessors { sql97: true, sql106: true }, predecessors_applied true, successors_applied [], precondition_failures []',
    'ok true, read_only true, source_ok true, connected as checksops_admin, pin_execute false',
    'definer_writes ok for tenants, tenant_users and financial_stepup_log',
    'prerequisites_missing []', 'predecessors { sql97: true, sql106: true }', 'the three functions absent', 'already_applied false',
    'precondition_failures', 'definer_can_write_relations', DERIVED_PRE]) {
    assert.ok(pin.production_inspect.note.includes(text), text);
  }
  assert.match(pin.production_inspect.note, /If already_applied is true, prerequisites_missing is not \[\] or precondition_failures is not \[\], stop/);
  assert.ok(pin.production_inspect.note.includes(' Earlier: Pending: no release-engine production inspect has been run for SQL 195 yet'));
  assert.deepEqual([pin.staging_acceptance.ok, pin.staging_acceptance.reference], [true, STAGING_ACCEPTANCE_REF]);
  assert.match(pin.staging_acceptance.basis, /^Guarded staging SQL executor apply of sql195-tenant-auto-deposit-optin, run 49550379507/);
  assert.match(pin.staging_acceptance.basis, /wave 87/);
  assert.match(pin.staging_acceptance.basis, /executor inspect run 49548784031/);
  assert.match(pin.staging_acceptance.basis, /read-live run 49543936734/);
  assert.ok(pin.staging_acceptance.basis.includes(`before ${staging.expected_live_definition_sha256}, after ${pin.intended_replacement_sha256} == intended`));
  assert.match(pin.staging_acceptance.basis, /Read-live run 49551191094 .* then reported already_applied true/);
  assert.match(pin.staging_acceptance.basis, /Staging's pre-state is production's/);
  assert.deepEqual(Object.keys(pin.staging_acceptance).sort(), ['basis', 'ok', 'reference']);
  assert.equal(pin.filename, SQL195_FILE);
  assert.equal(pin.source_sha256, staging.source_sha256);
  assert.equal(pin.source_sha256, sha(fs.readFileSync(path.join(ROOT, SQL195_FILE))));
  assert.equal(pin.staging_pin_commit, staging.commit);
  assert.equal(pin.intended_replacement_sha256, staging.intended_replacement_sha256);
  assert.equal(pin.intended_post_state.fingerprint, pin.intended_replacement_sha256);
  assert.ok(pin.intended_post_state.note.includes(pin.intended_replacement_sha256));
  assert.equal(pin.intended_replacement_sha256, releaseIntendedHash(KEY, fs.readFileSync(path.join(ROOT, SQL195_FILE), 'utf8')));
  assert.deepEqual(pin.function_identities, [...FNS]);
  assert.deepEqual(pin.function_identities, [...staging.function_identities]);
  assert.deepEqual(pin.predecessors, ['sql97', 'sql106']);
  assert.deepEqual(pin.predecessors, RELEASE_SQL_SPECS[KEY].predecessors);
  assert.equal(pin.authorization_phrase, 'APPLY_TENANT_AUTO_DEPOSIT_OPTIN');
  for (const k of ['admin_login', 'rds_identifier', 'rds_host', 'admin_secret_arn']) assert.equal(pin[k], SQL96_PIN[k], k);
  assert.equal(pin.tooling.status, 'built');
  assert.equal(pin.tooling.production_tool, RELEASE_PRODUCTION[KEY].cli);
  assert.equal(pin.tooling.production_tool, 'scripts/deployment-guard/sql195-tenant-auto-deposit-optin-production-apply.mjs');
  assert.equal(pin.tooling.staging_workflow_choice, RELEASE_SQL_SPECS[KEY].choice);
  assert.equal(pin.tooling.one_shot_migration, KEY);
  assert.equal(pin.tooling.runbook, 'ops/production-sql-195-apply.md');
  for (const file of [pin.tooling.production_tool, pin.tooling.runbook, pin.tooling.fingerprint_engine, pin.tooling.production_lib, ...pin.tooling.tests]) {
    assert.ok(fs.existsSync(path.join(ROOT, file)), file);
  }
  assert.equal(readPinnedReleaseSql(KEY, ROOT, pin).ok, true);
  // One-shot: the release tool (no hash in the registry).
  const tool = ONE_SHOT_TOOLS[KEY];
  assert.equal(tool.key, KEY);
  assert.equal(tool.script, RELEASE_PRODUCTION[KEY].cli);
  assert.deepEqual([...tool.args], []);
  assert.equal(tool.pin_rel, RELEASE_PRODUCTION[KEY].pin_rel);
  assert.equal(tool.allowed_key, 'sql195_production_apply_allowed');
  assert.equal(tool.runs_before, undefined);
  assert.equal(tool.inspect_requires, undefined);
  assert.doesNotMatch(JSON.stringify(tool), /[0-9a-f]{64}/);
  const rows = JSON.stringify(readJson('ops/deployment-guard/bypass-inventory.json'));
  assert.match(rows, /"path":"scripts\/deployment-guard\/sql195-tenant-auto-deposit-optin-production-apply\.mjs","classification":"GUARDED","capabilities":\["sql195-production-apply"\]/);
  assert.match(rows, /sql193, sql194, sql195, sql196, sql197, sql198, sql199, sql200, sql201, sql202, sql203, sql204, sql205, sql206, sql207, sql209, sql211\)/);
  const scripts = readJson('package.json').scripts;
  const workflow = fs.readFileSync(path.join(ROOT, '.github/workflows/deployment-guard.yml'), 'utf8');
  for (const name of ['aws/tests/release-sql195-executor.test.mjs', 'aws/tests/release-sql195-production-apply.test.mjs', 'aws/tests/sql195-tenant-auto-deposit-optin-pg.test.mjs']) {
    assert.ok(scripts['test:deployment-guard'].includes(name), name);
    assert.ok(workflow.includes(name), name);
  }
});

test('order: predecessors SQL 97 and SQL 106, both applied and retired (two new tables, one trigger, three new functions); the prerequisites are the file\'s own list; the overlay plan holds only the DB validator on it; the runbook, one-shot doc and README name it', () => {
  const spec = RELEASE_SQL_SPECS[KEY];
  assert.deepEqual(spec.predecessors, ['sql97', 'sql106']);
  for (const key of spec.predecessors) {
    const applied = loadReleaseProductionPin(key, ROOT);
    assert.equal(typeof applied.applied, 'object', key);
    assert.equal(applied.execute, false, key);
  }
  for (const absent of ['supersedes', 'refuse_after', 'runs_before', 'production_only', 'production_noop', 'added_columns', 'constraints', 'indexes', 'altered_relations', 'render', 'counts', 'extra_preconditions', 'dropped_functions', 'acl_functions']) {
    assert.equal(spec[absent], undefined, absent);
  }
  assert.deepEqual(spec.functions.map((f) => f.identity), [...FNS]);
  assert.deepEqual(spec.functions.map((f) => f.acl), [['owner EXECUTE'], ['authenticated EXECUTE', 'checksops EXECUTE', 'owner EXECUTE'],
    ['authenticated EXECUTE', 'checksops EXECUTE', 'owner EXECUTE']]);
  assert.deepEqual(spec.tables.map((table) => table.name), ['public.tenant_auto_deposit_optins', 'public.tenant_auto_deposit_optin_audit']);
  assert.deepEqual(spec.policies.map((policy) => policy.name), ['aws_select_tenant_auto_deposit_optins', 'aws_select_tenant_auto_deposit_optin_audit']);
  assert.deepEqual(spec.triggers.map((trigger) => trigger.name), ['aws_tenant_auto_deposit_optin_audit']);
  assert.deepEqual(spec.definer_writes, ['public.tenants', 'public.tenant_users', 'public.financial_stepup_log']);
  // The file's own prerequisite list: every object and column it checks is in the spec, in order, and the reverse.
  const text = fs.readFileSync(path.join(ROOT, SQL195_FILE), 'utf8');
  const block = text.slice(text.indexOf('DO $sql195_prereq$'), text.indexOf('$sql195_prereq$;'));
  const objects = [...block.matchAll(/^\s+\('([^']+)', (?:pg_catalog\.to_reg|\(SELECT r\.oid)/gm)].map((m) => m[1]);
  const pairs = [...block.matchAll(/\('([a-z_]+)', '([a-z_]+)'\)/g)].map((m) => [m[1], m[2]]);
  assert.deepEqual(spec.prerequisites, [...objects, ...pairs.map(([table, column]) => `column public.${table}.${column}`)]);
  // No other release migration defines a function of this file or names its tables.
  for (const key of Object.keys(RELEASE_SQL_SPECS).filter((k) => k !== KEY)) {
    const other = RELEASE_SQL_SPECS[key];
    const touched = [...(other.functions || []).map((f) => f.identity), ...(other.dropped_functions || []), ...(other.acl_functions || []).map((f) => f.identity)];
    assert.ok(!touched.some((identity) => FNS.includes(identity)), key);
    assert.doesNotMatch(JSON.stringify(other), /tenant_auto_deposit_optin/, key);
  }
  assert.match(COMMITTED.order_note, /^After SQL 97 and SQL 106, both applied to production on 2026-10-21 \(owner 2026-12-15/);
  for (const value of ['sql195_prerequisite_missing', 'sql195_definer_cannot_read', 'sql195_unexpected_table', 'prerequisites_present', 'predecessors_applied',
    'functions_owned_by_login', 'function_acl_replaceable', 'definer_can_write_relations', 'deposit.auto_optin',
    'no API, Lambda or SPA change is part of this pin', DERIVED_PRE]) {
    assert.ok(COMMITTED.order_note.includes(value), value);
  }
  // Only the DB validator waits on SQL 195 (2026-12-15): its bytes justify the trigger on tenant_auto_deposit_optins by name
  // (200). SQL 195 is recorded live in staging (staging-sql-live.json, apply run 49550379507). Its production apply is recorded
  // in this pin's applied (2026-12-15) and, by the SQL 195 prerequisite record change (2026-12-16), verified_live in the overlay
  // plan's sql_prerequisites from this pin's applied record, which releases the validator's production overlay.
  // (auto-deposit-optin.mjs answers 503 where SQL 195 is not applied, so it is not held.) Since the SQL 204 validator plan
  // (2026-12-20) the validator's row waits on SQL 204 instead (201), and nothing waits on SQL 195.
  const plan = readJson('ops/deployment-guard/production-api-overlay-plan.json');
  assert.equal(plan.sql_prerequisites[SQL195_FILE].verified_live, true);
  assert.ok(plan.sql_prerequisites[SQL195_FILE].evidence.includes(COMMITTED.applied.apply_ssm_command_id));
  assert.ok(plan.sql_prerequisites[SQL195_FILE].evidence.includes(COMMITTED.applied.receipt.after_hash.slice(0, 8)));
  assert.deepEqual(Object.keys(plan.members).filter((m) => plan.members[m].sql_before === SQL195_FILE), []);
  assert.equal(plan.members['db-readonly-validate.mjs'].sql_before, 'aws/workflows/sql/204_claimtitan_note_outbox.sql');
  const staging195 = readJson('ops/deployment-guard/staging-sql-live.json').sql[SQL195_FILE];
  assert.equal(staging195.verified_live, true);
  assert.match(staging195.evidence, /run 49550379507/);
  const validator = fs.readFileSync(path.join(ROOT, 'aws/functions/api/db-readonly-validate.mjs'), 'utf8');
  assert.match(validator, /export const EXPECTED_PUBLIC_TRIGGERS = 201;/);
  assert.match(validator, /table: 'tenant_auto_deposit_optins',\n\s+trigger: 'aws_tenant_auto_deposit_optin_audit',\n\s+functionName: 'aws_tenant_auto_deposit_optin_audit_row'/);
  const runbook = fs.readFileSync(path.join(ROOT, COMMITTED.tooling.runbook), 'utf8');
  for (const value of [COMMITTED.intended_replacement_sha256, COMMITTED.source_sha256, DERIVED_PRE, 'APPLY_TENANT_AUTO_DEPOSIT_OPTIN',
    'executor package refresh through the guarded staging executor\n   `deploy` mode']) {
    assert.ok(runbook.includes(value), value);
  }
  assert.ok(runbook.includes("**Status:** applied in staging (wave 87, 2026-12-15, apply run 49550379507); staging acceptance: the staging apply under the owner's run approval; production pin execute-authorized on production's own pre-state (read-only inspect SSM `95cb486e-5f44-4af2-acb3-ea2fc8671a78`, 2026-12-15) by the owner-approved pin change; applied to production (2026-12-15); the production pin is retired (`execute: false`)."));
  assert.match(runbook, /\*\*Production apply \(2026-12-15\)\.\*\* /);
  assert.match(runbook, /\*\*Production inspect \(2026-12-15\)\.\*\* Read-only `--inspect`/);
  const oneShot = fs.readFileSync(path.join(ROOT, 'ops/production-sql-one-shot.md'), 'utf8');
  assert.match(oneShot, /\| `sql195` \|/);
  assert.match(oneShot, /`sql193`, `sql194`, `sql195`, `sql196`, `sql197`, `sql198`, `sql199`, `sql200`, `sql201`, `sql202`, `sql203`, `sql204`, `sql205`, `sql206`, `sql207`, `sql209`, `sql211`\) \|/);
  assert.match(fs.readFileSync(path.join(ROOT, 'ops/deployment-guard/README.md'), 'utf8'), /sql195-tenant-auto-deposit-optin-production-apply\.mjs --inspect/);
});

test('the pending (pre-authorization) pin refuses before connecting; the committed (retired) pin refuses; an execute-authorized copy allows only its own manifest; execute false, other hashes and phrases refuse', async () => {
  // The pin before its owner-approved change: no pre-state, no owner approval, no staging acceptance.
  const PENDING = Object.freeze({ ...COMMITTED, authorization: 'pending', execute: false, expected_live_definition_sha256: null, staging_acceptance: { ok: false, reference: null, basis: 'Pending' } });
  const noPre = await evaluateReleaseProductionApply(KEY, manifest({ ...PENDING, expected_live_definition_sha256: PRE }), { root: ROOT, pin: PENDING });
  assert.equal(noPre.code, CODES.SQL_COLLISION);
  const withPre = { ...PENDING, expected_live_definition_sha256: PRE };
  assert.equal((await evaluateReleaseProductionApply(KEY, manifest(withPre), { root: ROOT, pin: withPre })).code, CODES.PRODUCTION_APPROVAL_REQUIRED);
  assert.equal((await executeReleaseProductionApply(KEY, manifest(withPre), { root: ROOT, pin: withPre, connect: neverConnect, consumedPath: consumedPath() })).ok, false);
  // execute true alone does not authorize it.
  const flipped = { ...withPre, execute: true };
  assert.equal((await evaluateReleaseProductionApply(KEY, manifest(flipped), { root: ROOT, pin: flipped })).code, CODES.PRODUCTION_APPROVAL_REQUIRED);

  // An execute-authorized copy of the committed (retired) pin allows only the manifest bound to its recorded pre-state: not
  // another hash, not the intended state. The retired pin refuses before connecting.
  const AUTHORIZED = Object.freeze({ ...COMMITTED, execute: true, authorization: 'Owner approved 2026-12-15 (test copy of the execute-authorized pin before its record-and-retire change)' });
  assert.equal((await executeReleaseProductionApply(KEY, manifest(COMMITTED), { root: ROOT, connect: neverConnect, consumedPath: consumedPath() })).ok, false);
  const committedOk = await evaluateReleaseProductionApply(KEY, manifest(AUTHORIZED), { root: ROOT, pin: AUTHORIZED });
  assert.equal(committedOk.ok, true, JSON.stringify(committedOk));
  assert.equal(committedOk.details.sql195_production_apply_allowed, true);
  assert.equal(committedOk.details.staging_acceptance, STAGING_ACCEPTANCE_REF);
  assert.equal((await evaluateReleaseProductionApply(KEY, { ...manifest(AUTHORIZED), live_definition_sha256: PRE, expected_live_definition_sha256: PRE }, { root: ROOT, pin: AUTHORIZED })).code, CODES.SQL_COLLISION);
  const onIntended = COMMITTED.intended_replacement_sha256;
  assert.equal((await evaluateReleaseProductionApply(KEY, { ...manifest(AUTHORIZED), live_definition_sha256: onIntended, expected_live_definition_sha256: onIntended }, { root: ROOT, pin: AUTHORIZED })).ok, false);

  const pin = approved();
  const allowed = await evaluateReleaseProductionApply(KEY, manifest(pin), { root: ROOT, pin });
  assert.equal(allowed.ok, true, JSON.stringify(allowed));
  assert.equal(allowed.details.sql195_production_apply_allowed, true);
  assert.equal((await precheckReleaseProductionApply(KEY, manifest(pin), { root: ROOT, pin, connect: neverConnect, consumedPath: consumedPath() })).ok, true);
  const otherLive = { ...manifest(pin), expected_live_definition_sha256: 'f'.repeat(64), live_definition_sha256: 'f'.repeat(64) };
  assert.equal((await evaluateReleaseProductionApply(KEY, otherLive, { root: ROOT, pin })).code, CODES.SQL_COLLISION);
  const otherStaging = { ...manifest(pin), staging_acceptance: { ok: true, reference: 'https://example.invalid/x' } };
  assert.equal((await evaluateReleaseProductionApply(KEY, otherStaging, { root: ROOT, pin })).code, CODES.PRODUCTION_APPROVAL_REQUIRED);
  // SQL 193's phrase does not authorize SQL 195.
  assert.equal((await precheckReleaseProductionApply(KEY, { ...manifest(pin), authorization_phrase: 'APPLY_ENDORSEMENT_DAILY_REMINDERS' }, { root: ROOT, pin, consumedPath: consumedPath() })).code, CODES.PRODUCTION_APPROVAL_REQUIRED);
  const off = approved({ execute: false });
  const ctx = { root: ROOT, pin: off, connect: neverConnect, consumedPath: consumedPath() };
  assert.equal((await precheckReleaseProductionApply(KEY, manifest(off), ctx)).code, CODES.GUARD_APPLY_FORBIDDEN);
  assert.equal((await executeReleaseProductionApply(KEY, manifest(off), ctx)).code, CODES.GUARD_APPLY_FORBIDDEN);
  // A tampered file hash is a reconciliation stop.
  assert.equal(readPinnedReleaseSql(KEY, ROOT, { ...COMMITTED, source_sha256: 'f'.repeat(64) }).code, CODES.SQL_COLLISION);

  // CLI: --apply with the committed pin, read from disk, and a manifest on another pre-state refuses without connecting
  // or spending a receipt; credential flags are refused.
  const file = path.join(os.tmpdir(), `sql195-cli-${process.pid}.json`);
  fs.writeFileSync(file, JSON.stringify(manifest(pin)));
  const writes = [];
  let spent = 0;
  const orig = { out: process.stdout.write, err: process.stderr.write };
  process.stdout.write = (chunk) => { writes.push(String(chunk)); return true; };
  process.stderr.write = (chunk) => { writes.push(String(chunk)); return true; };
  try {
    await main(['--apply', '--input', file], { CHECKSOPS_DEPLOYMENT_GUARD_APPLY: '1' }, {
      root: ROOT, consumeReceiptOnce: () => { spent += 1; return { ok: true }; }, connect: neverConnect, consumedPath: consumedPath(),
    });
    await main(['--inspect', '--password', 'x'], {}, { root: ROOT, connect: neverConnect });
  } finally {
    process.stdout.write = orig.out;
    process.stderr.write = orig.err;
    fs.rmSync(file, { force: true });
  }
  const out = writes.join('');
  assert.equal(spent, 0);
  assert.doesNotMatch(out, /should-not-connect/);
  assert.match(out, /SQL_COLLISION|PRODUCTION_APPROVAL_REQUIRED|DEPLOYMENT_GUARD_REQUIRED/);
  assert.match(out, /credential flags are refused/);
});
