/**
 * Production tool for SQL 189 (scripts/deployment-guard/sql189-internal-check-messages-owner-only-production-apply.mjs on
 * lib/release-sql-production-apply.mjs and lib/release-sql-production-cli.mjs). A check's internal messages are read by
 * the check's own company only (owner 2026-12-08): the SELECT policies aws_select_check_messages and
 * aws_select_check_message_reads and SQL 126's public.get_check_unread_counts() move from public.aws_can_access_check to
 * public.aws_can_access_check_non_partner. No table changes. release-sql90-97-production-apply.test.mjs runs every
 * release key (SQL 189 included) through the shared refusals; this file covers SQL 189's own:
 *
 *   - the pin has the release pin shape, is pending (execute false, no pre-state, no approval) and is in step with the
 *     staging pin, the one-shot, the bypass inventory and the test lists;
 *   - predecessor SQL 126, one of whose thirteen functions the file replaces in place (supersedes SQL 126); two
 *     policies on two altered relations; the five counts are the file's own refusals; no overlay plan entry; the
 *     runbook, one-shot doc and README name it;
 *   - the pending pin refuses before connecting; an approved, accepted copy evaluates for the manifest built from it,
 *     and refuses with execute false, another live hash, another staging reference or a wrong phrase; the CLI spends no
 *     receipt.
 * The behavior on PostgreSQL 16 is aws/tests/sql189-internal-check-messages-owner-only-pg.test.mjs; the executor path is
 * aws/tests/release-sql189-executor.test.mjs.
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
import { main } from '../../scripts/deployment-guard/sql189-internal-check-messages-owner-only-production-apply.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '../..');
const KEY = 'sql189';
const SQL189_FILE = 'aws/workflows/sql/189_internal_check_messages_owner_only.sql';
const FUNCTION = 'public.get_check_unread_counts()';
const COUNTS = ['check_messages_rls_enabled', 'check_messages_check_id_uuid', 'check_messages_select_policies_replaceable',
  'check_messages_no_other_select_policy', 'check_unread_counts_definer_table'];
const POLICIES = [['public.check_messages', 'aws_select_check_messages'], ['public.check_message_reads', 'aws_select_check_message_reads']];
/** The expected pre-state: the function as SQL 126 left it (derived from SQL 126's bytes) and the two policies as
 * aws/rls/sql/12_final_select_policies.sql creates them (public.aws_can_access_check(check_id), no comment). */
