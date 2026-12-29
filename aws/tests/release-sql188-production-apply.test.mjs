/**
 * Production tool for SQL 188 (scripts/deployment-guard/sql188-loss-draft-add-document-production-apply.mjs on
 * lib/release-sql-production-apply.mjs and lib/release-sql-production-cli.mjs). Add a document to a loss draft (owner
 * 2026-12-08): the new SECURITY DEFINER public.aws_add_loss_draft_document(uuid, text, text) (EXECUTE checksops and the
 * owner) lets a member of the loss draft's check tenant, or a mortgage agent on an open or assigned request for the check,
 * add one document with one loss_draft_audit_log row. No table changes. release-sql90-97-production-apply.test.mjs runs
 * every release key (SQL 188 included) through the shared refusals; this file covers SQL 188's own:
 *
 *   - the pin has the release pin shape; it was execute-authorized (owner-approved pin change of 2026-12-08, #2279), is
 *     applied (2026-12-08, "Run the SQL 188 production apply") and retired (execute false, the apply run recorded in applied), with the
 *     recorded production pre-state (read-only inspect SSM 17e22f62; the function absent, the same as staging's) and
 *     the staging apply (run 48148194716) as its acceptance; it is in step with the staging pin, the one-shot, the
 *     bypass inventory and the test lists;
 *   - no predecessor, supersedes nothing; one function, no column, constraint or altered relation; no overlay plan
 *     entry; the runbook, one-shot doc and README name it;
 *   - the pending (pre-authorization) pin refuses before connecting; the committed (retired) pin refuses before
 *     connecting, and an execute-authorized copy of it allows only the manifest bound to its recorded pre-state; an approved, accepted copy evaluates for the manifest built from it,
 *     and refuses with execute false, another live hash, another staging reference or a wrong phrase; the CLI spends no
 *     receipt.
 * The behavior on PostgreSQL 16 is aws/tests/sql188-loss-draft-add-document-pg.test.mjs; the executor path is
 * aws/tests/release-sql188-executor.test.mjs.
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
import { main } from '../../scripts/deployment-guard/sql188-loss-draft-add-document-production-apply.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '../..');
const KEY = 'sql188';
const SQL188_FILE = 'aws/workflows/sql/188_loss_draft_add_document.sql';
const FUNCTION = 'public.aws_add_loss_draft_document(uuid, text, text)';
/** The expected pre-state: the function absent. */
const DERIVED_PRE = releaseStateHash(KEY, {});
const COMMITTED = loadReleaseProductionPin(KEY, ROOT);
const SQL96_PIN = loadReleaseProductionPin('sql96', ROOT);
const STAGING_REF = 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/0000000000';
const PRE = 'e'.repeat(64);
// SQL 188's recorded production pre-state (read-only inspect of 2026-12-08, SSM 17e22f62, main dfc22d67): the function
// absent; the derived absent state, the same one staging read before its apply.
const PRODUCTION_PRE = 'd1fb85338d014922ffcc8ea1def988f96bb704521ac5f6ac85138a17c5e37990';
// The guarded staging apply (from the same pre-state).
const STAGING_ACCEPTANCE_REF = 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/48148194716';
// The owner's words for SQL 188, quoted in the authorization.
const OWNER_WORDS = Object.freeze(['"Start PR 1"', '"Yes start the tooling PR"', '"Merge 2276"', '"Run the staging read-live when it finishes"',
  '"Merge 2278 when green"', '"Yes" to the staging apply of SQL 188 at dfc22d679', '"Yes" to the read-only production inspect for SQL 188']);
