/**
 * SQL 208 (aws/workflows/sql/208_tenant_payment_provider.sql) on PostgreSQL 16, applied by a non-superuser owner and
 * used as the API does: the checksops login with request.app_user_id set for the transaction.
 *
 * Run: node --test aws/tests/sql208-tenant-payment-provider-pg.test.mjs (needs PostgreSQL 16)
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { pgSkipReason, startPg } from './helpers/stakeholder-policies-pg.mjs';
import { A, B, C, OWNER, SCHEMA, UA, UB, uuid } from './helpers/sql179-checkalt-tenant-business-unit-schema.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '../..');
const TEXT = fs.readFileSync(path.join(ROOT, 'aws/workflows/sql/208_tenant_payment_provider.sql'), 'utf8');
/** SQL 179's test schema plus the two objects only this file reads. */
const EXTRA = `SET ROLE checksops_admin;
CREATE FUNCTION public.aws_is_cross_tenant_reader() RETURNS boolean LANGUAGE sql STABLE SET search_path = public
  AS $$ SELECT COALESCE(public.is_platform_owner(), false) $$;
CREATE TABLE public.audit_logs (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid, action text NOT NULL,
  record_type text NOT NULL, record_id text, old_values jsonb, new_values jsonb, metadata jsonb,
  created_at timestamptz NOT NULL DEFAULT now());
ALTER TABLE public.audit_logs ENABLE ROW LEVEL SECURITY;
RESET ROLE;`;

async function withPg(t, port, fn) {
  const reason = pgSkipReason();
  if (reason) { t.skip(reason); return; }
  const pg = (await import('pg')).default;
  const server = startPg('sql208-pg-', port);
  const clients = [];
  const connectAs = async (user) => {
    const client = new pg.Client({ host: server.host, port: server.port, user, database: 'postgres' });
    await client.connect();
    clients.push(client);
    return client;
  };
  try {
    const superuser = await connectAs('ubuntu');
    await superuser.query(SCHEMA);
    await superuser.query(EXTRA);
    await fn({ superuser, connectAs, owner: await connectAs('checksops_admin') });
  } finally {
    for (const client of clients) await client.end().catch(() => {});
    server.stop();
  }
}

const asUser = async (api, user, sql, params = []) => {
  await api.query('BEGIN');
  try {
    if (user) await api.query("SELECT set_config('request.app_user_id', $1, true)", [user]);
    const result = await api.query(sql, params);
    await api.query('COMMIT');
    return result.rows;
  } catch (error) {
    await api.query('ROLLBACK');
    throw error;
  }
};
const set = async (api, user, tenant, provider) =>
  (await asUser(api, user, 'SELECT public.aws_platform_owner_set_tenant_payment_provider($1, $2) AS r', [tenant, provider]))[0].r;
const get = async (api, user, tenant) =>
  (await asUser(api, user, 'SELECT public.aws_tenant_payment_provider($1) AS p', [tenant]))[0].p;
const refused = (code, message) => (e) => e.code === code && e.message.startsWith(message);

