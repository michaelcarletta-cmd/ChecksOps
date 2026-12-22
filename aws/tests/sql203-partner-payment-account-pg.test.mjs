/**
 * SQL 203 (aws/workflows/sql/203_partner_payment_account.sql) on PostgreSQL 16, applied as the non-superuser
 * checksops_admin owner (the release fixture, helpers/release-sql-pg.mjs), with the lookup called as checksops (the API
 * login) for an application user, as the API calls DEFINER functions:
 *
 *   - without the columns it reads the file fails closed (55000 sql203_prerequisite_missing) and creates nothing; run
 *     as checksops it fails closed (55000); with payment_provider_accounts owned by another role it fails closed
 *     (55000 sql203_definer_cannot_read);
 *   - applied twice by the owner: aws_partner_payment_account(uuid, uuid, uuid, text) is plpgsql STABLE SECURITY
 *     DEFINER (search_path public, row_security off), owned by the login, EXECUTE checksops only (not PUBLIC or
 *     authenticated); no table, policy or row changes;
 *   - why the lookup is needed: through the API login a paying member reads no row of the partner's
 *     payment_provider_accounts;
 *   - the lookup: no sign-in, any NULL argument, a non-member and the paying organization itself as the partner are
 *     forbidden; an unknown environment is invalid_environment; no share and no partnership, a share of another check,
 *     a share the other way, a revoked share, a pending partnership and an ended partnership are partner_not_shared; a
 *     shared check and a live partnership (also one reconnected after an older revocation) return the partner's Moov
 *     account id; a live partnership whose share of this check was revoked since it became live is partner_not_shared;
 *     the latest row (updated_at, nulls last) of provider moov and the asked environment is returned, null when there
 *     is none; the result never carries another key or another column's value.
 *
 * Run: node --test aws/tests/sql203-partner-payment-account-pg.test.mjs (needs PostgreSQL 16; as root the PG helpers run
 * the server as the ubuntu account).
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { CHECK_A, MEMBER_A, MEMBER_B, TENANT_A, TENANT_B, pgSkipReason, releaseFixture } from './helpers/release-sql-pg.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '../..');
const TEXT = fs.readFileSync(path.join(ROOT, 'aws/workflows/sql/203_partner_payment_account.sql'), 'utf8');
const FN = 'public.aws_partner_payment_account(uuid, uuid, uuid, text)';

const TENANT_C = '20300000-0000-4000-8000-0000000000c1';
const CHECK_OTHER = '20300000-0000-4000-8000-0000000000d1';
// Made-up provider ids: never a real account.
const ACCT_PROD_OLD = 'acct-test-203-prod-old';
const ACCT_PROD_NEW = 'acct-test-203-prod-new';
const ACCT_PROD_UNDATED = 'acct-test-203-prod-undated';
const ACCT_SANDBOX = 'acct-test-203-sandbox';
const ACCT_OTHER_PROVIDER = 'acct-test-203-other-provider';
const ACCT_C = 'acct-test-203-c';

/** The columns the restored database has and the release fixture leaves out. */
const COLUMNS = `
ALTER TABLE public.tenant_partnerships
  ADD COLUMN created_at timestamptz NOT NULL DEFAULT now(), ADD COLUMN accepted_at timestamptz,
  ADD COLUMN revoked_at timestamptz;
ALTER TABLE public.payment_provider_accounts
  ADD COLUMN provider text NOT NULL DEFAULT 'moov', ADD COLUMN display_name text,
  ADD COLUMN provider_metadata jsonb NOT NULL DEFAULT '{}'::jsonb, ADD COLUMN updated_at timestamptz DEFAULT now();`;
