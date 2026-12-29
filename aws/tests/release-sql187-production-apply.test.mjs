/**
 * Production tool for SQL 187 (scripts/deployment-guard/sql187-partner-api-connections-production-apply.mjs on
 * lib/release-sql-production-apply.mjs and lib/release-sql-production-cli.mjs). The database half of the partner API
 * (owner 2026-12-07): four tables (RLS on, no policy, no grant), sixteen functions (EXECUTE checksops on twelve) and one
 * AFTER UPDATE trigger on check_intake_items that queues a partner's events.
 * release-sql90-97-production-apply.test.mjs runs every release key (SQL 187 included) through the shared refusals;
 * this file covers SQL 187's own:
 *
 *   - the pin has the release pin shape; it was execute-authorized (owner-approved pin change of 2026-12-08, #2267), is
 *     applied (2026-12-08, "Run the SQL 187 production apply") and retired (execute false, the apply run recorded in applied), with the
 *     recorded production pre-state (read-only inspect SSM d670653f; everything SQL 187 creates absent, the same as
 *     staging's) and the staging apply (run 47923346574) as its acceptance; it is in step with the staging pin, the
 *     one-shot, the bypass inventory and the test lists;
 *   - no predecessor, supersedes nothing; four tables, sixteen functions and one trigger, one altered relation
 *     (check_intake_items, for the trigger), no column or constraint on an existing table; the overlay plan holds only
 *     the DB validator on it (recorded live in staging, not in production); the runbook, one-shot doc and README name it;
 *   - the pending (pre-authorization) pin refuses before connecting; the committed (retired) pin refuses before
 *     connecting, and an execute-authorized copy of it allows only the manifest bound to its recorded pre-state; an approved, accepted copy evaluates for the manifest built from it,
 *     and refuses with execute false, another live hash, another staging reference or a wrong phrase; the CLI spends no
 *     receipt.
 * The behavior on PostgreSQL 16 is aws/tests/sql187-partner-api-connections-pg.test.mjs; the executor path is
 * aws/tests/release-sql187-executor.test.mjs.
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
import { main } from '../../scripts/deployment-guard/sql187-partner-api-connections-production-apply.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '../..');
const KEY = 'sql187';
const SQL187_FILE = 'aws/workflows/sql/187_partner_api_connections.sql';
const TABLES = Object.freeze(['public.partner_api_connections', 'public.partner_api_check_links', 'public.partner_api_events', 'public.partner_api_rate_windows']);
const OWNER_ONLY = Object.freeze(['public.aws_partner_api_check_snapshot(uuid, uuid)', 'public.aws_partner_api_enqueue(uuid, text, text, jsonb)',
  'public.aws_partner_api_caller_connection(uuid)', 'public.aws_partner_api_on_check_change()']);
const TRIGGER = 'aws_partner_api_check_change';
/** The expected pre-state: everything SQL 187 creates absent. */
const DERIVED_PRE = releaseStateHash(KEY, {});
const COMMITTED = loadReleaseProductionPin(KEY, ROOT);
const SQL96_PIN = loadReleaseProductionPin('sql96', ROOT);
const STAGING_REF = 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/0000000000';
const PRE = 'e'.repeat(64);
// SQL 187's recorded production pre-state (read-only inspect of 2026-12-08, SSM d670653f, main 41834d33): everything SQL
// 187 creates absent; the derived absent state, the same one staging read before its apply.
const PRODUCTION_PRE = '2148616af3371d6cea67bcfe0597cc26d768c0d62d1238e370624c809284256d';
// The guarded staging apply (from the same pre-state).
const STAGING_ACCEPTANCE_REF = 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/47923346574';
// The owner's words for SQL 187, quoted in the authorization.
const OWNER_WORDS = Object.freeze(['"keep the caps and start the SQL 187 tooling PR"', '"start the staging executor deploy for SQL 187 once it merges"',
  '"I approve the staging read-live for SQL 187"', '"open the staging pin PR for SQL 187"', '"Merge 2257"', '"run the staging executor redeploy for SQL 187"',
  '"Run the fresh staging read-live and then the staging apply for SQL 187"', '"Run the post-apply staging read-live for SQL 187"',
  '"Run the read-only production inspect for SQL 187"', '"Open the production pin PR for SQL 187"']);
