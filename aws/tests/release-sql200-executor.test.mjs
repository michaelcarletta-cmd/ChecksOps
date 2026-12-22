/**
 * SQL 200 (aws/workflows/sql/200_procore_project_links.sql) in the staging guarded executor, on the release engine shared
 * with SQL 90-199 (scripts/deployment-guard/lib/release-sql-state.mjs). Owner 2026-12-17: "side panel next to
 * projects", a Procore project matches "a job/claim" (which ChecksOps job a Procore project goes with, for the Procore
 * side panel). release-sql90-97-executor.test.mjs runs what every release key shares (SQL 200 included); this file
 * covers what is new:
 *
 *   - the pin: staging-authorized (wave 92) from staging read-live run 50170581991, code-derived, selectable, packed, in step with the applied and retired production pin; the pinned commit
 *     authored the bytes; no predecessor, supersedes nothing; nothing names it;
 *   - the file and spec: one table (procore_project_links: RLS on, one tenant SELECT policy in the 12_final_select_policies form,
 *     SELECT for checksops and authenticated, SQL 141's revoke loop) and two SECURITY DEFINER functions (search_path
 *     public, row_security off, EXECUTE checksops and the owner) with SQL 90's membership check and the API's
 *     claimBelongsToTenant rule; no other release migration touches them; the absent and intended states derived;
 *   - on PostgreSQL 16 with default privileges granting new tables to checksops and authenticated: the absent state
 *     read back as derived; the committed pin executable on it; a pending pin, drift and jobs unreadable past RLS cannot apply; one apply through the
 *     executor reaches the intended fingerprint with only the file's grants on the new table, then is refused as already
 *     in place; a drifted function grant, table grant or policy is not intended; a re-run of the bytes keeps the
 *     fingerprint.
 * The behavior is aws/tests/sql200-procore-project-links-pg.test.mjs.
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
  AUTHORIZED_SQL200_PROCORE_PROJECT_LINKS,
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
const NOW = '2026-12-17T12:00:00.000Z';
const KEY = 'sql200';
const TABLE = 'public.procore_project_links';
const POLICY = 'aws_select_procore_project_links';
const ACL = ['checksops EXECUTE', 'owner EXECUTE'];
const RESULTS = Object.freeze({
  'public.aws_procore_project_link_set(uuid, bigint, bigint, uuid, uuid, uuid)': 'jsonb',
  'public.aws_procore_project_link_clear(uuid, bigint, bigint, uuid)': 'boolean',
});
const FNS = Object.keys(RESULTS);
const sha = (text) => createHash('sha256').update(text).digest('hex');
const TEXT = fs.readFileSync(path.join(ROOT, PINS[KEY].filename), 'utf8');
/** Everything SQL 200 creates absent: the pre-state both databases are expected to have. */
const ABSENT = releaseStateHash(KEY, {});
const FILES = Object.freeze(Object.fromEntries(RELEASE_SQL_KEYS.map((key) => [key, path.join(ROOT, PINS[key].filename)])));
const READ_ONLY_STATEMENT_RE = /^\s*(SELECT|WITH|SAVEPOINT|RELEASE|ROLLBACK|BEGIN READ ONLY)\b/i;
const productionPin = () => JSON.parse(fs.readFileSync(path.join(ROOT, RELEASE_SQL_SPECS[KEY].production_pin_rel), 'utf8'));

// SQL 90's membership helpers, public.cash_jobs as the restored database has it, and default privileges that grant new
// tables to checksops and authenticated (the case that rolled SQL 117 back in staging): the file must leave only its own
// SELECT grants on its table.
const EXTRA = [
  SQL90_WRITE_HELPERS,
  `CREATE TABLE public.cash_jobs (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id uuid NOT NULL, title text);
   ALTER TABLE public.cash_jobs ENABLE ROW LEVEL SECURITY;
   GRANT SELECT ON TABLE public.cash_jobs TO checksops, authenticated;`,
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
    expiry: '2026-12-17T13:00:00.000Z',
    function_name: 'checksops-staging-guarded-sql-executor',
    build_timestamp: NOW,
    ...rest,
  };
  event.preflight_live_fingerprint = authorizationFingerprint(event);
  return event;
}
const inspectEvent = () => releaseEvent({ action: 'inspect', expected_live_definition_sha256: READ_LIVE_EXPECTED_SENTINEL });

