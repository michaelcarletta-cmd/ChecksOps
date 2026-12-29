/**
 * Production tool for SQL 196 (scripts/deployment-guard/sql196-check-auto-payouts-production-apply.mjs on
 * lib/release-sql-production-apply.mjs and lib/release-sql-production-cli.mjs). Automatic stakeholder payouts for one
 * check, the database side. 2026-12-15: once a check's deposit has cleared, a scheduled job with no signed-in user is to
 * send each stakeholder the share set on the check; a check is paid at most once. release-sql90-97-production-apply.test.mjs
 * runs every release key (SQL 196 included) through the shared refusals; this file covers SQL 196's own:
 *
 *   - the pin has the release pin shape; it was execute-authorized (owner-approved pin change of 2026-12-16, #2470), is
 *     applied (2026-12-16, the owner's "Merge the SQL 196 pin and apply it") and retired (execute false, the apply run
 *     recorded in applied), with the recorded production pre-state (read-only inspect SSM f445cc3a; every object of the file absent, the same as
 *     staging's) and the staging apply (run 49583948109) as its acceptance; it is in step with the staging pin, the
 *     one-shot, the bypass inventory and the test lists;
 *   - predecessors SQL 97 and SQL 106 (one new table, five new functions); the prerequisites are the file's own list; no
 *     overlay plan entry; the runbook, one-shot doc and README name it;
 *   - the pending (pre-authorization) pin refuses before connecting; the committed (retired) pin refuses before
 *     connecting, and an execute-authorized copy of it allows only the manifest bound to its recorded pre-state; an approved, accepted copy evaluates for the manifest built from it,
 *     and refuses with execute false, another live hash, another staging reference or a wrong phrase; the CLI spends no
 *     receipt.
 * The behavior on PostgreSQL 16 is aws/tests/sql196-check-auto-payouts-pg.test.mjs; the executor path is
 * aws/tests/release-sql196-executor.test.mjs.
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
import { main } from '../../scripts/deployment-guard/sql196-check-auto-payouts-production-apply.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '../..');
const KEY = 'sql196';
const SQL196_FILE = 'aws/workflows/sql/196_check_auto_payouts.sql';
const FNS = Object.freeze(['public.aws_check_auto_payout_shares(uuid)', 'public.aws_set_check_auto_payout(uuid, boolean, uuid)',
  'public.aws_check_auto_payout(uuid)', 'public.aws_auto_payouts_claim(timestamp with time zone, integer, uuid[])',
  'public.aws_auto_payout_finish(uuid, text, text)']);
const sha = (text) => createHash('sha256').update(text).digest('hex');
/** The expected pre-state: the table, the policy and the five functions absent (derived). */
const DERIVED_PRE = releaseStateHash(KEY, {});
const COMMITTED = loadReleaseProductionPin(KEY, ROOT);
// SQL 196's recorded production pre-state (read-only inspect of 2026-12-16, SSM f445cc3a, main 88af2946): every object of
// the file absent; the derived pre-state, the same one staging read before its apply.
const PRODUCTION_PRE = '3736eaae2e22f623129e228d89d53d311106a3b282ccca133ae8a8027ae0d9f3';
// The guarded staging apply (from the same pre-state).
const STAGING_ACCEPTANCE_REF = 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/49583948109';
// The owner's words for SQL 196, quoted in the authorization.
const OWNER_WORDS = Object.freeze(['"Then apply SQL 196 to staging"', '"yes" to merging the SQL 196 staging pin PR',
  '"Then start SQL 196 in production"']);
const SQL96_PIN = loadReleaseProductionPin('sql96', ROOT);
const STAGING_REF = 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/0000000000';
const PRE = 'e'.repeat(64);
const readJson = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
const keyPaths = (o, p = '') => Object.entries(o).flatMap(([k, v]) => (v && typeof v === 'object' && !Array.isArray(v) ? keyPaths(v, `${p}${k}.`) : [`${p}${k}`]));
const neverConnect = async () => { throw new Error('should-not-connect'); };
const consumedPath = () => path.join(os.tmpdir(), `sql196-prod-consumed-${process.pid}-${Math.random().toString(16).slice(2)}.json`);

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

