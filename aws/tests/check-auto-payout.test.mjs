/**
 * Automatic payout for one check: the API route check-auto-payout and the payout.auto_arm two-factor
 * step-up, on top of SQL 196 (applied by its own guarded steps; this file never runs it). A member of
 * the check's company turns it on with their own fresh step-up of THIS login, which the route looks
 * up and names to SQL 196's setter; turning off needs none. The SQL functions are the authority; the
 * route checks the request's shape, finds the step-up row and maps the functions' errors.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  CHECK_AUTO_PAYOUT_FUNCTION,
  CHECK_AUTO_PAYOUT_READ_SQL,
  CHECK_AUTO_PAYOUT_SET_SQL,
  CHECK_AUTO_PAYOUT_STEPUP_MAX_AGE_SECONDS,
  CHECK_AUTO_PAYOUT_STEPUP_SQL,
  CHECK_AUTO_PAYOUT_TOTP_ACTION,
  loadSessionAutoArmStepUp,
  mapCheckAutoPayoutSqlError,
  runCheckAutoPayout,
} from '../functions/api/check-auto-payout.mjs';
import {
  CHECK_AUTO_PAYOUT_TOTP_ACTION as STEPUP_ENDPOINT_ACTION,
  insertAppStepUpLog,
  resolveFinancialStepUpBinding,
} from '../functions/api/auth-financial-totp.mjs';
import { CLASS_A_FUNCTIONS } from '../functions/api/app-services.mjs';
import {
  FINANCIAL_STEPUP_MAX_AGE_SECONDS,
  WALLET_FUND_TOTP_ACTION,
  loginSessionBinding,
} from '../functions/api/providers/production/moov-fund-authz.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const TENANT = '33333333-3333-4333-8333-333333333333';
const OTHER_TENANT = '55555555-5555-4555-8555-555555555555';
const CHECK = '99999999-9999-4999-8999-999999999999';
const USER = '44444444-4444-4444-8444-444444444444';
const TEAMMATE = '77777777-7777-4777-8777-777777777777';
const SUB = 'c4386408-60e1-70e2-abb6-e6194e8e635f';
const ORIGIN_JTI = 'b2c3d4e5-aaaa-4bbb-8ccc-000011112222';
const LOGIN = `${SUB}:jti:${ORIGIN_JTI}`;
const CLAIMS = { sub: SUB, origin_jti: ORIGIN_JTI };
const mapping = { application_user_id: USER };
const STEPUP_ID = '88888888-8888-4888-8888-888888888888';
const LINK = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ACCOUNT = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const SHARES = { check_amount_cents: 100000, total_cents: 35000, stakeholders: [{ check_stakeholder_id: LINK, stakeholder_account_id: ACCOUNT, partner_tenant_id: null, cents: 35000 }] };

const pgError = (message, code) => Object.assign(new Error(message), { code });

/**
 * A fake pg client standing in for SQL 196 and the step-up log. `row` is the check's
 * check_auto_payouts row as the reader would state it; `stepUps` are the caller's step-up rows
 * ({ tenant, action, session, id }); `reader` / `setter` throw what the functions raise.
 */
