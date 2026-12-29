/**
 * Production tool for SQL 180 (scripts/deployment-guard/sql180-push-notification-names-production-apply.mjs on
 * lib/release-sql-production-apply.mjs and lib/release-sql-production-cli.mjs). Phone notifications lead with the name.
 * Owner 2026-12-05: "Can you just have the customer name, Jon Smith? I don't want that subject line or any line to get
 * dragged out longer than it needs to be."
 * release-sql90-97-production-apply.test.mjs runs every release key (SQL 180 included) through the shared refusals; this
 * file covers SQL 180's own:
 *
 *   - the pin has the release pin shape; it was execute-authorized (owner-approved pin change of 2026-12-05, #2208), is
 *     applied (2026-12-05, "Run the SQL 180 production apply, NAME_PUSH_NOTIFICATIONS") and retired (execute false, the
 *     apply run recorded in applied), with the
 *     recorded production pre-state (read-only inspect SSM d17e9aed; the derived pre-state) and the staging apply from
 *     the same pre-state (run 47526366357) as its acceptance; it is in step with the staging pin, the one-shot, the
 *     bypass inventory and the test lists;
 *   - predecessor SQL 176, whose five push trigger functions the file replaces in place (supersedes SQL 176); three
 *     invoker helpers and one new trigger function with its trigger on moov_invoices; the overlay plan held only the DB
 *     validator on it (on SQL 187 since the SQL 187 validator plan, 2026-12-08, and on SQL 195 since the SQL 195 one, 2026-12-15); the runbook, one-shot doc and README name it;
 *   - the pending (pre-authorization) pin refuses before connecting; the committed pin allows only the manifest bound
 *     to its recorded pre-state; an approved, accepted copy evaluates for the manifest built from it,
 *     and refuses with execute false, another live hash, another staging reference or a wrong phrase; the CLI spends no
 *     receipt.
 * The behavior on PostgreSQL 16 is aws/tests/sql180-push-notification-names-pg.test.mjs; the executor path is
 * aws/tests/release-sql180-executor.test.mjs.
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
import { main } from '../../scripts/deployment-guard/sql180-push-notification-names-production-apply.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '../..');
const KEY = 'sql180';
const SQL180_FILE = 'aws/workflows/sql/180_push_notification_names.sql';
const FUNCTIONS = Object.freeze([
  'public.aws_push_short_name(text)',
  'public.aws_push_insured_from_payee_line(text)',
  'public.aws_push_check_customer(uuid)',
  'public.aws_push_on_endorsement_signed()',
  'public.aws_push_on_signer_signed()',
  'public.aws_push_on_transfer_status()',
  'public.aws_push_on_check_message()',
  'public.aws_push_on_shared_check_message()',
  'public.aws_push_on_invoice_paid()',
]);
/** SQL 176's five trigger functions, replaced in place. */
const REPLACED = FUNCTIONS.slice(3, 8);
/** The expected pre-state: SQL 176's five, the new functions and the trigger absent (derived from SQL 176's bytes). */
const SQL176_STATE = releaseIntendedState('sql176', fs.readFileSync(path.join(ROOT, STAGING.sql176.filename), 'utf8'));
const DERIVED_PRE = releaseStateHash(KEY, { functions: Object.fromEntries(REPLACED.map((fn) => [fn, SQL176_STATE.functions[fn]])) });
const COMMITTED = loadReleaseProductionPin(KEY, ROOT);
const SQL96_PIN = loadReleaseProductionPin('sql96', ROOT);
const STAGING_REF = 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/0000000000';
const PRE = 'e'.repeat(64);
// SQL 180's recorded production pre-state (read-only inspect of 2026-12-05, SSM d17e9aed, main 94aaf0b89): SQL 176's five
// trigger functions as SQL 176 left them, the four new functions and the trigger absent, the derived pre-state.
const PRODUCTION_PRE = '9436ee7a5e6ac38de064cc7bc5ee40767d197b2d22986c46be602ffe50af33aa';
// The guarded staging apply from the same pre-state.
const STAGING_ACCEPTANCE_REF = 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/47526366357';
// The owner's words for SQL 180, quoted in the authorization.
const OWNER_WORDS = Object.freeze(['"Proceed with the SQL 180 staging steps"', '"Merge 2206 when green"',
  '"Proceed with the SQL 180 production inspect"', '"Proceed with the SQL 180 production pin"']);
