/**
 * Auto-deposit (aws/functions/api/auto-deposit.mjs, the 'auto-deposit' scheduler job). No network and no database:
 * Postgres is a fake client and Check Alt is a fake fetch. The job calls the real production submit
 * (handleProductionCheckAltSubmit) and the real sandbox submit (runSandboxCheckAltSubmitForAutoDeposit), so these tests
 * pin the job together with the job-only authority inside the submit code.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  AUTO_DEPOSIT_JOB,
  AUTO_DEPOSIT_MAX_PROVIDER_SUBMITS,
  AUTO_DEPOSIT_START_CUTOFF_MS,
  AUTO_DEPOSIT_WAITING_SQL,
  autoDepositMode,
  handleAutoDepositJob,
  isAutoDepositInvocation,
  reasonCodeOf,
  runAutoDeposit,
} from '../functions/api/auto-deposit.mjs';
import { AUTO_DEPOSIT_READY_STAGE, AUTO_DEPOSIT_READY_STATUS, CANDIDATES_SQL } from '../functions/api/auto-deposit-dry-run.mjs';
import {
  AUTO_DEPOSIT_CHECK_TOTP_ACTION as STEPUP_ENDPOINT_ACTION,
  insertAppStepUpLog,
  resolveFinancialStepUpBinding,
  AUTO_DEPOSIT_OPTIN_TOTP_ACTION as OPTIN_ENDPOINT_ACTION,
} from '../functions/api/auth-financial-totp.mjs';
import { APP_USER_ID_GUC } from '../functions/api/cognito.mjs';
import { LOOKUP_MAPPING_SQL, TENANT_MEMBERSHIP_SQL } from '../functions/api/identity.mjs';
import {
  AUTO_DEPOSIT_AUTOMATION_KIND,
  AUTO_DEPOSIT_CHECK_TOTP_ACTION,
  AUTO_DEPOSIT_OPTIN_AUTHORITY_SQL,
  AUTO_DEPOSIT_OPTIN_TOTP_ACTION,
  FINANCIAL_CHECKALT_STEPUP_ACTIONS,
  authorizeAutoDepositAutomation,
  authorizeCheckAltProduction,
  isAutoDepositAutomation,
} from '../functions/api/providers/production/checkalt-authz.mjs';
import { runProductionCheckAltHandler } from '../functions/api/providers/production/checkalt-dispatch.mjs';
import { buildCompletedEndorsementState } from '../functions/api/providers/production/checkalt-eligibility.mjs';
import {
  evaluateCheckAltImageCompliance,
  syntheticCompliantCheckAltJpeg,
} from '../functions/api/providers/production/checkalt-image-compliance.mjs';
import { loadProductionDepositImages } from '../functions/api/providers/production/checkalt-images.mjs';
import { handleProductionCheckAltSubmit } from '../functions/api/providers/production/checkalt-submit.mjs';
import {
  CHECKALT_PARITY_HANDLERS,
  runSandboxCheckAltSubmitForAutoDeposit,
  sandboxCheckAltSubmitKey,
} from '../functions/api/providers/parity/checkalt-functions.mjs';
import { syntheticCheckRaster } from '../functions/api/providers/parity/checkalt-image.mjs';
import { SCHEDULER_DIRECT_JOBS } from '../functions/api/scheduled.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TENANT = '11111111-1111-4111-8111-111111111111';
const OTHER_TENANT = '33333333-3333-4333-8333-333333333333';
const ACTOR = '22222222-2222-4222-8222-222222222222';
const MEMBER = '44444444-4444-4444-8444-444444444444';
const MEMBER_2 = '55555555-5555-4555-8555-555555555555';
const COGNITO_SUB = 'c4386408-60e1-70e2-abb6-e6194e8e635f';
const id = (prefix, n) => `${prefix}0000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const AUTOMATION = { kind: AUTO_DEPOSIT_AUTOMATION_KIND };

const PRODUCTION = {
  AWS_AUTO_DEPOSIT_ENABLED: 'true',
  AWS_PROVIDER_EXECUTION_ENABLED: 'true',
  AWS_CHECKALT_ENABLED: 'true',
  AWS_FINANCIAL_PERMISSIONS_ACTIVATED: 'true',
  AWS_PROVIDER_SANDBOX_EXECUTION_ENABLED: undefined,
  AWS_MOOV_ENABLED: 'false',
  CHECKSOPS_ENV: undefined,
};
const SANDBOX = {
  AWS_AUTO_DEPOSIT_ENABLED: 'true',
  AWS_PROVIDER_EXECUTION_ENABLED: 'false',
  AWS_CHECKALT_ENABLED: 'false',
  AWS_FINANCIAL_PERMISSIONS_ACTIVATED: undefined,
  AWS_PROVIDER_SANDBOX_EXECUTION_ENABLED: 'true',
  AWS_MOOV_ENABLED: 'false',
  CHECKSOPS_ENV: undefined,
};

const withEnv = async (vars, fn) => {
  const saved = {};
  for (const [k, v] of Object.entries(vars)) { saved[k] = process.env[k]; if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  try { return await fn(); } finally {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
};

/** A waiting check with one payee. `signed` false leaves the endorsement pending. */
function scenario(n, { signed = true, tenant = TENANT, amount = '1250.50' } = {}) {
  const checkId = id('c', n);
  const state = buildCompletedEndorsementState({
    checkId,
    tenantId: tenant,
    payees: [{ id: id('a', n), payee_type: 'insured', endorsement_status: signed ? 'signed' : 'pending' }],
  });
  return {
    check: {
      id: checkId, tenant_id: tenant, amount, check_number: '1001',
      front_image_path: `checks/${checkId}/front.jpg`,
      back_image_path: `checks/${checkId}/back.svg`,
      back_image_deposit_path: `checks/${checkId}/back.jpg`,
      status: AUTO_DEPOSIT_READY_STATUS, check_stage: AUTO_DEPOSIT_READY_STAGE,
      endorsement_render_meta: { checkalt_rear_fingerprint: state.fingerprint },
    },
    payees: state.payees,
    endorsements: state.endorsements,
  };
}

const cents = (amount) => Math.round(Number(amount) * 100);

/** A step-up row as the endpoint writes it, by default the former per-check one, which the job no longer reads. */
const code = (s, { user = MEMBER, action = AUTO_DEPOSIT_CHECK_TOTP_ACTION, amountCents = cents(s.check.amount), at = '2026-12-10T00:00:00Z', source = 'app_financial_totp' } = {}) => ({
  id: crypto.randomUUID(), user_id: user, tenant_id: s.check.tenant_id, action_key: action, factor_type: 'totp', succeeded: true,
  metadata: { check_id: s.check.id, amount_cents: amountCents, login_session: 'sub:jti:x', operation: action, source },
  created_at: at,
});

function createStore(scenarios, {
  optin = { [TENANT]: true }, depositsEnabled = { [TENANT]: true }, members = { [MEMBER]: [TENANT] }, stepups = null,
  owner = true, leak = false, optedBy = { [TENANT]: MEMBER, [OTHER_TENANT]: MEMBER }, manual = [],
} = {}) {
  return {
    scenarios,
    byId: new Map(scenarios.map((s) => [s.check.id, s])),
    optin: { ...optin },
    depositsEnabled: { ...depositsEnabled },
    members: structuredClone(members),
    stepups: stepups || [],
    optedBy: { ...optedBy },
    manual: new Set(manual),
    owner,
    leak,
    deposits: [],
    sandboxOps: [],
    log: [],
    user: null,
    processPosts: 0,
    fetches: 0,
    onQuery: null,
  };
}

