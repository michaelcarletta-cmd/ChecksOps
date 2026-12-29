/**
 * Production tool for SQL 198 (scripts/deployment-guard/sql198-standard-send-fee-production-apply.mjs on
 * lib/release-sql-production-apply.mjs and lib/release-sql-production-cli.mjs). A Standard send has its own $0.50 fee.
 * Owner 2026-12-17: "$1.00 / $0.75 / $0.50" and "Add the database change (Recommended)".
 * release-sql90-97-production-apply.test.mjs runs every release key (SQL 198 included) through the shared refusals; this
 * file covers SQL 198's own:
 *
 *   - the pin has the release pin shape; it was execute-authorized (owner-approved pin change of 2026-12-17, #2540), is
 *     applied (2026-12-17, the owner's "Apply SQL 197 and SQL 198 to production", after the production API rebuild carrying
 *     moov-send.mjs, PR #2528, was live) and retired (execute false, the apply run recorded in applied), with the
 *     recorded production pre-state (read-only inspect SSM 25c4bf44; SQL 120's three send fee functions, the two columns
 *     absent, the same as staging's) and the staging apply (run 50095621430) as its acceptance; it is in step with the staging pin, the one-shot, the
 *     bypass inventory and the test lists;
 *   - predecessor and supersedes SQL 120 (its three send fee functions replaced in place, two invoice columns); the
 *     prerequisites are the file's own list; no overlay plan entry; the order (the API that writes 'next_day' first) is
 *     stated; the runbook, one-shot doc and README name it;
 *   - the pending (pre-authorization) pin refuses before connecting; the committed (retired) pin refuses before
 *     connecting, and an execute-authorized copy of it allows only the manifest bound to its recorded pre-state; an approved, accepted copy evaluates for the manifest built from it,
 *     and refuses with execute false, another live hash, another staging reference or a wrong phrase; the CLI spends no
 *     receipt.
 * The behavior on PostgreSQL 16 is aws/tests/sql198-standard-send-fee-pg.test.mjs; the executor path is
 * aws/tests/release-sql198-executor.test.mjs.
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
import { RELEASE_SQL_SPECS, releaseIntendedHash, releaseIntendedState, releaseStateHash } from '../../scripts/deployment-guard/lib/release-sql-state.mjs';
import {
  RELEASE_PRODUCTION,
  evaluateReleaseProductionApply,
  executeReleaseProductionApply,
  loadReleaseProductionPin,
  precheckReleaseProductionApply,
  readPinnedReleaseSql,
} from '../../scripts/deployment-guard/lib/release-sql-production-apply.mjs';
import { main } from '../../scripts/deployment-guard/sql198-standard-send-fee-production-apply.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '../..');
const KEY = 'sql198';
const SQL198_FILE = 'aws/workflows/sql/198_standard_send_fee.sql';
const FNS = Object.freeze(['public.aws_send_speed_fee_type(text)', 'public.aws_send_speed_fee_cents(uuid, text)', 'public.aws_record_send_speed_fee()']);
const sha = (text) => createHash('sha256').update(text).digest('hex');
/** The expected pre-state: SQL 120's three send fee functions as SQL 120's bytes render them, the columns absent (derived). */
const SQL120_STATE = releaseIntendedState('sql120', fs.readFileSync(path.join(ROOT, 'aws/workflows/sql/120_usage_events_at_approval_and_send.sql'), 'utf8'));
const DERIVED_PRE = releaseStateHash(KEY, { functions: Object.fromEntries(FNS.map((fn) => [fn, SQL120_STATE.functions[fn]])) });
const COMMITTED = loadReleaseProductionPin(KEY, ROOT);
// SQL 198's recorded production pre-state (read-only inspect of 2026-12-17, SSM 25c4bf44, main 5b368c4c): SQL 120's three
// send fee functions in place, the two columns absent; the derived pre-state, the same one staging read before its apply.
const PRODUCTION_PRE = '98be0dcc5c329964c575887f46071744c578514e45b8a3991d580ea48b3334ae';
// The guarded staging apply (from the same pre-state).
const STAGING_ACCEPTANCE_REF = 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/50095621430';
// The owner's words for SQL 198, quoted in the authorization.
const OWNER_WORDS = Object.freeze(['"Merge both when green and deploy to staging"', '"Yes" to merging SQL 198\'s PR #2525 when green',
  '"Start the production steps"']);
