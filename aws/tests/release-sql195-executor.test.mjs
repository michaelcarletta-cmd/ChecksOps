/**
 * SQL 195 (aws/workflows/sql/195_tenant_auto_deposit_optin.sql) in the staging guarded executor, on the release engine
 * shared with SQL 90-194 (scripts/deployment-guard/lib/release-sql-state.mjs). A company's one-time opt-in to automatic
 * check deposits, the database side. Owner 2026-12-15: a scheduled job with no signed-in user is to submit check deposits
 * for the companies that opted in; a kill switch must exist. release-sql90-97-executor.test.mjs runs what every release
 * key shares (SQL 195 included); this file covers what is new:
 *
 *   - the pin: staging-authorized (wave 87) from staging read-live run 49543936734, code-derived, selectable, packed, in step with the applied and retired production pin; predecessors SQL 97
 *     and SQL 106, nothing supersedes or refuses after it; the expected pre-state is the derived absent state;
 *   - the file and spec: two new tables (RLS on, one SELECT policy each, SELECT only for checksops and authenticated),
 *     one trigger, three new SECURITY DEFINER functions (search_path public, row_security off); the file's prerequisite
 *     list is the spec's; the file creates, alters and drops nothing but its own objects; pre- and post-conditions;
 *   - on PostgreSQL 16: refused without SQL 97 and SQL 106; the pre-state read back as derived; refused with a column
 *     missing or under FORCE ROW LEVEL SECURITY on a relation the functions read; the committed pin executable on it; a pending pin, drift and
 *     an unexpected pre-state cannot apply; one apply through the executor reaches the intended fingerprint, then is
 *     refused.
 * The behavior is aws/tests/sql195-tenant-auto-deposit-optin-pg.test.mjs.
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
  AUTHORIZED_SQL195_TENANT_AUTO_DEPOSIT_OPTIN,
  AUTHORIZED_STAGING_SQL,
  RELEASE_2026_10_17_PENDING_SQL_PINS as PINS,
  authorizationFingerprint,
  resolveAuthorizedMigration,
} from '../../scripts/deployment-guard/lib/sql-executor-auth.mjs';
import {
  RELEASE_SQL_KEYS,
  RELEASE_SQL_SPECS,
  releaseFunctionDefinitions,
  releaseIntendedHash,
  releaseIntendedState,
  releaseSharedPostconditionFailures,
  releaseSharedPreconditionFailures,
  releaseSqlExecutableText,
  releaseStateHash,
  releaseStateText,
  releaseUnrelatedScope,
} from '../../scripts/deployment-guard/lib/release-sql-state.mjs';
import { EXECUTOR_PACK_MEMBERS } from '../../scripts/deployment-guard/sql-executor-ensure.mjs';
import { MIGRATIONS } from '../../scripts/deployment-guard/github-staging-sql-executor.mjs';
import { READ_LIVE_EXPECTED_SENTINEL } from '../../scripts/deployment-guard/lib/sql-executor-read-live.mjs';
import { importGuardedSqlExecutor } from './helpers/import-guarded-sql-executor.mjs';
import { assertStagingPinState, pendingPin } from './helpers/staging-sql-wave1.mjs';
import { pgSkipReason, releaseFixture } from './helpers/release-sql-pg.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '../..');
const NOW = '2026-12-15T12:00:00.000Z';
const KEY = 'sql195';
const OPTINS = 'public.tenant_auto_deposit_optins';
const AUDIT = 'public.tenant_auto_deposit_optin_audit';
const AUDIT_ROW = 'public.aws_tenant_auto_deposit_optin_audit_row()';
const SET = 'public.aws_set_tenant_auto_deposit_optin(uuid, boolean)';
const GET = 'public.aws_tenant_auto_deposit_optin(uuid)';
const IDENTITIES = Object.freeze([AUDIT_ROW, SET, GET]);
const TRIGGER = 'aws_tenant_auto_deposit_optin_audit';
const RELATIONS = Object.freeze(['public.tenants', 'public.tenant_users', 'public.financial_stepup_log']);
const OWNER_ACL = Object.freeze(['owner EXECUTE']);
const API_ACL = Object.freeze(['authenticated EXECUTE', 'checksops EXECUTE', 'owner EXECUTE']);
const TABLE_ACL = Object.freeze(['authenticated SELECT', 'checksops SELECT']);
const POLICY_QUAL = '(public.aws_is_cross_tenant_reader() OR public.aws_can_access_tenant(tenant_id))';
const sha = (text) => createHash('sha256').update(text).digest('hex');
const TEXT = fs.readFileSync(path.join(ROOT, PINS[KEY].filename), 'utf8');
const SQL97 = fs.readFileSync(path.join(ROOT, PINS.sql97.filename), 'utf8');
const SQL106 = fs.readFileSync(path.join(ROOT, PINS.sql106.filename), 'utf8');
const FILES = Object.freeze(Object.fromEntries(RELEASE_SQL_KEYS.map((key) => [key, path.join(ROOT, PINS[key].filename)])));
const READ_ONLY_STATEMENT_RE = /^\s*(SELECT|WITH|SAVEPOINT|RELEASE|ROLLBACK|BEGIN READ ONLY)\b/i;
const productionPin = () => JSON.parse(fs.readFileSync(path.join(ROOT, RELEASE_SQL_SPECS[KEY].production_pin_rel), 'utf8'));
/** The pre-state both databases are expected to have: no table, policy, trigger or function of the file exists yet. */
const PRE = releaseStateHash(KEY, {});
const ABSENT_LINES = Object.freeze([
  ...IDENTITIES.map((identity) => `function ${identity}: absent`),
  `policy ${OPTINS} aws_select_tenant_auto_deposit_optins: absent`,
  `policy ${AUDIT} aws_select_tenant_auto_deposit_optin_audit: absent`,
  `table ${OPTINS}: absent`,
  `table ${AUDIT}: absent`,
  `trigger ${OPTINS} ${TRIGGER}: absent`,
]);