const SQL126_STATE = releaseIntendedState('sql126', fs.readFileSync(path.join(ROOT, STAGING.sql126.filename), 'utf8'));
const DERIVED_PRE = releaseStateHash(KEY, {
  functions: { [FUNCTION]: SQL126_STATE.functions[FUNCTION] },
  policies: Object.fromEntries(POLICIES.map(([table, name]) => [`${table} ${name}`,
    { exists: true, cmd: 'SELECT', permissive: true, roles: ['authenticated'], qual: 'public.aws_can_access_check(check_id)', with_check: null, comment_sha256: null }])),
});
const COMMITTED = loadReleaseProductionPin(KEY, ROOT);
const SQL96_PIN = loadReleaseProductionPin('sql96', ROOT);
const STAGING_REF = 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/0000000000';
const PRE = 'e'.repeat(64);
const readJson = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
const keyPaths = (o, p = '') => Object.entries(o).flatMap(([k, v]) => (v && typeof v === 'object' && !Array.isArray(v) ? keyPaths(v, `${p}${k}.`) : [`${p}${k}`]));
const neverConnect = async () => { throw new Error('should-not-connect'); };
const consumedPath = () => path.join(os.tmpdir(), `sql189-prod-consumed-${process.pid}-${Math.random().toString(16).slice(2)}.json`);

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
  assert.equal(pin.production_inspect.status, 'pending');
  assert.equal(pin.production_inspect.live_definition_sha256, null);
  for (const text of ['prerequisites_missing []', 'predecessors { sql126: true }', 'the five counts 1', ...COUNTS, 'already_applied false', 'precondition_failures', DERIVED_PRE]) {
    assert.ok(pin.production_inspect.note.includes(text), text);
  }
  assert.deepEqual([pin.staging_acceptance.ok, pin.staging_acceptance.reference], [false, null]);
  assert.match(pin.staging_acceptance.basis, /read-live and the staging apply of SQL 189/);
  assert.equal(pin.filename, SQL189_FILE);
  assert.equal(pin.source_sha256, staging.source_sha256);
  assert.equal(pin.staging_pin_commit, staging.commit);
  assert.equal(pin.intended_replacement_sha256, staging.intended_replacement_sha256);
  assert.equal(pin.intended_post_state.fingerprint, pin.intended_replacement_sha256);
  assert.equal(pin.intended_replacement_sha256, releaseIntendedHash(KEY, fs.readFileSync(path.join(ROOT, SQL189_FILE), 'utf8')));
  assert.deepEqual(pin.function_identities, [FUNCTION]);
  assert.deepEqual(pin.function_identities, [...staging.function_identities]);
  assert.deepEqual(pin.predecessors, ['sql126']);
  assert.deepEqual(pin.predecessors, RELEASE_SQL_SPECS[KEY].predecessors);
  assert.equal(pin.authorization_phrase, 'INTERNAL_CHECK_MESSAGES_OWNER_ONLY');
  for (const k of ['admin_login', 'rds_identifier', 'rds_host', 'admin_secret_arn']) assert.equal(pin[k], SQL96_PIN[k], k);
  assert.equal(pin.tooling.status, 'built');
  assert.equal(pin.tooling.production_tool, RELEASE_PRODUCTION[KEY].cli);
  assert.equal(pin.tooling.production_tool, 'scripts/deployment-guard/sql189-internal-check-messages-owner-only-production-apply.mjs');
  assert.equal(pin.tooling.staging_workflow_choice, RELEASE_SQL_SPECS[KEY].choice);
  assert.equal(pin.tooling.one_shot_migration, KEY);
  assert.equal(pin.tooling.runbook, 'ops/production-sql-189-apply.md');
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
  assert.equal(tool.allowed_key, 'sql189_production_apply_allowed');
  assert.equal(tool.runs_before, undefined);
  assert.equal(tool.inspect_requires, undefined);
  assert.doesNotMatch(JSON.stringify(tool), /[0-9a-f]{64}/);
  const rows = JSON.stringify(readJson('ops/deployment-guard/bypass-inventory.json'));
  assert.match(rows, /"path":"scripts\/deployment-guard\/sql189-internal-check-messages-owner-only-production-apply\.mjs","classification":"GUARDED","capabilities":\["sql189-production-apply"\]/);
  assert.match(rows, /sql187, sql188, sql189, sql190, sql191, sql192, sql193, sql194, sql195, sql196, sql197, sql198, sql199, sql200, sql201, sql202, sql203, sql204, sql205, sql206, sql207, sql209, sql211\)/);
  const scripts = readJson('package.json').scripts;
  const workflow = fs.readFileSync(path.join(ROOT, '.github/workflows/deployment-guard.yml'), 'utf8');
  for (const name of ['aws/tests/release-sql189-executor.test.mjs', 'aws/tests/release-sql189-production-apply.test.mjs', 'aws/tests/sql189-internal-check-messages-owner-only-pg.test.mjs']) {
    assert.ok(scripts['test:deployment-guard'].includes(name), name);
    assert.ok(workflow.includes(name), name);
  }
});

