/**
 * SQL 187 (aws/workflows/sql/187_partner_api_connections.sql) on PostgreSQL 16, run as the non-superuser owner
 * checksops_admin (production's admin login) on the release fixture (helpers/release-sql-pg.mjs) with the
 * check_intake_items columns the file reads, SQL 90's aws_is_platform_owner_user sliced from its file, and default privileges
 * that would grant new tables and functions to the API roles. Calls are made as checksops (the API login), for an application user
 * where the API would set one.
 *
 * Owner 2026-12-07: "I want a user to be able to upload a check in Claim Titan so that is captures everything as it
 * would if it was uploaded in ChecksOps. I want the Check to also show in ChecksOps if uploaded through Claim Titan",
 * then "go with the API upload and start building phase 1".
 *
 *   - the file: four tables with row level security, no policy and no grant despite the default privileges; each
 *     function's owner, DEFINER, search_path and EXECUTE; the trigger; run again, nothing changes;
 *   - the platform owner (owner 2026-12-07: "For right now the platform tenant can create the API keys") creates a
 *     connection for a company and names the member it acts as; no user, a member of the company, an unknown company,
 *     an acting user who is not a member, bad input and the authenticated role are refused; at most 10 active per
 *     company; the list never carries the key hash;
 *   - a key authenticates with its id and hash; an unknown key and a wrong hash read invalid_key, a full minute reads
 *     rate_limited, an acting user who left the company reads connection_suspended;
 *   - the acting user links a check of the company (check.created queued) and reads it back by id, by partner claim id
 *     and by idempotency key; another user, another company's check, a repeated key and an unlinked check are refused
 *     or read nothing;
 *   - a linked check's status and read status changes queue check.status_changed (with previous_status), check.read and
 *     check.read_failed; other changes and unlinked checks queue nothing; a failing queue never fails the change;
 *   - the sender: no webhook address closes events as no_endpoint; with one, claim, a failed attempt (retried after a
 *     minute), a second attempt delivered; the 8th failure is final;
 *   - revoke: only the platform owner; revoked, the key no longer authenticates, partner calls are not_authorized and
 *     nothing more is queued;
 *   - the file refuses (55000) a missing prerequisite and a table of its name with other columns, changing nothing.
 *
 * Run: node --test aws/tests/sql187-partner-api-connections-pg.test.mjs (needs PostgreSQL 16; as root the PG helpers
 * run the server as the ubuntu account).
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { CHECK_A, MEMBER_A, MEMBER_B, PLATFORM_OWNER, TENANT_A, TENANT_B, pgSkipReason, releaseFixture } from './helpers/release-sql-pg.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '../..');
const TEXT = fs.readFileSync(path.join(ROOT, 'aws/workflows/sql/187_partner_api_connections.sql'), 'utf8');
const SQL90 = fs.readFileSync(path.join(ROOT, 'aws/workflows/sql/90_users_only_tenant_roles.sql'), 'utf8');

const TABLES = Object.freeze([
  'partner_api_connections', 'partner_api_check_links', 'partner_api_events', 'partner_api_rate_windows',
]);
/** Functions only the owner may run (helpers and the trigger function). */
const INTERNAL_FNS = Object.freeze([
  'public.aws_partner_api_check_snapshot(uuid, uuid)',
  'public.aws_partner_api_enqueue(uuid, text, text, jsonb)',
  'public.aws_partner_api_caller_connection(uuid)',
  'public.aws_partner_api_on_check_change()',
]);
/** Functions the API login may run. */
const API_FNS = Object.freeze([
  'public.aws_partner_api_authenticate(text, text)',
  'public.aws_partner_api_create_connection(uuid, uuid, text, text, text, text, text)',
  'public.aws_partner_api_set_webhook(uuid, text)',
  'public.aws_partner_api_revoke_connection(uuid)',
  'public.aws_partner_api_list_connections(uuid)',
  'public.aws_partner_api_find_request(uuid, text)',
  'public.aws_partner_api_link_check(uuid, uuid, text, text, text, text)',
  'public.aws_partner_api_get_check(uuid, uuid)',
  'public.aws_partner_api_list_checks(uuid, text, integer)',
  'public.aws_partner_api_list_events(uuid, bigint, integer)',
  'public.aws_partner_api_events_claim(integer)',
  'public.aws_partner_api_event_finish(uuid, boolean, integer, text)',
]);

/** A second check of tenant A that no connection files, and a check of tenant B. */
const CHECK_2 = 'c1870000-0000-4000-8000-000000000002';
const CHECK_B = 'c1870000-0000-4000-8000-00000000000b';
const UNKNOWN = 'c1870000-0000-4000-8000-000000000009';
const KEY_ID = 'ck187A0000000001';
const KEY_HASH = 'a'.repeat(64);
const OTHER_HASH = 'b'.repeat(64);
const REQUEST_HASH = 'c'.repeat(64);
const HOOK = 'https://partner.example.invalid/hooks/checksops';

const slice = (text, start, end) => {
  const from = text.indexOf(start);
  const to = from < 0 ? -1 : text.indexOf(end, from + start.length);
  assert.ok(from >= 0 && to > from, `${start} not found`);
  return text.slice(from, to + end.length);
};

