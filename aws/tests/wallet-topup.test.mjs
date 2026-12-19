import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import {
  EARLY_LAST_BUSINESS_DAY,
  EARLY_LOOKBACK_DAYS,
  EARLY_WAIT_BUSINESS_DAYS,
  businessDaysSinceUtc,
  checkNeedCents,
  dailyBlocker,
  earlyBlocker,
  earlyTimingBlocker,
  isBankingDayUtc,
  planTopups,
} from '../functions/api/wallet-topup-plan.mjs';
import {
  AUTO_TOPUP_MAX_PULLS,
  CLAIM_SQL,
  FINISH_SQL,
  PULL_TRANSFER_SQL,
  followUpOf,
  handleWalletTopupDryRunJob,
  handleWalletTopupJob,
  isWalletTopupDryRunInvocation,
  isWalletTopupInvocation,
  runWalletTopup,
  runWalletTopupDryRun,
  walletTopupMode,
} from '../functions/api/wallet-topup.mjs';
import {
  WALLET_TOPUP_TOTP_ACTION as ROUTE_ACTION,
  mapWalletTopupSqlError,
  runTenantWalletTopup,
} from '../functions/api/wallet-topup-settings.mjs';
import { WALLET_TOPUP_TOTP_ACTION as TOTP_ACTION } from '../functions/api/auth-financial-totp.mjs';
import {
  WALLET_TOPUP_TOTP_ACTION as FUND_ACTION,
  isWalletTopupAutomation,
  loadWalletTopupAuthority,
} from '../functions/api/providers/production/moov-wallet-fund.mjs';

const T1 = '11111111-1111-4111-8111-111111111111';
const T2 = '22222222-2222-4222-8222-222222222222';
const U1 = '33333333-3333-4333-8333-333333333333';
const OWNER = '44444444-4444-4444-8444-444444444444';
const C1 = '55555555-5555-4555-8555-555555555555';
const C2 = '66666666-6666-4666-8666-666666666666';
const P1 = '77777777-7777-4777-8777-777777777777';
const MONDAY = Date.parse('2026-12-14T15:00:00Z');
const SATURDAY = Date.parse('2026-12-19T15:00:00Z');
const WEDNESDAY_BEFORE = '2026-12-16T18:00:00Z';

const robot = (over = {}) => ({
  tenant_id: T1, daily_enabled: true, early_enabled: false, early_enabled_at: null,
  auto_funding_enabled: true, funding_strategy: 'target_balance', target_wallet_balance_cents: 2500000,
  maximum_single_pull_cents: 2500000, maximum_daily_pull_cents: 5000000, has_funding_bank: true, ach_authorized: true,
  ...over,
});

test('the step-up action key is the same in the route, the step-up binding and the funding code', () => {
  assert.equal(ROUTE_ACTION, 'wallet.topup_authorize');
  assert.equal(TOTP_ACTION, ROUTE_ACTION);
  assert.equal(FUND_ACTION, ROUTE_ACTION);
});

test('banking days are Monday to Friday on the UTC date', () => {
  assert.equal(isBankingDayUtc(MONDAY), true);
  assert.equal(isBankingDayUtc(SATURDAY), false);
  assert.equal(isBankingDayUtc(Date.parse('2026-12-20T23:59:00Z')), false);
});

test('the daily robot asks for the gap to the target, counting only daily pulls on their way', () => {
  const plan = planTopups({
    robots: [robot()],
    wallets: { [T1]: 1000000 },
    openPulls: [
      { tenant_id: T1, kind: 'daily', status: 'submitted', amount_cents: 300000 },
      { tenant_id: T1, kind: 'early', status: 'submitted', amount_cents: 900000, check_id: C1 },
      { tenant_id: T1, kind: 'daily', status: 'completed', amount_cents: 999999 },
    ],
    now: MONDAY,
  });
  assert.deepEqual(plan.pulls, [{ tenant_id: T1, kind: 'daily', check_id: null, amount_cents: 1200000 }]);
});

