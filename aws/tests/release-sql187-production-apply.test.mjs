/**
 * Production tool for SQL 187 (scripts/deployment-guard/sql187-partner-api-connections-production-apply.mjs on
 * lib/release-sql-production-apply.mjs and lib/release-sql-production-cli.mjs). The database half of the partner API
 * (owner 2026-12-07): four tables (RLS on, no policy, no grant), sixteen functions (EXECUTE checksops on twelve) and one
 * AFTER UPDATE trigger on check_intake_items that queues a partner's events.
 * release-sql90-97-production-apply.test.mjs runs every release key (SQL 187 included) through the shared refusals;
 * this file covers SQL 187's own:
 *
 *   - the pin has the release pin shape; it is execute-authorized (owner-approved pin change of 2026-12-08) with the
 *     recorded production pre-state (read-only inspect SSM d670653f; everything SQL 187 creates absent, the same as
 *     staging's) and the staging apply (run 47923346574) as its acceptance; it is in step with the staging pin, the
 *     one-shot, the bypass inventory and the test lists;
 *   - no predecessor, supersedes nothing; four tables, sixteen functions and one trigger, one altered relation
 *     (check_intake_items, for the trigger), no column or constraint on an existing table; the overlay plan holds only
 *     the DB validator on it (recorded live in staging, not in production); the runbook, one-shot doc and README name it;
 *   - the pending (pre-authorization) pin refuses before connecting; the committed pin allows only the manifest bound
 *     to its recorded pre-state; an approved, accepted copy evaluates for the manifest built from it,
 *     and refuses with execute false, another live hash, another staging reference or a wrong phrase; the CLI spends no
 *     receipt.
 * The behavior on PostgreSQL 16 is aws/tests/sql187-partner-api-connections-pg.test.mjs; the executor path is
 * aws/tests/release-sql187-executor.test.mjs.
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
import { main } from '../../scripts/deployment-guard/sql187-partner-api-connections-production-apply.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '../..');
const KEY = 'sql187';
const SQL187_FILE = 'aws/workflows/sql/187_partner_api_connections.sql';
const TABLES = Object.freeze(['public.partner_api_connections', 'public.partner_api_check_links', 'public.partner_api_events', 'public.partner_api_rate_windows']);
const OWNER_ONLY = Object.freeze(['public.aws_partner_api_check_snapshot(uuid, uuid)', 'public.aws_partner_api_enqueue(uuid, text, text, jsonb)',
  'public.aws_partner_api_caller_connection(uuid)', 'public.aws_partner_api_on_check_change()']);
const TRIGGER = 'aws_partner_api_check_change';
/** The expected pre-state: everything SQL 187 creates absent. */
const DERIVED_PRE = releaseStateHash(KEY, {});
const COMMITTED = loadReleaseProductionPin(KEY, ROOT);
const SQL96_PIN = loadReleaseProductionPin('sql96', ROOT);
const STAGING_REF = 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/0000000000';
const PRE = 'e'.repeat(64);
// SQL 187's recorded production pre-state (read-only inspect of 2026-12-08, SSM d670653f, main 41834d33): everything SQL
// 187 creates absent; the derived absent state, the same one staging read before its apply.
const PRODUCTION_PRE = '2148616af3371d6cea67bcfe0597cc26d768c0d62d1238e370624c809284256d';
// The guarded staging apply (from the same pre-state).
const STAGING_ACCEPTANCE_REF = 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/47923346574';
// The owner's words for SQL 187, quoted in the authorization.
const OWNER_WORDS = Object.freeze(['"keep the caps and start the SQL 187 tooling PR"', '"start the staging executor deploy for SQL 187 once it merges"',
  '"I approve the staging read-live for SQL 187"', '"open the staging pin PR for SQL 187"', '"Merge 2257"', '"run the staging executor redeploy for SQL 187"',
  '"Run the fresh staging read-live and then the staging apply for SQL 187"', '"Run the post-apply staging read-live for SQL 187"',
  '"Run the read-only production inspect for SQL 187"', '"Open the production pin PR for SQL 187"']);
const readJson = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
const keyPaths = (o, p = '') => Object.entries(o).flatMap(([k, v]) => (v && typeof v === 'object' && !Array.isArray(v) ? keyPaths(v, `${p}${k}.`) : [`${p}${k}`]));
const neverConnect = async () => { throw new Error('should-not-connect'); };
const consumedPath = () => path.join(os.tmpdir(), `sql187-prod-consumed-${process.pid}-${Math.random().toString(16).slice(2)}.json`);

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

