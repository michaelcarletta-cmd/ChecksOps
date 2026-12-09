/**
 * SQL 189 (aws/workflows/sql/189_internal_check_messages_owner_only.sql) on PostgreSQL 16, run as a non-superuser owner
 * (checksops_admin, production's admin login) on SQL 178's fixture plus public.check_messages,
 * public.check_message_reads and SQL 126's public.get_check_unread_counts() as the AWS RLS set leaves them
 * (helpers/sql189-internal-check-messages-schema.mjs). The API is simulated as it runs: the checksops login (a member
 * of authenticated) with request.app_user_id set for the transaction.
 *
 * Owner 2026-12-08: "property pros consulting should [not] see any other tenants messages. right now they can see
 * Freedom Adjustments. Fix ASAP".
 *
 *   - before the file a partner on an unrevoked share (B, and E on B's reshare) reads the owning company's internal
 *     messages and read receipts on the shared check and gets an unread row for it: the owner's report;
 *   - after it the partner reads no internal message, no read receipt and gets no unread row; the check's own company
 *     reads exactly what it read before, with the same unread counts; a company on a revoked share or on no share
 *     still reads nothing;
 *   - the partner thread (shared_check_messages), the shares and the shared check itself are read as before;
 *   - a partner still cannot post to the internal thread;
 *   - nothing else changes (other policies, grants, RLS, the function's owner, DEFINER, search_path and EXECUTE) and the
 *     file run again is a no-op;
 *   - it refuses (55000) with sql189_unexpected_policy, sql189_unexpected_function and sql189_prerequisite_missing,
 *     changing nothing.
 *
 * Run: node --test aws/tests/sql189-internal-check-messages-owner-only-pg.test.mjs (needs PostgreSQL 16; as root the PG
 * helpers run the server as the ubuntu account).
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { pgSkipReason, startPg } from './helpers/stakeholder-policies-pg.mjs';
import { CHECK_1, CHECK_2, SCHEMA, UA, UB, UC, UD, UE } from './helpers/sql178-shared-check-messages-schema.mjs';
import { SCHEMA_189, SQL126_UNREAD_COUNTS, UA2 } from './helpers/sql189-internal-check-messages-schema.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '../..');
const TEXT = fs.readFileSync(path.join(ROOT, 'aws/workflows/sql/189_internal_check_messages_owner_only.sql'), 'utf8');
const SELECT_POLICIES = ['aws_select_check_message_reads', 'aws_select_check_messages'];
const NON_PARTNER = 'aws_can_access_check_non_partner(check_id)';

const POLICIES_SQL = `SELECT c.relname, p.polname, p.polcmd, p.polpermissive,
       (SELECT array_agg(r.rolname::text ORDER BY r.rolname) FROM pg_catalog.pg_roles r WHERE r.oid = ANY (p.polroles)) AS roles,
       pg_catalog.pg_get_expr(p.polqual, p.polrelid) AS qual, pg_catalog.pg_get_expr(p.polwithcheck, p.polrelid) AS withcheck
  FROM pg_catalog.pg_policy p JOIN pg_catalog.pg_class c ON c.oid = p.polrelid ORDER BY c.relname, p.polname`;
/** Everything else the file must not change. */
const UNTOUCHED_SQL = `SELECT c.relname, c.relacl::text AS acl, c.relrowsecurity, c.relforcerowsecurity,
       (SELECT count(*) FROM pg_catalog.pg_trigger t WHERE t.tgrelid = c.oid) AS triggers,
       (SELECT count(*) FROM pg_catalog.pg_attribute a WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped) AS columns
  FROM pg_catalog.pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relkind = 'r' ORDER BY c.relname`;
/** Every public function: its text, owner, attributes and grants. */
const FUNCTIONS_SQL = `SELECT p.oid::regprocedure::text AS fn, pg_catalog.md5(pg_catalog.pg_get_functiondef(p.oid)) AS def,
       pg_catalog.pg_get_userbyid(p.proowner) AS owner, p.prosecdef, p.proconfig::text AS config, COALESCE(p.proacl::text, '') AS acl
  FROM pg_catalog.pg_proc p WHERE p.pronamespace = 'public'::regnamespace ORDER BY 1`;
