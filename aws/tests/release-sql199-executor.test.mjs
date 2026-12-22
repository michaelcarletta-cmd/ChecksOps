/**
 * SQL 199 (aws/workflows/sql/199_wallet_topup.sql) in the staging guarded executor, on the release engine shared with
 * SQL 90-198 (scripts/deployment-guard/lib/release-sql-state.mjs). A company keeps money in its wallet (the daily robot)
 * and can have the shortfall of a check pulled from its bank when the check is sent to Check Alt (the early robot).
 * Owner 2026-12-17: "add pull early to part 2", "Build Part 2". release-sql90-97-executor.test.mjs runs what every release
 * key shares (SQL 199 included); this file covers what is new:
 *
 *   - the pin: staging-authorized (wave 91) from staging read-live run 50132009682, code-derived, selectable, packed, in step with the applied and retired production pin; predecessors SQL 97,
 *     SQL 106 and SQL 197, supersedes SQL 197 and SQL 196 (the claim replaced in place), with
 *     superseded_intended_sha256.sql197 and .sql196 derived from the files; SQL 196's and SQL 197's own values unchanged;
 *   - the file and spec: two new tables (RLS on, one SELECT policy each, SELECT only for checksops and authenticated),
 *     four new functions, and SQL 197's claim with its signature, result, attributes and ACL and a body that differs from
 *     SQL 197's only in the early-pull hold; the file's prerequisite list; the expected pre-state derived from SQL 197's
 *     bytes;
 *   - on PostgreSQL 16 (SQL 97, SQL 106, SQL 196 and SQL 197 applied as the owner): without SQL 197 the predecessor
 *     refuses; the pre-state read back as derived; the committed pin executable on it; a pending pin and drift cannot apply; one apply through
 *     the executor reaches the intended fingerprint, then is refused; SQL 197 and SQL 196 still read applied, now
 *     through SQL 199, and only while their other objects match; a re-run of SQL 199's bytes keeps the fingerprint.
 * The behavior is aws/tests/sql199-wallet-topup-pg.test.mjs.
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
  AUTHORIZED_SQL199_WALLET_TOPUP,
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
const KEY = 'sql199';
const CLAIM = 'public.aws_auto_payouts_claim(timestamp with time zone, integer, uuid[])';
const SET = 'public.aws_set_wallet_topup(uuid, text, boolean, uuid)';
const TAKE = 'public.aws_wallet_topup_claim(uuid, text, uuid, bigint, timestamp with time zone)';
const FINISH = 'public.aws_wallet_topup_finish(uuid, text, text, text)';
const OPEN = 'public.aws_wallet_topup_open_pulls(uuid[])';
/** One of SQL 196's functions SQL 197 and SQL 199 do not replace. */
const SQL196_FINISH = 'public.aws_auto_payout_finish(uuid, text, text)';
const SQL196_IDENTITIES = Object.freeze([
  'public.aws_check_auto_payout_shares(uuid)',
  'public.aws_set_check_auto_payout(uuid, boolean, uuid)',
  'public.aws_check_auto_payout(uuid)',
  CLAIM,
  SQL196_FINISH,
]);
const NEW_FUNCTIONS = Object.freeze([SET, TAKE, FINISH, OPEN]);
const IDENTITIES = Object.freeze([...NEW_FUNCTIONS, CLAIM]);
const JOB_ACL = Object.freeze(['checksops EXECUTE', 'owner EXECUTE']);
const SET_ACL = Object.freeze(['authenticated EXECUTE', 'checksops EXECUTE', 'owner EXECUTE']);
const CLAIM_RESULT = 'TABLE(check_id uuid, tenant_id uuid, send_key uuid, snapshot jsonb, enabled_by uuid, stepup_log_id uuid, claimed_at timestamp with time zone)';
const OPEN_RESULT = 'TABLE(pull_id uuid, tenant_id uuid, kind text, check_id uuid, amount_cents bigint, status text, moov_transfer_id text, acted_as uuid, created_at timestamp with time zone)';
const ROBOTS = 'public.tenant_wallet_topup';
const PULLS = 'public.wallet_topup_pulls';
const RELATIONS = Object.freeze(['public.tenants', 'public.tenant_users', 'public.financial_stepup_log', 'public.tenant_wallet_funding_settings',
  'public.check_auto_payouts', 'public.check_intake_items', 'public.checkalt_deposits', 'public.check_stakeholders', 'public.check_audit_log',
  'public.payment_transfers']);
