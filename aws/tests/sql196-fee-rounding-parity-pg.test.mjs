/**
 * SQL 196 (aws/workflows/sql/196_check_auto_payouts.sql) on PostgreSQL 16: the shares in cents that
 * public.aws_check_auto_payout_shares(uuid) returns equal what the browser pre-fills
 * (src/lib/payments/stakeholderFeeMath.ts feePayoutDollars), case by case. The file computes them in float8 with the
 * browser's operations in the browser's order and rounds a half up as Math.round does; this test imports the TypeScript
 * function itself and compares, so a change on either side shows here.
 *
 *   - the named cases carry the cents the browser shows: products that fall just under a half in double precision
 *     (50 percent of $1.13 is 56 cents, 35 percent of $0.70 is 24, 15 percent of $4.30 is 64), exact halves (rounded up,
 *     where PostgreSQL's round(float8) would round to even), 100 percent, 0 percent, a flat fee, no fee, no amount;
 *   - a sweep of 240 percent-and-amount pairs and 10 flat amounts agrees with the browser.
 *
 * It imports TypeScript, so it needs --experimental-strip-types (node --experimental-strip-types --test
 * aws/tests/*.test.mjs, as AWS Migration CI runs the suite) and is not in the deployment-guard job's list, which runs
 * plain node --test; aws/tests/sql196-check-auto-payouts-pg.test.mjs, which is in that list, imports no TypeScript.
 * The file is applied as the non-superuser checksops_admin login after the real SQL 97 and SQL 106.
 *
 * Run: node --experimental-strip-types --test aws/tests/sql196-fee-rounding-parity-pg.test.mjs (needs PostgreSQL 16; as
 * root the PG helpers run the server as the ubuntu account).
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { TENANT_A, pgSkipReason, releaseFixture } from './helpers/release-sql-pg.mjs';
// The browser's own fee arithmetic.
import { feeFromRecord, feePayoutDollars } from '../../src/lib/payments/stakeholderFeeMath.ts';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const TEXT = read('aws/workflows/sql/196_check_auto_payouts.sql');
const SQL97 = read('aws/workflows/sql/97_financial_stepup_log_server_writer.sql');
const SQL106 = read('aws/workflows/sql/106_financial_stepup_log_append_only.sql');
const CHECK = 'c1960000-0000-4000-8000-0000000c00a0';
const ACCOUNT = 'c1960000-0000-4000-8000-0000000acca0';
const LINK = 'c1960000-0000-4000-8000-000000000a0f';

/**
 * What SQL 196 reads beyond the release fixture, as aws/tests/sql196-check-auto-payouts-pg.test.mjs builds it, and one
 * check with one stakeholder. Run as the superuser before the handover to checksops_admin.
 */
const BASE_SCHEMA = `
DO $stage$ BEGIN
  IF pg_catalog.to_regtype('public.check_stage') IS NULL THEN
    CREATE TYPE public.check_stage AS ENUM ('review', 'loss_draft', 'endorsing', 'ready_for_deposit', 'deposited',
      'returned', 'funds_released', 'disbursed_externally');
  END IF;
END $stage$;
ALTER TABLE public.check_intake_items ADD COLUMN IF NOT EXISTS amount numeric(12,2),
  ADD COLUMN IF NOT EXISTS status text, ADD COLUMN IF NOT EXISTS check_stage public.check_stage;
CREATE TABLE IF NOT EXISTS public.payment_transfers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id uuid NOT NULL, provider text NOT NULL DEFAULT 'moov',
  environment text NOT NULL DEFAULT 'sandbox', status text NOT NULL DEFAULT 'draft', idempotency_key text,
  amount_cents bigint NOT NULL, check_id uuid, leg_role text, created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT payment_transfers_amount_positive CHECK (amount_cents > 0));
ALTER TABLE public.payment_transfers ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.check_stakeholders
  ADD COLUMN IF NOT EXISTS fee_type text CONSTRAINT check_stakeholders_fee_type_check
    CHECK (fee_type IN ('percent', 'flat')),
  ADD COLUMN IF NOT EXISTS fee_percent numeric(7,4) CONSTRAINT check_stakeholders_fee_percent_check
    CHECK (fee_percent >= 0 AND fee_percent <= 100),
  ADD COLUMN IF NOT EXISTS fee_amount numeric(12,2) CONSTRAINT check_stakeholders_fee_amount_check
    CHECK (fee_amount >= 0);
CREATE TABLE public.checkalt_deposits (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), check_intake_item_id uuid, tenant_id uuid,
  status text NOT NULL DEFAULT 'pending', submitted_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE public.check_audit_log (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), check_id uuid NOT NULL, event_type text NOT NULL,
  event_description text, event_data jsonb DEFAULT '{}'::jsonb, actor_id uuid, tenant_id uuid,
  created_at timestamptz DEFAULT now());
ALTER TABLE public.checkalt_deposits ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.check_audit_log ENABLE ROW LEVEL SECURITY;
`;
const SCHEMA = [
  'GRANT UPDATE, DELETE ON TABLE public.financial_stepup_log TO checksops;',
  BASE_SCHEMA,
  `INSERT INTO public.check_intake_items (id, tenant_id, amount) VALUES ('${CHECK}', '${TENANT_A}', 100.00);
   INSERT INTO public.stakeholder_accounts (id, tenant_id, name) VALUES ('${ACCOUNT}', '${TENANT_A}', 'One');
   INSERT INTO public.check_stakeholders (id, check_intake_item_id, stakeholder_account_id, tenant_id, fee_type, fee_percent, fee_amount)
     VALUES ('${LINK}', '${CHECK}', '${ACCOUNT}', '${TENANT_A}', 'flat', NULL, 10.00);`,
];

