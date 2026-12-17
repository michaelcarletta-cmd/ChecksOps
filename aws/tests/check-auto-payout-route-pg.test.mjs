/**
 * The check-auto-payout route against the real SQL 196 on PostgreSQL 16: the API's own code
 * (resolveFinancialStepUpBinding, insertAppStepUpLog, runCheckAutoPayout) as checksops, the API login,
 * with request.app_user_id set as withIdentity sets it. SQL 106, SQL 97, SQL 193 (SQL 194's
 * prerequisite), SQL 194 and SQL 196 are the real files, applied as the owner login. This proves what
 * the fake-client tests cannot: the step-up row the server records for payout.auto_arm is the row
 * SQL 196's setter accepts, the route names the row of THIS login and no other, and each error the
 * functions raise reaches the website as its own answer, with the request's transaction still usable.
 *
 * Run: node --experimental-strip-types --test aws/tests/check-auto-payout-route-pg.test.mjs (needs
 * PostgreSQL 16; as root the PG helpers run the server as the ubuntu account).
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { CHECK_AUTO_PAYOUT_TOTP_ACTION, runCheckAutoPayout } from '../functions/api/check-auto-payout.mjs';
import { insertAppStepUpLog, resolveFinancialStepUpBinding } from '../functions/api/auth-financial-totp.mjs';
import { MEMBER_A, MEMBER_B, PLATFORM_OWNER, TENANT_A, TENANT_B, pgSkipReason, releaseFixture } from './helpers/release-sql-pg.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '../..');
const file = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const SQL97 = file('aws/workflows/sql/97_financial_stepup_log_server_writer.sql');
const SQL106 = file('aws/workflows/sql/106_financial_stepup_log_append_only.sql');
const SQL193 = file('aws/workflows/sql/193_endorsement_daily_reminders.sql');
const SQL194 = file('aws/workflows/sql/194_review_fees_link_days_email_message.sql');
const SQL196 = file('aws/workflows/sql/196_check_auto_payouts.sql');

const id = (n) => `c1960000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const CHECK_OK = id(1); // tenant A, $1,000.00: 10 percent and $250.00 flat
const CHECK_OVER = id(2); // tenant A, $100.00: 60 percent and $40.01 flat
const CHECK_B = id(3); // tenant B, $200.00: $50.00 flat
const UNKNOWN_CHECK = id(99);
const ACCOUNT_A1 = id(11);
const ACCOUNT_A2 = id(12);
const ACCOUNT_B1 = id(13);
const LINK = Object.freeze({ okPercent: id(21), okFlat: id(22), overPercent: id(23), overFlat: id(24), b: id(25) });
const SUB = 'c4386408-60e1-70e2-abb6-e6194e8e635f';
/** This login, and another login of the same user (another device, or before a sign-out). */
const CLAIMS = { sub: SUB, origin_jti: 'b2c3d4e5-aaaa-4bbb-8ccc-000011112222' };
const OTHER_LOGIN = { sub: SUB, origin_jti: 'b2c3d4e5-aaaa-4bbb-8ccc-999999999999' };

/**
 * What SQL 193, SQL 194 and SQL 196 read beyond the release fixture (as their own PostgreSQL tests
 * build it), the step-up log's grants as production had them before SQL 106, and tenants.slug, which
 * the step-up endpoint's membership read (TENANT_MEMBERSHIP_SQL) selects.
 */