/** The columns the file reads that the fixture's check_intake_items lacks, SQL 90's platform owner check and two more checks. */
const EXTRA = `
ALTER TABLE public.check_intake_items
  ADD COLUMN IF NOT EXISTS check_stage text NOT NULL DEFAULT 'review',
  ADD COLUMN IF NOT EXISTS ocr_status text DEFAULT 'pending',
  ADD COLUMN IF NOT EXISTS carrier_name text,
  ADD COLUMN IF NOT EXISTS check_number text,
  ADD COLUMN IF NOT EXISTS amount numeric(12,2),
  ADD COLUMN IF NOT EXISTS issue_date date,
  ADD COLUMN IF NOT EXISTS is_multi_payee boolean DEFAULT false,
  ADD COLUMN IF NOT EXISTS detected_claim_number text,
  ADD COLUMN IF NOT EXISTS created_at timestamptz DEFAULT now(),
  ADD COLUMN IF NOT EXISTS updated_at timestamptz DEFAULT now();
${slice(SQL90, 'CREATE OR REPLACE FUNCTION public.aws_is_platform_owner_user(_user_id uuid)', '$$;')}
UPDATE public.check_intake_items SET status = 'uploaded', carrier_name = 'State Farm Fire Claims', check_number = '113790075',
  amount = 9183.51 WHERE id = '${CHECK_A}';
INSERT INTO public.check_intake_items (id, tenant_id, status) VALUES
  ('${CHECK_2}', '${TENANT_A}', 'uploaded'), ('${CHECK_B}', '${TENANT_B}', 'uploaded');
`;
/** Default privileges that grant new tables and functions to the API roles: the file must leave none on its own. */
const DEFAULT_PRIVILEGES = `ALTER DEFAULT PRIVILEGES FOR ROLE checksops_admin IN SCHEMA public GRANT ALL ON TABLES TO checksops, authenticated;
ALTER DEFAULT PRIVILEGES FOR ROLE checksops_admin IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO authenticated;`;

/** Everything SQL 187 creates: compared before and after a re-run or a refusal. */
const STATE_SQL = `SELECT
  (SELECT pg_catalog.string_agg(pg_catalog.md5(pg_catalog.pg_get_functiondef(p.oid)) || ' ' || COALESCE(p.proacl::text, ''), ';' ORDER BY p.oid::regprocedure::text)
     FROM pg_catalog.pg_proc p WHERE p.proname LIKE 'aws\\_partner\\_api\\_%') AS fns,
  (SELECT pg_catalog.string_agg(c.relname || ':' || c.relrowsecurity || ':' || c.relforcerowsecurity || ':' || COALESCE(c.relacl::text, '') || ':' ||
       (SELECT pg_catalog.string_agg(a.attname || ' ' || pg_catalog.format_type(a.atttypid, a.atttypmod), ',' ORDER BY a.attnum)
          FROM pg_catalog.pg_attribute a WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped), ';' ORDER BY c.relname)
     FROM pg_catalog.pg_class c WHERE c.relname LIKE 'partner\\_api\\_%' AND c.relkind = 'r') AS tables,
  (SELECT pg_catalog.string_agg(pg_catalog.pg_get_indexdef(i.indexrelid), ';' ORDER BY i.indexrelid::regclass::text)
     FROM pg_catalog.pg_index i JOIN pg_catalog.pg_class c ON c.oid = i.indrelid WHERE c.relname LIKE 'partner\\_api\\_%') AS indexes,
  (SELECT pg_catalog.string_agg(pg_catalog.pg_get_constraintdef(k.oid), ';' ORDER BY k.conname)
     FROM pg_catalog.pg_constraint k JOIN pg_catalog.pg_class c ON c.oid = k.conrelid WHERE c.relname LIKE 'partner\\_api\\_%') AS constraints,
  (SELECT pg_catalog.string_agg(pg_catalog.pg_get_triggerdef(t.oid), ';' ORDER BY t.tgname)
     FROM pg_catalog.pg_trigger t WHERE t.tgname LIKE 'aws\\_partner\\_api\\_%' AND NOT t.tgisinternal) AS triggers,
  (SELECT count(*)::int FROM pg_catalog.pg_policy p JOIN pg_catalog.pg_class c ON c.oid = p.polrelid WHERE c.relname LIKE 'partner\\_api\\_%') AS policies`;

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
  const fx = await releaseFixture(pg, prefix, port, { extra: [EXTRA, DEFAULT_PRIVILEGES] });
  try {
    await fn(fx);
  } finally {
    await fx.close();
  }
}

async function asOwner(connectAs, sql, params = []) {
  const owner = await connectAs('checksops_admin');
  try {
    return await owner.query(sql, params);
  } finally {
    await owner.end();
  }
}

/** The file as checksops_admin; the error or null. */
async function runFile(connectAs) {
  try {
    await asOwner(connectAs, TEXT);
    return null;
  } catch (error) {
    return error;
  }
}

/** One statement as checksops for an application user (or none), in one transaction. */
async function asApi(connectAs, user, sql, params = [], { role = null } = {}) {
  const c = await connectAs('checksops');
  try {
    await c.query('BEGIN');
    if (role) await c.query(`SET LOCAL ROLE ${role}`);
    if (user) await c.query("SELECT set_config('request.app_user_id', $1, true)", [user]);
    const result = await c.query(sql, params);
    await c.query('COMMIT');
    return { rows: result.rows, error: null };
  } catch (error) {
    await c.query('ROLLBACK').catch(() => {});
    return { rows: null, error };
  } finally {
    await c.end();
  }
}
/** A function returning one jsonb value, as checksops for `user`. */
const call = async (cx, user, expr, params = [], opts = {}) => {
  const r = await asApi(cx, user, `SELECT ${expr} AS r`, params, opts);
  return { ...r, result: r.rows?.[0]?.r ?? null };
};
const create = (cx, user, tenant, { acting = MEMBER_A, partner = 'claimtitan', label = 'ClaimTitan', keyId = KEY_ID, keyHash = KEY_HASH, url = null } = {}, opts = {}) =>
  call(cx, user, 'public.aws_partner_api_create_connection($1::uuid, $2::uuid, $3, $4, $5, $6, $7)', [tenant, acting, partner, label, keyId, keyHash, url], opts);
