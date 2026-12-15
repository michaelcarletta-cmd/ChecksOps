/**
 * Auto-payout job against the real SQL 196 on PostgreSQL 16 (aws/functions/api/auto-payout.mjs).
 *
 * aws/tests/auto-payout.test.mjs plays SQL 196's claim and finish with a fake. This test runs the job's own statements
 * (the claim, what the claim retired, the rows left claimed, the legs, the finish) and the send's authority lookup
 * (providers/production/moov-send.mjs loadAutoPayoutAuthority) as the API login against the real migration, under the
 * real row security of check_auto_payouts, payment_transfers and financial_stepup_log. The payment itself is replaced:
 * `deps.autoPayoutSend` stands where the send is, checks the authority on the job's own connection as the member the
 * job bound, and writes the legs a payment would have written. No provider is called.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { runAutoPayout } from '../functions/api/auto-payout.mjs';
import {
  AUTO_PAYOUT_AUTOMATION_KIND,
  loadAutoPayoutAuthority,
} from '../functions/api/providers/production/moov-send.mjs';
import { MEMBER_A, MEMBER_B, PLATFORM_OWNER, TENANT_A, TENANT_B, pgSkipReason, releaseFixture } from './helpers/release-sql-pg.mjs';
import { policyBlock } from './helpers/stakeholder-policies-pg.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '../..');
const file = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const SQL97 = file('aws/workflows/sql/97_financial_stepup_log_server_writer.sql');
const SQL106 = file('aws/workflows/sql/106_financial_stepup_log_append_only.sql');
const SQL196 = file('aws/workflows/sql/196_check_auto_payouts.sql');

const TENANT_C = 'd1970000-0000-4000-8000-0000000000c0'; // a company the job is not asked about
const OWNER_C = 'd1970000-0000-4000-8000-0000000000c1';
const ACCOUNT = Object.freeze({ a1: 'd1970000-0000-4000-8000-00000000aa01', a2: 'd1970000-0000-4000-8000-00000000aa02', b1: 'd1970000-0000-4000-8000-00000000bb01', c1: 'd1970000-0000-4000-8000-00000000cc01' });
const LOGIN_SESSION = 'd1970000-sub:jti:d1970000-origin';

/** In the order they are armed (the claim's order). Each is a $100.00 check; `after` happens between turn-on and job. */
const CASES = Object.freeze([
  { name: 'changed', tenant: TENANT_A, deposit: 'cleared', setFee: 10.01 },
  { name: 'over', tenant: TENANT_A, deposit: 'cleared', setFee: 100.01 },
  { name: 'pay_two', tenant: TENANT_A, deposit: 'cleared', two: true },
  { name: 'not_cleared', tenant: TENANT_A, deposit: 'submitted' },
  { name: 'pay_b', tenant: TENANT_B, deposit: 'Cleared' },
  { name: 'unlisted', tenant: TENANT_C, deposit: 'cleared' },
  { name: 'never_sent', tenant: TENANT_A, deposit: 'cleared' },
].map((c, i) => Object.freeze({
  ...c,
  check: `d1970000-0000-4000-8000-0000000c${String(i + 1).padStart(4, '0')}`,
  link: `d1970000-0000-4000-8000-0000000d${String(i + 1).padStart(4, '0')}`,
  link2: `d1970000-0000-4000-8000-0000000e${String(i + 1).padStart(4, '0')}`,
})));
const CASE = Object.fromEntries(CASES.map((c) => [c.name, c]));
const MEMBER = Object.freeze({ [TENANT_A]: MEMBER_A, [TENANT_B]: MEMBER_B, [TENANT_C]: OWNER_C });
const FIRST_ACCOUNT = Object.freeze({ [TENANT_A]: ACCOUNT.a1, [TENANT_B]: ACCOUNT.b1, [TENANT_C]: ACCOUNT.c1 });