const fakeClient = ({ row = null, stepUps = [], reader = null, setter = null, missing = false, name = 'Ada Lovelace', current = SHARES } = {}) => {
  const queries = [];
  let stored = row ? { ...row } : null;
  const payout = () => ({
    check_id: CHECK, tenant_id: TENANT, enabled: stored?.enabled === true, status: stored?.status || 'off',
    snapshot: stored?.snapshot ?? null, current,
    matches_snapshot: stored?.snapshot ? JSON.stringify(stored.snapshot) === JSON.stringify(current) : null,
    over_allocated: current.total_cents > (current.check_amount_cents ?? 0), check_payable: false, prior_payout: false,
    enabled_by: stored?.enabled_by ?? null, enabled_at: stored?.enabled_at ?? null, stepup_log_id: stored?.stepup_log_id ?? null,
    claimed_at: null, finished_at: null, last_error: stored?.last_error ?? null,
  });
  return {
    queries,
    get stored() { return stored; },
    query: async (sql, params = []) => {
      const text = String(sql);
      queries.push({ sql: text, params });
      if (text.includes('aws_set_check_auto_payout')) {
        if (missing) throw pgError('function public.aws_set_check_auto_payout(uuid, boolean, uuid) does not exist', '42883');
        const result = setter ? setter(...params) : { ok: true, check_id: params[0], tenant_id: TENANT, enabled: params[1], status: params[1] ? 'armed' : 'off', stepup_log_id: params[2], snapshot: params[1] ? current : stored?.snapshot ?? null };
        if (result?.ok === true) {
          stored = result.enabled
            ? { enabled: true, status: 'armed', enabled_by: USER, enabled_at: '2026-12-15T15:00:00.000Z', stepup_log_id: params[2], snapshot: current }
            : { ...(stored || {}), enabled: false, status: 'off' };
        }
        return { rows: [{ result }] };
      }
      if (text.includes('aws_check_auto_payout(')) {
        if (missing) throw pgError('function public.aws_check_auto_payout(uuid) does not exist', '42883');
        if (reader) reader(...params);
        return { rows: [{ payout: payout() }] };
      }
      if (text.includes('FROM public.financial_stepup_log')) {
        const [user, tenant, action, session, seconds] = params;
        const found = stepUps.filter((s) => (s.user ?? USER) === user && s.tenant === tenant && s.action === action && s.session === session && (s.age ?? 5) < seconds);
        return { rows: found.slice(0, 1).map((s) => ({ id: s.id, created_at: new Date() })) };
      }
      if (text.includes('FROM public.profiles')) return { rows: name ? [{ name }] : [] };
      return { rows: [] };
    },
  };
};

const OWN_STEPUP = { tenant: TENANT, action: 'payout.auto_arm', session: LOGIN, id: STEPUP_ID };
const run = (client, body, claims = CLAIMS) => runCheckAutoPayout({ client, mapping, claims, body: { checkId: CHECK, ...body }, spoof: [] });
const writes = (client) => client.queries.filter((q) => q.sql.includes('aws_set_check_auto_payout'));
const stepUpReads = (client) => client.queries.filter((q) => q.sql.includes('financial_stepup_log'));

test('the action key, the route name and the freshness window are the ones SQL 196 and the website use', () => {
  assert.equal(CHECK_AUTO_PAYOUT_TOTP_ACTION, 'payout.auto_arm');
  assert.equal(CHECK_AUTO_PAYOUT_FUNCTION, 'check-auto-payout');
  // The step-up endpoint keeps its own copy of the key (it must load whatever this module's live state).
  assert.equal(STEPUP_ENDPOINT_ACTION, CHECK_AUTO_PAYOUT_TOTP_ACTION);
  // Its own key: a wallet.fund step-up (what a send needs) does not turn a standing payout on.
  assert.notEqual(CHECK_AUTO_PAYOUT_TOTP_ACTION, WALLET_FUND_TOTP_ACTION);
  const sql = read('aws/workflows/sql/196_check_auto_payouts.sql');
  assert.match(sql, /AND s\.action_key = 'payout\.auto_arm'/);
  assert.match(sql, /\(s\.metadata->>'source'\) = 'app_financial_totp'/);
  assert.match(sql, /AND s\.created_at > clock_timestamp\(\) - make_interval\(secs => 900\)/);
  assert.equal(CHECK_AUTO_PAYOUT_STEPUP_MAX_AGE_SECONDS, 900);
  assert.equal(CHECK_AUTO_PAYOUT_STEPUP_MAX_AGE_SECONDS, FINANCIAL_STEPUP_MAX_AGE_SECONDS);
  assert.match(sql, /FUNCTION public\.aws_set_check_auto_payout\(p_check_id uuid, p_enabled boolean, p_stepup_log_id uuid\)/);
  assert.match(sql, /FUNCTION public\.aws_check_auto_payout\(p_check_id uuid\)/);
  assert.equal(CHECK_AUTO_PAYOUT_READ_SQL, 'SELECT public.aws_check_auto_payout($1::uuid) AS payout');
  assert.equal(CHECK_AUTO_PAYOUT_SET_SQL, 'SELECT public.aws_set_check_auto_payout($1::uuid, $2::boolean, $3::uuid) AS result');
  // SQL 196 leaves the login comparison to this route.
  assert.match(sql, /the equality stays with the API route, which must look the row up for the\n-- caller's login as loadSessionFundStepUp does and pass that row's id\./);
  const lib = read('src/lib/checkAutoPayout.ts');
  assert.match(lib, /export const CHECK_AUTO_PAYOUT_FUNCTION = "check-auto-payout";/);
  assert.match(lib, /export const CHECK_AUTO_PAYOUT_TOTP_ACTION = "payout\.auto_arm";/);
});