const ROWS_SQL = `SELECT (SELECT count(*)::int FROM public.check_messages) AS messages,
       (SELECT count(*)::int FROM public.check_message_reads) AS reads,
       (SELECT count(*)::int FROM public.shared_check_messages) AS shared`;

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
    await superuser.query(SCHEMA_189);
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

/** What one user reads through the API: internal messages, read receipts, the Messages list, and the shared side. */
const view = async (api, user) => ({
  messages: (await asUser(api, user, 'SELECT check_id, body FROM public.check_messages ORDER BY body')).rows.map((r) => r.body),
  reads: (await asUser(api, user, 'SELECT count(*)::int AS n FROM public.check_message_reads')).rows[0].n,
  unread: (await asUser(api, user, 'SELECT check_id, unread_count::int AS unread FROM public.get_check_unread_counts() ORDER BY check_id'))
    .rows.map((r) => [r.check_id, r.unread]),
  partnerThread: (await asUser(api, user, 'SELECT count(*)::int AS n FROM public.shared_check_messages')).rows[0].n,
  shares: (await asUser(api, user, 'SELECT count(*)::int AS n FROM public.shared_checks')).rows[0].n,
});

const SHARED = ['internal: on the shared check', 'internal: second on the shared check'];
const ALL = [...SHARED.slice(0, 1), 'internal: on the unshared check', SHARED[1]].sort();

