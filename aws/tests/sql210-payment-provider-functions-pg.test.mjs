/**
 * SQL 210 (aws/workflows/sql/210_payment_provider_functions.sql): the nine payment functions know which provider a request
 * belongs to. The text check proves each is the earlier version with only the word changed; PostgreSQL 16 proves that Moov
 * does what it did, that Modern Treasury's rows are found and saved as its own, and that the two never mix.
 *
 * Run: node --test aws/tests/sql210-payment-provider-functions-pg.test.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { MEMBER_A, PLATFORM_OWNER, REPO_ROOT, TENANT_A, TENANT_B, pgSkipReason, releaseFixture } from './helpers/release-sql-pg.mjs';
import { PAYMENT_SCHEMA } from './helpers/sql109-payment-schema.mjs';
import { PAYEE_SCHEMA } from './helpers/sql113-payee-schema.mjs';

const DIR = path.join(REPO_ROOT, 'aws/workflows/sql');
const read = (number) => fs.readFileSync(path.join(DIR, fs.readdirSync(DIR).find((f) => f.startsWith(`${number}_`))), 'utf8');
const SQL210 = read(210);
const fn = (text, name) => {
  const found = text.match(new RegExp(`CREATE OR REPLACE FUNCTION public\\.${name}\\([\\s\\S]*?\\n\\$\\$;`, 'g')) ?? [];
  assert.equal(found.length, 1, name);
  return found[0];
};
/** Each function, the file it came from, and how many times the word changes. */
const FUNCTIONS = [
  ['aws_moov_webhook_apply_transfer_status', 164, 2],
  ['aws_moov_catch_up_lock_rows', 146, 2],
  ['aws_moov_apply_collection_leg_status', 146, 1],
  ['aws_platform_owner_insert_billing_collection_leg', 145, 1],
  ['aws_payee_create', 113, 3],
  ['aws_payee_apply_status', 113, 2],
  ['aws_public_payee_record', 138, 2],
  ['aws_partner_payment_account', 203, 1],
  ['aws_tenant_has_moov_account', 102, 1],
];
const WORDS = /public\.aws_payment_provider\(\)|(?<=provider = )rec\.provider|(?<=rec\.id, )rec\.provider|(?<= {4})v_row\.provider(?=,)|(?<=a\.provider )IN \('moov', 'modern_treasury'\)/g;

test('each function is the earlier version with only the word changed', () => {
  for (const [name, source, count] of FUNCTIONS) {
    const now = fn(SQL210, name);
    assert.equal(now.match(WORDS).length, count, name);
    assert.equal(now.replace(WORDS, (word) => (word.startsWith('IN') ? "= 'moov'" : "'moov'")), fn(read(source), name), name);
  }
  assert.equal(SQL210.match(/CREATE OR REPLACE FUNCTION/g).length, FUNCTIONS.length + 1);
  assert.doesNotMatch(SQL210.replace(/--.*/g, ''), /\b(DROP|ALTER|DELETE FROM|TRUNCATE)\b/);
});

const EXTRA = `
ALTER TABLE public.payment_transfers ADD COLUMN platform_fee_cents bigint, ADD COLUMN net_amount_cents bigint, ADD COLUMN speed text,
  ADD COLUMN source_tenant_account_id text;
CREATE UNIQUE INDEX pt_key ON public.payment_transfers (tenant_id, idempotency_key);
ALTER TABLE public.payment_provider_accounts ADD COLUMN provider text NOT NULL DEFAULT 'moov', ADD COLUMN updated_at timestamptz DEFAULT now();
ALTER TABLE public.tenant_partnerships ADD COLUMN accepted_at timestamptz, ADD COLUMN created_at timestamptz DEFAULT now(), ADD COLUMN revoked_at timestamptz;
CREATE TABLE IF NOT EXISTS public.shared_checks (check_id uuid, source_tenant_id uuid, target_tenant_id uuid, revoked_at timestamptz);
CREATE TABLE public.tenant_maintenance_payments (id uuid PRIMARY KEY, tenant_id uuid, amount_cents integer, billing_period text, status text);
CREATE OR REPLACE FUNCTION public.aws_money_write_allowed() RETURNS boolean LANGUAGE sql STABLE AS 'SELECT true';
INSERT INTO public.tenant_partnerships (inviter_tenant_id, invitee_tenant_id, status, accepted_at) VALUES ('${TENANT_A}', '${TENANT_B}', 'active', now() - interval '1 day');`;
const OBLIGATION = 'c1000000-0000-4000-8000-000000000001';
const MT = 'modern_treasury';

