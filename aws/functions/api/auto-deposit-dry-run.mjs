/**
 * Auto-deposit dry run: the scheduled job that only reports which checks an automatic deposit would submit.
 *
 * Owner 2026-12-15: "Yes build dry-run auto-deposit job next". The goal is a deposit with no person in the loop once every
 * payee has signed; this job is the first step and moves nothing. For each check waiting at approved_for_deposit /
 * ready_for_deposit it runs the same eligibility the real submit runs (every endorsement signed, the official front and
 * rear images present, the rear image stamped for exactly these signatures, no deposit already on the check) and
 * returns the list of what it would submit and why it would skip the rest.
 *
 * What it can never do: it does not import the Check Alt submit, opens no HTTP connection, and reads the database inside
 * one READ ONLY transaction that it always rolls back, so a write is refused by PostgreSQL itself. Every result says
 * dryRun true, submitPosted false, moneyMoved false.
 *
 * Who it runs as: a scheduled job has no signed-in user, and every read here is under row security. Like the Check Alt
 * status job (providers/production/checkalt-status-reconcile.mjs) it runs as the one reviewed platform-owner
 * application user id written into its schedule definition, bound for identity only (request.financial_execution 0),
 * and refuses to read anything unless public.is_platform_owner() is true for that id.
 *
 * Which companies: only the ones its schedule definition lists (tenant_ids). Owner 2026-12-15: "Temporarily until it
 * works I want those two companies to get the automation" (Freedom Adjustment and Property Pros Consulting). The job
 * looks at no check of any other company, and with no list it refuses to read at all.
 *
 * Off by default: AWS_AUTO_DEPOSIT_DRY_RUN_ENABLED must be exactly "true". No schedule calls it yet.
 */
import pg from 'pg';

import { parseBody, ignoredSpoof } from './data.mjs';
import { buildWriteClientConfig, sanitizePublicError } from './db-health.mjs';
import { loadDatabaseCredentials } from './secrets.mjs';
import {
  CHECK_ELIGIBILITY_SELECT,
  evaluateProductionDepositEligibility,
  loadCheckEndorsements,
  loadCheckPayees,
} from './providers/production/checkalt-eligibility.mjs';
import {
  bindCheckAltStatusReadGucs,
  loadDepositsForCheck,
  pickBlockingDeposit,
} from './providers/production/checkalt-idempotency.mjs';

const { Client } = pg;

export const AUTO_DEPOSIT_DRY_RUN_JOB = 'auto-deposit-dry-run';
/** Checks looked at in one run, unless the schedule asks for fewer. */
export const AUTO_DEPOSIT_DRY_RUN_DEFAULT_LIMIT = 50;
export const AUTO_DEPOSIT_DRY_RUN_MAX_LIMIT = 200;
/** No new check is evaluated after this (the API Lambda's timeout is 29 seconds). */
export const AUTO_DEPOSIT_DRY_RUN_DEADLINE_MS = 18000;
/** The most companies one schedule may list. */
export const AUTO_DEPOSIT_DRY_RUN_MAX_TENANTS = 25;
/** The states the endorsement auto-advance leaves a fully signed check in (check-endorsement.mjs applyAutoAdvanceIfEligible). */
export const AUTO_DEPOSIT_READY_STATUS = 'approved_for_deposit';
export const AUTO_DEPOSIT_READY_STAGE = 'ready_for_deposit';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** Every result carries these, whatever happened. */
const NOTHING_MOVED = Object.freeze({
  dryRun: true,
  liveProviderCalled: false,
  submitPosted: false,
  approvePosted: false,
  moneyMoved: false,
});

/**
 * EventBridge Scheduler invoking the Lambda directly for this job (IAM-authorized lambda:InvokeFunction, no shared
 * secret), the same shape endorsement-reminder-sender.mjs isEndorsementReminderInvocation accepts. An HTTP API request
 * can never look like this: API Gateway builds the event itself and a caller cannot add top-level fields.
 */
export const isAutoDepositDryRunInvocation = (event) => {
  if (!event || typeof event !== 'object' || Array.isArray(event)) return false;
  if (event.checksops_scheduler !== 'eventbridge-scheduler' || event.job !== AUTO_DEPOSIT_DRY_RUN_JOB) return false;
  if (event.version !== undefined || event.routeKey !== undefined || event.headers !== undefined) return false;
  if (event.httpMethod !== undefined || event.body !== undefined || event.isBase64Encoded !== undefined) return false;
  if (event.rawPath !== `/scheduled/${AUTO_DEPOSIT_DRY_RUN_JOB}`) return false;
  const ctx = event.requestContext;
  if (ctx && (ctx.apiId !== undefined || ctx.requestId !== undefined || ctx.domainName !== undefined
    || ctx.accountId !== undefined || ctx.stage !== undefined)) return false;
  return true;
};

export const autoDepositDryRunEnabled = () => (
  String(process.env.AWS_AUTO_DEPOSIT_DRY_RUN_ENABLED || '').trim().toLowerCase() === 'true'
);

/** The reviewed platform-owner application user id from the schedule definition; anything else is no actor. */
export const dryRunActorOf = (event = {}) => {
  const raw = event?.actor_application_user_id ?? null;
  return typeof raw === 'string' && UUID_RE.test(raw) ? raw : null;
};