test('every refusal SQL 196\'s reader and setter raise has its own status, code and plain message', () => {
  const sql = read('aws/workflows/sql/196_check_auto_payouts.sql');
  const setter = sql.slice(sql.indexOf('CREATE OR REPLACE FUNCTION public.aws_set_check_auto_payout('), sql.indexOf('CREATE OR REPLACE FUNCTION public.aws_auto_payouts_claim('));
  const raised = [...new Set([...setter.matchAll(/RAISE EXCEPTION '([a-z_]+)' USING ERRCODE = '([0-9A-Z]+)'/g)].map((m) => `${m[1]} ${m[2]}`))].sort();
  const expected = {
    'auto_payout_stepup_required 42501': [401, 'totp_required'],
    'auto_payout_forbidden 42501': [403, 'not_authorized'],
    'auto_payout_check_not_found P0002': [404, 'check_not_found'],
    'auto_payout_invalid 22023': [400, 'invalid_request'],
    'auto_payout_already_processed 55000': [409, 'already_processed'],
    'auto_payout_in_progress 55000': [409, 'in_progress'],
    'auto_payout_check_not_payable 55000': [409, 'check_not_payable'],
    'auto_payout_prior_payout 55000': [409, 'prior_payout'],
    'auto_payout_check_amount_missing 23514': [422, 'check_amount_missing'],
    'auto_payout_no_stakeholders 23514': [422, 'no_stakeholders'],
    'auto_payout_no_shares 23514': [422, 'no_shares'],
    'auto_payout_over_allocated 23514': [422, 'over_allocated'],
  };
  // The list is the file's own: a refusal SQL 196 gains or loses fails here.
  assert.deepEqual(raised, Object.keys(expected).sort());
  const codes = new Set();
  for (const [key, [statusCode, error]] of Object.entries(expected)) {
    const [message, code] = key.split(' ');
    const mapped = mapCheckAutoPayoutSqlError(pgError(message, code));
    assert.equal(mapped.statusCode, statusCode, message);
    assert.equal(mapped.error, error, message);
    assert.ok(mapped.message.length > 10 && !/auto_payout|SQL|stepup|tenant/i.test(mapped.message), `${message}: ${mapped.message}`);
    assert.equal(mapped.actionKey, error === 'totp_required' ? 'payout.auto_arm' : undefined, message);
    assert.ok(!codes.has(error), `${error} is one refusal's code only`);
    codes.add(error);
  }
  // Not applied: undefined function or table.
  for (const [message, code] of [['function public.aws_check_auto_payout(uuid) does not exist', '42883'], ['relation "public.check_auto_payouts" does not exist', '42P01']]) {
    assert.deepEqual(mapCheckAutoPayoutSqlError(pgError(message, code)), {
      statusCode: 503, error: 'check_auto_payout_not_ready', message: 'Automatic payout is not ready yet. Nothing was changed.',
    });
  }
  // An error that is not SQL 196's own is not dressed up as one, whatever its SQLSTATE; nor is the job's.
  for (const [message, code] of [['permission denied for table check_auto_payouts', '42501'], ['deadlock detected', '40P01'],
    ['new row violates check constraint "check_auto_payouts_enabled_authorized"', '23514'], ['auto_payout_finish_invalid', '22023'],
    ['auto_payout_not_claimed', '55000'], ['auto_payout_not_found', 'P0002']]) {
    assert.equal(mapCheckAutoPayoutSqlError(pgError(message, code)), null, message);
  }
});

