/**
 * Production tool for SQL 178 (scripts/deployment-guard/sql178-partner-shared-check-messages-production-apply.mjs on
 * lib/release-sql-production-apply.mjs and lib/release-sql-production-cli.mjs). A partner on a shared check can post
 * its own message to the check's thread. Owner 2026-12-04: "partners shared on a check cannot send a message . it says
 * new row violates row-level security policy for table "shared_check_messages"".
 * release-sql90-97-production-apply.test.mjs runs every release key (SQL 178 included) through the shared refusals; this
 * file covers SQL 178's own:
 *
 *   - the pin has the release pin shape; it was execute-authorized (owner-approved pin change of 2026-12-04, #2179), is
 *     applied (2026-12-04, "Run the SQL 178 production apply, ALLOW_PARTNER_MESSAGES") and retired (execute false,
 *     the apply run recorded in applied), with the
 *     recorded production pre-state (read-only inspect SSM 0e4f5679; the derived pre-state) and the staging apply from
 *     the same pre-state (run 47348466917) as its acceptance; it is in step with the staging pin, the one-shot, the
 *     bypass inventory and the test lists;
 *   - no predecessor, supersedes nothing; one INSERT policy on shared_check_messages, no function; no overlay plan
 *     entry; the runbook, one-shot doc and README name it;
 *   - the pending (pre-authorization) pin refuses before connecting; the committed pin allows only the manifest bound
 *     to its recorded pre-state; an approved, accepted copy evaluates for the manifest built from it,
 *     and refuses with execute false, another live hash, another staging reference or a wrong phrase; the CLI spends no
 *     receipt.
 * The behavior on PostgreSQL 16 is aws/tests/sql178-partner-shared-check-messages-pg.test.mjs; the executor path is
 * aws/tests/release-sql178-executor.test.mjs.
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
import { main } from '../../scripts/deployment-guard/sql178-partner-shared-check-messages-production-apply.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '../..');
const KEY = 'sql178';
const SQL178_FILE = 'aws/workflows/sql/178_partner_shared_check_messages.sql';
const TABLE = 'public.shared_check_messages';
const POLICY = 'aws_partner_insert_shared_check_messages';
/** The expected pre-state: the policy absent. */
const DERIVED_PRE = releaseStateHash(KEY, {});
const COMMITTED = loadReleaseProductionPin(KEY, ROOT);
const SQL96_PIN = loadReleaseProductionPin('sql96', ROOT);
const STAGING_REF = 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/0000000000';
const PRE = 'e'.repeat(64);
// SQL 178's recorded production pre-state (read-only inspect of 2026-12-04, SSM 0e4f5679, main a9aabd207): the policy absent,
// the derived pre-state.
const PRODUCTION_PRE = '2b528319daa5001c6cd56f179bcce73590d72ef074f9f5c7510951d649c737bd';
// The guarded staging apply from the same pre-state.
const STAGING_ACCEPTANCE_REF = 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/47348466917';
// The owner's words for SQL 178, quoted in the authorization.
const OWNER_WORDS = Object.freeze(['"SQL 178 staging work"', '"SQL 178 staging apply"', '"run the SQL 178 production inspect"', '"open the SQL 178 production pin PR"']);
const readJson = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
const keyPaths = (o, p = '') => Object.entries(o).flatMap(([k, v]) => (v && typeof v === 'object' && !Array.isArray(v) ? keyPaths(v, `${p}${k}.`) : [`${p}${k}`]));
const neverConnect = async () => { throw new Error('should-not-connect'); };
const consumedPath = () => path.join(os.tmpdir(), `sql178-prod-consumed-${process.pid}-${Math.random().toString(16).slice(2)}.json`);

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
  // Owner-approved pin change of 2026-12-04: the read-only production inspect (SSM 0e4f5679, main a9aabd207) recorded as
  // the pre-state; the staging apply (run 47348466917, from the same pre-state) as the acceptance.
  // Then applied 2026-12-04 under the owner's own words for that run, and retired.
  assert.equal(pin.execute, false);
  assert.match(pin.authorization, /^Applied to production on 2026-12-04; execute is false again/);
  for (const words of [...OWNER_WORDS, '"Merge 2179 when green"', '"Run the SQL 178 production apply, ALLOW_PARTNER_MESSAGES"']) assert.ok(pin.authorization.includes(words), words);
  assert.ok(pin.authorization.includes('#2179'));
  const applied = pin.applied;
  assert.deepEqual([applied.date, applied.result, applied.apply_ssm_command_id, applied.inspect_ssm_command_id, applied.post_apply_inspect_ssm_command_id, applied.one_shot_run_id, applied.one_use_id, applied.one_use_id_consumed, applied.owner_approval],
    ['2026-12-04', 'applied', '5142dba7-8082-4d7c-9828-9dd0300b447f', '7007eb5d-8ca7-4b5e-858d-88dc8cf94485', 'a76f9f6c-cfb7-4520-8950-d946c675eb44', '28eca934-11e2-42f7-9a46-e270ddc3e7d6', 'sql178-prod-e0b292b9-5b54-4a8d-b471-e86697f656f2', true, 'Run the SQL 178 production apply, ALLOW_PARTNER_MESSAGES']);
  assert.ok(applied.owner_approval.includes(pin.authorization_phrase));
  assert.equal(applied.workstream_id, 'prod-sql178-partner-shared-check-messages-20261204');
  assert.equal(applied.source_commit, '1b952b96fd790d7bebd278d8d930511104448ff0');
  assert.equal(applied.source_tarball.sha256, '5a60387760099d0fba3fb65a85890459e42704a6181d01c06a2ccc1a8a9b09bf');
  assert.match(applied.source_staged_by, /^sql53-temporary-transfer\.yml run 47356661705 /);
  assert.equal(applied.migration_source_sha256, pin.source_sha256);
  assert.equal(applied.manifest_sha256, '56bd02956a70eeefd1cc67db56d218e5b07f1c3cc504bbaec4f7b55b93cc2e7e');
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
  assert.deepEqual(after.policies, [{ name: `shared_check_messages ${POLICY}`, state: 'intended' }]);
  assert.deepEqual(after.policy_comments, [{ name: `shared_check_messages ${POLICY}`, present: true }]);
  assert.deepEqual([after.functions, after.tables, after.columns, after.constraints, after.triggers, after.function_acl], [[], [], [], [], [], []]);
  assert.deepEqual(applied.receipt.release_sql_inspect, after);
  for (const text of ['5142dba7-8082-4d7c-9828-9dd0300b447f', '7007eb5d-8ca7-4b5e-858d-88dc8cf94485', 'a76f9f6c-cfb7-4520-8950-d946c675eb44', 'transfer run 47356661705', '7eaf3aa960fc6446b21b46eabfdd8f15599593053f08c36147f4a245e98eca1f',
    '19328 bytes', 'So the whole output was observed', 'details.manifest_deleted true', 'stopped at 14:44:48Z (stopped 14:45:19Z)', 'Production acceptance: not reported by the owner when this was recorded']) assert.ok(applied.one_shot_note.includes(text), text);
  for (const text of ['5142dba7-8082-4d7c-9828-9dd0300b447f', '28eca934-11e2-42f7-9a46-e270ddc3e7d6', '7007eb5d-8ca7-4b5e-858d-88dc8cf94485', 'a76f9f6c-cfb7-4520-8950-d946c675eb44', 'The apply command\'s stdout came back whole']) assert.ok(pin.production_evidence['2026-12-04 apply'].includes(text), text);
  assert.equal(pin.expected_live_definition_sha256, PRODUCTION_PRE);
  assert.equal(pin.expected_live_definition_sha256, DERIVED_PRE);
  assert.equal(pin.expected_live_definition_sha256, staging.expected_live_definition_sha256);
  assert.notEqual(pin.expected_live_definition_sha256, pin.intended_replacement_sha256);
  assert.equal(pin.production_inspect.status, 'recorded');
  assert.equal(pin.production_inspect.date, '2026-12-04');
  assert.equal(pin.production_inspect.live_definition_sha256, PRODUCTION_PRE);
  assert.equal(pin.production_inspect.ssm_command_id, '0e4f5679-e0fa-46ac-b462-85e75ea25c2f');
  assert.equal(pin.production_inspect.source_commit, 'a9aabd2072ce9fe80c7af4250ca0346b8a76f559');
  assert.equal(pin.production_inspect.read_only, true);
  assert.equal(pin.production_inspect.connected_as, 'checksops_admin');
  assert.equal(pin.production_inspect.apply_preconditions_met, false);
  assert.deepEqual(pin.production_inspect.precondition_failures, []);
  for (const text of ['661e1eeaf30ad80d06f21c4c1ccfd44c0d6b7ea5e1dc14fae4826f3449c1b275', 'run 47349809914',
    'prerequisites_missing [], predecessors {}, successors_applied [], precondition_failures []', 'already_applied false',
    'ok true, read_only true, source_ok true, current_user, session_user and admin_login checksops_admin, pin_execute false, predecessors_applied true',
    'shared_check_messages_rls_enabled 1 and shared_check_messages_sender_columns_uuid 1', 'the policy absent', 'owned by checksops_admin', DERIVED_PRE]) {
    assert.ok(pin.production_inspect.note.includes(text), text);
  }
  assert.match(pin.production_inspect.note, /If already_applied is true, prerequisites_missing is not \[\] or precondition_failures is not \[\], stop/);
  assert.ok(pin.production_inspect.note.includes(' Earlier: Pending: no release-engine production inspect has been run for SQL 178 yet'));
  assert.deepEqual([pin.staging_acceptance.ok, pin.staging_acceptance.reference], [true, STAGING_ACCEPTANCE_REF]);
  assert.match(pin.staging_acceptance.basis, /^Guarded staging SQL executor apply of sql178-partner-shared-check-messages, run 47348466917/);
  assert.match(pin.staging_acceptance.basis, /wave 70/);
  assert.match(pin.staging_acceptance.basis, /deploy run 47347903877/);
  assert.match(pin.staging_acceptance.basis, /read-live run 47343411748/);
  assert.ok(pin.staging_acceptance.basis.includes(`before ${PRODUCTION_PRE}, after ${pin.intended_replacement_sha256} == intended`));
  assert.match(pin.staging_acceptance.basis, /Read-live run 47349082491 then reported already_applied true/);
  assert.match(pin.staging_acceptance.basis, /Production's pre-state \(production_inspect\) equals staging's/);
  assert.deepEqual(Object.keys(pin.staging_acceptance).sort(), ['basis', 'ok', 'reference']);
  assert.equal(pin.filename, SQL178_FILE);
  assert.equal(pin.source_sha256, staging.source_sha256);
  assert.equal(pin.staging_pin_commit, staging.commit);
  assert.equal(pin.intended_replacement_sha256, staging.intended_replacement_sha256);
  assert.equal(pin.intended_post_state.fingerprint, pin.intended_replacement_sha256);
  assert.equal(pin.intended_replacement_sha256, releaseIntendedHash(KEY, fs.readFileSync(path.join(ROOT, SQL178_FILE), 'utf8')));
  assert.deepEqual(pin.function_identities, []);
  assert.deepEqual(pin.function_identities, [...staging.function_identities]);
  assert.deepEqual(pin.predecessors, []);
  assert.deepEqual(pin.predecessors, RELEASE_SQL_SPECS[KEY].predecessors);
  assert.equal(pin.authorization_phrase, 'ALLOW_PARTNER_MESSAGES');
  for (const k of ['admin_login', 'rds_identifier', 'rds_host', 'admin_secret_arn']) assert.equal(pin[k], SQL96_PIN[k], k);
  assert.equal(pin.tooling.status, 'built');
  assert.equal(pin.tooling.production_tool, RELEASE_PRODUCTION[KEY].cli);
  assert.equal(pin.tooling.production_tool, 'scripts/deployment-guard/sql178-partner-shared-check-messages-production-apply.mjs');
  assert.equal(pin.tooling.staging_workflow_choice, RELEASE_SQL_SPECS[KEY].choice);
  assert.equal(pin.tooling.one_shot_migration, KEY);
  assert.equal(pin.tooling.runbook, 'ops/production-sql-178-apply.md');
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
  assert.equal(tool.allowed_key, 'sql178_production_apply_allowed');
  assert.equal(tool.runs_before, undefined);
  assert.equal(tool.inspect_requires, undefined);
  assert.doesNotMatch(JSON.stringify(tool), /[0-9a-f]{64}/);
  const rows = JSON.stringify(readJson('ops/deployment-guard/bypass-inventory.json'));
  assert.match(rows, /"path":"scripts\/deployment-guard\/sql178-partner-shared-check-messages-production-apply\.mjs","classification":"GUARDED","capabilities":\["sql178-production-apply"\]/);
  assert.match(rows, /sql175, sql176, sql177, sql178, sql179, sql180, sql181, sql182, sql183, sql184, sql185, sql186, sql187, sql188, sql189, sql190, sql191, sql192, sql193, sql194, sql195, sql196, sql197, sql198, sql199, sql200, sql201, sql202, sql203, sql204, sql205, sql206, sql207, sql209, sql211\)/);
  const scripts = readJson('package.json').scripts;
  const workflow = fs.readFileSync(path.join(ROOT, '.github/workflows/deployment-guard.yml'), 'utf8');
  for (const name of ['aws/tests/release-sql178-executor.test.mjs', 'aws/tests/release-sql178-production-apply.test.mjs', 'aws/tests/sql178-partner-shared-check-messages-pg.test.mjs']) {
    assert.ok(scripts['test:deployment-guard'].includes(name), name);
    assert.ok(workflow.includes(name), name);
  }
});

