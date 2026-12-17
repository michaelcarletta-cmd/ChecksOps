/**
 * Production tool for SQL 199 (scripts/deployment-guard/sql199-wallet-topup-production-apply.mjs on
 * lib/release-sql-production-apply.mjs and lib/release-sql-production-cli.mjs). The wallet top-up robots, the database
 * side. Owner 2026-12-17: "add pull early to part 2", "Build Part 2".
 * release-sql90-97-production-apply.test.mjs runs every release key (SQL 199 included) through the shared refusals; this
 * file covers SQL 199's own:
 *
 *   - the pin has the release pin shape, is pending (execute false, no pre-state, no approval) and is in step with the
 *     staging pin, the one-shot, the bypass inventory and the test lists;
 *   - predecessors SQL 97, SQL 106 and SQL 197, supersedes SQL 197 and SQL 196 (the claim replaced in place); the
 *     prerequisites are the file's own list; no overlay plan entry; the order (SQL 197 first) is stated; the runbook,
 *     one-shot doc and README name it;
 *   - the pending pin refuses before connecting; an approved, accepted copy evaluates for the manifest built from it,
 *     and refuses with execute false, another live hash, another staging reference or a wrong phrase; the CLI spends no
 *     receipt.
 * The behavior on PostgreSQL 16 is aws/tests/sql199-wallet-topup-pg.test.mjs; the executor path is
 * aws/tests/release-sql199-executor.test.mjs.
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
import { RELEASE_SQL_SPECS, releaseIntendedHash, releaseIntendedState, releaseStateHash } from '../../scripts/deployment-guard/lib/release-sql-state.mjs';
import {
  RELEASE_PRODUCTION,
  evaluateReleaseProductionApply,
  executeReleaseProductionApply,
  loadReleaseProductionPin,
  precheckReleaseProductionApply,
  readPinnedReleaseSql,
} from '../../scripts/deployment-guard/lib/release-sql-production-apply.mjs';
import { main } from '../../scripts/deployment-guard/sql199-wallet-topup-production-apply.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '../..');
const KEY = 'sql199';
const SQL199_FILE = 'aws/workflows/sql/199_wallet_topup.sql';
const CLAIM = 'public.aws_auto_payouts_claim(timestamp with time zone, integer, uuid[])';
const FNS = Object.freeze([
  'public.aws_set_wallet_topup(uuid, text, boolean, uuid)',
  'public.aws_wallet_topup_claim(uuid, text, uuid, bigint, timestamp with time zone)',
  'public.aws_wallet_topup_finish(uuid, text, text, text)',
  'public.aws_wallet_topup_open_pulls(uuid[])',
  CLAIM,
]);
const sha = (text) => createHash('sha256').update(text).digest('hex');
/** The expected pre-state: SQL 197's claim as SQL 197's bytes render it, everything else of the file absent (derived). */
const SQL197_STATE = releaseIntendedState('sql197', fs.readFileSync(path.join(ROOT, 'aws/workflows/sql/197_auto_payout_deposit_age_fallback.sql'), 'utf8'));
const DERIVED_PRE = releaseStateHash(KEY, { functions: { [CLAIM]: SQL197_STATE.functions[CLAIM] } });
const COMMITTED = loadReleaseProductionPin(KEY, ROOT);
const SQL96_PIN = loadReleaseProductionPin('sql96', ROOT);
const STAGING_REF = 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/0000000000';
const PRE = 'e'.repeat(64);
const readJson = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
const keyPaths = (o, p = '') => Object.entries(o).flatMap(([k, v]) => (v && typeof v === 'object' && !Array.isArray(v) ? keyPaths(v, `${p}${k}.`) : [`${p}${k}`]));
const neverConnect = async () => { throw new Error('should-not-connect'); };
const consumedPath = () => path.join(os.tmpdir(), `sql199-prod-consumed-${process.pid}-${Math.random().toString(16).slice(2)}.json`);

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
    build_timestamp: '2026-12-17T00:00:00.000Z',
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
  for (const text of ['prerequisites_missing []', 'predecessors { sql97: true, sql106: true, sql197: true }', 'SQL 197\'s claim in place',
    'the two tables, their policies and the four new functions absent', 'already_applied false', 'precondition_failures',
    'definer_can_write_relations', DERIVED_PRE]) {
    assert.ok(pin.production_inspect.note.includes(text), text);
  }
  assert.deepEqual([pin.staging_acceptance.ok, pin.staging_acceptance.reference], [false, null]);
  assert.match(pin.staging_acceptance.basis, /read-live and the staging apply of SQL 199/);
  assert.equal(pin.filename, SQL199_FILE);
  assert.equal(pin.source_sha256, staging.source_sha256);
  assert.equal(pin.source_sha256, sha(fs.readFileSync(path.join(ROOT, SQL199_FILE))));
  assert.equal(pin.staging_pin_commit, staging.commit);
  assert.equal(pin.intended_replacement_sha256, staging.intended_replacement_sha256);
  assert.equal(pin.intended_post_state.fingerprint, pin.intended_replacement_sha256);
  assert.ok(pin.intended_post_state.note.includes(pin.intended_replacement_sha256));
  assert.equal(pin.intended_replacement_sha256, releaseIntendedHash(KEY, fs.readFileSync(path.join(ROOT, SQL199_FILE), 'utf8')));
  assert.deepEqual(pin.function_identities, [...FNS]);
  assert.deepEqual(pin.function_identities, [...staging.function_identities]);
  assert.deepEqual(pin.predecessors, ['sql97', 'sql106', 'sql197']);
  assert.deepEqual(pin.predecessors, RELEASE_SQL_SPECS[KEY].predecessors);
  assert.equal(pin.authorization_phrase, 'APPLY_WALLET_TOPUP');
  for (const k of ['admin_login', 'rds_identifier', 'rds_host', 'admin_secret_arn']) assert.equal(pin[k], SQL96_PIN[k], k);
  assert.equal(pin.tooling.status, 'built');
  assert.equal(pin.tooling.production_tool, RELEASE_PRODUCTION[KEY].cli);
  assert.equal(pin.tooling.production_tool, 'scripts/deployment-guard/sql199-wallet-topup-production-apply.mjs');
  assert.equal(pin.tooling.staging_workflow_choice, RELEASE_SQL_SPECS[KEY].choice);
  assert.equal(pin.tooling.one_shot_migration, KEY);
  assert.equal(pin.tooling.runbook, 'ops/production-sql-199-apply.md');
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
  assert.equal(tool.allowed_key, 'sql199_production_apply_allowed');
  assert.equal(tool.runs_before, undefined);
  assert.equal(tool.inspect_requires, undefined);
  assert.doesNotMatch(JSON.stringify(tool), /[0-9a-f]{64}/);
  const rows = JSON.stringify(readJson('ops/deployment-guard/bypass-inventory.json'));
  assert.match(rows, /"path":"scripts\/deployment-guard\/sql199-wallet-topup-production-apply\.mjs","classification":"GUARDED","capabilities":\["sql199-production-apply"\]/);
  assert.match(rows, /sql197, sql198, sql199, sql200\)/);
  const scripts = readJson('package.json').scripts;
  const workflow = fs.readFileSync(path.join(ROOT, '.github/workflows/deployment-guard.yml'), 'utf8');
  for (const name of ['aws/tests/release-sql199-executor.test.mjs', 'aws/tests/release-sql199-production-apply.test.mjs', 'aws/tests/sql199-wallet-topup-pg.test.mjs']) {
    assert.ok(scripts['test:deployment-guard'].includes(name), name);
    assert.ok(workflow.includes(name), name);
  }
});

