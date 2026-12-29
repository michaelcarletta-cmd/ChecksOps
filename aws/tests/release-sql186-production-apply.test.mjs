/**
 * Production tool for SQL 186 (scripts/deployment-guard/sql186-second-loss-draft-production-apply.mjs on
 * lib/release-sql-production-apply.mjs and lib/release-sql-production-cli.mjs). A check's 2nd mortgage company gets its
 * own loss draft (owner 2026-12-07): public.idx_loss_draft_check_id redefined in place on (check, endorsement order), the
 * new SECURITY DEFINER public.aws_add_second_loss_draft(uuid, text, text) (EXECUTE checksops and the owner), and SQL
 * 166's public.aws_mortgage_desk_set_monitoring(uuid, text) acting on the request's own mortgage company's loss draft.
 * release-sql90-97-production-apply.test.mjs runs every release key (SQL 186 included) through the shared refusals;
 * this file covers SQL 186's own:
 *
 *   - the pin has the release pin shape; it was execute-authorized (owner-approved pin change of 2026-12-08, #2261), is
 *     applied (2026-12-08, "ADD_SECOND_LOSS_DRAFT") and retired (execute false, the apply run recorded in applied), with the
 *     recorded production pre-state (read-only inspect SSM bb97f4be; SQL 166's function, the new function absent, the
 *     Supabase index, the same as staging's) and the staging apply (run 47957183511) as its acceptance; it is in step
 *     with the staging pin, the one-shot, the bypass inventory and the test lists;
 *   - predecessor and supersedes SQL 166; two functions and one index redefined in place, no column, constraint or
 *     altered relation; no overlay plan entry; the runbook, one-shot doc and README name it;
 *   - the pending (pre-authorization) pin refuses before connecting; the committed (retired) pin refuses before
 *     connecting, and an execute-authorized copy of it allows only the manifest bound to its recorded pre-state; an
 *     approved, accepted copy evaluates for the manifest built from it,
 *     and refuses with execute false, another live hash, another staging reference or a wrong phrase (SQL 166's among
 *     them); the CLI spends no receipt.
 * The behavior on PostgreSQL 16 is aws/tests/sql186-second-loss-draft-pg.test.mjs; the executor path is
 * aws/tests/release-sql186-executor.test.mjs.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { CODES } from '../../scripts/deployment-guard/lib/errors.mjs';
import { ONE_SHOT_TOOLS } from '../../scripts/deployment-guard/lib/production-sql-one-shot.mjs';
import { RELEASE_2026_10_17_PENDING_SQL_PINS as STAGING } from '../../scripts/deployment-guard/lib/sql-executor-auth.mjs';
import { RELEASE_SQL_SPECS, releaseIntendedHash, releaseIntendedState, releaseReplacedPreState, releaseStateHash } from '../../scripts/deployment-guard/lib/release-sql-state.mjs';
import {
  RELEASE_PRODUCTION,
  evaluateReleaseProductionApply,
  executeReleaseProductionApply,
  loadReleaseProductionPin,
  precheckReleaseProductionApply,
  readPinnedReleaseSql,
} from '../../scripts/deployment-guard/lib/release-sql-production-apply.mjs';
import { main } from '../../scripts/deployment-guard/sql186-second-loss-draft-production-apply.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '../..');
const KEY = 'sql186';
const SQL186_FILE = 'aws/workflows/sql/186_second_loss_draft.sql';
const ADD = 'public.aws_add_second_loss_draft(uuid, text, text)';
const SET = 'public.aws_mortgage_desk_set_monitoring(uuid, text)';
const FUNCTIONS = Object.freeze([ADD, SET]);
const INDEX = 'idx_loss_draft_check_id';
/** The expected pre-state: SQL 166's function as SQL 166 left it, the new function absent, the Supabase index. */
const DERIVED_PRE = (() => {
  const state = releaseReplacedPreState(KEY);
  state.functions[SET] = releaseIntendedState('sql166', fs.readFileSync(path.join(ROOT, STAGING.sql166.filename), 'utf8')).functions[SET];
  return releaseStateHash(KEY, state);
})();
const COMMITTED = loadReleaseProductionPin(KEY, ROOT);
const SQL96_PIN = loadReleaseProductionPin('sql96', ROOT);
const STAGING_REF = 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/0000000000';
const PRE = 'e'.repeat(64);
// SQL 186's recorded production pre-state (read-only inspect of 2026-12-08, SSM bb97f4be, main c43bb0ab): SQL 166's
// function, the new function absent, the Supabase index; the derived pre-state, the same one staging read before its apply.
const PRODUCTION_PRE = '083a1ff78616a0c521393d80828a8a20da1b62259e9bd1d93e20d83490bb62cd';
// The guarded staging apply (from the same pre-state).
const STAGING_ACCEPTANCE_REF = 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/47957183511';
// The owner's words for SQL 186, quoted in the authorization.
const OWNER_WORDS = Object.freeze(['"SQL 186 staging executor deploy"', '"Run the SQL 186 staging read-live"', '"Open the pin PR"',
  '"ADD_SECOND_LOSS_DRAFT"', '"open the SQL 184 record PR, and run the SQL 186 staging steps and the read-only production check"',
  '"open the SQL 186 production pin PR"']);
