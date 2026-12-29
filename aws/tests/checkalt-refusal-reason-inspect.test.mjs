/**
 * Read-only production inspect of why Check Alt refused a deposit
 * (scripts/deployment-guard/checkalt-refusal-reason-inspect.mjs, lib/checkalt-refusal-reason-inspect.mjs,
 * ops/production-checkalt-refusal-reason-inspect.md):
 *
 *   - the configuration is inspect-only, bound to the Mortgage Desk inspect's RDS and secret; the tool is inventoried
 *     SAFE and is not a one-shot apply entry; it accepts exactly --inspect and refuses everything else before a secret;
 *   - every statement is a fixed read-only constant and none returns an id, amount, reference or idempotency key;
 *   - redactReason removes e-mail addresses, links, uuids, tokens and digit runs and keeps the words;
 *   - the default reason and the refused rule are the submit path's and SQL 201's own;
 *   - on PostgreSQL 16, as a non-superuser checksops_admin: only the refused row is printed, with its tenant's other
 *     deposits and no other tenant's; nothing changes; a write inside the transaction is refused (25006).
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { main } from '../../scripts/deployment-guard/checkalt-refusal-reason-inspect.mjs';
import {
  DEFAULT_REASON,
  INSPECT_STATEMENTS,
  Q,
  buildReport,
  historyRow,
  loadInspectConfig,
  redactReason,
  refusedRow,
} from '../../scripts/deployment-guard/lib/checkalt-refusal-reason-inspect.mjs';
import { ONE_SHOT_TOOLS } from '../../scripts/deployment-guard/lib/production-sql-one-shot.mjs';
import { providerRefusalReason } from '../functions/api/providers/production/checkalt-submit.mjs';
import { pgSkipReason, startPg } from './helpers/stakeholder-policies-pg.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '../..');
const TOOL = 'scripts/deployment-guard/checkalt-refusal-reason-inspect.mjs';
const LIB = 'scripts/deployment-guard/lib/checkalt-refusal-reason-inspect.mjs';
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

test('the configuration is inspect-only, bound to the Mortgage Desk inspect\'s RDS and admin secret, and has not been run', () => {
  const config = loadInspectConfig(ROOT);
  const desk = JSON.parse(fs.readFileSync(path.join(ROOT, 'ops/deployment-guard/mortgage-desk-access-production-inspect.json'), 'utf8'));
  assert.equal(config.id, 'checkalt-refusal-reason-inspect');
  assert.equal(config.read_only, true);
  assert.equal(config.apply, false);
  assert.equal(config.target_environment, 'production');
  assert.equal(config.tool, TOOL);
  assert.equal(config.execute, undefined);
  assert.equal(config.authorization_phrase, undefined);
  assert.equal(config.production_inspect, null, 'not run yet');
  for (const key of ['admin_login', 'rds_identifier', 'rds_host', 'admin_secret_arn']) assert.equal(config[key], desk[key], key);
  assert.ok(fs.existsSync(path.join(ROOT, config.runbook)));
});

test('the tool is inventoried as SAFE, is not a one-shot apply entry and has no write capability', () => {
  const inventory = JSON.parse(fs.readFileSync(path.join(ROOT, 'ops/deployment-guard/bypass-inventory.json'), 'utf8'));
  const entry = inventory.scripts.find((s) => s.path === TOOL);
  assert.ok(entry, 'inventoried');
  assert.equal(entry.classification, 'SAFE');
  assert.match(entry.note, /BEGIN READ ONLY/);
  assert.ok(!JSON.stringify(ONE_SHOT_TOOLS).includes('checkalt-refusal-reason-inspect'));
  const source = fs.readFileSync(path.join(ROOT, TOOL), 'utf8') + fs.readFileSync(path.join(ROOT, LIB), 'utf8');
  assert.doesNotMatch(source, /CHECKSOPS_DEPLOYMENT_GUARD_APPLY|issueReceipt|acquireLease|UpdateFunctionCode|PutObject|SendCommand|GetSecretValue/);
});

test('every statement is a fixed read-only constant', () => {
  assert.equal(INSPECT_STATEMENTS[0], 'BEGIN READ ONLY');
  assert.equal(INSPECT_STATEMENTS.at(-1), 'ROLLBACK');
  for (const sql of INSPECT_STATEMENTS) {
    assert.match(sql, READ_ONLY_STATEMENT_RE, sql);
    assert.doesNotMatch(sql.replace(/'[^']*'/g, "''"), MUTATING_RE, sql);
  }
  // Neither data statement returns an id, amount, reference or idempotency key.
  for (const sql of [Q.refused, Q.history]) {
    assert.doesNotMatch(sql, /\bAS (id|tenant_id|check_intake_item_id|checkalt_reference|amount|amount_cents|idempotency_key|last_error|last_status_payload)\b/);
    assert.doesNotMatch(sql, /\b(amount|amount_cents|idempotency_key|submitted_by|deposit_account_number|first_name|last_name|email)\b/);
  }
  assert.doesNotMatch(Q.history, /AS reason\b/);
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
  assert.ok(!sent.includes(Q.refused) && !sent.includes(Q.history));
  assert.equal(sent.at(-1), 'ROLLBACK');
});

// --- report ------------------------------------------------------------------------------

test('redactReason keeps the words and removes what identifies an account, person or secret by shape', () => {
  for (const [text, want] of [
    ['User account is not registered', 'User account is not registered'],
    ['Error 412: endorsement missing', 'Error 412: endorsement missing'],
    ['Account 9026696051 not found', 'Account [number] not found'],
    ['Account 9026-696-051 not found', 'Account [number] not found'],
    ['account:****6051 routing 021000021', 'account:****[number] routing [number]'],
    ['Contact jane.doe@example.com', 'Contact [email]'],
    ['See https://x.example/a?token=abc now', 'See [link] now'],
    ['FI key 6D1A76C4-637B-4DAE-87DA-000000000000 invalid', 'FI key [id] invalid'],
    ['Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6.eyJzdWIiOiJ4In0.c2ln expired', 'Bearer [token] expired'],
    ['line one\nline\ttwo\u0000', 'line one line two'],
    [null, ''],
  ]) assert.equal(redactReason(text), want, String(text));
  assert.equal(redactReason('no '.repeat(400)).length <= 300, true);
});

test('the default reason and the refused rule are the submit path\'s and SQL 201\'s', () => {
  const submit = fs.readFileSync(path.join(ROOT, 'aws/functions/api/providers/production/checkalt-submit.mjs'), 'utf8');
  assert.ok(submit.includes('lastError: resp.ok ? null : providerRefusalReason(json, ['));
  assert.equal(providerRefusalReason({ httpCode: 400 }), DEFAULT_REASON);
  const sql201 = fs.readFileSync(path.join(ROOT, 'aws/workflows/sql/201_checkalt_reset_error_attempt.sql'), 'utf8');
  for (const part of ['d.checkalt_reference IS NULL', "d.status = 'error'", "d.failure_class = 'provider_error'", 'd.last_error IS NOT NULL']) {
    assert.ok(sql201.includes(part), part);
    assert.ok(Q.refused.includes(part), part);
  }
});

test('the report prints only values that pass their pattern and marks statements that were not read', () => {
  const raw = {
    tenant_ref: '4f172140', bus_unit_name: 'Condition One Commercial', registered_minute: '2026-12-04T19:32Z', registration_updated_minute: '',
    created_minute: '2026-12-29T19:53Z', attempted_minute: '2026-12-29T19:53Z', reason: 'provider_error', response_keys: ['message', 'a b'], response_status: '',
  };
  assert.deepEqual(refusedRow(raw), {
    ...raw, registration_updated_minute: '(none)', reason_is_default: true, response_keys: ['message', 'other'], response_status: '(none)',
  });
  const bad = refusedRow({ ...raw, tenant_ref: '4f172140-f57a-4744', bus_unit_name: 'Acct 9026696051', reason: 'no', response_keys: '[redacted]', response_status: '9026696051' });
  assert.deepEqual([bad.tenant_ref, bad.bus_unit_name, bad.reason_is_default, bad.response_keys, bad.response_status], ['other', 'other', false, null, 'other']);
  assert.deepEqual(historyRow({ tenant_ref: '4f172140', status: 'Weird Status', has_reference: 'true', created_minute: 'x', submitted_minute: '', cleared_minute: null }),
    { tenant_ref: '4f172140', status: 'other', has_reference: false, created_minute: 'other', submitted_minute: '(none)', cleared_minute: '(none)' });
  const report = buildReport({ skipped: { history: 'columns_missing:checkalt_deposits.cleared_at' }, refused: [] });
  assert.deepEqual(report.refused, { read: true, rows: [] });
  assert.deepEqual(report.history, { read: false, reason: 'columns_missing:checkalt_deposits.cleared_at' });
});

// --- PostgreSQL 16 -----------------------------------------------------------------------

const A = 'aaaaaaaa-0000-4000-8000-000000000001';
const B = 'bbbbbbbb-0000-4000-8000-000000000002';
const ID = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const SETUP = `
CREATE ROLE checksops_admin LOGIN NOSUPERUSER;
CREATE TABLE public.checkalt_tenant_accounts (id uuid PRIMARY KEY, tenant_id uuid NOT NULL UNIQUE, deposit_account_number text, email text,
  registered_at timestamptz, updated_at timestamptz, bus_unit_name text);
CREATE TABLE public.checkalt_deposits (id uuid PRIMARY KEY, check_intake_item_id uuid, tenant_id uuid, checkalt_reference text, status text NOT NULL,
  amount_cents bigint, idempotency_key text, provider_http_attempted_at timestamptz, failure_class text, last_error text, last_status_payload jsonb,
  submitted_at timestamptz, cleared_at timestamptz, created_at timestamptz NOT NULL);
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO checksops_admin;
INSERT INTO public.checkalt_tenant_accounts VALUES
  ('${ID(1)}', '${A}', '9026696051', 'jane@example.com', '2026-12-04T19:32:10Z', '2026-12-29T19:59:59Z', 'Condition One Commercial'),
  ('${ID(2)}', '${B}', '7906884797', 'joe@example.com', '2026-12-04T19:34:10Z', '2026-12-14T15:50:00Z', 'Other Company');
INSERT INTO public.checkalt_deposits (id, tenant_id, checkalt_reference, status, amount_cents, idempotency_key, provider_http_attempted_at,
  failure_class, last_error, last_status_payload, submitted_at, cleared_at, created_at) VALUES
  ('${ID(11)}', '${A}', NULL, 'error', 777123, 'SECRETKEY', '2026-12-29T19:53:27Z', 'provider_error', 'Account 9026696051 is not registered for jane@example.com',
    '{"phase": "provider_outcome", "response_keys": ["statusDescription", "status"], "status_code": 90}', NULL, NULL, '2026-12-29T14:53:12-05'),
  ('${ID(12)}', '${A}', 'REF-SECRET', 'cleared', 555123, 'K2', '2026-12-15T10:00:00Z', NULL, NULL, '{}', '2026-12-15T10:00:05Z', '2026-12-17T10:00:00Z', '2026-12-15T10:00:00Z'),
  ('${ID(13)}', '${A}', NULL, 'submitting', 1, 'K3', '2026-12-16T10:00:00Z', 'provider_timeout', 'provider_egress_or_timeout', '{}', NULL, NULL, '2026-12-16T10:00:00Z'),
  ('${ID(14)}', '${A}', NULL, 'queued', 1, 'K4', NULL, NULL, NULL, NULL, NULL, NULL, '2026-12-14T10:00:00Z'),
  ('${ID(15)}', '${B}', 'REF-B', 'submitted', 1, 'K5', '2026-12-18T10:00:00Z', NULL, NULL, '{}', '2026-12-18T10:00:00Z', NULL, '2026-12-18T10:00:00Z');
`;
const SNAPSHOT = `SELECT
  (SELECT pg_catalog.md5(pg_catalog.string_agg(t::text, ',' ORDER BY t::text)) FROM public.checkalt_deposits t) AS deposits,
  (SELECT pg_catalog.md5(pg_catalog.string_agg(t::text, ',' ORDER BY t::text)) FROM public.checkalt_tenant_accounts t) AS accounts`;

test('PostgreSQL 16: prints the refused deposit\'s redacted reason and only that tenant\'s other deposits, and changes nothing', {
  timeout: 180000, skip: pgSkipReason() || false,
}, async () => {
  const { default: pg } = await import('pg');
  const server = startPg('pg-checkalt-refusal-reason-', 64560);
  const open = async (user) => {
    const c = new pg.Client({ host: server.host, port: server.port, user, database: 'postgres' });
    await c.connect();
    return c;
  };
  let su;
  try {
    su = await open('ubuntu');
    await su.query(SETUP);
    const statements = [];
    const connect = async () => {
      const c = await open('checksops_admin');
      const query = c.query.bind(c);
      c.query = async (sql, params) => { statements.push(sql); return query(sql, params); };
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
      for (const leak of ['9026696051', 'jane@', 'SECRETKEY', 'REF-SECRET', 'REF-B', '777123', '555123', 'Other Company', 'bbbbbbbb']) assert.ok(!text.includes(leak), `leaked ${leak}`);
      assert.doesNotMatch(text, UUID_RE);
      return JSON.parse(text).details;
    };
    const report = await run();
    assert.equal(statements.length, INSPECT_STATEMENTS.length, 'every statement ran once');
    assert.equal(report.transaction_read_only, true);
    assert.deepEqual(report.row_security, { checkalt_deposits: false, checkalt_tenant_accounts: false });
    assert.deepEqual(report.refused.rows, [{
      tenant_ref: 'aaaaaaaa', bus_unit_name: 'Condition One Commercial', registered_minute: '2026-12-04T19:32Z', registration_updated_minute: '2026-12-29T19:59Z',
      created_minute: '2026-12-29T19:53Z', attempted_minute: '2026-12-29T19:53Z', reason: 'Account [number] is not registered for [email]',
      reason_is_default: false, response_keys: ['statusDescription', 'status'], response_status: '90',
    }]);
    assert.deepEqual(report.history.rows.map((r) => [r.tenant_ref, r.status, r.has_reference, r.created_minute, r.cleared_minute]), [
      ['aaaaaaaa', 'submitting', false, '2026-12-16T10:00Z', '(none)'],
      ['aaaaaaaa', 'cleared', true, '2026-12-15T10:00Z', '2026-12-17T10:00Z'],
      ['aaaaaaaa', 'queued', false, '2026-12-14T10:00Z', '(none)'],
    ]);
    // A write inside the inspect's transaction is refused by PostgreSQL itself, although the login may write.
    const admin = await open('checksops_admin');
    try {
      await admin.query(Q.begin);
      await assert.rejects(admin.query("UPDATE public.checkalt_deposits SET last_error = 'x'"), (e) => e.code === '25006');
      await admin.query(Q.rollback);
    } finally {
      await admin.end();
    }
    // A missing column skips only the statement that reads it.
    await su.query('ALTER TABLE public.checkalt_deposits DROP COLUMN cleared_at');
    const partial = await run();
    assert.deepEqual(partial.history, { read: false, reason: 'columns_missing:checkalt_deposits.cleared_at' });
    assert.equal(partial.refused.rows.length, 1);
  } finally {
    await su?.end().catch(() => {});
    server.stop();
  }
});