test('the daily robot asks for nothing on a weekend, at or above target, or when a rule is missing', () => {
  assert.equal(planTopups({ robots: [robot()], wallets: { [T1]: 0 }, now: SATURDAY }).skipped[0].reason, 'not_a_banking_day');
  assert.equal(planTopups({ robots: [robot()], wallets: { [T1]: 2500000 }, now: MONDAY }).skipped[0].reason, 'at_or_above_target');
  assert.equal(planTopups({ robots: [robot()], wallets: {}, now: MONDAY }).skipped[0].reason, 'wallet_unknown');
  assert.equal(dailyBlocker(robot({ auto_funding_enabled: false })), 'auto_funding_off');
  assert.equal(dailyBlocker(robot({ funding_strategy: 'payment_shortage' })), 'not_target_balance');
  assert.equal(dailyBlocker(robot({ target_wallet_balance_cents: 0 })), 'no_target');
  assert.equal(dailyBlocker(robot({ has_funding_bank: false })), 'no_funding_bank');
  assert.equal(dailyBlocker(robot({ ach_authorized: false })), 'ach_not_authorized');
  assert.equal(dailyBlocker(robot({ daily_enabled: false })), 'robot_off');
});

test('the early robot shares the wallet between new checks, oldest first, and keeps open early pulls for their checks', () => {
  const plan = planTopups({
    robots: [robot({ daily_enabled: false, early_enabled: true })],
    wallets: { [T1]: 400000 },
    openPulls: [
      { tenant_id: T1, kind: 'early', status: 'claimed', amount_cents: 500000, check_id: P1 },
      { tenant_id: T1, kind: 'daily', status: 'submitted', amount_cents: 100000 },
    ],
    candidates: [
      { tenant_id: T1, check_id: C1, accepted_at: WEDNESDAY_BEFORE, armed_total_cents: '300000', check_amount_cents: '1000000' },
      { tenant_id: T1, check_id: C2, accepted_at: WEDNESDAY_BEFORE, armed_total_cents: null, shares_total_cents: 1000000, check_amount_cents: '1500000' },
    ],
    now: SATURDAY,
  });
  // Deposited Wednesday: Thursday and Friday have passed, so both are due. Spare 400000 + 100000 = 500000: the first
  // check (300000) is covered, the second gets its review shares 1000000 - 200000 (not the 1500000 check amount).
  assert.deepEqual(plan.pulls, [{ tenant_id: T1, kind: 'early', check_id: C2, amount_cents: 800000 }]);
  assert.deepEqual(plan.skipped, [{ tenant_id: T1, kind: 'early', check_id: C1, reason: 'wallet_covers_it' }]);
});

test('what a check will pay out of the wallet: the armed payout, else the review shares now, never the check amount', () => {
  assert.equal(checkNeedCents({ armed_total_cents: '700', shares_total_cents: 800, check_amount_cents: 900 }), 700);
  assert.equal(checkNeedCents({ armed_total_cents: null, shares_total_cents: 800, check_amount_cents: 900 }), 800);
  assert.equal(checkNeedCents({ armed_total_cents: null, shares_total_cents: 0, check_amount_cents: '900' }), 0);
  assert.equal(checkNeedCents({ armed_total_cents: null, shares_total_cents: null, check_amount_cents: '900' }), 0);
  assert.equal(checkNeedCents({}), 0);
  assert.equal(earlyBlocker(robot({ early_enabled: true, ach_authorized: false })), 'ach_not_authorized');
});

