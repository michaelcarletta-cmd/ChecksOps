/**
 * Production tool for SQL 179 (scripts/deployment-guard/sql179-checkalt-tenant-business-unit-production-apply.mjs on
 * lib/release-sql-production-apply.mjs and lib/release-sql-production-cli.mjs). A Check Alt business unit on each
 * tenant's Check Alt account, set only by the platform owner. Owner 2026-12-04: "Under each individual tenant go to
 * integrations and add areas for FI Key, busUnitID, busUnitName."
 * release-sql90-97-production-apply.test.mjs runs every release key (SQL 179 included) through the shared refusals; this
 * file covers SQL 179's own:
 *
 *   - the pin has the release pin shape; it was execute-authorized (owner-approved pin change of 2026-12-04, #2196), is
 *     applied (2026-12-04, "SET_CHECKALT_BUSINESS_UNIT") and retired (execute false, the apply run recorded in applied),
 *     with the
 *     recorded production pre-state (read-only inspect SSM d2052322; the derived pre-state) and the staging apply from
 *     the same pre-state (run 47427754483) as its acceptance; it is in step with the staging pin, the one-shot, the
 *     bypass inventory and the test lists;
 *   - no predecessor, supersedes nothing; two columns and two CHECKs on checkalt_tenant_accounts and the platform owner's
 *     setter; no overlay plan entry; the runbook, one-shot doc and README name it;
 *   - the pending (pre-authorization) pin refuses before connecting; the committed pin allows only the manifest bound
 *     to its recorded pre-state; an approved, accepted copy evaluates for the manifest built from it,
 *     and refuses with execute false, another live hash, another staging reference or a wrong phrase; the CLI spends no
 *     receipt.
 * The behavior on PostgreSQL 16 is aws/tests/sql179-checkalt-tenant-business-unit-pg.test.mjs; the executor path is
 * aws/tests/release-sql179-executor.test.mjs.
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
import { main } from '../../scripts/deployment-guard/sql179-checkalt-tenant-business-unit-production-apply.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '../..');
const KEY = 'sql179';
const SQL179_FILE = 'aws/workflows/sql/179_checkalt_tenant_business_unit.sql';
const TABLE = 'public.checkalt_tenant_accounts';
const FN = 'public.aws_platform_owner_set_checkalt_business_unit(uuid, jsonb)';
const FN_NAME = 'aws_platform_owner_set_checkalt_business_unit';
/** The expected pre-state: the function, both columns and both CHECKs absent. */
const DERIVED_PRE = releaseStateHash(KEY, {});
const COMMITTED = loadReleaseProductionPin(KEY, ROOT);
const SQL96_PIN = loadReleaseProductionPin('sql96', ROOT);
const STAGING_REF = 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/0000000000';
const PRE = 'e'.repeat(64);
// SQL 179's recorded production pre-state (read-only inspect of 2026-12-04, SSM d2052322, main ffead1199): the setter, both
// columns and both CHECKs absent, the derived pre-state.
const PRODUCTION_PRE = 'fafb5cb112977b74c027ef33d33a97f36720c1d16b7892054fd8c40d5569f0dc';
// The guarded staging apply from the same pre-state.
const STAGING_ACCEPTANCE_REF = 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/47427754483';
// The owner's words for SQL 179, quoted in the authorization.
const OWNER_WORDS = Object.freeze(['"run the SQL 179 staging read-live"', '"yes, refresh the staging executor too"', '"open the SQL 179 staging pin PR"',
  '"run the SQL 179 staging apply"', '"run the SQL 179 production inspect"', '"the SQL 179 production pin PR"']);
const readJson = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
const keyPaths = (o, p = '') => Object.entries(o).flatMap(([k, v]) => (v && typeof v === 'object' && !Array.isArray(v) ? keyPaths(v, `${p}${k}.`) : [`${p}${k}`]));
const neverConnect = async () => { throw new Error('should-not-connect'); };
const consumedPath = () => path.join(os.tmpdir(), `sql179-prod-consumed-${process.pid}-${Math.random().toString(16).slice(2)}.json`);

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
    build_timestamp: '2026-12-01T00:00:00.000Z',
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

