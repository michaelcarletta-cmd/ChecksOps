/**
 * Production tool for SQL 181 (scripts/deployment-guard/sql181-push-outstanding-reminders-production-apply.mjs on
 * lib/release-sql-production-apply.mjs and lib/release-sql-production-cli.mjs). Outstanding-funds reminders. Owner
 * 2026-12-05: "If there is a claim check file that has outstanding money for more than 30 days, a notification should be
 * sent to all users and partners with the customer name and the subject line, advising there is outstanding funds for
 * that claim".
 * release-sql90-97-production-apply.test.mjs runs every release key (SQL 181 included) through the shared refusals; this
 * file covers SQL 181's own:
 *
 *   - the pin has the release pin shape; it was execute-authorized (owner-approved pin change of 2026-12-05, #2216), is
 *     applied (2026-12-05, "Run the SQL 181 production apply, REMIND_OUTSTANDING_FUNDS") and retired (execute false, the
 *     apply run recorded in applied), with the
 *     recorded production pre-state (read-only inspect SSM e3b01e1a; the derived pre-state) and the staging apply from
 *     the same pre-state (run 47548632881) as its acceptance; it is in step with the staging pin, the one-shot, the
 *     bypass inventory and the test lists;
 *   - predecessors SQL 176 and SQL 180; SQL 176's aws_push_outbox_claim replaced in place (supersedes SQL 176); one table
 *     and three owner-only functions; no overlay plan entry; the runbook, one-shot doc and README name it;
 *   - the pending (pre-authorization) pin refuses before connecting; the committed pin allows only the manifest bound
 *     to its recorded pre-state; an approved, accepted copy evaluates for the manifest built from it,
 *     and refuses with execute false, another live hash, another staging reference or a wrong phrase; the CLI spends no
 *     receipt.
 * The behavior on PostgreSQL 16 is aws/tests/sql181-push-outstanding-reminders-pg.test.mjs; the executor path is
 * aws/tests/release-sql181-executor.test.mjs.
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
import { RELEASE_SQL_SPECS, releaseIntendedHash, releaseIntendedState, releaseStateHash } from '../../scripts/deployment-guard/lib/release-sql-state.mjs';
import {
  RELEASE_PRODUCTION,
  evaluateReleaseProductionApply,
  executeReleaseProductionApply,
  loadReleaseProductionPin,
  precheckReleaseProductionApply,
  readPinnedReleaseSql,
} from '../../scripts/deployment-guard/lib/release-sql-production-apply.mjs';
import { main } from '../../scripts/deployment-guard/sql181-push-outstanding-reminders-production-apply.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '../..');
const KEY = 'sql181';
const SQL181_FILE = 'aws/workflows/sql/181_push_outstanding_reminders.sql';
const CLAIM = 'public.aws_push_outbox_claim(integer)';
const FUNCTIONS = Object.freeze([
  'public.aws_push_claim_customer(uuid, uuid)',
  'public.aws_push_outstanding_scan(timestamp with time zone)',
  'public.aws_push_outstanding_daily()',
  CLAIM,
]);
/** The expected pre-state: SQL 176's claim, the new functions and the table absent (derived from SQL 176's bytes). */
const SQL176_STATE = releaseIntendedState('sql176', fs.readFileSync(path.join(ROOT, STAGING.sql176.filename), 'utf8'));
const DERIVED_PRE = releaseStateHash(KEY, { functions: { [CLAIM]: SQL176_STATE.functions[CLAIM] } });
const COMMITTED = loadReleaseProductionPin(KEY, ROOT);
const SQL96_PIN = loadReleaseProductionPin('sql96', ROOT);
const STAGING_REF = 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/0000000000';
const PRE = 'e'.repeat(64);
// SQL 181's recorded production pre-state (read-only inspect of 2026-12-05, SSM e3b01e1a, main 0664cd620): SQL 176's claim,
// the three new functions and the table absent, the derived pre-state.
const PRODUCTION_PRE = '576c19eeeb3f73fcbbd61da45c780d7250814c48392c40cab926e3aa0866d7ea';
// The guarded staging apply from the same pre-state.
const STAGING_ACCEPTANCE_REF = 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/47548632881';
// The owner's words for SQL 181, quoted in the authorization.
const OWNER_WORDS = Object.freeze(['"Proceed with the SQL 181 staging steps"', '"Merge 2207 when green"', '"Option 1"', '"Merge 2212 when green"',
  '"Proceed with the SQL 181 production inspect"', '"Proceed with the SQL 181 production pin"']);
