/**
 * Production tool for SQL 199 (scripts/deployment-guard/sql199-wallet-topup-production-apply.mjs on
 * lib/release-sql-production-apply.mjs and lib/release-sql-production-cli.mjs). The wallet top-up robots, the database
 * side. Owner 2026-12-17: "add pull early to part 2", "Build Part 2".
 * release-sql90-97-production-apply.test.mjs runs every release key (SQL 199 included) through the shared refusals; this
 * file covers SQL 199's own:
 *
 *   - the pin has the release pin shape; it was execute-authorized (owner-approved pin change of 2026-12-18, #2568), is
 *     applied (2026-12-18, the owner's "Yes" to the SQL 199 change on the production database) and retired (execute
 *     false, the apply run recorded in applied), with the recorded production pre-state (read-only inspect SSM dd94f37b; SQL 197's claim and every new object of the file
 *     absent, the same as staging's) and the staging apply (run 50149355942) as its acceptance; it is in step with the
 *     staging pin, the one-shot, the bypass inventory and the test lists;
 *   - predecessors SQL 97, SQL 106 and SQL 197, supersedes SQL 197 and SQL 196 (the claim replaced in place); the
 *     prerequisites are the file's own list; no overlay plan entry; the order (SQL 197 first) is stated; the runbook,
 *     one-shot doc and README name it;
 *   - the pending (pre-authorization) pin refuses before connecting; the committed (retired) pin refuses before
 *     connecting, and an execute-authorized copy of it allows only the manifest bound to its recorded pre-state; an approved, accepted copy evaluates for the manifest built from it,
 *     and refuses with execute false, another live hash, another staging reference or a wrong phrase; the CLI spends no
 *     receipt.
 * The behavior on PostgreSQL 16 is aws/tests/sql199-wallet-topup-pg.test.mjs; the executor path is
 * aws/tests/release-sql199-executor.test.mjs.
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
import { main } from '../../scripts/deployment-guard/sql199-wallet-topup-production-apply.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '../..');
const KEY = 'sql199';
const SQL199_FILE = 'aws/workflows/sql/199_wallet_topup.sql';
const CLAIM = 'public.aws_auto_payouts_claim(timestamp with time zone, integer, uuid[])';
const FNS = Object.freeze([
  'public.aws_set_wallet_topup(uuid, text, boolean, uuid)',
  'public.aws_wallet_topup_claim(uuid, text, uuid, bigint, timestamp with time zone)',
  'public.aws_wallet_topup_finish(uuid, text, text, text)',
  'public.aws_wallet_topup_open_pulls(uuid[])',
  CLAIM,
]);
const sha = (text) => createHash('sha256').update(text).digest('hex');
/** The expected pre-state: SQL 197's claim as SQL 197's bytes render it, everything else of the file absent (derived). */
const SQL197_STATE = releaseIntendedState('sql197', fs.readFileSync(path.join(ROOT, 'aws/workflows/sql/197_auto_payout_deposit_age_fallback.sql'), 'utf8'));
const DERIVED_PRE = releaseStateHash(KEY, { functions: { [CLAIM]: SQL197_STATE.functions[CLAIM] } });
const COMMITTED = loadReleaseProductionPin(KEY, ROOT);
const SQL96_PIN = loadReleaseProductionPin('sql96', ROOT);
// SQL 199's recorded production pre-state (read-only inspect of 2026-12-18, SSM dd94f37b, main 3e253ce8): SQL 197's claim,
// the two tables, their policies and the four new functions absent; the derived pre-state, the same one staging read before its apply.
const PRODUCTION_PRE = '0b2d6b74cce0c400f7c361aa8b0496ce8d5c0839c242618b3f65bae6f3e45094';
// The guarded staging apply (from the same pre-state).
const STAGING_ACCEPTANCE_REF = 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/50149355942';
// The owner's words for SQL 199, quoted in the authorization.
const OWNER_WORDS = Object.freeze(['"Build Part 2"', '"Start SQL 199 staging read-live"', '"Merge 2545 and read-live"',
  '"Merge 2554 and apply" for the SQL 199 apply on the staging database', '"Skip pull early, start production steps" for the read-only production check for SQL 199',
  '"Yes, open the SQL 199 pin PR"']);
