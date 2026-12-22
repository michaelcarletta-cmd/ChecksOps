/**
 * SQL 206 (aws/workflows/sql/206_endorsement_fewer_reminders.sql) in the staging guarded executor, on the release engine
 * shared with SQL 90-205 (scripts/deployment-guard/lib/release-sql-state.mjs). Owner 2026-12-21: "send fewer reminders".
 * release-sql90-97-executor.test.mjs runs what every release key shares (SQL 206 included); this file covers what is new:
 *
 *   - the pin: pending, code-derived, selectable, packed, in step with the pending production pin; predecessors and
 *     supersedes SQL 194 and SQL 193, with superseded_intended_sha256 derived from the files; their own values unchanged;
 *   - the file and spec: two functions with their earlier signature, result, attributes and ACL, whose bodies differ only
 *     in the due rule, the escalation count and the audit text;
 *   - on PostgreSQL 16 (SQL 193 and SQL 194 applied as the owner): without them the prerequisites and predecessors refuse;
 *     the pre-state read back as derived; the pending pin and drift cannot apply; one apply reaches the intended
 *     fingerprint, then is refused; SQL 193 and SQL 194 read applied through SQL 206, SQL 194 only while its messages
 *     function matches; a re-run keeps the fingerprint.
 * The behavior is aws/tests/sql206-endorsement-fewer-reminders-pg.test.mjs.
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
  AUTHORIZED_SQL206_ENDORSEMENT_FEWER_REMINDERS,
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

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '../..');
const NOW = '2026-12-21T12:00:00.000Z';
const KEY = 'sql206';
const CLAIM = 'public.aws_endorsement_reminders_claim(timestamp with time zone, integer)';
const MESSAGES = 'public.aws_endorsement_reminder_messages(uuid[])';
const FINISH = 'public.aws_endorsement_reminder_finish(uuid, boolean, text)';
const IDENTITIES = Object.freeze([CLAIM, FINISH]);
const ACL = Object.freeze(['checksops EXECUTE', 'owner EXECUTE']);
const RELATIONS = Object.freeze(['public.check_endorsements', 'public.check_intake_items', 'public.endorsement_audit_log', 'public.check_audit_log',
  'public.tenants', 'public.tenant_email_settings']);
const sha = (text) => createHash('sha256').update(text).digest('hex');
const TEXT = fs.readFileSync(path.join(ROOT, PINS[KEY].filename), 'utf8');
const SQL193 = fs.readFileSync(path.join(ROOT, PINS.sql193.filename), 'utf8');
const SQL194 = fs.readFileSync(path.join(ROOT, PINS.sql194.filename), 'utf8');
const SQL193_STATE = releaseIntendedState('sql193', SQL193);
const SQL194_STATE = releaseIntendedState('sql194', SQL194);
/** The pre-state both databases are expected to have: SQL 194's claim and SQL 193's finish function. */
const PRE_STATE = Object.freeze({ functions: { [CLAIM]: SQL194_STATE.functions[CLAIM], [FINISH]: SQL193_STATE.functions[FINISH] } });
const PRE = releaseStateHash(KEY, PRE_STATE);
const FILES = Object.freeze(Object.fromEntries(RELEASE_SQL_KEYS.map((key) => [key, path.join(ROOT, PINS[key].filename)])));
const READ_ONLY_STATEMENT_RE = /^\s*(SELECT|WITH|SAVEPOINT|RELEASE|ROLLBACK|BEGIN READ ONLY)\b/i;
const productionPin = () => JSON.parse(fs.readFileSync(path.join(ROOT, RELEASE_SQL_SPECS[KEY].production_pin_rel), 'utf8'));

/**
 * What SQL 193, SQL 194 and SQL 206 read beyond the release fixture (as release-sql194-executor.test.mjs builds it), row security on; run as the superuser before everything is handed to checksops_admin.
 */
