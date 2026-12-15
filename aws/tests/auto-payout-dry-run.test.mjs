/**
 * Auto-payout dry run (aws/functions/api/auto-payout-dry-run.mjs, the 'auto-payout-dry-run' scheduler job). No network
 * and no database: Postgres is a fake client that answers the job's reads. The job only reports; these tests pin that it
 * cannot claim, pay, write or move money, and that its decision is SQL 196's own, line for line. The same decision
 * against the real SQL 196 and the real claim is aws/tests/auto-payout-dry-run-pg.test.mjs.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  ARMED_SQL,
  AUTO_PAYOUT_DRY_RUN_JOB,
  AUTO_PAYOUT_DRY_RUN_MAX_LIMIT,
  AUTO_PAYOUT_DRY_RUN_MAX_TENANTS,
  AUTO_PAYOUT_DRY_RUN_SCAN_LIMIT,
  DISBURSEMENT_FEE_LABEL,
  KNOWN_TENANTS_SQL,
  READER_SQL,
  claimOutcomeOf,
  classifyArmedRows,
  dryRunActorOf,
  dryRunTenantsOf,
  handleAutoPayoutDryRunJob,
  isAutoPayoutDryRunInvocation,
  payoutPlanOf,
  runAutoPayoutDryRun,
} from '../functions/api/auto-payout-dry-run.mjs';
import { CHECK_AUTO_PAYOUT_READ_SQL } from '../functions/api/check-auto-payout.mjs';
import { SCHEDULER_DIRECT_JOBS } from '../functions/api/scheduled.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TENANT = '11111111-1111-4111-8111-111111111111';
const ACTOR = '22222222-2222-4222-8222-222222222222';
const OTHER_TENANT = '33333333-3333-4333-8333-333333333333';
const NO_SUCH_TENANT = '44444444-4444-4444-8444-444444444444';
const TENANTS = [TENANT];
const id = (prefix, n) => `${prefix}0000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const NOTHING_MOVED = { dryRun: true, claimed: false, liveProviderCalled: false, transferPosted: false, moneyMoved: false, wallet_check: 'not_in_dry_run' };
const nothingMoved = (r) => Object.fromEntries(Object.keys(NOTHING_MOVED).map((k) => [k, r[k]]));

/**
 * One armed row and what SQL 196's reader would answer for its check: $1,000.00 with a 10 percent share, a $250.00 flat
 * share and a stakeholder with no fee.
 */
function scenario(n, { tenant = TENANT, cleared = true, inCompany = true, reader = {} } = {}) {
  const checkId = id('c', n);
  const snapshot = {
    check_amount_cents: 100000,
    total_cents: 35000,
    stakeholders: [
      { check_stakeholder_id: id('a', n), stakeholder_account_id: id('b', n), partner_tenant_id: null, cents: 10000 },
      { check_stakeholder_id: id('d', n), stakeholder_account_id: id('e', n), partner_tenant_id: OTHER_TENANT, cents: 25000 },
      { check_stakeholder_id: id('f', n), stakeholder_account_id: id('9', n), partner_tenant_id: null, cents: 0 },
    ],
  };
  return {
    row: { check_id: checkId, tenant_id: tenant, snapshot, check_in_company: inCompany, deposit_cleared: cleared },
    reader: {
      check_id: checkId, tenant_id: tenant, enabled: true, status: 'armed', snapshot, current: snapshot,
      matches_snapshot: true, over_allocated: false, check_payable: true, prior_payout: false, ...reader,
    },
  };
}

/** Fake pg client: answers the job's reads from `scenarios`; every statement is recorded in order. */
function fakeClient(scenarios, { owner = true, leak = false, tenants = [TENANT, OTHER_TENANT] } = {}) {
  const byId = new Map(scenarios.map((s) => [s.row.check_id, s]));
  const log = [];
  return {
    log,
    async query(sql, params) {
      log.push({ sql: String(sql), params });
      if (/^(BEGIN|ROLLBACK|SET TRANSACTION READ ONLY)$/.test(sql)) return { rows: [] };
      if (sql.includes('set_config')) return { rows: [] };
      if (sql.includes('is_platform_owner')) return { rows: [{ ok: owner }] };
      if (sql === KNOWN_TENANTS_SQL) return { rows: tenants.filter((t) => params[0].includes(t)).map((t) => ({ id: t })) };
      // With `leak` the fake hands back every company's rows, to prove the job's own filter.
      if (sql === ARMED_SQL) return { rows: scenarios.filter((s) => leak || params[0].includes(s.row.tenant_id)).slice(0, params[1]).map((s) => s.row) };
      if (sql === READER_SQL) return { rows: [{ payout: byId.get(params[0]).reader }] };
      throw new Error(`unexpected query ${sql}`);
    },
  };
}

