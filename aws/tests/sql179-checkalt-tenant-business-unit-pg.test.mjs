/**
 * SQL 179 (aws/workflows/sql/179_checkalt_tenant_business_unit.sql) on PostgreSQL 16, run as a non-superuser owner
 * (checksops_admin, production's admin login) on public.checkalt_tenant_accounts as the Supabase migration and the AWS
 * RLS set leave it: RLS on, aws_select_checkalt_tenant_accounts (members of the tenant), aws_write_checkalt_tenant_accounts
 * (FOR ALL, platform owner, SQL 90) and no table INSERT/UPDATE grant. The API is simulated as it runs: the checksops
 * login (a member of authenticated) with request.app_user_id set for the transaction.
 *
 * Owner 2026-12-04: "Under each individual tenant go to integrations and add areas for FI Key, busUnitID, busUnitName."
 * and "start the migration PR".
 *
 *   - the two nullable text columns and their checks are added, null on every existing row, and nothing else changes;
 *   - the platform owner sets, changes and clears them on a registered tenant; a missing key leaves the column as it is;
 *     the registration fields, enabled, registered_at and auto_approve_* are untouched; the result never carries the
 *     deposit account number;
 *   - refused: a tenant member, no signed-in user (42501); an unknown key (22023 invalid_field); a bad id or name
 *     (22023 invalid_value); a tenant with no Check Alt account (P0002); a direct UPDATE by the API (no grant);
 *   - members of the tenant read the new columns through the existing SELECT policy; another tenant's member does not;
 *   - the file run again is a no-op; it refuses (55000) a column of another shape, a missing prerequisite and a function
 *     of its name with another signature, changing nothing.
 *
 * Run: node --test aws/tests/sql179-checkalt-tenant-business-unit-pg.test.mjs (needs PostgreSQL 16; as root the PG
 * helpers run the server as the ubuntu account).
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { pgSkipReason, startPg } from './helpers/stakeholder-policies-pg.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '../..');
const TEXT = fs.readFileSync(path.join(ROOT, 'aws/workflows/sql/179_checkalt_tenant_business_unit.sql'), 'utf8');
const SETTER = 'public.aws_platform_owner_set_checkalt_business_unit';

const uuid = (n) => `17900000-0000-4000-8000-${String(n).padStart(12, '0')}`;
// Tenants: A and B have Check Alt accounts; C has none.
const [A, B, C] = [1, 2, 3].map((n) => uuid(n));
// Users: the platform owner, a member of A, a member of B.
const [OWNER, UA, UB] = [11, 12, 13].map((n) => uuid(n));

/** The table and helpers SQL 179 reads, as the Supabase migration, aws/rls 12, 24 and 26 and SQL 90 and 137 leave them. */
const SCHEMA = `
CREATE ROLE checksops_admin LOGIN NOSUPERUSER NOBYPASSRLS;
CREATE ROLE authenticated NOLOGIN;
CREATE ROLE checksops LOGIN NOSUPERUSER NOBYPASSRLS INHERIT IN ROLE authenticated;
GRANT USAGE, CREATE ON SCHEMA public TO checksops_admin;
GRANT USAGE ON SCHEMA public TO checksops, authenticated;
CREATE SCHEMA auth;
GRANT USAGE ON SCHEMA auth TO checksops, authenticated, checksops_admin;
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE
  AS $$ SELECT nullif(current_setting('request.app_user_id', true), '')::uuid $$;
SET ROLE checksops_admin;
CREATE TABLE public.tenants (id uuid PRIMARY KEY, name text NOT NULL);
CREATE TABLE public.tenant_users (user_id uuid NOT NULL, tenant_id uuid NOT NULL);
CREATE TABLE public.platform_owner_ids (user_id uuid PRIMARY KEY);
CREATE FUNCTION public.is_platform_owner() RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = public SET row_security = off
  AS $$ SELECT EXISTS (SELECT 1 FROM public.platform_owner_ids o WHERE o.user_id = auth.uid()) $$;
CREATE FUNCTION public.aws_can_access_tenant(_tenant_id uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = public SET row_security = off
  AS $$ SELECT EXISTS (SELECT 1 FROM public.tenant_users tu WHERE tu.user_id = auth.uid() AND tu.tenant_id = _tenant_id) $$;
CREATE FUNCTION public.update_updated_at_column() RETURNS trigger LANGUAGE plpgsql
  AS $$ BEGIN NEW.updated_at = now(); RETURN NEW; END $$;
CREATE TABLE public.checkalt_tenant_accounts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  sso_user_id text NOT NULL,
  deposit_account_number text NOT NULL,
  first_name text NOT NULL,
  last_name text NOT NULL,
  email text NOT NULL,
  enabled boolean NOT NULL DEFAULT true,
  registered_at timestamptz,
  last_register_payload jsonb,
  auto_approve_enabled boolean NOT NULL DEFAULT false,
  auto_approve_max_cents integer,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT checkalt_tenant_accounts_tenant_uq UNIQUE (tenant_id));
CREATE INDEX idx_checkalt_tenant_accounts_tenant ON public.checkalt_tenant_accounts (tenant_id);
CREATE TRIGGER update_checkalt_tenant_accounts_updated_at BEFORE UPDATE ON public.checkalt_tenant_accounts
  FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();
ALTER TABLE public.checkalt_tenant_accounts ENABLE ROW LEVEL SECURITY;
CREATE POLICY aws_select_checkalt_tenant_accounts ON public.checkalt_tenant_accounts FOR SELECT TO authenticated
  USING (public.aws_can_access_tenant(tenant_id));
CREATE POLICY aws_write_checkalt_tenant_accounts ON public.checkalt_tenant_accounts FOR ALL TO authenticated
  USING (COALESCE(public.is_platform_owner(), false)) WITH CHECK (COALESCE(public.is_platform_owner(), false));
GRANT SELECT ON public.checkalt_tenant_accounts TO authenticated;
RESET ROLE;
INSERT INTO public.tenants (id, name) VALUES ('${A}', 'A'), ('${B}', 'B'), ('${C}', 'C');
INSERT INTO public.tenant_users (user_id, tenant_id) VALUES ('${UA}', '${A}'), ('${UB}', '${B}');
INSERT INTO public.platform_owner_ids (user_id) VALUES ('${OWNER}');
INSERT INTO public.checkalt_tenant_accounts
  (tenant_id, sso_user_id, deposit_account_number, first_name, last_name, email, enabled, registered_at, last_register_payload,
   auto_approve_enabled, auto_approve_max_cents, updated_at) VALUES
  ('${A}', 'owner-sso', '123456789', 'Pat', 'Owner', 'owner@example.com', true, '2026-11-01T00:00:00Z', '{"sso_key":"owner-sso"}',
   true, 50000, '2026-11-01T00:00:00Z'),
  ('${B}', 'owner-sso', '987654321', 'Pat', 'Owner', 'owner@example.com', true, '2026-11-02T00:00:00Z', NULL,
   false, NULL, '2026-11-02T00:00:00Z');
`;

