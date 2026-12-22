/**
 * SQL 187 (aws/workflows/sql/187_partner_api_connections.sql) in the staging guarded executor, on the release engine shared
 * with SQL 90-186 (scripts/deployment-guard/lib/release-sql-state.mjs). The database half of the partner API. Owner
 * 2026-12-07: "I want a user to be able to upload a check in Claim Titan so that is captures everything as it would if
 * it was uploaded in ChecksOps. I want the Check to also show in ChecksOps if uploaded through Claim Titan", "go with
 * the API upload and start building phase 1", "For right now the platform tenant can create the API keys", "keep the
 * caps and start the SQL 187 tooling PR". release-sql90-97-executor.test.mjs runs what every release key shares (SQL 187
 * included); this file covers what is new:
 *
 *   - the pin: staging-authorized (wave 79) from staging read-live run 47914382588, code-derived, selectable, packed, in step with the
 *     production pin (applied 2026-12-08 from the same pre-state, retired); the pinned commit authored the bytes; no predecessor, supersedes nothing; only SQL 209 names it;
 *   - the file and spec: four tables (RLS on, no policy, no grant; SQL 118's revoke block for the four), sixteen
 *     functions with their attributes and ACLs (EXECUTE checksops on twelve), one AFTER UPDATE trigger on
 *     check_intake_items; no other release migration names them, and no other SQL file but SQL 209; the absent and intended states derived;
 *   - the engine's identity columns (new with SQL 187, tables[].identity): partner_api_events.sequence and its sequence
 *     are part of the table's fingerprint and the sequence is left out of the unrelated snapshot; no other spec has the
 *     field, so no other key's state text or scope changes;
 *   - on PostgreSQL 16 (the release fixture, the check_intake_items columns the file reads, SQL 90's
 *     aws_is_platform_owner_user, default privileges granting new tables to checksops and authenticated and new
 *     functions to authenticated): the absent state read back as derived; a missing prerequisite, a pending pin, drift
 *     and an unowned check_intake_items cannot apply; one apply through the executor reaches the intended fingerprint
 *     with no grant left on the new tables or to authenticated on the functions, then is refused as already in place;
 *     a drifted function grant, table grant, disabled trigger or identity kind is not intended; a re-run of the bytes
 *     keeps the fingerprint.
 * The behavior is aws/tests/sql187-partner-api-connections-pg.test.mjs.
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
  AUTHORIZED_SQL187_PARTNER_API_CONNECTIONS,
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
import { pgSkipReason, releaseFixture } from './helpers/release-sql-pg.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '../..');
const NOW = '2026-12-07T12:00:00.000Z';
const KEY = 'sql187';
const TABLES = Object.freeze(['public.partner_api_connections', 'public.partner_api_check_links', 'public.partner_api_events', 'public.partner_api_rate_windows']);
const EVENTS = 'public.partner_api_events';
const SEQUENCE = 'public.partner_api_events_sequence_seq';
const WATCHED = 'public.check_intake_items';
const TRIGGER = 'aws_partner_api_check_change';
const OWNER_ONLY = ['owner EXECUTE'];
const API = ['checksops EXECUTE', 'owner EXECUTE'];
const REVOKES = Object.freeze(['PUBLIC EXECUTE', 'anon EXECUTE', 'authenticated EXECUTE', 'service_role EXECUTE']);
const CLAIM_RESULT = 'TABLE(event_id uuid, sequence bigint, connection_id uuid, event_type text, payload jsonb, created_at timestamp with time zone, webhook_url text, webhook_secret_version integer, attempt integer)';
// identity -> [result as pg_get_function_result renders it under search_path pg_catalog, language, volatility, SECURITY DEFINER, ACL]
const FUNCTIONS = Object.freeze({
  'public.aws_partner_api_check_snapshot(uuid, uuid)': ['jsonb', 'sql', 's', false, OWNER_ONLY],
  'public.aws_partner_api_enqueue(uuid, text, text, jsonb)': ['void', 'plpgsql', 'v', true, OWNER_ONLY],
  'public.aws_partner_api_caller_connection(uuid)': ['public.partner_api_connections', 'plpgsql', 's', true, OWNER_ONLY],
  'public.aws_partner_api_authenticate(text, text)': ['jsonb', 'plpgsql', 'v', true, API],
  'public.aws_partner_api_create_connection(uuid, uuid, text, text, text, text, text)': ['jsonb', 'plpgsql', 'v', true, API],
  'public.aws_partner_api_set_webhook(uuid, text)': ['jsonb', 'plpgsql', 'v', true, API],
  'public.aws_partner_api_revoke_connection(uuid)': ['jsonb', 'plpgsql', 'v', true, API],
  'public.aws_partner_api_list_connections(uuid)': ['jsonb', 'plpgsql', 's', true, API],
  'public.aws_partner_api_find_request(uuid, text)': ['jsonb', 'plpgsql', 's', true, API],
  'public.aws_partner_api_link_check(uuid, uuid, text, text, text, text)': ['jsonb', 'plpgsql', 'v', true, API],
  'public.aws_partner_api_get_check(uuid, uuid)': ['jsonb', 'plpgsql', 's', true, API],
  'public.aws_partner_api_list_checks(uuid, text, integer)': ['jsonb', 'plpgsql', 's', true, API],
  'public.aws_partner_api_list_events(uuid, bigint, integer)': ['jsonb', 'plpgsql', 's', true, API],
  'public.aws_partner_api_on_check_change()': ['trigger', 'plpgsql', 'v', true, OWNER_ONLY],
  'public.aws_partner_api_events_claim(integer)': [CLAIM_RESULT, 'plpgsql', 'v', true, API],
  'public.aws_partner_api_event_finish(uuid, boolean, integer, text)': ['text', 'plpgsql', 'v', true, API],
});
const FNS = Object.keys(FUNCTIONS);
/** Results the spec states because the file's RETURNS clause does not render them as PostgreSQL does. */
const STATED_RESULTS = Object.freeze({
  'public.aws_partner_api_caller_connection(uuid)': 'public.partner_api_connections',
  'public.aws_partner_api_events_claim(integer)': CLAIM_RESULT,
});
const DEFINER_READS = ['public.tenants', 'public.tenant_users', 'public.check_intake_items'];
const COLUMNS = Object.freeze({
  'public.partner_api_connections': ['id', 'tenant_id', 'partner', 'label', 'acting_user_id', 'key_id', 'key_hash', 'webhook_url', 'webhook_secret_version',
    'rate_limit_per_minute', 'status', 'created_at', 'created_by', 'revoked_at', 'revoked_by', 'last_used_at'],
  'public.partner_api_check_links': ['id', 'connection_id', 'tenant_id', 'check_id', 'external_claim_id', 'external_reference', 'idempotency_key', 'request_hash', 'created_at'],
  'public.partner_api_events': ['id', 'sequence', 'connection_id', 'tenant_id', 'check_id', 'event_type', 'dedupe_key', 'payload', 'status', 'attempts',
    'next_attempt_at', 'claimed_at', 'last_status_code', 'last_error', 'created_at', 'delivered_at', 'finished_at'],
  'public.partner_api_rate_windows': ['connection_id', 'window_start', 'requests'],
});
const sha = (text) => createHash('sha256').update(text).digest('hex');
const TEXT = fs.readFileSync(path.join(ROOT, PINS[KEY].filename), 'utf8');
const SQL90 = fs.readFileSync(path.join(ROOT, 'aws/workflows/sql/90_users_only_tenant_roles.sql'), 'utf8');
/** Everything SQL 187 creates absent: the pre-state both databases are expected to have. */
const ABSENT = releaseStateHash(KEY, {});
const FILES = Object.freeze(Object.fromEntries(RELEASE_SQL_KEYS.map((key) => [key, path.join(ROOT, PINS[key].filename)])));
const READ_ONLY_STATEMENT_RE = /^\s*(SELECT|WITH|SAVEPOINT|RELEASE|ROLLBACK|BEGIN READ ONLY)\b/i;
const productionPin = () => JSON.parse(fs.readFileSync(path.join(ROOT, RELEASE_SQL_SPECS[KEY].production_pin_rel), 'utf8'));

