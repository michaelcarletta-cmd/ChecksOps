/**
 * SQL 194 (aws/workflows/sql/194_review_fees_link_days_email_message.sql) on PostgreSQL 16, applied by the
 * non-superuser checksops_admin login after the real SQL 193. Owner 2026-12-14: a stakeholder's % or flat fee set in
 * review, editable signing-link days per check, and an edited endorsement email used for resends and daily reminders.
 *
 *   - check_stakeholders gains fee_type / fee_percent / fee_amount (one consistent fee or none); a member of the link's
 *     tenant may update the fee columns only (not the check, account or tenant), a member of another tenant updates
 *     nothing;
 *   - check_intake_items.endorsement_link_days (1-365) and check_endorsements.email_message (at most 2000 characters),
 *     each updatable by checksops and authenticated;
 *   - the reminder claim keeps the link working the check's days (else 30), its result unchanged; the new
 *     aws_endorsement_reminder_messages returns the message of each endorsement taken that has one;
 *   - both keep their owner and EXECUTE for checksops only; the file again is a no-op;
 *   - the file refuses (55000), changing nothing, without SQL 193's claim function.
 *
 * Run: node --test aws/tests/sql194-review-fees-link-days-email-message-pg.test.mjs (needs PostgreSQL 16, a non-root
 * user).
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { MEMBER_A, MEMBER_B, TENANT_A, pgSkipReason, releaseFixture } from './helpers/release-sql-pg.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const SQL193 = read('aws/workflows/sql/193_endorsement_daily_reminders.sql');
const SQL194 = read('aws/workflows/sql/194_review_fees_link_days_email_message.sql');

/** What SQL 193 and SQL 194 read beyond the release fixture (types as supabase/migrations created them). */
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
const id = (n) => `c1940000-0000-4000-8000-${String(n).padStart(12, '0')}`;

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

/** One API request: a transaction on the checksops login (row security on) for this signed-in user. */
async function asUser(client, user, sql, params) {
  await client.query('BEGIN');
  try {
    await client.query("SELECT set_config('request.app_user_id', $1, true)", [user]);
    const out = await client.query(sql, params);
    await client.query('COMMIT');
    return out;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  }
}

