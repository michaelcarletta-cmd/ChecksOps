/**
 * SQL 180 (aws/workflows/sql/180_push_notification_names.sql) on PostgreSQL 16, applied by the non-superuser
 * checksops_admin login after SQL 171 and SQL 176 (its predecessors, each run from its own file). Owner 2026-12-05: the
 * notification leads with the name (the check's customer, the partner who sent money, the customer who paid an invoice)
 * and no line is longer than it needs to be.
 *
 *   - each SQL 176 trigger now queues the name as the title and a short body: an endorsement signed (the claim's
 *     policyholder; else the insured payee; else the insured read from the payee line; else "Check #<n>"; else "A
 *     check"); a document signer; a check and a shared-check message; a payment received (the sending company), sent,
 *     failed and returned (the receiving company); wallet funded and withdrawn ("Wallet");
 *   - the audiences, the person left out, the source keys and the once-per-event rule are SQL 176's;
 *   - a new trigger on moov_invoices queues one 'money' notification when an invoice becomes paid (the customer as the
 *     title), never again while it stays paid, and never fails the invoice write;
 *   - aws_push_insured_from_payee_line matches src/features/check-command/status.ts extractInsuredName on its cases;
 *   - the helper functions are not callable by checksops or authenticated;
 *   - the file run again is a no-op;
 *   - the file refuses (55000), changing nothing, without SQL 176 (sql180_prerequisite_missing) and when a trigger of
 *     the same name on moov_invoices runs another function (sql180_unexpected_trigger).
 *
 * Run: node --test aws/tests/sql180-push-notification-names-pg.test.mjs (needs PostgreSQL 16).
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { MEMBER_A, MEMBER_B, TENANT_A, TENANT_B, pgSkipReason, releaseFixture } from './helpers/release-sql-pg.mjs';
import { SQL176_SCHEMA, applySql171 } from './helpers/sql176-push-schema.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '../..');
const SQL176 = fs.readFileSync(path.join(ROOT, 'aws/workflows/sql/176_push_notification_outbox.sql'), 'utf8');
const SQL180 = fs.readFileSync(path.join(ROOT, 'aws/workflows/sql/180_push_notification_names.sql'), 'utf8');
const TABLE = 'public.push_outbox';

/** The columns SQL 180 reads beyond SQL 176's fixture: the customer's name sources and the invoices. */
const SQL180_SCHEMA = `
ALTER TABLE public.claims ADD COLUMN IF NOT EXISTS policyholder_name text;
ALTER TABLE public.check_intake_items ADD COLUMN IF NOT EXISTS payee_line text;
CREATE TABLE IF NOT EXISTS public.check_payees (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), check_id uuid NOT NULL, payee_name text NOT NULL, payee_type text);
CREATE TABLE public.moov_invoices (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id uuid NOT NULL, customer_name text, invoice_number text,
  total_amount numeric(12,2), paid_amount numeric(12,2), status text NOT NULL DEFAULT 'draft');
ALTER TABLE public.check_payees ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.moov_invoices ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.claims ENABLE ROW LEVEL SECURITY;`;

const HELPERS = Object.freeze([
  'public.aws_push_short_name(text)',
  'public.aws_push_insured_from_payee_line(text)',
  'public.aws_push_check_customer(uuid)',
  'public.aws_push_on_invoice_paid()',
]);

const MEMBER_A2 = 'a1800000-0000-4000-8000-0000000000a2';
const CHECK_CLAIM = 'c1800000-0000-4000-8000-000000000001';
const CHECK_PAYEE = 'c1800000-0000-4000-8000-000000000002';
const CHECK_LINE = 'c1800000-0000-4000-8000-000000000003';
const CHECK_NUMBER = 'c1800000-0000-4000-8000-000000000004';
const CHECK_BARE = 'c1800000-0000-4000-8000-000000000005';
const CLAIM = 'c1800000-0000-4000-8000-0000000000c1';

async function withPg(t, prefix, port, extra, fn) {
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
  const fx = await releaseFixture(pg, prefix, port, { extra });
  try {
    await fn(fx);
  } finally {
    await fx.close();
  }
}

/** A file as the owner; returns the error or null. */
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

const queued = async (admin, sourceId) => (await admin.query(`SELECT kind, audience, exclude_user_id::text, title, body, data,
  source_table, source_event FROM ${TABLE} WHERE source_id = $1::uuid ORDER BY audience, source_event`, [sourceId])).rows;
