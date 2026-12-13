/**
 * SQL 191 (aws/workflows/sql/191_push_outstanding_from_deposit.sql) in the staging guarded executor, on the release
 * engine shared with SQL 90-190 (scripts/deployment-guard/lib/release-sql-state.mjs). The outstanding-funds reminder
 * counts its 30 days from the deposit. Owner 2026-12-13: "For the outstanding checks notifications for that 30 days of an
 * outstanding check should not begin until after a check is deposited. that is when the 30 days starts, not the date of
 * issuance". release-sql90-97-executor.test.mjs runs what every release key shares (SQL 191 included); this file covers
 * what is new:
 *
 *   - the pin: staging-authorized (wave 83) from staging read-live run 49130866005, code-derived, selectable, packed, in step with the applied and retired production pin; predecessor SQL 181,
 *     supersedes SQL 181 (its aws_push_outstanding_scan replaced in place), with superseded_intended_sha256.sql181 derived
 *     from the two files; SQL 181's own values unchanged;
 *   - the file and spec: one function with SQL 181's signature, result, attributes and ACL (owner EXECUTE only), a new
 *     body; no other object; the expected pre-state derived from SQL 181's bytes;
 *   - on PostgreSQL 16 (SQL 171, SQL 176 and SQL 180 applied as the owner, then SQL 181): without SQL 181 the
 *     prerequisites and the predecessor refuse; the pre-state read back as derived; the committed pin executable on it; a pending pin, drift and
 *     an extra EXECUTE grant on the scan cannot apply; one apply through the executor reaches the intended fingerprint,
 *     then is refused as already in place; SQL 181 still reads applied, now through SQL 191, and only while its other
 *     objects match; SQL 176 and SQL 180 still read applied; re-running SQL 181 puts back the upload clock (not intended);
 *     a re-run of SQL 191's bytes keeps the fingerprint.
 * The behavior is aws/tests/sql191-push-outstanding-from-deposit-pg.test.mjs.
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
  AUTHORIZED_SQL191_PUSH_OUTSTANDING_FROM_DEPOSIT,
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
import { SQL176_SCHEMA, applySql171 } from './helpers/sql176-push-schema.mjs';
import { SQL180_SCHEMA, applySql176 } from './helpers/sql180-push-names-schema.mjs';
import { SQL181_SCHEMA, applySql180 } from './helpers/sql181-push-outstanding-schema.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '../..');
const NOW = '2026-12-13T12:00:00.000Z';
const KEY = 'sql191';
const SCAN = 'public.aws_push_outstanding_scan(timestamp with time zone)';
const OWNER_ONLY = ['owner EXECUTE'];
const DEFINER_READS = ['public.device_push_tokens', 'public.tenant_users', 'public.tenants', 'public.claims', 'public.check_intake_items',
  'public.check_payees', 'public.shared_checks', 'public.claim_settlements', 'public.deposit_items'];
const sha = (text) => createHash('sha256').update(text).digest('hex');
const TEXT = fs.readFileSync(path.join(ROOT, PINS[KEY].filename), 'utf8');
const SQL181 = fs.readFileSync(path.join(ROOT, PINS.sql181.filename), 'utf8');
const SQL176 = fs.readFileSync(path.join(ROOT, PINS.sql176.filename), 'utf8');
const SQL180 = fs.readFileSync(path.join(ROOT, PINS.sql180.filename), 'utf8');
/** The pre-state both databases are expected to have: the scan as SQL 181 left it. */
const SQL181_STATE = releaseIntendedState('sql181', SQL181);
const PRE_STATE = Object.freeze({ functions: { [SCAN]: SQL181_STATE.functions[SCAN] } });
const PRE = releaseStateHash(KEY, PRE_STATE);
const FILES = Object.freeze(Object.fromEntries(RELEASE_SQL_KEYS.map((key) => [key, path.join(ROOT, PINS[key].filename)])));
const READ_ONLY_STATEMENT_RE = /^\s*(SELECT|WITH|SAVEPOINT|RELEASE|ROLLBACK|BEGIN READ ONLY)\b/i;
const productionPin = () => JSON.parse(fs.readFileSync(path.join(ROOT, RELEASE_SQL_SPECS[KEY].production_pin_rel), 'utf8'));

