/**
 * Auto-deposit: the scheduled job that submits a check deposit with no person in the loop.
 *
 * Owner 2026-12-15: "Yes start building". The goal is a deposit once every payee has signed, for the companies that
 * opted in ("Any user from those companies can use this automation."), with no dollar limit per check and a kill
 * switch. When stakeholder shares add up to more than the check: "Warn, still allow", so this job does not look at
 * shares. The practice job (auto-deposit-dry-run.mjs) reports what would be submitted; this one submits.
 *
 * What lets it deposit one check, all of them:
 * - the job itself is on: AWS_AUTO_DEPOSIT_ENABLED is exactly "true" (off by default; no schedule calls it yet);
 * - the company is listed in the schedule definition (tenant_ids), its opt-in is on (SQL 195,
 *   public.aws_tenant_auto_deposit_optin) and its deposits are enabled (SQL 98). That opt-in is the
 *   permission (owner 2026-12-22, replacing 2026-12-15's code per check): a member turned it on with their own
 *   authenticator check, and nothing is asked per check;
 * - the check is waiting for this kind of deposit: status approved_for_deposit and stage ready_for_deposit, not
 *   recommended for a branch deposit, and not already in the manual deposit pipeline (deposit_items). A branch deposit
 *   check shares the ready stage, and a person may be carrying it to the bank;
 * - everything the Deposit button's submit requires: the member who turned the opt-in on still belongs to the company,
 *   the ownership chain, every endorsement signed, the official images present and stamped for these signatures, no
 *   earlier deposit. The bank-ready front is the one image a person's Deposit press makes in the browser; the
 *   production submit builds it for the job when it is missing (checkalt-images.mjs loadOrBuildFront).
 *
 * Two phases, one database connection:
 * A. Selection, read only, exactly as the practice job: one READ ONLY transaction bound to the reviewed platform-owner
 *    id from the schedule definition, refused unless public.is_platform_owner(), always rolled back.
 * B. Submit, oldest check first, each in its own transaction that acts as the member who turned the
 *    company's opt-in on (row security lets only a company member write a deposit). It calls the same submit code the
 *    Deposit button calls, through an argument only a job can pass: the production submit
 *    (handleProductionCheckAltSubmit with `automation`) when production Check Alt execution is allowed, the sandbox submit
 *    (runSandboxCheckAltSubmitForAutoDeposit) when only sandbox execution is on. Both on, or neither: nothing runs.
 *
 * Never twice: a check that already has a deposit attempt is skipped (production: checkalt_deposits, the submit's own
 * idempotency; sandbox: the aws_provider_sandbox_operations row keyed checkalt-submit-<check id>, which is committed
 * before the provider call).
 *
 * Limits: at most one submit that reached the provider per run, no new submit after 8 seconds, and the submit's own
 * approval step is given what is left of the run's time budget (the API Lambda's timeout is 29 seconds).
 *
 * What leaves the job: ids and reason codes only. No amount, name, account number or image path.
 */
import pg from 'pg';

import { APP_USER_EMAIL_GUC, APP_USER_ID_GUC } from './cognito.mjs';
import { parseBody, ignoredSpoof } from './data.mjs';
import { buildWriteClientConfig, sanitizePublicError } from './db-health.mjs';
import { executionAllowed } from './provider-flags.mjs';
import { providerSandboxExecutionEnabled } from './sandbox-flags.mjs';
import { loadDatabaseCredentials } from './secrets.mjs';
import { checkTenantDepositsEnabled } from './tenant-deposits-gate.mjs';
import {
  AUTO_DEPOSIT_DRY_RUN_DEFAULT_LIMIT,
  AUTO_DEPOSIT_DRY_RUN_MAX_LIMIT,
  AUTO_DEPOSIT_READY_STAGE,
  AUTO_DEPOSIT_READY_STATUS,
  CANDIDATES_SQL,
  dryRunActorOf,
  dryRunTenantsOf,
  evaluateDryRunCheck,
} from './auto-deposit-dry-run.mjs';
import {
  AUTO_DEPOSIT_AUTOMATION_KIND,
  AUTO_DEPOSIT_OPTIN_SQL,
  ERROR_AUTO_DEPOSIT_NOT_OPTED_IN,
  ERROR_AUTO_DEPOSIT_OPTIN_NOT_AUTHORIZED,
  loadAutoDepositOptinAuthority,
} from './providers/production/checkalt-authz.mjs';
import { CHECK_ELIGIBILITY_SELECT } from './providers/production/checkalt-eligibility.mjs';
import {
  productionCheckAltAmbiguousMode,
  productionCheckAltExecutionAllowed,
} from './providers/production/checkalt-holds.mjs';
import {
  bindCheckAltProductionGucs,
  bindCheckAltStatusReadGucs,
} from './providers/production/checkalt-idempotency.mjs';

