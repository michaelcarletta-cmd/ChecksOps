/**
 * SQL 178 (aws/workflows/sql/178_partner_shared_check_messages.sql) on PostgreSQL 16, run as a non-superuser owner
 * (checksops_admin, production's admin login) on public.shared_check_messages and public.shared_checks as the AWS RLS
 * set leaves them: RLS on, aws_write_shared_check_messages (FOR ALL, aws_can_write_check: the check's own company only,
 * SQL 90), aws_select_shared_check_messages and aws_select_shared_checks (aws_can_access_check: the check's company or
 * a target of an unrevoked share). The API is simulated as it runs: the checksops login (a member of authenticated)
 * with request.app_user_id set for the transaction.
 *
 * Owner 2026-12-04: "partners shared on a check cannot send a message . it says new row violates row-level security
 * policy for table "shared_check_messages"".
 *
 *   - before the file a partner's message is refused (42501, the owner's error) and the check's company posts;
 *   - after it a member of a company on an unrevoked share (target, or source of a reshare) posts its own message as
 *     that company, and the API's INSERT ... RETURNING reads it back;
 *   - still refused: another user's id as sender, a company the caller is not a member of, a company not on the share,
 *     a revoked share, a check not shared, no signed-in user; a partner still cannot UPDATE or DELETE a message;
 *   - nothing else changes (the other policies, grants, RLS, triggers) and the file run again is a no-op;
 *   - it refuses (55000) with sql178_unexpected_policy and sql178_prerequisite_missing, changing nothing.
 *
 * Run: node --test aws/tests/sql178-partner-shared-check-messages-pg.test.mjs (needs PostgreSQL 16; as root the PG
 * helpers run the server as the ubuntu account).
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { pgSkipReason, startPg } from './helpers/stakeholder-policies-pg.mjs';
import { A, B, C, CHECK_1, CHECK_2, D, E, SCHEMA, UA, UB, UBD, UC, UD, UE } from './helpers/sql178-shared-check-messages-schema.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '../..');
const TEXT = fs.readFileSync(path.join(ROOT, 'aws/workflows/sql/178_partner_shared_check_messages.sql'), 'utf8');
const POLICY = 'aws_partner_insert_shared_check_messages';

const POLICIES_SQL = `SELECT c.relname, p.polname, p.polcmd, p.polpermissive,
       (SELECT array_agg(r.rolname::text ORDER BY r.rolname) FROM pg_catalog.pg_roles r WHERE r.oid = ANY (p.polroles)) AS roles,
       pg_catalog.pg_get_expr(p.polqual, p.polrelid) AS qual, pg_catalog.pg_get_expr(p.polwithcheck, p.polrelid) AS withcheck
  FROM pg_catalog.pg_policy p JOIN pg_catalog.pg_class c ON c.oid = p.polrelid ORDER BY c.relname, p.polname`;
/** Everything else the file must not change. */
const UNTOUCHED_SQL = `SELECT c.relname, c.relacl::text AS acl, c.relrowsecurity, c.relforcerowsecurity,
       (SELECT count(*) FROM pg_catalog.pg_trigger t WHERE t.tgrelid = c.oid) AS triggers,
       (SELECT count(*) FROM pg_catalog.pg_attribute a WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped) AS columns
  FROM pg_catalog.pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relkind = 'r' ORDER BY c.relname`;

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
const post = (api, user, { check = CHECK_1, sender = user, tenant, body = 'hello' }) => asUser(api, user,
  `INSERT INTO public.shared_check_messages (check_id, sender_user_id, sender_tenant_id, body)
   VALUES ($1::uuid, $2::uuid, $3::uuid, $4) RETURNING id, sender_user_id, sender_tenant_id, body`, [check, sender, tenant, body]);
const refusedByRls = (e) => e.code === '42501' && /new row violates row-level security policy for table "shared_check_messages"/.test(e.message);