test('SQL 208: every company starts on Moov and only the platform owner can change that', async (t) => {
  await withPg(t, 48310, async ({ superuser, connectAs, owner }) => {
    await owner.query(TEXT);
    const api = await connectAs('checksops');
    const audit = async () => (await superuser.query(
      'SELECT user_id, action, record_id, old_values, new_values FROM public.audit_logs ORDER BY created_at')).rows;

    // Applying the file chooses nothing.
    assert.equal((await superuser.query('SELECT count(*)::int AS n FROM public.tenant_payment_providers')).rows[0].n, 0);
    for (const tenant of [A, B, C]) assert.equal(await get(api, null, tenant), 'moov');
    assert.equal(await get(api, OWNER, uuid(999)), null);

    // A member, and nobody at all, are refused.
    for (const user of [UA, null]) await assert.rejects(set(api, user, A, 'modern_treasury'), refused('42501', 'not_authorized'));
    // The owner's bad input is refused.
    for (const bad of ['Moov', 'mercury', '', null]) await assert.rejects(set(api, OWNER, A, bad), refused('22023', 'invalid_value'));
    await assert.rejects(set(api, OWNER, null, 'moov'), refused('22023', 'invalid_value'));
    await assert.rejects(set(api, OWNER, uuid(999), 'modern_treasury'), refused('P0002', 'not_found'));
    // The value it already has writes nothing.
    assert.equal((await set(api, OWNER, A, 'moov')).changed, false);
    assert.deepEqual(await audit(), []);

    // One company moves; the others do not.
    assert.deepEqual(await set(api, OWNER, A, 'modern_treasury'),
      { ok: true, tenant_id: A, provider: 'modern_treasury', previous_provider: 'moov', changed: true });
    assert.equal(await get(api, UA, A), 'modern_treasury');
    assert.equal(await get(api, UB, B), 'moov');
    // A reader the policy hides the row from is still told the truth, never a default.
    assert.equal(await get(api, UB, A), 'modern_treasury');
    // And back.
    assert.equal((await set(api, OWNER, A, 'moov')).previous_provider, 'modern_treasury');
    assert.equal(await get(api, UA, A), 'moov');
    assert.deepEqual(await audit(), [
      { user_id: OWNER, action: 'tenant_payment_provider.set', record_id: A, old_values: { provider: 'moov' }, new_values: { provider: 'modern_treasury' } },
      { user_id: OWNER, action: 'tenant_payment_provider.set', record_id: A, old_values: { provider: 'modern_treasury' }, new_values: { provider: 'moov' } },
    ]);

    // Direct reads follow the policy; nobody writes the table directly, the platform owner included.
    const rows = 'SELECT tenant_id FROM public.tenant_payment_providers';
    assert.deepEqual(await asUser(api, UA, rows), [{ tenant_id: A }]);
    assert.deepEqual(await asUser(api, UB, rows), []);
    assert.deepEqual(await asUser(api, OWNER, rows), [{ tenant_id: A }]);
    for (const sql of [`INSERT INTO public.tenant_payment_providers (tenant_id, provider) VALUES ('${B}', 'moov')`,
      "UPDATE public.tenant_payment_providers SET provider = 'modern_treasury'", 'DELETE FROM public.tenant_payment_providers']) {
      await assert.rejects(asUser(api, OWNER, sql), refused('42501', 'permission denied'));
    }

    // If the audit row cannot be written, the choice is not changed either.
    await superuser.query("ALTER TABLE public.audit_logs ADD CONSTRAINT no_more CHECK (action <> 'tenant_payment_provider.set') NOT VALID");
    await assert.rejects(set(api, OWNER, A, 'modern_treasury'), (e) => e.code === '23514');
    assert.equal(await get(api, OWNER, A), 'moov');

    // Running the file again keeps the choice; deleting the company removes it.
    await superuser.query('ALTER TABLE public.audit_logs DROP CONSTRAINT no_more');
    await set(api, OWNER, B, 'modern_treasury');
    await owner.query(TEXT);
    assert.equal(await get(api, OWNER, B), 'modern_treasury');
    await superuser.query('DELETE FROM public.tenants WHERE id = $1', [B]);
    assert.equal(await get(api, OWNER, B), null);
  });
});

test('SQL 208 refuses a database it does not recognize, changing nothing', async (t) => {
  await withPg(t, 48330, async ({ superuser, owner }) => {
    const exists = async () => (await superuser.query(
      "SELECT to_regprocedure('public.aws_tenant_payment_provider(uuid)') IS NOT NULL AS x")).rows[0].x;
    const cases = [
      ['ALTER TABLE public.audit_logs RENAME COLUMN old_values TO was', 'ALTER TABLE public.audit_logs RENAME COLUMN was TO old_values', 'sql208_prerequisite_missing'],
      ['ALTER TABLE public.audit_logs FORCE ROW LEVEL SECURITY', 'ALTER TABLE public.audit_logs NO FORCE ROW LEVEL SECURITY', 'sql208_definer_cannot_write'],
      ['CREATE TABLE public.tenant_payment_providers (tenant_id uuid, provider integer)', 'DROP TABLE public.tenant_payment_providers', 'sql208_unexpected_table'],
      ["CREATE FUNCTION public.aws_tenant_payment_provider(text) RETURNS text LANGUAGE sql AS $$ SELECT 'x' $$", 'DROP FUNCTION public.aws_tenant_payment_provider(text)', 'sql208_unexpected_function'],
    ];
    for (const [before, after, message] of cases) {
      await superuser.query(before);
      await assert.rejects(owner.query(TEXT), refused('55000', message));
      assert.equal(await exists(), false);
      await superuser.query(after);
    }
    await owner.query(TEXT);
    assert.equal(await exists(), true);
  });
});