const slice = (text, start, end) => {
  const from = text.indexOf(start);
  const to = from < 0 ? -1 : text.indexOf(end, from + start.length);
  assert.ok(from >= 0 && to > from, `${start} not found`);
  return text.slice(from, to + end.length);
};

/** What SQL 187 reads on top of the release fixture: the check_intake_items columns and SQL 90's platform owner check. */
const PARTNER_API_SCHEMA = `
ALTER TABLE public.check_intake_items
  ADD COLUMN IF NOT EXISTS check_stage text NOT NULL DEFAULT 'review',
  ADD COLUMN IF NOT EXISTS ocr_status text DEFAULT 'pending',
  ADD COLUMN IF NOT EXISTS carrier_name text,
  ADD COLUMN IF NOT EXISTS check_number text,
  ADD COLUMN IF NOT EXISTS amount numeric(12,2),
  ADD COLUMN IF NOT EXISTS issue_date date,
  ADD COLUMN IF NOT EXISTS is_multi_payee boolean DEFAULT false,
  ADD COLUMN IF NOT EXISTS detected_claim_number text,
  ADD COLUMN IF NOT EXISTS created_at timestamptz DEFAULT now(),
  ADD COLUMN IF NOT EXISTS updated_at timestamptz DEFAULT now();
${slice(SQL90, 'CREATE OR REPLACE FUNCTION public.aws_is_platform_owner_user(_user_id uuid)', '$$;')}`;
// Default privileges that grant new tables to checksops and authenticated (the case that rolled SQL 117 back in
// staging) and new functions to authenticated: the file must leave no grant on its tables and none to authenticated.
const DEFAULT_PRIVILEGES = `ALTER DEFAULT PRIVILEGES FOR ROLE checksops_admin IN SCHEMA public GRANT ALL ON TABLES TO checksops, authenticated;
ALTER DEFAULT PRIVILEGES FOR ROLE checksops_admin IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO authenticated;`;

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
    expiry: '2026-12-07T13:00:00.000Z',
    function_name: 'checksops-staging-guarded-sql-executor',
    build_timestamp: NOW,
    ...rest,
  };
  event.preflight_live_fingerprint = authorizationFingerprint(event);
  return event;
}
const inspectEvent = (key = KEY) => releaseEvent({ key, action: 'inspect', expected_live_definition_sha256: READ_LIVE_EXPECTED_SENTINEL });

function handlerFor(connect, { pins = {} } = {}) {
  process.env.SQL_EXECUTOR_CONSUMED_PATH = path.join(os.tmpdir(), `sql187-exec-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.json`);
  process.env.EXECUTOR_IDENTITY = 'checksops-staging-guarded-sql-executor';
  return createHandler({ connect, now: () => Date.parse(NOW), releaseSqlFiles: FILES, releaseSqlPins: { ...PINS, ...pins } });
}

