/**
 * Production tool for SQL 211 (scripts/deployment-guard/sql211-checkalt-reset-refused-attempt-production-apply.mjs on
 * lib/release-sql-production-apply.mjs and lib/release-sql-production-cli.mjs). Owner 2026-12-29: "The deposit still didn't go through",
 * "There is nothing in check alt portal", then "yes, write the unlock and open it for review" (put back the one Check Alt deposit attempt answered not-ok at 19:53 UTC).
 * release-sql90-97-production-apply.test.mjs runs every release key (SQL 211 included) through the shared refusals;
 * this file covers SQL 211's own:
 *
 *   - the pin has the release pin shape; it was execute-authorized (owner-approved pin change of 2026-12-29, #2781), is
 *     applied (2026-12-29, the owner's own words for that run) and retired (execute false, the apply run recorded), with the
 *     recorded production pre-state (read-only inspect SSM b37483b5; the function absent, the same as staging's;
 *     checkalt_refused_attempts_in_window 1) and the staging apply (run 52634978920, the zero-row path) as its acceptance;
 *     it is in step with the staging pin, the one-shot, the bypass inventory and the test lists;
 *   - no predecessor; one new owner-only SECURITY DEFINER function, called once by the file for one minute; the declared
 *     counts and the per-environment precondition checkalt_refused_attempt_in_window; no existing object changed; no
 *     overlay plan entry; the runbook, one-shot doc and README name it;
 *   - the pending (pre-authorization) pin refuses before connecting; the committed (retired) pin refuses, and an
 *     execute-authorized copy of it allows only the manifest bound to its recorded pre-state; an approved, accepted copy evaluates for the manifest built from it,
 *     and refuses with execute false, another live hash, another staging reference or a wrong phrase; the CLI spends no
 *     receipt.
 * The behavior on PostgreSQL 16 is aws/tests/sql211-checkalt-reset-refused-attempt-pg.test.mjs; the executor path is
 * aws/tests/release-sql211-executor.test.mjs.
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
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
import { main } from '../../scripts/deployment-guard/sql211-checkalt-reset-refused-attempt-production-apply.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '../..');
const KEY = 'sql211';
const SQL211_FILE = 'aws/workflows/sql/211_checkalt_reset_refused_attempt.sql';
const FN = 'public.aws_checkalt_reset_refused_attempt(timestamp with time zone, timestamp with time zone)';
/** The expected pre-state: the function absent. */
const ABSENT_PRE = releaseStateHash(KEY, {});
const COMMITTED = loadReleaseProductionPin(KEY, ROOT);
// SQL 211's recorded production pre-state (read-only inspect of 2026-12-29, SSM b37483b5, main 0df97ab1): the function
// absent; the derived pre-state, the same one staging read before its apply.
const PRODUCTION_PRE = '2fca4730055b2bbc58e89fa072018ef43736e72c50eb7516dc2acabe07848c7b';
// The guarded staging apply (from the same catalog pre-state).
const STAGING_ACCEPTANCE_REF = 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/52634978920';
// The owner's words for SQL 211, quoted in the authorization.
const OWNER_WORDS = Object.freeze(['"yes, merge 2780 and run the unlock on practice"', '"look at the live check once practice passes"',
  '"write the live permission slip if the live check passes"', '"merge the live permission slip once checks pass"']);
// The owner's whole message for the apply run, passed verbatim as its approval statement.
const APPLY_WORDS = "yes, run the real unlock once it's merged";
const sha = (text) => crypto.createHash('sha256').update(text).digest('hex');
const SQL96_PIN = loadReleaseProductionPin('sql96', ROOT);
const STAGING_REF = 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/0000000000';
const PRE = 'e'.repeat(64);
const readJson = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
const keyPaths = (o, p = '') => Object.entries(o).flatMap(([k, v]) => (v && typeof v === 'object' && !Array.isArray(v) ? keyPaths(v, `${p}${k}.`) : [`${p}${k}`]));
const neverConnect = async () => { throw new Error('should-not-connect'); };
const consumedPath = () => path.join(os.tmpdir(), `sql211-prod-consumed-${process.pid}-${Math.random().toString(16).slice(2)}.json`);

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
    build_timestamp: '2026-12-29T00:00:00.000Z',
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

