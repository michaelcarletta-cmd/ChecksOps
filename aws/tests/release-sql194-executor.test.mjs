/**
 * SQL 194 (aws/workflows/sql/194_review_fees_link_days_email_message.sql) in the staging guarded executor, on the release
 * engine shared with SQL 90-193 (scripts/deployment-guard/lib/release-sql-state.mjs). Stakeholder fees, per-check signing
 * link days and an edited endorsement email. Owner 2026-12-14: "I want all of these built".
 * release-sql90-97-executor.test.mjs runs what every release key shares (SQL 194 included); this file covers what is new:
 *
 *   - the pin: staging-authorized (wave 86) from staging read-live run 49408982343, code-derived, selectable, packed, in step with the applied and retired production pin; predecessor SQL 193,
 *     supersedes SQL 193 (its aws_endorsement_reminders_claim replaced in place), with superseded_intended_sha256.sql193
 *     derived from the two files; SQL 193's own values unchanged;
 *   - the file and spec: five columns with their grants, six CHECKs, one policy, the claim with SQL 193's signature,
 *     result, attributes and ACL and a new body, one new function; the expected pre-state derived from SQL 193's bytes;
 *   - on PostgreSQL 16 (SQL 193 applied as the owner): without SQL 193 the prerequisites and the predecessor refuse; the
 *     pre-state read back as derived; the committed pin executable on it; a pending pin and drift cannot apply; one apply through the executor
 *     reaches the intended fingerprint, then is refused; SQL 193 still reads applied, now through SQL 194, and only while
 *     its finish function matches; a re-run of SQL 194's bytes keeps the fingerprint.
 * The behavior is aws/tests/sql194-review-fees-link-days-email-message-pg.test.mjs.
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
  AUTHORIZED_SQL194_REVIEW_FEES_LINK_DAYS_EMAIL_MESSAGE,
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
const NOW = '2026-12-14T12:00:00.000Z';
const KEY = 'sql194';
const CLAIM = 'public.aws_endorsement_reminders_claim(timestamp with time zone, integer)';
const MESSAGES = 'public.aws_endorsement_reminder_messages(uuid[])';
const FINISH = 'public.aws_endorsement_reminder_finish(uuid, boolean, text)';
const IDENTITIES = Object.freeze([CLAIM, MESSAGES]);
const ACL = Object.freeze(['checksops EXECUTE', 'owner EXECUTE']);
const UPDATE_ACL = Object.freeze(['authenticated UPDATE', 'checksops UPDATE']);
const RELATIONS = Object.freeze(['public.check_endorsements', 'public.check_intake_items', 'public.tenants', 'public.tenant_email_settings']);
const ALTERED = Object.freeze(['public.check_stakeholders', 'public.check_intake_items', 'public.check_endorsements']);
const COLUMNS = Object.freeze([
  ['public.check_stakeholders', 'fee_type', 'text'], ['public.check_stakeholders', 'fee_percent', 'numeric(7,4)'],
  ['public.check_stakeholders', 'fee_amount', 'numeric(12,2)'], ['public.check_intake_items', 'endorsement_link_days', 'integer'],
  ['public.check_endorsements', 'email_message', 'text'],
]);
const sha = (text) => createHash('sha256').update(text).digest('hex');
const TEXT = fs.readFileSync(path.join(ROOT, PINS[KEY].filename), 'utf8');
const SQL193 = fs.readFileSync(path.join(ROOT, PINS.sql193.filename), 'utf8');
/** The pre-state both databases are expected to have: SQL 193's claim, every other object absent. */
const SQL193_STATE = releaseIntendedState('sql193', SQL193);
const PRE_STATE = Object.freeze({ functions: { [CLAIM]: SQL193_STATE.functions[CLAIM] } });
const PRE = releaseStateHash(KEY, PRE_STATE);
const FILES = Object.freeze(Object.fromEntries(RELEASE_SQL_KEYS.map((key) => [key, path.join(ROOT, PINS[key].filename)])));
const READ_ONLY_STATEMENT_RE = /^\s*(SELECT|WITH|SAVEPOINT|RELEASE|ROLLBACK|BEGIN READ ONLY)\b/i;
const productionPin = () => JSON.parse(fs.readFileSync(path.join(ROOT, RELEASE_SQL_SPECS[KEY].production_pin_rel), 'utf8'));