const withEnv = async (vars, fn) => {
  const saved = {};
  for (const [k, v] of Object.entries(vars)) { saved[k] = process.env[k]; if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  try { return await fn(); } finally {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
};

test('one run: a cleared, unchanged check would be paid from its recorded shares; every other check is skipped with the claim\'s own reason; ids, cents and reason codes only', async () => {
  const scenarios = [
    scenario(1),
    scenario(2, { cleared: false }),
    scenario(3, { reader: { check_payable: false } }),
    scenario(4, { reader: { prior_payout: true } }),
    scenario(5, { reader: { over_allocated: true, matches_snapshot: false } }),
    scenario(6, { reader: { matches_snapshot: false } }),
    scenario(7, { inCompany: false, cleared: false }),
  ];
  const client = fakeClient(scenarios);
  const r = await runAutoPayoutDryRun({ client, actorId: ACTOR, tenantIds: TENANTS });
  assert.deepEqual([r.ok, r.statusCode, r.job, r.armed, r.evaluated, r.wouldPay, r.skipped, r.stopped], [true, 200, AUTO_PAYOUT_DRY_RUN_JOB, 7, 5, 1, 6, null]);
  assert.deepEqual(nothingMoved(r), NOTHING_MOVED);
  assert.equal(r.shares_recheck, 'sql196_reader');
  assert.deepEqual([r.tenantsListed, r.unknownTenants, r.tenants.length], [1, 0, 1]);
  const [tenant] = r.tenants;
  assert.deepEqual(
    [tenant.tenant_id, tenant.armed, tenant.evaluated, tenant.wouldPay, tenant.skipped, tenant.wouldPayTotalCents, tenant.disbursementFeeCount],
    [TENANT, 7, 5, 1, 6, 35000, 2],
  );
  // The check it would pay: the check amount, each stakeholder's cents from the snapshot (none for a 0 share), the
  // total, and one $0.75 Disbursement per payout.
  assert.deepEqual(tenant.wouldPayChecks, [{
    check_id: id('c', 1),
    check_amount_cents: 100000,
    total_cents: 35000,
    stakeholders: [
      { check_stakeholder_id: id('a', 1), stakeholder_account_id: id('b', 1), partner_tenant_id: null, cents: 10000 },
      { check_stakeholder_id: id('d', 1), stakeholder_account_id: id('e', 1), partner_tenant_id: OTHER_TENANT, cents: 25000 },
    ],
    payouts: 2,
    disbursement_fee_label: '$0.75 Disbursement',
    disbursement_fee_count: 2,
    disbursement_fee_cents: 150,
  }]);
  assert.equal(DISBURSEMENT_FEE_LABEL, '$0.75 Disbursement');
  // The skipped checks: first the ones the claim's WHERE leaves out, then the ones it would take and mark, in its order.
  assert.deepEqual(tenant.skippedChecks, [
    { check_id: id('c', 2), reason: 'deposit_not_cleared' },
    { check_id: id('c', 7), reason: 'check_not_in_company' },
    { check_id: id('c', 3), reason: 'check_not_payable', wouldBecome: 'stale' },
    { check_id: id('c', 4), reason: 'prior_payout', wouldBecome: 'stale' },
    { check_id: id('c', 5), reason: 'shares_exceed_check_amount', wouldBecome: 'over_allocated' },
    { check_id: id('c', 6), reason: 'shares_changed_since_enabled', wouldBecome: 'stale' },
  ]);
  // The reader is asked only about the rows the claim would take: never an uncleared check.
  assert.deepEqual(client.log.filter((q) => q.sql === READER_SQL).map((q) => q.params[0]), [1, 3, 4, 5, 6].map((n) => id('c', n)));
  // One Disbursement only: no delivery speed appears anywhere in what the job says.
  const text = JSON.stringify(r);
  assert.doesNotMatch(text, /Same Day|Next Day|same_day|next_day|speed/i);
  // No name, email, bank detail or free text: keys are ids, counts, cents and codes.
  assert.doesNotMatch(text, /name|email|account_number|routing|address|phone/i);
});

test('the decision is the claim\'s, in the claim\'s order, and each mirrored line of SQL 196 still says what the job mirrors', () => {
  const all = { check_payable: true, prior_payout: false, over_allocated: false, matches_snapshot: true };
  assert.deepEqual(claimOutcomeOf(all), { wouldPay: true, wouldBecome: 'claimed', reason: 'would_pay' });
  // Order: not payable, then a prior payout, then over-allocated, then changed shares (SQL 196 lines 620, 630, 643, 652).
  const bad = { check_payable: false, prior_payout: true, over_allocated: true, matches_snapshot: false };
  assert.equal(claimOutcomeOf(bad).reason, 'check_not_payable');
  assert.equal(claimOutcomeOf({ ...bad, check_payable: true }).reason, 'prior_payout');
  assert.equal(claimOutcomeOf({ ...bad, check_payable: true, prior_payout: false }).reason, 'shares_exceed_check_amount');
  assert.equal(claimOutcomeOf({ ...bad, check_payable: true, prior_payout: false, over_allocated: false }).reason, 'shares_changed_since_enabled');
  assert.deepEqual(
    [claimOutcomeOf(bad).wouldBecome, claimOutcomeOf({ ...all, over_allocated: true }).wouldBecome, claimOutcomeOf({ ...all, matches_snapshot: false }).wouldBecome],
    ['stale', 'over_allocated', 'stale'],
  );
  // An answer that is missing, null or not a boolean is never read as "pay".
  for (const key of Object.keys(all)) {
    for (const value of [undefined, null, 'true', 'false', 1, 0]) {
      assert.equal(claimOutcomeOf({ ...all, [key]: value }).wouldPay, false, `${key}=${String(value)}`);
    }
  }
  for (const reader of [null, undefined, 'x', 7]) assert.deepEqual(claimOutcomeOf(reader), { wouldPay: false, wouldBecome: null, reason: 'reader_unavailable' });

  // The lines of SQL 196 the module's comments name. The migration is append-only history, so these never move.
  const sql = fs.readFileSync(path.join(ROOT, 'workflows/sql/196_check_auto_payouts.sql'), 'utf8').split('\n');
  const line = (n) => sql[n - 1].trim();
  assert.equal(line(576), 'CREATE OR REPLACE FUNCTION public.aws_auto_payouts_claim(p_now timestamptz, p_limit integer, p_tenant_ids uuid[])');
  assert.equal(line(589), 'v_limit integer := LEAST(GREATEST(COALESCE(p_limit, 50), 1), 200);');
  assert.equal(line(601), 'FROM public.check_auto_payouts a');
  assert.equal(line(602), 'JOIN public.check_intake_items c ON c.id = a.check_id AND c.tenant_id = a.tenant_id');
  assert.deepEqual([line(603), line(604), line(605)], ['WHERE a.enabled', "AND a.status = 'armed'", 'AND a.tenant_id = ANY (p_tenant_ids)']);
  assert.deepEqual([line(607), line(608), line(609), line(610)], [
    'SELECT 1 FROM public.checkalt_deposits d',
    'WHERE d.check_intake_item_id = a.check_id',
    'AND d.tenant_id = c.tenant_id',
    "AND lower(d.status) = 'cleared'",
  ]);
  assert.equal(line(612), 'ORDER BY a.enabled_at, a.check_id');
  assert.equal(line(620), "IF v_stage IS DISTINCT FROM 'deposited' OR v_status IS NOT DISTINCT FROM 'returned' THEN");
  assert.equal(line(630), 'ELSIF EXISTS (');
  assert.equal(line(643), "ELSIF (v_live->>'total_cents')::bigint > COALESCE((v_live->>'check_amount_cents')::bigint, 0) THEN");
  assert.equal(line(652), 'ELSIF v_live IS DISTINCT FROM r.snapshot THEN');
  assert.equal(line(662), 'ELSE');
  // The reader's four answers, the same expressions (lines 563-569).
  assert.equal(line(563), "'matches_snapshot', CASE WHEN v_row.snapshot IS NULL THEN NULL ELSE v_row.snapshot = v_live END,");
  assert.equal(line(564), "'over_allocated', (v_live->>'total_cents')::bigint > COALESCE((v_live->>'check_amount_cents')::bigint, 0),");
  assert.equal(line(565), "'check_payable', (v_stage IS NOT DISTINCT FROM 'deposited' AND v_status IS DISTINCT FROM 'returned'),");
  assert.deepEqual([line(566), line(567), line(568), line(569)], [
    "'prior_payout', EXISTS (",
    'SELECT 1 FROM public.payment_transfers t',
    'WHERE t.check_id = p_check_id',
    "AND lower(COALESCE(t.status, '')) NOT IN ('failed', 'canceled', 'cancelled')),",
  ]);
  assert.deepEqual([line(631), line(632), line(633)], [
    'SELECT 1 FROM public.payment_transfers t',
    'WHERE t.check_id = r.check_id',
    "AND lower(COALESCE(t.status, '')) NOT IN ('failed', 'canceled', 'cancelled')",
  ]);
  // The job's own statement carries the claim's predicate word for word (whitespace aside).
  const flat = ARMED_SQL.replace(/\s+/g, ' ');
  for (const part of [
    'FROM public.check_auto_payouts a',
    'JOIN public.check_intake_items c ON c.id = a.check_id AND c.tenant_id = a.tenant_id',
    "WHERE a.enabled AND a.status = 'armed' AND a.tenant_id = ANY ($1::uuid[])",
    "SELECT 1 FROM public.checkalt_deposits d WHERE d.check_intake_item_id = a.check_id AND d.tenant_id = c.tenant_id AND lower(d.status) = 'cleared'",
    'ORDER BY a.enabled_at, a.check_id',
  ]) assert.ok(flat.includes(part), part);
  // The reader is read with the very statement the check-auto-payout route uses.
  assert.equal(READER_SQL, CHECK_AUTO_PAYOUT_READ_SQL);
  // The shares function is the owner's alone (SQL 196 grants it to nobody), and the job never names it in a statement.
  const grants = sql.filter((l) => l.startsWith('GRANT EXECUTE'));
  assert.equal(grants.some((l) => l.includes('aws_check_auto_payout_shares')), false);
  assert.ok(grants.includes('GRANT EXECUTE ON FUNCTION public.aws_check_auto_payout(uuid) TO checksops, authenticated;'));
  for (const statement of [ARMED_SQL, READER_SQL, KNOWN_TENANTS_SQL]) assert.doesNotMatch(statement, /aws_check_auto_payout_shares|aws_auto_payouts_claim|aws_auto_payout_finish|aws_set_check_auto_payout/);
});

test('the plan for one check: cents from the snapshot only; a 0 share is no payout; a malformed snapshot pays nothing', () => {
  assert.deepEqual(payoutPlanOf({ check_amount_cents: 500, total_cents: 300, stakeholders: [{ check_stakeholder_id: 'a', stakeholder_account_id: 'b', partner_tenant_id: null, cents: 300, name: 'Not copied' }] }), {
    check_amount_cents: 500, total_cents: 300,
    stakeholders: [{ check_stakeholder_id: 'a', stakeholder_account_id: 'b', partner_tenant_id: null, cents: 300 }],
    payouts: 1, disbursement_fee_label: '$0.75 Disbursement', disbursement_fee_count: 1, disbursement_fee_cents: 75,
  });
  for (const snapshot of [null, undefined, {}, { stakeholders: 'x' }, { stakeholders: [{ cents: -5 }, { cents: 1.5 }, { cents: 'abc' }, { cents: 0 }, null] }]) {
    const plan = payoutPlanOf(snapshot);
    assert.deepEqual([plan.stakeholders, plan.payouts, plan.disbursement_fee_count, plan.disbursement_fee_cents], [[], 0, 0, 0]);
  }
});

test('the database cannot be written: one READ ONLY transaction, identity-only GUCs, platform owner required, always rolled back', async () => {
  const client = fakeClient([scenario(1)]);
  await runAutoPayoutDryRun({ client, actorId: ACTOR, tenantIds: TENANTS });
  const sqls = client.log.map((q) => q.sql);
  assert.deepEqual(sqls.slice(0, 2), ['BEGIN', 'SET TRANSACTION READ ONLY']);
  assert.equal(sqls.at(-1), 'ROLLBACK');
  assert.equal(sqls.includes('COMMIT'), false);
  const gucs = Object.fromEntries(client.log.filter((q) => q.sql.includes('set_config')).map((q) => q.params));
  assert.deepEqual(gucs, {
    'request.app_user_id': ACTOR, 'request.jwt.claim.email': '', 'request.financial_execution': '0',
    'request.aws_financial_permissions_activated': '0',
  });
  assert.ok(sqls.indexOf('SELECT public.is_platform_owner() AS ok') < sqls.indexOf(KNOWN_TENANTS_SQL));
  assert.ok(sqls.indexOf(KNOWN_TENANTS_SQL) < sqls.indexOf(ARMED_SQL));
  // Every statement is a read, and none of them is the claim, the finish or the setter.
  for (const sql of sqls) assert.doesNotMatch(sql, /\b(INSERT|UPDATE|DELETE|COMMIT|TRUNCATE)\b|FOR UPDATE|aws_auto_payouts_claim|aws_auto_payout_finish|aws_set_check_auto_payout/);
  assert.deepEqual(client.log.find((q) => q.sql === ARMED_SQL).params, [TENANTS, AUTO_PAYOUT_DRY_RUN_SCAN_LIMIT + 1]);

  // An actor that is not the platform owner reads nothing at all, and the transaction is still rolled back.
  const stranger = fakeClient([scenario(1)], { owner: false });
  const refused = await runAutoPayoutDryRun({ client: stranger, actorId: ACTOR, tenantIds: TENANTS });
  assert.deepEqual([refused.ok, refused.statusCode, refused.error, refused.evaluated], [false, 403, 'scheduled_actor_not_platform_owner', 0]);
  assert.deepEqual(nothingMoved(refused), NOTHING_MOVED);
  assert.equal(stranger.log.some((q) => q.sql === ARMED_SQL || q.sql === KNOWN_TENANTS_SQL || q.sql === READER_SQL), false);
  assert.equal(stranger.log.at(-1).sql, 'ROLLBACK');

  // No actor: no transaction is opened.
  const none = fakeClient([scenario(1)]);
  assert.equal((await runAutoPayoutDryRun({ client: none, actorId: null })).error, 'scheduled_actor_required');
  assert.equal(none.log.length, 0);

  // A failing read still rolls back.
  const broken = fakeClient([scenario(1)]);
  const query = broken.query.bind(broken);
  broken.query = async (sql, params) => { if (sql === ARMED_SQL) { broken.log.push({ sql }); throw new Error('db down'); } return query(sql, params); };
  await assert.rejects(runAutoPayoutDryRun({ client: broken, actorId: ACTOR, tenantIds: TENANTS }), /db down/);
  assert.equal(broken.log.at(-1).sql, 'ROLLBACK');
});

test('only the companies the schedule lists: no row of another company is evaluated, an unknown id is ignored and counted, and no list reads nothing', async () => {
  const scenarios = [scenario(1), scenario(2, { tenant: OTHER_TENANT }), scenario(3)];
  const client = fakeClient(scenarios);
  const r = await runAutoPayoutDryRun({ client, actorId: ACTOR, tenantIds: TENANTS });
  assert.deepEqual([r.ok, r.evaluated, r.wouldPay, r.tenantsListed, r.unknownTenants], [true, 2, 2, 1, 0]);
  assert.deepEqual(r.tenants.map((t) => t.tenant_id), [TENANT]);
  assert.match(ARMED_SQL, /AND a\.tenant_id = ANY \(\$1::uuid\[\]\)/);
  // Even if the query handed back another company's row, the job does not evaluate it or ask the reader about it.
  const leaky = fakeClient(scenarios, { leak: true });
  const guarded = await runAutoPayoutDryRun({ client: leaky, actorId: ACTOR, tenantIds: TENANTS });
  assert.deepEqual([guarded.armed, guarded.evaluated, guarded.tenants[0].wouldPayChecks.map((c) => c.check_id)], [2, 2, [id('c', 1), id('c', 3)]]);
  assert.equal(leaky.log.some((q) => Array.isArray(q.params) && q.params.includes(id('c', 2))), false);
  assert.equal(JSON.stringify(guarded).includes(id('c', 2)), false);
  // Both companies listed: both are read, each with its own counts.
  const both = await runAutoPayoutDryRun({ client: fakeClient(scenarios), actorId: ACTOR, tenantIds: [TENANT, OTHER_TENANT] });
  assert.deepEqual([both.evaluated, both.tenantsListed, both.tenants.map((t) => [t.tenant_id, t.wouldPay])], [3, 2, [[TENANT, 2], [OTHER_TENANT, 1]]]);
  // An id that is no company is ignored and counted; the known one is still reported.
  const mixed = fakeClient(scenarios);
  const withUnknown = await runAutoPayoutDryRun({ client: mixed, actorId: ACTOR, tenantIds: [NO_SUCH_TENANT, TENANT] });
  assert.deepEqual([withUnknown.ok, withUnknown.tenantsListed, withUnknown.unknownTenants, withUnknown.tenants.map((t) => t.tenant_id)], [true, 2, 1, [TENANT]]);
  assert.deepEqual(mixed.log.find((q) => q.sql === ARMED_SQL).params[0], [TENANT]);
  assert.equal(JSON.stringify(withUnknown).includes(NO_SUCH_TENANT), false);
  // Only unknown ids: the armed rows are not read at all.
  const unknownOnly = fakeClient(scenarios);
  const nothing = await runAutoPayoutDryRun({ client: unknownOnly, actorId: ACTOR, tenantIds: [NO_SUCH_TENANT] });
  assert.deepEqual([nothing.ok, nothing.statusCode, nothing.unknownTenants, nothing.tenants, nothing.armed], [true, 200, 1, [], 0]);
  assert.equal(unknownOnly.log.some((q) => q.sql === ARMED_SQL), false);
  // No list, or an empty one: nothing is opened.
  for (const tenantIds of [null, undefined, []]) {
    const none = fakeClient(scenarios);
    const refused = await runAutoPayoutDryRun({ client: none, actorId: ACTOR, tenantIds });
    assert.deepEqual([refused.ok, refused.statusCode, refused.error], [false, 403, 'scheduled_tenants_required']);
    assert.equal(none.log.length, 0);
  }
  assert.deepEqual(dryRunTenantsOf({ tenant_ids: [TENANT.toUpperCase(), TENANT] }), [TENANT]);
  assert.equal(dryRunTenantsOf({}), null);
  assert.equal(dryRunTenantsOf(null), null);
});

test('limits: the claim\'s own limit applies to the cleared checks only; no new check is evaluated after the deadline; a long list stops at the scan limit', async () => {
  const scenarios = [scenario(1, { cleared: false }), scenario(2), scenario(3), scenario(4)];
  const limited = await runAutoPayoutDryRun({ client: fakeClient(scenarios), actorId: ACTOR, tenantIds: TENANTS, limit: 2 });
  assert.deepEqual([limited.armed, limited.evaluated, limited.wouldPay, limited.skipped], [4, 2, 2, 2]);
  assert.deepEqual(limited.tenants[0].skippedChecks, [{ check_id: id('c', 1), reason: 'deposit_not_cleared' }, { check_id: id('c', 4), reason: 'beyond_run_limit' }]);
  // SQL 196: LEAST(GREATEST(COALESCE(p_limit, 50), 1), 200).
  const rows = Array.from({ length: 260 }, (_, n) => scenario(n + 1).row);
  for (const [given, used] of [[0, 1], [-5, 1], [99999, AUTO_PAYOUT_DRY_RUN_MAX_LIMIT], ['abc', 50], [undefined, 50], [null, 50]]) {
    const c = fakeClient(rows.map((row) => ({ row, reader: scenario(1).reader })));
    const r = await runAutoPayoutDryRun({ client: c, actorId: ACTOR, tenantIds: TENANTS, limit: given });
    assert.equal(r.evaluated, used, String(given));
    assert.equal(classifyArmedRows(rows, used).taken.length, used);
  }
  let t = 0;
  const slow = fakeClient(scenarios);
  const r = await runAutoPayoutDryRun({ client: slow, actorId: ACTOR, tenantIds: TENANTS, deadlineMs: 100, deps: { now: () => { t += 60; return t; } } });
  assert.deepEqual([r.ok, r.evaluated, r.stopped], [true, 1, 'deadline']);
  assert.deepEqual(r.tenants[0].skippedChecks.filter((c) => c.reason === 'not_evaluated_deadline').map((c) => c.check_id), [id('c', 3), id('c', 4)]);
  assert.equal(slow.log.at(-1).sql, 'ROLLBACK');
  const many = Array.from({ length: AUTO_PAYOUT_DRY_RUN_SCAN_LIMIT + 5 }, (_, n) => scenario(n + 1, { cleared: false }));
  const capped = await runAutoPayoutDryRun({ client: fakeClient(many), actorId: ACTOR, tenantIds: TENANTS });
  assert.deepEqual([capped.stopped, capped.armed, capped.evaluated], ['scan_limit', AUTO_PAYOUT_DRY_RUN_SCAN_LIMIT, 0]);
});

test('the job is off unless the flag is exactly "true" and opens no database; on, it needs the reviewed actor and the tenant list from its schedule; the report is one JSON log line', async () => {
  let dbOpened = 0;
  const lines = [];
  const log = (line) => lines.push(line);
  const createClient = () => { dbOpened += 1; return fakeClient([scenario(1)]); };
  const base = { checksops_scheduler: 'eventbridge-scheduler', job: AUTO_PAYOUT_DRY_RUN_JOB, actor_application_user_id: ACTOR, tenant_ids: TENANTS };
  for (const value of [undefined, '', 'yes', '1', 'on', 'TRUE', 'True', ' true', 'true ', 'false']) {
    await withEnv({ AWS_AUTO_PAYOUT_DRY_RUN_ENABLED: value }, async () => {
      const r = await handleAutoPayoutDryRunJob(base, { createClient, log });
      assert.deepEqual([r.ok, r.statusCode, r.error], [false, 403, 'auto_payout_dry_run_disabled'], String(value));
      assert.deepEqual(nothingMoved(r), NOTHING_MOVED);
    });
  }
  // The auto-deposit dry run's flag does not turn this job on.
  await withEnv({ AWS_AUTO_PAYOUT_DRY_RUN_ENABLED: undefined, AWS_AUTO_DEPOSIT_DRY_RUN_ENABLED: 'true' }, async () => {
    assert.equal((await handleAutoPayoutDryRunJob(base, { createClient, log })).error, 'auto_payout_dry_run_disabled');
  });
  assert.equal(dbOpened, 0);
  await withEnv({ AWS_AUTO_PAYOUT_DRY_RUN_ENABLED: 'true' }, async () => {
    for (const actor of [undefined, '', 'not-a-uuid', 42, { id: ACTOR }]) {
      const r = await handleAutoPayoutDryRunJob({ ...base, actor_application_user_id: actor }, { createClient, log });
      assert.deepEqual([r.ok, r.statusCode, r.error], [false, 403, 'scheduled_actor_required'], String(actor));
    }
    for (const tenants of [undefined, [], 'all', [TENANT, 'not-a-uuid'], [42], Array.from({ length: AUTO_PAYOUT_DRY_RUN_MAX_TENANTS + 1 }, () => TENANT)]) {
      const r = await handleAutoPayoutDryRunJob({ ...base, tenant_ids: tenants }, { createClient, log });
      assert.deepEqual([r.ok, r.statusCode, r.error, r.tenantsListed], [false, 403, 'scheduled_tenants_required', 0], String(JSON.stringify(tenants)).slice(0, 40));
    }
    assert.equal(dbOpened, 0);
    lines.length = 0;
    const r = await handleAutoPayoutDryRunJob(base, { createClient, log });
    assert.deepEqual([r.ok, r.evaluated, r.wouldPay, dbOpened], [true, 1, 1, 1]);
    assert.deepEqual(nothingMoved(r), NOTHING_MOVED);
    // Returned and logged: one line, the same report.
    assert.equal(lines.length, 1);
    assert.equal(lines[0].includes('\n'), false);
    assert.deepEqual(JSON.parse(lines[0]), { event: 'auto_payout_dry_run', ...JSON.parse(JSON.stringify(r)) });
    assert.doesNotMatch(lines[0], /Same Day|Next Day/);
    const broken = await handleAutoPayoutDryRunJob(base, { createClient: () => ({ async query() { throw new Error('db down'); } }), log });
    assert.deepEqual([broken.ok, broken.statusCode, broken.error], [false, 503, 'auto_payout_dry_run_failed']);
    assert.deepEqual(nothingMoved(broken), NOTHING_MOVED);
    // A log that throws does not change the answer.
    const quiet = await handleAutoPayoutDryRunJob(base, { createClient, log: () => { throw new Error('no log'); } });
    assert.equal(quiet.ok, true);
  });
  assert.equal(dryRunActorOf({ actor_application_user_id: ACTOR }), ACTOR);
  assert.equal(dryRunActorOf(null), null);
});

test('routing: index.mjs sends only a scheduler-direct auto-payout-dry-run event to the job; scheduled.mjs is unchanged', async () => {
  assert.deepEqual([...SCHEDULER_DIRECT_JOBS], ['checkalt-poll-deposits']);
  const event = { checksops_scheduler: 'eventbridge-scheduler', job: 'auto-payout-dry-run', rawPath: '/scheduled/auto-payout-dry-run', requestContext: { http: { method: 'POST' } }, actor_application_user_id: ACTOR, tenant_ids: TENANTS };
  assert.equal(isAutoPayoutDryRunInvocation(event), true);
  for (const forged of [
    { ...event, headers: {} },
    { ...event, version: '2.0' },
    { ...event, routeKey: 'POST /scheduled/auto-payout-dry-run' },
    { ...event, body: '{}' },
    { ...event, requestContext: { ...event.requestContext, apiId: 'x' } },
    { ...event, job: 'auto-deposit-dry-run' },
    { ...event, checksops_scheduler: 'other' },
    { ...event, rawPath: '/scheduled/auto-deposit-dry-run' },
    null,
    [],
  ]) assert.equal(isAutoPayoutDryRunInvocation(forged), false, JSON.stringify(forged));
  const index = fs.readFileSync(path.join(ROOT, 'functions/api/index.mjs'), 'utf8');
  const hook = index.indexOf("if (path === '/scheduled/auto-payout-dry-run')");
  assert.ok(hook > 0 && hook < index.indexOf("if (path.startsWith('/scheduled'))"));
  assert.match(index.slice(hook, hook + 400), /if \(isAutoPayoutDryRunInvocation\(event\)\) \{/);
  const { handler } = await import('../functions/api/index.mjs');
  await withEnv({ AWS_AUTO_PAYOUT_DRY_RUN_ENABLED: undefined }, async () => {
    const original = console.log;
    const printed = [];
    console.log = (line) => printed.push(String(line));
    let res;
    try { res = await handler(event); } finally { console.log = original; }
    assert.equal(res.statusCode, 403);
    const body = JSON.parse(res.body);
    assert.equal(body.error, 'auto_payout_dry_run_disabled');
    assert.deepEqual(nothingMoved(body), NOTHING_MOVED);
    assert.equal(printed.filter((line) => line.includes('"event":"auto_payout_dry_run"')).length, 1);
  });
});

test('module: it cannot pay. No payment, wallet or provider import, no HTTP, no table write, no call of the claim', () => {
  const src = fs.readFileSync(path.join(ROOT, 'functions/api/auto-payout-dry-run.mjs'), 'utf8');
  assert.deepEqual([...src.matchAll(/^} from '([^']+)';$|^import .* from '([^']+)';$/gm)].map((m) => m[1] || m[2]).sort(),
    ['./cognito.mjs', './data.mjs', './db-health.mjs', './secrets.mjs', 'pg']);
  assert.doesNotMatch(src, /fetch\(|https?\.request|import\(/);
  assert.doesNotMatch(src, /INSERT INTO|DELETE FROM|UPDATE public|'COMMIT'|READ WRITE/);
  assert.doesNotMatch(src, /from '\.\/providers|moov-send|moov-fund|moov-wallet|write-allowlist/);
  // The functions that write are named in comments only, never in a statement the job sends.
  const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  assert.doesNotMatch(code, /aws_auto_payouts_claim|aws_auto_payout_finish|aws_set_check_auto_payout|aws_check_auto_payout_shares/);
  assert.equal([...code.matchAll(/console\./g)].length, 1, 'the one report line');
  assert.doesNotMatch(code, /FOR UPDATE|SKIP LOCKED/);
  assert.match(code, /process\.env\.AWS_AUTO_PAYOUT_DRY_RUN_ENABLED === 'true'/);
  // No delivery speed is chosen or named: one Disbursement.
  assert.doesNotMatch(src, /Same Day|Next Day|same_day|next_day/);
});