test('pin: the release pin shape, applied and retired (owner approved 2026-12-29 on the staging apply; applied 2026-12-29), in step with the staging pin, the one-shot, the inventory and the test lists', () => {
  const pin = COMMITTED;
  const staging = STAGING[KEY];
  const shape = new Set(keyPaths(SQL96_PIN).filter((k) => !/^(applied|production_evidence)(\.|$)/.test(k)));
  assert.deepEqual([...shape].filter((k) => !keyPaths(pin).includes(k)), [], 'lacks the engine pin shape');
  // The record-and-retire change adds applied and production_evidence on top of the engine pin shape.
  assert.deepEqual(keyPaths(pin).filter((k) => !shape.has(k) && !/^(applied|production_evidence)(\.|$)/.test(k)), []);
  assert.equal(pin.id, RELEASE_SQL_SPECS[KEY].production_pin_rel.split('/').pop().replace(/\.json$/, ''));
  assert.equal(pin.migration, KEY);
  // Owner-approved pin change of 2026-12-29: the read-only production inspect (SSM b37483b5, main 0df97ab1) recorded as
  // the pre-state; the staging apply (run 52634978920, from the same catalog pre-state) as the acceptance.
  // Then applied 2026-12-29 under the owner's own words for that run, and retired.
  assert.equal(pin.execute, false);
  assert.match(pin.authorization, /^Applied to production on 2026-12-29; execute is false again/);
  for (const words of [...OWNER_WORDS, 'merged as #2781 (main a10782ae)', `the owner's message "${APPLY_WORDS}"`, 'That approval covered that run only', '(2fca4730 -> 3191cd90)']) assert.ok(pin.authorization.includes(words), words);
  const applied = pin.applied;
  assert.deepEqual([applied.date, applied.result, applied.inspect_ssm_command_id, applied.apply_ssm_command_id, applied.one_shot_run_id, applied.one_use_id, applied.one_use_id_consumed, applied.owner_approval],
    ['2026-12-29', 'applied', 'fb9bf5b4-199e-438c-8b7c-ffa0e47ddf4a', '7b53f4e3-2024-400a-bc0d-e95c36f25319', '0d21a76c-2509-4eb8-9bb8-17f5a9f31259', 'sql211-prod-251fcffc-0a8e-4f20-a108-92f212786657', true, APPLY_WORDS]);
  assert.deepEqual([applied.workstream_id, applied.operator, applied.runner, applied.source_commit], ['prod-sql211-checkalt-reset-refused-attempt-20261229', 'michaelcarletta-cmd', 'i-0c35557c4e5385406', 'a10782ae12d69fef55357efc427b796a75d7f54a']);
  assert.equal(applied.source_tarball.sha256, 'a433637b3b6df12fc5489772896d28f6942370696cbc0d0de122d379ebd88f32');
  assert.match(applied.source_staged_by, /^sql53-temporary-transfer\.yml run 52639062064 /);
  assert.equal(applied.migration_source_sha256, pin.source_sha256);
  assert.equal(applied.manifest_sha256, '01c1989a7d77850693795ebd754a569beaaa1a58b5bddc522d727f9f82821133');
  assert.equal(applied.manifest_deleted, true);
  assert.deepEqual(applied.steps, ['pin', 'source', 'inspect', 'contracts', 'manifest', 'source-recheck-before-preflight', 'preflight', 'evaluate', 'source-recheck-before-apply', 'apply', 'post-apply-inspect']);
  assert.deepEqual(Object.keys(applied.contract_results), ['claim-ledger', 'tenant-isolation', 'financial-write-protections']);
  for (const c of Object.values(applied.contract_results)) assert.equal(c.ok, true);
  const { pre_apply_inspect: pre, post_apply_inspect: post, receipt } = applied;
  assert.deepEqual([pre.live_definition_sha256, pre.live_matches_expected, pre.already_applied, pre.precondition_failures], [PRODUCTION_PRE, true, false, []]);
  assert.deepEqual(pre.counts, { checkalt_refused_attempts_in_window: 1, checkalt_refused_reset_attempts_in_window: 0 });
  assert.deepEqual([receipt.before_hash, receipt.after_hash, receipt.result, receipt.sql_file, receipt.staging_acceptance],
    [PRODUCTION_PRE, pin.intended_replacement_sha256, 'applied', pin.filename, pin.staging_acceptance.reference]);
  // After the reset no refused attempt is left, so the precondition that requires exactly one no longer holds: expected.
  assert.deepEqual([post.already_applied, post.live_definition_sha256, post.precondition_failures], [true, pin.intended_replacement_sha256, ['checkalt_refused_attempt_in_window']]);
  assert.deepEqual(post.counts, { checkalt_refused_attempts_in_window: 0, checkalt_refused_reset_attempts_in_window: 1 });
  assert.deepEqual(post.release_sql_inspect.functions.map((f) => f.state), ['intended']);
  assert.deepEqual(post.release_sql_inspect.function_acl.map((f) => f.acl), [['owner EXECUTE']]);
  assert.deepEqual(receipt.release_sql_inspect, post.release_sql_inspect);
  for (const text of ['expected consequence of the reset, not a failure', '"Looks like the deposit went thru"', 'Not verified by this record']) assert.ok(applied.operator_note.includes(text), text);
  // details.applied as the run printed it (without the operator's additions) has the recorded hash.
  const own = Object.fromEntries(Object.entries(applied).filter(([k]) => !['source_staged_by', 'migration_source_sha256', 'migration_source_sha256_note', 'inspect_ssm_command_id', 'apply_ssm_command_id', 'manifest_sha256', 'manifest_deleted', 'steps', 'operator_note'].includes(k)));
  assert.ok(applied.operator_note.includes(sha(JSON.stringify(own))));
  for (const text of [applied.inspect_ssm_command_id, applied.apply_ssm_command_id, applied.one_shot_run_id]) assert.ok(pin.production_evidence['2026-12-29 apply'].includes(text), text);
  assert.equal(pin.expected_live_definition_sha256, PRODUCTION_PRE);
  assert.equal(PRODUCTION_PRE, ABSENT_PRE);
  // Staging's catalog pre-state is production's: the function absent in both.
  assert.equal(pin.expected_live_definition_sha256, staging.expected_live_definition_sha256);
  assert.notEqual(pin.expected_live_definition_sha256, pin.intended_replacement_sha256);
  assert.equal(pin.production_inspect.status, 'recorded');
  assert.equal(pin.production_inspect.date, '2026-12-29');
  assert.equal(pin.production_inspect.live_definition_sha256, PRODUCTION_PRE);
  assert.equal(pin.production_inspect.ssm_command_id, 'b37483b5-6f40-447e-8321-466baaa2286c');
  assert.equal(pin.production_inspect.source_commit, '0df97ab13c539062e4a189b912686e3a7047dcd9');
  assert.equal(pin.production_inspect.read_only, true);
  assert.equal(pin.production_inspect.connected_as, 'checksops_admin');
  assert.equal(pin.production_inspect.apply_preconditions_met, false);
  assert.deepEqual(pin.production_inspect.precondition_failures, []);
  for (const text of ['924b764e69e52ef32ced3891a0b7f86886b2d8c2858244775b48fc3f31c6d720', 'transfer run 52636249923',
    'already_applied false, missing_dependencies [], prerequisites_missing [], predecessors {}, predecessors_applied true, successors_applied [], precondition_failures []',
    'ok true, read_only true, source_ok true, connected as checksops_admin',
    'definer_writes ok for checkalt_deposits and check_intake_items',
    'counts checkalt_refused_attempts_in_window 1 and checkalt_refused_reset_attempts_in_window 0',
    'prerequisites_missing', 'predecessors {} (none)', 'already_applied false', 'precondition_failures', 'definer_can_write_relations',
    'checkalt_refused_attempts_in_window 1', 'checkalt_refused_reset_attempts_in_window 0', ABSENT_PRE]) {
    assert.ok(pin.production_inspect.note.includes(text), text);
  }
  assert.match(pin.production_inspect.note, /If already_applied is true, prerequisites_missing is not \[\], checkalt_refused_attempts_in_window is not 1 or precondition_failures is not \[\], stop/);
  assert.ok(pin.production_inspect.note.includes(' Earlier: Pending: no release-engine production inspect has been run for SQL 211 yet'));
  assert.deepEqual([pin.staging_acceptance.ok, pin.staging_acceptance.reference], [true, STAGING_ACCEPTANCE_REF]);
  assert.match(pin.staging_acceptance.basis, /^Guarded staging SQL executor apply of sql211-checkalt-reset-refused-attempt, run 52634978920/);
  assert.match(pin.staging_acceptance.basis, /wave 100/);
  assert.match(pin.staging_acceptance.basis, /deployed by run 52633566609/);
  assert.match(pin.staging_acceptance.basis, /read-live run 52626573491/);
  assert.match(pin.staging_acceptance.basis, /read-live run 52634316320/);
  assert.ok(pin.staging_acceptance.basis.includes(`result applied, ok true, after ${pin.intended_replacement_sha256} == intended`));
  assert.match(pin.staging_acceptance.basis, /Read-live run 52635534377 .* then reported already_applied true/);
  assert.match(pin.staging_acceptance.basis, /zero-row path/);
  assert.match(pin.staging_acceptance.basis, /Staging's catalog pre-state is production's/);
  assert.deepEqual(Object.keys(pin.staging_acceptance).sort(), ['basis', 'ok', 'reference']);
  assert.equal(pin.filename, SQL211_FILE);
  assert.equal(pin.source_sha256, staging.source_sha256);
  assert.equal(pin.staging_pin_commit, staging.commit);
  assert.equal(pin.intended_replacement_sha256, staging.intended_replacement_sha256);
  assert.equal(pin.intended_post_state.fingerprint, pin.intended_replacement_sha256);
  assert.equal(pin.intended_replacement_sha256, releaseIntendedHash(KEY, fs.readFileSync(path.join(ROOT, SQL211_FILE), 'utf8')));
  assert.ok(pin.intended_post_state.note.includes(pin.intended_replacement_sha256));
  assert.deepEqual(pin.function_identities, [FN]);
  assert.deepEqual(pin.function_identities, [...staging.function_identities]);
  assert.deepEqual(pin.predecessors, []);
  assert.deepEqual(pin.predecessors, RELEASE_SQL_SPECS[KEY].predecessors);
  assert.equal(pin.authorization_phrase, 'RESET_CHECKALT_REFUSED_ATTEMPT');
  for (const k of ['admin_login', 'rds_identifier', 'rds_host', 'admin_secret_arn']) assert.equal(pin[k], SQL96_PIN[k], k);
  assert.equal(pin.tooling.status, 'built');
  assert.equal(pin.tooling.production_tool, RELEASE_PRODUCTION[KEY].cli);
  assert.equal(pin.tooling.production_tool, 'scripts/deployment-guard/sql211-checkalt-reset-refused-attempt-production-apply.mjs');
  assert.equal(pin.tooling.staging_workflow_choice, RELEASE_SQL_SPECS[KEY].choice);
  assert.equal(pin.tooling.one_shot_migration, KEY);
  assert.equal(pin.tooling.runbook, 'ops/production-sql-211-apply.md');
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
  assert.equal(tool.allowed_key, 'sql211_production_apply_allowed');
  assert.equal(tool.runs_before, undefined);
  assert.equal(tool.inspect_requires, undefined);
  assert.doesNotMatch(JSON.stringify(tool), /[0-9a-f]{64}/);
  const rows = JSON.stringify(readJson('ops/deployment-guard/bypass-inventory.json'));
  assert.match(rows, /"path":"scripts\/deployment-guard\/sql211-checkalt-reset-refused-attempt-production-apply\.mjs","classification":"GUARDED","capabilities":\["sql211-production-apply"\]/);
  assert.match(rows, /sql207, sql209, sql211\)/);
  const scripts = readJson('package.json').scripts;
  const workflow = fs.readFileSync(path.join(ROOT, '.github/workflows/deployment-guard.yml'), 'utf8');
  for (const name of ['aws/tests/release-sql211-executor.test.mjs', 'aws/tests/release-sql211-production-apply.test.mjs', 'aws/tests/sql211-checkalt-reset-refused-attempt-pg.test.mjs']) {
    assert.ok(scripts['test:deployment-guard'].includes(name), name);
    assert.ok(workflow.includes(name), name);
  }
});

