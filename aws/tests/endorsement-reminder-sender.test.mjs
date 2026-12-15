/**
 * Daily endorsement reminders (aws/functions/api/endorsement-reminder-sender.mjs, the 'endorsement-reminders' scheduler
 * job). No network and no database: the mailer is injected, Postgres is a fake client that answers SQL 193's claim and
 * finish functions and SQL 170's aws_endorsement_email_sent.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  ENDORSEMENT_REMINDER_BATCH,
  ENDORSEMENT_REMINDER_JOB,
  handleEndorsementReminderJob,
  endorsementReminderSubject,
  isEndorsementReminderInvocation,
  preloadedBrandingClient,
  runEndorsementReminders,
} from '../functions/api/endorsement-reminder-sender.mjs';
import { endorsementRequestSubject } from '../functions/api/check-endorsement.mjs';
import { resolveEmailBranding } from '../functions/api/email-branding.mjs';
import { SCHEDULER_DIRECT_JOBS } from '../functions/api/scheduled.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TENANT = '11111111-1111-4111-8111-111111111111';
const BRANDING = { tenant: { name: 'Alpha Roofing', is_system_tenant: false }, settings: {} };

const due = (n, extra = {}) => ({
  endorsement_id: `e0000000-0000-4000-8000-${String(n).padStart(12, '0')}`,
  check_id: 'c0000000-0000-4000-8000-000000000001',
  tenant_id: TENANT,
  payee_name: `Payee ${n}`,
  contact_email: `payee${n}@example.com`,
  token: `tok-${n}`,
  reminder_number: 2,
  check_number: '1001',
  carrier_name: 'State Farm',
  amount: '1250.50',
  branding: BRANDING,
  ...extra,
});

/** Fake pg client: the claim hands out `rows` in batches of its limit; finish and tracking are recorded. */
function fakeClient(rows, { failFinish = false, messages = null } = {}) {
  const queue = [...rows];
  const calls = { claims: [], finish: [], tracked: [], messages: [], other: [] };
  return {
    calls,
    async query(sql, params) {
      if (sql.includes('aws_endorsement_reminders_claim')) {
        calls.claims.push(params);
        return { rows: queue.splice(0, params[1]) };
      }
      if (sql.includes('aws_endorsement_reminder_messages')) {
        // SQL 194's messages function; before SQL 194 it is missing (messages null).
        calls.messages.push(params);
        if (!messages) throw new Error('function public.aws_endorsement_reminder_messages(uuid[]) does not exist');
        return { rows: params[0].filter((id) => messages[id]).map((id) => ({ endorsement_id: id, email_message: messages[id] })) };
      }
      if (sql.includes('aws_endorsement_reminder_finish')) {
        if (failFinish) throw new Error('finish down');
        calls.finish.push(params);
        return { rows: [{ r: params[1] ? 'auto_reminder_sent' : 'auto_reminder_failed' }] };
      }
      if (sql.includes('aws_endorsement_email_sent')) {
        calls.tracked.push(params);
        return { rows: [{ tracked: true }] };
      }
      if (/SAVEPOINT/.test(sql)) throw new Error('not in a transaction');
      calls.other.push(sql);
      throw new Error(`unexpected query ${sql}`);
    },
  };
}

const okSend = (log) => async (message) => {
  log.push(message);
  return { ok: true, mode: 'resend', messageId: `msg-${log.length}`, deliveredCount: 1, results: [] };
};