/** Fake pg client: answers the job's and the submit code's statements from `store`; every statement is recorded. */
function fakeClient(store) {
  const membershipsOf = (userId) => (store.members[userId] || []).map((tenant_id) => ({ tenant_id, role: 'member', tenant_name: 'Co', tenant_slug: 'co' }));
  return {
    async connect() {},
    async end() {},
    async query(sql, params = []) {
      const text = String(sql);
      store.log.push({ sql: text, params, user: store.user });
      if (store.onQuery) await store.onQuery(text, params);
      if (/^(BEGIN|ROLLBACK|COMMIT|SET TRANSACTION READ ONLY|SET TRANSACTION READ WRITE)$/.test(text)) return { rows: [] };
      if (/^(SAVEPOINT|RELEASE SAVEPOINT|ROLLBACK TO SAVEPOINT)/.test(text)) return { rows: [] };
      if (text.includes('set_config')) {
        if (params[0] === APP_USER_ID_GUC) store.user = params[1];
        return { rows: [] };
      }
      if (text.includes('is_platform_owner')) {
        const is = store.owner && store.user === ACTOR;
        return { rows: [{ ok: is, is_owner: is }] };
      }
      if (text === AUTO_DEPOSIT_OPTIN_AUTHORITY_SQL) {
        const by = store.optin[params[0]] === true ? store.optedBy[params[0]] : null;
        return { rows: by ? [{ id: id('e', 1), user_id: by, tenant_id: params[0], created_at: '2026-12-10T00:00:00Z' }] : [] };
      }
      if (text === AUTO_DEPOSIT_WAITING_SQL) {
        const c = store.byId.get(params[0])?.check;
        return { rows: c ? [{ status: c.status, check_stage: c.check_stage, deposit_recommendation: c.deposit_recommendation ?? null, manual_deposit: store.manual.has(c.id) }] : [] };
      }
      if (text.includes('aws_tenant_auto_deposit_optin')) return { rows: [{ enabled: store.optin[params[0]] === true }] };
      if (text.includes('aws_tenant_deposits_enabled')) return { rows: [{ enabled: store.depositsEnabled[params[0]] ?? null }] };
      if (text === CANDIDATES_SQL) {
        return { rows: store.scenarios.filter((s) => store.leak || params[3].includes(s.check.tenant_id)).slice(0, params[2]).map((s) => s.check) };
      }
      if (text.includes('public.check_payees')) return { rows: store.byId.get(params[0])?.payees || [] };
      if (text.includes('public.check_endorsements')) return { rows: store.byId.get(params[0])?.endorsements || [] };
      if (text.includes('FROM public.check_intake_items')) return { rows: store.byId.has(params[0]) ? [store.byId.get(params[0]).check] : [] };
      if (text === LOOKUP_MAPPING_SQL) {
        return { rows: params[0] === COGNITO_SUB ? [{ application_user_id: MEMBER, cognito_sub: COGNITO_SUB, email: 'm@example.com', status: 'active' }] : [] };
      }
      if (text === TENANT_MEMBERSHIP_SQL) return { rows: membershipsOf(params[0]) };
      if (text.includes('FROM public.tenant_users WHERE user_id')) {
        return { rows: (store.members[params[0]] || []).includes(params[1]) ? [{ role: 'member' }] : [] };
      }
      if (text.includes('FROM public.financial_stepup_log')) {
        if (Array.isArray(params[2])) {
          // The Deposit button's lookup: user, tenant, the button's action keys, this login.
          const [userId, tenantId, actions, loginSession] = params;
          return { rows: store.stepups.filter((r) => r.user_id === userId && r.tenant_id === tenantId && actions.includes(r.action_key) && r.metadata.login_session === loginSession && r.metadata.source === 'app_financial_totp').slice(-1) };
        }
        // The per-check authorization: tenant, action key, check id, optionally one user; newest first.
        const [tenantId, action, checkId, userId] = params;
        const rows = store.stepups.filter((r) => r.tenant_id === tenantId && r.action_key === action && r.succeeded === true
          && r.factor_type === 'totp' && r.metadata.source === 'app_financial_totp' && r.metadata.check_id === checkId
          && (!userId || r.user_id === userId));
        rows.sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
        return { rows: rows.slice(0, 1) };
      }
      if (text.includes('INSERT INTO public.financial_stepup_log')) {
        const row = { id: crypto.randomUUID(), user_id: params[0], tenant_id: params[1], action_key: params[2], factor_type: 'totp', succeeded: true, metadata: JSON.parse(params[3]), created_at: new Date().toISOString() };
        store.stepups.push(row);
        return { rows: [row] };
      }
      if (text.includes('SELECT is_system_tenant FROM public.tenants')) return { rows: [{ is_system_tenant: true }] };
      if (text.includes('aws_checkalt_production_config') || text.includes('FROM public.checkalt_config')) {
        return { rows: [{ merchant: 'prod-merchant', fi_key: 'db-fi', base_url: 'https://api2.checkalt.com', default_enabled: true, depositor_account_id: 'acct-1', business_unit: null }] };
      }
      if (text.includes('FROM public.checkalt_tenant_accounts')) {
        return { rows: [{ tenant_id: params[0], enabled: true, sso_user_id: 'depositor-prod', deposit_account_number: '1234567890', last_register_payload: { sso_key: 'sso-prod' }, auto_approve_enabled: true, auto_approve_max_cents: null }] };
      }
      // Production deposits.
      if (text.includes('INSERT INTO public.checkalt_deposits')) {
        if (store.deposits.some((r) => r.idempotency_key === params[5] && r.tenant_id === params[1])) throw Object.assign(new Error('duplicate key'), { code: '23505' });
        const row = { id: id('d', store.deposits.length + 1), check_intake_item_id: params[0], tenant_id: params[1], amount: params[2], amount_cents: params[3], status: 'queued', submitted_by: params[4], idempotency_key: params[5], checkalt_reference: null, provider_http_attempted_at: null, last_status_payload: {} };
        store.deposits.push(row);
        return { rows: [row] };
      }
      if (text.includes('FROM public.checkalt_deposits') && text.includes('ORDER BY')) {
        return { rows: store.deposits.filter((r) => r.tenant_id === params[0] && r.check_intake_item_id === params[1]) };
      }
      if (text.includes('FROM public.checkalt_deposits') && text.includes('idempotency_key =')) {
        return { rows: store.deposits.filter((r) => r.tenant_id === params[0] && r.idempotency_key === params[1]).slice(0, 1) };
      }
      if (text.includes('FROM public.checkalt_deposits')) return { rows: store.deposits.filter((r) => r.id === params[0]) };
      if (text.includes('UPDATE public.checkalt_deposits') && text.includes('provider_http_attempted_at = now()')) {
        const row = store.deposits.find((r) => r.id === params[0]);
        if (!row || row.provider_http_attempted_at || row.checkalt_reference) return { rows: [] };
        Object.assign(row, { status: 'submitting', provider_http_attempted_at: '2026-12-15T00:00:00Z' });
        return { rows: [row] };
      }
      if (text.includes('UPDATE public.checkalt_deposits') && text.includes('failure_class')) {
        const row = store.deposits.find((r) => r.id === params[0]);
        Object.assign(row, { status: params[1], checkalt_reference: params[2] || row.checkalt_reference });
        return { rows: [row] };
      }
      // Sandbox (SQL 70) rows.
      if (text.includes('FROM public.aws_provider_sandbox_objects')) {
        return { rows: [{ sandbox_provider_id: 'depositor-1', metadata: { sso_user_id: 'depositor-1', deposit_account_number: '90001111', sso_key: 'sso-uat' }, created_at: '2026-01-01T00:00:00Z' }] };
      }
      if (text.includes('INSERT INTO public.aws_provider_sandbox_operations')) {
        if (store.sandboxOps.some((r) => r.tenant_id === params[0] && r.idempotency_key === params[3])) throw Object.assign(new Error('duplicate key'), { code: '23505' });
        const row = { id: id('f', store.sandboxOps.length + 1), tenant_id: params[0], application_user_id: params[1], idempotency_key: params[3], status: 'queued', sandbox_http_called: false, provider_reference: null };
        store.sandboxOps.push(row);
        return { rows: [row] };
      }
      if (text.includes('FROM public.aws_provider_sandbox_operations')) {
        return { rows: store.sandboxOps.filter((r) => r.tenant_id === params[0] && r.idempotency_key === params[1]).slice(0, 1) };
      }
      if (text.includes('UPDATE public.aws_provider_sandbox_operations')) {
        Object.assign(store.sandboxOps.find((r) => r.id === params[0]), { status: params[1], sandbox_http_called: true, provider_reference: params[2] });
        return { rows: [] };
      }
      throw new Error(`unexpected query ${text}`);
    },
  };
}

/** Fake Check Alt: sign-in and /deposit/process only. Nothing else is answered, and no real HTTP is ever made. */
const fakeFetch = (store, { processStatus = 200, processPayload = { referenceNumber: 9001, status: 127 }, processThrows = null } = {}) => async (url) => {
  const target = String(url);
  store.fetches += 1;
  if (target.includes('/public/fincapture/authenticate')) {
    const token = `${Buffer.from('{"alg":"none"}').toString('base64url')}.${Buffer.from('{"exp":9999999999}').toString('base64url')}.sig`;
    return { ok: true, status: 200, text: async () => token };
  }
  if (target.includes('/fincapture/deposit/process')) {
    store.processPosts += 1;
    store.log.push({ sql: 'HTTP /fincapture/deposit/process', params: [], user: store.user });
    if (processThrows) throw processThrows;
    return { ok: processStatus < 400, status: processStatus, text: async () => JSON.stringify(processPayload) };
  }
  throw new Error(`unexpected fetch ${target}`);
};

const submitDeps = () => ({
  loadProductionSecrets: async () => ({ ok: true, credentials: { environment: 'production', username: 'u', password: 'p', fiKey: 'prod-fi-key', baseUrl: 'https://api2.checkalt.com', webhookSecretConfigured: true } }),
  loadSandboxCredentials: async () => ({ checkalt: { environment: 'uat', baseUrl: 'https://uatapi.checkalt.com', username: 'api-login', userId: 'api-login', password: 'pw', fiKey: 'fi-key-uat', merchant: 'lockbox5' } }),
  downloadClaimFile: async (filePath) => (/\.checkalt\.jpe?g$/.test(filePath)
    ? syntheticCompliantCheckAltJpeg()
    : syntheticCheckRaster({ width: 1400, height: 700, flat: true })),
  sleepFn: async () => {},
});

