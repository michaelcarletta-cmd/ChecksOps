/**
 * SQL 197 (aws/workflows/sql/197_auto_payout_deposit_age_fallback.sql) in the staging guarded executor, on the release
 * engine shared with SQL 90-196 (scripts/deployment-guard/lib/release-sql-state.mjs). Automatic payout also pays 4
 * business days after Check Alt accepted the deposit, when it has not come back returned or rejected. 2026-12-17: the
 * owner chose "Automatic after X days", with X "4 business days". release-sql90-97-executor.test.mjs runs what every
 * release key shares (SQL 197 included); this file covers what is new:
 *
 *   - the pin: staging-authorized (wave 89) from staging read-live run 50065737773, code-derived, selectable, packed, in step with the applied and retired production pin; predecessor SQL 196,
 *     supersedes SQL 196 (its aws_auto_payouts_claim replaced in place), with superseded_intended_sha256.sql196 derived
 *     from the two files; SQL 196's own values unchanged;
 *   - the file and spec: the claim with SQL 196's signature, result, attributes and ACL and a body that differs from SQL
 *     196's only in the deposit condition and the fallback's audit row; the expected pre-state derived from SQL 196's
 *     bytes;
 *   - on PostgreSQL 16 (SQL 97, SQL 106 and SQL 196 applied as the owner): without SQL 196 the prerequisites and the
 *     predecessor refuse; the pre-state read back as derived; the committed pin executable on it; a pending pin and drift
 *     cannot apply; one apply through the executor reaches the intended fingerprint, then is refused; SQL 196 still reads
 *     applied, now through SQL 197, and only while its other objects match; a re-run of SQL 197's bytes keeps the
 *     fingerprint.
 * The behavior is aws/tests/sql197-auto-payout-deposit-age-fallback-pg.test.mjs.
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
  AUTHORIZED_SQL197_AUTO_PAYOUT_DEPOSIT_AGE_FALLBACK,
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
const NOW = '2026-12-17T12:00:00.000Z';
const KEY = 'sql197';
const CLAIM = 'public.aws_auto_payouts_claim(timestamp with time zone, integer, uuid[])';
const FINISH = 'public.aws_auto_payout_finish(uuid, text, text)';
const SQL196_IDENTITIES = Object.freeze([
  'public.aws_check_auto_payout_shares(uuid)',
  'public.aws_set_check_auto_payout(uuid, boolean, uuid)',
  'public.aws_check_auto_payout(uuid)',
  CLAIM,
  FINISH,
]);
const IDENTITIES = Object.freeze([CLAIM]);
const ACL = Object.freeze(['checksops EXECUTE', 'owner EXECUTE']);
const CLAIM_RESULT = 'TABLE(check_id uuid, tenant_id uuid, send_key uuid, snapshot jsonb, enabled_by uuid, stepup_log_id uuid, claimed_at timestamp with time zone)';
const RELATIONS = Object.freeze(['public.check_auto_payouts', 'public.check_intake_items', 'public.checkalt_deposits', 'public.check_stakeholders',
  'public.check_audit_log', 'public.payment_transfers']);
const sha = (text) => createHash('sha256').update(text).digest('hex');
const TEXT = fs.readFileSync(path.join(ROOT, PINS[KEY].filename), 'utf8');
const SQL196 = fs.readFileSync(path.join(ROOT, PINS.sql196.filename), 'utf8');
const SQL97 = fs.readFileSync(path.join(ROOT, PINS.sql97.filename), 'utf8');
const SQL106 = fs.readFileSync(path.join(ROOT, PINS.sql106.filename), 'utf8');
/** The pre-state both databases are expected to have: SQL 196's claim. */
const SQL196_STATE = releaseIntendedState('sql196', SQL196);
const PRE_STATE = Object.freeze({ functions: { [CLAIM]: SQL196_STATE.functions[CLAIM] } });
const PRE = releaseStateHash(KEY, PRE_STATE);
const FILES = Object.freeze(Object.fromEntries(RELEASE_SQL_KEYS.map((key) => [key, path.join(ROOT, PINS[key].filename)])));
const READ_ONLY_STATEMENT_RE = /^\s*(SELECT|WITH|SAVEPOINT|RELEASE|ROLLBACK|BEGIN READ ONLY)\b/i;
const productionPin = () => JSON.parse(fs.readFileSync(path.join(ROOT, RELEASE_SQL_SPECS[KEY].production_pin_rel), 'utf8'));