const withEnv = async (vars, fn) => {
  const saved = {};
  for (const [k, v] of Object.entries(vars)) { saved[k] = process.env[k]; if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  try { return await fn(); } finally {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
};

test('one run: every due payee gets the signing email marked as a reminder, from their company, with their link; outcomes recorded; no address or token in the result', async () => {
  const client = fakeClient([due(1), due(2, { branding: { tenant: {}, settings: {} }, tenant_id: null })]);
  const sent = [];
  const result = await withEnv({ APP_PUBLIC_URL: 'https://checksops.com/' }, () => runEndorsementReminders({ client, deps: { send: okSend(sent) } }));
  assert.deepEqual(
    { claimed: result.claimed, sent: result.sent, failed: result.failed, tracked: result.tracked, stopped: result.stopped },
    { claimed: 2, sent: 2, failed: 0, tracked: 2, stopped: null },
  );
  assert.doesNotMatch(JSON.stringify(result), /example\.com|tok-/);
  assert.equal(sent[0].to, 'payee1@example.com');
  assert.equal(sent[0].subject, 'Reminder: Alpha Roofing received a Check from State Farm for your Claim - Your Signature is Required - Payee 1');
  assert.equal(sent[0].subject, endorsementReminderSubject({ companyName: 'Alpha Roofing', carrier: 'State Farm', payeeName: 'Payee 1' }));
  assert.match(sent[0].html, /https:\/\/checksops\.com\/endorse\?token=tok-1/);
  assert.match(sent[0].html, /check #1001/);
  // A payee whose company has no branding gets the platform's name, as a manual send would.
  assert.match(sent[1].subject, /^Reminder: ChecksOps( Staging)? received a Check/);
  assert.deepEqual(client.calls.finish, [[due(1).endorsement_id, true, null], [due(2).endorsement_id, true, null]]);
  assert.deepEqual(client.calls.tracked, [[due(1).endorsement_id, 'msg-1'], [due(2).endorsement_id, 'msg-2']]);
  // The first request's subject is unchanged.
  assert.equal(endorsementRequestSubject({ companyName: 'Alpha Roofing', carrier: 'State Farm', payeeName: 'Payee 1' }),
    'Alpha Roofing received a Check from State Farm for your Claim - Your Signature is Required - Payee 1');
});

test('SQL 194: a reminder carries the message the company saved for that payee (escaped); without one, or before SQL 194, the standard email', async () => {
  const withMessage = due(1);
  const messages = { [withMessage.endorsement_id]: '  Please sign <today>, the bank closes Friday.  ' };
  for (const [opts, expectMessage] of [[{ messages }, true], [{}, false]]) {
    const client = fakeClient([withMessage, due(2)], opts);
    const sent = [];
    const result = await runEndorsementReminders({ client, deps: { send: okSend(sent) } });
    assert.equal(result.sent, 2);
    assert.deepEqual(client.calls.messages, [[[withMessage.endorsement_id, due(2).endorsement_id]]]);
    assert.deepEqual(client.calls.other, []);
    if (expectMessage) {
      assert.match(sent[0].html, /Message from Alpha Roofing: Please sign &lt;today&gt;, the bank closes Friday\./);
      assert.match(sent[0].text, /Message from Alpha Roofing: Please sign <today>, the bank closes Friday\./);
    } else {
      assert.doesNotMatch(sent[0].html, /Message from/);
    }
    assert.doesNotMatch(sent[1].html, /Message from/);
    assert.doesNotMatch(sent[1].text || '', /null/);
  }
});

test('a failed email is recorded as failed with its error and never stops the others; a failed bookkeeping call never undoes a sent email', async () => {
  const client = fakeClient([due(1), due(2), due(3)]);
  const sent = [];
  const send = async (message) => {
    if (message.to === 'payee2@example.com') return { ok: false, error: 'Resend 422 invalid address' };
    return okSend(sent)(message);
  };
  const result = await runEndorsementReminders({ client, deps: { send } });
  assert.deepEqual([result.sent, result.failed], [2, 1]);
  assert.deepEqual(client.calls.finish.map((p) => [p[1], p[2]]), [[true, null], [false, 'Resend 422 invalid address'], [true, null]]);

  const down = fakeClient([due(4)], { failFinish: true });
  const r2 = await runEndorsementReminders({ client: down, deps: { send: okSend([]) } });
  assert.deepEqual([r2.ok, r2.sent, r2.failed], [true, 1, 0]);
});

test('small batches until none is due or the run limit is reached; no new batch after the deadline; what was claimed past the hard stop is recorded unsent', async () => {
  const rows = Array.from({ length: 12 }, (_, i) => due(i + 1));
  const client = fakeClient(rows);
  const result = await runEndorsementReminders({ client, deps: { send: okSend([]) } });
  assert.deepEqual(client.calls.claims.map((p) => p[1]), [ENDORSEMENT_REMINDER_BATCH, ENDORSEMENT_REMINDER_BATCH, ENDORSEMENT_REMINDER_BATCH, ENDORSEMENT_REMINDER_BATCH]);
  assert.deepEqual([result.claimed, result.sent], [12, 12]);

  const limited = fakeClient(rows);
  assert.equal((await runEndorsementReminders({ client: limited, deps: { send: okSend([]) }, limit: 7 })).claimed, 7);
  assert.deepEqual(limited.calls.claims.map((p) => p[1]), [5, 2]);

  // Time moves 10 seconds per call of now(): the first batch is claimed, then the run is past its deadline.
  let t = 0;
  const slow = fakeClient(rows);
  const r = await runEndorsementReminders({ client: slow, deps: { send: okSend([]), now: () => { t += 10000; return t; } }, deadlineMs: 15000, hardStopMs: 35000 });
  assert.equal(slow.calls.claims.length, 1);
  assert.equal(r.stopped, 'deadline');
  assert.ok(r.failed > 0);
  assert.ok(slow.calls.finish.some((p) => p[1] === false && p[2] === 'sender_stopped:deadline'));
  assert.equal(r.sent + r.failed, r.claimed);
});

test('the job is off by default and opens no database; on, it runs with a write connection', async () => {
  let dbOpened = 0;
  const createClient = () => { dbOpened += 1; return fakeClient([]); };
  const base = { checksops_scheduler: 'eventbridge-scheduler', job: ENDORSEMENT_REMINDER_JOB };
  await withEnv({ AWS_ENDORSEMENT_REMINDERS_ENABLED: undefined }, async () => {
    const r = await handleEndorsementReminderJob(base, { createClient });
    assert.deepEqual([r.ok, r.statusCode, r.error, r.queueTouched], [false, 403, 'endorsement_reminders_disabled', false]);
  });
  await withEnv({ AWS_ENDORSEMENT_REMINDERS_ENABLED: 'yes' }, async () => {
    assert.equal((await handleEndorsementReminderJob(base, { createClient })).error, 'endorsement_reminders_disabled');
  });
  assert.equal(dbOpened, 0);
  await withEnv({ AWS_ENDORSEMENT_REMINDERS_ENABLED: 'true' }, async () => {
    const r = await handleEndorsementReminderJob(base, { createClient });
    assert.deepEqual([r.ok, r.claimed, dbOpened], [true, 0, 1]);
    const broken = await handleEndorsementReminderJob(base, { createClient: () => ({ async query() { throw new Error('db down'); } }) });
    assert.deepEqual([broken.ok, broken.statusCode, broken.error], [false, 503, 'endorsement_reminders_failed']);
  });
});

test('branding: the claim\'s rows answer resolveEmailBranding\'s two reads; nothing else is answered', async () => {
  const client = preloadedBrandingClient({ tenant: { name: 'Alpha Roofing', is_system_tenant: false }, settings: { reply_to: 'office@alpha.example' } });
  const b = await resolveEmailBranding(client, { tenantId: TENANT });
  assert.equal(b.companySubtitle, 'Alpha Roofing');
  assert.equal(b.replyTo, 'office@alpha.example');
  await assert.rejects(client.query('SELECT 1 FROM public.check_endorsements'), /preloaded_branding_only/);
  const empty = await resolveEmailBranding(preloadedBrandingClient(null), { tenantId: TENANT });
  assert.equal(empty.companySubtitle, null);
});

test('routing: index.mjs sends only a scheduler-direct endorsement-reminders event to the job; scheduled.mjs is unchanged', async () => {
  assert.deepEqual([...SCHEDULER_DIRECT_JOBS], ['checkalt-poll-deposits']);
  const event = { checksops_scheduler: 'eventbridge-scheduler', job: 'endorsement-reminders', rawPath: '/scheduled/endorsement-reminders', requestContext: { http: { method: 'POST' } } };
  assert.equal(isEndorsementReminderInvocation(event), true);
  for (const forged of [
    { ...event, headers: {} },
    { ...event, version: '2.0' },
    { ...event, routeKey: 'POST /scheduled/endorsement-reminders' },
    { ...event, body: '{}' },
    { ...event, requestContext: { ...event.requestContext, apiId: 'x' } },
    { ...event, job: 'push-send' },
    { ...event, checksops_scheduler: 'other' },
    { ...event, rawPath: '/scheduled/push-send' },
    null,
    [],
  ]) assert.equal(isEndorsementReminderInvocation(forged), false, JSON.stringify(forged));
  const index = fs.readFileSync(path.join(ROOT, 'functions/api/index.mjs'), 'utf8');
  const hook = index.indexOf("if (path === '/scheduled/endorsement-reminders')");
  assert.ok(hook > 0 && hook < index.indexOf("if (path.startsWith('/scheduled'))"));
  const { handler } = await import('../functions/api/index.mjs');
  await withEnv({ AWS_ENDORSEMENT_REMINDERS_ENABLED: undefined }, async () => {
    const res = await handler(event);
    assert.equal(res.statusCode, 403);
    assert.equal(JSON.parse(res.body).error, 'endorsement_reminders_disabled');
  });
});

test('module: existing helpers only, no logging, no direct table writes', () => {
  const src = fs.readFileSync(path.join(ROOT, 'functions/api/endorsement-reminder-sender.mjs'), 'utf8');
  assert.deepEqual([...src.matchAll(/^} from '([^']+)';$|^import .* from '([^']+)';$/gm)].map((m) => m[1] || m[2]).sort(),
    ['./check-endorsement.mjs', './data.mjs', './db-health.mjs', './email-branding.mjs', './email-templates.mjs', './email.mjs',
      './endorsement-parity.mjs', './secrets.mjs', 'pg']);
  assert.doesNotMatch(src, /console\.|fetch\(/);
  assert.doesNotMatch(src, /INSERT INTO|DELETE FROM|UPDATE public/);
  assert.match(src, /aws_endorsement_reminders_claim\(\$1::timestamptz, \$2\)/);
  assert.match(src, /aws_endorsement_reminder_messages\(\$1::uuid\[\]\)/);
});

test('the staging and production schedules (ops/endorsement-reminders-schedule.md) send an event the job accepts, routed by index.mjs', () => {
  for (const env of ['staging', 'production']) {
    const template = fs.readFileSync(path.join(ROOT, env, 'endorsement-reminders-schedule.yaml'), 'utf8');
    const event = JSON.parse(template.match(/^\s+Input: '(\{.*\})'$/m)[1]);
    assert.equal(isEndorsementReminderInvocation(event), true, env);
    assert.equal(event.job, ENDORSEMENT_REMINDER_JOB);
    assert.match(template, /ScheduleExpressionTimezone: America\/New_York\n/);
  }
  const index = fs.readFileSync(path.join(ROOT, 'functions/api/index.mjs'), 'utf8');
  const hook = index.indexOf("if (path === '/scheduled/endorsement-reminders')");
  assert.ok(hook > 0 && hook < index.indexOf("if (path.startsWith('/scheduled'))"));
  assert.match(index.slice(hook, hook + 400), /if \(isEndorsementReminderInvocation\(event\)\) \{/);
});