const readJson = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
const keyPaths = (o, p = '') => Object.entries(o).flatMap(([k, v]) => (v && typeof v === 'object' && !Array.isArray(v) ? keyPaths(v, `${p}${k}.`) : [`${p}${k}`]));
const neverConnect = async () => { throw new Error('should-not-connect'); };
const consumedPath = () => path.join(os.tmpdir(), `sql180-prod-consumed-${process.pid}-${Math.random().toString(16).slice(2)}.json`);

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
  // Owner-approved pin change of 2026-12-05: the read-only production inspect (SSM d17e9aed, main 94aaf0b89) recorded as
  // the pre-state; the staging apply (run 47526366357, from the same pre-state) as the acceptance.
  // Then applied 2026-12-05 under the owner's own words for that run, and retired.
  assert.equal(pin.execute, false);
  assert.match(pin.authorization, /^Applied to production on 2026-12-05; execute is false again/);
  for (const words of [...OWNER_WORDS, '"Merge 2208 when green"', '"Run the SQL 180 production apply, NAME_PUSH_NOTIFICATIONS"']) assert.ok(pin.authorization.includes(words), words);
  assert.ok(pin.authorization.includes('#2208'));
  const applied = pin.applied;
  assert.deepEqual([applied.date, applied.result, applied.apply_ssm_command_id, applied.inspect_ssm_command_id, applied.post_apply_inspect_ssm_command_id, applied.one_shot_run_id, applied.one_use_id, applied.one_use_id_consumed, applied.owner_approval],
    ['2026-12-05', 'applied', 'e3ec5056-58fd-49a7-b085-6534de0e63ac', '0d67a0e3-7599-4a3c-aca7-2f7ca5477798', '569c5a0d-de52-4a96-92e3-7a684f0ed706', '0ad783c7-381e-47f3-84bf-90a084db9c66', 'sql180-prod-4127d33e-f895-40df-a652-07124cfc8bf0', true, 'Run the SQL 180 production apply, NAME_PUSH_NOTIFICATIONS']);
  assert.ok(applied.owner_approval.includes(pin.authorization_phrase));
  assert.equal(applied.workstream_id, 'prod-sql180-push-notification-names-20261205');
  assert.equal(applied.source_commit, '9108287ee90d856c82677bf4da6862ec425fbfc2');
  assert.equal(applied.source_tarball.sha256, 'f68d60916b28a3e334705508e52f5b2aaa40a046a2694c296a0886c06d8e36d0');
  assert.match(applied.source_staged_by, /^sql53-temporary-transfer\.yml run 47531221582 /);
  assert.equal(applied.migration_source_sha256, pin.source_sha256);
  assert.equal(applied.manifest_sha256, 'ffd8afc237c214d94eddcdce7e1e9f6a17f477e3e3dab826d603fc8c8bf946c3');
  assert.deepEqual(applied.steps, ['pin', 'source', 'inspect', 'contracts', 'manifest', 'source-recheck-before-preflight', 'preflight', 'evaluate', 'source-recheck-before-apply', 'apply', 'post-apply-inspect']);
  assert.deepEqual(Object.keys(applied.contract_results), ['claim-ledger', 'tenant-isolation', 'financial-write-protections']);
  for (const c of Object.values(applied.contract_results)) assert.equal(c.ok, true);
  assert.equal(applied.pre_apply_inspect.live_definition_sha256, PRODUCTION_PRE);
  assert.equal(applied.pre_apply_inspect.live_matches_expected, true);
  assert.deepEqual(applied.pre_apply_inspect.precondition_failures, []);
  assert.deepEqual(applied.pre_apply_inspect.predecessors, { sql176: true });
  assert.equal(applied.receipt.before_hash, pin.expected_live_definition_sha256);
  assert.equal(applied.receipt.after_hash, pin.intended_replacement_sha256);
  assert.equal(applied.receipt.result, 'applied');
  assert.equal(applied.receipt.staging_acceptance, pin.staging_acceptance.reference);
  assert.equal(applied.post_apply_inspect.already_applied, true);
  assert.equal(applied.post_apply_inspect.live_definition_sha256, pin.intended_replacement_sha256);
  assert.deepEqual(applied.post_apply_inspect.precondition_failures, []);
  const after = applied.post_apply_inspect.release_sql_inspect;
  assert.deepEqual(after.functions, pin.function_identities.map((id) => ({ name: id.replace(/^public\./, ''), state: 'intended' })));
  assert.deepEqual(after.function_acl, pin.function_identities.map((id) => ({ name: id.replace(/^public\./, ''), acl: ['owner EXECUTE'] })));
  assert.deepEqual(after.triggers, [{ name: 'moov_invoices aws_push_invoice_paid', state: 'intended' }]);
  assert.deepEqual([after.policies, after.tables, after.columns, after.constraints, after.table_privileges], [[], [], [], [], []]);
  assert.deepEqual(applied.receipt.release_sql_inspect, after);
  // The apply command's stdout was cut by SSM at 24000 characters and no copy was kept on the runner: the note says what was
  // not returned and where each recorded block came from.
  for (const text of ['e3ec5056-58fd-49a7-b085-6534de0e63ac', '0d67a0e3-7599-4a3c-aca7-2f7ca5477798', '569c5a0d-de52-4a96-92e3-7a684f0ed706', 'transfer run 47531221582',
    'Not returned whole: SSM returned only the first 24000 characters', 'the tail of the output is not recoverable',
    'Not observed: the top-level errors list, details.manifest_deleted and details.not_observed_by_this_run', 'receipt: applyRecord',
    '"Let them finish first"', 'stopped at 15:08:05Z', 'Production acceptance: not reported by the owner when this was recorded']) assert.ok(applied.one_shot_note.includes(text), text);
  for (const text of ['e3ec5056-58fd-49a7-b085-6534de0e63ac', '0ad783c7-381e-47f3-84bf-90a084db9c66', '0d67a0e3-7599-4a3c-aca7-2f7ca5477798', '569c5a0d-de52-4a96-92e3-7a684f0ed706', 'cut by SSM at 24000 characters and no copy was kept on the runner']) {
    assert.ok(pin.production_evidence['2026-12-05 apply'].includes(text), text);
  }
  assert.equal(pin.expected_live_definition_sha256, PRODUCTION_PRE);
  assert.equal(PRODUCTION_PRE, DERIVED_PRE);
  assert.equal(pin.expected_live_definition_sha256, staging.expected_live_definition_sha256);
  assert.notEqual(pin.expected_live_definition_sha256, pin.intended_replacement_sha256);
  assert.equal(pin.production_inspect.status, 'recorded');
  assert.equal(pin.production_inspect.date, '2026-12-05');
  assert.equal(pin.production_inspect.live_definition_sha256, PRODUCTION_PRE);
  assert.equal(pin.production_inspect.ssm_command_id, 'd17e9aed-23a3-432a-adcd-7e6ea3cc8a3d');
  assert.equal(pin.production_inspect.source_commit, '94aaf0b89e9369c05128ccdcbdb75d38584ea1bb');
  assert.equal(pin.production_inspect.read_only, true);
  assert.equal(pin.production_inspect.connected_as, 'checksops_admin');
  assert.equal(pin.production_inspect.apply_preconditions_met, false);
  assert.deepEqual(pin.production_inspect.precondition_failures, []);
  for (const text of ['2e5a05c75f6e1bcd038825b1155e66d623b7f52b9d356a541b2ea18ab45ece40', 'run 47527491634',
    'prerequisites_missing [], predecessors { sql176: true }, successors_applied [], precondition_failures []', 'already_applied false',
    'ok true, read_only true, source_ok true, current_user, session_user and admin_login checksops_admin, pin_execute false, predecessors_applied true',
    'aws_push_on_invoice_paid() and the trigger aws_push_invoice_paid absent',
    'definer_writes check_intake_items, claims, check_payees, signature_requests, tenants and shared_checks ok',
    'definer_can_write_relations', DERIVED_PRE]) {
    assert.ok(pin.production_inspect.note.includes(text), text);
  }
  assert.match(pin.production_inspect.note, /If already_applied is true, prerequisites_missing is not \[\] or precondition_failures is not \[\], stop/);
  assert.ok(pin.production_inspect.note.includes(' Earlier: Pending: no release-engine production inspect has been run for SQL 180 yet'));
  assert.deepEqual([pin.staging_acceptance.ok, pin.staging_acceptance.reference], [true, STAGING_ACCEPTANCE_REF]);
  assert.match(pin.staging_acceptance.basis, /^Guarded staging SQL executor apply of sql180-push-notification-names, run 47526366357/);
  assert.match(pin.staging_acceptance.basis, /wave 72/);
  assert.match(pin.staging_acceptance.basis, /deploy run 47525993769/);
  assert.match(pin.staging_acceptance.basis, /read-live run 47524338492/);
  assert.ok(pin.staging_acceptance.basis.includes(`before ${PRODUCTION_PRE}, after ${pin.intended_replacement_sha256} == intended`));
  assert.match(pin.staging_acceptance.basis, /Read-live run 47526625495 then reported already_applied true/);
  assert.match(pin.staging_acceptance.basis, /Production's pre-state \(production_inspect\) equals staging's/);
  assert.deepEqual(Object.keys(pin.staging_acceptance).sort(), ['basis', 'ok', 'reference']);
  assert.equal(pin.filename, SQL180_FILE);
  assert.equal(pin.source_sha256, staging.source_sha256);
  assert.equal(pin.staging_pin_commit, staging.commit);
  assert.equal(pin.intended_replacement_sha256, staging.intended_replacement_sha256);
  assert.equal(pin.intended_post_state.fingerprint, pin.intended_replacement_sha256);
  assert.equal(pin.intended_replacement_sha256, releaseIntendedHash(KEY, fs.readFileSync(path.join(ROOT, SQL180_FILE), 'utf8')));
  assert.deepEqual(pin.function_identities, FUNCTIONS);
  assert.deepEqual(pin.function_identities, [...staging.function_identities]);
  assert.deepEqual(pin.predecessors, ['sql176']);
  assert.deepEqual(pin.predecessors, RELEASE_SQL_SPECS[KEY].predecessors);
  assert.equal(pin.authorization_phrase, 'NAME_PUSH_NOTIFICATIONS');
  for (const k of ['admin_login', 'rds_identifier', 'rds_host', 'admin_secret_arn']) assert.equal(pin[k], SQL96_PIN[k], k);
  assert.equal(pin.tooling.status, 'built');
  assert.equal(pin.tooling.production_tool, RELEASE_PRODUCTION[KEY].cli);
  assert.equal(pin.tooling.production_tool, 'scripts/deployment-guard/sql180-push-notification-names-production-apply.mjs');
  assert.equal(pin.tooling.staging_workflow_choice, RELEASE_SQL_SPECS[KEY].choice);
  assert.equal(pin.tooling.one_shot_migration, KEY);
  assert.equal(pin.tooling.runbook, 'ops/production-sql-180-apply.md');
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
  assert.equal(tool.allowed_key, 'sql180_production_apply_allowed');
  assert.equal(tool.runs_before, undefined);
  assert.equal(tool.inspect_requires, undefined);
  assert.doesNotMatch(JSON.stringify(tool), /[0-9a-f]{64}/);
  const rows = JSON.stringify(readJson('ops/deployment-guard/bypass-inventory.json'));
  assert.match(rows, /"path":"scripts\/deployment-guard\/sql180-push-notification-names-production-apply\.mjs","classification":"GUARDED","capabilities":\["sql180-production-apply"\]/);
  assert.match(rows, /sql177, sql178, sql179, sql180, sql181, sql182, sql183, sql184, sql185, sql186, sql187, sql188, sql189, sql190, sql191, sql192, sql193, sql194, sql195, sql196, sql197, sql198, sql199, sql200, sql201, sql202, sql203, sql204, sql205, sql206, sql207, sql209, sql211\)/);
  const scripts = readJson('package.json').scripts;
  const workflow = fs.readFileSync(path.join(ROOT, '.github/workflows/deployment-guard.yml'), 'utf8');
  for (const name of ['aws/tests/release-sql180-executor.test.mjs', 'aws/tests/release-sql180-production-apply.test.mjs', 'aws/tests/sql180-push-notification-names-pg.test.mjs']) {
    assert.ok(scripts['test:deployment-guard'].includes(name), name);
    assert.ok(workflow.includes(name), name);
  }
});

