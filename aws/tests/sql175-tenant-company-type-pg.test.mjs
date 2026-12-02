/**
 * SQL 175 (aws/workflows/sql/175_tenant_company_type.sql) on PostgreSQL 16, through its production tool, with the real
 * SQL 29 / 30, SQL 90-102, SQL 120, SQL 152 and SQL 154 files applied first on the release fixture
 * (helpers/release-sql-pg.mjs: every object owned by the non-superuser checksops_admin, production's admin login, which
 * applies the file; checksops is the API login in role authenticated; the caller is request.app_user_id). So the tenants
 * column guard is SQL 154's real body on SQL 93's real trigger, and the audit trigger is SQL 102's.
 *
 * Owner 2026-12-01: "For deductible build option A company settings. Platform tenant sets it. There should be a drop down
 * to select the type of company. If a company does both we will leave it as contractor so they see the deductible."
 * (contractor for every existing company is the operator's stated default, not objected to by the owner).
 * A company type on every tenant, contractor or public adjuster, set only by the platform owner:
 *
 *   - the file refuses (55000), and changes nothing, with sql175_unexpected_column (a company_type column of another
 *     shape) and sql175_prerequisite_missing (the audit trigger disabled; a guard that does not read the profile list);
 *   - one apply through the production tool reaches the intended fingerprint from the derived pre-state; every existing
 *     tenant and a new one read contractor; NULL and any other word are refused by the column (23502, 23514);
 *   - the platform owner sets public_adjuster and contractor through aws_platform_owner_set_tenant_profile; the saved
 *     profile returns company_type; each change writes one tenant_pricing_audit row (actor, old -> new), the same value
 *     none;
 *   - a bad value is refused (22023 invalid_value, DETAIL company_type) with nothing written: another word, another
 *     case, padding, the empty string, null, a number, a boolean, an array, an object;
 *   - a member (and a tenant's own owner role) is refused by the setter (42501 not_authorized) and by the column guard on
 *     a direct UPDATE (42501 tenant_column_not_member_writable: company_type), alone or next to a branding column;
 *     branding still saves; the member reads the column; another tenant's member reaches no row;
 *   - the platform owner's direct UPDATE (reaching the row as a member, SQL 90) passes the guard and is audited;
 *   - SQL 102's other fields, refusals and the functions' attributes and ACL are as before; the guard and the audit
 *     trigger function keep their bodies;
 *   - the API (tenant-billing-admin profile-update, tenant-billing-handlers.mjs) reaches the setter as checksops: the
 *     platform owner sets both values (audited), a bad value and a member are refused before the setter is called;
 *   - the file run again is a no-op (the value kept) and the tool refuses a re-apply.
 *
 * Run: node --test aws/tests/sql175-tenant-company-type-pg.test.mjs (needs PostgreSQL 16; as root the PG helpers run the
 * server as the ubuntu account).
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { CODES } from '../../scripts/deployment-guard/lib/errors.mjs';
import {
  executeReleaseProductionApply,
  inspectReleaseProduction,
  loadReleaseProductionPin,
} from '../../scripts/deployment-guard/lib/release-sql-production-apply.mjs';
import { releaseFunctionDefinitions, releaseIntendedState, releaseStateHash } from '../../scripts/deployment-guard/lib/release-sql-state.mjs';
import { MEMBER_A, MEMBER_B, PLATFORM_OWNER, TENANT_A, TENANT_B, pgSkipReason, releaseFixture, sql98To100Schema } from './helpers/release-sql-pg.mjs';
import { PAYMENT_SCHEMA } from './helpers/sql109-payment-schema.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '../..');
const KEY = 'sql175';
const COLS = 'public.aws_tenant_profile_columns()';
const SETTER = 'public.aws_platform_owner_set_tenant_profile(uuid, jsonb)';
const GUARD = 'public.aws_tenants_member_column_guard()';
const AUDIT = 'public.aws_tenant_profile_audit_row()';
const STAGING_REF = 'https://github.com/michaelcarletta-cmd/ChecksOps/actions/runs/0000000000';
const PIN = loadReleaseProductionPin(KEY, ROOT);
const TEXT = fs.readFileSync(path.join(ROOT, PIN.filename), 'utf8');
const sql = (name) => fs.readFileSync(path.join(ROOT, 'aws/workflows/sql', name), 'utf8');
const SQL102 = sql('102_platform_owner_tenant_profile.sql');
const SQL154 = sql('154_tenant_starter_package.sql');
const BEFORE = Object.freeze([
  '90_users_only_tenant_roles.sql', '91_moov_onboarding.sql', '92_signature_request_check_files_link_grant.sql',
  '93_tenant_company_info.sql', '94_document_library_restore.sql', '96_platform_owner_tenant_pricing.sql',
  '97_financial_stepup_log_server_writer.sql', '95_remove_freedom_claims_bridge.sql', '98_tenant_fee_collection.sql',
  '99_mortgage_desk_completion_messages.sql', '100_mortgage_desk_live_access.sql', '101_invite_identity_insert_order.sql',
  '102_platform_owner_tenant_profile.sql', '120_usage_events_at_approval_and_send.sql',
  '152_invoice_and_failed_deposit_fees.sql', '154_tenant_starter_package.sql',
]);
/** The expected pre-state: SQL 102's two functions, the column and the CHECK absent. */
const SQL102_STATE = releaseIntendedState('sql102', SQL102);
const PRE = releaseStateHash(KEY, { functions: { [COLS]: SQL102_STATE.functions[COLS], [SETTER]: SQL102_STATE.functions[SETTER] } });
const NO_TENANT = '99999999-9999-4999-8999-999999999999';
const NEW_TENANT = '77777777-7777-4777-8777-777777777777';
const CONFIG = ['search_path=public, pg_temp', 'row_security=off'];