/**
 * What SQL 193 and SQL 194 read beyond the release fixture (as aws/tests/sql194-review-fees-link-days-email-message-pg
 * .test.mjs builds it), row security on; run as the superuser before everything is handed to checksops_admin.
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
    expiry: '2026-12-14T13:00:00.000Z',
    function_name: 'checksops-staging-guarded-sql-executor',
    build_timestamp: NOW,
    ...rest,
  };
  event.preflight_live_fingerprint = authorizationFingerprint(event);
  return event;
}
const inspectEvent = (key = KEY) => releaseEvent({ key, action: 'inspect', expected_live_definition_sha256: READ_LIVE_EXPECTED_SENTINEL });

function handlerFor(connect, { pins = {} } = {}) {
  process.env.SQL_EXECUTOR_CONSUMED_PATH = path.join(os.tmpdir(), `sql194-exec-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.json`);
  process.env.EXECUTOR_IDENTITY = 'checksops-staging-guarded-sql-executor';
  return createHandler({ connect, now: () => Date.parse(NOW), releaseSqlFiles: FILES, releaseSqlPins: { ...PINS, ...pins } });
}

test('pin: SQL 194 staging-authorized from its read-live, code-derived, selectable, packed, in step with the applied and retired production pin; predecessor SQL 193, supersedes SQL 193; the derived pre-state', () => {
  const pin = PINS[KEY];
  const spec = RELEASE_SQL_SPECS[KEY];
  const packed = Object.fromEntries(EXECUTOR_PACK_MEMBERS);
  const workflow = fs.readFileSync(path.join(ROOT, '.github/workflows/guarded-staging-sql-executor.yml'), 'utf8');
  assert.equal(AUTHORIZED_SQL194_REVIEW_FEES_LINK_DAYS_EMAIL_MESSAGE, pin);
  assert.equal(pin.filename, 'aws/workflows/sql/194_review_fees_link_days_email_message.sql');
  assert.equal(pin.migration_id, '194_review_fees_link_days_email_message');
  assert.equal(spec.choice, 'sql194-review-fees-link-days-email-message');
  assert.doesNotMatch(spec.choice, /production/);
  assert.equal(sha(TEXT), pin.source_sha256);
  // Staging apply authorized (owner approved 2026-12-14) from staging read-live run 49408982343: already_applied false,
  // precondition_failures []. It read the derived pre-state.
  assertStagingPinState(assert, KEY, pin);
  assert.equal(pin.execute, true);
  assert.equal(pin.authorization, 'Owner approved 2026-12-14: staging apply (wave 86) from staging read-live run 49408982343');
  assert.equal(pin.expected_live_definition_sha256, PRE);
  assert.equal(pin.expected_live_definition_sha256, '5195b0cd56a24f3f6ab81f13a3022fbe9234cd1fba5ea4590f154efadc8e5e38');
  assert.equal(releaseIntendedHash(KEY, TEXT), pin.intended_replacement_sha256);
  assert.notEqual(PRE, pin.intended_replacement_sha256);
  assert.notEqual(PRE, releaseStateHash(KEY, {}), 'the pre-state is SQL 193\'s claim, not an absent one');
  assert.ok(RELEASE_STAGING_SQL_KEYS.includes(KEY));
  // SQL 193 after SQL 194: its finish function as SQL 193 renders it, the claim as SQL 194 renders it. SQL 193's own
  // intended value is unchanged.
  assert.deepEqual(Object.keys(pin.superseded_intended_sha256), ['sql193']);
  assert.equal(releaseSupersededIntendedHash('sql193', SQL193, KEY, TEXT), pin.superseded_intended_sha256.sql193);
  assert.notEqual(pin.superseded_intended_sha256.sql193, releaseIntendedHash('sql193', SQL193));
  assert.equal(releaseIntendedHash('sql193', SQL193), PINS.sql193.intended_replacement_sha256);
  // The runbook names the pre-state and intended state (derived here), the fingerprints and the source.
  const runbook = fs.readFileSync(path.join(ROOT, 'ops/production-sql-194-apply.md'), 'utf8');
  for (const value of [PRE, pin.intended_replacement_sha256, pin.source_sha256, pin.superseded_intended_sha256.sql193]) {
    assert.ok(runbook.includes(value), value);
  }
  assert.ok(runbook.includes(`\`\`\`\n${releaseStateText(KEY, releaseIntendedState(KEY, TEXT))}\n\`\`\``));
  assert.ok(runbook.includes(`\`\`\`\n${releaseStateText(KEY, PRE_STATE)}\n\`\`\``));
  assert.ok(runbook.includes("**Status:** applied in staging (wave 86, 2026-12-14, apply run 49415249428); staging acceptance: the staging apply under the owner's run approval; production pin execute-authorized on production's own pre-state (read-only inspect SSM `229a25e2-873b-458c-af1f-03f051ab0878`, 2026-12-14) by the owner-approved pin change; applied to production (2026-12-14); the production pin is retired (`execute: false`)."));
  assert.ok(AUTHORIZED_STAGING_SQL.includes(pin));
  assert.equal(resolveAuthorizedMigration({ filename: pin.filename }), pin);
  assert.equal(MIGRATIONS[spec.choice], pin);
  assert.equal(packed[pin.filename], `sql/${path.basename(pin.filename)}`);
  assert.match(workflow, new RegExp(`- ${spec.choice}\\n`));
  assert.match(workflow, /node --test aws\/tests\/release-sql194-executor\.test\.mjs/);
  assert.deepEqual([...pin.function_identities], [...IDENTITIES]);
  assert.deepEqual(spec.functions.map((fn) => fn.identity), [...IDENTITIES]);
  assert.deepEqual(spec.predecessors, ['sql193']);
  assert.deepEqual(spec.supersedes, ['sql193']);
  for (const absent of ['runs_before', 'refuse_after', 'production_only', 'production_noop']) assert.equal(spec[absent], undefined, absent);
  // Only SQL 194 and SQL 206 (fewer reminders, owner 2026-12-21) supersede SQL 193; only SQL 206 supersedes and follows
  // SQL 194; nothing refuses after it.
  assert.deepEqual(RELEASE_SQL_KEYS.filter((key) => (RELEASE_SQL_SPECS[key].supersedes || []).includes('sql193')), [KEY, 'sql206']);
  assert.deepEqual(RELEASE_SQL_KEYS.filter((key) => (RELEASE_SQL_SPECS[key].supersedes || []).includes(KEY)
    || (RELEASE_SQL_SPECS[key].refuse_after || []).some((m) => m.key === KEY)
    || (RELEASE_SQL_SPECS[key].predecessors || []).includes(KEY)), ['sql206''sql207']);
  // No release migration but SQL 193 and SQL 206 and SQL 207 defines the claim; none defines the messages function.
  for (const key of RELEASE_SQL_KEYS.filter((k) => k !== KEY)) {
    const other = RELEASE_SQL_SPECS[key];
    const touched = [...(other.functions || []).map((fn) => fn.identity), ...(other.dropped_functions || []), ...(other.acl_functions || []).map((fn) => fn.identity)];
    assert.ok(!touched.includes(CLAIM) || ['sql193', 'sql206'].includes(key), `${key} ${CLAIM}`);
    assert.ok(!touched.includes(MESSAGES), `${key} ${MESSAGES}`);
  }
  // Under aws/ and supabase/migrations only SQL 193, this file and SQL 206 define the reminder functions.
  const sqlFiles = execFileSync('git', ['-C', ROOT, 'ls-files', 'aws/**/*.sql', 'supabase/migrations/*.sql'], { encoding: 'utf8' }).split('\n').filter(Boolean);
  const definers = sqlFiles.filter((file) => /CREATE\s+(?:OR\s+REPLACE\s+)?FUNCTION\s+public\.aws_endorsement_remind/i.test(fs.readFileSync(path.join(ROOT, file), 'utf8')));
  assert.deepEqual(definers, [PINS.sql193.filename, pin.filename, PINS.sql206.filename, PINS.sql207.filename]);
  // No release migration but this one adds or grants the new columns.
  for (const key of RELEASE_SQL_KEYS.filter((k) => k !== KEY)) {
    const other = RELEASE_SQL_SPECS[key];
    for (const c of [...(other.added_columns || []), ...(other.column_acl || [])]) {
      assert.ok(!COLUMNS.some(([table, column]) => c.table === table && c.column === column), `${key} ${c.table}.${c.column}`);
    }
  }
  const prod = productionPin();
  assert.equal(prod.migration, KEY);
  assert.equal(prod.intended_replacement_sha256, pin.intended_replacement_sha256);
  assert.equal(prod.intended_post_state.fingerprint, pin.intended_replacement_sha256);
  assert.equal(prod.staging_pin_commit, pin.commit);
  assert.equal(prod.source_sha256, pin.source_sha256);
  assert.deepEqual(prod.function_identities, [...pin.function_identities]);
  assert.deepEqual(prod.predecessors, ['sql193']);
  // Production pin execute-authorized (owner-approved pin change of 2026-12-14) on the staging apply. Its pre-state is
  // production's own (read-only inspect SSM 229a25e2): SQL 193's claim in place, the same as the staging pin's.
  // Then applied 2026-12-14 (the owner's "Yes" to "Should I run the SQL 194 production apply now?") and retired.
  assert.equal(prod.execute, false);
  assert.match(prod.authorization, /^Applied to production on 2026-12-14; execute is false again/);
  assert.equal(prod.applied.result, 'applied');
  assert.equal(prod.expected_live_definition_sha256, prod.production_inspect.live_definition_sha256);
  assert.equal(prod.expected_live_definition_sha256, PRE);
  assert.equal(prod.expected_live_definition_sha256, pin.expected_live_definition_sha256);
  assert.notEqual(prod.expected_live_definition_sha256, pin.intended_replacement_sha256);
  assert.equal(prod.production_inspect.status, 'recorded');
  assert.equal(prod.staging_acceptance.ok, true);
  assert.equal(prod.staging_acceptance.reference, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/49415249428');
  assert.ok(prod.production_inspect.note.includes(PRE));
  assert.ok(prod.order_note.includes(PRE));
  assert.ok(prod.order_note.includes(pin.superseded_intended_sha256.sql193));
  assert.ok(prod.intended_post_state.note.includes(pin.intended_replacement_sha256));
  // SQL 193's pins are as applied and retired; this change does not touch them.
  assert.equal(PINS.sql193.execute, true, 'the staging sql193 pin as committed');
  const sql193 = JSON.parse(fs.readFileSync(path.join(ROOT, RELEASE_SQL_SPECS.sql193.production_pin_rel), 'utf8'));
  assert.equal(sql193.execute, false);
  assert.equal(sql193.applied.result, 'applied');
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

test('reviewed file and spec: five columns with column UPDATE, six CHECKs, one member UPDATE policy, SQL 193\'s claim with a new body and one new function; the file\'s prerequisite list; pre-conditions', () => {
  assert.equal(releaseSqlExecutableText(KEY, TEXT), TEXT);
  const defs = releaseFunctionDefinitions(TEXT);
  const old = releaseFunctionDefinitions(SQL193);
  assert.deepEqual(Object.keys(defs), ['aws_endorsement_reminders_claim', 'aws_endorsement_reminder_messages']);
  const claim = 'aws_endorsement_reminders_claim';
  for (const field of ['language', 'volatility', 'parallel', 'security_definer', 'result']) assert.equal(defs[claim][field], old[claim][field], field);
  assert.deepEqual([...defs[claim].config].sort(), [...old[claim].config].sort());
  assert.notEqual(defs[claim].prosrc, old[claim].prosrc);
  // The only change to the claim: the link is kept working the check's days, else 30.
  assert.equal(defs[claim].prosrc.replace("COALESCE(c.endorsement_link_days, 30) AS link_days,\n           ", '')
    .replace('v_now + make_interval(days => r.link_days)', "v_now + interval '30 days'"), old[claim].prosrc);
  const messages = defs.aws_endorsement_reminder_messages;
  assert.equal(messages.language, 'sql');
  assert.equal(messages.volatility, 's');
  assert.equal(messages.security_definer, true);
  assert.deepEqual([...messages.config].sort(), ['row_security=off', 'search_path=public']);
  assert.match(TEXT, /RAISE EXCEPTION 'sql194_prerequisite_missing/);

  const spec = RELEASE_SQL_SPECS[KEY];
  assert.deepEqual(spec.functions.map((fn) => [fn.identity, fn.acl]), IDENTITIES.map((identity) => [identity, [...ACL]]));
  assert.deepEqual(RELEASE_SQL_SPECS.sql193.functions.find((f) => f.identity === CLAIM), spec.functions[0]);
  assert.deepEqual(spec.definer_writes, [...RELATIONS]);
  assert.deepEqual(spec.altered_relations, [...ALTERED]);
  assert.deepEqual(spec.added_columns.map((c) => [c.table, c.column, c.type]), COLUMNS.map((c) => [...c]));
  for (const c of spec.added_columns) {
    assert.equal(c.notnull, false);
    assert.equal(c.default, null);
    assert.deepEqual(c.acl, [...UPDATE_ACL]);
  }
  assert.deepEqual(spec.constraints.map((c) => c.name), ['check_stakeholders_fee_type_check', 'check_stakeholders_fee_percent_check',
    'check_stakeholders_fee_amount_check', 'check_stakeholders_fee_consistent', 'check_intake_items_endorsement_link_days_check',
    'check_endorsements_email_message_check']);
  assert.deepEqual(spec.policies.map((p) => [p.table, p.name, p.cmd, p.roles, p.permissive]),
    [['public.check_stakeholders', 'aws_member_update_check_stakeholders', 'UPDATE', ['authenticated'], true]]);
  for (const kind of ['tables', 'triggers', 'table_privileges', 'column_acl', 'acl_functions', 'dropped_functions', 'dropped_policies', 'views', 'indexes', 'dropped_triggers', 'altered_columns', 'counts', 'extra_preconditions', 'render', 'whole_tables', 'unique_covers']) {
    assert.equal(spec[kind], undefined, kind);
  }
  // The file's own prerequisite list is in the spec's.
  const block = TEXT.slice(TEXT.indexOf('DO $sql194_prerequisites$'), TEXT.lastIndexOf('$sql194_prerequisites$;'));
  const pairs = [...block.matchAll(/\('([a-z_]+)', '([a-z_]+)'\)/g)].map((m) => `column public.${m[1]}.${m[2]}`);
  assert.ok(pairs.length > 20);
  for (const name of pairs) assert.ok(spec.prerequisites.includes(name), name);
  for (const name of ['role checksops', 'role authenticated', CLAIM, 'public.aws_is_authenticated()', 'public.aws_user_tenant_ids()']) {
    assert.ok(spec.prerequisites.includes(name), name);
  }
  // Outside the dollar-quoted bodies: the DO blocks, the ALTER TABLEs, the grants and the two functions; no DROP, no row
  // change, no table-level grant.
  const code = TEXT.replace(/--[^\n]*/g, '');
  const outside = code.replace(/\$([A-Za-z0-9_]*)\$[\s\S]*?\$\1\$/g, '$$body$$');
  const bare = outside.replace(/'(?:[^']|'')*'/g, "''");
  assert.equal([...outside.matchAll(/\bDO\s+\$/g)].length, 3);
  assert.deepEqual([...outside.matchAll(/\bCREATE\s+(?:OR\s+REPLACE\s+)?(?:UNIQUE\s+)?(TABLE|INDEX|FUNCTION|POLICY|TRIGGER|VIEW)\s+(?:IF\s+NOT\s+EXISTS\s+)?(\S+?)(?:\(|\s)/gi)].map((m) => `${m[1].toUpperCase()} ${m[2]}`),
    ['FUNCTION public.aws_endorsement_reminders_claim', 'FUNCTION public.aws_endorsement_reminder_messages']);
  assert.deepEqual([...bare.matchAll(/\b(GRANT|REVOKE)\s+[^;]+;/gi)].map((m) => m[0].replace(/\s+/g, ' ')), [
    'GRANT UPDATE (fee_type, fee_percent, fee_amount) ON TABLE public.check_stakeholders TO checksops, authenticated;',
    'GRANT UPDATE (endorsement_link_days) ON TABLE public.check_intake_items TO checksops, authenticated;',
    'GRANT UPDATE (email_message) ON TABLE public.check_endorsements TO checksops, authenticated;',
    'REVOKE ALL ON FUNCTION public.aws_endorsement_reminders_claim(timestamptz, integer) FROM PUBLIC;',
    'GRANT EXECUTE ON FUNCTION public.aws_endorsement_reminders_claim(timestamptz, integer) TO checksops;',
    'REVOKE ALL ON FUNCTION public.aws_endorsement_reminder_messages(uuid[]) FROM PUBLIC;',
    'GRANT EXECUTE ON FUNCTION public.aws_endorsement_reminder_messages(uuid[]) TO checksops;',
  ]);
  assert.deepEqual([...bare.matchAll(/\bALTER\s+TABLE\s+(\S+)/gi)].map((m) => m[1]),
    ['public.check_stakeholders', 'public.check_intake_items', 'public.check_endorsements']);
  for (const forbidden of [/\bDROP\b/i, /\bFORCE\b/i, /\bBEGIN\s*;/i, /\bCOMMIT\b/i, /\bTRUNCATE\b/i, /\bSECURITY\s+INVOKER\b/i, /\bTRIGGER\b/i, /\bDISABLE\b/i]) {
    assert.doesNotMatch(bare, forbidden, String(forbidden));
  }
  assert.deepEqual([...bare.matchAll(/\b(INSERT\s+INTO|DELETE\s+FROM)\s+(public\.\w+)/gi)], []);

  const scope = releaseUnrelatedScope(KEY);
  assert.deepEqual(scope.skip_functions, [...IDENTITIES]);
  assert.deepEqual(scope.skip_columns, COLUMNS.map(([table, column]) => `${table}.${column}`));
  assert.deepEqual(scope.skip_policies, ['public.check_stakeholders.aws_member_update_check_stakeholders']);
  assert.equal(scope.skip_constraints.length, 6);
  const intended = releaseIntendedState(KEY, TEXT);
  assert.equal(intended.functions[CLAIM].result, SQL193_STATE.functions[CLAIM].result);
  assert.equal(intended.functions[MESSAGES].result, 'TABLE(endorsement_id uuid, email_message text)');
  for (const identity of IDENTITIES) assert.deepEqual(intended.functions[identity].acl, [...ACL], identity);
  assert.match(releaseStateText(KEY, intended), /^release sql194 v1\n/);
  // The pre-state: SQL 193's claim, rendered exactly as SQL 193's own state renders it.
  const line = releaseStateText(KEY, PRE_STATE).split('\n').find((l) => l.startsWith(`function ${CLAIM}: `));
  assert.ok(releaseStateText('sql193', SQL193_STATE).split('\n').includes(line));
  // Pre-conditions: the prerequisites, SQL 193 applied, the tables owned by the login, the definer reaching the tables
  // it reads past RLS; the claim owned by the login with no EXECUTE grant the file neither keeps nor revokes.
  const base = {
    prerequisites_missing: [], predecessors_applied: true, successors_applied: [], dropped_function_callers: [], dependents: {},
    definer: Object.fromEntries(RELATIONS.map((t) => [t, true])),
    altered: Object.fromEntries(ALTERED.map((t) => [t, { exists: true, owner_is_login: true }])),
  };
  const pre = (over = {}) => releaseSharedPreconditionFailures(KEY, { ...base, ...over }, TEXT);
  assert.deepEqual(pre(), []);
  assert.deepEqual(pre({ prerequisites_missing: ['column public.check_endorsements.token'] }), ['prerequisites_present']);
  assert.deepEqual(pre({ predecessors_applied: false }), ['predecessors_applied']);
  assert.deepEqual(pre({ definer: { ...base.definer, 'public.tenants': false } }), ['definer_can_write_relations']);
  assert.deepEqual(pre({ altered: { ...base.altered, 'public.check_stakeholders': { exists: true, owner_is_login: false } } }), ['altered_relations_owned_by_login']);
  const fnRow = (over) => ({ functions: { [CLAIM]: { ...PRE_STATE.functions[CLAIM], exists: true, owner_is_login: true, ...over } } });
  assert.deepEqual(pre(fnRow({})), []);
  assert.deepEqual(pre(fnRow({ owner_is_login: false })), ['functions_owned_by_login']);
  assert.deepEqual(pre(fnRow({ acl: [...ACL, 'authenticated EXECUTE'] })), ['function_acl_replaceable']);
  assert.deepEqual(pre(fnRow({ result: 'void' })), ['function_results_match']);
  // A column already there with another type refuses.
  assert.deepEqual(pre({ columns: { 'public.check_endorsements.email_message': { exists: true, type: 'character varying', notnull: false, default: null, acl: [] } } }),
    ['added_columns_absent_or_intended']);
});

