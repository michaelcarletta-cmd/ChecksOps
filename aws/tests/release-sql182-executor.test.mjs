/**
 * SQL 182 (aws/workflows/sql/182_claim_settlements_supplement_expected.sql) in the staging guarded executor, on the
 * release engine shared with SQL 90-181 (scripts/deployment-guard/lib/release-sql-state.mjs). The claim's expected
 * supplement total, public.claim_settlements.supplement_expected numeric(12,2) NOT NULL DEFAULT 0, as
 * supabase/migrations/20260607000000_claim_check_tracking.sql defined it. Owner 2026-12-05, "Option 1": add the column
 * SQL 181 needs (SQL 181's staging read-live run 47529251184 reported prerequisites_missing column
 * public.claim_settlements.supplement_expected). release-sql90-97-executor.test.mjs runs what every release key shares
 * (SQL 182 included); this file covers what is new:
 *
 *   - the pin: staging-authorized (wave 74) from staging read-live run 47540396057, code-derived, selectable, packed, in step with the production pin (applied 2026-12-05 from production's own pre-state, retired); no predecessor,
 *     supersedes nothing; nothing names it; SQL 181 requires its column (a prerequisite, not a predecessor) and is
 *     otherwise untouched;
 *   - the spec's added column (numeric(12,2), NOT NULL, default 0, no column grant) and its reported count of roles
 *     reading the table through column grants only; another column shape or an unowned table refuses; the table's
 *     other columns are in the unrelated snapshot; the absent and intended states derived;
 *   - the file: the prerequisite block, one ADD COLUMN IF NOT EXISTS and the shape check; no grant, policy, trigger,
 *     function, comment or row change;
 *   - on PostgreSQL 16: the absent state read back as derived (count 0); a pending pin and drift cannot apply; one
 *     apply through the executor reaches the intended fingerprint, then is refused as in place; existing rows read 0;
 *     SQL 181's prerequisite on the column is then met.
 * The behavior is aws/tests/sql182-claim-settlements-supplement-expected-pg.test.mjs.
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
  AUTHORIZED_SQL182_CLAIM_SETTLEMENTS_SUPPLEMENT_EXPECTED,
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
import { CLAIM_A, pgSkipReason, releaseFixture } from './helpers/release-sql-pg.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '../..');
const NOW = '2026-12-05T12:00:00.000Z';
const KEY = 'sql182';
const TABLE = 'public.claim_settlements';
const COLUMN = `${TABLE}.supplement_expected`;
const COUNT = 'claim_settlements_column_only_select_roles';
const sha = (text) => createHash('sha256').update(text).digest('hex');
const TEXT = fs.readFileSync(path.join(ROOT, PINS[KEY].filename), 'utf8');
/** The column absent: the pre-state both databases are expected to have. */
const ABSENT = releaseStateHash(KEY, {});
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
    expiry: '2026-12-05T13:00:00.000Z',
    function_name: 'checksops-staging-guarded-sql-executor',
    build_timestamp: NOW,
    ...rest,
  };
  event.preflight_live_fingerprint = authorizationFingerprint(event);
  return event;
}
const inspectEvent = (key = KEY) => releaseEvent({ key, action: 'inspect', expected_live_definition_sha256: READ_LIVE_EXPECTED_SENTINEL });

function handlerFor(connect, { pins = {} } = {}) {
  process.env.SQL_EXECUTOR_CONSUMED_PATH = path.join(os.tmpdir(), `sql182-exec-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.json`);
  process.env.EXECUTOR_IDENTITY = 'checksops-staging-guarded-sql-executor';
  return createHandler({ connect, now: () => Date.parse(NOW), releaseSqlFiles: FILES, releaseSqlPins: { ...PINS, ...pins } });
}