// The shapes SQL 120 and SQL 152 read and write that the release fixture lacks (as release-sql154-executor.test.mjs),
// and the tenants profile columns as the Supabase-era migrations left them (as the SQL 102 test).
const SCHEMA = `
ALTER TABLE public.tenants ADD COLUMN IF NOT EXISTS next_day_rate_cents integer, ADD COLUMN IF NOT EXISTS same_day_rate_cents integer;
ALTER TABLE public.check_billing_events ADD COLUMN payment_transfer_id uuid, ADD COLUMN billed_at timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN invoice_id uuid, ADD COLUMN claim_id uuid, ADD COLUMN source_kind text, ADD COLUMN source_id uuid,
  ADD COLUMN updated_at timestamptz NOT NULL DEFAULT now(),
  ADD CONSTRAINT check_billing_events_check_event_unique UNIQUE (check_intake_item_id, event_type);
ALTER TABLE public.check_billing_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.payment_transfers ADD COLUMN speed text NOT NULL DEFAULT 'standard', ADD COLUMN requested_speed text;
CREATE TABLE public.checkalt_deposits (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), check_intake_item_id uuid, tenant_id uuid,
  status text NOT NULL DEFAULT 'pending', submitted_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now());
ALTER TABLE public.checkalt_deposits ENABLE ROW LEVEL SECURITY;
CREATE TABLE public.moov_invoices (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id uuid NOT NULL, status text NOT NULL DEFAULT 'draft',
  sent_at timestamptz, claim_id uuid, created_at timestamptz NOT NULL DEFAULT now());
ALTER TABLE public.moov_invoices ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.tenants ADD COLUMN slug text UNIQUE, ADD COLUMN custom_domain text UNIQUE,
  ADD COLUMN max_checks_per_month integer DEFAULT 100, ADD COLUMN is_test_account boolean NOT NULL DEFAULT false,
  ADD COLUMN moov_environment text NOT NULL DEFAULT 'sandbox', ADD COLUMN kyc_status text NOT NULL DEFAULT 'pending',
  ADD COLUMN kyc_notes text, ADD COLUMN internal_notes text;
UPDATE public.tenants SET slug = 'tenant-a', partner_code = 'PA' WHERE id = '${TENANT_A}';
UPDATE public.tenants SET slug = 'tenant-b', partner_code = 'PB' WHERE id = '${TENANT_B}';
`;

