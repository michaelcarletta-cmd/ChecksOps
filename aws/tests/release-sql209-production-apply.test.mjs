/**
 * Production tool for SQL 209 (scripts/deployment-guard/sql209-partner-company-hooks-production-apply.mjs on
 * lib/release-sql-production-apply.mjs and lib/release-sql-production-cli.mjs). Owner 2026-12-22: "The company should
 * always see everything". release-sql90-97-production-apply.test.mjs runs every release key (SQL 209 included) through the
 * shared refusals; this file covers SQL 209's own:
 *
 *   - the pin has the release pin shape; it was execute-authorized (owner-approved pin change of 2026-12-27, #2761), is
 *     applied (2026-12-27, the owner's own words for that run) and retired (execute false, the apply run recorded), with the
 *     recorded production pre-state (read-only inspect SSM 564cba33; everything SQL 209 creates absent, the same as
 *     staging's) and the staging apply (run 51227498027) as its acceptance; it is in step with the staging pin, the
 *     one-shot, the bypass inventory and the test lists;
 *   - no predecessor; three tables, twelve functions and three triggers; no overlay plan entry; the runbook, one-shot doc
 *     and README name it;
 *   - the pending (pre-authorization) pin refuses before connecting; the committed (retired) pin refuses, and an execute-authorized
 *     copy of it allows only the manifest bound to its recorded pre-state; an approved, accepted copy evaluates for the manifest built from it,
 *     and refuses with execute false, another live hash, another staging reference or a wrong phrase; the CLI spends no
 *     receipt;
 *   - on PostgreSQL 16 through the production tool: the pre-state as derived, one apply on the intended fingerprint that
 *     writes no row and changes nothing else, then refused.
 * The behavior on PostgreSQL 16 is aws/tests/sql209-partner-company-hooks-pg.test.mjs; the executor path is
 * aws/tests/release-sql209-executor.test.mjs.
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
  inspectReleaseProduction,
  loadReleaseProductionPin,
  precheckReleaseProductionApply,
  readPinnedReleaseSql,
} from '../../scripts/deployment-guard/lib/release-sql-production-apply.mjs';
import { SQL209_SCHEMA } from './helpers/sql209-partner-company-hooks-schema.mjs';
import { pgSkipReason, releaseFixture } from './helpers/release-sql-pg.mjs';
import { main } from '../../scripts/deployment-guard/sql209-partner-company-hooks-production-apply.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '../..');
const KEY = 'sql209';
const SQL209_FILE = 'aws/workflows/sql/209_partner_company_hooks.sql';
const TABLES = ['public.partner_api_company_scopes', 'public.partner_api_hooks', 'public.partner_api_hook_deliveries'];
const TRIGGERS = ['aws_partner_api_company_check_added', 'aws_partner_api_company_check_change', 'aws_partner_api_event_hooks'];
const sha = (text) => createHash('sha256').update(text).digest('hex');
/** The expected pre-state: everything SQL 209 creates absent. */
const DERIVED_PRE = releaseStateHash(KEY, {});
const COMMITTED = loadReleaseProductionPin(KEY, ROOT);
const SQL96_PIN = loadReleaseProductionPin('sql96', ROOT);
const STAGING_REF = 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/0000000000';
const PRE = 'e'.repeat(64);
// SQL 209's recorded production pre-state (read-only inspect of 2026-12-27, SSM 564cba33, main a60a152e): everything it
// creates absent; the derived pre-state, the same one staging read before its apply.
const PRODUCTION_PRE = '52d5e0a188230fb22ae10d64ea9ef9910054df87601193723fbd5be6d6e77a0d';
// The guarded staging apply (from the same pre-state).
const STAGING_ACCEPTANCE_REF = 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/51227498027';
// The owner's words for the inspect and this pin change, quoted in the authorization.
const OWNER_WORDS = '"Yes" to running the read-only check of the live database for SQL 209, and "Merge it" to merging #2760 and opening this pin change as a draft';
const readJson = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
const keyPaths = (o, p = '') => Object.entries(o).flatMap(([k, v]) => (v && typeof v === 'object' && !Array.isArray(v) ? keyPaths(v, `${p}${k}.`) : [`${p}${k}`]));
const neverConnect = async () => { throw new Error('should-not-connect'); };
const consumedPath = () => path.join(os.tmpdir(), `sql209-prod-consumed-${process.pid}-${Math.random().toString(16).slice(2)}.json`);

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
    build_timestamp: '2026-12-22T00:00:00.000Z',
  };
}
// The owner's whole message for the apply run, passed verbatim as its approval statement.
const APPLY_WORDS = 'Yes and what else can we build for Zapier';
/** An approved, accepted copy of the committed pin with a recorded pre-state (test only). */
const approved = (extra = {}) => Object.freeze({
  ...COMMITTED,
  authorization: 'Owner approved test fixture',
  execute: true,
  expected_live_definition_sha256: PRE,
  staging_acceptance: { ok: true, reference: STAGING_REF, basis: 'test fixture' },
  ...extra,
});