test('step-up endpoint: payout.auto_arm binds the check\'s company and this login, for a member of that company only', async () => {
  const client = {
    query: async (sql, params = []) => (/tenant_users/.test(sql)
      ? { rows: params[0] === USER ? [{ tenant_id: TENANT, role: 'viewer' }] : [] }
      : { rows: [] }),
  };
  const bind = (body, claims = CLAIMS, who = USER) => resolveFinancialStepUpBinding({
    client, mapping: { application_user_id: who }, claims, body, spoof: {},
  });
  // The website sends the check too (check_intake_item_id); the binding is the company and the login.
  const bound = await bind({ action_key: 'payout.auto_arm', tenant_id: TENANT, check_intake_item_id: CHECK });
  assert.equal(bound.ok, true, JSON.stringify(bound));
  assert.equal(bound.kind, 'login_session');
  assert.equal(bound.actionKey, 'payout.auto_arm');
  assert.equal(bound.tenantId, TENANT);
  assert.equal(bound.loginSession, LOGIN);
  assert.equal(bound.loginSession, loginSessionBinding(CLAIMS));
  assert.equal((await bind({ actionKey: 'payout.auto_arm', tenantId: TENANT })).ok, true);
  // Any role is enough (the role column is not read); a non-member, another company and no company are refused.
  const foreign = await bind({ action_key: 'payout.auto_arm', tenant_id: OTHER_TENANT });
  assert.equal(foreign.statusCode, 403);
  assert.equal(foreign.error, 'cross_tenant_denied');
  const outsider = await bind({ action_key: 'payout.auto_arm', tenant_id: TENANT }, CLAIMS, TEAMMATE);
  assert.equal(outsider.statusCode, 403);
  const noTenant = await bind({ action_key: 'payout.auto_arm', check_intake_item_id: CHECK });
  assert.equal(noTenant.statusCode, 400);
  assert.equal(noTenant.error, 'tenant_id is required');
  const unbound = await bind({ action_key: 'payout.auto_arm', tenant_id: TENANT }, { sub: SUB });
  assert.equal(unbound.error, 'login_session_unbound');
});

test('step-up endpoint: an action key the server does not know still answers action_mismatch', async () => {
  const client = { query: async () => ({ rows: [{ tenant_id: TENANT, role: 'viewer' }] }) };
  for (const actionKey of ['payout.auto_arm_all', 'payout.auto', 'auto_arm', 'PAYOUT.AUTO_ARM', 'payout.arm']) {
    const refused = await resolveFinancialStepUpBinding({
      client, mapping, claims: CLAIMS, body: { action_key: actionKey, tenant_id: TENANT }, spoof: {},
    });
    assert.equal(refused.statusCode, 409, actionKey);
    assert.equal(refused.error, 'action_mismatch', actionKey);
  }
});

test('the recorded step-up row is the one SQL 196 and the route look for: this user, the company, the action key, this login, source app_financial_totp', async () => {
  const queries = [];
  const client = {
    query: async (sql, params = []) => {
      queries.push({ sql: String(sql), params });
      return { rows: /INSERT INTO public\.financial_stepup_log/.test(sql) ? [{ id: STEPUP_ID, created_at: new Date() }] : [] };
    },
  };
  const recorded = await insertAppStepUpLog(client, mapping, {
    ok: true, kind: 'login_session', tenantId: TENANT, loginSession: LOGIN, actionKey: CHECK_AUTO_PAYOUT_TOTP_ACTION,
  });
  assert.equal(recorded.ok, true);
  assert.equal(recorded.tenant_id, TENANT);
  const insert = queries.find((q) => /INSERT INTO public\.financial_stepup_log/.test(q.sql));
  assert.match(insert.sql, /\(user_id, tenant_id, action_key, factor_type, succeeded, metadata\)/);
  assert.match(insert.sql, /'totp', true/);
  assert.deepEqual(insert.params.slice(0, 3), [USER, TENANT, 'payout.auto_arm']);
  assert.deepEqual(JSON.parse(insert.params[3]), { login_session: LOGIN, operation: 'payout.auto_arm', source: 'app_financial_totp' });
});

