/**
 * SQL 193 (aws/workflows/sql/193_endorsement_daily_reminders.sql) on PostgreSQL 16, applied by the non-superuser
 * checksops_admin login. Owner 2026-12-14: once a check's endorsement request is sent, the payee is emailed again every
 * day until they sign.
 *
 *   - aws_endorsement_reminders_claim(now, limit) takes only sent, unsigned, non-mortgage endorsements with an email and a
 *     token, whose last email is 20+ hours old, with fewer than 30 emails sent and a check still waiting; it stamps each
 *     (last_reminder_at, reminder_count + 1, link kept 30 more days) so a second run the same day takes nothing;
 *   - aws_endorsement_reminder_finish records sent / failed (with the error) and escalation_needed after the 30th email;
 *   - checksops may run both, authenticated may not; both keep their owner; the file again is a no-op;
 *   - the file refuses (55000), changing nothing, without a column it reads.
 *
 * Run: node --test aws/tests/sql193-endorsement-daily-reminders-pg.test.mjs (needs PostgreSQL 16, a non-root user).
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { TENANT_A, pgSkipReason, releaseFixture } from './helpers/release-sql-pg.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '../..');
const SQL193 = fs.readFileSync(path.join(ROOT, 'aws/workflows/sql/193_endorsement_daily_reminders.sql'), 'utf8');

/** What SQL 193 reads beyond the release fixture (types as supabase/migrations created them), row security on. */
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
const id = (n) => `c1930000-0000-4000-8000-${String(n).padStart(12, '0')}`;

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

const claim = async (client, at, limit = 50) => (await client.query(
  `SELECT endorsement_id::text AS id, payee_name, contact_email, token, reminder_number, check_number, carrier_name,
          amount::text AS amount, tenant_id::text AS tenant, branding
     FROM public.aws_endorsement_reminders_claim($1::timestamptz, $2) ORDER BY payee_name`,
  [at, limit],
)).rows;