const helperCount = async (admin) => (await admin.query(`SELECT count(*)::int AS n FROM pg_catalog.pg_proc
  WHERE proname IN ('aws_push_short_name', 'aws_push_insured_from_payee_line', 'aws_push_check_customer', 'aws_push_on_invoice_paid')`)).rows[0].n;

test('PostgreSQL 16: SQL 180 after SQL 176: every notification leads with the name and a short body; an invoice paid queues one; the file again is a no-op', { timeout: 600000 }, async (t) => withPg(t, 'pg-sql180-', 62960, [SQL176_SCHEMA, SQL180_SCHEMA], async ({ admin, connectAs }) => {
  await applySql171(connectAs);
  assert.equal(await runAsOwner(connectAs, SQL176), null);
  const applied = await runAsOwner(connectAs, SQL180);
  assert.equal(applied, null, applied?.message);

  // The helpers are the owner's and nobody else's; the invoice trigger is in place.
  for (const fn of HELPERS) {
    const f = (await admin.query(`SELECT pg_catalog.pg_get_userbyid(p.proowner) AS owner,
      has_function_privilege('checksops', p.oid, 'EXECUTE') AS api, has_function_privilege('authenticated', p.oid, 'EXECUTE') AS authenticated
      FROM pg_catalog.pg_proc p WHERE p.oid = $1::regprocedure`, [fn])).rows[0];
    assert.deepEqual(f, { owner: 'checksops_admin', api: false, authenticated: false }, fn);
  }
  assert.deepEqual((await admin.query(`SELECT tgenabled::text AS enabled, tgfoid::regprocedure::text AS fn FROM pg_catalog.pg_trigger
    WHERE tgrelid = 'public.moov_invoices'::regclass AND tgname = 'aws_push_invoice_paid'`)).rows,
  [{ enabled: 'O', fn: 'aws_push_on_invoice_paid()' }]);

  // The insured read from a payee line, case for case with extractInsuredName.
  const fromLine = async (line) => (await admin.query('SELECT public.aws_push_insured_from_payee_line($1) AS n', [line])).rows[0].n;
  for (const [line, name] of [
    ['PAY TO THE ORDER OF JON SMITH AND WELLS FARGO BANK N.A.', 'JON SMITH'],
    ['Wells Fargo Bank NA & Jane Doe', 'Jane Doe'],
    ['Pay to: Mary Jones, Freedom Adjusting LLC 123 Main St', 'Mary Jones'],
    ['Of: Bob Lee / Mr. Cooper Mortgage', 'Bob Lee'],
    ['ACME HOLDINGS', 'ACME HOLDINGS'],
    ['   Sam    Ray   ', 'Sam Ray'],
    ['', null],
    [null, null],
  ]) assert.equal(await fromLine(line), name, String(line));

  // Seed: a second member of A, a partner name for each company, five checks named five ways.
  await admin.query(`UPDATE public.tenants SET name = 'Acme Roofing' WHERE id = '${TENANT_A}';
    UPDATE public.tenants SET name = '  Beta   Restoration  ' WHERE id = '${TENANT_B}';
    INSERT INTO public.tenant_users (tenant_id, user_id, role) VALUES ('${TENANT_A}', '${MEMBER_A2}', 'viewer');
    INSERT INTO public.claims (id, org_id, policyholder_name) VALUES ('${CLAIM}', '${TENANT_A}', ' Jon   Smith ');
    INSERT INTO public.check_intake_items (id, tenant_id, uploaded_by, check_number, amount, claim_id, payee_line) VALUES
      ('${CHECK_CLAIM}', '${TENANT_A}', '${MEMBER_A}', '1001', 5542.00, '${CLAIM}', 'PAY TO THE ORDER OF SOMEONE ELSE'),
      ('${CHECK_PAYEE}', '${TENANT_A}', '${MEMBER_A}', '1002', 10, NULL, 'PAY TO THE ORDER OF SOMEONE ELSE'),
      ('${CHECK_LINE}', '${TENANT_A}', '${MEMBER_A}', '1003', NULL, NULL, 'PAY TO THE ORDER OF WELLS FARGO BANK NA AND MARIA LOPEZ'),
      ('${CHECK_NUMBER}', '${TENANT_A}', '${MEMBER_A}', ' 1004 ', NULL, NULL, NULL),
      ('${CHECK_BARE}', '${TENANT_A}', '${MEMBER_A}', NULL, NULL, NULL, NULL);
    INSERT INTO public.check_payees (check_id, payee_name, payee_type) VALUES
      ('${CHECK_CLAIM}', 'Not Used', 'insured'),
      ('${CHECK_PAYEE}', 'Mortgage Co', 'mortgage'), ('${CHECK_PAYEE}', 'Ann Insured', 'Insured');`);
  const customer = async (check) => (await admin.query('SELECT public.aws_push_check_customer($1) AS n', [check])).rows[0].n;
  assert.equal(await customer(CHECK_CLAIM), 'Jon Smith');
  assert.equal(await customer(CHECK_PAYEE), 'Ann Insured');
  assert.equal(await customer(CHECK_LINE), 'MARIA LOPEZ');
  assert.equal(await customer(CHECK_NUMBER), 'Check #1004');
  assert.equal(await customer(CHECK_BARE), 'A check');
  assert.equal(await customer('c1800000-0000-4000-8000-0000000000ff'), 'A check');

  const warnings = [];
  admin.on('notice', (n) => { if (n.severity === 'WARNING') warnings.push(n.message); });
  const write = async (actor, sql, params = []) => {
    await admin.query('BEGIN');
    try {
      if (actor !== undefined) await admin.query("SELECT set_config('request.app_user_id', $1, true)", [actor]);
      const res = await admin.query(sql, params);
      await admin.query('COMMIT');
      return res.rows;
    } catch (error) {
      await admin.query('ROLLBACK');
      throw error;
    }
  };
  const id = async (actor, sql, params = []) => (await write(actor, `${sql} RETURNING id::text`, params))[0].id;

  // a) Endorsement signed: the customer and the amount.
  const e1 = await id(MEMBER_A2, `INSERT INTO public.check_endorsements (check_id, tenant_id, payee_name) VALUES ('${CHECK_CLAIM}', '${TENANT_A}', 'Jon Smith')`);
  await write(MEMBER_A2, `UPDATE public.check_endorsements SET status = 'signed' WHERE id = $1`, [e1]);
  await write(MEMBER_A2, `UPDATE public.check_endorsements SET status = 'signed' WHERE id = $1`, [e1]);
  assert.deepEqual(await queued(admin, e1), [{
    kind: 'signature', audience: TENANT_A, exclude_user_id: MEMBER_A2, title: 'Jon Smith', body: 'Endorsement signed · $5,542.00',
    data: { type: 'endorsement_signed', check_id: CHECK_CLAIM, endorsement_id: e1 }, source_table: 'check_endorsements', source_event: 'signed',
  }]);
  // No amount: no money in the body.
  const e2 = await id(undefined, `INSERT INTO public.check_endorsements (check_id, tenant_id, payee_name, status) VALUES ('${CHECK_NUMBER}', '${TENANT_A}', 'x', 'signed')`);
  assert.deepEqual((await queued(admin, e2)).map((r) => [r.title, r.body]), [['Check #1004', 'Endorsement signed']]);

  // b) A document signer: the signer's name; the document in the body.
  const r1 = (await write(undefined, `INSERT INTO public.signature_requests (id, check_intake_item_id, created_by, document_name)
    VALUES (gen_random_uuid(), '${CHECK_CLAIM}', '${MEMBER_A}', 'Lien waiver') RETURNING id::text`))[0].id;
  const s1 = await id(undefined, `INSERT INTO public.signature_signers (signature_request_id, signer_name, status) VALUES ($1, ' Bob  Signer ', 'signed')`, [r1]);
  assert.deepEqual((await queued(admin, s1)).map((r) => [r.kind, r.audience, r.title, r.body]), [['signature', TENANT_A, 'Bob Signer', 'Signed · Lien waiver']]);

  // c) Money between partners: the sender sees the receiver, the receiver sees the sender.
  const transfer = (tenant, dest, leg, status, cents, check = CHECK_CLAIM) => id(MEMBER_A, `INSERT INTO public.payment_transfers
    (tenant_id, destination_tenant_id, leg_role, status, amount_cents, check_id) VALUES ($1, $2, $3, $4, $5, $6)`,
  [tenant, dest, leg, status, cents, check]);
  const t1 = await transfer(TENANT_A, TENANT_B, 'send_wallet', 'pending', 554200);
  await write(MEMBER_A, `UPDATE public.payment_transfers SET status = 'completed' WHERE id = $1`, [t1]);
  assert.deepEqual((await queued(admin, t1)).map((r) => [r.kind, r.audience, r.exclude_user_id, r.title, r.body]), [
    ['money', TENANT_A, MEMBER_A, 'Beta Restoration', 'Payment sent · $5,542.00'],
    ['money', TENANT_B, MEMBER_A, 'Acme Roofing', 'Payment received · $5,542.00'],
  ]);
  // Sent to a bank (no partner company): the check's customer; failed, then returned.
  const t2 = await transfer(TENANT_A, null, 'send_bank', 'pending', 1000);
  await write(MEMBER_A, `UPDATE public.payment_transfers SET status = 'failed' WHERE id = $1`, [t2]);
  await write(MEMBER_A, `UPDATE public.payment_transfers SET status = 'returned' WHERE id = $1`, [t2]);
  assert.deepEqual((await queued(admin, t2)).map((r) => [r.audience, r.title, r.body, r.source_event]), [
    [TENANT_A, 'Jon Smith', 'Payment failed · $10.00', 'failed'],
    [TENANT_A, 'Jon Smith', 'Payment returned · $10.00', 'returned'],
  ]);
  // No check and no partner: "Payment".
  const t3 = await transfer(TENANT_A, null, 'send_bank', 'completed', 100, null);
  assert.deepEqual((await queued(admin, t3)).map((r) => [r.title, r.body]), [['Payment', 'Payment sent · $1.00']]);
  // The wallet: funded, withdrawn, and a failed funding.
  for (const [leg, status, body] of [
    ['wallet_funding', 'completed', 'Added $500.00'],
    ['wallet_withdrawal', 'completed', 'Sent $500.00 to your bank'],
    ['wallet_funding', 'failed', 'Adding $500.00 failed'],
    ['wallet_withdrawal', 'returned', 'Withdrawing $500.00 returned'],
  ]) {
    const w = await id(undefined, `INSERT INTO public.payment_transfers (tenant_id, leg_role, status, amount_cents) VALUES ('${TENANT_B}', $1, $2, 50000)`, [leg, status]);
    assert.deepEqual((await queued(admin, w)).map((r) => [r.kind, r.audience, r.title, r.body]), [['wallet', TENANT_B, 'Wallet', body]], `${leg} ${status}`);
  }
  // A facilitator fee still queues nothing.
  const fee = await id(MEMBER_A, `INSERT INTO public.payment_transfers (tenant_id, destination_tenant_id, leg_role, status, amount_cents, is_facilitator_fee)
    VALUES ('${TENANT_A}', '${TENANT_B}', 'send_wallet', 'completed', 5, true)`);
  assert.deepEqual(await queued(admin, fee), []);

  // d) Messages: the customer as the title, the message as the body.
  const m1 = await id(MEMBER_A, `INSERT INTO public.check_messages (check_id, sender_id, body) VALUES ('${CHECK_LINE}', '${MEMBER_A}', E'  Call me\\n  back ')`);
  assert.deepEqual((await queued(admin, m1)).map((r) => [r.kind, r.audience, r.exclude_user_id, r.title, r.body]),
    [['message', TENANT_A, MEMBER_A, 'MARIA LOPEZ', 'Call me back']]);
  await admin.query(`INSERT INTO public.shared_checks (check_id, source_tenant_id, target_tenant_id) VALUES ('${CHECK_CLAIM}', '${TENANT_A}', '${TENANT_B}')`);
  const sm = await id(MEMBER_B, `INSERT INTO public.shared_check_messages (check_id, sender_user_id, sender_tenant_id, body) VALUES ('${CHECK_CLAIM}', '${MEMBER_B}', '${TENANT_B}', 'Got it')`);
  assert.deepEqual((await queued(admin, sm)).map((r) => [r.audience, r.exclude_user_id, r.title, r.body]), [
    [TENANT_A, MEMBER_B, 'Jon Smith', 'Got it'],
    [TENANT_B, MEMBER_B, 'Jon Smith', 'Got it'],
  ]);

  // e) An invoice: nothing while open; one notification when it becomes paid; never again while paid.
  const i1 = await id(undefined, `INSERT INTO public.moov_invoices (tenant_id, customer_name, invoice_number, total_amount, status)
    VALUES ('${TENANT_A}', 'Smith Family Trust', 'INV-1001', 5542.00, 'open')`);
  assert.deepEqual(await queued(admin, i1), []);
  await write(MEMBER_A, `UPDATE public.moov_invoices SET status = 'paid', paid_amount = 5000 WHERE id = $1`, [i1]);
  await write(MEMBER_A, `UPDATE public.moov_invoices SET status = 'PAID' WHERE id = $1`, [i1]);
  await write(MEMBER_A, `UPDATE public.moov_invoices SET customer_name = 'Other' WHERE id = $1`, [i1]);
  assert.deepEqual(await queued(admin, i1), [{
    kind: 'money', audience: TENANT_A, exclude_user_id: MEMBER_A, title: 'Smith Family Trust', body: 'Invoice #INV-1001 paid · $5,000.00',
    data: { type: 'invoice_paid', invoice_id: i1 }, source_table: 'moov_invoices', source_event: 'paid',
  }]);
  // Inserted paid by a webhook, no name, no number, no paid amount: the total.
  const i2 = await id(undefined, `INSERT INTO public.moov_invoices (tenant_id, total_amount, status) VALUES ('${TENANT_B}', 12.5, 'paid')`);
  assert.deepEqual((await queued(admin, i2)).map((r) => [r.audience, r.exclude_user_id, r.title, r.body]), [[TENANT_B, null, 'Invoice paid', 'Invoice paid · $12.50']]);

  // A failing enqueue never fails the invoice write.
  await admin.query(`ALTER TABLE ${TABLE} ADD CONSTRAINT sql180_test_block CHECK (false) NOT VALID`);
  let i3;
  try {
    warnings.length = 0;
    i3 = await id(undefined, `INSERT INTO public.moov_invoices (tenant_id, customer_name, total_amount, status) VALUES ('${TENANT_A}', 'Kept', 1, 'paid')`);
  } finally {
    await admin.query(`ALTER TABLE ${TABLE} DROP CONSTRAINT sql180_test_block`);
  }
  assert.deepEqual((await admin.query('SELECT status FROM public.moov_invoices WHERE id = $1', [i3])).rows, [{ status: 'paid' }]);
  assert.deepEqual(await queued(admin, i3), []);
  assert.deepEqual(warnings.map((w) => w.replace(/[0-9a-f-]{36}/, '<id>')), ['sql180_push_enqueue_failed: moov_invoices <id> (23514)']);

  // Every title and body fits the outbox's limits.
  const lengths = (await admin.query(`SELECT max(length(title))::int AS t, max(length(body))::int AS b FROM ${TABLE}`)).rows[0];
  assert.ok(lengths.t <= 60 && lengths.b <= 200, JSON.stringify(lengths));

  // The file again is a no-op: the rows kept, one invoice trigger.
  const kept = (await admin.query(`SELECT id::text, title, body FROM ${TABLE} ORDER BY id`)).rows;
  assert.equal(await runAsOwner(connectAs, SQL180), null);
  assert.deepEqual((await admin.query(`SELECT id::text, title, body FROM ${TABLE} ORDER BY id`)).rows, kept);
  assert.equal((await admin.query(`SELECT count(*)::int AS n FROM pg_catalog.pg_trigger WHERE tgname = 'aws_push_invoice_paid'`)).rows[0].n, 1);
}));