test('PostgreSQL 16: SQL 196\'s shares in cents equal the browser\'s feePayoutDollars: the named half-cent cases and a sweep of 250 fees', { timeout: 600000 }, async (t) => {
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
  const fx = await releaseFixture(pg, 'pg-sql196-parity-', 62640, { extra: SCHEMA });
  const { admin, connectAs } = fx;
  try {
    const owner = await connectAs('checksops_admin');
    try {
      for (const text of [SQL106, SQL97, TEXT]) await owner.query(text);
    } finally {
      await owner.end();
    }
    // The shares in cents are the browser's: feePayoutDollars for the same row and check amount, case by case.
    const browserCents = (record, amount) => {
      const dollars = feePayoutDollars(feeFromRecord(record), Number(amount));
      return dollars === '' ? 0 : Math.round(Number(dollars) * 100);
    };
    const sqlCents = async (record, amount) => {
      await admin.query('UPDATE public.check_intake_items SET amount = $2 WHERE id = $1', [CHECK, amount]);
      await admin.query('UPDATE public.check_stakeholders SET fee_type = $2, fee_percent = $3, fee_amount = $4 WHERE id = $1',
        [LINK, record.fee_type, record.fee_percent, record.fee_amount]);
      // The row as the API returns it to the browser (numeric as text), and the function's answer.
      const read = (await admin.query(`SELECT s.fee_type, s.fee_percent::text AS fee_percent, s.fee_amount::text AS fee_amount, c.amount::text AS amount,
        public.aws_check_auto_payout_shares(c.id) AS shares
        FROM public.check_stakeholders s JOIN public.check_intake_items c ON c.id = s.check_intake_item_id WHERE s.id = $1`, [LINK])).rows[0];
      assert.equal(read.shares.stakeholders.length, 1);
      assert.equal(read.shares.total_cents, read.shares.stakeholders[0].cents);
      return { cents: read.shares.stakeholders[0].cents, browser: browserCents(read, read.amount) };
    };
    const percent = (value) => ({ fee_type: 'percent', fee_percent: value, fee_amount: null });
    const flat = (value) => ({ fee_type: 'flat', fee_percent: null, fee_amount: value });
    // The named cases, with the cents the browser shows: half cents and products that fall just under or over a half
    // in double precision.
    for (const [record, amount, cents] of [
      [percent('50'), '1.13', 56], // 56.49999999999999 in double precision: 56, where exact decimals would give 57
      [percent('35'), '0.70', 24], // 24.499999999999996
      [percent('15'), '4.30', 64], // 64.49999999999999
      [percent('33.3333'), '200.00', 6667],
      [percent('100'), '123.45', 12345],
      [percent('0'), '500.00', 0],
      [percent('50'), '0.01', 1], // 0.5: a half rounds up (round(float8) would give 0)
      [percent('50'), '0.03', 2],
      [percent('2.5'), '1.00', 3], // 2.5: up (round(float8) would give 2)
      [percent('10'), '1000.00', 10000],
      [flat('250.00'), '1000.00', 25000],
      [flat('1.15'), '1000.00', 115], // 114.99999999999999
      [flat('0.00'), '1000.00', 0],
      [{ fee_type: null, fee_percent: null, fee_amount: null }, '1000.00', 0],
      [percent('50'), '0.00', 0],
    ]) {
      const got = await sqlCents(record, amount);
      const label = `${JSON.stringify(record)} of ${amount}`;
      assert.equal(got.browser, cents, `the browser: ${label}`);
      assert.equal(got.cents, cents, `SQL: ${label}`);
    }
    // A sweep: every pair agrees with the browser.
    let compared = 0;
    for (const p of ['0.0001', '0.5', '1', '2.5', '7.5', '12.5', '15', '17.5', '33.3333', '35', '37.5', '50', '66.6667', '87.5', '99.9999', '100']) {
      for (const amount of ['0.01', '0.03', '0.05', '0.70', '1.00', '1.13', '1.15', '2.30', '4.30', '10.05', '200.00', '999.99', '1234.56', '1005.35', '9999999.99']) {
        const got = await sqlCents(percent(p), amount);
        assert.equal(got.cents, got.browser, `${p} percent of ${amount}`);
        compared += 1;
      }
    }
    for (const value of ['0.01', '0.29', '0.57', '1.10', '1.15', '4.35', '8.20', '19.99', '1005.35', '9999999.99']) {
      const got = await sqlCents(flat(value), '100.00');
      assert.equal(got.cents, got.browser, `flat ${value}`);
      assert.equal(got.cents, Math.round(Number(value) * 100));
      compared += 1;
    }
    assert.equal(compared, 250);
  } finally {
    await fx.close();
  }
});
