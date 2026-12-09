/**
 * SQL 189 (aws/workflows/sql/189_internal_check_messages_owner_only.sql) in the staging guarded executor, on the release
 * engine shared with SQL 90-188 (scripts/deployment-guard/lib/release-sql-state.mjs). Owner 2026-12-08: "property pros
 * consulting should [not] see any other tenants messages. right now they can see Freedom Adjustments. Fix ASAP".
 * release-sql90-97-executor.test.mjs runs what every release key shares (SQL 189 included); this file covers what is
 * new:
 *
 *   - the pin: retired (withdrawn by the owner before any apply; wave 82 from staging read-live run 48218268874), code-derived, selectable, packed, in step with the pending production pin; the pinned commit
 *     authored the bytes; predecessor SQL 126, supersedes SQL 126 (one of its thirteen functions replaced in place),
 *     with superseded_intended_sha256.sql126 derived from the two files; SQL 126's pins untouched;
 *   - the spec: the two SELECT policies of the check's internal thread (dropped and created again, with their comments)
 *     and public.get_check_unread_counts() with SQL 126's attributes and ACL (the file grants and revokes nothing); the
 *     five catalog counts that mirror the file's own refusals; pre- and post-conditions; the unrelated snapshot; the
 *     expected pre-state derived from SQL 126's bytes and aws/rls 12's policy rule;
 *   - on PostgreSQL 16 (SQL 126 applied as the owner): the pre-state read back as derived; refused before SQL 126, with
 *     row level security off, with another permissive SELECT policy, with a policy of its name in another shape, with a
 *     table the login does not own and with a grant the file would not remove; a pending pin and drift cannot apply; one
 *     apply through the executor reaches the intended fingerprint, then is refused as in place; the write policies and
 *     every row unchanged; SQL 126 still reads applied, now through SQL 189, and only while its other functions match.
 * The behavior is aws/tests/sql189-internal-check-messages-owner-only-pg.test.mjs.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { CODES } from '../../scripts/deployment-guard/lib/errors.mjs';
import {
  AUTHORIZED_SQL189_INTERNAL_CHECK_MESSAGES_OWNER_ONLY,
  AUTHORIZED_STAGING_SQL,
  RELEASE_2026_10_17_PENDING_SQL_PINS as PINS,
  authorizationFingerprint,
  resolveAuthorizedMigration,
} from '../../scripts/deployment-guard/lib/sql-executor-auth.mjs';
import {
  RELEASE_SQL_KEYS,
  RELEASE_SQL_SPECS,
  RELEASE_STAGING_SQL_KEYS,
  releaseFunctionDefinitions,
  releaseIntendedHash,
  releaseIntendedState,
  releaseSharedPostconditionFailures,
  releaseSharedPreconditionFailures,
  releaseSqlExecutableText,
  releaseStateHash,
  releaseStateText,
  releaseSupersededIntendedHash,
  releaseUnrelatedScope,
} from '../../scripts/deployment-guard/lib/release-sql-state.mjs';
import { EXECUTOR_PACK_MEMBERS } from '../../scripts/deployment-guard/sql-executor-ensure.mjs';
import { MIGRATIONS } from '../../scripts/deployment-guard/github-staging-sql-executor.mjs';
import { READ_LIVE_EXPECTED_SENTINEL } from '../../scripts/deployment-guard/lib/sql-executor-read-live.mjs';
import { importGuardedSqlExecutor } from './helpers/import-guarded-sql-executor.mjs';
import { assertStagingPinState, pendingPin } from './helpers/staging-sql-wave1.mjs';
import { pgSkipReason, releaseFixture } from './helpers/release-sql-pg.mjs';
import { policyBlock } from './helpers/stakeholder-policies-pg.mjs';
import { SQL126_IDENTITIES, definerReadsSchema } from './helpers/sql126-definer-reads-schema.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '../..');
const NOW = '2026-12-09T12:00:00.000Z';
const KEY = 'sql189';
const FUNCTION = 'public.get_check_unread_counts()';
const RESULT = 'TABLE(check_id uuid, unread_count bigint, last_message_at timestamp with time zone)';
const MESSAGES = 'public.check_messages';
const READS = 'public.check_message_reads';
/** The two SELECT policies, as the engine keys them. */
const POLICIES = Object.freeze({
  [`${MESSAGES} aws_select_check_messages`]: [MESSAGES, 'aws_select_check_messages'],
  [`${READS} aws_select_check_message_reads`]: [READS, 'aws_select_check_message_reads'],
});
const OLD_RULE = 'public.aws_can_access_check(check_id)';
const NEW_RULE = 'public.aws_can_access_check_non_partner(check_id)';
const ACL = Object.freeze(['checksops EXECUTE', 'owner EXECUTE']);
const COUNTS = Object.freeze(['check_messages_rls_enabled', 'check_messages_check_id_uuid', 'check_messages_select_policies_replaceable',
  'check_messages_no_other_select_policy', 'check_unread_counts_definer_table']);
const sha = (text) => createHash('sha256').update(text).digest('hex');
const TEXT = fs.readFileSync(path.join(ROOT, PINS[KEY].filename), 'utf8');
const SQL126 = fs.readFileSync(path.join(ROOT, PINS.sql126.filename), 'utf8');
/** The pre-state both databases are expected to have: the function as SQL 126 left it (derived from SQL 126's bytes)
 * and the two policies as aws/rls/sql/12_final_select_policies.sql creates them (no comment). */
