/**
 * Production tool for SQL 175 (scripts/deployment-guard/sql175-tenant-company-type-production-apply.mjs on
 * lib/release-sql-production-apply.mjs and lib/release-sql-production-cli.mjs). A company type on every tenant,
 * contractor or public adjuster, set only by the platform owner; every existing and new tenant starts as contractor.
 * Owner 2026-12-01: "For deductible build option A company settings. Platform tenant sets it. There should be a drop down
 * to select the type of company. If a company does both we will leave it as contractor so they see the deductible."
 * (contractor for every existing company is the operator's stated default, not objected to by the owner).
 * release-sql90-97-production-apply.test.mjs runs every release key (SQL 175 included) through the shared refusals; this
 * file covers SQL 175's own:
 *
 *   - the pin has the release pin shape; it was execute-authorized (owner-approved pin change of 2026-12-02, #2138), is
 *     applied (2026-12-02, "ADD_TENANT_COMPANY_TYPE") and retired (execute false, the apply run recorded in applied), with the
 *     recorded production pre-state (read-only inspect SSM 1766ba87; the derived pre-state) and the staging apply from
 *     the same pre-state (run 46881135966) as its acceptance; it is in step with the staging pin, the one-shot, the
 *     bypass inventory and the test lists;
 *   - predecessor SQL 102, whose profile list and setter the file replaces in place (supersedes SQL 102); one new column
 *     and one CHECK on tenants; the guard and the audit trigger are not changed; the overlay plan holds
 *     tenant-billing-handlers.mjs on it, recorded live; the runbook,
 *     one-shot doc and README name it;
 *   - the pending (pre-authorization) pin refuses before connecting; the committed pin allows only the manifest bound
 *     to its recorded pre-state; an approved, accepted copy evaluates for the manifest built from it,
 *     and refuses with execute false, another live hash, another staging reference or a wrong phrase; the CLI spends no
 *     receipt.
 * The behavior on PostgreSQL 16 is aws/tests/sql175-tenant-company-type-pg.test.mjs; the executor path is
 * aws/tests/release-sql175-executor.test.mjs.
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
import { main } from '../../scripts/deployment-guard/sql175-tenant-company-type-production-apply.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '../..');
const KEY = 'sql175';
const SQL175_FILE = 'aws/workflows/sql/175_tenant_company_type.sql';
const FUNCTIONS = Object.freeze([
  'public.aws_tenant_profile_columns()',
  'public.aws_platform_owner_set_tenant_profile(uuid, jsonb)',
]);
const ACL = ['authenticated EXECUTE', 'checksops EXECUTE', 'owner EXECUTE'];
/** The expected pre-state: SQL 102's two functions, the column and the CHECK absent (derived from SQL 102's bytes). */
const SQL102_STATE = releaseIntendedState('sql102', fs.readFileSync(path.join(ROOT, STAGING.sql102.filename), 'utf8'));
const DERIVED_PRE = releaseStateHash(KEY, { functions: Object.fromEntries(FUNCTIONS.map((fn) => [fn, SQL102_STATE.functions[fn]])) });
const COMMITTED = loadReleaseProductionPin(KEY, ROOT);
const SQL96_PIN = loadReleaseProductionPin('sql96', ROOT);
const STAGING_REF = 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/0000000000';
const PRE = 'e'.repeat(64);
// SQL 175's recorded production pre-state (read-only inspect of 2026-12-02, SSM 1766ba87, main a6d157ccb): SQL 102's two
// functions in place, the column and the CHECK absent, the derived pre-state.
const PRODUCTION_PRE = 'd62217e16aa227c910dbedff7870ba3e5c91bd3437e8dd36fe4153f657d26d5d';
// The guarded staging apply from the same pre-state.
const STAGING_ACCEPTANCE_REF = 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/46881135966';
// The owner's words for SQL 175, quoted in the authorization.
const OWNER_WORDS = Object.freeze(['"update the staging executor for SQL 175"', '"approve the SQL 175 staging apply"', '"run the SQL 175 staging apply"', '"run the SQL 175 production inspect"', '"I approve the SQL 175 production apply"']);
const readJson = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
const keyPaths = (o, p = '') => Object.entries(o).flatMap(([k, v]) => (v && typeof v === 'object' && !Array.isArray(v) ? keyPaths(v, `${p}${k}.`) : [`${p}${k}`]));
const neverConnect = async () => { throw new Error('should-not-connect'); };
const consumedPath = () => path.join(os.tmpdir(), `sql175-prod-consumed-${process.pid}-${Math.random().toString(16).slice(2)}.json`);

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