test('pin: SQL 187 staging-authorized from its read-live, code-derived, selectable, packed, in step with the applied and retired production pin; no predecessor; only SQL 209 names it', () => {
  const pin = PINS[KEY];
  const spec = RELEASE_SQL_SPECS[KEY];
  const packed = Object.fromEntries(EXECUTOR_PACK_MEMBERS);
  const workflow = fs.readFileSync(path.join(ROOT, '.github/workflows/guarded-staging-sql-executor.yml'), 'utf8');
  assert.equal(AUTHORIZED_SQL187_PARTNER_API_CONNECTIONS, pin);
  assert.equal(pin.filename, 'aws/workflows/sql/187_partner_api_connections.sql');
  assert.equal(pin.migration_id, '187_partner_api_connections');
  assert.equal(spec.choice, 'sql187-partner-api-connections');
  assert.doesNotMatch(spec.choice, /production/);
  assert.equal(sha(TEXT), pin.source_sha256);
  // Staging apply authorized (owner approved 2026-12-07) from staging read-live run 47914382588: already_applied false,
  // precondition_failures [], prerequisites_missing []. It read the derived absent state.
  assertStagingPinState(assert, KEY, pin);
  assert.equal(pin.execute, true);
  assert.equal(pin.authorization, 'Owner approved 2026-12-07: staging apply (wave 79) from staging read-live run 47914382588');
  assert.equal(pin.expected_live_definition_sha256, ABSENT);
  assert.equal(pin.expected_live_definition_sha256, '2148616af3371d6cea67bcfe0597cc26d768c0d62d1238e370624c809284256d');
  assert.equal(releaseIntendedHash(KEY, TEXT), pin.intended_replacement_sha256);
  assert.notEqual(ABSENT, pin.intended_replacement_sha256);
  assert.ok(RELEASE_STAGING_SQL_KEYS.includes(KEY));
  // The runbook names the absent and intended states (derived here), both fingerprints and the source.
  const runbook = fs.readFileSync(path.join(ROOT, 'ops/production-sql-187-apply.md'), 'utf8');
  for (const value of [ABSENT, pin.intended_replacement_sha256, pin.source_sha256]) assert.ok(runbook.includes(value), value);
  assert.ok(runbook.includes(`\`\`\`\n${releaseStateText(KEY, releaseIntendedState(KEY, TEXT))}\n\`\`\``));
  assert.ok(runbook.includes(`\`\`\`\n${releaseStateText(KEY, {})}\n\`\`\``));
  assert.ok(runbook.includes("**Status:** applied in staging (wave 79, 2026-12-07, apply run 47923346574); staging acceptance: the staging apply under the owner's run approval (\"Run the fresh staging read-live and then the staging apply for SQL 187\"); production pin execute-authorized on production's own pre-state (read-only inspect SSM `d670653f-558e-4208-86d3-3090bf125f9c`, 2026-12-08) by the owner-reviewed pin change; applied to production (2026-12-08); the production pin is retired (`execute: false`)."));
  assert.match(runbook, /\*\*Staging apply \(2026-12-07\)\.\*\* /);
  assert.match(runbook, /\*\*Staging read-live \(2026-12-07\)\.\*\* Run 47914382588/);
  assert.ok(AUTHORIZED_STAGING_SQL.includes(pin));
  assert.equal(resolveAuthorizedMigration({ filename: pin.filename }), pin);
  assert.equal(MIGRATIONS[spec.choice], pin);
  assert.equal(packed[pin.filename], `sql/${path.basename(pin.filename)}`);
  assert.match(workflow, new RegExp(`- ${spec.choice}\\n`));
  assert.match(workflow, /node --test aws\/tests\/release-sql187-executor\.test\.mjs/);
  assert.deepEqual([...pin.function_identities], FNS);
  assert.deepEqual(spec.functions.map((fn) => fn.identity), FNS);
  assert.deepEqual(spec.predecessors, []);
  for (const absent of ['supersedes', 'runs_before', 'refuse_after', 'production_only', 'production_noop']) assert.equal(spec[absent], undefined, absent);
  // Nothing supersedes, refuses after or depends on SQL 187.
  assert.deepEqual(RELEASE_SQL_KEYS.filter((key) => (RELEASE_SQL_SPECS[key].supersedes || []).includes(KEY)
    || (RELEASE_SQL_SPECS[key].refuse_after || []).some((m) => m.key === KEY)
    || (RELEASE_SQL_SPECS[key].predecessors || []).includes(KEY)), []);
  // No other release migration names the tables, the functions or the trigger.
  for (const key of RELEASE_SQL_KEYS.filter((k) => k !== KEY)) {
    const other = RELEASE_SQL_SPECS[key];
    for (const table of TABLES) assert.ok(!(other.tables || []).some((t) => t.name === table), `${key} ${table}`);
    const touched = [...(other.functions || []).map((f) => f.identity), ...(other.dropped_functions || []), ...(other.acl_functions || []).map((f) => f.identity)];
    for (const fn of FNS) assert.ok(!touched.includes(fn), `${key} ${fn}`);
    assert.ok(![...(other.triggers || []), ...(other.dropped_triggers || [])].some((tr) => tr.name === TRIGGER), `${key} ${TRIGGER}`);
  }
  // No other SQL file under aws/ or supabase/migrations names the tables or the functions in its code (a comment may cite
  // them, as SQL 204's cites SQL 187's trigger as its pattern), except SQL 209, which adds company-wide keys and alert
  // addresses beside them (aws/tests/sql209-partner-company-hooks-pg.test.mjs).
  const sqlFiles = execFileSync('git', ['-C', ROOT, 'ls-files', 'aws/**/*.sql', 'supabase/migrations/*.sql'], { encoding: 'utf8' }).split('\n').filter(Boolean);
  const namers = sqlFiles.filter((f) => f !== PINS[KEY].filename && /\bpartner_api_(connections|check_links|events|rate_windows)\b|\baws_partner_api_\w+/.test(fs.readFileSync(path.join(ROOT, f), 'utf8').replace(/--[^\n]*/g, '')));
  const SQL209 = 'aws/workflows/sql/209_partner_company_hooks.sql';
  assert.deepEqual(namers, [SQL209]);
  // SQL 209 uses SQL 187's objects and replaces none: it defines, alters, drops or grants none of its functions, alters,
  // drops or grants none of its tables, and leaves its trigger alone. Its own trigger on partner_api_events is new.
  const later = fs.readFileSync(path.join(ROOT, SQL209), 'utf8').replace(/--[^\n]*/g, '');
  for (const fn of FNS) {
    const name = fn.slice(0, fn.indexOf('(')).replace('public.', '');
    assert.doesNotMatch(later, new RegExp(`\\bFUNCTION\\s+(IF\\s+EXISTS\\s+)?(public\\.)?${name}\\s*\\(`, 'i'), name);
  }
  for (const table of TABLES) {
    const name = table.replace('public.', '');
    assert.doesNotMatch(later, new RegExp(`\\b(ALTER|DROP|CREATE)\\s+TABLE\\s+(IF\\s+(NOT\\s+)?EXISTS\\s+)?(ONLY\\s+)?(public\\.)?${name}\\b`, 'i'), name);
    assert.doesNotMatch(later, new RegExp(`\\b(GRANT|REVOKE)\\b[^;]*\\b${name}\\b`, 'i'), name);
  }
  assert.doesNotMatch(later, new RegExp(`\\b(CREATE|REPLACE|CONSTRAINT|ALTER|DROP|ENABLE|DISABLE)\\s+TRIGGER\\s+(IF\\s+EXISTS\\s+)?${TRIGGER}\\b`, 'i'));
  const prod = productionPin();
  assert.equal(prod.migration, KEY);
  assert.equal(prod.intended_replacement_sha256, pin.intended_replacement_sha256);
  assert.equal(prod.intended_post_state.fingerprint, pin.intended_replacement_sha256);
  assert.equal(prod.staging_pin_commit, pin.commit);
  assert.equal(prod.source_sha256, pin.source_sha256);
  assert.deepEqual(prod.function_identities, [...pin.function_identities]);
  assert.deepEqual(prod.predecessors, []);
  // Production pin execute-authorized (owner-approved pin change of 2026-12-08) on the staging apply. Its pre-state is
  // production's own (read-only inspect SSM d670653f): everything SQL 187 creates absent, the same as the staging pin's.
  // Then applied 2026-12-08 ("Run the SQL 187 production apply") and retired.
  assert.equal(prod.execute, false);
  assert.match(prod.authorization, /^Applied to production on 2026-12-08; execute is false again/);
  assert.equal(prod.applied.result, 'applied');
  assert.equal(prod.authorization_phrase, 'ADD_PARTNER_API_CONNECTIONS');
  assert.equal(prod.expected_live_definition_sha256, prod.production_inspect.live_definition_sha256);
  assert.equal(prod.expected_live_definition_sha256, ABSENT);
  assert.equal(prod.expected_live_definition_sha256, pin.expected_live_definition_sha256);
  assert.notEqual(prod.expected_live_definition_sha256, pin.intended_replacement_sha256);
  assert.equal(prod.production_inspect.status, 'recorded');
  assert.equal(prod.staging_acceptance.ok, true);
  assert.equal(prod.staging_acceptance.reference, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/47923346574');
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

test('reviewed file and spec: four tables with no grant (SQL 118\'s revoke block), sixteen functions with their attributes and ACLs, one trigger; no other object; pre- and post-conditions', () => {
  assert.equal(releaseSqlExecutableText(KEY, TEXT), TEXT);
  const defs = releaseFunctionDefinitions(TEXT);
  const bare = (fn) => /^public\.([a-z0-9_]+)\(/.exec(fn)[1];
  assert.deepEqual(Object.keys(defs), FNS.map(bare));
  for (const fn of FNS) {
    const name = bare(fn);
    const [, language, volatility, definer] = FUNCTIONS[fn];
    assert.equal(defs[name].language, language, name);
    assert.equal(defs[name].volatility, volatility, name);
    assert.equal(defs[name].security_definer, definer, name);
    assert.deepEqual([...defs[name].config].sort(), definer ? ['row_security=off', 'search_path=public'] : ['search_path=public'], name);
  }
  // The table revoke block is SQL 118's (as SQL 158's, SQL 171's and SQL 176's), widened to the file's four tables:
  // every non-owner grantee of each, PUBLIC included, loses everything.
  const revoke = TEXT.match(/DO \$sql187_table_acl\$[\s\S]*?\$sql187_table_acl\$;\n/)[0].replace(/\s+/g, ' ');
  assert.ok(revoke.includes(`WHERE c.oid IN ( ${TABLES.map((table) => `'${table}'::regclass`).join(', ')}) AND a.grantee <> c.relowner`));
  assert.ok(revoke.includes('SELECT DISTINCT c.oid::regclass AS tbl, a.grantee FROM pg_catalog.pg_class c CROSS JOIN LATERAL pg_catalog.aclexplode(c.relacl) a'));
  assert.ok(revoke.includes("IF r.grantee = 0 THEN EXECUTE format('REVOKE ALL ON TABLE %s FROM PUBLIC', r.tbl); ELSE EXECUTE format('REVOKE ALL ON TABLE %s FROM %I', r.tbl, pg_catalog.pg_get_userbyid(r.grantee)); END IF;"));
  assert.ok(TEXT.indexOf('$sql187_table_acl$') > TEXT.lastIndexOf('ENABLE ROW LEVEL SECURITY'), 'after the four tables exist');
  for (const code55000 of ['sql187_prerequisite_missing', 'sql187_unexpected_table']) {
    assert.match(TEXT, new RegExp(`RAISE EXCEPTION '${code55000}`), code55000);
  }
  assert.match(TEXT, /Not applied by this change: staging first, then production, through the\n-- guarded SQL path/);
  // Outside the dollar-quoted bodies: three DO blocks (prerequisites, table ACL, function ACL), the tables and their
  // indexes, the functions and the trigger, RLS on, the REVOKEs from PUBLIC and twelve GRANTs to checksops, and one DROP
  // TRIGGER IF EXISTS before the CREATE.
  const code = TEXT.replace(/--[^\n]*/g, '');
  const outside = code.replace(/\$([A-Za-z0-9_]*)\$[\s\S]*?\$\1\$/g, '$$body$$');
  const plain = outside.replace(/'(?:[^']|'')*'/g, "''");
  for (const block of ['sql187_prerequisites', 'sql187_table_acl', 'sql187_function_acl']) assert.equal([...code.matchAll(new RegExp(`\\bDO\\s+\\$${block}\\$`, 'g'))].length, 1, block);
  assert.equal([...outside.matchAll(/\bDO\s+\$/g)].length, 3);
  assert.deepEqual([...outside.matchAll(/\bCREATE\s+(?:OR\s+REPLACE\s+)?(?:UNIQUE\s+)?(TABLE|INDEX|FUNCTION|POLICY|TRIGGER|VIEW|SEQUENCE)\s+(?:IF\s+NOT\s+EXISTS\s+)?(\S+?)(?:\(|\s)/gi)].map((m) => `${m[1].toUpperCase()} ${m[2]}`), [
    'TABLE public.partner_api_connections', 'INDEX partner_api_connections_tenant_idx',
    'TABLE public.partner_api_check_links', 'INDEX partner_api_check_links_check_idx', 'INDEX partner_api_check_links_claim_idx',
    'TABLE public.partner_api_events', 'INDEX partner_api_events_connection_idx', 'INDEX partner_api_events_due_idx',
    'TABLE public.partner_api_rate_windows',
    ...FNS.slice(0, 14).map((fn) => `FUNCTION public.${bare(fn)}`), `TRIGGER ${TRIGGER}`, ...FNS.slice(14).map((fn) => `FUNCTION public.${bare(fn)}`),
  ]);
  assert.deepEqual([...outside.matchAll(/\bALTER\s+TABLE\s+(\S+)\s+([^;]+);/gi)].map((m) => `${m[1]} ${m[2].replace(/\s+/g, ' ').trim()}`),
    TABLES.map((table) => `${table} ENABLE ROW LEVEL SECURITY`));
  assert.deepEqual([...plain.matchAll(/\b(GRANT|REVOKE)\s+[^;]+;/gi)].map((m) => m[0].replace(/\s+/g, ' ')), FNS.flatMap((fn) => [
    `REVOKE ALL ON FUNCTION ${fn} FROM PUBLIC;`,
    ...(FUNCTIONS[fn][4] === API ? [`GRANT EXECUTE ON FUNCTION ${fn} TO checksops;`] : []),
  ]));
  assert.deepEqual([...plain.matchAll(/\bDROP\s+[^;]+;/gi)].map((m) => m[0].replace(/\s+/g, ' ')), [`DROP TRIGGER IF EXISTS ${TRIGGER} ON ${WATCHED};`]);
  for (const forbidden of [/\bPOLICY\b/i, /\bFORCE\b/i, /\bBEGIN\s*;/i, /\bCOMMIT\b/i, /\bTRUNCATE\b/i, /ADD COLUMN/i, /ALTER COLUMN/i, /\bSECURITY\s+INVOKER\b/i]) {
    assert.doesNotMatch(plain, forbidden, String(forbidden));
  }
  // The function ACL block revokes from anon, authenticated and service_role, for exactly the file's functions.
  const fnAcl = code.match(/DO \$sql187_function_acl\$[\s\S]*?\$sql187_function_acl\$;/)[0];
  assert.match(fnAcl, /p\.proname LIKE 'aws\\_partner\\_api\\_%'/);
  assert.match(fnAcl, /ARRAY\['anon', 'authenticated', 'service_role'\]/);
  assert.match(fnAcl, /EXECUTE format\('REVOKE ALL ON FUNCTION %s FROM %I', r\.fn, v_role\);/);
  // Writes: only the file's own four tables, inside the functions; no row of any existing table, none at the apply.
  const written = [...code.matchAll(/\b(INSERT\s+INTO|UPDATE|DELETE\s+FROM)\s+(public\.\w+)/gi)].map((m) => m[2]);
  assert.ok(written.length > 0);
  for (const table of written) assert.ok(TABLES.includes(table), table);
  assert.doesNotMatch(outside, /\b(INSERT\s+INTO|UPDATE|DELETE\s+FROM)\s+public\./i);
  // The trigger function catches every error (a WARNING, never the watched change's failure).
  assert.match(defs.aws_partner_api_on_check_change.prosrc, /EXCEPTION WHEN OTHERS THEN\n\s+RAISE WARNING 'sql187_partner_event_failed: /);

  const spec = RELEASE_SQL_SPECS[KEY];
  assert.deepEqual(spec.functions, FNS.map((identity) => ({
    identity,
    acl: FUNCTIONS[identity][4],
    revokes: [...REVOKES],
    // Stated as pg_get_function_result renders them (SQL 117): RETURNS TABLE (...) and the row type of the file's own
    // table, which the file names with its schema and PostgreSQL prints the same way under search_path pg_catalog.
    ...(STATED_RESULTS[identity] ? { result: STATED_RESULTS[identity] } : {}),
  })));
  for (const fn of FNS) assert.equal(STATED_RESULTS[fn] ?? defs[bare(fn)].result, FUNCTIONS[fn][0], fn);
  for (const name of ['auth.uid()', 'gen_random_uuid()', 'role checksops', 'public.aws_is_platform_owner_user(uuid)']) assert.ok(spec.prerequisites.includes(name), name);
  // Every table and column prerequisite is one the file's own check names, and the reverse.
  const values = TEXT.slice(TEXT.indexOf('SELECT * FROM (VALUES'), TEXT.indexOf(') AS v(tbl, col)'));
  const named = new Set([...values.matchAll(/\('([a-z_]+)', '([a-z_]+)'\)/g)].map((m) => `${m[1]}.${m[2]}`));
  assert.equal(named.size, 18);
  assert.deepEqual(spec.prerequisites.filter((p) => p.startsWith('column ')).map((p) => p.replace(/^column public\./, '')).sort(), [...named].sort());
  assert.deepEqual(spec.prerequisites.filter((p) => /^public\.[a-z_]+$/.test(p)).map((p) => p.replace(/^public\./, '')).sort(),
    [...new Set([...named].map((n) => n.split('.')[0]))].sort());
  assert.equal(spec.prerequisites.length, 4 + 3 + 18);
  assert.deepEqual(spec.tables.map((t) => [t.name, t.rls, t.forced, t.acl]), TABLES.map((table) => [table, true, false, []]));
  // Each table's columns in file order, and the file's unexpected-table list is exactly those columns.
  const unexpected = TEXT.slice(TEXT.indexOf("('partner_api_connections', ARRAY["), TEXT.indexOf(') AS v(tbl, cols)'));
  for (const t of spec.tables) {
    const bareName = t.name.replace(/^public\./, '');
    assert.deepEqual(t.columns.map(([name]) => name), COLUMNS[t.name], t.name);
    const listed = new RegExp(`\\('${bareName}', ARRAY\\[([^\\]]*)\\]::text\\[\\]\\)`).exec(unexpected)[1].match(/'([a-z_]+)'/g).map((s) => s.slice(1, -1));
    assert.deepEqual(listed, [...COLUMNS[t.name]].sort(), t.name);
    // Every constraint and index name is the file's (named there, or PostgreSQL's default name for the key).
    for (const [name] of [...t.constraints, ...t.indexes]) assert.match(name, new RegExp(`^${bareName}_`), name);
    assert.deepEqual(t.constraints.map(([name]) => name), [...t.constraints.map(([name]) => name)].sort(), t.name);
    assert.deepEqual(t.indexes.map(([name]) => name), [...t.indexes.map(([name]) => name)].sort(), t.name);
  }
  assert.deepEqual(spec.tables.map((t) => [t.constraints.length, t.indexes.length]), [[11, 3], [9, 5], [7, 5], [2, 1]]);
  // Foreign keys: the company, the check (removed with it) and the connection.
  assert.deepEqual(spec.tables.flatMap((t) => t.constraints.filter(([, def]) => def.startsWith('FOREIGN KEY')).map(([name, def]) => `${name}: ${def}`)), [
    'partner_api_connections_tenant_id_fkey: FOREIGN KEY (tenant_id) REFERENCES public.tenants(id)',
    'partner_api_check_links_check_id_fkey: FOREIGN KEY (check_id) REFERENCES public.check_intake_items(id) ON DELETE CASCADE',
    'partner_api_check_links_connection_id_fkey: FOREIGN KEY (connection_id) REFERENCES public.partner_api_connections(id)',
    'partner_api_events_connection_id_fkey: FOREIGN KEY (connection_id) REFERENCES public.partner_api_connections(id)',
    'partner_api_rate_windows_connection_id_fkey: FOREIGN KEY (connection_id) REFERENCES public.partner_api_connections(id)',
  ]);
  assert.deepEqual(spec.triggers, [{
    table: WATCHED,
    name: TRIGGER,
    def: `CREATE TRIGGER ${TRIGGER} AFTER UPDATE ON ${WATCHED} FOR EACH ROW WHEN (((old.status IS DISTINCT FROM new.status) OR (old.ocr_status IS DISTINCT FROM new.ocr_status))) EXECUTE FUNCTION public.aws_partner_api_on_check_change()`,
  }]);
  assert.deepEqual(spec.altered_relations, [WATCHED]);
  assert.deepEqual(spec.definer_writes, DEFINER_READS);
  for (const kind of ['policies', 'table_privileges', 'column_acl', 'acl_functions', 'dropped_functions', 'views', 'indexes', 'added_columns', 'constraints', 'dropped_triggers', 'altered_columns', 'counts', 'extra_preconditions', 'render']) {
    assert.equal(spec[kind], undefined, kind);
  }

  // Identity columns (tables[].identity, new with SQL 187): the one GENERATED ALWAYS AS IDENTITY column of the file and
  // the sequence PostgreSQL names for it; in the table's fingerprint and out of the unrelated snapshot.
  assert.equal([...code.matchAll(/\bGENERATED\s+(ALWAYS|BY\s+DEFAULT)\s+AS\s+IDENTITY\b/gi)].length, 1);
  assert.match(code, /\n\s+sequence bigint GENERATED ALWAYS AS IDENTITY,\n/);
  assert.doesNotMatch(code, /\b(big|small)?serial\b|\bnextval\b/i);
  assert.deepEqual(spec.tables.map((t) => t.identity), [undefined, undefined, [['sequence', 'a', SEQUENCE]], undefined]);
  const scope = releaseUnrelatedScope(KEY);
  assert.deepEqual(scope.skip_functions, FNS);
  assert.deepEqual(scope.skip_relations, [...TABLES]);
  assert.deepEqual(scope.skip_sequences, [SEQUENCE]);
  assert.deepEqual(scope.skip_triggers, [`${WATCHED}.${TRIGGER}`]);
  for (const field of ['acl_relations', 'skip_columns', 'skip_constraints', 'skip_not_null_columns', 'skip_policies', 'skip_views', 'skip_indexes']) {
    assert.deepEqual(scope[field], [], field);
  }
  // No other spec states an identity column: no other key's state text or unrelated scope changed with the engine.
  for (const key of RELEASE_SQL_KEYS.filter((k) => k !== KEY)) {
    assert.ok(!(RELEASE_SQL_SPECS[key].tables || []).some((t) => t.identity !== undefined), key);
    assert.deepEqual(releaseUnrelatedScope(key).skip_sequences, [], key);
    assert.doesNotMatch(releaseStateText(key, releaseIntendedState(key, fs.readFileSync(FILES[key], 'utf8')) || {}), / identity /, key);
  }
  const intended = releaseIntendedState(KEY, TEXT);
  for (const fn of FNS) {
    assert.equal(intended.functions[fn].result, FUNCTIONS[fn][0], fn);
    assert.deepEqual(intended.functions[fn].acl, FUNCTIONS[fn][4], fn);
  }
  assert.deepEqual(intended.tables[EVENTS].identity, [{ name: 'sequence', identity: 'a', sequence: SEQUENCE }]);
  const text = releaseStateText(KEY, intended);
  assert.match(text, /^release sql187 v1\n/);
  for (const table of TABLES) {
    const t = table.replace('.', '\\.');
    assert.match(text, new RegExp(`\\ntable ${t}: kind=r rls=true forced=false\\n`));
    assert.match(text, new RegExp(`\\ntable ${t} policies: \\ntable ${t} triggers: \\ntable ${t} acl: \\n`));
  }
  assert.deepEqual(text.split('\n').filter((line) => / identity /.test(line)), [`table ${EVENTS} identity sequence: kind=a sequence=${SEQUENCE}`]);
  assert.match(text, new RegExp(`\\ntrigger ${WATCHED.replace('.', '\\.')} ${TRIGGER}: enabled=O def=[0-9a-f]{64}$`));
  assert.equal(releaseStateText(KEY, {}), ['release sql187 v1', ...FNS.map((fn) => `function ${fn}: absent`), ...TABLES.map((table) => `table ${table}: absent`),
    `trigger ${WATCHED} ${TRIGGER}: absent`].join('\n'));
  // The identity column is part of the fingerprint: the same table without it, BY DEFAULT, or on another sequence differs.
  const withIdentity = (identity) => releaseStateHash(KEY, { ...intended, tables: { ...intended.tables, [EVENTS]: { ...intended.tables[EVENTS], identity } } });
  assert.equal(withIdentity(intended.tables[EVENTS].identity), PINS[KEY].intended_replacement_sha256);
  for (const other of [[], [{ name: 'sequence', identity: 'd', sequence: SEQUENCE }], [{ name: 'sequence', identity: 'a', sequence: 'public.other_seq' }]]) {
    assert.notEqual(withIdentity(other), PINS[KEY].intended_replacement_sha256, JSON.stringify(other));
  }

  // Pre-conditions: the prerequisites, check_intake_items owned by the login, the definer reaching the tables it reads
  // past RLS; a present table only as intended; present functions owned by the login with no EXECUTE grant the file
  // neither keeps nor revokes.
  const base = {
    prerequisites_missing: [], predecessors_applied: true, successors_applied: [], dropped_function_callers: [],
    altered: { [WATCHED]: { exists: true, owner_is_login: true } },
    definer: Object.fromEntries(DEFINER_READS.map((t) => [t, true])),
  };
  const pre = (over = {}) => releaseSharedPreconditionFailures(KEY, { ...base, ...over }, TEXT);
  assert.deepEqual(pre(), []);
  assert.deepEqual(pre({ prerequisites_missing: ['public.aws_is_platform_owner_user(uuid)'] }), ['prerequisites_present']);
  assert.deepEqual(pre({ altered: { [WATCHED]: { exists: true, owner_is_login: false } } }), ['altered_relations_owned_by_login']);
  for (const table of DEFINER_READS) assert.deepEqual(pre({ definer: { ...base.definer, [table]: false } }), ['definer_can_write_relations'], table);
  for (const table of TABLES) {
    assert.deepEqual(pre({ tables: { [table]: intended.tables[table] } }), [], table);
    assert.deepEqual(pre({ tables: { [table]: { ...intended.tables[table], acl: ['authenticated SELECT'] } } }), ['created_tables_absent_or_intended'], table);
  }
  assert.deepEqual(pre({ tables: { [EVENTS]: { ...intended.tables[EVENTS], identity: [] } } }), ['created_tables_absent_or_intended']);
  const claim = 'public.aws_partner_api_events_claim(integer)';
  const fnRow = (over) => ({ functions: { [claim]: { ...intended.functions[claim], owner_is_login: true, ...over } } });
  assert.deepEqual(pre(fnRow({})), []);
  assert.deepEqual(pre(fnRow({ owner_is_login: false })), ['functions_owned_by_login']);
  assert.deepEqual(pre(fnRow({ acl: [...API, 'sql187_plain EXECUTE'] })), ['function_acl_replaceable']);
  assert.deepEqual(pre(fnRow({ acl: [...API, ...REVOKES] })), []);
  assert.deepEqual(pre(fnRow({ result: 'SETOF record' })), ['function_results_match']);
  // Post-conditions: the intended fingerprint with the functions and the tables owned by the login.
  const post = (over = {}) => ({
    live_definition_sha256: PINS[KEY].intended_replacement_sha256,
    functions: Object.fromEntries(FNS.map((identity) => [identity, { exists: true, owner_is_login: true }])),
    tables: Object.fromEntries(TABLES.map((table) => [table, { exists: true, owner_is_login: true }])),
    ...over,
  });
  assert.deepEqual(releaseSharedPostconditionFailures(KEY, {}, post(), PINS[KEY]), []);
  assert.deepEqual(releaseSharedPostconditionFailures(KEY, {}, post({ live_definition_sha256: ABSENT }), PINS[KEY]), ['intended_state']);
});

test('PostgreSQL 16, default privileges on: SQL 187 through the executor: the absent state as derived; a missing prerequisite, a pending pin, drift and an unowned check_intake_items cannot apply; one apply on the intended fingerprint (identity sequence created, no grant on the new tables), then already in place; drifted grants, a disabled trigger or another identity kind are not intended', { timeout: 600000 }, async (t) => {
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
  const fx = await releaseFixture(pg, 'pg-sql187-exec-', 61872, { extra: [PARTNER_API_SCHEMA, DEFAULT_PRIVILEGES] });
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
    const tableGrantees = async (table) => (await admin.query(`SELECT DISTINCT a.grantee::regrole::text AS g FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a
      WHERE c.oid = '${table}'::regclass AND a.grantee <> c.relowner ORDER BY 1`)).rows.map((row) => row.g);
    const created = async () => (await admin.query(`SELECT (SELECT count(*)::int FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relname LIKE 'partner\\_api\\_%') AS relations,
      (SELECT count(*)::int FROM pg_proc WHERE proname LIKE 'aws\\_partner\\_api\\_%') AS functions,
      (SELECT count(*)::int FROM pg_trigger WHERE tgname = '${TRIGGER}') AS triggers`)).rows[0];
    const NOTHING = { relations: 0, functions: 0, triggers: 0 };

    // The four tables, the sixteen functions and the trigger absent: the derived state.
    const r = await inspect();
    assert.deepEqual(r.precondition_failures, [], JSON.stringify(r.release_sql_inspect));
    assert.deepEqual(r.release_sql_inspect.prerequisites_missing, []);
    assert.deepEqual(r.release_sql_inspect.predecessors, {});
    assert.deepEqual(r.release_sql_inspect.tables.map((row) => [row.name, row.state]), TABLES.map((table) => [table.replace(/^public\./, ''), 'absent']));
    assert.equal(r.already_applied, false);
    assert.equal(r.live_definition_sha256, ABSENT);
    // The committed pin is staging-authorized on this state: executable, preconditions met.
    assert.equal(r.pin_executable, true);
    assert.equal(r.apply_preconditions_met, true);
    // A pending pin cannot apply (pend a copy of the committed pin with the pre-state recorded).
    const pendingCopy = Object.freeze({ ...pendingPin(PINS[KEY]), expected_live_definition_sha256: ABSENT });
    const pending = await handlerFor(connect, { pins: { [KEY]: pendingCopy } })(releaseEvent({ pin: pendingCopy }));
    assert.equal(pending.ok, false);
    assert.equal(pending.code, CODES.GUARD_APPLY_FORBIDDEN);
    assert.deepEqual(await created(), NOTHING);
    // Drift between the recorded pre-state and the apply refuses; so does a pin recording the intended state as the pre-state.
    assert.equal((await apply('f'.repeat(64))).code, CODES.DEPLOYMENT_COLLISION);
    assert.equal((await apply(PINS[KEY].intended_replacement_sha256)).code, CODES.INVALID_MANIFEST);
    // A prerequisite missing (SQL 90's platform owner check under another name): refused, nothing applied.
    await admin.query('ALTER FUNCTION public.aws_is_platform_owner_user(uuid) RENAME TO aws_is_platform_owner_user_moved');
    try {
      const missing = await inspect();
      assert.deepEqual(missing.release_sql_inspect.prerequisites_missing, ['public.aws_is_platform_owner_user(uuid)']);
      assert.deepEqual(missing.precondition_failures, ['prerequisites_present']);
      assert.notEqual((await apply(ABSENT)).ok, true);
      assert.deepEqual(await created(), NOTHING);
    } finally {
      await admin.query('ALTER FUNCTION public.aws_is_platform_owner_user_moved(uuid) RENAME TO aws_is_platform_owner_user');
    }
    // check_intake_items owned by another role refuses before the file runs (the trigger needs its owner).
    await admin.query(`ALTER TABLE ${WATCHED} OWNER TO ubuntu`);
    try {
      const unowned = await inspect();
      assert.ok(unowned.precondition_failures.includes('altered_relations_owned_by_login'), JSON.stringify(unowned.precondition_failures));
      assert.notEqual((await apply(ABSENT)).ok, true);
      assert.deepEqual(await created(), NOTHING);
    } finally {
      await admin.query(`ALTER TABLE ${WATCHED} OWNER TO checksops_admin`);
    }
    assert.deepEqual((await inspect()).precondition_failures, []);

    // One apply: the identity column's sequence is a new relation of schema public, and the engine does not read it as
    // a change outside the migration.
    const applied = await apply(ABSENT);
    assert.equal(applied.ok, true, JSON.stringify(applied));
    assert.equal(applied.details.receipt.before_hash, ABSENT);
    assert.equal(applied.details.receipt.after_hash, PINS[KEY].intended_replacement_sha256);
    // Four tables, their thirteen indexes and one sequence; sixteen functions; one trigger.
    assert.deepEqual(await created(), { relations: 4 + 14 + 1, functions: 16, triggers: 1 });
    assert.deepEqual((await admin.query(`SELECT c.oid::regclass::text AS name, pg_get_userbyid(c.relowner) AS owner FROM pg_class c WHERE c.relkind = 'S' AND c.relnamespace = 'public'::regnamespace
      AND c.relname LIKE 'partner\\_api\\_%'`)).rows, [{ name: SEQUENCE.replace(/^public\./, ''), owner: 'checksops_admin' }]);
    // The default-privilege grants on the new tables are gone; no policy and no trigger on them; RLS on.
    for (const table of TABLES) {
      assert.deepEqual(await tableGrantees(table), [], table);
      assert.equal((await admin.query(`SELECT count(*)::int AS n FROM pg_policy WHERE polrelid = '${table}'::regclass`)).rows[0].n, 0, table);
      assert.equal((await admin.query(`SELECT count(*)::int AS n FROM pg_trigger WHERE tgrelid = '${table}'::regclass AND NOT tgisinternal`)).rows[0].n, 0, table);
      assert.deepEqual((await admin.query(`SELECT relrowsecurity AS rls, relforcerowsecurity AS forced FROM pg_class WHERE oid = '${table}'::regclass`)).rows[0], { rls: true, forced: false }, table);
    }
    const after = await inspect();
    assert.equal(after.already_applied, true);
    assert.deepEqual(after.precondition_failures, []);
    assert.equal(after.live_definition_sha256, PINS[KEY].intended_replacement_sha256);
    assert.deepEqual(after.release_sql_inspect.functions.map((row) => row.state), FNS.map(() => 'intended'));
    assert.deepEqual(after.release_sql_inspect.function_acl.map((row) => row.acl), FNS.map((fn) => FUNCTIONS[fn][4]));
    assert.deepEqual(after.release_sql_inspect.tables.map((row) => [row.name, row.state, row.rls, row.column_count, row.policy_count]),
      TABLES.map((table) => [table.replace(/^public\./, ''), 'intended', true, COLUMNS[table].length, 0]));
    const roles = (await admin.query("SELECT rolname::text AS r FROM pg_roles WHERE rolname IN ('anon', 'authenticated', 'service_role') ORDER BY 1")).rows.map((row) => row.r);
    assert.ok(roles.includes('authenticated'), 'the default privileges granted EXECUTE to authenticated');
    await admin.query('SET search_path TO pg_catalog');
    try {
      for (const fn of FNS) {
        assert.equal((await admin.query('SELECT pg_get_function_result($1::regprocedure) AS r', [fn])).rows[0].r, FUNCTIONS[fn][0], fn);
        // The roles the file revokes from that this fixture has.
        for (const role of roles) {
          assert.equal((await admin.query('SELECT has_function_privilege($1, $2, \'EXECUTE\') AS a', [role, fn])).rows[0].a, false, `${role} ${fn}`);
        }
        assert.equal((await admin.query('SELECT has_function_privilege(\'checksops\', $1, \'EXECUTE\') AS a', [fn])).rows[0].a, FUNCTIONS[fn][4] === API, fn);
      }
      // The trigger as the spec states it (pg_get_triggerdef under search_path pg_catalog, as the engine reads it), enabled.
      const tr = RELEASE_SQL_SPECS[KEY].triggers[0];
      assert.deepEqual((await admin.query('SELECT tgenabled::text AS e, pg_get_triggerdef(oid) AS def FROM pg_trigger WHERE tgrelid = $1::regclass AND tgname = $2', [tr.table, tr.name])).rows[0],
        { e: 'O', def: tr.def });
      // The identity column as the spec states it.
      assert.deepEqual((await admin.query(`SELECT a.attname::text AS name, a.attidentity::text AS identity, pg_get_serial_sequence('${EVENTS}', a.attname::text) AS sequence
        FROM pg_attribute a WHERE a.attrelid = '${EVENTS}'::regclass AND a.attidentity <> ''`)).rows, [{ name: 'sequence', identity: 'a', sequence: SEQUENCE }]);
    } finally {
      await admin.query('RESET search_path');
    }
    // No row written by the apply.
    for (const table of TABLES) assert.equal((await admin.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0].n, 0, table);
    // A second apply: refused, the database already past the pinned pre-state.
    assert.notEqual((await apply(ABSENT)).ok, true);
    // A drifted function grant is not intended, nor a table grant, nor a disabled trigger, nor another identity kind.
    await admin.query(`GRANT EXECUTE ON FUNCTION ${FNS[0]} TO checksops`);
    try {
      assert.equal((await inspect()).already_applied, false);
    } finally {
      await admin.query(`REVOKE EXECUTE ON FUNCTION ${FNS[0]} FROM checksops`);
    }
    await admin.query(`GRANT SELECT ON ${TABLES[0]} TO checksops`);
    try {
      assert.equal((await inspect()).already_applied, false);
    } finally {
      await admin.query(`REVOKE SELECT ON ${TABLES[0]} FROM checksops`);
    }
    await admin.query(`ALTER TABLE ${WATCHED} DISABLE TRIGGER ${TRIGGER}`);
    try {
      assert.equal((await inspect()).already_applied, false);
    } finally {
      await admin.query(`ALTER TABLE ${WATCHED} ENABLE TRIGGER ${TRIGGER}`);
    }
    await admin.query(`ALTER TABLE ${EVENTS} ALTER COLUMN sequence SET GENERATED BY DEFAULT`);
    try {
      const drifted = await inspect();
      assert.equal(drifted.already_applied, false);
      assert.deepEqual(drifted.release_sql_inspect.tables.find((row) => row.name === 'partner_api_events').state, 'different');
    } finally {
      await admin.query(`ALTER TABLE ${EVENTS} ALTER COLUMN sequence SET GENERATED ALWAYS`);
    }
    assert.equal((await inspect()).already_applied, true);
    // Re-running the reviewed bytes is a no-op on the fingerprint (idempotent).
    await asOwner(TEXT);
    assert.equal((await inspect()).live_definition_sha256, PINS[KEY].intended_replacement_sha256);
  } finally {
    await fx.close();
  }
});
