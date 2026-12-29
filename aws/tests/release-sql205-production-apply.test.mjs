/**
 * Production tool for SQL 205 (scripts/deployment-guard/sql205-claimtitan-refresh-reads-production-apply.mjs on
 * lib/release-sql-production-apply.mjs and lib/release-sql-production-cli.mjs). Owner 2026-12-21: "Start claim refresh",
 * the design docs/CLAIMTITAN_CLAIM_REFRESH_DESIGN.md ("Accept R1-R6 and merge"), then "Add SQL 205 first".
 * release-sql90-97-production-apply.test.mjs runs every release key (SQL 205 included) through the shared refusals;
 * this file covers SQL 205's own:
 *
 *   - the pin has the release pin shape; it was execute-authorized (owner-approved pin change of 2026-12-21, #2691), is
 *     applied (2026-12-21, the owner's "Apply SQL 205 now" for that run) and retired (execute false, the apply run recorded
 *     in applied), with the
 *     recorded production pre-state (read-only inspect SSM 85e03acb; the two functions absent, the same as staging's) and
 *     the staging apply (run 50885773000) as its acceptance; it is in step with the staging pin, the one-shot, the bypass inventory and the test lists;
 *   - no predecessor; two new read-only checksops-only SECURITY DEFINER functions; no existing object changed; no row
 *     written; no overlay plan entry; the runbook, one-shot doc and README name it;
 *   - the pending (pre-authorization) pin refuses before connecting; the committed (retired) pin refuses before
 *     connecting, and an execute-authorized copy of it allows only the manifest bound to its recorded pre-state; an approved, accepted copy evaluates for the manifest built from it,
 *     and refuses with execute false, another live hash, another staging reference or a wrong phrase; the CLI spends no
 *     receipt.
 * The behavior on PostgreSQL 16 is aws/tests/sql205-claimtitan-refresh-reads-pg.test.mjs; the executor path is
 * aws/tests/release-sql205-executor.test.mjs.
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
  loadReleaseProductionPin,
  precheckReleaseProductionApply,
  readPinnedReleaseSql,
} from '../../scripts/deployment-guard/lib/release-sql-production-apply.mjs';
import { main } from '../../scripts/deployment-guard/sql205-claimtitan-refresh-reads-production-apply.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '../..');
const KEY = 'sql205';
const SQL205_FILE = 'aws/workflows/sql/205_claimtitan_refresh_reads.sql';
const FNS = Object.freeze(['public.aws_claimtitan_refresh_connections(integer)', 'public.aws_claimtitan_refresh_candidates(uuid, text[])']);
const REVOKES = Object.freeze(['PUBLIC EXECUTE', 'anon EXECUTE', 'authenticated EXECUTE', 'service_role EXECUTE']);
/** The expected pre-state: both functions absent. */
const ABSENT_PRE = releaseStateHash(KEY, {});
const COMMITTED = loadReleaseProductionPin(KEY, ROOT);
const SQL96_PIN = loadReleaseProductionPin('sql96', ROOT);
const STAGING_REF = 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/0000000000';
const PRE = 'e'.repeat(64);
// SQL 205's recorded production pre-state (read-only inspect of 2026-12-21, SSM 85e03acb, main 0105d9eb): the two
// functions absent; the derived pre-state, the same one staging read before its apply.
const PRODUCTION_PRE = '3580d0c47ae9a21f68ff655791d166968c93538dda08a17bf32159bb86eb470f';
// The guarded staging apply (from the same pre-state).
const STAGING_ACCEPTANCE_REF = 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/50885773000';
// The owner's words for the inspect and this pin change, quoted in the authorization.
const OWNER_WORDS = "\"Run production inspect\" (then \"Signed in run inspect\" and \"Retry inspect\" once the AWS connector worked) and \"Open production pin PR\"";
const readJson = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
const keyPaths = (o, p = '') => Object.entries(o).flatMap(([k, v]) => (v && typeof v === 'object' && !Array.isArray(v) ? keyPaths(v, `${p}${k}.`) : [`${p}${k}`]));
const neverConnect = async () => { throw new Error('should-not-connect'); };
const consumedPath = () => path.join(os.tmpdir(), `sql205-prod-consumed-${process.pid}-${Math.random().toString(16).slice(2)}.json`);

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
    build_timestamp: '2026-12-21T00:00:00.000Z',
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

