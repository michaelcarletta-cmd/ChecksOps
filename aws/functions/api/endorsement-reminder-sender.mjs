/**
 * Daily endorsement reminders: emails every payee who was sent a signing request and has not signed, once a day, until
 * they sign (owner 2026-12-14: "emails automatically go out and resend daily"). Replaces the Supabase job
 * endorsement-reminders, which stopped when Supabase was shut down on 2026-11-06.
 *
 * Runs as the scheduled job 'endorsement-reminders' (EventBridge Scheduler invoking the API Lambda directly,
 * isEndorsementReminderInvocation below, routed by index.mjs), once a day:
 *   1. aws_endorsement_reminders_claim(now, limit) (SQL 193): the endorsements due a reminder, each already stamped
 *      (last_reminder_at, reminder_count + 1, link kept 30 more days) so no run can send it twice, with the company's
 *      email branding (row security hides it from a caller with no signed-in user);
 *   2. one email per endorsement: the signing request's email (template endorsement-request) and link, its subject
 *      marked "Reminder:", from the company as the first request was, through the same mailers and delivery check as
 *      check-endorsement.mjs (which this file only imports from: it is an overlay member and does not change);
 *   3. aws_endorsement_reminder_finish(id, sent, error) records the outcome (and escalation_needed after the 30th email);
 *   4. aws_endorsement_email_sent(id, message id) (SQL 170) so delivery and bounce reports reach the payee's row.
 * The SQL functions are SECURITY DEFINER with EXECUTE for checksops only, so the job needs no actor. Each call commits on
 * its own (no surrounding transaction).
 *
 * Off unless AWS_ENDORSEMENT_REMINDERS_ENABLED is 'true': then it claims nothing and changes nothing. It never moves
 * money, never changes a check's status and never signs anything. Results carry counts only: never an address or a token.
 */
import pg from 'pg';
import { parseBody, ignoredSpoof } from './data.mjs';
import { loadDatabaseCredentials } from './secrets.mjs';
import { buildWriteClientConfig, sanitizePublicError } from './db-health.mjs';
import { resolveEmailBranding } from './email-branding.mjs';
import { sendViaSesOrSink } from './email.mjs';
import { renderTransactionalTemplate } from './email-templates.mjs';
import {
  endorsementFromAddress,
  endorsementResendEnabled,
  isSuccessfulEndorsementDelivery,
  sendViaResend,
} from './endorsement-parity.mjs';
import { endorsementRequestSubject, formatEmailAmount, recordEndorsementEmailSent } from './check-endorsement.mjs';

const { Client } = pg;

export const ENDORSEMENT_REMINDER_JOB = 'endorsement-reminders';
/** Endorsements taken per claim: a small batch, so what is claimed (and stamped) is sent within the run. */
export const ENDORSEMENT_REMINDER_BATCH = 5;
/** At most this many in one run. */
export const ENDORSEMENT_REMINDER_DEFAULT_LIMIT = 100;
/** No new batch is claimed after this (the API Lambda's timeout is 29 seconds). */
export const ENDORSEMENT_REMINDER_DEADLINE_MS = 18000;
/** A claimed reminder not yet sent by this time is recorded as failed (stamped: it waits for the next day). */
export const ENDORSEMENT_REMINDER_HARD_STOP_MS = 25000;

/**
 * EventBridge Scheduler invoking the Lambda directly for this job (IAM-authorized lambda:InvokeFunction, no shared
 * secret), the same shape push-sender.mjs isPushSendInvocation accepts. An HTTP API request can never look like this:
 * API Gateway builds the event itself (version, routeKey, headers, requestContext.apiId / requestId / domainName) and a
 * caller cannot add top-level fields.
 */
export const isEndorsementReminderInvocation = (event) => {
  if (!event || typeof event !== 'object' || Array.isArray(event)) return false;
  if (event.checksops_scheduler !== 'eventbridge-scheduler' || event.job !== ENDORSEMENT_REMINDER_JOB) return false;
  if (event.version !== undefined || event.routeKey !== undefined || event.headers !== undefined) return false;
  if (event.httpMethod !== undefined || event.body !== undefined || event.isBase64Encoded !== undefined) return false;
  if (event.rawPath !== `/scheduled/${ENDORSEMENT_REMINDER_JOB}`) return false;
  const ctx = event.requestContext;
  if (ctx && (ctx.apiId !== undefined || ctx.requestId !== undefined || ctx.domainName !== undefined
    || ctx.accountId !== undefined || ctx.stage !== undefined)) return false;
  return true;
};