const run = (store, mode, extra = {}) => runAutoDeposit({
  client: fakeClient(store), actorId: ACTOR, tenantIds: [TENANT], mode,
  deps: { ...submitDeps(), ...(extra.deps || {}) }, fetchImpl: extra.fetchImpl || fakeFetch(store), ...(extra.args || {}),
});
const MODES = [['production', PRODUCTION], ['sandbox', SANDBOX]];
const attempts = (store, mode) => (mode === 'production' ? store.deposits : store.sandboxOps);
const shape = (r) => [r.ok, r.mode, r.dryRun, r.liveProviderCalled, r.submitPosted, r.evaluated, r.submitted, r.skipped, r.stopped];

test('an eligible, authorized check is submitted once, acting as the member who turned the company switch on, with nothing asked per check (both modes)', async () => {
  for (const [mode, env] of MODES) {
    await withEnv(env, async () => {
      assert.equal(autoDepositMode(), mode);
      const store = createStore([scenario(1)]);
      const r = await run(store, mode);
      assert.deepEqual(shape(r), [true, mode, false, true, true, 1, 1, 0, 'provider_submit_cap'], mode);
      assert.equal(store.processPosts, 1, mode);
      assert.equal(attempts(store, mode).length, 1, mode);
      const [c] = r.checks;
      assert.deepEqual([c.check_id, c.tenant_id, c.submitted, c.reason, c.acting_user_id, c.status], [id('c', 1), TENANT, true, 'submitted', MEMBER, 'submitted'], mode);
      assert.equal(c.deposit_id, attempts(store, mode)[0].id, mode);
      assert.deepEqual(r.tenants, [{ tenant_id: TENANT, included: true, reason: 'opted_in' }], mode);
      // Ids and reason codes only: no amount, check number, reference, account, key or image path leaves the job.
      assert.doesNotMatch(JSON.stringify(r), /1250|125050|1001|9001|\.jpg|\.svg|90001111|1234567890|sso-|fi-key|insured/, mode);
      for (const check of r.checks) {
        assert.deepEqual(Object.keys(check).sort(), ['acting_user_id', 'check_id', 'deposit_id', 'reason', 'status', 'submitted', 'tenant_id'], mode);
      }

      // Phase A: one READ ONLY transaction as the platform owner, rolled back, before any write.
      const sqls = store.log.map((q) => q.sql);
      assert.deepEqual(sqls.slice(0, 2), ['BEGIN', 'SET TRANSACTION READ ONLY'], mode);
      const firstRollback = sqls.indexOf('ROLLBACK');
      const phaseA = store.log.slice(0, firstRollback + 1);
      for (const q of phaseA) assert.doesNotMatch(q.sql, /\b(INSERT|UPDATE|DELETE|COMMIT)\b|READ WRITE|HTTP/, mode);
      assert.ok(phaseA.filter((q) => q.sql.includes('is_platform_owner')).every((q) => q.user === ACTOR), mode);
      // Phase B: a new READ WRITE transaction in which every statement runs as the switch's member, never the platform owner.
      const phaseB = store.log.slice(firstRollback + 1);
      assert.deepEqual(phaseB.slice(0, 2).map((q) => q.sql), ['BEGIN', 'SET TRANSACTION READ WRITE'], mode);
      const writes = phaseB.filter((q) => /\b(INSERT|UPDATE)\b|HTTP/.test(q.sql));
      assert.ok(writes.length >= 3 && writes.every((q) => q.user === MEMBER), mode);
      assert.equal(attempts(store, mode)[0][mode === 'production' ? 'submitted_by' : 'application_user_id'], MEMBER, mode);
      // The attempt is committed before the provider call.
      const insertAt = phaseB.findIndex((q) => /INSERT INTO public\.(checkalt_deposits|aws_provider_sandbox_operations)/.test(q.sql));
      const postAt = phaseB.findIndex((q) => q.sql.startsWith('HTTP'));
      const commitsBetween = phaseB.slice(insertAt, postAt).filter((q) => q.sql === 'COMMIT').length;
      assert.ok(insertAt > 0 && postAt > insertAt && commitsBetween >= 1, mode);
      assert.equal(phaseB.at(-1).sql, 'COMMIT', mode);

      // Never twice: the next run finds the attempt and submits nothing.
      const again = await run(store, mode);
      assert.deepEqual(shape(again), [true, mode, false, false, false, 1, 0, 1, null], mode);
      assert.deepEqual([again.checks[0].submitted, again.checks[0].reason], [false, 'deposit_already_exists'], mode);
      assert.deepEqual([store.processPosts, attempts(store, mode).length], [1, 1], mode);
    });
  }
});

test('never twice, at the submit itself: with the attempt already recorded, the job-only entry posts nothing (both modes)', async () => {
  for (const [mode, env] of MODES) {
    await withEnv(env, async () => {
      // The selection is skipped on purpose: the candidate is handed straight to phase B, as if the attempt had been
      // recorded between the selection and the submit.
      const store = createStore([scenario(1)]);
      const first = await run(store, mode);
      assert.equal(first.submitted, 1, mode);
      const { submitAutoDepositCheck } = await import('../functions/api/auto-deposit.mjs');
      const outcome = await submitAutoDepositCheck({
        client: fakeClient(store), mode, candidate: { checkId: id('c', 1), tenantId: TENANT, userId: MEMBER }, deps: submitDeps(), fetchImpl: fakeFetch(store),
      });
      assert.deepEqual([outcome.submitted, outcome.posted, outcome.reason], [false, false, 'deposit_already_exists'], mode);
      assert.deepEqual([store.processPosts, attempts(store, mode).length], [1, 1], mode);
    });
  }
  // Sandbox: the recorded attempt is the aws_provider_sandbox_operations row under the submit's own key.
  await withEnv(SANDBOX, async () => {
    const store = createStore([scenario(1)]);
    store.sandboxOps.push({ id: id('f', 9), tenant_id: TENANT, idempotency_key: sandboxCheckAltSubmitKey(id('c', 1)), status: 'error', sandbox_http_called: true });
    assert.equal(sandboxCheckAltSubmitKey(id('c', 1)), `checkalt-submit-${id('c', 1)}`);
    const r = await run(store, 'sandbox');
    assert.deepEqual([r.submitted, r.checks[0].reason, store.fetches], [0, 'deposit_already_exists', 0]);
    // Two runs at once: the unique key refuses the second insert, before any provider call.
    const racing = createStore([scenario(1)]);
    const client = fakeClient(racing);
    racing.user = MEMBER;
    racing.onQuery = async (sql) => {
      if (sql.includes('INSERT INTO public.aws_provider_sandbox_operations') && racing.sandboxOps.length === 0) {
        racing.sandboxOps.push({ id: id('f', 8), tenant_id: TENANT, idempotency_key: sandboxCheckAltSubmitKey(id('c', 1)), status: 'queued' });
      }
    };
    const raced = await runSandboxCheckAltSubmitForAutoDeposit({ client, mapping: { application_user_id: MEMBER }, body: { check_intake_item_id: id('c', 1) }, automation: AUTOMATION, fetchImpl: fakeFetch(racing), deps: submitDeps() });
    assert.deepEqual([raced.ok, raced.error, raced.statusCode, racing.fetches], [false, 'deposit_already_exists', 409, 0]);
  });
});

test('a provider failure keeps the attempt, so the check is not submitted again (both modes)', async () => {
  for (const [mode, env] of MODES) {
    await withEnv(env, async () => {
      const store = createStore([scenario(1), scenario(2)]);
      const r = await run(store, mode, { fetchImpl: fakeFetch(store, { processStatus: 500, processPayload: { statusDescription: 'boom' } }) });
      assert.deepEqual(shape(r), [true, mode, false, true, true, 2, 0, 2, 'provider_submit_cap'], mode);
      assert.deepEqual(r.checks.map((c) => [c.submitted, c.reason]), [[false, 'provider_error'], [false, 'not_attempted']], mode);
      assert.equal(attempts(store, mode).length, 1, mode);
      const next = await run(store, mode);
      assert.equal(next.checks[0].reason, 'deposit_already_exists', mode);
      assert.equal(store.processPosts, 2, mode); // the second run's one post is check 2
      assert.deepEqual([next.checks[1].submitted, next.checks[1].reason], [true, 'submitted'], mode);
    });
    await withEnv(env, async () => {
      // The provider call throws: the committed attempt stays, the run stops, and the next run does not post it again.
      const store = createStore([scenario(1), scenario(2)]);
      const r = await run(store, mode, { fetchImpl: fakeFetch(store, { processThrows: new Error('socket hang up') }) });
      assert.equal(r.liveProviderCalled, true, mode);
      assert.equal(r.submitted, 0, mode);
      assert.match(r.stopped, /^(submit_error|provider_submit_cap)$/, mode);
      assert.equal(r.checks[1].reason, 'not_attempted', mode);
      assert.equal(attempts(store, mode).length, 1, mode);
      const next = await run(store, mode);
      assert.equal(next.checks[0].reason, 'deposit_already_exists', mode);
      assert.equal(store.processPosts, 2, mode);
    });
  }
});

