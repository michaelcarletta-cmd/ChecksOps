/**
 * production-sql-one-shot: orchestration of one registered production SQL tool
 * on the runner. Every child process is injected (no database, no AWS, no
 * preflight state written): each stop condition halts before later steps, the
 * apply child is the only one that sees the apply variables, receipts are never
 * an input, and the summary carries a pin-ready `applied` block.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { CODES } from '../../scripts/deployment-guard/lib/errors.mjs';
import { evaluateDeployment } from '../../scripts/deployment-guard/lib/guard.mjs';
import { receiptDir } from '../../scripts/deployment-guard/lib/paths.mjs';
import {
  CHILD_ENV_ALLOWLIST,
  GUARD_ENV_KEYS,
  LOADER_ENV_KEYS,
  ONE_SHOT_EXCEPTION,
  ONE_SHOT_TOOLS,
  compareTreeToTarball,
  normalizeTarPath,
  parseJsonOutput,
  parseTapSummary,
  requiredContracts,
  runProductionSqlOneShot,
} from '../../scripts/deployment-guard/lib/production-sql-one-shot.mjs';
import { evaluateMemberStakeholderProductionApply } from '../../scripts/deployment-guard/lib/sql-member-stakeholder-production-apply.mjs';
import { evaluateSql71ProductionApply } from '../../scripts/deployment-guard/lib/sql71-review-amount-production-apply.mjs';
import { evaluateSql80ProductionApply } from '../../scripts/deployment-guard/lib/sql80-checkalt-production-apply.mjs';
import { evaluateSql81ProductionApply } from '../../scripts/deployment-guard/lib/sql81-checkalt-production-apply.mjs';
import { evaluateSql82ProductionApply } from '../../scripts/deployment-guard/lib/sql82-homeowner-ledger-production-apply.mjs';
import { evaluateSql83ProductionApply } from '../../scripts/deployment-guard/lib/sql83-homeowner-signing-production-apply.mjs';
import { evaluateSql84ProductionApply } from '../../scripts/deployment-guard/lib/sql84-mortgage-return-to-queue-production-apply.mjs';
import { evaluateSql85ProductionApply } from '../../scripts/deployment-guard/lib/sql85-mortgage-compensation-adjust-production-apply.mjs';
import { evaluateSql86ProductionApply } from '../../scripts/deployment-guard/lib/sql86-mortgage-compensation-owner-only-production-apply.mjs';
import { evaluateSql87ProductionApply } from '../../scripts/deployment-guard/lib/sql87-resolve-check-case-tenant-scope-production-apply.mjs';
import { evaluateSql88ProductionApply } from '../../scripts/deployment-guard/lib/sql88-claim-id-assign-case-tenant-scope-production-apply.mjs';
import { evaluateSql89ProductionApply } from '../../scripts/deployment-guard/lib/sql89-check-intake-column-update-production-apply.mjs';
import { RELEASE_PRODUCTION, evaluateReleaseProductionApply } from '../../scripts/deployment-guard/lib/release-sql-production-apply.mjs';
import { LIBRARY_PRODUCTION, evaluateLibraryProductionApply } from '../../scripts/deployment-guard/lib/sql29-sql30-library-production-apply.mjs';
import { main as oneShotMain } from '../../scripts/deployment-guard/production-sql-one-shot.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const COMMIT = 'a'.repeat(40);
const WORKSTREAM = 'prod-sql80-checkalt-member-auto-deposit-20261016';
const STATEMENT = 'approve applying SQL 80 to production';
const RECEIPT = path.join(receiptDir(ROOT), 'production::production-sql.json');

// The registered tools with their own evaluator (sql77-79 share the member-stakeholder one).
const EVALUATORS = Object.freeze({
  // SQL 29 and SQL 30 share the library evaluator.
  ...Object.fromEntries(Object.keys(LIBRARY_PRODUCTION).map((key) => [key, (input, opts) => evaluateLibraryProductionApply(key, input, opts)])),
  sql71: evaluateSql71ProductionApply,
  sql80: evaluateSql80ProductionApply,
  sql81: evaluateSql81ProductionApply,
  sql82: evaluateSql82ProductionApply,
  sql83: evaluateSql83ProductionApply,
  sql84: evaluateSql84ProductionApply,
  sql85: evaluateSql85ProductionApply,
  sql86: evaluateSql86ProductionApply,
  sql87: evaluateSql87ProductionApply,
  sql88: evaluateSql88ProductionApply,
  sql89: evaluateSql89ProductionApply,
  // SQL 90-97 share the release evaluator.
  ...Object.fromEntries(Object.keys(RELEASE_PRODUCTION).map((key) => [key, (input, opts) => evaluateReleaseProductionApply(key, input, opts)])),
});
const realPin = (key) => JSON.parse(fs.readFileSync(path.join(ROOT, ONE_SHOT_TOOLS[key].pin_rel), 'utf8'));
// A pin whose staging acceptance is still pending (SQL 71 today) gets a placeholder
// reference in the execute-authorized test copy, and a pin whose pre-state is not recorded
// (expected_live_definition_sha256 null, SQL 71 today) a placeholder hash; the committed pins are checked to
// refuse below.
const FIXTURE_STAGING_ACCEPTANCE = Object.freeze({ ok: true, reference: 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/0000000000', basis: 'test fixture' });
const FIXTURE_EXPECTED_LIVE = 'e'.repeat(64);
const executePin = (key, extra = {}) => {
  const pin = realPin(key);
  const stagingAcceptance = pin.staging_acceptance?.ok === true ? pin.staging_acceptance : FIXTURE_STAGING_ACCEPTANCE;
  const expected = pin.expected_live_definition_sha256 ?? FIXTURE_EXPECTED_LIVE;
  // A pending pin, or one retired after its apply ("Applied to production …"), gets the test approval.
  const authorization = pin.authorization === 'pending' || /^Applied to production /.test(pin.authorization) ? 'owner-approved test fixture' : pin.authorization;
  return { ...pin, execute: true, authorization, staging_acceptance: stagingAcceptance, expected_live_definition_sha256: expected, ...extra };
};

function tarballFixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'one-shot-tarball-'));
  const file = path.join(dir, `source-${COMMIT}.tar.gz`);
  fs.writeFileSync(file, 'not really a tarball');
  const sha = createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  fs.writeFileSync(`${file}.sha256`, `${sha}  source-${COMMIT}.tar.gz\n`);
  return { file, sha };
}

const { file: TARBALL, sha: TARBALL_SHA } = tarballFixture();
const tap = (n, { fail = 0, skipped = 0 } = {}) => `TAP version 13\n1..${n}\n# tests ${n}\n# suites 0\n# pass ${n - fail - skipped}\n# fail ${fail}\n# cancelled 0\n# skipped ${skipped}\n# todo 0\n`;
const json = (value) => `${JSON.stringify(value, null, 2)}\n`;

/**
 * The SQL 29 / SQL 30 tools' --inspect shape (inspectLibraryProduction): no
 * missing_dependencies or predecessors fields; prerequisites_missing, sql90_applied and
 * the sql29 / sql30 catalog reports instead.
 */
function libraryInspectDetails(key, pin, overrides = {}) {
  return {
    read_only: true,
    migration: key,
    filename: pin.filename,
    counts: { mortgage_request_library_documents: 0, rows_outside_sql30_values: 0 },
    source_ok: true,
    pin_execute: true,
    current_user: 'checksops_admin',
    session_user: 'checksops_admin',
    admin_login: 'checksops_admin',
    prerequisites_missing: [],
    sql90_applied: false,
    sql29: { live_definition_sha256: key === 'sql29' ? pin.expected_live_definition_sha256 : 'f'.repeat(64), functions_present: 0 },
    sql30: { live_definition_sha256: key === 'sql30' ? pin.expected_live_definition_sha256 : 'f'.repeat(64), check_shape: 'predecessor_6' },
    live_definition_sha256: pin.expected_live_definition_sha256,
    expected_live_definition_sha256: pin.expected_live_definition_sha256 ?? null,
    intended_replacement_sha256: pin.intended_replacement_sha256,
    live_matches_expected: true,
    already_applied: false,
    precondition_failures: [],
    apply_preconditions_met: true,
    ...overrides,
  };
}

function inspectDetails(key, pin, overrides = {}) {
  if (Object.hasOwn(LIBRARY_PRODUCTION, key)) return libraryInspectDetails(key, pin, overrides);
  return {
    read_only: true,
    migration: key,
    filename: pin.filename,
    source_ok: true,
    pin_execute: true,
    missing_dependencies: [],
    predecessors: {},
    predecessors_applied: true,
    current_user: 'checksops_admin',
    owner_roles: ['checksops_admin'],
    authenticated_member_of_owner: false,
    state: { big: 'not copied' },
    live_definition_sha256: pin.expected_live_definition_sha256,
    expected_live_definition_sha256: pin.expected_live_definition_sha256,
    intended_replacement_sha256: pin.intended_replacement_sha256,
    live_matches_expected: true,
    already_applied: false,
    precondition_failures: [],
    apply_preconditions_met: true,
    ...overrides,
  };
}

/** A runner that answers each step from `responses` and records every call. */
function fakeRunner(key, pin, responses = {}) {
  const calls = [];
  const tool = ONE_SHOT_TOOLS[key];
  const defaults = {
    inspect: () => ({ status: 0, stdout: json({ ok: true, details: inspectDetails(key, pin) }), stderr: '' }),
    contract: (call) => ({ status: 0, stdout: tap(call.args.at(-1).includes('api-write') ? 36 : 4), stderr: '' }),
    preflight: () => ({ status: 0, stdout: json({ ok: true, details: { receipt: RECEIPT, lease: { id: 'l' } } }), stderr: '' }),
    evaluate: () => ({ status: 0, stdout: json({ ok: true, details: { migration: key, [tool.allowed_key]: true } }), stderr: '' }),
    apply: () => ({
      status: 0,
      stdout: json({
        ok: true,
        details: {
          receipt: {
            migration: key,
            before_hash: pin.expected_live_definition_sha256,
            after_hash: pin.intended_replacement_sha256,
            unrelated_catalog_sha256: 'c'.repeat(64),
            unrelated_catalog_counts: { relations: 1 },
            staging_acceptance: pin.staging_acceptance.reference,
            result: 'applied',
          },
        },
      }),
      stderr: '',
    }),
    'post-apply-inspect': () => ({
      status: 0,
      stdout: json({ ok: true, details: inspectDetails(key, pin, { live_definition_sha256: pin.intended_replacement_sha256, live_matches_expected: false, already_applied: true, apply_preconditions_met: false }) }),
      stderr: '',
    }),
  };
  const manifests = [];
  const run = (call) => {
    calls.push(call);
    const input = call.args.indexOf('--input');
    if (input !== -1) manifests.push({ step: call.step, text: fs.readFileSync(call.args[input + 1], 'utf8') });
    const kind = call.step.startsWith('contract:') ? 'contract' : call.step;
    const answer = responses[call.step] || responses[kind] || defaults[kind];
    return answer(call);
  };
  return { run, calls, manifests, steps: () => calls.map((c) => c.step) };
}

function opts(key = 'sql80', extra = {}) {
  return {
    migration: key,
    commit: COMMIT,
    'workstream-id': WORKSTREAM,
    'approval-statement': STATEMENT,
    'approval-scope': key,
    phase: 'apply',
    'source-tarball': TARBALL,
    'expected-tarball-sha256': TARBALL_SHA,
    operator: 'michaelcarletta-cmd',
    runner: 'i-0c35557c4e5385406',
    ...extra,
  };
}

async function oneShot({ key = 'sql80', o = {}, pin, responses, env = { PATH: '/usr/bin', AWS_ENDPOINT_URL_SECRETS_MANAGER: 'https://vpce.example' }, compareTree, sourceCommit = `${COMMIT}\n`, execArgv } = {}) {
  const thePin = pin === undefined ? executePin(key) : pin;
  const runner = fakeRunner(key, thePin || realPin(key), responses);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'one-shot-manifest-'));
  const result = await runProductionSqlOneShot(opts(key, o), {
    root: ROOT,
    env,
    run: runner.run,
    nodePath: '/usr/bin/node',
    pin: thePin || undefined,
    tmpDir,
    runId: 'run-1',
    now: () => new Date('2026-10-16T12:00:00.000Z'),
    readTarball: async () => ({ sha256: TARBALL_SHA, index: new Map() }),
    compareTreeToIndex: compareTree || (async () => ({ ok: true, details: { tarball_files: 3, tarball_entries: 4 } })),
    readSourceCommit: () => sourceCommit,
    ...(execArgv ? { execArgv } : {}),
  });
  return { result, runner, tmpDir };
}

const CONTRACT_STEPS = ['contract:claim-ledger', 'contract:tenant-isolation', 'contract:financial-write-protections'];
const FULL = ['inspect', ...CONTRACT_STEPS, 'preflight', 'evaluate', 'apply', 'post-apply-inspect'];
const lastManifest = (runner) => JSON.parse(runner.manifests.at(-1).text);

// --- happy paths ----------------------------------------------------------------

test('apply phase runs every step in order and prints a pin-ready applied block', async () => {
  const { result, runner } = await oneShot();
  assert.equal(result.ok, true, JSON.stringify(result.details.error));
  assert.deepEqual(runner.steps(), FULL);
  const d = result.details;
  assert.deepEqual(d.steps.map((s) => s.step), ['pin', 'source', 'inspect', 'contracts', 'manifest', 'source-recheck-before-preflight', 'preflight', 'evaluate', 'source-recheck-before-apply', 'apply', 'post-apply-inspect']);
  assert.equal(d.source.tarball_sha256, TARBALL_SHA);
  assert.equal(d.source.tarball_sha256_matches_expected, true);
  assert.equal(d.source.source_commit, COMMIT);
  assert.equal(d.manifest_deleted, true);
  assert.equal(fs.existsSync(path.dirname(d.manifest_file)), false, 'the manifest temp dir is deleted');
  assert.match(d.manifest_sha256, /^[0-9a-f]{64}$/);
  assert.equal(d.receipt_issued, true);
  const applied = d.applied;
  const pin = realPin('sql80');
  assert.equal(applied.result, 'applied');
  assert.equal(applied.date, '2026-10-16');
  assert.equal(applied.source_commit, COMMIT);
  assert.match(applied.source_commit_basis, /SOURCE_COMMIT/);
  assert.match(applied.source_commit_basis, /--expected-tarball-sha256/);
  assert.equal(applied.operator, 'michaelcarletta-cmd');
  assert.equal(applied.workstream_id, WORKSTREAM);
  assert.equal(applied.owner_approval, STATEMENT);
  assert.match(applied.owner_approval_basis, /cannot verify/);
  assert.match(applied.owner_approval_basis, /--approval-scope sql80/);
  assert.equal(applied.runner, 'i-0c35557c4e5385406');
  assert.match(applied.runner_basis, /operator-supplied/);
  assert.match(applied.one_use_id, /^sql80-prod-[0-9a-f-]{36}$/);
  assert.equal(applied.one_use_id_consumed, true);
  assert.match(applied.one_use_id_consumed_basis, /^Inferred/);
  assert.equal(applied.receipt.before_hash, pin.expected_live_definition_sha256);
  assert.equal(applied.receipt.after_hash, pin.intended_replacement_sha256);
  assert.equal(applied.pre_apply_inspect.live_definition_sha256, pin.expected_live_definition_sha256);
  assert.equal(applied.pre_apply_inspect.state, undefined, 'the raw state is not copied');
  assert.equal(applied.post_apply_inspect.already_applied, true);
  assert.equal(applied.source_tarball.file, `source-${COMMIT}.tar.gz`);
  assert.deepEqual(Object.keys(applied.contract_results).sort(), ['claim-ledger', 'financial-write-protections', 'tenant-isolation']);
  assert.equal(applied.contract_results['financial-write-protections'].evidence, `36/36 on i-0c35557c4e5385406 (operator-supplied --runner (not verified by the one-shot)) at ${COMMIT} (production-sql-one-shot run-1, node --test)`);
  assert.ok(d.not_observed_by_this_run.some((row) => row.startsWith('ssm_command_id')));
  assert.ok(d.not_observed_by_this_run.some((row) => row.startsWith('source_staged_by')));
});