const authenticate = (cx, keyId, keyHash) => call(cx, null, 'public.aws_partner_api_authenticate($1, $2)', [keyId, keyHash]);
const link = (cx, user, conn, check, { claim = '41116', reference = 'Check #113790075', key = 'req-1', hash = REQUEST_HASH } = {}) =>
  call(cx, user, 'public.aws_partner_api_link_check($1::uuid, $2::uuid, $3, $4, $5, $6)', [conn, check, claim, reference, key, hash]);

const fnInfo = async (admin, identity) => (await admin.query(`SELECT pg_catalog.pg_get_userbyid(p.proowner) AS owner, p.prosecdef, p.proconfig,
    (SELECT pg_catalog.array_agg(g.name ORDER BY g.name)::text[] FROM (SELECT CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_catalog.pg_get_userbyid(a.grantee)::text END AS name
       FROM pg_catalog.aclexplode(p.proacl) a WHERE a.privilege_type = 'EXECUTE') g) AS execute
  FROM pg_catalog.pg_proc p WHERE p.oid = $1::regprocedure`, [identity])).rows[0];
const events = async (admin, check = null) => (await admin.query(`SELECT id::text, sequence::int, event_type, status, attempts, payload, last_status_code, last_error,
    check_id::text FROM public.partner_api_events WHERE $1::uuid IS NULL OR check_id = $1::uuid ORDER BY sequence`, [check])).rows;
const state = async (admin) => JSON.stringify((await admin.query(STATE_SQL)).rows[0]);