const { Client } = pg;

export const AUTO_DEPOSIT_JOB = 'auto-deposit';
/** No new submit is started after this (the API Lambda's timeout is 29 seconds). */
export const AUTO_DEPOSIT_START_CUTOFF_MS = 8000;
/** Submits that reached the provider, per run. */
export const AUTO_DEPOSIT_MAX_PROVIDER_SUBMITS = 1;
/** The run's whole time budget; a submit's approval step gets what is left of it. */
export const AUTO_DEPOSIT_RUN_BUDGET_MS = 24000;
export const AUTO_DEPOSIT_MODE_PRODUCTION = 'production';
export const AUTO_DEPOSIT_MODE_SANDBOX = 'sandbox';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const CODE_RE = /^[a-z0-9_]{1,60}$/;
/** The submit's own refusals of a user who is not (any longer) a member of the check's company. */
const NOT_MEMBER_ERRORS = new Set(['tenant_membership_required', 'cross_tenant_denied', 'financial_unauthorized']);

/**
 * EventBridge Scheduler invoking the Lambda directly for this job (IAM-authorized lambda:InvokeFunction, no shared
 * secret): the same shape auto-deposit-dry-run.mjs isAutoDepositDryRunInvocation accepts, for this job's name. An HTTP
 * API request can never look like this: API Gateway builds the event itself and a caller cannot add top-level fields.
 */
export const isAutoDepositInvocation = (event) => {
  if (!event || typeof event !== 'object' || Array.isArray(event)) return false;
  if (event.checksops_scheduler !== 'eventbridge-scheduler' || event.job !== AUTO_DEPOSIT_JOB) return false;
  if (event.version !== undefined || event.routeKey !== undefined || event.headers !== undefined) return false;
  if (event.httpMethod !== undefined || event.body !== undefined || event.isBase64Encoded !== undefined) return false;
  if (event.rawPath !== `/scheduled/${AUTO_DEPOSIT_JOB}`) return false;
  const ctx = event.requestContext;
  if (ctx && (ctx.apiId !== undefined || ctx.requestId !== undefined || ctx.domainName !== undefined
    || ctx.accountId !== undefined || ctx.stage !== undefined)) return false;
  return true;
};

/** The kill switch for the whole job: anything but exactly "true" is off. */
export const autoDepositEnabled = () => (
  String(process.env.AWS_AUTO_DEPOSIT_ENABLED || '').trim().toLowerCase() === 'true'
);

/**
 * The path the Deposit button would take on this function (providers.mjs handleFunctionInvoke): the production submit
 * when production Check Alt execution is allowed, the sandbox submit when sandbox execution is on and production
 * provider execution is not. 'ambiguous' (both) and null (neither) submit nothing.
 */
export const autoDepositMode = () => {
  if (productionCheckAltAmbiguousMode()) return 'ambiguous';
  if (productionCheckAltExecutionAllowed()) return AUTO_DEPOSIT_MODE_PRODUCTION;
  if (providerSandboxExecutionEnabled() && !executionAllowed('checkalt')) return AUTO_DEPOSIT_MODE_SANDBOX;
  return null;
};

const clampLimit = (value) => {
  const n = Number.parseInt(value, 10);
  return Number.isFinite(n)
    ? Math.min(Math.max(n, 1), AUTO_DEPOSIT_DRY_RUN_MAX_LIMIT)
    : AUTO_DEPOSIT_DRY_RUN_DEFAULT_LIMIT;
};

/** A reason code that is safe to return: the code itself, or the text reduced to one. */
export const reasonCodeOf = (value, fallback = 'not_submitted') => {
  const text = String(value ?? '').trim().toLowerCase();
  if (!text) return fallback;
  if (CODE_RE.test(text)) return text;
  return text.replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 60) || fallback;
};

