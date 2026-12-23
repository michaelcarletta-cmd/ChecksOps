/**
 * The partner API's company access and alert addresses on PostgreSQL 16: the real handler (aws/functions/api/partner-api.mjs)
 * as the API login, on SQL 187 alone (production before SQL 209) and with SQL 209 applied. SQL 209's own rules are in
 * aws/tests/sql209-partner-company-hooks-pg.test.mjs.
 *
 * Run: node --test aws/tests/partner-api-company-hooks-pg.test.mjs (needs PostgreSQL 16).
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { handlePartnerApiRequest } from '../functions/api/partner-api.mjs';
import { CHECK_A, MEMBER_A, PLATFORM_OWNER, TENANT_A, TENANT_B, pgSkipReason, releaseFixture } from './helpers/release-sql-pg.mjs';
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
    await fx.admin.query(`UPDATE public.check_intake_items SET status = 'uploaded' WHERE id = '${CHECK_A}'`);
    await fx.admin.query(`INSERT INTO public.check_intake_items (id, tenant_id, status, detected_claim_number)
      VALUES ('${CHECK_2}', '${TENANT_A}', 'uploaded', 'CLM-2'), ('${CHECK_B}', '${TENANT_B}', 'uploaded', 'CLM-2')`);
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
  } finally {
    await fx.close();
  }
});
