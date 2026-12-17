/**
 * The Procore side panel's API (aws/functions/api/procore.mjs, route procore-connection, actions panel, jobs, link and
 * unlink): next to one Procore project, the ChecksOps job that project goes with and that job's checks. A link is a row
 * of public.procore_project_links, written only by SQL 200's functions (aws/workflows/sql/200_procore_project_links.sql)
 * as the signed-in member. Owner 2026-12-17: "side panel next to projects", a Procore project matches "a job/claim",
 * "start the API step for the side panel".
 *
 * These are the route's own rules with a fake database and a fake Procore; the PostgreSQL 16 test at the end runs the
 * same SQL on SQL 200 as applied.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  PROCORE_ACTIONS,
  PROCORE_LINK_CLEAR_SQL,
  PROCORE_LINK_SET_SQL,
  PROCORE_PANEL_ACTIONS,
  PROCORE_PANEL_MAX_CHECKS,
  PROCORE_WRITE_ACTIONS,
  clearProcoreCache,
  mapProcorePanelSqlError,
  panelCheck,
  procoreActionWrites,
  runProcoreConnection,
} from '../functions/api/procore.mjs';
import { CLAIM_A, MEMBER_A, MEMBER_B, TENANT_A, TENANT_B, pgSkipReason, releaseFixture } from './helpers/release-sql-pg.mjs';
import { SQL90_WRITE_HELPERS } from './helpers/sql145-collection-leg-schema.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '../..');
const SQL200_PATH = path.join(ROOT, 'aws/workflows/sql/200_procore_project_links.sql');
const TENANT = '33333333-3333-4333-8333-333333333333';
const USER = '44444444-4444-4444-8444-444444444444';
const CLAIM = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const CASH = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const NOW = Date.parse('2026-12-17T20:00:00Z');
const APP_SECRET_ID = 'checksops/staging/providers/procore-sandbox';
const TENANT_SECRET = `checksops/staging/procore-tenant/${TENANT}`;
const API = 'https://sandbox.procore.com';
const COMPANY = 4280123;
const PROJECT = 562949953421312;
const SPOOF = [];

const fakeSm = (initial) => {
  const store = new Map(Object.entries(initial));
  return {
    store,
    send: async (cmd) => {
      const kind = cmd.constructor.name;
      if (kind === 'GetSecretValueCommand') {
        if (!store.has(cmd.input.SecretId)) throw Object.assign(new Error('nf'), { name: 'ResourceNotFoundException' });
        return { SecretString: store.get(cmd.input.SecretId) };
      }
      if (kind === 'PutSecretValueCommand') { store.set(cmd.input.SecretId, cmd.input.SecretString); return {}; }
      throw new Error(`unexpected command ${kind}`);
    },
  };
};
const connected = () => fakeSm({
  [APP_SECRET_ID]: JSON.stringify({ client_id: 'cid', client_secret: 'csecret' }),
  [TENANT_SECRET]: JSON.stringify({ access_token: 'at-1', refresh_token: 'rt-1', expires_at: '2026-12-17T23:00:00Z' }),
});
const reply = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
const fakeFetch = (status = 200, body = { id: PROJECT, name: 'Test Roof Job' }) => {
  const requests = [];
  const fn = async (url, init = {}) => {
    requests.push({ url: String(url), init });
    if (String(url).startsWith(`${API}/rest/v1.0/projects/`)) return reply(status, body);
    throw new Error(`unexpected request ${url}`);
  };
  fn.requests = requests;
  return fn;
};

/** A fake database: membership, the link table, the jobs and their checks; records every statement. */
const fakeClient = ({ member = true, link = null, claim = { id: CLAIM, policyholder_name: 'Pat Doe', claim_number: 'CLM-1', status: 'open' }, checks = [], raise = null } = {}) => {
  const seen = [];
  return {
    seen,
    query: async (sql, params = []) => {
      const text = String(sql);
      seen.push({ text, params });
      if (/^(SAVEPOINT|RELEASE SAVEPOINT|ROLLBACK TO SAVEPOINT)/.test(text)) return { rows: [] };
      if (text.includes('FROM public.tenant_users')) return { rows: member && params[0] === TENANT && params[1] === USER ? [{ role: 'member' }] : [] };
      if (text.includes('is_master_owner')) return { rows: [{ is_master: false }] };
      if (raise && (text.includes('aws_procore_project_link') || text.includes('procore_project_links'))) throw raise;
      if (text === PROCORE_LINK_SET_SQL) return { rows: [{ result: { replaced: false } }] };
      if (text === PROCORE_LINK_CLEAR_SQL) return { rows: [{ removed: true }] };
      if (text.includes('FROM public.procore_project_links')) return { rows: link ? [link] : [] };
      if (text.includes('FROM public.claims c\n WHERE c.id')) return { rows: claim ? [{ row: claim }] : [] };
      if (text.includes('FROM public.cash_jobs j WHERE j.id')) return { rows: [{ row: { id: CASH, job_name: 'Roof', customer_name: 'Lee' } }] };
      if (text.includes('FROM public.check_intake_items i\n WHERE i.tenant_id')) return { rows: checks.map((row) => ({ row })) };
      if (text.includes('FROM public.claims c\n WHERE (c.org_id')) return { rows: [{ row: claim }] };
      if (text.includes('FROM public.cash_jobs j\n WHERE j.tenant_id')) return { rows: [{ row: { id: CASH, job_name: 'Roof' } }] };
      throw new Error(`unexpected query: ${text}`);
    },
  };
};

