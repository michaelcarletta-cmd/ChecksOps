/**
 * Auto-payout dry run (practice mode): the scheduled job that only reports which checks the automatic stakeholder
 * payout would pay, and what it would send to each stakeholder.
 *
 * The real job will take its checks with public.aws_auto_payouts_claim (SQL 196,
 * aws/workflows/sql/196_check_auto_payouts.sql). That function WRITES: it stamps a row claimed (and sets its send key)
 * or marks it stale or over_allocated. So this job never calls it. It reads public.check_auto_payouts itself and applies
 * the claim's own decision, in the claim's own order, for the companies its schedule lists:
 *   - which rows the claim would look at: ARMED_SQL below, the claim's FOR loop query with the cleared-deposit test
 *     turned into a column, so a check whose deposit has not cleared yet is reported instead of silently left out;
 *   - what the claim would do with each: the answers of SQL 196's own reader, public.aws_check_auto_payout(uuid)
 *     (STABLE, EXECUTE granted to the API login), which computes check_payable, prior_payout, over_allocated and
 *     matches_snapshot with the same expressions the claim uses, on the same shares function
 *     (public.aws_check_auto_payout_shares, which only the owner may execute and this job therefore never calls). The
 *     share arithmetic is not written a second time anywhere in this file.
 * aws/tests/auto-payout-dry-run-pg.test.mjs runs this job and then the real claim on the same rows and requires the
 * same checks picked and the same outcome for every other one.
 *
 * What it can never do: it imports no payment code, opens no HTTP connection, and reads the database inside one
 * READ ONLY transaction that it always rolls back, so a write is refused by PostgreSQL itself. Every result says dryRun
 * true, claimed false, moneyMoved false. Whether a company's wallet holds enough, or a bank pull would be needed, is
 * not looked at here (wallet_check 'not_in_dry_run').
 *
 * Who it runs as: like the auto-deposit dry run (auto-deposit-dry-run.mjs), the one reviewed platform-owner
 * application user id written into its schedule definition, bound for identity only (request.financial_execution 0);
 * it refuses to read anything unless public.is_platform_owner() is true for that id.
 *
 * Which companies: only the ones its schedule definition lists (tenant_ids). An id that is no company is ignored and
 * counted. With no list it refuses to read at all.
 *
 * Off by default: AWS_AUTO_PAYOUT_DRY_RUN_ENABLED must be exactly "true". No schedule calls it yet.
 */
import pg from 'pg';

import { APP_USER_EMAIL_GUC, APP_USER_ID_GUC } from './cognito.mjs';
import { parseBody, ignoredSpoof } from './data.mjs';
import { buildWriteClientConfig, sanitizePublicError } from './db-health.mjs';
import { loadDatabaseCredentials } from './secrets.mjs';

const { Client } = pg;

export const AUTO_PAYOUT_DRY_RUN_JOB = 'auto-payout-dry-run';
/** Checks one run of the claim takes, unless the schedule asks for fewer: SQL 196's own default and bounds. */
export const AUTO_PAYOUT_DRY_RUN_DEFAULT_LIMIT = 50;
export const AUTO_PAYOUT_DRY_RUN_MAX_LIMIT = 200;
/** Armed rows read in one run (cleared or not); more than this is reported as stopped 'scan_limit'. */
export const AUTO_PAYOUT_DRY_RUN_SCAN_LIMIT = 500;
/** No new check is evaluated after this (the API Lambda's timeout is 29 seconds). */
export const AUTO_PAYOUT_DRY_RUN_DEADLINE_MS = 18000;
/** The most companies one schedule may list. */
export const AUTO_PAYOUT_DRY_RUN_MAX_TENANTS = 25;
/** One fee line per payout: the single "$0.75 Disbursement" the Disburse screen charges per stakeholder paid. */
export const DISBURSEMENT_FEE_LABEL = '$0.75 Disbursement';
export const DISBURSEMENT_FEE_CENTS = 75;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** Every result carries these, whatever happened. */
const NOTHING_MOVED = Object.freeze({
  dryRun: true,
  claimed: false,
  liveProviderCalled: false,
  transferPosted: false,
  moneyMoved: false,
  wallet_check: 'not_in_dry_run',
});

