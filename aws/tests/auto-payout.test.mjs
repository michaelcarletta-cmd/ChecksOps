/**
 * Auto-payout (aws/functions/api/auto-payout.mjs, the 'auto-payout' scheduler job) and the job-only way into the send
 * (aws/functions/api/providers/production/moov-send.mjs handleAutoPayoutMoovSend). No network and no database: Postgres
 * is a transactional fake (a write is visible to a later transaction only once committed) and the payment provider is
 * a stub. SQL 196's claim and finish are played by the fake exactly as the migration's header states them; the same
 * statements against the real SQL 196 are aws/tests/auto-payout-pg.test.mjs.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  AUTO_PAYOUT_CLAIM_LIMIT,
  AUTO_PAYOUT_JOB,
  AUTO_PAYOUT_SETTLE_MIN_AGE_SECONDS,
  AUTO_PAYOUT_START_CUTOFF_MS,
  AUTO_PAYOUT_UNSENT_FINAL_AGE_SECONDS,
  CLAIMED_SQL,
  CLAIM_RESULT_SQL,
  CLAIM_SQL,
  FINISH_SQL,
  LEGS_SQL,
  autoPayoutEnabled,
  autoPayoutMode,
  handleAutoPayoutJob,
  isAutoPayoutInvocation,
  payoutStateOf,
  reasonCodeOf,
} from '../functions/api/auto-payout.mjs';
import { ARMED_SQL, KNOWN_TENANTS_SQL } from '../functions/api/auto-payout-dry-run.mjs';
import { CHECK_AUTO_PAYOUT_TOTP_ACTION } from '../functions/api/check-auto-payout.mjs';
import { LOOKUP_MAPPING_SQL } from '../functions/api/identity.mjs';
import { handleProviderRequest } from '../functions/api/providers.mjs';
import {
  AUTO_PAYOUT_ARM_TOTP_ACTION,
  AUTO_PAYOUT_AUTHORITY_SQL,
  AUTO_PAYOUT_AUTOMATION_KIND,
  AUTO_PAYOUT_PLAN_WINDOW_SECONDS,
  AUTO_PAYOUT_SPEEDS,
  READY_LEG_MAX_AGE_MS,
  SEND_KEY_PREFIX,
  autoPayoutSendBody,
  autoPayoutSpeed,
  handleAutoPayoutMoovSend,
  isAutoPayoutAutomation,
  loadAutoPayoutAuthority,
  requestHash,
  parseSendRequest,
} from '../functions/api/providers/production/moov-send.mjs';
import { SCHEDULER_DIRECT_JOBS } from '../functions/api/scheduled.mjs';

const API = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../functions/api');
const read = (rel) => fs.readFileSync(path.join(API, rel), 'utf8');

const OWNER = '22222222-2222-4222-8222-222222222222';
const MEMBER = 'abd3c2a0-6dc0-4680-92dd-a013e1141c91';
const OTHER_MEMBER = 'abd3c2a0-6dc0-4680-92dd-a013e1141c92';
const TENANT = '2eff5f1a-929d-4ce3-9a8b-cd96b98df42a';
const OTHER_TENANT = '9b1f3c55-1111-4222-8333-444455556666';
const NO_SUCH_TENANT = '44444444-4444-4444-8444-444444444444';
const PARTNER = '7c1d2e3f-4a5b-4c6d-8e7f-901234567890';
const STAKEHOLDER = '1f2e3d4c-5b6a-4978-8a9b-0c1d2e3f4a5b';
const STAKEHOLDER_2 = '2a3b4c5d-6e7f-4a8b-9c0d-1e2f3a4b5c6d';
const STEPUP = '5e5e5e5e-0000-4000-8000-000000000001';
const SUB = 'c4386408-60e1-70e2-abb6-e6194e8e635f';
const id = (prefix, n) => `${prefix}0000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const CHECK = id('c', 1);

const OFF = {
  AWS_AUTO_PAYOUT_ENABLED: undefined,
  AWS_PROVIDER_EXECUTION_ENABLED: undefined,
  AWS_MOOV_ENABLED: undefined,
  AWS_PROVIDER_LIVE_READS_ENABLED: undefined,
  AWS_MOOV_TRANSFER_POST_ENABLED: undefined,
  AWS_MOOV_SEND_POST_ENABLED: undefined,
  AWS_FINANCIAL_PERMISSIONS_ACTIVATED: undefined,
  AWS_PROVIDER_SANDBOX_EXECUTION_ENABLED: undefined,
};
const PRODUCTION = {
  ...OFF,
  AWS_AUTO_PAYOUT_ENABLED: 'true',
  AWS_PROVIDER_EXECUTION_ENABLED: 'true',
  AWS_MOOV_ENABLED: 'true',
  AWS_PROVIDER_LIVE_READS_ENABLED: 'true',
  AWS_MOOV_TRANSFER_POST_ENABLED: 'true',
  AWS_MOOV_SEND_POST_ENABLED: 'true',
  AWS_FINANCIAL_PERMISSIONS_ACTIVATED: 'true',
};
const SANDBOX = { ...OFF, AWS_AUTO_PAYOUT_ENABLED: 'true', AWS_PROVIDER_SANDBOX_EXECUTION_ENABLED: 'true' };
const MODES = [['production', PRODUCTION], ['sandbox', SANDBOX]];

const withEnv = async (vars, fn) => {
  const previous = {};
  for (const [key, value] of Object.entries(vars)) {
    previous[key] = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return await fn();
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
};

const event = (extra = {}) => ({
  checksops_scheduler: 'eventbridge-scheduler',
  job: AUTO_PAYOUT_JOB,
  rawPath: `/scheduled/${AUTO_PAYOUT_JOB}`,
  actor_application_user_id: OWNER,
  tenant_ids: [TENANT],
  ...extra,
});

/** The shares recorded at the turn-on: $25.00 to a stakeholder's bank, $40.00 to a second one, one with no share. */
const snapshotOf = (stakeholders = [
  { check_stakeholder_id: id('a', 1), stakeholder_account_id: STAKEHOLDER, partner_tenant_id: null, cents: 2500 },
  { check_stakeholder_id: id('a', 2), stakeholder_account_id: STAKEHOLDER_2, partner_tenant_id: null, cents: 4000 },
  { check_stakeholder_id: id('a', 3), stakeholder_account_id: id('b', 3), partner_tenant_id: null, cents: 0 },
], checkAmount = 100000) => ({
  check_amount_cents: checkAmount,
  total_cents: stakeholders.reduce((sum, s) => sum + s.cents, 0),
  stakeholders,
});

/**
 * One public.check_auto_payouts row. `fate` is what SQL 196's claim does when it reaches the row: 'claim', or
 * [status, last_error] for a row it retires. `cleared` is whether the check's own deposit is cleared.
 */
const payoutRow = (n, extra = {}) => ({
  check_id: id('c', n), tenant_id: TENANT, enabled: true, status: 'armed', send_key: null, snapshot: snapshotOf(),
  enabled_by: MEMBER, stepup_log_id: STEPUP, claimed_at: null, finished_at: null, last_error: null,
  cleared: true, fate: 'claim', ...extra,
});
const claimedRow = (n, ageSeconds, extra = {}) => payoutRow(n, {
  status: 'claimed', send_key: id('5', n), claimed_at: Date.now() - ageSeconds * 1000, ...extra,
});

const leg = (row, index, recipientIndex, status, cents, extra = {}) => ({
  id: id('1', (Number(row.check_id.slice(-4)) * 100) + index),
  tenant_id: row.tenant_id,
  environment: 'production',
  status,
  idempotency_key: `${SEND_KEY_PREFIX}${row.send_key}:${index}:wallet`,
  amount_cents: cents,
  speed: 'standard',
  leg_role: 'send_wallet',
  check_id: row.check_id,
  provider_transfer_id: status === 'ready' ? null : `moov-old-${index}`,
  created_at: new Date().toISOString(),
  provider_metadata: {
    checksops_kind: 'send', leg_index: index, recipient_index: recipientIndex, recipient_kind: 'stakeholder',
    recipient_id: recipientIndex === 0 ? STAKEHOLDER : STAKEHOLDER_2, recipient_name: 'Named Person', destination_kind: 'bank',
    source_moov_payment_method_id: 'pm-wallet', destination_moov_payment_method_id: recipientIndex === 0 ? 'pm-stk-std' : 'pm-stk2-std',
    facilitator_account_id: 'platform-acct', request_hash: extra.request_hash ?? null,
  },
  ...extra,
});
/** The request hash the send computes for a row's snapshot, so planted legs belong to the same payment. */
const hashOf = (row) => requestHash(parseSendRequest(autoPayoutSendBody(row)));

const STAKEHOLDERS = (environment) => [
  { id: STAKEHOLDER, tenant_id: TENANT, nickname: 'Roofing Sub', provider: 'moov', provider_account_id: 'stk-acct', provider_bank_account_id: 'stk-bank', verification_status: 'verified', is_active: true, origin: 'tenant_owned', is_partner_payout: false, provider_environment: environment },
  { id: STAKEHOLDER_2, tenant_id: TENANT, nickname: 'Supplier', provider: 'moov', provider_account_id: 'stk2-acct', provider_bank_account_id: 'stk2-bank', verification_status: 'verified', is_active: true, origin: 'tenant_owned', is_partner_payout: false, provider_environment: null },
];

