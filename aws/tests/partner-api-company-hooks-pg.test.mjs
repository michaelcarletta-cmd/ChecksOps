/**
 * The partner API's company access and alert addresses on PostgreSQL 16: the real handler (aws/functions/api/partner-api.mjs)
 * with the webhook sender (partner-webhook-sender.mjs) and the platform owner's key creation (partner-connections.mjs), as the
 * API login, on SQL 187 alone (production before SQL 209) and with SQL 209 applied. SQL 209's own rules are in
 * aws/tests/sql209-partner-company-hooks-pg.test.mjs.
 *
 * Run: node --test aws/tests/partner-api-company-hooks-pg.test.mjs (needs PostgreSQL 16).
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { EventEmitter } from 'node:events';
import { handlePartnerApiRequest } from '../functions/api/partner-api.mjs';
import { parsePartnerConnectionRequest, runPartnerConnections } from '../functions/api/partner-connections.mjs';
import { runPartnerWebhookSend } from '../functions/api/partner-webhook-sender.mjs';
import { CHECK_A, MEMBER_A, PLATFORM_OWNER, TENANT_A, TENANT_B, pgSkipReason, releaseFixture } from './helpers/release-sql-pg.mjs';
import { app as zapierApp, zapier } from './helpers/zapier-app.mjs';
import { SQL209_SCHEMA } from './helpers/sql209-partner-company-hooks-schema.mjs';

const CHECK_2 = 'c1870000-0000-4000-8000-000000000002';
const CHECK_B = 'c1870000-0000-4000-8000-00000000000b';
const SECRET = 'S'.repeat(48);
const hash = (text) => createHash('sha256').update(text, 'utf8').digest('hex');
const KEYS = { company: 'ck209A0000000001', filed: 'ck209A0000000002' };
const URL_1 = 'https://hooks.partner.example/one';

test('PostgreSQL 16: without SQL 209 every key reads what it filed and hooks are switched off; with it a company key reads its whole company, never another, and turns alerts on and off', { timeout: 600000 }, async (t) => {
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
  const fx = await releaseFixture(pg, 'pg-partner-hooks-', 48130, { extra: [...SQL209_SCHEMA] });
  try {
    const call = async (key, method, path, { body, query } = {}) => handlePartnerApiRequest({
      headers: { authorization: `Bearer cops_${KEYS[key]}_${SECRET}` },
      body: body === undefined ? undefined : JSON.stringify(body),
      queryStringParameters: query,
      requestContext: { requestId: 'pg' },
    }, path, method, { connect: () => fx.connectAs('checksops') });
    /** One call as an application user, committed. */
    const as = async (user, sql, params) => {
      const api = await fx.connectAs('checksops');
      try {
        await api.query('BEGIN');
        await api.query("SELECT set_config('request.app_user_id', $1, true)", [user]);
        const value = (await api.query(sql, params)).rows[0].r;
        await api.query('COMMIT');
        return value;
      } finally {
        await api.end();
      }
    };
    /** The platform's own route creating a key, committed only when it answers ok (as withIdentity does). */
    const createKey = async (user, companyAccess) => {
      const api = await fx.connectAs('checksops');
      const logged = console.error;
      console.error = () => {};
      try {
        await api.query('BEGIN');
        await api.query("SELECT set_config('request.app_user_id', $1, true)", [user]);
        const request = parsePartnerConnectionRequest({ action: 'create', tenant_id: TENANT_A, acting_user_id: MEMBER_A, partner: 'zapier', label: 'Route key', company_access: companyAccess });
        const result = await runPartnerConnections({ client: api, request });
        await api.query(result.ok ? 'COMMIT' : 'ROLLBACK');
        return result;
      } finally {
        console.error = logged;
        await api.end();
      }
    };
    const routeKeys = async () => (await fx.admin.query("SELECT count(*)::int AS n FROM public.partner_api_connections WHERE label = 'Route key'")).rows[0].n;
    await fx.admin.query(`UPDATE public.check_intake_items SET status = 'uploaded' WHERE id = '${CHECK_A}'`);
    await fx.admin.query(`INSERT INTO public.check_intake_items (id, tenant_id, status, detected_claim_number)
      VALUES ('${CHECK_2}', '${TENANT_A}', 'uploaded', 'CLM-2'), ('${CHECK_B}', '${TENANT_B}', 'uploaded', 'CLM-2')`);
    /** One run of the webhook sender; `status` answers each address by path. */
    const send = async (status = () => 200) => {
      const posts = [];
      const request = (options, onResponse) => {
        const req = new EventEmitter();
        req.destroy = () => {};
        req.end = (body) => {
          posts.push({ path: options.path, event: JSON.parse(body) });
          setImmediate(() => {
            const res = new EventEmitter();
            res.statusCode = status(options.path);
            res.resume = () => {};
            onResponse(res);
            res.emit('end');
            req.emit('close');
          });
        };
        return req;
      };
      const client = await fx.connectAs('checksops');
      try {
        const lookup = async () => [{ address: '93.184.216.34', family: 4 }];
        return { posts, result: await runPartnerWebhookSend({ client, signingKey: 'k'.repeat(40), deps: { lookup, request } }) };
      } finally {
        await client.end();
      }
    };
    const ids = {};
    for (const [name, keyId] of Object.entries(KEYS)) {
      const made = await as(PLATFORM_OWNER, 'SELECT public.aws_partner_api_create_connection($1, $2, $3, $4, $5, $6, NULL) AS r',
        [TENANT_A, MEMBER_A, 'zapier', name, keyId, hash(SECRET)]);
      ids[name] = made.connection_id ?? made.connection?.id ?? made.id;
      assert.ok(ids[name], JSON.stringify(made));
      await as(MEMBER_A, 'SELECT public.aws_partner_api_link_check($1, $2, $3, NULL, $4, $5) AS r', [ids[name], CHECK_A, 'CT-1', `idem-${name}`, hash('r')]);
    }
    const listed = async (key, query) => (await call(key, 'GET', '/partner/v1/checks', { query })).checks.map((c) => c.id).sort();

    // SQL 187 alone, as production is today: nothing new, no error.
    for (const key of Object.keys(KEYS)) {
      const me = await call(key, 'GET', '/partner/v1/me');
      assert.deepEqual([me.statusCode, me.connection.reads, me.company.id], [200, 'filed', TENANT_A]);
      assert.deepEqual(await listed(key), [CHECK_A]);
      assert.equal((await call(key, 'GET', `/partner/v1/checks/${CHECK_A}`)).check.external_claim_id, 'CT-1');
      assert.equal((await call(key, 'GET', `/partner/v1/checks/${CHECK_2}`)).error, 'check_not_found');
      const hook = await call(key, 'POST', '/partner/v1/hooks', { body: { url: URL_1, event_type: 'check.read' } });
      assert.deepEqual([hook.statusCode, hook.error], [503, 'hooks_unavailable']);
    }

    // The sender runs as before: these connections have no webhook address and there is no alert queue.
    const early = await send();
    assert.deepEqual([early.result.ok, early.result.hooksClaimed, early.posts], [true, 0, []]);
    // A key with company access cannot be made yet, and the attempt leaves no key behind.
    const tooEarly = await createKey(PLATFORM_OWNER, true);
    assert.deepEqual([tooEarly.ok, tooEarly.statusCode, tooEarly.error, tooEarly.api_key], [false, 503, 'company_access_unavailable', undefined]);
    assert.equal(await routeKeys(), 0);

    const owner = await fx.connectAs('checksops_admin');
    try {
      await owner.query('BEGIN');
      await owner.query(readFileSync(new URL('../workflows/sql/209_partner_company_hooks.sql', import.meta.url), 'utf8'));
      await owner.query('COMMIT');
    } finally {
      await owner.end();
    }
    await as(PLATFORM_OWNER, 'SELECT public.aws_partner_api_enable_company_scope($1) AS r', [ids.company]);

    // The company key reads both of its company's checks and never the other company's.
    assert.equal((await call('company', 'GET', '/partner/v1/me')).connection.reads, 'company');
    assert.deepEqual(await listed('company'), [CHECK_A, CHECK_2].sort());
    assert.deepEqual(await listed('company', { claim_number: 'CLM-2' }), [CHECK_2]);
    assert.deepEqual(await listed('company', { external_claim_id: 'CT-1' }), [CHECK_A]);
    assert.equal((await call('company', 'GET', `/partner/v1/checks/${CHECK_2}`)).check.external_claim_id, null);
    assert.equal((await call('company', 'GET', `/partner/v1/checks/${CHECK_B}`)).error, 'check_not_found');
    // The other key is as it was.
    assert.equal((await call('filed', 'GET', '/partner/v1/me')).connection.reads, 'filed');
    assert.deepEqual(await listed('filed'), [CHECK_A]);
    assert.equal((await call('filed', 'GET', `/partner/v1/checks/${CHECK_2}`)).error, 'check_not_found');
    assert.equal((await call('filed', 'GET', '/partner/v1/checks', { query: { claim_number: 'CLM-2' } })).error, 'company_access_required');

    // An alert: on, the same again, off, off again; another key cannot touch it.
    const on = await call('company', 'POST', '/partner/v1/hooks', { body: { url: URL_1, event_type: 'check.status_changed' } });
    assert.equal(on.statusCode, 201);
    assert.equal((await call('company', 'POST', '/partner/v1/hooks', { body: { url: URL_1, event_type: 'check.status_changed' } })).hook.id, on.hook.id);
    await fx.admin.query(`UPDATE public.check_intake_items SET status = 'approved' WHERE id IN ('${CHECK_2}', '${CHECK_B}')`);
    const waiting = async () => (await fx.admin.query('SELECT d.status, e.check_id::text AS check_id FROM public.partner_api_hook_deliveries d JOIN public.partner_api_events e ON e.id = d.event_id')).rows;
    assert.deepEqual(await waiting(), [{ status: 'pending', check_id: CHECK_2 }]);
    assert.ok((await call('company', 'GET', '/partner/v1/events')).events.some((e) => e.type === 'check.status_changed' && e.payload.check.id === CHECK_2));
    assert.equal((await call('filed', 'DELETE', `/partner/v1/hooks/${on.hook.id}`)).error, 'hook_not_found');
    for (let i = 0; i < 2; i += 1) assert.deepEqual((await call('company', 'DELETE', `/partner/v1/hooks/${on.hook.id}`)).hook, { id: on.hook.id, removed: true });
    assert.deepEqual(await waiting(), [{ status: 'cancelled', check_id: CHECK_2 }]);

    // The sender: each alert goes to its own address once; one that failed waits for its retry; a 410 removes the address.
    const hooks = {};
    for (const name of ['good', 'down', 'gone']) {
      hooks[name] = (await call('company', 'POST', '/partner/v1/hooks', { body: { url: `https://hooks.partner.example/${name}`, event_type: 'check.status_changed' } })).hook.id;
    }
    await fx.admin.query(`UPDATE public.check_intake_items SET status = 'rejected' WHERE id IN ('${CHECK_2}', '${CHECK_B}')`);
    const answers = { '/good': 200, '/down': 500, '/gone': 410 };
    const run = await send((path) => answers[path]);
    assert.deepEqual([run.result.ok, run.result.hooksClaimed, run.result.delivered, run.result.retry, run.result.failed], [true, 3, 1, 1, 1], JSON.stringify(run.result));
    assert.deepEqual(run.posts.map((p) => p.path).sort(), ['/down', '/gone', '/good']);
    assert.ok(run.posts.every((p) => p.event.type === 'check.status_changed' && p.event.payload.check.id === CHECK_2));
    const states = async () => Object.fromEntries((await fx.admin.query(`SELECT h.url, h.status AS hook, d.status, d.attempts FROM public.partner_api_hooks h
      JOIN public.partner_api_hook_deliveries d ON d.hook_id = h.id WHERE h.id = ANY($1::uuid[])`, [Object.values(hooks)])).rows
      .map((row) => [new URL(row.url).pathname, [row.hook, row.status, row.attempts]]));
    assert.deepEqual(await states(), { '/good': ['active', 'delivered', 1], '/down': ['active', 'pending', 1], '/gone': ['removed', 'failed', 1] });
    assert.deepEqual((await send()).posts, []);
    await fx.admin.query("UPDATE public.partner_api_hook_deliveries SET next_attempt_at = now() WHERE status = 'pending'");
    const retried = await send();
    assert.deepEqual(retried.posts.map((p) => p.path), ['/down']);
    assert.deepEqual((await states())['/down'], ['active', 'delivered', 2]);

    // Keys made through the platform owner's route: with company access, without it, and refused for anyone else.
    const refused = await createKey(MEMBER_A, true);
    assert.deepEqual([refused.statusCode, refused.error, await routeKeys()], [403, 'not_authorized', 0]);
    for (const [companyAccess, reads, checks] of [[true, 'company', 2], [false, 'filed', 0]]) {
      const made = await createKey(PLATFORM_OWNER, companyAccess);
      assert.deepEqual([made.ok, made.statusCode, made.connection.company_access], [true, 201, companyAccess], JSON.stringify(made));
      const get = (path) => handlePartnerApiRequest({ headers: { authorization: `Bearer ${made.api_key}` }, requestContext: { requestId: 'pg' } }, path, 'GET', { connect: () => fx.connectAs('checksops') });
      const me = await get('/partner/v1/me');
      assert.deepEqual([me.connection.reads, me.company.id], [reads, TENANT_A], JSON.stringify(me));
      const seen = (await get('/partner/v1/checks')).checks.map((check) => check.id);
      assert.equal(seen.length, checks);
      assert.equal(seen.includes(CHECK_B), false);
    }
    assert.equal(await routeKeys(), 2);

    // The Zapier app (integrations/zapier), from connecting to a Zap turned off, with a key from the platform's own route.
    const zapKey = (await createKey(PLATFORM_OWNER, true)).api_key;
    const zap = zapier(zapKey, ({ method, path, headers, query, body }) => handlePartnerApiRequest(
      { headers, body, queryStringParameters: query, requestContext: { requestId: 'pg' } }, path, method, { connect: () => fx.connectAs('checksops') }));
    assert.equal((await zapierApp.authentication.test(zap.z, zap.bundle())).company_id, TENANT_A);
    const statusChanged = zapierApp.triggers.check_status_changed.operation;
    assert.deepEqual((await statusChanged.performList(zap.z, zap.bundle())).map((item) => item.check_id).sort(), [CHECK_A, CHECK_2].sort());
    const subscribeData = await statusChanged.performSubscribe(zap.z, zap.bundle({ targetUrl: 'https://hooks.zapier.example/zap' }));
    await fx.admin.query(`UPDATE public.check_intake_items SET status = 'approved' WHERE id IN ('${CHECK_2}', '${CHECK_B}')`);
    const items = (await send()).posts.filter((post) => post.path === '/zap').flatMap((post) => statusChanged.perform(zap.z, { cleanedRequest: post.event }));
    assert.deepEqual(items.map((item) => [item.check_id, item.previous_status, item.status, item.claim_number]), [[CHECK_2, 'rejected', 'approved', 'CLM-2']]);
    assert.deepEqual(await statusChanged.performUnsubscribe(zap.z, zap.bundle({ subscribeData })), subscribeData);
    assert.deepEqual(await statusChanged.performUnsubscribe(zap.z, zap.bundle({ subscribeData })), subscribeData);
    await fx.admin.query(`UPDATE public.check_intake_items SET status = 'rejected' WHERE id = '${CHECK_2}'`);
    assert.deepEqual((await send()).posts.filter((post) => post.path === '/zap'), []);
  } finally {
    await fx.close();
  }
});
