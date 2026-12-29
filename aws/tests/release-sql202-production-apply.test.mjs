/**
 * Production tool for SQL 202 (scripts/deployment-guard/sql202-claimtitan-connections-production-apply.mjs on
 * lib/release-sql-production-apply.mjs and lib/release-sql-production-cli.mjs). Owner 2026-12-18/19: "Start the
 * migration PR" for the ClaimTitan claim import (docs/CLAIMTITAN_INTEGRATION_DESIGN.md), the token kept in AWS Secrets
 * Manager like Procore's. release-sql90-97-production-apply.test.mjs runs every release key (SQL 202 included) through
 * the shared refusals; this file covers SQL 202's own:
 *
 *   - the pin has the release pin shape; it was execute-authorized (owner-approved pin change of 2026-12-19, #2620), is
 *     applied (2026-12-19, the owner's "Run the SQL 202 production apply, CONNECT_CLAIMTITAN" for that run) and retired
 *     (execute false, the apply run recorded in applied), with the recorded production pre-state (read-only inspect SSM 657938f1; the tables and functions absent, the same as
 *     staging's) and the staging apply (run 50435533670) as its acceptance; it is in step with the staging pin, the
 *     one-shot, the bypass inventory and the test lists;
 *   - no predecessor; two new tables (RLS on, one tenant SELECT policy each, SELECT for checksops and authenticated, no
 *     credential column) and five new SECURITY DEFINER functions (EXECUTE checksops and the owner); no existing object
 *     changed; no overlay plan entry yet; the runbook, one-shot doc and README name it;
 *   - the pending (pre-authorization) pin refuses before connecting; the committed (retired) pin refuses before
 *     connecting, and an execute-authorized copy of it allows only the manifest bound to its recorded pre-state; an approved, accepted copy evaluates for the manifest built from it,
 *     and refuses with execute false, another live hash, another staging reference or a wrong phrase; the CLI spends no
 *     receipt.
 * The behavior on PostgreSQL 16 is aws/tests/sql202-claimtitan-connections-pg.test.mjs; the executor path is
 * aws/tests/release-sql202-executor.test.mjs.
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
import { main } from '../../scripts/deployment-guard/sql202-claimtitan-connections-production-apply.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '../..');
const KEY = 'sql202';
const SQL202_FILE = 'aws/workflows/sql/202_claimtitan_connections.sql';
const CONNECTIONS = 'public.claimtitan_connections';
const LINKS = 'public.claimtitan_claim_links';
const FUNCTIONS = Object.freeze([
  'public.aws_claimtitan_connection_save(uuid, bigint, text, bigint, text, uuid)',
  'public.aws_claimtitan_connection_disconnect(uuid, uuid, uuid)',
  'public.aws_claimtitan_connection_refresh_result(uuid, text, timestamp with time zone, text)',
  'public.aws_claimtitan_claim_link_record(uuid, bigint, uuid, text, timestamp with time zone, uuid)',
  'public.aws_claimtitan_claim_link_mark_stale(uuid, bigint)',
]);
/** The expected pre-state: both tables, their policies and the five functions absent. */
const ABSENT_PRE = releaseStateHash(KEY, {});
const COMMITTED = loadReleaseProductionPin(KEY, ROOT);
// SQL 202's recorded production pre-state (read-only inspect of 2026-12-19, SSM 657938f1, main 7c12a5e1): the tables,
// their policies and the five functions absent; the derived pre-state, the same one staging read before its apply.
const PRODUCTION_PRE = '79bf0dd13ff307cd724cfb7addae348901d0ad9517fb5cbcc4ab17d82d548a7e';
// The guarded staging apply (from the same pre-state).
const STAGING_ACCEPTANCE_REF = 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/50435533670';
// The owner's words for this pin change, quoted in the authorization.
const OWNER_WORDS = '"Yes" to "Should I run the read-only SQL 202 production inspect and then open the production pin PR?"';
const SQL96_PIN = loadReleaseProductionPin('sql96', ROOT);
const STAGING_REF = 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/0000000000';
const PRE = 'e'.repeat(64);
const readJson = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
const keyPaths = (o, p = '') => Object.entries(o).flatMap(([k, v]) => (v && typeof v === 'object' && !Array.isArray(v) ? keyPaths(v, `${p}${k}.`) : [`${p}${k}`]));
const neverConnect = async () => { throw new Error('should-not-connect'); };
const consumedPath = () => path.join(os.tmpdir(), `sql202-prod-consumed-${process.pid}-${Math.random().toString(16).slice(2)}.json`);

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
    build_timestamp: '2026-12-19T00:00:00.000Z',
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

