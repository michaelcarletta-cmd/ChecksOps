/**
 * SQL 183 (aws/workflows/sql/183_loss_draft_inspection_progress.sql) in the staging guarded executor, on the release
 * engine shared with SQL 90-182 (scripts/deployment-guard/lib/release-sql-state.mjs). Owner 2026-12-06, Monitored
 * Claims: "Inspection set (date), % work complete", "The tenant well enter the % complete" and "It should go back to the
 * same agent who handled the original request." release-sql90-97-executor.test.mjs runs what every release key shares
 * (SQL 183 included); this file covers what is new:
 *
 *   - the pin: staging-authorized (wave 75) from staging read-live run 47701295399, code-derived, selectable, packed, in step with the production pin (retired, never applied to production; SQL 185 applied there instead); the pinned commit
 *     authored the bytes; no predecessor, supersedes nothing; nothing names it;
 *   - the spec: four nullable columns on loss_draft_tracking with column UPDATE for authenticated and checksops, the
 *     CHECK, one SECURITY DEFINER function (EXECUTE checksops and the owner), the five relations it must reach past RLS
 *     and the reported count of roles without SQL 50's grant shape; pre- and post-conditions; the unrelated snapshot;
 *     the absent and intended states derived;
 *   - on PostgreSQL 16: the absent state read back as derived (count 0); refused while a relation it reaches is under
 *     FORCE ROW LEVEL SECURITY or a column has another shape; a pending pin and drift cannot apply; one apply through
 *     the executor reaches the intended fingerprint, then is refused as in place; existing rows read NULL.
 * The behavior is aws/tests/sql183-loss-draft-inspection-progress-pg.test.mjs.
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
  AUTHORIZED_SQL183_LOSS_DRAFT_INSPECTION_PROGRESS,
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
import { LOSS_DRAFT_SCHEMA } from './helpers/sql134-loss-draft-schema.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '../..');
const NOW = '2026-12-06T12:00:00.000Z';
const KEY = 'sql183';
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
const COUNT = 'loss_draft_tracking_unexpected_grant_roles';
const sha = (text) => createHash('sha256').update(text).digest('hex');
const TEXT = fs.readFileSync(path.join(ROOT, PINS[KEY].filename), 'utf8');
const SQL84 = fs.readFileSync(path.join(ROOT, 'aws/workflows/sql/84_mortgage_return_to_queue.sql'), 'utf8');
const SQL90 = fs.readFileSync(path.join(ROOT, 'aws/workflows/sql/90_users_only_tenant_roles.sql'), 'utf8');
/** The function, the four columns and the CHECK absent: the pre-state both databases are expected to have. */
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
    expiry: '2026-12-06T13:00:00.000Z',
    function_name: 'checksops-staging-guarded-sql-executor',
    build_timestamp: NOW,
    ...rest,
  };
  event.preflight_live_fingerprint = authorizationFingerprint(event);
  return event;
}
const inspectEvent = () => releaseEvent({ action: 'inspect', expected_live_definition_sha256: READ_LIVE_EXPECTED_SENTINEL });

function handlerFor(connect, { pins = {} } = {}) {
  process.env.SQL_EXECUTOR_CONSUMED_PATH = path.join(os.tmpdir(), `sql183-exec-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.json`);
  process.env.EXECUTOR_IDENTITY = 'checksops-staging-guarded-sql-executor';
  return createHandler({ connect, now: () => Date.parse(NOW), releaseSqlFiles: FILES, releaseSqlPins: { ...PINS, ...pins } });
}

