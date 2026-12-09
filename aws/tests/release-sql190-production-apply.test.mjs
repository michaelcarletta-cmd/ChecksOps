/**
 * Production tool for SQL 190 (scripts/deployment-guard/sql190-check-access-non-partner-production-apply.mjs on
 * lib/release-sql-production-apply.mjs and lib/release-sql-production-cli.mjs). The check read rule without the
 * shared-check partner branch (owner 2026-12-09): one new SECURITY DEFINER function,
 * public.aws_can_access_check_non_partner(uuid), the ELSE branch of the live public.aws_can_access_check (aws/rls 34).
 * No table changes. release-sql90-97-production-apply.test.mjs runs every release key (SQL 190 included) through the
 * shared refusals; this file covers SQL 190's own:
 *
 *   - the pin has the release pin shape, is pending (execute false, no pre-state, no approval) and is in step with the
 *     staging pin, the one-shot, the bypass inventory and the test lists;
 *   - no predecessor, nothing superseded; SQL 190 goes before SQL 189, which names the function as a prerequisite and
 *     is not changed; the prerequisites and the two counts are the file's own refusals; no overlay plan entry; the
 *     runbook, one-shot doc and README name it;
 *   - the pending pin refuses before connecting; an approved, accepted copy evaluates for the manifest built from it,
 *     and refuses with execute false, another live hash, another staging reference or a wrong phrase; the CLI spends no
 *     receipt.
 * The behavior on PostgreSQL 16 is aws/tests/sql190-check-access-non-partner-pg.test.mjs; the executor path is
 * aws/tests/release-sql190-executor.test.mjs.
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
import { RELEASE_SQL_SPECS, releaseFunctionDefinitions, releaseIntendedHash, releaseStateHash } from '../../scripts/deployment-guard/lib/release-sql-state.mjs';
import {
  RELEASE_PRODUCTION,
  evaluateReleaseProductionApply,
  executeReleaseProductionApply,
  loadReleaseProductionPin,
  precheckReleaseProductionApply,
  readPinnedReleaseSql,
} from '../../scripts/deployment-guard/lib/release-sql-production-apply.mjs';
import { main } from '../../scripts/deployment-guard/sql190-check-access-non-partner-production-apply.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '../..');
const KEY = 'sql190';
const SQL190_FILE = 'aws/workflows/sql/190_check_access_non_partner.sql';
const FUNCTION = 'public.aws_can_access_check_non_partner(uuid)';
const COUNTS = ['check_access_rule_is_rls34', 'check_access_non_partner_absent_or_replaceable'];
const sha = (text) => createHash('sha256').update(text).digest('hex');
/** The expected pre-state: the function absent. */
const DERIVED_PRE = releaseStateHash(KEY, {});
/** sha256 of the body of aws/rls 34's public.aws_can_access_check, derived from that file's bytes. */
const RLS34_BODY_SHA256 = sha(releaseFunctionDefinitions(fs.readFileSync(path.join(ROOT, 'aws/rls/sql/34_c1c_partner_visibility.sql'), 'utf8')).aws_can_access_check.prosrc);
const COMMITTED = loadReleaseProductionPin(KEY, ROOT);
const SQL96_PIN = loadReleaseProductionPin('sql96', ROOT);
const STAGING_REF = 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/0000000000';
const PRE = 'e'.repeat(64);
const readJson = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
const keyPaths = (o, p = '') => Object.entries(o).flatMap(([k, v]) => (v && typeof v === 'object' && !Array.isArray(v) ? keyPaths(v, `${p}${k}.`) : [`${p}${k}`]));
const neverConnect = async () => { throw new Error('should-not-connect'); };
const consumedPath = () => path.join(os.tmpdir(), `sql190-prod-consumed-${process.pid}-${Math.random().toString(16).slice(2)}.json`);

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
    build_timestamp: '2026-12-09T00:00:00.000Z',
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

