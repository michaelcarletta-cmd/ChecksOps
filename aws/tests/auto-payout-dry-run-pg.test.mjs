/**
 * The auto-payout dry run against the real SQL 196 on PostgreSQL 16, side by side with the real claim.
 *
 * The practice-mode job (aws/functions/api/auto-payout-dry-run.mjs) must never call
 * public.aws_auto_payouts_claim, because the claim writes. It applies the claim's decision itself. This test proves
 * the two agree: on one set of armed rows it runs the job first (as checksops, the API login, for the platform-owner
 * actor, under the real SELECT policies of public.check_auto_payouts, public.check_intake_items,
 * public.checkalt_deposits and public.tenants), checks that not one row or audit entry changed, then runs the real
 * claim with the same companies and the same limit and requires:
 *   - the checks the claim returns are exactly the checks the job said it would pay, with the same shares;
 *   - every row the claim marked (stale with its last_error, or over_allocated) is the row the job said it would mark,
 *     with the same reason and the same target status;
 *   - every row the claim left armed (deposit not cleared, a deposit of another company, a check that moved to another
 *     company, or beyond the run's limit) is one the job reported as not taken, and none of them was evaluated;
 *   - a company that is not listed, and a row that is turned off, appear in neither.
 * It runs twice: first with a limit of 3 (the claim's ORDER BY and LIMIT), then with the default limit on what is left.
 *
 * SQL 97, SQL 106 and SQL 196 are the real files, applied as the owner login (checksops_admin), the way
 * aws/tests/sql196-check-auto-payouts-pg.test.mjs applies them; every row is armed through SQL 196's own setter with
 * a server-written payout.auto_arm step-up.
 *
 * Run: node --test aws/tests/auto-payout-dry-run-pg.test.mjs (needs PostgreSQL 16; as root the PG helpers run the
 * server as the ubuntu account).
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { ARMED_SQL, runAutoPayoutDryRun } from '../functions/api/auto-payout-dry-run.mjs';
import { MEMBER_A, MEMBER_B, PLATFORM_OWNER, TENANT_A, TENANT_B, pgSkipReason, releaseFixture } from './helpers/release-sql-pg.mjs';
import { policyBlock } from './helpers/stakeholder-policies-pg.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '../..');
const file = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const SQL97 = file('aws/workflows/sql/97_financial_stepup_log_server_writer.sql');
const SQL106 = file('aws/workflows/sql/106_financial_stepup_log_append_only.sql');
const SQL196 = file('aws/workflows/sql/196_check_auto_payouts.sql');

const TENANT_C = 'd1960000-0000-4000-8000-0000000000c0'; // a company the job is not asked about
const OWNER_C = 'd1960000-0000-4000-8000-0000000000c1';
const NO_SUCH_TENANT = 'd1960000-0000-4000-8000-0000000000ee';
const ACCOUNT = Object.freeze({ a1: 'd1960000-0000-4000-8000-00000000aa01', a2: 'd1960000-0000-4000-8000-00000000aa02', b1: 'd1960000-0000-4000-8000-00000000bb01', c1: 'd1960000-0000-4000-8000-00000000cc01' });
const LOGIN_SESSION = 'd1960000-sub:jti:d1960000-origin';

/**
 * The rows, in the order they are armed (so in the claim's order: enabled_at, then check_id). Each is a $100.00 check
 * with one $10.00 flat stakeholder unless `shares` says otherwise; `after` is what happens between the turn-on and the
 * job; `expect` is what both the job and the claim must conclude.
 */