const SEED = `
INSERT INTO public.tenants (id, name) VALUES ('${TENANT_C}', 'C');
INSERT INTO public.check_intake_items (id, tenant_id) VALUES ('${CHECK_OTHER}', '${TENANT_A}');
INSERT INTO public.payment_provider_accounts (tenant_id, provider, environment, provider_account_id, onboarding_status, display_name,
  provider_metadata, updated_at) VALUES
  ('${TENANT_B}', 'moov', 'production', '${ACCT_PROD_OLD}', 'complete', 'Partner B old', '{"bank": "x"}', '2026-12-01 10:00:00+00'),
  ('${TENANT_B}', 'moov', 'production', '${ACCT_PROD_NEW}', 'complete', 'Partner B', '{"bank": "y"}', '2026-12-10 10:00:00+00'),
  ('${TENANT_B}', 'moov', 'production', '${ACCT_PROD_UNDATED}', 'complete', 'Partner B undated', '{}', NULL),
  ('${TENANT_B}', 'moov', 'sandbox', '${ACCT_SANDBOX}', 'complete', 'Partner B sandbox', '{}', '2026-12-05 10:00:00+00'),
  ('${TENANT_B}', 'stripe', 'production', '${ACCT_OTHER_PROVIDER}', 'complete', 'Partner B other', '{}', '2026-12-18 10:00:00+00'),
  ('${TENANT_C}', 'moov', 'production', '${ACCT_C}', 'complete', 'Partner C', '{}', '2026-12-10 10:00:00+00');`;

async function withPg(t, prefix, port, extra, fn) {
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
  const fx = await releaseFixture(pg, prefix, port, { extra });
  try {
    await fn(fx);
  } finally {
    await fx.close();
  }
}

/** One read as the API login (checksops) for an application user, rolled back. */
async function asApi(connectAs, user, run) {
  const c = await connectAs('checksops');
  try {
    await c.query('BEGIN');
    if (user) await c.query("SELECT set_config('request.app_user_id', $1, true)", [user]);
    const value = await run(c);
    await c.query('ROLLBACK');
    return { value, error: null };
  } catch (error) {
    await c.query('ROLLBACK').catch(() => {});
    return { value: null, error };
  } finally {
    await c.end();
  }
}
const lookup = async (cx, user, tenant, partner, check, environment) => {
  const r = await asApi(cx, user, async (c) => (await c.query(
    'SELECT public.aws_partner_payment_account($1::uuid, $2::uuid, $3::uuid, $4::text) AS r', [tenant, partner, check, environment])).rows[0].r);
  if (r.error) throw r.error;
  return r.value;
};

