/**
 * SQL 203 (aws/workflows/sql/203_partner_payment_account.sql) in the staging guarded executor, on the release engine
 * shared with SQL 90-202 (scripts/deployment-guard/lib/release-sql-state.mjs). Owner report 2026-12-19: a partner whose
 * Moov account was connected outside ChecksOps (no foreignID / checksops_tenant_id metadata) could not be paid ("This
 * partner hasn't finished payment setup"). release-sql90-97-executor.test.mjs runs what every release key shares (SQL 203
 * included); this file covers what is new:
 *
 *   - the pin: staging-authorized (wave 95) from staging read-live run 50485937945, code-derived, selectable, packed, in step with the applied and retired production pin; the pinned commit
 *     authored the bytes; no predecessor, supersedes nothing; nothing names it;
 *   - the file and spec: one read-only checksops-only SECURITY DEFINER function (STABLE, search_path public,
 *     row_security off) with SQL 165's membership check, the partner rule copied exactly from moov-send.mjs's share
 *     query, and a result of only ok and provider_account_id; no other release migration touches it; the absent and
 *     intended states derived;
 *   - on PostgreSQL 16 through the executor: the absent state read back as derived; a pending pin, drift and a table
 *     unreadable past RLS cannot apply; one apply reaches the intended fingerprint and writes no row, then is refused as
 *     already in place; a drifted grant is not intended; a re-run of the bytes keeps the fingerprint.
 * The behavior is aws/tests/sql203-partner-payment-account-pg.test.mjs.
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
  AUTHORIZED_SQL203_PARTNER_PAYMENT_ACCOUNT,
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

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '../..');
const NOW = '2026-12-19T18:00:00.000Z';
const KEY = 'sql203';
const FN = 'public.aws_partner_payment_account(uuid, uuid, uuid, text)';
const FNS = [FN];
const ACL = ['checksops EXECUTE', 'owner EXECUTE'];
const READS = ['public.shared_checks', 'public.tenant_partnerships', 'public.payment_provider_accounts'];
const sha = (text) => createHash('sha256').update(text).digest('hex');
const TEXT = fs.readFileSync(path.join(ROOT, PINS[KEY].filename), 'utf8');
/** The function absent: the pre-state both databases are expected to have. */
const ABSENT = releaseStateHash(KEY, {});
const FILES = Object.freeze(Object.fromEntries(RELEASE_SQL_KEYS.map((key) => [key, path.join(ROOT, PINS[key].filename)])));
const READ_ONLY_STATEMENT_RE = /^\s*(SELECT|WITH|SAVEPOINT|RELEASE|ROLLBACK|BEGIN READ ONLY)\b/i;
const productionPin = () => JSON.parse(fs.readFileSync(path.join(ROOT, RELEASE_SQL_SPECS[KEY].production_pin_rel), 'utf8'));
const norm = (text) => text.replace(/\s+/g, ' ').replace(/\( /g, '(').replace(/ \)/g, ')').trim();

// The columns of tenant_partnerships and payment_provider_accounts the restored database has and the release fixture
// leaves out.
const COLUMNS = `
ALTER TABLE public.tenant_partnerships
  ADD COLUMN created_at timestamptz NOT NULL DEFAULT now(), ADD COLUMN accepted_at timestamptz,
  ADD COLUMN revoked_at timestamptz;
ALTER TABLE public.payment_provider_accounts
  ADD COLUMN provider text NOT NULL DEFAULT 'moov', ADD COLUMN updated_at timestamptz NOT NULL DEFAULT now();`;
const EXTRA = [COLUMNS];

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
    expiry: '2026-12-19T19:00:00.000Z',
    function_name: 'checksops-staging-guarded-sql-executor',
    build_timestamp: NOW,
    ...rest,
  };
  event.preflight_live_fingerprint = authorizationFingerprint(event);
  return event;
}
const inspectEvent = () => releaseEvent({ action: 'inspect', expected_live_definition_sha256: READ_LIVE_EXPECTED_SENTINEL });