export const endorsementRemindersEnabled = () => (
  String(process.env.AWS_ENDORSEMENT_REMINDERS_ENABLED || '').trim().toLowerCase() === 'true'
);

const UNTOUCHED = Object.freeze({ claimed: 0, sent: 0, failed: 0, queueTouched: false });

const clampLimit = (value) => {
  const n = Number.parseInt(value, 10);
  return Number.isFinite(n) ? Math.min(Math.max(n, 1), 200) : ENDORSEMENT_REMINDER_DEFAULT_LIMIT;
};

const CLAIM_SQL = `SELECT endorsement_id, check_id, tenant_id, payee_name, contact_email, token, reminder_number,
            check_number, carrier_name, amount, branding
       FROM public.aws_endorsement_reminders_claim($1::timestamptz, $2)`;
const MESSAGES_SQL = 'SELECT endorsement_id, email_message FROM public.aws_endorsement_reminder_messages($1::uuid[])';

/** The signing page's base URL, read as check-endorsement.mjs reads it. */
export const reminderAppUrl = () => String(
  process.env.APP_PUBLIC_URL || process.env.SIGN_BASE_URL || 'https://staging.checksops.com',
).replace(/\/$/, '');

/** The subject of a reminder: the request's subject (check-endorsement.mjs), marked as a reminder. */
export const endorsementReminderSubject = (fields = {}) => `Reminder: ${endorsementRequestSubject(fields)}`;

/**
 * resolveEmailBranding reads public.tenants and public.tenant_email_settings through the client it is given; row security
 * hides both from this job. This client answers those two reads with the rows SQL 193's claim returned, and nothing else.
 */
export const preloadedBrandingClient = (branding = {}) => {
  const tenant = branding && typeof branding.tenant === 'object' && branding.tenant ? branding.tenant : null;
  const settings = branding && typeof branding.settings === 'object' && branding.settings ? branding.settings : null;
  return {
    async query(sql) {
      const text = String(sql);
      if (/FROM public\.tenant_email_settings\b/.test(text)) return { rows: settings ? [settings] : [] };
      if (/FROM public\.tenants\b/.test(text)) return { rows: tenant ? [tenant] : [] };
      throw new Error('preloaded_branding_only');
    },
  };
};

/** The branding the endorsement-request template and mailer read, built as check-endorsement.mjs builds it. */
export const reminderBranding = (resolved = {}) => ({
  company_name: resolved.companySubtitle || resolved.companyName || null,
  company_email: resolved.replyTo || null,
  from: resolved.from,
  usingCustomFrom: resolved.usingCustomFrom === true,
  replyTo: resolved.replyTo,
  primaryColor: resolved.primaryColor,
  logoUrl: resolved.logoUrl,
  companySubtitle: resolved.companySubtitle,
});

/** One reminder email; throws when it was not delivered (isSuccessfulEndorsementDelivery). */
export const sendReminderEmail = async ({ row, branding, send, fetchImpl, customMessage = null }) => {
  const useResend = !send && endorsementResendEnabled();
  const mailer = send || (useResend ? sendViaResend : sendViaSesOrSink);
  const rendered = renderTransactionalTemplate('endorsement-request', {
    customMessage,
    payeeName: row.payee_name,
    checkNumber: row.check_number || 'N/A',
    carrier: row.carrier_name || 'Unknown',
    amount: formatEmailAmount(row.amount),
    endorseUrl: `${reminderAppUrl()}/endorse?token=${encodeURIComponent(row.token)}`,
    companyName: branding.company_name || 'ChecksOps',
    branding,
  });
  const result = await mailer({
    to: row.contact_email,
    subject: endorsementReminderSubject({ companyName: branding.company_name, carrier: row.carrier_name, payeeName: row.payee_name }),
    html: rendered.html,
    text: rendered.text,
    from: endorsementFromAddress(branding),
    replyTo: branding.replyTo || branding.company_email || null,
    headers: {
      'X-Entity-Ref-ID': String(row.endorsement_id),
      'X-Endorsement-Payee': String(row.payee_name || ''),
    },
    fetchImpl,
  });
  if (!isSuccessfulEndorsementDelivery(result, { injected: Boolean(send) })) {
    throw new Error(result?.error || 'Email delivery failed');
  }
  return result;
};

/**
 * SQL 194: the message the company wrote for each endorsement taken (aws_endorsement_reminder_messages, which only
 * checksops may run), so a reminder carries the same words as the last manual send. Best effort: before SQL 194 the
 * function is missing and every reminder is the standard email. The job's client is not in a transaction, so a failed
 * call aborts nothing.
 */
