/**
 * SQL 202 (aws/workflows/sql/202_claimtitan_connections.sql) in the staging guarded executor, on the release engine shared
 * with SQL 90-201 (scripts/deployment-guard/lib/release-sql-state.mjs). Owner 2026-12-18/19: "Start the migration PR"
 * for the ClaimTitan claim import (docs/CLAIMTITAN_INTEGRATION_DESIGN.md), with the ClaimTitan token kept in AWS Secrets
 * Manager like Procore's. release-sql90-97-executor.test.mjs runs what every release key shares (SQL 202 included); this
 * file covers what is new:
 *
 *   - the pin: staging-authorized (wave 94) from staging read-live run 50429472575, code-derived, selectable, packed, in step with the applied and retired production pin; the pinned commit
 *     authored the bytes; no predecessor, supersedes nothing; nothing names it;
 *   - the file and spec: two tables (claimtitan_connections, claimtitan_claim_links: RLS on, one tenant SELECT policy each
 *     in the 12_final_select_policies form, SELECT for checksops and authenticated, the ACL reset; no token, secret or
 *     password column) and five SECURITY DEFINER functions (search_path public, row_security off, EXECUTE checksops and
 *     the owner): the member functions with SQL 90's membership check, the claim link with the API's
 *     claimBelongsToTenant rule; the reported count claims_claim_number_unique; no other release migration touches
 *     them; the absent and intended states derived;
 *   - on PostgreSQL 16 with default privileges granting new tables to checksops and authenticated: the absent state
 *     read back as derived, the count read; a pending pin, drift and claims unreadable past RLS cannot apply; one apply
 *     through the executor reaches the intended fingerprint with only the file's grants on the new tables, then is
 *     refused as already in place; a drifted function grant, table grant or policy is not intended; a re-run of the
 *     bytes keeps the fingerprint.
 * The behavior is aws/tests/sql202-claimtitan-connections-pg.test.mjs.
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
  AUTHORIZED_SQL202_CLAIMTITAN_CONNECTIONS,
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
import { SQL90_WRITE_HELPERS } from './helpers/sql145-collection-leg-schema.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '../..');
const NOW = '2026-12-19T12:00:00.000Z';
const KEY = 'sql202';
const CONNECTIONS = 'public.claimtitan_connections';
const LINKS = 'public.claimtitan_claim_links';
const TABLES = [CONNECTIONS, LINKS];
const POLICIES = { [CONNECTIONS]: 'aws_select_claimtitan_connections', [LINKS]: 'aws_select_claimtitan_claim_links' };
const ACL = ['checksops EXECUTE', 'owner EXECUTE'];
const RESULTS = Object.freeze({
  'public.aws_claimtitan_connection_save(uuid, bigint, text, bigint, text, uuid)': 'jsonb',
  'public.aws_claimtitan_connection_disconnect(uuid, uuid, uuid)': 'boolean',
  'public.aws_claimtitan_connection_refresh_result(uuid, text, timestamp with time zone, text)': 'text',
  'public.aws_claimtitan_claim_link_record(uuid, bigint, uuid, text, timestamp with time zone, uuid)': 'jsonb',
  'public.aws_claimtitan_claim_link_mark_stale(uuid, bigint)': 'boolean',
});
const FNS = Object.keys(RESULTS);
const sha = (text) => createHash('sha256').update(text).digest('hex');
const TEXT = fs.readFileSync(path.join(ROOT, PINS[KEY].filename), 'utf8');
/** Everything SQL 202 creates absent: the pre-state both databases are expected to have. */
const ABSENT = releaseStateHash(KEY, {});
const FILES = Object.freeze(Object.fromEntries(RELEASE_SQL_KEYS.map((key) => [key, path.join(ROOT, PINS[key].filename)])));
const READ_ONLY_STATEMENT_RE = /^\s*(SELECT|WITH|SAVEPOINT|RELEASE|ROLLBACK|BEGIN READ ONLY)\b/i;
const productionPin = () => JSON.parse(fs.readFileSync(path.join(ROOT, RELEASE_SQL_SPECS[KEY].production_pin_rel), 'utf8'));