function handlerFor(connect, { pins = {} } = {}) {
  process.env.SQL_EXECUTOR_CONSUMED_PATH = path.join(os.tmpdir(), `sql203-exec-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.json`);
  process.env.EXECUTOR_IDENTITY = 'checksops-staging-guarded-sql-executor';
  return createHandler({ connect, now: () => Date.parse(NOW), releaseSqlFiles: FILES, releaseSqlPins: { ...PINS, ...pins } });
}

test('pin: SQL 203 staging-authorized from its read-live, code-derived, selectable, packed, in step with the applied and retired production pin; no predecessor; the derived pre-state', () => {
  const pin = PINS[KEY];
  const spec = RELEASE_SQL_SPECS[KEY];
  const packed = Object.fromEntries(EXECUTOR_PACK_MEMBERS);
  const workflow = fs.readFileSync(path.join(ROOT, '.github/workflows/guarded-staging-sql-executor.yml'), 'utf8');
  assert.equal(AUTHORIZED_SQL203_PARTNER_PAYMENT_ACCOUNT, pin);
  assert.equal(pin.filename, 'aws/workflows/sql/203_partner_payment_account.sql');
  assert.equal(pin.migration_id, '203_partner_payment_account');
  assert.equal(spec.choice, 'sql203-partner-payment-account');
  assert.doesNotMatch(spec.choice, /production/);
  assert.equal(sha(TEXT), pin.source_sha256);
  // Staging apply authorized (owner approved 2026-12-19) from staging read-live run 50485937945: already_applied false,
  // precondition_failures []. It read the derived absent pre-state.
  assertStagingPinState(assert, KEY, pin);
  assert.equal(pin.execute, true);
  assert.equal(pin.authorization, 'Owner approved 2026-12-19: staging apply (wave 95) from staging read-live run 50485937945');
  assert.equal(pin.expected_live_definition_sha256, ABSENT);
  assert.equal(pin.expected_live_definition_sha256, 'ba4e559195883592a54acc21354fc1c36bc94a8d1fc38d752b5f96ebc25a093b');
  assert.equal(releaseIntendedHash(KEY, TEXT), pin.intended_replacement_sha256);
  assert.notEqual(ABSENT, pin.intended_replacement_sha256);
  assert.ok(RELEASE_STAGING_SQL_KEYS.includes(KEY));
  // The runbook names the absent and intended states (derived here), the intended fingerprint and the source.
  const runbook = fs.readFileSync(path.join(ROOT, 'ops/production-sql-203-apply.md'), 'utf8');
  for (const value of [ABSENT, pin.intended_replacement_sha256, pin.source_sha256]) assert.ok(runbook.includes(value), value);
  assert.ok(runbook.includes(`\`\`\`\n${releaseStateText(KEY, releaseIntendedState(KEY, TEXT))}\n\`\`\``));
  assert.ok(runbook.includes(`\`\`\`\n${releaseStateText(KEY, {})}\n\`\`\``));
  assert.ok(runbook.includes("**Status:** applied in staging (wave 95, 2026-12-19, apply run 50494297771); staging acceptance: the staging apply under the owner's run approval; production pin execute-authorized on production's own pre-state (read-only inspect SSM `751552cd-c72b-4276-902e-4a568c9c4307`, 2026-12-19) by the owner-approved pin change; applied to production (2026-12-19); the production pin is retired (`execute: false`)."));
  assert.ok(AUTHORIZED_STAGING_SQL.includes(pin));
  assert.equal(resolveAuthorizedMigration({ filename: pin.filename }), pin);
  assert.equal(MIGRATIONS[spec.choice], pin);
  assert.equal(packed[pin.filename], `sql/${path.basename(pin.filename)}`);
  assert.equal(packed['scripts/deployment-guard/lib/release-sql-state.mjs'], 'lib/release-sql-state.mjs');
  assert.equal(packed['scripts/deployment-guard/lib/release-sql-specs.mjs'], 'lib/release-sql-specs.mjs');
  assert.match(workflow, new RegExp(`- ${spec.choice}\\n`));
  assert.match(workflow, /node --test aws\/tests\/release-sql203-executor\.test\.mjs/);
  assert.deepEqual([...pin.function_identities], FNS);
  assert.deepEqual(spec.functions.map((f) => f.identity), FNS);
  assert.deepEqual(spec.predecessors, []);
  for (const absent of ['supersedes', 'runs_before', 'refuse_after', 'production_only', 'production_noop']) assert.equal(spec[absent], undefined, absent);
  assert.deepEqual(RELEASE_SQL_KEYS.filter((key) => (RELEASE_SQL_SPECS[key].supersedes || []).includes(KEY)
    || (RELEASE_SQL_SPECS[key].refuse_after || []).some((m) => m.key === KEY)
    || (RELEASE_SQL_SPECS[key].predecessors || []).includes(KEY)), []);
  for (const key of RELEASE_SQL_KEYS.filter((k) => k !== KEY)) {
    assert.ok(!(RELEASE_SQL_SPECS[key].functions || []).some((f) => f.identity === FN), key);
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
  // production's own (read-only inspect SSM 751552cd): the function absent, the same as the staging pin's.
  // Then applied 2026-12-19 (the owner's "READ_PARTNER_PAYMENT_ACCOUNT" for that run) and retired.
  assert.equal(prod.execute, false);
  assert.match(prod.authorization, /^Applied to production on 2026-12-19; execute is false again/);
  assert.equal(prod.applied.result, 'applied');
  assert.equal(prod.authorization_phrase, 'READ_PARTNER_PAYMENT_ACCOUNT');
  assert.equal(prod.expected_live_definition_sha256, prod.production_inspect.live_definition_sha256);
  assert.equal(prod.expected_live_definition_sha256, ABSENT);
  assert.equal(prod.expected_live_definition_sha256, pin.expected_live_definition_sha256);
  assert.notEqual(prod.expected_live_definition_sha256, pin.intended_replacement_sha256);
  assert.equal(prod.production_inspect.status, 'recorded');
  assert.equal(prod.staging_acceptance.ok, true);
  assert.equal(prod.staging_acceptance.reference, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/50494297771');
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

test('reviewed file and spec: one read-only checksops-only DEFINER function, SQL 165\'s membership check, moov-send.mjs\'s partner rule, only ok and provider_account_id returned', () => {
  assert.equal(releaseSqlExecutableText(KEY, TEXT), TEXT);
  const defs = releaseFunctionDefinitions(TEXT);
  assert.deepEqual(Object.keys(defs), ['aws_partner_payment_account']);
  const fn = defs.aws_partner_payment_account;
  assert.equal(fn.security_definer, true);
  assert.equal(fn.language, 'plpgsql');
  assert.equal(fn.volatility, 's');
  assert.equal(fn.result, 'jsonb');
  assert.deepEqual([...fn.config].sort(), ['row_security=off', 'search_path=public']);
  // Read only: no write of any kind in the body.
  assert.doesNotMatch(fn.prosrc, /\b(INSERT\s+INTO|UPDATE\s+public|DELETE\s+FROM|TRUNCATE|PERFORM\s+set_config|FOR\s+UPDATE)\b/i);
  // SQL 165's membership check (auth.uid(), aws_user_tenant_ids()), every argument required, before anything is read.
  const sql165 = fs.readFileSync(path.join(ROOT, 'aws/workflows/sql/165_vendor_payee_lookup_and_payroll_vendor.sql'), 'utf8');
  assert.match(sql165, /v_actor uuid := auth\.uid\(\);/);
  assert.match(sql165, /OR NOT EXISTS \(SELECT 1 FROM public\.aws_user_tenant_ids\(\) t WHERE t = _tenant_id\) THEN\n\s+RETURN jsonb_build_object\('ok', false, 'error', 'forbidden'\);/);
  assert.match(fn.prosrc, /v_actor uuid := auth\.uid\(\);/);
  assert.match(fn.prosrc, /IF v_actor IS NULL OR _tenant_id IS NULL OR _partner_tenant_id IS NULL OR _check_id IS NULL OR _environment IS NULL\n\s+OR NOT EXISTS \(SELECT 1 FROM public\.aws_user_tenant_ids\(\) t WHERE t = _tenant_id\) THEN\n\s+RETURN jsonb_build_object\('ok', false, 'error', 'forbidden'\);/);
  assert.match(fn.prosrc, /IF _partner_tenant_id = _tenant_id THEN\n\s+RETURN jsonb_build_object\('ok', false, 'error', 'forbidden'\);/);
  assert.match(fn.prosrc, /IF _environment NOT IN \('production', 'sandbox'\) THEN\n\s+RETURN jsonb_build_object\('ok', false, 'error', 'invalid_environment'\);/);
  const order = ["'forbidden'", "'invalid_environment'", "'partner_not_shared'", 'FROM public.payment_provider_accounts'].map((s) => fn.prosrc.indexOf(s));
  assert.deepEqual([...order].sort((a, b) => a - b), order);
  assert.ok(order.every((i) => i > 0));
  // The partner rule is exactly moov-send.mjs resolveDestinations' share query ($1 check, $2 tenant, $3 partner).
  const send = fs.readFileSync(path.join(ROOT, 'aws/functions/api/providers/production/moov-send.mjs'), 'utf8');
  const apiRule = send.match(/const share = \(await client\.query\(\n\s+`SELECT 1 AS ok\n\s+WHERE ([\s\S]*?)`,\n\s+\[request\.checkId, tenantId, r\.id\],/);
  assert.ok(apiRule, 'moov-send.mjs share query');
  assert.match(send, /if \(!share\) return \{ error: 'partner_not_shared', recipient: r \};/);
  const fileRule = fn.prosrc.match(/\n {2}IF NOT \(\n([\s\S]*?)\n {2}\) THEN\n\s+RETURN jsonb_build_object\('ok', false, 'error', 'partner_not_shared'\);/);
  assert.ok(fileRule, 'the file\'s partner rule');
  assert.equal(norm(fileRule[1]), norm(apiRule[1].replace(/\$1::uuid/g, '_check_id').replace(/\$2::uuid/g, '_tenant_id').replace(/\$3::uuid/g, '_partner_tenant_id')));
  // The account: the partner's moov row for the environment, latest first; only the id; only ok and the id returned.
  assert.match(fn.prosrc, /SELECT a\.provider_account_id INTO v_account\n\s+FROM public\.payment_provider_accounts a\n\s+WHERE a\.tenant_id = _partner_tenant_id AND a\.provider = 'moov' AND a\.environment = _environment\n\s+ORDER BY a\.updated_at DESC NULLS LAST\n\s+LIMIT 1;/);
  assert.match(fn.prosrc, /RETURN jsonb_build_object\('ok', true, 'provider_account_id', v_account\);\nEND\n$/);
  const built = [...fn.prosrc.matchAll(/jsonb_build_object\(([^)]*)\)/g)].map((m) => m[1]);
  assert.deepEqual(built, ["'ok', false, 'error', 'forbidden'", "'ok', false, 'error', 'forbidden'", "'ok', false, 'error', 'invalid_environment'",
    "'ok', false, 'error', 'partner_not_shared'", "'ok', true, 'provider_account_id', v_account"]);
  assert.equal([...fn.prosrc.matchAll(/\bSELECT\b[^;]*?\bINTO\b/g)].length, 1);
  // EXECUTE: PUBLIC revoked, checksops only.
  const bare = TEXT.replace(/--[^\n]*/g, '');
  assert.deepEqual([...bare.replace(/\$([A-Za-z0-9_]*)\$[\s\S]*?\$\1\$/g, '').matchAll(/\b(GRANT|REVOKE)\s+[^;]+;/g)].map((m) => m[0]), [
    `REVOKE ALL ON FUNCTION ${FN} FROM PUBLIC;`,
    `GRANT EXECUTE ON FUNCTION ${FN} TO checksops;`,
  ]);
  for (const code55000 of ['sql203_prerequisite_missing', 'sql203_definer_cannot_read']) {
    assert.match(TEXT, new RegExp(`RAISE EXCEPTION '${code55000}`), code55000);
  }
  assert.match(TEXT, /NOT APPLIED\. Apply only through the guarded SQL path/);
  assert.match(TEXT, /COMMENT ON FUNCTION public\.aws_partner_payment_account\(uuid, uuid, uuid, text\) IS\n {2}'SQL 203: a tenant member reads only the Moov account id a partner organization saved/);
  // No tenant id, user id, email or provider account id in the file.
  assert.doesNotMatch(TEXT, /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
  assert.doesNotMatch(TEXT, /@[a-z0-9-]+\./i);
  const spec = RELEASE_SQL_SPECS[KEY];
  assert.deepEqual(spec.functions, [{ identity: FN, acl: ACL }]);
  for (const name of spec.prerequisites) {
    const column = name.match(/^column public\.(\w+)\.(\w+)$/);
    assert.ok(TEXT.includes(column ? `('${column[1]}', '${column[2]}')` : `('${name}'`), name);
  }
  assert.deepEqual(spec.definer_writes, READS);
  assert.match(TEXT, /WHERE t\.oid IN \('public\.shared_checks'::regclass, 'public\.tenant_partnerships'::regclass,\n\s+'public\.payment_provider_accounts'::regclass\)/);
  for (const kind of ['tables', 'policies', 'table_privileges', 'column_acl', 'acl_functions', 'dropped_functions', 'views', 'indexes', 'added_columns', 'constraints', 'triggers', 'altered_relations', 'render', 'dropped_policies', 'counts', 'extra_preconditions']) {
    assert.equal(spec[kind], undefined, kind);
  }
  const scope = releaseUnrelatedScope(KEY);
  assert.deepEqual(scope.skip_functions, FNS);
  for (const field of ['skip_relations', 'skip_columns', 'skip_constraints', 'skip_not_null_columns', 'skip_policies', 'skip_triggers', 'skip_views', 'skip_indexes']) {
    assert.deepEqual(scope[field], [], field);
  }
  const intended = releaseIntendedState(KEY, TEXT);
  assert.equal(intended.functions[FN].result, 'jsonb');
  assert.deepEqual(intended.functions[FN].acl, ACL);
  const text = releaseStateText(KEY, intended);
  assert.equal(text.split('\n').length, 2);
  assert.match(text, /^release sql203 v1\nfunction public\.aws_partner_payment_account\(uuid, uuid, uuid, text\): lang=plpgsql vol=s parallel=u secdef=true result=jsonb config=row_security=off;search_path=public prosrc=[0-9a-f]{64} acl=checksops EXECUTE;owner EXECUTE$/);
  assert.equal(sha(text), PINS[KEY].intended_replacement_sha256);
  assert.equal(releaseStateText(KEY, {}), `release sql203 v1\nfunction ${FN}: absent`);
  // Pre-conditions.
  const base = {
    prerequisites_missing: [], predecessors_applied: true, successors_applied: [], dropped_function_callers: [],
    definer: Object.fromEntries(READS.map((rel) => [rel, true])),
  };
  const pre = (over = {}, environment = 'staging') => releaseSharedPreconditionFailures(KEY, { ...base, ...over }, TEXT, { environment });
  assert.deepEqual(pre(), []);
  assert.deepEqual(pre({}, 'production'), []);
  assert.deepEqual(pre({ prerequisites_missing: ['column public.tenant_partnerships.accepted_at'] }), ['prerequisites_present']);
  for (const rel of READS) assert.deepEqual(pre({ definer: { ...base.definer, [rel]: false } }), ['definer_can_write_relations'], rel);
  const fnRow = (over) => ({ functions: { [FN]: { ...intended.functions[FN], owner_is_login: true, ...over } } });
  assert.deepEqual(pre(fnRow({})), []);
  assert.deepEqual(pre(fnRow({ owner_is_login: false })), ['functions_owned_by_login']);
  assert.deepEqual(pre(fnRow({ acl: [...ACL, 'authenticated EXECUTE'] })), ['function_acl_replaceable']);
  assert.deepEqual(pre(fnRow({ result: 'text' })), ['function_results_match']);
});

test('PostgreSQL 16: SQL 203 through the executor: the absent state as derived, a pending pin, drift and an unreadable table cannot apply, one apply writes no row, then already in place', { timeout: 600000 }, async (t) => {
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
  const fx = await releaseFixture(pg, 'pg-sql203-exec-', 61203, { extra: EXTRA });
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
      `SELECT (SELECT md5(COALESCE(string_agg(a::text, '|' ORDER BY a.id), '')) FROM public.payment_provider_accounts a) AS accounts,
              (SELECT md5(COALESCE(string_agg(p::text, '|' ORDER BY p.id), '')) FROM public.tenant_partnerships p) AS partnerships,
              (SELECT md5(COALESCE(string_agg(s::text, '|' ORDER BY s.id), '')) FROM public.shared_checks s) AS shares`)).rows[0];
    await admin.query(`
      INSERT INTO public.payment_provider_accounts (tenant_id, provider, environment, provider_account_id)
        VALUES ('33333333-3333-4333-8333-333333333333', 'moov', 'production', 'acct-test-203-exec');
      INSERT INTO public.tenant_partnerships (inviter_tenant_id, invitee_tenant_id, status, accepted_at)
        VALUES ('11111111-1111-4111-8111-111111111111', '33333333-3333-4333-8333-333333333333', 'active', '2026-12-01 00:00:00+00');`);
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
    assert.equal((await admin.query(`SELECT to_regprocedure('${FN}') AS f`)).rows[0].f, null);
    // Drift between the recorded pre-state and the apply refuses.
    assert.equal((await apply('f'.repeat(64))).code, CODES.DEPLOYMENT_COLLISION);
    // A table the function reads, owned by another role (unreadable past RLS), refuses.
    await admin.query('CREATE ROLE other_owner_sql203 NOLOGIN');
    for (const rel of READS) {
      await admin.query(`ALTER TABLE ${rel} OWNER TO other_owner_sql203`);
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
    assert.deepEqual(after.release_sql_inspect.functions.map((row) => row.state), ['intended']);
    assert.deepEqual(after.release_sql_inspect.function_acl.map((row) => row.acl), [ACL]);
    assert.equal((await admin.query('SELECT pg_get_function_result($1::regprocedure) AS r', [FN])).rows[0].r, 'jsonb');
    for (const [role, allowed] of [['checksops', true], ['authenticated', false]]) {
      assert.equal((await admin.query(`SELECT has_function_privilege($1, $2, 'EXECUTE') AS a`, [role, FN])).rows[0].a, allowed, role);
    }
    // The API login, signed in as a member of the paying organization, reads the partner's account id.
    const api = await connectAs('checksops');
    try {
      await api.query('BEGIN');
      await api.query("SELECT set_config('request.app_user_id', 'a1000000-0000-4000-8000-000000000001', true)");
      const res = (await api.query('SELECT public.aws_partner_payment_account($1::uuid, $2::uuid, $3::uuid, $4) AS r',
        ['11111111-1111-4111-8111-111111111111', '33333333-3333-4333-8333-333333333333', '55555555-5555-4555-8555-555555555555', 'production'])).rows[0].r;
      assert.deepEqual(res, { ok: true, provider_account_id: 'acct-test-203-exec' });
      await api.query('ROLLBACK');
    } finally {
      await api.end();
    }
    // A second apply: refused, the database already past the pinned pre-state.
    assert.notEqual((await apply(ABSENT)).ok, true);
    // A drifted grant is not intended.
    await admin.query(`GRANT EXECUTE ON FUNCTION ${FN} TO authenticated`);
    try {
      assert.equal((await inspect()).already_applied, false);
    } finally {
      await admin.query(`REVOKE EXECUTE ON FUNCTION ${FN} FROM authenticated`);
    }
    // Re-running the reviewed bytes is a no-op on the fingerprint and on the rows.
    await asOwner(TEXT);
    assert.equal((await inspect()).live_definition_sha256, PINS[KEY].intended_replacement_sha256);
    assert.deepEqual(await rows(), before);
  } finally {
    await fx.close();
  }
});
