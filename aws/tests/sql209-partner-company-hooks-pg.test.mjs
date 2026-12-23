/**
 * SQL 209 (aws/workflows/sql/209_partner_company_hooks.sql) on PostgreSQL 16, run as checksops_admin on the release fixture
 * with SQL 187 applied. Calls are made as checksops (the API login), for an application user where the API would set one.
 *
 * Owner 2026-12-22: "The company should always see everything".
 *
 * Run: node --test aws/tests/sql209-partner-company-hooks-pg.test.mjs (needs PostgreSQL 16).
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { CHECK_A, MEMBER_A, MEMBER_B, PLATFORM_OWNER, TENANT_A, TENANT_B, pgSkipReason, releaseFixture } from './helpers/release-sql-pg.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '../..');
const SQL187 = fs.readFileSync(path.join(ROOT, 'aws/workflows/sql/187_partner_api_connections.sql'), 'utf8');
const TEXT = fs.readFileSync(path.join(ROOT, 'aws/workflows/sql/209_partner_company_hooks.sql'), 'utf8');
const SQL90 = fs.readFileSync(path.join(ROOT, 'aws/workflows/sql/90_users_only_tenant_roles.sql'), 'utf8');

/** A second check of tenant A that no connection files, and a check of tenant B. */
const CHECK_2 = 'c1870000-0000-4000-8000-000000000002';
const CHECK_B = 'c1870000-0000-4000-8000-00000000000b';
const KEY_ID = 'ck187A0000000001';
const KEY_HASH = 'a'.repeat(64);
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

const call = async (cx, user, expr, params = []) => {
  const r = await asApi(cx, user, `SELECT ${expr} AS r`, params);
  return { error: r.error, result: r.rows?.[0]?.r ?? null };
};
const good = async (...args) => {
  const r = await call(...args);
  assert.ifError(r.error);
  return r.result;
};
const HOOK_2 = 'https://partner.example.invalid/hooks/two';
const TABLES = ['partner_api_company_scopes', 'partner_api_hooks', 'partner_api_hook_deliveries'];
const API_FNS = [
  'enable_company_scope(uuid)', 'has_company_scope(uuid)', 'company_get_check(uuid, uuid)', 'company_list_checks(uuid, text, integer)',
  'add_hook(uuid, text, text)', 'remove_hook(uuid, uuid)', 'hook_deliveries_claim(integer)', 'hook_delivery_finish(uuid, boolean, integer, text)',
];
const INTERNAL_FNS = ['company_snapshot(uuid, uuid)', 'company_enqueue(uuid, uuid, text, text, jsonb)', 'on_company_check()', 'on_event()'];

const createKey = async (cx, { tenant = TENANT_A, acting = MEMBER_A, keyId = KEY_ID, partner = 'zapier' } = {}) =>
  (await good(cx, PLATFORM_OWNER, 'public.aws_partner_api_create_connection($1, $2, $3, $4, $5, $6, NULL)', [tenant, acting, partner, partner, keyId, KEY_HASH])).connection_id;
const enable = (cx, id, user = PLATFORM_OWNER) => call(cx, user, 'public.aws_partner_api_enable_company_scope($1)', [id]);
const addHook = (cx, id, url, type, user = MEMBER_A) => call(cx, user, 'public.aws_partner_api_add_hook($1, $2, $3)', [id, url, type]);
const claim = async (cx) => {
  const r = await asApi(cx, null, 'SELECT * FROM public.aws_partner_api_hook_deliveries_claim(100)');
  assert.ifError(r.error);
  return r.rows;
};
const finish = (cx, id, ok, code, error) => good(cx, null, 'public.aws_partner_api_hook_delivery_finish($1, $2, $3, $4)', [id, ok, code, error]);
const events = async (cx, id) => (await asOwner(cx, 'SELECT event_type, check_id, payload FROM public.partner_api_events WHERE connection_id = $1 ORDER BY sequence', [id])).rows;
const refused = (r, code, message) => {
  assert.equal(r.error?.code, code, r.error?.message);
  assert.match(r.error.message, message);
};