const noSuchKey = () => Object.assign(new Error('The specified key does not exist.'), { name: 'NoSuchKey' });
/** Storage where nobody pressed Deposit: the rear bank copy is there, the front one is not. */
const storageWithoutFront = (s, { front = syntheticCheckRaster({ width: 1400, height: 700 }), rear = syntheticCompliantCheckAltJpeg() } = {}) => {
  const files = new Map([
    [`checks/${s.check.id}/front.jpg`, front],
    [`checks/${s.check.id}/back.checkalt.jpg`, rear],
  ].filter(([, bytes]) => bytes));
  const uploads = [];
  return {
    files,
    uploads,
    deps: {
      downloadClaimFile: async (p) => { if (!files.has(p)) throw noSuchKey(); return files.get(p); },
      uploadClaimFile: async (p, bytes, type) => { uploads.push([p, type]); files.set(p, bytes); },
    },
  };
};

test('nobody pressed Deposit, so no bank-ready front exists: the production submit builds it, stores it, deposits once', async () => {
  await withEnv(PRODUCTION, async () => {
    const s = scenario(1);
    const store = createStore([s]);
    const storage = storageWithoutFront(s);
    const original = Buffer.from(storage.files.get(`checks/${s.check.id}/front.jpg`));
    const bodies = [];
    const inner = fakeFetch(store);
    const fetchImpl = async (url, options) => {
      if (String(url).includes('/fincapture/deposit/process')) {
        // The front was on file before anything was sent.
        assert.equal(storage.uploads.length, 1);
        bodies.push(String(options.body));
      }
      return inner(url, options);
    };
    const r = await run(store, 'production', { deps: storage.deps, fetchImpl });
    assert.equal(r.checks[0].reason, 'submitted');
    assert.equal(store.processPosts, 1);
    const artifact = `checks/${s.check.id}/front.checkalt.jpg`;
    assert.deepEqual(storage.uploads, [[artifact, 'image/jpeg']]);
    const built = storage.files.get(artifact);
    assert.equal(evaluateCheckAltImageCompliance(built, 'front').pass, true);
    assert.ok(bodies[0].includes(built.toString('base64')), 'the stored front is the one sent');
    assert.deepEqual(storage.files.get(`checks/${s.check.id}/front.jpg`), original);

    const again = await run(store, 'production', { deps: storage.deps, fetchImpl });
    assert.equal(again.checks[0].reason, 'deposit_already_exists');
    assert.equal(store.processPosts, 1);
  });
});

test('an existing bank-ready front is reused; one that is not compliant is rebuilt from the photo', async () => {
  await withEnv(PRODUCTION, async () => {
    for (const [stored, uploads] of [[syntheticCompliantCheckAltJpeg(), 0], [Buffer.from('not a jpeg'), 1]]) {
      const s = scenario(1);
      const store = createStore([s]);
      const storage = storageWithoutFront(s);
      storage.files.set(`checks/${s.check.id}/front.checkalt.jpg`, stored);
      const r = await run(store, 'production', { deps: storage.deps });
      assert.equal(r.checks[0].reason, 'submitted');
      assert.equal(storage.uploads.length, uploads);
    }
  });
});

test('images the job cannot use: nothing is sent or recorded, the reason is reported, and the next check still goes', async () => {
  await withEnv(PRODUCTION, async () => {
    const small = syntheticCheckRaster({ width: 600, height: 300 });
    for (const [options, reason, detail] of [
      [{ front: null }, 'checkalt_image_noncompliant', 'front_source_missing'],
      [{ front: Buffer.from('not an image') }, 'checkalt_image_noncompliant', 'front_source_unreadable'],
      [{ front: small }, 'checkalt_image_noncompliant', 'front_source_too_small'],
      [{ rear: null }, 'provider_rear_image_missing', 'rear_missing'],
    ]) {
      const [bad, good] = [scenario(1), scenario(2)];
      const store = createStore([bad, good]);
      const badStorage = storageWithoutFront(bad, options);
      const goodStorage = storageWithoutFront(good);
      const of = (p) => (p.includes(bad.check.id) ? badStorage : goodStorage).deps;
      const r = await run(store, 'production', { deps: {
        downloadClaimFile: (p) => of(p).downloadClaimFile(p),
        uploadClaimFile: (p, ...rest) => of(p).uploadClaimFile(p, ...rest),
      } });
      assert.deepEqual([r.checks[0].reason, r.checks[0].detail, r.checks[0].submitted], [reason, detail, false]);
      assert.equal(r.checks[1].reason, 'submitted');
      assert.deepEqual([store.processPosts, store.deposits.length], [1, 1]);
    }
  });
});

test('storage that fails (not a missing file): nothing is sent, and the error is named without its message', async () => {
  await withEnv(PRODUCTION, async () => {
    const denied = () => { throw Object.assign(new Error('secret-path denied'), { name: 'AccessDenied' }); };
    for (const broken of ['downloadClaimFile', 'uploadClaimFile']) {
      const s = scenario(1);
      const store = createStore([s]);
      const storage = storageWithoutFront(s);
      const r = await run(store, 'production', { deps: { ...storage.deps, [broken]: async () => denied() } });
      assert.deepEqual([r.checks[0].reason, r.checks[0].detail, r.stopped], ['submit_failed', 'accessdenied', 'submit_error']);
      assert.deepEqual([store.fetches, store.deposits.length], [0, 0]);
      assert.doesNotMatch(JSON.stringify(r), /secret-path/);
    }
  });
});

test('without the job, a missing front is not built: the Deposit button still relies on the browser\'s copy', async () => {
  const s = scenario(1);
  const storage = storageWithoutFront(s);
  await assert.rejects(loadProductionDepositImages(s.check, {}, storage.deps), { name: 'NoSuchKey' });
  assert.equal(storage.uploads.length, 0);
});

test('the company switch decides: no per-check code is needed or read; who turned it on acts; off, unreadable or a gone member deposits nothing (both modes)', async () => {
  for (const [mode, env] of MODES) {
    await withEnv(env, async () => {
      const one = scenario(1);
      // No code, another check's code, or one for an older amount: the check goes at its current amount all the same.
      for (const stepups of [[], [code(scenario(2))], [code(one, { amountCents: 100 })]]) {
        const store = createStore([one], { stepups });
        const r = await run(store, mode);
        assert.deepEqual([r.submitted, r.checks[0].reason, r.checks[0].acting_user_id, store.processPosts], [1, 'submitted', MEMBER, 1], mode);
        assert.equal(store.log.some((q) => q.sql.includes('financial_stepup_log')), false, mode);
        if (mode === 'production') assert.equal(store.deposits[0].amount_cents, 125050);
      }
      // The member who turned the switch on acts, whoever else is a member or entered a code.
      const both = createStore([one], { members: { [MEMBER]: [TENANT], [MEMBER_2]: [TENANT] }, optedBy: { [TENANT]: MEMBER_2 }, stepups: [code(one)] });
      assert.deepEqual((await run(both, mode)).checks.map((c) => [c.reason, c.acting_user_id]), [['submitted', MEMBER_2]], mode);
      // Off, or on with nobody readable behind it: the company is out and its checks are not even read.
      for (const [options, reason] of [
        [{ optin: { [TENANT]: false } }, 'not_opted_in'],
        [{ optedBy: {} }, 'opt_in_not_authorized'],
        [{ optedBy: { [TENANT]: 'not-a-user' } }, 'opt_in_not_authorized'],
      ]) {
        const off = createStore([one], { ...options, stepups: [code(one)] });
        const r = await run(off, mode);
        assert.deepEqual([r.evaluated, r.submitted, r.tenants, off.fetches], [0, 0, [{ tenant_id: TENANT, included: false, reason }], 0], mode);
        assert.equal(off.log.some((q) => q.sql === CANDIDATES_SQL), false, mode);
      }
      // That member left the company: the submit's own membership check refuses, before any provider call.
      const gone = createStore([one], { members: { [MEMBER_2]: [TENANT] } });
      const goneRun = await run(gone, mode);
      assert.deepEqual([goneRun.submitted, goneRun.checks[0].reason, goneRun.checks[0].acting_user_id, gone.fetches, attempts(gone, mode).length], [0, 'authorizer_not_member', MEMBER, 0, 0], mode);
      assert.match(goneRun.checks[0].detail, /^(tenant_membership_required|cross_tenant_denied|financial_unauthorized)$/, mode);
    });
  }
});

