/**
 * SQL 177 (aws/workflows/sql/177_bank_account_number_ciphertext.sql) on PostgreSQL 16, run as a non-superuser owner
 * (checksops_admin, production's admin login) on public.payment_provider_methods as SQL 91 leaves it (routing_last_four
 * with its CHECK), with RLS on and SQL 105's grants to checksops and authenticated.
 *
 * Owner 2026-12-03: "I send a form directly to check alt which is why i need to see the EIN, account and routing number.
 * I cant view it in Moov so i need to be able to see it from platform admin compliance and docs for the tenant".
 *
 *   - the file adds account_number_ciphertext and routing_number_ciphertext, nullable text with no default; existing
 *     rows read NULL for both and keep every other value;
 *   - a value is accepted only as 'kms:v1:...': a plaintext account or routing number, or the empty string, is refused
 *     (23514) by the new CHECKs, on INSERT and on UPDATE;
 *   - the API login (checksops, through SQL 105's table grants) can write and read the new columns: no grant is needed;
 *   - nothing else changes: no grant, policy, trigger or RLS setting;
 *   - the file run again is a no-op;
 *   - it refuses (55000) with sql177_unexpected_column when a column of either name has another shape, and with
 *     sql177_prerequisite_missing when the table or SQL 91's routing_last_four is missing, changing nothing.
 *
 * Run: node --test aws/tests/sql177-bank-account-number-ciphertext-pg.test.mjs (needs PostgreSQL 16; as root the PG
 * helpers run the server as the ubuntu account).
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { pgSkipReason, startPg } from './helpers/stakeholder-policies-pg.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '../..');
const TEXT = fs.readFileSync(path.join(ROOT, 'aws/workflows/sql/177_bank_account_number_ciphertext.sql'), 'utf8');
const TENANT = '11111111-1111-4111-8111-111111111111';

/** payment_provider_methods as SQL 91 and SQL 105 leave the columns, grants and RLS this file touches. */
const SCHEMA = `
CREATE ROLE checksops_admin LOGIN NOSUPERUSER NOBYPASSRLS;
CREATE ROLE authenticated NOLOGIN;
CREATE ROLE checksops LOGIN NOSUPERUSER NOBYPASSRLS INHERIT IN ROLE authenticated;
GRANT USAGE, CREATE ON SCHEMA public TO checksops_admin;
GRANT USAGE ON SCHEMA public TO checksops;
CREATE TABLE public.payment_provider_methods (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id uuid NOT NULL, provider text NOT NULL, environment text,
  provider_bank_account_id text, last_four text, routing_last_four text, holder_name text,
  CONSTRAINT payment_provider_methods_routing_last_four_check CHECK (routing_last_four IS NULL OR routing_last_four ~ '^[0-9]{4}$'));
ALTER TABLE public.payment_provider_methods OWNER TO checksops_admin;
ALTER TABLE public.payment_provider_methods ENABLE ROW LEVEL SECURITY;
CREATE POLICY test_all ON public.payment_provider_methods TO authenticated USING (true) WITH CHECK (true);
GRANT SELECT, INSERT, UPDATE ON TABLE public.payment_provider_methods TO checksops, authenticated;
INSERT INTO public.payment_provider_methods (tenant_id, provider, environment, provider_bank_account_id, last_four, routing_last_four, holder_name)
VALUES ('${TENANT}', 'moov', 'production', 'bank-1', '6789', '0021', 'Acme Roofing LLC');
`;

const COLUMNS_SQL = `SELECT a.attname, pg_catalog.format_type(a.atttypid, a.atttypmod) AS type, a.attnotnull, a.atthasdef
  FROM pg_catalog.pg_attribute a
 WHERE a.attrelid = 'public.payment_provider_methods'::regclass AND a.attnum > 0 AND NOT a.attisdropped
 ORDER BY a.attnum`;
const CONSTRAINTS_SQL = `SELECT conname, pg_catalog.pg_get_constraintdef(oid) AS def FROM pg_catalog.pg_constraint
 WHERE conrelid = 'public.payment_provider_methods'::regclass ORDER BY conname`;
/** Everything the file must not change: grants, policies, triggers, RLS. */
const UNTOUCHED_SQL = `SELECT
  (SELECT relacl::text FROM pg_catalog.pg_class WHERE oid = 'public.payment_provider_methods'::regclass) AS acl,
  (SELECT relrowsecurity FROM pg_catalog.pg_class WHERE oid = 'public.payment_provider_methods'::regclass) AS rls,
  (SELECT string_agg(polname, ',' ORDER BY polname) FROM pg_catalog.pg_policy WHERE polrelid = 'public.payment_provider_methods'::regclass) AS policies,
  (SELECT count(*) FROM pg_catalog.pg_trigger WHERE tgrelid = 'public.payment_provider_methods'::regclass) AS triggers,
  (SELECT count(*) FROM pg_catalog.pg_attribute WHERE attrelid = 'public.payment_provider_methods'::regclass AND attacl IS NOT NULL) AS column_acls`;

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

