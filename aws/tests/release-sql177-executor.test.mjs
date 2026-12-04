/**
 * SQL 177 (aws/workflows/sql/177_bank_account_number_ciphertext.sql) in the staging guarded executor, on the release
 * engine shared with SQL 90-176 (scripts/deployment-guard/lib/release-sql-state.mjs). The full bank account and routing
 * numbers of a Moov bank, kept only as KMS ciphertext, so the platform owner can fill in the Check Alt form. Owner
 * 2026-12-03: "I send a form directly to check alt which is why i need to see the EIN, account and routing number. I
 * cant view it in Moov so i need to be able to see it from platform admin compliance and docs for the tenant".
 * release-sql90-97-executor.test.mjs runs what every release key shares (SQL 177 included); this file covers what is new:
 *
 *   - the pin: staging-authorized (wave 69) from staging read-live run 47222044244 (applied in staging by run 47235838216), code-derived, selectable, packed, in step with the production pin (applied 2026-12-04 from production's own pre-state, retired); predecessor SQL 91
 *     (routing_last_four), supersedes nothing; nothing names it;
 *   - the spec's two added columns (payment_provider_methods.account_number_ciphertext and routing_number_ciphertext:
 *     text, nullable, no default, no column grant) and two CHECKs (NULL or 'kms:v1:%'); no function; another column
 *     shape, an unowned table or no SQL 91 refuses; the table's other columns and constraints are in the unrelated
 *     snapshot; the absent and intended states derived;
 *   - the file: the prerequisite block, two ADD COLUMN IF NOT EXISTS, the CHECK block and two column comments; no grant,
 *     policy, trigger, function or row change;
 *   - on PostgreSQL 16 (SQL 91's real file): refused before SQL 91; the absent state read back as derived; a pending
 *     pin and drift cannot apply; one apply through the executor reaches the intended fingerprint, then is refused as
 *     in place; SQL 91's own fingerprint is unchanged (it covers only routing_last_four and its CHECK on this table), so
 *     it still reads applied for SQL 177 and SQL 105, and SQL 116 then applies after it.
 * The behavior is aws/tests/sql177-bank-account-number-ciphertext-pg.test.mjs.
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
  AUTHORIZED_SQL177_BANK_ACCOUNT_NUMBER_CIPHERTEXT,
  AUTHORIZED_STAGING_SQL,
  RELEASE_2026_10_17_PENDING_SQL_PINS as PINS,
  authorizationFingerprint,
  resolveAuthorizedMigration,
} from '../../scripts/deployment-guard/lib/sql-executor-auth.mjs';
import {
  RELEASE_SQL_KEYS,
  RELEASE_SQL_SPECS,
  RELEASE_STAGING_SQL_KEYS,
  readReleaseSqlState,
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
const NOW = '2026-12-03T12:00:00.000Z';
const KEY = 'sql177';
const TABLE = 'public.payment_provider_methods';
const ACCOUNT = `${TABLE}.account_number_ciphertext`;
const ROUTING = `${TABLE}.routing_number_ciphertext`;
const ACCOUNT_CHECK = 'payment_provider_methods_account_number_ciphertext_check';
const ROUTING_CHECK = 'payment_provider_methods_routing_number_ciphertext_check';
const ACCOUNT_CHECK_DEF = "CHECK (((account_number_ciphertext IS NULL) OR (account_number_ciphertext ~~ 'kms:v1:%'::text)))";
const ROUTING_CHECK_DEF = "CHECK (((routing_number_ciphertext IS NULL) OR (routing_number_ciphertext ~~ 'kms:v1:%'::text)))";
const NEW_COLUMNS = ['account_number_ciphertext', 'routing_number_ciphertext'];
const sha = (text) => createHash('sha256').update(text).digest('hex');
const TEXT = fs.readFileSync(path.join(ROOT, PINS[KEY].filename), 'utf8');
const SQL91_TEXT = fs.readFileSync(path.join(ROOT, PINS.sql91.filename), 'utf8');
const SQL116_TEXT = fs.readFileSync(path.join(ROOT, PINS.sql116.filename), 'utf8');
/** Both columns and both CHECKs absent: the pre-state both databases are expected to have. */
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
    expiry: '2026-12-03T13:00:00.000Z',
    function_name: 'checksops-staging-guarded-sql-executor',
    build_timestamp: NOW,
    ...rest,
  };
  event.preflight_live_fingerprint = authorizationFingerprint(event);
  return event;
}
const inspectEvent = (key = KEY) => releaseEvent({ key, action: 'inspect', expected_live_definition_sha256: READ_LIVE_EXPECTED_SENTINEL });