test('a check left to a person is never deposited by the job: branch deposit, not marked ready, or a manual deposit started (both modes)', async () => {
  for (const [mode, env] of MODES) {
    await withEnv(env, async () => {
      for (const [patch, manual, reason] of [
        // The review decision and the admin status change both leave a branch deposit check in the ready stage.
        [{ status: 'branch_deposit_required' }, false, 'branch_deposit'],
        [{ status: 'branch_deposit_required', deposit_recommendation: 'branch_deposit_recommended' }, false, 'branch_deposit'],
        // Marking it deposited moves the status to approved first.
        [{ deposit_recommendation: 'branch_deposit_recommended' }, false, 'branch_deposit'],
        [{ status: 'endorsements_complete' }, false, 'check_not_ready'],
        [{ status: 'needs_review' }, false, 'check_not_ready'],
        [{ check_stage: 'review' }, false, 'check_not_ready'],
        [{ check_stage: 'loss_draft' }, false, 'check_not_ready'],
        [{}, true, 'manual_deposit_started'],
      ]) {
        const kept = scenario(1);
        Object.assign(kept.check, patch);
        const store = createStore([kept, scenario(2)], { manual: manual ? [kept.check.id] : [] });
        const r = await run(store, mode);
        // Everything is signed and the switch is on: only this rule holds it, and the next check still goes.
        assert.deepEqual(r.checks.map((c) => [c.check_id, c.reason]), [[id('c', 1), reason], [id('c', 2), 'submitted']], `${mode} ${reason}`);
        assert.equal(attempts(store, mode).length, 1, mode);
      }
      const ready = scenario(1);
      ready.check.deposit_recommendation = 'ready_for_deposit';
      assert.equal((await run(createStore([ready]), mode)).checks[0].reason, 'submitted', mode);
    });
  }
  assert.match(AUTO_DEPOSIT_WAITING_SQL, /EXISTS \(SELECT 1 FROM public\.deposit_items di WHERE di\.check_id = c\.id\) AS manual_deposit/);
});

test('companies: not listed, not opted in, deposits turned off; a check that is not ready is skipped with the submit\'s reason (both modes)', async () => {
  for (const [mode, env] of MODES) {
    await withEnv(env, async () => {
      const mine = scenario(1);
      const theirs = scenario(2, { tenant: OTHER_TENANT });
      const unsigned = scenario(3, { signed: false });
      const everyone = { optin: { [TENANT]: true, [OTHER_TENANT]: true }, depositsEnabled: { [TENANT]: true, [OTHER_TENANT]: true }, members: { [MEMBER]: [TENANT, OTHER_TENANT] } };
      // A company the schedule does not list is never read, even opted in, authorized, and leaked by the query.
      const store = createStore([mine, theirs, unsigned], { ...everyone, leak: true });
      const r = await run(store, mode);
      assert.deepEqual(r.checks.map((c) => [c.check_id, c.reason]), [[id('c', 1), 'submitted'], [id('c', 3), 'endorsements_incomplete']], mode);
      assert.equal(store.log.some((q) => q.params.includes(id('c', 2)) || q.params.includes(OTHER_TENANT)), false, mode);
      assert.equal(store.log.some((q) => q.sql === CANDIDATES_SQL && !q.params[3].every((t) => t === TENANT)), false, mode);
      // An unsigned check is skipped with the production eligibility's own reason, in sandbox mode too.
      const waiting = createStore([unsigned]);
      const w = await run(waiting, mode);
      assert.deepEqual([w.submitted, w.checks[0].reason, waiting.fetches], [0, 'endorsements_incomplete', 0], mode);
      // Listed, but deposits are turned off for the company (SQL 98), or the switch cannot be read.
      for (const [flag, reason] of [[false, 'deposits_disabled'], [null, 'deposits_status_unavailable']]) {
        const closed = createStore([mine], { depositsEnabled: { [TENANT]: flag } });
        const c = await run(closed, mode);
        assert.deepEqual([c.evaluated, c.submitted, c.tenants, closed.fetches], [0, 0, [{ tenant_id: TENANT, included: false, reason }], 0], mode);
      }
      // Two listed, one opted in: only that one's checks are read.
      const two = createStore([mine, theirs], { ...everyone, optin: { [TENANT]: false, [OTHER_TENANT]: true } });
      const t = await run(two, mode, { args: { tenantIds: [TENANT, OTHER_TENANT] } });
      assert.deepEqual(t.tenants.map((x) => [x.tenant_id, x.included, x.reason]), [[TENANT, false, 'not_opted_in'], [OTHER_TENANT, true, 'opted_in']], mode);
      assert.deepEqual(t.checks.map((c) => [c.check_id, c.reason]), [[id('c', 2), 'submitted']], mode);
    });
  }
});

test('between the selection and the submit: the opt-in or deposits are turned off, someone else turns the switch on, a person takes the check over, the check stops being ready (both modes)', async () => {
  for (const [mode, env] of MODES) {
    await withEnv(env, async () => {
      // `change` runs when phase B opens its transaction (the first READ WRITE).
      const racing = async (change, scenarios = [scenario(1)], options = {}) => {
        const store = createStore(scenarios, options);
        store.onQuery = async (sql) => { if (sql === 'SET TRANSACTION READ WRITE' && change) { const once = change; change = null; once(store); } };
        const r = await run(store, mode);
        assert.deepEqual([r.submitted, r.submitPosted, store.processPosts, attempts(store, mode).length], [0, false, 0, 0], mode);
        return r.checks[0];
      };
      assert.equal((await racing((s) => { s.optin[TENANT] = false; })).reason, 'not_opted_in', mode);
      assert.equal((await racing((s) => { s.depositsEnabled[TENANT] = false; })).reason, 'deposits_disabled', mode);
      // The switch was turned off and on again by someone else: this run stops, the next one acts as them.
      assert.equal((await racing((s) => { s.optedBy[TENANT] = MEMBER_2; })).reason, 'opt_in_not_authorized', mode);
      assert.equal((await racing((s) => { s.byId.get(id('c', 1)).check.status = 'branch_deposit_required'; })).reason, 'branch_deposit', mode);
      assert.equal((await racing((s) => { s.manual.add(id('c', 1)); })).reason, 'manual_deposit_started', mode);
      assert.equal((await racing((s) => { s.byId.get(id('c', 1)).check.status = 'needs_review'; })).reason, 'check_not_ready', mode);
      // An endorsement is no longer signed.
      const unsigned = scenario(1, { signed: false });
      const c = await racing((s) => { Object.assign(s.byId.get(id('c', 1)), { payees: unsigned.payees, endorsements: unsigned.endorsements }); });
      assert.equal(c.reason, 'endorsements_incomplete', mode);
    });
  }
});

test('limits: one submit that reached the provider per run; no new submit after 8 seconds', async () => {
  assert.equal(AUTO_DEPOSIT_MAX_PROVIDER_SUBMITS, 1);
  assert.equal(AUTO_DEPOSIT_START_CUTOFF_MS, 8000);
  for (const [mode, env] of MODES) {
    await withEnv(env, async () => {
      const store = createStore([scenario(1), scenario(2), scenario(3)]);
      const r = await run(store, mode);
      assert.deepEqual(shape(r), [true, mode, false, true, true, 3, 1, 2, 'provider_submit_cap'], mode);
      assert.deepEqual(r.checks.map((c) => c.reason), ['submitted', 'not_attempted', 'not_attempted'], mode);
      assert.deepEqual([store.processPosts, attempts(store, mode).length], [1, 1], mode);
      // Oldest first, one per run, until none is left.
      assert.deepEqual((await run(store, mode)).checks.map((c) => c.reason), ['deposit_already_exists', 'submitted', 'not_attempted'], mode);
      assert.deepEqual((await run(store, mode)).checks.map((c) => c.reason), ['deposit_already_exists', 'deposit_already_exists', 'submitted'], mode);
      assert.deepEqual((await run(store, mode)).submitted, 0, mode);
      assert.equal(store.processPosts, 3, mode);

      // The clock passes 8 seconds during the selection: no submit is started.
      let t = 0;
      const slow = createStore([scenario(1), scenario(2)]);
      slow.onQuery = async (sql) => { if (sql.includes('public.check_endorsements')) t += 9000; };
      const late = await run(slow, mode, { deps: { now: () => t } });
      assert.deepEqual([late.ok, late.submitted, late.stopped, slow.fetches, attempts(slow, mode).length], [true, 0, 'start_cutoff', 0, 0], mode);
      assert.equal(slow.log.some((q) => q.sql === 'SET TRANSACTION READ WRITE'), false, mode);
      // Exactly at the cutoff a submit may still start; one millisecond later it may not.
      for (const [elapsed, submitted] of [[AUTO_DEPOSIT_START_CUTOFF_MS, 1], [AUTO_DEPOSIT_START_CUTOFF_MS + 1, 0]]) {
        let clock = 0;
        const edge = createStore([scenario(1)]);
        edge.onQuery = async (sql) => { if (sql === 'ROLLBACK' && clock === 0) clock = elapsed; };
        assert.equal((await run(edge, mode, { deps: { now: () => clock } })).submitted, submitted, `${mode} ${elapsed}`);
      }
    });
  }
  // The submit's approval step gets what is left of the run's budget, never the full 20 seconds on top of a late start.
  await withEnv(PRODUCTION, async () => {
    let seen = null;
    let clock = 0;
    const store = createStore([scenario(1)]);
    store.onQuery = async (sql) => { if (sql === 'ROLLBACK' && clock === 0) clock = 7000; };
    await run(store, 'production', { deps: { now: () => clock, getRemainingTimeInMillis: () => 12345, productionSubmit: async (args) => { seen = args; return { ok: true, statusCode: 200, success: true, liveProviderCalled: true, status: 'submitted' }; } } });
    assert.equal(seen.deps.autoApproveDeadlineMs, 17000);
    assert.equal(seen.deps.getRemainingTimeInMillis(), 12345);
    // Without a getRemainingTimeInMillis (index.mjs passes none: the handler does not receive the Lambda context), the
    // job's own fixed run budget still bounds the approval step.
    let bare = null;
    let bareClock = 0;
    const bareStore = createStore([scenario(1)]);
    bareStore.onQuery = async (sql) => { if (sql === 'ROLLBACK' && bareClock === 0) bareClock = 7000; };
    await run(bareStore, 'production', { deps: { now: () => bareClock, productionSubmit: async (args) => { bare = args; return { ok: true, statusCode: 200, success: true, liveProviderCalled: true, status: 'submitted' }; } } });
    assert.equal(bare.deps.autoApproveDeadlineMs, 17000);
    assert.equal(bare.deps.getRemainingTimeInMillis, undefined);
    assert.deepEqual(seen.automation, AUTOMATION);
    assert.deepEqual(seen.body, { check_intake_item_id: id('c', 1) });
    assert.deepEqual(seen.mapping, { application_user_id: MEMBER, email: '' });
  });
});