test('pin: the release pin shape, applied and retired (owner approved 2026-12-02 on the staging apply; applied 2026-12-02), in step with the staging pin, the one-shot, the inventory and the test lists', () => {
  const pin = COMMITTED;
  const staging = STAGING[KEY];
  const shape = new Set(keyPaths(SQL96_PIN).filter((k) => !/^(applied|production_evidence)(\.|$)/.test(k)));
  assert.deepEqual([...shape].filter((k) => !keyPaths(pin).includes(k)), [], 'lacks the engine pin shape');
  // The record-and-retire change adds applied and production_evidence on top of the engine pin shape.
  assert.deepEqual(keyPaths(pin).filter((k) => !shape.has(k) && !/^(applied|production_evidence)(\.|$)/.test(k)), []);
  assert.equal(pin.id, RELEASE_SQL_SPECS[KEY].production_pin_rel.split('/').pop().replace(/\.json$/, ''));
  assert.equal(pin.migration, KEY);
  // Owner-approved pin change of 2026-12-02: the read-only production inspect (SSM 1766ba87, main a6d157ccb) recorded as
  // the pre-state; the staging apply (run 46881135966, from the same pre-state) as the acceptance.
  // Then applied 2026-12-02 under the owner's own words for that run, and retired.
  assert.equal(pin.execute, false);
  assert.match(pin.authorization, /^Applied to production on 2026-12-02; execute is false again/);
  for (const words of [...OWNER_WORDS, '"Merge 2138"', '"ADD_TENANT_COMPANY_TYPE"']) assert.ok(pin.authorization.includes(words), words);
  assert.ok(pin.authorization.includes('#2138'));
  const applied = pin.applied;
  assert.deepEqual([applied.date, applied.result, applied.apply_ssm_command_id, applied.inspect_ssm_command_id, applied.post_apply_inspect_ssm_command_id, applied.one_shot_run_id, applied.one_use_id, applied.one_use_id_consumed, applied.owner_approval],
    ['2026-12-02', 'applied', '19bc3e23-6f7f-4fa6-9cb8-291089e73e5b', 'ba98c77a-db99-429b-87b5-cedb74b01ca3', '88abdf8f-18e9-48bf-9112-a4c813c140a4', 'e3765f9f-1834-4bfb-a93a-3aa22c88ec59', 'sql175-prod-c227c0d9-e83c-4e64-ab09-9d10b874f7b1', true, 'ADD_TENANT_COMPANY_TYPE']);
  assert.equal(applied.workstream_id, 'prod-sql175-tenant-company-type-20261202');
  assert.equal(applied.source_commit, '2f57a0815901661d1aca6ef2a06e7c8834dace85');
  assert.equal(applied.source_tarball.sha256, 'e82ac055c5076a1bfb13bdf464c5fdaa45fe5a957b42532b4154c76d75c59ac5');
  assert.match(applied.source_staged_by, /^sql53-temporary-transfer\.yml run 46896737708 /);
  assert.equal(applied.migration_source_sha256, pin.source_sha256);
  assert.equal(applied.manifest_sha256, '4678ac2db24e87460b534f7ecbd39548f892a151d33dc05a8d674c59df0ed8f6');
  assert.deepEqual(applied.steps, ['pin', 'source', 'inspect', 'contracts', 'manifest', 'source-recheck-before-preflight', 'preflight', 'evaluate', 'source-recheck-before-apply', 'apply', 'post-apply-inspect']);
  assert.deepEqual(Object.keys(applied.contract_results), ['claim-ledger', 'tenant-isolation', 'financial-write-protections']);
  for (const c of Object.values(applied.contract_results)) assert.equal(c.ok, true);
  assert.equal(applied.pre_apply_inspect.live_definition_sha256, PRODUCTION_PRE);
  assert.equal(applied.pre_apply_inspect.live_matches_expected, true);
  assert.deepEqual(applied.pre_apply_inspect.precondition_failures, []);
  assert.deepEqual(applied.pre_apply_inspect.predecessors, { sql102: true });
  assert.equal(applied.receipt.before_hash, pin.expected_live_definition_sha256);
  assert.equal(applied.receipt.after_hash, pin.intended_replacement_sha256);
  assert.equal(applied.receipt.result, 'applied');
  assert.equal(applied.receipt.staging_acceptance, pin.staging_acceptance.reference);
  assert.equal(applied.post_apply_inspect.already_applied, true);
  assert.equal(applied.post_apply_inspect.live_definition_sha256, pin.intended_replacement_sha256);
  assert.deepEqual(applied.post_apply_inspect.precondition_failures, []);
  const after = applied.post_apply_inspect.release_sql_inspect;
  assert.deepEqual(after.functions, FUNCTIONS.map((name) => ({ name: name.replace(/^public\./, ''), state: 'intended' })));
  assert.deepEqual(after.columns, [{ name: 'tenants.company_type', state: 'intended' }]);
  assert.deepEqual(after.constraints, [{ name: 'tenants tenants_company_type_valid', state: 'intended' }]);
  assert.deepEqual(after.function_acl.map((f) => f.acl), [['authenticated EXECUTE', 'checksops EXECUTE', 'owner EXECUTE'], ['authenticated EXECUTE', 'checksops EXECUTE', 'owner EXECUTE']]);
  assert.deepEqual(applied.receipt.release_sql_inspect, after);
  // SSM returned only the first 24000 characters of the apply output; the record says what was cut and what was not observed.
  for (const text of ['19bc3e23-6f7f-4fa6-9cb8-291089e73e5b', 'ba98c77a-db99-429b-87b5-cedb74b01ca3', '88abdf8f-18e9-48bf-9112-a4c813c140a4', 'transfer run 46896737708', 'f21858eb7e2ce20e91fe25a6856c4a58368a395dbd9d302af62a0a50a2be2695',
    '--output truncated--', 'the whole details.applied block', 'Not observed for this run', 'details.manifest_deleted', 'Production acceptance: not reported by the owner when this was recorded']) assert.ok(applied.one_shot_note.includes(text), text);
  for (const text of ['19bc3e23-6f7f-4fa6-9cb8-291089e73e5b', 'e3765f9f-1834-4bfb-a93a-3aa22c88ec59', 'ba98c77a-db99-429b-87b5-cedb74b01ca3', '88abdf8f-18e9-48bf-9112-a4c813c140a4', 'SSM returned only the first 24000 characters']) assert.ok(pin.production_evidence['2026-12-02 apply'].includes(text), text);
  assert.equal(pin.expected_live_definition_sha256, PRODUCTION_PRE);
  assert.equal(pin.expected_live_definition_sha256, DERIVED_PRE);
  assert.equal(pin.expected_live_definition_sha256, staging.expected_live_definition_sha256);
  assert.notEqual(pin.expected_live_definition_sha256, pin.intended_replacement_sha256);
  assert.equal(pin.production_inspect.status, 'recorded');
  assert.equal(pin.production_inspect.date, '2026-12-02');
  assert.equal(pin.production_inspect.live_definition_sha256, PRODUCTION_PRE);
  assert.equal(pin.production_inspect.ssm_command_id, '1766ba87-4a3a-4aba-aafc-c3e33a93fc6f');
  assert.equal(pin.production_inspect.source_commit, 'a6d157ccb68ed6e1ac05cad0d85bd2c9e2dc6b3c');
  assert.equal(pin.production_inspect.read_only, true);
  assert.equal(pin.production_inspect.connected_as, 'checksops_admin');
  assert.equal(pin.production_inspect.apply_preconditions_met, false);
  assert.deepEqual(pin.production_inspect.precondition_failures, []);
  for (const text of ['6a24a9f789306bdeb7cb465ad1afefd6534bfd85d4dc048c5924817d484a1b14', 'run 46885744239',
    'prerequisites_missing [], predecessors { sql102: true }, successors_applied [], precondition_failures []', 'already_applied false',
    'ok true, read_only true, source_ok true, current_user, session_user and admin_login checksops_admin, pin_execute false, predecessors_applied true',
    'function_acl authenticated, checksops and owner EXECUTE on both functions', 'definer_writes tenants ok and tenant_pricing_audit ok',
    'tenants.company_type and the CHECK tenants_company_type_valid absent', 'definer_can_write_relations', DERIVED_PRE]) {
    assert.ok(pin.production_inspect.note.includes(text), text);
  }
  assert.match(pin.production_inspect.note, /If already_applied is true, prerequisites_missing is not \[\] or precondition_failures is not \[\], stop/);
  assert.ok(pin.production_inspect.note.includes(' Earlier: Pending: no release-engine production inspect has been run for SQL 175 yet'));
  assert.deepEqual([pin.staging_acceptance.ok, pin.staging_acceptance.reference], [true, STAGING_ACCEPTANCE_REF]);
  assert.match(pin.staging_acceptance.basis, /^Guarded staging SQL executor apply of sql175-tenant-company-type, run 46881135966/);
  assert.match(pin.staging_acceptance.basis, /wave 67/);
  assert.match(pin.staging_acceptance.basis, /deploy run 46804932547/);
  assert.match(pin.staging_acceptance.basis, /read-live run 46794205691/);
  assert.ok(pin.staging_acceptance.basis.includes(`before ${PRODUCTION_PRE}, after ${pin.intended_replacement_sha256} == intended`));
  assert.match(pin.staging_acceptance.basis, /Read-live run 46882035713 then reported already_applied true/);
  assert.match(pin.staging_acceptance.basis, /Production's pre-state \(production_inspect\) equals staging's/);
  assert.deepEqual(Object.keys(pin.staging_acceptance).sort(), ['basis', 'ok', 'reference']);
  assert.equal(pin.filename, SQL175_FILE);
  assert.equal(pin.source_sha256, staging.source_sha256);
  assert.equal(pin.staging_pin_commit, staging.commit);
  assert.equal(pin.intended_replacement_sha256, staging.intended_replacement_sha256);
  assert.equal(pin.intended_post_state.fingerprint, pin.intended_replacement_sha256);
  assert.equal(pin.intended_replacement_sha256, releaseIntendedHash(KEY, fs.readFileSync(path.join(ROOT, SQL175_FILE), 'utf8')));
  assert.deepEqual(pin.function_identities, FUNCTIONS);
  assert.deepEqual(pin.function_identities, [...staging.function_identities]);
  assert.deepEqual(pin.predecessors, ['sql102']);
  assert.deepEqual(pin.predecessors, RELEASE_SQL_SPECS[KEY].predecessors);
  assert.equal(pin.authorization_phrase, 'ADD_TENANT_COMPANY_TYPE');
  for (const k of ['admin_login', 'rds_identifier', 'rds_host', 'admin_secret_arn']) assert.equal(pin[k], SQL96_PIN[k], k);
  assert.equal(pin.tooling.status, 'built');
  assert.equal(pin.tooling.production_tool, RELEASE_PRODUCTION[KEY].cli);
  assert.equal(pin.tooling.production_tool, 'scripts/deployment-guard/sql175-tenant-company-type-production-apply.mjs');
  assert.equal(pin.tooling.staging_workflow_choice, RELEASE_SQL_SPECS[KEY].choice);
  assert.equal(pin.tooling.one_shot_migration, KEY);
  assert.equal(pin.tooling.runbook, 'ops/production-sql-175-apply.md');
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
  assert.equal(tool.allowed_key, 'sql175_production_apply_allowed');
  assert.equal(tool.runs_before, undefined);
  assert.equal(tool.inspect_requires, undefined);
  assert.doesNotMatch(JSON.stringify(tool), /[0-9a-f]{64}/);
  const rows = JSON.stringify(readJson('ops/deployment-guard/bypass-inventory.json'));
  assert.match(rows, /"path":"scripts\/deployment-guard\/sql175-tenant-company-type-production-apply\.mjs","classification":"GUARDED","capabilities":\["sql175-production-apply"\]/);
  assert.match(rows, /sql172, sql173, sql174, sql175, sql176, sql177, sql178, sql179, sql180, sql181, sql182, sql183, sql184, sql185, sql186, sql187, sql188, sql189, sql190, sql191, sql192, sql193, sql194, sql195, sql196, sql197, sql198, sql199, sql200, sql201, sql202, sql203, sql204, sql205, sql206, sql207, sql209, sql211\)/);
  const scripts = readJson('package.json').scripts;
  const workflow = fs.readFileSync(path.join(ROOT, '.github/workflows/deployment-guard.yml'), 'utf8');
  for (const name of ['aws/tests/release-sql175-executor.test.mjs', 'aws/tests/release-sql175-production-apply.test.mjs', 'aws/tests/sql175-tenant-company-type-pg.test.mjs']) {
    assert.ok(scripts['test:deployment-guard'].includes(name), name);
    assert.ok(workflow.includes(name), name);
  }
});

