/**
 * SQL 207 (aws/workflows/sql/207_claimtitan_claim_refresh_fields.sql) in the staging guarded executor, on the release
 * engine shared with SQL 90-206 (scripts/deployment-guard/lib/release-sql-state.mjs). Owner 2026-12-22: "Start SQL 206
 * PR" (206 was taken on main; 207 is the next free number); slice 2 of docs/CLAIMTITAN_CLAIM_REFRESH_DESIGN.md (§5, R4
 * and R5). release-sql90-97-executor.test.mjs runs what every release key shares (SQL 207 included); this file covers
 * what is new:
 *
 *   - the pin: staging-authorized (wave 98) from staging read-live run 51053452986, code-derived, selectable, packed, in step with the applied and retired production pin; the pinned commit
 *     authored the bytes; no predecessor, supersedes nothing; nothing names it;
 *   - the file and spec: one audit table (RLS, one tenant SELECT policy, SELECT only) and one checksops-only SECURITY
 *     DEFINER function that writes only the listed claims columns and never status; no other release migration touches
 *     them; the absent and intended states derived;
 *   - on PostgreSQL 16 through the executor: the absent state read back as derived; the pending pin, drift and a table
 *     the definer could not write cannot apply; one apply reaches the intended fingerprint and writes no row, then is
 *     refused as already in place; a drifted grant is not intended; a re-run of the bytes keeps the fingerprint.
 * The behavior is aws/tests/sql207-claimtitan-refresh-fields-pg.test.mjs.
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
  AUTHORIZED_SQL207_CLAIMTITAN_REFRESH_FIELDS,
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
import { SQL207_SCHEMA } from './helpers/sql207-claimtitan-refresh-fields-schema.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '../..');
const NOW = '2026-12-22T18:00:00.000Z';
const KEY = 'sql207';
const FN = 'public.aws_claimtitan_claim_refresh_apply(uuid, bigint, timestamp with time zone, jsonb)';
const FNS = [FN];
const TABLE = 'public.claimtitan_claim_field_changes';
const POLICY = 'aws_select_claimtitan_claim_field_changes';
const ACL = ['checksops EXECUTE', 'owner EXECUTE'];
const WRITES = ['public.claims', 'public.check_intake_items', 'public.claimtitan_connections', 'public.claimtitan_claim_links'];
const REVOKES = ['PUBLIC EXECUTE', 'anon EXECUTE', 'authenticated EXECUTE', 'service_role EXECUTE'];
const FIELDS = ['policyholder_name', 'policyholder_address', 'state_code', 'insurance_company', 'loss_date', 'loss_type', 'loss_description', 'is_closed'];
const sha = (text) => createHash('sha256').update(text).digest('hex');
const TEXT = fs.readFileSync(path.join(ROOT, PINS[KEY].filename), 'utf8');
/** The table and the function absent: the pre-state both databases are expected to have. */
const ABSENT = releaseStateHash(KEY, {});
const FILES = Object.freeze(Object.fromEntries(RELEASE_SQL_KEYS.map((key) => [key, path.join(ROOT, PINS[key].filename)])));
const READ_ONLY_STATEMENT_RE = /^\s*(SELECT|WITH|SAVEPOINT|RELEASE|ROLLBACK|BEGIN READ ONLY)\b/i;
const productionPin = () => JSON.parse(fs.readFileSync(path.join(ROOT, RELEASE_SQL_SPECS[KEY].production_pin_rel), 'utf8'));
const norm = (text) => text.replace(/\s+/g, ' ').replace(/\( /g, '(').replace(/ \)/g, ')').trim();

// The claims columns, RLS and status trigger the restored database has, and SQL 202's reviewed file
// (helpers/sql207-claimtitan-refresh-fields-schema.mjs).
const EXTRA = [...SQL207_SCHEMA];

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
    expiry: '2026-12-22T19:00:00.000Z',
    function_name: 'checksops-staging-guarded-sql-executor',
    build_timestamp: NOW,
    ...rest,
  };
  event.preflight_live_fingerprint = authorizationFingerprint(event);
  return event;
}
const inspectEvent = () => releaseEvent({ action: 'inspect', expected_live_definition_sha256: READ_LIVE_EXPECTED_SENTINEL });