const sha = (text) => createHash('sha256').update(text).digest('hex');
const TEXT = fs.readFileSync(path.join(ROOT, PINS[KEY].filename), 'utf8');
const SQL196 = fs.readFileSync(path.join(ROOT, PINS.sql196.filename), 'utf8');
const SQL197 = fs.readFileSync(path.join(ROOT, PINS.sql197.filename), 'utf8');
const SQL97 = fs.readFileSync(path.join(ROOT, PINS.sql97.filename), 'utf8');
const SQL106 = fs.readFileSync(path.join(ROOT, PINS.sql106.filename), 'utf8');
/** The pre-state both databases are expected to have: SQL 197's claim, everything else of the file absent. */
const SQL197_STATE = releaseIntendedState('sql197', SQL197);
const PRE_STATE = Object.freeze({ functions: { [CLAIM]: SQL197_STATE.functions[CLAIM] } });
const PRE = releaseStateHash(KEY, PRE_STATE);
const FILES = Object.freeze(Object.fromEntries(RELEASE_SQL_KEYS.map((key) => [key, path.join(ROOT, PINS[key].filename)])));
const READ_ONLY_STATEMENT_RE = /^\s*(SELECT|WITH|SAVEPOINT|RELEASE|ROLLBACK|BEGIN READ ONLY)\b/i;
const productionPin = () => JSON.parse(fs.readFileSync(path.join(ROOT, RELEASE_SQL_SPECS[KEY].production_pin_rel), 'utf8'));
/** The one block SQL 199 adds to SQL 197's claim: an armed check waits while its early pull is open. */
const HOLD = `       -- SQL 199: the check's early pull has not landed yet; the payout waits (the row stays armed).
       AND NOT EXISTS (
         SELECT 1 FROM public.wallet_topup_pulls p
          WHERE p.kind = 'early'
            AND p.check_id = a.check_id
            AND p.status IN ('claimed', 'submitted', 'unknown')
       )
`;

