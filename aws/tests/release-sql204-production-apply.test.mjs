/**
 * Production tool for SQL 204 (scripts/deployment-guard/sql204-claimtitan-note-outbox-production-apply.mjs on
 * lib/release-sql-production-apply.mjs and lib/release-sql-production-cli.mjs). Owner 2026-12-20: "Start phase B", the
 * design docs/CLAIMTITAN_PHASE_B_NOTES_DESIGN.md ("accept B1–B6 as recommended and merge PR 2646"), then "Start the
 * migration PR". release-sql90-97-production-apply.test.mjs runs every release key (SQL 204 included) through the shared
 * refusals; this file covers SQL 204's own:
 *
 *   - the pin has the release pin shape; it was execute-authorized (owner-approved pin change of 2026-12-20, #2653), is
 *     applied (2026-12-20, the owner's "Yes" for that run) and retired (execute false, the apply run recorded in
 *     applied), with the recorded production pre-state (read-only inspect SSM a8395d2b; the table, trigger and functions absent, the same as
 *     staging's) and the staging apply (run 50633411233) as its acceptance; it is in step with the staging pin, the
 *     one-shot, the bypass inventory and the test lists;
 *   - no predecessor; one new table (RLS on, one tenant SELECT policy, SELECT for checksops and authenticated, no
 *     credential or note text column), one new trigger on check_intake_items, and four new SECURITY DEFINER functions
 *     (EXECUTE checksops and the owner; the trigger function the owner only); no existing object changed; the overlay
 *     plan holds only the DB validator on it; the runbook, one-shot doc and README name it;
 *   - the pending (pre-authorization) pin refuses before connecting; the committed (retired) pin refuses before
 *     connecting, and an execute-authorized copy of it allows only the manifest bound to its recorded pre-state; an approved, accepted copy evaluates for the manifest built from it, and
 *     refuses with execute false, another live hash, another staging reference or a wrong phrase; the CLI spends no
 *     receipt.
 * The behavior on PostgreSQL 16 is aws/tests/sql204-claimtitan-note-outbox-pg.test.mjs; the executor path is
 * aws/tests/release-sql204-executor.test.mjs.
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
import { main } from '../../scripts/deployment-guard/sql204-claimtitan-note-outbox-production-apply.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '../..');
const KEY = 'sql204';
const SQL204_FILE = 'aws/workflows/sql/204_claimtitan_note_outbox.sql';
const OUTBOX = 'public.claimtitan_note_outbox';
const CHECKS = 'public.check_intake_items';
const TRIGGER = 'aws_claimtitan_note_check_change';
const FUNCTIONS = Object.freeze([
  'public.aws_claimtitan_connection_set_notes(uuid, uuid, boolean, uuid)',
  'public.aws_claimtitan_on_check_change()',
  'public.aws_claimtitan_notes_claim(integer)',
  'public.aws_claimtitan_note_finish(uuid, boolean, integer, text, bigint, integer)',
]);
const API_FUNCTIONS = FUNCTIONS.filter((f) => f !== 'public.aws_claimtitan_on_check_change()');
/** The expected pre-state: the table, its policy, the trigger and the four functions absent. */
const ABSENT_PRE = releaseStateHash(KEY, {});
const COMMITTED = loadReleaseProductionPin(KEY, ROOT);
// SQL 204's recorded production pre-state (read-only inspect of 2026-12-20, SSM a8395d2b, main 994e7f54): the table, its
// policy, the trigger and the four functions absent; the derived pre-state, the same one staging read before its apply.
const PRODUCTION_PRE = '7e9937bd39570660f83d8d3178256f9a3f0f88e861d13188c417197baecb4cba';
// The guarded staging apply (from the same pre-state).
const STAGING_ACCEPTANCE_REF = 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/50633411233';
// The owner's words for the inspect and this pin change, quoted in the authorization.
const OWNER_WORDS = '"Yes" to "Should I run the read-only SQL 204 production inspect?" and "Yes" to "Should I open the SQL 204 production pin PR?"';
const SQL96_PIN = loadReleaseProductionPin('sql96', ROOT);
const STAGING_REF = 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/0000000000';
const PRE = 'e'.repeat(64);
const readJson = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
const keyPaths = (o, p = '') => Object.entries(o).flatMap(([k, v]) => (v && typeof v === 'object' && !Array.isArray(v) ? keyPaths(v, `${p}${k}.`) : [`${p}${k}`]));
const neverConnect = async () => { throw new Error('should-not-connect'); };
const consumedPath = () => path.join(os.tmpdir(), `sql204-prod-consumed-${process.pid}-${Math.random().toString(16).slice(2)}.json`);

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
    build_timestamp: '2026-12-20T00:00:00.000Z',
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