const run = (body, { client = fakeClient(), sm = connected(), fetch = fakeFetch(), env = 'staging', user = USER } = {}) => {
  clearProcoreCache();
  return runProcoreConnection(
    { client, mapping: { application_user_id: user }, body: { tenant_id: TENANT, procore_company_id: COMPANY, procore_project_id: PROJECT, ...body }, spoof: SPOOF },
    { env, nowMs: NOW, secretsManager: sm, fetch },
  );
};

test('the four panel actions are on the procore-connection route; only link and unlink write, and only they commit', () => {
  for (const action of ['panel', 'jobs', 'link', 'unlink']) assert.ok(PROCORE_ACTIONS.includes(action), action);
  assert.deepEqual([...PROCORE_PANEL_ACTIONS], ['panel', 'jobs', 'link', 'unlink']);
  assert.deepEqual([...PROCORE_WRITE_ACTIONS], ['link', 'unlink']);
  const event = (body) => ({ body: JSON.stringify(body) });
  for (const action of ['link', 'unlink', 'LINK']) assert.equal(procoreActionWrites(event({ action })), true, action);
  for (const action of ['panel', 'jobs', 'status', 'start', 'complete', 'disconnect', 'projects', '', undefined]) {
    assert.equal(procoreActionWrites(event({ action })), false, String(action));
  }
  assert.equal(procoreActionWrites({ body: '{not json' }), false);
  assert.equal(procoreActionWrites({}), false);
  // The writes are SQL 200's two functions and nothing else.
  const source = fs.readFileSync(path.join(ROOT, 'aws/functions/api/procore.mjs'), 'utf8');
  assert.deepEqual([...source.matchAll(/\b(INSERT\s+INTO|UPDATE\s+public|DELETE\s+FROM)\b/gi)].map((m) => m[0]), []);
  assert.match(PROCORE_LINK_SET_SQL, /^SELECT public\.aws_procore_project_link_set\(\$1::uuid, \$2::bigint, \$3::bigint, \$4::uuid, \$5::uuid, \$6::uuid\)/);
  assert.match(PROCORE_LINK_CLEAR_SQL, /^SELECT public\.aws_procore_project_link_clear\(\$1::uuid, \$2::bigint, \$3::bigint, \$4::uuid\)/);
});

