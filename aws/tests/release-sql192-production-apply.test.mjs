/**
 * Production tool for SQL 192 (scripts/deployment-guard/sql192-external-disbursement-past-check-amount-production-apply.mjs
 * on lib/release-sql-production-apply.mjs and lib/release-sql-production-cli.mjs). An outside payment can be recorded
 * past the check amount. Owner 2026-12-14: "Just allow tenants to disburse more than that check amount for every check".
 * release-sql90-97-production-apply.test.mjs runs every release key (SQL 192 included) through the shared refusals; this
 * file covers SQL 192's own:
 *
 *   - the pin has the release pin shape; it was execute-authorized (owner-approved pin change of 2026-12-14, #2381), is
 *     applied (2026-12-14, "Yes") and retired (execute false, the apply run recorded in applied), with the
 *     recorded production pre-state (read-only inspect SSM 57972fbd; SQL 150's function, the same as staging's) and the
 *     staging apply (run 49307922747) as its acceptance; it is in step with the staging pin, the one-shot, the bypass
 *     inventory and the test lists;
 *   - predecessor and superseded SQL 150 (its function replaced in place, same ACL); the prerequisites and definer
 *     relations are SQL 150's; no overlay plan entry; the runbook, one-shot doc and README name it;
 *   - the pending (pre-authorization) pin refuses before connecting; the committed (retired) pin refuses before
 *     connecting, and an execute-authorized copy of it allows only the manifest bound to its recorded pre-state; an approved, accepted copy evaluates for the manifest built from it,
 *     and refuses with execute false, another live hash, another staging reference or a wrong phrase; the CLI spends no
 *     receipt.
 * The behavior on PostgreSQL 16 is aws/tests/sql192-external-disbursement-past-check-amount-pg.test.mjs; the executor
 * path is aws/tests/release-sql192-executor.test.mjs.
 */import assert from 'node:assert/strict';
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
import { main } from '../../scripts/deployment-guard/sql192-external-disbursement-past-check-amount-production-apply.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '../..');
const KEY = 'sql192';
const SQL192_FILE = 'aws/workflows/sql/192_external_disbursement_past_check_amount.sql';
const FN = 'public.aws_record_external_disbursement(uuid, uuid, jsonb, text)';
const sha = (text) => createHash('sha256').update(text).digest('hex');
/** The expected pre-state: the function as SQL 150 left it (derived from SQL 150's bytes). */
const SQL150_STATE = releaseIntendedState('sql150', fs.readFileSync(path.join(ROOT, STAGING.sql150.filename), 'utf8'));
const DERIVED_PRE = releaseStateHash(KEY, { functions: { [FN]: SQL150_STATE.functions[FN] } });
const COMMITTED = loadReleaseProductionPin(KEY, ROOT);
const SQL96_PIN = loadReleaseProductionPin('sql96', ROOT);
// SQL 192's recorded production pre-state (read-only inspect of 2026-12-14, SSM 57972fbd, main ee0cab44): SQL 150's
// function; the derived pre-state, the same one staging read before its apply.
const PRODUCTION_PRE = 'f0bb6cef232bc6ef87999950b58e2533ec78b42079200ef5b118f7d49a4aac33';
// The guarded staging apply (from the same pre-state).
const STAGING_ACCEPTANCE_REF = 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/49307922747';
// The owner's words for SQL 192, quoted in the authorization.
const OWNER_WORDS = Object.freeze(['"Just allow tenants to disburse more than that check amount for every check"', '"Yes start the SQL 192 on staging"',
  '"Yes" to "Do you want me to start the read-only staging check of SQL 192?"', '"Yes, run the deploy then the read-live"', '"Yes open the staging pin PR"',
  '"Then run the staging deploy and apply for SQL 192"', '"Then start the production inspect for SQL 192"']);
