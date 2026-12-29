/**
 * Production tool for SQL 190 (scripts/deployment-guard/sql190-check-access-non-partner-production-apply.mjs on
 * lib/release-sql-production-apply.mjs and lib/release-sql-production-cli.mjs). The check read rule without the
 * shared-check partner branch (owner 2026-12-09): one new SECURITY DEFINER function,
 * public.aws_can_access_check_non_partner(uuid), the ELSE branch of the live public.aws_can_access_check (aws/rls 34).
 * No table changes. release-sql90-97-production-apply.test.mjs runs every release key (SQL 190 included) through the
 * shared refusals; this file covers SQL 190's own:
 *
 *   - the pin has the release pin shape; it was execute-authorized (owner-approved pin change of 2026-12-09, #2296), is
 *     applied (2026-12-09, "Run the SQL 190 production apply") and retired (execute false, the apply run recorded in applied), with the
 *     recorded production pre-state (read-only inspect SSM 6a26d2bb; the function absent, the same as staging's) and
 *     the staging apply (run 48211686473) as its acceptance; it is in step with the staging pin, the one-shot, the
 *     bypass inventory and the test lists;
 *   - no predecessor, nothing superseded; SQL 190 goes before SQL 189, which names the function as a prerequisite and
 *     is not changed; the prerequisites and the two counts are the file's own refusals; no overlay plan entry; the
 *     runbook, one-shot doc and README name it;
 *   - the pending (pre-authorization) pin refuses before connecting; the committed (retired) pin refuses before
 *     connecting, and an execute-authorized copy of it allows only the manifest bound to its recorded pre-state; an approved, accepted copy evaluates for the manifest built from it,
 *     and refuses with execute false, another live hash, another staging reference or a wrong phrase; the CLI spends no
 *     receipt.
 * The behavior on PostgreSQL 16 is aws/tests/sql190-check-access-non-partner-pg.test.mjs; the executor path is
 * aws/tests/release-sql190-executor.test.mjs.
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
import { RELEASE_SQL_SPECS, releaseFunctionDefinitions, releaseIntendedHash, releaseStateHash } from '../../scripts/deployment-guard/lib/release-sql-state.mjs';
import {
  RELEASE_PRODUCTION,
  evaluateReleaseProductionApply,
  executeReleaseProductionApply,
  loadReleaseProductionPin,
  precheckReleaseProductionApply,
  readPinnedReleaseSql,
} from '../../scripts/deployment-guard/lib/release-sql-production-apply.mjs';
import { main } from '../../scripts/deployment-guard/sql190-check-access-non-partner-production-apply.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '../..');
const KEY = 'sql190';
const SQL190_FILE = 'aws/workflows/sql/190_check_access_non_partner.sql';
const FUNCTION = 'public.aws_can_access_check_non_partner(uuid)';
const COUNTS = ['check_access_rule_is_rls34', 'check_access_non_partner_absent_or_replaceable'];
const sha = (text) => createHash('sha256').update(text).digest('hex');
/** The expected pre-state: the function absent. */
const DERIVED_PRE = releaseStateHash(KEY, {});
/** sha256 of the body of aws/rls 34's public.aws_can_access_check, derived from that file's bytes. */
const RLS34_BODY_SHA256 = sha(releaseFunctionDefinitions(fs.readFileSync(path.join(ROOT, 'aws/rls/sql/34_c1c_partner_visibility.sql'), 'utf8')).aws_can_access_check.prosrc);
const COMMITTED = loadReleaseProductionPin(KEY, ROOT);
const SQL96_PIN = loadReleaseProductionPin('sql96', ROOT);
const STAGING_REF = 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/0000000000';
const PRE = 'e'.repeat(64);
// SQL 190's recorded production pre-state (read-only inspect of 2026-12-09, SSM 6a26d2bb, main 4d9b4e0a): the function
// absent; the derived absent state, the same one staging read before its apply.
const PRODUCTION_PRE = '9b4e0b87a0e8c7b2d6af01135759ede81110b25c0c3275a03ed056276567fb7a';
// The guarded staging apply (from the same pre-state).
const STAGING_ACCEPTANCE_REF = 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/48211686473';
// The owner's words for SQL 190, quoted in the authorization.
const OWNER_WORDS = Object.freeze(['"Start SQL 190 (a new migration PR that adds public.aws_can_access_check_non_partner(uuid); nothing applied"',
  '"Mark PR 2292 ready and merge it into main"', '"Push branch claude/sql190-tooling and open a draft PR for it"', '"Mark PR 2293 ready and merge it into main"',
  '"Mark PR 2295 ready and merge it into main when green"', '"Run the staging read-live for SQL 190 again to confirm it now shows already applied"',
  '"Run the read-only production inspect for SQL 190"']);