const readJson = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
const keyPaths = (o, p = '') => Object.entries(o).flatMap(([k, v]) => (v && typeof v === 'object' && !Array.isArray(v) ? keyPaths(v, `${p}${k}.`) : [`${p}${k}`]));
const neverConnect = async () => { throw new Error('should-not-connect'); };
const consumedPath = () => path.join(os.tmpdir(), `sql186-prod-consumed-${process.pid}-${Math.random().toString(16).slice(2)}.json`);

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
    build_timestamp: '2026-12-07T00:00:00.000Z',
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

test('pin: the release pin shape, applied and retired (owner approved 2026-12-08 on the staging apply; applied 2026-12-08), in step with the staging pin, the one-shot, the inventory and the test lists', () => {
  const pin = COMMITTED;
  const staging = STAGING[KEY];
  const shape = new Set(keyPaths(SQL96_PIN).filter((k) => !/^(applied|production_evidence)(\.|$)/.test(k)));
  assert.deepEqual([...shape].filter((k) => !keyPaths(pin).includes(k)), [], 'lacks the engine pin shape');
  // The record-and-retire change adds applied and production_evidence on top of the engine pin shape.
  assert.deepEqual(keyPaths(pin).filter((k) => !shape.has(k) && !/^(applied|production_evidence)(\.|$)/.test(k)), []);
  assert.equal(pin.id, RELEASE_SQL_SPECS[KEY].production_pin_rel.split('/').pop().replace(/\.json$/, ''));
  assert.equal(pin.migration, KEY);
  // Owner-approved pin change of 2026-12-08: the read-only production inspect (SSM bb97f4be, main c43bb0ab) recorded as
  // the pre-state; the staging apply (run 47957183511, from the same pre-state) as the acceptance.
  // Then applied 2026-12-08 under the owner's own words for that run, and retired.
  assert.equal(pin.execute, false);
  assert.match(pin.authorization, /^Applied to production on 2026-12-08; execute is false again/);
  for (const words of [...OWNER_WORDS.filter((w) => w !== '"ADD_SECOND_LOSS_DRAFT"'), '"ADD_SECOND_LOSS_DRAFT"', '"Merge 2261 after the main merge is green"']) assert.ok(pin.authorization.includes(words), words);
  assert.ok(pin.authorization.includes('(083a1ff7 -> 29e941b9)'));
  const applied = pin.applied;
  assert.deepEqual([applied.date, applied.result, applied.apply_ssm_command_id, applied.inspect_ssm_command_id, applied.one_shot_run_id, applied.one_use_id, applied.one_use_id_consumed, applied.owner_approval],
    ['2026-12-08', 'applied', '0b8a6b39-e2cb-498c-a67d-44ba4e7891c6', '89fb99a5-cf4b-41c2-a3c9-a16a9471e4ca', '5338c731-6172-4009-b8b5-01ac54b8c4f2', 'sql186-prod-6df95580-59be-41b3-8dc4-60e7b95aa433', true, 'ADD_SECOND_LOSS_DRAFT']);
  assert.equal(applied.owner_approval, pin.authorization_phrase);
  assert.equal(applied.workstream_id, 'prod-sql186-second-loss-draft-20261208');
  assert.equal(applied.source_commit, '41003da7a1c20c48c1490c25d0c62017f22a6be9');
  assert.equal(applied.source_tarball.sha256, 'eaf0eeceb850de45565d89259a731f19b66fca734eeef94f21bd0dae2c969c75');
  assert.match(applied.source_staged_by, /^sql53-temporary-transfer\.yml run 47965032909 /);
  assert.equal(applied.migration_source_sha256, pin.source_sha256);
  // The output was read whole (SSM's truncated part plus the read-back of the runner's output file): manifest_sha256 is recorded.
  assert.equal(applied.manifest_sha256, '6a71b0cc1f5c4f30ff6584426cc4ce397783ec4a0f580d69127162ef7f861bf3');
  assert.deepEqual(applied.steps, ['pin', 'source', 'inspect', 'contracts', 'manifest', 'source-recheck-before-preflight', 'preflight', 'evaluate', 'source-recheck-before-apply', 'apply', 'post-apply-inspect']);
  assert.deepEqual(Object.keys(applied.contract_results), ['claim-ledger', 'tenant-isolation', 'financial-write-protections']);
  for (const c of Object.values(applied.contract_results)) assert.equal(c.ok, true);
  assert.equal(applied.pre_apply_inspect.live_definition_sha256, PRODUCTION_PRE);
  assert.equal(applied.pre_apply_inspect.live_matches_expected, true);
  assert.deepEqual(applied.pre_apply_inspect.precondition_failures, []);
  assert.deepEqual(applied.pre_apply_inspect.predecessors, { sql166: true });
  assert.equal(applied.receipt.before_hash, pin.expected_live_definition_sha256);
  assert.equal(applied.receipt.after_hash, pin.intended_replacement_sha256);
  assert.equal(applied.receipt.result, 'applied');
  assert.equal(applied.receipt.staging_acceptance, pin.staging_acceptance.reference);
  assert.equal(applied.post_apply_inspect.already_applied, true);
  assert.equal(applied.post_apply_inspect.live_definition_sha256, pin.intended_replacement_sha256);
  assert.deepEqual(applied.post_apply_inspect.precondition_failures, []);
  const after = applied.post_apply_inspect.release_sql_inspect;
  assert.deepEqual(after.functions, [{ name: 'aws_add_second_loss_draft(uuid, text, text)', state: 'intended' }, { name: 'aws_mortgage_desk_set_monitoring(uuid, text)', state: 'intended' }]);
  assert.deepEqual(after.function_acl, [{ name: 'aws_add_second_loss_draft(uuid, text, text)', acl: ['checksops EXECUTE', 'owner EXECUTE'] }, { name: 'aws_mortgage_desk_set_monitoring(uuid, text)', acl: ['checksops EXECUTE', 'owner EXECUTE'] }]);
  assert.deepEqual(after.indexes, [{ name: `loss_draft_tracking ${INDEX}`, state: 'intended' }]);
  assert.deepEqual([after.policies, after.tables, after.columns, after.constraints, after.triggers, after.table_privileges], [[], [], [], [], [], []]);
  assert.equal(after.counts.other_per_check_unique_indexes, 0);
  assert.deepEqual(applied.receipt.release_sql_inspect, after);
  // The note says what was observed and names the runs.
  for (const text of ['0b8a6b39-e2cb-498c-a67d-44ba4e7891c6', '89fb99a5-cf4b-41c2-a3c9-a16a9471e4ca', '924ca057-ce76-427b-bf30-a6ad0ddc8979', 'transfer run 47965032909',
    '8f22bfba3aeb97f929b7157b3f9907fd512da2557d01b3b3d9dcb3bf7aeec728', 'Production acceptance: not reported by the owner when this was recorded']) assert.ok(applied.one_shot_note.includes(text), text);
  for (const text of ['0b8a6b39-e2cb-498c-a67d-44ba4e7891c6', '5338c731-6172-4009-b8b5-01ac54b8c4f2', '89fb99a5-cf4b-41c2-a3c9-a16a9471e4ca', '924ca057-ce76-427b-bf30-a6ad0ddc8979']) {
    assert.ok(pin.production_evidence['2026-12-08 apply'].includes(text), text);
  }
  assert.equal(pin.expected_live_definition_sha256, PRODUCTION_PRE);
  assert.equal(PRODUCTION_PRE, DERIVED_PRE);
  // Staging's pre-state is production's: SQL 166's function, the new function absent, the Supabase index in both.
  assert.equal(pin.expected_live_definition_sha256, staging.expected_live_definition_sha256);
  assert.notEqual(pin.expected_live_definition_sha256, pin.intended_replacement_sha256);
  assert.equal(pin.production_inspect.status, 'recorded');
  assert.equal(pin.production_inspect.date, '2026-12-08');
  assert.equal(pin.production_inspect.live_definition_sha256, PRODUCTION_PRE);
  assert.equal(pin.production_inspect.ssm_command_id, 'bb97f4be-ab96-418e-8b41-140262fa9b2c');
  assert.equal(pin.production_inspect.source_commit, 'c43bb0ab89a1f60e205654d696103daea44050e9');
  assert.equal(pin.production_inspect.read_only, true);
  assert.equal(pin.production_inspect.connected_as, 'checksops_admin');
  assert.equal(pin.production_inspect.apply_preconditions_met, false);
  assert.deepEqual(pin.production_inspect.precondition_failures, []);
  for (const text of ['89190c2113ffef04da7d6a56f7a062ba92f86f9e6405b47dfe36813e320069db', 'run 47946417798',
    'already_applied false, missing_dependencies [], prerequisites_missing [], predecessors {"sql166": true}, successors_applied [], precondition_failures []',
    'ok true, read_only true, source_ok true, connected as checksops_admin, pin_execute false',
    'idx_loss_draft_check_id at supabase_20260309012836', 'definer_writes ok for all 6', 'counts.other_per_check_unique_indexes 0',
    'already_applied true', DERIVED_PRE, COMMITTED.intended_replacement_sha256]) {
    assert.ok(pin.production_inspect.note.includes(text), text);
  }
  assert.match(pin.production_inspect.note, /If already_applied is true, prerequisites_missing is not \[\], the count is not 0 or precondition_failures is not \[\], stop/);
  assert.ok(pin.production_inspect.note.includes(' Earlier: Pending: no release-engine production inspect has been run for SQL 186 yet'));
  assert.deepEqual([pin.staging_acceptance.ok, pin.staging_acceptance.reference], [true, STAGING_ACCEPTANCE_REF]);
  assert.match(pin.staging_acceptance.basis, /^Guarded staging SQL executor apply of sql186-second-loss-draft, run 47957183511/);
  assert.match(pin.staging_acceptance.basis, /wave 78/);
  assert.match(pin.staging_acceptance.basis, /executor inspect run 47956162102/);
  assert.match(pin.staging_acceptance.basis, /read-live run 47956725152/);
  assert.ok(pin.staging_acceptance.basis.includes(`before ${staging.expected_live_definition_sha256}, after ${pin.intended_replacement_sha256} == intended`));
  assert.match(pin.staging_acceptance.basis, /Read-live run 47957653446 then reported already_applied true/);
  assert.match(pin.staging_acceptance.basis, /Staging's pre-state is production's/);
  assert.deepEqual(Object.keys(pin.staging_acceptance).sort(), ['basis', 'ok', 'reference']);
  assert.equal(pin.filename, SQL186_FILE);
  assert.equal(pin.source_sha256, staging.source_sha256);
  assert.equal(pin.staging_pin_commit, staging.commit);
  assert.equal(pin.intended_replacement_sha256, staging.intended_replacement_sha256);
  assert.equal(pin.intended_post_state.fingerprint, pin.intended_replacement_sha256);
  assert.equal(pin.intended_replacement_sha256, releaseIntendedHash(KEY, fs.readFileSync(path.join(ROOT, SQL186_FILE), 'utf8')));
  assert.deepEqual(pin.function_identities, [...FUNCTIONS]);
  assert.deepEqual(pin.function_identities, [...staging.function_identities]);
  assert.deepEqual(pin.predecessors, ['sql166']);
  assert.deepEqual(pin.predecessors, RELEASE_SQL_SPECS[KEY].predecessors);
  assert.equal(pin.authorization_phrase, 'ADD_SECOND_LOSS_DRAFT');
  for (const k of ['admin_login', 'rds_identifier', 'rds_host', 'admin_secret_arn']) assert.equal(pin[k], SQL96_PIN[k], k);
  assert.equal(pin.tooling.status, 'built');
  assert.equal(pin.tooling.production_tool, RELEASE_PRODUCTION[KEY].cli);
  assert.equal(pin.tooling.production_tool, 'scripts/deployment-guard/sql186-second-loss-draft-production-apply.mjs');
  assert.equal(pin.tooling.staging_workflow_choice, RELEASE_SQL_SPECS[KEY].choice);
  assert.equal(pin.tooling.one_shot_migration, KEY);
  assert.equal(pin.tooling.runbook, 'ops/production-sql-186-apply.md');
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
  assert.equal(tool.allowed_key, 'sql186_production_apply_allowed');
  assert.equal(tool.runs_before, undefined);
  assert.equal(tool.inspect_requires, undefined);
  assert.doesNotMatch(JSON.stringify(tool), /[0-9a-f]{64}/);
  const rows = JSON.stringify(readJson('ops/deployment-guard/bypass-inventory.json'));
  assert.match(rows, /"path":"scripts\/deployment-guard\/sql186-second-loss-draft-production-apply\.mjs","classification":"GUARDED","capabilities":\["sql186-production-apply"\]/);
  assert.match(rows, /sql184, sql185, sql186, sql187, sql188, sql189, sql190, sql191, sql192, sql193, sql194, sql195, sql196, sql197, sql198, sql199, sql200, sql201, sql202, sql203, sql204, sql205, sql206, sql207, sql209, sql211\)/);
  const scripts = readJson('package.json').scripts;
  const workflow = fs.readFileSync(path.join(ROOT, '.github/workflows/deployment-guard.yml'), 'utf8');
  for (const name of ['aws/tests/release-sql186-executor.test.mjs', 'aws/tests/release-sql186-production-apply.test.mjs', 'aws/tests/sql186-second-loss-draft-pg.test.mjs']) {
    assert.ok(scripts['test:deployment-guard'].includes(name), name);
    assert.ok(workflow.includes(name), name);
  }
});

