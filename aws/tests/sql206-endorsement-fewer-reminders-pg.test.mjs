/**
 * SQL 206 (aws/workflows/sql/206_endorsement_fewer_reminders.sql) on PostgreSQL 16, applied by the non-superuser
 * checksops_admin login after SQL 193 and SQL 194. Owner 2026-12-21: "send fewer reminders" (days 1, 3, 7 and 14).
 *
 *   - run every morning, the job emails an unsigned payee on days 1, 3, 7 and 14 after the request and never again; the
 *     5th email writes escalation_needed; a slightly earlier run than the last one does not lose a day;
 *   - each wait starts exactly at 20, 44, 92 and 164 hours; 5 or more emails are never taken; a manual resend counts
 *     and restarts the wait; signed payees and deposited checks are not taken; the link days are still the check's;
 *   - the rows an earlier daily schedule left are untouched by the file; grants and owner kept; the file again is a no-op;
 *   - the file refuses (55000), changing nothing, without SQL 194's column or SQL 193's functions.
 *
 * Run: node --test aws/tests/sql206-endorsement-fewer-reminders-pg.test.mjs (needs PostgreSQL 16, a non-root user).
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { TENANT_A, pgSkipReason, releaseFixture } from './helpers/release-sql-pg.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = (name) => fs.readFileSync(path.join(ROOT, 'aws/workflows/sql', name), 'utf8');
const SQL193 = read('193_endorsement_daily_reminders.sql');
const SQL194 = read('194_review_fees_link_days_email_message.sql');
const SQL206 = read('206_endorsement_fewer_reminders.sql');

/** What SQL 193, SQL 194 and SQL 206 read beyond the release fixture (types as supabase/migrations created them), row security on. */
const SCHEMA = `
ALTER TABLE public.check_intake_items ADD COLUMN IF NOT EXISTS check_number text,
  ADD COLUMN IF NOT EXISTS carrier_name text, ADD COLUMN IF NOT EXISTS amount numeric(12,2);
CREATE TABLE public.check_endorsements (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), check_id uuid NOT NULL REFERENCES public.check_intake_items(id),
  tenant_id uuid, payee_name text NOT NULL, payee_type text NOT NULL DEFAULT 'other',
  status text NOT NULL DEFAULT 'pending', signed_at timestamptz, request_sent_at timestamptz,
  last_reminder_at timestamptz, reminder_count integer NOT NULL DEFAULT 0,
  token text UNIQUE DEFAULT gen_random_uuid()::text, token_expires_at timestamptz DEFAULT (now() + interval '30 days'),
  contact_email text, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE public.endorsement_audit_log (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), endorsement_id uuid NOT NULL, check_id uuid NOT NULL,
  event_type text NOT NULL, event_description text, event_data jsonb, actor_id uuid,
  created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE public.check_audit_log (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), check_id uuid NOT NULL, event_type text NOT NULL,
  event_description text, event_data jsonb DEFAULT '{}'::jsonb, actor_id uuid, tenant_id uuid,
  created_at timestamptz DEFAULT now());
ALTER TABLE public.check_endorsements ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.endorsement_audit_log ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.check_audit_log ENABLE ROW LEVEL SECURITY;
GRANT SELECT ON public.check_endorsements, public.endorsement_audit_log, public.check_audit_log TO checksops, authenticated;
`;

const NOW = '2027-03-01T15:00:00Z';
const hoursBefore = (h) => new Date(Date.parse(NOW) - h * 3600000).toISOString();
const hoursAfter = (h) => new Date(Date.parse(NOW) + h * 3600000).toISOString();
const id = (n) => `c2060000-0000-4000-8000-${String(n).padStart(12, '0')}`;

async function withPg(t, prefix, port, fn) {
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
  const fx = await releaseFixture(pg, prefix, port, { extra: [SCHEMA] });
  try {
    await fn(fx);
  } finally {
    await fx.close();
  }
}

async function runAsOwner(connectAs, text) {
  const owner = await connectAs('checksops_admin');
  try {
    await owner.query(text);
    return null;
  } catch (error) {
    return error;
  } finally {
    await owner.end();
  }
}

const claim = async (client, at) => (await client.query(
  'SELECT payee_name, reminder_number FROM public.aws_endorsement_reminders_claim($1::timestamptz, 50) ORDER BY payee_name',
  [at],
)).rows.map((r) => [r.payee_name, r.reminder_number]);
const finish = async (client, eid, sent = true, error = null) => (await client.query(
  'SELECT public.aws_endorsement_reminder_finish($1::uuid, $2, $3) AS r', [eid, sent, error])).rows[0].r;