const readJson = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
const keyPaths = (o, p = '') => Object.entries(o).flatMap(([k, v]) => (v && typeof v === 'object' && !Array.isArray(v) ? keyPaths(v, `${p}${k}.`) : [`${p}${k}`]));
const neverConnect = async () => { throw new Error('should-not-connect'); };
const consumedPath = () => path.join(os.tmpdir(), `sql187-prod-consumed-${process.pid}-${Math.random().toString(16).slice(2)}.json`);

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
    build_timestamp: '2026-12-07T00:00:00.000Z',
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

test('pin: the release pin shape, applied and retired (owner approved 2026-12-08 on the staging apply; applied 2026-12-08), in step with the staging pin, the one-shot, the inventory and the test lists', () => {
  const pin = COMMITTED;
  const staging = STAGING[KEY];
  const shape = new Set(keyPaths(SQL96_PIN).filter((k) => !/^(applied|production_evidence)(\.|$)/.test(k)));
  assert.deepEqual([...shape].filter((k) => !keyPaths(pin).includes(k)), [], 'lacks the engine pin shape');
  // The record-and-retire change adds applied and production_evidence on top of the engine pin shape.
  assert.deepEqual(keyPaths(pin).filter((k) => !shape.has(k) && !/^(applied|production_evidence)(\.|$)/.test(k)), []);
  assert.equal(pin.id, RELEASE_SQL_SPECS[KEY].production_pin_rel.split('/').pop().replace(/\.json$/, ''));
  assert.equal(pin.migration, KEY);
  // Owner-approved pin change of 2026-12-08: the read-only production inspect (SSM d670653f, main 41834d33) recorded as
  // the pre-state; the staging apply (run 47923346574, from the same pre-state) as the acceptance.
  // Then applied 2026-12-08 under the owner's own words for that run, and retired.
  assert.equal(pin.execute, false);
  assert.match(pin.authorization, /^Applied to production on 2026-12-08; execute is false again/);
  for (const words of [...OWNER_WORDS, '"Open the production pin PR for SQL 187"', '"Merge 2267 when green"', '"Run the SQL 187 production apply"']) assert.ok(pin.authorization.includes(words), words);
  assert.ok(pin.authorization.includes('(2148616a -> 501a8a7b)'));
  const applied = pin.applied;
  assert.deepEqual([applied.date, applied.result, applied.apply_ssm_command_id, applied.inspect_ssm_command_id, applied.one_shot_run_id, applied.one_use_id, applied.one_use_id_consumed, applied.owner_approval],
    ['2026-12-08', 'applied', '5c3d07ea-0973-4057-b751-5dba1dbea099', '8f142fb4-893c-437b-a72a-220d9cecf4b8', 'c19da6d2-92d9-4aa5-946f-8c40c0b0bcb8', 'sql187-prod-8a874ebe-2193-4b9b-8bf0-408a5f74d1c3', true, 'Run the SQL 187 production apply']);
  assert.equal(applied.workstream_id, 'prod-sql187-partner-api-connections-20261208');
  assert.equal(applied.source_commit, '9376da673d3af955b295244217cd38c24d480230');
  assert.equal(applied.source_tarball.sha256, 'bc283fdba463d06514fed4aa695b3d3342992503b3d64d1f6e78f9c27b27da27');
  assert.match(applied.source_staged_by, /^sql53-temporary-transfer\.yml run 48093209686 /);
  assert.equal(applied.migration_source_sha256, pin.source_sha256);
  // The output was read whole (SSM's truncated part plus the read-back of the runner's output file): manifest_sha256 is recorded.
  assert.equal(applied.manifest_sha256, '7b63cb782a88ff3acbd44c591fc5b72894a3e1f986c6fddb16d5498ced2d5d3a');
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
  assert.deepEqual(after.functions, pin.function_identities.map((identity) => ({ name: identity.replace(/^public\./, ''), state: 'intended' })));
  assert.deepEqual(after.function_acl.filter((f) => f.acl.length === 1).map((f) => f.name),
    ['aws_partner_api_check_snapshot(uuid, uuid)', 'aws_partner_api_enqueue(uuid, text, text, jsonb)', 'aws_partner_api_caller_connection(uuid)', 'aws_partner_api_on_check_change()']);
  for (const f of after.function_acl) assert.deepEqual(f.acl, f.acl.length === 1 ? ['owner EXECUTE'] : ['checksops EXECUTE', 'owner EXECUTE'], f.name);
  assert.deepEqual(after.tables.map((t) => [t.name, t.state, t.rls, t.policy_count]),
    [['partner_api_connections', 'intended', true, 0], ['partner_api_check_links', 'intended', true, 0], ['partner_api_events', 'intended', true, 0], ['partner_api_rate_windows', 'intended', true, 0]]);
  assert.deepEqual(after.triggers, [{ name: 'check_intake_items aws_partner_api_check_change', state: 'intended' }]);
  assert.deepEqual([after.policies, after.table_privileges], [[], []]);
  assert.deepEqual(applied.receipt.release_sql_inspect, after);
  // The operator's note says what was observed and names the runs; the one-shot's own note is unchanged.
  assert.match(applied.one_shot_note, /^One production-sql-one-shot run verified the source, .* and ran the post-apply inspect\.$/);
  for (const text of ['5c3d07ea-0973-4057-b751-5dba1dbea099', '8f142fb4-893c-437b-a72a-220d9cecf4b8', '93660872-b95d-44fa-9854-23731710a6e7', '77f24050-811b-412a-9c05-6d047338b389', '8dc2c5a1-b49c-49b8-a1af-6f4f4131d49b', 'transfer run 48093209686',
    '429dd302a306676a4bf0c535393b08d070af78632866a5fa5253bf27e7933ec2', 'Production acceptance: not reported by the owner when this was recorded']) assert.ok(applied.operator_note.includes(text), text);
  for (const text of ['5c3d07ea-0973-4057-b751-5dba1dbea099', 'c19da6d2-92d9-4aa5-946f-8c40c0b0bcb8', '8f142fb4-893c-437b-a72a-220d9cecf4b8', '93660872-b95d-44fa-9854-23731710a6e7']) {
    assert.ok(pin.production_evidence['2026-12-08 apply'].includes(text), text);
  }
  assert.equal(pin.expected_live_definition_sha256, PRODUCTION_PRE);
  assert.equal(PRODUCTION_PRE, DERIVED_PRE);
  // Staging's pre-state is production's: everything SQL 187 creates absent in both.
  assert.equal(pin.expected_live_definition_sha256, staging.expected_live_definition_sha256);
  assert.notEqual(pin.expected_live_definition_sha256, pin.intended_replacement_sha256);
  assert.equal(pin.production_inspect.status, 'recorded');
  assert.equal(pin.production_inspect.date, '2026-12-08');
  assert.equal(pin.production_inspect.live_definition_sha256, PRODUCTION_PRE);
  assert.equal(pin.production_inspect.ssm_command_id, 'd670653f-558e-4208-86d3-3090bf125f9c');
  assert.equal(pin.production_inspect.source_commit, '41834d33e87063b04c335fe56859dc99703fdd6c');
  assert.equal(pin.production_inspect.read_only, true);
  assert.equal(pin.production_inspect.connected_as, 'checksops_admin');
  assert.equal(pin.production_inspect.apply_preconditions_met, false);
  assert.deepEqual(pin.production_inspect.precondition_failures, []);
  for (const text of ['bec26a16809f47a7e2393ff30e2d9beed065ecad87a9e572a1361b311aa9b47c', 'run 47982588575',
    'already_applied false, missing_dependencies [], prerequisites_missing [], predecessors {}, successors_applied [], precondition_failures []',
    'ok true, read_only true, source_ok true, connected as checksops_admin, pin_execute false',
    'the sixteen functions absent', 'the four tables absent', 'definer_writes ok for all 3',
    'prerequisites_missing []', 'predecessors {}', 'definer_can_write_relations', DERIVED_PRE, COMMITTED.intended_replacement_sha256]) {
    assert.ok(pin.production_inspect.note.includes(text), text);
  }
  assert.match(pin.production_inspect.note, /If already_applied is true, prerequisites_missing is not \[\] or precondition_failures is not \[\], stop/);
  assert.ok(pin.production_inspect.note.includes(' Earlier: Pending: no release-engine production inspect has been run for SQL 187 yet'));
  assert.deepEqual([pin.staging_acceptance.ok, pin.staging_acceptance.reference], [true, STAGING_ACCEPTANCE_REF]);
  assert.match(pin.staging_acceptance.basis, /^Guarded staging SQL executor apply of sql187-partner-api-connections, run 47923346574/);
  assert.match(pin.staging_acceptance.basis, /wave 79/);
  assert.match(pin.staging_acceptance.basis, /executor inspect run 47921333798/);
  assert.match(pin.staging_acceptance.basis, /read-live run 47922715303/);
  assert.ok(pin.staging_acceptance.basis.includes(`before ${staging.expected_live_definition_sha256}, after ${pin.intended_replacement_sha256} == intended`));
  assert.match(pin.staging_acceptance.basis, /Read-live run 47981916955 .* then reported already_applied true/);
  assert.match(pin.staging_acceptance.basis, /Staging's pre-state is production's/);
  assert.deepEqual(Object.keys(pin.staging_acceptance).sort(), ['basis', 'ok', 'reference']);
  assert.equal(pin.filename, SQL187_FILE);
  assert.equal(pin.source_sha256, staging.source_sha256);
  assert.equal(pin.staging_pin_commit, staging.commit);
  assert.equal(pin.intended_replacement_sha256, staging.intended_replacement_sha256);
  assert.equal(pin.intended_post_state.fingerprint, pin.intended_replacement_sha256);
  assert.equal(pin.intended_replacement_sha256, releaseIntendedHash(KEY, fs.readFileSync(path.join(ROOT, SQL187_FILE), 'utf8')));
  assert.equal(pin.function_identities.length, 16);
  assert.deepEqual(pin.function_identities, [...staging.function_identities]);
  assert.deepEqual(pin.function_identities, RELEASE_SQL_SPECS[KEY].functions.map((f) => f.identity));
  assert.deepEqual(pin.predecessors, []);
  assert.deepEqual(pin.predecessors, RELEASE_SQL_SPECS[KEY].predecessors);
  assert.equal(pin.authorization_phrase, 'ADD_PARTNER_API_CONNECTIONS');
  for (const k of ['admin_login', 'rds_identifier', 'rds_host', 'admin_secret_arn']) assert.equal(pin[k], SQL96_PIN[k], k);
  assert.equal(pin.tooling.status, 'built');
  assert.equal(pin.tooling.production_tool, RELEASE_PRODUCTION[KEY].cli);
  assert.equal(pin.tooling.production_tool, 'scripts/deployment-guard/sql187-partner-api-connections-production-apply.mjs');
  assert.equal(pin.tooling.staging_workflow_choice, RELEASE_SQL_SPECS[KEY].choice);
  assert.equal(pin.tooling.one_shot_migration, KEY);
  assert.equal(pin.tooling.runbook, 'ops/production-sql-187-apply.md');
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
  assert.equal(tool.allowed_key, 'sql187_production_apply_allowed');
  assert.equal(tool.runs_before, undefined);
  assert.equal(tool.inspect_requires, undefined);
  assert.doesNotMatch(JSON.stringify(tool), /[0-9a-f]{64}/);
  const rows = JSON.stringify(readJson('ops/deployment-guard/bypass-inventory.json'));
  assert.match(rows, /"path":"scripts\/deployment-guard\/sql187-partner-api-connections-production-apply\.mjs","classification":"GUARDED","capabilities":\["sql187-production-apply"\]/);
  assert.match(rows, /sql185, sql186, sql187, sql188, sql189, sql190, sql191, sql192, sql193, sql194, sql195, sql196, sql197, sql198, sql199, sql200, sql201, sql202, sql203, sql204, sql205, sql206, sql207, sql209, sql211\)/);
  const scripts = readJson('package.json').scripts;
  const workflow = fs.readFileSync(path.join(ROOT, '.github/workflows/deployment-guard.yml'), 'utf8');
  for (const name of ['aws/tests/release-sql187-executor.test.mjs', 'aws/tests/release-sql187-production-apply.test.mjs', 'aws/tests/sql187-partner-api-connections-pg.test.mjs']) {
    assert.ok(scripts['test:deployment-guard'].includes(name), name);
    assert.ok(workflow.includes(name), name);
  }
});

