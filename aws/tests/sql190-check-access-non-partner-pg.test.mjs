/**
 * SQL 190 (aws/workflows/sql/190_check_access_non_partner.sql) on PostgreSQL 16, run as a non-superuser owner
 * (checksops_admin, production's admin login) on a fixture that carries the live read rule as it is expected to be
 * (aws/rls 34's public.aws_can_access_check, verbatim) and no public.aws_can_access_check_non_partner
 * (helpers/sql190-check-access-non-partner-schema.mjs). The API is simulated as it runs: the checksops login (a member
 * of authenticated) with request.app_user_id set for the transaction.
 *
 *   - the hash the file compares the live rule with is the sha256 of aws/rls 34's body, derived here from that file's
 *     bytes and read back from pg_proc;
 *   - the file creates one function (sql, STABLE, SECURITY DEFINER, search_path public, row_security off, EXECUTE for
 *     checksops and authenticated only) and changes nothing else;
 *   - public.aws_can_access_check answers the same for every user and check before and after, and so does every read
 *     through it (the check, a check child, the internal thread): the function is the live rule's ELSE branch;
 *   - the function itself admits the check's own company and the platform's cross-tenant reader, and not a partner on
 *     a share, a revoked share, no share or no signed-in user;
 *   - SQL 189, which refuses before this file (sql189_prerequisite_missing), applies after it: then the partner reads
 *     no internal message and the owning company and the platform reader read as before;
 *   - the file run again is a no-op, and it refuses (55000) with sql190_unexpected_function,
 *     sql190_definer_cannot_reach and sql190_prerequisite_missing, changing nothing.
 *
 * Run: node --test aws/tests/sql190-check-access-non-partner-pg.test.mjs (needs PostgreSQL 16; as root the PG helpers
 * run the server as the ubuntu account).
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { pgSkipReason, startPg } from './helpers/stakeholder-policies-pg.mjs';
import {
  CHECK_1, CHECK_2, RLS34_CAN_ACCESS_CHECK, RLS34_CAN_ACCESS_CHECK_BODY, SCHEMA_190, UA, UA2, UB, UC, UD, UP,
} from './helpers/sql190-check-access-non-partner-schema.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '../..');
const TEXT = fs.readFileSync(path.join(ROOT, 'aws/workflows/sql/190_check_access_non_partner.sql'), 'utf8');
const TEXT_189 = fs.readFileSync(path.join(ROOT, 'aws/workflows/sql/189_internal_check_messages_owner_only.sql'), 'utf8');
const FN = 'aws_can_access_check_non_partner(uuid)';
const USERS = [['UA', UA], ['UA2', UA2], ['UB', UB], ['UC', UC], ['UD', UD], ['UP', UP], ['nobody', null]];

const POLICIES_SQL = `SELECT c.relname, p.polname, p.polcmd, p.polpermissive, p.polroles::text AS roles,
       pg_catalog.pg_get_expr(p.polqual, p.polrelid) AS qual, pg_catalog.pg_get_expr(p.polwithcheck, p.polrelid) AS withcheck
  FROM pg_catalog.pg_policy p JOIN pg_catalog.pg_class c ON c.oid = p.polrelid ORDER BY c.relname, p.polname`;
const TABLES_SQL = `SELECT c.relname, c.relacl::text AS acl, c.relrowsecurity, c.relforcerowsecurity,
       (SELECT count(*) FROM pg_catalog.pg_trigger t WHERE t.tgrelid = c.oid) AS triggers,
       (SELECT count(*) FROM pg_catalog.pg_attribute a WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped) AS columns,
       (SELECT n_live FROM (SELECT (xpath('/row/n/text()', query_to_xml('SELECT count(*) AS n FROM public.' || quote_ident(c.relname), false, true, '')))[1]::text::int AS n_live) x) AS rows
  FROM pg_catalog.pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relkind = 'r' ORDER BY c.relname`;
const FUNCTIONS_SQL = `SELECT p.oid::regprocedure::text AS fn, pg_catalog.md5(pg_catalog.pg_get_functiondef(p.oid)) AS def,
       pg_catalog.pg_get_userbyid(p.proowner) AS owner, p.prosecdef, p.proconfig::text AS config, COALESCE(p.proacl::text, '') AS acl
  FROM pg_catalog.pg_proc p WHERE p.pronamespace = 'public'::regnamespace ORDER BY 1`;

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
    await superuser.query(SCHEMA_190);
    await fn({ superuser, connectAs });
  } finally {
    for (const client of clients) await client.end().catch(() => {});
    server.stop();
  }
}

const run = async (owner, text) => {
  try {
    await owner.query(text);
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

/** Everything one user reads through public.aws_can_access_check. */
const view = async (api, user) => ({
  canAccess: (await asUser(api, user, 'SELECT public.aws_can_access_check($1::uuid) AS a, public.aws_can_access_check($2::uuid) AS b', [CHECK_1, CHECK_2])).rows[0],
  checks: (await asUser(api, user, 'SELECT id FROM public.check_intake_items ORDER BY id')).rows.map((r) => r.id),
  children: (await asUser(api, user, 'SELECT note FROM public.check_children ORDER BY note')).rows.map((r) => r.note),
  messages: (await asUser(api, user, 'SELECT body FROM public.check_messages ORDER BY body')).rows.map((r) => r.body),
  reads: (await asUser(api, user, 'SELECT count(*)::int AS n FROM public.check_message_reads')).rows[0].n,
  unread: (await asUser(api, user, 'SELECT check_id, unread_count::int AS unread FROM public.get_check_unread_counts() ORDER BY check_id'))
    .rows.map((r) => [r.check_id, r.unread]),
});
const views = async (api) => {
  const all = {};
  for (const [name, user] of USERS) all[name] = await view(api, user);
  return all;
};
const nonPartner = async (api, user) => (await asUser(api, user,
  'SELECT public.aws_can_access_check_non_partner($1::uuid) AS a, public.aws_can_access_check_non_partner($2::uuid) AS b, public.aws_can_access_check_non_partner(NULL) AS n',
  [CHECK_1, CHECK_2])).rows[0];

