/**
 * SQL 179 (aws/workflows/sql/179_checkalt_tenant_business_unit.sql) through the guarded staging SQL executor:
 *   - the staging pin is execute-authorized (wave 71) from staging read-live run 47418747771, code-derived from the file bytes, selectable,
 *     packed and in step with the production pin (applied 2026-12-04 from production's own pre-state, retired); no predecessor, nothing supersedes or names it;
 *   - the reviewed file and spec: the prerequisite block, two columns, their two CHECKs, the platform owner's setter and
 *     its ACL; the state texts (absent, intended) the runbook shows;
 *   - on PostgreSQL 16 (helpers/sql179-checkalt-tenant-business-unit-schema.mjs, owned by checksops_admin): the read-live
 *     reads the derived absent state, read-only; RLS off or no unique tenant_id is seen read-only and refuses; a pending
 *     pin and drift cannot apply; one apply reaches the intended fingerprint, the rest of the catalog unchanged, then is
 *     refused as already in place.
 * Who may set the values after the apply is aws/tests/sql179-checkalt-tenant-business-unit-pg.test.mjs.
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
  AUTHORIZED_SQL179_CHECKALT_TENANT_BUSINESS_UNIT,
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
import { pgSkipReason, startPg } from './helpers/stakeholder-policies-pg.mjs';
import { SCHEMA } from './helpers/sql179-checkalt-tenant-business-unit-schema.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '../..');
const NOW = '2026-12-04T12:00:00.000Z';
const KEY = 'sql179';
const TABLE = 'public.checkalt_tenant_accounts';
const FN = 'public.aws_platform_owner_set_checkalt_business_unit(uuid, jsonb)';
const FN_NAME = 'aws_platform_owner_set_checkalt_business_unit';
const COLUMNS = ['bus_unit_id', 'bus_unit_name'];
const CONSTRAINTS = {
  checkalt_tenant_accounts_bus_unit_id_valid: "CHECK (((bus_unit_id IS NULL) OR (bus_unit_id ~ '^[0-9]{1,18}$'::text)))",
  checkalt_tenant_accounts_bus_unit_name_valid: "CHECK (((bus_unit_name IS NULL) OR (((char_length(bus_unit_name) >= 1) AND (char_length(bus_unit_name) <= 200)) AND (bus_unit_name = btrim(bus_unit_name)) AND (bus_unit_name !~ '[[:cntrl:]]'::text))))",
};
const ACL = ['authenticated EXECUTE', 'checksops EXECUTE', 'owner EXECUTE'];
const COUNTS = ['checkalt_tenant_accounts_rls_enabled', 'checkalt_tenant_accounts_tenant_id_unique'];
const sha = (text) => createHash('sha256').update(text).digest('hex');
const TEXT = fs.readFileSync(path.join(ROOT, PINS[KEY].filename), 'utf8');
/** Everything absent: the pre-state both databases are expected to have. */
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
    expiry: '2026-12-04T13:00:00.000Z',
    function_name: 'checksops-staging-guarded-sql-executor',
    build_timestamp: NOW,
    ...rest,
  };
  event.preflight_live_fingerprint = authorizationFingerprint(event);
  return event;
}
const inspectEvent = () => releaseEvent({ action: 'inspect', expected_live_definition_sha256: READ_LIVE_EXPECTED_SENTINEL });

function handlerFor(connect, { pins = {} } = {}) {
  process.env.SQL_EXECUTOR_CONSUMED_PATH = path.join(os.tmpdir(), `sql179-exec-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.json`);
  process.env.EXECUTOR_IDENTITY = 'checksops-staging-guarded-sql-executor';
  return createHandler({ connect, now: () => Date.parse(NOW), releaseSqlFiles: FILES, releaseSqlPins: { ...PINS, ...pins } });
}

