/**
 * Production tool for SQL 185 (scripts/deployment-guard/sql185-loss-draft-inspection-progress-grants-production-apply.mjs
 * on lib/release-sql-production-apply.mjs and lib/release-sql-production-cli.mjs). SQL 183's Monitored Claims change
 * (owner 2026-12-06) for production's loss_draft_tracking grants (owner 2026-12-07, "Option 1"): public.loss_draft_tracking
 * gains inspection_date, work_complete_pct (CHECK 0..100), work_complete_updated_at and work_complete_updated_by with
 * column UPDATE for checksops and authenticated, and the new SECURITY DEFINER
 * public.aws_loss_draft_return_to_mortgage_agent(uuid, text) (EXECUTE checksops and the owner) sends the check's
 * completed Mortgage Desk request back to the same agent. release-sql90-97-production-apply.test.mjs runs every release
 * key (SQL 185 included) through the shared refusals; this file covers SQL 185's own:
 *
 *   - the pin has the release pin shape; it was execute-authorized (owner-approved pin change of 2026-12-07, #2237), is
 *     applied (2026-12-07, "Run the SQL 185 production apply, ADD_LOSS_DRAFT_INSPECTION_PROGRESS_GRANTS") and retired
 *     (execute false, the apply run recorded in applied), with the
 *     recorded production pre-state (read-only inspect SSM 5b9a734a; the derived absent state, not staging's) and the
 *     staging apply (run 47733993178, from SQL 183's state) as its acceptance; it is in step with the staging pin, the
 *     one-shot, the bypass inventory and the test lists;
 *   - no predecessor, supersedes nothing; SQL 183's objects (four columns and a CHECK on loss_draft_tracking, one
 *     function); the count of a checksops that cannot read the table or update monitoring_type; no overlay plan entry;
 *     the runbook, one-shot doc and README name it;
 *   - the pending (pre-authorization) pin refuses before connecting; the committed (retired) pin refuses before
 *     connecting, and an execute-authorized copy of it allows only the manifest bound to its recorded pre-state; an approved, accepted copy evaluates for the manifest built from it,
 *     and refuses with execute false, another live hash, another staging reference or a wrong phrase (SQL 183's among
 *     them); the CLI spends no receipt.
 * The behavior on PostgreSQL 16 is aws/tests/sql185-loss-draft-inspection-progress-grants-pg.test.mjs; the executor
 * path is aws/tests/release-sql185-executor.test.mjs.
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
import { RELEASE_SQL_SPECS, releaseIntendedHash, releaseStateHash } from '../../scripts/deployment-guard/lib/release-sql-state.mjs';
import {
  RELEASE_PRODUCTION,
  evaluateReleaseProductionApply,
  executeReleaseProductionApply,
  loadReleaseProductionPin,
  precheckReleaseProductionApply,
  readPinnedReleaseSql,
} from '../../scripts/deployment-guard/lib/release-sql-production-apply.mjs';
import { main } from '../../scripts/deployment-guard/sql185-loss-draft-inspection-progress-grants-production-apply.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '../..');
const KEY = 'sql185';
const SQL185_FILE = 'aws/workflows/sql/185_loss_draft_inspection_progress_grants.sql';
const TABLE = 'public.loss_draft_tracking';
const FUNCTION = 'public.aws_loss_draft_return_to_mortgage_agent(uuid, text)';
/** The expected pre-state: the function, the four columns and the CHECK absent. */
const DERIVED_PRE = releaseStateHash(KEY, {});
const COMMITTED = loadReleaseProductionPin(KEY, ROOT);
const SQL96_PIN = loadReleaseProductionPin('sql96', ROOT);
const STAGING_REF = 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/0000000000';
const PRE = 'e'.repeat(64);
// SQL 185's recorded production pre-state (read-only inspect of 2026-12-07, SSM 5b9a734a, main 7225c34d): every object
// absent, the derived pre-state. Staging's pre-state was SQL 183's state, not this one.
const PRODUCTION_PRE = 'b3b4079b9e271165d7e5332104e9db5d54d83936ba67a9cdd5e79fb152885f0e';
// The guarded staging apply (from SQL 183's state).
const STAGING_ACCEPTANCE_REF = 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/47733993178';
// The owner's words for SQL 185, quoted in the authorization.
const OWNER_WORDS = Object.freeze(['"Option 1"', '"Start the SQL 185 setup PR"', '"Proceed with the SQL 185 staging steps"',
  '"Merge 2234"', '"Merge 2235"', '"Merge 2236"', '"Run the SQL 185 production inspect"', '"Open the SQL 185 production pin PR"']);
