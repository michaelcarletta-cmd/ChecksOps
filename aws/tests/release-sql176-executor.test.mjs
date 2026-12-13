/**
 * SQL 176 (aws/workflows/sql/176_push_notification_outbox.sql) in the staging guarded executor, on the release engine shared
 * with SQL 90-175 (scripts/deployment-guard/lib/release-sql-state.mjs). The queue of app push notifications and what
 * fills it. Owner 2026-11-19, decisions 2026-12-03: phone notifications when a signature is received, funds are disbursed
 * or received, the wallet changes, or a message arrives, to everyone in the company that owns the check or transfer
 * except the person who did it; the text names the amount and the person or company; within about a minute.
 * release-sql90-97-executor.test.mjs runs what every release key shares (SQL 176 included); this file covers what is new:
 *
 *   - the pin: staging-authorized (wave 68) from staging read-live run 47025002804 (applied in staging by run 47102815772), code-derived, selectable, packed, in step with the production pin (applied 2026-12-03 from production's own pre-state, retired); predecessor SQL 171
 *     (device_push_tokens), supersedes nothing; nothing names it;
 *   - the file and spec: one table (push_outbox: RLS on, no policy, no grant; SQL 118's revoke block for it), eleven
 *     functions with their attributes and ACLs (EXECUTE checksops only on the sender's three), five AFTER triggers on
 *     existing tables; no other release migration touches them; the absent and intended states derived;
 *   - on PostgreSQL 16 (SQL 171 applied, default privileges granting new tables to checksops and authenticated): the
 *     absent state read back as derived; a pending pin, drift and an unowned trigger table cannot apply; one apply
 *     through the executor reaches the intended fingerprint with no grant left on the new table, then is refused as
 *     already in place; a drifted function grant, table grant or disabled trigger is not intended; a re-run of the bytes
 *     keeps the fingerprint.
 * The behavior is aws/tests/sql176-push-notification-outbox-pg.test.mjs.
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
  AUTHORIZED_SQL176_PUSH_NOTIFICATION_OUTBOX,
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
  releaseUnrelatedScope,
} from '../../scripts/deployment-guard/lib/release-sql-state.mjs';
import { EXECUTOR_PACK_MEMBERS } from '../../scripts/deployment-guard/sql-executor-ensure.mjs';
import { MIGRATIONS } from '../../scripts/deployment-guard/github-staging-sql-executor.mjs';
import { READ_LIVE_EXPECTED_SENTINEL } from '../../scripts/deployment-guard/lib/sql-executor-read-live.mjs';
import { importGuardedSqlExecutor } from './helpers/import-guarded-sql-executor.mjs';
import { assertStagingPinState, pendingPin } from './helpers/staging-sql-wave1.mjs';
import { pgSkipReason, releaseFixture } from './helpers/release-sql-pg.mjs';
import { SQL176_SCHEMA, applySql171 } from './helpers/sql176-push-schema.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '../..');
const NOW = '2026-12-03T12:00:00.000Z';
const KEY = 'sql176';
const TABLE = 'public.push_outbox';
const OWNER_ONLY = ['owner EXECUTE'];
const SENDER = ['checksops EXECUTE', 'owner EXECUTE'];
// identity -> [result as pg_get_function_result renders it, language, volatility, SECURITY DEFINER, ACL]
const FUNCTIONS = Object.freeze({
  'public.aws_push_enqueue(text, text, uuid, uuid, uuid, text, text, jsonb, text, uuid, text)': ['void', 'plpgsql', 'v', true, OWNER_ONLY],
  'public.aws_push_money_text(bigint)': ['text', 'sql', 'i', false, OWNER_ONLY],
  'public.aws_push_actor()': ['uuid', 'plpgsql', 's', false, OWNER_ONLY],
  'public.aws_push_on_endorsement_signed()': ['trigger', 'plpgsql', 'v', true, OWNER_ONLY],
  'public.aws_push_on_signer_signed()': ['trigger', 'plpgsql', 'v', true, OWNER_ONLY],
  'public.aws_push_on_transfer_status()': ['trigger', 'plpgsql', 'v', true, OWNER_ONLY],
  'public.aws_push_on_check_message()': ['trigger', 'plpgsql', 'v', true, OWNER_ONLY],
  'public.aws_push_on_shared_check_message()': ['trigger', 'plpgsql', 'v', true, OWNER_ONLY],
  'public.aws_push_outbox_claim(integer)': ['TABLE(outbox_id uuid, kind text, title text, body text, data jsonb, devices jsonb)', 'plpgsql', 'v', true, SENDER],
  'public.aws_push_outbox_finish(uuid, integer, integer, text)': ['text', 'plpgsql', 'v', true, SENDER],
  'public.aws_push_remove_tokens(text[])': ['integer', 'plpgsql', 'v', true, SENDER],
});
const FNS = Object.keys(FUNCTIONS);
const TRIGGERS = Object.freeze([
  ['public.check_endorsements', 'aws_push_endorsement_signed', 'AFTER INSERT OR UPDATE OF status', 'aws_push_on_endorsement_signed'],
  ['public.signature_signers', 'aws_push_signer_signed', 'AFTER INSERT OR UPDATE OF status', 'aws_push_on_signer_signed'],
  ['public.payment_transfers', 'aws_push_transfer_status', 'AFTER INSERT OR UPDATE OF status', 'aws_push_on_transfer_status'],
  ['public.check_messages', 'aws_push_check_message', 'AFTER INSERT', 'aws_push_on_check_message'],
  ['public.shared_check_messages', 'aws_push_shared_check_message', 'AFTER INSERT', 'aws_push_on_shared_check_message'],
]);
const TRIGGER_TABLES = TRIGGERS.map(([table]) => table);
const DEFINER_READS = ['public.device_push_tokens', 'public.tenant_users', 'public.tenants', 'public.check_intake_items', 'public.signature_requests', 'public.shared_checks'];
const sha = (text) => createHash('sha256').update(text).digest('hex');
const TEXT = fs.readFileSync(path.join(ROOT, PINS[KEY].filename), 'utf8');
/** Everything SQL 176 creates absent: the pre-state both databases are expected to have. */
const ABSENT = releaseStateHash(KEY, {});
const FILES = Object.freeze(Object.fromEntries(RELEASE_SQL_KEYS.map((key) => [key, path.join(ROOT, PINS[key].filename)])));
const READ_ONLY_STATEMENT_RE = /^\s*(SELECT|WITH|SAVEPOINT|RELEASE|ROLLBACK|BEGIN READ ONLY)\b/i;
const productionPin = () => JSON.parse(fs.readFileSync(path.join(ROOT, RELEASE_SQL_SPECS[KEY].production_pin_rel), 'utf8'));

