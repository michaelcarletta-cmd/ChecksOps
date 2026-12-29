/**
 * Production tool for SQL 194 (scripts/deployment-guard/sql194-review-fees-link-days-email-message-production-apply.mjs
 * on lib/release-sql-production-apply.mjs and lib/release-sql-production-cli.mjs). Stakeholder fees, per-check signing
 * link days and an edited endorsement email. Owner 2026-12-14: "I want all of these built".
 * release-sql90-97-production-apply.test.mjs runs every release key (SQL 194 included) through the shared refusals; this
 * file covers SQL 194's own:
 *
 *   - the pin has the release pin shape; it was execute-authorized (owner-approved pin change of 2026-12-14, #2404), is
 *     applied (2026-12-14, the owner's "Yes" to "Should I run the SQL 194 production apply now?") and retired (execute
 *     false, the apply run recorded in applied), with the recorded production pre-state (read-only inspect SSM 229a25e2; SQL 193's claim in place, the same as staging's) and
 *     the staging apply (run 49415249428) as its acceptance; it is in step with the staging pin, the one-shot, the
 *     bypass inventory and the test lists;
 *   - predecessor and superseded SQL 193 (its claim replaced in place, same ACL); the prerequisites are the file's own
 *     list; no overlay plan entry; the runbook, one-shot doc and README name it;
 *   - the pending (pre-authorization) pin refuses before connecting; the committed (retired) pin refuses before
 *     connecting, and an execute-authorized copy of it allows only the manifest bound to its recorded pre-state; an approved, accepted copy evaluates for the manifest built from it,
 *     and refuses with execute false, another live hash, another staging reference or a wrong phrase; the CLI spends no
 *     receipt.
 * The behavior on PostgreSQL 16 is aws/tests/sql194-review-fees-link-days-email-message-pg.test.mjs; the executor path is
 * aws/tests/release-sql194-executor.test.mjs.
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
import { main } from '../../scripts/deployment-guard/sql194-review-fees-link-days-email-message-production-apply.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '../..');
const KEY = 'sql194';
const SQL194_FILE = 'aws/workflows/sql/194_review_fees_link_days_email_message.sql';
const CLAIM = 'public.aws_endorsement_reminders_claim(timestamp with time zone, integer)';
const MESSAGES = 'public.aws_endorsement_reminder_messages(uuid[])';
const sha = (text) => createHash('sha256').update(text).digest('hex');
/** The expected pre-state: the claim as SQL 193 left it (derived from SQL 193's bytes), every other object absent. */
const SQL193_STATE = releaseIntendedState('sql193', fs.readFileSync(path.join(ROOT, STAGING.sql193.filename), 'utf8'));
const DERIVED_PRE = releaseStateHash(KEY, { functions: { [CLAIM]: SQL193_STATE.functions[CLAIM] } });
const COMMITTED = loadReleaseProductionPin(KEY, ROOT);
const SQL96_PIN = loadReleaseProductionPin('sql96', ROOT);
// SQL 194's recorded production pre-state (read-only inspect of 2026-12-14, SSM 229a25e2, main 8d910a10): SQL 193's claim in
// place, every other object absent; the derived pre-state, the same one staging read before its apply.
const PRODUCTION_PRE = '5195b0cd56a24f3f6ab81f13a3022fbe9234cd1fba5ea4590f154efadc8e5e38';
// The guarded staging apply (from the same pre-state).
const STAGING_ACCEPTANCE_REF = 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/49415249428';
// The owner's words for SQL 194, quoted in the authorization.
const OWNER_WORDS = Object.freeze(['"I want all of these built"', '"Start the SQL 194 staging read-live"', '"Merge 2391 first, then run the staging deploy"',
  '"Y yes"', '"Run the production inspect"']);
const STAGING_REF = 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/0000000000';
const PRE = 'e'.repeat(64);
const readJson = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
const keyPaths = (o, p = '') => Object.entries(o).flatMap(([k, v]) => (v && typeof v === 'object' && !Array.isArray(v) ? keyPaths(v, `${p}${k}.`) : [`${p}${k}`]));
const neverConnect = async () => { throw new Error('should-not-connect'); };
const consumedPath = () => path.join(os.tmpdir(), `sql194-prod-consumed-${process.pid}-${Math.random().toString(16).slice(2)}.json`);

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
    build_timestamp: '2026-12-14T00:00:00.000Z',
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