test('runner defaults to the hostname and says so', async () => {
  const { result } = await oneShot({ o: { runner: undefined } });
  assert.equal(result.ok, true);
  assert.equal(result.details.applied.runner, os.hostname());
  assert.match(result.details.applied.runner_basis, /os\.hostname/);
  assert.match(result.details.applied.contract_results['claim-ledger'].evidence, /\(os\.hostname\(\) of the host/);
});

test('inspect phase stops after the contracts and writes nothing', async () => {
  const { result, runner, tmpDir } = await oneShot({ o: { phase: 'inspect' } });
  assert.equal(result.ok, true);
  assert.deepEqual(runner.steps(), ['inspect', ...CONTRACT_STEPS]);
  assert.deepEqual(fs.readdirSync(tmpDir), [], 'no manifest is written');
  assert.equal(result.details.applied, undefined);
  assert.equal(result.details.receipt_issued, undefined);
  assert.equal(Object.keys(result.details.contract_results).length, 3);
});

test('every registered migration runs its own tool with its own arguments', async () => {
  for (const key of Object.keys(ONE_SHOT_TOOLS)) {
    const { result, runner } = await oneShot({ key, o: { 'workstream-id': `prod-${key}-one-shot-test` } });
    assert.equal(result.ok, true, `${key}: ${JSON.stringify(result.details.error)}`);
    const tool = ONE_SHOT_TOOLS[key];
    const applyCall = runner.calls.find((c) => c.step === 'apply');
    assert.deepEqual(applyCall.args.slice(0, 1 + tool.args.length), [tool.script, ...tool.args]);
    assert.equal(applyCall.command, '/usr/bin/node');
    assert.equal(applyCall.cwd, ROOT);
    assert.ok(fs.existsSync(path.join(ROOT, tool.script)), tool.script);
    assert.ok(fs.existsSync(path.join(ROOT, tool.pin_rel)), tool.pin_rel);
  }
});

// --- manifest -----------------------------------------------------------------------

test('the manifest is built from the pin, the inspect and the contracts, and the real evaluators accept it', async () => {
  for (const key of Object.keys(ONE_SHOT_TOOLS)) {
    const pin = executePin(key);
    const workstream = `prod-${key}-one-shot-test`;
    const modes = [];
    const { result, runner } = await oneShot({
      key,
      o: { 'workstream-id': workstream },
      responses: { preflight: (call) => {
        modes.push(fs.statSync(call.args.at(-1)).mode & 0o777);
        return { status: 0, stdout: json({ ok: true, details: { receipt: RECEIPT } }), stderr: '' };
      } },
    });
    assert.equal(result.ok, true);
    assert.deepEqual(modes, [0o600]);
    assert.deepEqual(runner.manifests.map((m) => m.step), ['preflight', 'evaluate', 'apply'], 'every child reads the same manifest');
    assert.equal(new Set(runner.manifests.map((m) => m.text)).size, 1);
    const manifest = lastManifest(runner);
    assert.equal(manifest.workstream_id, workstream);
    assert.equal(manifest.commit, COMMIT);
    assert.equal(manifest.target_environment, 'production');
    assert.equal(manifest.target_component, 'production-sql');
    assert.equal(manifest.deployment_type, 'sql-apply');
    assert.deepEqual(manifest.owned_components, [pin.filename]);
    for (const field of ['filename', 'migration_id', 'source_sha256', 'expected_live_definition_sha256', 'intended_replacement_sha256', 'authorization_phrase']) {
      assert.equal(manifest[field], pin[field], field);
    }
    assert.deepEqual(manifest.staging_acceptance, pin.staging_acceptance);
    for (const field of ['preflight_live_fingerprint', 'production_fingerprint', 'immediately_before_fingerprint']) {
      assert.deepEqual(manifest[field], { sql: pin.expected_live_definition_sha256 }, field);
    }
    assert.deepEqual(manifest.approval, { approved: true, workstream_id: workstream, approved_by: 'owner', statement: STATEMENT });
    assert.equal(manifest.one_use_id, result.details.one_use_id);
    assert.match(manifest.one_use_id, new RegExp(`^${key}-prod-[0-9a-f-]{36}$`));
    assert.equal(manifest.build_timestamp, '2026-10-16T12:00:00.000Z');
    assert.equal(manifest.receipt_path, undefined);
    assert.equal(manifest.operator, 'michaelcarletta-cmd');
    for (const row of Object.values(manifest.contract_results)) assert.equal(row.ok, true);

    // The same checks preflight and the tool's evaluate run (no connection, nothing written).
    const guard = evaluateDeployment(manifest, { root: ROOT, env: {} });
    assert.equal(guard.ok, true, `${key} preflight evaluate: ${JSON.stringify(guard.errors)}`);
    const evaluation = EVALUATORS[key]
      ? await EVALUATORS[key](manifest, { root: ROOT, pin })
      : await evaluateMemberStakeholderProductionApply(manifest, { root: ROOT, migration: key, pin });
    assert.equal(evaluation.ok, true, `${key} tool evaluate: ${JSON.stringify(evaluation.errors)}`);
    assert.equal(evaluation.details[ONE_SHOT_TOOLS[key].allowed_key], true);
  }
});

// --- arguments, receipts and environment ------------------------------------------------

test('approval statement is required and recorded verbatim', async () => {
  for (const value of [undefined, '', '   ', true]) {
    const { result, runner } = await oneShot({ o: { 'approval-statement': value } });
    assert.equal(result.ok, false, String(value));
    assert.equal(result.details.stopped_at, 'arguments');
    assert.equal(result.code, CODES.INVALID_MANIFEST);
    assert.equal(runner.calls.length, 0);
  }
  const exact = '  merged, approve applying SQL 80 to production  ';
  const { result, runner } = await oneShot({ o: { 'approval-statement': exact } });
  assert.equal(result.ok, true);
  assert.equal(result.details.applied.owner_approval, exact);
  assert.equal(lastManifest(runner).approval.statement, exact);
});

test('--approval-statement-b64 carries the exact words; it is exclusive with --approval-statement', async () => {
  const words = "merged, \"approve\" applying SQL 80 to production — it's fine\n";
  const b64 = Buffer.from(words, 'utf8').toString('base64');
  const { result, runner } = await oneShot({ o: { 'approval-statement': undefined, 'approval-statement-b64': b64 } });
  assert.equal(result.ok, true, JSON.stringify(result.details.error));
  assert.equal(result.details.applied.owner_approval, words);
  assert.equal(lastManifest(runner).approval.statement, words);
  for (const o of [
    { 'approval-statement-b64': b64 },
    { 'approval-statement': undefined, 'approval-statement-b64': 'not base64!' },
    { 'approval-statement': undefined, 'approval-statement-b64': 'YWJj' + '=' },
    { 'approval-statement': undefined, 'approval-statement-b64': Buffer.from([0xff, 0xfe]).toString('base64') },
    { 'approval-statement': undefined, 'approval-statement-b64': Buffer.from('   ').toString('base64') },
    { 'approval-statement': undefined, 'approval-statement-b64': true },
  ]) {
    const res = await oneShot({ o });
    assert.equal(res.result.ok, false, JSON.stringify(o));
    assert.equal(res.result.details.stopped_at, 'arguments');
    assert.equal(res.runner.calls.length, 0);
  }
});

test('--approval-scope must name the migration being run', async () => {
  for (const scope of [undefined, 'sql79', 'SQL80', '', true]) {
    const { result, runner } = await oneShot({ o: { 'approval-scope': scope } });
    assert.equal(result.ok, false, String(scope));
    assert.match(result.details.error.details.errors.join('\n'), /--approval-scope/);
    assert.equal(runner.calls.length, 0);
  }
  const { result } = await oneShot({ key: 'sql79', o: { 'workstream-id': 'prod-sql79-scope-test' } });
  assert.equal(result.ok, true);
  assert.equal(result.details.approval_scope, 'sql79');
});

test('a receipt, manifest or input can never be passed in', async () => {
  for (const flag of ['receipt', 'receipt-path', 'input', 'json', 'manifest', 'financial-write-evidence', 'skip-contracts']) {
    const { result, runner } = await oneShot({ o: { [flag]: '/tmp/x.json' } });
    assert.equal(result.ok, false, flag);
    assert.equal(result.code, CODES.INVALID_MANIFEST, flag);
    assert.deepEqual(result.details.error.details.unknown, [flag]);
    assert.equal(runner.calls.length, 0, flag);
  }
  for (const key of [...GUARD_ENV_KEYS, 'CHECKSOPS_DEPLOYMENT_GUARD_KMS_PUBLIC_KEY_DER_B64', 'CHECKSOPS_DEPLOYMENT_GUARD_ANYTHING_NEW']) {
    const { result, runner } = await oneShot({ env: { PATH: '/usr/bin', [key]: key.endsWith('RECEIPT') ? RECEIPT : '1' } });
    assert.equal(result.ok, false, key);
    assert.equal(result.code, CODES.DEPLOYMENT_GUARD_REQUIRED, key);
    assert.equal(runner.calls.length, 0, key);
  }
});

test('other argument errors stop before any child', async () => {
  for (const o of [
    { migration: 'sql53' },
    { migration: undefined },
    { phase: 'evaluate' },
    { phase: undefined },
    { commit: 'abc' },
    { commit: COMMIT.toUpperCase() },
    { 'workstream-id': 'x' },
    { 'source-tarball': undefined },
    { 'expected-tarball-sha256': undefined },
    { 'expected-tarball-sha256': TARBALL_SHA.toUpperCase() },
    { 'expected-tarball-sha256': 'abc' },
    { operator: undefined },
    { operator: '  ' },
    { runner: true },
    { migration: '__proto__', 'approval-scope': '__proto__' },
    { migration: 'constructor', 'approval-scope': 'constructor' },
    { migration: 'hasOwnProperty', 'approval-scope': 'hasOwnProperty' },
  ]) {
    const { result, runner } = await oneShot({ o });
    assert.equal(result.ok, false, JSON.stringify(o));
    assert.equal(result.details.stopped_at, 'arguments');
    assert.equal(runner.calls.length, 0);
  }
});

test('node loader variables and node flags are refused before any child', async () => {
  for (const key of [...LOADER_ENV_KEYS, 'DYLD_INSERT_LIBRARIES']) {
    const { result, runner } = await oneShot({ env: { PATH: '/usr/bin', [key]: '--require /tmp/evil.js' } });
    assert.equal(result.ok, false, key);
    assert.equal(result.code, CODES.DEPLOYMENT_GUARD_REQUIRED, key);
    assert.deepEqual(result.details.error.details.preset, [key]);
    assert.equal(runner.calls.length, 0, key);
  }
  const { result, runner } = await oneShot({ execArgv: ['--import', '/tmp/evil.mjs'] });
  assert.equal(result.ok, false);
  assert.deepEqual(result.details.error.details.exec_argv, ['--import', '/tmp/evil.mjs']);
  assert.equal(runner.calls.length, 0);
});

test('children get only the allowlisted environment', async () => {
  const env = {
    PATH: '/usr/bin',
    HOME: '/root',
    TZ: 'UTC',
    AWS_REGION: 'us-east-1',
    AWS_ENDPOINT_URL_SECRETS_MANAGER: 'https://vpce.example',
    CHECKSOPS_COMMIT: 'b'.repeat(40),
    CHECKSOPS_WORKSTREAM_ID: 'other-workstream',
    NODE_EXTRA_CA_CERTS: '/tmp/ca.pem',
    AWS_ACCESS_KEY_ID: 'AKIAEXAMPLE',
    SOMETHING_ELSE: 'x',
  };
  const { result, runner } = await oneShot({ env });
  assert.equal(result.ok, true);
  const expected = { PATH: '/usr/bin', HOME: '/root', TZ: 'UTC', AWS_REGION: 'us-east-1', AWS_ENDPOINT_URL_SECRETS_MANAGER: 'https://vpce.example' };
  for (const call of runner.calls) {
    const { CHECKSOPS_DEPLOYMENT_GUARD_APPLY, CHECKSOPS_DEPLOYMENT_GUARD_RECEIPT, ...rest } = call.env;
    assert.deepEqual(rest, expected, call.step);
    for (const key of Object.keys(call.env)) {
      assert.ok(CHILD_ENV_ALLOWLIST.includes(key) || (call.step === 'apply' && key.startsWith('CHECKSOPS_DEPLOYMENT_GUARD_')), `${call.step} ${key}`);
    }
  }
});

test('only the apply child gets the apply variables, and its receipt is the one preflight issued', async () => {
  const env = { PATH: '/usr/bin', AWS_ENDPOINT_URL_SECRETS_MANAGER: 'https://vpce.example' };
  const { result, runner } = await oneShot({ env });
  assert.equal(result.ok, true);
  for (const call of runner.calls) {
    assert.equal(call.env.AWS_ENDPOINT_URL_SECRETS_MANAGER, 'https://vpce.example', call.step);
    if (call.step === 'apply') {
      assert.equal(call.env.CHECKSOPS_DEPLOYMENT_GUARD_APPLY, '1');
      assert.equal(call.env.CHECKSOPS_DEPLOYMENT_GUARD_RECEIPT, RECEIPT);
      assert.ok(call.args.includes('--apply'));
      assert.ok(!call.args.includes('--receipt'));
    } else {
      for (const key of GUARD_ENV_KEYS) assert.equal(call.env[key], undefined, `${call.step} ${key}`);
      assert.ok(!call.args.includes('--apply'), call.step);
    }
  }
  const preflight = runner.calls.find((c) => c.step === 'preflight');
  assert.deepEqual(preflight.args.slice(0, 3), ['scripts/deployment-guard/preflight.mjs', '--acquire-lease', '--receipt']);
  assert.ok(!preflight.args.includes('--skip-contracts'));
  assert.equal(env.CHECKSOPS_DEPLOYMENT_GUARD_APPLY, undefined, 'the caller env is not mutated');
});

// --- stop conditions ---------------------------------------------------------------------

// SQL 106's pin was execute-authorized (owner-approved pin change of 2026-10-21, #1120: the read-only
// production inspect SSM 4539d0f0 recorded as its pre-state, owner-accepted substitute staging
// evidence) and SQL 97's (owner approved 2026-10-21, #1112) until their record-and-retire change after
// their 2026-10-21 applies (SQL 106 first; SQL 97 had stopped at an earlier inspect on
// other_write_grants). SQL 95's and SQL 99's pins were (owner approved
// 2026-10-21) until their record-and-retire change after their 2026-10-21 applies. SQL 82's to 86's
// pins were (owner approved 2026-10-16) until
// their record-and-retire change of 2026-10-21 (result verified_live: production state verified by
// read-only inspects of 2026-10-21); every other pin is execute false (SQL 87, SQL 88 and SQL 89 retired
// after their 2026-10-16 applies, SQL 103, SQL 29, SQL 30, SQL 91, SQL 92, SQL 90, SQL 101, SQL 93,
// SQL 96, SQL 94, SQL 104 and SQL 98 after their 2026-10-19 applies, SQL 102 and SQL 105 after their
// 2026-10-20 applies, SQL 95, SQL 99, SQL 106 and SQL 97 after their 2026-10-21 applies).
// SQL 108's pin was execute-authorized (owner-approved pin change of 2026-10-21, #1132, "apply SQL 108
// in production then ...": the read-only production inspect SSM 6d0fb8ce recorded as its pre-state, the
// guarded staging apply run 39662760919 from the same pre-state) until its record-and-retire change
// after its 2026-10-21 apply.
// SQL 109's pin was execute-authorized (owner-approved pin change of 2026-10-21, #1143, "apply SQL 109
// in production": the read-only production inspect SSM 57c033fc recorded as its pre-state, the guarded
// staging apply run 39673516794 from the same pre-state) until its record-and-retire change after its
// 2026-10-21 apply.
// SQL 110's pin was execute-authorized (owner-approved pin change of 2026-10-22, #1167, "apply SQL 110
// in production": the read-only production inspect SSM 85ee4f39 recorded as its pre-state, the guarded
// staging apply run 39838878110 from the same pre-state) until its record-and-retire change after its
// 2026-10-22 apply.
// SQL 111's pin was execute-authorized (owner-approved pin change of 2026-10-23, #1177, "Run
// production": the read-only production inspect SSM 7e6fdcf5 recorded as its pre-state, the guarded
// staging apply run 39877945144 from the same pre-state) until its record-and-retire change after its
// 2026-10-23 apply.
// SQL 112's pin was execute-authorized (owner-approved pin change of 2026-10-23, #1190, "applying SQL
// 112 for parity.": the read-only production inspect SSM a868258f recorded as its pre-state, the
// guarded staging apply run 39967007467 from a different pre-state accepted as substitute evidence)
// until its record-and-retire change after its 2026-10-23 apply.
// SQL 113's pin was execute-authorized (owner-approved pin change of 2026-10-23, #1208, "Approve SQL
// 113 for production": the read-only production inspect SSM 8ee0c634 recorded as its pre-state, the
// guarded staging apply run 40022413642 from the same pre-state) until its record-and-retire change
// after its 2026-10-23 apply.
// SQL 114's pin was execute-authorized (owner-approved pin change of 2026-10-25, #1234, "approve SQL
// 114 production apply": the read-only production inspect SSM f4d57070 recorded as its pre-state, the
// guarded staging apply run 40154043207 from the same pre-state) until its record-and-retire change
// after its 2026-10-25 apply.
// SQL 116's pin was execute-authorized (owner-approved pin change of 2026-10-26, #1266, "build the
// SQL 116 pin PR": the read-only production inspect SSM 5120ddac recorded as its pre-state, the
// guarded staging apply run 40339373370 from the same pre-state) until its record-and-retire change
// after its 2026-10-26 apply.
// SQL 118's pin was execute-authorized (owner-approved pin change of 2026-10-27, #1283: the read-only
// production inspect SSM 7e8004f8 recorded as its pre-state, the guarded staging apply run
// 40438147297 from the same pre-state) until its record-and-retire change after its 2026-10-27 apply.
// SQL 119's pin was execute-authorized (owner-approved pin change of 2026-10-27, #1289, "Approve a pin PR
// for SQL 119, then one for SQL 115": the read-only production inspect SSM 0019857c recorded as its
// pre-state, the guarded staging read-live run 40501861802, already in the intended state there) until
// its record-and-retire change after its 2026-10-27 apply.
// SQL 115's pin was execute-authorized (owner-approved pin change of 2026-10-27, #1290: the read-only
// production inspect SSM 6f6692d8, after SQL 119, recorded as its pre-state, the guarded staging apply
// run 40243363235, whose pre-state differs only in the EXECUTE ACL) until its record-and-retire change
// after its 2026-10-27 apply.
// SQL 120's pin was execute-authorized (owner-approved bundle of 2026-10-27, prod-sql120-usage-events-20261027,
// #1303: the read-only production inspect SSM 899279cd recorded as its pre-state, the guarded staging apply
// run 40547527832 from the same pre-state) until its record-and-retire change after its 2026-10-27 apply.
// SQL 121's pin was execute-authorized (owner-approved pin change of 2026-10-27, "Go", #1320: the
// read-only production inspect SSM b76e02f3 recorded as its pre-state, the guarded staging apply run
// 40591140684) until its record-and-retire change after its 2026-10-27 apply.
// SQL 122's pin was execute-authorized (owner-approved pin change of 2026-10-27, "then start the SQL 122 pin
// PR", #1323: the read-only production inspect SSM d21ea074 recorded as its pre-state, the guarded staging
// apply run 40591701699 from the same pre-state) until its record-and-retire change after its 2026-10-28 apply.
// SQL 123's pin was execute-authorized (owner-approved pin change of 2026-10-28, "start the SQL 123 pin PR",
// #1335: the read-only production inspect SSM e8a92ced recorded as its pre-state, the guarded staging apply run
// 40721665524 from the same pre-state) until its record-and-retire change after its 2026-10-28 apply.
// SQL 124's pin was execute-authorized (owner-approved pin change of 2026-10-28, "start the SQL 124 pin PR",
// #1350: the read-only production inspect SSM a139e8f8 recorded as its pre-state, the guarded staging apply run
// 40757497983 from the same pre-state) until its record-and-retire change after its 2026-10-28 apply.
// SQL 125's pin was execute-authorized (owner-approved pin change of 2026-10-29, "open the SQL 125 production pin
// PR", #1382: the read-only production inspect SSM 9e7ea74b recorded as its pre-state, the guarded staging apply
// run 40892707444 from the same pre-state) until its record-and-retire change after its 2026-10-29 apply.
// SQL 126's pin was execute-authorized (owner-approved pin change of 2026-10-29, "open the SQL 126 production pin
// PR", #1394: the read-only production inspect SSM a98a1794 recorded as its pre-state, the guarded staging apply
// run 40921170890 from staging's pre-state, which lacks production's checksops EXECUTE grant) until its
// record-and-retire change after its 2026-10-29 apply.
// SQL 127's pin was execute-authorized (owner-approved pin change of 2026-10-29, "start the SQL 127 pin PR",
// #1410: the read-only production inspect SSM 08ef9da4 recorded as its pre-state, the guarded staging apply run
// 40952161383 from the same pre-state) until its record-and-retire change after its 2026-10-29 apply.
// SQL 128's pin was execute-authorized (owner-approved pin change of 2026-10-30, "SQL 128 from the production state",
// #1437: the read-only production inspect SSM 54ccb458 recorded as its pre-state, the guarded staging apply run
// 41045591568 from staging's pre-state) until its record-and-retire change after its 2026-10-30 apply.
// SQL 130's pin was execute-authorized (owner-approved pin change of 2026-10-30, "apply SQL 130 in production",
// #1452: the read-only production inspect SSM 88570df0 recorded as its pre-state, the guarded staging apply run
// 41090274902 from staging's pre-state) until its record-and-retire change after its 2026-10-30 apply.
// SQL 131's pin was execute-authorized (owner-approved pin change of 2026-10-30, "restart SQL 131 and the lockout
// fix" / "run the SQL 131 production inspect", #1460: the read-only production inspect SSM be25e88a recorded as its
// pre-state, the guarded staging read-live run 41107844336, already in the intended state there) until its
// record-and-retire change after its 2026-10-30 apply ("apply SQL 131 in production").
// SQL 132's pin was execute-authorized (owner-approved pin change of 2026-10-30, "continue with SQL 132 staging" /
// "apply SQL 132 in staging", #1467: the read-only production inspect SSM ea2ce576 recorded as its pre-state, the
// guarded staging apply run 41117004966 from the same pre-state) until its record-and-retire change after its
// 2026-10-30 apply ("apply SQL 132 in production").
// SQL 133's pin was execute-authorized (owner-approved pin change of 2026-10-30, "continue with SQL 133 staging" /
// "apply SQL 133 in staging" / "run the SQL 133 production inspect", #1472: the read-only production inspect SSM
// a28009c3 recorded as its pre-state, the guarded staging apply run 41133471065 from the same pre-state) until its
// record-and-retire change after its 2026-10-31 apply ("apply SQL 133 in production").
// SQL 134's pin was execute-authorized (owner-approved pin change of 2026-10-31, "start the SQL 134 staging apply" /
// "merge 1471 when green" / "Yes" to the production inspect and to the pin change, #1473: the read-only production
// inspect SSM 6a2f2c2c recorded as its pre-state, the guarded staging apply run 41134571358 from the same pre-state)
// until its record-and-retire change after its 2026-10-31 apply ("apply SQL 134 in production").
// SQL 137's pin was execute-authorized (owner-approved pin change of 2026-11-01, "SQL 137 works in staging" /
// "start the SQL runner for the SQL 137 production inspect" / option A, #1502: the read-only production inspect SSM
// 9d865a2c recorded as its pre-state, which differs from staging's; the guarded staging apply run 41236898030 as the
// acceptance) until its record-and-retire change after its 2026-11-01 apply ("apply SQL 137 in production").
// SQL 138's pin was execute-authorized (owner-approved pin change of 2026-11-01, "accept SQL 138 staging on the tests" /
// "record the SQL 138 production pin", #1505: the read-only production inspect SSM 0cbe4c6b recorded as its pre-state, the
// guarded staging apply run 41260586254 from the same pre-state) until its record-and-retire change after its 2026-11-01
// apply ("apply SQL 138 in production").
// SQL 139's pin was execute-authorized (owner-approved pin change of 2026-11-02, "It saved, record SQL 139 staging" /
// "start the SQL runner for the SQL 139 production inspect" / "record the SQL 139 production pin", #1519: the read-only
// production inspect SSM 5eb60937 recorded as its pre-state, the guarded staging apply run 41369892057 from the same
// pre-state) until its record-and-retire change after its 2026-11-02 apply ("apply SQL 139 in production").
// SQL 140's pin was execute-authorized (owner-approved pin change of 2026-11-02, "It saved, record SQL 140 staging" /
// "lets get SQL 140 and 136 on production" / "start the production SQL runner for SQL 140", #1532: the read-only production
// inspect SSM e89960f1 recorded as its pre-state, the guarded staging apply run 41456507778 from the same pre-state)
// until its record-and-retire change after its 2026-11-02 apply ("apply SQL 140 in production").
// SQL 136's pin was execute-authorized (owner-approved pin change of 2026-11-02, "DEPLOY FULL API PACKAGE TO PRODUCTION" /
// "start the production SQL runner for SQL 136" / "record the SQL 136 production pin", #1536: #1498's API live in production by
// rebuild run 41469896446, the read-only production inspect SSM 5c25a263 recorded as its pre-state, the guarded staging
// apply run 41387219884 from the same pre-state) until its record-and-retire change after its 2026-11-02 apply ("apply SQL 136 in production").
// SQL 142's pin was execute-authorized (owner-approved pin change of 2026-11-05, "SQL 142 accepted in staging" /
// "merge 1608 and run the read-only production check" / "record the SQL 142 production pin", #1614: the read-only
// production inspect SSM 1252efe9 recorded as its pre-state, the guarded staging apply run 41931631914 from the same
// pre-state) until its record-and-retire change after its 2026-11-05 apply ("apply SQL 142 in production").
// SQL 143's pin was execute-authorized (owner-approved pin change of 2026-11-05, "SQL 143 accepted in staging" /
// "run the read-only production check for SQL 143" / "record the SQL 143 production pin", #1624: the read-only
// production inspect SSM 34e080cb recorded as its pre-state, the guarded staging apply run 42023495275 from the same
// pre-state) until its record-and-retire change after its 2026-11-05 apply ("apply SQL 143 in production").
// SQL 144's pin was execute-authorized (owner-approved pin change of 2026-11-06, "SQL 144 accepted in staging" /
// "run the read-only SQL 144 production inspect" / "record the SQL 144 production pin", #1674: the read-only production
// inspect SSM 98a2ab2e recorded as its pre-state, the guarded staging apply run 42309284075 from the same pre-state)
// until its record-and-retire change after its 2026-11-07 apply ("apply SQL 144 in production").
// SQL 145's pin was execute-authorized (owner-approved pin change of 2026-11-07, "SQL 145 accepted in staging" /
// "run the read-only SQL 145 production inspect" / "record the SQL 145 production pin", #1685: the read-only production
// inspect SSM f359138f recorded as its pre-state, the guarded staging apply run 42334108246 from the same pre-state)
// until its record-and-retire change after its 2026-11-07 apply ("apply SQL 145 in production").
// SQL 146's pin was execute-authorized (owner-approved pin change of 2026-11-07, "SQL 146 accepted in staging" /
// "run the read-only SQL 146 production inspect" / "record the SQL 146 production pin", #1694: the read-only production
// inspect SSM df96f4d3 recorded as its pre-state, the guarded staging apply run 42405866540 from the same pre-state)
// until its record-and-retire change after its 2026-11-07 apply ("apply SQL 146 in production").
// SQL 147's pin was execute-authorized (owner-approved pin change of 2026-11-10, "SQL 147 accepted in staging" /
// "run the read-only SQL 147 production inspect" / "record the SQL 147 production pin", #1736: the read-only production
// inspect SSM ea4ffd03 recorded as its pre-state, the guarded staging apply run 42838778413 from the same pre-state)
// until its record-and-retire change after its 2026-11-10 apply ("apply SQL 147 in production").
// SQL 148's pin was execute-authorized (owner-approved pin change of 2026-11-10, "SQL 148 accepted in staging" /
// "run the read-only SQL 148 production inspect" / "record the SQL 148 production pin", #1748: the read-only production
// inspect SSM 3fc740fd recorded as its pre-state, the guarded staging apply run 42905846810 from the same pre-state)
// until its record-and-retire change after its 2026-11-10 apply ("merge it when green and apply SQL 148 in production").
// SQL 150's pin was execute-authorized (owner-approved pin change of 2026-11-11, "SQL 150 accepted in staging" /
// "run the read-only SQL 150 production inspect" / "record the SQL 150 production pin", #1756: the read-only production
// inspect SSM fd54c8e6 recorded as its pre-state, the guarded staging apply run 42931300437 from the same pre-state)
// until its record-and-retire change after its 2026-11-11 apply ("merge it when green and apply SQL 150 in production").
// SQL 152's pin was execute-authorized (owner-approved pin change of 2026-11-11, "Yes if that is next" (the read-only
// production inspect) / "record the SQL 152 production pin", #1763: the read-only production inspect SSM 15087959 recorded
// as its pre-state, the guarded staging apply run 43005316840 from the same pre-state; no separate staging acceptance
// statement) until its record-and-retire change after its 2026-11-11 apply ("merge it when green and apply SQL 152 in production").
// SQL 76's pin was execute-authorized (owner-approved pin change of 2026-11-11, "run the read-only SQL 76 production
// inspect" / "record the SQL 76 production pin", #1775: the read-only production inspect SSM 3ba99c60 recorded as its
// pre-state, the guarded staging apply run 38553052449 of 2026-10-14 from the same pre-state) until its record-and-retire
// change after its 2026-11-11 apply ("merge 1775 when green and apply SQL 76 in production").
// SQL 154's pin was execute-authorized (owner-approved pin change of 2026-11-11, "run the read-only SQL 154 production
// inspect" / "record the SQL 154 production pin", #1780: the read-only production inspect SSM b64a59d7 recorded as its
// pre-state, the guarded staging apply run 43063499920 from the same pre-state; no separate staging acceptance statement)
// until its record-and-retire change after its 2026-11-11 apply ("merge 1780 when green and apply SQL 154 in production").
// SQL 156's pin was execute-authorized (owner-approved pin change of 2026-11-11, "run the read-only SQL 156 production inspect" /
// "record the SQL 156 production pin", #1791: the read-only production inspect SSM c2003f73 recorded as its pre-state, the guarded
// staging apply run 43114784372 from the same pre-state) until its record-and-retire change after its 2026-11-11 apply.
// SQL 153's pin was execute-authorized (owner-approved pin change of 2026-11-11, "the read-only SQL 153 production inspect" /
// "record the SQL 153 production pin", #1795: the read-only production inspect SSM decbb3ce recorded as its pre-state, the
// guarded staging apply run 43119289402 from the same pre-state; no separate staging acceptance statement) until its
// record-and-retire change after its 2026-11-12 apply ("apply SQL 153 in production").
// SQL 158's pin was execute-authorized (owner-approved pin change of 2026-11-12, "run the read-only SQL 158 production inspect" /
// "record the SQL 158 production pin", #1814: the read-only production inspect SSM 621abcee recorded as its pre-state, the guarded
// staging apply run 43228829366 from the same pre-state) until its record-and-retire change after its 2026-11-12 apply.
// SQL 159's pin was execute-authorized (owner-approved pin change of 2026-11-12, "Yes start the staging refresh and read-live" /
// "Yes do the record PR and the production inspect", #1815: the read-only production inspect SSM acaf2260 recorded as its pre-state,
// the guarded staging read-live run 43232074130, already in the intended state there; no staging apply) until its
// record-and-retire change after its 2026-11-12 apply ("apply SQL 159 in production").
// SQL 162's pin was execute-authorized (owner-approved pin change of 2026-11-13, "run the SQL 162 production inspect" /
// "open the SQL 162 production pin PR", #1847: the read-only production inspect SSM f8429f5d recorded as its pre-state, the guarded
// staging apply run 43340146045 from the same pre-state) until its record-and-retire change after its 2026-11-13 apply
// ("apply SQL 162 in production").
// SQL 160's pin was execute-authorized (owner-approved pin change of 2026-11-13, "run the SQL 160 and SQL 161 production inspect" /
// "Yes" to "Shall I open the pin PR?", #1855: the read-only production inspect SSM 4a5e9028 recorded as its pre-state, the guarded
// staging apply run 43353383753 from the same pre-state) until its record-and-retire change after its 2026-11-14 apply
// ("apply SQL 160 in production").
// SQL 163's pin was execute-authorized (owner-approved pin change of 2026-11-13, "Run the SQL 163 production inspect" /
// "Open the SQL 163 production pin PR", #1859: the read-only production
// inspect SSM 51819aad recorded as its pre-state, the guarded staging apply run 43361518188 from the same pre-state) until its
// record-and-retire change after its 2026-11-13 apply ("apply SQL 163 in production").
// SQL 164's pin was execute-authorized (owner-approved pin change of 2026-11-13, "Run the SQL 164 production inspect" /
// "Open the SQL 164 production pin PR", #1874: the read-only production inspect SSM ff99d916 recorded as its pre-state, the guarded
// staging apply run 43446058463 from the same pre-state) until its record-and-retire change after its 2026-11-13 apply
// ("apply SQL 164 in production").
// SQL 141's pin was execute-authorized (owner-approved pin change of 2026-11-13, "Run the SQL 141 production inspect" /
// "Open the SQL 141 production pin PR", #1883: the read-only production inspect SSM 5f545550 recorded as its pre-state, the guarded
// staging apply run 43479218106 from the same pre-state) until its record-and-retire change after its 2026-11-13 apply
// ("apply SQL 141 in production").
// SQL 165's pin was execute-authorized (owner-approved pin change of 2026-11-13, "Run the SQL 165 production inspect" /
// "Open the SQL 165 production pin PR", #1888: the read-only production inspect SSM 55b0c2ac recorded as its pre-state, the guarded
// staging apply run 43510673897 from the same pre-state) until its record-and-retire change after its 2026-11-13 apply
// ("apply SQL 165 in production").
// SQL 166's and SQL 167's pins were execute-authorized (owner-approved pin change of 2026-11-14, "run the SQL 166 and SQL 167
// production inspect" / "Yes" to "Shall I open the pin PR?", #1909: the read-only production inspect SSM 6b4e6de5 recorded as their
// pre-states, the guarded staging apply runs 43627727453 and 43628481801 from the same pre-states) until their record-and-retire
// change after their 2026-11-14 applies ("apply SQL 166 and SQL 167 in production").
// SQL 168's pin was execute-authorized (owner-approved pin change of 2026-11-16, "run the SQL 168 production inspect" /
// "open the SQL 168 production pin PR", #1939: the read-only production inspect SSM 64f2c1ff recorded as its pre-state, the guarded
// staging apply run 43882991880 from the same pre-state) until its record-and-retire change after its 2026-11-16 apply
// ("apply SQL 168 in production ROUTE_NEW_CHECK_TO_SAME_MORTGAGE_AGENT").
// SQL 169's pin was execute-authorized (owner-approved pin change of 2026-11-16, "run the SQL 169 production inspect" /
// "open the SQL 169 production pin PR", #1949: the read-only production inspect SSM 29ddf3f2 recorded as its pre-state, the guarded
// staging apply run 43923431127 from the same pre-state) until its record-and-retire change after its 2026-11-16 apply
// ("apply SQL 169 in production KEEP_CHARGES_WHEN_CHECK_IS_DELETED").
// SQL 170's pin was execute-authorized (owner-approved pin change of 2026-11-19, "run the SQL 170 production inspect" /
// "open the SQL 170 production pin PR", #2022: the read-only production inspect SSM 67613a6c recorded as its pre-state, the guarded
// staging apply run 44576208345 from the same pre-state) until its record-and-retire change after its 2026-11-19 apply
// ("apply SQL 170 in production SHOW_ENDORSEMENT_EMAIL_STATUS").
// SQL 171's pin was execute-authorized (owner-approved pin change of 2026-11-19, "run the SQL 171 production inspect" /
// "approve the SQL 171 production pin", #2027: the read-only production inspect SSM ffa9f784 recorded as its pre-state, the guarded
// staging apply run 44614240107 from the same pre-state) until its record-and-retire change after its 2026-11-19 apply
// ("REGISTER_PHONES_FOR_PUSH_NOTIFICATIONS").
// SQL 172's pin was execute-authorized (owner-approved pin change of 2026-11-23, "Run the SQL 172 production inspect" /
// "Open the SQL 172 production pin PR", #2049: the read-only production inspect SSM 03050f81 recorded as its pre-state, the guarded
// staging apply run 45276313813 from the same pre-state) until its record-and-retire change after its 2026-11-23 apply
// ("SHOW_ENDORSEMENT_EMAIL_OPENED_AND_CLICKED").
// SQL 174's pin was execute-authorized (owner-approved pin change of 2026-11-24, "run the SQL 174 production inspect" /
// "open the SQL 174 pin PR", #2072: the read-only production inspect SSM c67d45d5 recorded as its pre-state, the guarded staging
// apply run 45500686914 from the same catalog pre-state) until its record-and-retire change after its 2026-11-24 apply
// ("RESET_STRANDED_CHECKALT_ATTEMPT").
// SQL 175's pin was execute-authorized (owner-approved pin change of 2026-12-02, after "run the SQL 175 production inspect",
// #2138: the read-only production inspect SSM 1766ba87 recorded as its pre-state, the guarded staging apply run 46881135966 from
// the same pre-state) until its record-and-retire change after its 2026-12-02 apply ("ADD_TENANT_COMPANY_TYPE").
// SQL 176's pin was execute-authorized (owner-approved pin change of 2026-12-03, after "the SQL 176 production inspect", #2159:
// the read-only production inspect SSM 8b709132 recorded as its pre-state, the guarded staging apply run 47102815772 from the same
// pre-state) until its record-and-retire change after its 2026-12-03 apply ("Run the SQL 176 production apply, QUEUE_PUSH_NOTIFICATIONS").
// SQL 177's pin was execute-authorized (owner-approved pin change of 2026-12-04, after "run the SQL 177 production inspect", #2171:
// the read-only production inspect SSM b53d9356 recorded as its pre-state, the guarded staging apply run 47235838216 from the same
// pre-state) until its record-and-retire change after its 2026-12-04 apply ("Run the SQL 177 production apply, STORE_BANK_NUMBER_CIPHERTEXT").
// SQL 178's pin was execute-authorized (owner-approved pin change of 2026-12-04, after "run the SQL 178 production inspect", #2179:
// the read-only production inspect SSM 0e4f5679 recorded as its pre-state, the guarded staging apply run 47348466917 from the same
// pre-state) until its record-and-retire change after its 2026-12-04 apply ("Run the SQL 178 production apply, ALLOW_PARTNER_MESSAGES").
// SQL 179's pin was execute-authorized (owner-approved pin change of 2026-12-04, after "run the SQL 179 production inspect", #2196:
// the read-only production inspect SSM d2052322 recorded as its pre-state, the guarded staging apply run 47427754483 from the same
// pre-state) until its record-and-retire change after its 2026-12-04 apply ("SET_CHECKALT_BUSINESS_UNIT").
// SQL 180's pin was execute-authorized (owner-approved pin change of 2026-12-05, after "Proceed with the SQL 180 production inspect",
// #2208: the read-only production inspect SSM d17e9aed recorded as its pre-state, the guarded staging apply run 47526366357 from the
// same pre-state) until its record-and-retire change after its 2026-12-05 apply ("Run the SQL 180 production apply, NAME_PUSH_NOTIFICATIONS").
// SQL 182's pin was execute-authorized (owner-approved pin change of 2026-12-05, after "Proceed with the SQL 182 production inspect",
// #2213: the read-only production inspect SSM 365184d6 recorded as its pre-state, the guarded staging apply run 47545906639 from the
// same pre-state) until its record-and-retire change after its 2026-12-05 apply ("Run the SQL 182 production apply, ADD_SUPPLEMENT_EXPECTED").
// SQL 181's pin was execute-authorized (owner-approved pin change of 2026-12-05, after "Proceed with the SQL 181 production inspect",
// #2216: the read-only production inspect SSM e3b01e1a recorded as its pre-state, the guarded staging apply run 47548632881 from the
// same pre-state) until its record-and-retire change after its 2026-12-05 apply ("Run the SQL 181 production apply, REMIND_OUTSTANDING_FUNDS").
// SQL 185's pin was execute-authorized (owner-approved pin change of 2026-12-07, after "Run the SQL 185 production inspect",
// #2237: the read-only production inspect SSM 5b9a734a recorded as its pre-state (every object absent), the guarded staging apply run
// 47733993178 from staging's own pre-state (SQL 183's objects in place) to the same intended state) until its record-and-retire change
// after its 2026-12-07 apply ("Run the SQL 185 production apply, ADD_LOSS_DRAFT_INSPECTION_PROGRESS_GRANTS").
// SQL 184's pin was execute-authorized (owner-approved pin change of 2026-12-07, "Open SQL 184 pin PR", #2248, after "Proceed with the SQL 184
// record PR and production inspect": the read-only production inspect SSM 417867fa recorded as its pre-state (the function absent), the
// guarded staging apply run 47835261974 from the same pre-state) until its record-and-retire change after its 2026-12-07 apply ("ADD_CASH_JOB_DELETE").
// SQL 186's pin was execute-authorized (owner-approved pin change of 2026-12-08, "open the SQL 186 production pin PR", #2261, after "open
// the SQL 184 record PR, and run the SQL 186 staging steps and the read-only production check": the read-only production inspect SSM
// bb97f4be recorded as its pre-state (SQL 166's function, the new function absent, the Supabase index), the guarded staging apply run
// 47957183511 from the same pre-state) until its record-and-retire change after its 2026-12-08 apply ("ADD_SECOND_LOSS_DRAFT").
// SQL 187's pin was execute-authorized (owner-approved pin change of 2026-12-08, "Open the production pin PR for SQL 187", #2267, after "Run
// the read-only production inspect for SQL 187": the read-only production inspect SSM d670653f recorded as its pre-state (everything
// SQL 187 creates absent), the guarded staging apply run 47923346574 from the same pre-state) until its record-and-retire change after its 2026-12-08 apply
// ("Run the SQL 187 production apply").
// SQL 188's pin was execute-authorized (owner-approved pin change of 2026-12-08, "Yes" to opening the production pin PR for SQL 188, #2279,
// after the read-only production inspect SSM 17e22f62 recorded as its pre-state (the function absent), the guarded staging apply run
// 48148194716 from the same pre-state) until its record-and-retire change after its 2026-12-08 apply ("Run the SQL 188 production apply").
// SQL 190's pin was execute-authorized (owner-approved pin change of 2026-12-09, "Open the SQL 190 production pin PR", #2296, after the
// read-only production inspect SSM 6a26d2bb recorded as its pre-state (the function absent), the guarded staging apply run 48211686473
// from the same pre-state) until its record-and-retire change after its 2026-12-09 apply ("Run the SQL 190 production apply").
// SQL 191's pin was execute-authorized (owner-approved pin change of 2026-12-13, "Yes" to opening the production pin PR for SQL 191, #2371,
// after the read-only production inspect SSM 05ce9155 recorded as its pre-state (SQL 181's scan), the guarded staging apply run
// 49135880412 from the same pre-state) until its record-and-retire change after its 2026-12-13 apply ("Run the SQL 191 production apply").
// SQL 192's pin was execute-authorized (owner-approved pin change of 2026-12-14, "Then open the SQL 192 production pin PR", #2381,
// after the read-only production inspect SSM 57972fbd recorded as its pre-state (SQL 150's function), the guarded staging apply run
// 49307922747 from the same pre-state) until its record-and-retire change after its 2026-12-14 apply ("Yes").
// SQL 193's pin was execute-authorized (owner-approved pin change of 2026-12-14, "Open production pin PR", #2396, after the read-only
// production inspect SSM 317429e4 recorded as its pre-state (both functions absent), the guarded staging apply run 49377779471
// from the same pre-state) until its record-and-retire change after its 2026-12-14 apply ("Run the SQL 193 production apply after merging").
// SQL 194's pin was execute-authorized (owner-approved pin change of 2026-12-14, "Yes" to opening the production pin PR, #2404, after the
// read-only production inspect SSM 229a25e2 recorded as its pre-state (SQL 193's claim in place), the guarded staging apply run
// 49415249428 from the same pre-state) until its record-and-retire change after its 2026-12-14 apply ("Yes").
// SQL 195's pin was execute-authorized (owner-approved pin change of 2026-12-15, "Yes" to opening the production pin PR, #2463, after the
// read-only production inspect SSM 95cb486e recorded as its pre-state (every object of the file absent), the guarded staging apply
// run 49550379507 from the same pre-state) until its record-and-retire change after its 2026-12-15 apply ("Yes").
// SQL 196's pin was execute-authorized (owner-approved pin change of 2026-12-16, "Then start SQL 196 in production", #2470, after the
// read-only production inspect SSM f445cc3a recorded as its pre-state (every object of the file absent), the guarded staging apply
// run 49583948109 from the same pre-state) until its record-and-retire change after its 2026-12-16 apply ("Merge the SQL 196 pin and apply it").
// SQL 197's pin was execute-authorized (owner-approved pin change of 2026-12-17, "Start the production steps", #2539, after the
// read-only production inspect SSM 25c4bf44 recorded as its pre-state (SQL 196's claim in place), the guarded staging apply
// run 50075611160 from the same pre-state) until its record-and-retire change after its 2026-12-17 apply ("Apply SQL 197 and SQL 198 to production").
// SQL 198's pin was execute-authorized (owner-approved pin change of 2026-12-17, "Start the production steps", #2540, after the read-only
// production inspect SSM 25c4bf44 recorded as its pre-state (SQL 120's three send fee functions, the two columns absent), the guarded
// staging apply run 50095621430 from the same pre-state) until its record-and-retire change after its 2026-12-17 apply ("Apply SQL 197
// and SQL 198 to production"), which ran after the production API rebuild carrying moov-send.mjs (PR #2528).
// SQL 200's pin was execute-authorized (owner-approved pin change of 2026-12-18, "Yes" to opening the SQL 200 production pin PR, #2562,
// after the read-only production inspect SSM 1e0be375 recorded as its pre-state (every object of the file absent), the guarded staging
// apply run 50197889133 from the same pre-state) until its record-and-retire change after its 2026-12-18 apply ("Yes").
// SQL 199's pin was execute-authorized (owner-approved pin change of 2026-12-18, "Yes, open the SQL 199 pin PR", #2568, after the
// read-only production inspect SSM dd94f37b recorded as its pre-state (SQL 197's claim, every new object of the file absent), the guarded
// staging apply run 50149355942 from the same pre-state) until its record-and-retire change after its 2026-12-18 apply ("Yes").
// SQL 201's pin was execute-authorized (owner-approved pin change of 2026-12-18, "Yes" to opening the SQL 201 production pin PR, #2588, after
// the read-only production inspect SSM f509c3d8 recorded as its pre-state (the function absent, checkalt_error_attempts_in_window 1),
// the guarded staging apply run 50369228292 from the same catalog pre-state) until its record-and-retire change of 2026-12-30 after its 2026-12-18 apply.
// SQL 203's pin was execute-authorized (owner-approved pin change of 2026-12-19, "Yes" to starting the SQL 203 production steps, #2615,
// after the read-only production inspect SSM 751552cd recorded as its pre-state (the function absent), the guarded staging apply run
// 50494297771 from the same pre-state) until its record-and-retire change after its 2026-12-19 apply ("READ_PARTNER_PAYMENT_ACCOUNT").
// SQL 202's pin was execute-authorized (owner-approved pin change of 2026-12-19, "Yes" to running the read-only SQL 202 production
// inspect and opening the production pin PR, #2620, after the read-only production inspect SSM 657938f1 recorded as its pre-state (the
// tables and functions absent), the guarded staging apply run 50435533670 from the same pre-state) until its record-and-retire change
// after its 2026-12-19 apply ("Run the SQL 202 production apply, CONNECT_CLAIMTITAN").
// SQL 204's pin was execute-authorized (owner-approved pin change of 2026-12-20, "Yes" to opening the SQL 204 production pin PR, #2653,
// after the read-only production inspect SSM a8395d2b recorded as its pre-state (the table, trigger and functions absent), the guarded
// staging apply run 50633411233 from the same pre-state) until its record-and-retire change after its 2026-12-20 apply ("Yes").
// SQL 205's pin was execute-authorized (owner-approved pin change of 2026-12-21, "Open production pin PR", #2691, after the
// read-only production inspect SSM 85e03acb recorded as its pre-state (the two functions absent), the guarded staging apply run 50885773000
// from the same pre-state) until its record-and-retire change after its 2026-12-21 apply ("Apply SQL 205 now").
// SQL 207's pin was execute-authorized (owner-approved pin change of 2026-12-22, "Open production pin PR", #2711, after the
// read-only production inspect SSM 275e9617 recorded as its pre-state (the table, policy and function absent), the guarded staging
// apply run 51062406408 from the same pre-state) until its record-and-retire change after its 2026-12-22 apply ("Apply SQL 207 now").
// SQL 209's pin was execute-authorized (owner-approved pin change of 2026-12-27, after the read-only production inspect SSM 564cba33
// recorded as its pre-state (everything it creates absent), the guarded staging apply run 51227498027 from the same pre-state) until
// its record-and-retire change after its 2026-12-27 apply.
// SQL 211's pin was execute-authorized (owner-approved pin change of 2026-12-29, after the read-only production inspect SSM b37483b5
// recorded as its pre-state (the function absent, checkalt_refused_attempts_in_window 1), the guarded staging apply run 52634978920
// from the same catalog pre-state) until its record-and-retire change after its 2026-12-29 apply.
const EXECUTE_AUTHORIZED = Object.freeze([]);
// SQL 95's and SQL 99's production applies of 2026-10-21 (main dcd865256) and SQL 106's and SQL 97's
// (main 7124a160b; both runs passed the SQL 106 workstream id), recorded in applied.
const APPLIED_2026_10_21 = Object.freeze({
  sql95: Object.freeze({ ssm: '2f1530c2-0cf9-42a9-8fef-685b5e83589a', run: '3b4fe182-94bd-494f-b411-af75f4f3ce92', one_use_id: 'sql95-prod-d04849eb-31b3-4657-a622-d0ffa030207d', workstream: 'prod-sql95-remove-freedom-claims-bridge-20261021', approval: 'apply SQL 97, 95 and 99 in production' }),
  sql99: Object.freeze({ ssm: 'fa655042-6ae1-41e6-96cc-a5b3ed61f4a8', run: 'bfb0c630-87a6-46f8-819d-4155a7b54640', one_use_id: 'sql99-prod-56ce276e-16ea-49c5-9d44-7746a5a9c673', workstream: 'prod-sql99-mortgage-desk-completion-messages-20261021', approval: 'apply SQL 97, 95 and 99 in production' }),
  sql106: Object.freeze({ ssm: '43070c9e-2bb5-4e49-80f3-97fe6f35e3d0', run: '0ae3e5dc-a34f-4799-ba75-d79a9b2ade28', one_use_id: 'sql106-prod-c994fcc1-bbff-414b-bfad-3b864d96d4a6', workstream: 'prod-sql106-financial-stepup-log-append-only-20261021', approval: 'apply SQL 106 and SQL 97 in production' }),
  sql97: Object.freeze({ ssm: '0a7a1b66-47c4-4fa8-8380-9b60296360f5', run: '9834d407-6758-486d-9f3f-bc85ec6e129f', one_use_id: 'sql97-prod-87263eb2-8523-4646-9a28-d7a4d22e38c8', workstream: 'prod-sql106-financial-stepup-log-append-only-20261021', approval: 'apply SQL 106 and SQL 97 in production' }),
  // SQL 108's production apply of 2026-10-21 (main 970d514bc).
  sql108: Object.freeze({ ssm: '9b6a1df3-6146-464e-9f37-995faaf739e0', run: 'ee45c3a0-71d6-4821-952b-5c92c0e706b5', one_use_id: 'sql108-prod-aa304e1f-6e2d-4e90-900d-99207be30bd6', workstream: 'prod-sql108-check-intake-items-funds-type-values-20261021', approval: 'apply SQL 108 in production' }),
  // SQL 109's production apply of 2026-10-21 (main 513585432).
  sql109: Object.freeze({ ssm: '5da87122-dc6b-4e08-b799-1abc17ee14eb', run: '6a7ba5c9-98f6-44e8-958d-fd3292a3f96d', one_use_id: 'sql109-prod-40ec7c00-60a0-4825-9129-66f43914c3ba', workstream: 'prod-sql109-moov-transfer-webhook-status-20261021', approval: 'apply SQL 109 in production' }),
  // SQL 110's production apply of 2026-10-22 (main e29b971fb), kept with the 2026-10-21 ones.
  sql110: Object.freeze({ ssm: 'dff74531-5a77-4f17-9027-e927f7f10644', run: '04f2dadf-1866-492e-a9e9-d301a2766b2b', one_use_id: 'sql110-prod-a04eae17-2564-42ba-87a1-51bc200582ff', workstream: 'prod-sql110-homeowner-preclaim-links-20261022', approval: 'apply SQL 110 in production' }),
  // SQL 116's production apply of 2026-10-26 (main f403dbdfd), kept with the 2026-10-21 ones.
  sql116: Object.freeze({ ssm: '8a72e2fc-c769-4ebf-9f00-64feb23d1df4', run: 'c415fcce-e3ac-4b65-9312-61763899f9b1', one_use_id: 'sql116-prod-95c04535-a6bc-4311-9ac5-50422f3cd1e6', workstream: 'prod-sql116-moov-onboarding-profile-industry-20261026', approval: 'apply SQL 116 in production' }),
  // SQL 115's production apply of 2026-10-27 (main 40678dc44), after SQL 119's.
  sql115: Object.freeze({ ssm: 'bf96510f-4f95-42d5-974b-cf99d9a952ac', run: '250cdbb8-0e46-42c8-a4a8-4a9a646ff07a', one_use_id: 'sql115-prod-2ee1c7dd-6d5b-4f25-a4ce-19a1a64be13e', workstream: 'prod-sql115-provider-stakeholder-one-partner-payout-20261027', approval: 'AWS reconnected, apply SQL 115 in production' }),
  // SQL 119's production apply of 2026-10-27 (main a01deea9b).
  sql119: Object.freeze({ ssm: '2a047b4d-b43b-45c4-8152-1bd4372daed9', run: '924b34f9-4fc6-446f-9190-e4bd9529cac8', one_use_id: 'sql119-prod-ffb5846b-682d-400b-8b49-323215e196f5', workstream: 'prod-sql119-provider-stakeholder-sync-acl-20261027', approval: 'Apply in production: SQL 119 first, then SQL 115' }),
  // SQL 120's production apply of 2026-10-27 (main 3a8a9993a), the bundle prod-sql120-usage-events-20261027.
  sql120: Object.freeze({ ssm: '0c164128-b7cb-4e42-b1a4-28c3fa42d7eb', run: '9e8ff872-d8d6-4bc0-822f-c942b3aa944b', one_use_id: 'sql120-prod-8cf035b2-f369-4624-b8c4-ae42c25182d8', workstream: 'prod-sql120-usage-events-20261027', approval: 'Approve bundle prod-sql120-usage-events-20261027. Apply SQL 120 in production. DEPLOY WEBSITE TO PRODUCTION' }),
  // SQL 121's production apply of 2026-10-27 (main 42fcad7a8), on the owner's "then apply SQL 121 in production".
  sql121: Object.freeze({ ssm: '6bfda4a6-1583-4343-af86-ebf157239760', run: '0ba96971-f1e3-4d58-be57-9d6719336fb0', one_use_id: 'sql121-prod-f4045b78-51ff-401b-8ad0-292250ce6bbd', workstream: 'prod-sql121-cash-jobs-grants-20261027', approval: 'then apply SQL 121 in production' }),
  // SQL 122's production apply of 2026-10-28 (main 1a62fa3b6), on the owner's "then apply SQL 122 in production".
  sql122: Object.freeze({ ssm: 'e01f11f2-00af-428b-aea7-748dd46ec1f1', run: '4ec757d1-4d6e-4cc1-be58-66649473fb50', one_use_id: 'sql122-prod-04cab2ce-4698-42da-ab63-738713aa171e', workstream: 'prod-sql122-mortgage-desk-return-to-tenant-20261028', approval: 'then apply SQL 122 in production' }),
  // SQL 123's production apply of 2026-10-28 (main db7c45996), on the owner's "merge 1335 when green and apply SQL 123 into production".
  sql123: Object.freeze({ ssm: '7d9785a9-224d-43b1-bd5a-1fd2d4476000', run: '6860d7bc-6056-4e3f-b27e-723ef4deb153', one_use_id: 'sql123-prod-7dfc5f23-6995-4c65-964f-0f4df8ba9ae7', workstream: 'prod-sql123-checkalt-deposit-check-status-20261028', approval: 'merge 1335 when green and apply SQL 123 into production' }),
  // SQL 124's production apply of 2026-10-28 (main b458e9510), on the owner's "apply SQL 124 into production".
  sql124: Object.freeze({ ssm: '35de8528-5a59-4202-b12e-43ba87fc576e', run: '4b59c99e-5c5b-44e5-9f03-a70562dbe3d5', one_use_id: 'sql124-prod-c1fb8164-b9cc-4604-96d4-519c1ae524b2', workstream: 'prod-sql124-mortgage-desk-signature-and-reads-20261028', approval: 'apply SQL 124 into production' }),
  // SQL 125's production apply of 2026-10-29 (main 1cc173787), on the owner's "apply SQL 125 in production after 1382 merges".
  // SQL 126's production apply of 2026-10-29 (main 67a0ed214), on the owner's "apply SQL 126 in production".
  sql126: Object.freeze({ ssm: '9edcb2f7-365f-47cb-a395-17d033b4e179', run: '423ed639-30de-4aa0-99a0-981f1aeeb8a6', one_use_id: 'sql126-prod-04d193c4-cf33-4b78-9510-4cc0b643de2b', workstream: 'prod-sql126-definer-reads-caller-gates-20261029', approval: 'apply SQL 126 in production' }),
  sql125: Object.freeze({ ssm: '31ecaddd-b118-4239-a9e8-fb6e1c461db1', run: '9e5a075d-3813-4567-aa0a-71ff86cf916e', one_use_id: 'sql125-prod-20bfb375-3207-421e-8593-03552cb075db', workstream: 'prod-sql125-deposit-views-security-invoker-20261029', approval: 'apply SQL 125 in production after 1382 merges' }),
  // SQL 127's production apply of 2026-10-29 (main 025601432), on the owner's "apply SQL 127 into production".
  sql127: Object.freeze({ ssm: '8fb91070-b2d7-4584-a899-60afed92ebcc', run: 'd9f2fb05-303a-4623-9a5c-f50033a2757c', one_use_id: 'sql127-prod-d93ab5e1-e45b-4fd5-a145-3aea5fb94f3e', workstream: 'prod-sql127-homeowner-portal-signing-20261029', approval: 'apply SQL 127 into production' }),
  // SQL 128's production apply of 2026-10-30 (main b7a4b3409), on the owner's "apply SQL 128 in production".
  sql128: Object.freeze({ ssm: 'e9e25699-8a3f-4349-b5d5-cc8d5964d41e', run: '309640f4-ba8c-4e7e-aed1-a7b75ec63916', one_use_id: 'sql128-prod-39880651-2b89-4961-9c90-0d45497e461e', workstream: 'prod-sql128-contractor-verification-from-compliance-20261030', approval: 'apply SQL 128 in production' }),
  // SQL 130's production apply of 2026-10-30 (main e84fb3684), on the owner's "apply SQL 130 in production".
  sql130: Object.freeze({ ssm: 'e37e683c-98ed-417e-9caf-9e74dc121d51', run: 'a682df1c-5853-43d4-8d92-dd6641674431', one_use_id: 'sql130-prod-4da47b86-1f88-4ecc-920e-d5ccb1d71744', workstream: 'prod-sql130-financial-totp-rate-limit-code-check-no-public-20261030', approval: 'apply SQL 130 in production' }),
  // SQL 131's production apply of 2026-10-30 (main 546dd7cb8), on the owner's "apply SQL 131 in production".
  sql131: Object.freeze({ ssm: 'decffaaa-25d2-4665-b6ee-f243fe459062', run: '5e1711ea-5181-42f7-83a4-cd340a50641a', one_use_id: 'sql131-prod-b8182ca6-f99b-4695-b930-b36a9b94f1a5', workstream: 'prod-sql131-financial-totp-functions-no-public-20261030', approval: 'apply SQL 131 in production' }),
  // SQL 132's production apply of 2026-10-30 (main d5780e105), on the owner's "apply SQL 132 in production".
  sql132: Object.freeze({ ssm: 'e3234a9c-ad40-4a13-9078-58a5b1872a35', run: 'aba09b96-f0fc-48c9-94dd-175f45ad638d', one_use_id: 'sql132-prod-47a4dc32-bbc2-428b-91a1-5418e1bd90f0', workstream: 'prod-sql132-financial-totp-code-check-lockout-20261030', approval: 'apply SQL 132 in production' }),
  // SQL 133's production apply of 2026-10-31 (main d0ac2e079), on the owner's "apply SQL 133 in production".
  sql133: Object.freeze({ ssm: '8bfa1019-ce57-452a-a537-000162bb5485', run: '45f0bf20-56a7-4573-ad09-d88d98bbacb3', one_use_id: 'sql133-prod-7674d0c2-88de-407c-8a8a-dc091399ed85', workstream: 'prod-sql133-financial-totp-admin-reset-20261031', approval: 'apply SQL 133 in production' }),
  // SQL 134's production apply of 2026-10-31 (main 60ebc82c2), on the owner's "apply SQL 134 in production".
  sql134: Object.freeze({ ssm: 'd709209e-4873-4d95-aa22-35e49b02472c', run: 'cab03139-9b20-4a34-9773-6aeb3145b971', one_use_id: 'sql134-prod-c44fcefe-878b-4a63-9819-8898861cce64', workstream: 'prod-sql134-loss-draft-escrow-write-grants-20261031', approval: 'apply SQL 134 in production' }),
  // SQL 137's production apply of 2026-11-01 (main e8ef1f52d), on the owner's "apply SQL 137 in production".
  sql137: Object.freeze({ ssm: '217d0d6a-c505-40ff-9808-12f9bf21ccba', run: 'a7cd33a1-855c-43f4-aa52-58f196dea7cc', one_use_id: 'sql137-prod-bff421b2-1636-4a3e-9a71-bc51f7157b49', workstream: 'prod-sql137-platform-owner-identity-20261101', approval: 'apply SQL 137 in production' }),
  // SQL 138's production apply of 2026-11-01 (main 10a8cd68c), on the owner's "apply SQL 138 in production".
  sql138: Object.freeze({ ssm: 'baf10f52-3883-4261-babc-667e0cdf1b2b', run: 'b3e76f4b-510f-4340-84c9-1a01cb3a48c4', one_use_id: 'sql138-prod-77b84091-f40c-4762-ba16-e4b192825b00', workstream: 'prod-sql138-payee-setup-link-closed-20261101', approval: 'apply SQL 138 in production' }),
  // SQL 139's production apply of 2026-11-02 (main 4ca522a24), on the owner's "apply SQL 139 in production".
  sql139: Object.freeze({ ssm: '4d608cbc-a23a-40d6-8b33-7b08992f0847', run: '13ba0ae8-454d-45a3-b712-abd392662cad', one_use_id: 'sql139-prod-aa1f80e5-958e-414e-8987-271e20846eac', workstream: 'prod-sql139-billing-write-policy-20261102', approval: 'apply SQL 139 in production' }),
  // SQL 140's production apply of 2026-11-02 (main 675458dea), on the owner's "apply SQL 140 in production".
  sql140: Object.freeze({ ssm: '9fab01de-bd6c-4cfc-a3ff-35155be346f3', run: '5ca07ccf-fac8-47df-a3a2-e7b1ecdaa99a', one_use_id: 'sql140-prod-89171939-44dc-469d-b86a-48f616bfe652', workstream: 'prod-sql140-wallet-funding-write-grants-20261102', approval: 'apply SQL 140 in production' }),
  // SQL 142's production apply of 2026-11-05 (main 2284a5e77), on the owner's "apply SQL 142 in production".
  sql142: Object.freeze({ ssm: '9162c542-13a6-4a2b-8aa7-336a355edef5', run: 'd1a23219-f0c1-4a9b-92bd-4694b99e1d9f', one_use_id: 'sql142-prod-4ba0d62c-0745-4a88-b2f8-4dafb53617e9', workstream: 'prod-sql142-mortgage-companies-tenant-admin-20261105', approval: 'apply SQL 142 in production' }),
  // SQL 143's production apply of 2026-11-05 (main 5446fd292), on the owner's "apply SQL 143 in production".
  sql143: Object.freeze({ ssm: 'fecb38b8-9305-41e2-a44b-6e3a0a928f06', run: '2bdbab74-39ad-46a1-8371-f51ce6c532c0', one_use_id: 'sql143-prod-f74ec3d8-c8f5-413b-aef3-ea69b54c7155', workstream: 'prod-sql143-mortgage-companies-member-delete-unused-20261105', approval: 'apply SQL 143 in production' }),
  // SQL 144's production apply of 2026-11-07 (main a3a4bbdf7), on the owner's "apply SQL 144 in production".
  sql144: Object.freeze({ ssm: '0f602899-55d7-4e1b-a842-4fae04f72013', run: '2c228f5d-61f1-4e91-9268-ea906d5cce3d', one_use_id: 'sql144-prod-254be0ae-db3c-4fbe-bd20-dafba25bb7ef', workstream: 'prod-sql144-tenant-incoming-transfers-20261107', approval: 'apply SQL 144 in production' }),
  // SQL 145's production apply of 2026-11-07 (main fda298fa3), on the owner's "apply SQL 145 in production".
  sql145: Object.freeze({ ssm: '937dcbbd-13f5-4f27-8a27-c522bbd34813', run: '8d17051e-163f-43c6-a2d7-0f174fb6c2dd', one_use_id: 'sql145-prod-4c3e24cf-8250-4e96-bf49-b8121ca5b8bd', workstream: 'prod-sql145-platform-owner-billing-collection-leg-20261107', approval: 'apply SQL 145 in production' }),
  // SQL 146's production apply of 2026-11-07 (main 83d649ebd), on the owner's "apply SQL 146 in production".
  sql146: Object.freeze({ ssm: '63e932ed-022b-4286-b900-220d09b2733a', run: 'f405fe8f-6b4c-4a15-86e6-b4de25e013f1', one_use_id: 'sql146-prod-25d04563-c33f-49fa-a9b5-21d3db7316e5', workstream: 'prod-sql146-moov-status-catch-up-writes-20261107', approval: 'apply SQL 146 in production' }),
  // SQL 147's production apply of 2026-11-10 (main c80bfff4b), on the owner's "apply SQL 147 in production".
  sql147: Object.freeze({ ssm: '746d8c0b-fa12-484a-bcc5-fc00260d55d1', run: '0ca1d312-a5a4-4671-a1fa-cda94a5f8c53', one_use_id: 'sql147-prod-f6fa5c00-7940-4534-8cc4-00b942e6841a', workstream: 'prod-sql147-external-disbursement-record-20261110', approval: 'apply SQL 147 in production' }),
  // SQL 148's production apply of 2026-11-10 (main eb8e1afc2), on the owner's "merge it when green and apply SQL 148 in production".
  sql148: Object.freeze({ ssm: 'a07ba9a4-3fbf-4e85-8cc4-d93336c93c23', run: 'd727eb12-20f9-49a7-9c14-072b570740a5', one_use_id: 'sql148-prod-6de10e9e-b0a4-428a-af04-467d4e9664b1', workstream: 'prod-sql148-second-mortgagee-link-20261110', approval: 'merge it when green and apply SQL 148 in production' }),
  // SQL 150's production apply of 2026-11-11 (main d3103952f), on the owner's "merge it when green and apply SQL 150 in production".
  sql150: Object.freeze({ ssm: '50126850-40cf-4f2f-98de-479e9319f552', run: '8be4fdca-7282-4802-87ca-1eca97197648', one_use_id: 'sql150-prod-c6158d19-21ae-44e8-8ea2-48b509a4fb66', workstream: 'prod-sql150-external-disbursement-up-to-check-amount-20261111', approval: 'merge it when green and apply SQL 150 in production' }),
  // SQL 152's production apply of 2026-11-11 (main b5a354925), on the owner's "merge it when green and apply SQL 152 in production".
  sql152: Object.freeze({ ssm: 'cae61362-0534-417e-b45c-a8d6175ce3a2', run: '02469480-67b5-4d0c-b451-12b1ad103907', one_use_id: 'sql152-prod-a441e0c6-5be7-468e-b45a-5ea23bd1ba89', workstream: 'prod-sql152-invoice-and-failed-deposit-fees-20261111', approval: 'merge it when green and apply SQL 152 in production' }),
  // SQL 76's production apply of 2026-11-11 (main 3f7d1cf43), on the owner's "merge 1775 when green and apply SQL 76 in production".
  sql76: Object.freeze({ ssm: '11317599-23d1-41cc-a773-0e53aace237f', run: '7eb98231-35af-4ef3-a705-912f9208ed80', one_use_id: 'sql76-prod-9b8d5c5c-6058-4606-b733-0a46bbe7dd73', workstream: 'prod-sql76-tenant-partnership-consent-20261111', approval: 'merge 1775 when green and apply SQL 76 in production' }),
  // SQL 154's production apply of 2026-11-11 (main 863b52230), on the owner's "merge 1780 when green and apply SQL 154 in production".
  sql154: Object.freeze({ ssm: 'ca26f381-f12f-41c8-a31e-2313a1a4c18b', run: 'eb19b5c7-9cd9-4925-b7d5-4dbb8f22058a', one_use_id: 'sql154-prod-deb5606d-8db0-4497-b46d-40016aa8b90b', workstream: 'prod-sql154-tenant-starter-package-20261111', approval: 'merge 1780 when green and apply SQL 154 in production' }),
  // SQL 156's production apply of 2026-11-11 (main e75dc0170), on the owner's "record the SQL 156 production pin, merge it when green, and apply SQL 156 in production".
  sql156: Object.freeze({ ssm: '0554bc94-f383-4aee-a024-24f4458a00f3', run: 'f0c507b1-1faa-4dab-a9c5-10081449934c', one_use_id: 'sql156-prod-1fa3128a-6a6d-4f48-9570-79fc0f4b2876', workstream: 'prod-sql156-mortgage-desk-shared-check-library-20261111', approval: 'record the SQL 156 production pin, merge it when green, and apply SQL 156 in production' }),
  // SQL 153's production apply of 2026-11-12 (main 6e07b0e12), on the owner's "apply SQL 153 in production".
  sql153: Object.freeze({ ssm: '1051cd92-cbda-43ec-bf8d-e8905f22727a', run: '3b141a01-2675-404b-ae40-374927fa272a', one_use_id: 'sql153-prod-5e0bfc05-c697-474c-8a9f-96077c325144', workstream: 'prod-sql153-second-mortgagee-fee-20261112', approval: 'apply SQL 153 in production' }),
  // SQL 158's production apply of 2026-11-12 (main d76788146), on the owner's "record the SQL 158 production pin, merge it when green, and apply SQL 158 in production".
  sql158: Object.freeze({ ssm: '2e121d9e-c29a-4b16-b53f-1802b75dcafe', run: 'f52b9f83-66fa-4e26-bd38-c362e7151aa2', one_use_id: 'sql158-prod-f38f625c-c0b7-4e46-9757-4d2eb55340a2', workstream: 'prod-sql158-mortgage-desk-oversight-and-agent-notes-20261112', approval: 'record the SQL 158 production pin, merge it when green, and apply SQL 158 in production' }),
  // SQL 159's production apply of 2026-11-12 (main 32022c676), on the owner's "apply SQL 159 in production".
  sql159: Object.freeze({ ssm: '55844713-816d-4a6e-a365-96db7cf61af3', run: '8380da36-7587-4cf3-9083-4f9ae251f379', one_use_id: 'sql159-prod-a555299d-2bf6-42dc-9f08-4346756fdbc0', workstream: 'prod-sql159-homeowner-intro-select-20261112', approval: 'apply SQL 159 in production' }),
  // SQL 162's production apply of 2026-11-13 (main 96d07d82b), on the owner's "apply SQL 162 in production".
  sql162: Object.freeze({ ssm: '92eafa26-5f02-4067-b25e-b93671aafb18', run: 'cca765e1-3982-4730-ae5d-0aa628996648', one_use_id: 'sql162-prod-ec7d0c08-11cd-43b0-9eb7-84442936a1f8', workstream: 'prod-sql162-shared-check-source-sends-20261113', approval: 'apply SQL 162 in production' }),
  // SQL 163's production apply of 2026-11-13 (main 46be82c54), on the owner's "apply SQL 163 in production".
  sql163: Object.freeze({ ssm: '7ac690d7-02c5-4d2b-8615-4fb60ae9fea8', run: 'ff02a75e-8eb6-4dbb-8135-eca122148c01', one_use_id: 'sql163-prod-3abeb1bd-42b2-4f37-827e-c692bf050c59', workstream: 'prod-sql163-desk-check-timeline-link-20261113', approval: 'apply SQL 163 in production' }),
  // SQL 164's production apply of 2026-11-13 (main 6aad11866), on the owner's "apply SQL 164 in production".
  sql164: Object.freeze({ ssm: 'c4d275ae-bcc2-433d-a3a8-b0b4ea4f69fe', run: '28c84f38-fc0c-46c5-92f3-3a2b804b5316', one_use_id: 'sql164-prod-af0dec90-8a2c-48bf-887f-7afc95cfb20f', workstream: 'prod-sql164-wallet-withdraw-leg-limits-20261113', approval: 'apply SQL 164 in production' }),
  // SQL 141's production apply of 2026-11-13 (main c915334e1), on the owner's "apply SQL 141 in production".
  sql141: Object.freeze({ ssm: 'e0a2b83b-5833-4bcd-89fa-ea519691e93c', run: '176f296c-ad68-4139-92d9-9f9ced92c6b5', one_use_id: 'sql141-prod-99d99810-c923-41ac-838d-78b5a86b3acc', workstream: 'prod-sql141-permanent-vendor-payees-20261113', approval: 'apply SQL 141 in production' }),
  // SQL 165's production apply of 2026-11-13 (main fe4dfa244), on the owner's "apply SQL 165 in production".
  sql165: Object.freeze({ ssm: '2e31f0c1-23d2-4947-8296-d6d66eaefdf8', run: '01fe9718-5448-4aab-b72f-07bb146cfcdf', one_use_id: 'sql165-prod-a2cab179-a04f-4f91-bba7-0f22b07e946c', workstream: 'prod-sql165-vendor-lookup-payroll-vendor-20261113', approval: 'apply SQL 165 in production' }),
  // SQL 160's production apply of 2026-11-14 (main 394e0349e), on the owner's "apply SQL 160 in production".
  sql160: Object.freeze({ ssm: '3d189bad-52e1-4d49-adae-c5e59b4c98de', run: '8278c975-b6d9-47c3-ad4b-b8c959e0dd88', one_use_id: 'sql160-prod-2d7a7cac-3d44-4393-813b-f96a6c2ec9e2', workstream: 'prod-sql160-no-additional-check-fee-20261114', approval: 'apply SQL 160 in production' }),
  // SQL 166's production apply of 2026-11-14 (main d8da56bac), on the owner's "apply SQL 166 and SQL 167 in production".
  sql166: Object.freeze({ ssm: 'a4f2aed0-51ce-4444-8387-1fff041fd4ef', run: 'cca3fb1a-8d24-45b5-838d-5ec0e2e73bfd', one_use_id: 'sql166-prod-9a437e99-306b-46b6-968e-2a0cb7cca1ec', workstream: 'prod-sql166-desk-set-monitoring-20261114', approval: 'apply SQL 166 and SQL 167 in production' }),
  // SQL 167's production apply of 2026-11-14 (main d8da56bac), on the owner's "apply SQL 166 and SQL 167 in production".
  sql167: Object.freeze({ ssm: '83892c35-edaf-404f-b9cd-d14cecf50a55', run: 'f2e0b482-129c-44fa-9597-b0cdc404d9b3', one_use_id: 'sql167-prod-a0a99ec5-74aa-472f-ad05-d8922b4d240e', workstream: 'prod-sql167-claim-ledger-relink-20261114', approval: 'apply SQL 166 and SQL 167 in production' }),
  // SQL 168's production apply of 2026-11-16 (main e81328645), on the owner's "apply SQL 168 in production ROUTE_NEW_CHECK_TO_SAME_MORTGAGE_AGENT".
  sql168: Object.freeze({ ssm: '6781f116-8801-4164-a110-80ccbcb8f437', run: '14532473-eb26-43de-b552-be5def063452', one_use_id: 'sql168-prod-c1d1978f-d118-4880-a015-e43aa0743d52', workstream: 'prod-sql168-desk-same-agent-20261116', approval: 'apply SQL 168 in production ROUTE_NEW_CHECK_TO_SAME_MORTGAGE_AGENT' }),
  // SQL 169's production apply of 2026-11-16 (main 6641007ab), on the owner's "apply SQL 169 in production KEEP_CHARGES_WHEN_CHECK_IS_DELETED".
  sql169: Object.freeze({ ssm: '9c92cb54-fc92-47b0-9fa1-cb7764b2f992', run: 'd64ba504-e0e3-42ea-92d4-57ae4af26008', one_use_id: 'sql169-prod-91223610-db3b-4249-b7b3-59502f378d5d', workstream: 'prod-sql169-keep-charge-on-delete-20261116', approval: 'apply SQL 169 in production KEEP_CHARGES_WHEN_CHECK_IS_DELETED' }),
  // SQL 170's production apply of 2026-11-19 (main 7d5278074), on the owner's "apply SQL 170 in production SHOW_ENDORSEMENT_EMAIL_STATUS".
  sql170: Object.freeze({ ssm: 'd3acdfce-755f-498c-9d88-d35fa645b43e', run: 'ec7cfd44-a912-49c9-b908-0c4b0269c201', one_use_id: 'sql170-prod-0c205621-fa88-41f5-9903-b12cd1465b28', workstream: 'prod-sql170-endorsement-email-status-20261119', approval: 'apply SQL 170 in production SHOW_ENDORSEMENT_EMAIL_STATUS' }),
  // SQL 171's production apply of 2026-11-19 (main d3bd9476f), on the owner's "REGISTER_PHONES_FOR_PUSH_NOTIFICATIONS".
  sql171: Object.freeze({ ssm: '64a77757-c18c-4b10-bdfe-b0555632e893', run: '6a62cd62-ede8-40bf-a096-3ba44bdd9fbe', one_use_id: 'sql171-prod-19a5dee9-0cde-4c6b-833d-b7754cecd65a', workstream: 'prod-sql171-device-push-tokens-20261119', approval: 'REGISTER_PHONES_FOR_PUSH_NOTIFICATIONS' }),
  // SQL 172's production apply of 2026-11-23 (main 25b6c54ce), on the owner's "SHOW_ENDORSEMENT_EMAIL_OPENED_AND_CLICKED".
  sql172: Object.freeze({ ssm: 'a071df6d-ac5d-42fc-a10c-5acd8e6e6d0b', run: '3f8c6c95-03dd-4a03-82c2-343480bf62a4', one_use_id: 'sql172-prod-9684d2f2-1fdb-4fb9-be08-d833dcfd09ad', workstream: 'prod-sql172-endorsement-email-engagement-20261123', approval: 'SHOW_ENDORSEMENT_EMAIL_OPENED_AND_CLICKED' }),
  // SQL 174's production apply of 2026-11-24 (main 9f27b726e), on the owner's "RESET_STRANDED_CHECKALT_ATTEMPT".
  sql174: Object.freeze({ ssm: '8f263b21-5dad-48e4-8b22-bf80f7c28a3f', run: '7d96c221-9353-4bdb-8802-e0c0adef9028', one_use_id: 'sql174-prod-56fbe756-0cad-4be8-98d4-1959e1d91866', workstream: 'prod-sql174-checkalt-reset-20261124', approval: 'RESET_STRANDED_CHECKALT_ATTEMPT' }),
  // SQL 180's production apply of 2026-12-05 (main 9108287ee), on the owner's "Run the SQL 180 production apply, NAME_PUSH_NOTIFICATIONS".
  sql180: Object.freeze({ ssm: 'e3ec5056-58fd-49a7-b085-6534de0e63ac', run: '0ad783c7-381e-47f3-84bf-90a084db9c66', one_use_id: 'sql180-prod-4127d33e-f895-40df-a652-07124cfc8bf0', workstream: 'prod-sql180-push-notification-names-20261205', approval: 'Run the SQL 180 production apply, NAME_PUSH_NOTIFICATIONS' }),
  // SQL 185's production apply of 2026-12-07 (main 9644accee), on the owner's "Run the SQL 185 production apply, ADD_LOSS_DRAFT_INSPECTION_PROGRESS_GRANTS".
  sql185: Object.freeze({ ssm: 'd7f3484a-ecf6-4a94-92a8-2ea7ff7fa76e', run: '6019afd4-ba51-4c98-8131-ad1039090667', one_use_id: 'sql185-prod-0150ec53-b192-4dfb-994b-22137ccad550', workstream: 'prod-sql185-loss-draft-inspection-progress-grants-20261207', approval: 'Run the SQL 185 production apply, ADD_LOSS_DRAFT_INSPECTION_PROGRESS_GRANTS' }),
  // SQL 187's production apply of 2026-12-08 (main 9376da673), on the owner's "Run the SQL 187 production apply".
  sql187: Object.freeze({ ssm: '5c3d07ea-0973-4057-b751-5dba1dbea099', run: 'c19da6d2-92d9-4aa5-946f-8c40c0b0bcb8', one_use_id: 'sql187-prod-8a874ebe-2193-4b9b-8bf0-408a5f74d1c3', workstream: 'prod-sql187-partner-api-connections-20261208', approval: 'Run the SQL 187 production apply' }),
  // SQL 192's production apply of 2026-12-14 (main c83a124a), on the owner's "Yes" to "Do you want me to run the SQL 192 production apply?".
  // SQL 199's production apply of 2026-12-18 (main dedcf966), on the owner's "Yes" to "Do you approve the SQL 199 change on the production database?".
  sql199: Object.freeze({ ssm: '2cc5e984-42d1-4ae0-8a47-0aa19875c9bc', run: 'a405d0ac-8ea2-4cc6-82f2-6f11f7cfff42', one_use_id: 'sql199-prod-244eabc8-2d65-4ae9-80df-335b51b60215', workstream: 'prod-sql199-wallet-topup-20261218', approval: 'Yes' }),
  // SQL 200's production apply of 2026-12-18 (main 977dcc66), on the owner's "Yes" to "Do you approve the SQL 200 change on the production database?".
  sql200: Object.freeze({ ssm: '5ce8bf15-dc38-4506-811e-b9f35b9b5a63', run: '27f7667f-4965-4ca3-bfe0-e17f88eb3879', one_use_id: 'sql200-prod-54a5ecc8-9d54-41f5-bc62-58532a73a76c', workstream: 'prod-sql200-procore-project-links-20261218', approval: 'Yes' }),
  // SQL 201's production apply of 2026-12-18 (main d039d603), on the owner's "yes, start the runner and run the production apply".
  sql201: Object.freeze({ ssm: 'cb9bd66f-fb6e-4d98-a5c4-0ca3911c510a', run: '6c9efc95-ca22-4614-ac5a-ee00659d8c2d', one_use_id: 'sql201-prod-d9702f42-f0ab-4e91-8d7e-ca8e30a458c2', workstream: 'prod-sql201-checkalt-reset-error-attempt-20261218', approval: "yes, start the runner and run the production apply" }),
  // SQL 204's production apply of 2026-12-20 (main 1ba534d9), on the owner's "Yes" to "Should I run the SQL 204 production apply: ...?".
  sql204: Object.freeze({ ssm: '844d1678-f54b-43c0-b341-4f1bce15b29d', run: '5c920a30-4ea9-4fef-bfca-4ba3d2af5d56', one_use_id: 'sql204-prod-5b3fb833-5200-41c0-9309-06fcfa5a093b', workstream: 'prod-sql204-claimtitan-note-outbox-20261220', approval: 'Yes' }),
  // SQL 207's production apply of 2026-12-22 (main 2b98d3ef), on the owner's "Apply SQL 207 now".
  sql207: Object.freeze({ ssm: 'e15e89e3-2a25-43ef-bb3a-62e319f47b2d', run: 'f6fc4e26-e63e-49b1-8b96-89ac555026db', one_use_id: 'sql207-prod-b2f7dd60-41d1-49a1-a288-c9702690f71c', workstream: 'prod-sql207-claimtitan-refresh-fields-20261222', approval: 'Apply SQL 207 now' }),
  // SQL 209's production apply of 2026-12-27 (main 3474b66a), on the owner's "Yes and what else can we build for Zapier".
  sql209: Object.freeze({ ssm: '59fe192c-3335-405e-bfaf-9c0c667e60d6', run: '7a3a465e-86c4-44a0-9e2f-9c4d5c9186b0', one_use_id: 'sql209-prod-77718928-1cfc-4430-9dda-c0800d26dcfa', workstream: 'prod-sql209-partner-company-hooks-20261227', approval: 'Yes and what else can we build for Zapier' }),
  // SQL 211's production apply of 2026-12-29 (main a10782ae), on the owner's "yes, run the real unlock once it's merged".
  sql211: Object.freeze({ ssm: '7b53f4e3-2024-400a-bc0d-e95c36f25319', run: '0d21a76c-2509-4eb8-9bb8-17f5a9f31259', one_use_id: 'sql211-prod-251fcffc-0a8e-4f20-a108-92f212786657', workstream: 'prod-sql211-checkalt-reset-refused-attempt-20261229', approval: "yes, run the real unlock once it's merged" }),
  // SQL 205's production apply of 2026-12-21 (main 7e42d595), on the owner's "Apply SQL 205 now".
  sql205: Object.freeze({ ssm: 'fc17e061-d5bc-4078-92c9-11d838dd917b', run: '9b147aa9-572e-4115-94be-9c25463edbc4', one_use_id: 'sql205-prod-6a730334-a90c-4fab-b956-a5c53520020f', workstream: 'prod-sql205-claimtitan-refresh-reads-20261221', approval: 'Apply SQL 205 now' }),
  // SQL 203's production apply of 2026-12-19 (main 2f927d98), on the owner's "READ_PARTNER_PAYMENT_ACCOUNT".
  sql203: Object.freeze({ ssm: 'fb171f9b-a259-4463-b472-64035ded2909', run: '28da1213-914e-4220-9555-81c06ede308c', one_use_id: 'sql203-prod-59a62946-bf59-475c-8587-ae5e0c62a1c6', workstream: 'prod-sql203-partner-payment-account-20261219', approval: 'READ_PARTNER_PAYMENT_ACCOUNT' }),
  // SQL 202's production apply of 2026-12-19 (main 781e433a), on the owner's "Run the SQL 202 production apply, CONNECT_CLAIMTITAN".
  sql202: Object.freeze({ ssm: '0ceb23a7-beba-47d8-b267-d033a030d0d2', run: '8507ce68-59aa-4701-bf76-100cad981e8c', one_use_id: 'sql202-prod-0273f1b2-df32-47e3-ace3-16edf3712f95', workstream: 'prod-sql202-claimtitan-connections-20261219', approval: 'Run the SQL 202 production apply, CONNECT_CLAIMTITAN' }),
  // SQL 198's production apply of 2026-12-17 (main 54d5b71d), on the owner's "Apply SQL 197 and SQL 198 to production".
  sql198: Object.freeze({ ssm: 'f51504b5-fc59-47f8-aedb-1d94a811c8a0', run: 'a388ebfc-7d2e-4a26-a8f8-4ef7e201d603', one_use_id: 'sql198-prod-ec41f767-3f0c-49cf-b1ac-82ace0343194', workstream: 'prod-sql198-standard-send-fee-20261217', approval: 'Apply SQL 197 and SQL 198 to production' }),
  // SQL 197's production apply of 2026-12-17 (main 54d5b71d), on the owner's "Apply SQL 197 and SQL 198 to production".
  sql197: Object.freeze({ ssm: 'e5c9bb8e-56b3-408d-b607-a8d4835cf50f', run: 'fe6bcc43-818d-4140-bfab-2d4456f2a3b0', one_use_id: 'sql197-prod-90469c9b-d231-43f5-940a-62adecbb4b70', workstream: 'prod-sql197-auto-payout-fallback-20261217', approval: 'Apply SQL 197 and SQL 198 to production' }),
  // SQL 196's production apply of 2026-12-16 (main 0ad6c8ab), on the owner's "Merge the SQL 196 pin and apply it".
  sql196: Object.freeze({ ssm: '2e6354f2-b760-40ab-bbc4-cc423dfb33a2', run: 'e6b2e0be-1d69-4c8b-a00f-40b394269e1c', one_use_id: 'sql196-prod-fd0ad755-7ac1-4529-91fe-281d79c4f017', workstream: 'prod-sql196-check-auto-payouts-20261216', approval: 'Merge the SQL 196 pin and apply it' }),
  // SQL 195's production apply of 2026-12-15 (main a5658511), on the owner's "Yes" to "Should I run the SQL 195 production apply now?".
  sql195: Object.freeze({ ssm: '2a40293c-8ca8-46f0-9e46-f91cdee72050', run: '11d28473-9af6-4cac-b062-7e6011a3ee5d', one_use_id: 'sql195-prod-17382ca8-0386-446b-aa00-2ae313bdf2c3', workstream: 'prod-sql195-auto-deposit-optin-20261215', approval: 'Yes' }),
  // SQL 194's production apply of 2026-12-14 (main 6fd8ef45), on the owner's "Yes" to "Should I run the SQL 194 production apply now?".
  sql194: Object.freeze({ ssm: '87af0216-532c-4b8f-b899-6bbac557da0d', run: '4ca4e876-cab2-4755-8d15-c3efcf014402', one_use_id: 'sql194-prod-e407c134-188c-492b-bba9-374d84235fd4', workstream: 'prod-sql194-review-fees-link-days-email-message-20261214', approval: 'Yes' }),
  // SQL 193's production apply of 2026-12-14 (main a06d0926), on the owner's "Run the SQL 193 production apply after merging".
  sql193: Object.freeze({ ssm: 'f5f987f6-e214-496a-85e4-51de12978f59', run: 'ec4d352a-a5aa-44d3-834b-9f11664ef901', one_use_id: 'sql193-prod-13467aaa-1f61-4531-8d39-6366047d113e', workstream: 'prod-sql193-endorsement-daily-reminders-20261214', approval: 'Run the SQL 193 production apply after merging' }),
  sql192: Object.freeze({ ssm: '69b1b7cb-c24a-45bf-8069-8ca8b93faeb2', run: '74ada83f-5433-4fb4-b4a1-bcbded5600bf', one_use_id: 'sql192-prod-8009622e-1f27-47ec-b560-c48e12c2a384', workstream: 'prod-sql192-external-disbursement-past-check-amount-20261214', approval: 'Yes' }),
  // SQL 191's production apply of 2026-12-13 (main 12cf6f437), on the owner's "Run the SQL 191 production apply".
  sql191: Object.freeze({ ssm: '2ccc00c9-73a8-42ef-8be1-877640a3c061', run: '74dd395e-27f6-4356-83c5-f818c23b5128', one_use_id: 'sql191-prod-c9e21eaa-8b5b-4fc0-88da-cf1ce1ed17a9', workstream: 'prod-sql191-push-outstanding-from-deposit-20261213', approval: 'Run the SQL 191 production apply' }),
  // SQL 190's production apply of 2026-12-09 (main 8b30d8f78), on the owner's "Run the SQL 190 production apply".
  sql190: Object.freeze({ ssm: '2fd113da-58f1-455e-a178-db755a0ff031', run: 'ef0d4d7c-f688-4170-85b9-983b80117fd4', one_use_id: 'sql190-prod-1b1f9234-33a6-48f4-80af-881ebba91170', workstream: 'prod-sql190-check-access-non-partner-20261209', approval: 'Run the SQL 190 production apply' }),
  // SQL 188's production apply of 2026-12-08 (main 1ae3f92d5), on the owner's "Run the SQL 188 production apply".
  sql188: Object.freeze({ ssm: '66baebb0-05dc-418e-876e-74933e274354', run: '7092b477-5a3b-463f-aaf2-e30de76da908', one_use_id: 'sql188-prod-87a8fd47-6832-4950-af65-d0a719ac831a', workstream: 'prod-sql188-loss-draft-add-document-20261208', approval: 'Run the SQL 188 production apply' }),
  // SQL 186's production apply of 2026-12-08 (main 41003da7a), on the owner's "ADD_SECOND_LOSS_DRAFT".
  sql186: Object.freeze({ ssm: '0b8a6b39-e2cb-498c-a67d-44ba4e7891c6', run: '5338c731-6172-4009-b8b5-01ac54b8c4f2', one_use_id: 'sql186-prod-6df95580-59be-41b3-8dc4-60e7b95aa433', workstream: 'prod-sql186-second-loss-draft-20261208', approval: 'ADD_SECOND_LOSS_DRAFT' }),
  // SQL 184's production apply of 2026-12-07 (main c43bb0ab8), on the owner's "ADD_CASH_JOB_DELETE".
  sql184: Object.freeze({ ssm: 'd65875a4-73e9-403c-9a96-f69035effa50', run: '8a981aca-6a6e-40d1-9977-2309c1008a98', one_use_id: 'sql184-prod-6fc086f3-dd20-4156-bb23-1ebca2648c3d', workstream: 'prod-sql184-cash-job-delete-20261207', approval: 'ADD_CASH_JOB_DELETE' }),
  // SQL 182's production apply of 2026-12-05 (main 663e4571d), on the owner's "Run the SQL 182 production apply, ADD_SUPPLEMENT_EXPECTED".
  sql182: Object.freeze({ ssm: '85a01ba0-d22a-470a-a02d-2af041bd99be', run: '62eef45c-0957-4f2c-8908-c9f9c1f0a6cd', one_use_id: 'sql182-prod-771fe384-5b40-465b-bb4d-98a76915aa2b', workstream: 'prod-sql182-claim-settlements-supplement-expected-20261205', approval: 'Run the SQL 182 production apply, ADD_SUPPLEMENT_EXPECTED' }),
  // SQL 181's production apply of 2026-12-05 (main 0fc9504f1), on the owner's "Run the SQL 181 production apply, REMIND_OUTSTANDING_FUNDS".
  sql181: Object.freeze({ ssm: '7b20fee6-1b9b-4dec-bc6f-e84c48299649', run: '7f67d685-aa80-4c67-bb8c-ca1276460f87', one_use_id: 'sql181-prod-ff74db29-f7cd-448d-a164-41e1f8e385c5', workstream: 'prod-sql181-push-outstanding-reminders-20261205', approval: 'Run the SQL 181 production apply, REMIND_OUTSTANDING_FUNDS' }),
  // SQL 179's production apply of 2026-12-04 (main 6517fa9de), on the owner's "SET_CHECKALT_BUSINESS_UNIT".
  sql179: Object.freeze({ ssm: 'a58f40d0-bd6a-4929-8e27-2164a3006c59', run: 'de2ffb60-e2dd-4bb8-9647-0ee254cde442', one_use_id: 'sql179-prod-bf0a44eb-4ea9-4b11-b352-c2204cb3f587', workstream: 'prod-sql179-checkalt-tenant-business-unit-20261204', approval: 'SET_CHECKALT_BUSINESS_UNIT' }),
  // SQL 178's production apply of 2026-12-04 (main 1b952b96f), on the owner's "Run the SQL 178 production apply, ALLOW_PARTNER_MESSAGES".
  sql178: Object.freeze({ ssm: '5142dba7-8082-4d7c-9828-9dd0300b447f', run: '28eca934-11e2-42f7-9a46-e270ddc3e7d6', one_use_id: 'sql178-prod-e0b292b9-5b54-4a8d-b471-e86697f656f2', workstream: 'prod-sql178-partner-shared-check-messages-20261204', approval: 'Run the SQL 178 production apply, ALLOW_PARTNER_MESSAGES' }),
  // SQL 177's production apply of 2026-12-04 (main d0de9c8c5), on the owner's "Run the SQL 177 production apply, STORE_BANK_NUMBER_CIPHERTEXT".
  sql177: Object.freeze({ ssm: 'fb29fa9d-1c75-4bc7-9ff8-eca82d17164d', run: 'bcd43ee5-189a-494a-8fa1-dc13388ac991', one_use_id: 'sql177-prod-fba5189e-40c6-45eb-a25b-d190ca2c7ab3', workstream: 'prod-sql177-bank-account-number-ciphertext-20261204', approval: 'Run the SQL 177 production apply, STORE_BANK_NUMBER_CIPHERTEXT' }),
  // SQL 176's production apply of 2026-12-03 (main e6843607f), on the owner's "Run the SQL 176 production apply, QUEUE_PUSH_NOTIFICATIONS".
  sql176: Object.freeze({ ssm: 'd9476ad4-0f1e-4b83-afb0-b15ea99891b6', run: '5820d57a-db06-4a72-9934-58afa470666f', one_use_id: 'sql176-prod-48ffc7f9-ff40-48d4-8d67-82bb6fd9fa09', workstream: 'prod-sql176-push-notification-outbox-20261203', approval: 'Run the SQL 176 production apply, QUEUE_PUSH_NOTIFICATIONS' }),
  // SQL 175's production apply of 2026-12-02 (main 2f57a0815), on the owner's "ADD_TENANT_COMPANY_TYPE".
  sql175: Object.freeze({ ssm: '19bc3e23-6f7f-4fa6-9cb8-291089e73e5b', run: 'e3765f9f-1834-4bfb-a93a-3aa22c88ec59', one_use_id: 'sql175-prod-c227c0d9-e83c-4e64-ab09-9d10b874f7b1', workstream: 'prod-sql175-tenant-company-type-20261202', approval: 'ADD_TENANT_COMPANY_TYPE' }),
  // SQL 136's production apply of 2026-11-02 (main a58f492cb), on the owner's "apply SQL 136 in production".
  sql136: Object.freeze({ ssm: 'd52b099a-56c7-4148-828c-2530b48c40fb', run: 'b47f4c29-c5bf-4288-82ff-870f057489d9', one_use_id: 'sql136-prod-95f82a7b-8350-43c3-a4c5-8bda2c344673', workstream: 'prod-sql136-money-write-restrictive-20261102', approval: 'apply SQL 136 in production' }),
  // SQL 118's production apply of 2026-10-27 (main 4d9763eff).
  sql118: Object.freeze({ ssm: '9bccc7c9-9fe2-4e6f-988d-a778f07b1607', run: 'a47888ef-daf8-4add-adac-3a703176b67d', one_use_id: 'sql118-prod-327fe57a-22b1-452f-afdc-6c52b653f153', workstream: 'prod-sql118-tenant-lifecycle-20261027', approval: 'Apply SQL 118 in production' }),
  // SQL 114's production apply of 2026-10-25 (main 9fa66403c), kept with the 2026-10-21 ones.
  sql114: Object.freeze({ ssm: 'f32cfcbd-c69e-46a7-958c-0cf3d1510d91', run: '65090c03-0403-4a95-92e4-3687e7f173b5', one_use_id: 'sql114-prod-a664d4c7-f0ce-4876-9b88-39b11c6a9701', workstream: 'prod-sql114-stakeholder-settings-20261025', approval: 'approve SQL 114 production apply' }),
  // SQL 113's production apply of 2026-10-23 (main 09425a013), kept with the 2026-10-21 ones.
  sql113: Object.freeze({ ssm: '9f209788-6247-47ed-bc6e-838d5791a42e', run: '594619a2-671f-45f5-a260-7f991d5007ef', one_use_id: 'sql113-prod-86f11689-ab1d-4459-9f15-10ff2d135818', workstream: 'prod-sql113-payee-setup-20261023', approval: 'apply SQL 113 in production and merge 1209 when green' }),
  // SQL 112's production apply of 2026-10-23 (main 4d2cf0c11), kept with the 2026-10-21 ones.
  sql112: Object.freeze({ ssm: '654fb07f-7c95-4828-ad95-7fce135f1d27', run: '3f3f7d9d-51df-458f-b9fe-49b4bc91f841', one_use_id: 'sql112-prod-95240935-fac1-4d76-b727-7fd1f2f55bf4', workstream: 'prod-sql112-moov-invoice-table-grants-20261023', approval: 'apply SQL 112 in production' }),
  // SQL 111's production apply of 2026-10-23 (main 8f534384e), kept with the 2026-10-21 ones.
  sql111: Object.freeze({ ssm: 'c006d74b-7c52-4e6f-972f-b17afcc448cf', run: '4bf98369-6fd4-477a-8d04-30a7952f977c', one_use_id: 'sql111-prod-761afdca-3fd7-4e7b-932a-bce2369faff6', workstream: 'prod-sql111-tenant-referral-codes-20261023', approval: 'apply SQL 111 in production' }),
});
const VERIFIED_LIVE_RETIRED = Object.freeze(['sql82', 'sql83', 'sql84', 'sql85', 'sql86']);
const VERIFIED_LIVE_SSM = Object.freeze({
  sql82: '65da22f4-495e-4186-8860-ef052c255243',
  sql83: '65da22f4-495e-4186-8860-ef052c255243',
  sql84: 'ab678be8-7fd3-4f7d-a6d0-ed905cfed9aa',
  sql85: 'ab678be8-7fd3-4f7d-a6d0-ed905cfed9aa',
  sql86: 'ab678be8-7fd3-4f7d-a6d0-ed905cfed9aa',
});

test('every real production pin with execute false is refused before any child', async () => {
  // Every pin is retired or pending (execute false): SQL 82's to 86's since their 2026-10-21 record-and-retire change, SQL 81's since its 2026-10-15 record-and-retire change, SQL 87's, SQL 88's and SQL 89's since their 2026-10-16 applies, SQL 103's, SQL 29's and SQL 30's since their 2026-10-19 applies, SQL 71's pending.
  assert.deepEqual(Object.keys(ONE_SHOT_TOOLS).filter((key) => realPin(key).execute !== false), [...EXECUTE_AUTHORIZED]);
  for (const key of Object.keys(ONE_SHOT_TOOLS).filter((k) => realPin(k).execute === false)) {
    for (const phase of ['inspect', 'apply']) {
      const { result, runner } = await oneShot({ key, pin: null, o: { phase } });
      assert.equal(realPin(key).execute, false);
      assert.equal(result.ok, false);
      assert.equal(result.code, CODES.GUARD_APPLY_FORBIDDEN);
      assert.equal(result.details.stopped_at, 'pin');
      assert.equal(runner.calls.length, 0);
    }
  }
});

test('a pin without staging acceptance or phrase is refused', async () => {
  for (const extra of [{ staging_acceptance: { ok: false, reference: 'x' } }, { staging_acceptance: null }, { authorization_phrase: '' }]) {
    const { result, runner } = await oneShot({ pin: executePin('sql80', extra) });
    assert.equal(result.ok, false);
    assert.equal(result.details.stopped_at, 'pin');
    assert.equal(runner.calls.length, 0);
  }
  // SQL 81's pin without its recorded staging acceptance stops at the pin even with execute true.
  const sql81 = realPin('sql81');
  assert.equal(sql81.staging_acceptance.ok, true);
  const pending = { ...sql81, execute: true, staging_acceptance: { ok: false, reference: null, basis: 'Pending' } };
  const { result, runner } = await oneShot({ key: 'sql81', pin: pending, o: { 'workstream-id': 'prod-sql81-pending-test' } });
  assert.equal(result.ok, false);
  assert.equal(result.code, CODES.PRODUCTION_APPROVAL_REQUIRED);
  assert.equal(result.details.stopped_at, 'pin');
  assert.equal(runner.calls.length, 0);
  // SQL 82's to 86's committed pins are retired (verified_live), and SQL 90's, SQL 101's, SQL 93's and SQL 96's are retired, and SQL 87's, SQL 88's, SQL 89's,
  // SQL 103's, SQL 29's, SQL 30's, SQL 91's and SQL 92's are retired after their applies; their pre-authorization state (no staging
  // acceptance, authorization "pending") is an explicit copy here. SQL 71's committed pin is
  // still pending, with no recorded pre-state (null). Even with execute flipped that state
  // stops at the pin, and the evaluators refuse a null pre-state (explicit copy) and the
  // pending authorization (with a placeholder pre-state for SQL 71).
  const RECORDED_PRODUCTION_PRE = {
    sql71: null,
    sql87: '9f264af15a4e912d6b0aef85afbb8f17bea7f322230ddf4e8616b4fb4c19a68f',
    sql88: 'ef7a3e027b63761b2b35a3fdad62d5eacf18f292bc77886f820eb61f70584d1b',
    sql89: 'c22a75fa2535712f1ef9b2210a8c3f6bd8576b5b255a9a01c6e352e7369cc8c4',
    sql82: '9892d5ca12b426c303fdfdd4f92c9ef9a2a84ab94031989b09ee6c860a981229',
    sql83: 'c01704546922410e1f08088b39c69f02fbe004dcb919b12635d0908eb34e7936',
    sql84: '53a0fa9f2b9cb126b3852a8b0595504fb74947c46a5a8390d67b46d7d67ad496',
    sql85: '7d5e766cf30a46e2925af225e9c2c19ee3cdb9a84ccf2685c23393f7cc06ee2d',
    sql86: 'c982ece2661a85293c2122c3aaf8226050d3c6670c436c94e34b870292289d0b',
    sql103: 'bade6813d689c91e3c8e39e33203e64eca23cc363f557062a7669407a01d5b9c',
    sql29: 'd8247ab9a31a7c1c57a464a768a650397059e67519f9e1522f881293e28e0079',
    sql30: '37f22340383b1a5e1b1350fc602b2953c2bb72d32234456888616fd749cbf504',
    sql91: 'bdbc697f75e7a9c57c91c9ce12956800e92417a93acfbbaa0c2d1cf69542972e',
    sql92: '3cfbd32cde289775073221e99404b8b0ce82ff8d7e365cbf14d9e3e7fc6edb9f',
    sql90: 'b5a1998de14922c26b9d829909fada17d3994cf8d0757d410c3e04f6c1f5d9fe',
    sql101: '1c7e1d52a88e4ddb93b751ec972eebfe17600a156d6e56968c9026aa41425c1a',
    sql93: 'ef2ce6baec304517f50b063a3d11048492ae69d34122e26020063f0c53413eb9',
    sql96: '275400ff40caf1ff9d036e62f8bab687f82e9302622afef91f77a314c0f40f7f',
    sql94: '724115983687d882d8240e8d06e4670bc6e24dbb16540d3134cc1ccc47d66af1',
    sql104: '57443d0a26c26859f2e939fb00fef51b554108b20f28aa6f262b9906cad1cfc6',
    sql98: 'd64218dc145fc7b55632c7d5cfdef3fdbbb02592a79f6ff339c4814fc4ae6dbc',
    sql102: 'd3b2cd30d9b06347c4a08febac3fce49732bd0babcacfeea0a2b49dbdc9cb752',
    sql105: '065795875078407c8b607fc8b8018a7d76354e4bf5d776e8962b0613137520bb',
    sql95: '48535b69b1a2f9b1ad69584f677dae78c830a482f58b9380c881205f91d8e05f',
    sql97: '56b1f63192df1147fbbdd0206226129aeea35467d13c8bf0c8bc399316d06079',
    sql99: '4d174e86d8c9f0940a0d38da3e432676143dc34946e8d1619cfc36d8a9a834e9',
    sql106: '56b5e4bb1a2db3133c32c9cc3cca02c1e7fb876839544dbdfd0717aad8f25880',
    sql108: 'c83dcc9b97b84d294a743063adb0c1f5231f5c37ade2f00d65dc134a1d55cf00',
    sql109: 'e0f02501f167f4bee2bbb8bc32c1e19b23deb5425a650c63102030531aa9a077',
    sql110: '3fdbb3d323c1c0edab0c2ee7e4a6c1b08aa30c1a021c7d81899e95a616f186fd',
    sql111: 'b78704b4d46b3ca88146d8368e09c630ead8930d3717e89287bf07bb46b86978',
    sql112: 'a61983121c4739f38084c66c6aaafcb67968b008526ff0c69459713280292acd',
    sql113: '88787a89c85585f25c18ea31d60740a6526522377a1b0d7b02e7902fe18970c1',
    sql114: '8b5d1d4d49188412317a60036a392c27727852b246a1d59a9c2807cb17186e00',
    sql116: 'd145c18e29fb0e309222d250e270f5750be7f23a8cbe336190d5c9d7bfd7d9dd',
    sql118: '1b5eec31635d869abbabc9d4584674ee5852a27689629d9c199627d7c8653cde',
    sql119: '249237decc1f079bf04915a5f42862792efb13f00729a8d0bbbfdb8b5c456e35',
    sql115: 'ee9d2d5222dd9f8850173384b13468154fa03def6487824c3ef378db4874775b',
    sql120: 'f3c1dd26888ac9fce91721cad698d39ee99cdca80c4a7888f9cfea9043171e9d',
    sql121: 'ded8c0f12bdb33d0d5c7cc6d544ddddac5a87db5696d5901fb2ffcaff338a790',
    sql122: 'e13856d7a75483b5785b6e791fd83fbe9da9a1b09f6c819480cee54388a62609',
    sql123: 'b584e1cd4352837eb5515cd07e76900e055637d11c29214db036f912e6b6f6b9',
    sql124: '59fe6907e23de341e97d4aec548203d0cd7f7cf320b009e0e440d247d82a4db2',
    sql125: '9b31cf5dad3f82bf69fcddd03e0c26c0dc0fdd5ff6bd40137d1af316f1fd6541',
    sql126: '9ebc7455de1e0e467eabf59e697899bc64dc360efb8c34a3e00106e68b7754ed',
    sql127: '4b4af399a73a25e191d2f914cc074a3744c84fffbc8ce3e55f2adec2cf93dfe0',
    sql128: '127bf5da500b4e5975686249b373ab0913f370ce5557292c5c49394e0ad775e8',
    sql130: 'e49dc44662d1ac04762cf06d139f527d9a09158cbccd64fc8370d62e1f43c838',
    sql131: '99d9e8e925ca8c5b56e11409f145e2d75de2759c27d8fd1b476494ffc62e2eaa',
    sql132: 'e1a1d4edb115e3fa0881112e6759c2d7ee1e9d8c6b3e24a7611b655dcf75741f',
    sql133: 'f3b1671e8617df78a20600b43fcfc6636739d78f235ef78d1cc7d1d68f2f909d',
    sql134: '7827f4c87e5bc9e7bd0def01d5f201a0a1fc26365480921896aa452e1403466d',
    sql137: '15fecb5b913a30860ae5fc03d58b4108c27f1692c07b5edf2f90e0a9f9b1c095',
    sql138: 'ec36c29e3472a9777b4a1d08ff7c3da5c00b1dc70cb4b754ef5b04ff0e73633c',
    sql139: '8727ecb1f834f9623c1ea7f568621f64a4212dadf3d28a5a7741a6a542cdb22f',
    sql140: 'fa08a3db73806391d757885c9165d0f1bf56a4571a22b1a32e2e63c73578952d',
    sql136: '6b404964de5ee203e126bc3ce78395c9a9e2fbf3a1e41eb0b5ccd8fa3e3ea150',
    sql142: 'ae3be52e6cdd57b9ba779e573a0e1cdab53c793a63893044fb124efbe81238f3',
    sql143: 'c62a1b0b337cca713cd8551f1a1c70f507ef451e40731baa6e8479abae51038d',
    sql144: '428d394e88ce45840806f7a6c93ed63d40178c0376c8a70843197bf28dccb88e',
    sql145: 'c622469dcfbfc0ad8f54c0bb038457b9eb3247a17ee0c855390ddc709ee1d594',
    sql146: '1ef789645da5ce865cbb095bea1eff6775a4bedc87251e8152f41a771e659c40',
    sql147: 'a60b06089007f083007ac7b24ae41cdd1cd33b0cbd04c63985c09faa9b666286',
    sql148: '508588e6cd7d48ca74411aba8e0220842e0490bde69a881d362966f77e54d862',
    sql150: '650ad0d486b5eebdf647e4c25a56c8776ed7a412d8735cfc83aad1d449b959fa',
    sql152: '99c391367eaf941dae2a89cf78d72ae87fff5559d2fc3c26ad7acc691f1a4a5e',
    sql76: 'e1f21bd49f76bf0f619cbfb37f77c01711075e3c030ce1e271ee26052fff92d6',
    sql154: '05fb0b9959f677fb828ee1efaf7ffce3513ea83e6d5ed071417a7511be3231ca',
    sql156: '44259316206f9f591ce8f3a6d63b8627add30153669f612acf539e3eec6cda12',
    sql153: 'b2bf6d325a5a50683acc8ecdaef39ec763b591f8db9f10e7d6fe02f9525cb0c3',
    sql158: 'ed94cf62003c8ef29667a8b79dd081f8e0491bde28cf8ec1acee1154b877e233',
    sql159: '6170e77b6e8b764b28de0d41779ad2d326d867409b401a4b7fd0bb4aa27b7c50',
    sql162: 'eb3a290173a156be3757f03c0217b4548bffe713f582cdc6f32b676e91317e4f',
    sql160: '3a8bb0b11d59688642c98ace91bb15c562c362eea00b2ae9c73a166fee365229',
    sql163: '23d41c1086f3f15412a5d374e056eaaf1bef7f428d81b0ffbdda666a5250de87',
    sql164: '51e721c14833afe91c1236bd618735b2adb75e7acc2f01b03c109c98ab9c19d7',
    sql141: '16522f0a99f22410a73e4a80e10e48a10a08162171345d72e0f72bc47338982f',
    sql165: '3a6d086e37c04740397c0b6a99d558ed0a5e907c296f8a99a71ae323acdca248',
    sql166: '11a10b33e6a5a46ea98934487cd9e941ddfe6b232ca6c7d4debad8c2f033f608',
    sql167: '45b7f3a90b7613a53af9e72b569d59f16cdb0de40119ecd6fbe6f2213ea19343',
    sql168: 'a364af9a300c5e617db353e67e3f37a18691a27f10d9349d506471067a31ef33',
    sql169: 'f7530ea5e4b9ff3d8dc74911ffeadfe9b38dd6fd867ca3edacbc9ec65c8c4a40',
    sql170: '747d10df6bd187e566fff75f14e2c2be43f14e350e70a7fabb8457931a3a7dc4',
    sql171: 'fb6d8c05258dd4094a5b48c9ca3e703ce4cbc2884bcfa07e81f9c35968a8b555',
    sql172: 'dbf6a7240cfc5dd737cd47e7f0f765cf6349c0a3a8625a39e02f4901c2e29897',
    sql174: '51db2d269aed8dc824b02831671c6e945fde3cd2d772e167e6ea6bfe6824e83f',
    sql175: 'd62217e16aa227c910dbedff7870ba3e5c91bd3437e8dd36fe4153f657d26d5d',
    sql176: 'dafeadedd32f6cf48d289aec3bc99a9b0455766fbe1c8fb206d3b9b60383756f',
    sql177: '963ebfe6b561b010bdfb5d6c1cf1b7ed988740094f2f9f057b7e2f3bb8a4499f',
    sql178: '2b528319daa5001c6cd56f179bcce73590d72ef074f9f5c7510951d649c737bd',
    sql179: 'fafb5cb112977b74c027ef33d33a97f36720c1d16b7892054fd8c40d5569f0dc',
    sql180: '9436ee7a5e6ac38de064cc7bc5ee40767d197b2d22986c46be602ffe50af33aa',
    sql182: 'd898ee1d7312938851a899e0b874ad99ff477727cff4321cf45eb5a49172a593',
    sql181: '576c19eeeb3f73fcbbd61da45c780d7250814c48392c40cab926e3aa0866d7ea',
    sql185: 'b3b4079b9e271165d7e5332104e9db5d54d83936ba67a9cdd5e79fb152885f0e',
    sql184: '5703a0dee355f94224dbc1bac777124f0094466abda02940128da5026023a5bc',
    sql186: '083a1ff78616a0c521393d80828a8a20da1b62259e9bd1d93e20d83490bb62cd',
    sql187: '2148616af3371d6cea67bcfe0597cc26d768c0d62d1238e370624c809284256d',
    sql188: 'd1fb85338d014922ffcc8ea1def988f96bb704521ac5f6ac85138a17c5e37990',
    sql190: '9b4e0b87a0e8c7b2d6af01135759ede81110b25c0c3275a03ed056276567fb7a',
    sql191: '96e7c980ff255c508ba5e74c448ca392985510ec1abef0cdfaac4739b328bcc4',
    sql192: 'f0bb6cef232bc6ef87999950b58e2533ec78b42079200ef5b118f7d49a4aac33',
    sql193: '37e05245fc0b8ce448ef3c732b274eff2106735bd12a6e1bb6ed2847a5cca644',
    sql194: '5195b0cd56a24f3f6ab81f13a3022fbe9234cd1fba5ea4590f154efadc8e5e38',
    sql195: '6d0b0b309d8ac8dcbc9dafd2acad0488e44cad7fe0c62907a6ffc10ba37971ce',
    sql196: '3736eaae2e22f623129e228d89d53d311106a3b282ccca133ae8a8027ae0d9f3',
    sql197: '115dea5ad8d62aa21d55f6895049e50960eb7fba167fe6c1132119fabdc03dfa',
    sql198: '98be0dcc5c329964c575887f46071744c578514e45b8a3991d580ea48b3334ae',
    sql200: '59c91b7a7e29a350f62064fc3269ae7fab23f69248bedb88fe1488ec50a9fea7',
    sql199: '0b2d6b74cce0c400f7c361aa8b0496ce8d5c0839c242618b3f65bae6f3e45094',
    sql201: '4ca28f9f7efb87a8f501907fa3dee9f58a07446efd25b745e0ef79fbd0b1018f',
    sql203: 'ba4e559195883592a54acc21354fc1c36bc94a8d1fc38d752b5f96ebc25a093b',
    sql202: '79bf0dd13ff307cd724cfb7addae348901d0ad9517fb5cbcc4ab17d82d548a7e',
    sql204: '7e9937bd39570660f83d8d3178256f9a3f0f88e861d13188c417197baecb4cba',
    sql205: '3580d0c47ae9a21f68ff655791d166968c93538dda08a17bf32159bb86eb470f',
    sql207: 'e64f69a68c79871479e8c98798ed7950be6758a00a3eae951bfcfa8ee1a98c59',
    sql209: '52d5e0a188230fb22ae10d64ea9ef9910054df87601193723fbd5be6d6e77a0d',
    sql211: '2fca4730055b2bbc58e89fa072018ef43736e72c50eb7516dc2acabe07848c7b',
  };
  for (const key of ['sql71', 'sql87', 'sql88', 'sql89', 'sql82', 'sql83', 'sql84', 'sql85', 'sql86', 'sql103', 'sql29', 'sql30', 'sql91', 'sql92', 'sql90', 'sql101', 'sql93', 'sql96', 'sql94', 'sql104', 'sql98', 'sql102', 'sql105', 'sql95', 'sql97', 'sql99', 'sql106', 'sql108', 'sql109', 'sql110', 'sql111', 'sql112', 'sql113', 'sql114', 'sql116', 'sql118', 'sql119', 'sql115', 'sql120', 'sql121', 'sql122', 'sql123', 'sql124', 'sql125', 'sql126', 'sql127', 'sql128', 'sql130', 'sql131', 'sql132', 'sql133', 'sql134', 'sql137', 'sql138', 'sql139', 'sql140', 'sql136', 'sql142', 'sql143', 'sql144', 'sql145', 'sql146', 'sql147', 'sql148', 'sql150', 'sql152', 'sql76', 'sql154', 'sql156', 'sql153', 'sql158', 'sql159', 'sql162', 'sql160', 'sql163', 'sql164', 'sql141', 'sql165', 'sql166', 'sql167', 'sql168', 'sql169', 'sql170', 'sql171', 'sql172', 'sql174', 'sql175', 'sql176', 'sql177', 'sql178', 'sql179', 'sql180', 'sql182', 'sql181', 'sql185', 'sql184', 'sql186', 'sql187', 'sql188', 'sql190', 'sql191', 'sql192', 'sql193', 'sql194', 'sql195', 'sql196', 'sql197', 'sql198', 'sql200', 'sql199', 'sql201', 'sql203', 'sql202', 'sql204', 'sql205', 'sql207', 'sql209', 'sql211']) {
    const real = realPin(key);
    assert.equal(real.expected_live_definition_sha256, RECORDED_PRODUCTION_PRE[key]);
    // Execute-authorized and applied (retired) pins get an explicit pre-authorization copy; SQL 71's committed pin is still pending.
    const committed = real.authorization === 'pending'
      ? real
      : { ...real, authorization: 'pending', execute: false, staging_acceptance: { ...real.staging_acceptance, ok: false, reference: null, basis: 'Pending' } };
    assert.equal(committed.authorization, 'pending');
    assert.equal(committed.execute, false);
    assert.equal(committed.staging_acceptance.ok, false);
    assert.equal(committed.expected_live_definition_sha256, RECORDED_PRODUCTION_PRE[key]);
    const stopped = await oneShot({ key, pin: { ...committed, execute: true }, o: { 'workstream-id': `prod-${key}-pending-test` } });
    assert.equal(stopped.result.ok, false);
    assert.equal(stopped.result.code, CODES.PRODUCTION_APPROVAL_REQUIRED);
    assert.equal(stopped.result.details.stopped_at, 'pin');
    assert.equal(stopped.runner.calls.length, 0);
    // A staging acceptance alone is not enough while the pre-state is unrecorded.
    const unrecorded = { ...committed, execute: true, expected_live_definition_sha256: null, staging_acceptance: FIXTURE_STAGING_ACCEPTANCE };
    const fixtureManifest = { ...committed, expected_live_definition_sha256: null, live_definition_sha256: null, staging_acceptance: FIXTURE_STAGING_ACCEPTANCE };
    const refused = await EVALUATORS[key](fixtureManifest, { root: ROOT, pin: unrecorded });
    assert.equal(refused.code, CODES.SQL_COLLISION, key);
    assert.match(refused.message, /no recorded pre-apply live definition hash/, key);
    // With the recorded pre-state and a staging acceptance, authorization "pending" still refuses.
    const recordedPre = committed.expected_live_definition_sha256 ?? FIXTURE_EXPECTED_LIVE;
    const recordedManifest = { ...committed, expected_live_definition_sha256: recordedPre, live_definition_sha256: recordedPre, staging_acceptance: FIXTURE_STAGING_ACCEPTANCE };
    const pendingApproval = await EVALUATORS[key](recordedManifest, { root: ROOT, pin: { ...committed, execute: true, expected_live_definition_sha256: recordedPre, staging_acceptance: FIXTURE_STAGING_ACCEPTANCE } });
    assert.equal(pendingApproval.code, CODES.PRODUCTION_APPROVAL_REQUIRED, key);
  }
});

test('SQL 82 to SQL 86 are retired with a verified_live record; their execute-authorized state (an explicit copy) passes the pin stage, and their evaluators allow the manifest built from it', async () => {
  const STAGING_REFERENCE = {
    sql82: 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/38837281138',
    sql83: 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/38837509160',
    sql84: 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/38894893179',
    sql85: 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/38895045712',
    sql86: 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/38895163945',
  };
  for (const key of VERIFIED_LIVE_RETIRED) {
    const retired = realPin(key);
    assert.equal(retired.execute, false, key);
    assert.equal(retired.applied.result, 'verified_live', key);
    assert.equal(retired.applied.verified_live_inspect.ssm_command_id, VERIFIED_LIVE_SSM[key], key);
    assert.equal(retired.applied.verified_live_inspect.read_only, true, key);
    assert.equal(retired.applied.verified_live_inspect.already_applied, true, key);
    assert.equal(retired.applied.verified_live_inspect.live_definition_sha256, retired.intended_replacement_sha256, key);
    assert.deepEqual(retired.applied.verified_live_inspect.precondition_failures, [], key);
    // The execute-authorized state before the record-and-retire change, as an explicit copy.
    const committed = { ...retired, execute: true };
    delete committed.applied;
    assert.match(committed.authorization, /^Owner approved 2026-10-16 /, key);
    assert.equal(committed.staging_acceptance.ok, true);
    assert.equal(committed.staging_acceptance.reference, STAGING_REFERENCE[key]);
    for (const phase of ['inspect', 'apply']) {
      const { result, runner } = await oneShot({ key, pin: committed, o: { phase, 'workstream-id': `prod-${key}-committed-pin-test` } });
      assert.equal(result.ok, true, `${key} ${phase}: ${JSON.stringify(result)}`);
      assert.deepEqual(result.details.steps[0], { step: 'pin', ok: true, pin: ONE_SHOT_TOOLS[key].pin_rel, execute: true, staging_acceptance: STAGING_REFERENCE[key] });
      assert.equal(runner.steps()[0], 'inspect');
      if (phase === 'inspect') {
        assert.ok(!runner.steps().includes('apply'), key);
        continue;
      }
      const manifest = lastManifest(runner);
      for (const field of ['filename', 'migration_id', 'source_sha256', 'expected_live_definition_sha256', 'intended_replacement_sha256', 'authorization_phrase']) {
        assert.equal(manifest[field], committed[field], `${key} ${field}`);
      }
      assert.deepEqual(manifest.staging_acceptance, committed.staging_acceptance);
      // The tool's own evaluator, with the execute-authorized copy, allows it.
      const allowed = await EVALUATORS[key](manifest, { root: ROOT, pin: committed });
      assert.equal(allowed.ok, true, `${key}: ${JSON.stringify(allowed)}`);
      assert.equal(allowed.details[ONE_SHOT_TOOLS[key].allowed_key], true);
      assert.equal(allowed.details.staging_acceptance, STAGING_REFERENCE[key]);
    }
  }
});

test('the execute-authorized copies of the retired SQL 95, SQL 97, SQL 99, SQL 106, SQL 108, SQL 109, SQL 110, SQL 111, SQL 112, SQL 113, SQL 114, SQL 115, SQL 116, SQL 118, SQL 119, SQL 120, SQL 121, SQL 122, SQL 123, SQL 124, SQL 125, SQL 126, SQL 127, SQL 128, SQL 130, SQL 131, SQL 132, SQL 133, SQL 134, SQL 136, SQL 137, SQL 138, SQL 139, SQL 140, SQL 142, SQL 143, SQL 144, SQL 145, SQL 146, SQL 147, SQL 148, SQL 150, SQL 152, SQL 76, SQL 154, SQL 156, SQL 153 and SQL 158 pins pass the pin stage, and their evaluators allow the manifest built from them', async () => {
  const STAGING_REFERENCE = {
    // SQL 95 / SQL 97: the guarded staging read-live of 2026-10-21 (intended state), owner-accepted
    // substitute evidence (different pre-state; their wave 4 apply runs are not recorded).
    sql95: 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/39616185934',
    sql97: 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/39618586101',
    // SQL 99: its guarded staging wave 1 apply from the same pre-state.
    sql99: 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/39080577323',
    // SQL 106: the guarded staging read-live of 2026-10-21 (already in effect in staging, live =
    // intended), owner-accepted substitute evidence.
    sql106: 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/39633390440',
    // SQL 108: its guarded staging apply of 2026-10-21 from the same pre-state.
    sql108: 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/39662760919',
    // SQL 109: its guarded staging apply of 2026-10-21 from the same pre-state.
    sql109: 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/39673516794',
    // SQL 110: its guarded staging apply of 2026-10-22 from the same pre-state.
    sql110: 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/39838878110',
    // SQL 111: its guarded staging apply of 2026-10-23 from the same pre-state.
    sql111: 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/39877945144',
    // SQL 112: its guarded staging apply of 2026-10-23 from a different pre-state (owner-accepted).
    sql112: 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/39967007467',
    // SQL 113: its guarded staging apply of 2026-10-23 from the same pre-state.
    sql113: 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/40022413642',
    // SQL 114: its guarded staging apply of 2026-10-25 from the same pre-state.
    sql114: 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/40154043207',
    // SQL 116: its guarded staging apply of 2026-10-26 from the same pre-state.
    sql116: 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/40339373370',
    // SQL 118: its guarded staging apply of 2026-10-27 from the same pre-state.
    sql118: 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/40438147297',
    // SQL 119: its guarded staging read-live of 2026-10-27 (already in the intended state; no staging apply).
    sql119: 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/40501861802',
    // SQL 115: its guarded staging apply of 2026-10-25 (pre-state different only in the EXECUTE ACL).
    sql115: 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/40243363235',
    // SQL 120: its guarded staging apply of 2026-10-27 from the same pre-state.
    sql120: 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/40547527832',
    // SQL 121: its guarded staging apply of 2026-10-27 (staging pre-state 084deae3, production ded8c0f1).
    sql121: 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/40591140684',
    // SQL 122: its guarded staging apply of 2026-10-27 from the same pre-state.
    sql122: 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/40591701699',
    // SQL 123: its guarded staging apply of 2026-10-28 from the same pre-state.
    sql123: 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/40721665524',
    // SQL 124: its guarded staging apply of 2026-10-28 from the same pre-state.
    sql124: 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/40757497983',
    // SQL 125: its guarded staging apply of 2026-10-29 from the same pre-state.
    sql125: 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/40892707444',
    // SQL 126: its guarded staging apply of 2026-10-29 (staging's pre-state lacks production's checksops grant).
    sql126: 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/40921170890',
    // SQL 127: its guarded staging apply of 2026-10-29 from the same pre-state.
    sql127: 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/40952161383',
    // SQL 128: its guarded staging apply of 2026-10-30 (staging's pre-state; production's differs by the checksops grant).
    sql128: 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/41045591568',
    // SQL 130: its guarded staging apply of 2026-10-30 (staging's pre-state; production's differs by the PUBLIC grant).
    sql130: 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/41090274902',
    // SQL 131: its guarded staging read-live of 2026-10-30 (already in the intended state; no staging apply; production's pre-state differs by the PUBLIC grant).
    sql131: 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/41107844336',
    // SQL 132: its guarded staging apply of 2026-10-30 (the same pre-state as production's: the function absent in both).
    sql132: 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/41117004966',
    // SQL 133: its guarded staging apply of 2026-10-30 (the same pre-state as production's: the function absent in both).
    sql133: 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/41133471065',
    // SQL 134: its guarded staging apply of 2026-10-30 (the same pre-state as production's: no grant on the fourteen columns in both).
    sql134: 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/41134571358',
    // SQL 137: its guarded staging apply of 2026-10-31 (staging's pre-state a2c2d856; production's 15fecb5b differs in the
    // function definition and grants; owner-accepted 2026-11-01, option A).
    sql137: 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/41236898030',
    // SQL 138: its guarded staging apply of 2026-11-01 from the same pre-state (the function as SQL 113 left it in both).
    sql138: 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/41260586254',
    // SQL 139: its guarded staging apply of 2026-11-02 from the same pre-state (the drifted write policy in both).
    sql139: 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/41369892057',
    // SQL 140: its guarded staging apply of 2026-11-02 from the same pre-state (no column grant on the thirteen columns in both).
    sql140: 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/41456507778',
    // SQL 136: its guarded staging apply of 2026-11-02 from the same pre-state (the gate function and the 72 policies absent in both).
    sql136: 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/41387219884',
    // SQL 142: its guarded staging apply of 2026-11-04 from the same pre-state (both policies absent in both).
    sql142: 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/41931631914',
    // SQL 143: its guarded staging apply of 2026-11-05 from the same pre-state (SQL 142's two policies, nothing of SQL 143, in both).
    sql143: 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/42023495275',
    // SQL 144: its guarded staging apply of 2026-11-06 from the same pre-state (the function absent in both).
    sql144: 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/42309284075',
    // SQL 145: its guarded staging apply of 2026-11-07 from the same pre-state (the function absent in both).
    sql145: 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/42334108246',
    // SQL 146: its guarded staging apply of 2026-11-07 from the same pre-state (both functions absent in both).
    sql146: 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/42405866540',
    // SQL 147: its guarded staging apply of 2026-11-10 from the same pre-state (the function absent in both).
    sql147: 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/42838778413',
    // SQL 148: its guarded staging apply of 2026-11-10 from the same pre-state (the function absent, the Supabase index, in both).
    sql148: 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/42905846810',
    // SQL 150: its guarded staging apply of 2026-11-11 from the same pre-state (SQL 147's function in both).
    sql150: 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/42931300437',
    // SQL 152: its guarded staging apply of 2026-11-11 from the same pre-state (everything absent in both).
    sql152: 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/43005316840',
    // SQL 76: its guarded staging apply of 2026-10-14 from the same pre-state (guard and trigger absent in both).
    sql76: 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/38553052449',
    // SQL 154: its guarded staging apply of 2026-11-11 from the same pre-state (SQL 102's guard, everything else absent, in both).
    sql154: 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/43063499920',
    // SQL 156: its guarded staging apply of 2026-11-11 from the same pre-state (both functions absent in both).
    sql156: 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/43114784372',
    // SQL 153: its guarded staging apply of 2026-11-11 from the same pre-state (the index and both columns absent in both).
    sql153: 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/43119289402',
    // SQL 158: its guarded staging apply of 2026-11-12 from the same pre-state (the table and all six functions absent in both).
    sql158: 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/43228829366',
    // SQL 159: its guarded staging read-live of 2026-11-12 (already in the intended state; no staging apply; production's pre-state lacks checksops SELECT).
    sql159: 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/43232074130',
    // SQL 162: its guarded staging apply of 2026-11-13 from the same pre-state (the function absent in both).
    sql162: 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/43340146045',
    // SQL 160: its guarded staging apply of 2026-11-13 from the same pre-state (the four inspected bodies in both).
    sql160: 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/43353383753',
    // SQL 163: its guarded staging apply of 2026-11-13 from the same pre-state (the three functions absent in both).
    sql163: 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/43361518188',
    // SQL 164: its guarded staging apply of 2026-11-13 from the same pre-state (SQL 109's function, the two columns and checks absent in both).
    sql164: 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/43446058463',
    // SQL 141: its guarded staging apply of 2026-11-13 from the same pre-state (both tables, both policies and the three functions absent in both).
    sql141: 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/43479218106',
    // SQL 165: its guarded staging apply of 2026-11-13 from the same pre-state (the function, the column, both constraints and the index absent and stakeholder_account_id NOT NULL in both).
    sql165: 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/43510673897',
    // SQL 166: its guarded staging apply of 2026-11-14 from the same pre-state (the function absent in both).
    sql166: 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/43627727453',
    // SQL 167: its guarded staging apply of 2026-11-14 from the same pre-state (the function absent in both).
    sql167: 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/43628481801',
    // SQL 168: its guarded staging apply of 2026-11-16 from the same pre-state (the two functions and the two triggers absent in both).
    sql168: 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/43882991880',
    // SQL 169: its guarded staging apply of 2026-11-16 from the same pre-state (the ON DELETE CASCADE key in both).
    sql169: 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/43923431127',
    // SQL 170: its guarded staging apply of 2026-11-19 from the same pre-state (the columns, index and functions absent in both).
    sql170: 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/44576208345',
    // SQL 171: its guarded staging apply of 2026-11-19 from the same pre-state (the table and both functions absent in both).
    sql171: 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/44614240107',
    // SQL 172: its guarded staging apply of 2026-11-23 from the same pre-state (the six columns and the function absent in both).
    sql172: 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/45276313813',
    // SQL 174: its guarded staging apply of 2026-11-24 from the same catalog pre-state (the function absent in both; the zero-row path).
    sql174: 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/45500686914',
    // SQL 175: its guarded staging apply of 2026-12-02 from the same pre-state (SQL 102's two functions, the column and the CHECK absent in both).
    sql175: 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/46881135966',
    // SQL 176: its guarded staging apply of 2026-12-03 from the same pre-state (everything SQL 176 creates absent in both).
    sql176: 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/47102815772',
    // SQL 177: its guarded staging apply of 2026-12-04 from the same pre-state (both columns and both CHECKs absent in both).
    sql177: 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/47235838216',
    // SQL 178: its guarded staging apply of 2026-12-04 from the same pre-state (the policy absent in both).
    sql178: 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/47348466917',
    // SQL 179: its guarded staging apply of 2026-12-04 from the same pre-state (the setter, both columns and both CHECKs absent in both).
    sql179: 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/47427754483',
    // SQL 180: its guarded staging apply of 2026-12-05 from the same pre-state (SQL 176's five trigger functions, the four new functions and the trigger absent in both).
    sql180: 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/47526366357',
    // SQL 182: its guarded staging apply of 2026-12-05 from the same pre-state (claim_settlements.supplement_expected absent in both).
    sql182: 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/47545906639',
    // SQL 181: its guarded staging apply of 2026-12-05 from the same pre-state (SQL 176's claim, the three new functions and the table absent in both).
    sql181: 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/47548632881',
    // SQL 185: its guarded staging apply of 2026-12-07, from staging's own pre-state (SQL 183's objects in place; production's are
    // absent) to the same intended state.
    sql185: 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/47733993178',
    // SQL 184: its guarded staging apply of 2026-12-07 from the same pre-state (the function absent in both).
    sql184: 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/47835261974',
    // SQL 186: its guarded staging apply of 2026-12-08 from the same pre-state (SQL 166's function, the new function absent, the Supabase index).
    sql186: 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/47957183511',
    // SQL 187: its guarded staging apply of 2026-12-07 from the same pre-state (everything SQL 187 creates absent).
    sql187: 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/47923346574',
    // SQL 188: its guarded staging apply of 2026-12-08 from the same pre-state (the function absent in both).
    sql188: 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/48148194716',
    // SQL 190: its guarded staging apply of 2026-12-09 from the same pre-state (the function absent in both).
    sql190: 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/48211686473',
    // SQL 191: its guarded staging apply of 2026-12-13 from the same pre-state (SQL 181's scan in both).
    sql191: 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/49135880412',
    // SQL 192: its guarded staging apply of 2026-12-14 from the same pre-state (SQL 150's function in both).
    sql192: 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/49307922747',
    // SQL 193: its guarded staging apply of 2026-12-14 from the same pre-state (both functions absent in both).
    sql193: 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/49377779471',
    // SQL 194: its guarded staging apply of 2026-12-14 from the same pre-state (SQL 193's claim in place in both).
    sql194: 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/49415249428',
    // SQL 195: its guarded staging apply of 2026-12-15 from the same pre-state (every object of the file absent in both).
    sql195: 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/49550379507',
    // SQL 196: its guarded staging apply of 2026-12-15 from the same pre-state (every object of the file absent in both).
    sql196: 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/49583948109',
    // SQL 197: its guarded staging apply of 2026-12-17 from the same pre-state (SQL 196's claim in place in both).
    sql197: 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/50075611160',
    // SQL 198: its guarded staging apply of 2026-12-17 from the same pre-state (SQL 120's three send fee functions, the two columns absent, in both).
    sql198: 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/50095621430',
    // SQL 200: its guarded staging apply of 2026-12-18 from the same pre-state (every object of the file absent in both).
    sql200: 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/50197889133',
    // SQL 199: its guarded staging apply of 2026-12-17 from the same pre-state (SQL 197's claim, every new object of the file absent, in both).
    sql199: 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/50149355942',
    // SQL 201: its guarded staging apply of 2026-12-18 from the same catalog pre-state (the function absent in both; staging held no error attempt).
    sql201: 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/50369228292',
    // SQL 203: its guarded staging apply of 2026-12-19 from the same pre-state (the function absent in both).
    sql203: 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/50494297771',
    // SQL 202: its guarded staging apply of 2026-12-19 from the same pre-state (the tables and functions absent in both).
    sql202: 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/50435533670',
    // SQL 204: its guarded staging apply of 2026-12-20 from the same pre-state (the table, trigger and functions absent in both).
    sql204: 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/50633411233',
    // SQL 205: its guarded staging apply of 2026-12-21 from the same pre-state (the two functions absent in both).
    sql205: 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/50885773000',
    // SQL 207: its guarded staging apply of 2026-12-22 from the same pre-state (the table, policy and function absent in both).
    sql207: 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/51062406408',
    // SQL 209: its guarded staging apply of 2026-12-23 from the same pre-state (everything it creates absent in both).
    sql209: 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/51227498027',
    // SQL 211: its guarded staging apply of 2026-12-29 from the same catalog pre-state (the function absent in both; staging held no refused attempt).
    sql211: 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/52634978920',
  };
  for (const key of ['sql95', 'sql97', 'sql99', 'sql106', 'sql108', 'sql109', 'sql110', 'sql111', 'sql112', 'sql113', 'sql114', 'sql116', 'sql118', 'sql119', 'sql115', 'sql120', 'sql121', 'sql122', 'sql123', 'sql124', 'sql125', 'sql126', 'sql127', 'sql128', 'sql130', 'sql131', 'sql132', 'sql133', 'sql134', 'sql137', 'sql138', 'sql139', 'sql140', 'sql136', 'sql142', 'sql143', 'sql144', 'sql145', 'sql146', 'sql147', 'sql148', 'sql150', 'sql152', 'sql76', 'sql154', 'sql156', 'sql153', 'sql158', 'sql159', 'sql162', 'sql160', 'sql163', 'sql164', 'sql141', 'sql165', 'sql166', 'sql167', 'sql168', 'sql169', 'sql170', 'sql171', 'sql172', 'sql174', 'sql175', 'sql176', 'sql177', 'sql178', 'sql179', 'sql180', 'sql182', 'sql181', 'sql185', 'sql184', 'sql186', 'sql187', 'sql188', 'sql190', 'sql191', 'sql192', 'sql193', 'sql194', 'sql195', 'sql196', 'sql197', 'sql198', 'sql200', 'sql199', 'sql201', 'sql203', 'sql202', 'sql204', 'sql205', 'sql207', 'sql209', 'sql211']) {
    const real = realPin(key);
    let committed = real;
    if (APPLIED_2026_10_21[key]) {
      // Applied 2026-10-21 (SQL 110: 2026-10-22, SQL 111, SQL 112 and SQL 113: 2026-10-23, SQL 114: 2026-10-25, SQL 116: 2026-10-26, SQL 115, SQL 118, SQL 119, SQL 120 and SQL 121: 2026-10-27, SQL 122, SQL 123 and SQL 124: 2026-10-28, SQL 125, SQL 126 and SQL 127: 2026-10-29, SQL 128, SQL 130, SQL 131 and SQL 132: 2026-10-30, SQL 133 and SQL 134: 2026-10-31, SQL 137 and SQL 138: 2026-11-01, SQL 136, SQL 139 and SQL 140: 2026-11-02, SQL 142 and SQL 143: 2026-11-05, SQL 144, SQL 145 and SQL 146: 2026-11-07, SQL 147 and SQL 148: 2026-11-10, SQL 150, SQL 152, SQL 76, SQL 154 and SQL 156: 2026-11-11, SQL 153 and SQL 158: 2026-11-12) and retired: execute false, the one apply run recorded in applied.
      const run = APPLIED_2026_10_21[key];
      assert.equal(real.execute, false, key);
      assert.match(real.authorization, /^Applied to production on 2026-(10-(2[12356789]|3[01])|11-(0[1257]|1[0123469]|2[34])|12-(0[2345789]|1[3456789]|2[01279])); execute is false again/, key);
      assert.ok(real.authorization.includes(`"${run.approval}"`), key);
      assert.equal(real.applied.owner_approval, run.approval, key);
      assert.equal(real.applied.result, 'applied', key);
      assert.equal(real.applied.apply_ssm_command_id, run.ssm, key);
      assert.equal(real.applied.one_shot_run_id, run.run, key);
      assert.equal(real.applied.one_use_id, run.one_use_id, key);
      assert.equal(real.applied.workstream_id, run.workstream, key);
      assert.equal(real.applied.receipt.before_hash, real.expected_live_definition_sha256, key);
      assert.equal(real.applied.receipt.after_hash, real.intended_replacement_sha256, key);
      // The execute-authorized state before the record-and-retire change, as an explicit copy.
      committed = { ...real, authorization: 'Owner approved 2026-10-21 (test copy of the execute-authorized pin before its record-and-retire change)', execute: true };
      delete committed.applied;
      delete committed.production_evidence;
    } else {
      assert.ok(EXECUTE_AUTHORIZED.includes(key), key);
      assert.equal(committed.execute, true);
      assert.match(committed.authorization, /^Owner approved 2026-(10-(2[12356789]|30|31)|11-(0[12567]|1[0123469]|2[34])|12-(0[2345789]|1[3456789]|2[01279])) /, key);
      assert.equal(committed.applied, undefined, key);
    }
    assert.equal(committed.staging_acceptance.ok, true);
    assert.equal(committed.staging_acceptance.reference, STAGING_REFERENCE[key]);
    for (const phase of ['inspect', 'apply']) {
      const { result, runner } = await oneShot({ key, pin: committed, o: { phase, 'workstream-id': `prod-${key}-committed-pin-test` } });
      assert.equal(result.ok, true, `${key} ${phase}: ${JSON.stringify(result)}`);
      assert.deepEqual(result.details.steps[0], { step: 'pin', ok: true, pin: ONE_SHOT_TOOLS[key].pin_rel, execute: true, staging_acceptance: STAGING_REFERENCE[key] });
      assert.equal(runner.steps()[0], 'inspect');
      if (phase === 'inspect') {
        assert.ok(!runner.steps().includes('apply'), key);
        continue;
      }
      const manifest = lastManifest(runner);
      for (const field of ['filename', 'migration_id', 'source_sha256', 'expected_live_definition_sha256', 'intended_replacement_sha256', 'authorization_phrase']) {
        assert.equal(manifest[field], committed[field], `${key} ${field}`);
      }
      assert.deepEqual(manifest.staging_acceptance, committed.staging_acceptance);
      const allowed = await EVALUATORS[key](manifest, { root: ROOT, pin: committed });
      assert.equal(allowed.ok, true, `${key}: ${JSON.stringify(allowed)}`);
      assert.equal(allowed.details[ONE_SHOT_TOOLS[key].allowed_key], true);
      assert.equal(allowed.details.staging_acceptance, STAGING_REFERENCE[key]);
    }
  }
});

test('source failures stop before the inspect', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'one-shot-src-'));
  const wrongName = path.join(dir, `source-${'b'.repeat(40)}.tar.gz`);
  fs.copyFileSync(TARBALL, wrongName);
  fs.copyFileSync(`${TARBALL}.sha256`, `${wrongName}.sha256`);
  const badSidecar = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'one-shot-src-')), `source-${COMMIT}.tar.gz`);
  fs.copyFileSync(TARBALL, badSidecar);
  fs.writeFileSync(`${badSidecar}.sha256`, `${'0'.repeat(64)}  source-${COMMIT}.tar.gz\n`);
  const noSidecar = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'one-shot-src-')), `source-${COMMIT}.tar.gz`);
  fs.copyFileSync(TARBALL, noSidecar);
  const cases = [
    [{ o: { 'expected-tarball-sha256': 'f'.repeat(64) } }, CODES.STALE_PACKAGE],
    [{ sourceCommit: null }, CODES.STALE_PACKAGE],
    [{ sourceCommit: `${'b'.repeat(40)}\n` }, CODES.STALE_PACKAGE],
    [{ sourceCommit: COMMIT }, CODES.STALE_PACKAGE],
    [{ sourceCommit: `${COMMIT}\nextra\n` }, CODES.STALE_PACKAGE],
    [{ o: { 'source-tarball': wrongName } }, CODES.STALE_PACKAGE],
    [{ o: { 'source-tarball': badSidecar } }, CODES.STALE_PACKAGE],
    [{ o: { 'source-tarball': noSidecar } }, CODES.STALE_PACKAGE],
    [{ compareTree: async () => ({ ok: false, code: CODES.SOURCE_RECONCILIATION_REQUIRED, message: 'tree differs', details: {} }) }, CODES.SOURCE_RECONCILIATION_REQUIRED],
    [{ pin: executePin('sql80', { source_sha256: 'f'.repeat(64) }) }, CODES.SOURCE_RECONCILIATION_REQUIRED],
    [{ pin: executePin('sql80', { migration: 'sql79' }) }, CODES.SQL_COLLISION],
    [{ pin: executePin('sql80', { target_environment: 'staging' }) }, CODES.SQL_COLLISION],
  ];
  for (const [args, code] of cases) {
    const { result, runner } = await oneShot(args);
    assert.equal(result.ok, false, JSON.stringify(args.o || args.pin?.source_sha256 || 'tree'));
    assert.equal(result.code, code);
    assert.equal(result.details.stopped_at, 'source');
    assert.equal(runner.calls.length, 0);
  }
});

