/**
 * The tenant-auto-deposit-optin route against the real SQL 195 on PostgreSQL 16: the API's own code
 * (resolveFinancialStepUpBinding, insertAppStepUpLog, runTenantAutoDepositOptin) as checksops, the API
 * login, with request.app_user_id set as withIdentity sets it. SQL 97, SQL 106 and SQL 195 are the
 * real files, applied as the owner login. This proves what the fake-client tests cannot: the step-up
 * row the server records for deposit.auto_optin is the row SQL 195's setter accepts, and each error
 * the setter raises reaches the website as its own answer, with the request's transaction still usable.
 *
 * Run: node --experimental-strip-types --test aws/tests/auto-deposit-optin-route-pg.test.mjs (needs
 * PostgreSQL 16; as root the PG helpers run the server as the ubuntu account).
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { AUTO_DEPOSIT_OPTIN_TOTP_ACTION, runTenantAutoDepositOptin } from '../functions/api/auto-deposit-optin.mjs';
import { notForAutoDeposit } from '../functions/api/auto-deposit.mjs';
import { loadAutoDepositOptinAuthority } from '../functions/api/providers/production/checkalt-authz.mjs';
import { insertAppStepUpLog, resolveFinancialStepUpBinding } from '../functions/api/auth-financial-totp.mjs';
import { MEMBER_A, MEMBER_B, PLATFORM_OWNER, TENANT_A, pgSkipReason, releaseFixture } from './helpers/release-sql-pg.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '../..');
const file = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const SQL97 = file('aws/workflows/sql/97_financial_stepup_log_server_writer.sql');
const SQL106 = file('aws/workflows/sql/106_financial_stepup_log_append_only.sql');
const SQL195 = file('aws/workflows/sql/195_tenant_auto_deposit_optin.sql');
const UNKNOWN_TENANT = 'c1950000-0000-4000-8000-0000000000ff';
const CLAIMS = { sub: 'c4386408-60e1-70e2-abb6-e6194e8e635f', origin_jti: 'b2c3d4e5-aaaa-4bbb-8ccc-000011112222' };
/**
 * The step-up log's grants as production had them before SQL 106 (as the SQL 195 test sets them), and
 * tenants.slug, a column the real table has and the step-up endpoint's membership read (TENANT_MEMBERSHIP_SQL)
 * selects; the shared fixture's tenants table does not carry it.
 */
const SCHEMA = [
  'GRANT UPDATE, DELETE ON TABLE public.financial_stepup_log TO checksops;',
  'ALTER TABLE public.tenants ADD COLUMN IF NOT EXISTS slug text;',
  // Two columns of the real table the scheduled job reads and the shared fixture's check_intake_items does not carry.
  'ALTER TABLE public.check_intake_items ADD COLUMN IF NOT EXISTS check_stage text, ADD COLUMN IF NOT EXISTS deposit_recommendation text;',
];