const authorized = (pin, live) => Object.freeze({
  ...pin,
  authorization: 'Owner approved test fixture',
  execute: true,
  expected_live_definition_sha256: live,
  staging_acceptance: { ok: true, reference: STAGING_REF, basis: 'test fixture' },
});
function manifest(pin) {
  const live = pin.expected_live_definition_sha256;
  const fingerprint = { sql: live };
  const workstream = `prod-${pin.migration}-pg-test`;
  return {
    workstream_id: workstream,
    branch: 'main',
    commit: 'a'.repeat(40),
    operator: 'owner',
    target_environment: 'production',
    target_component: 'production-sql',
    deployment_type: 'sql-apply',
    owned_components: [pin.filename],
    filename: pin.filename,
    migration_id: pin.migration_id,
    source_sha256: pin.source_sha256,
    expected_live_definition_sha256: live,
    intended_replacement_sha256: pin.intended_replacement_sha256,
    live_definition_sha256: live,
    preflight_live_fingerprint: fingerprint,
    production_fingerprint: fingerprint,
    immediately_before_fingerprint: fingerprint,
    staging_acceptance: pin.staging_acceptance,
    approval: { approved: true, workstream_id: workstream },
    authorization_phrase: pin.authorization_phrase,
    one_use_id: `${pin.migration}-prod-${process.pid}-${Math.random().toString(16).slice(2)}`,
    build_timestamp: '2026-12-01T20:00:00.000Z',
  };
}
const consumedPath = () => path.join(os.tmpdir(), `sql175-pg-consumed-${process.pid}-${Math.random().toString(16).slice(2)}.json`);
const SET = 'SELECT public.aws_platform_owner_set_tenant_profile($1, $2::jsonb) AS r';