const SCHEMA = `
ALTER TABLE public.check_intake_items ADD COLUMN IF NOT EXISTS check_number text,
  ADD COLUMN IF NOT EXISTS carrier_name text, ADD COLUMN IF NOT EXISTS amount numeric(12,2);
CREATE TABLE public.check_endorsements (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), check_id uuid NOT NULL REFERENCES public.check_intake_items(id),
  tenant_id uuid, payee_name text NOT NULL, payee_type text NOT NULL DEFAULT 'other',
  status text NOT NULL DEFAULT 'pending', signed_at timestamptz, request_sent_at timestamptz,
  last_reminder_at timestamptz, reminder_count integer NOT NULL DEFAULT 0,
  token text UNIQUE DEFAULT gen_random_uuid()::text, token_expires_at timestamptz DEFAULT (now() + interval '30 days'),
  contact_email text, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE public.endorsement_audit_log (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), endorsement_id uuid NOT NULL, check_id uuid NOT NULL,
  event_type text NOT NULL, event_description text, event_data jsonb, actor_id uuid,
  created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE public.check_audit_log (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), check_id uuid NOT NULL, event_type text NOT NULL,
  event_description text, event_data jsonb DEFAULT '{}'::jsonb, actor_id uuid, tenant_id uuid,
  created_at timestamptz DEFAULT now());
ALTER TABLE public.check_endorsements ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.endorsement_audit_log ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.check_audit_log ENABLE ROW LEVEL SECURITY;
GRANT SELECT ON public.check_endorsements, public.endorsement_audit_log, public.check_audit_log TO checksops, authenticated;
`;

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
    expiry: '2026-12-21T13:00:00.000Z',
    function_name: 'checksops-staging-guarded-sql-executor',
    build_timestamp: NOW,
    ...rest,
  };
  event.preflight_live_fingerprint = authorizationFingerprint(event);
  return event;
}
const inspectEvent = (key = KEY) => releaseEvent({ key, action: 'inspect', expected_live_definition_sha256: READ_LIVE_EXPECTED_SENTINEL });

function handlerFor(connect, { pins = {} } = {}) {
  process.env.SQL_EXECUTOR_CONSUMED_PATH = path.join(os.tmpdir(), `sql206-exec-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.json`);
  process.env.EXECUTOR_IDENTITY = 'checksops-staging-guarded-sql-executor';
  return createHandler({ connect, now: () => Date.parse(NOW), releaseSqlFiles: FILES, releaseSqlPins: { ...PINS, ...pins } });
}

