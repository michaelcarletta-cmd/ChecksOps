/**
 * Auto-deposit dry run (aws/functions/api/auto-deposit-dry-run.mjs, the 'auto-deposit-dry-run' scheduler job). No network
 * and no database: Postgres is a fake client that answers the job's reads. The job only reports; these tests pin that it
 * cannot submit, write or move money.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  AUTO_DEPOSIT_DRY_RUN_JOB,
  AUTO_DEPOSIT_DRY_RUN_MAX_LIMIT,
  AUTO_DEPOSIT_DRY_RUN_MAX_TENANTS,
  AUTO_DEPOSIT_READY_STAGE,
  AUTO_DEPOSIT_READY_STATUS,
  CANDIDATES_SQL,
  dryRunActorOf,
  dryRunTenantsOf,
  handleAutoDepositDryRunJob,
  isAutoDepositDryRunInvocation,
  runAutoDepositDryRun,
} from '../functions/api/auto-deposit-dry-run.mjs';
import {
  endorsementStateFingerprint,
  FINGERPRINT_META_KEY,
} from '../functions/api/providers/production/checkalt-eligibility.mjs';
import { SCHEDULER_DIRECT_JOBS } from '../functions/api/scheduled.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TENANT = '11111111-1111-4111-8111-111111111111';
const ACTOR = '22222222-2222-4222-8222-222222222222';
const OTHER_TENANT = '33333333-3333-4333-8333-333333333333';
const TENANTS = [TENANT];
const id = (prefix, n) => `${prefix}0000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const NOTHING_MOVED = { dryRun: true, liveProviderCalled: false, submitPosted: false, approvePosted: false, moneyMoved: false };
const nothingMoved = (r) => Object.fromEntries(Object.keys(NOTHING_MOVED).map((k) => [k, r[k]]));

/** A check with one payee; `signed` false leaves the endorsement pending, `stamped` false leaves the rear image stale. */
function scenario(n, { signed = true, stamped = true, images = true, deposit = null, tenant = TENANT } = {}) {
  const checkId = id('c', n);
  const payees = [{
    id: id('a', n), check_id: checkId, tenant_id: tenant, payee_type: 'homeowner',
    endorsement_status: signed ? 'signed' : 'pending', endorsed_at: signed ? '2026-12-01T00:00:00Z' : null,
  }];
  const endorsements = [{
    id: id('e', n), check_id: checkId, tenant_id: tenant, payee_id: payees[0].id, payee_type: 'homeowner',
    status: signed ? 'signed' : 'pending', signed_at: signed ? '2026-12-01T00:00:00Z' : null,
  }];
  const check = {
    id: checkId, tenant_id: tenant, amount: '1250.50', check_number: '1001',
    front_image_path: images ? `${tenant}/${checkId}/front.png` : null,
    back_image_path: images ? `${tenant}/${checkId}/back.png` : null,
    back_image_deposit_path: images ? `${tenant}/${checkId}/back-deposit.png` : null,
    status: AUTO_DEPOSIT_READY_STATUS, check_stage: AUTO_DEPOSIT_READY_STAGE,
    endorsement_render_meta: stamped ? { [FINGERPRINT_META_KEY]: endorsementStateFingerprint(checkId, payees, endorsements) } : {},
  };
  return { check, payees, endorsements, deposits: deposit ? [deposit] : [] };
}