const COLUMNS_SQL = `SELECT a.attname, format_type(a.atttypid, a.atttypmod) AS type, a.attnotnull, a.atthasdef
  FROM pg_catalog.pg_attribute a WHERE a.attrelid = 'public.checkalt_tenant_accounts'::regclass AND a.attnum > 0
   AND NOT a.attisdropped ORDER BY a.attnum`;
const CONSTRAINTS_SQL = `SELECT conname, pg_catalog.pg_get_constraintdef(oid) AS def FROM pg_catalog.pg_constraint
  WHERE conrelid = 'public.checkalt_tenant_accounts'::regclass ORDER BY conname`;
/** Everything else the file must not change. */
const UNTOUCHED_SQL = `SELECT c.relname, c.relacl::text AS acl, c.relrowsecurity, c.relforcerowsecurity,
       (SELECT count(*) FROM pg_catalog.pg_trigger t WHERE t.tgrelid = c.oid) AS triggers,
       (SELECT count(*) FROM pg_catalog.pg_index i WHERE i.indrelid = c.oid) AS indexes,
       (SELECT array_agg(p.polname::text || ':' || p.polcmd::text ORDER BY p.polname) FROM pg_catalog.pg_policy p WHERE p.polrelid = c.oid) AS policies
  FROM pg_catalog.pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relkind = 'r' ORDER BY c.relname`;