const readJson = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
const keyPaths = (o, p = '') => Object.entries(o).flatMap(([k, v]) => (v && typeof v === 'object' && !Array.isArray(v) ? keyPaths(v, `${p}${k}.`) : [`${p}${k}`]));
const neverConnect = async () => { throw new Error('should-not-connect'); };
const consumedPath = () => path.join(os.tmpdir(), `sql181-prod-consumed-${process.pid}-${Math.random().toString(16).slice(2)}.json`);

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
    build_timestamp: '2026-12-05T00:00:00.000Z',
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

test('pin: the release pin shape, applied and retired (owner approved 2026-12-05 on the staging apply; applied 2026-12-05), in step with the staging pin, the one-shot, the inventory and the test lists', () => {
  const pin = COMMITTED;
  const staging = STAGING[KEY];
  const shape = new Set(keyPaths(SQL96_PIN).filter((k) => !/^(applied|production_evidence)(\.|$)/.test(k)));
  assert.deepEqual([...shape].filter((k) => !keyPaths(pin).includes(k)), [], 'lacks the engine pin shape');
  // The record-and-retire change adds applied and production_evidence on top of the engine pin shape.
  assert.deepEqual(keyPaths(pin).filter((k) => !shape.has(k) && !/^(applied|production_evidence)(\.|$)/.test(k)), []);
  assert.equal(pin.id, RELEASE_SQL_SPECS[KEY].production_pin_rel.split('/').pop().replace(/\.json$/, ''));
  assert.equal(pin.migration, KEY);
  // Owner-approved pin change of 2026-12-05: the read-only production inspect (SSM e3b01e1a, main 0664cd620) recorded as
  // the pre-state; the staging apply (run 47548632881, from the same pre-state) as the acceptance.
  // Then applied 2026-12-05 under the owner's own words for that run, and retired.
  assert.equal(pin.execute, false);
  assert.match(pin.authorization, /^Applied to production on 2026-12-05; execute is false again/);
  for (const words of [...OWNER_WORDS, '"Merge 2216 when green"', '"Run the SQL 181 production apply, REMIND_OUTSTANDING_FUNDS"']) assert.ok(pin.authorization.includes(words), words);
  assert.ok(pin.authorization.includes('#2216'));
  const applied = pin.applied;
  assert.deepEqual([applied.date, applied.result, applied.apply_ssm_command_id, applied.inspect_ssm_command_id, applied.post_apply_inspect_ssm_command_id, applied.one_shot_run_id, applied.one_use_id, applied.one_use_id_consumed, applied.owner_approval],
    ['2026-12-05', 'applied', '7b20fee6-1b9b-4dec-bc6f-e84c48299649', 'c8dbc5e2-5d92-4106-80ba-2cbc31e1a6ad', '2b9e6286-8b03-4c3a-b964-5e82d60818e7', '7f67d685-aa80-4c67-bb8c-ca1276460f87', 'sql181-prod-ff74db29-f7cd-448d-a164-41e1f8e385c5', true, 'Run the SQL 181 production apply, REMIND_OUTSTANDING_FUNDS']);
  assert.ok(applied.owner_approval.includes(pin.authorization_phrase));
  assert.equal(applied.workstream_id, 'prod-sql181-push-outstanding-reminders-20261205');
  assert.equal(applied.source_commit, '0fc9504f1f8ba7ad0d53d6ad5eab6dff4dccb9dc');
  assert.equal(applied.source_tarball.sha256, '4d0347894802a0d4f5bbac34bde253530d42a8b7ea013f13fc48115a191df7b1');
  assert.match(applied.source_staged_by, /^sql53-temporary-transfer\.yml run 47558599511 /);
  assert.equal(applied.migration_source_sha256, pin.source_sha256);
  assert.match(applied.manifest_sha256, /^[0-9a-f]{64}$/);
  assert.deepEqual(applied.steps, ['pin', 'source', 'inspect', 'contracts', 'manifest', 'source-recheck-before-preflight', 'preflight', 'evaluate', 'source-recheck-before-apply', 'apply', 'post-apply-inspect']);
  assert.deepEqual(Object.keys(applied.contract_results), ['claim-ledger', 'tenant-isolation', 'financial-write-protections']);
  for (const c of Object.values(applied.contract_results)) assert.equal(c.ok, true);
  assert.equal(applied.pre_apply_inspect.live_definition_sha256, PRODUCTION_PRE);
  assert.equal(applied.pre_apply_inspect.live_matches_expected, true);
  assert.deepEqual(applied.pre_apply_inspect.precondition_failures, []);
  assert.deepEqual(applied.pre_apply_inspect.predecessors, { sql176: true, sql180: true });
  assert.equal(applied.receipt.before_hash, pin.expected_live_definition_sha256);
  assert.equal(applied.receipt.after_hash, pin.intended_replacement_sha256);
  assert.equal(applied.receipt.result, 'applied');
  assert.equal(applied.receipt.staging_acceptance, pin.staging_acceptance.reference);
  assert.equal(applied.post_apply_inspect.already_applied, true);
  assert.equal(applied.post_apply_inspect.live_definition_sha256, pin.intended_replacement_sha256);
  assert.deepEqual(applied.post_apply_inspect.precondition_failures, []);
  const after = applied.post_apply_inspect.release_sql_inspect;
  assert.deepEqual(after.functions, pin.function_identities.map((id) => ({ name: id.replace(/^public\./, ''), state: 'intended' })));
  assert.deepEqual(after.function_acl, pin.function_identities.map((id) => ({ name: id.replace(/^public\./, ''), acl: id === CLAIM ? ['checksops EXECUTE', 'owner EXECUTE'] : ['owner EXECUTE'] })));
  assert.deepEqual(after.tables, [{ name: 'push_outstanding_runs', state: 'intended', rls: true, column_count: 3, policy_count: 0 }]);
  assert.deepEqual([after.policies, after.columns, after.constraints, after.table_privileges], [[], [], [], []]);
  assert.deepEqual(applied.receipt.release_sql_inspect, after);
  // The apply stdout was cut by SSM at 24000 characters; the copy kept on the runner was read back whole and matched.
  for (const text of ['7b20fee6-1b9b-4dec-bc6f-e84c48299649', 'c8dbc5e2-5d92-4106-80ba-2cbc31e1a6ad', '2b9e6286-8b03-4c3a-b964-5e82d60818e7', 'transfer run 47558599511',
    'Recorded from the one-shot\'s JSON output in full', '/var/tmp/os181-apply.out', '29174 bytes, sha256 c41a37b025658aa3c336f91523a8fa7854b21ce7b31b25b804a138f37c1212bc',
    '3eff4884-2c42-48e7-a617-7f664489df23', '9a21d318-e5f3-4087-8602-24d737a5ecea', 'details.manifest_deleted true', 'stopped 19:20:42Z',
    'Production acceptance: not reported by the owner when this was recorded']) assert.ok(applied.one_shot_note.includes(text), text);
  for (const text of ['7b20fee6-1b9b-4dec-bc6f-e84c48299649', '7f67d685-aa80-4c67-bb8c-ca1276460f87', 'c8dbc5e2-5d92-4106-80ba-2cbc31e1a6ad', '2b9e6286-8b03-4c3a-b964-5e82d60818e7', 'cut by SSM at 24000 characters', 'read back whole']) {
    assert.ok(pin.production_evidence['2026-12-05 apply'].includes(text), text);
  }
  assert.equal(pin.expected_live_definition_sha256, PRODUCTION_PRE);
  assert.equal(PRODUCTION_PRE, DERIVED_PRE);
  assert.equal(pin.expected_live_definition_sha256, staging.expected_live_definition_sha256);
  assert.notEqual(pin.expected_live_definition_sha256, pin.intended_replacement_sha256);
  assert.equal(pin.production_inspect.status, 'recorded');
  assert.equal(pin.production_inspect.date, '2026-12-05');
  assert.equal(pin.production_inspect.live_definition_sha256, PRODUCTION_PRE);
  assert.equal(pin.production_inspect.ssm_command_id, 'e3b01e1a-87e2-4c10-a97b-9cb7a2d1ff5f');
  assert.equal(pin.production_inspect.source_commit, '0664cd620ac16dd8c40a835c1e143cc184818805');
  assert.equal(pin.production_inspect.read_only, true);
  assert.equal(pin.production_inspect.connected_as, 'checksops_admin');
  assert.equal(pin.production_inspect.apply_preconditions_met, false);
  assert.deepEqual(pin.production_inspect.precondition_failures, []);
  for (const text of ['d0bfacd3627f062413fbb2af3106b816d99e91a9aa729624a7222e06cf72b025', 'run 47556607412',
    'prerequisites_missing [], predecessors { sql176: true, sql180: true }, successors_applied [], precondition_failures []', 'already_applied false',
    'ok true, read_only true, source_ok true, current_user, session_user and admin_login checksops_admin, pin_execute false, predecessors_applied true',
    'aws_push_outstanding_daily() and public.push_outstanding_runs absent',
    'definer_writes device_push_tokens, tenant_users, tenants, claims, check_intake_items, check_payees, shared_checks and claim_settlements ok',
    'definer_can_write_relations', DERIVED_PRE]) {
    assert.ok(pin.production_inspect.note.includes(text), text);
  }
  assert.match(pin.production_inspect.note, /If already_applied is true, prerequisites_missing is not \[\] or precondition_failures is not \[\], stop/);
  assert.ok(pin.production_inspect.note.includes(' Earlier: Pending: no release-engine production inspect has been run for SQL 181 yet'));
  assert.deepEqual([pin.staging_acceptance.ok, pin.staging_acceptance.reference], [true, STAGING_ACCEPTANCE_REF]);
  assert.match(pin.staging_acceptance.basis, /^Guarded staging SQL executor apply of sql181-push-outstanding-reminders, run 47548632881/);
  assert.match(pin.staging_acceptance.basis, /wave 73/);
  assert.match(pin.staging_acceptance.basis, /deploy run 47548310726/);
  assert.match(pin.staging_acceptance.basis, /read-live run 47546582009/);
  assert.ok(pin.staging_acceptance.basis.includes(`before ${PRODUCTION_PRE}, after ${pin.intended_replacement_sha256} == intended`));
  assert.match(pin.staging_acceptance.basis, /Read-live run 47548909306 then reported already_applied true/);
  assert.match(pin.staging_acceptance.basis, /Production's pre-state \(production_inspect\) equals staging's/);
  assert.deepEqual(Object.keys(pin.staging_acceptance).sort(), ['basis', 'ok', 'reference']);
  assert.equal(pin.filename, SQL181_FILE);
  assert.equal(pin.source_sha256, staging.source_sha256);
  assert.equal(pin.staging_pin_commit, staging.commit);
  assert.equal(pin.intended_replacement_sha256, staging.intended_replacement_sha256);
  assert.equal(pin.intended_post_state.fingerprint, pin.intended_replacement_sha256);
  assert.equal(pin.intended_replacement_sha256, releaseIntendedHash(KEY, fs.readFileSync(path.join(ROOT, SQL181_FILE), 'utf8')));
  assert.deepEqual(pin.function_identities, FUNCTIONS);
  assert.deepEqual(pin.function_identities, [...staging.function_identities]);
  assert.deepEqual(pin.predecessors, ['sql176', 'sql180']);
  assert.deepEqual(pin.predecessors, RELEASE_SQL_SPECS[KEY].predecessors);
  assert.equal(pin.authorization_phrase, 'REMIND_OUTSTANDING_FUNDS');
  for (const k of ['admin_login', 'rds_identifier', 'rds_host', 'admin_secret_arn']) assert.equal(pin[k], SQL96_PIN[k], k);
  assert.equal(pin.tooling.status, 'built');
  assert.equal(pin.tooling.production_tool, RELEASE_PRODUCTION[KEY].cli);
  assert.equal(pin.tooling.production_tool, 'scripts/deployment-guard/sql181-push-outstanding-reminders-production-apply.mjs');
  assert.equal(pin.tooling.staging_workflow_choice, RELEASE_SQL_SPECS[KEY].choice);
  assert.equal(pin.tooling.one_shot_migration, KEY);
  assert.equal(pin.tooling.runbook, 'ops/production-sql-181-apply.md');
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
  assert.equal(tool.allowed_key, 'sql181_production_apply_allowed');
  assert.equal(tool.runs_before, undefined);
  assert.equal(tool.inspect_requires, undefined);
  assert.doesNotMatch(JSON.stringify(tool), /[0-9a-f]{64}/);
  const rows = JSON.stringify(readJson('ops/deployment-guard/bypass-inventory.json'));
  assert.match(rows, /"path":"scripts\/deployment-guard\/sql181-push-outstanding-reminders-production-apply\.mjs","classification":"GUARDED","capabilities":\["sql181-production-apply"\]/);
  assert.match(rows, /sql178, sql179, sql180, sql181, sql182, sql183, sql184, sql185, sql186, sql187, sql188, sql189, sql190, sql191, sql192, sql193, sql194, sql195, sql196, sql197, sql198, sql199, sql200, sql201, sql202, sql203, sql204, sql205, sql206, sql207, sql209, sql211\)/);
  const scripts = readJson('package.json').scripts;
  const workflow = fs.readFileSync(path.join(ROOT, '.github/workflows/deployment-guard.yml'), 'utf8');
  for (const name of ['aws/tests/release-sql181-executor.test.mjs', 'aws/tests/release-sql181-production-apply.test.mjs', 'aws/tests/sql181-push-outstanding-reminders-pg.test.mjs']) {
    assert.ok(scripts['test:deployment-guard'].includes(name), name);
    assert.ok(workflow.includes(name), name);
  }
});