test('pin: the release pin shape, applied and retired (owner approved 2026-12-21 on the staging apply; applied 2026-12-21), in step with the staging pin, the one-shot, the inventory and the test lists', () => {
  const pin = COMMITTED;
  const staging = STAGING[KEY];
  const shape = new Set(keyPaths(SQL96_PIN).filter((k) => !/^(applied|production_evidence)(\.|$)/.test(k)));
  assert.deepEqual([...shape].filter((k) => !keyPaths(pin).includes(k)), [], 'lacks the engine pin shape');
  // The record-and-retire change adds applied and production_evidence on top of the engine pin shape.
  assert.deepEqual(keyPaths(pin).filter((k) => !shape.has(k) && !/^(applied|production_evidence)(\.|$)/.test(k)), []);
  assert.equal(pin.id, RELEASE_SQL_SPECS[KEY].production_pin_rel.split('/').pop().replace(/\.json$/, ''));
  assert.equal(pin.migration, KEY);
  // Owner-approved pin change of 2026-12-21: the read-only production inspect (SSM 85e03acb, main 0105d9eb) recorded as
  // the pre-state; the staging apply (run 50885773000, from the same pre-state) as the acceptance.
  // Then applied 2026-12-21 under the owner's own words for that run, and retired.
  assert.equal(pin.execute, false);
  assert.match(pin.authorization, /^Applied to production on 2026-12-21; execute is false again/);
  for (const words of [OWNER_WORDS, 'merged as #2691 (main 7e42d595)', 'the owner\'s message "Apply SQL 205 now"', 'the owner\'s "Start SQL 205 apply"', 'That approval covered that run only']) assert.ok(pin.authorization.includes(words), words);
  assert.ok(pin.authorization.includes('(3580d0c4 -> a2a394d0)'));
  const applied = pin.applied;
  assert.deepEqual([applied.date, applied.result, applied.inspect_ssm_command_id, applied.apply_ssm_command_id, applied.one_shot_run_id, applied.one_use_id, applied.one_use_id_consumed, applied.owner_approval],
    ['2026-12-21', 'applied', 'fb150592-96ac-485e-940f-f153cde3d87f', 'fc17e061-d5bc-4078-92c9-11d838dd917b', '9b147aa9-572e-4115-94be-9c25463edbc4', 'sql205-prod-6a730334-a90c-4fab-b956-a5c53520020f', true, 'Apply SQL 205 now']);
  assert.equal(applied.workstream_id, 'prod-sql205-claimtitan-refresh-reads-20261221');
  assert.equal(applied.operator, 'michaelcarletta-cmd');
  assert.equal(applied.runner, 'i-0c35557c4e5385406');
  assert.equal(applied.source_commit, '7e42d595ee99c262bbc8fad8a757cf4bae314cb7');
  assert.equal(applied.source_tarball.sha256, '2a23800011fe49b4e5bbf07ca8a665f3d61cce537b91cf8fbc44676e5950be47');
  assert.match(applied.source_staged_by, /^sql53-temporary-transfer\.yml run 50895449911 /);
  assert.equal(applied.migration_source_sha256, pin.source_sha256);
  // The whole output came back gzip+base64 in the command's stdout (SSM fc17e061): manifest_sha256 is recorded.
  assert.equal(applied.manifest_sha256, '0c103defb4690b98248a032b0db354ed77924fabfa44a9f2c075b70924532889');
  assert.equal(applied.manifest_deleted, true);
  assert.deepEqual(applied.steps, ['pin', 'source', 'inspect', 'contracts', 'manifest', 'source-recheck-before-preflight', 'preflight', 'evaluate', 'source-recheck-before-apply', 'apply', 'post-apply-inspect']);
  assert.deepEqual(Object.keys(applied.contract_results), ['claim-ledger', 'tenant-isolation', 'financial-write-protections']);
  for (const c of Object.values(applied.contract_results)) assert.equal(c.ok, true);
  assert.equal(applied.pre_apply_inspect.live_definition_sha256, PRODUCTION_PRE);
  assert.equal(applied.pre_apply_inspect.live_matches_expected, true);
  assert.equal(applied.pre_apply_inspect.already_applied, false);
  assert.deepEqual(applied.pre_apply_inspect.precondition_failures, []);
  assert.deepEqual(applied.pre_apply_inspect.predecessors, {});
  assert.equal(applied.receipt.before_hash, pin.expected_live_definition_sha256);
  assert.equal(applied.receipt.after_hash, pin.intended_replacement_sha256);
  assert.equal(applied.receipt.result, 'applied');
  assert.equal(applied.receipt.sql_file, SQL205_FILE);
  assert.equal(applied.receipt.staging_acceptance, pin.staging_acceptance.reference);
  assert.equal(applied.receipt.unrelated_catalog_sha256, 'eb611383db9088c9410c7bc645036c038ec2b7defa9176cfd0f8d8ca03685425');
  assert.equal(applied.post_apply_inspect.already_applied, true);
  assert.equal(applied.post_apply_inspect.live_definition_sha256, pin.intended_replacement_sha256);
  assert.deepEqual(applied.post_apply_inspect.precondition_failures, []);
  const after = applied.post_apply_inspect.release_sql_inspect;
  assert.deepEqual([after.tables, after.policies, after.triggers, after.columns, after.indexes], [[], [], [], [], []]);
  assert.deepEqual(after.functions, [{ name: 'aws_claimtitan_refresh_connections(integer)', state: 'intended' }, { name: 'aws_claimtitan_refresh_candidates(uuid, text[])', state: 'intended' }]);
  for (const f of after.function_acl) assert.deepEqual(f.acl, ['checksops EXECUTE', 'owner EXECUTE'], f.name);
  assert.deepEqual(after.definer_writes, [{ name: 'claims', ok: true }, { name: 'check_intake_items', ok: true }, { name: 'claimtitan_connections', ok: true }, { name: 'claimtitan_claim_links', ok: true }]);
  assert.deepEqual(applied.receipt.release_sql_inspect, after);
  // The operator's note says what was observed and names the runs; the one-shot's own note is unchanged.
  assert.match(applied.one_shot_note, /^One production-sql-one-shot run verified the source, .* and ran the post-apply inspect\.$/);
  for (const text of ['fc17e061-d5bc-4078-92c9-11d838dd917b', 'fb150592-96ac-485e-940f-f153cde3d87f', 'transfer run 50895449911',
    '08b85a49094452d9cfe8850d297a060c883a74c7964ea06246355d3e97ed5216', '6f5a9cacfa57a388e1a1c37c1b3a2f1a17631fbc9b4b83fa109ab8f809ea3d64',
    '0ce6e94f4c440052930137a2cdb0407ddba9c292480636dd26047b885ddab5f3',
    'Production acceptance: not reported by the owner when this was recorded']) assert.ok(applied.operator_note.includes(text), text);
  // details.applied is the run's output unchanged: its compact JSON (without the operator's additions) has the recorded hash.
  const own = Object.fromEntries(Object.entries(applied).filter(([k]) => !['source_staged_by', 'migration_source_sha256', 'migration_source_sha256_note', 'inspect_ssm_command_id', 'apply_ssm_command_id', 'manifest_sha256', 'manifest_deleted', 'steps', 'operator_note'].includes(k)));
  assert.equal(createHash('sha256').update(JSON.stringify(own)).digest('hex'), '6f5a9cacfa57a388e1a1c37c1b3a2f1a17631fbc9b4b83fa109ab8f809ea3d64');
  for (const text of ['fb150592-96ac-485e-940f-f153cde3d87f', 'fc17e061-d5bc-4078-92c9-11d838dd917b', '9b147aa9-572e-4115-94be-9c25463edbc4']) {
    assert.ok(pin.production_evidence['2026-12-21 apply'].includes(text), text);
  }
  // The owner's words for the pin change, quoted again in the retired authorization.
  assert.ok(pin.authorization.includes(OWNER_WORDS), OWNER_WORDS);
  assert.equal(pin.expected_live_definition_sha256, PRODUCTION_PRE);
  assert.equal(PRODUCTION_PRE, ABSENT_PRE);
  // Staging's pre-state is production's: the two functions absent in both.
  assert.equal(pin.expected_live_definition_sha256, staging.expected_live_definition_sha256);
  assert.notEqual(pin.expected_live_definition_sha256, pin.intended_replacement_sha256);
  assert.equal(pin.production_inspect.status, 'recorded');
  assert.equal(pin.production_inspect.date, '2026-12-21');
  assert.equal(pin.production_inspect.live_definition_sha256, PRODUCTION_PRE);
  assert.equal(pin.production_inspect.ssm_command_id, '85e03acb-d1b1-45e2-88c9-b0377a6752a9');
  assert.equal(pin.production_inspect.source_commit, '0105d9ebf64bfab8115539e20fcd13681a3899f5');
  assert.equal(pin.production_inspect.read_only, true);
  assert.equal(pin.production_inspect.connected_as, 'checksops_admin');
  assert.equal(pin.production_inspect.apply_preconditions_met, false);
  assert.deepEqual(pin.production_inspect.precondition_failures, []);
  for (const text of ['43c43daeeca62be211b7ea5d173695d1c7bd936f55ea624d4c0f5c1dc82d6093', 'transfer run 50888410690',
    'already_applied false, missing_dependencies [], prerequisites_missing [], predecessors {}, predecessors_applied true, successors_applied [], precondition_failures []',
    'ok true, read_only true, source_ok true, connected as checksops_admin',
    'definer_writes ok for claims, check_intake_items, claimtitan_connections and claimtitan_claim_links',
    'prerequisites_missing', 'predecessors {} (none)', 'already_applied false', 'precondition_failures', 'definer_can_write_relations',
    'the two functions absent', ABSENT_PRE]) {
    assert.ok(pin.production_inspect.note.includes(text), text);
  }
  assert.match(pin.production_inspect.note, /If already_applied is true, prerequisites_missing is not \[\] or precondition_failures is not \[\], stop/);
  assert.ok(pin.production_inspect.note.includes(' Earlier: Pending: no release-engine production inspect has been run for SQL 205 yet'));
  assert.deepEqual([pin.staging_acceptance.ok, pin.staging_acceptance.reference], [true, STAGING_ACCEPTANCE_REF]);
  assert.match(pin.staging_acceptance.basis, /^Guarded staging SQL executor apply of sql205-claimtitan-refresh-reads, run 50885773000/);
  assert.match(pin.staging_acceptance.basis, /wave 97/);
  assert.match(pin.staging_acceptance.basis, /staging pin PR #2687/);
  assert.match(pin.staging_acceptance.basis, /deployed by run 50884478430/);
  assert.match(pin.staging_acceptance.basis, /read-live run 50877575769/);
  assert.ok(pin.staging_acceptance.basis.includes(`result applied, before ${PRODUCTION_PRE}, after ${pin.intended_replacement_sha256} == intended`));
  assert.match(pin.staging_acceptance.basis, /Read-live run 50887475280 .* then reported already_applied true/);
  assert.match(pin.staging_acceptance.basis, /Staging's catalog pre-state is production's/);
  assert.deepEqual(Object.keys(pin.staging_acceptance).sort(), ['basis', 'ok', 'reference']);
  assert.equal(pin.filename, SQL205_FILE);
  assert.equal(pin.source_sha256, staging.source_sha256);
  assert.equal(pin.staging_pin_commit, staging.commit);
  assert.equal(pin.intended_replacement_sha256, staging.intended_replacement_sha256);
  assert.equal(pin.intended_post_state.fingerprint, pin.intended_replacement_sha256);
  assert.equal(pin.intended_replacement_sha256, releaseIntendedHash(KEY, fs.readFileSync(path.join(ROOT, SQL205_FILE), 'utf8')));
  assert.ok(pin.intended_post_state.note.includes(pin.intended_replacement_sha256));
  assert.deepEqual(pin.function_identities, [...FNS]);
  assert.deepEqual(pin.function_identities, [...staging.function_identities]);
  assert.deepEqual(pin.predecessors, []);
  assert.deepEqual(pin.predecessors, RELEASE_SQL_SPECS[KEY].predecessors);
  assert.equal(pin.authorization_phrase, 'READ_CLAIMTITAN_REFRESH');
  for (const k of ['admin_login', 'rds_identifier', 'rds_host', 'admin_secret_arn']) assert.equal(pin[k], SQL96_PIN[k], k);
  assert.equal(pin.tooling.status, 'built');
  assert.equal(pin.tooling.production_tool, RELEASE_PRODUCTION[KEY].cli);
  assert.equal(pin.tooling.production_tool, 'scripts/deployment-guard/sql205-claimtitan-refresh-reads-production-apply.mjs');
  assert.equal(pin.tooling.staging_workflow_choice, RELEASE_SQL_SPECS[KEY].choice);
  assert.equal(pin.tooling.one_shot_migration, KEY);
  assert.equal(pin.tooling.runbook, 'ops/production-sql-205-apply.md');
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
  assert.equal(tool.allowed_key, 'sql205_production_apply_allowed');
  assert.equal(tool.runs_before, undefined);
  assert.equal(tool.inspect_requires, undefined);
  assert.doesNotMatch(JSON.stringify(tool), /[0-9a-f]{64}/);
  const rows = JSON.stringify(readJson('ops/deployment-guard/bypass-inventory.json'));
  assert.match(rows, /"path":"scripts\/deployment-guard\/sql205-claimtitan-refresh-reads-production-apply\.mjs","classification":"GUARDED","capabilities":\["sql205-production-apply"\]/);
  assert.match(rows, /sql201, sql202, sql203, sql204, sql205, sql206, sql207, sql209, sql211\)/);
  const scripts = readJson('package.json').scripts;
  const workflow = fs.readFileSync(path.join(ROOT, '.github/workflows/deployment-guard.yml'), 'utf8');
  for (const name of ['aws/tests/release-sql205-executor.test.mjs', 'aws/tests/release-sql205-production-apply.test.mjs', 'aws/tests/sql205-claimtitan-refresh-reads-pg.test.mjs']) {
    assert.ok(scripts['test:deployment-guard'].includes(name), name);
    assert.ok(workflow.includes(name), name);
  }
});