test('a pull is followed up from its funding transfer', () => {
  assert.deepEqual(followUpOf({ pullStatus: 'claimed', transfer: null, ageSeconds: 10 }), { finish: null, resend: false });
  assert.deepEqual(followUpOf({ pullStatus: 'claimed', transfer: null, ageSeconds: 120 }), { finish: null, resend: true });
  assert.equal(followUpOf({ pullStatus: 'claimed', transfer: null, ageSeconds: 3600 }).finish, 'failed');
  assert.equal(followUpOf({ pullStatus: 'claimed', transfer: { status: 'pending' }, ageSeconds: 0 }).finish, 'submitted');
  assert.equal(followUpOf({ pullStatus: 'submitted', transfer: { status: 'processing' }, ageSeconds: 0 }).finish, null);
  assert.equal(followUpOf({ pullStatus: 'submitted', transfer: { status: 'completed' }, ageSeconds: 0 }).finish, 'completed');
  assert.equal(followUpOf({ pullStatus: 'submitted', transfer: { status: 'returned' }, ageSeconds: 0 }).finish, 'returned');
  assert.equal(followUpOf({ pullStatus: 'submitted', transfer: { status: 'failed' }, ageSeconds: 0 }).finish, 'failed');
  assert.equal(followUpOf({ pullStatus: 'claimed', transfer: { status: 'unknown' }, ageSeconds: 0 }).finish, 'unknown');
  assert.equal(followUpOf({ pullStatus: 'unknown', transfer: { status: 'unknown' }, ageSeconds: 0 }).finish, null);
  assert.equal(followUpOf({ pullStatus: 'claimed', transfer: { status: 'submitting' }, ageSeconds: 30 }).finish, null);
});

const scheduled = (job, extra = {}) => ({
  checksops_scheduler: 'eventbridge-scheduler', job, rawPath: `/scheduled/${job}`,
  actor_application_user_id: OWNER, tenant_ids: [T1], ...extra,
});

test('only a direct scheduler invocation of each job is accepted', () => {
  assert.equal(isWalletTopupInvocation(scheduled('wallet-topup')), true);
  assert.equal(isWalletTopupDryRunInvocation(scheduled('wallet-topup-dry-run')), true);
  assert.equal(isWalletTopupInvocation(scheduled('wallet-topup-dry-run')), false);
  assert.equal(isWalletTopupInvocation({ ...scheduled('wallet-topup'), headers: {} }), false);
  assert.equal(isWalletTopupInvocation({ ...scheduled('wallet-topup'), body: '{}' }), false);
  assert.equal(isWalletTopupInvocation({ ...scheduled('wallet-topup'), rawPath: '/scheduled/auto-payout' }), false);
});

const withEnv = async (vars, fn) => {
  const saved = {};
  for (const k of Object.keys(vars)) { saved[k] = process.env[k]; if (vars[k] === undefined) delete process.env[k]; else process.env[k] = vars[k]; }
  try { return await fn(); } finally {
    for (const k of Object.keys(vars)) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  }
};

test('both jobs are off unless their switch is exactly "true"', async () => {
  await withEnv({ AWS_WALLET_TOPUP_ENABLED: 'TRUE', AWS_WALLET_TOPUP_DRY_RUN_ENABLED: ' true' }, async () => {
    const lines = [];
    const real = await handleWalletTopupJob(scheduled('wallet-topup'), { log: (l) => lines.push(l), createClient: () => { throw new Error('no'); } });
    assert.equal(real.ok, false);
    assert.equal(real.error, 'wallet_topup_disabled');
    const dry = await handleWalletTopupDryRunJob(scheduled('wallet-topup-dry-run'), { log: (l) => lines.push(l) });
    assert.equal(dry.error, 'wallet_topup_dry_run_disabled');
    assert.equal(lines.length, 2);
  });
});

test('the real job needs exactly one execution mode', async () => {
  await withEnv({
    AWS_WALLET_TOPUP_ENABLED: 'true', AWS_PROVIDER_SANDBOX_EXECUTION_ENABLED: undefined,
  }, async () => {
    if (walletTopupMode() === null) {
      const out = await handleWalletTopupJob(scheduled('wallet-topup'), { log: () => {} });
      assert.equal(out.error, 'wallet_topup_no_execution_mode');
    }
  });
  const refused = await runWalletTopup({ client: {}, actorId: OWNER, tenantIds: [T1], mode: null });
  assert.equal(refused.error, 'wallet_topup_no_execution_mode');
  assert.equal((await runWalletTopup({ client: {}, actorId: OWNER, tenantIds: [T1], mode: 'ambiguous' })).statusCode, 409);
  assert.equal((await runWalletTopup({ client: {}, actorId: null, tenantIds: [T1], mode: 'sandbox' })).error, 'scheduled_actor_required');
});