// What SQL 191 reads beyond SQL 181's fixture: the deposit time on the check and the manual deposit's cleared_at (the
// release fixture's deposit_items has id and check_id).
const SQL191_SCHEMA = `
ALTER TABLE public.check_intake_items ADD COLUMN IF NOT EXISTS deposited_at timestamptz;
ALTER TABLE public.deposit_items ADD COLUMN IF NOT EXISTS cleared_at timestamptz;`;
const DEFAULT_PRIVILEGES = 'ALTER DEFAULT PRIVILEGES FOR ROLE checksops_admin IN SCHEMA public GRANT ALL ON TABLES TO checksops, authenticated;';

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
    expiry: '2026-12-13T13:00:00.000Z',
    function_name: 'checksops-staging-guarded-sql-executor',
    build_timestamp: NOW,
    ...rest,
  };
  event.preflight_live_fingerprint = authorizationFingerprint(event);
  return event;
}
const inspectEvent = (key = KEY) => releaseEvent({ key, action: 'inspect', expected_live_definition_sha256: READ_LIVE_EXPECTED_SENTINEL });

function handlerFor(connect, { pins = {} } = {}) {
  process.env.SQL_EXECUTOR_CONSUMED_PATH = path.join(os.tmpdir(), `sql191-exec-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.json`);
  process.env.EXECUTOR_IDENTITY = 'checksops-staging-guarded-sql-executor';
  return createHandler({ connect, now: () => Date.parse(NOW), releaseSqlFiles: FILES, releaseSqlPins: { ...PINS, ...pins } });
}