/** SQL 187, then this file. */
const apply = async (cx) => {
  await asOwner(cx, SQL187);
  const error = await runFile(cx);
  assert.ifError(error);
};

test('SQL 209: tables and functions are closed to everyone but the owner and the API login; running it again is fine; SQL 187 is unchanged', async (t) => {
  await withPg(t, 'sql209-shape', 55940, async ({ connectAs: cx }) => {
    const defs = `SELECT string_agg(md5(pg_get_functiondef(p.oid)) || COALESCE(p.proacl::text, ''), ';' ORDER BY p.oid::regprocedure::text) AS d FROM pg_proc p WHERE p.proname LIKE 'aws\\_partner\\_api\\_%'`;
    await asOwner(cx, SQL187);
    const before = (await asOwner(cx, `${defs} AND obj_description(p.oid, 'pg_proc') LIKE 'SQL 187%'`)).rows[0].d;
    assert.ok(before);
    assert.ifError(await runFile(cx));
    assert.equal((await asOwner(cx, `${defs} AND obj_description(p.oid, 'pg_proc') LIKE 'SQL 187%'`)).rows[0].d, before);
    const all = (await asOwner(cx, defs)).rows[0].d;
    assert.ifError(await runFile(cx));
    assert.equal((await asOwner(cx, defs)).rows[0].d, all);
    for (const table of TABLES) {
      const row = (await asOwner(cx, `SELECT c.relrowsecurity AS rls, (SELECT count(*)::int FROM pg_policy p WHERE p.polrelid = c.oid) AS policies,
        has_table_privilege('checksops', c.oid, 'SELECT, INSERT, UPDATE, DELETE') AS api, has_table_privilege('authenticated', c.oid, 'SELECT, INSERT, UPDATE, DELETE') AS auth
        FROM pg_class c WHERE c.oid = $1::regclass`, [`public.${table}`])).rows[0];
      assert.deepEqual(row, { rls: true, policies: 0, api: false, auth: false }, table);
    }
    for (const [fns, api] of [[API_FNS, true], [INTERNAL_FNS, false]]) {
      for (const fn of fns) {
        const row = (await asOwner(cx, `SELECT has_function_privilege('checksops', $1, 'EXECUTE') AS api, has_function_privilege('authenticated', $1, 'EXECUTE') AS auth`, [`public.aws_partner_api_${fn}`])).rows[0];
        assert.deepEqual(row, { api, auth: false }, fn);
      }
    }
  });
});

test('SQL 209: refuses without SQL 187, and a table of its name with other columns', async (t) => {
  await withPg(t, 'sql209-refuse', 55941, async ({ connectAs: cx }) => {
    const missing = await runFile(cx);
    assert.equal(missing?.code, '55000');
    assert.match(missing.message, /sql209_prerequisite_missing: .*aws_partner_api_caller_connection/);
    await asOwner(cx, SQL187);
    await asOwner(cx, 'CREATE TABLE public.partner_api_hooks (id uuid)');
    const other = await runFile(cx);
    assert.equal(other?.code, '55000');
    assert.match(other.message, /sql209_unexpected_table/);
  });
});