test('PostgreSQL 16: SQL 193: the daily reminder job takes each waiting payee once a day, keeps the link working, stops after 30 emails and records every outcome', { timeout: 600000 }, async (t) => withPg(t, 'pg-sql193-', 63193, async ({ admin, connectAs }) => {
  assert.equal(await runAsOwner(connectAs, SQL193), null);

  await admin.query(`INSERT INTO public.check_intake_items (id, tenant_id, status, check_number, carrier_name, amount, deposited_at) VALUES
      ('${id(1)}', '${TENANT_A}', 'endorsements_in_progress', '1001', 'State Farm', 1250.50, NULL),
      ('${id(2)}', '${TENANT_A}', 'approved_for_deposit', '1002', 'Allstate', 10, NULL),
      ('${id(3)}', '${TENANT_A}', 'endorsements_in_progress', '1003', 'Allstate', 10, '${hoursBefore(1)}'),
      ('${id(4)}', '${TENANT_A}', NULL, '1004', 'USAA', 20, NULL);
    INSERT INTO public.check_endorsements
      (id, check_id, tenant_id, payee_name, payee_type, status, signed_at, request_sent_at, last_reminder_at, reminder_count,
       token, token_expires_at, contact_email) VALUES
      ('${id(101)}', '${id(1)}', NULL, 'A Due', 'insured', 'sent', NULL, '${hoursBefore(48)}', NULL, 1, 'tok-a', '${hoursAfter(1)}', ' a@example.com '),
      ('${id(102)}', '${id(1)}', '${TENANT_A}', 'B Too Soon', 'insured', 'sent', NULL, '${hoursBefore(10)}', NULL, 1, 'tok-b', NULL, 'b@example.com'),
      ('${id(103)}', '${id(1)}', '${TENANT_A}', 'C Signed', 'insured', 'sent', '${hoursBefore(2)}', '${hoursBefore(48)}', NULL, 1, 'tok-c', NULL, 'c@example.com'),
      ('${id(104)}', '${id(1)}', '${TENANT_A}', 'D Mortgage', 'mortgage_company', 'sent', NULL, '${hoursBefore(48)}', NULL, 1, 'tok-d', NULL, 'd@example.com'),
      ('${id(105)}', '${id(1)}', '${TENANT_A}', 'E No Email', 'insured', 'sent', NULL, '${hoursBefore(48)}', NULL, 1, 'tok-e', NULL, '  '),
      ('${id(106)}', '${id(1)}', '${TENANT_A}', 'F Pending', 'insured', 'pending', NULL, NULL, NULL, 0, 'tok-f', NULL, 'f@example.com'),
      ('${id(107)}', '${id(2)}', '${TENANT_A}', 'G Approved Check', 'insured', 'sent', NULL, '${hoursBefore(48)}', NULL, 1, 'tok-g', NULL, 'g@example.com'),
      ('${id(108)}', '${id(3)}', '${TENANT_A}', 'H Deposited Check', 'insured', 'sent', NULL, '${hoursBefore(48)}', NULL, 1, 'tok-h', NULL, 'h@example.com'),
      ('${id(109)}', '${id(4)}', '${TENANT_A}', 'I Last One', 'contractor', 'sent', NULL, '${hoursBefore(800)}', '${hoursBefore(21)}', 29, 'tok-i', '${hoursAfter(1000)}', 'i@example.com'),
      ('${id(110)}', '${id(4)}', '${TENANT_A}', 'J Capped', 'insured', 'sent', NULL, '${hoursBefore(900)}', '${hoursBefore(30)}', 30, 'tok-j', NULL, 'j@example.com'),
      ('${id(111)}', '${id(4)}', '${TENANT_A}', 'K No Token', 'insured', 'sent', NULL, '${hoursBefore(48)}', NULL, 1, NULL, NULL, 'k@example.com');`);

  await admin.query(`UPDATE public.tenants SET name = 'Tenant A' WHERE id = '${TENANT_A}';
    INSERT INTO public.tenant_email_settings (tenant_id, from_name) VALUES ('${TENANT_A}', 'Alpha Roofing');
    ALTER TABLE public.tenant_email_settings ENABLE ROW LEVEL SECURITY;`);

  const api = await connectAs('checksops');
  try {
    // The job (as checksops) takes the two due payees only, with what the email needs and the company's branding,
    // which checksops cannot read itself under row security.
    assert.equal((await api.query('SELECT count(*)::int AS n FROM public.tenant_email_settings')).rows[0].n, 0);
    const first = (await claim(api, NOW)).map((r) => {
      assert.deepEqual(r.branding, { tenant: { name: 'Tenant A' }, settings: { from_name: 'Alpha Roofing' } });
      const { branding, ...rest } = r;
      return rest;
    });
    assert.deepEqual(first, [
      { id: id(101), payee_name: 'A Due', contact_email: 'a@example.com', token: 'tok-a', reminder_number: 2,
        check_number: '1001', carrier_name: 'State Farm', amount: '1250.50', tenant: TENANT_A },
      { id: id(109), payee_name: 'I Last One', contact_email: 'i@example.com', token: 'tok-i', reminder_number: 30,
        check_number: '1004', carrier_name: 'USAA', amount: '20.00', tenant: TENANT_A },
    ]);
    const stamped = (await admin.query(`SELECT id::text, reminder_count, last_reminder_at = $1::timestamptz AS at_now,
        token_expires_at AS exp, token FROM public.check_endorsements WHERE id IN ('${id(101)}', '${id(109)}') ORDER BY id`, [NOW])).rows;
    assert.deepEqual(stamped.map((r) => [r.id, r.reminder_count, r.at_now, r.token]),
      [[id(101), 2, true, 'tok-a'], [id(109), 30, true, 'tok-i']]);
    // A's link (about to expire) now works 30 more days; I's later expiry is kept.
    assert.equal(stamped[0].exp.toISOString(), hoursAfter(720));
    assert.equal(stamped[1].exp.toISOString(), hoursAfter(1000));

    // The same run again, or one 9 hours later (B's request then 19 hours old), takes nothing: one email a day.
    assert.deepEqual(await claim(api, NOW), []);
    assert.deepEqual(await claim(api, hoursAfter(9)), []);

    // The outcomes.
    const fin = async (eid, sent, error) => (await api.query(
      'SELECT public.aws_endorsement_reminder_finish($1::uuid, $2, $3) AS r', [eid, sent, error])).rows[0].r;
    assert.equal(await fin(id(101), true, null), 'auto_reminder_sent');
    assert.equal(await fin(id(109), false, 'x'.repeat(400)), 'auto_reminder_failed');
    assert.equal(await fin(id(199), true, null), 'not_found');
    const audit = (await admin.query(`SELECT endorsement_id::text AS e, event_type, event_description, event_data
      FROM public.endorsement_audit_log ORDER BY created_at, event_type`)).rows;
    assert.deepEqual(audit.map((r) => `${r.e} ${r.event_type}`).sort(), [
      `${id(101)} auto_reminder_sent`, `${id(109)} auto_reminder_failed`, `${id(109)} escalation_needed`,
    ]);
    assert.equal(audit.find((r) => r.event_type === 'auto_reminder_sent').event_description, 'Daily reminder #2 sent to A Due');
    assert.equal(audit.find((r) => r.event_type === 'auto_reminder_failed').event_data.error.length, 300);
    const checkAudit = (await admin.query(`SELECT check_id::text AS c, event_type, tenant_id::text AS tenant
      FROM public.check_audit_log ORDER BY event_type`)).rows;
    assert.deepEqual(checkAudit, [
      { c: id(4), event_type: 'endorsement_auto_reminder_failed', tenant: TENANT_A },
      { c: id(1), event_type: 'endorsement_auto_reminder_sent', tenant: TENANT_A },
      { c: id(4), event_type: 'endorsement_escalation_needed', tenant: TENANT_A },
    ]);

    // B, sent 10 hours before NOW, is due 20 hours after its request.
    assert.deepEqual((await claim(api, hoursAfter(10))).map((r) => [r.payee_name, r.reminder_number]), [['B Too Soon', 2]]);
    // The next day: A again (its third email), B (reminded 14 hours earlier) not yet; I has had 30 and is never taken again.
    assert.deepEqual((await claim(api, hoursAfter(24))).map((r) => [r.payee_name, r.reminder_number]), [['A Due', 3]]);
    // A signs: never taken again.
    await admin.query(`UPDATE public.check_endorsements SET status = 'signed', signed_at = now() WHERE id = '${id(101)}'`);
    assert.deepEqual((await claim(api, hoursAfter(100))).map((r) => r.payee_name), ['B Too Soon']);
  } finally {
    await api.end();
  }

  // Owner and grants; the file again is a no-op.
  const fns = (await admin.query(`SELECT p.proname, pg_catalog.pg_get_userbyid(p.proowner) AS owner,
      has_function_privilege('checksops', p.oid, 'EXECUTE') AS api, has_function_privilege('authenticated', p.oid, 'EXECUTE') AS auth,
      has_function_privilege('public', p.oid, 'EXECUTE') AS pub, p.prosecdef AS definer
    FROM pg_catalog.pg_proc p WHERE p.proname IN ('aws_endorsement_reminders_claim', 'aws_endorsement_reminder_finish')
    ORDER BY p.proname`)).rows;
  assert.deepEqual(fns, [
    { proname: 'aws_endorsement_reminder_finish', owner: 'checksops_admin', api: true, auth: false, pub: false, definer: true },
    { proname: 'aws_endorsement_reminders_claim', owner: 'checksops_admin', api: true, auth: false, pub: false, definer: true },
  ]);
  const rowsBefore = (await admin.query('SELECT id::text, reminder_count, last_reminder_at FROM public.check_endorsements ORDER BY id')).rows;
  assert.equal(await runAsOwner(connectAs, SQL193), null);
  assert.deepEqual((await admin.query('SELECT id::text, reminder_count, last_reminder_at FROM public.check_endorsements ORDER BY id')).rows, rowsBefore);
}));