const FUNCTIONS_SQL = `SELECT p.oid::regprocedure::text AS sig, p.prosecdef, p.provolatile, p.proconfig, p.proacl::text AS acl,
       md5(p.prosrc) AS src
  FROM pg_catalog.pg_proc p WHERE p.pronamespace = 'public'::regnamespace ORDER BY 1`;
const ROWS_SQL = `SELECT tenant_id, sso_user_id, deposit_account_number, first_name, last_name, email, enabled, registered_at,
       last_register_payload, auto_approve_enabled, auto_approve_max_cents, bus_unit_id, bus_unit_name
  FROM public.checkalt_tenant_accounts ORDER BY tenant_id`;
const REGISTRATION_SQL = `SELECT tenant_id, sso_user_id, deposit_account_number, first_name, last_name, email, enabled,
       registered_at, last_register_payload, auto_approve_enabled, auto_approve_max_cents
  FROM public.checkalt_tenant_accounts ORDER BY tenant_id`;

async function withPg(t, prefix, port, fn) {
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
  const server = startPg(prefix, port);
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
    await fn({ superuser, connectAs });
  } finally {
    for (const client of clients) await client.end().catch(() => {});
    server.stop();
  }
}

/** The file as the owner; returns the error or null. */
const runFile = async (owner) => {
  try {
    await owner.query(TEXT);
    return null;
  } catch (error) {
    return error;
  }
};

/** One statement as the API runs it: the checksops login, request.app_user_id set for the transaction. */
const asUser = async (api, user, sql, params = []) => {
  await api.query('BEGIN');
  try {
    if (user) await api.query("SELECT set_config('request.app_user_id', $1, true)", [user]);
    const result = await api.query(sql, params);
    await api.query('COMMIT');
    return result;
  } catch (error) {
    await api.query('ROLLBACK');
    throw error;
  }
};
const setUnit = async (api, user, tenant, values) =>
  (await asUser(api, user, `SELECT ${SETTER}($1::uuid, $2::jsonb) AS r`, [tenant, JSON.stringify(values)])).rows[0].r;
const refused = (code, message, detail) => (e) =>
  e.code === code && e.message === message && (detail === undefined || e.detail === detail);

