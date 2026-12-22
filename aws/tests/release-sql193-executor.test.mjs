/**
 * SQL 193 (aws/workflows/sql/193_endorsement_daily_reminders.sql) in the staging guarded executor, on the release engine
 * shared with SQL 90-192 (scripts/deployment-guard/lib/release-sql-state.mjs). Daily endorsement reminder emails, the
 * database side. Owner 2026-12-14: "Once a check is reviewed and started for endorsing, emails automatically go out and
 * resend daily"; "yes start with daily reminder emails". release-sql90-97-executor.test.mjs runs what every release key
 * shares (SQL 193 included); this file covers what is new:
 *
 *   - the pin: staging-authorized (wave 85) from staging read-live run 49365082782, code-derived, selectable, packed, in step with the applied and retired production pin; no predecessor; only SQL 194
 *     supersedes and follows it, nothing refuses after it; the expected pre-state is the derived absent state;
 *   - the file and spec: two new functions (plpgsql, VOLATILE, SECURITY DEFINER, search_path public, row_security off,
 *     EXECUTE checksops and the owner); the file's prerequisite list is the spec's; pre- and post-conditions;
 *   - on PostgreSQL 16: the pre-state read back as derived; refused with a column missing or under FORCE ROW LEVEL
 *     SECURITY on a relation the functions use; the committed pin executable on it; a pending pin, drift and an unexpected pre-state cannot
 *     apply; one apply through the executor reaches the intended fingerprint, then is refused.
 * The behavior is aws/tests/sql193-endorsement-daily-reminders-pg.test.mjs.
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
  AUTHORIZED_SQL193_ENDORSEMENT_DAILY_REMINDERS,
  AUTHORIZED_STAGING_SQL,
  RELEASE_2026_10_17_PENDING_SQL_PINS as PINS,
  authorizationFingerprint,
  resolveAuthorizedMigration,
} from '../../scripts/deployment-guard/lib/sql-executor-auth.mjs';
import {
  RELEASE_SQL_KEYS,
  RELEASE_SQL_SPECS,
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
const NOW = '2026-12-14T12:00:00.000Z';
const KEY = 'sql193';
const CLAIM = 'public.aws_endorsement_reminders_claim(timestamp with time zone, integer)';
const FINISH = 'public.aws_endorsement_reminder_finish(uuid, boolean, text)';
const IDENTITIES = Object.freeze([CLAIM, FINISH]);
const CLAIM_RESULT = 'TABLE(endorsement_id uuid, check_id uuid, tenant_id uuid, payee_name text, contact_email text, token text, '
  + 'reminder_number integer, check_number text, carrier_name text, amount numeric, branding jsonb)';
const RELATIONS = Object.freeze(['public.check_endorsements', 'public.check_intake_items', 'public.endorsement_audit_log',
  'public.check_audit_log', 'public.tenants', 'public.tenant_email_settings']);
const ACL = Object.freeze(['checksops EXECUTE', 'owner EXECUTE']);
const sha = (text) => createHash('sha256').update(text).digest('hex');
const TEXT = fs.readFileSync(path.join(ROOT, PINS[KEY].filename), 'utf8');
const FILES = Object.freeze(Object.fromEntries(RELEASE_SQL_KEYS.map((key) => [key, path.join(ROOT, PINS[key].filename)])));
const READ_ONLY_STATEMENT_RE = /^\s*(SELECT|WITH|SAVEPOINT|RELEASE|ROLLBACK|BEGIN READ ONLY)\b/i;
const productionPin = () => JSON.parse(fs.readFileSync(path.join(ROOT, RELEASE_SQL_SPECS[KEY].production_pin_rel), 'utf8'));
/** The pre-state both databases are expected to have: neither function exists yet. */
const PRE = releaseStateHash(KEY, {});