test('pin: the release pin shape, applied and retired (owner approved 2026-12-27 on the staging apply; applied 2026-12-27), in step with the staging pin, the one-shot, the inventory and the test lists', () => {
  const pin = COMMITTED;
  const staging = STAGING[KEY];
  const shape = new Set(keyPaths(SQL96_PIN).filter((k) => !/^(applied|production_evidence)(\.|$)/.test(k)));
  assert.deepEqual([...shape].filter((k) => !keyPaths(pin).includes(k)), [], 'lacks the engine pin shape');
  // The record-and-retire change adds applied and production_evidence on top of the engine pin shape.
  assert.deepEqual(keyPaths(pin).filter((k) => !shape.has(k) && !/^(applied|production_evidence)(\.|$)/.test(k)), []);
  assert.equal(pin.id, RELEASE_SQL_SPECS[KEY].production_pin_rel.split('/').pop().replace(/\.json$/, ''));
  assert.equal(pin.migration, KEY);
  assert.equal(pin.execute, false);
  assert.match(pin.authorization, /^Applied to production on 2026-12-27; execute is false again/);
  for (const words of [OWNER_WORDS, 'merged as #2761 (main 3474b66a)', `the owner's message "${APPLY_WORDS}"`, 'That approval covered that run only', '(52d5e0a1 -> 26286cba)']) assert.ok(pin.authorization.includes(words), words);
  const applied = pin.applied;
  assert.deepEqual([applied.date, applied.result, applied.inspect_ssm_command_id, applied.apply_ssm_command_id, applied.one_shot_run_id, applied.one_use_id, applied.one_use_id_consumed, applied.owner_approval],
    ['2026-12-27', 'applied', '1f8887e0-63bd-4b69-bd05-fcc9b9f2df97', '59fe192c-3335-405e-bfaf-9c0c667e60d6', '7a3a465e-86c4-44a0-9e2f-9c4d5c9186b0', 'sql209-prod-77718928-1cfc-4430-9dda-c0800d26dcfa', true, APPLY_WORDS]);
  assert.deepEqual([applied.workstream_id, applied.operator, applied.runner, applied.source_commit], ['prod-sql209-partner-company-hooks-20261227', 'michaelcarletta-cmd', 'i-0c35557c4e5385406', '3474b66a1c48024bfdbe290ffaa1c0c870537317']);
  assert.equal(applied.source_tarball.sha256, '83f4405c6cc2dbbc61ff3e5e77280d8554810ed86c48bf6601c8cc85c92deac1');
  assert.match(applied.source_staged_by, /^sql53-temporary-transfer\.yml run 52151313900 /);
  assert.equal(applied.migration_source_sha256, pin.source_sha256);
  assert.equal(applied.manifest_sha256, 'fbe12f04233f06745c08dfb5779a768f79643ed2b9956ee9ee166a3413ca4563');
  // The end of the output was cut by SSM's limit: not observed is null, never true.
  assert.equal(applied.manifest_deleted, null);
  assert.deepEqual(applied.steps, ['pin', 'source', 'inspect', 'contracts', 'manifest', 'source-recheck-before-preflight', 'preflight', 'evaluate', 'source-recheck-before-apply', 'apply', 'post-apply-inspect']);
  assert.deepEqual(Object.keys(applied.contract_results), ['claim-ledger', 'tenant-isolation', 'financial-write-protections']);
  for (const c of Object.values(applied.contract_results)) assert.equal(c.ok, true);
  const { pre_apply_inspect: pre, post_apply_inspect: post, receipt } = applied;
  assert.deepEqual([pre.live_definition_sha256, pre.live_matches_expected, pre.already_applied, pre.precondition_failures], [PRODUCTION_PRE, true, false, []]);
  assert.deepEqual([receipt.before_hash, receipt.after_hash, receipt.result, receipt.sql_file, receipt.staging_acceptance],
    [PRODUCTION_PRE, pin.intended_replacement_sha256, 'applied', pin.filename, pin.staging_acceptance.reference]);
  assert.deepEqual([post.already_applied, post.live_definition_sha256, post.precondition_failures], [true, pin.intended_replacement_sha256, []]);
  const after = post.release_sql_inspect;
  assert.deepEqual([after.functions.length, after.tables.length, after.triggers.length], [12, 3, 3]);
  for (const item of [...after.functions, ...after.tables, ...after.triggers]) assert.equal(item.state, 'intended', item.name);
  for (const table of after.tables) assert.deepEqual([table.rls, table.policy_count], [true, 0], table.name);
  assert.deepEqual(receipt.release_sql_inspect, after);
  for (const text of ['24,000-character limit cut it inside applied.receipt', 'not_observed_by_this_run', '52152566815', 'Production acceptance: not reported by the owner when this was recorded']) assert.ok(applied.operator_note.includes(text), text);
  // details.applied as assembled (without the operator's additions) has the recorded hash.
  const own = Object.fromEntries(Object.entries(applied).filter(([k]) => !['source_staged_by', 'migration_source_sha256', 'migration_source_sha256_note', 'inspect_ssm_command_id', 'apply_ssm_command_id', 'manifest_sha256', 'manifest_deleted', 'steps', 'operator_note'].includes(k)));
  assert.ok(applied.operator_note.includes(sha(JSON.stringify(own))));
  for (const text of ['1f8887e0-63bd-4b69-bd05-fcc9b9f2df97', '59fe192c-3335-405e-bfaf-9c0c667e60d6', '7a3a465e-86c4-44a0-9e2f-9c4d5c9186b0']) assert.ok(pin.production_evidence['2026-12-27 apply'].includes(text), text);
  assert.equal(pin.expected_live_definition_sha256, PRODUCTION_PRE);
  assert.equal(PRODUCTION_PRE, DERIVED_PRE);
  assert.equal(pin.expected_live_definition_sha256, staging.expected_live_definition_sha256);
  assert.notEqual(pin.expected_live_definition_sha256, pin.intended_replacement_sha256);
  assert.equal(pin.production_inspect.status, 'recorded');
  assert.equal(pin.production_inspect.date, '2026-12-27');
  assert.equal(pin.production_inspect.live_definition_sha256, PRODUCTION_PRE);
  assert.equal(pin.production_inspect.ssm_command_id, '564cba33-d1ce-4b46-997e-6521c40fc0cd');
  assert.equal(pin.production_inspect.source_commit, 'a60a152e16668850c09a1b2b1f3ac71587d92c3c');
  assert.equal(pin.production_inspect.read_only, true);
  assert.equal(pin.production_inspect.connected_as, 'checksops_admin');
  assert.equal(pin.production_inspect.apply_preconditions_met, false);
  assert.deepEqual(pin.production_inspect.precondition_failures, []);
  for (const text of ['896d3f0aeb4356d73fee78d9ad1222a539c50e6fa85ee7bfcb093fda24a07dde', 'transfer run 52145703586',
    'already_applied false, missing_dependencies [], prerequisites_missing [], predecessors {}, predecessors_applied true, successors_applied [], precondition_failures []',
    'ok true, read_only true, source_ok true, connected as checksops_admin',
    'definer_writes ok for check_intake_items, partner_api_connections, partner_api_check_links and partner_api_events',
    'prerequisites_missing []', 'predecessors {} (none)', 'the three tables, the twelve functions and the three triggers absent', 'already_applied false', 'precondition_failures',
    DERIVED_PRE]) {
    assert.ok(pin.production_inspect.note.includes(text), text);
  }
  assert.match(pin.production_inspect.note, /If already_applied is true, prerequisites_missing is not \[\] or precondition_failures is not \[\], stop/);
  assert.ok(pin.production_inspect.note.includes(' Earlier: Pending: no release-engine production inspect has been run for SQL 209 yet'));
  assert.deepEqual([pin.staging_acceptance.ok, pin.staging_acceptance.reference], [true, STAGING_ACCEPTANCE_REF]);
  assert.match(pin.staging_acceptance.basis, /^Guarded staging SQL executor apply of sql209-partner-company-hooks, run 51227498027/);
  for (const text of ['wave 99', 'staging pin PR #2739', 'deployed by run 51225948472', 'read-live run 51220428220', `result applied, before ${PRODUCTION_PRE}, after ${pin.intended_replacement_sha256} == intended`,
    'Read-live run 51228249631 (2026-12-23) then reported already_applied true', "Staging's catalog pre-state is production's"]) {
    assert.ok(pin.staging_acceptance.basis.includes(text), text);
  }
  assert.deepEqual(Object.keys(pin.staging_acceptance).sort(), ['basis', 'ok', 'reference']);
  assert.equal(pin.filename, SQL209_FILE);
  assert.equal(pin.source_sha256, staging.source_sha256);
  assert.equal(pin.source_sha256, sha(fs.readFileSync(path.join(ROOT, SQL209_FILE))));
  assert.equal(pin.staging_pin_commit, staging.commit);
  assert.equal(pin.intended_replacement_sha256, staging.intended_replacement_sha256);
  assert.equal(pin.intended_post_state.fingerprint, pin.intended_replacement_sha256);
  assert.ok(pin.intended_post_state.note.includes(pin.intended_replacement_sha256));
  assert.equal(pin.intended_replacement_sha256, releaseIntendedHash(KEY, fs.readFileSync(path.join(ROOT, SQL209_FILE), 'utf8')));
  assert.equal(pin.function_identities.length, 12);
  assert.deepEqual(pin.function_identities, [...staging.function_identities]);
  assert.deepEqual(pin.predecessors, []);
  assert.deepEqual(pin.predecessors, RELEASE_SQL_SPECS[KEY].predecessors);
  assert.equal(pin.authorization_phrase, 'ADD_PARTNER_COMPANY_HOOKS');
  for (const k of ['admin_login', 'rds_identifier', 'rds_host', 'admin_secret_arn']) assert.equal(pin[k], SQL96_PIN[k], k);
  assert.equal(pin.tooling.status, 'built');
  assert.equal(pin.tooling.production_tool, RELEASE_PRODUCTION[KEY].cli);
  assert.equal(pin.tooling.production_tool, 'scripts/deployment-guard/sql209-partner-company-hooks-production-apply.mjs');
  assert.equal(pin.tooling.staging_workflow_choice, RELEASE_SQL_SPECS[KEY].choice);
  assert.equal(pin.tooling.one_shot_migration, KEY);
  assert.equal(pin.tooling.runbook, 'ops/production-sql-209-apply.md');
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
  assert.equal(tool.allowed_key, 'sql209_production_apply_allowed');
  assert.equal(tool.runs_before, undefined);
  assert.equal(tool.inspect_requires, undefined);
  assert.doesNotMatch(JSON.stringify(tool), /[0-9a-f]{64}/);
  const rows = JSON.stringify(readJson('ops/deployment-guard/bypass-inventory.json'));
  assert.match(rows, /"path":"scripts\/deployment-guard\/sql209-partner-company-hooks-production-apply\.mjs","classification":"GUARDED","capabilities":\["sql209-production-apply"\]/);
  assert.match(rows, /sql206, sql207, sql209, sql211\)/);
  const scripts = readJson('package.json').scripts;
  const workflow = fs.readFileSync(path.join(ROOT, '.github/workflows/deployment-guard.yml'), 'utf8');
  for (const name of ['aws/tests/release-sql209-executor.test.mjs', 'aws/tests/release-sql209-production-apply.test.mjs', 'aws/tests/sql209-partner-company-hooks-pg.test.mjs']) {
    assert.ok(scripts['test:deployment-guard'].includes(name), name);
    assert.ok(workflow.includes(name), name);
  }
});