test('pin: SQL 191 staging-authorized from its read-live, code-derived, selectable, packed, in step with the applied and retired production pin; predecessor SQL 181, supersedes SQL 181; the derived pre-state', () => {
  const pin = PINS[KEY];
  const spec = RELEASE_SQL_SPECS[KEY];
  const packed = Object.fromEntries(EXECUTOR_PACK_MEMBERS);
  const workflow = fs.readFileSync(path.join(ROOT, '.github/workflows/guarded-staging-sql-executor.yml'), 'utf8');
  assert.equal(AUTHORIZED_SQL191_PUSH_OUTSTANDING_FROM_DEPOSIT, pin);
  assert.equal(pin.filename, 'aws/workflows/sql/191_push_outstanding_from_deposit.sql');
  assert.equal(pin.migration_id, '191_push_outstanding_from_deposit');
  assert.equal(spec.choice, 'sql191-push-outstanding-from-deposit');
  assert.doesNotMatch(spec.choice, /production/);
  assert.equal(sha(TEXT), pin.source_sha256);
  // Staging apply authorized (owner approved 2026-12-13) from staging read-live run 49130866005: already_applied false,
  // precondition_failures []. It read the derived pre-state.
  assertStagingPinState(assert, KEY, pin);
  assert.equal(pin.execute, true);
  assert.equal(pin.authorization, 'Owner approved 2026-12-13: staging apply (wave 83) from staging read-live run 49130866005');
  assert.equal(pin.expected_live_definition_sha256, PRE);
  assert.equal(pin.expected_live_definition_sha256, '96e7c980ff255c508ba5e74c448ca392985510ec1abef0cdfaac4739b328bcc4');
  assert.equal(releaseIntendedHash(KEY, TEXT), pin.intended_replacement_sha256);
  assert.notEqual(PRE, pin.intended_replacement_sha256);
  assert.notEqual(PRE, releaseStateHash(KEY, {}), 'the pre-state is SQL 181\'s scan, not an absent one');
  assert.ok(RELEASE_STAGING_SQL_KEYS.includes(KEY));
  // SQL 181 after SQL 191: every object of its own as SQL 181 renders it, the scan as SQL 191 renders it. SQL 181's own
  // values (its intended state and its value for SQL 176) are unchanged, and SQL 191 touches nothing of SQL 176's.
  assert.deepEqual(Object.keys(pin.superseded_intended_sha256), ['sql181']);
  assert.equal(releaseSupersededIntendedHash('sql181', SQL181, KEY, TEXT), pin.superseded_intended_sha256.sql181);
  assert.notEqual(pin.superseded_intended_sha256.sql181, releaseIntendedHash('sql181', SQL181));
  assert.equal(releaseIntendedHash('sql181', SQL181), PINS.sql181.intended_replacement_sha256);
  const sql176Fns = Object.keys(releaseIntendedState('sql176', SQL176).functions);
  const sql180Fns = Object.keys(releaseIntendedState('sql180', SQL180).functions);
  assert.ok(!sql176Fns.includes(SCAN) && !sql180Fns.includes(SCAN));
  assert.equal(releaseSupersededIntendedHash('sql176', SQL176, KEY, TEXT), releaseIntendedHash('sql176', SQL176), 'SQL 191 replaces nothing of SQL 176\'s');
  // The runbook names the pre-state and intended state (derived here), the fingerprints and the source.
  const runbook = fs.readFileSync(path.join(ROOT, 'ops/production-sql-191-apply.md'), 'utf8');
  for (const value of [PRE, pin.intended_replacement_sha256, pin.source_sha256, pin.superseded_intended_sha256.sql181,
    PINS.sql181.intended_replacement_sha256, PINS.sql181.superseded_intended_sha256.sql176]) {
    assert.ok(runbook.includes(value), value);
  }
  assert.ok(runbook.includes(`\`\`\`\n${releaseStateText(KEY, releaseIntendedState(KEY, TEXT))}\n\`\`\``));
  assert.ok(runbook.includes(`\`\`\`\n${releaseStateText(KEY, PRE_STATE)}\n\`\`\``));
  assert.ok(runbook.includes("**Status:** applied in staging (wave 83, 2026-12-13, apply run 49135880412); staging acceptance: the staging apply under the owner's run approval; production pin execute-authorized on production's own pre-state (read-only inspect SSM `05ce9155-2b82-4875-af8b-ef18503740a7`, 2026-12-13) by the owner-reviewed pin change; applied to production (2026-12-13); the production pin is retired (`execute: false`)."));
  assert.ok(AUTHORIZED_STAGING_SQL.includes(pin));
  assert.equal(resolveAuthorizedMigration({ filename: pin.filename }), pin);
  assert.equal(MIGRATIONS[spec.choice], pin);
  assert.equal(packed[pin.filename], `sql/${path.basename(pin.filename)}`);
  assert.match(workflow, new RegExp(`- ${spec.choice}\\n`));
  assert.match(workflow, /node --test aws\/tests\/release-sql191-executor\.test\.mjs/);
  assert.deepEqual([...pin.function_identities], [SCAN]);
  assert.deepEqual(spec.functions.map((fn) => fn.identity), [SCAN]);
  assert.deepEqual(spec.predecessors, ['sql181']);
  assert.deepEqual(spec.supersedes, ['sql181']);
  for (const absent of ['runs_before', 'refuse_after', 'production_only', 'production_noop']) assert.equal(spec[absent], undefined, absent);
  // Only SQL 191 supersedes SQL 181; no refuse_after on SQL 181; nothing supersedes, refuses after or depends on SQL 191.
  assert.deepEqual(RELEASE_SQL_KEYS.filter((key) => (RELEASE_SQL_SPECS[key].supersedes || []).includes('sql181')), [KEY]);
  assert.equal(RELEASE_SQL_SPECS.sql181.refuse_after, undefined);
  assert.deepEqual(RELEASE_SQL_KEYS.filter((key) => (RELEASE_SQL_SPECS[key].supersedes || []).includes(KEY)
    || (RELEASE_SQL_SPECS[key].refuse_after || []).some((m) => m.key === KEY)
    || (RELEASE_SQL_SPECS[key].predecessors || []).includes(KEY)), []);
  // No release migration but SQL 181 defines the scan.
  for (const key of RELEASE_SQL_KEYS.filter((k) => k !== KEY)) {
    const other = RELEASE_SQL_SPECS[key];
    const touched = [...(other.functions || []).map((fn) => fn.identity), ...(other.dropped_functions || []), ...(other.acl_functions || []).map((fn) => fn.identity)];
    assert.ok(!touched.includes(SCAN) || key === 'sql181', `${key} ${SCAN}`);
  }
  // Under aws/ and supabase/migrations only SQL 181 and this file define the scan.
  const sqlFiles = execFileSync('git', ['-C', ROOT, 'ls-files', 'aws/**/*.sql', 'supabase/migrations/*.sql'], { encoding: 'utf8' }).split('\n').filter(Boolean);
  const definers = sqlFiles.filter((file) => /CREATE\s+(?:OR\s+REPLACE\s+)?FUNCTION\s+public\.aws_push_outstanding_scan\s*\(/i.test(fs.readFileSync(path.join(ROOT, file), 'utf8')));
  assert.deepEqual(definers, [PINS.sql181.filename, pin.filename]);
  const prod = productionPin();
  assert.equal(prod.migration, KEY);
  assert.equal(prod.intended_replacement_sha256, pin.intended_replacement_sha256);
  assert.equal(prod.intended_post_state.fingerprint, pin.intended_replacement_sha256);
  assert.equal(prod.staging_pin_commit, pin.commit);
  assert.equal(prod.source_sha256, pin.source_sha256);
  assert.deepEqual(prod.function_identities, [...pin.function_identities]);
  assert.deepEqual(prod.predecessors, ['sql181']);
  // Production pin execute-authorized (owner-approved pin change of 2026-12-13) on the staging apply. Its pre-state is
  // production's own (read-only inspect SSM 05ce9155): SQL 181's scan, the same as the staging pin's.
  // Then applied 2026-12-13 ("Run the SQL 191 production apply") and retired.
  assert.equal(prod.execute, false);
  assert.match(prod.authorization, /^Applied to production on 2026-12-13; execute is false again/);
  assert.equal(prod.applied.result, 'applied');
  assert.equal(prod.expected_live_definition_sha256, prod.production_inspect.live_definition_sha256);
  assert.equal(prod.expected_live_definition_sha256, PRE);
  assert.equal(prod.expected_live_definition_sha256, pin.expected_live_definition_sha256);
  assert.notEqual(prod.expected_live_definition_sha256, pin.intended_replacement_sha256);
  assert.equal(prod.production_inspect.status, 'recorded');
  assert.equal(prod.staging_acceptance.ok, true);
  assert.equal(prod.staging_acceptance.reference, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/49135880412');
  assert.ok(prod.production_inspect.note.includes(PRE));
  assert.ok(prod.order_note.includes(PRE));
  assert.ok(prod.order_note.includes(pin.superseded_intended_sha256.sql181));
  assert.ok(prod.intended_post_state.note.includes(pin.intended_replacement_sha256));
  // SQL 181's pins are as applied and retired; this change does not touch them.
  assert.equal(PINS.sql181.execute, true, 'the staging sql181 pin as committed');
  const sql181 = JSON.parse(fs.readFileSync(path.join(ROOT, RELEASE_SQL_SPECS.sql181.production_pin_rel), 'utf8'));
  assert.equal(sql181.execute, false);
  assert.equal(sql181.applied.result, 'applied');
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

test('reviewed file and spec: one function with SQL 181\'s signature, result, attributes and ACL and a new body; no other object', () => {
  assert.equal(releaseSqlExecutableText(KEY, TEXT), TEXT);
  const defs = releaseFunctionDefinitions(TEXT);
  const old = releaseFunctionDefinitions(SQL181);
  const name = 'aws_push_outstanding_scan';
  assert.deepEqual(Object.keys(defs), [name]);
  for (const field of ['language', 'volatility', 'security_definer', 'result']) assert.equal(defs[name][field], old[name][field], field);
  assert.deepEqual([...defs[name].config].sort(), [...old[name].config].sort());
  assert.deepEqual([...defs[name].config].sort(), ['row_security=off', 'search_path=public']);
  assert.notEqual(defs[name].prosrc, old[name].prosrc);
  // The clock is the newest deposit; the 29-day guard reads the outbox.
  assert.match(defs[name].prosrc, /max\(COALESCE\(c\.deposited_at, di\.cleared_at\)\) AS last_at/);
  assert.match(defs[name].prosrc, /LEFT JOIN public\.deposit_items di ON di\.check_id = c\.id/);
  assert.match(defs[name].prosrc, /p\.created_at > _now - interval '29 days'/);
  assert.doesNotMatch(defs[name].prosrc, /max\(c\.created_at\)/);
  assert.match(old[name].prosrc, /max\(c\.created_at\)/);
  assert.match(TEXT, /RAISE EXCEPTION 'sql191_prerequisite_missing/);
  // Outside the dollar-quoted bodies: one DO block (the prerequisites), the function, its REVOKE from PUBLIC and its
  // COMMENT; no table, policy, grant or row change.
  const code = TEXT.replace(/--[^\n]*/g, '');
  const outside = code.replace(/\$([A-Za-z0-9_]*)\$[\s\S]*?\$\1\$/g, '$$body$$');
  const bare = outside.replace(/'(?:[^']|'')*'/g, "''");
  assert.equal([...outside.matchAll(/\bDO\s+\$/g)].length, 1);
  assert.deepEqual([...outside.matchAll(/\bCREATE\s+(?:OR\s+REPLACE\s+)?(?:UNIQUE\s+)?(TABLE|INDEX|FUNCTION|POLICY|TRIGGER|VIEW)\s+(?:IF\s+NOT\s+EXISTS\s+)?(\S+?)(?:\(|\s)/gi)].map((m) => `${m[1].toUpperCase()} ${m[2]}`),
    ['FUNCTION public.aws_push_outstanding_scan']);
  assert.deepEqual([...bare.matchAll(/\b(GRANT|REVOKE)\s+[^;]+;/gi)].map((m) => m[0].replace(/\s+/g, ' ')),
    ['REVOKE ALL ON FUNCTION public.aws_push_outstanding_scan(timestamptz) FROM PUBLIC;']);
  for (const forbidden of [/\bDROP\b/i, /\bALTER\b/i, /\bPOLICY\b/i, /\bFORCE\b/i, /\bBEGIN\s*;/i, /\bCOMMIT\b/i, /\bTRUNCATE\b/i, /\bSECURITY\s+INVOKER\b/i, /\bTRIGGER\b/i]) {
    assert.doesNotMatch(bare, forbidden, String(forbidden));
  }
  assert.deepEqual([...bare.matchAll(/\b(INSERT\s+INTO|UPDATE|DELETE\s+FROM)\s+(public\.\w+)/gi)], []);

  const spec = RELEASE_SQL_SPECS[KEY];
  assert.deepEqual(spec.functions, [{ identity: SCAN, acl: OWNER_ONLY }]);
  assert.deepEqual(RELEASE_SQL_SPECS.sql181.functions.find((f) => f.identity === SCAN), spec.functions[0]);
  assert.deepEqual(spec.definer_writes, DEFINER_READS);
  for (const kind of ['tables', 'triggers', 'altered_relations', 'policies', 'table_privileges', 'column_acl', 'acl_functions', 'dropped_functions', 'views', 'indexes', 'added_columns', 'constraints', 'dropped_triggers', 'altered_columns', 'counts', 'extra_preconditions', 'render', 'whole_tables']) {
    assert.equal(spec[kind], undefined, kind);
  }
  const scope = releaseUnrelatedScope(KEY);
  assert.deepEqual(scope.skip_functions, [SCAN]);
  for (const field of ['skip_relations', 'acl_relations', 'skip_columns', 'skip_constraints', 'skip_not_null_columns', 'skip_policies', 'skip_triggers', 'skip_views', 'skip_indexes']) {
    assert.deepEqual(scope[field], [], field);
  }
  const intended = releaseIntendedState(KEY, TEXT);
  assert.equal(intended.functions[SCAN].result, 'integer');
  assert.deepEqual(intended.functions[SCAN].acl, OWNER_ONLY);
  assert.match(releaseStateText(KEY, intended), /^release sql191 v1\n/);
  assert.equal(releaseStateText(KEY, {}), `release sql191 v1\nfunction ${SCAN}: absent`);
  // The pre-state: SQL 181's scan, rendered exactly as SQL 181's own state renders it.
  const line = releaseStateText(KEY, PRE_STATE).split('\n').find((l) => l.startsWith(`function ${SCAN}: `));
  assert.ok(releaseStateText('sql181', SQL181_STATE).split('\n').includes(line));
  // Pre-conditions: the prerequisites, SQL 181 applied, the definer reaching the tables it reads past RLS; the scan owned
  // by the login with no EXECUTE grant the file neither keeps nor revokes.
  const base = {
    prerequisites_missing: [], predecessors_applied: true, successors_applied: [], dropped_function_callers: [],
    definer: Object.fromEntries(DEFINER_READS.map((t) => [t, true])),
  };
  const pre = (over = {}) => releaseSharedPreconditionFailures(KEY, { ...base, ...over }, TEXT);
  assert.deepEqual(pre(), []);
  assert.deepEqual(pre({ prerequisites_missing: ['column public.deposit_items.cleared_at'] }), ['prerequisites_present']);
  assert.deepEqual(pre({ predecessors_applied: false }), ['predecessors_applied']);
  assert.deepEqual(pre({ definer: { ...base.definer, 'public.deposit_items': false } }), ['definer_can_write_relations']);
  const fnRow = (over) => ({ functions: { [SCAN]: { ...PRE_STATE.functions[SCAN], exists: true, owner_is_login: true, ...over } } });
  assert.deepEqual(pre(fnRow({})), []);
  assert.deepEqual(pre(fnRow({ owner_is_login: false })), ['functions_owned_by_login']);
  assert.deepEqual(pre(fnRow({ acl: [...OWNER_ONLY, 'checksops EXECUTE'] })), ['function_acl_replaceable']);
  assert.deepEqual(pre(fnRow({ result: 'void' })), ['function_results_match']);
});

test('PostgreSQL 16, default privileges on: SQL 191 through the executor: SQL 181 required, the pre-state as derived, the pending pin, drift and an extra grant cannot apply, one apply on the intended fingerprint, then already in place; SQL 181 reads applied through SQL 191 while its other objects match; re-running SQL 181 is not intended; a re-run of SQL 191 is', { timeout: 600000 }, async (t) => {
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
  const fx = await releaseFixture(pg, 'pg-sql191-exec-', 61910, { extra: [SQL176_SCHEMA, SQL180_SCHEMA, SQL181_SCHEMA, SQL191_SCHEMA] });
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
    const bodyOf = async () => (await admin.query('SELECT p.prosrc FROM pg_catalog.pg_proc p WHERE p.oid = pg_catalog.to_regprocedure($1)', [SCAN])).rows[0]?.prosrc ?? null;
    const old = releaseFunctionDefinitions(SQL181);
    const defs = releaseFunctionDefinitions(TEXT);

    // Without SQL 181: its table and functions are prerequisites and SQL 181 is the predecessor.
    await applySql171(connectAs);
    await applySql176(connectAs);
    await applySql180(connectAs);
    const before181 = await inspect();
    assert.ok(before181.release_sql_inspect.prerequisites_missing.includes('public.push_outstanding_runs'));
    assert.ok(before181.release_sql_inspect.prerequisites_missing.includes(SCAN));
    assert.deepEqual(before181.release_sql_inspect.predecessors, { sql181: false });
    assert.ok(before181.precondition_failures.includes('predecessors_applied'));
    assert.ok(before181.precondition_failures.includes('prerequisites_present'));
    await asOwner(SQL181);
    assert.equal((await inspect('sql181')).already_applied, true);
    await admin.query(DEFAULT_PRIVILEGES);

    // SQL 181's scan: the derived pre-state.
    const r = await inspect();
    assert.deepEqual(r.precondition_failures, [], JSON.stringify(r.release_sql_inspect));
    assert.deepEqual(r.release_sql_inspect.prerequisites_missing, []);
    assert.deepEqual(r.release_sql_inspect.predecessors, { sql181: true });
    assert.equal(r.already_applied, false);
    assert.deepEqual(r.release_sql_inspect.functions.map((row) => row.state), ['different']);
    assert.equal(r.live_definition_sha256, PRE, 'the live pre-state equals the one derived from SQL 181\'s bytes');
    assert.equal(await bodyOf(), old.aws_push_outstanding_scan.prosrc);
    // The committed staging pin is staging-authorized on this state: executable, preconditions met.
    assert.equal(r.pin_executable, true);
    assert.equal(r.apply_preconditions_met, true);
    // A pending pin cannot apply, even on exactly this pre-state (pend a copy of the committed pin).
    const pendingCopy = Object.freeze({ ...pendingPin(PINS[KEY]), expected_live_definition_sha256: PRE });
    assert.equal((await handlerFor(connect, { pins: { [KEY]: pendingCopy } })(releaseEvent({ pin: pendingCopy }))).ok, false);
    assert.equal(await bodyOf(), old.aws_push_outstanding_scan.prosrc);
    // Drift between the recorded pre-state and the apply refuses.
    assert.equal((await apply('f'.repeat(64))).code, CODES.DEPLOYMENT_COLLISION);
    // An EXECUTE grant on the scan the file neither keeps nor revokes refuses (it would survive CREATE OR REPLACE).
    await admin.query(`GRANT EXECUTE ON FUNCTION ${SCAN} TO checksops`);
    try {
      assert.ok((await inspect()).precondition_failures.includes('function_acl_replaceable'));
    } finally {
      await admin.query(`REVOKE EXECUTE ON FUNCTION ${SCAN} FROM checksops`);
    }
    assert.equal((await inspect()).live_definition_sha256, PRE);

    const applied = await apply(PRE);
    assert.equal(applied.ok, true, JSON.stringify(applied));
    assert.equal(applied.details.receipt.before_hash, PRE);
    assert.equal(applied.details.receipt.after_hash, PINS[KEY].intended_replacement_sha256);
    const after = await inspect();
    assert.equal(after.already_applied, true);
    assert.deepEqual(after.precondition_failures, []);
    assert.equal(after.live_definition_sha256, PINS[KEY].intended_replacement_sha256);
    assert.deepEqual(after.release_sql_inspect.functions.map((row) => row.state), ['intended']);
    assert.deepEqual(after.release_sql_inspect.function_acl.map((row) => row.acl), [OWNER_ONLY]);
    assert.equal(await bodyOf(), defs.aws_push_outstanding_scan.prosrc);
    assert.equal((await admin.query('SELECT pg_get_function_result($1::regprocedure) AS r', [SCAN])).rows[0].r, 'integer');
    for (const role of ['checksops', 'authenticated']) {
      assert.equal((await admin.query('SELECT has_function_privilege($1, $2, \'EXECUTE\') AS a', [role, SCAN])).rows[0].a, false, role);
    }
    // A second apply: refused, the database already past the pinned pre-state.
    assert.notEqual((await apply(PRE)).ok, true);
    // Rows do not move the fingerprint: the scan itself.
    await asOwner("SELECT public.aws_push_outstanding_scan(now() + interval '400 days')");
    assert.equal((await inspect()).live_definition_sha256, PINS[KEY].intended_replacement_sha256);

    // SQL 181's own fingerprint has moved on (its scan is SQL 191's); it reads applied through SQL 191, and only while its
    // other objects match. SQL 176 and SQL 180 still read applied (SQL 181's predecessors).
    assert.equal((await inspect('sql181')).already_applied, false);
    assert.deepEqual((await inspect('sql181')).release_sql_inspect.predecessors, { sql176: true, sql180: true });
    assert.equal((await inspect('sql180')).already_applied, true);
    assert.deepEqual((await inspect()).release_sql_inspect.predecessors, { sql181: true });
    await admin.query('GRANT EXECUTE ON FUNCTION public.aws_push_outstanding_daily() TO checksops');
    try {
      const drifted = await inspect();
      assert.equal(drifted.already_applied, true);
      assert.deepEqual(drifted.release_sql_inspect.predecessors, { sql181: false });
    } finally {
      await admin.query('REVOKE EXECUTE ON FUNCTION public.aws_push_outstanding_daily() FROM checksops');
    }
    assert.deepEqual((await inspect()).release_sql_inspect.predecessors, { sql181: true });
    // A drifted grant on the scan is not intended.
    await admin.query(`GRANT EXECUTE ON FUNCTION ${SCAN} TO checksops`);
    try {
      assert.equal((await inspect()).already_applied, false);
    } finally {
      await admin.query(`REVOKE EXECUTE ON FUNCTION ${SCAN} FROM checksops`);
    }
    // Re-running SQL 181 puts back the upload clock: SQL 191 is no longer in place, SQL 181 reads applied by its own
    // fingerprint. Re-running SQL 191's reviewed bytes puts it back (idempotent on the fingerprint).
    await asOwner(SQL181);
    assert.equal((await inspect()).live_definition_sha256, PRE);
    assert.equal((await inspect('sql181')).already_applied, true);
    await asOwner(TEXT);
    assert.equal((await inspect()).live_definition_sha256, PINS[KEY].intended_replacement_sha256);
    await asOwner(TEXT);
    assert.equal((await inspect()).live_definition_sha256, PINS[KEY].intended_replacement_sha256);
  } finally {
    await fx.close();
  }
});
