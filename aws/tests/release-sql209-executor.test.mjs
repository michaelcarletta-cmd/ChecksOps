/**
 * SQL 209 (aws/workflows/sql/209_partner_company_hooks.sql) in the staging guarded executor, on the release engine shared
 * with SQL 90-207 (scripts/deployment-guard/lib/release-sql-state.mjs). The database side of the Zapier connection. Owner
 * 2026-12-22: "The company should always see everything". release-sql90-97-executor.test.mjs runs what every release key
 * shares (SQL 209 included); this file covers what is new:
 *
 *   - the pin: staging-authorized (wave 99) from staging read-live run 51220428220, code-derived, selectable, packed, in step with the applied and retired production pin; the pinned commit
 *     authored the bytes; no predecessor, supersedes nothing;
 *   - the file and spec: three tables (RLS on, no policy, no grant), twelve functions with their attributes and ACLs
 *     (EXECUTE checksops on eight), three triggers; no other release migration touches them; the absent and intended
 *     states derived;
 *   - added_constraints: the pg_constraint row PostgreSQL keeps for the file's CONSTRAINT TRIGGER, and nothing else, is
 *     left out of the unrelated snapshot (first use of the field);
 *   - on PostgreSQL 16 through the executor, with default privileges that grant new objects to the API roles: the absent
 *     state read back as derived; a pending pin, drift, a missing prerequisite and a table owned by another role cannot
 *     apply; one apply reaches the intended fingerprint, writes no row and leaves no grant, then is refused as already in
 *     place; a drifted grant or a disabled trigger is not intended; a re-run of the bytes keeps the fingerprint; SQL 187's
 *     functions and trigger stay as they were.
 * The behavior is aws/tests/sql209-partner-company-hooks-pg.test.mjs.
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
  AUTHORIZED_SQL209_PARTNER_COMPANY_HOOKS,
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
  releaseUnrelatedScope,
} from '../../scripts/deployment-guard/lib/release-sql-state.mjs';
import { EXECUTOR_PACK_MEMBERS } from '../../scripts/deployment-guard/sql-executor-ensure.mjs';
import { MIGRATIONS } from '../../scripts/deployment-guard/github-staging-sql-executor.mjs';
import { READ_LIVE_EXPECTED_SENTINEL } from '../../scripts/deployment-guard/lib/sql-executor-read-live.mjs';
import { importGuardedSqlExecutor } from './helpers/import-guarded-sql-executor.mjs';
import { assertStagingPinState, pendingPin } from './helpers/staging-sql-wave1.mjs';
import { pgSkipReason, releaseFixture } from './helpers/release-sql-pg.mjs';
import { SQL209_SCHEMA } from './helpers/sql209-partner-company-hooks-schema.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '../..');
const NOW = '2026-12-22T18:00:00.000Z';
const KEY = 'sql209';
const TABLES = ['public.partner_api_company_scopes', 'public.partner_api_hooks', 'public.partner_api_hook_deliveries'];
const CHECKS = 'public.check_intake_items';
const EVENTS = 'public.partner_api_events';
const ADDED = 'aws_partner_api_company_check_added';
const TRIGGERS = [[CHECKS, ADDED], [CHECKS, 'aws_partner_api_company_check_change'], [EVENTS, 'aws_partner_api_event_hooks']];
const REACHED = [CHECKS, 'public.partner_api_connections', 'public.partner_api_check_links', EVENTS];
const OWNER_ONLY = ['owner EXECUTE'];
const API = ['checksops EXECUTE', 'owner EXECUTE'];
const REVOKES = ['PUBLIC EXECUTE', 'anon EXECUTE', 'authenticated EXECUTE', 'service_role EXECUTE'];
const CLAIM_RESULT = 'TABLE(delivery_id uuid, event_id uuid, sequence bigint, connection_id uuid, event_type text, payload jsonb, created_at timestamp with time zone, webhook_url text, webhook_secret_version integer, attempt integer)';
// identity -> [result as pg_get_function_result renders it, language, volatility, SECURITY DEFINER, ACL]
const FUNCTIONS = Object.freeze({
  'public.aws_partner_api_company_snapshot(uuid, uuid)': ['jsonb', 'sql', 's', false, OWNER_ONLY],
  'public.aws_partner_api_company_enqueue(uuid, uuid, text, text, jsonb)': ['void', 'plpgsql', 'v', true, OWNER_ONLY],
  'public.aws_partner_api_enable_company_scope(uuid)': ['jsonb', 'plpgsql', 'v', true, API],
  'public.aws_partner_api_has_company_scope(uuid)': ['boolean', 'plpgsql', 's', true, API],
  'public.aws_partner_api_company_get_check(uuid, uuid)': ['jsonb', 'plpgsql', 's', true, API],
  'public.aws_partner_api_company_list_checks(uuid, text, integer)': ['jsonb', 'plpgsql', 's', true, API],
  'public.aws_partner_api_add_hook(uuid, text, text)': ['jsonb', 'plpgsql', 'v', true, API],
  'public.aws_partner_api_remove_hook(uuid, uuid)': ['jsonb', 'plpgsql', 'v', true, API],
  'public.aws_partner_api_on_company_check()': ['trigger', 'plpgsql', 'v', true, OWNER_ONLY],
  'public.aws_partner_api_on_event()': ['trigger', 'plpgsql', 'v', true, OWNER_ONLY],
  'public.aws_partner_api_hook_deliveries_claim(integer)': [CLAIM_RESULT, 'plpgsql', 'v', true, API],
  'public.aws_partner_api_hook_delivery_finish(uuid, boolean, integer, text)': ['text', 'plpgsql', 'v', true, API],
});
const FNS = Object.keys(FUNCTIONS);
const sha = (text) => createHash('sha256').update(text).digest('hex');
const TEXT = fs.readFileSync(path.join(ROOT, PINS[KEY].filename), 'utf8');
/** Everything SQL 209 creates absent: the pre-state both databases are expected to have. */
const ABSENT = releaseStateHash(KEY, {});
const FILES = Object.freeze(Object.fromEntries(RELEASE_SQL_KEYS.map((key) => [key, path.join(ROOT, PINS[key].filename)])));
const READ_ONLY_STATEMENT_RE = /^\s*(SELECT|WITH|SAVEPOINT|RELEASE|ROLLBACK|BEGIN READ ONLY)\b/i;
const productionPin = () => JSON.parse(fs.readFileSync(path.join(ROOT, RELEASE_SQL_SPECS[KEY].production_pin_rel), 'utf8'));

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
    expiry: '2026-12-22T19:00:00.000Z',
    function_name: 'checksops-staging-guarded-sql-executor',
    build_timestamp: NOW,
    ...rest,
  };
  event.preflight_live_fingerprint = authorizationFingerprint(event);
  return event;
}
const inspectEvent = () => releaseEvent({ action: 'inspect', expected_live_definition_sha256: READ_LIVE_EXPECTED_SENTINEL });

