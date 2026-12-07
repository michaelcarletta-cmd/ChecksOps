/**
 * SQL 185 (aws/workflows/sql/185_loss_draft_inspection_progress_grants.sql) in the staging guarded executor, on the
 * release engine shared with SQL 90-184 (scripts/deployment-guard/lib/release-sql-state.mjs). Owner 2026-12-07,
 * "Option 1": SQL 183's Monitored Claims change for production's public.loss_draft_tracking grants (checksops with a
 * table-level UPDATE, authenticated with no table-level privilege; SSM ada6cbd9-340b-4303-8d2b-7ecc6d95e927).
 * release-sql90-97-executor.test.mjs runs what every release key shares (SQL 185 included); this file covers what is
 * new:
 *
 *   - the pin: staging-authorized (wave 76) from staging read-live run 47731238929, code-derived, selectable, packed, in step with the production pin (applied 2026-12-07 from production's own pre-state, retired); the pinned commit
 *     authored the bytes; no predecessor (production does not have SQL 183), supersedes nothing; only SQL 183 shares
 *     its objects;
 *   - the spec: SQL 183's objects (four nullable columns on loss_draft_tracking with column UPDATE for authenticated and
 *     checksops, the CHECK, one SECURITY DEFINER function for checksops, the five relations it must reach past RLS) and
 *     the reported count of a checksops that cannot read the table or update monitoring_type; pre- and post-conditions;
 *     the unrelated snapshot; the absent, staging (SQL 183 in place) and intended states derived;
 *   - on PostgreSQL 16: the absent state read back as derived (count 0); production's grant shape accepted; a checksops
 *     without UPDATE on monitoring_type counted and refused; FORCE ROW LEVEL SECURITY and another column shape refused;
 *     the committed pin (on the staging pre-state), a pending pin and drift cannot apply; one apply through the executor reaches the intended fingerprint, then is
 *     refused as in place; after SQL 183 the staging pre-state read back as derived, the committed pin executable on it,
 *     and one apply replaces the function.
 * The behavior is aws/tests/sql185-loss-draft-inspection-progress-grants-pg.test.mjs.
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
  AUTHORIZED_SQL185_LOSS_DRAFT_INSPECTION_PROGRESS_GRANTS,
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
import { CHECK_A, CLAIM_A, pgSkipReason, releaseFixture, sql98To100Schema } from './helpers/release-sql-pg.mjs';
import { LOSS_DRAFT_SCHEMA, UPDATE_COLUMNS } from './helpers/sql134-loss-draft-schema.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '../..');
const NOW = '2026-12-07T12:00:00.000Z';
const KEY = 'sql185';
const TABLE = 'public.loss_draft_tracking';
const FUNCTION = 'public.aws_loss_draft_return_to_mortgage_agent(uuid, text)';
const NEW_COLUMNS = Object.freeze([
  ['inspection_date', 'date'],
  ['work_complete_pct', 'smallint'],
  ['work_complete_updated_at', 'timestamp with time zone'],
  ['work_complete_updated_by', 'uuid'],
]);
const COLUMN_KEYS = Object.freeze(NEW_COLUMNS.map(([name]) => `${TABLE}.${name}`));
const CONSTRAINT = 'loss_draft_tracking_work_complete_pct_range';
const CONSTRAINT_DEF = 'CHECK (((work_complete_pct >= 0) AND (work_complete_pct <= 100)))';
const COLUMN_ACL = Object.freeze(['authenticated UPDATE', 'checksops UPDATE']);
const RELATIONS = Object.freeze(['public.check_intake_items', TABLE, 'public.mortgage_agent_accounts', 'public.mortgage_handling_requests',
  'public.mortgage_ops_request_audit']);
const COUNT = 'loss_draft_tracking_checksops_missing_grants';
const sha = (text) => createHash('sha256').update(text).digest('hex');
const TEXT = fs.readFileSync(path.join(ROOT, PINS[KEY].filename), 'utf8');
const SQL183 = fs.readFileSync(path.join(ROOT, 'aws/workflows/sql/183_loss_draft_inspection_progress.sql'), 'utf8');
const SQL84 = fs.readFileSync(path.join(ROOT, 'aws/workflows/sql/84_mortgage_return_to_queue.sql'), 'utf8');
const SQL90 = fs.readFileSync(path.join(ROOT, 'aws/workflows/sql/90_users_only_tenant_roles.sql'), 'utf8');
/** The function, the four columns and the CHECK absent: the pre-state production is expected to have. */
const ABSENT = releaseStateHash(KEY, {});
/** SQL 183's objects read under sql185: the pre-state staging (SQL 183 applied, wave 75) is expected to have. */
const STAGING_PRE = releaseStateHash(KEY, releaseIntendedState('sql183', SQL183));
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
    expiry: '2026-12-07T13:00:00.000Z',
    function_name: 'checksops-staging-guarded-sql-executor',
    build_timestamp: NOW,
    ...rest,
  };
  event.preflight_live_fingerprint = authorizationFingerprint(event);
  return event;
}
const inspectEvent = () => releaseEvent({ action: 'inspect', expected_live_definition_sha256: READ_LIVE_EXPECTED_SENTINEL });

