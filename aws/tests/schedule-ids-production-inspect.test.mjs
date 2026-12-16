/**
 * Read-only production lookup of the schedule inputs
 * (scripts/deployment-guard/schedule-ids-production-inspect.mjs,
 * lib/schedule-ids-production-inspect.mjs, ops/production-schedule-ids-inspect.md).
 * Owner 2026-12-16: "Then start turning on the robot in production", then "Yes" to looking up the
 * production company ids.
 *
 *   - the configuration is inspect-only and bound to the same production RDS and
 *     checksops_admin secret as the Mortgage Desk access inspect; the tool is inventoried SAFE
 *     and is not a one-shot apply entry;
 *   - the CLI accepts exactly --inspect and refuses every other argument and any
 *     deployment-guard environment variable before reading a secret or connecting;
 *   - every statement is a fixed constant (BEGIN READ ONLY, SELECT, ROLLBACK); the name keys and the
 *     mailbox are bind parameters fixed in the tool, and the mailbox is SQL 137's;
 *   - on PostgreSQL 16, as a non-superuser checksops_admin: nothing changes, the two companies and
 *     the platform owner are found, and no email or other organization appears in the output.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { main } from '../../scripts/deployment-guard/schedule-ids-production-inspect.mjs';
import {
  INSPECT_STATEMENTS,
  MAX_MATCHES,
  PLATFORM_OWNER_EMAIL,
  Q,
  TARGETS,
  buildReport,
  loadInspectConfig,
} from '../../scripts/deployment-guard/lib/schedule-ids-production-inspect.mjs';
import { ONE_SHOT_TOOLS } from '../../scripts/deployment-guard/lib/production-sql-one-shot.mjs';
import { pgSkipReason, startPg } from './helpers/stakeholder-policies-pg.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '../..');
const TOOL = 'scripts/deployment-guard/schedule-ids-production-inspect.mjs';
const LIB = 'scripts/deployment-guard/lib/schedule-ids-production-inspect.mjs';
const READ_ONLY_STATEMENT_RE = /^\s*(BEGIN READ ONLY|SELECT|ROLLBACK)\b/;
const MUTATING_RE = /\b(INSERT|UPDATE|DELETE|MERGE|TRUNCATE|CREATE|ALTER|DROP|GRANT|REVOKE|COPY|CALL|DO|LOCK|VACUUM|ANALYZE|REFRESH|COMMENT|SECURITY LABEL|REASSIGN|nextval|setval|pg_terminate|pg_cancel|lo_)\b/i;
/** The only column names a statement may return. */
const RETURNED = new Set(['current_user', 'session_user', 'transaction_read_only', 'server_version_num', 'table_name', 'column_name',
  'set_config', 'tenant_id', 'name_matches', 'legal_name_matches', 'is_test_account', 'members', 'created_minute', 'application_user_id',
  'identity_status']);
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

test('the configuration is inspect-only and bound to the same production RDS and admin secret as the Mortgage Desk inspect', () => {
  const config = loadInspectConfig(ROOT);
  const desk = JSON.parse(fs.readFileSync(path.join(ROOT, 'ops/deployment-guard/mortgage-desk-access-production-inspect.json'), 'utf8'));
  assert.equal(config.id, 'schedule-ids-production-inspect');
  assert.equal(config.read_only, true);
  assert.equal(config.apply, false);
  assert.equal(config.target_environment, 'production');
  assert.equal(config.tool, TOOL);
  assert.equal(config.execute, undefined);
  assert.equal(config.authorization_phrase, undefined);
  for (const key of ['admin_login', 'rds_identifier', 'rds_host', 'admin_secret_arn']) assert.equal(config[key], desk[key], key);
  assert.ok(fs.existsSync(path.join(ROOT, config.runbook)));
  // The ids are run inputs and are committed nowhere: no uuid in the record but the secret's own name.
  assert.doesNotMatch(JSON.stringify(config.production_inspect), UUID_RE);
});