test('SQL 209: a company key sees every check of its own company and never another\'s; a key without the scope is unchanged; only the platform owner gives it', async (t) => {
  await withPg(t, 'sql209-scope', 55942, async ({ connectAs: cx }) => {
    await apply(cx);
    const zap = await createKey(cx);
    const plain = await createKey(cx, { keyId: 'ck187A0000000002', partner: 'claimtitan' });
    refused(await enable(cx, zap, MEMBER_A), '42501', /not_authorized/);
    refused(await enable(cx, zap, null), '42501', /not_authorized/);
    refused(await enable(cx, CHECK_B), 'P0002', /connection_not_found/);
    assert.equal(await good(cx, MEMBER_A, 'public.aws_partner_api_has_company_scope($1)', [zap]), false);
    refused(await call(cx, MEMBER_A, 'public.aws_partner_api_company_list_checks($1, NULL, NULL)', [zap]), '42501', /company_scope_required/);
    assert.ifError((await enable(cx, zap)).error);
    assert.ifError((await enable(cx, zap)).error);
    assert.equal(await good(cx, MEMBER_A, 'public.aws_partner_api_has_company_scope($1)', [zap]), true);

    const list = await good(cx, MEMBER_A, 'public.aws_partner_api_company_list_checks($1, NULL, 100)', [zap]);
    const own = (await asOwner(cx, 'SELECT id FROM public.check_intake_items WHERE tenant_id = $1', [TENANT_A])).rows.map((r) => r.id).sort();
    assert.ok(own.includes(CHECK_A) && own.includes(CHECK_2));
    assert.deepEqual(list.map((c) => c.id).sort(), own);
    assert.equal(await good(cx, MEMBER_A, 'public.aws_partner_api_company_get_check($1, $2)', [zap, CHECK_B]), null);
    const seen = await good(cx, MEMBER_A, 'public.aws_partner_api_company_get_check($1, $2)', [zap, CHECK_A]);
    assert.equal(Number(seen.amount), 9183.51);
    assert.equal(seen.external_claim_id, null);
    // Another user of either company cannot use the key's connection.
    refused(await call(cx, MEMBER_B, 'public.aws_partner_api_company_get_check($1, $2)', [zap, CHECK_A]), '42501', /not_authorized/);

    // The shape is SQL 187's, field for field, and a check this key filed keeps the partner's own ids.
    const linked = (await good(cx, MEMBER_A, 'public.aws_partner_api_link_check($1, $2, $3, NULL, $4, $5)', [zap, CHECK_2, 'claim-7', 'idem-1', REQUEST_HASH])).check;
    assert.deepEqual(Object.keys(linked).sort(), Object.keys(seen).sort());
    assert.equal((await good(cx, MEMBER_A, 'public.aws_partner_api_company_get_check($1, $2)', [zap, CHECK_2])).external_claim_id, 'claim-7');

    // The key without the scope still sees nothing it did not file, and gets no event for it.
    assert.equal(await good(cx, MEMBER_A, 'public.aws_partner_api_get_check($1, $2)', [plain, CHECK_A]), null);
    await asOwner(cx, "UPDATE public.check_intake_items SET status = 'approved' WHERE id = $1", [CHECK_A]);
    assert.deepEqual(await events(cx, plain), []);
  });
});

