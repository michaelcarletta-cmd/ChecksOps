/**
 * Wallet top-up: the scheduled jobs that move money from a company's bank to its wallet with no person in the loop
 * (SQL 199, aws/workflows/sql/199_wallet_topup.sql; what each robot asks for: wallet-topup-plan.mjs).
 *
 * Owner 2026-12-17: "Build Part 2" (keep the extra in the wallet with a daily top-up to the target, and "pull early"
 * when a check is deposited), with these safety rules: each company turns a robot on itself with a member's
 * authenticator code; every pull is capped by the company's limits; a check's automatic payout waits until its early
 * pull has landed (SQL 199's claim); a refused or returned pull turns both robots off and says why (SQL 199's finish).
 *
 * Two jobs, one file:
 *   wallet-topup-dry-run  practice: reads, plans, reports what it would pull. One READ ONLY transaction, always rolled
 *                         back; no provider call; the wallet balance is the one last read from Moov. Off unless
 *                         AWS_WALLET_TOPUP_DRY_RUN_ENABLED is exactly "true".
 *   wallet-topup          pulls. Off unless AWS_WALLET_TOPUP_ENABLED is exactly "true". Each run:
 *     1. follows up the pulls still on their way (the funding transfer's own row, wallet-fund:<pull id>, as webhooks
 *        update it) and records completed, failed, returned or unknown through SQL 199's finish;
 *     2. reads the live wallet balance of each company with something to decide (as the member who turned its robot
 *        on, the read the WalletOps screen makes);
 *     3. plans, then for each pull: SQL 199's claim (committed first; it applies the limits and refuses a second
 *        daily pull for the date or a second early pull for the check), then the same funding code the "Add funds"
 *        click runs (providers/production/moov-wallet-fund.mjs handleWalletTopupMoovFund), acting as that member, with
 *        the pull's id as the transfer's idempotency key, then records submitted, failed or unknown.
 *   No schedule calls either job yet.
 *
 * Modes: the production funding when production payment execution, live reads, the financial activation and the
 * transfer switch are all on; the sandbox funding when only sandbox execution is on (staging). Both, or neither:
 * nothing runs.
 *
 * Who it runs as: reads, claims and finishes as the reviewed platform-owner application user id written into the
 * schedule definition (identity only), refused unless public.is_platform_owner(); the funding as the member.
 * Which companies: only the ones the schedule definition lists (tenant_ids).
 * Limits: at most AUTO_TOPUP_MAX_PULLS pulls started per run, none after AUTO_TOPUP_START_CUTOFF_MS.
 * What leaves the real job: ids, counts and reason codes only. The practice report also gives the cents it would pull.
 */
import pg from 'pg';

import { APP_USER_EMAIL_GUC, APP_USER_ID_GUC } from './cognito.mjs';
import { parseBody, ignoredSpoof } from './data.mjs';
import { buildWriteClientConfig, sanitizePublicError } from './db-health.mjs';
import { financialPermissionsActivated } from './financial-flags.mjs';
import { executionAllowed, providerLiveReadsEnabled } from './provider-flags.mjs';
import { sameProvider } from './providers/payment-provider.mjs';
import { providerSandboxExecutionEnabled } from './sandbox-flags.mjs';
import { loadDatabaseCredentials } from './secrets.mjs';
import { KNOWN_TENANTS_SQL, dryRunActorOf, dryRunTenantsOf } from './auto-payout-dry-run.mjs';
import {
  EARLY_CANDIDATES_SQL,
  EARLY_LOOKBACK_DAYS,
  earlyTimingBlocker,
  OPEN_PULLS_SQL,
  ROBOTS_SQL,
  WALLETS_SQL,
  planTopups,
} from './wallet-topup-plan.mjs';
import { flagTrue } from './ops-readiness.mjs';

const { Client } = pg;

