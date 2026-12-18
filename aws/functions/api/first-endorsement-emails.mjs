/**
 * First signing-request emails when a check moves into Endorsing (owner 2026-12-18, "server side"). Routing a
 * check to Endorsing only changed its stage; the first email went out only when someone pressed Send on the
 * endorsing screen, and the daily reminders only repeat a request already sent. Now the routing paths (the
 * review decision / start_endorsing transition in workflow.mjs, and the loss draft's "Send for Endorsements" in
 * workflow-rpc.mjs) call sendFirstEndorsementEmailsAfterCommit once the move has committed.
 *
 * Each email goes through check-endorsement.mjs's send_endorsement_request action (runAuthenticatedEndorsement),
 * under the same signed-in identity and in its own transaction: a failed email never undoes the move, and a
 * move that rolled back never sends. This module uses only names check-endorsement.mjs and data.mjs already
 * export, so it links against their live bytes. check-endorsement.mjs (and through it email.mjs and the SES
 * client) is loaded only when there is an email to send, the way auto-deposit.mjs loads the production submit:
 * importing workflow.mjs or workflow-rpc.mjs does not load the email stack.
 */
import { withIdentity, withIdentityWrite } from './data.mjs';

/** Statuses that mean the payee has endorsed or is out of the request (planEndorsementResend's "signed"). */
const FIRST_EMAIL_DONE_STATUSES = new Set(['signed', 'endorsed', 'complete', 'completed', 'waived', 'rejected', 'declined']);
/** Statuses that mean a request already went out (the endorsing screen shows them as "sent"). */
const FIRST_EMAIL_SENT_STATUSES = new Set(['sent', 'requested', 'awaiting', 'in_progress', 'viewed', 'opened']);

export const FIRST_ENDORSEMENT_EMAIL_SKIP_REASONS = Object.freeze(['signed', 'already_sent', 'mortgage_company', 'no_email']);

const emptyFirstEmailSkips = () => Object.fromEntries(FIRST_ENDORSEMENT_EMAIL_SKIP_REASONS.map((reason) => [reason, 0]));

/**
 * Why a payee row gets no first email, or null when it gets one. The mortgage-company rule is the one
 * planEndorsementResend (src/lib/checkBulkActions.ts) uses: payee_type, trimmed and lower-cased, is
 * 'mortgage_company' (endorsed by mail, never by email).
 */
export const firstEndorsementEmailSkipReason = (row = {}) => {
  const status = String(row.status ?? '').trim().toLowerCase();
  if (row.signed_at || FIRST_EMAIL_DONE_STATUSES.has(status)) return 'signed';
  if (String(row.payee_type ?? '').trim().toLowerCase() === 'mortgage_company') return 'mortgage_company';
  if (row.request_sent_at || FIRST_EMAIL_SENT_STATUSES.has(status)) return 'already_sent';
  if (!String(row.contact_email ?? '').trim()) return 'no_email';
  return null;
};

