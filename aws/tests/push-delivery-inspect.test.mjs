/**
 * Read-only production inspect of phone push delivery
 * (scripts/deployment-guard/push-delivery-inspect.mjs, lib/push-delivery-inspect.mjs,
 * ops/production-push-delivery-inspect.md):
 *
 *   - the configuration is inspect-only and bound to the same production RDS and
 *     checksops_admin secret as the Mortgage Desk access inspect; the tool is inventoried SAFE
 *     and is not a one-shot apply entry;
 *   - the CLI accepts exactly --inspect, refuses every other argument and any deployment-guard
 *     environment variable before reading a secret or connecting;
 *   - every statement is a fixed constant: BEGIN READ ONLY, a SELECT or ROLLBACK; no INSERT,
 *     UPDATE or DELETE; the token, title, body, data and audience columns are never selected;
 *   - with fake clients whose rows carry tokens, names and ids, none of them reaches the output;
 *   - the findings for each case;
 *   - on PostgreSQL 16, as a non-superuser checksops_admin: the statements run, nothing
 *     changes, a write inside the inspect's transaction is refused (25006), the audience matches
 *     aws_push_outbox_claim's and nothing leaks.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { main, parseArgs } from '../../scripts/deployment-guard/push-delivery-inspect.mjs';
import {
  INSPECT_STATEMENTS,
  INSPECT_TABLES,
  Q,
  findings,
  inspectPushDelivery,
  loadInspectConfig,
  recentEntry,
} from '../../scripts/deployment-guard/lib/push-delivery-inspect.mjs';
import { ONE_SHOT_TOOLS } from '../../scripts/deployment-guard/lib/production-sql-one-shot.mjs';
import { pgSkipReason, startPg } from './helpers/stakeholder-policies-pg.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '../..');
const TOOL = 'scripts/deployment-guard/push-delivery-inspect.mjs';
const LIB = 'scripts/deployment-guard/lib/push-delivery-inspect.mjs';
const READ_ONLY_STATEMENT_RE = /^\s*(BEGIN READ ONLY|SELECT|ROLLBACK)\b/;
const MUTATING_RE = /\b(INSERT|UPDATE|DELETE|MERGE|TRUNCATE|CREATE|ALTER|DROP|GRANT|REVOKE|COPY|CALL|DO|LOCK|VACUUM|ANALYZE|REFRESH|COMMENT|SECURITY LABEL|REASSIGN|nextval|setval|pg_terminate|pg_cancel|lo_|aws_push_outbox_claim|aws_push_outbox_finish|aws_push_remove_tokens|aws_push_register_device)\b/i;
const UUID_ANY = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const TENANT_ID = '11111111-2222-4333-8444-555555555555';
const OWNER_ID = '22222222-3333-4444-8555-666666666666';
const TOKEN = 'a3f1c0ffee5ecret70ken0123456789abcdef0123456789abcdef0123456789ab';
const SECRET_NAME = 'Jane Q Homeowner';
const LEAKS = [TOKEN, '5ecret70ken', SECRET_NAME, 'Jane', '$5,542.00', '5542', TENANT_ID, OWNER_ID, 'CK-SECRET-1', 'Endorsement signed by'];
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

// --- fake client -------------------------------------------------------------------------

const COLUMNS = {
  device_push_tokens: ['id', 'user_id', 'platform', 'token', 'created_at', 'last_seen_at'],
  push_outbox: ['id', 'kind', 'audience', 'tenant_id', 'user_id', 'exclude_user_id', 'title', 'body', 'data', 'source_table', 'source_id',
    'source_event', 'status', 'attempts', 'sent_count', 'failed_count', 'last_error', 'created_at', 'claimed_at', 'finished_at'],
  tenant_users: ['id', 'tenant_id', 'user_id', 'role'],
};

const recentRow = (over = {}) => ({
  kind: 'signature', status: 'no_devices', source_table: 'check_endorsements', source_event: 'signed',
  to_company: true, to_user: false, has_actor: true, attempts: 0, sent_count: 0, failed_count: 0, error: null,
  created_minute: new Date('2026-12-04T01:02:33Z'), age_minutes: 42, claimed_after_minutes: null, finished_after_minutes: 0,
  audience_users: 2, audience_phones: 0, audience_phones_with_actor: 1, actor_has_phone: true, actor_in_audience: true,
  // Columns a careless SELECT could return; the report must not print them.
  id: OWNER_ID, tenant_id: TENANT_ID, title: `Endorsement signed by ${SECRET_NAME}`, body: '$5,542.00', token: TOKEN, audience: TENANT_ID,
  ...over,
});

const baseState = () => ({
  triggers: [
    { trigger_name: 'aws_push_endorsement_signed', table_name: 'check_endorsements', enabled: 'O' },
    { trigger_name: 'aws_push_check_message', table_name: 'check_messages', enabled: 'O' },
  ],
  devices: [{ platform: 'ios', phones: 1, users: 1, registered_1h: 0, registered_24h: 1, registered_7d: 1, seen_1h: 0, seen_24h: 1, seen_7d: 1,
    newest_registration_minutes: 400, newest_seen_minutes: 380, token: TOKEN, user_id: OWNER_ID }],
  outboxSummary: [{ kind: 'signature', status: 'no_devices', rows: 1, sent: 0, failed: 0 }],
  errors: [],
  recent: [recentRow()],
});

function fakeClient(state, { readOnly = 'on', columns = COLUMNS } = {}) {
  const names = new Map(Object.entries(Q).map(([k, v]) => [v, k]));
  const statements = [];
  const rows = {
    session: [{ transaction_read_only: readOnly, current_user: 'checksops_admin', session_user: 'checksops_admin', server_version_num: 180001 }],
    columns: Object.entries(columns).flatMap(([t, cs]) => cs.map((c) => ({ table_name: t, column_name: c }))),
    ...state,
  };
  const client = {
    ended: false,
    query: async (sql, params) => {
      statements.push({ sql, params });
      const key = names.get(sql);
      if (!key) throw new Error(`unexpected statement: ${sql}`);
      return { rows: rows[key] || [] };
    },
    end: async () => { client.ended = true; },
  };
  return { client, statements, connect: async () => client };
}

const runFake = async (state, opts) => {
  const fake = fakeClient(state, opts);
  const result = await inspectPushDelivery({ connect: fake.connect });
  return { ...fake, result, text: JSON.stringify(result) };
};

// --- configuration, inventory, statements ------------------------------------------------

test('the configuration is inspect-only and bound to the same production RDS and admin secret as the Mortgage Desk inspect', () => {
  const config = loadInspectConfig(ROOT);
  const desk = JSON.parse(fs.readFileSync(path.join(ROOT, 'ops/deployment-guard/mortgage-desk-access-production-inspect.json'), 'utf8'));
  assert.equal(config.read_only, true);
  assert.equal(config.apply, false);
  assert.equal(config.target_environment, 'production');
  assert.equal(config.tool, TOOL);
  assert.equal(config.execute, undefined);
  assert.equal(config.authorization_phrase, undefined);
  assert.equal(config.production_inspect, null);
  for (const key of ['admin_login', 'rds_identifier', 'rds_host', 'admin_secret_arn']) assert.equal(config[key], desk[key], key);
  assert.ok(fs.existsSync(path.join(ROOT, config.runbook)));
});

test('the tool is inventoried as SAFE, is not a one-shot apply entry and has no write, APNs or Lambda capability', () => {
  const inventory = JSON.parse(fs.readFileSync(path.join(ROOT, 'ops/deployment-guard/bypass-inventory.json'), 'utf8'));
  const entry = inventory.scripts.find((s) => s.path === TOOL);
  assert.ok(entry, 'inventoried');
  assert.equal(entry.classification, 'SAFE');
  assert.match(entry.note, /BEGIN READ ONLY/);
  assert.ok(!JSON.stringify(ONE_SHOT_TOOLS).includes('push-delivery-inspect'));
  const source = fs.readFileSync(path.join(ROOT, TOOL), 'utf8') + fs.readFileSync(path.join(ROOT, LIB), 'utf8');
  assert.doesNotMatch(source, /CHECKSOPS_DEPLOYMENT_GUARD_APPLY|issueReceipt|acquireLease|UpdateFunctionCode|PutObject|SendCommand|client-s3|http2|api\.push\.apple|push-sender|functions\/api/);
});

test('every statement is a fixed read-only constant that never selects a token, a title, a body, data or a tenant', () => {
  assert.equal(INSPECT_STATEMENTS[0], 'BEGIN READ ONLY');
  assert.equal(INSPECT_STATEMENTS.at(-1), 'ROLLBACK');
  for (const sql of INSPECT_STATEMENTS) {
    assert.match(sql, READ_ONLY_STATEMENT_RE, sql);
    assert.doesNotMatch(sql.replace(/'[^']*'/g, "''"), MUTATING_RE, sql);
    assert.doesNotMatch(sql, /\b(d\.token|token|title|body|o\.data|audience|source_id)\b/, sql);
  }
  // Ids and tenants appear only inside the counting subqueries and the booleans, never as output columns.
  for (const col of ['o.id', 'o.tenant_id', 'o.user_id', 'o.exclude_user_id', 'd.user_id']) {
    for (const sql of INSPECT_STATEMENTS) assert.doesNotMatch(sql, new RegExp(`${col.replace('.', '\\.')}\\s+AS\\b`), `${col} is never an output column`);
  }
  // last_error leaves the database only through the label CASE.
  for (const [key, uses] of [['errors', 5], ['recent', 4]]) {
    assert.equal(Q[key].split('o.last_error').length - 1, uses, key);
    assert.ok(Q[key].includes("ELSE 'other' END AS error"), key);
  }
  assert.match(Q.recent, /LIMIT 25$/);
  assert.deepEqual([...INSPECT_TABLES].sort(), ['device_push_tokens', 'push_outbox', 'tenant_users']);
});

test('the audience is aws_push_outbox_claim\'s (SQL 176)', () => {
  const sql176 = fs.readFileSync(path.join(ROOT, 'aws/workflows/sql/176_push_notification_outbox.sql'), 'utf8');
  const claim = sql176.slice(sql176.indexOf('CREATE OR REPLACE FUNCTION public.aws_push_outbox_claim'));
  const norm = (s) => s.replace(/\s+/g, ' ').trim();
  assert.ok(norm(claim).includes(norm(`WHERE d.user_id IN (
             SELECT tu.user_id FROM public.tenant_users tu WHERE r.tenant_id IS NOT NULL AND tu.tenant_id = r.tenant_id
             UNION
             SELECT r.user_id WHERE r.user_id IS NOT NULL
           )
       AND d.user_id IS DISTINCT FROM r.exclude_user_id`)), 'SQL 176 audience unchanged');
  assert.ok(norm(Q.recent).includes(norm(`WHERE d.user_id IN (SELECT tu.user_id FROM public.tenant_users tu WHERE o.tenant_id IS NOT NULL AND tu.tenant_id = o.tenant_id
             UNION
             SELECT o.user_id WHERE o.user_id IS NOT NULL)
     AND d.user_id IS DISTINCT FROM o.exclude_user_id`)), 'inspect audience is the same with o for r');
});

// --- CLI refusals ------------------------------------------------------------------------

test('the CLI accepts exactly --inspect and refuses everything else before a secret or connection', async () => {
  assert.deepEqual(parseArgs(['--inspect']), {});
  for (const argv of [[], ['--apply'], ['--inspect', '--inspect'], ['--inspect', '--apply'], ['--inspect=1'], ['inspect'],
    ['--inspect', '--input', 'x.json'], ['--inspect', '--password', 'x'], ['--inspect', '--sql', 'SELECT 1'],
    ['--inspect', '--database-url', 'postgres://x'], ['--check-id', TENANT_ID, '--inspect']]) {
    let touched = false;
    const deps = {
      root: ROOT,
      connect: async () => { touched = true; throw new Error('must not connect'); },
      resolveUrl: async () => { touched = true; throw new Error('must not read the secret'); },
    };
    const { code, text } = await quiet(() => main(argv, {}, deps));
    assert.equal(code, 1, argv.join(' '));
    assert.equal(touched, false, argv.join(' '));
    assert.match(text, /accepts exactly: --inspect/, argv.join(' '));
    assert.doesNotMatch(text, /x\.json|postgres:\/\/|SELECT 1/);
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
    const { code } = await quiet(() => main(['--inspect'], {}, {
      root: ROOT, config, connect: async () => { touched = true; throw new Error('no'); }, resolveUrl: async () => { touched = true; } }));
    assert.equal(code, 1);
    assert.equal(touched, false);
  }
});

test('a connection failure prints only the JSON error with its code', async () => {
  const host = 'push-unreachable.invalid';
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

// --- read-only wrapping and output -------------------------------------------------------

test('the inspect runs inside BEGIN READ ONLY ... ROLLBACK, sends only the fixed statements without parameters, and ends the client', async () => {
  const { statements, result, client } = await runFake(baseState());
  assert.equal(result.ok, true);
  assert.equal(statements[0].sql, 'BEGIN READ ONLY');
  assert.equal(statements.at(-1).sql, 'ROLLBACK');
  assert.equal(statements.filter((s) => s.sql === 'ROLLBACK').length, 1);
  for (const { sql, params } of statements) {
    assert.ok(INSPECT_STATEMENTS.includes(sql), sql);
    if (sql !== Q.columns) assert.equal(params, undefined, sql);
  }
  assert.deepEqual(statements.find((s) => s.sql === Q.columns).params, [['device_push_tokens', 'push_outbox', 'tenant_users']]);
  assert.equal(client.ended, true);

  const refused = await runFake(baseState(), { readOnly: 'off' });
  assert.equal(refused.result.ok, false);
  assert.match(refused.result.message, /not read-only/);
  assert.ok(!refused.statements.some((s) => s.sql === Q.devices));
  assert.equal(refused.statements.at(-1).sql, 'ROLLBACK');

  const fake = fakeClient(baseState());
  const query = fake.client.query;
  fake.client.query = async (sql, params) => {
    if (sql === Q.recent) throw Object.assign(new Error(`permission denied for ${SECRET_NAME}`), { code: '42501' });
    return query(sql, params);
  };
  const failed = await inspectPushDelivery({ connect: fake.connect });
  assert.deepEqual(failed.details, { read_only: true, stage: 'recent', error_code: '42501' });
  assert.ok(!JSON.stringify(failed).includes(SECRET_NAME));
  assert.equal(fake.statements.at(-1).sql, 'ROLLBACK');
});

test('the output has no tokens, names, amounts, ids or tenants, and unknown labels print as other', async () => {
  const state = baseState();
  state.recent.push(recentRow({ kind: SECRET_NAME, status: 'failed', source_table: `x ${TOKEN}`, source_event: 'Signed by Jane',
    error: `apns_${SECRET_NAME}`, attempts: 3, failed_count: 1 }));
  state.errors = [{ error: 'apns_BadDeviceToken', rows: 2 }, { error: `apns_ ${TOKEN}`, rows: 1 }];
  state.triggers.push({ trigger_name: `aws_push_${TENANT_ID}`, table_name: 'check_messages', enabled: 'D' });
  state.devices.push({ platform: TOKEN, phones: 1, users: 1 });
  const { text, result } = await runFake(state);
  for (const leak of LEAKS) assert.ok(!text.includes(leak), `leaked ${leak}`);
  assert.doesNotMatch(text, UUID_ANY);
  const report = result.details;
  assert.equal(report.recent.rows[1].kind, 'other');
  assert.equal(report.recent.rows[1].source_table, 'other');
  assert.equal(report.recent.rows[1].error, 'other');
  assert.deepEqual(report.errors.rows, [{ error: 'apns_BadDeviceToken', rows: 2 }, { error: 'other', rows: 1 }]);
  assert.equal(report.devices.rows[1].platform, 'other');
  assert.equal(report.triggers.rows[2].trigger, 'other');
  assert.equal(report.triggers.rows[2].enabled, 'disabled');
  assert.equal(report.recent.rows[0].created_minute, '2026-12-04T01:02Z');
});

test('findings: each case', async () => {
  // The owner made the change and is the only member with a phone: the row ends no_devices.
  let report = (await runFake(baseState())).result.details;
  assert.deepEqual(report.findings, ['only_the_actor_has_a_phone']);
  assert.equal(report.recent.rows[0].only_the_actor_has_a_phone, true);
  assert.equal(report.recent.rows[0].audience, 'company');

  const none = baseState();
  none.devices = [];
  none.outboxSummary = [];
  none.recent = [];
  report = (await runFake(none)).result.details;
  assert.deepEqual(report.findings, ['no_ios_phone_registered', 'nothing_queued_in_window']);

  const apple = baseState();
  apple.recent = [recentRow({ status: 'failed', error: 'apns_BadDeviceToken', attempts: 1, failed_count: 1, audience_phones: 1, audience_phones_with_actor: 2 }),
    recentRow({ status: 'sent', sent_count: 1, audience_phones: 1, audience_phones_with_actor: 2 }),
    recentRow({ status: 'pending', error: 'sender_stopped:apns_TooManyProviderTokenUpdates', attempts: 1, audience_phones: 1 })];
  report = (await runFake(apple)).result.details;
  assert.deepEqual(report.findings, ['rows_waiting', 'apple_refused_or_failed', 'some_sent']);
  assert.equal(report.recent.rows[2].error, 'sender_stopped:apns_TooManyProviderTokenUpdates');

  assert.deepEqual(findings({ triggers: [], devices: null, summary: null, recent: null }), ['no_push_triggers']);
  assert.deepEqual(findings({ triggers: [{ enabled: 'disabled' }], devices: null, summary: null, recent: [recentEntry(recentRow({ audience_phones_with_actor: 0 })), recentEntry(recentRow({ status: 'expired' }))] }),
    ['push_trigger_disabled', 'audience_has_no_phone', 'expired_unsent']);
});

test('a missing column skips only the statements that read it', async () => {
  const columns = { ...COLUMNS, push_outbox: COLUMNS.push_outbox.filter((c) => c !== 'last_error') };
  const { result, statements } = await runFake(baseState(), { columns });
  const report = result.details;
  assert.deepEqual(report.errors, { read: false, reason: 'columns_missing:push_outbox.last_error' });
  assert.deepEqual(report.recent, { read: false, reason: 'columns_missing:push_outbox.last_error' });
  assert.equal(report.devices.read, true);
  assert.equal(report.outbox_summary.read, true);
  assert.ok(!statements.some((s) => s.sql === Q.recent || s.sql === Q.errors));
});

// --- PostgreSQL 16 -----------------------------------------------------------------------

const ID = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const SETUP = `
CREATE ROLE checksops_admin LOGIN NOSUPERUSER;
CREATE TABLE public.tenant_users (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), tenant_id uuid NOT NULL, user_id uuid NOT NULL, role text);
CREATE TABLE public.device_push_tokens (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid NOT NULL,
  platform text NOT NULL CHECK (platform IN ('ios', 'android')), token text NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now(), last_seen_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE public.push_outbox (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), kind text NOT NULL, audience text NOT NULL,
  tenant_id uuid, user_id uuid, exclude_user_id uuid, title text NOT NULL, body text NOT NULL, data jsonb NOT NULL DEFAULT '{}'::jsonb,
  source_table text NOT NULL, source_id uuid NOT NULL, source_event text NOT NULL, status text NOT NULL DEFAULT 'pending',
  attempts integer NOT NULL DEFAULT 0, sent_count integer NOT NULL DEFAULT 0, failed_count integer NOT NULL DEFAULT 0,
  last_error text, created_at timestamptz NOT NULL DEFAULT now(), claimed_at timestamptz, finished_at timestamptz);
CREATE TABLE public.check_messages (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), body text);
CREATE FUNCTION public.aws_push_on_check_message() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$;
CREATE TRIGGER aws_push_check_message AFTER INSERT ON public.check_messages FOR EACH ROW EXECUTE FUNCTION public.aws_push_on_check_message();
CREATE TRIGGER aws_push_check_message_off AFTER INSERT ON public.check_messages FOR EACH ROW EXECUTE FUNCTION public.aws_push_on_check_message();
ALTER TABLE public.check_messages DISABLE TRIGGER aws_push_check_message_off;
CREATE TRIGGER other_trigger AFTER INSERT ON public.check_messages FOR EACH ROW EXECUTE FUNCTION public.aws_push_on_check_message();
GRANT SELECT ON ALL TABLES IN SCHEMA public TO checksops_admin;
`;
// Company ID(1): the owner ID(10) with one iPhone and a member ID(11) without a phone. Company ID(2): two members with phones.
const ROWS = `
INSERT INTO public.tenant_users (tenant_id, user_id) VALUES ('${ID(1)}', '${ID(10)}'), ('${ID(1)}', '${ID(11)}'), ('${ID(2)}', '${ID(20)}'), ('${ID(2)}', '${ID(21)}');
INSERT INTO public.device_push_tokens (user_id, platform, token, created_at, last_seen_at) VALUES
  ('${ID(10)}', 'ios', '${TOKEN}', now() - interval '6 hours', now() - interval '5 hours'),
  ('${ID(20)}', 'ios', 'tok-b-${TOKEN}', now() - interval '3 days', now() - interval '30 minutes'),
  ('${ID(21)}', 'android', 'tok-c-${TOKEN}', now() - interval '10 days', now() - interval '9 days');
INSERT INTO public.push_outbox (kind, audience, tenant_id, user_id, exclude_user_id, title, body, source_table, source_id, source_event,
  status, attempts, sent_count, failed_count, last_error, created_at, claimed_at, finished_at) VALUES
  ('signature', '${ID(1)}', '${ID(1)}', NULL, '${ID(10)}', 'Endorsement signed by ${SECRET_NAME}', '$5,542.00 CK-SECRET-1', 'check_endorsements', '${ID(90)}', 'signed',
   'no_devices', 0, 0, 0, NULL, now() - interval '50 minutes', NULL, now() - interval '49 minutes'),
  ('money', '${ID(2)}', '${ID(2)}', NULL, '${ID(20)}', 'Payment sent', '$5,542.00', 'payment_transfers', '${ID(91)}', 'completed',
   'failed', 3, 0, 3, 'apns_BadDeviceToken', now() - interval '2 hours', now() - interval '110 minutes', now() - interval '100 minutes'),
  ('message', '${ID(2)}', '${ID(2)}', NULL, NULL, 'New message', 'from ${SECRET_NAME}', 'check_messages', '${ID(92)}', 'created',
   'sent', 1, 2, 0, NULL, now() - interval '3 hours', now() - interval '179 minutes', now() - interval '179 minutes'),
  ('wallet', '${ID(1)}', '${ID(1)}', NULL, '${ID(11)}', 'Wallet funded', '$5,542.00', 'payment_transfers', '${ID(93)}', 'completed',
   'pending', 1, 0, 0, 'weird ${TOKEN} ${SECRET_NAME}', now() - interval '5 minutes', NULL, NULL),
  ('signature', 'user', NULL, '${ID(10)}', '${ID(10)}', 'Document signed', 'by ${SECRET_NAME}', 'signature_signers', '${ID(94)}', 'signed',
   'expired', 0, 0, 0, NULL, now() - interval '30 days', NULL, now() - interval '29 days');
`;
const SNAPSHOT = `SELECT
  (SELECT pg_catalog.md5(pg_catalog.string_agg(t::text, ',' ORDER BY t::text)) FROM public.push_outbox t) AS outbox,
  (SELECT pg_catalog.md5(pg_catalog.string_agg(t::text, ',' ORDER BY t::text)) FROM public.device_push_tokens t) AS devices,
  (SELECT pg_catalog.md5(pg_catalog.string_agg(t::text, ',' ORDER BY t::text)) FROM public.tenant_users t) AS members,
  (SELECT count(*) FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public') AS relations`;

test('PostgreSQL 16: the inspect is read-only, runs every statement, resolves the claim audience and prints no row values', {
  timeout: 180000, skip: pgSkipReason() || false,
}, async (t) => {
  let pg;
  try {
    pg = (await import('pg')).default;
  } catch {
    t.skip('pg module is not installed');
    return;
  }
  const server = startPg('pg-push-delivery-', 46500);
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
    const before = (await su.query(SNAPSHOT)).rows[0];
    const { code, text } = await quiet(() => main(['--inspect'], {}, { root: ROOT, connect }));
    assert.equal(code, 0, text);
    assert.deepEqual((await su.query(SNAPSHOT)).rows[0], before, 'nothing changed');
    assert.deepEqual(statements, INSPECT_STATEMENTS, 'every statement ran once, in order');
    for (const leak of [...LEAKS, 'tok-b', 'tok-c', 'weird', ...[1, 2, 10, 11, 20, 21, 90, 91].map(ID)]) assert.ok(!text.includes(leak), `leaked ${leak}`);
    assert.doesNotMatch(text, UUID_ANY);
    const report = JSON.parse(text).details;

    assert.equal(report.transaction_read_only, true);
    assert.equal(report.current_user, 'checksops_admin');
    assert.equal(report.server_major_version, 16);
    assert.deepEqual(report.triggers.rows, [
      { trigger: 'aws_push_check_message', table: 'check_messages', enabled: 'enabled' },
      { trigger: 'aws_push_check_message_off', table: 'check_messages', enabled: 'disabled' },
    ]);
    assert.deepEqual(report.devices.rows.map((d) => [d.platform, d.phones, d.users, d.registered_24h, d.registered_7d, d.seen_1h, d.seen_7d]), [
      ['android', 1, 1, 0, 0, 0, 0],
      ['ios', 2, 2, 1, 2, 1, 2],
    ]);
    assert.ok(report.devices.rows[1].newest_registration_minutes >= 359 && report.devices.rows[1].newest_registration_minutes <= 361);
    assert.deepEqual(report.outbox_summary.rows, [
      { kind: 'message', status: 'sent', rows: 1, sent: 2, failed: 0 },
      { kind: 'money', status: 'failed', rows: 1, sent: 0, failed: 3 },
      { kind: 'signature', status: 'no_devices', rows: 1, sent: 0, failed: 0 },
      { kind: 'wallet', status: 'pending', rows: 1, sent: 0, failed: 0 },
    ]);
    assert.deepEqual(report.errors.rows, [{ error: 'apns_BadDeviceToken', rows: 1 }, { error: 'other', rows: 1 }]);
    const pick = (r) => [r.kind, r.status, r.audience, r.audience_users, r.audience_phones, r.audience_phones_with_actor, r.actor_has_phone, r.actor_in_audience, r.only_the_actor_has_a_phone];
    assert.deepEqual(report.recent.rows.map(pick), [
      ['wallet', 'pending', 'company', 2, 1, 1, false, true, false],
      ['signature', 'no_devices', 'company', 2, 0, 1, true, true, true],
      ['money', 'failed', 'company', 2, 1, 2, true, true, false],
      ['message', 'sent', 'company', 2, 2, 2, false, false, false],
    ]);
    assert.equal(report.recent.rows[0].error, 'other');
    assert.equal(report.recent.rows[2].error, 'apns_BadDeviceToken');
    assert.equal(report.recent.rows[1].age_minutes, 50);
    assert.equal(report.recent.rows[2].claimed_after_minutes, 10);
    assert.deepEqual(report.findings, ['push_trigger_disabled', 'rows_waiting', 'only_the_actor_has_a_phone', 'apple_refused_or_failed', 'some_sent']);

    // A write inside the inspect's transaction is refused by PostgreSQL itself.
    const admin = await open('checksops_admin');
    try {
      await admin.query(Q.begin);
      await assert.rejects(admin.query("UPDATE public.push_outbox SET status = 'pending'"), (e) => e.code === '25006');
      await admin.query(Q.rollback);
    } finally {
      await admin.end();
    }
  } finally {
    await su.end();
    server.stop();
  }
});