test('pin: SQL 182 staging-authorized from its read-live, code-derived, selectable, packed, in step with the applied and retired production pin; no predecessor, supersedes nothing; nothing names it; SQL 181 requires its column', () => {
  const pin = PINS[KEY];
  const spec = RELEASE_SQL_SPECS[KEY];
  const packed = Object.fromEntries(EXECUTOR_PACK_MEMBERS);
  const workflow = fs.readFileSync(path.join(ROOT, '.github/workflows/guarded-staging-sql-executor.yml'), 'utf8');
  assert.equal(AUTHORIZED_SQL182_CLAIM_SETTLEMENTS_SUPPLEMENT_EXPECTED, pin);
  assert.equal(pin.filename, 'aws/workflows/sql/182_claim_settlements_supplement_expected.sql');
  assert.equal(pin.migration_id, '182_claim_settlements_supplement_expected');
  assert.equal(spec.choice, 'sql182-claim-settlements-supplement-expected');
  assert.doesNotMatch(spec.choice, /production/);
  assert.equal(sha(TEXT), pin.source_sha256);
  // Staging apply authorized (owner approved 2026-12-05) from staging read-live run 47540396057: already_applied false,
  // precondition_failures [], predecessors {}. It read the derived pre-state (the column absent).
  assertStagingPinState(assert, KEY, pin);
  assert.equal(pin.execute, true);
  assert.equal(pin.authorization, 'Owner approved 2026-12-05: staging apply (wave 74) from staging read-live run 47540396057');
  assert.equal(pin.expected_live_definition_sha256, ABSENT);
  assert.equal(pin.expected_live_definition_sha256, 'd898ee1d7312938851a899e0b874ad99ff477727cff4321cf45eb5a49172a593');
  assert.match(fs.readFileSync(path.join(ROOT, 'ops/production-sql-182-apply.md'), 'utf8'), /read-live \(2026-12-05\)\.\*\* Run 47540396057/);
  assert.equal(releaseIntendedHash(KEY, TEXT), pin.intended_replacement_sha256);
  assert.notEqual(ABSENT, pin.intended_replacement_sha256);
  assert.ok(RELEASE_STAGING_SQL_KEYS.includes(KEY));
  // The runbook names the absent and intended states (derived here), the intended fingerprint and the source.
  const runbook = fs.readFileSync(path.join(ROOT, 'ops/production-sql-182-apply.md'), 'utf8');
  for (const value of [ABSENT, pin.intended_replacement_sha256, pin.source_sha256, '47529251184']) assert.ok(runbook.includes(value), value);
  assert.ok(runbook.includes(`\`\`\`\n${releaseStateText(KEY, releaseIntendedState(KEY, TEXT))}\n\`\`\``));
  assert.ok(runbook.includes(`\`\`\`\n${releaseStateText(KEY, {})}\n\`\`\``));
  assert.match(runbook, /SQL 182 before SQL 181, in each environment/);
  // SQL 181's runbook says SQL 182 comes first.
  assert.match(fs.readFileSync(path.join(ROOT, 'ops/production-sql-181-apply.md'), 'utf8'), /\*\*SQL 182 first \(2026-12-05\)\.\*\*/);
  assert.ok(AUTHORIZED_STAGING_SQL.includes(pin));
  assert.equal(resolveAuthorizedMigration({ filename: pin.filename }), pin);
  assert.equal(MIGRATIONS[spec.choice], pin);
  assert.equal(packed[pin.filename], `sql/${path.basename(pin.filename)}`);
  assert.match(workflow, new RegExp(`- ${spec.choice}\\n`));
  assert.match(workflow, /node --test aws\/tests\/release-sql182-executor\.test\.mjs/);
  assert.deepEqual([...pin.function_identities], []);
  assert.deepEqual(spec.functions, []);
  assert.deepEqual(spec.predecessors, []);
  for (const absent of ['supersedes', 'runs_before', 'refuse_after', 'production_only', 'production_noop', 'extra_preconditions']) assert.equal(spec[absent], undefined, absent);
  // Nothing supersedes, refuses after or depends on SQL 182; SQL 181 requires the column as a prerequisite only.
  assert.deepEqual(RELEASE_SQL_KEYS.filter((key) => (RELEASE_SQL_SPECS[key].supersedes || []).includes(KEY)
    || (RELEASE_SQL_SPECS[key].refuse_after || []).some((m) => m.key === KEY)
    || (RELEASE_SQL_SPECS[key].predecessors || []).includes(KEY)), []);
  assert.deepEqual(RELEASE_SQL_KEYS.filter((key) => key !== KEY && JSON.stringify(RELEASE_SQL_SPECS[key]).includes('supplement_expected')), ['sql181']);
  assert.ok(RELEASE_SQL_SPECS.sql181.prerequisites.includes(`column ${COLUMN}`));
  // No other release migration fingerprints a column of claim_settlements.
  for (const key of RELEASE_SQL_KEYS.filter((k) => k !== KEY)) {
    const s = RELEASE_SQL_SPECS[key];
    assert.equal([...(s.added_columns || []), ...(s.altered_columns || []), ...(s.column_acl || [])].some((c) => c.table === TABLE), false, key);
    assert.equal((s.tables || []).some((t) => t.name === TABLE), false, key);
  }
  // Under aws/ only SQL 181 (which reads it) names the column; the Supabase migration that first defined it is the source.
  const sqlFiles = execFileSync('git', ['-C', ROOT, 'ls-files', 'aws/**/*.sql', 'supabase/migrations/*.sql'], { encoding: 'utf8' }).split('\n').filter(Boolean);
  assert.deepEqual(sqlFiles.filter((f) => f !== PINS[KEY].filename && /\bsupplement_expected\b/.test(fs.readFileSync(path.join(ROOT, f), 'utf8'))),
    ['aws/workflows/sql/181_push_outstanding_reminders.sql', 'aws/workflows/sql/191_push_outstanding_from_deposit.sql',
      'supabase/migrations/20260607000000_claim_check_tracking.sql']);
  assert.match(fs.readFileSync(path.join(ROOT, 'supabase/migrations/20260607000000_claim_check_tracking.sql'), 'utf8'),
    /ADD COLUMN IF NOT EXISTS supplement_expected DECIMAL\(12,2\) NOT NULL DEFAULT 0;/);
  const prod = productionPin();
  assert.equal(prod.migration, KEY);
  assert.equal(prod.intended_replacement_sha256, pin.intended_replacement_sha256);
  assert.equal(prod.intended_post_state.fingerprint, pin.intended_replacement_sha256);
  assert.equal(prod.staging_pin_commit, pin.commit);
  assert.equal(prod.source_sha256, pin.source_sha256);
  assert.deepEqual(prod.function_identities, []);
  assert.deepEqual(prod.predecessors, []);
  assert.equal(prod.authorization_phrase, 'ADD_SUPPLEMENT_EXPECTED');
  // Production pin execute-authorized (owner-approved pin change of 2026-12-05) on the staging apply from the same pre-state. Its
  // pre-state is production's own (read-only inspect SSM 365184d6): the column absent, equal to the staging pin's.
  // Then applied 2026-12-05 ("Run the SQL 182 production apply, ADD_SUPPLEMENT_EXPECTED") and retired.
  assert.equal(prod.execute, false);
  assert.match(prod.authorization, /^Applied to production on 2026-12-05; execute is false again/);
  assert.equal(prod.applied.result, 'applied');
  assert.equal(prod.expected_live_definition_sha256, prod.production_inspect.live_definition_sha256);
  assert.equal(prod.expected_live_definition_sha256, ABSENT);
  assert.equal(prod.expected_live_definition_sha256, pin.expected_live_definition_sha256);
  assert.notEqual(prod.expected_live_definition_sha256, pin.intended_replacement_sha256);
  assert.equal(prod.production_inspect.status, 'recorded');
  assert.equal(prod.staging_acceptance.ok, true);
  assert.equal(prod.staging_acceptance.reference, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/47545906639');
  assert.ok(prod.production_inspect.note.includes(ABSENT));
  assert.ok(prod.order_note.includes(ABSENT));
  assert.ok(prod.order_note.includes('47529251184'));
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

test('reviewed file and spec: the prerequisite block, one numeric(12,2) NOT NULL DEFAULT 0 column and its shape check; another shape or another owner refuses', () => {
  assert.equal(releaseSqlExecutableText(KEY, TEXT), TEXT);
  assert.deepEqual(releaseFunctionDefinitions(TEXT), {});
  const code = TEXT.replace(/--[^\n]*/g, '');
  const statements = code.replace(/\$([A-Za-z0-9_]*)\$[\s\S]*?\$\1\$/g, '$$body$$').replace(/'(?:[^']|'')*'/g, "'s'")
    .split(';').map((s) => s.trim()).filter(Boolean);
  assert.deepEqual(statements.map((s) => s.replace(/\s+/g, ' ')), [
    'DO $body$',
    'ALTER TABLE public.claim_settlements ADD COLUMN IF NOT EXISTS supplement_expected numeric(12,2) NOT NULL DEFAULT 0',
    'DO $body$',
  ]);
  assert.match(code, /RAISE EXCEPTION 'sql182_prerequisite_missing: /);
  assert.match(code, /RAISE EXCEPTION 'sql182_unexpected_column: /);
  assert.match(code, /RAISE EXCEPTION 'sql182_column_level_select: /);
  assert.match(code, /ERRCODE = '55000'/);
  for (const forbidden of [/\bGRANT\b/i, /\bREVOKE\b/i, /ROW LEVEL SECURITY/i, /\bPOLICY\b/i, /\bDROP\b/i, /\bTRUNCATE\b/i, /\bDELETE\b/, /\bUPDATE\b/, /\bINSERT\b/, /\bTRIGGER\b/, /\bFUNCTION\b/i, /\bCOMMENT\b/i, /\bCONSTRAINT\b/i]) {
    assert.doesNotMatch(code, forbidden, String(forbidden));
  }
  assert.match(TEXT, /NOT APPLIED\./);
  assert.match(TEXT, /2026-12-05/);
  const spec = RELEASE_SQL_SPECS[KEY];
  assert.deepEqual(spec.added_columns, [{ table: TABLE, column: 'supplement_expected', type: 'numeric(12,2)', notnull: true, default: '0', acl: [] }]);
  assert.deepEqual(spec.altered_relations, [TABLE]);
  assert.deepEqual(spec.prerequisites, [TABLE, `column ${TABLE}.claim_id`]);
  assert.deepEqual(Object.keys(spec.counts), [COUNT]);
  assert.deepEqual(spec.counts[COUNT].requires, [TABLE]);
  assert.match(spec.counts[COUNT].sql, /^SELECT count\(\*\)::int AS n FROM pg_catalog\.pg_roles r WHERE /);
  for (const absent of ['column_acl', 'altered_columns', 'render', 'definer_writes', 'tables', 'policies', 'triggers', 'indexes', 'constraints']) {
    assert.equal(spec[absent], undefined, absent);
  }
  const intended = releaseIntendedState(KEY, TEXT);
  const intendedColumn = { exists: true, type: 'numeric(12,2)', notnull: true, default: '0', acl: [] };
  assert.deepEqual(intended.columns, { [COLUMN]: intendedColumn });
  assert.equal(releaseStateText(KEY, intended), [
    'release sql182 v1',
    `column ${COLUMN}: numeric(12,2) notnull=true default=${sha('0')} acl=`,
  ].join('\n'));
  assert.equal(releaseStateText(KEY, {}), ['release sql182 v1', `column ${COLUMN}: absent`].join('\n'));
  assert.equal(releaseIntendedHash(KEY, TEXT), PINS[KEY].intended_replacement_sha256);
  // Unrelated snapshot: only the new column is skipped; every other column of the table stays in it.
  const scope = releaseUnrelatedScope(KEY);
  assert.deepEqual(scope.skip_columns, [COLUMN]);
  assert.deepEqual(scope.skip_not_null_columns, [COLUMN]);
  for (const field of ['skip_relations', 'skip_policies', 'skip_functions', 'skip_triggers', 'skip_views', 'skip_indexes', 'skip_constraints', 'acl_relations']) {
    assert.deepEqual(scope[field], [], field);
  }
  // Pre-conditions: the absent column or the intended one passes; another shape refuses; the table must be the login's.
  const live = (over = {}) => ({ ...intendedColumn, ...over });
  const absentColumn = { [COLUMN]: { exists: false } };
  const base = { prerequisites_missing: [], predecessors_applied: true, successors_applied: [], dropped_function_callers: [], altered: { [TABLE]: { exists: true, owner_is_login: true } } };
  const pre = (over = {}) => releaseSharedPreconditionFailures(KEY, { ...base, ...over }, TEXT);
  assert.deepEqual(pre({ columns: absentColumn }), []);
  assert.deepEqual(pre({ columns: { [COLUMN]: live() } }), []);
  for (const other of [{ type: 'numeric' }, { notnull: false }, { default: null }, { default: '1' }, { acl: ['checksops UPDATE'] }]) {
    assert.deepEqual(pre({ columns: { [COLUMN]: live(other) } }), ['added_columns_absent_or_intended'], JSON.stringify(other));
  }
  assert.deepEqual(pre({ columns: absentColumn, altered: { [TABLE]: { exists: true, owner_is_login: false } } }), ['altered_relations_owned_by_login']);
  assert.ok(pre({ columns: absentColumn, prerequisites_missing: [TABLE], altered: { [TABLE]: { exists: false } } }).includes('prerequisites_present'));
  const full = { columns: { [COLUMN]: live() } };
  assert.equal(releaseStateHash(KEY, full), PINS[KEY].intended_replacement_sha256);
  for (const other of [{ columns: {} }, { columns: { [COLUMN]: live({ type: 'numeric' }) } }, { columns: { [COLUMN]: live({ default: '0.00' }) } }]) {
    assert.notEqual(releaseStateHash(KEY, other), PINS[KEY].intended_replacement_sha256, JSON.stringify(other));
  }
  // Post-conditions: the intended fingerprint, the table still the login's.
  const pin = PINS[KEY];
  const owned = { altered: { [TABLE]: { exists: true, owner_is_login: true } }, ...full };
  assert.deepEqual(releaseSharedPostconditionFailures(KEY, owned, { ...owned, live_definition_sha256: pin.intended_replacement_sha256 }, pin), []);
  assert.deepEqual(releaseSharedPostconditionFailures(KEY, owned, { ...owned, live_definition_sha256: 'f'.repeat(64) }, pin), ['intended_state']);
});

/** claim_settlements as the restored databases have it: no supplement_expected, RLS on, table-level SELECT. */
const CLAIM_SETTLEMENTS = `
CREATE TABLE public.claim_settlements (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), claim_id uuid NOT NULL, created_at timestamptz DEFAULT now(),
  replacement_cost_value numeric(12,2) NOT NULL DEFAULT 0, non_recoverable_depreciation numeric(12,2) NOT NULL DEFAULT 0);
ALTER TABLE public.claim_settlements ENABLE ROW LEVEL SECURITY;
GRANT SELECT ON TABLE public.claim_settlements TO checksops, authenticated;
INSERT INTO public.claim_settlements (claim_id, replacement_cost_value, non_recoverable_depreciation) VALUES ('${CLAIM_A}', 25000, 1200.50);`;

async function withPg(t, prefix, port, fn) {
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
  const fx = await releaseFixture(pg, prefix, port, { extra: [CLAIM_SETTLEMENTS] });
  try {
    await fn(fx);
  } finally {
    await fx.close();
  }
}

test('PostgreSQL 16: SQL 182 through the executor: the absent state as derived, pending and drift refused, one apply on the intended fingerprint, then refused as in place; rows read 0; SQL 181 then finds its column', { timeout: 600000 }, async (t) => withPg(t, 'pg-sql182-exec-', 59282, async ({ admin, connectAs }) => {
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
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(seen[0], 'BEGIN READ ONLY');
    assert.ok(seen.every((text) => READ_ONLY_STATEMENT_RE.test(text)), JSON.stringify(seen.filter((text) => !READ_ONLY_STATEMENT_RE.test(text))));
    return result.details.receipt;
  };
  const apply = async (live, key = KEY) => {
    const pin = Object.freeze({ ...PINS[key], expected_live_definition_sha256: live, execute: true, authorization: 'Owner approved test fixture' });
    return handlerFor(connect, { pins: { [key]: pin } })(releaseEvent({ key, pin }));
  };
  const columns = async () => (await admin.query(`SELECT a.attname AS name, pg_catalog.format_type(a.atttypid, a.atttypmod) AS type, a.attnotnull AS notnull, a.atthasdef AS hasdef
    FROM pg_catalog.pg_attribute a WHERE a.attrelid = $1::regclass AND a.attnum > 0 AND NOT a.attisdropped ORDER BY a.attnum`, [TABLE])).rows;

  // The absent state, read back as derived (the value the runbook and both pins expect); no role reads by column grants.
  const r = await inspect();
  assert.deepEqual(r.precondition_failures, [], JSON.stringify(r.release_sql_inspect));
  assert.deepEqual(r.release_sql_inspect.prerequisites_missing, []);
  assert.deepEqual(r.release_sql_inspect.predecessors, {});
  assert.equal(r.already_applied, false);
  assert.equal(r.live_definition_sha256, ABSENT);
  assert.equal(r.release_sql_inspect.counts?.[COUNT], 0, JSON.stringify(r.release_sql_inspect.counts));
  const beforeColumns = await columns();
  assert.equal(beforeColumns.some((c) => c.name === 'supplement_expected'), false);
  // SQL 181 names the column as a missing prerequisite while it is absent.
  const sql181Before = await inspect('sql181');
  assert.ok(sql181Before.release_sql_inspect.prerequisites_missing.includes(`column ${COLUMN}`));
  // The committed staging pin is authorized on exactly this pre-state (wave 74, read-live run 47540396057).
  assert.equal(r.pin_executable, true);
  assert.equal(r.apply_preconditions_met, true);
  // A pending pin cannot apply: a pending copy of the committed pin (the committed pin is staging-authorized, wave 74).
  const pendingCopy = pendingPin({ ...PINS[KEY], expected_live_definition_sha256: r.live_definition_sha256 });
  const pending = await handlerFor(connect, { pins: { [KEY]: pendingCopy } })(releaseEvent({ pin: pendingCopy, expected_live_definition_sha256: r.live_definition_sha256 }));
  assert.equal(pending.ok, false);
  // Drift between the recorded pre-state and the apply refuses.
  await admin.query(`ALTER TABLE ${TABLE} ADD COLUMN supplement_expected numeric`);
  assert.equal((await apply(r.live_definition_sha256)).code, CODES.DEPLOYMENT_COLLISION);
  await admin.query(`ALTER TABLE ${TABLE} DROP COLUMN supplement_expected`);

  const applied = await apply(r.live_definition_sha256);
  assert.equal(applied.ok, true, JSON.stringify(applied));
  assert.equal(applied.details.receipt.before_hash, ABSENT);
  assert.equal(applied.details.receipt.after_hash, PINS[KEY].intended_replacement_sha256);
  const after = await inspect();
  assert.equal(after.already_applied, true);
  assert.equal(after.live_definition_sha256, PINS[KEY].intended_replacement_sha256);
  assert.deepEqual(after.precondition_failures, []);
  // Exactly one numeric(12,2) NOT NULL column with a default was added; everything else is unchanged; rows read 0.
  const nowColumns = await columns();
  assert.deepEqual(nowColumns.filter((c) => c.name !== 'supplement_expected'), beforeColumns);
  assert.deepEqual(nowColumns.filter((c) => c.name === 'supplement_expected'), [{ name: 'supplement_expected', type: 'numeric(12,2)', notnull: true, hasdef: true }]);
  assert.deepEqual((await admin.query(`SELECT supplement_expected FROM ${TABLE}`)).rows, [{ supplement_expected: '0.00' }]);
  assert.equal((await apply(r.live_definition_sha256)).code, CODES.UNRELATED_MUTATION);
  // SQL 181's column prerequisite is now met.
  const sql181After = await inspect('sql181');
  assert.equal(sql181After.release_sql_inspect.prerequisites_missing.includes(`column ${COLUMN}`), false);
}));