test('order: predecessors SQL 97, SQL 106 and SQL 197, supersedes SQL 197 and SQL 196 (the claim replaced in place); the prerequisites are the file\'s own list; SQL 197 goes first; no overlay plan entry; the runbook, one-shot doc and README name it', () => {
  const spec = RELEASE_SQL_SPECS[KEY];
  assert.deepEqual(spec.predecessors, ['sql97', 'sql106', 'sql197']);
  assert.deepEqual(spec.supersedes, ['sql197', 'sql196']);
  for (const key of ['sql97', 'sql106', 'sql196']) {
    const other = loadReleaseProductionPin(key, ROOT);
    assert.equal(typeof other.applied, 'object', key);
    assert.equal(other.execute, false, key);
  }
  for (const absent of ['refuse_after', 'runs_before', 'production_only', 'production_noop', 'constraints', 'indexes', 'render', 'dropped_functions',
    'acl_functions', 'triggers', 'added_columns', 'altered_relations', 'extra_preconditions']) {
    assert.equal(spec[absent], undefined, absent);
  }
  assert.deepEqual(spec.functions.map((f) => f.identity), [...FNS]);
  assert.deepEqual(spec.functions.map((f) => f.acl), [['authenticated EXECUTE', 'checksops EXECUTE', 'owner EXECUTE'],
    ...FNS.slice(1).map(() => ['checksops EXECUTE', 'owner EXECUTE'])]);
  assert.deepEqual(spec.tables.map((t) => t.name), ['public.tenant_wallet_topup', 'public.wallet_topup_pulls']);
  assert.deepEqual(spec.policies.map((p) => p.name), ['aws_select_tenant_wallet_topup', 'aws_select_wallet_topup_pulls']);
  assert.deepEqual(spec.definer_writes, ['public.tenants', 'public.tenant_users', 'public.financial_stepup_log', 'public.tenant_wallet_funding_settings',
    'public.check_auto_payouts', 'public.check_intake_items', 'public.checkalt_deposits', 'public.check_stakeholders', 'public.check_audit_log',
    'public.payment_transfers']);
  // The file's own prerequisite list: every table, column and function it checks is in the spec.
  const text = fs.readFileSync(path.join(ROOT, SQL199_FILE), 'utf8');
  const block = text.slice(text.indexOf('DO $sql199_prereq$'), text.indexOf('$sql199_prereq$;'));
  const pairs = [...block.matchAll(/\('([a-z_]+)', '([a-z_]+)'\)/g)].map((m) => [m[1], m[2]]);
  const fns = [...block.matchAll(/\('([^']+)', pg_catalog\.to_regprocedure\(/g)].map((m) => m[1]);
  assert.ok(fns.includes('public.aws_auto_payouts_claim(timestamp with time zone, integer, uuid[])'));
  const tables = [...new Set(pairs.map(([table]) => `public.${table}`))];
  for (const name of [...tables, ...fns, ...pairs.map(([table, column]) => `column public.${table}.${column}`)]) assert.ok(spec.prerequisites.includes(name), name);
  // No other release migration but SQL 196 and SQL 197 defines a function of this file, and none names its tables.
  for (const key of Object.keys(RELEASE_SQL_SPECS).filter((k) => k !== KEY)) {
    const other = RELEASE_SQL_SPECS[key];
    const touched = [...(other.functions || []).map((f) => f.identity), ...(other.dropped_functions || []), ...(other.acl_functions || []).map((f) => f.identity)];
    assert.ok(['sql196', 'sql197'].includes(key) || !touched.some((identity) => FNS.includes(identity)), key);
    assert.ok(!touched.some((identity) => FNS.slice(0, 4).includes(identity)), key);
    assert.doesNotMatch(JSON.stringify(other), /tenant_wallet_topup|wallet_topup_pulls/, key);
  }
  assert.match(COMMITTED.order_note, /^Predecessors SQL 97 and SQL 106 \(applied to production on 2026-10-21\) and SQL 197; supersedes SQL 197 and SQL 196 \(owner 2026-12-17: /);
  for (const value of ['sql199_prerequisite_missing', 'sql199_definer_cannot_read', 'predecessors_applied', 'definer_can_write_relations',
    'functions_owned_by_login', 'function_acl_replaceable', 'function_results_match', 'ORDER: SQL 197 must be applied in the environment first',
    '"add pull early to part 2", "Build Part 2"', DERIVED_PRE, STAGING[KEY].superseded_intended_sha256.sql197, STAGING[KEY].superseded_intended_sha256.sql196]) {
    assert.ok(COMMITTED.order_note.includes(value), value);
  }
  // Nothing in the overlay plan waits on SQL 199.
  const plan = readJson('ops/deployment-guard/production-api-overlay-plan.json');
  assert.equal(plan.sql_prerequisites?.[SQL199_FILE], undefined);
  assert.doesNotMatch(JSON.stringify(plan), /199_wallet_topup/);
  const runbook = fs.readFileSync(path.join(ROOT, COMMITTED.tooling.runbook), 'utf8');
  for (const value of [COMMITTED.intended_replacement_sha256, COMMITTED.source_sha256, DERIVED_PRE, 'APPLY_WALLET_TOPUP',
    'executor package refresh through the guarded staging executor', '**Order (both environments).**']) {
    assert.ok(runbook.includes(value), value);
  }
  assert.match(runbook, /\*\*Status:\*\* staging pin execute-authorized \(wave 91\); not applied anywhere\. The production pin is pending\./);
  const oneShot = fs.readFileSync(path.join(ROOT, 'ops/production-sql-one-shot.md'), 'utf8');
  assert.match(oneShot, /\| `sql199` \|/);
  assert.match(oneShot, /`sql197`, `sql198`, `sql199`, `sql200`\) \|/);
  assert.match(fs.readFileSync(path.join(ROOT, 'ops/deployment-guard/README.md'), 'utf8'), /sql199-wallet-topup-production-apply\.mjs --inspect/);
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
  assert.equal(allowed.details.sql199_production_apply_allowed, true);
  assert.equal((await precheckReleaseProductionApply(KEY, manifest(pin), { root: ROOT, pin, connect: neverConnect, consumedPath: consumedPath() })).ok, true);
  const otherLive = { ...manifest(pin), expected_live_definition_sha256: 'f'.repeat(64), live_definition_sha256: 'f'.repeat(64) };
  assert.equal((await evaluateReleaseProductionApply(KEY, otherLive, { root: ROOT, pin })).code, CODES.SQL_COLLISION);
  const otherStaging = { ...manifest(pin), staging_acceptance: { ok: true, reference: 'https://example.invalid/x' } };
  assert.equal((await evaluateReleaseProductionApply(KEY, otherStaging, { root: ROOT, pin })).code, CODES.PRODUCTION_APPROVAL_REQUIRED);
  // SQL 196's phrase does not authorize SQL 199.
  assert.equal((await precheckReleaseProductionApply(KEY, { ...manifest(pin), authorization_phrase: 'APPLY_CHECK_AUTO_PAYOUTS' }, { root: ROOT, pin, consumedPath: consumedPath() })).code, CODES.PRODUCTION_APPROVAL_REQUIRED);
  const off = approved({ execute: false });
  const ctx = { root: ROOT, pin: off, connect: neverConnect, consumedPath: consumedPath() };
  assert.equal((await precheckReleaseProductionApply(KEY, manifest(off), ctx)).code, CODES.GUARD_APPLY_FORBIDDEN);
  assert.equal((await executeReleaseProductionApply(KEY, manifest(off), ctx)).code, CODES.GUARD_APPLY_FORBIDDEN);
  // A tampered file hash is a reconciliation stop.
  assert.equal(readPinnedReleaseSql(KEY, ROOT, { ...COMMITTED, source_sha256: 'f'.repeat(64) }).code, CODES.SQL_COLLISION);

  // CLI: --apply with the committed (pending) pin, read from disk, refuses without connecting
  // or spending a receipt; credential flags are refused.
  const file = path.join(os.tmpdir(), `sql199-cli-${process.pid}.json`);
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