/**
 * What SQL 193 reads beyond the release fixture (as aws/tests/sql193-endorsement-daily-reminders-pg.test.mjs builds it),
 * row security on; run as the superuser before everything is handed to checksops_admin.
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
    expiry: '2026-12-14T13:00:00.000Z',
    function_name: 'checksops-staging-guarded-sql-executor',
    build_timestamp: NOW,
    ...rest,
  };
  event.preflight_live_fingerprint = authorizationFingerprint(event);
  return event;
}
const inspectEvent = () => releaseEvent({ action: 'inspect', expected_live_definition_sha256: READ_LIVE_EXPECTED_SENTINEL });

function handlerFor(connect, { pins = {} } = {}) {
  process.env.SQL_EXECUTOR_CONSUMED_PATH = path.join(os.tmpdir(), `sql193-exec-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.json`);
  process.env.EXECUTOR_IDENTITY = 'checksops-staging-guarded-sql-executor';
  return createHandler({ connect, now: () => Date.parse(NOW), releaseSqlFiles: FILES, releaseSqlPins: { ...PINS, ...pins } });
}

test('pin: SQL 193 staging-authorized from its read-live, code-derived, selectable, packed, in step with the applied and retired production pin; no predecessor; the derived absent pre-state', () => {
  const pin = PINS[KEY];
  const spec = RELEASE_SQL_SPECS[KEY];
  const packed = Object.fromEntries(EXECUTOR_PACK_MEMBERS);
  const workflow = fs.readFileSync(path.join(ROOT, '.github/workflows/guarded-staging-sql-executor.yml'), 'utf8');
  assert.equal(AUTHORIZED_SQL193_ENDORSEMENT_DAILY_REMINDERS, pin);
  assert.equal(pin.filename, 'aws/workflows/sql/193_endorsement_daily_reminders.sql');
  assert.equal(pin.migration_id, '193_endorsement_daily_reminders');
  assert.equal(spec.choice, 'sql193-endorsement-daily-reminders');
  assert.doesNotMatch(spec.choice, /production/);
  assert.equal(sha(TEXT), pin.source_sha256);
  // Staging apply authorized (owner approved 2026-12-14) from staging read-live run 49365082782: already_applied false,
  // precondition_failures []. It read the derived absent pre-state.
  assertStagingPinState(assert, KEY, pin);
  assert.equal(pin.execute, true);
  assert.equal(pin.authorization, 'Owner approved 2026-12-14: staging apply (wave 85) from staging read-live run 49365082782');
  assert.equal(pin.expected_live_definition_sha256, PRE);
  assert.equal(pin.expected_live_definition_sha256, '37e05245fc0b8ce448ef3c732b274eff2106735bd12a6e1bb6ed2847a5cca644');
  assert.equal(releaseIntendedHash(KEY, TEXT), pin.intended_replacement_sha256);
  // The expected pre-state: both functions absent (read back on PostgreSQL 16 below); never the intended state.
  assert.equal(releaseStateText(KEY, {}).split('\n').slice(1).join('\n'), IDENTITIES.map((identity) => `function ${identity}: absent`).join('\n'));
  assert.notEqual(PRE, pin.intended_replacement_sha256);
  const runbook = fs.readFileSync(path.join(ROOT, 'ops/production-sql-193-apply.md'), 'utf8');
  for (const value of [PRE, pin.intended_replacement_sha256, pin.source_sha256,
    ...IDENTITIES.map((identity) => sha(releaseFunctionDefinitions(TEXT)[identity.slice('public.'.length, identity.indexOf('('))].prosrc))]) {
    assert.ok(runbook.includes(value), value);
  }
  assert.ok(runbook.includes(`\`\`\`\n${releaseStateText(KEY, releaseIntendedState(KEY, TEXT))}\n\`\`\``));
  assert.ok(runbook.includes(`\`\`\`\n${releaseStateText(KEY, {})}\n\`\`\``));
  assert.ok(runbook.includes("**Status:** applied in staging (wave 85, 2026-12-14, apply run 49377779471); staging acceptance: the staging apply under the owner's run approval; production pin execute-authorized on production's own pre-state (read-only inspect SSM `317429e4-c4c3-43ce-b148-57b48c6fc8f7`, 2026-12-14) by the owner-approved pin change; applied to production (2026-12-14); the production pin is retired (`execute: false`)."));
  assert.ok(AUTHORIZED_STAGING_SQL.includes(pin));
  assert.equal(resolveAuthorizedMigration({ filename: pin.filename }), pin);
  assert.equal(MIGRATIONS[spec.choice], pin);
  assert.equal(packed[pin.filename], `sql/${path.basename(pin.filename)}`);
  assert.match(workflow, new RegExp(`- ${spec.choice}\\n`));
  assert.match(workflow, /node --test aws\/tests\/release-sql193-executor\.test\.mjs/);
  assert.deepEqual([...pin.function_identities], [...IDENTITIES]);
  assert.deepEqual([...pin.function_identities], spec.functions.map((fn) => fn.identity));
  assert.deepEqual(spec.predecessors, []);
  for (const absent of ['supersedes', 'runs_before', 'refuse_after', 'production_only', 'production_noop']) assert.equal(spec[absent], undefined, absent);
  assert.equal(pin.superseded_intended_sha256, undefined);
  // Only SQL 194 (stakeholder fees, per-check link days, edited email message) and SQL 206 (fewer reminders, owner
  // 2026-12-21) supersede and follow SQL 193; nothing refuses after it.
  assert.deepEqual(RELEASE_SQL_KEYS.filter((key) => (RELEASE_SQL_SPECS[key].supersedes || []).includes(KEY)
    || (RELEASE_SQL_SPECS[key].refuse_after || []).some((m) => m.key === KEY)
    || (RELEASE_SQL_SPECS[key].predecessors || []).includes(KEY)), ['sql194', 'sql206', 'sql207']);
  // No other release migration creates, replaces, drops or re-grants either function, but SQL 194, which replaces the
  // claim in place (same result, same ACL), and SQL 206, which replaces both the same way, and SQL 207, which replaces both the same way.
  for (const key of RELEASE_SQL_KEYS.filter((k) => k !== KEY)) {
    const other = RELEASE_SQL_SPECS[key];
    const touched = [...(other.functions || []).map((fn) => fn.identity), ...(other.dropped_functions || []), ...(other.acl_functions || []).map((fn) => fn.identity)];
    if (key === 'sql194') {
      assert.deepEqual(touched.filter((identity) => IDENTITIES.includes(identity)), [IDENTITIES[0]], key);
      continue;
    }
    if (key === 'sql206') {
      assert.deepEqual(touched, [...IDENTITIES], key);
      continue;
    }
    assert.ok(!touched.some((identity) => IDENTITIES.includes(identity)), key);
  }
  // Under aws/ and supabase/migrations only this file defines them, SQL 194 after it (the claim, in place, and its own
  // aws_endorsement_reminder_messages) and SQL 206 (both, in place) and SQL 207 (both, in place).
  const sqlFiles = execFileSync('git', ['-C', ROOT, 'ls-files', 'aws/**/*.sql', 'supabase/migrations/*.sql'], { encoding: 'utf8' }).split('\n').filter(Boolean);
  const definers = sqlFiles.filter((file) => /CREATE\s+(?:OR\s+REPLACE\s+)?FUNCTION\s+public\.aws_endorsement_remind/i.test(fs.readFileSync(path.join(ROOT, file), 'utf8')));
  assert.deepEqual(definers, [pin.filename, 'aws/workflows/sql/194_review_fees_link_days_email_message.sql',
    'aws/workflows/sql/206_endorsement_fewer_reminders.sql']);
  const prod = productionPin();
  assert.equal(prod.migration, KEY);
  assert.equal(prod.intended_replacement_sha256, pin.intended_replacement_sha256);
  assert.equal(prod.intended_post_state.fingerprint, pin.intended_replacement_sha256);
  assert.equal(prod.staging_pin_commit, pin.commit);
  assert.equal(prod.source_sha256, pin.source_sha256);
  assert.deepEqual(prod.function_identities, [...IDENTITIES]);
  assert.deepEqual(prod.predecessors, []);
  // Production pin execute-authorized (owner-approved pin change of 2026-12-14) on the staging apply. Its pre-state is
  // production's own (read-only inspect SSM 317429e4): both functions absent, the same as the staging pin's.
  // Then applied 2026-12-14 ("Run the SQL 193 production apply after merging") and retired.
  assert.equal(prod.execute, false);
  assert.match(prod.authorization, /^Applied to production on 2026-12-14; execute is false again/);
  assert.equal(prod.applied.result, "applied");
  assert.equal(prod.expected_live_definition_sha256, prod.production_inspect.live_definition_sha256);
  assert.equal(prod.expected_live_definition_sha256, PRE);
  assert.equal(prod.expected_live_definition_sha256, pin.expected_live_definition_sha256);
  assert.notEqual(prod.expected_live_definition_sha256, pin.intended_replacement_sha256);
  assert.equal(prod.production_inspect.status, 'recorded');
  assert.equal(prod.staging_acceptance.ok, true);
  assert.equal(prod.staging_acceptance.reference, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/49377779471');
  assert.ok(prod.production_inspect.note.includes(PRE));
  assert.ok(prod.order_note.includes(PRE));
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

test('reviewed file and spec: two new SECURITY DEFINER functions, row security off, EXECUTE checksops and the owner; the file\'s prerequisite list; pre- and post-conditions', () => {
  assert.equal(releaseSqlExecutableText(KEY, TEXT), TEXT);
  const defs = releaseFunctionDefinitions(TEXT);
  assert.deepEqual(Object.keys(defs).sort(), ['aws_endorsement_reminder_finish', 'aws_endorsement_reminders_claim']);
  for (const def of Object.values(defs)) {
    assert.equal(def.language, 'plpgsql');
    assert.equal(def.volatility, 'v');
    assert.equal(def.parallel, 'u');
    assert.equal(def.security_definer, true);
    assert.deepEqual([...def.config].sort(), ['row_security=off', 'search_path=public']);
  }
  const intended = releaseIntendedState(KEY, TEXT);
  assert.equal(intended.functions[CLAIM].result, CLAIM_RESULT);
  assert.equal(intended.functions[FINISH].result, 'text');
  for (const identity of IDENTITIES) assert.deepEqual(intended.functions[identity].acl, [...ACL], identity);

  const spec = RELEASE_SQL_SPECS[KEY];
  assert.deepEqual(spec.functions, [
    { identity: CLAIM, acl: [...ACL], result: CLAIM_RESULT },
    { identity: FINISH, acl: [...ACL] },
  ]);
  assert.deepEqual(spec.definer_writes, [...RELATIONS]);
  // The file's prerequisite block names the tables and columns of the spec (role checksops added), and nothing else.
  const pairs = [...TEXT.matchAll(/\('([a-z_]+)', '([a-z_]+)'\)/g)].map((m) => [m[1], m[2]]);
  assert.equal(pairs.length, 32);
  const tables = [...new Set(pairs.map(([table]) => `public.${table}`))];
  assert.deepEqual(spec.prerequisites, [...tables, 'role checksops', ...pairs.map(([table, column]) => `column public.${table}.${column}`)]);
  for (const absent of ['tables', 'policies', 'views', 'column_acl', 'indexes', 'unique_covers', 'whole_tables', 'counts', 'dropped_functions',
    'triggers', 'table_privileges', 'acl_functions', 'render', 'production_noop', 'added_columns', 'altered_relations', 'dropped_triggers',
    'constraints', 'extra_preconditions']) {
    assert.equal(spec[absent], undefined, absent);
  }
  // Outside the bodies: the prerequisite DO block, two CREATE OR REPLACE FUNCTION, for each one REVOKE ALL FROM PUBLIC, one
  // GRANT EXECUTE to checksops and one COMMENT; nothing else.
  const strip = (text) => text.replace(/--[^\n]*/g, '');
  const code = strip(TEXT);
  assert.equal([...code.matchAll(/\bDO\s+\$sql193_prerequisites\$/g)].length, 1);
  assert.match(code, /sql193_prerequisite_missing/);
  assert.equal([...code.matchAll(/\bCREATE OR REPLACE FUNCTION\b/g)].length, 2);
  assert.deepEqual([...code.matchAll(/^GRANT\b.*$/gm)].map((m) => m[0]), [
    'GRANT EXECUTE ON FUNCTION public.aws_endorsement_reminders_claim(timestamptz, integer) TO checksops;',
    'GRANT EXECUTE ON FUNCTION public.aws_endorsement_reminder_finish(uuid, boolean, text) TO checksops;',
  ]);
  assert.deepEqual([...code.matchAll(/^REVOKE\b.*$/gm)].map((m) => m[0]), [
    'REVOKE ALL ON FUNCTION public.aws_endorsement_reminders_claim(timestamptz, integer) FROM PUBLIC;',
    'REVOKE ALL ON FUNCTION public.aws_endorsement_reminder_finish(uuid, boolean, text) FROM PUBLIC;',
  ]);
  const outsideBodies = code.replace(/\$([A-Za-z0-9_]*)\$[\s\S]*?\$\1\$/g, '');
  assert.equal([...outsideBodies.matchAll(/\bCOMMENT ON FUNCTION\b/g)].length, 2);
  for (const forbidden of [/\bDROP\b/, /\bALTER\b/, /\bCREATE\s+(TABLE|POLICY|VIEW|INDEX|TRIGGER)\b/i,
    /\bTRUNCATE\b/i, /\bINSERT\s+INTO\b/i, /\bUPDATE\s+public\./i, /\bDELETE\s+FROM\b/i, /\bBEGIN\s*;/i, /\bCOMMIT\b/, /\bPOLICY\b/]) {
    assert.doesNotMatch(outsideBodies, forbidden, String(forbidden));
  }
  const scope = releaseUnrelatedScope(KEY);
  assert.deepEqual(scope.skip_functions, [...IDENTITIES]);
  assert.deepEqual(scope.skip_views, []);

  assert.deepEqual(releaseStateText(KEY, intended).split('\n'), [
    'release sql193 v1',
    `function ${CLAIM}: lang=plpgsql vol=v parallel=u secdef=true result=${CLAIM_RESULT} config=row_security=off;search_path=public prosrc=${sha(defs.aws_endorsement_reminders_claim.prosrc)} acl=checksops EXECUTE;owner EXECUTE`,
    `function ${FINISH}: lang=plpgsql vol=v parallel=u secdef=true result=text config=row_security=off;search_path=public prosrc=${sha(defs.aws_endorsement_reminder_finish.prosrc)} acl=checksops EXECUTE;owner EXECUTE`,
  ]);

  // Pre-conditions: both functions absent passes; a relation unreachable or missing refuses; a function present owned by
  // another role, with another grant or another result refuses.
  const definer = Object.fromEntries(RELATIONS.map((table) => [table, true]));
  const base = { prerequisites_missing: [], predecessors_applied: true, successors_applied: [], dropped_function_callers: [], dependents: {}, definer };
  const fn = (identity, acl, over = {}) => ({ functions: { [identity]: { ...intended.functions[identity], owner_is_login: true, acl: [...acl], ...over } } });
  const pre = (over = {}) => releaseSharedPreconditionFailures(KEY, { ...base, ...over }, TEXT);
  assert.deepEqual(pre(), []);
  for (const table of RELATIONS) {
    assert.deepEqual(pre({ definer: { ...definer, [table]: false } }), ['definer_can_write_relations'], table);
  }
  assert.ok(pre({ prerequisites_missing: ['column public.check_endorsements.token_expires_at'] }).includes('prerequisites_present'));
  for (const identity of IDENTITIES) {
    assert.deepEqual(pre(fn(identity, ACL)), [], identity);
    assert.deepEqual(pre(fn(identity, ['PUBLIC EXECUTE', ...ACL])), [], identity);
    assert.deepEqual(pre(fn(identity, [...ACL, 'authenticated EXECUTE'])), ['function_acl_replaceable'], identity);
    assert.deepEqual(pre(fn(identity, ACL, { owner_is_login: false })), ['functions_owned_by_login'], identity);
    assert.deepEqual(pre(fn(identity, ACL, { result: 'SETOF record' })), ['function_results_match'], identity);
  }
  // Post-conditions: the intended fingerprint with both functions owned by the login.
  const post = (over = {}) => ({
    live_definition_sha256: PINS[KEY].intended_replacement_sha256,
    functions: Object.fromEntries(IDENTITIES.map((identity) => [identity, { exists: true, owner_is_login: true }])),
    ...over,
  });
  assert.deepEqual(releaseSharedPostconditionFailures(KEY, {}, post(), PINS[KEY]), []);
  assert.deepEqual(releaseSharedPostconditionFailures(KEY, {}, post({ live_definition_sha256: PRE }), PINS[KEY]), ['intended_state']);
});