test('order: no predecessor, supersedes nothing; one INSERT policy on shared_check_messages, no function; no overlay plan entry; the runbook, one-shot doc and README name it', () => {
  const spec = RELEASE_SQL_SPECS[KEY];
  assert.deepEqual(spec.predecessors, []);
  for (const absent of ['supersedes', 'refuse_after', 'runs_before', 'production_only', 'production_noop']) assert.equal(spec[absent], undefined, absent);
  assert.deepEqual(spec.functions, []);
  assert.deepEqual(spec.policies.map((p) => [p.table, p.name, p.cmd, p.roles, p.permissive, p.qual]), [[TABLE, POLICY, 'INSERT', ['authenticated'], true, null]]);
  assert.deepEqual(spec.altered_relations, [TABLE]);
  assert.ok(spec.prerequisites.includes('public.aws_can_write_tenant(uuid)'));
  // No other release migration names the policy or fingerprints a policy of the table.
  for (const key of Object.keys(RELEASE_SQL_SPECS).filter((k) => k !== KEY)) {
    assert.ok(!JSON.stringify(RELEASE_SQL_SPECS[key]).includes(POLICY), key);
    assert.ok(!(RELEASE_SQL_SPECS[key].policies || []).some((p) => p.table === TABLE), key);
  }
  assert.match(COMMITTED.order_note, /^No predecessor: the file requires public\.shared_check_messages/);
  for (const text of ['sql178_prerequisite_missing', 'sql178_unexpected_policy', 'altered_relations_owned_by_login', 'shared_check_messages_rls_enabled',
    'shared_check_messages_sender_columns_uuid', 'No API, Lambda or SPA change is part of this pin', 'supersedes, replaces and refuses after nothing', DERIVED_PRE]) {
    assert.ok(COMMITTED.order_note.includes(text), text);
  }
  // The API already admits partners: nothing in the overlay plan waits on SQL 178.
  const plan = readJson('ops/deployment-guard/production-api-overlay-plan.json');
  assert.equal(plan.sql_prerequisites?.[SQL178_FILE], undefined);
  assert.doesNotMatch(JSON.stringify(plan), /178_partner_shared_check_messages/);
  const runbook = fs.readFileSync(path.join(ROOT, COMMITTED.tooling.runbook), 'utf8');
  for (const value of [COMMITTED.intended_replacement_sha256, COMMITTED.source_sha256, DERIVED_PRE, 'ALLOW_PARTNER_MESSAGES']) {
    assert.ok(runbook.includes(value), value);
  }
  assert.match(runbook, /\*\*Status:\*\* applied in staging \(wave 70, 2026-12-04, apply run 47348466917\); staging acceptance: the staging apply under the owner's run approval \("SQL 178 staging apply"\); applied to production \(2026-12-04\); the production pin is retired \(`execute: false`\)\./);
  assert.match(runbook, /\*\*Production apply \(2026-12-04\)\.\*\* /);
  assert.match(runbook, /\*\*Production inspect \(2026-12-04\)\.\*\* Read-only `--inspect`/);
  const oneShot = fs.readFileSync(path.join(ROOT, 'ops/production-sql-one-shot.md'), 'utf8');
  assert.match(oneShot, /\| `sql178` \|/);
  assert.match(oneShot, /`sql176`, `sql177`, `sql178`, `sql179`, `sql180`, `sql181`, `sql182`, `sql183`, `sql184`, `sql185`, `sql186`, `sql187`, `sql188`, `sql189`, `sql190`, `sql191`, `sql192`, `sql193`, `sql194`, `sql195`, `sql196`, `sql197`, `sql198`, `sql199`, `sql200`, `sql201`, `sql202`, `sql203`, `sql204`, `sql205`, `sql206`, `sql207`, `sql209`, `sql211`\) \|/);
  assert.match(fs.readFileSync(path.join(ROOT, 'ops/deployment-guard/README.md'), 'utf8'), /sql178-partner-shared-check-messages-production-apply\.mjs --inspect/);
});

