/**
 * Production tool for SQL 186 (scripts/deployment-guard/sql186-second-loss-draft-production-apply.mjs on
 * lib/release-sql-production-apply.mjs and lib/release-sql-production-cli.mjs). A check's 2nd mortgage company gets its
 * own loss draft (owner 2026-12-07): public.idx_loss_draft_check_id redefined in place on (check, endorsement order), the
 * new SECURITY DEFINER public.aws_add_second_loss_draft(uuid, text, text) (EXECUTE checksops and the owner), and SQL
 * 166's public.aws_mortgage_desk_set_monitoring(uuid, text) acting on the request's own mortgage company's loss draft.
 * release-sql90-97-production-apply.test.mjs runs every release key (SQL 186 included) through the shared refusals;
 * this file covers SQL 186's own:
 *
 *   - the pin has the release pin shape, is pending (execute false, no pre-state, no approval) and is in step with the
 *     staging pin, the one-shot, the bypass inventory and the test lists;
 *   - predecessor and supersedes SQL 166; two functions and one index redefined in place, no column, constraint or
 *     altered relation; no overlay plan entry; the runbook, one-shot doc and README name it;
 *   - the pending pin refuses before connecting; an approved, accepted copy evaluates for the manifest built from it,
 *     and refuses with execute false, another live hash, another staging reference or a wrong phrase (SQL 166's among
 *     them); the CLI spends no receipt.
 * The behavior on PostgreSQL 16 is aws/tests/sql186-second-loss-draft-pg.test.mjs; the executor path is
 * aws/tests/release-sql186-executor.test.mjs.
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
import { RELEASE_SQL_SPECS, releaseIntendedHash, releaseIntendedState, releaseReplacedPreState, releaseStateHash } from '../../scripts/deployment-guard/lib/release-sql-state.mjs';
import {
  RELEASE_PRODUCTION,
  evaluateReleaseProductionApply,
  executeReleaseProductionApply,
  loadReleaseProductionPin,
  precheckReleaseProductionApply,
  readPinnedReleaseSql,
} from '../../scripts/deployment-guard/lib/release-sql-production-apply.mjs';
import { main } from '../../scripts/deployment-guard/sql186-second-loss-draft-production-apply.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '../..');
const KEY = 'sql186';
const SQL186_FILE = 'aws/workflows/sql/186_second_loss_draft.sql';
const ADD = 'public.aws_add_second_loss_draft(uuid, text, text)';
const SET = 'public.aws_mortgage_desk_set_monitoring(uuid, text)';
const FUNCTIONS = Object.freeze([ADD, SET]);
const INDEX = 'idx_loss_draft_check_id';
/** The expected pre-state: SQL 166's function as SQL 166 left it, the new function absent, the Supabase index. */
const DERIVED_PRE = (() => {
  const state = releaseReplacedPreState(KEY);
  state.functions[SET] = releaseIntendedState('sql166', fs.readFileSync(path.join(ROOT, STAGING.sql166.filename), 'utf8')).functions[SET];
  return releaseStateHash(KEY, state);
})();
const COMMITTED = loadReleaseProductionPin(KEY, ROOT);
const SQL96_PIN = loadReleaseProductionPin('sql96', ROOT);
const STAGING_REF = 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/0000000000';
const PRE = 'e'.repeat(64);
const readJson = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
const keyPaths = (o, p = '') => Object.entries(o).flatMap(([k, v]) => (v && typeof v === 'object' && !Array.isArray(v) ? keyPaths(v, `${p}${k}.`) : [`${p}${k}`]));
const neverConnect = async () => { throw new Error('should-not-connect'); };
const consumedPath = () => path.join(os.tmpdir(), `sql186-prod-consumed-${process.pid}-${Math.random().toString(16).slice(2)}.json`);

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
    build_timestamp: '2026-12-07T00:00:00.000Z',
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
  assert.equal(pin.production_inspect.status, 'pending');
  assert.equal(pin.production_inspect.live_definition_sha256, null);
  for (const text of ['prerequisites_missing', 'predecessors {"sql166": true}', 'index_definitions supabase_20260309012836', 'other_per_check_unique_indexes 0', 'already_applied false', 'already_applied true', 'precondition_failures', DERIVED_PRE, COMMITTED.intended_replacement_sha256]) {
    assert.ok(pin.production_inspect.note.includes(text), text);
  }
  assert.deepEqual([pin.staging_acceptance.ok, pin.staging_acceptance.reference], [false, null]);
  assert.match(pin.staging_acceptance.basis, /read-live and the staging apply of SQL 186/);
  assert.equal(pin.filename, SQL186_FILE);
  assert.equal(pin.source_sha256, staging.source_sha256);
  assert.equal(pin.staging_pin_commit, staging.commit);
  assert.equal(pin.intended_replacement_sha256, staging.intended_replacement_sha256);
  assert.equal(pin.intended_post_state.fingerprint, pin.intended_replacement_sha256);
  assert.equal(pin.intended_replacement_sha256, releaseIntendedHash(KEY, fs.readFileSync(path.join(ROOT, SQL186_FILE), 'utf8')));
  assert.deepEqual(pin.function_identities, [...FUNCTIONS]);
  assert.deepEqual(pin.function_identities, [...staging.function_identities]);
  assert.deepEqual(pin.predecessors, ['sql166']);
  assert.deepEqual(pin.predecessors, RELEASE_SQL_SPECS[KEY].predecessors);
  assert.equal(pin.authorization_phrase, 'ADD_SECOND_LOSS_DRAFT');
  for (const k of ['admin_login', 'rds_identifier', 'rds_host', 'admin_secret_arn']) assert.equal(pin[k], SQL96_PIN[k], k);
  assert.equal(pin.tooling.status, 'built');
  assert.equal(pin.tooling.production_tool, RELEASE_PRODUCTION[KEY].cli);
  assert.equal(pin.tooling.production_tool, 'scripts/deployment-guard/sql186-second-loss-draft-production-apply.mjs');
  assert.equal(pin.tooling.staging_workflow_choice, RELEASE_SQL_SPECS[KEY].choice);
  assert.equal(pin.tooling.one_shot_migration, KEY);
  assert.equal(pin.tooling.runbook, 'ops/production-sql-186-apply.md');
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
  assert.equal(tool.allowed_key, 'sql186_production_apply_allowed');
  assert.equal(tool.runs_before, undefined);
  assert.equal(tool.inspect_requires, undefined);
  assert.doesNotMatch(JSON.stringify(tool), /[0-9a-f]{64}/);
  const rows = JSON.stringify(readJson('ops/deployment-guard/bypass-inventory.json'));
  assert.match(rows, /"path":"scripts\/deployment-guard\/sql186-second-loss-draft-production-apply\.mjs","classification":"GUARDED","capabilities":\["sql186-production-apply"\]/);
  assert.match(rows, /sql184, sql185, sql186, sql187\)/);
  const scripts = readJson('package.json').scripts;
  const workflow = fs.readFileSync(path.join(ROOT, '.github/workflows/deployment-guard.yml'), 'utf8');
  for (const name of ['aws/tests/release-sql186-executor.test.mjs', 'aws/tests/release-sql186-production-apply.test.mjs', 'aws/tests/sql186-second-loss-draft-pg.test.mjs']) {
    assert.ok(scripts['test:deployment-guard'].includes(name), name);
    assert.ok(workflow.includes(name), name);
  }
});