test('order: predecessor and supersedes SQL 166 (untouched); two functions and the index redefined in place, no column, constraint or altered relation; no overlay plan entry; the runbook, one-shot doc and README name it', () => {
  const spec = RELEASE_SQL_SPECS[KEY];
  assert.deepEqual(spec.predecessors, ['sql166']);
  assert.deepEqual(spec.supersedes, ['sql166']);
  for (const absent of ['refuse_after', 'runs_before', 'production_only', 'production_noop', 'added_columns', 'constraints', 'altered_relations', 'tables', 'policies']) {
    assert.equal(spec[absent], undefined, absent);
  }
  const revokes = ['PUBLIC EXECUTE', 'anon EXECUTE', 'authenticated EXECUTE', 'service_role EXECUTE'];
  assert.deepEqual(spec.functions.map((f) => [f.identity, f.acl, f.revokes]),
    FUNCTIONS.map((identity) => [identity, ['checksops EXECUTE', 'owner EXECUTE'], revokes]));
  // SQL 166's function under the same ACL as SQL 166's spec.
  assert.deepEqual(spec.functions[1], RELEASE_SQL_SPECS.sql166.functions[0]);
  // The index, redefined in place as SQL 148 did for the Mortgage Desk; the Supabase definition is the one replaced.
  assert.deepEqual(spec.indexes.map((i) => [i.table, i.name, i.replaces.map((r) => r.label)]), [['public.loss_draft_tracking', INDEX, ['supabase_20260309012836']]]);
  assert.match(spec.indexes[0].def, /USING btree \(check_intake_item_id, COALESCE\(endorsement_order, 1\)\) WHERE \(check_intake_item_id IS NOT NULL\)$/);
  assert.match(spec.indexes[0].replaces[0].def, /USING btree \(check_intake_item_id\) WHERE \(check_intake_item_id IS NOT NULL\)$/);
  assert.deepEqual(spec.extra_preconditions, ['no_other_per_check_unique_index']);
  assert.deepEqual(Object.keys(spec.counts), ['other_per_check_unique_indexes']);
  assert.equal(spec.counts.other_per_check_unique_indexes.sql,
    RELEASE_SQL_SPECS.sql148.counts.other_per_check_unique_indexes.sql.replaceAll('public.mortgage_handling_requests', 'public.loss_draft_tracking')
      .replace("c.relname <> 'mortgage_handling_requests_one_open_per_check'", `c.relname <> '${INDEX}'`));
  assert.deepEqual(spec.definer_writes, ['public.check_audit_log', 'public.check_intake_items', 'public.check_messages',
    'public.loss_draft_audit_log', 'public.loss_draft_tracking', 'public.mortgage_handling_requests']);
  // The file's own prerequisite list, every entry, and no more.
  const text = fs.readFileSync(path.join(ROOT, SQL186_FILE), 'utf8');
  for (const name of spec.prerequisites) {
    const bare = name.replace(/^(column|role) /, '').replace(/^public\./, '');
    const [tbl, col] = bare.split('.');
    assert.ok(name.startsWith('column ') ? text.includes(`('${tbl}', '${col}')`) : text.includes(`'${name}'`), name);
  }
  const fileColumns = [...text.matchAll(/\('(loss_draft_tracking|check_intake_items|loss_draft_audit_log|check_audit_log|mortgage_handling_requests|check_messages)', '([a-z_]+)'\)/g)]
    .map((m) => `column public.${m[1]}.${m[2]}`);
  assert.deepEqual(spec.prerequisites.filter((n) => n.startsWith('column ')), fileColumns);
  // No other release migration names the new function or the index; only SQL 166 (replaced) names SQL 166's function.
  for (const key of Object.keys(RELEASE_SQL_SPECS).filter((k) => k !== KEY)) {
    const other = JSON.stringify(RELEASE_SQL_SPECS[key]);
    assert.ok(!other.includes('aws_add_second_loss_draft'), key);
    assert.ok(!other.includes(INDEX), key);
    if (key !== 'sql166') assert.ok(!other.includes('aws_mortgage_desk_set_monitoring'), key);
  }
  // SQL 166's production pin is as applied and retired; this change does not touch it.
  const sql166 = readJson(RELEASE_SQL_SPECS.sql166.production_pin_rel);
  assert.equal(sql166.execute, false);
  assert.equal(sql166.applied.result, 'applied');
  assert.match(COMMITTED.order_note, /^Predecessor and supersedes SQL 166 \(applied in production 2026-11-14, pin retired\)\. Owner 2026-12-07: "Users need to be able to add another mortgage/);
  for (const value of ['sql186_prerequisite_missing', 'sql186_definer_cannot_reach', 'sql186_unexpected_index', 'sql186_other_per_check_unique',
    'definer_can_write_relations', 'replaced_indexes_replaceable', 'other_per_check_unique_indexes', 'not_authorized', 'loss_draft_not_found',
    'second_loss_draft_exists', 'No API, Lambda or SPA change is part of this pin', DERIVED_PRE]) {
    assert.ok(COMMITTED.order_note.includes(value), value);
  }
  // Nothing in the overlay plan waits on SQL 186.
  const plan = readJson('ops/deployment-guard/production-api-overlay-plan.json');
  assert.equal(plan.sql_prerequisites?.[SQL186_FILE], undefined);
  assert.doesNotMatch(JSON.stringify(plan), /186_second_loss_draft/);
  const runbook = fs.readFileSync(path.join(ROOT, COMMITTED.tooling.runbook), 'utf8');
  for (const value of [COMMITTED.intended_replacement_sha256, COMMITTED.source_sha256, DERIVED_PRE, 'ADD_SECOND_LOSS_DRAFT']) {
    assert.ok(runbook.includes(value), value);
  }
  assert.ok(runbook.includes("**Status:** applied in staging (wave 78, 2026-12-08, apply run 47957183511); staging acceptance: the staging apply under the owner's run approval (\"open the SQL 184 record PR, and run the SQL 186 staging steps and the read-only production check\"); production pin execute-authorized on production's own pre-state (read-only inspect SSM `bb97f4be-ab96-418e-8b41-140262fa9b2c`, 2026-12-08) by the owner-reviewed pin change; applied to production (2026-12-08); the production pin is retired (`execute: false`)."));
  assert.match(runbook, /\*\*Production apply \(2026-12-08\)\.\*\* /);
  assert.match(runbook, /\*\*Production inspect \(2026-12-08\)\.\*\* Read-only `--inspect`/);
  const oneShot = fs.readFileSync(path.join(ROOT, 'ops/production-sql-one-shot.md'), 'utf8');
  assert.match(oneShot, /\| `sql186` \|/);
  assert.match(oneShot, /`sql184`, `sql185`, `sql186`, `sql187`, `sql188`, `sql189`, `sql190`, `sql191`, `sql192`, `sql193`, `sql194`, `sql195`, `sql196`, `sql197`, `sql198`, `sql199`, `sql200`, `sql201`, `sql202`, `sql203`, `sql204`, `sql205`, `sql206`, `sql207`, `sql209`, `sql211`\) \|/);
  assert.match(fs.readFileSync(path.join(ROOT, 'ops/deployment-guard/README.md'), 'utf8'), /sql186-second-loss-draft-production-apply\.mjs --inspect/);
});