const readJson = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
const keyPaths = (o, p = '') => Object.entries(o).flatMap(([k, v]) => (v && typeof v === 'object' && !Array.isArray(v) ? keyPaths(v, `${p}${k}.`) : [`${p}${k}`]));
const neverConnect = async () => { throw new Error('should-not-connect'); };
const consumedPath = () => path.join(os.tmpdir(), `sql188-prod-consumed-${process.pid}-${Math.random().toString(16).slice(2)}.json`);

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
    build_timestamp: '2026-12-08T00:00:00.000Z',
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
  // Owner-approved pin change of 2026-12-08: the read-only production inspect (SSM 17e22f62, main dfc22d67) recorded as
  // the pre-state; the staging apply (run 48148194716, from the same pre-state) as the acceptance.
  // Then applied 2026-12-08 under the owner's own words for that run, and retired.
  assert.equal(pin.execute, false);
  assert.match(pin.authorization, /^Applied to production on 2026-12-08; execute is false again/);
  for (const words of [...OWNER_WORDS, '"Yes" to opening the production pin PR for SQL 188', '"Merge 2279 with CodeQL red once migration guards pass"', '"Run the SQL 188 production apply"']) assert.ok(pin.authorization.includes(words), words);
  assert.ok(pin.authorization.includes('(d1fb8533 -> 87194910)'));
  const applied = pin.applied;
  assert.deepEqual([applied.date, applied.result, applied.apply_ssm_command_id, applied.inspect_ssm_command_id, applied.one_shot_run_id, applied.one_use_id, applied.one_use_id_consumed, applied.owner_approval],
    ['2026-12-08', 'applied', '66baebb0-05dc-418e-876e-74933e274354', '35725ed0-fb2a-4177-8529-76c283121aa4', '7092b477-5a3b-463f-aaf2-e30de76da908', 'sql188-prod-87a8fd47-6832-4950-af65-d0a719ac831a', true, 'Run the SQL 188 production apply']);
  assert.equal(applied.workstream_id, 'prod-sql188-loss-draft-add-document-20261208');
  assert.equal(applied.source_commit, '1ae3f92d5c06878500cae399a01ee45528c1d1bb');
  assert.equal(applied.source_tarball.sha256, '30bfaa08b00b5b1ab9cb5569e86603f94c98807aaea4cfc8d109f37240167dcc');
  assert.match(applied.source_staged_by, /^sql53-temporary-transfer\.yml run 48157108173 /);
  assert.equal(applied.migration_source_sha256, pin.source_sha256);
  // The output was read whole (22783 characters, under SSM's 24000): manifest_sha256 is recorded.
  assert.equal(applied.manifest_sha256, '2c030893feb9e9e80d1a008234878ed870b1ae6e866ebcd5c01b43ae695040ec');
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
  assert.deepEqual(after.functions, [{ name: 'aws_add_loss_draft_document(uuid, text, text)', state: 'intended' }]);
  assert.deepEqual(after.function_acl, [{ name: 'aws_add_loss_draft_document(uuid, text, text)', acl: ['checksops EXECUTE', 'owner EXECUTE'] }]);
  assert.deepEqual([after.tables, after.columns, after.constraints, after.triggers, after.policies, after.table_privileges], [[], [], [], [], [], []]);
  assert.deepEqual(after.counts, { loss_draft_documents_unexpected_required_columns: 0 });
  assert.deepEqual(applied.receipt.release_sql_inspect, after);
  // The operator's note says what was observed and names the runs; the one-shot's own note is unchanged.
  assert.match(applied.one_shot_note, /^One production-sql-one-shot run verified the source, .* and ran the post-apply inspect\.$/);
  for (const text of ['66baebb0-05dc-418e-876e-74933e274354', '35725ed0-fb2a-4177-8529-76c283121aa4', 'transfer run 48157108173',
    '57e8be8282c461efc2176ac1a06670db0471fa779e1981bbfefaba7d50a63693', 'Production acceptance: not reported by the owner when this was recorded']) assert.ok(applied.operator_note.includes(text), text);
  for (const text of ['66baebb0-05dc-418e-876e-74933e274354', '7092b477-5a3b-463f-aaf2-e30de76da908', '35725ed0-fb2a-4177-8529-76c283121aa4']) {
    assert.ok(pin.production_evidence['2026-12-08 apply'].includes(text), text);
  }
  assert.equal(pin.expected_live_definition_sha256, PRODUCTION_PRE);
  assert.equal(PRODUCTION_PRE, DERIVED_PRE);
  // Staging's pre-state is production's: the function absent in both.
  assert.equal(pin.expected_live_definition_sha256, staging.expected_live_definition_sha256);
  assert.notEqual(pin.expected_live_definition_sha256, pin.intended_replacement_sha256);
  assert.equal(pin.production_inspect.status, 'recorded');
  assert.equal(pin.production_inspect.date, '2026-12-08');
  assert.equal(pin.production_inspect.live_definition_sha256, PRODUCTION_PRE);
  assert.equal(pin.production_inspect.ssm_command_id, '17e22f62-f0e0-4aaa-9154-b37eb206c80d');
  assert.equal(pin.production_inspect.source_commit, 'dfc22d679a30b962c2e3d91cb98dfc14830f849e');
  assert.equal(pin.production_inspect.read_only, true);
  assert.equal(pin.production_inspect.connected_as, 'checksops_admin');
  assert.equal(pin.production_inspect.apply_preconditions_met, false);
  assert.deepEqual(pin.production_inspect.precondition_failures, []);
  for (const text of ['2b3644b176ca0abc59b0b9eea7e28530ec6efbf051a664f1a6fec3e79b541d87', 'run 48150913272',
    'already_applied false, missing_dependencies [], prerequisites_missing [], predecessors {}, successors_applied [], precondition_failures []',
    'ok true, read_only true, source_ok true, connected as checksops_admin, pin_execute false',
    'counts.loss_draft_documents_unexpected_required_columns 0', 'aws_add_loss_draft_document(uuid, text, text) absent', 'definer_writes ok for all 6',
    'prerequisites_missing', 'predecessors {}', 'loss_draft_documents_unexpected_required_columns 0', 'already_applied false', 'already_applied true', 'precondition_failures', DERIVED_PRE, COMMITTED.intended_replacement_sha256]) {
    assert.ok(pin.production_inspect.note.includes(text), text);
  }
  assert.match(pin.production_inspect.note, /If already_applied is true, prerequisites_missing is not \[\], the count is not 0 or precondition_failures is not \[\], stop/);
  assert.ok(pin.production_inspect.note.includes(' Earlier: Pending: no release-engine production inspect has been run for SQL 188 yet'));
  assert.deepEqual([pin.staging_acceptance.ok, pin.staging_acceptance.reference], [true, STAGING_ACCEPTANCE_REF]);
  assert.match(pin.staging_acceptance.basis, /^Guarded staging SQL executor apply of sql188-loss-draft-add-document, run 48148194716/);
  assert.match(pin.staging_acceptance.basis, /wave 80/);
  assert.match(pin.staging_acceptance.basis, /executor inspect run 48145814945/);
  assert.match(pin.staging_acceptance.basis, /read-live run 48147428498/);
  assert.ok(pin.staging_acceptance.basis.includes(`before ${staging.expected_live_definition_sha256}, after ${pin.intended_replacement_sha256} == intended`));
  assert.match(pin.staging_acceptance.basis, /Read-live run 48148962838 .* then reported already_applied true/);
  assert.match(pin.staging_acceptance.basis, /Staging's pre-state is production's/);
  assert.deepEqual(Object.keys(pin.staging_acceptance).sort(), ['basis', 'ok', 'reference']);
  assert.equal(pin.filename, SQL188_FILE);
  assert.equal(pin.source_sha256, staging.source_sha256);
  assert.equal(pin.staging_pin_commit, staging.commit);
  assert.equal(pin.intended_replacement_sha256, staging.intended_replacement_sha256);
  assert.equal(pin.intended_post_state.fingerprint, pin.intended_replacement_sha256);
  assert.equal(pin.intended_replacement_sha256, releaseIntendedHash(KEY, fs.readFileSync(path.join(ROOT, SQL188_FILE), 'utf8')));
  assert.deepEqual(pin.function_identities, [FUNCTION]);
  assert.deepEqual(pin.function_identities, [...staging.function_identities]);
  assert.deepEqual(pin.predecessors, []);
  assert.deepEqual(pin.predecessors, RELEASE_SQL_SPECS[KEY].predecessors);
  assert.equal(pin.authorization_phrase, 'ADD_LOSS_DRAFT_DOCUMENT');
  for (const k of ['admin_login', 'rds_identifier', 'rds_host', 'admin_secret_arn']) assert.equal(pin[k], SQL96_PIN[k], k);
  assert.equal(pin.tooling.status, 'built');
  assert.equal(pin.tooling.production_tool, RELEASE_PRODUCTION[KEY].cli);
  assert.equal(pin.tooling.production_tool, 'scripts/deployment-guard/sql188-loss-draft-add-document-production-apply.mjs');
  assert.equal(pin.tooling.staging_workflow_choice, RELEASE_SQL_SPECS[KEY].choice);
  assert.equal(pin.tooling.one_shot_migration, KEY);
  assert.equal(pin.tooling.runbook, 'ops/production-sql-188-apply.md');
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
  assert.equal(tool.allowed_key, 'sql188_production_apply_allowed');
  assert.equal(tool.runs_before, undefined);
  assert.equal(tool.inspect_requires, undefined);
  assert.doesNotMatch(JSON.stringify(tool), /[0-9a-f]{64}/);
  const rows = JSON.stringify(readJson('ops/deployment-guard/bypass-inventory.json'));
  assert.match(rows, /"path":"scripts\/deployment-guard\/sql188-loss-draft-add-document-production-apply\.mjs","classification":"GUARDED","capabilities":\["sql188-production-apply"\]/);
  assert.match(rows, /sql186, sql187, sql188, sql189, sql190, sql191, sql192, sql193, sql194, sql195, sql196, sql197, sql198, sql199, sql200, sql201, sql202, sql203, sql204, sql205, sql206, sql207, sql209, sql211\)/);
  const scripts = readJson('package.json').scripts;
  const workflow = fs.readFileSync(path.join(ROOT, '.github/workflows/deployment-guard.yml'), 'utf8');
  for (const name of ['aws/tests/release-sql188-executor.test.mjs', 'aws/tests/release-sql188-production-apply.test.mjs', 'aws/tests/sql188-loss-draft-add-document-pg.test.mjs']) {
    assert.ok(scripts['test:deployment-guard'].includes(name), name);
    assert.ok(workflow.includes(name), name);
  }
});