/** The step-up log's grants as production had them before SQL 106; run as the superuser before the handover. */
const SCHEMA = 'GRANT UPDATE, DELETE ON TABLE public.financial_stepup_log TO checksops;';

const { module: executorModule } = await importGuardedSqlExecutor();
const { createHandler } = executorModule;

function releaseEvent(overrides = {}) {
  const pin = overrides.pin || PINS[KEY];
  const rest = { ...overrides };
  delete rest.pin;
  const event = {
    action: 'apply',
    workstream_id: `staging-${RELEASE_SQL_SPECS[KEY].choice}`,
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
    one_use_id: `${KEY}-test-${process.pid}-${Math.random().toString(16).slice(2)}`,
    expiry: '2026-12-15T13:00:00.000Z',
    function_name: 'checksops-staging-guarded-sql-executor',
    build_timestamp: NOW,
    ...rest,
  };
  event.preflight_live_fingerprint = authorizationFingerprint(event);
  return event;
}
const inspectEvent = () => releaseEvent({ action: 'inspect', expected_live_definition_sha256: READ_LIVE_EXPECTED_SENTINEL });

function handlerFor(connect, { pins = {} } = {}) {
  process.env.SQL_EXECUTOR_CONSUMED_PATH = path.join(os.tmpdir(), `sql195-exec-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.json`);
  process.env.EXECUTOR_IDENTITY = 'checksops-staging-guarded-sql-executor';
  return createHandler({ connect, now: () => Date.parse(NOW), releaseSqlFiles: FILES, releaseSqlPins: { ...PINS, ...pins } });
}

