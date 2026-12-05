/**
 * SQL 182 (aws/workflows/sql/182_claim_settlements_supplement_expected.sql) on PostgreSQL 16, run as a non-superuser
 * owner (checksops_admin, production's admin login) on public.claim_settlements with RLS on and table-level grants to
 * checksops and authenticated.
 *
 * Owner 2026-12-05, "Option 1": add the column SQL 181 needs (staging read-live run 47529251184 reported
 * prerequisites_missing column public.claim_settlements.supplement_expected), as the Supabase migration
 * 20260607000000_claim_check_tracking.sql defined it.
 *
 *   - the file adds supplement_expected numeric(12,2) NOT NULL DEFAULT 0; existing rows read 0 and keep every other
 *     value;
 *   - the API login reads it through the table-level SELECT (a SELECT * keeps working); no grant is added;
 *   - nothing else changes: no grant, column ACL, policy, trigger or RLS setting;
 *   - the file run again is a no-op, and a column already as the Supabase migration made it is accepted;
 *   - it refuses (55000) with sql182_unexpected_column for a column of another shape, with sql182_column_level_select
 *     when checksops reads the table through column grants only, and with sql182_prerequisite_missing when the table or
 *     claim_id is missing, changing nothing.
 *
 * Run: node --test aws/tests/sql182-claim-settlements-supplement-expected-pg.test.mjs (needs PostgreSQL 16; as root the
 * PG helpers run the server as the ubuntu account).
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { pgSkipReason, startPg } from './helpers/stakeholder-policies-pg.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '../..');
const TEXT = fs.readFileSync(path.join(ROOT, 'aws/workflows/sql/182_claim_settlements_supplement_expected.sql'), 'utf8');
const CLAIM = '22222222-2222-4222-8222-222222222222';

const SCHEMA = `
CREATE ROLE checksops_admin LOGIN NOSUPERUSER NOBYPASSRLS;
CREATE ROLE authenticated NOLOGIN;
CREATE ROLE checksops LOGIN NOSUPERUSER NOBYPASSRLS INHERIT IN ROLE authenticated;
GRANT USAGE, CREATE ON SCHEMA public TO checksops_admin;
GRANT USAGE ON SCHEMA public TO checksops;
CREATE TABLE public.claim_settlements (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), claim_id uuid NOT NULL,
  replacement_cost_value numeric(12,2) NOT NULL DEFAULT 0, non_recoverable_depreciation numeric(12,2) NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now());
ALTER TABLE public.claim_settlements OWNER TO checksops_admin;
ALTER TABLE public.claim_settlements ENABLE ROW LEVEL SECURITY;
CREATE POLICY test_all ON public.claim_settlements TO authenticated USING (true) WITH CHECK (true);
GRANT SELECT ON TABLE public.claim_settlements TO checksops, authenticated;
INSERT INTO public.claim_settlements (claim_id, replacement_cost_value, non_recoverable_depreciation)
VALUES ('${CLAIM}', 25000.00, 1200.50);
`;

const COLUMN_SQL = `SELECT pg_catalog.format_type(a.atttypid, a.atttypmod) AS type, a.attnotnull,
       pg_catalog.pg_get_expr(d.adbin, d.adrelid) AS def
  FROM pg_catalog.pg_attribute a
  LEFT JOIN pg_catalog.pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
 WHERE a.attrelid = 'public.claim_settlements'::regclass AND a.attname = 'supplement_expected' AND NOT a.attisdropped`;
const UNTOUCHED_SQL = `SELECT
  (SELECT relacl::text FROM pg_catalog.pg_class WHERE oid = 'public.claim_settlements'::regclass) AS acl,
  (SELECT relrowsecurity FROM pg_catalog.pg_class WHERE oid = 'public.claim_settlements'::regclass) AS rls,
  (SELECT string_agg(polname, ',' ORDER BY polname) FROM pg_catalog.pg_policy WHERE polrelid = 'public.claim_settlements'::regclass) AS policies,
  (SELECT count(*) FROM pg_catalog.pg_trigger WHERE tgrelid = 'public.claim_settlements'::regclass) AS triggers,
  (SELECT count(*) FROM pg_catalog.pg_constraint WHERE conrelid = 'public.claim_settlements'::regclass) AS constraints,
  (SELECT count(*) FROM pg_catalog.pg_attribute WHERE attrelid = 'public.claim_settlements'::regclass AND attacl IS NOT NULL) AS column_acls`;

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

const runFile = async (owner) => {
  try {
    await owner.query(TEXT);
    return null;
  } catch (error) {
    return error;
  }
};

test('SQL 182 adds supplement_expected numeric(12,2) NOT NULL DEFAULT 0 and changes nothing else', async (t) => {
  await withPg(t, 'sql182-pg-', 48200, async ({ superuser, connectAs }) => {
    const owner = await connectAs('checksops_admin');
    const before = (await superuser.query(UNTOUCHED_SQL)).rows[0];
    const rowBefore = (await superuser.query('SELECT * FROM public.claim_settlements')).rows[0];

    assert.equal(await runFile(owner), null);
    assert.deepEqual((await superuser.query(COLUMN_SQL)).rows, [{ type: 'numeric(12,2)', attnotnull: true, def: '0' }]);

    const rowAfter = (await superuser.query('SELECT * FROM public.claim_settlements')).rows[0];
    assert.equal(rowAfter.supplement_expected, '0.00');
    for (const [key, value] of Object.entries(rowBefore)) assert.deepEqual(rowAfter[key], value, key);
    assert.deepEqual((await superuser.query(UNTOUCHED_SQL)).rows[0], before);

    // The API login reads the new column through the table-level SELECT; SELECT * keeps working.
    const api = await connectAs('checksops');
    assert.deepEqual((await api.query('SELECT claim_id, supplement_expected FROM public.claim_settlements')).rows,
      [{ claim_id: CLAIM, supplement_expected: '0.00' }]);
    assert.equal((await api.query('SELECT * FROM public.claim_settlements')).rows.length, 1);
    // and still cannot write (no grant added).
    await assert.rejects(api.query('UPDATE public.claim_settlements SET supplement_expected = 10'), (e) => e.code === '42501');

    // Run again: a no-op, values kept.
    await superuser.query('UPDATE public.claim_settlements SET supplement_expected = 4000.50');
    assert.equal(await runFile(owner), null);
    assert.equal((await superuser.query('SELECT supplement_expected FROM public.claim_settlements')).rows[0].supplement_expected, '4000.50');
    assert.deepEqual((await superuser.query(UNTOUCHED_SQL)).rows[0], before);
  });
});

test('SQL 182 accepts the column as the Supabase migration made it; refuses another shape, column-only SELECT and a missing prerequisite', async (t) => {
  await withPg(t, 'sql182-pg-refuse-', 48300, async ({ superuser, connectAs }) => {
    const owner = await connectAs('checksops_admin');

    // Exactly as supabase/migrations/20260607000000_claim_check_tracking.sql: accepted, untouched.
    await superuser.query('ALTER TABLE public.claim_settlements ADD COLUMN supplement_expected DECIMAL(12,2) NOT NULL DEFAULT 0');
    assert.equal(await runFile(owner), null);
    assert.deepEqual((await superuser.query(COLUMN_SQL)).rows, [{ type: 'numeric(12,2)', attnotnull: true, def: '0' }]);
    await superuser.query('ALTER TABLE public.claim_settlements DROP COLUMN supplement_expected');

    for (const shape of ['numeric', 'numeric(12,2)', 'numeric(12,2) DEFAULT 0', 'numeric(12,2) NOT NULL DEFAULT 1', 'text NOT NULL DEFAULT \'0\'']) {
      await superuser.query(`ALTER TABLE public.claim_settlements ADD COLUMN supplement_expected ${shape}`);
      const error = await runFile(owner);
      assert.equal(error?.code, '55000', shape);
      assert.match(error.message, /^sql182_unexpected_column: public\.claim_settlements\.supplement_expected /, shape);
      await superuser.query('ALTER TABLE public.claim_settlements DROP COLUMN supplement_expected');
    }

    // checksops reading through column grants only (it inherits authenticated's grants, so both lose the table-level SELECT): refused before the column is added.
    await superuser.query('REVOKE SELECT ON public.claim_settlements FROM checksops, authenticated');
    await superuser.query('GRANT SELECT (id, claim_id) ON public.claim_settlements TO checksops');
    let error = await runFile(owner);
    assert.equal(error?.code, '55000');
    assert.match(error.message, /^sql182_column_level_select: /);
    assert.deepEqual((await superuser.query(COLUMN_SQL)).rows, []);
    await superuser.query('REVOKE SELECT (id, claim_id) ON public.claim_settlements FROM checksops');
    await superuser.query('GRANT SELECT ON public.claim_settlements TO checksops, authenticated');

    await superuser.query('ALTER TABLE public.claim_settlements DROP COLUMN claim_id');
    error = await runFile(owner);
    assert.equal(error?.code, '55000');
    assert.equal(error.message, 'sql182_prerequisite_missing: public.claim_settlements.claim_id');

    await superuser.query('DROP TABLE public.claim_settlements');
    error = await runFile(owner);
    assert.equal(error?.code, '55000');
    assert.equal(error.message, 'sql182_prerequisite_missing: public.claim_settlements');
  });
});