test('pin: the release pin shape, applied and retired (owner approved 2026-12-04 on the staging apply; applied 2026-12-04), in step with the staging pin, the one-shot, the inventory and the test lists', () => {
  const pin = COMMITTED;
  const staging = STAGING[KEY];
  const shape = new Set(keyPaths(SQL96_PIN).filter((k) => !/^(applied|production_evidence)(\.|$)/.test(k)));
  assert.deepEqual([...shape].filter((k) => !keyPaths(pin).includes(k)), [], 'lacks the engine pin shape');
  // The record-and-retire change adds applied and production_evidence on top of the engine pin shape.
  assert.deepEqual(keyPaths(pin).filter((k) => !shape.has(k) && !/^(applied|production_evidence)(\.|$)/.test(k)), []);
  assert.equal(pin.id, RELEASE_SQL_SPECS[KEY].production_pin_rel.split('/').pop().replace(/\.json$/, ''));
  assert.equal(pin.migration, KEY);
  // Owner-approved pin change of 2026-12-04: the read-only production inspect (SSM d2052322, main ffead1199) recorded as
  // the pre-state; the staging apply (run 47427754483, from the same pre-state) as the acceptance.
  // Then applied 2026-12-04 under the owner's own words for that run, and retired.
  assert.equal(pin.execute, false);
  assert.match(pin.authorization, /^Applied to production on 2026-12-04; execute is false again/);
  for (const words of [...OWNER_WORDS, '"Merge 2196"', '"SET_CHECKALT_BUSINESS_UNIT"']) assert.ok(pin.authorization.includes(words), words);
  assert.ok(pin.authorization.includes('#2196'));
  const applied = pin.applied;
  assert.deepEqual([applied.date, applied.result, applied.apply_ssm_command_id, applied.inspect_ssm_command_id, applied.post_apply_inspect_ssm_command_id, applied.one_shot_run_id, applied.one_use_id, applied.one_use_id_consumed, applied.owner_approval],
    ['2026-12-04', 'applied', 'a58f40d0-bd6a-4929-8e27-2164a3006c59', 'b4e7ece6-a96f-4edb-95c8-bbbdf4e0b8d8', 'f562f71f-9b23-43af-9c62-4dec785c8871', 'de2ffb60-e2dd-4bb8-9647-0ee254cde442', 'sql179-prod-bf0a44eb-4ea9-4b11-b352-c2204cb3f587', true, 'SET_CHECKALT_BUSINESS_UNIT']);
  assert.ok(applied.owner_approval.includes(pin.authorization_phrase));
  assert.equal(applied.workstream_id, 'prod-sql179-checkalt-tenant-business-unit-20261204');
  assert.equal(applied.source_commit, '6517fa9de66097cd00e0da44c0f547e362866ab4');
  assert.equal(applied.source_tarball.sha256, '79e2a320c0a4c8685ab01e9a80959c0897384411130e5b4e17fbaffd7854665d');
  assert.match(applied.source_staged_by, /^sql53-temporary-transfer\.yml run 47440348380 /);
  assert.equal(applied.migration_source_sha256, pin.source_sha256);
  assert.equal(applied.manifest_sha256, '0b03aa2ce867f655702da13d3a3b591f17a04c44758f15a88543850703b0879b');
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
  assert.deepEqual(after.functions, [{ name: `${FN_NAME}(uuid, jsonb)`, state: 'intended' }]);
  assert.deepEqual(after.function_acl, [{ name: `${FN_NAME}(uuid, jsonb)`, acl: ['authenticated EXECUTE', 'checksops EXECUTE', 'owner EXECUTE'] }]);
  assert.deepEqual(after.columns, [{ name: 'checkalt_tenant_accounts.bus_unit_id', state: 'intended' }, { name: 'checkalt_tenant_accounts.bus_unit_name', state: 'intended' }]);
  assert.deepEqual(after.constraints, [
    { name: 'checkalt_tenant_accounts checkalt_tenant_accounts_bus_unit_id_valid', state: 'intended' },
    { name: 'checkalt_tenant_accounts checkalt_tenant_accounts_bus_unit_name_valid', state: 'intended' },
  ]);
  assert.deepEqual([after.policies, after.tables, after.triggers, after.table_privileges], [[], [], [], []]);
  assert.deepEqual(applied.receipt.release_sql_inspect, after);
  for (const text of ['a58f40d0-bd6a-4929-8e27-2164a3006c59', 'b4e7ece6-a96f-4edb-95c8-bbbdf4e0b8d8', 'f562f71f-9b23-43af-9c62-4dec785c8871', 'transfer run 47440348380', '1a36bd2b04ef1e384738f43371dc96abe73f4de21b818d72f837f65a35ec9a98',
    '23754 bytes', '07faf962-807d-410e-874d-c88332aacf2c', 'c885896f-cc42-4ed3-8c0c-e46491429076', 'So the whole output was observed', 'details.manifest_deleted true', 'stopped at 22:57:44Z',
    'Production acceptance: not reported by the owner when this was recorded']) assert.ok(applied.one_shot_note.includes(text), text);
  for (const text of ['a58f40d0-bd6a-4929-8e27-2164a3006c59', 'de2ffb60-e2dd-4bb8-9647-0ee254cde442', 'b4e7ece6-a96f-4edb-95c8-bbbdf4e0b8d8', 'f562f71f-9b23-43af-9c62-4dec785c8871', 'read back whole in two read-only parts']) {
    assert.ok(pin.production_evidence['2026-12-04 apply'].includes(text), text);
  }
  assert.equal(pin.expected_live_definition_sha256, PRODUCTION_PRE);
  assert.equal(PRODUCTION_PRE, DERIVED_PRE);
  assert.equal(pin.expected_live_definition_sha256, staging.expected_live_definition_sha256);
  assert.equal(pin.production_inspect.status, 'recorded');
  assert.equal(pin.production_inspect.date, '2026-12-04');
  assert.equal(pin.production_inspect.live_definition_sha256, PRODUCTION_PRE);
  assert.equal(pin.production_inspect.ssm_command_id, 'd2052322-2f91-44b6-af0f-3a1d1cb294d1');
  assert.equal(pin.production_inspect.source_commit, 'ffead1199e8380389bc8f418a406fb359713f280');
  assert.equal(pin.production_inspect.read_only, true);
  assert.equal(pin.production_inspect.connected_as, 'checksops_admin');
  assert.equal(pin.production_inspect.apply_preconditions_met, false);
  assert.deepEqual(pin.production_inspect.precondition_failures, []);
  for (const text of ['85fd4ea71098ab81f0147e6e310b6502b7880e8e6cf93132562cf33a69cb6c24', 'run 47436280783',
    'prerequisites_missing [], predecessors {}, successors_applied [], precondition_failures []', 'already_applied false',
    'ok true, read_only true, source_ok true, current_user, session_user and admin_login checksops_admin, pin_execute false, predecessors_applied true',
    'checkalt_tenant_accounts_rls_enabled 1 and checkalt_tenant_accounts_tenant_id_unique 1', 'both columns and both CHECKs absent', 'owned by checksops_admin', DERIVED_PRE]) {
    assert.ok(pin.production_inspect.note.includes(text), text);
  }
  assert.match(pin.production_inspect.note, /If already_applied is true, prerequisites_missing is not \[\] or precondition_failures is not \[\], stop/);
  assert.ok(pin.production_inspect.note.includes(' Earlier: Pending: no release-engine production inspect has been run for SQL 179 yet'));
  assert.deepEqual([pin.staging_acceptance.ok, pin.staging_acceptance.reference], [true, STAGING_ACCEPTANCE_REF]);
  assert.match(pin.staging_acceptance.basis, /^Guarded staging SQL executor apply of sql179-checkalt-tenant-business-unit, run 47427754483/);
  assert.match(pin.staging_acceptance.basis, /wave 71/);
  assert.match(pin.staging_acceptance.basis, /deploy run 47427223333/);
  assert.match(pin.staging_acceptance.basis, /read-live run 47418747771/);
  assert.ok(pin.staging_acceptance.basis.includes(`before ${PRODUCTION_PRE}, after ${pin.intended_replacement_sha256} == intended`));
  assert.match(pin.staging_acceptance.basis, /Read-live run 47428402637 then reported already_applied true/);
  assert.match(pin.staging_acceptance.basis, /Production's pre-state \(production_inspect\) equals staging's/);
  assert.deepEqual(Object.keys(pin.staging_acceptance).sort(), ['basis', 'ok', 'reference']);
  assert.equal(pin.filename, SQL179_FILE);
  assert.equal(pin.source_sha256, staging.source_sha256);
  assert.equal(pin.staging_pin_commit, staging.commit);
  assert.equal(pin.intended_replacement_sha256, staging.intended_replacement_sha256);
  assert.equal(pin.intended_post_state.fingerprint, pin.intended_replacement_sha256);
  assert.equal(pin.intended_replacement_sha256, releaseIntendedHash(KEY, fs.readFileSync(path.join(ROOT, SQL179_FILE), 'utf8')));
  assert.deepEqual(pin.function_identities, [FN]);
  assert.deepEqual(pin.function_identities, [...staging.function_identities]);
  assert.deepEqual(pin.predecessors, []);
  assert.deepEqual(pin.predecessors, RELEASE_SQL_SPECS[KEY].predecessors);
  assert.equal(pin.authorization_phrase, 'SET_CHECKALT_BUSINESS_UNIT');
  for (const k of ['admin_login', 'rds_identifier', 'rds_host', 'admin_secret_arn']) assert.equal(pin[k], SQL96_PIN[k], k);
  assert.equal(pin.tooling.status, 'built');
  assert.equal(pin.tooling.production_tool, RELEASE_PRODUCTION[KEY].cli);
  assert.equal(pin.tooling.production_tool, 'scripts/deployment-guard/sql179-checkalt-tenant-business-unit-production-apply.mjs');
  assert.equal(pin.tooling.staging_workflow_choice, RELEASE_SQL_SPECS[KEY].choice);
  assert.equal(pin.tooling.one_shot_migration, KEY);
  assert.equal(pin.tooling.runbook, 'ops/production-sql-179-apply.md');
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
  assert.equal(tool.allowed_key, 'sql179_production_apply_allowed');
  assert.equal(tool.runs_before, undefined);
  assert.equal(tool.inspect_requires, undefined);
  assert.doesNotMatch(JSON.stringify(tool), /[0-9a-f]{64}/);
  const rows = JSON.stringify(readJson('ops/deployment-guard/bypass-inventory.json'));
  assert.match(rows, /"path":"scripts\/deployment-guard\/sql179-checkalt-tenant-business-unit-production-apply\.mjs","classification":"GUARDED","capabilities":\["sql179-production-apply"\]/);
  assert.match(rows, /sql176, sql177, sql178, sql179, sql180, sql181, sql182, sql183, sql184, sql185, sql186, sql187, sql188, sql189, sql190, sql191, sql192, sql193, sql194, sql195, sql196, sql197, sql198, sql199, sql200, sql201, sql202, sql203, sql204, sql205, sql206, sql207, sql209, sql211\)/);
  const scripts = readJson('package.json').scripts;
  const workflow = fs.readFileSync(path.join(ROOT, '.github/workflows/deployment-guard.yml'), 'utf8');
  for (const name of ['aws/tests/release-sql179-executor.test.mjs', 'aws/tests/release-sql179-production-apply.test.mjs', 'aws/tests/sql179-checkalt-tenant-business-unit-pg.test.mjs']) {
    assert.ok(scripts['test:deployment-guard'].includes(name), name);
    assert.ok(workflow.includes(name), name);
  }
});