test('the step-up lookup is loadSessionFundStepUp\'s, with this action key: the user, the company, the login, server-written, fresh, newest first', async () => {
  // The same conditions, in the same words, as the lookup every money gate makes (moov-fund-authz.mjs).
  const fund = read('aws/functions/api/providers/production/moov-fund-authz.mjs');
  for (const line of ['WHERE user_id = $1::uuid', 'AND tenant_id = $2::uuid', 'AND action_key = $3', 'AND succeeded IS TRUE', "AND factor_type = 'totp'",
    "AND (metadata->>'source') = 'app_financial_totp'", "AND (metadata->>'login_session') = $4", 'ORDER BY created_at DESC', 'LIMIT 1']) {
    assert.ok(CHECK_AUTO_PAYOUT_STEPUP_SQL.includes(line), line);
    assert.ok(fund.includes(line), `moov-fund-authz.mjs: ${line}`);
  }
  assert.ok(CHECK_AUTO_PAYOUT_STEPUP_SQL.includes('AND created_at > now() - make_interval(secs => $5::int)'));
  assert.match(fund, /`\$\{column\} > now\(\) - make_interval\(secs => \$\$\{param\}::int\)`/);
  const client = fakeClient({ stepUps: [OWN_STEPUP] });
  const found = await loadSessionAutoArmStepUp(client, { userId: USER, tenantId: TENANT, loginSession: LOGIN });
  assert.equal(found.id, STEPUP_ID);
  assert.deepEqual(client.queries[0].params, [USER, TENANT, 'payout.auto_arm', LOGIN, 900]);
  // Fail closed: with no user, no company or no login nothing is read and nothing is found.
  for (const args of [{ tenantId: TENANT, loginSession: LOGIN }, { userId: USER, loginSession: LOGIN }, { userId: USER, tenantId: TENANT, loginSession: null }]) {
    const none = fakeClient({ stepUps: [OWN_STEPUP] });
    assert.equal(await loadSessionAutoArmStepUp(none, args), null);
    assert.equal(none.queries.length, 0);
  }
});

test('get: the reader\'s answer as the screen shows it: on or off, the status, the recorded shares and the shares now, who and when; no write', async () => {
  const off = fakeClient();
  const none = await run(off, { action: 'get' });
  assert.equal(none.ok, true, JSON.stringify(none));
  assert.deepEqual(none.payout, {
    check_id: CHECK, tenant_id: TENANT, enabled: false, status: 'off', snapshot: null, current: SHARES, matches_snapshot: null,
    over_allocated: false, check_payable: false, prior_payout: false, enabled_at: null, enabled_by_name: null, enabled_by_you: false,
    claimed_at: null, finished_at: null, last_error: null,
  });
  assert.ok(off.queries.some((q) => q.sql === CHECK_AUTO_PAYOUT_READ_SQL && q.params[0] === CHECK));
  assert.equal(writes(off).length, 0);
  assert.equal(stepUpReads(off).length, 0);

  const changed = { ...SHARES, total_cents: 40000, stakeholders: [{ ...SHARES.stakeholders[0], cents: 40000 }] };
  const on = fakeClient({ current: changed, row: { enabled: true, status: 'armed', enabled_by: TEAMMATE, enabled_at: '2026-12-15T15:00:00.000Z', stepup_log_id: STEPUP_ID, snapshot: SHARES } });
  // (The default action is get; check_id and check_intake_item_id name the check too.)
  const result = await runCheckAutoPayout({ client: on, mapping, claims: CLAIMS, body: { check_id: CHECK.toUpperCase() }, spoof: [] });
  assert.equal(result.payout.enabled, true);
  assert.equal(result.payout.status, 'armed');
  assert.deepEqual(result.payout.snapshot, SHARES);
  assert.deepEqual(result.payout.current, changed);
  assert.equal(result.payout.matches_snapshot, false);
  assert.equal(result.payout.enabled_at, '2026-12-15T15:00:00.000Z');
  assert.equal(result.payout.enabled_by_name, 'Ada Lovelace');
  assert.equal(result.payout.enabled_by_you, false);
  // The step-up row's id and the user's id are not sent to the browser.
  assert.equal('stepup_log_id' in result.payout, false);
  assert.equal('enabled_by' in result.payout, false);
  const mine = await run(fakeClient({ row: { enabled: true, status: 'armed', enabled_by: USER, enabled_at: new Date('2026-12-15T15:00:00Z'), snapshot: SHARES } }), { check_intake_item_id: CHECK });
  assert.equal(mine.payout.enabled_by_you, true);
  assert.equal(mine.payout.matches_snapshot, true);
});

test('get: the reader decides who may read: its refusals are the route\'s answers, with the transaction still usable', async () => {
  for (const [message, code, statusCode, error] of [['auto_payout_forbidden', '42501', 403, 'not_authorized'], ['auto_payout_check_not_found', 'P0002', 404, 'check_not_found']]) {
    const client = fakeClient({ reader: () => { throw pgError(message, code); } });
    const denied = await run(client, { action: 'get' });
    assert.equal(denied.statusCode, statusCode, message);
    assert.equal(denied.error, error, message);
    const names = client.queries.map((q) => q.sql);
    assert.ok(names.indexOf('SAVEPOINT check_auto_payout_read') < names.indexOf('ROLLBACK TO SAVEPOINT check_auto_payout_read'), message);
  }
});

