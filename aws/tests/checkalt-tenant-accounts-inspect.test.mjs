/**
 * Read-only production inspect of each tenant's Check Alt registration
 * (scripts/deployment-guard/checkalt-tenant-accounts-inspect.mjs,
 * lib/checkalt-tenant-accounts-inspect.mjs, ops/production-checkalt-tenant-accounts-inspect.md):
 *
 *   - the configuration is inspect-only, bound to the same production RDS and checksops_admin
 *     secret as the Mortgage Desk access inspect, and records the 2026-12-18 run; the tool is
 *     inventoried SAFE and is not a one-shot apply entry;
 *   - the CLI accepts exactly --inspect and refuses every other argument and any
 *     deployment-guard environment variable before reading a secret or connecting;
 *   - every statement is a fixed read-only constant;
 *   - the report prints only values that pass a fixed pattern: never a whole tenant id, an
 *     account number, a person's name, an email address or an FI key;
 *   - on PostgreSQL 16, as a non-superuser checksops_admin: the rows are as expected, nothing
 *     changes, the output leaks nothing, and a missing column skips only the statement that
 *     reads it.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { main } from '../../scripts/deployment-guard/checkalt-tenant-accounts-inspect.mjs';
import {
  INSPECT_STATEMENTS,
  PROPERTY_PROS_KEY,
  Q,
  accountRow,
  buildReport,
  loadInspectConfig,
} from '../../scripts/deployment-guard/lib/checkalt-tenant-accounts-inspect.mjs';
import { ONE_SHOT_TOOLS } from '../../scripts/deployment-guard/lib/production-sql-one-shot.mjs';
import { pgSkipReason, startPg } from './helpers/stakeholder-policies-pg.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '../..');
const TOOL = 'scripts/deployment-guard/checkalt-tenant-accounts-inspect.mjs';
const LIB = 'scripts/deployment-guard/lib/checkalt-tenant-accounts-inspect.mjs';
const READ_ONLY_STATEMENT_RE = /^\s*(BEGIN READ ONLY|SELECT|ROLLBACK)\b/;
const MUTATING_RE = /\b(INSERT|UPDATE|DELETE|MERGE|TRUNCATE|CREATE|ALTER|DROP|GRANT|REVOKE|COPY|CALL|DO|LOCK|VACUUM|ANALYZE|REFRESH|COMMENT|SECURITY LABEL|REASSIGN|nextval|setval|pg_terminate|pg_cancel|lo_)\b/i;
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const quiet = async (fn) => {
  const out = process.stdout.write;
  const err = process.stderr.write;
  const chunks = [];
  process.stdout.write = (c) => { chunks.push(String(c)); return true; };
  process.stderr.write = (c) => { chunks.push(String(c)); return true; };
  try {
    const code = await fn();
    return { code, text: chunks.join('') };
  } finally {
    process.stdout.write = out;
    process.stderr.write = err;
  }
};

// --- configuration, inventory, statements ------------------------------------------------

test('the configuration is inspect-only, bound to the Mortgage Desk inspect\'s RDS and admin secret, and records the 2026-12-18 run', () => {
  const config = loadInspectConfig(ROOT);
  const desk = JSON.parse(fs.readFileSync(path.join(ROOT, 'ops/deployment-guard/mortgage-desk-access-production-inspect.json'), 'utf8'));
  assert.equal(config.id, 'checkalt-tenant-accounts-inspect');
  assert.equal(config.read_only, true);
  assert.equal(config.apply, false);
  assert.equal(config.target_environment, 'production');
  assert.equal(config.tool, TOOL);
  assert.equal(config.execute, undefined);
  assert.equal(config.authorization_phrase, undefined);
  assert.equal(config.production_inspect.status, 'completed');
  assert.deepEqual(config.production_inspect.ssm_command_ids, ['9518950f-8f4b-4955-b411-c8c44a00029e']);
  assert.equal(config.production_inspect.source_commit, '1638d0fb47d7b0cbe2572f4f151c77fc7d788c28');
  assert.deepEqual(config.production_inspect.result.accounts.map((a) => [a.tenant_ref, a.registered_minute]),
    [['2eff5f1a', '2026-07-17T20:09Z'], ['435fecdf', '2026-12-04T19:34Z'], ['4f172140', '2026-12-04T19:32Z']]);
  // The only whole uuid recorded is the SSM command id: no tenant id.
  assert.doesNotMatch(JSON.stringify(config.production_inspect).replaceAll('9518950f-8f4b-4955-b411-c8c44a00029e', ''), UUID_RE);
  for (const key of ['admin_login', 'rds_identifier', 'rds_host', 'admin_secret_arn']) assert.equal(config[key], desk[key], key);
  assert.ok(fs.existsSync(path.join(ROOT, config.runbook)));
});

test('the tool is inventoried as SAFE, is not a one-shot apply entry and has no write capability', () => {
  const inventory = JSON.parse(fs.readFileSync(path.join(ROOT, 'ops/deployment-guard/bypass-inventory.json'), 'utf8'));
  const entry = inventory.scripts.find((s) => s.path === TOOL);
  assert.ok(entry, 'inventoried');
  assert.equal(entry.classification, 'SAFE');
  assert.match(entry.note, /BEGIN READ ONLY/);
  assert.ok(!JSON.stringify(ONE_SHOT_TOOLS).includes('checkalt-tenant-accounts-inspect'));
  const source = fs.readFileSync(path.join(ROOT, TOOL), 'utf8') + fs.readFileSync(path.join(ROOT, LIB), 'utf8');
  assert.doesNotMatch(source, /CHECKSOPS_DEPLOYMENT_GUARD_APPLY|issueReceipt|acquireLease|UpdateFunctionCode|PutObject|SendCommand|GetSecretValue/);
  assert.doesNotMatch(source, /checkalt-tenant-fi-key\.mjs['"]/, 'does not import the FI key reader');
});

test('every statement is a fixed read-only constant', () => {
  assert.equal(INSPECT_STATEMENTS[0], 'BEGIN READ ONLY');
  assert.equal(INSPECT_STATEMENTS.at(-1), 'ROLLBACK');
  for (const sql of INSPECT_STATEMENTS) {
    assert.match(sql, READ_ONLY_STATEMENT_RE, sql);
    assert.doesNotMatch(sql.replace(/'[^']*'/g, "''"), MUTATING_RE, sql);
  }
  // Whole values that must never be returned are read only inside expressions that reduce them.
  assert.doesNotMatch(Q.accounts, /AS (tenant_id|first_name|last_name|email|deposit_account_number|last_register_payload)\b/);
  assert.doesNotMatch(Q.accounts, /^\s*a\.(first_name|last_name|email|deposit_account_number)\s*,?$/m);
  // The FI key column is read only as set / not set.
  assert.deepEqual(Q.platform.match(/\bfi_key\b/g), ['fi_key']);
  assert.ok(Q.platform.includes("(pg_catalog.btrim(COALESCE(c.fi_key, '')) <> '') AS fi_key_set"));
  assert.equal(PROPERTY_PROS_KEY, 'propertyprosconsulting');
});

// --- CLI refusals ------------------------------------------------------------------------

test('the CLI accepts exactly --inspect and refuses everything else before a secret or connection', async () => {
  for (const argv of [[], ['--apply'], ['--inspect', '--apply'], ['--inspect', '--input', 'x.json'], ['--inspect', '--password', 'x'],
    ['--inspect', '--sql', 'SELECT 1'], ['--inspect', '--database-url', 'postgres://x'], ['--inspect=1'], ['inspect'],
    ['--inspect', '--tenant-id', '00000000-0000-4000-8000-000000000001'], ['--inspect', '--inspect']]) {
    let touched = false;
    const deps = {
      root: ROOT,
      connect: async () => { touched = true; throw new Error('must not connect'); },
      resolveUrl: async () => { touched = true; throw new Error('must not read the secret'); },
    };
    const { code, text } = await quiet(() => main(argv, {}, deps));
    assert.equal(code, 1, argv.join(' '));
    assert.equal(touched, false, argv.join(' '));
    assert.match(text, /accepts exactly one argument: --inspect/);
    assert.doesNotMatch(text, /x\.json|postgres:\/\/|SELECT 1|00000000-0000/);
  }
});

test('the CLI refuses any deployment-guard environment variable before a secret or connection', async () => {
  for (const env of [{ CHECKSOPS_SKIP_DEPLOYMENT_GUARD: '1' }, { CHECKSOPS_DEPLOYMENT_GUARD_APPLY: '1' }, { CHECKSOPS_DEPLOYMENT_GUARD_RECEIPT: '/tmp/r.json' }]) {
    let touched = false;
    const deps = { root: ROOT, connect: async () => { touched = true; }, resolveUrl: async () => { touched = true; } };
    const { code, text } = await quiet(() => main(['--inspect'], env, deps));
    assert.equal(code, 1);
    assert.equal(touched, false);
    assert.match(text, /refuses to run with deployment-guard environment variables/);
  }
});

test('the CLI refuses a configuration that is not read-only production', async () => {
  const base = loadInspectConfig(ROOT);
  for (const config of [{ ...base, read_only: false }, { ...base, apply: true }, { ...base, target_environment: 'staging' }]) {
    let touched = false;
    const { code } = await quiet(() => main(['--inspect'], {}, { root: ROOT, config, connect: async () => { touched = true; throw new Error('no'); } }));
    assert.equal(code, 1);
    assert.equal(touched, false);
  }
});

test('a connection failure prints only the JSON error with its code', async () => {
  const host = 'checkalt-unreachable.invalid';
  const password = 'Hunter2-not-a-real-password';
  const failing = async () => {
    const error = new Error(`getaddrinfo ENOTFOUND ${host} (postgres://checksops_admin:${password}@${host}:5432/postgres)`);
    error.code = 'ENOTFOUND';
    throw error;
  };
  const { code, text } = await quiet(() => main(['--inspect'], {}, { root: ROOT, connect: failing }));
  assert.equal(code, 1);
  const result = JSON.parse(text);
  assert.deepEqual(Object.keys(result.details).sort(), ['error_code', 'read_only', 'stage']);
  assert.equal(result.details.stage, 'connect');
  assert.equal(result.details.error_code, 'ENOTFOUND');
  for (const leak of [host, password, 'postgres://', '    at ']) assert.ok(!text.includes(leak), `leaked ${leak}`);
});

test('a transaction that is not read-only is refused before any data statement', async () => {
  const sent = [];
  const connect = async () => ({
    query: async (sql) => {
      sent.push(sql);
      if (sql === Q.session) return { rows: [{ transaction_read_only: 'off', current_user: 'x', session_user: 'x', server_version_num: 160000 }] };
      return { rows: [] };
    },
    end: async () => {},
  });
  const { code, text } = await quiet(() => main(['--inspect'], {}, { root: ROOT, connect }));
  assert.equal(code, 1);
  assert.match(text, /not read-only/);
  assert.ok(!sent.includes(Q.accounts) && !sent.includes(Q.platform));
  assert.equal(sent.at(-1), 'ROLLBACK');
});

// --- report ------------------------------------------------------------------------------

test('the report prints only values that pass their pattern and marks statements that were not read', () => {
  const good = {
    tenant_ref: '435fecdf', tenant_is_system: false, tenant_is_property_pros: true, tenant_found: true, tenant_account_rows: 1,
    sso_user_id: 'mcarletta', account_last4: '6051', account_digits: 10, bus_unit_id: '12345', bus_unit_name: 'Property Pros Consulting',
    email_domain: 'freedomadj.com', names_set: true, enabled: true, registered_minute: '2026-12-04T13:32Z', updated_minute: '2026-12-04T13:34Z',
    account_on_other_tenant: false, user_on_other_tenant: true,
  };
  assert.deepEqual(accountRow(good), good);
  const bad = accountRow({
    ...good,
    tenant_ref: '435fecdf-022a-46ae-b160-66c4699e7018', sso_user_id: 'jane@example.com', account_last4: '9026696051', account_digits: -1,
    bus_unit_id: 'BU 1', bus_unit_name: 'Acct 9026696051', email_domain: 'jane@example.com', registered_minute: '2026-13-01T00:00Z',
    updated_minute: '', enabled: 'yes', tenant_is_property_pros: 'true',
  });
  assert.deepEqual(bad, {
    ...good,
    tenant_ref: 'other', sso_user_id: 'other', account_last4: 'other', account_digits: null, bus_unit_id: 'other', bus_unit_name: 'other',
    email_domain: 'other', registered_minute: 'other', updated_minute: '(none)', enabled: null, tenant_is_property_pros: false,
  });
  assert.equal(accountRow({ ...good, sso_user_id: '435fecdf-022a-46ae' }).sso_user_id, 'other', 'a uuid-like user id is not printed');
  assert.equal(accountRow({ ...good, sso_user_id: '' }).sso_user_id, '(none)');

  const report = buildReport({
    session: [{ transaction_read_only: 'on', current_user: 'checksops_admin', session_user: 'checksops_admin', server_version_num: 160004 }],
    rowSecurity: [{ table_name: 'checkalt_tenant_accounts', row_security_active: false }],
    skipped: { platform: 'columns_missing:checkalt_config.merchant' },
    accounts: [good],
  });
  assert.deepEqual(report.platform, { read: false, reason: 'columns_missing:checkalt_config.merchant' });
  assert.deepEqual(report.accounts, { read: true, rows: [good] });
  assert.deepEqual(report.row_security, { checkalt_tenant_accounts: false });
  assert.equal(report.server_major_version, 16);
  assert.match(report.fi_keys, /not read/);

  const platform = buildReport({
    platform: [{ business_unit: '7788', merchant: 'ChecksOps', depositor_account_last4: '1234', fi_key_set: true, default_enabled: false }],
  }).platform.rows[0];
  assert.deepEqual(platform, { business_unit: '7788', merchant: 'ChecksOps', depositor_account_last4: '1234', fi_key_set: true, default_enabled: false });
  assert.equal(buildReport({ platform: [{ business_unit: 'Freedom Adjustment' }] }).platform.rows[0].business_unit, 'Freedom Adjustment');
  assert.equal(buildReport({ platform: [{ business_unit: '6D1A76C4-637B-4DAE' }] }).platform.rows[0].business_unit, 'other');
});

// --- PostgreSQL 16 -----------------------------------------------------------------------

const ID = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const FREEDOM = ID(1);
const PROS = ID(2);
const OTHER = ID(3);
const GONE = ID(4);
const SETUP = `
CREATE ROLE checksops_admin LOGIN NOSUPERUSER;
CREATE TABLE public.tenants (id uuid PRIMARY KEY, name text, legal_business_name text, is_system_tenant boolean DEFAULT false);
CREATE TABLE public.checkalt_tenant_accounts (id uuid PRIMARY KEY, tenant_id uuid NOT NULL, sso_user_id text NOT NULL,
  deposit_account_number text NOT NULL, first_name text NOT NULL, last_name text NOT NULL, email text NOT NULL,
  enabled boolean NOT NULL DEFAULT true, registered_at timestamptz, last_register_payload jsonb,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(), bus_unit_id text, bus_unit_name text,
  CONSTRAINT checkalt_tenant_accounts_tenant_uq UNIQUE (tenant_id));
CREATE TABLE public.checkalt_config (id uuid PRIMARY KEY, singleton boolean NOT NULL DEFAULT true, base_url text, business_unit text,
  depositor_account_id text, default_enabled boolean NOT NULL DEFAULT false, merchant text, fi_key text, cached_jwt text);
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO checksops_admin;
`;
const FI_KEY = '6D1A76C4-637B-4DAE-87DA-000000000000';
const ROWS = `
INSERT INTO public.tenants VALUES
  ('${FREEDOM}', 'Freedom Adjustment', NULL, true),
  ('${PROS}', 'PropertyPros', 'Property Pros Consulting, LLC', false),
  ('${OTHER}', 'C1C', NULL, false);
INSERT INTO public.checkalt_tenant_accounts (id, tenant_id, sso_user_id, deposit_account_number, first_name, last_name, email, enabled,
  registered_at, updated_at, last_register_payload, bus_unit_id, bus_unit_name) VALUES
  ('${ID(11)}', '${FREEDOM}', 'mcarletta', '9026696051', 'Austin', 'Sukanick', 'austin@freedomadj.com', true,
    '2026-12-04T08:32:40-05', '2026-12-04T13:32:59Z', '{"accountNumber":"******6051"}', NULL, NULL),
  ('${ID(12)}', '${PROS}', 'MCarletta', '7906884797', 'Frank', 'Collige', 'frank@propertypros.example', true,
    '2026-12-04T13:34:10Z', '2026-12-10T10:00:00Z', NULL, '55501', 'Property Pros Consulting'),
  ('${ID(13)}', '${OTHER}', 'c1c-ops', '7906884797', 'Cee', 'One', 'Not An Email', false, NULL, '2026-12-11T00:00:00Z', NULL, ' ', 'C1C'),
  ('${ID(14)}', '${GONE}', 'jane@example.com', '12-34', ' ', 'Doe', 'x@y', true, NULL, '2026-12-12T00:00:00Z', NULL, NULL, NULL);
INSERT INTO public.checkalt_config (id, singleton, business_unit, depositor_account_id, default_enabled, merchant, fi_key, cached_jwt) VALUES
  ('${ID(21)}', true, '900123', 'ACCT-0000-4321', true, 'ChecksOps', '${FI_KEY}', 'jwt-SECRET');
`;
const SNAPSHOT = `SELECT
  (SELECT pg_catalog.md5(pg_catalog.string_agg(t::text, ',' ORDER BY t::text)) FROM public.tenants t) AS tenants,
  (SELECT pg_catalog.md5(pg_catalog.string_agg(t::text, ',' ORDER BY t::text)) FROM public.checkalt_tenant_accounts t) AS accounts,
  (SELECT pg_catalog.md5(pg_catalog.string_agg(t::text, ',' ORDER BY t::text)) FROM public.checkalt_config t) AS config,
  (SELECT count(*) FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public') AS relations`;

test('PostgreSQL 16: the inspect is read-only and prints each tenant\'s Check Alt registration without whole values', {
  timeout: 180000, skip: pgSkipReason() || false,
}, async (t) => {
  let pg;
  try {
    pg = (await import('pg')).default;
  } catch {
    t.skip('pg module is not installed');
    return;
  }
  const server = startPg('pg-checkalt-tenant-accounts-', 64500);
  const open = async (user) => {
    const c = new pg.Client({ host: server.host, port: server.port, user, database: 'postgres' });
    await c.connect();
    return c;
  };
  const su = await open('ubuntu');
  try {
    await su.query(SETUP);
    await su.query(ROWS);

    const statements = [];
    const connect = async () => {
      const c = await open('checksops_admin');
      const query = c.query.bind(c);
      c.query = async (sql, params) => {
        statements.push(typeof sql === 'string' ? sql : sql.text);
        return query(sql, params);
      };
      return c;
    };
    const run = async () => {
      statements.length = 0;
      const before = (await su.query(SNAPSHOT)).rows[0];
      const { code, text } = await quiet(() => main(['--inspect'], {}, { root: ROOT, connect }));
      assert.equal(code, 0, text);
      assert.deepEqual((await su.query(SNAPSHOT)).rows[0], before, 'nothing changed');
      for (const sql of statements) assert.ok(INSPECT_STATEMENTS.includes(sql), sql);
      assert.equal(statements[0], 'BEGIN READ ONLY');
      assert.equal(statements.at(-1), 'ROLLBACK');
      for (const leak of ['9026696051', '7906884797', 'Austin', 'Sukanick', 'Frank', 'Collige', 'austin@', 'frank@', 'jane@', 'Not An Email',
        FI_KEY, '6D1A76C4', 'jwt-SECRET', 'ACCT-0000', '******']) {
        assert.ok(!text.includes(leak), `leaked ${leak}`);
      }
      assert.doesNotMatch(text, UUID_RE);
      return JSON.parse(text).details;
    };

    const report = await run();
    assert.equal(statements.length, INSPECT_STATEMENTS.length, 'every statement ran once');
    assert.equal(report.transaction_read_only, true);
    assert.equal(report.current_user, 'checksops_admin');
    assert.equal(report.server_major_version, 16);
    assert.deepEqual(report.row_security, { checkalt_config: false, checkalt_tenant_accounts: false, tenants: false });

    const rows = report.accounts.rows;
    assert.deepEqual(rows.map((r) => r.tenant_ref), ['00000000', '00000000', '00000000', '00000000']);
    // The system tenant first, then by tenant id.
    assert.deepEqual(rows[0], {
      tenant_ref: '00000000', tenant_is_system: true, tenant_is_property_pros: false, tenant_found: true, tenant_account_rows: 1,
      sso_user_id: 'mcarletta', account_last4: '6051', account_digits: 10, bus_unit_id: '(none)', bus_unit_name: '(none)',
      email_domain: 'freedomadj.com', names_set: true, enabled: true, registered_minute: '2026-12-04T13:32Z', updated_minute: '2026-12-04T13:32Z',
      account_on_other_tenant: false, user_on_other_tenant: true,
    });
    // Property Pros by its legal business name; the same user id (any case) and account number are on other tenants.
    assert.deepEqual(rows[1], {
      tenant_ref: '00000000', tenant_is_system: false, tenant_is_property_pros: true, tenant_found: true, tenant_account_rows: 1,
      sso_user_id: 'MCarletta', account_last4: '4797', account_digits: 10, bus_unit_id: '55501', bus_unit_name: 'Property Pros Consulting',
      email_domain: 'propertypros.example', names_set: true, enabled: true, registered_minute: '2026-12-04T13:34Z', updated_minute: '2026-12-10T10:00Z',
      account_on_other_tenant: true, user_on_other_tenant: true,
    });
    assert.deepEqual([rows[2].tenant_is_property_pros, rows[2].account_on_other_tenant, rows[2].user_on_other_tenant, rows[2].bus_unit_id,
      rows[2].email_domain, rows[2].enabled, rows[2].registered_minute], [false, true, false, 'other', '(none)', false, '(none)']);
    // A row whose tenant is gone: printed, not found; an e-mail-shaped user id is not printed.
    assert.deepEqual([rows[3].tenant_found, rows[3].sso_user_id, rows[3].account_last4, rows[3].account_digits, rows[3].names_set,
      rows[3].email_domain], [false, 'other', '1234', 4, false, 'other']);

    assert.deepEqual(report.platform.rows, [{
      business_unit: '900123', merchant: 'ChecksOps', depositor_account_last4: '4321', fi_key_set: true, default_enabled: true,
    }]);

    // A write inside the inspect's transaction is refused by PostgreSQL itself, although the login may write.
    const admin = await open('checksops_admin');
    try {
      await admin.query(Q.begin);
      await assert.rejects(admin.query(`UPDATE public.checkalt_tenant_accounts SET bus_unit_id = '1'`), (e) => e.code === '25006');
      await admin.query(Q.rollback);
    } finally {
      await admin.end();
    }

    // A missing column skips the statement that reads it and nothing else.
    await su.query('ALTER TABLE public.checkalt_tenant_accounts DROP COLUMN bus_unit_name');
    const partial = await run();
    assert.deepEqual(partial.accounts, { read: false, reason: 'columns_missing:checkalt_tenant_accounts.bus_unit_name' });
    assert.equal(partial.platform.read, true);
    assert.ok(!statements.includes(Q.accounts));
  } finally {
    await su.end();
    server.stop();
  }
});