test('PostgreSQL 16: SQL 175 through its production tool: every tenant a contractor; only the platform owner sets the company type, validated and audited; members are refused by the setter and by the column guard; re-run a no-op', { timeout: 600000 }, async (t) => {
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
  const fx = await releaseFixture(pg, 'pg-sql175-company-type-', 62750, { extra: [...sql98To100Schema(), PAYMENT_SCHEMA, SCHEMA] });
  let api = null;
  try {
    const { admin, connectAs, applyPredecessors } = fx;
    await applyPredecessors();
    const asOwner = async (texts) => {
      const owner = await connectAs('checksops_admin');
      try { for (const text of texts) await owner.query(text); } finally { await owner.end(); }
    };
    /** The file as the owner; returns the error, or null. */
    const runFile = async () => {
      try {
        await asOwner([TEXT]);
        return null;
      } catch (error) {
        return error;
      }
    };
    await asOwner(BEFORE.map(sql));
    const connect = () => connectAs('checksops_admin');
    const inspect = async (pin = PIN) => (await inspectReleaseProduction(KEY, { connect, pin, root: ROOT })).details;
    const bodyOf = async (identity) => (await admin.query('SELECT p.prosrc FROM pg_catalog.pg_proc p WHERE p.oid = pg_catalog.to_regprocedure($1)', [identity])).rows[0]?.prosrc ?? null;
    const hasColumn = async () => (await admin.query(`SELECT count(*)::int AS n FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'tenants' AND column_name = 'company_type'`)).rows[0].n === 1;
    const old = releaseFunctionDefinitions(SQL102);
    const guardBefore = await bodyOf(GUARD);
    const auditBefore = await bodyOf(AUDIT);
    assert.equal(guardBefore, releaseFunctionDefinitions(SQL154).aws_tenants_member_column_guard.prosrc);
    assert.equal(auditBefore, old.aws_tenant_profile_audit_row.prosrc);

    // 1) The derived pre-state: SQL 102's two functions, no column, no CHECK.
    const s = await inspect();
    assert.deepEqual(s.precondition_failures, [], JSON.stringify(s.release_sql_inspect));
    assert.deepEqual(s.release_sql_inspect.prerequisites_missing, []);
    assert.deepEqual(s.predecessors, { sql102: true });
    assert.equal(s.already_applied, false);
    assert.equal(s.live_definition_sha256, PRE);

    // 2) The file refuses, and changes nothing.
    const unchanged = async () => {
      assert.equal(await bodyOf(COLS), old.aws_tenant_profile_columns.prosrc);
      assert.equal(await bodyOf(SETTER), old.aws_platform_owner_set_tenant_profile.prosrc);
    };
    // A company_type column of another shape (the engine refuses it too, before the file runs).
    await admin.query('ALTER TABLE public.tenants ADD COLUMN company_type text');
    try {
      const refused = await runFile();
      assert.equal(refused?.code, '55000', refused?.message);
      assert.match(refused.message, /sql175_unexpected_column/);
      assert.ok((await inspect()).precondition_failures.includes('added_columns_absent_or_intended'));
      await unchanged();
    } finally {
      await admin.query('ALTER TABLE public.tenants DROP COLUMN company_type');
    }
    // The audit trigger disabled.
    await admin.query('ALTER TABLE public.tenants DISABLE TRIGGER aws_tenant_profile_audit');
    try {
      const refused = await runFile();
      assert.equal(refused?.code, '55000', refused?.message);
      assert.match(refused.message, /sql175_prerequisite_missing: trigger aws_tenant_profile_audit on public\.tenants \(SQL 102\)/);
      assert.equal(await hasColumn(), false);
      await unchanged();
    } finally {
      await admin.query('ALTER TABLE public.tenants ENABLE TRIGGER aws_tenant_profile_audit');
    }
    // A guard that does not read the profile list (SQL 96's and earlier): the platform owner could not set the column.
    await asOwner(['CREATE OR REPLACE FUNCTION public.aws_tenants_member_column_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = public AS $$ BEGIN RETURN NEW; END $$']);
    try {
      const refused = await runFile();
      assert.equal(refused?.code, '55000', refused?.message);
      assert.match(refused.message, /sql175_prerequisite_missing: public\.aws_tenants_member_column_guard\(\) reading aws_tenant_profile_columns\(\)/);
      assert.equal(await hasColumn(), false);
      await unchanged();
    } finally {
      await asOwner([SQL154]);
    }
    assert.equal(await bodyOf(GUARD), guardBefore);
    assert.equal((await inspect()).live_definition_sha256, PRE);

    // 3) One apply through the production tool: the intended fingerprint.
    const pin = authorized(PIN, PRE);
    const applied = await executeReleaseProductionApply(KEY, manifest(pin), { root: ROOT, pin, connect, consumedPath: consumedPath() });
    assert.equal(applied.ok, true, JSON.stringify(applied));
    assert.equal(applied.details.receipt.before_hash, PRE);
    assert.equal(applied.details.receipt.after_hash, PIN.intended_replacement_sha256);
    assert.equal(await bodyOf(GUARD), guardBefore, 'the guard keeps SQL 154\'s body');
    assert.equal(await bodyOf(AUDIT), auditBefore, 'the audit trigger function keeps SQL 102\'s body');
    assert.equal((await admin.query(`SELECT count(*)::int AS n FROM public.tenant_pricing_audit WHERE field = 'company_type'`)).rows[0].n, 0, 'the apply writes no audit row');

    // 4) Every existing tenant is a contractor; a new one too; the column refuses NULL and any other word.
    const types = async () => Object.fromEntries((await admin.query('SELECT id::text, company_type FROM public.tenants ORDER BY id')).rows.map((row) => [row.id, row.company_type]));
    assert.deepEqual(await types(), { [TENANT_A]: 'contractor', [TENANT_B]: 'contractor' });
    await admin.query(`INSERT INTO public.tenants (id, name) VALUES ($1, 'New')`, [NEW_TENANT]);
    assert.equal((await types())[NEW_TENANT], 'contractor');
    await assert.rejects(admin.query(`UPDATE public.tenants SET company_type = NULL WHERE id = $1`, [NEW_TENANT]), (e) => e.code === '23502');
    await assert.rejects(admin.query(`UPDATE public.tenants SET company_type = 'roofer' WHERE id = $1`, [NEW_TENANT]),
      (e) => e.code === '23514' && e.constraint === 'tenants_company_type_valid');
    await admin.query('DELETE FROM public.tenants WHERE id = $1', [NEW_TENANT]);

    api = await connectAs('checksops');
    const as = async (user, text, params) => {
      await api.query('BEGIN');
      try {
        await api.query("SELECT set_config('request.app_user_id', $1, true)", [user]);
        const out = await api.query(text, params);
        await api.query('COMMIT');
        return out;
      } catch (error) {
        await api.query('ROLLBACK');
        throw error;
      }
    };
    const setProfile = (user, body, tenant = TENANT_A) => as(user, SET, [tenant, JSON.stringify(body)]);
    const refuses = (promise, code, message, detail) => assert.rejects(promise, (e) => {
      assert.equal(e.code, code, `${e.code} ${e.message}`);
      assert.match(e.message, message);
      if (detail !== undefined) assert.equal(e.detail, detail);
      return true;
    });
    const audit = async (since, tenant = TENANT_A) => (await admin.query(`SELECT field, actor_id, old_value, new_value FROM public.tenant_pricing_audit
      WHERE tenant_id = $1 AND created_at >= $2 ORDER BY field`, [tenant, since])).rows;
    const now = async () => (await admin.query('SELECT clock_timestamp() AS t')).rows[0].t;

    // 5) The platform owner sets both values; the saved profile returns it; one audit row per change.
    let since = await now();
    const saved = (await setProfile(PLATFORM_OWNER, { company_type: 'public_adjuster' })).rows[0].r;
    assert.equal(saved.ok, true);
    assert.equal(saved.tenant_id, TENANT_A);
    assert.equal(saved.tenant.company_type, 'public_adjuster');
    assert.deepEqual(Object.keys(saved.tenant).sort(), ['company_type', 'custom_domain', 'id', 'internal_notes', 'is_test_account', 'kyc_notes', 'kyc_status',
      'max_checks_per_month', 'moov_environment', 'name', 'partner_code', 'slug', 'subscription_status']);
    assert.deepEqual(await types(), { [TENANT_A]: 'public_adjuster', [TENANT_B]: 'contractor' });
    assert.deepEqual(await audit(since), [{ field: 'company_type', actor_id: PLATFORM_OWNER, old_value: 'contractor', new_value: 'public_adjuster' }]);
    // The same value again: accepted, nothing audited.
    since = await now();
    assert.equal((await setProfile(PLATFORM_OWNER, { company_type: 'public_adjuster' })).rows[0].r.tenant.company_type, 'public_adjuster');
    assert.deepEqual(await audit(since), []);
    // Back to contractor, next to another profile field: one audit row each.
    since = await now();
    const back = (await setProfile(PLATFORM_OWNER, { company_type: 'contractor', kyc_status: 'approved' })).rows[0].r;
    assert.deepEqual([back.tenant.company_type, back.tenant.kyc_status], ['contractor', 'approved']);
    assert.deepEqual(await audit(since), [
      { field: 'company_type', actor_id: PLATFORM_OWNER, old_value: 'public_adjuster', new_value: 'contractor' },
      { field: 'kyc_status', actor_id: PLATFORM_OWNER, old_value: 'pending', new_value: 'approved' },
    ]);

    // 6) A bad value is refused with the other branches' error, and nothing is written (the name sent with it neither).
    const beforeBad = (await admin.query('SELECT name, company_type FROM public.tenants WHERE id = $1', [TENANT_A])).rows[0];
    since = await now();
    for (const value of ['roofer', 'Contractor', 'PUBLIC_ADJUSTER', ' contractor', 'public adjuster', '', null, 5, true, ['contractor'], { type: 'contractor' }]) {
      await refuses(setProfile(PLATFORM_OWNER, { name: 'Should Not Stick', company_type: value }), '22023', /invalid_value/, 'company_type');
    }
    assert.deepEqual((await admin.query('SELECT name, company_type FROM public.tenants WHERE id = $1', [TENANT_A])).rows[0], beforeBad);
    assert.deepEqual(await audit(since), []);
    await refuses(setProfile(PLATFORM_OWNER, { company_type: 'public_adjuster' }, NO_TENANT), 'P0002', /tenant_not_found/);

    // 7) Members cannot change it: not through the setter, not through a direct UPDATE (the column guard).
    await refuses(setProfile(MEMBER_A, { company_type: 'public_adjuster' }), '42501', /not_authorized/);
    // MEMBER_B holds the owner role of tenant B: a tenant's own owner is not the platform owner.
    await refuses(setProfile(MEMBER_B, { company_type: 'public_adjuster' }, TENANT_B), '42501', /not_authorized/);
    await refuses(as('', SET, [TENANT_A, JSON.stringify({ company_type: 'public_adjuster' })]), '42501', /not_authorized/);
    await refuses(as(MEMBER_A, "UPDATE public.tenants SET company_type = 'public_adjuster' WHERE id = $1", [TENANT_A]),
      '42501', /tenant_column_not_member_writable: company_type/);
    await refuses(as(MEMBER_B, "UPDATE public.tenants SET company_type = 'public_adjuster' WHERE id = $1", [TENANT_B]),
      '42501', /tenant_column_not_member_writable: company_type/);
    // Next to a column a member may change: still refused, and the branding change with it.
    await refuses(as(MEMBER_A, "UPDATE public.tenants SET name = 'Sneak', company_type = 'public_adjuster' WHERE id = $1", [TENANT_A]),
      '42501', /tenant_column_not_member_writable: company_type/);
    // Another tenant's member reaches no row at all (SQL 90's aws_write_tenants).
    assert.equal((await as(MEMBER_B, "UPDATE public.tenants SET company_type = 'public_adjuster' WHERE id = $1", [TENANT_A])).rowCount, 0);
    assert.deepEqual(await types(), { [TENANT_A]: 'contractor', [TENANT_B]: 'contractor' });
    // Branding still saves, and a member's UPDATE that leaves the column alone is not refused.
    assert.equal((await as(MEMBER_A, "UPDATE public.tenants SET name = 'Member Branded', company_phone = '555-0100' WHERE id = $1", [TENANT_A])).rowCount, 1);
    // The member reads the column through the existing SELECT policy.
    assert.deepEqual((await as(MEMBER_A, 'SELECT company_type FROM public.tenants WHERE id = $1', [TENANT_A])).rows, [{ company_type: 'contractor' }]);

    // 8) The platform owner's direct UPDATE passes the guard and is audited. SQL 90's aws_write_tenants admits members
    //    only, so the platform owner reaches the row here as a member of tenant B (as the SQL 102 test does).
    assert.equal((await as(PLATFORM_OWNER, "UPDATE public.tenants SET company_type = 'public_adjuster' WHERE id = $1", [TENANT_B])).rowCount, 0);
    await admin.query(`INSERT INTO public.tenant_users (tenant_id, user_id, role) VALUES ($1, $2, 'viewer')`, [TENANT_B, PLATFORM_OWNER]);
    since = await now();
    assert.equal((await as(PLATFORM_OWNER, "UPDATE public.tenants SET company_type = 'public_adjuster' WHERE id = $1", [TENANT_B])).rowCount, 1);
    assert.deepEqual(await audit(since, TENANT_B), [{ field: 'company_type', actor_id: PLATFORM_OWNER, old_value: 'contractor', new_value: 'public_adjuster' }]);
    await refuses(as(PLATFORM_OWNER, "UPDATE public.tenants SET company_type = 'roofer' WHERE id = $1", [TENANT_B]), '23514', /tenants_company_type_valid/);
    assert.deepEqual(await types(), { [TENANT_A]: 'contractor', [TENANT_B]: 'public_adjuster' });

    // 9) SQL 102's other fields and refusals are as before.
    since = await now();
    const other = (await setProfile(PLATFORM_OWNER, { name: '  Acme Roofing  ', custom_domain: 'Checks.Acme-Roofing.COM', subscription_status: 'past_due',
      max_checks_per_month: 250, kyc_notes: 'ID verified', internal_notes: 'VIP' })).rows[0].r.tenant;
    assert.deepEqual([other.name, other.custom_domain, other.subscription_status, other.max_checks_per_month, other.kyc_notes, other.internal_notes, other.company_type],
      ['Acme Roofing', 'checks.acme-roofing.com', 'past_due', 250, 'ID verified', 'VIP', 'contractor']);
    assert.deepEqual((await audit(since)).map((row) => row.field), ['custom_domain', 'internal_notes', 'kyc_notes', 'max_checks_per_month', 'name', 'subscription_status']);
    for (const key of ['slug', 'partner_code']) await refuses(setProfile(PLATFORM_OWNER, { [key]: 'changed' }), '22023', /field_not_editable/, key);
    for (const key of ['moov_environment', 'per_check_rate_cents', 'deposits_enabled', 'logo_url', 'company_kind']) {
      await refuses(setProfile(PLATFORM_OWNER, { [key]: 'x' }), '22023', /invalid_field/, key);
    }
    for (const [key, value] of [['name', ''], ['subscription_status', 'bogus'], ['kyc_status', 'maybe'], ['max_checks_per_month', -1], ['is_test_account', 'yes'], ['kyc_notes', 5]]) {
      await refuses(setProfile(PLATFORM_OWNER, { [key]: value }), '22023', /invalid_value/, key);
    }
    await refuses(setProfile(PLATFORM_OWNER, {}), '22023', /missing_required_field/);

    // 9b) The API: tenant-billing-admin profile-update (tenant-billing-handlers.mjs) reaches this setter as the API role,
    //     inside the request's transaction, and returns the saved company type.
    //     The handler imports the API's own dependencies (@aws-sdk/client-ses through email.mjs). The deployment-guard job
    //     installs only pg, so this section runs where those are installed (aws-migration-guards, and locally) and says
    //     so where they are not. Any other import error fails the test.
    let apiHandlers = null;
    try {
      apiHandlers = await import('../functions/api/tenant-billing-handlers.mjs');
    } catch (error) {
      if (error?.code !== 'ERR_MODULE_NOT_FOUND' || !/@aws-sdk\//.test(String(error.message))) throw error;
      t.diagnostic(`section 9b (the API handler) not run here: ${error.message}`);
    }
    if (apiHandlers) {
      const { SET_TENANT_PROFILE_SQL, handleTenantBillingAdmin } = apiHandlers;
      const viaApi = async (user, body) => {
        const sent = [];
        const client = { query: (text, params) => { sent.push(String(text)); return api.query(text, params); } };
        await api.query('BEGIN');
        try {
          await api.query("SELECT set_config('request.app_user_id', $1, true)", [user]);
          const res = await handleTenantBillingAdmin({ body: JSON.stringify({ action: 'profile-update', tenant_id: TENANT_A, ...body }) },
            { client, mapping: { application_user_id: user } });
          await api.query(res.ok === true ? 'COMMIT' : 'ROLLBACK');
          return { res, setterCalls: sent.filter((text) => text === SET_TENANT_PROFILE_SQL).length };
        } catch (error) {
          await api.query('ROLLBACK');
          throw error;
        }
      };
      since = await now();
      const apiSaved = await viaApi(PLATFORM_OWNER, { company_type: 'public_adjuster', company_kind: 'x' });
      assert.equal(apiSaved.res.ok, true, JSON.stringify(apiSaved.res));
      assert.deepEqual([apiSaved.res.statusCode, apiSaved.res.saved, apiSaved.res.tenant_id, apiSaved.res.tenant.company_type, apiSaved.setterCalls],
        [200, true, TENANT_A, 'public_adjuster', 1]);
      assert.deepEqual(await audit(since), [{ field: 'company_type', actor_id: PLATFORM_OWNER, old_value: 'contractor', new_value: 'public_adjuster' }]);
      // A bad value: refused by the API before the setter is called, nothing written.
      since = await now();
      for (const value of ['roofer', 'Contractor', '', null, 5]) {
        const bad = await viaApi(PLATFORM_OWNER, { name: 'Should Not Stick', company_type: value });
        assert.deepEqual([bad.res.ok, bad.res.statusCode, bad.res.error, bad.res.field, bad.res.message, bad.setterCalls],
          [false, 400, 'invalid_value', 'company_type', 'Company type has an invalid value.', 0], JSON.stringify(value));
      }
      // A member is refused by the API (is_platform_owner() is false for them) before the setter is called.
      const apiMember = await viaApi(MEMBER_A, { company_type: 'contractor' });
      assert.deepEqual([apiMember.res.ok, apiMember.res.statusCode, apiMember.res.error, apiMember.setterCalls], [false, 403, 'platform_owner_required', 0]);
      assert.deepEqual(await audit(since), []);
      assert.deepEqual((await admin.query('SELECT name, company_type FROM public.tenants WHERE id = $1', [TENANT_A])).rows[0],
        { name: 'Acme Roofing', company_type: 'public_adjuster' });
      // Back to contractor through the API.
      since = await now();
      const apiBack = await viaApi(PLATFORM_OWNER, { company_type: 'contractor' });
      assert.deepEqual([apiBack.res.ok, apiBack.res.tenant.company_type, apiBack.setterCalls], [true, 'contractor', 1]);
      assert.deepEqual(await audit(since), [{ field: 'company_type', actor_id: PLATFORM_OWNER, old_value: 'public_adjuster', new_value: 'contractor' }]);
      assert.deepEqual(await types(), { [TENANT_A]: 'contractor', [TENANT_B]: 'public_adjuster' });
    }

    // 10) The functions' shape: SQL 102's attributes and ACL (EXECUTE for checksops and authenticated, not PUBLIC).
    const shape = (await admin.query(`SELECT p.proname, p.prosecdef, p.provolatile, p.proconfig, pg_catalog.pg_get_userbyid(p.proowner) AS owner,
        (SELECT array_agg(g.name ORDER BY g.name) FROM (
           SELECT CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE a.grantee::regrole::text END AS name
             FROM aclexplode(p.proacl) a WHERE a.grantee <> p.proowner) g) AS grantees
      FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace
       AND p.proname IN ('aws_platform_owner_set_tenant_profile', 'aws_tenant_profile_columns')
      ORDER BY p.proname`)).rows;
    assert.deepEqual(shape, [
      { proname: 'aws_platform_owner_set_tenant_profile', prosecdef: true, provolatile: 'v', proconfig: CONFIG, owner: 'checksops_admin', grantees: ['authenticated', 'checksops'] },
      { proname: 'aws_tenant_profile_columns', prosecdef: false, provolatile: 'i', proconfig: ['search_path=public'], owner: 'checksops_admin', grantees: ['authenticated', 'checksops'] },
    ]);
    assert.equal(await bodyOf(GUARD), guardBefore);
    assert.equal(await bodyOf(AUDIT), auditBefore);

    // 11) The file again is a no-op (the values kept); the tool sees it in place and refuses a re-apply.
    const kept = await types();
    assert.equal(await runFile(), null);
    assert.deepEqual(await types(), kept);
    const inspected = await inspect(pin);
    assert.equal(inspected.already_applied, true);
    assert.deepEqual(inspected.precondition_failures, []);
    assert.equal(inspected.live_definition_sha256, PIN.intended_replacement_sha256);
    const replay = await executeReleaseProductionApply(KEY, manifest(pin), { root: ROOT, pin, connect, consumedPath: consumedPath() });
    assert.equal(replay.ok, false);
    assert.equal(replay.code, CODES.UNRELATED_MUTATION);
  } finally {
    await api?.end().catch(() => {});
    await fx.close();
  }
});