test('pin: SQL 206 pending, code-derived, selectable, packed, in step with the pending production pin; predecessors and supersedes SQL 194 and SQL 193; the derived pre-state', () => {
  const pin = PINS[KEY];
  const spec = RELEASE_SQL_SPECS[KEY];
  const packed = Object.fromEntries(EXECUTOR_PACK_MEMBERS);
  const workflow = fs.readFileSync(path.join(ROOT, '.github/workflows/guarded-staging-sql-executor.yml'), 'utf8');
  assert.equal(AUTHORIZED_SQL206_ENDORSEMENT_FEWER_REMINDERS, pin);
  assert.equal(pin.filename, 'aws/workflows/sql/206_endorsement_fewer_reminders.sql');
  assert.equal(pin.migration_id, '206_endorsement_fewer_reminders');
  assert.equal(spec.choice, 'sql206-endorsement-fewer-reminders');
  assert.doesNotMatch(spec.choice, /production/);
  assert.equal(sha(TEXT), pin.source_sha256);
  // Pending: no staging read-live recorded yet.
  assertStagingPinState(assert, KEY, pin);
  assert.equal(pin.execute, false);
  assert.equal(pin.authorization, 'pending');
  assert.equal(pin.expected_live_definition_sha256, null);
  assert.equal(releaseIntendedHash(KEY, TEXT), pin.intended_replacement_sha256);
  assert.notEqual(PRE, pin.intended_replacement_sha256);
  assert.notEqual(PRE, releaseStateHash(KEY, {}), 'the pre-state is the two functions, not absent ones');
  assert.ok(RELEASE_STAGING_SQL_KEYS.includes(KEY));
  // SQL 194 and SQL 193 after SQL 206: their other objects as they render them, the two functions as SQL 206 renders them.
  // Their own intended values are unchanged.
  assert.deepEqual(Object.keys(pin.superseded_intended_sha256), ['sql194', 'sql193']);
  for (const [key, text] of [['sql194', SQL194], ['sql193', SQL193]]) {
    assert.equal(releaseSupersededIntendedHash(key, text, KEY, TEXT), pin.superseded_intended_sha256[key], key);
    assert.notEqual(pin.superseded_intended_sha256[key], releaseIntendedHash(key, text), key);
    assert.equal(releaseIntendedHash(key, text), PINS[key].intended_replacement_sha256, key);
  }
  // The runbook names the pre-state and intended state (derived here), the fingerprints and the source.
  const runbook = fs.readFileSync(path.join(ROOT, 'ops/production-sql-206-apply.md'), 'utf8');
  for (const value of [PRE, pin.intended_replacement_sha256, pin.source_sha256, ...Object.values(pin.superseded_intended_sha256)]) {
    assert.ok(runbook.includes(value), value);
  }
  assert.ok(runbook.includes(`\`\`\`\n${releaseStateText(KEY, releaseIntendedState(KEY, TEXT))}\n\`\`\``));
  assert.ok(runbook.includes(`\`\`\`\n${releaseStateText(KEY, PRE_STATE)}\n\`\`\``));
  assert.ok(runbook.includes('**Status:** not applied anywhere. Staging pin and production pin pending (`execute: false`).'));
  assert.ok(runbook.includes('**Payees already waiting.**'));
  assert.ok(AUTHORIZED_STAGING_SQL.includes(pin));
  assert.equal(resolveAuthorizedMigration({ filename: pin.filename }), pin);
  assert.equal(MIGRATIONS[spec.choice], pin);
  assert.equal(packed[pin.filename], `sql/${path.basename(pin.filename)}`);
  assert.match(workflow, new RegExp(`- ${spec.choice}\\n`));
  assert.match(workflow, /node --test aws\/tests\/release-sql206-executor\.test\.mjs/);
  assert.deepEqual([...pin.function_identities], [...IDENTITIES]);
  assert.deepEqual(spec.functions.map((fn) => fn.identity), [...IDENTITIES]);
  assert.deepEqual(spec.predecessors, ['sql194', 'sql193']);
  assert.deepEqual(spec.supersedes, ['sql194', 'sql193']);
  for (const absent of ['runs_before', 'refuse_after', 'production_only', 'production_noop']) assert.equal(spec[absent], undefined, absent);
  // Nothing supersedes, refuses after or depends on SQL 206.
  assert.deepEqual(RELEASE_SQL_KEYS.filter((key) => (RELEASE_SQL_SPECS[key].supersedes || []).includes(KEY)
    || (RELEASE_SQL_SPECS[key].refuse_after || []).some((m) => m.key === KEY)
    || (RELEASE_SQL_SPECS[key].predecessors || []).includes(KEY)), []);
  // No release migration but SQL 193, SQL 194 (the claim) and this one defines either function.
  for (const identity of IDENTITIES) {
    assert.deepEqual(RELEASE_SQL_KEYS.filter((key) => {
      const other = RELEASE_SQL_SPECS[key];
      return [...(other.functions || []).map((fn) => fn.identity), ...(other.dropped_functions || []), ...(other.acl_functions || []).map((fn) => fn.identity)].includes(identity);
    }), identity === CLAIM ? ['sql193', 'sql194', KEY] : ['sql193', KEY], identity);
  }
  const prod = productionPin();
  assert.equal(prod.migration, KEY);
  assert.equal(prod.intended_replacement_sha256, pin.intended_replacement_sha256);
  assert.equal(prod.intended_post_state.fingerprint, pin.intended_replacement_sha256);
  assert.equal(prod.staging_pin_commit, pin.commit);
  assert.equal(prod.source_sha256, pin.source_sha256);
  assert.deepEqual(prod.function_identities, [...pin.function_identities]);
  assert.deepEqual(prod.predecessors, ['sql194', 'sql193']);
  assert.equal(prod.execute, false);
  assert.equal(prod.authorization, 'pending');
  assert.equal(prod.expected_live_definition_sha256, null);
  assert.equal(prod.production_inspect.status, 'pending');
  assert.equal(prod.staging_acceptance.ok, false);
  assert.ok(prod.production_inspect.note.includes(PRE));
  assert.ok(prod.order_note.includes(PRE));
  for (const value of Object.values(pin.superseded_intended_sha256)) assert.ok(prod.order_note.includes(value), value);
  assert.ok(prod.order_note.includes('"send fewer reminders"'));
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

/** The body with the places SQL 206 changes replaced by a marker; everything else must be byte for byte the earlier one. */
const claimOutside = (prosrc) => {
  const start = prosrc.indexOf('       AND COALESCE(e.reminder_count, 0) < ');
  const end = prosrc.indexOf('       AND c.deposited_at IS NULL\n');
  assert.ok(start > 0 && end > start, 'the claim has the expected shape');
  return `${prosrc.slice(0, start)}<due rule>${prosrc.slice(end)}`;
};

test('reviewed file and spec: the claim differs from SQL 194\'s only in the due rule, the finish function from SQL 193\'s only in the escalation count and the wording; the file\'s prerequisite list; pre-conditions', () => {
  assert.equal(releaseSqlExecutableText(KEY, TEXT), TEXT);
  const defs = releaseFunctionDefinitions(TEXT);
  assert.deepEqual(Object.keys(defs).sort(), ['aws_endorsement_reminder_finish', 'aws_endorsement_reminders_claim']);
  const old = {
    aws_endorsement_reminders_claim: releaseFunctionDefinitions(SQL194).aws_endorsement_reminders_claim,
    aws_endorsement_reminder_finish: releaseFunctionDefinitions(SQL193).aws_endorsement_reminder_finish,
  };
  for (const name of Object.keys(old)) {
    for (const field of ['language', 'volatility', 'parallel', 'security_definer', 'result']) assert.equal(defs[name][field], old[name][field], `${name} ${field}`);
    assert.deepEqual([...defs[name].config].sort(), [...old[name].config].sort(), name);
    assert.notEqual(defs[name].prosrc, old[name].prosrc, name);
  }
  assert.equal(claimOutside(defs.aws_endorsement_reminders_claim.prosrc), claimOutside(old.aws_endorsement_reminders_claim.prosrc));
  assert.equal(defs.aws_endorsement_reminder_finish.prosrc, old.aws_endorsement_reminder_finish.prosrc
    .replaceAll("'Daily reminder #'", "'Automatic reminder #'")
    .replace('e.reminder_count >= 30', 'e.reminder_count >= 5')
    .replace('after 30 emails; daily reminders stop', 'after 5 emails; automatic reminders stop'));

  const spec = RELEASE_SQL_SPECS[KEY];
  assert.deepEqual(spec.functions, RELEASE_SQL_SPECS.sql193.functions);
  assert.deepEqual(spec.functions[0], RELEASE_SQL_SPECS.sql194.functions[0]);
  assert.deepEqual(spec.definer_writes, [...RELATIONS]);
  for (const kind of ['tables', 'triggers', 'column_acl', 'acl_functions', 'dropped_functions', 'indexes', 'altered_relations', 'added_columns',
    'constraints', 'policies', 'counts', 'extra_preconditions', 'render']) {
    assert.equal(spec[kind], undefined, kind);
  }
  // The file's prerequisite block names the tables and columns of the spec (the functions and the role added).
  const block = TEXT.slice(TEXT.indexOf('DO $sql206_prerequisites$'), TEXT.indexOf('$sql206_prerequisites$;'));
  const pairs = [...block.matchAll(/\('([a-z_]+)', '([a-z_]+)'\)/g)].map((m) => [m[1], m[2]]);
  assert.deepEqual(spec.prerequisites, [...new Set(pairs.map(([table]) => `public.${table}`)), CLAIM, FINISH, 'role checksops',
    ...pairs.map(([table, column]) => `column public.${table}.${column}`)]);
  assert.ok(spec.prerequisites.includes('column public.check_intake_items.endorsement_link_days'));
  // Outside the bodies: one DO block, two functions, their revokes, grants and comments; no other statement.
  const bare = TEXT.replace(/--[^\n]*/g, '').replace(/\$([A-Za-z0-9_]*)\$[\s\S]*?\$\1\$/g, '<body>').replace(/'(?:[^']|'')*'/g, "''");
  assert.deepEqual(bare.split(';').map((s) => s.trim().split(/\s+/)[0]).filter(Boolean),
    ['DO', 'CREATE', 'REVOKE', 'GRANT', 'COMMENT', 'CREATE', 'REVOKE', 'GRANT', 'COMMENT']);

  assert.deepEqual(releaseUnrelatedScope(KEY).skip_functions, [...IDENTITIES]);
  const intended = releaseIntendedState(KEY, TEXT);
  for (const identity of IDENTITIES) assert.deepEqual(intended.functions[identity].acl, [...ACL], identity);
  const base = {
    prerequisites_missing: [], predecessors_applied: true, successors_applied: [], dropped_function_callers: [], dependents: {},
    definer: Object.fromEntries(RELATIONS.map((t) => [t, true])),
  };
  const pre = (over = {}) => releaseSharedPreconditionFailures(KEY, { ...base, ...over }, TEXT);
  assert.deepEqual(pre(), []);
  assert.deepEqual(pre({ prerequisites_missing: [FINISH] }), ['prerequisites_present']);
  assert.deepEqual(pre({ predecessors_applied: false }), ['predecessors_applied']);
  for (const table of RELATIONS) assert.deepEqual(pre({ definer: { ...base.definer, [table]: false } }), ['definer_can_write_relations'], table);
  for (const identity of IDENTITIES) {
    const fnRow = (over) => ({ functions: { [identity]: { ...PRE_STATE.functions[identity], exists: true, owner_is_login: true, ...over } } });
    assert.deepEqual(pre(fnRow({})), [], identity);
    assert.deepEqual(pre(fnRow({ owner_is_login: false })), ['functions_owned_by_login'], identity);
    assert.deepEqual(pre(fnRow({ acl: [...ACL, 'authenticated EXECUTE'] })), ['function_acl_replaceable'], identity);
    assert.deepEqual(pre(fnRow({ result: 'SETOF record' })), ['function_results_match'], identity);
  }
});

test('PostgreSQL 16: SQL 206 through the executor: SQL 193 and SQL 194 required, the pre-state as derived, the pending pin and drift cannot apply, one apply on the intended fingerprint, then refused; both earlier migrations read applied through SQL 206; a re-run keeps the fingerprint', { timeout: 600000 }, async (t) => {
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
  const fx = await releaseFixture(pg, 'pg-sql206-exec-', 31506, { extra: [SCHEMA] });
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
    const asOwner = async (...texts) => {
      const owner = await connectAs('checksops_admin');
      try {
        for (const text of texts) await owner.query(text);
      } finally {
        await owner.end();
      }
    };
    const bodyOf = async (identity) => (await admin.query('SELECT p.prosrc FROM pg_catalog.pg_proc p WHERE p.oid = pg_catalog.to_regprocedure($1)', [identity])).rows[0]?.prosrc ?? null;
    const CLAIM_194 = releaseFunctionDefinitions(SQL194).aws_endorsement_reminders_claim.prosrc;
    const FINISH_193 = releaseFunctionDefinitions(SQL193).aws_endorsement_reminder_finish.prosrc;
    const defs = releaseFunctionDefinitions(TEXT);
    const both = (value) => ({ sql194: value, sql193: value });

    // Without the earlier migrations the functions are missing prerequisites; with SQL 193 alone, SQL 194 is.
    const none = await inspect();
    for (const identity of IDENTITIES) assert.ok(none.release_sql_inspect.prerequisites_missing.includes(identity), identity);
    assert.deepEqual(none.release_sql_inspect.predecessors, both(false));
    assert.ok(none.precondition_failures.includes('predecessors_applied'));
    assert.ok(none.precondition_failures.includes('prerequisites_present'));
    await asOwner(SQL193);
    const only193 = await inspect();
    assert.deepEqual(only193.release_sql_inspect.predecessors, { sql194: false, sql193: true });
    assert.deepEqual(only193.release_sql_inspect.prerequisites_missing, ['column public.check_intake_items.endorsement_link_days']);
    await asOwner(SQL194);

    // The derived pre-state.
    const r = await inspect();
    assert.deepEqual(r.precondition_failures, [], JSON.stringify(r.release_sql_inspect));
    assert.deepEqual(r.release_sql_inspect.prerequisites_missing, []);
    assert.deepEqual(r.release_sql_inspect.predecessors, both(true));
    assert.equal(r.already_applied, false);
    assert.equal(r.live_definition_sha256, PRE, 'the live pre-state equals the one derived from the files');
    // The committed staging pin is pending: it cannot apply, even on exactly this pre-state.
    assert.equal(r.pin_executable, false);
    const pendingCopy = Object.freeze({ ...pendingPin(PINS[KEY]), expected_live_definition_sha256: PRE });
    assert.equal((await handlerFor(connect, { pins: { [KEY]: pendingCopy } })(releaseEvent({ pin: pendingCopy }))).ok, false);
    // Drift between the recorded pre-state and the apply refuses.
    assert.equal((await apply('f'.repeat(64))).code, CODES.DEPLOYMENT_COLLISION);
    assert.equal((await inspect()).live_definition_sha256, PRE);
    assert.deepEqual([await bodyOf(CLAIM), await bodyOf(FINISH)], [CLAIM_194, FINISH_193]);

    const applied = await apply(PRE);
    assert.equal(applied.ok, true, JSON.stringify(applied));
    assert.equal(applied.details.receipt.before_hash, PRE);
    assert.equal(applied.details.receipt.after_hash, PINS[KEY].intended_replacement_sha256);
    const after = await inspect();
    assert.equal(after.already_applied, true);
    assert.deepEqual(after.precondition_failures, []);
    assert.equal(after.live_definition_sha256, PINS[KEY].intended_replacement_sha256);
    assert.deepEqual([await bodyOf(CLAIM), await bodyOf(FINISH)], [defs.aws_endorsement_reminders_claim.prosrc, defs.aws_endorsement_reminder_finish.prosrc]);
    assert.equal(await bodyOf(MESSAGES), releaseFunctionDefinitions(SQL194).aws_endorsement_reminder_messages.prosrc, 'SQL 194\'s own function is untouched');
    for (const identity of IDENTITIES) {
      assert.equal((await admin.query('SELECT has_function_privilege(\'checksops\', $1, \'EXECUTE\') AS a', [identity])).rows[0].a, true, identity);
      assert.equal((await admin.query('SELECT has_function_privilege(\'authenticated\', $1, \'EXECUTE\') AS a', [identity])).rows[0].a, false, identity);
    }
    // A second apply: refused, the database already past the pinned pre-state.
    assert.notEqual((await apply(PRE)).ok, true);

    // The earlier migrations' own fingerprints have moved on; they read applied through SQL 206, SQL 194 only while its
    // messages function matches.
    for (const key of ['sql193', 'sql194']) assert.equal((await inspect(key)).already_applied, false, key);
    assert.deepEqual((await inspect()).release_sql_inspect.predecessors, both(true));
    await admin.query(`GRANT EXECUTE ON FUNCTION ${MESSAGES} TO authenticated`);
    try {
      const drifted = await inspect();
      assert.equal(drifted.already_applied, true);
      assert.deepEqual(drifted.release_sql_inspect.predecessors, { sql194: false, sql193: true });
    } finally {
      await admin.query(`REVOKE EXECUTE ON FUNCTION ${MESSAGES} FROM authenticated`);
    }
    assert.deepEqual((await inspect()).release_sql_inspect.predecessors, both(true));
    // A re-run of SQL 206's reviewed bytes keeps the fingerprint.
    await asOwner(TEXT);
    assert.equal((await inspect()).live_definition_sha256, PINS[KEY].intended_replacement_sha256);
  } finally {
    await fx.close();
  }
});
