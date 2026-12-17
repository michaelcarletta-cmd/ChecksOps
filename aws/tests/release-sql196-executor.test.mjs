/**
 * SQL 196 (aws/workflows/sql/196_check_auto_payouts.sql) in the staging guarded executor, on the release engine shared
 * with SQL 90-195 (scripts/deployment-guard/lib/release-sql-state.mjs). Automatic stakeholder payouts for one check, the
 * database side. 2026-12-15: once a check's deposit has cleared, a scheduled job with no signed-in user is to send each
 * stakeholder the share set on the check; a check is paid at most once. release-sql90-97-executor.test.mjs runs what
 * every release key shares (SQL 196 included); this file covers what is new:
 *
 *   - the pin: staging-authorized (wave 88) from staging read-live run 49578297310, code-derived, selectable, packed, in step with the applied and retired production pin; predecessors SQL 97
 *     and SQL 106, nothing supersedes or refuses after it; the expected pre-state is the derived absent state;
 *   - the file and spec: one new table (RLS on, one SELECT policy, SELECT only for checksops and authenticated), five
 *     new SECURITY DEFINER functions (search_path public, row_security off; the job's two for checksops only, the shares
 *     function for the owner only); the file's prerequisite list is the spec's; the file creates, alters and drops
 *     nothing but its own objects; pre- and post-conditions;
 *   - on PostgreSQL 16: refused without SQL 97 and SQL 106; the pre-state read back as derived; refused with a column
 *     missing or under FORCE ROW LEVEL SECURITY on a relation the functions read; the committed pin executable on it; a pending pin, drift and
 *     an unexpected pre-state cannot apply; one apply through the executor reaches the intended fingerprint, then is
 *     refused.
 * The behavior is aws/tests/sql196-check-auto-payouts-pg.test.mjs.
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
  AUTHORIZED_SQL196_CHECK_AUTO_PAYOUTS,
  AUTHORIZED_STAGING_SQL,
  RELEASE_2026_10_17_PENDING_SQL_PINS as PINS,
  authorizationFingerprint,
  resolveAuthorizedMigration,
} from '../../scripts/deployment-guard/lib/sql-executor-auth.mjs';
import {
  RELEASE_SQL_KEYS,
  RELEASE_SQL_SPECS,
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
const NOW = '2026-12-15T12:00:00.000Z';
const KEY = 'sql196';
const PAYOUTS = 'public.check_auto_payouts';
const POLICY = 'aws_select_check_auto_payouts';
const SHARES = 'public.aws_check_auto_payout_shares(uuid)';
const SET = 'public.aws_set_check_auto_payout(uuid, boolean, uuid)';
const GET = 'public.aws_check_auto_payout(uuid)';
const CLAIM = 'public.aws_auto_payouts_claim(timestamp with time zone, integer, uuid[])';
const FINISH = 'public.aws_auto_payout_finish(uuid, text, text)';
const IDENTITIES = Object.freeze([SHARES, SET, GET, CLAIM, FINISH]);
const NAMES = Object.freeze(['aws_check_auto_payout_shares', 'aws_set_check_auto_payout', 'aws_check_auto_payout', 'aws_auto_payouts_claim', 'aws_auto_payout_finish']);
const CLAIM_RESULT = 'TABLE(check_id uuid, tenant_id uuid, send_key uuid, snapshot jsonb, enabled_by uuid, stepup_log_id uuid, claimed_at timestamp with time zone)';
const RELATIONS = Object.freeze(['public.tenants', 'public.tenant_users', 'public.financial_stepup_log', 'public.check_intake_items',
  'public.check_stakeholders', 'public.checkalt_deposits', 'public.check_audit_log', 'public.payment_transfers']);
const OWNER_ACL = Object.freeze(['owner EXECUTE']);
const API_ACL = Object.freeze(['authenticated EXECUTE', 'checksops EXECUTE', 'owner EXECUTE']);
const JOB_ACL = Object.freeze(['checksops EXECUTE', 'owner EXECUTE']);
const REVOKES_ALL = Object.freeze(['PUBLIC EXECUTE', 'anon EXECUTE', 'authenticated EXECUTE', 'service_role EXECUTE']);
const REVOKES_API = Object.freeze(['PUBLIC EXECUTE', 'anon EXECUTE', 'service_role EXECUTE']);
const TABLE_ACL = Object.freeze(['authenticated SELECT', 'checksops SELECT']);
const POLICY_QUAL = '(public.aws_is_cross_tenant_reader() OR public.aws_can_access_tenant(tenant_id))';
const sha = (text) => createHash('sha256').update(text).digest('hex');
/** A send leg of the check that counts as money already sent: every status but failed and canceled. */
const PRIOR_PAYOUT = `SELECT 1 FROM public.payment_transfers t
       WHERE t.check_id = p_check_id
         AND lower(COALESCE(t.status, '')) NOT IN ('failed', 'canceled', 'cancelled')`;
const TEXT = fs.readFileSync(path.join(ROOT, PINS[KEY].filename), 'utf8');
const SQL97 = fs.readFileSync(path.join(ROOT, PINS.sql97.filename), 'utf8');
const SQL106 = fs.readFileSync(path.join(ROOT, PINS.sql106.filename), 'utf8');
const FILES = Object.freeze(Object.fromEntries(RELEASE_SQL_KEYS.map((key) => [key, path.join(ROOT, PINS[key].filename)])));
const READ_ONLY_STATEMENT_RE = /^\s*(SELECT|WITH|SAVEPOINT|RELEASE|ROLLBACK|BEGIN READ ONLY)\b/i;
const productionPin = () => JSON.parse(fs.readFileSync(path.join(ROOT, RELEASE_SQL_SPECS[KEY].production_pin_rel), 'utf8'));
/** The pre-state both databases are expected to have: no table, policy or function of the file exists yet. */
const PRE = releaseStateHash(KEY, {});
const ABSENT_LINES = Object.freeze([
  ...IDENTITIES.map((identity) => `function ${identity}: absent`),
  `policy ${PAYOUTS} ${POLICY}: absent`,
  `table ${PAYOUTS}: absent`,
]);