test('panel: a non-member is refused before any read; production is not configured; bad Procore ids are refused', async () => {
  for (const action of PROCORE_PANEL_ACTIONS) {
    const client = fakeClient({ member: false });
    const out = await run({ action, claim_id: CLAIM }, { client });
    assert.deepEqual([out.statusCode, out.error], [403, 'not_member'], action);
    assert.ok(!client.seen.some((q) => /procore_project_links|aws_procore|public\.claims|cash_jobs/.test(q.text)), action);
    const prod = await run({ action, claim_id: CLAIM }, { env: 'production' });
    assert.deepEqual([prod.statusCode, prod.error], [503, 'not_configured'], action);
  }
  for (const [company, project] of [[0, PROJECT], [COMPANY, -1], ['12a', PROJECT], [COMPANY, 1.5], [null, PROJECT], [COMPANY, '9'.repeat(16)]]) {
    const out = await run({ action: 'panel', procore_company_id: company, procore_project_id: project });
    assert.deepEqual([out.statusCode, out.error], [400, 'invalid_procore_ids'], `${company} ${project}`);
  }
  // A Procore id as text is accepted.
  assert.equal((await run({ action: 'panel', procore_company_id: String(COMPANY), procore_project_id: String(PROJECT) })).ok, true);
});

test('panel: no link answers null; a link answers the job and its checks, never bank numbers, images or OCR text', async () => {
  const none = await run({ action: 'panel' });
  assert.deepEqual([none.ok, none.link, none.job, none.checks], [true, null, null, []]);

  const check = {
    id: 'c1', check_number: '1001', amount: '12500.50', carrier_name: 'State Farm', status: 'received', check_stage: 'intake',
    issue_date: '2026-12-01', deposited_at: null, created_at: '2026-12-02T10:00:00Z',
    routing_number: '011000015', account_number: '123456789', front_image_path: 'x/front.jpg', raw_ocr_front: 'TEXT', review_notes: 'secret',
  };
  const client = fakeClient({ link: { claim_id: CLAIM, cash_job_id: null, linked_by: USER, updated_at: '2026-12-17T19:00:00Z' }, checks: [check] });
  const out = await run({ action: 'panel' }, { client });
  assert.equal(out.ok, true);
  assert.deepEqual(out.link, { procore_company_id: COMPANY, procore_project_id: PROJECT, job_type: 'claim', job_id: CLAIM, linked_at: '2026-12-17T19:00:00.000Z', linked_by_you: true });
  assert.deepEqual(out.job, { type: 'claim', id: CLAIM, title: 'Pat Doe', claim_number: 'CLM-1', address: null, status: 'open' });
  assert.deepEqual(out.checks, [{
    id: 'c1', check_number: '1001', amount: 12500.5, carrier_name: 'State Farm', status: 'received', check_stage: 'intake',
    issue_date: '2026-12-01', deposited_at: null, created_at: '2026-12-02T10:00:00.000Z',
  }]);
  const text = JSON.stringify(out);
  for (const secret of ['011000015', '123456789', 'front.jpg', 'TEXT', 'secret']) assert.ok(!text.includes(secret), secret);
  // The reads are the company's: tenant first in every query, at most PROCORE_PANEL_MAX_CHECKS checks.
  const checksQuery = client.seen.find((q) => q.text.includes('FROM public.check_intake_items i\n WHERE i.tenant_id'));
  assert.deepEqual(checksQuery.params, [TENANT, CLAIM, PROCORE_PANEL_MAX_CHECKS]);
  assert.match(checksQuery.text, /i\.claim_id = \$2::uuid/);
  assert.deepEqual(client.seen.find((q) => q.text.includes('FROM public.procore_project_links')).params, [TENANT, String(COMPANY), String(PROJECT)]);
  // A cash job's link reads the cash job and its checks by cash_job_id.
  const cashClient = fakeClient({ link: { claim_id: null, cash_job_id: CASH, linked_by: 'someone-else', updated_at: null } });
  const cash = await run({ action: 'panel' }, { client: cashClient });
  assert.deepEqual([cash.link.job_type, cash.link.linked_by_you, cash.job.title, cash.job.customer_name], ['cash_job', false, 'Roof', 'Lee']);
  assert.match(cashClient.seen.find((q) => q.text.includes('FROM public.check_intake_items')).text, /i\.cash_job_id = \$2::uuid/);
  assert.deepEqual(panelCheck({ id: 'x', amount: 'abc' }).amount, null);
});

