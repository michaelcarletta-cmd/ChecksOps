/**
 * Auto-payout: the scheduled job that pays a check's stakeholders once its deposit has cleared, with no person in the
 * loop.
 *
 * Owner 2026-12-15: "Then build the real auto payout job". Payouts go out "Pay right away" once the deposit has
 * cleared. A member turns automatic payout on for one check with their authenticator code, once ("Yes, code once");
 * a share or check amount that changes afterwards switches it off until it is confirmed again. Shares that add up to
 * more than the check: "Warn, still allow" the deposit, and this job does not pay that check. A wallet that is short
 * is topped up from the company's bank ("Pull from Bank"). "leave all disbursements as $.75 Disbursements": one
 * speed, the standard one. No dollar limit. The practice job (auto-payout-dry-run.mjs) reports what would be paid;
 * this one pays.
 *
 * Which checks: SQL 196 decides (aws/workflows/sql/196_check_auto_payouts.sql). The job calls its claim,
 * public.aws_auto_payouts_claim(now(), 1, tenant_ids), and pays only a row that function returned: armed, its own
 * deposit cleared, the check in the Deposited stage, nothing sent from it yet, shares still equal to the snapshot and
 * not above the check. None of those rules is written again here. What the claim did with a row it did not return
 * (stale, over_allocated) is read back from the row and reported with the claim's own reason.
 *
 * How it pays: the claim is committed first. Then the same send the Disbursement button uses
 * (providers/production/moov-send.mjs) runs through an argument only this job passes (handleAutoPayoutMoovSend). That
 * code, not this file, builds the payment from the claimed snapshot (recipients and cents), requires the row to be
 * 'claimed' with this send key and turned on by a member's server-written payout.auto_arm code, requires that member
 * to still belong to the company, and acts as that member. The send key is the payment's idempotency key, so running
 * it again continues the same payment and never starts a second one. The wallet pays first and the company's bank
 * the rest, leg by leg, as for the button. The $0.75 Disbursement fee is recorded by the database (SQL 120's trigger
 * on payment_transfers: one fee per recipient whose payment was posted), exactly as for the button.
 *
 * What is recorded afterwards comes from the payment's own legs (public.payment_transfers), never from a message:
 *   every leg accepted                      -> public.aws_auto_payout_finish(check, 'paid')
 *   some accepted, the rest not sent        -> 'partial'
 *   none accepted, none unclear             -> 'failed', with a reason code
 *   a leg whose outcome the provider did not confirm, or legs not sent yet -> the row stays 'claimed'
 * A row left 'claimed' is looked at again by later runs (settle, below): a payment that ran out of time is continued
 * with the same key; one whose legs have all reached an outcome is recorded; one that never planned a leg is retried
 * for five minutes and recorded 'failed' (nothing was sent) after fifteen. A leg the provider never confirmed is not
 * retried and not recorded as anything: the row stays 'claimed' until the leg's status is known.
 *
 * Limits: one check claimed per run, one payment that reached the provider per run, nothing started after six
 * seconds, and the payment's time budget counts from the start of the run (the API Lambda's timeout is 29 seconds).
 *
 * Who it runs as: selection, claim and finish run as the reviewed platform-owner application user id written into the
 * schedule definition (identity only, request.financial_execution 0), refused unless public.is_platform_owner(). The
 * send runs as the member who turned the payout on.
 *
 * Which companies: only the ones the schedule definition lists (tenant_ids).
 *
 * Modes: the production send when the production payment flags allow a send, the sandbox send when only sandbox
 * execution is on (staging). Both, or neither: the run is refused before anything is claimed.
 *
 * Off by default: AWS_AUTO_PAYOUT_ENABLED must be exactly "true". No schedule calls it yet.
 *
 * What leaves the job: ids, counts and reason codes only. No name, amount or account number.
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
import {
  ARMED_SQL,
  KNOWN_TENANTS_SQL,
  dryRunActorOf,
  dryRunTenantsOf,
} from './auto-payout-dry-run.mjs';
import {
  AUTO_PAYOUT_AUTOMATION_KIND,
  AUTO_PAYOUT_PLAN_WINDOW_SECONDS,
  SEND_KEY_PREFIX,
  sendPostEnabled,
  summarizeSend,
} from './providers/production/moov-send.mjs';

const { Client } = pg;

export const AUTO_PAYOUT_JOB = 'auto-payout';
/** Nothing is claimed and no payment is started after this (the API Lambda's timeout is 29 seconds). */
export const AUTO_PAYOUT_START_CUTOFF_MS = 6000;
/** Checks one call of the claim takes: a claim is final, so the run never takes more than it can pay. */
export const AUTO_PAYOUT_CLAIM_LIMIT = 1;
/** How often one run calls the claim while each call only retired a row (stale, over_allocated) and returned none. */
export const AUTO_PAYOUT_MAX_CLAIM_CALLS = 5;
/** Payments that reached the provider, per run. */
export const AUTO_PAYOUT_MAX_PROVIDER_SENDS = 1;
/** Rows left 'claimed' by earlier runs that one run looks at. */
export const AUTO_PAYOUT_SETTLE_LIMIT = 5;
/** A claimed row is another run's until it is this old (a run lives at most 29 seconds). */
export const AUTO_PAYOUT_SETTLE_MIN_AGE_SECONDS = 60;
/** A claimed row that never planned a leg is recorded 'failed' once it is this old; the send plans none after 300 s. */
export const AUTO_PAYOUT_UNSENT_FINAL_AGE_SECONDS = 15 * 60;
/** Armed rows read for the report's counts. */
export const AUTO_PAYOUT_SCAN_LIMIT = 500;
export const AUTO_PAYOUT_MODE_PRODUCTION = 'production';
export const AUTO_PAYOUT_MODE_SANDBOX = 'sandbox';