test('pin: SQL 179 staging-authorized from its read-live, code-derived, selectable, packed, in step with the applied and retired production pin; no predecessor, supersedes nothing; nothing names it', () => {
  const pin = PINS[KEY];
  const spec = RELEASE_SQL_SPECS[KEY];
  const packed = Object.fromEntries(EXECUTOR_PACK_MEMBERS);
  const workflow = fs.readFileSync(path.join(ROOT, '.github/workflows/guarded-staging-sql-executor.yml'), 'utf8');
  assert.equal(AUTHORIZED_SQL179_CHECKALT_TENANT_BUSINESS_UNIT, pin);
  assert.equal(pin.filename, 'aws/workflows/sql/179_checkalt_tenant_business_unit.sql');
  assert.equal(pin.migration_id, '179_checkalt_tenant_business_unit');
  assert.equal(spec.choice, 'sql179-checkalt-tenant-business-unit');
  assert.doesNotMatch(spec.choice, /production/);
  assert.equal(sha(TEXT), pin.source_sha256);
  // Staging apply authorized (owner approved 2026-12-04) from staging read-live run 47418747771: already_applied false,
  // precondition_failures [], predecessors {}. It read the derived pre-state (columns, CHECKs and setter absent).
  assertStagingPinState(assert, KEY, pin);
  assert.equal(pin.execute, true);
  assert.equal(pin.authorization, 'Owner approved 2026-12-04: staging apply (wave 71) from staging read-live run 47418747771');
  assert.equal(pin.expected_live_definition_sha256, ABSENT);
  assert.equal(pin.expected_live_definition_sha256, 'fafb5cb112977b74c027ef33d33a97f36720c1d16b7892054fd8c40d5569f0dc');
  assert.match(fs.readFileSync(path.join(ROOT, 'ops/production-sql-179-apply.md'), 'utf8'), /read-live \(2026-12-04\)\.\*\* Run 47418747771/);
  assert.equal(releaseIntendedHash(KEY, TEXT), pin.intended_replacement_sha256);
  assert.notEqual(ABSENT, pin.intended_replacement_sha256);
  assert.ok(RELEASE_STAGING_SQL_KEYS.includes(KEY));
  // The runbook names the absent and intended states (derived here), the intended fingerprint and the source.
  const runbook = fs.readFileSync(path.join(ROOT, 'ops/production-sql-179-apply.md'), 'utf8');
  for (const value of [ABSENT, pin.intended_replacement_sha256, pin.source_sha256]) assert.ok(runbook.includes(value), value);
  assert.ok(runbook.includes(`\`\`\`\n${releaseStateText(KEY, releaseIntendedState(KEY, TEXT))}\n\`\`\``));
  assert.ok(runbook.includes(`\`\`\`\n${releaseStateText(KEY, {})}\n\`\`\``));
  assert.match(runbook, /\*\*Status:\*\* applied in staging \(wave 71, 2026-12-04, apply run 47427754483\); staging acceptance: the staging apply under the owner's run approval \("run the SQL 179 staging apply"\); applied to production \(2026-12-04\); the production pin is retired \(`execute: false`\)\./);
  assert.ok(AUTHORIZED_STAGING_SQL.includes(pin));
  assert.equal(resolveAuthorizedMigration({ filename: pin.filename }), pin);
  assert.equal(MIGRATIONS[spec.choice], pin);
  assert.equal(packed[pin.filename], `sql/${path.basename(pin.filename)}`);
  assert.match(workflow, new RegExp(`- ${spec.choice}\\n`));
  assert.match(workflow, /node --test aws\/tests\/release-sql179-executor\.test\.mjs/);
  assert.deepEqual([...pin.function_identities], [FN]);
  assert.deepEqual(spec.functions.map((f) => f.identity), [FN]);
  assert.deepEqual(spec.predecessors, []);
  for (const absent of ['supersedes', 'runs_before', 'refuse_after', 'production_only', 'production_noop', 'policies', 'dropped_policies', 'whole_tables', 'render', 'tables', 'triggers', 'table_privileges', 'column_acl']) {
    assert.equal(spec[absent], undefined, absent);
  }
  // Nothing supersedes, refuses after or depends on SQL 179. No other release key names the function, a column or a
  // constraint of the file. The table itself is named only by SQL 90 (its write policy, which SQL 179 leaves as it is;
  // the setter runs with row_security off) and by SQL 126 (a prerequisite); neither fingerprints its columns,
  // constraints or the whole table.
  assert.deepEqual(RELEASE_SQL_KEYS.filter((key) => (RELEASE_SQL_SPECS[key].supersedes || []).includes(KEY)
    || (RELEASE_SQL_SPECS[key].refuse_after || []).some((m) => m.key === KEY)
    || (RELEASE_SQL_SPECS[key].predecessors || []).includes(KEY)), []);
  assert.deepEqual(RELEASE_SQL_KEYS.filter((key) => key !== KEY && JSON.stringify(RELEASE_SQL_SPECS[key]).includes(TABLE)), ['sql90', 'sql126']);
  assert.deepEqual(Object.keys(RELEASE_SQL_SPECS.sql90).filter((f) => JSON.stringify(RELEASE_SQL_SPECS.sql90[f]).includes(TABLE)), ['prerequisites', 'policies', 'altered_relations']);
  assert.deepEqual(Object.keys(RELEASE_SQL_SPECS.sql126).filter((f) => JSON.stringify(RELEASE_SQL_SPECS.sql126[f]).includes(TABLE)), ['prerequisites']);
  for (const key of RELEASE_SQL_KEYS.filter((k) => k !== KEY)) {
    const text = JSON.stringify(RELEASE_SQL_SPECS[key]);
    for (const name of [FN_NAME, ...COLUMNS, ...Object.keys(CONSTRAINTS)]) assert.ok(!text.includes(name), `${key}: ${name}`);
  }
  // No other SQL file names the function, a new column or a new constraint.
  const sqlFiles = execFileSync('git', ['-C', ROOT, 'ls-files', 'aws/**/*.sql', 'supabase/migrations/*.sql'], { encoding: 'utf8' }).split('\n').filter(Boolean);
  for (const file of sqlFiles.filter((f) => f !== pin.filename)) {
    const text = fs.readFileSync(path.join(ROOT, file), 'utf8');
    for (const name of [FN_NAME, 'bus_unit_id', 'bus_unit_name']) assert.ok(!text.includes(name), `${file}: ${name}`);
  }
  const prod = productionPin();
  assert.equal(prod.migration, KEY);
  assert.equal(prod.intended_replacement_sha256, pin.intended_replacement_sha256);
  assert.equal(prod.intended_post_state.fingerprint, pin.intended_replacement_sha256);
  assert.equal(prod.staging_pin_commit, pin.commit);
  assert.equal(prod.source_sha256, pin.source_sha256);
  assert.deepEqual(prod.function_identities, [FN]);
  assert.deepEqual(prod.predecessors, []);
  // Production pin execute-authorized (owner-approved pin change of 2026-12-04) on the staging apply from the same pre-state. Its
  // pre-state is production's own (read-only inspect SSM d2052322): the setter, both columns and both CHECKs absent, equal to the
  // staging pin's.
  // Then applied 2026-12-04 ("SET_CHECKALT_BUSINESS_UNIT") and retired.
  assert.equal(prod.execute, false);
  assert.match(prod.authorization, /^Applied to production on 2026-12-04; execute is false again/);
  assert.equal(prod.applied.result, 'applied');
  assert.equal(prod.authorization_phrase, 'SET_CHECKALT_BUSINESS_UNIT');
  assert.equal(prod.expected_live_definition_sha256, prod.production_inspect.live_definition_sha256);
  assert.equal(prod.expected_live_definition_sha256, ABSENT);
  assert.equal(prod.expected_live_definition_sha256, pin.expected_live_definition_sha256);
  assert.notEqual(prod.expected_live_definition_sha256, pin.intended_replacement_sha256);
  assert.equal(prod.production_inspect.status, 'recorded');
  assert.equal(prod.staging_acceptance.ok, true);
  assert.equal(prod.staging_acceptance.reference, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/47427754483');
  assert.ok(prod.production_inspect.note.includes(ABSENT));
  assert.ok(prod.order_note.includes(ABSENT));
  assert.ok(prod.intended_post_state.note.includes(pin.intended_replacement_sha256));
  for (const def of Object.values(CONSTRAINTS)) assert.ok(prod.order_note.includes(def), def);
  // The pinned commit authored the bytes.
  let bytes = null;
  try {
    bytes = execFileSync('git', ['-C', ROOT, 'show', `${pin.commit}:${pin.filename}`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  } catch {
    bytes = null;
  }
  if (bytes !== null) assert.equal(sha(bytes), pin.source_sha256, 'the pinned commit carries the pinned bytes');
});

test('reviewed file and spec: the prerequisite block, two columns, two CHECKs and the setter with its ACL; another column, CHECK or function is another state', () => {
  assert.equal(releaseSqlExecutableText(KEY, TEXT), TEXT);
  const defs = releaseFunctionDefinitions(TEXT);
  assert.deepEqual(Object.keys(defs), [FN_NAME]);
  assert.deepEqual({ ...defs[FN_NAME], prosrc: undefined }, {
    result: 'jsonb', language: 'plpgsql', volatility: 'v', parallel: 'u', security_definer: true,
    config: ['row_security=off', 'search_path=public, pg_temp'], prosrc: undefined,
  });
  const code = TEXT.replace(/--[^\n]*/g, '');
  const statements = code.replace(/\$([A-Za-z0-9_]*)\$[\s\S]*?\$\1\$/g, '$$body$$').replace(/'(?:[^']|'')*'/g, "'s'")
    .split(';').map((s) => s.trim()).filter(Boolean);
  assert.deepEqual(statements.map((s) => s.replace(/\s+/g, ' ').replace(/\( /g, '(').replace(/ \)/g, ')')), [
    'DO $body$',
    `ALTER TABLE ${TABLE} ADD COLUMN IF NOT EXISTS bus_unit_id text, ADD COLUMN IF NOT EXISTS bus_unit_name text`,
    `ALTER TABLE ${TABLE} DROP CONSTRAINT IF EXISTS checkalt_tenant_accounts_bus_unit_id_valid, DROP CONSTRAINT IF EXISTS checkalt_tenant_accounts_bus_unit_name_valid`,
    `ALTER TABLE ${TABLE} ADD CONSTRAINT checkalt_tenant_accounts_bus_unit_id_valid CHECK (bus_unit_id IS NULL OR bus_unit_id ~ 's'), ADD CONSTRAINT checkalt_tenant_accounts_bus_unit_name_valid CHECK (bus_unit_name IS NULL OR (char_length(bus_unit_name) BETWEEN 1 AND 200 AND bus_unit_name = btrim(bus_unit_name) AND bus_unit_name !~ 's'))`,
    `COMMENT ON COLUMN ${TABLE}.bus_unit_id IS 's'`,
    `COMMENT ON COLUMN ${TABLE}.bus_unit_name IS 's'`,
    `CREATE OR REPLACE FUNCTION public.${FN_NAME}(_tenant_id uuid, _values jsonb) RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = public, pg_temp SET row_security = off AS $body$`,
    `COMMENT ON FUNCTION ${FN} IS 's'`,
    `REVOKE ALL ON FUNCTION ${FN} FROM PUBLIC`,
    `GRANT EXECUTE ON FUNCTION ${FN} TO checksops, authenticated`,
  ]);
  for (const name of ['sql179_prerequisite_missing', 'sql179_unexpected_column', 'sql179_unexpected_constraint']) {
    assert.match(code, new RegExp(`RAISE EXCEPTION '${name}: `), name);
  }
  assert.match(code, /ERRCODE = '55000'/);
  // Outside the setter's body: no row write, no table grant, no policy, trigger or RLS change.
  for (const forbidden of [/\bTRUNCATE\b/i, /\bDELETE\b/, /\bUPDATE\b/, /\bINSERT INTO\b/i, /\bDISABLE\b/i, /\bCREATE TRIGGER\b/i, /\bPOLICY\b/i, /\bON TABLE\b/i, /\bDROP COLUMN\b/i, /\bDROP TABLE\b/i, /\bROW LEVEL SECURITY\b/i]) {
    assert.doesNotMatch(statements.join(';'), forbidden, String(forbidden));
  }
  // The setter writes only the two columns and updated_at, by tenant_id, and never inserts.
  const body = defs[FN_NAME].prosrc;
  assert.match(body, /UPDATE public\.checkalt_tenant_accounts a\s+SET bus_unit_id = [^;]*,\s+bus_unit_name = [^;]*,\s+updated_at = now\(\)\s+WHERE a\.tenant_id = _tenant_id/);
  assert.doesNotMatch(body, /\bINSERT\b|\bDELETE\b|deposit_account_number|sso_user_id|auto_approve|enabled|registered_at/);
  assert.match(body, /IF NOT COALESCE\(public\.is_platform_owner\(\), false\) THEN\s+RAISE EXCEPTION 'not_authorized' USING ERRCODE = '42501'/);
  assert.match(TEXT, /NOT APPLIED\./);

  const spec = RELEASE_SQL_SPECS[KEY];
  assert.deepEqual(spec.functions, [{ identity: FN, acl: ACL }]);
  assert.deepEqual(spec.added_columns, COLUMNS.map((column) => ({ table: TABLE, column, type: 'text', notnull: false, default: null, acl: [] })));
  assert.deepEqual(spec.constraints, Object.entries(CONSTRAINTS).map(([name, def]) => ({ table: TABLE, name, def })));
  assert.deepEqual(spec.definer_writes, [TABLE]);
  assert.deepEqual(spec.altered_relations, [TABLE]);
  assert.deepEqual(spec.prerequisites, [
    TABLE, `column ${TABLE}.tenant_id`, `column ${TABLE}.updated_at`, 'public.is_platform_owner()', 'role checksops', 'role authenticated',
  ]);
  assert.deepEqual(spec.extra_preconditions, COUNTS);
  assert.deepEqual(Object.keys(spec.counts), COUNTS);
  for (const count of COUNTS) assert.match(spec.counts[count].sql, /^SELECT .* FROM pg_catalog\.pg_(class|index) /, count);

  const intended = releaseIntendedState(KEY, TEXT);
  assert.deepEqual(intended.functions, { [FN]: {
    exists: true, language: 'plpgsql', volatility: 'v', parallel: 'u', security_definer: true, result: 'jsonb',
    config: ['row_security=off', 'search_path=public, pg_temp'], prosrc_sha256: sha(body), acl: ACL,
  } });
  assert.equal(releaseStateText(KEY, intended), [
    'release sql179 v1',
    `function ${FN}: lang=plpgsql vol=v parallel=u secdef=true result=jsonb config=row_security=off;search_path=public, pg_temp prosrc=${sha(body)} acl=${ACL.join(';')}`,
    ...COLUMNS.map((c) => `column ${TABLE}.${c}: text notnull=false default=- acl=`),
    ...Object.entries(CONSTRAINTS).map(([name, def]) => `constraint ${TABLE} ${name}: ${sha(def)} validated=true`),
  ].join('\n'));
  assert.equal(releaseStateText(KEY, {}), [
    'release sql179 v1',
    `function ${FN}: absent`,
    ...COLUMNS.map((c) => `column ${TABLE}.${c}: absent`),
    ...Object.keys(CONSTRAINTS).map((name) => `constraint ${TABLE} ${name}: absent`),
  ].join('\n'));
  assert.equal(releaseIntendedHash(KEY, TEXT), PINS[KEY].intended_replacement_sha256);
  // Unrelated snapshot: only the file's own objects are skipped.
  assert.deepEqual(releaseUnrelatedScope(KEY), {
    skip_relations: [], acl_relations: [],
    skip_columns: COLUMNS.map((c) => `${TABLE}.${c}`),
    skip_constraints: Object.keys(CONSTRAINTS).map((name) => `${TABLE}.${name}`),
    skip_not_null_columns: COLUMNS.map((c) => `${TABLE}.${c}`),
    skip_policies: [], skip_functions: [FN], skip_triggers: [], skip_views: [], skip_indexes: [], skip_sequences: [],
  });
  // Another column type, a NOT NULL column, another CHECK, another body, ACL or attribute is another state.
  const column = `${TABLE}.bus_unit_id`;
  const constraint = `${TABLE} checkalt_tenant_accounts_bus_unit_id_valid`;
  for (const [label, over] of [
    ['bigint column', { columns: { ...intended.columns, [column]: { ...intended.columns[column], type: 'bigint' } } }],
    ['NOT NULL column', { columns: { ...intended.columns, [column]: { ...intended.columns[column], notnull: true } } }],
    ['column absent', { columns: { ...intended.columns, [column]: { exists: false } } }],
    ['other CHECK', { constraints: { ...intended.constraints, [constraint]: { ...intended.constraints[constraint], def: 'CHECK (true)' } } }],
    ['CHECK not validated', { constraints: { ...intended.constraints, [constraint]: { ...intended.constraints[constraint], validated: false } } }],
    ['other body', { functions: { [FN]: { ...intended.functions[FN], prosrc_sha256: sha('other') } } }],
    ['PUBLIC execute', { functions: { [FN]: { ...intended.functions[FN], acl: [...ACL, 'PUBLIC EXECUTE'].sort() } } }],
    ['invoker', { functions: { [FN]: { ...intended.functions[FN], security_definer: false } } }],
    ['no row_security off', { functions: { [FN]: { ...intended.functions[FN], config: ['search_path=public, pg_temp'] } } }],
  ]) {
    assert.notEqual(releaseStateHash(KEY, { ...intended, ...over }), PINS[KEY].intended_replacement_sha256, label);
  }
  // Pre-conditions: the table must be the login's, writable past RLS by it, and both counts must read 1.
  const base = {
    prerequisites_missing: [], predecessors_applied: true, successors_applied: [], dropped_function_callers: [],
    altered: { [TABLE]: { exists: true, owner_is_login: true } }, definer: { [TABLE]: true },
    counts: Object.fromEntries(COUNTS.map((c) => [c, 1])),
  };
  const pre = (over = {}) => releaseSharedPreconditionFailures(KEY, { ...base, ...over }, TEXT);
  assert.deepEqual(pre(), []);
  assert.deepEqual(pre({ altered: { [TABLE]: { exists: true, owner_is_login: false } } }), ['altered_relations_owned_by_login']);
  assert.deepEqual(pre({ definer: { [TABLE]: false } }), ['definer_can_write_relations']);
  for (const count of COUNTS) {
    assert.deepEqual(pre({ counts: { ...base.counts, [count]: 0 } }), [count], count);
    assert.deepEqual(pre({ counts: { ...base.counts, [count]: null } }), [count], `${count} unreadable`);
  }
  assert.ok(pre({ prerequisites_missing: ['public.is_platform_owner()'] }).includes('prerequisites_present'));
  // Post-conditions: the intended fingerprint, the setter and the table the login's.
  const pin = PINS[KEY];
  const owned = {
    ...intended, altered: { [TABLE]: { exists: true, owner_is_login: true } },
    functions: { [FN]: { ...intended.functions[FN], owner_is_login: true } },
  };
  assert.deepEqual(releaseSharedPostconditionFailures(KEY, owned, { ...owned, live_definition_sha256: pin.intended_replacement_sha256 }, pin), []);
  assert.deepEqual(releaseSharedPostconditionFailures(KEY, owned, { ...owned, live_definition_sha256: 'f'.repeat(64) }, pin), ['intended_state']);
  assert.deepEqual(releaseSharedPostconditionFailures(KEY, owned, {
    ...owned, live_definition_sha256: pin.intended_replacement_sha256, functions: { [FN]: { ...owned.functions[FN], owner_is_login: false } },
  }, pin), ['functions_owned_by_login']);
});

test('PostgreSQL 16: SQL 179 through the executor: the absent state as derived, read-only; RLS off or no unique tenant_id refuse; a pending pin and drift cannot apply; one apply on the intended fingerprint, then refused as in place', { timeout: 600000 }, async (t) => {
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
  const server = startPg('pg-sql179-exec-', 47920);
  const clients = [];
  const connectAs = async (user) => {
    const client = new pg.Client({ host: server.host, port: server.port, user, database: 'postgres' });
    await client.connect();
    return client;
  };
  try {
    const admin = await connectAs('ubuntu');
    clients.push(admin);
    await admin.query(SCHEMA);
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
    // Everything the file must not change: other columns, constraints, policies, triggers, indexes, functions and the
    // table's rows.
    const others = async () => ({
      columns: (await admin.query(`SELECT a.attrelid::regclass::text AS rel, a.attname, format_type(a.atttypid, a.atttypmod) AS type, a.attnotnull
        FROM pg_catalog.pg_attribute a JOIN pg_catalog.pg_class c ON c.oid = a.attrelid
        WHERE c.relnamespace = 'public'::regnamespace AND c.relkind = 'r' AND a.attnum > 0 AND NOT a.attisdropped
          AND a.attname NOT IN ('bus_unit_id', 'bus_unit_name') ORDER BY 1, 2`)).rows,
      constraints: (await admin.query(`SELECT conrelid::regclass::text AS rel, conname, pg_get_constraintdef(oid) AS def FROM pg_catalog.pg_constraint
        WHERE connamespace = 'public'::regnamespace AND conname NOT LIKE '%bus_unit%' ORDER BY 1, 2`)).rows,
      policies: (await admin.query(`SELECT polname, polcmd::text AS cmd, pg_get_expr(polqual, polrelid) AS q, pg_get_expr(polwithcheck, polrelid) AS w
        FROM pg_catalog.pg_policy ORDER BY 1`)).rows,
      triggers: (await admin.query(`SELECT tgname FROM pg_catalog.pg_trigger WHERE NOT tgisinternal ORDER BY 1`)).rows,
      indexes: (await admin.query(`SELECT indexrelid::regclass::text AS name FROM pg_catalog.pg_index i JOIN pg_catalog.pg_class c ON c.oid = i.indrelid
        WHERE c.relnamespace = 'public'::regnamespace ORDER BY 1`)).rows,
      functions: (await admin.query(`SELECT p.oid::regprocedure::text AS sig, md5(p.prosrc) AS src, p.proacl::text AS acl FROM pg_catalog.pg_proc p
        WHERE p.pronamespace = 'public'::regnamespace AND p.proname <> $1 ORDER BY 1`, [FN_NAME])).rows,
      rows: (await admin.query(`SELECT tenant_id, sso_user_id, deposit_account_number, enabled, registered_at, auto_approve_enabled
        FROM ${TABLE} ORDER BY tenant_id`)).rows,
    });

    const pre = await inspect();
    assert.deepEqual(pre.precondition_failures, [], JSON.stringify(pre.release_sql_inspect));
    assert.deepEqual(pre.release_sql_inspect.prerequisites_missing, []);
    assert.deepEqual(pre.release_sql_inspect.predecessors, {});
    assert.equal(pre.already_applied, false);
    assert.equal(pre.live_definition_sha256, ABSENT, 'the fixture pre-state equals the derived one');
    assert.deepEqual(pre.release_sql_inspect.counts, Object.fromEntries(COUNTS.map((c) => [c, 1])));
    const before = await others();

    // Each fail-closed condition is seen read-only first and refuses the apply; nothing changes.
    await admin.query(`ALTER TABLE ${TABLE} DISABLE ROW LEVEL SECURITY`);
    assert.deepEqual((await inspect()).precondition_failures, ['checkalt_tenant_accounts_rls_enabled']);
    assert.equal((await apply(ABSENT)).code, CODES.DEPLOYMENT_COLLISION);
    await admin.query(`ALTER TABLE ${TABLE} ENABLE ROW LEVEL SECURITY`);
    await admin.query(`ALTER TABLE ${TABLE} DROP CONSTRAINT checkalt_tenant_accounts_tenant_uq`);
    assert.deepEqual((await inspect()).precondition_failures, ['checkalt_tenant_accounts_tenant_id_unique']);
    assert.equal((await apply(ABSENT)).ok, false);
    await admin.query(`ALTER TABLE ${TABLE} ADD CONSTRAINT checkalt_tenant_accounts_tenant_uq UNIQUE (tenant_id)`);
    assert.deepEqual((await inspect()).precondition_failures, []);
    // A column of the file's name with another type is another state: drift from the recorded absent state.
    await admin.query(`ALTER TABLE ${TABLE} ADD COLUMN bus_unit_id bigint`);
    const drifted = await inspect();
    assert.notEqual(drifted.live_definition_sha256, ABSENT);
    assert.equal((await apply(ABSENT)).code, CODES.DEPLOYMENT_COLLISION);
    await admin.query(`ALTER TABLE ${TABLE} DROP COLUMN bus_unit_id`);
    assert.equal((await inspect()).live_definition_sha256, ABSENT);
    assert.deepEqual(await others(), before);

    // A pending pin cannot apply; a wrong recorded state refuses.
    const pendingCopy = Object.freeze({ ...pendingPin(PINS[KEY]), expected_live_definition_sha256: ABSENT });
    assert.equal((await handlerFor(connect, { pins: { [KEY]: pendingCopy } })(releaseEvent({ pin: pendingCopy }))).ok, false);
    // The committed staging pin is authorized on exactly this pre-state (wave 71, read-live run 47418747771).
    assert.equal(pre.pin_executable, true);
    assert.equal(pre.apply_preconditions_met, true);
    assert.equal((await apply(PINS[KEY].intended_replacement_sha256)).code, CODES.INVALID_MANIFEST);
    assert.equal((await apply('f'.repeat(64))).code, CODES.DEPLOYMENT_COLLISION);
    assert.equal((await inspect()).live_definition_sha256, ABSENT);

    // One apply on the intended fingerprint.
    const applied = await apply(ABSENT);
    assert.equal(applied.ok, true, JSON.stringify(applied));
    assert.equal(applied.details.receipt.before_hash, ABSENT);
    assert.equal(applied.details.receipt.after_hash, PINS[KEY].intended_replacement_sha256);
    const after = await inspect();
    assert.equal(after.already_applied, true);
    assert.equal(after.live_definition_sha256, PINS[KEY].intended_replacement_sha256);
    assert.deepEqual(after.precondition_failures, []);
    assert.deepEqual(await others(), before, 'the rest of the catalog and the rows unchanged');
    assert.deepEqual((await admin.query(`SELECT conname, pg_get_constraintdef(oid) AS def FROM pg_catalog.pg_constraint
      WHERE conrelid = '${TABLE}'::regclass AND conname LIKE '%bus_unit%' ORDER BY 1`)).rows,
    Object.entries(CONSTRAINTS).map(([conname, def]) => ({ conname, def })));
    assert.deepEqual((await admin.query(`SELECT bus_unit_id, bus_unit_name FROM ${TABLE}`)).rows,
      [{ bus_unit_id: null, bus_unit_name: null }, { bus_unit_id: null, bus_unit_name: null }]);
    // A second apply: refused, the database already past the pinned pre-state.
    assert.equal((await apply(ABSENT)).code, CODES.UNRELATED_MUTATION);
    assert.equal((await inspect()).live_definition_sha256, PINS[KEY].intended_replacement_sha256);
  } finally {
    for (const client of clients) await client.end().catch(() => {});
    server.stop();
  }
});