test('pin: the release pin shape, applied and retired (owner approved 2026-12-20 on the staging apply; applied 2026-12-20), in step with the staging pin, the one-shot, the inventory and the test lists', () => {
  const pin = COMMITTED;
  const staging = STAGING[KEY];
  const shape = new Set(keyPaths(SQL96_PIN).filter((k) => !/^(applied|production_evidence)(\.|$)/.test(k)));
  assert.deepEqual([...shape].filter((k) => !keyPaths(pin).includes(k)), [], 'lacks the engine pin shape');
  // The record-and-retire change adds applied and production_evidence on top of the engine pin shape.
  assert.deepEqual(keyPaths(pin).filter((k) => !shape.has(k) && !/^(applied|production_evidence)(\.|$)/.test(k)), []);
  assert.equal(pin.id, RELEASE_SQL_SPECS[KEY].production_pin_rel.split('/').pop().replace(/\.json$/, ''));
  assert.equal(pin.migration, KEY);
  // Owner-approved pin change of 2026-12-20: the read-only production inspect (SSM a8395d2b, main 994e7f54) recorded as
  // the pre-state; the staging apply (run 50633411233, from the same pre-state) as the acceptance.
  // Then applied 2026-12-20 under the owner's own words for that run, and retired.
  assert.equal(pin.execute, false);
  assert.match(pin.authorization, /^Applied to production on 2026-12-20; execute is false again/);
  for (const words of [OWNER_WORDS, 'merged as #2653 (main 1ba534d9)', 'the owner\'s message "Yes"', 'That approval covered that run only']) assert.ok(pin.authorization.includes(words), words);
  assert.ok(pin.authorization.includes('(7e9937bd -> 18eeae91)'));
  const applied = pin.applied;
  assert.deepEqual([applied.date, applied.result, applied.inspect_ssm_command_id, applied.apply_ssm_command_id, applied.one_shot_run_id, applied.one_use_id, applied.one_use_id_consumed, applied.owner_approval],
    ['2026-12-20', 'applied', '7e186565-189b-4e07-a3b4-858440086c1d', '844d1678-f54b-43c0-b341-4f1bce15b29d', '5c920a30-4ea9-4fef-bfca-4ba3d2af5d56', 'sql204-prod-5b3fb833-5200-41c0-9309-06fcfa5a093b', true, 'Yes']);
  assert.equal(applied.workstream_id, 'prod-sql204-claimtitan-note-outbox-20261220');
  assert.equal(applied.operator, 'michaelcarletta-cmd');
  assert.equal(applied.runner, 'i-0c35557c4e5385406');
  assert.equal(applied.source_commit, '1ba534d9187d86dd08b3a43d142320a47b1fd040');
  assert.equal(applied.source_tarball.sha256, '658f67f6a0223e548639e37b0c55d51af1b40861e5a7b212ff9510b1bd007ebd');
  assert.match(applied.source_staged_by, /^sql53-temporary-transfer\.yml run 50647105600 /);
  assert.equal(applied.migration_source_sha256, pin.source_sha256);
  // The whole output came back gzip+base64 in the command's stdout (SSM 844d1678): manifest_sha256 is recorded.
  assert.equal(applied.manifest_sha256, '7de56048f81b0cc811efaffb885c80c52f1609f52b6051d90ff7caaade687a7a');
  assert.equal(applied.manifest_deleted, true);
  assert.deepEqual(applied.steps, ['pin', 'source', 'inspect', 'contracts', 'manifest', 'source-recheck-before-preflight', 'preflight', 'evaluate', 'source-recheck-before-apply', 'apply', 'post-apply-inspect']);
  assert.deepEqual(Object.keys(applied.contract_results), ['claim-ledger', 'tenant-isolation', 'financial-write-protections']);
  for (const c of Object.values(applied.contract_results)) assert.equal(c.ok, true);
  assert.equal(applied.pre_apply_inspect.live_definition_sha256, PRODUCTION_PRE);
  assert.equal(applied.pre_apply_inspect.live_matches_expected, true);
  assert.equal(applied.pre_apply_inspect.already_applied, false);
  assert.deepEqual(applied.pre_apply_inspect.precondition_failures, []);
  assert.deepEqual(applied.pre_apply_inspect.predecessors, {});
  assert.equal(applied.receipt.before_hash, pin.expected_live_definition_sha256);
  assert.equal(applied.receipt.after_hash, pin.intended_replacement_sha256);
  assert.equal(applied.receipt.result, 'applied');
  assert.equal(applied.receipt.sql_file, SQL204_FILE);
  assert.equal(applied.receipt.staging_acceptance, pin.staging_acceptance.reference);
  assert.equal(applied.receipt.unrelated_catalog_sha256, '45e1695643c68e6ad2046647dd438f12ed56dcc3a0268053faaebfeff9eab7b2');
  assert.equal(applied.post_apply_inspect.already_applied, true);
  assert.equal(applied.post_apply_inspect.live_definition_sha256, pin.intended_replacement_sha256);
  assert.deepEqual(applied.post_apply_inspect.precondition_failures, []);
  const after = applied.post_apply_inspect.release_sql_inspect;
  assert.deepEqual(after.tables, [{ name: 'claimtitan_note_outbox', state: 'intended', rls: true, column_count: 18, policy_count: 1 }]);
  assert.deepEqual(after.policies, [{ name: 'claimtitan_note_outbox aws_select_claimtitan_note_outbox', state: 'intended' }]);
  assert.deepEqual(after.triggers, [{ name: `check_intake_items ${TRIGGER}`, state: 'intended' }]);
  for (const f of after.functions) assert.equal(f.state, 'intended', f.name);
  assert.equal(after.functions.length, 4);
  assert.deepEqual(after.function_acl.find((f) => f.name === 'aws_claimtitan_on_check_change()').acl, ['owner EXECUTE']);
  for (const f of after.function_acl.filter((f) => f.name !== 'aws_claimtitan_on_check_change()')) assert.deepEqual(f.acl, ['checksops EXECUTE', 'owner EXECUTE'], f.name);
  assert.deepEqual(after.definer_writes, [{ name: 'check_intake_items', ok: true }, { name: 'claimtitan_connections', ok: true }, { name: 'claimtitan_claim_links', ok: true }]);
  assert.deepEqual(applied.receipt.release_sql_inspect, after);
  // The operator's note says what was observed and names the runs; the one-shot's own note is unchanged.
  assert.match(applied.one_shot_note, /^One production-sql-one-shot run verified the source, .* and ran the post-apply inspect\.$/);
  for (const text of ['844d1678-f54b-43c0-b341-4f1bce15b29d', '7e186565-189b-4e07-a3b4-858440086c1d', 'transfer run 50647105600',
    'a8ed4b0c5f086f9344a3614b5268b01807361ae540a093a3066e52b2c9b37c49', '0a755e7f9ae84db4070300a61f61262b59fff97010ff1d7cdf3f7fbf12853084',
    'a5b2cce15cec0d71877a3a579bdeb5d97498341959a6758d4b80f5e439d395ed',
    'Production acceptance: not reported by the owner when this was recorded']) assert.ok(applied.operator_note.includes(text), text);
  // details.applied is the run's output unchanged: its compact JSON (without the operator's additions) has the recorded hash.
  const own = Object.fromEntries(Object.entries(applied).filter(([k]) => !['source_staged_by', 'migration_source_sha256', 'migration_source_sha256_note', 'inspect_ssm_command_id', 'apply_ssm_command_id', 'manifest_sha256', 'manifest_deleted', 'steps', 'operator_note'].includes(k)));
  assert.equal(createHash('sha256').update(JSON.stringify(own)).digest('hex'), '0a755e7f9ae84db4070300a61f61262b59fff97010ff1d7cdf3f7fbf12853084');
  for (const text of ['7e186565-189b-4e07-a3b4-858440086c1d', '844d1678-f54b-43c0-b341-4f1bce15b29d', '5c920a30-4ea9-4fef-bfca-4ba3d2af5d56']) {
    assert.ok(pin.production_evidence['2026-12-20 apply'].includes(text), text);
  }
  assert.equal(pin.expected_live_definition_sha256, PRODUCTION_PRE);
  assert.equal(PRODUCTION_PRE, ABSENT_PRE);
  // Staging's pre-state is production's: the table, trigger and functions absent in both.
  assert.equal(pin.expected_live_definition_sha256, staging.expected_live_definition_sha256);
  assert.notEqual(pin.expected_live_definition_sha256, pin.intended_replacement_sha256);
  assert.equal(pin.production_inspect.status, 'recorded');
  assert.equal(pin.production_inspect.date, '2026-12-20');
  assert.equal(pin.production_inspect.live_definition_sha256, PRODUCTION_PRE);
  assert.equal(pin.production_inspect.ssm_command_id, 'a8395d2b-9f17-4d2a-8b2d-d98b0889fbe0');
  assert.equal(pin.production_inspect.source_commit, '994e7f54370dd1b88c1cbba87b1e5ebe2ad5189b');
  assert.equal(pin.production_inspect.read_only, true);
  assert.equal(pin.production_inspect.connected_as, 'checksops_admin');
  assert.equal(pin.production_inspect.apply_preconditions_met, false);
  assert.deepEqual(pin.production_inspect.precondition_failures, []);
  for (const text of ['9f3d3de8bf0b355d9470c2a49f5d1860c129aaabc79ab68124f1bf65a1da63de', 'transfer run 50636113162',
    'already_applied false, missing_dependencies [], prerequisites_missing [], predecessors {}, predecessors_applied true, successors_applied [], precondition_failures []',
    'ok true, read_only true, source_ok true, connected as checksops_admin',
    'definer_writes ok for check_intake_items, claimtitan_connections and claimtitan_claim_links',
    'prerequisites_missing', 'predecessors {} (none)', 'already_applied false', 'precondition_failures', 'definer_can_write_relations', ABSENT_PRE]) {
    assert.ok(pin.production_inspect.note.includes(text), text);
  }
  assert.match(pin.production_inspect.note, /If already_applied is true, prerequisites_missing is not \[\] or precondition_failures is not \[\], stop/);
  assert.ok(pin.production_inspect.note.includes(' Earlier: Pending: no release-engine production inspect has been run for SQL 204 yet'));
  assert.deepEqual([pin.staging_acceptance.ok, pin.staging_acceptance.reference], [true, STAGING_ACCEPTANCE_REF]);
  assert.match(pin.staging_acceptance.basis, /^Guarded staging SQL executor apply of sql204-claimtitan-note-outbox, run 50633411233/);
  assert.match(pin.staging_acceptance.basis, /wave 96/);
  assert.match(pin.staging_acceptance.basis, /staging pin PR #2650/);
  assert.match(pin.staging_acceptance.basis, /deployed by run 50632524220/);
  assert.match(pin.staging_acceptance.basis, /read-live run 50624404474/);
  assert.ok(pin.staging_acceptance.basis.includes(`result applied, before ${PRODUCTION_PRE}, after ${pin.intended_replacement_sha256} == intended`));
  assert.match(pin.staging_acceptance.basis, /Read-live run 50633751437 .* then reported already_applied true/);
  assert.match(pin.staging_acceptance.basis, /Staging's catalog pre-state is production's/);
  assert.deepEqual(Object.keys(pin.staging_acceptance).sort(), ['basis', 'ok', 'reference']);
  assert.equal(pin.filename, SQL204_FILE);
  assert.equal(pin.source_sha256, staging.source_sha256);
  assert.equal(pin.staging_pin_commit, staging.commit);
  assert.equal(pin.intended_replacement_sha256, staging.intended_replacement_sha256);
  assert.equal(pin.intended_post_state.fingerprint, pin.intended_replacement_sha256);
  assert.equal(pin.intended_replacement_sha256, releaseIntendedHash(KEY, fs.readFileSync(path.join(ROOT, SQL204_FILE), 'utf8')));
  assert.deepEqual(pin.function_identities, FUNCTIONS);
  assert.deepEqual(pin.function_identities, [...staging.function_identities]);
  assert.deepEqual(pin.predecessors, []);
  assert.deepEqual(pin.predecessors, RELEASE_SQL_SPECS[KEY].predecessors);
  assert.equal(pin.authorization_phrase, 'QUEUE_CLAIMTITAN_NOTES');
  for (const k of ['admin_login', 'rds_identifier', 'rds_host', 'admin_secret_arn']) assert.equal(pin[k], SQL96_PIN[k], k);
  assert.equal(pin.tooling.status, 'built');
  assert.equal(pin.tooling.production_tool, RELEASE_PRODUCTION[KEY].cli);
  assert.equal(pin.tooling.production_tool, 'scripts/deployment-guard/sql204-claimtitan-note-outbox-production-apply.mjs');
  assert.equal(pin.tooling.staging_workflow_choice, RELEASE_SQL_SPECS[KEY].choice);
  assert.equal(pin.tooling.one_shot_migration, KEY);
  assert.equal(pin.tooling.runbook, 'ops/production-sql-204-apply.md');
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
  assert.equal(tool.allowed_key, 'sql204_production_apply_allowed');
  assert.equal(tool.runs_before, undefined);
  assert.equal(tool.inspect_requires, undefined);
  assert.doesNotMatch(JSON.stringify(tool), /[0-9a-f]{64}/);
  const rows = JSON.stringify(readJson('ops/deployment-guard/bypass-inventory.json'));
  assert.match(rows, /"path":"scripts\/deployment-guard\/sql204-claimtitan-note-outbox-production-apply\.mjs","classification":"GUARDED","capabilities":\["sql204-production-apply"\]/);
  assert.match(rows, /sql200, sql201, sql202, sql203, sql204, sql205, sql206, sql207, sql209, sql211\)/);
  const scripts = readJson('package.json').scripts;
  const workflow = fs.readFileSync(path.join(ROOT, '.github/workflows/deployment-guard.yml'), 'utf8');
  for (const name of ['aws/tests/release-sql204-executor.test.mjs', 'aws/tests/release-sql204-production-apply.test.mjs', 'aws/tests/sql204-claimtitan-note-outbox-pg.test.mjs']) {
    assert.ok(scripts['test:deployment-guard'].includes(name), name);
    assert.ok(workflow.includes(name), name);
  }
});