const CODE_RE = /^[a-z0-9_]{1,60}$/;
/** The send's own refusals of a user who is not (any longer) a member of the check's company. */
const NOT_MEMBER_ERRORS = new Set(['cross_tenant_denied']);
/**
 * Refusals that do not say the payment can never go out: another run holds it, the claim's planning window, the row
 * is no longer claimed, a switch was turned off after the run began, or the company's balance could not be read.
 * With those, and with any 5xx answer or a thrown error, a row that has no leg is left 'claimed' for a later run
 * instead of being recorded 'failed'.
 */
const NOT_FINAL_ERRORS = new Set([
  'send_in_progress', 'auto_payout_claim_expired', 'auto_payout_not_claimed', 'automation_unsupported',
  'send_post_held', 'production_send_disabled', 'sandbox_send_disabled', 'provider_disabled',
  'production_execution_blocked', 'production_credentials_refused', 'wallet_not_ready',
]);

/**
 * EventBridge Scheduler invoking the Lambda directly for this job (IAM-authorized lambda:InvokeFunction, no shared
 * secret): the same shape auto-payout-dry-run.mjs isAutoPayoutDryRunInvocation accepts, for this job's name. An HTTP
 * API request can never look like this: API Gateway builds the event itself and a caller cannot add top-level fields.
 */
export const isAutoPayoutInvocation = (event) => {
  if (!event || typeof event !== 'object' || Array.isArray(event)) return false;
  if (event.checksops_scheduler !== 'eventbridge-scheduler' || event.job !== AUTO_PAYOUT_JOB) return false;
  if (event.version !== undefined || event.routeKey !== undefined || event.headers !== undefined) return false;
  if (event.httpMethod !== undefined || event.body !== undefined || event.isBase64Encoded !== undefined) return false;
  if (event.rawPath !== `/scheduled/${AUTO_PAYOUT_JOB}`) return false;
  const ctx = event.requestContext;
  if (ctx && (ctx.apiId !== undefined || ctx.requestId !== undefined || ctx.domainName !== undefined
    || ctx.accountId !== undefined || ctx.stage !== undefined)) return false;
  return true;
};