test('pin: the release pin shape, pending, in step with the staging pin, the one-shot, the inventory and the test lists', () => {
  const pin = COMMITTED;
  const staging = STAGING[KEY];
  const shape = new Set(keyPaths(SQL96_PIN).filter((k) => !/^(applied|production_evidence)(\.|$)/.test(k)));
  assert.deepEqual([...shape].filter((k) => !keyPaths(pin).includes(k)), [], 'lacks the engine pin shape');
  assert.deepEqual(keyPaths(pin).filter((k) => !shape.has(k)), []);
  assert.equal(pin.id, RELEASE_SQL_SPECS[KEY].production_pin_rel.split('/').pop().replace(/\.json$/, ''));
  assert.equal(pin.migration, KEY);
  assert.equal(pin.execute, false);
  assert.equal(pin.authorization, 'pending');
  assert.equal(pin.expected_live_definition_sha256, null);
  assert.equal(pin.applied, undefined);
  assert.equal(pin.production_evidence, undefined);
  assert.equal(pin.production_inspect.status, 'pending');
  for (const k of ['date', 'ssm_command_id', 'source_commit', 'live_definition_sha256', 'apply_preconditions_met', 'precondition_failures']) {
    assert.equal(pin.production_inspect[k], null, k);
  }
  for (const text of ['prerequisites_missing []', 'predecessors {}', 'the function absent', 'the two counts 1', ...COUNTS, 'already_applied false', 'precondition_failures',
    DERIVED_PRE, pin.intended_replacement_sha256, 'no value is written here before a run reads it']) {
    assert.ok(pin.production_inspect.note.includes(text), text);
  }
  assert.deepEqual([pin.staging_acceptance.ok, pin.staging_acceptance.reference], [false, null]);
  assert.match(pin.staging_acceptance.basis, /read-live and the staging apply of SQL 190/);
  assert.equal(pin.filename, SQL190_FILE);
  assert.equal(pin.source_sha256, staging.source_sha256);
  assert.equal(pin.source_sha256, sha(fs.readFileSync(path.join(ROOT, SQL190_FILE))));
  assert.equal(pin.staging_pin_commit, staging.commit);
  assert.equal(pin.intended_replacement_sha256, staging.intended_replacement_sha256);
  assert.equal(pin.intended_post_state.fingerprint, pin.intended_replacement_sha256);
  assert.equal(pin.intended_replacement_sha256, releaseIntendedHash(KEY, fs.readFileSync(path.join(ROOT, SQL190_FILE), 'utf8')));
  assert.deepEqual(pin.function_identities, [FUNCTION]);
  assert.deepEqual(pin.function_identities, [...staging.function_identities]);
  assert.deepEqual(pin.predecessors, []);
  assert.deepEqual(pin.predecessors, RELEASE_SQL_SPECS[KEY].predecessors);
  assert.equal(pin.authorization_phrase, 'ADD_CHECK_ACCESS_NON_PARTNER');
  for (const k of ['admin_login', 'rds_identifier', 'rds_host', 'admin_secret_arn']) assert.equal(pin[k], SQL96_PIN[k], k);
  assert.equal(pin.tooling.status, 'built');
  assert.equal(pin.tooling.production_tool, RELEASE_PRODUCTION[KEY].cli);
  assert.equal(pin.tooling.production_tool, 'scripts/deployment-guard/sql190-check-access-non-partner-production-apply.mjs');
  assert.equal(pin.tooling.staging_workflow_choice, RELEASE_SQL_SPECS[KEY].choice);
  assert.equal(pin.tooling.one_shot_migration, KEY);
  assert.equal(pin.tooling.runbook, 'ops/production-sql-190-apply.md');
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
  assert.equal(tool.allowed_key, 'sql190_production_apply_allowed');
  assert.equal(tool.runs_before, undefined);
  assert.equal(tool.inspect_requires, undefined);
  assert.doesNotMatch(JSON.stringify(tool), /[0-9a-f]{64}/);
  const rows = JSON.stringify(readJson('ops/deployment-guard/bypass-inventory.json'));
  assert.match(rows, /"path":"scripts\/deployment-guard\/sql190-check-access-non-partner-production-apply\.mjs","classification":"GUARDED","capabilities":\["sql190-production-apply"\]/);
  assert.match(rows, /sql188, sql189, sql190\)/);
  const scripts = readJson('package.json').scripts;
  const workflow = fs.readFileSync(path.join(ROOT, '.github/workflows/deployment-guard.yml'), 'utf8');
  for (const name of ['aws/tests/release-sql190-executor.test.mjs', 'aws/tests/release-sql190-production-apply.test.mjs', 'aws/tests/sql190-check-access-non-partner-pg.test.mjs']) {
    assert.ok(scripts['test:deployment-guard'].includes(name), name);
    assert.ok(workflow.includes(name), name);
  }
});