/**
 * What SQL 196 and SQL 197 read beyond the release fixture (as aws/tests/sql197-auto-payout-deposit-age-fallback-pg
 * .test.mjs builds it: SQL 196's schema, with Check Alt's reference and approval time on the deposits), row security on;
 * run as the superuser before the handover.
 */
const SCHEMA = `
GRANT UPDATE, DELETE ON TABLE public.financial_stepup_log TO checksops;
DO $stage$ BEGIN
  IF pg_catalog.to_regtype('public.check_stage') IS NULL THEN
    CREATE TYPE public.check_stage AS ENUM ('review', 'loss_draft', 'endorsing', 'ready_for_deposit', 'deposited',
      'returned', 'funds_released', 'disbursed_externally');
  END IF;
END $stage$;
ALTER TABLE public.check_intake_items ADD COLUMN IF NOT EXISTS amount numeric(12,2),
  ADD COLUMN IF NOT EXISTS status text, ADD COLUMN IF NOT EXISTS check_stage public.check_stage;
CREATE TABLE IF NOT EXISTS public.payment_transfers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id uuid NOT NULL, provider text NOT NULL DEFAULT 'moov',
  environment text NOT NULL DEFAULT 'sandbox', status text NOT NULL DEFAULT 'draft', idempotency_key text,
  amount_cents bigint NOT NULL, check_id uuid, leg_role text, created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT payment_transfers_amount_positive CHECK (amount_cents > 0));
ALTER TABLE public.payment_transfers ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.check_stakeholders
  ADD COLUMN IF NOT EXISTS fee_type text CONSTRAINT check_stakeholders_fee_type_check
    CHECK (fee_type IN ('percent', 'flat')),
  ADD COLUMN IF NOT EXISTS fee_percent numeric(7,4) CONSTRAINT check_stakeholders_fee_percent_check
    CHECK (fee_percent >= 0 AND fee_percent <= 100),
  ADD COLUMN IF NOT EXISTS fee_amount numeric(12,2) CONSTRAINT check_stakeholders_fee_amount_check
    CHECK (fee_amount >= 0);
CREATE TABLE public.checkalt_deposits (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), check_intake_item_id uuid, tenant_id uuid,
  checkalt_reference text UNIQUE, status text NOT NULL DEFAULT 'pending', submitted_at timestamptz,
  approved_at timestamptz, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE public.check_audit_log (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), check_id uuid NOT NULL, event_type text NOT NULL,
  event_description text, event_data jsonb DEFAULT '{}'::jsonb, actor_id uuid, tenant_id uuid,
  created_at timestamptz DEFAULT now());
ALTER TABLE public.checkalt_deposits ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.check_audit_log ENABLE ROW LEVEL SECURITY;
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
  process.env.SQL_EXECUTOR_CONSUMED_PATH = path.join(os.tmpdir(), `sql197-exec-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.json`);
  process.env.EXECUTOR_IDENTITY = 'checksops-staging-guarded-sql-executor';
  return createHandler({ connect, now: () => Date.parse(NOW), releaseSqlFiles: FILES, releaseSqlPins: { ...PINS, ...pins } });
}

/**
 * The claim's body with the two places SQL 197 changes cut out: the FOR loop's query (the deposit condition) and the
 * audit row of a claimed check. Everything else must be byte for byte SQL 196's.
 */
function claimOutside(prosrc) {
  const forAt = prosrc.indexOf('  FOR r IN\n');
  const orderAt = prosrc.indexOf('     ORDER BY a.enabled_at, a.check_id\n');
  const auditAt = prosrc.indexOf('      INSERT INTO public.check_audit_log', prosrc.indexOf("SET status = 'claimed'"));
  const ifAt = prosrc.indexOf('      IF r.cleared THEN\n');
  const start = ifAt > 0 ? ifAt : auditAt;
  const end = prosrc.indexOf('      check_id := r.check_id;');
  assert.ok(forAt > 0 && orderAt > forAt && start > orderAt && end > start, 'the claim has the expected shape');
  return `${prosrc.slice(0, forAt)}<query>${prosrc.slice(orderAt, start)}<claimed audit>${prosrc.slice(end)}`;
}

test('pin: SQL 197 staging-authorized from its read-live, code-derived, selectable, packed, in step with the applied and retired production pin; predecessor SQL 196, supersedes SQL 196; the derived pre-state', () => {
  const pin = PINS[KEY];
  const spec = RELEASE_SQL_SPECS[KEY];
  const packed = Object.fromEntries(EXECUTOR_PACK_MEMBERS);
  const workflow = fs.readFileSync(path.join(ROOT, '.github/workflows/guarded-staging-sql-executor.yml'), 'utf8');
  assert.equal(AUTHORIZED_SQL197_AUTO_PAYOUT_DEPOSIT_AGE_FALLBACK, pin);
  assert.equal(pin.filename, 'aws/workflows/sql/197_auto_payout_deposit_age_fallback.sql');
  assert.equal(pin.migration_id, '197_auto_payout_deposit_age_fallback');
  assert.equal(spec.choice, 'sql197-auto-payout-deposit-age-fallback');
  assert.doesNotMatch(spec.choice, /production/);
  assert.equal(sha(TEXT), pin.source_sha256);
  // Staging apply authorized (owner approved 2026-12-17) from staging read-live run 50065737773: already_applied false,
  // precondition_failures []. It read the derived pre-state (SQL 196's claim in place).
  assertStagingPinState(assert, KEY, pin);
  assert.equal(pin.execute, true);
  assert.equal(pin.authorization, 'Owner approved 2026-12-17: staging apply (wave 89) from staging read-live run 50065737773');
  assert.equal(pin.expected_live_definition_sha256, PRE);
  assert.equal(pin.expected_live_definition_sha256, '115dea5ad8d62aa21d55f6895049e50960eb7fba167fe6c1132119fabdc03dfa');
  assert.equal(releaseIntendedHash(KEY, TEXT), pin.intended_replacement_sha256);
  assert.notEqual(PRE, pin.intended_replacement_sha256);
  assert.notEqual(PRE, releaseStateHash(KEY, {}), 'the pre-state is SQL 196\'s claim, not an absent one');
  assert.ok(RELEASE_STAGING_SQL_KEYS.includes(KEY));
  // SQL 196 after SQL 197: its table, policy and four other functions as SQL 196 renders them, the claim as SQL 197
  // renders it. SQL 196's own intended value is unchanged.
  assert.deepEqual(Object.keys(pin.superseded_intended_sha256), ['sql196']);
  assert.equal(releaseSupersededIntendedHash('sql196', SQL196, KEY, TEXT), pin.superseded_intended_sha256.sql196);
  assert.notEqual(pin.superseded_intended_sha256.sql196, releaseIntendedHash('sql196', SQL196));
  assert.equal(releaseIntendedHash('sql196', SQL196), PINS.sql196.intended_replacement_sha256);
  // The runbook names the pre-state and intended state (derived here), the fingerprints and the source.
  const runbook = fs.readFileSync(path.join(ROOT, 'ops/production-sql-197-apply.md'), 'utf8');
  for (const value of [PRE, pin.intended_replacement_sha256, pin.source_sha256, pin.superseded_intended_sha256.sql196]) {
    assert.ok(runbook.includes(value), value);
  }
  assert.ok(runbook.includes(`\`\`\`\n${releaseStateText(KEY, releaseIntendedState(KEY, TEXT))}\n\`\`\``));
  assert.ok(runbook.includes(`\`\`\`\n${releaseStateText(KEY, PRE_STATE)}\n\`\`\``));
  assert.ok(runbook.includes("**Status:** applied in staging (wave 89, 2026-12-17, apply run 50075611160); staging acceptance: the staging apply under the owner's run approval; production pin execute-authorized on production's own pre-state (read-only inspect SSM `25c4bf44-13bb-469d-a0b6-1aa785986c19`, 2026-12-17) by the owner-approved pin change; applied to production (2026-12-17); the production pin is retired (`execute: false`)."));
  assert.ok(runbook.includes('**No holiday calendar**'));
  assert.ok(AUTHORIZED_STAGING_SQL.includes(pin));
  assert.equal(resolveAuthorizedMigration({ filename: pin.filename }), pin);
  assert.equal(MIGRATIONS[spec.choice], pin);
  assert.equal(packed[pin.filename], `sql/${path.basename(pin.filename)}`);
  assert.match(workflow, new RegExp(`- ${spec.choice}\\n`));
  assert.match(workflow, /node --test aws\/tests\/release-sql197-executor\.test\.mjs/);
  assert.deepEqual([...pin.function_identities], [...IDENTITIES]);
  assert.deepEqual(spec.functions.map((fn) => fn.identity), [...IDENTITIES]);
  assert.deepEqual(spec.predecessors, ['sql196']);
  assert.deepEqual(spec.supersedes, ['sql196']);
  for (const absent of ['runs_before', 'refuse_after', 'production_only', 'production_noop']) assert.equal(spec[absent], undefined, absent);
  // SQL 197 and SQL 199 (the wallet top-up robots, 2026-12-17) supersede SQL 196; only SQL 199 supersedes or depends on
  // SQL 197, and nothing refuses after it.
  assert.deepEqual(RELEASE_SQL_KEYS.filter((key) => (RELEASE_SQL_SPECS[key].supersedes || []).includes('sql196')), [KEY, 'sql199']);
  assert.deepEqual(RELEASE_SQL_KEYS.filter((key) => (RELEASE_SQL_SPECS[key].supersedes || []).includes(KEY)
    || (RELEASE_SQL_SPECS[key].refuse_after || []).some((m) => m.key === KEY)
    || (RELEASE_SQL_SPECS[key].predecessors || []).includes(KEY)), ['sql199']);
  // No release migration but SQL 196 and SQL 199 defines the claim, and none but SQL 196 any of its other functions.
  for (const key of RELEASE_SQL_KEYS.filter((k) => k !== KEY)) {
    const other = RELEASE_SQL_SPECS[key];
    const touched = [...(other.functions || []).map((fn) => fn.identity), ...(other.dropped_functions || []), ...(other.acl_functions || []).map((fn) => fn.identity)];
    if (key === 'sql199') {
      assert.deepEqual(touched.filter((identity) => SQL196_IDENTITIES.includes(identity)), [CLAIM], key);
      continue;
    }
    assert.ok(!touched.some((identity) => SQL196_IDENTITIES.includes(identity)) || key === 'sql196', key);
  }
  // Under aws/ and supabase/migrations only SQL 196, this file and SQL 199 define the claim.
  const sqlFiles = execFileSync('git', ['-C', ROOT, 'ls-files', '--cached', '--others', '--exclude-standard', 'aws/**/*.sql', 'supabase/migrations/*.sql'], { encoding: 'utf8' }).split('\n').filter(Boolean);
  const definers = sqlFiles.filter((file) => /CREATE\s+(?:OR\s+REPLACE\s+)?FUNCTION\s+public\.aws_auto_payouts_claim/i.test(fs.readFileSync(path.join(ROOT, file), 'utf8')));
  assert.deepEqual(definers, [PINS.sql196.filename, pin.filename, PINS.sql199.filename]);
  const prod = productionPin();
  assert.equal(prod.migration, KEY);
  assert.equal(prod.intended_replacement_sha256, pin.intended_replacement_sha256);
  assert.equal(prod.intended_post_state.fingerprint, pin.intended_replacement_sha256);
  assert.equal(prod.staging_pin_commit, pin.commit);
  assert.equal(prod.source_sha256, pin.source_sha256);
  assert.deepEqual(prod.function_identities, [...pin.function_identities]);
  assert.deepEqual(prod.predecessors, ['sql196']);
  // Production pin execute-authorized (owner-approved pin change of 2026-12-17) on the staging apply. Its pre-state is
  // production's own (read-only inspect SSM 25c4bf44): SQL 196's claim in place, the same as the staging pin's.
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
  assert.equal(prod.staging_acceptance.reference, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/50075611160');
  assert.ok(prod.production_inspect.note.includes(PRE));
  assert.ok(prod.order_note.includes(PRE));
  assert.ok(prod.order_note.includes(pin.superseded_intended_sha256.sql196));
  assert.ok(prod.order_note.includes('"Automatic after X days", with X "4 business days"'));
  assert.ok(prod.intended_post_state.note.includes(pin.intended_replacement_sha256));
  // SQL 196's pins are as applied and retired; this change does not touch them.
  assert.equal(PINS.sql196.execute, true, 'the staging sql196 pin as committed');
  assert.equal(PINS.sql196.superseded_intended_sha256, undefined);
  const sql196 = JSON.parse(fs.readFileSync(path.join(ROOT, RELEASE_SQL_SPECS.sql196.production_pin_rel), 'utf8'));
  assert.equal(sql196.execute, false);
  assert.equal(sql196.applied.result, 'applied');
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

test('reviewed file and spec: SQL 196\'s claim with a new body that differs only in the deposit condition and the fallback\'s audit row; the file\'s prerequisite list; pre-conditions', () => {
  assert.equal(releaseSqlExecutableText(KEY, TEXT), TEXT);
  const defs = releaseFunctionDefinitions(TEXT);
  const old = releaseFunctionDefinitions(SQL196);
  assert.deepEqual(Object.keys(defs), ['aws_auto_payouts_claim']);
  const name = 'aws_auto_payouts_claim';
  for (const field of ['language', 'volatility', 'parallel', 'security_definer', 'result']) assert.equal(defs[name][field], old[name][field], field);
  assert.deepEqual([...defs[name].config].sort(), [...old[name].config].sort());
  assert.notEqual(defs[name].prosrc, old[name].prosrc);
  // Outside the loop's query and the claimed check's audit row, the body is SQL 196's byte for byte: the same guards in
  // the same order, the same stamping, the same returned row.
  assert.equal(claimOutside(defs[name].prosrc), claimOutside(old[name].prosrc));
  const claim = defs[name].prosrc;
  const query = claim.slice(claim.indexOf('  FOR r IN\n'), claim.indexOf('     ORDER BY a.enabled_at, a.check_id\n'));
  const oldQuery = old[name].prosrc.slice(old[name].prosrc.indexOf('  FOR r IN\n'), old[name].prosrc.indexOf('     ORDER BY a.enabled_at, a.check_id\n'));
  // SQL 196's conditions are all still there: enabled, armed, the listed companies, the check in its company, and its
  // own company's cleared deposit (now one of two ways in).
  for (const text of ['FROM public.check_auto_payouts a', 'JOIN public.check_intake_items c ON c.id = a.check_id AND c.tenant_id = a.tenant_id',
    'a.enabled', "a.status = 'armed'", 'a.tenant_id = ANY (p_tenant_ids)', "lower(d.status) = 'cleared'", 'd.tenant_id = c.tenant_id',
    'd.check_intake_item_id = a.check_id']) {
    assert.ok(oldQuery.includes(text), `SQL 196: ${text}`);
    assert.ok(query.includes(text), text);
  }
  // The fallback: an accepted deposit of the check's own company (submitted, Check Alt's reference, submitted_at), its
  // acceptance time, 4 Monday-to-Friday UTC dates, nothing returned or rejected for the check.
  for (const text of ["lower(d.status) = 'submitted'", 'd.checkalt_reference IS NOT NULL', 'd.submitted_at IS NOT NULL',
    'max(GREATEST(d.submitted_at, d.approved_at))', "lower(x.status) IN ('returned', 'rejected')", 'x.check_intake_item_id = a.check_id',
    "(v_now AT TIME ZONE 'UTC')::date", "(dep.accepted_at AT TIME ZONE 'UTC')::date", 'extract(isodow FROM', ') < 6',
    'dep.cleared\n            OR (dep.accepted_at IS NOT NULL AND NOT dep.came_back AND bd.business_days >= 4)']) {
    assert.ok(query.includes(text), text);
  }
  // A deposit of another company never counts as accepted (the same rule as cleared); the returned/rejected test is any
  // company's row for the check.
  const accepted = query.slice(query.indexOf('max(GREATEST'), query.indexOf('AS accepted_at'));
  assert.ok(accepted.includes('d.tenant_id = c.tenant_id'));
  const cameBack = query.slice(query.indexOf("lower(x.status) IN ('returned', 'rejected')") - 200, query.indexOf('AS came_back'));
  assert.doesNotMatch(cameBack, /tenant_id/);
  // The audit row of a claim: SQL 196's for a cleared deposit, its own for the fallback.
  const audit = claim.slice(claim.indexOf('      IF r.cleared THEN\n'), claim.indexOf('      check_id := r.check_id;'));
  const oldAudit = old[name].prosrc.slice(old[name].prosrc.indexOf('      INSERT INTO public.check_audit_log', old[name].prosrc.indexOf("SET status = 'claimed'")), old[name].prosrc.indexOf('      check_id := r.check_id;'));
  assert.ok(audit.includes(oldAudit.replace(/^ {6}/gm, '        ')), 'the cleared branch writes SQL 196\'s row');
  for (const text of ["'Automatic payout started: 4 business days passed since Check Alt accepted the deposit'", "'reason', 'deposit_age_fallback'",
    "'accepted_at', r.accepted_at", "'business_days', r.business_days", "'source', 'sql197'"]) {
    assert.ok(audit.includes(text), text);
  }
  assert.equal(claim.split('RETURN NEXT').length, 2, 'only a claimed row is returned');
  assert.doesNotMatch(TEXT.replace(/--[^\n]*/g, ''), /'[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'/i, 'no company or check id in the file');
  assert.match(TEXT, /RAISE EXCEPTION 'sql197_prerequisite_missing/);
  assert.match(TEXT, /RAISE EXCEPTION 'sql197_definer_cannot_read/);

  const spec = RELEASE_SQL_SPECS[KEY];
  assert.deepEqual(spec.functions, [{ identity: CLAIM, acl: [...ACL], result: CLAIM_RESULT,
    revokes: ['PUBLIC EXECUTE', 'anon EXECUTE', 'authenticated EXECUTE', 'service_role EXECUTE'] }]);
  assert.deepEqual(RELEASE_SQL_SPECS.sql196.functions.find((f) => f.identity === CLAIM), spec.functions[0]);
  assert.deepEqual(spec.definer_writes, [...RELATIONS]);
  for (const kind of ['tables', 'triggers', 'table_privileges', 'column_acl', 'acl_functions', 'dropped_functions', 'dropped_policies', 'views', 'indexes',
    'dropped_triggers', 'altered_columns', 'altered_relations', 'added_columns', 'constraints', 'policies', 'counts', 'extra_preconditions', 'render',
    'whole_tables', 'unique_covers']) {
    assert.equal(spec[kind], undefined, kind);
  }
  // The file's prerequisite block names the objects and columns of the spec, in order, and nothing else.
  const block = TEXT.slice(TEXT.indexOf('DO $sql197_prereq$'), TEXT.indexOf('$sql197_prereq$;'));
  const objects = [...block.matchAll(/^\s+\('([^']+)', (?:pg_catalog\.to_reg|\(SELECT r\.oid)/gm)].map((m) => m[1]);
  const pairs = [...block.matchAll(/\('([a-z_]+)', '([a-z_]+)'\)/g)].map((m) => [m[1], m[2]]);
  assert.equal(objects.length, 10);
  assert.equal(pairs.length, 31);
  assert.deepEqual(spec.prerequisites, [...objects, ...pairs.map(([table, column]) => `column public.${table}.${column}`)]);
  for (const column of ['approved_at', 'checkalt_reference', 'submitted_at']) assert.ok(spec.prerequisites.includes(`column public.checkalt_deposits.${column}`), column);
  assert.ok(spec.prerequisites.includes(CLAIM));
  // Outside the dollar-quoted bodies: two DO blocks, the one function, its revoke and grant; nothing dropped, altered
  // or written.
  const code = TEXT.replace(/--[^\n]*/g, '');
  const outside = code.replace(/\$([A-Za-z0-9_]*)\$[\s\S]*?\$\1\$/g, '$$body$$');
  const bare = outside.replace(/'(?:[^']|'')*'/g, "''");
  assert.deepEqual([...code.matchAll(/\bDO\s+\$([a-z0-9_]+)\$/g)].map((m) => m[1]), ['sql197_prereq', 'sql197_revoke']);
  assert.deepEqual([...outside.matchAll(/\bCREATE\s+(?:OR\s+REPLACE\s+)?(?:UNIQUE\s+)?(TABLE|INDEX|FUNCTION|POLICY|TRIGGER|VIEW)\s+(?:IF\s+NOT\s+EXISTS\s+)?(\S+?)(?:\(|\s)/gi)].map((m) => `${m[1].toUpperCase()} ${m[2]}`),
    ['FUNCTION public.aws_auto_payouts_claim']);
  assert.deepEqual([...bare.matchAll(/\b(GRANT|REVOKE)\s+[^;]+;/gi)].map((m) => m[0].replace(/\s+/g, ' ')), [
    'REVOKE ALL ON FUNCTION public.aws_auto_payouts_claim(timestamptz, integer, uuid[]) FROM PUBLIC;',
    'GRANT EXECUTE ON FUNCTION public.aws_auto_payouts_claim(timestamptz, integer, uuid[]) TO checksops;',
  ]);
  for (const forbidden of [/\bDROP\b/i, /\bALTER\b/i, /\bFORCE\b/i, /\bBEGIN\s*;/i, /\bCOMMIT\b/i, /\bTRUNCATE\b/i, /\bSECURITY\s+INVOKER\b/i, /\bTRIGGER\b/i,
    /\bDISABLE\b/i, /\bOWNER TO\b/i]) {
    assert.doesNotMatch(bare, forbidden, String(forbidden));
  }
  assert.deepEqual([...bare.matchAll(/\b(INSERT\s+INTO|DELETE\s+FROM|UPDATE\s+public\.)/gi)], []);
  // The function writes only SQL 196's table and the check audit log.
  for (const m of claim.matchAll(/\b(?:INSERT INTO|UPDATE|DELETE FROM)\s+(public\.[a-z_]+)/g)) {
    assert.ok(['public.check_auto_payouts', 'public.check_audit_log'].includes(m[1]), m[0]);
  }

  const scope = releaseUnrelatedScope(KEY);
  assert.deepEqual(scope.skip_functions, [...IDENTITIES]);
  const intended = releaseIntendedState(KEY, TEXT);
  assert.equal(intended.functions[CLAIM].result, SQL196_STATE.functions[CLAIM].result);
  assert.deepEqual(intended.functions[CLAIM].acl, [...ACL]);
  assert.match(releaseStateText(KEY, intended), /^release sql197 v1\n/);
  // The pre-state: SQL 196's claim, rendered exactly as SQL 196's own state renders it.
  const line = releaseStateText(KEY, PRE_STATE).split('\n').find((l) => l.startsWith(`function ${CLAIM}: `));
  assert.ok(releaseStateText('sql196', SQL196_STATE).split('\n').includes(line));
  // Pre-conditions: the prerequisites, SQL 196 applied, the definer reaching the relations it reads past RLS; the claim
  // owned by the login with no EXECUTE grant the file neither keeps nor revokes, and SQL 196's result.
  const base = {
    prerequisites_missing: [], predecessors_applied: true, successors_applied: [], dropped_function_callers: [], dependents: {},
    definer: Object.fromEntries(RELATIONS.map((t) => [t, true])),
  };
  const pre = (over = {}) => releaseSharedPreconditionFailures(KEY, { ...base, ...over }, TEXT);
  assert.deepEqual(pre(), []);
  assert.deepEqual(pre({ prerequisites_missing: ['column public.checkalt_deposits.approved_at'] }), ['prerequisites_present']);
  assert.deepEqual(pre({ prerequisites_missing: [CLAIM] }), ['prerequisites_present']);
  assert.deepEqual(pre({ predecessors_applied: false }), ['predecessors_applied']);
  for (const table of RELATIONS) assert.deepEqual(pre({ definer: { ...base.definer, [table]: false } }), ['definer_can_write_relations'], table);
  const fnRow = (over) => ({ functions: { [CLAIM]: { ...PRE_STATE.functions[CLAIM], exists: true, owner_is_login: true, ...over } } });
  assert.deepEqual(pre(fnRow({})), []);
  assert.deepEqual(pre(fnRow({ owner_is_login: false })), ['functions_owned_by_login']);
  assert.deepEqual(pre(fnRow({ acl: [...ACL, 'authenticated EXECUTE'] })), []);
  assert.deepEqual(pre(fnRow({ acl: [...ACL, 'other_role EXECUTE'] })), ['function_acl_replaceable']);
  assert.deepEqual(pre(fnRow({ result: 'SETOF record' })), ['function_results_match']);
});

test('PostgreSQL 16: SQL 197 through the executor: SQL 196 required, the pre-state as derived, the committed pin executable, a pending pin and drift cannot apply, one apply on the intended fingerprint, then refused; SQL 196 reads applied through SQL 197 while its other objects match; a re-run of SQL 197 keeps the fingerprint', { timeout: 600000 }, async (t) => {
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
  const fx = await releaseFixture(pg, 'pg-sql197-exec-', 62980, { extra: [SCHEMA] });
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
    const asOwner = async (...texts) => {
      const owner = await connectAs('checksops_admin');
      try {
        for (const text of texts) await owner.query(text);
      } finally {
        await owner.end();
      }
    };
    const bodyOf = async (identity) => (await admin.query('SELECT p.prosrc FROM pg_catalog.pg_proc p WHERE p.oid = pg_catalog.to_regprocedure($1)', [identity])).rows[0]?.prosrc ?? null;
    const old = releaseFunctionDefinitions(SQL196);
    const defs = releaseFunctionDefinitions(TEXT);

    // Without SQL 196: its table and claim are prerequisites and SQL 196 is the predecessor.
    await asOwner(SQL106, SQL97);
    const before196 = await inspect();
    assert.ok(before196.release_sql_inspect.prerequisites_missing.includes(CLAIM));
    assert.ok(before196.release_sql_inspect.prerequisites_missing.includes('public.check_auto_payouts'));
    assert.deepEqual(before196.release_sql_inspect.predecessors, { sql196: false });
    assert.ok(before196.precondition_failures.includes('predecessors_applied'));
    assert.ok(before196.precondition_failures.includes('prerequisites_present'));
    await asOwner(SQL196);
    assert.equal((await inspect('sql196')).already_applied, true);

    // SQL 196's claim in place: the derived pre-state.
    const r = await inspect();
    assert.deepEqual(r.precondition_failures, [], JSON.stringify(r.release_sql_inspect));
    assert.deepEqual(r.release_sql_inspect.prerequisites_missing, []);
    assert.deepEqual(r.release_sql_inspect.predecessors, { sql196: true });
    assert.equal(r.already_applied, false);
    assert.equal(r.live_definition_sha256, PRE, 'the live pre-state equals the one derived from SQL 196\'s bytes');
    assert.equal(await bodyOf(CLAIM), old.aws_auto_payouts_claim.prosrc);
    // The committed staging pin is staging-authorized on this state: executable, preconditions met.
    assert.equal(r.pin_executable, true);
    assert.equal(r.apply_preconditions_met, true);
    // A pending pin cannot apply, even on exactly this pre-state (pend a copy of the committed pin).
    const pendingCopy = Object.freeze({ ...pendingPin(PINS[KEY]), expected_live_definition_sha256: PRE });
    assert.equal((await handlerFor(connect, { pins: { [KEY]: pendingCopy } })(releaseEvent({ pin: pendingCopy }))).ok, false);
    assert.equal(await bodyOf(CLAIM), old.aws_auto_payouts_claim.prosrc);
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
    assert.equal(await bodyOf(CLAIM), defs.aws_auto_payouts_claim.prosrc);
    // SQL 196's other functions are untouched.
    for (const identity of SQL196_IDENTITIES.filter((i) => i !== CLAIM)) {
      assert.equal(await bodyOf(identity), old[identity.slice('public.'.length, identity.indexOf('('))].prosrc, identity);
    }
    assert.equal((await admin.query('SELECT has_function_privilege(\'checksops\', $1, \'EXECUTE\') AS a', [CLAIM])).rows[0].a, true);
    assert.equal((await admin.query('SELECT has_function_privilege(\'authenticated\', $1, \'EXECUTE\') AS a', [CLAIM])).rows[0].a, false);
    // A second apply: refused, the database already past the pinned pre-state.
    assert.notEqual((await apply(PRE)).ok, true);

    // SQL 196's own fingerprint has moved on (its claim is SQL 197's); it reads applied through SQL 197, and only while
    // its other objects match.
    assert.equal((await inspect('sql196')).already_applied, false);
    assert.deepEqual((await inspect()).release_sql_inspect.predecessors, { sql196: true });
    await admin.query(`GRANT EXECUTE ON FUNCTION ${FINISH} TO authenticated`);
    try {
      const drifted = await inspect();
      assert.equal(drifted.already_applied, true);
      assert.deepEqual(drifted.release_sql_inspect.predecessors, { sql196: false });
    } finally {
      await admin.query(`REVOKE EXECUTE ON FUNCTION ${FINISH} FROM authenticated`);
    }
    assert.deepEqual((await inspect()).release_sql_inspect.predecessors, { sql196: true });
    // A re-run of SQL 197's reviewed bytes keeps the fingerprint.
    await asOwner(TEXT);
    assert.equal((await inspect()).live_definition_sha256, PINS[KEY].intended_replacement_sha256);
  } finally {
    await fx.close();
  }
});