const fnBodies = async (admin) => (await admin.query(`SELECT proname, prosrc FROM pg_catalog.pg_proc
  WHERE proname IN ('aws_endorsement_reminders_claim', 'aws_endorsement_reminder_finish') ORDER BY proname`)).rows;

test('PostgreSQL 16: SQL 206: reminders go out on days 1, 3, 7 and 14, then stop with one escalation', { timeout: 600000 }, async (t) => withPg(t, 'pg-sql206-', 31206, async ({ admin, connectAs }) => {
  for (const text of [SQL193, SQL194]) assert.equal(await runAsOwner(connectAs, text), null);
  await admin.query(`INSERT INTO public.check_intake_items (id, tenant_id, status, check_number, carrier_name, amount, endorsement_link_days) VALUES
      ('${id(1)}', '${TENANT_A}', 'endorsements_in_progress', '1001', 'State Farm', 1250.50, 45);
    INSERT INTO public.check_endorsements
      (id, check_id, tenant_id, payee_name, payee_type, status, request_sent_at, last_reminder_at, reminder_count, token, contact_email) VALUES
      ('${id(101)}', '${id(1)}', '${TENANT_A}', 'A', 'insured', 'sent', '${hoursBefore(0)}', '${hoursBefore(0)}', 1, 'tok-a', 'a@example.com');`);
  const rows = async () => (await admin.query('SELECT * FROM public.check_endorsements ORDER BY id')).rows;
  const before = await rows();
  assert.equal(await runAsOwner(connectAs, SQL206), null);
  assert.deepEqual(await rows(), before, 'the file changes no row');

  const api = await connectAs('checksops');
  try {
    // One run a morning for 40 days, every other one 10 minutes earlier than the last.
    const days = [];
    for (let day = 1; day <= 40; day += 1) {
      const at = hoursAfter(day * 24 - (day % 2 ? 1 / 6 : 0));
      const taken = await claim(api, at);
      if (taken.length) {
        days.push([day, taken[0][1]]);
        assert.equal(await finish(api, id(101)), 'auto_reminder_sent');
        const { exp } = (await admin.query(`SELECT token_expires_at AS exp FROM public.check_endorsements WHERE id = '${id(101)}'`)).rows[0];
        assert.equal(exp.toISOString(), new Date(Date.parse(at) + 45 * 86400000).toISOString(), 'the check\'s own link days');
      }
      assert.deepEqual(await claim(api, at), [], 'a second run the same morning takes nothing');
    }
    assert.deepEqual(days, [[1, 2], [3, 3], [7, 4], [14, 5]]);
    const audit = (await admin.query('SELECT event_type, event_description FROM public.endorsement_audit_log')).rows
      .map((r) => `${r.event_type}: ${r.event_description}`).sort();
    assert.deepEqual(audit, [
      'auto_reminder_sent: Automatic reminder #2 sent to A',
      'auto_reminder_sent: Automatic reminder #3 sent to A',
      'auto_reminder_sent: Automatic reminder #4 sent to A',
      'auto_reminder_sent: Automatic reminder #5 sent to A',
      'escalation_needed: A has not signed after 5 emails; automatic reminders stop here. Follow up by phone or resend.',
    ]);
    assert.deepEqual((await admin.query('SELECT event_type, count(*)::int AS n FROM public.check_audit_log GROUP BY 1 ORDER BY 1')).rows, [
      { event_type: 'endorsement_auto_reminder_sent', n: 4 }, { event_type: 'endorsement_escalation_needed', n: 1 },
    ]);
  } finally {
    await api.end();
  }
}));