test('order: no predecessor; one new table with one tenant SELECT policy, one new trigger on check_intake_items and four new DEFINER functions, nothing existing changed; no credential or note text column; the overlay plan holds only the DB validator on it; the runbook, one-shot doc and README name it', () => {
  const spec = RELEASE_SQL_SPECS[KEY];
  assert.deepEqual(spec.predecessors, []);
  assert.equal(spec.supersedes, undefined);
  assert.equal(spec.production_only, undefined);
  assert.equal(spec.production_noop, undefined);
  assert.deepEqual(spec.functions.map((f) => [f.identity, f.acl]), FUNCTIONS.map((f) => [f, API_FUNCTIONS.includes(f) ? ['checksops EXECUTE', 'owner EXECUTE'] : ['owner EXECUTE']]));
  assert.deepEqual(spec.tables.map((t) => [t.name, t.rls, t.forced, t.acl]), [[OUTBOX, true, false, ['authenticated SELECT', 'checksops SELECT']]]);
  for (const table of spec.tables) assert.ok(!table.columns.some(([name]) => /token|secret|password|cipher|credential|body|payload/i.test(name)), table.name);
  // The policy is the tenant-scoped SELECT policy of aws/rls/sql/12_final_select_policies.sql (cash_jobs' among them).
  const qual = '(public.aws_is_cross_tenant_reader() OR public.aws_can_access_tenant(tenant_id))';
  assert.deepEqual(spec.policies, [
    { table: OUTBOX, name: 'aws_select_claimtitan_note_outbox', cmd: 'SELECT', roles: ['authenticated'], permissive: true, qual, with_check: null },
  ]);
  const finalSelect = fs.readFileSync(path.join(ROOT, 'aws/rls/sql/12_final_select_policies.sql'), 'utf8');
  assert.ok(finalSelect.includes('CREATE POLICY aws_select_cash_jobs ON public.cash_jobs\n  FOR SELECT TO authenticated\n  USING (public.aws_is_cross_tenant_reader() OR public.aws_can_access_tenant(tenant_id));'));
  const fileText = fs.readFileSync(path.join(ROOT, SQL204_FILE), 'utf8');
  assert.ok(fileText.includes(`CREATE POLICY aws_select_claimtitan_note_outbox ON ${OUTBOX}\n  FOR SELECT TO authenticated\n  USING (public.aws_is_cross_tenant_reader() OR public.aws_can_access_tenant(tenant_id));`));
  // The DEFINER reads check_intake_items and SQL 202's tables past RLS (sql204_definer_cannot_read); the one existing
  // relation changed is check_intake_items (the trigger).
  assert.deepEqual(spec.definer_writes, [CHECKS, 'public.claimtitan_connections', 'public.claimtitan_claim_links']);
  assert.deepEqual(spec.altered_relations, [CHECKS]);
  assert.deepEqual(spec.triggers.map((t) => [t.table, t.name]), [[CHECKS, TRIGGER]]);
  for (const absent of ['views', 'table_privileges', 'column_acl', 'dropped_functions', 'acl_functions', 'indexes', 'added_columns', 'altered_columns', 'constraints', 'dropped_triggers', 'dropped_policies', 'extra_preconditions', 'counts']) {
    assert.equal(spec[absent], undefined, absent);
  }
  // SQL 202's spec does not name SQL 204's objects, and no other release migration names the table, trigger or functions.
  for (const key of Object.keys(RELEASE_SQL_SPECS).filter((k) => k !== KEY)) {
    const other = JSON.stringify(RELEASE_SQL_SPECS[key]);
    for (const name of ['claimtitan_note_outbox', TRIGGER, 'aws_claimtitan_connection_set_notes', 'aws_claimtitan_on_check_change', 'aws_claimtitan_notes_claim', 'aws_claimtitan_note_finish']) {
      assert.ok(!other.includes(name), `${key} ${name}`);
    }
  }
  assert.match(COMMITTED.order_note, /^No predecessor\. SQL 204 creates one table, one trigger and four functions and replaces nothing/);
  for (const text of ['"Start phase B"', '"accept B1–B6 as recommended and merge PR 2646"', '"Start the migration PR"', 'sql204_prerequisite_missing',
    'sql204_definer_cannot_read', 'sql204_unexpected_table', 'sql204_claimtitan_note_failed', 'created_tables_absent_or_intended',
    'definer_can_write_relations', 'decision B1', 'decision B3', 'decision B5', 'No token, note text or response body is stored',
    'No API, Lambda or SPA change is part of this pin', ABSENT_PRE]) {
    assert.ok(COMMITTED.order_note.includes(text), text);
  }
  // The sender that calls the functions is planned with sql_before null. Since the SQL 204 validator plan (2026-12-20) only
  // the DB validator waits on SQL 204: its bytes justify the trigger on check_intake_items by name (201). By the SQL 204
  // prerequisite record change (2026-12-20), the overlay plan's sql_prerequisites record SQL 204 verified_live from this pin's
  // applied record, which releases the validator's production overlay.
  const plan = readJson('ops/deployment-guard/production-api-overlay-plan.json');
  assert.equal(plan.sql_prerequisites[SQL204_FILE].verified_live, true);
  assert.ok(plan.sql_prerequisites[SQL204_FILE].evidence.includes(COMMITTED.applied.apply_ssm_command_id));
  assert.ok(plan.sql_prerequisites[SQL204_FILE].evidence.includes(COMMITTED.applied.one_shot_run_id));
  assert.ok(plan.sql_prerequisites[SQL204_FILE].evidence.includes(COMMITTED.applied.receipt.before_hash.slice(0, 8)));
  assert.ok(plan.sql_prerequisites[SQL204_FILE].evidence.includes(COMMITTED.applied.receipt.after_hash.slice(0, 8)));
  assert.deepEqual(Object.keys(plan.members).filter((m) => plan.members[m].sql_before === SQL204_FILE), ['db-readonly-validate.mjs']);
  const validator = fs.readFileSync(path.join(ROOT, 'aws/functions/api/db-readonly-validate.mjs'), 'utf8');
  assert.match(validator, /export const EXPECTED_PUBLIC_TRIGGERS = 201;/);
  assert.match(validator, /table: 'check_intake_items',\n\s+trigger: 'aws_claimtitan_note_check_change',\n\s+functionName: 'aws_claimtitan_on_check_change'/);
  // The file: three guarded DO blocks, the table, its three indexes, RLS, the policy, the grants, the four functions and
  // the trigger with their ACLs and comments; no other object, and no row written outside the functions.
  const text = fileText.replace(/--[^\n]*/g, '');
  const outside = text.replace(/\$([A-Za-z0-9_]*)\$[\s\S]*?\$\1\$/g, '$$body$$');
  const bare = outside.replace(/'(?:[^']|'')*'/g, "''");
  assert.equal([...outside.matchAll(/\bDO\s+\$/g)].length, 3);
  assert.deepEqual([...outside.matchAll(/\bCREATE\s+(?:OR\s+REPLACE\s+)?(?:UNIQUE\s+)?(TABLE|INDEX|FUNCTION|POLICY|TRIGGER)\s+(?:IF\s+NOT\s+EXISTS\s+)?(\S+?)(?:\(|\s)/gi)].map((m) => `${m[1].toUpperCase()} ${m[2]}`),
    ['TABLE public.claimtitan_note_outbox', 'INDEX claimtitan_note_outbox_dedupe', 'INDEX claimtitan_note_outbox_due_idx',
      'INDEX claimtitan_note_outbox_connection_idx', 'POLICY aws_select_claimtitan_note_outbox',
      'FUNCTION public.aws_claimtitan_connection_set_notes', 'FUNCTION public.aws_claimtitan_on_check_change', `TRIGGER ${TRIGGER}`,
      'FUNCTION public.aws_claimtitan_notes_claim', 'FUNCTION public.aws_claimtitan_note_finish']);
  assert.deepEqual([...outside.matchAll(/\bALTER\s+TABLE\s+(\S+)\s+([^;]+);/gi)].map((m) => `${m[1]} ${m[2].trim()}`),
    [`${OUTBOX} ENABLE ROW LEVEL SECURITY`]);
  assert.deepEqual([...outside.matchAll(/\bDROP\s+[^;]+;/gi)].map((m) => m[0]), [
    'DROP POLICY IF EXISTS aws_select_claimtitan_note_outbox ON public.claimtitan_note_outbox;',
    `DROP TRIGGER IF EXISTS ${TRIGGER} ON public.check_intake_items;`,
  ]);
  assert.ok(outside.includes(`CREATE TRIGGER ${TRIGGER}\n  AFTER INSERT OR UPDATE OF status, check_stage, claim_id ON public.check_intake_items\n  FOR EACH ROW\n  EXECUTE FUNCTION public.aws_claimtitan_on_check_change();`));
  assert.deepEqual([...bare.matchAll(/\b(GRANT|REVOKE)\s+[^;]+;/gi)].map((m) => m[0].replace(/\s+/g, ' ')), [
    'GRANT SELECT ON TABLE public.claimtitan_note_outbox TO checksops, authenticated;',
    ...FUNCTIONS.map((f) => `REVOKE ALL ON FUNCTION ${f} FROM PUBLIC;`),
    ...API_FUNCTIONS.map((f) => `GRANT EXECUTE ON FUNCTION ${f} TO checksops;`),
  ]);
  assert.doesNotMatch(bare, /\bFORCE\b|\bFOR\s+(INSERT|UPDATE|DELETE|ALL)\b/i);
  assert.doesNotMatch(outside, /\b(TRUNCATE|DELETE\s+FROM|INSERT\s+INTO|UPDATE\s+public\.)/i);
  // Inside the functions: the switch sets SQL 202's notes_enabled and closes pending notes; every other write is to the
  // new table (the trigger's insert, the sender's four claim updates, the finish).
  assert.deepEqual([...text.matchAll(/\b(?:INSERT\s+INTO|UPDATE|DELETE\s+FROM)\s+(public\.\w+)/gi)].map((m) => m[1]),
    ['public.claimtitan_connections', OUTBOX, OUTBOX, OUTBOX, OUTBOX, OUTBOX, OUTBOX, OUTBOX]);
  const runbook = fs.readFileSync(path.join(ROOT, COMMITTED.tooling.runbook), 'utf8');
  for (const value of [COMMITTED.intended_replacement_sha256, COMMITTED.source_sha256, ABSENT_PRE, 'QUEUE_CLAIMTITAN_NOTES', TRIGGER]) {
    assert.ok(runbook.includes(value), value);
  }
  assert.ok(runbook.includes("**Status:** applied in staging (wave 96, 2026-12-20, apply run 50633411233); staging acceptance: the staging apply under the owner's run approval; production pin execute-authorized on production's own pre-state (read-only inspect SSM `a8395d2b-9f17-4d2a-8b2d-d98b0889fbe0`, 2026-12-20) by the owner-approved pin change; applied to production (2026-12-20); the production pin is retired (`execute: false`)."));
  assert.match(runbook, /\*\*Production apply \(2026-12-20\)\.\*\* /);
  assert.match(runbook, /\*\*Staging apply \(2026-12-20\)\.\*\* /);
  assert.match(runbook, /\*\*Production inspect \(2026-12-20\)\.\*\* Read-only `--inspect`/);
  const oneShot = fs.readFileSync(path.join(ROOT, 'ops/production-sql-one-shot.md'), 'utf8');
  assert.match(oneShot, /\| `sql204` \|/);
  assert.match(oneShot, /`sql200`, `sql201`, `sql202`, `sql203`, `sql204`, `sql205`, `sql206`, `sql207`, `sql209`, `sql211`\) \|/);
  assert.match(fs.readFileSync(path.join(ROOT, 'ops/deployment-guard/README.md'), 'utf8'), /sql204-claimtitan-note-outbox-production-apply\.mjs --inspect/);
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
  const AUTHORIZED = Object.freeze({ ...COMMITTED, execute: true, authorization: 'Owner approved 2026-12-20 (test copy of the execute-authorized pin before its record-and-retire change)' });
  assert.equal((await executeReleaseProductionApply(KEY, manifest(COMMITTED), { root: ROOT, connect: neverConnect, consumedPath: consumedPath() })).ok, false);
  const committedOk = await evaluateReleaseProductionApply(KEY, manifest(AUTHORIZED), { root: ROOT, pin: AUTHORIZED });
  assert.equal(committedOk.ok, true, JSON.stringify(committedOk));
  assert.equal(committedOk.details.sql204_production_apply_allowed, true);
  assert.equal(committedOk.details.staging_acceptance, STAGING_ACCEPTANCE_REF);
  assert.equal((await evaluateReleaseProductionApply(KEY, { ...manifest(AUTHORIZED), live_definition_sha256: PRE, expected_live_definition_sha256: PRE }, { root: ROOT, pin: AUTHORIZED })).code, CODES.SQL_COLLISION);
  const onIntended = COMMITTED.intended_replacement_sha256;
  assert.equal((await evaluateReleaseProductionApply(KEY, { ...manifest(AUTHORIZED), live_definition_sha256: onIntended, expected_live_definition_sha256: onIntended }, { root: ROOT, pin: AUTHORIZED })).ok, false);

  const pin = approved();
  const allowed = await evaluateReleaseProductionApply(KEY, manifest(pin), { root: ROOT, pin });
  assert.equal(allowed.ok, true, JSON.stringify(allowed));
  assert.equal(allowed.details.sql204_production_apply_allowed, true);
  assert.equal((await precheckReleaseProductionApply(KEY, manifest(pin), { root: ROOT, pin, connect: neverConnect, consumedPath: consumedPath() })).ok, true);
  const otherLive = { ...manifest(pin), expected_live_definition_sha256: 'f'.repeat(64), live_definition_sha256: 'f'.repeat(64) };
  assert.equal((await evaluateReleaseProductionApply(KEY, otherLive, { root: ROOT, pin })).code, CODES.SQL_COLLISION);
  const otherStaging = { ...manifest(pin), staging_acceptance: { ok: true, reference: 'https://example.invalid/x' } };
  assert.equal((await evaluateReleaseProductionApply(KEY, otherStaging, { root: ROOT, pin })).code, CODES.PRODUCTION_APPROVAL_REQUIRED);
  // SQL 202's phrase does not authorize SQL 204.
  assert.equal((await precheckReleaseProductionApply(KEY, { ...manifest(pin), authorization_phrase: 'CONNECT_CLAIMTITAN' }, { root: ROOT, pin, consumedPath: consumedPath() })).code, CODES.PRODUCTION_APPROVAL_REQUIRED);
  const off = approved({ execute: false });
  const ctx = { root: ROOT, pin: off, connect: neverConnect, consumedPath: consumedPath() };
  assert.equal((await precheckReleaseProductionApply(KEY, manifest(off), ctx)).code, CODES.GUARD_APPLY_FORBIDDEN);
  assert.equal((await executeReleaseProductionApply(KEY, manifest(off), ctx)).code, CODES.GUARD_APPLY_FORBIDDEN);
  // A tampered file hash is a reconciliation stop.
  assert.equal(readPinnedReleaseSql(KEY, ROOT, { ...COMMITTED, source_sha256: 'f'.repeat(64) }).code, CODES.SQL_COLLISION);

  // CLI: --apply with the committed pin, read from disk, and a manifest on another pre-state refuses without connecting or spending a receipt;
  // credential flags are refused.
  const file = path.join(os.tmpdir(), `sql204-cli-${process.pid}.json`);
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