test('PostgreSQL 16: the route on the real SQL 195: a member turns the opt-in on only after the server recorded their deposit.auto_optin step-up, anyone in the company turns it off, the platform owner only off', { timeout: 600000 }, async (t) => {
  const reason = pgSkipReason();
  if (reason) { t.skip(reason); return; }
  let pg;
  try { pg = (await import('pg')).default; } catch { t.skip('pg module is not installed'); return; }
  const fx = await releaseFixture(pg, 'pg-optin-route-', 64340, { extra: SCHEMA });
  try {
    const owner = await fx.connectAs('checksops_admin');
    try {
      for (const text of [SQL106, SQL97, SQL195]) await owner.query(text);
    } finally {
      await owner.end();
    }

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
    const route = (user, body) => request(user, (client, mapping) => runTenantAutoDepositOptin({
      client, mapping, claims: CLAIMS, body: { tenant_id: TENANT_A, ...body }, spoof: [],
    }));
    const rows = async () => (await fx.admin.query(
      'SELECT enabled, enabled_by::text, stepup_log_id::text, disabled_by::text FROM public.tenant_auto_deposit_optins WHERE tenant_id = $1', [TENANT_A],
    )).rows;

    // Off to start with; a member reads it, a member of another company does not.
    const first = await route(MEMBER_A, { action: 'get' });
    assert.equal(first.ok, true, JSON.stringify(first));
    assert.equal(first.optin.enabled, false);
    const foreign = await route(MEMBER_B, { action: 'get' });
    assert.equal(foreign.statusCode, 403);
    assert.equal(foreign.error, 'cross_tenant_denied');

    // No step-up yet: the setter refuses, the route asks for the code, nothing is written.
    const needsCode = await route(MEMBER_A, { action: 'set', enabled: true });
    assert.equal(needsCode.statusCode, 401, JSON.stringify(needsCode));
    assert.equal(needsCode.error, 'totp_required');
    assert.equal(needsCode.actionKey, 'deposit.auto_optin');
    assert.deepEqual(await rows(), []);

    // The step-up endpoint's own binding and writer (the code check itself is not part of this test).
    const recorded = await request(MEMBER_A, async (client, mapping) => {
      const bound = await resolveFinancialStepUpBinding({
        client, mapping, claims: CLAIMS, body: { action_key: AUTO_DEPOSIT_OPTIN_TOTP_ACTION, tenant_id: TENANT_A }, spoof: {},
      });
      assert.equal(bound.ok, true, JSON.stringify(bound));
      return insertAppStepUpLog(client, mapping, bound);
    });
    assert.equal(recorded.ok, true, JSON.stringify(recorded));

    // Someone else's step-up is not this member's: the platform owner cannot turn it on, a member of another company neither.
    const ownerOn = await route(PLATFORM_OWNER, { action: 'set', enabled: true });
    assert.equal(ownerOn.statusCode, 403, JSON.stringify(ownerOn));
    assert.equal(ownerOn.error, 'not_authorized');
    const foreignOn = await route(MEMBER_B, { action: 'set', enabled: true });
    assert.equal(foreignOn.statusCode, 403);
    assert.equal(foreignOn.error, 'not_authorized');
    assert.deepEqual(await rows(), []);

    // The member, with the step-up the server just recorded: on, naming who and the step-up row.
    const on = await route(MEMBER_A, { action: 'set', enabled: true });
    assert.equal(on.ok, true, JSON.stringify(on));
    assert.equal(on.optin.enabled, true);
    assert.equal(on.optin.enabled_by_you, true);
    assert.ok(on.optin.enabled_at);
    assert.equal(on.stepup_id, recorded.stepup_id);
    assert.deepEqual(await rows(), [{ enabled: true, enabled_by: MEMBER_A, stepup_log_id: recorded.stepup_id, disabled_by: null }]);
    const seen = await route(MEMBER_A, { action: 'get' });
    assert.equal(seen.optin.enabled, true);
    assert.equal(typeof seen.optin.enabled_by_name, 'string');

    // What the scheduled job reads: the platform owner (its selection) and the member (its submit) both see who turned the
    // switch on and the step-up row; a member of another company sees nothing.
    const authority = (user) => request(user, (client) => loadAutoDepositOptinAuthority(client, TENANT_A));
    for (const user of [PLATFORM_OWNER, MEMBER_A]) {
      const row = await authority(user);
      assert.deepEqual([row?.id, row?.user_id, row?.tenant_id, row?.action_key], [recorded.stepup_id, MEMBER_A, TENANT_A, 'deposit.auto_optin'], user);
    }
    assert.equal(await authority(MEMBER_B), null);
    // And the check's own state, on the real columns: only an approved, ready check with no manual deposit is the job's.
    const leave = (user, checkId) => request(user, (client) => notForAutoDeposit(client, checkId));
    const checkId = (await fx.admin.query('SELECT id::text FROM public.check_intake_items WHERE tenant_id = $1 LIMIT 1', [TENANT_A])).rows[0].id;
    const setCheck = (status, stage, recommendation) => fx.admin.query(
      'UPDATE public.check_intake_items SET status = $2, check_stage = $3, deposit_recommendation = $4 WHERE id = $1', [checkId, status, stage, recommendation],
    );
    for (const user of [PLATFORM_OWNER, MEMBER_A]) {
      await fx.admin.query('DELETE FROM public.deposit_items WHERE check_id = $1', [checkId]);
      await setCheck('approved_for_deposit', 'ready_for_deposit', null);
      assert.equal(await leave(user, checkId), null, user);
      await fx.admin.query('INSERT INTO public.deposit_items (id, check_id, amount) VALUES (gen_random_uuid(), $1, 1)', [checkId]);
      assert.equal(await leave(user, checkId), 'manual_deposit_started', user);
      await setCheck('branch_deposit_required', 'ready_for_deposit', 'branch_deposit_recommended');
      assert.equal(await leave(user, checkId), 'branch_deposit', user);
      await setCheck('needs_review', 'ready_for_deposit', null);
      assert.equal(await leave(user, checkId), 'check_not_ready', user);
    }

    // The kill switch: the platform owner turns it off with no code; the last turn-on stays recorded.
    const off = await route(PLATFORM_OWNER, { action: 'set', enabled: false });
    assert.equal(off.ok, true, JSON.stringify(off));
    assert.equal(off.optin.enabled, false);
    assert.deepEqual(await rows(), [{ enabled: false, enabled_by: MEMBER_A, stepup_log_id: recorded.stepup_id, disabled_by: PLATFORM_OWNER }]);
    // Off: nobody's authority is left for the job.
    assert.equal(await authority(MEMBER_A), null);
    // A member turns off what is already off: still fine, still off.
    const again = await route(MEMBER_A, { action: 'set', enabled: false });
    assert.equal(again.ok, true, JSON.stringify(again));
    assert.equal(again.optin.enabled, false);

    // A company that does not exist.
    const unknown = await route(PLATFORM_OWNER, { action: 'set', enabled: false, tenant_id: UNKNOWN_TENANT });
    assert.equal(unknown.statusCode, 404, JSON.stringify(unknown));
    assert.equal(unknown.error, 'tenant_not_found');
  } finally {
    await fx.close();
  }
});