/** Exactly "true": no trimming and no other spelling turns the job on. */
export const autoPayoutEnabled = () => process.env.AWS_AUTO_PAYOUT_ENABLED === 'true';

/**
 * The path the Disbursement button would take on this function (providers.mjs handleFunctionInvoke): the production
 * send when production payment execution is allowed, the sandbox send when sandbox execution is on and production
 * execution is not. Production counts only when everything a production send needs is on (the financial activation,
 * live provider reads, and both send switches): a claim is final, so the job never claims a check it would then
 * answer "sending is switched off" for. 'ambiguous' (both) and null (neither, or production half on) pay nothing.
 */
export const autoPayoutMode = () => {
  const production = executionAllowed('moov');
  const sandbox = providerSandboxExecutionEnabled();
  if (production && sandbox) return 'ambiguous';
  if (production) {
    return financialPermissionsActivated() && providerLiveReadsEnabled() && sendPostEnabled()
      ? AUTO_PAYOUT_MODE_PRODUCTION
      : null;
  }
  return sandbox ? AUTO_PAYOUT_MODE_SANDBOX : null;
};

/** A reason code that is safe to return: the code itself, or the text reduced to one. */
export const reasonCodeOf = (value, fallback = 'not_sent') => {
  const text = String(value ?? '').trim().toLowerCase();
  if (!text) return fallback;
  if (CODE_RE.test(text)) return text;
  return text.replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 60) || fallback;
};

/** SQL 196's claim, exactly as its header gives it to the job: one row at most, the listed companies only. */
export const CLAIM_SQL = `SELECT c.check_id::text AS check_id, c.tenant_id::text AS tenant_id, c.send_key::text AS send_key,
       c.enabled_by::text AS enabled_by
  FROM public.aws_auto_payouts_claim(now(), $1::int, $2::uuid[]) c`;

/** SQL 196's finish: paid, partial or failed, only from claimed. */
export const FINISH_SQL = 'SELECT public.aws_auto_payout_finish($1::uuid, $2, $3) AS status';

/** What the claim made of the rows it looked at and did not return: the row's own status and reason. */
export const CLAIM_RESULT_SQL = `SELECT a.check_id::text AS check_id, a.tenant_id::text AS tenant_id, a.status, a.last_error
  FROM public.check_auto_payouts a
 WHERE a.check_id = ANY ($1::uuid[])
   AND a.tenant_id = ANY ($2::uuid[])
   AND a.status <> 'armed'`;

/**
 * Rows an earlier run left 'claimed', oldest first. $2: the age below which a row is another run's. $3: the age from
 * which a row with no leg is final. $4: the send's own planning window.
 */
export const CLAIMED_SQL = `SELECT a.check_id::text AS check_id, a.tenant_id::text AS tenant_id, a.send_key::text AS send_key,
       a.enabled_by::text AS enabled_by,
       (a.claimed_at < now() - make_interval(secs => $3::int)) AS unsent_final,
       (a.claimed_at > now() - make_interval(secs => $4::int)) AS plan_window_open
  FROM public.check_auto_payouts a
 WHERE a.status = 'claimed'
   AND a.send_key IS NOT NULL
   AND a.enabled_by IS NOT NULL
   AND a.tenant_id = ANY ($1::uuid[])
   AND a.claimed_at < now() - make_interval(secs => $2::int)
 ORDER BY a.claimed_at, a.check_id
 LIMIT $5`;

/** The legs of one payment, by its send key (moov-send.mjs writes them as send:<key>:<n>:<source>). */
export const LEGS_SQL = `SELECT t.id, t.status, t.amount_cents, t.leg_role, t.provider_transfer_id, t.provider_metadata
  FROM public.payment_transfers t
 WHERE t.tenant_id = $1::uuid
   AND left(t.idempotency_key, $3) = $2`;