const readJson = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
const keyPaths = (o, p = '') => Object.entries(o).flatMap(([k, v]) => (v && typeof v === 'object' && !Array.isArray(v) ? keyPaths(v, `${p}${k}.`) : [`${p}${k}`]));
const neverConnect = async () => { throw new Error('should-not-connect'); };
const consumedPath = () => path.join(os.tmpdir(), `sql185-prod-consumed-${process.pid}-${Math.random().toString(16).slice(2)}.json`);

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

test('pin: the release pin shape, applied and retired (owner approved 2026-12-07 on the staging apply; applied 2026-12-07), in step with the staging pin, the one-shot, the inventory and the test lists', () => {
  const pin = COMMITTED;
  const staging = STAGING[KEY];
  const shape = new Set(keyPaths(SQL96_PIN).filter((k) => !/^(applied|production_evidence)(\.|$)/.test(k)));
  assert.deepEqual([...shape].filter((k) => !keyPaths(pin).includes(k)), [], 'lacks the engine pin shape');
  // The record-and-retire change adds applied and production_evidence on top of the engine pin shape.
  assert.deepEqual(keyPaths(pin).filter((k) => !shape.has(k) && !/^(applied|production_evidence)(\.|$)/.test(k)), []);
  assert.equal(pin.id, RELEASE_SQL_SPECS[KEY].production_pin_rel.split('/').pop().replace(/\.json$/, ''));
  assert.equal(pin.migration, KEY);
  // Owner-approved pin change of 2026-12-07: the read-only production inspect (SSM 5b9a734a, main 7225c34d) recorded as
  // the pre-state; the staging apply (run 47733993178, from SQL 183's state) as the acceptance.
  // Then applied 2026-12-07 under the owner's own words for that run, and retired.
  assert.equal(pin.execute, false);
  assert.match(pin.authorization, /^Applied to production on 2026-12-07; execute is false again/);
  for (const words of [...OWNER_WORDS, '"Merge 2237"', '"Run the SQL 185 production apply, ADD_LOSS_DRAFT_INSPECTION_PROGRESS_GRANTS"']) assert.ok(pin.authorization.includes(words), words);
  assert.ok(pin.authorization.includes('#2237'));
  const applied = pin.applied;
  assert.deepEqual([applied.date, applied.result, applied.apply_ssm_command_id, applied.inspect_ssm_command_id, applied.post_apply_inspect_ssm_command_id, applied.one_shot_run_id, applied.one_use_id, applied.one_use_id_consumed, applied.owner_approval],
    ['2026-12-07', 'applied', 'd7f3484a-ecf6-4a94-92a8-2ea7ff7fa76e', 'c8ecc59d-915e-41ad-8a42-55e088522c2a', '640af954-2156-4c75-930f-ffb701c86a11', '6019afd4-ba51-4c98-8131-ad1039090667', 'sql185-prod-0150ec53-b192-4dfb-994b-22137ccad550', true, 'Run the SQL 185 production apply, ADD_LOSS_DRAFT_INSPECTION_PROGRESS_GRANTS']);
  assert.ok(applied.owner_approval.includes(pin.authorization_phrase));
  assert.equal(applied.workstream_id, 'prod-sql185-loss-draft-inspection-progress-grants-20261207');
  assert.equal(applied.source_commit, '9644accee426df3418ab78b9b75e5850c1356251');
  assert.equal(applied.source_tarball.sha256, 'e9f793bcab2834e205f0c04c3110422dd9d522ad336353a12548f8150c1acb3d');
  assert.match(applied.source_staged_by, /^sql53-temporary-transfer\.yml run 47737874074 /);
  assert.equal(applied.migration_source_sha256, pin.source_sha256);
  // The apply command printed a filtered view of the one-shot's output: manifest_sha256 was not observed and is not recorded.
  assert.equal(applied.manifest_sha256, undefined);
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
  assert.deepEqual(after.columns.map((c) => c.state), ['intended', 'intended', 'intended', 'intended']);
  assert.deepEqual(after.constraints, [{ name: 'loss_draft_tracking loss_draft_tracking_work_complete_pct_range', state: 'intended' }]);
  assert.deepEqual(after.functions, [{ name: 'aws_loss_draft_return_to_mortgage_agent(uuid, text)', state: 'intended' }]);
  assert.deepEqual(after.function_acl, [{ name: 'aws_loss_draft_return_to_mortgage_agent(uuid, text)', acl: ['checksops EXECUTE', 'owner EXECUTE'] }]);
  assert.deepEqual([after.policies, after.tables, after.triggers, after.table_privileges], [[], [], [], []]);
  assert.equal(after.counts.loss_draft_tracking_checksops_missing_grants, 0);
  assert.deepEqual(applied.receipt.release_sql_inspect, after);
  // The note says what was and was not observed and names the runs.
  for (const text of ['d7f3484a-ecf6-4a94-92a8-2ea7ff7fa76e', 'c8ecc59d-915e-41ad-8a42-55e088522c2a', '640af954-2156-4c75-930f-ffb701c86a11', 'transfer run 47737874074',
    'printed a filtered view', 'Not observed: details.manifest_sha256', 'stopped at 02:55:44Z', 'Production acceptance: not reported by the owner when this was recorded']) assert.ok(applied.one_shot_note.includes(text), text);
  for (const text of ['d7f3484a-ecf6-4a94-92a8-2ea7ff7fa76e', '6019afd4-ba51-4c98-8131-ad1039090667', 'c8ecc59d-915e-41ad-8a42-55e088522c2a', '640af954-2156-4c75-930f-ffb701c86a11', 'came back from SSM whole']) {
    assert.ok(pin.production_evidence['2026-12-07 apply'].includes(text), text);
  }
  assert.equal(pin.expected_live_definition_sha256, PRODUCTION_PRE);
  assert.equal(PRODUCTION_PRE, DERIVED_PRE);
  // Not staging's pre-state: staging had SQL 183's objects.
  assert.notEqual(pin.expected_live_definition_sha256, staging.expected_live_definition_sha256);
  assert.notEqual(pin.expected_live_definition_sha256, pin.intended_replacement_sha256);
  assert.equal(pin.production_inspect.status, 'recorded');
  assert.equal(pin.production_inspect.date, '2026-12-07');
  assert.equal(pin.production_inspect.live_definition_sha256, PRODUCTION_PRE);
  assert.equal(pin.production_inspect.ssm_command_id, '5b9a734a-f122-47d4-aeda-814da6455e72');
  assert.equal(pin.production_inspect.source_commit, '7225c34dba00334e4d4e4f0aa9a3d3d079b61301');
  assert.equal(pin.production_inspect.read_only, true);
  assert.equal(pin.production_inspect.connected_as, 'checksops_admin');
  assert.equal(pin.production_inspect.apply_preconditions_met, false);
  assert.deepEqual(pin.production_inspect.precondition_failures, []);
  for (const text of ['13667a4b6e19f55d7f88e626b2178c634266b4ca57209bb2b3ca0a0a1d3dc0f9', 'run 47734820043',
    'prerequisites_missing [], predecessors {}, successors_applied [], precondition_failures []', 'already_applied false',
    'ok true, read_only true, source_ok true, current_user, session_user and admin_login checksops_admin, pin_execute false, predecessors_applied true',
    'counts.loss_draft_tracking_checksops_missing_grants 0',
    'loss_draft_tracking_checksops_missing_grants 0', 'already_applied true', DERIVED_PRE, COMMITTED.intended_replacement_sha256]) {
    assert.ok(pin.production_inspect.note.includes(text), text);
  }
  assert.match(pin.production_inspect.note, /If already_applied is true, prerequisites_missing is not \[\], the count is not 0 or precondition_failures is not \[\], stop/);
  assert.ok(pin.production_inspect.note.includes(' Earlier: Pending: no release-engine production inspect has been run for SQL 185 yet'));
  assert.deepEqual([pin.staging_acceptance.ok, pin.staging_acceptance.reference], [true, STAGING_ACCEPTANCE_REF]);
  assert.match(pin.staging_acceptance.basis, /^Guarded staging SQL executor apply of sql185-loss-draft-inspection-progress-grants, run 47733993178/);
  assert.match(pin.staging_acceptance.basis, /wave 76/);
  assert.match(pin.staging_acceptance.basis, /deploy run 47733571758/);
  assert.match(pin.staging_acceptance.basis, /read-live run 47731238929/);
  assert.ok(pin.staging_acceptance.basis.includes(`before ${staging.expected_live_definition_sha256}, after ${pin.intended_replacement_sha256} == intended`));
  assert.match(pin.staging_acceptance.basis, /Read-live run 47734344982 then reported already_applied true/);
  assert.match(pin.staging_acceptance.basis, /Staging's pre-state was not production's/);
  assert.ok(pin.staging_acceptance.basis.includes(`(every object absent, ${PRODUCTION_PRE}, to ${pin.intended_replacement_sha256})`));
  assert.deepEqual(Object.keys(pin.staging_acceptance).sort(), ['basis', 'ok', 'reference']);
  assert.equal(pin.filename, SQL185_FILE);
  assert.equal(pin.source_sha256, staging.source_sha256);
  assert.equal(pin.staging_pin_commit, staging.commit);
  assert.equal(pin.intended_replacement_sha256, staging.intended_replacement_sha256);
  assert.equal(pin.intended_post_state.fingerprint, pin.intended_replacement_sha256);
  assert.equal(pin.intended_replacement_sha256, releaseIntendedHash(KEY, fs.readFileSync(path.join(ROOT, SQL185_FILE), 'utf8')));
  assert.deepEqual(pin.function_identities, [FUNCTION]);
  assert.deepEqual(pin.function_identities, [...staging.function_identities]);
  assert.deepEqual(pin.predecessors, []);
  assert.deepEqual(pin.predecessors, RELEASE_SQL_SPECS[KEY].predecessors);
  assert.equal(pin.authorization_phrase, 'ADD_LOSS_DRAFT_INSPECTION_PROGRESS_GRANTS');
  for (const k of ['admin_login', 'rds_identifier', 'rds_host', 'admin_secret_arn']) assert.equal(pin[k], SQL96_PIN[k], k);
  assert.equal(pin.tooling.status, 'built');
  assert.equal(pin.tooling.production_tool, RELEASE_PRODUCTION[KEY].cli);
  assert.equal(pin.tooling.production_tool, 'scripts/deployment-guard/sql185-loss-draft-inspection-progress-grants-production-apply.mjs');
  assert.equal(pin.tooling.staging_workflow_choice, RELEASE_SQL_SPECS[KEY].choice);
  assert.equal(pin.tooling.one_shot_migration, KEY);
  assert.equal(pin.tooling.runbook, 'ops/production-sql-185-apply.md');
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
  assert.equal(tool.allowed_key, 'sql185_production_apply_allowed');
  assert.equal(tool.runs_before, undefined);
  assert.equal(tool.inspect_requires, undefined);
  assert.doesNotMatch(JSON.stringify(tool), /[0-9a-f]{64}/);
  const rows = JSON.stringify(readJson('ops/deployment-guard/bypass-inventory.json'));
  assert.match(rows, /"path":"scripts\/deployment-guard\/sql185-loss-draft-inspection-progress-grants-production-apply\.mjs","classification":"GUARDED","capabilities":\["sql185-production-apply"\]/);
  assert.match(rows, /sql181, sql182, sql183, sql184, sql185, sql186, sql187, sql188, sql189, sql190, sql191, sql192, sql193, sql194\)/);
  const scripts = readJson('package.json').scripts;
  const workflow = fs.readFileSync(path.join(ROOT, '.github/workflows/deployment-guard.yml'), 'utf8');
  for (const name of ['aws/tests/release-sql185-executor.test.mjs', 'aws/tests/release-sql185-production-apply.test.mjs', 'aws/tests/sql185-loss-draft-inspection-progress-grants-pg.test.mjs']) {
    assert.ok(scripts['test:deployment-guard'].includes(name), name);
    assert.ok(workflow.includes(name), name);
  }
});