test('pin: the release pin shape, applied and retired (owner approved 2026-12-19 on the staging apply; applied 2026-12-19), in step with the staging pin, the one-shot, the inventory and the test lists', () => {
  const pin = COMMITTED;
  const staging = STAGING[KEY];
  const shape = new Set(keyPaths(SQL96_PIN).filter((k) => !/^(applied|production_evidence)(\.|$)/.test(k)));
  assert.deepEqual([...shape].filter((k) => !keyPaths(pin).includes(k)), [], 'lacks the engine pin shape');
  // The record-and-retire change adds applied and production_evidence on top of the engine pin shape.
  assert.deepEqual(keyPaths(pin).filter((k) => !shape.has(k) && !/^(applied|production_evidence)(\.|$)/.test(k)), []);
  assert.equal(pin.id, RELEASE_SQL_SPECS[KEY].production_pin_rel.split('/').pop().replace(/\.json$/, ''));
  assert.equal(pin.migration, KEY);
  // Owner-approved pin change of 2026-12-19: the read-only production inspect (SSM 657938f1, main 7c12a5e1) recorded as
  // the pre-state; the staging apply (run 50435533670, from the same pre-state) as the acceptance.
  // Then applied 2026-12-19 under the owner's own words for that run, and retired.
  assert.equal(pin.execute, false);
  assert.match(pin.authorization, /^Applied to production on 2026-12-19; execute is false again/);
  for (const words of [OWNER_WORDS, 'merged as #2620 (main 781e433a)', 'the owner\'s message "Run the SQL 202 production apply, CONNECT_CLAIMTITAN"', 'That approval covered that run only']) assert.ok(pin.authorization.includes(words), words);
  assert.ok(pin.authorization.includes('(79bf0dd1 -> ddcd9d59)'));
  assert.equal(pin.expected_live_definition_sha256, PRODUCTION_PRE);
  assert.equal(PRODUCTION_PRE, ABSENT_PRE);
  // Staging's pre-state is production's: the tables and functions absent in both.
  assert.equal(pin.expected_live_definition_sha256, staging.expected_live_definition_sha256);
  assert.notEqual(pin.expected_live_definition_sha256, pin.intended_replacement_sha256);
  const applied = pin.applied;
  assert.deepEqual([applied.date, applied.result, applied.inspect_ssm_command_id, applied.apply_ssm_command_id, applied.one_shot_run_id, applied.one_use_id, applied.one_use_id_consumed, applied.owner_approval],
    ['2026-12-19', 'applied', 'f1d673f7-bcfe-4152-aa19-9d929258cb7a', '0ceb23a7-beba-47d8-b267-d033a030d0d2', '8507ce68-59aa-4701-bf76-100cad981e8c', 'sql202-prod-0273f1b2-df32-47e3-ace3-16edf3712f95', true, 'Run the SQL 202 production apply, CONNECT_CLAIMTITAN']);
  // The run's approval statement carries the pin's authorization phrase.
  assert.ok(applied.owner_approval.includes(pin.authorization_phrase));
  assert.equal(applied.workstream_id, 'prod-sql202-claimtitan-connections-20261219');
  assert.equal(applied.operator, 'michaelcarletta-cmd');
  assert.equal(applied.runner, 'i-0c35557c4e5385406');
  assert.equal(applied.source_commit, '781e433a2c8558eecbdca883befeddc016e23a5a');
  assert.equal(applied.source_tarball.sha256, '232e2957caed229dda26c54f99c957ce44236919e0d85e4e89d53c7b4a5da3f6');
  assert.match(applied.source_staged_by, /^sql53-temporary-transfer\.yml run 50511068997 /);
  assert.equal(applied.migration_source_sha256, pin.source_sha256);
  // The whole output came back gzip+base64 in the command's stdout (SSM 0ceb23a7): manifest_sha256 is recorded.
  assert.equal(applied.manifest_sha256, 'a070f9d3fb371b60b6b0fdc769e2c0bfe0d2161955f160ba4c56038a60055672');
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
  assert.equal(applied.receipt.sql_file, SQL202_FILE);
  assert.equal(applied.receipt.staging_acceptance, pin.staging_acceptance.reference);
  assert.equal(applied.receipt.unrelated_catalog_sha256, 'cbe5292b4694ea5e6a6f1e2519f01ce181f82f06eefd67454b5a8c48795d425b');
  assert.equal(applied.post_apply_inspect.already_applied, true);
  assert.equal(applied.post_apply_inspect.live_definition_sha256, pin.intended_replacement_sha256);
  assert.deepEqual(applied.post_apply_inspect.precondition_failures, []);
  const after = applied.post_apply_inspect.release_sql_inspect;
  assert.deepEqual(after.functions.map((f) => f.state), ['intended', 'intended', 'intended', 'intended', 'intended']);
  for (const row of after.function_acl) assert.deepEqual(row.acl, ['checksops EXECUTE', 'owner EXECUTE'], row.name);
  assert.deepEqual(after.tables.map((t) => [t.name, t.state, t.rls, t.policy_count]), [['claimtitan_connections', 'intended', true, 1], ['claimtitan_claim_links', 'intended', true, 1]]);
  assert.deepEqual(after.policies.map((p) => p.state), ['intended', 'intended']);
  assert.deepEqual([after.columns, after.constraints, after.triggers, after.table_privileges], [[], [], [], []]);
  assert.deepEqual(after.counts, { claims_claim_number_unique: 1 });
  assert.deepEqual(applied.receipt.release_sql_inspect, after);
  // The operator's note says what was observed and names the runs; the one-shot's own note is unchanged.
  assert.match(applied.one_shot_note, /^One production-sql-one-shot run verified the source, .* and ran the post-apply inspect\.$/);
  for (const text of ['0ceb23a7-beba-47d8-b267-d033a030d0d2', 'f1d673f7-bcfe-4152-aa19-9d929258cb7a', 'transfer run 50511068997',
    'e1609b18f7e17ecd347358af83dbafead4a34740977a3cba79afc7c919d58378', '4fc88d9bb1b7a2753e02a3d9aaf0fd61b6050375d9a0a9771d9d2585aacc149d',
    '073f3631937bc10f71267444cbd0a22ea082fa867285cffeefb2c67c10d8b7ec',
    'Production acceptance: not reported by the owner when this was recorded']) assert.ok(applied.operator_note.includes(text), text);
  // details.applied is the run's output unchanged: its compact JSON (without the operator's additions) has the recorded hash.
  const own = Object.fromEntries(Object.entries(applied).filter(([k]) => !['source_staged_by', 'migration_source_sha256', 'migration_source_sha256_note', 'inspect_ssm_command_id', 'apply_ssm_command_id', 'manifest_sha256', 'manifest_deleted', 'steps', 'operator_note'].includes(k)));
  assert.equal(createHash('sha256').update(JSON.stringify(own)).digest('hex'), '4fc88d9bb1b7a2753e02a3d9aaf0fd61b6050375d9a0a9771d9d2585aacc149d');
  for (const text of ['f1d673f7-bcfe-4152-aa19-9d929258cb7a', '0ceb23a7-beba-47d8-b267-d033a030d0d2', '8507ce68-59aa-4701-bf76-100cad981e8c']) {
    assert.ok(pin.production_evidence['2026-12-19 apply'].includes(text), text);
  }
  assert.equal(pin.production_inspect.status, 'recorded');
  assert.equal(pin.production_inspect.date, '2026-12-19');
  assert.equal(pin.production_inspect.live_definition_sha256, PRODUCTION_PRE);
  assert.equal(pin.production_inspect.ssm_command_id, '657938f1-cc95-4aa7-b66b-fed663f64094');
  assert.equal(pin.production_inspect.source_commit, '7c12a5e116641158f4f1d4addc322020c85347a2');
  assert.equal(pin.production_inspect.read_only, true);
  assert.equal(pin.production_inspect.connected_as, 'checksops_admin');
  assert.equal(pin.production_inspect.apply_preconditions_met, false);
  assert.deepEqual(pin.production_inspect.precondition_failures, []);
  for (const text of ['49df3058c9337ef9c1ce3d38f14fc92bc1588810ccfe0e033658db4517f22a2a', 'transfer run 50508999392',
    'already_applied false, missing_dependencies [], prerequisites_missing [], predecessors {}, predecessors_applied true, successors_applied [], precondition_failures []',
    'ok true, read_only true, source_ok true, connected as checksops_admin',
    'definer_writes ok for claims and check_intake_items', 'counts claims_claim_number_unique 1',
    'prerequisites_missing', 'predecessors {} (none)', 'already_applied false', 'precondition_failures', 'definer_can_write_relations', ABSENT_PRE]) {
    assert.ok(pin.production_inspect.note.includes(text), text);
  }
  assert.match(pin.production_inspect.note, /If already_applied is true, prerequisites_missing is not \[\] or precondition_failures is not \[\], stop/);
  assert.ok(pin.production_inspect.note.includes(' Earlier: Pending: no release-engine production inspect has been run for SQL 202 yet'));
  assert.deepEqual([pin.staging_acceptance.ok, pin.staging_acceptance.reference], [true, STAGING_ACCEPTANCE_REF]);
  assert.match(pin.staging_acceptance.basis, /^Guarded staging SQL executor apply of sql202-claimtitan-connections, run 50435533670/);
  assert.match(pin.staging_acceptance.basis, /wave 94/);
  assert.match(pin.staging_acceptance.basis, /staging pin PR #2602/);
  assert.match(pin.staging_acceptance.basis, /deployed by run 50434682800/);
  assert.match(pin.staging_acceptance.basis, /read-live run 50429472575/);
  assert.ok(pin.staging_acceptance.basis.includes(`result applied, ok true, before ${PRODUCTION_PRE}, after ${pin.intended_replacement_sha256} == intended`));
  assert.match(pin.staging_acceptance.basis, /Read-live run 50506516377 .* then reported already_applied true/);
  assert.match(pin.staging_acceptance.basis, /Staging's catalog pre-state is production's/);
  assert.deepEqual(Object.keys(pin.staging_acceptance).sort(), ['basis', 'ok', 'reference']);
  assert.equal(pin.filename, SQL202_FILE);
  assert.equal(pin.source_sha256, staging.source_sha256);
  assert.equal(pin.staging_pin_commit, staging.commit);
  assert.equal(pin.intended_replacement_sha256, staging.intended_replacement_sha256);
  assert.equal(pin.intended_post_state.fingerprint, pin.intended_replacement_sha256);
  assert.equal(pin.intended_replacement_sha256, releaseIntendedHash(KEY, fs.readFileSync(path.join(ROOT, SQL202_FILE), 'utf8')));
  assert.deepEqual(pin.function_identities, FUNCTIONS);
  assert.deepEqual(pin.function_identities, [...staging.function_identities]);
  assert.deepEqual(pin.predecessors, []);
  assert.deepEqual(pin.predecessors, RELEASE_SQL_SPECS[KEY].predecessors);
  assert.equal(pin.authorization_phrase, 'CONNECT_CLAIMTITAN');
  for (const k of ['admin_login', 'rds_identifier', 'rds_host', 'admin_secret_arn']) assert.equal(pin[k], SQL96_PIN[k], k);
  assert.equal(pin.tooling.status, 'built');
  assert.equal(pin.tooling.production_tool, RELEASE_PRODUCTION[KEY].cli);
  assert.equal(pin.tooling.production_tool, 'scripts/deployment-guard/sql202-claimtitan-connections-production-apply.mjs');
  assert.equal(pin.tooling.staging_workflow_choice, RELEASE_SQL_SPECS[KEY].choice);
  assert.equal(pin.tooling.one_shot_migration, KEY);
  assert.equal(pin.tooling.runbook, 'ops/production-sql-202-apply.md');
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
  assert.equal(tool.allowed_key, 'sql202_production_apply_allowed');
  assert.equal(tool.runs_before, undefined);
  assert.equal(tool.inspect_requires, undefined);
  assert.doesNotMatch(JSON.stringify(tool), /[0-9a-f]{64}/);
  const rows = JSON.stringify(readJson('ops/deployment-guard/bypass-inventory.json'));
  assert.match(rows, /"path":"scripts\/deployment-guard\/sql202-claimtitan-connections-production-apply\.mjs","classification":"GUARDED","capabilities":\["sql202-production-apply"\]/);
  assert.match(rows, /sql200, sql201, sql202, sql203, sql204, sql205, sql206, sql207, sql209, sql211\)/);
  const scripts = readJson('package.json').scripts;
  const workflow = fs.readFileSync(path.join(ROOT, '.github/workflows/deployment-guard.yml'), 'utf8');
  for (const name of ['aws/tests/release-sql202-executor.test.mjs', 'aws/tests/release-sql202-production-apply.test.mjs', 'aws/tests/sql202-claimtitan-connections-pg.test.mjs']) {
    assert.ok(scripts['test:deployment-guard'].includes(name), name);
    assert.ok(workflow.includes(name), name);
  }
});