/** A fake database: answers by SQL text, records every statement. */
const fakeDb = (answers) => {
  const calls = [];
  return {
    calls,
    query: async (sql, params = []) => {
      calls.push({ sql: String(sql), params });
      const text = String(sql);
      for (const [match, answer] of answers) {
        if (typeof match === 'string' ? text.includes(match) : match.test(text)) {
          return typeof answer === 'function' ? answer(params, calls) : answer;
        }
      }
      return { rows: [], command: text.trim().split(/\s+/)[0].toUpperCase() };
    },
  };
};

const ownerAnswers = (extra = []) => [
  ...extra,
  ['is_platform_owner()', { rows: [{ ok: true }] }],
  ['FROM public.tenants t WHERE t.id = ANY', { rows: [{ id: T1 }] }],
  ['FROM public.tenant_wallet_topup w\n  LEFT JOIN', { rows: [robot()] }],
  ['aws_wallet_topup_open_pulls', { rows: [] }],
  ['FROM public.check_intake_items c', { rows: [] }],
  ['FROM public.payment_wallets', { rows: [{ tenant_id: T1, available_cents: '500000' }] }],
  ['daily_enabled_by::text AS daily_by', { rows: [{ tenant_id: T1, daily_by: U1, early_by: null }] }],
];

test('the practice run reports what it would pull and writes nothing', async () => {
  const db = fakeDb(ownerAnswers());
  const out = await runWalletTopupDryRun({ client: db, actorId: OWNER, tenantIds: [T1], deps: { now: () => MONDAY } });
  assert.equal(out.ok, true);
  assert.equal(out.dryRun, true);
  assert.equal(out.moneyMoved, false);
  assert.deepEqual(out.pulls, [{ tenant_id: T1, kind: 'daily', check_id: null, amount_cents: 2000000, outcome: 'would_pull' }]);
  assert.ok(db.calls.some((c) => c.sql === 'SET TRANSACTION READ ONLY'));
  assert.ok(!db.calls.some((c) => c.sql === 'SET TRANSACTION READ WRITE'));
  assert.ok(!db.calls.some((c) => /aws_wallet_topup_claim|aws_wallet_topup_finish/.test(c.sql)));
});

test('the practice run refuses an actor who is not the platform owner', async () => {
  const db = fakeDb([['is_platform_owner()', { rows: [{ ok: false }] }]]);
  const out = await runWalletTopupDryRun({ client: db, actorId: OWNER, tenantIds: [T1] });
  assert.equal(out.error, 'scheduled_actor_not_platform_owner');
});

test('the real run reads the live balance, claims, funds as the member and records the outcome', async () => {
  let transferRow = null;
  const db = fakeDb(ownerAnswers([
    [CLAIM_SQL, { rows: [{ result: { ok: true, pull_id: P1, amount_cents: 2400000, acted_as: U1 } }] }],
    [FINISH_SQL, (params) => ({ rows: [{ result: { ok: true, pull_id: params[0], status: params[1], robots_stopped: false } }] })],
    [PULL_TRANSFER_SQL, () => ({ rows: transferRow ? [transferRow] : [] })],
  ]));
  const funded = [];
  const out = await runWalletTopup({
    client: db, actorId: OWNER, tenantIds: [T1], mode: 'sandbox',
    deps: {
      now: () => MONDAY,
      walletTopupBalance: async ({ tenantId, mapping }) => {
        assert.equal(tenantId, T1);
        assert.equal(mapping.application_user_id, U1);
        return { ok: true, statusCode: 200, available_cents: 100000 };
      },
      walletTopupFund: async ({ automation, mapping, environment }) => {
        funded.push({ automation, user: mapping.application_user_id, environment });
        transferRow = { id: 'x', status: 'pending', provider_transfer_id: 'moov-1' };
        return { ok: true, statusCode: 200 };
      },
    },
  });
  assert.equal(out.ok, true);
  assert.equal(out.started, 1);
  assert.deepEqual(funded, [{ automation: { kind: 'wallet_topup', tenantId: T1, pullId: P1 }, user: U1, environment: 'sandbox' }]);
  const claim = db.calls.find((c) => c.sql === CLAIM_SQL);
  assert.deepEqual(claim.params, [T1, 'daily', null, 2400000]);
  const finish = db.calls.find((c) => c.sql === FINISH_SQL);
  assert.deepEqual(finish.params, [P1, 'submitted', 'moov-1', null]);
  assert.equal(out.pulls[0].outcome, 'submitted');
  assert.ok(!JSON.stringify(out).includes('2400000'), 'the real report carries no amounts');
});