const baseSummary = (mode = null) => ({
  ok: true,
  statusCode: 200,
  job: AUTO_DEPOSIT_JOB,
  mode,
  dryRun: false,
  liveProviderCalled: false,
  submitPosted: false,
  approvePosted: false,
  evaluated: 0,
  submitted: 0,
  skipped: 0,
  stopped: null,
  tenants: [],
  checks: [],
});

const loadSandboxSubmit = async () => (await import('./providers/parity/checkalt-functions.mjs'));

/** The check's own state, and whether a person has started a deposit of it another way. */
export const AUTO_DEPOSIT_WAITING_SQL = `SELECT c.status, c.check_stage::text AS check_stage, c.deposit_recommendation,
            EXISTS (SELECT 1 FROM public.deposit_items di WHERE di.check_id = c.id) AS manual_deposit
       FROM public.check_intake_items c
      WHERE c.id = $1::uuid`;

/** Why the job must leave this check to a person, or null when it is waiting for an automatic deposit. */
export async function notForAutoDeposit(client, checkId) {
  const row = (await client.query(AUTO_DEPOSIT_WAITING_SQL, [checkId])).rows[0];
  if (!row) return 'check_not_visible';
  if (row.status === 'branch_deposit_required' || row.deposit_recommendation === 'branch_deposit_recommended') return 'branch_deposit';
  if (row.status !== AUTO_DEPOSIT_READY_STATUS || row.check_stage !== AUTO_DEPOSIT_READY_STAGE) return 'check_not_ready';
  if (row.manual_deposit !== false) return 'manual_deposit_started';
  return null;
}

/**
 * Phase A. Read only, as the reviewed platform owner: which of the listed companies are in (opted in, deposits on),
 * and for each of their waiting checks whether it is eligible, not already deposited, and not left to a person
 * (notForAutoDeposit). Returns { refusal } or { tenants, verdicts, eligible, stopped }.
 */
export async function selectAutoDepositCandidates({
  client, actorId, tenantIds, limit = AUTO_DEPOSIT_DRY_RUN_DEFAULT_LIMIT, mode, deps = {},
  started = null, cutoffMs = AUTO_DEPOSIT_START_CUTOFF_MS,
} = {}) {
  const now = typeof deps.now === 'function' ? deps.now : Date.now;
  const startedAt = started ?? now();
  // PostgreSQL refuses every write in this transaction; it is rolled back whatever happens.
  await client.query('BEGIN');
  try {
    await client.query('SET TRANSACTION READ ONLY');
    await bindCheckAltStatusReadGucs(client, { application_user_id: actorId, email: '' }, {});
    const owner = (await client.query('SELECT public.is_platform_owner() AS ok')).rows[0]?.ok === true;
    if (!owner) return { refusal: { statusCode: 403, error: 'scheduled_actor_not_platform_owner' } };
    const sandbox = mode === AUTO_DEPOSIT_MODE_SANDBOX
      ? await (deps.loadSandboxSubmit || loadSandboxSubmit)()
      : null;
    if (sandbox) await client.query('SELECT set_config($1, $2, true)', ['request.provider_sandbox', '1']);

    const tenants = [];
    const authorizers = new Map();
    for (const tenantId of tenantIds) {
      const optedIn = (await client.query(AUTO_DEPOSIT_OPTIN_SQL, [tenantId])).rows[0]?.enabled === true;
      if (!optedIn) {
        tenants.push({ tenant_id: tenantId, included: false, reason: ERROR_AUTO_DEPOSIT_NOT_OPTED_IN });
        continue;
      }
      const deposits = await checkTenantDepositsEnabled(client, tenantId);
      if (!deposits.ok || deposits.tenantResolved !== true) {
        tenants.push({
          tenant_id: tenantId, included: false, reason: reasonCodeOf(deposits.error, 'deposits_status_unavailable'),
        });
        continue;
      }
      const authority = await loadAutoDepositOptinAuthority(client, tenantId);
      if (!authority || !UUID_RE.test(String(authority.user_id || ''))) {
        tenants.push({ tenant_id: tenantId, included: false, reason: ERROR_AUTO_DEPOSIT_OPTIN_NOT_AUTHORIZED });
        continue;
      }
      authorizers.set(tenantId, String(authority.user_id));
      tenants.push({ tenant_id: tenantId, included: true, reason: 'opted_in' });
    }
    const included = tenants.filter((t) => t.included).map((t) => t.tenant_id);
    const verdicts = [];
    const eligible = [];
    let stopped = null;
    if (included.length === 0) return { tenants, verdicts, eligible, stopped };

    const candidates = (await client.query(CANDIDATES_SQL, [
      AUTO_DEPOSIT_READY_STATUS, AUTO_DEPOSIT_READY_STAGE, clampLimit(limit), included,
    ])).rows;
    for (const check of candidates) {
      // Belt and braces: a row of a company that is not in is never evaluated.
      if (!included.includes(String(check.tenant_id).toLowerCase())) continue;
      if (now() - startedAt > cutoffMs) {
        stopped = 'start_cutoff';
        break;
      }
      const base = { check_id: check.id, tenant_id: check.tenant_id, submitted: false };
      const verdict = await evaluateDryRunCheck(client, check);
      if (!verdict.wouldSubmit) {
        verdicts.push({ ...base, reason: reasonCodeOf(verdict.reason, 'not_eligible') });
        continue;
      }
      if (sandbox && await sandbox.loadSandboxCheckAltSubmit(client, { tenantId: check.tenant_id, checkId: check.id })) {
        verdicts.push({ ...base, reason: 'deposit_already_exists' });
        continue;
      }
      const leave = await notForAutoDeposit(client, check.id);
      if (leave) {
        verdicts.push({ ...base, reason: leave });
        continue;
      }
      const entry = { ...base, reason: 'eligible' };
      verdicts.push(entry);
      eligible.push({ entry, checkId: check.id, tenantId: check.tenant_id, userId: authorizers.get(String(check.tenant_id).toLowerCase()) });
    }
    return { tenants, verdicts, eligible, stopped };
  } finally {
    try { await client.query('ROLLBACK'); } catch { /* ignore */ }
  }
}