test('PostgreSQL 16: SQL 187 gives a company a partner API connection: a key that authenticates, checks the partner filed, events for what happens to them, and their webhook delivery; every other caller refused; re-run a no-op', { timeout: 300000 }, async (t) => withPg(t, 'pg-sql187-', 61870, async ({ admin, connectAs }) => {
  for (const table of TABLES) {
    assert.equal((await admin.query('SELECT pg_catalog.to_regclass($1) IS NULL AS absent', [`public.${table}`])).rows[0].absent, true);
  }

  assert.equal(await runFile(connectAs), null);

  // The tables: owned by the admin login, RLS on, no policy, and no grant despite the default privileges.
  for (const table of TABLES) {
    const info = (await admin.query(`SELECT pg_catalog.pg_get_userbyid(c.relowner) AS owner, c.relrowsecurity, c.relforcerowsecurity,
        (SELECT count(*)::int FROM pg_catalog.aclexplode(c.relacl) a WHERE a.grantee <> c.relowner) AS other_grants,
        (SELECT count(*)::int FROM pg_catalog.pg_policy p WHERE p.polrelid = c.oid) AS policies
      FROM pg_catalog.pg_class c WHERE c.oid = $1::regclass`, [`public.${table}`])).rows[0];
    assert.deepEqual(info, { owner: 'checksops_admin', relrowsecurity: true, relforcerowsecurity: false, other_grants: 0, policies: 0 }, table);
    for (const role of [null, 'authenticated']) {
      const read = await asApi(connectAs, MEMBER_A, `SELECT 1 FROM public.${table} LIMIT 1`, [], { role });
      assert.equal(read.error?.code, '42501', `${table} read as ${role || 'checksops'}`);
    }
  }
  // The functions: owner-only helpers, and the API login's.
  for (const fn of INTERNAL_FNS) {
    const info = await fnInfo(admin, fn);
    assert.equal(info.owner, 'checksops_admin', fn);
    assert.deepEqual(info.execute, ['checksops_admin'], fn);
  }
  for (const fn of API_FNS) {
    const info = await fnInfo(admin, fn);
    assert.equal(info.owner, 'checksops_admin', fn);
    assert.equal(info.prosecdef, true, fn);
    assert.deepEqual(info.proconfig, ['search_path=public', 'row_security=off'], fn);
    assert.deepEqual(info.execute, ['checksops', 'checksops_admin'], fn);
  }
  assert.equal((await admin.query(`SELECT count(*)::int AS n FROM pg_catalog.pg_proc WHERE proname LIKE 'aws\\_partner\\_api\\_%'`)).rows[0].n,
    INTERNAL_FNS.length + API_FNS.length);
  assert.match((await admin.query(`SELECT pg_catalog.pg_get_triggerdef(t.oid) AS def FROM pg_catalog.pg_trigger t WHERE t.tgname = 'aws_partner_api_check_change'`)).rows[0].def,
    /AFTER UPDATE ON public\.check_intake_items FOR EACH ROW WHEN .*status.*ocr_status.* EXECUTE FUNCTION (public\.)?aws_partner_api_on_check_change\(\)/s);

  // Run again: nothing changes.
  const before = await state(admin);
  assert.equal(await runFile(connectAs), null);
  assert.equal(await state(admin), before);

  // Create: only the platform owner; refused for no user, a member of the company, an unknown company, an acting user
  // who is not a member of it, bad input and the authenticated role.
  assert.equal((await create(connectAs, null, TENANT_A)).error?.code, '42501');
  assert.equal((await create(connectAs, MEMBER_A, TENANT_A)).error?.code, '42501');
  assert.equal((await create(connectAs, MEMBER_B, TENANT_A)).error?.code, '42501');
  const noTenant = await create(connectAs, PLATFORM_OWNER, UNKNOWN);
  assert.equal(noTenant.error?.code, 'P0002');
  assert.match(noTenant.error.message, /tenant_not_found/);
  for (const acting of [MEMBER_B, PLATFORM_OWNER, null]) {
    assert.match((await create(connectAs, PLATFORM_OWNER, TENANT_A, { acting })).error?.message || '', /invalid_acting_user/);
  }
  assert.match((await create(connectAs, PLATFORM_OWNER, TENANT_A, { partner: 'Claim Titan!' })).error?.message || '', /invalid_partner/);
  assert.match((await create(connectAs, PLATFORM_OWNER, TENANT_A, { label: '  ' })).error?.message || '', /invalid_label/);
  assert.match((await create(connectAs, PLATFORM_OWNER, TENANT_A, { keyId: 'short' })).error?.message || '', /invalid_key/);
  assert.match((await create(connectAs, PLATFORM_OWNER, TENANT_A, { keyHash: 'not-a-hash' })).error?.message || '', /invalid_key/);
  assert.match((await create(connectAs, PLATFORM_OWNER, TENANT_A, { url: 'http://partner.example.invalid/hook' })).error?.message || '', /invalid_webhook_url/);
  const asAuthenticated = await create(connectAs, PLATFORM_OWNER, TENANT_A, {}, { role: 'authenticated' });
  assert.equal(asAuthenticated.error?.code, '42501');
  assert.match(asAuthenticated.error.message, /permission denied for function/);
  assert.equal((await admin.query('SELECT count(*)::int AS n FROM public.partner_api_connections')).rows[0].n, 0);

  // The platform owner creates the connection; the member it names is its acting user.
  const created = await create(connectAs, PLATFORM_OWNER, TENANT_A);
  assert.equal(created.error, null, created.error?.message);
  const CONN = created.result.connection_id;
  assert.deepEqual({ ...created.result, connection_id: null }, {
    ok: true, connection_id: null, tenant_id: TENANT_A, partner: 'claimtitan', label: 'ClaimTitan', key_id: KEY_ID,
    webhook_url: null, webhook_secret_version: 1, acting_user_id: MEMBER_A,
  });
  // The same key id cannot be used twice.
  assert.equal((await create(connectAs, PLATFORM_OWNER, TENANT_A)).error?.code, '23505');
  assert.deepEqual((await admin.query('SELECT acting_user_id::text, created_by::text FROM public.partner_api_connections WHERE id = $1', [CONN])).rows[0],
    { acting_user_id: MEMBER_A, created_by: PLATFORM_OWNER });

  // The list never carries the key hash; a member of the company cannot read it.
  const listed = await call(connectAs, PLATFORM_OWNER, 'public.aws_partner_api_list_connections($1::uuid)', [TENANT_A]);
  assert.equal(listed.result.length, 1);
  assert.equal(listed.result[0].connection_id, CONN);
  assert.equal(listed.result[0].status, 'active');
  assert.equal(listed.result[0].tenant_id, TENANT_A);
  assert.deepEqual((await call(connectAs, PLATFORM_OWNER, 'public.aws_partner_api_list_connections($1::uuid)', [TENANT_B])).result, []);
  assert.equal((await call(connectAs, PLATFORM_OWNER, 'public.aws_partner_api_list_connections($1::uuid)', [null])).result.length, 1);
  assert.equal((await call(connectAs, MEMBER_A, 'public.aws_partner_api_list_connections($1::uuid)', [TENANT_A])).error?.code, '42501');
  assert.equal(JSON.stringify(listed.result).includes(KEY_HASH), false);
  assert.equal('key_hash' in listed.result[0], false);
  assert.equal((await call(connectAs, MEMBER_B, 'public.aws_partner_api_list_connections($1::uuid)', [TENANT_A])).error?.code, '42501');

  // Authenticate: the key, a wrong hash, an unknown key.
  const ok = await authenticate(connectAs, KEY_ID, KEY_HASH);
  assert.deepEqual(ok.result, { ok: true, connection_id: CONN, tenant_id: TENANT_A, acting_user_id: MEMBER_A, partner: 'claimtitan', webhook_configured: false });
  assert.deepEqual((await authenticate(connectAs, KEY_ID, OTHER_HASH)).result, { ok: false, error: 'invalid_key' });
  assert.deepEqual((await authenticate(connectAs, 'ck187Unknown00001', KEY_HASH)).result, { ok: false, error: 'invalid_key' });
  assert.deepEqual((await authenticate(connectAs, null, KEY_HASH)).result, { ok: false, error: 'invalid_key' });
  assert.equal((await admin.query('SELECT last_used_at IS NOT NULL AS used FROM public.partner_api_connections WHERE id = $1', [CONN])).rows[0].used, true);
  // A wrong hash is not counted against the connection.
  assert.equal((await admin.query('SELECT COALESCE(sum(requests), 0)::int AS n FROM public.partner_api_rate_windows WHERE connection_id = $1', [CONN])).rows[0].n, 1);
  // A full minute (this one and the next, so the test cannot straddle a boundary): rate_limited.
  await admin.query(`INSERT INTO public.partner_api_rate_windows (connection_id, window_start, requests)
    SELECT $1::uuid, date_trunc('minute', clock_timestamp()) + n * interval '1 minute', 1000 FROM generate_series(0, 1) n
    ON CONFLICT (connection_id, window_start) DO UPDATE SET requests = 1000`, [CONN]);
  const limited = await authenticate(connectAs, KEY_ID, KEY_HASH);
  assert.equal(limited.result.ok, false);
  assert.equal(limited.result.error, 'rate_limited');
  assert.ok(limited.result.retry_after_seconds >= 1 && limited.result.retry_after_seconds <= 60, String(limited.result.retry_after_seconds));
  await admin.query('DELETE FROM public.partner_api_rate_windows');
  // The acting user leaves the company: suspended, and partner calls refused; back again, it works.
  await admin.query('DELETE FROM public.tenant_users WHERE tenant_id = $1 AND user_id = $2', [TENANT_A, MEMBER_A]);
  assert.deepEqual((await authenticate(connectAs, KEY_ID, KEY_HASH)).result, { ok: false, error: 'connection_suspended' });
  assert.equal((await link(connectAs, MEMBER_A, CONN, CHECK_A)).error?.code, '42501');
  await admin.query(`INSERT INTO public.tenant_users (tenant_id, user_id, role) VALUES ($1, $2, 'viewer')`, [TENANT_A, MEMBER_A]);
  assert.equal((await authenticate(connectAs, KEY_ID, KEY_HASH)).result.ok, true);

  // Link: only the acting user, only a check of the company, valid input.
  assert.equal((await link(connectAs, null, CONN, CHECK_A)).error?.code, '42501');
  assert.equal((await link(connectAs, MEMBER_B, CONN, CHECK_A)).error?.code, '42501');
  assert.equal((await link(connectAs, MEMBER_A, CONN, CHECK_B)).error?.code, 'P0002');
  assert.equal((await link(connectAs, MEMBER_A, CONN, UNKNOWN)).error?.code, 'P0002');
  assert.match((await link(connectAs, MEMBER_A, CONN, CHECK_A, { claim: ' ' })).error?.message || '', /invalid_external_claim_id/);
  assert.match((await link(connectAs, MEMBER_A, CONN, CHECK_A, { key: '' })).error?.message || '', /invalid_idempotency_key/);
  assert.match((await link(connectAs, MEMBER_A, CONN, CHECK_A, { hash: 'nope' })).error?.message || '', /invalid_request_hash/);
  assert.deepEqual(await events(admin), []);

  const linked = await link(connectAs, MEMBER_A, CONN, CHECK_A);
  assert.equal(linked.error, null, linked.error?.message);
  assert.equal(linked.result.check_id, CHECK_A);
  const snapshot = linked.result.check;
  assert.deepEqual(
    { ...snapshot, created_at: null, updated_at: null },
    {
      id: CHECK_A, external_claim_id: '41116', external_reference: 'Check #113790075', status: 'uploaded', stage: 'review',
      read_status: 'pending', carrier_name: 'State Farm Fire Claims', check_number: '113790075', amount: 9183.51,
      issue_date: null, payee_line: null, is_multi_payee: false, claim_number_on_check: null, deposited_at: null,
      created_at: null, updated_at: null,
    },
  );
  let queued = await events(admin);
  assert.equal(queued.length, 1);
  assert.equal(queued[0].event_type, 'check.created');
  assert.equal(queued[0].status, 'pending');
  assert.deepEqual(queued[0].payload, { type: 'check.created', check: snapshot });
  // The same idempotency key, and the same check under another key, are refused.
  assert.equal((await link(connectAs, MEMBER_A, CONN, CHECK_2)).error?.code, '23505');
  assert.equal((await link(connectAs, MEMBER_A, CONN, CHECK_A, { key: 'req-2' })).error?.code, '23505');

  // Reads for the partner call.
  const found = await call(connectAs, MEMBER_A, 'public.aws_partner_api_find_request($1::uuid, $2)', [CONN, 'req-1']);
  assert.deepEqual(found.result, { found: true, check_id: CHECK_A, request_hash: REQUEST_HASH, check: snapshot });
  assert.deepEqual((await call(connectAs, MEMBER_A, 'public.aws_partner_api_find_request($1::uuid, $2)', [CONN, 'req-9'])).result, { found: false });
  assert.equal((await call(connectAs, MEMBER_B, 'public.aws_partner_api_find_request($1::uuid, $2)', [CONN, 'req-1'])).error?.code, '42501');
  assert.deepEqual((await call(connectAs, MEMBER_A, 'public.aws_partner_api_get_check($1::uuid, $2::uuid)', [CONN, CHECK_A])).result, snapshot);
  // A check filed in ChecksOps itself is not visible to the partner.
  const unlinked = await call(connectAs, MEMBER_A, 'public.aws_partner_api_get_check($1::uuid, $2::uuid)', [CONN, CHECK_2]);
  assert.equal(unlinked.error, null);
  assert.equal(unlinked.result, null);
  assert.equal((await call(connectAs, MEMBER_B, 'public.aws_partner_api_get_check($1::uuid, $2::uuid)', [CONN, CHECK_A])).error?.code, '42501');
  assert.deepEqual((await call(connectAs, MEMBER_A, 'public.aws_partner_api_list_checks($1::uuid, $2, $3)', [CONN, '41116', 50])).result, [snapshot]);
  assert.deepEqual((await call(connectAs, MEMBER_A, 'public.aws_partner_api_list_checks($1::uuid, $2, $3)', [CONN, null, null])).result, [snapshot]);
  assert.deepEqual((await call(connectAs, MEMBER_A, 'public.aws_partner_api_list_checks($1::uuid, $2, $3)', [CONN, 'other-claim', 50])).result, []);

  // The trigger: the check is read, then changes status; other columns and unlinked checks queue nothing.
  await asOwner(connectAs, `UPDATE public.check_intake_items SET ocr_status = 'processing' WHERE id = $1`, [CHECK_A]);
  await asOwner(connectAs, `UPDATE public.check_intake_items SET payee_line = 'Chris Reeves' WHERE id = $1`, [CHECK_A]);
  await asOwner(connectAs, `UPDATE public.check_intake_items SET status = 'needs_review', ocr_status = 'completed' WHERE id = $1`, [CHECK_2]);
  assert.equal((await events(admin)).length, 1);
  await asOwner(connectAs, `UPDATE public.check_intake_items SET ocr_status = 'completed', status = 'needs_review' WHERE id = $1`, [CHECK_A]);
  queued = await events(admin);
  assert.deepEqual(queued.map((e) => e.event_type), ['check.created', 'check.read', 'check.status_changed']);
  assert.equal(queued[1].payload.check.read_status, 'completed');
  assert.equal(queued[1].payload.check.payee_line, 'Chris Reeves');
  assert.equal('previous_status' in queued[1].payload, false);
  assert.equal(queued[2].payload.previous_status, 'uploaded');
  assert.equal(queued[2].payload.check.status, 'needs_review');
  await asOwner(connectAs, `UPDATE public.check_intake_items SET ocr_status = 'failed' WHERE id = $1`, [CHECK_A]);
  assert.equal((await events(admin)).at(-1).event_type, 'check.read_failed');
  // A queue that cannot take the event never fails the change.
  await admin.query('ALTER TABLE public.partner_api_events ADD CONSTRAINT sql187_test_refuse CHECK (false) NOT VALID');
  await asOwner(connectAs, `UPDATE public.check_intake_items SET status = 'endorsements_in_progress' WHERE id = $1`, [CHECK_A]);
  await admin.query('ALTER TABLE public.partner_api_events DROP CONSTRAINT sql187_test_refuse');
  assert.equal((await admin.query('SELECT status FROM public.check_intake_items WHERE id = $1', [CHECK_A])).rows[0].status, 'endorsements_in_progress');
  assert.equal((await events(admin)).length, 4);

  // Events for the partner, in order.
  const all = await call(connectAs, MEMBER_A, 'public.aws_partner_api_list_events($1::uuid, $2::bigint, $3)', [CONN, 0, 200]);
  assert.deepEqual(all.result.map((e) => e.type), ['check.created', 'check.read', 'check.status_changed', 'check.read_failed']);
  assert.deepEqual(Object.keys(all.result[0]).sort(), ['created_at', 'delivery_status', 'id', 'payload', 'sequence', 'type']);
  const after = await call(connectAs, MEMBER_A, 'public.aws_partner_api_list_events($1::uuid, $2::bigint, $3)', [CONN, all.result[1].sequence, 1]);
  assert.deepEqual(after.result.map((e) => e.type), ['check.status_changed']);
  assert.equal((await call(connectAs, MEMBER_B, 'public.aws_partner_api_list_events($1::uuid, $2::bigint, $3)', [CONN, 0, 200])).error?.code, '42501');

  // The sender, no webhook address: every due event is closed as no_endpoint and stays listable.
  const none = await asApi(connectAs, null, 'SELECT * FROM public.aws_partner_api_events_claim(50)');
  assert.equal(none.error, null, none.error?.message);
  assert.equal(none.rows.length, 0);
  assert.deepEqual([...new Set((await events(admin)).map((e) => e.status))], ['no_endpoint']);

  // A webhook address: only the platform owner, only https.
  assert.equal((await call(connectAs, MEMBER_A, 'public.aws_partner_api_set_webhook($1::uuid, $2)', [CONN, HOOK])).error?.code, '42501');
  assert.equal((await call(connectAs, PLATFORM_OWNER, 'public.aws_partner_api_set_webhook($1::uuid, $2)', [UNKNOWN, HOOK])).error?.code, 'P0002');
  assert.match((await call(connectAs, PLATFORM_OWNER, 'public.aws_partner_api_set_webhook($1::uuid, $2)', [CONN, 'ftp://x'])).error?.message || '', /invalid_webhook_url/);
  assert.deepEqual((await call(connectAs, PLATFORM_OWNER, 'public.aws_partner_api_set_webhook($1::uuid, $2)', [CONN, HOOK])).result,
    { ok: true, connection_id: CONN, webhook_url: HOOK, changed: true });
  assert.equal((await authenticate(connectAs, KEY_ID, KEY_HASH)).result.webhook_configured, true);

  // Claim, fail (retried after a minute), claim again, deliver.
  await asOwner(connectAs, `UPDATE public.check_intake_items SET status = 'endorsements_complete' WHERE id = $1`, [CHECK_A]);
  const first = await asApi(connectAs, null, 'SELECT * FROM public.aws_partner_api_events_claim(50)');
  assert.equal(first.rows.length, 1);
  const EVENT = first.rows[0].event_id;
  assert.equal(first.rows[0].event_type, 'check.status_changed');
  assert.equal(first.rows[0].webhook_url, HOOK);
  assert.equal(first.rows[0].webhook_secret_version, 1);
  assert.equal(first.rows[0].attempt, 1);
  assert.equal(first.rows[0].connection_id, CONN);
  assert.equal(first.rows[0].payload.previous_status, 'endorsements_in_progress');
  // Taken: a second sender gets nothing.
  assert.equal((await asApi(connectAs, null, 'SELECT * FROM public.aws_partner_api_events_claim(50)')).rows.length, 0);
  const failed = await asApi(connectAs, null, 'SELECT public.aws_partner_api_event_finish($1::uuid, false, 500, $2) AS s', [EVENT, 'x'.repeat(900)]);
  assert.equal(failed.rows[0].s, 'pending');
  const retry = (await admin.query(`SELECT status, attempts, last_status_code, length(last_error) AS error_length, finished_at,
      round(extract(epoch FROM (next_attempt_at - now())))::int AS wait FROM public.partner_api_events WHERE id = $1`, [EVENT])).rows[0];
  assert.deepEqual({ ...retry, wait: null }, { status: 'pending', attempts: 1, last_status_code: 500, error_length: 500, finished_at: null, wait: null });
  assert.ok(retry.wait >= 55 && retry.wait <= 60, String(retry.wait));
  // Not due yet.
  assert.equal((await asApi(connectAs, null, 'SELECT * FROM public.aws_partner_api_events_claim(50)')).rows.length, 0);
  await admin.query('UPDATE public.partner_api_events SET next_attempt_at = now() WHERE id = $1', [EVENT]);
  const second = await asApi(connectAs, null, 'SELECT * FROM public.aws_partner_api_events_claim(50)');
  assert.equal(second.rows.length, 1);
  assert.equal(second.rows[0].attempt, 2);
  const delivered = await asApi(connectAs, null, 'SELECT public.aws_partner_api_event_finish($1::uuid, true, 200, NULL) AS s', [EVENT]);
  assert.equal(delivered.rows[0].s, 'delivered');
  const done = (await admin.query(`SELECT status, attempts, last_status_code, last_error, delivered_at IS NOT NULL AS delivered, finished_at IS NOT NULL AS finished
    FROM public.partner_api_events WHERE id = $1`, [EVENT])).rows[0];
  assert.deepEqual(done, { status: 'delivered', attempts: 2, last_status_code: 200, last_error: null, delivered: true, finished: true });
  // Finishing an event that is not being sent changes nothing.
  assert.equal((await asApi(connectAs, null, 'SELECT public.aws_partner_api_event_finish($1::uuid, false, 500, NULL) AS s', [EVENT])).rows[0].s, null);
  // A sender that never reported back: taken again after 5 minutes; the 8th failure is final.
  await asOwner(connectAs, `UPDATE public.check_intake_items SET status = 'approved_for_deposit' WHERE id = $1`, [CHECK_A]);
  const third = await asApi(connectAs, null, 'SELECT * FROM public.aws_partner_api_events_claim(50)');
  const EVENT_2 = third.rows[0].event_id;
  await admin.query(`UPDATE public.partner_api_events SET claimed_at = now() - interval '6 minutes', attempts = 7 WHERE id = $1`, [EVENT_2]);
  const again = await asApi(connectAs, null, 'SELECT * FROM public.aws_partner_api_events_claim(50)');
  assert.equal(again.rows.length, 1);
  assert.equal(again.rows[0].attempt, 8);
  assert.equal((await asApi(connectAs, null, 'SELECT public.aws_partner_api_event_finish($1::uuid, false, NULL, NULL) AS s', [EVENT_2])).rows[0].s, 'failed');
  const final = (await admin.query('SELECT status, last_error, finished_at IS NOT NULL AS finished FROM public.partner_api_events WHERE id = $1', [EVENT_2])).rows[0];
  assert.deepEqual(final, { status: 'failed', last_error: 'not_delivered', finished: true });
  // The authenticated role cannot run the sender's functions.
  assert.equal((await asApi(connectAs, null, 'SELECT * FROM public.aws_partner_api_events_claim(50)', [], { role: 'authenticated' })).error?.code, '42501');

  // At most 10 active connections per company.
  for (let i = 2; i <= 10; i += 1) {
    const more = await create(connectAs, PLATFORM_OWNER, TENANT_A, { keyId: `ck187A00000000${String(i).padStart(2, '0')}`, label: `Key ${i}` });
    assert.equal(more.error, null, more.error?.message);
  }
  assert.match((await create(connectAs, PLATFORM_OWNER, TENANT_A, { keyId: 'ck187A0000000011' })).error?.message || '', /too_many_connections/);
  // Another company is not affected, and its connection cannot file this company's check.
  const other = await create(connectAs, PLATFORM_OWNER, TENANT_B, { acting: MEMBER_B, keyId: 'ck187B0000000001' });
  assert.equal(other.error, null, other.error?.message);
  assert.equal((await link(connectAs, MEMBER_B, other.result.connection_id, CHECK_A, { key: 'b-1' })).error?.code, 'P0002');

  // Revoke.
  assert.equal((await call(connectAs, MEMBER_A, 'public.aws_partner_api_revoke_connection($1::uuid)', [CONN])).error?.code, '42501');
  assert.equal((await call(connectAs, null, 'public.aws_partner_api_revoke_connection($1::uuid)', [CONN])).error?.code, '42501');
  assert.equal((await call(connectAs, PLATFORM_OWNER, 'public.aws_partner_api_revoke_connection($1::uuid)', [UNKNOWN])).error?.code, 'P0002');
  await asOwner(connectAs, `UPDATE public.check_intake_items SET status = 'deposited' WHERE id = $1`, [CHECK_A]);
  const beforeRevoke = (await events(admin)).length;
  assert.deepEqual((await call(connectAs, PLATFORM_OWNER, 'public.aws_partner_api_revoke_connection($1::uuid)', [CONN])).result, { ok: true, connection_id: CONN, changed: true });
  assert.deepEqual((await call(connectAs, PLATFORM_OWNER, 'public.aws_partner_api_revoke_connection($1::uuid)', [CONN])).result, { ok: true, connection_id: CONN, changed: false });
  const revoked = (await admin.query('SELECT status, revoked_by::text, revoked_at IS NOT NULL AS stamped FROM public.partner_api_connections WHERE id = $1', [CONN])).rows[0];
  assert.deepEqual(revoked, { status: 'revoked', revoked_by: PLATFORM_OWNER, stamped: true });
  assert.deepEqual((await authenticate(connectAs, KEY_ID, KEY_HASH)).result, { ok: false, error: 'invalid_key' });
  assert.equal((await call(connectAs, MEMBER_A, 'public.aws_partner_api_get_check($1::uuid, $2::uuid)', [CONN, CHECK_A])).error?.code, '42501');
  assert.match((await call(connectAs, PLATFORM_OWNER, 'public.aws_partner_api_set_webhook($1::uuid, $2)', [CONN, null])).error?.message || '', /connection_revoked/);
  // The event queued before the revoke has nowhere to go; nothing more is queued.
  assert.equal((await asApi(connectAs, null, 'SELECT * FROM public.aws_partner_api_events_claim(50)')).rows.length, 0);
  assert.equal((await events(admin)).at(-1).status, 'no_endpoint');
  await asOwner(connectAs, `UPDATE public.check_intake_items SET status = 'needs_review' WHERE id = $1`, [CHECK_A]);
  assert.equal((await events(admin)).length, beforeRevoke);
  // A revoked connection frees a place.
  assert.equal((await create(connectAs, PLATFORM_OWNER, TENANT_A, { keyId: 'ck187A0000000011' })).error, null);

  // Deleting a check removes its link; the events stay.
  await admin.query('DELETE FROM public.check_intake_items WHERE id = $1', [CHECK_A]);
  assert.equal((await admin.query('SELECT count(*)::int AS n FROM public.partner_api_check_links')).rows[0].n, 0);
  assert.equal((await events(admin, CHECK_A)).length, beforeRevoke);

  // Run once more over live rows: nothing changes.
  const rows = (await admin.query('SELECT (SELECT count(*) FROM public.partner_api_connections)::int AS c, (SELECT count(*) FROM public.partner_api_events)::int AS e')).rows[0];
  assert.equal(await runFile(connectAs), null);
  assert.equal(await state(admin), before);
  assert.deepEqual((await admin.query('SELECT (SELECT count(*) FROM public.partner_api_connections)::int AS c, (SELECT count(*) FROM public.partner_api_events)::int AS e')).rows[0], rows);
}));