test('a funding refused before anything was written records the pull failed, nothing sent', async () => {
  const db = fakeDb(ownerAnswers([
    [CLAIM_SQL, { rows: [{ result: { ok: true, pull_id: P1, amount_cents: 100, acted_as: U1 } }] }],
    [FINISH_SQL, (params) => ({ rows: [{ result: { ok: true, status: params[1], robots_stopped: false } }] })],
  ]));
  const out = await runWalletTopup({
    client: db, actorId: OWNER, tenantIds: [T1], mode: 'sandbox',
    deps: {
      now: () => MONDAY,
      walletTopupBalance: async () => ({ ok: true, available_cents: 0 }),
      walletTopupFund: async () => ({ ok: false, statusCode: 403, error: 'transfer_post_held' }),
    },
  });
  const finish = db.calls.find((c) => c.sql === FINISH_SQL);
  assert.deepEqual(finish.params, [P1, 'failed', null, 'transfer_post_held']);
  assert.equal(out.pulls[0].outcome, 'failed');
});

test('a claim the database refuses is reported and nothing is funded', async () => {
  const db = fakeDb(ownerAnswers([[CLAIM_SQL, { rows: [{ result: { ok: false, reason: 'limit_reached' } }] }]]));
  let funded = 0;
  const out = await runWalletTopup({
    client: db, actorId: OWNER, tenantIds: [T1], mode: 'sandbox',
    deps: { now: () => MONDAY, walletTopupBalance: async () => ({ ok: true, available_cents: 0 }), walletTopupFund: async () => { funded += 1; } },
  });
  assert.equal(funded, 0);
  assert.equal(out.refused, 1);
  assert.equal(out.pulls[0].reason, 'limit_reached');
  assert.ok(AUTO_TOPUP_MAX_PULLS >= 1);
});

test('the funding authority refuses anything but a claimed pull of this member under a robot that is on', async () => {
  assert.equal(isWalletTopupAutomation({ kind: 'wallet_topup', tenantId: T1, pullId: P1 }), true);
  assert.equal(isWalletTopupAutomation({ kind: 'auto_payout', tenantId: T1, pullId: P1 }), false);
  const row = { pull_id: P1, tenant_id: T1, kind: 'early', status: 'claimed', amount_cents: '1500', acted_as: U1, stepup_log_id: C1, robot_on: true, stepup_ok: true };
  const auth = (over, args = {}) => loadWalletTopupAuthority(
    { query: async () => ({ rows: [{ ...row, ...over }] }) },
    { automation: { kind: 'wallet_topup', tenantId: T1, pullId: P1 }, userId: U1, tenantId: T1, ...args },
  );
  assert.deepEqual(await auth({}), { ok: true, pullId: P1, kind: 'early', amountCents: 1500, stepupLogId: C1 });
  assert.equal((await auth({ status: 'submitted' })).error, 'wallet_topup_not_claimed');
  assert.equal((await auth({}, { tenantId: T2 })).error, 'wallet_topup_not_claimed');
  assert.equal((await auth({ acted_as: T2 })).error, 'wallet_topup_authorizer_mismatch');
  assert.equal((await auth({ robot_on: false })).error, 'wallet_topup_robot_off');
  assert.equal((await auth({ stepup_ok: false })).error, 'wallet_topup_stepup_missing');
  assert.equal((await auth({}, { automation: { kind: 'x' } })).error, 'automation_unsupported');
});