/**
 * The step-up log's grants as production had them before SQL 106, and what SQL 196 reads beyond the release fixture (as
 * aws/tests/sql196-check-auto-payouts-pg.test.mjs builds it: the check amount, status and stage, SQL 194's fee columns,
 * the deposits, the send legs and the check audit log, row security on); run as the superuser before the handover.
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
  status text NOT NULL DEFAULT 'pending', submitted_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now());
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
    expiry: '2026-12-15T13:00:00.000Z',
    function_name: 'checksops-staging-guarded-sql-executor',
    build_timestamp: NOW,
    ...rest,
  };
  event.preflight_live_fingerprint = authorizationFingerprint(event);
  return event;
}
const inspectEvent = () => releaseEvent({ action: 'inspect', expected_live_definition_sha256: READ_LIVE_EXPECTED_SENTINEL });

function handlerFor(connect, { pins = {} } = {}) {
  process.env.SQL_EXECUTOR_CONSUMED_PATH = path.join(os.tmpdir(), `sql196-exec-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.json`);
  process.env.EXECUTOR_IDENTITY = 'checksops-staging-guarded-sql-executor';
  return createHandler({ connect, now: () => Date.parse(NOW), releaseSqlFiles: FILES, releaseSqlPins: { ...PINS, ...pins } });
}

test('pin: SQL 196 staging-authorized from its read-live, code-derived, selectable, packed, in step with the applied and retired production pin; predecessors SQL 97 and SQL 106; the derived absent pre-state', () => {
  const pin = PINS[KEY];
  const spec = RELEASE_SQL_SPECS[KEY];
  const packed = Object.fromEntries(EXECUTOR_PACK_MEMBERS);
  const workflow = fs.readFileSync(path.join(ROOT, '.github/workflows/guarded-staging-sql-executor.yml'), 'utf8');
  assert.equal(AUTHORIZED_SQL196_CHECK_AUTO_PAYOUTS, pin);
  assert.equal(pin.filename, 'aws/workflows/sql/196_check_auto_payouts.sql');
  assert.equal(pin.migration_id, '196_check_auto_payouts');
  assert.equal(spec.choice, 'sql196-check-auto-payouts');
  assert.doesNotMatch(spec.choice, /production/);
  assert.equal(sha(TEXT), pin.source_sha256);
  // Staging apply authorized (owner approved 2026-12-15) from staging read-live run 49578297310: already_applied false,
  // precondition_failures []. It read the derived absent pre-state.
  assertStagingPinState(assert, KEY, pin);
  assert.equal(pin.execute, true);
  assert.equal(pin.authorization, 'Owner approved 2026-12-15: staging apply (wave 88) from staging read-live run 49578297310');
  assert.equal(pin.expected_live_definition_sha256, PRE);
  assert.equal(pin.expected_live_definition_sha256, '3736eaae2e22f623129e228d89d53d311106a3b282ccca133ae8a8027ae0d9f3');
  assert.equal(pin.applied, undefined);
  assert.equal(releaseIntendedHash(KEY, TEXT), pin.intended_replacement_sha256);
  // The expected pre-state: every object of the file absent (read back on PostgreSQL 16 below); never the intended state.
  assert.deepEqual(releaseStateText(KEY, {}).split('\n').slice(1), [...ABSENT_LINES]);
  assert.notEqual(PRE, pin.intended_replacement_sha256);
  const runbook = fs.readFileSync(path.join(ROOT, 'ops/production-sql-196-apply.md'), 'utf8');
  for (const value of [PRE, pin.intended_replacement_sha256, pin.source_sha256,
    ...IDENTITIES.map((identity) => sha(releaseFunctionDefinitions(TEXT)[identity.slice('public.'.length, identity.indexOf('('))].prosrc))]) {
    assert.ok(runbook.includes(value), value);
  }
  assert.ok(runbook.includes(`\`\`\`\n${releaseStateText(KEY, releaseIntendedState(KEY, TEXT))}\n\`\`\``));
  assert.ok(runbook.includes(`\`\`\`\n${releaseStateText(KEY, {})}\n\`\`\``));
  assert.ok(runbook.includes("**Status:** applied in staging (wave 88, 2026-12-15, apply run 49583948109); staging acceptance: the staging apply under the owner's run approval; production pin execute-authorized on production's own pre-state (read-only inspect SSM `f445cc3a-59ca-497b-a544-f646311c351d`, 2026-12-16) by the owner-approved pin change; applied to production (2026-12-16); the production pin is retired (`execute: false`)."));
  assert.ok(AUTHORIZED_STAGING_SQL.includes(pin));
  assert.equal(resolveAuthorizedMigration({ filename: pin.filename }), pin);
  assert.equal(MIGRATIONS[spec.choice], pin);
  assert.equal(packed[pin.filename], `sql/${path.basename(pin.filename)}`);
  assert.match(workflow, new RegExp(`- ${spec.choice}\\n`));
  assert.match(workflow, /node --test aws\/tests\/release-sql196-executor\.test\.mjs/);
  assert.deepEqual([...pin.function_identities], [...IDENTITIES]);
  assert.deepEqual([...pin.function_identities], spec.functions.map((fn) => fn.identity));
  // The turn-on rests on the step-up log: only the server writes an app_financial_totp row (SQL 97) and nobody rewrites
  // or removes one (SQL 106). Both are applied and retired in production.
  assert.deepEqual(spec.predecessors, ['sql97', 'sql106']);
  for (const key of spec.predecessors) {
    const applied = JSON.parse(fs.readFileSync(path.join(ROOT, RELEASE_SQL_SPECS[key].production_pin_rel), 'utf8'));
    assert.equal(typeof applied.applied, 'object', key);
    assert.equal(applied.execute, false, key);
  }
  for (const absent of ['supersedes', 'runs_before', 'refuse_after', 'production_only', 'production_noop']) assert.equal(spec[absent], undefined, absent);
  assert.equal(pin.superseded_intended_sha256, undefined);
  // Only SQL 197 (the owner's 4-business-day fallback, 2026-12-17) and SQL 199 (the wallet top-up robots, 2026-12-17)
  // supersede SQL 196 or list it as a predecessor; nothing refuses after it.
  assert.deepEqual(RELEASE_SQL_KEYS.filter((key) => (RELEASE_SQL_SPECS[key].supersedes || []).includes(KEY)
    || (RELEASE_SQL_SPECS[key].refuse_after || []).some((m) => m.key === KEY)
    || (RELEASE_SQL_SPECS[key].predecessors || []).includes(KEY)), ['sql197', 'sql199']);
  // No other release migration creates, replaces, drops or re-grants a function, table or policy of this file, but SQL
  // 197, which replaces the claim only, and SQL 199, which replaces the claim and none of the other four.
  for (const key of RELEASE_SQL_KEYS.filter((k) => k !== KEY)) {
    const other = RELEASE_SQL_SPECS[key];
    const touched = [...(other.functions || []).map((fn) => fn.identity), ...(other.dropped_functions || []), ...(other.acl_functions || []).map((fn) => fn.identity)];
    if (key === 'sql197') {
      assert.deepEqual(touched, ['public.aws_auto_payouts_claim(timestamp with time zone, integer, uuid[])']);
      continue;
    }
    if (key === 'sql199') {
      assert.deepEqual(touched.filter((identity) => IDENTITIES.includes(identity)), ['public.aws_auto_payouts_claim(timestamp with time zone, integer, uuid[])']);
      continue;
    }
    assert.ok(!touched.some((identity) => IDENTITIES.includes(identity)), key);
    assert.doesNotMatch(JSON.stringify(other), /check_auto_payout|aws_auto_payout/, key);
  }
  // Under aws/ and supabase/migrations only this file, SQL 197 and SQL 199 name the table or define the functions.
  const sqlFiles = execFileSync('git', ['-C', ROOT, 'ls-files', '--cached', '--others', '--exclude-standard', 'aws/**/*.sql', 'supabase/migrations/*.sql'], { encoding: 'utf8' }).split('\n').filter(Boolean);
  const definers = sqlFiles.filter((file) => /check_auto_payout|aws_auto_payout/i.test(fs.readFileSync(path.join(ROOT, file), 'utf8')));
  assert.deepEqual(definers, [pin.filename, 'aws/workflows/sql/197_auto_payout_deposit_age_fallback.sql', 'aws/workflows/sql/199_wallet_topup.sql']);
  const prod = productionPin();
  assert.equal(prod.migration, KEY);
  // Production pin execute-authorized (owner-approved pin change of 2026-12-16) on the staging apply. Its pre-state is
  // production's own (read-only inspect SSM f445cc3a): every object of the file absent, the same as the staging pin's.
  // Then applied 2026-12-16 (the owner's "Merge the SQL 196 pin and apply it") and retired.
  assert.equal(prod.execute, false);
  assert.match(prod.authorization, /^Applied to production on 2026-12-16; execute is false again/);
  assert.equal(prod.applied.result, 'applied');
  assert.equal(prod.expected_live_definition_sha256, prod.production_inspect.live_definition_sha256);
  assert.equal(prod.expected_live_definition_sha256, PRE);
  assert.equal(prod.expected_live_definition_sha256, pin.expected_live_definition_sha256);
  assert.notEqual(prod.expected_live_definition_sha256, pin.intended_replacement_sha256);
  assert.equal(prod.intended_replacement_sha256, pin.intended_replacement_sha256);
  assert.equal(prod.intended_post_state.fingerprint, pin.intended_replacement_sha256);
  assert.equal(prod.staging_pin_commit, pin.commit);
  assert.equal(prod.source_sha256, pin.source_sha256);
  assert.deepEqual(prod.function_identities, [...IDENTITIES]);
  assert.deepEqual(prod.predecessors, ['sql97', 'sql106']);
  assert.equal(prod.production_inspect.status, 'recorded');
  assert.equal(prod.staging_acceptance.ok, true);
  assert.equal(prod.staging_acceptance.reference, 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/49583948109');
  assert.ok(prod.production_inspect.note.includes(PRE));
  assert.ok(prod.order_note.includes(PRE));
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

test('reviewed file and spec: one new table with RLS, one SELECT policy and SELECT-only grants, five new SECURITY DEFINER functions; the file\'s prerequisite list; nothing existing is altered; pre- and post-conditions', () => {
  assert.equal(releaseSqlExecutableText(KEY, TEXT), TEXT);
  const defs = releaseFunctionDefinitions(TEXT);
  assert.deepEqual(Object.keys(defs), [...NAMES]);
  for (const [name, def] of Object.entries(defs)) {
    assert.equal(def.language, name === 'aws_check_auto_payout_shares' ? 'sql' : 'plpgsql', name);
    assert.equal(def.volatility, ['aws_check_auto_payout_shares', 'aws_check_auto_payout'].includes(name) ? 's' : 'v', name);
    assert.equal(def.parallel, 'u', name);
    assert.equal(def.security_definer, true, name);
    assert.deepEqual([...def.config].sort(), ['row_security=off', 'search_path=public'], name);
  }
  const intended = releaseIntendedState(KEY, TEXT);
  assert.deepEqual(IDENTITIES.map((identity) => intended.functions[identity].result), ['jsonb', 'jsonb', 'jsonb', CLAIM_RESULT, 'text']);
  // The claim's result as the file declares it (pg_get_function_result's rendering is the spec's).
  const declared = TEXT.slice(TEXT.indexOf('RETURNS TABLE (', TEXT.indexOf('FUNCTION public.aws_auto_payouts_claim(')), TEXT.indexOf('LANGUAGE plpgsql', TEXT.indexOf('FUNCTION public.aws_auto_payouts_claim(')));
  assert.equal(`TABLE(${declared.slice('RETURNS TABLE ('.length, declared.lastIndexOf(')')).replace(/\s+/g, ' ').trim().replace(/timestamptz/g, 'timestamp with time zone')})`, CLAIM_RESULT);
  assert.deepEqual(intended.functions[SHARES].acl, [...OWNER_ACL]);
  assert.deepEqual(intended.functions[SET].acl, [...API_ACL]);
  assert.deepEqual(intended.functions[GET].acl, [...API_ACL]);
  assert.deepEqual(intended.functions[CLAIM].acl, [...JOB_ACL]);
  assert.deepEqual(intended.functions[FINISH].acl, [...JOB_ACL]);
  // The setter's rules are in its body: who may call it, the step-up a turn-on needs (its own action key, with a login
  // session recorded), the check's stage, nothing sent from the check, the shares that must fit, no step-up for a
  // turn-off, and no turn-off while the job holds the check.
  const setter = defs.aws_set_check_auto_payout.prosrc;
  for (const text of ['auth.uid()', 'NOT p_enabled AND COALESCE(public.is_platform_owner(), false)', 'tu.tenant_id = v_tenant', 'tu.user_id = v_user', 's.id = p_stepup_log_id',
    "s.action_key = 'payout.auto_arm'", "NULLIF(btrim(s.metadata->>'login_session'), '') IS NOT NULL", "s.factor_type = 'totp'", 's.succeeded IS TRUE', "(s.metadata->>'source') = 'app_financial_totp'", 'make_interval(secs => 900)',
    's.user_id = v_user', 's.tenant_id = v_tenant', 'auto_payout_forbidden', 'auto_payout_stepup_required', 'auto_payout_over_allocated', 'auto_payout_no_stakeholders',
    'auto_payout_already_processed', 'public.aws_check_auto_payout_shares(p_check_id)', 'IF v_total > v_amount THEN',
    "v_stage IN ('review', 'loss_draft', 'endorsing', 'ready_for_deposit', 'deposited')", "v_status IS NOT DISTINCT FROM 'returned'",
    'auto_payout_check_not_payable', 'auto_payout_prior_payout', 'auto_payout_in_progress', "IF v_row.status = 'claimed' THEN", PRIOR_PAYOUT]) {
    assert.ok(setter.includes(text), text);
  }
  assert.ok(setter.indexOf('auto_payout_forbidden') < setter.indexOf('IF p_enabled THEN'), 'the caller check comes before either branch');
  // Membership ignores the role (SQL 90); the platform owner passes the caller check only for a turn-off.
  assert.doesNotMatch(setter, /\.role\b/);
  assert.equal(setter.split('is_platform_owner').length, 2);
  const offBranch = setter.slice(setter.indexOf('\n  ELSIF v_found AND v_row.enabled THEN\n'));
  assert.ok(offBranch.length > 0 && offBranch.length < setter.length);
  assert.doesNotMatch(offBranch, /financial_stepup_log|stepup_required/, 'turning off reads no step-up');
  // Not the step-up a send needs: wallet.fund appears in no function body.
  assert.match(fs.readFileSync(path.join(ROOT, 'aws/functions/api/providers/production/moov-fund-authz.mjs'), 'utf8'), /export const WALLET_FUND_TOTP_ACTION = 'wallet\.fund';/);
  for (const def of Object.values(defs)) assert.doesNotMatch(def.prosrc, /wallet\.fund/);
  // The statuses of a send leg that do not count as money sent are the two the send path writes for a leg that did not
  // go out (moov-send.mjs 'failed', 'canceled'; normalizeTransferStatus maps Moov's failed and canceled to them).
  const client = fs.readFileSync(path.join(ROOT, 'aws/functions/api/providers/parity/moov-client.mjs'), 'utf8');
  for (const text of ["return 'failed';", "return 'canceled';"]) assert.ok(client.includes(text), text);
  // The shares: float8, the browser's operations in the browser's order, a half rounded up.
  const shares = defs.aws_check_auto_payout_shares.prosrc;
  for (const text of ['(s.fee_percent::float8 / 100::float8) * c.amount::float8 * 100::float8', 's.fee_amount::float8 * 100::float8',
    'floor(f.x) + CASE WHEN f.x - floor(f.x) >= 0.5::float8 THEN 1::float8 ELSE 0::float8 END', "s.fee_type = 'percent' AND c.amount > 0 AND s.fee_percent > 0",
    "s.fee_type = 'flat' AND s.fee_amount > 0"]) {
    assert.ok(shares.includes(text), text);
  }
  assert.doesNotMatch(shares.replace(/--[^\n]*/g, '').replace(/round\(c\.amount \* 100\)/, ''), /\bround\(/, 'no round(): it rounds a float8 half to even');
  assert.match(fs.readFileSync(path.join(ROOT, 'src/lib/payments/stakeholderFeeMath.ts'), 'utf8'), /Math\.round\(\(fee\.value \/ 100\) \* checkAmount \* 100\) \/ 100/);
  // The claim: armed and enabled rows of the given companies whose deposit is cleared, locked and skipped when taken;
  // the key is kept when there is one; no company is named in the file.
  const claim = defs.aws_auto_payouts_claim.prosrc;
  for (const text of ["a.status = 'armed'", 'a.enabled', 'a.tenant_id = ANY (p_tenant_ids)', "lower(d.status) = 'cleared'", 'd.tenant_id = c.tenant_id', 'd.check_intake_item_id = a.check_id',
    "v_stage IS DISTINCT FROM 'deposited' OR v_status IS NOT DISTINCT FROM 'returned'", "last_error = 'check_not_payable'", "last_error = 'prior_payout'", PRIOR_PAYOUT.replace('p_check_id', 'r.check_id'),
    'FOR UPDATE OF a SKIP LOCKED', 'COALESCE(r.send_key, gen_random_uuid())', "SET status = 'stale'", "SET status = 'over_allocated'", "SET status = 'claimed'",
    'v_live IS DISTINCT FROM r.snapshot']) {
    assert.ok(claim.includes(text), text);
  }
  assert.equal(claim.split('RETURN NEXT').length, 2, 'only a claimed row is returned');
  // The order: the check's state, then money already sent, then the shares, then the claim.
  const order = ["last_error = 'check_not_payable'", "last_error = 'prior_payout'", "SET status = 'over_allocated'", "last_error = 'shares_changed_since_enabled'", "SET status = 'claimed'"].map((text) => claim.indexOf(text));
  assert.ok(order.every((at, i) => at > 0 && (i === 0 || at > order[i - 1])), JSON.stringify(order));
  assert.ok(claim.indexOf("SET status = 'claimed'") < claim.indexOf('RETURN NEXT'), 'stamped before it is returned');
  assert.doesNotMatch(TEXT.replace(/--[^\n]*/g, ''), /'[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'/i, 'no company or check id in the file');
  const finish = defs.aws_auto_payout_finish.prosrc;
  for (const text of ["p_status NOT IN ('paid', 'partial', 'failed')", "v_row.status <> 'claimed'", 'auto_payout_not_claimed', 'auto_payout_finish_invalid']) assert.ok(finish.includes(text), text);

  const spec = RELEASE_SQL_SPECS[KEY];
  assert.deepEqual(spec.functions, [
    { identity: SHARES, acl: [...OWNER_ACL], revokes: [...REVOKES_ALL] },
    { identity: SET, acl: [...API_ACL], revokes: [...REVOKES_API] },
    { identity: GET, acl: [...API_ACL], revokes: [...REVOKES_API] },
    { identity: CLAIM, acl: [...JOB_ACL], result: CLAIM_RESULT, revokes: [...REVOKES_ALL] },
    { identity: FINISH, acl: [...JOB_ACL], revokes: [...REVOKES_ALL] },
  ]);
  assert.deepEqual(spec.definer_writes, [...RELATIONS]);
  assert.deepEqual(spec.tables.map((table) => [table.name, table.rls, table.forced, table.acl]), [[PAYOUTS, true, false, [...TABLE_ACL]]]);
  assert.deepEqual(spec.tables[0].columns.map(([name]) => name), ['check_id', 'tenant_id', 'enabled', 'enabled_by', 'enabled_at', 'stepup_log_id', 'snapshot', 'status',
    'send_key', 'claimed_at', 'finished_at', 'last_error', 'created_at', 'updated_at']);
  assert.deepEqual(spec.tables[0].constraints.map(([name]) => name), ['check_auto_payouts_armed_enabled', 'check_auto_payouts_check_id_fkey',
    'check_auto_payouts_enabled_authorized', 'check_auto_payouts_pkey', 'check_auto_payouts_status_check', 'check_auto_payouts_stepup_log_id_fkey',
    'check_auto_payouts_tenant_id_fkey']);
  assert.deepEqual(spec.tables[0].indexes.map(([name]) => name), ['check_auto_payouts_pkey', 'check_auto_payouts_tenant_status_idx']);
  // The eight statuses of the CHECK are the file's.
  const statuses = ['off', 'armed', 'claimed', 'paid', 'partial', 'failed', 'over_allocated', 'stale'];
  assert.ok(TEXT.includes(`CHECK (status IN (${statuses.map((v) => `'${v}'`).join(', ')}))`));
  assert.equal(spec.tables[0].constraints.find(([name]) => name === 'check_auto_payouts_status_check')[1],
    `CHECK ((status = ANY (ARRAY[${statuses.map((v) => `'${v}'::text`).join(', ')}])))`);
  assert.deepEqual(spec.policies.map((p) => [p.table, p.name, p.cmd, p.roles, p.permissive, p.qual, p.with_check]), [
    [PAYOUTS, POLICY, 'SELECT', ['authenticated'], true, POLICY_QUAL, null],
  ]);
  // The file's prerequisite block names the objects and columns of the spec, in order, and nothing else.
  const block = TEXT.slice(TEXT.indexOf('DO $sql196_prereq$'), TEXT.indexOf('$sql196_prereq$;'));
  const objects = [...block.matchAll(/^\s+\('([^']+)', (?:pg_catalog\.to_reg|\(SELECT r\.oid)/gm)].map((m) => m[1]);
  const pairs = [...block.matchAll(/\('([a-z_]+)', '([a-z_]+)'\)/g)].map((m) => [m[1], m[2]]);
  assert.equal(objects.length, 16);
  assert.equal(pairs.length, 34);
  assert.deepEqual(spec.prerequisites, [...objects, ...pairs.map(([table, column]) => `column public.${table}.${column}`)]);
  // SQL 194's fee columns are prerequisites (columns), not an engine predecessor.
  for (const column of ['fee_type', 'fee_percent', 'fee_amount']) assert.ok(spec.prerequisites.includes(`column public.check_stakeholders.${column}`), column);
  for (const name of ['public.payment_transfers', 'column public.payment_transfers.check_id', 'column public.payment_transfers.status',
    'column public.check_intake_items.check_stage', 'column public.check_intake_items.status', 'column public.checkalt_deposits.tenant_id']) {
    assert.ok(spec.prerequisites.includes(name), name);
  }
  for (const absent of ['views', 'column_acl', 'indexes', 'unique_covers', 'whole_tables', 'counts', 'dropped_functions', 'table_privileges',
    'acl_functions', 'render', 'production_noop', 'added_columns', 'altered_columns', 'altered_relations', 'dropped_triggers', 'dropped_policies',
    'constraints', 'extra_preconditions', 'triggers']) {
    assert.equal(spec[absent], undefined, absent);
  }
  // Outside the bodies: what the file creates, and that every ALTER, DROP, policy, index and table grant is on its own
  // table. No existing object is altered, dropped or re-granted; no row is written.
  const strip = (text) => text.replace(/--[^\n]*/g, '');
  const code = strip(TEXT);
  const outsideBodies = code.replace(/\$([A-Za-z0-9_]*)\$[\s\S]*?\$\1\$/g, '');
  const count = (re) => [...outsideBodies.matchAll(re)].length;
  assert.equal(count(/\bCREATE OR REPLACE FUNCTION\b/g), 5);
  assert.equal(count(/\bCREATE TABLE IF NOT EXISTS public\./g), 1);
  assert.equal(count(/\bCREATE TABLE IF NOT EXISTS public\.check_auto_payouts \(/g), 1);
  assert.equal(count(/\bCREATE\s+(?:UNIQUE\s+)?INDEX\b/g), 1);
  assert.equal(count(/\bCREATE POLICY\b/g), 1);
  assert.equal(count(/\bCREATE TRIGGER\b/g), 0);
  assert.equal(count(/\bCOMMENT ON (?:FUNCTION|TABLE)\b/g), 6);
  assert.deepEqual([...outsideBodies.matchAll(/^ALTER\b.*$/gm)].map((m) => m[0]), [
    'ALTER TABLE public.check_auto_payouts ENABLE ROW LEVEL SECURITY;',
  ]);
  assert.deepEqual([...outsideBodies.matchAll(/^DROP\b.*$/gm)].map((m) => m[0]), [
    'DROP POLICY IF EXISTS aws_select_check_auto_payouts ON public.check_auto_payouts;',
  ]);
  assert.equal(count(/\b(?:ALTER|DROP)\b/g), 2);
  assert.deepEqual([...outsideBodies.matchAll(/^GRANT\b.*$/gm)].map((m) => m[0]), [
    'GRANT SELECT ON TABLE public.check_auto_payouts TO checksops, authenticated;',
    'GRANT EXECUTE ON FUNCTION public.aws_set_check_auto_payout(uuid, boolean, uuid) TO checksops, authenticated;',
    'GRANT EXECUTE ON FUNCTION public.aws_check_auto_payout(uuid) TO checksops, authenticated;',
    'GRANT EXECUTE ON FUNCTION public.aws_auto_payouts_claim(timestamptz, integer, uuid[]) TO checksops;',
    'GRANT EXECUTE ON FUNCTION public.aws_auto_payout_finish(uuid, text, text) TO checksops;',
  ]);
  assert.deepEqual([...outsideBodies.matchAll(/^REVOKE\b.*$/gm)].map((m) => m[0]), [
    'REVOKE ALL ON FUNCTION public.aws_check_auto_payout_shares(uuid) FROM PUBLIC;',
    'REVOKE ALL ON FUNCTION public.aws_set_check_auto_payout(uuid, boolean, uuid) FROM PUBLIC;',
    'REVOKE ALL ON FUNCTION public.aws_check_auto_payout(uuid) FROM PUBLIC;',
    'REVOKE ALL ON FUNCTION public.aws_auto_payouts_claim(timestamptz, integer, uuid[]) FROM PUBLIC;',
    'REVOKE ALL ON FUNCTION public.aws_auto_payout_finish(uuid, text, text) FROM PUBLIC;',
  ]);
  for (const forbidden of [/\bCREATE\s+(?:OR\s+REPLACE\s+)?VIEW\b/i, /\bTRUNCATE\b/i, /\bINSERT\s+INTO\b/i, /\bUPDATE\s+public\./i, /\bDELETE\s+FROM\b/i,
    /\bBEGIN\s*;/i, /\bCOMMIT\b/, /\bFORCE\b/, /\bOWNER TO\b/]) {
    assert.doesNotMatch(outsideBodies, forbidden, String(forbidden));
  }
  // The DO blocks: the prerequisite check, the table ACL reset (only the file's table) and the function revokes (only
  // the five functions).
  assert.deepEqual([...code.matchAll(/\bDO\s+\$([a-z0-9_]+)\$/g)].map((m) => m[1]), ['sql196_prereq', 'sql196_table_acl', 'sql196_revoke']);
  for (const name of ['sql196_prerequisite_missing', 'sql196_definer_cannot_read', 'sql196_unexpected_table', 'sql196_already_current']) assert.match(code, new RegExp(name));
  const aclBlock = code.slice(code.indexOf('DO $sql196_table_acl$'), code.indexOf('$sql196_table_acl$;'));
  assert.match(aclBlock, /WHERE c\.oid IN \('public\.check_auto_payouts'::regclass\)/);
  const revokeBlock = code.slice(code.indexOf('DO $sql196_revoke$'), code.indexOf('$sql196_revoke$;'));
  assert.deepEqual([...revokeBlock.matchAll(/REVOKE ALL ON FUNCTION (public\.[a-z_]+\([a-z, \[\]]*\)) FROM %I/g)].map((m) => m[1].replace('timestamptz', 'timestamp with time zone')), [...IDENTITIES]);
  // The functions write only the file's own table and the check audit log.
  for (const def of Object.values(defs)) {
    for (const m of def.prosrc.matchAll(/\b(?:INSERT INTO|UPDATE|DELETE FROM)\s+(public\.[a-z_]+)/g)) assert.ok([PAYOUTS, 'public.check_audit_log'].includes(m[1]), m[0]);
  }
  assert.doesNotMatch(defs.aws_check_auto_payout_shares.prosrc + defs.aws_check_auto_payout.prosrc, /\b(?:INSERT INTO|UPDATE|DELETE FROM)\b/);
  const scope = releaseUnrelatedScope(KEY);
  assert.deepEqual(scope.skip_functions, [...IDENTITIES]);
  assert.deepEqual(scope.skip_relations, [PAYOUTS]);
  assert.deepEqual(scope.skip_triggers, []);
  assert.deepEqual(scope.skip_views, []);
  assert.deepEqual(scope.acl_relations, []);

  const lines = releaseStateText(KEY, intended).split('\n');
  assert.equal(lines[0], 'release sql196 v1');
  const config = 'config=row_security=off;search_path=public';
  assert.deepEqual(lines.slice(1, 6), [
    `function ${SHARES}: lang=sql vol=s parallel=u secdef=true result=jsonb ${config} prosrc=${sha(defs.aws_check_auto_payout_shares.prosrc)} acl=owner EXECUTE`,
    `function ${SET}: lang=plpgsql vol=v parallel=u secdef=true result=jsonb ${config} prosrc=${sha(defs.aws_set_check_auto_payout.prosrc)} acl=authenticated EXECUTE;checksops EXECUTE;owner EXECUTE`,
    `function ${GET}: lang=plpgsql vol=s parallel=u secdef=true result=jsonb ${config} prosrc=${sha(defs.aws_check_auto_payout.prosrc)} acl=authenticated EXECUTE;checksops EXECUTE;owner EXECUTE`,
    `function ${CLAIM}: lang=plpgsql vol=v parallel=u secdef=true result=${CLAIM_RESULT} ${config} prosrc=${sha(defs.aws_auto_payouts_claim.prosrc)} acl=checksops EXECUTE;owner EXECUTE`,
    `function ${FINISH}: lang=plpgsql vol=v parallel=u secdef=true result=text ${config} prosrc=${sha(defs.aws_auto_payout_finish.prosrc)} acl=checksops EXECUTE;owner EXECUTE`,
  ]);
  for (const line of [
    `policy ${PAYOUTS} ${POLICY}: cmd=SELECT permissive=true roles=authenticated qual=${sha(POLICY_QUAL)} with_check=-`,
    `table ${PAYOUTS}: kind=r rls=true forced=false`,
    `table ${PAYOUTS} policies: ${POLICY}`,
    `table ${PAYOUTS} triggers: `,
    `table ${PAYOUTS} acl: authenticated SELECT;checksops SELECT`,
  ]) {
    assert.ok(lines.includes(line), line);
  }

  // Pre-conditions: everything absent passes; a relation unreachable, a prerequisite or a predecessor missing refuses; a
  // function present owned by another role or with another grant refuses; the table present other than as intended
  // refuses.
  const definer = Object.fromEntries(RELATIONS.map((table) => [table, true]));
  const base = { prerequisites_missing: [], predecessors_applied: true, successors_applied: [], dropped_function_callers: [], dependents: {}, definer };
  const fn = (identity, acl, over = {}) => ({ functions: { [identity]: { ...intended.functions[identity], owner_is_login: true, acl: [...acl], ...over } } });
  const pre = (over = {}) => releaseSharedPreconditionFailures(KEY, { ...base, ...over }, TEXT);
  assert.deepEqual(pre(), []);
  for (const table of RELATIONS) {
    assert.deepEqual(pre({ definer: { ...definer, [table]: false } }), ['definer_can_write_relations'], table);
  }
  assert.deepEqual(pre({ prerequisites_missing: ['public.aws_financial_stepup_log_writer_guard()'] }), ['prerequisites_present']);
  assert.deepEqual(pre({ prerequisites_missing: ['column public.check_stakeholders.fee_type'] }), ['prerequisites_present']);
  assert.deepEqual(pre({ predecessors_applied: false }), ['predecessors_applied']);
  for (const identity of IDENTITIES) {
    const acl = intended.functions[identity].acl;
    assert.deepEqual(pre(fn(identity, acl)), [], identity);
    assert.deepEqual(pre(fn(identity, ['PUBLIC EXECUTE', 'anon EXECUTE', 'service_role EXECUTE', ...acl])), [], identity);
    assert.deepEqual(pre(fn(identity, [...acl, 'other_role EXECUTE'])), ['function_acl_replaceable'], identity);
    assert.deepEqual(pre(fn(identity, acl, { owner_is_login: false })), ['functions_owned_by_login'], identity);
    assert.deepEqual(pre(fn(identity, acl, { result: 'SETOF record' })), ['function_results_match'], identity);
  }
  assert.deepEqual(pre({ tables: { [PAYOUTS]: intended.tables[PAYOUTS] } }), []);
  assert.deepEqual(pre({ tables: { [PAYOUTS]: { ...intended.tables[PAYOUTS], rls: false } } }), ['created_tables_absent_or_intended']);
  assert.deepEqual(pre({ tables: { [PAYOUTS]: { ...intended.tables[PAYOUTS], acl: [...TABLE_ACL, 'checksops UPDATE'] } } }), ['created_tables_absent_or_intended']);
  // Post-conditions: the intended fingerprint with the five functions and the table owned by the login.
  const post = (over = {}) => ({
    live_definition_sha256: PINS[KEY].intended_replacement_sha256,
    functions: Object.fromEntries(IDENTITIES.map((identity) => [identity, { exists: true, owner_is_login: true }])),
    tables: { [PAYOUTS]: { exists: true, owner_is_login: true } },
    ...over,
  });
  assert.deepEqual(releaseSharedPostconditionFailures(KEY, {}, post(), PINS[KEY]), []);
  assert.deepEqual(releaseSharedPostconditionFailures(KEY, {}, post({ live_definition_sha256: PRE }), PINS[KEY]), ['intended_state']);
  assert.deepEqual(releaseSharedPostconditionFailures(KEY, {}, post({ tables: {} }), PINS[KEY]), ['created_tables_owned_by_login']);
});