test('pin: SQL 183 staging-authorized from its read-live, code-derived, selectable, packed, in step with the retired, unapplied production pin; no predecessor, supersedes nothing; nothing names it', () => {
  const pin = PINS[KEY];
  const spec = RELEASE_SQL_SPECS[KEY];
  const packed = Object.fromEntries(EXECUTOR_PACK_MEMBERS);
  const workflow = fs.readFileSync(path.join(ROOT, '.github/workflows/guarded-staging-sql-executor.yml'), 'utf8');
  assert.equal(AUTHORIZED_SQL183_LOSS_DRAFT_INSPECTION_PROGRESS, pin);
  assert.equal(pin.filename, 'aws/workflows/sql/183_loss_draft_inspection_progress.sql');
  assert.equal(pin.migration_id, '183_loss_draft_inspection_progress');
  assert.equal(spec.choice, 'sql183-loss-draft-inspection-progress');
  assert.doesNotMatch(spec.choice, /production/);
  assert.equal(sha(TEXT), pin.source_sha256);
  // Staging apply authorized (owner approved 2026-12-06) from staging read-live run 47701295399: already_applied false,
  // precondition_failures [], predecessors {}. It read the derived pre-state (every object absent).
  assertStagingPinState(assert, KEY, pin);
  assert.equal(pin.execute, true);
  assert.equal(pin.authorization, 'Owner approved 2026-12-06: staging apply (wave 75) from staging read-live run 47701295399');
  assert.equal(pin.expected_live_definition_sha256, ABSENT);
  assert.equal(pin.expected_live_definition_sha256, '63cb6547e6d4b4bca155e9031c5c9bfcf8f1dc45d5e5ac492638ed46fbef93db');
  assert.match(fs.readFileSync(path.join(ROOT, 'ops/production-sql-183-apply.md'), 'utf8'), /read-live \(2026-12-06\)\.\*\* Run 47701295399/);
  assert.equal(releaseIntendedHash(KEY, TEXT), pin.intended_replacement_sha256);
  assert.notEqual(ABSENT, pin.intended_replacement_sha256);
  assert.ok(RELEASE_STAGING_SQL_KEYS.includes(KEY));
  // The runbook names the absent and intended states (derived here), the intended fingerprint and the source.
  const runbook = fs.readFileSync(path.join(ROOT, 'ops/production-sql-183-apply.md'), 'utf8');
  for (const value of [ABSENT, pin.intended_replacement_sha256, pin.source_sha256, 'ADD_LOSS_DRAFT_INSPECTION_PROGRESS']) assert.ok(runbook.includes(value), value);
  assert.ok(runbook.includes(`\`\`\`\n${releaseStateText(KEY, releaseIntendedState(KEY, TEXT))}\n\`\`\``));
  assert.ok(runbook.includes(`\`\`\`\n${releaseStateText(KEY, {})}\n\`\`\``));
  assert.ok(AUTHORIZED_STAGING_SQL.includes(pin));
  assert.equal(resolveAuthorizedMigration({ filename: pin.filename }), pin);
  assert.equal(MIGRATIONS[spec.choice], pin);
  assert.equal(packed[pin.filename], `sql/${path.basename(pin.filename)}`);
  assert.match(workflow, new RegExp(`- ${spec.choice}\\n`));
  assert.match(workflow, /node --test aws\/tests\/release-sql183-executor\.test\.mjs/);
  assert.deepEqual([...pin.function_identities], [FUNCTION]);
  assert.deepEqual(spec.functions.map((f) => f.identity), [FUNCTION]);
  assert.deepEqual(spec.predecessors, []);
  for (const absent of ['supersedes', 'runs_before', 'refuse_after', 'production_only', 'production_noop', 'extra_preconditions']) assert.equal(spec[absent], undefined, absent);
  // Nothing supersedes, refuses after, depends on or names SQL 183's objects.
  assert.deepEqual(RELEASE_SQL_KEYS.filter((key) => (RELEASE_SQL_SPECS[key].supersedes || []).includes(KEY)
    || (RELEASE_SQL_SPECS[key].refuse_after || []).some((m) => m.key === KEY)
    || (RELEASE_SQL_SPECS[key].predecessors || []).includes(KEY)), []);
  // Only SQL 185 names them: SQL 183's change for production's loss_draft_tracking grants (owner 2026-12-07, "Option
  // 1"), the same objects, no predecessor, supersedes nothing.
  for (const name of ['inspection_date', 'work_complete_', 'aws_loss_draft_return_to_mortgage_agent', CONSTRAINT]) {
    assert.deepEqual(RELEASE_SQL_KEYS.filter((key) => key !== KEY && JSON.stringify(RELEASE_SQL_SPECS[key]).includes(name)), ['sql185'], name);
  }
  // Under aws/ and supabase/migrations only SQL 183 and SQL 185 name the function and the new columns: SQL 185 is SQL
  // 183's change for production's loss_draft_tracking grants (owner 2026-12-07, "Option 1"), the same objects.
  const sqlFiles = execFileSync('git', ['-C', ROOT, 'ls-files', 'aws/**/*.sql', 'supabase/migrations/*.sql'], { encoding: 'utf8' }).split('\n').filter(Boolean);
  assert.deepEqual(sqlFiles.filter((f) => f !== pin.filename
    && /\b(aws_loss_draft_return_to_mortgage_agent|work_complete_pct|work_complete_updated_at|work_complete_updated_by)\b/.test(fs.readFileSync(path.join(ROOT, f), 'utf8'))),
  ['aws/workflows/sql/185_loss_draft_inspection_progress_grants.sql']);
  const prod = productionPin();
  assert.equal(prod.migration, KEY);
  assert.equal(prod.intended_replacement_sha256, pin.intended_replacement_sha256);
  assert.equal(prod.intended_post_state.fingerprint, pin.intended_replacement_sha256);
  assert.equal(prod.staging_pin_commit, pin.commit);
  assert.equal(prod.source_sha256, pin.source_sha256);
  assert.deepEqual(prod.function_identities, [FUNCTION]);
  assert.deepEqual(prod.predecessors, []);
  assert.equal(prod.authorization_phrase, 'ADD_LOSS_DRAFT_INSPECTION_PROGRESS');
  assert.equal(prod.execute, false);
  assert.equal(prod.authorization, 'pending');
  assert.equal(prod.expected_live_definition_sha256, null);
  // Retired, never applied to production (read-only production inspect SSM 2c498ddb recorded; SQL 185 applied instead).
  assert.equal(prod.production_inspect.status, 'recorded');
  assert.equal(prod.production_inspect.live_definition_sha256, ABSENT);
  assert.equal(prod.staging_acceptance.ok, false);
  assert.ok(prod.production_inspect.note.includes(ABSENT));
  assert.ok(prod.order_note.includes(ABSENT));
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
  for (const token of ['sql183_prerequisite_missing', 'sql183_definer_cannot_reach', 'sql183_unexpected_grants', 'sql183_unexpected_column', 'sql183_unexpected_constraint']) {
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
  assert.match(spec.counts[COUNT].sql, /^SELECT count\(\*\)::int AS n FROM pg_catalog\.pg_roles r WHERE /);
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
    'release sql183 v1',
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
  assert.deepEqual(pre({ functions: { [FUNCTION]: { ...fn, owner_is_login: true, acl: ['sql183_other EXECUTE', 'owner EXECUTE'] } } }), ['function_acl_replaceable']);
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

/** What SQL 183 reads on top of the release fixture and SQL 134's loss draft schema, as the merged pg test builds it. */
const EXTRA = `
ALTER TABLE public.mortgage_handling_requests ADD COLUMN endorsement_order integer;
${slice(SQL84, 'CREATE TABLE IF NOT EXISTS public.mortgage_ops_request_audit (', ');')}
ALTER TABLE public.mortgage_ops_request_audit ENABLE ROW LEVEL SECURITY;
GRANT SELECT ON TABLE public.mortgage_ops_request_audit TO checksops, authenticated;
${slice(SQL90, 'CREATE OR REPLACE FUNCTION public.aws_is_tenant_member(_tenant_id uuid)', '$$;')}
INSERT INTO public.loss_draft_tracking (id, claim_id, check_intake_item_id, monitoring_type, escrow_status)
  VALUES ('e1830000-0000-4000-8000-0000000000aa', '${CLAIM_A}', '${CHECK_A}', 'monitored', 'pending_send');
`;

test('PostgreSQL 16: SQL 183 through the executor: the absent state as derived, FORCE RLS and another column shape refused, pending and drift refused, one apply on the intended fingerprint, then refused as in place; rows read NULL', { timeout: 600000 }, async (t) => {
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
  const fx = await releaseFixture(pg, 'pg-sql183-exec-', 61831, { extra: [...sql98To100Schema(), LOSS_DRAFT_SCHEMA, EXTRA] });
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
    const present = async () => (await admin.query(`SELECT pg_catalog.to_regprocedure($1) IS NOT NULL AS fn,
        (SELECT count(*)::int FROM pg_catalog.pg_attribute WHERE attrelid = $2::regclass AND attname = ANY($3::text[]) AND NOT attisdropped) AS columns,
        (SELECT count(*)::int FROM pg_catalog.pg_constraint WHERE conrelid = $2::regclass AND conname = $4) AS checks`,
    [FUNCTION, TABLE, NEW_COLUMNS.map(([name]) => name), CONSTRAINT])).rows[0];
    const NOTHING = { fn: false, columns: 0, checks: 0 };
    const allOk = RELATIONS.map((table) => ({ name: table.replace(/^public\./, ''), ok: true }));

    // The absent state, read back as derived (the value the runbook and both pins expect); the grant shape as SQL 50 leaves it.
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
    // A table-level UPDATE for checksops (not SQL 50's shape): reported by the count; the apply refuses on the file's own check.
    await admin.query(`GRANT UPDATE ON TABLE ${TABLE} TO checksops`);
    assert.equal((await inspect()).release_sql_inspect.counts?.[COUNT], 1);
    assert.equal((await apply(ABSENT)).ok, false);
    assert.deepEqual(await present(), NOTHING);
    await admin.query(`REVOKE UPDATE ON TABLE ${TABLE} FROM checksops; GRANT UPDATE (monitoring_type) ON TABLE ${TABLE} TO checksops`);
    assert.equal((await inspect()).release_sql_inspect.counts?.[COUNT], 0);

    // The committed staging pin is authorized on exactly this pre-state (wave 75, read-live run 47701295399).
    const committed = await inspect();
    assert.equal(committed.pin_executable, true);
    assert.equal(committed.apply_preconditions_met, true);
    // A pending pin cannot apply: a pending copy of the committed pin (the committed pin is staging-authorized, wave 75).
    const pendingCopy = pendingPin({ ...PINS[KEY], expected_live_definition_sha256: ABSENT });
    assert.equal((await handlerFor(connect, { pins: { [KEY]: pendingCopy } })(releaseEvent({ pin: pendingCopy, expected_live_definition_sha256: ABSENT }))).ok, false);
    // A column of another shape: another pre-state, refused by the pre-condition; drift refuses the recorded one.
    await admin.query(`ALTER TABLE ${TABLE} ADD COLUMN work_complete_pct integer`);
    const shaped = await inspect();
    assert.notEqual(shaped.live_definition_sha256, ABSENT);
    assert.ok(shaped.precondition_failures.includes('added_columns_absent_or_intended'), JSON.stringify(shaped.precondition_failures));
    assert.equal((await apply(ABSENT)).code, CODES.DEPLOYMENT_COLLISION);
    await admin.query(`ALTER TABLE ${TABLE} DROP COLUMN work_complete_pct`);
    assert.equal((await inspect()).live_definition_sha256, ABSENT);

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
    // Existing rows keep their values and read NULL in the new columns.
    assert.deepEqual((await admin.query(`SELECT id, monitoring_type, escrow_status FROM ${TABLE} ORDER BY id`)).rows, beforeRows);
    assert.deepEqual((await admin.query(`SELECT DISTINCT inspection_date, work_complete_pct, work_complete_updated_at, work_complete_updated_by FROM ${TABLE}`)).rows,
      [{ inspection_date: null, work_complete_pct: null, work_complete_updated_at: null, work_complete_updated_by: null }]);
    assert.equal((await apply(ABSENT)).code, CODES.UNRELATED_MUTATION);
  } finally {
    await fx.close();
  }
});
