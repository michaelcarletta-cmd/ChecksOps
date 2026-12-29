/**
 * Production tool for SQL 176 (scripts/deployment-guard/sql176-push-notification-outbox-production-apply.mjs on
 * lib/release-sql-production-apply.mjs and lib/release-sql-production-cli.mjs). The queue of app push notifications and
 * what fills it. Owner 2026-11-19, decisions 2026-12-03: phone notifications when a signature is received, funds are
 * disbursed or received, the wallet changes, or a message arrives, to everyone in the company that owns the check or
 * transfer except the person who did it.
 * release-sql90-97-production-apply.test.mjs runs every release key (SQL 176 included) through the shared refusals; this
 * file covers SQL 176's own:
 *
 *   - the pin has the release pin shape; it was execute-authorized (owner-approved pin change of 2026-12-03, #2159), is
 *     applied (2026-12-03, "Run the SQL 176 production apply, QUEUE_PUSH_NOTIFICATIONS") and retired (execute false, the
 *     apply run recorded in applied), with the
 *     recorded production pre-state (read-only inspect SSM 8b709132; the derived pre-state) and the staging apply from
 *     the same pre-state (run 47102815772) as its acceptance; it is in step with the staging pin, the one-shot, the
 *     bypass inventory and the test lists;
 *   - predecessor SQL 171 (device_push_tokens), supersedes nothing; one new table, eleven functions and five triggers on
 *     existing tables; the overlay plan holds only the DB validator on it; the runbook, one-shot doc and README name it;
 *   - the pending (pre-authorization) pin refuses before connecting; the committed pin allows only the manifest bound
 *     to its recorded pre-state; an approved, accepted copy evaluates for the manifest built from it,
 *     and refuses with execute false, another live hash, another staging reference or a wrong phrase; the CLI spends no
 *     receipt.
 * The behavior on PostgreSQL 16 is aws/tests/sql176-push-notification-outbox-pg.test.mjs; the executor path is
 * aws/tests/release-sql176-executor.test.mjs.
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
import { main } from '../../scripts/deployment-guard/sql176-push-notification-outbox-production-apply.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '../..');
const KEY = 'sql176';
const SQL176_FILE = 'aws/workflows/sql/176_push_notification_outbox.sql';
const FUNCTIONS = Object.freeze([
  'public.aws_push_enqueue(text, text, uuid, uuid, uuid, text, text, jsonb, text, uuid, text)',
  'public.aws_push_money_text(bigint)',
  'public.aws_push_actor()',
  'public.aws_push_on_endorsement_signed()',
  'public.aws_push_on_signer_signed()',
  'public.aws_push_on_transfer_status()',
  'public.aws_push_on_check_message()',
  'public.aws_push_on_shared_check_message()',
  'public.aws_push_outbox_claim(integer)',
  'public.aws_push_outbox_finish(uuid, integer, integer, text)',
  'public.aws_push_remove_tokens(text[])',
]);
const SENDER = FUNCTIONS.slice(8);
const TRIGGER_TABLES = ['public.check_endorsements', 'public.signature_signers', 'public.payment_transfers', 'public.check_messages', 'public.shared_check_messages'];
/** The expected pre-state: everything SQL 176 creates absent. */
const DERIVED_PRE = releaseStateHash(KEY, {});
const COMMITTED = loadReleaseProductionPin(KEY, ROOT);
const SQL96_PIN = loadReleaseProductionPin('sql96', ROOT);
const STAGING_REF = 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/0000000000';
const PRE = 'e'.repeat(64);
// SQL 176's recorded production pre-state (read-only inspect of 2026-12-03, SSM 8b709132, main e0a870d1b): everything SQL 176
// creates absent, the derived pre-state.
const PRODUCTION_PRE = 'dafeadedd32f6cf48d289aec3bc99a9b0455766fbe1c8fb206d3b9b60383756f';
// The guarded staging apply from the same pre-state.
const STAGING_ACCEPTANCE_REF = 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/47102815772';
// The owner's words for SQL 176, quoted in the authorization.
const OWNER_WORDS = Object.freeze(['"update the staging executor for SQL 176"', '"run the staging read-live for SQL 176"', '"run the SQL 176 staging apply"', '"the SQL 176 production inspect"', '"I approve the SQL 176 production apply"']);
const readJson = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
const keyPaths = (o, p = '') => Object.entries(o).flatMap(([k, v]) => (v && typeof v === 'object' && !Array.isArray(v) ? keyPaths(v, `${p}${k}.`) : [`${p}${k}`]));
const neverConnect = async () => { throw new Error('should-not-connect'); };
const consumedPath = () => path.join(os.tmpdir(), `sql176-prod-consumed-${process.pid}-${Math.random().toString(16).slice(2)}.json`);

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