function handlerFor(connect, { pins = {} } = {}) {
  process.env.SQL_EXECUTOR_CONSUMED_PATH = path.join(os.tmpdir(), `sql207-exec-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.json`);
  process.env.EXECUTOR_IDENTITY = 'checksops-staging-guarded-sql-executor';
  return createHandler({ connect, now: () => Date.parse(NOW), releaseSqlFiles: FILES, releaseSqlPins: { ...PINS, ...pins } });
}

test('pin: SQL 207 staging-authorized from its read-live, code-derived, selectable, packed, in step with the applied and retired production pin; no predecessor; the derived pre-state', () => {
  const pin = PINS[KEY];
  const spec = RELEASE_SQL_SPECS[KEY];
  const packed = Object.fromEntries(EXECUTOR_PACK_MEMBERS);
  const workflow = fs.readFileSync(path.join(ROOT, '.github/workflows/guarded-staging-sql-executor.yml'), 'utf8');
  assert.equal(AUTHORIZED_SQL207_CLAIMTITAN_REFRESH_FIELDS, pin);
  assert.equal(pin.filename, 'aws/workflows/sql/207_claimtitan_claim_refresh_fields.sql');
  assert.equal(pin.migration_id, '207_claimtitan_claim_refresh_fields');
  assert.equal(spec.choice, 'sql207-claimtitan-refresh-fields');
  assert.doesNotMatch(spec.choice, /production/);
  assert.equal(sha(TEXT), pin.source_sha256);
  // Staging apply authorized (owner approved 2026-12-22) from staging read-live run 51053452986: already_applied false,
  // precondition_failures []. It read the derived absent pre-state.
  assertStagingPinState(assert, KEY, pin);
  assert.equal(pin.execute, true);
  assert.equal(pin.authorization, 'Owner approved 2026-12-22: staging apply (wave 98) from staging read-live run 51053452986');
  assert.equal(pin.expected_live_definition_sha256, ABSENT);
  assert.equal(pin.expected_live_definition_sha256, 'e64f69a68c79871479e8c98798ed7950be6758a00a3eae951bfcfa8ee1a98c59');
  assert.equal(ABSENT, 'e64f69a68c79871479e8c98798ed7950be6758a00a3eae951bfcfa8ee1a98c59');
  assert.equal(releaseIntendedHash(KEY, TEXT), pin.intended_replacement_sha256);
  assert.notEqual(ABSENT, pin.intended_replacement_sha256);
  assert.ok(RELEASE_STAGING_SQL_KEYS.includes(KEY));
  // The runbook names the absent and intended states (derived here), the intended fingerprint and the source.
  const runbook = fs.readFileSync(path.join(ROOT, 'ops/production-sql-207-apply.md'), 'utf8');
  for (const value of [ABSENT, pin.intended_replacement_sha256, pin.source_sha256]) assert.ok(runbook.includes(value), value);
  assert.ok(runbook.includes(`\`\`\`\n${releaseStateText(KEY, releaseIntendedState(KEY, TEXT))}\n\`\`\``));
  assert.ok(runbook.includes(`\`\`\`\n${releaseStateText(KEY, {})}\n\`\`\``));
  assert.ok(runbook.includes("**Status:** applied in staging (wave 98, 2026-12-22, apply run 51062406408); staging acceptance: the staging apply under the owner's run approval; production pin execute-authorized on production's own pre-state (read-only inspect SSM `275e9617-59ca-475b-97bd-07d04f49afb9`, 2026-12-22) by the owner-approved pin change; applied to production (2026-12-22); the production pin is retired (`execute: false`)."));
  assert.ok(AUTHORIZED_STAGING_SQL.includes(pin));
  assert.equal(resolveAuthorizedMigration({ filename: pin.filename }), pin);
  assert.equal(MIGRATIONS[spec.choice], pin);
  assert.equal(packed[pin.filename], `sql/${path.basename(pin.filename)}`);
  assert.equal(packed['scripts/deployment-guard/lib/release-sql-state.mjs'], 'lib/release-sql-state.mjs');
  assert.equal(packed['scripts/deployment-guard/lib/release-sql-specs.mjs'], 'lib/release-sql-specs.mjs');
  assert.match(workflow, new RegExp(`- ${spec.choice}\\n`));
  assert.match(workflow, /node --test aws\/tests\/release-sql207-executor\.test\.mjs/);
  assert.deepEqual([...pin.function_identities], FNS);
  assert.deepEqual(spec.functions.map((f) => f.identity), FNS);
  assert.deepEqual(spec.tables.map((tb) => tb.name), [TABLE]);
  assert.deepEqual(spec.policies.map((p) => [p.table, p.name]), [[TABLE, POLICY]]);
  assert.deepEqual(spec.predecessors, []);
  for (const absent of ['supersedes', 'runs_before', 'refuse_after', 'production_only', 'production_noop']) assert.equal(spec[absent], undefined, absent);
  assert.deepEqual(RELEASE_SQL_KEYS.filter((key) => (RELEASE_SQL_SPECS[key].supersedes || []).includes(KEY)
    || (RELEASE_SQL_SPECS[key].refuse_after || []).some((m) => m.key === KEY)
    || (RELEASE_SQL_SPECS[key].predecessors || []).includes(KEY)), []);
  for (const key of RELEASE_SQL_KEYS.filter((k) => k !== KEY)) {
    const other = RELEASE_SQL_SPECS[key];
    assert.ok(!(other.functions || []).some((f) => FNS.includes(f.identity)), key);
    assert.ok(!(other.tables || []).some((tb) => tb.name === TABLE), key);
    assert.ok(!(other.policies || []).some((p) => p.table === TABLE), key);
  }
  const prod = productionPin();
  assert.equal(prod.migration, KEY);
  assert.equal(prod.intended_replacement_sha256, pin.intended_replacement_sha256);
  assert.equal(prod.intended_post_state.fingerprint, pin.intended_replacement_sha256);
  assert.equal(prod.staging_pin_commit, pin.commit);
  assert.equal(prod.source_sha256, pin.source_sha256);
  assert.deepEqual(prod.function_identities, [...pin.function_identities]);
  assert.deepEqual(prod.predecessors, []);
  // Production pin execute-authorized (owner-approved pin change of 2026-12-22) on the staging apply. Its pre-state is
  // production's own (read-only inspect SSM 275e9617): the table, policy and function absent, the same as the staging pin's.
  // Then applied 2026-12-22 (the owner's "Apply SQL 207 now" for that run) and retired.
  assert.equal(prod.execute, false);
  assert.match(prod.authorization, /^Applied to production on 2026-12-22; execute is false again/);
  assert.equal(prod.applied.result, 'applied');
  assert.equal(prod.authorization_phrase, 'APPLY_CLAIMTITAN_REFRESH_FIELDS');
  assert.equal(prod.expected_live_definition_sha256, prod.production_inspect.live_definition_sha256);
  assert.equal(prod.expected_live_definition_sha256, ABSENT);
  assert.equal(prod.expected_live_definition_sha256, pin.expected_live_definition_sha256);
  assert.notEqual(prod.expected_live_definition_sha256, pin.intended_replacement_sha256);
  assert.equal(prod.production_inspect.status, 'recorded');
  assert.equal(prod.staging_acceptance.ok, true);
  assert.equal(prod.staging_acceptance.reference, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/51062406408');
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

test('reviewed file and spec: one audit table with a tenant SELECT policy, one checksops-only DEFINER function that writes only the listed claims columns and never status', () => {
  assert.equal(releaseSqlExecutableText(KEY, TEXT), TEXT);
  const defs = releaseFunctionDefinitions(TEXT);
  assert.deepEqual(Object.keys(defs), ['aws_claimtitan_claim_refresh_apply']);
  const fn = defs.aws_claimtitan_claim_refresh_apply;
  assert.equal(fn.language, 'plpgsql');
  assert.equal(fn.security_definer, true);
  assert.equal(fn.volatility, 'v');
  assert.equal(fn.result, 'jsonb');
  assert.deepEqual([...fn.config].sort(), ['row_security=off', 'search_path=public']);
  // Writes: the audit table, one UPDATE of claims, the link; nothing else; status never named in an UPDATE.
  assert.deepEqual([...fn.prosrc.matchAll(/\b(INSERT\s+INTO|UPDATE|DELETE\s+FROM|TRUNCATE)\s+(public\.\w+)/gi)].map((m) => `${m[1].replace(/\s+/g, ' ').toUpperCase()} ${m[2]}`),
    ['INSERT INTO public.claimtitan_claim_field_changes', 'UPDATE public.claims', 'UPDATE public.claimtitan_claim_links']);
  const update = fn.prosrc.slice(fn.prosrc.indexOf('UPDATE public.claims'), fn.prosrc.indexOf(';', fn.prosrc.indexOf('UPDATE public.claims')));
  const set = [...update.matchAll(/(?:^\s+|\bSET\s+)(\w+)\s*=/gm)].map((m) => m[1]);
  assert.deepEqual([...set].sort(), [...FIELDS].sort());
  for (const never of ['status', 'claim_number', 'claim_amount', 'org_id']) assert.ok(!set.includes(never), never);
  // Newer only, active connection, not stale, SQL 173's ownership rule, rows locked.
  assert.match(fn.prosrc, /p_ct_updated_at <= /);
  assert.match(fn.prosrc, /status = 'active'/);
  assert.match(fn.prosrc, /FOR UPDATE/);
  assert.match(fn.prosrc, /org_id IS NULL AND EXISTS \(/);
  for (const status of ['updated', 'unchanged', 'not_newer', 'stale', 'not_found', 'not_owned']) assert.ok(fn.prosrc.includes(`'${status}'`), status);
  assert.ok(fn.prosrc.includes("'claimtitan_invalid"));
  // EXECUTE: PUBLIC revoked, the API roles revoked in a DO block, checksops only; the table SELECT only.
  const bare = TEXT.replace(/--[^\n]*/g, '');
  assert.deepEqual([...bare.replace(/\$([A-Za-z0-9_]*)\$[\s\S]*?\$\1\$/g, '').matchAll(/\b(GRANT|REVOKE)\s+[^;]+;/g)].map((m) => m[0].replace(/\s+/g, ' ')), [
    `GRANT SELECT ON TABLE ${TABLE} TO checksops, authenticated;`,
    `REVOKE ALL ON FUNCTION public.aws_claimtitan_claim_refresh_apply(uuid, bigint, timestamptz, jsonb) FROM PUBLIC;`,
    `GRANT EXECUTE ON FUNCTION public.aws_claimtitan_claim_refresh_apply(uuid, bigint, timestamptz, jsonb) TO checksops;`,
  ]);
  for (const code55000 of ['sql207_prerequisite_missing', 'sql207_unexpected_column_type', 'sql207_definer_cannot_write', 'sql207_unexpected_table']) {
    assert.match(TEXT, new RegExp(`RAISE EXCEPTION '${code55000}`), code55000);
  }
  assert.match(TEXT, /RAISE NOTICE 'sql207_already_current';/);
  assert.match(TEXT, /NOT APPLIED/);
  assert.ok(TEXT.includes('"Start SQL 206 PR"'));
  // No tenant id, user id or email in the file.
  assert.doesNotMatch(TEXT, /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
  assert.doesNotMatch(TEXT, /@[a-z0-9-]+\./i);
  const spec = RELEASE_SQL_SPECS[KEY];
  assert.deepEqual(spec.functions, [{ identity: FN, acl: ACL, revokes: REVOKES }]);
  for (const name of spec.prerequisites) {
    const column = name.match(/^column public\.(\w+)\.(\w+)$/);
    assert.ok(TEXT.includes(column ? `('${column[1]}', '${column[2]}')` : `('${name}'`), name);
  }
  assert.deepEqual(spec.definer_writes, WRITES);
  assert.equal(spec.tables[0].rls, true);
  assert.equal(spec.tables[0].forced, false);
  assert.deepEqual(spec.tables[0].acl, ['authenticated SELECT', 'checksops SELECT']);
  assert.deepEqual(spec.policies[0].roles, ['authenticated']);
  assert.equal(spec.policies[0].cmd, 'SELECT');
  assert.equal(spec.policies[0].with_check, null);
  for (const kind of ['table_privileges', 'column_acl', 'acl_functions', 'dropped_functions', 'views', 'indexes', 'added_columns', 'constraints', 'triggers', 'altered_relations', 'render', 'dropped_policies', 'counts', 'extra_preconditions']) {
    assert.equal(spec[kind], undefined, kind);
  }
  const intended = releaseIntendedState(KEY, TEXT);
  assert.deepEqual(intended.functions[FN].acl, ACL);
  const text = releaseStateText(KEY, intended);
  assert.match(text, /^release sql207 v1\nfunction public\.aws_claimtitan_claim_refresh_apply\(uuid, bigint, timestamp with time zone, jsonb\): lang=plpgsql vol=v parallel=u secdef=true result=jsonb config=row_security=off;search_path=public prosrc=[0-9a-f]{64} acl=checksops EXECUTE;owner EXECUTE;?\n/);
  assert.equal(sha(text), PINS[KEY].intended_replacement_sha256);
  assert.equal(releaseStateText(KEY, {}), `release sql207 v1\nfunction ${FN}: absent\npolicy ${TABLE} ${POLICY}: absent\ntable ${TABLE}: absent`);
  // Pre-conditions.
  const base = {
    prerequisites_missing: [], predecessors_applied: true, successors_applied: [], dropped_function_callers: [],
    definer: Object.fromEntries(WRITES.map((rel) => [rel, true])),
  };
  const pre = (over = {}, environment = 'staging') => releaseSharedPreconditionFailures(KEY, { ...base, ...over }, TEXT, { environment });
  assert.deepEqual(pre(), []);
  assert.deepEqual(pre({}, 'production'), []);
  assert.deepEqual(pre({ prerequisites_missing: ['column public.claims.loss_date'] }), ['prerequisites_present']);
  for (const rel of WRITES) assert.deepEqual(pre({ definer: { ...base.definer, [rel]: false } }), ['definer_can_write_relations'], rel);
});

test('PostgreSQL 16: SQL 207 through the executor: the absent state as derived, the pending pin, drift and an unwritable table cannot apply, one apply writes no row, then already in place', { timeout: 600000 }, async (t) => {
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
  const fx = await releaseFixture(pg, 'pg-sql207-exec-', 32070, { extra: EXTRA });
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
    const rows = async () => (await admin.query(
      `SELECT (SELECT md5(COALESCE(string_agg(c::text, '|' ORDER BY c.id), '')) FROM public.claimtitan_connections c) AS connections,
              (SELECT md5(COALESCE(string_agg(l::text, '|' ORDER BY l.id), '')) FROM public.claimtitan_claim_links l) AS links,
              (SELECT md5(COALESCE(string_agg(k::text, '|' ORDER BY k.id), '')) FROM public.claims k) AS claims`)).rows[0];
    await admin.query(`
      UPDATE public.claims SET claim_number = 'CLM-207', policyholder_name = 'Old Name' WHERE id = '66666666-6666-4666-8666-666666666666';
      INSERT INTO public.claimtitan_connections (id, tenant_id, team_id, team_name, ct_user_id, ct_user_email, connected_by)
        VALUES ('c2070000-0000-4000-8000-0000000000e1', '11111111-1111-4111-8111-111111111111', 4071, 'Acme', 91, 'owner@acme.example',
          'a1000000-0000-4000-8000-000000000001');
      INSERT INTO public.claimtitan_claim_links (tenant_id, connection_id, ct_claim_id, claim_id, match_method)
        VALUES ('11111111-1111-4111-8111-111111111111', 'c2070000-0000-4000-8000-0000000000e1', 207, '66666666-6666-4666-8666-666666666666', 'matched_claim_number');`);
    const before = await rows();

    const r = await inspect();
    assert.deepEqual(r.precondition_failures, [], JSON.stringify(r.release_sql_inspect));
    assert.deepEqual(r.release_sql_inspect.prerequisites_missing, []);
    assert.equal(r.already_applied, false);
    assert.equal(r.live_definition_sha256, ABSENT, 'the live pre-state equals the one derived from the files');
    // The committed staging pin is staging-authorized on this state: executable, preconditions met.
    assert.equal(r.pin_executable, true);
    assert.equal(r.apply_preconditions_met, true);
    // A pending pin cannot apply, even on exactly this pre-state (pend a copy of the committed pin).
    const pendingCopy = Object.freeze({ ...pendingPin(PINS[KEY]), expected_live_definition_sha256: ABSENT });
    assert.equal((await handlerFor(connect, { pins: { [KEY]: pendingCopy } })(releaseEvent({ pin: pendingCopy }))).ok, false);
    assert.equal((await admin.query(`SELECT to_regprocedure('${FN}') AS f, to_regclass('${TABLE}') AS t`)).rows[0].f, null);
    // Drift between the recorded pre-state and the apply refuses.
    assert.equal((await apply('f'.repeat(64))).code, CODES.DEPLOYMENT_COLLISION);
    // A table the function writes or reads, owned by another role (past RLS), refuses.
    await admin.query('CREATE ROLE other_owner_sql207 NOLOGIN');
    for (const rel of WRITES) {
      await admin.query(`ALTER TABLE ${rel} OWNER TO other_owner_sql207`);
      try {
        const blocked = await inspect();
        assert.ok(blocked.precondition_failures.includes('definer_can_write_relations'), `${rel} ${JSON.stringify(blocked.precondition_failures)}`);
      } finally {
        await admin.query(`ALTER TABLE ${rel} OWNER TO checksops_admin`);
      }
    }

    const applied = await apply(ABSENT);
    assert.equal(applied.ok, true, JSON.stringify(applied));
    assert.equal(applied.details.receipt.before_hash, ABSENT);
    assert.equal(applied.details.receipt.after_hash, PINS[KEY].intended_replacement_sha256);
    assert.deepEqual(await rows(), before);
    assert.equal((await admin.query(`SELECT count(*)::int AS n FROM ${TABLE}`)).rows[0].n, 0);
    const after = await inspect();
    assert.equal(after.already_applied, true);
    assert.equal(after.live_definition_sha256, PINS[KEY].intended_replacement_sha256);
    for (const [role, allowed] of [['checksops', true], ['authenticated', false], ['anon', false]]) {
      assert.equal((await admin.query(`SELECT has_function_privilege($1, $2, 'EXECUTE') AS a`, [role, FN])).rows[0].a, allowed, role);
    }
    for (const [role, privilege, allowed] of [['checksops', 'SELECT', true], ['authenticated', 'SELECT', true], ['checksops', 'INSERT', false], ['authenticated', 'UPDATE', false], ['anon', 'SELECT', false]]) {
      assert.equal((await admin.query(`SELECT has_table_privilege($1, $2, $3) AS a`, [role, TABLE, privilege])).rows[0].a, allowed, `${role} ${privilege}`);
    }
    // The API login with no app identity (as the scheduled job) updates the linked claim; rolled back here.
    const api = await connectAs('checksops');
    try {
      await api.query('BEGIN');
      const res = (await api.query('SELECT public.aws_claimtitan_claim_refresh_apply($1::uuid, $2::bigint, $3::timestamptz, $4::jsonb) AS r',
        ['c2070000-0000-4000-8000-0000000000e1', 207, '2026-12-22T10:00:00Z', JSON.stringify({ policyholder_name: 'New Name' })])).rows[0].r;
      assert.deepEqual(res, { status: 'updated', changed: ['policyholder_name'] });
      await api.query('ROLLBACK');
    } finally {
      await api.end();
    }
    assert.deepEqual(await rows(), before);
    // A second apply: refused, the database already past the pinned pre-state.
    assert.notEqual((await apply(ABSENT)).ok, true);
    // A drifted grant is not intended.
    await admin.query(`GRANT EXECUTE ON FUNCTION ${FN} TO authenticated`);
    try {
      assert.equal((await inspect()).already_applied, false);
    } finally {
      await admin.query(`REVOKE EXECUTE ON FUNCTION ${FN} FROM authenticated`);
    }
    await admin.query(`GRANT INSERT ON ${TABLE} TO checksops`);
    try {
      assert.equal((await inspect()).already_applied, false);
    } finally {
      await admin.query(`REVOKE INSERT ON ${TABLE} FROM checksops`);
    }
    // Re-running the reviewed bytes is a no-op on the fingerprint and on the rows.
    await asOwner(TEXT);
    assert.equal((await inspect()).live_definition_sha256, PINS[KEY].intended_replacement_sha256);
    assert.deepEqual(await rows(), before);
  } finally {
    await fx.close();
  }
});