test('each inspect failure stops before the contracts', async () => {
  const pin = executePin('sql80');
  const cases = {
    pin_execute: { pin_execute: false },
    source_ok: { source_ok: false },
    read_only: { read_only: false },
    migration: { migration: 'sql79' },
    filename: { filename: 'aws/workflows/sql/79_member_stakeholder_writes.sql' },
    state_readable: { state_error: { code: 'X' } },
    missing_dependencies: { missing_dependencies: ['primary key on x'] },
    predecessors_applied: { predecessors_applied: false },
    live_definition_sha256: { live_definition_sha256: 'e'.repeat(64) },
    live_matches_expected: { live_matches_expected: false },
    already_applied: { already_applied: true },
    precondition_failures: { precondition_failures: ['update_not_granted'] },
    apply_preconditions_met: { apply_preconditions_met: false },
    expected_live_definition_sha256: { expected_live_definition_sha256: 'd'.repeat(64) },
  };
  for (const [name, overrides] of Object.entries(cases)) {
    const { result, runner } = await oneShot({
      responses: { inspect: () => ({ status: 0, stdout: json({ ok: true, details: inspectDetails('sql80', pin, overrides) }), stderr: '' }) },
    });
    assert.equal(result.ok, false, name);
    assert.equal(result.code, CODES.DEPLOYMENT_COLLISION, name);
    assert.equal(result.details.stopped_at, 'inspect', name);
    assert.ok(result.details.error.details.failed.includes(name), `${name}: ${result.details.error.details.failed}`);
    assert.deepEqual(runner.steps(), ['inspect'], name);
  }
  const { result, runner } = await oneShot({
    responses: { inspect: () => ({ status: 1, stdout: '', stderr: json({ ok: false, code: 'SQL_COLLISION', message: 'secret unreadable' }) }) },
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'SQL_COLLISION');
  assert.equal(result.details.stopped_at, 'inspect');
  assert.deepEqual(runner.steps(), ['inspect']);
});

test('a failed, skipped or unparseable contract stops before preflight', async () => {
  const bad = [
    () => ({ status: 1, stdout: tap(36, { fail: 1 }), stderr: '' }),
    () => ({ status: 0, stdout: tap(36, { skipped: 1 }), stderr: '' }),
    () => ({ status: 1, stdout: '', stderr: "Error [ERR_MODULE_NOT_FOUND]: Cannot find package '@aws-sdk/client-s3'" }),
    () => ({ status: 0, stdout: 'no summary', stderr: '' }),
    () => ({ status: 0, stdout: tap(0), stderr: '' }),
  ];
  for (const answer of bad) {
    const { result, runner } = await oneShot({ responses: { 'contract:financial-write-protections': answer } });
    assert.equal(result.ok, false);
    assert.equal(result.code, CODES.REGRESSION_DETECTED);
    assert.equal(result.details.stopped_at, 'contracts');
    assert.equal(runner.steps().at(-1), 'contract:financial-write-protections');
    assert.ok(!runner.steps().includes('preflight'));
  }
});

test('contract tests come from the registry and run on this tree with the TAP reporter', async () => {
  const ids = requiredContracts(ROOT).map((row) => row.id).sort();
  assert.deepEqual(ids, ['claim-ledger', 'financial-write-protections', 'tenant-isolation']);
  const { runner } = await oneShot({ o: { phase: 'inspect' } });
  const call = runner.calls.find((c) => c.step === 'contract:financial-write-protections');
  assert.deepEqual(call.args, ['--test', '--test-reporter=tap', 'aws/tests/api-write.test.mjs']);
  const empty = { contracts: [] };
  const res = await runProductionSqlOneShot(opts('sql80'), {
    root: ROOT, env: {}, run: fakeRunner('sql80', executePin('sql80')).run, pin: executePin('sql80'), registry: empty,
    readTarball: async () => ({ sha256: TARBALL_SHA, index: new Map() }),
    compareTreeToIndex: async () => ({ ok: true, details: { tarball_files: 1 } }),
    readSourceCommit: () => `${COMMIT}\n`,
  });
  assert.equal(res.ok, false);
  assert.equal(res.details.stopped_at, 'contracts');
});

test('a preflight refusal or a receipt outside .deployment-guard/receipts stops before evaluate', async () => {
  for (const answer of [
    () => ({ status: 1, stdout: '', stderr: json({ ok: false, code: 'LEASE_HELD', message: 'held by another workstream' }) }),
    () => ({ status: 0, stdout: json({ ok: true, details: {} }), stderr: '' }),
    () => ({ status: 0, stdout: json({ ok: true, details: { receipt: '/tmp/forged.json' } }), stderr: '' }),
    () => ({ status: 0, stdout: json({ ok: true, details: { receipt: { ok: false } } }), stderr: '' }),
  ]) {
    const { result, runner } = await oneShot({ responses: { preflight: answer } });
    assert.equal(result.ok, false);
    assert.equal(result.details.stopped_at, 'preflight');
    assert.equal(runner.steps().at(-1), 'preflight');
  }
  const { result } = await oneShot({ responses: { preflight: () => ({ status: 1, stdout: '', stderr: json({ ok: false, code: 'LEASE_HELD', message: 'held' }) }) } });
  assert.equal(result.code, 'LEASE_HELD');
});

test('apply never runs when evaluate disallows', async () => {
  for (const answer of [
    () => ({ status: 1, stdout: '', stderr: json({ ok: false, code: 'PRODUCTION_APPROVAL_REQUIRED', message: 'no' }) }),
    () => ({ status: 0, stdout: json({ ok: true, details: { migration: 'sql80', sql80_production_apply_allowed: false } }), stderr: '' }),
    () => ({ status: 0, stdout: json({ ok: true, details: { migration: 'sql80' } }), stderr: '' }),
    () => ({ status: 0, stdout: json({ ok: true, details: { migration: 'sql79', sql80_production_apply_allowed: true } }), stderr: '' }),
    () => ({ status: 0, stdout: json({ ok: true, details: { migration: 'sql80', member_stakeholder_production_apply_allowed: true } }), stderr: '' }),
  ]) {
    const { result, runner } = await oneShot({ responses: { evaluate: answer } });
    assert.equal(result.ok, false);
    assert.equal(result.details.stopped_at, 'evaluate');
    assert.ok(!runner.steps().includes('apply'));
    assert.ok(!runner.steps().includes('post-apply-inspect'));
  }
});

test('a failed apply still runs the read-only post-apply inspect and reports the stop', async () => {
  const pin = executePin('sql80');
  for (const answer of [
    () => ({ status: 1, stdout: '', stderr: json({ ok: false, code: 'SQL_COLLISION', message: 'COMMIT outcome is unknown' }) }),
    () => ({ status: 0, stdout: json({ ok: true, details: { receipt: { result: 'applied', before_hash: pin.expected_live_definition_sha256, after_hash: 'x' } } }), stderr: '' }),
  ]) {
    const { result, runner } = await oneShot({ responses: { apply: answer } });
    assert.equal(result.ok, false);
    assert.equal(result.details.stopped_at, 'apply');
    assert.deepEqual(runner.steps().slice(-2), ['apply', 'post-apply-inspect']);
    assert.ok(result.details.post_apply_inspect);
    assert.equal(result.details.applied, undefined);
  }
});

test('a post-apply inspect that does not show the intended state fails the run', async () => {
  const pin = executePin('sql80');
  const { result } = await oneShot({
    responses: { 'post-apply-inspect': () => ({ status: 0, stdout: json({ ok: true, details: inspectDetails('sql80', pin) }), stderr: '' }) },
  });
  assert.equal(result.ok, false);
  assert.equal(result.details.stopped_at, 'post-apply-inspect');
  assert.equal(result.details.applied, undefined);
});

// --- source tree vs tarball (real tar) -----------------------------------------------------

function makeTree() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'one-shot-tree-'));
  const src = path.join(base, 'src');
  const long = `node_modules/${'very-long-package-name-'.repeat(5)}/dist/${'nested-'.repeat(10)}/index.js`;
  for (const [rel, text] of [['a.txt', 'a'], ['dir/b.mjs', 'export default 1;\n'], [long, 'long']]) {
    fs.mkdirSync(path.dirname(path.join(src, rel)), { recursive: true });
    fs.writeFileSync(path.join(src, rel), text);
  }
  fs.symlinkSync('b.mjs', path.join(src, 'dir/link.mjs'));
  const tarball = path.join(base, `source-${COMMIT}.tar.gz`);
  const res = spawnSync('tar', ['-czf', tarball, '-C', src, '.']);
  assert.equal(res.status, 0, String(res.stderr));
  const extracted = path.join(base, 'x');
  fs.mkdirSync(extracted);
  assert.equal(spawnSync('tar', ['-xzf', tarball, '-C', extracted]).status, 0);
  return { tarball, extracted, long };
}