const readJson = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
const keyPaths = (o, p = '') => Object.entries(o).flatMap(([k, v]) => (v && typeof v === 'object' && !Array.isArray(v) ? keyPaths(v, `${p}${k}.`) : [`${p}${k}`]));
const neverConnect = async () => { throw new Error('should-not-connect'); };
const consumedPath = () => path.join(os.tmpdir(), `sql190-prod-consumed-${process.pid}-${Math.random().toString(16).slice(2)}.json`);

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
    build_timestamp: '2026-12-09T00:00:00.000Z',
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

test('pin: the release pin shape, applied and retired (owner approved 2026-12-09 on the staging apply; applied 2026-12-09), in step with the staging pin, the one-shot, the inventory and the test lists', () => {
  const pin = COMMITTED;
  const staging = STAGING[KEY];
  const shape = new Set(keyPaths(SQL96_PIN).filter((k) => !/^(applied|production_evidence)(\.|$)/.test(k)));
  assert.deepEqual([...shape].filter((k) => !keyPaths(pin).includes(k)), [], 'lacks the engine pin shape');
  // The record-and-retire change adds applied and production_evidence on top of the engine pin shape.
  assert.deepEqual(keyPaths(pin).filter((k) => !shape.has(k) && !/^(applied|production_evidence)(\.|$)/.test(k)), []);
  assert.equal(pin.id, RELEASE_SQL_SPECS[KEY].production_pin_rel.split('/').pop().replace(/\.json$/, ''));
  assert.equal(pin.migration, KEY);
  // Owner-approved pin change of 2026-12-09: the read-only production inspect (SSM 6a26d2bb, main 4d9b4e0a) recorded as
  // the pre-state; the staging apply (run 48211686473, from the same pre-state) as the acceptance.
  // Then applied 2026-12-09 under the owner's own words for that run, and retired.
  assert.equal(pin.execute, false);
  assert.match(pin.authorization, /^Applied to production on 2026-12-09; execute is false again/);
  for (const words of [...OWNER_WORDS, '"Open the SQL 190 production pin PR"', '"Mark PR 2296 ready and merge it into main when green"', '"Run the SQL 190 production apply"', '"Open the SQL 190 production record PR"']) assert.ok(pin.authorization.includes(words), words);
  assert.ok(pin.authorization.includes('(9b4e0b87 -> f23842df)'));
  const applied = pin.applied;
  assert.deepEqual([applied.date, applied.result, applied.apply_ssm_command_id, applied.inspect_ssm_command_id, applied.one_shot_run_id, applied.one_use_id, applied.one_use_id_consumed, applied.owner_approval],
    ['2026-12-09', 'applied', '2fd113da-58f1-455e-a178-db755a0ff031', '0c595625-e7e0-495b-85a0-65e53f9b7a20', 'ef0d4d7c-f688-4170-85b9-983b80117fd4', 'sql190-prod-1b1f9234-33a6-48f4-80af-881ebba91170', true, 'Run the SQL 190 production apply']);
  assert.equal(applied.workstream_id, 'prod-sql190-check-access-non-partner-20261209');
  assert.equal(applied.source_commit, '8b30d8f78406af4a4a5bf98a023846582692cef1');
  assert.equal(applied.source_tarball.sha256, '9201002a8d94ac11405ef97040053ae132cc7e6c0dbb86d2b72596cd407ef151');
  assert.match(applied.source_staged_by, /^sql53-temporary-transfer\.yml run 48215473311 /);
  assert.equal(applied.migration_source_sha256, pin.source_sha256);
  // The output was read whole (20067 characters, under SSM's 24000): manifest_sha256 is recorded.
  assert.equal(applied.manifest_sha256, '1e5fd18e7656d7888dbcfd8423e5b0a8bb9f66de162288734643cbb022e57aaa');
  assert.deepEqual(applied.steps, ['pin', 'source', 'inspect', 'contracts', 'manifest', 'source-recheck-before-preflight', 'preflight', 'evaluate', 'source-recheck-before-apply', 'apply', 'post-apply-inspect']);
  assert.deepEqual(Object.keys(applied.contract_results), ['claim-ledger', 'tenant-isolation', 'financial-write-protections']);
  for (const c of Object.values(applied.contract_results)) assert.equal(c.ok, true);
  assert.equal(applied.pre_apply_inspect.live_definition_sha256, PRODUCTION_PRE);
  assert.equal(applied.pre_apply_inspect.live_matches_expected, true);
  assert.deepEqual(applied.pre_apply_inspect.precondition_failures, []);
  assert.deepEqual(applied.pre_apply_inspect.predecessors, {});
  assert.equal(applied.receipt.before_hash, pin.expected_live_definition_sha256);
  assert.equal(applied.receipt.after_hash, pin.intended_replacement_sha256);
  assert.equal(applied.receipt.result, 'applied');
  assert.equal(applied.receipt.staging_acceptance, pin.staging_acceptance.reference);
  assert.equal(applied.post_apply_inspect.already_applied, true);
  assert.equal(applied.post_apply_inspect.live_definition_sha256, pin.intended_replacement_sha256);
  assert.deepEqual(applied.post_apply_inspect.precondition_failures, []);
  const after = applied.post_apply_inspect.release_sql_inspect;
  assert.deepEqual(after.functions, [{ name: 'aws_can_access_check_non_partner(uuid)', state: 'intended' }]);
  assert.deepEqual(after.function_acl, [{ name: 'aws_can_access_check_non_partner(uuid)', acl: ['authenticated EXECUTE', 'checksops EXECUTE', 'owner EXECUTE'] }]);
  assert.deepEqual([after.tables, after.columns, after.constraints, after.triggers, after.policies, after.table_privileges], [[], [], [], [], [], []]);
  assert.deepEqual(after.counts, { check_access_rule_is_rls34: 1, check_access_non_partner_absent_or_replaceable: 1 });
  assert.deepEqual(applied.receipt.release_sql_inspect, after);
  // The operator's note says what was observed and names the runs; the one-shot's own note is unchanged.
  assert.match(applied.one_shot_note, /^One production-sql-one-shot run verified the source, .* and ran the post-apply inspect\.$/);
  for (const text of ['2fd113da-58f1-455e-a178-db755a0ff031', '0c595625-e7e0-495b-85a0-65e53f9b7a20', '9761717b-56bd-47b3-8f43-70e2ed46079a', 'transfer run 48215473311',
    '3370ae6caa19d2bcd8d4f18d45cc632109ae24c5411ffa1df8b0abac2246aa0d', '83696b315fc7fd1142036b3b53dff16fe60cd5d5e730c825da98d8ebcbf55838', 'Production acceptance: not reported by the owner when this was recorded']) assert.ok(applied.operator_note.includes(text), text);
  for (const text of ['2fd113da-58f1-455e-a178-db755a0ff031', 'ef0d4d7c-f688-4170-85b9-983b80117fd4', '0c595625-e7e0-495b-85a0-65e53f9b7a20']) {
    assert.ok(pin.production_evidence['2026-12-09 apply'].includes(text), text);
  }
  assert.equal(pin.expected_live_definition_sha256, PRODUCTION_PRE);
  assert.equal(PRODUCTION_PRE, DERIVED_PRE);
  // Staging's pre-state is production's: the function absent in both.
  assert.equal(pin.expected_live_definition_sha256, staging.expected_live_definition_sha256);
  assert.notEqual(pin.expected_live_definition_sha256, pin.intended_replacement_sha256);
  assert.equal(pin.production_inspect.status, 'recorded');
  assert.equal(pin.production_inspect.date, '2026-12-09');
  assert.equal(pin.production_inspect.live_definition_sha256, PRODUCTION_PRE);
  assert.equal(pin.production_inspect.ssm_command_id, '6a26d2bb-44b4-4245-919a-338220a51729');
  assert.equal(pin.production_inspect.source_commit, '4d9b4e0a3696bbab87926ff034dbab1e20a7329c');
  assert.equal(pin.production_inspect.read_only, true);
  assert.equal(pin.production_inspect.connected_as, 'checksops_admin');
  assert.equal(pin.production_inspect.apply_preconditions_met, false);
  assert.deepEqual(pin.production_inspect.precondition_failures, []);
  for (const text of ['7e15b8a2977c8e0cb4ce03a491ac93287451ba712400a65a8e959e8fbb5cd8e7', 'run 48212899134',
    'already_applied false, missing_dependencies [], prerequisites_missing [], predecessors {}, successors_applied [], precondition_failures []',
    'ok true, read_only true, source_ok true, connected as checksops_admin, pin_execute false',
    'counts.check_access_rule_is_rls34 1', 'counts.check_access_non_partner_absent_or_replaceable 1',
    'aws_can_access_check_non_partner(uuid) absent', 'definer_writes ok for check_intake_items',
    'prerequisites_missing []', 'predecessors {}', 'the function absent', 'the two counts 1', ...COUNTS, 'already_applied false', 'precondition_failures',
    DERIVED_PRE, pin.intended_replacement_sha256, 'no value is written here before a run reads it']) {
    assert.ok(pin.production_inspect.note.includes(text), text);
  }
  assert.match(pin.production_inspect.note, /If already_applied is true, prerequisites_missing is not \[\], a count is not 1 or precondition_failures is not \[\], stop/);
  assert.ok(pin.production_inspect.note.includes(' Earlier: Pending: no release-engine production inspect has been run for SQL 190 yet'));
  assert.deepEqual([pin.staging_acceptance.ok, pin.staging_acceptance.reference], [true, STAGING_ACCEPTANCE_REF]);
  assert.match(pin.staging_acceptance.basis, /^Guarded staging SQL executor apply of sql190-check-access-non-partner, run 48211686473/);
  assert.match(pin.staging_acceptance.basis, /wave 81/);
  assert.match(pin.staging_acceptance.basis, /executor inspect run 48209850670/);
  assert.match(pin.staging_acceptance.basis, /read-live run 48211269787/);
  assert.ok(pin.staging_acceptance.basis.includes(`before ${staging.expected_live_definition_sha256}, after ${pin.intended_replacement_sha256} == intended`));
  assert.match(pin.staging_acceptance.basis, /Read-live run 48212210005 .* then reported already_applied true/);
  assert.match(pin.staging_acceptance.basis, /Staging's pre-state is production's/);
  assert.deepEqual(Object.keys(pin.staging_acceptance).sort(), ['basis', 'ok', 'reference']);
  assert.equal(pin.filename, SQL190_FILE);
  assert.equal(pin.source_sha256, staging.source_sha256);
  assert.equal(pin.source_sha256, sha(fs.readFileSync(path.join(ROOT, SQL190_FILE))));
  assert.equal(pin.staging_pin_commit, staging.commit);
  assert.equal(pin.intended_replacement_sha256, staging.intended_replacement_sha256);
  assert.equal(pin.intended_post_state.fingerprint, pin.intended_replacement_sha256);
  assert.equal(pin.intended_replacement_sha256, releaseIntendedHash(KEY, fs.readFileSync(path.join(ROOT, SQL190_FILE), 'utf8')));
  assert.deepEqual(pin.function_identities, [FUNCTION]);
  assert.deepEqual(pin.function_identities, [...staging.function_identities]);
  assert.deepEqual(pin.predecessors, []);
  assert.deepEqual(pin.predecessors, RELEASE_SQL_SPECS[KEY].predecessors);
  assert.equal(pin.authorization_phrase, 'ADD_CHECK_ACCESS_NON_PARTNER');
  for (const k of ['admin_login', 'rds_identifier', 'rds_host', 'admin_secret_arn']) assert.equal(pin[k], SQL96_PIN[k], k);
  assert.equal(pin.tooling.status, 'built');
  assert.equal(pin.tooling.production_tool, RELEASE_PRODUCTION[KEY].cli);
  assert.equal(pin.tooling.production_tool, 'scripts/deployment-guard/sql190-check-access-non-partner-production-apply.mjs');
  assert.equal(pin.tooling.staging_workflow_choice, RELEASE_SQL_SPECS[KEY].choice);
  assert.equal(pin.tooling.one_shot_migration, KEY);
  assert.equal(pin.tooling.runbook, 'ops/production-sql-190-apply.md');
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
  assert.equal(tool.allowed_key, 'sql190_production_apply_allowed');
  assert.equal(tool.runs_before, undefined);
  assert.equal(tool.inspect_requires, undefined);
  assert.doesNotMatch(JSON.stringify(tool), /[0-9a-f]{64}/);
  const rows = JSON.stringify(readJson('ops/deployment-guard/bypass-inventory.json'));
  assert.match(rows, /"path":"scripts\/deployment-guard\/sql190-check-access-non-partner-production-apply\.mjs","classification":"GUARDED","capabilities":\["sql190-production-apply"\]/);
  assert.match(rows, /sql188, sql189, sql190, sql191, sql192, sql193, sql194, sql195, sql196, sql197, sql198, sql199, sql200, sql201, sql202, sql203, sql204, sql205, sql206, sql207, sql209, sql211\)/);
  const scripts = readJson('package.json').scripts;
  const workflow = fs.readFileSync(path.join(ROOT, '.github/workflows/deployment-guard.yml'), 'utf8');
  for (const name of ['aws/tests/release-sql190-executor.test.mjs', 'aws/tests/release-sql190-production-apply.test.mjs', 'aws/tests/sql190-check-access-non-partner-pg.test.mjs']) {
    assert.ok(scripts['test:deployment-guard'].includes(name), name);
    assert.ok(workflow.includes(name), name);
  }
});