function handlerFor(connect, { pins = {} } = {}) {
  process.env.SQL_EXECUTOR_CONSUMED_PATH = path.join(os.tmpdir(), `sql185-exec-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.json`);
  process.env.EXECUTOR_IDENTITY = 'checksops-staging-guarded-sql-executor';
  return createHandler({ connect, now: () => Date.parse(NOW), releaseSqlFiles: FILES, releaseSqlPins: { ...PINS, ...pins } });
}

test('pin: SQL 185 staging-authorized from its read-live, code-derived, selectable, packed, in step with the applied and retired production pin; no predecessor, supersedes nothing; only SQL 183 shares its objects', () => {
  const pin = PINS[KEY];
  const spec = RELEASE_SQL_SPECS[KEY];
  const packed = Object.fromEntries(EXECUTOR_PACK_MEMBERS);
  const workflow = fs.readFileSync(path.join(ROOT, '.github/workflows/guarded-staging-sql-executor.yml'), 'utf8');
  assert.equal(AUTHORIZED_SQL185_LOSS_DRAFT_INSPECTION_PROGRESS_GRANTS, pin);
  assert.equal(pin.filename, 'aws/workflows/sql/185_loss_draft_inspection_progress_grants.sql');
  assert.equal(pin.migration_id, '185_loss_draft_inspection_progress_grants');
  assert.equal(spec.choice, 'sql185-loss-draft-inspection-progress-grants');
  assert.doesNotMatch(spec.choice, /production/);
  assert.equal(sha(TEXT), pin.source_sha256);
  // Staging apply authorized (owner approved 2026-12-07) from staging read-live run 47731238929: already_applied false,
  // precondition_failures [], predecessors {}. It read the derived staging pre-state (SQL 183's objects in place).
  assertStagingPinState(assert, KEY, pin);
  assert.equal(pin.execute, true);
  assert.equal(pin.authorization, 'Owner approved 2026-12-07: staging apply (wave 76) from staging read-live run 47731238929');
  assert.equal(pin.expected_live_definition_sha256, STAGING_PRE);
  assert.equal(pin.expected_live_definition_sha256, '01831225443d908ff4f894941976df80d437e060a1fa2b29d865d4864d848a5c');
  assert.match(fs.readFileSync(path.join(ROOT, 'ops/production-sql-185-apply.md'), 'utf8'), /read-live \(2026-12-07\)\.\*\* Run 47731238929/);
  assert.equal(releaseIntendedHash(KEY, TEXT), pin.intended_replacement_sha256);
  assert.notEqual(ABSENT, pin.intended_replacement_sha256);
  // SQL 183's function differs only in the payload source, so its state is neither the absent nor the intended one.
  assert.notEqual(STAGING_PRE, ABSENT);
  assert.notEqual(STAGING_PRE, pin.intended_replacement_sha256);
  assert.ok(RELEASE_STAGING_SQL_KEYS.includes(KEY));
  // The runbook names the absent, staging and intended states (derived here), the intended fingerprint and the source.
  const runbook = fs.readFileSync(path.join(ROOT, 'ops/production-sql-185-apply.md'), 'utf8');
  for (const value of [ABSENT, STAGING_PRE, pin.intended_replacement_sha256, pin.source_sha256, 'ADD_LOSS_DRAFT_INSPECTION_PROGRESS_GRANTS']) assert.ok(runbook.includes(value), value);
  assert.ok(runbook.includes(`\`\`\`\n${releaseStateText(KEY, releaseIntendedState(KEY, TEXT))}\n\`\`\``));
  assert.ok(runbook.includes(`\`\`\`\n${releaseStateText(KEY, {})}\n\`\`\``));
  assert.ok(AUTHORIZED_STAGING_SQL.includes(pin));
  assert.equal(resolveAuthorizedMigration({ filename: pin.filename }), pin);
  assert.equal(MIGRATIONS[spec.choice], pin);
  assert.equal(packed[pin.filename], `sql/${path.basename(pin.filename)}`);
  assert.match(workflow, new RegExp(`- ${spec.choice}\\n`));
  assert.match(workflow, /node --test aws\/tests\/release-sql185-executor\.test\.mjs/);
  assert.deepEqual([...pin.function_identities], [FUNCTION]);
  assert.deepEqual(spec.functions.map((f) => f.identity), [FUNCTION]);
  assert.deepEqual(spec.predecessors, []);
  for (const absent of ['supersedes', 'runs_before', 'refuse_after', 'production_only', 'production_noop', 'extra_preconditions']) assert.equal(spec[absent], undefined, absent);
  // Nothing supersedes, refuses after or depends on SQL 185; only SQL 183 names its objects (the same objects).
  assert.deepEqual(RELEASE_SQL_KEYS.filter((key) => (RELEASE_SQL_SPECS[key].supersedes || []).includes(KEY)
    || (RELEASE_SQL_SPECS[key].refuse_after || []).some((m) => m.key === KEY)
    || (RELEASE_SQL_SPECS[key].predecessors || []).includes(KEY)), []);
  for (const name of ['inspection_date', 'work_complete_', 'aws_loss_draft_return_to_mortgage_agent', CONSTRAINT]) {
    assert.deepEqual(RELEASE_SQL_KEYS.filter((key) => key !== KEY && JSON.stringify(RELEASE_SQL_SPECS[key]).includes(name)), ['sql183'], name);
  }
  // The objects are SQL 183's: the same columns, CHECK, function, relations and owner requirement.
  for (const field of ['prerequisites', 'functions', 'added_columns', 'constraints', 'definer_writes', 'altered_relations']) {
    assert.deepEqual(spec[field], RELEASE_SQL_SPECS.sql183[field], field);
  }
  const sqlFiles = execFileSync('git', ['-C', ROOT, 'ls-files', 'aws/**/*.sql', 'supabase/migrations/*.sql'], { encoding: 'utf8' }).split('\n').filter(Boolean);
  assert.deepEqual(sqlFiles.filter((f) => f !== pin.filename
    && /\b(aws_loss_draft_return_to_mortgage_agent|work_complete_pct|work_complete_updated_at|work_complete_updated_by)\b/.test(fs.readFileSync(path.join(ROOT, f), 'utf8'))),
  [PINS.sql183.filename]);
  const prod = productionPin();
  assert.equal(prod.migration, KEY);
  assert.equal(prod.intended_replacement_sha256, pin.intended_replacement_sha256);
  assert.equal(prod.intended_post_state.fingerprint, pin.intended_replacement_sha256);
  assert.equal(prod.staging_pin_commit, pin.commit);
  assert.equal(prod.source_sha256, pin.source_sha256);
  assert.deepEqual(prod.function_identities, [FUNCTION]);
  assert.deepEqual(prod.predecessors, []);
  assert.equal(prod.authorization_phrase, 'ADD_LOSS_DRAFT_INSPECTION_PROGRESS_GRANTS');
  // Production pin execute-authorized (owner-approved pin change of 2026-12-07) on the staging apply. Its pre-state is
  // production's own (read-only inspect SSM 5b9a734a): every object absent. Unlike SQL 182 it is not the staging pin's
  // pre-state: staging had SQL 183's objects (STAGING_PRE), production has none of them (ABSENT); both end on the
  // intended fingerprint, and production's transition is the absent-state apply below.
  // Then applied 2026-12-07 ("Run the SQL 185 production apply, ADD_LOSS_DRAFT_INSPECTION_PROGRESS_GRANTS") and retired.
  assert.equal(prod.execute, false);
  assert.match(prod.authorization, /^Applied to production on 2026-12-07; execute is false again/);
  assert.equal(prod.applied.result, 'applied');
  assert.equal(prod.expected_live_definition_sha256, prod.production_inspect.live_definition_sha256);
  assert.equal(prod.expected_live_definition_sha256, ABSENT);
  assert.notEqual(prod.expected_live_definition_sha256, pin.expected_live_definition_sha256);
  assert.equal(pin.expected_live_definition_sha256, STAGING_PRE);
  assert.notEqual(prod.expected_live_definition_sha256, pin.intended_replacement_sha256);
  assert.equal(prod.production_inspect.status, 'recorded');
  assert.equal(prod.staging_acceptance.ok, true);
  assert.equal(prod.staging_acceptance.reference, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/47733993178');
  assert.ok(prod.production_inspect.note.includes(ABSENT));
  assert.ok(prod.order_note.includes(ABSENT));
  assert.ok(prod.order_note.includes(STAGING_PRE));
  assert.ok(prod.intended_post_state.note.includes(pin.intended_replacement_sha256));
  // The pinned commit authored the bytes.
  let bytes = null;
  try {
    bytes = execFileSync('git', ['-C', ROOT, 'show', `${pin.commit}:${pin.filename}`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  } catch {
    bytes = null;
  }
  if (bytes !== null) assert.equal(sha(bytes), pin.source_sha256, 'the pinned commit carries the pinned bytes');
});

test('reviewed file and spec: four nullable columns with column UPDATE, the CHECK, one SECURITY DEFINER function for checksops; pre- and post-conditions; the unrelated snapshot', () => {
  assert.equal(releaseSqlExecutableText(KEY, TEXT), TEXT);
  assert.deepEqual(Object.keys(releaseFunctionDefinitions(TEXT)), ['aws_loss_draft_return_to_mortgage_agent']);
  const code = TEXT.replace(/--[^\n]*/g, '');
  assert.match(code, /ALTER TABLE public\.loss_draft_tracking\s+ADD COLUMN IF NOT EXISTS inspection_date date,\s+ADD COLUMN IF NOT EXISTS work_complete_pct smallint,\s+ADD COLUMN IF NOT EXISTS work_complete_updated_at timestamptz,\s+ADD COLUMN IF NOT EXISTS work_complete_updated_by uuid;/);
  assert.match(code, /GRANT UPDATE \(\s+inspection_date,\s+work_complete_pct,\s+work_complete_updated_at,\s+work_complete_updated_by\s+\) ON TABLE public\.loss_draft_tracking TO checksops, authenticated;/);
  assert.match(code, /GRANT EXECUTE ON FUNCTION public\.aws_loss_draft_return_to_mortgage_agent\(uuid, text\) TO checksops;/);
  assert.match(code, /REVOKE ALL ON FUNCTION public\.aws_loss_draft_return_to_mortgage_agent\(uuid, text\) FROM PUBLIC;/);
  for (const token of ['sql185_prerequisite_missing', 'sql185_definer_cannot_reach', 'sql185_unexpected_grants', 'sql185_unexpected_column', 'sql185_unexpected_constraint']) {
    assert.match(code, new RegExp(`RAISE EXCEPTION '${token}: `), token);
  }
  // No other grant, policy, RLS, trigger or drop.
  assert.equal((code.match(/\bGRANT\b/g) || []).length, 2);
  for (const forbidden of [/ALTER TABLE[^;]*ROW LEVEL SECURITY/i,/\bCREATE POLICY\b/i, /\bDROP\b/i, /\bTRUNCATE\b/i, /\bCREATE TRIGGER\b/i, /\bDELETE FROM\b/i, /\bINSERT INTO public\.(?!mortgage_ops_request_audit)/]) {
    assert.doesNotMatch(code, forbidden, String(forbidden));
  }
  assert.match(TEXT, /NOT APPLIED\./);
  const spec = RELEASE_SQL_SPECS[KEY];
  assert.deepEqual(spec.added_columns, NEW_COLUMNS.map(([column, type]) => ({ table: TABLE, column, type, notnull: false, default: null, acl: [...COLUMN_ACL] })));
  assert.deepEqual(spec.constraints, [{ table: TABLE, name: CONSTRAINT, def: CONSTRAINT_DEF }]);
  assert.deepEqual(spec.functions, [{ identity: FUNCTION, acl: ['checksops EXECUTE', 'owner EXECUTE'], revokes: ['PUBLIC EXECUTE', 'anon EXECUTE', 'authenticated EXECUTE', 'service_role EXECUTE'] }]);
  assert.deepEqual(spec.definer_writes, RELATIONS);
  assert.deepEqual(spec.altered_relations, [TABLE]);
  assert.deepEqual(Object.keys(spec.counts), [COUNT]);
  assert.deepEqual(spec.counts[COUNT].requires, [TABLE, `column ${TABLE}.monitoring_type`]);
  assert.match(spec.counts[COUNT].sql, /^SELECT count\(\*\)::int AS n FROM pg_catalog\.pg_roles r WHERE r\.rolname = 'checksops' AND NOT \(/);
  for (const absent of ['column_acl', 'altered_columns', 'render', 'tables', 'policies', 'triggers', 'indexes', 'acl_functions', 'dropped_functions', 'table_privileges']) {
    assert.equal(spec[absent], undefined, absent);
  }
  const intended = releaseIntendedState(KEY, TEXT);
  const intendedColumn = (type) => ({ exists: true, type, notnull: false, default: null, acl: [...COLUMN_ACL] });
  assert.deepEqual(intended.columns, Object.fromEntries(NEW_COLUMNS.map(([name, type]) => [`${TABLE}.${name}`, intendedColumn(type)])));
  const fn = intended.functions[FUNCTION];
  assert.deepEqual([fn.language, fn.volatility, fn.security_definer, fn.result, fn.config, fn.acl],
    ['plpgsql', 'v', true, 'jsonb', ['search_path=public, pg_temp'], ['checksops EXECUTE', 'owner EXECUTE']]);
  assert.equal(releaseStateText(KEY, {}), [
    'release sql185 v1',
    `function ${FUNCTION}: absent`,
    ...COLUMN_KEYS.map((c) => `column ${c}: absent`),
    `constraint ${TABLE} ${CONSTRAINT}: absent`,
  ].join('\n'));
  assert.equal(releaseIntendedHash(KEY, TEXT), PINS[KEY].intended_replacement_sha256);
  // Unrelated snapshot: the four columns, the CHECK and the function are skipped; nothing else.
  const scope = releaseUnrelatedScope(KEY);
  assert.deepEqual(scope.skip_columns, COLUMN_KEYS);
  assert.deepEqual(scope.skip_not_null_columns, COLUMN_KEYS);
  assert.deepEqual(scope.skip_constraints, [`${TABLE}.${CONSTRAINT}`]);
  assert.deepEqual(scope.skip_functions, [FUNCTION]);
  for (const field of ['skip_relations', 'skip_policies', 'skip_triggers', 'skip_views', 'skip_indexes', 'acl_relations']) {
    assert.deepEqual(scope[field], [], field);
  }
  // Pre-conditions: absent or intended passes; another column shape, an unowned table, an unreachable relation refuse.
  const absentColumns = Object.fromEntries(COLUMN_KEYS.map((c) => [c, { exists: false }]));
  const definer = Object.fromEntries(RELATIONS.map((t) => [t, true]));
  const base = { prerequisites_missing: [], predecessors_applied: true, successors_applied: [], dropped_function_callers: [], altered: { [TABLE]: { exists: true, owner_is_login: true } }, definer };
  const pre = (over = {}) => releaseSharedPreconditionFailures(KEY, { ...base, columns: absentColumns, ...over }, TEXT);
  assert.deepEqual(pre(), []);
  assert.deepEqual(pre({ columns: intended.columns }), []);
  for (const other of [{ type: 'integer' }, { notnull: true }, { default: '0' }, { acl: ['checksops UPDATE'] }]) {
    const columns = { ...absentColumns, [`${TABLE}.work_complete_pct`]: { ...intendedColumn('smallint'), ...other } };
    assert.deepEqual(pre({ columns }), ['added_columns_absent_or_intended'], JSON.stringify(other));
  }
  assert.deepEqual(pre({ altered: { [TABLE]: { exists: true, owner_is_login: false } } }), ['altered_relations_owned_by_login']);
  for (const table of RELATIONS) assert.deepEqual(pre({ definer: { ...definer, [table]: false } }), ['definer_can_write_relations'], table);
  assert.ok(pre({ prerequisites_missing: ['public.aws_is_tenant_member(uuid)'] }).includes('prerequisites_present'));
  assert.deepEqual(pre({ functions: { [FUNCTION]: { ...fn, owner_is_login: true, acl: ['authenticated EXECUTE', 'checksops EXECUTE', 'owner EXECUTE'] } } }), []);
  assert.deepEqual(pre({ functions: { [FUNCTION]: { ...fn, owner_is_login: true, acl: ['sql185_other EXECUTE', 'owner EXECUTE'] } } }), ['function_acl_replaceable']);
  assert.deepEqual(pre({ functions: { [FUNCTION]: { ...fn, owner_is_login: false } } }), ['functions_owned_by_login']);
  assert.equal(releaseStateHash(KEY, intended), PINS[KEY].intended_replacement_sha256);
  for (const other of [{ ...intended, columns: absentColumns }, { ...intended, constraints: {} }, { ...intended, functions: {} },
    { ...intended, columns: { ...intended.columns, [`${TABLE}.inspection_date`]: intendedColumn('timestamp with time zone') } }]) {
    assert.notEqual(releaseStateHash(KEY, other), PINS[KEY].intended_replacement_sha256);
  }
  // Post-conditions: the intended fingerprint, the table and the function the login's.
  const pin = PINS[KEY];
  const owned = { altered: { [TABLE]: { exists: true, owner_is_login: true } }, ...intended, functions: { [FUNCTION]: { ...fn, owner_is_login: true } } };
  assert.deepEqual(releaseSharedPostconditionFailures(KEY, owned, { ...owned, functions: { [FUNCTION]: { ...fn, owner_is_login: false } }, live_definition_sha256: pin.intended_replacement_sha256 }, pin), ['functions_owned_by_login']);
  assert.deepEqual(releaseSharedPostconditionFailures(KEY, owned, { ...owned, live_definition_sha256: pin.intended_replacement_sha256 }, pin), []);
  assert.deepEqual(releaseSharedPostconditionFailures(KEY, owned, { ...owned, live_definition_sha256: 'f'.repeat(64) }, pin), ['intended_state']);
});

const slice = (text, start, end) => {
  const from = text.indexOf(start);
  const to = from < 0 ? -1 : text.indexOf(end, from + start.length);
  assert.ok(from >= 0 && to > from, `${start} not found`);
  return text.slice(from, to + end.length);
};

/** What SQL 185 reads on top of the release fixture and SQL 134's loss draft schema, as the merged pg test builds it. */
const EXTRA = `
ALTER TABLE public.mortgage_handling_requests ADD COLUMN endorsement_order integer;
${slice(SQL84, 'CREATE TABLE IF NOT EXISTS public.mortgage_ops_request_audit (', ');')}
ALTER TABLE public.mortgage_ops_request_audit ENABLE ROW LEVEL SECURITY;
GRANT SELECT ON TABLE public.mortgage_ops_request_audit TO checksops, authenticated;
${slice(SQL90, 'CREATE OR REPLACE FUNCTION public.aws_is_tenant_member(_tenant_id uuid)', '$$;')}
INSERT INTO public.loss_draft_tracking (id, claim_id, check_intake_item_id, monitoring_type, escrow_status)
  VALUES ('e1850000-0000-4000-8000-0000000000aa', '${CLAIM_A}', '${CHECK_A}', 'monitored', 'pending_send');
`;

/** A connect that records every statement the executor sends into `seen`. */
const executorConnect = (connectAs, seen) => async () => {
  const client = await connectAs('checksops_admin');
  const query = client.query.bind(client);
  client.query = (sql, params) => { seen.push(String(sql)); return query(sql, params); };
  return client;
};

/** inspect (read-only, checked), apply with a test-authorized copy of the pin on `live`, and what is present. */
function executorHelpers(admin, connectAs) {
  const seen = [];
  const connect = executorConnect(connectAs, seen);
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
  const present = async () => (await admin.query(`SELECT pg_catalog.to_regprocedure($1) IS NOT NULL AS fn,
      (SELECT count(*)::int FROM pg_catalog.pg_attribute WHERE attrelid = $2::regclass AND attname = ANY($3::text[]) AND NOT attisdropped) AS columns,
      (SELECT count(*)::int FROM pg_catalog.pg_constraint WHERE conrelid = $2::regclass AND conname = $4) AS checks`,
  [FUNCTION, TABLE, NEW_COLUMNS.map(([name]) => name), CONSTRAINT])).rows[0];
  return { inspect, apply, present };
}

test('PostgreSQL 16: SQL 185 through the executor: the absent state as derived, production\'s grant shape accepted, a checksops without UPDATE on monitoring_type counted and refused, FORCE RLS and another column shape refused, pending and drift refused, one apply on the intended fingerprint, then refused as in place; rows read NULL', { timeout: 600000 }, async (t) => {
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
  const fx = await releaseFixture(pg, 'pg-sql185-exec-', 61865, { extra: [...sql98To100Schema(), LOSS_DRAFT_SCHEMA, EXTRA] });
  const { admin, connectAs } = fx;
  try {
    const { inspect, apply, present } = executorHelpers(admin, connectAs);
    const NOTHING = { fn: false, columns: 0, checks: 0 };
    const allOk = RELATIONS.map((table) => ({ name: table.replace(/^public\./, ''), ok: true }));

    // The absent state, read back as derived (the value the runbook and the production pin expect).
    const r = await inspect();
    assert.deepEqual(r.precondition_failures, [], JSON.stringify(r.release_sql_inspect));
    assert.deepEqual(r.release_sql_inspect.prerequisites_missing, []);
    assert.deepEqual(r.release_sql_inspect.predecessors, {});
    assert.deepEqual(r.release_sql_inspect.definer_writes, allOk);
    assert.equal(r.already_applied, false);
    assert.equal(r.live_definition_sha256, ABSENT);
    assert.equal(r.release_sql_inspect.counts?.[COUNT], 0, JSON.stringify(r.release_sql_inspect.counts));
    assert.deepEqual(await present(), NOTHING);

    // A relation the function reaches under FORCE ROW LEVEL SECURITY: refused, nothing applied.
    for (const table of RELATIONS) {
      await admin.query(`ALTER TABLE ${table} FORCE ROW LEVEL SECURITY`);
      const forced = await inspect();
      assert.deepEqual(forced.precondition_failures, ['definer_can_write_relations'], `${table}: ${JSON.stringify(forced.release_sql_inspect)}`);
      assert.equal((await apply(ABSENT)).code, CODES.DEPLOYMENT_COLLISION, table);
      assert.deepEqual(await present(), NOTHING, table);
      await admin.query(`ALTER TABLE ${table} NO FORCE ROW LEVEL SECURITY`);
    }
    // checksops (with authenticated, whose grants it inherits) without UPDATE on monitoring_type: counted; the apply
    // refuses on the file's own check.
    await admin.query(`REVOKE UPDATE (monitoring_type) ON TABLE ${TABLE} FROM checksops, authenticated`);
    assert.equal((await inspect()).release_sql_inspect.counts?.[COUNT], 1);
    assert.equal((await apply(ABSENT)).ok, false);
    assert.deepEqual(await present(), NOTHING);
    await admin.query(`GRANT UPDATE (monitoring_type) ON TABLE ${TABLE} TO checksops, authenticated`);
    assert.equal((await inspect()).release_sql_inspect.counts?.[COUNT], 0);

    // The committed pin is authorized on staging's pre-state (wave 76), not on this one: it cannot apply here (and
    // neither can a pending copy with this pre-state).
    assert.equal((await handlerFor(executorConnect(connectAs, []))(releaseEvent({ expected_live_definition_sha256: ABSENT }))).ok, false);
    const pendingCopy = pendingPin({ ...PINS[KEY], expected_live_definition_sha256: ABSENT });
    assert.equal((await handlerFor(executorConnect(connectAs, []), { pins: { [KEY]: pendingCopy } })(releaseEvent({ pin: pendingCopy, expected_live_definition_sha256: ABSENT }))).ok, false);
    // A column of another shape: another pre-state, refused by the pre-condition; drift refuses the recorded one.
    await admin.query(`ALTER TABLE ${TABLE} ADD COLUMN work_complete_pct integer`);
    const shaped = await inspect();
    assert.notEqual(shaped.live_definition_sha256, ABSENT);
    assert.ok(shaped.precondition_failures.includes('added_columns_absent_or_intended'), JSON.stringify(shaped.precondition_failures));
    assert.equal((await apply(ABSENT)).code, CODES.DEPLOYMENT_COLLISION);
    await admin.query(`ALTER TABLE ${TABLE} DROP COLUMN work_complete_pct`);
    assert.equal((await inspect()).live_definition_sha256, ABSENT);

    // Production's grant shape (SSM ada6cbd9): checksops with a table-level SELECT, INSERT, DELETE and UPDATE,
    // authenticated with no table-level privilege, both with SQL 134's column UPDATE. Not counted; the apply succeeds and
    // leaves the table's grants as they were.
    await admin.query(`REVOKE ALL ON TABLE ${TABLE} FROM checksops, authenticated;
      GRANT SELECT, INSERT, DELETE, UPDATE ON TABLE ${TABLE} TO checksops;
      GRANT UPDATE (${UPDATE_COLUMNS.join(', ')}) ON TABLE ${TABLE} TO checksops, authenticated`);
    const prodShape = await inspect();
    assert.equal(prodShape.release_sql_inspect.counts?.[COUNT], 0);
    assert.equal(prodShape.live_definition_sha256, ABSENT);
    assert.deepEqual(prodShape.precondition_failures, []);
    const tableAcl = async () => (await admin.query(`SELECT relacl::text AS acl FROM pg_catalog.pg_class WHERE oid = '${TABLE}'::regclass`)).rows[0].acl;
    const aclBefore = await tableAcl();

    const beforeRows = (await admin.query(`SELECT id, monitoring_type, escrow_status FROM ${TABLE} ORDER BY id`)).rows;
    const applied = await apply(ABSENT);
    assert.equal(applied.ok, true, JSON.stringify(applied));
    assert.equal(applied.details.receipt.before_hash, ABSENT);
    assert.equal(applied.details.receipt.after_hash, PINS[KEY].intended_replacement_sha256);
    const after = await inspect();
    assert.equal(after.already_applied, true);
    assert.equal(after.live_definition_sha256, PINS[KEY].intended_replacement_sha256);
    assert.deepEqual(after.precondition_failures, []);
    assert.deepEqual(await present(), { fn: true, columns: 4, checks: 1 });
    assert.equal(await tableAcl(), aclBefore);
    // Existing rows keep their values and read NULL in the new columns.
    assert.deepEqual((await admin.query(`SELECT id, monitoring_type, escrow_status FROM ${TABLE} ORDER BY id`)).rows, beforeRows);
    assert.deepEqual((await admin.query(`SELECT DISTINCT inspection_date, work_complete_pct, work_complete_updated_at, work_complete_updated_by FROM ${TABLE}`)).rows,
      [{ inspection_date: null, work_complete_pct: null, work_complete_updated_at: null, work_complete_updated_by: null }]);
    assert.equal((await apply(ABSENT)).code, CODES.UNRELATED_MUTATION);
  } finally {
    await fx.close();
  }
});

test('PostgreSQL 16: SQL 185 through the executor after SQL 183 (staging): the staging pre-state read back as derived, one apply replaces only the function on the intended fingerprint', { timeout: 600000 }, async (t) => {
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
  const fx = await releaseFixture(pg, 'pg-sql185-exec183-', 61875, { extra: [...sql98To100Schema(), LOSS_DRAFT_SCHEMA, EXTRA] });
  const { admin, connectAs } = fx;
  try {
    const owner = await connectAs('checksops_admin');
    try {
      await owner.query(SQL183);
    } finally {
      await owner.end();
    }
    const { inspect, apply, present } = executorHelpers(admin, connectAs);
    const r = await inspect();
    assert.equal(r.live_definition_sha256, STAGING_PRE);
    assert.equal(r.already_applied, false);
    assert.deepEqual(r.precondition_failures, [], JSON.stringify(r.release_sql_inspect));
    assert.equal(r.release_sql_inspect.counts?.[COUNT], 0);
    assert.deepEqual(await present(), { fn: true, columns: 4, checks: 1 });
    // The committed staging pin is authorized on exactly this pre-state (wave 76, read-live run 47731238929).
    assert.equal(r.pin_executable, true);
    assert.equal(r.apply_preconditions_met, true);
    const columnsSql = `SELECT a.attname, pg_catalog.format_type(a.atttypid, a.atttypmod) AS type, a.attacl::text AS acl FROM pg_catalog.pg_attribute a
      WHERE a.attrelid = '${TABLE}'::regclass AND NOT a.attisdropped AND a.attnum > 0 ORDER BY a.attnum`;
    const columns = (await admin.query(columnsSql)).rows;
    const fnSql = `SELECT pg_catalog.pg_get_functiondef(p.oid) AS def, p.proacl::text AS acl FROM pg_catalog.pg_proc p WHERE p.oid = $1::regprocedure`;
    const fnBefore = (await admin.query(fnSql, [FUNCTION])).rows[0];

    const applied = await apply(STAGING_PRE);
    assert.equal(applied.ok, true, JSON.stringify(applied));
    assert.equal(applied.details.receipt.before_hash, STAGING_PRE);
    assert.equal(applied.details.receipt.after_hash, PINS[KEY].intended_replacement_sha256);
    const after = await inspect();
    assert.equal(after.already_applied, true);
    assert.equal(after.live_definition_sha256, PINS[KEY].intended_replacement_sha256);
    assert.deepEqual((await admin.query(columnsSql)).rows, columns);
    const fnAfter = (await admin.query(fnSql, [FUNCTION])).rows[0];
    assert.equal(fnAfter.acl, fnBefore.acl);
    assert.equal(fnAfter.def, fnBefore.def.replace("'source', 'sql183'", "'source', 'sql185'"));
    assert.notEqual(fnAfter.def, fnBefore.def);
  } finally {
    await fx.close();
  }
});
