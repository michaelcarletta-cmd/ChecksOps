/**
 * SQL 198 (aws/workflows/sql/198_standard_send_fee.sql) in the staging guarded executor, on the release engine shared with
 * SQL 90-196 (scripts/deployment-guard/lib/release-sql-state.mjs). A Standard send has its own $0.50 fee. Owner
 * 2026-12-17: "$1.00 / $0.75 / $0.50" and "Add the database change (Recommended)".
 * release-sql90-97-executor.test.mjs runs what every release key shares (SQL 198 included); this file covers what is new:
 *
 *   - the pin: staging-authorized (wave 90) from staging read-live run 50088234150, code-derived, selectable, packed, in step with the applied and retired production pin; predecessor SQL 120,
 *     supersedes SQL 120 (its three send fee functions replaced in place), with superseded_intended_sha256.sql120 derived
 *     from the two files; SQL 120's own values unchanged;
 *   - the file and spec: SQL 120's three send fee functions with their signatures, results, attributes and ACL and new
 *     bodies (the trigger function's one change: a recipient's fee is found whatever its type),
 *     two invoice columns, the event_type CHECK step not modelled (no_event_type_check); the expected pre-state derived
 *     from SQL 120's bytes;
 *   - on PostgreSQL 16 (SQL 120 applied as the owner): without SQL 120 the prerequisites and the predecessor refuse; the
 *     pre-state read back as derived; the committed pin executable on it; a pending pin and drift cannot apply; a CHECK on
 *     event_type refuses; one apply through the executor reaches the intended fingerprint, then is refused; SQL 120 still
 *     reads applied, now through SQL 198, and only while its other objects match; a re-run of SQL 198's bytes keeps the fingerprint.
 * The behavior is aws/tests/sql198-standard-send-fee-pg.test.mjs.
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
  AUTHORIZED_SQL198_STANDARD_SEND_FEE,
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
import { pgSkipReason, releaseFixture, sql98To100Schema } from './helpers/release-sql-pg.mjs';
import { PAYMENT_SCHEMA } from './helpers/sql109-payment-schema.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '../..');
const NOW = '2026-12-17T12:00:00.000Z';
const KEY = 'sql198';
const TYPE = 'public.aws_send_speed_fee_type(text)';
const CENTS = 'public.aws_send_speed_fee_cents(uuid, text)';
const RECORD = 'public.aws_record_send_speed_fee()';
/** One of SQL 120's objects SQL 198 does not replace. */
const CHECKALT = 'public.aws_record_checkalt_billing_event()';
const IDENTITIES = Object.freeze([TYPE, CENTS, RECORD]);
const ACL = Object.freeze(['owner EXECUTE']);
const RELATIONS = Object.freeze(['public.tenants', 'public.check_billing_events']);
const ALTERED = Object.freeze(['public.check_billing_events', 'public.tenant_maintenance_payments']);
const COLUMNS = Object.freeze([
  ['public.tenant_maintenance_payments', 'standard_count', 'integer'],
  ['public.tenant_maintenance_payments', 'standard_usage_cents', 'integer'],
]);
const sha = (text) => createHash('sha256').update(text).digest('hex');
const TEXT = fs.readFileSync(path.join(ROOT, PINS[KEY].filename), 'utf8');
const SQL120 = fs.readFileSync(path.join(ROOT, PINS.sql120.filename), 'utf8');
/** The pre-state both databases are expected to have: SQL 120's three send fee functions, the columns absent. */
const SQL120_STATE = releaseIntendedState('sql120', SQL120);
const PRE_STATE = Object.freeze({ functions: Object.fromEntries(IDENTITIES.map((identity) => [identity, SQL120_STATE.functions[identity]])) });
const PRE = releaseStateHash(KEY, PRE_STATE);
const FILES = Object.freeze(Object.fromEntries(RELEASE_SQL_KEYS.map((key) => [key, path.join(ROOT, PINS[key].filename)])));
const READ_ONLY_STATEMENT_RE = /^\s*(SELECT|WITH|SAVEPOINT|RELEASE|ROLLBACK|BEGIN READ ONLY)\b/i;
const productionPin = () => JSON.parse(fs.readFileSync(path.join(ROOT, RELEASE_SQL_SPECS[KEY].production_pin_rel), 'utf8'));