// Default privileges that grant new tables to checksops and authenticated (the case that rolled SQL 117 back in
// staging): the file must leave no grant on its table.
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
  process.env.SQL_EXECUTOR_CONSUMED_PATH = path.join(os.tmpdir(), `sql176-exec-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.json`);
  process.env.EXECUTOR_IDENTITY = 'checksops-staging-guarded-sql-executor';
  return createHandler({ connect, now: () => Date.parse(NOW), releaseSqlFiles: FILES, releaseSqlPins: { ...PINS, ...pins } });
}

test('pin: SQL 176 staging-authorized from its read-live, code-derived, selectable, packed, in step with the applied and retired production pin; predecessor SQL 171; nothing names it', () => {
  const pin = PINS[KEY];
  const spec = RELEASE_SQL_SPECS[KEY];
  const packed = Object.fromEntries(EXECUTOR_PACK_MEMBERS);
  const workflow = fs.readFileSync(path.join(ROOT, '.github/workflows/guarded-staging-sql-executor.yml'), 'utf8');
  assert.equal(AUTHORIZED_SQL176_PUSH_NOTIFICATION_OUTBOX, pin);
  assert.equal(pin.filename, 'aws/workflows/sql/176_push_notification_outbox.sql');
  assert.equal(pin.migration_id, '176_push_notification_outbox');
  assert.equal(spec.choice, 'sql176-push-notification-outbox');
  assert.doesNotMatch(spec.choice, /production/);
  assert.equal(sha(TEXT), pin.source_sha256);
  // Staging apply authorized (owner approved 2026-12-03) from staging read-live run 47025002804: already_applied false,
  // precondition_failures [], predecessors { sql171: true }. It read the derived pre-state (everything absent).
  assertStagingPinState(assert, KEY, pin);
  assert.equal(pin.execute, true);
  assert.equal(pin.authorization, 'Owner approved 2026-12-03: staging apply (wave 68) from staging read-live run 47025002804');
  assert.equal(pin.expected_live_definition_sha256, ABSENT);
  assert.equal(pin.expected_live_definition_sha256, 'dafeadedd32f6cf48d289aec3bc99a9b0455766fbe1c8fb206d3b9b60383756f');
  assert.match(fs.readFileSync(path.join(ROOT, 'ops/production-sql-176-apply.md'), 'utf8'), /read-live \(2026-12-03\)\.\*\* Run 47025002804/);
  assert.equal(releaseIntendedHash(KEY, TEXT), pin.intended_replacement_sha256);
  assert.notEqual(ABSENT, pin.intended_replacement_sha256);
  assert.ok(RELEASE_STAGING_SQL_KEYS.includes(KEY));
  // The runbook names the absent and intended states (derived here), the intended fingerprint and the source.
  const runbook = fs.readFileSync(path.join(ROOT, 'ops/production-sql-176-apply.md'), 'utf8');
  for (const value of [ABSENT, pin.intended_replacement_sha256, pin.source_sha256]) assert.ok(runbook.includes(value), value);
  assert.ok(runbook.includes(`\`\`\`\n${releaseStateText(KEY, releaseIntendedState(KEY, TEXT))}\n\`\`\``));
  assert.ok(runbook.includes(`\`\`\`\n${releaseStateText(KEY, {})}\n\`\`\``));
  assert.match(runbook, /\*\*Status:\*\* applied in staging \(wave 68, 2026-12-03, apply run 47102815772\); staging acceptance: the staging apply under the owner's run approval \(\"run the SQL 176 staging apply\"\); applied to production \(2026-12-03\); the production pin is retired \(`execute: false`\)\./);
  assert.ok(AUTHORIZED_STAGING_SQL.includes(pin));
  assert.equal(resolveAuthorizedMigration({ filename: pin.filename }), pin);
  assert.equal(MIGRATIONS[spec.choice], pin);
  assert.equal(packed[pin.filename], `sql/${path.basename(pin.filename)}`);
  assert.match(workflow, new RegExp(`- ${spec.choice}\\n`));
  assert.match(workflow, /node --test aws\/tests\/release-sql176-executor\.test\.mjs/);
  assert.deepEqual([...pin.function_identities], FNS);
  assert.deepEqual(spec.functions.map((fn) => fn.identity), FNS);
  assert.deepEqual(spec.predecessors, ['sql171']);
  for (const absent of ['supersedes', 'runs_before', 'refuse_after', 'production_only', 'production_noop']) assert.equal(spec[absent], undefined, absent);
  // SQL 180 and SQL 181 supersede SQL 176 and depend on it (SQL 180 replaces its five trigger functions in place,
  // aws/tests/release-sql180-executor.test.mjs; SQL 181 its aws_push_outbox_claim, aws/tests/release-sql181-executor.test.mjs);
  // nothing refuses after SQL 176; SQL 171 is applied and retired, and only SQL 176 depends on it.
  assert.deepEqual(RELEASE_SQL_KEYS.filter((key) => (RELEASE_SQL_SPECS[key].supersedes || []).includes(KEY)), ['sql180', 'sql181']);
  assert.deepEqual(RELEASE_SQL_KEYS.filter((key) => (RELEASE_SQL_SPECS[key].predecessors || []).includes(KEY)), ['sql180', 'sql181']);
  assert.deepEqual(RELEASE_SQL_KEYS.filter((key) => (RELEASE_SQL_SPECS[key].refuse_after || []).some((m) => m.key === KEY)), []);
  assert.deepEqual(RELEASE_SQL_KEYS.filter((key) => (RELEASE_SQL_SPECS[key].predecessors || []).includes('sql171')), [KEY]);
  const sql171 = JSON.parse(fs.readFileSync(path.join(ROOT, RELEASE_SQL_SPECS.sql171.production_pin_rel), 'utf8'));
  assert.equal(sql171.execute, false);
  assert.equal(sql171.applied.result, 'applied');
  // No other release migration names the table, the functions or the triggers, except SQL 180 for the five trigger
  // functions it replaces and SQL 181 for aws_push_outbox_claim.
  const replacedBy180 = FNS.filter((fn) => /^public\.aws_push_on_/.test(fn));
  assert.equal(replacedBy180.length, 5);
  const replacedBy181 = ['public.aws_push_outbox_claim(integer)'];
  for (const key of RELEASE_SQL_KEYS.filter((k) => k !== KEY)) {
    const other = RELEASE_SQL_SPECS[key];
    assert.ok(!(other.tables || []).some((t) => t.name === TABLE), `${key} ${TABLE}`);
    for (const fn of FNS) assert.ok(!(other.functions || []).some((f) => f.identity === fn) || (key === 'sql180' && replacedBy180.includes(fn))
      || (key === 'sql181' && replacedBy181.includes(fn)), `${key} ${fn}`);
    for (const [, name] of TRIGGERS) assert.ok(!(other.triggers || []).some((tr) => tr.name === name), `${key} ${name}`);
  }
  // No other file under aws/ or supabase/migrations names the functions or the table, except SQL 180, which replaces the
  // five trigger functions' notification text in place (aws/tests/sql180-push-notification-names-pg.test.mjs), and SQL
  // 181, which queues outstanding-funds reminders and replaces aws_push_outbox_claim with the same body after its daily
  // scan (aws/tests/sql181-push-outstanding-reminders-pg.test.mjs), and SQL 191, which replaces that scan so its 30 days
  // count from the deposit (aws/tests/sql191-push-outstanding-from-deposit-pg.test.mjs).
  const sqlFiles = execFileSync('git', ['-C', ROOT, 'ls-files', 'aws/**/*.sql', 'supabase/migrations/*.sql'], { encoding: 'utf8' }).split('\n').filter(Boolean);
  const namers = sqlFiles.filter((f) => f !== PINS[KEY].filename
    && /\bpush_outbox\b|\baws_push_(enqueue|money_text|actor|on_\w+|outbox_\w+|remove_tokens)\b/.test(fs.readFileSync(path.join(ROOT, f), 'utf8')));
  assert.deepEqual(namers, ['aws/workflows/sql/180_push_notification_names.sql', 'aws/workflows/sql/181_push_outstanding_reminders.sql',
    'aws/workflows/sql/191_push_outstanding_from_deposit.sql']);
  const prod = productionPin();
  assert.equal(prod.migration, KEY);
  assert.equal(prod.intended_replacement_sha256, pin.intended_replacement_sha256);
  assert.equal(prod.intended_post_state.fingerprint, pin.intended_replacement_sha256);
  assert.equal(prod.staging_pin_commit, pin.commit);
  assert.equal(prod.source_sha256, pin.source_sha256);
  assert.deepEqual(prod.function_identities, [...pin.function_identities]);
  assert.deepEqual(prod.predecessors, ['sql171']);
  // Production pin execute-authorized (owner-approved pin change of 2026-12-03) on the staging apply from the same pre-state. Its
  // pre-state is production's own (read-only inspect SSM 8b709132): everything SQL 176 creates absent, equal to the staging pin's.
  // Then applied 2026-12-03 ("Run the SQL 176 production apply, QUEUE_PUSH_NOTIFICATIONS") and retired.
  assert.equal(prod.execute, false);
  assert.match(prod.authorization, /^Applied to production on 2026-12-03; execute is false again/);
  assert.equal(prod.applied.result, 'applied');
  assert.equal(prod.authorization_phrase, 'QUEUE_PUSH_NOTIFICATIONS');
  assert.equal(prod.expected_live_definition_sha256, prod.production_inspect.live_definition_sha256);
  assert.equal(prod.expected_live_definition_sha256, ABSENT);
  assert.equal(prod.expected_live_definition_sha256, pin.expected_live_definition_sha256);
  assert.notEqual(prod.expected_live_definition_sha256, pin.intended_replacement_sha256);
  assert.equal(prod.production_inspect.status, 'recorded');
  assert.equal(prod.staging_acceptance.ok, true);
  assert.equal(prod.staging_acceptance.reference, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/47102815772');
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

test('reviewed file and spec: one table with no grant (SQL 118\'s revoke block), eleven functions with their attributes and ACLs, five triggers; no other object', () => {
  assert.equal(releaseSqlExecutableText(KEY, TEXT), TEXT);
  const defs = releaseFunctionDefinitions(TEXT);
  assert.deepEqual(Object.keys(defs), FNS.map((fn) => /^public\.([a-z0-9_]+)\(/.exec(fn)[1]));
  for (const fn of FNS) {
    const name = /^public\.([a-z0-9_]+)\(/.exec(fn)[1];
    const [, language, volatility, definer] = FUNCTIONS[fn];
    assert.equal(defs[name].language, language, name);
    assert.equal(defs[name].volatility, volatility, name);
    assert.equal(defs[name].security_definer, definer, name);
    assert.deepEqual([...defs[name].config].sort(), definer ? ['row_security=off', 'search_path=public'] : ['search_path=public'], name);
  }
  // The revoke block is SQL 118's (as SQL 158's and SQL 171's), for this table.
  const revoke = /DO \$sql176_table_acl\$[\s\S]*?\$sql176_table_acl\$;\n/;
  assert.match(TEXT, revoke);
  const sql118 = fs.readFileSync(path.join(ROOT, 'aws/workflows/sql/118_platform_owner_tenant_lifecycle.sql'), 'utf8');
  const block118 = sql118.match(/DO \$sql118_table_acl\$[\s\S]*?\$sql118_table_acl\$;\n/)[0];
  assert.equal(TEXT.match(revoke)[0], block118.replace(/sql118/g, 'sql176').replace(/tenant_deactivations/g, 'push_outbox'));
  for (const code55000 of ['sql176_prerequisite_missing', 'sql176_unexpected_table']) {
    assert.match(TEXT, new RegExp(`RAISE EXCEPTION '${code55000}`), code55000);
  }
  assert.match(TEXT, /Not applied by this change: staging first, then production, through the\n-- guarded SQL path/);
  // Outside the dollar-quoted bodies: two DO blocks, the table and its index, the functions and their triggers, RLS on,
  // the REVOKEs from PUBLIC and the sender's three GRANTs to checksops, and DROP TRIGGER IF EXISTS before each CREATE.
  const code = TEXT.replace(/--[^\n]*/g, '');
  const outside = code.replace(/\$([A-Za-z0-9_]*)\$[\s\S]*?\$\1\$/g, '$$body$$');
  const bare = outside.replace(/'(?:[^']|'')*'/g, "''");
  assert.equal([...outside.matchAll(/\bDO\s+\$/g)].length, 2);
  assert.deepEqual([...outside.matchAll(/\bCREATE\s+(?:OR\s+REPLACE\s+)?(?:UNIQUE\s+)?(TABLE|INDEX|FUNCTION|POLICY|TRIGGER|VIEW)\s+(?:IF\s+NOT\s+EXISTS\s+)?(\S+?)(?:\(|\s)/gi)].map((m) => `${m[1].toUpperCase()} ${m[2]}`), [
    'TABLE public.push_outbox', 'INDEX push_outbox_due_idx',
    'FUNCTION public.aws_push_enqueue', 'FUNCTION public.aws_push_money_text', 'FUNCTION public.aws_push_actor',
    'FUNCTION public.aws_push_on_endorsement_signed', 'TRIGGER aws_push_endorsement_signed',
    'FUNCTION public.aws_push_on_signer_signed', 'TRIGGER aws_push_signer_signed',
    'FUNCTION public.aws_push_on_transfer_status', 'TRIGGER aws_push_transfer_status',
    'FUNCTION public.aws_push_on_check_message', 'TRIGGER aws_push_check_message',
    'FUNCTION public.aws_push_on_shared_check_message', 'TRIGGER aws_push_shared_check_message',
    'FUNCTION public.aws_push_outbox_claim', 'FUNCTION public.aws_push_outbox_finish', 'FUNCTION public.aws_push_remove_tokens',
  ]);
  assert.deepEqual([...outside.matchAll(/\bALTER\s+TABLE\s+(\S+)\s+([^;]+);/gi)].map((m) => `${m[1]} ${m[2].replace(/\s+/g, ' ').trim()}`),
    ['public.push_outbox ENABLE ROW LEVEL SECURITY']);
  assert.deepEqual([...bare.matchAll(/\b(GRANT|REVOKE)\s+[^;]+;/gi)].map((m) => m[0].replace(/\s+/g, ' ')), FNS.flatMap((fn) => [
    `REVOKE ALL ON FUNCTION ${fn} FROM PUBLIC;`,
    ...(FUNCTIONS[fn][4] === SENDER ? [`GRANT EXECUTE ON FUNCTION ${fn} TO checksops;`] : []),
  ]));
  assert.deepEqual([...bare.matchAll(/\bDROP\s+[^;]+;/gi)].map((m) => m[0].replace(/\s+/g, ' ')),
    TRIGGERS.map(([table, name]) => `DROP TRIGGER IF EXISTS ${name} ON ${table};`));
  for (const forbidden of [/\bPOLICY\b/i, /\bFORCE\b/i, /\bBEGIN\s*;/i, /\bCOMMIT\b/i, /\bTRUNCATE\b/i, /ADD COLUMN/i, /ALTER COLUMN/i, /\bSECURITY\s+INVOKER\b/i]) {
    assert.doesNotMatch(bare, forbidden, String(forbidden));
  }
  // Writes: the outbox (inside the functions) and the token delete; no row of any other table.
  assert.deepEqual([...code.matchAll(/\b(INSERT\s+INTO|UPDATE|DELETE\s+FROM)\s+(public\.\w+)/gi)].map((m) => m[2]), [
    TABLE, TABLE, TABLE, TABLE, TABLE, TABLE, 'public.device_push_tokens']);
  assert.doesNotMatch(outside, /\b(INSERT\s+INTO|UPDATE|DELETE\s+FROM)\s+public\./i);
  // Each trigger function catches every error (a WARNING, never the write's failure).
  for (const [table, , , fnName] of TRIGGERS) {
    const body = defs[fnName].prosrc;
    assert.match(body, /EXCEPTION WHEN OTHERS THEN\n\s+RAISE WARNING 'sql176_push_enqueue_failed: /, fnName);
    assert.ok(body.includes(`sql176_push_enqueue_failed: ${table.replace(/^public\./, '')} %`), fnName);
  }

  const spec = RELEASE_SQL_SPECS[KEY];
  assert.deepEqual(spec.functions, FNS.map((identity) => ({
    identity,
    acl: FUNCTIONS[identity][4],
    // RETURNS TABLE (...): stated as pg_get_function_result renders it (SQL 117); plain results come from the file.
    ...(FUNCTIONS[identity][0].startsWith('TABLE(') ? { result: FUNCTIONS[identity][0] } : {}),
  })));
  for (const name of ['auth.uid()', 'gen_random_uuid()', 'role checksops']) assert.ok(spec.prerequisites.includes(name), name);
  // Every table and column prerequisite is one the file's own check names.
  const values = TEXT.slice(TEXT.indexOf('SELECT * FROM (VALUES'), TEXT.indexOf(') AS v(tbl, col)'));
  const named = new Set([...values.matchAll(/\('([a-z_]+)', '([a-z_]+)'\)/g)].map((m) => `${m[1]}.${m[2]}`));
  assert.equal(named.size, 46);
  for (const name of spec.prerequisites.filter((p) => p.startsWith('column '))) assert.ok(named.has(name.replace(/^column public\./, '')), name);
  assert.deepEqual(spec.prerequisites.filter((p) => p.startsWith('column ')).map((p) => p.replace(/^column public\./, '')).sort(), [...named].sort());
  const tables = spec.prerequisites.filter((p) => /^public\.[a-z_]+$/.test(p)).map((p) => p.replace(/^public\./, ''));
  assert.deepEqual(tables.sort(), [...new Set([...named].map((n) => n.split('.')[0]))].sort());
  assert.deepEqual(spec.tables.map((t) => [t.name, t.rls, t.forced, t.acl]), [[TABLE, true, false, []]]);
  const table = spec.tables[0];
  assert.deepEqual(table.columns.map(([name]) => name), ['id', 'kind', 'audience', 'tenant_id', 'user_id', 'exclude_user_id', 'title', 'body', 'data',
    'source_table', 'source_id', 'source_event', 'status', 'attempts', 'sent_count', 'failed_count', 'last_error', 'created_at', 'claimed_at', 'finished_at']);
  // The file's unexpected-table list is exactly these columns.
  const listed = TEXT.match(/IF v_cols IS DISTINCT FROM ARRAY\[([\s\S]*?)\]::text\[\]/)[1].match(/'([a-z_]+)'/g).map((s) => s.slice(1, -1));
  assert.deepEqual(listed, table.columns.map(([name]) => name).sort());
  assert.deepEqual(table.constraints.map(([name]) => name), ['push_outbox_body_len', 'push_outbox_has_audience', 'push_outbox_kind', 'push_outbox_pkey',
    'push_outbox_source_key', 'push_outbox_status', 'push_outbox_title_len']);
  assert.deepEqual(table.indexes.map(([name]) => name), ['push_outbox_due_idx', 'push_outbox_pkey', 'push_outbox_source_key']);
  assert.deepEqual(spec.triggers, TRIGGERS.map(([table, name, timing, fn]) => ({
    table, name, def: `CREATE TRIGGER ${name} ${timing} ON ${table} FOR EACH ROW EXECUTE FUNCTION public.${fn}()`,
  })));
  assert.deepEqual(spec.altered_relations, TRIGGER_TABLES);
  assert.deepEqual(spec.definer_writes, DEFINER_READS);
  for (const kind of ['policies', 'table_privileges', 'column_acl', 'acl_functions', 'dropped_functions', 'views', 'indexes', 'added_columns', 'constraints', 'dropped_triggers', 'altered_columns', 'counts', 'extra_preconditions', 'render']) {
    assert.equal(spec[kind], undefined, kind);
  }
  const scope = releaseUnrelatedScope(KEY);
  assert.deepEqual(scope.skip_functions, FNS);
  assert.deepEqual(scope.skip_relations, [TABLE]);
  assert.deepEqual(scope.skip_triggers, TRIGGERS.map(([table, name]) => `${table}.${name}`));
  for (const field of ['acl_relations', 'skip_columns', 'skip_constraints', 'skip_not_null_columns', 'skip_policies', 'skip_views', 'skip_indexes']) {
    assert.deepEqual(scope[field], [], field);
  }
  const intended = releaseIntendedState(KEY, TEXT);
  for (const fn of FNS) {
    assert.equal(intended.functions[fn].result, FUNCTIONS[fn][0], fn);
    assert.deepEqual(intended.functions[fn].acl, FUNCTIONS[fn][4], fn);
  }
  const text = releaseStateText(KEY, intended);
  assert.match(text, /^release sql176 v1\n/);
  assert.match(text, /\ntable public\.push_outbox: kind=r rls=true forced=false\n/);
  assert.match(text, /\ntable public\.push_outbox policies: \ntable public\.push_outbox triggers: \ntable public\.push_outbox acl: \n/);
  for (const [table, name] of TRIGGERS) assert.match(text, new RegExp(`\\ntrigger ${table.replace('.', '\\.')} ${name}: enabled=O def=[0-9a-f]{64}(\\n|$)`));
  assert.equal(releaseStateText(KEY, {}), ['release sql176 v1', ...FNS.map((fn) => `function ${fn}: absent`), `table ${TABLE}: absent`,
    ...TRIGGERS.map(([table, name]) => `trigger ${table} ${name}: absent`)].join('\n'));
  // Pre-conditions: the prerequisites, SQL 171 applied, the trigger tables owned by the login, the definer reaching the
  // tables it reads past RLS; a present table only as intended; present functions owned by the login with no EXECUTE
  // grant the file neither keeps nor revokes.
  const base = {
    prerequisites_missing: [], predecessors_applied: true, successors_applied: [], dropped_function_callers: [],
    altered: Object.fromEntries(TRIGGER_TABLES.map((t) => [t, { exists: true, owner_is_login: true }])),
    definer: Object.fromEntries(DEFINER_READS.map((t) => [t, true])),
  };
  const pre = (over = {}) => releaseSharedPreconditionFailures(KEY, { ...base, ...over }, TEXT);
  assert.deepEqual(pre(), []);
  assert.deepEqual(pre({ prerequisites_missing: ['public.device_push_tokens'] }), ['prerequisites_present']);
  assert.deepEqual(pre({ predecessors_applied: false }), ['predecessors_applied']);
  assert.deepEqual(pre({ altered: { ...base.altered, 'public.payment_transfers': { exists: true, owner_is_login: false } } }), ['altered_relations_owned_by_login']);
  assert.deepEqual(pre({ definer: { ...base.definer, 'public.device_push_tokens': false } }), ['definer_can_write_relations']);
  assert.deepEqual(pre({ tables: { [TABLE]: intended.tables[TABLE] } }), []);
  assert.deepEqual(pre({ tables: { [TABLE]: { ...intended.tables[TABLE], acl: ['authenticated SELECT'] } } }), ['created_tables_absent_or_intended']);
  const claim = 'public.aws_push_outbox_claim(integer)';
  const fnRow = (over) => ({ functions: { [claim]: { ...intended.functions[claim], owner_is_login: true, ...over } } });
  assert.deepEqual(pre(fnRow({})), []);
  assert.deepEqual(pre(fnRow({ owner_is_login: false })), ['functions_owned_by_login']);
  assert.deepEqual(pre(fnRow({ acl: [...SENDER, 'authenticated EXECUTE'] })), ['function_acl_replaceable']);
  assert.deepEqual(pre(fnRow({ acl: [...SENDER, 'PUBLIC EXECUTE'] })), []);
  assert.deepEqual(pre(fnRow({ result: 'SETOF record' })), ['function_results_match']);
});

test('PostgreSQL 16, default privileges on: SQL 176 through the executor: the absent state as derived, a pending pin, drift and an unowned trigger table cannot apply, one apply on the intended fingerprint (no grant on the new table), then already in place; drifted grants or a disabled trigger are not intended', { timeout: 600000 }, async (t) => {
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
  const fx = await releaseFixture(pg, 'pg-sql176-exec-', 61760, { extra: [SQL176_SCHEMA, DEFAULT_PRIVILEGES] });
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
    const tableGrantees = async () => (await admin.query(`SELECT DISTINCT a.grantee::regrole::text AS g FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a
      WHERE c.oid = '${TABLE}'::regclass AND a.grantee <> c.relowner ORDER BY 1`)).rows.map((row) => row.g);
    const created = async () => (await admin.query(`SELECT to_regclass('${TABLE}') IS NOT NULL AS t,
      (SELECT count(*)::int FROM pg_trigger WHERE tgname LIKE 'aws_push_%' AND NOT tgisinternal) AS triggers`)).rows[0];

    // Without SQL 171: its table is a prerequisite and SQL 171 is the predecessor.
    const before171 = await inspect();
    assert.ok(before171.release_sql_inspect.prerequisites_missing.includes('public.device_push_tokens'));
    assert.deepEqual(before171.release_sql_inspect.predecessors, { sql171: false });
    assert.ok(before171.precondition_failures.includes('predecessors_applied'));
    await applySql171(connectAs);
    assert.equal((await inspect('sql171')).already_applied, true);

    // The table, the eleven functions and the five triggers absent: the derived state.
    const r = await inspect();
    assert.deepEqual(r.precondition_failures, [], JSON.stringify(r.release_sql_inspect));
    assert.deepEqual(r.release_sql_inspect.prerequisites_missing, []);
    assert.deepEqual(r.release_sql_inspect.predecessors, { sql171: true });
    assert.equal(r.already_applied, false);
    assert.equal(r.live_definition_sha256, ABSENT);
    // The committed staging pin is authorized on exactly this pre-state (wave 68, read-live run 47025002804).
    assert.equal(r.pin_executable, true);
    assert.equal(r.apply_preconditions_met, true);
    // A pending pin cannot apply: a pending copy of the committed pin (the committed pin is staging-authorized, wave 68).
    const pendingCopy = Object.freeze({ ...pendingPin(PINS[KEY]), expected_live_definition_sha256: ABSENT });
    assert.equal((await handlerFor(connect, { pins: { [KEY]: pendingCopy } })(releaseEvent({ pin: pendingCopy }))).ok, false);
    assert.deepEqual(await created(), { t: false, triggers: 0 });
    // Drift between the recorded pre-state and the apply refuses.
    assert.equal((await apply('f'.repeat(64))).code, CODES.DEPLOYMENT_COLLISION);
    // A trigger table the login does not own refuses before the file runs.
    await admin.query('ALTER TABLE public.check_messages OWNER TO ubuntu');
    try {
      const unowned = await inspect();
      assert.ok(unowned.precondition_failures.includes('altered_relations_owned_by_login'), JSON.stringify(unowned.precondition_failures));
      assert.notEqual((await apply(ABSENT)).ok, true);
      assert.deepEqual(await created(), { t: false, triggers: 0 });
    } finally {
      await admin.query('ALTER TABLE public.check_messages OWNER TO checksops_admin');
    }

    const applied = await apply(ABSENT);
    assert.equal(applied.ok, true, JSON.stringify(applied));
    assert.equal(applied.details.receipt.before_hash, ABSENT);
    assert.equal(applied.details.receipt.after_hash, PINS[KEY].intended_replacement_sha256);
    // The default-privilege grants on the new table are gone.
    assert.deepEqual(await tableGrantees(), []);
    const after = await inspect();
    assert.equal(after.already_applied, true);
    assert.deepEqual(after.precondition_failures, []);
    assert.equal(after.live_definition_sha256, PINS[KEY].intended_replacement_sha256);
    assert.deepEqual(after.release_sql_inspect.functions.map((row) => row.state), FNS.map(() => 'intended'));
    assert.deepEqual(after.release_sql_inspect.function_acl.map((row) => row.acl), FNS.map((fn) => FUNCTIONS[fn][4]));
    for (const fn of FNS) {
      assert.equal((await admin.query('SELECT pg_get_function_result($1::regprocedure) AS r', [fn])).rows[0].r, FUNCTIONS[fn][0], fn);
      assert.equal((await admin.query(`SELECT has_function_privilege('authenticated', $1, 'EXECUTE') AS a`, [fn])).rows[0].a, false, fn);
    }
    // Each trigger as the spec states it (pg_get_triggerdef under search_path pg_catalog, as the engine reads it), enabled.
    await admin.query('SET search_path TO pg_catalog');
    try {
      for (const tr of RELEASE_SQL_SPECS[KEY].triggers) {
        const row = (await admin.query('SELECT tgenabled::text AS e, pg_get_triggerdef(oid) AS def FROM pg_trigger WHERE tgrelid = $1::regclass AND tgname = $2', [tr.table, tr.name])).rows[0];
        assert.deepEqual(row, { e: 'O', def: tr.def }, tr.name);
      }
    } finally {
      await admin.query('RESET search_path');
    }
    // No policy or trigger on the new table.
    assert.equal((await admin.query(`SELECT count(*)::int AS n FROM pg_policy WHERE polrelid = '${TABLE}'::regclass`)).rows[0].n, 0);
    assert.equal((await admin.query(`SELECT count(*)::int AS n FROM pg_trigger WHERE tgrelid = '${TABLE}'::regclass AND NOT tgisinternal`)).rows[0].n, 0);
    // A second apply: refused, the database already past the pinned pre-state.
    assert.notEqual((await apply(ABSENT)).ok, true);
    // SQL 171 still reads applied (nothing of it changed).
    assert.equal((await inspect('sql171')).already_applied, true);
    // A drifted function grant is not intended, nor a table grant, nor a disabled trigger.
    await admin.query(`GRANT EXECUTE ON FUNCTION ${FNS[0]} TO checksops`);
    try {
      assert.equal((await inspect()).already_applied, false);
    } finally {
      await admin.query(`REVOKE EXECUTE ON FUNCTION ${FNS[0]} FROM checksops`);
    }
    await admin.query(`GRANT SELECT ON ${TABLE} TO checksops`);
    try {
      assert.equal((await inspect()).already_applied, false);
    } finally {
      await admin.query(`REVOKE SELECT ON ${TABLE} FROM checksops`);
    }
    await admin.query('ALTER TABLE public.payment_transfers DISABLE TRIGGER aws_push_transfer_status');
    try {
      assert.equal((await inspect()).already_applied, false);
    } finally {
      await admin.query('ALTER TABLE public.payment_transfers ENABLE TRIGGER aws_push_transfer_status');
    }
    // Re-running the reviewed bytes is a no-op on the fingerprint (idempotent).
    await asOwner(TEXT);
    assert.equal((await inspect()).live_definition_sha256, PINS[KEY].intended_replacement_sha256);
  } finally {
    await fx.close();
  }
});