test('PostgreSQL 16: SQL 194 through the executor: SQL 193 required, the pre-state as derived, the committed pin executable, a pending pin and drift cannot apply, one apply on the intended fingerprint, then refused; SQL 193 reads applied through SQL 194 while its finish function matches; a re-run of SQL 194 keeps the fingerprint', { timeout: 600000 }, async (t) => {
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
  const fx = await releaseFixture(pg, 'pg-sql194-exec-', 61940, { extra: [SCHEMA] });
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
    const old = releaseFunctionDefinitions(SQL193);
    const defs = releaseFunctionDefinitions(TEXT);

    // Without SQL 193: its claim is a prerequisite and SQL 193 is the predecessor.
    const before193 = await inspect();
    assert.ok(before193.release_sql_inspect.prerequisites_missing.includes(CLAIM));
    assert.deepEqual(before193.release_sql_inspect.predecessors, { sql193: false });
    assert.ok(before193.precondition_failures.includes('predecessors_applied'));
    assert.ok(before193.precondition_failures.includes('prerequisites_present'));
    await asOwner(SQL193);
    assert.equal((await inspect('sql193')).already_applied, true);

    // SQL 193's claim, every other object absent: the derived pre-state.
    const r = await inspect();
    assert.deepEqual(r.precondition_failures, [], JSON.stringify(r.release_sql_inspect));
    assert.deepEqual(r.release_sql_inspect.prerequisites_missing, []);
    assert.deepEqual(r.release_sql_inspect.predecessors, { sql193: true });
    assert.equal(r.already_applied, false);
    assert.equal(r.live_definition_sha256, PRE, 'the live pre-state equals the one derived from SQL 193\'s bytes');
    assert.equal(await bodyOf(CLAIM), old.aws_endorsement_reminders_claim.prosrc);
    // The committed staging pin is staging-authorized on this state: executable, preconditions met.
    assert.equal(r.pin_executable, true);
    assert.equal(r.apply_preconditions_met, true);
    // A pending pin cannot apply, even on exactly this pre-state (pend a copy of the committed pin).
    const pendingCopy = Object.freeze({ ...pendingPin(PINS[KEY]), expected_live_definition_sha256: PRE });
    assert.equal((await handlerFor(connect, { pins: { [KEY]: pendingCopy } })(releaseEvent({ pin: pendingCopy }))).ok, false);
    assert.equal(await bodyOf(CLAIM), old.aws_endorsement_reminders_claim.prosrc);
    // Drift between the recorded pre-state and the apply refuses.
    assert.equal((await apply('f'.repeat(64))).code, CODES.DEPLOYMENT_COLLISION);
    assert.equal((await inspect()).live_definition_sha256, PRE);

    const applied = await apply(PRE);
    assert.equal(applied.ok, true, JSON.stringify(applied));
    assert.equal(applied.details.receipt.before_hash, PRE);
    assert.equal(applied.details.receipt.after_hash, PINS[KEY].intended_replacement_sha256);
    const after = await inspect();
    assert.equal(after.already_applied, true);
    assert.deepEqual(after.precondition_failures, []);
    assert.equal(after.live_definition_sha256, PINS[KEY].intended_replacement_sha256);
    assert.equal(await bodyOf(CLAIM), defs.aws_endorsement_reminders_claim.prosrc);
    assert.equal(await bodyOf(MESSAGES), defs.aws_endorsement_reminder_messages.prosrc);
    for (const identity of IDENTITIES) {
      assert.equal((await admin.query('SELECT has_function_privilege(\'checksops\', $1, \'EXECUTE\') AS a', [identity])).rows[0].a, true, identity);
      assert.equal((await admin.query('SELECT has_function_privilege(\'authenticated\', $1, \'EXECUTE\') AS a', [identity])).rows[0].a, false, identity);
    }
    for (const [table, column] of COLUMNS) {
      for (const role of ['checksops', 'authenticated']) {
        assert.equal((await admin.query('SELECT has_column_privilege($1, $2, $3, \'UPDATE\') AS a', [role, table, column])).rows[0].a, true, `${role} ${table}.${column}`);
      }
    }
    // A second apply: refused, the database already past the pinned pre-state.
    assert.notEqual((await apply(PRE)).ok, true);

    // SQL 193's own fingerprint has moved on (its claim is SQL 194's); it reads applied through SQL 194, and only while
    // its finish function matches.
    assert.equal((await inspect('sql193')).already_applied, false);
    assert.deepEqual((await inspect()).release_sql_inspect.predecessors, { sql193: true });
    await admin.query(`GRANT EXECUTE ON FUNCTION ${FINISH} TO authenticated`);
    try {
      const drifted = await inspect();
      assert.equal(drifted.already_applied, true);
      assert.deepEqual(drifted.release_sql_inspect.predecessors, { sql193: false });
    } finally {
      await admin.query(`REVOKE EXECUTE ON FUNCTION ${FINISH} FROM authenticated`);
    }
    assert.deepEqual((await inspect()).release_sql_inspect.predecessors, { sql193: true });
    // A drifted grant on a new column is not intended.
    await admin.query('GRANT UPDATE (email_message) ON public.check_endorsements TO PUBLIC');
    try {
      assert.equal((await inspect()).already_applied, false);
    } finally {
      await admin.query('REVOKE UPDATE (email_message) ON public.check_endorsements FROM PUBLIC');
    }
    // A re-run of SQL 194's reviewed bytes keeps the fingerprint.
    await asOwner(TEXT);
    assert.equal((await inspect()).live_definition_sha256, PINS[KEY].intended_replacement_sha256);
  } finally {
    await fx.close();
  }
});