test('SQL 190: the hash it compares the live rule with is aws/rls 34\'s body', () => {
  const derived = createHash('sha256').update(RLS34_CAN_ACCESS_CHECK_BODY, 'utf8').digest('hex');
  const named = [...TEXT.matchAll(/\b[0-9a-f]{64}\b/g)].map((m) => m[0]);
  assert.ok(named.length >= 2);
  assert.deepEqual([...new Set(named)], [derived]);
  // The function is that rule's ELSE branch: the same two conditions, and no partner branch.
  const body = TEXT.slice(TEXT.indexOf('CREATE OR REPLACE FUNCTION public.aws_can_access_check_non_partner'));
  const code = body.slice(body.indexOf('AS $$'), body.indexOf('$$;')).replace(/\s+/g, ' ');
  const elseBranch = RLS34_CAN_ACCESS_CHECK.slice(RLS34_CAN_ACCESS_CHECK.indexOf('ELSE'), RLS34_CAN_ACCESS_CHECK.indexOf('INTO _ok;', RLS34_CAN_ACCESS_CHECK.indexOf('ELSE')))
    .replace(/^ELSE\s+SELECT\s+/, '').replace(/\s+/g, ' ').trim();
  assert.ok(code.includes(elseBranch), elseBranch);
  assert.doesNotMatch(code, /shared|funds_recipient|mortgage/);
});