test('PostgreSQL 16: SQL 180 refuses, creating nothing, without SQL 176 and when a trigger of its name on moov_invoices runs another function', { timeout: 600000 }, async (t) => withPg(t, 'pg-sql180-refuse-', 63060, [SQL176_SCHEMA, SQL180_SCHEMA], async ({ admin, connectAs }) => {
  await applySql171(connectAs);
  const without = await runAsOwner(connectAs, SQL180);
  assert.equal(without?.code, '55000', without?.message);
  assert.match(without.message, /^sql180_prerequisite_missing: public\.push_outbox \(SQL 176\), public\.aws_push_enqueue\(/);
  assert.equal(await helperCount(admin), 0);

  assert.equal(await runAsOwner(connectAs, SQL176), null);
  await admin.query(`CREATE FUNCTION public.sql180_other() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NULL; END $$;
    CREATE TRIGGER aws_push_invoice_paid AFTER UPDATE ON public.moov_invoices FOR EACH ROW EXECUTE FUNCTION public.sql180_other();`);
  const other = await runAsOwner(connectAs, SQL180);
  assert.equal(other?.code, '55000', other?.message);
  assert.equal(other.message, 'sql180_unexpected_trigger: public.moov_invoices.aws_push_invoice_paid does not run public.aws_push_on_invoice_paid()');
  assert.equal(await helperCount(admin), 0);

  // A missing column the names come from: refused.
  await admin.query('DROP TRIGGER aws_push_invoice_paid ON public.moov_invoices');
  await admin.query('ALTER TABLE public.claims RENAME COLUMN policyholder_name TO ph_sql180_test');
  try {
    const missing = await runAsOwner(connectAs, SQL180);
    assert.equal(missing?.code, '55000', missing?.message);
    assert.equal(missing.message, 'sql180_prerequisite_missing: claims.policyholder_name');
    assert.equal(await helperCount(admin), 0);
  } finally {
    await admin.query('ALTER TABLE public.claims RENAME COLUMN ph_sql180_test TO policyholder_name');
  }
  assert.equal(await runAsOwner(connectAs, SQL180), null);
  assert.equal(await helperCount(admin), 4);
}));