const SCHEMA = [
  'GRANT UPDATE, DELETE ON TABLE public.financial_stepup_log TO checksops;',
  'ALTER TABLE public.tenants ADD COLUMN IF NOT EXISTS slug text;',
  `DO $stage$ BEGIN
     IF pg_catalog.to_regtype('public.check_stage') IS NULL THEN
       CREATE TYPE public.check_stage AS ENUM ('review', 'loss_draft', 'endorsing', 'ready_for_deposit', 'deposited',
         'returned', 'funds_released', 'disbursed_externally');
     END IF;
   END $stage$;
   ALTER TABLE public.check_intake_items ADD COLUMN IF NOT EXISTS check_number text,
     ADD COLUMN IF NOT EXISTS carrier_name text, ADD COLUMN IF NOT EXISTS amount numeric(12,2),
     ADD COLUMN IF NOT EXISTS status text, ADD COLUMN IF NOT EXISTS check_stage public.check_stage;
   CREATE TABLE public.check_endorsements (
     id uuid PRIMARY KEY DEFAULT gen_random_uuid(), check_id uuid NOT NULL REFERENCES public.check_intake_items(id),
     tenant_id uuid, payee_name text NOT NULL, payee_type text NOT NULL DEFAULT 'other',
     status text NOT NULL DEFAULT 'pending', signed_at timestamptz, request_sent_at timestamptz,
     last_reminder_at timestamptz, reminder_count integer NOT NULL DEFAULT 0,
     token text UNIQUE DEFAULT gen_random_uuid()::text, token_expires_at timestamptz DEFAULT (now() + interval '30 days'),
     contact_email text, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now());
   CREATE TABLE public.endorsement_audit_log (
     id uuid PRIMARY KEY DEFAULT gen_random_uuid(), endorsement_id uuid NOT NULL, check_id uuid NOT NULL,
     event_type text NOT NULL, event_description text, event_data jsonb, actor_id uuid,
     created_at timestamptz NOT NULL DEFAULT now());
   CREATE TABLE public.check_audit_log (
     id uuid PRIMARY KEY DEFAULT gen_random_uuid(), check_id uuid NOT NULL, event_type text NOT NULL,
     event_description text, event_data jsonb DEFAULT '{}'::jsonb, actor_id uuid, tenant_id uuid,
     created_at timestamptz DEFAULT now());
   CREATE TABLE public.payment_transfers (
     id uuid PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id uuid NOT NULL, provider text NOT NULL DEFAULT 'moov',
     environment text NOT NULL DEFAULT 'sandbox', status text NOT NULL DEFAULT 'draft', idempotency_key text,
     amount_cents bigint NOT NULL, check_id uuid, leg_role text, created_at timestamptz NOT NULL DEFAULT now());
   CREATE TABLE public.checkalt_deposits (
     id uuid PRIMARY KEY DEFAULT gen_random_uuid(), check_intake_item_id uuid, tenant_id uuid,
     status text NOT NULL DEFAULT 'pending', submitted_at timestamptz,
     created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now());
   ALTER TABLE public.check_endorsements ENABLE ROW LEVEL SECURITY;
   ALTER TABLE public.endorsement_audit_log ENABLE ROW LEVEL SECURITY;
   ALTER TABLE public.check_audit_log ENABLE ROW LEVEL SECURITY;
   ALTER TABLE public.payment_transfers ENABLE ROW LEVEL SECURITY;
   ALTER TABLE public.checkalt_deposits ENABLE ROW LEVEL SECURITY;
   GRANT SELECT ON public.check_endorsements, public.endorsement_audit_log, public.check_audit_log TO checksops, authenticated;`,
  `INSERT INTO public.check_intake_items (id, tenant_id, amount) VALUES
     ('${CHECK_OK}', '${TENANT_A}', 1000.00), ('${CHECK_OVER}', '${TENANT_A}', 100.00), ('${CHECK_B}', '${TENANT_B}', 200.00);
   INSERT INTO public.stakeholder_accounts (id, tenant_id, name) VALUES
     ('${ACCOUNT_A1}', '${TENANT_A}', 'One'), ('${ACCOUNT_A2}', '${TENANT_A}', 'Two'), ('${ACCOUNT_B1}', '${TENANT_B}', 'B');
   INSERT INTO public.check_stakeholders (id, check_intake_item_id, stakeholder_account_id, tenant_id) VALUES
     ('${LINK.okPercent}', '${CHECK_OK}', '${ACCOUNT_A1}', '${TENANT_A}'), ('${LINK.okFlat}', '${CHECK_OK}', '${ACCOUNT_A2}', '${TENANT_A}'),
     ('${LINK.overPercent}', '${CHECK_OVER}', '${ACCOUNT_A1}', '${TENANT_A}'), ('${LINK.overFlat}', '${CHECK_OVER}', '${ACCOUNT_A2}', '${TENANT_A}'),
     ('${LINK.b}', '${CHECK_B}', '${ACCOUNT_B1}', '${TENANT_B}');`,
];
/** The shares, set in SQL 194's own columns once that file has added them. */
const FEES = `
  UPDATE public.check_stakeholders SET fee_type = 'percent', fee_percent = 10 WHERE id = '${LINK.okPercent}';
  UPDATE public.check_stakeholders SET fee_type = 'flat', fee_amount = 250.00 WHERE id = '${LINK.okFlat}';
  UPDATE public.check_stakeholders SET fee_type = 'percent', fee_percent = 60 WHERE id = '${LINK.overPercent}';
  UPDATE public.check_stakeholders SET fee_type = 'flat', fee_amount = 40.01 WHERE id = '${LINK.overFlat}';
  UPDATE public.check_stakeholders SET fee_type = 'flat', fee_amount = 50.00 WHERE id = '${LINK.b}';`;