function handlerFor(connect, { pins = {} } = {}) {
  process.env.SQL_EXECUTOR_CONSUMED_PATH = path.join(os.tmpdir(), `sql209-exec-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.json`);
  process.env.EXECUTOR_IDENTITY = 'checksops-staging-guarded-sql-executor';
  return createHandler({ connect, now: () => Date.parse(NOW), releaseSqlFiles: FILES, releaseSqlPins: { ...PINS, ...pins } });
}

test('pin: SQL 209 staging-authorized from its read-live, code-derived, selectable, packed, in step with the applied and retired production pin; no predecessor; the derived pre-state', () => {
  const pin = PINS[KEY];
  const spec = RELEASE_SQL_SPECS[KEY];
  const packed = Object.fromEntries(EXECUTOR_PACK_MEMBERS);
  const workflow = fs.readFileSync(path.join(ROOT, '.github/workflows/guarded-staging-sql-executor.yml'), 'utf8');
  assert.equal(AUTHORIZED_SQL209_PARTNER_COMPANY_HOOKS, pin);
  assert.equal(pin.filename, 'aws/workflows/sql/209_partner_company_hooks.sql');
  assert.equal(pin.migration_id, '209_partner_company_hooks');
  assert.equal(spec.choice, 'sql209-partner-company-hooks');
  assert.doesNotMatch(spec.choice, /production/);
  assert.equal(sha(TEXT), pin.source_sha256);
  // Staging apply authorized (owner approved 2026-12-22) from staging read-live run 51220428220: already_applied false,
  // precondition_failures []. It read the derived absent pre-state.
  assertStagingPinState(assert, KEY, pin);
  assert.equal(pin.execute, true);
  assert.equal(pin.authorization, 'Owner approved 2026-12-22: staging apply (wave 99) from staging read-live run 51220428220');
  assert.equal(pin.expected_live_definition_sha256, ABSENT);
  assert.equal(ABSENT, '52d5e0a188230fb22ae10d64ea9ef9910054df87601193723fbd5be6d6e77a0d');
  assert.equal(releaseIntendedHash(KEY, TEXT), pin.intended_replacement_sha256);
  assert.notEqual(ABSENT, pin.intended_replacement_sha256);
  assert.ok(RELEASE_STAGING_SQL_KEYS.includes(KEY));
  // The runbook names the absent and intended states (derived here), the intended fingerprint and the source.
  const runbook = fs.readFileSync(path.join(ROOT, 'ops/production-sql-209-apply.md'), 'utf8');
  for (const value of [ABSENT, pin.intended_replacement_sha256, pin.source_sha256]) assert.ok(runbook.includes(value), value);
  assert.ok(runbook.includes(`\`\`\`\n${releaseStateText(KEY, releaseIntendedState(KEY, TEXT))}\n\`\`\``));
  assert.ok(runbook.includes(`\`\`\`\n${releaseStateText(KEY, {})}\n\`\`\``));
  assert.ok(runbook.includes("**Status:** applied in staging (wave 99, 2026-12-23, apply run 51227498027); staging acceptance: the staging apply under the owner's run approval; production pin execute-authorized on production's own pre-state (read-only inspect SSM `564cba33-d1ce-4b46-997e-6521c40fc0cd`, 2026-12-27) by the owner-approved pin change; applied to production (2026-12-27); the production pin is retired (`execute: false`)."));
  assert.ok(AUTHORIZED_STAGING_SQL.includes(pin));
  assert.equal(resolveAuthorizedMigration({ filename: pin.filename }), pin);
  assert.equal(MIGRATIONS[spec.choice], pin);
  assert.equal(packed[pin.filename], `sql/${path.basename(pin.filename)}`);
  assert.equal(packed['scripts/deployment-guard/lib/release-sql-state.mjs'], 'lib/release-sql-state.mjs');
  assert.equal(packed['scripts/deployment-guard/lib/release-sql-specs.mjs'], 'lib/release-sql-specs.mjs');
  assert.match(workflow, new RegExp(`- ${spec.choice}\\n`));
  assert.match(workflow, /node --test aws\/tests\/release-sql209-executor\.test\.mjs/);
  assert.deepEqual([...pin.function_identities], FNS);
  assert.deepEqual(spec.functions.map((f) => f.identity), FNS);
  assert.deepEqual(spec.tables.map((tb) => tb.name), TABLES);
  assert.deepEqual(spec.triggers.map((tr) => [tr.table, tr.name]), TRIGGERS);
  assert.deepEqual(spec.predecessors, []);
  for (const absent of ['supersedes', 'runs_before', 'refuse_after', 'production_only', 'production_noop']) assert.equal(spec[absent], undefined, absent);
  assert.deepEqual(RELEASE_SQL_KEYS.filter((key) => (RELEASE_SQL_SPECS[key].supersedes || []).includes(KEY)
    || (RELEASE_SQL_SPECS[key].refuse_after || []).some((m) => m.key === KEY)
    || (RELEASE_SQL_SPECS[key].predecessors || []).includes(KEY)), []);
  for (const key of RELEASE_SQL_KEYS.filter((k) => k !== KEY)) {
    const other = RELEASE_SQL_SPECS[key];
    assert.ok(!(other.functions || []).some((f) => FNS.includes(f.identity)), key);
    assert.ok(!(other.tables || []).some((tb) => TABLES.includes(tb.name)), key);
    assert.ok(![...(other.triggers || []), ...(other.dropped_triggers || [])].some((tr) => TRIGGERS.some(([, name]) => name === tr.name)), key);
    assert.equal(other.added_constraints, undefined, key);
  }
  const prod = productionPin();
  assert.equal(prod.migration, KEY);
  assert.equal(prod.intended_replacement_sha256, pin.intended_replacement_sha256);
  assert.equal(prod.intended_post_state.fingerprint, pin.intended_replacement_sha256);
  assert.equal(prod.staging_pin_commit, pin.commit);
  assert.equal(prod.source_sha256, pin.source_sha256);
  assert.deepEqual(prod.function_identities, [...pin.function_identities]);
  assert.deepEqual(prod.predecessors, []);
  // Production pin execute-authorized (owner-approved pin change of 2026-12-27) on the staging apply. Its pre-state is
  // production's own (read-only inspect SSM 564cba33): everything SQL 209 creates absent, the same as the staging pin's.
  // Then applied 2026-12-27 under the owner's own words for that run, and retired.
  assert.equal(prod.execute, false);
  assert.match(prod.authorization, /^Applied to production on 2026-12-27; execute is false again/);
  assert.equal(prod.applied.result, 'applied');
  assert.equal(prod.authorization_phrase, 'ADD_PARTNER_COMPANY_HOOKS');
  assert.equal(prod.expected_live_definition_sha256, prod.production_inspect.live_definition_sha256);
  assert.equal(prod.expected_live_definition_sha256, ABSENT);
  assert.equal(prod.expected_live_definition_sha256, pin.expected_live_definition_sha256);
  assert.notEqual(prod.expected_live_definition_sha256, pin.intended_replacement_sha256);
  assert.equal(prod.production_inspect.status, 'recorded');
  assert.equal(prod.staging_acceptance.ok, true);
  assert.equal(prod.staging_acceptance.reference, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/51227498027');
  assert.ok(prod.production_inspect.note.includes(ABSENT));
  assert.ok(prod.order_note.includes(ABSENT));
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

test('reviewed file and spec: three tables with no grant, twelve functions with their attributes and ACLs, three triggers; only the constraint trigger\'s own row is left out of the unrelated snapshot; pre- and post-conditions', () => {
  assert.equal(releaseSqlExecutableText(KEY, TEXT), TEXT);
  const spec = RELEASE_SQL_SPECS[KEY];
  const defs = releaseFunctionDefinitions(TEXT);
  const bare = (fn) => /^public\.([a-z0-9_]+)\(/.exec(fn)[1];
  assert.deepEqual(Object.keys(defs), FNS.map(bare));
  const intended = releaseIntendedState(KEY, TEXT);
  for (const fn of FNS) {
    const def = defs[bare(fn)];
    const [result, language, volatility, definer, acl] = FUNCTIONS[fn];
    assert.deepEqual([def.language, def.volatility, def.security_definer], [language, volatility, definer], fn);
    assert.deepEqual([...def.config].sort(), definer ? ['row_security=off', 'search_path=public'] : ['search_path=public'], fn);
    assert.equal(intended.functions[fn].result, result, fn);
    assert.deepEqual(intended.functions[fn].acl, acl, fn);
  }
  assert.deepEqual(spec.functions, FNS.map((identity) => ({
    identity, acl: FUNCTIONS[identity][4], revokes: REVOKES, ...(FUNCTIONS[identity][0] === CLAIM_RESULT ? { result: CLAIM_RESULT } : {}),
  })));
  // Outside the dollar-quoted bodies: the three tables, twelve functions and three triggers, and nothing of another
  // kind. ALTER only turns row level security on; DROP only before a trigger's own CREATE.
  const code = TEXT.replace(/--[^\n]*/g, '');
  const outside = code.replace(/\$([A-Za-z0-9_]*)\$[\s\S]*?\$\1\$/g, '$$body$$').replace(/'(?:[^']|'')*'/g, "''");
  const flat = (re) => [...outside.matchAll(re)].map((m) => m[0].replace(/\s+/g, ' '));
  assert.deepEqual([...outside.matchAll(/\bCREATE\s+(?:OR\s+REPLACE\s+)?(?:UNIQUE\s+)?((?:CONSTRAINT\s+)?[A-Z]+)\s+(?:IF\s+NOT\s+EXISTS\s+)?(\w+(?:\.\w+)?)/g)].map((m) => `${m[1].replace(/\s+/g, ' ')} ${m[2]}`).sort(), [
    ...TABLES.map((name) => `TABLE ${name}`), ...FNS.map((fn) => `FUNCTION public.${bare(fn)}`),
    `CONSTRAINT TRIGGER ${ADDED}`, 'TRIGGER aws_partner_api_company_check_change', 'TRIGGER aws_partner_api_event_hooks',
    'INDEX partner_api_company_scopes_tenant_idx', 'INDEX partner_api_hooks_active_idx', 'INDEX partner_api_hook_deliveries_due_idx', 'INDEX partner_api_hook_deliveries_event_idx',
  ].sort());
  assert.deepEqual(flat(/\bALTER\s+[^;]+;/g), TABLES.map((name) => `ALTER TABLE ${name} ENABLE ROW LEVEL SECURITY;`));
  assert.deepEqual(flat(/\bDROP\s+[^;]+;/g), TRIGGERS.map(([table, name]) => `DROP TRIGGER IF EXISTS ${name} ON ${table};`));
  assert.deepEqual(flat(/\b(GRANT|REVOKE)\s+[^;]+;/g), FNS.filter((fn) => FUNCTIONS[fn][4] === API).map((fn) => `GRANT EXECUTE ON FUNCTION ${fn} TO checksops;`));
  assert.doesNotMatch(outside, /\b(POLICY|TRUNCATE|COMMIT|INSERT\s+INTO\s+public|UPDATE\s+public|DELETE\s+FROM)\b/i);
  // Writes inside the functions: SQL 209's own tables and SQL 187's events; never a check, a key or a filed-check link.
  const written = new Set([...code.matchAll(/\b(?:INSERT\s+INTO|UPDATE|DELETE\s+FROM)\s+(public\.\w+)/g)].map((m) => m[1]));
  assert.deepEqual([...written].sort(), [...TABLES, EVENTS].sort());
  // Both trigger functions turn every error into a warning.
  for (const name of ['aws_partner_api_on_company_check', 'aws_partner_api_on_event']) assert.match(defs[name].prosrc, /EXCEPTION WHEN OTHERS THEN\n\s+RAISE WARNING 'sql209_/, name);
  for (const code55000 of ['sql209_prerequisite_missing', 'sql209_unexpected_table']) assert.ok(TEXT.includes(`RAISE EXCEPTION '${code55000}`), code55000);

  // The spec's prerequisites are what the file checks, but its trigger check, which the engine has no kind for.
  for (const name of spec.prerequisites) {
    const table = /^public\.(\w+)$/.exec(name);
    assert.ok(name === 'role checksops' ? TEXT.includes("x.rolname = 'checksops'") : TEXT.includes(`'${table ? table[1] : name}'`), name);
  }
  assert.equal(spec.prerequisites.length, 9);
  assert.ok(TEXT.includes("t.tgname = 'aws_partner_api_check_change'"));
  assert.deepEqual(spec.definer_writes, REACHED);
  assert.deepEqual(spec.altered_relations, [CHECKS, EVENTS]);
  assert.deepEqual(spec.tables.map((t) => [t.name, t.rls, t.forced, t.acl, t.columns.length, t.constraints.length, t.indexes.length]),
    [[TABLES[0], true, false, [], 4, 2, 2], [TABLES[1], true, false, [], 9, 6, 2], [TABLES[2], true, false, [], 11, 5, 4]]);
  for (const kind of ['policies', 'table_privileges', 'column_acl', 'acl_functions', 'dropped_functions', 'views', 'indexes', 'added_columns', 'constraints', 'render', 'dropped_policies', 'dropped_triggers', 'counts', 'extra_preconditions']) {
    assert.equal(spec[kind], undefined, kind);
  }

  // added_constraints names exactly the CONSTRAINT TRIGGER, which is fingerprinted as a trigger.
  assert.deepEqual(spec.added_constraints, [{ table: CHECKS, name: ADDED }]);
  assert.deepEqual(spec.triggers.filter((tr) => tr.def.startsWith('CREATE CONSTRAINT TRIGGER ')).map((tr) => ({ table: tr.table, name: tr.name })), [{ table: CHECKS, name: ADDED }]);
  const scope = releaseUnrelatedScope(KEY);
  assert.deepEqual(scope.skip_relations, TABLES);
  assert.deepEqual(scope.skip_functions, FNS);
  assert.deepEqual(scope.skip_triggers, TRIGGERS.map(([table, name]) => `${table}.${name}`));
  assert.deepEqual(scope.skip_constraints, [`${CHECKS}.${ADDED}`]);
  for (const field of ['acl_relations', 'skip_columns', 'skip_not_null_columns', 'skip_policies', 'skip_views', 'skip_indexes', 'skip_sequences']) assert.deepEqual(scope[field], [], field);

  const text = releaseStateText(KEY, intended);
  assert.equal(sha(text), PINS[KEY].intended_replacement_sha256);
  for (const [table, name] of TRIGGERS) assert.match(text, new RegExp(`\\ntrigger ${table.replace('.', '\\.')} ${name}: enabled=O def=[0-9a-f]{64}(\\n|$)`));
  assert.equal(releaseStateText(KEY, {}), ['release sql209 v1', ...FNS.map((fn) => `function ${fn}: absent`), ...TABLES.map((name) => `table ${name}: absent`),
    ...TRIGGERS.map(([table, name]) => `trigger ${table} ${name}: absent`)].join('\n'));

  // Pre-conditions.
  const base = {
    prerequisites_missing: [], predecessors_applied: true, successors_applied: [], dropped_function_callers: [],
    altered: Object.fromEntries(spec.altered_relations.map((rel) => [rel, { exists: true, owner_is_login: true }])),
    definer: Object.fromEntries(REACHED.map((rel) => [rel, true])),
  };
  const pre = (over = {}, environment = 'staging') => releaseSharedPreconditionFailures(KEY, { ...base, ...over }, TEXT, { environment });
  assert.deepEqual(pre(), []);
  assert.deepEqual(pre({}, 'production'), []);
  assert.deepEqual(pre({ prerequisites_missing: [EVENTS] }), ['prerequisites_present']);
  for (const rel of spec.altered_relations) assert.deepEqual(pre({ altered: { ...base.altered, [rel]: { exists: true, owner_is_login: false } } }), ['altered_relations_owned_by_login'], rel);
  for (const rel of REACHED) assert.deepEqual(pre({ definer: { ...base.definer, [rel]: false } }), ['definer_can_write_relations'], rel);
  for (const name of TABLES) {
    assert.deepEqual(pre({ tables: { [name]: intended.tables[name] } }), [], name);
    assert.deepEqual(pre({ tables: { [name]: { ...intended.tables[name], acl: ['authenticated SELECT'] } } }), ['created_tables_absent_or_intended'], name);
  }
  // Post-conditions.
  const post = (over = {}) => ({
    live_definition_sha256: PINS[KEY].intended_replacement_sha256,
    functions: Object.fromEntries(FNS.map((fn) => [fn, { exists: true, owner_is_login: true }])),
    tables: Object.fromEntries(TABLES.map((name) => [name, { exists: true, owner_is_login: true }])),
    ...over,
  });
  assert.deepEqual(releaseSharedPostconditionFailures(KEY, {}, post(), PINS[KEY]), []);
  assert.deepEqual(releaseSharedPostconditionFailures(KEY, {}, post({ live_definition_sha256: ABSENT }), PINS[KEY]), ['intended_state']);
});

test('PostgreSQL 16, default privileges on: SQL 209 through the executor: the absent state as derived; a pending pin, drift, a missing prerequisite and an unowned table cannot apply; one apply writes no row and leaves no grant, then already in place; SQL 187 as it was', { timeout: 600000 }, async (t) => {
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
  const fx = await releaseFixture(pg, 'pg-sql209-exec-', 45130, { extra: [...SQL209_SCHEMA] });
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
      assert.ok(seen.every((sql) => READ_ONLY_STATEMENT_RE.test(sql)), JSON.stringify(seen.filter((sql) => !READ_ONLY_STATEMENT_RE.test(sql))));
      return result.details.receipt;
    };
    const apply = async (live) => {
      const pin = Object.freeze({ ...PINS[KEY], expected_live_definition_sha256: live, execute: true, authorization: 'Owner approved test fixture' });
      return handlerFor(connect, { pins: { [KEY]: pin } })(releaseEvent({ pin }));
    };
    const one = async (sql, params) => (await admin.query(sql, params)).rows[0];
    const created = async () => one(`SELECT (SELECT count(*)::int FROM unnest($1::text[]) x WHERE to_regclass(x) IS NOT NULL) AS tables,
      (SELECT count(*)::int FROM unnest($2::text[]) x WHERE to_regprocedure(x) IS NOT NULL) AS functions,
      (SELECT count(*)::int FROM pg_trigger WHERE tgname = ANY ($3::text[])) AS triggers`, [TABLES, FNS, TRIGGERS.map(([, name]) => name)]);
    const NOTHING = { tables: 0, functions: 0, triggers: 0 };
    // SQL 187's functions and trigger, and the checks: the same before and after.
    const others = async () => one(`SELECT
      (SELECT md5(string_agg(pg_get_functiondef(p.oid) || COALESCE(p.proacl::text, ''), '|' ORDER BY p.oid)) FROM pg_proc p WHERE p.proname LIKE 'aws\\_partner\\_api\\_%'
        AND NOT EXISTS (SELECT 1 FROM unnest($1::text[]) x WHERE to_regprocedure(x) = p.oid)) AS functions,
      (SELECT pg_get_triggerdef(oid) || tgenabled::text FROM pg_trigger WHERE tgname = 'aws_partner_api_check_change') AS trigger,
      (SELECT md5(COALESCE(string_agg(c::text, '|' ORDER BY c.id), '')) FROM public.check_intake_items c) AS checks,
      (SELECT count(*)::int FROM public.partner_api_events) AS events`, [FNS]);
    const before = await others();
    assert.ok(before.functions && before.trigger);

    const r = await inspect();
    assert.deepEqual(r.precondition_failures, [], JSON.stringify(r.release_sql_inspect));
    assert.deepEqual(r.release_sql_inspect.prerequisites_missing, []);
    assert.equal(r.already_applied, false);
    assert.equal(r.live_definition_sha256, ABSENT, 'the live pre-state equals the one derived from the file');
    // The committed staging pin is staging-authorized on this state: executable, preconditions met.
    assert.equal(r.pin_executable, true);
    assert.equal(r.apply_preconditions_met, true);
    // A pending pin cannot apply, even on exactly this pre-state (pend a copy of the committed pin).
    const pendingCopy = Object.freeze({ ...pendingPin(PINS[KEY]), expected_live_definition_sha256: ABSENT });
    assert.equal((await handlerFor(connect, { pins: { [KEY]: pendingCopy } })(releaseEvent({ pin: pendingCopy }))).code, CODES.GUARD_APPLY_FORBIDDEN);
    assert.equal((await apply('f'.repeat(64))).code, CODES.DEPLOYMENT_COLLISION);
    // A prerequisite of SQL 187 under another name.
    await admin.query('ALTER FUNCTION public.aws_partner_api_caller_connection(uuid) RENAME TO aws_partner_api_caller_moved');
    try {
      const missing = await inspect();
      assert.deepEqual(missing.release_sql_inspect.prerequisites_missing, ['public.aws_partner_api_caller_connection(uuid)']);
      assert.notEqual((await apply(ABSENT)).ok, true);
    } finally {
      await admin.query('ALTER FUNCTION public.aws_partner_api_caller_moved(uuid) RENAME TO aws_partner_api_caller_connection');
    }
    // SQL 187's trigger missing: the engine cannot see it, the file refuses and nothing stays.
    await admin.query(`ALTER TRIGGER aws_partner_api_check_change ON ${CHECKS} RENAME TO aws_partner_api_check_change_moved`);
    try {
      assert.notEqual((await apply(ABSENT)).ok, true);
    } finally {
      await admin.query(`ALTER TRIGGER aws_partner_api_check_change_moved ON ${CHECKS} RENAME TO aws_partner_api_check_change`);
    }
    // A table the file adds a trigger to, owned by another role.
    await admin.query('CREATE ROLE other_owner_sql209 NOLOGIN');
    for (const rel of [CHECKS, EVENTS]) {
      await admin.query(`ALTER TABLE ${rel} OWNER TO other_owner_sql209`);
      try {
        assert.ok((await inspect()).precondition_failures.includes('altered_relations_owned_by_login'), rel);
        assert.notEqual((await apply(ABSENT)).ok, true);
      } finally {
        await admin.query(`ALTER TABLE ${rel} OWNER TO checksops_admin`);
      }
    }
    assert.deepEqual(await created(), NOTHING);

    const applied = await apply(ABSENT);
    assert.equal(applied.ok, true, JSON.stringify(applied));
    assert.equal(applied.details.receipt.before_hash, ABSENT);
    assert.equal(applied.details.receipt.after_hash, PINS[KEY].intended_replacement_sha256);
    assert.deepEqual(await created(), { tables: 3, functions: 12, triggers: 3 });
    assert.deepEqual(await others(), before);
    // The one pg_constraint row outside the new tables is the constraint trigger's.
    assert.deepEqual((await admin.query("SELECT conrelid::regclass::text AS t, conname::text AS n FROM pg_constraint WHERE contype = 't'")).rows, [{ t: 'check_intake_items', n: ADDED }]);
    for (const table of TABLES) {
      assert.equal((await one(`SELECT count(*)::int AS n FROM ${table}`)).n, 0, table);
      for (const role of ['checksops', 'authenticated']) {
        for (const privilege of ['SELECT', 'INSERT', 'UPDATE', 'DELETE']) assert.equal((await one('SELECT has_table_privilege($1, $2, $3) AS a', [role, table, privilege])).a, false, `${role} ${privilege} ${table}`);
      }
    }
    for (const fn of FNS) {
      assert.equal((await one("SELECT has_function_privilege('authenticated', $1, 'EXECUTE') AS a", [fn])).a, false, fn);
      assert.equal((await one("SELECT has_function_privilege('checksops', $1, 'EXECUTE') AS a", [fn])).a, FUNCTIONS[fn][4] === API, fn);
    }
    const after = await inspect();
    assert.equal(after.already_applied, true);
    assert.deepEqual(after.precondition_failures, []);
    assert.equal(after.live_definition_sha256, PINS[KEY].intended_replacement_sha256);
    // A second apply: refused, the database already past the pinned pre-state.
    assert.notEqual((await apply(ABSENT)).ok, true);

    // A drifted grant or a disabled trigger is not intended.
    for (const [change, undo] of [
      [`GRANT EXECUTE ON FUNCTION ${FNS[0]} TO checksops`, `REVOKE EXECUTE ON FUNCTION ${FNS[0]} FROM checksops`],
      [`GRANT SELECT ON ${TABLES[1]} TO checksops`, `REVOKE SELECT ON ${TABLES[1]} FROM checksops`],
      ...TRIGGERS.map(([table, name]) => [`ALTER TABLE ${table} DISABLE TRIGGER ${name}`, `ALTER TABLE ${table} ENABLE TRIGGER ${name}`]),
    ]) {
      await admin.query(change);
      try {
        assert.equal((await inspect()).already_applied, false, change);
      } finally {
        await admin.query(undo);
      }
    }
    // Re-running the reviewed bytes keeps the fingerprint.
    const owner = await connectAs('checksops_admin');
    try { await owner.query(TEXT); } finally { await owner.end(); }
    assert.equal((await inspect()).live_definition_sha256, PINS[KEY].intended_replacement_sha256);
    assert.deepEqual(await others(), before);
  } finally {
    await fx.close();
  }
});