test('order: no predecessor, supersedes nothing; one function, no column, constraint or altered relation; no overlay plan entry; the runbook, one-shot doc and README name it', () => {
  const spec = RELEASE_SQL_SPECS[KEY];
  assert.deepEqual(spec.predecessors, []);
  for (const absent of ['supersedes', 'refuse_after', 'runs_before', 'production_only', 'production_noop', 'added_columns', 'constraints', 'altered_relations', 'tables', 'policies', 'indexes']) {
    assert.equal(spec[absent], undefined, absent);
  }
  assert.deepEqual(spec.functions.map((f) => [f.identity, f.acl, f.revokes]),
    [[FUNCTION, ['checksops EXECUTE', 'owner EXECUTE'], ['PUBLIC EXECUTE', 'anon EXECUTE', 'authenticated EXECUTE', 'service_role EXECUTE']]]);
  // definer_writes: the six relations the file's sql188_definer_cannot_reach check names.
  assert.deepEqual(spec.definer_writes, ['public.check_intake_items', 'public.loss_draft_audit_log', 'public.loss_draft_documents',
    'public.loss_draft_tracking', 'public.mortgage_handling_requests', 'public.user_roles']);
  // The file's own prerequisite list, every entry, and no more.
  const text = fs.readFileSync(path.join(ROOT, SQL188_FILE), 'utf8');
  for (const name of spec.prerequisites) {
    const bare = name.replace(/^(column|role) /, '').replace(/^public\./, '');
    const [tbl, col] = bare.split('.');
    assert.ok(name.startsWith('column ') ? text.includes(`('${tbl}', '${col}')`) : text.includes(`'${name}'`), name);
  }
  const fileColumns = [...text.matchAll(/\('(loss_draft_documents|loss_draft_tracking|loss_draft_audit_log|check_intake_items|user_roles|mortgage_handling_requests)', '([a-z_]+)'\)/g)]
    .map((m) => `column public.${m[1]}.${m[2]}`);
  assert.deepEqual(spec.prerequisites.filter((n) => n.startsWith('column ')).sort(), [...new Set(fileColumns)].sort());
  // The count is the file's sql188_unexpected_required_column refusal, read beforehand, with the same column list.
  assert.deepEqual(Object.keys(spec.counts), ['loss_draft_documents_unexpected_required_columns']);
  const countSql = spec.counts.loss_draft_documents_unexpected_required_columns.sql;
  assert.match(countSql, /a\.attnotnull AND NOT a\.atthasdef/);
  const filled = "a.attname NOT IN ('loss_draft_id', 'document_type', 'document_label', 'is_required', 'is_submitted')";
  assert.ok(countSql.includes(filled));
  assert.ok(text.includes(filled));
  // No other release migration names the new function.
  for (const key of Object.keys(RELEASE_SQL_SPECS).filter((k) => k !== KEY)) {
    assert.ok(!JSON.stringify(RELEASE_SQL_SPECS[key]).includes('aws_add_loss_draft_document'), key);
  }
  assert.match(COMMITTED.order_note, /^No predecessor\. Owner 2026-12-08: "I need to be able to add documents in the loss draft\./);
  for (const value of ['sql188_prerequisite_missing', 'sql188_definer_cannot_reach', 'sql188_unexpected_required_column',
    'definer_can_write_relations', 'loss_draft_documents_unexpected_required_columns', 'not_authorized', 'loss_draft_not_found',
    'invalid_document_type', 'invalid_document_label',
    'No API, Lambda or SPA change is part of this pin', DERIVED_PRE]) {
    assert.ok(COMMITTED.order_note.includes(value), value);
  }
  // Nothing in the overlay plan waits on SQL 188.
  const plan = readJson('ops/deployment-guard/production-api-overlay-plan.json');
  assert.equal(plan.sql_prerequisites?.[SQL188_FILE], undefined);
  assert.doesNotMatch(JSON.stringify(plan), /188_loss_draft_add_document/);
  const runbook = fs.readFileSync(path.join(ROOT, COMMITTED.tooling.runbook), 'utf8');
  for (const value of [COMMITTED.intended_replacement_sha256, COMMITTED.source_sha256, DERIVED_PRE, 'ADD_LOSS_DRAFT_DOCUMENT']) {
    assert.ok(runbook.includes(value), value);
  }
  assert.ok(runbook.includes("**Status:** applied in staging (wave 80, 2026-12-08, apply run 48148194716); staging acceptance: the staging apply under the owner's run approval (\"Yes\" to \"Run the staging apply of SQL 188 at main dfc22d679?\"); production pin execute-authorized on production's own pre-state (read-only inspect SSM `17e22f62-f0e0-4aaa-9154-b37eb206c80d`, 2026-12-08) by the owner-reviewed pin change; applied to production (2026-12-08); the production pin is retired (`execute: false`)."));
  assert.match(runbook, /\*\*Production apply \(2026-12-08\)\.\*\* /);
  assert.match(runbook, /\*\*Production inspect \(2026-12-08\)\.\*\* Read-only `--inspect`/);
  const oneShot = fs.readFileSync(path.join(ROOT, 'ops/production-sql-one-shot.md'), 'utf8');
  assert.match(oneShot, /\| `sql188` \|/);
  assert.match(oneShot, /`sql186`, `sql187`, `sql188`, `sql189`, `sql190`, `sql191`, `sql192`, `sql193`, `sql194`, `sql195`, `sql196`, `sql197`, `sql198`, `sql199`, `sql200`, `sql201`, `sql202`, `sql203`, `sql204`, `sql205`, `sql206`, `sql207`, `sql209`, `sql211`\) \|/);
  assert.match(fs.readFileSync(path.join(ROOT, 'ops/deployment-guard/README.md'), 'utf8'), /sql188-loss-draft-add-document-production-apply\.mjs --inspect/);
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
  assert.equal(committedOk.details.sql188_production_apply_allowed, true);
  assert.equal(committedOk.details.staging_acceptance, STAGING_ACCEPTANCE_REF);
  assert.equal((await evaluateReleaseProductionApply(KEY, { ...manifest(AUTHORIZED), live_definition_sha256: PRE, expected_live_definition_sha256: PRE }, { root: ROOT, pin: AUTHORIZED })).code, CODES.SQL_COLLISION);
  const onIntended = COMMITTED.intended_replacement_sha256;
  assert.equal((await evaluateReleaseProductionApply(KEY, { ...manifest(AUTHORIZED), live_definition_sha256: onIntended, expected_live_definition_sha256: onIntended }, { root: ROOT, pin: AUTHORIZED })).ok, false);

  const pin = approved();
  const allowed = await evaluateReleaseProductionApply(KEY, manifest(pin), { root: ROOT, pin });
  assert.equal(allowed.ok, true, JSON.stringify(allowed));
  assert.equal(allowed.details.sql188_production_apply_allowed, true);
  assert.equal((await precheckReleaseProductionApply(KEY, manifest(pin), { root: ROOT, pin, connect: neverConnect, consumedPath: consumedPath() })).ok, true);
  const otherLive = { ...manifest(pin), expected_live_definition_sha256: 'f'.repeat(64), live_definition_sha256: 'f'.repeat(64) };
  assert.equal((await evaluateReleaseProductionApply(KEY, otherLive, { root: ROOT, pin })).code, CODES.SQL_COLLISION);
  const otherStaging = { ...manifest(pin), staging_acceptance: { ok: true, reference: 'https://example.invalid/x' } };
  assert.equal((await evaluateReleaseProductionApply(KEY, otherStaging, { root: ROOT, pin })).code, CODES.PRODUCTION_APPROVAL_REQUIRED);
  // SQL 184's phrase does not authorize SQL 188.
  assert.equal((await precheckReleaseProductionApply(KEY, { ...manifest(pin), authorization_phrase: 'ADD_CASH_JOB_DELETE' }, { root: ROOT, pin, consumedPath: consumedPath() })).code, CODES.PRODUCTION_APPROVAL_REQUIRED);
  const off = approved({ execute: false });
  const ctx = { root: ROOT, pin: off, connect: neverConnect, consumedPath: consumedPath() };
  assert.equal((await precheckReleaseProductionApply(KEY, manifest(off), ctx)).code, CODES.GUARD_APPLY_FORBIDDEN);
  assert.equal((await executeReleaseProductionApply(KEY, manifest(off), ctx)).code, CODES.GUARD_APPLY_FORBIDDEN);
  // A tampered file hash is a reconciliation stop.
  assert.equal(readPinnedReleaseSql(KEY, ROOT, { ...COMMITTED, source_sha256: 'f'.repeat(64) }).code, CODES.SQL_COLLISION);

  // CLI: --apply with the committed pin, read from disk, and a manifest on another pre-state refuses without connecting
  // or spending a receipt; credential flags are refused.
  const file = path.join(os.tmpdir(), `sql188-cli-${process.pid}.json`);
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