test('SQL 178: a party to an active share posts its own message; everything else stays refused and unchanged', async (t) => {
  await withPg(t, 'sql178-pg-', 47800, async ({ superuser, connectAs }) => {
    const owner = await connectAs('checksops_admin');
    const api = await connectAs('checksops');

    // Before: the owner's report. The check's company posts; the partner is refused by RLS.
    assert.equal((await post(api, UA, { tenant: A, body: 'from A' })).rowCount, 1);
    await assert.rejects(post(api, UB, { tenant: B }), refusedByRls);

    const policiesBefore = (await superuser.query(POLICIES_SQL)).rows;
    const untouchedBefore = (await superuser.query(UNTOUCHED_SQL)).rows;
    assert.equal(await runFile(owner), null);

    // The one new policy, permissive, INSERT, authenticated.
    const policiesAfter = (await superuser.query(POLICIES_SQL)).rows;
    const added = policiesAfter.filter((p) => p.polname === POLICY);
    assert.equal(added.length, 1);
    assert.deepEqual([added[0].relname, added[0].polcmd, added[0].polpermissive, added[0].roles, added[0].qual],
      ['shared_check_messages', 'a', true, ['authenticated'], null]);
    assert.match(added[0].withcheck, /sender_user_id = auth\.uid\(\)/);
    assert.match(added[0].withcheck, /aws_can_write_tenant\(sender_tenant_id\)/);
    assert.match(added[0].withcheck, /revoked_at IS NULL/);
    assert.deepEqual(policiesAfter.filter((p) => p.polname !== POLICY), policiesBefore);
    assert.deepEqual((await superuser.query(UNTOUCHED_SQL)).rows, untouchedBefore);
    assert.match((await superuser.query(
      `SELECT obj_description(oid, 'pg_policy') AS d FROM pg_catalog.pg_policy WHERE polname = $1`, [POLICY])).rows[0].d, /^SQL 178: /);

    // After: B's member posts as B (target of A's share) and reads it back (the API's RETURNING *).
    const fromB = await post(api, UB, { tenant: B, body: 'from B' });
    assert.deepEqual(fromB.rows.map((r) => [r.sender_user_id, r.sender_tenant_id, r.body]), [[UB, B, 'from B']]);
    // E's member posts on B's reshare; BD posts as B.
    assert.equal((await post(api, UE, { tenant: E, body: 'from E' })).rowCount, 1);
    assert.equal((await post(api, UBD, { tenant: B, body: 'from BD as B' })).rowCount, 1);
    // The check's company still posts.
    assert.equal((await post(api, UA, { tenant: A, body: 'from A again' })).rowCount, 1);

    // Still refused.
    for (const [label, user, opts] of [
      ['another user as sender', UB, { sender: UA, tenant: B }],
      ['a company the caller is not a member of', UB, { tenant: A }],
      ['a company the caller is not a member of (E)', UB, { tenant: E }],
      ['a member company that is not on the share', UBD, { tenant: D }],
      ['a revoked share', UC, { tenant: C }],
      ['a company on no share', UD, { tenant: D }],
      ['a check not shared', UB, { check: CHECK_2, tenant: B }],
    ]) {
      await assert.rejects(post(api, user, opts), refusedByRls, label);
    }
    await assert.rejects(post(api, null, { sender: UB, tenant: B }), refusedByRls, 'no signed-in user');

    // A partner still cannot change or remove a message, its own included.
    const id = fromB.rows[0].id;
    assert.equal((await asUser(api, UB, `UPDATE public.shared_check_messages SET body = 'edited' WHERE id = $1`, [id])).rowCount, 0);
    assert.equal((await asUser(api, UB, 'DELETE FROM public.shared_check_messages WHERE id = $1', [id])).rowCount, 0);
    assert.deepEqual((await superuser.query('SELECT body FROM public.shared_check_messages WHERE id = $1', [id])).rows, [{ body: 'from B' }]);
    // Reading is unchanged: B reads the thread (everything on CHECK_1); D reads nothing.
    assert.equal((await asUser(api, UB, 'SELECT count(*)::int AS n FROM public.shared_check_messages')).rows[0].n, 5);
    assert.equal((await asUser(api, UD, 'SELECT count(*)::int AS n FROM public.shared_check_messages')).rows[0].n, 0);

    // Run again: a no-op.
    assert.equal(await runFile(owner), null);
    assert.deepEqual((await superuser.query(POLICIES_SQL)).rows, policiesAfter);
    assert.deepEqual((await superuser.query(UNTOUCHED_SQL)).rows, untouchedBefore);
    assert.equal((await superuser.query('SELECT count(*)::int AS n FROM public.shared_check_messages')).rows[0].n, 5);
  });
});

test('SQL 178 refuses a policy of its name with another shape and a missing prerequisite, changing nothing', async (t) => {
  await withPg(t, 'sql178-pg-refuse-', 47900, async ({ superuser, connectAs }) => {
    const owner = await connectAs('checksops_admin');

    // A policy of this name that is not FOR INSERT TO authenticated: refused and left as it was.
    for (const shape of ['FOR ALL TO authenticated USING (true) WITH CHECK (true)', 'FOR INSERT TO checksops WITH CHECK (true)',
      'AS RESTRICTIVE FOR INSERT TO authenticated WITH CHECK (true)']) {
      await superuser.query(`CREATE POLICY ${POLICY} ON public.shared_check_messages ${shape}`);
      const before = (await superuser.query(POLICIES_SQL)).rows;
      const error = await runFile(owner);
      assert.equal(error?.code, '55000', shape);
      assert.match(error.message, /^sql178_unexpected_policy: /, shape);
      assert.deepEqual((await superuser.query(POLICIES_SQL)).rows, before, shape);
      await superuser.query(`DROP POLICY ${POLICY} ON public.shared_check_messages`);
    }

    const refusal = async (expected) => {
      const before = (await superuser.query(POLICIES_SQL)).rows;
      const error = await runFile(owner);
      assert.equal(error?.code, '55000', expected);
      assert.equal(error.message, `sql178_prerequisite_missing: ${expected}`);
      assert.deepEqual((await superuser.query(POLICIES_SQL)).rows, before, expected);
    };
    await superuser.query('ALTER TABLE public.shared_check_messages DISABLE ROW LEVEL SECURITY');
    await refusal('row level security on public.shared_check_messages');
    await superuser.query('ALTER TABLE public.shared_check_messages ENABLE ROW LEVEL SECURITY');
    await superuser.query('ALTER TABLE public.shared_checks DROP COLUMN revoked_at');
    await refusal('public.shared_checks.revoked_at');
    await superuser.query('DROP FUNCTION public.aws_can_write_tenant(uuid) CASCADE');
    await refusal('public.shared_checks.revoked_at, public.aws_can_write_tenant(uuid)');
    await superuser.query('DROP TABLE public.shared_check_messages');
    await refusal('public.shared_check_messages, public.shared_checks.revoked_at, public.aws_can_write_tenant(uuid)');
  });
});
