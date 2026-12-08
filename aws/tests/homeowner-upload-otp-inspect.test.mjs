/**
 * Read-only production inspect of the public homeowner check-upload sign-in in one time window
 * (scripts/deployment-guard/homeowner-upload-otp-inspect.mjs,
 * lib/homeowner-upload-otp-inspect.mjs, ops/production-homeowner-upload-otp-inspect.md):
 *
 *   - the configuration is inspect-only and bound to the same production RDS and
 *     checksops_admin secret as the Mortgage Desk access inspect; the tool is inventoried SAFE
 *     and is not a one-shot apply entry;
 *   - the CLI accepts exactly --inspect --from <instant> --to <instant>, refuses every other
 *     argument, a repeated flag, an instant in another format, an empty or over-long window and
 *     any deployment-guard environment variable before reading a secret or connecting;
 *   - every statement is a fixed constant: BEGIN READ ONLY, a SELECT / WITH ... SELECT or
 *     ROLLBACK; the window is only ever $1 and $2; an email reaches the output only through
 *     the SQL mask, a count or a boolean;
 *   - with fake clients whose rows carry full emails, names, ids, paths, notes and hashes, none
 *     of them reaches the output;
 *   - a statement whose columns are missing is reported and the others still run;
 *   - on PostgreSQL 16, as a non-superuser checksops_admin: the statements run, the numbers are
 *     the expected ones, nothing changes, a write inside the inspect's transaction is refused
 *     (25006) and nothing leaks.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { main, parseArgs } from '../../scripts/deployment-guard/homeowner-upload-otp-inspect.mjs';
import {
  EMAIL_LIMIT,
  EMAIL_PARTS,
  INSPECT_STATEMENTS,
  INSPECT_TABLES,
  MASKED_EMAIL_RE,
  NOT_INSPECTED,
  Q,
  STATEMENT_REQUIRES,
  buildReport,
  inspectHomeownerUploadOtp,
  loadInspectConfig,
  maskSql,
  masked,
  parseInstant,
  parseWindow,
} from '../../scripts/deployment-guard/lib/homeowner-upload-otp-inspect.mjs';
import { ONE_SHOT_TOOLS } from '../../scripts/deployment-guard/lib/production-sql-one-shot.mjs';
import { pgSkipReason, startPg } from './helpers/stakeholder-policies-pg.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '../..');
const TOOL = 'scripts/deployment-guard/homeowner-upload-otp-inspect.mjs';
const LIB = 'scripts/deployment-guard/lib/homeowner-upload-otp-inspect.mjs';
const READ_ONLY_STATEMENT_RE = /^\s*(BEGIN READ ONLY|SELECT|WITH|ROLLBACK)\b/;
const MUTATING_RE = /\b(INSERT|UPDATE|DELETE|MERGE|TRUNCATE|CREATE|ALTER|DROP|GRANT|REVOKE|COPY|CALL|DO|LOCK|VACUUM|ANALYZE|REFRESH|COMMENT|SECURITY LABEL|REASSIGN|nextval|setval|pg_terminate|pg_cancel|lo_)\b/i;
const UUID_ANY = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
/** A full address: a local part of two or more characters before the @. */
const FULL_EMAIL = /[a-z0-9._%+-]{2,}@[a-z0-9.-]+\.[a-z]{2,}/i;
const FROM = '2026-12-07T07:00:00Z';
const TO = '2026-12-07T09:00:00Z';
const ARGV = ['--inspect', '--from', FROM, '--to', TO];
const DATA_KEYS = Object.keys(STATEMENT_REQUIRES);
const SETUP_KEYS = ['begin', 'searchPath', 'statementTimeout', 'lockTimeout', 'timeZone', 'session', 'columns', 'rowSecurity'];
/** The only column names a statement may return. */
const RETURNED = new Set(['current_user', 'session_user', 'transaction_read_only', 'server_version_num', 'table_name', 'column_name',
  'row_security_active', 'n', 'masked_email', 'challenges', 'used', 'unused', 'with_lead', 'with_contractor_profile', 'distinct_emails',
  'first_created_at', 'last_created_at', 'any_lead', 'any_contractor_profile', 'used_with_lead', 'used_with_contractor_profile',
  'challenges_before', 'sessions_before', 'sessions_in_window', 'uploads_before', 'uploads_in_window', 'intro_requests_before',
  'intro_requests_in_window', 'profile_exists', 'identity_account_exists', 'sessions', 'revoked', 'from_challenged_emails', 'status',
  'file_path_present', 'uploads', 'contractor_profiles', 'intro_requests']);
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

/** The top-level output expressions of a statement's final SELECT. */
function outputExpressions(sql) {
  const at = sql.lastIndexOf('\n  SELECT ');
  const final = at >= 0 ? sql.slice(at + 1) : sql;
  const end = final.search(/\n\s*FROM\b/);
  const list = final.slice(final.indexOf('SELECT') + 6, end >= 0 ? end : final.length);
  const out = [];
  let depth = 0;
  let quoted = false;
  let current = '';
  for (const ch of list) {
    if (ch === "'") quoted = !quoted;
    if (!quoted && ch === '(') depth += 1;
    if (!quoted && ch === ')') depth -= 1;
    if (!quoted && depth === 0 && ch === ',') { out.push(current.trim()); current = ''; } else current += ch;
  }
  if (current.trim()) out.push(current.trim());
  return out;
}

// --- fake client -------------------------------------------------------------------------

const COLUMNS = {
  homeowner_upload_otp_challenges: ['id', 'email', 'code_hash', 'lead_id', 'contractor_profile_id', 'expires_at', 'used_at', 'created_at'],
  homeowner_upload_sessions: ['id', 'session_hash', 'email', 'lead_id', 'contractor_profile_id', 'expires_at', 'revoked_at', 'created_at'],
  homeowner_check_uploads: ['id', 'lead_id', 'contractor_profile_id', 'contractor_user_id', 'homeowner_email', 'homeowner_user_id', 'file_path',
    'file_mime', 'note', 'status', 'converted_check_id', 'created_at', 'updated_at'],
  homeowner_intro_requests: ['id', 'contractor_profile_id', 'contractor_user_id', 'homeowner_name', 'homeowner_email', 'homeowner_phone',
    'property_zip', 'loss_type', 'message', 'status', 'access_token', 'created_at'],
  profiles: ['id', 'email', 'full_name', 'phone'],
  identity_accounts: ['application_user_id', 'cognito_sub', 'email', 'status'],
};
const SECRET_EMAIL = 'jane.homeowner@example.com';
const SECRET_ID = '7d1e2f30-4a5b-4c6d-8e9f-0a1b2c3d4e5f';
const SECRET_PATH = `homeowner-uploads/${SECRET_ID}/nolead/check-front.jpg`;
const LEAKS = [SECRET_EMAIL, 'jane.homeowner', 'Jane Q Homeowner', '555-0142', SECRET_ID, SECRET_PATH, 'homeowner-uploads', '.jpg',
  'please call me', 'deadbeefcafe', 'tok-secret-123', '482915'];
/** Extra keys a careless SELECT could return; the report must not print them. */
const HOSTILE = { email: SECRET_EMAIL, homeowner_email: SECRET_EMAIL, homeowner_name: 'Jane Q Homeowner', homeowner_phone: '555-0142',
  id: SECRET_ID, lead_id: SECRET_ID, file_path: SECRET_PATH, note: 'please call me', code_hash: 'deadbeefcafe', session_hash: 'deadbeefcafe',
  access_token: 'tok-secret-123', code: '482915' };

