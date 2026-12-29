/**
 * Production tool for SQL 197 (scripts/deployment-guard/sql197-auto-payout-deposit-age-fallback-production-apply.mjs on
 * lib/release-sql-production-apply.mjs and lib/release-sql-production-cli.mjs). Automatic payout also pays 4 business
 * days after Check Alt accepted the deposit, when it has not come back returned or rejected. 2026-12-17: the owner chose
 * "Automatic after X days", with X "4 business days". release-sql90-97-production-apply.test.mjs runs every release key
 * (SQL 197 included) through the shared refusals; this file covers SQL 197's own:
 *
 *   - the pin has the release pin shape; it was execute-authorized (owner-approved pin change of 2026-12-17, #2539), is
 *     applied (2026-12-17, the owner's "Apply SQL 197 and SQL 198 to production") and retired (execute false, the apply
 *     run recorded in applied), with the recorded production pre-state (read-only inspect SSM 25c4bf44; SQL 196's claim in place, the same as staging's)
 *     and the staging apply (run 50075611160) as its acceptance; it is in step with the staging pin, the one-shot, the
 *     bypass inventory and the test lists;
 *   - predecessor and superseded SQL 196 (its claim replaced in place, same ACL and result); the prerequisites are the
 *     file's own list; no overlay plan entry; the runbook, one-shot doc and README name it;
 *   - the pending (pre-authorization) pin refuses before connecting; the committed (retired) pin refuses before
 *     connecting, and an execute-authorized copy of it allows only the manifest bound to its recorded pre-state; an approved, accepted copy evaluates for the manifest built from it,
 *     and refuses with execute false, another live hash, another staging reference or a wrong phrase; the CLI spends no
 *     receipt.
 * The behavior on PostgreSQL 16 is aws/tests/sql197-auto-payout-deposit-age-fallback-pg.test.mjs; the executor path is
 * aws/tests/release-sql197-executor.test.mjs.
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
import { main } from '../../scripts/deployment-guard/sql197-auto-payout-deposit-age-fallback-production-apply.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '../..');
const KEY = 'sql197';
const SQL197_FILE = 'aws/workflows/sql/197_auto_payout_deposit_age_fallback.sql';
const CLAIM = 'public.aws_auto_payouts_claim(timestamp with time zone, integer, uuid[])';
const sha = (text) => createHash('sha256').update(text).digest('hex');
/** The expected pre-state: the claim as SQL 196 left it (derived from SQL 196's bytes). */
const SQL196_STATE = releaseIntendedState('sql196', fs.readFileSync(path.join(ROOT, STAGING.sql196.filename), 'utf8'));
const DERIVED_PRE = releaseStateHash(KEY, { functions: { [CLAIM]: SQL196_STATE.functions[CLAIM] } });
const COMMITTED = loadReleaseProductionPin(KEY, ROOT);
// SQL 197's recorded production pre-state (read-only inspect of 2026-12-17, SSM 25c4bf44, main 5b368c4c): SQL 196's claim in
// place; the derived pre-state, the same one staging read before its apply.
const PRODUCTION_PRE = '115dea5ad8d62aa21d55f6895049e50960eb7fba167fe6c1132119fabdc03dfa';
// The guarded staging apply (from the same pre-state).
const STAGING_ACCEPTANCE_REF = 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/50075611160';
// The owner's words for SQL 197, quoted in the authorization.
const OWNER_WORDS = Object.freeze(['"Merge both when green and deploy to staging"', '"Start the production steps"']);
const SQL96_PIN = loadReleaseProductionPin('sql96', ROOT);
const STAGING_REF = 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/0000000000';
const PRE = 'e'.repeat(64);
const readJson = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
const keyPaths = (o, p = '') => Object.entries(o).flatMap(([k, v]) => (v && typeof v === 'object' && !Array.isArray(v) ? keyPaths(v, `${p}${k}.`) : [`${p}${k}`]));
const neverConnect = async () => { throw new Error('should-not-connect'); };
const consumedPath = () => path.join(os.tmpdir(), `sql197-prod-consumed-${process.pid}-${Math.random().toString(16).slice(2)}.json`);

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
  // the pre-state; the staging apply (run 50075611160, from the same pre-state) as the acceptance.
  // Then applied 2026-12-17 under the owner's own words for that run, and retired.
  assert.equal(pin.execute, false);
  assert.match(pin.authorization, /^Applied to production on 2026-12-17; execute is false again/);
  for (const words of [...OWNER_WORDS, 'approving the production inspect and this pin change, "Start the production steps"', 'merged as #2539 (main b69e611a)', '"Apply SQL 197 and SQL 198 to production"']) assert.ok(pin.authorization.includes(words), words);
  assert.ok(pin.authorization.includes('(115dea5a -> 03235521)'));
  const applied = pin.applied;
  // SQL 197 and SQL 198 ran in one SSM command (e5c9bb8e): SQL 197's inspect and apply, then SQL 198's, whose apply
  // stopped at preflight (LEASE_HELD, SQL 197's lease). Its stdout was cut at 24,000 characters inside applied.receipt.
  assert.deepEqual([applied.date, applied.result, applied.inspect_ssm_command_id, applied.apply_ssm_command_id, applied.one_shot_run_id, applied.one_use_id, applied.one_use_id_consumed, applied.owner_approval],
    ['2026-12-17', 'applied', 'e5c9bb8e-56b3-408d-b607-a8d4835cf50f', 'e5c9bb8e-56b3-408d-b607-a8d4835cf50f', 'fe6bcc43-818d-4140-bfab-2d4456f2a3b0', 'sql197-prod-90469c9b-d231-43f5-940a-62adecbb4b70', true, 'Apply SQL 197 and SQL 198 to production']);
  assert.equal(applied.workstream_id, 'prod-sql197-auto-payout-fallback-20261217');
  assert.equal(applied.operator, 'michaelcarletta-cmd');
  assert.equal(applied.source_commit, '54d5b71dd45943686fe8731644f369bfd1034a47');
  assert.equal(applied.source_tarball.sha256, 'def961fcafd815f2a6e6a18878911fd17675a167520b3d82af07836c1cd70b89');
  assert.match(applied.source_staged_by, /^sql53-temporary-transfer\.yml run 50127587586 /);
  assert.equal(applied.migration_source_sha256, pin.source_sha256);
  assert.equal(applied.manifest_sha256, 'afb55aa6bea953bb7b36ec334d68b89ee7f9c65569c120ba363067e9a9849dbd');
  // Not captured (the SSM output was cut and not read back from the runner): manifest_deleted and a readback command.
  assert.equal(applied.manifest_deleted, undefined);
  assert.equal(applied.readback_ssm_command_id, undefined);
  assert.match(applied.not_captured, /^SSM output truncated: /);
  assert.deepEqual(applied.steps, ['pin', 'source', 'inspect', 'contracts', 'manifest', 'source-recheck-before-preflight', 'preflight', 'evaluate', 'source-recheck-before-apply', 'apply', 'post-apply-inspect']);
  assert.deepEqual(Object.keys(applied.contract_results), ['claim-ledger', 'tenant-isolation', 'financial-write-protections']);
  for (const c of Object.values(applied.contract_results)) assert.equal(c.ok, true);
  assert.equal(applied.pre_apply_inspect.live_definition_sha256, PRODUCTION_PRE);
  assert.equal(applied.pre_apply_inspect.live_matches_expected, true);
  assert.deepEqual(applied.pre_apply_inspect.precondition_failures, []);
  assert.deepEqual(applied.pre_apply_inspect.predecessors, { sql196: true });
  assert.equal(applied.receipt.before_hash, pin.expected_live_definition_sha256);
  assert.equal(applied.receipt.after_hash, pin.intended_replacement_sha256);
  assert.equal(applied.receipt.result, 'applied');
  assert.equal(applied.receipt.staging_acceptance, pin.staging_acceptance.reference);
  assert.equal(applied.receipt.unrelated_catalog_sha256, 'f8e8c0f15ed0289457a3983a1f49615d0784038d99b5af9388dc6fe99b8fcadd');
  assert.equal(applied.post_apply_inspect.already_applied, true);
  assert.equal(applied.post_apply_inspect.live_definition_sha256, pin.intended_replacement_sha256);
  assert.deepEqual(applied.post_apply_inspect.precondition_failures, []);
  const after = applied.post_apply_inspect.release_sql_inspect;
  assert.deepEqual(after.functions, [{ name: CLAIM.replace(/^public\./, ''), state: 'intended' }]);
  assert.deepEqual(after.function_acl.map((f) => f.acl), [['checksops EXECUTE', 'owner EXECUTE']]);
  assert.deepEqual([after.tables, after.policies, after.columns, after.constraints, after.triggers, after.table_privileges], [[], [], [], [], [], []]);
  assert.deepEqual(applied.receipt.release_sql_inspect, after);
  // The operator's notes say what was observed, what was not captured and where receipt and post_apply_inspect come from.
  assert.match(applied.one_shot_note, /^One production-sql-one-shot run verified the source, .* and ran the post-apply inspect\.$/);
  assert.match(applied.receipt_source_note, /^receipt and post_apply_inspect are details\.apply_result and details\.post_apply_inspect /);
  for (const text of ['e5c9bb8e-56b3-408d-b607-a8d4835cf50f', '43eadd90-f488-46a6-bdca-bde9814e17f6', 'transfer run 50127587586', 'LEASE_HELD',
    '0966a12c880947b285af710b14c1b29f744282c870b8180a84f476f3d13c5099', 'Production acceptance: not reported by the owner when this was recorded']) assert.ok(applied.operator_note.includes(text), text);
  for (const text of ['e5c9bb8e-56b3-408d-b607-a8d4835cf50f', '43eadd90-f488-46a6-bdca-bde9814e17f6', 'fe6bcc43-818d-4140-bfab-2d4456f2a3b0', 'LEASE_HELD']) {
    assert.ok(pin.production_evidence['2026-12-17 apply'].includes(text), text);
  }
  assert.equal(pin.expected_live_definition_sha256, PRODUCTION_PRE);
  assert.equal(PRODUCTION_PRE, DERIVED_PRE);
  // Staging's pre-state is production's: SQL 196's claim in place in both.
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
    'already_applied false, missing_dependencies [], prerequisites_missing [], predecessors { sql196: true }, predecessors_applied true, successors_applied [], precondition_failures []',
    'ok true, read_only true, source_ok true, connected as checksops_admin, pin_execute false',
    'definer_writes ok for check_auto_payouts, check_intake_items, checkalt_deposits, check_stakeholders, check_audit_log and payment_transfers',
    'prerequisites_missing []', 'predecessors { sql196: true }', 'SQL 196\'s claim in place', 'already_applied false', 'precondition_failures',
    DERIVED_PRE]) {
    assert.ok(pin.production_inspect.note.includes(text), text);
  }
  assert.match(pin.production_inspect.note, /If already_applied is true, prerequisites_missing is not \[\] or precondition_failures is not \[\], stop/);
  assert.ok(pin.production_inspect.note.includes(' Earlier: Pending: no release-engine production inspect has been run for SQL 197 yet'));
  assert.deepEqual([pin.staging_acceptance.ok, pin.staging_acceptance.reference], [true, STAGING_ACCEPTANCE_REF]);
  assert.match(pin.staging_acceptance.basis, /^Guarded staging SQL executor apply of sql197-auto-payout-deposit-age-fallback, run 50075611160/);
  assert.match(pin.staging_acceptance.basis, /wave 89/);
  assert.match(pin.staging_acceptance.basis, /executor inspect run 50073585900/);
  assert.match(pin.staging_acceptance.basis, /deployed by run 50074438234/);
  assert.match(pin.staging_acceptance.basis, /read-live run 50065737773/);
  assert.ok(pin.staging_acceptance.basis.includes(`before ${staging.expected_live_definition_sha256}, after ${pin.intended_replacement_sha256} == intended`));
  assert.match(pin.staging_acceptance.basis, /Read-live run 50076509644 .* then reported already_applied true/);
  assert.match(pin.staging_acceptance.basis, /Staging's pre-state is production's/);
  assert.deepEqual(Object.keys(pin.staging_acceptance).sort(), ['basis', 'ok', 'reference']);
  assert.equal(pin.filename, SQL197_FILE);
  assert.equal(pin.source_sha256, staging.source_sha256);
  assert.equal(pin.source_sha256, sha(fs.readFileSync(path.join(ROOT, SQL197_FILE))));
  assert.equal(pin.staging_pin_commit, staging.commit);
  assert.equal(pin.intended_replacement_sha256, staging.intended_replacement_sha256);
  assert.equal(pin.intended_post_state.fingerprint, pin.intended_replacement_sha256);
  assert.ok(pin.intended_post_state.note.includes(pin.intended_replacement_sha256));
  assert.equal(pin.intended_replacement_sha256, releaseIntendedHash(KEY, fs.readFileSync(path.join(ROOT, SQL197_FILE), 'utf8')));
  assert.deepEqual(pin.function_identities, [CLAIM]);
  assert.deepEqual(pin.function_identities, [...staging.function_identities]);
  assert.deepEqual(pin.predecessors, ['sql196']);
  assert.deepEqual(pin.predecessors, RELEASE_SQL_SPECS[KEY].predecessors);
  assert.equal(pin.authorization_phrase, 'APPLY_AUTO_PAYOUT_DEPOSIT_AGE_FALLBACK');
  for (const k of ['admin_login', 'rds_identifier', 'rds_host', 'admin_secret_arn']) assert.equal(pin[k], SQL96_PIN[k], k);
  assert.equal(pin.tooling.status, 'built');
  assert.equal(pin.tooling.production_tool, RELEASE_PRODUCTION[KEY].cli);
  assert.equal(pin.tooling.production_tool, 'scripts/deployment-guard/sql197-auto-payout-deposit-age-fallback-production-apply.mjs');
  assert.equal(pin.tooling.staging_workflow_choice, RELEASE_SQL_SPECS[KEY].choice);
  assert.equal(pin.tooling.one_shot_migration, KEY);
  assert.equal(pin.tooling.runbook, 'ops/production-sql-197-apply.md');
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
  assert.equal(tool.allowed_key, 'sql197_production_apply_allowed');
  assert.equal(tool.runs_before, undefined);
  assert.equal(tool.inspect_requires, undefined);
  assert.doesNotMatch(JSON.stringify(tool), /[0-9a-f]{64}/);
  const rows = JSON.stringify(readJson('ops/deployment-guard/bypass-inventory.json'));
  assert.match(rows, /"path":"scripts\/deployment-guard\/sql197-auto-payout-deposit-age-fallback-production-apply\.mjs","classification":"GUARDED","capabilities":\["sql197-production-apply"\]/);
  assert.match(rows, /sql195, sql196, sql197, sql198, sql199, sql200, sql201, sql202, sql203, sql204, sql205, sql206, sql207, sql209, sql211\)/);
  const scripts = readJson('package.json').scripts;
  const workflow = fs.readFileSync(path.join(ROOT, '.github/workflows/deployment-guard.yml'), 'utf8');
  for (const name of ['aws/tests/release-sql197-executor.test.mjs', 'aws/tests/release-sql197-production-apply.test.mjs', 'aws/tests/sql197-auto-payout-deposit-age-fallback-pg.test.mjs']) {
    assert.ok(scripts['test:deployment-guard'].includes(name), name);
    assert.ok(workflow.includes(name), name);
  }
});