// SQL 90's membership helpers, a UNIQUE on claims.claim_number as production has it (the design's V1, reported by the
// count claims_claim_number_unique), and default privileges that grant new tables to checksops and authenticated (the
// case that rolled SQL 117 back in staging): the file must leave only its own SELECT grants on its tables.
const EXTRA = [
  SQL90_WRITE_HELPERS,
  `ALTER TABLE public.claims ADD COLUMN IF NOT EXISTS claim_number text;
   ALTER TABLE public.claims ADD CONSTRAINT claims_claim_number_key UNIQUE (claim_number);`,
  'ALTER DEFAULT PRIVILEGES FOR ROLE checksops_admin IN SCHEMA public GRANT ALL ON TABLES TO checksops, authenticated;',
];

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
    expiry: '2026-12-19T13:00:00.000Z',
    function_name: 'checksops-staging-guarded-sql-executor',
    build_timestamp: NOW,
    ...rest,
  };
  event.preflight_live_fingerprint = authorizationFingerprint(event);
  return event;
}
const inspectEvent = () => releaseEvent({ action: 'inspect', expected_live_definition_sha256: READ_LIVE_EXPECTED_SENTINEL });

function handlerFor(connect, { pins = {} } = {}) {
  process.env.SQL_EXECUTOR_CONSUMED_PATH = path.join(os.tmpdir(), `sql202-exec-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.json`);
  process.env.EXECUTOR_IDENTITY = 'checksops-staging-guarded-sql-executor';
  return createHandler({ connect, now: () => Date.parse(NOW), releaseSqlFiles: FILES, releaseSqlPins: { ...PINS, ...pins } });
}

