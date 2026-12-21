/**
 * ClaimTitan sync job (aws/functions/api/claimtitan-sync.mjs, scheduled job 'claimtitan-sync'): sends the check-update
 * notes SQL 204 queues to the linked ClaimTitan claims. Design docs/CLAIMTITAN_PHASE_B_NOTES_DESIGN.md §5 and §7.
 * SQL 204's outbox, Secrets Manager and ClaimTitan are all faked here: no network, no database.
 *
 * The rules checked: off unless enabled and configured (then nothing is claimed); only direct scheduler invocations
 * run it; a note says only §5's fields; 2xx sent, 401 needs_reconnect and the connection stops, 403 failed, 404 the
 * link stale, 429 the connection waits; the token goes only into ClaimTitan's Authorization header and never into a
 * result; a run stops starting requests at its deadline.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import {
  CLAIMTITAN_MARK_STALE_SQL,
  CLAIMTITAN_NOTE_FINISH_SQL,
  CLAIMTITAN_NOTE_MILESTONES,
  CLAIMTITAN_NOTES_CLAIM_SQL,
  CLAIMTITAN_SYNC_JOB,
  buildClaimTitanNote,
  handleClaimTitanSyncJob,
  isClaimTitanSyncInvocation,
  runClaimTitanSync,
} from '../functions/api/claimtitan-sync.mjs';
import { CLAIMTITAN_ENVIRONMENTS, CLAIMTITAN_REFRESH_RESULT_SQL } from '../functions/api/claimtitan.mjs';

const read = (p) => readFileSync(new URL(`../../${p}`, import.meta.url), 'utf8');

const TENANT = '33333333-3333-4333-8333-333333333333';
const TENANT_B = '55555555-5555-4555-8555-555555555555';
const CONN = '66666666-6666-4666-8666-666666666666';
const CONN_B = '88888888-8888-4888-8888-888888888888';
const BASE = 'https://claimtitan.com/api/v1';
const TOKEN = '42|ct-token-abcdef0123456789';
const TOKEN_B = '43|ct-token-bbbbbbbbbbbbbbbb';
const config = CLAIMTITAN_ENVIRONMENTS.staging;
const SECRET = (tenant) => `checksops/staging/claimtitan-tenant/${tenant}`;

const note = (n, extra = {}) => ({
  note_id: `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`,
  tenant_id: TENANT, connection_id: CONN, team_id: '9', ct_claim_id: String(7000 + n), check_id: `check-${n}`,
  milestone: 'deposited', attempt: 1, queued_at: new Date('2026-12-20T15:30:00Z'),
  carrier_name: 'State Farm', check_number: '10482', amount: '12450.00', issue_date: '2026-12-02', ...extra,
});

/** SQL 204's claim and finish, and SQL 202's refresh_result and mark_stale, over an in-memory queue. */
const fakeDb = (queue) => {
  const db = { queue: queue.map((q) => ({ ...q })), finished: [], refresh: [], stale: [], claims: [] };
  db.query = async (sql, params = []) => {
    if (sql === CLAIMTITAN_NOTES_CLAIM_SQL) {
      db.claims.push(params[0]);
      return { rows: db.queue.splice(0, params[0]) };
    }
    if (sql === CLAIMTITAN_NOTE_FINISH_SQL) {
      const [id, sent, code, error, ctNoteId, retryAfter] = params;
      db.finished.push({ id, sent, code, error, ctNoteId, retryAfter });
      let status = 'pending';
      if (sent) status = 'sent';
      else if (code === 401) status = 'switched_off';
      else if (code === 403) status = 'failed';
      else if (code === 404) status = 'stale_link';
      return { rows: [{ status }] };
    }
    if (sql === CLAIMTITAN_REFRESH_RESULT_SQL) {
      db.refresh.push(params);
      return { rows: [{ status: 'needs_reconnect' }] };
    }
    if (sql === CLAIMTITAN_MARK_STALE_SQL) {
      db.stale.push(params);
      return { rows: [{ marked: true }] };
    }
    throw new Error(`unexpected query: ${sql}`);
  };
  return db;
};

const fakeSm = (values) => {
  const calls = [];
  return {
    calls,
    send: async (cmd) => {
      calls.push(cmd.input.SecretId);
      if (!(cmd.input.SecretId in values)) throw Object.assign(new Error('nf'), { name: 'ResourceNotFoundException' });
      const v = values[cmd.input.SecretId];
      if (v instanceof Error) throw v;
      return { SecretString: JSON.stringify(v) };
    },
  };
};
const secrets = () => ({
  [SECRET(TENANT)]: { token: TOKEN, team_id: 9, team_name: 'Acme Roofing' },
  [SECRET(TENANT_B)]: { token: TOKEN_B, team_id: 12, team_name: 'Bravo' },
});