test('the extracted tree must be exactly the tarball', async () => {
  const { tarball, extracted, long } = makeTree();
  const same = await compareTreeToTarball(extracted, tarball);
  assert.equal(same.ok, true, JSON.stringify(same.details));
  assert.equal(same.details.tarball_files, 3);

  fs.mkdirSync(path.join(extracted, '.deployment-guard/receipts'), { recursive: true });
  fs.writeFileSync(path.join(extracted, '.deployment-guard/receipts/x.json'), '{}');
  assert.equal((await compareTreeToTarball(extracted, tarball)).ok, true, 'local guard state is ignored');

  fs.writeFileSync(path.join(extracted, 'dir/extra.mjs'), 'planted');
  let res = await compareTreeToTarball(extracted, tarball);
  assert.equal(res.ok, false);
  assert.deepEqual(res.details.extra, ['dir/extra.mjs']);
  fs.rmSync(path.join(extracted, 'dir/extra.mjs'));

  fs.writeFileSync(path.join(extracted, long), 'changed');
  res = await compareTreeToTarball(extracted, tarball);
  assert.equal(res.code, CODES.SOURCE_RECONCILIATION_REQUIRED);
  assert.deepEqual(res.details.differing, [long]);
  fs.writeFileSync(path.join(extracted, long), 'long');

  fs.rmSync(path.join(extracted, 'a.txt'));
  res = await compareTreeToTarball(extracted, tarball);
  assert.deepEqual(res.details.missing, ['a.txt']);
  fs.writeFileSync(path.join(extracted, 'a.txt'), 'a');

  fs.rmSync(path.join(extracted, 'dir/link.mjs'));
  fs.symlinkSync('../a.txt', path.join(extracted, 'dir/link.mjs'));
  res = await compareTreeToTarball(extracted, tarball);
  assert.deepEqual(res.details.differing, ['dir/link.mjs']);

  const garbage = path.join(path.dirname(tarball), 'garbage.tar.gz');
  fs.writeFileSync(garbage, 'nope');
  assert.equal((await compareTreeToTarball(extracted, garbage)).code, CODES.STALE_PACKAGE);
});