/**
 * The companies the schedule definition opts in: a non-empty list of tenant ids, each a UUID, no more than
 * AUTO_DEPOSIT_DRY_RUN_MAX_TENANTS. Anything else (missing, empty, too long, one bad entry) is no list at all, so a
 * malformed schedule reads nothing instead of reading everyone.
 */
export const dryRunTenantsOf = (event = {}) => {
  const raw = event?.tenant_ids;
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > AUTO_DEPOSIT_DRY_RUN_MAX_TENANTS) return null;
  if (!raw.every((id) => typeof id === 'string' && UUID_RE.test(id))) return null;
  return [...new Set(raw.map((id) => id.toLowerCase()))];
};

const clampLimit = (value) => {
  const n = Number.parseInt(value, 10);
  return Number.isFinite(n)
    ? Math.min(Math.max(n, 1), AUTO_DEPOSIT_DRY_RUN_MAX_LIMIT)
    : AUTO_DEPOSIT_DRY_RUN_DEFAULT_LIMIT;
};

/** Oldest first, so a check that keeps being skipped stays at the top of the report. */
export const CANDIDATES_SQL = `SELECT ${CHECK_ELIGIBILITY_SELECT}
       FROM public.check_intake_items
      WHERE (status = $1 OR check_stage = $2)
        AND deposited_at IS NULL
        AND tenant_id = ANY($4::uuid[])
      ORDER BY created_at ASC NULLS LAST, id ASC
      LIMIT $3`;

/**
 * One check's verdict: ids and a reason code only (no amount, name, account or image path leaves the job).
 */
export async function evaluateDryRunCheck(client, check) {
  const base = { check_id: check.id, tenant_id: check.tenant_id };
  const [payees, endorsements, deposits] = [
    await loadCheckPayees(client, check.id, check.tenant_id),
    await loadCheckEndorsements(client, check.id, check.tenant_id),
    await loadDepositsForCheck(client, { tenantId: check.tenant_id, checkId: check.id }),
  ];
  if (pickBlockingDeposit(deposits)) {
    return { ...base, wouldSubmit: false, reason: 'deposit_already_exists' };
  }
  const eligibility = evaluateProductionDepositEligibility({ check, payees, endorsements });
  if (!eligibility.ok) {
    return {
      ...base,
      wouldSubmit: false,
      reason: String(eligibility.error || 'not_eligible'),
      ...(eligibility.reason ? { detail: String(eligibility.reason) } : {}),
    };
  }
  return { ...base, wouldSubmit: true, reason: 'eligible' };
}

export async function runAutoDepositDryRun({
  client, actorId = null, tenantIds = null, limit = AUTO_DEPOSIT_DRY_RUN_DEFAULT_LIMIT, deps = {},
  deadlineMs = AUTO_DEPOSIT_DRY_RUN_DEADLINE_MS,
} = {}) {
  const now = typeof deps.now === 'function' ? deps.now : Date.now;
  const started = now();
  const summary = {
    ok: true,
    statusCode: 200,
    job: AUTO_DEPOSIT_DRY_RUN_JOB,
    ...NOTHING_MOVED,
    evaluated: 0,
    wouldSubmit: 0,
    skipped: 0,
    stopped: null,
    tenants: Array.isArray(tenantIds) ? tenantIds.length : 0,
    checks: [],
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
    await bindCheckAltStatusReadGucs(client, { application_user_id: actorId, email: '' }, {});
    const owner = (await client.query('SELECT public.is_platform_owner() AS ok')).rows[0]?.ok === true;
    if (!owner) {
      return { ...summary, ok: false, statusCode: 403, error: 'scheduled_actor_not_platform_owner' };
    }
    const candidates = (await client.query(CANDIDATES_SQL, [
      AUTO_DEPOSIT_READY_STATUS, AUTO_DEPOSIT_READY_STAGE, clampLimit(limit), tenantIds,
    ])).rows;
    for (const check of candidates) {
      // Belt and braces: a row of a company the schedule did not list is never evaluated.
      if (!tenantIds.includes(String(check.tenant_id).toLowerCase())) continue;
      if (now() - started > deadlineMs) {
        summary.stopped = 'deadline';
        break;
      }
      const verdict = await evaluateDryRunCheck(client, check);
      summary.evaluated += 1;
      if (verdict.wouldSubmit) summary.wouldSubmit += 1;
      else summary.skipped += 1;
      summary.checks.push(verdict);
    }
    return summary;
  } finally {
    try { await client.query('ROLLBACK'); } catch { /* ignore */ }
  }
}

export async function handleAutoDepositDryRunJob(event, deps = {}) {
  const body = parseBody(event);
  const spoof = ignoredSpoof(event, body);
  const refused = (statusCode, error, extra = {}) => ({
    ok: false, statusCode, error, job: AUTO_DEPOSIT_DRY_RUN_JOB, ...NOTHING_MOVED,
    evaluated: 0, wouldSubmit: 0, skipped: 0, tenants: 0, checks: [], spoofFieldsIgnored: spoof, ...extra,
  });
  if (!autoDepositDryRunEnabled()) return refused(403, 'auto_deposit_dry_run_disabled');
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
    const result = await runAutoDepositDryRun({ client, actorId, tenantIds, limit: event?.limit, deps });
    return { ...result, spoofFieldsIgnored: spoof };
  } catch (error) {
    return refused(503, 'auto_deposit_dry_run_failed', { message: sanitizePublicError(error) });
  } finally {
    if (client?.end) {
      try { await client.end(); } catch { /* ignore */ }
    }
  }
}