test('PostgreSQL 16: Moov does what it did, Modern Treasury gets its own, and the two never mix', { timeout: 600000 }, async (t) => {
  const reason = pgSkipReason();
  if (reason) return t.skip(reason);
  const pg = (await import('pg')).default;
  const { admin, connectAs, close } = await releaseFixture(pg, 'pg-sql210-', 62210, { extra: [PAYMENT_SCHEMA, PAYEE_SCHEMA, EXTRA] });
  try {
    const asOwner = async (sql) => {
      const c = await connectAs('checksops_admin');
      try { await c.query('BEGIN'); await c.query(sql); await c.query('COMMIT'); } finally { await c.end(); }
    };
    const rows = async (sql, params) => (await admin.query(sql, params)).rows;
    /** One call as the API's login. `provider` is what the server set for this request; nothing set means Moov. */
    const call = async (sql, params, { provider, user, webhook } = {}) => {
      const c = await connectAs('checksops');
      try {
        await c.query('BEGIN');
        if (provider !== undefined) await c.query("SELECT set_config('request.payment_provider', $1, true)", [provider]);
        if (user) await c.query("SELECT set_config('request.app_user_id', $1, true)", [user]);
        if (webhook) await c.query("SELECT set_config('request.provider_webhook_apply', '1', true)");
        const { rows: [row] } = await c.query(`SELECT ${sql} AS r`, params);
        await c.query('COMMIT');
        return row.r;
      } finally {
        await c.end();
      }
    };

    // Missing functions, then a function someone changed: refused, and nothing is replaced.
    await admin.query(read(91).match(/CREATE OR REPLACE FUNCTION public\.aws_moov_webhook_apply_active\(\)[\s\S]*?\$\$;/)[0]);
    await admin.query('ALTER FUNCTION public.aws_moov_webhook_apply_active() OWNER TO checksops_admin; GRANT EXECUTE ON FUNCTION public.aws_moov_webhook_apply_active() TO checksops');
    await assert.rejects(asOwner(SQL210), (e) => e.code === '55000' && /sql210_function_unexpected/.test(e.message));
    const originals = FUNCTIONS.map(([name, source]) => fn(read(source), name)).join('\n');
    await asOwner(read(113)); // the payee columns too
    await asOwner(originals);
    await asOwner(`DO $$ DECLARE f regprocedure; BEGIN
      FOR f IN SELECT oid::regprocedure FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname IN (${FUNCTIONS.map(([n]) => `'${n}'`).join(', ')}) LOOP
        EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', f); EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO checksops', f); END LOOP; END $$;`);
    await asOwner(fn(read(203), 'aws_partner_payment_account').replace("a.provider = 'moov'", "a.provider = 'moov' AND true"));
    await assert.rejects(asOwner(SQL210), /not the version SQL 210 was written from: aws_partner_payment_account$/);
    await assert.rejects(admin.query('SELECT public.aws_payment_provider()'), { code: '42883' });
    await asOwner(originals);

    const acl = () => rows(`SELECT proname, proacl::text, prosecdef, proconfig::text FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname = ANY ($1) ORDER BY 1`, [FUNCTIONS.map(([n]) => n)]);
    const before = await acl();
    await asOwner(SQL210);
    await asOwner(SQL210); // again: no change
    assert.deepEqual(await acl(), before);

    // The setting: Moov when absent or empty, a known name, and nothing else.
    const who = (provider) => call('public.aws_payment_provider()', [], { provider });
    assert.deepEqual([await who(), await who(''), await who('moov'), await who(MT)], ['moov', 'moov', 'moov', MT]);
    await assert.rejects(who('stripe'), { code: '22023' });

    // Payment updates. The same transfer id at both providers: each update reaches only its own payment.
    await admin.query(`INSERT INTO public.payment_transfers (tenant_id, provider, environment, provider_transfer_id, status, idempotency_key, amount_cents, leg_role)
      VALUES ($1, 'moov', 'production', 'same-id', 'submitted', 'k-moov', 100, 'send_bank'), ($1, '${MT}', 'production', 'same-id', 'submitted', 'k-mt', 100, 'send_bank'),
             ($1, 'moov', 'production', 'only-moov', 'submitted', 'k-only', 100, 'send_bank')`, [TENANT_A]);
    const update = (id, status, event, provider) => call(
      "public.aws_moov_webhook_apply_transfer_status('production', $1, $2, $2, $3, 'transfer.updated', NULL, NULL, NULL, NULL, NULL)", [id, status, event], { provider, webhook: true });
    const statuses = async () => Object.fromEntries((await rows("SELECT idempotency_key, status FROM public.payment_transfers WHERE idempotency_key LIKE 'k-%'")).map((r) => [r.idempotency_key, r.status]));
    assert.equal((await update('same-id', 'completed', 'e1', MT)).outcome, 'applied');
    assert.deepEqual(await statuses(), { 'k-moov': 'submitted', 'k-mt': 'completed', 'k-only': 'submitted' });
    assert.equal((await update('only-moov', 'completed', 'e2', MT)).outcome, 'unknown_transfer');
    assert.equal((await update('same-id', 'failed', 'e3')).outcome, 'applied');
    assert.deepEqual(await statuses(), { 'k-moov': 'failed', 'k-mt': 'completed', 'k-only': 'submitted' });
    assert.deepEqual((await rows('SELECT provider, new_status FROM public.payment_event_log ORDER BY created_at')).map((r) => [r.provider, r.new_status]), [[MT, 'completed'], ['moov', 'failed']]);

    // Monthly fee: saved with its provider, settled and locked only as that provider.
    await admin.query(`INSERT INTO public.tenant_maintenance_payments VALUES ($1, $2, 5000, '2026-12', 'due')`, [OBLIGATION, TENANT_A]);
    const key = `billing-2026-12-${TENANT_A}-bank`;
    const meta = JSON.stringify({ billing_period: '2026-12', collection_contract: 'tenant-collection-v2', leg_type: 'ach_debit', obligation_id: OBLIGATION });
    const leg = (provider) => call(`(public.aws_platform_owner_insert_billing_collection_leg($1::uuid, 'production', 'submitted', $2, 5000, 'fee', NULL, NULL, 'ach_debit', 'fee-1', 'pending', NULL, $3::jsonb)).provider`,
      [TENANT_A, key, meta], { provider, user: PLATFORM_OWNER });
    assert.equal(await leg(MT), MT);
    // The same fee sent again after changing provider is still one payment, so nobody is charged twice.
    assert.equal(await leg(), MT);
    assert.equal((await rows('SELECT count(*)::int AS n FROM public.payment_transfers WHERE idempotency_key = $1', [key]))[0].n, 1);
    const settle = (provider) => call("public.aws_moov_apply_collection_leg_status('production', 'fee-1', 5000, 'settled', 'completed', NULL, NULL)", [], { provider, webhook: true });
    const lock = (provider) => call("public.aws_moov_catch_up_lock_rows('production', 'fee-1', '{}'::uuid[])", [], { provider, webhook: true, user: PLATFORM_OWNER });
    assert.equal((await settle()).outcome, 'unknown_transfer');
    assert.deepEqual((await lock()).legs, {});
    assert.deepEqual(Object.values((await lock(MT)).legs), ['submitted']);
    assert.equal((await settle(MT)).outcome, 'applied');

    // Payees: saved as the provider's own, start to finish.
    const payee = async (n, provider) => {
      const id = `d1000000-0000-4000-8000-00000000000${n}`;
      const token = String(n).repeat(40);
      const made = await call("public.aws_payee_create($1::uuid, $2::uuid, 'Pat Payee', $3, 'individual', 'vendor', 'sandbox', 'account-1234', $4, now() + interval '7 days', NULL, NULL)",
        [id, TENANT_A, `p${n}@example.com`, token], { provider, user: MEMBER_A });
      assert.equal(made.ok, true, JSON.stringify(made));
      // The payee's own link carries no provider setting: the saved payee says whose it is.
      const step = (event, data = {}) => call('public.aws_public_payee_record($1, $2, $3::jsonb)', [token, event, JSON.stringify(data)]);
      await step('tos_accepted');
      await step('identity_submitted');
      const bank = { provider_bank_account_id: 'bank-12345', last_four: '1234', account_type: 'checking' };
      assert.equal((await step('bank_linked', bank)).error, undefined);
      assert.equal((await step('bank_verified', bank)).error, undefined);
      return { id, stakeholder: made.stakeholder_account_id };
    };
    const verify = (provider) => call("public.aws_payee_apply_status('sandbox', 'account-1234', 'verified')", [], { provider });
    const mt = await payee(1, MT);
    assert.deepEqual(await verify(), { error: 'not_found' });
    const moov = await payee(2); // the same account and bank ids at Moov are someone else
    assert.equal((await verify(MT)).recipient_id, mt.id);
    const saved = async ({ id, stakeholder }) => (await rows(`SELECT r.provider AS payee, m.provider AS bank, s.provider AS payable, s.verification_status AS status
      FROM public.external_payment_recipients r JOIN public.payment_provider_methods m ON m.external_recipient_id = r.id
      JOIN public.stakeholder_accounts s ON s.id = $2 WHERE r.id = $1`, [id, stakeholder]));
    assert.deepEqual(await saved(mt), [{ payee: MT, bank: MT, payable: MT, status: 'verified' }]);
    assert.deepEqual(await saved(moov), [{ payee: 'moov', bank: 'moov', payable: 'moov', status: 'pending' }]);
    assert.equal((await verify()).recipient_id, moov.id);

    // A partner's account, and the test/live lock.
    const locked = () => call('public.aws_tenant_has_moov_account($1::uuid)', [TENANT_B]);
    assert.equal(await locked(), false);
    await admin.query(`INSERT INTO public.payment_provider_accounts (tenant_id, provider, environment, provider_account_id) VALUES ($1, '${MT}', 'production', 'mt-acct')`, [TENANT_B]);
    assert.equal(await locked(), true);
    const partner = async (provider) => (await call("public.aws_partner_payment_account($1::uuid, $2::uuid, gen_random_uuid(), 'production')", [TENANT_A, TENANT_B], { provider, user: MEMBER_A })).provider_account_id;
    assert.deepEqual([await partner(), await partner(MT)], [null, 'mt-acct']);
  } finally {
    await close();
  }
});