test('order: no predecessor, supersedes nothing; two columns and two CHECKs on checkalt_tenant_accounts and the owner\'s setter; no overlay plan entry; the runbook, one-shot doc and README name it', () => {
  const spec = RELEASE_SQL_SPECS[KEY];
  assert.deepEqual(spec.predecessors, []);
  for (const absent of ['supersedes', 'refuse_after', 'runs_before', 'production_only', 'production_noop', 'policies', 'triggers']) assert.equal(spec[absent], undefined, absent);
  assert.deepEqual(spec.functions.map((f) => f.identity), [FN]);
  assert.deepEqual(spec.added_columns.map((c) => [c.table, c.column, c.type, c.notnull]), [[TABLE, 'bus_unit_id', 'text', false], [TABLE, 'bus_unit_name', 'text', false]]);
  assert.deepEqual(spec.constraints.map((c) => [c.table, c.name]), [[TABLE, 'checkalt_tenant_accounts_bus_unit_id_valid'], [TABLE, 'checkalt_tenant_accounts_bus_unit_name_valid']]);
  assert.deepEqual(spec.altered_relations, [TABLE]);
  assert.deepEqual(spec.definer_writes, [TABLE]);
  assert.ok(spec.prerequisites.includes('public.is_platform_owner()'));
  // No other release migration names the function, a column or a constraint of the file.
  for (const key of Object.keys(RELEASE_SQL_SPECS).filter((k) => k !== KEY)) {
    const text = JSON.stringify(RELEASE_SQL_SPECS[key]);
    for (const name of [FN_NAME, 'bus_unit_id', 'bus_unit_name']) assert.ok(!text.includes(name), `${key}: ${name}`);
  }
  assert.match(COMMITTED.order_note, /^No predecessor: the file requires public\.checkalt_tenant_accounts/);
  for (const text of ['sql179_prerequisite_missing', 'sql179_unexpected_column', 'sql179_unexpected_constraint', 'altered_relations_owned_by_login',
    'definer_can_write_relations', 'checkalt_tenant_accounts_rls_enabled', 'checkalt_tenant_accounts_tenant_id_unique', "SQL 90 fingerprints only the table's write policy",
    'No API, Lambda or SPA change is part of this pin', 'supersedes, replaces and refuses after nothing', DERIVED_PRE]) {
    assert.ok(COMMITTED.order_note.includes(text), text);
  }
  // The API step (the Check Alt business unit API plan, 2026-12-04, planning only) holds
  // providers/production/checkalt-register.mjs, and only it, on SQL 179, which the overlay plan records live
  // (verified_live true) since this pin's record change, citing the production apply recorded in applied.
  const plan = readJson('ops/deployment-guard/production-api-overlay-plan.json');
  assert.equal(plan.sql_prerequisites[SQL179_FILE].verified_live, true);
  assert.ok(plan.sql_prerequisites[SQL179_FILE].evidence.includes(COMMITTED.applied.apply_ssm_command_id));
  assert.ok(plan.sql_prerequisites[SQL179_FILE].evidence.includes(COMMITTED.applied.one_use_id));
  assert.deepEqual(Object.keys(plan.members).filter((name) => plan.members[name].sql_before === SQL179_FILE), ['providers/production/checkalt-register.mjs']);
  // (The Check Alt tenant FI key API plan, 2026-12-05, planning only, has since moved the row on from the business unit
  // bytes; it keeps the SQL 179 hold and its manifest chains back to the business unit one.)
  const registerRow = plan.members['providers/production/checkalt-register.mjs'];
  // (Applied 2026-12-07 by the guarded overlay, production run 47915867131: the row names the applied record, which chains
  // back to the tenant FI key plan.)
  // (The Check Alt require own FI key plan, 2026-12-11, planning only, has since moved it on again from the applied bytes; it
  // keeps the SQL 179 hold and its manifest chains back to the applied record.)
  // (Applied 2026-12-11 by the guarded overlay, production run 48877227973: the row names the applied record, which chains
  // back to the require-own-FI-key plan.)
  // (The Check Alt verify-own-FI-key plan, 2026-12-14, planning only, has since moved it on again from the applied bytes; it
  // keeps the SQL 179 hold and its manifest chains back to the require-own-FI-key applied record.)
  // (Applied 2026-12-14 by the guarded overlay, production run 49350596347: the row names the applied record, which chains
  // back to the verify-own-FI-key plan.)
  assert.equal(registerRow.manifest, 'aws/tests/fixtures/production-checkalt-verify-own-fi-key-applied-manifest-2026-12-14.json');
  assert.equal(registerRow.sql_before, SQL179_FILE);
  const verifyKeyPlanned = readJson(registerRow.manifest).members['providers/production/checkalt-register.mjs'].previous_manifest;
  assert.equal(verifyKeyPlanned, 'aws/tests/fixtures/production-checkalt-verify-own-fi-key-manifest-2026-12-14.json');
  const ownFiKeyAppliedRel = readJson(verifyKeyPlanned).members['providers/production/checkalt-register.mjs'].previous_manifest;
  assert.equal(ownFiKeyAppliedRel, 'aws/tests/fixtures/production-checkalt-require-own-fi-key-applied-manifest-2026-12-11.json');
  const ownFiKeyPlanned = readJson(ownFiKeyAppliedRel).members['providers/production/checkalt-register.mjs'].previous_manifest;
  assert.equal(ownFiKeyPlanned, 'aws/tests/fixtures/production-checkalt-require-own-fi-key-manifest-2026-12-11.json');
  const fiKeyApplied = readJson(ownFiKeyPlanned).members['providers/production/checkalt-register.mjs'].previous_manifest;
  assert.equal(fiKeyApplied, 'aws/tests/fixtures/production-checkalt-tenant-fi-key-api-applied-manifest-2026-12-07.json');
  const fiKeyPlanned = readJson(fiKeyApplied).members['providers/production/checkalt-register.mjs'].previous_manifest;
  assert.equal(fiKeyPlanned, 'aws/tests/fixtures/production-checkalt-tenant-fi-key-api-manifest-2026-12-05.json');
  assert.equal(readJson(fiKeyPlanned).members['providers/production/checkalt-register.mjs'].previous_manifest, 'aws/tests/fixtures/production-checkalt-business-unit-api-manifest-2026-12-04.json');
  const runbook = fs.readFileSync(path.join(ROOT, COMMITTED.tooling.runbook), 'utf8');
  for (const value of [COMMITTED.intended_replacement_sha256, COMMITTED.source_sha256, DERIVED_PRE, 'SET_CHECKALT_BUSINESS_UNIT']) {
    assert.ok(runbook.includes(value), value);
  }
  assert.match(runbook, /\*\*Status:\*\* applied in staging \(wave 71, 2026-12-04, apply run 47427754483\); staging acceptance: the staging apply under the owner's run approval \("run the SQL 179 staging apply"\); applied to production \(2026-12-04\); the production pin is retired \(`execute: false`\)\./);
  assert.match(runbook, /\*\*Production apply \(2026-12-04\)\.\*\* /);
  assert.match(runbook, /\*\*Production inspect \(2026-12-04\)\.\*\* Read-only `--inspect`/);
  const oneShot = fs.readFileSync(path.join(ROOT, 'ops/production-sql-one-shot.md'), 'utf8');
  assert.match(oneShot, /\| `sql179` \|/);
  assert.match(oneShot, /`sql177`, `sql178`, `sql179`, `sql180`, `sql181`, `sql182`, `sql183`, `sql184`, `sql185`, `sql186`, `sql187`, `sql188`, `sql189`, `sql190`, `sql191`, `sql192`, `sql193`, `sql194`, `sql195`, `sql196`, `sql197`, `sql198`, `sql199`, `sql200`, `sql201`, `sql202`, `sql203`, `sql204`, `sql205`, `sql206`, `sql207`, `sql209`, `sql211`\) \|/);
  assert.match(fs.readFileSync(path.join(ROOT, 'ops/deployment-guard/README.md'), 'utf8'), /sql179-checkalt-tenant-business-unit-production-apply\.mjs --inspect/);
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
  const AUTHORIZED = Object.freeze({ ...COMMITTED, execute: true, authorization: 'Owner approved 2026-12-04 (test copy of the execute-authorized pin before its record-and-retire change)' });
  assert.equal((await executeReleaseProductionApply(KEY, manifest(COMMITTED), { root: ROOT, connect: neverConnect, consumedPath: consumedPath() })).ok, false);
  const committedOk = await evaluateReleaseProductionApply(KEY, manifest(AUTHORIZED), { root: ROOT, pin: AUTHORIZED });
  assert.equal(committedOk.ok, true, JSON.stringify(committedOk));
  assert.equal(committedOk.details.sql179_production_apply_allowed, true);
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
  assert.equal(allowed.details.sql179_production_apply_allowed, true);
  assert.equal((await precheckReleaseProductionApply(KEY, manifest(pin), { root: ROOT, pin, connect: neverConnect, consumedPath: consumedPath() })).ok, true);
  const otherLive = { ...manifest(pin), expected_live_definition_sha256: 'f'.repeat(64), live_definition_sha256: 'f'.repeat(64) };
  assert.equal((await evaluateReleaseProductionApply(KEY, otherLive, { root: ROOT, pin })).code, CODES.SQL_COLLISION);
  const otherStaging = { ...manifest(pin), staging_acceptance: { ok: true, reference: 'https://example.invalid/x' } };
  assert.equal((await evaluateReleaseProductionApply(KEY, otherStaging, { root: ROOT, pin })).code, CODES.PRODUCTION_APPROVAL_REQUIRED);
  // SQL 178's phrase does not authorize SQL 179.
  assert.equal((await precheckReleaseProductionApply(KEY, { ...manifest(pin), authorization_phrase: 'ALLOW_PARTNER_MESSAGES' }, { root: ROOT, pin, consumedPath: consumedPath() })).code, CODES.PRODUCTION_APPROVAL_REQUIRED);
  const off = approved({ execute: false });
  const ctx = { root: ROOT, pin: off, connect: neverConnect, consumedPath: consumedPath() };
  assert.equal((await precheckReleaseProductionApply(KEY, manifest(off), ctx)).code, CODES.GUARD_APPLY_FORBIDDEN);
  assert.equal((await executeReleaseProductionApply(KEY, manifest(off), ctx)).code, CODES.GUARD_APPLY_FORBIDDEN);
  // A tampered file hash is a reconciliation stop.
  assert.equal(readPinnedReleaseSql(KEY, ROOT, { ...COMMITTED, source_sha256: 'f'.repeat(64) }).code, CODES.SQL_COLLISION);

  // CLI: --apply with the committed pin, read from disk, and a manifest on another pre-state refuses without connecting
  // or spending a receipt; credential flags are refused.
  const file = path.join(os.tmpdir(), `sql179-cli-${process.pid}.json`);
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