test('SQL 190: one new function; every read through the live rule is unchanged; SQL 189 then applies', async (t) => {
  await withPg(t, 'sql190-pg-', 49000, async ({ superuser, connectAs }) => {
    const owner = await connectAs('checksops_admin');
    const api = await connectAs('checksops');

    // The stored body of the live rule is the text between the dollar quotes of aws/rls 34.
    const stored = (await superuser.query(
      `SELECT prosrc, encode(sha256(convert_to(prosrc, 'UTF8')), 'hex') AS h FROM pg_catalog.pg_proc WHERE oid = 'public.aws_can_access_check(uuid)'::regprocedure`)).rows[0];
    assert.equal(stored.prosrc, RLS34_CAN_ACCESS_CHECK_BODY);
    assert.equal(stored.h, createHash('sha256').update(RLS34_CAN_ACCESS_CHECK_BODY, 'utf8').digest('hex'));

    // Before: the partner on the unrevoked share reads the shared check, its child and its internal thread.
    const before = await views(api);
    assert.deepEqual(before.UB.canAccess, { a: true, b: false });
    assert.deepEqual(before.UB.messages, ['internal: on the shared check']);
    assert.deepEqual(before.UA.canAccess, { a: true, b: true });
    assert.deepEqual(before.UP.canAccess, { a: true, b: true });
    for (const name of ['UC', 'UD', 'nobody']) assert.deepEqual(before[name].canAccess, { a: false, b: false }, name);

    // SQL 189 refuses without the function, as both databases reported, and changes nothing.
    const error189 = await run(owner, TEXT_189);
    assert.equal(error189?.code, '55000');
    assert.match(error189.message, /^sql189_prerequisite_missing: public\.aws_can_access_check_non_partner\(uuid\)$/);

    const policiesBefore = (await superuser.query(POLICIES_SQL)).rows;
    const tablesBefore = (await superuser.query(TABLES_SQL)).rows;
    const functionsBefore = (await superuser.query(FUNCTIONS_SQL)).rows;
    assert.equal(await run(owner, TEXT), null);

    // One function added; every other function, every policy, table, grant and row as it was.
    const functionsAfter = (await superuser.query(FUNCTIONS_SQL)).rows;
    assert.deepEqual(functionsAfter.filter((f) => f.fn !== FN), functionsBefore);
    const created = functionsAfter.find((f) => f.fn === FN);
    assert.deepEqual([created.owner, created.prosecdef, created.config], ['checksops_admin', true, '{search_path=public,row_security=off}']);
    assert.deepEqual(created.acl.replace(/[{}]/g, '').split(',').sort(),
      ['authenticated=X/checksops_admin', 'checksops=X/checksops_admin', 'checksops_admin=X/checksops_admin']);
    const attrs = (await superuser.query(
      `SELECT l.lanname, p.provolatile, p.proretset, p.prorettype::regtype::text AS ret, obj_description(p.oid, 'pg_proc') AS d
         FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_language l ON l.oid = p.prolang WHERE p.oid = 'public.${FN}'::regprocedure`)).rows[0];
    assert.deepEqual([attrs.lanname, attrs.provolatile, attrs.proretset, attrs.ret], ['sql', 's', false, 'boolean']);
    assert.match(attrs.d, /^SQL 190: /);
    assert.deepEqual((await superuser.query(POLICIES_SQL)).rows, policiesBefore);
    assert.deepEqual((await superuser.query(TABLES_SQL)).rows, tablesBefore);

    // The live rule now calls the function instead of its ELSE branch: every answer and every read is the same.
    assert.deepEqual(await views(api), before);

    // The function itself: the check's own company and the platform reader; no partner, revoked share, stranger or
    // signed-out caller; NULL is false, never NULL.
    for (const name of ['UA', 'UA2', 'UP']) assert.deepEqual(await nonPartner(api, USERS.find(([n]) => n === name)[1]), { a: true, b: true, n: name === 'UP' }, name);
    for (const name of ['UB', 'UC', 'UD', 'nobody']) assert.deepEqual(await nonPartner(api, USERS.find(([n]) => n === name)[1]), { a: false, b: false, n: false }, name);

    // Run again: a no-op.
    assert.equal(await run(owner, TEXT), null);
    assert.deepEqual((await superuser.query(FUNCTIONS_SQL)).rows, functionsAfter);
    assert.deepEqual((await superuser.query(POLICIES_SQL)).rows, policiesBefore);
    assert.deepEqual((await superuser.query(TABLES_SQL)).rows, tablesBefore);

    // SQL 189 now applies. The partner reads no internal message; the check and its child stay readable to it; the
    // owning company and the platform reader read exactly as before.
    assert.equal(await run(owner, TEXT_189), null);
    const after = await views(api);
    assert.deepEqual([after.UB.messages, after.UB.reads, after.UB.unread], [[], 0, []]);
    assert.deepEqual([after.UB.canAccess, after.UB.checks, after.UB.children], [before.UB.canAccess, before.UB.checks, before.UB.children]);
    assert.deepEqual(after.UB.children, ['child of the shared check']);
    for (const name of ['UA', 'UA2', 'UP', 'UC', 'UD', 'nobody']) assert.deepEqual(after[name], before[name], name);
    assert.deepEqual(after.UA.messages, ['internal: on the shared check', 'internal: on the unshared check']);
    assert.deepEqual(after.UP.messages, after.UA.messages);
  });
});