export const WALLET_TOPUP_JOB = 'wallet-topup';
export const WALLET_TOPUP_DRY_RUN_JOB = 'wallet-topup-dry-run';
export const WALLET_TOPUP_MODE_PRODUCTION = 'production';
export const WALLET_TOPUP_MODE_SANDBOX = 'sandbox';
/** No pull is started after this (the API Lambda's timeout is 29 seconds). */
export const AUTO_TOPUP_START_CUTOFF_MS = 8000;
/** Pulls started per run. */
export const AUTO_TOPUP_MAX_PULLS = 3;
/** Early-pull candidates read per run. */
export const AUTO_TOPUP_CANDIDATE_LIMIT = 50;
/** Open pulls followed up per run. */
export const AUTO_TOPUP_FOLLOW_UP_LIMIT = 20;
/** A pull is another run's until it is this old. */
export const AUTO_TOPUP_SETTLE_MIN_AGE_SECONDS = 60;
/** A claimed pull that never reached Moov is recorded 'failed' (nothing was sent) once it is this old. */
export const AUTO_TOPUP_UNSENT_FINAL_AGE_SECONDS = 15 * 60;
/** The funding code's idempotency key prefix (moov-wallet-fund.mjs WALLET_FUND_KEY_PREFIX). */
export const PULL_KEY_PREFIX = 'wallet-fund:';

export const CLAIM_SQL = 'SELECT public.aws_wallet_topup_claim($1::uuid, $2, $3::uuid, $4::bigint, now()) AS result';
export const FINISH_SQL = 'SELECT public.aws_wallet_topup_finish($1::uuid, $2, $3, $4) AS result';
/** The funding transfer of one pull, by its key. */
export const PULL_TRANSFER_SQL = `SELECT t.id, t.status, t.provider_transfer_id
  FROM public.payment_transfers t
 WHERE t.tenant_id = $1::uuid AND t.idempotency_key = $2
 LIMIT 1`;
/** SQL 196's reader: the check's shares now (current.total_cents). */
export const CHECK_SHARES_SQL = 'SELECT public.aws_check_auto_payout($1::uuid) AS payout';
/** Who turned each robot on (the member the funding acts as). */
export const ROBOT_MEMBERS_SQL = `SELECT w.tenant_id::text AS tenant_id, w.daily_enabled_by::text AS daily_by,
       w.early_enabled_by::text AS early_by
  FROM public.tenant_wallet_topup w WHERE w.tenant_id = ANY ($1::uuid[])`;

const CODE_RE = /^[a-z0-9_]{1,60}$/;
const reasonCodeOf = (value, fallback) => {
  const text = String(value ?? '').trim().toLowerCase();
  if (!text) return fallback;
  if (CODE_RE.test(text)) return text;
  return text.replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 60) || fallback;
};

const invocationOf = (job) => (event) => {
  if (!event || typeof event !== 'object' || Array.isArray(event)) return false;
  if (event.checksops_scheduler !== 'eventbridge-scheduler' || event.job !== job) return false;
  if (event.version !== undefined || event.routeKey !== undefined || event.headers !== undefined) return false;
  if (event.httpMethod !== undefined || event.body !== undefined || event.isBase64Encoded !== undefined) return false;
  if (event.rawPath !== `/scheduled/${job}`) return false;
  const ctx = event.requestContext;
  if (ctx && (ctx.apiId !== undefined || ctx.requestId !== undefined || ctx.domainName !== undefined
    || ctx.accountId !== undefined || ctx.stage !== undefined)) return false;
  return true;
};

/**
 * EventBridge Scheduler invoking the Lambda directly for these jobs (IAM-authorized lambda:InvokeFunction, no shared
 * secret), the shape auto-payout.mjs isAutoPayoutInvocation accepts. An HTTP API request can never look like this.
 */
export const isWalletTopupInvocation = invocationOf(WALLET_TOPUP_JOB);
export const isWalletTopupDryRunInvocation = invocationOf(WALLET_TOPUP_DRY_RUN_JOB);

/** Exactly "true": no trimming and no other spelling turns a job on. */
export const walletTopupEnabled = () => process.env.AWS_WALLET_TOPUP_ENABLED === 'true';
export const walletTopupDryRunEnabled = () => process.env.AWS_WALLET_TOPUP_DRY_RUN_ENABLED === 'true';