/** What SQL 120 reads beyond the release fixture (as release-sql120-executor.test.mjs builds it, without its backfill rows). */
const SQL120_SCHEMA = `
ALTER TABLE public.tenants ADD COLUMN next_day_rate_cents integer, ADD COLUMN same_day_rate_cents integer;
ALTER TABLE public.check_billing_events ADD COLUMN payment_transfer_id uuid, ADD COLUMN billed_at timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN invoice_id uuid, ADD COLUMN claim_id uuid, ADD COLUMN source_kind text, ADD COLUMN source_id uuid,
  ADD COLUMN updated_at timestamptz NOT NULL DEFAULT now(),
  ADD CONSTRAINT check_billing_events_check_event_unique UNIQUE (check_intake_item_id, event_type);
ALTER TABLE public.check_billing_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.payment_transfers ADD COLUMN speed text NOT NULL DEFAULT 'standard', ADD COLUMN requested_speed text;
CREATE TABLE public.checkalt_deposits (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), check_intake_item_id uuid, tenant_id uuid,
  status text NOT NULL DEFAULT 'pending', submitted_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now());
ALTER TABLE public.checkalt_deposits ENABLE ROW LEVEL SECURITY;
INSERT INTO public.check_billing_config (price_per_check_cents) VALUES (300);`;
const SQL98_PRICE_FUNCTIONS = `
CREATE FUNCTION public.aws_check_billing_default_price_cents() RETURNS integer LANGUAGE sql STABLE
  SECURITY DEFINER SET search_path = public SET row_security = off AS $$
  SELECT c.price_per_check_cents FROM public.check_billing_config c WHERE c.active = true ORDER BY c.created_at DESC LIMIT 1 $$;
CREATE FUNCTION public.aws_check_billing_charges_when_per_check_off() RETURNS boolean LANGUAGE sql IMMUTABLE
  SET search_path = public AS $$ SELECT true $$;`;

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
    expiry: '2026-12-17T13:00:00.000Z',
    function_name: 'checksops-staging-guarded-sql-executor',
    build_timestamp: NOW,
    ...rest,
  };
  event.preflight_live_fingerprint = authorizationFingerprint(event);
  return event;
}
const inspectEvent = (key = KEY) => releaseEvent({ key, action: 'inspect', expected_live_definition_sha256: READ_LIVE_EXPECTED_SENTINEL });

function handlerFor(connect, { pins = {} } = {}) {
  process.env.SQL_EXECUTOR_CONSUMED_PATH = path.join(os.tmpdir(), `sql198-exec-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.json`);
  process.env.EXECUTOR_IDENTITY = 'checksops-staging-guarded-sql-executor';
  return createHandler({ connect, now: () => Date.parse(NOW), releaseSqlFiles: FILES, releaseSqlPins: { ...PINS, ...pins } });
}