test('jobs: the company\'s claims and cash jobs, filtered by an escaped search text', async () => {
  const client = fakeClient();
  const out = await run({ action: 'jobs', query: '  50%_off\\ ' }, { client });
  assert.equal(out.ok, true);
  assert.deepEqual(out.jobs.map((j) => [j.type, j.id]), [['claim', CLAIM], ['cash_job', CASH]]);
  const queries = client.seen.filter((q) => /FROM public\.(claims|cash_jobs) [cj]\n WHERE/.test(q.text));
  assert.equal(queries.length, 2);
  for (const q of queries) assert.deepEqual(q.params, [TENANT, '%50\\%\\_off\\\\%', 25]);
  const blank = fakeClient();
  await run({ action: 'jobs' }, { client: blank });
  for (const q of blank.seen.filter((x) => /FROM public\.(claims|cash_jobs) [cj]\n WHERE/.test(x.text))) assert.equal(q.params[1], null);
});

test('link: Procore must show the project to the company\'s own connection first; then SQL 200\'s setter as the member', async () => {
  const client = fakeClient();
  const fetch = fakeFetch();
  const out = await run({ action: 'link', claim_id: CLAIM }, { client, fetch });
  assert.equal(out.ok, true, JSON.stringify(out));
  assert.equal(fetch.requests.length, 1);
  assert.equal(fetch.requests[0].url, `${API}/rest/v1.0/projects/${PROJECT}?company_id=${COMPANY}`);
  assert.equal(fetch.requests[0].init.headers.authorization, 'Bearer at-1');
  assert.equal(fetch.requests[0].init.headers['Procore-Company-Id'], String(COMPANY));
  const set = client.seen.find((q) => q.text === PROCORE_LINK_SET_SQL);
  assert.deepEqual(set.params, [TENANT, String(COMPANY), String(PROJECT), CLAIM, null, USER]);
  // No token in the reply.
  assert.ok(!JSON.stringify(out).includes('at-1'));

  // Not visible to this company's connection (404, 403, or another project's id): refused, nothing written.
  for (const fetchNo of [fakeFetch(404, null), fakeFetch(403, null), fakeFetch(200, { id: 1 })]) {
    const c = fakeClient();
    const no = await run({ action: 'link', claim_id: CLAIM }, { client: c, fetch: fetchNo });
    assert.deepEqual([no.statusCode, no.error], [404, 'project_not_found']);
    assert.ok(!c.seen.some((q) => q.text === PROCORE_LINK_SET_SQL));
  }
  // Procore down, or the connection expired: no write either.
  for (const [status, code, error] of [[500, 502, 'procore_unreachable'], [401, 409, 'reconnect_required']]) {
    const c = fakeClient();
    const no = await run({ action: 'link', claim_id: CLAIM }, { client: c, fetch: fakeFetch(status, null) });
    assert.deepEqual([no.statusCode, no.error], [code, error]);
    assert.ok(!c.seen.some((q) => q.text === PROCORE_LINK_SET_SQL));
  }
  // Not connected: refused before Procore.
  const notConnected = fakeSm({ [APP_SECRET_ID]: JSON.stringify({ client_id: 'cid', client_secret: 'csecret' }) });
  const nc = await run({ action: 'link', cash_job_id: CASH }, { sm: notConnected, fetch: fakeFetch() });
  assert.deepEqual([nc.statusCode, nc.error], [409, 'not_connected']);
  // Exactly one job, and a real id.
  for (const body of [{}, { claim_id: CLAIM, cash_job_id: CASH }, { claim_id: 'nope' }, { cash_job_id: '1' }]) {
    const c = fakeClient();
    const f = fakeFetch();
    const bad = await run({ action: 'link', ...body }, { client: c, fetch: f });
    assert.deepEqual([bad.statusCode, bad.error], [400, 'invalid_job'], JSON.stringify(body));
    assert.equal(f.requests.length, 0);
  }
});