test('order: no predecessor, nothing superseded; before SQL 189, which names the function as a prerequisite and is unchanged; the prerequisites and the two counts are the file\'s refusals; no overlay plan entry; the runbook, one-shot doc and README name it', () => {
  const spec = RELEASE_SQL_SPECS[KEY];
  assert.deepEqual(spec.predecessors, []);
  for (const absent of ['supersedes', 'refuse_after', 'runs_before', 'production_only', 'production_noop', 'added_columns', 'constraints', 'tables', 'indexes', 'triggers', 'policies', 'altered_relations', 'render']) {
    assert.equal(spec[absent], undefined, absent);
  }
  assert.deepEqual(spec.functions.map((f) => [f.identity, f.acl, f.revokes]),
    [[FUNCTION, ['authenticated EXECUTE', 'checksops EXECUTE', 'owner EXECUTE'], ['PUBLIC EXECUTE', 'anon EXECUTE', 'service_role EXECUTE']]]);
  assert.deepEqual(spec.definer_writes, ['public.check_intake_items']);
  // SQL 189 needs the function (a prerequisite); it does not name SQL 190 as a predecessor, and this change does not
  // touch its spec or its pending pins.
  assert.ok(RELEASE_SQL_SPECS.sql189.prerequisites.includes(FUNCTION));
  assert.deepEqual(RELEASE_SQL_SPECS.sql189.predecessors, ['sql126']);
  const sql189 = loadReleaseProductionPin('sql189', ROOT);
  assert.deepEqual([sql189.execute, sql189.authorization, sql189.expected_live_definition_sha256, sql189.production_inspect.status], [false, 'pending', null, 'pending']);
  // SQL 189's staging pin was pending through all of SQL 190's steps; its own staging pin change (wave 82, after SQL 190
  // was applied in both environments) records the pre-state SQL 189's read-live read. SQL 190 changed none of it.
  // SQL 189 was then withdrawn by the owner before any apply: its staging pin is retired (execute false).
  assert.deepEqual([STAGING.sql189.execute, STAGING.sql189.authorization, STAGING.sql189.expected_live_definition_sha256],
    [false, 'Retired 2026-12-09: withdrawn by the owner before any apply (a partner keeps reading the messages of a check shared with it); never applied', '39af818323f7231f979d3e8e9af6cd92efe75ca903cef54898052af46ffe7e2b']);
  // The file's own prerequisite list: every name the file checks is in the spec.
  const text = fs.readFileSync(path.join(ROOT, SQL190_FILE), 'utf8');
  for (const name of spec.prerequisites.filter((n) => !n.startsWith('column '))) assert.ok(text.includes(`('${name}', `), name);
  for (const name of spec.prerequisites.filter((n) => n.startsWith('column '))) assert.ok(text.includes(`('${name.split('.').pop()}')`), name);
  assert.equal(spec.prerequisites.length, 6 + 2);
  // The two counts are the file's sql190_unexpected_function refusals; the body hash is aws/rls 34's.
  assert.deepEqual(spec.extra_preconditions, COUNTS);
  assert.deepEqual(Object.keys(spec.counts), COUNTS);
  assert.ok(spec.counts.check_access_rule_is_rls34.sql.includes(`'hex') = '${RLS34_BODY_SHA256}'`));
  assert.ok(text.includes(`= '${RLS34_BODY_SHA256}') THEN`));
  assert.ok(spec.counts.check_access_non_partner_absent_or_replaceable.sql.includes("to_regprocedure('public.aws_can_access_check_non_partner(uuid)') AND NOT (l.lanname = 'sql' AND p.prosecdef"));
  // No other release migration creates the function.
  for (const key of Object.keys(RELEASE_SQL_SPECS).filter((k) => k !== KEY)) {
    assert.ok(!(RELEASE_SQL_SPECS[key].functions || []).some((f) => f.identity === FUNCTION), key);
  }
  assert.match(COMMITTED.order_note, /^No predecessor\. SQL 190 goes before SQL 189: /);
  for (const value of ['sql190_prerequisite_missing', 'sql190_definer_cannot_reach', 'sql190_unexpected_function', ...COUNTS,
    'definer_can_write_relations', 'functions_owned_by_login', 'function_results_match', 'function_acl_replaceable',
    'run 48198708672', 'acf60926-21c9-4f13-92db-af90b56a2850', 'ELSE branch', 'deliberately not the wider text of aws/rls/sql/11_access_helpers.sql',
    'has NOT been read', 'as an expectation only', 'No API, Lambda or SPA change is part of this pin', DERIVED_PRE, RLS34_BODY_SHA256]) {
    assert.ok(COMMITTED.order_note.includes(value), value);
  }
  // Nothing in the overlay plan waits on SQL 190.
  const plan = readJson('ops/deployment-guard/production-api-overlay-plan.json');
  assert.equal(plan.sql_prerequisites?.[SQL190_FILE], undefined);
  assert.doesNotMatch(JSON.stringify(plan), /190_check_access_non_partner/);
  const runbook = fs.readFileSync(path.join(ROOT, COMMITTED.tooling.runbook), 'utf8');
  for (const value of [COMMITTED.intended_replacement_sha256, COMMITTED.source_sha256, DERIVED_PRE, RLS34_BODY_SHA256, 'ADD_CHECK_ACCESS_NON_PARTNER', ...COUNTS,
    '**SQL 190 goes before SQL 189**', 'ELSE branch of aws/rls 34\'s live rule', 'deliberately not aws/rls 11\'s wider text',
    'has NOT been read', 'executor package refresh through the guarded staging\n   executor `deploy` mode']) {
    assert.ok(runbook.includes(value), value);
  }
  assert.ok(runbook.includes("**Status:** applied in staging (wave 81, 2026-12-09, apply run 48211686473); staging acceptance: the staging apply under the owner's run approval; production pin execute-authorized on production's own pre-state (read-only inspect SSM `6a26d2bb-44b4-4245-919a-338220a51729`, 2026-12-09) by the owner-reviewed pin change; applied to production (2026-12-09); the production pin is retired (`execute: false`)."));
  assert.match(runbook, /\*\*Production apply \(2026-12-09\)\.\*\* /);
  assert.match(runbook, /\*\*Production inspect \(2026-12-09\)\.\*\* Read-only `--inspect`/);
  const oneShot = fs.readFileSync(path.join(ROOT, 'ops/production-sql-one-shot.md'), 'utf8');
  assert.match(oneShot, /\| `sql190` \|/);
  assert.match(oneShot, /`sql188`, `sql189`, `sql190`, `sql191`, `sql192`, `sql193`, `sql194`, `sql195`, `sql196`, `sql197`, `sql198`, `sql199`, `sql200`, `sql201`, `sql202`, `sql203`, `sql204`, `sql205`, `sql206`, `sql207`, `sql209`, `sql211`\) \|/);
  assert.match(fs.readFileSync(path.join(ROOT, 'ops/deployment-guard/README.md'), 'utf8'), /sql190-check-access-non-partner-production-apply\.mjs --inspect/);
});