test('PostgreSQL 16: SQL 206: each wait to the minute, the cap, a manual resend, SQL 193\'s other conditions, grants and a re-run', { timeout: 600000 }, async (t) => withPg(t, 'pg-sql206-edges-', 31306, async ({ admin, connectAs }) => {
  for (const text of [SQL193, SQL194, SQL206]) assert.equal(await runAsOwner(connectAs, text), null);
  await admin.query(`INSERT INTO public.check_intake_items (id, tenant_id, status, deposited_at) VALUES
      ('${id(1)}', '${TENANT_A}', 'endorsements_in_progress', NULL), ('${id(2)}', '${TENANT_A}', 'endorsements_in_progress', '${hoursBefore(1)}');`);
  let n = 100;
  const add = async (name, count, hours, over = {}) => {
    n += 1;
    await admin.query(`INSERT INTO public.check_endorsements
        (id, check_id, tenant_id, payee_name, payee_type, status, signed_at, request_sent_at, last_reminder_at, reminder_count, token, contact_email)
      VALUES ($1, $2, $3, $4, $5, 'sent', $6, $7, $8, $9, $10, 'p@example.com')`,
    [id(n), over.check || id(1), TENANT_A, name, over.type || 'insured', over.signed || null, over.requested || hoursBefore(hours),
      over.last === null ? null : hoursBefore(hours), count, `tok-${n}`]);
    return id(n);
  };
  const minute = 1 / 60;
  for (const [count, wait] of [[0, 20], [1, 20], [2, 44], [3, 92], [4, 164]]) {
    await add(`due ${count}`, count, wait);
    await add(`early ${count}`, count, wait - minute);
  }
  // No last email recorded: the request's own time counts.
  await add('due request only', 1, 20, { last: null });
  // Already past the new limit under the daily schedule: never again.
  for (const count of [5, 6, 29, 30]) await add(`capped ${count}`, count, 5000);
  await add('signed', 1, 500, { signed: hoursBefore(1) });
  await add('mortgage', 1, 500, { type: 'mortgage_company' });
  await add('deposited', 1, 500, { check: id(2) });
  // Resent by hand 30 hours ago as the 3rd email, though the request is weeks old: waits 92 hours from the resend.
  const resent = await add('resent', 3, 30, { requested: hoursBefore(600) });

  const api = await connectAs('checksops');
  try {
    assert.deepEqual(await claim(api, NOW), [['due 0', 1], ['due 1', 2], ['due 2', 3], ['due 3', 4], ['due 4', 5], ['due request only', 2]]);
    assert.deepEqual(await claim(api, NOW), []);
    assert.equal((await claim(api, hoursAfter(62 - minute))).some(([name]) => name === 'resent'), false);
    assert.deepEqual((await claim(api, hoursAfter(62))).filter(([name]) => name === 'resent'), [['resent', 4]]);
    // Failure is recorded; no escalation before the 5th email.
    assert.equal(await finish(api, resent, false, 'x'.repeat(400)), 'auto_reminder_failed');
    assert.equal(await finish(api, id(999)), 'not_found');
    const audit = (await admin.query('SELECT event_type, event_description, event_data FROM public.endorsement_audit_log')).rows;
    assert.equal(audit.length, 1);
    assert.equal(audit[0].event_description, 'Automatic reminder #4 failed for resent');
    assert.equal(audit[0].event_data.error.length, 300);
  } finally {
    await api.end();
  }

  const fns = (await admin.query(`SELECT p.proname, pg_catalog.pg_get_userbyid(p.proowner) AS owner,
      has_function_privilege('checksops', p.oid, 'EXECUTE') AS api, has_function_privilege('authenticated', p.oid, 'EXECUTE') AS auth,
      has_function_privilege('public', p.oid, 'EXECUTE') AS pub, p.prosecdef AS definer
    FROM pg_catalog.pg_proc p WHERE p.proname IN ('aws_endorsement_reminders_claim', 'aws_endorsement_reminder_finish')
    ORDER BY p.proname`)).rows;
  assert.deepEqual(fns, ['aws_endorsement_reminder_finish', 'aws_endorsement_reminders_claim'].map((proname) => (
    { proname, owner: 'checksops_admin', api: true, auth: false, pub: false, definer: true })));
  const bodies = await fnBodies(admin);
  assert.equal(await runAsOwner(connectAs, SQL206), null);
  assert.deepEqual(await fnBodies(admin), bodies);
}));

test('PostgreSQL 16: SQL 206 refuses, changing nothing, without SQL 193\'s functions or SQL 194\'s column', { timeout: 600000 }, async (t) => withPg(t, 'pg-sql206-refuse-', 31406, async ({ admin, connectAs }) => {
  const none = await runAsOwner(connectAs, SQL206);
  assert.equal(none?.code, '55000', none?.message);
  assert.equal(none.message, 'sql206_prerequisite_missing: check_intake_items.endorsement_link_days, '
    + 'function aws_endorsement_reminders_claim(timestamptz, integer) (SQL 194), function aws_endorsement_reminder_finish(uuid, boolean, text) (SQL 193)');
  assert.deepEqual(await fnBodies(admin), []);
  assert.equal(await runAsOwner(connectAs, SQL193), null);
  const old = await fnBodies(admin);
  const missing = await runAsOwner(connectAs, SQL206);
  assert.equal(missing?.message, 'sql206_prerequisite_missing: check_intake_items.endorsement_link_days');
  assert.deepEqual(await fnBodies(admin), old);
  assert.equal(await runAsOwner(connectAs, SQL194), null);
  assert.equal(await runAsOwner(connectAs, SQL206), null);
}));