test('order: no predecessor; one owner-only DEFINER function called once for one minute, nothing existing changed; the counts and the per-environment precondition; no overlay plan entry; the runbook, one-shot doc and README name it', () => {
  const spec = RELEASE_SQL_SPECS[KEY];
  assert.deepEqual(spec.predecessors, []);
  assert.equal(spec.supersedes, undefined);
  assert.equal(spec.production_only, undefined);
  assert.equal(spec.production_noop, undefined);
  assert.deepEqual(spec.functions, [{ identity: FN, acl: ['owner EXECUTE'] }]);
  assert.deepEqual(spec.definer_writes, ['public.checkalt_deposits', 'public.check_intake_items']);
  assert.deepEqual(spec.extra_preconditions, ['checkalt_refused_attempt_in_window']);
  assert.deepEqual(Object.keys(spec.counts), ['checkalt_refused_attempts_in_window', 'checkalt_refused_reset_attempts_in_window']);
  // Aggregate counts only: never ids, amounts, names or error text.
  for (const { sql } of Object.values(spec.counts)) {
    assert.match(sql, /^SELECT count\(\*\)::int AS n FROM public\.checkalt_deposits d\n/);
    assert.doesNotMatch(sql, /\b(amount|amount_cents|tenant_id|idempotency_key|submitted_by)\b/);
  }
  for (const absent of ['tables', 'policies', 'views', 'table_privileges', 'column_acl', 'dropped_functions', 'acl_functions', 'indexes', 'added_columns', 'altered_columns', 'constraints', 'triggers', 'dropped_triggers', 'altered_relations', 'dropped_policies']) {
    assert.equal(spec[absent], undefined, absent);
  }
  // No other release migration names the function or the precondition.
  for (const key of Object.keys(RELEASE_SQL_SPECS).filter((k) => k !== KEY)) {
    const other = JSON.stringify(RELEASE_SQL_SPECS[key]);
    for (const name of ['aws_checkalt_reset_refused_attempt', 'checkalt_refused_attempt_in_window', 'checkalt_refused_attempts_in_window']) assert.ok(!other.includes(name), `${key} ${name}`);
  }
  assert.match(COMMITTED.order_note, /^No predecessor\. SQL 211 creates one function and replaces nothing/);
  for (const text of ['"yes, write the unlock and open it for review"', '0284694a-260f-452a-bdc7-c9e09f8df153', 'names no tenant', 'provider_answered_not_ok', 'sql211_prerequisite_missing',
    'sql211_definer_cannot_read', 'sql211_ambiguous_refused_attempts', 'checkalt_refused_attempt_in_window', 'definer_can_write_relations',
    '[2026-12-29 19:53:00+00, 2026-12-29 19:54:00+00)', 'persistProviderOutcome COALESCEs', 'No API, Lambda or SPA change is part of this pin', ABSENT_PRE]) {
    assert.ok(COMMITTED.order_note.includes(text), text);
  }
  // Nothing in the overlay plan waits on SQL 211.
  const plan = readJson('ops/deployment-guard/production-api-overlay-plan.json');
  assert.equal(plan.sql_prerequisites?.[SQL211_FILE], undefined);
  assert.doesNotMatch(JSON.stringify(plan), /211_checkalt_reset_refused_attempt/);
  // The file: three DO blocks (prerequisites, revoke loop, the one call), one function, its REVOKE and comment; no
  // other object, no GRANT, and no row written outside the function.
  const fileText = fs.readFileSync(path.join(ROOT, SQL211_FILE), 'utf8');
  const text = fileText.replace(/--[^\n]*/g, '');
  const outside = text.replace(/\$([A-Za-z0-9_]*)\$[\s\S]*?\$\1\$/g, '$$body$$');
  const bare = outside.replace(/'(?:[^']|'')*'/g, "''");
  assert.equal([...outside.matchAll(/\bDO\s+\$/g)].length, 3);
  assert.deepEqual([...outside.matchAll(/\bCREATE\s+(?:OR\s+REPLACE\s+)?(?:UNIQUE\s+)?(TABLE|INDEX|FUNCTION|POLICY|TRIGGER|VIEW)\s+(?:IF\s+NOT\s+EXISTS\s+)?(\S+?)(?:\(|\s)/gi)].map((m) => `${m[1].toUpperCase()} ${m[2]}`),
    ['FUNCTION public.aws_checkalt_reset_refused_attempt']);
  assert.deepEqual([...bare.matchAll(/\b(GRANT|REVOKE)\s+[^;]+;/gi)].map((m) => m[0].replace(/\s+/g, ' ')), [
    'REVOKE ALL ON FUNCTION public.aws_checkalt_reset_refused_attempt(timestamptz, timestamptz) FROM PUBLIC;',
  ]);
  assert.doesNotMatch(bare, /\bALTER\b|\bDROP\b|\bTRIGGER\b|\bFORCE\b|\bGRANT\b/i);
  assert.doesNotMatch(outside, /\b(TRUNCATE|DELETE\s+FROM|INSERT\s+INTO|UPDATE\s+public\.)/i);
  // Inside the function: the only write is the one UPDATE of checkalt_deposits.
  assert.deepEqual([...text.matchAll(/\b(?:INSERT\s+INTO|UPDATE|DELETE\s+FROM)\s+(public\.\w+)/gi)].map((m) => m[1]), ['public.checkalt_deposits']);
  const runbook = fs.readFileSync(path.join(ROOT, COMMITTED.tooling.runbook), 'utf8');
  for (const value of [COMMITTED.intended_replacement_sha256, COMMITTED.source_sha256, ABSENT_PRE, 'RESET_CHECKALT_REFUSED_ATTEMPT']) {
    assert.ok(runbook.includes(value), value);
  }
  assert.ok(runbook.includes("**Status:** applied in staging (wave 100, 2026-12-29, apply run 52634978920; the zero-row path, staging held no refused attempt); staging acceptance: the staging apply under the owner's run approval; production pin execute-authorized on production's own pre-state (read-only inspect SSM `b37483b5-6f40-447e-8321-466baaa2286c`, 2026-12-29; `checkalt_refused_attempts_in_window` 1) by the owner-approved pin change; applied to production (2026-12-29); the production pin is retired (`execute: false`)."));
  assert.match(runbook, /\*\*Production apply \(2026-12-29\)\.\*\* /);
  assert.match(runbook, /\*\*Staging apply \(2026-12-29\)\.\*\* /);
  assert.match(runbook, /\*\*Production inspect \(2026-12-29\)\.\*\* Read-only `--inspect`/);
  const oneShot = fs.readFileSync(path.join(ROOT, 'ops/production-sql-one-shot.md'), 'utf8');
  assert.match(oneShot, /\| `sql211` \|/);
  assert.match(oneShot, /`sql207`, `sql209`, `sql211`\) \|/);
  assert.match(fs.readFileSync(path.join(ROOT, 'ops/deployment-guard/README.md'), 'utf8'), /sql211-checkalt-reset-refused-attempt-production-apply\.mjs --inspect/);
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
  const AUTHORIZED = Object.freeze({ ...COMMITTED, execute: true, authorization: 'Owner approved 2026-12-29 (test copy of the execute-authorized pin before its record-and-retire change)' });
  assert.equal((await executeReleaseProductionApply(KEY, manifest(COMMITTED), { root: ROOT, connect: neverConnect, consumedPath: consumedPath() })).ok, false);
  const committedOk = await evaluateReleaseProductionApply(KEY, manifest(AUTHORIZED), { root: ROOT, pin: AUTHORIZED });
  assert.equal(committedOk.ok, true, JSON.stringify(committedOk));
  assert.equal(committedOk.details.sql211_production_apply_allowed, true);
  assert.equal(committedOk.details.staging_acceptance, STAGING_ACCEPTANCE_REF);
  assert.equal((await evaluateReleaseProductionApply(KEY, { ...manifest(AUTHORIZED), live_definition_sha256: PRE, expected_live_definition_sha256: PRE }, { root: ROOT, pin: AUTHORIZED })).code, CODES.SQL_COLLISION);
  const onIntended = COMMITTED.intended_replacement_sha256;
  assert.equal((await evaluateReleaseProductionApply(KEY, { ...manifest(AUTHORIZED), live_definition_sha256: onIntended, expected_live_definition_sha256: onIntended }, { root: ROOT, pin: AUTHORIZED })).ok, false);

  const pin = approved();
  const allowed = await evaluateReleaseProductionApply(KEY, manifest(pin), { root: ROOT, pin });
  assert.equal(allowed.ok, true, JSON.stringify(allowed));
  assert.equal(allowed.details.sql211_production_apply_allowed, true);
  assert.equal((await precheckReleaseProductionApply(KEY, manifest(pin), { root: ROOT, pin, connect: neverConnect, consumedPath: consumedPath() })).ok, true);
  const otherLive = { ...manifest(pin), expected_live_definition_sha256: 'f'.repeat(64), live_definition_sha256: 'f'.repeat(64) };
  assert.equal((await evaluateReleaseProductionApply(KEY, otherLive, { root: ROOT, pin })).code, CODES.SQL_COLLISION);
  const otherStaging = { ...manifest(pin), staging_acceptance: { ok: true, reference: 'https://example.invalid/x' } };
  assert.equal((await evaluateReleaseProductionApply(KEY, otherStaging, { root: ROOT, pin })).code, CODES.PRODUCTION_APPROVAL_REQUIRED);
  // SQL 201's phrase does not authorize SQL 211.
  assert.equal((await precheckReleaseProductionApply(KEY, { ...manifest(pin), authorization_phrase: 'RESET_CHECKALT_ERROR_ATTEMPT' }, { root: ROOT, pin, consumedPath: consumedPath() })).code, CODES.PRODUCTION_APPROVAL_REQUIRED);
  const off = approved({ execute: false });
  const ctx = { root: ROOT, pin: off, connect: neverConnect, consumedPath: consumedPath() };
  assert.equal((await precheckReleaseProductionApply(KEY, manifest(off), ctx)).code, CODES.GUARD_APPLY_FORBIDDEN);
  assert.equal((await executeReleaseProductionApply(KEY, manifest(off), ctx)).code, CODES.GUARD_APPLY_FORBIDDEN);
  // A tampered file hash is a reconciliation stop.
  assert.equal(readPinnedReleaseSql(KEY, ROOT, { ...COMMITTED, source_sha256: 'f'.repeat(64) }).code, CODES.SQL_COLLISION);

  // CLI: --apply with the committed pin, read from disk, and a manifest on another pre-state refuses without connecting
  // or spending a receipt; credential flags are refused.
  const file = path.join(os.tmpdir(), `sql211-cli-${process.pid}.json`);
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
