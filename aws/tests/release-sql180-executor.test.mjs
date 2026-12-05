/**
 * SQL 180 (aws/workflows/sql/180_push_notification_names.sql) in the staging guarded executor, on the release engine shared
 * with SQL 90-179 (scripts/deployment-guard/lib/release-sql-state.mjs). Phone notifications lead with the name.
 * Owner 2026-12-05: "Can you just have the customer name, Jon Smith? I don't want that subject line or any line to get
 * dragged out longer than it needs to be. ... if money has been received to your wallet, the subject line should show the
 * partner's name who sent you money, if an invoice was paid, it should show the business name or customer name who paid
 * the invoice."
 * release-sql90-97-executor.test.mjs runs what every release key shares (SQL 180 included); this file covers what is new:
 *
 *   - the pin: staging-authorized (wave 72) from staging read-live run 47524338492, code-derived, selectable, packed, in step with the production pin (applied 2026-12-05 from production's own pre-state, retired); predecessor SQL 176,
 *     supersedes SQL 176 (its five push trigger functions replaced in place), with superseded_intended_sha256.sql176
 *     derived from the two files (SQL 176's state with SQL 180's five functions);
 *   - the file and spec: nine functions with their attributes and ACLs (owner EXECUTE only), the five replacements with
 *     SQL 176's attributes and ACL, one AFTER trigger on moov_invoices; no other release migration defines the new
 *     objects and only SQL 176 the five replaced functions; the expected pre-state derived from SQL 176's bytes;
 *   - on PostgreSQL 16 (SQL 171 and SQL 176 applied as the owner, default privileges granting new tables to checksops
 *     and authenticated): the pre-state read back as derived; a pending pin, drift and an unowned moov_invoices cannot
 *     apply; one apply through the executor reaches the intended fingerprint, then is refused as already in place; SQL
 *     176 still reads applied, now through SQL 180, and only while its other objects match; a drifted function grant or
 *     a disabled trigger is not intended; a re-run of the bytes keeps the fingerprint.
 * The behavior is aws/tests/sql180-push-notification-names-pg.test.mjs.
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
  AUTHORIZED_SQL180_PUSH_NOTIFICATION_NAMES,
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

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '../..');
const NOW = '2026-12-05T12:00:00.000Z';
const KEY = 'sql180';
const OWNER_ONLY = ['owner EXECUTE'];
// identity -> [result as pg_get_function_result renders it, language, volatility, SECURITY DEFINER]
const FUNCTIONS = Object.freeze({
  'public.aws_push_short_name(text)': ['text', 'sql', 'i', false],
  'public.aws_push_insured_from_payee_line(text)': ['text', 'plpgsql', 'i', false],
  'public.aws_push_check_customer(uuid)': ['text', 'sql', 's', false],
  'public.aws_push_on_endorsement_signed()': ['trigger', 'plpgsql', 'v', true],
  'public.aws_push_on_signer_signed()': ['trigger', 'plpgsql', 'v', true],
  'public.aws_push_on_transfer_status()': ['trigger', 'plpgsql', 'v', true],
  'public.aws_push_on_check_message()': ['trigger', 'plpgsql', 'v', true],
  'public.aws_push_on_shared_check_message()': ['trigger', 'plpgsql', 'v', true],
  'public.aws_push_on_invoice_paid()': ['trigger', 'plpgsql', 'v', true],
});
const FNS = Object.keys(FUNCTIONS);
/** SQL 176's five trigger functions, replaced in place (with the table each one's trigger is on). */
const REPLACED = Object.freeze({
  'public.aws_push_on_endorsement_signed()': 'check_endorsements',
  'public.aws_push_on_signer_signed()': 'signature_signers',
  'public.aws_push_on_transfer_status()': 'payment_transfers',
  'public.aws_push_on_check_message()': 'check_messages',
  'public.aws_push_on_shared_check_message()': 'shared_check_messages',
});
const NEW_FNS = FNS.filter((fn) => !Object.hasOwn(REPLACED, fn));
const INVOICES = 'public.moov_invoices';
const TRIGGER = 'aws_push_invoice_paid';
const TRIGGER_DEF = `CREATE TRIGGER ${TRIGGER} AFTER INSERT OR UPDATE OF status ON ${INVOICES} FOR EACH ROW EXECUTE FUNCTION public.aws_push_on_invoice_paid()`;
const DEFINER_READS = ['public.check_intake_items', 'public.claims', 'public.check_payees', 'public.signature_requests', 'public.tenants', 'public.shared_checks'];
const sha = (text) => createHash('sha256').update(text).digest('hex');
const TEXT = fs.readFileSync(path.join(ROOT, PINS[KEY].filename), 'utf8');
const SQL176 = fs.readFileSync(path.join(ROOT, PINS.sql176.filename), 'utf8');
/** The pre-state both databases are expected to have: SQL 176's five trigger functions, the new objects absent. */
const SQL176_STATE = releaseIntendedState('sql176', SQL176);
const PRE_STATE = Object.freeze({ functions: Object.fromEntries(Object.keys(REPLACED).map((fn) => [fn, SQL176_STATE.functions[fn]])) });
const PRE = releaseStateHash(KEY, PRE_STATE);
/** SQL 176 after SQL 180: every object of its own as its file renders it, the five replaced functions as SQL 180's. */
function sql176After() {
  const state = releaseIntendedState('sql176', SQL176);
  for (const [identity, fn] of Object.entries(releaseIntendedState(KEY, TEXT).functions)) {
    if (Object.hasOwn(state.functions, identity)) state.functions[identity] = fn;
  }
  return releaseStateHash('sql176', state);
}
const FILES = Object.freeze(Object.fromEntries(RELEASE_SQL_KEYS.map((key) => [key, path.join(ROOT, PINS[key].filename)])));
const READ_ONLY_STATEMENT_RE = /^\s*(SELECT|WITH|SAVEPOINT|RELEASE|ROLLBACK|BEGIN READ ONLY)\b/i;
const productionPin = () => JSON.parse(fs.readFileSync(path.join(ROOT, RELEASE_SQL_SPECS[KEY].production_pin_rel), 'utf8'));