/**
 * Production counts only when everything a production funding needs is on (a claim is recorded before the funding,
 * so the job never claims a pull it would then answer "sending is switched off" for). 'ambiguous' and null pull
 * nothing.
 */
export const walletTopupMode = () => {
  const production = executionAllowed('moov');
  const sandbox = providerSandboxExecutionEnabled();
  if (production && sandbox) return 'ambiguous';
  if (production) {
    return financialPermissionsActivated() && providerLiveReadsEnabled() && flagTrue('AWS_MOOV_TRANSFER_POST_ENABLED')
      ? WALLET_TOPUP_MODE_PRODUCTION
      : null;
  }
  return sandbox ? WALLET_TOPUP_MODE_SANDBOX : null;
};

/**
 * What a pull's funding transfer says about the pull. pullStatus: the pull's status now; ageSeconds: since it was
 * claimed. Returns { finish: status to record or null, resend: whether to run the funding again (same key) }.
 */
export function followUpOf({ pullStatus, transfer, ageSeconds }) {
  const status = String(transfer?.status || '');
  const old = Number(ageSeconds) >= AUTO_TOPUP_UNSENT_FINAL_AGE_SECONDS;
  const settled = Number(ageSeconds) >= AUTO_TOPUP_SETTLE_MIN_AGE_SECONDS;
  if (!transfer) {
    if (pullStatus !== 'claimed') return { finish: null, resend: false };
    if (old) return { finish: 'failed', resend: false, reason: 'claim_expired_unsent' };
    return { finish: null, resend: settled };
  }
  if (status === 'ready') {
    if (old && pullStatus === 'claimed') return { finish: 'failed', resend: false, reason: 'claim_expired_unsent' };
    return { finish: null, resend: settled && pullStatus === 'claimed' };
  }
  if (status === 'completed') return { finish: 'completed', resend: false };
  if (status === 'returned') return { finish: 'returned', resend: false, reason: 'pull_returned' };
  if (status === 'failed' || status === 'canceled' || status === 'cancelled') {
    return { finish: 'failed', resend: false, reason: 'pull_failed' };
  }
  if (status === 'unknown' || status === 'submitting') {
    if (status === 'submitting' && !old) return { finish: null, resend: false };
    return { finish: pullStatus === 'unknown' ? null : 'unknown', resend: false, reason: 'provider_outcome_unknown' };
  }
  // submitted, pending, processing: on its way.
  return { finish: pullStatus === 'submitted' ? null : 'submitted', resend: false };
}

const baseSummary = (job, mode = null, dryRun = false) => ({
  ok: true,
  statusCode: 200,
  job,
  mode,
  dryRun,
  liveProviderCalled: false,
  transferPosted: false,
  moneyMoved: false,
  tenantsListed: 0,
  unknownTenants: 0,
  robots: 0,
  followedUp: 0,
  started: 0,
  refused: 0,
  stopped: null,
  pulls: [],
  skipped: [],
});

const bindIdentityOnly = async (client, actorId) => {
  await client.query('SELECT set_config($1, $2, true)', [APP_USER_ID_GUC, actorId]);
  await client.query('SELECT set_config($1, $2, true)', [APP_USER_EMAIL_GUC, '']);
  await client.query('SELECT set_config($1, $2, true)', ['request.financial_execution', '0']);
  await client.query('SELECT set_config($1, $2, true)', ['request.aws_financial_permissions_activated', '0']);
};

/** One transaction as the schedule's platform owner. A write is durable only if COMMIT really committed. */
async function asOwner(client, actorId, write, fn) {
  await client.query('BEGIN');
  try {
    await client.query(write ? 'SET TRANSACTION READ WRITE' : 'SET TRANSACTION READ ONLY');
    await bindIdentityOnly(client, actorId);
    const out = await fn();
    if (!write) {
      await client.query('ROLLBACK');
      return out;
    }
    const committed = await client.query('COMMIT');
    if (String(committed?.command || 'COMMIT').toUpperCase() === 'ROLLBACK') {
      const error = new Error('transaction_not_committed');
      error.code = 'TRANSACTION_NOT_COMMITTED';
      throw error;
    }
    return out;
  } catch (error) {
    try { await client.query('ROLLBACK'); } catch { /* ignore */ }
    throw error;
  }
}