test('PostgreSQL 16: SQL 196 through the executor: refused without SQL 97 and SQL 106; the pre-state as derived; refused with a column missing or under FORCE ROW LEVEL SECURITY; the committed pin executable, a pending pin, drift and an unexpected pre-state cannot apply; one apply on the intended fingerprint, then refused', { timeout: 600000 }, async (t) => {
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
  const fx = await releaseFixture(pg, 'pg-sql196-exec-', 62600, { extra: [SCHEMA] });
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
    const procs = async () => (await admin.query(`SELECT p.oid::regprocedure::text AS identity, pg_catalog.pg_get_userbyid(p.proowner) AS owner,
        p.prosecdef, p.proconfig, pg_catalog.pg_get_function_result(p.oid) AS result,
        (SELECT pg_catalog.array_agg(g.name ORDER BY g.name)::text[] FROM (SELECT CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_catalog.pg_get_userbyid(a.grantee)::text END AS name
           FROM pg_catalog.aclexplode(p.proacl) a WHERE a.privilege_type = 'EXECUTE') g) AS execute
      FROM pg_catalog.pg_proc p WHERE p.proname = ANY ($1::text[]) ORDER BY p.proname`, [[...NAMES]])).rows;
    const tables = async () => (await admin.query(`SELECT c.relname::text AS name, pg_catalog.pg_get_userbyid(c.relowner) AS owner, c.relrowsecurity AS rls, c.relforcerowsecurity AS forced,
        ARRAY(SELECT p.polname::text FROM pg_catalog.pg_policy p WHERE p.polrelid = c.oid ORDER BY 1)::text[] AS policies,
        ARRAY(SELECT g.tgname::text FROM pg_catalog.pg_trigger g WHERE g.tgrelid = c.oid AND NOT g.tgisinternal ORDER BY 1)::text[] AS triggers,
        ARRAY(SELECT a.grantee::regrole::text || ' ' || a.privilege_type FROM pg_catalog.aclexplode(c.relacl) a WHERE a.grantee <> c.relowner ORDER BY 1)::text[] AS grants
      FROM pg_catalog.pg_class c WHERE c.oid = pg_catalog.to_regclass('${PAYOUTS}') ORDER BY 1`)).rows;
    const allOk = RELATIONS.map((table) => ({ name: table.replace(/^public\./, ''), ok: true }));
    const asOwner = async (...texts) => {
      const owner = await connectAs('checksops_admin');
      try {
        for (const text of texts) await owner.query(text);
      } finally {
        await owner.end();
      }
    };

    // Without SQL 97 and SQL 106 the engine refuses: the turn-on would rest on a step-up log anyone could write.
    const bare = await inspect();
    assert.deepEqual(bare.release_sql_inspect.predecessors, { sql97: false, sql106: false });
    assert.deepEqual(bare.release_sql_inspect.prerequisites_missing, ['public.aws_financial_stepup_log_writer_guard()']);
    assert.deepEqual(bare.precondition_failures, ['prerequisites_present', 'predecessors_applied']);
    assert.equal((await apply(bare.live_definition_sha256)).code, CODES.DEPLOYMENT_COLLISION);
    await asOwner(SQL106);
    const half = await inspect();
    assert.deepEqual(half.release_sql_inspect.predecessors, { sql97: false, sql106: true });
    assert.deepEqual(half.precondition_failures, ['prerequisites_present', 'predecessors_applied']);
    // Default privileges that grant new tables to the API roles: the file must leave only its own SELECT grants.
    await asOwner(SQL97, 'ALTER DEFAULT PRIVILEGES FOR ROLE checksops_admin IN SCHEMA public GRANT ALL ON TABLES TO checksops, authenticated;');

    // The pre-state both databases are expected to have: no object of the file, every prerequisite, both predecessors,
    // every relation reachable.
    const pre = await inspect();
    assert.deepEqual(pre.precondition_failures, [], JSON.stringify(pre.release_sql_inspect));
    assert.deepEqual(pre.release_sql_inspect.prerequisites_missing, []);
    assert.deepEqual(pre.release_sql_inspect.predecessors, { sql97: true, sql106: true });
    assert.deepEqual(pre.release_sql_inspect.definer_writes, allOk);
    assert.equal(pre.already_applied, false);
    assert.equal(pre.live_definition_sha256, PRE, 'the live pre-state equals the derived absent state');
    assert.deepEqual(await procs(), []);
    assert.deepEqual(await tables(), []);
    // The committed staging pin is staging-authorized on this state: executable, preconditions met.
    assert.equal(pre.pin_executable, true);
    assert.equal(pre.apply_preconditions_met, true);
    // A pending pin cannot apply, even on exactly this pre-state (pend a copy of the committed pin).
    const pendingCopy = Object.freeze({ ...pendingPin(PINS[KEY]), expected_live_definition_sha256: PRE });
    assert.equal((await handlerFor(connect, { pins: { [KEY]: pendingCopy } })(releaseEvent({ pin: pendingCopy }))).ok, false);
    assert.deepEqual(await procs(), []);
    assert.deepEqual(await tables(), []);

    // Any relation the functions read under FORCE ROW LEVEL SECURITY (the DEFINER owner, with row security off, would
    // fail): refused.
    for (const table of RELATIONS) {
      await admin.query(`ALTER TABLE ${table} FORCE ROW LEVEL SECURITY`);
      const forced = await inspect();
      assert.deepEqual(forced.precondition_failures, ['definer_can_write_relations'], `${table}: ${JSON.stringify(forced.release_sql_inspect)}`);
      assert.equal((await apply(PRE)).code, CODES.DEPLOYMENT_COLLISION, table);
      assert.deepEqual(await tables(), [], table);
      await admin.query(`ALTER TABLE ${table} NO FORCE ROW LEVEL SECURITY`);
    }
    assert.deepEqual((await inspect()).precondition_failures, []);

    // A column the functions read missing: refused, nothing applied.
    await admin.query('ALTER TABLE public.financial_stepup_log RENAME COLUMN action_key TO action_key_moved');
    const missing = await inspect();
    assert.deepEqual(missing.release_sql_inspect.prerequisites_missing, ['column public.financial_stepup_log.action_key']);
    assert.ok(missing.precondition_failures.includes('prerequisites_present'));
    assert.equal((await apply(missing.live_definition_sha256)).code, CODES.DEPLOYMENT_COLLISION);
    await admin.query('ALTER TABLE public.financial_stepup_log RENAME COLUMN action_key_moved TO action_key');
    assert.deepEqual((await inspect()).precondition_failures, []);
    assert.deepEqual(await procs(), []);
    assert.deepEqual(await tables(), []);

    // A pin recording the intended state or an unknown hash as the pre-state is refused.
    assert.equal((await apply(PINS[KEY].intended_replacement_sha256)).code, CODES.INVALID_MANIFEST);
    assert.equal((await apply('f'.repeat(64))).code, CODES.DEPLOYMENT_COLLISION);
    // Drift between the recorded pre-state and the apply: a function of that name (another body), then a table of that
    // name (other columns), appears after the read.
    await admin.query('CREATE FUNCTION public.aws_check_auto_payout(_c uuid) RETURNS jsonb LANGUAGE sql AS $$ SELECT NULL::jsonb $$');
    assert.equal((await apply(PRE)).code, CODES.DEPLOYMENT_COLLISION);
    await admin.query(`DROP FUNCTION ${GET}`);
    await admin.query(`CREATE TABLE ${PAYOUTS} (check_id uuid PRIMARY KEY, enabled boolean NOT NULL DEFAULT true); ALTER TABLE ${PAYOUTS} OWNER TO checksops_admin`);
    const squatted = await inspect();
    assert.ok(squatted.precondition_failures.includes('created_tables_absent_or_intended'), JSON.stringify(squatted.precondition_failures));
    assert.equal((await apply(PRE)).code, CODES.DEPLOYMENT_COLLISION);
    assert.equal((await apply(squatted.live_definition_sha256)).code, CODES.DEPLOYMENT_COLLISION);
    await admin.query(`DROP TABLE ${PAYOUTS}`);
    assert.deepEqual(await procs(), []);
    assert.deepEqual(await tables(), []);
    assert.equal((await inspect()).live_definition_sha256, PRE);

    // One apply on the intended fingerprint: the table and the five functions, owned by the login, with the reviewed
    // grants only; nothing about the predecessors moved.
    const applied = await apply(PRE);
    assert.equal(applied.ok, true, JSON.stringify(applied));
    assert.equal(applied.details.receipt.before_hash, PRE);
    assert.equal(applied.details.receipt.after_hash, PINS[KEY].intended_replacement_sha256);
    const after = await inspect();
    assert.equal(after.already_applied, true);
    assert.equal(after.live_definition_sha256, PINS[KEY].intended_replacement_sha256);
    assert.deepEqual(after.precondition_failures, []);
    assert.deepEqual(after.release_sql_inspect.predecessors, { sql97: true, sql106: true });
    assert.deepEqual(after.release_sql_inspect.functions.map((row) => row.state), ['intended', 'intended', 'intended', 'intended', 'intended']);
    const config = ['search_path=public', 'row_security=off'];
    const proc = (identity, result, execute) => ({ identity, owner: 'checksops_admin', prosecdef: true, proconfig: config, result, execute });
    assert.deepEqual(await procs(), [
      proc('aws_auto_payout_finish(uuid,text,text)', 'text', ['checksops', 'checksops_admin']),
      proc('aws_auto_payouts_claim(timestamp with time zone,integer,uuid[])', CLAIM_RESULT, ['checksops', 'checksops_admin']),
      proc('aws_check_auto_payout(uuid)', 'jsonb', ['authenticated', 'checksops', 'checksops_admin']),
      proc('aws_check_auto_payout_shares(uuid)', 'jsonb', ['checksops_admin']),
      proc('aws_set_check_auto_payout(uuid,boolean,uuid)', 'jsonb', ['authenticated', 'checksops', 'checksops_admin']),
    ]);
    assert.deepEqual(await tables(), [
      { name: 'check_auto_payouts', owner: 'checksops_admin', rls: true, forced: false, policies: [POLICY],
        triggers: [], grants: ['authenticated SELECT', 'checksops SELECT'] },
    ]);
    // No row was written by the apply.
    assert.deepEqual((await admin.query(`SELECT (SELECT count(*)::int FROM ${PAYOUTS}) AS payouts, (SELECT count(*)::int FROM public.check_audit_log) AS audit`)).rows[0], { payouts: 0, audit: 0 });
    // A second apply: refused, the database already past the pinned pre-state.
    assert.equal((await apply(PRE)).code, CODES.UNRELATED_MUTATION);
    assert.equal((await inspect()).live_definition_sha256, PINS[KEY].intended_replacement_sha256);
  } finally {
    await fx.close();
  }
});