const SQL126_STATE = releaseIntendedState('sql126', SQL126);
const oldPolicy = Object.freeze({ exists: true, cmd: 'SELECT', permissive: true, roles: ['authenticated'], qual: OLD_RULE, with_check: null, comment_sha256: null });
const PRE_STATE = Object.freeze({
  functions: { [FUNCTION]: SQL126_STATE.functions[FUNCTION] },
  policies: Object.fromEntries(Object.keys(POLICIES).map((key) => [key, oldPolicy])),
});
const PRE = releaseStateHash(KEY, PRE_STATE);
/** SQL 126 after SQL 189: its other twelve functions as its file renders them, get_check_unread_counts() as SQL 189's. */
function sql126After() {
  const state = releaseIntendedState('sql126', SQL126);
  state.functions[FUNCTION] = releaseIntendedState(KEY, TEXT).functions[FUNCTION];
  return releaseStateHash('sql126', state);
}
const FILES = Object.freeze(Object.fromEntries(RELEASE_SQL_KEYS.map((key) => [key, path.join(ROOT, PINS[key].filename)])));
const READ_ONLY_STATEMENT_RE = /^\s*(SELECT|WITH|SAVEPOINT|RELEASE|ROLLBACK|BEGIN READ ONLY)\b/i;
const productionPin = () => JSON.parse(fs.readFileSync(path.join(ROOT, RELEASE_SQL_SPECS[KEY].production_pin_rel), 'utf8'));

const { module: executorModule } = await importGuardedSqlExecutor();
const { createHandler } = executorModule;

function releaseEvent(overrides = {}) {
  const key = overrides.key || KEY;
  const pin = overrides.pin || PINS[key];
  const rest = { ...overrides };
  delete rest.pin;
  delete rest.key;
  const event = {
    action: 'apply',
    workstream_id: `staging-${RELEASE_SQL_SPECS[key].choice}`,
    branch: 'main',
    commit: pin.commit,
    operator: 'test-agent',
    target_environment: 'staging',
    target_component: 'staging-sql',
    deployment_type: 'sql-executor-invoke',
    owned_components: [pin.filename],
    filename: pin.filename,
    migration_id: pin.migration_id,
    source_sha256: pin.source_sha256,
    intended_replacement_sha256: pin.intended_replacement_sha256,
    expected_live_definition_sha256: pin.expected_live_definition_sha256 || READ_LIVE_EXPECTED_SENTINEL,
    one_use_id: `${key}-test-${process.pid}-${Math.random().toString(16).slice(2)}`,
    expiry: '2026-12-09T13:00:00.000Z',
    function_name: 'checksops-staging-guarded-sql-executor',
    build_timestamp: NOW,
    ...rest,
  };
  event.preflight_live_fingerprint = authorizationFingerprint(event);
  return event;
}
const inspectEvent = (key = KEY) => releaseEvent({ key, action: 'inspect', expected_live_definition_sha256: READ_LIVE_EXPECTED_SENTINEL });

function handlerFor(connect, { pins = {} } = {}) {
  process.env.SQL_EXECUTOR_CONSUMED_PATH = path.join(os.tmpdir(), `sql189-exec-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.json`);
  process.env.EXECUTOR_IDENTITY = 'checksops-staging-guarded-sql-executor';
  return createHandler({ connect, now: () => Date.parse(NOW), releaseSqlFiles: FILES, releaseSqlPins: { ...PINS, ...pins } });
}