test('the tool is inventoried as SAFE, is not a one-shot apply entry and has no write capability', () => {
  const inventory = JSON.parse(fs.readFileSync(path.join(ROOT, 'ops/deployment-guard/bypass-inventory.json'), 'utf8'));
  const entry = inventory.scripts.find((s) => s.path === TOOL);
  assert.ok(entry, 'inventoried');
  assert.equal(entry.classification, 'SAFE');
  assert.match(entry.note, /BEGIN READ ONLY/);
  assert.ok(!JSON.stringify(ONE_SHOT_TOOLS).includes('schedule-ids-production-inspect'));
  const source = fs.readFileSync(path.join(ROOT, TOOL), 'utf8') + fs.readFileSync(path.join(ROOT, LIB), 'utf8');
  assert.doesNotMatch(source, /CHECKSOPS_DEPLOYMENT_GUARD_APPLY|issueReceipt|acquireLease|UpdateFunctionCode|PutObject|SendCommand/);
});

test('the targets are the two companies the owner named and the mailbox is the SQL 137 platform owner', () => {
  assert.deepEqual(TARGETS, { 'freedom-adjustment': 'freedomadjustment', 'property-pros-consulting': 'propertyprosconsulting' });
  const sql137 = fs.readFileSync(path.join(ROOT, 'aws/workflows/sql/137_platform_owner_identity.sql'), 'utf8');
  const fn = sql137.slice(sql137.indexOf('CREATE OR REPLACE FUNCTION public.is_platform_owner()'));
  assert.match(fn, new RegExp(`ia\\.status IN \\('active', 'isolated_test'\\)\\s+AND lower\\(ia\\.email\\) = '${PLATFORM_OWNER_EMAIL.replace('.', '\\.')}'`));
  assert.match(Q.owner, /ia\.status IN \('active', 'isolated_test'\) AND pg_catalog\.lower\(ia\.email\) = \$1/);
  for (const sql of INSPECT_STATEMENTS) {
    assert.doesNotMatch(sql, /freedom|propertypros|checksopsadmin/i, 'name keys and the mailbox are bind parameters');
  }
});