test('the job is off by default; on, it needs one execution mode, the reviewed actor and the listed companies', async () => {
  let dbOpened = 0;
  const store = createStore([scenario(1)]);
  const createClient = () => { dbOpened += 1; return fakeClient(store); };
  const deps = { ...submitDeps(), createClient, fetchImpl: fakeFetch(store) };
  const base = { checksops_scheduler: 'eventbridge-scheduler', job: AUTO_DEPOSIT_JOB, rawPath: '/scheduled/auto-deposit', actor_application_user_id: ACTOR, tenant_ids: [TENANT] };
  const lines = [];
  const realLog = console.log;
  console.log = (line) => { lines.push(String(line)); };
  try {
    for (const value of [undefined, '', 'yes', '1', 'on', 'false']) {
      await withEnv({ ...PRODUCTION, AWS_AUTO_DEPOSIT_ENABLED: value }, async () => {
        const r = await handleAutoDepositJob(base, deps);
        assert.deepEqual([r.ok, r.statusCode, r.error, r.dryRun, r.liveProviderCalled, r.submitPosted, r.submitted], [false, 403, 'auto_deposit_disabled', false, false, false, 0], String(value));
      });
    }
    // Both production and sandbox on, or neither: the whole run is refused.
    await withEnv({ ...PRODUCTION, AWS_PROVIDER_SANDBOX_EXECUTION_ENABLED: 'true' }, async () => {
      assert.equal(autoDepositMode(), 'ambiguous');
      const r = await handleAutoDepositJob(base, deps);
      assert.deepEqual([r.ok, r.statusCode, r.error, r.submitted], [false, 409, 'ambiguous_execution_mode', 0]);
    });
    for (const env of [
      { ...SANDBOX, AWS_PROVIDER_SANDBOX_EXECUTION_ENABLED: undefined },
      { ...PRODUCTION, AWS_FINANCIAL_PERMISSIONS_ACTIVATED: undefined },
      { ...PRODUCTION, AWS_CHECKALT_ENABLED: 'false' },
      // Sandbox on with production provider execution on for Check Alt: the button is hard-blocked there, so is the job.
      { ...SANDBOX, AWS_PROVIDER_EXECUTION_ENABLED: 'true', AWS_CHECKALT_ENABLED: 'true' },
    ]) {
      await withEnv(env, async () => {
        assert.equal(autoDepositMode(), null);
        const r = await handleAutoDepositJob(base, deps);
        assert.deepEqual([r.ok, r.statusCode, r.error, r.submitted], [false, 403, 'auto_deposit_no_execution_mode', 0]);
      });
    }
    await withEnv(PRODUCTION, async () => {
      for (const actor of [undefined, '', 'not-a-uuid', 42]) {
        const r = await handleAutoDepositJob({ ...base, actor_application_user_id: actor }, deps);
        assert.deepEqual([r.ok, r.statusCode, r.error], [false, 403, 'scheduled_actor_required'], String(actor));
      }
      for (const tenants of [undefined, [], 'all', [TENANT, 'not-a-uuid']]) {
        const r = await handleAutoDepositJob({ ...base, tenant_ids: tenants }, deps);
        assert.deepEqual([r.ok, r.statusCode, r.error], [false, 403, 'scheduled_tenants_required'], JSON.stringify(tenants));
      }
    });
    assert.deepEqual([dbOpened, store.fetches], [0, 0]);

    // An actor that is not the platform owner: nothing is read past the check, nothing is submitted.
    await withEnv(PRODUCTION, async () => {
      const stranger = createStore([scenario(1)], { owner: false });
      const r = await handleAutoDepositJob(base, { ...submitDeps(), createClient: () => fakeClient(stranger), fetchImpl: fakeFetch(stranger) });
      assert.deepEqual([r.ok, r.statusCode, r.error, r.evaluated, stranger.fetches], [false, 403, 'scheduled_actor_not_platform_owner', 0, 0]);
      assert.equal(stranger.log.some((q) => q.sql === CANDIDATES_SQL || q.sql.includes('aws_tenant_auto_deposit_optin')), false);
      assert.equal(stranger.log.at(-1).sql, 'ROLLBACK');
      // The database is down: 503, nothing submitted.
      const broken = await handleAutoDepositJob(base, { createClient: () => ({ async query() { throw new Error('db down at 10.0.0.1'); } }) });
      assert.deepEqual([broken.ok, broken.statusCode, broken.error, broken.liveProviderCalled, broken.submitted], [false, 503, 'auto_deposit_failed', false, 0]);
    });

    // On: one run, one JSON log line per invocation with the same summary.
    lines.length = 0;
    await withEnv(PRODUCTION, async () => {
      const r = await handleAutoDepositJob(base, deps);
      assert.deepEqual([r.ok, r.mode, r.submitted, dbOpened, store.processPosts], [true, 'production', 1, 1, 1]);
      assert.equal(lines.length, 1);
      const logged = JSON.parse(lines[0]);
      assert.equal(logged.event, 'auto_deposit');
      assert.deepEqual([logged.job, logged.mode, logged.dryRun, logged.liveProviderCalled, logged.submitPosted, logged.submitted, logged.checks], [AUTO_DEPOSIT_JOB, 'production', false, true, true, 1, r.checks]);
      assert.doesNotMatch(lines[0], /1250|125050|1001|9001|\.jpg|1234567890|sso-|prod-fi-key/);
    });
  } finally {
    console.log = realLog;
  }
  assert.equal(reasonCodeOf('Check not found'), 'check_not_found');
  assert.equal(reasonCodeOf('step_up_required'), 'step_up_required');
  assert.equal(reasonCodeOf(null), 'not_submitted');
});