test('pin: the release pin shape, applied and retired (owner approved 2026-12-03 on the staging apply; applied 2026-12-03), in step with the staging pin, the one-shot, the inventory and the test lists', () => {
  const pin = COMMITTED;
  const staging = STAGING[KEY];
  const shape = new Set(keyPaths(SQL96_PIN).filter((k) => !/^(applied|production_evidence)(\.|$)/.test(k)));
  assert.deepEqual([...shape].filter((k) => !keyPaths(pin).includes(k)), [], 'lacks the engine pin shape');
  // The record-and-retire change adds applied and production_evidence on top of the engine pin shape.
  assert.deepEqual(keyPaths(pin).filter((k) => !shape.has(k) && !/^(applied|production_evidence)(\.|$)/.test(k)), []);
  assert.equal(pin.id, RELEASE_SQL_SPECS[KEY].production_pin_rel.split('/').pop().replace(/\.json$/, ''));
  assert.equal(pin.migration, KEY);
  // Owner-approved pin change of 2026-12-03: the read-only production inspect (SSM 8b709132, main e0a870d1b) recorded as
  // the pre-state; the staging apply (run 47102815772, from the same pre-state) as the acceptance.
  // Then applied 2026-12-03 under the owner's own words for that run, and retired.
  assert.equal(pin.execute, false);
  assert.match(pin.authorization, /^Applied to production on 2026-12-03; execute is false again/);
  for (const words of [...OWNER_WORDS, '"Merge 2159"', '"Run the SQL 176 production apply, QUEUE_PUSH_NOTIFICATIONS"']) assert.ok(pin.authorization.includes(words), words);
  assert.ok(pin.authorization.includes('#2159'));
  const applied = pin.applied;
  assert.deepEqual([applied.date, applied.result, applied.apply_ssm_command_id, applied.inspect_ssm_command_id, applied.post_apply_inspect_ssm_command_id, applied.one_shot_run_id, applied.one_use_id, applied.one_use_id_consumed, applied.owner_approval],
    ['2026-12-03', 'applied', 'd9476ad4-0f1e-4b83-afb0-b15ea99891b6', 'a0d0321f-6626-4dd7-bab1-a2d1437bb109', '3bdf343f-6ba0-4dec-b548-f4d455e38282', '5820d57a-db06-4a72-9934-58afa470666f', 'sql176-prod-48ffc7f9-ff40-48d4-8d67-82bb6fd9fa09', true, 'Run the SQL 176 production apply, QUEUE_PUSH_NOTIFICATIONS']);
  assert.ok(applied.owner_approval.includes(pin.authorization_phrase));
  assert.equal(applied.workstream_id, 'prod-sql176-push-notification-outbox-20261203');
  assert.equal(applied.source_commit, 'e6843607fbb10f0a2613ea4c0f580e712d572b4a');
  assert.equal(applied.source_tarball.sha256, 'bbb34aed010943e41f050fac22610c568228aafa0a25f88157b00796453dc48f');
  assert.match(applied.source_staged_by, /^sql53-temporary-transfer\.yml run 47178865333 /);
  assert.equal(applied.migration_source_sha256, pin.source_sha256);
  assert.equal(applied.manifest_sha256, '79f9948eecbe46a94946c26224a9ca91ceba7e6b16e96f6d12134a3d594d1bbf');
  assert.deepEqual(applied.steps, ['pin', 'source', 'inspect', 'contracts', 'manifest', 'source-recheck-before-preflight', 'preflight', 'evaluate', 'source-recheck-before-apply', 'apply', 'post-apply-inspect']);
  assert.deepEqual(Object.keys(applied.contract_results), ['claim-ledger', 'tenant-isolation', 'financial-write-protections']);
  for (const c of Object.values(applied.contract_results)) assert.equal(c.ok, true);
  assert.equal(applied.pre_apply_inspect.live_definition_sha256, PRODUCTION_PRE);
  assert.equal(applied.pre_apply_inspect.live_matches_expected, true);
  assert.deepEqual(applied.pre_apply_inspect.precondition_failures, []);
  assert.deepEqual(applied.pre_apply_inspect.predecessors, { sql171: true });
  assert.equal(applied.receipt.before_hash, pin.expected_live_definition_sha256);
  assert.equal(applied.receipt.after_hash, pin.intended_replacement_sha256);
  assert.equal(applied.receipt.result, 'applied');
  assert.equal(applied.receipt.staging_acceptance, pin.staging_acceptance.reference);
  assert.equal(applied.post_apply_inspect.already_applied, true);
  assert.equal(applied.post_apply_inspect.live_definition_sha256, pin.intended_replacement_sha256);
  assert.deepEqual(applied.post_apply_inspect.precondition_failures, []);
  const after = applied.post_apply_inspect.release_sql_inspect;
  assert.deepEqual(after.functions, FUNCTIONS.map((name) => ({ name: name.replace(/^public\./, ''), state: 'intended' })));
  assert.deepEqual(after.tables.map((t) => [t.name, t.state, t.rls, t.policy_count]), [['push_outbox', 'intended', true, 0]]);
  assert.deepEqual(after.triggers.map((t) => t.state), ['intended', 'intended', 'intended', 'intended', 'intended']);
  assert.deepEqual(after.function_acl.map((f) => f.acl), FUNCTIONS.map((name) => (SENDER.includes(name) ? ['checksops EXECUTE', 'owner EXECUTE'] : ['owner EXECUTE'])));
  assert.deepEqual(applied.receipt.release_sql_inspect, after);
  // SSM returned only the first 24000 characters of the apply stdout; the whole output was kept on the runner and read back.
  for (const text of ['d9476ad4-0f1e-4b83-afb0-b15ea99891b6', 'a0d0321f-6626-4dd7-bab1-a2d1437bb109', '3bdf343f-6ba0-4dec-b548-f4d455e38282', 'transfer run 47178865333', '20bd76654fab4388a4554c448811fac59c79e7ff85cebd770ddd00688ace94a0',
    '42694 bytes', 'So the whole output was observed', 'details.manifest_deleted true', 'AmazonInspector2-ConfigureInspectorSsmPlugin', 'Production acceptance: not reported by the owner when this was recorded']) assert.ok(applied.one_shot_note.includes(text), text);
  for (const text of ['d9476ad4-0f1e-4b83-afb0-b15ea99891b6', '5820d57a-db06-4a72-9934-58afa470666f', 'a0d0321f-6626-4dd7-bab1-a2d1437bb109', '3bdf343f-6ba0-4dec-b548-f4d455e38282', 'the whole output was kept on the runner and read back']) assert.ok(pin.production_evidence['2026-12-03 apply'].includes(text), text);
  assert.equal(pin.expected_live_definition_sha256, PRODUCTION_PRE);
  assert.equal(pin.expected_live_definition_sha256, DERIVED_PRE);
  assert.equal(pin.expected_live_definition_sha256, staging.expected_live_definition_sha256);
  assert.notEqual(pin.expected_live_definition_sha256, pin.intended_replacement_sha256);
  assert.equal(pin.production_inspect.status, 'recorded');
  assert.equal(pin.production_inspect.date, '2026-12-03');
  assert.equal(pin.production_inspect.live_definition_sha256, PRODUCTION_PRE);
  assert.equal(pin.production_inspect.ssm_command_id, '8b709132-d370-4138-bc6e-a95775766652');
  assert.equal(pin.production_inspect.source_commit, 'e0a870d1bf922bab4bd925807a300a06b6029284');
  assert.equal(pin.production_inspect.read_only, true);
  assert.equal(pin.production_inspect.connected_as, 'checksops_admin');
  assert.equal(pin.production_inspect.apply_preconditions_met, false);
  assert.deepEqual(pin.production_inspect.precondition_failures, []);
  for (const text of ['145ea4060d1228192c1c50a11d935fe33e3cf467580a3a469042870f8dd254b9', 'run 47175608117',
    'prerequisites_missing [], predecessors { sql171: true }, successors_applied [], precondition_failures []', 'already_applied false',
    'ok true, read_only true, source_ok true, current_user, session_user and admin_login checksops_admin, pin_execute false, predecessors_applied true',
    'the eleven functions, push_outbox and the five triggers absent',
    'definer_writes device_push_tokens, tenant_users, tenants, check_intake_items, signature_requests and shared_checks ok',
    'definer_can_write_relations', DERIVED_PRE]) {
    assert.ok(pin.production_inspect.note.includes(text), text);
  }
  assert.match(pin.production_inspect.note, /If already_applied is true, prerequisites_missing is not \[\] or precondition_failures is not \[\], stop/);
  assert.ok(pin.production_inspect.note.includes(' Earlier: Pending: no release-engine production inspect has been run for SQL 176 yet'));
  assert.deepEqual([pin.staging_acceptance.ok, pin.staging_acceptance.reference], [true, STAGING_ACCEPTANCE_REF]);
  assert.match(pin.staging_acceptance.basis, /^Guarded staging SQL executor apply of sql176-push-notification-outbox, run 47102815772/);
  assert.match(pin.staging_acceptance.basis, /wave 68/);
  assert.match(pin.staging_acceptance.basis, /deploy run 47097764473/);
  assert.match(pin.staging_acceptance.basis, /read-live run 47025002804/);
  assert.ok(pin.staging_acceptance.basis.includes(`before ${PRODUCTION_PRE}, after ${pin.intended_replacement_sha256} == intended`));
  assert.match(pin.staging_acceptance.basis, /Read-live run 47103302786 then reported already_applied true/);
  assert.match(pin.staging_acceptance.basis, /Production's pre-state \(production_inspect\) equals staging's/);
  assert.deepEqual(Object.keys(pin.staging_acceptance).sort(), ['basis', 'ok', 'reference']);
  assert.equal(pin.filename, SQL176_FILE);
  assert.equal(pin.source_sha256, staging.source_sha256);
  assert.equal(pin.staging_pin_commit, staging.commit);
  assert.equal(pin.intended_replacement_sha256, staging.intended_replacement_sha256);
  assert.equal(pin.intended_post_state.fingerprint, pin.intended_replacement_sha256);
  assert.equal(pin.intended_replacement_sha256, releaseIntendedHash(KEY, fs.readFileSync(path.join(ROOT, SQL176_FILE), 'utf8')));
  assert.deepEqual(pin.function_identities, FUNCTIONS);
  assert.deepEqual(pin.function_identities, [...staging.function_identities]);
  assert.deepEqual(pin.predecessors, ['sql171']);
  assert.deepEqual(pin.predecessors, RELEASE_SQL_SPECS[KEY].predecessors);
  assert.equal(pin.authorization_phrase, 'QUEUE_PUSH_NOTIFICATIONS');
  for (const k of ['admin_login', 'rds_identifier', 'rds_host', 'admin_secret_arn']) assert.equal(pin[k], SQL96_PIN[k], k);
  assert.equal(pin.tooling.status, 'built');
  assert.equal(pin.tooling.production_tool, RELEASE_PRODUCTION[KEY].cli);
  assert.equal(pin.tooling.production_tool, 'scripts/deployment-guard/sql176-push-notification-outbox-production-apply.mjs');
  assert.equal(pin.tooling.staging_workflow_choice, RELEASE_SQL_SPECS[KEY].choice);
  assert.equal(pin.tooling.one_shot_migration, KEY);
  assert.equal(pin.tooling.runbook, 'ops/production-sql-176-apply.md');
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
  assert.equal(tool.allowed_key, 'sql176_production_apply_allowed');
  assert.equal(tool.runs_before, undefined);
  assert.equal(tool.inspect_requires, undefined);
  assert.doesNotMatch(JSON.stringify(tool), /[0-9a-f]{64}/);
  const rows = JSON.stringify(readJson('ops/deployment-guard/bypass-inventory.json'));
  assert.match(rows, /"path":"scripts\/deployment-guard\/sql176-push-notification-outbox-production-apply\.mjs","classification":"GUARDED","capabilities":\["sql176-production-apply"\]/);
  assert.match(rows, /sql173, sql174, sql175, sql176, sql177, sql178, sql179, sql180, sql181, sql182, sql183, sql184, sql185, sql186, sql187, sql188, sql189, sql190, sql191, sql192, sql193, sql194, sql195, sql196, sql197, sql198, sql199, sql200, sql201, sql202, sql203, sql204, sql205, sql206, sql207, sql209, sql211\)/);
  const scripts = readJson('package.json').scripts;
  const workflow = fs.readFileSync(path.join(ROOT, '.github/workflows/deployment-guard.yml'), 'utf8');
  for (const name of ['aws/tests/release-sql176-executor.test.mjs', 'aws/tests/release-sql176-production-apply.test.mjs', 'aws/tests/sql176-push-notification-outbox-pg.test.mjs']) {
    assert.ok(scripts['test:deployment-guard'].includes(name), name);
    assert.ok(workflow.includes(name), name);
  }
});