test('order: no predecessor, nothing superseded; before SQL 189, which names the function as a prerequisite and is unchanged; the prerequisites and the two counts are the file\'s refusals; no overlay plan entry; the runbook, one-shot doc and README name it', () => {
  const spec = RELEASE_SQL_SPECS[KEY];
  assert.deepEqual(spec.predecessors, []);
  for (const absent of ['supersedes', 'refuse_after', 'runs_before', 'production_only', 'production_noop', 'added_columns', 'constraints', 'tables', 'indexes', 'triggers', 'policies', 'altered_relations', 'render']) {
    assert.equal(spec[absent], undefined, absent);
  }
  assert.deepEqual(spec.functions.map((f) => [f.identity, f.acl, f.revokes]),
    [[FUNCTION, ['authenticated EXECUTE', 'checksops EXECUTE', 'owner EXECUTE'], ['PUBLIC EXECUTE', 'anon EXECUTE', 'service_role EXECUTE']]]);
  assert.deepEqual(spec.definer_writes, ['public.check_intake_items']);
  // SQL 189 needs the function (a prerequisite); it does not name SQL 190 as a predecessor, and this change does not
  // touch its spec or its pending pins.
  assert.ok(RELEASE_SQL_SPECS.sql189.prerequisites.includes(FUNCTION));
  assert.deepEqual(RELEASE_SQL_SPECS.sql189.predecessors, ['sql126']);
  const sql189 = loadReleaseProductionPin('sql189', ROOT);
  assert.deepEqual([sql189.execute, sql189.authorization, sql189.expected_live_definition_sha256, sql189.production_inspect.status], [false, 'pending', null, 'pending']);
  assert.deepEqual([STAGING.sql189.execute, STAGING.sql189.authorization, STAGING.sql189.expected_live_definition_sha256], [false, 'pending', null]);
  // The file's own prerequisite list: every name the file checks is in the spec.
  const text = fs.readFileSync(path.join(ROOT, SQL190_FILE), 'utf8');
  for (const name of spec.prerequisites.filter((n) => !n.startsWith('column '))) assert.ok(text.includes(`('${name}', `), name);
  for (const name of spec.prerequisites.filter((n) => n.startsWith('column '))) assert.ok(text.includes(`('${name.split('.').pop()}')`), name);
  assert.equal(spec.prerequisites.length, 6 + 2);
  // The two counts are the file's sql190_unexpected_function refusals; the body hash is aws/rls 34's.
  assert.deepEqual(spec.extra_preconditions, COUNTS);
  assert.deepEqual(Object.keys(spec.counts), COUNTS);
  assert.ok(spec.counts.check_access_rule_is_rls34.sql.includes(`'hex') = '${RLS34_BODY_SHA256}'`));
  assert.ok(text.includes(`= '${RLS34_BODY_SHA256}') THEN`));
  assert.ok(spec.counts.check_access_non_partner_absent_or_replaceable.sql.includes("to_regprocedure('public.aws_can_access_check_non_partner(uuid)') AND NOT (l.lanname = 'sql' AND p.prosecdef"));
  // No other release migration creates the function.
  for (const key of Object.keys(RELEASE_SQL_SPECS).filter((k) => k !== KEY)) {
    assert.ok(!(RELEASE_SQL_SPECS[key].functions || []).some((f) => f.identity === FUNCTION), key);
  }
  assert.match(COMMITTED.order_note, /^No predecessor\. SQL 190 goes before SQL 189: /);
  for (const value of ['sql190_prerequisite_missing', 'sql190_definer_cannot_reach', 'sql190_unexpected_function', ...COUNTS,
    'definer_can_write_relations', 'functions_owned_by_login', 'function_results_match', 'function_acl_replaceable',
    'run 48198708672', 'acf60926-21c9-4f13-92db-af90b56a2850', 'ELSE branch', 'deliberately not the wider text of aws/rls/sql/11_access_helpers.sql',
    'has NOT been read', 'as an expectation only', 'No API, Lambda or SPA change is part of this pin', DERIVED_PRE, RLS34_BODY_SHA256]) {
    assert.ok(COMMITTED.order_note.includes(value), value);
  }
  // Nothing in the overlay plan waits on SQL 190.
  const plan = readJson('ops/deployment-guard/production-api-overlay-plan.json');
  assert.equal(plan.sql_prerequisites?.[SQL190_FILE], undefined);
  assert.doesNotMatch(JSON.stringify(plan), /190_check_access_non_partner/);
  const runbook = fs.readFileSync(path.join(ROOT, COMMITTED.tooling.runbook), 'utf8');
  for (const value of [COMMITTED.intended_replacement_sha256, COMMITTED.source_sha256, DERIVED_PRE, RLS34_BODY_SHA256, 'ADD_CHECK_ACCESS_NON_PARTNER', ...COUNTS,
    '**SQL 190 goes before SQL 189**', 'ELSE branch of aws/rls 34\'s live rule', 'deliberately not aws/rls 11\'s wider text',
    'has NOT been read', 'executor package refresh through the guarded staging\n   executor `deploy` mode']) {
    assert.ok(runbook.includes(value), value);
  }
  assert.match(runbook, /\*\*Status:\*\* tooling built; staging and production pins pending \(`execute: false`\)\. Nothing applied or read\./);
  const oneShot = fs.readFileSync(path.join(ROOT, 'ops/production-sql-one-shot.md'), 'utf8');
  assert.match(oneShot, /\| `sql190` \|/);
  assert.match(oneShot, /`sql188`, `sql189`, `sql190`\) \|/);
  assert.match(fs.readFileSync(path.join(ROOT, 'ops/deployment-guard/README.md'), 'utf8'), /sql190-check-access-non-partner-production-apply\.mjs --inspect/);
});

