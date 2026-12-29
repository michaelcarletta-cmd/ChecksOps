/**
 * Production tool for SQL 193 (scripts/deployment-guard/sql193-endorsement-daily-reminders-production-apply.mjs on
 * lib/release-sql-production-apply.mjs and lib/release-sql-production-cli.mjs). Daily endorsement reminder emails, the
 * database side. Owner 2026-12-14: "Once a check is reviewed and started for endorsing, emails automatically go out and
 * resend daily". release-sql90-97-production-apply.test.mjs runs every release key (SQL 193 included) through the shared
 * refusals; this file covers SQL 193's own:
 *
 *   - the pin has the release pin shape; it was execute-authorized (owner-approved pin change of 2026-12-14, #2396), is
 *     applied (2026-12-14, "Run the SQL 193 production apply after merging") and retired (execute false, the apply run
 *     recorded in applied), with the recorded production pre-state (read-only inspect SSM 317429e4; both functions absent, the same as staging's) and
 *     the staging apply (run 49377779471) as its acceptance; it is in step with the staging pin, the one-shot, the
 *     bypass inventory and the test lists;
 *   - no predecessor (two new functions, EXECUTE checksops and the owner; SQL 194 later replaces the claim); the prerequisites are the file's own list
 *     plus role checksops; no overlay plan entry; the runbook, one-shot doc and README name it;
 *   - the pending (pre-authorization) pin refuses before connecting; the committed (retired) pin refuses before
 *     connecting, and an execute-authorized copy of it allows only the manifest bound to its recorded pre-state; an approved, accepted copy evaluates for the manifest built from it,
 *     and refuses with execute false, another live hash, another staging reference or a wrong phrase; the CLI spends no
 *     receipt.
 * The behavior on PostgreSQL 16 is aws/tests/sql193-endorsement-daily-reminders-pg.test.mjs; the executor path is
 * aws/tests/release-sql193-executor.test.mjs.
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
import { main } from '../../scripts/deployment-guard/sql193-endorsement-daily-reminders-production-apply.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '../..');
const KEY = 'sql193';
const SQL193_FILE = 'aws/workflows/sql/193_endorsement_daily_reminders.sql';
const FNS = Object.freeze(['public.aws_endorsement_reminders_claim(timestamp with time zone, integer)',
  'public.aws_endorsement_reminder_finish(uuid, boolean, text)']);
const sha = (text) => createHash('sha256').update(text).digest('hex');
/** The expected pre-state: both functions absent (derived). */
const DERIVED_PRE = releaseStateHash(KEY, {});
const COMMITTED = loadReleaseProductionPin(KEY, ROOT);
const SQL96_PIN = loadReleaseProductionPin('sql96', ROOT);
// SQL 193's recorded production pre-state (read-only inspect of 2026-12-14, SSM 317429e4, main faa4db6a): both functions
// absent; the derived pre-state, the same one staging read before its apply.
const PRODUCTION_PRE = '37e05245fc0b8ce448ef3c732b274eff2106735bd12a6e1bb6ed2847a5cca644';
// The guarded staging apply (from the same pre-state).
const STAGING_ACCEPTANCE_REF = 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/49377779471';
// The owner's words for SQL 193, quoted in the authorization.
const OWNER_WORDS = Object.freeze(['"yes start with daily reminder emails"', '"start the SQL 193 tooling next"', '"run the SQL 193 staging read-live after merging"',
  '"run the staging deploy for SQL 193 too"', '"apply SQL 193 to staging after the read-live"', '"merge 2393 and run the staging apply"', '"run the SQL 193 production inspect"']);
const STAGING_REF = 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/0000000000';
const PRE = 'e'.repeat(64);
const readJson = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
const keyPaths = (o, p = '') => Object.entries(o).flatMap(([k, v]) => (v && typeof v === 'object' && !Array.isArray(v) ? keyPaths(v, `${p}${k}.`) : [`${p}${k}`]));
const neverConnect = async () => { throw new Error('should-not-connect'); };
const consumedPath = () => path.join(os.tmpdir(), `sql193-prod-consumed-${process.pid}-${Math.random().toString(16).slice(2)}.json`);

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
    build_timestamp: '2026-12-14T00:00:00.000Z',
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