test('pin: the release pin shape, applied and retired (owner approved 2026-12-16 on the staging apply; applied 2026-12-16), in step with the staging pin, the one-shot, the inventory and the test lists', () => {
  const pin = COMMITTED;
  const staging = STAGING[KEY];
  const shape = new Set(keyPaths(SQL96_PIN).filter((k) => !/^(applied|production_evidence)(\.|$)/.test(k)));
  assert.deepEqual([...shape].filter((k) => !keyPaths(pin).includes(k)), [], 'lacks the engine pin shape');
  // The record-and-retire change adds applied and production_evidence on top of the engine pin shape.
  assert.deepEqual(keyPaths(pin).filter((k) => !shape.has(k) && !/^(applied|production_evidence)(\.|$)/.test(k)), []);
  assert.equal(pin.id, RELEASE_SQL_SPECS[KEY].production_pin_rel.split('/').pop().replace(/\.json$/, ''));
  assert.equal(pin.migration, KEY);
  // Owner-approved pin change of 2026-12-16: the read-only production inspect (SSM f445cc3a, main 88af2946) recorded as
  // the pre-state; the staging apply (run 49583948109, from the same pre-state) as the acceptance.
  // Then applied 2026-12-16 under the owner's own words for that run, and retired.
  assert.equal(pin.execute, false);
  assert.match(pin.authorization, /^Applied to production on 2026-12-16; execute is false again/);
  for (const words of [...OWNER_WORDS, 'approving the production inspect and this pin change, "Then start SQL 196 in production"', 'merged as #2470 (main 0ad6c8ab)', '"Merge the SQL 196 pin and apply it"']) assert.ok(pin.authorization.includes(words), words);
  assert.ok(pin.authorization.includes('(3736eaae -> 7573f804)'));
  const applied = pin.applied;
  assert.deepEqual([applied.date, applied.result, applied.inspect_ssm_command_id, applied.apply_ssm_command_id, applied.readback_ssm_command_id, applied.one_shot_run_id, applied.one_use_id, applied.one_use_id_consumed, applied.owner_approval],
    ['2026-12-16', 'applied', '7263c19b-c54d-4272-aef1-d3d47dc8acdf', '2e6354f2-b760-40ab-bbc4-cc423dfb33a2', '41d208c1-f888-481e-8dc5-dc9ad740a9f2', 'e6b2e0be-1d69-4c8b-a00f-40b394269e1c', 'sql196-prod-fd0ad755-7ac1-4529-91fe-281d79c4f017', true, 'Merge the SQL 196 pin and apply it']);
  assert.equal(applied.workstream_id, 'prod-sql196-check-auto-payouts-20261216');
  assert.equal(applied.operator, 'michaelcarletta-cmd');
  assert.equal(applied.source_commit, '0ad6c8ab7521e886b9f70afd8b4021a24641e73b');
  assert.equal(applied.source_tarball.sha256, '9aa2b271ba84a15880550826fcdcf5fb59aa902847fed18914ca2eee92ff13ab');
  assert.match(applied.source_staged_by, /^sql53-temporary-transfer\.yml run 49702077088 /);
  assert.equal(applied.migration_source_sha256, pin.source_sha256);
  // The whole output was read back from the runner (SSM 41d208c1): manifest_sha256 is recorded.
  assert.equal(applied.manifest_sha256, '328f2acb1514ff9dfdc26dfca046099939e7435b1a809d90cd5ca9bf46791359');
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
  assert.deepEqual(after.functions, FNS.map((identity) => ({ name: identity.replace(/^public\./, ''), state: 'intended' })));
  assert.deepEqual(after.function_acl.map((f) => f.acl), [['owner EXECUTE'], ['authenticated EXECUTE', 'checksops EXECUTE', 'owner EXECUTE'],
    ['authenticated EXECUTE', 'checksops EXECUTE', 'owner EXECUTE'], ['checksops EXECUTE', 'owner EXECUTE'], ['checksops EXECUTE', 'owner EXECUTE']]);
  assert.deepEqual(after.tables.map((t) => [t.name, t.state, t.rls]), [['check_auto_payouts', 'intended', true]]);
  assert.deepEqual(after.policies, [{ name: 'check_auto_payouts aws_select_check_auto_payouts', state: 'intended' }]);
  assert.deepEqual([after.columns, after.constraints, after.triggers, after.table_privileges], [[], [], [], []]);
  assert.deepEqual(applied.receipt.release_sql_inspect, after);
  // The operator's note says what was observed and names the runs; the one-shot's own note is unchanged.
  assert.match(applied.one_shot_note, /^One production-sql-one-shot run verified the source, .* and ran the post-apply inspect\.$/);
  for (const text of ['2e6354f2-b760-40ab-bbc4-cc423dfb33a2', '7263c19b-c54d-4272-aef1-d3d47dc8acdf', 'e5e40193-f0fe-4f40-9106-87350b15a73e', 'transfer run 49702077088', '41d208c1-f888-481e-8dc5-dc9ad740a9f2',
    'ececef91749bce3a6cf26e95fbe1cd68d9c381c99ab09ce2f1db4ac2b0a219d7', '65406ac948651edcc62448d68ea4a7285c36e23d22db9dbb147b808611fcc095', 'Production acceptance: not reported by the owner when this was recorded', 'no money moved']) assert.ok(applied.operator_note.includes(text), text);
  // details.applied is the run's output unchanged: its compact JSON (without the operator's additions) has the recorded hash.
  const own = Object.fromEntries(Object.entries(applied).filter(([k]) => !['source_staged_by', 'migration_source_sha256', 'migration_source_sha256_note', 'inspect_ssm_command_id', 'apply_ssm_command_id', 'readback_ssm_command_id', 'manifest_sha256', 'manifest_deleted', 'steps', 'operator_note'].includes(k)));
  assert.equal(createHash('sha256').update(JSON.stringify(own)).digest('hex'), '65406ac948651edcc62448d68ea4a7285c36e23d22db9dbb147b808611fcc095');
  for (const text of ['7263c19b-c54d-4272-aef1-d3d47dc8acdf', '2e6354f2-b760-40ab-bbc4-cc423dfb33a2', 'e6b2e0be-1d69-4c8b-a00f-40b394269e1c', '41d208c1-f888-481e-8dc5-dc9ad740a9f2']) {
    assert.ok(pin.production_evidence['2026-12-16 apply'].includes(text), text);
  }
  assert.equal(pin.expected_live_definition_sha256, PRODUCTION_PRE);
  assert.equal(PRODUCTION_PRE, DERIVED_PRE);
  // Staging's pre-state is production's: every object of the file absent in both.
  assert.equal(pin.expected_live_definition_sha256, staging.expected_live_definition_sha256);
  assert.notEqual(pin.expected_live_definition_sha256, pin.intended_replacement_sha256);
  assert.equal(pin.production_inspect.status, 'recorded');
  assert.equal(pin.production_inspect.date, '2026-12-16');
  assert.equal(pin.production_inspect.live_definition_sha256, PRODUCTION_PRE);
  assert.equal(pin.production_inspect.ssm_command_id, 'f445cc3a-59ca-497b-a544-f646311c351d');
  assert.equal(pin.production_inspect.source_commit, '88af2946a6a8ca74e005f0147d2db37a9036fd74');
  assert.equal(pin.production_inspect.read_only, true);
  assert.equal(pin.production_inspect.connected_as, 'checksops_admin');
  assert.equal(pin.production_inspect.apply_preconditions_met, false);
  assert.deepEqual(pin.production_inspect.precondition_failures, []);
  for (const text of ['3ddbf2a5e5022a2680d4f9040bc2bc019d63509eb122247eecfd810be924ad4b', 'run 49698109534',
    'already_applied false, missing_dependencies [], prerequisites_missing [], predecessors { sql97: true, sql106: true }, predecessors_applied true, successors_applied [], precondition_failures []',
    'ok true, read_only true, source_ok true, connected as checksops_admin, pin_execute false',
    'definer_writes ok for tenants, tenant_users, financial_stepup_log, check_intake_items, check_stakeholders, checkalt_deposits, check_audit_log and payment_transfers',
    'prerequisites_missing []', 'predecessors { sql97: true, sql106: true }', 'the five functions absent', 'already_applied false',
    'precondition_failures', 'definer_can_write_relations', DERIVED_PRE]) {
    assert.ok(pin.production_inspect.note.includes(text), text);
  }
  assert.match(pin.production_inspect.note, /If already_applied is true, prerequisites_missing is not \[\] or precondition_failures is not \[\], stop/);
  assert.ok(pin.production_inspect.note.includes(' Earlier: Pending: no release-engine production inspect has been run for SQL 196 yet'));
  assert.deepEqual([pin.staging_acceptance.ok, pin.staging_acceptance.reference], [true, STAGING_ACCEPTANCE_REF]);
  assert.match(pin.staging_acceptance.basis, /^Guarded staging SQL executor apply of sql196-check-auto-payouts, run 49583948109/);
  assert.match(pin.staging_acceptance.basis, /wave 88/);
  assert.match(pin.staging_acceptance.basis, /executor inspect run 49582381907/);
  assert.match(pin.staging_acceptance.basis, /read-live run 49578297310/);
  assert.ok(pin.staging_acceptance.basis.includes(`before ${staging.expected_live_definition_sha256}, after ${pin.intended_replacement_sha256} == intended`));
  assert.match(pin.staging_acceptance.basis, /Read-live run 49584705754 .* then reported already_applied true/);
  assert.match(pin.staging_acceptance.basis, /Staging's pre-state is production's/);
  assert.deepEqual(Object.keys(pin.staging_acceptance).sort(), ['basis', 'ok', 'reference']);
  assert.equal(pin.filename, SQL196_FILE);
  assert.equal(pin.source_sha256, staging.source_sha256);
  assert.equal(pin.source_sha256, sha(fs.readFileSync(path.join(ROOT, SQL196_FILE))));
  assert.equal(pin.staging_pin_commit, staging.commit);
  assert.equal(pin.intended_replacement_sha256, staging.intended_replacement_sha256);
  assert.equal(pin.intended_post_state.fingerprint, pin.intended_replacement_sha256);
  assert.ok(pin.intended_post_state.note.includes(pin.intended_replacement_sha256));
  assert.equal(pin.intended_replacement_sha256, releaseIntendedHash(KEY, fs.readFileSync(path.join(ROOT, SQL196_FILE), 'utf8')));
  assert.deepEqual(pin.function_identities, [...FNS]);
  assert.deepEqual(pin.function_identities, [...staging.function_identities]);
  assert.deepEqual(pin.predecessors, ['sql97', 'sql106']);
  assert.deepEqual(pin.predecessors, RELEASE_SQL_SPECS[KEY].predecessors);
  assert.equal(pin.authorization_phrase, 'APPLY_CHECK_AUTO_PAYOUTS');
  for (const k of ['admin_login', 'rds_identifier', 'rds_host', 'admin_secret_arn']) assert.equal(pin[k], SQL96_PIN[k], k);
  assert.equal(pin.tooling.status, 'built');
  assert.equal(pin.tooling.production_tool, RELEASE_PRODUCTION[KEY].cli);
  assert.equal(pin.tooling.production_tool, 'scripts/deployment-guard/sql196-check-auto-payouts-production-apply.mjs');
  assert.equal(pin.tooling.staging_workflow_choice, RELEASE_SQL_SPECS[KEY].choice);
  assert.equal(pin.tooling.one_shot_migration, KEY);
  assert.equal(pin.tooling.runbook, 'ops/production-sql-196-apply.md');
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
  assert.equal(tool.allowed_key, 'sql196_production_apply_allowed');
  assert.equal(tool.runs_before, undefined);
  assert.equal(tool.inspect_requires, undefined);
  assert.doesNotMatch(JSON.stringify(tool), /[0-9a-f]{64}/);
  const rows = JSON.stringify(readJson('ops/deployment-guard/bypass-inventory.json'));
  assert.match(rows, /"path":"scripts\/deployment-guard\/sql196-check-auto-payouts-production-apply\.mjs","classification":"GUARDED","capabilities":\["sql196-production-apply"\]/);
  assert.match(rows, /sql194, sql195, sql196, sql197, sql198, sql199, sql200, sql201, sql202, sql203, sql204, sql205, sql206, sql207, sql209, sql211\)/);
  const scripts = readJson('package.json').scripts;
  const workflow = fs.readFileSync(path.join(ROOT, '.github/workflows/deployment-guard.yml'), 'utf8');
  for (const name of ['aws/tests/release-sql196-executor.test.mjs', 'aws/tests/release-sql196-production-apply.test.mjs', 'aws/tests/sql196-check-auto-payouts-pg.test.mjs']) {
    assert.ok(scripts['test:deployment-guard'].includes(name), name);
    assert.ok(workflow.includes(name), name);
  }
});