/**
 * Where a payment stands, from its legs alone (moov-send.mjs summarizeSend: accepted, unclear, not sent):
 *   unsent      no leg was ever planned, so nothing was sent;
 *   incomplete  a leg is still waiting to be sent (the payment ran out of time);
 *   unknown     the provider did not confirm a leg's outcome;
 *   paid / partial / failed  every leg has an outcome.
 */
export function payoutStateOf(legs) {
  const list = Array.isArray(legs) ? legs : [];
  if (!list.length) return { state: 'unsent', legs: 0, recipients: 0, accepted: false, unclear: false };
  const send = summarizeSend(list);
  const shape = {
    legs: list.length, recipients: send.recipients.length, accepted: send.sent_cents > 0, unclear: send.unknown_cents > 0,
  };
  if (list.some((leg) => String(leg.status) === 'ready')) return { state: 'incomplete', ...shape };
  if (send.unknown_cents > 0) return { state: 'unknown', ...shape };
  if (send.sent_cents === 0) return { state: 'failed', ...shape };
  if (send.unsent_cents > 0) return { state: 'partial', ...shape };
  return { state: 'paid', ...shape };
}

const baseSummary = (mode = null) => ({
  ok: true,
  statusCode: 200,
  job: AUTO_PAYOUT_JOB,
  mode,
  dryRun: false,
  claimed: false,
  liveProviderCalled: false,
  transferPosted: false,
  moneyMoved: false,
  armed: 0,
  waitingForDeposit: 0,
  claimCalls: 0,
  paid: 0,
  partial: 0,
  failed: 0,
  leftClaimed: 0,
  notPaid: 0,
  stopped: null,
  tenantsListed: 0,
  unknownTenants: 0,
  checks: [],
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

const readLegs = (client, actorId, row) => asOwner(client, actorId, false, async () => {
  const prefix = `${SEND_KEY_PREFIX}${String(row.send_key).toLowerCase()}:`;
  return (await client.query(LEGS_SQL, [row.tenant_id, prefix, prefix.length])).rows;
});

const loadSend = async () => (await import('./providers/production/moov-send.mjs')).handleAutoPayoutMoovSend;

/**
 * The payment of one claimed row, in its own transaction, acting as the member who turned the payout on. The send
 * commits each leg itself before it posts it; what is left open at the end is closed as the button's request is.
 * Returns { error, statusCode, threw, providerCalled, transferPosted }: codes and flags only.
 */
export async function sendClaimedPayout({ client, mode, row, started, deps = {}, fetchImpl = fetch } = {}) {
  let providerCalled = false;
  let transferPosted = false;
  const countingFetch = sameProvider(fetchImpl, (url, init = {}) => {
    providerCalled = true;
    if (String(init?.method || 'GET').toUpperCase() === 'POST' && /\/transfers(\?|$)/.test(String(url))) transferPosted = true;
    return fetchImpl(url, init);
  });
  const mapping = { application_user_id: row.enabled_by, email: '' };
  let result = null;
  let threw = false;
  await client.query('BEGIN');
  try {
    await client.query('SET TRANSACTION READ WRITE');
    await client.query('SELECT set_config($1, $2, true)', [APP_USER_ID_GUC, mapping.application_user_id]);
    await client.query('SELECT set_config($1, $2, true)', [APP_USER_EMAIL_GUC, '']);
    const send = deps.autoPayoutSend || await loadSend();
    result = await send({
      client,
      mapping,
      environment: mode,
      automation: {
        kind: AUTO_PAYOUT_AUTOMATION_KIND, tenantId: row.tenant_id, checkId: row.check_id, sendKey: row.send_key,
      },
      startedAt: started,
      deps: {
        ...(typeof deps.now === 'function' ? { now: deps.now } : {}),
        ...(deps.loadProviderSecrets ? { loadProviderSecrets: deps.loadProviderSecrets } : {}),
        ...(deps.loadSandboxCredentials ? { loadSandboxCredentials: deps.loadSandboxCredentials } : {}),
        fetchImpl: countingFetch,
      },
    });
    const status = Number(result?.statusCode || (result?.ok === false ? 400 : 200));
    // As data.mjs withIdentity ends the button's transaction; every leg and its outcome is already committed.
    await client.query(result?.ok !== false && status < 400 ? 'COMMIT' : 'ROLLBACK');
  } catch {
    threw = true;
    try { await client.query('ROLLBACK'); } catch { /* ignore */ }
  }
  const statusCode = threw ? 500 : Number(result?.statusCode || (result?.ok === false ? 400 : 200));
  const raw = threw ? 'send_error' : (result?.ok === false || statusCode >= 400 ? reasonCodeOf(result?.error, 'not_sent') : null);
  return {
    error: raw && NOT_MEMBER_ERRORS.has(raw) ? 'authorizer_not_member' : raw,
    statusCode,
    threw,
    providerCalled: providerCalled || result?.liveProviderCalled === true,
    transferPosted,
  };
}

/** A refusal that leaves a row with no leg 'claimed' for a later run instead of recording it 'failed'. */
const notFinal = (sent) => !sent || sent.threw || sent.statusCode >= 500 || NOT_FINAL_ERRORS.has(String(sent.error || ''));

export async function runAutoPayout({
  client, actorId = null, tenantIds = null, mode = null, deps = {}, fetchImpl = fetch,
  cutoffMs = AUTO_PAYOUT_START_CUTOFF_MS,
} = {}) {
  const now = typeof deps.now === 'function' ? deps.now : Date.now;
  const started = now();
  const summary = baseSummary(mode);
  summary.tenantsListed = Array.isArray(tenantIds) ? tenantIds.length : 0;
  const refuse = (statusCode, error) => ({ ...summary, ok: false, statusCode, error });
  if (mode !== AUTO_PAYOUT_MODE_PRODUCTION && mode !== AUTO_PAYOUT_MODE_SANDBOX) {
    return refuse(mode === 'ambiguous' ? 409 : 403, mode === 'ambiguous' ? 'ambiguous_execution_mode' : 'auto_payout_no_execution_mode');
  }
  if (!actorId) return refuse(403, 'scheduled_actor_required');
  if (!Array.isArray(tenantIds) || tenantIds.length === 0) return refuse(403, 'scheduled_tenants_required');
  const pastCutoff = () => now() - started > cutoffMs;

  // Read only, as the reviewed platform owner: is it the owner, which listed ids are companies, what is waiting.
  const opening = await asOwner(client, actorId, false, async () => {
    const owner = (await client.query('SELECT public.is_platform_owner() AS ok')).rows[0]?.ok === true;
    if (!owner) return { owner };
    const found = new Set((await client.query(KNOWN_TENANTS_SQL, [tenantIds])).rows.map((r) => String(r.id).toLowerCase()));
    const known = tenantIds.filter((id) => found.has(id));
    if (!known.length) return { owner, known, armed: [], claimed: [] };
    const armed = (await client.query(ARMED_SQL, [known, AUTO_PAYOUT_SCAN_LIMIT])).rows
      .filter((row) => found.has(String(row.tenant_id).toLowerCase()));
    const claimed = (await client.query(CLAIMED_SQL, [
      known, AUTO_PAYOUT_SETTLE_MIN_AGE_SECONDS, AUTO_PAYOUT_UNSENT_FINAL_AGE_SECONDS, AUTO_PAYOUT_PLAN_WINDOW_SECONDS,
      AUTO_PAYOUT_SETTLE_LIMIT,
    ])).rows.filter((row) => found.has(String(row.tenant_id).toLowerCase()));
    return { owner, known, armed, claimed };
  });
  if (!opening.owner) return refuse(403, 'scheduled_actor_not_platform_owner');
  const { known } = opening;
  summary.unknownTenants = tenantIds.length - known.length;
  if (!known.length) return summary;
  summary.armed = opening.armed.length;
  // For the report only: the claim itself decides what is cleared.
  summary.waitingForDeposit = opening.armed.filter((row) => row.deposit_cleared !== true).length;

  let providerSends = 0;
  const entryOf = (row, phase) => {
    const entry = { check_id: row.check_id, tenant_id: row.tenant_id, phase, outcome: 'claimed', reason: null, legs: 0, recipients: 0 };
    summary.checks.push(entry);
    return entry;
  };
  const noteSend = (sent, state) => {
    if (sent.providerCalled) {
      summary.liveProviderCalled = true;
      providerSends += 1;
    }
    if (sent.transferPosted) summary.transferPosted = true;
    if (sent.transferPosted && (state.accepted || state.unclear)) summary.moneyMoved = true;
  };
  const finish = async (row, entry, status, reason) => {
    try {
      await asOwner(client, actorId, true, () => client.query(FINISH_SQL, [row.check_id, status, status === 'paid' ? null : reason]));
      entry.outcome = status;
      entry.reason = status === 'paid' ? 'paid' : reason;
    } catch {
      // Still 'claimed' as far as this run knows; a later run reads the legs again and records it.
      entry.outcome = 'claimed';
      entry.reason = 'finish_not_recorded';
    }
  };
  /** Record what the legs say, or leave the row 'claimed' with the reason. `sent` is this run's send, if any. */
  const settle = async (row, entry, state, sent, { fresh }) => {
    entry.legs = state.legs;
    entry.recipients = state.recipients;
    if (state.state === 'paid') return finish(row, entry, 'paid', null);
    if (state.state === 'partial') return finish(row, entry, 'partial', 'send_partial');
    if (state.state === 'failed') return finish(row, entry, 'failed', reasonCodeOf(sent?.error, 'send_failed'));
    if (state.state === 'unknown') { entry.reason = 'provider_outcome_unknown'; return null; }
    if (state.state === 'incomplete') { entry.reason = reasonCodeOf(sent?.error, 'send_incomplete'); return null; }
    // No leg was ever planned: nothing was sent.
    if (sent && !notFinal(sent)) return finish(row, entry, 'failed', reasonCodeOf(sent.error, 'not_sent'));
    if (!fresh && row.unsent_final === true) return finish(row, entry, 'failed', 'claim_expired_unsent');
    entry.reason = sent ? reasonCodeOf(sent.error, 'not_sent') : 'not_sent_yet';
    return null;
  };
  const pay = async (row, entry, { fresh }) => {
    const sent = await sendClaimedPayout({ client, mode, row, started, deps, fetchImpl });
    const state = payoutStateOf(await readLegs(client, actorId, row));
    noteSend(sent, state);
    await settle(row, entry, state, sent, { fresh });
  };

  try {
    // Settle: rows earlier runs left 'claimed'.
    for (const row of opening.claimed) {
      const entry = entryOf(row, 'settle');
      const state = payoutStateOf(await readLegs(client, actorId, row));
      const continues = state.state === 'incomplete' || (state.state === 'unsent' && row.plan_window_open === true);
      if (!continues) {
        await settle(row, entry, state, null, { fresh: false });
      } else if (providerSends >= AUTO_PAYOUT_MAX_PROVIDER_SENDS || pastCutoff()) {
        entry.legs = state.legs;
        entry.recipients = state.recipients;
        entry.reason = 'not_continued_this_run';
      } else {
        await pay(row, entry, { fresh: false });
      }
    }

    // Claim: one check at most, and none once a payment reached the provider or the start cutoff passed.
    const waiting = new Set(opening.armed.map((row) => String(row.check_id)));
    let taken = [];
    while (!taken.length && summary.claimCalls < AUTO_PAYOUT_MAX_CLAIM_CALLS) {
      if (providerSends >= AUTO_PAYOUT_MAX_PROVIDER_SENDS) { summary.stopped = 'provider_send_cap'; break; }
      if (pastCutoff()) { summary.stopped = 'start_cutoff'; break; }
      summary.claimCalls += 1;
      // Committed before anything is paid: the stamp is durable, and so is what the claim retired.
      const call = await asOwner(client, actorId, true, async () => {
        const rows = (await client.query(CLAIM_SQL, [AUTO_PAYOUT_CLAIM_LIMIT, known])).rows;
        const moved = waiting.size
          ? (await client.query(CLAIM_RESULT_SQL, [[...waiting], known])).rows
          : [];
        return { rows, moved };
      });
      taken = call.rows;
      const takenIds = new Set(taken.map((row) => String(row.check_id)));
      for (const row of call.moved) {
        waiting.delete(String(row.check_id));
        if (takenIds.has(String(row.check_id)) || row.status === 'claimed') continue;
        const entry = entryOf(row, 'claim');
        entry.outcome = reasonCodeOf(row.status, 'not_paid');
        entry.reason = reasonCodeOf(row.last_error, 'not_paid');
      }
      // The claim neither returned nor retired a row: nothing more to take in this run.
      if (!taken.length && !call.moved.length) break;
    }
    if (taken.length) summary.claimed = true;
    for (const [index, row] of taken.entries()) {
      const entry = entryOf(row, 'claim');
      // The claim's limit is one; a second row would be left 'claimed' for the next run's settle.
      if (index > 0 || providerSends >= AUTO_PAYOUT_MAX_PROVIDER_SENDS) {
        entry.reason = 'not_sent_this_run';
        continue;
      }
      await pay(row, entry, { fresh: true });
    }
  } catch {
    // What this run committed stays committed and is reported; a later run settles a row left 'claimed'.
    summary.ok = false;
    summary.statusCode = 503;
    summary.error = 'auto_payout_failed';
    summary.stopped = 'error';
  }

  for (const check of summary.checks) {
    if (check.outcome === 'paid') summary.paid += 1;
    else if (check.outcome === 'partial') summary.partial += 1;
    else if (check.outcome === 'failed') summary.failed += 1;
    else if (check.outcome === 'claimed') summary.leftClaimed += 1;
    else summary.notPaid += 1;
  }
  return summary;
}

export async function handleAutoPayoutJob(event, deps = {}) {
  const body = parseBody(event);
  const spoof = ignoredSpoof(event, body);
  // The scheduler discards the answer, so the report is also written as one JSON line: ids, counts and codes only.
  const log = typeof deps.log === 'function' ? deps.log : (line) => console.log(line);
  const done = (result) => {
    const report = { ...result, spoofFieldsIgnored: spoof };
    try { log(JSON.stringify({ event: 'auto_payout', ...report })); } catch { /* the answer does not depend on the log */ }
    return report;
  };
  const mode = autoPayoutEnabled() ? autoPayoutMode() : null;
  const refused = (statusCode, error, extra = {}) => done({ ...baseSummary(mode), ok: false, statusCode, error, ...extra });
  if (!autoPayoutEnabled()) return refused(403, 'auto_payout_disabled');
  if (mode === 'ambiguous') return refused(409, 'ambiguous_execution_mode');
  if (!mode) return refused(403, 'auto_payout_no_execution_mode');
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
    return done(await runAutoPayout({
      client, actorId, tenantIds, mode, deps, fetchImpl: deps.fetchImpl || fetch,
    }));
  } catch (error) {
    // What an earlier step of this run committed stays committed; a later run settles a row left 'claimed'.
    return refused(503, 'auto_payout_failed', { message: sanitizePublicError(error) });
  } finally {
    if (client?.end) {
      try { await client.end(); } catch { /* ignore */ }
    }
  }
}