/** One transaction as a member (the robot's authorizer), for the funding and the live balance read. */
async function asMember(client, userId, fn) {
  let result = null;
  let threw = false;
  await client.query('BEGIN');
  try {
    await client.query('SET TRANSACTION READ WRITE');
    await client.query('SELECT set_config($1, $2, true)', [APP_USER_ID_GUC, userId]);
    await client.query('SELECT set_config($1, $2, true)', [APP_USER_EMAIL_GUC, '']);
    result = await fn();
    const status = Number(result?.statusCode || (result?.ok === false ? 400 : 200));
    await client.query(result?.ok !== false && status < 400 ? 'COMMIT' : 'ROLLBACK');
  } catch {
    threw = true;
    try { await client.query('ROLLBACK'); } catch { /* ignore */ }
  }
  return { result, threw };
}

/** Everything the planner needs, read as the platform owner in one READ ONLY transaction. */
async function readState(client, actorId, tenantIds, environment) {
  return asOwner(client, actorId, false, async () => {
    const owner = (await client.query('SELECT public.is_platform_owner() AS ok')).rows[0]?.ok === true;
    if (!owner) return { owner };
    const found = new Set((await client.query(KNOWN_TENANTS_SQL, [tenantIds])).rows.map((r) => String(r.id).toLowerCase()));
    const known = tenantIds.filter((id) => found.has(id));
    if (!known.length) return { owner, known, robots: [], openPulls: [], candidates: [], wallets: {}, members: {} };
    const robots = (await client.query(ROBOTS_SQL, [known])).rows;
    const openPulls = (await client.query(OPEN_PULLS_SQL, [known])).rows;
    const candidates = (await client.query(EARLY_CANDIDATES_SQL, [known, EARLY_LOOKBACK_DAYS, AUTO_TOPUP_CANDIDATE_LIMIT])).rows;
    for (const c of candidates) {
      if (Number(c.armed_total_cents) > 0) continue;
      const payout = (await client.query(CHECK_SHARES_SQL, [c.check_id])).rows[0]?.payout || null;
      const total = Number(payout?.current?.total_cents);
      c.shares_total_cents = Number.isSafeInteger(total) ? total : null;
    }
    const wallets = {};
    for (const row of (await client.query(WALLETS_SQL, [known, environment])).rows) {
      const n = Number(row.available_cents);
      if (Number.isSafeInteger(n)) wallets[String(row.tenant_id)] = n;
    }
    const members = {};
    for (const row of (await client.query(ROBOT_MEMBERS_SQL, [known])).rows) {
      members[String(row.tenant_id)] = { daily: row.daily_by, early: row.early_by };
    }
    return { owner, known, robots, openPulls, candidates, wallets, members };
  });
}

const ageSecondsOf = (createdAt, nowMs) => {
  const t = new Date(createdAt).getTime();
  return Number.isFinite(t) ? Math.max(0, (nowMs - t) / 1000) : 0;
};