test('PostgreSQL 16: SQL 193 refuses, changing nothing, without a column it reads', { timeout: 600000 }, async (t) => withPg(t, 'pg-sql193-refuse-', 63293, async ({ admin, connectAs }) => {
  await admin.query('ALTER TABLE public.check_endorsements RENAME COLUMN token_expires_at TO tea_sql193_test');
  await admin.query('ALTER TABLE public.check_audit_log RENAME COLUMN tenant_id TO tid_sql193_test');
  const missing = await runAsOwner(connectAs, SQL193);
  assert.equal(missing?.code, '55000', missing?.message);
  assert.equal(missing.message, 'sql193_prerequisite_missing: check_endorsements.token_expires_at, check_audit_log.tenant_id');
  const count = async () => Number((await admin.query(`SELECT count(*) AS n FROM pg_catalog.pg_proc
    WHERE proname IN ('aws_endorsement_reminders_claim', 'aws_endorsement_reminder_finish')`)).rows[0].n);
  assert.equal(await count(), 0);
  await admin.query('ALTER TABLE public.check_endorsements RENAME COLUMN tea_sql193_test TO token_expires_at');
  await admin.query('ALTER TABLE public.check_audit_log RENAME COLUMN tid_sql193_test TO tenant_id');
  assert.equal(await runAsOwner(connectAs, SQL193), null);
  assert.equal(await count(), 2);
}));