test('the pending pin refuses before connecting; an approved copy allows only its own manifest; execute false, other hashes and phrases refuse', async () => {
  const noPre = await evaluateReleaseProductionApply(KEY, manifest({ ...COMMITTED, expected_live_definition_sha256: PRE }), { root: ROOT });
  assert.equal(noPre.code, CODES.SQL_COLLISION);
  const withPre = { ...COMMITTED, expected_live_definition_sha256: PRE };
  assert.equal((await evaluateReleaseProductionApply(KEY, manifest(withPre), { root: ROOT, pin: withPre })).code, CODES.PRODUCTION_APPROVAL_REQUIRED);
  assert.equal((await executeReleaseProductionApply(KEY, manifest(withPre), { root: ROOT, pin: withPre, connect: neverConnect, consumedPath: consumedPath() })).ok, false);
  // execute true alone does not authorize it.
  const flipped = { ...withPre, execute: true };
  assert.equal((await evaluateReleaseProductionApply(KEY, manifest(flipped), { root: ROOT, pin: flipped })).code, CODES.PRODUCTION_APPROVAL_REQUIRED);

  const pin = approved();
  const allowed = await evaluateReleaseProductionApply(KEY, manifest(pin), { root: ROOT, pin });
  assert.equal(allowed.ok, true, JSON.stringify(allowed));
  assert.equal(allowed.details.sql190_production_apply_allowed, true);
  assert.equal((await precheckReleaseProductionApply(KEY, manifest(pin), { root: ROOT, pin, connect: neverConnect, consumedPath: consumedPath() })).ok, true);
  const otherLive = { ...manifest(pin), expected_live_definition_sha256: 'f'.repeat(64), live_definition_sha256: 'f'.repeat(64) };
  assert.equal((await evaluateReleaseProductionApply(KEY, otherLive, { root: ROOT, pin })).code, CODES.SQL_COLLISION);
  const otherStaging = { ...manifest(pin), staging_acceptance: { ok: true, reference: 'https://example.invalid/x' } };
  assert.equal((await evaluateReleaseProductionApply(KEY, otherStaging, { root: ROOT, pin })).code, CODES.PRODUCTION_APPROVAL_REQUIRED);
  // SQL 189's phrase does not authorize SQL 190.
  assert.equal((await precheckReleaseProductionApply(KEY, { ...manifest(pin), authorization_phrase: 'INTERNAL_CHECK_MESSAGES_OWNER_ONLY' }, { root: ROOT, pin, consumedPath: consumedPath() })).code, CODES.PRODUCTION_APPROVAL_REQUIRED);
  const off = approved({ execute: false });
  const ctx = { root: ROOT, pin: off, connect: neverConnect, consumedPath: consumedPath() };
  assert.equal((await precheckReleaseProductionApply(KEY, manifest(off), ctx)).code, CODES.GUARD_APPLY_FORBIDDEN);
  assert.equal((await executeReleaseProductionApply(KEY, manifest(off), ctx)).code, CODES.GUARD_APPLY_FORBIDDEN);
  // A tampered file hash is a reconciliation stop.
  assert.equal(readPinnedReleaseSql(KEY, ROOT, { ...COMMITTED, source_sha256: 'f'.repeat(64) }).code, CODES.SQL_COLLISION);

  // CLI: --apply with the committed (pending) pin, read from disk, refuses without connecting
  // or spending a receipt; credential flags are refused.
  const file = path.join(os.tmpdir(), `sql190-cli-${process.pid}.json`);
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