test('pin: the release pin shape, applied and retired (owner approved 2026-12-14 on the staging apply; applied 2026-12-14), in step with the staging pin, the one-shot, the inventory and the test lists', () => {
  const pin = COMMITTED;
  const staging = STAGING[KEY];
  const shape = new Set(keyPaths(SQL96_PIN).filter((k) => !/^(applied|production_evidence)(\.|$)/.test(k)));
  assert.deepEqual([...shape].filter((k) => !keyPaths(pin).includes(k)), [], 'lacks the engine pin shape');
  // The record-and-retire change adds applied and production_evidence on top of the engine pin shape.
  assert.deepEqual(keyPaths(pin).filter((k) => !shape.has(k) && !/^(applied|production_evidence)(\.|$)/.test(k)), []);
  assert.equal(pin.id, RELEASE_SQL_SPECS[KEY].production_pin_rel.split('/').pop().replace(/\.json$/, ''));
  assert.equal(pin.migration, KEY);
  // Owner-approved pin change of 2026-12-14: the read-only production inspect (SSM 229a25e2, main 8d910a10) recorded as
  // the pre-state; the staging apply (run 49415249428, from the same pre-state) as the acceptance.
  // Then applied 2026-12-14 under the owner's own words for that run, and retired.
  assert.equal(pin.execute, false);
  assert.match(pin.authorization, /^Applied to production on 2026-12-14; execute is false again/);
  for (const words of [...OWNER_WORDS, '"Merge 2404 when green"', '"Should I run the SQL 194 production apply now?"', '"Yes, open the record PR"']) assert.ok(pin.authorization.includes(words), words);
  assert.ok(pin.authorization.includes('(5195b0cd -> 116cf42a)'));
  const applied = pin.applied;
  assert.deepEqual([applied.date, applied.result, applied.apply_ssm_command_id, applied.readback_ssm_command_id, applied.one_shot_run_id, applied.one_use_id, applied.one_use_id_consumed, applied.owner_approval],
    ['2026-12-14', 'applied', '87af0216-532c-4b8f-b899-6bbac557da0d', '22e2eb3a-81a3-4918-bab6-b7df0095e0bc', '4ca4e876-cab2-4755-8d15-c3efcf014402', 'sql194-prod-e407c134-188c-492b-bba9-374d84235fd4', true, 'Yes']);
  // No separate --phase inspect command ran before the apply; the apply run's own inspect step read the pre-state.
  assert.equal(applied.inspect_ssm_command_id, undefined);
  assert.equal(applied.workstream_id, 'prod-sql194-review-fees-link-days-email-message-20261214');
  assert.equal(applied.source_commit, '6fd8ef45c558a9c15b780d18cf71c73164d55893');
  assert.equal(applied.source_tarball.sha256, '2543fb4eeb448d90092f46253206027e0f7b3b213378e8b4826792f7b9de3596');
  assert.match(applied.source_staged_by, /^sql53-temporary-transfer\.yml run 49420285671 /);
  assert.equal(applied.migration_source_sha256, pin.source_sha256);
  // The whole output was read back from the runner (SSM 22e2eb3a): manifest_sha256 is recorded.
  assert.equal(applied.manifest_sha256, '2be8733c1c8a16ec759efe30256bd2a50ac949842d1cf907b3b5fbe79fefea32');
  assert.equal(applied.manifest_deleted, true);
  assert.deepEqual(applied.steps, ['pin', 'source', 'inspect', 'contracts', 'manifest', 'source-recheck-before-preflight', 'preflight', 'evaluate', 'source-recheck-before-apply', 'apply', 'post-apply-inspect']);
  assert.deepEqual(Object.keys(applied.contract_results), ['claim-ledger', 'tenant-isolation', 'financial-write-protections']);
  for (const c of Object.values(applied.contract_results)) assert.equal(c.ok, true);
  assert.equal(applied.pre_apply_inspect.live_definition_sha256, PRODUCTION_PRE);
  assert.equal(applied.pre_apply_inspect.live_matches_expected, true);
  assert.deepEqual(applied.pre_apply_inspect.precondition_failures, []);
  assert.deepEqual(applied.pre_apply_inspect.predecessors, { sql193: true });
  assert.equal(applied.receipt.before_hash, pin.expected_live_definition_sha256);
  assert.equal(applied.receipt.after_hash, pin.intended_replacement_sha256);
  assert.equal(applied.receipt.result, 'applied');
  assert.equal(applied.receipt.staging_acceptance, pin.staging_acceptance.reference);
  assert.equal(applied.post_apply_inspect.already_applied, true);
  assert.equal(applied.post_apply_inspect.live_definition_sha256, pin.intended_replacement_sha256);
  assert.deepEqual(applied.post_apply_inspect.precondition_failures, []);
  const after = applied.post_apply_inspect.release_sql_inspect;
  assert.deepEqual(after.functions, [
    { name: 'aws_endorsement_reminders_claim(timestamp with time zone, integer)', state: 'intended' },
    { name: 'aws_endorsement_reminder_messages(uuid[])', state: 'intended' },
  ]);
  assert.deepEqual(after.function_acl, [
    { name: 'aws_endorsement_reminders_claim(timestamp with time zone, integer)', acl: ['checksops EXECUTE', 'owner EXECUTE'] },
    { name: 'aws_endorsement_reminder_messages(uuid[])', acl: ['checksops EXECUTE', 'owner EXECUTE'] },
  ]);
  assert.deepEqual(after.columns.map((c) => [c.name, c.state]), [['check_stakeholders.fee_type', 'intended'], ['check_stakeholders.fee_percent', 'intended'],
    ['check_stakeholders.fee_amount', 'intended'], ['check_intake_items.endorsement_link_days', 'intended'], ['check_endorsements.email_message', 'intended']]);
  assert.equal(after.constraints.length, 6);
  for (const c of [...after.constraints, ...after.policies]) assert.equal(c.state, 'intended', c.name);
  assert.deepEqual([after.tables, after.triggers, after.table_privileges], [[], [], []]);
  assert.deepEqual(applied.receipt.release_sql_inspect, after);
  // The operator's note says what was observed and names the runs; the one-shot's own note is unchanged.
  assert.match(applied.one_shot_note, /^One production-sql-one-shot run verified the source, .* and ran the post-apply inspect\.$/);
  for (const text of ['87af0216-532c-4b8f-b899-6bbac557da0d', 'transfer run 49420285671', '22e2eb3a-81a3-4918-bab6-b7df0095e0bc',
    'ab3f1a9f5c1c9944a11e656957ece693573ccfc8d90cfc4fc084ae920986d3fd', '63098c63f9faa84e8aab8ffcab285a0bc7b4c11b258af087a4c8e04f65cbb199', 'Production acceptance: not reported by the owner when this was recorded']) assert.ok(applied.operator_note.includes(text), text);
  // details.applied is the run's output unchanged: its compact JSON (without the operator's additions) has the recorded hash.
  const own = Object.fromEntries(Object.entries(applied).filter(([k]) => !['source_staged_by', 'migration_source_sha256', 'migration_source_sha256_note', 'apply_ssm_command_id', 'readback_ssm_command_id', 'manifest_sha256', 'manifest_deleted', 'steps', 'operator_note'].includes(k)));
  assert.equal(createHash('sha256').update(JSON.stringify(own)).digest('hex'), '63098c63f9faa84e8aab8ffcab285a0bc7b4c11b258af087a4c8e04f65cbb199');
  for (const text of ['87af0216-532c-4b8f-b899-6bbac557da0d', '4ca4e876-cab2-4755-8d15-c3efcf014402', '22e2eb3a-81a3-4918-bab6-b7df0095e0bc']) {
    assert.ok(pin.production_evidence['2026-12-14 apply'].includes(text), text);
  }
  assert.equal(pin.expected_live_definition_sha256, PRODUCTION_PRE);
  assert.equal(PRODUCTION_PRE, DERIVED_PRE);
  // Staging's pre-state is production's: SQL 193's claim in place in both.
  assert.equal(pin.expected_live_definition_sha256, staging.expected_live_definition_sha256);
  assert.notEqual(pin.expected_live_definition_sha256, pin.intended_replacement_sha256);
  assert.equal(pin.production_inspect.status, 'recorded');
  assert.equal(pin.production_inspect.date, '2026-12-14');
  assert.equal(pin.production_inspect.live_definition_sha256, PRODUCTION_PRE);
  assert.equal(pin.production_inspect.ssm_command_id, '229a25e2-873b-458c-af1f-03f051ab0878');
  assert.equal(pin.production_inspect.source_commit, '8d910a10c39f29bf85ab4f5b704fe95e16c1aaff');
  assert.equal(pin.production_inspect.read_only, true);
  assert.equal(pin.production_inspect.connected_as, 'checksops_admin');
  assert.equal(pin.production_inspect.apply_preconditions_met, false);
  assert.deepEqual(pin.production_inspect.precondition_failures, []);
  for (const text of ['23e7220f03834afa37770f47e48d7e6fe942a667b0d6a2e925551df59aa69e46', 'run 49416614084',
    'already_applied false, missing_dependencies [], prerequisites_missing [], predecessors { sql193: true }, predecessors_applied true, successors_applied [], precondition_failures []',
    'ok true, read_only true, source_ok true, connected as checksops_admin, pin_execute false',
    'definer_writes ok for check_endorsements, check_intake_items, tenants and tenant_email_settings',
    'GUARD_APPLY_FORBIDDEN', '5d241dca-ae10-4cff-b89e-693612cee25f',
    'prerequisites_missing []', 'predecessors { sql193: true }', 'SQL 193\'s claim in place', 'already_applied false', 'precondition_failures',
    DERIVED_PRE]) {
    assert.ok(pin.production_inspect.note.includes(text), text);
  }
  assert.match(pin.production_inspect.note, /If already_applied is true, prerequisites_missing is not \[\] or precondition_failures is not \[\], stop/);
  assert.ok(pin.production_inspect.note.includes(' Earlier: Pending: no release-engine production inspect has been run for SQL 194 yet'));
  assert.deepEqual([pin.staging_acceptance.ok, pin.staging_acceptance.reference], [true, STAGING_ACCEPTANCE_REF]);
  assert.match(pin.staging_acceptance.basis, /^Guarded staging SQL executor apply of sql194-review-fees-link-days-email-message, run 49415249428/);
  assert.match(pin.staging_acceptance.basis, /wave 86/);
  assert.match(pin.staging_acceptance.basis, /executor inspect run 49413635251/);
  assert.match(pin.staging_acceptance.basis, /read-live run 49408982343/);
  assert.ok(pin.staging_acceptance.basis.includes(`before ${staging.expected_live_definition_sha256}, after ${pin.intended_replacement_sha256} == intended`));
  assert.match(pin.staging_acceptance.basis, /Read-live run 49415833574 .* then reported already_applied true/);
  assert.match(pin.staging_acceptance.basis, /Staging's pre-state is production's/);
  assert.deepEqual(Object.keys(pin.staging_acceptance).sort(), ['basis', 'ok', 'reference']);
  assert.equal(pin.filename, SQL194_FILE);
  assert.equal(pin.source_sha256, staging.source_sha256);
  assert.equal(pin.source_sha256, sha(fs.readFileSync(path.join(ROOT, SQL194_FILE))));
  assert.equal(pin.staging_pin_commit, staging.commit);
  assert.equal(pin.intended_replacement_sha256, staging.intended_replacement_sha256);
  assert.equal(pin.intended_post_state.fingerprint, pin.intended_replacement_sha256);
  assert.ok(pin.intended_post_state.note.includes(pin.intended_replacement_sha256));
  assert.equal(pin.intended_replacement_sha256, releaseIntendedHash(KEY, fs.readFileSync(path.join(ROOT, SQL194_FILE), 'utf8')));
  assert.deepEqual(pin.function_identities, [CLAIM, MESSAGES]);
  assert.deepEqual(pin.function_identities, [...staging.function_identities]);
  assert.deepEqual(pin.predecessors, ['sql193']);
  assert.deepEqual(pin.predecessors, RELEASE_SQL_SPECS[KEY].predecessors);
  assert.equal(pin.authorization_phrase, 'APPLY_REVIEW_FEES_LINK_DAYS_EMAIL_MESSAGE');
  for (const k of ['admin_login', 'rds_identifier', 'rds_host', 'admin_secret_arn']) assert.equal(pin[k], SQL96_PIN[k], k);
  assert.equal(pin.tooling.status, 'built');
  assert.equal(pin.tooling.production_tool, RELEASE_PRODUCTION[KEY].cli);
  assert.equal(pin.tooling.production_tool, 'scripts/deployment-guard/sql194-review-fees-link-days-email-message-production-apply.mjs');
  assert.equal(pin.tooling.staging_workflow_choice, RELEASE_SQL_SPECS[KEY].choice);
  assert.equal(pin.tooling.one_shot_migration, KEY);
  assert.equal(pin.tooling.runbook, 'ops/production-sql-194-apply.md');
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
  assert.equal(tool.allowed_key, 'sql194_production_apply_allowed');
  assert.equal(tool.runs_before, undefined);
  assert.equal(tool.inspect_requires, undefined);
  assert.doesNotMatch(JSON.stringify(tool), /[0-9a-f]{64}/);
  const rows = JSON.stringify(readJson('ops/deployment-guard/bypass-inventory.json'));
  assert.match(rows, /"path":"scripts\/deployment-guard\/sql194-review-fees-link-days-email-message-production-apply\.mjs","classification":"GUARDED","capabilities":\["sql194-production-apply"\]/);
  assert.match(rows, /sql192, sql193, sql194, sql195, sql196, sql197, sql198, sql199, sql200, sql201, sql202, sql203, sql204, sql205, sql206, sql207, sql209, sql211\)/);
  const scripts = readJson('package.json').scripts;
  const workflow = fs.readFileSync(path.join(ROOT, '.github/workflows/deployment-guard.yml'), 'utf8');
  for (const name of ['aws/tests/release-sql194-executor.test.mjs', 'aws/tests/release-sql194-production-apply.test.mjs', 'aws/tests/sql194-review-fees-link-days-email-message-pg.test.mjs']) {
    assert.ok(scripts['test:deployment-guard'].includes(name), name);
    assert.ok(workflow.includes(name), name);
  }
});