const reply = (status, body, headers = {}) => ({
  ok: status >= 200 && status < 300, status, json: async () => body,
  headers: { get: (name) => headers[String(name).toLowerCase()] ?? null },
});
/** fetch answering by ct claim id; records method, path, headers and body. */
const fakeFetch = (answer) => {
  const requests = [];
  const fn = async (url, init = {}) => {
    const full = String(url);
    assert.ok(full.startsWith(BASE), full);
    const path = full.slice(BASE.length);
    requests.push({ method: init.method, path, headers: init.headers, body: JSON.parse(init.body) });
    const id = Number(path.split('/')[2]);
    return typeof answer === 'function' ? answer(id, requests.length) : answer;
  };
  fn.requests = requests;
  return fn;
};

const runWith = (queue, { fetch = fakeFetch(reply(201, { data: { id: 991 } })), sm = fakeSm(secrets()), deps = {}, ...opts } = {}) => {
  const db = fakeDb(queue);
  return runClaimTitanSync({ client: db, config, deps: { fetch, secretsManager: sm, ...deps }, ...opts }).then((summary) => ({ summary, db, fetch, sm }));
};

// ---------------------------------------------------------------- invocation and switches

test('only a direct EventBridge Scheduler invocation of claimtitan-sync is the job', () => {
  const good = { checksops_scheduler: 'eventbridge-scheduler', job: CLAIMTITAN_SYNC_JOB, rawPath: '/scheduled/claimtitan-sync' };
  assert.equal(isClaimTitanSyncInvocation(good), true);
  assert.equal(isClaimTitanSyncInvocation({ ...good, job: 'partner-webhook-send' }), false);
  assert.equal(isClaimTitanSyncInvocation({ ...good, rawPath: '/scheduled/push-send' }), false);
  for (const extra of [{ version: '2.0' }, { routeKey: 'POST /x' }, { headers: {} }, { body: '{}' }, { httpMethod: 'POST' }, { requestContext: { apiId: 'a' } }]) {
    assert.equal(isClaimTitanSyncInvocation({ ...good, ...extra }), false, JSON.stringify(extra));
  }
  assert.equal(isClaimTitanSyncInvocation(null), false);
  assert.equal(isClaimTitanSyncInvocation([good]), false);
});