test('order: predecessors SQL 97 and SQL 106, both applied and retired (one new table, five new functions); the prerequisites are the file\'s own list; no overlay plan entry; the runbook, one-shot doc and README name it', () => {
  const spec = RELEASE_SQL_SPECS[KEY];
  assert.deepEqual(spec.predecessors, ['sql97', 'sql106']);
  for (const key of spec.predecessors) {
    const applied = loadReleaseProductionPin(key, ROOT);
    assert.equal(typeof applied.applied, 'object', key);
    assert.equal(applied.execute, false, key);
  }
  for (const absent of ['supersedes', 'refuse_after', 'runs_before', 'production_only', 'production_noop', 'added_columns', 'constraints', 'indexes', 'altered_relations', 'render', 'counts', 'extra_preconditions', 'dropped_functions', 'acl_functions', 'triggers']) {
    assert.equal(spec[absent], undefined, absent);
  }
  assert.deepEqual(spec.functions.map((f) => f.identity), [...FNS]);
  assert.deepEqual(spec.functions.map((f) => f.acl), [['owner EXECUTE'], ['authenticated EXECUTE', 'checksops EXECUTE', 'owner EXECUTE'],
    ['authenticated EXECUTE', 'checksops EXECUTE', 'owner EXECUTE'], ['checksops EXECUTE', 'owner EXECUTE'], ['checksops EXECUTE', 'owner EXECUTE']]);
  assert.deepEqual(spec.tables.map((table) => table.name), ['public.check_auto_payouts']);
  assert.deepEqual(spec.policies.map((policy) => policy.name), ['aws_select_check_auto_payouts']);
  assert.deepEqual(spec.definer_writes, ['public.tenants', 'public.tenant_users', 'public.financial_stepup_log', 'public.check_intake_items',
    'public.check_stakeholders', 'public.checkalt_deposits', 'public.check_audit_log', 'public.payment_transfers']);
  // The file's own prerequisite list: every object and column it checks is in the spec, in order, and the reverse.
  const text = fs.readFileSync(path.join(ROOT, SQL196_FILE), 'utf8');
  const block = text.slice(text.indexOf('DO $sql196_prereq$'), text.indexOf('$sql196_prereq$;'));
  const objects = [...block.matchAll(/^\s+\('([^']+)', (?:pg_catalog\.to_reg|\(SELECT r\.oid)/gm)].map((m) => m[1]);
  const pairs = [...block.matchAll(/\('([a-z_]+)', '([a-z_]+)'\)/g)].map((m) => [m[1], m[2]]);
  assert.deepEqual(spec.prerequisites, [...objects, ...pairs.map(([table, column]) => `column public.${table}.${column}`)]);
  // No other release migration defines a function of this file or names its table, but SQL 197 (2026-12-17), which
  // replaces the claim only and supersedes SQL 196, and SQL 199 (2026-12-17, the wallet top-up robots), which replaces
  // the claim again and supersedes SQL 197 and SQL 196.
  for (const key of Object.keys(RELEASE_SQL_SPECS).filter((k) => k !== KEY)) {
    const other = RELEASE_SQL_SPECS[key];
    const touched = [...(other.functions || []).map((f) => f.identity), ...(other.dropped_functions || []), ...(other.acl_functions || []).map((f) => f.identity)];
    if (key === 'sql197') {
      assert.deepEqual(touched, [FNS[3]]);
      assert.deepEqual([other.predecessors, other.supersedes], [[KEY], [KEY]]);
      continue;
    }
    if (key === 'sql199') {
      assert.deepEqual(touched.filter((identity) => FNS.includes(identity)), [FNS[3]]);
      assert.deepEqual(other.supersedes, ['sql197', KEY]);
      continue;
    }
    assert.ok(!touched.some((identity) => FNS.includes(identity)), key);
    assert.doesNotMatch(JSON.stringify(other), /check_auto_payout|aws_auto_payout/, key);
  }
  assert.match(COMMITTED.order_note, /^After SQL 97 and SQL 106, both applied to production on 2026-10-21 \(2026-12-15: /);
  for (const value of ['sql196_prerequisite_missing', 'sql196_definer_cannot_read', 'sql196_unexpected_table', 'prerequisites_present', 'predecessors_applied',
    'functions_owned_by_login', 'function_acl_replaceable', 'definer_can_write_relations', 'payout.auto_arm', 'auto_payout_check_not_payable', 'auto_payout_prior_payout', 'auto_payout_in_progress',
    'no API, Lambda or SPA change is part of this pin', DERIVED_PRE]) {
    assert.ok(COMMITTED.order_note.includes(value), value);
  }
  // Nothing in the overlay plan waits on SQL 196.
  const plan = readJson('ops/deployment-guard/production-api-overlay-plan.json');
  assert.equal(plan.sql_prerequisites?.[SQL196_FILE], undefined);
  assert.doesNotMatch(JSON.stringify(plan), /196_check_auto_payouts/);
  const runbook = fs.readFileSync(path.join(ROOT, COMMITTED.tooling.runbook), 'utf8');
  for (const value of [COMMITTED.intended_replacement_sha256, COMMITTED.source_sha256, DERIVED_PRE, 'APPLY_CHECK_AUTO_PAYOUTS',
    'executor package refresh through the guarded staging executor\n   `deploy` mode']) {
    assert.ok(runbook.includes(value), value);
  }
  assert.ok(runbook.includes("**Status:** applied in staging (wave 88, 2026-12-15, apply run 49583948109); staging acceptance: the staging apply under the owner's run approval; production pin execute-authorized on production's own pre-state (read-only inspect SSM `f445cc3a-59ca-497b-a544-f646311c351d`, 2026-12-16) by the owner-approved pin change; applied to production (2026-12-16); the production pin is retired (`execute: false`)."));
  assert.match(runbook, /\*\*Production apply \(2026-12-16\)\.\*\* /);
  assert.match(runbook, /\*\*Production inspect \(2026-12-16\)\.\*\* Read-only `--inspect`/);
  const oneShot = fs.readFileSync(path.join(ROOT, 'ops/production-sql-one-shot.md'), 'utf8');
  assert.match(oneShot, /\| `sql196` \|/);
  assert.match(oneShot, /`sql194`, `sql195`, `sql196`, `sql197`, `sql198`, `sql199`, `sql200`, `sql201`, `sql202`, `sql203`, `sql204`, `sql205`, `sql206`, `sql207`, `sql209`, `sql211`\) \|/);
  assert.match(fs.readFileSync(path.join(ROOT, 'ops/deployment-guard/README.md'), 'utf8'), /sql196-check-auto-payouts-production-apply\.mjs --inspect/);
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
  const AUTHORIZED = Object.freeze({ ...COMMITTED, execute: true, authorization: 'Owner approved 2026-12-16 (test copy of the execute-authorized pin before its record-and-retire change)' });
  assert.equal((await executeReleaseProductionApply(KEY, manifest(COMMITTED), { root: ROOT, connect: neverConnect, consumedPath: consumedPath() })).ok, false);
  const committedOk = await evaluateReleaseProductionApply(KEY, manifest(AUTHORIZED), { root: ROOT, pin: AUTHORIZED });
  assert.equal(committedOk.ok, true, JSON.stringify(committedOk));
  assert.equal(committedOk.details.sql196_production_apply_allowed, true);
  assert.equal(committedOk.details.staging_acceptance, STAGING_ACCEPTANCE_REF);
  assert.equal((await evaluateReleaseProductionApply(KEY, { ...manifest(AUTHORIZED), live_definition_sha256: PRE, expected_live_definition_sha256: PRE }, { root: ROOT, pin: AUTHORIZED })).code, CODES.SQL_COLLISION);
  const onIntended = COMMITTED.intended_replacement_sha256;
  assert.equal((await evaluateReleaseProductionApply(KEY, { ...manifest(AUTHORIZED), live_definition_sha256: onIntended, expected_live_definition_sha256: onIntended }, { root: ROOT, pin: AUTHORIZED })).ok, false);

  const pin = approved();
  const allowed = await evaluateReleaseProductionApply(KEY, manifest(pin), { root: ROOT, pin });
  assert.equal(allowed.ok, true, JSON.stringify(allowed));
  assert.equal(allowed.details.sql196_production_apply_allowed, true);
  assert.equal((await precheckReleaseProductionApply(KEY, manifest(pin), { root: ROOT, pin, connect: neverConnect, consumedPath: consumedPath() })).ok, true);
  const otherLive = { ...manifest(pin), expected_live_definition_sha256: 'f'.repeat(64), live_definition_sha256: 'f'.repeat(64) };
  assert.equal((await evaluateReleaseProductionApply(KEY, otherLive, { root: ROOT, pin })).code, CODES.SQL_COLLISION);
  const otherStaging = { ...manifest(pin), staging_acceptance: { ok: true, reference: 'https://example.invalid/x' } };
  assert.equal((await evaluateReleaseProductionApply(KEY, otherStaging, { root: ROOT, pin })).code, CODES.PRODUCTION_APPROVAL_REQUIRED);
  // SQL 195's phrase does not authorize SQL 196.
  assert.equal((await precheckReleaseProductionApply(KEY, { ...manifest(pin), authorization_phrase: 'APPLY_TENANT_AUTO_DEPOSIT_OPTIN' }, { root: ROOT, pin, consumedPath: consumedPath() })).code, CODES.PRODUCTION_APPROVAL_REQUIRED);
  const off = approved({ execute: false });
  const ctx = { root: ROOT, pin: off, connect: neverConnect, consumedPath: consumedPath() };
  assert.equal((await precheckReleaseProductionApply(KEY, manifest(off), ctx)).code, CODES.GUARD_APPLY_FORBIDDEN);
  assert.equal((await executeReleaseProductionApply(KEY, manifest(off), ctx)).code, CODES.GUARD_APPLY_FORBIDDEN);
  // A tampered file hash is a reconciliation stop.
  assert.equal(readPinnedReleaseSql(KEY, ROOT, { ...COMMITTED, source_sha256: 'f'.repeat(64) }).code, CODES.SQL_COLLISION);

  // CLI: --apply with the committed pin, read from disk, and a manifest on another pre-state refuses without connecting
  // or spending a receipt; credential flags are refused.
  const file = path.join(os.tmpdir(), `sql196-cli-${process.pid}.json`);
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