test('unlink: SQL 200\'s clear as the member; SQL 200\'s own refusals and a missing SQL 200 map to clear answers', async () => {
  const client = fakeClient();
  const out = await run({ action: 'unlink' }, { client });
  assert.equal(out.ok, true);
  assert.deepEqual(client.seen.find((q) => q.text === PROCORE_LINK_CLEAR_SQL).params, [TENANT, String(COMPANY), String(PROJECT), USER]);

  const pgError = (message, code) => Object.assign(new Error(message), { code });
  const cases = [
    [pgError('procore_project_link_forbidden', '42501'), 403, 'not_member'],
    [pgError('procore_project_link_job_not_found', 'P0002'), 404, 'job_not_found'],
    [pgError('procore_project_link_invalid: job', '22023'), 400, 'invalid_job'],
    [pgError('procore_project_link_invalid: procore_project_id', '22023'), 400, 'invalid_procore_ids'],
    [pgError('function public.aws_procore_project_link_set does not exist', '42883'), 503, 'procore_panel_not_ready'],
    [pgError('relation "public.procore_project_links" does not exist', '42P01'), 503, 'procore_panel_not_ready'],
  ];
  for (const [error, status, code] of cases) {
    assert.deepEqual(mapProcorePanelSqlError(error), { statusCode: status, error: code }, error.message);
    const out2 = await run({ action: 'link', claim_id: CLAIM }, { client: fakeClient({ raise: error }) });
    assert.deepEqual([out2.statusCode, out2.error], [status, code], error.message);
  }
  // Another error is not SQL 200's own: it is not hidden.
  assert.equal(mapProcorePanelSqlError(pgError('procore_project_link_forbidden_other', '42501')), null);
  await assert.rejects(run({ action: 'panel' }, { client: fakeClient({ raise: pgError('boom', 'XX000') }) }), /boom/);
});

// ------------------------------------------------------------------------------------------------ PostgreSQL 16

const CASH_A = 'c2010000-0000-4000-8000-0000000000a4';
const CASH_B = 'c2010000-0000-4000-8000-0000000000b2';
const CHECK_A1 = 'c2010000-0000-4000-8000-0000000000a6';
const SCHEMA = [
  SQL90_WRITE_HELPERS,
  // public.cash_jobs with its tenant_isolation_cash_jobs policy (supabase/migrations/20260522135038_...sql).
  `CREATE TABLE public.cash_jobs (
     id uuid PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id uuid NOT NULL, job_name text, customer_name text,
     property_address text, status text, updated_at timestamptz NOT NULL DEFAULT now());
   ALTER TABLE public.cash_jobs ENABLE ROW LEVEL SECURITY;
   CREATE POLICY tenant_isolation_cash_jobs ON public.cash_jobs
     FOR ALL USING (tenant_id IN (SELECT tenant_id FROM public.tenant_users WHERE user_id = auth.uid()));
   GRANT SELECT ON TABLE public.cash_jobs TO checksops, authenticated;
   INSERT INTO public.cash_jobs (id, tenant_id, job_name, customer_name) VALUES
     ('${CASH_A}', '${TENANT_A}', 'Roof', 'Lee'), ('${CASH_B}', '${TENANT_B}', 'Gutters', 'Kim');
   ALTER TABLE public.check_intake_items ADD COLUMN IF NOT EXISTS cash_job_id uuid, ADD COLUMN IF NOT EXISTS check_number text,
     ADD COLUMN IF NOT EXISTS amount numeric, ADD COLUMN IF NOT EXISTS routing_number text, ADD COLUMN IF NOT EXISTS created_at timestamptz DEFAULT now();
   INSERT INTO public.check_intake_items (id, tenant_id, cash_job_id, check_number, amount, routing_number)
     VALUES ('${CHECK_A1}', '${TENANT_A}', '${CASH_A}', '2001', 950.25, '011000015');`,
];