test('order: predecessor and superseded SQL 193 (its claim replaced in place, same ACL); the prerequisites are the file\'s own list; no overlay plan entry; the runbook, one-shot doc and README name it', () => {
  const spec = RELEASE_SQL_SPECS[KEY];
  assert.deepEqual(spec.predecessors, ['sql193']);
  assert.deepEqual(spec.supersedes, ['sql193']);
  for (const absent of ['refuse_after', 'runs_before', 'production_only', 'production_noop', 'tables', 'indexes', 'triggers', 'render', 'counts', 'extra_preconditions']) {
    assert.equal(spec[absent], undefined, absent);
  }
  // The claim keeps SQL 193's ACL and result; the new function has the same ACL.
  assert.deepEqual(RELEASE_SQL_SPECS.sql193.functions.find((f) => f.identity === CLAIM), spec.functions[0]);
  assert.deepEqual(spec.functions[1], { identity: MESSAGES, acl: ['checksops EXECUTE', 'owner EXECUTE'], result: 'TABLE(endorsement_id uuid, email_message text)' });
  assert.deepEqual(spec.definer_writes, ['public.check_endorsements', 'public.check_intake_items', 'public.tenants', 'public.tenant_email_settings']);
  assert.deepEqual(spec.altered_relations, ['public.check_stakeholders', 'public.check_intake_items', 'public.check_endorsements']);
  // SQL 193 is applied in production and its pin is retired; this change does not touch it.
  const sql193 = loadReleaseProductionPin('sql193', ROOT);
  assert.equal(sql193.execute, false);
  assert.equal(sql193.applied.result, 'applied');
  // The file's own prerequisite list: every column it checks is in the spec, and the reverse.
  const text = fs.readFileSync(path.join(ROOT, SQL194_FILE), 'utf8');
  const values = text.slice(text.indexOf('SELECT * FROM (VALUES'), text.indexOf(') AS v(tbl, col)'));
  const named = [...values.matchAll(/\('([a-z_]+)', '([a-z_]+)'\)/g)].map((m) => `${m[1]}.${m[2]}`);
  assert.deepEqual(spec.prerequisites.filter((p) => p.startsWith('column ')).map((p) => p.replace(/^column public\./, '')), named);
  assert.deepEqual(spec.prerequisites.filter((p) => /^public\.[a-z_]+$/.test(p)).sort(), [...new Set(named.map((n) => `public.${n.split('.')[0]}`))].sort());
  assert.ok(text.includes("to_regprocedure('public.aws_endorsement_reminders_claim(timestamptz, integer)') IS NULL"));
  // No other release migration but SQL 193 and SQL 206 (fewer reminders) defines the claim.
  for (const key of Object.keys(RELEASE_SQL_SPECS).filter((k) => k !== KEY)) {
    assert.ok(!(RELEASE_SQL_SPECS[key].functions || []).some((f) => f.identity === CLAIM) || ['sql193', 'sql206'].includes(key), key);
  }
  assert.match(COMMITTED.order_note, /^Predecessor SQL 193; supersedes SQL 193 \(owner 2026-12-14/);
  for (const value of ['sql194_prerequisite_missing', 'altered_relations_owned_by_login', 'definer_can_write_relations',
    'aws_member_update_check_stakeholders', 'check_stakeholders_fee_consistent', DERIVED_PRE,
    STAGING[KEY].superseded_intended_sha256.sql193]) {
    assert.ok(COMMITTED.order_note.includes(value), value);
  }
  // Nothing in the overlay plan waits on SQL 194.
  const plan = readJson('ops/deployment-guard/production-api-overlay-plan.json');
  assert.equal(plan.sql_prerequisites?.[SQL194_FILE], undefined);
  assert.doesNotMatch(JSON.stringify(plan), /194_review_fees_link_days_email_message/);
  const runbook = fs.readFileSync(path.join(ROOT, COMMITTED.tooling.runbook), 'utf8');
  for (const value of [COMMITTED.intended_replacement_sha256, COMMITTED.source_sha256, DERIVED_PRE, 'APPLY_REVIEW_FEES_LINK_DAYS_EMAIL_MESSAGE',
    STAGING[KEY].superseded_intended_sha256.sql193, 'executor package refresh through the guarded staging executor\n   `deploy` mode']) {
    assert.ok(runbook.includes(value), value);
  }
  assert.ok(runbook.includes("**Status:** applied in staging (wave 86, 2026-12-14, apply run 49415249428); staging acceptance: the staging apply under the owner's run approval; production pin execute-authorized on production's own pre-state (read-only inspect SSM `229a25e2-873b-458c-af1f-03f051ab0878`, 2026-12-14) by the owner-approved pin change; applied to production (2026-12-14); the production pin is retired (`execute: false`)."));
  assert.match(runbook, /\*\*Production apply \(2026-12-14\)\.\*\* /);
  assert.match(runbook, /\*\*Production inspect \(2026-12-14\)\.\*\* Read-only `--inspect`/);
  const oneShot = fs.readFileSync(path.join(ROOT, 'ops/production-sql-one-shot.md'), 'utf8');
  assert.match(oneShot, /\| `sql194` \|/);
  assert.match(oneShot, /`sql192`, `sql193`, `sql194`, `sql195`, `sql196`, `sql197`, `sql198`, `sql199`, `sql200`, `sql201`, `sql202`, `sql203`, `sql204`, `sql205`, `sql206`, `sql207`, `sql209`, `sql211`\) \|/);
  assert.match(fs.readFileSync(path.join(ROOT, 'ops/deployment-guard/README.md'), 'utf8'), /sql194-review-fees-link-days-email-message-production-apply\.mjs --inspect/);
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

  // An execute-authorized copy of the committed (retired) pin allows only the manifest bound to its recorded pre-state: not
  // another hash, not the intended state. The retired pin refuses before connecting.
  const AUTHORIZED = Object.freeze({ ...COMMITTED, execute: true, authorization: 'Owner approved 2026-12-14 (test copy of the execute-authorized pin before its record-and-retire change)' });
  assert.equal((await executeReleaseProductionApply(KEY, manifest(COMMITTED), { root: ROOT, connect: neverConnect, consumedPath: consumedPath() })).ok, false);
  const committedOk = await evaluateReleaseProductionApply(KEY, manifest(AUTHORIZED), { root: ROOT, pin: AUTHORIZED });
  assert.equal(committedOk.ok, true, JSON.stringify(committedOk));
  assert.equal(committedOk.details.sql194_production_apply_allowed, true);
  assert.equal(committedOk.details.staging_acceptance, STAGING_ACCEPTANCE_REF);
  assert.equal((await evaluateReleaseProductionApply(KEY, { ...manifest(AUTHORIZED), live_definition_sha256: PRE, expected_live_definition_sha256: PRE }, { root: ROOT, pin: AUTHORIZED })).code, CODES.SQL_COLLISION);
  const onIntended = COMMITTED.intended_replacement_sha256;
  assert.equal((await evaluateReleaseProductionApply(KEY, { ...manifest(AUTHORIZED), live_definition_sha256: onIntended, expected_live_definition_sha256: onIntended }, { root: ROOT, pin: AUTHORIZED })).ok, false);

  const pin = approved();
  const allowed = await evaluateReleaseProductionApply(KEY, manifest(pin), { root: ROOT, pin });
  assert.equal(allowed.ok, true, JSON.stringify(allowed));
  assert.equal(allowed.details.sql194_production_apply_allowed, true);
  assert.equal((await precheckReleaseProductionApply(KEY, manifest(pin), { root: ROOT, pin, connect: neverConnect, consumedPath: consumedPath() })).ok, true);
  const otherLive = { ...manifest(pin), expected_live_definition_sha256: 'f'.repeat(64), live_definition_sha256: 'f'.repeat(64) };
  assert.equal((await evaluateReleaseProductionApply(KEY, otherLive, { root: ROOT, pin })).code, CODES.SQL_COLLISION);
  const otherStaging = { ...manifest(pin), staging_acceptance: { ok: true, reference: 'https://example.invalid/x' } };
  assert.equal((await evaluateReleaseProductionApply(KEY, otherStaging, { root: ROOT, pin })).code, CODES.PRODUCTION_APPROVAL_REQUIRED);
  // SQL 193's phrase does not authorize SQL 194.
  assert.equal((await precheckReleaseProductionApply(KEY, { ...manifest(pin), authorization_phrase: 'APPLY_ENDORSEMENT_DAILY_REMINDERS' }, { root: ROOT, pin, consumedPath: consumedPath() })).code, CODES.PRODUCTION_APPROVAL_REQUIRED);
  const off = approved({ execute: false });
  const ctx = { root: ROOT, pin: off, connect: neverConnect, consumedPath: consumedPath() };
  assert.equal((await precheckReleaseProductionApply(KEY, manifest(off), ctx)).code, CODES.GUARD_APPLY_FORBIDDEN);
  assert.equal((await executeReleaseProductionApply(KEY, manifest(off), ctx)).code, CODES.GUARD_APPLY_FORBIDDEN);
  // A tampered file hash is a reconciliation stop.
  assert.equal(readPinnedReleaseSql(KEY, ROOT, { ...COMMITTED, source_sha256: 'f'.repeat(64) }).code, CODES.SQL_COLLISION);

  // CLI: --apply with the committed pin, read from disk, and a manifest on another pre-state refuses without connecting
  // or spending a receipt; credential flags are refused.
  const file = path.join(os.tmpdir(), `sql194-cli-${process.pid}.json`);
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