test('order: predecessor SQL 171 (device_push_tokens), supersedes nothing; one table, eleven functions and five triggers on existing tables; the overlay plan holds only the DB validator on it; the runbook, one-shot doc and README name it', () => {
  const spec = RELEASE_SQL_SPECS[KEY];
  assert.deepEqual(spec.predecessors, ['sql171']);
  for (const absent of ['supersedes', 'refuse_after', 'runs_before', 'production_only', 'production_noop']) assert.equal(spec[absent], undefined, absent);
  assert.deepEqual(spec.functions.map((f) => [f.identity, f.acl]), FUNCTIONS.map((f) => [f, SENDER.includes(f) ? ['checksops EXECUTE', 'owner EXECUTE'] : ['owner EXECUTE']]));
  // SQL 171 is applied in production and its pin is retired.
  const sql171 = loadReleaseProductionPin('sql171', ROOT);
  assert.equal(sql171.execute, false);
  assert.equal(sql171.applied.result, 'applied');
  assert.deepEqual(spec.tables.map((t) => t.name), ['public.push_outbox']);
  assert.deepEqual(spec.triggers.map((tr) => tr.table), TRIGGER_TABLES);
  assert.deepEqual(spec.altered_relations, TRIGGER_TABLES);
  assert.deepEqual(spec.definer_writes, ['public.device_push_tokens', 'public.tenant_users', 'public.tenants', 'public.check_intake_items',
    'public.signature_requests', 'public.shared_checks']);
  // No other release migration names the table, a function or a trigger of SQL 176, except SQL 180 and SQL 181: each
  // requires the table and SQL 176's functions and replaces some in place (supersedes SQL 176; their own tests are
  // aws/tests/release-sql180-*.test.mjs and release-sql181-*.test.mjs): SQL 180 the five trigger functions, SQL 181
  // aws_push_outbox_claim. Neither defines push_outbox or any of SQL 176's triggers.
  const sql180 = RELEASE_SQL_SPECS.sql180;
  assert.deepEqual(sql180.supersedes, [KEY]);
  assert.deepEqual(sql180.functions.map((f) => f.identity).filter((f) => FUNCTIONS.includes(f)), FUNCTIONS.slice(3, 8));
  assert.equal(sql180.tables, undefined);
  for (const tr of spec.triggers) assert.ok(!(sql180.triggers || []).some((t) => t.name === tr.name), tr.name);
  const sql181 = RELEASE_SQL_SPECS.sql181;
  assert.deepEqual(sql181.supersedes, [KEY]);
  assert.deepEqual(sql181.functions.map((f) => f.identity).filter((f) => FUNCTIONS.includes(f)), ['public.aws_push_outbox_claim(integer)']);
  assert.ok(!sql181.tables.some((t) => t.name === 'public.push_outbox'));
  for (const tr of spec.triggers) assert.ok(!(sql181.triggers || []).some((t) => t.name === tr.name), tr.name);
  // SQL 191 (SQL 181's scan replaced) requires push_outbox, aws_push_enqueue and aws_push_money_text and defines none of
  // SQL 176's objects; it supersedes SQL 181, not SQL 176.
  const sql191 = RELEASE_SQL_SPECS.sql191;
  assert.deepEqual(sql191.supersedes, ['sql181']);
  assert.deepEqual(sql191.functions.map((f) => f.identity).filter((f) => FUNCTIONS.includes(f)), []);
  assert.equal(sql191.tables, undefined);
  assert.equal(sql191.triggers, undefined);
  for (const name of ['public.push_outbox', 'public.aws_push_enqueue(text, text, uuid, uuid, uuid, text, text, jsonb, text, uuid, text)', 'public.aws_push_money_text(bigint)']) {
    assert.ok(sql191.prerequisites.includes(name), name);
  }
  for (const key of Object.keys(RELEASE_SQL_SPECS).filter((k) => k !== KEY && k !== 'sql180' && k !== 'sql181' && k !== 'sql191')) {
    const other = JSON.stringify(RELEASE_SQL_SPECS[key]);
    for (const name of ['push_outbox', ...FUNCTIONS.map((f) => /^public\.([a-z_]+)\(/.exec(f)[1]), ...spec.triggers.map((tr) => tr.name)]) {
      assert.ok(!other.includes(name), `${key} ${name}`);
    }
  }
  assert.match(COMMITTED.order_note, /^Predecessor SQL 171 \(applied to production on 2026-11-19, pin retired\): SQL 176's claim function reads SQL 171's public\.device_push_tokens/);
  for (const text of ['sql176_prerequisite_missing', 'sql176_unexpected_table', 'created_tables_absent_or_intended', 'altered_relations_owned_by_login',
    'definer_can_write_relations', 'sql176_push_enqueue_failed', 'Nothing is sent by the file', 'No API, Lambda or SPA change is part of this pin', DERIVED_PRE]) {
    assert.ok(COMMITTED.order_note.includes(text), text);
  }
  // The sender is a later step. Only the DB validator waited on SQL 176 (2026-12-03, owner "Yes step 1"): its bytes justify
  // the five triggers by name (197); SQL 176 is recorded live in production (#2160) and in staging (staging-sql-live.json).
  // Since the SQL 180 validator plan (2026-12-06) the validator's row waits on SQL 180 instead (198; on SQL 187 since the SQL 187 validator plan, 2026-12-08, 199; on SQL 195 since the SQL 195 validator plan, 2026-12-15, 200), and nothing waits on SQL 176.
  const plan = readJson('ops/deployment-guard/production-api-overlay-plan.json');
  assert.equal(plan.sql_prerequisites?.[SQL176_FILE]?.verified_live, true);
  assert.ok(plan.sql_prerequisites[SQL176_FILE].evidence.includes('d9476ad4-0f1e-4b83-afb0-b15ea99891b6'));
  assert.deepEqual(Object.keys(plan.members).filter((m) => plan.members[m].sql_before === SQL176_FILE), []);
  assert.equal(plan.members['db-readonly-validate.mjs'].sql_before, 'aws/workflows/sql/204_claimtitan_note_outbox.sql');
  assert.equal(readJson('ops/deployment-guard/staging-sql-live.json').sql[SQL176_FILE].verified_live, true);
  const validator = fs.readFileSync(path.join(ROOT, 'aws/functions/api/db-readonly-validate.mjs'), 'utf8');
  assert.match(validator, /export const EXPECTED_PUBLIC_TRIGGERS = 201;/);
  for (const [table, name, fn] of [['check_endorsements', 'aws_push_endorsement_signed', 'aws_push_on_endorsement_signed'],
    ['signature_signers', 'aws_push_signer_signed', 'aws_push_on_signer_signed'], ['payment_transfers', 'aws_push_transfer_status', 'aws_push_on_transfer_status'],
    ['check_messages', 'aws_push_check_message', 'aws_push_on_check_message'], ['shared_check_messages', 'aws_push_shared_check_message', 'aws_push_on_shared_check_message']]) {
    assert.match(validator, new RegExp(`table: '${table}',\\n\\s+trigger: '${name}',\\n\\s+functionName: '${fn}'`));
  }
  const runbook = fs.readFileSync(path.join(ROOT, COMMITTED.tooling.runbook), 'utf8');
  for (const value of [COMMITTED.intended_replacement_sha256, COMMITTED.source_sha256, DERIVED_PRE, 'QUEUE_PUSH_NOTIFICATIONS']) {
    assert.ok(runbook.includes(value), value);
  }
  assert.match(runbook, /\*\*Status:\*\* applied in staging \(wave 68, 2026-12-03, apply run 47102815772\); staging acceptance: the staging apply under the owner's run approval \("run the SQL 176 staging apply"\); applied to production \(2026-12-03\); the production pin is retired \(`execute: false`\)\./);
  assert.match(runbook, /\*\*Production apply \(2026-12-03\)\.\*\* /);
  assert.match(runbook, /\*\*Production inspect \(2026-12-03\)\.\*\* Read-only `--inspect`/);
  assert.match(runbook, /the tool's own read-only inspect on the runner\n\s+\(`node scripts\/deployment-guard\/sql176-push-notification-outbox-production-apply\.mjs --inspect`/);
  const oneShot = fs.readFileSync(path.join(ROOT, 'ops/production-sql-one-shot.md'), 'utf8');
  assert.match(oneShot, /\| `sql176` \|/);
  assert.match(oneShot, /`sql174`, `sql175`, `sql176`, `sql177`, `sql178`, `sql179`, `sql180`, `sql181`, `sql182`, `sql183`, `sql184`, `sql185`, `sql186`, `sql187`, `sql188`, `sql189`, `sql190`, `sql191`, `sql192`, `sql193`, `sql194`, `sql195`, `sql196`, `sql197`, `sql198`, `sql199`, `sql200`, `sql201`, `sql202`, `sql203`, `sql204`, `sql205`, `sql206`, `sql207`, `sql209`, `sql211`\) \|/);
  assert.match(fs.readFileSync(path.join(ROOT, 'ops/deployment-guard/README.md'), 'utf8'), /sql176-push-notification-outbox-production-apply\.mjs --inspect/);
});

test('the pending (pre-authorization) pin refuses before connecting; the committed pin allows only its own manifest; execute false, other hashes and phrases refuse', async () => {
  // The pin before its owner-approved change: no pre-state, no owner approval, no staging acceptance.
  const PENDING = Object.freeze({ ...COMMITTED, authorization: 'pending', execute: false, expected_live_definition_sha256: null, staging_acceptance: { ok: false, reference: null, basis: 'Pending' } });
  const noPre = await evaluateReleaseProductionApply(KEY, manifest({ ...PENDING, expected_live_definition_sha256: PRE }), { root: ROOT, pin: PENDING });
  assert.equal(noPre.code, CODES.SQL_COLLISION);
  const withPre = { ...PENDING, expected_live_definition_sha256: PRE };
  // An execute-authorized copy of the committed (retired) pin allows only the manifest bound to its recorded pre-state; the
  // retired pin refuses before connecting.
  const AUTHORIZED = Object.freeze({ ...COMMITTED, execute: true, authorization: 'Owner approved 2026-12-03 (test copy of the execute-authorized pin before its record-and-retire change)' });
  assert.equal((await executeReleaseProductionApply(KEY, manifest(COMMITTED), { root: ROOT, connect: neverConnect, consumedPath: consumedPath() })).ok, false);
  const committedOk = await evaluateReleaseProductionApply(KEY, manifest(AUTHORIZED), { root: ROOT, pin: AUTHORIZED });
  assert.equal(committedOk.ok, true, JSON.stringify(committedOk));
  assert.equal(committedOk.details.sql176_production_apply_allowed, true);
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
  assert.equal(allowed.details.sql176_production_apply_allowed, true);
  assert.equal((await precheckReleaseProductionApply(KEY, manifest(pin), { root: ROOT, pin, connect: neverConnect, consumedPath: consumedPath() })).ok, true);
  const otherLive = { ...manifest(pin), expected_live_definition_sha256: 'f'.repeat(64), live_definition_sha256: 'f'.repeat(64) };
  assert.equal((await evaluateReleaseProductionApply(KEY, otherLive, { root: ROOT, pin })).code, CODES.SQL_COLLISION);
  const otherStaging = { ...manifest(pin), staging_acceptance: { ok: true, reference: 'https://example.invalid/x' } };
  assert.equal((await evaluateReleaseProductionApply(KEY, otherStaging, { root: ROOT, pin })).code, CODES.PRODUCTION_APPROVAL_REQUIRED);
  // SQL 175's phrase does not authorize SQL 176.
  assert.equal((await precheckReleaseProductionApply(KEY, { ...manifest(pin), authorization_phrase: 'ADD_TENANT_COMPANY_TYPE' }, { root: ROOT, pin, consumedPath: consumedPath() })).code, CODES.PRODUCTION_APPROVAL_REQUIRED);
  const off = approved({ execute: false });
  const ctx = { root: ROOT, pin: off, connect: neverConnect, consumedPath: consumedPath() };
  assert.equal((await precheckReleaseProductionApply(KEY, manifest(off), ctx)).code, CODES.GUARD_APPLY_FORBIDDEN);
  assert.equal((await executeReleaseProductionApply(KEY, manifest(off), ctx)).code, CODES.GUARD_APPLY_FORBIDDEN);
  // A tampered file hash is a reconciliation stop.
  assert.equal(readPinnedReleaseSql(KEY, ROOT, { ...COMMITTED, source_sha256: 'f'.repeat(64) }).code, CODES.SQL_COLLISION);

  // CLI: --apply with the committed pin, read from disk, and a manifest on another pre-state refuses without connecting
  // or spending a receipt; credential flags are refused.
  const file = path.join(os.tmpdir(), `sql176-cli-${process.pid}.json`);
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