const baseRows = () => ({
  challenges: [{ ...HOSTILE, challenges: 5, used: 2, unused: 3, with_lead: 1, with_contractor_profile: 2, distinct_emails: 2,
    first_created_at: '2026-12-07T07:58Z', last_created_at: '2026-12-07T08:19Z' }],
  emails: [
    { ...HOSTILE, n: 1, masked_email: 'j***@example.com', challenges: 3, used: 1, first_created_at: '2026-12-07T07:58Z', last_created_at: '2026-12-07T08:13Z',
      any_lead: true, any_contractor_profile: true, used_with_lead: true, used_with_contractor_profile: true },
    { ...HOSTILE, n: 2, masked_email: 'x***@mailbox.test', challenges: 2, used: 1, first_created_at: '2026-12-07T08:01Z', last_created_at: '2026-12-07T08:19Z',
      any_lead: false, any_contractor_profile: false, used_with_lead: false, used_with_contractor_profile: false },
  ],
  emailChallengesBefore: [{ ...HOSTILE, n: 1, masked_email: 'j***@example.com', challenges_before: 1 }, { n: 2, masked_email: 'x***@mailbox.test', challenges_before: 0 }],
  emailSessions: [{ ...HOSTILE, n: 1, masked_email: 'j***@example.com', sessions_before: 1, sessions_in_window: 1 },
    { n: 2, masked_email: 'x***@mailbox.test', sessions_before: 0, sessions_in_window: 1 }],
  emailUploads: [{ ...HOSTILE, n: 1, masked_email: 'j***@example.com', uploads_before: 23, uploads_in_window: 0 },
    { n: 2, masked_email: 'x***@mailbox.test', uploads_before: 0, uploads_in_window: 1 }],
  emailIntroRequests: [{ ...HOSTILE, n: 1, masked_email: 'j***@example.com', intro_requests_before: 1, intro_requests_in_window: 0 },
    { n: 2, masked_email: 'x***@mailbox.test', intro_requests_before: 0, intro_requests_in_window: 0 }],
  emailProfiles: [{ ...HOSTILE, n: 1, masked_email: 'j***@example.com', profile_exists: true }, { n: 2, masked_email: 'x***@mailbox.test', profile_exists: false }],
  emailIdentityAccounts: [{ n: 1, masked_email: 'j***@example.com', identity_account_exists: false }, { n: 2, masked_email: 'x***@mailbox.test', identity_account_exists: false }],
  sessions: [{ ...HOSTILE, sessions: 2, revoked: 1, distinct_emails: 2, with_lead: 1, with_contractor_profile: 1, from_challenged_emails: 2,
    first_created_at: '2026-12-07T08:01Z', last_created_at: '2026-12-07T08:19Z' }],
  uploads: [{ ...HOSTILE, status: 'uploaded', file_path_present: true, uploads: 1, first_created_at: '2026-12-07T08:18Z', last_created_at: '2026-12-07T08:18Z' },
    { status: 'Seen by Jane Q Homeowner', file_path_present: false, uploads: 2, first_created_at: SECRET_EMAIL, last_created_at: null }],
  uploadLinks: [{ ...HOSTILE, uploads: 3, with_lead: 0, with_contractor_profile: 3, contractor_profiles: 1, distinct_emails: 1, from_challenged_emails: 1 }],
  introRequests: [{ ...HOSTILE, intro_requests: 0, distinct_emails: 0, contractor_profiles: 0, from_challenged_emails: 0, first_created_at: null, last_created_at: null }],
});

