/**
 * SQL 198 against PostgreSQL 16: a Standard send has its own $0.50 fee. SQL 120 is applied first (its trigger records
 * the fee when a send leg is posted); SQL 198 then replaces its aws_send_speed_fee_type(text),
 * aws_send_speed_fee_cents(uuid, text) and aws_record_send_speed_fee() in place (a recipient's fee found whatever its
 * type) and adds the invoice columns. Every object is owned by a non-superuser
 * checksops_admin LOGIN (production's admin login, which applies the files); the API login checksops writes
 * payment_transfers, as the send path does.
 *
 * Owner rules (2026-12-17): "If the system sees that the wallet has enough money can it show same day and next day
 * disbursements but if it sees there is not enough money in wallet it shows standard disbursement?"; "$1.00 / $0.75 /
 * $0.50" (Same Day, Next Day, Standard, per recipient); "Add the database change (Recommended)".
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { AWS_ROOT, pgSkipReason, startPg } from './helpers/stakeholder-policies-pg.mjs';

const SQL_120 = path.join(AWS_ROOT, 'workflows/sql/120_usage_events_at_approval_and_send.sql');
const SQL_198 = path.join(AWS_ROOT, 'workflows/sql/198_standard_send_fee.sql');

const T_RATES = '11111111-1111-4111-8111-111111111111'; // next-day 70, same-day 120
const T_PLAIN = '22222222-2222-4222-8222-222222222222'; // no tenant send rates
const CLAIM = '66666666-6666-4666-8666-666666666666';
const CHECK_1 = 'c0000000-0000-4000-8000-000000000001';
const CHECK_2 = 'c0000000-0000-4000-8000-000000000002';

const SCHEMA = `
CREATE ROLE checksops_admin LOGIN NOSUPERUSER NOBYPASSRLS;
CREATE ROLE checksops LOGIN NOSUPERUSER NOBYPASSRLS;
GRANT CREATE, USAGE ON SCHEMA public TO checksops_admin;
GRANT USAGE ON SCHEMA public TO checksops;
SET ROLE checksops_admin;
CREATE TABLE public.tenants (
  id uuid PRIMARY KEY, per_check_billing_enabled boolean, per_check_rate_cents integer,
  next_day_rate_cents integer, same_day_rate_cents integer);
CREATE TABLE public.check_intake_items (id uuid PRIMARY KEY, tenant_id uuid, status text, claim_id uuid);
CREATE TABLE public.check_billing_config (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), price_per_check_cents integer NOT NULL,
  currency text NOT NULL DEFAULT 'usd', active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE public.check_billing_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id uuid NOT NULL, check_intake_item_id uuid,
  payment_transfer_id uuid, event_type text DEFAULT 'check_processing',
  unit_price_cents integer NOT NULL, currency text NOT NULL DEFAULT 'usd', status text NOT NULL DEFAULT 'recorded'
    CHECK (status IN ('recorded','reported','invoiced','failed','voided')),
  billed_at timestamptz NOT NULL DEFAULT now(), billing_period text, invoice_id uuid, source_kind text,
  source_id uuid, claim_id uuid, mortgage_request_id uuid,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(), updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT check_billing_events_check_event_unique UNIQUE (check_intake_item_id, event_type));
CREATE UNIQUE INDEX check_billing_events_tenant_check_event_uniq
  ON public.check_billing_events (tenant_id, check_intake_item_id, event_type);
ALTER TABLE public.check_billing_events ENABLE ROW LEVEL SECURITY;
CREATE TABLE public.checkalt_deposits (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), check_intake_item_id uuid, tenant_id uuid,
  status text NOT NULL DEFAULT 'pending', submitted_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE public.payment_transfers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id uuid NOT NULL, provider text NOT NULL DEFAULT 'moov',
  environment text NOT NULL DEFAULT 'production', status text NOT NULL DEFAULT 'draft', speed text NOT NULL DEFAULT 'standard',
  requested_speed text, leg_role text, check_id uuid, claim_id uuid, amount_cents bigint NOT NULL DEFAULT 100,
  provider_metadata jsonb NOT NULL DEFAULT '{}'::jsonb, submitted_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE public.tenant_maintenance_payments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id uuid NOT NULL, amount_cents integer NOT NULL DEFAULT 0,
  next_day_count integer NOT NULL DEFAULT 0, next_day_usage_cents integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now());
GRANT SELECT, INSERT, UPDATE ON public.checkalt_deposits, public.payment_transfers TO checksops;
GRANT SELECT ON public.check_billing_events TO checksops;
-- SQL 98's price functions, as that file defines them.
CREATE FUNCTION public.aws_check_billing_default_price_cents() RETURNS integer LANGUAGE sql STABLE
  SECURITY DEFINER SET search_path = public SET row_security = off AS $$
  SELECT c.price_per_check_cents FROM public.check_billing_config c WHERE c.active = true ORDER BY c.created_at DESC LIMIT 1 $$;
CREATE FUNCTION public.aws_check_billing_charges_when_per_check_off() RETURNS boolean LANGUAGE sql IMMUTABLE
  SET search_path = public AS $$ SELECT true $$;
INSERT INTO public.check_billing_config (price_per_check_cents) VALUES (300);
INSERT INTO public.tenants VALUES ('${T_RATES}', false, NULL, 70, 120), ('${T_PLAIN}', false, NULL, NULL, NULL);
INSERT INTO public.check_intake_items VALUES
  ('${CHECK_1}', '${T_RATES}', 'deposited', '${CLAIM}'),
  ('${CHECK_2}', '${T_PLAIN}', 'deposited', NULL);
RESET ROLE;
`;

test('SQL 198: Standard sends bill moov_standard at 50 cents; next-day and same-day unchanged; one fee per recipient, voided on failure (PostgreSQL 16)', { timeout: 240000, skip: pgSkipReason() || false }, async () => {
  const { default: pg } = await import('pg');
  const server = startPg('pg-sql198-fee-', 61995);
  const superuser = new pg.Client({ host: server.host, port: server.port, user: 'ubuntu', database: 'postgres' });
  const owner = new pg.Client({ host: server.host, port: server.port, user: 'checksops_admin', database: 'postgres' });
  const api = new pg.Client({ host: server.host, port: server.port, user: 'checksops', database: 'postgres' });
  const events = async (where = 'true') => (await superuser.query(
    `SELECT event_type, payment_transfer_id, claim_id, unit_price_cents, status, source_kind
       FROM public.check_billing_events WHERE ${where} ORDER BY created_at`)).rows;
  try {
    await superuser.connect();
    await superuser.query(SCHEMA);
    await owner.connect();
    await api.connect();

    // Without SQL 120 the file refuses and changes nothing.
    await assert.rejects(owner.query(fs.readFileSync(SQL_198, 'utf8')), (error) => {
      assert.equal(error.code, '55000');
      assert.match(error.message, /^sql198_prerequisite_missing: function aws_send_speed_fee_type\(text\) \(SQL 120\), function aws_send_speed_fee_cents\(uuid, text\) \(SQL 120\), function aws_record_send_speed_fee\(\) \(SQL 120\)$/);
      return true;
    });
    await owner.query(fs.readFileSync(SQL_120, 'utf8'));

    const leg = async (role, meta, speed, tenant = T_RATES, check = CHECK_1) => (await api.query(
      `INSERT INTO public.payment_transfers (tenant_id, status, speed, leg_role, check_id, provider_metadata)
       VALUES ($1, 'ready', $2, $3, $4, $5::jsonb) RETURNING id`,
      [tenant, speed, role, check, JSON.stringify(meta)])).rows[0].id;
    const setStatus = (id, status) => api.query('UPDATE public.payment_transfers SET status = $2 WHERE id = $1', [id, status]);

    // Before SQL 198 (SQL 120 alone): a 'standard' send is billed as next-day at the tenant's rate.
    const before = await leg('send_wallet', { request_hash: 'b0', recipient_index: 0 }, 'standard');
    const beforeBank = await leg('send_bank', { request_hash: 'b0', recipient_index: 0 }, 'standard');
    await setStatus(before, 'submitting');
    assert.deepEqual((await events(`payment_transfer_id = '${before}'`)).map((e) => [e.event_type, e.unit_price_cents]), [['moov_next_day', 70]]);

    await owner.query(fs.readFileSync(SQL_198, 'utf8'));
    // A recorded fee is never re-priced.
    assert.deepEqual((await events(`payment_transfer_id = '${before}'`)).map((e) => [e.event_type, e.unit_price_cents]), [['moov_next_day', 70]]);
    // The same recipient's other leg posted after SQL 198: its fee is the one recorded before (found whatever its
    // type), not a second moov_standard fee; when every leg fails, that fee is voided.
    await setStatus(beforeBank, 'submitting');
    assert.deepEqual((await events(`payment_transfer_id IN ('${before}', '${beforeBank}')`)).map((e) => [e.event_type, e.unit_price_cents, e.status]), [['moov_next_day', 70, 'recorded']]);
    await setStatus(before, 'failed');
    assert.equal((await events(`payment_transfer_id = '${before}'`))[0].status, 'recorded');
    await setStatus(beforeBank, 'failed');
    assert.deepEqual((await events(`payment_transfer_id IN ('${before}', '${beforeBank}')`)).map((e) => [e.event_type, e.status]), [['moov_next_day', 'voided']]);

    // The two functions, directly.
    const type = async (speed) => (await superuser.query('SELECT public.aws_send_speed_fee_type($1) AS t', [speed])).rows[0].t;
    assert.equal(await type('same_day'), 'moov_same_day');
    assert.equal(await type('moov-same-day'), 'moov_same_day');
    assert.equal(await type('next_day'), 'moov_next_day');
    assert.equal(await type('moov_next_day'), 'moov_next_day');
    assert.equal(await type('ACH'), 'moov_next_day');
    assert.equal(await type(null), 'moov_next_day');
    assert.equal(await type('standard'), 'moov_standard');
    assert.equal(await type('moov_standard'), 'moov_standard');
    assert.equal(await type('instant'), null);
    assert.equal(await type('rtp'), null);
    const cents = async (tenant, eventType) => (await superuser.query('SELECT public.aws_send_speed_fee_cents($1, $2) AS c', [tenant, eventType])).rows[0].c;
    assert.equal(await cents(T_RATES, 'moov_standard'), 50);
    assert.equal(await cents(T_PLAIN, 'moov_standard'), 50);
    assert.equal(await cents(T_RATES, 'moov_next_day'), 70);
    assert.equal(await cents(T_PLAIN, 'moov_next_day'), 75);
    assert.equal(await cents(T_RATES, 'moov_same_day'), 120);
    assert.equal(await cents(T_PLAIN, 'moov_same_day'), 100);

    // Sends through SQL 120's trigger: Standard (wallet part and bank shortfall for one recipient) is one
    // $0.50 fee; Next Day and Same Day as before.
    const sw = await leg('send_wallet', { request_hash: 's1', recipient_index: 0 }, 'standard', T_PLAIN, CHECK_2);
    const sb = await leg('send_bank', { request_hash: 's1', recipient_index: 0 }, 'standard', T_PLAIN, CHECK_2);
    const nd = await leg('send_wallet', { request_hash: 's2', recipient_index: 0 }, 'next_day', T_PLAIN, CHECK_2);
    const sd = await leg('send_wallet', { request_hash: 's3', recipient_index: 0 }, 'same_day', T_PLAIN, CHECK_2);
    for (const id of [sw, sb, nd, sd]) await setStatus(id, 'submitting');
    await setStatus(sw, 'pending');
    const sent = await events(`payment_transfer_id IN ('${sw}', '${sb}', '${nd}', '${sd}')`);
    assert.deepEqual(sent.map((e) => [e.event_type, e.unit_price_cents, e.source_kind, e.status]), [
      ['moov_standard', 50, 'moov_standard', 'recorded'],
      ['moov_next_day', 75, 'moov_next_day', 'recorded'],
      ['moov_same_day', 100, 'moov_same_day', 'recorded'],
    ]);
    assert.equal(sent[0].payment_transfer_id, sw);
    // The claim of the check, through the leg (SQL 120).
    const claimed = await leg('send_wallet', { request_hash: 's4', recipient_index: 0 }, 'standard');
    await setStatus(claimed, 'submitting');
    assert.deepEqual((await events(`payment_transfer_id = '${claimed}'`)).map((e) => [e.event_type, e.unit_price_cents, e.claim_id]), [['moov_standard', 50, CLAIM]]);

    // Every leg of a Standard recipient failed or canceled: voided; one leg still out: kept.
    await setStatus(sb, 'failed');
    assert.equal((await events(`payment_transfer_id = '${sw}'`))[0].status, 'recorded');
    await setStatus(sw, 'failed');
    assert.equal((await events(`payment_transfer_id = '${sw}'`))[0].status, 'voided');
    await setStatus(claimed, 'canceled');
    assert.equal((await events(`payment_transfer_id = '${claimed}'`))[0].status, 'voided');

    // The invoice columns.
    const cols = (await superuser.query(`SELECT column_name, data_type, is_nullable, column_default FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'tenant_maintenance_payments' AND column_name IN ('standard_count', 'standard_usage_cents') ORDER BY column_name`)).rows;
    assert.deepEqual(cols.map((c) => [c.column_name, c.data_type, c.is_nullable, c.column_default]), [
      ['standard_count', 'integer', 'NO', '0'], ['standard_usage_cents', 'integer', 'NO', '0'],
    ]);
    // EXECUTE for the owner only, as SQL 120 left them.
    for (const fn of ['public.aws_send_speed_fee_type(text)', 'public.aws_send_speed_fee_cents(uuid, text)', 'public.aws_record_send_speed_fee()']) {
      for (const role of ['checksops', 'public']) {
        assert.equal((await superuser.query('SELECT has_function_privilege($1, $2, \'EXECUTE\') AS a', [role, fn])).rows[0].a, false, `${role} ${fn}`);
      }
    }

    // A re-run changes nothing.
    await owner.query(fs.readFileSync(SQL_198, 'utf8'));
    assert.equal((await events("event_type = 'moov_standard'")).length, 2);

    // A live CHECK on event_type of the IN-list form gets 'moov_standard' appended (same name, validity kept); a
    // re-run keeps it; any other shape is refused.
    await superuser.query("ALTER TABLE public.check_billing_events ADD CONSTRAINT check_billing_events_event_type_check CHECK (event_type IN ('check_processing', 'moov_next_day', 'moov_same_day', 'it''s')) NOT VALID");
    await superuser.query('ALTER TABLE public.check_billing_events OWNER TO checksops_admin');
    await owner.query(fs.readFileSync(SQL_198, 'utf8'));
    const def = async () => (await superuser.query(`SELECT pg_get_constraintdef(oid) AS d, convalidated FROM pg_constraint
      WHERE conrelid = 'public.check_billing_events'::regclass AND conname = 'check_billing_events_event_type_check'`)).rows[0];
    let check = await def();
    assert.equal(check.d, "CHECK ((event_type = ANY (ARRAY['check_processing'::text, 'moov_next_day'::text, 'moov_same_day'::text, 'it''s'::text, 'moov_standard'::text]))) NOT VALID");
    assert.equal(check.convalidated, false);
    await owner.query(fs.readFileSync(SQL_198, 'utf8'));
    check = await def();
    assert.equal((check.d.match(/moov_standard/g) || []).length, 1);
    await superuser.query('ALTER TABLE public.check_billing_events DROP CONSTRAINT check_billing_events_event_type_check');
    await superuser.query("ALTER TABLE public.check_billing_events ADD CONSTRAINT check_billing_events_event_type_check CHECK (event_type <> 'x')");
    await assert.rejects(owner.query(fs.readFileSync(SQL_198, 'utf8')), (error) => {
      assert.equal(error.code, '55000');
      assert.match(error.message, /^sql198_event_type_check_unrecognized: check_billing_events_event_type_check: /);
      return true;
    });
  } finally {
    await api.end().catch(() => {});
    await owner.end().catch(() => {});
    await superuser.end().catch(() => {});
    server.stop();
  }
});