test('set on: without the caller\'s own fresh payout.auto_arm step-up of this login the route answers 401 totp_required and never calls the setter', async () => {
  const otherLogin = `${SUB}:jti:another-login`;
  for (const [label, stepUps, claims] of [
    ['no step-up at all', [], CLAIMS],
    ['a step-up entered in another login of the same user', [{ ...OWN_STEPUP, session: otherLogin }], CLAIMS],
    ['a step-up for another company', [{ ...OWN_STEPUP, tenant: OTHER_TENANT }], CLAIMS],
    ['a wallet.fund step-up', [{ ...OWN_STEPUP, action: 'wallet.fund' }], CLAIMS],
    ['a deposit.auto_optin step-up', [{ ...OWN_STEPUP, action: 'deposit.auto_optin' }], CLAIMS],
    ['another user\'s step-up', [{ ...OWN_STEPUP, user: TEAMMATE }], CLAIMS],
    ['a step-up older than 900 seconds', [{ ...OWN_STEPUP, age: 901 }], CLAIMS],
    ['a token with no login binding', [OWN_STEPUP], { sub: SUB }],
    ['no claims', [OWN_STEPUP], undefined],
  ]) {
    const client = fakeClient({ stepUps });
    const result = await runCheckAutoPayout({ client, mapping, claims, body: { checkId: CHECK, action: 'set', enabled: true }, spoof: [] });
    assert.equal(result.ok, false, label);
    assert.equal(result.statusCode, 401, label);
    assert.equal(result.error, 'totp_required', label);
    assert.equal(result.actionKey, 'payout.auto_arm', label);
    assert.equal(writes(client).length, 0, label);
    assert.equal(client.stored, null, label);
  }
});

test('set on: the company comes from the database (the reader), the step-up row of this login is named to the setter, and the answer is what was recorded', async () => {
  const client = fakeClient({ stepUps: [OWN_STEPUP] });
  // A company in the request is not read: the check's own company is.
  const on = await run(client, { action: 'set', enabled: true, tenantId: OTHER_TENANT, tenant_id: OTHER_TENANT });
  assert.equal(on.ok, true, JSON.stringify(on));
  assert.equal(on.statusCode, 200);
  assert.equal(on.payout.enabled, true);
  assert.equal(on.payout.status, 'armed');
  assert.deepEqual(on.payout.snapshot, SHARES);
  assert.equal(on.payout.matches_snapshot, true);
  assert.equal(on.payout.enabled_by_you, true);
  assert.equal(on.stepup_id, STEPUP_ID);
  assert.equal(stepUpReads(client).length, 1);
  assert.equal(stepUpReads(client)[0].sql, CHECK_AUTO_PAYOUT_STEPUP_SQL);
  assert.deepEqual(stepUpReads(client)[0].params, [USER, TENANT, 'payout.auto_arm', LOGIN, 900]);
  assert.equal(writes(client).length, 1);
  assert.equal(writes(client)[0].sql, CHECK_AUTO_PAYOUT_SET_SQL);
  assert.deepEqual(writes(client)[0].params, [CHECK, true, STEPUP_ID]);
  // The order: the reader (company and membership), then the step-up, then the setter.
  const order = client.queries.map((q) => q.sql);
  assert.ok(order.indexOf(CHECK_AUTO_PAYOUT_READ_SQL) < order.indexOf(CHECK_AUTO_PAYOUT_STEPUP_SQL));
  assert.ok(order.indexOf(CHECK_AUTO_PAYOUT_STEPUP_SQL) < order.indexOf(CHECK_AUTO_PAYOUT_SET_SQL));
  // The route writes nothing itself: no INSERT, UPDATE or DELETE of its own.
  assert.ok(!client.queries.some((q) => /^\s*(INSERT|UPDATE|DELETE)\b/i.test(q.sql)));
});

test('set on: someone the reader refuses is answered before any step-up is looked for', async () => {
  for (const [message, code, statusCode, error] of [['auto_payout_forbidden', '42501', 403, 'not_authorized'], ['auto_payout_check_not_found', 'P0002', 404, 'check_not_found']]) {
    const client = fakeClient({ stepUps: [OWN_STEPUP], reader: () => { throw pgError(message, code); } });
    const denied = await run(client, { action: 'set', enabled: true });
    assert.equal(denied.statusCode, statusCode, message);
    assert.equal(denied.error, error, message);
    assert.equal(stepUpReads(client).length, 0, message);
    assert.equal(writes(client).length, 0, message);
  }
});