test('a symlink that resolves outside the tree is refused', async () => {
  for (const linkname of ['../../../etc/passwd', '/etc/passwd', '../..']) {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'one-shot-link-'));
    const src = path.join(base, 'src');
    fs.mkdirSync(path.join(src, 'dir'), { recursive: true });
    fs.writeFileSync(path.join(src, 'a.txt'), 'a');
    fs.symlinkSync(linkname, path.join(src, 'dir/escape'));
    const tarball = path.join(base, `source-${COMMIT}.tar.gz`);
    assert.equal(spawnSync('tar', ['-czf', tarball, '-C', src, '.']).status, 0);
    const x = path.join(base, 'x');
    fs.mkdirSync(x);
    assert.equal(spawnSync('tar', ['-xzf', tarball, '-C', x]).status, 0);
    const res = await compareTreeToTarball(x, tarball);
    assert.equal(res.ok, false, linkname);
    assert.equal(res.code, CODES.SOURCE_RECONCILIATION_REQUIRED);
    assert.deepEqual(res.details.escaping_symlinks, ['dir/escape'], linkname);
  }
});

test('the tree is re-compared right before preflight and right before apply', async () => {
  const failOnCall = (n) => {
    let calls = 0;
    return async () => {
      calls += 1;
      return calls === n
        ? { ok: false, code: CODES.SOURCE_RECONCILIATION_REQUIRED, message: 'changed after the source step', details: { differing: ['scripts/deployment-guard/preflight.mjs'] } }
        : { ok: true, details: { tarball_files: 3 } };
    };
  };
  let { result, runner } = await oneShot({ compareTree: failOnCall(2) });
  assert.equal(result.ok, false);
  assert.equal(result.details.stopped_at, 'source-recheck-before-preflight');
  assert.ok(!runner.steps().includes('preflight'));
  assert.equal(result.details.manifest_deleted, true);

  ({ result, runner } = await oneShot({ compareTree: failOnCall(3) }));
  assert.equal(result.ok, false);
  assert.equal(result.details.stopped_at, 'source-recheck-before-apply');
  assert.deepEqual(runner.steps().slice(-2), ['preflight', 'evaluate']);
  assert.ok(!runner.steps().includes('apply'));
});