/** The practice run: what the robots would pull now, from the balances last read from Moov. Moves nothing. */
export async function runWalletTopupDryRun({ client, actorId = null, tenantIds = null, environment = 'production', deps = {} } = {}) {
  const now = typeof deps.now === 'function' ? deps.now : Date.now;
  const summary = baseSummary(WALLET_TOPUP_DRY_RUN_JOB, environment, true);
  summary.tenantsListed = Array.isArray(tenantIds) ? tenantIds.length : 0;
  if (!actorId) return { ...summary, ok: false, statusCode: 403, error: 'scheduled_actor_required' };
  if (!Array.isArray(tenantIds) || !tenantIds.length) return { ...summary, ok: false, statusCode: 403, error: 'scheduled_tenants_required' };
  const state = await readState(client, actorId, tenantIds, environment);
  if (!state.owner) return { ...summary, ok: false, statusCode: 403, error: 'scheduled_actor_not_platform_owner' };
  summary.unknownTenants = tenantIds.length - state.known.length;
  summary.robots = state.robots.length;
  const plan = planTopups({ ...state, now: now() });
  summary.pulls = plan.pulls.map((p) => ({ ...p, outcome: 'would_pull' }));
  summary.skipped = plan.skipped;
  summary.openPulls = state.openPulls.map((p) => ({ pull_id: p.pull_id, tenant_id: p.tenant_id, kind: p.kind, status: p.status }));
  return summary;
}