test('order: no predecessor; two new tables with one tenant SELECT policy each and five new DEFINER functions, nothing existing changed; no credential column; no overlay plan entry yet; the runbook, one-shot doc and README name it', () => {
  const spec = RELEASE_SQL_SPECS[KEY];
  assert.deepEqual(spec.predecessors, []);
  assert.equal(spec.supersedes, undefined);
  assert.equal(spec.production_only, undefined);
  assert.equal(spec.production_noop, undefined);
  assert.deepEqual(spec.functions.map((f) => [f.identity, f.acl]), FUNCTIONS.map((f) => [f, ['checksops EXECUTE', 'owner EXECUTE']]));
  assert.deepEqual(spec.tables.map((t) => [t.name, t.rls, t.forced, t.acl]), [CONNECTIONS, LINKS].map((name) => [name, true, false, ['authenticated SELECT', 'checksops SELECT']]));
  for (const table of spec.tables) assert.ok(!table.columns.some(([name]) => /token|secret|password|cipher|credential/i.test(name)), table.name);
  // The policies are the tenant-scoped SELECT policy of aws/rls/sql/12_final_select_policies.sql (cash_jobs' among them).
  const qual = '(public.aws_is_cross_tenant_reader() OR public.aws_can_access_tenant(tenant_id))';
  assert.deepEqual(spec.policies, [
    { table: CONNECTIONS, name: 'aws_select_claimtitan_connections', cmd: 'SELECT', roles: ['authenticated'], permissive: true, qual, with_check: null },
    { table: LINKS, name: 'aws_select_claimtitan_claim_links', cmd: 'SELECT', roles: ['authenticated'], permissive: true, qual, with_check: null },
  ]);
  const finalSelect = fs.readFileSync(path.join(ROOT, 'aws/rls/sql/12_final_select_policies.sql'), 'utf8');
  assert.ok(finalSelect.includes('CREATE POLICY aws_select_cash_jobs ON public.cash_jobs\n  FOR SELECT TO authenticated\n  USING (public.aws_is_cross_tenant_reader() OR public.aws_can_access_tenant(tenant_id));'));
  const fileText = fs.readFileSync(path.join(ROOT, SQL202_FILE), 'utf8');
  for (const [table, name] of [[CONNECTIONS, 'aws_select_claimtitan_connections'], [LINKS, 'aws_select_claimtitan_claim_links']]) {
    assert.ok(fileText.includes(`CREATE POLICY ${name} ON ${table}\n  FOR SELECT TO authenticated\n  USING (public.aws_is_cross_tenant_reader() OR public.aws_can_access_tenant(tenant_id));`), name);
  }
  // The DEFINER reads claims and check_intake_items past RLS (sql202_definer_cannot_read).
  assert.deepEqual(spec.definer_writes, ['public.claims', 'public.check_intake_items']);
  for (const absent of ['views', 'table_privileges', 'column_acl', 'dropped_functions', 'acl_functions', 'indexes', 'added_columns', 'altered_columns', 'constraints', 'triggers', 'dropped_triggers', 'altered_relations', 'dropped_policies', 'extra_preconditions']) {
    assert.equal(spec[absent], undefined, absent);
  }
  // The one count is reported (the design's V1: the single-column UNIQUE on claims.claim_number), never a precondition.
  assert.deepEqual(Object.keys(spec.counts), ['claims_claim_number_unique']);
  assert.deepEqual(spec.counts.claims_claim_number_unique.requires, ['public.claims']);
  assert.match(spec.counts.claims_claim_number_unique.sql, /^SELECT count\(\*\)::int AS n FROM pg_catalog\.pg_index i\b/);
  assert.match(spec.counts.claims_claim_number_unique.sql, /i\.indisunique AND i\.indnkeyatts = 1 AND i\.indpred IS NULL AND i\.indexprs IS NULL\nAND a\.attname = 'claim_number'$/);
  // No other release migration names the tables or the functions, except SQL 204 (ClaimTitan Phase B), SQL 205 (the
  // claim refresh reads) and SQL 207 (the claim refresh field updates), which read or write the two tables
  // (prerequisites, definer_writes, a foreign key) and name none of SQL 202's functions.
  for (const key of Object.keys(RELEASE_SQL_SPECS).filter((k) => k !== KEY)) {
    const other = JSON.stringify(RELEASE_SQL_SPECS[key]);
    if (key === 'sql204' || key === 'sql205' || key === 'sql207') {
      for (const fn of FUNCTIONS) assert.ok(!other.includes(fn.slice(0, fn.indexOf('('))), `${key} ${fn}`);
      assert.ok(!(RELEASE_SQL_SPECS[key].tables || []).some((t) => [CONNECTIONS, LINKS].includes(t.name)), key);
      continue;
    }
    for (const name of ['claimtitan_connections', 'claimtitan_claim_links', 'aws_claimtitan_']) assert.ok(!other.includes(name), `${key} ${name}`);
  }
  assert.match(COMMITTED.order_note, /^No predecessor\. SQL 202 creates two tables and five functions and replaces nothing/);
  for (const text of ['"Start the migration PR"', '"Yes if that makes the most sense"', 'sql202_prerequisite_missing',
    'sql202_definer_cannot_read', 'sql202_unexpected_table', 'created_tables_absent_or_intended', 'created_tables_owned_by_login',
    'definer_can_write_relations', 'SQL 173\'s rule', 'AWS Secrets Manager', 'claims_claim_number_unique',
    'No API, Lambda or SPA change is part of this pin', ABSENT_PRE]) {
    assert.ok(COMMITTED.order_note.includes(text), text);
  }
  // The API that calls the functions is a later step: nothing in the overlay plan waits on SQL 202 yet.
  const plan = readJson('ops/deployment-guard/production-api-overlay-plan.json');
  assert.equal(plan.sql_prerequisites?.[SQL202_FILE], undefined);
  assert.doesNotMatch(JSON.stringify(plan), /202_claimtitan_connections/);
  // The file: three guarded DO blocks, the two tables, their five indexes, RLS, the policies, the grants, the five functions
  // with their ACLs and comments; no other object, and no row written outside the functions.
  const text = fileText.replace(/--[^\n]*/g, '');
  const outside = text.replace(/\$([A-Za-z0-9_]*)\$[\s\S]*?\$\1\$/g, '$$body$$');
  const bare = outside.replace(/'(?:[^']|'')*'/g, "''");
  assert.equal([...outside.matchAll(/\bDO\s+\$/g)].length, 3);
  assert.deepEqual([...outside.matchAll(/\bCREATE\s+(?:OR\s+REPLACE\s+)?(?:UNIQUE\s+)?(TABLE|INDEX|FUNCTION|POLICY)\s+(?:IF\s+NOT\s+EXISTS\s+)?(\S+?)(?:\(|\s)/gi)].map((m) => `${m[1].toUpperCase()} ${m[2]}`),
    ['TABLE public.claimtitan_connections', 'INDEX claimtitan_connections_tenant_team', 'INDEX claimtitan_connections_active_idx',
      'TABLE public.claimtitan_claim_links', 'INDEX claimtitan_claim_links_connection_ct_claim', 'INDEX claimtitan_claim_links_connection_claim',
      'INDEX claimtitan_claim_links_tenant_claim_idx', 'POLICY aws_select_claimtitan_connections', 'POLICY aws_select_claimtitan_claim_links',
      ...FUNCTIONS.map((f) => `FUNCTION ${f.slice(0, f.indexOf('('))}`)]);
  assert.deepEqual([...outside.matchAll(/\bALTER\s+TABLE\s+(\S+)\s+([^;]+);/gi)].map((m) => `${m[1]} ${m[2].trim()}`),
    [`${CONNECTIONS} ENABLE ROW LEVEL SECURITY`, `${LINKS} ENABLE ROW LEVEL SECURITY`]);
  assert.deepEqual([...outside.matchAll(/\bDROP\s+[^;]+;/gi)].map((m) => m[0]), [
    'DROP POLICY IF EXISTS aws_select_claimtitan_connections ON public.claimtitan_connections;',
    'DROP POLICY IF EXISTS aws_select_claimtitan_claim_links ON public.claimtitan_claim_links;',
  ]);
  // The file spells timestamptz in its grants; the catalog identity is "timestamp with time zone".
  const spelled = FUNCTIONS.map((f) => f.replaceAll('timestamp with time zone', 'timestamptz'));
  assert.deepEqual([...bare.matchAll(/\b(GRANT|REVOKE)\s+[^;]+;/gi)].map((m) => m[0].replace(/\s+/g, ' ')), [
    'GRANT SELECT ON TABLE public.claimtitan_connections TO checksops, authenticated;',
    'GRANT SELECT ON TABLE public.claimtitan_claim_links TO checksops, authenticated;',
    ...spelled.map((f) => `REVOKE ALL ON FUNCTION ${f} FROM PUBLIC;`),
    ...spelled.map((f) => `GRANT EXECUTE ON FUNCTION ${f} TO checksops;`),
  ]);
  assert.doesNotMatch(bare, /\bTRIGGER\b|\bFORCE\b|\bFOR\s+(INSERT|UPDATE|DELETE|ALL)\b/i);
  assert.doesNotMatch(outside, /\b(TRUNCATE|DELETE\s+FROM|INSERT\s+INTO|UPDATE\s+public\.)/i);
  // Inside the functions: the only writes are to the two new tables (save, disconnect, three refresh outcomes; link, stale).
  assert.deepEqual([...text.matchAll(/\b(?:INSERT\s+INTO|UPDATE|DELETE\s+FROM)\s+(public\.\w+)/gi)].map((m) => m[1]),
    [CONNECTIONS, CONNECTIONS, CONNECTIONS, CONNECTIONS, CONNECTIONS, LINKS, LINKS]);
  const runbook = fs.readFileSync(path.join(ROOT, COMMITTED.tooling.runbook), 'utf8');
  for (const value of [COMMITTED.intended_replacement_sha256, COMMITTED.source_sha256, ABSENT_PRE, 'CONNECT_CLAIMTITAN', 'claims_claim_number_unique']) {
    assert.ok(runbook.includes(value), value);
  }
  assert.ok(runbook.includes("**Status:** applied in staging (wave 94, 2026-12-19, apply run 50435533670); staging acceptance: the staging apply under the owner's run approval; production pin execute-authorized on production's own pre-state (read-only inspect SSM `657938f1-cc95-4aa7-b66b-fed663f64094`, 2026-12-19) by the owner-approved pin change; applied to production (2026-12-19); the production pin is retired (`execute: false`)."));
  assert.match(runbook, /\*\*Production apply \(2026-12-19\)\.\*\* /);
  assert.match(runbook, /\*\*Staging apply \(2026-12-19\)\.\*\* /);
  assert.match(runbook, /\*\*Production inspect \(2026-12-19\)\.\*\* Read-only `--inspect`/);
  const oneShot = fs.readFileSync(path.join(ROOT, 'ops/production-sql-one-shot.md'), 'utf8');
  assert.match(oneShot, /\| `sql202` \|/);
  assert.match(oneShot, /`sql200`, `sql201`, `sql202`, `sql203`, `sql204`, `sql205`, `sql206`, `sql207`, `sql209`, `sql211`\) \|/);
  assert.match(fs.readFileSync(path.join(ROOT, 'ops/deployment-guard/README.md'), 'utf8'), /sql202-claimtitan-connections-production-apply\.mjs --inspect/);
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
  const AUTHORIZED = Object.freeze({ ...COMMITTED, execute: true, authorization: 'Owner approved 2026-12-19 (test copy of the execute-authorized pin before its record-and-retire change)' });
  assert.equal((await executeReleaseProductionApply(KEY, manifest(COMMITTED), { root: ROOT, connect: neverConnect, consumedPath: consumedPath() })).ok, false);
  const committedOk = await evaluateReleaseProductionApply(KEY, manifest(AUTHORIZED), { root: ROOT, pin: AUTHORIZED });
  assert.equal(committedOk.ok, true, JSON.stringify(committedOk));
  assert.equal(committedOk.details.sql202_production_apply_allowed, true);
  assert.equal(committedOk.details.staging_acceptance, STAGING_ACCEPTANCE_REF);
  assert.equal((await evaluateReleaseProductionApply(KEY, { ...manifest(AUTHORIZED), live_definition_sha256: PRE, expected_live_definition_sha256: PRE }, { root: ROOT, pin: AUTHORIZED })).code, CODES.SQL_COLLISION);
  const onIntended = COMMITTED.intended_replacement_sha256;
  assert.equal((await evaluateReleaseProductionApply(KEY, { ...manifest(AUTHORIZED), live_definition_sha256: onIntended, expected_live_definition_sha256: onIntended }, { root: ROOT, pin: AUTHORIZED })).ok, false);

  const pin = approved();
  const allowed = await evaluateReleaseProductionApply(KEY, manifest(pin), { root: ROOT, pin });
  assert.equal(allowed.ok, true, JSON.stringify(allowed));
  assert.equal(allowed.details.sql202_production_apply_allowed, true);
  assert.equal((await precheckReleaseProductionApply(KEY, manifest(pin), { root: ROOT, pin, connect: neverConnect, consumedPath: consumedPath() })).ok, true);
  const otherLive = { ...manifest(pin), expected_live_definition_sha256: 'f'.repeat(64), live_definition_sha256: 'f'.repeat(64) };
  assert.equal((await evaluateReleaseProductionApply(KEY, otherLive, { root: ROOT, pin })).code, CODES.SQL_COLLISION);
  const otherStaging = { ...manifest(pin), staging_acceptance: { ok: true, reference: 'https://example.invalid/x' } };
  assert.equal((await evaluateReleaseProductionApply(KEY, otherStaging, { root: ROOT, pin })).code, CODES.PRODUCTION_APPROVAL_REQUIRED);
  // SQL 200's phrase does not authorize SQL 202.
  assert.equal((await precheckReleaseProductionApply(KEY, { ...manifest(pin), authorization_phrase: 'LINK_PROCORE_PROJECTS' }, { root: ROOT, pin, consumedPath: consumedPath() })).code, CODES.PRODUCTION_APPROVAL_REQUIRED);
  const off = approved({ execute: false });
  const ctx = { root: ROOT, pin: off, connect: neverConnect, consumedPath: consumedPath() };
  assert.equal((await precheckReleaseProductionApply(KEY, manifest(off), ctx)).code, CODES.GUARD_APPLY_FORBIDDEN);
  assert.equal((await executeReleaseProductionApply(KEY, manifest(off), ctx)).code, CODES.GUARD_APPLY_FORBIDDEN);
  // A tampered file hash is a reconciliation stop.
  assert.equal(readPinnedReleaseSql(KEY, ROOT, { ...COMMITTED, source_sha256: 'f'.repeat(64) }).code, CODES.SQL_COLLISION);

  // CLI: --apply with the committed pin, read from disk, and a manifest on another pre-state refuses without connecting
  // or spending a receipt; credential flags are refused.
  const file = path.join(os.tmpdir(), `sql202-cli-${process.pid}.json`);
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