export const reminderMessages = async (client, ids) => {
  const out = new Map();
  if (!ids.length) return out;
  try {
    const rows = (await client.query(MESSAGES_SQL, [ids])).rows || [];
    for (const r of rows) {
      if (typeof r.email_message === 'string' && r.email_message.trim()) out.set(r.endorsement_id, r.email_message.trim());
    }
  } catch { /* the standard email */ }
  return out;
};

/**
 * One run on a connected client. deps.send replaces the mailer (tests); deps.now replaces Date.now.
 */
export async function runEndorsementReminders({
  client, deps = {}, limit = ENDORSEMENT_REMINDER_DEFAULT_LIMIT,
  deadlineMs = ENDORSEMENT_REMINDER_DEADLINE_MS, hardStopMs = ENDORSEMENT_REMINDER_HARD_STOP_MS,
} = {}) {
  const now = typeof deps.now === 'function' ? deps.now : Date.now;
  const started = now();
  const max = clampLimit(limit);
  const summary = {
    ok: true,
    statusCode: 200,
    job: ENDORSEMENT_REMINDER_JOB,
    claimed: 0,
    sent: 0,
    failed: 0,
    tracked: 0,
    stopped: null,
    queueTouched: false,
  };

  // Small batches until none is due, the run's limit is reached or its time is up. The claim stamps what it returns,
  // so a later run (the same morning) takes only what this one did not reach.
  while (summary.claimed < max) {
    if (now() - started > deadlineMs) {
      summary.stopped = 'deadline';
      break;
    }
    const batch = (await client.query(CLAIM_SQL, [
      new Date(now()).toISOString(),
      Math.min(ENDORSEMENT_REMINDER_BATCH, max - summary.claimed),
    ])).rows;
    if (!batch.length) break;
    summary.claimed += batch.length;
    summary.queueTouched = true;
    const messages = await reminderMessages(client, batch.map((row) => row.endorsement_id));

    for (const row of batch) {
      let sent = false;
      let error = null;
      let sendResult = null;
      if (now() - started > hardStopMs) {
        error = 'sender_stopped:deadline';
        summary.stopped = 'deadline';
      } else {
        try {
          const resolved = await resolveEmailBranding(preloadedBrandingClient(row.branding), { tenantId: row.tenant_id });
          sendResult = await sendReminderEmail({
            row, branding: reminderBranding(resolved), send: deps.send, fetchImpl: deps.fetchImpl,
            customMessage: messages.get(row.endorsement_id) || null,
          });
          sent = true;
        } catch (e) {
          error = String(e?.message || e || 'send_failed').slice(0, 300);
        }
      }
      if (sent) summary.sent += 1;
      else summary.failed += 1;
      // A failed bookkeeping call never undoes an email that went out, and no run resends it (the claim stamped it).
      try {
        await client.query('SELECT public.aws_endorsement_reminder_finish($1::uuid, $2, $3) AS r', [row.endorsement_id, sent, error]);
      } catch { /* not retried */ }
      if (sent && await recordEndorsementEmailSent(client, row.endorsement_id, sendResult)) summary.tracked += 1;
    }
    if (summary.stopped) break;
  }
  return summary;
}

export async function handleEndorsementReminderJob(event, deps = {}) {
  const body = parseBody(event);
  const spoof = ignoredSpoof(event, body);
  if (!endorsementRemindersEnabled()) {
    return { ok: false, statusCode: 403, error: 'endorsement_reminders_disabled', job: ENDORSEMENT_REMINDER_JOB, ...UNTOUCHED, spoofFieldsIgnored: spoof };
  }
  const createClient = deps.createClient || ((config) => new Client(config));
  const loadCredentials = deps.loadDatabaseCredentials || loadDatabaseCredentials;
  let client;
  try {
    client = deps.createClient
      ? createClient({})
      : createClient(buildWriteClientConfig(await loadCredentials(), { queryTimeoutMillis: 15000 }));
    if (client.connect) await client.connect();
    const result = await runEndorsementReminders({ client, deps, limit: event?.limit ?? body.limit });
    return { ...result, spoofFieldsIgnored: spoof };
  } catch (error) {
    return {
      ok: false,
      statusCode: 503,
      error: 'endorsement_reminders_failed',
      message: sanitizePublicError(error),
      job: ENDORSEMENT_REMINDER_JOB,
      spoofFieldsIgnored: spoof,
    };
  } finally {
    if (client?.end) {
      try { await client.end(); } catch { /* ignore */ }
    }
  }
}