/** What SQL 196 and the job read beyond the release fixture, as aws/tests/auto-payout-dry-run-pg.test.mjs builds it. */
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
ALTER TABLE public.payment_transfers ADD COLUMN IF NOT EXISTS provider_transfer_id text,
  ADD COLUMN IF NOT EXISTS provider_metadata jsonb NOT NULL DEFAULT '{}'::jsonb;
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
const stakeholderRows = (c) => {
  const first = FIRST_ACCOUNT[c.tenant];
  if (c.two) {
    return [
      `('${c.link}', '${c.check}', '${first}', '${c.tenant}', 'percent', 33.3333, NULL)`,
      `('${c.link2}', '${c.check}', '${ACCOUNT.a2}', '${c.tenant}', 'flat', NULL, 20.00)`,
    ];
  }
  return [`('${c.link}', '${c.check}', '${first}', '${c.tenant}', 'flat', NULL, 10.00)`];
};
const SCHEMA = [
  'GRANT UPDATE, DELETE ON TABLE public.financial_stepup_log TO checksops;',
  BASE_SCHEMA,
  // The real SELECT policies the job and the send read under.
  policyBlock('12_final_select_policies.sql', 'aws_select_checkalt_deposits'),
  policyBlock('12_final_select_policies.sql', 'aws_select_payment_transfers'),
  'GRANT SELECT ON TABLE public.checkalt_deposits, public.payment_transfers TO checksops, authenticated;',
  `INSERT INTO public.tenants (id, name) VALUES ('${TENANT_C}', 'C');
   INSERT INTO public.tenant_users (tenant_id, user_id, role) VALUES ('${TENANT_C}', '${OWNER_C}', 'owner');
   INSERT INTO public.stakeholder_accounts (id, tenant_id, name) VALUES
     ('${ACCOUNT.a1}', '${TENANT_A}', 'One'), ('${ACCOUNT.a2}', '${TENANT_A}', 'Two'), ('${ACCOUNT.b1}', '${TENANT_B}', 'B'),
     ('${ACCOUNT.c1}', '${TENANT_C}', 'C');
   INSERT INTO public.check_intake_items (id, tenant_id, amount) VALUES
     ${CASES.map((c) => `('${c.check}', '${c.tenant}', 100.00)`).join(', ')};
   INSERT INTO public.check_stakeholders (id, check_intake_item_id, stakeholder_account_id, tenant_id, fee_type, fee_percent, fee_amount) VALUES
     ${CASES.flatMap(stakeholderRows).join(', ')};`,
];

/** A step-up row as the server writes it (SQL 97: app.stepup_writer set in the inserting transaction). */
async function stepUp(admin, user, tenant) {
  await admin.query('BEGIN');
  try {
    await admin.query("SELECT set_config('app.stepup_writer', '1', true)");
    const { rows } = await admin.query(`INSERT INTO public.financial_stepup_log (user_id, tenant_id, action_key, factor_type, succeeded, metadata, created_at)
      VALUES ($1, $2, 'payout.auto_arm', 'totp', true, $3::jsonb, clock_timestamp() - make_interval(secs => 5)) RETURNING id::text`,
    [user, tenant, JSON.stringify({ source: 'app_financial_totp', login_session: LOGIN_SESSION })]);
    await admin.query('COMMIT');
    return rows[0].id;
  } catch (error) {
    await admin.query('ROLLBACK');
    throw error;
  }
}

async function asApi(api, user, sql, params) {
  await api.query('BEGIN');
  try {
    if (user) await api.query("SELECT set_config('request.app_user_id', $1, true)", [user]);
    const res = await api.query(sql, params);
    await api.query('COMMIT');
    return res.rows;
  } catch (error) {
    await api.query('ROLLBACK');
    throw error;
  }
}