/**
 * EventBridge Scheduler invoking the Lambda directly for this job (IAM-authorized lambda:InvokeFunction, no shared
 * secret), the same shape auto-deposit-dry-run.mjs isAutoDepositDryRunInvocation accepts. An HTTP API request can never
 * look like this: API Gateway builds the event itself and a caller cannot add top-level fields.
 */
export const isAutoPayoutDryRunInvocation = (event) => {
  if (!event || typeof event !== 'object' || Array.isArray(event)) return false;
  if (event.checksops_scheduler !== 'eventbridge-scheduler' || event.job !== AUTO_PAYOUT_DRY_RUN_JOB) return false;
  if (event.version !== undefined || event.routeKey !== undefined || event.headers !== undefined) return false;
  if (event.httpMethod !== undefined || event.body !== undefined || event.isBase64Encoded !== undefined) return false;
  if (event.rawPath !== `/scheduled/${AUTO_PAYOUT_DRY_RUN_JOB}`) return false;
  const ctx = event.requestContext;
  if (ctx && (ctx.apiId !== undefined || ctx.requestId !== undefined || ctx.domainName !== undefined
    || ctx.accountId !== undefined || ctx.stage !== undefined)) return false;
  return true;
};

/** Exactly "true": no trimming and no other spelling turns the job on. */
export const autoPayoutDryRunEnabled = () => process.env.AWS_AUTO_PAYOUT_DRY_RUN_ENABLED === 'true';

/** The reviewed platform-owner application user id from the schedule definition; anything else is no actor. */
export const dryRunActorOf = (event = {}) => {
  const raw = event?.actor_application_user_id ?? null;
  return typeof raw === 'string' && UUID_RE.test(raw) ? raw : null;
};

/**
 * The companies the schedule definition opts in: a non-empty list of tenant ids, each a UUID, no more than
 * AUTO_PAYOUT_DRY_RUN_MAX_TENANTS. Anything else (missing, empty, too long, one bad entry) is no list at all, so a
 * malformed schedule reads nothing instead of reading everyone.
 */
export const dryRunTenantsOf = (event = {}) => {
  const raw = event?.tenant_ids;
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > AUTO_PAYOUT_DRY_RUN_MAX_TENANTS) return null;
  if (!raw.every((id) => typeof id === 'string' && UUID_RE.test(id))) return null;
  return [...new Set(raw.map((id) => id.toLowerCase()))];
};

/** SQL 196, aws_auto_payouts_claim line 589: LEAST(GREATEST(COALESCE(p_limit, 50), 1), 200). */
const clampLimit = (value) => {
  const n = Number.parseInt(value, 10);
  return Number.isFinite(n)
    ? Math.min(Math.max(n, 1), AUTO_PAYOUT_DRY_RUN_MAX_LIMIT)
    : AUTO_PAYOUT_DRY_RUN_DEFAULT_LIMIT;
};

/** The listed ids that are companies at all; the rest are ignored and counted. */
export const KNOWN_TENANTS_SQL = 'SELECT t.id::text AS id FROM public.tenants t WHERE t.id = ANY($1::uuid[])';

/**
 * The rows the claim's loop reads. Mirrors aws/workflows/sql/196_check_auto_payouts.sql, public.aws_auto_payouts_claim,
 * lines 600-612 (the FOR r IN SELECT):
 *   600-601  FROM public.check_auto_payouts a
 *   602      JOIN public.check_intake_items c ON c.id = a.check_id AND c.tenant_id = a.tenant_id
 *   603-605  WHERE a.enabled AND a.status = 'armed' AND a.tenant_id = ANY (p_tenant_ids)
 *   606-611  AND EXISTS (SELECT 1 FROM public.checkalt_deposits d WHERE d.check_intake_item_id = a.check_id
 *                        AND d.tenant_id = c.tenant_id AND lower(d.status) = 'cleared')
 *   612      ORDER BY a.enabled_at, a.check_id
 * Two things differ, on purpose, and neither changes which rows the claim would take: the join is a LEFT JOIN and the
 * EXISTS is a column, so a row the claim's WHERE leaves out is still listed here with the reason (check_in_company
 * false, deposit_cleared false) instead of being invisible; and there is no FOR UPDATE and no claim LIMIT (the limit
 * is applied in classifyArmedRows, to the cleared rows only, as the claim's LIMIT applies to them).
 */