test('pin: the release pin shape, applied and retired (owner approved 2026-12-14 on the staging apply; applied 2026-12-14), in step with the staging pin, the one-shot, the inventory and the test lists', () => {
  const pin = COMMITTED;
  const staging = STAGING[KEY];
  const shape = new Set(keyPaths(SQL96_PIN).filter((k) => !/^(applied|production_evidence)(\.|$)/.test(k)));
  assert.deepEqual([...shape].filter((k) => !keyPaths(pin).includes(k)), [], 'lacks the engine pin shape');
  // The record-and-retire change adds applied and production_evidence on top of the engine pin shape.
  assert.deepEqual(keyPaths(pin).filter((k) => !shape.has(k) && !/^(applied|production_evidence)(\.|$)/.test(k)), []);
  assert.equal(pin.id, RELEASE_SQL_SPECS[KEY].production_pin_rel.split('/').pop().replace(/\.json$/, ''));
  assert.equal(pin.migration, KEY);
  // Owner-approved pin change of 2026-12-14: the read-only production inspect (SSM 317429e4, main faa4db6a) recorded as
  // the pre-state; the staging apply (run 49377779471, from the same pre-state) as the acceptance.
  // Then applied 2026-12-14 under the owner's own words for that run, and retired.
  assert.equal(pin.execute, false);
  assert.match(pin.authorization, /^Applied to production on 2026-12-14; execute is false again/);
  for (const words of [...OWNER_WORDS, '"Open production pin PR"', '"merge the production pin PR when green"', '"Run the SQL 193 production apply after merging"', '"open the record PR after the apply"']) assert.ok(pin.authorization.includes(words), words);
  assert.ok(pin.authorization.includes('(37e05245 -> 46aaf08f)'));
  const applied = pin.applied;
  assert.deepEqual([applied.date, applied.result, applied.apply_ssm_command_id, applied.inspect_ssm_command_id, applied.one_shot_run_id, applied.one_use_id, applied.one_use_id_consumed, applied.owner_approval],
    ['2026-12-14', 'applied', 'f5f987f6-e214-496a-85e4-51de12978f59', 'b15cc3c0-a22b-4022-b58a-db9e1a88c4c9', 'ec4d352a-a5aa-44d3-834b-9f11664ef901', 'sql193-prod-13467aaa-1f61-4531-8d39-6366047d113e', true, 'Run the SQL 193 production apply after merging']);
  assert.equal(applied.workstream_id, 'prod-sql193-endorsement-daily-reminders-20261214');
  assert.equal(applied.source_commit, 'a06d09268e46cd61eefc22e7d75cca55743fd902');
  assert.equal(applied.source_tarball.sha256, '2285c37730b3e6aedf8a6735296561f02439c79e3a7e719ee3a8714427fb2943');
  assert.match(applied.source_staged_by, /^sql53-temporary-transfer\.yml run 49386088893 /);
  assert.equal(applied.migration_source_sha256, pin.source_sha256);
  // The output was read whole (SSM's truncated copy plus the read-back of the agent's own copy): manifest_sha256 is recorded.
  assert.equal(applied.manifest_sha256, '5317062c5df47355fad29b7bce6b57d8b64609e362b1cb6567b88e22eabc314c');
  assert.equal(applied.manifest_deleted, true);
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
  assert.deepEqual(after.functions, [
    { name: 'aws_endorsement_reminders_claim(timestamp with time zone, integer)', state: 'intended' },
    { name: 'aws_endorsement_reminder_finish(uuid, boolean, text)', state: 'intended' },
  ]);
  assert.deepEqual(after.function_acl, [
    { name: 'aws_endorsement_reminders_claim(timestamp with time zone, integer)', acl: ['checksops EXECUTE', 'owner EXECUTE'] },
    { name: 'aws_endorsement_reminder_finish(uuid, boolean, text)', acl: ['checksops EXECUTE', 'owner EXECUTE'] },
  ]);
  assert.deepEqual([after.tables, after.columns, after.constraints, after.triggers, after.policies, after.table_privileges], [[], [], [], [], [], []]);
  assert.equal(after.counts, null);
  assert.deepEqual(applied.receipt.release_sql_inspect, after);
  // The operator's note says what was observed and names the runs; the one-shot's own note is unchanged.
  assert.match(applied.one_shot_note, /^One production-sql-one-shot run verified the source, .* and ran the post-apply inspect\.$/);
  for (const text of ['b15cc3c0-a22b-4022-b58a-db9e1a88c4c9', 'transfer run 49386088893', 'a47f6384-e205-4099-81a3-21e8ee70462c',
    'f97824b2d74acb15e326ccf79c7de88976f1e25fc50f01f3182fb1cbaaa3e8d4', '72f035b1db7875ebecd423a67dabb7799644a73d5c2bbde7aafd6afd4cea1762', 'Production acceptance: not reported by the owner when this was recorded']) assert.ok(applied.operator_note.includes(text), text);
  for (const text of ['f5f987f6-e214-496a-85e4-51de12978f59', 'ec4d352a-a5aa-44d3-834b-9f11664ef901', 'b15cc3c0-a22b-4022-b58a-db9e1a88c4c9']) {
    assert.ok(pin.production_evidence['2026-12-14 apply'].includes(text), text);
  }
  assert.equal(pin.expected_live_definition_sha256, PRODUCTION_PRE);
  assert.equal(PRODUCTION_PRE, DERIVED_PRE);
  // Staging's pre-state is production's: both functions absent in both.
  assert.equal(pin.expected_live_definition_sha256, staging.expected_live_definition_sha256);
  assert.notEqual(pin.expected_live_definition_sha256, pin.intended_replacement_sha256);
  assert.equal(pin.production_inspect.status, 'recorded');
  assert.equal(pin.production_inspect.date, '2026-12-14');
  assert.equal(pin.production_inspect.live_definition_sha256, PRODUCTION_PRE);
  assert.equal(pin.production_inspect.ssm_command_id, '317429e4-c4c3-43ce-b148-57b48c6fc8f7');
  assert.equal(pin.production_inspect.source_commit, 'faa4db6abc9345b43711e960820110ee1f3f7867');
  assert.equal(pin.production_inspect.read_only, true);
  assert.equal(pin.production_inspect.connected_as, 'checksops_admin');
  assert.equal(pin.production_inspect.apply_preconditions_met, false);
  assert.deepEqual(pin.production_inspect.precondition_failures, []);
  for (const text of ['e307613fcdd3468c3098de0e29df7905979edd676248b3adfc4566fc635123af', 'run 49381561902',
    'already_applied false, missing_dependencies [], prerequisites_missing [], predecessors {}, predecessors_applied true, successors_applied [], precondition_failures []',
    'ok true, read_only true, source_ok true, connected as checksops_admin, pin_execute false',
    'definer_writes ok for check_endorsements, check_intake_items, endorsement_audit_log, check_audit_log, tenants and tenant_email_settings',
    'prerequisites_missing []', 'predecessors {}', 'both functions absent', 'already_applied false', 'precondition_failures',
    'definer_can_write_relations', DERIVED_PRE]) {
    assert.ok(pin.production_inspect.note.includes(text), text);
  }
  assert.match(pin.production_inspect.note, /If already_applied is true, prerequisites_missing is not \[\] or precondition_failures is not \[\], stop/);
  assert.ok(pin.production_inspect.note.includes(' Earlier: Pending: no release-engine production inspect has been run for SQL 193 yet'));
  assert.deepEqual([pin.staging_acceptance.ok, pin.staging_acceptance.reference], [true, STAGING_ACCEPTANCE_REF]);
  assert.match(pin.staging_acceptance.basis, /^Guarded staging SQL executor apply of sql193-endorsement-daily-reminders, run 49377779471/);
  assert.match(pin.staging_acceptance.basis, /wave 85/);
  assert.match(pin.staging_acceptance.basis, /executor inspect run 49375788069/);
  assert.match(pin.staging_acceptance.basis, /read-live run 49377111183/);
  assert.ok(pin.staging_acceptance.basis.includes(`before ${staging.expected_live_definition_sha256}, after ${pin.intended_replacement_sha256} == intended`));
  assert.match(pin.staging_acceptance.basis, /Read-live run 49378576363 .* then reported already_applied true/);
  assert.match(pin.staging_acceptance.basis, /Staging's pre-state is production's/);
  assert.deepEqual(Object.keys(pin.staging_acceptance).sort(), ['basis', 'ok', 'reference']);
  assert.equal(pin.filename, SQL193_FILE);
  assert.equal(pin.source_sha256, staging.source_sha256);
  assert.equal(pin.source_sha256, sha(fs.readFileSync(path.join(ROOT, SQL193_FILE))));
  assert.equal(pin.staging_pin_commit, staging.commit);
  assert.equal(pin.intended_replacement_sha256, staging.intended_replacement_sha256);
  assert.equal(pin.intended_post_state.fingerprint, pin.intended_replacement_sha256);
  assert.ok(pin.intended_post_state.note.includes(pin.intended_replacement_sha256));
  assert.equal(pin.intended_replacement_sha256, releaseIntendedHash(KEY, fs.readFileSync(path.join(ROOT, SQL193_FILE), 'utf8')));
  assert.deepEqual(pin.function_identities, [...FNS]);
  assert.deepEqual(pin.function_identities, [...staging.function_identities]);
  assert.deepEqual(pin.predecessors, []);
  assert.deepEqual(pin.predecessors, RELEASE_SQL_SPECS[KEY].predecessors);
  assert.equal(pin.authorization_phrase, 'APPLY_ENDORSEMENT_DAILY_REMINDERS');
  for (const k of ['admin_login', 'rds_identifier', 'rds_host', 'admin_secret_arn']) assert.equal(pin[k], SQL96_PIN[k], k);
  assert.equal(pin.tooling.status, 'built');
  assert.equal(pin.tooling.production_tool, RELEASE_PRODUCTION[KEY].cli);
  assert.equal(pin.tooling.production_tool, 'scripts/deployment-guard/sql193-endorsement-daily-reminders-production-apply.mjs');
  assert.equal(pin.tooling.staging_workflow_choice, RELEASE_SQL_SPECS[KEY].choice);
  assert.equal(pin.tooling.one_shot_migration, KEY);
  assert.equal(pin.tooling.runbook, 'ops/production-sql-193-apply.md');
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
  assert.equal(tool.allowed_key, 'sql193_production_apply_allowed');
  assert.equal(tool.runs_before, undefined);
  assert.equal(tool.inspect_requires, undefined);
  assert.doesNotMatch(JSON.stringify(tool), /[0-9a-f]{64}/);
  const rows = JSON.stringify(readJson('ops/deployment-guard/bypass-inventory.json'));
  assert.match(rows, /"path":"scripts\/deployment-guard\/sql193-endorsement-daily-reminders-production-apply\.mjs","classification":"GUARDED","capabilities":\["sql193-production-apply"\]/);
  assert.match(rows, /sql191, sql192, sql193, sql194, sql195, sql196, sql197, sql198, sql199, sql200, sql201, sql202, sql203, sql204, sql205, sql206, sql207, sql209, sql211\)/);
  const scripts = readJson('package.json').scripts;
  const workflow = fs.readFileSync(path.join(ROOT, '.github/workflows/deployment-guard.yml'), 'utf8');
  for (const name of ['aws/tests/release-sql193-executor.test.mjs', 'aws/tests/release-sql193-production-apply.test.mjs', 'aws/tests/sql193-endorsement-daily-reminders-pg.test.mjs']) {
    assert.ok(scripts['test:deployment-guard'].includes(name), name);
    assert.ok(workflow.includes(name), name);
  }
});