test('pin: SQL 195 staging-authorized from its read-live, code-derived, selectable, packed, in step with the applied and retired production pin; predecessors SQL 97 and SQL 106; the derived absent pre-state', () => {
  const pin = PINS[KEY];
  const spec = RELEASE_SQL_SPECS[KEY];
  const packed = Object.fromEntries(EXECUTOR_PACK_MEMBERS);
  const workflow = fs.readFileSync(path.join(ROOT, '.github/workflows/guarded-staging-sql-executor.yml'), 'utf8');
  assert.equal(AUTHORIZED_SQL195_TENANT_AUTO_DEPOSIT_OPTIN, pin);
  assert.equal(pin.filename, 'aws/workflows/sql/195_tenant_auto_deposit_optin.sql');
  assert.equal(pin.migration_id, '195_tenant_auto_deposit_optin');
  assert.equal(spec.choice, 'sql195-tenant-auto-deposit-optin');
  assert.doesNotMatch(spec.choice, /production/);
  assert.equal(sha(TEXT), pin.source_sha256);
  // Staging apply authorized (owner approved 2026-12-15) from staging read-live run 49543936734: already_applied false,
  // precondition_failures []. It read the derived absent pre-state.
  assertStagingPinState(assert, KEY, pin);
  assert.equal(pin.execute, true);
  assert.equal(pin.authorization, 'Owner approved 2026-12-15: staging apply (wave 87) from staging read-live run 49543936734');
  assert.equal(pin.expected_live_definition_sha256, PRE);
  assert.equal(pin.expected_live_definition_sha256, '6d0b0b309d8ac8dcbc9dafd2acad0488e44cad7fe0c62907a6ffc10ba37971ce');
  assert.equal(pin.applied, undefined);
  assert.equal(releaseIntendedHash(KEY, TEXT), pin.intended_replacement_sha256);
  // The expected pre-state: every object of the file absent (read back on PostgreSQL 16 below); never the intended state.
  assert.deepEqual(releaseStateText(KEY, {}).split('\n').slice(1), [...ABSENT_LINES]);
  assert.notEqual(PRE, pin.intended_replacement_sha256);
  const runbook = fs.readFileSync(path.join(ROOT, 'ops/production-sql-195-apply.md'), 'utf8');
  for (const value of [PRE, pin.intended_replacement_sha256, pin.source_sha256,
    ...IDENTITIES.map((identity) => sha(releaseFunctionDefinitions(TEXT)[identity.slice('public.'.length, identity.indexOf('('))].prosrc))]) {
    assert.ok(runbook.includes(value), value);
  }
  assert.ok(runbook.includes(`\`\`\`\n${releaseStateText(KEY, releaseIntendedState(KEY, TEXT))}\n\`\`\``));
  assert.ok(runbook.includes(`\`\`\`\n${releaseStateText(KEY, {})}\n\`\`\``));
  assert.ok(runbook.includes("**Status:** applied in staging (wave 87, 2026-12-15, apply run 49550379507); staging acceptance: the staging apply under the owner's run approval; production pin execute-authorized on production's own pre-state (read-only inspect SSM `95cb486e-5f44-4af2-acb3-ea2fc8671a78`, 2026-12-15) by the owner-approved pin change; applied to production (2026-12-15); the production pin is retired (`execute: false`)."));
  assert.ok(AUTHORIZED_STAGING_SQL.includes(pin));
  assert.equal(resolveAuthorizedMigration({ filename: pin.filename }), pin);
  assert.equal(MIGRATIONS[spec.choice], pin);
  assert.equal(packed[pin.filename], `sql/${path.basename(pin.filename)}`);
  assert.match(workflow, new RegExp(`- ${spec.choice}\\n`));
  assert.match(workflow, /node --test aws\/tests\/release-sql195-executor\.test\.mjs/);
  assert.deepEqual([...pin.function_identities], [...IDENTITIES]);
  assert.deepEqual([...pin.function_identities], spec.functions.map((fn) => fn.identity));
  // The opt-in rests on the step-up log: only the server writes an app_financial_totp row (SQL 97) and nobody rewrites
  // or removes one (SQL 106). Both are applied and retired in production.
  assert.deepEqual(spec.predecessors, ['sql97', 'sql106']);
  for (const key of spec.predecessors) {
    const applied = JSON.parse(fs.readFileSync(path.join(ROOT, RELEASE_SQL_SPECS[key].production_pin_rel), 'utf8'));
    assert.equal(typeof applied.applied, 'object', key);
    assert.equal(applied.execute, false, key);
  }
  for (const absent of ['supersedes', 'runs_before', 'refuse_after', 'production_only', 'production_noop']) assert.equal(spec[absent], undefined, absent);
  assert.equal(pin.superseded_intended_sha256, undefined);
  // Nothing supersedes, refuses after or depends on SQL 195.
  assert.deepEqual(RELEASE_SQL_KEYS.filter((key) => (RELEASE_SQL_SPECS[key].supersedes || []).includes(KEY)
    || (RELEASE_SQL_SPECS[key].refuse_after || []).some((m) => m.key === KEY)
    || (RELEASE_SQL_SPECS[key].predecessors || []).includes(KEY)), []);
  // No other release migration creates, replaces, drops or re-grants a function, table, policy or trigger of this file.
  for (const key of RELEASE_SQL_KEYS.filter((k) => k !== KEY)) {
    const other = RELEASE_SQL_SPECS[key];
    const touched = [...(other.functions || []).map((fn) => fn.identity), ...(other.dropped_functions || []), ...(other.acl_functions || []).map((fn) => fn.identity)];
    assert.ok(!touched.some((identity) => IDENTITIES.includes(identity)), key);
    assert.doesNotMatch(JSON.stringify(other), /tenant_auto_deposit_optin/, key);
  }
  // Under aws/ and supabase/migrations only this file names the tables or defines the functions.
  const sqlFiles = execFileSync('git', ['-C', ROOT, 'ls-files', '--cached', '--others', '--exclude-standard', 'aws/**/*.sql', 'supabase/migrations/*.sql'], { encoding: 'utf8' }).split('\n').filter(Boolean);
  const definers = sqlFiles.filter((file) => /tenant_auto_deposit_optin/i.test(fs.readFileSync(path.join(ROOT, file), 'utf8')));
  assert.deepEqual(definers, [pin.filename]);
  const prod = productionPin();
  assert.equal(prod.migration, KEY);
  // Production pin execute-authorized (owner-approved pin change of 2026-12-15) on the staging apply. Its pre-state is
  // production's own (read-only inspect SSM 95cb486e): every object of the file absent, the same as the staging pin's.
  // Then applied 2026-12-15 (the owner's "Yes" to "Should I run the SQL 195 production apply now?") and retired.
  assert.equal(prod.execute, false);
  assert.match(prod.authorization, /^Applied to production on 2026-12-15; execute is false again/);
  assert.equal(prod.applied.result, 'applied');
  assert.equal(prod.expected_live_definition_sha256, prod.production_inspect.live_definition_sha256);
  assert.equal(prod.expected_live_definition_sha256, PRE);
  assert.equal(prod.expected_live_definition_sha256, pin.expected_live_definition_sha256);
  assert.notEqual(prod.expected_live_definition_sha256, pin.intended_replacement_sha256);
  assert.equal(prod.intended_replacement_sha256, pin.intended_replacement_sha256);
  assert.equal(prod.intended_post_state.fingerprint, pin.intended_replacement_sha256);
  assert.equal(prod.staging_pin_commit, pin.commit);
  assert.equal(prod.source_sha256, pin.source_sha256);
  assert.deepEqual(prod.function_identities, [...IDENTITIES]);
  assert.deepEqual(prod.predecessors, ['sql97', 'sql106']);
  assert.equal(prod.production_inspect.status, 'recorded');
  assert.equal(prod.staging_acceptance.ok, true);
  assert.equal(prod.staging_acceptance.reference, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/49550379507');
  assert.ok(prod.production_inspect.note.includes(PRE));
  assert.ok(prod.order_note.includes(PRE));
  assert.ok(prod.intended_post_state.note.includes(pin.intended_replacement_sha256));
  let bytes = null;
  if (/^[0-9a-f]{40}$/.test(pin.commit)) {
    try {
      bytes = execFileSync('git', ['-C', ROOT, 'show', `${pin.commit}:${pin.filename}`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    } catch {
      bytes = null;
    }
  }
  if (bytes !== null) assert.equal(sha(bytes), pin.source_sha256, 'the pinned commit carries the pinned bytes');
});

test('reviewed file and spec: two new tables with RLS, one SELECT policy and SELECT-only grants, one trigger, three new SECURITY DEFINER functions; the file\'s prerequisite list; nothing existing is altered; pre- and post-conditions', () => {
  assert.equal(releaseSqlExecutableText(KEY, TEXT), TEXT);
  const defs = releaseFunctionDefinitions(TEXT);
  assert.deepEqual(Object.keys(defs), ['aws_tenant_auto_deposit_optin_audit_row', 'aws_set_tenant_auto_deposit_optin', 'aws_tenant_auto_deposit_optin']);
  for (const [name, def] of Object.entries(defs)) {
    assert.equal(def.language, name === 'aws_tenant_auto_deposit_optin' ? 'sql' : 'plpgsql', name);
    assert.equal(def.volatility, name === 'aws_tenant_auto_deposit_optin' ? 's' : 'v', name);
    assert.equal(def.parallel, 'u', name);
    assert.equal(def.security_definer, true, name);
    assert.deepEqual([...def.config].sort(), ['row_security=off', 'search_path=public'], name);
  }
  const intended = releaseIntendedState(KEY, TEXT);
  assert.deepEqual(IDENTITIES.map((identity) => intended.functions[identity].result), ['trigger', 'jsonb', 'boolean']);
  assert.deepEqual(intended.functions[AUDIT_ROW].acl, [...OWNER_ACL]);
  assert.deepEqual(intended.functions[SET].acl, [...API_ACL]);
  assert.deepEqual(intended.functions[GET].acl, [...API_ACL]);
  // The setter's rules are in its body: who may call it, the step-up a turn-on needs, and none for a turn-off.
  const setter = defs.aws_set_tenant_auto_deposit_optin.prosrc;
  for (const text of ['auth.uid()', 'NOT p_enabled AND COALESCE(public.is_platform_owner(), false)', 'tu.tenant_id = p_tenant_id', 'tu.user_id = v_user', "s.action_key = 'deposit.auto_optin'",
    "s.factor_type = 'totp'", 's.succeeded IS TRUE', "(s.metadata->>'source') = 'app_financial_totp'", 'make_interval(secs => 900)',
    's.user_id = v_user', 's.tenant_id = p_tenant_id', 'auto_deposit_optin_forbidden', 'auto_deposit_optin_stepup_required']) {
    assert.ok(setter.includes(text), text);
  }
  assert.ok(setter.indexOf('auto_deposit_optin_forbidden') < setter.indexOf('IF p_enabled THEN'), 'the caller check comes before either branch');
  // Membership ignores the role (SQL 90); the platform owner passes the caller check only for a turn-off.
  assert.doesNotMatch(setter, /\.role\b/);
  assert.equal(setter.split('is_platform_owner').length, 2);
  const offBranch = setter.slice(setter.indexOf('\n  ELSE\n'));
  assert.doesNotMatch(offBranch, /financial_stepup_log|stepup_required/, 'turning off reads no step-up');

  const spec = RELEASE_SQL_SPECS[KEY];
  assert.deepEqual(spec.functions, [
    { identity: AUDIT_ROW, acl: [...OWNER_ACL], revokes: ['PUBLIC EXECUTE', 'anon EXECUTE', 'authenticated EXECUTE', 'service_role EXECUTE'] },
    { identity: SET, acl: [...API_ACL], revokes: ['PUBLIC EXECUTE', 'anon EXECUTE', 'service_role EXECUTE'] },
    { identity: GET, acl: [...API_ACL], revokes: ['PUBLIC EXECUTE', 'anon EXECUTE', 'service_role EXECUTE'] },
  ]);
  assert.deepEqual(spec.definer_writes, [...RELATIONS]);
  assert.deepEqual(spec.tables.map((table) => [table.name, table.rls, table.forced, table.acl]), [[OPTINS, true, false, [...TABLE_ACL]], [AUDIT, true, false, [...TABLE_ACL]]]);
  assert.deepEqual(spec.tables[0].columns.map(([name]) => name), ['tenant_id', 'enabled', 'enabled_by', 'enabled_at', 'stepup_log_id', 'disabled_by', 'disabled_at', 'updated_at']);
  assert.deepEqual(spec.tables[1].columns.map(([name]) => name), ['id', 'tenant_id', 'actor_id', 'operation', 'old_enabled', 'new_enabled', 'stepup_log_id', 'created_at']);
  assert.deepEqual(spec.tables[0].constraints.map(([name]) => name), ['tenant_auto_deposit_optins_enabled_authorized', 'tenant_auto_deposit_optins_pkey',
    'tenant_auto_deposit_optins_stepup_log_id_fkey', 'tenant_auto_deposit_optins_tenant_id_fkey']);
  // The audit table references nothing: it outlives the company's row.
  assert.deepEqual(spec.tables[1].constraints.map(([name]) => name), ['tenant_auto_deposit_optin_audit_operation', 'tenant_auto_deposit_optin_audit_pkey']);
  assert.deepEqual(spec.policies.map((p) => [p.table, p.name, p.cmd, p.roles, p.permissive, p.qual, p.with_check]), [
    [OPTINS, 'aws_select_tenant_auto_deposit_optins', 'SELECT', ['authenticated'], true, POLICY_QUAL, null],
    [AUDIT, 'aws_select_tenant_auto_deposit_optin_audit', 'SELECT', ['authenticated'], true, POLICY_QUAL, null],
  ]);
  assert.deepEqual(spec.triggers.map((tr) => [tr.table, tr.name]), [[OPTINS, TRIGGER]]);
  // The file's prerequisite block names the objects and columns of the spec, in order, and nothing else.
  const block = TEXT.slice(TEXT.indexOf('DO $sql195_prereq$'), TEXT.indexOf('$sql195_prereq$;'));
  const objects = [...block.matchAll(/^\s+\('([^']+)', (?:pg_catalog\.to_reg|\(SELECT r\.oid)/gm)].map((m) => m[1]);
  const pairs = [...block.matchAll(/\('([a-z_]+)', '([a-z_]+)'\)/g)].map((m) => [m[1], m[2]]);
  assert.equal(objects.length, 11);
  assert.equal(pairs.length, 11);
  assert.deepEqual(spec.prerequisites, [...objects, ...pairs.map(([table, column]) => `column public.${table}.${column}`)]);
  for (const absent of ['views', 'column_acl', 'indexes', 'unique_covers', 'whole_tables', 'counts', 'dropped_functions', 'table_privileges',
    'acl_functions', 'render', 'production_noop', 'added_columns', 'altered_columns', 'altered_relations', 'dropped_triggers', 'dropped_policies',
    'constraints', 'extra_preconditions']) {
    assert.equal(spec[absent], undefined, absent);
  }
  // Outside the bodies: what the file creates, and that every ALTER, DROP, policy, trigger, index and table grant is on
  // one of its own two tables. No existing object is altered, dropped or re-granted; no row is written.
  const strip = (text) => text.replace(/--[^\n]*/g, '');
  const code = strip(TEXT);
  const outsideBodies = code.replace(/\$([A-Za-z0-9_]*)\$[\s\S]*?\$\1\$/g, '');
  const OWN = '(?:tenant_auto_deposit_optins|tenant_auto_deposit_optin_audit)';
  const count = (re) => [...outsideBodies.matchAll(re)].length;
  assert.equal(count(/\bCREATE OR REPLACE FUNCTION\b/g), 3);
  assert.equal(count(/\bCREATE TABLE IF NOT EXISTS public\./g), 2);
  assert.equal(count(new RegExp(`\\bCREATE TABLE IF NOT EXISTS public\\.${OWN} \\(`, 'g')), 2);
  assert.equal(count(/\bCREATE\s+(?:UNIQUE\s+)?INDEX\b/g), 1);
  assert.equal(count(/\bCREATE POLICY\b/g), 2);
  assert.equal(count(/\bCREATE TRIGGER\b/g), 1);
  assert.equal(count(/\bCOMMENT ON (?:FUNCTION|TABLE)\b/g), 5);
  assert.deepEqual([...outsideBodies.matchAll(/^ALTER\b.*$/gm)].map((m) => m[0]), [
    'ALTER TABLE public.tenant_auto_deposit_optins ENABLE ROW LEVEL SECURITY;',
    'ALTER TABLE public.tenant_auto_deposit_optin_audit ENABLE ROW LEVEL SECURITY;',
  ]);
  assert.deepEqual([...outsideBodies.matchAll(/^DROP\b.*$/gm)].map((m) => m[0]), [
    'DROP POLICY IF EXISTS aws_select_tenant_auto_deposit_optins ON public.tenant_auto_deposit_optins;',
    'DROP POLICY IF EXISTS aws_select_tenant_auto_deposit_optin_audit ON public.tenant_auto_deposit_optin_audit;',
    'DROP TRIGGER IF EXISTS aws_tenant_auto_deposit_optin_audit ON public.tenant_auto_deposit_optins;',
  ]);
  assert.equal(count(/\b(?:ALTER|DROP)\b/g), 5);
  assert.deepEqual([...outsideBodies.matchAll(/^GRANT\b.*$/gm)].map((m) => m[0]), [
    'GRANT SELECT ON TABLE public.tenant_auto_deposit_optins TO checksops, authenticated;',
    'GRANT SELECT ON TABLE public.tenant_auto_deposit_optin_audit TO checksops, authenticated;',
    'GRANT EXECUTE ON FUNCTION public.aws_set_tenant_auto_deposit_optin(uuid, boolean) TO checksops, authenticated;',
    'GRANT EXECUTE ON FUNCTION public.aws_tenant_auto_deposit_optin(uuid) TO checksops, authenticated;',
  ]);
  assert.deepEqual([...outsideBodies.matchAll(/^REVOKE\b.*$/gm)].map((m) => m[0]), [
    'REVOKE ALL ON FUNCTION public.aws_tenant_auto_deposit_optin_audit_row() FROM PUBLIC;',
    'REVOKE ALL ON FUNCTION public.aws_set_tenant_auto_deposit_optin(uuid, boolean) FROM PUBLIC;',
    'REVOKE ALL ON FUNCTION public.aws_tenant_auto_deposit_optin(uuid) FROM PUBLIC;',
  ]);
  for (const forbidden of [/\bCREATE\s+(?:OR\s+REPLACE\s+)?VIEW\b/i, /\bTRUNCATE\b/i, /\bINSERT\s+INTO\b/i, /\bUPDATE\s+public\./i, /\bDELETE\s+FROM\b/i,
    /\bBEGIN\s*;/i, /\bCOMMIT\b/, /\bFORCE\b/, /\bOWNER TO\b/]) {
    assert.doesNotMatch(outsideBodies, forbidden, String(forbidden));
  }
  // The DO blocks: the prerequisite check, the table ACL reset (only the two tables) and the function revokes (only the
  // three functions).
  assert.deepEqual([...code.matchAll(/\bDO\s+\$([a-z0-9_]+)\$/g)].map((m) => m[1]), ['sql195_prereq', 'sql195_table_acl', 'sql195_revoke']);
  for (const name of ['sql195_prerequisite_missing', 'sql195_definer_cannot_read', 'sql195_unexpected_table', 'sql195_already_current']) assert.match(code, new RegExp(name));
  const aclBlock = code.slice(code.indexOf('DO $sql195_table_acl$'), code.indexOf('$sql195_table_acl$;'));
  assert.match(aclBlock, /WHERE c\.oid IN \('public\.tenant_auto_deposit_optins'::regclass, 'public\.tenant_auto_deposit_optin_audit'::regclass\)/);
  const revokeBlock = code.slice(code.indexOf('DO $sql195_revoke$'), code.indexOf('$sql195_revoke$;'));
  assert.deepEqual([...revokeBlock.matchAll(/REVOKE ALL ON FUNCTION (public\.[a-z_]+\([a-z, ]*\)) FROM %I/g)].map((m) => m[1]), [...IDENTITIES]);
  // The functions write only the file's own tables.
  for (const def of Object.values(defs)) {
    for (const m of def.prosrc.matchAll(/\b(?:INSERT INTO|UPDATE|DELETE FROM)\s+(public\.[a-z_]+)/g)) assert.ok([OPTINS, AUDIT].includes(m[1]), m[0]);
  }
  const scope = releaseUnrelatedScope(KEY);
  assert.deepEqual(scope.skip_functions, [...IDENTITIES]);
  assert.deepEqual(scope.skip_relations, [OPTINS, AUDIT]);
  assert.deepEqual(scope.skip_triggers, [`${OPTINS}.${TRIGGER}`]);
  assert.deepEqual(scope.skip_views, []);
  assert.deepEqual(scope.acl_relations, []);

  const lines = releaseStateText(KEY, intended).split('\n');
  assert.equal(lines[0], 'release sql195 v1');
  assert.deepEqual(lines.slice(1, 4), [
    `function ${AUDIT_ROW}: lang=plpgsql vol=v parallel=u secdef=true result=trigger config=row_security=off;search_path=public prosrc=${sha(defs.aws_tenant_auto_deposit_optin_audit_row.prosrc)} acl=owner EXECUTE`,
    `function ${SET}: lang=plpgsql vol=v parallel=u secdef=true result=jsonb config=row_security=off;search_path=public prosrc=${sha(defs.aws_set_tenant_auto_deposit_optin.prosrc)} acl=authenticated EXECUTE;checksops EXECUTE;owner EXECUTE`,
    `function ${GET}: lang=sql vol=s parallel=u secdef=true result=boolean config=row_security=off;search_path=public prosrc=${sha(defs.aws_tenant_auto_deposit_optin.prosrc)} acl=authenticated EXECUTE;checksops EXECUTE;owner EXECUTE`,
  ]);
  for (const line of [
    `policy ${OPTINS} aws_select_tenant_auto_deposit_optins: cmd=SELECT permissive=true roles=authenticated qual=${sha(POLICY_QUAL)} with_check=-`,
    `policy ${AUDIT} aws_select_tenant_auto_deposit_optin_audit: cmd=SELECT permissive=true roles=authenticated qual=${sha(POLICY_QUAL)} with_check=-`,
    `table ${OPTINS}: kind=r rls=true forced=false`,
    `table ${OPTINS} policies: aws_select_tenant_auto_deposit_optins`,
    `table ${OPTINS} triggers: ${TRIGGER}`,
    `table ${OPTINS} acl: authenticated SELECT;checksops SELECT`,
    `table ${AUDIT}: kind=r rls=true forced=false`,
    `table ${AUDIT} policies: aws_select_tenant_auto_deposit_optin_audit`,
    `table ${AUDIT} triggers: `,
    `table ${AUDIT} acl: authenticated SELECT;checksops SELECT`,
    `trigger ${OPTINS} ${TRIGGER}: enabled=O def=${sha(spec.triggers[0].def)}`,
  ]) {
    assert.ok(lines.includes(line), line);
  }

  // Pre-conditions: everything absent passes; a relation unreachable, a prerequisite or a predecessor missing refuses; a
  // function present owned by another role or with another grant refuses; a table present other than as intended refuses.
  const definer = Object.fromEntries(RELATIONS.map((table) => [table, true]));
  const base = { prerequisites_missing: [], predecessors_applied: true, successors_applied: [], dropped_function_callers: [], dependents: {}, definer };
  const fn = (identity, acl, over = {}) => ({ functions: { [identity]: { ...intended.functions[identity], owner_is_login: true, acl: [...acl], ...over } } });
  const pre = (over = {}) => releaseSharedPreconditionFailures(KEY, { ...base, ...over }, TEXT);
  assert.deepEqual(pre(), []);
  for (const table of RELATIONS) {
    assert.deepEqual(pre({ definer: { ...definer, [table]: false } }), ['definer_can_write_relations'], table);
  }
  assert.deepEqual(pre({ prerequisites_missing: ['public.aws_financial_stepup_log_writer_guard()'] }), ['prerequisites_present']);
  assert.deepEqual(pre({ predecessors_applied: false }), ['predecessors_applied']);
  for (const identity of IDENTITIES) {
    const acl = intended.functions[identity].acl;
    assert.deepEqual(pre(fn(identity, acl)), [], identity);
    assert.deepEqual(pre(fn(identity, ['PUBLIC EXECUTE', 'anon EXECUTE', 'service_role EXECUTE', ...acl])), [], identity);
    assert.deepEqual(pre(fn(identity, [...acl, 'other_role EXECUTE'])), ['function_acl_replaceable'], identity);
    assert.deepEqual(pre(fn(identity, acl, { owner_is_login: false })), ['functions_owned_by_login'], identity);
    assert.deepEqual(pre(fn(identity, acl, { result: 'SETOF record' })), ['function_results_match'], identity);
  }
  for (const table of [OPTINS, AUDIT]) {
    assert.deepEqual(pre({ tables: { [table]: intended.tables[table] } }), [], table);
    assert.deepEqual(pre({ tables: { [table]: { ...intended.tables[table], rls: false } } }), ['created_tables_absent_or_intended'], table);
    assert.deepEqual(pre({ tables: { [table]: { ...intended.tables[table], acl: [...TABLE_ACL, 'checksops UPDATE'] } } }), ['created_tables_absent_or_intended'], table);
  }
  // Post-conditions: the intended fingerprint with the three functions and both tables owned by the login.
  const post = (over = {}) => ({
    live_definition_sha256: PINS[KEY].intended_replacement_sha256,
    functions: Object.fromEntries(IDENTITIES.map((identity) => [identity, { exists: true, owner_is_login: true }])),
    tables: Object.fromEntries([OPTINS, AUDIT].map((table) => [table, { exists: true, owner_is_login: true }])),
    ...over,
  });
  assert.deepEqual(releaseSharedPostconditionFailures(KEY, {}, post(), PINS[KEY]), []);
  assert.deepEqual(releaseSharedPostconditionFailures(KEY, {}, post({ live_definition_sha256: PRE }), PINS[KEY]), ['intended_state']);
  assert.deepEqual(releaseSharedPostconditionFailures(KEY, {}, post({ tables: { [OPTINS]: { exists: true, owner_is_login: true } } }), PINS[KEY]), ['created_tables_owned_by_login']);
});

test('PostgreSQL 16: SQL 195 through the executor: refused without SQL 97 and SQL 106; the pre-state as derived; refused with a column missing or under FORCE ROW LEVEL SECURITY; the committed pin executable, a pending pin, drift and an unexpected pre-state cannot apply; one apply on the intended fingerprint, then refused', { timeout: 600000 }, async (t) => {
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
  const fx = await releaseFixture(pg, 'pg-sql195-exec-', 64320, { extra: [SCHEMA] });
  const { admin, connectAs } = fx;
  try {
    const seen = [];
    const connect = async () => {
      const client = await connectAs('checksops_admin');
      const query = client.query.bind(client);
      client.query = (sql, params) => { seen.push(String(sql)); return query(sql, params); };
      return client;
    };
    const inspect = async () => {
      seen.length = 0;
      const result = await handlerFor(connect)(inspectEvent());
      assert.equal(result.ok, true, JSON.stringify(result));
      assert.equal(seen[0], 'BEGIN READ ONLY');
      assert.ok(seen.every((text) => READ_ONLY_STATEMENT_RE.test(text)), JSON.stringify(seen.filter((text) => !READ_ONLY_STATEMENT_RE.test(text))));
      return result.details.receipt;
    };
    const apply = async (live) => {
      const pin = Object.freeze({ ...PINS[KEY], expected_live_definition_sha256: live, execute: true, authorization: 'Owner approved test fixture' });
      return handlerFor(connect, { pins: { [KEY]: pin } })(releaseEvent({ pin }));
    };
    const procs = async () => (await admin.query(`SELECT p.oid::regprocedure::text AS identity, pg_catalog.pg_get_userbyid(p.proowner) AS owner,
        p.prosecdef, p.proconfig, pg_catalog.pg_get_function_result(p.oid) AS result,
        (SELECT pg_catalog.array_agg(g.name ORDER BY g.name)::text[] FROM (SELECT CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_catalog.pg_get_userbyid(a.grantee)::text END AS name
           FROM pg_catalog.aclexplode(p.proacl) a WHERE a.privilege_type = 'EXECUTE') g) AS execute
      FROM pg_catalog.pg_proc p WHERE p.proname IN ('aws_tenant_auto_deposit_optin_audit_row', 'aws_set_tenant_auto_deposit_optin', 'aws_tenant_auto_deposit_optin') ORDER BY p.proname`)).rows;
    const tables = async () => (await admin.query(`SELECT c.relname::text AS name, pg_catalog.pg_get_userbyid(c.relowner) AS owner, c.relrowsecurity AS rls, c.relforcerowsecurity AS forced,
        ARRAY(SELECT p.polname::text FROM pg_catalog.pg_policy p WHERE p.polrelid = c.oid ORDER BY 1)::text[] AS policies,
        ARRAY(SELECT g.tgname::text FROM pg_catalog.pg_trigger g WHERE g.tgrelid = c.oid AND NOT g.tgisinternal ORDER BY 1)::text[] AS triggers,
        ARRAY(SELECT a.grantee::regrole::text || ' ' || a.privilege_type FROM pg_catalog.aclexplode(c.relacl) a WHERE a.grantee <> c.relowner ORDER BY 1)::text[] AS grants
      FROM pg_catalog.pg_class c WHERE c.oid IN (pg_catalog.to_regclass('${OPTINS}'), pg_catalog.to_regclass('${AUDIT}')) ORDER BY 1`)).rows;
    const allOk = RELATIONS.map((table) => ({ name: table.replace(/^public\./, ''), ok: true }));
    const asOwner = async (...texts) => {
      const owner = await connectAs('checksops_admin');
      try {
        for (const text of texts) await owner.query(text);
      } finally {
        await owner.end();
      }
    };

    // Without SQL 97 and SQL 106 the engine refuses: the opt-in would rest on a step-up log anyone could write.
    const bare = await inspect();
    assert.deepEqual(bare.release_sql_inspect.predecessors, { sql97: false, sql106: false });
    assert.deepEqual(bare.release_sql_inspect.prerequisites_missing, ['public.aws_financial_stepup_log_writer_guard()']);
    assert.deepEqual(bare.precondition_failures, ['prerequisites_present', 'predecessors_applied']);
    assert.equal((await apply(bare.live_definition_sha256)).code, CODES.DEPLOYMENT_COLLISION);
    await asOwner(SQL106);
    const half = await inspect();
    assert.deepEqual(half.release_sql_inspect.predecessors, { sql97: false, sql106: true });
    assert.deepEqual(half.precondition_failures, ['prerequisites_present', 'predecessors_applied']);
    // Default privileges that grant new tables to the API roles: the file must leave only its own SELECT grants.
    await asOwner(SQL97, 'ALTER DEFAULT PRIVILEGES FOR ROLE checksops_admin IN SCHEMA public GRANT ALL ON TABLES TO checksops, authenticated;');

    // The pre-state both databases are expected to have: no object of the file, every prerequisite, both predecessors,
    // every relation reachable.
    const pre = await inspect();
    assert.deepEqual(pre.precondition_failures, [], JSON.stringify(pre.release_sql_inspect));
    assert.deepEqual(pre.release_sql_inspect.prerequisites_missing, []);
    assert.deepEqual(pre.release_sql_inspect.predecessors, { sql97: true, sql106: true });
    assert.deepEqual(pre.release_sql_inspect.definer_writes, allOk);
    assert.equal(pre.already_applied, false);
    assert.equal(pre.live_definition_sha256, PRE, 'the live pre-state equals the derived absent state');
    assert.deepEqual(await procs(), []);
    assert.deepEqual(await tables(), []);
    // The committed staging pin is staging-authorized on this state: executable, preconditions met.
    assert.equal(pre.pin_executable, true);
    assert.equal(pre.apply_preconditions_met, true);
    // A pending pin cannot apply, even on exactly this pre-state (pend a copy of the committed pin).
    const pendingCopy = Object.freeze({ ...pendingPin(PINS[KEY]), expected_live_definition_sha256: PRE });
    assert.equal((await handlerFor(connect, { pins: { [KEY]: pendingCopy } })(releaseEvent({ pin: pendingCopy }))).ok, false);
    assert.deepEqual(await procs(), []);
    assert.deepEqual(await tables(), []);

    // Any relation the functions read under FORCE ROW LEVEL SECURITY (the DEFINER owner, with row security off, would
    // fail): refused.
    for (const table of RELATIONS) {
      await admin.query(`ALTER TABLE ${table} FORCE ROW LEVEL SECURITY`);
      const forced = await inspect();
      assert.deepEqual(forced.precondition_failures, ['definer_can_write_relations'], `${table}: ${JSON.stringify(forced.release_sql_inspect)}`);
      assert.equal((await apply(PRE)).code, CODES.DEPLOYMENT_COLLISION, table);
      assert.deepEqual(await tables(), [], table);
      await admin.query(`ALTER TABLE ${table} NO FORCE ROW LEVEL SECURITY`);
    }
    assert.deepEqual((await inspect()).precondition_failures, []);

    // A column the functions read missing: refused, nothing applied.
    await admin.query('ALTER TABLE public.financial_stepup_log RENAME COLUMN action_key TO action_key_moved');
    const missing = await inspect();
    assert.deepEqual(missing.release_sql_inspect.prerequisites_missing, ['column public.financial_stepup_log.action_key']);
    assert.ok(missing.precondition_failures.includes('prerequisites_present'));
    assert.equal((await apply(missing.live_definition_sha256)).code, CODES.DEPLOYMENT_COLLISION);
    await admin.query('ALTER TABLE public.financial_stepup_log RENAME COLUMN action_key_moved TO action_key');
    assert.deepEqual((await inspect()).precondition_failures, []);
    assert.deepEqual(await procs(), []);
    assert.deepEqual(await tables(), []);

    // A pin recording the intended state or an unknown hash as the pre-state is refused.
    assert.equal((await apply(PINS[KEY].intended_replacement_sha256)).code, CODES.INVALID_MANIFEST);
    assert.equal((await apply('f'.repeat(64))).code, CODES.DEPLOYMENT_COLLISION);
    // Drift between the recorded pre-state and the apply: a function of that name (another body), then a table of that
    // name (other columns), appears after the read.
    await admin.query('CREATE FUNCTION public.aws_tenant_auto_deposit_optin(_t uuid) RETURNS boolean LANGUAGE sql AS $$ SELECT true $$');
    assert.equal((await apply(PRE)).code, CODES.DEPLOYMENT_COLLISION);
    await admin.query(`DROP FUNCTION ${GET}`);
    await admin.query(`CREATE TABLE ${OPTINS} (tenant_id uuid PRIMARY KEY, enabled boolean NOT NULL DEFAULT true); ALTER TABLE ${OPTINS} OWNER TO checksops_admin`);
    const squatted = await inspect();
    assert.ok(squatted.precondition_failures.includes('created_tables_absent_or_intended'), JSON.stringify(squatted.precondition_failures));
    assert.equal((await apply(PRE)).code, CODES.DEPLOYMENT_COLLISION);
    assert.equal((await apply(squatted.live_definition_sha256)).code, CODES.DEPLOYMENT_COLLISION);
    await admin.query(`DROP TABLE ${OPTINS}`);
    assert.deepEqual(await procs(), []);
    assert.deepEqual(await tables(), []);
    assert.equal((await inspect()).live_definition_sha256, PRE);

    // One apply on the intended fingerprint: both tables and the three functions, owned by the login, with the reviewed
    // grants only; nothing about the predecessors moved.
    const applied = await apply(PRE);
    assert.equal(applied.ok, true, JSON.stringify(applied));
    assert.equal(applied.details.receipt.before_hash, PRE);
    assert.equal(applied.details.receipt.after_hash, PINS[KEY].intended_replacement_sha256);
    const after = await inspect();
    assert.equal(after.already_applied, true);
    assert.equal(after.live_definition_sha256, PINS[KEY].intended_replacement_sha256);
    assert.deepEqual(after.precondition_failures, []);
    assert.deepEqual(after.release_sql_inspect.predecessors, { sql97: true, sql106: true });
    assert.deepEqual(after.release_sql_inspect.functions.map((row) => row.state), ['intended', 'intended', 'intended']);
    const config = ['search_path=public', 'row_security=off'];
    assert.deepEqual(await procs(), [
      { identity: 'aws_set_tenant_auto_deposit_optin(uuid,boolean)', owner: 'checksops_admin', prosecdef: true, proconfig: config, result: 'jsonb',
        execute: ['authenticated', 'checksops', 'checksops_admin'] },
      { identity: 'aws_tenant_auto_deposit_optin(uuid)', owner: 'checksops_admin', prosecdef: true, proconfig: config, result: 'boolean',
        execute: ['authenticated', 'checksops', 'checksops_admin'] },
      { identity: 'aws_tenant_auto_deposit_optin_audit_row()', owner: 'checksops_admin', prosecdef: true, proconfig: config, result: 'trigger',
        execute: ['checksops_admin'] },
    ]);
    assert.deepEqual(await tables(), [
      { name: 'tenant_auto_deposit_optin_audit', owner: 'checksops_admin', rls: true, forced: false, policies: ['aws_select_tenant_auto_deposit_optin_audit'],
        triggers: [], grants: ['authenticated SELECT', 'checksops SELECT'] },
      { name: 'tenant_auto_deposit_optins', owner: 'checksops_admin', rls: true, forced: false, policies: ['aws_select_tenant_auto_deposit_optins'],
        triggers: [TRIGGER], grants: ['authenticated SELECT', 'checksops SELECT'] },
    ]);
    // No row was written by the apply.
    assert.deepEqual((await admin.query(`SELECT (SELECT count(*)::int FROM ${OPTINS}) AS optins, (SELECT count(*)::int FROM ${AUDIT}) AS audit`)).rows[0], { optins: 0, audit: 0 });
    // A second apply: refused, the database already past the pinned pre-state.
    assert.equal((await apply(PRE)).code, CODES.UNRELATED_MUTATION);
    assert.equal((await inspect()).live_definition_sha256, PINS[KEY].intended_replacement_sha256);
  } finally {
    await fx.close();
  }
});