test('order: predecessor and superseded SQL 196 (its claim replaced in place, same ACL and result); the prerequisites are the file\'s own list; no overlay plan entry; the runbook, one-shot doc and README name it', () => {
  const spec = RELEASE_SQL_SPECS[KEY];
  assert.deepEqual(spec.predecessors, ['sql196']);
  assert.deepEqual(spec.supersedes, ['sql196']);
  for (const absent of ['refuse_after', 'runs_before', 'production_only', 'production_noop', 'tables', 'indexes', 'triggers', 'policies', 'render', 'counts',
    'extra_preconditions', 'altered_relations']) {
    assert.equal(spec[absent], undefined, absent);
  }
  // The claim keeps SQL 196's ACL, result and revokes.
  assert.deepEqual(spec.functions, [RELEASE_SQL_SPECS.sql196.functions.find((f) => f.identity === CLAIM)]);
  assert.deepEqual(spec.definer_writes, ['public.check_auto_payouts', 'public.check_intake_items', 'public.checkalt_deposits', 'public.check_stakeholders',
    'public.check_audit_log', 'public.payment_transfers']);
  // SQL 196 created check_auto_payouts itself; every other relation is one SQL 196's claim already read as definer.
  for (const relation of spec.definer_writes.slice(1)) assert.ok(RELEASE_SQL_SPECS.sql196.definer_writes.includes(relation), relation);
  // The file's own prerequisite list: every object and column it checks is in the spec, in order, and the reverse.
  const text = fs.readFileSync(path.join(ROOT, SQL197_FILE), 'utf8');
  const block = text.slice(text.indexOf('DO $sql197_prereq$'), text.indexOf('$sql197_prereq$;'));
  const objects = [...block.matchAll(/^\s+\('([^']+)', (?:pg_catalog\.to_reg|\(SELECT r\.oid)/gm)].map((m) => m[1]);
  const pairs = [...block.matchAll(/\('([a-z_]+)', '([a-z_]+)'\)/g)].map((m) => [m[1], m[2]]);
  assert.deepEqual(spec.prerequisites, [...objects, ...pairs.map(([table, column]) => `column public.${table}.${column}`)]);
  for (const column of ['approved_at', 'checkalt_reference', 'submitted_at']) assert.ok(spec.prerequisites.includes(`column public.checkalt_deposits.${column}`), column);
  // Only SQL 196, SQL 197 and SQL 199 (the wallet top-up robots, which supersedes SQL 197) define the claim.
  for (const key of Object.keys(RELEASE_SQL_SPECS).filter((k) => k !== KEY && k !== 'sql196' && k !== 'sql199')) {
    assert.ok(!(RELEASE_SQL_SPECS[key].functions || []).some((f) => f.identity === CLAIM), key);
  }
  assert.match(COMMITTED.order_note, /^Predecessor SQL 196; supersedes SQL 196 \(2026-12-17: /);
  for (const value of ['"Automatic after X days"', '"4 business days"', 'no holiday calendar', 'deposit_age_fallback', 'Risk: a check paid on the fallback',
    'sql197_prerequisite_missing', 'sql197_definer_cannot_read', 'predecessors_applied', 'functions_owned_by_login', 'function_acl_replaceable',
    'function_results_match', 'definer_can_write_relations', 'No Lambda change is part of this pin', DERIVED_PRE, STAGING[KEY].superseded_intended_sha256.sql196]) {
    assert.ok(COMMITTED.order_note.includes(value), value);
  }
  // Nothing in the overlay plan waits on SQL 197.
  const plan = readJson('ops/deployment-guard/production-api-overlay-plan.json');
  assert.equal(plan.sql_prerequisites?.[SQL197_FILE], undefined);
  assert.doesNotMatch(JSON.stringify(plan), /197_auto_payout_deposit_age_fallback/);
  const runbook = fs.readFileSync(path.join(ROOT, COMMITTED.tooling.runbook), 'utf8');
  for (const value of [COMMITTED.intended_replacement_sha256, COMMITTED.source_sha256, DERIVED_PRE, 'APPLY_AUTO_PAYOUT_DEPOSIT_AGE_FALLBACK',
    STAGING[KEY].superseded_intended_sha256.sql196, '**No holiday calendar**', 'executor package refresh through the guarded staging executor\n   `deploy` mode']) {
    assert.ok(runbook.includes(value), value);
  }
  assert.ok(runbook.includes("**Status:** applied in staging (wave 89, 2026-12-17, apply run 50075611160); staging acceptance: the staging apply under the owner's run approval; production pin execute-authorized on production's own pre-state (read-only inspect SSM `25c4bf44-13bb-469d-a0b6-1aa785986c19`, 2026-12-17) by the owner-approved pin change; applied to production (2026-12-17); the production pin is retired (`execute: false`)."));
  assert.match(runbook, /\*\*Production apply \(2026-12-17\)\.\*\* /);
  assert.match(runbook, /\*\*Staging apply \(2026-12-17\)\.\*\* After the staging pin change \(#2531/);
  assert.match(runbook, /\*\*Production inspect \(2026-12-17\)\.\*\* Read-only `--inspect`/);
  const oneShot = fs.readFileSync(path.join(ROOT, 'ops/production-sql-one-shot.md'), 'utf8');
  assert.match(oneShot, /\| `sql197` \|/);
  assert.match(oneShot, /`sql195`, `sql196`, `sql197`, `sql198`, `sql199`, `sql200`, `sql201`, `sql202`, `sql203`, `sql204`, `sql205`, `sql206`, `sql207`, `sql209`, `sql211`\) \|/);
  assert.match(fs.readFileSync(path.join(ROOT, 'ops/deployment-guard/README.md'), 'utf8'), /sql197-auto-payout-deposit-age-fallback-production-apply\.mjs --inspect/);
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
  assert.equal(committedOk.details.sql197_production_apply_allowed, true);
  assert.equal(committedOk.details.staging_acceptance, STAGING_ACCEPTANCE_REF);
  assert.equal((await evaluateReleaseProductionApply(KEY, { ...manifest(AUTHORIZED), live_definition_sha256: PRE, expected_live_definition_sha256: PRE }, { root: ROOT, pin: AUTHORIZED })).code, CODES.SQL_COLLISION);
  const onIntended = COMMITTED.intended_replacement_sha256;
  assert.equal((await evaluateReleaseProductionApply(KEY, { ...manifest(AUTHORIZED), live_definition_sha256: onIntended, expected_live_definition_sha256: onIntended }, { root: ROOT, pin: AUTHORIZED })).ok, false);

  const pin = approved();
  const allowed = await evaluateReleaseProductionApply(KEY, manifest(pin), { root: ROOT, pin });
  assert.equal(allowed.ok, true, JSON.stringify(allowed));
  assert.equal(allowed.details.sql197_production_apply_allowed, true);
  assert.equal((await precheckReleaseProductionApply(KEY, manifest(pin), { root: ROOT, pin, connect: neverConnect, consumedPath: consumedPath() })).ok, true);
  const otherLive = { ...manifest(pin), expected_live_definition_sha256: 'f'.repeat(64), live_definition_sha256: 'f'.repeat(64) };
  assert.equal((await evaluateReleaseProductionApply(KEY, otherLive, { root: ROOT, pin })).code, CODES.SQL_COLLISION);
  const otherStaging = { ...manifest(pin), staging_acceptance: { ok: true, reference: 'https://example.invalid/x' } };
  assert.equal((await evaluateReleaseProductionApply(KEY, otherStaging, { root: ROOT, pin })).code, CODES.PRODUCTION_APPROVAL_REQUIRED);
  // SQL 195's phrase does not authorize SQL 196.
  assert.equal((await precheckReleaseProductionApply(KEY, { ...manifest(pin), authorization_phrase: 'APPLY_CHECK_AUTO_PAYOUTS' }, { root: ROOT, pin, consumedPath: consumedPath() })).code, CODES.PRODUCTION_APPROVAL_REQUIRED);
  const off = approved({ execute: false });
  const ctx = { root: ROOT, pin: off, connect: neverConnect, consumedPath: consumedPath() };
  assert.equal((await precheckReleaseProductionApply(KEY, manifest(off), ctx)).code, CODES.GUARD_APPLY_FORBIDDEN);
  assert.equal((await executeReleaseProductionApply(KEY, manifest(off), ctx)).code, CODES.GUARD_APPLY_FORBIDDEN);
  // A tampered file hash is a reconciliation stop.
  assert.equal(readPinnedReleaseSql(KEY, ROOT, { ...COMMITTED, source_sha256: 'f'.repeat(64) }).code, CODES.SQL_COLLISION);

  // CLI: --apply with the committed pin, read from disk, and a manifest on another pre-state refuses without connecting
  // or spending a receipt; credential flags are refused.
  const file = path.join(os.tmpdir(), `sql197-cli-${process.pid}.json`);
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