test('order: no predecessor (two new functions, EXECUTE checksops and the owner); the prerequisites are the file\'s own list; no overlay plan entry; the runbook, one-shot doc and README name it', () => {
  const spec = RELEASE_SQL_SPECS[KEY];
  assert.deepEqual(spec.predecessors, []);
  for (const absent of ['supersedes', 'refuse_after', 'runs_before', 'production_only', 'production_noop', 'added_columns', 'constraints', 'tables', 'indexes', 'triggers', 'policies', 'altered_relations', 'render', 'counts', 'extra_preconditions', 'dropped_functions', 'acl_functions']) {
    assert.equal(spec[absent], undefined, absent);
  }
  assert.deepEqual(spec.functions.map((f) => f.identity), [...FNS]);
  for (const fn of spec.functions) {
    assert.deepEqual(fn.acl, ['checksops EXECUTE', 'owner EXECUTE'], fn.identity);
    assert.equal(fn.revokes, undefined, fn.identity);
  }
  assert.deepEqual(spec.definer_writes, ['public.check_endorsements', 'public.check_intake_items', 'public.endorsement_audit_log',
    'public.check_audit_log', 'public.tenants', 'public.tenant_email_settings']);
  // The file's own prerequisite list: every table and column it checks is in the spec (role checksops added), and the reverse.
  const text = fs.readFileSync(path.join(ROOT, SQL193_FILE), 'utf8');
  const pairs = [...text.matchAll(/\('([a-z_]+)', '([a-z_]+)'\)/g)].map((m) => [m[1], m[2]]);
  const tables = [...new Set(pairs.map(([table]) => `public.${table}`))];
  assert.deepEqual(spec.prerequisites, [...tables, 'role checksops', ...pairs.map(([table, column]) => `column public.${table}.${column}`)]);
  // No other release migration defines either function, but SQL 194 (per-check link days), which replaces the claim in
  // place (same result and ACL) as SQL 193's successor, and SQL 206 (fewer reminders), which replaces both.
  for (const key of Object.keys(RELEASE_SQL_SPECS).filter((k) => k !== KEY)) {
    const other = RELEASE_SQL_SPECS[key];
    const touched = [...(other.functions || []).map((f) => f.identity), ...(other.dropped_functions || []), ...(other.acl_functions || []).map((f) => f.identity)];
    if (key === 'sql194') {
      assert.deepEqual(touched.filter((identity) => FNS.includes(identity)), [FNS[0]], key);
      assert.deepEqual(other.supersedes, [KEY]);
      continue;
    }
    if (key === 'sql206') {
      assert.deepEqual(touched, [...FNS], key);
      assert.deepEqual(other.supersedes, ['sql194', KEY]);
      continue;
    }
    assert.ok(!touched.some((identity) => FNS.includes(identity)), key);
  }
  assert.match(COMMITTED.order_note, /^No predecessor \(owner 2026-12-14/);
  for (const value of ['sql193_prerequisite_missing', 'prerequisites_present', 'functions_owned_by_login', 'function_results_match',
    'definer_can_write_relations', 'no API, Lambda or SPA change is part of this pin', DERIVED_PRE]) {
    assert.ok(COMMITTED.order_note.includes(value), value);
  }
  // Nothing in the overlay plan waits on SQL 193.
  const plan = readJson('ops/deployment-guard/production-api-overlay-plan.json');
  assert.equal(plan.sql_prerequisites?.[SQL193_FILE], undefined);
  assert.doesNotMatch(JSON.stringify(plan), /193_endorsement_daily_reminders/);
  const runbook = fs.readFileSync(path.join(ROOT, COMMITTED.tooling.runbook), 'utf8');
  for (const value of [COMMITTED.intended_replacement_sha256, COMMITTED.source_sha256, DERIVED_PRE, 'APPLY_ENDORSEMENT_DAILY_REMINDERS',
    'executor package refresh through the guarded staging executor\n   `deploy` mode']) {
    assert.ok(runbook.includes(value), value);
  }
  assert.ok(runbook.includes("**Status:** applied in staging (wave 85, 2026-12-14, apply run 49377779471); staging acceptance: the staging apply under the owner's run approval; production pin execute-authorized on production's own pre-state (read-only inspect SSM `317429e4-c4c3-43ce-b148-57b48c6fc8f7`, 2026-12-14) by the owner-approved pin change; applied to production (2026-12-14); the production pin is retired (`execute: false`)."));
  assert.match(runbook, /\*\*Production apply \(2026-12-14\)\.\*\* /);
  assert.match(runbook, /\*\*Production inspect \(2026-12-14\)\.\*\* Read-only `--inspect`/);
  const oneShot = fs.readFileSync(path.join(ROOT, 'ops/production-sql-one-shot.md'), 'utf8');
  assert.match(oneShot, /\| `sql193` \|/);
  assert.match(oneShot, /`sql191`, `sql192`, `sql193`, `sql194`, `sql195`, `sql196`, `sql197`, `sql198`, `sql199`, `sql200`, `sql201`, `sql202`, `sql203`, `sql204`, `sql205`, `sql206`, `sql207`, `sql209`, `sql211`\) \|/);
  assert.match(fs.readFileSync(path.join(ROOT, 'ops/deployment-guard/README.md'), 'utf8'), /sql193-endorsement-daily-reminders-production-apply\.mjs --inspect/);
});