export const ARMED_SQL = `SELECT a.check_id::text AS check_id, a.tenant_id::text AS tenant_id, a.snapshot,
       (c.id IS NOT NULL) AS check_in_company,
       EXISTS (
         SELECT 1 FROM public.checkalt_deposits d
          WHERE d.check_intake_item_id = a.check_id
            AND d.tenant_id = c.tenant_id
            AND lower(d.status) = 'cleared'
       ) AS deposit_cleared
  FROM public.check_auto_payouts a
  LEFT JOIN public.check_intake_items c ON c.id = a.check_id AND c.tenant_id = a.tenant_id
 WHERE a.enabled
   AND a.status = 'armed'
   AND a.tenant_id = ANY ($1::uuid[])
 ORDER BY a.enabled_at, a.check_id
 LIMIT $2`;

/** SQL 196's own reader (2c), the same statement the check-auto-payout route reads with (check-auto-payout.mjs). */
export const READER_SQL = 'SELECT public.aws_check_auto_payout($1::uuid) AS payout';

/**
 * What the claim would do with one row it took, from the reader's answer. Mirrors the IF chain of
 * public.aws_auto_payouts_claim, SQL 196 lines 620-677, in the same order; each reader field is the same expression:
 *   620  v_stage IS DISTINCT FROM 'deposited' OR v_status IS NOT DISTINCT FROM 'returned'   = NOT check_payable (565)
 *        -> 'stale', last_error 'check_not_payable'
 *   630  EXISTS payment_transfers not failed / canceled / cancelled                         = prior_payout (566-569)
 *        -> 'stale', last_error 'prior_payout'
 *   643  total_cents > COALESCE(check_amount_cents, 0) of the shares now                    = over_allocated (564)
 *        -> 'over_allocated', last_error 'shares_exceed_check_amount'
 *   652  v_live IS DISTINCT FROM r.snapshot                                                 = NOT matches_snapshot (563)
 *        -> 'stale', last_error 'shares_changed_since_enabled'
 *   662  otherwise -> 'claimed', returned to the job
 * A reader answer that is not exactly true or false for a field is never read as "pay".
 */
export function claimOutcomeOf(reader) {
  if (!reader || typeof reader !== 'object') return { wouldPay: false, wouldBecome: null, reason: 'reader_unavailable' };
  if (reader.check_payable !== true) return { wouldPay: false, wouldBecome: 'stale', reason: 'check_not_payable' };
  if (reader.prior_payout !== false) return { wouldPay: false, wouldBecome: 'stale', reason: 'prior_payout' };
  if (reader.over_allocated !== false) return { wouldPay: false, wouldBecome: 'over_allocated', reason: 'shares_exceed_check_amount' };
  if (reader.matches_snapshot !== true) return { wouldPay: false, wouldBecome: 'stale', reason: 'shares_changed_since_enabled' };
  return { wouldPay: true, wouldBecome: 'claimed', reason: 'would_pay' };
}

/**
 * Which armed rows one run of the claim would take: the cleared ones of a check still in its company, in the order
 * read, up to the claim's limit. The others are skipped here with the reason the claim's WHERE leaves them out.
 */
export function classifyArmedRows(rows, limit) {
  const taken = [];
  const skipped = [];
  for (const row of rows) {
    if (row.check_in_company !== true) skipped.push({ row, reason: 'check_not_in_company' });
    else if (row.deposit_cleared !== true) skipped.push({ row, reason: 'deposit_not_cleared' });
    else if (taken.length >= limit) skipped.push({ row, reason: 'beyond_run_limit' });
    else taken.push(row);
  }
  return { taken, skipped };
}