test('set off: no step-up is read or needed; the setter is called with no step-up row', async () => {
  const client = fakeClient({ row: { enabled: true, status: 'armed', enabled_by: TEAMMATE, enabled_at: '2026-12-15T15:00:00.000Z', stepup_log_id: STEPUP_ID, snapshot: SHARES } });
  const off = await run(client, { action: 'set', enabled: false }, { sub: SUB });
  assert.equal(off.ok, true, JSON.stringify(off));
  assert.equal(off.payout.enabled, false);
  assert.equal(off.payout.status, 'off');
  // The last turn-on stays recorded and is still shown.
  assert.deepEqual(off.payout.snapshot, SHARES);
  assert.equal(off.payout.enabled_at, '2026-12-15T15:00:00.000Z');
  assert.equal(off.stepup_id, null);
  assert.equal(stepUpReads(client).length, 0);
  assert.deepEqual(writes(client)[0].params, [CHECK, false, null]);
});

test('set: the request must name a check, a known action and true or false; nothing else reaches the database', async () => {
  for (const [body, error] of [
    [{ checkId: 'not-a-uuid', action: 'set', enabled: true }, 'missing_check'],
    [{ checkId: '', action: 'get' }, 'missing_check'],
    [{ checkId: undefined, tenantId: TENANT, action: 'get' }, 'missing_check'],
    [{ action: 'delete', enabled: false }, 'invalid_action'],
    [{ action: 'claim' }, 'invalid_action'],
    [{ action: 'set' }, 'invalid_field'],
    [{ action: 'set', enabled: 'true' }, 'invalid_field'],
    [{ action: 'set', enabled: 'false' }, 'invalid_field'],
    [{ action: 'set', enabled: 1 }, 'invalid_field'],
    [{ action: 'set', enabled: null }, 'invalid_field'],
  ]) {
    const client = fakeClient({ stepUps: [OWN_STEPUP] });
    const result = await run(client, body);
    assert.equal(result.statusCode, 400, JSON.stringify(body));
    assert.equal(result.error, error, JSON.stringify(body));
    assert.equal(client.queries.length, 0, JSON.stringify(body));
  }
});

test('set: each error SQL 196\'s setter raises reaches the website as its own answer, rolled back to the savepoint', async () => {
  const cases = [
    ['auto_payout_stepup_required', '42501', 401, 'totp_required', true],
    ['auto_payout_forbidden', '42501', 403, 'not_authorized', true],
    ['auto_payout_check_not_found', 'P0002', 404, 'check_not_found', false],
    ['auto_payout_invalid', '22023', 400, 'invalid_request', true],
    ['auto_payout_already_processed', '55000', 409, 'already_processed', true],
    ['auto_payout_in_progress', '55000', 409, 'in_progress', false],
    ['auto_payout_check_not_payable', '55000', 409, 'check_not_payable', true],
    ['auto_payout_prior_payout', '55000', 409, 'prior_payout', true],
    ['auto_payout_check_amount_missing', '23514', 422, 'check_amount_missing', true],
    ['auto_payout_no_stakeholders', '23514', 422, 'no_stakeholders', true],
    ['auto_payout_no_shares', '23514', 422, 'no_shares', true],
    ['auto_payout_over_allocated', '23514', 422, 'over_allocated', true],
  ];
  for (const [message, code, statusCode, error, enabled] of cases) {
    const client = fakeClient({ stepUps: [OWN_STEPUP], setter: () => { throw pgError(message, code); } });
    const result = await run(client, { action: 'set', enabled });
    assert.equal(result.ok, false, message);
    assert.equal(result.statusCode, statusCode, message);
    assert.equal(result.error, error, message);
    assert.equal(typeof result.message, 'string', message);
    const names = client.queries.map((q) => q.sql);
    assert.ok(names.indexOf('SAVEPOINT check_auto_payout_set') < names.indexOf('ROLLBACK TO SAVEPOINT check_auto_payout_set'), message);
    assert.equal(client.stored, null, message);
  }
  // The setter's own "step-up required" (the row aged out between the lookup and the call) asks for the code too.
  const late = await run(fakeClient({ stepUps: [OWN_STEPUP], setter: () => { throw pgError('auto_payout_stepup_required', '42501'); } }), { action: 'set', enabled: true });
  assert.equal(late.actionKey, 'payout.auto_arm');
});