function handlerFor(connect, { pins = {} } = {}) {
  process.env.SQL_EXECUTOR_CONSUMED_PATH = path.join(os.tmpdir(), `sql200-exec-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.json`);
  process.env.EXECUTOR_IDENTITY = 'checksops-staging-guarded-sql-executor';
  return createHandler({ connect, now: () => Date.parse(NOW), releaseSqlFiles: FILES, releaseSqlPins: { ...PINS, ...pins } });
}

test('pin: SQL 200 staging-authorized from its read-live, code-derived, selectable, packed, in step with the applied and retired production pin; no predecessor; the derived pre-state', () => {
  const pin = PINS[KEY];
  const spec = RELEASE_SQL_SPECS[KEY];
  const packed = Object.fromEntries(EXECUTOR_PACK_MEMBERS);
  const workflow = fs.readFileSync(path.join(ROOT, '.github/workflows/guarded-staging-sql-executor.yml'), 'utf8');
  assert.equal(AUTHORIZED_SQL200_PROCORE_PROJECT_LINKS, pin);
  assert.equal(pin.filename, 'aws/workflows/sql/200_procore_project_links.sql');
  assert.equal(pin.migration_id, '200_procore_project_links');
  assert.equal(spec.choice, 'sql200-procore-project-links');
  assert.doesNotMatch(spec.choice, /production/);
  assert.equal(sha(TEXT), pin.source_sha256);
  // Staging apply authorized (owner approved 2026-12-17) from staging read-live run 50170581991: already_applied false,
  // precondition_failures []. It read the derived absent pre-state.
  assertStagingPinState(assert, KEY, pin);
  assert.equal(pin.execute, true);
  assert.equal(pin.authorization, 'Owner approved 2026-12-17: staging apply (wave 92) from staging read-live run 50170581991');
  assert.equal(pin.expected_live_definition_sha256, ABSENT);
  assert.equal(pin.expected_live_definition_sha256, '59c91b7a7e29a350f62064fc3269ae7fab23f69248bedb88fe1488ec50a9fea7');
  assert.equal(releaseIntendedHash(KEY, TEXT), pin.intended_replacement_sha256);
  assert.notEqual(ABSENT, pin.intended_replacement_sha256);
  assert.ok(RELEASE_STAGING_SQL_KEYS.includes(KEY));
  // The runbook names the absent and intended states (derived here), the intended fingerprint and the source.
  const runbook = fs.readFileSync(path.join(ROOT, 'ops/production-sql-200-apply.md'), 'utf8');
  for (const value of [ABSENT, pin.intended_replacement_sha256, pin.source_sha256]) assert.ok(runbook.includes(value), value);
  assert.ok(runbook.includes(`\`\`\`\n${releaseStateText(KEY, releaseIntendedState(KEY, TEXT))}\n\`\`\``));
  assert.ok(runbook.includes(`\`\`\`\n${releaseStateText(KEY, {})}\n\`\`\``));
  assert.ok(runbook.includes("**Status:** applied in staging (wave 92, 2026-12-18, apply run 50197889133); staging acceptance: the staging apply under the owner's run approval; production pin execute-authorized on production's own pre-state (read-only inspect SSM `1e0be375-2262-4aab-a267-f878b674b114`, 2026-12-18) by the owner-approved pin change; applied to production (2026-12-18); the production pin is retired (`execute: false`)."));
  assert.ok(AUTHORIZED_STAGING_SQL.includes(pin));
  assert.equal(resolveAuthorizedMigration({ filename: pin.filename }), pin);
  assert.equal(MIGRATIONS[spec.choice], pin);
  assert.equal(packed[pin.filename], `sql/${path.basename(pin.filename)}`);
  assert.match(workflow, new RegExp(`- ${spec.choice}\\n`));
  assert.match(workflow, /node --test aws\/tests\/release-sql200-executor\.test\.mjs/);
  assert.deepEqual([...pin.function_identities], FNS);
  assert.deepEqual(spec.functions.map((f) => f.identity), FNS);
  assert.deepEqual(spec.predecessors, []);
  for (const absent of ['supersedes', 'runs_before', 'refuse_after', 'production_only']) assert.equal(spec[absent], undefined, absent);
  // Nothing supersedes, refuses after or depends on SQL 200, and no other release migration names its table or functions.
  assert.deepEqual(RELEASE_SQL_KEYS.filter((key) => (RELEASE_SQL_SPECS[key].supersedes || []).includes(KEY)
    || (RELEASE_SQL_SPECS[key].refuse_after || []).some((m) => m.key === KEY)
    || (RELEASE_SQL_SPECS[key].predecessors || []).includes(KEY)), []);
  for (const key of RELEASE_SQL_KEYS.filter((k) => k !== KEY)) {
    const other = RELEASE_SQL_SPECS[key];
    assert.ok(!(other.tables || []).some((t) => t.name === TABLE), `${key} ${TABLE}`);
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
  // Production pin execute-authorized (owner-approved pin change of 2026-12-18) on the staging apply. Its pre-state is
  // production's own (read-only inspect SSM 1e0be375): every object of the file absent, the same as the staging pin's.
  // Then applied 2026-12-18 (the owner's "Yes" to the SQL 200 change on the production database) and retired.
  assert.equal(prod.execute, false);
  assert.match(prod.authorization, /^Applied to production on 2026-12-18; execute is false again/);
  assert.equal(prod.applied.result, 'applied');
  assert.equal(prod.authorization_phrase, 'LINK_PROCORE_PROJECTS');
  assert.equal(prod.expected_live_definition_sha256, prod.production_inspect.live_definition_sha256);
  assert.equal(prod.expected_live_definition_sha256, ABSENT);
  assert.equal(prod.expected_live_definition_sha256, pin.expected_live_definition_sha256);
  assert.notEqual(prod.expected_live_definition_sha256, pin.intended_replacement_sha256);
  assert.equal(prod.production_inspect.status, 'recorded');
  assert.equal(prod.staging_acceptance.ok, true);
  assert.equal(prod.staging_acceptance.reference, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/50197889133');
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

test('reviewed file and spec: one table (one tenant SELECT policy, SELECT for checksops and authenticated, SQL 141\'s revoke loop), two SECURITY DEFINER functions with their ACLs; no other object', () => {
  assert.equal(releaseSqlExecutableText(KEY, TEXT), TEXT);
  const defs = releaseFunctionDefinitions(TEXT);
  assert.deepEqual(Object.keys(defs).sort(), ['aws_procore_project_link_clear', 'aws_procore_project_link_set']);
  for (const name of Object.keys(defs)) {
    assert.equal(defs[name].security_definer, true, name);
    assert.equal(defs[name].language, 'plpgsql', name);
    assert.equal(defs[name].volatility, 'v', name);
    assert.deepEqual([...defs[name].config].sort(), ['row_security=off', 'search_path=public'], name);
    // The caller check: the passed user is the signed-in user and a member of the tenant (SQL 90, as SQL 147).
    assert.match(defs[name].prosrc, /IF p_user_id IS NULL OR p_user_id IS DISTINCT FROM auth\.uid\(\) OR p_tenant_id IS NULL\s+OR NOT COALESCE\(public\.aws_can_write_tenant\(p_tenant_id\), false\) THEN\s+RAISE EXCEPTION 'procore_project_link_forbidden' USING ERRCODE = '42501';/, name);
    // Writes only the file's own table.
    assert.deepEqual([...new Set([...defs[name].prosrc.matchAll(/\b(?:INSERT\s+INTO|UPDATE|DELETE\s+FROM)\s+(public\.\w+)/gi)].map((m) => m[1]))], [TABLE], name);
  }
  assert.equal(defs.aws_procore_project_link_set.result, 'jsonb');
  assert.equal(defs.aws_procore_project_link_clear.result, 'boolean');
  // The claim belongs to the tenant by the API's claimBelongsToTenant rule (aws/functions/api/tenant-library.mjs).
  assert.match(defs.aws_procore_project_link_set.prosrc, /c\.id = p_claim_id\s+AND \(c\.org_id = p_tenant_id\s+OR \(c\.org_id IS NULL AND EXISTS \(\s+SELECT 1 FROM public\.check_intake_items i\s+WHERE i\.claim_id = c\.id AND i\.tenant_id = p_tenant_id\)\)\)/);
  const library = fs.readFileSync(path.join(ROOT, 'aws/functions/api/tenant-library.mjs'), 'utf8');
  assert.match(library, /AND \(c\.org_id = \$2::uuid\s+OR \(c\.org_id IS NULL AND EXISTS \(\s+SELECT 1 FROM public\.check_intake_items i\s+WHERE i\.claim_id = c\.id AND i\.tenant_id = \$2::uuid\)\)\)/);
  assert.match(defs.aws_procore_project_link_set.prosrc, /SELECT 1 FROM public\.cash_jobs j WHERE j\.id = p_cash_job_id AND j\.tenant_id = p_tenant_id/);
  // One link per tenant and Procore project: a second set moves it to the new job.
  assert.match(defs.aws_procore_project_link_set.prosrc, /ON CONFLICT \(tenant_id, procore_company_id, procore_project_id\) DO UPDATE/);
  assert.match(defs.aws_procore_project_link_clear.prosrc, /DELETE FROM public\.procore_project_links l\s+WHERE l\.tenant_id = p_tenant_id AND l\.procore_company_id = p_procore_company_id\s+AND l\.procore_project_id = p_procore_project_id;/);
  // The revoke loop is SQL 141's, for this one table (SQL 171's form).
  const revoke = /DO \$sql200_table_acl\$[\s\S]*?\$sql200_table_acl\$;\n/;
  assert.match(TEXT, revoke);
  const sql171 = fs.readFileSync(path.join(ROOT, 'aws/workflows/sql/171_device_push_tokens.sql'), 'utf8');
  const block171 = sql171.match(/DO \$sql171_table_acl\$[\s\S]*?\$sql171_table_acl\$;\n/)[0];
  assert.equal(TEXT.match(revoke)[0], block171.replace(/sql171/g, 'sql200').replace(/device_push_tokens/g, 'procore_project_links'));
  for (const code55000 of ['sql200_prerequisite_missing', 'sql200_definer_cannot_read', 'sql200_unexpected_table']) {
    assert.match(TEXT, new RegExp(`RAISE EXCEPTION '${code55000}`), code55000);
  }
  assert.match(TEXT, /RAISE NOTICE 'sql200_already_current'/);
  assert.match(TEXT, /NOT APPLIED\. Apply only through the guarded SQL path/);
  const code = TEXT.replace(/--[^\n]*/g, '').replace(/'(?:[^']|'')*'/g, "''");
  for (const forbidden of [/\bTRIGGER\b/i, /\bFORCE\b/i, /\bDROP\s+(?!POLICY IF EXISTS aws_select_procore_project_links ON public\.procore_project_links;)/i, /\bBEGIN\s*;/i, /\bCOMMIT\b/i, /ADD COLUMN/i, /ALTER COLUMN/i,
    /\bUPDATE\s+public\.(?!procore_project_links)/i, /\bINSERT\s+INTO\s+public\.(?!procore_project_links)/i, /\bDELETE\s+FROM\s+public\.(?!procore_project_links\b)/i, /\bFOR\s+(INSERT|UPDATE|DELETE|ALL)\b/i]) {
    assert.doesNotMatch(code, forbidden, String(forbidden));
  }
  const spec = RELEASE_SQL_SPECS[KEY];
  // Plain results (jsonb, boolean): the file's RETURNS clause is the catalog's, so the spec states none.
  assert.deepEqual(spec.functions, FNS.map((identity) => ({ identity, acl: ACL })));
  for (const name of spec.prerequisites) assert.ok(TEXT.includes(name.replace(/^role /, '').replace(/^column public\.(\w+)\.(\w+)$/, "('$1', '$2')")), name);
  assert.deepEqual(spec.definer_writes, ['public.claims', 'public.cash_jobs', 'public.check_intake_items']);
  assert.deepEqual(spec.tables.map((t) => [t.name, t.rls, t.forced, t.acl]), [[TABLE, true, false, ['authenticated SELECT', 'checksops SELECT']]]);
  const table = spec.tables[0];
  assert.deepEqual(table.columns.map(([name]) => name), ['id', 'tenant_id', 'procore_company_id', 'procore_project_id', 'claim_id', 'cash_job_id',
    'linked_by', 'created_at', 'updated_at']);
  assert.deepEqual(table.constraints.map(([name]) => name), ['procore_project_links_cash_job_id_fkey', 'procore_project_links_claim_id_fkey',
    'procore_project_links_ids', 'procore_project_links_one_job', 'procore_project_links_pkey']);
  assert.deepEqual(table.indexes.map(([name]) => name), ['procore_project_links_pkey', 'procore_project_links_tenant_cash_job_idx',
    'procore_project_links_tenant_claim_idx', 'procore_project_links_tenant_project']);
  // No Procore token, secret or name column: only Procore's numeric ids.
  assert.ok(!table.columns.some(([name]) => /token|secret|name|email/i.test(name)));
  assert.deepEqual(spec.policies.map((p) => [p.table, p.name, p.cmd, p.roles, p.permissive, p.with_check]), [[TABLE, POLICY, 'SELECT', ['authenticated'], true, null]]);
  for (const kind of ['table_privileges', 'column_acl', 'acl_functions', 'dropped_functions', 'views', 'indexes', 'added_columns', 'constraints', 'triggers', 'altered_relations', 'render', 'dropped_policies']) {
    assert.equal(spec[kind], undefined, kind);
  }
  const scope = releaseUnrelatedScope(KEY);
  assert.deepEqual(scope.skip_functions, FNS);
  assert.deepEqual(scope.skip_relations, [TABLE]);
  assert.deepEqual(scope.skip_policies, [`${TABLE}.${POLICY}`]);
  for (const field of ['skip_columns', 'skip_constraints', 'skip_not_null_columns', 'skip_triggers', 'skip_views', 'skip_indexes']) {
    assert.deepEqual(scope[field], [], field);
  }
  const intended = releaseIntendedState(KEY, TEXT);
  for (const fn of FNS) {
    assert.equal(intended.functions[fn].result, RESULTS[fn], fn);
    assert.deepEqual(intended.functions[fn].acl, ACL, fn);
  }
  const text = releaseStateText(KEY, intended);
  assert.match(text, /^release sql200 v1\n/);
  assert.match(text, /\ntable public\.procore_project_links: kind=r rls=true forced=false\n/);
  assert.match(text, /\ntable public\.procore_project_links policies: aws_select_procore_project_links\ntable public\.procore_project_links triggers: \ntable public\.procore_project_links acl: authenticated SELECT;checksops SELECT$/);
  assert.equal(sha(text), PINS[KEY].intended_replacement_sha256);
  assert.equal(releaseStateText(KEY, {}), ['release sql200 v1', ...FNS.map((fn) => `function ${fn}: absent`), `policy ${TABLE} ${POLICY}: absent`, `table ${TABLE}: absent`].join('\n'));
  // Pre-conditions: the prerequisites; the jobs readable past RLS; a present table only as intended; present functions
  // owned by the login with no EXECUTE grant the file neither keeps nor revokes. No predecessor.
  const base = {
    prerequisites_missing: [], predecessors_applied: true, successors_applied: [], dropped_function_callers: [],
    definer: { 'public.claims': true, 'public.cash_jobs': true, 'public.check_intake_items': true },
  };
  const pre = (over = {}) => releaseSharedPreconditionFailures(KEY, { ...base, ...over }, TEXT);
  assert.deepEqual(pre(), []);
  assert.deepEqual(pre({ prerequisites_missing: ['public.cash_jobs'] }), ['prerequisites_present']);
  assert.deepEqual(pre({ definer: { ...base.definer, 'public.claims': false } }), ['definer_can_write_relations']);
  assert.deepEqual(pre({ tables: { [TABLE]: intended.tables[TABLE] } }), []);
  assert.deepEqual(pre({ tables: { [TABLE]: { ...intended.tables[TABLE], acl: ['authenticated SELECT', 'checksops SELECT', 'checksops INSERT'] } } }), ['created_tables_absent_or_intended']);
  const fnRow = (over) => ({ functions: { [FNS[0]]: { ...intended.functions[FNS[0]], owner_is_login: true, ...over } } });
  assert.deepEqual(pre(fnRow({})), []);
  assert.deepEqual(pre(fnRow({ owner_is_login: false })), ['functions_owned_by_login']);
  assert.deepEqual(pre(fnRow({ acl: [...ACL, 'authenticated EXECUTE'] })), ['function_acl_replaceable']);
  assert.deepEqual(pre(fnRow({ acl: [...ACL, 'PUBLIC EXECUTE'] })), []);
  assert.deepEqual(pre(fnRow({ result: 'text' })), ['function_results_match']);
});

test('PostgreSQL 16, default privileges on: SQL 200 through the executor: the absent state as derived, the committed pin executable, a pending pin and drift cannot apply, one apply on the intended fingerprint (SELECT only on the new table), then already in place; drifted grants are not intended', { timeout: 600000 }, async (t) => {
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
  const fx = await releaseFixture(pg, 'pg-sql200-exec-', 61200, { extra: EXTRA });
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
    const tableGrants = async () => (await admin.query(`SELECT a.grantee::regrole::text || ' ' || a.privilege_type AS g FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a
      WHERE c.oid = '${TABLE}'::regclass AND a.grantee <> c.relowner ORDER BY 1`)).rows.map((row) => row.g);

    // The table, its policy and both functions absent: the derived state.
    const r = await inspect();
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
    assert.equal((await admin.query(`SELECT to_regclass('${TABLE}') AS t`)).rows[0].t, null);
    // Drift between the recorded pre-state and the apply refuses.
    assert.equal((await apply('f'.repeat(64))).code, CODES.DEPLOYMENT_COLLISION);
    // The jobs unreadable past RLS (another owner of claims) refuses.
    await admin.query('CREATE ROLE other_owner_sql200 NOLOGIN');
    await admin.query('ALTER TABLE public.claims OWNER TO other_owner_sql200');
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
    // The default-privilege grants on the new table are gone; SELECT for checksops and authenticated only.
    assert.deepEqual(await tableGrants(), ['authenticated SELECT', 'checksops SELECT']);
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
    // One policy (SELECT), no trigger.
    assert.deepEqual((await admin.query(`SELECT polname::text AS n, polcmd::text AS c FROM pg_policy WHERE polrelid = '${TABLE}'::regclass`)).rows, [{ n: POLICY, c: 'r' }]);
    assert.equal((await admin.query(`SELECT count(*)::int AS n FROM pg_trigger WHERE tgrelid = '${TABLE}'::regclass AND NOT tgisinternal`)).rows[0].n, 0);
    // A second apply: refused, the database already past the pinned pre-state.
    assert.notEqual((await apply(ABSENT)).ok, true);
    // A drifted function grant is not intended, nor a table grant, nor another policy.
    await admin.query(`GRANT EXECUTE ON FUNCTION ${FNS[0]} TO authenticated`);
    try {
      assert.equal((await inspect()).already_applied, false);
    } finally {
      await admin.query(`REVOKE EXECUTE ON FUNCTION ${FNS[0]} FROM authenticated`);
    }
    await admin.query(`GRANT INSERT ON ${TABLE} TO authenticated`);
    try {
      assert.equal((await inspect()).already_applied, false);
    } finally {
      await admin.query(`REVOKE INSERT ON ${TABLE} FROM authenticated`);
    }
    await admin.query(`CREATE POLICY drift_sql200 ON ${TABLE} FOR INSERT TO authenticated WITH CHECK (true)`);
    try {
      assert.equal((await inspect()).already_applied, false);
    } finally {
      await admin.query(`DROP POLICY drift_sql200 ON ${TABLE}`);
    }
    // Re-running the reviewed bytes is a no-op on the fingerprint (idempotent).
    await asOwner(TEXT);
    assert.equal((await inspect()).live_definition_sha256, PINS[KEY].intended_replacement_sha256);
  } finally {
    await fx.close();
  }
});