test('pin: SQL 198 staging-authorized from its read-live, code-derived, selectable, packed, in step with the applied and retired production pin; predecessor SQL 120, supersedes SQL 120; the derived pre-state', () => {
  const pin = PINS[KEY];
  const spec = RELEASE_SQL_SPECS[KEY];
  const packed = Object.fromEntries(EXECUTOR_PACK_MEMBERS);
  const workflow = fs.readFileSync(path.join(ROOT, '.github/workflows/guarded-staging-sql-executor.yml'), 'utf8');
  assert.equal(AUTHORIZED_SQL198_STANDARD_SEND_FEE, pin);
  assert.equal(pin.filename, 'aws/workflows/sql/198_standard_send_fee.sql');
  assert.equal(pin.migration_id, '198_standard_send_fee');
  assert.equal(spec.choice, 'sql198-standard-send-fee');
  assert.doesNotMatch(spec.choice, /production/);
  assert.equal(sha(TEXT), pin.source_sha256);
  // Staging apply authorized (owner approved 2026-12-17) from staging read-live run 50088234150: already_applied false,
  // precondition_failures []. It read the derived pre-state (SQL 120's three send fee functions in place).
  assertStagingPinState(assert, KEY, pin);
  assert.equal(pin.execute, true);
  assert.equal(pin.authorization, 'Owner approved 2026-12-17: staging apply (wave 90) from staging read-live run 50088234150');
  assert.equal(pin.expected_live_definition_sha256, PRE);
  assert.equal(pin.expected_live_definition_sha256, '98be0dcc5c329964c575887f46071744c578514e45b8a3991d580ea48b3334ae');
  assert.equal(releaseIntendedHash(KEY, TEXT), pin.intended_replacement_sha256);
  assert.notEqual(PRE, pin.intended_replacement_sha256);
  assert.notEqual(PRE, releaseStateHash(KEY, {}), 'the pre-state is SQL 120\'s three functions, not an absent one');
  assert.ok(RELEASE_STAGING_SQL_KEYS.includes(KEY));
  // SQL 120 after SQL 198: its other objects as SQL 120 renders them, the three send fee functions as SQL 198 renders them.
  // SQL 120's own intended value is unchanged.
  assert.deepEqual(Object.keys(pin.superseded_intended_sha256), ['sql120']);
  assert.equal(releaseSupersededIntendedHash('sql120', SQL120, KEY, TEXT), pin.superseded_intended_sha256.sql120);
  assert.notEqual(pin.superseded_intended_sha256.sql120, releaseIntendedHash('sql120', SQL120));
  assert.equal(releaseIntendedHash('sql120', SQL120), PINS.sql120.intended_replacement_sha256);
  // The runbook names the pre-state and intended state (derived here), the fingerprints, the source and the order.
  const runbook = fs.readFileSync(path.join(ROOT, 'ops/production-sql-198-apply.md'), 'utf8');
  for (const value of [PRE, pin.intended_replacement_sha256, pin.source_sha256, pin.superseded_intended_sha256.sql120]) {
    assert.ok(runbook.includes(value), value);
  }
  assert.ok(runbook.includes(`\`\`\`\n${releaseStateText(KEY, releaseIntendedState(KEY, TEXT))}\n\`\`\``));
  assert.ok(runbook.includes(`\`\`\`\n${releaseStateText(KEY, PRE_STATE)}\n\`\`\``));
  assert.ok(runbook.includes("**Status:** applied in staging (wave 90, 2026-12-17, apply run 50095621430); staging acceptance: the staging apply under the owner's run approval; production pin execute-authorized on production's own pre-state (read-only inspect SSM `25c4bf44-13bb-469d-a0b6-1aa785986c19`, 2026-12-17) by the owner-approved pin change; applied to production (2026-12-17), after the production API rebuild carrying moov-send.mjs (PR #2528, Next Day legs write `'next_day'`) was live there (step 0); the production pin is retired (`execute: false`)."));
  assert.match(runbook, /must be deployed in an environment BEFORE this\nfile is applied there/);
  assert.ok(AUTHORIZED_STAGING_SQL.includes(pin));
  assert.equal(resolveAuthorizedMigration({ filename: pin.filename }), pin);
  assert.equal(MIGRATIONS[spec.choice], pin);
  assert.equal(packed[pin.filename], `sql/${path.basename(pin.filename)}`);
  assert.match(workflow, new RegExp(`- ${spec.choice}\\n`));
  assert.match(workflow, /node --test aws\/tests\/release-sql198-executor\.test\.mjs/);
  assert.deepEqual([...pin.function_identities], [...IDENTITIES]);
  assert.deepEqual(spec.functions.map((fn) => fn.identity), [...IDENTITIES]);
  assert.deepEqual(spec.predecessors, ['sql120']);
  assert.deepEqual(spec.supersedes, ['sql120']);
  for (const absent of ['runs_before', 'refuse_after', 'production_only', 'production_noop']) assert.equal(spec[absent], undefined, absent);
  // Only SQL 198 supersedes SQL 120; nothing supersedes, refuses after or depends on SQL 198.
  assert.deepEqual(RELEASE_SQL_KEYS.filter((key) => (RELEASE_SQL_SPECS[key].supersedes || []).includes('sql120')), [KEY]);
  assert.deepEqual(RELEASE_SQL_KEYS.filter((key) => (RELEASE_SQL_SPECS[key].supersedes || []).includes(KEY)
    || (RELEASE_SQL_SPECS[key].refuse_after || []).some((m) => m.key === KEY)
    || (RELEASE_SQL_SPECS[key].predecessors || []).includes(KEY)), []);
  // No release migration but SQL 120 defines the three send fee functions.
  for (const key of RELEASE_SQL_KEYS.filter((k) => k !== KEY)) {
    const other = RELEASE_SQL_SPECS[key];
    const touched = [...(other.functions || []).map((fn) => fn.identity), ...(other.dropped_functions || []), ...(other.acl_functions || []).map((fn) => fn.identity)];
    for (const identity of IDENTITIES) assert.ok(!touched.includes(identity) || key === 'sql120', `${key} ${identity}`);
  }
  // Under aws/ and supabase/migrations only SQL 120 and this file define the send fee functions.
  const sqlFiles = execFileSync('git', ['-C', ROOT, 'ls-files', 'aws/**/*.sql', 'supabase/migrations/*.sql'], { encoding: 'utf8' }).split('\n').filter(Boolean);
  for (const re of [/CREATE\s+(?:OR\s+REPLACE\s+)?FUNCTION\s+public\.aws_send_speed_fee_/i, /CREATE\s+(?:OR\s+REPLACE\s+)?FUNCTION\s+public\.aws_record_send_speed_fee\b/i]) {
    const definers = sqlFiles.filter((file) => re.test(fs.readFileSync(path.join(ROOT, file), 'utf8')));
    assert.deepEqual(definers, [PINS.sql120.filename, pin.filename], String(re));
  }
  // No release migration but this one adds the new columns.
  for (const key of RELEASE_SQL_KEYS.filter((k) => k !== KEY)) {
    for (const c of [...(RELEASE_SQL_SPECS[key].added_columns || []), ...(RELEASE_SQL_SPECS[key].column_acl || [])]) {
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
  assert.deepEqual(prod.predecessors, ['sql120']);
  // Production pin execute-authorized (owner-approved pin change of 2026-12-17) on the staging apply. Its pre-state is
  // production's own (read-only inspect SSM 25c4bf44): SQL 120's three send fee functions, the two columns absent, the
  // same as the staging pin's.
  // Then applied 2026-12-17 (the owner's "Apply SQL 197 and SQL 198 to production") and retired.
  assert.equal(prod.execute, false);
  assert.match(prod.authorization, /^Applied to production on 2026-12-17; execute is false again/);
  assert.equal(prod.applied.result, 'applied');
  assert.equal(prod.expected_live_definition_sha256, prod.production_inspect.live_definition_sha256);
  assert.equal(prod.expected_live_definition_sha256, PRE);
  assert.equal(prod.expected_live_definition_sha256, pin.expected_live_definition_sha256);
  assert.notEqual(prod.expected_live_definition_sha256, pin.intended_replacement_sha256);
  assert.equal(prod.production_inspect.status, 'recorded');
  assert.equal(prod.staging_acceptance.ok, true);
  assert.equal(prod.staging_acceptance.reference, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/50095621430');
  assert.ok(prod.production_inspect.note.includes(PRE));
  assert.ok(prod.order_note.includes(PRE));
  assert.ok(prod.order_note.includes(pin.superseded_intended_sha256.sql120));
  assert.match(prod.order_note, /must be live in production BEFORE this apply/);
  assert.ok(prod.intended_post_state.note.includes(pin.intended_replacement_sha256));
  // SQL 120's pins are as applied and retired; this change does not touch them.
  const sql120 = JSON.parse(fs.readFileSync(path.join(ROOT, RELEASE_SQL_SPECS.sql120.production_pin_rel), 'utf8'));
  assert.equal(sql120.execute, false);
  assert.equal(sql120.applied.result, 'applied');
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

test('reviewed file and spec: SQL 120\'s three send fee functions with new bodies, two invoice columns, the event_type CHECK step not modelled; the file\'s prerequisite list; pre-conditions', () => {
  assert.equal(releaseSqlExecutableText(KEY, TEXT), TEXT);
  const defs = releaseFunctionDefinitions(TEXT);
  const old = releaseFunctionDefinitions(SQL120);
  assert.deepEqual(Object.keys(defs), ['aws_send_speed_fee_type', 'aws_send_speed_fee_cents', 'aws_record_send_speed_fee']);
  // The trigger function is SQL 120's body with one change: the recipient's fee is looked up whatever its send fee type.
  const lookup = "   WHERE e.event_type = v_type\n";
  const anyType = "   WHERE e.event_type IN ('moov_same_day', 'moov_next_day', 'moov_standard')\n";
  assert.equal(old.aws_record_send_speed_fee.prosrc.split(lookup).length, 2);
  const recordBody = defs.aws_record_send_speed_fee.prosrc.replace(/\n  -- The recipient's fee, written[^\n]*\n  -- recipient whose[^\n]*\n/, '\n  -- The recipient\'s fee, written on whichever of its legs was posted first.\n');
  assert.equal(recordBody, old.aws_record_send_speed_fee.prosrc.replace(lookup, anyType));
  for (const name of Object.keys(defs)) {
    for (const field of ['language', 'volatility', 'parallel', 'security_definer', 'result']) assert.equal(defs[name][field], old[name][field], `${name} ${field}`);
    assert.deepEqual([...defs[name].config].sort(), [...old[name].config].sort(), name);
    assert.notEqual(defs[name].prosrc, old[name].prosrc, name);
  }
  assert.match(TEXT, /RAISE EXCEPTION 'sql198_prerequisite_missing/);
  assert.match(TEXT, /RAISE EXCEPTION 'sql198_event_type_check_unrecognized/);

  const spec = RELEASE_SQL_SPECS[KEY];
  assert.deepEqual(spec.functions.map((fn) => [fn.identity, fn.acl]), IDENTITIES.map((identity) => [identity, [...ACL]]));
  for (const fn of spec.functions) assert.deepEqual(RELEASE_SQL_SPECS.sql120.functions.find((f) => f.identity === fn.identity), fn);
  assert.deepEqual(spec.definer_writes, [...RELATIONS]);
  assert.deepEqual(spec.altered_relations, [...ALTERED]);
  assert.deepEqual(spec.added_columns.map((c) => [c.table, c.column, c.type]), COLUMNS.map((c) => [...c]));
  for (const c of spec.added_columns) {
    assert.equal(c.notnull, true);
    assert.equal(c.default, '0');
    assert.deepEqual(c.acl, []);
  }
  // The CHECK step as SQL 153's: the same catalog count and precondition.
  assert.deepEqual(spec.extra_preconditions, ['no_event_type_check']);
  assert.deepEqual(spec.counts, RELEASE_SQL_SPECS.sql153.counts);
  for (const kind of ['tables', 'triggers', 'table_privileges', 'column_acl', 'acl_functions', 'dropped_functions', 'dropped_policies', 'views', 'indexes', 'dropped_triggers', 'altered_columns', 'policies', 'constraints', 'render', 'whole_tables', 'unique_covers']) {
    assert.equal(spec[kind], undefined, kind);
  }
  // The file's own prerequisite list is in the spec's.
  const block = TEXT.slice(TEXT.indexOf('DO $sql198_prerequisites$'), TEXT.lastIndexOf('$sql198_prerequisites$;'));
  const pairs = [...block.matchAll(/\('([a-z_]+)', '([a-z_]+)'\)/g)].map((m) => `column public.${m[1]}.${m[2]}`);
  assert.equal(pairs.length, 5);
  for (const name of [...pairs, TYPE, CENTS, RECORD]) assert.ok(spec.prerequisites.includes(name), name);
  // Outside the dollar-quoted bodies: the DO blocks, the ALTER TABLE, the REVOKEs and the three functions; no DROP outside
  // the CHECK step's dynamic statement, no row change, no grant.
  const code = TEXT.replace(/--[^\n]*/g, '');
  const outside = code.replace(/\$([A-Za-z0-9_]*)\$[\s\S]*?\$\1\$/g, '$$body$$');
  const bare = outside.replace(/'(?:[^']|'')*'/g, "''");
  assert.equal([...outside.matchAll(/\bDO\s+\$/g)].length, 2);
  assert.deepEqual([...outside.matchAll(/\bCREATE\s+(?:OR\s+REPLACE\s+)?(?:UNIQUE\s+)?(TABLE|INDEX|FUNCTION|POLICY|TRIGGER|VIEW)\s+(?:IF\s+NOT\s+EXISTS\s+)?(\S+?)(?:\(|\s)/gi)].map((m) => `${m[1].toUpperCase()} ${m[2]}`),
    ['FUNCTION public.aws_send_speed_fee_type', 'FUNCTION public.aws_send_speed_fee_cents', 'FUNCTION public.aws_record_send_speed_fee']);
  assert.deepEqual([...bare.matchAll(/\b(GRANT|REVOKE)\s+[^;]+;/gi)].map((m) => m[0].replace(/\s+/g, ' ')), [
    'REVOKE ALL ON FUNCTION public.aws_send_speed_fee_type(text) FROM PUBLIC;',
    'REVOKE ALL ON FUNCTION public.aws_send_speed_fee_cents(uuid, text) FROM PUBLIC;',
    'REVOKE ALL ON FUNCTION public.aws_record_send_speed_fee() FROM PUBLIC;',
  ]);
  assert.deepEqual([...bare.matchAll(/\bALTER\s+TABLE\s+(\S+)/gi)].map((m) => m[1]), ['public.tenant_maintenance_payments']);
  // The only TRIGGER outside the bodies is the trigger function's result type: no trigger created, dropped or disabled.
  assert.equal([...bare.matchAll(/\bTRIGGER\b/gi)].length, 1);
  assert.match(bare, /\)\s*RETURNS trigger\s+LANGUAGE plpgsql\b/);
  for (const forbidden of [/\bDROP\b/i, /\bFORCE\b/i, /\bBEGIN\s*;/i, /\bCOMMIT\b/i, /\bTRUNCATE\b/i, /\bSECURITY\s+INVOKER\b/i, /\bTRIGGER\b/i, /\bDISABLE\b/i]) {
    assert.doesNotMatch(bare.replace(/\bRETURNS trigger\b/, 'RETURNS x'), forbidden, String(forbidden));
  }
  assert.deepEqual([...bare.matchAll(/\b(INSERT\s+INTO|UPDATE\s+public|DELETE\s+FROM)\s*(public\.\w+)?/gi)], []);

  const scope = releaseUnrelatedScope(KEY);
  assert.deepEqual(scope.skip_functions, [...IDENTITIES]);
  assert.deepEqual(scope.skip_columns, COLUMNS.map(([table, column]) => `${table}.${column}`));
  const intended = releaseIntendedState(KEY, TEXT);
  for (const identity of IDENTITIES) {
    assert.equal(intended.functions[identity].result, SQL120_STATE.functions[identity].result, identity);
    assert.deepEqual(intended.functions[identity].acl, [...ACL], identity);
  }
  assert.match(releaseStateText(KEY, intended), /^release sql198 v1\n/);
  // The pre-state: SQL 120's three functions, rendered exactly as SQL 120's own state renders them.
  for (const identity of IDENTITIES) {
    const line = releaseStateText(KEY, PRE_STATE).split('\n').find((l) => l.startsWith(`function ${identity}: `));
    assert.ok(releaseStateText('sql120', SQL120_STATE).split('\n').includes(line), identity);
  }
  // Pre-conditions: the prerequisites, SQL 120 applied, the tables owned by the login, the definer reaching tenants past
  // RLS, no CHECK on event_type; the functions owned by the login with no EXECUTE grant the file neither keeps nor revokes.
  const base = {
    prerequisites_missing: [], predecessors_applied: true, successors_applied: [], dropped_function_callers: [], dependents: {},
    definer: Object.fromEntries(RELATIONS.map((t) => [t, true])),
    altered: Object.fromEntries(ALTERED.map((t) => [t, { exists: true, owner_is_login: true }])),
    counts: { event_type_checks: 0 },
  };
  const pre = (over = {}) => releaseSharedPreconditionFailures(KEY, { ...base, ...over }, TEXT);
  assert.deepEqual(pre(), []);
  assert.deepEqual(pre({ prerequisites_missing: [RECORD] }), ['prerequisites_present']);
  assert.deepEqual(pre({ predecessors_applied: false }), ['predecessors_applied']);
  assert.deepEqual(pre({ definer: { 'public.tenants': false } }), ['definer_can_write_relations']);
  assert.deepEqual(pre({ altered: { ...base.altered, 'public.check_billing_events': { exists: true, owner_is_login: false } } }), ['altered_relations_owned_by_login']);
  assert.deepEqual(pre({ counts: { event_type_checks: 1 } }), ['no_event_type_check']);
  const fnRow = (over) => ({ functions: { [TYPE]: { ...PRE_STATE.functions[TYPE], exists: true, owner_is_login: true, ...over } } });
  assert.deepEqual(pre(fnRow({})), []);
  assert.deepEqual(pre(fnRow({ owner_is_login: false })), ['functions_owned_by_login']);
  assert.deepEqual(pre(fnRow({ acl: [...ACL, 'checksops EXECUTE'] })), ['function_acl_replaceable']);
  assert.deepEqual(pre(fnRow({ result: 'integer' })), ['function_results_match']);
  // A column already there with another type refuses.
  assert.deepEqual(pre({ columns: { 'public.tenant_maintenance_payments.standard_count': { exists: true, type: 'bigint', notnull: true, default: '0', acl: [] } } }),
    ['added_columns_absent_or_intended']);
});

test('PostgreSQL 16: SQL 198 through the executor: SQL 120 required, the pre-state as derived, the committed pin executable, a pending pin, drift and a CHECK on event_type cannot apply, one apply on the intended fingerprint, then refused; SQL 120 reads applied through SQL 198 while its other objects match; a re-run of SQL 198 keeps the fingerprint', { timeout: 600000 }, async (t) => {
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
  const fx = await releaseFixture(pg, 'pg-sql198-exec-', 61990, { extra: [...sql98To100Schema(), PAYMENT_SCHEMA, SQL120_SCHEMA] });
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
    const old = releaseFunctionDefinitions(SQL120);
    const defs = releaseFunctionDefinitions(TEXT);

    // Without SQL 120: its functions are prerequisites and SQL 120 is the predecessor.
    const before120 = await inspect();
    for (const identity of [TYPE, CENTS, RECORD]) assert.ok(before120.release_sql_inspect.prerequisites_missing.includes(identity), identity);
    assert.deepEqual(before120.release_sql_inspect.predecessors, { sql120: false });
    assert.ok(before120.precondition_failures.includes('predecessors_applied'));
    assert.ok(before120.precondition_failures.includes('prerequisites_present'));
    await asOwner(SQL98_PRICE_FUNCTIONS);
    await asOwner(SQL120);
    assert.equal((await inspect('sql120')).already_applied, true);

    // SQL 120's three send fee functions, the columns absent: the derived pre-state.
    const r = await inspect();
    assert.deepEqual(r.precondition_failures, [], JSON.stringify(r.release_sql_inspect));
    assert.deepEqual(r.release_sql_inspect.prerequisites_missing, []);
    assert.deepEqual(r.release_sql_inspect.predecessors, { sql120: true });
    assert.equal(r.already_applied, false);
    assert.equal(r.live_definition_sha256, PRE, 'the live pre-state equals the one derived from SQL 120\'s bytes');
    assert.equal(await bodyOf(TYPE), old.aws_send_speed_fee_type.prosrc);
    // The committed staging pin is staging-authorized on this state: executable, preconditions met.
    assert.equal(r.pin_executable, true);
    assert.equal(r.apply_preconditions_met, true);
    // A pending pin cannot apply, even on exactly this pre-state (pend a copy of the committed pin).
    const pendingCopy = Object.freeze({ ...pendingPin(PINS[KEY]), expected_live_definition_sha256: PRE });
    assert.equal((await handlerFor(connect, { pins: { [KEY]: pendingCopy } })(releaseEvent({ pin: pendingCopy }))).ok, false);
    assert.equal(await bodyOf(TYPE), old.aws_send_speed_fee_type.prosrc);
    // Drift between the recorded pre-state and the apply refuses.
    assert.equal((await apply('f'.repeat(64))).code, CODES.DEPLOYMENT_COLLISION);
    assert.equal((await inspect()).live_definition_sha256, PRE);
    // A CHECK on event_type is a stop for its own reviewed change (no_event_type_check).
    await admin.query("ALTER TABLE public.check_billing_events ADD CONSTRAINT check_billing_events_event_type_check CHECK (event_type IN ('check_processing', 'moov_next_day', 'moov_same_day'))");
    try {
      assert.ok((await inspect()).precondition_failures.includes('no_event_type_check'));
      assert.notEqual((await apply(PRE)).ok, true);
    } finally {
      await admin.query('ALTER TABLE public.check_billing_events DROP CONSTRAINT check_billing_events_event_type_check');
    }
    assert.equal(await bodyOf(TYPE), old.aws_send_speed_fee_type.prosrc);

    const applied = await apply(PRE);
    assert.equal(applied.ok, true, JSON.stringify(applied));
    assert.equal(applied.details.receipt.before_hash, PRE);
    assert.equal(applied.details.receipt.after_hash, PINS[KEY].intended_replacement_sha256);
    const after = await inspect();
    assert.equal(after.already_applied, true);
    assert.deepEqual(after.precondition_failures, []);
    assert.equal(after.live_definition_sha256, PINS[KEY].intended_replacement_sha256);
    assert.equal(await bodyOf(TYPE), defs.aws_send_speed_fee_type.prosrc);
    assert.equal(await bodyOf(CENTS), defs.aws_send_speed_fee_cents.prosrc);
    assert.equal(await bodyOf(RECORD), defs.aws_record_send_speed_fee.prosrc);
    // The trigger still calls the replaced function.
    assert.equal((await admin.query("SELECT count(*)::int AS n FROM pg_catalog.pg_trigger WHERE tgname = 'aws_payment_transfer_send_speed_fee' AND tgfoid = pg_catalog.to_regprocedure($1)", [RECORD])).rows[0].n, 1);
    for (const identity of IDENTITIES) {
      for (const role of ['checksops', 'authenticated']) {
        assert.equal((await admin.query('SELECT has_function_privilege($1, $2, \'EXECUTE\') AS a', [role, identity])).rows[0].a, false, `${role} ${identity}`);
      }
    }
    assert.equal((await admin.query("SELECT public.aws_send_speed_fee_type('standard') AS t")).rows[0].t, 'moov_standard');
    // A second apply: refused, the database already past the pinned pre-state.
    assert.notEqual((await apply(PRE)).ok, true);

    // SQL 120's own fingerprint has moved on (its three send fee functions are SQL 198's); it reads applied through SQL
    // 198, and only while its other objects match (here its other trigger function's grant).
    assert.equal((await inspect('sql120')).already_applied, false);
    assert.deepEqual((await inspect()).release_sql_inspect.predecessors, { sql120: true });
    await admin.query(`GRANT EXECUTE ON FUNCTION ${CHECKALT} TO authenticated`);
    try {
      const drifted = await inspect();
      assert.equal(drifted.already_applied, true);
      assert.deepEqual(drifted.release_sql_inspect.predecessors, { sql120: false });
    } finally {
      await admin.query(`REVOKE EXECUTE ON FUNCTION ${CHECKALT} FROM authenticated`);
    }
    assert.deepEqual((await inspect()).release_sql_inspect.predecessors, { sql120: true });
    // A drifted default on a new column is not intended.
    await admin.query('ALTER TABLE public.tenant_maintenance_payments ALTER COLUMN standard_count SET DEFAULT 1');
    try {
      assert.equal((await inspect()).already_applied, false);
    } finally {
      await admin.query('ALTER TABLE public.tenant_maintenance_payments ALTER COLUMN standard_count SET DEFAULT 0');
    }
    // A re-run of SQL 198's reviewed bytes keeps the fingerprint.
    await asOwner(TEXT);
    assert.equal((await inspect()).live_definition_sha256, PINS[KEY].intended_replacement_sha256);
  } finally {
    await fx.close();
  }
});