const cents = (value) => {
  const n = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value;
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
};

/**
 * What would be sent for one check, from the snapshot recorded at the turn-on (what the claim hands the real job): ids
 * and cents only. A stakeholder whose share is 0 gets nothing and no fee line.
 */
export function payoutPlanOf(snapshot) {
  const list = Array.isArray(snapshot?.stakeholders) ? snapshot.stakeholders : [];
  const stakeholders = list.map((s) => ({
    check_stakeholder_id: s?.check_stakeholder_id ?? null,
    stakeholder_account_id: s?.stakeholder_account_id ?? null,
    partner_tenant_id: s?.partner_tenant_id ?? null,
    cents: cents(s?.cents),
  })).filter((s) => s.cents !== null && s.cents > 0);
  return {
    check_amount_cents: cents(snapshot?.check_amount_cents),
    total_cents: cents(snapshot?.total_cents),
    stakeholders,
    payouts: stakeholders.length,
    disbursement_fee_label: DISBURSEMENT_FEE_LABEL,
    disbursement_fee_count: stakeholders.length,
    disbursement_fee_cents: stakeholders.length * DISBURSEMENT_FEE_CENTS,
  };
}

const emptyTenant = (tenantId) => ({
  tenant_id: tenantId, armed: 0, evaluated: 0, wouldPay: 0, skipped: 0, wouldPayTotalCents: 0, disbursementFeeCount: 0,
  wouldPayChecks: [], skippedChecks: [],
});