test('no HTTP request can switch the job-only authority on: not the body, not deps, not the dispatch wrap', async () => {
  await withEnv(PRODUCTION, async () => {
    // Everything the job would need is in place: the opt-in on, turned on by this member. Only a button step-up is missing.
    const call = (store, extra) => handleProductionCheckAltSubmit({
      client: fakeClient(store), mapping: { application_user_id: MEMBER, email: '' }, claims: { sub: COGNITO_SUB, origin_jti: 'j1' },
      body: { check_intake_item_id: id('c', 1) }, spoof: {}, fetchImpl: fakeFetch(store), deps: submitDeps(), ...extra,
    });
    for (const extra of [
      {},
      { body: { check_intake_item_id: id('c', 1), automation: AUTOMATION, kind: 'auto_deposit', auto_deposit: true, requireStepUp: false } },
      { deps: { ...submitDeps(), automation: AUTOMATION } },
      { claims: { sub: COGNITO_SUB, origin_jti: 'j1', automation: AUTOMATION } },
      { automation: undefined },
      { automation: null },
    ]) {
      const store = createStore([scenario(1)]);
      const r = await call(store, extra);
      assert.deepEqual([r.ok, r.statusCode, r.error, store.fetches, store.deposits.length], [false, 403, 'step_up_required', 0, 0], JSON.stringify(Object.keys(extra)));
    }
    // An unknown or malformed automation is refused outright, never read as "no step-up needed".
    for (const automation of [{ kind: 'other' }, {}, true, 'auto_deposit', ['auto_deposit'], { kind: 'AUTO_DEPOSIT' }]) {
      const store = createStore([scenario(1)]);
      const r = await call(store, { automation });
      assert.deepEqual([r.ok, r.error, store.fetches, store.deposits.length], [false, 'automation_unsupported', 0, 0], JSON.stringify(automation));
      assert.equal(isAutoDepositAutomation(automation), false);
    }
    // The argument itself works (this is what the job passes).
    const ok = createStore([scenario(1)]);
    const accepted = await call(ok, { automation: AUTOMATION });
    assert.deepEqual([accepted.ok, accepted.status, ok.processPosts], [true, 'submitted', 1]);

    // Through the real HTTP dispatch (the Deposit button's path), with automation in the body and in deps.
    const store = createStore([scenario(1)]);
    const event = {
      rawPath: '/functions/v1/checkalt-submit-deposit',
      headers: { authorization: 'Bearer test-id-token' },
      body: JSON.stringify({ check_intake_item_id: id('c', 1), automation: AUTOMATION }),
      automation: AUTOMATION,
      requestContext: { stage: 'staging', http: { method: 'POST', path: '/functions/v1/checkalt-submit-deposit' }, authorizer: { jwt: { claims: { sub: COGNITO_SUB, email: 'm@example.com', token_use: 'id', origin_jti: 'j1' } } } },
    };
    const viaHttp = await runProductionCheckAltHandler('checkalt-submit-deposit', event, {
      ...submitDeps(), automation: AUTOMATION, createClient: () => fakeClient(store), fetchImpl: fakeFetch(store),
      loadDatabaseCredentials: async () => ({ host: 'localhost', username: 'checksops', password: 'x', database: 'checksops' }),
    });
    assert.deepEqual([viaHttp.ok, viaHttp.statusCode, viaHttp.error, store.fetches, store.deposits.length], [false, 403, 'step_up_required', 0, 0]);
    assert.ok(store.log.some((q) => q.sql === LOOKUP_MAPPING_SQL), 'the request went through the signed-in path');
  });

  const api = path.join(ROOT, 'functions/api');
  const read = (rel) => fs.readFileSync(path.join(api, rel), 'utf8');
  // The dispatch wrap, the HTTP router and the sandbox HTTP wrap never mention it.
  for (const rel of ['providers/production/checkalt-dispatch.mjs', 'providers.mjs', 'providers/parity/dispatch.mjs', 'data.mjs']) {
    assert.doesNotMatch(read(rel), /automation|onQueued|runSandboxCheckAltSubmitForAutoDeposit|auto-deposit\.mjs/i, rel);
  }
  const submit = read('providers/production/checkalt-submit.mjs');
  assert.doesNotMatch(submit, /body\??\.automation|deps\??\.automation|claims\??\.automation|event\??\.automation/);
  assert.equal(submit.match(/automation/g).length, 2, 'the parameter and its one use, nothing else');
  assert.match(submit, /requireStepUp: true,\n    automation,\n  \}\);/);
  const parity = read('providers/parity/checkalt-functions.mjs');
  assert.doesNotMatch(parity, /body\??\.automation|deps\??\.automation|body\??\.onQueued|deps\??\.onQueued/);
  // The sandbox job entry is an export, not an HTTP handler; the HTTP wrap passes a fixed argument list.
  assert.equal(Object.values(CHECKALT_PARITY_HANDLERS).includes(runSandboxCheckAltSubmitForAutoDeposit), false);
  assert.match(parity, /const result = await handler\.run\(\{\n        client, mapping, claims, body, spoof, ctx, fetchImpl: deps\.fetchImpl \|\| fetch, deps,\n      \}\);/);
  // Only the job imports the job entry and passes the argument.
  const users = fs.readdirSync(api, { recursive: true }).map(String).filter((f) => f.endsWith('.mjs'))
    .filter((f) => /runSandboxCheckAltSubmitForAutoDeposit|AUTO_DEPOSIT_AUTOMATION_KIND/.test(read(f))).map((f) => f.split(path.sep).join('/')).sort();
  assert.deepEqual(users, ['auto-deposit.mjs', 'providers/parity/checkalt-functions.mjs', 'providers/production/checkalt-authz.mjs']);
});

test('the sandbox job entry: the same authority as production, before anything is written or sent', async () => {
  await withEnv(SANDBOX, async () => {
    const call = (store, extra = {}) => {
      store.user = MEMBER;
      return runSandboxCheckAltSubmitForAutoDeposit({
        client: fakeClient(store), mapping: { application_user_id: MEMBER, email: '' }, body: { check_intake_item_id: id('c', 1) },
        automation: AUTOMATION, fetchImpl: fakeFetch(store), deps: submitDeps(), ...extra,
      });
    };
    for (const [options, extra, error] of [
      [{}, { automation: null }, 'automation_unsupported'],
      [{}, { automation: { kind: 'other' } }, 'automation_unsupported'],
      [{}, { body: {} }, 'check_intake_item_id is required'],
      [{}, { body: { check_intake_item_id: id('c', 9) } }, 'Check not found'],
      [{ members: {} }, {}, 'financial_unauthorized'],
      [{ optin: {} }, {}, 'not_opted_in'],
      [{ optedBy: {} }, {}, 'opt_in_not_authorized'],
      [{ optedBy: { [TENANT]: MEMBER_2 }, stepups: [code(scenario(1))] }, {}, 'opt_in_not_authorized'],
    ]) {
      const store = createStore([scenario(1)], options);
      const r = await call(store, extra);
      assert.deepEqual([r.ok, r.error, store.fetches, store.sandboxOps.length], [false, error, 0, 0], error);
    }
    // Paths or anything else in the body are not passed on: only the check id reaches the submit.
    const store = createStore([scenario(1)]);
    const r = await call(store, { body: { check_intake_item_id: id('c', 1), deposit_front_path: 'checks/x/other.jpg', tenant_id: OTHER_TENANT } });
    assert.deepEqual([r.ok, r.success, r.status, r.productionExecution, store.processPosts], [true, true, 'submitted', false, 1]);
  });
  // Sandbox execution off: the entry refuses like the button's sandbox path.
  await withEnv({ ...SANDBOX, AWS_PROVIDER_SANDBOX_EXECUTION_ENABLED: undefined }, async () => {
    const store = createStore([scenario(1)]);
    store.user = MEMBER;
    const r = await runSandboxCheckAltSubmitForAutoDeposit({ client: fakeClient(store), mapping: { application_user_id: MEMBER }, body: { check_intake_item_id: id('c', 1) }, automation: AUTOMATION, fetchImpl: fakeFetch(store), deps: submitDeps() });
    assert.deepEqual([r.ok, r.error, store.fetches, store.sandboxOps.length], [false, 'provider_disabled', 0, 0]);
  });
});

test('authority: the company switch replaces the step-up only for the job; the button still needs its own', async () => {
  assert.equal(AUTO_DEPOSIT_CHECK_TOTP_ACTION, 'deposit.auto_authorize');
  assert.equal(STEPUP_ENDPOINT_ACTION, AUTO_DEPOSIT_CHECK_TOTP_ACTION);
  assert.equal(AUTO_DEPOSIT_OPTIN_TOTP_ACTION, 'deposit.auto_optin');
  assert.equal(OPTIN_ENDPOINT_ACTION, AUTO_DEPOSIT_OPTIN_TOTP_ACTION);
  // Not a button action: neither the switch nor a former per-check code ever counts as the Deposit button's step-up, and the reverse.
  assert.equal(FINANCIAL_CHECKALT_STEPUP_ACTIONS.includes(AUTO_DEPOSIT_CHECK_TOTP_ACTION), false);
  assert.equal(FINANCIAL_CHECKALT_STEPUP_ACTIONS.includes(AUTO_DEPOSIT_OPTIN_TOTP_ACTION), false);
  assert.deepEqual([...FINANCIAL_CHECKALT_STEPUP_ACTIONS], ['deposit.submit', 'deposit.approve']);
  await withEnv(PRODUCTION, async () => {
    const s = scenario(1);
    const memberships = [{ tenant_id: TENANT, role: 'member' }];
    const authorize = (store, extra = {}) => authorizeCheckAltProduction({
      client: fakeClient(store), mapping: { application_user_id: MEMBER }, claims: { sub: COGNITO_SUB, origin_jti: 'j1' }, memberships, check: s.check, requireStepUp: true, ...extra,
    });
    // The button: the opt-in does not help; its own fresh step-up does.
    assert.equal((await authorize(createStore([s]))).error, 'step_up_required');
    const withButtonCode = createStore([s], { stepups: [{ ...code(s, { action: 'deposit.submit' }), metadata: { ...code(s).metadata, login_session: `${COGNITO_SUB}:jti:j1` } }] });
    assert.equal((await authorize(withButtonCode)).ok, true);
    // The job: the switch, turned on by the acting member, is the whole authority; a button step-up adds nothing.
    assert.equal((await authorize(createStore([s], { optedBy: { [TENANT]: MEMBER_2 }, stepups: withButtonCode.stepups }), { automation: AUTOMATION })).error, 'opt_in_not_authorized');
    const ok = await authorize(createStore([s]), { automation: AUTOMATION });
    assert.deepEqual([ok.ok, ok.totpRow.action_key, ok.totpRow.user_id, ok.totpRow.id, ok.amountCents], [true, 'deposit.auto_optin', MEMBER, id('e', 1), 125050]);
    assert.equal((await authorize(createStore([s], { optin: {} }), { automation: AUTOMATION })).error, 'not_opted_in');
    // Not a member: refused as for the button, and the log is not even read.
    const outsider = createStore([s], { members: {} });
    assert.equal((await authorize(outsider, { automation: AUTOMATION })).error, 'financial_unauthorized');
    assert.equal(outsider.log.some((q) => q.sql.includes('financial_stepup_log') || q.sql.includes('aws_tenant_auto_deposit_optin')), false);
    assert.equal((await authorize(createStore([s]), { automation: AUTOMATION, memberships: [] })).error, 'cross_tenant_denied');
    // The lookup itself: this company's switch, on, with who turned it on and the step-up row behind it.
    const store = createStore([s]);
    await authorizeAutoDepositAutomation(fakeClient(store), { userId: MEMBER, check: s.check, amountCents: 125050 });
    assert.deepEqual(store.log.find((x) => x.sql === AUTO_DEPOSIT_OPTIN_AUTHORITY_SQL).params, [TENANT]);
    for (const clause of [/FROM public\.tenant_auto_deposit_optins o/, /o\.tenant_id = \$1::uuid/, /o\.enabled IS TRUE/, /o\.enabled_by IS NOT NULL/, /o\.stepup_log_id IS NOT NULL/]) assert.match(AUTO_DEPOSIT_OPTIN_AUTHORITY_SQL, clause);
    assert.equal(store.log.some((x) => x.sql.includes('financial_stepup_log')), false);
    for (const bad of [{ userId: null, check: s.check, amountCents: 125050 }, { userId: MEMBER, check: {}, amountCents: 125050 }, { userId: MEMBER, check: s.check, amountCents: null }]) {
      assert.equal((await authorizeAutoDepositAutomation(fakeClient(createStore([s])), bad)).ok, false);
    }
  });
});