test('the pending (pre-authorization) pin refuses before connecting; the committed pin allows only its own manifest; execute false, other hashes and phrases refuse', async () => {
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
  const AUTHORIZED = Object.freeze({ ...COMMITTED, execute: true, authorization: 'Owner approved 2026-12-14 (test copy of the execute-authorized pin before its record-and-retire change)' });
  assert.equal((await executeReleaseProductionApply(KEY, manifest(COMMITTED), { root: ROOT, connect: neverConnect, consumedPath: consumedPath() })).ok, false);
  const committedOk = await evaluateReleaseProductionApply(KEY, manifest(AUTHORIZED), { root: ROOT, pin: AUTHORIZED });
  assert.equal(committedOk.ok, true, JSON.stringify(committedOk));
  assert.equal(committedOk.details.sql193_production_apply_allowed, true);
  assert.equal(committedOk.details.staging_acceptance, STAGING_ACCEPTANCE_REF);
  assert.equal((await evaluateReleaseProductionApply(KEY, { ...manifest(AUTHORIZED), live_definition_sha256: PRE, expected_live_definition_sha256: PRE }, { root: ROOT, pin: AUTHORIZED })).code, CODES.SQL_COLLISION);
  const onIntended = COMMITTED.intended_replacement_sha256;
  assert.equal((await evaluateReleaseProductionApply(KEY, { ...manifest(AUTHORIZED), live_definition_sha256: onIntended, expected_live_definition_sha256: onIntended }, { root: ROOT, pin: AUTHORIZED })).ok, false);

  const pin = approved();
  const allowed = await evaluateReleaseProductionApply(KEY, manifest(pin), { root: ROOT, pin });
  assert.equal(allowed.ok, true, JSON.stringify(allowed));
  assert.equal(allowed.details.sql193_production_apply_allowed, true);
  assert.equal((await precheckReleaseProductionApply(KEY, manifest(pin), { root: ROOT, pin, connect: neverConnect, consumedPath: consumedPath() })).ok, true);
  const otherLive = { ...manifest(pin), expected_live_definition_sha256: 'f'.repeat(64), live_definition_sha256: 'f'.repeat(64) };
  assert.equal((await evaluateReleaseProductionApply(KEY, otherLive, { root: ROOT, pin })).code, CODES.SQL_COLLISION);
  const otherStaging = { ...manifest(pin), staging_acceptance: { ok: true, reference: 'https://example.invalid/x' } };
  assert.equal((await evaluateReleaseProductionApply(KEY, otherStaging, { root: ROOT, pin })).code, CODES.PRODUCTION_APPROVAL_REQUIRED);
  // SQL 190's phrase does not authorize SQL 193.
  assert.equal((await precheckReleaseProductionApply(KEY, { ...manifest(pin), authorization_phrase: 'ADD_CHECK_ACCESS_NON_PARTNER' }, { root: ROOT, pin, consumedPath: consumedPath() })).code, CODES.PRODUCTION_APPROVAL_REQUIRED);
  const off = approved({ execute: false });
  const ctx = { root: ROOT, pin: off, connect: neverConnect, consumedPath: consumedPath() };
  assert.equal((await precheckReleaseProductionApply(KEY, manifest(off), ctx)).code, CODES.GUARD_APPLY_FORBIDDEN);
  assert.equal((await executeReleaseProductionApply(KEY, manifest(off), ctx)).code, CODES.GUARD_APPLY_FORBIDDEN);
  // A tampered file hash is a reconciliation stop.
  assert.equal(readPinnedReleaseSql(KEY, ROOT, { ...COMMITTED, source_sha256: 'f'.repeat(64) }).code, CODES.SQL_COLLISION);

  // CLI: --apply with the committed pin, read from disk, and a manifest on another pre-state refuses without connecting
  // or spending a receipt; credential flags are refused.
  const file = path.join(os.tmpdir(), `sql193-cli-${process.pid}.json`);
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