test('PostgreSQL 16: SQL 187 refuses (55000) a missing prerequisite and a table of its name with other columns, creating nothing', { timeout: 300000 }, async (t) => withPg(t, 'pg-sql187-refuse-', 61871, async ({ admin, connectAs }) => {
  const created = async () => (await admin.query(`SELECT
    (SELECT count(*)::int FROM pg_catalog.pg_class c WHERE c.relname LIKE 'partner\\_api\\_%') AS relations,
    (SELECT count(*)::int FROM pg_catalog.pg_proc p WHERE p.proname LIKE 'aws\\_partner\\_api\\_%') AS functions,
    (SELECT count(*)::int FROM pg_catalog.pg_trigger t WHERE t.tgname LIKE 'aws\\_partner\\_api\\_%') AS triggers`)).rows[0];

  // No aws_is_platform_owner_user, and a column the snapshot reads is gone.
  await admin.query('DROP FUNCTION public.aws_is_platform_owner_user(uuid)');
  await admin.query('ALTER TABLE public.check_intake_items DROP COLUMN detected_claim_number');
  let error = await runFile(connectAs);
  assert.equal(error?.code, '55000');
  assert.equal(error.message, 'sql187_prerequisite_missing: public.aws_is_platform_owner_user(uuid), check_intake_items.detected_claim_number');
  assert.deepEqual(await created(), { relations: 0, functions: 0, triggers: 0 });
  await admin.query(slice(SQL90, 'CREATE OR REPLACE FUNCTION public.aws_is_platform_owner_user(_user_id uuid)', '$$;'));
  await admin.query('ALTER FUNCTION public.aws_is_platform_owner_user(uuid) OWNER TO checksops_admin');
  await admin.query('ALTER TABLE public.check_intake_items ADD COLUMN detected_claim_number text');

  // A table of the file's name with other columns.
  await asOwner(connectAs, 'CREATE TABLE public.partner_api_events (id uuid PRIMARY KEY, body text)');
  error = await runFile(connectAs);
  assert.equal(error?.code, '55000');
  assert.equal(error.message, 'sql187_unexpected_table: public.partner_api_events has columns {body,id}');
  assert.deepEqual(await created(), { relations: 2, functions: 0, triggers: 0 });
  await asOwner(connectAs, 'DROP TABLE public.partner_api_events');

  assert.equal(await runFile(connectAs), null);
}));