const routeDb = (answers) => fakeDb([
  ['SAVEPOINT', { rows: [] }],
  ['RELEASE SAVEPOINT', { rows: [] }],
  ['ROLLBACK TO SAVEPOINT', { rows: [] }],
  ...answers,
]);

test('turning a robot on needs this login\'s fresh code; the setter gets that row', async () => {
  const claims = { sub: U1, auth_time: 1765000000 };
  const none = routeDb([['FROM public.financial_stepup_log', { rows: [] }]]);
  const refused = await runTenantWalletTopup({
    client: none, mapping: { application_user_id: U1 }, claims, spoof: {}, body: { tenant_id: T1, action: 'set', kind: 'early', enabled: true },
  });
  assert.equal(refused.statusCode, 401);
  assert.equal(refused.actionKey, 'wallet.topup_authorize');
  assert.ok(!none.calls.some((c) => c.sql.includes('aws_set_wallet_topup')));

  const db = routeDb([
    ['FROM public.financial_stepup_log', { rows: [{ id: C2 }] }],
    ['aws_set_wallet_topup', { rows: [{ result: { ok: true, early_enabled: true } }] }],
    ['FROM public.tenant_wallet_topup w WHERE', { rows: [{ early_enabled: true, early_enabled_by: U1, early_enabled_at: new Date(MONDAY) }] }],
    ['FROM public.wallet_topup_pulls', { rows: [] }],
    ['FROM public.profiles', { rows: [{ name: 'Pat' }] }],
  ]);
  const out = await runTenantWalletTopup({
    client: db, mapping: { application_user_id: U1 }, claims, spoof: {}, body: { tenant_id: T1, action: 'set', kind: 'early', enabled: true },
  });
  assert.equal(out.ok, true);
  const set = db.calls.find((c) => c.sql.includes('aws_set_wallet_topup'));
  assert.deepEqual(set.params, [T1, 'early', true, C2]);
  assert.equal(out.topup.early.enabled, true);
  assert.equal(out.topup.early.enabled_by_you, true);
});

test('the route checks the request shape and maps the setter\'s refusals', async () => {
  const db = routeDb([]);
  const base = { client: db, mapping: { application_user_id: U1 }, claims: {}, spoof: {} };
  assert.equal((await runTenantWalletTopup({ ...base, body: { tenant_id: 'x' } })).error, 'missing_tenant');
  assert.equal((await runTenantWalletTopup({ ...base, body: { tenant_id: T1, action: 'set', kind: 'weekly', enabled: true } })).error, 'invalid_field');
  assert.equal((await runTenantWalletTopup({ ...base, body: { tenant_id: T1, action: 'set', kind: 'daily', enabled: 'false' } })).error, 'invalid_field');
  assert.equal(mapWalletTopupSqlError({ message: 'wallet_topup_forbidden' }).statusCode, 403);
  assert.equal(mapWalletTopupSqlError({ message: 'wallet_topup_stepup_required' }).error, 'totp_required');
  assert.equal(mapWalletTopupSqlError({ code: '42883', message: 'x' }).error, 'wallet_topup_not_ready');
  assert.equal(mapWalletTopupSqlError({ message: 'wallet_topup_finish_invalid' }), null);
});

test('the API dispatches both scheduled paths and the member route', () => {
  const index = readFileSync(new URL('../functions/api/index.mjs', import.meta.url), 'utf8');
  assert.match(index, /path === '\/scheduled\/wallet-topup-dry-run' \|\| path === '\/scheduled\/wallet-topup'/);
  const services = readFileSync(new URL('../functions/api/app-services.mjs', import.meta.url), 'utf8');
  assert.match(services, /'tenant-wallet-topup',/);
  assert.match(services, /case 'tenant-wallet-topup':\n\s+return handleTenantWalletTopup\(event\);/);
});