test('order: no predecessor, supersedes nothing; SQL 183\'s four columns, CHECK and function, the checksops grant count; no overlay plan entry; the runbook, one-shot doc and README name it', () => {
  const spec = RELEASE_SQL_SPECS[KEY];
  assert.deepEqual(spec.predecessors, []);
  for (const absent of ['supersedes', 'refuse_after', 'runs_before', 'production_only', 'production_noop']) assert.equal(spec[absent], undefined, absent);
  assert.deepEqual(spec.functions.map((f) => [f.identity, f.acl, f.revokes]),
    [[FUNCTION, ['checksops EXECUTE', 'owner EXECUTE'], ['PUBLIC EXECUTE', 'anon EXECUTE', 'authenticated EXECUTE', 'service_role EXECUTE']]]);
  const grants = ['authenticated UPDATE', 'checksops UPDATE'];
  assert.deepEqual(spec.added_columns.map((c) => [c.table, c.column, c.type, c.notnull, c.default, c.acl]), [
    [TABLE, 'inspection_date', 'date', false, null, grants],
    [TABLE, 'work_complete_pct', 'smallint', false, null, grants],
    [TABLE, 'work_complete_updated_at', 'timestamp with time zone', false, null, grants],
    [TABLE, 'work_complete_updated_by', 'uuid', false, null, grants],
  ]);
  assert.deepEqual(spec.constraints, [{ table: TABLE, name: 'loss_draft_tracking_work_complete_pct_range', def: 'CHECK (((work_complete_pct >= 0) AND (work_complete_pct <= 100)))' }]);
  assert.deepEqual(spec.altered_relations, [TABLE]);
  assert.deepEqual(spec.definer_writes, ['public.check_intake_items', TABLE, 'public.mortgage_agent_accounts', 'public.mortgage_handling_requests', 'public.mortgage_ops_request_audit']);
  // The file's own prerequisite list, every entry.
  const text = fs.readFileSync(path.join(ROOT, SQL185_FILE), 'utf8');
  for (const name of spec.prerequisites) {
    const bare = name.replace(/^(column|role) /, '').replace(/^public\./, '');
    const [tbl, col] = bare.split('.');
    assert.ok(name.startsWith('column ') ? text.includes(`('${tbl}', '${col}')`) : text.includes(`'${name}'`), name);
  }
  // Only SQL 183 names the same objects (SQL 185 is its change for production's grants); the specs share them.
  for (const key of Object.keys(RELEASE_SQL_SPECS).filter((k) => k !== KEY && k !== 'sql183')) {
    const other = JSON.stringify(RELEASE_SQL_SPECS[key]);
    for (const name of ['work_complete_', 'inspection_date', 'aws_loss_draft_return_to_mortgage_agent']) assert.ok(!other.includes(name), `${key} ${name}`);
  }
  for (const field of ['prerequisites', 'functions', 'added_columns', 'constraints', 'definer_writes', 'altered_relations']) {
    assert.deepEqual(spec[field], RELEASE_SQL_SPECS.sql183[field], field);
  }
  // The count is the file's sql185_unexpected_grants refusal, read beforehand.
  assert.deepEqual(Object.keys(spec.counts), ['loss_draft_tracking_checksops_missing_grants']);
  assert.match(spec.counts.loss_draft_tracking_checksops_missing_grants.sql, /r\.rolname = 'checksops' AND NOT \(pg_catalog\.has_table_privilege\(r\.oid, 'public\.loss_draft_tracking'::pg_catalog\.regclass, 'SELECT'\) AND pg_catalog\.has_column_privilege\(r\.oid, 'public\.loss_draft_tracking'::pg_catalog\.regclass, 'monitoring_type', 'UPDATE'\)\)/);
  assert.match(COMMITTED.order_note, /^No predecessor\. Owner 2026-12-07, "Option 1": SQL 183's Monitored Claims change/);
  for (const value of ['sql185_prerequisite_missing', 'sql185_definer_cannot_reach', 'sql185_unexpected_grants', 'sql185_unexpected_column',
    'sql185_unexpected_constraint', 'added_columns_absent_or_intended', 'altered_relations_owned_by_login', 'definer_can_write_relations',
    'loss_draft_tracking_checksops_missing_grants', '"It should go back to the same agent who handled the original request."',
    'ada6cbd9-340b-4303-8d2b-7ecc6d95e927', '2c498ddb-ba28-4a8c-bc7d-3359939501ed', 'No existing grant changes',
    'No API, Lambda or SPA change is part of this pin', DERIVED_PRE]) {
    assert.ok(COMMITTED.order_note.includes(value), value);
  }
  // The Monitored Claims API plan (2026-12-07, planning only) holds write-allowlist.mjs, write-check-workflow.mjs and
  // workflow-rpc.mjs on SQL 185. Its production apply (this pin's applied record) is recorded verified_live in the plan's
  // sql_prerequisites by the SQL 185 prerequisite record change, which releases the hold on those three.
  const plan = readJson('ops/deployment-guard/production-api-overlay-plan.json');
  assert.equal(plan.sql_prerequisites[SQL185_FILE].verified_live, true);
  assert.ok(plan.sql_prerequisites[SQL185_FILE].evidence.includes(COMMITTED.applied.apply_ssm_command_id));
  assert.ok(plan.sql_prerequisites[SQL185_FILE].evidence.includes(COMMITTED.applied.post_apply_inspect_ssm_command_id));
  // The review and endorsing API plan (owner 2026-12-14, planning only) moved write-allowlist.mjs and write-check-workflow.mjs
  // on to SQL 194, which is applied after SQL 185; read back, they held on SQL 185 as this pin recorded.
  const REVIEW_ENDORSE_REL = 'aws/tests/fixtures/production-review-endorse-api-manifest-2026-12-14.json';
  const SQL194_FILE = 'aws/workflows/sql/194_review_fees_link_days_email_message.sql';
  const movedOn = ['write-allowlist.mjs', 'write-check-workflow.mjs'];
  for (const m of movedOn) {
    assert.equal(plan.members[m].sql_before, SQL194_FILE, m);
    assert.equal(plan.members[m].manifest, REVIEW_ENDORSE_REL, m);
  }
  const heldBefore = (m) => (movedOn.includes(m) ? SQL185_FILE : plan.members[m].sql_before);
  assert.deepEqual(Object.keys(plan.members).filter((m) => heldBefore(m) === SQL185_FILE).sort(), ['workflow-rpc.mjs', 'write-allowlist.mjs', 'write-check-workflow.mjs']);
  const runbook = fs.readFileSync(path.join(ROOT, COMMITTED.tooling.runbook), 'utf8');
  for (const value of [COMMITTED.intended_replacement_sha256, COMMITTED.source_sha256, DERIVED_PRE, 'ADD_LOSS_DRAFT_INSPECTION_PROGRESS_GRANTS']) {
    assert.ok(runbook.includes(value), value);
  }
  assert.ok(runbook.includes("**Status:** applied in staging (wave 76, 2026-12-07, apply run 47733993178); staging acceptance: the staging apply under the owner's run approval (\"Proceed with the SQL 185 staging steps\"); production pin execute-authorized on production's own pre-state (read-only inspect SSM `5b9a734a-f122-47d4-aeda-814da6455e72`, 2026-12-07) by the owner-reviewed pin change; applied to production (2026-12-07); the production pin is retired (`execute: false`)."));
  assert.match(runbook, /\*\*Production apply \(2026-12-07\)\.\*\* /);
  assert.match(runbook, /\*\*Production inspect \(2026-12-07\)\.\*\* Read-only `--inspect`/);
  const oneShot = fs.readFileSync(path.join(ROOT, 'ops/production-sql-one-shot.md'), 'utf8');
  assert.match(oneShot, /\| `sql185` \|/);
  assert.match(oneShot, /`sql181`, `sql182`, `sql183`, `sql184`, `sql185`, `sql186`, `sql187`, `sql188`, `sql189`, `sql190`, `sql191`, `sql192`, `sql193`, `sql194`\) \|/);
  assert.match(fs.readFileSync(path.join(ROOT, 'ops/deployment-guard/README.md'), 'utf8'), /sql185-loss-draft-inspection-progress-grants-production-apply\.mjs --inspect/);
});