test('every statement is a fixed read-only constant and returns only the allowed columns', () => {
  assert.equal(INSPECT_STATEMENTS[0], 'BEGIN READ ONLY');
  assert.equal(INSPECT_STATEMENTS.at(-1), 'ROLLBACK');
  for (const sql of INSPECT_STATEMENTS) {
    assert.match(sql, READ_ONLY_STATEMENT_RE, sql);
    if (/^\s*(BEGIN READ ONLY|ROLLBACK)\s*$/.test(sql)) continue;
    assert.doesNotMatch(sql.replace(/'[^']*'/g, "''"), MUTATING_RE, sql);
    assert.doesNotMatch(sql, UUID_RE);
    for (const alias of [...sql.matchAll(/\bAS\s+([a-z0-9_]+)\b(?!\s*\()/g)].map((m) => m[1])) {
      assert.ok(RETURNED.has(alias), `${alias} in ${sql}`);
    }
    // Names and the email are read inside predicates only, never selected.
    const predicatesRemoved = sql
      .replaceAll("pg_catalog.regexp_replace(pg_catalog.lower(COALESCE(t.name, '')), '[^a-z0-9]', '', 'g') LIKE $1 || '%'", '')
      .replaceAll("pg_catalog.regexp_replace(pg_catalog.lower(COALESCE(t.legal_business_name, '')), '[^a-z0-9]', '', 'g') LIKE $1 || '%'", '')
      .replaceAll('pg_catalog.lower(ia.email) = $1', '');
    assert.doesNotMatch(predicatesRemoved, /\b(t\.name|legal_business_name|ia\.email|email)\b/, sql);
  }
});

test('the report keeps only uuid-shaped ids, caps the matches and marks a single match', () => {
  const id = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
  const report = buildReport({
    session: [{ transaction_read_only: 'on', current_user: 'checksops_admin', session_user: 'checksops_admin', server_version_num: 180001 }],
    skipped: {},
    tenants: {
      'freedom-adjustment': [{ tenant_id: id(1), name_matches: true, legal_name_matches: false, is_test_account: false, members: 3,
        created_minute: '2026-01-02T03:04Z' }],
      'property-pros-consulting': Array.from({ length: MAX_MATCHES + 1 }, (_, n) => ({ tenant_id: n === 0 ? 'Jane Doe' : id(10 + n) })),
    },
    owner: [{ application_user_id: id(9), identity_status: 'active' }],
  });
  assert.equal(report.transaction_read_only, true);
  assert.deepEqual(report.targets['freedom-adjustment'], { read: true, matches: 1, single_match: true, rows: [{
    tenant_id: id(1), name_matches: true, legal_name_matches: false, is_test_account: false, members: 3, created_minute: '2026-01-02T03:04Z',
  }] });
  const pp = report.targets['property-pros-consulting'];
  assert.equal(pp.matches, `more_than_${MAX_MATCHES}`);
  assert.equal(pp.single_match, false);
  assert.equal(pp.rows.length, MAX_MATCHES);
  assert.equal(pp.rows[0].tenant_id, null, 'a value that is not a uuid is never printed');
  assert.deepEqual(report.platform_owner, { read: true, identities_matched: 1, single_match: true, application_user_id: id(9), identity_status: 'active' });
  const two = buildReport({ session: [{}], owner: [{ application_user_id: id(1) }, { application_user_id: id(2) }], skipped: { tenants: 'columns_missing:tenants.name' } });
  assert.equal(two.platform_owner.application_user_id, null, 'no id unless exactly one identity matches');
  assert.deepEqual(two.targets['freedom-adjustment'], { read: false, reason: 'columns_missing:tenants.name' });
});

// --- CLI refusals ------------------------------------------------------------------------

test('the CLI accepts exactly --inspect and refuses everything else before a secret or connection', async () => {
  for (const argv of [[], ['--apply'], ['--inspect', '--apply'], ['--inspect', '--input', 'x.json'], ['--inspect', '--password', 'x'],
    ['--inspect', '--sql', 'SELECT 1'], ['--inspect', '--target', 'freedom-adjustment'], ['--inspect=1'], ['inspect'], ['--inspect', '--inspect']]) {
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
    assert.doesNotMatch(text, /x\.json|SELECT 1/);
  }
});

test('the CLI refuses any deployment-guard environment variable or a configuration that is not read-only production', async () => {
  for (const env of [{ CHECKSOPS_SKIP_DEPLOYMENT_GUARD: '1' }, { CHECKSOPS_DEPLOYMENT_GUARD_APPLY: '1' }]) {
    let touched = false;
    const deps = { root: ROOT, connect: async () => { touched = true; }, resolveUrl: async () => { touched = true; } };
    const { code, text } = await quiet(() => main(['--inspect'], env, deps));
    assert.equal(code, 1);
    assert.equal(touched, false);
    assert.match(text, /refuses to run with deployment-guard environment variables/);
  }
  const base = loadInspectConfig(ROOT);
  for (const config of [{ ...base, read_only: false }, { ...base, apply: true }, { ...base, target_environment: 'staging' }]) {
    let touched = false;
    const { code } = await quiet(() => main(['--inspect'], {}, { root: ROOT, config, connect: async () => { touched = true; throw new Error('no'); } }));
    assert.equal(code, 1);
    assert.equal(touched, false);
  }
});

test('a connection failure prints only the JSON error with its code', async () => {
  const host = 'ids-unreachable.invalid';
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
  assert.ok(!sent.includes(Q.tenants) && !sent.includes(Q.owner));
  assert.equal(sent.at(-1), 'ROLLBACK');
});

// --- PostgreSQL 16 -----------------------------------------------------------------------

const ID = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const FA = ID(1);
const PP = ID(2);
const OTHER = ID(3);
const OWNER = ID(9);
const SETUP = `
CREATE ROLE checksops_admin LOGIN NOSUPERUSER;
CREATE TABLE public.tenants (id uuid PRIMARY KEY, name text, legal_business_name text, is_test_account boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE public.tenant_users (tenant_id uuid, user_id uuid, role text);
CREATE TABLE public.identity_accounts (application_user_id uuid, email text, status text, cognito_sub text);
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO checksops_admin;
`;
const ROWS = `
INSERT INTO public.tenants VALUES
  ('${FA}', 'Freedom Adjustment', 'Freedom Adjustment LLC', false, '2026-03-01T10:00:00Z'),
  ('${PP}', 'Property Pros', 'Property Pros Consulting, Inc.', false, '2026-11-01T10:00:00Z'),
  ('${OTHER}', 'Condition One Consulting', NULL, false, '2026-02-01T10:00:00Z');
INSERT INTO public.tenant_users VALUES ('${FA}', '${ID(20)}', 'owner'), ('${FA}', '${ID(21)}', 'member'), ('${PP}', '${ID(22)}', 'owner');
INSERT INTO public.identity_accounts VALUES
  ('${OWNER}', 'ChecksOpsAdmin@gmail.com', 'active', 'sub-owner'),
  ('${ID(30)}', 'checksopsadmin@gmail.com', 'disabled', 'sub-old'),
  ('${ID(31)}', 'someone@example.test', 'active', 'sub-x');
`;
const SNAPSHOT = `SELECT pg_catalog.md5(pg_catalog.string_agg(x, ',' ORDER BY x)) AS h FROM (
  SELECT t::text AS x FROM public.tenants t UNION ALL SELECT t::text FROM public.tenant_users t
  UNION ALL SELECT t::text FROM public.identity_accounts t) s`;

test('PostgreSQL 16: the inspect is read-only and prints the two companies and the platform owner only', {
  timeout: 180000, skip: pgSkipReason() || false,
}, async (t) => {
  let pg;
  try {
    pg = (await import('pg')).default;
  } catch {
    t.skip('pg module is not installed');
    return;
  }
  const server = startPg('pg-schedule-ids-', 60420);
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
        const result = await query(sql, params);
        for (const field of result.fields || []) assert.ok(RETURNED.has(field.name), `${field.name} returned by ${sql}`);
        return result;
      };
      return c;
    };
    const before = (await su.query(SNAPSHOT)).rows[0];
    const { code, text } = await quiet(() => main(['--inspect'], {}, { root: ROOT, connect }));
    assert.equal(code, 0, text);
    assert.deepEqual((await su.query(SNAPSHOT)).rows[0], before, 'nothing changed');
    for (const sql of statements) assert.ok(INSPECT_STATEMENTS.includes(sql), sql);
    assert.equal(statements[0], 'BEGIN READ ONLY');
    assert.equal(statements.at(-1), 'ROLLBACK');
    for (const leak of ['checksopsadmin', 'ChecksOpsAdmin', 'someone@', 'Freedom Adjustment LLC', 'Condition One', OTHER, ID(30), ID(31), 'sub-']) {
      assert.ok(!text.includes(leak), `leaked ${leak}`);
    }
    const report = JSON.parse(text).details;
    assert.equal(report.transaction_read_only, true);
    assert.equal(report.current_user, 'checksops_admin');
    assert.deepEqual(report.targets['freedom-adjustment'], { read: true, matches: 1, single_match: true, rows: [{
      tenant_id: FA, name_matches: true, legal_name_matches: true, is_test_account: false, members: 2, created_minute: '2026-03-01T10:00Z',
    }] });
    // Property Pros is matched on the legal business name (its display name is shorter than the key).
    assert.deepEqual(report.targets['property-pros-consulting'], { read: true, matches: 1, single_match: true, rows: [{
      tenant_id: PP, name_matches: false, legal_name_matches: true, is_test_account: false, members: 1, created_minute: '2026-11-01T10:00Z',
    }] });
    assert.deepEqual(report.platform_owner, { read: true, identities_matched: 1, single_match: true, application_user_id: OWNER, identity_status: 'active' });
  } finally {
    await su.end();
    server.stop();
  }
});