const STAGING_REF = 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/0000000000';
const PRE = 'e'.repeat(64);
const readJson = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
const keyPaths = (o, p = '') => Object.entries(o).flatMap(([k, v]) => (v && typeof v === 'object' && !Array.isArray(v) ? keyPaths(v, `${p}${k}.`) : [`${p}${k}`]));
const neverConnect = async () => { throw new Error('should-not-connect'); };
const consumedPath = () => path.join(os.tmpdir(), `sql192-prod-consumed-${process.pid}-${Math.random().toString(16).slice(2)}.json`);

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
  // Owner-approved pin change of 2026-12-14: the read-only production inspect (SSM 57972fbd, main ee0cab44) recorded as
  // the pre-state; the staging apply (run 49307922747, from the same pre-state) as the acceptance.
  // Then applied 2026-12-14 under the owner's own words for that run, and retired.
  assert.equal(pin.execute, false);
  assert.match(pin.authorization, /^Applied to production on 2026-12-14; execute is false again/);
  for (const words of [...OWNER_WORDS, '"Then open the SQL 192 production pin PR"', '"Then merge the production pin PR when green"', '"Yes" to "Do you want me to run the SQL 192 production apply?"']) assert.ok(pin.authorization.includes(words), words);
  assert.ok(pin.authorization.includes('(f0bb6cef -> ecf280c3)'));
  const applied = pin.applied;
  assert.deepEqual([applied.date, applied.result, applied.apply_ssm_command_id, applied.inspect_ssm_command_id, applied.one_shot_run_id, applied.one_use_id, applied.one_use_id_consumed, applied.owner_approval],
    ['2026-12-14', 'applied', '69b1b7cb-c24a-45bf-8069-8ca8b93faeb2', 'f2b6e664-64b9-4793-8f9d-e1e6a87d1ab6', '74ada83f-5433-4fb4-b4a1-bcbded5600bf', 'sql192-prod-8009622e-1f27-47ec-b560-c48e12c2a384', true, 'Yes']);
  assert.equal(applied.workstream_id, 'prod-sql192-external-disbursement-past-check-amount-20261214');
  assert.equal(applied.source_commit, 'c83a124a28606bbc2c28995cef0bc39acc0d540f');
  assert.equal(applied.source_tarball.sha256, '78c54d28ffd380758b6b259e0826433af08a58ba8787ac346040e605477c083a');
  assert.match(applied.source_staged_by, /^sql53-temporary-transfer\.yml run 49313420888 /);
  assert.equal(applied.migration_source_sha256, pin.source_sha256);
  // The output was read whole (22943 characters, under SSM's 24000): manifest_sha256 is recorded.
  assert.equal(applied.manifest_sha256, 'a7a27f1f47417409d4efb3e019d46531529df11637a1f8ec7250a158840f6162');
  assert.deepEqual(applied.steps, ['pin', 'source', 'inspect', 'contracts', 'manifest', 'source-recheck-before-preflight', 'preflight', 'evaluate', 'source-recheck-before-apply', 'apply', 'post-apply-inspect']);
  assert.deepEqual(Object.keys(applied.contract_results), ['claim-ledger', 'tenant-isolation', 'financial-write-protections']);
  for (const c of Object.values(applied.contract_results)) assert.equal(c.ok, true);
  assert.equal(applied.pre_apply_inspect.live_definition_sha256, PRODUCTION_PRE);
  assert.equal(applied.pre_apply_inspect.live_matches_expected, true);
  assert.deepEqual(applied.pre_apply_inspect.precondition_failures, []);
  assert.deepEqual(applied.pre_apply_inspect.predecessors, { sql150: true });
  assert.equal(applied.receipt.before_hash, pin.expected_live_definition_sha256);
  assert.equal(applied.receipt.after_hash, pin.intended_replacement_sha256);
  assert.equal(applied.receipt.result, 'applied');
  assert.equal(applied.receipt.staging_acceptance, pin.staging_acceptance.reference);
  assert.equal(applied.post_apply_inspect.already_applied, true);
  assert.equal(applied.post_apply_inspect.live_definition_sha256, pin.intended_replacement_sha256);
  assert.deepEqual(applied.post_apply_inspect.precondition_failures, []);
  const after = applied.post_apply_inspect.release_sql_inspect;
  assert.deepEqual(after.functions, [{ name: 'aws_record_external_disbursement(uuid, uuid, jsonb, text)', state: 'intended' }]);
  assert.deepEqual(after.function_acl, [{ name: 'aws_record_external_disbursement(uuid, uuid, jsonb, text)', acl: ['checksops EXECUTE', 'owner EXECUTE'] }]);
  assert.deepEqual([after.tables, after.columns, after.constraints, after.triggers, after.policies, after.table_privileges], [[], [], [], [], [], []]);
  assert.equal(after.counts, null);
  assert.deepEqual(applied.receipt.release_sql_inspect, after);
  // The operator's note says what was observed and names the runs; the one-shot's own note is unchanged.
  assert.match(applied.one_shot_note, /^One production-sql-one-shot run verified the source, .* and ran the post-apply inspect\.$/);
  for (const text of ['f2b6e664-64b9-4793-8f9d-e1e6a87d1ab6', 'transfer run 49313420888',
    'ba51f9982f3acefaa50d26c76e85afc906798139c8428b7ed525eaa353faece1', '4799421730f2a11f1ab71444a5bf6f5a3cb93df0575d4efdcf0d89e7a58beb83', 'Production acceptance: not reported by the owner when this was recorded']) assert.ok(applied.operator_note.includes(text), text);
  for (const text of ['69b1b7cb-c24a-45bf-8069-8ca8b93faeb2', '74ada83f-5433-4fb4-b4a1-bcbded5600bf', 'f2b6e664-64b9-4793-8f9d-e1e6a87d1ab6']) {
    assert.ok(pin.production_evidence['2026-12-14 apply'].includes(text), text);
  }
  assert.equal(pin.expected_live_definition_sha256, PRODUCTION_PRE);
  assert.equal(PRODUCTION_PRE, DERIVED_PRE);
  // Staging's pre-state is production's: SQL 150's function in both.
  assert.equal(pin.expected_live_definition_sha256, staging.expected_live_definition_sha256);
  assert.notEqual(pin.expected_live_definition_sha256, pin.intended_replacement_sha256);
  assert.equal(pin.production_inspect.status, 'recorded');
  assert.equal(pin.production_inspect.date, '2026-12-14');
  assert.equal(pin.production_inspect.live_definition_sha256, PRODUCTION_PRE);
  assert.equal(pin.production_inspect.ssm_command_id, '57972fbd-0c01-487e-b2cf-2494c7cba674');
  assert.equal(pin.production_inspect.source_commit, 'ee0cab44eb253a03d6013a7d3ca56fbd14debc4e');
  assert.equal(pin.production_inspect.read_only, true);
  assert.equal(pin.production_inspect.connected_as, 'checksops_admin');
  assert.equal(pin.production_inspect.apply_preconditions_met, false);
  assert.deepEqual(pin.production_inspect.precondition_failures, []);
  for (const text of ['06612d84d669291e0f1589fc9101920c8e5df909540b8ed8bafc86591f763f3c', 'run 49309330899',
    'already_applied false, missing_dependencies [], prerequisites_missing [], predecessors { sql150: true }, successors_applied [], precondition_failures []',
    'ok true, read_only true, source_ok true, connected as checksops_admin, pin_execute false',
    'definer_writes ok for disbursement_batches, disbursement_splits, check_intake_items, payment_transfers, stakeholder_accounts and check_stakeholders',
'prerequisites_missing []', 'predecessors { sql150: true }', 'as SQL 150 left it', 'already_applied false', 'precondition_failures',
    'definer_can_write_relations', DERIVED_PRE]) {
    assert.ok(pin.production_inspect.note.includes(text), text);
  }
  assert.match(pin.production_inspect.note, /If already_applied is true, prerequisites_missing is not \[\] or precondition_failures is not \[\], stop/);
  assert.ok(pin.production_inspect.note.includes(' Earlier: Pending: no release-engine production inspect has been run for SQL 192 yet'));
  assert.deepEqual([pin.staging_acceptance.ok, pin.staging_acceptance.reference], [true, STAGING_ACCEPTANCE_REF]);
  assert.match(pin.staging_acceptance.basis, /^Guarded staging SQL executor apply of sql192-external-disbursement-past-check-amount, run 49307922747/);
  assert.match(pin.staging_acceptance.basis, /wave 84/);
  assert.match(pin.staging_acceptance.basis, /executor inspect run 49305553598/);
  assert.match(pin.staging_acceptance.basis, /read-live run 49307272492/);
  assert.ok(pin.staging_acceptance.basis.includes(`before ${staging.expected_live_definition_sha256}, after ${pin.intended_replacement_sha256} == intended`));
  assert.match(pin.staging_acceptance.basis, /Read-live run 49308565941 .* then reported already_applied true/);
  assert.match(pin.staging_acceptance.basis, /Staging's pre-state is production's/);
  assert.deepEqual(Object.keys(pin.staging_acceptance).sort(), ['basis', 'ok', 'reference']);
  assert.equal(pin.filename, SQL192_FILE);
  assert.equal(pin.source_sha256, staging.source_sha256);
  assert.equal(pin.source_sha256, sha(fs.readFileSync(path.join(ROOT, SQL192_FILE))));
  assert.equal(pin.staging_pin_commit, staging.commit);
  assert.equal(pin.intended_replacement_sha256, staging.intended_replacement_sha256);
  assert.equal(pin.intended_post_state.fingerprint, pin.intended_replacement_sha256);
  assert.ok(pin.intended_post_state.note.includes(pin.intended_replacement_sha256));
  assert.equal(pin.intended_replacement_sha256, releaseIntendedHash(KEY, fs.readFileSync(path.join(ROOT, SQL192_FILE), 'utf8')));
  assert.deepEqual(pin.function_identities, [FN]);
  assert.deepEqual(pin.function_identities, [...staging.function_identities]);
  assert.deepEqual(pin.predecessors, ['sql150']);
  assert.deepEqual(pin.predecessors, RELEASE_SQL_SPECS[KEY].predecessors);
  assert.equal(pin.authorization_phrase, 'APPLY_EXTERNAL_DISBURSEMENT_PAST_CHECK_AMOUNT');
  for (const k of ['admin_login', 'rds_identifier', 'rds_host', 'admin_secret_arn']) assert.equal(pin[k], SQL96_PIN[k], k);
  assert.equal(pin.tooling.status, 'built');
  assert.equal(pin.tooling.production_tool, RELEASE_PRODUCTION[KEY].cli);
  assert.equal(pin.tooling.production_tool, 'scripts/deployment-guard/sql192-external-disbursement-past-check-amount-production-apply.mjs');
  assert.equal(pin.tooling.staging_workflow_choice, RELEASE_SQL_SPECS[KEY].choice);
  assert.equal(pin.tooling.one_shot_migration, KEY);
  assert.equal(pin.tooling.runbook, 'ops/production-sql-192-apply.md');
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
  assert.equal(tool.allowed_key, 'sql192_production_apply_allowed');
  assert.equal(tool.runs_before, undefined);
  assert.equal(tool.inspect_requires, undefined);
  assert.doesNotMatch(JSON.stringify(tool), /[0-9a-f]{64}/);
  const rows = JSON.stringify(readJson('ops/deployment-guard/bypass-inventory.json'));
  assert.match(rows, /"path":"scripts\/deployment-guard\/sql192-external-disbursement-past-check-amount-production-apply\.mjs","classification":"GUARDED","capabilities":\["sql192-production-apply"\]/);
  assert.match(rows, /sql190, sql191, sql192, sql193, sql194, sql195, sql196, sql197, sql198, sql199, sql200, sql201, sql202, sql203, sql204, sql205, sql206, sql207, sql209, sql211\)/);
  const scripts = readJson('package.json').scripts;
  const workflow = fs.readFileSync(path.join(ROOT, '.github/workflows/deployment-guard.yml'), 'utf8');
  for (const name of ['aws/tests/release-sql192-executor.test.mjs', 'aws/tests/release-sql192-production-apply.test.mjs', 'aws/tests/sql192-external-disbursement-past-check-amount-pg.test.mjs']) {
    assert.ok(scripts['test:deployment-guard'].includes(name), name);
    assert.ok(workflow.includes(name), name);
  }
});