test('PostgreSQL 16: SQL 194: stakeholder fees a member can set, per-check link days and an edited email the daily reminder carries', { timeout: 600000 }, async (t) => withPg(t, 'pg-sql194-', 63194, async ({ admin, connectAs }) => {
  assert.equal(await runAsOwner(connectAs, SQL193), null);

  const CHECK_7 = id(1);
  const CHECK_DEFAULT = id(2);
  await admin.query(`INSERT INTO public.check_intake_items (id, tenant_id, status, check_number, carrier_name, amount) VALUES
      ('${CHECK_7}', '${TENANT_A}', 'endorsements_in_progress', '2001', 'State Farm', 1000),
      ('${CHECK_DEFAULT}', '${TENANT_A}', 'endorsements_in_progress', '2002', 'USAA', 500);
    INSERT INTO public.stakeholder_accounts (id, tenant_id, name) VALUES ('${id(50)}', '${TENANT_A}', 'Public Adjuster');
    INSERT INTO public.check_stakeholders (id, check_intake_item_id, stakeholder_account_id, tenant_id)
      VALUES ('${id(60)}', '${CHECK_7}', '${id(50)}', '${TENANT_A}');
    INSERT INTO public.check_endorsements
      (id, check_id, tenant_id, payee_name, payee_type, status, request_sent_at, reminder_count, token, token_expires_at,
       contact_email) VALUES
      ('${id(101)}', '${CHECK_7}', '${TENANT_A}', 'A Seven Days', 'insured', 'sent', '${hoursBefore(48)}', 1, 'tok-a', '${hoursAfter(1)}', 'a@example.com'),
      ('${id(102)}', '${CHECK_DEFAULT}', '${TENANT_A}', 'B Default', 'insured', 'sent', '${hoursBefore(48)}', 1, 'tok-b', '${hoursAfter(1)}', 'b@example.com'),
      ('${id(103)}', '${CHECK_7}', '${TENANT_A}', 'C Long Link', 'insured', 'sent', '${hoursBefore(48)}', 1, 'tok-c', '${hoursAfter(1000)}', 'c@example.com');`);

  assert.equal(await runAsOwner(connectAs, SQL194), null);

  // The new columns, nullable with no default.
  const cols = (await admin.query(`SELECT table_name, column_name, data_type, numeric_precision, numeric_scale,
      is_nullable, column_default FROM information_schema.columns
     WHERE table_schema = 'public' AND column_name IN ('fee_type', 'fee_percent', 'fee_amount', 'endorsement_link_days', 'email_message')
     ORDER BY table_name, column_name`)).rows;
  assert.deepEqual(cols.map((c) => [c.table_name, c.column_name, c.data_type, c.numeric_precision, c.numeric_scale, c.is_nullable, c.column_default]), [
    ['check_endorsements', 'email_message', 'text', null, null, 'YES', null],
    ['check_intake_items', 'endorsement_link_days', 'integer', 32, 0, 'YES', null],
    ['check_stakeholders', 'fee_amount', 'numeric', 12, 2, 'YES', null],
    ['check_stakeholders', 'fee_percent', 'numeric', 7, 4, 'YES', null],
    ['check_stakeholders', 'fee_type', 'text', null, null, 'YES', null],
  ]);

  // Grants: the new columns are updatable by checksops and authenticated; a link's check, account and tenant are not.
  const priv = async (role, table, column) => (await admin.query(
    'SELECT has_column_privilege($1, $2, $3, \'UPDATE\') AS ok', [role, `public.${table}`, column])).rows[0].ok;
  for (const role of ['checksops', 'authenticated']) {
    for (const [table, column] of [['check_stakeholders', 'fee_type'], ['check_stakeholders', 'fee_percent'],
      ['check_stakeholders', 'fee_amount'],
      ['check_intake_items', 'endorsement_link_days'], ['check_endorsements', 'email_message']]) {
      assert.equal(await priv(role, table, column), true, `${role} ${table}.${column}`);
    }
    for (const column of ['check_intake_item_id', 'stakeholder_account_id', 'tenant_id', 'added_via', 'updated_at']) {
      assert.equal(await priv(role, 'check_stakeholders', column), false, `${role} check_stakeholders.${column}`);
    }
  }

  // Constraints: one consistent fee or none; 0-100 percent; no negative amount; 1-365 days; 2000 characters.
  const bad = [
    `UPDATE public.check_stakeholders SET fee_type = 'percent' WHERE id = '${id(60)}'`,
    `UPDATE public.check_stakeholders SET fee_type = 'percent', fee_percent = 10, fee_amount = 5 WHERE id = '${id(60)}'`,
    `UPDATE public.check_stakeholders SET fee_type = 'flat', fee_percent = 10 WHERE id = '${id(60)}'`,
    `UPDATE public.check_stakeholders SET fee_percent = 10 WHERE id = '${id(60)}'`,
    `UPDATE public.check_stakeholders SET fee_type = 'percent', fee_percent = 100.5 WHERE id = '${id(60)}'`,
    `UPDATE public.check_stakeholders SET fee_type = 'flat', fee_amount = -1 WHERE id = '${id(60)}'`,
    `UPDATE public.check_stakeholders SET fee_type = 'other', fee_amount = 1 WHERE id = '${id(60)}'`,
    `UPDATE public.check_intake_items SET endorsement_link_days = 0 WHERE id = '${CHECK_7}'`,
    `UPDATE public.check_intake_items SET endorsement_link_days = 366 WHERE id = '${CHECK_7}'`,
    `UPDATE public.check_endorsements SET email_message = repeat('x', 2001) WHERE id = '${id(101)}'`,
  ];
  for (const sql of bad) await assert.rejects(admin.query(sql), /violates check constraint/, sql);

  const api = await connectAs('checksops');
  try {
    // A member of the link's tenant sets a percent fee, then a flat one; the link itself cannot move.
    let r = await asUser(api, MEMBER_A, `UPDATE public.check_stakeholders SET fee_type = 'percent', fee_percent = 12.5
      WHERE id = $1 RETURNING fee_type, fee_percent::text, fee_amount`, [id(60)]);
    assert.deepEqual(r.rows, [{ fee_type: 'percent', fee_percent: '12.5000', fee_amount: null }]);
    r = await asUser(api, MEMBER_A, `UPDATE public.check_stakeholders SET fee_type = 'flat', fee_percent = NULL, fee_amount = 250
      WHERE id = $1 RETURNING fee_type, fee_percent, fee_amount::text`, [id(60)]);
    assert.deepEqual(r.rows, [{ fee_type: 'flat', fee_percent: null, fee_amount: '250.00' }]);
    await assert.rejects(asUser(api, MEMBER_A,
      'UPDATE public.check_stakeholders SET stakeholder_account_id = stakeholder_account_id WHERE id = $1', [id(60)]),
    /permission denied/);
    // A member of another tenant changes nothing.
    r = await asUser(api, MEMBER_B, `UPDATE public.check_stakeholders SET fee_type = NULL, fee_amount = NULL WHERE id = $1`, [id(60)]);
    assert.equal(r.rowCount, 0);
    assert.deepEqual((await admin.query(`SELECT fee_type, fee_amount::text FROM public.check_stakeholders WHERE id = '${id(60)}'`)).rows,
      [{ fee_type: 'flat', fee_amount: '250.00' }]);
    // A link can be created with its fee (INSERT is table-wide since SQL 77).
    await admin.query(`INSERT INTO public.check_stakeholders (check_intake_item_id, stakeholder_account_id, tenant_id, fee_type, fee_percent)
      VALUES ('${CHECK_DEFAULT}', '${id(50)}', '${TENANT_A}', 'percent', 10)`);

    // Check 1 links work 7 days; A's message is kept (trimmed of nothing), B's blank message means the standard email.
    await admin.query(`UPDATE public.check_intake_items SET endorsement_link_days = 7 WHERE id = '${CHECK_7}';
      UPDATE public.check_endorsements SET email_message = 'Please sign today, thanks!' WHERE id = '${id(101)}';
      UPDATE public.check_endorsements SET email_message = '   ' WHERE id = '${id(102)}';`);

    const claimed = (await api.query(`SELECT endorsement_id::text AS id, payee_name, reminder_number
        FROM public.aws_endorsement_reminders_claim($1::timestamptz, 50) ORDER BY payee_name`, [NOW])).rows;
    assert.deepEqual(claimed, [
      { id: id(101), payee_name: 'A Seven Days', reminder_number: 2 },
      { id: id(102), payee_name: 'B Default', reminder_number: 2 },
      { id: id(103), payee_name: 'C Long Link', reminder_number: 2 },
    ]);
    // The job then reads the messages of what it took: only A wrote one (B's blank one is the standard email).
    const messages = (await api.query(`SELECT endorsement_id::text AS id, email_message
        FROM public.aws_endorsement_reminder_messages($1::uuid[])`, [claimed.map((r) => r.id)])).rows;
    assert.deepEqual(messages, [{ id: id(101), email_message: 'Please sign today, thanks!' }]);
    assert.deepEqual((await api.query('SELECT * FROM public.aws_endorsement_reminder_messages(NULL)')).rows, []);
    // checksops cannot read check_endorsements itself under row security.
    assert.equal((await api.query('SELECT count(*)::int AS n FROM public.check_endorsements')).rows[0].n, 0);
    const exp = Object.fromEntries((await admin.query(`SELECT id::text, token_expires_at FROM public.check_endorsements
      WHERE id IN ('${id(101)}', '${id(102)}', '${id(103)}')`)).rows.map((x) => [x.id, x.token_expires_at.toISOString()]));
    assert.equal(exp[id(101)], hoursAfter(7 * 24)); // the check's 7 days
    assert.equal(exp[id(102)], hoursAfter(30 * 24)); // no days set: 30
    assert.equal(exp[id(103)], hoursAfter(1000)); // a later expiry is kept

    // The SQL 193 job's own query (named columns) still works against the replaced function.
    assert.deepEqual((await api.query(`SELECT endorsement_id, check_id, tenant_id, payee_name, contact_email, token, reminder_number,
            check_number, carrier_name, amount, branding
       FROM public.aws_endorsement_reminders_claim($1::timestamptz, $2)`, [hoursAfter(24), 1])).rows.length, 1);
  } finally {
    await api.end();
  }

  // The claim keeps its owner and EXECUTE for checksops only; the policy is the one named.
  const fns = (await admin.query(`SELECT p.proname, pg_catalog.pg_get_userbyid(p.proowner) AS owner,
      has_function_privilege('checksops', p.oid, 'EXECUTE') AS api, has_function_privilege('authenticated', p.oid, 'EXECUTE') AS auth,
      has_function_privilege('public', p.oid, 'EXECUTE') AS pub, p.prosecdef AS definer
    FROM pg_catalog.pg_proc p WHERE p.proname IN ('aws_endorsement_reminders_claim', 'aws_endorsement_reminder_finish',
      'aws_endorsement_reminder_messages')
    ORDER BY p.proname`)).rows;
  assert.deepEqual(fns, [
    { proname: 'aws_endorsement_reminder_finish', owner: 'checksops_admin', api: true, auth: false, pub: false, definer: true },
    { proname: 'aws_endorsement_reminder_messages', owner: 'checksops_admin', api: true, auth: false, pub: false, definer: true },
    { proname: 'aws_endorsement_reminders_claim', owner: 'checksops_admin', api: true, auth: false, pub: false, definer: true },
  ]);
  // The claim's result is SQL 193's.
  assert.equal((await admin.query(`SELECT pg_catalog.pg_get_function_result(
      'public.aws_endorsement_reminders_claim(timestamptz, integer)'::regprocedure) AS r`)).rows[0].r,
    'TABLE(endorsement_id uuid, check_id uuid, tenant_id uuid, payee_name text, contact_email text, token text, reminder_number integer, check_number text, carrier_name text, amount numeric, branding jsonb)');
  const policies = (await admin.query(`SELECT policyname, cmd FROM pg_catalog.pg_policies
    WHERE schemaname = 'public' AND tablename = 'check_stakeholders' ORDER BY policyname`)).rows;
  assert.ok(policies.some((p) => p.policyname === 'aws_member_update_check_stakeholders' && p.cmd === 'UPDATE'));

  // The file again is a no-op.
  const snapshot = async () => (await admin.query(`SELECT
      (SELECT json_agg(x ORDER BY x.id) FROM public.check_endorsements x) AS e,
      (SELECT json_agg(x ORDER BY x.id) FROM public.check_stakeholders x) AS s,
      (SELECT count(*) FROM pg_catalog.pg_policies WHERE tablename = 'check_stakeholders') AS p,
      (SELECT count(*) FROM pg_catalog.pg_constraint WHERE conrelid = 'public.check_stakeholders'::regclass) AS c`)).rows[0];
  const before = await snapshot();
  assert.equal(await runAsOwner(connectAs, SQL194), null);
  assert.deepEqual(await snapshot(), before);
}));

test('PostgreSQL 16: SQL 194 refuses, changing nothing, without SQL 193\'s claim function', { timeout: 600000 }, async (t) => withPg(t, 'pg-sql194-refuse-', 63294, async ({ admin, connectAs }) => {
  const missing = await runAsOwner(connectAs, SQL194);
  assert.ok(missing, 'SQL 194 must refuse');
  assert.equal(missing.code, '55000');
  assert.match(missing.message, /^sql194_prerequisite_missing: function aws_endorsement_reminders_claim\(timestamptz, integer\) \(SQL 193\)$/);
  const added = (await admin.query(`SELECT count(*)::int AS n FROM information_schema.columns WHERE table_schema = 'public'
    AND column_name IN ('fee_type', 'fee_percent', 'fee_amount', 'endorsement_link_days', 'email_message')`)).rows[0].n;
  assert.equal(added, 0);
}));
