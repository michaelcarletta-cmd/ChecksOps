/**
 * SQL 178 (aws/workflows/sql/178_partner_shared_check_messages.sql) through the guarded staging SQL executor:
 *   - the staging pin is execute-authorized (wave 70) from staging read-live run 47343411748, code-derived from the file bytes, selectable,
 *     packed and in step with the production pin (applied 2026-12-04 from production's own pre-state, retired); no predecessor, nothing supersedes or names it;
 *   - the reviewed file and spec: the prerequisite block, one DROP/CREATE of a permissive INSERT policy and its
 *     comment; the state texts (absent, intended) the runbook shows;
 *   - on PostgreSQL 16 (helpers/sql178-shared-check-messages-schema.mjs, owned by checksops_admin): the read-live reads
 *     the derived absent state, read-only; RLS off or a sender column of another type is seen read-only and refuses;
 *     a pending pin and drift cannot apply; one apply reaches the intended fingerprint, the other policies unchanged,
 *     then is refused as already in place.
 * Who may post after the apply is aws/tests/sql178-partner-shared-check-messages-pg.test.mjs.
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
  AUTHORIZED_SQL178_PARTNER_SHARED_CHECK_MESSAGES,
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
import { pgSkipReason, startPg } from './helpers/stakeholder-policies-pg.mjs';
import { SCHEMA } from './helpers/sql178-shared-check-messages-schema.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '../..');
const NOW = '2026-12-04T12:00:00.000Z';
const KEY = 'sql178';
const TABLE = 'public.shared_check_messages';
const POLICY = 'aws_partner_insert_shared_check_messages';
const POLICY_KEY = `${TABLE} ${POLICY}`;
const WITH_CHECK = '((sender_user_id = auth.uid()) AND public.aws_can_write_tenant(sender_tenant_id) AND (EXISTS ( SELECT 1 FROM public.shared_checks sc WHERE ((sc.check_id = shared_check_messages.check_id) AND (sc.revoked_at IS NULL) AND ((shared_check_messages.sender_tenant_id = sc.source_tenant_id) OR (shared_check_messages.sender_tenant_id = sc.target_tenant_id))))))';
const COMMENT = 'SQL 178: a member of a company on an unrevoked share of the check (source or target) adds its own message, as that company. INSERT only; UPDATE and DELETE stay owner-only (aws_write_shared_check_messages).';
const COUNTS = ['shared_check_messages_rls_enabled', 'shared_check_messages_sender_columns_uuid'];
const sha = (text) => createHash('sha256').update(text).digest('hex');
const TEXT = fs.readFileSync(path.join(ROOT, PINS[KEY].filename), 'utf8');
/** The policy absent: the pre-state both databases are expected to have. */
const ABSENT = releaseStateHash(KEY, {});
const FILES = Object.freeze(Object.fromEntries(RELEASE_SQL_KEYS.map((key) => [key, path.join(ROOT, PINS[key].filename)])));
const READ_ONLY_STATEMENT_RE = /^\s*(SELECT|WITH|SAVEPOINT|RELEASE|ROLLBACK|BEGIN READ ONLY)\b/i;
const productionPin = () => JSON.parse(fs.readFileSync(path.join(ROOT, RELEASE_SQL_SPECS[KEY].production_pin_rel), 'utf8'));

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
    expiry: '2026-12-04T13:00:00.000Z',
    function_name: 'checksops-staging-guarded-sql-executor',
    build_timestamp: NOW,
    ...rest,
  };
  event.preflight_live_fingerprint = authorizationFingerprint(event);
  return event;
}
const inspectEvent = () => releaseEvent({ action: 'inspect', expected_live_definition_sha256: READ_LIVE_EXPECTED_SENTINEL });

function handlerFor(connect, { pins = {} } = {}) {
  process.env.SQL_EXECUTOR_CONSUMED_PATH = path.join(os.tmpdir(), `sql178-exec-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.json`);
  process.env.EXECUTOR_IDENTITY = 'checksops-staging-guarded-sql-executor';
  return createHandler({ connect, now: () => Date.parse(NOW), releaseSqlFiles: FILES, releaseSqlPins: { ...PINS, ...pins } });
}