const share = (link, account, cents) => ({ check_stakeholder_id: link, stakeholder_account_id: account, partner_tenant_id: null, cents });
const OK_SHARES = Object.freeze({
  check_amount_cents: 100000,
  total_cents: 35000,
  stakeholders: [share(LINK.okPercent, ACCOUNT_A1, 10000), share(LINK.okFlat, ACCOUNT_A2, 25000)],
});

test('PostgreSQL 16: the route on the real SQL 196: a member arms one check only with the payout.auto_arm step-up the server recorded in this login; another login\'s, another company\'s member and shares above the check are refused; off needs no code', { timeout: 600000 }, async (t) => {
  const reason = pgSkipReason();
  if (reason) { t.skip(reason); return; }
  let pg;
  try { pg = (await import('pg')).default; } catch { t.skip('pg module is not installed'); return; }
  const fx = await releaseFixture(pg, 'pg-payout-route-', 64360, { extra: SCHEMA });
  try {
    const owner = await fx.connectAs('checksops_admin');
    try {
      for (const text of [SQL106, SQL97, SQL193, SQL194, SQL196]) await owner.query(text);
    } finally {
      await owner.end();
    }
    await fx.admin.query(FEES);

    /** One API request: a transaction as checksops for `user`, committed when the handler succeeds (as withIdentity does). */
    const request = async (user, fn) => {
      const client = await fx.connectAs('checksops');
      try {
        await client.query('BEGIN');
        await client.query("SELECT set_config('request.app_user_id', $1, true)", [user]);
        const result = await fn(client, { application_user_id: user });
        // A refused call must leave the transaction usable (the savepoint was rolled back).
        assert.equal((await client.query('SELECT 1 AS alive')).rows[0].alive, 1);
        await client.query(result?.ok === false ? 'ROLLBACK' : 'COMMIT');
        return result;
      } finally {
        await client.end();
      }
    };
    const route = (user, body, claims = CLAIMS) => request(user, (client, mapping) => runCheckAutoPayout({
      client, mapping, claims, body: { checkId: CHECK_OK, ...body }, spoof: [],
    }));
    /** The step-up endpoint's own binding and writer (the code check itself is not part of this test). */
    const stepUp = (user, tenant, claims, check = CHECK_OK) => request(user, async (client, mapping) => {
      const bound = await resolveFinancialStepUpBinding({
        client, mapping, claims, body: { action_key: CHECK_AUTO_PAYOUT_TOTP_ACTION, tenant_id: tenant, check_intake_item_id: check }, spoof: {},
      });
      if (!bound.ok) return bound;
      return insertAppStepUpLog(client, mapping, bound);
    });
    const rows = async () => (await fx.admin.query(
      'SELECT check_id::text, enabled, status, enabled_by::text, stepup_log_id::text FROM public.check_auto_payouts ORDER BY check_id',
    )).rows;
    const audit = async () => (await fx.admin.query(
      "SELECT event_type, actor_id::text FROM public.check_audit_log WHERE event_type LIKE 'auto_payout_%' ORDER BY created_at, id",
    )).rows.map((r) => `${r.event_type} ${r.actor_id}`);

    // Off to start with; a member reads it with the shares as they stand; a member of another company does not.
    const first = await route(MEMBER_A, { action: 'get' });
    assert.equal(first.ok, true, JSON.stringify(first));
    assert.equal(first.payout.enabled, false);
    assert.equal(first.payout.status, 'off');
    assert.equal(first.payout.tenant_id, TENANT_A);
    assert.equal(first.payout.snapshot, null);
    assert.deepEqual(first.payout.current, OK_SHARES);
    assert.equal(first.payout.matches_snapshot, null);
    assert.equal(first.payout.over_allocated, false);
    assert.equal(first.payout.prior_payout, false);
    const foreign = await route(MEMBER_B, { action: 'get' });
    assert.equal(foreign.statusCode, 403, JSON.stringify(foreign));
    assert.equal(foreign.error, 'not_authorized');

    // On with no step-up: 401, nothing written.
    const needsCode = await route(MEMBER_A, { action: 'set', enabled: true });
    assert.equal(needsCode.statusCode, 401, JSON.stringify(needsCode));
    assert.equal(needsCode.error, 'totp_required');
    assert.equal(needsCode.actionKey, 'payout.auto_arm');
    assert.deepEqual(await rows(), []);

    // A step-up the same member entered in ANOTHER login: SQL 196 alone would accept that row (it carries a login
    // session and is theirs, fresh, for this company); the route does not name it, so this login is still asked.
    const elsewhere = await stepUp(MEMBER_A, TENANT_A, OTHER_LOGIN);
    assert.equal(elsewhere.ok, true, JSON.stringify(elsewhere));
    const otherLogin = await route(MEMBER_A, { action: 'set', enabled: true });
    assert.equal(otherLogin.statusCode, 401, JSON.stringify(otherLogin));
    assert.equal(otherLogin.error, 'totp_required');
    assert.deepEqual(await rows(), []);
    // (That row is one the setter itself would take: the refusal above is the route's.)
    const direct = await request(MEMBER_A, async (client) => {
      await client.query('SAVEPOINT direct');
      const result = (await client.query('SELECT public.aws_set_check_auto_payout($1::uuid, true, $2::uuid) AS r', [CHECK_OK, elsewhere.stepup_id])).rows[0].r;
      await client.query('ROLLBACK TO SAVEPOINT direct');
      return { ok: false, armed: result.status };
    });
    assert.equal(direct.armed, 'armed');
    assert.deepEqual(await rows(), []);

    // A member of another company: cannot bind a step-up to this company, and is refused with or without one of their own.
    const foreignBind = await stepUp(MEMBER_B, TENANT_A, CLAIMS);
    assert.equal(foreignBind.statusCode, 403, JSON.stringify(foreignBind));
    assert.equal(foreignBind.error, 'cross_tenant_denied');
    const theirOwn = await stepUp(MEMBER_B, TENANT_B, CLAIMS, CHECK_B);
    assert.equal(theirOwn.ok, true, JSON.stringify(theirOwn));
    for (const body of [{ action: 'set', enabled: true }, { action: 'set', enabled: false }]) {
      const foreignSet = await route(MEMBER_B, body);
      assert.equal(foreignSet.statusCode, 403, JSON.stringify(foreignSet));
      assert.equal(foreignSet.error, 'not_authorized');
    }
    assert.deepEqual(await rows(), []);

    // The member's own step-up in this login, then a newer one in the other login: the route names this login's row.
    const recorded = await stepUp(MEMBER_A, TENANT_A, CLAIMS);
    assert.equal(recorded.ok, true, JSON.stringify(recorded));
    const newerElsewhere = await stepUp(MEMBER_A, TENANT_A, OTHER_LOGIN);
    assert.equal(newerElsewhere.ok, true);
    assert.notEqual(newerElsewhere.stepup_id, recorded.stepup_id);

    // Shares above the check ($60.00 + $40.01 of $100.00): refused with its own code even with the step-up, nothing written.
    const over = await route(MEMBER_A, { action: 'set', enabled: true, checkId: CHECK_OVER });
    assert.equal(over.statusCode, 422, JSON.stringify(over));
    assert.equal(over.error, 'over_allocated');
    assert.deepEqual(await rows(), []);
    const overSeen = await route(MEMBER_A, { action: 'get', checkId: CHECK_OVER });
    assert.equal(overSeen.payout.over_allocated, true);
    assert.equal(overSeen.payout.current.total_cents, 10001);
    assert.equal(overSeen.payout.enabled, false);

    // The platform owner cannot turn it on.
    const ownerOn = await route(PLATFORM_OWNER, { action: 'set', enabled: true });
    assert.equal(ownerOn.statusCode, 401, JSON.stringify(ownerOn));
    assert.equal(ownerOn.error, 'totp_required');
    assert.deepEqual(await rows(), []);

    // On, with the member's own step-up of this login: armed, with the shares recorded and the row named.
    const on = await route(MEMBER_A, { action: 'set', enabled: true });
    assert.equal(on.ok, true, JSON.stringify(on));
    assert.equal(on.payout.enabled, true);
    assert.equal(on.payout.status, 'armed');
    assert.deepEqual(on.payout.snapshot, OK_SHARES);
    assert.deepEqual(on.payout.current, OK_SHARES);
    assert.equal(on.payout.matches_snapshot, true);
    assert.equal(on.payout.enabled_by_you, true);
    assert.ok(on.payout.enabled_at);
    assert.equal(on.stepup_id, recorded.stepup_id);
    assert.deepEqual(await rows(), [{ check_id: CHECK_OK, enabled: true, status: 'armed', enabled_by: MEMBER_A, stepup_log_id: recorded.stepup_id }]);
    // The same row in the other login reads as on, turned on by this member.
    const seen = await route(MEMBER_A, { action: 'get' }, OTHER_LOGIN);
    assert.equal(seen.payout.enabled, true);
    assert.equal(seen.payout.enabled_by_you, true);

    // A share changed after the turn-on: the reader says the recorded shares no longer match.
    await fx.admin.query(`UPDATE public.check_stakeholders SET fee_amount = 300.00 WHERE id = '${LINK.okFlat}'`);
    const changed = await route(MEMBER_A, { action: 'get' });
    assert.equal(changed.payout.matches_snapshot, false);
    assert.deepEqual(changed.payout.snapshot, OK_SHARES);
    assert.equal(changed.payout.current.total_cents, 40000);

    // Off: no code, from a login that never entered one; the last turn-on stays recorded.
    const off = await route(MEMBER_A, { action: 'set', enabled: false }, { sub: SUB });
    assert.equal(off.ok, true, JSON.stringify(off));
    assert.equal(off.payout.enabled, false);
    assert.equal(off.payout.status, 'off');
    assert.equal(off.stepup_id, null);
    assert.deepEqual(off.payout.snapshot, OK_SHARES);
    assert.deepEqual(await rows(), [{ check_id: CHECK_OK, enabled: false, status: 'off', enabled_by: MEMBER_A, stepup_log_id: recorded.stepup_id }]);
    // Off again, by the platform owner (the stop always works): still fine, still off.
    const again = await route(PLATFORM_OWNER, { action: 'set', enabled: false });
    assert.equal(again.ok, true, JSON.stringify(again));
    assert.equal(again.payout.enabled, false);

    // Once the job holds a check it can neither be turned off nor armed again.
    const rearm = await route(MEMBER_A, { action: 'set', enabled: true });
    assert.equal(rearm.ok, true, JSON.stringify(rearm));
    assert.equal(rearm.payout.snapshot.total_cents, 40000);
    await fx.admin.query(`UPDATE public.check_auto_payouts SET status = 'claimed', send_key = gen_random_uuid(), claimed_at = now() WHERE check_id = '${CHECK_OK}'`);
    const busy = await route(MEMBER_A, { action: 'set', enabled: false });
    assert.equal(busy.statusCode, 409, JSON.stringify(busy));
    assert.equal(busy.error, 'in_progress');
    const taken = await route(MEMBER_A, { action: 'set', enabled: true });
    assert.equal(taken.statusCode, 409, JSON.stringify(taken));
    assert.equal(taken.error, 'already_processed');

    // A check that does not exist: the platform owner is told so; a member is not told whether it exists.
    const unknown = await route(PLATFORM_OWNER, { action: 'get', checkId: UNKNOWN_CHECK });
    assert.equal(unknown.statusCode, 404, JSON.stringify(unknown));
    assert.equal(unknown.error, 'check_not_found');
    const unknownMember = await route(MEMBER_A, { action: 'get', checkId: UNKNOWN_CHECK });
    assert.equal(unknownMember.statusCode, 403);

    // Each accepted change is one audit row by its actor; no refused call wrote one.
    assert.deepEqual(await audit(), [
      `auto_payout_enabled ${MEMBER_A}`, `auto_payout_disabled ${MEMBER_A}`, `auto_payout_enabled ${MEMBER_A}`,
    ]);
  } finally {
    await fx.close();
  }
});