const SQL96_PIN = loadReleaseProductionPin('sql96', ROOT);
const STAGING_REF = 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/0000000000';
const PRE = 'e'.repeat(64);
const readJson = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
const keyPaths = (o, p = '') => Object.entries(o).flatMap(([k, v]) => (v && typeof v === 'object' && !Array.isArray(v) ? keyPaths(v, `${p}${k}.`) : [`${p}${k}`]));
const neverConnect = async () => { throw new Error('should-not-connect'); };
const consumedPath = () => path.join(os.tmpdir(), `sql198-prod-consumed-${process.pid}-${Math.random().toString(16).slice(2)}.json`);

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
    build_timestamp: '2026-12-17T00:00:00.000Z',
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

test('pin: the release pin shape, applied and retired (owner approved 2026-12-17 on the staging apply; applied 2026-12-17), in step with the staging pin, the one-shot, the inventory and the test lists', () => {
  const pin = COMMITTED;
  const staging = STAGING[KEY];
  const shape = new Set(keyPaths(SQL96_PIN).filter((k) => !/^(applied|production_evidence)(\.|$)/.test(k)));
  assert.deepEqual([...shape].filter((k) => !keyPaths(pin).includes(k)), [], 'lacks the engine pin shape');
  // The record-and-retire change adds applied and production_evidence on top of the engine pin shape.
  assert.deepEqual(keyPaths(pin).filter((k) => !shape.has(k) && !/^(applied|production_evidence)(\.|$)/.test(k)), []);
  assert.equal(pin.id, RELEASE_SQL_SPECS[KEY].production_pin_rel.split('/').pop().replace(/\.json$/, ''));
  assert.equal(pin.migration, KEY);
  // Owner-approved pin change of 2026-12-17: the read-only production inspect (SSM 25c4bf44, main 5b368c4c) recorded as
  // the pre-state; the staging apply (run 50095621430, from the same pre-state) as the acceptance.
  // Then applied 2026-12-17 under the owner's own words for that run, and retired.
  assert.equal(pin.execute, false);
  assert.match(pin.authorization, /^Applied to production on 2026-12-17; execute is false again/);
  for (const words of [...OWNER_WORDS, 'approving the production inspect and this pin change, "Start the production steps"', 'merged as #2540 (main 54d5b71d)', '"Apply SQL 197 and SQL 198 to production"', '785e4957-9cf8-49b5-9e6e-80a1b4971d6e']) assert.ok(pin.authorization.includes(words), words);
  assert.ok(pin.authorization.includes('(98be0dcc -> 69b1d4c0)'));
  // The order was kept: the apply ran after the production API rebuild carrying moov-send.mjs was live.
  assert.match(pin.authorization, /after the production API rebuild carrying moov-send\.mjs \(PR #2528\) was live in production \(production rebuild apply run 50125628887, VERIFIED at 18:24:59Z\)/);
  const applied = pin.applied;
  assert.deepEqual([applied.date, applied.result, applied.inspect_ssm_command_id, applied.apply_ssm_command_id, applied.first_attempt_ssm_command_id, applied.one_shot_run_id, applied.one_use_id, applied.one_use_id_consumed, applied.owner_approval],
    ['2026-12-17', 'applied', 'e5c9bb8e-56b3-408d-b607-a8d4835cf50f', 'f51504b5-fc59-47f8-aedb-1d94a811c8a0', 'e5c9bb8e-56b3-408d-b607-a8d4835cf50f', 'a388ebfc-7d2e-4a26-a8f8-4ef7e201d603', 'sql198-prod-ec41f767-3f0c-49cf-b1ac-82ace0343194', true, 'Apply SQL 197 and SQL 198 to production']);
  assert.equal(applied.workstream_id, 'prod-sql198-standard-send-fee-20261217');
  assert.equal(applied.operator, 'michaelcarletta-cmd');
  assert.equal(applied.source_commit, '54d5b71dd45943686fe8731644f369bfd1034a47');
  assert.equal(applied.source_tarball.sha256, 'def961fcafd815f2a6e6a18878911fd17675a167520b3d82af07836c1cd70b89');
  assert.match(applied.source_staged_by, /^sql53-temporary-transfer\.yml run 50127587586 /);
  assert.equal(applied.migration_source_sha256, pin.source_sha256);
  // The whole output came back gzip+base64 in the command's stdout (SSM f51504b5): manifest_sha256 is recorded.
  assert.equal(applied.manifest_sha256, '968665f7c6717e3dab9f67a8f6ebba57c1423754f3e25dd0ba4baead90f4bf79');
  assert.equal(applied.manifest_deleted, true);
  assert.deepEqual(applied.steps, ['pin', 'source', 'inspect', 'contracts', 'manifest', 'source-recheck-before-preflight', 'preflight', 'evaluate', 'source-recheck-before-apply', 'apply', 'post-apply-inspect']);
  assert.deepEqual(Object.keys(applied.contract_results), ['claim-ledger', 'tenant-isolation', 'financial-write-protections']);
  for (const c of Object.values(applied.contract_results)) assert.equal(c.ok, true);
  assert.equal(applied.pre_apply_inspect.live_definition_sha256, PRODUCTION_PRE);
  assert.equal(applied.pre_apply_inspect.live_matches_expected, true);
  assert.deepEqual(applied.pre_apply_inspect.precondition_failures, []);
  assert.deepEqual(applied.pre_apply_inspect.predecessors, { sql120: true });
  assert.equal(applied.receipt.before_hash, pin.expected_live_definition_sha256);
  assert.equal(applied.receipt.after_hash, pin.intended_replacement_sha256);
  assert.equal(applied.receipt.result, 'applied');
  assert.equal(applied.receipt.staging_acceptance, pin.staging_acceptance.reference);
  assert.equal(applied.receipt.unrelated_catalog_sha256, 'a3092f47c8a64feca1c459b5160350b662112f5938961abd8591280021702cd4');
  assert.equal(applied.post_apply_inspect.already_applied, true);
  assert.equal(applied.post_apply_inspect.live_definition_sha256, pin.intended_replacement_sha256);
  assert.deepEqual(applied.post_apply_inspect.precondition_failures, []);
  const after = applied.post_apply_inspect.release_sql_inspect;
  assert.deepEqual(after.functions, FNS.map((identity) => ({ name: identity.replace(/^public\./, ''), state: 'intended' })));
  assert.deepEqual(after.function_acl.map((f) => f.acl), FNS.map(() => ['owner EXECUTE']));
  assert.deepEqual(after.columns, [{ name: 'tenant_maintenance_payments.standard_count', state: 'intended' }, { name: 'tenant_maintenance_payments.standard_usage_cents', state: 'intended' }]);
  assert.deepEqual([after.tables, after.policies, after.constraints, after.triggers, after.table_privileges], [[], [], [], [], []]);
  assert.deepEqual(applied.receipt.release_sql_inspect, after);
  // The operator's note says what was observed and names the runs (the first attempt included); the one-shot's own note is unchanged.
  assert.match(applied.one_shot_note, /^One production-sql-one-shot run verified the source, .* and ran the post-apply inspect\.$/);
  for (const text of ['f51504b5-fc59-47f8-aedb-1d94a811c8a0', 'e5c9bb8e-56b3-408d-b607-a8d4835cf50f', '785e4957-9cf8-49b5-9e6e-80a1b4971d6e', 'LEASE_HELD', 'transfer run 50127587586',
    'production rebuild apply run 50125628887', '4df981d50fd78bdbf9d680d6ea42b233f608b42218e74e663485e11cf628645f', 'b1adad4c3310ba37f320ebac58a0144bc02e973bb17e5d33c8061ed843a804d9',
    'Production acceptance: not reported by the owner when this was recorded']) assert.ok(applied.operator_note.includes(text), text);
  // details.applied is the run's output unchanged: its compact JSON (without the operator's additions) has the recorded hash.
  const own = Object.fromEntries(Object.entries(applied).filter(([k]) => !['source_staged_by', 'migration_source_sha256', 'migration_source_sha256_note', 'inspect_ssm_command_id', 'apply_ssm_command_id', 'first_attempt_ssm_command_id', 'manifest_sha256', 'manifest_deleted', 'steps', 'operator_note'].includes(k)));
  assert.equal(createHash('sha256').update(JSON.stringify(own)).digest('hex'), 'b1adad4c3310ba37f320ebac58a0144bc02e973bb17e5d33c8061ed843a804d9');
  for (const text of ['e5c9bb8e-56b3-408d-b607-a8d4835cf50f', 'f51504b5-fc59-47f8-aedb-1d94a811c8a0', 'a388ebfc-7d2e-4a26-a8f8-4ef7e201d603', '785e4957-9cf8-49b5-9e6e-80a1b4971d6e']) {
    assert.ok(pin.production_evidence['2026-12-17 apply'].includes(text), text);
  }
  assert.match(pin.production_inspect.note, /waits until the API that writes 'next_day' for a Next Day send \(moov-send\.mjs, PR #2528\) is live in production/);
  assert.equal(pin.expected_live_definition_sha256, PRODUCTION_PRE);
  assert.equal(PRODUCTION_PRE, DERIVED_PRE);
  // Staging's pre-state is production's: SQL 120's three send fee functions, the two columns absent, in both.
  assert.equal(pin.expected_live_definition_sha256, staging.expected_live_definition_sha256);
  assert.notEqual(pin.expected_live_definition_sha256, pin.intended_replacement_sha256);
  assert.equal(pin.production_inspect.status, 'recorded');
  assert.equal(pin.production_inspect.date, '2026-12-17');
  assert.equal(pin.production_inspect.live_definition_sha256, PRODUCTION_PRE);
  assert.equal(pin.production_inspect.ssm_command_id, '25c4bf44-13bb-469d-a0b6-1aa785986c19');
  assert.equal(pin.production_inspect.source_commit, '5b368c4c2edf075e9b6b16c4da542bdddfb788ab');
  assert.equal(pin.production_inspect.read_only, true);
  assert.equal(pin.production_inspect.connected_as, 'checksops_admin');
  assert.equal(pin.production_inspect.apply_preconditions_met, false);
  assert.deepEqual(pin.production_inspect.precondition_failures, []);
  for (const text of ['e30e9aa127057fcbb477c6bfde4b81a87f0ba5d44d428671f298469e183cf889', 'run 50107908599',
    'already_applied false, missing_dependencies [], prerequisites_missing [], predecessors { sql120: true }, predecessors_applied true, successors_applied [], precondition_failures [], counts { event_type_checks: 0 }',
    'ok true, read_only true, source_ok true, connected as checksops_admin, pin_execute false',
    'definer_writes ok for tenants and check_billing_events',
    'prerequisites_missing []', 'predecessors { sql120: true }', 'the two columns absent', 'counts.event_type_checks 0',
    'already_applied false', 'precondition_failures', 'definer_can_write_relations', DERIVED_PRE]) {
    assert.ok(pin.production_inspect.note.includes(text), text);
  }
  assert.match(pin.production_inspect.note, /If already_applied is true, prerequisites_missing is not \[\] or precondition_failures is not \[\], stop/);
  assert.ok(pin.production_inspect.note.includes(' Earlier: Pending: no release-engine production inspect has been run for SQL 198 yet'));
  assert.deepEqual([pin.staging_acceptance.ok, pin.staging_acceptance.reference], [true, STAGING_ACCEPTANCE_REF]);
  assert.match(pin.staging_acceptance.basis, /^Guarded staging SQL executor apply of sql198-standard-send-fee, run 50095621430/);
  assert.match(pin.staging_acceptance.basis, /wave 90/);
  assert.match(pin.staging_acceptance.basis, /executor inspect run 50093554047/);
  assert.match(pin.staging_acceptance.basis, /read-live run 50088234150/);
  assert.ok(pin.staging_acceptance.basis.includes(`before ${staging.expected_live_definition_sha256}, after ${pin.intended_replacement_sha256} == intended`));
  assert.match(pin.staging_acceptance.basis, /Read-live run 50096211104 .* then reported already_applied true/);
  assert.match(pin.staging_acceptance.basis, /Staging's pre-state is production's/);
  assert.deepEqual(Object.keys(pin.staging_acceptance).sort(), ['basis', 'ok', 'reference']);
  assert.equal(pin.filename, SQL198_FILE);
  assert.equal(pin.source_sha256, staging.source_sha256);
  assert.equal(pin.source_sha256, sha(fs.readFileSync(path.join(ROOT, SQL198_FILE))));
  assert.equal(pin.staging_pin_commit, staging.commit);
  assert.equal(pin.intended_replacement_sha256, staging.intended_replacement_sha256);
  assert.equal(pin.intended_post_state.fingerprint, pin.intended_replacement_sha256);
  assert.ok(pin.intended_post_state.note.includes(pin.intended_replacement_sha256));
  assert.equal(pin.intended_replacement_sha256, releaseIntendedHash(KEY, fs.readFileSync(path.join(ROOT, SQL198_FILE), 'utf8')));
  assert.deepEqual(pin.function_identities, [...FNS]);
  assert.deepEqual(pin.function_identities, [...staging.function_identities]);
  assert.deepEqual(pin.predecessors, ['sql120']);
  assert.deepEqual(pin.predecessors, RELEASE_SQL_SPECS[KEY].predecessors);
  assert.equal(pin.authorization_phrase, 'APPLY_STANDARD_SEND_FEE');
  for (const k of ['admin_login', 'rds_identifier', 'rds_host', 'admin_secret_arn']) assert.equal(pin[k], SQL96_PIN[k], k);
  assert.equal(pin.tooling.status, 'built');
  assert.equal(pin.tooling.production_tool, RELEASE_PRODUCTION[KEY].cli);
  assert.equal(pin.tooling.production_tool, 'scripts/deployment-guard/sql198-standard-send-fee-production-apply.mjs');
  assert.equal(pin.tooling.staging_workflow_choice, RELEASE_SQL_SPECS[KEY].choice);
  assert.equal(pin.tooling.one_shot_migration, KEY);
  assert.equal(pin.tooling.runbook, 'ops/production-sql-198-apply.md');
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
  assert.equal(tool.allowed_key, 'sql198_production_apply_allowed');
  assert.equal(tool.runs_before, undefined);
  assert.equal(tool.inspect_requires, undefined);
  assert.doesNotMatch(JSON.stringify(tool), /[0-9a-f]{64}/);
  const rows = JSON.stringify(readJson('ops/deployment-guard/bypass-inventory.json'));
  assert.match(rows, /"path":"scripts\/deployment-guard\/sql198-standard-send-fee-production-apply\.mjs","classification":"GUARDED","capabilities":\["sql198-production-apply"\]/);
  assert.match(rows, /sql196, sql197, sql198, sql199, sql200, sql201, sql202, sql203, sql204, sql205, sql206, sql207, sql209, sql211\)/);
  const scripts = readJson('package.json').scripts;
  const workflow = fs.readFileSync(path.join(ROOT, '.github/workflows/deployment-guard.yml'), 'utf8');
  for (const name of ['aws/tests/release-sql198-executor.test.mjs', 'aws/tests/release-sql198-production-apply.test.mjs', 'aws/tests/sql198-standard-send-fee-pg.test.mjs']) {
    assert.ok(scripts['test:deployment-guard'].includes(name), name);
    assert.ok(workflow.includes(name), name);
  }
});

test('order: predecessor and supersedes SQL 120, applied and retired (its three send fee functions replaced in place, two invoice columns); the prerequisites are the file\'s own list; the API goes first; no overlay plan entry; the runbook, one-shot doc and README name it', () => {
  const spec = RELEASE_SQL_SPECS[KEY];
  assert.deepEqual(spec.predecessors, ['sql120']);
  assert.deepEqual(spec.supersedes, ['sql120']);
  const sql120 = loadReleaseProductionPin('sql120', ROOT);
  assert.equal(typeof sql120.applied, 'object');
  assert.equal(sql120.execute, false);
  for (const absent of ['refuse_after', 'runs_before', 'production_only', 'production_noop', 'constraints', 'indexes', 'render', 'dropped_functions', 'acl_functions', 'triggers', 'tables', 'policies']) {
    assert.equal(spec[absent], undefined, absent);
  }
  assert.deepEqual(spec.functions.map((f) => f.identity), [...FNS]);
  assert.deepEqual(spec.functions.map((f) => f.acl), FNS.map(() => ['owner EXECUTE']));
  assert.deepEqual(spec.added_columns.map((c) => `${c.table}.${c.column}`), ['public.tenant_maintenance_payments.standard_count', 'public.tenant_maintenance_payments.standard_usage_cents']);
  assert.deepEqual(spec.definer_writes, ['public.tenants', 'public.check_billing_events']);
  assert.deepEqual(spec.altered_relations, ['public.check_billing_events', 'public.tenant_maintenance_payments']);
  assert.deepEqual(spec.extra_preconditions, ['no_event_type_check']);
  // The file's own prerequisite list: every table, column and function it checks is in the spec.
  const text = fs.readFileSync(path.join(ROOT, SQL198_FILE), 'utf8');
  const block = text.slice(text.indexOf('DO $sql198_prerequisites$'), text.indexOf('$sql198_prerequisites$;'));
  const pairs = [...block.matchAll(/\('([a-z_]+)', '([a-z_]+)'\)/g)].map((m) => [m[1], m[2]]);
  const fns = [...block.matchAll(/to_regprocedure\('([^']+)'\)/g)].map((m) => m[1]);
  assert.deepEqual(fns, ['public.aws_send_speed_fee_type(text)', 'public.aws_send_speed_fee_cents(uuid, text)', 'public.aws_record_send_speed_fee()']);
  const expected = [...new Set(pairs.map(([table]) => `public.${table}`))];
  for (const name of [...expected, ...fns, ...pairs.map(([table, column]) => `column public.${table}.${column}`)]) assert.ok(spec.prerequisites.includes(name), name);
  // No other release migration but SQL 120 defines a function of this file or names its columns.
  for (const key of Object.keys(RELEASE_SQL_SPECS).filter((k) => k !== KEY)) {
    const other = RELEASE_SQL_SPECS[key];
    const touched = [...(other.functions || []).map((f) => f.identity), ...(other.dropped_functions || []), ...(other.acl_functions || []).map((f) => f.identity)];
    assert.ok(key === 'sql120' || !touched.some((identity) => FNS.includes(identity)), key);
    assert.doesNotMatch(JSON.stringify(other), /standard_count|standard_usage_cents|moov_standard/, key);
  }
  assert.match(COMMITTED.order_note, /^Predecessor and supersedes SQL 120 \(owner 2026-12-17: /);
  for (const value of ['sql198_prerequisite_missing', 'sql198_event_type_check_unrecognized', 'predecessors_applied',
    'altered_relations_owned_by_login', 'definer_can_write_relations', 'no_event_type_check', "'standard' / 'moov_standard' -> moov_standard",
    "must be live in production BEFORE this apply", 'which this file would bill at $0.50', DERIVED_PRE, STAGING[KEY].superseded_intended_sha256.sql120]) {
    assert.ok(COMMITTED.order_note.includes(value), value);
  }
  // Nothing in the overlay plan waits on SQL 198.
  const plan = readJson('ops/deployment-guard/production-api-overlay-plan.json');
  assert.equal(plan.sql_prerequisites?.[SQL198_FILE], undefined);
  assert.doesNotMatch(JSON.stringify(plan), /198_standard_send_fee/);
  const runbook = fs.readFileSync(path.join(ROOT, COMMITTED.tooling.runbook), 'utf8');
  for (const value of [COMMITTED.intended_replacement_sha256, COMMITTED.source_sha256, DERIVED_PRE, 'APPLY_STANDARD_SEND_FEE',
    'executor package refresh through the guarded staging executor\n   `deploy` mode', '**Order (both environments).**']) {
    assert.ok(runbook.includes(value), value);
  }
  assert.ok(runbook.includes("**Status:** applied in staging (wave 90, 2026-12-17, apply run 50095621430); staging acceptance: the staging apply under the owner's run approval; production pin execute-authorized on production's own pre-state (read-only inspect SSM `25c4bf44-13bb-469d-a0b6-1aa785986c19`, 2026-12-17) by the owner-approved pin change; applied to production (2026-12-17), after the production API rebuild carrying moov-send.mjs (PR #2528, Next Day legs write `'next_day'`) was live there (step 0); the production pin is retired (`execute: false`)."));
  assert.match(runbook, /\*\*Production apply \(2026-12-17\)\.\*\* Step 0 first: /);
  assert.match(runbook, /\*\*Production inspect \(2026-12-17\)\.\*\* Read-only `--inspect`/);
  assert.match(runbook, /Not before step 0 is done in production \(the production API rebuild carrying moov-send\.mjs, PR #2528\)\./);
  const oneShot = fs.readFileSync(path.join(ROOT, 'ops/production-sql-one-shot.md'), 'utf8');
  assert.match(oneShot, /\| `sql198` \|/);
  assert.match(oneShot, /`sql196`, `sql197`, `sql198`, `sql199`, `sql200`, `sql201`, `sql202`, `sql203`, `sql204`, `sql205`, `sql206`, `sql207`, `sql209`, `sql211`\) \|/);
  assert.match(fs.readFileSync(path.join(ROOT, 'ops/deployment-guard/README.md'), 'utf8'), /sql198-standard-send-fee-production-apply\.mjs --inspect/);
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
  const AUTHORIZED = Object.freeze({ ...COMMITTED, execute: true, authorization: 'Owner approved 2026-12-17 (test copy of the execute-authorized pin before its record-and-retire change)' });
  assert.equal((await executeReleaseProductionApply(KEY, manifest(COMMITTED), { root: ROOT, connect: neverConnect, consumedPath: consumedPath() })).ok, false);
  const committedOk = await evaluateReleaseProductionApply(KEY, manifest(AUTHORIZED), { root: ROOT, pin: AUTHORIZED });
  assert.equal(committedOk.ok, true, JSON.stringify(committedOk));
  assert.equal(committedOk.details.sql198_production_apply_allowed, true);
  assert.equal(committedOk.details.staging_acceptance, STAGING_ACCEPTANCE_REF);
  assert.equal((await evaluateReleaseProductionApply(KEY, { ...manifest(AUTHORIZED), live_definition_sha256: PRE, expected_live_definition_sha256: PRE }, { root: ROOT, pin: AUTHORIZED })).code, CODES.SQL_COLLISION);
  const onIntended = COMMITTED.intended_replacement_sha256;
  assert.equal((await evaluateReleaseProductionApply(KEY, { ...manifest(AUTHORIZED), live_definition_sha256: onIntended, expected_live_definition_sha256: onIntended }, { root: ROOT, pin: AUTHORIZED })).ok, false);

  const pin = approved();
  const allowed = await evaluateReleaseProductionApply(KEY, manifest(pin), { root: ROOT, pin });
  assert.equal(allowed.ok, true, JSON.stringify(allowed));
  assert.equal(allowed.details.sql198_production_apply_allowed, true);
  assert.equal((await precheckReleaseProductionApply(KEY, manifest(pin), { root: ROOT, pin, connect: neverConnect, consumedPath: consumedPath() })).ok, true);
  const otherLive = { ...manifest(pin), expected_live_definition_sha256: 'f'.repeat(64), live_definition_sha256: 'f'.repeat(64) };
  assert.equal((await evaluateReleaseProductionApply(KEY, otherLive, { root: ROOT, pin })).code, CODES.SQL_COLLISION);
  const otherStaging = { ...manifest(pin), staging_acceptance: { ok: true, reference: 'https://example.invalid/x' } };
  assert.equal((await evaluateReleaseProductionApply(KEY, otherStaging, { root: ROOT, pin })).code, CODES.PRODUCTION_APPROVAL_REQUIRED);
  // SQL 196's phrase does not authorize SQL 198.
  assert.equal((await precheckReleaseProductionApply(KEY, { ...manifest(pin), authorization_phrase: 'APPLY_CHECK_AUTO_PAYOUTS' }, { root: ROOT, pin, consumedPath: consumedPath() })).code, CODES.PRODUCTION_APPROVAL_REQUIRED);
  const off = approved({ execute: false });
  const ctx = { root: ROOT, pin: off, connect: neverConnect, consumedPath: consumedPath() };
  assert.equal((await precheckReleaseProductionApply(KEY, manifest(off), ctx)).code, CODES.GUARD_APPLY_FORBIDDEN);
  assert.equal((await executeReleaseProductionApply(KEY, manifest(off), ctx)).code, CODES.GUARD_APPLY_FORBIDDEN);
  // A tampered file hash is a reconciliation stop.
  assert.equal(readPinnedReleaseSql(KEY, ROOT, { ...COMMITTED, source_sha256: 'f'.repeat(64) }).code, CODES.SQL_COLLISION);

  // CLI: --apply with the committed pin, read from disk, and a manifest on another pre-state refuses without connecting
  // or spending a receipt; credential flags are refused.
  const file = path.join(os.tmpdir(), `sql198-cli-${process.pid}.json`);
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