test('the pending (pre-authorization) pin refuses before connecting; the committed pin allows only its own manifest; execute false, other hashes and phrases refuse', async () => {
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
  // The committed (authorized) pin allows only the manifest bound to its recorded pre-state: not another hash, not the
  // intended state.
  // An execute-authorized copy of the committed (retired) pin allows only the manifest bound to its recorded pre-state; the
  // retired pin refuses before connecting.
  const AUTHORIZED = Object.freeze({ ...COMMITTED, execute: true, authorization: 'Owner approved 2026-12-09 (test copy of the execute-authorized pin before its record-and-retire change)' });
  assert.equal((await executeReleaseProductionApply(KEY, manifest(COMMITTED), { root: ROOT, connect: neverConnect, consumedPath: consumedPath() })).ok, false);
  const committedOk = await evaluateReleaseProductionApply(KEY, manifest(AUTHORIZED), { root: ROOT, pin: AUTHORIZED });
  assert.equal(committedOk.ok, true, JSON.stringify(committedOk));
  assert.equal(committedOk.details.sql190_production_apply_allowed, true);
  assert.equal(committedOk.details.staging_acceptance, STAGING_ACCEPTANCE_REF);
  assert.equal((await evaluateReleaseProductionApply(KEY, { ...manifest(AUTHORIZED), live_definition_sha256: PRE, expected_live_definition_sha256: PRE }, { root: ROOT, pin: AUTHORIZED })).code, CODES.SQL_COLLISION);
  const onIntended = COMMITTED.intended_replacement_sha256;
  assert.equal((await evaluateReleaseProductionApply(KEY, { ...manifest(AUTHORIZED), live_definition_sha256: onIntended, expected_live_definition_sha256: onIntended }, { root: ROOT, pin: AUTHORIZED })).ok, false);

  const pin = approved();
  const allowed = await evaluateReleaseProductionApply(KEY, manifest(pin), { root: ROOT, pin });
  assert.equal(allowed.ok, true, JSON.stringify(allowed));
  assert.equal(allowed.details.sql190_production_apply_allowed, true);
  assert.equal((await precheckReleaseProductionApply(KEY, manifest(pin), { root: ROOT, pin, connect: neverConnect, consumedPath: consumedPath() })).ok, true);
  const otherLive = { ...manifest(pin), expected_live_definition_sha256: 'f'.repeat(64), live_definition_sha256: 'f'.repeat(64) };
  assert.equal((await evaluateReleaseProductionApply(KEY, otherLive, { root: ROOT, pin })).code, CODES.SQL_COLLISION);
  const otherStaging = { ...manifest(pin), staging_acceptance: { ok: true, reference: 'https://example.invalid/x' } };
  assert.equal((await evaluateReleaseProductionApply(KEY, otherStaging, { root: ROOT, pin })).code, CODES.PRODUCTION_APPROVAL_REQUIRED);
  // SQL 189's phrase does not authorize SQL 190.
  assert.equal((await precheckReleaseProductionApply(KEY, { ...manifest(pin), authorization_phrase: 'INTERNAL_CHECK_MESSAGES_OWNER_ONLY' }, { root: ROOT, pin, consumedPath: consumedPath() })).code, CODES.PRODUCTION_APPROVAL_REQUIRED);
  const off = approved({ execute: false });
  const ctx = { root: ROOT, pin: off, connect: neverConnect, consumedPath: consumedPath() };
  assert.equal((await precheckReleaseProductionApply(KEY, manifest(off), ctx)).code, CODES.GUARD_APPLY_FORBIDDEN);
  assert.equal((await executeReleaseProductionApply(KEY, manifest(off), ctx)).code, CODES.GUARD_APPLY_FORBIDDEN);
  // A tampered file hash is a reconciliation stop.
  assert.equal(readPinnedReleaseSql(KEY, ROOT, { ...COMMITTED, source_sha256: 'f'.repeat(64) }).code, CODES.SQL_COLLISION);

  // CLI: --apply with the committed pin, read from disk, and a manifest on another pre-state refuses without connecting
  // or spending a receipt; credential flags are refused.
  const file = path.join(os.tmpdir(), `sql190-cli-${process.pid}.json`);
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