test('order: predecessor and supersedes SQL 166 (untouched); two functions and the index redefined in place, no column, constraint or altered relation; no overlay plan entry; the runbook, one-shot doc and README name it', () => {
  const spec = RELEASE_SQL_SPECS[KEY];
  assert.deepEqual(spec.predecessors, ['sql166']);
  assert.deepEqual(spec.supersedes, ['sql166']);
  for (const absent of ['refuse_after', 'runs_before', 'production_only', 'production_noop', 'added_columns', 'constraints', 'altered_relations', 'tables', 'policies']) {
    assert.equal(spec[absent], undefined, absent);
  }
  const revokes = ['PUBLIC EXECUTE', 'anon EXECUTE', 'authenticated EXECUTE', 'service_role EXECUTE'];
  assert.deepEqual(spec.functions.map((f) => [f.identity, f.acl, f.revokes]),
    FUNCTIONS.map((identity) => [identity, ['checksops EXECUTE', 'owner EXECUTE'], revokes]));
  // SQL 166's function under the same ACL as SQL 166's spec.
  assert.deepEqual(spec.functions[1], RELEASE_SQL_SPECS.sql166.functions[0]);
  // The index, redefined in place as SQL 148 did for the Mortgage Desk; the Supabase definition is the one replaced.
  assert.deepEqual(spec.indexes.map((i) => [i.table, i.name, i.replaces.map((r) => r.label)]), [['public.loss_draft_tracking', INDEX, ['supabase_20260309012836']]]);
  assert.match(spec.indexes[0].def, /USING btree \(check_intake_item_id, COALESCE\(endorsement_order, 1\)\) WHERE \(check_intake_item_id IS NOT NULL\)$/);
  assert.match(spec.indexes[0].replaces[0].def, /USING btree \(check_intake_item_id\) WHERE \(check_intake_item_id IS NOT NULL\)$/);
  assert.deepEqual(spec.extra_preconditions, ['no_other_per_check_unique_index']);
  assert.deepEqual(Object.keys(spec.counts), ['other_per_check_unique_indexes']);
  assert.equal(spec.counts.other_per_check_unique_indexes.sql,
    RELEASE_SQL_SPECS.sql148.counts.other_per_check_unique_indexes.sql.replaceAll('public.mortgage_handling_requests', 'public.loss_draft_tracking')
      .replace("c.relname <> 'mortgage_handling_requests_one_open_per_check'", `c.relname <> '${INDEX}'`));
  assert.deepEqual(spec.definer_writes, ['public.check_audit_log', 'public.check_intake_items', 'public.check_messages',
    'public.loss_draft_audit_log', 'public.loss_draft_tracking', 'public.mortgage_handling_requests']);
  // The file's own prerequisite list, every entry, and no more.
  const text = fs.readFileSync(path.join(ROOT, SQL186_FILE), 'utf8');
  for (const name of spec.prerequisites) {
    const bare = name.replace(/^(column|role) /, '').replace(/^public\./, '');
    const [tbl, col] = bare.split('.');
    assert.ok(name.startsWith('column ') ? text.includes(`('${tbl}', '${col}')`) : text.includes(`'${name}'`), name);
  }
  const fileColumns = [...text.matchAll(/\('(loss_draft_tracking|check_intake_items|loss_draft_audit_log|check_audit_log|mortgage_handling_requests|check_messages)', '([a-z_]+)'\)/g)]
    .map((m) => `column public.${m[1]}.${m[2]}`);
  assert.deepEqual(spec.prerequisites.filter((n) => n.startsWith('column ')), fileColumns);
  // No other release migration names the new function or the index; only SQL 166 (replaced) names SQL 166's function.
  for (const key of Object.keys(RELEASE_SQL_SPECS).filter((k) => k !== KEY)) {
    const other = JSON.stringify(RELEASE_SQL_SPECS[key]);
    assert.ok(!other.includes('aws_add_second_loss_draft'), key);
    assert.ok(!other.includes(INDEX), key);
    if (key !== 'sql166') assert.ok(!other.includes('aws_mortgage_desk_set_monitoring'), key);
  }
  // SQL 166's production pin is as applied and retired; this change does not touch it.
  const sql166 = readJson(RELEASE_SQL_SPECS.sql166.production_pin_rel);
  assert.equal(sql166.execute, false);
  assert.equal(sql166.applied.result, 'applied');
  assert.match(COMMITTED.order_note, /^Predecessor and supersedes SQL 166 \(applied in production 2026-11-14, pin retired\)\. Owner 2026-12-07: "Users need to be able to add another mortgage/);
  for (const value of ['sql186_prerequisite_missing', 'sql186_definer_cannot_reach', 'sql186_unexpected_index', 'sql186_other_per_check_unique',
    'definer_can_write_relations', 'replaced_indexes_replaceable', 'other_per_check_unique_indexes', 'not_authorized', 'loss_draft_not_found',
    'second_loss_draft_exists', 'No API, Lambda or SPA change is part of this pin', DERIVED_PRE]) {
    assert.ok(COMMITTED.order_note.includes(value), value);
  }
  // Nothing in the overlay plan waits on SQL 186.
  const plan = readJson('ops/deployment-guard/production-api-overlay-plan.json');
  assert.equal(plan.sql_prerequisites?.[SQL186_FILE], undefined);
  assert.doesNotMatch(JSON.stringify(plan), /186_second_loss_draft/);
  const runbook = fs.readFileSync(path.join(ROOT, COMMITTED.tooling.runbook), 'utf8');
  for (const value of [COMMITTED.intended_replacement_sha256, COMMITTED.source_sha256, DERIVED_PRE, 'ADD_SECOND_LOSS_DRAFT']) {
    assert.ok(runbook.includes(value), value);
  }
  assert.match(runbook, /\*\*Status:\*\* staging pin execute-authorized \(wave 78\); not applied anywhere\. The production pin is pending\./);
  const oneShot = fs.readFileSync(path.join(ROOT, 'ops/production-sql-one-shot.md'), 'utf8');
  assert.match(oneShot, /\| `sql186` \|/);
  assert.match(oneShot, /`sql184`, `sql185`, `sql186`, `sql187`\) \|/);
  assert.match(fs.readFileSync(path.join(ROOT, 'ops/deployment-guard/README.md'), 'utf8'), /sql186-second-loss-draft-production-apply\.mjs --inspect/);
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
  assert.equal(allowed.details.sql186_production_apply_allowed, true);
  assert.equal((await precheckReleaseProductionApply(KEY, manifest(pin), { root: ROOT, pin, connect: neverConnect, consumedPath: consumedPath() })).ok, true);
  const otherLive = { ...manifest(pin), expected_live_definition_sha256: 'f'.repeat(64), live_definition_sha256: 'f'.repeat(64) };
  assert.equal((await evaluateReleaseProductionApply(KEY, otherLive, { root: ROOT, pin })).code, CODES.SQL_COLLISION);
  const otherStaging = { ...manifest(pin), staging_acceptance: { ok: true, reference: 'https://example.invalid/x' } };
  assert.equal((await evaluateReleaseProductionApply(KEY, otherStaging, { root: ROOT, pin })).code, CODES.PRODUCTION_APPROVAL_REQUIRED);
  // SQL 166's phrase does not authorize SQL 186.
  assert.equal((await precheckReleaseProductionApply(KEY, { ...manifest(pin), authorization_phrase: 'LET_MORTGAGE_DESK_SWITCH_LOSS_DRAFT_MONITORING' }, { root: ROOT, pin, consumedPath: consumedPath() })).code, CODES.PRODUCTION_APPROVAL_REQUIRED);
  const off = approved({ execute: false });
  const ctx = { root: ROOT, pin: off, connect: neverConnect, consumedPath: consumedPath() };
  assert.equal((await precheckReleaseProductionApply(KEY, manifest(off), ctx)).code, CODES.GUARD_APPLY_FORBIDDEN);
  assert.equal((await executeReleaseProductionApply(KEY, manifest(off), ctx)).code, CODES.GUARD_APPLY_FORBIDDEN);
  // A tampered file hash is a reconciliation stop.
  assert.equal(readPinnedReleaseSql(KEY, ROOT, { ...COMMITTED, source_sha256: 'f'.repeat(64) }).code, CODES.SQL_COLLISION);

  // CLI: --apply with the committed (pending) pin, read from disk, refuses without connecting
  // or spending a receipt; credential flags are refused.
  const file = path.join(os.tmpdir(), `sql186-cli-${process.pid}.json`);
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