export async function runWalletTopup({
  client, actorId = null, tenantIds = null, mode = null, deps = {}, fetchImpl = fetch, cutoffMs = AUTO_TOPUP_START_CUTOFF_MS,
} = {}) {
  const now = typeof deps.now === 'function' ? deps.now : Date.now;
  const started = now();
  const summary = baseSummary(WALLET_TOPUP_JOB, mode, false);
  summary.tenantsListed = Array.isArray(tenantIds) ? tenantIds.length : 0;
  const refuse = (statusCode, error) => ({ ...summary, ok: false, statusCode, error });
  if (mode !== WALLET_TOPUP_MODE_PRODUCTION && mode !== WALLET_TOPUP_MODE_SANDBOX) {
    return refuse(mode === 'ambiguous' ? 409 : 403, mode === 'ambiguous' ? 'ambiguous_execution_mode' : 'wallet_topup_no_execution_mode');
  }
  if (!actorId) return refuse(403, 'scheduled_actor_required');
  if (!Array.isArray(tenantIds) || !tenantIds.length) return refuse(403, 'scheduled_tenants_required');
  const pastCutoff = () => now() - started > cutoffMs;
  let posts = 0;

  const countingFetch = sameProvider(fetchImpl, (url, init = {}) => {
    summary.liveProviderCalled = true;
    if (String(init?.method || 'GET').toUpperCase() === 'POST' && /\/transfers(\?|$)/.test(String(url))) {
      summary.transferPosted = true;
      posts += 1;
    }
    return fetchImpl(url, init);
  });
  const loadFund = async () => deps.walletTopupFund
    || (await import('./providers/production/moov-wallet-fund.mjs')).handleWalletTopupMoovFund;
  const loadBalance = async () => deps.walletTopupBalance
    || (await import('./wallet-topup-balance.mjs')).readWalletTopupBalance;

  const fund = async (pull, userId) => {
    const handler = await loadFund();
    return asMember(client, userId, () => handler({
      client,
      mapping: { application_user_id: userId, email: '' },
      environment: mode,
      automation: { kind: 'wallet_topup', tenantId: pull.tenant_id, pullId: pull.pull_id },
      deps: {
        ...(deps.loadProviderSecrets ? { loadProviderSecrets: deps.loadProviderSecrets } : {}),
        ...(deps.loadSandboxCredentials ? { loadSandboxCredentials: deps.loadSandboxCredentials } : {}),
        fetchImpl: countingFetch,
      },
    }));
  };
  const transferOf = (pull) => asOwner(client, actorId, false, async () => (
    (await client.query(PULL_TRANSFER_SQL, [pull.tenant_id, `${PULL_KEY_PREFIX}${String(pull.pull_id).toLowerCase()}`])).rows[0] || null
  ));
  const finish = async (pull, status, reason, transfer) => {
    const result = await asOwner(client, actorId, true, async () => (
      (await client.query(FINISH_SQL, [pull.pull_id, status, transfer?.provider_transfer_id || null, reason || null])).rows[0]?.result || null
    ));
    if (status === 'completed' || status === 'returned' || (status === 'submitted' && transfer)) summary.moneyMoved = true;
    return result;
  };
  const record = (pull, outcome, reason = null) => {
    summary.pulls.push({ pull_id: pull.pull_id ?? null, tenant_id: pull.tenant_id, kind: pull.kind, check_id: pull.check_id ?? null, outcome, reason });
  };

  try {
    const state = await readState(client, actorId, tenantIds, mode);
    if (!state.owner) return refuse(403, 'scheduled_actor_not_platform_owner');
    summary.unknownTenants = tenantIds.length - state.known.length;
    summary.robots = state.robots.length;

    // 1. Follow up the pulls still on their way.
    for (const pull of state.openPulls.slice(0, AUTO_TOPUP_FOLLOW_UP_LIMIT)) {
      summary.followedUp += 1;
      const transfer = await transferOf(pull);
      const next = followUpOf({ pullStatus: pull.status, transfer, ageSeconds: ageSecondsOf(pull.created_at, now()) });
      if (next.resend && posts < AUTO_TOPUP_MAX_PULLS && !pastCutoff()) {
        await fund(pull, pull.acted_as);
        const after = await transferOf(pull);
        const again = followUpOf({ pullStatus: pull.status, transfer: after, ageSeconds: 0 });
        if (again.finish) await finish(pull, again.finish, again.reason, after);
        record(pull, again.finish || 'claimed', 'resent');
      } else if (next.finish) {
        const done = await finish(pull, next.finish, next.reason, transfer);
        record(pull, next.finish, done?.robots_stopped ? 'robots_stopped' : (next.reason || null));
      }
    }

    // 2. The live balance of each company with something to decide, as the member who turned its robot on.
    const needsBalance = new Set();
    for (const robot of state.robots) {
      if (robot.daily_enabled) needsBalance.add(String(robot.tenant_id));
      if (robot.early_enabled && state.candidates.some((c) => (
        String(c.tenant_id) === String(robot.tenant_id) && earlyTimingBlocker(c, started) === null
      ))) {
        needsBalance.add(String(robot.tenant_id));
      }
    }
    const wallets = {};
    const balance = await loadBalance();
    for (const tenantId of needsBalance) {
      if (pastCutoff()) break;
      const member = state.members[tenantId]?.daily || state.members[tenantId]?.early;
      if (!member) continue;
      const read = await asMember(client, member, () => balance({
        client, mapping: { application_user_id: member, email: '' }, environment: mode, tenantId,
        deps: {
          ...(deps.loadProviderSecrets ? { loadProviderSecrets: deps.loadProviderSecrets } : {}),
          ...(deps.loadSandboxCredentials ? { loadSandboxCredentials: deps.loadSandboxCredentials } : {}),
          fetchImpl: countingFetch,
        },
      }));
      const available = Number(read.result?.available_cents);
      if (!read.threw && read.result?.ok !== false && Number.isSafeInteger(available)) wallets[tenantId] = available;
    }

    // 3. Plan with the pulls still open after the follow-up, then claim and fund.
    const openAfter = (await asOwner(client, actorId, false, async () => (await client.query(OPEN_PULLS_SQL, [state.known])).rows));
    const plan = planTopups({ robots: state.robots, wallets, openPulls: openAfter, candidates: state.candidates, now: now() });
    summary.skipped = plan.skipped;
    for (const want of plan.pulls) {
      if (summary.started >= AUTO_TOPUP_MAX_PULLS || posts >= AUTO_TOPUP_MAX_PULLS) { summary.stopped = 'pull_cap'; break; }
      if (pastCutoff()) { summary.stopped = 'start_cutoff'; break; }
      const claimed = await asOwner(client, actorId, true, async () => (
        (await client.query(CLAIM_SQL, [want.tenant_id, want.kind, want.check_id, want.amount_cents])).rows[0]?.result || null
      ));
      if (!claimed?.ok) {
        summary.refused += 1;
        record(want, 'not_claimed', reasonCodeOf(claimed?.reason, 'claim_refused'));
        continue;
      }
      const pull = { ...want, pull_id: String(claimed.pull_id), acted_as: String(claimed.acted_as), status: 'claimed' };
      summary.started += 1;
      const sent = await fund(pull, pull.acted_as);
      const transfer = await transferOf(pull);
      const next = followUpOf({ pullStatus: 'claimed', transfer, ageSeconds: 0 });
      if (next.finish) {
        const done = await finish(pull, next.finish, next.reason, transfer);
        record(pull, next.finish, done?.robots_stopped ? 'robots_stopped' : (next.reason || null));
      } else if (!transfer && sent.result?.ok === false && Number(sent.result?.statusCode) < 500) {
        // Refused before anything was written (switched off, not authorized, bank not ready): nothing was sent.
        await finish(pull, 'failed', reasonCodeOf(sent.result?.error, 'not_sent'), null);
        record(pull, 'failed', reasonCodeOf(sent.result?.error, 'not_sent'));
      } else {
        record(pull, 'claimed', sent.threw ? 'fund_error' : 'not_sent_yet');
      }
    }
  } catch {
    // What this run committed stays committed; a later run follows up a pull left open.
    summary.ok = false;
    summary.statusCode = 503;
    summary.error = 'wallet_topup_failed';
    summary.stopped = 'error';
  }
  return summary;
}