test('pin: the release pin shape, execute-authorized on the staging apply, in step with the staging pin, the one-shot, the inventory and the test lists', () => {
  const pin = COMMITTED;
  const staging = STAGING[KEY];
  const shape = new Set(keyPaths(SQL96_PIN).filter((k) => !/^(applied|production_evidence)(\.|$)/.test(k)));
  assert.deepEqual([...shape].filter((k) => !keyPaths(pin).includes(k)), [], 'lacks the engine pin shape');
  assert.deepEqual(keyPaths(pin).filter((k) => !shape.has(k)), []);
  assert.equal(pin.id, RELEASE_SQL_SPECS[KEY].production_pin_rel.split('/').pop().replace(/\.json$/, ''));
  assert.equal(pin.migration, KEY);
  // Owner-approved pin change of 2026-12-08: the read-only production inspect (SSM d670653f, main 41834d33) recorded as
  // the pre-state; the staging apply (run 47923346574, from the same pre-state) as the acceptance.
  assert.equal(pin.execute, true);
  assert.match(pin.authorization, /^Owner approved 2026-12-08 /);
  for (const words of OWNER_WORDS) assert.ok(pin.authorization.includes(words), words);
  assert.match(pin.authorization, /approving this pin change, "Open the production pin PR for SQL 187", none of them the run-time words for a production apply run/);
  assert.ok(pin.authorization.includes(`${PRODUCTION_PRE} -> ${pin.intended_replacement_sha256}`));
  assert.match(pin.authorization, /execute true takes effect only when the owner reviews and merges this change\. It does not itself run or approve a run/);
  assert.match(pin.authorization, /each apply still needs the owner's run-time approval/);
  assert.equal(pin.expected_live_definition_sha256, PRODUCTION_PRE);
  assert.equal(PRODUCTION_PRE, DERIVED_PRE);
  // Staging's pre-state is production's: everything SQL 187 creates absent in both.
  assert.equal(pin.expected_live_definition_sha256, staging.expected_live_definition_sha256);
  assert.notEqual(pin.expected_live_definition_sha256, pin.intended_replacement_sha256);
  assert.equal(pin.applied, undefined);
  assert.equal(pin.production_inspect.status, 'recorded');
  assert.equal(pin.production_inspect.date, '2026-12-08');
  assert.equal(pin.production_inspect.live_definition_sha256, PRODUCTION_PRE);
  assert.equal(pin.production_inspect.ssm_command_id, 'd670653f-558e-4208-86d3-3090bf125f9c');
  assert.equal(pin.production_inspect.source_commit, '41834d33e87063b04c335fe56859dc99703fdd6c');
  assert.equal(pin.production_inspect.read_only, true);
  assert.equal(pin.production_inspect.connected_as, 'checksops_admin');
  assert.equal(pin.production_inspect.apply_preconditions_met, false);
  assert.deepEqual(pin.production_inspect.precondition_failures, []);
  for (const text of ['bec26a16809f47a7e2393ff30e2d9beed065ecad87a9e572a1361b311aa9b47c', 'run 47982588575',
    'already_applied false, missing_dependencies [], prerequisites_missing [], predecessors {}, successors_applied [], precondition_failures []',
    'ok true, read_only true, source_ok true, connected as checksops_admin, pin_execute false',
    'the sixteen functions absent', 'the four tables absent', 'definer_writes ok for all 3',
    'prerequisites_missing []', 'predecessors {}', 'definer_can_write_relations', DERIVED_PRE, COMMITTED.intended_replacement_sha256]) {
    assert.ok(pin.production_inspect.note.includes(text), text);
  }
  assert.match(pin.production_inspect.note, /If already_applied is true, prerequisites_missing is not \[\] or precondition_failures is not \[\], stop/);
  assert.ok(pin.production_inspect.note.includes(' Earlier: Pending: no release-engine production inspect has been run for SQL 187 yet'));
  assert.deepEqual([pin.staging_acceptance.ok, pin.staging_acceptance.reference], [true, STAGING_ACCEPTANCE_REF]);
  assert.match(pin.staging_acceptance.basis, /^Guarded staging SQL executor apply of sql187-partner-api-connections, run 47923346574/);
  assert.match(pin.staging_acceptance.basis, /wave 79/);
  assert.match(pin.staging_acceptance.basis, /executor inspect run 47921333798/);
  assert.match(pin.staging_acceptance.basis, /read-live run 47922715303/);
  assert.ok(pin.staging_acceptance.basis.includes(`before ${staging.expected_live_definition_sha256}, after ${pin.intended_replacement_sha256} == intended`));
  assert.match(pin.staging_acceptance.basis, /Read-live run 47981916955 .* then reported already_applied true/);
  assert.match(pin.staging_acceptance.basis, /Staging's pre-state is production's/);
  assert.deepEqual(Object.keys(pin.staging_acceptance).sort(), ['basis', 'ok', 'reference']);
  assert.equal(pin.filename, SQL187_FILE);
  assert.equal(pin.source_sha256, staging.source_sha256);
  assert.equal(pin.staging_pin_commit, staging.commit);
  assert.equal(pin.intended_replacement_sha256, staging.intended_replacement_sha256);
  assert.equal(pin.intended_post_state.fingerprint, pin.intended_replacement_sha256);
  assert.equal(pin.intended_replacement_sha256, releaseIntendedHash(KEY, fs.readFileSync(path.join(ROOT, SQL187_FILE), 'utf8')));
  assert.equal(pin.function_identities.length, 16);
  assert.deepEqual(pin.function_identities, [...staging.function_identities]);
  assert.deepEqual(pin.function_identities, RELEASE_SQL_SPECS[KEY].functions.map((f) => f.identity));
  assert.deepEqual(pin.predecessors, []);
  assert.deepEqual(pin.predecessors, RELEASE_SQL_SPECS[KEY].predecessors);
  assert.equal(pin.authorization_phrase, 'ADD_PARTNER_API_CONNECTIONS');
  for (const k of ['admin_login', 'rds_identifier', 'rds_host', 'admin_secret_arn']) assert.equal(pin[k], SQL96_PIN[k], k);
  assert.equal(pin.tooling.status, 'built');
  assert.equal(pin.tooling.production_tool, RELEASE_PRODUCTION[KEY].cli);
  assert.equal(pin.tooling.production_tool, 'scripts/deployment-guard/sql187-partner-api-connections-production-apply.mjs');
  assert.equal(pin.tooling.staging_workflow_choice, RELEASE_SQL_SPECS[KEY].choice);
  assert.equal(pin.tooling.one_shot_migration, KEY);
  assert.equal(pin.tooling.runbook, 'ops/production-sql-187-apply.md');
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
  assert.equal(tool.allowed_key, 'sql187_production_apply_allowed');
  assert.equal(tool.runs_before, undefined);
  assert.equal(tool.inspect_requires, undefined);
  assert.doesNotMatch(JSON.stringify(tool), /[0-9a-f]{64}/);
  const rows = JSON.stringify(readJson('ops/deployment-guard/bypass-inventory.json'));
  assert.match(rows, /"path":"scripts\/deployment-guard\/sql187-partner-api-connections-production-apply\.mjs","classification":"GUARDED","capabilities":\["sql187-production-apply"\]/);
  assert.match(rows, /sql185, sql186, sql187\)/);
  const scripts = readJson('package.json').scripts;
  const workflow = fs.readFileSync(path.join(ROOT, '.github/workflows/deployment-guard.yml'), 'utf8');
  for (const name of ['aws/tests/release-sql187-executor.test.mjs', 'aws/tests/release-sql187-production-apply.test.mjs', 'aws/tests/sql187-partner-api-connections-pg.test.mjs']) {
    assert.ok(scripts['test:deployment-guard'].includes(name), name);
    assert.ok(workflow.includes(name), name);
  }
});