test('pin: SQL 189 retired (withdrawn by the owner before any apply), code-derived, selectable, packed, in step with the pending production pin; predecessor SQL 126, supersedes SQL 126; the derived pre-state', () => {
  const pin = PINS[KEY];
  const spec = RELEASE_SQL_SPECS[KEY];
  const packed = Object.fromEntries(EXECUTOR_PACK_MEMBERS);
  const workflow = fs.readFileSync(path.join(ROOT, '.github/workflows/guarded-staging-sql-executor.yml'), 'utf8');
  assert.equal(AUTHORIZED_SQL189_INTERNAL_CHECK_MESSAGES_OWNER_ONLY, pin);
  assert.equal(pin.filename, 'aws/workflows/sql/189_internal_check_messages_owner_only.sql');
  assert.equal(pin.migration_id, '189_internal_check_messages_owner_only');
  assert.equal(spec.choice, 'sql189-internal-check-messages-owner-only');
  assert.doesNotMatch(spec.choice, /production/);
  assert.equal(sha(TEXT), pin.source_sha256);
  // Retired: the owner withdrew SQL 189 on 2026-12-09 before the staging apply, so the pin can never execute; the
  // pre-state staging read-live run 48218268874 read (the derived one) stays recorded.
  assertStagingPinState(assert, KEY, pin);
  assert.equal(pin.execute, false);
  assert.equal(pin.authorization, 'Retired 2026-12-09: withdrawn by the owner before any apply (a partner keeps reading the messages of a check shared with it); never applied');
  assert.equal(pin.expected_live_definition_sha256, PRE);
  assert.equal(pin.expected_live_definition_sha256, '39af818323f7231f979d3e8e9af6cd92efe75ca903cef54898052af46ffe7e2b');
  assert.equal(releaseIntendedHash(KEY, TEXT), pin.intended_replacement_sha256);
  assert.notEqual(PRE, pin.intended_replacement_sha256);
  assert.notEqual(PRE, releaseStateHash(KEY, {}), 'the pre-state is SQL 126\'s function and the aws/rls 12 policies, not absent ones');
  assert.ok(RELEASE_STAGING_SQL_KEYS.includes(KEY));
  // SQL 126 after SQL 189: every function of its own, with get_check_unread_counts() as SQL 189 renders it. SQL 126's
  // own intended value names its own text and is another state.
  assert.deepEqual(Object.keys(pin.superseded_intended_sha256), ['sql126']);
  assert.equal(sql126After(), pin.superseded_intended_sha256.sql126);
  assert.equal(releaseSupersededIntendedHash('sql126', SQL126, KEY, TEXT), pin.superseded_intended_sha256.sql126);
  assert.notEqual(pin.superseded_intended_sha256.sql126, releaseIntendedHash('sql126', SQL126));
  assert.equal(releaseIntendedHash('sql126', SQL126), PINS.sql126.intended_replacement_sha256);
  // The runbook names the pre-state and intended state (derived here), the fingerprints and the source.
  const runbook = fs.readFileSync(path.join(ROOT, 'ops/production-sql-189-apply.md'), 'utf8');
  for (const value of [PRE, pin.intended_replacement_sha256, pin.source_sha256, pin.superseded_intended_sha256.sql126,
    PINS.sql126.intended_replacement_sha256, 'INTERNAL_CHECK_MESSAGES_OWNER_ONLY', ...COUNTS]) {
    assert.ok(runbook.includes(value), value);
  }
  assert.ok(runbook.includes(`\`\`\`\n${releaseStateText(KEY, releaseIntendedState(KEY, TEXT))}\n\`\`\``));
  assert.ok(runbook.includes(`\`\`\`\n${releaseStateText(KEY, PRE_STATE)}\n\`\`\``));
  assert.ok(AUTHORIZED_STAGING_SQL.includes(pin));
  assert.equal(resolveAuthorizedMigration({ filename: pin.filename }), pin);
  assert.equal(MIGRATIONS[spec.choice], pin);
  assert.equal(packed[pin.filename], `sql/${path.basename(pin.filename)}`);
  assert.match(workflow, new RegExp(`- ${spec.choice}\\n`));
  assert.match(workflow, /node --test aws\/tests\/release-sql189-executor\.test\.mjs/);
  assert.deepEqual([...pin.function_identities], [FUNCTION]);
  assert.deepEqual(spec.functions.map((f) => f.identity), [FUNCTION]);
  assert.deepEqual(spec.predecessors, ['sql126']);
  assert.deepEqual(spec.supersedes, ['sql126']);
  for (const absent of ['runs_before', 'refuse_after', 'production_only', 'production_noop']) assert.equal(spec[absent], undefined, absent);
  // Only SQL 189 supersedes SQL 126; no refuse_after is added to SQL 126; nothing supersedes, refuses after or depends
  // on SQL 189.
  assert.deepEqual(RELEASE_SQL_KEYS.filter((key) => (RELEASE_SQL_SPECS[key].supersedes || []).includes('sql126')), [KEY]);
  assert.equal(RELEASE_SQL_SPECS.sql126.refuse_after, undefined);
  assert.deepEqual(RELEASE_SQL_KEYS.filter((key) => (RELEASE_SQL_SPECS[key].supersedes || []).includes(KEY)
    || (RELEASE_SQL_SPECS[key].refuse_after || []).some((m) => m.key === KEY)
    || (RELEASE_SQL_SPECS[key].predecessors || []).includes(KEY)), []);
  // No release migration but SQL 126 defines the function; none fingerprints or drops a policy on the two tables.
  for (const key of RELEASE_SQL_KEYS.filter((k) => k !== KEY)) {
    const other = RELEASE_SQL_SPECS[key];
    const touched = [...(other.functions || []).map((fn) => fn.identity), ...(other.dropped_functions || []), ...(other.acl_functions || []).map((fn) => fn.identity)];
    assert.ok(!touched.includes(FUNCTION) || key === 'sql126', key);
    assert.ok(![...(other.policies || []), ...(other.dropped_policies || [])].some((p) => [MESSAGES, READS].includes(p.table)), key);
  }
  // Under aws/workflows/sql only SQL 126 and SQL 189 define the function; only SQL 189 creates the two policies there
  // (aws/rls/sql/12_final_select_policies.sql is where they come from).
  const sqlFiles = execFileSync('git', ['-C', ROOT, 'ls-files', 'aws/**/*.sql'], { encoding: 'utf8' }).split('\n').filter(Boolean);
  const read = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8');
  assert.deepEqual(sqlFiles.filter((f) => /CREATE\s+(?:OR\s+REPLACE\s+)?FUNCTION\s+public\.get_check_unread_counts\s*\(/i.test(read(f))).sort(),
    [PINS.sql126.filename, pin.filename].sort());
  for (const [, name] of Object.values(POLICIES)) {
    assert.deepEqual(sqlFiles.filter((f) => new RegExp(`CREATE POLICY ${name} ON`).test(read(f))).sort(),
      ['aws/rls/sql/12_final_select_policies.sql', pin.filename].sort(), name);
  }
  const prod = productionPin();
  assert.equal(prod.migration, KEY);
  assert.equal(prod.intended_replacement_sha256, pin.intended_replacement_sha256);
  assert.equal(prod.intended_post_state.fingerprint, pin.intended_replacement_sha256);
  assert.equal(prod.staging_pin_commit, pin.commit);
  assert.equal(prod.source_sha256, pin.source_sha256);
  assert.deepEqual(prod.function_identities, [FUNCTION]);
  assert.deepEqual(prod.predecessors, ['sql126']);
  assert.equal(prod.authorization_phrase, 'INTERNAL_CHECK_MESSAGES_OWNER_ONLY');
  assert.equal(prod.execute, false);
  assert.equal(prod.authorization, 'pending');
  assert.equal(prod.expected_live_definition_sha256, null);
  assert.equal(prod.production_inspect.status, 'pending');
  assert.equal(prod.staging_acceptance.ok, false);
  assert.ok(prod.production_inspect.note.includes(PRE));
  assert.ok(prod.order_note.includes(PRE));
  assert.ok(prod.order_note.includes(pin.superseded_intended_sha256.sql126));
  assert.ok(prod.order_note.includes(PINS.sql126.intended_replacement_sha256));
  assert.ok(prod.intended_post_state.note.includes(pin.intended_replacement_sha256));
  // SQL 126's pins are as applied and retired; this change does not touch them.
  assert.equal(PINS.sql126.superseded_intended_sha256, undefined);
  const sql126 = JSON.parse(fs.readFileSync(path.join(ROOT, RELEASE_SQL_SPECS.sql126.production_pin_rel), 'utf8'));
  assert.equal(sql126.execute, false);
  assert.equal(sql126.applied.receipt.after_hash, PINS.sql126.intended_replacement_sha256);
  // The pinned commit authored the bytes.
  let bytes = null;
  try {
    bytes = execFileSync('git', ['-C', ROOT, 'show', `${pin.commit}:${pin.filename}`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  } catch {
    bytes = null;
  }
  if (bytes !== null) assert.equal(sha(bytes), pin.source_sha256, 'the pinned commit carries the pinned bytes');
});

test('reviewed file and spec: two SELECT policies with their comments and one function with SQL 126\'s attributes and ACL; the five counts; pre- and post-conditions; the unrelated snapshot', () => {
  assert.equal(releaseSqlExecutableText(KEY, TEXT), TEXT);
  assert.deepEqual(Object.keys(releaseFunctionDefinitions(TEXT)), ['get_check_unread_counts']);
  const code = TEXT.replace(/--[^\n]*/g, '');
  for (const token of ['sql189_prerequisite_missing', 'sql189_unexpected_policy', 'sql189_unexpected_function']) {
    assert.match(code, new RegExp(`RAISE EXCEPTION '${token}: `), token);
  }
  // Two policies dropped and created again, each commented; one function replaced; nothing granted or revoked; no
  // table, RLS, trigger, index or row change.
  for (const [table, name] of Object.values(POLICIES)) {
    assert.ok(code.includes(`DROP POLICY IF EXISTS ${name} ON ${table};`), name);
    assert.match(code, new RegExp(`CREATE POLICY ${name} ON ${table.replace('.', '\\.')}\\s+FOR SELECT TO authenticated\\s+USING \\(public\\.aws_can_access_check_non_partner\\(check_id\\)\\);`), name);
    assert.ok(code.includes(`COMMENT ON POLICY ${name} ON ${table} IS`), name);
  }
  assert.equal((code.match(/\bCREATE POLICY\b/g) || []).length, 2);
  assert.equal((code.match(/\bDROP\b/g) || []).length, 2);
  assert.equal((code.match(/\bCREATE OR REPLACE FUNCTION\b/g) || []).length, 1);
  for (const forbidden of [/\bGRANT\b/, /\bREVOKE\b/, /\bALTER TABLE\b/i, /\bTRUNCATE\b/i, /\bCREATE TRIGGER\b/i, /\bCREATE (UNIQUE )?INDEX\b/i, /\bCREATE TABLE\b/i,
    /\bDELETE FROM\b/i, /\bINSERT INTO\b/i, /\bUPDATE public\./i, /\bDROP FUNCTION\b/i]) {
    assert.doesNotMatch(code, forbidden, String(forbidden));
  }
  assert.doesNotMatch(code.replace(/aws_can_access_check_non_partner/g, ''), /aws_can_access_check\b/, 'no read rule of the file keeps the partner branch');
  const spec = RELEASE_SQL_SPECS[KEY];
  // revokes is empty: the file revokes nothing, so a live grant beyond the ACL refuses instead of being assumed revoked.
  assert.deepEqual(spec.functions, [{ identity: FUNCTION, acl: [...ACL], revokes: [], result: RESULT }]);
  assert.deepEqual(spec.functions[0].acl, RELEASE_SQL_SPECS.sql126.functions.find((f) => f.identity === FUNCTION).acl);
  assert.deepEqual(spec.render, { policy_comments: true });
  assert.deepEqual(spec.policies.map((p) => [p.table, p.name, p.cmd, p.roles, p.permissive, p.qual, p.with_check]),
    Object.values(POLICIES).map(([table, name]) => [table, name, 'SELECT', ['authenticated'], true, NEW_RULE, null]));
  for (const p of spec.policies) {
    assert.ok(TEXT.includes(`COMMENT ON POLICY ${p.name} ON ${p.table} IS\n  '${p.comment.replace(/'/g, "''")}';`), `${p.name}: the spec's comment is the file's`);
  }
  assert.deepEqual(spec.altered_relations, [MESSAGES, READS]);
  assert.deepEqual(spec.extra_preconditions, [...COUNTS]);
  assert.deepEqual(Object.keys(spec.counts), [...COUNTS]);
  for (const count of COUNTS) assert.match(spec.counts[count].sql, /^SELECT \(?count\(\*\)/, count);
  for (const absent of ['added_columns', 'constraints', 'column_acl', 'altered_columns', 'tables', 'triggers', 'indexes', 'acl_functions', 'dropped_functions', 'dropped_policies', 'table_privileges', 'definer_writes']) {
    assert.equal(spec[absent], undefined, absent);
  }
  const intended = releaseIntendedState(KEY, TEXT);
  const fn = intended.functions[FUNCTION];
  assert.deepEqual([fn.language, fn.volatility, fn.security_definer, fn.result, fn.config, fn.acl],
    ['sql', 's', true, RESULT, ['search_path=public'], [...ACL]]);
  // SQL 126's attributes; a new body.
  const old = SQL126_STATE.functions[FUNCTION];
  for (const attribute of ['language', 'volatility', 'parallel', 'security_definer', 'result', 'config', 'acl']) assert.deepEqual(fn[attribute], old[attribute], attribute);
  assert.notEqual(fn.prosrc_sha256, old.prosrc_sha256);
  for (const [key] of Object.entries(POLICIES)) {
    const comment = spec.policies.find((p) => `${p.table} ${p.name}` === key).comment;
    assert.deepEqual(intended.policies[key], { ...oldPolicy, qual: NEW_RULE, comment_sha256: sha(comment) }, key);
  }
  assert.equal(releaseIntendedHash(KEY, TEXT), PINS[KEY].intended_replacement_sha256);
  // The pre-state's function line is SQL 126's own.
  const preText = releaseStateText(KEY, PRE_STATE);
  assert.ok(releaseStateText('sql126', SQL126_STATE).split('\n').includes(preText.split('\n').find((line) => line.startsWith(`function ${FUNCTION}:`))));
  assert.equal(preText.split('\n').filter((line) => line.startsWith('policy ') && line.endsWith(`qual=${sha(OLD_RULE)} with_check=- comment=-`)).length, 2);
  // Unrelated snapshot: only the function and the two policies are skipped.
  const scope = releaseUnrelatedScope(KEY);
  assert.deepEqual(scope.skip_functions, [FUNCTION]);
  assert.deepEqual(scope.skip_policies, Object.values(POLICIES).map(([table, name]) => `${table}.${name}`));
  for (const field of ['skip_columns', 'skip_not_null_columns', 'skip_constraints', 'skip_relations', 'skip_triggers', 'skip_views', 'skip_indexes', 'skip_sequences', 'acl_relations']) {
    assert.deepEqual(scope[field], [], field);
  }
  // Pre-conditions.
  const altered = { [MESSAGES]: { exists: true, owner_is_login: true }, [READS]: { exists: true, owner_is_login: true } };
  const live = { ...old, owner_is_login: true };
  const base = { prerequisites_missing: [], predecessors_applied: true, successors_applied: [], dropped_function_callers: [], altered,
    counts: Object.fromEntries(COUNTS.map((c) => [c, 1])), functions: { [FUNCTION]: live } };
  const pre = (over = {}) => releaseSharedPreconditionFailures(KEY, { ...base, ...over }, TEXT);
  assert.deepEqual(pre(), []);
  assert.deepEqual(pre({ predecessors_applied: false }), ['predecessors_applied']);
  assert.ok(pre({ prerequisites_missing: ['public.aws_can_access_check_non_partner(uuid)'] }).includes('prerequisites_present'));
  for (const table of [MESSAGES, READS]) {
    assert.deepEqual(pre({ altered: { ...altered, [table]: { exists: true, owner_is_login: false } } }), ['altered_relations_owned_by_login'], table);
  }
  // Each count must be exactly 1; an unreadable one refuses.
  for (const count of COUNTS) {
    assert.deepEqual(pre({ counts: { ...base.counts, [count]: 0 } }), [count], count);
    assert.deepEqual(pre({ counts: { ...base.counts, [count]: null } }), [count], count);
  }
  assert.deepEqual(pre({ counts: undefined }), [...COUNTS]);
  assert.deepEqual(pre({ functions: { [FUNCTION]: { ...live, owner_is_login: false } } }), ['functions_owned_by_login']);
  assert.deepEqual(pre({ functions: { [FUNCTION]: { ...live, result: 'SETOF record' } } }), ['function_results_match']);
  // The file revokes nothing: PUBLIC, authenticated or any other grant would survive, so each refuses.
  for (const grant of ['PUBLIC EXECUTE', 'authenticated EXECUTE', 'sql189_other EXECUTE']) {
    assert.deepEqual(pre({ functions: { [FUNCTION]: { ...live, acl: [grant, ...ACL].sort() } } }), ['function_acl_replaceable'], grant);
  }
  assert.equal(releaseStateHash(KEY, intended), PINS[KEY].intended_replacement_sha256);
  const [firstKey] = Object.keys(POLICIES);
  for (const other of [
    { ...intended, functions: {} },
    { ...intended, functions: { [FUNCTION]: { ...fn, acl: ['owner EXECUTE'] } } },
    { ...intended, functions: { [FUNCTION]: { ...fn, security_definer: false } } },
    { ...intended, functions: { [FUNCTION]: old } },
    { ...intended, policies: { ...intended.policies, [firstKey]: { ...intended.policies[firstKey], qual: OLD_RULE } } },
    { ...intended, policies: { ...intended.policies, [firstKey]: { ...intended.policies[firstKey], comment_sha256: null } } },
    { ...intended, policies: { ...intended.policies, [firstKey]: { ...intended.policies[firstKey], roles: ['public'] } } },
    { ...intended, policies: { ...intended.policies, [firstKey]: { exists: false } } },
  ]) {
    assert.notEqual(releaseStateHash(KEY, other), PINS[KEY].intended_replacement_sha256);
  }
  // Post-conditions: the intended fingerprint, the function the login's.
  const pin = PINS[KEY];
  const owned = { ...intended, altered, functions: { [FUNCTION]: { ...fn, owner_is_login: true } } };
  assert.deepEqual(releaseSharedPostconditionFailures(KEY, owned, { ...owned, functions: { [FUNCTION]: { ...fn, owner_is_login: false } }, live_definition_sha256: pin.intended_replacement_sha256 }, pin), ['functions_owned_by_login']);
  assert.deepEqual(releaseSharedPostconditionFailures(KEY, owned, { ...owned, live_definition_sha256: pin.intended_replacement_sha256 }, pin), []);
  assert.deepEqual(releaseSharedPostconditionFailures(KEY, owned, { ...owned, live_definition_sha256: 'f'.repeat(64) }, pin), ['intended_state']);
});

/** The four policies of the two tables as the AWS RLS set creates them, and the table grants the API login has. */
const EXTRA = [
  policyBlock('12_final_select_policies.sql', 'aws_select_check_messages'),
  policyBlock('12_final_select_policies.sql', 'aws_select_check_message_reads'),
  policyBlock('24_complete_write_policies.sql', 'aws_write_check_messages'),
  policyBlock('24_complete_write_policies.sql', 'aws_write_check_message_reads'),
  'GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.check_messages, public.check_message_reads TO checksops',
];

test('PostgreSQL 16: SQL 189 through the executor: refused before SQL 126; the pre-state as derived; RLS off, another SELECT policy, a policy in another shape, an unowned table and a surviving grant refused; pending and drift refused; one apply on the intended fingerprint, then refused as in place; SQL 126 reads applied through SQL 189; no row changes', { timeout: 600000 }, async (t) => {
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
  const fx = await releaseFixture(pg, 'pg-sql189-exec-', 61889, { extra: [...definerReadsSchema(), ...EXTRA] });
  const { admin, connectAs } = fx;
  try {
    const seen = [];
    const connect = async () => {
      const client = await connectAs('checksops_admin');
      const query = client.query.bind(client);
      client.query = (sql, params) => { seen.push(String(sql)); return query(sql, params); };
      return client;
    };
    const inspect = async (key = KEY) => {
      seen.length = 0;
      const result = await handlerFor(connect)(inspectEvent(key));
      assert.equal(result.ok, true, `${key}: ${JSON.stringify(result)}`);
      assert.equal(seen[0], 'BEGIN READ ONLY');
      assert.ok(seen.every((text) => READ_ONLY_STATEMENT_RE.test(text)), JSON.stringify(seen.filter((text) => !READ_ONLY_STATEMENT_RE.test(text))));
      return result.details.receipt;
    };
    const apply = async (live) => {
      const pin = Object.freeze({ ...PINS[KEY], expected_live_definition_sha256: live, execute: true, authorization: 'Owner approved test fixture' });
      return handlerFor(connect, { pins: { [KEY]: pin } })(releaseEvent({ pin }));
    };
    const asOwner = async (text) => {
      const owner = await connectAs('checksops_admin');
      try { await owner.query(text); } finally { await owner.end(); }
    };
    const body = async () => (await admin.query('SELECT p.prosrc FROM pg_catalog.pg_proc p WHERE p.oid = pg_catalog.to_regprocedure($1)', [FUNCTION])).rows[0].prosrc;
    const policies = async () => (await admin.query(`SELECT c.relname || '.' || p.polname AS name, p.polcmd::text AS cmd, p.polpermissive AS permissive,
        (SELECT array_agg(r.rolname::text ORDER BY r.rolname) FROM pg_catalog.pg_roles r WHERE r.oid = ANY (p.polroles)) AS roles,
        pg_catalog.pg_get_expr(p.polqual, p.polrelid) AS qual, pg_catalog.pg_get_expr(p.polwithcheck, p.polrelid) AS with_check
      FROM pg_catalog.pg_policy p JOIN pg_catalog.pg_class c ON c.oid = p.polrelid
      WHERE c.oid IN ('${MESSAGES}'::regclass, '${READS}'::regclass) ORDER BY 1`)).rows;
    const rows = async () => (await admin.query(`SELECT (SELECT count(*)::int FROM ${MESSAGES}) AS messages, (SELECT count(*)::int FROM ${READS}) AS reads`)).rows[0];
    const ones = Object.fromEntries(COUNTS.map((c) => [c, 1]));
    const countsOf = (receipt) => Object.fromEntries(COUNTS.map((c) => [c, receipt.release_sql_inspect.counts?.[c]]));
    const old = releaseFunctionDefinitions(SQL126).get_check_unread_counts.prosrc;
    const next = releaseFunctionDefinitions(TEXT).get_check_unread_counts.prosrc;

    // Before SQL 126 (the function as the supabase migration restored it, EXECUTE for PUBLIC): SQL 126 is the
    // predecessor, and the file would leave PUBLIC's grant in place.
    const before126 = await inspect();
    assert.deepEqual(before126.release_sql_inspect.prerequisites_missing, []);
    assert.deepEqual(before126.release_sql_inspect.predecessors, { sql126: false });
    assert.deepEqual([...before126.precondition_failures].sort(), ['function_acl_replaceable', 'predecessors_applied']);
    assert.equal((await apply(before126.live_definition_sha256)).code, CODES.DEPLOYMENT_COLLISION);
    await asOwner(SQL126);
    assert.equal((await inspect('sql126')).already_applied, true);

    // SQL 126's function and the aws/rls 12 policies: the derived pre-state, every count 1.
    const r = await inspect();
    assert.deepEqual(r.precondition_failures, [], JSON.stringify(r.release_sql_inspect));
    assert.deepEqual(r.release_sql_inspect.prerequisites_missing, []);
    assert.deepEqual(r.release_sql_inspect.predecessors, { sql126: true });
    assert.equal(r.already_applied, false);
    assert.deepEqual(countsOf(r), ones);
    assert.equal(r.live_definition_sha256, PRE, 'the live pre-state equals the one derived from SQL 126\'s bytes and the aws/rls 12 rule');
    assert.equal(await body(), old);
    const policiesBefore = await policies();
    assert.deepEqual(policiesBefore.filter((p) => p.cmd === 'r').map((p) => [p.name, p.qual]),
      [['check_message_reads.aws_select_check_message_reads', 'aws_can_access_check(check_id)'], ['check_messages.aws_select_check_messages', 'aws_can_access_check(check_id)']]);
    const untouched = async () => {
      assert.equal(await body(), old);
      assert.deepEqual(await policies(), policiesBefore);
    };

    // The committed staging pin is retired: it cannot apply, even on exactly this pre-state.
    assert.equal(r.pin_executable, false);
    assert.equal((await handlerFor(connect)(releaseEvent({ expected_live_definition_sha256: PRE }))).ok, false);
    // Nor can a pending copy of it.
    const pendingCopy = Object.freeze({ ...pendingPin(PINS[KEY]), expected_live_definition_sha256: PRE });
    assert.equal((await handlerFor(connect, { pins: { [KEY]: pendingCopy } })(releaseEvent({ pin: pendingCopy }))).ok, false);
    // Drift between the recorded pre-state and the apply refuses.
    assert.equal((await apply('f'.repeat(64))).code, CODES.DEPLOYMENT_COLLISION);
    await untouched();

    // Row level security off on either table: refused.
    for (const table of [MESSAGES, READS]) {
      await admin.query(`ALTER TABLE ${table} DISABLE ROW LEVEL SECURITY`);
      try {
        const off = await inspect();
        assert.deepEqual(off.precondition_failures, ['check_messages_rls_enabled'], `${table}: ${JSON.stringify(off.release_sql_inspect.counts)}`);
        assert.equal((await apply(PRE)).code, CODES.DEPLOYMENT_COLLISION, table);
      } finally {
        await admin.query(`ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY`);
      }
    }
    // Another permissive policy that lets a SELECT through (FOR SELECT or FOR ALL) on either table: refused. The write
    // policies (FOR ALL on aws_can_write_check) are not counted: the pre-state above passed with them in place.
    for (const [table, cmd] of [[MESSAGES, 'SELECT'], [READS, 'ALL']]) {
      await admin.query(`CREATE POLICY sql189_other ON ${table} FOR ${cmd} TO authenticated USING (true)`);
      try {
        const other = await inspect();
        assert.deepEqual(other.precondition_failures, ['check_messages_no_other_select_policy'], table);
        assert.equal(other.live_definition_sha256, PRE, 'another policy is not part of the fingerprint: the count is what refuses');
        assert.equal((await apply(PRE)).code, CODES.DEPLOYMENT_COLLISION, table);
      } finally {
        await admin.query(`DROP POLICY sql189_other ON ${table}`);
      }
    }
    // A restrictive policy narrows and is not counted.
    await admin.query(`CREATE POLICY sql189_narrow ON ${MESSAGES} AS RESTRICTIVE FOR SELECT TO authenticated USING (true)`);
    try {
      assert.deepEqual((await inspect()).precondition_failures, []);
    } finally {
      await admin.query(`DROP POLICY sql189_narrow ON ${MESSAGES}`);
    }
    // A policy of the file's name in another shape (TO public): another pre-state, and refused.
    await admin.query(`DROP POLICY aws_select_check_messages ON ${MESSAGES}; CREATE POLICY aws_select_check_messages ON ${MESSAGES} FOR SELECT USING (public.aws_can_access_check(check_id))`);
    try {
      const shaped = await inspect();
      assert.deepEqual(shaped.precondition_failures, ['check_messages_select_policies_replaceable']);
      assert.notEqual(shaped.live_definition_sha256, PRE);
      assert.equal((await apply(PRE)).code, CODES.DEPLOYMENT_COLLISION);
    } finally {
      await admin.query(`DROP POLICY aws_select_check_messages ON ${MESSAGES}; ${EXTRA[0]}`);
    }
    // A table the login does not own: DROP POLICY would fail; refused before the file runs.
    for (const table of [MESSAGES, READS]) {
      await admin.query(`ALTER TABLE ${table} OWNER TO ubuntu`);
      try {
        const unowned = await inspect();
        assert.deepEqual(unowned.precondition_failures, ['altered_relations_owned_by_login'], table);
        assert.notEqual((await apply(PRE)).ok, true, table);
      } finally {
        await admin.query(`ALTER TABLE ${table} OWNER TO checksops_admin`);
      }
    }
    // EXECUTE for a role beyond checksops and the owner: the file would not remove it; refused. (SQL 126 does not read
    // applied with it either.)
    await admin.query(`GRANT EXECUTE ON FUNCTION ${FUNCTION} TO authenticated`);
    try {
      const granted = await inspect();
      assert.ok(granted.precondition_failures.includes('function_acl_replaceable'), JSON.stringify(granted.precondition_failures));
      assert.notEqual(granted.live_definition_sha256, PRE);
      assert.equal((await apply(PRE)).code, CODES.DEPLOYMENT_COLLISION);
    } finally {
      await admin.query(`REVOKE EXECUTE ON FUNCTION ${FUNCTION} FROM authenticated`);
    }
    await untouched();
    assert.equal((await inspect()).live_definition_sha256, PRE);

    const beforeRows = await rows();
    const applied = await apply(PRE);
    assert.equal(applied.ok, true, JSON.stringify(applied));
    assert.equal(applied.details.receipt.before_hash, PRE);
    assert.equal(applied.details.receipt.after_hash, PINS[KEY].intended_replacement_sha256);
    const after = await inspect();
    assert.equal(after.already_applied, true);
    assert.equal(after.live_definition_sha256, PINS[KEY].intended_replacement_sha256);
    assert.deepEqual(after.precondition_failures, []);
    assert.deepEqual(countsOf(after), ones);
    assert.equal(await body(), next);
    // The two SELECT policies on the non-partner rule; the write policies exactly as before.
    const policiesAfter = await policies();
    assert.deepEqual(policiesAfter.filter((p) => p.cmd === 'r'), policiesBefore.filter((p) => p.cmd === 'r').map((p) => ({ ...p, qual: 'aws_can_access_check_non_partner(check_id)' })));
    assert.deepEqual(policiesAfter.filter((p) => p.cmd !== 'r'), policiesBefore.filter((p) => p.cmd !== 'r'));
    assert.equal(policiesAfter.length, 4);
    // The function keeps its ACL: checksops yes, authenticated no.
    for (const [role, allowed] of [['checksops', true], ['authenticated', false], ['anon', false]]) {
      assert.equal((await admin.query('SELECT has_function_privilege($2, $1, \'EXECUTE\') AS a', [FUNCTION, role])).rows[0].a, allowed, role);
    }
    // The apply writes no row.
    assert.deepEqual(await rows(), beforeRows);
    assert.ok(beforeRows.messages > 0);
    // A second apply: refused, the database already past the pinned pre-state.
    assert.notEqual((await apply(PRE)).ok, true);

    // SQL 126's own fingerprint has moved on (one function is SQL 189's); it reads applied through SQL 189, and only
    // while its other twelve functions match.
    const sql126Now = await inspect('sql126');
    assert.equal(sql126Now.already_applied, false);
    assert.equal(sql126Now.live_definition_sha256, PINS[KEY].superseded_intended_sha256.sql126);
    assert.deepEqual((await inspect()).release_sql_inspect.predecessors, { sql126: true });
    const sibling = SQL126_IDENTITIES.find((identity) => identity !== FUNCTION);
    await admin.query(`GRANT EXECUTE ON FUNCTION ${sibling} TO anon`);
    try {
      const drifted = await inspect();
      assert.equal(drifted.already_applied, true);
      assert.deepEqual(drifted.release_sql_inspect.predecessors, { sql126: false });
    } finally {
      await admin.query(`REVOKE EXECUTE ON FUNCTION ${sibling} FROM anon`);
    }
    assert.deepEqual((await inspect()).release_sql_inspect.predecessors, { sql126: true });
    // A policy comment removed, or a policy back on the partner rule, is not the intended state.
    await admin.query(`COMMENT ON POLICY aws_select_check_message_reads ON ${READS} IS NULL`);
    assert.equal((await inspect()).already_applied, false);
    // Re-running the reviewed bytes puts it back (idempotent on the fingerprint).
    await asOwner(TEXT);
    assert.equal((await inspect()).live_definition_sha256, PINS[KEY].intended_replacement_sha256);
    assert.deepEqual(await rows(), beforeRows);
  } finally {
    await fx.close();
  }
});