test('the pending (pre-authorization) pin refuses before connecting; the committed pin allows only its own manifest; execute false, other hashes and phrases refuse', async () => {
  // The pin before its owner-approved change: no pre-state, no owner approval, no staging acceptance.
  const PENDING = Object.freeze({ ...COMMITTED, authorization: 'pending', execute: false, expected_live_definition_sha256: null, staging_acceptance: { ok: false, reference: null, basis: 'Pending' } });
  const noPre = await evaluateReleaseProductionApply(KEY, manifest({ ...PENDING, expected_live_definition_sha256: PRE }), { root: ROOT, pin: PENDING });
  assert.equal(noPre.code, CODES.SQL_COLLISION);
  const withPre = { ...PENDING, expected_live_definition_sha256: PRE };
  // An execute-authorized copy of the committed (retired) pin allows only the manifest bound to its recorded pre-state; the
  // retired pin refuses before connecting.
  const AUTHORIZED = Object.freeze({ ...COMMITTED, execute: true, authorization: 'Owner approved 2026-12-04 (test copy of the execute-authorized pin before its record-and-retire change)' });
  assert.equal((await executeReleaseProductionApply(KEY, manifest(COMMITTED), { root: ROOT, connect: neverConnect, consumedPath: consumedPath() })).ok, false);
  const committedOk = await evaluateReleaseProductionApply(KEY, manifest(AUTHORIZED), { root: ROOT, pin: AUTHORIZED });
  assert.equal(committedOk.ok, true, JSON.stringify(committedOk));
  assert.equal(committedOk.details.sql178_production_apply_allowed, true);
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
  assert.equal(allowed.details.sql178_production_apply_allowed, true);
  assert.equal((await precheckReleaseProductionApply(KEY, manifest(pin), { root: ROOT, pin, connect: neverConnect, consumedPath: consumedPath() })).ok, true);
  const otherLive = { ...manifest(pin), expected_live_definition_sha256: 'f'.repeat(64), live_definition_sha256: 'f'.repeat(64) };
  assert.equal((await evaluateReleaseProductionApply(KEY, otherLive, { root: ROOT, pin })).code, CODES.SQL_COLLISION);
  const otherStaging = { ...manifest(pin), staging_acceptance: { ok: true, reference: 'https://example.invalid/x' } };
  assert.equal((await evaluateReleaseProductionApply(KEY, otherStaging, { root: ROOT, pin })).code, CODES.PRODUCTION_APPROVAL_REQUIRED);
  // SQL 177's phrase does not authorize SQL 178.
  assert.equal((await precheckReleaseProductionApply(KEY, { ...manifest(pin), authorization_phrase: 'STORE_BANK_NUMBER_CIPHERTEXT' }, { root: ROOT, pin, consumedPath: consumedPath() })).code, CODES.PRODUCTION_APPROVAL_REQUIRED);
  const off = approved({ execute: false });
  const ctx = { root: ROOT, pin: off, connect: neverConnect, consumedPath: consumedPath() };
  assert.equal((await precheckReleaseProductionApply(KEY, manifest(off), ctx)).code, CODES.GUARD_APPLY_FORBIDDEN);
  assert.equal((await executeReleaseProductionApply(KEY, manifest(off), ctx)).code, CODES.GUARD_APPLY_FORBIDDEN);
  // A tampered file hash is a reconciliation stop.
  assert.equal(readPinnedReleaseSql(KEY, ROOT, { ...COMMITTED, source_sha256: 'f'.repeat(64) }).code, CODES.SQL_COLLISION);

  // CLI: --apply with the committed pin, read from disk, and a manifest on another pre-state refuses without connecting
  // or spending a receipt; credential flags are refused.
  const file = path.join(os.tmpdir(), `sql178-cli-${process.pid}.json`);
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