test('SQL 189: a shared-check partner no longer reads the internal thread; the owning company reads as before', async (t) => {
  await withPg(t, 'sql189-pg-', 48900, async ({ superuser, connectAs }) => {
    const owner = await connectAs('checksops_admin');
    const api = await connectAs('checksops');

    // Before: the owner's report. B (target of A's share) and E (target of B's reshare) read A's internal messages on
    // the shared check, its read receipt, and get an unread row for it.
    const before = {};
    for (const [name, user] of [['UA', UA], ['UA2', UA2], ['UB', UB], ['UC', UC], ['UD', UD], ['UE', UE]]) before[name] = await view(api, user);
    assert.deepEqual(before.UB.messages, SHARED);
    assert.deepEqual(before.UE.messages, SHARED);
    assert.equal(before.UB.reads, 1);
    assert.deepEqual(before.UB.unread, [[CHECK_1, 2]]);
    assert.deepEqual(before.UE.unread, [[CHECK_1, 2]]);
    // The owning company reads both checks; UA read CHECK_1's thread before UA2's message did not exist yet.
    assert.deepEqual(before.UA.messages, ALL);
    assert.deepEqual(before.UA2.unread, [[CHECK_1, 1], [CHECK_2, 1]]);
    // A revoked share and no share read nothing.
    for (const name of ['UC', 'UD']) assert.deepEqual([before[name].messages, before[name].reads, before[name].unread], [[], 0, []], name);

    const policiesBefore = (await superuser.query(POLICIES_SQL)).rows;
    const untouchedBefore = (await superuser.query(UNTOUCHED_SQL)).rows;
    const functionsBefore = (await superuser.query(FUNCTIONS_SQL)).rows;
    const rowsBefore = (await superuser.query(ROWS_SQL)).rows;
    assert.equal(await runFile(owner), null);

    // The two read policies changed their rule and nothing else; every other policy is as it was.
    const policiesAfter = (await superuser.query(POLICIES_SQL)).rows;
    const changed = policiesAfter.filter((p) => SELECT_POLICIES.includes(p.polname));
    assert.deepEqual(changed.map((p) => [p.relname, p.polname, p.polcmd, p.polpermissive, p.roles, p.qual, p.withcheck]), [
      ['check_message_reads', 'aws_select_check_message_reads', 'r', true, ['authenticated'], NON_PARTNER, null],
      ['check_messages', 'aws_select_check_messages', 'r', true, ['authenticated'], NON_PARTNER, null],
    ]);
    assert.deepEqual(policiesAfter.filter((p) => !SELECT_POLICIES.includes(p.polname)),
      policiesBefore.filter((p) => !SELECT_POLICIES.includes(p.polname)));
    assert.equal(policiesAfter.length, policiesBefore.length);
    for (const name of SELECT_POLICIES) {
      assert.match((await superuser.query(
        `SELECT obj_description(oid, 'pg_policy') AS d FROM pg_catalog.pg_policy WHERE polname = $1`, [name])).rows[0].d, /^SQL 189: /, name);
    }
    assert.deepEqual((await superuser.query(UNTOUCHED_SQL)).rows, untouchedBefore);
    assert.deepEqual((await superuser.query(ROWS_SQL)).rows, rowsBefore);

    // One function changed: its text only (owner, DEFINER, search_path, EXECUTE are as SQL 126 left them).
    const functionsAfter = (await superuser.query(FUNCTIONS_SQL)).rows;
    const strip = ({ def, ...rest }) => rest;
    assert.deepEqual(functionsAfter.map(strip), functionsBefore.map(strip));
    assert.deepEqual(functionsAfter.filter((f, i) => f.def !== functionsBefore[i].def).map((f) => f.fn), ['get_check_unread_counts()']);
    const unreadFn = functionsAfter.find((f) => f.fn === 'get_check_unread_counts()');
    assert.deepEqual([unreadFn.owner, unreadFn.prosecdef, unreadFn.config], ['checksops_admin', true, '{search_path=public}']);
    assert.match(unreadFn.acl, /checksops=X\/checksops_admin/);
    assert.doesNotMatch(unreadFn.acl, /(^|[{,])=X\//, 'no EXECUTE for PUBLIC');
    // The function's text is SQL 126's with the one call changed.
    const body189 = TEXT.slice(TEXT.indexOf('CREATE OR REPLACE FUNCTION public.get_check_unread_counts()'));
    const dollar = (text) => text.slice(text.indexOf('AS $$'), text.lastIndexOf('$$;'));
    const code = (text) => dollar(text).split('\n').filter((line) => !line.trim().startsWith('--')).join('\n');
    assert.equal(code(body189), code(SQL126_UNREAD_COUNTS).replace('public.aws_can_access_check(m.check_id)', 'public.aws_can_access_check_non_partner(m.check_id)'));
    assert.notEqual(code(body189), code(SQL126_UNREAD_COUNTS));

    // After: the partner reads nothing of the internal thread.
    for (const [name, user] of [['UB', UB], ['UE', UE]]) {
      const after = await view(api, user);
      assert.deepEqual([after.messages, after.reads, after.unread], [[], 0, []], name);
      // The partner side is untouched: the partner thread and the shares it could read.
      assert.deepEqual([after.partnerThread, after.shares], [before[name].partnerThread, before[name].shares], name);
      assert.ok(after.partnerThread > 0 && after.shares > 0, name);
      assert.equal((await asUser(api, user, 'SELECT public.aws_can_access_check($1::uuid) AS ok', [CHECK_1])).rows[0].ok, true, name);
    }
    // The owning company reads exactly what it read before.
    for (const [name, user] of [['UA', UA], ['UA2', UA2]]) assert.deepEqual(await view(api, user), before[name], name);
    // A revoked share and no share still read nothing.
    for (const [name, user] of [['UC', UC], ['UD', UD]]) assert.deepEqual(await view(api, user), before[name], name);
    // No signed-in user reads nothing.
    const nobody = await view(api, null);
    assert.deepEqual([nobody.messages, nobody.reads, nobody.unread], [[], 0, []]);

    // A partner still cannot post to the internal thread (unchanged write rule), and the owner still can.
    await assert.rejects(asUser(api, UB, `INSERT INTO public.check_messages (check_id, sender_id, body) VALUES ($1::uuid, $2::uuid, 'x')`, [CHECK_1, UB]),
      (e) => e.code === '42501');
    assert.equal((await asUser(api, UA, `INSERT INTO public.check_messages (check_id, sender_id, body) VALUES ($1::uuid, $2::uuid, 'internal: third') RETURNING id`,
      [CHECK_2, UA])).rowCount, 1);
    await superuser.query(`DELETE FROM public.check_messages WHERE body = 'internal: third'`);

    // Run again: a no-op.
    assert.equal(await runFile(owner), null);
    assert.deepEqual((await superuser.query(POLICIES_SQL)).rows, policiesAfter);
    assert.deepEqual((await superuser.query(FUNCTIONS_SQL)).rows, functionsAfter);
    assert.deepEqual((await superuser.query(UNTOUCHED_SQL)).rows, untouchedBefore);
    assert.deepEqual((await superuser.query(ROWS_SQL)).rows, rowsBefore);
  });
});

test('SQL 189 refuses an unexpected policy or function and a missing prerequisite, changing nothing', async (t) => {
  await withPg(t, 'sql189-pg-refuse-', 48950, async ({ superuser, connectAs }) => {
    const owner = await connectAs('checksops_admin');
    const state = async () => [(await superuser.query(POLICIES_SQL)).rows, (await superuser.query(FUNCTIONS_SQL)).rows];
    const refused = async (pattern, label) => {
      const before = await state();
      const error = await runFile(owner);
      assert.equal(error?.code, '55000', label);
      assert.match(error.message, pattern, label);
      assert.deepEqual(await state(), before, label);
    };

    // A policy of this file's name that is not FOR SELECT TO authenticated: refused and left as it was.
    for (const [table, name] of [['check_messages', 'aws_select_check_messages'], ['check_message_reads', 'aws_select_check_message_reads']]) {
      const original = `CREATE POLICY ${name} ON public.${table} FOR SELECT TO authenticated USING (public.aws_can_access_check(check_id))`;
      for (const shape of ['FOR ALL TO authenticated USING (true) WITH CHECK (true)', 'FOR SELECT TO checksops USING (true)',
        'AS RESTRICTIVE FOR SELECT TO authenticated USING (true)']) {
        await superuser.query(`DROP POLICY ${name} ON public.${table}; CREATE POLICY ${name} ON public.${table} ${shape}`);
        await refused(new RegExp(`^sql189_unexpected_policy: public\\.${table}\\.${name} is not a permissive FOR SELECT TO authenticated policy$`), `${name} ${shape}`);
      }
      await superuser.query(`DROP POLICY ${name} ON public.${table}; ${original}`);

      // Another permissive policy that lets a SELECT through would keep the partner reading.
      for (const shape of ['FOR SELECT TO authenticated USING (public.aws_can_access_check(check_id))', 'FOR ALL TO authenticated USING (true)']) {
        await superuser.query(`CREATE POLICY other_read ON public.${table} ${shape}`);
        await refused(new RegExp(`^sql189_unexpected_policy: public\\.${table}\\.other_read also lets a SELECT through$`), `${table} other ${shape}`);
        await superuser.query(`DROP POLICY other_read ON public.${table}`);
      }
      // A restrictive policy or one for another command does not let a SELECT through: not refused.
      await superuser.query(`CREATE POLICY other_insert ON public.${table} FOR INSERT TO authenticated WITH CHECK (true)`);
      await superuser.query(`CREATE POLICY other_restrict ON public.${table} AS RESTRICTIVE FOR SELECT TO authenticated USING (true)`);
    }
    assert.equal(await runFile(owner), null);

    // The function with another shape.
    await superuser.query('ALTER FUNCTION public.get_check_unread_counts() SECURITY INVOKER');
    await refused(/^sql189_unexpected_function: public\.get_check_unread_counts\(\) is not the SECURITY DEFINER function/, 'invoker');
    await superuser.query('ALTER FUNCTION public.get_check_unread_counts() SECURITY DEFINER');

    const missing = async (expected) => refused(new RegExp(`^sql189_prerequisite_missing: ${expected.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`), expected);
    await superuser.query('ALTER TABLE public.check_messages DISABLE ROW LEVEL SECURITY');
    await missing('row level security on public.check_messages');
    await superuser.query('ALTER TABLE public.check_messages ENABLE ROW LEVEL SECURITY');
    await superuser.query('ALTER TABLE public.check_message_reads DISABLE ROW LEVEL SECURITY');
    await missing('row level security on public.check_message_reads');
    await superuser.query('ALTER TABLE public.check_message_reads ENABLE ROW LEVEL SECURITY');
    await superuser.query('DROP FUNCTION public.get_check_unread_counts()');
    await missing('public.get_check_unread_counts()');
    await superuser.query('DROP FUNCTION public.aws_can_access_check_non_partner(uuid) CASCADE');
    await missing('public.aws_can_access_check_non_partner(uuid), public.get_check_unread_counts()');
    await superuser.query('ALTER TABLE public.check_message_reads DROP COLUMN last_read_at');
    await missing('public.check_message_reads.last_read_at, public.aws_can_access_check_non_partner(uuid), public.get_check_unread_counts()');
    await superuser.query('DROP TABLE public.check_messages');
    await missing('public.check_messages, public.check_message_reads.last_read_at, public.aws_can_access_check_non_partner(uuid), public.get_check_unread_counts()');
  });
});