test('SQL 179: the platform owner sets a tenant\'s Check Alt business unit; everything else is refused or unchanged', async (t) => {
  await withPg(t, 'sql179-pg-', 48000, async ({ superuser, connectAs }) => {
    const owner = await connectAs('checksops_admin');
    const api = await connectAs('checksops');

    const columnsBefore = (await superuser.query(COLUMNS_SQL)).rows;
    const constraintsBefore = (await superuser.query(CONSTRAINTS_SQL)).rows;
    const untouchedBefore = (await superuser.query(UNTOUCHED_SQL)).rows;
    const functionsBefore = (await superuser.query(FUNCTIONS_SQL)).rows;
    const registrationBefore = (await superuser.query(REGISTRATION_SQL)).rows;
    assert.equal(await runFile(owner), null);

    // Two nullable text columns, no default, at the end; null on every existing row.
    const columnsAfter = (await superuser.query(COLUMNS_SQL)).rows;
    assert.deepEqual(columnsAfter.slice(0, columnsBefore.length), columnsBefore);
    assert.deepEqual(columnsAfter.slice(columnsBefore.length), [
      { attname: 'bus_unit_id', type: 'text', attnotnull: false, atthasdef: false },
      { attname: 'bus_unit_name', type: 'text', attnotnull: false, atthasdef: false },
    ]);
    assert.deepEqual((await superuser.query('SELECT bus_unit_id, bus_unit_name FROM public.checkalt_tenant_accounts')).rows,
      [{ bus_unit_id: null, bus_unit_name: null }, { bus_unit_id: null, bus_unit_name: null }]);
    const constraintsAfter = (await superuser.query(CONSTRAINTS_SQL)).rows;
    assert.deepEqual(constraintsAfter.filter((c) => !/_bus_unit_/.test(c.conname)), constraintsBefore);
    assert.deepEqual(constraintsAfter.filter((c) => /_bus_unit_/.test(c.conname)).map((c) => c.conname),
      ['checkalt_tenant_accounts_bus_unit_id_valid', 'checkalt_tenant_accounts_bus_unit_name_valid']);
    assert.deepEqual((await superuser.query(UNTOUCHED_SQL)).rows, untouchedBefore);
    // One new function; the others are unchanged.
    const functionsAfter = (await superuser.query(FUNCTIONS_SQL)).rows;
    const added = functionsAfter.filter((f) => !functionsBefore.some((b) => b.sig === f.sig));
    assert.deepEqual(functionsAfter.filter((f) => functionsBefore.some((b) => b.sig === f.sig)), functionsBefore);
    assert.deepEqual(added.map((f) => [f.sig, f.prosecdef, f.provolatile, f.proconfig]), [[
      'aws_platform_owner_set_checkalt_business_unit(uuid,jsonb)', true, 'v', ['search_path=public, pg_temp', 'row_security=off'],
    ]]);
    assert.match(added[0].acl, /checksops=X/);
    assert.match(added[0].acl, /authenticated=X/);
    assert.doesNotMatch(added[0].acl, /(^|[{,])=X/, 'PUBLIC has no EXECUTE');
    assert.match((await superuser.query(
      `SELECT obj_description('${SETTER}(uuid,jsonb)'::regprocedure, 'pg_proc') AS d`)).rows[0].d, /^SQL 179: /);

    // The platform owner sets both (a number id is accepted), changes one, clears one.
    let result = await setUnit(api, OWNER, A, { bus_unit_id: 207841, bus_unit_name: '  Freedom Adjustment  ' });
    assert.deepEqual([result.ok, result.tenant_id, result.bus_unit_id, result.bus_unit_name], [true, A, '207841', 'Freedom Adjustment']);
    assert.equal(JSON.stringify(result).includes('123456789'), false, 'never the account number');
    assert.ok(new Date(result.updated_at) > new Date('2026-11-02T00:00:00Z'));
    result = await setUnit(api, OWNER, A, { bus_unit_id: '0012' });
    assert.deepEqual([result.bus_unit_id, result.bus_unit_name], ['0012', 'Freedom Adjustment']);
    result = await setUnit(api, OWNER, A, { bus_unit_name: '' });
    assert.deepEqual([result.bus_unit_id, result.bus_unit_name], ['0012', null]);
    result = await setUnit(api, OWNER, B, { bus_unit_id: '999', bus_unit_name: 'Second Co' });
    result = await setUnit(api, OWNER, A, { bus_unit_id: null, bus_unit_name: 'Freedom' });
    assert.deepEqual([result.bus_unit_id, result.bus_unit_name], [null, 'Freedom']);
    assert.deepEqual(await setUnit(api, OWNER, A, {}).then((r) => [r.bus_unit_id, r.bus_unit_name]), [null, 'Freedom']);
    // Nothing else on either row moved.
    assert.deepEqual((await superuser.query(REGISTRATION_SQL)).rows, registrationBefore);

    // Refused, changing nothing.
    const rowsBefore = (await superuser.query(ROWS_SQL)).rows;
    for (const [label, user, tenant, values, check] of [
      ['a tenant member', UA, A, { bus_unit_id: '1' }, refused('42501', 'not_authorized')],
      ['another tenant\'s member', UB, A, { bus_unit_id: '1' }, refused('42501', 'not_authorized')],
      ['no signed-in user', null, A, { bus_unit_id: '1' }, refused('42501', 'not_authorized')],
      ['an unknown key', OWNER, A, { bus_unit_id: '1', fi_key: 'x' }, refused('22023', 'invalid_field', 'fi_key')],
      ['a registration field', OWNER, A, { deposit_account_number: '111111111' }, refused('22023', 'invalid_field', 'deposit_account_number')],
      ['letters in the id', OWNER, A, { bus_unit_id: '20784A' }, refused('22023', 'invalid_value', 'bus_unit_id')],
      ['19 digits', OWNER, A, { bus_unit_id: '1234567890123456789' }, refused('22023', 'invalid_value', 'bus_unit_id')],
      ['a negative number', OWNER, A, { bus_unit_id: -5 }, refused('22023', 'invalid_value', 'bus_unit_id')],
      ['a fraction', OWNER, A, { bus_unit_id: 1.5 }, refused('22023', 'invalid_value', 'bus_unit_id')],
      ['a boolean id', OWNER, A, { bus_unit_id: true }, refused('22023', 'invalid_value', 'bus_unit_id')],
      ['a 201-character name', OWNER, A, { bus_unit_name: 'x'.repeat(201) }, refused('22023', 'invalid_value', 'bus_unit_name')],
      ['a control character', OWNER, A, { bus_unit_name: 'a\u0007b' }, refused('22023', 'invalid_value', 'bus_unit_name')],
      ['a number name', OWNER, A, { bus_unit_name: 5 }, refused('22023', 'invalid_value', 'bus_unit_name')],
      ['no Check Alt account', OWNER, C, { bus_unit_id: '1' }, refused('P0002', 'not_found')],
      ['a tenant that does not exist', OWNER, uuid(99), { bus_unit_id: '1' }, refused('P0002', 'not_found')],
    ]) {
      await assert.rejects(setUnit(api, user, tenant, values), check, label);
    }
    await assert.rejects(asUser(api, OWNER, `SELECT ${SETTER}($1::uuid, '[]'::jsonb)`, [A]), refused('22023', 'missing_required_field'));
    await assert.rejects(asUser(api, OWNER, `SELECT ${SETTER}(NULL, '{}'::jsonb)`), refused('22023', 'missing_required_field'));
    // No table UPDATE grant: the API cannot write the columns directly, even as the platform owner.
    await assert.rejects(asUser(api, OWNER, `UPDATE public.checkalt_tenant_accounts SET bus_unit_id = '1'`), (e) => e.code === '42501');
    // The table's checks hold for any writer.
    await assert.rejects(superuser.query(`UPDATE public.checkalt_tenant_accounts SET bus_unit_id = 'abc'`), (e) => e.code === '23514');
    await assert.rejects(superuser.query(`UPDATE public.checkalt_tenant_accounts SET bus_unit_name = ' padded'`), (e) => e.code === '23514');
    assert.deepEqual((await superuser.query(ROWS_SQL)).rows, rowsBefore);

    // Reading: A's member reads A's business unit through the existing policy; B's member does not see A's row.
    assert.deepEqual((await asUser(api, UA, 'SELECT tenant_id, bus_unit_id, bus_unit_name FROM public.checkalt_tenant_accounts')).rows,
      [{ tenant_id: A, bus_unit_id: null, bus_unit_name: 'Freedom' }]);
    assert.deepEqual((await asUser(api, UB, 'SELECT tenant_id, bus_unit_id, bus_unit_name FROM public.checkalt_tenant_accounts')).rows,
      [{ tenant_id: B, bus_unit_id: '999', bus_unit_name: 'Second Co' }]);

    // Run again: a no-op that keeps the values.
    assert.equal(await runFile(owner), null);
    assert.deepEqual((await superuser.query(COLUMNS_SQL)).rows, columnsAfter);
    assert.deepEqual((await superuser.query(CONSTRAINTS_SQL)).rows, constraintsAfter);
    assert.deepEqual((await superuser.query(UNTOUCHED_SQL)).rows, untouchedBefore);
    assert.deepEqual((await superuser.query(FUNCTIONS_SQL)).rows, functionsAfter);
    assert.deepEqual((await superuser.query(ROWS_SQL)).rows, rowsBefore);
  });
});

test('SQL 179 refuses a column or function of another shape and a missing prerequisite, changing nothing', async (t) => {
  await withPg(t, 'sql179-pg-refuse-', 48100, async ({ superuser, connectAs }) => {
    const owner = await connectAs('checksops_admin');
    const unchanged = async (label, expectedMessage) => {
      const before = [(await superuser.query(COLUMNS_SQL)).rows, (await superuser.query(CONSTRAINTS_SQL)).rows,
        (await superuser.query(FUNCTIONS_SQL)).rows];
      const error = await runFile(owner);
      assert.equal(error?.code, '55000', label);
      if (typeof expectedMessage === 'string') assert.equal(error.message, expectedMessage, label);
      else assert.match(error.message, expectedMessage, label);
      assert.deepEqual([(await superuser.query(COLUMNS_SQL)).rows, (await superuser.query(CONSTRAINTS_SQL)).rows,
        (await superuser.query(FUNCTIONS_SQL)).rows], before, label);
    };

    // A column of this name that is not nullable text.
    await superuser.query('ALTER TABLE public.checkalt_tenant_accounts ADD COLUMN bus_unit_id bigint');
    await unchanged('bigint bus_unit_id', /^sql179_unexpected_column: public\.checkalt_tenant_accounts\.bus_unit_id is bigint NULL/);
    await superuser.query('ALTER TABLE public.checkalt_tenant_accounts DROP COLUMN bus_unit_id');
    await superuser.query(`ALTER TABLE public.checkalt_tenant_accounts ADD COLUMN bus_unit_name text NOT NULL DEFAULT 'x'`);
    await unchanged('NOT NULL bus_unit_name', /^sql179_unexpected_column: public\.checkalt_tenant_accounts\.bus_unit_name is text NOT NULL/);
    await superuser.query('ALTER TABLE public.checkalt_tenant_accounts DROP COLUMN bus_unit_name');

    // A function of this name with another signature.
    await superuser.query(`CREATE FUNCTION ${SETTER}(_tenant_id uuid) RETURNS jsonb LANGUAGE sql AS $$ SELECT '{}'::jsonb $$`);
    await unchanged('another signature', /^sql179_unexpected_constraint: public\.aws_platform_owner_set_checkalt_business_unit exists/);
    await superuser.query(`DROP FUNCTION ${SETTER}(uuid)`);

    // Missing prerequisites, listed together.
    const refusal = async (expected) => unchanged(expected, `sql179_prerequisite_missing: ${expected}`);
    await superuser.query('ALTER TABLE public.checkalt_tenant_accounts DISABLE ROW LEVEL SECURITY');
    await refusal('row level security on public.checkalt_tenant_accounts');
    await superuser.query('ALTER TABLE public.checkalt_tenant_accounts ENABLE ROW LEVEL SECURITY');
    await superuser.query('DROP INDEX public.idx_checkalt_tenant_accounts_tenant');
    await superuser.query('ALTER TABLE public.checkalt_tenant_accounts DROP CONSTRAINT checkalt_tenant_accounts_tenant_uq');
    await refusal('a unique index on public.checkalt_tenant_accounts.tenant_id');
    await superuser.query('ALTER TABLE public.checkalt_tenant_accounts ADD CONSTRAINT checkalt_tenant_accounts_tenant_uq UNIQUE (tenant_id)');
    await superuser.query('DROP FUNCTION public.is_platform_owner() CASCADE');
    await refusal('public.is_platform_owner()');
    await superuser.query('DROP TABLE public.checkalt_tenant_accounts');
    const error = await runFile(owner);
    assert.equal(error?.code, '55000');
    assert.equal(error.message, 'sql179_prerequisite_missing: public.checkalt_tenant_accounts, public.is_platform_owner()');
    assert.equal((await superuser.query(`SELECT to_regprocedure('${SETTER}(uuid,jsonb)') AS f`)).rows[0].f, null);
  });
});