test('PostgreSQL 16: the job claims through SQL 196, pays only what the claim returned, and records the outcome through SQL 196', { timeout: 600000 }, async (t) => {
  const reason = pgSkipReason();
  if (reason) { t.skip(reason); return; }
  let pg;
  try { pg = (await import('pg')).default; } catch { t.skip('pg module is not installed'); return; }
  const fx = await releaseFixture(pg, 'pg-payout-job-', 63600, { extra: SCHEMA });
  try {
    const owner = await fx.connectAs('checksops_admin');
    try {
      for (const text of [SQL106, SQL97, SQL196]) await owner.query(text);
    } finally {
      await owner.end();
    }
    const { admin } = fx;
    const api = await fx.connectAs('checksops');
    const job = await fx.connectAs('checksops');
    try {
      const stepups = {};
      for (const c of CASES) {
        stepups[c.name] = await stepUp(admin, MEMBER[c.tenant], c.tenant);
        const [{ result }] = await asApi(api, MEMBER[c.tenant], 'SELECT public.aws_set_check_auto_payout($1, true, $2) AS result', [c.check, stepups[c.name]]);
        assert.deepEqual([result.ok, result.status], [true, 'armed'], c.name);
      }
      for (const c of CASES) {
        await admin.query('INSERT INTO public.checkalt_deposits (check_intake_item_id, tenant_id, status) VALUES ($1, $2, $3)', [c.check, c.tenant, c.deposit]);
        await admin.query("UPDATE public.check_intake_items SET check_stage = 'deposited' WHERE id = $1", [c.check]);
        if (c.setFee !== undefined) await admin.query('UPDATE public.check_stakeholders SET fee_amount = $2 WHERE id = $1', [c.link, c.setFee]);
      }
      const payout = async (c) => (await admin.query(`SELECT status, last_error, send_key::text AS send_key, enabled_by::text AS enabled_by,
        snapshot, finished_at IS NOT NULL AS finished FROM public.check_auto_payouts WHERE check_id = $1`, [c.check])).rows[0];
      const audit = async (c) => (await admin.query('SELECT event_type FROM public.check_audit_log WHERE check_id = $1 ORDER BY created_at, event_type', [c.check])).rows.map((r) => r.event_type);

      /**
       * Stands where the send is. It runs on the job's connection, inside the transaction the job bound to the member, so
       * the authority lookup is the real statement under the real row security. `legs` says what the payment "did".
       */
      const sends = [];
      const sendWith = (legsFor) => async ({ client, mapping, environment, automation, startedAt }) => {
        const who = (await client.query("SELECT current_setting('request.app_user_id', true) AS id")).rows[0].id;
        const authority = await loadAutoPayoutAuthority(client, { automation, userId: mapping.application_user_id, tenantId: automation.tenantId });
        sends.push({ who, environment, automation, startedAt: Number.isFinite(startedAt), authority });
        if (!authority.ok) return { ok: false, statusCode: 403, error: authority.error };
        const statuses = legsFor(authority);
        if (!statuses) return { ok: false, statusCode: 503, error: 'provider_unreachable' };
        for (const [index, recipient] of authority.body.recipients.entries()) {
          await admin.query(`INSERT INTO public.payment_transfers (tenant_id, status, idempotency_key, amount_cents, check_id, leg_role, provider_metadata)
            VALUES ($1, $2, $3, $4, $5, 'send_wallet', $6::jsonb)`,
          [automation.tenantId, statuses[index], `send:${automation.sendKey}:${index}:wallet`, recipient.amount_cents, automation.checkId,
            JSON.stringify({ leg_index: index, recipient_index: index, recipient_kind: recipient.kind, recipient_id: recipient.stakeholder_account_id })]);
        }
        return { ok: true, statusCode: 200, liveProviderCalled: false };
      };
      const LISTED = [TENANT_A, TENANT_B];
      const run = (send, { actor = PLATFORM_OWNER } = {}) => runAutoPayout({
        client: job, actorId: actor, tenantIds: LISTED, mode: 'sandbox', deps: { autoPayoutSend: send },
      });

      // Not the platform owner: nothing is read, claimed or sent.
      const asMember = await run(sendWith(() => ['submitted', 'submitted']), { actor: MEMBER_A });
      assert.deepEqual([asMember.ok, asMember.statusCode, asMember.error, sends.length], [false, 403, 'scheduled_actor_not_platform_owner', 0]);
      assert.equal((await payout(CASE.pay_two)).status, 'armed');

      // Run 1: the claim retires 'changed' and 'over', then stamps 'pay_two'; it is paid and finished 'paid'.
      const first = await run(sendWith(() => ['submitted', 'pending']));
      assert.deepEqual([first.ok, first.claimed, first.claimCalls, first.paid, first.notPaid, first.armed, first.waitingForDeposit], [true, true, 3, 1, 2, 6, 1], JSON.stringify(first));
      assert.deepEqual(first.checks.map((c) => [c.check_id, c.phase, c.outcome, c.reason, c.legs, c.recipients]), [
        [CASE.changed.check, 'claim', 'stale', 'shares_changed_since_enabled', 0, 0],
        [CASE.over.check, 'claim', 'over_allocated', 'shares_exceed_check_amount', 0, 0],
        [CASE.pay_two.check, 'claim', 'paid', 'paid', 2, 2],
      ]);
      const paid = await payout(CASE.pay_two);
      assert.deepEqual([paid.status, paid.last_error, paid.finished], ['paid', null, true]);
      assert.ok((await audit(CASE.pay_two)).includes('auto_payout_claimed') && (await audit(CASE.pay_two)).includes('auto_payout_paid'));
      // The send ran as the member who turned it on, with the claimed row's key, and the authority built the snapshot's payment.
      assert.equal(sends.length, 1);
      assert.deepEqual([sends[0].who, sends[0].environment, sends[0].startedAt, sends[0].authority.ok], [MEMBER_A, 'sandbox', true, true]);
      assert.deepEqual(sends[0].automation, { kind: AUTO_PAYOUT_AUTOMATION_KIND, tenantId: TENANT_A, checkId: CASE.pay_two.check, sendKey: paid.send_key });
      assert.deepEqual([sends[0].authority.row.stepup_log_id, sends[0].authority.row.plan_window_open, sends[0].authority.row.stepup_ok], [stepups.pay_two, true, true]);
      assert.deepEqual(sends[0].authority.body, {
        idempotency_key: paid.send_key, purpose: 'send', check_id: CASE.pay_two.check, speed: 'standard',
        recipients: paid.snapshot.stakeholders.map((s) => ({ kind: 'stakeholder', stakeholder_account_id: s.stakeholder_account_id, amount_cents: Number(s.cents) })),
      });
      assert.deepEqual(paid.snapshot.stakeholders.map((s) => Number(s.cents)), [3333, 2000]);
      assert.deepEqual([(await payout(CASE.not_cleared)).status, (await payout(CASE.unlisted)).status, (await payout(CASE.pay_b)).status], ['armed', 'armed', 'armed']);

      // The authority, against the real rows: a finished row, another key, another member, a member of another company.
      const authorityAs = async (user, automation) => {
        await job.query('BEGIN');
        try {
          await job.query("SELECT set_config('request.app_user_id', $1, true)", [user]);
          return await loadAutoPayoutAuthority(job, { automation, userId: user, tenantId: automation.tenantId });
        } finally {
          await job.query('ROLLBACK');
        }
      };
      assert.deepEqual(await authorityAs(MEMBER_A, sends[0].automation), { ok: false, error: 'auto_payout_not_claimed' }, 'paid is not claimed');

      // Run 2: 'pay_b' is claimed; its payment sends nothing the provider accepts and it is finished 'failed'.
      const second = await run(sendWith(() => ['failed']));
      assert.deepEqual(second.checks.map((c) => [c.check_id, c.outcome, c.reason]), [[CASE.pay_b.check, 'failed', 'send_failed']]);
      assert.deepEqual([(await payout(CASE.pay_b)).status, (await payout(CASE.pay_b)).last_error], ['failed', 'send_failed']);
      assert.equal(sends[1].who, MEMBER_B);

      // Run 3: 'never_sent' is claimed and the payment cannot start (a reason that may pass): it stays claimed.
      const third = await run(sendWith(() => null));
      assert.deepEqual(third.checks.map((c) => [c.check_id, c.outcome, c.reason]), [[CASE.never_sent.check, 'claimed', 'provider_unreachable']]);
      const stuck = await payout(CASE.never_sent);
      assert.equal(stuck.status, 'claimed');
      const stuckAutomation = { kind: AUTO_PAYOUT_AUTOMATION_KIND, tenantId: TENANT_A, checkId: CASE.never_sent.check, sendKey: stuck.send_key };
      assert.equal((await authorityAs(MEMBER_A, stuckAutomation)).ok, true);
      assert.deepEqual(await authorityAs(MEMBER_A, { ...stuckAutomation, sendKey: paid.send_key }), { ok: false, error: 'auto_payout_not_claimed' });
      assert.deepEqual(await authorityAs(MEMBER_B, stuckAutomation), { ok: false, error: 'auto_payout_not_claimed' }, 'row security hides another company\'s row');
      // SQL 196 itself refuses to turn a claimed row off.
      await assert.rejects(asApi(api, MEMBER_A, 'SELECT public.aws_set_check_auto_payout($1, false, NULL) AS result', [CASE.never_sent.check]), /auto_payout_in_progress/);

      // Run 4, at once: the row is too young to be another run's leftover, so it is not touched; nothing else is cleared.
      const before = sends.length;
      const fourth = await run(sendWith(() => ['submitted']));
      assert.deepEqual([fourth.checks.length, fourth.claimed, fourth.claimCalls, sends.length - before, (await payout(CASE.never_sent)).status], [0, false, 1, 0, 'claimed']);

      // Two minutes later (inside the planning window): the same payment is tried again with the same key.
      await admin.query("UPDATE public.check_auto_payouts SET claimed_at = now() - interval '2 minutes' WHERE check_id = $1", [CASE.never_sent.check]);
      const fifth = await run(sendWith(() => null));
      assert.deepEqual(fifth.checks.map((c) => [c.check_id, c.phase, c.outcome, c.reason]), [[CASE.never_sent.check, 'settle', 'claimed', 'provider_unreachable']]);
      assert.deepEqual(sends.at(-1).automation, stuckAutomation, 'the same send key');

      // Twenty minutes after the claim with no leg: recorded 'failed', nothing sent, through SQL 196's finish.
      await admin.query("UPDATE public.check_auto_payouts SET claimed_at = now() - interval '20 minutes' WHERE check_id = $1", [CASE.never_sent.check]);
      const sentBefore = sends.length;
      const sixth = await run(sendWith(() => ['submitted']));
      assert.deepEqual(sixth.checks.map((c) => [c.check_id, c.phase, c.outcome, c.reason]), [[CASE.never_sent.check, 'settle', 'failed', 'claim_expired_unsent']]);
      assert.deepEqual([sends.length, (await payout(CASE.never_sent)).status, (await payout(CASE.never_sent)).last_error], [sentBefore, 'failed', 'claim_expired_unsent']);
      assert.ok((await audit(CASE.never_sent)).includes('auto_payout_failed'));

      // Nothing of the unlisted company moved, and no leg exists but the ones the stand-in wrote.
      assert.equal((await payout(CASE.unlisted)).status, 'armed');
      const legs = (await admin.query('SELECT check_id::text, status FROM public.payment_transfers ORDER BY created_at, idempotency_key')).rows;
      assert.deepEqual(legs.map((l) => [l.check_id, l.status]), [
        [CASE.pay_two.check, 'submitted'], [CASE.pay_two.check, 'pending'], [CASE.pay_b.check, 'failed'],
      ]);
      // A run with nothing to do claims nothing and changes nothing.
      const last = await run(sendWith(() => ['submitted']));
      assert.deepEqual([last.ok, last.claimed, last.checks.length, last.armed, last.waitingForDeposit], [true, false, 0, 1, 1]);
    } finally {
      await api.end();
      await job.end();
    }
  } finally {
    await fx.close();
  }
});