test('SQL 209: checks people add, read or move queue one event each for a company key; many in one transaction are all kept; a check the key filed is not doubled; another company\'s and a failing queue change nothing', async (t) => {
  await withPg(t, 'sql209-events', 55943, async ({ connectAs: cx }) => {
    await apply(cx);
    const zap = await createKey(cx);
    assert.ifError((await enable(cx, zap)).error);
    const NEW_A = 'c2090000-0000-4000-8000-000000000001';
    const NEW_LINKED = 'c2090000-0000-4000-8000-000000000002';
    const NEW_B = 'c2090000-0000-4000-8000-00000000000b';
    await asOwner(cx, `INSERT INTO public.check_intake_items (id, tenant_id, status) VALUES ('${NEW_A}', '${TENANT_A}', 'uploaded'), ('${NEW_B}', '${TENANT_B}', 'uploaded')`);
    let rows = await events(cx, zap);
    assert.deepEqual(rows.map((r) => [r.event_type, r.check_id]), [['check.created', NEW_A]]);

    // Two checks of the company change in one transaction: both are told.
    await asOwner(cx, `UPDATE public.check_intake_items SET status = 'approved' WHERE id IN ('${NEW_A}', '${CHECK_A}')`);
    rows = (await events(cx, zap)).slice(1);
    assert.deepEqual(rows.map((r) => r.event_type), ['check.status_changed', 'check.status_changed']);
    assert.deepEqual(rows.map((r) => r.check_id).sort(), [NEW_A, CHECK_A].sort());
    assert.ok(rows.every((r) => r.payload.previous_status === 'uploaded' && r.payload.check.status === 'approved'));

    await asOwner(cx, `UPDATE public.check_intake_items SET ocr_status = 'completed' WHERE id = '${CHECK_A}'`);
    await asOwner(cx, `UPDATE public.check_intake_items SET ocr_status = 'failed' WHERE id = '${NEW_A}'`);
    await asOwner(cx, `UPDATE public.check_intake_items SET carrier_name = 'Other' WHERE id = '${NEW_A}'`);
    await asOwner(cx, `UPDATE public.check_intake_items SET status = 'approved' WHERE id = '${CHECK_B}'`);
    rows = (await events(cx, zap)).slice(3);
    assert.deepEqual(rows.map((r) => [r.event_type, r.check_id]), [['check.read', CHECK_A], ['check.read_failed', NEW_A]]);

    // Filed and linked in one transaction: one check.created, with the partner's id; then one status event.
    const owner = await cx('checksops_admin');
    try {
      await owner.query('BEGIN');
      await owner.query("SELECT set_config('request.app_user_id', $1, true)", [MEMBER_A]);
      await owner.query(`INSERT INTO public.check_intake_items (id, tenant_id, status) VALUES ('${NEW_LINKED}', '${TENANT_A}', 'uploaded')`);
      await owner.query('SELECT public.aws_partner_api_link_check($1, $2, $3, NULL, $4, $5)', [zap, NEW_LINKED, 'claim-9', 'idem-9', REQUEST_HASH]);
      await owner.query('COMMIT');
    } finally {
      await owner.end();
    }
    await asOwner(cx, `UPDATE public.check_intake_items SET status = 'approved' WHERE id = '${NEW_LINKED}'`);
    rows = (await events(cx, zap)).slice(5);
    assert.deepEqual(rows.map((r) => [r.event_type, r.payload.check.external_claim_id]), [['check.created', 'claim-9'], ['check.status_changed', 'claim-9']]);

    // A queue that cannot take an event never fails the check.
    await asOwner(cx, "ALTER TABLE public.partner_api_events ADD CONSTRAINT sql209_test_block CHECK (event_type = 'none.none') NOT VALID");
    await asOwner(cx, `UPDATE public.check_intake_items SET status = 'uploaded' WHERE id = '${CHECK_A}'`);
    await asOwner(cx, `INSERT INTO public.check_intake_items (id, tenant_id, status) VALUES (gen_random_uuid(), '${TENANT_A}', 'uploaded')`);
    assert.equal((await asOwner(cx, 'SELECT status FROM public.check_intake_items WHERE id = $1', [CHECK_A])).rows[0].status, 'uploaded');
    assert.equal((await events(cx, zap)).length, 7);
    await asOwner(cx, 'ALTER TABLE public.partner_api_events DROP CONSTRAINT sql209_test_block');

    // Revoked: nothing more.
    await good(cx, PLATFORM_OWNER, 'public.aws_partner_api_revoke_connection($1)', [zap]);
    await asOwner(cx, `UPDATE public.check_intake_items SET status = 'approved' WHERE id = '${CHECK_A}'`);
    assert.equal((await events(cx, zap)).length, 7);
  });
});