const CASES = Object.freeze([
  { name: 'pay_a', tenant: TENANT_A, deposit: 'cleared', expect: 'would_pay' },
  { name: 'not_cleared', tenant: TENANT_A, deposit: 'submitted', expect: 'deposit_not_cleared' },
  { name: 'returned_stage', tenant: TENANT_A, deposit: 'cleared', stage: 'returned', expect: 'check_not_payable' },
  { name: 'pay_b_case', tenant: TENANT_B, deposit: 'Cleared', expect: 'would_pay' },
  { name: 'no_deposit', tenant: TENANT_A, deposit: null, expect: 'deposit_not_cleared' },
  { name: 'prior_pending', tenant: TENANT_A, deposit: 'cleared', transfer: 'pending', expect: 'prior_payout' },
  { name: 'returned_status', tenant: TENANT_A, deposit: 'cleared', status: 'Returned', expect: 'check_not_payable' },
  { name: 'other_company_deposit', tenant: TENANT_A, deposit: 'cleared', depositTenant: TENANT_B, expect: 'deposit_not_cleared' },
  { name: 'over', tenant: TENANT_A, deposit: 'cleared', setFee: 100.01, expect: 'shares_exceed_check_amount' },
  { name: 'funds_released', tenant: TENANT_A, deposit: 'cleared', stage: 'funds_released', expect: 'check_not_payable' },
  { name: 'share_changed', tenant: TENANT_A, deposit: 'cleared', setFee: 10.01, expect: 'shares_changed_since_enabled' },
  { name: 'pay_percent_two', tenant: TENANT_A, deposit: 'cleared', shares: 'two', expect: 'would_pay' },
  { name: 'amount_changed', tenant: TENANT_A, deposit: 'cleared', shares: 'percent', setAmount: 120.00, expect: 'shares_changed_since_enabled' },
  { name: 'stage_not_deposited', tenant: TENANT_A, deposit: 'cleared', stage: 'ready_for_deposit', expect: 'check_not_payable' },
  { name: 'failed_leg_only', tenant: TENANT_A, deposit: 'cleared', transfer: 'failed', expect: 'would_pay' },
  { name: 'stakeholder_removed', tenant: TENANT_A, deposit: 'cleared', shares: 'two', removeOne: true, expect: 'shares_changed_since_enabled' },
  { name: 'not_payable_and_prior', tenant: TENANT_A, deposit: 'cleared', stage: 'disbursed_externally', transfer: 'completed', expect: 'check_not_payable' },
  { name: 'prior_and_over', tenant: TENANT_B, deposit: 'cleared', transfer: 'submitted', setFee: 500.00, expect: 'prior_payout' },
  { name: 'moved_company', tenant: TENANT_A, deposit: 'cleared', moveTo: TENANT_B, expect: 'check_not_in_company' },
  { name: 'stage_null', tenant: TENANT_A, deposit: 'cleared', stage: null, expect: 'check_not_payable' },
  { name: 'canceled_leg_only', tenant: TENANT_B, deposit: 'cleared', transfer: 'canceled', expect: 'would_pay' },
  { name: 'unlisted_company', tenant: TENANT_C, deposit: 'cleared', expect: 'absent' },
  { name: 'turned_off', tenant: TENANT_A, deposit: 'cleared', turnOff: true, expect: 'absent' },
].map((c, i) => Object.freeze({
  ...c,
  check: `d1960000-0000-4000-8000-0000000c${String(i + 1).padStart(4, '0')}`,
  link: `d1960000-0000-4000-8000-0000000d${String(i + 1).padStart(4, '0')}`,
  link2: `d1960000-0000-4000-8000-0000000e${String(i + 1).padStart(4, '0')}`,
})));
const BY_CHECK = new Map(CASES.map((c) => [c.check, c]));
const MEMBER = Object.freeze({ [TENANT_A]: MEMBER_A, [TENANT_B]: MEMBER_B, [TENANT_C]: OWNER_C });
const FIRST_ACCOUNT = Object.freeze({ [TENANT_A]: ACCOUNT.a1, [TENANT_B]: ACCOUNT.b1, [TENANT_C]: ACCOUNT.c1 });
/** Would the claim's ELSE branch or one of its marking branches reach this row (it is cleared and in its company)? */
const TAKEN = new Set(['would_pay', 'check_not_payable', 'prior_payout', 'shares_exceed_check_amount', 'shares_changed_since_enabled']);
const WOULD_BECOME = Object.freeze({
  check_not_payable: 'stale', prior_payout: 'stale', shares_changed_since_enabled: 'stale', shares_exceed_check_amount: 'over_allocated',
});