test('order: no predecessor; three tables, twelve functions and three triggers, nothing replaced; no overlay plan entry; the runbook, one-shot doc and README name it', () => {
  const spec = RELEASE_SQL_SPECS[KEY];
  assert.deepEqual(spec.predecessors, []);
  for (const absent of ['supersedes', 'refuse_after', 'runs_before', 'production_only', 'production_noop', 'indexes', 'render', 'counts',
    'extra_preconditions', 'policies', 'added_columns', 'constraints', 'dropped_functions']) {
    assert.equal(spec[absent], undefined, absent);
  }
  assert.deepEqual(spec.functions.map((f) => f.identity), COMMITTED.function_identities);
  assert.deepEqual(spec.tables.map((tb) => tb.name), TABLES);
  assert.deepEqual(spec.triggers.map((tr) => tr.name), TRIGGERS);
  assert.match(COMMITTED.order_note, /^No predecessor\. SQL 209 creates three tables, twelve functions and three triggers and replaces nothing \(owner 2026-12-22, /);
  for (const value of ['"The company should always see everything"', 'sql209_prerequisite_missing', 'sql209_unexpected_table', 'company_scope_required', 'added_constraints',
    'no reason to re-apply SQL 187', 'No API, Lambda or SPA change is part of this pin', DERIVED_PRE]) {
    assert.ok(COMMITTED.order_note.includes(value), value);
  }
  // Nothing in the overlay plan waits on SQL 209 yet.
  const plan = readJson('ops/deployment-guard/production-api-overlay-plan.json');
  assert.equal(plan.sql_prerequisites?.[SQL209_FILE], undefined);
  assert.doesNotMatch(JSON.stringify(plan), /209_partner_company_hooks/);
  const runbook = fs.readFileSync(path.join(ROOT, COMMITTED.tooling.runbook), 'utf8');
  for (const value of [COMMITTED.intended_replacement_sha256, COMMITTED.source_sha256, DERIVED_PRE, 'ADD_PARTNER_COMPANY_HOOKS',
    'executor package refresh through the guarded staging executor\n   `deploy` mode']) {
    assert.ok(runbook.includes(value), value);
  }
  assert.ok(runbook.includes("**Status:** applied in staging (wave 99, 2026-12-23, apply run 51227498027); staging acceptance: the staging apply under the owner's run approval; production pin execute-authorized on production's own pre-state (read-only inspect SSM `564cba33-d1ce-4b46-997e-6521c40fc0cd`, 2026-12-27) by the owner-approved pin change; applied to production (2026-12-27); the production pin is retired (`execute: false`)."));
  assert.match(runbook, /\*\*Production apply \(2026-12-27\)\.\*\* /);
  assert.match(runbook, /\*\*Production inspect \(2026-12-27\)\.\*\* Read-only `--inspect`/);
  const oneShot = fs.readFileSync(path.join(ROOT, 'ops/production-sql-one-shot.md'), 'utf8');
  assert.match(oneShot, /\| `sql209` \|/);
  assert.match(oneShot, /`sql206`, `sql207`, `sql209`, `sql211`\) \|/);
  assert.match(fs.readFileSync(path.join(ROOT, 'ops/deployment-guard/README.md'), 'utf8'), /sql209-partner-company-hooks-production-apply\.mjs --inspect/);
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
  const AUTHORIZED = Object.freeze({ ...COMMITTED, execute: true, authorization: 'Owner approved 2026-12-27 (test copy of the execute-authorized pin before its record-and-retire change)' });
  assert.equal((await executeReleaseProductionApply(KEY, manifest(COMMITTED), { root: ROOT, connect: neverConnect, consumedPath: consumedPath() })).ok, false);
  const committedOk = await evaluateReleaseProductionApply(KEY, manifest(AUTHORIZED), { root: ROOT, pin: AUTHORIZED });
  assert.equal(committedOk.ok, true, JSON.stringify(committedOk));
  assert.equal(committedOk.details.sql209_production_apply_allowed, true);
  assert.equal(committedOk.details.staging_acceptance, STAGING_ACCEPTANCE_REF);
  assert.equal((await evaluateReleaseProductionApply(KEY, { ...manifest(AUTHORIZED), live_definition_sha256: PRE, expected_live_definition_sha256: PRE }, { root: ROOT, pin: AUTHORIZED })).code, CODES.SQL_COLLISION);
  const onIntended = COMMITTED.intended_replacement_sha256;
  assert.equal((await evaluateReleaseProductionApply(KEY, { ...manifest(AUTHORIZED), live_definition_sha256: onIntended, expected_live_definition_sha256: onIntended }, { root: ROOT, pin: AUTHORIZED })).ok, false);

  const pin = approved();
  const allowed = await evaluateReleaseProductionApply(KEY, manifest(pin), { root: ROOT, pin });
  assert.equal(allowed.ok, true, JSON.stringify(allowed));
  assert.equal(allowed.details.sql209_production_apply_allowed, true);
  assert.equal((await precheckReleaseProductionApply(KEY, manifest(pin), { root: ROOT, pin, connect: neverConnect, consumedPath: consumedPath() })).ok, true);
  const otherLive = { ...manifest(pin), expected_live_definition_sha256: 'f'.repeat(64), live_definition_sha256: 'f'.repeat(64) };
  assert.equal((await evaluateReleaseProductionApply(KEY, otherLive, { root: ROOT, pin })).code, CODES.SQL_COLLISION);
  const otherStaging = { ...manifest(pin), staging_acceptance: { ok: true, reference: 'https://example.invalid/x' } };
  assert.equal((await evaluateReleaseProductionApply(KEY, otherStaging, { root: ROOT, pin })).code, CODES.PRODUCTION_APPROVAL_REQUIRED);
  // Another migration's phrase does not authorize SQL 209.
  assert.equal((await precheckReleaseProductionApply(KEY, { ...manifest(pin), authorization_phrase: 'APPLY_CHECK_AUTO_PAYOUTS' }, { root: ROOT, pin, consumedPath: consumedPath() })).code, CODES.PRODUCTION_APPROVAL_REQUIRED);
  const off = approved({ execute: false });
  const ctx = { root: ROOT, pin: off, connect: neverConnect, consumedPath: consumedPath() };
  assert.equal((await precheckReleaseProductionApply(KEY, manifest(off), ctx)).code, CODES.GUARD_APPLY_FORBIDDEN);
  assert.equal((await executeReleaseProductionApply(KEY, manifest(off), ctx)).code, CODES.GUARD_APPLY_FORBIDDEN);
  // A tampered file hash is a reconciliation stop.
  assert.equal(readPinnedReleaseSql(KEY, ROOT, { ...COMMITTED, source_sha256: 'f'.repeat(64) }).code, CODES.SQL_COLLISION);

  // CLI: --apply with the committed pin, read from disk, and a manifest on another pre-state refuses without connecting
  // or spending a receipt; credential flags are refused.
  const file = path.join(os.tmpdir(), `sql209-cli-${process.pid}.json`);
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

test('PostgreSQL 16: SQL 209 through its production tool: the pre-state as derived, the pending pin refused, one apply on the intended fingerprint that writes no row, then already in place', { timeout: 600000 }, async (t) => {
  const reason = pgSkipReason();
  if (reason) {
    t.skip(reason);
    return;
  }
  let pg;
  try {
    pg = (await import('pg')).default;
  } catch {
    t.skip('pg module is not installed');
    return;
  }
  const fx = await releaseFixture(pg, 'pg-sql209-prod-', 46130, { extra: [...SQL209_SCHEMA] });
  const { admin, connectAs } = fx;
  try {
    const connect = () => connectAs('checksops_admin');
    const inspect = async () => (await inspectReleaseProduction(KEY, { connect, pin: COMMITTED, root: ROOT })).details;
    const before = await inspect();
    assert.deepEqual(before.precondition_failures, [], JSON.stringify(before.release_sql_inspect));
    assert.deepEqual(before.release_sql_inspect.prerequisites_missing, []);
    assert.deepEqual(before.predecessors, {});
    assert.equal(before.already_applied, false);
    assert.equal(before.live_definition_sha256, DERIVED_PRE);
    const pending = { ...COMMITTED, authorization: 'pending', execute: false, staging_acceptance: { ok: false, reference: null, basis: 'Pending' }, expected_live_definition_sha256: DERIVED_PRE };
    assert.equal((await executeReleaseProductionApply(KEY, manifest(pending), { root: ROOT, pin: pending, connect, consumedPath: consumedPath() })).ok, false);
    assert.equal((await inspect()).live_definition_sha256, DERIVED_PRE);
    const pin = approved({ expected_live_definition_sha256: DERIVED_PRE });
    const applied = await executeReleaseProductionApply(KEY, manifest(pin), { root: ROOT, pin, connect, consumedPath: consumedPath() });
    assert.equal(applied.ok, true, JSON.stringify(applied));
    assert.equal(applied.details.receipt.before_hash, DERIVED_PRE);
    assert.equal(applied.details.receipt.after_hash, COMMITTED.intended_replacement_sha256);
    const after = await inspect();
    assert.equal(after.already_applied, true);
    assert.equal(after.live_definition_sha256, COMMITTED.intended_replacement_sha256);
    for (const table of [...TABLES, 'public.partner_api_events']) assert.equal((await admin.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0].n, 0, table);
    assert.equal((await executeReleaseProductionApply(KEY, manifest(pin), { root: ROOT, pin, connect, consumedPath: consumedPath() })).ok, false);
  } finally {
    await fx.close();
  }
});