test('order: no predecessor, supersedes nothing; four tables, sixteen functions and one trigger, check_intake_items altered for the trigger only; no overlay plan entry; the runbook, one-shot doc and README name it', () => {
  const spec = RELEASE_SQL_SPECS[KEY];
  assert.deepEqual(spec.predecessors, []);
  for (const absent of ['supersedes', 'refuse_after', 'runs_before', 'production_only', 'production_noop', 'added_columns', 'constraints', 'policies', 'indexes',
    'table_privileges', 'column_acl', 'acl_functions', 'dropped_functions', 'counts', 'extra_preconditions']) {
    assert.equal(spec[absent], undefined, absent);
  }
  const revokes = ['PUBLIC EXECUTE', 'anon EXECUTE', 'authenticated EXECUTE', 'service_role EXECUTE'];
  assert.deepEqual(spec.functions.map((f) => [f.identity, f.acl, f.revokes]), COMMITTED.function_identities.map((identity) => [identity,
    OWNER_ONLY.includes(identity) ? ['owner EXECUTE'] : ['checksops EXECUTE', 'owner EXECUTE'], revokes]));
  assert.equal(spec.functions.filter((f) => f.acl.includes('checksops EXECUTE')).length, 12);
  assert.deepEqual(spec.tables.map((t) => [t.name, t.rls, t.forced, t.acl]), TABLES.map((name) => [name, true, false, []]));
  assert.deepEqual(spec.triggers.map((tr) => [tr.table, tr.name]), [['public.check_intake_items', TRIGGER]]);
  assert.match(spec.triggers[0].def, /^CREATE TRIGGER aws_partner_api_check_change AFTER UPDATE ON public\.check_intake_items FOR EACH ROW WHEN \(.*\) EXECUTE FUNCTION public\.aws_partner_api_on_check_change\(\)$/);
  assert.deepEqual(spec.altered_relations, ['public.check_intake_items']);
  assert.deepEqual(spec.definer_writes, ['public.tenants', 'public.tenant_users', 'public.check_intake_items']);
  // The file's own prerequisite list, every entry.
  const text = fs.readFileSync(path.join(ROOT, SQL187_FILE), 'utf8');
  for (const name of spec.prerequisites) {
    const bare = name.replace(/^(column|role) /, '').replace(/^public\./, '');
    const [tbl, col] = bare.split('.');
    if (name.startsWith('column ')) assert.ok(text.includes(`('${tbl}', '${col}')`), name);
    else if (/^public\.[a-z_]+$/.test(name)) assert.ok(text.includes(`('${bare}', '`), name);
    else assert.ok(text.includes(`'${name}'`), name);
  }
  // No other release migration names the tables, the functions or the trigger.
  for (const key of Object.keys(RELEASE_SQL_SPECS).filter((k) => k !== KEY)) {
    const other = JSON.stringify(RELEASE_SQL_SPECS[key]);
    assert.ok(!other.includes('partner_api_'), key);
  }
  assert.match(COMMITTED.order_note, /^No predecessor; SQL 187 replaces, supersedes and refuses after nothing, and nothing names it\. Owner 2026-12-07: "ClaimTitan is interested in integrating with ChecksOps"/);
  for (const value of ['sql187_prerequisite_missing', 'sql187_unexpected_table', 'sql187_partner_event_failed', 'created_tables_absent_or_intended',
    'altered_relations_owned_by_login', 'definer_can_write_relations', 'not_authorized', 'invalid_key', 'connection_suspended', 'rate_limited',
    'at most 10 active connections per company', '120 requests per minute', 'public.partner_api_events_sequence_seq',
    'No API, Lambda or SPA change is part of this pin', DERIVED_PRE]) {
    assert.ok(COMMITTED.order_note.includes(value), value);
  }
  // Only the DB validator waits on SQL 187 (2026-12-08, owner "Fix it"): its bytes justify the trigger on check_intake_items by
  // name (199). SQL 187 is recorded live in staging (staging-sql-live.json, run 47923346574) and not in production, so the
  // validator's production overlay is held until SQL 187's production record.
  const plan = readJson('ops/deployment-guard/production-api-overlay-plan.json');
  assert.equal(plan.sql_prerequisites?.[SQL187_FILE], undefined);
  assert.deepEqual(Object.keys(plan.members).filter((m) => plan.members[m].sql_before === SQL187_FILE), ['db-readonly-validate.mjs']);
  const staging187 = readJson('ops/deployment-guard/staging-sql-live.json').sql[SQL187_FILE];
  assert.equal(staging187.verified_live, true);
  assert.match(staging187.evidence, /run 47923346574/);
  const validator = fs.readFileSync(path.join(ROOT, 'aws/functions/api/db-readonly-validate.mjs'), 'utf8');
  assert.match(validator, /export const EXPECTED_PUBLIC_TRIGGERS = 199;/);
  assert.match(validator, /table: 'check_intake_items',\n\s+trigger: 'aws_partner_api_check_change',\n\s+functionName: 'aws_partner_api_on_check_change'/);
  const runbook = fs.readFileSync(path.join(ROOT, COMMITTED.tooling.runbook), 'utf8');
  for (const value of [COMMITTED.intended_replacement_sha256, COMMITTED.source_sha256, DERIVED_PRE, 'ADD_PARTNER_API_CONNECTIONS', 'tables[].identity']) {
    assert.ok(runbook.includes(value), value);
  }
  assert.ok(runbook.includes("**Status:** applied in staging (wave 79, 2026-12-07, apply run 47923346574); staging acceptance: the staging apply under the owner's run approval (\"Run the fresh staging read-live and then the staging apply for SQL 187\"); production pin execute-authorized on production's own pre-state (read-only inspect SSM `d670653f-558e-4208-86d3-3090bf125f9c`, 2026-12-08) by the owner-reviewed pin change; not applied in production."));
  assert.match(runbook, /\*\*Production inspect \(2026-12-08\)\.\*\* Read-only `--inspect`/);
  const oneShot = fs.readFileSync(path.join(ROOT, 'ops/production-sql-one-shot.md'), 'utf8');
  assert.match(oneShot, /\| `sql187` \|/);
  assert.match(oneShot, /`sql185`, `sql186`, `sql187`\) \|/);
  assert.match(fs.readFileSync(path.join(ROOT, 'ops/deployment-guard/README.md'), 'utf8'), /sql187-partner-api-connections-production-apply\.mjs --inspect/);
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
  const committedOk = await evaluateReleaseProductionApply(KEY, manifest(COMMITTED), { root: ROOT });
  assert.equal(committedOk.ok, true, JSON.stringify(committedOk));
  assert.equal(committedOk.details.sql187_production_apply_allowed, true);
  assert.equal(committedOk.details.staging_acceptance, STAGING_ACCEPTANCE_REF);
  assert.equal((await evaluateReleaseProductionApply(KEY, { ...manifest(COMMITTED), live_definition_sha256: PRE, expected_live_definition_sha256: PRE }, { root: ROOT })).code, CODES.SQL_COLLISION);
  const onIntended = COMMITTED.intended_replacement_sha256;
  assert.equal((await evaluateReleaseProductionApply(KEY, { ...manifest(COMMITTED), live_definition_sha256: onIntended, expected_live_definition_sha256: onIntended }, { root: ROOT })).ok, false);

  const pin = approved();
  const allowed = await evaluateReleaseProductionApply(KEY, manifest(pin), { root: ROOT, pin });
  assert.equal(allowed.ok, true, JSON.stringify(allowed));
  assert.equal(allowed.details.sql187_production_apply_allowed, true);
  assert.equal((await precheckReleaseProductionApply(KEY, manifest(pin), { root: ROOT, pin, connect: neverConnect, consumedPath: consumedPath() })).ok, true);
  const otherLive = { ...manifest(pin), expected_live_definition_sha256: 'f'.repeat(64), live_definition_sha256: 'f'.repeat(64) };
  assert.equal((await evaluateReleaseProductionApply(KEY, otherLive, { root: ROOT, pin })).code, CODES.SQL_COLLISION);
  const otherStaging = { ...manifest(pin), staging_acceptance: { ok: true, reference: 'https://example.invalid/x' } };
  assert.equal((await evaluateReleaseProductionApply(KEY, otherStaging, { root: ROOT, pin })).code, CODES.PRODUCTION_APPROVAL_REQUIRED);
  // Another migration's phrase (SQL 176's, SQL 186's) does not authorize SQL 187.
  for (const phrase of ['QUEUE_PUSH_NOTIFICATIONS', 'ADD_SECOND_LOSS_DRAFT']) {
    assert.equal((await precheckReleaseProductionApply(KEY, { ...manifest(pin), authorization_phrase: phrase }, { root: ROOT, pin, consumedPath: consumedPath() })).code, CODES.PRODUCTION_APPROVAL_REQUIRED, phrase);
  }
  const off = approved({ execute: false });
  const ctx = { root: ROOT, pin: off, connect: neverConnect, consumedPath: consumedPath() };
  assert.equal((await precheckReleaseProductionApply(KEY, manifest(off), ctx)).code, CODES.GUARD_APPLY_FORBIDDEN);
  assert.equal((await executeReleaseProductionApply(KEY, manifest(off), ctx)).code, CODES.GUARD_APPLY_FORBIDDEN);
  // A tampered file hash is a reconciliation stop.
  assert.equal(readPinnedReleaseSql(KEY, ROOT, { ...COMMITTED, source_sha256: 'f'.repeat(64) }).code, CODES.SQL_COLLISION);

  // CLI: --apply with the committed pin, read from disk, and a manifest on another pre-state refuses without connecting
  // or spending a receipt; credential flags are refused.
  const file = path.join(os.tmpdir(), `sql187-cli-${process.pid}.json`);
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