/** What SQL 196 reads beyond the release fixture, as aws/tests/sql196-check-auto-payouts-pg.test.mjs builds it. */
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
const stakeholderRows = (c) => {
  const first = FIRST_ACCOUNT[c.tenant];
  if (c.shares === 'percent') return [`('${c.link}', '${c.check}', '${first}', '${c.tenant}', 'percent', 10, NULL)`];
  if (c.shares === 'two') {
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
  // The real SELECT policy of public.checkalt_deposits: the job reads the deposits as the API login, under it.
  policyBlock('12_final_select_policies.sql', 'aws_select_checkalt_deposits'),
  'GRANT SELECT ON TABLE public.checkalt_deposits TO checksops, authenticated;',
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

/** One call as the API login in its own transaction, for an application user or (the real job) none. */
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

/** What happened to the check after its payout was turned on. */
async function applyAfter(admin, c) {
  if (c.deposit) {
    await admin.query('INSERT INTO public.checkalt_deposits (check_intake_item_id, tenant_id, status) VALUES ($1, $2, $3)',
      [c.check, c.depositTenant || c.tenant, c.deposit]);
  }
  const stage = Object.prototype.hasOwnProperty.call(c, 'stage') ? c.stage : 'deposited';
  await admin.query('UPDATE public.check_intake_items SET check_stage = $2::public.check_stage, status = $3 WHERE id = $1', [c.check, stage, c.status || null]);
  if (c.transfer) {
    await admin.query('INSERT INTO public.payment_transfers (tenant_id, status, amount_cents, check_id) VALUES ($1, $2, 1000, $3)', [c.tenant, c.transfer, c.check]);
  }
  if (c.setFee !== undefined) await admin.query('UPDATE public.check_stakeholders SET fee_amount = $2 WHERE id = $1', [c.link, c.setFee]);
  if (c.setAmount !== undefined) await admin.query('UPDATE public.check_intake_items SET amount = $2 WHERE id = $1', [c.check, c.setAmount]);
  if (c.removeOne) await admin.query('DELETE FROM public.check_stakeholders WHERE id = $1', [c.link2]);
  if (c.moveTo) await admin.query('UPDATE public.check_intake_items SET tenant_id = $2 WHERE id = $1', [c.check, c.moveTo]);
}

const state = async (admin) => ({
  payouts: (await admin.query(`SELECT check_id::text, tenant_id::text, enabled, status, send_key::text, snapshot, claimed_at, finished_at,
    last_error, updated_at FROM public.check_auto_payouts ORDER BY check_id`)).rows,
  audit: (await admin.query('SELECT count(*)::int AS n FROM public.check_audit_log')).rows[0].n,
  transfers: (await admin.query('SELECT count(*)::int AS n FROM public.payment_transfers')).rows[0].n,
});

/** Every check the job reported, by check id: { outcome, wouldBecome, evaluatedByReader, plan }. */
function reported(report) {
  const out = new Map();
  for (const tenant of report.tenants) {
    for (const c of tenant.wouldPayChecks) out.set(c.check_id, { tenant: tenant.tenant_id, outcome: 'would_pay', wouldBecome: 'claimed', plan: c });
    for (const c of tenant.skippedChecks) out.set(c.check_id, { tenant: tenant.tenant_id, outcome: c.reason, wouldBecome: c.wouldBecome ?? null });
  }
  return out;
}

test('PostgreSQL 16: the dry run and the real claim of SQL 196 pick the same checks and give every other check the same outcome; the dry run changes nothing', { timeout: 600000 }, async (t) => {
  const reason = pgSkipReason();
  if (reason) { t.skip(reason); return; }
  let pg;
  try { pg = (await import('pg')).default; } catch { t.skip('pg module is not installed'); return; }
  const fx = await releaseFixture(pg, 'pg-payout-dry-', 64450, { extra: SCHEMA });
  try {
    const owner = await fx.connectAs('checksops_admin');
    try {
      for (const text of [SQL106, SQL97, SQL196]) await owner.query(text);
    } finally {
      await owner.end();
    }
    const { admin } = fx;
    const api = await fx.connectAs('checksops');
    try {
      // Every row is armed through SQL 196's own setter, one transaction each, so enabled_at follows the CASES order.
      for (const c of CASES) {
        const stepup = await stepUp(admin, MEMBER[c.tenant], c.tenant);
        const [{ result }] = await asApi(api, MEMBER[c.tenant], 'SELECT public.aws_set_check_auto_payout($1, true, $2) AS result', [c.check, stepup]);
        assert.deepEqual([result.ok, result.status], [true, 'armed'], c.name);
      }
      for (const c of CASES) await applyAfter(admin, c);
      for (const c of CASES.filter((x) => x.turnOff)) {
        await asApi(api, MEMBER[c.tenant], 'SELECT public.aws_set_check_auto_payout($1, false, NULL) AS result', [c.check]);
      }
      const order = (await admin.query('SELECT check_id::text FROM public.check_auto_payouts ORDER BY enabled_at, check_id')).rows.map((r) => r.check_id);
      assert.deepEqual(order, CASES.map((c) => c.check), 'the claim reads the rows in the order they were armed');

      const LISTED = [TENANT_A, NO_SUCH_TENANT, TENANT_B];
      /** The job, as the API login, exactly as the handler runs it. `tap` lets a test statement run inside its transaction. */
      const dryRun = async (limit, { actor = PLATFORM_OWNER, tap = null } = {}) => {
        const client = await fx.connectAs('checksops');
        const statements = [];
        const real = client.query.bind(client);
        client.query = async (sql, params) => {
          statements.push(String(sql));
          if (tap && sql === ARMED_SQL) { const run = tap; tap = null; await run(real); }
          return real(sql, params);
        };
        try {
          return { report: await runAutoPayoutDryRun({ client, actorId: actor, tenantIds: LISTED, limit }), statements };
        } finally {
          await client.end();
        }
      };
      /** The real claim, as the job will call it: the API login with no signed-in user. */
      const claim = (limit) => asApi(api, null, `SELECT check_id::text, tenant_id::text, send_key::text, snapshot
        FROM public.aws_auto_payouts_claim($1, $2, $3::uuid[])`, ['2026-12-15T15:00:00.000Z', limit, LISTED]);

      /**
       * One round: the job, then the claim with the same limit, compared row by row. `armedBefore` are the rows still
       * armed and listed when the round starts; returns the rows the claim handled.
       */
      const round = async (limit, label) => {
        const before = await state(admin);
        const armedBefore = before.payouts.filter((r) => r.enabled && r.status === 'armed' && [TENANT_A, TENANT_B].includes(r.tenant_id)).map((r) => r.check_id);
        let writeRefused = null;
        const { report, statements } = await dryRun(limit, {
          // Inside the job's own transaction the claim itself cannot run: PostgreSQL refuses the write.
          tap: async (query) => {
            await query('SAVEPOINT probe');
            try {
              await query('SELECT * FROM public.aws_auto_payouts_claim(now(), 1, $1::uuid[])', [[TENANT_A, TENANT_B]]);
              writeRefused = 'not refused';
            } catch (error) {
              writeRefused = error.code;
            }
            await query('ROLLBACK TO SAVEPOINT probe');
          },
        });
        assert.equal(writeRefused, '25006', `${label}: read_only_sql_transaction`);
        assert.deepEqual([report.ok, report.statusCode, report.dryRun, report.claimed, report.moneyMoved, report.wallet_check, report.shares_recheck],
          [true, 200, true, false, false, 'not_in_dry_run', 'sql196_reader'], label);
        assert.deepEqual([report.tenantsListed, report.unknownTenants, report.tenants.map((x) => x.tenant_id)], [3, 1, [TENANT_A, TENANT_B]], label);
        assert.deepEqual(statements.slice(0, 2), ['BEGIN', 'SET TRANSACTION READ ONLY'], label);
        assert.equal(statements.at(-1), 'ROLLBACK', label);
        // The job changed nothing: every payout row (updated_at included), the audit log and the transfers are as before.
        assert.deepEqual(await state(admin), before, `${label}: the dry run wrote nothing`);

        const said = reported(report);
        assert.deepEqual([...said.keys()].sort(), [...armedBefore].sort(), `${label}: the job reports exactly the armed rows of the listed companies`);
        for (const [check, entry] of said) assert.equal(entry.tenant, before.payouts.find((r) => r.check_id === check).tenant_id, check);

        const returned = await claim(limit);
        const after = await state(admin);
        const afterBy = new Map(after.payouts.map((r) => [r.check_id, r]));
        // 1) The checks the claim returns are exactly the checks the job would pay, in the same order per company,
        //    with the shares the job reported.
        const wouldPay = [...said].filter(([, e]) => e.outcome === 'would_pay').map(([check]) => check);
        assert.deepEqual(returned.map((r) => r.check_id).sort(), [...wouldPay].sort(), `${label}: same checks picked`);
        for (const row of returned) {
          const { plan } = said.get(row.check_id);
          assert.equal(afterBy.get(row.check_id).status, 'claimed');
          assert.ok(row.send_key);
          assert.deepEqual([plan.check_amount_cents, plan.total_cents], [row.snapshot.check_amount_cents, row.snapshot.total_cents], row.check_id);
          assert.deepEqual(plan.stakeholders, row.snapshot.stakeholders.filter((s) => s.cents > 0), row.check_id);
          assert.equal(plan.stakeholders.reduce((sum, s) => sum + s.cents, 0), row.snapshot.total_cents, row.check_id);
          assert.deepEqual([plan.payouts, plan.disbursement_fee_count, plan.disbursement_fee_label], [plan.stakeholders.length, plan.stakeholders.length, '$0.75 Disbursement']);
        }
        // 2) Every other armed row: what the claim did with it is what the job said.
        const handled = [];
        for (const check of armedBefore) {
          const entry = said.get(check);
          const row = afterBy.get(check);
          const name = BY_CHECK.get(check).name;
          if (row.status === 'claimed') {
            assert.equal(entry.outcome, 'would_pay', name);
            handled.push(check);
          } else if (row.status === 'stale' || row.status === 'over_allocated') {
            assert.deepEqual([entry.outcome, entry.wouldBecome], [row.last_error, row.status], name);
            handled.push(check);
          } else {
            // Left armed by the claim: the job did not evaluate it and gave one of the not-taken reasons.
            assert.equal(row.status, 'armed', name);
            assert.ok(['deposit_not_cleared', 'check_not_in_company', 'beyond_run_limit'].includes(entry.outcome), `${name}: ${entry.outcome}`);
            assert.equal(entry.wouldBecome, null, name);
            assert.deepEqual(row, before.payouts.find((r) => r.check_id === check), name);
          }
        }
        assert.equal(report.evaluated, handled.length, `${label}: the job evaluated exactly the rows the claim handled`);
        assert.equal(report.wouldPay, returned.length, label);
        // Rows of an unlisted company and rows turned off are untouched by both.
        for (const c of CASES.filter((x) => x.expect === 'absent')) {
          assert.equal(said.has(c.check), false, c.name);
          assert.deepEqual(afterBy.get(c.check), before.payouts.find((r) => r.check_id === c.check), c.name);
        }
        assert.equal(JSON.stringify(report).includes(TENANT_C), false, label);
        return { report, said, handled, returned };
      };

      // Round 1: a limit of 3. Both take the first three cleared rows in the claim's order, whatever becomes of them.
      const takenOrder = CASES.filter((c) => TAKEN.has(c.expect)).map((c) => c.check);
      const first = await round(3, 'limit 3');
      assert.deepEqual([...first.handled].sort(), takenOrder.slice(0, 3).sort());
      assert.deepEqual(first.handled.map((check) => BY_CHECK.get(check).name).sort(), ['pay_a', 'pay_b_case', 'returned_stage']);
      for (const check of takenOrder.slice(3)) assert.equal(first.said.get(check).outcome, 'beyond_run_limit', BY_CHECK.get(check).name);
      for (const check of first.handled) assert.equal(first.said.get(check).outcome, BY_CHECK.get(check).expect, BY_CHECK.get(check).name);

      // Round 2: the default limit on what is left. Every case now has the outcome written next to it in CASES.
      const second = await round(undefined, 'default limit');
      assert.deepEqual([...second.handled].sort(), takenOrder.slice(3).sort());
      const outcomes = new Map([...first.handled.map((check) => [check, first.said.get(check)]), ...second.said]);
      for (const c of CASES.filter((x) => x.expect !== 'absent')) {
        const entry = outcomes.get(c.check);
        assert.equal(entry.outcome, c.expect, c.name);
        assert.equal(entry.wouldBecome, c.expect === 'would_pay' ? 'claimed' : (WOULD_BECOME[c.expect] ?? null), c.name);
      }
      // The fixture covers every outcome the claim has, and the not-taken reasons.
      assert.deepEqual([...new Set(CASES.map((c) => c.expect))].sort(), ['absent', 'check_not_in_company', 'check_not_payable', 'deposit_not_cleared',
        'prior_payout', 'shares_changed_since_enabled', 'shares_exceed_check_amount', 'would_pay']);
      const final = await state(admin);
      const count = (status) => final.payouts.filter((r) => r.status === status).length;
      assert.deepEqual([count('claimed'), count('stale'), count('over_allocated'), count('armed'), count('off')], [5, 11, 1, 5, 1]);
      // Two stakeholders, one a percent of the check: 33.3333 percent of $100.00 is 3333 cents, as SQL 196 computed it.
      const two = outcomes.get(CASES.find((c) => c.name === 'pay_percent_two').check);
      assert.deepEqual([two.plan.check_amount_cents, two.plan.total_cents, two.plan.stakeholders.map((s) => s.cents), two.plan.disbursement_fee_count], [10000, 5333, [3333, 2000], 2]);

      // Round 3: nothing is left to take. The job says so, and the claim returns nothing.
      const third = await round(undefined, 'nothing left');
      assert.deepEqual([third.report.evaluated, third.report.wouldPay, third.returned.length], [0, 0, 0]);
      assert.deepEqual([...third.said.values()].map((e) => e.outcome).sort(), ['check_not_in_company', 'deposit_not_cleared', 'deposit_not_cleared', 'deposit_not_cleared']);

      // A member of a company is not the platform owner: the job reads nothing for them.
      const asMember = await dryRun(undefined, { actor: MEMBER_A });
      assert.deepEqual([asMember.report.ok, asMember.report.statusCode, asMember.report.error, asMember.report.tenants], [false, 403, 'scheduled_actor_not_platform_owner', []]);
      assert.equal(asMember.statements.some((sql) => sql.includes('check_auto_payouts')), false);
      // The API login may read the table and call the reader, and may not call the shares function the job leaves alone.
      const acl = (await admin.query(`SELECT has_function_privilege('checksops', 'public.aws_check_auto_payout(uuid)', 'EXECUTE') AS reader,
        has_function_privilege('checksops', 'public.aws_check_auto_payout_shares(uuid)', 'EXECUTE') AS shares,
        has_table_privilege('checksops', 'public.check_auto_payouts', 'SELECT') AS read_table,
        has_table_privilege('checksops', 'public.check_auto_payouts', 'UPDATE') AS write_table`)).rows[0];
      assert.deepEqual(acl, { reader: true, shares: false, read_table: true, write_table: false });
    } finally {
      await api.end();
    }
  } finally {
    await fx.close();
  }
});