test('the step-up endpoint records a per-check code with the check id and the server amount, for a member of the check\'s company', async () => {
  const s = scenario(1);
  const claims = { sub: COGNITO_SUB, origin_jti: 'j1' };
  const bind = (store, body, user = MEMBER) => resolveFinancialStepUpBinding({ client: fakeClient(store), mapping: { application_user_id: user }, claims, body, spoof: {} });
  const store = createStore([s], { stepups: [] });
  const bound = await bind(store, { action_key: 'deposit.auto_authorize', check_intake_item_id: s.check.id, tenant_id: OTHER_TENANT, amount_cents: 125050 });
  assert.deepEqual([bound.ok, bound.actionKey, bound.check.id, bound.check.tenant_id, bound.amountCents, bound.kind], [true, 'deposit.auto_authorize', s.check.id, TENANT, 125050, undefined]);
  const recorded = await insertAppStepUpLog(fakeClient(store), { application_user_id: MEMBER }, bound);
  assert.deepEqual([recorded.ok, recorded.check_id, recorded.tenant_id, recorded.amount_cents], [true, s.check.id, TENANT, 125050]);
  const [row] = store.stepups;
  assert.deepEqual([row.user_id, row.tenant_id, row.action_key, row.metadata.check_id, row.metadata.amount_cents, row.metadata.source], [MEMBER, TENANT, 'deposit.auto_authorize', s.check.id, 125050, 'app_financial_totp']);
  // The review screen still records it; the job runs the same with or without it.
  await withEnv(PRODUCTION, async () => {
    const r = await run(store, 'production');
    assert.deepEqual([r.submitted, r.checks[0].acting_user_id], [1, MEMBER]);
  });
  // Refused: no check, an unknown check, a browser amount that differs, a user outside the company, an unknown action.
  assert.equal((await bind(createStore([s]), { action_key: 'deposit.auto_authorize' })).error, 'check_intake_item_id is required');
  assert.equal((await bind(createStore([s]), { action_key: 'deposit.auto_authorize', check_intake_item_id: id('c', 9) })).statusCode, 404);
  assert.equal((await bind(createStore([s]), { action_key: 'deposit.auto_authorize', check_intake_item_id: s.check.id, amount_cents: 1 })).error, 'amount_mismatch');
  assert.equal((await bind(createStore([s]), { action_key: 'deposit.auto_authorize', check_intake_item_id: s.check.id }, MEMBER_2)).error, 'cross_tenant_denied');
  assert.equal((await bind(createStore([s]), { action_key: 'deposit.auto_authorise', check_intake_item_id: s.check.id })).error, 'action_mismatch');
  // The existing check-bound action is unchanged.
  assert.equal((await bind(createStore([s]), { action_key: 'deposit.submit', check_intake_item_id: s.check.id })).actionKey, 'deposit.submit');
});

test('routing: index.mjs sends only a scheduler-direct auto-deposit event to the job; nothing else changes', async () => {
  assert.deepEqual([...SCHEDULER_DIRECT_JOBS], ['checkalt-poll-deposits']);
  const event = { checksops_scheduler: 'eventbridge-scheduler', job: 'auto-deposit', rawPath: '/scheduled/auto-deposit', requestContext: { http: { method: 'POST' } }, actor_application_user_id: ACTOR, tenant_ids: [TENANT] };
  assert.equal(isAutoDepositInvocation(event), true);
  for (const forged of [
    { ...event, headers: {} },
    { ...event, version: '2.0' },
    { ...event, routeKey: 'POST /scheduled/auto-deposit' },
    { ...event, body: '{}' },
    { ...event, httpMethod: 'POST' },
    { ...event, isBase64Encoded: false },
    { ...event, requestContext: { ...event.requestContext, apiId: 'x' } },
    { ...event, requestContext: { ...event.requestContext, stage: 'staging' } },
    { ...event, job: 'auto-deposit-dry-run' },
    { ...event, checksops_scheduler: 'other' },
    { ...event, rawPath: '/scheduled/auto-deposit-dry-run' },
    null,
    [],
  ]) assert.equal(isAutoDepositInvocation(forged), false, JSON.stringify(forged));
  const index = fs.readFileSync(path.join(ROOT, 'functions/api/index.mjs'), 'utf8');
  const hook = index.indexOf("if (path === '/scheduled/auto-deposit')");
  assert.ok(hook > index.indexOf("if (path === '/scheduled/auto-deposit-dry-run')") && hook < index.indexOf("if (path.startsWith('/scheduled'))"));
  assert.match(index.slice(hook, hook + 400), /if \(isAutoDepositInvocation\(event\)\) \{/);
  // The route hands the job the event only; the exported handler keeps its one-argument signature.
  assert.match(index.slice(hook, hook + 400), /const report = await handleAutoDepositJob\(event\);/);
  assert.match(index, /^export const handler = async \(event\) => \{$/m);
  const { handler } = await import('../functions/api/index.mjs');
  const lines = [];
  const realLog = console.log;
  console.log = (line) => { lines.push(String(line)); };
  try {
    await withEnv({ ...PRODUCTION, AWS_AUTO_DEPOSIT_ENABLED: undefined }, async () => {
      const res = await handler(event);
      assert.equal(res.statusCode, 403);
      const body = JSON.parse(res.body);
      assert.deepEqual([body.error, body.job, body.dryRun, body.liveProviderCalled, body.submitPosted, body.submitted], ['auto_deposit_disabled', 'auto-deposit', false, false, false, 0]);
      // An HTTP request to the same path is not the job: it never reaches it, whatever the flag.
      const http = await handler({ version: '2.0', rawPath: '/scheduled/auto-deposit', headers: {}, body: JSON.stringify(event), requestContext: { http: { method: 'POST', path: '/scheduled/auto-deposit' } } });
      assert.notEqual(JSON.parse(http.body).job, 'auto-deposit');
      assert.notEqual(http.statusCode, 200);
    });
  } finally {
    console.log = realLog;
  }
  assert.equal(lines.filter((l) => l.includes('"event":"auto_deposit"')).length, 1);
});

test('module: the job reuses the practice job\'s selection and the submit code; it has no provider client of its own', () => {
  const src = fs.readFileSync(path.join(ROOT, 'functions/api/auto-deposit.mjs'), 'utf8');
  assert.deepEqual([...src.matchAll(/^} from '([^']+)';$|^import .* from '([^']+)';$/gm)].map((m) => m[1] || m[2]).sort(), [
    './auto-deposit-dry-run.mjs', './cognito.mjs', './data.mjs', './db-health.mjs', './provider-flags.mjs',
    './providers/production/checkalt-authz.mjs', './providers/production/checkalt-eligibility.mjs',
    './providers/production/checkalt-holds.mjs', './providers/production/checkalt-idempotency.mjs',
    './sandbox-flags.mjs', './secrets.mjs', './tenant-deposits-gate.mjs', 'pg',
  ]);
  assert.deepEqual([...src.matchAll(/import\('([^']+)'\)/g)].map((m) => m[1]).sort(), ['./providers/parity/checkalt-functions.mjs', './providers/production/checkalt-submit.mjs']);
  // No SQL of its own that writes, no provider URL, no share or amount logic.
  // (Below the file's header comment, which quotes the owner on shares.)
  assert.doesNotMatch(src.slice(src.indexOf(' */')), /INSERT INTO|DELETE FROM|UPDATE public|https?:\/\/|fincapture|stakeholder|shares\b/i);
  assert.match(src, /'SET TRANSACTION READ ONLY'/);
  assert.equal(src.match(/console\./g).length, 1);
});