test('order: predecessor SQL 102, whose profile list and setter are replaced in place (supersedes SQL 102); one new column and one CHECK; the guard and the audit trigger unchanged; the overlay plan holds tenant-billing-handlers.mjs on it, recorded live; the runbook, one-shot doc and README name it', () => {
  const spec = RELEASE_SQL_SPECS[KEY];
  assert.deepEqual(spec.predecessors, ['sql102']);
  assert.deepEqual(spec.supersedes, ['sql102']);
  assert.equal(spec.production_only, undefined);
  assert.equal(spec.production_noop, undefined);
  assert.deepEqual(spec.functions.map((f) => [f.identity, f.acl]), FUNCTIONS.map((f) => [f, ACL]));
  // Both functions are SQL 102's, with SQL 102's ACL; SQL 102 is applied in production and its pin is retired.
  for (const fn of FUNCTIONS) assert.deepEqual(RELEASE_SQL_SPECS.sql102.functions.find((f) => f.identity === fn).acl, ACL, fn);
  const sql102 = loadReleaseProductionPin('sql102', ROOT);
  assert.equal(sql102.execute, false);
  assert.equal(sql102.applied.result, 'applied');
  assert.deepEqual(spec.added_columns, [{ table: 'public.tenants', column: 'company_type', type: 'text', notnull: true, default: "'contractor'::text", acl: [] }]);
  assert.deepEqual(spec.constraints.map((c) => [c.table, c.name]), [['public.tenants', 'tenants_company_type_valid']]);
  assert.deepEqual(spec.definer_writes, ['public.tenants', 'public.tenant_pricing_audit']);
  assert.deepEqual(spec.altered_relations, ['public.tenants']);
  for (const absent of ['tables', 'policies', 'views', 'table_privileges', 'column_acl', 'dropped_functions', 'acl_functions', 'indexes', 'altered_columns', 'triggers', 'dropped_triggers', 'dropped_policies']) {
    assert.equal(spec[absent], undefined, absent);
  }
  // No other release migration names the column or the CHECK, except SQL 181, which reads the column (a column
  // prerequisite only, aws/tests/release-sql181-executor.test.mjs); only SQL 102 defines the two functions.
  assert.ok(RELEASE_SQL_SPECS.sql181.prerequisites.includes('column public.tenants.company_type'));
  for (const key of Object.keys(RELEASE_SQL_SPECS).filter((k) => k !== KEY)) {
    const other = RELEASE_SQL_SPECS[key];
    const named = key === 'sql181' ? { ...other, prerequisites: other.prerequisites.filter((p) => p !== 'column public.tenants.company_type') } : other;
    for (const name of ['company_type', 'tenants_company_type_valid']) assert.ok(!JSON.stringify(named).includes(name), `${key} ${name}`);
    for (const fn of FUNCTIONS) assert.ok(!(other.functions || []).some((f) => f.identity === fn) || key === 'sql102', `${key} ${fn}`);
  }
  assert.match(COMMITTED.order_note, /^Predecessor and supersedes SQL 102 \(applied to production on 2026-10-20, pin retired\): SQL 175 replaces two of SQL 102's functions in place/);
  for (const text of ['sql175_prerequisite_missing', 'sql175_unexpected_column', 'added_columns_absent_or_intended', 'altered_relations_owned_by_login',
    'functions_owned_by_login', 'definer_can_write_relations', 'tenant_column_not_member_writable', 'aws_insert_tenants',
    'No refuse_after is added to SQL 102', STAGING[KEY].superseded_intended_sha256.sql102, STAGING.sql154.superseded_intended_sha256.sql102,
    'No API, Lambda or SPA change is part of this pin', DERIVED_PRE]) {
    assert.ok(COMMITTED.order_note.includes(text), text);
  }
  // The API field (tenant-billing-handlers.mjs, the tenant company type API field plan of 2026-12-02, planning only) is the
  // one member held on it; production records it verified live from this pin's applied record (#2139), staging from its
  // apply run. The website is a later step.
  const plan = readJson('ops/deployment-guard/production-api-overlay-plan.json');
  assert.deepEqual(Object.keys(plan.members).filter((m) => plan.members[m].sql_before === SQL175_FILE), ['tenant-billing-handlers.mjs']);
  const pre = plan.sql_prerequisites[SQL175_FILE];
  assert.equal(pre.verified_live, true);
  assert.ok(pre.evidence.includes(`SSM ${COMMITTED.applied.apply_ssm_command_id}`));
  assert.ok(pre.evidence.includes(COMMITTED.applied.one_use_id));
  assert.ok(pre.evidence.includes('#2139'));
  const stagingLive = readJson('ops/deployment-guard/staging-sql-live.json').sql[SQL175_FILE];
  assert.equal(stagingLive.verified_live, true);
  assert.ok(stagingLive.evidence.includes(`run ${COMMITTED.staging_acceptance.reference.split('/runs/')[1]}`));
  // The file: two guarded DO blocks, one column added, the two functions replaced with SQL 102's REVOKE and GRANT; no
  // trigger, policy or other grant, and no row written.
  const fileText = fs.readFileSync(path.join(ROOT, SQL175_FILE), 'utf8');
  const text = fileText.replace(/--[^\n]*/g, '');
  const outside = text.replace(/\$([A-Za-z0-9_]*)\$[\s\S]*?\$\1\$/g, '$$body$$');
  const bare = outside.replace(/'(?:[^']|'')*'/g, "''");
  assert.equal([...outside.matchAll(/\bDO\s+\$/g)].length, 2);
  assert.deepEqual([...outside.matchAll(/\bCREATE\s+(?:OR\s+REPLACE\s+)?(?:UNIQUE\s+)?(TABLE|INDEX|FUNCTION|POLICY|TRIGGER|VIEW)\s+(?:IF\s+NOT\s+EXISTS\s+)?(\S+?)(?:\(|\s)/gi)].map((m) => `${m[1].toUpperCase()} ${m[2]}`),
    ['FUNCTION public.aws_tenant_profile_columns', 'FUNCTION public.aws_platform_owner_set_tenant_profile']);
  assert.deepEqual([...outside.matchAll(/\bALTER\s+TABLE\s+(\S+)\s+([^;]+);/gi)].map((m) => `${m[1]} ${m[2].replace(/\s+/g, ' ').trim()}`),
    ["public.tenants ADD COLUMN IF NOT EXISTS company_type text NOT NULL DEFAULT 'contractor'"]);
  assert.deepEqual([...bare.matchAll(/\b(GRANT|REVOKE)\s+[^;]+;/gi)].map((m) => m[0].replace(/\s+/g, ' ')), [
    `REVOKE ALL ON FUNCTION ${FUNCTIONS[0]} FROM PUBLIC;`,
    `GRANT EXECUTE ON FUNCTION ${FUNCTIONS[0]} TO checksops, authenticated;`,
    `REVOKE ALL ON FUNCTION ${FUNCTIONS[1]} FROM PUBLIC;`,
    `GRANT EXECUTE ON FUNCTION ${FUNCTIONS[1]} TO checksops, authenticated;`,
  ]);
  assert.doesNotMatch(bare, /\bDROP\b|\bPOLICY\b|\bFORCE\b|\bTRUNCATE\b|\bDELETE\s+FROM\b|\bINSERT\s+INTO\b/i);
  assert.doesNotMatch(outside, /\bUPDATE\s+public\./i);
  // Inside the setter: the only write is SQL 102's own UPDATE of tenants.
  assert.deepEqual([...text.matchAll(/\b(?:INSERT\s+INTO|UPDATE|DELETE\s+FROM)\s+(public\.\w+)/gi)].map((m) => m[1]), ['public.tenants']);
  const runbook = fs.readFileSync(path.join(ROOT, COMMITTED.tooling.runbook), 'utf8');
  for (const value of [COMMITTED.intended_replacement_sha256, COMMITTED.source_sha256, DERIVED_PRE, 'ADD_TENANT_COMPANY_TYPE']) {
    assert.ok(runbook.includes(value), value);
  }
  assert.match(runbook, /\*\*Status:\*\* applied in staging \(wave 67, 2026-12-02, apply run 46881135966\); staging acceptance: the staging apply under the owner's run approval \("run the SQL 175 staging apply"\); applied to production \(2026-12-02\); the production pin is retired \(`execute: false`\)\./);
  assert.match(runbook, /\*\*Production apply \(2026-12-02\)\.\*\* /);
  assert.match(runbook, /\*\*Production inspect \(2026-12-02\)\.\*\* Read-only `--inspect`/);
  assert.match(runbook, /the tool's own read-only inspect on the runner\n\s+\(`node scripts\/deployment-guard\/sql175-tenant-company-type-production-apply\.mjs --inspect`/);
  const oneShot = fs.readFileSync(path.join(ROOT, 'ops/production-sql-one-shot.md'), 'utf8');
  assert.match(oneShot, /\| `sql175` \|/);
  assert.match(oneShot, /`sql173`, `sql174`, `sql175`, `sql176`, `sql177`, `sql178`, `sql179`, `sql180`, `sql181`, `sql182`, `sql183`, `sql184`, `sql185`, `sql186`, `sql187`, `sql188`, `sql189`, `sql190`, `sql191`, `sql192`, `sql193`, `sql194`, `sql195`, `sql196`, `sql197`, `sql198`, `sql199`, `sql200`, `sql201`, `sql202`, `sql203`, `sql204`, `sql205`, `sql206`, `sql207`, `sql209`, `sql211`\) \|/);
  assert.match(fs.readFileSync(path.join(ROOT, 'ops/deployment-guard/README.md'), 'utf8'), /sql175-tenant-company-type-production-apply\.mjs --inspect/);
});

test('the pending (pre-authorization) pin refuses before connecting; the committed pin allows only its own manifest; execute false, other hashes and phrases refuse', async () => {
  // The pin before its owner-approved change: no pre-state, no owner approval, no staging acceptance.
  const PENDING = Object.freeze({ ...COMMITTED, authorization: 'pending', execute: false, expected_live_definition_sha256: null, staging_acceptance: { ok: false, reference: null, basis: 'Pending' } });
  const noPre = await evaluateReleaseProductionApply(KEY, manifest({ ...PENDING, expected_live_definition_sha256: PRE }), { root: ROOT, pin: PENDING });
  assert.equal(noPre.code, CODES.SQL_COLLISION);
  const withPre = { ...PENDING, expected_live_definition_sha256: PRE };
  // An execute-authorized copy of the committed (retired) pin allows only the manifest bound to its recorded pre-state; the
  // retired pin refuses before connecting.
  const AUTHORIZED = Object.freeze({ ...COMMITTED, execute: true, authorization: 'Owner approved 2026-12-02 (test copy of the execute-authorized pin before its record-and-retire change)' });
  assert.equal((await executeReleaseProductionApply(KEY, manifest(COMMITTED), { root: ROOT, connect: neverConnect, consumedPath: consumedPath() })).ok, false);
  const committedOk = await evaluateReleaseProductionApply(KEY, manifest(AUTHORIZED), { root: ROOT, pin: AUTHORIZED });
  assert.equal(committedOk.ok, true, JSON.stringify(committedOk));
  assert.equal(committedOk.details.sql175_production_apply_allowed, true);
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
  assert.equal(allowed.details.sql175_production_apply_allowed, true);
  assert.equal((await precheckReleaseProductionApply(KEY, manifest(pin), { root: ROOT, pin, connect: neverConnect, consumedPath: consumedPath() })).ok, true);
  const otherLive = { ...manifest(pin), expected_live_definition_sha256: 'f'.repeat(64), live_definition_sha256: 'f'.repeat(64) };
  assert.equal((await evaluateReleaseProductionApply(KEY, otherLive, { root: ROOT, pin })).code, CODES.SQL_COLLISION);
  const otherStaging = { ...manifest(pin), staging_acceptance: { ok: true, reference: 'https://example.invalid/x' } };
  assert.equal((await evaluateReleaseProductionApply(KEY, otherStaging, { root: ROOT, pin })).code, CODES.PRODUCTION_APPROVAL_REQUIRED);
  // SQL 174's phrase does not authorize SQL 175.
  assert.equal((await precheckReleaseProductionApply(KEY, { ...manifest(pin), authorization_phrase: 'RESET_STRANDED_CHECKALT_ATTEMPT' }, { root: ROOT, pin, consumedPath: consumedPath() })).code, CODES.PRODUCTION_APPROVAL_REQUIRED);
  const off = approved({ execute: false });
  const ctx = { root: ROOT, pin: off, connect: neverConnect, consumedPath: consumedPath() };
  assert.equal((await precheckReleaseProductionApply(KEY, manifest(off), ctx)).code, CODES.GUARD_APPLY_FORBIDDEN);
  assert.equal((await executeReleaseProductionApply(KEY, manifest(off), ctx)).code, CODES.GUARD_APPLY_FORBIDDEN);
  // A tampered file hash is a reconciliation stop.
  assert.equal(readPinnedReleaseSql(KEY, ROOT, { ...COMMITTED, source_sha256: 'f'.repeat(64) }).code, CODES.SQL_COLLISION);

  // CLI: --apply with the committed pin, read from disk, and a manifest on another pre-state refuses without connecting
  // or spending a receipt; credential flags are refused.
  const file = path.join(os.tmpdir(), `sql175-cli-${process.pid}.json`);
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