/** Fake pg client: answers the job's reads from `scenarios`; every statement is recorded in order. */
function fakeClient(scenarios, { owner = true, leak = false } = {}) {
  const byId = new Map(scenarios.map((s) => [s.check.id, s]));
  const log = [];
  return {
    log,
    async query(sql, params) {
      log.push({ sql: String(sql), params });
      if (/^(BEGIN|ROLLBACK|SET TRANSACTION READ ONLY)$/.test(sql)) return { rows: [] };
      if (sql.includes('set_config')) return { rows: [] };
      if (sql.includes('is_platform_owner')) return { rows: [{ ok: owner }] };
      // With `leak` the fake hands back every company's checks, to prove the job's own filter.
      if (sql === CANDIDATES_SQL) return { rows: scenarios.filter((s) => leak || params[3].includes(s.check.tenant_id)).slice(0, params[2]).map((s) => s.check) };
      if (sql.includes('public.check_payees')) return { rows: byId.get(params[0]).payees };
      if (sql.includes('public.check_endorsements')) return { rows: byId.get(params[0]).endorsements };
      if (sql.includes('public.checkalt_deposits')) return { rows: byId.get(params[1]).deposits };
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

test('one run: a fully signed, stamped check would be submitted; every other check is skipped with the real submit\'s own reason; ids and reasons only', async () => {
  const scenarios = [
    scenario(1),
    scenario(2, { signed: false }),
    scenario(3, { stamped: false }),
    scenario(4, { images: false }),
    scenario(5, { deposit: { id: id('d', 5), checkalt_reference: 'CA-REF-5', status: 'submitted' } }),
  ];
  const client = fakeClient(scenarios);
  const r = await runAutoDepositDryRun({ client, actorId: ACTOR, tenantIds: TENANTS });
  assert.deepEqual([r.ok, r.statusCode, r.job, r.evaluated, r.wouldSubmit, r.skipped, r.stopped], [true, 200, AUTO_DEPOSIT_DRY_RUN_JOB, 5, 1, 4, null]);
  assert.deepEqual(nothingMoved(r), NOTHING_MOVED);
  assert.deepEqual(r.checks.map((c) => [c.check_id, c.wouldSubmit, c.reason]), [
    [id('c', 1), true, 'eligible'],
    [id('c', 2), false, 'endorsements_incomplete'],
    [id('c', 3), false, 'provider_rear_image_stale'],
    [id('c', 4), false, r.checks[3].reason],
    [id('c', 5), false, 'deposit_already_exists'],
  ]);
  assert.match(r.checks[3].reason, /^provider_(front|rear)_image_missing$/);
  // Nothing about the money, the people or the images leaves the job.
  for (const c of r.checks) assert.deepEqual(Object.keys(c).filter((k) => k !== 'detail').sort(), ['check_id', 'reason', 'tenant_id', 'wouldSubmit']);
  assert.doesNotMatch(JSON.stringify(r), /1250|1001|\.png|CA-REF|homeowner/);
});

test('the database cannot be written: one READ ONLY transaction, identity-only GUCs, platform owner required, always rolled back', async () => {
  const client = fakeClient([scenario(1)]);
  await runAutoDepositDryRun({ client, actorId: ACTOR, tenantIds: TENANTS });
  const sqls = client.log.map((q) => q.sql);
  assert.deepEqual(sqls.slice(0, 2), ['BEGIN', 'SET TRANSACTION READ ONLY']);
  assert.equal(sqls.at(-1), 'ROLLBACK');
  assert.equal(sqls.includes('COMMIT'), false);
  const gucs = Object.fromEntries(client.log.filter((q) => q.sql.includes('set_config')).map((q) => q.params));
  assert.equal(gucs['request.financial_execution'], '0');
  assert.equal(gucs['request.aws_financial_permissions_activated'], '0');
  assert.ok(Object.values(gucs).includes(ACTOR));
  assert.ok(sqls.indexOf('SELECT public.is_platform_owner() AS ok') < sqls.indexOf(CANDIDATES_SQL));
  for (const sql of sqls) assert.doesNotMatch(sql, /\b(INSERT|UPDATE|DELETE|COMMIT)\b/);
  assert.deepEqual(client.log.find((q) => q.sql === CANDIDATES_SQL).params, [AUTO_DEPOSIT_READY_STATUS, AUTO_DEPOSIT_READY_STAGE, 50, TENANTS]);
  assert.match(CANDIDATES_SQL, /deposited_at IS NULL/);

  // An actor that is not the platform owner reads no check at all, and the transaction is still rolled back.
  const stranger = fakeClient([scenario(1)], { owner: false });
  const refused = await runAutoDepositDryRun({ client: stranger, actorId: ACTOR, tenantIds: TENANTS });
  assert.deepEqual([refused.ok, refused.statusCode, refused.error, refused.evaluated], [false, 403, 'scheduled_actor_not_platform_owner', 0]);
  assert.deepEqual(nothingMoved(refused), NOTHING_MOVED);
  assert.equal(stranger.log.some((q) => q.sql === CANDIDATES_SQL), false);
  assert.equal(stranger.log.at(-1).sql, 'ROLLBACK');

  // No actor: no transaction is opened.
  const none = fakeClient([scenario(1)]);
  assert.equal((await runAutoDepositDryRun({ client: none, actorId: null })).error, 'scheduled_actor_required');
  assert.equal(none.log.length, 0);

  // A failing read still rolls back.
  const broken = fakeClient([scenario(1)]);
  const query = broken.query.bind(broken);
  broken.query = async (sql, params) => { if (sql === CANDIDATES_SQL) { broken.log.push({ sql }); throw new Error('db down'); } return query(sql, params); };
  await assert.rejects(runAutoDepositDryRun({ client: broken, actorId: ACTOR, tenantIds: TENANTS }), /db down/);
  assert.equal(broken.log.at(-1).sql, 'ROLLBACK');
});

test('only the companies the schedule lists: no check of another company is read or evaluated, and no list reads nothing', async () => {
  const scenarios = [scenario(1), scenario(2, { tenant: OTHER_TENANT }), scenario(3)];
  const client = fakeClient(scenarios);
  const r = await runAutoDepositDryRun({ client, actorId: ACTOR, tenantIds: TENANTS });
  assert.deepEqual([r.ok, r.evaluated, r.wouldSubmit, r.tenants], [true, 2, 2, 1]);
  assert.deepEqual(r.checks.map((c) => c.tenant_id), [TENANT, TENANT]);
  assert.match(CANDIDATES_SQL, /AND tenant_id = ANY\(\$4::uuid\[\]\)/);
  assert.deepEqual(client.log.find((q) => q.sql === CANDIDATES_SQL).params[3], TENANTS);
  // Even if the query handed back another company's check, the job does not evaluate it or read its payees.
  const leaky = fakeClient(scenarios, { leak: true });
  const guarded = await runAutoDepositDryRun({ client: leaky, actorId: ACTOR, tenantIds: TENANTS });
  assert.deepEqual([guarded.evaluated, guarded.checks.map((c) => c.check_id)], [2, [id('c', 1), id('c', 3)]]);
  assert.equal(leaky.log.some((q) => Array.isArray(q.params) && q.params.includes(id('c', 2))), false);
  // Both companies listed: both are read.
  const both = await runAutoDepositDryRun({ client: fakeClient(scenarios), actorId: ACTOR, tenantIds: [TENANT, OTHER_TENANT] });
  assert.deepEqual([both.evaluated, both.tenants], [3, 2]);
  // No list, or an empty one: nothing is opened.
  for (const tenantIds of [null, undefined, []]) {
    const none = fakeClient(scenarios);
    const refused = await runAutoDepositDryRun({ client: none, actorId: ACTOR, tenantIds });
    assert.deepEqual([refused.ok, refused.statusCode, refused.error], [false, 403, 'scheduled_tenants_required']);
    assert.equal(none.log.length, 0);
  }
  assert.deepEqual(dryRunTenantsOf({ tenant_ids: [TENANT.toUpperCase(), TENANT] }), [TENANT]);
  assert.equal(dryRunTenantsOf({}), null);
  assert.equal(dryRunTenantsOf(null), null);
});

test('limits: the schedule\'s limit is clamped; no new check is evaluated after the deadline', async () => {
  const scenarios = [1, 2, 3].map((n) => scenario(n));
  const limited = fakeClient(scenarios);
  assert.equal((await runAutoDepositDryRun({ client: limited, actorId: ACTOR, tenantIds: TENANTS, limit: 2 })).evaluated, 2);
  for (const [given, used] of [[0, 1], [-5, 1], [99999, AUTO_DEPOSIT_DRY_RUN_MAX_LIMIT], ['abc', 50], [undefined, 50]]) {
    const c = fakeClient([]);
    await runAutoDepositDryRun({ client: c, actorId: ACTOR, tenantIds: TENANTS, limit: given });
    assert.equal(c.log.find((q) => q.sql === CANDIDATES_SQL).params[2], used, String(given));
  }
  let t = 0;
  const slow = fakeClient(scenarios);
  const r = await runAutoDepositDryRun({ client: slow, actorId: ACTOR, tenantIds: TENANTS, deadlineMs: 100, deps: { now: () => { t += 60; return t; } } });
  assert.deepEqual([r.ok, r.evaluated, r.stopped], [true, 1, 'deadline']);
  assert.equal(slow.log.at(-1).sql, 'ROLLBACK');
});

test('the job is off by default and opens no database; on, it needs the reviewed actor from its schedule', async () => {
  let dbOpened = 0;
  const createClient = () => { dbOpened += 1; return fakeClient([scenario(1)]); };
  const base = { checksops_scheduler: 'eventbridge-scheduler', job: AUTO_DEPOSIT_DRY_RUN_JOB, actor_application_user_id: ACTOR, tenant_ids: TENANTS };
  for (const value of [undefined, 'yes', '1', 'on']) {
    await withEnv({ AWS_AUTO_DEPOSIT_DRY_RUN_ENABLED: value }, async () => {
      const r = await handleAutoDepositDryRunJob(base, { createClient });
      assert.deepEqual([r.ok, r.statusCode, r.error], [false, 403, 'auto_deposit_dry_run_disabled']);
      assert.deepEqual(nothingMoved(r), NOTHING_MOVED);
    });
  }
  assert.equal(dbOpened, 0);
  await withEnv({ AWS_AUTO_DEPOSIT_DRY_RUN_ENABLED: 'true' }, async () => {
    for (const actor of [undefined, '', 'not-a-uuid', 42, { id: ACTOR }]) {
      const r = await handleAutoDepositDryRunJob({ ...base, actor_application_user_id: actor }, { createClient });
      assert.deepEqual([r.ok, r.statusCode, r.error], [false, 403, 'scheduled_actor_required'], String(actor));
    }
    for (const tenants of [undefined, [], 'all', [TENANT, 'not-a-uuid'], [42], Array.from({ length: AUTO_DEPOSIT_DRY_RUN_MAX_TENANTS + 1 }, () => TENANT)]) {
      const r = await handleAutoDepositDryRunJob({ ...base, tenant_ids: tenants }, { createClient });
      assert.deepEqual([r.ok, r.statusCode, r.error, r.tenants], [false, 403, 'scheduled_tenants_required', 0], String(JSON.stringify(tenants)).slice(0, 40));
    }
    assert.equal(dbOpened, 0);
    const r = await handleAutoDepositDryRunJob(base, { createClient });
    assert.deepEqual([r.ok, r.evaluated, r.wouldSubmit, dbOpened], [true, 1, 1, 1]);
    assert.deepEqual(nothingMoved(r), NOTHING_MOVED);
    const broken = await handleAutoDepositDryRunJob(base, { createClient: () => ({ async query() { throw new Error('db down'); } }) });
    assert.deepEqual([broken.ok, broken.statusCode, broken.error], [false, 503, 'auto_deposit_dry_run_failed']);
    assert.deepEqual(nothingMoved(broken), NOTHING_MOVED);
  });
  assert.equal(dryRunActorOf({ actor_application_user_id: ACTOR }), ACTOR);
  assert.equal(dryRunActorOf(null), null);
});

test('routing: index.mjs sends only a scheduler-direct auto-deposit-dry-run event to the job; scheduled.mjs is unchanged', async () => {
  assert.deepEqual([...SCHEDULER_DIRECT_JOBS], ['checkalt-poll-deposits']);
  const event = { checksops_scheduler: 'eventbridge-scheduler', job: 'auto-deposit-dry-run', rawPath: '/scheduled/auto-deposit-dry-run', requestContext: { http: { method: 'POST' } }, actor_application_user_id: ACTOR, tenant_ids: TENANTS };
  assert.equal(isAutoDepositDryRunInvocation(event), true);
  for (const forged of [
    { ...event, headers: {} },
    { ...event, version: '2.0' },
    { ...event, routeKey: 'POST /scheduled/auto-deposit-dry-run' },
    { ...event, body: '{}' },
    { ...event, requestContext: { ...event.requestContext, apiId: 'x' } },
    { ...event, job: 'endorsement-reminders' },
    { ...event, checksops_scheduler: 'other' },
    { ...event, rawPath: '/scheduled/endorsement-reminders' },
    null,
    [],
  ]) assert.equal(isAutoDepositDryRunInvocation(forged), false, JSON.stringify(forged));
  const index = fs.readFileSync(path.join(ROOT, 'functions/api/index.mjs'), 'utf8');
  const hook = index.indexOf("if (path === '/scheduled/auto-deposit-dry-run')");
  assert.ok(hook > 0 && hook < index.indexOf("if (path.startsWith('/scheduled'))"));
  assert.match(index.slice(hook, hook + 400), /if \(isAutoDepositDryRunInvocation\(event\)\) \{/);
  const { handler } = await import('../functions/api/index.mjs');
  await withEnv({ AWS_AUTO_DEPOSIT_DRY_RUN_ENABLED: undefined }, async () => {
    const res = await handler(event);
    assert.equal(res.statusCode, 403);
    const body = JSON.parse(res.body);
    assert.equal(body.error, 'auto_deposit_dry_run_disabled');
    assert.deepEqual(nothingMoved(body), NOTHING_MOVED);
  });
});

test('module: it cannot submit. No Check Alt submit, client or approve import, no HTTP, no logging, no table writes', () => {
  const src = fs.readFileSync(path.join(ROOT, 'functions/api/auto-deposit-dry-run.mjs'), 'utf8');
  assert.deepEqual([...src.matchAll(/^} from '([^']+)';$|^import .* from '([^']+)';$/gm)].map((m) => m[1] || m[2]).sort(),
    ['./data.mjs', './db-health.mjs', './providers/production/checkalt-eligibility.mjs',
      './providers/production/checkalt-idempotency.mjs', './secrets.mjs', 'pg']);
  assert.doesNotMatch(src, /console\.|fetch\(|https?\.request|import\(/);
  assert.doesNotMatch(src, /INSERT INTO|DELETE FROM|UPDATE public|'COMMIT'|READ WRITE/);
  assert.doesNotMatch(src, /checkalt-submit|checkalt-client|checkalt-approve|bindCheckAltProductionGucs|moov/i);
  // The two helper modules it reads from make no provider call either.
  for (const helper of ['checkalt-eligibility.mjs', 'checkalt-idempotency.mjs']) {
    const h = fs.readFileSync(path.join(ROOT, 'functions/api/providers/production', helper), 'utf8');
    assert.doesNotMatch(h, /fetch\(|https?\.request/, helper);
  }
});