test('SQL 177 adds the two ciphertext columns, accepts only kms:v1: values, and changes nothing else', async (t) => {
  await withPg(t, 'sql177-pg-', 47100, async ({ superuser, connectAs }) => {
    const owner = await connectAs('checksops_admin');
    const before = (await superuser.query(UNTOUCHED_SQL)).rows[0];
    const rowBefore = (await superuser.query('SELECT * FROM public.payment_provider_methods')).rows[0];

    assert.equal(await runFile(owner), null);

    const columns = (await superuser.query(COLUMNS_SQL)).rows;
    for (const name of ['account_number_ciphertext', 'routing_number_ciphertext']) {
      const column = columns.find((c) => c.attname === name);
      assert.ok(column, name);
      assert.equal(column.type, 'text', name);
      assert.equal(column.attnotnull, false, name);
      assert.equal(column.atthasdef, false, name);
    }
    const constraints = Object.fromEntries((await superuser.query(CONSTRAINTS_SQL)).rows.map((r) => [r.conname, r.def]));
    assert.equal(constraints.payment_provider_methods_account_number_ciphertext_check,
      "CHECK (((account_number_ciphertext IS NULL) OR (account_number_ciphertext ~~ 'kms:v1:%'::text)))");
    assert.equal(constraints.payment_provider_methods_routing_number_ciphertext_check,
      "CHECK (((routing_number_ciphertext IS NULL) OR (routing_number_ciphertext ~~ 'kms:v1:%'::text)))");
    assert.equal(Object.keys(constraints).length, 4, 'pkey, routing_last_four and the two new CHECKs');

    // The existing row: both NULL, everything else as it was.
    const rowAfter = (await superuser.query('SELECT * FROM public.payment_provider_methods')).rows[0];
    assert.equal(rowAfter.account_number_ciphertext, null);
    assert.equal(rowAfter.routing_number_ciphertext, null);
    for (const [key, value] of Object.entries(rowBefore)) assert.deepEqual(rowAfter[key], value, key);

    // No grant, policy, trigger, RLS setting or column ACL changed.
    assert.deepEqual((await superuser.query(UNTOUCHED_SQL)).rows[0], before);

    // The API login writes and reads ciphertext through SQL 105's table grants; plaintext is refused.
    const api = await connectAs('checksops');
    await api.query(
      `UPDATE public.payment_provider_methods SET account_number_ciphertext = 'kms:v1:QUND', routing_number_ciphertext = 'kms:v1:Uk9V'
        WHERE provider_bank_account_id = 'bank-1'`);
    assert.deepEqual((await api.query(
      'SELECT account_number_ciphertext, routing_number_ciphertext FROM public.payment_provider_methods')).rows,
    [{ account_number_ciphertext: 'kms:v1:QUND', routing_number_ciphertext: 'kms:v1:Uk9V' }]);
    await api.query(
      `INSERT INTO public.payment_provider_methods (tenant_id, provider, account_number_ciphertext, routing_number_ciphertext)
       VALUES ('${TENANT}', 'moov', 'kms:v1:QQ==', 'kms:v1:Ug==')`);
    for (const [column, value] of [
      ['account_number_ciphertext', '123456789'], ['account_number_ciphertext', ''], ['account_number_ciphertext', 'KMS:V1:abc'],
      ['routing_number_ciphertext', '021000021'], ['routing_number_ciphertext', ' kms:v1:abc'],
    ]) {
      await assert.rejects(api.query(`UPDATE public.payment_provider_methods SET ${column} = $1`, [value]),
        (e) => e.code === '23514', `${column} = ${JSON.stringify(value)} on UPDATE`);
      await assert.rejects(api.query(
        `INSERT INTO public.payment_provider_methods (tenant_id, provider, ${column}) VALUES ($1, 'moov', $2)`, [TENANT, value]),
      (e) => e.code === '23514', `${column} = ${JSON.stringify(value)} on INSERT`);
    }

    // Run again: a no-op, the values kept.
    assert.equal(await runFile(owner), null);
    assert.equal(Object.keys(Object.fromEntries((await superuser.query(CONSTRAINTS_SQL)).rows.map((r) => [r.conname, 1]))).length, 4);
    assert.equal((await superuser.query(
      "SELECT account_number_ciphertext FROM public.payment_provider_methods WHERE provider_bank_account_id = 'bank-1'")).rows[0]
      .account_number_ciphertext, 'kms:v1:QUND');
  });
});

test('SQL 177 refuses a column of another shape and a missing prerequisite, changing nothing', async (t) => {
  await withPg(t, 'sql177-pg-refuse-', 47200, async ({ superuser, connectAs }) => {
    const owner = await connectAs('checksops_admin');

    // A routing_number_ciphertext of another shape: refused, and account_number_ciphertext not added either.
    for (const shape of ['integer', "text DEFAULT 'kms:v1:'", 'text NOT NULL DEFAULT \'x\'']) {
      await superuser.query(`ALTER TABLE public.payment_provider_methods ADD COLUMN routing_number_ciphertext ${shape}`);
      const error = await runFile(owner);
      assert.equal(error?.code, '55000', shape);
      assert.match(error.message, /^sql177_unexpected_column: public\.payment_provider_methods\.routing_number_ciphertext /, shape);
      const names = (await superuser.query(COLUMNS_SQL)).rows.map((r) => r.attname);
      assert.equal(names.includes('account_number_ciphertext'), false, shape);
      await superuser.query('ALTER TABLE public.payment_provider_methods DROP COLUMN routing_number_ciphertext');
    }

    // SQL 91's routing_last_four missing.
    await superuser.query('ALTER TABLE public.payment_provider_methods DROP COLUMN routing_last_four');
    let error = await runFile(owner);
    assert.equal(error?.code, '55000');
    assert.equal(error.message, 'sql177_prerequisite_missing: public.payment_provider_methods.routing_last_four (SQL 91)');

    // The table missing.
    await superuser.query('DROP TABLE public.payment_provider_methods');
    error = await runFile(owner);
    assert.equal(error?.code, '55000');
    assert.equal(error.message, 'sql177_prerequisite_missing: public.payment_provider_methods');
  });
});