test('order: predecessor and superseded SQL 150 (its function replaced in place, same ACL); the prerequisites and definer relations are SQL 150\'s; no overlay plan entry; the runbook, one-shot doc and README name it', () => {
  const spec = RELEASE_SQL_SPECS[KEY];
  assert.deepEqual(spec.predecessors, ['sql150']);
  assert.deepEqual(spec.supersedes, ['sql150']);
  for (const absent of ['refuse_after', 'runs_before', 'production_only', 'production_noop', 'added_columns', 'constraints', 'tables', 'indexes', 'triggers', 'policies', 'altered_relations', 'render', 'counts', 'extra_preconditions']) {
    assert.equal(spec[absent], undefined, absent);
  }
  // The function keeps SQL 150's ACL (EXECUTE checksops and the owner; PUBLIC, anon, authenticated, service_role revoked).
  assert.deepEqual(spec.functions, RELEASE_SQL_SPECS.sql150.functions);
  assert.deepEqual(spec.functions.map((f) => f.identity), [FN]);
  assert.deepEqual(spec.prerequisites, RELEASE_SQL_SPECS.sql150.prerequisites);
  assert.deepEqual(spec.definer_writes, RELEASE_SQL_SPECS.sql150.definer_writes);
  // SQL 150 (and SQL 147 before it) is applied in production and its pin is retired; this change does not touch it.
  for (const earlier of ['sql147', 'sql150']) {
    const retired = loadReleaseProductionPin(earlier, ROOT);
    assert.equal(retired.execute, false, earlier);
    assert.equal(retired.applied.result, 'applied', earlier);
  }
  // The file's own prerequisite list: every object and column it checks is in the spec, and the reverse.
  const text = fs.readFileSync(path.join(ROOT, SQL192_FILE), 'utf8');
  const objects = [...text.matchAll(/^\s+\('([^']+)', (?:pg_catalog\.to_reg|\(SELECT r\.oid)/gm)].map((m) => m[1]);
  const columns = [...text.matchAll(/\('(disbursement_batches|disbursement_splits|check_intake_items|payment_transfers|stakeholder_accounts|check_stakeholders)', '([a-z_]+)'\)/g)]
    .map((m) => `column public.${m[1]}.${m[2]}`);
  assert.deepEqual(spec.prerequisites, [...objects, ...columns]);
  // Only SQL 147, SQL 150 and SQL 192 define the function.
  for (const key of Object.keys(RELEASE_SQL_SPECS).filter((k) => !['sql147', 'sql150', KEY].includes(k))) {
    assert.ok(!(RELEASE_SQL_SPECS[key].functions || []).some((f) => f.identity === FN), key);
  }
  assert.match(COMMITTED.order_note, /^Predecessor SQL 150; supersedes SQL 150 \(owner 2026-12-14/);
  for (const value of ['sql192_prerequisite_missing', 'sql192_definer_cannot_write', 'predecessors_applied', 'functions_owned_by_login',
    'definer_can_write_relations', "SQL 90's aws_can_write_tenant(uuid)", 'no API, Lambda or SPA change is part of this pin', DERIVED_PRE]) {
    assert.ok(COMMITTED.order_note.includes(value), value);
  }
  // Nothing in the overlay plan waits on SQL 192.
  const plan = readJson('ops/deployment-guard/production-api-overlay-plan.json');
  assert.equal(plan.sql_prerequisites?.[SQL192_FILE], undefined);
  assert.doesNotMatch(JSON.stringify(plan), /192_external_disbursement_past_check_amount/);
  const runbook = fs.readFileSync(path.join(ROOT, COMMITTED.tooling.runbook), 'utf8');
  for (const value of [COMMITTED.intended_replacement_sha256, COMMITTED.source_sha256, DERIVED_PRE, 'APPLY_EXTERNAL_DISBURSEMENT_PAST_CHECK_AMOUNT',
    'executor package refresh through the guarded staging executor\n   `deploy` mode']) {
    assert.ok(runbook.includes(value), value);
  }
  assert.ok(runbook.includes("**Status:** applied in staging (wave 84, 2026-12-14, apply run 49307922747); staging acceptance: the staging apply under the owner's run approval; production pin execute-authorized on production's own pre-state (read-only inspect SSM `57972fbd-0c01-487e-b2cf-2494c7cba674`, 2026-12-14) by the owner-approved pin change; applied to production (2026-12-14); the production pin is retired (`execute: false`)."));
  assert.match(runbook, /\*\*Production apply \(2026-12-14\)\.\*\* /);
  assert.match(runbook, /\*\*Production inspect \(2026-12-14\)\.\*\* Read-only `--inspect`/);
  const oneShot = fs.readFileSync(path.join(ROOT, 'ops/production-sql-one-shot.md'), 'utf8');
  assert.match(oneShot, /\| `sql192` \|/);
  assert.match(oneShot, /`sql190`, `sql191`, `sql192`, `sql193`, `sql194`, `sql195`, `sql196`, `sql197`, `sql198`, `sql199`, `sql200`, `sql201`, `sql202`, `sql203`, `sql204`, `sql205`, `sql206`, `sql207`, `sql209`, `sql211`\) \|/);
  assert.match(fs.readFileSync(path.join(ROOT, 'ops/deployment-guard/README.md'), 'utf8'), /sql192-external-disbursement-past-check-amount-production-apply\.mjs --inspect/);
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

  // The committed (authorized) pin allows only the manifest bound to its recorded pre-state: not another hash, not the
  // intended state.
  // An execute-authorized copy of the committed (retired) pin allows only the manifest bound to its recorded pre-state; the
  // retired pin refuses before connecting.
  const AUTHORIZED = Object.freeze({ ...COMMITTED, execute: true, authorization: 'Owner approved 2026-12-14 (test copy of the execute-authorized pin before its record-and-retire change)' });
  assert.equal((await executeReleaseProductionApply(KEY, manifest(COMMITTED), { root: ROOT, connect: neverConnect, consumedPath: consumedPath() })).ok, false);
  const committedOk = await evaluateReleaseProductionApply(KEY, manifest(AUTHORIZED), { root: ROOT, pin: AUTHORIZED });
  assert.equal(committedOk.ok, true, JSON.stringify(committedOk));
  assert.equal(committedOk.details.sql192_production_apply_allowed, true);
  assert.equal(committedOk.details.staging_acceptance, STAGING_ACCEPTANCE_REF);
  assert.equal((await evaluateReleaseProductionApply(KEY, { ...manifest(AUTHORIZED), live_definition_sha256: PRE, expected_live_definition_sha256: PRE }, { root: ROOT, pin: AUTHORIZED })).code, CODES.SQL_COLLISION);
  const onIntended = COMMITTED.intended_replacement_sha256;
  assert.equal((await evaluateReleaseProductionApply(KEY, { ...manifest(AUTHORIZED), live_definition_sha256: onIntended, expected_live_definition_sha256: onIntended }, { root: ROOT, pin: AUTHORIZED })).ok, false);

  const pin = approved();
  const allowed = await evaluateReleaseProductionApply(KEY, manifest(pin), { root: ROOT, pin });
  assert.equal(allowed.ok, true, JSON.stringify(allowed));
  assert.equal(allowed.details.sql192_production_apply_allowed, true);
  assert.equal((await precheckReleaseProductionApply(KEY, manifest(pin), { root: ROOT, pin, connect: neverConnect, consumedPath: consumedPath() })).ok, true);
  const otherLive = { ...manifest(pin), expected_live_definition_sha256: 'f'.repeat(64), live_definition_sha256: 'f'.repeat(64) };
  assert.equal((await evaluateReleaseProductionApply(KEY, otherLive, { root: ROOT, pin })).code, CODES.SQL_COLLISION);
  const otherStaging = { ...manifest(pin), staging_acceptance: { ok: true, reference: 'https://example.invalid/x' } };
  assert.equal((await evaluateReleaseProductionApply(KEY, otherStaging, { root: ROOT, pin })).code, CODES.PRODUCTION_APPROVAL_REQUIRED);
  // SQL 150's phrase does not authorize SQL 192.
  assert.equal((await precheckReleaseProductionApply(KEY, { ...manifest(pin), authorization_phrase: 'APPLY_EXTERNAL_DISBURSEMENT_UP_TO_CHECK_AMOUNT' }, { root: ROOT, pin, consumedPath: consumedPath() })).code, CODES.PRODUCTION_APPROVAL_REQUIRED);
  const off = approved({ execute: false });
  const ctx = { root: ROOT, pin: off, connect: neverConnect, consumedPath: consumedPath() };
  assert.equal((await precheckReleaseProductionApply(KEY, manifest(off), ctx)).code, CODES.GUARD_APPLY_FORBIDDEN);
  assert.equal((await executeReleaseProductionApply(KEY, manifest(off), ctx)).code, CODES.GUARD_APPLY_FORBIDDEN);
  // A tampered file hash is a reconciliation stop.
  assert.equal(readPinnedReleaseSql(KEY, ROOT, { ...COMMITTED, source_sha256: 'f'.repeat(64) }).code, CODES.SQL_COLLISION);

  // CLI: --apply with the committed pin, read from disk, and a manifest on another pre-state refuses without connecting
  // or spending a receipt; credential flags are refused.
  const file = path.join(os.tmpdir(), `sql192-cli-${process.pid}.json`);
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