test('order: predecessor SQL 126, one of whose thirteen functions is replaced in place (supersedes SQL 126); two policies on two altered relations; the five counts are the file\'s refusals; no overlay plan entry; the runbook, one-shot doc and README name it', () => {
  const spec = RELEASE_SQL_SPECS[KEY];
  assert.deepEqual(spec.predecessors, ['sql126']);
  assert.deepEqual(spec.supersedes, ['sql126']);
  for (const absent of ['refuse_after', 'runs_before', 'production_only', 'production_noop', 'added_columns', 'constraints', 'tables', 'indexes', 'triggers', 'definer_writes']) {
    assert.equal(spec[absent], undefined, absent);
  }
  // The function is SQL 126's, with SQL 126's ACL; the file revokes nothing (revokes is empty). SQL 126 is applied in
  // production and its pin is retired; this change does not touch it.
  assert.deepEqual(spec.functions.map((f) => [f.identity, f.acl, f.revokes]), [[FUNCTION, ['checksops EXECUTE', 'owner EXECUTE'], []]]);
  assert.deepEqual(RELEASE_SQL_SPECS.sql126.functions.find((f) => f.identity === FUNCTION).acl, ['checksops EXECUTE', 'owner EXECUTE']);
  const sql126 = loadReleaseProductionPin('sql126', ROOT);
  assert.equal(sql126.execute, false);
  assert.equal(sql126.applied.receipt.after_hash, STAGING.sql126.intended_replacement_sha256);
  assert.deepEqual(spec.policies.map((p) => [p.table, p.name]), POLICIES);
  assert.deepEqual(spec.altered_relations, POLICIES.map(([table]) => table));
  // The file's own prerequisite list, every entry, and no more.
  const text = fs.readFileSync(path.join(ROOT, SQL189_FILE), 'utf8');
  const columns = JSON.parse(/v_columns CONSTANT jsonb := '([^']+)'::jsonb;/.exec(text)[1]);
  assert.deepEqual(spec.prerequisites.filter((n) => n.startsWith('column ')).sort(),
    Object.entries(columns).flatMap(([table, names]) => names.map((name) => `column public.${table}.${name}`)).sort());
  assert.deepEqual(spec.prerequisites.filter((n) => /^public\.[a-z_]+$/.test(n)).sort(), Object.keys(columns).map((table) => `public.${table}`).sort());
  for (const name of spec.prerequisites.filter((n) => !n.startsWith('column ') && !/^public\.[a-z_]+$/.test(n))) {
    assert.ok(text.includes(`v_missing, '${name}')`), name);
  }
  assert.equal(spec.prerequisites.length, 7 + 2 + 4);
  assert.deepEqual(JSON.parse(/v_select_policies CONSTANT jsonb := '([^']+)'::jsonb;/.exec(text)[1]),
    Object.fromEntries(POLICIES.map(([table, name]) => [table.replace(/^public\./, ''), name])));
  // The five counts are the file's other refusals, read beforehand with the file's own conditions.
  assert.deepEqual(spec.extra_preconditions, COUNTS);
  assert.deepEqual(Object.keys(spec.counts), COUNTS);
  const flat = (sql) => sql.replace(/\s+/g, ' ');
  const file = flat(text);
  assert.ok(flat(spec.counts.check_messages_rls_enabled.sql).includes('c.relrowsecurity'));
  assert.ok(file.includes('SELECT c.relrowsecurity FROM pg_catalog.pg_class c'));
  assert.ok(flat(spec.counts.check_messages_check_id_uuid.sql).includes("a.attname = 'check_id' AND NOT a.attisdropped AND a.atttypid = 'pg_catalog.uuid'::pg_catalog.regtype"));
  assert.ok(file.includes("(v_column <> 'check_id' OR a.atttypid = 'uuid'::regtype)"));
  assert.ok(flat(spec.counts.check_messages_select_policies_replaceable.sql).includes("NOT (p.polcmd = 'r' AND p.polpermissive AND p.polroles = ARRAY("));
  assert.ok(file.includes("AND NOT (p.polcmd = 'r' AND p.polpermissive AND p.polroles = ARRAY[v_authenticated]::oid[])"));
  const otherRule = "IS DISTINCT FROM 'aws_can_write_check(check_id)'";
  assert.ok(flat(spec.counts.check_messages_no_other_select_policy.sql).includes("p.polpermissive AND p.polcmd IN ('r', '*')"));
  assert.ok(flat(spec.counts.check_messages_no_other_select_policy.sql).includes(otherRule));
  assert.ok(file.includes(otherRule));
  const definer = "p.oid = pg_catalog.to_regprocedure('public.get_check_unread_counts()') AND p.prosecdef AND p.proretset";
  assert.ok(flat(spec.counts.check_unread_counts_definer_table.sql).includes(definer));
  assert.ok(file.includes(definer));
  // No other release migration names the two policies; only SQL 126 defines the function.
  for (const key of Object.keys(RELEASE_SQL_SPECS).filter((k) => k !== KEY)) {
    const other = RELEASE_SQL_SPECS[key];
    assert.ok(!JSON.stringify(other).includes('aws_select_check_message'), key);
    assert.ok(!(other.functions || []).some((f) => f.identity === FUNCTION) || key === 'sql126', key);
  }
  assert.match(COMMITTED.order_note, /^Predecessor and supersedes SQL 126 \(applied to production 2026-10-29\): SQL 189 replaces one of SQL 126's thirteen functions in place/);
  for (const value of ['sql189_prerequisite_missing', 'sql189_unexpected_policy', 'sql189_unexpected_function', ...COUNTS,
    'altered_relations_owned_by_login', 'functions_owned_by_login', 'function_acl_replaceable', 'predecessors_applied',
    'No refuse_after is added to SQL 126', 'No API, Lambda or SPA change is part of this pin', DERIVED_PRE,
    STAGING[KEY].superseded_intended_sha256.sql126, STAGING.sql126.intended_replacement_sha256]) {
    assert.ok(COMMITTED.order_note.includes(value), value);
  }
  // Nothing in the overlay plan waits on SQL 189.
  const plan = readJson('ops/deployment-guard/production-api-overlay-plan.json');
  assert.equal(plan.sql_prerequisites?.[SQL189_FILE], undefined);
  assert.doesNotMatch(JSON.stringify(plan), /189_internal_check_messages_owner_only/);
  const runbook = fs.readFileSync(path.join(ROOT, COMMITTED.tooling.runbook), 'utf8');
  for (const value of [COMMITTED.intended_replacement_sha256, COMMITTED.source_sha256, DERIVED_PRE, 'INTERNAL_CHECK_MESSAGES_OWNER_ONLY',
    STAGING[KEY].superseded_intended_sha256.sql126, ...COUNTS]) {
    assert.ok(runbook.includes(value), value);
  }
  assert.match(runbook, /\*\*Status:\*\* withdrawn by the owner on 2026-12-09, never applied anywhere\. The staging pin is back to `execute: false`/);
  const oneShot = fs.readFileSync(path.join(ROOT, 'ops/production-sql-one-shot.md'), 'utf8');
  assert.match(oneShot, /\| `sql189` \|/);
  assert.match(oneShot, /`sql187`, `sql188`, `sql189`, `sql190`, `sql191`, `sql192`, `sql193`, `sql194`, `sql195`, `sql196`, `sql197`, `sql198`, `sql199`, `sql200`, `sql201`, `sql202`, `sql203`, `sql204`, `sql205`, `sql206`, `sql207`, `sql209`, `sql211`\) \|/);
  assert.match(fs.readFileSync(path.join(ROOT, 'ops/deployment-guard/README.md'), 'utf8'), /sql189-internal-check-messages-owner-only-production-apply\.mjs --inspect/);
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
  assert.equal(allowed.details.sql189_production_apply_allowed, true);
  assert.equal((await precheckReleaseProductionApply(KEY, manifest(pin), { root: ROOT, pin, connect: neverConnect, consumedPath: consumedPath() })).ok, true);
  const otherLive = { ...manifest(pin), expected_live_definition_sha256: 'f'.repeat(64), live_definition_sha256: 'f'.repeat(64) };
  assert.equal((await evaluateReleaseProductionApply(KEY, otherLive, { root: ROOT, pin })).code, CODES.SQL_COLLISION);
  const otherStaging = { ...manifest(pin), staging_acceptance: { ok: true, reference: 'https://example.invalid/x' } };
  assert.equal((await evaluateReleaseProductionApply(KEY, otherStaging, { root: ROOT, pin })).code, CODES.PRODUCTION_APPROVAL_REQUIRED);
  // SQL 126's phrase does not authorize SQL 189.
  assert.equal((await precheckReleaseProductionApply(KEY, { ...manifest(pin), authorization_phrase: 'APPLY_DEFINER_READS_CALLER_GATES' }, { root: ROOT, pin, consumedPath: consumedPath() })).code, CODES.PRODUCTION_APPROVAL_REQUIRED);
  const off = approved({ execute: false });
  const ctx = { root: ROOT, pin: off, connect: neverConnect, consumedPath: consumedPath() };
  assert.equal((await precheckReleaseProductionApply(KEY, manifest(off), ctx)).code, CODES.GUARD_APPLY_FORBIDDEN);
  assert.equal((await executeReleaseProductionApply(KEY, manifest(off), ctx)).code, CODES.GUARD_APPLY_FORBIDDEN);
  // A tampered file hash is a reconciliation stop.
  assert.equal(readPinnedReleaseSql(KEY, ROOT, { ...COMMITTED, source_sha256: 'f'.repeat(64) }).code, CODES.SQL_COLLISION);

  // CLI: --apply with the committed (pending) pin, read from disk, refuses without connecting
  // or spending a receipt; credential flags are refused.
  const file = path.join(os.tmpdir(), `sql189-cli-${process.pid}.json`);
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