const firstEmailName = (value) => String(value ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
const firstEmailType = (value) => String(value ?? '').trim().toLowerCase();

/**
 * One row per person on the check, as the endorsing screen (EndorsementChecklist mergeEndorsementsWithPayees)
 * lists them: each payee with its endorsement record (by payee id, then name and type, then name), a payee
 * with no record yet (sent by payeeId: send_endorsement_request creates the record, as the website does),
 * then records with no payee; one row per name, preferring the most advanced one.
 */
export const planFirstEndorsementEmails = (payees = [], endorsements = []) => {
  const used = new Set();
  const rows = [];
  for (const payee of payees) {
    const free = (row) => row?.id && !used.has(row.id);
    const match = endorsements.find((row) => free(row) && row.payee_id && row.payee_id === payee.id)
      || endorsements.find((row) => free(row)
        && firstEmailName(row.payee_name) === firstEmailName(payee.payee_name)
        && firstEmailType(row.payee_type) === firstEmailType(payee.payee_type))
      || endorsements.find((row) => free(row) && firstEmailName(row.payee_name) === firstEmailName(payee.payee_name));
    if (match) {
      used.add(match.id);
      const ownEmail = String(match.contact_email ?? '').trim();
      rows.push({
        ...match,
        payee_name: payee.payee_name ?? match.payee_name,
        payee_type: match.payee_type ?? payee.payee_type,
        contact_email: ownEmail || String(payee.contact_email ?? '').trim(),
        endorsementId: match.id,
        emailFromPayee: !ownEmail && Boolean(String(payee.contact_email ?? '').trim()),
      });
    } else {
      rows.push({
        payee_name: payee.payee_name,
        payee_type: payee.payee_type,
        status: payee.endorsement_status,
        signed_at: payee.endorsed_at,
        request_sent_at: null,
        contact_email: String(payee.contact_email ?? '').trim(),
        payeeId: payee.id,
      });
    }
  }
  for (const row of endorsements) {
    if (row?.id && !used.has(row.id)) rows.push({ ...row, endorsementId: row.id });
  }
  const rank = (row) => {
    const status = String(row.status ?? '').trim().toLowerCase();
    let score = 0;
    if (status === 'signed' || row.signed_at) score += 100;
    else if (status === 'waived') score += 80;
    else if (row.request_sent_at || FIRST_EMAIL_SENT_STATUSES.has(status)) score += 40;
    if (row.endorsementId) score += 10;
    if (String(row.contact_email ?? '').trim()) score += 2;
    return score;
  };
  const byName = new Map();
  for (const row of rows) {
    const key = firstEmailName(row.payee_name);
    const prev = byName.get(key);
    if (!prev || rank(row) > rank(prev)) byName.set(key, row);
  }
  const send = [];
  const skipped = emptyFirstEmailSkips();
  for (const row of byName.values()) {
    const reason = firstEndorsementEmailSkipReason(row);
    if (reason) {
      skipped[reason] += 1;
    } else {
      send.push(row.endorsementId
        ? { endorsementId: row.endorsementId, ...(row.emailFromPayee ? { email: row.contact_email } : {}) }
        : { payeeId: row.payeeId });
    }
  }
  return { send, skipped };
};

export const FIRST_EMAIL_CHECK_SQL = `SELECT id, tenant_id, status, check_stage, deposited_at
  FROM public.check_intake_items WHERE id = $1::uuid LIMIT 1`;
export const FIRST_EMAIL_LOSS_DRAFT_CHECK_SQL = `SELECT check_intake_item_id
  FROM public.loss_draft_tracking WHERE id = $1::uuid LIMIT 1`;
export const FIRST_EMAIL_PAYEES_SQL = `SELECT id, check_id, payee_name, payee_type, endorsement_status, endorsed_at, contact_email
  FROM public.check_payees WHERE check_id = $1::uuid ORDER BY created_at, id`;
export const FIRST_EMAIL_ENDORSEMENTS_SQL = `SELECT id, check_id, payee_id, payee_name, payee_type, status, signed_at,
       request_sent_at, contact_email
  FROM public.check_endorsements WHERE check_id = $1::uuid ORDER BY created_at, id`;
const FIRST_EMAIL_LOCK_ENDORSEMENT_SQL = `SELECT id, payee_type, status, signed_at, request_sent_at, contact_email
  FROM public.check_endorsements WHERE id = $1::uuid FOR UPDATE`;
const FIRST_EMAIL_LOCK_PAYEE_SQL = `SELECT id, payee_type, endorsement_status, endorsed_at, contact_email
  FROM public.check_payees WHERE id = $1::uuid FOR UPDATE`;
const FIRST_EMAIL_PAYEE_ENDORSEMENT_SQL = `SELECT id FROM public.check_endorsements WHERE payee_id = $1::uuid LIMIT 1`;

const isInEndorsing = (check) => Boolean(check)
  && check.status === 'endorsements_in_progress'
  && !check.deposited_at;

/**
 * Re-reads the one payee under a row lock in the send's own transaction, so two routings at once, or a payee
 * who signed or was sent a request since the plan was read, never get a second first email. Returns the skip
 * reason, or null to send.
 */
const recheckFirstEmail = async (client, target) => {
  if (target.endorsementId) {
    const row = (await client.query(FIRST_EMAIL_LOCK_ENDORSEMENT_SQL, [target.endorsementId])).rows[0];
    if (!row) return 'already_sent';
    return firstEndorsementEmailSkipReason({ ...row, contact_email: String(row.contact_email ?? '').trim() || target.email });
  }
  const payee = (await client.query(FIRST_EMAIL_LOCK_PAYEE_SQL, [target.payeeId])).rows[0];
  if (!payee) return 'already_sent';
  // A record made for this payee since the plan was read: someone else is handling it.
  if ((await client.query(FIRST_EMAIL_PAYEE_ENDORSEMENT_SQL, [target.payeeId])).rows.length) return 'already_sent';
  return firstEndorsementEmailSkipReason({
    payee_type: payee.payee_type,
    status: payee.endorsement_status,
    signed_at: payee.endorsed_at,
    contact_email: payee.contact_email,
  });
};

/**
 * The first emails of one check, after its move into Endorsing committed. withRead and withWrite each run
 * their callback in a new transaction under the caller's identity (withIdentity / withIdentityWrite); the
 * plan is read in one, and each email is sent in its own. Counts only: no address, name or token is returned.
 */
export const runFirstEndorsementEmails = async ({
  checkId = null, lossDraftId = null, withRead, withWrite, event, send, fetchImpl, now,
}) => {
  const summary = { sent: 0, failed: 0, skipped: emptyFirstEmailSkips() };
  const planned = await withRead(async ({ client }) => {
    let id = checkId;
    if (!id && lossDraftId) {
      id = (await client.query(FIRST_EMAIL_LOSS_DRAFT_CHECK_SQL, [lossDraftId])).rows[0]?.check_intake_item_id || null;
    }
    if (!id) return { ok: true, statusCode: 200, notInEndorsing: true };
    const check = (await client.query(FIRST_EMAIL_CHECK_SQL, [id])).rows[0];
    if (!isInEndorsing(check)) return { ok: true, statusCode: 200, notInEndorsing: true };
    const payees = (await client.query(FIRST_EMAIL_PAYEES_SQL, [id])).rows || [];
    const endorsements = (await client.query(FIRST_EMAIL_ENDORSEMENTS_SQL, [id])).rows || [];
    return { ok: true, statusCode: 200, checkId: id, plan: planFirstEndorsementEmails(payees, endorsements) };
  });
  if (!planned?.ok) return { ...summary, status: 'plan_not_read' };
  if (planned.notInEndorsing) return { ...summary, status: 'not_in_endorsing' };
  Object.assign(summary.skipped, planned.plan.skipped);
  for (const target of planned.plan.send) {
    let outcome;
    try {
      outcome = await withWrite(async (ctx) => {
        const check = (await ctx.client.query(FIRST_EMAIL_CHECK_SQL, [planned.checkId])).rows[0];
        if (!isInEndorsing(check)) return { ok: false, statusCode: 409, skipReason: 'not_in_endorsing' };
        const reason = await recheckFirstEmail(ctx.client, target);
        if (reason) return { ok: false, statusCode: 409, skipReason: reason };
        // Loaded on first use (a load failure counts the email as failed); the overlay guard link-checks this name.
        const { runAuthenticatedEndorsement } = await import('./check-endorsement.mjs');
        return runAuthenticatedEndorsement({
          ...ctx,
          body: { action: 'send_endorsement_request', method: 'email', ...target },
          event,
          send,
          fetchImpl,
          now,
        });
      });
    } catch {
      outcome = { ok: false };
    }
    if (outcome?.ok === true) {
      summary.sent += 1;
    } else if (outcome?.skipReason === 'not_in_endorsing') {
      // The check left Endorsing while the emails were going out: stop, and send no more.
      return { ...summary, status: 'left_endorsing' };
    } else if (outcome?.skipReason && Object.hasOwn(summary.skipped, outcome.skipReason)) {
      summary.skipped[outcome.skipReason] += 1;
    } else if (outcome?.statusCode === 429) {
      // Rate limited: a request went out in the last few minutes, so this one is not a first email.
      summary.skipped.already_sent += 1;
    } else {
      summary.failed += 1;
    }
  }
  return { ...summary, status: 'done' };
};

/**
 * Call only after the routing transaction committed (result.ok). Never throws: a failure is reported as
 * { status: 'failed' } and never changes the routing's own result.
 */
export const sendFirstEndorsementEmailsAfterCommit = async (event, { checkId = null, lossDraftId = null } = {}, deps = {}) => {
  try {
    return await runFirstEndorsementEmails({
      checkId,
      lossDraftId,
      event,
      withRead: (fn) => withIdentity(event, fn, deps),
      withWrite: (fn) => withIdentityWrite(event, fn, deps),
      send: deps.sendViaSesOrSink || deps.send,
      fetchImpl: deps.fetchImpl || deps.fetch,
      now: deps.now,
    });
  } catch {
    return { sent: 0, failed: 0, skipped: emptyFirstEmailSkips(), status: 'failed' };
  }
};