function handlerFor(connect, { pins = {} } = {}) {
  process.env.SQL_EXECUTOR_CONSUMED_PATH = path.join(os.tmpdir(), `sql177-exec-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.json`);
  process.env.EXECUTOR_IDENTITY = 'checksops-staging-guarded-sql-executor';
  return createHandler({ connect, now: () => Date.parse(NOW), releaseSqlFiles: FILES, releaseSqlPins: { ...PINS, ...pins } });
}

test('pin: SQL 177 staging-authorized from its read-live, code-derived, selectable, packed, in step with the applied and retired production pin; predecessor SQL 91, supersedes nothing; nothing names it', () => {
  const pin = PINS[KEY];
  const spec = RELEASE_SQL_SPECS[KEY];
  const packed = Object.fromEntries(EXECUTOR_PACK_MEMBERS);
  const workflow = fs.readFileSync(path.join(ROOT, '.github/workflows/guarded-staging-sql-executor.yml'), 'utf8');
  assert.equal(AUTHORIZED_SQL177_BANK_ACCOUNT_NUMBER_CIPHERTEXT, pin);
  assert.equal(pin.filename, 'aws/workflows/sql/177_bank_account_number_ciphertext.sql');
  assert.equal(pin.migration_id, '177_bank_account_number_ciphertext');
  assert.equal(spec.choice, 'sql177-bank-account-number-ciphertext');
  assert.doesNotMatch(spec.choice, /production/);
  assert.equal(sha(TEXT), pin.source_sha256);
  // Staging apply authorized (owner approved 2026-12-03) from staging read-live run 47222044244: already_applied false,
  // precondition_failures [], predecessors { sql91: true }. It read the derived pre-state (everything absent).
  assertStagingPinState(assert, KEY, pin);
  assert.equal(pin.execute, true);
  assert.equal(pin.authorization, 'Owner approved 2026-12-03: staging apply (wave 69) from staging read-live run 47222044244');
  assert.equal(pin.expected_live_definition_sha256, ABSENT);
  assert.equal(pin.expected_live_definition_sha256, '963ebfe6b561b010bdfb5d6c1cf1b7ed988740094f2f9f057b7e2f3bb8a4499f');
  assert.match(fs.readFileSync(path.join(ROOT, 'ops/production-sql-177-apply.md'), 'utf8'), /read-live \(2026-12-03\)\.\*\* Run 47222044244/);
  assert.equal(releaseIntendedHash(KEY, TEXT), pin.intended_replacement_sha256);
  assert.notEqual(ABSENT, pin.intended_replacement_sha256);
  assert.ok(RELEASE_STAGING_SQL_KEYS.includes(KEY));
  // The runbook names the absent and intended states (derived here), the intended fingerprint and the source.
  const runbook = fs.readFileSync(path.join(ROOT, 'ops/production-sql-177-apply.md'), 'utf8');
  for (const value of [ABSENT, pin.intended_replacement_sha256, pin.source_sha256]) assert.ok(runbook.includes(value), value);
  assert.ok(runbook.includes(`\`\`\`\n${releaseStateText(KEY, releaseIntendedState(KEY, TEXT))}\n\`\`\``));
  assert.ok(runbook.includes(`\`\`\`\n${releaseStateText(KEY, {})}\n\`\`\``));
  assert.match(runbook, /\*\*Status:\*\* applied in staging \(wave 69, 2026-12-04, apply run 47235838216\); staging acceptance: the staging apply under the owner's run approval \("the SQL 177 staging apply"\); applied to production \(2026-12-04\); the production pin is retired \(`execute: false`\)\./);
  assert.ok(AUTHORIZED_STAGING_SQL.includes(pin));
  assert.equal(resolveAuthorizedMigration({ filename: pin.filename }), pin);
  assert.equal(MIGRATIONS[spec.choice], pin);
  assert.equal(packed[pin.filename], `sql/${path.basename(pin.filename)}`);
  assert.match(workflow, new RegExp(`- ${spec.choice}\\n`));
  assert.match(workflow, /node --test aws\/tests\/release-sql177-executor\.test\.mjs/);
  assert.deepEqual([...pin.function_identities], []);
  assert.deepEqual(spec.functions, []);
  assert.deepEqual(spec.predecessors, ['sql91']);
  for (const absent of ['supersedes', 'runs_before', 'refuse_after', 'production_only', 'production_noop']) assert.equal(spec[absent], undefined, absent);
  // Only SQL 116 supersedes SQL 91; SQL 104, 105, 109, 116 and 177 keep SQL 91 as their predecessor.
  assert.deepEqual(RELEASE_SQL_KEYS.filter((key) => (RELEASE_SQL_SPECS[key].supersedes || []).includes('sql91')), ['sql116']);
  assert.deepEqual(RELEASE_SQL_KEYS.filter((key) => (RELEASE_SQL_SPECS[key].predecessors || []).includes('sql91')), ['sql104', 'sql105', 'sql109', 'sql116', KEY]);
  // Nothing supersedes, refuses after or depends on SQL 177.
  assert.deepEqual(RELEASE_SQL_KEYS.filter((key) => (RELEASE_SQL_SPECS[key].supersedes || []).includes(KEY)
    || (RELEASE_SQL_SPECS[key].refuse_after || []).some((m) => m.key === KEY)
    || (RELEASE_SQL_SPECS[key].predecessors || []).includes(KEY)), []);
  // SQL 91 fingerprints only its own column and CHECK on this table (routing_last_four), not the table: SQL 177 needs no
  // supersede. No other release migration names the two columns or the two CHECKs.
  assert.equal((RELEASE_SQL_SPECS.sql91.tables || []).some((t) => t.name === TABLE), false);
  assert.deepEqual(RELEASE_SQL_SPECS.sql91.added_columns.filter((c) => c.table === TABLE).map((c) => c.column), ['routing_last_four']);
  assert.deepEqual(RELEASE_SQL_SPECS.sql91.constraints.filter((c) => c.table === TABLE).map((c) => c.name), ['payment_provider_methods_routing_last_four_check']);
  for (const key of RELEASE_SQL_KEYS.filter((k) => k !== KEY)) {
    const other = JSON.stringify(RELEASE_SQL_SPECS[key]);
    for (const name of [...NEW_COLUMNS, ACCOUNT_CHECK, ROUTING_CHECK]) assert.ok(!other.includes(name), `${key} ${name}`);
  }
  // No other file under aws/ or supabase/migrations names the columns.
  const sqlFiles = execFileSync('git', ['-C', ROOT, 'ls-files', 'aws/**/*.sql', 'supabase/migrations/*.sql'], { encoding: 'utf8' }).split('\n').filter(Boolean);
  for (const file of sqlFiles.filter((f) => f !== PINS[KEY].filename)) {
    assert.doesNotMatch(fs.readFileSync(path.join(ROOT, file), 'utf8'), /\b(account|routing)_number_ciphertext\b/, file);
  }
  // SQL 91 stays as applied: its file, pin and fingerprint are unchanged by SQL 177.
  assert.equal(releaseIntendedHash('sql91', SQL91_TEXT), PINS.sql91.intended_replacement_sha256);
  const sql91Prod = JSON.parse(fs.readFileSync(path.join(ROOT, RELEASE_SQL_SPECS.sql91.production_pin_rel), 'utf8'));
  assert.equal(sql91Prod.execute, false);
  assert.equal(sql91Prod.applied.result, 'applied');
  const prod = productionPin();
  assert.equal(prod.migration, KEY);
  assert.equal(prod.intended_replacement_sha256, pin.intended_replacement_sha256);
  assert.equal(prod.intended_post_state.fingerprint, pin.intended_replacement_sha256);
  assert.equal(prod.staging_pin_commit, pin.commit);
  assert.equal(prod.source_sha256, pin.source_sha256);
  assert.deepEqual(prod.function_identities, []);
  assert.deepEqual(prod.predecessors, ['sql91']);
  // Production pin execute-authorized (owner-approved pin change of 2026-12-04) on the staging apply from the same pre-state. Its
  // pre-state is production's own (read-only inspect SSM b53d9356): both columns and both CHECKs absent, equal to the staging pin's.
  // Then applied 2026-12-04 ("Run the SQL 177 production apply, STORE_BANK_NUMBER_CIPHERTEXT") and retired.
  assert.equal(prod.execute, false);
  assert.match(prod.authorization, /^Applied to production on 2026-12-04; execute is false again/);
  assert.equal(prod.applied.result, 'applied');
  assert.equal(prod.authorization_phrase, 'STORE_BANK_NUMBER_CIPHERTEXT');
  assert.equal(prod.expected_live_definition_sha256, prod.production_inspect.live_definition_sha256);
  assert.equal(prod.expected_live_definition_sha256, ABSENT);
  assert.equal(prod.expected_live_definition_sha256, pin.expected_live_definition_sha256);
  assert.notEqual(prod.expected_live_definition_sha256, pin.intended_replacement_sha256);
  assert.equal(prod.production_inspect.status, 'recorded');
  assert.equal(prod.staging_acceptance.ok, true);
  assert.equal(prod.staging_acceptance.reference, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/47235838216');
  assert.ok(prod.production_inspect.note.includes(ABSENT));
  assert.ok(prod.order_note.includes(ABSENT));
  assert.ok(prod.intended_post_state.note.includes(pin.intended_replacement_sha256));
  assert.ok(prod.intended_post_state.note.includes(ACCOUNT_CHECK_DEF));
  assert.ok(prod.intended_post_state.note.includes(ROUTING_CHECK_DEF));
  // The pinned commit authored the bytes.
  let bytes = null;
  try {
    bytes = execFileSync('git', ['-C', ROOT, 'show', `${pin.commit}:${pin.filename}`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  } catch {
    bytes = null;
  }
  if (bytes !== null) assert.equal(sha(bytes), pin.source_sha256, 'the pinned commit carries the pinned bytes');
});

test('reviewed file and spec: the prerequisite block, two nullable text columns and two ciphertext CHECKs; another shape, another owner or no SQL 91 refuses', () => {
  assert.equal(releaseSqlExecutableText(KEY, TEXT), TEXT);
  assert.deepEqual(releaseFunctionDefinitions(TEXT), {});
  const code = TEXT.replace(/--[^\n]*/g, '');
  const statements = code.replace(/\$([A-Za-z0-9_]*)\$[\s\S]*?\$\1\$/g, '$$body$$').replace(/'(?:[^']|'')*'/g, "'s'")
    .split(';').map((s) => s.trim()).filter(Boolean);
  assert.deepEqual(statements.map((s) => s.replace(/\s+/g, ' ')), [
    'DO $body$',
    'ALTER TABLE public.payment_provider_methods ADD COLUMN IF NOT EXISTS account_number_ciphertext text',
    'ALTER TABLE public.payment_provider_methods ADD COLUMN IF NOT EXISTS routing_number_ciphertext text',
    'DO $body$',
    "COMMENT ON COLUMN public.payment_provider_methods.account_number_ciphertext IS 's'",
    "COMMENT ON COLUMN public.payment_provider_methods.routing_number_ciphertext IS 's'",
  ]);
  assert.match(code, /RAISE EXCEPTION 'sql177_prerequisite_missing: /);
  assert.match(code, /RAISE EXCEPTION 'sql177_unexpected_column: /);
  assert.match(code, /ERRCODE = '55000'/);
  for (const forbidden of [/\bGRANT\b/i, /\bREVOKE\b/i, /ROW LEVEL SECURITY/i, /\bPOLICY\b/i, /\bDROP\b/i, /\bTRUNCATE\b/i, /\bDELETE\b/, /\bUPDATE\b/, /\bINSERT\b/, /\bTRIGGER\b/, /\bNOT NULL\b/i, /\bFUNCTION\b/i]) {
    assert.doesNotMatch(code, forbidden, String(forbidden));
  }
  assert.match(TEXT, /NOT APPLIED\./);
  assert.match(TEXT, /2026-12-03/);
  const spec = RELEASE_SQL_SPECS[KEY];
  const column = (name) => ({ table: TABLE, column: name, type: 'text', notnull: false, default: null, acl: [] });
  assert.deepEqual(spec.added_columns, NEW_COLUMNS.map(column));
  assert.deepEqual(spec.constraints, [
    { table: TABLE, name: ACCOUNT_CHECK, def: ACCOUNT_CHECK_DEF },
    { table: TABLE, name: ROUTING_CHECK, def: ROUTING_CHECK_DEF },
  ]);
  assert.deepEqual(spec.altered_relations, [TABLE]);
  assert.deepEqual(spec.prerequisites, [TABLE, `column ${TABLE}.routing_last_four`, 'role checksops', 'role authenticated']);
  for (const absent of ['column_acl', 'altered_columns', 'render', 'definer_writes', 'tables', 'policies', 'triggers', 'indexes']) {
    assert.equal(spec[absent], undefined, absent);
  }
  // The same rule as SQL 91's ein_ciphertext CHECK.
  const sql91Profiles = RELEASE_SQL_SPECS.sql91.tables.find((t) => t.name === 'public.moov_onboarding_profiles');
  assert.ok(JSON.stringify(sql91Profiles).includes("CHECK (((ein_ciphertext IS NULL) OR (ein_ciphertext ~~ 'kms:v1:%'::text)))"));
  const intended = releaseIntendedState(KEY, TEXT);
  const intendedColumn = { exists: true, type: 'text', notnull: false, default: null, acl: [] };
  assert.deepEqual(intended.columns, { [ACCOUNT]: intendedColumn, [ROUTING]: intendedColumn });
  assert.equal(releaseStateText(KEY, intended), [
    'release sql177 v1',
    `column ${ACCOUNT}: text notnull=false default=- acl=`,
    `column ${ROUTING}: text notnull=false default=- acl=`,
    `constraint ${TABLE} ${ACCOUNT_CHECK}: ${sha(ACCOUNT_CHECK_DEF)} validated=true`,
    `constraint ${TABLE} ${ROUTING_CHECK}: ${sha(ROUTING_CHECK_DEF)} validated=true`,
  ].join('\n'));
  assert.equal(releaseStateText(KEY, {}), [
    'release sql177 v1',
    `column ${ACCOUNT}: absent`,
    `column ${ROUTING}: absent`,
    `constraint ${TABLE} ${ACCOUNT_CHECK}: absent`,
    `constraint ${TABLE} ${ROUTING_CHECK}: absent`,
  ].join('\n'));
  assert.equal(releaseIntendedHash(KEY, TEXT), PINS[KEY].intended_replacement_sha256);
  // Unrelated snapshot: only the two new columns and the two new CHECKs are skipped; every other column and constraint
  // of the table stays in it.
  const scope = releaseUnrelatedScope(KEY);
  assert.deepEqual(scope.skip_columns, [ACCOUNT, ROUTING]);
  assert.deepEqual(scope.skip_not_null_columns, [ACCOUNT, ROUTING]);
  assert.deepEqual(scope.skip_constraints, [`${TABLE}.${ACCOUNT_CHECK}`, `${TABLE}.${ROUTING_CHECK}`]);
  for (const field of ['skip_relations', 'skip_policies', 'skip_functions', 'skip_triggers', 'skip_views', 'skip_indexes', 'acl_relations']) {
    assert.deepEqual(scope[field], [], field);
  }
  // Pre-conditions: absent columns or the intended ones pass; another shape refuses; the table must be owned by the
  // login and SQL 91 must be in place.
  const live = (over = {}) => ({ exists: true, type: 'text', notnull: false, default: null, acl: [], ...over });
  const absentColumns = { [ACCOUNT]: { exists: false }, [ROUTING]: { exists: false } };
  const base = { prerequisites_missing: [], predecessors_applied: true, successors_applied: [], dropped_function_callers: [], altered: { [TABLE]: { exists: true, owner_is_login: true } } };
  const pre = (over = {}) => releaseSharedPreconditionFailures(KEY, { ...base, ...over }, TEXT);
  assert.deepEqual(pre({ columns: absentColumns }), []);
  assert.deepEqual(pre({ columns: { [ACCOUNT]: live(), [ROUTING]: live() } }), []);
  for (const other of [{ type: 'character varying(64)' }, { notnull: true }, { default: "'kms:v1:'::text" }, { acl: ['checksops SELECT'] }]) {
    assert.deepEqual(pre({ columns: { ...absentColumns, [ROUTING]: live(other) } }), ['added_columns_absent_or_intended'], JSON.stringify(other));
  }
  assert.deepEqual(pre({ columns: absentColumns, altered: { [TABLE]: { exists: true, owner_is_login: false } } }), ['altered_relations_owned_by_login']);
  assert.deepEqual(pre({ columns: absentColumns, predecessors_applied: false }), ['predecessors_applied']);
  assert.ok(pre({ columns: absentColumns, prerequisites_missing: [TABLE], altered: { [TABLE]: { exists: false } } }).includes('prerequisites_present'));
  // The intended objects are the intended state; a missing column, a missing CHECK or a CHECK of another text (a
  // NOT VALID one included) is another state.
  const accountKey = `${TABLE} ${ACCOUNT_CHECK}`;
  const routingKey = `${TABLE} ${ROUTING_CHECK}`;
  assert.deepEqual(Object.keys(intended.constraints), [accountKey, routingKey]);
  assert.deepEqual(intended.constraints[accountKey], { exists: true, def: ACCOUNT_CHECK_DEF, validated: true });
  assert.deepEqual(intended.constraints[routingKey], { exists: true, def: ROUTING_CHECK_DEF, validated: true });
  const full = { columns: { [ACCOUNT]: live(), [ROUTING]: live() }, constraints: { ...intended.constraints } };
  assert.equal(releaseStateHash(KEY, full), PINS[KEY].intended_replacement_sha256);
  for (const other of [
    { ...full, columns: { [ACCOUNT]: live() } },
    { ...full, constraints: { [accountKey]: intended.constraints[accountKey] } },
    { ...full, constraints: { ...full.constraints, [routingKey]: { exists: true, def: "CHECK ((routing_number_ciphertext IS NOT NULL))", validated: true } } },
    { ...full, constraints: { ...full.constraints, [routingKey]: { ...intended.constraints[routingKey], validated: false } } },
  ]) {
    assert.notEqual(releaseStateHash(KEY, other), PINS[KEY].intended_replacement_sha256, JSON.stringify(other.constraints));
  }
  // Post-conditions: the intended fingerprint (the rest is the unrelated snapshot's), the table still the login's.
  const pin = PINS[KEY];
  const owned = { altered: { [TABLE]: { exists: true, owner_is_login: true } }, ...full };
  assert.deepEqual(releaseSharedPostconditionFailures(KEY, owned, { ...owned, live_definition_sha256: pin.intended_replacement_sha256 }, pin), []);
  assert.deepEqual(releaseSharedPostconditionFailures(KEY, owned, { ...owned, live_definition_sha256: 'f'.repeat(64) }, pin), ['intended_state']);
});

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
  const fx = await releaseFixture(pg, prefix, port);
  try {
    await fn(fx);
  } finally {
    await fx.close();
  }
}

test('PostgreSQL 16: SQL 177 through the executor: refused before SQL 91, the absent state as derived, pending and drift refused, one apply on the intended fingerprint, then refused as in place; SQL 91 stays applied and SQL 116 applies after it', { timeout: 600000 }, async (t) => withPg(t, 'pg-sql177-exec-', 59277, async ({ admin, connectAs }) => {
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
  const constraints = async () => (await admin.query(`SELECT conname AS name, pg_catalog.pg_get_constraintdef(oid) AS def, convalidated AS validated
    FROM pg_catalog.pg_constraint WHERE conrelid = $1::regclass ORDER BY conname`, [TABLE])).rows;
  /** SQL 91 as the release engine reads it (its own fingerprint, and whether it counts as applied for SQL 105 and SQL 177). */
  const sql91 = async () => {
    const client = await connectAs('checksops_admin');
    try {
      await client.query('BEGIN READ ONLY');
      const own = (await readReleaseSqlState(client, 'sql91', { counts: false })).details;
      const sql105 = (await readReleaseSqlState(client, 'sql105', { counts: false })).details;
      const sql177 = (await readReleaseSqlState(client, KEY, { counts: false })).details;
      await client.query('ROLLBACK');
      return { own: own.live_definition_sha256, for105: sql105.predecessors, for177: sql177.predecessors };
    } finally {
      await client.end();
    }
  };

  // Before SQL 91: the table and the predecessor are missing, so SQL 177 refuses.
  const early = await inspect();
  assert.deepEqual(early.release_sql_inspect.predecessors, { sql91: false });
  assert.ok(early.precondition_failures.includes('predecessors_applied'));
  assert.ok(early.precondition_failures.includes('prerequisites_present'));
  assert.equal((await apply(early.live_definition_sha256)).ok, false);
  const owner = await connectAs('checksops_admin');
  try {
    await owner.query(SQL91_TEXT);
  } finally {
    await owner.end();
  }
  assert.equal((await sql91()).own, PINS.sql91.intended_replacement_sha256);

  // The absent state, read back as derived (the value the runbook and both pins expect).
  const r = await inspect();
  assert.deepEqual(r.precondition_failures, [], JSON.stringify(r.release_sql_inspect));
  assert.deepEqual(r.release_sql_inspect.predecessors, { sql91: true });
  assert.equal(r.already_applied, false);
  assert.equal(r.live_definition_sha256, ABSENT);
  const beforeColumns = await columns();
  const beforeConstraints = await constraints();
  for (const name of NEW_COLUMNS) assert.equal(beforeColumns.some((c) => c.name === name), false, name);
  // The committed staging pin is authorized on exactly this pre-state (wave 69, read-live run 47222044244).
  assert.equal(r.pin_executable, true);
  assert.equal(r.apply_preconditions_met, true);
  // A pending pin cannot apply: a pending copy of the committed pin with the pre-state.
  const pendingCopy = pendingPin({ ...PINS[KEY], expected_live_definition_sha256: r.live_definition_sha256 });
  const pending = await handlerFor(connect, { pins: { [KEY]: pendingCopy } })(releaseEvent({ pin: pendingCopy, expected_live_definition_sha256: r.live_definition_sha256 }));
  assert.equal(pending.ok, false);
  // Drift between the recorded pre-state and the apply refuses.
  await admin.query(`ALTER TABLE ${TABLE} ADD COLUMN routing_number_ciphertext character varying(64)`);
  assert.equal((await apply(r.live_definition_sha256)).code, CODES.DEPLOYMENT_COLLISION);
  await admin.query(`ALTER TABLE ${TABLE} DROP COLUMN routing_number_ciphertext`);

  const applied = await apply(r.live_definition_sha256);
  assert.equal(applied.ok, true, JSON.stringify(applied));
  assert.equal(applied.details.receipt.before_hash, ABSENT);
  assert.equal(applied.details.receipt.after_hash, PINS[KEY].intended_replacement_sha256);
  const after = await inspect();
  assert.equal(after.already_applied, true);
  assert.equal(after.live_definition_sha256, PINS[KEY].intended_replacement_sha256);
  assert.deepEqual(after.precondition_failures, []);
  // Exactly two nullable text columns without a default and two validated CHECKs were added; everything else is unchanged.
  const nowColumns = await columns();
  assert.deepEqual(nowColumns.filter((c) => !NEW_COLUMNS.includes(c.name)), beforeColumns);
  assert.deepEqual(nowColumns.filter((c) => NEW_COLUMNS.includes(c.name)), NEW_COLUMNS.map((name) => ({ name, type: 'text', notnull: false, hasdef: false })));
  const nowConstraints = await constraints();
  assert.deepEqual(nowConstraints.filter((c) => ![ACCOUNT_CHECK, ROUTING_CHECK].includes(c.name)), beforeConstraints);
  assert.deepEqual(nowConstraints.filter((c) => [ACCOUNT_CHECK, ROUTING_CHECK].includes(c.name)), [
    { name: ACCOUNT_CHECK, def: ACCOUNT_CHECK_DEF, validated: true },
    { name: ROUTING_CHECK, def: ROUTING_CHECK_DEF, validated: true },
  ]);
  assert.equal((await apply(r.live_definition_sha256)).code, CODES.UNRELATED_MUTATION);
  // SQL 91's own fingerprint is unchanged (it covers only routing_last_four and its CHECK on this table), so it still
  // counts as applied: for SQL 177 itself and for SQL 105 (and SQL 104, 109 and 116 alike).
  const state91 = await sql91();
  assert.equal(state91.own, PINS.sql91.intended_replacement_sha256);
  assert.deepEqual(state91.for105, { sql91: true });
  assert.deepEqual(state91.for177, { sql91: true });
  // Production order is SQL 116 first; here SQL 116 still applies after SQL 177, and SQL 177 stays in place.
  const r116 = await inspect('sql116');
  assert.deepEqual(r116.precondition_failures, [], JSON.stringify(r116.release_sql_inspect));
  const owner116 = await connectAs('checksops_admin');
  try {
    await owner116.query(SQL116_TEXT);
  } finally {
    await owner116.end();
  }
  assert.equal((await inspect('sql116')).already_applied, true);
  const again = await inspect();
  assert.equal(again.already_applied, true);
  assert.equal(again.live_definition_sha256, PINS[KEY].intended_replacement_sha256);
  assert.deepEqual(again.release_sql_inspect.predecessors, { sql91: true });
}));