test('pin: SQL 202 staging-authorized from its read-live, code-derived, selectable, packed, in step with the applied and retired production pin; no predecessor; the derived pre-state', () => {
  const pin = PINS[KEY];
  const spec = RELEASE_SQL_SPECS[KEY];
  const packed = Object.fromEntries(EXECUTOR_PACK_MEMBERS);
  const workflow = fs.readFileSync(path.join(ROOT, '.github/workflows/guarded-staging-sql-executor.yml'), 'utf8');
  assert.equal(AUTHORIZED_SQL202_CLAIMTITAN_CONNECTIONS, pin);
  assert.equal(pin.filename, 'aws/workflows/sql/202_claimtitan_connections.sql');
  assert.equal(pin.migration_id, '202_claimtitan_connections');
  assert.equal(spec.choice, 'sql202-claimtitan-connections');
  assert.doesNotMatch(spec.choice, /production/);
  assert.equal(sha(TEXT), pin.source_sha256);
  // Staging apply authorized (owner approved 2026-12-19) from staging read-live run 50429472575: already_applied false,
  // precondition_failures []. It read the derived absent pre-state.
  assertStagingPinState(assert, KEY, pin);
  assert.equal(pin.execute, true);
  assert.equal(pin.authorization, 'Owner approved 2026-12-19: staging apply (wave 94) from staging read-live run 50429472575');
  assert.equal(pin.expected_live_definition_sha256, ABSENT);
  assert.equal(pin.expected_live_definition_sha256, '79bf0dd13ff307cd724cfb7addae348901d0ad9517fb5cbcc4ab17d82d548a7e');
  assert.equal(releaseIntendedHash(KEY, TEXT), pin.intended_replacement_sha256);
  assert.notEqual(ABSENT, pin.intended_replacement_sha256);
  assert.ok(RELEASE_STAGING_SQL_KEYS.includes(KEY));
  // The runbook names the absent and intended states (derived here), the intended fingerprint and the source.
  const runbook = fs.readFileSync(path.join(ROOT, 'ops/production-sql-202-apply.md'), 'utf8');
  for (const value of [ABSENT, pin.intended_replacement_sha256, pin.source_sha256]) assert.ok(runbook.includes(value), value);
  assert.ok(runbook.includes(`\`\`\`\n${releaseStateText(KEY, releaseIntendedState(KEY, TEXT))}\n\`\`\``));
  assert.ok(runbook.includes(`\`\`\`\n${releaseStateText(KEY, {})}\n\`\`\``));
  assert.ok(runbook.includes("**Status:** applied in staging (wave 94, 2026-12-19, apply run 50435533670); staging acceptance: the staging apply under the owner's run approval; production pin execute-authorized on production's own pre-state (read-only inspect SSM `657938f1-cc95-4aa7-b66b-fed663f64094`, 2026-12-19) by the owner-approved pin change; applied to production (2026-12-19); the production pin is retired (`execute: false`)."));
  assert.ok(AUTHORIZED_STAGING_SQL.includes(pin));
  assert.equal(resolveAuthorizedMigration({ filename: pin.filename }), pin);
  assert.equal(MIGRATIONS[spec.choice], pin);
  assert.equal(packed[pin.filename], `sql/${path.basename(pin.filename)}`);
  assert.match(workflow, new RegExp(`- ${spec.choice}\\n`));
  assert.match(workflow, /node --test aws\/tests\/release-sql202-executor\.test\.mjs/);
  assert.deepEqual([...pin.function_identities], FNS);
  assert.deepEqual(spec.functions.map((f) => f.identity), FNS);
  assert.deepEqual(spec.predecessors, []);
  for (const absent of ['supersedes', 'runs_before', 'refuse_after', 'production_only']) assert.equal(spec[absent], undefined, absent);
  // Nothing supersedes, refuses after or depends on SQL 202, and no other release migration names its tables or functions.
  assert.deepEqual(RELEASE_SQL_KEYS.filter((key) => (RELEASE_SQL_SPECS[key].supersedes || []).includes(KEY)
    || (RELEASE_SQL_SPECS[key].refuse_after || []).some((m) => m.key === KEY)
    || (RELEASE_SQL_SPECS[key].predecessors || []).includes(KEY)), []);
  for (const key of RELEASE_SQL_KEYS.filter((k) => k !== KEY)) {
    const other = RELEASE_SQL_SPECS[key];
    for (const table of TABLES) assert.ok(!(other.tables || []).some((t) => t.name === table), `${key} ${table}`);
    for (const fn of FNS) assert.ok(!(other.functions || []).some((f) => f.identity === fn), `${key} ${fn}`);
  }
  const prod = productionPin();
  assert.equal(prod.migration, KEY);
  assert.equal(prod.intended_replacement_sha256, pin.intended_replacement_sha256);
  assert.equal(prod.intended_post_state.fingerprint, pin.intended_replacement_sha256);
  assert.equal(prod.staging_pin_commit, pin.commit);
  assert.equal(prod.source_sha256, pin.source_sha256);
  assert.deepEqual(prod.function_identities, [...pin.function_identities]);
  assert.deepEqual(prod.predecessors, []);
  // Production pin execute-authorized (owner-approved pin change of 2026-12-19) on the staging apply. Its pre-state is
  // production's own (read-only inspect SSM 657938f1): the tables and functions absent, the same as the staging pin's.
  // Then applied 2026-12-19 (the owner's "Run the SQL 202 production apply, CONNECT_CLAIMTITAN" for that run) and retired.
  assert.equal(prod.execute, false);
  assert.match(prod.authorization, /^Applied to production on 2026-12-19; execute is false again/);
  assert.equal(prod.applied.result, 'applied');
  assert.equal(prod.authorization_phrase, 'CONNECT_CLAIMTITAN');
  assert.equal(prod.expected_live_definition_sha256, prod.production_inspect.live_definition_sha256);
  assert.equal(prod.expected_live_definition_sha256, ABSENT);
  assert.equal(prod.expected_live_definition_sha256, pin.expected_live_definition_sha256);
  assert.notEqual(prod.expected_live_definition_sha256, pin.intended_replacement_sha256);
  assert.equal(prod.production_inspect.status, 'recorded');
  assert.equal(prod.staging_acceptance.ok, true);
  assert.equal(prod.staging_acceptance.reference, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/50435533670');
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

test('reviewed file and spec: two tables (one tenant SELECT policy each, SELECT for checksops and authenticated, the ACL reset, no credential column), five SECURITY DEFINER functions with their ACLs; the reported count; no other object', () => {
  assert.equal(releaseSqlExecutableText(KEY, TEXT), TEXT);
  const defs = releaseFunctionDefinitions(TEXT);
  assert.deepEqual(Object.keys(defs).sort(), ['aws_claimtitan_claim_link_mark_stale', 'aws_claimtitan_claim_link_record',
    'aws_claimtitan_connection_disconnect', 'aws_claimtitan_connection_refresh_result', 'aws_claimtitan_connection_save']);
  for (const name of Object.keys(defs)) {
    assert.equal(defs[name].security_definer, true, name);
    assert.equal(defs[name].language, 'plpgsql', name);
    assert.equal(defs[name].volatility, 'v', name);
    assert.deepEqual([...defs[name].config].sort(), ['row_security=off', 'search_path=public'], name);
    // Writes only the file's own tables.
    const written = [...new Set([...defs[name].prosrc.matchAll(/\b(?:INSERT\s+INTO|UPDATE|DELETE\s+FROM)\s+(public\.\w+)/gi)].map((m) => m[1]))];
    assert.ok(written.length === 1 && TABLES.includes(written[0]), `${name} ${written}`);
    // Never a token, a password or a secret.
    assert.doesNotMatch(defs[name].prosrc, /token|password|secret/i, name);
  }
  assert.deepEqual(Object.fromEntries(Object.entries(defs).map(([name, d]) => [name, d.result])), {
    aws_claimtitan_connection_save: 'jsonb', aws_claimtitan_connection_disconnect: 'boolean', aws_claimtitan_connection_refresh_result: 'text',
    aws_claimtitan_claim_link_record: 'jsonb', aws_claimtitan_claim_link_mark_stale: 'boolean',
  });
  // The member functions' caller check: the passed user is the signed-in user and a member of the tenant (SQL 90, as SQL 200).
  for (const name of ['aws_claimtitan_connection_save', 'aws_claimtitan_connection_disconnect']) {
    assert.match(defs[name].prosrc, /IF p_user_id IS NULL OR p_user_id IS DISTINCT FROM auth\.uid\(\) OR p_tenant_id IS NULL\s+OR NOT COALESCE\(public\.aws_can_write_tenant\(p_tenant_id\), false\) THEN\s+RAISE EXCEPTION 'claimtitan_forbidden' USING ERRCODE = '42501';/, name);
  }
  // A manual link: the same check against the connection's company; the import's methods take no user.
  assert.match(defs.aws_claimtitan_claim_link_record.prosrc, /IF p_match_method = 'manual' THEN\s+IF p_user_id IS NULL OR p_user_id IS DISTINCT FROM auth\.uid\(\) OR v_tenant IS NULL\s+OR NOT COALESCE\(public\.aws_can_write_tenant\(v_tenant\), false\) THEN\s+RAISE EXCEPTION 'claimtitan_forbidden' USING ERRCODE = '42501';\s+END IF;\s+ELSIF p_user_id IS NOT NULL THEN/);
  // The claim belongs to the tenant by the API's claimBelongsToTenant rule (aws/functions/api/tenant-library.mjs).
  assert.match(defs.aws_claimtitan_claim_link_record.prosrc, /WHERE c\.id = p_claim_id\s+AND \(c\.org_id = v_tenant\s+OR \(c\.org_id IS NULL AND EXISTS \(\s+SELECT 1 FROM public\.check_intake_items i\s+WHERE i\.claim_id = c\.id AND i\.tenant_id = v_tenant\)\)\)/);
  const library = fs.readFileSync(path.join(ROOT, 'aws/functions/api/tenant-library.mjs'), 'utf8');
  assert.match(library, /AND \(c\.org_id = \$2::uuid\s+OR \(c\.org_id IS NULL AND EXISTS \(\s+SELECT 1 FROM public\.check_intake_items i\s+WHERE i\.claim_id = c\.id AND i\.tenant_id = \$2::uuid\)\)\)/);
  // One connection per tenant and team, a reconnect reactivates it; the cursor only moves forward.
  assert.match(defs.aws_claimtitan_connection_save.prosrc, /ON CONFLICT \(tenant_id, team_id\) DO UPDATE/);
  assert.match(defs.aws_claimtitan_connection_refresh_result.prosrc, /refresh_cursor = GREATEST\(c\.refresh_cursor, p_cursor\)/);
  assert.match(defs.aws_claimtitan_claim_link_record.prosrc, /ON CONFLICT \(connection_id, ct_claim_id\) DO UPDATE/);
  // The ACL reset: SQL 171's loop, over both new tables.
  const revoke = /DO \$sql202_table_acl\$[\s\S]*?\$sql202_table_acl\$;\n/;
  assert.match(TEXT, revoke);
  const block = TEXT.match(revoke)[0];
  assert.match(block, /WHERE c\.oid IN \('public\.claimtitan_connections'::regclass, 'public\.claimtitan_claim_links'::regclass\)\s+AND a\.grantee <> c\.relowner/);
  assert.match(block, /EXECUTE format\('REVOKE ALL ON TABLE %s FROM PUBLIC', r\.tbl\);/);
  assert.match(block, /EXECUTE format\('REVOKE ALL ON TABLE %s FROM %I', r\.tbl, pg_catalog\.pg_get_userbyid\(r\.grantee\)\);/);
  for (const code55000 of ['sql202_prerequisite_missing', 'sql202_definer_cannot_read', 'sql202_unexpected_table']) {
    assert.match(TEXT, new RegExp(`RAISE EXCEPTION '${code55000}`), code55000);
  }
  assert.match(TEXT, /RAISE NOTICE 'sql202_already_current'/);
  assert.match(TEXT, /NOT APPLIED\. Apply only through the guarded SQL path/);
  const code = TEXT.replace(/--[^\n]*/g, '').replace(/'(?:[^']|'')*'/g, "''");
  for (const forbidden of [/\bTRIGGER\b/i, /\bFORCE\b/i, /\bDROP\s+(?!POLICY IF EXISTS aws_select_claimtitan_(?:connections ON public\.claimtitan_connections|claim_links ON public\.claimtitan_claim_links);)/i,
    /\bBEGIN\s*;/i, /\bCOMMIT\b/i, /ADD COLUMN/i, /ALTER COLUMN/i, /\bDELETE\s+FROM\b/i,
    /\bUPDATE\s+public\.(?!claimtitan_(?:connections|claim_links)\b)/i, /\bINSERT\s+INTO\s+public\.(?!claimtitan_(?:connections|claim_links)\b)/i, /\bFOR\s+(INSERT|UPDATE|DELETE|ALL)\s+TO\b/i]) {
    assert.doesNotMatch(code, forbidden, String(forbidden));
  }
  const spec = RELEASE_SQL_SPECS[KEY];
  // Plain results (jsonb, boolean, text): the file's RETURNS clause is the catalog's, so the spec states none.
  assert.deepEqual(spec.functions, FNS.map((identity) => ({ identity, acl: ACL })));
  for (const name of spec.prerequisites) assert.ok(TEXT.includes(name.replace(/^role /, '').replace(/^column public\.(\w+)\.(\w+)$/, "('$1', '$2')")), name);
  assert.deepEqual(spec.definer_writes, ['public.claims', 'public.check_intake_items']);
  assert.deepEqual(spec.tables.map((t) => [t.name, t.rls, t.forced, t.acl]), TABLES.map((name) => [name, true, false, ['authenticated SELECT', 'checksops SELECT']]));
  const [connections, links] = spec.tables;
  assert.deepEqual(connections.columns.map(([name]) => name), ['id', 'tenant_id', 'team_id', 'team_name', 'ct_user_id', 'ct_user_email', 'status',
    'refresh_cursor', 'last_refresh_at', 'last_error_code', 'last_error_at', 'notes_enabled', 'connected_by', 'connected_at', 'disconnected_by',
    'disconnected_at', 'created_at', 'updated_at']);
  assert.deepEqual(links.columns.map(([name]) => name), ['id', 'tenant_id', 'connection_id', 'ct_claim_id', 'claim_id', 'match_method', 'ct_updated_at',
    'last_synced_at', 'stale', 'linked_by', 'created_at', 'updated_at']);
  assert.deepEqual(connections.constraints.map(([name]) => name), ['claimtitan_connections_email', 'claimtitan_connections_error_code',
    'claimtitan_connections_ids', 'claimtitan_connections_pkey', 'claimtitan_connections_status', 'claimtitan_connections_team_name']);
  assert.deepEqual(links.constraints.map(([name]) => name), ['claimtitan_claim_links_claim_id_fkey', 'claimtitan_claim_links_connection_id_fkey',
    'claimtitan_claim_links_ct_claim', 'claimtitan_claim_links_manual_by', 'claimtitan_claim_links_method', 'claimtitan_claim_links_pkey']);
  assert.deepEqual(connections.indexes.map(([name]) => name), ['claimtitan_connections_active_idx', 'claimtitan_connections_pkey', 'claimtitan_connections_tenant_team']);
  assert.deepEqual(links.indexes.map(([name]) => name), ['claimtitan_claim_links_connection_claim', 'claimtitan_claim_links_connection_ct_claim',
    'claimtitan_claim_links_pkey', 'claimtitan_claim_links_tenant_claim_idx']);
  // No token, secret or password column anywhere: the token is in AWS Secrets Manager.
  for (const table of spec.tables) assert.ok(!table.columns.some(([name]) => /token|secret|password|cipher|credential/i.test(name)), table.name);
  assert.deepEqual(spec.policies.map((p) => [p.table, p.name, p.cmd, p.roles, p.permissive, p.with_check]),
    TABLES.map((table) => [table, POLICIES[table], 'SELECT', ['authenticated'], true, null]));
  // The reported count (the design's V1): never a precondition.
  assert.deepEqual(Object.keys(spec.counts), ['claims_claim_number_unique']);
  assert.equal(spec.extra_preconditions, undefined);
  for (const kind of ['table_privileges', 'column_acl', 'acl_functions', 'dropped_functions', 'views', 'indexes', 'added_columns', 'constraints', 'triggers', 'altered_relations', 'render', 'dropped_policies']) {
    assert.equal(spec[kind], undefined, kind);
  }
  const scope = releaseUnrelatedScope(KEY);
  assert.deepEqual(scope.skip_functions, FNS);
  assert.deepEqual(scope.skip_relations, TABLES);
  assert.deepEqual(scope.skip_policies, TABLES.map((table) => `${table}.${POLICIES[table]}`));
  for (const field of ['skip_columns', 'skip_constraints', 'skip_not_null_columns', 'skip_triggers', 'skip_views', 'skip_indexes']) {
    assert.deepEqual(scope[field], [], field);
  }
  const intended = releaseIntendedState(KEY, TEXT);
  for (const fn of FNS) {
    assert.equal(intended.functions[fn].result, RESULTS[fn], fn);
    assert.deepEqual(intended.functions[fn].acl, ACL, fn);
  }
  const text = releaseStateText(KEY, intended);
  assert.match(text, /^release sql202 v1\n/);
  for (const table of TABLES) {
    assert.ok(text.includes(`\ntable ${table}: kind=r rls=true forced=false\n`), table);
    assert.ok(text.includes(`\ntable ${table} policies: ${POLICIES[table]}\ntable ${table} triggers: \ntable ${table} acl: authenticated SELECT;checksops SELECT`), table);
  }
  assert.equal(sha(text), PINS[KEY].intended_replacement_sha256);
  assert.equal(releaseStateText(KEY, {}), ['release sql202 v1', ...FNS.map((fn) => `function ${fn}: absent`),
    ...TABLES.map((table) => `policy ${table} ${POLICIES[table]}: absent`), ...TABLES.map((table) => `table ${table}: absent`)].join('\n'));
  // Pre-conditions: the prerequisites; the claims readable past RLS; a present table only as intended; present functions
  // owned by the login with no EXECUTE grant the file neither keeps nor revokes. No predecessor. The count never refuses.
  const base = {
    prerequisites_missing: [], predecessors_applied: true, successors_applied: [], dropped_function_callers: [],
    definer: { 'public.claims': true, 'public.check_intake_items': true },
  };
  const pre = (over = {}) => releaseSharedPreconditionFailures(KEY, { ...base, ...over }, TEXT);
  assert.deepEqual(pre(), []);
  for (const n of [0, 1, 2, null]) assert.deepEqual(pre({ counts: { claims_claim_number_unique: n } }), [], String(n));
  assert.deepEqual(pre({ prerequisites_missing: ['public.tenant_users'] }), ['prerequisites_present']);
  assert.deepEqual(pre({ definer: { ...base.definer, 'public.claims': false } }), ['definer_can_write_relations']);
  assert.deepEqual(pre({ tables: { [LINKS]: intended.tables[LINKS] } }), []);
  assert.deepEqual(pre({ tables: { [CONNECTIONS]: { ...intended.tables[CONNECTIONS], acl: ['authenticated SELECT', 'checksops SELECT', 'checksops INSERT'] } } }), ['created_tables_absent_or_intended']);
  const fnRow = (over) => ({ functions: { [FNS[0]]: { ...intended.functions[FNS[0]], owner_is_login: true, ...over } } });
  assert.deepEqual(pre(fnRow({})), []);
  assert.deepEqual(pre(fnRow({ owner_is_login: false })), ['functions_owned_by_login']);
  assert.deepEqual(pre(fnRow({ acl: [...ACL, 'authenticated EXECUTE'] })), ['function_acl_replaceable']);
  assert.deepEqual(pre(fnRow({ acl: [...ACL, 'PUBLIC EXECUTE'] })), []);
  assert.deepEqual(pre(fnRow({ result: 'text' })), ['function_results_match']);
});

test('PostgreSQL 16, default privileges on: SQL 202 through the executor: the absent state as derived (the count read), a pending pin and drift cannot apply, one apply on the intended fingerprint (SELECT only on the new tables), then already in place; drifted grants are not intended', { timeout: 600000 }, async (t) => {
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
  const fx = await releaseFixture(pg, 'pg-sql202-exec-', 62200, { extra: EXTRA });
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
    const asOwner = async (text) => {
      const owner = await connectAs('checksops_admin');
      try { await owner.query(text); } finally { await owner.end(); }
    };
    const tableGrants = async (table) => (await admin.query(`SELECT a.grantee::regrole::text || ' ' || a.privilege_type AS g FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a
      WHERE c.oid = '${table}'::regclass AND a.grantee <> c.relowner ORDER BY 1`)).rows.map((row) => row.g);

    // The tables, their policies and the five functions absent: the derived state. The count reads the UNIQUE.
    const r = await inspect();
    assert.deepEqual(r.release_sql_inspect.counts, { claims_claim_number_unique: 1 });
    assert.deepEqual(r.precondition_failures, [], JSON.stringify(r.release_sql_inspect));
    assert.deepEqual(r.release_sql_inspect.prerequisites_missing, []);
    assert.equal(r.already_applied, false);
    assert.equal(r.live_definition_sha256, ABSENT);
    // The committed staging pin is staging-authorized on this state: executable, preconditions met.
    assert.equal(r.pin_executable, true);
    assert.equal(r.apply_preconditions_met, true);
    // A pending pin cannot apply, even on exactly this pre-state (pend a copy of the committed pin).
    const pendingCopy = Object.freeze({ ...pendingPin(PINS[KEY]), expected_live_definition_sha256: ABSENT });
    assert.equal((await handlerFor(connect, { pins: { [KEY]: pendingCopy } })(releaseEvent({ pin: pendingCopy }))).ok, false);
    for (const table of TABLES) assert.equal((await admin.query(`SELECT to_regclass('${table}') AS t`)).rows[0].t, null);
    // Drift between the recorded pre-state and the apply refuses.
    assert.equal((await apply('f'.repeat(64))).code, CODES.DEPLOYMENT_COLLISION);
    // The claims unreadable past RLS (another owner of claims) refuses.
    await admin.query('CREATE ROLE other_owner_sql202 NOLOGIN');
    await admin.query('ALTER TABLE public.claims OWNER TO other_owner_sql202');
    try {
      const blocked = await inspect();
      assert.ok(blocked.precondition_failures.includes('definer_can_write_relations'), JSON.stringify(blocked.precondition_failures));
    } finally {
      await admin.query('ALTER TABLE public.claims OWNER TO checksops_admin');
    }

    const applied = await apply(ABSENT);
    assert.equal(applied.ok, true, JSON.stringify(applied));
    assert.equal(applied.details.receipt.before_hash, ABSENT);
    assert.equal(applied.details.receipt.after_hash, PINS[KEY].intended_replacement_sha256);
    // The default-privilege grants on the new tables are gone; SELECT for checksops and authenticated only.
    for (const table of TABLES) assert.deepEqual(await tableGrants(table), ['authenticated SELECT', 'checksops SELECT'], table);
    const after = await inspect();
    assert.equal(after.already_applied, true);
    assert.deepEqual(after.precondition_failures, []);
    assert.equal(after.live_definition_sha256, PINS[KEY].intended_replacement_sha256);
    assert.deepEqual(after.release_sql_inspect.functions.map((row) => row.state), FNS.map(() => 'intended'));
    assert.deepEqual(after.release_sql_inspect.function_acl.map((row) => row.acl), FNS.map(() => ACL));
    for (const fn of FNS) {
      assert.equal((await admin.query('SELECT pg_get_function_result($1::regprocedure) AS r', [fn])).rows[0].r, RESULTS[fn], fn);
      assert.equal((await admin.query(`SELECT has_function_privilege('authenticated', $1, 'EXECUTE') AS a`, [fn])).rows[0].a, false, fn);
    }
    // One policy (SELECT) per table, no trigger.
    for (const table of TABLES) {
      assert.deepEqual((await admin.query(`SELECT polname::text AS n, polcmd::text AS c FROM pg_policy WHERE polrelid = '${table}'::regclass`)).rows, [{ n: POLICIES[table], c: 'r' }]);
      assert.equal((await admin.query(`SELECT count(*)::int AS n FROM pg_trigger WHERE tgrelid = '${table}'::regclass AND NOT tgisinternal`)).rows[0].n, 0);
    }
    // A second apply: refused, the database already past the pinned pre-state.
    assert.notEqual((await apply(ABSENT)).ok, true);
    // A drifted function grant is not intended, nor a table grant, nor another policy.
    await admin.query(`GRANT EXECUTE ON FUNCTION ${FNS[0]} TO authenticated`);
    try {
      assert.equal((await inspect()).already_applied, false);
    } finally {
      await admin.query(`REVOKE EXECUTE ON FUNCTION ${FNS[0]} FROM authenticated`);
    }
    await admin.query(`GRANT INSERT ON ${LINKS} TO authenticated`);
    try {
      assert.equal((await inspect()).already_applied, false);
    } finally {
      await admin.query(`REVOKE INSERT ON ${LINKS} FROM authenticated`);
    }
    await admin.query(`CREATE POLICY drift_sql202 ON ${CONNECTIONS} FOR INSERT TO authenticated WITH CHECK (true)`);
    try {
      assert.equal((await inspect()).already_applied, false);
    } finally {
      await admin.query(`DROP POLICY drift_sql202 ON ${CONNECTIONS}`);
    }
    // Re-running the reviewed bytes is a no-op on the fingerprint (idempotent).
    await asOwner(TEXT);
    assert.equal((await inspect()).live_definition_sha256, PINS[KEY].intended_replacement_sha256);
  } finally {
    await fx.close();
  }
});