test('index.mjs routes /scheduled/claimtitan-sync to the job only for its own invocation', () => {
  const index = read('aws/functions/api/index.mjs');
  assert.match(index, /if \(path === '\/scheduled\/claimtitan-sync'\) \{\n\s+const \{ handleClaimTitanSyncJob, isClaimTitanSyncInvocation \} = await import\('\.\/claimtitan-sync\.mjs'\);\n\s+if \(isClaimTitanSyncInvocation\(event\)\) \{/);
});

test('off unless AWS_CLAIMTITAN_SYNC_ENABLED is exactly true, and unconfigured without a ClaimTitan environment: nothing is claimed', async () => {
  let created = 0;
  const createClient = () => { created += 1; return fakeDb([note(1)]); };
  const event = { checksops_scheduler: 'eventbridge-scheduler', job: CLAIMTITAN_SYNC_JOB, rawPath: '/scheduled/claimtitan-sync' };
  for (const flag of [undefined, '', 'TRUE', '1', 'yes']) {
    const out = await handleClaimTitanSyncJob(event, { env: { AWS_CLAIMTITAN_SYNC_ENABLED: flag, CHECKSOPS_ENV: 'staging' }, createClient });
    assert.deepEqual([out.ok, out.statusCode, out.error, out.claimed, out.queueTouched], [false, 403, 'claimtitan_sync_disabled', 0, false], String(flag));
  }
  const unconfigured = await handleClaimTitanSyncJob(event, { env: { AWS_CLAIMTITAN_SYNC_ENABLED: 'true', CHECKSOPS_ENV: 'dev' }, createClient });
  assert.deepEqual([unconfigured.statusCode, unconfigured.error, unconfigured.queueTouched], [503, 'claimtitan_sync_not_configured', false]);
  assert.equal(created, 0);
});

test('enabled in production-prep, the job runs against the production ClaimTitan configuration', async () => {
  const db = fakeDb([]);
  const out = await handleClaimTitanSyncJob(
    { checksops_scheduler: 'eventbridge-scheduler', job: CLAIMTITAN_SYNC_JOB, rawPath: '/scheduled/claimtitan-sync' },
    { env: { AWS_CLAIMTITAN_SYNC_ENABLED: 'true', CHECKSOPS_ENV: 'production-prep' }, createClient: () => db },
  );
  assert.deepEqual([out.ok, out.environment, out.claimed], [true, 'production', 0]);
});

// ---------------------------------------------------------------- the note (§5)

test('a note says carrier, number, amount, check date and the milestone with its date, as a Billing note', () => {
  assert.deepEqual(buildClaimTitanNote(note(1)), {
    title: 'ChecksOps: check 10482 deposited',
    description: 'State Farm check 10482 for $12,450.00, dated 2026-12-02.\nDeposited 2026-12-20 in ChecksOps.\n(Automatic note from ChecksOps. Questions: ask your office\'s ChecksOps users.)',
    flags: '2',
  });
  // The milestone date is ChecksOps' business day (America/New_York): 03:30Z on the 21st is still the 20th.
  assert.match(buildClaimTitanNote(note(1, { queued_at: '2026-12-21T03:30:00Z' })).description, /Deposited 2026-12-20 in ChecksOps/);
});

test('without a check number the title says the amount, and without either, a check', () => {
  assert.equal(buildClaimTitanNote(note(1, { check_number: null })).title, 'ChecksOps: a check for $12,450.00 deposited');
  assert.equal(buildClaimTitanNote(note(1, { check_number: '  ', amount: null })).title, 'ChecksOps: a check deposited');
  const bare = buildClaimTitanNote(note(1, { check_number: null, amount: null, carrier_name: null, issue_date: null }));
  assert.match(bare.description, /^A check\.\nDeposited 2026-12-20 in ChecksOps\./);
});

test('every milestone has its title words; an unknown milestone makes no note', () => {
  assert.deepEqual(Object.keys(CLAIMTITAN_NOTE_MILESTONES), [
    'received', 'signatures_requested', 'approved_for_deposit', 'branch_deposit_required', 'loss_draft',
    'reissue_requested', 'voided', 'deposited', 'funds_released',
  ]);
  const titles = Object.keys(CLAIMTITAN_NOTE_MILESTONES).map((m) => buildClaimTitanNote(note(1, { milestone: m })).title);
  assert.deepEqual(titles, [
    'ChecksOps: check 10482 received', 'ChecksOps: check 10482 out for signatures', 'ChecksOps: check 10482 approved for deposit',
    'ChecksOps: check 10482 needs a branch deposit', 'ChecksOps: check 10482 needs the mortgage company (loss draft)',
    'ChecksOps: check 10482 reissue requested', 'ChecksOps: check 10482 voided', 'ChecksOps: check 10482 deposited',
    'ChecksOps: check 10482 funds released',
  ]);
  assert.equal(buildClaimTitanNote(note(1, { milestone: 'needs_review' })), null);
  // The SQL 204 milestone list is the same nine.
  const sql = read('aws/workflows/sql/204_claimtitan_note_outbox.sql');
  for (const m of Object.keys(CLAIMTITAN_NOTE_MILESTONES)) assert.ok(sql.includes(`'${m}'`), m);
});

test('a note is plain text within 1,000 characters: control characters and newlines in check fields are flattened', () => {
  const out = buildClaimTitanNote(note(1, { carrier_name: 'Evil\nCarrier\u0000\u2028Co', check_number: '12\r\n34' }));
  assert.equal(out.title, 'ChecksOps: check 12 34 deposited');
  assert.equal(out.description.split('\n').length, 3);
  assert.match(out.description, /^Evil Carrier Co check 12 34 /);
  const long = buildClaimTitanNote(note(1, { carrier_name: 'x'.repeat(5000) }));
  assert.ok(long.description.length <= 1000);
});

test('a note never carries payee, loan, bank, signer or image fields, even when a row has them', () => {
  const out = JSON.stringify(buildClaimTitanNote(note(1, {
    payee_names: 'Pat Lee', loan_number: 'LN-1', account_number: '000123', routing_number: '011000015',
    signer_email: 'pat@example.com', image_url: 'https://s3/x.png',
  })));
  for (const leaked of ['Pat Lee', 'LN-1', '000123', '011000015', 'pat@example.com', 'https://']) assert.ok(!out.includes(leaked), leaked);
});

// ---------------------------------------------------------------- sending (§7)

test('a run posts each note to its ClaimTitan claim as the connected team, records sent with ClaimTitan\'s note id, and returns no token', async () => {
  const { summary, db, fetch, sm } = await runWith([note(1), note(2, { tenant_id: TENANT_B, connection_id: CONN_B, team_id: '12' })]);
  assert.deepEqual([summary.claimed, summary.sent, summary.retry, summary.closed], [2, 2, 0, 0]);
  assert.deepEqual(fetch.requests.map((r) => [r.method, r.path, r.headers.authorization, r.headers['x-claimtitan-team-id']]), [
    ['POST', '/claims/7001/notes', `Bearer ${TOKEN}`, '9'],
    ['POST', '/claims/7002/notes', `Bearer ${TOKEN_B}`, '12'],
  ]);
  assert.deepEqual(fetch.requests[0].body, buildClaimTitanNote(note(1)));
  assert.deepEqual(db.finished.map((f) => [f.sent, f.code, f.error, f.ctNoteId]), [[true, 201, null, 991], [true, 201, null, 991]]);
  assert.deepEqual(sm.calls, [SECRET(TENANT), SECRET(TENANT_B)]);
  assert.doesNotMatch(JSON.stringify(summary), /ct-token|State Farm|10482/);
});

test('a connection\'s secret is read once per run, however many of its notes are sent', async () => {
  const { sm, summary } = await runWith([note(1), note(2), note(3)]);
  assert.equal(summary.sent, 3);
  assert.deepEqual(sm.calls, [SECRET(TENANT)]);
});

test('401 marks the connection needs_reconnect, closes the note, and sends none of that connection\'s other notes', async () => {
  const fetch = fakeFetch((id) => (id === 7001 ? reply(401, { message: 'Unauthenticated.' }) : reply(201, { data: { id: 5 } })));
  const { summary, db } = await runWith([note(1), note(2), note(3, { tenant_id: TENANT_B, connection_id: CONN_B, team_id: '12' })], { fetch });
  assert.deepEqual(fetch.requests.map((r) => r.path), ['/claims/7001/notes', '/claims/7003/notes']);
  assert.deepEqual(db.refresh, [[CONN, 'unauthorized', null, 'claimtitan_unauthorized']]);
  assert.deepEqual(db.finished.map((f) => [f.sent, f.code, f.error]), [
    [false, 401, 'claimtitan_unauthorized'],
    [false, null, 'connection_needs_reconnect'],
    [true, 201, null],
  ]);
  assert.equal(summary.sent, 1);
});

test('403 fails the note at once; 404 marks the link stale and closes the note; other notes still go', async () => {
  const fetch = fakeFetch((id) => ({ 7001: reply(403, {}), 7002: reply(404, {}) }[id] || reply(200, { data: { id: 7 } })));
  const { db, summary } = await runWith([note(1), note(2), note(3)], { fetch });
  assert.deepEqual(db.finished.map((f) => [f.sent, f.code, f.error]), [
    [false, 403, 'claimtitan_no_note_permission'],
    [false, 404, 'ct_claim_not_found'],
    [true, 200, null],
  ]);
  assert.deepEqual(db.stale, [[CONN, '7002']]);
  assert.deepEqual([summary.sent, summary.closed], [1, 2]);
});

test('429 stops that connection for the run: its notes wait for Retry-After (60 to 3600 seconds), not sent', async () => {
  const fetch = fakeFetch(() => reply(429, {}, { 'retry-after': '120' }));
  const { db, summary } = await runWith([note(1), note(2)], { fetch });
  assert.equal(fetch.requests.length, 1);
  assert.deepEqual(db.finished.map((f) => [f.code, f.error, f.retryAfter]), [[429, 'claimtitan_rate_limited', 120], [429, 'claimtitan_rate_limited', 120]]);
  assert.equal(summary.retry, 2);
  const low = await runWith([note(1)], { fetch: fakeFetch(() => reply(429, {}, { 'retry-after': '5' })) });
  assert.equal(low.db.finished[0].retryAfter, 60);
  const high = await runWith([note(1)], { fetch: fakeFetch(() => reply(429, {}, { 'retry-after': '99999' })) });
  assert.equal(high.db.finished[0].retryAfter, 3600);
});

test('5xx and an unreachable ClaimTitan are retried by SQL 204\'s schedule, with only a code recorded', async () => {
  const fetch = fakeFetch((id) => {
    if (id === 7001) return reply(502, { error: 'secret-ish body text' });
    throw new Error('ECONNRESET');
  });
  const { db } = await runWith([note(1), note(2)], { fetch });
  assert.deepEqual(db.finished.map((f) => [f.code, f.error]), [[502, 'http_502'], [null, 'claimtitan_unreachable']]);
  assert.doesNotMatch(JSON.stringify(db.finished), /secret-ish/);
});

test('no saved sign-in for the team marks the connection needs_reconnect and sends nothing for it; an unreadable secret is retried', async () => {
  const sm = fakeSm({ [SECRET(TENANT)]: { disconnected_at: 'x' }, [SECRET(TENANT_B)]: new Error('throttled') });
  const fetch = fakeFetch(reply(201, {}));
  const { db } = await runWith([note(1), note(2), note(3, { tenant_id: TENANT_B, connection_id: CONN_B, team_id: '12' })], { sm, fetch });
  assert.equal(fetch.requests.length, 0);
  assert.deepEqual(db.refresh, [[CONN, 'unauthorized', null, 'claimtitan_token_missing']]);
  assert.deepEqual(db.finished.map((f) => [f.code, f.error]), [[null, 'claimtitan_token_missing'], [null, 'claimtitan_token_missing'], [null, 'secret_unreadable']]);
  // A token saved for another team is not used for this connection's team.
  const wrongTeam = await runWith([note(1)], { sm: fakeSm({ [SECRET(TENANT)]: { token: TOKEN, team_id: 12 } }), fetch: fakeFetch(reply(201, {})) });
  assert.equal(wrongTeam.fetch.requests.length, 0);
  assert.equal(wrongTeam.db.finished[0].error, 'claimtitan_token_missing');
});

test('claims in small batches up to the run\'s limit, and starts no request after the deadline', async () => {
  const many = Array.from({ length: 30 }, (_, i) => note(i + 1));
  const { db, summary } = await runWith(many, { limit: 25, batch: 10 });
  assert.deepEqual(db.claims, [10, 10, 5]);
  assert.equal(summary.sent, 25);

  let t = 0;
  const clock = () => t;
  const fetch = fakeFetch(() => { t += 10_000; return reply(201, {}); });
  const late = await runWith([note(1), note(2), note(3)], { fetch, deadlineMs: 15_000, deps: { now: clock } });
  assert.equal(fetch.requests.length, 2);
  assert.deepEqual(late.db.finished.map((f) => f.error), [null, null, 'not_attempted']);
  assert.equal(late.summary.stopped, 'deadline');
});

test('the job calls SQL 204\'s claim and finish and SQL 202\'s mark_stale with their exact signatures', () => {
  const sql204 = read('aws/workflows/sql/204_claimtitan_note_outbox.sql');
  assert.match(sql204, /FUNCTION public\.aws_claimtitan_notes_claim\(p_limit integer\)\nRETURNS TABLE \(\n  note_id uuid, tenant_id uuid, connection_id uuid, team_id bigint, ct_claim_id bigint, check_id uuid,\n  milestone text, attempt integer, queued_at timestamptz,\n  carrier_name text, check_number text, amount numeric, issue_date date\n\)/);
  assert.match(sql204, /FUNCTION public\.aws_claimtitan_note_finish\(\n  p_id uuid,\n  p_sent boolean,\n  p_status_code integer,\n  p_error text,\n  p_ct_note_id bigint,\n  p_retry_after_seconds integer\n\)/);
  assert.equal(CLAIMTITAN_NOTE_FINISH_SQL, 'SELECT public.aws_claimtitan_note_finish($1::uuid, $2::boolean, $3::integer, $4::text, $5::bigint, $6::integer) AS status');
  const sql202 = read('aws/workflows/sql/202_claimtitan_connections.sql');
  assert.match(sql202, /FUNCTION public\.aws_claimtitan_claim_link_mark_stale\(\n  p_connection_id uuid,\n  p_ct_claim_id bigint\n\)/);
  assert.equal(CLAIMTITAN_MARK_STALE_SQL, 'SELECT public.aws_claimtitan_claim_link_mark_stale($1::uuid, $2::bigint) AS marked');
});

test('the staging schedule (aws/staging/claimtitan-sync-schedule.yaml) sends an event the job accepts', () => {
  const event = JSON.parse(read('aws/staging/claimtitan-sync-schedule.yaml').match(/^\s+Input: '(\{.*\})'$/m)[1]);
  assert.equal(isClaimTitanSyncInvocation(event), true);
  assert.deepEqual(event, { checksops_scheduler: 'eventbridge-scheduler', job: CLAIMTITAN_SYNC_JOB, rawPath: '/scheduled/claimtitan-sync' });
  assert.equal(CLAIMTITAN_SYNC_JOB, 'claimtitan-sync');
});

test('the production schedule (aws/production/claimtitan-sync-schedule.yaml) sends the same event as staging', () => {
  const input = (rel) => JSON.parse(read(rel).match(/^\s+Input: '(\{.*\})'$/m)[1]);
  const event = input('aws/production/claimtitan-sync-schedule.yaml');
  assert.equal(isClaimTitanSyncInvocation(event), true);
  assert.deepEqual(event, input('aws/staging/claimtitan-sync-schedule.yaml'));
});