test('the pending (pre-authorization) pin refuses before connecting; the committed pin allows only its own manifest; execute false, other hashes and phrases refuse', async () => {
  // The pin before its owner-approved change: no pre-state, no owner approval, no staging acceptance.
  const PENDING = Object.freeze({ ...COMMITTED, authorization: 'pending', execute: false, expected_live_definition_sha256: null, staging_acceptance: { ok: false, reference: null, basis: 'Pending' } });
  const noPre = await evaluateReleaseProductionApply(KEY, manifest({ ...PENDING, expected_live_definition_sha256: PRE }), { root: ROOT, pin: PENDING });
  assert.equal(noPre.code, CODES.SQL_COLLISION);
  const withPre = { ...PENDING, expected_live_definition_sha256: PRE };
  // The committed (authorized) pin allows only the manifest bound to its recorded pre-state: not another hash, not the
  // intended state.
  // An execute-authorized copy of the committed (retired) pin allows only the manifest bound to its recorded pre-state; the
  // retired pin refuses before connecting.
  const AUTHORIZED = Object.freeze({ ...COMMITTED, execute: true, authorization: 'Owner approved 2026-12-08 (test copy of the execute-authorized pin before its record-and-retire change)' });
  assert.equal((await executeReleaseProductionApply(KEY, manifest(COMMITTED), { root: ROOT, connect: neverConnect, consumedPath: consumedPath() })).ok, false);
  const committedOk = await evaluateReleaseProductionApply(KEY, manifest(AUTHORIZED), { root: ROOT, pin: AUTHORIZED });
  assert.equal(committedOk.ok, true, JSON.stringify(committedOk));
  assert.equal(committedOk.details.sql186_production_apply_allowed, true);
  assert.equal(committedOk.details.staging_acceptance, STAGING_ACCEPTANCE_REF);
  assert.equal((await evaluateReleaseProductionApply(KEY, { ...manifest(AUTHORIZED), live_definition_sha256: PRE, expected_live_definition_sha256: PRE }, { root: ROOT, pin: AUTHORIZED })).code, CODES.SQL_COLLISION);
  const onIntended = COMMITTED.intended_replacement_sha256;
  assert.equal((await evaluateReleaseProductionApply(KEY, { ...manifest(AUTHORIZED), live_definition_sha256: onIntended, expected_live_definition_sha256: onIntended }, { root: ROOT, pin: AUTHORIZED })).ok, false);

  assert.equal((await evaluateReleaseProductionApply(KEY, manifest(withPre), { root: ROOT, pin: withPre })).code, CODES.PRODUCTION_APPROVAL_REQUIRED);
  assert.equal((await executeReleaseProductionApply(KEY, manifest(withPre), { root: ROOT, pin: withPre, connect: neverConnect, consumedPath: consumedPath() })).ok, false);
  // execute true alone does not authorize it.
  const flipped = { ...withPre, execute: true };
  assert.equal((await evaluateReleaseProductionApply(KEY, manifest(flipped), { root: ROOT, pin: flipped })).code, CODES.PRODUCTION_APPROVAL_REQUIRED);

  const pin = approved();
  const allowed = await evaluateReleaseProductionApply(KEY, manifest(pin), { root: ROOT, pin });
  assert.equal(allowed.ok, true, JSON.stringify(allowed));
  assert.equal(allowed.details.sql186_production_apply_allowed, true);
  assert.equal((await precheckReleaseProductionApply(KEY, manifest(pin), { root: ROOT, pin, connect: neverConnect, consumedPath: consumedPath() })).ok, true);
  const otherLive = { ...manifest(pin), expected_live_definition_sha256: 'f'.repeat(64), live_definition_sha256: 'f'.repeat(64) };
  assert.equal((await evaluateReleaseProductionApply(KEY, otherLive, { root: ROOT, pin })).code, CODES.SQL_COLLISION);
  const otherStaging = { ...manifest(pin), staging_acceptance: { ok: true, reference: 'https://example.invalid/x' } };
  assert.equal((await evaluateReleaseProductionApply(KEY, otherStaging, { root: ROOT, pin })).code, CODES.PRODUCTION_APPROVAL_REQUIRED);
  // SQL 166's phrase does not authorize SQL 186.
  assert.equal((await precheckReleaseProductionApply(KEY, { ...manifest(pin), authorization_phrase: 'LET_MORTGAGE_DESK_SWITCH_LOSS_DRAFT_MONITORING' }, { root: ROOT, pin, consumedPath: consumedPath() })).code, CODES.PRODUCTION_APPROVAL_REQUIRED);
  const off = approved({ execute: false });
  const ctx = { root: ROOT, pin: off, connect: neverConnect, consumedPath: consumedPath() };
  assert.equal((await precheckReleaseProductionApply(KEY, manifest(off), ctx)).code, CODES.GUARD_APPLY_FORBIDDEN);
  assert.equal((await executeReleaseProductionApply(KEY, manifest(off), ctx)).code, CODES.GUARD_APPLY_FORBIDDEN);
  // A tampered file hash is a reconciliation stop.
  assert.equal(readPinnedReleaseSql(KEY, ROOT, { ...COMMITTED, source_sha256: 'f'.repeat(64) }).code, CODES.SQL_COLLISION);

  // CLI: --apply with the committed pin, read from disk, and a manifest on another pre-state refuses without connecting
  // or spending a receipt; credential flags are refused.
  const file = path.join(os.tmpdir(), `sql186-cli-${process.pid}.json`);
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