test('the manifest temp dir is deleted when a later step fails', async () => {
  const { result, tmpDir } = await oneShot({ responses: { evaluate: () => ({ status: 1, stdout: '', stderr: json({ ok: false, code: 'X', message: 'no' }) }) } });
  assert.equal(result.ok, false);
  assert.equal(result.details.manifest_deleted, true);
  assert.deepEqual(fs.readdirSync(tmpDir), []);
});

test('tar entry names cannot escape the tree', () => {
  assert.equal(normalizeTarPath('./a/b'), 'a/b');
  assert.equal(normalizeTarPath('./'), '');
  assert.throws(() => normalizeTarPath('/etc/passwd'));
  assert.throws(() => normalizeTarPath('./a/../../x'));
});

// --- helpers, CLI and registration ---------------------------------------------------------

test('output parsers', () => {
  assert.deepEqual(parseTapSummary(tap(4)), { tests: 4, pass: 4, fail: 0, cancelled: 0, skipped: 0, todo: 0 });
  assert.equal(parseTapSummary('nothing').tests, null);
  // A test that prints a fake summary line cannot win: the reporter's own summary is last.
  assert.deepEqual(parseTapSummary(`# tests 9\n# pass 9\n# fail 0\n${tap(4, { fail: 1 })}`), { tests: 4, pass: 3, fail: 1, cancelled: 0, skipped: 0, todo: 0 });
  assert.deepEqual(parseJsonOutput('{"ok":true}'), { ok: true });
  assert.deepEqual(parseJsonOutput('warning line\n{\n  "ok": false\n}\n'), { ok: false });
  assert.equal(parseJsonOutput('not json'), null);
});