test('the pending (pre-authorization) pin refuses before connecting; the retired pin refuses; an authorized copy allows only its own manifest; execute false, other hashes and phrases refuse', async () => {
  // The pin before its owner-approved change: no pre-state, no owner approval, no staging acceptance.
  const PENDING = Object.freeze({ ...COMMITTED, authorization: 'pending', execute: false, expected_live_definition_sha256: null, staging_acceptance: { ok: false, reference: null, basis: 'Pending' } });
  const noPre = await evaluateReleaseProductionApply(KEY, manifest({ ...PENDING, expected_live_definition_sha256: PRE }), { root: ROOT, pin: PENDING });
  assert.equal(noPre.code, CODES.SQL_COLLISION);
  const withPre = { ...PENDING, expected_live_definition_sha256: PRE };
  // An execute-authorized copy of the committed (retired) pin allows only the manifest bound to its recorded pre-state: not
  // another hash, not staging's pre-state, not the intended state; the retired pin refuses before connecting.
  const AUTHORIZED = Object.freeze({ ...COMMITTED, execute: true, authorization: 'Owner approved 2026-12-07 (test copy of the execute-authorized pin before its record-and-retire change)' });
  assert.equal((await executeReleaseProductionApply(KEY, manifest(COMMITTED), { root: ROOT, connect: neverConnect, consumedPath: consumedPath() })).ok, false);
  const committedOk = await evaluateReleaseProductionApply(KEY, manifest(AUTHORIZED), { root: ROOT, pin: AUTHORIZED });
  assert.equal(committedOk.ok, true, JSON.stringify(committedOk));
  assert.equal(committedOk.details.sql185_production_apply_allowed, true);
  assert.equal(committedOk.details.staging_acceptance, STAGING_ACCEPTANCE_REF);
  assert.equal((await evaluateReleaseProductionApply(KEY, { ...manifest(AUTHORIZED), live_definition_sha256: PRE, expected_live_definition_sha256: PRE }, { root: ROOT, pin: AUTHORIZED })).code, CODES.SQL_COLLISION);
  const stagingPre = STAGING[KEY].expected_live_definition_sha256;
  assert.equal((await evaluateReleaseProductionApply(KEY, { ...manifest(AUTHORIZED), live_definition_sha256: stagingPre, expected_live_definition_sha256: stagingPre }, { root: ROOT, pin: AUTHORIZED })).code, CODES.SQL_COLLISION);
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
  assert.equal(allowed.details.sql185_production_apply_allowed, true);
  assert.equal((await precheckReleaseProductionApply(KEY, manifest(pin), { root: ROOT, pin, connect: neverConnect, consumedPath: consumedPath() })).ok, true);
  const otherLive = { ...manifest(pin), expected_live_definition_sha256: 'f'.repeat(64), live_definition_sha256: 'f'.repeat(64) };
  assert.equal((await evaluateReleaseProductionApply(KEY, otherLive, { root: ROOT, pin })).code, CODES.SQL_COLLISION);
  const otherStaging = { ...manifest(pin), staging_acceptance: { ok: true, reference: 'https://example.invalid/x' } };
  assert.equal((await evaluateReleaseProductionApply(KEY, otherStaging, { root: ROOT, pin })).code, CODES.PRODUCTION_APPROVAL_REQUIRED);
  // SQL 183's and SQL 184's phrases do not authorize SQL 185.
  for (const phrase of ['ADD_LOSS_DRAFT_INSPECTION_PROGRESS', 'ADD_CASH_JOB_DELETE']) {
    assert.equal((await precheckReleaseProductionApply(KEY, { ...manifest(pin), authorization_phrase: phrase }, { root: ROOT, pin, consumedPath: consumedPath() })).code, CODES.PRODUCTION_APPROVAL_REQUIRED, phrase);
  }
  const off = approved({ execute: false });
  const ctx = { root: ROOT, pin: off, connect: neverConnect, consumedPath: consumedPath() };
  assert.equal((await precheckReleaseProductionApply(KEY, manifest(off), ctx)).code, CODES.GUARD_APPLY_FORBIDDEN);
  assert.equal((await executeReleaseProductionApply(KEY, manifest(off), ctx)).code, CODES.GUARD_APPLY_FORBIDDEN);
  // A tampered file hash is a reconciliation stop.
  assert.equal(readPinnedReleaseSql(KEY, ROOT, { ...COMMITTED, source_sha256: 'f'.repeat(64) }).code, CODES.SQL_COLLISION);

  // CLI: --apply with the committed pin, read from disk, and a manifest on another pre-state refuses without connecting
  // or spending a receipt; credential flags are refused.
  const file = path.join(os.tmpdir(), `sql185-cli-${process.pid}.json`);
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
  assert.match(out, /GUARD_APPLY_FORBIDDEN|SQL_COLLISION|PRODUCTION_APPROVAL_REQUIRED|DEPLOYMENT_GUARD_REQUIRED/);
  assert.match(out, /credential flags are refused/);
});