const handleJob = (job, enabledFn, run) => async (event, deps = {}) => {
  const body = parseBody(event);
  const spoof = ignoredSpoof(event, body);
  const log = typeof deps.log === 'function' ? deps.log : (line) => console.log(line);
  const done = (result) => {
    const report = { ...result, spoofFieldsIgnored: spoof };
    try { log(JSON.stringify({ event: job.replace(/-/g, '_'), ...report })); } catch { /* the answer does not depend on the log */ }
    return report;
  };
  const dryRun = job === WALLET_TOPUP_DRY_RUN_JOB;
  const mode = enabledFn() ? walletTopupMode() : null;
  const refused = (statusCode, error, extra = {}) => done({ ...baseSummary(job, mode, dryRun), ok: false, statusCode, error, ...extra });
  if (!enabledFn()) return refused(403, `${job.replace(/-/g, '_')}_disabled`);
  if (!dryRun) {
    if (mode === 'ambiguous') return refused(409, 'ambiguous_execution_mode');
    if (!mode) return refused(403, 'wallet_topup_no_execution_mode');
  }
  const actorId = dryRunActorOf(event);
  if (!actorId) return refused(403, 'scheduled_actor_required');
  const tenantIds = dryRunTenantsOf(event);
  if (!tenantIds) return refused(403, 'scheduled_tenants_required');
  const createClient = deps.createClient || ((config) => new Client(config));
  const loadCredentials = deps.loadDatabaseCredentials || loadDatabaseCredentials;
  let client;
  try {
    client = deps.createClient
      ? createClient({})
      : createClient(buildWriteClientConfig(await loadCredentials(), { queryTimeoutMillis: 15000 }));
    if (client.connect) await client.connect();
    return done(await run({ client, actorId, tenantIds, mode, deps }));
  } catch (error) {
    return refused(503, `${job.replace(/-/g, '_')}_failed`, { message: sanitizePublicError(error) });
  } finally {
    if (client?.end) {
      try { await client.end(); } catch { /* ignore */ }
    }
  }
};

export const handleWalletTopupDryRunJob = handleJob(
  WALLET_TOPUP_DRY_RUN_JOB,
  walletTopupDryRunEnabled,
  ({ client, actorId, tenantIds, mode, deps }) => runWalletTopupDryRun({
    client, actorId, tenantIds, deps,
    // The balances last read in the environment the API runs in.
    environment: mode === WALLET_TOPUP_MODE_SANDBOX || (!mode && providerSandboxExecutionEnabled()) ? 'sandbox' : 'production',
  }),
);

export const handleWalletTopupJob = handleJob(
  WALLET_TOPUP_JOB,
  walletTopupEnabled,
  ({ client, actorId, tenantIds, mode, deps }) => runWalletTopup({
    client, actorId, tenantIds, mode, deps, fetchImpl: deps.fetchImpl || fetch,
  }),
);