test('pin: SQL 178 staging-authorized from its read-live, code-derived, selectable, packed, in step with the applied and retired production pin; no predecessor, supersedes nothing; nothing names it', () => {
  const pin = PINS[KEY];
  const spec = RELEASE_SQL_SPECS[KEY];
  const packed = Object.fromEntries(EXECUTOR_PACK_MEMBERS);
  const workflow = fs.readFileSync(path.join(ROOT, '.github/workflows/guarded-staging-sql-executor.yml'), 'utf8');
  assert.equal(AUTHORIZED_SQL178_PARTNER_SHARED_CHECK_MESSAGES, pin);
  assert.equal(pin.filename, 'aws/workflows/sql/178_partner_shared_check_messages.sql');
  assert.equal(pin.migration_id, '178_partner_shared_check_messages');
  assert.equal(spec.choice, 'sql178-partner-shared-check-messages');
  assert.doesNotMatch(spec.choice, /production/);
  assert.equal(sha(TEXT), pin.source_sha256);
  // Staging apply authorized (owner approved 2026-12-04) from staging read-live run 47343411748: already_applied false,
  // precondition_failures [], predecessors {}. It read the derived pre-state (the policy absent).
  assertStagingPinState(assert, KEY, pin);
  assert.equal(pin.execute, true);
  assert.equal(pin.authorization, 'Owner approved 2026-12-04: staging apply (wave 70) from staging read-live run 47343411748');
  assert.equal(pin.expected_live_definition_sha256, ABSENT);
  assert.equal(pin.expected_live_definition_sha256, '2b528319daa5001c6cd56f179bcce73590d72ef074f9f5c7510951d649c737bd');
  assert.match(fs.readFileSync(path.join(ROOT, 'ops/production-sql-178-apply.md'), 'utf8'), /read-live \(2026-12-04\)\.\*\* Run 47343411748/);
  assert.equal(releaseIntendedHash(KEY, TEXT), pin.intended_replacement_sha256);
  assert.notEqual(ABSENT, pin.intended_replacement_sha256);
  assert.ok(RELEASE_STAGING_SQL_KEYS.includes(KEY));
  // The runbook names the absent and intended states (derived here), the intended fingerprint and the source.
  const runbook = fs.readFileSync(path.join(ROOT, 'ops/production-sql-178-apply.md'), 'utf8');
  for (const value of [ABSENT, pin.intended_replacement_sha256, pin.source_sha256]) assert.ok(runbook.includes(value), value);
  assert.ok(runbook.includes(`\`\`\`\n${releaseStateText(KEY, releaseIntendedState(KEY, TEXT))}\n\`\`\``));
  assert.ok(runbook.includes(`\`\`\`\n${releaseStateText(KEY, {})}\n\`\`\``));
  assert.match(runbook, /\*\*Status:\*\* applied in staging \(wave 70, 2026-12-04, apply run 47348466917\); staging acceptance: the staging apply under the owner's run approval \("SQL 178 staging apply"\); applied to production \(2026-12-04\); the production pin is retired \(`execute: false`\)\./);
  assert.ok(AUTHORIZED_STAGING_SQL.includes(pin));
  assert.equal(resolveAuthorizedMigration({ filename: pin.filename }), pin);
  assert.equal(MIGRATIONS[spec.choice], pin);
  assert.equal(packed[pin.filename], `sql/${path.basename(pin.filename)}`);
  assert.match(workflow, new RegExp(`- ${spec.choice}\\n`));
  assert.match(workflow, /node --test aws\/tests\/release-sql178-executor\.test\.mjs/);
  assert.deepEqual([...pin.function_identities], []);
  assert.deepEqual(spec.functions, []);
  assert.deepEqual(spec.predecessors, []);
  for (const absent of ['supersedes', 'runs_before', 'refuse_after', 'production_only', 'production_noop', 'dropped_policies', 'whole_tables']) {
    assert.equal(spec[absent], undefined, absent);
  }
  // Nothing supersedes, refuses after or depends on SQL 178; no other release key fingerprints a policy of the table.
  assert.deepEqual(RELEASE_SQL_KEYS.filter((key) => (RELEASE_SQL_SPECS[key].supersedes || []).includes(KEY)
    || (RELEASE_SQL_SPECS[key].refuse_after || []).some((m) => m.key === KEY)
    || (RELEASE_SQL_SPECS[key].predecessors || []).includes(KEY)), []);
  for (const key of RELEASE_SQL_KEYS.filter((k) => k !== KEY)) {
    const other = RELEASE_SQL_SPECS[key];
    assert.ok(![...(other.policies || []), ...(other.dropped_policies || [])].some((p) => p.table === TABLE), key);
    assert.ok(!(other.whole_tables || []).some((w) => w.table === TABLE), key);
    assert.ok(!JSON.stringify(other).includes(POLICY), key);
  }
  // No other SQL file names the policy.
  const sqlFiles = execFileSync('git', ['-C', ROOT, 'ls-files', 'aws/**/*.sql', 'supabase/migrations/*.sql'], { encoding: 'utf8' }).split('\n').filter(Boolean);
  for (const file of sqlFiles.filter((f) => f !== pin.filename)) {
    assert.ok(!fs.readFileSync(path.join(ROOT, file), 'utf8').includes(POLICY), file);
  }
  const prod = productionPin();
  assert.equal(prod.migration, KEY);
  assert.equal(prod.intended_replacement_sha256, pin.intended_replacement_sha256);
  assert.equal(prod.intended_post_state.fingerprint, pin.intended_replacement_sha256);
  assert.equal(prod.staging_pin_commit, pin.commit);
  assert.equal(prod.source_sha256, pin.source_sha256);
  assert.deepEqual(prod.function_identities, []);
  assert.deepEqual(prod.predecessors, []);
  // Production pin execute-authorized (owner-approved pin change of 2026-12-04) on the staging apply from the same pre-state. Its
  // pre-state is production's own (read-only inspect SSM 0e4f5679): the policy absent, equal to the staging pin's.
  // Then applied 2026-12-04 ("Run the SQL 178 production apply, ALLOW_PARTNER_MESSAGES") and retired.
  assert.equal(prod.execute, false);
  assert.match(prod.authorization, /^Applied to production on 2026-12-04; execute is false again/);
  assert.equal(prod.applied.result, 'applied');
  assert.equal(prod.authorization_phrase, 'ALLOW_PARTNER_MESSAGES');
  assert.equal(prod.expected_live_definition_sha256, prod.production_inspect.live_definition_sha256);
  assert.equal(prod.expected_live_definition_sha256, ABSENT);
  assert.equal(prod.expected_live_definition_sha256, pin.expected_live_definition_sha256);
  assert.notEqual(prod.expected_live_definition_sha256, pin.intended_replacement_sha256);
  assert.equal(prod.production_inspect.status, 'recorded');
  assert.equal(prod.staging_acceptance.ok, true);
  assert.equal(prod.staging_acceptance.reference, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/47348466917');
  assert.ok(prod.production_inspect.note.includes(ABSENT));
  assert.ok(prod.order_note.includes(ABSENT));
  assert.ok(prod.intended_post_state.note.includes(pin.intended_replacement_sha256));
  // The pinned commit authored the bytes.
  let bytes = null;
  try {
    bytes = execFileSync('git', ['-C', ROOT, 'show', `${pin.commit}:${pin.filename}`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  } catch {
    bytes = null;
  }
  if (bytes !== null) assert.equal(sha(bytes), pin.source_sha256, 'the pinned commit carries the pinned bytes');
});

test('reviewed file and spec: the prerequisite block, one permissive INSERT policy and its comment; another policy text, comment or command is another state', () => {
  assert.equal(releaseSqlExecutableText(KEY, TEXT), TEXT);
  assert.deepEqual(releaseFunctionDefinitions(TEXT), {});
  const code = TEXT.replace(/--[^\n]*/g, '');
  const statements = code.replace(/\$([A-Za-z0-9_]*)\$[\s\S]*?\$\1\$/g, '$$body$$').replace(/'(?:[^']|'')*'/g, "'s'")
    .split(';').map((s) => s.trim()).filter(Boolean);
  assert.deepEqual(statements.map((s) => s.replace(/\s+/g, ' ').replace(/\( /g, '(').replace(/ \)/g, ')')), [
    'DO $body$',
    `DROP POLICY IF EXISTS ${POLICY} ON ${TABLE}`,
    `CREATE POLICY ${POLICY} ON ${TABLE} FOR INSERT TO authenticated WITH CHECK (sender_user_id = auth.uid() AND public.aws_can_write_tenant(sender_tenant_id) AND EXISTS (SELECT 1 FROM public.shared_checks sc WHERE sc.check_id = shared_check_messages.check_id AND sc.revoked_at IS NULL AND shared_check_messages.sender_tenant_id IN (sc.source_tenant_id, sc.target_tenant_id)))`,
    `COMMENT ON POLICY ${POLICY} ON ${TABLE} IS 's'`,
  ]);
  assert.ok(TEXT.includes(`'${COMMENT}'`));
  assert.match(code, /RAISE EXCEPTION 'sql178_prerequisite_missing: /);
  assert.match(code, /RAISE EXCEPTION 'sql178_unexpected_policy: /);
  assert.match(code, /ERRCODE = '55000'/);
  for (const forbidden of [/\bGRANT\b/i, /\bREVOKE\b/i, /\bALTER\b/i, /\bTRUNCATE\b/i, /\bDELETE\b/, /\bUPDATE\b/, /\bINSERT INTO\b/i, /\bDISABLE\b/i, /\bCREATE (OR REPLACE )?FUNCTION\b/i, /\bCREATE TRIGGER\b/i, /\bFOR ALL\b/i]) {
    assert.doesNotMatch(statements.join(';'), forbidden, String(forbidden));
  }
  assert.match(TEXT, /NOT APPLIED\./);
  const spec = RELEASE_SQL_SPECS[KEY];
  assert.deepEqual(spec.render, { policy_comments: true });
  assert.deepEqual(spec.policies, [{ table: TABLE, name: POLICY, cmd: 'INSERT', roles: ['authenticated'], permissive: true, qual: null, with_check: WITH_CHECK, comment: COMMENT }]);
  assert.deepEqual(spec.altered_relations, [TABLE]);
  assert.deepEqual(spec.prerequisites, [
    TABLE, `column ${TABLE}.check_id`, `column ${TABLE}.sender_user_id`, `column ${TABLE}.sender_tenant_id`,
    'public.shared_checks', 'column public.shared_checks.check_id', 'column public.shared_checks.source_tenant_id',
    'column public.shared_checks.target_tenant_id', 'column public.shared_checks.revoked_at',
    'auth.uid()', 'public.aws_can_write_tenant(uuid)', 'role authenticated',
  ]);
  assert.deepEqual(spec.extra_preconditions, COUNTS);
  assert.deepEqual(Object.keys(spec.counts), COUNTS);
  const intended = releaseIntendedState(KEY, TEXT);
  assert.deepEqual(intended.policies, { [POLICY_KEY]: { exists: true, cmd: 'INSERT', permissive: true, roles: ['authenticated'], qual: null, with_check: WITH_CHECK, comment_sha256: sha(COMMENT) } });
  assert.equal(releaseStateText(KEY, intended), [
    'release sql178 v1',
    `policy ${POLICY_KEY}: cmd=INSERT permissive=true roles=authenticated qual=- with_check=${sha(WITH_CHECK)} comment=${sha(COMMENT)}`,
  ].join('\n'));
  assert.equal(releaseStateText(KEY, {}), ['release sql178 v1', `policy ${POLICY_KEY}: absent`].join('\n'));
  assert.equal(releaseIntendedHash(KEY, TEXT), PINS[KEY].intended_replacement_sha256);
  // Unrelated snapshot: only the new policy is skipped.
  const scope = releaseUnrelatedScope(KEY);
  assert.deepEqual(scope.skip_policies, [`${TABLE}.${POLICY}`]);
  for (const field of ['skip_relations', 'acl_relations', 'skip_columns', 'skip_constraints', 'skip_not_null_columns', 'skip_functions', 'skip_triggers', 'skip_views', 'skip_indexes']) {
    assert.deepEqual(scope[field], [], field);
  }
  // Another with_check, comment, command, role or a restrictive policy is another state.
  const p = intended.policies[POLICY_KEY];
  for (const other of [{ with_check: 'true' }, { comment_sha256: sha('other') }, { comment_sha256: null }, { cmd: 'ALL' }, { roles: ['public'] }, { permissive: false }, { qual: 'true' }]) {
    assert.notEqual(releaseStateHash(KEY, { policies: { [POLICY_KEY]: { ...p, ...other } } }), PINS[KEY].intended_replacement_sha256, JSON.stringify(other));
  }
  assert.equal(releaseStateHash(KEY, { policies: { [POLICY_KEY]: { exists: false } } }), ABSENT);
  // Pre-conditions: the table must be the login's and both counts must read 1.
  const base = { prerequisites_missing: [], predecessors_applied: true, successors_applied: [], dropped_function_callers: [], altered: { [TABLE]: { exists: true, owner_is_login: true } }, counts: Object.fromEntries(COUNTS.map((c) => [c, 1])) };
  const pre = (over = {}) => releaseSharedPreconditionFailures(KEY, { ...base, ...over }, TEXT);
  assert.deepEqual(pre(), []);
  assert.deepEqual(pre({ altered: { [TABLE]: { exists: true, owner_is_login: false } } }), ['altered_relations_owned_by_login']);
  for (const count of COUNTS) assert.deepEqual(pre({ counts: { ...base.counts, [count]: 0 } }), [count], count);
  assert.ok(pre({ prerequisites_missing: ['auth.uid()'] }).includes('prerequisites_present'));
  // Post-conditions: the intended fingerprint, the table still the login's.
  const pin = PINS[KEY];
  const owned = { altered: { [TABLE]: { exists: true, owner_is_login: true } }, ...intended };
  assert.deepEqual(releaseSharedPostconditionFailures(KEY, owned, { ...owned, live_definition_sha256: pin.intended_replacement_sha256 }, pin), []);
  assert.deepEqual(releaseSharedPostconditionFailures(KEY, owned, { ...owned, live_definition_sha256: 'f'.repeat(64) }, pin), ['intended_state']);
});

test('PostgreSQL 16: SQL 178 through the executor: the absent state as derived, read-only; RLS off or a non-uuid sender column refuse; a pending pin and drift cannot apply; one apply on the intended fingerprint, then refused as in place', { timeout: 600000 }, async (t) => {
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
  const server = startPg('pg-sql178-exec-', 47820);
  const clients = [];
  const connectAs = async (user) => {
    const client = new pg.Client({ host: server.host, port: server.port, user, database: 'postgres' });
    await client.connect();
    return client;
  };
  try {
    const admin = await connectAs('ubuntu');
    clients.push(admin);
    await admin.query(SCHEMA);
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
    const others = async () => (await admin.query(`SELECT pol.polname, pol.polcmd::text AS cmd, pol.polpermissive, pol.polroles::text AS roles,
      pg_catalog.pg_get_expr(pol.polqual, pol.polrelid) AS q, pg_catalog.pg_get_expr(pol.polwithcheck, pol.polrelid) AS w
      FROM pg_catalog.pg_policy pol WHERE pol.polname <> $1 ORDER BY 1`, [POLICY])).rows;
    const ON = `ON ${TABLE}`;

    const pre = await inspect();
    assert.deepEqual(pre.precondition_failures, [], JSON.stringify(pre.release_sql_inspect));
    assert.deepEqual(pre.release_sql_inspect.prerequisites_missing, []);
    assert.deepEqual(pre.release_sql_inspect.predecessors, {});
    assert.equal(pre.already_applied, false);
    assert.equal(pre.live_definition_sha256, ABSENT, 'the fixture pre-state equals the derived one');
    assert.deepEqual(pre.release_sql_inspect.counts, Object.fromEntries(COUNTS.map((c) => [c, 1])));
    const before = await others();

    // Each fail-closed condition is seen read-only first and refuses the apply; nothing changes.
    await admin.query(`ALTER TABLE ${TABLE} DISABLE ROW LEVEL SECURITY`);
    assert.deepEqual((await inspect()).precondition_failures, ['shared_check_messages_rls_enabled']);
    assert.equal((await apply(ABSENT)).code, CODES.DEPLOYMENT_COLLISION);
    await admin.query(`ALTER TABLE ${TABLE} ENABLE ROW LEVEL SECURITY`);
    await admin.query(`ALTER TABLE ${TABLE} ADD COLUMN sender_tenant_text text; ALTER TABLE ${TABLE} RENAME COLUMN sender_tenant_id TO sender_tenant_uuid; ALTER TABLE ${TABLE} RENAME COLUMN sender_tenant_text TO sender_tenant_id`);
    assert.ok((await inspect()).precondition_failures.includes('shared_check_messages_sender_columns_uuid'));
    assert.equal((await apply(ABSENT)).ok, false);
    await admin.query(`ALTER TABLE ${TABLE} DROP COLUMN sender_tenant_id; ALTER TABLE ${TABLE} RENAME COLUMN sender_tenant_uuid TO sender_tenant_id`);
    assert.deepEqual((await inspect()).precondition_failures, []);
    // A policy of the name with another definition is another state: drift from the recorded absent state.
    await admin.query(`CREATE POLICY ${POLICY} ${ON} FOR INSERT TO authenticated WITH CHECK (true)`);
    const drifted = await inspect();
    assert.notEqual(drifted.live_definition_sha256, ABSENT);
    assert.equal((await apply(ABSENT)).code, CODES.DEPLOYMENT_COLLISION);
    await admin.query(`DROP POLICY ${POLICY} ${ON}`);
    assert.equal((await inspect()).live_definition_sha256, ABSENT);
    assert.deepEqual(await others(), before);

    // A pending pin cannot apply; a wrong recorded state refuses.
    const pendingCopy = Object.freeze({ ...pendingPin(PINS[KEY]), expected_live_definition_sha256: ABSENT });
    assert.equal((await handlerFor(connect, { pins: { [KEY]: pendingCopy } })(releaseEvent({ pin: pendingCopy }))).ok, false);
    // The committed staging pin is authorized on exactly this pre-state (wave 70, read-live run 47343411748).
    assert.equal(pre.pin_executable, true);
    assert.equal(pre.apply_preconditions_met, true);
    assert.equal((await apply(PINS[KEY].intended_replacement_sha256)).code, CODES.INVALID_MANIFEST);
    assert.equal((await apply('f'.repeat(64))).code, CODES.DEPLOYMENT_COLLISION);
    assert.equal((await inspect()).live_definition_sha256, ABSENT);

    // One apply on the intended fingerprint.
    const applied = await apply(ABSENT);
    assert.equal(applied.ok, true, JSON.stringify(applied));
    assert.equal(applied.details.receipt.before_hash, ABSENT);
    assert.equal(applied.details.receipt.after_hash, PINS[KEY].intended_replacement_sha256);
    const after = await inspect();
    assert.equal(after.already_applied, true);
    assert.equal(after.live_definition_sha256, PINS[KEY].intended_replacement_sha256);
    assert.deepEqual(after.precondition_failures, []);
    assert.deepEqual(await others(), before, 'the other policies unchanged');
    const rendered = (await admin.query(`SET search_path = pg_catalog; SELECT pol.polcmd::text AS cmd, pol.polpermissive AS permissive,
      pg_catalog.pg_get_expr(pol.polqual, pol.polrelid) AS q, pg_catalog.pg_get_expr(pol.polwithcheck, pol.polrelid) AS w,
      pg_catalog.obj_description(pol.oid, 'pg_policy') AS comment FROM pg_catalog.pg_policy pol WHERE pol.polname = '${POLICY}'`))[1].rows;
    await admin.query('RESET search_path');
    // As the engine reads it: whitespace collapsed (release-sql-state.mjs collapse()).
    for (const row of rendered) row.w = row.w.replace(/\s+/g, ' ');
    assert.deepEqual(rendered, [{ cmd: 'a', permissive: true, q: null, w: WITH_CHECK, comment: COMMENT }]);
    // A second apply: refused, the database already past the pinned pre-state.
    assert.equal((await apply(ABSENT)).code, CODES.UNRELATED_MUTATION);
    assert.equal((await inspect()).live_definition_sha256, PINS[KEY].intended_replacement_sha256);
  } finally {
    for (const client of clients) await client.end().catch(() => {});
    server.stop();
  }
});