test('order: no predecessor, supersedes nothing; four tables, sixteen functions and one trigger, check_intake_items altered for the trigger only; no overlay plan entry; the runbook, one-shot doc and README name it', () => {
  const spec = RELEASE_SQL_SPECS[KEY];
  assert.deepEqual(spec.predecessors, []);
  for (const absent of ['supersedes', 'refuse_after', 'runs_before', 'production_only', 'production_noop', 'added_columns', 'constraints', 'policies', 'indexes',
    'table_privileges', 'column_acl', 'acl_functions', 'dropped_functions', 'counts', 'extra_preconditions']) {
    assert.equal(spec[absent], undefined, absent);
  }
  const revokes = ['PUBLIC EXECUTE', 'anon EXECUTE', 'authenticated EXECUTE', 'service_role EXECUTE'];
  assert.deepEqual(spec.functions.map((f) => [f.identity, f.acl, f.revokes]), COMMITTED.function_identities.map((identity) => [identity,
    OWNER_ONLY.includes(identity) ? ['owner EXECUTE'] : ['checksops EXECUTE', 'owner EXECUTE'], revokes]));
  assert.equal(spec.functions.filter((f) => f.acl.includes('checksops EXECUTE')).length, 12);
  assert.deepEqual(spec.tables.map((t) => [t.name, t.rls, t.forced, t.acl]), TABLES.map((name) => [name, true, false, []]));
  assert.deepEqual(spec.triggers.map((tr) => [tr.table, tr.name]), [['public.check_intake_items', TRIGGER]]);
  assert.match(spec.triggers[0].def, /^CREATE TRIGGER aws_partner_api_check_change AFTER UPDATE ON public\.check_intake_items FOR EACH ROW WHEN \(.*\) EXECUTE FUNCTION public\.aws_partner_api_on_check_change\(\)$/);
  assert.deepEqual(spec.altered_relations, ['public.check_intake_items']);
  assert.deepEqual(spec.definer_writes, ['public.tenants', 'public.tenant_users', 'public.check_intake_items']);
  // The file's own prerequisite list, every entry.
  const text = fs.readFileSync(path.join(ROOT, SQL187_FILE), 'utf8');
  for (const name of spec.prerequisites) {
    const bare = name.replace(/^(column|role) /, '').replace(/^public\./, '');
    const [tbl, col] = bare.split('.');
    if (name.startsWith('column ')) assert.ok(text.includes(`('${tbl}', '${col}')`), name);
    else if (/^public\.[a-z_]+$/.test(name)) assert.ok(text.includes(`('${bare}', '`), name);
    else assert.ok(text.includes(`'${name}'`), name);
  }
  // No other release migration names the tables, the functions or the trigger, except SQL 209 (company keys and alert
  // addresses), which uses them (prerequisites, definer_writes, foreign keys, a trigger of its own on partner_api_events)
  // and creates or replaces none of them.
  const own = RELEASE_SQL_SPECS[KEY];
  for (const key of Object.keys(RELEASE_SQL_SPECS).filter((k) => k !== KEY)) {
    const other = JSON.stringify(RELEASE_SQL_SPECS[key]);
    if (key === 'sql209') {
      const later = RELEASE_SQL_SPECS[key];
      for (const kind of ['functions', 'tables', 'triggers']) {
        const name = (row) => row.identity || row.name;
        assert.deepEqual(later[kind].map(name).filter((n) => own[kind].map(name).includes(n)), [], `${key} ${kind}`);
      }
      continue;
    }
    assert.ok(!other.includes('partner_api_'), key);
  }
  assert.match(COMMITTED.order_note, /^No predecessor; SQL 187 replaces, supersedes and refuses after nothing, and nothing names it\. Owner 2026-12-07: "ClaimTitan is interested in integrating with ChecksOps"/);
  for (const value of ['sql187_prerequisite_missing', 'sql187_unexpected_table', 'sql187_partner_event_failed', 'created_tables_absent_or_intended',
    'altered_relations_owned_by_login', 'definer_can_write_relations', 'not_authorized', 'invalid_key', 'connection_suspended', 'rate_limited',
    'at most 10 active connections per company', '120 requests per minute', 'public.partner_api_events_sequence_seq',
    'No API, Lambda or SPA change is part of this pin', DERIVED_PRE]) {
    assert.ok(COMMITTED.order_note.includes(value), value);
  }
  // Only the DB validator waits on SQL 187 (2026-12-08, owner "Fix it"): its bytes justify the trigger on check_intake_items by
  // name (199). SQL 187 is recorded live in staging (staging-sql-live.json, run 47923346574) and, by the SQL 187 prerequisite
  // record change (2026-12-09), verified_live in the plan's sql_prerequisites from this pin's applied record, which releases it.
  const plan = readJson('ops/deployment-guard/production-api-overlay-plan.json');
  assert.equal(plan.sql_prerequisites[SQL187_FILE].verified_live, true);
  assert.ok(plan.sql_prerequisites[SQL187_FILE].evidence.includes(COMMITTED.applied.apply_ssm_command_id));
  assert.ok(plan.sql_prerequisites[SQL187_FILE].evidence.includes(COMMITTED.applied.receipt.after_hash.slice(0, 8)));
  // (The partner API routes plan, 2026-12-08, planning only, adds partner-api.mjs and partner-connections.mjs, which call SQL
  // 187's functions: held on it the same way and released by the same record. Since the SQL 195 validator plan, 2026-12-15,
  // the validator's row waits on SQL 195 instead, 200.)
  assert.deepEqual(Object.keys(plan.members).filter((m) => plan.members[m].sql_before === SQL187_FILE), ['partner-api.mjs', 'partner-connections.mjs']);
  assert.equal(plan.members['db-readonly-validate.mjs'].sql_before, 'aws/workflows/sql/204_claimtitan_note_outbox.sql');
  const staging187 = readJson('ops/deployment-guard/staging-sql-live.json').sql[SQL187_FILE];
  assert.equal(staging187.verified_live, true);
  assert.match(staging187.evidence, /run 47923346574/);
  const validator = fs.readFileSync(path.join(ROOT, 'aws/functions/api/db-readonly-validate.mjs'), 'utf8');
  assert.match(validator, /export const EXPECTED_PUBLIC_TRIGGERS = 201;/);
  assert.match(validator, /table: 'check_intake_items',\n\s+trigger: 'aws_partner_api_check_change',\n\s+functionName: 'aws_partner_api_on_check_change'/);
  const runbook = fs.readFileSync(path.join(ROOT, COMMITTED.tooling.runbook), 'utf8');
  for (const value of [COMMITTED.intended_replacement_sha256, COMMITTED.source_sha256, DERIVED_PRE, 'ADD_PARTNER_API_CONNECTIONS', 'tables[].identity']) {
    assert.ok(runbook.includes(value), value);
  }
  assert.ok(runbook.includes("**Status:** applied in staging (wave 79, 2026-12-07, apply run 47923346574); staging acceptance: the staging apply under the owner's run approval (\"Run the fresh staging read-live and then the staging apply for SQL 187\"); production pin execute-authorized on production's own pre-state (read-only inspect SSM `d670653f-558e-4208-86d3-3090bf125f9c`, 2026-12-08) by the owner-reviewed pin change; applied to production (2026-12-08); the production pin is retired (`execute: false`)."));
  assert.match(runbook, /\*\*Production apply \(2026-12-08\)\.\*\* /);
  assert.match(runbook, /\*\*Production inspect \(2026-12-08\)\.\*\* Read-only `--inspect`/);
  const oneShot = fs.readFileSync(path.join(ROOT, 'ops/production-sql-one-shot.md'), 'utf8');
  assert.match(oneShot, /\| `sql187` \|/);
  assert.match(oneShot, /`sql185`, `sql186`, `sql187`, `sql188`, `sql189`, `sql190`, `sql191`, `sql192`, `sql193`, `sql194`, `sql195`, `sql196`, `sql197`, `sql198`, `sql199`, `sql200`, `sql201`, `sql202`, `sql203`, `sql204`, `sql205`, `sql206`, `sql207`, `sql209`, `sql211`\) \|/);
  assert.match(fs.readFileSync(path.join(ROOT, 'ops/deployment-guard/README.md'), 'utf8'), /sql187-partner-api-connections-production-apply\.mjs --inspect/);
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
  const AUTHORIZED = Object.freeze({ ...COMMITTED, execute: true, authorization: 'Owner approved 2026-12-08 (test copy of the execute-authorized pin before its record-and-retire change)' });
  assert.equal((await executeReleaseProductionApply(KEY, manifest(COMMITTED), { root: ROOT, connect: neverConnect, consumedPath: consumedPath() })).ok, false);
  const committedOk = await evaluateReleaseProductionApply(KEY, manifest(AUTHORIZED), { root: ROOT, pin: AUTHORIZED });
  assert.equal(committedOk.ok, true, JSON.stringify(committedOk));
  assert.equal(committedOk.details.sql187_production_apply_allowed, true);
  assert.equal(committedOk.details.staging_acceptance, STAGING_ACCEPTANCE_REF);
  assert.equal((await evaluateReleaseProductionApply(KEY, { ...manifest(AUTHORIZED), live_definition_sha256: PRE, expected_live_definition_sha256: PRE }, { root: ROOT, pin: AUTHORIZED })).code, CODES.SQL_COLLISION);
  const onIntended = COMMITTED.intended_replacement_sha256;
  assert.equal((await evaluateReleaseProductionApply(KEY, { ...manifest(AUTHORIZED), live_definition_sha256: onIntended, expected_live_definition_sha256: onIntended }, { root: ROOT, pin: AUTHORIZED })).ok, false);

  const pin = approved();
  const allowed = await evaluateReleaseProductionApply(KEY, manifest(pin), { root: ROOT, pin });
  assert.equal(allowed.ok, true, JSON.stringify(allowed));
  assert.equal(allowed.details.sql187_production_apply_allowed, true);
  assert.equal((await precheckReleaseProductionApply(KEY, manifest(pin), { root: ROOT, pin, connect: neverConnect, consumedPath: consumedPath() })).ok, true);
  const otherLive = { ...manifest(pin), expected_live_definition_sha256: 'f'.repeat(64), live_definition_sha256: 'f'.repeat(64) };
  assert.equal((await evaluateReleaseProductionApply(KEY, otherLive, { root: ROOT, pin })).code, CODES.SQL_COLLISION);
  const otherStaging = { ...manifest(pin), staging_acceptance: { ok: true, reference: 'https://example.invalid/x' } };
  assert.equal((await evaluateReleaseProductionApply(KEY, otherStaging, { root: ROOT, pin })).code, CODES.PRODUCTION_APPROVAL_REQUIRED);
  // Another migration's phrase (SQL 176's, SQL 186's) does not authorize SQL 187.
  for (const phrase of ['QUEUE_PUSH_NOTIFICATIONS', 'ADD_SECOND_LOSS_DRAFT']) {
    assert.equal((await precheckReleaseProductionApply(KEY, { ...manifest(pin), authorization_phrase: phrase }, { root: ROOT, pin, consumedPath: consumedPath() })).code, CODES.PRODUCTION_APPROVAL_REQUIRED, phrase);
  }
  const off = approved({ execute: false });
  const ctx = { root: ROOT, pin: off, connect: neverConnect, consumedPath: consumedPath() };
  assert.equal((await precheckReleaseProductionApply(KEY, manifest(off), ctx)).code, CODES.GUARD_APPLY_FORBIDDEN);
  assert.equal((await executeReleaseProductionApply(KEY, manifest(off), ctx)).code, CODES.GUARD_APPLY_FORBIDDEN);
  // A tampered file hash is a reconciliation stop.
  assert.equal(readPinnedReleaseSql(KEY, ROOT, { ...COMMITTED, source_sha256: 'f'.repeat(64) }).code, CODES.SQL_COLLISION);

  // CLI: --apply with the committed pin, read from disk, and a manifest on another pre-state refuses without connecting
  // or spending a receipt; credential flags are refused.
  const file = path.join(os.tmpdir(), `sql187-cli-${process.pid}.json`);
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