/**
 * What SQL 196, SQL 197 and SQL 199 read beyond the release fixture: SQL 197's schema (as aws/tests/release-sql197-
 * executor.test.mjs builds it) and the funding settings (the columns SQL 199 reads, as the Lovable migration has them),
 * row security on; run as the superuser before the handover.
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
CREATE TABLE public.tenant_wallet_funding_settings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id uuid NOT NULL UNIQUE REFERENCES public.tenants(id) ON DELETE CASCADE,
  auto_funding_enabled boolean NOT NULL DEFAULT false, funding_bank_account_id uuid,
  target_wallet_balance_cents bigint NOT NULL DEFAULT 0 CHECK (target_wallet_balance_cents >= 0),
  maximum_single_pull_cents bigint NOT NULL DEFAULT 2500000 CHECK (maximum_single_pull_cents >= 0),
  maximum_daily_pull_cents bigint NOT NULL DEFAULT 5000000 CHECK (maximum_daily_pull_cents >= 0),
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now());
ALTER TABLE public.tenant_wallet_funding_settings ENABLE ROW LEVEL SECURITY;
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
  process.env.SQL_EXECUTOR_CONSUMED_PATH = path.join(os.tmpdir(), `sql199-exec-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.json`);
  process.env.EXECUTOR_IDENTITY = 'checksops-staging-guarded-sql-executor';
  return createHandler({ connect, now: () => Date.parse(NOW), releaseSqlFiles: FILES, releaseSqlPins: { ...PINS, ...pins } });
}

test('pin: SQL 199 staging-authorized from its read-live, code-derived, selectable, packed, in step with the applied and retired production pin; predecessors SQL 97, SQL 106 and SQL 197, supersedes SQL 197 and SQL 196; the derived pre-state', () => {
  const pin = PINS[KEY];
  const spec = RELEASE_SQL_SPECS[KEY];
  const packed = Object.fromEntries(EXECUTOR_PACK_MEMBERS);
  const workflow = fs.readFileSync(path.join(ROOT, '.github/workflows/guarded-staging-sql-executor.yml'), 'utf8');
  assert.equal(AUTHORIZED_SQL199_WALLET_TOPUP, pin);
  assert.equal(pin.filename, 'aws/workflows/sql/199_wallet_topup.sql');
  assert.equal(pin.migration_id, '199_wallet_topup');
  assert.equal(spec.choice, 'sql199-wallet-topup');
  assert.doesNotMatch(spec.choice, /production/);
  assert.equal(sha(TEXT), pin.source_sha256);
  // Staging apply authorized (owner approved 2026-12-17) from staging read-live run 50132009682: already_applied false,
  // precondition_failures []. It read the derived pre-state (SQL 197's claim in place, everything else absent).
  assertStagingPinState(assert, KEY, pin);
  assert.equal(pin.execute, true);
  assert.equal(pin.authorization, 'Owner approved 2026-12-17: staging apply (wave 91) from staging read-live run 50132009682');
  assert.equal(pin.expected_live_definition_sha256, PRE);
  assert.equal(pin.expected_live_definition_sha256, '0b2d6b74cce0c400f7c361aa8b0496ce8d5c0839c242618b3f65bae6f3e45094');
  assert.equal(releaseIntendedHash(KEY, TEXT), pin.intended_replacement_sha256);
  assert.notEqual(PRE, pin.intended_replacement_sha256);
  assert.notEqual(PRE, releaseStateHash(KEY, {}), 'the pre-state is SQL 197\'s claim, not an absent one');
  assert.ok(RELEASE_STAGING_SQL_KEYS.includes(KEY));
  // SQL 197 and SQL 196 after SQL 199: their objects as they render them, the claim as SQL 199 renders it. Their own
  // intended values are unchanged.
  assert.deepEqual(Object.keys(pin.superseded_intended_sha256), ['sql197', 'sql196']);
  assert.equal(releaseSupersededIntendedHash('sql197', SQL197, KEY, TEXT), pin.superseded_intended_sha256.sql197);
  assert.equal(releaseSupersededIntendedHash('sql196', SQL196, KEY, TEXT), pin.superseded_intended_sha256.sql196);
  assert.notEqual(pin.superseded_intended_sha256.sql197, releaseIntendedHash('sql197', SQL197));
  assert.notEqual(pin.superseded_intended_sha256.sql196, releaseIntendedHash('sql196', SQL196));
  assert.notEqual(pin.superseded_intended_sha256.sql196, PINS.sql197.superseded_intended_sha256.sql196, 'SQL 196 after SQL 199 is not SQL 196 after SQL 197');
  assert.equal(releaseIntendedHash('sql197', SQL197), PINS.sql197.intended_replacement_sha256);
  assert.equal(releaseIntendedHash('sql196', SQL196), PINS.sql196.intended_replacement_sha256);
  // The runbook names the pre-state and intended state (derived here), the fingerprints and the source.
  const runbook = fs.readFileSync(path.join(ROOT, 'ops/production-sql-199-apply.md'), 'utf8');
  for (const value of [PRE, pin.intended_replacement_sha256, pin.source_sha256, pin.superseded_intended_sha256.sql197, pin.superseded_intended_sha256.sql196]) {
    assert.ok(runbook.includes(value), value);
  }
  assert.ok(runbook.includes(`\`\`\`\n${releaseStateText(KEY, releaseIntendedState(KEY, TEXT))}\n\`\`\``));
  assert.ok(runbook.includes(`\`\`\`\n${releaseStateText(KEY, PRE_STATE)}\n\`\`\``));
  assert.ok(runbook.includes("**Status:** applied in staging (wave 91, 2026-12-17, apply run 50149355942); staging acceptance: the staging apply under the owner's run approval; production pin execute-authorized on production's own pre-state (read-only inspect SSM `dd94f37b-a5bd-46ab-9d4f-37455fb94768`, 2026-12-18) by the owner-approved pin change; applied to production (2026-12-18); the production pin is retired (`execute: false`)."));
  assert.ok(AUTHORIZED_STAGING_SQL.includes(pin));
  assert.equal(resolveAuthorizedMigration({ filename: pin.filename }), pin);
  assert.equal(MIGRATIONS[spec.choice], pin);
  assert.equal(packed[pin.filename], `sql/${path.basename(pin.filename)}`);
  assert.match(workflow, new RegExp(`- ${spec.choice}\\n`));
  assert.match(workflow, /node --test aws\/tests\/release-sql199-executor\.test\.mjs/);
  assert.deepEqual([...pin.function_identities], [...IDENTITIES]);
  assert.deepEqual(spec.functions.map((fn) => fn.identity), [...IDENTITIES]);
  assert.deepEqual(spec.predecessors, ['sql97', 'sql106', 'sql197']);
  assert.deepEqual(spec.supersedes, ['sql197', 'sql196']);
  for (const absent of ['runs_before', 'refuse_after', 'production_only', 'production_noop']) assert.equal(spec[absent], undefined, absent);
  // SQL 197 and SQL 199 supersede SQL 196; only SQL 199 supersedes SQL 197; nothing supersedes, refuses after or
  // depends on SQL 199.
  assert.deepEqual(RELEASE_SQL_KEYS.filter((key) => (RELEASE_SQL_SPECS[key].supersedes || []).includes('sql196')), ['sql197', KEY]);
  assert.deepEqual(RELEASE_SQL_KEYS.filter((key) => (RELEASE_SQL_SPECS[key].supersedes || []).includes('sql197')), [KEY]);
  assert.deepEqual(RELEASE_SQL_KEYS.filter((key) => (RELEASE_SQL_SPECS[key].supersedes || []).includes(KEY)
    || (RELEASE_SQL_SPECS[key].refuse_after || []).some((m) => m.key === KEY)
    || (RELEASE_SQL_SPECS[key].predecessors || []).includes(KEY)), []);
  // No other release migration defines the four new functions; only SQL 196 and SQL 197 the claim, and only SQL 196 its
  // other functions; none names the two new tables.
  for (const key of RELEASE_SQL_KEYS.filter((k) => k !== KEY)) {
    const other = RELEASE_SQL_SPECS[key];
    const touched = [...(other.functions || []).map((fn) => fn.identity), ...(other.dropped_functions || []), ...(other.acl_functions || []).map((fn) => fn.identity)];
    assert.ok(!touched.some((identity) => NEW_FUNCTIONS.includes(identity)), key);
    assert.ok(!touched.includes(CLAIM) || ['sql196', 'sql197'].includes(key), key);
    assert.doesNotMatch(JSON.stringify(other), /tenant_wallet_topup|wallet_topup_pulls/, key);
  }
  // Under aws/ and supabase/migrations only SQL 196, SQL 197 and this file define the claim, and only this file the
  // four new functions.
  const sqlFiles = execFileSync('git', ['-C', ROOT, 'ls-files', '--cached', '--others', '--exclude-standard', 'aws/**/*.sql', 'supabase/migrations/*.sql'], { encoding: 'utf8' }).split('\n').filter(Boolean);
  const defining = (name) => sqlFiles.filter((file) => new RegExp(`CREATE\\s+(?:OR\\s+REPLACE\\s+)?FUNCTION\\s+public\\.${name}\\b`, 'i').test(fs.readFileSync(path.join(ROOT, file), 'utf8')));
  assert.deepEqual(defining('aws_auto_payouts_claim'), [PINS.sql196.filename, PINS.sql197.filename, pin.filename]);
  for (const name of ['aws_set_wallet_topup', 'aws_wallet_topup_claim', 'aws_wallet_topup_finish', 'aws_wallet_topup_open_pulls']) {
    assert.deepEqual(defining(name), [pin.filename], name);
  }
  const prod = productionPin();
  assert.equal(prod.migration, KEY);
  assert.equal(prod.intended_replacement_sha256, pin.intended_replacement_sha256);
  assert.equal(prod.intended_post_state.fingerprint, pin.intended_replacement_sha256);
  assert.equal(prod.staging_pin_commit, pin.commit);
  assert.equal(prod.source_sha256, pin.source_sha256);
  assert.deepEqual(prod.function_identities, [...pin.function_identities]);
  assert.deepEqual(prod.predecessors, ['sql97', 'sql106', 'sql197']);
  // Production pin execute-authorized (owner-approved pin change of 2026-12-18) on the staging apply. Its pre-state is
  // production's own (read-only inspect SSM dd94f37b): SQL 197's claim, every new object of the file absent, the same as the staging pin's.
  // Then applied 2026-12-18 (the owner's "Yes" to the SQL 199 change on the production database) and retired.
  assert.equal(prod.execute, false);
  assert.match(prod.authorization, /^Applied to production on 2026-12-18; execute is false again/);
  assert.equal(prod.applied.result, 'applied');
  assert.equal(prod.expected_live_definition_sha256, prod.production_inspect.live_definition_sha256);
  assert.equal(prod.expected_live_definition_sha256, PRE);
  assert.equal(prod.expected_live_definition_sha256, pin.expected_live_definition_sha256);
  assert.notEqual(prod.expected_live_definition_sha256, pin.intended_replacement_sha256);
  assert.equal(prod.production_inspect.status, 'recorded');
  assert.equal(prod.staging_acceptance.ok, true);
  assert.equal(prod.staging_acceptance.reference, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/50149355942');
  assert.ok(prod.production_inspect.note.includes(PRE));
  assert.ok(prod.order_note.includes(PRE));
  assert.ok(prod.order_note.includes(pin.superseded_intended_sha256.sql197));
  assert.ok(prod.order_note.includes(pin.superseded_intended_sha256.sql196));
  assert.ok(prod.order_note.includes('"add pull early to part 2", "Build Part 2"'));
  assert.ok(prod.intended_post_state.note.includes(pin.intended_replacement_sha256));
  // SQL 196's and SQL 197's staging pins as committed; this change does not touch them.
  assert.equal(PINS.sql196.execute, true, 'the staging sql196 pin as committed');
  assert.equal(PINS.sql196.superseded_intended_sha256, undefined);
  assert.deepEqual(Object.keys(PINS.sql197.superseded_intended_sha256), ['sql196']);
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

test('reviewed file and spec: two new tables, four new functions, and SQL 197\'s claim with the early-pull hold only; the file\'s prerequisite list; pre-conditions', () => {
  assert.equal(releaseSqlExecutableText(KEY, TEXT), TEXT);
  const defs = releaseFunctionDefinitions(TEXT);
  const old = releaseFunctionDefinitions(SQL197);
  assert.deepEqual(Object.keys(defs), ['aws_set_wallet_topup', 'aws_wallet_topup_claim', 'aws_wallet_topup_finish', 'aws_wallet_topup_open_pulls', 'aws_auto_payouts_claim']);
  // The claim: SQL 197's attributes and result; the body SQL 197's byte for byte but for the one hold block.
  const name = 'aws_auto_payouts_claim';
  for (const field of ['language', 'volatility', 'parallel', 'security_definer', 'result']) assert.equal(defs[name][field], old[name][field], field);
  assert.deepEqual([...defs[name].config].sort(), [...old[name].config].sort());
  assert.equal(defs[name].prosrc.split(HOLD).length, 2, 'the hold appears once');
  assert.equal(defs[name].prosrc.replace(HOLD, ''), old[name].prosrc);
  // The new functions: SECURITY DEFINER, search_path public, row_security off.
  for (const fn of ['aws_set_wallet_topup', 'aws_wallet_topup_claim', 'aws_wallet_topup_finish', 'aws_wallet_topup_open_pulls']) {
    assert.equal(defs[fn].security_definer, true, fn);
    assert.deepEqual([...defs[fn].config].sort(), ['row_security=off', 'search_path=public'], fn);
  }
  // Each function writes only its own tables and the check audit log.
  const writes = Object.fromEntries(Object.entries(defs).map(([fn, d]) => [fn, [...new Set([...d.prosrc.matchAll(/\b(?:INSERT INTO|UPDATE|DELETE FROM)\s+(public\.[a-z_]+)/g)].map((m) => m[1]))].sort()]));
  assert.deepEqual(writes, {
    aws_set_wallet_topup: [ROBOTS],
    aws_wallet_topup_claim: ['public.check_audit_log', PULLS],
    aws_wallet_topup_finish: ['public.check_audit_log', ROBOTS, PULLS],
    aws_wallet_topup_open_pulls: [],
    aws_auto_payouts_claim: ['public.check_audit_log', 'public.check_auto_payouts'],
  });
  // The turn-on needs its own step-up action key, fresh (900 s); a 'failed' pull stops the robots only once it reached
  // Moov, a 'returned' one always.
  assert.match(defs.aws_set_wallet_topup.prosrc, /'wallet\.topup_authorize'/);
  assert.match(defs.aws_set_wallet_topup.prosrc, /900/);
  assert.match(defs.aws_wallet_topup_finish.prosrc, /IF p_status = 'returned' OR \(p_status = 'failed' AND v_row\.moov_transfer_id IS NOT NULL\) THEN/);
  assert.doesNotMatch(TEXT.replace(/--[^\n]*/g, ''), /'[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'/i, 'no company or check id in the file');
  assert.match(TEXT, /RAISE EXCEPTION 'sql199_prerequisite_missing/);
  assert.match(TEXT, /RAISE EXCEPTION 'sql199_definer_cannot_read/);

  const spec = RELEASE_SQL_SPECS[KEY];
  const revokes = (extra) => ['PUBLIC EXECUTE', 'anon EXECUTE', ...extra, 'service_role EXECUTE'];
  assert.deepEqual(spec.functions, [
    { identity: SET, acl: [...SET_ACL], revokes: revokes([]) },
    { identity: TAKE, acl: [...JOB_ACL], revokes: revokes(['authenticated EXECUTE']) },
    { identity: FINISH, acl: [...JOB_ACL], revokes: revokes(['authenticated EXECUTE']) },
    { identity: OPEN, acl: [...JOB_ACL], result: OPEN_RESULT, revokes: revokes(['authenticated EXECUTE']) },
    { identity: CLAIM, acl: [...JOB_ACL], result: CLAIM_RESULT, revokes: revokes(['authenticated EXECUTE']) },
  ]);
  assert.deepEqual(RELEASE_SQL_SPECS.sql197.functions.find((f) => f.identity === CLAIM), spec.functions[4]);
  assert.deepEqual(spec.definer_writes, [...RELATIONS]);
  assert.deepEqual(spec.tables.map((t) => [t.name, t.rls, t.forced, t.acl]), [
    [ROBOTS, true, false, ['authenticated SELECT', 'checksops SELECT']],
    [PULLS, true, false, ['authenticated SELECT', 'checksops SELECT']],
  ]);
  assert.deepEqual(spec.policies.map((p) => [p.table, p.name, p.cmd, p.roles, p.permissive, p.with_check]), [
    [ROBOTS, 'aws_select_tenant_wallet_topup', 'SELECT', ['authenticated'], true, null],
    [PULLS, 'aws_select_wallet_topup_pulls', 'SELECT', ['authenticated'], true, null],
  ]);
  for (const p of spec.policies) assert.equal(p.qual, '(public.aws_is_cross_tenant_reader() OR public.aws_can_access_tenant(tenant_id))');
  for (const kind of ['triggers', 'table_privileges', 'column_acl', 'acl_functions', 'dropped_functions', 'dropped_policies', 'views', 'indexes',
    'dropped_triggers', 'altered_columns', 'altered_relations', 'added_columns', 'constraints', 'counts', 'extra_preconditions', 'render',
    'whole_tables', 'unique_covers']) {
    assert.equal(spec[kind], undefined, kind);
  }
  // The file's prerequisite block names the objects and columns of the spec, in order, and nothing else.
  const block = TEXT.slice(TEXT.indexOf('DO $sql199_prereq$'), TEXT.indexOf('$sql199_prereq$;'));
  const objects = [...block.matchAll(/^\s+\('([^']+)', (?:pg_catalog\.to_reg|\(SELECT r\.oid)/gm)].map((m) => m[1]);
  const pairs = [...block.matchAll(/\('([a-z_]+)', '([a-z_]+)'\)/g)].map((m) => [m[1], m[2]]);
  assert.equal(objects.length, 20);
  assert.equal(pairs.length, 46);
  assert.deepEqual(spec.prerequisites, [...objects, ...pairs.map(([table, column]) => `column public.${table}.${column}`)]);
  for (const column of ['funding_bank_account_id', 'maximum_single_pull_cents', 'maximum_daily_pull_cents']) {
    assert.ok(spec.prerequisites.includes(`column public.tenant_wallet_funding_settings.${column}`), column);
  }
  for (const name of [CLAIM, 'public.check_auto_payouts', 'public.aws_financial_stepup_log_writer_guard()']) assert.ok(spec.prerequisites.includes(name), name);
  // Outside the dollar-quoted bodies: four DO blocks, the two tables with their indexes and policies, the five functions,
  // the revokes and grants; no DROP but the two policies', no ALTER but RLS on the two new tables, no row written.
  const code = TEXT.replace(/--[^\n]*/g, '');
  const outside = code.replace(/\$([A-Za-z0-9_]*)\$[\s\S]*?\$\1\$/g, '$$body$$');
  const bare = outside.replace(/'(?:[^']|'')*'/g, "''");
  assert.deepEqual([...code.matchAll(/\bDO\s+\$([a-z0-9_]+)\$/g)].map((m) => m[1]), ['sql199_prereq', 'sql199_table_acl', 'sql199_revoke']);
  assert.deepEqual([...outside.matchAll(/\bCREATE\s+(?:OR\s+REPLACE\s+)?(?:UNIQUE\s+)?(TABLE|INDEX|FUNCTION|POLICY|TRIGGER|VIEW)\s+(?:IF\s+NOT\s+EXISTS\s+)?(\S+?)(?:\(|\s)/gi)].map((m) => `${m[1].toUpperCase()} ${m[2]}`), [
    `TABLE ${ROBOTS}`, 'POLICY aws_select_tenant_wallet_topup', `TABLE ${PULLS}`, 'INDEX wallet_topup_pulls_daily_once_idx',
    'INDEX wallet_topup_pulls_early_once_idx', 'INDEX wallet_topup_pulls_tenant_status_idx', 'POLICY aws_select_wallet_topup_pulls',
    'FUNCTION public.aws_set_wallet_topup', 'FUNCTION public.aws_wallet_topup_claim', 'FUNCTION public.aws_wallet_topup_finish',
    'FUNCTION public.aws_wallet_topup_open_pulls', 'FUNCTION public.aws_auto_payouts_claim',
  ]);
  assert.deepEqual([...bare.matchAll(/\b(GRANT|REVOKE)\s+[^;]+;/gi)].map((m) => m[0].replace(/\s+/g, ' ')), [
    `GRANT SELECT ON TABLE ${ROBOTS} TO checksops, authenticated;`,
    `GRANT SELECT ON TABLE ${PULLS} TO checksops, authenticated;`,
    'REVOKE ALL ON FUNCTION public.aws_set_wallet_topup(uuid, text, boolean, uuid) FROM PUBLIC;',
    'REVOKE ALL ON FUNCTION public.aws_wallet_topup_claim(uuid, text, uuid, bigint, timestamptz) FROM PUBLIC;',
    'REVOKE ALL ON FUNCTION public.aws_wallet_topup_finish(uuid, text, text, text) FROM PUBLIC;',
    'REVOKE ALL ON FUNCTION public.aws_wallet_topup_open_pulls(uuid[]) FROM PUBLIC;',
    'REVOKE ALL ON FUNCTION public.aws_auto_payouts_claim(timestamptz, integer, uuid[]) FROM PUBLIC;',
    'GRANT EXECUTE ON FUNCTION public.aws_set_wallet_topup(uuid, text, boolean, uuid) TO checksops, authenticated;',
    'GRANT EXECUTE ON FUNCTION public.aws_wallet_topup_claim(uuid, text, uuid, bigint, timestamptz) TO checksops;',
    'GRANT EXECUTE ON FUNCTION public.aws_wallet_topup_finish(uuid, text, text, text) TO checksops;',
    'GRANT EXECUTE ON FUNCTION public.aws_wallet_topup_open_pulls(uuid[]) TO checksops;',
    'GRANT EXECUTE ON FUNCTION public.aws_auto_payouts_claim(timestamptz, integer, uuid[]) TO checksops;',
  ]);
  assert.deepEqual([...bare.matchAll(/\bDROP\s+[^;]+;/gi)].map((m) => m[0].replace(/\s+/g, ' ')), [
    `DROP POLICY IF EXISTS aws_select_tenant_wallet_topup ON ${ROBOTS};`,
    `DROP POLICY IF EXISTS aws_select_wallet_topup_pulls ON ${PULLS};`,
  ]);
  assert.deepEqual([...bare.matchAll(/\bALTER\s+[^;]+;/gi)].map((m) => m[0].replace(/\s+/g, ' ')), [
    `ALTER TABLE ${ROBOTS} ENABLE ROW LEVEL SECURITY;`,
    `ALTER TABLE ${PULLS} ENABLE ROW LEVEL SECURITY;`,
  ]);
  for (const forbidden of [/\bFORCE\b/i, /\bBEGIN\s*;/i, /\bCOMMIT\b/i, /\bTRUNCATE\b/i, /\bSECURITY\s+INVOKER\b/i, /\bTRIGGER\b/i, /\bDISABLE\b/i, /\bOWNER TO\b/i]) {
    assert.doesNotMatch(bare, forbidden, String(forbidden));
  }
  assert.deepEqual([...bare.matchAll(/\b(INSERT\s+INTO|DELETE\s+FROM|UPDATE\s+public\.)/gi)], []);

  const scope = releaseUnrelatedScope(KEY);
  assert.deepEqual(scope.skip_functions, [...IDENTITIES]);
  const intended = releaseIntendedState(KEY, TEXT);
  assert.equal(intended.functions[CLAIM].result, SQL197_STATE.functions[CLAIM].result);
  assert.deepEqual(intended.functions[CLAIM].acl, [...JOB_ACL]);
  assert.deepEqual(intended.functions[SET].acl, [...SET_ACL]);
  assert.match(releaseStateText(KEY, intended), /^release sql199 v1\n/);
  // The pre-state: SQL 197's claim, rendered exactly as SQL 197's own state renders it.
  const line = releaseStateText(KEY, PRE_STATE).split('\n').find((l) => l.startsWith(`function ${CLAIM}: `));
  assert.ok(releaseStateText('sql197', SQL197_STATE).split('\n').includes(line));
  // Pre-conditions: the prerequisites, the predecessors applied, the definer reaching the relations it reads past RLS;
  // the claim owned by the login with no EXECUTE grant the file neither keeps nor revokes, and SQL 197's result.
  const base = {
    prerequisites_missing: [], predecessors_applied: true, successors_applied: [], dropped_function_callers: [], dependents: {},
    definer: Object.fromEntries(RELATIONS.map((t) => [t, true])),
  };
  const pre = (over = {}) => releaseSharedPreconditionFailures(KEY, { ...base, ...over }, TEXT);
  assert.deepEqual(pre(), []);
  assert.deepEqual(pre({ prerequisites_missing: ['column public.tenant_wallet_funding_settings.funding_bank_account_id'] }), ['prerequisites_present']);
  assert.deepEqual(pre({ prerequisites_missing: [CLAIM] }), ['prerequisites_present']);
  assert.deepEqual(pre({ predecessors_applied: false }), ['predecessors_applied']);
  for (const table of RELATIONS) assert.deepEqual(pre({ definer: { ...base.definer, [table]: false } }), ['definer_can_write_relations'], table);
  const fnRow = (over) => ({ functions: { [CLAIM]: { ...PRE_STATE.functions[CLAIM], exists: true, owner_is_login: true, ...over } } });
  assert.deepEqual(pre(fnRow({})), []);
  assert.deepEqual(pre(fnRow({ owner_is_login: false })), ['functions_owned_by_login']);
  assert.deepEqual(pre(fnRow({ acl: [...JOB_ACL, 'authenticated EXECUTE'] })), []);
  assert.deepEqual(pre(fnRow({ acl: [...JOB_ACL, 'other_role EXECUTE'] })), ['function_acl_replaceable']);
  assert.deepEqual(pre(fnRow({ result: 'SETOF record' })), ['function_results_match']);
});

test('PostgreSQL 16: SQL 199 through the executor: SQL 197 required, the pre-state as derived, the committed pin executable, a pending pin and drift cannot apply, one apply on the intended fingerprint, then refused; SQL 197 and SQL 196 read applied through SQL 199 while their other objects match; a re-run of SQL 199 keeps the fingerprint', { timeout: 600000 }, async (t) => {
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
  const fx = await releaseFixture(pg, 'pg-sql199-exec-', 63080, { extra: [SCHEMA] });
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
    const exists = async (name) => (await admin.query('SELECT pg_catalog.to_regclass($1) IS NOT NULL AS e', [name])).rows[0].e;
    const old = releaseFunctionDefinitions(SQL197);
    const sql196 = releaseFunctionDefinitions(SQL196);
    const defs = releaseFunctionDefinitions(TEXT);

    // Without SQL 196: its table and claim are prerequisites; without SQL 197: the predecessor.
    await asOwner(SQL106, SQL97);
    const before196 = await inspect();
    assert.ok(before196.release_sql_inspect.prerequisites_missing.includes(CLAIM));
    assert.ok(before196.release_sql_inspect.prerequisites_missing.includes('public.check_auto_payouts'));
    assert.ok(before196.precondition_failures.includes('prerequisites_present'));
    await asOwner(SQL196);
    const before197 = await inspect();
    assert.deepEqual(before197.release_sql_inspect.prerequisites_missing, []);
    assert.deepEqual(before197.release_sql_inspect.predecessors, { sql97: true, sql106: true, sql197: false });
    assert.ok(before197.precondition_failures.includes('predecessors_applied'));
    await asOwner(SQL197);
    assert.equal((await inspect('sql197')).already_applied, true);

    // SQL 197's claim in place, nothing of SQL 199's: the derived pre-state.
    const r = await inspect();
    assert.deepEqual(r.precondition_failures, [], JSON.stringify(r.release_sql_inspect));
    assert.deepEqual(r.release_sql_inspect.prerequisites_missing, []);
    assert.deepEqual(r.release_sql_inspect.predecessors, { sql97: true, sql106: true, sql197: true });
    assert.equal(r.already_applied, false);
    assert.equal(r.live_definition_sha256, PRE, 'the live pre-state equals the one derived from SQL 197\'s bytes');
    assert.equal(await bodyOf(CLAIM), old.aws_auto_payouts_claim.prosrc);
    // The committed staging pin is staging-authorized on this state: executable, preconditions met.
    assert.equal(r.pin_executable, true);
    assert.equal(r.apply_preconditions_met, true);
    // A pending pin cannot apply, even on exactly this pre-state (pend a copy of the committed pin).
    const pendingCopy = Object.freeze({ ...pendingPin(PINS[KEY]), expected_live_definition_sha256: PRE });
    assert.equal((await handlerFor(connect, { pins: { [KEY]: pendingCopy } })(releaseEvent({ pin: pendingCopy }))).ok, false);
    assert.equal(await exists(ROBOTS), false);
    assert.equal(await bodyOf(CLAIM), old.aws_auto_payouts_claim.prosrc);
    // Drift between the recorded pre-state and the apply refuses.
    assert.equal((await apply('f'.repeat(64))).code, CODES.DEPLOYMENT_COLLISION);
    assert.equal((await inspect()).live_definition_sha256, PRE);
    assert.equal(await exists(PULLS), false);

    const applied = await apply(PRE);
    assert.equal(applied.ok, true, JSON.stringify(applied));
    assert.equal(applied.details.receipt.before_hash, PRE);
    assert.equal(applied.details.receipt.after_hash, PINS[KEY].intended_replacement_sha256);
    const after = await inspect();
    assert.equal(after.already_applied, true);
    assert.deepEqual(after.precondition_failures, []);
    assert.equal(after.live_definition_sha256, PINS[KEY].intended_replacement_sha256);
    for (const identity of IDENTITIES) {
      assert.equal(await bodyOf(identity), defs[identity.slice('public.'.length, identity.indexOf('('))].prosrc, identity);
    }
    // SQL 196's other functions are untouched.
    for (const identity of SQL196_IDENTITIES.filter((i) => i !== CLAIM)) {
      assert.equal(await bodyOf(identity), sql196[identity.slice('public.'.length, identity.indexOf('('))].prosrc, identity);
    }
    const can = async (role, identity) => (await admin.query('SELECT has_function_privilege($1, $2, \'EXECUTE\') AS a', [role, identity])).rows[0].a;
    for (const identity of IDENTITIES) assert.equal(await can('checksops', identity), true, identity);
    assert.equal(await can('authenticated', SET), true);
    for (const identity of [TAKE, FINISH, OPEN, CLAIM]) assert.equal(await can('authenticated', identity), false, identity);
    // A second apply: refused, the database already past the pinned pre-state.
    assert.notEqual((await apply(PRE)).ok, true);

    // SQL 197's and SQL 196's own fingerprints have moved on (the claim is SQL 199's); they read applied through SQL
    // 199, and only while their other objects match: SQL 196's finish (a drifted grant) for SQL 196, the claim (a drifted
    // grant) for both.
    assert.equal((await inspect('sql197')).already_applied, false);
    assert.equal((await inspect('sql196')).already_applied, false);
    assert.deepEqual((await inspect()).release_sql_inspect.predecessors, { sql97: true, sql106: true, sql197: true });
    assert.deepEqual((await inspect('sql197')).release_sql_inspect.predecessors, { sql196: true });
    await admin.query(`GRANT EXECUTE ON FUNCTION ${SQL196_FINISH} TO authenticated`);
    try {
      assert.deepEqual((await inspect('sql197')).release_sql_inspect.predecessors, { sql196: false });
      const drifted = await inspect();
      assert.equal(drifted.already_applied, true);
      assert.deepEqual(drifted.release_sql_inspect.predecessors, { sql97: true, sql106: true, sql197: true });
    } finally {
      await admin.query(`REVOKE EXECUTE ON FUNCTION ${SQL196_FINISH} FROM authenticated`);
    }
    await admin.query(`GRANT EXECUTE ON FUNCTION ${CLAIM} TO authenticated`);
    try {
      const drifted = await inspect();
      assert.equal(drifted.already_applied, false);
      assert.deepEqual(drifted.release_sql_inspect.predecessors, { sql97: true, sql106: true, sql197: false });
      assert.deepEqual((await inspect('sql197')).release_sql_inspect.predecessors, { sql196: false });
    } finally {
      await admin.query(`REVOKE EXECUTE ON FUNCTION ${CLAIM} FROM authenticated`);
    }
    assert.deepEqual((await inspect()).release_sql_inspect.predecessors, { sql97: true, sql106: true, sql197: true });
    assert.deepEqual((await inspect('sql197')).release_sql_inspect.predecessors, { sql196: true });
    // A drifted grant on a new table is not intended.
    await admin.query(`GRANT INSERT ON TABLE ${PULLS} TO checksops`);
    try {
      assert.equal((await inspect()).already_applied, false);
    } finally {
      await admin.query(`REVOKE INSERT ON TABLE ${PULLS} FROM checksops`);
    }
    // A re-run of SQL 199's reviewed bytes keeps the fingerprint.
    await asOwner(TEXT);
    assert.equal((await inspect()).live_definition_sha256, PINS[KEY].intended_replacement_sha256);
  } finally {
    await fx.close();
  }
});