const bindSandboxActor = async (client, mapping) => {
  await client.query('SELECT set_config($1, $2, true)', [APP_USER_ID_GUC, mapping.application_user_id]);
  await client.query('SELECT set_config($1, $2, true)', [APP_USER_EMAIL_GUC, mapping.email || '']);
  await client.query('SELECT set_config($1, $2, true)', ['request.provider_sandbox', '1']);
};

/**
 * Phase B for one check: its own transaction, acting as the member who turned the opt-in on. Returns
 * { reason, detail?, result?, providerCalled, threw }.
 */
export async function submitAutoDepositCheck({
  client, mode, candidate, deps = {}, fetchImpl = fetch, autoApproveDeadlineMs = null,
} = {}) {
  const mapping = { application_user_id: candidate.userId, email: '' };
  const claims = {};
  const body = { check_intake_item_id: candidate.checkId };
  // The job's own count of provider HTTP, independent of what the submit reports.
  let providerCalled = false;
  const countingFetch = (...args) => { providerCalled = true; return fetchImpl(...args); };
  const submitDeps = {
    ...deps,
    ...(Number.isInteger(autoApproveDeadlineMs) ? { autoApproveDeadlineMs } : {}),
  };
  let durable = false;
  let result = null;
  await client.query('BEGIN');
  try {
    await client.query('SET TRANSACTION READ WRITE');
    if (mode === AUTO_DEPOSIT_MODE_PRODUCTION) await bindCheckAltProductionGucs(client, mapping, claims);
    else await bindSandboxActor(client, mapping);

    // The same per-company switch the Deposit button meets before its handler (providers.mjs).
    const deposits = await checkTenantDepositsEnabled(client, candidate.tenantId);
    if (!deposits.ok) {
      await client.query('ROLLBACK');
      return { reason: reasonCodeOf(deposits.error, 'deposits_status_unavailable'), providerCalled, threw: false };
    }
    // The opt-in may have been turned off since the selection.
    const optedIn = (await client.query(AUTO_DEPOSIT_OPTIN_SQL, [candidate.tenantId])).rows[0]?.enabled === true;
    if (!optedIn) {
      await client.query('ROLLBACK');
      return { reason: ERROR_AUTO_DEPOSIT_NOT_OPTED_IN, providerCalled, threw: false };
    }

    // A person may have sent the check to a branch or started a manual deposit since the selection.
    const leave = await notForAutoDeposit(client, candidate.checkId);
    if (leave) {
      await client.query('ROLLBACK');
      return { reason: leave, providerCalled, threw: false };
    }

    if (mode === AUTO_DEPOSIT_MODE_PRODUCTION) {
      const { handleProductionCheckAltSubmit } = await import('./providers/production/checkalt-submit.mjs');
      result = await (deps.productionSubmit || handleProductionCheckAltSubmit)({
        client,
        mapping,
        claims,
        body,
        spoof: {},
        fetchImpl: countingFetch,
        deps: submitDeps,
        automation: { kind: AUTO_DEPOSIT_AUTOMATION_KIND },
      });
    } else {
      // The sandbox submit does not run the production eligibility; the job does, as this member, right before it.
      const check = (await client.query(
        `SELECT ${CHECK_ELIGIBILITY_SELECT}
       FROM public.check_intake_items WHERE id = $1::uuid`,
        [candidate.checkId],
      )).rows[0];
      if (!check || String(check.tenant_id) !== String(candidate.tenantId)) {
        await client.query('ROLLBACK');
        return { reason: 'check_not_visible', providerCalled, threw: false };
      }
      const verdict = await evaluateDryRunCheck(client, check);
      if (!verdict.wouldSubmit) {
        await client.query('ROLLBACK');
        return { reason: reasonCodeOf(verdict.reason, 'not_eligible'), providerCalled, threw: false };
      }
      const sandbox = await (deps.loadSandboxSubmit || loadSandboxSubmit)();
      result = await sandbox.runSandboxCheckAltSubmitForAutoDeposit({
        client,
        mapping,
        body,
        automation: { kind: AUTO_DEPOSIT_AUTOMATION_KIND },
        fetchImpl: countingFetch,
        deps: submitDeps,
        // The queued row is committed before the provider call, so nothing after it can erase the attempt.
        onQueued: async () => {
          await client.query('COMMIT');
          durable = true;
          await client.query('BEGIN');
          await client.query('SET TRANSACTION READ WRITE');
          await bindSandboxActor(client, mapping);
        },
      });
    }
    const status = Number(result?.statusCode || (result?.ok === false ? 400 : 200));
    // As data.mjs withIdentity ends the button's transaction; an attempt that reached the provider is always kept.
    if (durable || providerCalled || (result?.ok !== false && status < 400)) await client.query('COMMIT');
    else await client.query('ROLLBACK');
  } catch (error) {
    // Keep what the attempt recorded if the provider may have been reached; otherwise undo.
    try { await client.query(durable || providerCalled ? 'COMMIT' : 'ROLLBACK'); } catch { /* ignore */ }
    return {
      reason: error?.code === '42501' ? 'rls_denied' : 'submit_failed',
      // The error's code or class name, never its message (a message can carry a path or a value).
      detail: reasonCodeOf(error?.code || error?.name, 'unknown_error'),
      providerCalled,
      threw: true,
    };
  }

  const called = providerCalled || result?.liveProviderCalled === true;
  const posted = called && result?.depositPosted !== false && result?.duplicate !== true && result?.replayed !== true;
  const accepted = posted && result?.ok !== false && result?.success !== false;
  const raw = reasonCodeOf(
    result?.error
    || (result?.duplicate === true || result?.replayed === true ? 'deposit_already_exists' : null)
    || (result?.status === 'rejected' ? 'provider_rejected' : (posted ? 'provider_error' : null)),
  );
  const detail = CODE_RE.test(String(result?.reason || '')) ? String(result.reason) : null;
  return {
    reason: accepted ? 'submitted' : (NOT_MEMBER_ERRORS.has(raw) ? 'authorizer_not_member' : raw),
    ...(!accepted && detail ? { detail } : {}),
    ...(!accepted && NOT_MEMBER_ERRORS.has(raw) ? { detail: raw } : {}),
    submitted: accepted,
    posted,
    providerCalled: called,
    approvePosted: result?.auto_approve?.approvePosted === true,
    deposit_id: UUID_RE.test(String(result?.deposit_id || '')) ? String(result.deposit_id) : null,
    status: CODE_RE.test(String(result?.status || '')) ? String(result.status) : null,
    threw: false,
  };
}