test('order: no predecessor; two read-only checksops-only DEFINER functions, nothing existing changed, no row written; no overlay plan entry; the runbook, one-shot doc and README name it', () => {
  const spec = RELEASE_SQL_SPECS[KEY];
  assert.deepEqual(spec.predecessors, []);
  assert.equal(spec.supersedes, undefined);
  assert.equal(spec.production_only, undefined);
  assert.equal(spec.production_noop, undefined);
  assert.deepEqual(spec.functions, [
    {
      identity: FNS[0],
      result: 'TABLE(connection_id uuid, tenant_id uuid, team_id bigint, refresh_cursor timestamp with time zone, last_refresh_at timestamp with time zone, catch_up boolean)',
      acl: ['checksops EXECUTE', 'owner EXECUTE'],
      revokes: [...REVOKES],
    },
    { identity: FNS[1], acl: ['checksops EXECUTE', 'owner EXECUTE'], revokes: [...REVOKES] },
  ]);
  assert.deepEqual(spec.definer_writes, ['public.claims', 'public.check_intake_items', 'public.claimtitan_connections', 'public.claimtitan_claim_links']);
  for (const absent of ['tables', 'policies', 'views', 'table_privileges', 'column_acl', 'dropped_functions', 'acl_functions', 'indexes', 'added_columns', 'altered_columns', 'constraints', 'triggers', 'dropped_triggers', 'altered_relations', 'dropped_policies', 'counts', 'extra_preconditions']) {
    assert.equal(spec[absent], undefined, absent);
  }
  // No other release migration names the functions.
  for (const key of Object.keys(RELEASE_SQL_SPECS).filter((k) => k !== KEY)) {
    assert.ok(!JSON.stringify(RELEASE_SQL_SPECS[key]).includes('aws_claimtitan_refresh_'), key);
  }
  assert.match(COMMITTED.order_note, /^No predecessor\. SQL 205 creates two functions and replaces nothing/);
  for (const text of ['owner 2026-12-21', '"Start claim refresh"', '"Accept R1-R6 and merge"', '"Add SQL 205 first"', 'no app identity', 'catch_up',
    'least recently refreshed first', 'minus 10 minutes', "SQL 173's rule", 'NULL for a connection that does not exist or is not active', '22023 claimtitan_invalid',
    'sql205_prerequisite_missing', 'sql205_definer_cannot_read', 'definer_can_write_relations', 'AWS_CLAIMTITAN_REFRESH_ENABLED',
    'No API, Lambda or SPA change is part of this pin', ABSENT_PRE]) {
    assert.ok(COMMITTED.order_note.includes(text), text);
  }
  // No tenant id, user id, email or ClaimTitan id in the pin. The only UUID-shaped values are the recorded production
  // inspect's SSM command id and, since the record-and-retire change, the apply run's one_use_id, one-shot run id and the
  // inspect and apply SSM command ids (AWS command and run ids, not tenant or user ids).
  const uuids = JSON.stringify(COMMITTED).match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi) ?? [];
  assert.deepEqual([...new Set(uuids)].sort(), [COMMITTED.production_inspect.ssm_command_id, COMMITTED.applied.one_use_id.replace(/^sql205-prod-/, ''),
    COMMITTED.applied.one_shot_run_id, COMMITTED.applied.inspect_ssm_command_id, COMMITTED.applied.apply_ssm_command_id].sort());
  assert.doesNotMatch(JSON.stringify(COMMITTED), /@/);
  // Nothing in the overlay plan waits on SQL 205 yet (the job code that calls it is a later change).
  const plan = readJson('ops/deployment-guard/production-api-overlay-plan.json');
  assert.equal(plan.sql_prerequisites?.[SQL205_FILE], undefined);
  assert.doesNotMatch(JSON.stringify(plan), /205_claimtitan_refresh_reads/);
  // The file: two DO blocks (prerequisites, the role revokes), two functions, their REVOKE, GRANT and comments; no other
  // object and no write.
  const fileText = fs.readFileSync(path.join(ROOT, SQL205_FILE), 'utf8');
  const text = fileText.replace(/--[^\n]*/g, '');
  const outside = text.replace(/\$([A-Za-z0-9_]*)\$[\s\S]*?\$\1\$/g, '$$body$$');
  const bare = outside.replace(/'(?:[^']|'')*'/g, "''");
  assert.equal([...outside.matchAll(/\bDO\s+\$/g)].length, 2);
  assert.deepEqual([...outside.matchAll(/\bCREATE\s+(?:OR\s+REPLACE\s+)?(?:UNIQUE\s+)?(TABLE|INDEX|FUNCTION|POLICY|TRIGGER|VIEW)\s+(?:IF\s+NOT\s+EXISTS\s+)?(\S+?)(?:\(|\s)/gi)].map((m) => `${m[1].toUpperCase()} ${m[2]}`),
    ['FUNCTION public.aws_claimtitan_refresh_connections', 'FUNCTION public.aws_claimtitan_refresh_candidates']);
  assert.deepEqual([...bare.matchAll(/\b(GRANT|REVOKE)\s+[^;]+;/gi)].map((m) => m[0].replace(/\s+/g, ' ')), [
    'REVOKE ALL ON FUNCTION public.aws_claimtitan_refresh_connections(integer) FROM PUBLIC;',
    'REVOKE ALL ON FUNCTION public.aws_claimtitan_refresh_candidates(uuid, text[]) FROM PUBLIC;',
    'GRANT EXECUTE ON FUNCTION public.aws_claimtitan_refresh_connections(integer) TO checksops;',
    'GRANT EXECUTE ON FUNCTION public.aws_claimtitan_refresh_candidates(uuid, text[]) TO checksops;',
  ]);
  // Both functions STABLE (read only).
  assert.equal([...outside.matchAll(/\bSTABLE\b/g)].length, 2);
  assert.doesNotMatch(outside, /\bVOLATILE\b/);
  assert.doesNotMatch(bare, /\bALTER\b|\bDROP\b|\bTRIGGER\b|\bFORCE\b/i);
  assert.doesNotMatch(text, /\b(TRUNCATE|DELETE\s+FROM|INSERT\s+INTO|UPDATE\s+public\.)/i);
  const runbook = fs.readFileSync(path.join(ROOT, COMMITTED.tooling.runbook), 'utf8');
  for (const value of [COMMITTED.intended_replacement_sha256, COMMITTED.source_sha256, ABSENT_PRE, 'READ_CLAIMTITAN_REFRESH']) {
    assert.ok(runbook.includes(value), value);
  }
  assert.ok(runbook.includes("**Status:** applied in staging (wave 97, 2026-12-21, apply run 50885773000); staging acceptance: the staging apply under the owner's run approval; production pin execute-authorized on production's own pre-state (read-only inspect SSM `85e03acb-d1b1-45e2-88c9-b0377a6752a9`, 2026-12-21) by the owner-approved pin change; applied to production (2026-12-21); the production pin is retired (`execute: false`)."));
  assert.match(runbook, /\*\*Production apply \(2026-12-21\)\.\*\* /);
  assert.match(runbook, /\*\*Staging apply \(2026-12-21\)\.\*\* /);
  assert.match(runbook, /\*\*Production inspect \(2026-12-21\)\.\*\* Read-only `--inspect`/);
  const oneShot = fs.readFileSync(path.join(ROOT, 'ops/production-sql-one-shot.md'), 'utf8');
  assert.match(oneShot, /\| `sql205` \|/);
  assert.match(oneShot, /`sql201`, `sql202`, `sql203`, `sql204`, `sql205`, `sql206`, `sql207`, `sql209`, `sql211`\) \|/);
  assert.match(fs.readFileSync(path.join(ROOT, 'ops/deployment-guard/README.md'), 'utf8'), /sql205-claimtitan-refresh-reads-production-apply\.mjs --inspect/);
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
  const AUTHORIZED = Object.freeze({ ...COMMITTED, execute: true, authorization: 'Owner approved 2026-12-21 (test copy of the execute-authorized pin before its record-and-retire change)' });
  assert.equal((await executeReleaseProductionApply(KEY, manifest(COMMITTED), { root: ROOT, connect: neverConnect, consumedPath: consumedPath() })).ok, false);
  const committedOk = await evaluateReleaseProductionApply(KEY, manifest(AUTHORIZED), { root: ROOT, pin: AUTHORIZED });
  assert.equal(committedOk.ok, true, JSON.stringify(committedOk));
  assert.equal(committedOk.details.sql205_production_apply_allowed, true);
  assert.equal(committedOk.details.staging_acceptance, STAGING_ACCEPTANCE_REF);
  assert.equal((await evaluateReleaseProductionApply(KEY, { ...manifest(AUTHORIZED), live_definition_sha256: PRE, expected_live_definition_sha256: PRE }, { root: ROOT, pin: AUTHORIZED })).code, CODES.SQL_COLLISION);
  const onIntended = COMMITTED.intended_replacement_sha256;
  assert.equal((await evaluateReleaseProductionApply(KEY, { ...manifest(AUTHORIZED), live_definition_sha256: onIntended, expected_live_definition_sha256: onIntended }, { root: ROOT, pin: AUTHORIZED })).ok, false);

  const pin = approved();
  const allowed = await evaluateReleaseProductionApply(KEY, manifest(pin), { root: ROOT, pin });
  assert.equal(allowed.ok, true, JSON.stringify(allowed));
  assert.equal(allowed.details.sql205_production_apply_allowed, true);
  assert.equal((await precheckReleaseProductionApply(KEY, manifest(pin), { root: ROOT, pin, connect: neverConnect, consumedPath: consumedPath() })).ok, true);
  const otherLive = { ...manifest(pin), expected_live_definition_sha256: 'f'.repeat(64), live_definition_sha256: 'f'.repeat(64) };
  assert.equal((await evaluateReleaseProductionApply(KEY, otherLive, { root: ROOT, pin })).code, CODES.SQL_COLLISION);
  const otherStaging = { ...manifest(pin), staging_acceptance: { ok: true, reference: 'https://example.invalid/x' } };
  assert.equal((await evaluateReleaseProductionApply(KEY, otherStaging, { root: ROOT, pin })).code, CODES.PRODUCTION_APPROVAL_REQUIRED);
  // SQL 204's phrase does not authorize SQL 205.
  assert.equal((await precheckReleaseProductionApply(KEY, { ...manifest(pin), authorization_phrase: 'QUEUE_CLAIMTITAN_NOTES' }, { root: ROOT, pin, consumedPath: consumedPath() })).code, CODES.PRODUCTION_APPROVAL_REQUIRED);
  const off = approved({ execute: false });
  const ctx = { root: ROOT, pin: off, connect: neverConnect, consumedPath: consumedPath() };
  assert.equal((await precheckReleaseProductionApply(KEY, manifest(off), ctx)).code, CODES.GUARD_APPLY_FORBIDDEN);
  assert.equal((await executeReleaseProductionApply(KEY, manifest(off), ctx)).code, CODES.GUARD_APPLY_FORBIDDEN);
  // A tampered file hash is a reconciliation stop.
  assert.equal(readPinnedReleaseSql(KEY, ROOT, { ...COMMITTED, source_sha256: 'f'.repeat(64) }).code, CODES.SQL_COLLISION);

  // CLI: --apply with the committed pin, read from disk, and a manifest on another pre-state refuses without connecting
  // or spending a receipt; credential flags are refused.
  const file = path.join(os.tmpdir(), `sql205-cli-${process.pid}.json`);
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