const STAGING_REF = 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/0000000000';
const PRE = 'e'.repeat(64);
const readJson = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
const keyPaths = (o, p = '') => Object.entries(o).flatMap(([k, v]) => (v && typeof v === 'object' && !Array.isArray(v) ? keyPaths(v, `${p}${k}.`) : [`${p}${k}`]));
const neverConnect = async () => { throw new Error('should-not-connect'); };
const consumedPath = () => path.join(os.tmpdir(), `sql199-prod-consumed-${process.pid}-${Math.random().toString(16).slice(2)}.json`);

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

test('pin: the release pin shape, applied and retired (owner approved 2026-12-18 on the staging apply; applied 2026-12-18), in step with the staging pin, the one-shot, the inventory and the test lists', () => {
  const pin = COMMITTED;
  const staging = STAGING[KEY];
  const shape = new Set(keyPaths(SQL96_PIN).filter((k) => !/^(applied|production_evidence)(\.|$)/.test(k)));
  assert.deepEqual([...shape].filter((k) => !keyPaths(pin).includes(k)), [], 'lacks the engine pin shape');
  // The record-and-retire change adds applied and production_evidence on top of the engine pin shape.
  assert.deepEqual(keyPaths(pin).filter((k) => !shape.has(k) && !/^(applied|production_evidence)(\.|$)/.test(k)), []);
  assert.equal(pin.id, RELEASE_SQL_SPECS[KEY].production_pin_rel.split('/').pop().replace(/\.json$/, ''));
  assert.equal(pin.migration, KEY);
  // Owner-approved pin change of 2026-12-18: the read-only production inspect (SSM dd94f37b, main 3e253ce8) recorded as
  // the pre-state; the staging apply (run 50149355942, from the same pre-state) as the acceptance.
  // Then applied 2026-12-18 under the owner's own words for that run, and retired.
  assert.equal(pin.execute, false);
  assert.match(pin.authorization, /^Applied to production on 2026-12-18; execute is false again/);
  for (const words of [...OWNER_WORDS,
    'merged as #2568 (main dedcf966) on the owner\'s "Merge 2568 when green"', '"Yes" answering "Do you approve the SQL 199 change on the production database?"']) assert.ok(pin.authorization.includes(words), words);
  assert.ok(pin.authorization.includes('(0b2d6b74 -> 79cbcb01)'));
  const applied = pin.applied;
  assert.deepEqual([applied.date, applied.result, applied.inspect_ssm_command_id, applied.apply_ssm_command_id, applied.one_shot_run_id, applied.one_use_id, applied.one_use_id_consumed, applied.owner_approval],
    ['2026-12-18', 'applied', 'b0783449-d103-40c8-8ea8-826a177b8168', '2cc5e984-42d1-4ae0-8a47-0aa19875c9bc', 'a405d0ac-8ea2-4cc6-82f2-6f11f7cfff42', 'sql199-prod-244eabc8-2d65-4ae9-80df-335b51b60215', true, 'Yes']);
  assert.equal(applied.workstream_id, 'prod-sql199-wallet-topup-20261218');
  assert.equal(applied.operator, 'michaelcarletta-cmd');
  assert.equal(applied.source_commit, 'dedcf966e5233648764a30e70e990b805903db39');
  assert.equal(applied.source_tarball.sha256, 'e4d8c882e769dd55aeb7b0e3652cb5400548087e20692329a51fb072e5a88dd9');
  assert.match(applied.source_staged_by, /^sql53-temporary-transfer\.yml run 50312591894 /);
  assert.equal(applied.migration_source_sha256, pin.source_sha256);
  // The whole output came back gzip+base64 in the command's stdout (SSM 2cc5e984): manifest_sha256 is recorded.
  assert.equal(applied.manifest_sha256, '6c4e4a196eb1b924e6ba82f7ed7918c74cf2d8d188c4a283510e6c5d04595908');
  assert.equal(applied.manifest_deleted, true);
  assert.deepEqual(applied.steps, ['pin', 'source', 'inspect', 'contracts', 'manifest', 'source-recheck-before-preflight', 'preflight', 'evaluate', 'source-recheck-before-apply', 'apply', 'post-apply-inspect']);
  assert.deepEqual(Object.keys(applied.contract_results), ['claim-ledger', 'tenant-isolation', 'financial-write-protections']);
  for (const c of Object.values(applied.contract_results)) assert.equal(c.ok, true);
  assert.equal(applied.pre_apply_inspect.live_definition_sha256, PRODUCTION_PRE);
  assert.equal(applied.pre_apply_inspect.live_matches_expected, true);
  assert.deepEqual(applied.pre_apply_inspect.precondition_failures, []);
  assert.deepEqual(applied.pre_apply_inspect.predecessors, { sql97: true, sql106: true, sql197: true });
  assert.equal(applied.receipt.before_hash, pin.expected_live_definition_sha256);
  assert.equal(applied.receipt.after_hash, pin.intended_replacement_sha256);
  assert.equal(applied.receipt.result, 'applied');
  assert.equal(applied.receipt.staging_acceptance, pin.staging_acceptance.reference);
  assert.equal(applied.receipt.unrelated_catalog_sha256, '25068bc91164c40f87c19c0ac38b5e473539e2892c98ae8e8ea07ee7ab86fb48');
  assert.equal(applied.post_apply_inspect.already_applied, true);
  assert.equal(applied.post_apply_inspect.live_definition_sha256, pin.intended_replacement_sha256);
  assert.deepEqual(applied.post_apply_inspect.precondition_failures, []);
  const after = applied.post_apply_inspect.release_sql_inspect;
  assert.deepEqual(after.functions.map((f) => f.state), ['intended', 'intended', 'intended', 'intended', 'intended']);
  assert.ok(after.functions.some((f) => f.name === CLAIM.replace(/^public\./, '')));
  assert.deepEqual(after.tables, [
    { name: 'tenant_wallet_topup', state: 'intended', rls: true, column_count: 13, policy_count: 1 },
    { name: 'wallet_topup_pulls', state: 'intended', rls: true, column_count: 14, policy_count: 1 },
  ]);
  assert.deepEqual(after.policies, [
    { name: 'tenant_wallet_topup aws_select_tenant_wallet_topup', state: 'intended' },
    { name: 'wallet_topup_pulls aws_select_wallet_topup_pulls', state: 'intended' },
  ]);
  assert.deepEqual([after.columns, after.constraints, after.triggers, after.table_privileges], [[], [], [], []]);
  assert.deepEqual(applied.receipt.release_sql_inspect, after);
  // The operator's note says what was observed and names the runs; the one-shot's own note is unchanged.
  assert.match(applied.one_shot_note, /^One production-sql-one-shot run verified the source, .* and ran the post-apply inspect\.$/);
  for (const text of ['2cc5e984-42d1-4ae0-8a47-0aa19875c9bc', 'b0783449-d103-40c8-8ea8-826a177b8168', 'transfer run 50312591894',
    '9959db7a7d7bbebe70110fd1b5ee11407961ccf135271d777f63bf9cae3b53bb', '141a6b977901f8612e9416cff2ee7dce07db827d405eea9e63aa25a1a7099e74',
    'Production acceptance: not reported by the owner when this was recorded']) assert.ok(applied.operator_note.includes(text), text);
  // details.applied is the run's output unchanged: its compact JSON (without the operator's additions) has the recorded hash.
  const own = Object.fromEntries(Object.entries(applied).filter(([k]) => !['source_staged_by', 'migration_source_sha256', 'migration_source_sha256_note', 'inspect_ssm_command_id', 'apply_ssm_command_id', 'manifest_sha256', 'manifest_deleted', 'steps', 'operator_note'].includes(k)));
  assert.equal(createHash('sha256').update(JSON.stringify(own)).digest('hex'), '141a6b977901f8612e9416cff2ee7dce07db827d405eea9e63aa25a1a7099e74');
  for (const text of ['b0783449-d103-40c8-8ea8-826a177b8168', '2cc5e984-42d1-4ae0-8a47-0aa19875c9bc', 'a405d0ac-8ea2-4cc6-82f2-6f11f7cfff42']) {
    assert.ok(pin.production_evidence['2026-12-18 apply'].includes(text), text);
  }
  assert.equal(pin.expected_live_definition_sha256, PRODUCTION_PRE);
  assert.equal(PRODUCTION_PRE, DERIVED_PRE);
  // Staging's pre-state is production's: SQL 197's claim and every new object of the file absent in both.
  assert.equal(pin.expected_live_definition_sha256, staging.expected_live_definition_sha256);
  assert.notEqual(pin.expected_live_definition_sha256, pin.intended_replacement_sha256);
  assert.equal(pin.production_inspect.status, 'recorded');
  assert.equal(pin.production_inspect.date, '2026-12-18');
  assert.equal(pin.production_inspect.live_definition_sha256, PRODUCTION_PRE);
  assert.equal(pin.production_inspect.ssm_command_id, 'dd94f37b-a5bd-46ab-9d4f-37455fb94768');
  assert.equal(pin.production_inspect.source_commit, '3e253ce81a172ac9bd3c5b27c43e8bc213dc531e');
  assert.equal(pin.production_inspect.read_only, true);
  assert.equal(pin.production_inspect.connected_as, 'checksops_admin');
  assert.equal(pin.production_inspect.apply_preconditions_met, false);
  assert.deepEqual(pin.production_inspect.precondition_failures, []);
  for (const text of ['b67a769897a427115dcbb05eddcc8be7dbba6cec367b548c318515263f753867', 'run 50308970895',
    'already_applied false, missing_dependencies [], prerequisites_missing [], predecessors {"sql97": true, "sql106": true, "sql197": true}, predecessors_applied true, successors_applied [], precondition_failures []',
    'ok true, read_only true, source_ok true, connected as checksops_admin, pin_execute false',
    'aws_auto_payouts_claim(timestamp with time zone, integer, uuid[]) different (SQL 197\'s',
    'definer_writes ok for tenants, tenant_users, financial_stepup_log, tenant_wallet_funding_settings, check_auto_payouts, check_intake_items, checkalt_deposits, check_stakeholders, check_audit_log and payment_transfers',
'prerequisites_missing []', 'predecessors { sql97: true, sql106: true, sql197: true }', 'SQL 197\'s claim in place',
    'the two tables, their policies and the four new functions absent', 'already_applied false', 'precondition_failures',
    'definer_can_write_relations', DERIVED_PRE]) {
    assert.ok(pin.production_inspect.note.includes(text), text);
  }
  assert.match(pin.production_inspect.note, /If already_applied is true, prerequisites_missing is not \[\] or precondition_failures is not \[\], stop/);
  assert.ok(pin.production_inspect.note.includes(' Earlier: Pending: '));
  assert.deepEqual([pin.staging_acceptance.ok, pin.staging_acceptance.reference], [true, STAGING_ACCEPTANCE_REF]);
  assert.match(pin.staging_acceptance.basis, /^Guarded staging SQL executor apply of sql199-wallet-topup, run 50149355942/);
  assert.match(pin.staging_acceptance.basis, /wave 91/);
  assert.match(pin.staging_acceptance.basis, /executor inspect run 50147809661/);
  assert.match(pin.staging_acceptance.basis, /read-live run 50132009682/);
  assert.ok(pin.staging_acceptance.basis.includes(`before ${staging.expected_live_definition_sha256}, after ${pin.intended_replacement_sha256} == intended`));
  assert.match(pin.staging_acceptance.basis, /Read-live run 50150158324 .* then reported already_applied true/);
  assert.match(pin.staging_acceptance.basis, /Staging's pre-state is production's/);
  assert.deepEqual(Object.keys(pin.staging_acceptance).sort(), ['basis', 'ok', 'reference']);
  assert.equal(pin.filename, SQL199_FILE);
  assert.equal(pin.source_sha256, staging.source_sha256);
  assert.equal(pin.source_sha256, sha(fs.readFileSync(path.join(ROOT, SQL199_FILE))));
  assert.equal(pin.staging_pin_commit, staging.commit);
  assert.equal(pin.intended_replacement_sha256, staging.intended_replacement_sha256);
  assert.equal(pin.intended_post_state.fingerprint, pin.intended_replacement_sha256);
  assert.ok(pin.intended_post_state.note.includes(pin.intended_replacement_sha256));
  assert.equal(pin.intended_replacement_sha256, releaseIntendedHash(KEY, fs.readFileSync(path.join(ROOT, SQL199_FILE), 'utf8')));
  assert.deepEqual(pin.function_identities, [...FNS]);
  assert.deepEqual(pin.function_identities, [...staging.function_identities]);
  assert.deepEqual(pin.predecessors, ['sql97', 'sql106', 'sql197']);
  assert.deepEqual(pin.predecessors, RELEASE_SQL_SPECS[KEY].predecessors);
  assert.equal(pin.authorization_phrase, 'APPLY_WALLET_TOPUP');
  for (const k of ['admin_login', 'rds_identifier', 'rds_host', 'admin_secret_arn']) assert.equal(pin[k], SQL96_PIN[k], k);
  assert.equal(pin.tooling.status, 'built');
  assert.equal(pin.tooling.production_tool, RELEASE_PRODUCTION[KEY].cli);
  assert.equal(pin.tooling.production_tool, 'scripts/deployment-guard/sql199-wallet-topup-production-apply.mjs');
  assert.equal(pin.tooling.staging_workflow_choice, RELEASE_SQL_SPECS[KEY].choice);
  assert.equal(pin.tooling.one_shot_migration, KEY);
  assert.equal(pin.tooling.runbook, 'ops/production-sql-199-apply.md');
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
  assert.equal(tool.allowed_key, 'sql199_production_apply_allowed');
  assert.equal(tool.runs_before, undefined);
  assert.equal(tool.inspect_requires, undefined);
  assert.doesNotMatch(JSON.stringify(tool), /[0-9a-f]{64}/);
  const rows = JSON.stringify(readJson('ops/deployment-guard/bypass-inventory.json'));
  assert.match(rows, /"path":"scripts\/deployment-guard\/sql199-wallet-topup-production-apply\.mjs","classification":"GUARDED","capabilities":\["sql199-production-apply"\]/);
  assert.match(rows, /sql197, sql198, sql199, sql200, sql201, sql202, sql203, sql204, sql205, sql206, sql207, sql209, sql211\)/);
  const scripts = readJson('package.json').scripts;
  const workflow = fs.readFileSync(path.join(ROOT, '.github/workflows/deployment-guard.yml'), 'utf8');
  for (const name of ['aws/tests/release-sql199-executor.test.mjs', 'aws/tests/release-sql199-production-apply.test.mjs', 'aws/tests/sql199-wallet-topup-pg.test.mjs']) {
    assert.ok(scripts['test:deployment-guard'].includes(name), name);
    assert.ok(workflow.includes(name), name);
  }
});