test('order: predecessors SQL 176 and SQL 180; SQL 176\'s aws_push_outbox_claim replaced in place (supersedes SQL 176); one table and three owner-only functions; no overlay plan entry; the runbook, one-shot doc and README name it', () => {
  const spec = RELEASE_SQL_SPECS[KEY];
  assert.deepEqual(spec.predecessors, ['sql176', 'sql180']);
  assert.deepEqual(spec.supersedes, ['sql176']);
  for (const absent of ['refuse_after', 'runs_before', 'production_only', 'production_noop']) assert.equal(spec[absent], undefined, absent);
  assert.deepEqual(spec.functions.map((f) => [f.identity, f.acl]), FUNCTIONS.map((f) => [f, f === CLAIM ? ['checksops EXECUTE', 'owner EXECUTE'] : ['owner EXECUTE']]));
  // The claim is SQL 176's, with SQL 176's ACL and result; SQL 176 is applied in production and its pin is retired.
  assert.deepEqual(RELEASE_SQL_SPECS.sql176.functions.find((f) => f.identity === CLAIM), spec.functions.find((f) => f.identity === CLAIM));
  const sql176 = loadReleaseProductionPin('sql176', ROOT);
  assert.equal(sql176.execute, false);
  assert.equal(sql176.applied.result, 'applied');
  assert.deepEqual(spec.tables.map((t) => [t.name, t.rls, t.forced, t.acl]), [['public.push_outstanding_runs', true, false, []]]);
  assert.deepEqual(spec.definer_writes, ['public.device_push_tokens', 'public.tenant_users', 'public.tenants', 'public.claims',
    'public.check_intake_items', 'public.check_payees', 'public.shared_checks', 'public.claim_settlements']);
  for (const absent of ['triggers', 'altered_relations', 'policies', 'views', 'table_privileges', 'column_acl', 'dropped_functions', 'acl_functions', 'indexes', 'added_columns', 'constraints', 'altered_columns', 'dropped_triggers', 'dropped_policies']) {
    assert.equal(spec[absent], undefined, absent);
  }
  // No other release migration names a new function or the table; only SQL 176 defines the claim. SQL 191 (predecessor
  // and superseded SQL 181) replaces the scan and names SQL 181's objects among its prerequisites.
  assert.deepEqual(RELEASE_SQL_SPECS.sql191.predecessors, [KEY]);
  assert.deepEqual(RELEASE_SQL_SPECS.sql191.supersedes, [KEY]);
  assert.deepEqual(RELEASE_SQL_SPECS.sql191.functions.map((f) => [f.identity, f.acl]), [['public.aws_push_outstanding_scan(timestamp with time zone)', ['owner EXECUTE']]]);
  for (const key of Object.keys(RELEASE_SQL_SPECS).filter((k) => k !== KEY && k !== 'sql191')) {
    const other = RELEASE_SQL_SPECS[key];
    for (const name of ['aws_push_claim_customer', 'aws_push_outstanding_scan', 'aws_push_outstanding_daily', 'push_outstanding_runs']) {
      assert.ok(!JSON.stringify(other).includes(name), `${key} ${name}`);
    }
    assert.ok(!(other.functions || []).some((f) => f.identity === CLAIM) || key === 'sql176', `${key} ${CLAIM}`);
  }
  assert.match(COMMITTED.order_note, /^Predecessors SQL 176 and SQL 180; supersedes SQL 176 \(owner 2026-12-05/);
  for (const text of ['sql181_prerequisite_missing', 'sql181_unexpected_table', 'functions_owned_by_login', 'definer_can_write_relations',
    'No refuse_after is added to SQL 176 or SQL 180', 'No API, Lambda or SPA change is part of this pin', 'does not depend on the time of day',
    DERIVED_PRE, STAGING[KEY].superseded_intended_sha256.sql176, STAGING.sql180.superseded_intended_sha256.sql176]) {
    assert.ok(COMMITTED.order_note.includes(text), text);
  }
  // Nothing in the overlay plan waits on SQL 181.
  const plan = readJson('ops/deployment-guard/production-api-overlay-plan.json');
  assert.equal(plan.sql_prerequisites?.[SQL181_FILE], undefined);
  assert.doesNotMatch(JSON.stringify(plan), /181_push_outstanding_reminders/);
  const runbook = fs.readFileSync(path.join(ROOT, COMMITTED.tooling.runbook), 'utf8');
  for (const value of [COMMITTED.intended_replacement_sha256, COMMITTED.source_sha256, DERIVED_PRE, 'REMIND_OUTSTANDING_FUNDS']) {
    assert.ok(runbook.includes(value), value);
  }
  assert.ok(runbook.includes("**Status:** applied in staging (wave 73, 2026-12-05, apply run 47548632881); staging acceptance: the staging apply under the owner's run approval (\"Proceed with the SQL 181 staging steps\"); applied to production (2026-12-05); the production pin is retired (`execute: false`)."));
  assert.match(runbook, /\*\*Production apply \(2026-12-05\)\.\*\* /);
  assert.match(runbook, /\*\*The apply output was read back from the runner\.\*\* /);
  assert.match(runbook, /\*\*Production inspect \(2026-12-05\)\.\*\* Read-only `--inspect`/);
  const oneShot = fs.readFileSync(path.join(ROOT, 'ops/production-sql-one-shot.md'), 'utf8');
  assert.match(oneShot, /\| `sql181` \|/);
  assert.match(oneShot, /`sql179`, `sql180`, `sql181`, `sql182`, `sql183`, `sql184`, `sql185`, `sql186`, `sql187`, `sql188`, `sql189`, `sql190`, `sql191`, `sql192`, `sql193`, `sql194`, `sql195`, `sql196`, `sql197`, `sql198`, `sql199`, `sql200`, `sql201`, `sql202`, `sql203`, `sql204`, `sql205`, `sql206`, `sql207`, `sql209`, `sql211`\) \|/);
  assert.match(fs.readFileSync(path.join(ROOT, 'ops/deployment-guard/README.md'), 'utf8'), /sql181-push-outstanding-reminders-production-apply\.mjs --inspect/);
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
  const AUTHORIZED = Object.freeze({ ...COMMITTED, execute: true, authorization: 'Owner approved 2026-12-05 (test copy of the execute-authorized pin before its record-and-retire change)' });
  assert.equal((await executeReleaseProductionApply(KEY, manifest(COMMITTED), { root: ROOT, connect: neverConnect, consumedPath: consumedPath() })).ok, false);
  const committedOk = await evaluateReleaseProductionApply(KEY, manifest(AUTHORIZED), { root: ROOT, pin: AUTHORIZED });
  assert.equal(committedOk.ok, true, JSON.stringify(committedOk));
  assert.equal(committedOk.details.sql181_production_apply_allowed, true);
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
  assert.equal(allowed.details.sql181_production_apply_allowed, true);
  assert.equal((await precheckReleaseProductionApply(KEY, manifest(pin), { root: ROOT, pin, connect: neverConnect, consumedPath: consumedPath() })).ok, true);
  const otherLive = { ...manifest(pin), expected_live_definition_sha256: 'f'.repeat(64), live_definition_sha256: 'f'.repeat(64) };
  assert.equal((await evaluateReleaseProductionApply(KEY, otherLive, { root: ROOT, pin })).code, CODES.SQL_COLLISION);
  const otherStaging = { ...manifest(pin), staging_acceptance: { ok: true, reference: 'https://example.invalid/x' } };
  assert.equal((await evaluateReleaseProductionApply(KEY, otherStaging, { root: ROOT, pin })).code, CODES.PRODUCTION_APPROVAL_REQUIRED);
  // SQL 180's phrase does not authorize SQL 181.
  assert.equal((await precheckReleaseProductionApply(KEY, { ...manifest(pin), authorization_phrase: 'NAME_PUSH_NOTIFICATIONS' }, { root: ROOT, pin, consumedPath: consumedPath() })).code, CODES.PRODUCTION_APPROVAL_REQUIRED);
  const off = approved({ execute: false });
  const ctx = { root: ROOT, pin: off, connect: neverConnect, consumedPath: consumedPath() };
  assert.equal((await precheckReleaseProductionApply(KEY, manifest(off), ctx)).code, CODES.GUARD_APPLY_FORBIDDEN);
  assert.equal((await executeReleaseProductionApply(KEY, manifest(off), ctx)).code, CODES.GUARD_APPLY_FORBIDDEN);
  // A tampered file hash is a reconciliation stop.
  assert.equal(readPinnedReleaseSql(KEY, ROOT, { ...COMMITTED, source_sha256: 'f'.repeat(64) }).code, CODES.SQL_COLLISION);

  // CLI: --apply with the committed pin, read from disk, and a manifest on another pre-state refuses without connecting
  // or spending a receipt; credential flags are refused.
  const file = path.join(os.tmpdir(), `sql181-cli-${process.pid}.json`);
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