// Default privileges that grant new tables to checksops and authenticated (as in SQL 176's executor test): SQL 180
// creates no table, and its functions keep only the owner's EXECUTE.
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
  process.env.SQL_EXECUTOR_CONSUMED_PATH = path.join(os.tmpdir(), `sql180-exec-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.json`);
  process.env.EXECUTOR_IDENTITY = 'checksops-staging-guarded-sql-executor';
  return createHandler({ connect, now: () => Date.parse(NOW), releaseSqlFiles: FILES, releaseSqlPins: { ...PINS, ...pins } });
}

test('pin: SQL 180 staging-authorized from its read-live, code-derived, selectable, packed, in step with the applied and retired production pin; predecessor SQL 176, supersedes SQL 176; the derived pre-state', () => {
  const pin = PINS[KEY];
  const spec = RELEASE_SQL_SPECS[KEY];
  const packed = Object.fromEntries(EXECUTOR_PACK_MEMBERS);
  const workflow = fs.readFileSync(path.join(ROOT, '.github/workflows/guarded-staging-sql-executor.yml'), 'utf8');
  assert.equal(AUTHORIZED_SQL180_PUSH_NOTIFICATION_NAMES, pin);
  assert.equal(pin.filename, 'aws/workflows/sql/180_push_notification_names.sql');
  assert.equal(pin.migration_id, '180_push_notification_names');
  assert.equal(spec.choice, 'sql180-push-notification-names');
  assert.doesNotMatch(spec.choice, /production/);
  assert.equal(sha(TEXT), pin.source_sha256);
  // Staging apply authorized (owner approved 2026-12-05) from staging read-live run 47524338492: already_applied false,
  // precondition_failures [], predecessors { sql176: true }. It read the derived pre-state (SQL 176's five functions).
  assertStagingPinState(assert, KEY, pin);
  assert.equal(pin.execute, true);
  assert.equal(pin.authorization, 'Owner approved 2026-12-05: staging apply (wave 72) from staging read-live run 47524338492');
  assert.equal(pin.expected_live_definition_sha256, PRE);
  assert.equal(pin.expected_live_definition_sha256, '9436ee7a5e6ac38de064cc7bc5ee40767d197b2d22986c46be602ffe50af33aa');
  assert.match(fs.readFileSync(path.join(ROOT, 'ops/production-sql-180-apply.md'), 'utf8'), /read-live \(2026-12-05\)\.\*\* Run 47524338492/);
  assert.equal(releaseIntendedHash(KEY, TEXT), pin.intended_replacement_sha256);
  assert.notEqual(PRE, pin.intended_replacement_sha256);
  assert.notEqual(PRE, releaseStateHash(KEY, {}), 'the pre-state is SQL 176\'s five functions, not absent ones');
  assert.ok(RELEASE_STAGING_SQL_KEYS.includes(KEY));
  // SQL 176 after SQL 180: every object of its own, with the five trigger functions as SQL 180 renders them. SQL 176's
  // own intended value names its own text and is another state.
  assert.deepEqual(Object.keys(pin.superseded_intended_sha256), ['sql176']);
  assert.equal(sql176After(), pin.superseded_intended_sha256.sql176);
  assert.equal(releaseSupersededIntendedHash('sql176', SQL176, KEY, TEXT), pin.superseded_intended_sha256.sql176);
  assert.notEqual(pin.superseded_intended_sha256.sql176, releaseIntendedHash('sql176', SQL176));
  assert.equal(releaseIntendedHash('sql176', SQL176), PINS.sql176.intended_replacement_sha256);
  // The runbook names the pre-state and intended state (derived here), the fingerprints and the source.
  const runbook = fs.readFileSync(path.join(ROOT, 'ops/production-sql-180-apply.md'), 'utf8');
  for (const value of [PRE, pin.intended_replacement_sha256, pin.source_sha256, pin.superseded_intended_sha256.sql176,
    PINS.sql176.intended_replacement_sha256]) {
    assert.ok(runbook.includes(value), value);
  }
  assert.ok(runbook.includes(`\`\`\`\n${releaseStateText(KEY, releaseIntendedState(KEY, TEXT))}\n\`\`\``));
  assert.ok(runbook.includes(`\`\`\`\n${releaseStateText(KEY, PRE_STATE)}\n\`\`\``));
  assert.match(runbook, /\*\*Status:\*\*\ applied\ in\ staging\ \(wave\ 72,\ 2026\-12\-05,\ apply\ run\ 47526366357\);\ staging\ acceptance:\ the\ staging\ apply\ under\ the\ owner's\ run\ approval\ \("Proceed\ with\ the\ SQL\ 180\ staging\ steps"\);\ applied\ to\ production\ \(2026\-12\-05\);\ the\ production\ pin\ is\ retired\ \(`execute:\ false`\)\./);
  assert.ok(AUTHORIZED_STAGING_SQL.includes(pin));
  assert.equal(resolveAuthorizedMigration({ filename: pin.filename }), pin);
  assert.equal(MIGRATIONS[spec.choice], pin);
  assert.equal(packed[pin.filename], `sql/${path.basename(pin.filename)}`);
  assert.match(workflow, new RegExp(`- ${spec.choice}\\n`));
  assert.match(workflow, /node --test aws\/tests\/release-sql180-executor\.test\.mjs/);
  assert.deepEqual([...pin.function_identities], FNS);
  assert.deepEqual(spec.functions.map((fn) => fn.identity), FNS);
  assert.deepEqual(spec.predecessors, ['sql176']);
  assert.deepEqual(spec.supersedes, ['sql176']);
  for (const absent of ['runs_before', 'refuse_after', 'production_only', 'production_noop']) assert.equal(spec[absent], undefined, absent);
  // SQL 180 and SQL 181 (its aws_push_outbox_claim, none of SQL 180's objects) supersede SQL 176; no refuse_after is
  // added to SQL 176 (re-running it only puts back its own text); nothing supersedes or refuses after SQL 180, and only
  // SQL 181 depends on it (aws_push_short_name, aws_push_insured_from_payee_line; release-sql181-executor.test.mjs).
  assert.deepEqual(RELEASE_SQL_KEYS.filter((key) => (RELEASE_SQL_SPECS[key].supersedes || []).includes('sql176')), [KEY, 'sql181']);
  assert.equal(RELEASE_SQL_SPECS.sql176.refuse_after, undefined);
  assert.deepEqual(RELEASE_SQL_KEYS.filter((key) => (RELEASE_SQL_SPECS[key].supersedes || []).includes(KEY)
    || (RELEASE_SQL_SPECS[key].refuse_after || []).some((m) => m.key === KEY)), []);
  assert.deepEqual(RELEASE_SQL_KEYS.filter((key) => (RELEASE_SQL_SPECS[key].predecessors || []).includes(KEY)), ['sql181']);
  // No release migration but SQL 176 defines the five replaced functions; none defines the new ones or the trigger.
  for (const key of RELEASE_SQL_KEYS.filter((k) => k !== KEY)) {
    const other = RELEASE_SQL_SPECS[key];
    const touched = [...(other.functions || []).map((fn) => fn.identity), ...(other.dropped_functions || []), ...(other.acl_functions || []).map((fn) => fn.identity)];
    for (const fn of Object.keys(REPLACED)) assert.ok(!touched.includes(fn) || key === 'sql176', `${key} ${fn}`);
    for (const fn of NEW_FNS) assert.ok(!touched.includes(fn), `${key} ${fn}`);
    assert.ok(!(other.triggers || []).some((tr) => tr.name === TRIGGER), `${key} ${TRIGGER}`);
  }
  // No other file under aws/ or supabase/migrations defines a function of this file.
  const sqlFiles = execFileSync('git', ['-C', ROOT, 'ls-files', 'aws/**/*.sql', 'supabase/migrations/*.sql'], { encoding: 'utf8' }).split('\n').filter(Boolean);
  for (const fn of FNS) {
    const name = /^public\.([a-z0-9_]+)\(/.exec(fn)[1];
    const definers = sqlFiles.filter((file) => new RegExp(`CREATE\\s+(?:OR\\s+REPLACE\\s+)?FUNCTION\\s+public\\.${name}\\s*\\(`, 'i').test(fs.readFileSync(path.join(ROOT, file), 'utf8')));
    assert.deepEqual(definers.filter((file) => file !== PINS[KEY].filename), Object.hasOwn(REPLACED, fn) ? [PINS.sql176.filename] : [], name);
  }
  const prod = productionPin();
  assert.equal(prod.migration, KEY);
  assert.equal(prod.intended_replacement_sha256, pin.intended_replacement_sha256);
  assert.equal(prod.intended_post_state.fingerprint, pin.intended_replacement_sha256);
  assert.equal(prod.staging_pin_commit, pin.commit);
  assert.equal(prod.source_sha256, pin.source_sha256);
  assert.deepEqual(prod.function_identities, [...pin.function_identities]);
  assert.deepEqual(prod.predecessors, ['sql176']);
  // Production pin execute-authorized (owner-approved pin change of 2026-12-05) on the staging apply from the same pre-state. Its
  // pre-state is production's own (read-only inspect SSM d17e9aed): SQL 176's five trigger functions, the four new functions and the
  // trigger absent, equal to the staging pin's.
  // Then applied 2026-12-05 ("Run the SQL 180 production apply, NAME_PUSH_NOTIFICATIONS") and retired.
  assert.equal(prod.execute, false);
  assert.match(prod.authorization, /^Applied to production on 2026-12-05; execute is false again/);
  assert.equal(prod.applied.result, 'applied');
  assert.equal(prod.authorization_phrase, 'NAME_PUSH_NOTIFICATIONS');
  assert.equal(prod.expected_live_definition_sha256, prod.production_inspect.live_definition_sha256);
  assert.equal(prod.expected_live_definition_sha256, PRE);
  assert.equal(prod.expected_live_definition_sha256, pin.expected_live_definition_sha256);
  assert.notEqual(prod.expected_live_definition_sha256, pin.intended_replacement_sha256);
  assert.equal(prod.production_inspect.status, 'recorded');
  assert.equal(prod.staging_acceptance.ok, true);
  assert.equal(prod.staging_acceptance.reference, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/47526366357');
  assert.ok(prod.production_inspect.note.includes(PRE));
  assert.ok(prod.order_note.includes(PRE));
  assert.ok(prod.order_note.includes(pin.superseded_intended_sha256.sql176));
  assert.ok(prod.intended_post_state.note.includes(pin.intended_replacement_sha256));
  // SQL 176's pins are as applied and retired; this change does not touch them.
  assert.equal(PINS.sql176.execute, true, 'the staging sql176 pin as committed');
  const sql176 = JSON.parse(fs.readFileSync(path.join(ROOT, RELEASE_SQL_SPECS.sql176.production_pin_rel), 'utf8'));
  assert.equal(sql176.execute, false);
  assert.equal(sql176.applied.result, 'applied');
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

test('reviewed file and spec: nine functions (the five replacements with SQL 176\'s attributes and ACL), owner EXECUTE only, one trigger on moov_invoices; no other object', () => {
  assert.equal(releaseSqlExecutableText(KEY, TEXT), TEXT);
  const defs = releaseFunctionDefinitions(TEXT);
  const old = releaseFunctionDefinitions(SQL176);
  assert.deepEqual(Object.keys(defs), FNS.map((fn) => /^public\.([a-z0-9_]+)\(/.exec(fn)[1]));
  for (const fn of FNS) {
    const name = /^public\.([a-z0-9_]+)\(/.exec(fn)[1];
    const [, language, volatility, definer] = FUNCTIONS[fn];
    assert.equal(defs[name].language, language, name);
    assert.equal(defs[name].volatility, volatility, name);
    assert.equal(defs[name].security_definer, definer, name);
    assert.deepEqual([...defs[name].config].sort(), definer ? ['row_security=off', 'search_path=public'] : ['search_path=public'], name);
    if (Object.hasOwn(REPLACED, fn)) {
      // SQL 176's attributes; a new body.
      for (const field of ['language', 'volatility', 'security_definer']) assert.equal(defs[name][field], old[name][field], `${name} ${field}`);
      assert.deepEqual([...defs[name].config].sort(), [...old[name].config].sort(), name);
      assert.notEqual(defs[name].prosrc, old[name].prosrc, name);
    }
  }
  for (const code55000 of ['sql180_prerequisite_missing', 'sql180_unexpected_trigger']) {
    assert.match(TEXT, new RegExp(`RAISE EXCEPTION '${code55000}`), code55000);
  }
  // Outside the dollar-quoted bodies: one DO block, the nine functions and the one trigger, the REVOKEs from PUBLIC and
  // DROP TRIGGER IF EXISTS before the CREATE; no table, column, policy or grant.
  const code = TEXT.replace(/--[^\n]*/g, '');
  const outside = code.replace(/\$([A-Za-z0-9_]*)\$[\s\S]*?\$\1\$/g, '$$body$$');
  const bare = outside.replace(/'(?:[^']|'')*'/g, "''");
  assert.equal([...outside.matchAll(/\bDO\s+\$/g)].length, 1);
  assert.deepEqual([...outside.matchAll(/\bCREATE\s+(?:OR\s+REPLACE\s+)?(?:UNIQUE\s+)?(TABLE|INDEX|FUNCTION|POLICY|TRIGGER|VIEW)\s+(?:IF\s+NOT\s+EXISTS\s+)?(\S+?)(?:\(|\s)/gi)].map((m) => `${m[1].toUpperCase()} ${m[2]}`), [
    ...FNS.map((fn) => `FUNCTION ${fn.replace(/\(.*$/, '')}`), `TRIGGER ${TRIGGER}`,
  ]);
  assert.deepEqual([...outside.matchAll(/\bALTER\s+TABLE\b/gi)], []);
  assert.deepEqual([...bare.matchAll(/\b(GRANT|REVOKE)\s+[^;]+;/gi)].map((m) => m[0].replace(/\s+/g, ' ')), FNS.map((fn) => `REVOKE ALL ON FUNCTION ${fn} FROM PUBLIC;`));
  assert.deepEqual([...bare.matchAll(/\bDROP\s+[^;]+;/gi)].map((m) => m[0].replace(/\s+/g, ' ')), [`DROP TRIGGER IF EXISTS ${TRIGGER} ON ${INVOICES};`]);
  for (const forbidden of [/\bPOLICY\b/i, /\bFORCE\b/i, /\bBEGIN\s*;/i, /\bCOMMIT\b/i, /\bTRUNCATE\b/i, /ADD COLUMN/i, /ALTER COLUMN/i, /\bSECURITY\s+INVOKER\b/i, /\bGRANT\b/i]) {
    assert.doesNotMatch(bare, forbidden, String(forbidden));
  }
  // No direct row write: every notification goes through SQL 176's aws_push_enqueue.
  assert.deepEqual([...code.matchAll(/\b(INSERT\s+INTO|UPDATE|DELETE\s+FROM)\s+(public\.\w+)/gi)], []);
  // Each trigger function catches every error (a WARNING, never the write's failure).
  for (const [fn, table] of [...Object.entries(REPLACED), ['public.aws_push_on_invoice_paid()', 'moov_invoices']]) {
    const body = defs[/^public\.([a-z0-9_]+)\(/.exec(fn)[1]].prosrc;
    assert.match(body, /EXCEPTION WHEN OTHERS THEN\n\s+RAISE WARNING 'sql180_push_enqueue_failed: /, fn);
    assert.ok(body.includes(`sql180_push_enqueue_failed: ${table} %`), fn);
  }

  const spec = RELEASE_SQL_SPECS[KEY];
  assert.deepEqual(spec.functions, FNS.map((identity) => ({ identity, acl: OWNER_ONLY })));
  // The five replacements keep SQL 176's ACL.
  for (const fn of Object.keys(REPLACED)) assert.deepEqual(RELEASE_SQL_SPECS.sql176.functions.find((f) => f.identity === fn).acl, OWNER_ONLY, fn);
  for (const name of ['public.push_outbox', 'public.aws_push_enqueue(text, text, uuid, uuid, uuid, text, text, jsonb, text, uuid, text)',
    'public.aws_push_money_text(bigint)', 'public.aws_push_actor()', ...Object.keys(REPLACED)]) {
    assert.ok(spec.prerequisites.includes(name), name);
  }
  // Every table and column prerequisite is one the file's own check names.
  const values = TEXT.slice(TEXT.indexOf('SELECT * FROM (VALUES'), TEXT.indexOf(') AS v(tbl, col)'));
  const named = new Set([...values.matchAll(/\('([a-z_]+)', '([a-z_]+)'\)/g)].map((m) => `${m[1]}.${m[2]}`));
  assert.equal(named.size, 54);
  assert.deepEqual(spec.prerequisites.filter((p) => p.startsWith('column ')).map((p) => p.replace(/^column public\./, '')).sort(), [...named].sort());
  const tables = spec.prerequisites.filter((p) => /^public\.[a-z_]+$/.test(p)).map((p) => p.replace(/^public\./, ''));
  assert.deepEqual(tables.filter((t) => t !== 'push_outbox').sort(), [...new Set([...named].map((n) => n.split('.')[0]))].sort());
  assert.deepEqual(spec.triggers, [{ table: INVOICES, name: TRIGGER, def: TRIGGER_DEF }]);
  assert.deepEqual(spec.altered_relations, [INVOICES]);
  assert.deepEqual(spec.definer_writes, DEFINER_READS);
  for (const kind of ['tables', 'policies', 'table_privileges', 'column_acl', 'acl_functions', 'dropped_functions', 'views', 'indexes', 'added_columns', 'constraints', 'dropped_triggers', 'altered_columns', 'counts', 'extra_preconditions', 'render']) {
    assert.equal(spec[kind], undefined, kind);
  }
  const scope = releaseUnrelatedScope(KEY);
  assert.deepEqual(scope.skip_functions, FNS);
  assert.deepEqual(scope.skip_triggers, [`${INVOICES}.${TRIGGER}`]);
  for (const field of ['acl_relations', 'skip_relations', 'skip_columns', 'skip_constraints', 'skip_not_null_columns', 'skip_policies', 'skip_views', 'skip_indexes']) {
    assert.deepEqual(scope[field], [], field);
  }
  const intended = releaseIntendedState(KEY, TEXT);
  for (const fn of FNS) {
    assert.equal(intended.functions[fn].result, FUNCTIONS[fn][0], fn);
    assert.deepEqual(intended.functions[fn].acl, OWNER_ONLY, fn);
  }
  const text = releaseStateText(KEY, intended);
  assert.match(text, /^release sql180 v1\n/);
  assert.match(text, new RegExp(`\\ntrigger public\\.moov_invoices ${TRIGGER}: enabled=O def=${sha(TRIGGER_DEF)}$`));
  assert.equal(releaseStateText(KEY, {}), ['release sql180 v1', ...FNS.map((fn) => `function ${fn}: absent`), `trigger ${INVOICES} ${TRIGGER}: absent`].join('\n'));
  // The pre-state: SQL 176's five, rendered exactly as SQL 176's own state renders them.
  const preText = releaseStateText(KEY, PRE_STATE);
  const sql176Text = releaseStateText('sql176', SQL176_STATE);
  for (const fn of Object.keys(REPLACED)) {
    const line = preText.split('\n').find((l) => l.startsWith(`function ${fn}: `));
    assert.ok(sql176Text.split('\n').includes(line), fn);
  }
  for (const fn of NEW_FNS) assert.ok(preText.includes(`function ${fn}: absent`), fn);
  // Pre-conditions: the prerequisites, SQL 176 applied, moov_invoices owned by the login, the definer reaching the tables
  // it reads past RLS; present functions owned by the login with no EXECUTE grant the file neither keeps nor revokes.
  const base = {
    prerequisites_missing: [], predecessors_applied: true, successors_applied: [], dropped_function_callers: [],
    altered: { [INVOICES]: { exists: true, owner_is_login: true } },
    definer: Object.fromEntries(DEFINER_READS.map((t) => [t, true])),
  };
  const pre = (over = {}) => releaseSharedPreconditionFailures(KEY, { ...base, ...over }, TEXT);
  assert.deepEqual(pre(), []);
  assert.deepEqual(pre({ prerequisites_missing: ['public.push_outbox'] }), ['prerequisites_present']);
  assert.deepEqual(pre({ predecessors_applied: false }), ['predecessors_applied']);
  assert.deepEqual(pre({ altered: { [INVOICES]: { exists: true, owner_is_login: false } } }), ['altered_relations_owned_by_login']);
  assert.deepEqual(pre({ definer: { ...base.definer, 'public.claims': false } }), ['definer_can_write_relations']);
  const replaced = 'public.aws_push_on_transfer_status()';
  const fnRow = (over) => ({ functions: { [replaced]: { ...PRE_STATE.functions[replaced], exists: true, owner_is_login: true, ...over } } });
  assert.deepEqual(pre(fnRow({})), []);
  assert.deepEqual(pre(fnRow({ owner_is_login: false })), ['functions_owned_by_login']);
  assert.deepEqual(pre(fnRow({ acl: [...OWNER_ONLY, 'authenticated EXECUTE'] })), ['function_acl_replaceable']);
  assert.deepEqual(pre(fnRow({ acl: [...OWNER_ONLY, 'PUBLIC EXECUTE'] })), []);
  assert.deepEqual(pre(fnRow({ result: 'void' })), ['function_results_match']);
});

test('PostgreSQL 16, default privileges on: SQL 180 through the executor: the pre-state as derived, a pending pin, drift and an unowned moov_invoices cannot apply, one apply on the intended fingerprint, then already in place; SQL 176 reads applied through SQL 180; drifted grants or a disabled trigger are not intended', { timeout: 600000 }, async (t) => {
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
  const fx = await releaseFixture(pg, 'pg-sql180-exec-', 61860, { extra: [SQL176_SCHEMA, SQL180_SCHEMA] });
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
    const bodyOf = async (identity) => (await admin.query('SELECT p.prosrc FROM pg_catalog.pg_proc p WHERE p.oid = pg_catalog.to_regprocedure($1)', [identity])).rows[0]?.prosrc ?? null;
    const created = async () => (await admin.query(`SELECT (SELECT count(*)::int FROM pg_catalog.pg_proc WHERE proname IN
      ('aws_push_short_name', 'aws_push_insured_from_payee_line', 'aws_push_check_customer', 'aws_push_on_invoice_paid')) AS fns,
      (SELECT count(*)::int FROM pg_catalog.pg_trigger WHERE tgname = '${TRIGGER}') AS triggers`)).rows[0];
    const old = releaseFunctionDefinitions(SQL176);
    const defs = releaseFunctionDefinitions(TEXT);

    // Without SQL 176: its outbox and functions are prerequisites and SQL 176 is the predecessor.
    await applySql171(connectAs);
    const before176 = await inspect();
    assert.ok(before176.release_sql_inspect.prerequisites_missing.includes('public.push_outbox'));
    assert.deepEqual(before176.release_sql_inspect.predecessors, { sql176: false });
    assert.ok(before176.precondition_failures.includes('predecessors_applied'));
    await applySql176(connectAs);
    assert.equal((await inspect('sql176')).already_applied, true);
    await admin.query(DEFAULT_PRIVILEGES);

    // SQL 176's five trigger functions, the new functions and the trigger absent: the derived pre-state.
    const r = await inspect();
    assert.deepEqual(r.precondition_failures, [], JSON.stringify(r.release_sql_inspect));
    assert.deepEqual(r.release_sql_inspect.prerequisites_missing, []);
    assert.deepEqual(r.release_sql_inspect.predecessors, { sql176: true });
    assert.equal(r.already_applied, false);
    assert.deepEqual(r.release_sql_inspect.functions.map((row) => row.state), FNS.map((fn) => (Object.hasOwn(REPLACED, fn) ? 'different' : 'absent')));
    assert.equal(r.live_definition_sha256, PRE, 'the live pre-state equals the one derived from SQL 176\'s bytes');
    for (const fn of Object.keys(REPLACED)) assert.equal(await bodyOf(fn), old[/^public\.([a-z0-9_]+)\(/.exec(fn)[1]].prosrc, fn);
    // The committed staging pin is authorized on exactly this pre-state (wave 72, read-live run 47524338492).
    assert.equal(r.pin_executable, true);
    assert.equal(r.apply_preconditions_met, true);
    // A pending pin cannot apply: a pending copy of the committed pin (the committed pin is staging-authorized, wave 72).
    const pendingCopy = Object.freeze({ ...pendingPin(PINS[KEY]), expected_live_definition_sha256: PRE });
    assert.equal((await handlerFor(connect, { pins: { [KEY]: pendingCopy } })(releaseEvent({ pin: pendingCopy }))).ok, false);
    assert.deepEqual(await created(), { fns: 0, triggers: 0 });
    // Drift between the recorded pre-state and the apply refuses.
    assert.equal((await apply('f'.repeat(64))).code, CODES.DEPLOYMENT_COLLISION);
    // An EXECUTE grant the file neither keeps nor revokes refuses (it would survive CREATE OR REPLACE).
    await admin.query('GRANT EXECUTE ON FUNCTION public.aws_push_on_check_message() TO authenticated');
    try {
      assert.ok((await inspect()).precondition_failures.includes('function_acl_replaceable'));
    } finally {
      await admin.query('REVOKE EXECUTE ON FUNCTION public.aws_push_on_check_message() FROM authenticated');
    }
    // A moov_invoices the login does not own refuses before the file runs.
    await admin.query(`ALTER TABLE ${INVOICES} OWNER TO ubuntu`);
    try {
      const unowned = await inspect();
      assert.ok(unowned.precondition_failures.includes('altered_relations_owned_by_login'), JSON.stringify(unowned.precondition_failures));
      assert.notEqual((await apply(PRE)).ok, true);
      assert.deepEqual(await created(), { fns: 0, triggers: 0 });
    } finally {
      await admin.query(`ALTER TABLE ${INVOICES} OWNER TO checksops_admin`);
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
    assert.deepEqual(after.release_sql_inspect.functions.map((row) => row.state), FNS.map(() => 'intended'));
    assert.deepEqual(after.release_sql_inspect.function_acl.map((row) => row.acl), FNS.map(() => OWNER_ONLY));
    for (const fn of FNS) {
      assert.equal(await bodyOf(fn), defs[/^public\.([a-z0-9_]+)\(/.exec(fn)[1]].prosrc, fn);
      assert.equal((await admin.query('SELECT pg_get_function_result($1::regprocedure) AS r', [fn])).rows[0].r, FUNCTIONS[fn][0], fn);
      for (const role of ['checksops', 'authenticated']) {
        assert.equal((await admin.query('SELECT has_function_privilege($2, $1, \'EXECUTE\') AS a', [fn, role])).rows[0].a, false, `${fn} ${role}`);
      }
    }
    // The trigger as the spec states it (pg_get_triggerdef under search_path pg_catalog, as the engine reads it), enabled.
    await admin.query('SET search_path TO pg_catalog');
    try {
      const row = (await admin.query('SELECT tgenabled::text AS e, pg_get_triggerdef(oid) AS def FROM pg_trigger WHERE tgrelid = $1::regclass AND tgname = $2', [INVOICES, TRIGGER])).rows[0];
      assert.deepEqual(row, { e: 'O', def: TRIGGER_DEF });
    } finally {
      await admin.query('RESET search_path');
    }
    // A second apply: refused, the database already past the pinned pre-state.
    assert.notEqual((await apply(PRE)).ok, true);
    // SQL 176's own fingerprint has moved on (its five functions are SQL 180's); it reads applied through SQL 180, and
    // only while its other objects match.
    assert.equal((await inspect('sql176')).already_applied, false);
    assert.deepEqual((await inspect()).release_sql_inspect.predecessors, { sql176: true });
    await admin.query('GRANT EXECUTE ON FUNCTION public.aws_push_money_text(bigint) TO checksops');
    try {
      const drifted = await inspect();
      assert.equal(drifted.already_applied, true);
      assert.deepEqual(drifted.release_sql_inspect.predecessors, { sql176: false });
    } finally {
      await admin.query('REVOKE EXECUTE ON FUNCTION public.aws_push_money_text(bigint) FROM checksops');
    }
    assert.deepEqual((await inspect()).release_sql_inspect.predecessors, { sql176: true });
    // A drifted grant on one of SQL 180's functions is not intended, nor a disabled trigger.
    await admin.query(`GRANT EXECUTE ON FUNCTION ${NEW_FNS[0]} TO checksops`);
    try {
      assert.equal((await inspect()).already_applied, false);
    } finally {
      await admin.query(`REVOKE EXECUTE ON FUNCTION ${NEW_FNS[0]} FROM checksops`);
    }
    await admin.query(`ALTER TABLE ${INVOICES} DISABLE TRIGGER ${TRIGGER}`);
    try {
      assert.equal((await inspect()).already_applied, false);
    } finally {
      await admin.query(`ALTER TABLE ${INVOICES} ENABLE TRIGGER ${TRIGGER}`);
    }
    // Re-running the reviewed bytes is a no-op on the fingerprint (idempotent).
    await asOwner(TEXT);
    assert.equal((await inspect()).live_definition_sha256, PINS[KEY].intended_replacement_sha256);
  } finally {
    await fx.close();
  }
});
