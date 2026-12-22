/**
 * SQL 205 (aws/workflows/sql/205_claimtitan_refresh_reads.sql) in the staging guarded executor, on the release engine
 * shared with SQL 90-204 (scripts/deployment-guard/lib/release-sql-state.mjs). Owner 2026-12-21: "Start claim refresh",
 * the design docs/CLAIMTITAN_CLAIM_REFRESH_DESIGN.md ("Accept R1-R6 and merge"), then "Add SQL 205 first": the
 * scheduled claimtitan-sync job runs as checksops with no app identity, and RLS hides claims and SQL 202's tables from
 * it. release-sql90-97-executor.test.mjs runs what every release key shares (SQL 205 included); this file covers what is
 * new:
 *
 *   - the pin: staging-authorized (wave 97) from staging read-live run 50877575769, code-derived, selectable, packed, in step with the applied and retired production pin; the pinned commit
 *     authored the bytes; no predecessor, supersedes nothing; nothing names it;
 *   - the file and spec: two read-only checksops-only SECURITY DEFINER functions (STABLE, search_path public,
 *     row_security off) with SQL 173's ownership rule and the normalization of claimtitan.mjs's CLAIMTITAN_CANDIDATES_SQL;
 *     no other release migration touches them; the absent and intended states derived;
 *   - on PostgreSQL 16 through the executor: the absent state read back as derived; a pending pin, drift and a table
 *     unreadable past RLS cannot apply; one apply reaches the intended fingerprint and writes no row, then is refused as
 *     already in place; a drifted grant is not intended; a re-run of the bytes keeps the fingerprint.
 * The behavior is aws/tests/sql205-claimtitan-refresh-reads-pg.test.mjs.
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
  AUTHORIZED_SQL205_CLAIMTITAN_REFRESH_READS,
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
import { SQL205_SCHEMA } from './helpers/sql205-claimtitan-refresh-schema.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '../..');
const NOW = '2026-12-21T18:00:00.000Z';
const KEY = 'sql205';
const CONNECTIONS_FN = 'public.aws_claimtitan_refresh_connections(integer)';
const CANDIDATES_FN = 'public.aws_claimtitan_refresh_candidates(uuid, text[])';
const FNS = [CONNECTIONS_FN, CANDIDATES_FN];
const ACL = ['checksops EXECUTE', 'owner EXECUTE'];
const READS = ['public.claims', 'public.check_intake_items', 'public.claimtitan_connections', 'public.claimtitan_claim_links'];
const REVOKES = ['PUBLIC EXECUTE', 'anon EXECUTE', 'authenticated EXECUTE', 'service_role EXECUTE'];
const CONNECTIONS_RESULT = 'TABLE(connection_id uuid, tenant_id uuid, team_id bigint, refresh_cursor timestamp with time zone, last_refresh_at timestamp with time zone, catch_up boolean)';
const sha = (text) => createHash('sha256').update(text).digest('hex');
const TEXT = fs.readFileSync(path.join(ROOT, PINS[KEY].filename), 'utf8');
/** Both functions absent: the pre-state both databases are expected to have. */
const ABSENT = releaseStateHash(KEY, {});
const FILES = Object.freeze(Object.fromEntries(RELEASE_SQL_KEYS.map((key) => [key, path.join(ROOT, PINS[key].filename)])));
const READ_ONLY_STATEMENT_RE = /^\s*(SELECT|WITH|SAVEPOINT|RELEASE|ROLLBACK|BEGIN READ ONLY)\b/i;
const productionPin = () => JSON.parse(fs.readFileSync(path.join(ROOT, RELEASE_SQL_SPECS[KEY].production_pin_rel), 'utf8'));
const norm = (text) => text.replace(/\s+/g, ' ').replace(/\( /g, '(').replace(/ \)/g, ')').trim();

// The claims columns and RLS the restored database has, and SQL 202's reviewed file (helpers/sql205-claimtitan-refresh-schema.mjs).
const EXTRA = [...SQL205_SCHEMA];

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
    expiry: '2026-12-21T19:00:00.000Z',
    function_name: 'checksops-staging-guarded-sql-executor',
    build_timestamp: NOW,
    ...rest,
  };
  event.preflight_live_fingerprint = authorizationFingerprint(event);
  return event;
}
const inspectEvent = () => releaseEvent({ action: 'inspect', expected_live_definition_sha256: READ_LIVE_EXPECTED_SENTINEL });