test('set: an error that is not SQL 196\'s own is thrown, not dressed up; a result that does not match is not reported as saved', async () => {
  const client = fakeClient({ stepUps: [OWN_STEPUP], setter: () => { throw pgError('deadlock detected', '40P01'); } });
  await assert.rejects(run(client, { action: 'set', enabled: true }), /deadlock detected/);
  await assert.rejects(run(fakeClient({ reader: () => { throw pgError('deadlock detected', '40P01'); } }), { action: 'get' }), /deadlock detected/);
  for (const result of [{ ok: true, enabled: false }, { ok: false, enabled: true }, null]) {
    const wrong = await run(fakeClient({ stepUps: [OWN_STEPUP], setter: () => result ?? {} }), { action: 'set', enabled: true });
    assert.equal(wrong.statusCode, 409, JSON.stringify(result));
    assert.equal(wrong.error, 'check_auto_payout_not_applied');
  }
});

test('where SQL 196 is not applied the route answers 503 not ready for get and set, and writes nothing', async () => {
  for (const body of [{ action: 'get' }, { action: 'set', enabled: true }, { action: 'set', enabled: false }]) {
    const client = fakeClient({ missing: true, stepUps: [OWN_STEPUP] });
    const result = await run(client, body);
    assert.equal(result.statusCode, 503, JSON.stringify(body));
    assert.equal(result.error, 'check_auto_payout_not_ready', JSON.stringify(body));
    assert.equal(result.message, 'Automatic payout is not ready yet. Nothing was changed.');
    assert.equal(client.stored, null);
  }
});

test('the route is a Class A app service, dispatched to this handler, in a committed write transaction; it sends no money and names no company', () => {
  assert.ok(CLASS_A_FUNCTIONS.has('check-auto-payout'));
  const appServices = read('aws/functions/api/app-services.mjs');
  assert.match(appServices, /^import \{ handleCheckAutoPayout \} from '\.\/check-auto-payout\.mjs';$/m);
  assert.match(appServices, /^  'check-auto-payout',$/m);
  assert.match(appServices, /case 'check-auto-payout':\n\s+return handleCheckAutoPayout\(event\);/);
  const handler = read('aws/functions/api/check-auto-payout.mjs');
  assert.match(handler, /withIdentity\(\s*event, runCheckAutoPayout, \{ write: true, commit: true, \.\.\.deps \},\s*\)/);
  // It calls SQL 196's reader and setter and reads the step-up log and a name; it writes no table and no step-up row
  // itself, never calls the job's functions, and imports nothing that sends money.
  assert.doesNotMatch(handler, /INSERT INTO|UPDATE public|DELETE FROM|stepup_writer/);
  assert.doesNotMatch(handler, /aws_auto_payouts_claim|aws_auto_payout_finish|aws_check_auto_payout_shares/);
  assert.deepEqual([...handler.matchAll(/^import .* from '([^']+)';$/gm)].map((m) => m[1]), ['./data.mjs', './providers/production/moov-fund-authz.mjs']);
  assert.match(handler, /^import \{ loginSessionBinding \} from '\.\/providers\/production\/moov-fund-authz\.mjs';$/m);
  // No company is named in code: no tenant id literal, no allow-list.
  assert.doesNotMatch(handler, /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
  assert.doesNotMatch(handler, /ALLOWED_TENANTS|TENANT_ALLOW|allowlist|allow_list/i);
  const totp = read('aws/functions/api/auth-financial-totp.mjs');
  assert.match(totp, /export const CHECK_AUTO_PAYOUT_TOTP_ACTION = 'payout\.auto_arm';/);
  assert.match(totp, /if \(actionKey === CHECK_AUTO_PAYOUT_TOTP_ACTION\) \{\s*return resolveWalletFundStepUpBinding\(\{ client, mapping, claims, body, spoof \}, CHECK_AUTO_PAYOUT_TOTP_ACTION\);/);
  assert.doesNotMatch(totp, /check-auto-payout\.mjs'\)/, 'the step-up endpoint does not import the route module');
});