export async function runAutoPayoutDryRun({
  client, actorId = null, tenantIds = null, limit = AUTO_PAYOUT_DRY_RUN_DEFAULT_LIMIT, deps = {},
  deadlineMs = AUTO_PAYOUT_DRY_RUN_DEADLINE_MS,
} = {}) {
  const now = typeof deps.now === 'function' ? deps.now : Date.now;
  const started = now();
  const summary = {
    ok: true,
    statusCode: 200,
    job: AUTO_PAYOUT_DRY_RUN_JOB,
    ...NOTHING_MOVED,
    shares_recheck: 'sql196_reader',
    armed: 0,
    evaluated: 0,
    wouldPay: 0,
    skipped: 0,
    stopped: null,
    tenantsListed: Array.isArray(tenantIds) ? tenantIds.length : 0,
    unknownTenants: 0,
    tenants: [],
  };
  if (!actorId) {
    return { ...summary, ok: false, statusCode: 403, error: 'scheduled_actor_required' };
  }
  if (!Array.isArray(tenantIds) || tenantIds.length === 0) {
    return { ...summary, ok: false, statusCode: 403, error: 'scheduled_tenants_required' };
  }
  // PostgreSQL refuses every write in this transaction; it is rolled back whatever happens.
  await client.query('BEGIN');
  try {
    await client.query('SET TRANSACTION READ ONLY');
    // Identity only: who is reading, and no financial execution.
    await client.query('SELECT set_config($1, $2, true)', [APP_USER_ID_GUC, actorId]);
    await client.query('SELECT set_config($1, $2, true)', [APP_USER_EMAIL_GUC, '']);
    await client.query('SELECT set_config($1, $2, true)', ['request.financial_execution', '0']);
    await client.query('SELECT set_config($1, $2, true)', ['request.aws_financial_permissions_activated', '0']);
    const owner = (await client.query('SELECT public.is_platform_owner() AS ok')).rows[0]?.ok === true;
    if (!owner) {
      return { ...summary, ok: false, statusCode: 403, error: 'scheduled_actor_not_platform_owner' };
    }
    const found = new Set((await client.query(KNOWN_TENANTS_SQL, [tenantIds])).rows.map((r) => String(r.id).toLowerCase()));
    const known = tenantIds.filter((id) => found.has(id));
    summary.unknownTenants = tenantIds.length - known.length;
    const byTenant = new Map(known.map((id) => [id, emptyTenant(id)]));
    summary.tenants = [...byTenant.values()];
    if (known.length === 0) return summary;

    const read = (await client.query(ARMED_SQL, [known, AUTO_PAYOUT_DRY_RUN_SCAN_LIMIT + 1])).rows;
    if (read.length > AUTO_PAYOUT_DRY_RUN_SCAN_LIMIT) summary.stopped = 'scan_limit';
    // Belt and braces: a row of a company the schedule did not list is never evaluated.
    const rows = read.slice(0, AUTO_PAYOUT_DRY_RUN_SCAN_LIMIT).filter((row) => byTenant.has(String(row.tenant_id).toLowerCase()));
    const { taken, skipped } = classifyArmedRows(rows, clampLimit(limit));
    const skip = (row, reason, extra = {}) => {
      const tenant = byTenant.get(String(row.tenant_id).toLowerCase());
      tenant.skipped += 1;
      summary.skipped += 1;
      tenant.skippedChecks.push({ check_id: row.check_id, reason, ...extra });
    };
    for (const row of rows) {
      byTenant.get(String(row.tenant_id).toLowerCase()).armed += 1;
      summary.armed += 1;
    }
    for (const { row, reason } of skipped) skip(row, reason);
    for (const row of taken) {
      if (now() - started > deadlineMs) {
        summary.stopped = 'deadline';
        skip(row, 'not_evaluated_deadline');
        continue;
      }
      const tenant = byTenant.get(String(row.tenant_id).toLowerCase());
      const reader = (await client.query(READER_SQL, [row.check_id])).rows[0]?.payout;
      const outcome = claimOutcomeOf(reader);
      tenant.evaluated += 1;
      summary.evaluated += 1;
      if (!outcome.wouldPay) {
        skip(row, outcome.reason, { wouldBecome: outcome.wouldBecome });
        continue;
      }
      // The snapshot recorded at the turn-on: what the claim returns to the real job, and equal to the shares now.
      const plan = payoutPlanOf(reader.snapshot ?? row.snapshot);
      tenant.wouldPay += 1;
      summary.wouldPay += 1;
      tenant.wouldPayTotalCents += plan.total_cents ?? 0;
      tenant.disbursementFeeCount += plan.disbursement_fee_count;
      tenant.wouldPayChecks.push({ check_id: row.check_id, ...plan });
    }
    return summary;
  } finally {
    try { await client.query('ROLLBACK'); } catch { /* ignore */ }
  }
}

export async function handleAutoPayoutDryRunJob(event, deps = {}) {
  const body = parseBody(event);
  const spoof = ignoredSpoof(event, body);
  // The scheduler discards the answer, so the report is also written as one JSON line: ids, cents and reason codes only.
  const log = typeof deps.log === 'function' ? deps.log : (line) => console.log(line);
  const done = (result) => {
    const report = { ...result, spoofFieldsIgnored: spoof };
    try { log(JSON.stringify({ event: 'auto_payout_dry_run', ...report })); } catch { /* the answer does not depend on the log */ }
    return report;
  };
  const refused = (statusCode, error, extra = {}) => done({
    ok: false, statusCode, error, job: AUTO_PAYOUT_DRY_RUN_JOB, ...NOTHING_MOVED,
    armed: 0, evaluated: 0, wouldPay: 0, skipped: 0, tenantsListed: 0, unknownTenants: 0, tenants: [], ...extra,
  });
  if (!autoPayoutDryRunEnabled()) return refused(403, 'auto_payout_dry_run_disabled');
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
    return done(await runAutoPayoutDryRun({ client, actorId, tenantIds, limit: event?.limit, deps }));
  } catch (error) {
    return refused(503, 'auto_payout_dry_run_failed', { message: sanitizePublicError(error) });
  } finally {
    if (client?.end) {
      try { await client.end(); } catch { /* ignore */ }
    }
  }
}