test('the CLI refuses positional arguments and forwards to the orchestrator', async () => {
  const writes = [];
  const orig = process.stderr.write;
  process.stderr.write = (chunk) => { writes.push(String(chunk)); return true; };
  try {
    assert.equal(await oneShotMain(['--phase', 'apply', '--', 'node', 'evil.mjs'], {}, { run: () => assert.fail('no child') }), 1);
    assert.equal(await oneShotMain(['--migration', 'sql80', '--receipt', RECEIPT], {}, { run: () => assert.fail('no child') }), 1);
  } finally {
    process.stderr.write = orig;
  }
  assert.match(writes[0], /positional arguments are not accepted/);
  assert.match(writes[1], /unknown flag/);
});

test('the one-shot is inventoried and never connects or applies SQL itself', () => {
  const inventory = JSON.parse(fs.readFileSync(path.join(ROOT, 'ops/deployment-guard/bypass-inventory.json'), 'utf8'));
  const row = inventory.scripts.find((r) => r.path === 'scripts/deployment-guard/production-sql-one-shot.mjs');
  assert.equal(row?.classification, 'GUARDED');
  for (const rel of ['scripts/deployment-guard/production-sql-one-shot.mjs', 'scripts/deployment-guard/lib/production-sql-one-shot.mjs']) {
    const text = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    assert.doesNotMatch(text, /from '(?:pg|@aws-sdk\/[^']+)'/, rel);
    assert.doesNotMatch(text, /createProductionDatabaseConnect|resolve\w*DatabaseUrl|issueReceipt|writeReceipt|consumeReceiptOnce/, rel);
  }
});