/** Transactional fake: writes are visible to later transactions only once committed. */
const fakeDb = ({
  mode = 'production',
  payouts = [],
  transfers = [],
  owner = OWNER,
  tenants = [TENANT, OTHER_TENANT],
  members = { [MEMBER]: [TENANT], [OTHER_MEMBER]: [TENANT] },
  stepUps = [{ id: STEPUP, user_id: MEMBER, tenant_id: TENANT, action_key: 'payout.auto_arm' }],
  buttonStepUps = [],
  stakeholders = STAKEHOLDERS(mode),
  failOn = null,
} = {}) => {
  const committed = { transfers: transfers.map((t) => ({ ...t })), payouts: payouts.map((p) => ({ ...p })), events: [] };
  let pending = null;
  const state = () => pending || committed;
  const log = [];
  const gucs = {};
  let nextId = 1;
  const counts = { claims: [], finishes: [], connects: 0 };
  const client = {
    log,
    committed,
    counts,
    gucs,
    connect: async () => { counts.connects += 1; },
    end: async () => {},
    query: async (sql, params = []) => {
      log.push({ sql, params, user: gucs['request.app_user_id'] ?? null });
      if (failOn && failOn(sql, params)) { const error = new Error('boom'); error.code = 'XX000'; throw error; }
      if (sql === 'BEGIN') {
        pending = {
          transfers: committed.transfers.map((t) => ({ ...t })),
          payouts: committed.payouts.map((p) => ({ ...p })),
          events: [...committed.events],
        };
        return { rows: [] };
      }
      if (sql === 'COMMIT') {
        if (pending) Object.assign(committed, pending);
        pending = null;
        return { command: 'COMMIT', rows: [] };
      }
      if (sql === 'ROLLBACK') { pending = null; return { rows: [] }; }
      if (/^(SET TRANSACTION|SET LOCAL|SET idle|SAVEPOINT|RELEASE SAVEPOINT|ROLLBACK TO SAVEPOINT)/.test(sql)) return { rows: [] };
      if (sql.startsWith('SELECT set_config($1, $2, true)')) { gucs[params[0]] = params[1]; return { rows: [{}] }; }
      if (sql.startsWith('SELECT set_config')) {
        const name = sql.match(/set_config\('([^']+)', '([^']*)'/);
        if (name) gucs[name[1]] = name[2];
        return { rows: [{}] };
      }
      if (sql.includes('pg_advisory_xact_lock')) return { rows: [{}] };
      if (sql.includes('pg_try_advisory_lock')) return { rows: [{ ok: true }] };
      if (sql.includes('pg_advisory_unlock')) return { rows: [{ ok: true }] };
      const user = gucs['request.app_user_id'] ?? null;
      const canRead = (tenantId) => user === owner || (members[user] || []).includes(tenantId);

      // The job's own statements.
      if (sql === 'SELECT public.is_platform_owner() AS ok') return { rows: [{ ok: user === owner }] };
      if (sql === KNOWN_TENANTS_SQL) return { rows: tenants.filter((t) => params[0].includes(t)).map((t) => ({ id: t })) };
      if (sql === ARMED_SQL) {
        return {
          rows: state().payouts
            .filter((p) => p.enabled && p.status === 'armed' && params[0].includes(p.tenant_id) && canRead(p.tenant_id))
            .slice(0, params[1])
            .map((p) => ({ check_id: p.check_id, tenant_id: p.tenant_id, snapshot: p.snapshot, check_in_company: true, deposit_cleared: p.cleared })),
        };
      }
      if (sql === CLAIMED_SQL) {
        const age = (p) => (Date.now() - p.claimed_at) / 1000;
        return {
          rows: state().payouts
            .filter((p) => p.status === 'claimed' && p.send_key && p.enabled_by && params[0].includes(p.tenant_id) && canRead(p.tenant_id)
              && age(p) > params[1])
            .sort((a, b) => a.claimed_at - b.claimed_at)
            .slice(0, params[4])
            .map((p) => ({
              check_id: p.check_id, tenant_id: p.tenant_id, send_key: p.send_key, enabled_by: p.enabled_by,
              unsent_final: age(p) > params[2], plan_window_open: age(p) < params[3],
            })),
        };
      }
      if (sql === CLAIM_SQL) {
        // SQL 196 d): up to p_limit armed rows of the given companies whose deposit is cleared, oldest first; each is
        // retired (stale, over_allocated) or stamped claimed with a send key, and only a claimed one is returned.
        const [limit, tenantIds] = params;
        counts.claims.push({ limit, tenantIds, financial: gucs['request.financial_execution'], user });
        const out = [];
        for (const p of state().payouts.filter((x) => x.enabled && x.status === 'armed' && tenantIds.includes(x.tenant_id) && x.cleared).slice(0, limit)) {
          if (p.fate === 'claim') {
            p.status = 'claimed';
            p.send_key = p.send_key || id('5', Number(p.check_id.slice(-4)));
            p.claimed_at = Date.now();
            out.push({ check_id: p.check_id, tenant_id: p.tenant_id, send_key: p.send_key, enabled_by: p.enabled_by });
          } else {
            [p.status, p.last_error] = p.fate;
          }
        }
        return { rows: out };
      }
      if (sql === CLAIM_RESULT_SQL) {
        return {
          rows: state().payouts
            .filter((p) => params[0].includes(p.check_id) && params[1].includes(p.tenant_id) && p.status !== 'armed')
            .map((p) => ({ check_id: p.check_id, tenant_id: p.tenant_id, status: p.status, last_error: p.last_error })),
        };
      }
      if (sql === FINISH_SQL) {
        // SQL 196 e): paid, partial or failed, only from claimed.
        const [checkId, status, error] = params;
        counts.finishes.push({ checkId, status, error, user });
        const p = state().payouts.find((x) => x.check_id === checkId);
        if (!['paid', 'partial', 'failed'].includes(status)) { const e = new Error('auto_payout_finish_invalid'); e.code = '22023'; throw e; }
        if (!p) { const e = new Error('auto_payout_not_found'); e.code = 'P0002'; throw e; }
        if (p.status !== 'claimed') { const e = new Error('auto_payout_not_claimed'); e.code = '55000'; throw e; }
        p.status = status;
        p.finished_at = Date.now();
        p.last_error = status === 'paid' ? null : error;
        return { rows: [{ status }] };
      }
      if (sql === LEGS_SQL) {
        return { rows: state().transfers.filter((t) => t.tenant_id === params[0] && t.idempotency_key.startsWith(params[1]) && canRead(t.tenant_id)) };
      }

      // The send's statements (moov-send.mjs), as aws/tests/moov-production-send.test.mjs plays them.
      if (sql === AUTO_PAYOUT_AUTHORITY_SQL) {
        const p = state().payouts.find((x) => x.check_id === params[0] && canRead(x.tenant_id));
        if (!p) return { rows: [] };
        return {
          rows: [{
            check_id: p.check_id, tenant_id: p.tenant_id, status: p.status, send_key: p.send_key, snapshot: p.snapshot,
            enabled_by: p.enabled_by, stepup_log_id: p.stepup_log_id,
            plan_window_open: p.claimed_at !== null && (Date.now() - p.claimed_at) / 1000 < params[1],
            stepup_ok: stepUps.some((s) => s.id === p.stepup_log_id && s.user_id === p.enabled_by && s.tenant_id === p.tenant_id && s.action_key === params[2]),
          }],
        };
      }
      if (sql === LOOKUP_MAPPING_SQL) {
        return { rows: params[0] === SUB ? [{ application_user_id: MEMBER, cognito_sub: SUB, email: 'tester@example.com', status: 'active' }] : [] };
      }
      if (sql.includes('FROM public.tenant_users')) {
        return { rows: (members[params[0]] || []).map((t) => ({ tenant_id: t, role: 'member', tenant_name: 'Freedom', tenant_slug: 'freedom' })) };
      }
      if (sql.includes('FROM public.user_roles')) return { rows: [] };
      if (sql.includes('FROM public.tenants WHERE id')) return { rows: [{ moov_allowlisted: true, moov_environment: mode }] };
      if (sql.includes('FROM public.financial_stepup_log')) {
        // The button's own lookup (loadSessionFundStepUp): wallet.fund rows of this login only.
        const [userId, tenantId, action] = params;
        return { rows: buttonStepUps.filter((s) => s.user_id === userId && s.tenant_id === tenantId && s.action_key === action).map((s) => ({ id: s.id, created_at: new Date().toISOString() })) };
      }
      if (sql.includes('FROM public.check_intake_items')) {
        const p = committed.payouts.find((x) => x.check_id === params[0]);
        return { rows: p ? [{ id: p.check_id, tenant_id: p.tenant_id, shared_with_sender: false }] : [] };
      }
      if (sql.includes('FROM public.payment_provider_accounts')) {
        return { rows: params[0] === TENANT && params[1] === mode ? [{ tenant_id: TENANT, environment: mode, provider_account_id: 'moov-acct', onboarding_status: 'active' }] : [] };
      }
      if (sql.includes('SELECT * FROM public.payment_wallets')) {
        return {
          rows: params[1] === mode && params[2] === 'operating'
            ? [{ id: 'wallet-row', tenant_id: TENANT, environment: mode, wallet_type: 'operating', provider_wallet_id: 'wallet-1', provider_payment_method_id: 'pm-wallet' }]
            : [],
        };
      }
      if (sql.includes('INSERT INTO public.payment_wallets')) {
        return { rows: [{ id: 'wallet-row', tenant_id: params[0], environment: params[1], wallet_type: params[2], provider_wallet_id: params[4], provider_payment_method_id: params[6], available_cents: params[7], pending_cents: params[8] }] };
      }
      if (sql.includes('FROM public.payment_provider_methods')) {
        return { rows: [{ id: '8eb5b26e-6f66-435c-a578-880fb7fc14dd', provider_bank_account_id: 'bank-1', is_default: true }] };
      }
      if (sql.includes('FROM public.stakeholder_accounts')) {
        return { rows: stakeholders.filter((s) => s.id === params[0] && s.tenant_id === params[1]) };
      }
      if (sql.includes('FROM public.shared_checks')) return { rows: [] };
      if (sql.includes('COALESCE(sum(amount_cents)')) return { rows: [{ cents: 0 }] };
      if (sql.includes('SELECT * FROM public.payment_transfers') && sql.includes('left(idempotency_key')) {
        const [tenantId, prefix] = params;
        return {
          rows: state().transfers
            .filter((t) => t.tenant_id === tenantId && t.idempotency_key.startsWith(prefix))
            .sort((a, b) => a.provider_metadata.leg_index - b.provider_metadata.leg_index),
        };
      }
      if (sql.includes('INSERT INTO public.payment_transfers')) {
        if (state().transfers.some((t) => t.tenant_id === params[0] && t.idempotency_key === params[2])) {
          const error = new Error('duplicate key value'); error.code = '23505'; throw error;
        }
        state().transfers.push({
          id: id('7', nextId++),
          tenant_id: params[0], environment: params[1], status: 'ready', idempotency_key: params[2],
          amount_cents: params[3], speed: params[4], description: params[5], source_payment_method_id: params[7],
          destination_tenant_id: params[8], wallet_id: params[9], leg_role: params[10], check_id: params[11],
          provider_metadata: JSON.parse(params[13]), created_by: params[14], provider_transfer_id: null,
          created_at: new Date().toISOString(), financial: gucs['request.financial_execution'],
        });
        return { rows: [] };
      }
      if (sql.includes("SET status = 'submitting'")) {
        const row = state().transfers.find((t) => t.id === params[0] && t.status === 'ready' && !t.provider_transfer_id);
        if (!row) return { rows: [] };
        row.status = 'submitting';
        return { rows: [{ ...row }] };
      }
      if (sql.includes("SET status = 'canceled'")) {
        const row = state().transfers.find((t) => t.id === params[0] && t.status === 'ready');
        if (row) { row.status = 'canceled'; row.failure_reason = params[1]; }
        return { rows: row ? [{ id: row.id }] : [] };
      }
      if (sql.includes('UPDATE public.payment_transfers') && sql.includes('failure_reason = $3')) {
        const row = state().transfers.find((t) => t.id === params[0] && t.status === 'submitting');
        if (row) { row.status = params[1]; row.failure_reason = params[2]; }
        return { rows: row ? [{ ...row }] : [] };
      }
      if (sql.includes('UPDATE public.payment_transfers') && sql.includes('provider_transfer_id = $2')) {
        const row = state().transfers.find((t) => t.id === params[0]);
        Object.assign(row, { provider_transfer_id: params[1], provider_status: params[2], status: params[3] });
        return { rows: [{ ...row }] };
      }
      if (sql.includes('INSERT INTO public.payment_event_log')) {
        state().events.push({ environment: params[0], type: params[2], status: params[3] });
        return { rows: [] };
      }
      return { rows: [] };
    },
  };
  return client;
};

const METHODS = {
  'moov-acct': [
    { paymentMethodType: 'moov-wallet', paymentMethodID: 'pm-wallet', wallet: { walletID: 'wallet-1' } },
    { paymentMethodType: 'ach-debit-fund', paymentMethodID: 'pm-debit', bankAccount: { bankAccountID: 'bank-1' } },
  ],
  'stk-acct': [
    { paymentMethodType: 'ach-credit-standard', paymentMethodID: 'pm-stk-std', bankAccount: { bankAccountID: 'stk-bank' } },
    { paymentMethodType: 'ach-credit-same-day', paymentMethodID: 'pm-stk-sd', bankAccount: { bankAccountID: 'stk-bank' } },
  ],
  'stk2-acct': [
    { paymentMethodType: 'ach-credit-standard', paymentMethodID: 'pm-stk2-std', bankAccount: { bankAccountID: 'stk2-bank' } },
  ],
};

/** `posts`: the answer to each transfer POST in order ({ status, body } or { throw }); 201 created by default. */
const moovStub = ({ available = 1_000_000, posts = [], onPost = null } = {}) => {
  const calls = [];
  let postIndex = 0;
  const impl = async (url, init = {}) => {
    const method = String(init.method || 'GET').toUpperCase();
    const full = String(url).replace(/^https:\/\/[^/]+/, '');
    const [route] = full.split('?');
    let body = null;
    try { body = init.body ? JSON.parse(init.body) : null; } catch { body = String(init.body); }
    calls.push({ method, path: route, headers: init.headers || {}, body });
    const reply = (status, data) => ({ ok: status < 400, status, text: async () => JSON.stringify(data) });
    if (route.includes('/oauth2/token')) return reply(200, { access_token: 't', expires_in: 300 });
    if (method === 'GET' && /\/accounts\/moov-acct\/wallets$/.test(route)) {
      return reply(200, [{ walletID: 'wallet-1', walletType: 'default', availableBalance: { value: available }, pendingBalance: { value: 0 } }]);
    }
    const pm = route.match(/^\/accounts\/([^/]+)\/payment-methods$/);
    if (method === 'GET' && pm) return METHODS[pm[1]] ? reply(200, METHODS[pm[1]]) : reply(404, { error: 'not found' });
    if (method === 'POST' && route.endsWith('/transfers')) {
      if (onPost) onPost();
      const result = posts[postIndex++] || { status: 201, body: { transferID: `moov-xfer-${postIndex}`, status: 'created' } };
      if (result.throw) throw result.throw;
      return reply(result.status, result.body);
    }
    return reply(500, { message: `unexpected ${method} ${route}` });
  };
  return { calls, impl, posts: () => calls.filter((c) => c.method === 'POST' && c.path.endsWith('/transfers')) };
};

const depsFor = (client, moov, extra = {}) => {
  const lines = [];
  return {
    lines,
    deps: {
      createClient: () => client,
      fetchImpl: moov.impl,
      loadProviderSecrets: async () => ({ MOOV_PUBLIC_KEY: 'pk', MOOV_SECRET_KEY: 'sk', MOOV_ACCOUNT_ID: 'platform-acct' }),
      loadSandboxCredentials: async () => ({ moov: { publicKey: 'spk', secretKey: 'ssk', platformAccountId: 'platform-acct' } }),
      log: (line) => lines.push(line),
      ...extra,
    },
  };
};
const runJob = async (client, moov, { eventExtra = {}, depsExtra = {} } = {}) => {
  const { deps, lines } = depsFor(client, moov, depsExtra);
  const report = await handleAutoPayoutJob(event(eventExtra), deps);
  return { report, lines };
};
const flags = (r) => [r.dryRun, r.claimed, r.liveProviderCalled, r.transferPosted, r.moneyMoved];
const rowOf = (client, n) => client.committed.payouts.find((p) => p.check_id === id('c', n));
const checkOf = (report, n) => report.checks.find((c) => c.check_id === id('c', n));

test('a cleared, armed check is claimed, the claim is committed, then it is paid from the snapshot and finished paid (both modes)', async () => {
  for (const [mode, env] of MODES) {
    await withEnv(env, async () => {
      const client = fakeDb({ mode, payouts: [payoutRow(1)] });
      const seen = [];
      const moov = moovStub({ onPost: () => seen.push({ payout: rowOf(client, 1).status, legs: client.committed.transfers.map((t) => t.status) }) });
      const { report, lines } = await runJob(client, moov);
      assert.deepEqual([report.ok, report.statusCode, report.mode, report.job], [true, 200, mode, AUTO_PAYOUT_JOB], JSON.stringify(report));
      assert.deepEqual(flags(report), [false, true, true, true, true], mode);
      assert.deepEqual([report.paid, report.partial, report.failed, report.leftClaimed, report.claimCalls], [1, 0, 0, 0, 1], mode);

      // The claim: SQL 196's own function, one row, the listed companies, as the platform owner with no financial execution.
      assert.deepEqual(client.counts.claims, [{ limit: AUTO_PAYOUT_CLAIM_LIMIT, tenantIds: [TENANT], financial: '0', user: OWNER }]);
      // Committed as 'claimed' before the first transfer was posted, and every leg committed before its own POST.
      assert.deepEqual(seen, [
        { payout: 'claimed', legs: ['submitting', 'ready'] },
        { payout: 'claimed', legs: [client.committed.transfers[0].status, 'submitting'] },
      ], mode);
      assert.ok(['submitted', 'pending', 'processing', 'completed'].includes(client.committed.transfers[0].status));

      // The payment is the snapshot: one transfer per stakeholder with a share, to that stakeholder's bank, standard speed.
      const posts = moov.posts();
      assert.deepEqual(posts.map((p) => [p.path, p.body.source.paymentMethodID, p.body.destination.paymentMethodID, p.body.amount.value]), [
        ['/accounts/platform-acct/transfers', 'pm-wallet', 'pm-stk-std', 2500],
        ['/accounts/platform-acct/transfers', 'pm-wallet', 'pm-stk2-std', 4000],
      ], mode);
      const legs = client.committed.transfers;
      const row = rowOf(client, 1);
      assert.deepEqual(legs.map((t) => t.idempotency_key), [`send:${row.send_key}:0:wallet`, `send:${row.send_key}:1:wallet`], 'the send key is the payment\'s idempotency key');
      assert.deepEqual(posts.map((p) => p.headers['X-Idempotency-Key']), legs.map((t) => t.id));
      // The wallet covers the payout, so Same Day; the second stakeholder's bank has no same-day credit, so Next Day.
      for (const t of legs) {
        assert.deepEqual([t.environment, t.speed, t.check_id, t.created_by, t.leg_role, t.financial], [mode, AUTO_PAYOUT_SPEEDS.fundedFallback, CHECK, MEMBER, 'send_wallet', '1'], mode);
        assert.deepEqual([t.provider_metadata.stepup_id, t.provider_metadata.automation, t.provider_metadata.recipient_kind], [STEPUP, AUTO_PAYOUT_AUTOMATION_KIND, 'stakeholder']);
      }
      // Finished through SQL 196, as the platform owner, after the legs.
      assert.deepEqual(client.counts.finishes, [{ checkId: CHECK, status: 'paid', error: null, user: OWNER }]);
      assert.deepEqual([row.status, row.last_error], ['paid', null]);
      assert.deepEqual(report.checks, [{ check_id: CHECK, tenant_id: TENANT, phase: 'claim', outcome: 'paid', reason: 'paid', legs: 2, recipients: 2 }]);

      // One JSON log line: ids, counts and codes only.
      assert.equal(lines.length, 1);
      const line = JSON.parse(lines[0]);
      assert.deepEqual([line.event, line.mode, line.paid, line.dryRun], ['auto_payout', mode, 1, false]);
      for (const secret of ['Roofing Sub', 'Supplier', 'amount', 'cents', 'snapshot', 'pm-', 'stk-bank', 'moov-xfer', STAKEHOLDER, STAKEHOLDER_2, MEMBER]) {
        assert.equal(lines[0].includes(secret), false, `the log line holds no ${secret}`);
      }
    });
  }
});

test('the job is off by default; on, it needs exactly one execution mode, the reviewed actor and the listed companies', async () => {
  const client = () => fakeDb({ payouts: [payoutRow(1)] });
  const untouched = (c, moov, report, label) => {
    assert.deepEqual(flags(report), [false, false, false, false, false], label);
    assert.deepEqual([c.counts.claims.length, c.counts.finishes.length, moov.calls.length, rowOf(c, 1).status], [0, 0, 0, 'armed'], label);
  };
  // Off: unset, and every spelling but exactly "true".
  for (const value of [undefined, '', 'TRUE', 'true ', ' true', '1', 'yes', 'false']) {
    await withEnv({ ...PRODUCTION, AWS_AUTO_PAYOUT_ENABLED: value }, async () => {
      assert.equal(autoPayoutEnabled(), false, String(value));
      const c = client();
      const moov = moovStub();
      const { report } = await runJob(c, moov);
      assert.deepEqual([report.ok, report.statusCode, report.error, c.counts.connects], [false, 403, 'auto_payout_disabled', 0], String(value));
      untouched(c, moov, report, String(value));
    });
  }
  // Both modes at once is ambiguous; neither, or production with one of its switches off, is no mode. No connection is made.
  const cases = [
    [{ ...PRODUCTION, AWS_PROVIDER_SANDBOX_EXECUTION_ENABLED: 'true' }, 'ambiguous', 409, 'ambiguous_execution_mode'],
    [{ ...OFF, AWS_AUTO_PAYOUT_ENABLED: 'true' }, null, 403, 'auto_payout_no_execution_mode'],
    [{ ...PRODUCTION, AWS_MOOV_SEND_POST_ENABLED: undefined }, null, 403, 'auto_payout_no_execution_mode'],
    [{ ...PRODUCTION, AWS_MOOV_TRANSFER_POST_ENABLED: undefined }, null, 403, 'auto_payout_no_execution_mode'],
    [{ ...PRODUCTION, AWS_FINANCIAL_PERMISSIONS_ACTIVATED: undefined }, null, 403, 'auto_payout_no_execution_mode'],
    [{ ...PRODUCTION, AWS_PROVIDER_LIVE_READS_ENABLED: undefined }, null, 403, 'auto_payout_no_execution_mode'],
    [{ ...PRODUCTION, AWS_MOOV_ENABLED: undefined }, null, 403, 'auto_payout_no_execution_mode'],
  ];
  for (const [env, mode, statusCode, error] of cases) {
    await withEnv(env, async () => {
      assert.equal(autoPayoutMode(), mode, error);
      const c = client();
      const moov = moovStub();
      const { report } = await runJob(c, moov);
      assert.deepEqual([report.ok, report.statusCode, report.error, c.counts.connects], [false, statusCode, error, 0]);
      untouched(c, moov, report, error);
    });
  }
  await withEnv(PRODUCTION, async () => assert.equal(autoPayoutMode(), 'production'));
  await withEnv(SANDBOX, async () => assert.equal(autoPayoutMode(), 'sandbox'));
  // Sandbox execution with the financial activation on is still the sandbox path, as providers.mjs routes the button.
  await withEnv({ ...SANDBOX, AWS_FINANCIAL_PERMISSIONS_ACTIVATED: 'true' }, async () => assert.equal(autoPayoutMode(), 'sandbox'));

  await withEnv(SANDBOX, async () => {
    // No actor, a malformed one, no companies, a malformed list: refused before a connection.
    for (const [extra, error] of [
      [{ actor_application_user_id: undefined }, 'scheduled_actor_required'],
      [{ actor_application_user_id: 'not-a-uuid' }, 'scheduled_actor_required'],
      [{ tenant_ids: undefined }, 'scheduled_tenants_required'],
      [{ tenant_ids: [] }, 'scheduled_tenants_required'],
      [{ tenant_ids: [TENANT, 'x'] }, 'scheduled_tenants_required'],
    ]) {
      const c = fakeDb({ mode: 'sandbox', payouts: [payoutRow(1)] });
      const moov = moovStub();
      const { report } = await runJob(c, moov, { eventExtra: extra });
      assert.deepEqual([report.ok, report.statusCode, report.error, c.counts.connects], [false, 403, error, 0]);
      untouched(c, moov, report, error);
    }
    // An actor who is not the platform owner (a member of the company included) reads nothing and claims nothing.
    const c = fakeDb({ mode: 'sandbox', payouts: [payoutRow(1)] });
    const moov = moovStub();
    const { report } = await runJob(c, moov, { eventExtra: { actor_application_user_id: MEMBER } });
    assert.deepEqual([report.ok, report.statusCode, report.error], [false, 403, 'scheduled_actor_not_platform_owner']);
    untouched(c, moov, report, 'member as actor');
    assert.equal(c.log.some((l) => l.sql === ARMED_SQL || l.sql === CLAIMED_SQL), false);
  });
});

test('the scheduler-direct shape only; an HTTP request can never look like it', () => {
  assert.equal(isAutoPayoutInvocation(event()), true);
  for (const bad of [
    null, [], 'x', {},
    event({ job: 'auto-payout-dry-run' }), event({ job: 'auto-deposit' }), event({ checksops_scheduler: 'manual' }),
    event({ rawPath: '/scheduled/auto-payout-dry-run' }), event({ rawPath: '/functions/v1/moov-disburse' }),
    event({ version: '2.0' }), event({ routeKey: '$default' }), event({ headers: {} }), event({ httpMethod: 'POST' }),
    event({ body: '{}' }), event({ isBase64Encoded: false }),
    event({ requestContext: { apiId: 'x' } }), event({ requestContext: { requestId: 'x' } }), event({ requestContext: { domainName: 'x' } }),
    event({ requestContext: { accountId: 'x' } }), event({ requestContext: { stage: 'x' } }),
  ]) assert.equal(isAutoPayoutInvocation(bad), false, JSON.stringify(bad));
});

test('companies: only the listed ones are claimed for; an unknown id is counted; nothing armed claims nothing', async () => {
  await withEnv(SANDBOX, async () => {
    // A cleared, armed check of a company the schedule does not list stays armed.
    const client = fakeDb({ mode: 'sandbox', payouts: [payoutRow(1, { tenant_id: OTHER_TENANT })] });
    const moov = moovStub();
    const { report } = await runJob(client, moov, { eventExtra: { tenant_ids: [TENANT, NO_SUCH_TENANT] } });
    assert.deepEqual([report.ok, report.tenantsListed, report.unknownTenants, report.armed, report.claimCalls], [true, 2, 1, 0, 1]);
    assert.deepEqual(client.counts.claims.map((c) => c.tenantIds), [[TENANT]], 'the claim is given the listed companies that exist, nothing else');
    assert.deepEqual(flags(report), [false, false, false, false, false]);
    assert.deepEqual([rowOf(client, 1).status, moov.calls.length, report.checks.length], ['armed', 0, 0]);

    // Only unknown ids: nothing is read or claimed.
    const none = fakeDb({ mode: 'sandbox', payouts: [payoutRow(1)] });
    const { report: empty } = await runJob(none, moovStub(), { eventExtra: { tenant_ids: [NO_SUCH_TENANT] } });
    assert.deepEqual([empty.ok, empty.unknownTenants, empty.claimCalls, none.counts.claims.length, rowOf(none, 1).status], [true, 1, 0, 0, 'armed']);
  });
});

test('what the claim does not return is reported as SQL 196 left it: not cleared, stale, over_allocated; the next cleared check is still paid', async () => {
  await withEnv(SANDBOX, async () => {
    const client = fakeDb({
      mode: 'sandbox',
      payouts: [
        payoutRow(1, { cleared: false }),
        payoutRow(2, { fate: ['stale', 'shares_changed_since_enabled'] }),
        payoutRow(3, { fate: ['over_allocated', 'shares_exceed_check_amount'] }),
        payoutRow(4, { fate: ['stale', 'prior_payout'] }),
        payoutRow(5, { fate: ['stale', 'check_not_payable'] }),
        payoutRow(6),
        payoutRow(7),
      ],
    });
    const moov = moovStub();
    const { report } = await runJob(client, moov);
    assert.deepEqual([report.ok, report.armed, report.waitingForDeposit, report.claimCalls], [true, 7, 1, 5], JSON.stringify(report));
    // Every call asked for one row; four retired a row and returned none, the fifth claimed check 6.
    assert.deepEqual(client.counts.claims.map((c) => c.limit), [1, 1, 1, 1, 1]);
    assert.deepEqual(report.checks.map((c) => [c.check_id, c.phase, c.outcome, c.reason]), [
      [id('c', 2), 'claim', 'stale', 'shares_changed_since_enabled'],
      [id('c', 3), 'claim', 'over_allocated', 'shares_exceed_check_amount'],
      [id('c', 4), 'claim', 'stale', 'prior_payout'],
      [id('c', 5), 'claim', 'stale', 'check_not_payable'],
      [id('c', 6), 'claim', 'paid', 'paid'],
    ]);
    assert.deepEqual([report.notPaid, report.paid, report.claimed], [4, 1, true]);
    // The check whose deposit has not cleared was not touched and not listed; check 7 waits for the next run.
    assert.deepEqual([1, 2, 3, 6, 7].map((n) => rowOf(client, n).status), ['armed', 'stale', 'over_allocated', 'paid', 'armed']);
    assert.equal(moov.posts().length, 2);
    assert.ok(client.committed.transfers.every((t) => t.check_id === id('c', 6)));

    // Nothing but checks whose deposit has not cleared: one claim call, nothing returned, nothing moved.
    const waiting = fakeDb({ mode: 'sandbox', payouts: [payoutRow(1, { cleared: false })] });
    const quiet = moovStub();
    const { report: second } = await runJob(waiting, quiet);
    assert.deepEqual([second.armed, second.waitingForDeposit, second.claimCalls, second.checks.length, quiet.calls.length], [1, 1, 1, 0, 0]);
    assert.deepEqual(flags(second), [false, false, false, false, false]);
  });
});

test('one check claimed per run, and none after six seconds', async () => {
  await withEnv(SANDBOX, async () => {
    const client = fakeDb({ mode: 'sandbox', payouts: [payoutRow(1), payoutRow(2)] });
    const moov = moovStub();
    const { report } = await runJob(client, moov);
    assert.deepEqual([report.claimCalls, report.paid, client.counts.claims.length], [1, 1, 1]);
    assert.deepEqual([rowOf(client, 1).status, rowOf(client, 2).status], ['paid', 'armed']);
    assert.ok(client.committed.transfers.every((t) => t.check_id === id('c', 1)));
    // The next run takes the next one.
    const { report: next } = await runJob(client, moovStub());
    assert.deepEqual([next.paid, rowOf(client, 2).status], [1, 'paid']);

    // The run is past its start cutoff when it comes to claim: nothing is claimed.
    assert.equal(AUTO_PAYOUT_START_CUTOFF_MS, 6000);
    const late = fakeDb({ mode: 'sandbox', payouts: [payoutRow(1)] });
    const quiet = moovStub();
    let calls = 0;
    const now = () => { calls += 1; return Date.now() + (calls > 1 ? AUTO_PAYOUT_START_CUTOFF_MS + 1 : 0); };
    const { report: cut } = await runJob(late, quiet, { depsExtra: { now } });
    assert.deepEqual([cut.ok, cut.stopped, cut.claimCalls, late.counts.claims.length, rowOf(late, 1).status, quiet.calls.length], [true, 'start_cutoff', 0, 0, 'armed', 0]);
    assert.deepEqual(flags(cut), [false, false, false, false, false]);

    // The payment's time budget is the run's: 17 seconds into the run there is no room left for a transfer, so the legs
    // stay planned and unsent, the row stays claimed, and a later run continues the same payment.
    const slow = fakeDb({ mode: 'sandbox', payouts: [payoutRow(1)] });
    const held = moovStub();
    const { report: short } = await runJob(slow, held, { depsExtra: { now: () => Date.now() + (slow.counts.claims.length ? 17000 : 0) } });
    assert.deepEqual([held.posts().length, slow.committed.transfers.map((t) => t.status), rowOf(slow, 1).status, slow.counts.finishes.length], [0, ['ready', 'ready'], 'claimed', 0]);
    assert.deepEqual([short.checks[0].outcome, short.checks[0].reason, short.leftClaimed], ['claimed', 'send_incomplete', 1]);
    assert.deepEqual(flags(short), [false, true, true, false, false]);
    rowOf(slow, 1).claimed_at = Date.now() - (AUTO_PAYOUT_SETTLE_MIN_AGE_SECONDS + 5) * 1000;
    const resumed = moovStub();
    const { report: done } = await runJob(slow, resumed);
    assert.deepEqual([resumed.posts().length, slow.committed.transfers.length, rowOf(slow, 1).status, done.checks[0].phase, done.checks[0].outcome], [2, 2, 'paid', 'settle', 'paid']);
  });
});

test('a short wallet: the wallet pays what it has and the company bank the rest, leg by leg', async () => {
  await withEnv(PRODUCTION, async () => {
    const client = fakeDb({ payouts: [payoutRow(1)] });
    const moov = moovStub({ available: 3000 });
    const { report } = await runJob(client, moov);
    assert.deepEqual([report.paid, report.checks[0].legs, report.checks[0].recipients], [1, 3, 2], JSON.stringify(report));
    assert.deepEqual(moov.posts().map((p) => [p.body.source.paymentMethodID, p.body.destination.paymentMethodID, p.body.amount.value]), [
      ['pm-wallet', 'pm-stk-std', 2500],
      ['pm-wallet', 'pm-stk2-std', 500],
      ['pm-debit', 'pm-stk2-std', 3500],
    ]);
    assert.deepEqual(client.committed.transfers.map((t) => t.leg_role), ['send_wallet', 'send_wallet', 'send_bank']);
    // The wallet does not cover the payout: Standard (owner 2026-12-17, "Same Day if funded").
    assert.deepEqual([...new Set(client.committed.transfers.map((t) => t.speed))], [AUTO_PAYOUT_SPEEDS.short]);
    assert.equal(rowOf(client, 1).status, 'paid');
  });
});

test('a funded payout whose recipients all take same-day credits goes Same Day (owner 2026-12-17: "Same Day if funded")', async () => {
  const extra = { paymentMethodType: 'ach-credit-same-day', paymentMethodID: 'pm-stk2-sd', bankAccount: { bankAccountID: 'stk2-bank' } };
  METHODS['stk2-acct'].push(extra);
  try {
    await withEnv(PRODUCTION, async () => {
      const client = fakeDb({ payouts: [payoutRow(1)] });
      const moov = moovStub({ available: 6500 });
      const { report } = await runJob(client, moov);
      assert.equal(report.paid, 1, JSON.stringify(report));
      assert.deepEqual(moov.posts().map((p) => [p.body.source.paymentMethodID, p.body.destination.paymentMethodID, p.body.amount.value]), [
        ['pm-wallet', 'pm-stk-sd', 2500],
        ['pm-wallet', 'pm-stk2-sd', 4000],
      ]);
      assert.deepEqual(client.committed.transfers.map((t) => [t.leg_role, t.speed]), [['send_wallet', 'same_day'], ['send_wallet', 'same_day']]);
    });
  } finally {
    METHODS['stk2-acct'].splice(METHODS['stk2-acct'].indexOf(extra), 1);
  }
});

test('partial and failed are recorded from the legs, with a reason code and no provider text', async () => {
  await withEnv(PRODUCTION, async () => {
    // The second transfer is refused: the first stakeholder was paid, the second was not.
    const partial = fakeDb({ payouts: [payoutRow(1)] });
    const refused = { status: 422, body: { error: 'Account 4111-2222 is closed for Jane Roe' } };
    const { report, lines } = await runJob(partial, moovStub({ posts: [undefined, refused] }));
    assert.deepEqual(partial.counts.finishes, [{ checkId: CHECK, status: 'partial', error: 'send_partial', user: OWNER }]);
    assert.deepEqual([rowOf(partial, 1).status, rowOf(partial, 1).last_error], ['partial', 'send_partial']);
    assert.deepEqual([report.partial, report.checks[0].outcome, report.checks[0].reason], [1, 'partial', 'send_partial']);
    assert.deepEqual(flags(report), [false, true, true, true, true]);
    assert.equal(/Jane Roe|4111|closed/.test(lines[0]), false);

    // The first transfer is refused: nothing was sent, and the rest is canceled unsent.
    const failed = fakeDb({ payouts: [payoutRow(1)] });
    const moov = moovStub({ posts: [refused] });
    const { report: second, lines: secondLines } = await runJob(failed, moov);
    assert.deepEqual(failed.counts.finishes, [{ checkId: CHECK, status: 'failed', error: 'send_failed', user: OWNER }]);
    assert.deepEqual(failed.committed.transfers.map((t) => t.status), ['failed', 'canceled']);
    assert.equal(moov.posts().length, 1);
    assert.deepEqual([second.failed, second.checks[0].outcome, second.checks[0].reason], [1, 'failed', 'send_failed']);
    assert.deepEqual(flags(second), [false, true, true, true, false], 'a transfer was posted, no money moved');
    assert.equal(/Jane Roe|4111|closed/.test(secondLines[0]), false);
  });
});

test('refused before any leg: nothing is sent and the row is finished failed with the send\'s own code', async () => {
  await withEnv(PRODUCTION, async () => {
    const cases = [
      // The member who turned it on no longer belongs to the company.
      [{ members: { [OTHER_MEMBER]: [TENANT] } }, 'authorizer_not_member'],
      // A stakeholder is not verified.
      [{ stakeholders: STAKEHOLDERS('production').map((s) => ({ ...s, verification_status: 'pending' })) }, 'recipient_not_verified'],
      // The step-up row the turn-on named is not that member's payout.auto_arm code.
      [{ stepUps: [{ id: STEPUP, user_id: MEMBER, tenant_id: TENANT, action_key: 'wallet.fund' }] }, 'auto_payout_stepup_missing'],
      [{ stepUps: [{ id: STEPUP, user_id: OTHER_MEMBER, tenant_id: TENANT, action_key: 'payout.auto_arm' }] }, 'auto_payout_stepup_missing'],
      [{ stepUps: [] }, 'auto_payout_stepup_missing'],
    ];
    for (const [options, reason] of cases) {
      const client = fakeDb({ payouts: [payoutRow(1)], ...options });
      const moov = moovStub();
      const { report } = await runJob(client, moov);
      assert.deepEqual(client.counts.finishes, [{ checkId: CHECK, status: 'failed', error: reason, user: OWNER }], reason);
      assert.deepEqual([moov.posts().length, client.committed.transfers.length, rowOf(client, 1).status, rowOf(client, 1).last_error], [0, 0, 'failed', reason], reason);
      assert.deepEqual([report.transferPosted, report.moneyMoved, report.failed, report.checks[0].reason], [false, false, 1, reason], reason);
    }
    // A snapshot the send cannot pay exactly (a stakeholder with neither account): refused, nothing sent.
    const odd = fakeDb({ payouts: [payoutRow(1, { snapshot: snapshotOf([{ check_stakeholder_id: id('a', 1), stakeholder_account_id: null, partner_tenant_id: null, cents: 2500 }]) })] });
    const moov = moovStub();
    await runJob(odd, moov);
    assert.deepEqual([odd.counts.finishes[0].status, odd.counts.finishes[0].error, moov.calls.length], ['failed', 'auto_payout_snapshot_invalid', 0]);
  });
});

test('an unclear provider answer: the row stays claimed, nothing is retried, and later runs neither resend nor block other checks', async () => {
  await withEnv(PRODUCTION, async () => {
    const client = fakeDb({ payouts: [payoutRow(1), payoutRow(2)] });
    const timeout = Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
    const moov = moovStub({ posts: [{ throw: timeout }] });
    const { report } = await runJob(client, moov);
    assert.deepEqual(client.committed.transfers.map((t) => t.status), ['unknown', 'canceled']);
    assert.deepEqual([client.counts.finishes.length, rowOf(client, 1).status], [0, 'claimed'], 'not recorded as paid, partial or failed');
    assert.deepEqual([report.leftClaimed, report.checks[0].outcome, report.checks[0].reason], [1, 'claimed', 'provider_outcome_unknown']);
    assert.deepEqual(flags(report), [false, true, true, true, true], 'the provider may have moved money');

    // Later (the row is older than a run can live): the unclear payment is not sent again, and the next check is paid.
    rowOf(client, 1).claimed_at = Date.now() - (AUTO_PAYOUT_SETTLE_MIN_AGE_SECONDS + 5) * 1000;
    const later = moovStub();
    const { report: second } = await runJob(client, later);
    assert.deepEqual(second.checks.map((c) => [c.check_id, c.phase, c.outcome, c.reason]), [
      [id('c', 1), 'settle', 'claimed', 'provider_outcome_unknown'],
      [id('c', 2), 'claim', 'paid', 'paid'],
    ]);
    assert.ok(later.posts().every((p) => p.body.amount.value > 0) && later.posts().length === 2);
    assert.ok(client.committed.transfers.filter((t) => t.check_id === id('c', 1)).every((t) => ['unknown', 'canceled'].includes(t.status)));
    assert.equal(rowOf(client, 1).status, 'claimed');

    // Once the leg's outcome is known (a status update from the provider), the next run records it without any provider call.
    client.committed.transfers.find((t) => t.status === 'unknown').status = 'completed';
    const quiet = moovStub();
    const { report: third } = await runJob(client, quiet);
    assert.deepEqual([checkOf(third, 1).outcome, checkOf(third, 1).reason, rowOf(client, 1).status, quiet.calls.length], ['partial', 'send_partial', 'partial', 0]);
  });
});

test('the same send key never pays twice: a finished row is refused, a claimed one is continued or only read', async () => {
  await withEnv(PRODUCTION, async () => {
    const client = fakeDb({ payouts: [payoutRow(1)] });
    const first = moovStub();
    await runJob(client, first);
    assert.deepEqual([rowOf(client, 1).status, first.posts().length], ['paid', 2]);
    const automation = { kind: AUTO_PAYOUT_AUTOMATION_KIND, tenantId: TENANT, checkId: CHECK, sendKey: rowOf(client, 1).send_key };
    const direct = async (moov) => {
      await client.query('BEGIN');
      await client.query('SELECT set_config($1, $2, true)', ['request.app_user_id', MEMBER]);
      const result = await handleAutoPayoutMoovSend({
        client, mapping: { application_user_id: MEMBER, email: '' }, environment: 'production', automation,
        deps: { fetchImpl: moov.impl, loadProviderSecrets: async () => ({ MOOV_PUBLIC_KEY: 'pk', MOOV_SECRET_KEY: 'sk', MOOV_ACCOUNT_ID: 'platform-acct' }) },
      });
      await client.query('ROLLBACK');
      return result;
    };
    // The row is paid: the job-only entry is refused outright.
    const again = moovStub();
    const refused = await direct(again);
    assert.deepEqual([refused.ok, refused.statusCode, refused.error, again.calls.length, client.committed.transfers.length], [false, 403, 'auto_payout_not_claimed', 0, 2]);

    // A crash after the payment and before the finish: the row is still 'claimed' and its legs are done. The same key
    // posts nothing, and the next run records it from the legs.
    rowOf(client, 1).status = 'claimed';
    const replay = moovStub();
    const duplicate = await direct(replay);
    assert.deepEqual([duplicate.ok, duplicate.duplicate, replay.posts().length, client.committed.transfers.length], [true, true, 0, 2]);
    rowOf(client, 1).claimed_at = Date.now() - (AUTO_PAYOUT_SETTLE_MIN_AGE_SECONDS + 5) * 1000;
    const settle = moovStub();
    const { report } = await runJob(client, settle);
    assert.deepEqual([report.checks[0].phase, report.checks[0].outcome, rowOf(client, 1).status, settle.calls.length, report.claimed], ['settle', 'paid', 'paid', 0, false]);
    assert.deepEqual(client.counts.finishes.map((f) => f.status), ['paid', 'paid']);
    assert.deepEqual(flags(report), [false, false, false, false, false]);
  });
});

test('settle: a payment planned at Next Day or Same Day is continued at that speed, whatever the wallet holds now', async () => {
  for (const speed of ['next_day', 'same_day']) {
    await withEnv(PRODUCTION, async () => {
      const row = claimedRow(1, AUTO_PAYOUT_SETTLE_MIN_AGE_SECONDS + 5);
      const hash = requestHash(parseSendRequest({ ...autoPayoutSendBody(row), speed }));
      const client = fakeDb({
        payouts: [row],
        transfers: [leg(row, 0, 0, 'submitted', 2500, { request_hash: hash, speed }), leg(row, 1, 1, 'ready', 4000, { request_hash: hash, speed })],
      });
      for (const t of client.committed.transfers) t.provider_metadata.request_hash = hash;
      const moov = moovStub({ available: 0 });
      await runJob(client, moov);
      assert.deepEqual(moov.posts().map((p) => [p.body.destination.paymentMethodID, p.body.amount.value]), [['pm-stk2-std', 4000]], speed);
      assert.deepEqual([rowOf(client, 1).status, client.committed.transfers.map((t) => t.speed)], ['paid', [speed, speed]], speed);
    });
  }
});

test('settle: a payment that ran out of time is continued with the same key; one that never planned is retried, then failed', async () => {
  await withEnv(PRODUCTION, async () => {
    // Two legs planned, the first accepted, the second still waiting.
    const row = claimedRow(1, AUTO_PAYOUT_SETTLE_MIN_AGE_SECONDS + 5);
    const hash = hashOf(row);
    const client = fakeDb({
      payouts: [row, payoutRow(2)],
      transfers: [leg(row, 0, 0, 'submitted', 2500, { request_hash: hash }), leg(row, 1, 1, 'ready', 4000, { request_hash: hash })],
    });
    for (const t of client.committed.transfers) t.provider_metadata.request_hash = hash;
    const moov = moovStub();
    const { report } = await runJob(client, moov);
    assert.deepEqual(moov.posts().map((p) => [p.body.destination.paymentMethodID, p.body.amount.value]), [['pm-stk2-std', 4000]], 'only the leg that had not gone out');
    assert.deepEqual([rowOf(client, 1).status, client.committed.transfers.length], ['paid', 2]);
    assert.deepEqual(report.checks.map((c) => [c.check_id, c.phase, c.outcome]), [[id('c', 1), 'settle', 'paid']]);
    // That payment reached the provider, so this run claims nothing new.
    assert.deepEqual([report.stopped, report.claimCalls, report.claimed, rowOf(client, 2).status], ['provider_send_cap', 0, false, 'armed']);

    // A row another run may still be working on (younger than a run can live) is left alone.
    const young = fakeDb({ payouts: [claimedRow(1, 5)] });
    const quiet = moovStub();
    const { report: skipped } = await runJob(young, quiet);
    assert.deepEqual([skipped.checks.length, quiet.calls.length, rowOf(young, 1).status, young.counts.finishes.length], [0, 0, 'claimed', 0]);

    // Claimed, no leg, still inside the planning window: the payment is started with the same key.
    const unsent = fakeDb({ payouts: [claimedRow(1, AUTO_PAYOUT_SETTLE_MIN_AGE_SECONDS + 5)] });
    const retry = moovStub();
    const { report: retried } = await runJob(unsent, retry);
    assert.deepEqual([retry.posts().length, rowOf(unsent, 1).status, retried.checks[0].phase, retried.checks[0].outcome], [2, 'paid', 'settle', 'paid']);
    assert.ok(unsent.committed.transfers.every((t) => t.idempotency_key.startsWith(`send:${id('5', 1)}:`)));

    // Past the planning window and not yet final: nothing is sent and nothing recorded.
    const between = fakeDb({ payouts: [claimedRow(1, AUTO_PAYOUT_PLAN_WINDOW_SECONDS + 30)] });
    const none = moovStub();
    const { report: waited } = await runJob(between, none);
    assert.deepEqual([none.calls.length, rowOf(between, 1).status, waited.checks[0].outcome, waited.checks[0].reason, between.counts.finishes.length], [0, 'claimed', 'claimed', 'not_sent_yet', 0]);
    // The send itself plans nothing for a claim that old, whoever calls it.
    await between.query('BEGIN');
    await between.query('SELECT set_config($1, $2, true)', ['request.app_user_id', MEMBER]);
    const late = await handleAutoPayoutMoovSend({
      client: between, mapping: { application_user_id: MEMBER, email: '' }, environment: 'production',
      automation: { kind: AUTO_PAYOUT_AUTOMATION_KIND, tenantId: TENANT, checkId: CHECK, sendKey: id('5', 1) },
      deps: { fetchImpl: none.impl, loadProviderSecrets: async () => ({ MOOV_PUBLIC_KEY: 'pk', MOOV_SECRET_KEY: 'sk', MOOV_ACCOUNT_ID: 'platform-acct' }) },
    });
    await between.query('ROLLBACK');
    assert.deepEqual([late.ok, late.statusCode, late.error, none.posts().length, between.committed.transfers.length], [false, 409, 'auto_payout_claim_expired', 0, 0]);

    // Fifteen minutes with no leg: nothing was ever sent, and the row is recorded failed.
    assert.ok(AUTO_PAYOUT_UNSENT_FINAL_AGE_SECONDS * 1000 >= READY_LEG_MAX_AGE_MS && AUTO_PAYOUT_UNSENT_FINAL_AGE_SECONDS > AUTO_PAYOUT_PLAN_WINDOW_SECONDS);
    const old = fakeDb({ payouts: [claimedRow(1, AUTO_PAYOUT_UNSENT_FINAL_AGE_SECONDS + 30)] });
    const silent = moovStub();
    const { report: final } = await runJob(old, silent);
    assert.deepEqual(old.counts.finishes, [{ checkId: CHECK, status: 'failed', error: 'claim_expired_unsent', user: OWNER }]);
    assert.deepEqual([silent.calls.length, rowOf(old, 1).status, final.failed], [0, 'failed', 1]);
  });
});

test('a fresh claim that could not start for a reason that may pass is left claimed, not failed; a database error is reported honestly', async () => {
  await withEnv(PRODUCTION, async () => {
    // The provider cannot be reached while the send is planning: no leg exists, the row stays claimed for the next run.
    const client = fakeDb({ payouts: [payoutRow(1)] });
    const down = { calls: [], impl: async () => { throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } }); }, posts: () => [] };
    const { report } = await runJob(client, down);
    assert.deepEqual([client.counts.finishes.length, rowOf(client, 1).status, client.committed.transfers.length], [0, 'claimed', 0]);
    assert.deepEqual([report.ok, report.claimed, report.transferPosted, report.moneyMoved, report.leftClaimed], [true, true, false, false, 1]);

    // The finish cannot be recorded: the payment went out, the report says so, and the row is left for the next run.
    const broken = fakeDb({ payouts: [payoutRow(1)], failOn: (sql) => sql === FINISH_SQL });
    const moov = moovStub();
    const { report: second } = await runJob(broken, moov);
    assert.deepEqual([moov.posts().length, rowOf(broken, 1).status, second.checks[0].outcome, second.checks[0].reason], [2, 'claimed', 'claimed', 'finish_not_recorded']);
    assert.deepEqual(flags(second), [false, true, true, true, true]);

    // The claim itself fails: nothing is claimed and nothing is sent.
    const noClaim = fakeDb({ payouts: [payoutRow(1)], failOn: (sql) => sql === CLAIM_SQL });
    const quiet = moovStub();
    const { report: third } = await runJob(noClaim, quiet);
    assert.deepEqual([third.ok, third.statusCode, third.error, third.stopped, rowOf(noClaim, 1).status, quiet.calls.length], [false, 503, 'auto_payout_failed', 'error', 'armed', 0]);
    assert.deepEqual(flags(third), [false, false, false, false, false]);
  });
});