test('PostgreSQL 16: SQL 203 a partner\'s saved Moov account id, only for a member paying a shared or live partner', { timeout: 600000 }, async (t) => withPg(t, 'pg-sql203-', 62203, [], async ({ admin, connectAs }) => {
  const asOwner = async (text) => {
    const owner = await connectAs('checksops_admin');
    try { await owner.query(text); } finally { await owner.end(); }
  };
  const exists = async () => (await admin.query(`SELECT to_regprocedure('${FN}') IS NOT NULL AS e`)).rows[0].e;

  // Without the columns the function reads: fails closed, nothing is created.
  await assert.rejects(asOwner(TEXT), (error) => error.code === '55000'
    && /sql203_prerequisite_missing: column public\.payment_provider_accounts\.provider, column public\.payment_provider_accounts\.updated_at, column public\.tenant_partnerships\.accepted_at, column public\.tenant_partnerships\.created_at, column public\.tenant_partnerships\.revoked_at$/.test(error.message));
  assert.equal(await exists(), false);
  await admin.query(COLUMNS);
  await admin.query(SEED);

  // As the API login: fails closed (it owns none of the tables).
  const api = await connectAs('checksops');
  try {
    await assert.rejects(api.query(TEXT), (error) => error.code === '55000' && /sql203_definer_cannot_read/.test(error.message));
  } finally {
    await api.end();
  }
  // A table owned by another role (row security would apply to the owner's reads): fails closed.
  await admin.query('CREATE ROLE other_owner_sql203 NOLOGIN');
  await admin.query('ALTER TABLE public.payment_provider_accounts OWNER TO other_owner_sql203');
  try {
    await assert.rejects(asOwner(TEXT), (error) => error.code === '55000' && /sql203_definer_cannot_read/.test(error.message));
  } finally {
    await admin.query('ALTER TABLE public.payment_provider_accounts OWNER TO checksops_admin');
  }
  assert.equal(await exists(), false);

  const snapshot = async () => (await admin.query(
    `SELECT (SELECT md5(string_agg(a::text, '|' ORDER BY a.provider_account_id)) FROM public.payment_provider_accounts a) AS accounts,
            (SELECT md5(COALESCE(string_agg(p::text, '|' ORDER BY p.id), '')) FROM public.tenant_partnerships p) AS partnerships,
            (SELECT md5(COALESCE(string_agg(s::text, '|' ORDER BY s.id), '')) FROM public.shared_checks s) AS shares,
            (SELECT string_agg(polrelid::regclass::text || '.' || polname, ',' ORDER BY polrelid::regclass::text, polname) FROM pg_policy) AS policies,
            (SELECT string_agg(c.relname || '=' || COALESCE(c.relacl::text, ''), ',' ORDER BY c.relname) FROM pg_class c
              WHERE c.relnamespace = 'public'::regnamespace AND c.relkind = 'r') AS acls`)).rows[0];
  const before = await snapshot();

  // Applied twice by the owner.
  await asOwner(TEXT);
  await asOwner(TEXT);
  const fn = (await admin.query(
    `SELECT p.provolatile, p.prosecdef, l.lanname, p.proconfig, pg_get_userbyid(p.proowner) AS owner,
            pg_get_function_result(p.oid) AS result
       FROM pg_proc p JOIN pg_language l ON l.oid = p.prolang WHERE p.oid = $1::regprocedure`, [FN])).rows[0];
  assert.deepEqual({ ...fn, proconfig: [...fn.proconfig].sort() }, {
    provolatile: 's', prosecdef: true, lanname: 'plpgsql', proconfig: ['row_security=off', 'search_path=public'],
    owner: 'checksops_admin', result: 'jsonb',
  });
  for (const [role, allowed] of [['checksops', true], ['authenticated', false], ['checksops_admin', true]]) {
    assert.equal((await admin.query(`SELECT has_function_privilege($1, $2, 'EXECUTE') AS a`, [role, FN])).rows[0].a, allowed, role);
  }
  const acl = (await admin.query('SELECT proacl::text[] AS acl FROM pg_proc WHERE oid = $1::regprocedure', [FN])).rows[0].acl;
  assert.ok(!acl.some((entry) => entry.startsWith('=')), 'no PUBLIC EXECUTE');
  assert.equal((await admin.query(`SELECT obj_description($1::regprocedure, 'pg_proc') AS d`, [FN])).rows[0].d.startsWith('SQL 203: a tenant member reads only the Moov account id'), true);
  assert.deepEqual(await snapshot(), before);

  // Why the lookup is needed: the API login, signed in as a member of A, reads no row of B's accounts.
  const direct = await asApi(connectAs, MEMBER_A, async (c) => (await c.query(
    'SELECT count(*)::int AS n FROM public.payment_provider_accounts WHERE tenant_id = $1::uuid', [TENANT_B])).rows[0].n);
  assert.equal(direct.error, null);
  assert.equal(direct.value, 0);

  const ok = (id) => ({ ok: true, provider_account_id: id });
  const no = (error) => ({ ok: false, error });
  const call = (user, tenant, partner, check, environment) => lookup(connectAs, user, tenant, partner, check, environment);
  const share = (source, target, check, revoked = null) => admin.query(
    'INSERT INTO public.shared_checks (check_id, source_tenant_id, target_tenant_id, revoked_at) VALUES ($1, $2, $3, $4) RETURNING id',
    [check, source, target, revoked]);
  const partnership = (inviter, invitee, status, { accepted = null, created = '2026-11-01 00:00:00+00', revoked = null } = {}) => admin.query(
    `INSERT INTO public.tenant_partnerships (inviter_tenant_id, invitee_tenant_id, status, accepted_at, created_at, revoked_at)
     VALUES ($1, $2, $3, $4, $5, $6)`, [inviter, invitee, status, accepted, created, revoked]);
  const clear = () => admin.query('DELETE FROM public.shared_checks; DELETE FROM public.tenant_partnerships;');

  // Forbidden: no sign-in, any NULL argument, a non-member, the organization itself as the partner.
  assert.deepEqual(await call(null, TENANT_A, TENANT_B, CHECK_A, 'production'), no('forbidden'));
  assert.deepEqual(await call(MEMBER_A, null, TENANT_B, CHECK_A, 'production'), no('forbidden'));
  assert.deepEqual(await call(MEMBER_A, TENANT_A, null, CHECK_A, 'production'), no('forbidden'));
  assert.deepEqual(await call(MEMBER_A, TENANT_A, TENANT_B, null, 'production'), no('forbidden'));
  assert.deepEqual(await call(MEMBER_A, TENANT_A, TENANT_B, CHECK_A, null), no('forbidden'));
  assert.deepEqual(await call(MEMBER_B, TENANT_A, TENANT_B, CHECK_A, 'production'), no('forbidden'));
  assert.deepEqual(await call(MEMBER_A, TENANT_A, TENANT_A, CHECK_A, 'production'), no('forbidden'));
  // An unknown environment (checked after membership).
  assert.deepEqual(await call(MEMBER_A, TENANT_A, TENANT_B, CHECK_A, 'staging'), no('invalid_environment'));
  assert.deepEqual(await call(MEMBER_A, TENANT_A, TENANT_B, CHECK_A, 'Production'), no('invalid_environment'));
  assert.deepEqual(await call(MEMBER_B, TENANT_A, TENANT_B, CHECK_A, 'staging'), no('forbidden'));

  // No share and no partnership.
  assert.deepEqual(await call(MEMBER_A, TENANT_A, TENANT_B, CHECK_A, 'production'), no('partner_not_shared'));

  // A shared check: the latest moov production row (updated_at, nulls last), not the stripe row or another tenant's.
  await share(TENANT_A, TENANT_B, CHECK_A);
  const shared = await call(MEMBER_A, TENANT_A, TENANT_B, CHECK_A, 'production');
  assert.deepEqual(shared, ok(ACCT_PROD_NEW));
  assert.deepEqual(Object.keys(shared).sort(), ['ok', 'provider_account_id']);
  assert.deepEqual(await call(MEMBER_A, TENANT_A, TENANT_B, CHECK_A, 'sandbox'), ok(ACCT_SANDBOX));
  // Only that check, only that direction, only that partner.
  assert.deepEqual(await call(MEMBER_A, TENANT_A, TENANT_B, CHECK_OTHER, 'production'), no('partner_not_shared'));
  assert.deepEqual(await call(MEMBER_A, TENANT_A, TENANT_C, CHECK_A, 'production'), no('partner_not_shared'));
  assert.deepEqual(await call(MEMBER_B, TENANT_B, TENANT_A, CHECK_A, 'production'), no('partner_not_shared'));
  await clear();
  await share(TENANT_B, TENANT_A, CHECK_A);
  assert.deepEqual(await call(MEMBER_A, TENANT_A, TENANT_B, CHECK_A, 'production'), no('partner_not_shared'));
  await clear();
  // A revoked share.
  await share(TENANT_A, TENANT_B, CHECK_A, '2026-12-15 00:00:00+00');
  assert.deepEqual(await call(MEMBER_A, TENANT_A, TENANT_B, CHECK_A, 'production'), no('partner_not_shared'));
  await clear();

  // A live partnership (either direction) needs no share.
  await partnership(TENANT_B, TENANT_A, 'active', { accepted: '2026-12-01 00:00:00+00' });
  assert.deepEqual(await call(MEMBER_A, TENANT_A, TENANT_B, CHECK_A, 'production'), ok(ACCT_PROD_NEW));
  assert.deepEqual(await call(MEMBER_A, TENANT_A, TENANT_B, CHECK_OTHER, 'production'), ok(ACCT_PROD_NEW));
  // ... unless this check's share to the partner was revoked since the pair became live.
  await share(TENANT_A, TENANT_B, CHECK_A, '2026-12-05 00:00:00+00');
  assert.deepEqual(await call(MEMBER_A, TENANT_A, TENANT_B, CHECK_A, 'production'), no('partner_not_shared'));
  assert.deepEqual(await call(MEMBER_A, TENANT_A, TENANT_B, CHECK_OTHER, 'production'), ok(ACCT_PROD_NEW));
  await clear();
  // A share revoked before the pair became live does not block it.
  await partnership(TENANT_A, TENANT_B, 'active', { accepted: '2026-12-01 00:00:00+00' });
  await share(TENANT_A, TENANT_B, CHECK_A, '2026-11-20 00:00:00+00');
  assert.deepEqual(await call(MEMBER_A, TENANT_A, TENANT_B, CHECK_A, 'production'), ok(ACCT_PROD_NEW));
  await clear();
  // A pending partnership, an ended one, and an active row of a pair with a later revocation.
  await partnership(TENANT_A, TENANT_B, 'pending');
  assert.deepEqual(await call(MEMBER_A, TENANT_A, TENANT_B, CHECK_A, 'production'), no('partner_not_shared'));
  await clear();
  await partnership(TENANT_A, TENANT_B, 'revoked', { accepted: '2026-11-02 00:00:00+00', revoked: '2026-12-01 00:00:00+00' });
  assert.deepEqual(await call(MEMBER_A, TENANT_A, TENANT_B, CHECK_A, 'production'), no('partner_not_shared'));
  await partnership(TENANT_B, TENANT_A, 'active', { accepted: '2026-11-10 00:00:00+00' });
  assert.deepEqual(await call(MEMBER_A, TENANT_A, TENANT_B, CHECK_A, 'production'), no('partner_not_shared'));
  await clear();
  // A reconnected pair: the older revocation is before the new acceptance.
  await partnership(TENANT_A, TENANT_B, 'revoked', { accepted: '2026-11-02 00:00:00+00', revoked: '2026-11-15 00:00:00+00' });
  await partnership(TENANT_A, TENANT_B, 'active', { accepted: '2026-12-01 00:00:00+00' });
  assert.deepEqual(await call(MEMBER_A, TENANT_A, TENANT_B, CHECK_A, 'production'), ok(ACCT_PROD_NEW));
  // A partnership with another organization does not cover this partner.
  assert.deepEqual(await call(MEMBER_A, TENANT_A, TENANT_C, CHECK_A, 'production'), no('partner_not_shared'));

  // The latest row; nulls last; null when the partner saved none for the environment or its id is null.
  await admin.query(`UPDATE public.payment_provider_accounts SET updated_at = '2026-12-19 10:00:00+00' WHERE provider_account_id = '${ACCT_PROD_OLD}'`);
  assert.deepEqual(await call(MEMBER_A, TENANT_A, TENANT_B, CHECK_A, 'production'), ok(ACCT_PROD_OLD));
  await admin.query(`UPDATE public.payment_provider_accounts SET updated_at = NULL WHERE provider = 'moov' AND tenant_id = '${TENANT_B}' AND environment = 'production' AND provider_account_id <> '${ACCT_PROD_UNDATED}'`);
  await admin.query(`UPDATE public.payment_provider_accounts SET updated_at = '2026-12-01 00:00:00+00' WHERE provider_account_id = '${ACCT_PROD_UNDATED}'`);
  assert.deepEqual(await call(MEMBER_A, TENANT_A, TENANT_B, CHECK_A, 'production'), ok(ACCT_PROD_UNDATED));
  await admin.query(`DELETE FROM public.payment_provider_accounts WHERE tenant_id = '${TENANT_B}' AND provider = 'moov' AND environment = 'sandbox'`);
  const none = await call(MEMBER_A, TENANT_A, TENANT_B, CHECK_A, 'sandbox');
  assert.deepEqual(none, ok(null));
  assert.deepEqual(Object.keys(none).sort(), ['ok', 'provider_account_id']);
  await admin.query(`INSERT INTO public.payment_provider_accounts (tenant_id, provider, environment, provider_account_id, updated_at)
    VALUES ('${TENANT_B}', 'moov', 'sandbox', NULL, now())`);
  assert.deepEqual(await call(MEMBER_A, TENANT_A, TENANT_B, CHECK_A, 'sandbox'), ok(null));

  // Never another column: no name, metadata or status of any row in any answer.
  const all = JSON.stringify([
    await call(MEMBER_A, TENANT_A, TENANT_B, CHECK_A, 'production'),
    await call(MEMBER_A, TENANT_A, TENANT_B, CHECK_A, 'sandbox'),
  ]);
  for (const leaked of ['Partner B', 'bank', 'complete', TENANT_B, 'moov', 'production']) assert.ok(!all.includes(leaked), leaked);

  // Read only: the function's answers changed nothing (the rows above were written by the test's superuser).
  const reads = await snapshot();
  await call(MEMBER_A, TENANT_A, TENANT_B, CHECK_A, 'production');
  assert.deepEqual(await snapshot(), reads);
}));