test('order: predecessors SQL 97, SQL 106 and SQL 197, supersedes SQL 197 and SQL 196 (the claim replaced in place); the prerequisites are the file\'s own list; SQL 197 goes first; no overlay plan entry; the runbook, one-shot doc and README name it', () => {
  const spec = RELEASE_SQL_SPECS[KEY];
  assert.deepEqual(spec.predecessors, ['sql97', 'sql106', 'sql197']);
  assert.deepEqual(spec.supersedes, ['sql197', 'sql196']);
  for (const key of ['sql97', 'sql106', 'sql196']) {
    const other = loadReleaseProductionPin(key, ROOT);
    assert.equal(typeof other.applied, 'object', key);
    assert.equal(other.execute, false, key);
  }
  for (const absent of ['refuse_after', 'runs_before', 'production_only', 'production_noop', 'constraints', 'indexes', 'render', 'dropped_functions',
    'acl_functions', 'triggers', 'added_columns', 'altered_relations', 'extra_preconditions']) {
    assert.equal(spec[absent], undefined, absent);
  }
  assert.deepEqual(spec.functions.map((f) => f.identity), [...FNS]);
  assert.deepEqual(spec.functions.map((f) => f.acl), [['authenticated EXECUTE', 'checksops EXECUTE', 'owner EXECUTE'],
    ...FNS.slice(1).map(() => ['checksops EXECUTE', 'owner EXECUTE'])]);
  assert.deepEqual(spec.tables.map((t) => t.name), ['public.tenant_wallet_topup', 'public.wallet_topup_pulls']);
  assert.deepEqual(spec.policies.map((p) => p.name), ['aws_select_tenant_wallet_topup', 'aws_select_wallet_topup_pulls']);
  assert.deepEqual(spec.definer_writes, ['public.tenants', 'public.tenant_users', 'public.financial_stepup_log', 'public.tenant_wallet_funding_settings',
    'public.check_auto_payouts', 'public.check_intake_items', 'public.checkalt_deposits', 'public.check_stakeholders', 'public.check_audit_log',
    'public.payment_transfers']);
  // The file's own prerequisite list: every table, column and function it checks is in the spec.
  const text = fs.readFileSync(path.join(ROOT, SQL199_FILE), 'utf8');
  const block = text.slice(text.indexOf('DO $sql199_prereq$'), text.indexOf('$sql199_prereq$;'));
  const pairs = [...block.matchAll(/\('([a-z_]+)', '([a-z_]+)'\)/g)].map((m) => [m[1], m[2]]);
  const fns = [...block.matchAll(/\('([^']+)', pg_catalog\.to_regprocedure\(/g)].map((m) => m[1]);
  assert.ok(fns.includes('public.aws_auto_payouts_claim(timestamp with time zone, integer, uuid[])'));
  const tables = [...new Set(pairs.map(([table]) => `public.${table}`))];
  for (const name of [...tables, ...fns, ...pairs.map(([table, column]) => `column public.${table}.${column}`)]) assert.ok(spec.prerequisites.includes(name), name);
  // No other release migration but SQL 196 and SQL 197 defines a function of this file, and none names its tables.
  for (const key of Object.keys(RELEASE_SQL_SPECS).filter((k) => k !== KEY)) {
    const other = RELEASE_SQL_SPECS[key];
    const touched = [...(other.functions || []).map((f) => f.identity), ...(other.dropped_functions || []), ...(other.acl_functions || []).map((f) => f.identity)];
    assert.ok(['sql196', 'sql197'].includes(key) || !touched.some((identity) => FNS.includes(identity)), key);
    assert.ok(!touched.some((identity) => FNS.slice(0, 4).includes(identity)), key);
    assert.doesNotMatch(JSON.stringify(other), /tenant_wallet_topup|wallet_topup_pulls/, key);
  }
  assert.match(COMMITTED.order_note, /^Predecessors SQL 97 and SQL 106 \(applied to production on 2026-10-21\) and SQL 197; supersedes SQL 197 and SQL 196 \(owner 2026-12-17: /);
  for (const value of ['sql199_prerequisite_missing', 'sql199_definer_cannot_read', 'predecessors_applied', 'definer_can_write_relations',
    'functions_owned_by_login', 'function_acl_replaceable', 'function_results_match', 'ORDER: SQL 197 must be applied in the environment first',
    '"add pull early to part 2", "Build Part 2"', DERIVED_PRE, STAGING[KEY].superseded_intended_sha256.sql197, STAGING[KEY].superseded_intended_sha256.sql196]) {
    assert.ok(COMMITTED.order_note.includes(value), value);
  }
  // Nothing in the overlay plan waits on SQL 199.
  const plan = readJson('ops/deployment-guard/production-api-overlay-plan.json');
  assert.equal(plan.sql_prerequisites?.[SQL199_FILE], undefined);
  assert.doesNotMatch(JSON.stringify(plan), /199_wallet_topup/);
  const runbook = fs.readFileSync(path.join(ROOT, COMMITTED.tooling.runbook), 'utf8');
  for (const value of [COMMITTED.intended_replacement_sha256, COMMITTED.source_sha256, DERIVED_PRE, 'APPLY_WALLET_TOPUP',
    'executor package refresh through the guarded staging executor', '**Order (both environments).**']) {
    assert.ok(runbook.includes(value), value);
  }
  assert.ok(runbook.includes("**Status:** applied in staging (wave 91, 2026-12-17, apply run 50149355942); staging acceptance: the staging apply under the owner's run approval; production pin execute-authorized on production's own pre-state (read-only inspect SSM `dd94f37b-a5bd-46ab-9d4f-37455fb94768`, 2026-12-18) by the owner-approved pin change; applied to production (2026-12-18); the production pin is retired (`execute: false`)."));
  assert.match(runbook, /\*\*Production apply \(2026-12-18\)\.\*\* /);
  assert.match(runbook, /\*\*Staging apply \(2026-12-17\)\.\*\* /);
  assert.match(runbook, /\*\*Production inspect \(2026-12-18\)\.\*\* Read-only `--inspect`/);
  const oneShot = fs.readFileSync(path.join(ROOT, 'ops/production-sql-one-shot.md'), 'utf8');
  assert.match(oneShot, /\| `sql199` \|/);
  assert.match(oneShot, /`sql197`, `sql198`, `sql199`, `sql200`, `sql201`, `sql202`, `sql203`, `sql204`, `sql205`, `sql206`, `sql207`, `sql209`, `sql211`\) \|/);
  assert.match(fs.readFileSync(path.join(ROOT, 'ops/deployment-guard/README.md'), 'utf8'), /sql199-wallet-topup-production-apply\.mjs --inspect/);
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
  const AUTHORIZED = Object.freeze({ ...COMMITTED, execute: true, authorization: 'Owner approved 2026-12-18 (test copy of the execute-authorized pin before its record-and-retire change)' });
  assert.equal((await executeReleaseProductionApply(KEY, manifest(COMMITTED), { root: ROOT, connect: neverConnect, consumedPath: consumedPath() })).ok, false);
  const committedOk = await evaluateReleaseProductionApply(KEY, manifest(AUTHORIZED), { root: ROOT, pin: AUTHORIZED });
  assert.equal(committedOk.ok, true, JSON.stringify(committedOk));
  assert.equal(committedOk.details.sql199_production_apply_allowed, true);
  assert.equal(committedOk.details.staging_acceptance, STAGING_ACCEPTANCE_REF);
  assert.equal((await evaluateReleaseProductionApply(KEY, { ...manifest(AUTHORIZED), live_definition_sha256: PRE, expected_live_definition_sha256: PRE }, { root: ROOT, pin: AUTHORIZED })).code, CODES.SQL_COLLISION);
  const onIntended = COMMITTED.intended_replacement_sha256;
  assert.equal((await evaluateReleaseProductionApply(KEY, { ...manifest(AUTHORIZED), live_definition_sha256: onIntended, expected_live_definition_sha256: onIntended }, { root: ROOT, pin: AUTHORIZED })).ok, false);

  const pin = approved();
  const allowed = await evaluateReleaseProductionApply(KEY, manifest(pin), { root: ROOT, pin });
  assert.equal(allowed.ok, true, JSON.stringify(allowed));
  assert.equal(allowed.details.sql199_production_apply_allowed, true);
  assert.equal((await precheckReleaseProductionApply(KEY, manifest(pin), { root: ROOT, pin, connect: neverConnect, consumedPath: consumedPath() })).ok, true);
  const otherLive = { ...manifest(pin), expected_live_definition_sha256: 'f'.repeat(64), live_definition_sha256: 'f'.repeat(64) };
  assert.equal((await evaluateReleaseProductionApply(KEY, otherLive, { root: ROOT, pin })).code, CODES.SQL_COLLISION);
  const otherStaging = { ...manifest(pin), staging_acceptance: { ok: true, reference: 'https://example.invalid/x' } };
  assert.equal((await evaluateReleaseProductionApply(KEY, otherStaging, { root: ROOT, pin })).code, CODES.PRODUCTION_APPROVAL_REQUIRED);
  // SQL 196's phrase does not authorize SQL 199.
  assert.equal((await precheckReleaseProductionApply(KEY, { ...manifest(pin), authorization_phrase: 'APPLY_CHECK_AUTO_PAYOUTS' }, { root: ROOT, pin, consumedPath: consumedPath() })).code, CODES.PRODUCTION_APPROVAL_REQUIRED);
  const off = approved({ execute: false });
  const ctx = { root: ROOT, pin: off, connect: neverConnect, consumedPath: consumedPath() };
  assert.equal((await precheckReleaseProductionApply(KEY, manifest(off), ctx)).code, CODES.GUARD_APPLY_FORBIDDEN);
  assert.equal((await executeReleaseProductionApply(KEY, manifest(off), ctx)).code, CODES.GUARD_APPLY_FORBIDDEN);
  // A tampered file hash is a reconciliation stop.
  assert.equal(readPinnedReleaseSql(KEY, ROOT, { ...COMMITTED, source_sha256: 'f'.repeat(64) }).code, CODES.SQL_COLLISION);

  // CLI: --apply with the committed pin, read from disk, and a manifest on another pre-state refuses without connecting
  // or spending a receipt; credential flags are refused.
  const file = path.join(os.tmpdir(), `sql199-cli-${process.pid}.json`);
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