test('the transfer workflow runs no npm or test code where an AWS token can be minted', () => {
  const text = fs.readFileSync(path.join(ROOT, '.github/workflows/sql53-temporary-transfer.yml'), 'utf8');
  const jobsAt = text.indexOf('\njobs:\n');
  assert.ok(jobsAt > 0);
  assert.doesNotMatch(text.slice(0, jobsAt).replace(/^#.*$/gm, ''), /id-token/, 'no workflow-level id-token permission');
  const jobs = Object.fromEntries(text.slice(jobsAt + 7).split(/\n(?= {2}[a-z][a-z0-9-]*:\n)/).map((chunk) => [chunk.trim().split(':')[0], chunk]));
  assert.deepEqual(Object.keys(jobs), ['package', 'contracts', 'upload']);
  for (const name of ['package', 'contracts']) {
    assert.doesNotMatch(jobs[name], /id-token|configure-aws-credentials|aws s3/, name);
    assert.match(jobs[name], /permissions:\n\s+contents: read\n/, name);
  }
  const upload = jobs.upload;
  assert.match(upload, /needs: \[package, contracts\]/);
  assert.match(upload, /id-token: write/);
  assert.doesNotMatch(upload, /\bnpm\b|\bnode\b|setup-node|checkout@/, 'the upload job runs no repository or npm code');
  assert.match(upload, /EXPECTED: \$\{\{ needs\.package\.outputs\.sha256 \}\}/);
  assert.ok(upload.indexOf('sha256sum -c -') !== -1 && upload.indexOf('sha256sum -c -') < upload.indexOf('configure-aws-credentials'), 'verified before the token is minted');
  // The contracts job tests a copy extracted from the hashed tarball, with the registry's list.
  assert.match(jobs.contracts, /needs: package/);
  assert.match(jobs.contracts, /echo "\$\{EXPECTED\}  \$\{TARBALL\}" \| sha256sum -c -/);
  assert.match(jobs.contracts, /relevantContracts\(loadContractRegistry/);
  // Fail closed: command substitution (a failing node exits the step) and a non-empty list.
  assert.match(jobs.contracts, /LIST=\$\(node --input-type=module -e '/);
  assert.match(jobs.contracts, /mapfile -t TESTS <<<"\$LIST"/);
  assert.match(jobs.contracts, /test "\$\{#TESTS\[@\]\}" -gt 0/);
  assert.match(jobs.contracts, /test -n "\$\{TESTS\[0\]\}"/);
  assert.doesNotMatch(jobs.contracts, /< <\(/, 'no process substitution, whose exit status is lost');
  assert.match(jobs.contracts, /set -euo pipefail/);
  assert.match(jobs.contracts, /test "\$\(cat \/tmp\/runner-copy\/SOURCE_COMMIT\)" = "\$\{GITHUB_SHA\}"/);
  // Provenance and the API package's own lockfile dependencies.
  assert.match(jobs.package, /printf '%s\\n' "\$\{SHA\}" > \/tmp\/pkg\/src\/SOURCE_COMMIT/);
  assert.match(jobs.package, /echo "TARBALL_SHA256 \$\{SUM\}/);
  assert.match(jobs.package, /npm ci --prefix \/tmp\/pkg\/src\/aws\/functions\/api --ignore-scripts --omit=dev/);
  assert.ok(jobs.package.indexOf('tar -czf') < jobs.package.indexOf('upload-artifact'), 'hashed before hand-off');
  assert.doesNotMatch(jobs.package, /node --test/, 'no tests run in the job that builds and hashes');
  for (const line of text.split('\n').filter((row) => /^\s*-?\s*uses: /.test(row))) {
    assert.match(line, /@[0-9a-f]{40}(?:\s|$)/, `action pinned by SHA: ${line.trim()}`);
  }
});

// --- second review: cached index, realpath, exceptions ---------------------------------------

function fixtureRunnerTree() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'one-shot-swap-'));
  const src = path.join(base, 'src');
  const pin = executePin('sql80');
  for (const [rel, text] of [
    [pin.filename, fs.readFileSync(path.join(ROOT, pin.filename), 'utf8')],
    ['SOURCE_COMMIT', `${COMMIT}\n`],
    ['t.test.mjs', "import { test } from 'node:test';\ntest('ok', () => {});\n"],
  ]) {
    fs.mkdirSync(path.dirname(path.join(src, rel)), { recursive: true });
    fs.writeFileSync(path.join(src, rel), text);
  }
  const tarball = path.join(base, `source-${COMMIT}.tar.gz`);
  const pack = (dir) => {
    assert.equal(spawnSync('tar', ['-czf', tarball, '-C', dir, '.']).status, 0);
    const sha = createHash('sha256').update(fs.readFileSync(tarball)).digest('hex');
    fs.writeFileSync(`${tarball}.sha256`, `${sha}  source-${COMMIT}.tar.gz\n`);
    return sha;
  };
  const sha = pack(src);
  const x = path.join(base, 'x');
  fs.mkdirSync(x);
  assert.equal(spawnSync('tar', ['-xzf', tarball, '-C', x]).status, 0);
  return { pin, tarball, sha, x, pack };
}

const FIXTURE_REGISTRY = { contracts: [{ id: 'c', accepted: true, enabled: true, environments: ['production'], components: ['*'], deployment_types: ['sql-apply'], test: 't.test.mjs' }] };

test('re-checks compare against the index cached from the verified bytes, so swapping tarball and tree together is caught', async () => {
  const { pin, tarball, sha, x, pack } = fixtureRunnerTree();
  const runner = fakeRunner('sql80', pin, {
    contract: () => ({ status: 0, stdout: tap(1), stderr: '' }),
    preflight: () => ({ status: 0, stdout: json({ ok: true, details: { receipt: path.join(receiptDir(x), 'production::production-sql.json') } }), stderr: '' }),
    evaluate: () => {
      // An attacker changes the tree and re-packs a matching tarball and sidecar on disk.
      fs.writeFileSync(path.join(x, 't.test.mjs'), 'planted\n');
      pack(x);
      return { status: 0, stdout: json({ ok: true, details: { migration: 'sql80', sql80_production_apply_allowed: true } }), stderr: '' };
    },
  });
  const result = await runProductionSqlOneShot(opts('sql80', { 'source-tarball': tarball, 'expected-tarball-sha256': sha }), {
    root: x, env: { PATH: '/usr/bin' }, run: runner.run, nodePath: '/usr/bin/node', pin, registry: FIXTURE_REGISTRY,
    tmpDir: fs.mkdtempSync(path.join(os.tmpdir(), 'one-shot-manifest-')),
  });
  assert.equal(result.ok, false);
  assert.equal(result.details.stopped_at, 'source-recheck-before-apply');
  assert.deepEqual(result.details.error.details.differing, ['t.test.mjs']);
  assert.ok(!runner.steps().includes('apply'));
  // Re-reading the swapped tarball from disk would have passed.
  assert.equal((await compareTreeToTarball(x, tarball)).ok, true);
});

test('the same fixture passes every real source check when nothing is swapped', async () => {
  const { pin, tarball, sha, x } = fixtureRunnerTree();
  const runner = fakeRunner('sql80', pin, {
    contract: () => ({ status: 0, stdout: tap(1), stderr: '' }),
    preflight: () => ({ status: 0, stdout: json({ ok: true, details: { receipt: path.join(receiptDir(x), 'production::production-sql.json') } }), stderr: '' }),
  });
  const result = await runProductionSqlOneShot(opts('sql80', { 'source-tarball': tarball, 'expected-tarball-sha256': sha }), {
    root: x, env: { PATH: '/usr/bin' }, run: runner.run, nodePath: '/usr/bin/node', pin, registry: FIXTURE_REGISTRY,
    tmpDir: fs.mkdtempSync(path.join(os.tmpdir(), 'one-shot-manifest-')),
  });
  assert.equal(result.ok, true, JSON.stringify(result.details.error));
  assert.equal(result.details.source.tarball_sha256, sha);
  assert.equal(result.details.source.index, undefined, 'the cached index is not printed');
  assert.ok(result.details.steps.some((s) => s.step === 'source-recheck-before-apply' && s.ok));
});

test('symlinks are also resolved with realpath: s -> . plus t -> s/.. is refused', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'one-shot-realpath-'));
  const src = path.join(base, 'src');
  fs.mkdirSync(src);
  fs.writeFileSync(path.join(src, 'a.txt'), 'a');
  fs.symlinkSync('.', path.join(src, 's'));
  fs.symlinkSync('s/..', path.join(src, 't'));
  const tarball = path.join(base, `source-${COMMIT}.tar.gz`);
  assert.equal(spawnSync('tar', ['-czf', tarball, '-C', src, '.']).status, 0);
  const x = path.join(base, 'x');
  fs.mkdirSync(x);
  assert.equal(spawnSync('tar', ['-xzf', tarball, '-C', x]).status, 0);
  assert.equal(fs.realpathSync.native(path.join(x, 't')), fs.realpathSync.native(base), 'lexically inside, really the parent');
  const res = await compareTreeToTarball(x, tarball);
  assert.equal(res.ok, false);
  assert.deepEqual(res.details.escaping_symlinks, ['t']);

  // A dangling link is refused too (it cannot be shown to stay inside).
  fs.rmSync(path.join(src, 't'));
  fs.symlinkSync('missing-target', path.join(src, 't'));
  assert.equal(spawnSync('tar', ['-czf', tarball, '-C', src, '.']).status, 0);
  const y = path.join(base, 'y');
  fs.mkdirSync(y);
  assert.equal(spawnSync('tar', ['-xzf', tarball, '-C', y]).status, 0);
  assert.deepEqual((await compareTreeToTarball(y, tarball)).details.escaping_symlinks, ['t']);
});

test('OpenSSL, ICU and compile-cache variables are refused like the other loader variables', async () => {
  for (const key of ['OPENSSL_CONF', 'OPENSSL_MODULES', 'NODE_ICU_DATA', 'NODE_COMPILE_CACHE']) {
    assert.ok(LOADER_ENV_KEYS.includes(key), key);
    const { result, runner } = await oneShot({ env: { PATH: '/usr/bin', [key]: '/tmp/x' } });
    assert.equal(result.ok, false, key);
    assert.equal(result.code, CODES.DEPLOYMENT_GUARD_REQUIRED, key);
    assert.equal(runner.calls.length, 0, key);
  }
});

test('an exception in any step still returns one failure summary', async () => {
  const boom = () => { throw new Error('runner crashed'); };
  let { result, runner, tmpDir } = await oneShot({ responses: { evaluate: boom } });
  assert.equal(result.ok, false);
  assert.equal(result.code, ONE_SHOT_EXCEPTION);
  assert.equal(result.details.stopped_at, 'preflight (exception)');
  assert.match(result.details.error.message, /runner crashed/);
  assert.equal(result.details.manifest_deleted, true);
  assert.deepEqual(fs.readdirSync(tmpDir), []);
  assert.equal(result.details.warning, undefined);
  assert.ok(!runner.steps().includes('apply'));

  ({ result } = await oneShot({ responses: { apply: boom } }));
  assert.equal(result.code, ONE_SHOT_EXCEPTION);
  assert.equal(result.details.apply_child_started, true);
  assert.match(result.details.warning, /read-only --inspect before anything else/);

  ({ result } = await oneShot({ responses: { inspect: boom } }));
  assert.equal(result.details.stopped_at, 'source (exception)');

  const writes = [];
  const orig = process.stderr.write;
  process.stderr.write = (chunk) => { writes.push(String(chunk)); return true; };
  let code;
  try {
    code = await oneShotMain([
      '--migration', 'sql80', '--approval-scope', 'sql80', '--commit', COMMIT, '--workstream-id', WORKSTREAM,
      '--operator', 'michaelcarletta-cmd', '--approval-statement', STATEMENT, '--source-tarball', TARBALL,
      '--expected-tarball-sha256', TARBALL_SHA, '--phase', 'inspect',
    ], { PATH: '/usr/bin' }, {
      root: ROOT, run: boom, execArgv: [], pin: executePin('sql80'), readSourceCommit: () => `${COMMIT}\n`,
      readTarball: async () => ({ sha256: TARBALL_SHA, index: new Map() }), compareTreeToIndex: async () => ({ ok: true, details: { tarball_files: 1 } }),
    });
  } finally {
    process.stderr.write = orig;
  }
  assert.equal(code, 1);
  const printed = JSON.parse(writes.join(''));
  assert.equal(printed.code, ONE_SHOT_EXCEPTION);
  assert.equal(printed.details.stopped_at, 'source (exception)');
});

// --- recorded inspect results carry no check ids ---------------------------------

const DUP_CHECK_ID = '0b8f6f1e-2f0c-4c7e-9a51-6a3f1d2e4b5c';
const DUPLICATES = { readable: true, groups: 1, extra_events: 1, check_ids: [DUP_CHECK_ID] };

test('a failed pre-apply inspect records only picked fields, never check_ids', async () => {
  const pin = executePin('sql80');
  const { result } = await oneShot({
    responses: { inspect: () => ({ status: 1, stdout: '', stderr: json({ ok: false, code: 'SQL_COLLISION', message: 'x', details: inspectDetails('sql80', pin, { billing_duplicates: DUPLICATES }) }) }) },
  });
  assert.equal(result.ok, false);
  assert.equal(result.details.stopped_at, 'inspect');
  const text = JSON.stringify(result);
  assert.doesNotMatch(text, new RegExp(`${DUP_CHECK_ID}|check_ids|not copied`));
  assert.match(text, /"groups":1/);
});

test('a post-apply inspect that does not show the intended state records only picked fields', async () => {
  const pin = executePin('sql80');
  const { result } = await oneShot({
    responses: { 'post-apply-inspect': () => ({ status: 0, stdout: json({ ok: true, details: inspectDetails('sql80', pin, { billing_duplicates: DUPLICATES }) }), stderr: '' }) },
  });
  assert.equal(result.details.stopped_at, 'post-apply-inspect');
  assert.doesNotMatch(JSON.stringify(result), new RegExp(`${DUP_CHECK_ID}|check_ids|not copied`));
});

test('a failing post-apply inspect after a failed apply records only picked fields', async () => {
  const pin = executePin('sql80');
  const { result } = await oneShot({
    responses: {
      apply: () => ({ status: 1, stdout: '', stderr: json({ ok: false, code: 'SQL_COLLISION', message: 'COMMIT outcome is unknown', details: {} }) }),
      'post-apply-inspect': () => ({ status: 1, stdout: '', stderr: json({ ok: false, code: 'SQL_COLLISION', message: 'y', details: inspectDetails('sql80', pin, { billing_duplicates: DUPLICATES }) }) }),
    },
  });
  assert.equal(result.ok, false);
  assert.equal(result.details.post_apply_inspect.error.ok, false);
  assert.deepEqual(result.details.post_apply_inspect.error.details.billing_duplicates, { readable: true, groups: 1, extra_events: 1 });
  assert.doesNotMatch(JSON.stringify(result), new RegExp(`${DUP_CHECK_ID}|check_ids|not copied`));
});

// --- SQL 29 and SQL 30 (ops/production-sql-29-30-apply.md) -------------------------------

const LIBRARY_KEYS = Object.freeze(['sql29', 'sql30']);

test('SQL 29 and SQL 30 are registered with their own tools, pins and allowed keys', () => {
  const expected = {
    sql29: 'scripts/deployment-guard/sql29-mortgage-ops-library-parity-production-apply.mjs',
    sql30: 'scripts/deployment-guard/sql30-tenant-documents-doc-type-production-apply.mjs',
  };
  for (const key of LIBRARY_KEYS) {
    const tool = ONE_SHOT_TOOLS[key];
    assert.equal(tool.key, key);
    assert.equal(tool.script, expected[key]);
    assert.deepEqual([...tool.args], []);
    assert.equal(tool.pin_rel, LIBRARY_PRODUCTION[key].pin_rel);
    assert.equal(tool.allowed_key, `${key}_production_apply_allowed`);
    assert.equal(tool.allowed_key, LIBRARY_PRODUCTION[key].allowed_key);
    // The CLI entry runs the shared library tool for this key (--inspect / --input / --apply --input).
    const cli = fs.readFileSync(path.join(ROOT, tool.script), 'utf8');
    assert.match(cli, new RegExp(`runLibraryProductionTool\\(\\s*\\{ key: '${key}'`));
    // No hash is hard-coded in the registry: source_sha256 and the fingerprints come from the pin.
    assert.doesNotMatch(JSON.stringify(tool), /[0-9a-f]{64}/);
    const pin = realPin(key);
    assert.equal(pin.migration, key);
    assert.equal(pin.target_environment, 'production');
    assert.equal(pin.target_component, 'production-sql');
    assert.equal(pin.deployment_type, 'sql-apply');
  }
});

test('the SQL 29 and SQL 30 pre-authorization copies (execute false) are refused before any child, in both phases', async () => {
  // SQL 29's and SQL 30's committed pins were execute-authorized (owner approved 2026-10-19) and
  // are applied and retired (execute false) since their 2026-10-19 applies; their
  // pre-authorization state is an explicit copy here.
  assert.equal(realPin('sql29').execute, false);
  assert.equal(realPin('sql29').expected_live_definition_sha256, 'd8247ab9a31a7c1c57a464a768a650397059e67519f9e1522f881293e28e0079');
  assert.equal(realPin('sql30').execute, false);
  assert.equal(realPin('sql30').expected_live_definition_sha256, '37f22340383b1a5e1b1350fc602b2953c2bb72d32234456888616fd749cbf504');
  const preAuthorization = (key) => (['sql29', 'sql30'].includes(key)
    ? { ...realPin(key), execute: false, authorization: 'pending', expected_live_definition_sha256: null, staging_acceptance: { ok: false, reference: null, basis: 'Pending' } }
    : realPin(key));
  for (const key of LIBRARY_KEYS) {
    assert.equal(preAuthorization(key).execute, false, key);
    for (const phase of ['inspect', 'apply']) {
      const { result, runner } = await oneShot({ key, pin: ['sql29', 'sql30'].includes(key) ? preAuthorization(key) : null, o: { phase, 'workstream-id': `prod-${key}-committed-pin-test` } });
      assert.equal(result.ok, false, key);
      assert.equal(result.code, CODES.GUARD_APPLY_FORBIDDEN, key);
      assert.equal(result.details.stopped_at, 'pin', key);
      assert.equal(runner.calls.length, 0, key);
    }
    // Pending authorization and no staging acceptance stop at the pin even with execute flipped.
    const flipped = { ...preAuthorization(key), execute: true };
    const stopped = await oneShot({ key, pin: flipped, o: { 'workstream-id': `prod-${key}-pending-test` } });
    assert.equal(stopped.result.code, CODES.PRODUCTION_APPROVAL_REQUIRED, key);
    assert.equal(stopped.result.details.stopped_at, 'pin', key);
    assert.equal(stopped.runner.calls.length, 0, key);
    // The tool's evaluator still refuses the unrecorded pre-state and the pending authorization.
    const pending = preAuthorization(key);
    const noPre = await EVALUATORS[key]({ ...pending, live_definition_sha256: null, staging_acceptance: FIXTURE_STAGING_ACCEPTANCE }, { root: ROOT, pin: { ...pending, execute: true, staging_acceptance: FIXTURE_STAGING_ACCEPTANCE } });
    assert.equal(noPre.code, CODES.SQL_COLLISION, key);
    const withPre = { ...pending, execute: true, expected_live_definition_sha256: FIXTURE_EXPECTED_LIVE, staging_acceptance: FIXTURE_STAGING_ACCEPTANCE };
    const notApproved = await EVALUATORS[key]({ ...withPre, live_definition_sha256: FIXTURE_EXPECTED_LIVE }, { root: ROOT, pin: withPre });
    assert.equal(notApproved.code, CODES.PRODUCTION_APPROVAL_REQUIRED, key);
  }
});

test('the committed SQL 29 pin is applied and retired (execute false); it and its execute-authorized copy with execute false are refused before any child, in both phases', async () => {
  const committed = realPin('sql29');
  assert.equal(committed.execute, false);
  assert.match(committed.authorization, /^Applied to production on 2026-10-19; execute is false again/);
  assert.equal(committed.expected_live_definition_sha256, 'd8247ab9a31a7c1c57a464a768a650397059e67519f9e1522f881293e28e0079');
  assert.equal(committed.staging_acceptance.reference, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/39188780526');
  assert.equal(committed.applied.apply_ssm_command_id, '64604f67-e7f0-4152-a9a8-208543d41937');
  assert.equal(committed.applied.one_use_id, 'sql29-prod-238d917c-fdc1-4f3b-8909-a89cf8d74e8f');
  assert.deepEqual(committed.applied.receipt.before_hash, committed.expected_live_definition_sha256);
  assert.deepEqual(committed.applied.receipt.after_hash, committed.intended_replacement_sha256);
  // SQL 30's pin is applied and retired by its own record-and-retire change (asserted below).
  assert.equal(realPin('sql30').execute, false);
  assert.equal(realPin('sql30').applied.workstream_id, 'prod-sql30-tenant-documents-doc-type-20261019');
  // The execute-authorized state before the record-and-retire change, with execute false again.
  const executeFalse = { ...committed, authorization: 'Owner approved 2026-10-19 (test copy of the execute-authorized pin before its record-and-retire change)', execute: false };
  for (const pin of [null, executeFalse]) {
    for (const phase of ['inspect', 'apply']) {
      const { result, runner } = await oneShot({ key: 'sql29', pin, o: { phase, 'workstream-id': 'prod-sql29-execute-false-test' } });
      assert.equal(result.ok, false);
      assert.equal(result.code, CODES.GUARD_APPLY_FORBIDDEN);
      assert.equal(result.details.stopped_at, 'pin');
      assert.equal(runner.calls.length, 0);
    }
  }
});

test('the committed SQL 30 pin is applied and retired (execute false); it and its execute-authorized copy with execute false are refused before any child, in both phases', async () => {
  const committed = realPin('sql30');
  assert.equal(committed.execute, false);
  assert.match(committed.authorization, /^Applied to production on 2026-10-19; execute is false again/);
  assert.equal(committed.expected_live_definition_sha256, '37f22340383b1a5e1b1350fc602b2953c2bb72d32234456888616fd749cbf504');
  assert.equal(committed.staging_acceptance.reference, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/39188780526');
  assert.equal(committed.applied.apply_ssm_command_id, '84f9be05-e363-4f08-900a-c13abacda916');
  assert.equal(committed.applied.one_use_id, 'sql30-prod-f8b43a96-8a7a-418f-aaae-caf95176b964');
  assert.deepEqual(committed.applied.receipt.before_hash, committed.expected_live_definition_sha256);
  assert.deepEqual(committed.applied.receipt.after_hash, committed.intended_replacement_sha256);
  // The execute-authorized state before the record-and-retire change, with execute false again.
  const executeFalse = { ...committed, authorization: 'Owner approved 2026-10-19 (test copy of the execute-authorized pin before its record-and-retire change)', execute: false };
  for (const pin of [null, executeFalse]) {
    for (const phase of ['inspect', 'apply']) {
      const { result, runner } = await oneShot({ key: 'sql30', pin, o: { phase, 'workstream-id': 'prod-sql30-execute-false-test' } });
      assert.equal(result.ok, false);
      assert.equal(result.code, CODES.GUARD_APPLY_FORBIDDEN);
      assert.equal(result.details.stopped_at, 'pin');
      assert.equal(runner.calls.length, 0);
    }
  }
});

test('SQL 29 / SQL 30 inspect phase runs the tool --inspect, records its report and writes nothing', async () => {
  for (const key of LIBRARY_KEYS) {
    const { result, runner, tmpDir } = await oneShot({ key, o: { phase: 'inspect', 'workstream-id': `prod-${key}-inspect-test` } });
    assert.equal(result.ok, true, `${key}: ${JSON.stringify(result.details.error)}`);
    assert.deepEqual(runner.steps(), ['inspect', ...CONTRACT_STEPS]);
    assert.deepEqual(runner.calls[0].args, [ONE_SHOT_TOOLS[key].script, '--inspect']);
    assert.deepEqual(fs.readdirSync(tmpDir), []);
    const recorded = result.details.pre_apply_inspect;
    assert.equal(recorded.sql90_applied, false);
    assert.deepEqual(recorded.prerequisites_missing, []);
    assert.equal(recorded.sql29.functions_present, 0);
    assert.equal(recorded.sql30.check_shape, 'predecessor_6');
    assert.equal(recorded.counts.rows_outside_sql30_values, 0);
    assert.equal(recorded.admin_login, undefined, 'only the picked fields are recorded');
  }
});

test('SQL 29 / SQL 30 apply phase: evaluate, apply and post-apply inspect use the tool flags and the pin hashes', async () => {
  for (const key of LIBRARY_KEYS) {
    const pin = executePin(key);
    const { result, runner } = await oneShot({ key, o: { 'workstream-id': `prod-${key}-apply-test` } });
    assert.equal(result.ok, true, `${key}: ${JSON.stringify(result.details.error)}`);
    assert.deepEqual(runner.steps(), FULL);
    const script = ONE_SHOT_TOOLS[key].script;
    const byStep = Object.fromEntries(runner.calls.map((c) => [c.step, c]));
    assert.deepEqual(byStep.evaluate.args.slice(0, 2), [script, '--input']);
    assert.deepEqual(byStep.apply.args.slice(0, 3), [script, '--apply', '--input']);
    assert.deepEqual(byStep['post-apply-inspect'].args, [script, '--inspect']);
    assert.equal(result.details.applied.receipt.before_hash, pin.expected_live_definition_sha256);
    assert.equal(result.details.applied.receipt.after_hash, pin.intended_replacement_sha256);
    assert.match(result.details.one_use_id, new RegExp(`^${key}-prod-`));
  }
});

test('SQL 29 / SQL 30 source_sha256 is read from the pin: a changed pin hash is a reconciliation stop', async () => {
  for (const key of LIBRARY_KEYS) {
    const { result, runner } = await oneShot({ key, pin: executePin(key, { source_sha256: 'f'.repeat(64) }), o: { 'workstream-id': `prod-${key}-source-test` } });
    assert.equal(result.code, CODES.SOURCE_RECONCILIATION_REQUIRED, key);
    assert.equal(result.details.stopped_at, 'source', key);
    assert.equal(runner.calls.length, 0, key);
    assert.equal(result.details.error.details.pinned_source_sha256, 'f'.repeat(64));
  }
});

test('ordering: SQL 29 stops at the inspect once SQL 90 is applied (or the marker is missing)', async () => {
  const pin = executePin('sql29');
  const cases = [
    [{ sql90_applied: true, precondition_failures: ['sql90_not_applied'], apply_preconditions_met: false }, ['sql90_applied', 'precondition_failures', 'apply_preconditions_met']],
    // The one-shot's own gate holds even if a tool output claimed preconditions met.
    [{ sql90_applied: true }, ['sql90_applied']],
    [{ sql90_applied: undefined }, ['sql90_applied']],
  ];
  for (const [overrides, failed] of cases) {
    const { result, runner } = await oneShot({
      key: 'sql29',
      o: { 'workstream-id': 'prod-sql29-order-test' },
      responses: { inspect: () => ({ status: 0, stdout: json({ ok: true, details: libraryInspectDetails('sql29', pin, overrides) }), stderr: '' }) },
    });
    assert.equal(result.ok, false);
    assert.equal(result.code, CODES.DEPLOYMENT_COLLISION);
    assert.equal(result.details.stopped_at, 'inspect');
    for (const name of failed) assert.ok(result.details.error.details.failed.includes(name), `${name}: ${result.details.error.details.failed}`);
    assert.deepEqual(runner.steps(), ['inspect']);
  }
  // SQL 30 has no SQL 90 gate: its order against SQL 94 is the tool's check_is_supported_predecessor.
  assert.equal(ONE_SHOT_TOOLS.sql30.inspect_requires, undefined);
  const sql30 = executePin('sql30');
  const { result } = await oneShot({
    key: 'sql30',
    o: { 'workstream-id': 'prod-sql30-order-test' },
    responses: { inspect: () => ({ status: 0, stdout: json({ ok: true, details: libraryInspectDetails('sql30', sql30, { precondition_failures: ['check_is_supported_predecessor'], apply_preconditions_met: false }) }), stderr: '' }) },
  });
  assert.equal(result.details.stopped_at, 'inspect');
  assert.ok(result.details.error.details.failed.includes('precondition_failures'));
});

test('ordering: SQL 29 and SQL 30 run before SQL 90 and SQL 94, which list them as predecessors', () => {
  for (const key of LIBRARY_KEYS) {
    assert.deepEqual([...ONE_SHOT_TOOLS[key].runs_before], ['sql90', 'sql94']);
    for (const successor of ONE_SHOT_TOOLS[key].runs_before) assert.ok(Object.hasOwn(ONE_SHOT_TOOLS, successor), successor);
  }
  assert.ok(realPin('sql90').predecessors.includes('sql29'));
  assert.ok(realPin('sql90').predecessors.includes('sql30'));
  assert.ok(realPin('sql94').predecessors.includes('sql29'));
  // SQL 30 is optional for SQL 94 (it accepts SQL 30's CHECK or the predecessors), but SQL 30 refuses SQL 94's.
  assert.match(realPin('sql94').order_note, /SQL 30 \(optional/);
  assert.match(realPin('sql29').order_note, /^Before SQL 90/);
  assert.match(realPin('sql30').order_note, /^Before SQL 94/);
});

// --- SQL 103 (ops/production-sql-103-apply.md) ----------------------------------------------

test('SQL 103 is registered with the release tool, its pin and allowed key, and runs before SQL 29', () => {
  const tool = ONE_SHOT_TOOLS.sql103;
  assert.equal(tool.key, 'sql103');
  assert.equal(tool.script, 'scripts/deployment-guard/sql103-share-library-trigger-acl-production-apply.mjs');
  assert.equal(tool.script, RELEASE_PRODUCTION.sql103.cli);
  assert.deepEqual([...tool.args], []);
  assert.equal(tool.pin_rel, RELEASE_PRODUCTION.sql103.pin_rel);
  assert.equal(tool.allowed_key, 'sql103_production_apply_allowed');
  assert.deepEqual([...tool.runs_before], ['sql29']);
  assert.ok(Object.hasOwn(ONE_SHOT_TOOLS, 'sql29'));
  assert.equal(tool.inspect_requires, undefined);
  assert.doesNotMatch(JSON.stringify(tool), /[0-9a-f]{64}/);
  const cli = fs.readFileSync(path.join(ROOT, tool.script), 'utf8');
  assert.match(cli, /runReleaseProductionTool\(\s*\{ key: 'sql103'/);
  const pin = realPin('sql103');
  assert.equal(pin.migration, 'sql103');
  assert.deepEqual(pin.predecessors, []);
  assert.match(pin.order_note, /^Immediately before SQL 29/);
  assert.match(realPin('sql29').order_note, /^Before SQL 90/);
});

test('the committed SQL 103 pin is applied and retired (execute false); it, its execute-authorized copy with execute false and its pre-authorization copy are refused before any child, in both phases', async () => {
  const committed = realPin('sql103');
  assert.equal(committed.execute, false);
  assert.match(committed.authorization, /^Applied to production on 2026-10-19; execute is false again/);
  assert.equal(committed.expected_live_definition_sha256, 'bade6813d689c91e3c8e39e33203e64eca23cc363f557062a7669407a01d5b9c');
  assert.equal(committed.staging_acceptance.reference, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/39188618156');
  assert.equal(committed.applied.apply_ssm_command_id, '805556fa-9e70-45d3-b20b-5e68ce64db7d');
  assert.equal(committed.applied.one_use_id, 'sql103-prod-25bd6177-69b4-445c-bc10-686248723e0b');
  assert.deepEqual(committed.applied.receipt.before_hash, committed.expected_live_definition_sha256);
  assert.deepEqual(committed.applied.receipt.after_hash, committed.intended_replacement_sha256);
  // The execute-authorized state before the record-and-retire change, with execute false again.
  const executeFalse = { ...committed, authorization: 'Owner approved 2026-10-19 (test copy of the execute-authorized pin before its record-and-retire change)', execute: false };
  for (const pin of [null, executeFalse]) {
    for (const phase of ['inspect', 'apply']) {
      const { result, runner } = await oneShot({ key: 'sql103', pin, o: { phase, 'workstream-id': 'prod-sql103-execute-false-test' } });
      assert.equal(result.ok, false);
      assert.equal(result.code, CODES.GUARD_APPLY_FORBIDDEN);
      assert.equal(result.details.stopped_at, 'pin');
      assert.equal(runner.calls.length, 0);
    }
  }
  const preAuthorization = { ...committed, execute: true, authorization: 'pending', staging_acceptance: { ok: false, reference: null, basis: 'Pending' } };
  const stopped = await oneShot({ key: 'sql103', pin: preAuthorization, o: { 'workstream-id': 'prod-sql103-pending-test' } });
  assert.equal(stopped.result.code, CODES.PRODUCTION_APPROVAL_REQUIRED);
  assert.equal(stopped.runner.calls.length, 0);
});

test('SQL 103 apply phase: evaluate, apply and post-apply inspect use the tool flags and the pin hashes', async () => {
  const pin = executePin('sql103');
  const { result, runner } = await oneShot({ key: 'sql103', o: { 'workstream-id': 'prod-sql103-apply-test' } });
  assert.equal(result.ok, true, JSON.stringify(result.details.error));
  assert.deepEqual(runner.steps(), FULL);
  const script = ONE_SHOT_TOOLS.sql103.script;
  const byStep = Object.fromEntries(runner.calls.map((c) => [c.step, c]));
  assert.deepEqual(byStep.inspect.args, [script, '--inspect']);
  assert.deepEqual(byStep.evaluate.args.slice(0, 2), [script, '--input']);
  assert.deepEqual(byStep.apply.args.slice(0, 3), [script, '--apply', '--input']);
  assert.equal(result.details.applied.receipt.before_hash, pin.expected_live_definition_sha256);
  assert.equal(result.details.applied.receipt.after_hash, pin.intended_replacement_sha256);
  assert.equal(pin.intended_replacement_sha256, '4b909c5929f0357ef442a1b2ebcb6bf8312e93be257010ed8a32072accf02aae');
  assert.match(result.details.one_use_id, /^sql103-prod-/);
});