function handlerFor(connect, { pins = {} } = {}) {
  process.env.SQL_EXECUTOR_CONSUMED_PATH = path.join(os.tmpdir(), `sql205-exec-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.json`);
  process.env.EXECUTOR_IDENTITY = 'checksops-staging-guarded-sql-executor';
  return createHandler({ connect, now: () => Date.parse(NOW), releaseSqlFiles: FILES, releaseSqlPins: { ...PINS, ...pins } });
}

test('pin: SQL 205 staging-authorized from its read-live, code-derived, selectable, packed, in step with the applied and retired production pin; no predecessor; the derived pre-state', () => {
  const pin = PINS[KEY];
  const spec = RELEASE_SQL_SPECS[KEY];
  const packed = Object.fromEntries(EXECUTOR_PACK_MEMBERS);
  const workflow = fs.readFileSync(path.join(ROOT, '.github/workflows/guarded-staging-sql-executor.yml'), 'utf8');
  assert.equal(AUTHORIZED_SQL205_CLAIMTITAN_REFRESH_READS, pin);
  assert.equal(pin.filename, 'aws/workflows/sql/205_claimtitan_refresh_reads.sql');
  assert.equal(pin.migration_id, '205_claimtitan_refresh_reads');
  assert.equal(spec.choice, 'sql205-claimtitan-refresh-reads');
  assert.doesNotMatch(spec.choice, /production/);
  assert.equal(sha(TEXT), pin.source_sha256);
  // Staging apply authorized (owner approved 2026-12-21) from staging read-live run 50877575769: already_applied false,
  // precondition_failures []. It read the derived absent pre-state.
  assertStagingPinState(assert, KEY, pin);
  assert.equal(pin.execute, true);
  assert.equal(pin.authorization, 'Owner approved 2026-12-21: staging apply (wave 97) from staging read-live run 50877575769');
  assert.equal(pin.expected_live_definition_sha256, ABSENT);
  assert.equal(pin.expected_live_definition_sha256, '3580d0c47ae9a21f68ff655791d166968c93538dda08a17bf32159bb86eb470f');
  assert.equal(releaseIntendedHash(KEY, TEXT), pin.intended_replacement_sha256);
  assert.notEqual(ABSENT, pin.intended_replacement_sha256);
  assert.ok(RELEASE_STAGING_SQL_KEYS.includes(KEY));
  // The runbook names the absent and intended states (derived here), the intended fingerprint and the source.
  const runbook = fs.readFileSync(path.join(ROOT, 'ops/production-sql-205-apply.md'), 'utf8');
  for (const value of [ABSENT, pin.intended_replacement_sha256, pin.source_sha256]) assert.ok(runbook.includes(value), value);
  assert.ok(runbook.includes(`\`\`\`\n${releaseStateText(KEY, releaseIntendedState(KEY, TEXT))}\n\`\`\``));
  assert.ok(runbook.includes(`\`\`\`\n${releaseStateText(KEY, {})}\n\`\`\``));
  assert.ok(runbook.includes("**Status:** applied in staging (wave 97, 2026-12-21, apply run 50885773000); staging acceptance: the staging apply under the owner's run approval; production pin execute-authorized on production's own pre-state (read-only inspect SSM `85e03acb-d1b1-45e2-88c9-b0377a6752a9`, 2026-12-21) by the owner-approved pin change; applied to production (2026-12-21); the production pin is retired (`execute: false`)."));
  assert.ok(AUTHORIZED_STAGING_SQL.includes(pin));
  assert.equal(resolveAuthorizedMigration({ filename: pin.filename }), pin);
  assert.equal(MIGRATIONS[spec.choice], pin);
  assert.equal(packed[pin.filename], `sql/${path.basename(pin.filename)}`);
  assert.equal(packed['scripts/deployment-guard/lib/release-sql-state.mjs'], 'lib/release-sql-state.mjs');
  assert.equal(packed['scripts/deployment-guard/lib/release-sql-specs.mjs'], 'lib/release-sql-specs.mjs');
  assert.match(workflow, new RegExp(`- ${spec.choice}\\n`));
  assert.match(workflow, /node --test aws\/tests\/release-sql205-executor\.test\.mjs/);
  assert.deepEqual([...pin.function_identities], FNS);
  assert.deepEqual(spec.functions.map((f) => f.identity), FNS);
  assert.deepEqual(spec.predecessors, []);
  for (const absent of ['supersedes', 'runs_before', 'refuse_after', 'production_only', 'production_noop']) assert.equal(spec[absent], undefined, absent);
  assert.deepEqual(RELEASE_SQL_KEYS.filter((key) => (RELEASE_SQL_SPECS[key].supersedes || []).includes(KEY)
    || (RELEASE_SQL_SPECS[key].refuse_after || []).some((m) => m.key === KEY)
    || (RELEASE_SQL_SPECS[key].predecessors || []).includes(KEY)), []);
  for (const key of RELEASE_SQL_KEYS.filter((k) => k !== KEY)) {
    assert.ok(!(RELEASE_SQL_SPECS[key].functions || []).some((f) => FNS.includes(f.identity)), key);
  }
  const prod = productionPin();
  assert.equal(prod.migration, KEY);
  assert.equal(prod.intended_replacement_sha256, pin.intended_replacement_sha256);
  assert.equal(prod.intended_post_state.fingerprint, pin.intended_replacement_sha256);
  assert.equal(prod.staging_pin_commit, pin.commit);
  assert.equal(prod.source_sha256, pin.source_sha256);
  assert.deepEqual(prod.function_identities, [...pin.function_identities]);
  assert.deepEqual(prod.predecessors, []);
  // Production pin execute-authorized (owner-approved pin change of 2026-12-21) on the staging apply. Its pre-state is
  // production's own (read-only inspect SSM 85e03acb): the two functions absent, the same as the staging pin's.
  // Then applied 2026-12-21 (the owner's "Apply SQL 205 now" for that run) and retired.
  assert.equal(prod.execute, false);
  assert.match(prod.authorization, /^Applied to production on 2026-12-21; execute is false again/);
  assert.equal(prod.applied.result, 'applied');
  assert.equal(prod.authorization_phrase, 'READ_CLAIMTITAN_REFRESH');
  assert.equal(prod.expected_live_definition_sha256, prod.production_inspect.live_definition_sha256);
  assert.equal(prod.expected_live_definition_sha256, ABSENT);
  assert.equal(prod.expected_live_definition_sha256, pin.expected_live_definition_sha256);
  assert.notEqual(prod.expected_live_definition_sha256, pin.intended_replacement_sha256);
  assert.equal(prod.production_inspect.status, 'recorded');
  assert.equal(prod.staging_acceptance.ok, true);
  assert.equal(prod.staging_acceptance.reference, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/50885773000');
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

test('reviewed file and spec: two read-only checksops-only DEFINER functions, SQL 173\'s ownership rule and claimtitan.mjs\'s normalization, catch_up and the bounds', () => {
  assert.equal(releaseSqlExecutableText(KEY, TEXT), TEXT);
  const defs = releaseFunctionDefinitions(TEXT);
  assert.deepEqual(Object.keys(defs), ['aws_claimtitan_refresh_connections', 'aws_claimtitan_refresh_candidates']);
  const conns = defs.aws_claimtitan_refresh_connections;
  const cands = defs.aws_claimtitan_refresh_candidates;
  assert.deepEqual([conns.language, cands.language], ['sql', 'plpgsql']);
  for (const fn of [conns, cands]) {
    assert.equal(fn.security_definer, true);
    assert.equal(fn.volatility, 's');
    assert.deepEqual([...fn.config].sort(), ['row_security=off', 'search_path=public']);
    // Read only: no write of any kind in the body.
    assert.doesNotMatch(fn.prosrc, /\b(INSERT\s+INTO|UPDATE\s+public|DELETE\s+FROM|TRUNCATE|PERFORM\s+set_config|FOR\s+UPDATE)\b/i);
    // SQL 173's ownership rule and claimtitan.mjs's normalization.
    assert.match(fn.prosrc, /lower\(regexp_replace\(coalesce\((k|c)\.claim_number, ''\), '\[\[:space:\]-\]', '', 'g'\)\)/);
    assert.match(fn.prosrc, /org_id IS NULL AND EXISTS \(\n\s+SELECT 1 FROM public\.check_intake_items i WHERE i\.claim_id = (k|c)\.id AND i\.tenant_id = /);
  }
  assert.equal(cands.result, 'jsonb');
  // The same normalization and ownership rule as the Import button's query (which reads claim_number through to_jsonb so
  // that it runs before the column exists; SQL 205 requires the column).
  const api = fs.readFileSync(path.join(ROOT, 'aws/functions/api/claimtitan.mjs'), 'utf8');
  assert.ok(api.includes("lower(regexp_replace(coalesce(to_jsonb(c)->>'claim_number', ''), '[[:space:]-]', '', 'g'))"));
  assert.match(api, /c\.org_id IS NULL AND EXISTS \(\s*SELECT 1 FROM public\.check_intake_items i WHERE i\.claim_id = c\.id AND i\.tenant_id = \$1/);
  // Connections: active only, never refreshed first, the limit clamped to 1-50 (NULL 10), catch_up with a 10 minute margin.
  assert.match(conns.prosrc, /WHERE c\.status = 'active'\n\s+ORDER BY c\.last_refresh_at ASC NULLS FIRST, c\.id\n\s+LIMIT LEAST\(GREATEST\(COALESCE\(p_limit, 10\), 1\), 50\)/);
  assert.match(conns.prosrc, /\(c\.last_refresh_at IS NULL OR EXISTS \(/);
  assert.match(conns.prosrc, /AND k\.created_at >= c\.last_refresh_at - interval '10 minutes'/);
  assert.match(conns.prosrc, /SELECT 1 FROM public\.claimtitan_claim_links l WHERE l\.connection_id = c\.id AND l\.claim_id = k\.id/);
  // Candidates: the bounds first, then an active connection only, then links and claims; nothing else returned.
  const order = ["'claimtitan_invalid: numbers'", "c.status = 'active'", 'RETURN NULL;', "'links'", "'candidates'"].map((s) => cands.prosrc.indexOf(s));
  assert.deepEqual([...order].sort((a, b) => a - b), order);
  assert.ok(order.every((i) => i > 0));
  assert.match(cands.prosrc, /IF pg_catalog\.cardinality\(v_numbers\) > 500\n\s+OR EXISTS \(SELECT 1 FROM unnest\(v_numbers\) AS n\(v\) WHERE n\.v IS NULL OR length\(n\.v\) NOT BETWEEN 1 AND 100\) THEN/);
  assert.match(cands.prosrc, /jsonb_build_object\('ct_claim_id', l\.ct_claim_id, 'claim_id', l\.claim_id,\n\s+'match_method', l\.match_method, 'stale', l\.stale\)/);
  assert.match(cands.prosrc, /jsonb_build_object\('id', k\.id, 'claim_number', k\.claim_number, 'normalized', k\.normalized\)/);
  assert.equal([...cands.prosrc.matchAll(/jsonb_build_object\(/g)].length, 3);
  // EXECUTE: PUBLIC revoked, the API roles revoked in a DO block, checksops only.
  const bare = TEXT.replace(/--[^\n]*/g, '');
  assert.deepEqual([...bare.replace(/\$([A-Za-z0-9_]*)\$[\s\S]*?\$\1\$/g, '').matchAll(/\b(GRANT|REVOKE)\s+[^;]+;/g)].map((m) => m[0]), [
    `REVOKE ALL ON FUNCTION ${CONNECTIONS_FN} FROM PUBLIC;`,
    `REVOKE ALL ON FUNCTION ${CANDIDATES_FN} FROM PUBLIC;`,
    `GRANT EXECUTE ON FUNCTION ${CONNECTIONS_FN} TO checksops;`,
    `GRANT EXECUTE ON FUNCTION ${CANDIDATES_FN} TO checksops;`,
  ]);
  assert.match(TEXT, /FOREACH v_role IN ARRAY ARRAY\['anon', 'authenticated', 'service_role'\] LOOP/);
  for (const code55000 of ['sql205_prerequisite_missing', 'sql205_definer_cannot_read']) {
    assert.match(TEXT, new RegExp(`RAISE EXCEPTION '${code55000}`), code55000);
  }
  assert.match(TEXT, /RAISE NOTICE 'sql205_already_current';/);
  assert.match(TEXT, /NOT APPLIED\. Apply only through the guarded SQL path/);
  for (const words of ['"Start claim refresh"', '"Accept R1-R6', '"Add SQL 205 first"']) assert.ok(TEXT.includes(words), words);
  assert.match(TEXT, /COMMENT ON FUNCTION public\.aws_claimtitan_refresh_connections\(integer\) IS\n {2}'SQL 205: /);
  assert.match(TEXT, /COMMENT ON FUNCTION public\.aws_claimtitan_refresh_candidates\(uuid, text\[\]\) IS\n {2}'SQL 205: /);
  // No tenant id, user id or email in the file.
  assert.doesNotMatch(TEXT, /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
  assert.doesNotMatch(TEXT, /@[a-z0-9-]+\./i);
  const spec = RELEASE_SQL_SPECS[KEY];
  assert.deepEqual(spec.functions, [
    { identity: CONNECTIONS_FN, result: CONNECTIONS_RESULT, acl: ACL, revokes: REVOKES },
    { identity: CANDIDATES_FN, acl: ACL, revokes: REVOKES },
  ]);
  for (const name of spec.prerequisites) {
    const column = name.match(/^column public\.(\w+)\.(\w+)$/);
    assert.ok(TEXT.includes(column ? `('${column[1]}', '${column[2]}')` : `('${name}'`), name);
  }
  assert.deepEqual(spec.definer_writes, READS);
  assert.match(TEXT, /WHERE t\.oid IN \('public\.claims'::regclass, 'public\.check_intake_items'::regclass,\n\s+'public\.claimtitan_connections'::regclass, 'public\.claimtitan_claim_links'::regclass\)/);
  for (const kind of ['tables', 'policies', 'table_privileges', 'column_acl', 'acl_functions', 'dropped_functions', 'views', 'indexes', 'added_columns', 'constraints', 'triggers', 'altered_relations', 'render', 'dropped_policies', 'counts', 'extra_preconditions']) {
    assert.equal(spec[kind], undefined, kind);
  }
  const scope = releaseUnrelatedScope(KEY);
  assert.deepEqual(scope.skip_functions, FNS);
  for (const field of ['skip_relations', 'skip_columns', 'skip_constraints', 'skip_not_null_columns', 'skip_policies', 'skip_triggers', 'skip_views', 'skip_indexes']) {
    assert.deepEqual(scope[field], [], field);
  }
  const intended = releaseIntendedState(KEY, TEXT);
  assert.equal(intended.functions[CONNECTIONS_FN].result, CONNECTIONS_RESULT);
  assert.equal(intended.functions[CANDIDATES_FN].result, 'jsonb');
  for (const fn of FNS) assert.deepEqual(intended.functions[fn].acl, ACL);
  const text = releaseStateText(KEY, intended);
  assert.equal(text.split('\n').length, 3);
  assert.match(text, /^release sql205 v1\nfunction public\.aws_claimtitan_refresh_connections\(integer\): lang=sql vol=s parallel=u secdef=true result=TABLE\(connection_id uuid, tenant_id uuid, team_id bigint, refresh_cursor timestamp with time zone, last_refresh_at timestamp with time zone, catch_up boolean\) config=row_security=off;search_path=public prosrc=[0-9a-f]{64} acl=checksops EXECUTE;owner EXECUTE\nfunction public\.aws_claimtitan_refresh_candidates\(uuid, text\[\]\): lang=plpgsql vol=s parallel=u secdef=true result=jsonb config=row_security=off;search_path=public prosrc=[0-9a-f]{64} acl=checksops EXECUTE;owner EXECUTE$/);
  assert.equal(sha(text), PINS[KEY].intended_replacement_sha256);
  assert.equal(releaseStateText(KEY, {}), `release sql205 v1\nfunction ${CONNECTIONS_FN}: absent\nfunction ${CANDIDATES_FN}: absent`);
  // Pre-conditions.
  const base = {
    prerequisites_missing: [], predecessors_applied: true, successors_applied: [], dropped_function_callers: [],
    definer: Object.fromEntries(READS.map((rel) => [rel, true])),
  };
  const pre = (over = {}, environment = 'staging') => releaseSharedPreconditionFailures(KEY, { ...base, ...over }, TEXT, { environment });
  assert.deepEqual(pre(), []);
  assert.deepEqual(pre({}, 'production'), []);
  assert.deepEqual(pre({ prerequisites_missing: ['column public.claims.created_at'] }), ['prerequisites_present']);
  for (const rel of READS) assert.deepEqual(pre({ definer: { ...base.definer, [rel]: false } }), ['definer_can_write_relations'], rel);
  const fnRow = (fn, over) => ({
    functions: {
      ...Object.fromEntries(FNS.map((f) => [f, { ...intended.functions[f], owner_is_login: true }])),
      [fn]: { ...intended.functions[fn], owner_is_login: true, ...over },
    },
  });
  for (const fn of FNS) {
    assert.deepEqual(pre(fnRow(fn, {})), [], fn);
    assert.deepEqual(pre(fnRow(fn, { owner_is_login: false })), ['functions_owned_by_login'], fn);
    assert.deepEqual(pre(fnRow(fn, { acl: [...ACL, 'other_role EXECUTE'] })), ['function_acl_replaceable'], fn);
    assert.deepEqual(pre(fnRow(fn, { result: 'text' })), ['function_results_match'], fn);
  }
});

test('PostgreSQL 16: SQL 205 through the executor: the absent state as derived, a pending pin, drift and an unreadable table cannot apply, one apply writes no row, then already in place', { timeout: 600000 }, async (t) => {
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
  const fx = await releaseFixture(pg, 'pg-sql205-exec-', 64530, { extra: EXTRA });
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
      UPDATE public.claims SET claim_number = 'CLM-205' WHERE id = '66666666-6666-4666-8666-666666666666';
      INSERT INTO public.claimtitan_connections (id, tenant_id, team_id, team_name, ct_user_id, ct_user_email, connected_by)
        VALUES ('c2050000-0000-4000-8000-0000000000e1', '11111111-1111-4111-8111-111111111111', 4051, 'Acme', 91, 'owner@acme.example',
          'a1000000-0000-4000-8000-000000000001');`);
    const before = await rows();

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
    for (const fn of FNS) assert.equal((await admin.query(`SELECT to_regprocedure('${fn}') AS f`)).rows[0].f, null, fn);
    // Drift between the recorded pre-state and the apply refuses.
    assert.equal((await apply('f'.repeat(64))).code, CODES.DEPLOYMENT_COLLISION);
    // A table the function reads, owned by another role (unreadable past RLS), refuses.
    await admin.query('CREATE ROLE other_owner_sql205 NOLOGIN');
    for (const rel of READS) {
      await admin.query(`ALTER TABLE ${rel} OWNER TO other_owner_sql205`);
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
    const after = await inspect();
    assert.equal(after.already_applied, true);
    assert.equal(after.live_definition_sha256, PINS[KEY].intended_replacement_sha256);
    assert.deepEqual(after.release_sql_inspect.functions.map((row) => row.state), ['intended', 'intended']);
    assert.deepEqual(after.release_sql_inspect.function_acl.map((row) => row.acl), [ACL, ACL]);
    assert.equal((await admin.query('SELECT pg_get_function_result($1::regprocedure) AS r', [CONNECTIONS_FN])).rows[0].r, CONNECTIONS_RESULT);
    assert.equal((await admin.query('SELECT pg_get_function_result($1::regprocedure) AS r', [CANDIDATES_FN])).rows[0].r, 'jsonb');
    for (const fn of FNS) {
      for (const [role, allowed] of [['checksops', true], ['authenticated', false], ['anon', false]]) {
        assert.equal((await admin.query(`SELECT has_function_privilege($1, $2, 'EXECUTE') AS a`, [role, fn])).rows[0].a, allowed, `${role} ${fn}`);
      }
    }
    // The API login with no app identity (as the scheduled job) reads the connection and the claim by its number.
    const api = await connectAs('checksops');
    try {
      await api.query('BEGIN');
      const due = (await api.query('SELECT connection_id::text AS id, catch_up FROM public.aws_claimtitan_refresh_connections(10)')).rows;
      assert.deepEqual(due, [{ id: 'c2050000-0000-4000-8000-0000000000e1', catch_up: true }]);
      const res = (await api.query('SELECT public.aws_claimtitan_refresh_candidates($1::uuid, $2::text[]) AS r',
        ['c2050000-0000-4000-8000-0000000000e1', ['clm205']])).rows[0].r;
      assert.deepEqual(res, { links: [], candidates: [{ id: '66666666-6666-4666-8666-666666666666', claim_number: 'CLM-205', normalized: 'clm205' }] });
      await api.query('ROLLBACK');
    } finally {
      await api.end();
    }
    // A second apply: refused, the database already past the pinned pre-state.
    assert.notEqual((await apply(ABSENT)).ok, true);
    // A drifted grant is not intended.
    await admin.query(`GRANT EXECUTE ON FUNCTION ${CANDIDATES_FN} TO authenticated`);
    try {
      assert.equal((await inspect()).already_applied, false);
    } finally {
      await admin.query(`REVOKE EXECUTE ON FUNCTION ${CANDIDATES_FN} FROM authenticated`);
    }
    // Re-running the reviewed bytes is a no-op on the fingerprint and on the rows.
    await asOwner(TEXT);
    assert.equal((await inspect()).live_definition_sha256, PINS[KEY].intended_replacement_sha256);
    assert.deepEqual(await rows(), before);
  } finally {
    await fx.close();
  }
});