test('the job-only authority: what stands in for the step-up, and everything that does not', async () => {
  assert.equal(AUTO_PAYOUT_ARM_TOTP_ACTION, CHECK_AUTO_PAYOUT_TOTP_ACTION);
  assert.deepEqual({ ...AUTO_PAYOUT_SPEEDS }, { funded: 'same_day', fundedFallback: 'next_day', short: 'standard' });
  assert.equal(autoPayoutSpeed(6500, 6500), 'same_day');
  assert.equal(autoPayoutSpeed(6501, 6500), 'standard');
  assert.equal(autoPayoutSpeed(6500, 0), 'standard');
  assert.equal(autoPayoutSpeed(0, 6500), 'standard');
  const good = { kind: AUTO_PAYOUT_AUTOMATION_KIND, tenantId: TENANT, checkId: CHECK, sendKey: id('5', 1) };
  assert.equal(isAutoPayoutAutomation(good), true);
  for (const bad of [null, undefined, true, 'auto_payout', [], {}, { ...good, kind: 'auto_deposit' }, { ...good, kind: undefined },
    { ...good, checkId: 'x' }, { ...good, sendKey: null }, { ...good, tenantId: '' }, [good]]) {
    assert.equal(isAutoPayoutAutomation(bad), false, JSON.stringify(bad));
  }
  const authority = async (rowExtra, automation = good, { userId = MEMBER, tenantId = TENANT, options = {} } = {}) => {
    const client = fakeDb({ payouts: [claimedRow(1, 1, rowExtra)], ...options });
    await client.query('SELECT set_config($1, $2, true)', ['request.app_user_id', userId]);
    return loadAutoPayoutAuthority(client, { automation, userId, tenantId });
  };
  const ok = await authority({});
  assert.deepEqual([ok.ok, ok.row.status, ok.body.idempotency_key, ok.body.speed, ok.body.check_id], [true, 'claimed', id('5', 1), 'standard', CHECK]);
  assert.deepEqual(ok.body.recipients, [
    { kind: 'stakeholder', stakeholder_account_id: STAKEHOLDER, amount_cents: 2500 },
    { kind: 'stakeholder', stakeholder_account_id: STAKEHOLDER_2, amount_cents: 4000 },
  ]);
  for (const [label, got, error] of [
    ['unknown automation', await authority({}, { ...good, kind: 'other' }), 'automation_unsupported'],
    ['automation true', await authority({}, true), 'automation_unsupported'],
    ['armed, not claimed', await authority({ status: 'armed' }), 'auto_payout_not_claimed'],
    ['already paid', await authority({ status: 'paid' }), 'auto_payout_not_claimed'],
    ['failed', await authority({ status: 'failed' }), 'auto_payout_not_claimed'],
    ['another send key', await authority({}, { ...good, sendKey: id('5', 9) }), 'auto_payout_not_claimed'],
    ['another check', await authority({}, { ...good, checkId: id('c', 9) }), 'auto_payout_not_claimed'],
    ['another company named', await authority({}, { ...good, tenantId: OTHER_TENANT }), 'auto_payout_not_claimed'],
    ['another company resolved', await authority({}, good, { tenantId: OTHER_TENANT }), 'auto_payout_not_claimed'],
    ['another user than the one who turned it on', await authority({}, good, { userId: OTHER_MEMBER }), 'auto_payout_authorizer_mismatch'],
    ['no step-up row', await authority({}, good, { options: { stepUps: [] } }), 'auto_payout_stepup_missing'],
    ['a button code', await authority({}, good, { options: { stepUps: [{ id: STEPUP, user_id: MEMBER, tenant_id: TENANT, action_key: 'wallet.fund' }] } }), 'auto_payout_stepup_missing'],
    ['shares above the check', await authority({ snapshot: snapshotOf(undefined, 6499) }), 'auto_payout_snapshot_invalid'],
  ]) assert.deepEqual([got.ok, got.error], [false, error], label);

  // The request is the snapshot and nothing else.
  const row = { check_id: CHECK, send_key: id('5', 1) };
  const partner = {
    check_amount_cents: '1000',
    total_cents: 300,
    stakeholders: [
      { check_stakeholder_id: id('a', 1), stakeholder_account_id: STAKEHOLDER, partner_tenant_id: PARTNER, cents: 100 },
      { check_stakeholder_id: id('a', 2), stakeholder_account_id: STAKEHOLDER_2, partner_tenant_id: null, cents: '200' },
    ],
  };
  assert.deepEqual(autoPayoutSendBody({ ...row, snapshot: partner }).recipients, [
    { kind: 'partner', partner_tenant_id: PARTNER, amount_cents: 100 },
    { kind: 'stakeholder', stakeholder_account_id: STAKEHOLDER_2, amount_cents: 200 },
  ]);
  for (const [label, snapshot] of [
    ['no snapshot', null],
    ['no stakeholders', { check_amount_cents: 100, total_cents: 0, stakeholders: [] }],
    ['a fraction of a cent', snapshotOf([{ stakeholder_account_id: STAKEHOLDER, partner_tenant_id: null, cents: 10.5 }])],
    ['a negative share', snapshotOf([{ stakeholder_account_id: STAKEHOLDER, partner_tenant_id: null, cents: -1 }])],
    ['a total that is not the sum', { ...snapshotOf(), total_cents: 6501 }],
    ['no check amount', { ...snapshotOf(), check_amount_cents: null }],
    ['more than the check', snapshotOf(undefined, 6499)],
  ]) assert.equal(autoPayoutSendBody({ ...row, snapshot }), null, label);

  // The entry refuses anything but a well-formed automation, a client, a user and a known environment.
  for (const args of [
    {}, { client: {}, mapping: { application_user_id: MEMBER }, environment: 'production', automation: null },
    { client: {}, mapping: { application_user_id: MEMBER }, environment: 'production', automation: { ...good, kind: 'x' } },
    { client: {}, mapping: {}, environment: 'production', automation: good },
    { client: {}, mapping: { application_user_id: MEMBER }, environment: 'staging', automation: good },
    { client: null, mapping: { application_user_id: MEMBER }, environment: 'sandbox', automation: good },
  ]) {
    const refused = await handleAutoPayoutMoovSend(args);
    assert.deepEqual([refused.ok, refused.statusCode, refused.error], [false, 403, 'automation_unsupported']);
  }
});