test('SQL 209: alert addresses: add, repeat, refuse, limit; each gets only its type; retry, 410, removal and revoke', async (t) => {
  await withPg(t, 'sql209-hooks', 55944, async ({ connectAs: cx }) => {
    await apply(cx);
    const zap = await createKey(cx);
    const other = await createKey(cx, { tenant: TENANT_B, acting: MEMBER_B, keyId: 'ck187B0000000001' });
    assert.ifError((await enable(cx, zap)).error);
    refused(await addHook(cx, zap, 'http://partner.example.invalid/x', 'check.created'), '22023', /invalid_hook_url/);
    refused(await addHook(cx, zap, HOOK, 'payment.sent'), '22023', /invalid_event_type/);
    refused(await addHook(cx, zap, HOOK, 'check.created', MEMBER_B), '42501', /not_authorized/);
    const one = (await addHook(cx, zap, HOOK, 'check.status_changed')).result.hook_id;
    assert.equal((await addHook(cx, zap, HOOK, 'check.status_changed')).result.hook_id, one);
    const two = (await addHook(cx, zap, HOOK_2, 'check.status_changed')).result.hook_id;
    const made = (await addHook(cx, zap, HOOK, 'check.created')).result.hook_id;
    assert.equal(new Set([one, two, made]).size, 3);
    assert.ok((await addHook(cx, other, HOOK, 'check.status_changed', MEMBER_B)).result.hook_id);
    // One company's key cannot remove another's address.
    refused(await call(cx, MEMBER_B, 'public.aws_partner_api_remove_hook($1, $2)', [other, one]), 'P0002', /hook_not_found/);

    const move = (status) => asOwner(cx, 'UPDATE public.check_intake_items SET status = $2 WHERE id = $1', [CHECK_A, status]);
    await move('approved');
    let due = await claim(cx);
    assert.deepEqual(due.map((r) => [r.webhook_url, r.event_type, r.attempt]).sort(), [[HOOK, 'check.status_changed', 1], [HOOK_2, 'check.status_changed', 1]]);
    assert.ok(due.every((r) => r.connection_id === zap && r.payload.check.id === CHECK_A && r.webhook_secret_version === 1));
    assert.deepEqual(await claim(cx), []);
    // One address fails and is retried later; the other is delivered.
    const byUrl = (rows, url) => rows.find((r) => r.webhook_url === url).delivery_id;
    assert.equal(await finish(cx, byUrl(due, HOOK_2), true, 200, null), 'delivered');
    assert.equal(await finish(cx, byUrl(due, HOOK), false, 500, 'http_500'), 'pending');
    assert.equal(await finish(cx, byUrl(due, HOOK), true, 200, null), null);
    assert.deepEqual(await claim(cx), []);
    await asOwner(cx, "UPDATE public.partner_api_hook_deliveries SET next_attempt_at = now() WHERE status = 'pending'");
    due = await claim(cx);
    assert.deepEqual(due.map((r) => [r.webhook_url, r.attempt]), [[HOOK, 2]]);
    // The eighth failure is final.
    await asOwner(cx, 'UPDATE public.partner_api_hook_deliveries SET attempts = 8 WHERE id = $1', [due[0].delivery_id]);
    assert.equal(await finish(cx, due[0].delivery_id, false, 500, 'http_500'), 'failed');

    // 410: that address is removed, with what was waiting for it; the other keeps working.
    await move('uploaded');
    due = await claim(cx);
    await move('approved');
    assert.equal(await finish(cx, byUrl(due, HOOK), false, 410, 'http_410'), 'failed');
    assert.equal(await finish(cx, byUrl(due, HOOK_2), true, 200, null), 'delivered');
    assert.deepEqual((await asOwner(cx, 'SELECT status, removed_reason FROM public.partner_api_hooks WHERE id = $1', [one])).rows[0], { status: 'removed', removed_reason: 'gone' });
    due = await claim(cx);
    assert.deepEqual(due.map((r) => r.webhook_url), [HOOK_2]);
    await finish(cx, due[0].delivery_id, true, 204, null);

    // Turned off by the partner: waiting alerts are cancelled; turning it off twice is fine.
    await move('uploaded');
    for (let i = 0; i < 2; i += 1) assert.equal((await good(cx, MEMBER_A, 'public.aws_partner_api_remove_hook($1, $2)', [zap, two])).ok, true);
    assert.deepEqual(await claim(cx), []);

    // At most 50; and a revoked key's waiting alerts are never sent.
    for (let i = 0; i < 49; i += 1) assert.ifError((await addHook(cx, zap, `${HOOK}/${i}`, 'check.read')).error);
    refused(await addHook(cx, zap, `${HOOK}/more`, 'check.read'), '22023', /too_many_hooks/);
    await asOwner(cx, `UPDATE public.check_intake_items SET ocr_status = 'completed' WHERE id = '${CHECK_A}'`);
    assert.equal((await asOwner(cx, "SELECT count(*)::int AS n FROM public.partner_api_hook_deliveries WHERE status = 'pending'")).rows[0].n, 49);
    await good(cx, PLATFORM_OWNER, 'public.aws_partner_api_revoke_connection($1)', [zap]);
    assert.deepEqual(await claim(cx), []);
    assert.equal((await asOwner(cx, "SELECT count(*)::int AS n FROM public.partner_api_hook_deliveries WHERE status IN ('pending', 'sending')")).rows[0].n, 0);
  });
});