export async function runAutoDeposit({
  client, actorId = null, tenantIds = null, limit = AUTO_DEPOSIT_DRY_RUN_DEFAULT_LIMIT, mode = null, deps = {},
  fetchImpl = fetch, cutoffMs = AUTO_DEPOSIT_START_CUTOFF_MS,
} = {}) {
  const now = typeof deps.now === 'function' ? deps.now : Date.now;
  const started = now();
  const summary = baseSummary(mode);
  const refuse = (statusCode, error) => ({ ...summary, ok: false, statusCode, error });
  if (mode !== AUTO_DEPOSIT_MODE_PRODUCTION && mode !== AUTO_DEPOSIT_MODE_SANDBOX) {
    return refuse(mode === 'ambiguous' ? 409 : 403, mode === 'ambiguous' ? 'ambiguous_execution_mode' : 'auto_deposit_no_execution_mode');
  }
  if (!actorId) return refuse(403, 'scheduled_actor_required');
  if (!Array.isArray(tenantIds) || tenantIds.length === 0) return refuse(403, 'scheduled_tenants_required');

  const selection = await selectAutoDepositCandidates({ client, actorId, tenantIds, limit, mode, deps, started, cutoffMs });
  if (selection.refusal) return refuse(selection.refusal.statusCode, selection.refusal.error);
  summary.tenants = selection.tenants;
  summary.checks = selection.verdicts;
  summary.evaluated = selection.verdicts.length;
  summary.stopped = selection.stopped;

  let providerSubmits = 0;
  for (const candidate of selection.eligible) {
    if (summary.stopped) break;
    if (now() - started > cutoffMs) {
      summary.stopped = 'start_cutoff';
      break;
    }
    const outcome = await submitAutoDepositCheck({
      client,
      mode,
      candidate,
      deps,
      fetchImpl,
      autoApproveDeadlineMs: Math.max(0, Math.floor(AUTO_DEPOSIT_RUN_BUDGET_MS - (now() - started))),
    });
    const { entry } = candidate;
    entry.attempted = true;
    entry.acting_user_id = candidate.userId;
    entry.submitted = outcome.submitted === true;
    entry.reason = outcome.reason;
    if (outcome.detail) entry.detail = outcome.detail;
    if (outcome.deposit_id) entry.deposit_id = outcome.deposit_id;
    if (outcome.status) entry.status = outcome.status;
    if (outcome.providerCalled) summary.liveProviderCalled = true;
    if (outcome.posted) summary.submitPosted = true;
    if (outcome.approvePosted) summary.approvePosted = true;
    if (outcome.threw) {
      summary.stopped = 'submit_error';
      break;
    }
    if (outcome.providerCalled) {
      providerSubmits += 1;
      if (providerSubmits >= AUTO_DEPOSIT_MAX_PROVIDER_SUBMITS) {
        summary.stopped = 'provider_submit_cap';
        break;
      }
    }
  }
  // A check the run never reached keeps 'eligible' from the selection; say that it was not attempted.
  for (const check of summary.checks) {
    if (check.reason === 'eligible' && !check.attempted) check.reason = 'not_attempted';
    delete check.attempted;
  }
  summary.submitted = summary.checks.filter((c) => c.submitted).length;
  summary.skipped = summary.checks.length - summary.submitted;
  return summary;
}