test('business days since a deposit count the weekdays after its UTC date, as SQL 197 counts them', () => {
  const MON = '2026-12-14T20:00:00Z';
  assert.equal(businessDaysSinceUtc(MON, Date.parse('2026-12-14T23:00:00Z')), 0);
  assert.equal(businessDaysSinceUtc(MON, Date.parse('2026-12-15T01:00:00Z')), 1);
  assert.equal(businessDaysSinceUtc(MON, Date.parse('2026-12-16T09:00:00Z')), 2);
  assert.equal(businessDaysSinceUtc(MON, Date.parse('2026-12-18T09:00:00Z')), 4);
  // Deposited Friday: the weekend does not count; Tuesday is the second business day.
  const FRI = '2026-12-18T16:00:00Z';
  assert.equal(businessDaysSinceUtc(FRI, SATURDAY), 0);
  assert.equal(businessDaysSinceUtc(FRI, Date.parse('2026-12-21T12:00:00Z')), 1);
  assert.equal(businessDaysSinceUtc(FRI, Date.parse('2026-12-22T12:00:00Z')), 2);
  assert.equal(businessDaysSinceUtc('not a time', SATURDAY), null);
});

test('the early robot waits two business days after the deposit, and stops after the third', () => {
  assert.equal(EARLY_WAIT_BUSINESS_DAYS, 2);
  assert.equal(EARLY_LAST_BUSINESS_DAY, 3);
  // The SQL read must reach back past a weekend to the last business day a pull may start.
  assert.ok(EARLY_LOOKBACK_DAYS >= EARLY_LAST_BUSINESS_DAY + 2);
  const MON = '2026-12-14T20:00:00Z';
  assert.equal(earlyTimingBlocker({ accepted_at: MON }, Date.parse('2026-12-15T15:00:00Z')), 'waiting_two_business_days');
  assert.equal(earlyTimingBlocker({ accepted_at: MON }, Date.parse('2026-12-16T15:00:00Z')), null);
  assert.equal(earlyTimingBlocker({ accepted_at: MON }, Date.parse('2026-12-17T15:00:00Z')), null);
  assert.equal(earlyTimingBlocker({ accepted_at: MON }, Date.parse('2026-12-18T15:00:00Z')), 'pull_window_passed');
  assert.equal(earlyTimingBlocker({ accepted_at: null }, MONDAY), 'deposit_time_unknown');
  const robots = [robot({ daily_enabled: false, early_enabled: true })];
  const candidate = { tenant_id: T1, check_id: C1, accepted_at: MON, shares_total_cents: 500000, check_amount_cents: '900000' };
  const tuesday = planTopups({ robots, wallets: { [T1]: 0 }, candidates: [candidate], now: Date.parse('2026-12-15T15:00:00Z') });
  assert.deepEqual(tuesday.pulls, []);
  assert.deepEqual(tuesday.skipped, [{ tenant_id: T1, kind: 'early', check_id: C1, reason: 'waiting_two_business_days' }]);
  const wednesday = planTopups({ robots, wallets: { [T1]: 0 }, candidates: [candidate], now: Date.parse('2026-12-16T15:00:00Z') });
  assert.deepEqual(wednesday.pulls, [{ tenant_id: T1, kind: 'early', check_id: C1, amount_cents: 500000 }]);
  // A waiting check does not take the wallet's spare money from a due one.
  const waiting = { ...candidate, check_id: C2, accepted_at: '2026-12-16T10:00:00Z' };
  const both = planTopups({ robots, wallets: { [T1]: 100000 }, candidates: [candidate, waiting], now: Date.parse('2026-12-16T15:00:00Z') });
  assert.deepEqual(both.pulls, [{ tenant_id: T1, kind: 'early', check_id: C1, amount_cents: 400000 }]);
  // No review shares: nothing is pulled, whatever the check amount.
  const noShares = planTopups({ robots, wallets: { [T1]: 0 }, candidates: [{ ...candidate, shares_total_cents: null }], now: Date.parse('2026-12-16T15:00:00Z') });
  assert.deepEqual(noShares.pulls, []);
  assert.deepEqual(noShares.skipped, [{ tenant_id: T1, kind: 'early', check_id: C1, reason: 'no_review_shares' }]);
});