test('SQL 190 refuses another live rule, a foreign function of its name, an unreachable table and a missing prerequisite, changing nothing', async (t) => {
  await withPg(t, 'sql190-pg-refuse-', 49050, async ({ superuser, connectAs }) => {
    const owner = await connectAs('checksops_admin');
    const state = async () => [(await superuser.query(POLICIES_SQL)).rows, (await superuser.query(FUNCTIONS_SQL)).rows, (await superuser.query(TABLES_SQL)).rows];
    const refused = async (pattern, label) => {
      const before = await state();
      const error = await run(owner, TEXT);
      assert.equal(error?.code, '55000', label);
      assert.match(error.message, pattern, label);
      assert.deepEqual(await state(), before, label);
    };
    const asAdmin = (sql) => superuser.query(`SET ROLE checksops_admin; ${sql}; RESET ROLE`);

    // The live rule is not aws/rls 34's: one character of its body differs, or it is the wider aws/rls 11 shape.
    await asAdmin(RLS34_CAN_ACCESS_CHECK.replace('_ok boolean := false;', '_ok boolean  := false;'));
    await refused(/^sql190_unexpected_function: public\.aws_can_access_check\(uuid\) is not the function of aws\/rls 34 /, 'body differs');
    await asAdmin('ALTER FUNCTION public.aws_can_access_check(uuid) SECURITY INVOKER');
    await refused(/^sql190_unexpected_function: public\.aws_can_access_check\(uuid\) is not the function of aws\/rls 34 /, 'invoker');
    await asAdmin(RLS34_CAN_ACCESS_CHECK);
    await asAdmin('ALTER FUNCTION public.aws_can_access_check(uuid) SECURITY INVOKER');
    await refused(/^sql190_unexpected_function: public\.aws_can_access_check\(uuid\) is not the function of aws\/rls 34 /, 'right body, invoker');
    await asAdmin('ALTER FUNCTION public.aws_can_access_check(uuid) SECURITY DEFINER');

    // A function of this file's name that is not this file's shape, or not the login's.
    await asAdmin('CREATE FUNCTION public.aws_can_access_check_non_partner(_check_id uuid) RETURNS boolean LANGUAGE sql STABLE AS $$ SELECT true $$');
    await refused(/^sql190_unexpected_function: public\.aws_can_access_check_non_partner\(uuid\) exists and is not /, 'invoker function of the name');
    await asAdmin('DROP FUNCTION public.aws_can_access_check_non_partner(uuid)');
    await superuser.query('CREATE FUNCTION public.aws_can_access_check_non_partner(_check_id uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER AS $$ SELECT true $$');
    await refused(/^sql190_unexpected_function: public\.aws_can_access_check_non_partner\(uuid\) exists and is not /, 'another owner');
    await superuser.query('DROP FUNCTION public.aws_can_access_check_non_partner(uuid)');

    // The definer could not read the check table for every caller.
    await asAdmin('ALTER TABLE public.check_intake_items FORCE ROW LEVEL SECURITY');
    await refused(/^sql190_definer_cannot_reach: /, 'force rls');
    await asAdmin('ALTER TABLE public.check_intake_items NO FORCE ROW LEVEL SECURITY');

    // With everything in place it applies.
    await superuser.query('BEGIN');
    assert.equal(await run(superuser, `SET LOCAL ROLE checksops_admin; ${TEXT}`), null);
    await superuser.query('ROLLBACK');

    const missing = async (expected) => refused(new RegExp(`^sql190_prerequisite_missing: ${expected.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`), expected);
    await asAdmin('ALTER TABLE public.check_intake_items RENAME COLUMN tenant_id TO owner_tenant_id');
    await missing('column public.check_intake_items.tenant_id');
    await asAdmin('ALTER TABLE public.check_intake_items RENAME COLUMN owner_tenant_id TO tenant_id');
    await superuser.query('DROP FUNCTION public.aws_can_access_check(uuid) CASCADE');
    await missing('public.aws_can_access_check(uuid)');
    await superuser.query('DROP FUNCTION public.aws_is_cross_tenant_reader() CASCADE');
    await missing('public.aws_can_access_check(uuid), public.aws_is_cross_tenant_reader()');
  });
});