test('no HTTP request can switch the job-only authority on: not the body, not deps; the button still needs its own step-up', async () => {
  await withEnv(PRODUCTION, async () => {
    const row = claimedRow(1, 1);
    const automation = { kind: AUTO_PAYOUT_AUTOMATION_KIND, tenantId: TENANT, checkId: CHECK, sendKey: row.send_key };
    const http = (body) => ({
      rawPath: '/functions/v1/moov-disburse',
      headers: { authorization: 'Bearer test-id-token' },
      body: JSON.stringify(body),
      requestContext: {
        stage: 'production',
        http: { method: 'POST', path: '/functions/v1/moov-disburse' },
        authorizer: { jwt: { claims: { sub: SUB, email: 'tester@example.com', token_use: 'id', origin_jti: 'b2c3d4e5-aaaa-4bbb-8ccc-000011112222', auth_time: '1791000000' } } },
      },
    });
    const body = {
      tenant_id: TENANT, check_id: CHECK, idempotency_key: row.send_key, speed: 'standard',
      recipients: [{ kind: 'stakeholder', stakeholder_account_id: STAKEHOLDER, amount_cents: 2500 }],
    };
    for (const [label, requestBody, extraDeps] of [
      ['automation in the body', { ...body, automation }, {}],
      ['automation and job in the body', { ...body, automation, job: { automation, scope: {} }, kind: AUTO_PAYOUT_AUTOMATION_KIND }, {}],
      ['automation in deps', body, { automation, job: { automation } }],
    ]) {
      const client = fakeDb({ payouts: [row] });
      const moov = moovStub();
      const result = await handleProviderRequest(http(requestBody), '/functions/v1/moov-disburse', 'POST', {
        loadDatabaseCredentials: async () => ({ host: 'localhost', username: 'checksops', password: 'x', database: 'checksops' }),
        createClient: () => client,
        loadProviderSecrets: async () => ({ MOOV_PUBLIC_KEY: 'pk', MOOV_SECRET_KEY: 'sk', MOOV_ACCOUNT_ID: 'platform-acct' }),
        fetchImpl: moov.impl,
        ...extraDeps,
      });
      // The claimed row and its payout.auto_arm code exist, and still the request is asked for its own fresh step-up.
      assert.deepEqual([result.ok, result.statusCode, result.error, result.actionKey], [false, 401, 'totp_required', 'wallet.fund'], label);
      assert.deepEqual([moov.posts().length, client.committed.transfers.length], [0, 0], label);
      assert.equal(client.log.some((l) => l.sql === AUTO_PAYOUT_AUTHORITY_SQL), false, `${label}: the job's authority is never even read`);
    }
  });
  // In the source: the request path passes no fourth argument, and nothing but the job entry builds one.
  const send = read('providers/production/moov-send.mjs');
  assert.match(send, /export const handleProductionMoovSend = \(event, deps = \{\}\) => handleMoovSend\(event, deps, 'production'\);/);
  assert.match(send, /export const handleSandboxMoovSend = \(event, deps = \{\}\) => handleMoovSend\(event, deps, 'sandbox'\);/);
  assert.equal(send.match(/handleMoovSend\(/g).length, 4, 'two request wrappers, the job entry and the definition');
  assert.equal(/body\??\.automation|deps\??\.automation|claims\??\.automation|event\??\.automation|deps\??\.job|body\??\.job/.test(send), false);
  assert.match(send, /automation: job \? job\.automation : null/);
  const providers = read('providers.mjs');
  assert.equal(/handleAutoPayoutMoovSend|automation/.test(providers), false, 'providers.mjs never reaches the job entry');
  for (const file of fs.readdirSync(API, { recursive: true }).filter((f) => String(f).endsWith('.mjs'))) {
    const text = read(String(file));
    if (/handleAutoPayoutMoovSend/.test(text)) {
      assert.ok(['auto-payout.mjs', path.join('providers', 'production', 'moov-send.mjs')].includes(String(file)), `${file} must not reach the job entry`);
    }
  }
});

test('where a payment stands is read from its legs alone', () => {
  const row = claimedRow(1, 1);
  const state = (legs) => payoutStateOf(legs).state;
  assert.deepEqual(payoutStateOf([]), { state: 'unsent', legs: 0, recipients: 0, accepted: false, unclear: false });
  assert.equal(state(null), 'unsent');
  assert.equal(state([leg(row, 0, 0, 'completed', 2500), leg(row, 1, 1, 'pending', 4000)]), 'paid');
  assert.equal(state([leg(row, 0, 0, 'submitted', 2500), leg(row, 1, 1, 'failed', 4000)]), 'partial');
  assert.equal(state([leg(row, 0, 0, 'processing', 2500), leg(row, 1, 1, 'canceled', 4000)]), 'partial');
  assert.equal(state([leg(row, 0, 0, 'failed', 2500), leg(row, 1, 1, 'canceled', 4000)]), 'failed');
  assert.equal(state([leg(row, 0, 0, 'unknown', 2500), leg(row, 1, 1, 'canceled', 4000)]), 'unknown');
  assert.equal(state([leg(row, 0, 0, 'submitting', 2500)]), 'unknown');
  assert.equal(state([leg(row, 0, 0, 'submitted', 2500), leg(row, 1, 1, 'ready', 4000)]), 'incomplete');
  assert.equal(state([leg(row, 0, 0, 'unknown', 2500), leg(row, 1, 1, 'ready', 4000)]), 'incomplete');
  assert.deepEqual(payoutStateOf([leg(row, 0, 0, 'submitted', 2500), leg(row, 1, 0, 'submitted', 100), leg(row, 2, 1, 'submitted', 4000)]),
    { state: 'paid', legs: 3, recipients: 2, accepted: true, unclear: false });
  assert.equal(reasonCodeOf('Set up your payment account first.'), 'set_up_your_payment_account_first');
  assert.equal(reasonCodeOf(''), 'not_sent');
  assert.equal(reasonCodeOf('send_partial'), 'send_partial');
});

test('routing: index.mjs sends only a scheduler-direct auto-payout event to the job; the module adds no schedule and no SQL', async () => {
  const index = read('index.mjs');
  const block = index.slice(index.indexOf("if (path === '/scheduled/auto-payout') {"), index.indexOf('// Daily endorsement reminders'));
  assert.match(block, /const \{ handleAutoPayoutJob, isAutoPayoutInvocation \} = await import\('\.\/auto-payout\.mjs'\);/);
  assert.match(block, /if \(isAutoPayoutInvocation\(event\)\) \{\s+const report = await handleAutoPayoutJob\(event\);/);
  assert.equal(index.match(/auto-payout\.mjs/g).length, 2, 'the route comment and the one import');
  assert.match(index, /export const handler = async \(event\) => \{/);
  // Not one of the shared-secret scheduled jobs, and not a scheduler-direct job of scheduled.mjs.
  assert.deepEqual([...SCHEDULER_DIRECT_JOBS], ['checkalt-poll-deposits']);
  const { handler } = await import('../functions/api/index.mjs');
  await withEnv({ ...OFF, CHECKSOPS_ENV: 'test' }, async () => {
    // The scheduler-direct event reaches the job, which is off.
    const off = await handler(event());
    assert.equal(off.statusCode, 403);
    assert.deepEqual([JSON.parse(off.body).error, JSON.parse(off.body).job], ['auto_payout_disabled', AUTO_PAYOUT_JOB]);
    // An HTTP request to the same path never reaches it.
    const http = await handler({
      version: '2.0', rawPath: '/scheduled/auto-payout', headers: {}, body: JSON.stringify(event()),
      requestContext: { http: { method: 'POST', path: '/scheduled/auto-payout' }, stage: '$default', requestId: 'r' },
    });
    assert.notEqual(JSON.parse(http.body || '{}').job, AUTO_PAYOUT_JOB);
    assert.equal(/auto_payout/.test(String(http.body)), false);
  });
  const job = read('auto-payout.mjs');
  // The rules of who is paid live in SQL 196: the job calls its claim and finish and names none of the rules.
  assert.match(CLAIM_SQL, /FROM public\.aws_auto_payouts_claim\(now\(\), \$1::int, \$2::uuid\[\]\)/);
  assert.equal(FINISH_SQL, 'SELECT public.aws_auto_payout_finish($1::uuid, $2, $3) AS status');
  assert.equal(/check_stage|checkalt_deposits|fee_percent|fee_amount|check_stakeholders|aws_check_auto_payout_shares/.test(job), false);
  assert.equal(/INSERT INTO|UPDATE public|DELETE FROM/.test(job), false, 'the job writes only through SQL 196\'s functions and the send');
  assert.equal(/moovFetch|moov-client/.test(job), false, 'no provider client of its own');
  assert.match(job, /process\.env\.AWS_AUTO_PAYOUT_ENABLED === 'true'/);
});