test('PostgreSQL 16: the route\'s SQL on SQL 200 as applied: link, panel, jobs and unlink as a member through the API role; another tenant reads nothing', { timeout: 600000 }, async (t) => {
  const reason = pgSkipReason();
  if (reason) { t.skip(reason); return; }
  // SQL 200 comes in its own PR (#2550); until main has it, this test has nothing to run on.
  if (!fs.existsSync(SQL200_PATH)) { t.skip('aws/workflows/sql/200_procore_project_links.sql is not on this branch yet'); return; }
  let pg;
  try { pg = (await import('pg')).default; } catch { t.skip('pg module is not installed'); return; }
  const fx = await releaseFixture(pg, 'pg-procore-panel-', 61500, { extra: SCHEMA });
  try {
    // SQL 200 as the applying login applies it.
    const owner = await fx.connectAs('checksops_admin');
    try { await owner.query(fs.readFileSync(SQL200_PATH, 'utf8')); } finally { await owner.end(); }
    const api = await fx.connectAs('checksops');
    const sm = fakeSm({
      [APP_SECRET_ID]: JSON.stringify({ client_id: 'cid', client_secret: 'csecret' }),
      [`checksops/staging/procore-tenant/${TENANT_A}`]: JSON.stringify({ access_token: 'at-1', refresh_token: 'rt-1', expires_at: '2026-12-17T23:00:00Z' }),
    });
    // One transaction per call, as withIdentity runs it, with the signed-in user set as the API sets it.
    const call = async (user, tenant, body) => {
      await api.query('BEGIN');
      try {
        await api.query("SELECT set_config('request.app_user_id', $1, true)", [user]);
        clearProcoreCache();
        const out = await runProcoreConnection(
          { client: api, mapping: { application_user_id: user }, body: { tenant_id: tenant, procore_company_id: COMPANY, procore_project_id: PROJECT, ...body }, spoof: [] },
          { env: 'staging', nowMs: NOW, secretsManager: sm, fetch: fakeFetch() },
        );
        await api.query('COMMIT');
        return out;
      } catch (error) {
        await api.query('ROLLBACK');
        throw error;
      }
    };
    try {
      assert.deepEqual((await call(MEMBER_A, TENANT_A, { action: 'panel' })).link, null);
      const jobs = await call(MEMBER_A, TENANT_A, { action: 'jobs', query: 'roo' });
      assert.equal(jobs.ok, true, JSON.stringify(jobs));
      assert.deepEqual(jobs.jobs.map((j) => [j.type, j.id, j.title]), [['cash_job', CASH_A, 'Roof']]);
      const all = await call(MEMBER_A, TENANT_A, { action: 'jobs' });
      assert.deepEqual(all.jobs.map((j) => [j.type, j.id]).sort(), [['cash_job', CASH_A], ['claim', CLAIM_A]]);

      const linked = await call(MEMBER_A, TENANT_A, { action: 'link', cash_job_id: CASH_A });
      assert.equal(linked.ok, true, JSON.stringify(linked));
      assert.deepEqual([linked.link.job_type, linked.link.job_id, linked.link.linked_by_you, linked.job.title], ['cash_job', CASH_A, true, 'Roof']);
      assert.deepEqual(linked.checks.map((c) => [c.id, c.check_number, c.amount]), [[CHECK_A1, '2001', 950.25]]);
      assert.ok(!JSON.stringify(linked).includes('011000015'));
      // Moved to the claim.
      const moved = await call(MEMBER_A, TENANT_A, { action: 'link', claim_id: CLAIM_A });
      assert.deepEqual([moved.link.job_type, moved.link.job_id], ['claim', CLAIM_A]);
      // Another tenant's job: SQL 200 refuses it.
      const other = await call(MEMBER_A, TENANT_A, { action: 'link', cash_job_id: CASH_B });
      assert.deepEqual([other.statusCode, other.error], [404, 'job_not_found']);
      // Tenant B's member, for tenant B, sees no link for the same Procore project; for tenant A, is refused.
      assert.deepEqual((await call(MEMBER_B, TENANT_B, { action: 'panel' })).link, null);
      assert.deepEqual((await call(MEMBER_B, TENANT_A, { action: 'panel' })).error, 'not_member');

      const unlinked = await call(MEMBER_A, TENANT_A, { action: 'unlink' });
      assert.deepEqual([unlinked.ok, unlinked.link], [true, null]);
    } finally {
      await api.end();
    }
  } finally {
    await fx.close();
  }
});