function fakeClient(data = baseRows(), { readOnly = 'on', columns = COLUMNS, rowSecurity = {} } = {}) {
  const names = new Map(Object.entries(Q).map(([k, v]) => [v, k]));
  const statements = [];
  const rows = {
    ...data,
    session: [{ transaction_read_only: readOnly, current_user: 'checksops_admin', session_user: 'checksops_admin', server_version_num: 180001 }],
    columns: Object.entries(columns).flatMap(([t, cs]) => cs.map((c) => ({ table_name: t, column_name: c }))),
    rowSecurity: Object.keys(columns).map((t) => ({ table_name: t, row_security_active: rowSecurity[t] === true })),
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

const runFake = async (data, opts) => {
  const fake = fakeClient(data, opts);
  const result = await inspectHomeownerUploadOtp({ connect: fake.connect, from: FROM, to: TO });
  return { ...fake, result, text: JSON.stringify(result) };
};

// --- configuration, inventory, statements ------------------------------------------------

test('the configuration is inspect-only and bound to the same production RDS and admin secret as the Mortgage Desk inspect', () => {
  const config = loadInspectConfig(ROOT);
  const desk = JSON.parse(fs.readFileSync(path.join(ROOT, 'ops/deployment-guard/mortgage-desk-access-production-inspect.json'), 'utf8'));
  assert.equal(config.id, 'homeowner-upload-otp-inspect');
  assert.equal(config.read_only, true);
  assert.equal(config.apply, false);
  assert.equal(config.target_environment, 'production');
  assert.equal(config.tool, TOOL);
  assert.equal(config.execute, undefined);
  assert.equal(config.authorization_phrase, undefined);
  assert.equal(config.production_inspect, null, 'nothing has been run');
  for (const key of ['admin_login', 'rds_identifier', 'rds_host', 'admin_secret_arn']) assert.equal(config[key], desk[key], key);
  assert.ok(fs.existsSync(path.join(ROOT, config.runbook)));
});

test('the tool is inventoried as SAFE, is not a one-shot apply entry and has no write, S3 or log capability', () => {
  const inventory = JSON.parse(fs.readFileSync(path.join(ROOT, 'ops/deployment-guard/bypass-inventory.json'), 'utf8'));
  const entries = inventory.scripts.filter((s) => s.path === TOOL);
  assert.equal(entries.length, 1, 'inventoried once');
  assert.equal(entries[0].classification, 'SAFE');
  assert.deepEqual(entries[0].capabilities, ['homeowner-upload-otp-inspect']);
  assert.match(entries[0].note, /BEGIN READ ONLY/);
  assert.ok(!JSON.stringify(ONE_SHOT_TOOLS).includes('homeowner-upload-otp-inspect'));
  const source = fs.readFileSync(path.join(ROOT, TOOL), 'utf8') + fs.readFileSync(path.join(ROOT, LIB), 'utf8');
  assert.doesNotMatch(source, /CHECKSOPS_DEPLOYMENT_GUARD_APPLY|issueReceipt|acquireLease|UpdateFunctionCode|PutObject|GetObject|SendCommand|client-s3|client-cloudwatch|FilterLogEvents|aws_public_homeowner_upload_otp_(insert|verify)\(/);
});

test('every statement is a fixed read-only constant, the window is only $1 and $2, and only allowed columns are returned', () => {
  assert.equal(INSPECT_STATEMENTS[0], 'BEGIN READ ONLY');
  assert.equal(INSPECT_STATEMENTS.at(-1), 'ROLLBACK');
  assert.deepEqual(Object.keys(Q), [...SETUP_KEYS, ...DATA_KEYS, 'rollback']);
  assert.equal(new Set(INSPECT_STATEMENTS).size, INSPECT_STATEMENTS.length);
  for (const [key, sql] of Object.entries(Q)) {
    assert.match(sql, READ_ONLY_STATEMENT_RE, key);
    if (key === 'begin' || key === 'rollback') continue;
    assert.match(sql, /^(SELECT|WITH)\b/, key);
    assert.doesNotMatch(sql.replace(/'[^']*'/g, "''"), MUTATING_RE, key);
    assert.doesNotMatch(sql, /;/, key);
    // No instant, date or other literal input is ever part of a statement text.
    assert.doesNotMatch(sql, /\d{4}-\d{2}-\d{2}/, key);
    for (const alias of [...outputExpressions(sql).join(',').matchAll(/\bAS\s+([a-z0-9_]+)\s*$/gm)].map((m) => m[1])) assert.ok(RETURNED.has(alias), `${alias} in ${key}`);
    // Columns that hold a name, a phone, a secret, a path or free text are never referenced at all
    // (file_path only inside the presence test).
    assert.doesNotMatch(sql, /\b(homeowner_name|homeowner_phone|full_name|phone|message|note|code_hash|session_hash|access_token|property_zip|file_mime|cognito_sub)\b/, key);
    assert.doesNotMatch(sql.replace("(u.file_path IS NOT NULL AND pg_catalog.btrim(u.file_path) <> '') AS file_path_present", ''), /file_path/, key);
  }
  for (const key of DATA_KEYS) {
    const sql = Q[key];
    // Every data statement is bounded by the two bound instants and by nothing else.
    assert.deepEqual([...new Set(sql.match(/\$\d+/g))].sort(), ['$1', '$2'], key);
    assert.ok(!sql.replace(/\$[12]::timestamptz/g, '').includes('$'), key);
    assert.match(sql, /created_at >= \$1::timestamptz AND [a-z]\.created_at < \$2::timestamptz/, key);
  }
  assert.deepEqual([...INSPECT_TABLES].sort(), ['homeowner_check_uploads', 'homeowner_intro_requests', 'homeowner_upload_otp_challenges',
    'homeowner_upload_sessions', 'identity_accounts', 'profiles']);
  for (const [key, tables] of Object.entries(STATEMENT_REQUIRES)) {
    for (const [table, cols] of Object.entries(tables)) {
      assert.ok(INSPECT_TABLES.includes(table), `${key} ${table}`);
      assert.ok(Q[key].includes(`public.${table} `), `${key} reads ${table}`);
      for (const col of cols) assert.match(Q[key], new RegExp(`\\b[a-z]\\.${col}\\b`), `${key} ${table}.${col}`);
    }
    // ... and reads no table it does not declare.
    for (const table of [...Q[key].matchAll(/public\.([a-z_]+)/g)].map((m) => m[1])) assert.ok(Object.hasOwn(tables, table), `${key} declares ${table}`);
  }
});

test('an email reaches a statement\'s output only through the SQL mask, a count or a boolean', () => {
  const MASK = `${maskSql('r.addr')} AS masked_email`;
  assert.equal(MASK, "pg_catalog.substr(pg_catalog.split_part(r.addr, '@', 1), 1, 1) || '***@' || pg_catalog.split_part(r.addr, '@', 2) AS masked_email");
  let maskedStatements = 0;
  for (const key of DATA_KEYS) {
    const expressions = outputExpressions(Q[key]);
    assert.ok(expressions.length >= 3, key);
    for (const expr of expressions) {
      if (!/email|addr/.test(expr)) continue;
      if (expr === MASK) { maskedStatements += 1; continue; }
      // Anything else that mentions an address is a count or an EXISTS over it, never the value.
      assert.match(expr, /^(pg_catalog\.count\((\*|DISTINCT )|\(SELECT pg_catalog\.count\(\*\)::int FROM |EXISTS \()/, `${key}: ${expr}`);
      assert.match(expr, /(::int|\))\s+AS [a-z_]+$/, `${key}: ${expr}`);
    }
    // No bare address column or alias is selected.
    for (const expr of expressions) assert.doesNotMatch(expr, /^([a-z]\.)?(email|homeowner_email|addr)\b/, `${key}: ${expr}`);
  }
  assert.equal(maskedStatements, 1 + Object.keys(EMAIL_PARTS).length, 'the per-email statements, and only they, return the masked address');
  for (const key of ['emails', ...Object.keys(EMAIL_PARTS)]) {
    assert.match(Q[key], new RegExp(`WHERE r\\.n <= ${EMAIL_LIMIT}\\n  ORDER BY r\\.n$`), key);
    assert.ok(Q[key].startsWith(Q.emails.slice(0, Q.emails.indexOf('\n  SELECT r.n'))), `${key} shares the ranking`);
  }
  assert.equal(EMAIL_LIMIT, 50);

  // The printable form: at most one character before ***@.
  for (const good of ['j***@example.com', '***@example.com', '1***@sub.mail-host.example']) assert.equal(masked(good), good);
  for (const bad of [SECRET_EMAIL, 'ja***@example.com', 'j***@', 'j***@exa mple.com', 'j***@example.com\nJane', '', null, 7, `j***@${'a'.repeat(254)}`]) {
    assert.equal(masked(bad), '(unprintable)', String(bad));
  }
  assert.doesNotMatch('j***@example.com', FULL_EMAIL);
  assert.match('j***@example.com', MASKED_EMAIL_RE);
});

// --- arguments ---------------------------------------------------------------------------

test('instants are strictly YYYY-MM-DDTHH:MM:SSZ and the window is non-empty and at most 48 hours', () => {
  assert.equal(parseInstant(FROM), FROM);
  for (const bad of ['2026-12-07', '2026-12-07T07:00Z', '2026-12-07T07:00:00', '2026-12-07T07:00:00.000Z', '2026-12-07T07:00:00+00:00',
    '2026-12-07 07:00:00Z', '2026-12-07t07:00:00z', ' 2026-12-07T07:00:00Z', '2026-12-07T07:00:00Z ', '2026-02-30T00:00:00Z',
    '2026-13-01T00:00:00Z', '2026-12-07T24:00:00Z', '2026-12-07T07:60:00Z', 'now', '', '1796626800', "2026-12-07T07:00:00Z'; DROP TABLE x; --",
    null, undefined, 1796626800000, new Date()]) {
    assert.equal(parseInstant(bad), null, String(bad));
  }
  assert.deepEqual(parseWindow(FROM, TO), { from: FROM, to: TO });
  assert.deepEqual(parseWindow('2026-12-07T00:00:00Z', '2026-12-09T00:00:00Z'), { from: '2026-12-07T00:00:00Z', to: '2026-12-09T00:00:00Z' });
  assert.deepEqual(parseWindow('2026-12-07T00:00:00Z', '2026-12-09T00:00:01Z'), { error: 'window_too_long' });
  assert.deepEqual(parseWindow(FROM, FROM), { error: 'window_empty' });
  assert.deepEqual(parseWindow(TO, FROM), { error: 'window_empty' });
  assert.deepEqual(parseWindow(FROM, 'tomorrow'), { error: 'instant_invalid' });
  assert.deepEqual(parseWindow(undefined, TO), { error: 'instant_invalid' });
});

test('the CLI accepts exactly --inspect --from <instant> --to <instant> and refuses everything else before a secret or connection', async () => {
  assert.deepEqual(parseArgs(ARGV), { from: FROM, to: TO });
  assert.deepEqual(parseArgs(['--to', TO, '--inspect', '--from', FROM]), { from: FROM, to: TO });
  assert.deepEqual(parseArgs(['--from', FROM, '--to', TO, '--inspect']), { from: FROM, to: TO });
  const refused = async (argv, pattern) => {
    let touched = false;
    const deps = {
      root: ROOT,
      connect: async () => { touched = true; throw new Error('must not connect'); },
      resolveUrl: async () => { touched = true; throw new Error('must not read the secret'); },
    };
    const { code, text } = await quiet(() => main(argv, {}, deps));
    assert.equal(code, 1, argv.join(' '));
    assert.equal(touched, false, argv.join(' '));
    assert.match(text, pattern, argv.join(' '));
    return text;
  };
  for (const argv of [[], ['--inspect'], ['--apply'], ['--from', FROM, '--to', TO], ['--inspect', '--from', FROM], ['--inspect', '--to', TO],
    [...ARGV, '--apply'], ['--apply', '--from', FROM, '--to', TO], ['--inspect', '--from', FROM, '--from', TO], ['--inspect', '--to', FROM, '--to', TO],
    ['--inspect', '--inspect', '--from', FROM, '--to'], ['--inspect', '--from', FROM, '--until', TO], ['--inspect', '--since', FROM, '--to', TO],
    ['--inspect', `--from=${FROM}`, `--to=${TO}`], ['--inspect=1', '--from', FROM, '--to', TO], ['inspect', '--from', FROM, '--to', TO],
    ['--inspect', FROM, '--from', '--to', TO], ['--inspect', '--from', FROM, '--to'], ['--inspect', '--input', 'x.json', '--to', TO],
    ['--inspect', '--password', 'x', '--from', FROM], ['--inspect', '--sql', 'SELECT 1', '--to', TO], ['--inspect', '--database-url', 'postgres://x', '--to', TO],
    [...ARGV, '--email', SECRET_EMAIL], ['--inspect', '--from', FROM, '--to', TO, TO]]) {
    const text = await refused(argv, /accepts exactly: --inspect --from <YYYY-MM-DDTHH:MM:SSZ> --to <YYYY-MM-DDTHH:MM:SSZ>/);
    assert.doesNotMatch(text, /x\.json|postgres:\/\/|SELECT 1|example\.com/);
  }
  for (const bad of ['2026-12-07', '2026-12-07T07:00:00.000Z', '2026-12-07T07:00:00+01:00', 'yesterday', '', "2026-12-07T07:00:00Z' OR '1'='1", '2026-02-30T00:00:00Z']) {
    for (const argv of [['--inspect', '--from', bad, '--to', TO], ['--inspect', '--from', FROM, '--to', bad]]) {
      const text = await refused(argv, /--from and --to must be UTC instants written YYYY-MM-DDTHH:MM:SSZ/);
      if (bad) assert.ok(!text.includes(bad), `echoed ${bad}`);
    }
  }
  await refused(['--inspect', '--from', TO, '--to', FROM], /--to must be after --from/);
  await refused(['--inspect', '--from', FROM, '--to', FROM], /--to must be after --from/);
  await refused(['--inspect', '--from', '2026-12-05T07:00:00Z', '--to', TO], /at most 48 hours/);
  // The library refuses the same windows when called directly, before connecting.
  for (const [from, to] of [[FROM, 'x'], [TO, FROM], ['2026-12-01T00:00:00Z', TO]]) {
    let touched = false;
    const result = await inspectHomeownerUploadOtp({ connect: async () => { touched = true; }, from, to });
    assert.equal(result.ok, false);
    assert.equal(touched, false);
  }
});

test('the CLI refuses any deployment-guard environment variable before a secret or connection', async () => {
  for (const env of [{ CHECKSOPS_SKIP_DEPLOYMENT_GUARD: '1' }, { CHECKSOPS_DEPLOYMENT_GUARD_APPLY: '1' }, { CHECKSOPS_DEPLOYMENT_GUARD_RECEIPT: '/tmp/r.json' }]) {
    let touched = false;
    const deps = { root: ROOT, connect: async () => { touched = true; }, resolveUrl: async () => { touched = true; } };
    const { code, text } = await quiet(() => main(ARGV, env, deps));
    assert.equal(code, 1);
    assert.equal(touched, false);
    assert.match(text, /refuses to run with deployment-guard environment variables/);
  }
});

test('the CLI refuses a configuration that is not read-only production', async () => {
  const base = loadInspectConfig(ROOT);
  for (const config of [{ ...base, read_only: false }, { ...base, apply: true }, { ...base, target_environment: 'staging' }]) {
    let touched = false;
    const { code } = await quiet(() => main(ARGV, {}, {
      root: ROOT, config, connect: async () => { touched = true; throw new Error('no'); }, resolveUrl: async () => { touched = true; } }));
    assert.equal(code, 1);
    assert.equal(touched, false);
  }
});

test('a connection failure prints only the JSON error with its code', async () => {
  const host = 'homeowner-otp-unreachable.invalid';
  const password = 'Hunter2-not-a-real-password';
  const failing = async () => {
    const error = new Error(`getaddrinfo ENOTFOUND ${host} (postgres://checksops_admin:${password}@${host}:5432/postgres)`);
    error.code = 'ENOTFOUND';
    throw error;
  };
  const { code, text } = await quiet(() => main(ARGV, {}, { root: ROOT, connect: failing }));
  assert.equal(code, 1);
  const result = JSON.parse(text);
  assert.deepEqual(Object.keys(result.details).sort(), ['error_code', 'read_only', 'stage']);
  assert.equal(result.details.stage, 'connect');
  assert.equal(result.details.error_code, 'ENOTFOUND');
  for (const leak of [host, password, 'postgres://', '    at ']) assert.ok(!text.includes(leak), `leaked ${leak}`);
});

// --- read-only wrapping and output -------------------------------------------------------

test('the inspect runs inside BEGIN READ ONLY ... ROLLBACK, sends only the fixed statements with bound instants, and ends the client', async () => {
  const { statements, result, client } = await runFake();
  assert.equal(result.ok, true);
  assert.deepEqual(statements.map((s) => s.sql), [...SETUP_KEYS, ...DATA_KEYS, 'rollback'].map((k) => Q[k]), 'each statement once, in order');
  assert.equal(statements[0].sql, 'BEGIN READ ONLY');
  assert.equal(statements.at(-1).sql, 'ROLLBACK');
  assert.equal(statements.filter((s) => s.sql === 'ROLLBACK').length, 1);
  assert.equal(statements.filter((s) => s.sql === 'BEGIN READ ONLY').length, 1);
  for (const { sql, params } of statements) {
    assert.ok(INSPECT_STATEMENTS.includes(sql), sql);
    assert.match(sql, READ_ONLY_STATEMENT_RE);
    // The instants are only ever bound parameters.
    assert.ok(!sql.includes(FROM) && !sql.includes(TO) && !sql.includes('2026'));
    if (DATA_KEYS.some((k) => Q[k] === sql)) assert.deepEqual(params, [FROM, TO]);
    else if (sql === Q.columns || sql === Q.rowSecurity) assert.deepEqual(params, [[...INSPECT_TABLES]]);
    else assert.equal(params, undefined);
  }
  assert.equal(client.ended, true);

  // A session that is not read-only is refused before any table is read, and still rolled back.
  const refused = await runFake(baseRows(), { readOnly: 'off' });
  assert.equal(refused.result.ok, false);
  assert.match(refused.result.message, /not read-only/);
  assert.ok(!refused.statements.some((s) => DATA_KEYS.some((k) => Q[k] === s.sql) || s.sql === Q.columns));
  assert.equal(refused.statements.at(-1).sql, 'ROLLBACK');
  assert.equal(refused.client.ended, true);

  // A failing statement reports its stage and SQLSTATE only, and is rolled back.
  const fake = fakeClient();
  const query = fake.client.query;
  fake.client.query = async (sql, params) => {
    if (sql === Q.emailUploads) throw Object.assign(new Error(`permission denied for ${SECRET_EMAIL}`), { code: '42501' });
    return query(sql, params);
  };
  const failed = await inspectHomeownerUploadOtp({ connect: fake.connect, from: FROM, to: TO });
  assert.deepEqual(failed.details, { read_only: true, stage: 'emailUploads', error_code: '42501' });
  assert.ok(!JSON.stringify(failed).includes(SECRET_EMAIL));
  assert.equal(fake.statements.at(-1).sql, 'ROLLBACK');
});

test('the output has no full email, name, phone, id, token, hash, code, file path or note', async () => {
  const { result, text } = await runFake();
  assert.equal(result.ok, true);
  for (const leak of LEAKS) assert.ok(!text.includes(leak), `leaked ${leak}`);
  assert.doesNotMatch(text, UUID_ANY);
  assert.doesNotMatch(text, FULL_EMAIL);
  const report = result.details;
  assert.deepEqual(Object.keys(report), ['inspect', 'read_only', 'transaction_read_only', 'current_user', 'session_user', 'server_major_version',
    'question', 'window', 'row_security', 'challenges', 'emails', 'sessions', 'uploads', 'upload_links', 'intro_requests', 'not_inspected']);
  assert.equal(report.inspect, 'homeowner-upload-otp-inspect');
  assert.equal(report.transaction_read_only, true);
  assert.deepEqual(report.window, { from: FROM, to: TO, bounds: 'created_at >= from AND created_at < to (UTC)' });
  assert.deepEqual(report.row_security, Object.fromEntries(Object.keys(COLUMNS).map((t) => [t, false])));
  assert.deepEqual(report.challenges, { read: true, challenges: 5, used: 2, unused: 3, with_lead: 1, with_contractor_profile: 2, distinct_emails: 2,
    first_created_at: '2026-12-07T07:58Z', last_created_at: '2026-12-07T08:19Z' });
  assert.deepEqual({ ...report.emails, rows: undefined, history: undefined },
    { read: true, limit: 50, listed: 2, truncated: false, history: undefined, rows: undefined });
  assert.deepEqual(report.emails.history, Object.fromEntries(Object.keys(EMAIL_PARTS).map((k) => [k, { read: true }])));
  assert.deepEqual(report.emails.rows[0], {
    n: 1, masked_email: 'j***@example.com', challenges: 3, used: 1, first_created_at: '2026-12-07T07:58Z', last_created_at: '2026-12-07T08:13Z',
    any_lead: true, any_contractor_profile: true, used_with_lead: true, used_with_contractor_profile: true,
    challenges_before: 1, sessions_before: 1, sessions_in_window: 1, uploads_before: 23, uploads_in_window: 0,
    intro_requests_before: 1, intro_requests_in_window: 0, profile_exists: true, identity_account_exists: false,
    known_before_window_or_user: true, earlier_uploads_verify_could_show: 20,
  });
  assert.deepEqual(report.emails.rows[1], {
    n: 2, masked_email: 'x***@mailbox.test', challenges: 2, used: 1, first_created_at: '2026-12-07T08:01Z', last_created_at: '2026-12-07T08:19Z',
    any_lead: false, any_contractor_profile: false, used_with_lead: false, used_with_contractor_profile: false,
    challenges_before: 0, sessions_before: 0, sessions_in_window: 1, uploads_before: 0, uploads_in_window: 1,
    intro_requests_before: 0, intro_requests_in_window: 0, profile_exists: false, identity_account_exists: false,
    known_before_window_or_user: false, earlier_uploads_verify_could_show: 0,
  });
  assert.deepEqual(report.sessions, { read: true, sessions: 2, revoked: 1, distinct_emails: 2, with_lead: 1, with_contractor_profile: 1,
    from_challenged_emails: 2, first_created_at: '2026-12-07T08:01Z', last_created_at: '2026-12-07T08:19Z' });
  // A status that is not a code label and a timestamp that is not a minute are not printed.
  assert.deepEqual(report.uploads, { read: true, uploads: 3, rows: [
    { status: 'uploaded', file_path_present: true, uploads: 1, first_created_at: '2026-12-07T08:18Z', last_created_at: '2026-12-07T08:18Z' },
    { status: 'other', file_path_present: false, uploads: 2, first_created_at: null, last_created_at: null },
  ] });
  assert.deepEqual(report.upload_links, { read: true, uploads: 3, with_lead: 0, with_contractor_profile: 3, contractor_profiles: 1, distinct_emails: 1, from_challenged_emails: 1 });
  assert.deepEqual(report.intro_requests, { read: true, intro_requests: 0, distinct_emails: 0, contractor_profiles: 0, from_challenged_emails: 0,
    first_created_at: null, last_created_at: null });
  assert.deepEqual(report.not_inspected, NOT_INSPECTED);
  assert.match(report.not_inspected.api_gateway_access_log, /API Gateway access log .* is not read by this tool/);
});

test('a row that is not what the statement promises is not printed: an unmasked address, a mismatched ordinal, a truncated list', async () => {
  const data = baseRows();
  // A statement that returned the full address instead of the mask.
  data.emails[0].masked_email = SECRET_EMAIL;
  data.emailChallengesBefore[0].masked_email = SECRET_EMAIL;
  // Another snapshot ranked a different address second.
  data.emailUploads[1].masked_email = 'q***@elsewhere.test';
  data.emailUploads[1].uploads_before = 9;
  // A count that is not a count.
  data.emailSessions[1].sessions_before = SECRET_ID;
  data.challenges[0].distinct_emails = 73;
  const { result, text } = await runFake(data);
  for (const leak of [...LEAKS, 'elsewhere']) assert.ok(!text.includes(leak), `leaked ${leak}`);
  assert.doesNotMatch(text, FULL_EMAIL);
  const [first, second] = result.details.emails.rows;
  assert.equal(first.masked_email, '(unprintable)');
  assert.equal(first.challenges_before, 1, 'the same (unprintable) row is still the same address');
  assert.equal(first.sessions_before, 'not_matched', 'a masked row does not match an unmasked one');
  assert.equal(second.sessions_before, null);
  assert.equal(second.uploads_before, 'not_matched');
  assert.equal(second.uploads_in_window, 'not_matched');
  assert.equal(second.earlier_uploads_verify_could_show, null);
  assert.equal(second.known_before_window_or_user, null, 'not every read is usable and none shows the address: undetermined');
  assert.equal(result.details.emails.truncated, true);
  assert.equal(result.details.emails.listed, 2);

  // buildReport on nothing but a session: every section says it was not read.
  const empty = buildReport({ session: [{ transaction_read_only: 'on' }], skipped: {} }, { from: FROM, to: TO });
  for (const key of ['challenges', 'emails', 'sessions', 'uploads', 'upload_links', 'intro_requests', 'row_security']) {
    assert.deepEqual(empty[key], { read: false, reason: 'not_read' }, key);
  }
});

test('a missing column or table skips only the statements that read it', async () => {
  const columns = {
    ...COLUMNS,
    homeowner_check_uploads: COLUMNS.homeowner_check_uploads.filter((c) => c !== 'homeowner_email' && c !== 'lead_id'),
    homeowner_upload_sessions: COLUMNS.homeowner_upload_sessions.filter((c) => c !== 'revoked_at'),
  };
  delete columns.identity_accounts;
  const { result, statements } = await runFake(baseRows(), { columns });
  assert.equal(result.ok, true);
  const report = result.details;
  const sent = new Set(statements.map((s) => s.sql));
  for (const key of ['emailUploads', 'uploadLinks', 'sessions', 'emailIdentityAccounts']) assert.ok(!sent.has(Q[key]), `${key} not sent`);
  for (const key of ['challenges', 'emails', 'emailChallengesBefore', 'emailSessions', 'emailIntroRequests', 'emailProfiles', 'uploads', 'introRequests']) {
    assert.ok(sent.has(Q[key]), `${key} sent`);
  }
  assert.deepEqual(report.sessions, { read: false, reason: 'columns_missing:homeowner_upload_sessions.revoked_at' });
  assert.deepEqual(report.upload_links, { read: false, reason: 'columns_missing:homeowner_check_uploads.homeowner_email,homeowner_check_uploads.lead_id' });
  assert.equal(report.uploads.read, true);
  assert.deepEqual(report.emails.history.emailUploads, { read: false, reason: 'columns_missing:homeowner_check_uploads.homeowner_email' });
  assert.deepEqual(report.emails.history.emailIdentityAccounts, { read: false, reason: 'columns_missing:identity_accounts.email' });
  assert.deepEqual(report.emails.history.emailSessions, { read: true });
  const [first, second] = report.emails.rows;
  assert.equal(first.uploads_before, 'not_read');
  assert.equal(first.identity_account_exists, 'not_read');
  assert.equal(first.earlier_uploads_verify_could_show, null);
  assert.equal(first.known_before_window_or_user, true, 'another read already shows the address existed');
  assert.equal(second.known_before_window_or_user, null, 'nothing found, but two reads are missing: undetermined, not false');
  assert.deepEqual(Object.keys(report.row_security).sort(), Object.keys(columns).sort());

  // Without the challenge table nothing about an email can be read; the uploads by status still are.
  const none = { ...COLUMNS };
  delete none.homeowner_upload_otp_challenges;
  const bare = await runFake(baseRows(), { columns: none });
  assert.equal(bare.result.ok, true);
  assert.match(bare.result.details.challenges.reason, /^columns_missing:homeowner_upload_otp_challenges\.email,/);
  assert.equal(bare.result.details.emails.read, false);
  assert.equal(bare.result.details.uploads.read, true);
  assert.deepEqual(bare.statements.filter((s) => DATA_KEYS.some((k) => Q[k] === s.sql)).map((s) => s.sql), [Q.uploads]);
});

test('row-level security that filters this login\'s reads is visible in the report', async () => {
  const { result } = await runFake(baseRows(), { rowSecurity: { homeowner_upload_otp_challenges: true, homeowner_upload_sessions: true } });
  assert.equal(result.details.row_security.homeowner_upload_otp_challenges, true);
  assert.equal(result.details.row_security.homeowner_upload_sessions, true);
  assert.equal(result.details.row_security.homeowner_check_uploads, false);
});

// --- PostgreSQL 16 -----------------------------------------------------------------------

const ID = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
// The tables as the repository defines them (SQL 69; the homeowner_check_uploads and
// homeowner_intro_requests migrations; profiles; identity_accounts), without foreign keys.
const SETUP = `
CREATE ROLE checksops_admin LOGIN NOSUPERUSER;
CREATE TABLE public.homeowner_upload_otp_challenges (id uuid PRIMARY KEY, email text NOT NULL, code_hash text NOT NULL, lead_id uuid NULL,
  contractor_profile_id uuid NULL, expires_at timestamptz NOT NULL, used_at timestamptz NULL, created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE public.homeowner_upload_sessions (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), session_hash text NOT NULL UNIQUE, email text NOT NULL,
  lead_id uuid NULL, contractor_profile_id uuid NULL, expires_at timestamptz NOT NULL, revoked_at timestamptz NULL, created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE public.homeowner_intro_requests (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), contractor_profile_id uuid NOT NULL, contractor_user_id uuid NOT NULL,
  homeowner_name text NOT NULL, homeowner_email text NOT NULL, homeowner_phone text, property_zip text, loss_type text, message text,
  status text NOT NULL DEFAULT 'new', source text NOT NULL DEFAULT 'find_a_pro', access_token text, created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE public.homeowner_check_uploads (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), lead_id uuid, contractor_profile_id uuid NOT NULL,
  contractor_user_id uuid NOT NULL, homeowner_email text NOT NULL, homeowner_user_id uuid, file_path text NOT NULL, file_mime text, note text,
  status text NOT NULL DEFAULT 'pending', converted_check_id uuid, created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE public.profiles (id uuid PRIMARY KEY, email text NOT NULL, full_name text, phone text);
CREATE TABLE public.identity_accounts (application_user_id uuid PRIMARY KEY, cognito_sub text, email text, status text NOT NULL DEFAULT 'pending');
GRANT SELECT ON ALL TABLES IN SCHEMA public TO checksops_admin;
`;
const VICTIM = 'jane.homeowner@example.com';
const VISITOR = 'xq7probe@mailbox.test';
const BOB = 'bob.builder@example.org';
const EXP = "'2026-12-07T10:00:00Z'";
const ROWS = `
INSERT INTO public.homeowner_upload_otp_challenges (id, email, code_hash, lead_id, contractor_profile_id, expires_at, used_at, created_at) VALUES
  ('${ID(1)}', '${VICTIM}', 'deadbeefcafe01', NULL, NULL, ${EXP}, NULL, '2026-11-01T12:00:00Z'),
  ('${ID(2)}', '${VICTIM}', 'deadbeefcafe02', NULL, NULL, ${EXP}, NULL, '2026-12-07T06:59:59Z'),
  ('${ID(3)}', '${VICTIM}', 'deadbeefcafe03', '${ID(101)}', '${ID(201)}', ${EXP}, NULL, '2026-12-07T07:58:10Z'),
  ('${ID(4)}', '${VICTIM}', 'deadbeefcafe04', '${ID(101)}', '${ID(201)}', ${EXP}, '2026-12-07T08:13:36Z', '2026-12-07T08:13:05Z'),
  ('${ID(5)}', '${VISITOR}', 'deadbeefcafe05', NULL, NULL, ${EXP}, '2026-12-07T08:01:44Z', '2026-12-07T07:00:00Z'),
  ('${ID(6)}', '${VISITOR}', 'deadbeefcafe06', NULL, '${ID(201)}', ${EXP}, NULL, '2026-12-07T08:19:59Z'),
  ('${ID(7)}', ' Bob.Builder@Example.ORG ', 'deadbeefcafe07', NULL, NULL, ${EXP}, NULL, '2026-12-07T08:30:00Z'),
  ('${ID(8)}', 'late.comer@example.net', 'deadbeefcafe08', NULL, NULL, ${EXP}, NULL, '2026-12-07T09:00:00Z');
INSERT INTO public.homeowner_upload_sessions (session_hash, email, lead_id, contractor_profile_id, expires_at, revoked_at, created_at) VALUES
  ('deadbeefcafe-s0', '${VICTIM}', NULL, NULL, ${EXP}, NULL, '2026-10-01T00:00:00Z'),
  ('deadbeefcafe-s1', '${VISITOR}', NULL, NULL, ${EXP}, '2026-12-07T08:20:00Z', '2026-12-07T08:01:44Z'),
  ('deadbeefcafe-s2', '${VICTIM}', '${ID(101)}', '${ID(201)}', ${EXP}, NULL, '2026-12-07T08:13:36Z'),
  ('deadbeefcafe-s3', 'late.comer@example.net', NULL, NULL, ${EXP}, NULL, '2026-12-07T09:00:00Z');
INSERT INTO public.homeowner_intro_requests (id, contractor_profile_id, contractor_user_id, homeowner_name, homeowner_email, homeowner_phone, message, access_token, created_at) VALUES
  ('${ID(101)}', '${ID(201)}', '${ID(301)}', 'Jane Q Homeowner', ' Jane.Homeowner@example.com', '555-0142', 'please call me', 'tok-secret-123', '2026-11-15T00:00:00Z'),
  ('${ID(102)}', '${ID(201)}', '${ID(301)}', 'X Probe', '${VISITOR}', NULL, 'please call me', 'tok-secret-124', '2026-12-07T08:05:00Z'),
  ('${ID(103)}', '${ID(202)}', '${ID(302)}', 'Someone Else', 'someone.else@example.net', NULL, NULL, 'tok-secret-125', '2026-12-07T08:40:00Z');
INSERT INTO public.homeowner_check_uploads (lead_id, contractor_profile_id, contractor_user_id, homeowner_email, file_path, note, status, created_at)
  SELECT '${ID(101)}', '${ID(201)}', '${ID(301)}', '${VICTIM}', 'homeowner-uploads/${ID(301)}/${ID(101)}/check-front-' || n || '.jpg', 'please call me', 'reviewed',
    '2026-11-20T00:00:00Z'::timestamptz + (n || ' minutes')::interval FROM generate_series(1, 23) n;
INSERT INTO public.homeowner_check_uploads (lead_id, contractor_profile_id, contractor_user_id, homeowner_email, file_path, note, status, created_at) VALUES
  (NULL, '${ID(201)}', '${ID(301)}', '${VISITOR}', 'homeowner-uploads/${ID(301)}/nolead/${ID(401)}.jpg', 'please call me', 'uploaded', '2026-12-07T08:18:19Z'),
  (NULL, '${ID(202)}', '${ID(302)}', 'someone.else@example.net', '  ', NULL, 'uploaded', '2026-12-07T08:45:00Z'),
  (NULL, '${ID(202)}', '${ID(302)}', 'someone.else@example.net', 'homeowner-uploads/x.jpg', NULL, 'Weird Status', '2026-12-07T08:46:30Z');
INSERT INTO public.profiles (id, email, full_name, phone) VALUES ('${ID(501)}', 'Jane.Homeowner@Example.com', 'Jane Q Homeowner', '555-0142');
INSERT INTO public.identity_accounts (application_user_id, cognito_sub, email, status) VALUES ('${ID(502)}', NULL, '${BOB}', 'pending');
`;
const PG_LEAKS = [...LEAKS, VICTIM, VISITOR, BOB, 'xq7probe', 'bob.builder', 'Bob.Builder', 'late.comer', 'someone.else', 'X Probe', 'Someone Else',
  'check-front', 'Weird Status', 'tok-secret'];
const SNAPSHOT = `SELECT
  (SELECT pg_catalog.md5(pg_catalog.string_agg(t::text, ',' ORDER BY t::text)) FROM public.homeowner_upload_otp_challenges t) AS challenges,
  (SELECT pg_catalog.md5(pg_catalog.string_agg(t::text, ',' ORDER BY t::text)) FROM public.homeowner_upload_sessions t) AS sessions,
  (SELECT pg_catalog.md5(pg_catalog.string_agg(t::text, ',' ORDER BY t::text)) FROM public.homeowner_check_uploads t) AS uploads,
  (SELECT pg_catalog.md5(pg_catalog.string_agg(t::text, ',' ORDER BY t::text)) FROM public.homeowner_intro_requests t) AS intro_requests,
  (SELECT pg_catalog.md5(pg_catalog.string_agg(t::text, ',' ORDER BY t::text)) FROM public.profiles t) AS profiles,
  (SELECT pg_catalog.md5(pg_catalog.string_agg(t::text, ',' ORDER BY t::text)) FROM public.identity_accounts t) AS identity_accounts,
  (SELECT count(*) FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public') AS relations`;

test('PostgreSQL 16: the inspect is read-only, runs every statement, counts the window and prints no row values', {
  timeout: 180000, skip: pgSkipReason() || false,
}, async (t) => {
  let pg;
  try {
    pg = (await import('pg')).default;
  } catch {
    t.skip('pg module is not installed');
    return;
  }
  const server = startPg('pg-homeowner-upload-otp-', 62500);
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
        // What leaves the database: only the allowed columns, and no full address in any value.
        for (const row of result.rows || []) {
          for (const [key, value] of Object.entries(row)) {
            if (sql !== Q.searchPath && sql !== Q.statementTimeout && sql !== Q.lockTimeout && sql !== Q.timeZone) assert.ok(RETURNED.has(key), `${key} returned`);
            assert.doesNotMatch(String(value), FULL_EMAIL, `${key}=${value}`);
            assert.doesNotMatch(String(value), UUID_ANY, `${key}=${value}`);
          }
        }
        return result;
      };
      return c;
    };
    const run = async (argv) => {
      statements.length = 0;
      const before = (await su.query(SNAPSHOT)).rows[0];
      const { code, text } = await quiet(() => main(argv, {}, { root: ROOT, connect }));
      assert.equal(code, 0, text);
      assert.deepEqual((await su.query(SNAPSHOT)).rows[0], before, 'nothing changed');
      for (const sql of statements) assert.ok(INSPECT_STATEMENTS.includes(sql), sql);
      assert.equal(statements[0], 'BEGIN READ ONLY');
      assert.equal(statements.at(-1), 'ROLLBACK');
      for (const leak of [...PG_LEAKS, ID(1), ID(101), ID(201), ID(301)]) assert.ok(!text.includes(leak), `leaked ${leak}`);
      assert.doesNotMatch(text, UUID_ANY);
      assert.doesNotMatch(text, FULL_EMAIL);
      return JSON.parse(text).details;
    };

    const report = await run(ARGV);
    assert.deepEqual(statements, INSPECT_STATEMENTS, 'every statement ran once, in order');
    assert.equal(report.transaction_read_only, true);
    assert.equal(report.current_user, 'checksops_admin');
    assert.equal(report.server_major_version, 16);
    assert.deepEqual(report.row_security, Object.fromEntries([...INSPECT_TABLES].sort().map((x) => [x, false])));
    // [from, to): the 07:00:00 row is in, the 06:59:59 and 09:00:00 rows are out.
    assert.deepEqual(report.challenges, { read: true, challenges: 5, used: 2, unused: 3, with_lead: 2, with_contractor_profile: 3, distinct_emails: 3,
      first_created_at: '2026-12-07T07:00Z', last_created_at: '2026-12-07T08:30Z' });
    assert.deepEqual({ listed: report.emails.listed, truncated: report.emails.truncated }, { listed: 3, truncated: false });
    assert.deepEqual(report.emails.rows, [
      { n: 1, masked_email: 'x***@mailbox.test', challenges: 2, used: 1, first_created_at: '2026-12-07T07:00Z', last_created_at: '2026-12-07T08:19Z',
        any_lead: false, any_contractor_profile: true, used_with_lead: false, used_with_contractor_profile: false,
        challenges_before: 0, sessions_before: 0, sessions_in_window: 1, uploads_before: 0, uploads_in_window: 1,
        intro_requests_before: 0, intro_requests_in_window: 1, profile_exists: false, identity_account_exists: false,
        known_before_window_or_user: false, earlier_uploads_verify_could_show: 0 },
      { n: 2, masked_email: 'j***@example.com', challenges: 2, used: 1, first_created_at: '2026-12-07T07:58Z', last_created_at: '2026-12-07T08:13Z',
        any_lead: true, any_contractor_profile: true, used_with_lead: true, used_with_contractor_profile: true,
        challenges_before: 2, sessions_before: 1, sessions_in_window: 1, uploads_before: 23, uploads_in_window: 0,
        intro_requests_before: 1, intro_requests_in_window: 0, profile_exists: true, identity_account_exists: false,
        known_before_window_or_user: true, earlier_uploads_verify_could_show: 20 },
      // Stored with capitals and spaces: normalized as the Lambda does before it is ranked and masked.
      { n: 3, masked_email: 'b***@example.org', challenges: 1, used: 0, first_created_at: '2026-12-07T08:30Z', last_created_at: '2026-12-07T08:30Z',
        any_lead: false, any_contractor_profile: false, used_with_lead: false, used_with_contractor_profile: false,
        challenges_before: 0, sessions_before: 0, sessions_in_window: 0, uploads_before: 0, uploads_in_window: 0,
        intro_requests_before: 0, intro_requests_in_window: 0, profile_exists: false, identity_account_exists: true,
        known_before_window_or_user: true, earlier_uploads_verify_could_show: 0 },
    ]);
    assert.deepEqual(report.sessions, { read: true, sessions: 2, revoked: 1, distinct_emails: 2, with_lead: 1, with_contractor_profile: 1,
      from_challenged_emails: 2, first_created_at: '2026-12-07T08:01Z', last_created_at: '2026-12-07T08:13Z' });
    assert.deepEqual(report.uploads, { read: true, uploads: 3, rows: [
      { status: 'other', file_path_present: true, uploads: 1, first_created_at: '2026-12-07T08:46Z', last_created_at: '2026-12-07T08:46Z' },
      { status: 'uploaded', file_path_present: false, uploads: 1, first_created_at: '2026-12-07T08:45Z', last_created_at: '2026-12-07T08:45Z' },
      { status: 'uploaded', file_path_present: true, uploads: 1, first_created_at: '2026-12-07T08:18Z', last_created_at: '2026-12-07T08:18Z' },
    ] });
    assert.deepEqual(report.upload_links, { read: true, uploads: 3, with_lead: 0, with_contractor_profile: 3, contractor_profiles: 2, distinct_emails: 2, from_challenged_emails: 1 });
    assert.deepEqual(report.intro_requests, { read: true, intro_requests: 2, distinct_emails: 2, contractor_profiles: 2, from_challenged_emails: 1,
      first_created_at: '2026-12-07T08:05Z', last_created_at: '2026-12-07T08:40Z' });

    // A window with nothing in it: zero counts, no email entry.
    const quietDay = await run(['--inspect', '--from', '2026-12-01T00:00:00Z', '--to', '2026-12-02T00:00:00Z']);
    assert.deepEqual(quietDay.challenges, { read: true, challenges: 0, used: 0, unused: 0, with_lead: 0, with_contractor_profile: 0, distinct_emails: 0,
      first_created_at: null, last_created_at: null });
    assert.deepEqual(quietDay.emails.rows, []);
    assert.equal(quietDay.emails.truncated, false);
    assert.deepEqual(quietDay.uploads, { read: true, uploads: 0, rows: [] });
    assert.equal(quietDay.sessions.sessions, 0);
    assert.equal(quietDay.intro_requests.intro_requests, 0);

    // More distinct emails than the list holds: 50 listed in order of first challenge, the total still exact.
    await su.query(`INSERT INTO public.homeowner_upload_otp_challenges (id, email, code_hash, expires_at, created_at)
      SELECT gen_random_uuid(), 'probe' || n || '@bulk.test', 'deadbeefcafe-b' || n, ${EXP}, '2026-12-08T00:00:00Z'::timestamptz + (n || ' seconds')::interval
      FROM generate_series(1, 60) n`);
    const bulk = await run(['--inspect', '--from', '2026-12-08T00:00:00Z', '--to', '2026-12-08T01:00:00Z']);
    assert.equal(bulk.challenges.distinct_emails, 60);
    assert.deepEqual({ listed: bulk.emails.listed, truncated: bulk.emails.truncated, limit: bulk.emails.limit }, { listed: 50, truncated: true, limit: 50 });
    assert.deepEqual(bulk.emails.rows.map((x) => x.n), Array.from({ length: 50 }, (_, i) => i + 1));
    assert.ok(bulk.emails.rows.every((x) => x.masked_email === 'p***@bulk.test' && x.known_before_window_or_user === false));

    // Row-level security that filters this login (enabled, no policy, not the owner) is reported, with the partial counts it gives.
    await su.query('ALTER TABLE public.homeowner_upload_sessions ENABLE ROW LEVEL SECURITY');
    const filtered = await run(ARGV);
    assert.equal(filtered.row_security.homeowner_upload_sessions, true);
    assert.equal(filtered.row_security.homeowner_upload_otp_challenges, false);
    assert.equal(filtered.sessions.sessions, 0);
    assert.equal(filtered.challenges.challenges, 5);
    await su.query('ALTER TABLE public.homeowner_upload_sessions DISABLE ROW LEVEL SECURITY');

    // A column production might not have: the statements that read it are reported, the rest run.
    await su.query('ALTER TABLE public.homeowner_check_uploads DROP COLUMN homeowner_email');
    const partial = await run(ARGV);
    assert.deepEqual(partial.upload_links, { read: false, reason: 'columns_missing:homeowner_check_uploads.homeowner_email' });
    assert.deepEqual(partial.emails.history.emailUploads, { read: false, reason: 'columns_missing:homeowner_check_uploads.homeowner_email' });
    assert.deepEqual(partial.emails.history.emailIdentityAccounts, { read: true });
    assert.equal(partial.uploads.uploads, 3);
    assert.equal(partial.emails.rows[1].uploads_before, 'not_read');
    assert.equal(partial.emails.rows[1].sessions_before, 1);
    assert.ok(!statements.includes(Q.emailUploads) && !statements.includes(Q.uploadLinks));

    // A write inside the inspect's transaction is refused by PostgreSQL itself.
    const admin = await open('checksops_admin');
    try {
      await admin.query(Q.begin);
      await assert.rejects(admin.query('UPDATE public.homeowner_upload_sessions SET revoked_at = now()'), (e) => e.code === '25006');
      await admin.query(Q.rollback);
    } finally {
      await admin.end();
    }
  } finally {
    await su.end();
    server.stop();
  }
});