const logRun = (summary) => {
  try {
    console.log(JSON.stringify({ event: 'auto_deposit', ...summary }));
  } catch {
    /* logging is best-effort */
  }
};

export async function handleAutoDepositJob(event, deps = {}) {
  const body = parseBody(event);
  const spoof = ignoredSpoof(event, body);
  const finish = (summary) => {
    const out = { ...summary, spoofFieldsIgnored: spoof };
    logRun(out);
    return out;
  };
  const mode = autoDepositEnabled() ? autoDepositMode() : null;
  const refused = (statusCode, error, extra = {}) => finish({
    ...baseSummary(mode), ok: false, statusCode, error, ...extra,
  });
  if (!autoDepositEnabled()) return refused(403, 'auto_deposit_disabled');
  if (mode === 'ambiguous') return refused(409, 'ambiguous_execution_mode');
  if (!mode) return refused(403, 'auto_deposit_no_execution_mode');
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
    return finish(await runAutoDeposit({
      client, actorId, tenantIds, limit: event?.limit, mode, deps, fetchImpl: deps.fetchImpl || fetch,
    }));
  } catch (error) {
    return refused(503, 'auto_deposit_failed', { message: sanitizePublicError(error) });
  } finally {
    if (client?.end) {
      try { await client.end(); } catch { /* ignore */ }
    }
  }
}