test('order: predecessor SQL 176, whose five push trigger functions are replaced in place (supersedes SQL 176); three helpers and one trigger function with its trigger on moov_invoices; no overlay plan entry; the runbook, one-shot doc and README name it', () => {
  const spec = RELEASE_SQL_SPECS[KEY];
  assert.deepEqual(spec.predecessors, ['sql176']);
  assert.deepEqual(spec.supersedes, ['sql176']);
  for (const absent of ['refuse_after', 'runs_before', 'production_only', 'production_noop']) assert.equal(spec[absent], undefined, absent);
  assert.deepEqual(spec.functions.map((f) => [f.identity, f.acl]), FUNCTIONS.map((f) => [f, ['owner EXECUTE']]));
  // The five are SQL 176's, with SQL 176's ACL; SQL 176 is applied in production and its pin is retired.
  for (const fn of REPLACED) assert.deepEqual(RELEASE_SQL_SPECS.sql176.functions.find((f) => f.identity === fn).acl, ['owner EXECUTE'], fn);
  const sql176 = loadReleaseProductionPin('sql176', ROOT);
  assert.equal(sql176.execute, false);
  assert.equal(sql176.applied.result, 'applied');
  assert.deepEqual(spec.triggers.map((tr) => [tr.table, tr.name]), [['public.moov_invoices', 'aws_push_invoice_paid']]);
  assert.deepEqual(spec.altered_relations, ['public.moov_invoices']);
  assert.deepEqual(spec.definer_writes, ['public.check_intake_items', 'public.claims', 'public.check_payees', 'public.signature_requests',
    'public.tenants', 'public.shared_checks']);
  for (const absent of ['tables', 'policies', 'views', 'table_privileges', 'column_acl', 'dropped_functions', 'acl_functions', 'indexes', 'added_columns', 'constraints', 'altered_columns', 'dropped_triggers', 'dropped_policies']) {
    assert.equal(spec[absent], undefined, absent);
  }
  // No other release migration names a new function or the trigger, except SQL 181, which requires two of the helpers
  // (prerequisites only; predecessor SQL 180, aws/tests/release-sql181-*.test.mjs); only SQL 176 defines the five
  // replaced functions.
  assert.deepEqual(RELEASE_SQL_SPECS.sql181.predecessors, ['sql176', KEY]);
  for (const key of Object.keys(RELEASE_SQL_SPECS).filter((k) => k !== KEY)) {
    const other = RELEASE_SQL_SPECS[key];
    const named = key === 'sql181' ? { ...other, prerequisites: other.prerequisites.filter((p) => !['public.aws_push_short_name(text)',
      'public.aws_push_insured_from_payee_line(text)'].includes(p)) } : other;
    for (const name of ['aws_push_short_name', 'aws_push_insured_from_payee_line', 'aws_push_check_customer', 'aws_push_on_invoice_paid', 'aws_push_invoice_paid']) {
      assert.ok(!JSON.stringify(named).includes(name), `${key} ${name}`);
    }
    for (const fn of REPLACED) assert.ok(!(other.functions || []).some((f) => f.identity === fn) || key === 'sql176', `${key} ${fn}`);
  }
  assert.match(COMMITTED.order_note, /^Predecessor and supersedes SQL 176 \(applied to production\): SQL 180 replaces SQL 176's five push trigger functions in place/);
  for (const text of ['sql180_prerequisite_missing', 'altered_relations_owned_by_login', 'functions_owned_by_login', 'definer_can_write_relations',
    'No refuse_after is added to SQL 176', 'No API, Lambda or SPA change is part of this pin', DERIVED_PRE, STAGING[KEY].superseded_intended_sha256.sql176]) {
    assert.ok(COMMITTED.order_note.includes(text), text);
  }
  // Only the DB validator waited on SQL 180 (2026-12-06, owner "Yes start fix"): its bytes justify the trigger on moov_invoices
  // by name (198); SQL 180 is recorded live in production (#2210) and in staging (staging-sql-live.json). Since the SQL 187
  // validator plan (2026-12-08) the validator's row waits on SQL 187 instead (199; on SQL 195 since the SQL 195 validator plan, 2026-12-15, 200), and nothing waits on SQL 180.
  const plan = readJson('ops/deployment-guard/production-api-overlay-plan.json');
  assert.equal(plan.sql_prerequisites?.[SQL180_FILE]?.verified_live, true);
  assert.ok(plan.sql_prerequisites[SQL180_FILE].evidence.includes('e3ec5056-58fd-49a7-b085-6534de0e63ac'));
  assert.deepEqual(Object.keys(plan.members).filter((m) => plan.members[m].sql_before === SQL180_FILE), []);
  assert.equal(plan.members['db-readonly-validate.mjs'].sql_before, 'aws/workflows/sql/204_claimtitan_note_outbox.sql');
  assert.equal(readJson('ops/deployment-guard/staging-sql-live.json').sql[SQL180_FILE].verified_live, true);
  const validator = fs.readFileSync(path.join(ROOT, 'aws/functions/api/db-readonly-validate.mjs'), 'utf8');
  assert.match(validator, /export const EXPECTED_PUBLIC_TRIGGERS = 201;/);
  assert.match(validator, /table: 'moov_invoices',\n\s+trigger: 'aws_push_invoice_paid',\n\s+functionName: 'aws_push_on_invoice_paid'/);
  const runbook = fs.readFileSync(path.join(ROOT, COMMITTED.tooling.runbook), 'utf8');
  for (const value of [COMMITTED.intended_replacement_sha256, COMMITTED.source_sha256, DERIVED_PRE, 'NAME_PUSH_NOTIFICATIONS']) {
    assert.ok(runbook.includes(value), value);
  }
  assert.match(runbook, /\*\*Status:\*\*\ applied\ in\ staging\ \(wave\ 72,\ 2026\-12\-05,\ apply\ run\ 47526366357\);\ staging\ acceptance:\ the\ staging\ apply\ under\ the\ owner's\ run\ approval\ \("Proceed\ with\ the\ SQL\ 180\ staging\ steps"\);\ applied\ to\ production\ \(2026\-12\-05\);\ the\ production\ pin\ is\ retired\ \(`execute:\ false`\)\./);
  assert.match(runbook, /\*\*Production inspect \(2026-12-05\)\.\*\* Read-only `--inspect`/);
  assert.match(runbook, /\*\*Production apply \(2026-12-05\)\.\*\* /);
  assert.match(runbook, /\*\*The apply output was not returned whole\.\*\* /);
  const oneShot = fs.readFileSync(path.join(ROOT, 'ops/production-sql-one-shot.md'), 'utf8');
  assert.match(oneShot, /\| `sql180` \|/);
  assert.match(oneShot, /`sql178`, `sql179`, `sql180`, `sql181`, `sql182`, `sql183`, `sql184`, `sql185`, `sql186`, `sql187`, `sql188`, `sql189`, `sql190`, `sql191`, `sql192`, `sql193`, `sql194`, `sql195`, `sql196`, `sql197`, `sql198`, `sql199`, `sql200`, `sql201`, `sql202`, `sql203`, `sql204`, `sql205`, `sql206`, `sql207`, `sql209`, `sql211`\) \|/);
  assert.match(fs.readFileSync(path.join(ROOT, 'ops/deployment-guard/README.md'), 'utf8'), /sql180-push-notification-names-production-apply\.mjs --inspect/);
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
  assert.equal(committedOk.details.sql180_production_apply_allowed, true);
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
  assert.equal(allowed.details.sql180_production_apply_allowed, true);
  assert.equal((await precheckReleaseProductionApply(KEY, manifest(pin), { root: ROOT, pin, connect: neverConnect, consumedPath: consumedPath() })).ok, true);
  const otherLive = { ...manifest(pin), expected_live_definition_sha256: 'f'.repeat(64), live_definition_sha256: 'f'.repeat(64) };
  assert.equal((await evaluateReleaseProductionApply(KEY, otherLive, { root: ROOT, pin })).code, CODES.SQL_COLLISION);
  const otherStaging = { ...manifest(pin), staging_acceptance: { ok: true, reference: 'https://example.invalid/x' } };
  assert.equal((await evaluateReleaseProductionApply(KEY, otherStaging, { root: ROOT, pin })).code, CODES.PRODUCTION_APPROVAL_REQUIRED);
  // SQL 176's phrase does not authorize SQL 180.
  assert.equal((await precheckReleaseProductionApply(KEY, { ...manifest(pin), authorization_phrase: 'QUEUE_PUSH_NOTIFICATIONS' }, { root: ROOT, pin, consumedPath: consumedPath() })).code, CODES.PRODUCTION_APPROVAL_REQUIRED);
  const off = approved({ execute: false });
  const ctx = { root: ROOT, pin: off, connect: neverConnect, consumedPath: consumedPath() };
  assert.equal((await precheckReleaseProductionApply(KEY, manifest(off), ctx)).code, CODES.GUARD_APPLY_FORBIDDEN);
  assert.equal((await executeReleaseProductionApply(KEY, manifest(off), ctx)).code, CODES.GUARD_APPLY_FORBIDDEN);
  // A tampered file hash is a reconciliation stop.
  assert.equal(readPinnedReleaseSql(KEY, ROOT, { ...COMMITTED, source_sha256: 'f'.repeat(64) }).code, CODES.SQL_COLLISION);

  // CLI: --apply with the committed pin, read from disk, and a manifest on another pre-state refuses without connecting
  // or spending a receipt; credential flags are refused.
  const file = path.join(os.tmpdir(), `sql180-cli-${process.pid}.json`);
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