test('PostgreSQL 16: SQL 193 through the executor: the pre-state as derived; refused with a column missing or under FORCE ROW LEVEL SECURITY; the pending pin, drift and an unexpected pre-state cannot apply; one apply on the intended fingerprint, then refused', { timeout: 600000 }, async (t) => {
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
  const fx = await releaseFixture(pg, 'pg-sql193-exec-', 61930, { extra: [SCHEMA] });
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
    const procs = async () => (await admin.query(`SELECT p.oid::regprocedure::text AS identity, pg_catalog.pg_get_userbyid(p.proowner) AS owner,
        p.prosecdef, p.proconfig, pg_catalog.pg_get_function_result(p.oid) AS result,
        (SELECT pg_catalog.array_agg(g.name ORDER BY g.name)::text[] FROM (SELECT CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_catalog.pg_get_userbyid(a.grantee)::text END AS name
           FROM pg_catalog.aclexplode(p.proacl) a WHERE a.privilege_type = 'EXECUTE') g) AS execute
      FROM pg_catalog.pg_proc p WHERE p.proname IN ('aws_endorsement_reminders_claim', 'aws_endorsement_reminder_finish') ORDER BY p.proname DESC`)).rows;
    const allOk = RELATIONS.map((table) => ({ name: table.replace(/^public\./, ''), ok: true }));

    // The pre-state both databases are expected to have: neither function, every prerequisite, every relation reachable.
    const pre = await inspect();
    assert.deepEqual(pre.precondition_failures, [], JSON.stringify(pre.release_sql_inspect));
    assert.deepEqual(pre.release_sql_inspect.prerequisites_missing, []);
    assert.deepEqual(pre.release_sql_inspect.predecessors, {});
    assert.deepEqual(pre.release_sql_inspect.definer_writes, allOk);
    assert.equal(pre.already_applied, false);
    assert.equal(pre.live_definition_sha256, PRE, 'the live pre-state equals the derived absent state');
    assert.deepEqual(await procs(), []);
    // The committed staging pin is staging-authorized on this state: executable, preconditions met.
    assert.equal(pre.pin_executable, true);
    assert.equal(pre.apply_preconditions_met, true);
    // A pending pin cannot apply, even on exactly this pre-state (pend a copy of the committed pin).
    const pendingCopy = Object.freeze({ ...pendingPin(PINS[KEY]), expected_live_definition_sha256: PRE });
    assert.equal((await handlerFor(connect, { pins: { [KEY]: pendingCopy } })(releaseEvent({ pin: pendingCopy }))).ok, false);
    assert.deepEqual(await procs(), []);

    // Any relation under FORCE ROW LEVEL SECURITY (the DEFINER owner, with row security off, would fail): refused.
    for (const table of RELATIONS) {
      await admin.query(`ALTER TABLE ${table} FORCE ROW LEVEL SECURITY`);
      const forced = await inspect();
      assert.deepEqual(forced.precondition_failures, ['definer_can_write_relations'], `${table}: ${JSON.stringify(forced.release_sql_inspect)}`);
      assert.equal((await apply(PRE)).code, CODES.DEPLOYMENT_COLLISION, table);
      assert.deepEqual(await procs(), [], table);
      await admin.query(`ALTER TABLE ${table} NO FORCE ROW LEVEL SECURITY`);
    }
    // tenant_email_settings missing: unreachable, refused.
    await admin.query('ALTER TABLE public.tenant_email_settings RENAME TO tenant_email_settings_moved');
    assert.deepEqual((await inspect()).precondition_failures, ['definer_can_write_relations']);
    await admin.query('ALTER TABLE public.tenant_email_settings_moved RENAME TO tenant_email_settings');
    assert.deepEqual((await inspect()).precondition_failures, []);

    // A column the functions read missing: refused, nothing applied.
    await admin.query('ALTER TABLE public.check_endorsements RENAME COLUMN token_expires_at TO token_expires_at_moved');
    const missing = await inspect();
    assert.ok(missing.release_sql_inspect.prerequisites_missing.includes('column public.check_endorsements.token_expires_at'), JSON.stringify(missing.release_sql_inspect.prerequisites_missing));
    assert.ok(missing.precondition_failures.includes('prerequisites_present'));
    assert.equal((await apply(missing.live_definition_sha256)).code, CODES.DEPLOYMENT_COLLISION);
    await admin.query('ALTER TABLE public.check_endorsements RENAME COLUMN token_expires_at_moved TO token_expires_at');
    assert.deepEqual((await inspect()).precondition_failures, []);
    assert.deepEqual(await procs(), []);

    // A pin recording the intended state or an unknown hash as the pre-state is refused.
    assert.equal((await apply(PINS[KEY].intended_replacement_sha256)).code, CODES.INVALID_MANIFEST);
    assert.equal((await apply('f'.repeat(64))).code, CODES.DEPLOYMENT_COLLISION);
    // Drift between the recorded pre-state and the apply: a function of that name appears (another body) after the read.
    await admin.query(`CREATE FUNCTION ${FINISH.replace('(uuid, boolean, text)', '(_e uuid, _s boolean, _x text)')} RETURNS text LANGUAGE sql AS $$ SELECT 'x' $$`);
    assert.equal((await apply(PRE)).code, CODES.DEPLOYMENT_COLLISION);
    await admin.query(`DROP FUNCTION ${FINISH}`);
    assert.deepEqual(await procs(), []);
    assert.equal((await inspect()).live_definition_sha256, PRE);

    // One apply on the intended fingerprint: both functions, owned by the login, EXECUTE checksops and the owner only.
    const applied = await apply(PRE);
    assert.equal(applied.ok, true, JSON.stringify(applied));
    assert.equal(applied.details.receipt.before_hash, PRE);
    assert.equal(applied.details.receipt.after_hash, PINS[KEY].intended_replacement_sha256);
    const after = await inspect();
    assert.equal(after.already_applied, true);
    assert.equal(after.live_definition_sha256, PINS[KEY].intended_replacement_sha256);
    assert.deepEqual(after.precondition_failures, []);
    assert.deepEqual(after.release_sql_inspect.functions.map((row) => row.state), ['intended', 'intended']);
    assert.deepEqual(await procs(), [
      { identity: 'aws_endorsement_reminders_claim(timestamp with time zone,integer)', owner: 'checksops_admin', prosecdef: true,
        proconfig: ['search_path=public', 'row_security=off'], result: CLAIM_RESULT, execute: ['checksops', 'checksops_admin'] },
      { identity: 'aws_endorsement_reminder_finish(uuid,boolean,text)', owner: 'checksops_admin', prosecdef: true,
        proconfig: ['search_path=public', 'row_security=off'], result: 'text', execute: ['checksops', 'checksops_admin'] },
    ]);
    // A second apply: refused, the database already past the pinned pre-state.
    assert.equal((await apply(PRE)).code, CODES.UNRELATED_MUTATION);
    assert.equal((await inspect()).live_definition_sha256, PINS[KEY].intended_replacement_sha256);
  } finally {
    await fx.close();
  }
});
