/**
 * ClaimTitan claim refresh (slice 1), the second step of the claimtitan-sync job (aws/functions/api/claimtitan-sync.mjs,
 * runClaimTitanRefresh). Design docs/CLAIMTITAN_CLAIM_REFRESH_DESIGN.md §3 (the job) and §4 (matching), decisions R1-R3.
 * SQL 205's reads, SQL 202's link_record and refresh_result, Secrets Manager and ClaimTitan are all faked here: no
 * network, no database.
 *
 * The rules checked: off unless AWS_CLAIMTITAN_REFRESH_ENABLED is exactly 'true', and independent of the notes switch;
 * the change scan reads newest first until the cursor and links only an exact, unique claim-number match, as the
 * Import button does; existing links (manual or not) are never written again; the open-claims catch-up runs only when
 * SQL 205 asks for it (or a never-refreshed connection or a backlog); the cursor moves only with a finished run; 401
 * needs_reconnect, 403 and other errors recorded, 429 stops the connection with nothing recorded; at most 20 requests
 * per connection, less its notes; nothing after the deadline; the token only in ClaimTitan's Authorization header.
 *
 * Slice 2 (design §5, SQL 207), at the end: field updates are off unless AWS_CLAIMTITAN_FIELD_UPDATES_ENABLED is exactly
 * 'true' (and the refresh is on); ClaimTitan's claim is mapped to SQL 207's fields only (R4, R5), a missing or unusable
 * value left out; a linked claim the change scan reads goes through aws_claimtitan_claim_refresh_apply with its
 * updated_at, a stale link and a claim linked in the same run do not, nor do the catch-up's reads; SQL 207's answers are
 * counted, a refused value (22023) is skipped, any other database error is refresh_failed; at most 100 per connection;
 * no extra ClaimTitan request; no field value in a result.
 *
 * The run's log line (2026-12-23, after the owner's staging address test did not update and nothing showed why): each
 * run writes one line of counts and outcome codes, from an allow-list (claimTitanSyncLogLine), including how many claims
 * the change scan read and, per mapped field name, how many linked claims' list rows carried it. Never a value.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import {
  CLAIMTITAN_NOTE_FINISH_SQL,
  CLAIMTITAN_NOTES_CLAIM_SQL,
  CLAIMTITAN_REFRESH_CANDIDATES_SQL,
  CLAIMTITAN_REFRESH_CONNECTIONS_SQL,
  CLAIMTITAN_REFRESH_REQUEST_BUDGET,
  CLAIMTITAN_FIELD_UPDATES_PER_CONNECTION,
  CLAIMTITAN_REFRESH_APPLY_SQL,
  CLAIMTITAN_SYNC_JOB,
  claimTitanFieldUpdatesEnabled,
  claimTitanRefreshEnabled,
  claimTitanRefreshFields,
  claimTitanSyncLogLine,
  handleClaimTitanSyncJob,
  runClaimTitanRefresh,
} from '../functions/api/claimtitan-sync.mjs';
import {
  CLAIMTITAN_ENVIRONMENTS,
  CLAIMTITAN_LINK_RECORD_SQL,
  CLAIMTITAN_REFRESH_RESULT_SQL,
  normalizeClaimNumber,
} from '../functions/api/claimtitan.mjs';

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
const claimId = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const EVENT = { checksops_scheduler: 'eventbridge-scheduler', job: CLAIMTITAN_SYNC_JOB, rawPath: '/scheduled/claimtitan-sync' };

const connection = (extra = {}) => ({
  connection_id: CONN, tenant_id: TENANT, team_id: '9',
  refresh_cursor: new Date('2026-12-20T00:00:00Z'), last_refresh_at: new Date('2026-12-21T10:00:00Z'), catch_up: false,
  ...extra,
});
const connectionB = (extra = {}) => connection({ connection_id: CONN_B, tenant_id: TENANT_B, team_id: '12', ...extra });

/** A ClaimTitan claim as GET /claims returns it. */
const ctClaim = (id, number, updatedAt, extra = {}) => ({
  id, claim_number: number, status: 'active', updated_at: updatedAt,
  policyholder: { first_name: 'Pat', last_name: 'Lee' }, address: { city: 'Tampa', state: 'FL' }, ...extra,
});

/**
 * SQL 205's two reads and SQL 202's link_record and refresh_result over in-memory state:
 * connections (rows SQL 205 returns), links and company claims per connection id.
 */
const fakeDb = ({ connections = [connection()], links = {}, companyClaims = {}, linkError = null, notes = [], apply = null } = {}) => {
  const db = {
    linked: [], results: [], candidateReads: [], connectionReads: [], claimed: [], finished: [], applied: [],
    links: Object.fromEntries(Object.entries(links).map(([k, v]) => [k, v.map((l) => ({ ...l }))])),
    active: new Set(connections.map((c) => String(c.connection_id))),
    notes: notes.map((n) => ({ ...n })),
  };
  db.query = async (sql, params = []) => {
    if (sql === CLAIMTITAN_REFRESH_CONNECTIONS_SQL) {
      db.connectionReads.push(params[0]);
      return { rows: connections.slice(0, params[0]) };
    }
    if (sql === CLAIMTITAN_REFRESH_CANDIDATES_SQL) {
      const [connectionId, numbers] = params;
      db.candidateReads.push([connectionId, numbers]);
      if (!db.active.has(connectionId)) return { rows: [{ result: null }] };
      const wanted = new Set(numbers);
      const candidates = (companyClaims[connectionId] || [])
        .map((c) => ({ id: c.id, claim_number: c.claim_number, normalized: normalizeClaimNumber(c.claim_number) }))
        .filter((c) => wanted.has(c.normalized));
      return { rows: [{ result: { links: db.links[connectionId] || [], candidates } }] };
    }
    if (sql === CLAIMTITAN_LINK_RECORD_SQL) {
      if (linkError) {
        const error = linkError(params);
        if (error) throw error;
      }
      db.linked.push(params);
      (db.links[params[0]] ||= []).push({ ct_claim_id: String(params[1]), claim_id: params[2], match_method: params[3], stale: false });
      return { rows: [{ result: { created: true } }] };
    }
    if (sql === CLAIMTITAN_REFRESH_RESULT_SQL) {
      db.results.push(params);
      if (params[1] === 'unauthorized') db.active.delete(params[0]);
      return { rows: [{ status: params[1] === 'unauthorized' ? 'needs_reconnect' : 'active' }] };
    }
    if (sql === CLAIMTITAN_REFRESH_APPLY_SQL) {
      db.applied.push(params);
      const answer = apply ? apply(params) : { status: 'updated', changed: Object.keys(JSON.parse(params[3])) };
      if (answer instanceof Error) throw answer;
      return { rows: [{ result: answer }] };
    }
    if (sql === CLAIMTITAN_NOTES_CLAIM_SQL) {
      db.claimed.push(params[0]);
      return { rows: db.notes.splice(0, params[0]) };
    }
    if (sql === CLAIMTITAN_NOTE_FINISH_SQL) {
      db.finished.push(params);
      return { rows: [{ status: params[1] ? 'sent' : 'pending' }] };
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

/**
 * A ClaimTitan with claims per team: GET /claims sorted by -updated_at, filter[status], page and per_page, with
 * meta.last_page. override(request) may answer instead (a status, a network failure).
 */
const fakeClaimTitan = (teams, override = null) => {
  const requests = [];
  const fn = async (url, init = {}) => {
    const full = String(url);
    assert.ok(full.startsWith(BASE), full);
    const parsed = new URL(full);
    const request = {
      method: init.method || 'GET', path: parsed.pathname.replace('/api/v1', ''), query: Object.fromEntries(parsed.searchParams),
      headers: init.headers, team: Number(init.headers?.['x-claimtitan-team-id']),
    };
    requests.push(request);
    if (override) {
      const answer = override(request, requests.length);
      if (answer instanceof Error) throw answer;
      if (answer) return answer;
    }
    assert.equal(request.path, '/claims');
    assert.equal(request.query.sort, '-updated_at');
    let rows = [...(teams[request.team] || [])].sort((a, b) => Date.parse(b.updated_at) - Date.parse(a.updated_at));
    if (request.query['filter[status]']) rows = rows.filter((r) => r.status === request.query['filter[status]']);
    const perPage = Number(request.query.per_page);
    const page = Number(request.query.page);
    const lastPage = Math.max(1, Math.ceil(rows.length / perPage));
    return reply(200, { data: rows.slice((page - 1) * perPage, page * perPage), meta: { last_page: lastPage } });
  };
  fn.requests = requests;
  return fn;
};

const refreshWith = async (dbState, teams, { override = null, sm = fakeSm(secrets()), deps = {}, ...opts } = {}) => {
  const db = fakeDb(dbState);
  const fetch = fakeClaimTitan(teams, override);
  const summary = await runClaimTitanRefresh({ client: db, config, deps: { fetch, secretsManager: sm, ...deps }, ...opts });
  return { summary, db, fetch, sm };
};

// ---------------------------------------------------------------- switches

test('refresh is off unless AWS_CLAIMTITAN_REFRESH_ENABLED is exactly true, and either switch works alone (R1)', async () => {
  for (const flag of [undefined, '', 'TRUE', '1', 'yes']) {
    assert.equal(claimTitanRefreshEnabled({ AWS_CLAIMTITAN_REFRESH_ENABLED: flag }), false, String(flag));
  }
  assert.equal(claimTitanRefreshEnabled({ AWS_CLAIMTITAN_REFRESH_ENABLED: 'true' }), true);

  // Both off: nothing is read.
  let created = 0;
  const off = await handleClaimTitanSyncJob(EVENT, { env: { CHECKSOPS_ENV: 'staging' }, createClient: () => { created += 1; return fakeDb(); } });
  assert.deepEqual([off.ok, off.statusCode, off.error, created], [false, 403, 'claimtitan_sync_disabled', 0]);

  // Notes on, refresh off: no refresh read, no ClaimTitan claims request.
  const notesOnly = fakeDb();
  const fetchA = fakeClaimTitan({ 9: [] });
  const outA = await handleClaimTitanSyncJob(EVENT, {
    env: { AWS_CLAIMTITAN_SYNC_ENABLED: 'true', CHECKSOPS_ENV: 'staging' }, createClient: () => notesOnly, fetch: fetchA, secretsManager: fakeSm(secrets()),
  });
  assert.equal(outA.ok, true);
  assert.equal(outA.refresh, undefined);
  assert.deepEqual([notesOnly.claimed, notesOnly.connectionReads, fetchA.requests.length], [[10], [], 0]);

  // Refresh on, notes off: the outbox is not claimed; the refresh runs.
  const refreshOnly = fakeDb();
  const fetchB = fakeClaimTitan({ 9: [] });
  const outB = await handleClaimTitanSyncJob(EVENT, {
    env: { AWS_CLAIMTITAN_REFRESH_ENABLED: 'true', CHECKSOPS_ENV: 'staging' }, createClient: () => refreshOnly, fetch: fetchB, secretsManager: fakeSm(secrets()),
  });
  assert.deepEqual([outB.ok, outB.queueTouched, outB.claimed, outB.notes], [true, false, 0, 'off']);
  assert.deepEqual(refreshOnly.claimed, []);
  assert.deepEqual(refreshOnly.connectionReads, [10]);
  assert.equal(outB.refresh.refreshed, 1);
  assert.equal(outB.environment, 'staging');

  // Unconfigured environment: nothing is read.
  const unconfigured = await handleClaimTitanSyncJob(EVENT, { env: { AWS_CLAIMTITAN_REFRESH_ENABLED: 'true', CHECKSOPS_ENV: 'dev' }, createClient: () => { created += 1; return fakeDb(); } });
  assert.deepEqual([unconfigured.statusCode, unconfigured.error, created], [503, 'claimtitan_sync_not_configured', 0]);
});

// ---------------------------------------------------------------- change scan and matching (§3 step 1, §4)

test('the change scan links an exact, unique claim-number match as the Import button does, and moves the cursor to the newest claim', async () => {
  const teams = {
    9: [
      ctClaim(501, 'HO-12 345', '2026-12-21T09:00:00Z'),
      ctClaim(502, 'NOPE-1', '2026-12-21T08:00:00Z'),
      ctClaim(503, 'ho12345', '2026-12-19T00:00:00Z'), // before the cursor: not read by the change scan
    ],
  };
  const { db, summary, fetch } = await refreshWith({ companyClaims: { [CONN]: [{ id: claimId(1), claim_number: 'ho-12345' }] } }, teams);
  assert.deepEqual(db.linked, [[CONN, 501, claimId(1), 'matched_claim_number', '2026-12-21T09:00:00.000Z', null]]);
  assert.deepEqual(db.results, [[CONN, 'ok', '2026-12-21T09:00:00.000Z', null]]);
  assert.equal(fetch.requests.length, 1);
  assert.deepEqual(fetch.requests[0].query, { sort: '-updated_at', per_page: '100', page: '1' });
  assert.deepEqual(db.candidateReads, [[CONN, ['ho12345', 'nope1']]]);
  assert.deepEqual(
    [summary.connections, summary.refreshed, summary.requests, summary.linked, summary.in_claimtitan_only, summary.outcomes],
    [1, 1, 1, 1, 1, { ok: 1 }],
  );
});

test('existing links are never written again, a manual link is never replaced, and anything not unique waits for review', async () => {
  const teams = {
    9: [
      ctClaim(601, 'A-1', '2026-12-21T09:00:00Z'), // already linked (manual)
      ctClaim(602, 'B-2', '2026-12-21T08:59:00Z'), // two company claims share the number
      ctClaim(603, null, '2026-12-21T08:58:00Z'), // no claim number
      ctClaim(604, 'C-3', '2026-12-21T08:57:00Z'), // its only match is linked to another ClaimTitan claim (601)
      ctClaim(605, 'D-4', '2026-12-21T08:56:00Z'), // two ClaimTitan claims want the same company claim
      ctClaim(606, 'd 4', '2026-12-21T08:55:00Z'),
    ],
  };
  const { db, summary } = await refreshWith({
    links: { [CONN]: [{ ct_claim_id: '601', claim_id: claimId(1), match_method: 'manual', stale: false }] },
    companyClaims: {
      [CONN]: [
        { id: claimId(1), claim_number: 'C-3' }, { id: claimId(2), claim_number: 'B-2' }, { id: claimId(3), claim_number: 'b2' },
        { id: claimId(4), claim_number: 'D4' }, { id: claimId(5), claim_number: 'A-1' },
      ],
    },
  }, teams);
  assert.deepEqual(db.linked, []);
  assert.equal(summary.needs_review, 5);
  assert.equal(summary.linked, 0);
  assert.deepEqual(db.results, [[CONN, 'ok', '2026-12-21T09:00:00.000Z', null]]);
});

test('the change scan reads page after page until a claim at or before the cursor, and only then', async () => {
  const many = Array.from({ length: 250 }, (_, i) => ctClaim(1000 + i, `N-${i}`, new Date(Date.parse('2026-12-21T09:00:00Z') - i * 60_000).toISOString()));
  // Claims 0..209 are after the cursor; the cursor is claim 210's time.
  const cursor = many[210].updated_at;
  const { fetch, db, summary } = await refreshWith({ connections: [connection({ refresh_cursor: cursor })] }, { 9: many });
  assert.deepEqual(fetch.requests.map((r) => r.query.page), ['1', '2', '3']);
  assert.equal(summary.in_claimtitan_only, 210);
  assert.deepEqual(db.results, [[CONN, 'ok', '2026-12-21T09:00:00.000Z', null]]);
});

test('a backlog of more than five changed pages moves the cursor and reads the open claims instead of stalling', async () => {
  const many = Array.from({ length: 650 }, (_, i) => ctClaim(2000 + i, `M-${i}`, new Date(Date.parse('2026-12-21T09:00:00Z') - i * 60_000).toISOString(),
    { status: i % 2 ? 'active' : 'closed' }));
  const { fetch, db, summary } = await refreshWith({ connections: [connection({ refresh_cursor: '2026-11-01T00:00:00Z' })] }, { 9: many });
  const scan = fetch.requests.filter((r) => !r.query['filter[status]']);
  const open = fetch.requests.filter((r) => r.query['filter[status]'] === 'active');
  assert.deepEqual(scan.map((r) => r.query.page), ['1', '2', '3', '4', '5']);
  assert.deepEqual(open.map((r) => r.query.page), ['1', '2', '3', '4']);
  assert.equal(summary.outcomes.backlog, 1);
  assert.deepEqual(db.results, [[CONN, 'ok', '2026-12-21T09:00:00.000Z', null]]);
  // Claims the scan already matched are not matched again by the catch-up.
  const numbersRead = db.candidateReads.flatMap(([, numbers]) => numbers);
  assert.equal(numbersRead.length, new Set(numbersRead).size);
});

// ---------------------------------------------------------------- catch-up (§3 step 2, R3)

test('a quiet company costs one request: the open claims are read only when SQL 205 asks for the catch-up', async () => {
  const quiet = await refreshWith({}, { 9: [ctClaim(701, 'OLD-1', '2026-06-01T00:00:00Z')] });
  assert.equal(quiet.fetch.requests.length, 1);
  assert.deepEqual(quiet.db.results, [[CONN, 'ok', null, null]]);

  // A claim created by a check upload matches a ClaimTitan claim unchanged for months: the catch-up links it.
  const teams = { 9: [ctClaim(701, 'OLD-1', '2026-06-01T00:00:00Z'), ctClaim(702, 'GONE', '2026-05-01T00:00:00Z', { status: 'closed' })] };
  const { fetch, db } = await refreshWith({
    connections: [connection({ catch_up: true })], companyClaims: { [CONN]: [{ id: claimId(7), claim_number: 'old 1' }] },
  }, teams);
  assert.deepEqual(fetch.requests.map((r) => r.query), [
    { sort: '-updated_at', per_page: '100', page: '1' },
    { 'filter[status]': 'active', sort: '-updated_at', per_page: '100', page: '1' },
  ]);
  assert.deepEqual(db.linked, [[CONN, 701, claimId(7), 'matched_claim_number', '2026-06-01T00:00:00.000Z', null]]);
  assert.deepEqual(db.results, [[CONN, 'ok', null, null]]);
});

test('a never-refreshed connection reads one change page to start its cursor, then the open claims', async () => {
  const teams = { 9: Array.from({ length: 150 }, (_, i) => ctClaim(3000 + i, `F-${i}`, new Date(Date.parse('2026-12-21T09:00:00Z') - i * 60_000).toISOString())) };
  const { fetch, db } = await refreshWith({
    connections: [connection({ refresh_cursor: null, last_refresh_at: null, catch_up: true })],
    companyClaims: { [CONN]: [{ id: claimId(9), claim_number: 'F-149' }] },
  }, teams);
  assert.deepEqual(fetch.requests.map((r) => [r.query['filter[status]'] ?? 'scan', r.query.page]), [['scan', '1'], ['active', '1'], ['active', '2']]);
  assert.deepEqual(db.linked.map((l) => [l[1], l[2]]), [[3149, claimId(9)]]);
  assert.deepEqual(db.results, [[CONN, 'ok', '2026-12-21T09:00:00.000Z', null]]);
});

// ---------------------------------------------------------------- ClaimTitan's answers (§3 step 3)

test('429 stops that connection for the run with nothing recorded; the next connection still runs', async () => {
  const teams = { 9: [ctClaim(801, 'X-1', '2026-12-21T09:00:00Z')], 12: [ctClaim(901, 'Y-1', '2026-12-21T09:00:00Z')] };
  const override = (r) => (r.team === 9 ? reply(429, {}, { 'retry-after': '30' }) : null);
  const { db, summary } = await refreshWith({ connections: [connection(), connectionB()] }, teams, { override });
  assert.deepEqual(db.results, [[CONN_B, 'ok', '2026-12-21T09:00:00.000Z', null]]);
  assert.deepEqual(summary.outcomes, { rate_limited: 1, ok: 1 });
  assert.equal(summary.refreshed, 1);
});

test('401 marks the connection needs_reconnect; 403, other statuses and an unreachable ClaimTitan are recorded as errors', async () => {
  const cases = [
    [() => reply(401, {}), [CONN, 'unauthorized', null, 'claimtitan_unauthorized']],
    [() => reply(403, {}), [CONN, 'error', null, 'claimtitan_no_permission']],
    [() => reply(503, {}), [CONN, 'error', null, 'http_503']],
    [() => new TypeError('fetch failed'), [CONN, 'error', null, 'claimtitan_unreachable']],
  ];
  for (const [override, expected] of cases) {
    const { db, fetch } = await refreshWith({ connections: [connection({ catch_up: true })] }, { 9: [] }, { override });
    assert.equal(fetch.requests.length, 1, expected[3]);
    assert.deepEqual(db.results, [expected]);
    assert.deepEqual(db.linked, []);
  }
  // A 401 in the catch-up, after a good change scan: the cursor is not moved.
  const late = await refreshWith({ connections: [connection({ catch_up: true })] }, { 9: [ctClaim(1, 'Q', '2026-12-21T09:00:00Z')] },
    { override: (r) => (r.query['filter[status]'] ? reply(401, {}) : null) });
  assert.deepEqual(late.db.results, [[CONN, 'unauthorized', null, 'claimtitan_unauthorized']]);
});

test('no saved sign-in marks the connection needs_reconnect without a request; an unreadable secret records nothing', async () => {
  const sm = fakeSm({ [SECRET(TENANT)]: { pending: true, token: TOKEN, team_id: 9 }, [SECRET(TENANT_B)]: new Error('throttled') });
  const { db, fetch, summary } = await refreshWith({ connections: [connection(), connectionB()] }, { 9: [], 12: [] }, { sm });
  assert.equal(fetch.requests.length, 0);
  assert.deepEqual(db.results, [[CONN, 'unauthorized', null, 'claimtitan_token_missing']]);
  assert.deepEqual(summary.outcomes, { claimtitan_token_missing: 1, secret_unreadable: 1 });
  // A token saved for another team is not used.
  const wrongTeam = await refreshWith({}, { 9: [] }, { sm: fakeSm({ [SECRET(TENANT)]: { token: TOKEN, team_id: 12 } }) });
  assert.equal(wrongTeam.fetch.requests.length, 0);
});

// ---------------------------------------------------------------- budget, deadline, the token

test('at most 20 ClaimTitan requests per connection per run, less those its notes used; a cut-short run records nothing', async () => {
  assert.equal(CLAIMTITAN_REFRESH_REQUEST_BUDGET, 20);
  const teams = { 9: Array.from({ length: 300 }, (_, i) => ctClaim(4000 + i, `B-${i}`, new Date(Date.parse('2026-12-21T09:00:00Z') - i * 60_000).toISOString())) };
  const usage = new Map([[CONN, 18]]);
  const { fetch, db, summary } = await refreshWith({ connections: [connection({ refresh_cursor: '2026-12-01T00:00:00Z' })] }, teams, { usage });
  assert.equal(fetch.requests.length, 2);
  assert.deepEqual(db.results, []);
  assert.deepEqual(summary.outcomes, { budget: 1 });
  assert.equal(usage.get(CONN), 20);

  const spent = await refreshWith({}, teams, { usage: new Map([[CONN, 20]]) });
  assert.equal(spent.fetch.requests.length, 0);
  assert.deepEqual(spent.db.results, []);
});

test('no request starts after the deadline', async () => {
  let t = 0;
  const now = () => t;
  const teams = { 9: Array.from({ length: 500 }, (_, i) => ctClaim(5000 + i, `D-${i}`, new Date(Date.parse('2026-12-21T09:00:00Z') - i * 60_000).toISOString())) };
  const override = () => { t += 7_000; return null; };
  const { fetch, db, summary } = await refreshWith({ connections: [connection({ refresh_cursor: '2026-12-01T00:00:00Z' }), connectionB()] }, teams,
    { override, deadlineMs: 15_000, deps: { now } });
  assert.equal(fetch.requests.length, 3);
  assert.deepEqual(db.results, []);
  assert.equal(summary.stopped, 'deadline');
  assert.equal(summary.connections, 1);
});

test('the token goes only into ClaimTitan\'s Authorization header with the connection\'s team, and never into a result', async () => {
  const { fetch, summary, db } = await refreshWith({ connections: [connection(), connectionB()] }, { 9: [], 12: [] });
  assert.deepEqual(fetch.requests.map((r) => [r.headers.authorization, r.headers['x-claimtitan-team-id']]), [[`Bearer ${TOKEN}`, '9'], [`Bearer ${TOKEN_B}`, '12']]);
  const out = JSON.stringify({ summary, results: db.results, linked: db.linked, reads: db.candidateReads });
  assert.ok(!out.includes(TOKEN) && !out.includes(TOKEN_B) && !out.includes('ct-token'));
});

// ---------------------------------------------------------------- the database's answers

test('a claim moved or taken since ClaimTitan was read is skipped; a connection closed mid-run stops without a result', async () => {
  const teams = { 9: [ctClaim(11, 'K-1', '2026-12-21T09:00:00Z'), ctClaim(12, 'K-2', '2026-12-21T08:00:00Z')] };
  const companyClaims = { [CONN]: [{ id: claimId(11), claim_number: 'K-1' }, { id: claimId(12), claim_number: 'K-2' }] };
  const linkError = (params) => (params[1] === 11 ? Object.assign(new Error('claimtitan_link_claim_taken'), { code: '23505' }) : null);
  const { db, summary } = await refreshWith({ companyClaims, linkError }, teams);
  assert.deepEqual(db.linked.map((l) => l[1]), [12]);
  assert.deepEqual([summary.skipped, summary.linked], [1, 1]);
  assert.deepEqual(db.results, [[CONN, 'ok', '2026-12-21T09:00:00.000Z', null]]);

  const closed = await refreshWith({ companyClaims,
    linkError: () => Object.assign(new Error('claimtitan_connection_not_active'), { code: '55000' }) }, teams);
  assert.deepEqual(closed.db.results, []);
  assert.deepEqual(closed.summary.outcomes, { not_active: 1 });
});

test('an unexpected database answer is recorded as refresh_failed on that connection, and the next one still runs', async () => {
  const teams = { 9: [ctClaim(21, 'Z-1', '2026-12-21T09:00:00Z')], 12: [] };
  const companyClaims = { [CONN]: [{ id: claimId(21), claim_number: 'Z-1' }] };
  const linkError = () => Object.assign(new Error('deadlock detected'), { code: '40P01' });
  const { db, summary } = await refreshWith({ connections: [connection(), connectionB()], companyClaims, linkError }, teams);
  assert.deepEqual(db.results, [[CONN, 'error', null, 'refresh_failed'], [CONN_B, 'ok', null, null]]);
  assert.deepEqual(summary.outcomes, { refresh_failed: 1, ok: 1 });
});

// ---------------------------------------------------------------- notes and refresh in one run

test('with both switches on, notes go first and the refresh uses what is left of each connection\'s 20 requests', async () => {
  const notes = Array.from({ length: 19 }, (_, i) => ({
    note_id: `00000000-0000-4000-9000-${String(i).padStart(12, '0')}`, tenant_id: TENANT, connection_id: CONN, team_id: '9',
    ct_claim_id: String(7000 + i), check_id: `c-${i}`, milestone: 'deposited', attempt: 1, queued_at: new Date('2026-12-20T15:30:00Z'),
    carrier_name: 'State Farm', check_number: '1', amount: '1.00', issue_date: '2026-12-02',
  }));
  const db = fakeDb({ notes, connections: [connection({ catch_up: true })] });
  const fetch = fakeClaimTitan({ 9: [ctClaim(31, 'R-1', '2026-12-21T09:00:00Z')] },
    (r) => (r.method === 'POST' ? reply(201, { data: { id: 5 } }) : null));
  const out = await handleClaimTitanSyncJob(EVENT, {
    env: { AWS_CLAIMTITAN_SYNC_ENABLED: 'true', AWS_CLAIMTITAN_REFRESH_ENABLED: 'true', CHECKSOPS_ENV: 'staging' },
    createClient: () => db, fetch, secretsManager: fakeSm(secrets()),
  });
  assert.equal(out.sent, 19);
  assert.deepEqual(fetch.requests.map((r) => r.method).slice(-2), ['POST', 'GET']);
  assert.equal(fetch.requests.length, 20);
  assert.equal(out.refresh.requests, 1);
  assert.deepEqual(out.refresh.outcomes, { budget: 1 });
  assert.deepEqual(db.results, []);
});

// ---------------------------------------------------------------- the SQL the job calls

test('the refresh calls SQL 205\'s reads and SQL 202\'s link_record and refresh_result with their exact signatures', () => {
  const sql205 = read('aws/workflows/sql/205_claimtitan_refresh_reads.sql');
  assert.match(sql205, /FUNCTION public\.aws_claimtitan_refresh_connections\(p_limit integer\)\nRETURNS TABLE \(\n  connection_id uuid,\n  tenant_id uuid,\n  team_id bigint,\n  refresh_cursor timestamptz,\n  last_refresh_at timestamptz,\n  catch_up boolean\n\)/);
  assert.match(sql205, /FUNCTION public\.aws_claimtitan_refresh_candidates\(p_connection_id uuid, p_numbers text\[\]\)\nRETURNS jsonb/);
  assert.equal(CLAIMTITAN_REFRESH_CONNECTIONS_SQL, 'SELECT connection_id, tenant_id, team_id, refresh_cursor, last_refresh_at, catch_up FROM public.aws_claimtitan_refresh_connections($1)');
  assert.equal(CLAIMTITAN_REFRESH_CANDIDATES_SQL, 'SELECT public.aws_claimtitan_refresh_candidates($1::uuid, $2::text[]) AS result');
  const sql202 = read('aws/workflows/sql/202_claimtitan_connections.sql');
  assert.match(sql202, /FUNCTION public\.aws_claimtitan_connection_refresh_result\(\n  p_connection_id uuid,\n  p_outcome text,\n  p_cursor timestamptz,\n  p_error_code text\n\)/);
  assert.equal(CLAIMTITAN_LINK_RECORD_SQL, 'SELECT public.aws_claimtitan_claim_link_record($1::uuid, $2::bigint, $3::uuid, $4::text, $5::timestamptz, $6::uuid) AS result');
});

// ---------------------------------------------------------------- slice 2: field updates (design §5, SQL 207)

const LINKS = (...ids) => ({ [CONN]: ids.map((id, i) => ({ ct_claim_id: String(id), claim_id: claimId(100 + i), match_method: 'matched_claim_number', stale: false })) });
const full = (id, updatedAt, extra = {}) => ctClaim(id, `F-${id}`, updatedAt, {
  address: { street: '1 Main St', city: 'Tampa', state: 'fl', zip: '33601' }, insurance_company: 'Citizens',
  loss_date: '2026-03-04', loss_type: 'Wind', loss_description: 'Roof leak', estimated_loss: 25000,
  policyholder: { first_name: 'Pat', last_name: 'Lee', email: 'pat@example.com', phone: '555-0100' }, ...extra,
});

test('field updates are off unless AWS_CLAIMTITAN_FIELD_UPDATES_ENABLED is exactly true, and only with the refresh on', async () => {
  for (const flag of [undefined, '', 'TRUE', '1', 'yes']) {
    assert.equal(claimTitanFieldUpdatesEnabled({ AWS_CLAIMTITAN_FIELD_UPDATES_ENABLED: flag }), false, String(flag));
  }
  assert.equal(claimTitanFieldUpdatesEnabled({ AWS_CLAIMTITAN_FIELD_UPDATES_ENABLED: 'true' }), true);
  const teams = { 9: [full(701, '2026-12-21T09:00:00Z')] };
  const run = async (env) => {
    const db = fakeDb({ links: LINKS(701) });
    const out = await handleClaimTitanSyncJob(EVENT, { env: { CHECKSOPS_ENV: 'staging', ...env }, createClient: () => db, fetch: fakeClaimTitan(teams), secretsManager: fakeSm(secrets()) });
    return { out, db };
  };
  // The field switch alone does nothing: the job is off.
  const alone = await run({ AWS_CLAIMTITAN_FIELD_UPDATES_ENABLED: 'true' });
  assert.deepEqual([alone.out.statusCode, alone.out.error, alone.db.applied.length], [403, 'claimtitan_sync_disabled', 0]);
  // Refresh on, field updates off: slice 1 exactly, no claim field written.
  const off = await run({ AWS_CLAIMTITAN_REFRESH_ENABLED: 'true' });
  assert.deepEqual([off.out.refresh.fieldUpdates, off.out.refresh.field_updates, off.db.applied], [false, {}, []]);
  // Both on.
  const on = await run({ AWS_CLAIMTITAN_REFRESH_ENABLED: 'true', AWS_CLAIMTITAN_FIELD_UPDATES_ENABLED: 'true' });
  assert.deepEqual([on.out.refresh.fieldUpdates, on.out.refresh.field_updates, on.db.applied.length], [true, { updated: 1 }, 1]);
  assert.deepEqual(on.db.results, [[CONN, 'ok', '2026-12-21T09:00:00.000Z', null]]);
});

test('ClaimTitan\'s claim maps to SQL 207\'s fields only; a missing, empty or unusable value is left out, never cut', () => {
  assert.deepEqual(claimTitanRefreshFields(full(1, '2026-12-21T09:00:00Z', { status: 'closed', loss_date: '2026-03-04T00:00:00Z' })), {
    policyholder_name: 'Pat Lee', policyholder_address: '1 Main St, Tampa, FL 33601', state_code: 'FL',
    insurance_company: 'Citizens', loss_date: '2026-03-04', loss_type: 'Wind', loss_description: 'Roof leak', is_closed: true,
  });
  // Never the claim number, estimated loss (R5), email or phone (R4), mortgage company or status itself.
  const keys = Object.keys(claimTitanRefreshFields(full(1, '2026-12-21T09:00:00Z', { mortgage_company_id: 4 })));
  assert.deepEqual(keys, ['policyholder_name', 'policyholder_address', 'state_code', 'insurance_company', 'loss_date', 'loss_type', 'loss_description']);
  for (const status of ['canceled', 'Cancelled', 'CLOSED']) assert.equal(claimTitanRefreshFields({ status }).is_closed, true, status);
  for (const status of ['active', 'open', '', null]) assert.equal(claimTitanRefreshFields({ status }).is_closed, undefined, String(status));
  // Objects with a name, as ClaimTitan may send them.
  assert.deepEqual(claimTitanRefreshFields({ insurance_company: { name: ' Citizens ' }, loss_type: { name: 'Hail' } }), { insurance_company: 'Citizens', loss_type: 'Hail' });
  // Unusable values are left out, not cut or guessed: a long name, a state that is not two letters, a date that is
  // not a calendar date, empty strings, numbers where text is meant are kept as text only when short.
  assert.deepEqual(claimTitanRefreshFields({
    policyholder: { first_name: 'x'.repeat(150), last_name: 'y'.repeat(150) }, address: { state: 'Florida', zip: '33601' },
    insurance_company: '', loss_date: '2026-02-30', loss_type: '   ', loss_description: 'z'.repeat(4001),
  }), {});
  assert.deepEqual(claimTitanRefreshFields({ address: { city: 'Tampa', state: 'Florida' } }), { policyholder_address: 'Tampa, Florida' });
  assert.deepEqual(claimTitanRefreshFields(null), {});
  assert.deepEqual(claimTitanRefreshFields({ policyholder: 'Pat', address: 'Tampa' }), {});
});

test('a linked claim the change scan reads goes through SQL 207 with its updated_at; stale, just linked and catch-up claims do not', async () => {
  const teams = {
    9: [
      full(801, '2026-12-21T09:00:00Z'), // linked: applied
      full(802, '2026-12-21T08:00:00Z'), // linked, stale: not applied
      ctClaim(803, 'NEW-1', '2026-12-21T07:00:00Z'), // linked in this run: not applied (its link has this updated_at)
      full(804, '2026-12-21T06:00:00Z', { status: 'closed' }), // linked by a member (manual): applied
      full(805, '2026-12-19T00:00:00Z'), // linked, before the cursor: read only by the catch-up, not applied
    ],
  };
  const links = { [CONN]: [
    { ct_claim_id: '801', claim_id: claimId(1), match_method: 'matched_claim_number', stale: false },
    { ct_claim_id: '802', claim_id: claimId(2), match_method: 'matched_claim_number', stale: true },
    { ct_claim_id: '804', claim_id: claimId(4), match_method: 'manual', stale: false },
    { ct_claim_id: '805', claim_id: claimId(5), match_method: 'matched_claim_number', stale: false },
  ] };
  const companyClaims = { [CONN]: [{ id: claimId(3), claim_number: 'NEW-1' }] };
  const { db, summary, fetch } = await refreshWith({ links, companyClaims, connections: [connection({ catch_up: true })] }, teams, { fieldUpdates: true });
  assert.deepEqual(db.applied.map((p) => p.slice(0, 3)), [[CONN, 801, '2026-12-21T09:00:00.000Z'], [CONN, 804, '2026-12-21T06:00:00.000Z']]);
  assert.deepEqual(JSON.parse(db.applied[0][3]), claimTitanRefreshFields(teams[9][0]));
  assert.equal(JSON.parse(db.applied[1][3]).is_closed, true);
  // The link is never rewritten for an update; the new match is linked as in slice 1.
  assert.deepEqual(db.linked.map((l) => l[1]), [803]);
  // No extra ClaimTitan request: the change page and the catch-up page only.
  assert.equal(fetch.requests.length, 2);
  assert.deepEqual(summary.field_updates, { updated: 2 });
  assert.deepEqual(db.results, [[CONN, 'ok', '2026-12-21T09:00:00.000Z', null]]);
  // Counts and codes only: no field value in the summary.
  for (const value of ['Pat', 'Tampa', 'Citizens', 'Roof', TOKEN]) assert.ok(!JSON.stringify(summary).includes(value), value);
});

test('SQL 207\'s answers are counted; a refused value is skipped and the run goes on; another database error is refresh_failed', async () => {
  const teams = { 9: [901, 902, 903, 904, 905, 906, 907].map((id, i) => full(id, `2026-12-21T09:0${i}:00Z`)) };
  const answers = { 901: { status: 'unchanged', changed: [] }, 902: { status: 'not_newer', changed: [] }, 903: { status: 'stale', changed: [] },
    904: { status: 'not_found', changed: [] }, 905: { status: 'not_owned', changed: [] },
    906: Object.assign(new Error('claimtitan_invalid: field state_code'), { code: '22023' }), 907: { status: 'updated', changed: ['loss_type'] } };
  const { summary, db } = await refreshWith({ links: LINKS(901, 902, 903, 904, 905, 906, 907), apply: (p) => answers[p[1]] }, teams, { fieldUpdates: true });
  assert.deepEqual(summary.field_updates, { updated: 1, refused: 1, not_owned: 1, not_found: 1, stale: 1, not_newer: 1, unchanged: 1 });
  assert.deepEqual(db.results, [[CONN, 'ok', '2026-12-21T09:06:00.000Z', null]]);

  const failed = await refreshWith({ connections: [connection(), connectionB()], links: LINKS(901),
    apply: () => Object.assign(new Error('deadlock detected'), { code: '40P01' }) }, { 9: [full(901, '2026-12-21T09:00:00Z')], 12: [] }, { fieldUpdates: true });
  assert.deepEqual(failed.db.results, [[CONN, 'error', null, 'refresh_failed'], [CONN_B, 'ok', null, null]]);
});

test('at most 100 field updates per connection per run; a claim without updated_at is not sent', async () => {
  const ids = Array.from({ length: CLAIMTITAN_FIELD_UPDATES_PER_CONNECTION + 3 }, (_, i) => 2000 + i);
  const base = Date.parse('2026-12-21T09:00:00Z');
  const teams = { 9: [...ids.map((id, i) => full(id, new Date(base - i * 1000).toISOString())), full(3000, null)] };
  const { summary, db } = await refreshWith({ links: LINKS(...ids, 3000) }, teams, { fieldUpdates: true });
  assert.equal(CLAIMTITAN_FIELD_UPDATES_PER_CONNECTION, 100);
  assert.equal(db.applied.length, 100);
  assert.deepEqual(summary.field_updates, { updated: 100, limit: 3, no_updated_at: 1 });
});

test('the job calls SQL 207\'s aws_claimtitan_claim_refresh_apply with its exact signature', () => {
  const sql207 = read('aws/workflows/sql/207_claimtitan_claim_refresh_fields.sql');
  assert.match(sql207, /FUNCTION public\.aws_claimtitan_claim_refresh_apply\(\n  p_connection_id uuid,\n  p_ct_claim_id bigint,\n  p_ct_updated_at timestamptz,\n  p_fields jsonb\n\)\nRETURNS jsonb/);
  assert.equal(CLAIMTITAN_REFRESH_APPLY_SQL, 'SELECT public.aws_claimtitan_claim_refresh_apply($1::uuid, $2::bigint, $3::timestamptz, $4::jsonb) AS result');
  // Every key the job can send is one SQL 207 accepts.
  for (const key of Object.keys(claimTitanRefreshFields(full(1, '2026-12-21T09:00:00Z', { status: 'closed' })))) {
    assert.match(sql207, new RegExp(`\\n--      ${key} `), key);
  }
});

// ---------------------------------------------------------------- the run's log line (2026-12-23)

test('each run writes one log line of counts and codes: claims scanned, SQL 207 answers and which field names the list rows carried', async () => {
  const teams = { 9: [
    full(1101, '2026-12-23T09:00:00Z'),
    ctClaim(1102, 'F-1102', '2026-12-23T08:00:00Z', { policyholder: { first_name: 'Sam', last_name: 'Ray' }, address: null }), // no address in the row
    ctClaim(1103, 'NOT-LINKED', '2026-12-23T07:00:00Z'),
  ] };
  const db = fakeDb({ links: LINKS(1101, 1102) });
  const lines = [];
  const out = await handleClaimTitanSyncJob(EVENT, {
    env: { AWS_CLAIMTITAN_REFRESH_ENABLED: 'true', AWS_CLAIMTITAN_FIELD_UPDATES_ENABLED: 'true', CHECKSOPS_ENV: 'staging' },
    createClient: () => db, fetch: fakeClaimTitan(teams), secretsManager: fakeSm(secrets()), log: (line) => lines.push(line),
  });
  assert.equal(lines.length, 1);
  const line = JSON.parse(lines[0]);
  assert.deepEqual(line, {
    log: 'claimtitan_sync_run', job: CLAIMTITAN_SYNC_JOB, environment: 'staging', ok: true, statusCode: 200, error: null,
    notes: 'off', claimed: 0, sent: 0, retry: 0, closed: 0, outcomes: {}, stopped: null,
    refresh: {
      connections: 1, refreshed: 1, requests: 1, scanned: 3, linked: 0, needs_review: 0, in_claimtitan_only: 1, skipped: 0,
      outcomes: { ok: 1 }, stopped: null, fieldUpdates: true, field_updates: { updated: 2 },
      field_keys: { policyholder_name: 2, policyholder_address: 1, state_code: 1, insurance_company: 1, loss_date: 1, loss_type: 1, loss_description: 1 },
    },
  });
  // The summary the job returns carries the same counts.
  assert.equal(out.refresh.scanned, 3);
  assert.deepEqual(out.refresh.field_keys, line.refresh.field_keys);
  // Never a value: no name, address, insurer, loss text, claim number, claim id, connection id or token.
  for (const value of ['Pat', 'Sam', 'Main St', 'Tampa', 'Citizens', 'Roof', 'Wind', 'F-1101', 'NOT-LINKED', '1101', claimId(100), CONN, TENANT, TOKEN]) {
    assert.ok(!lines[0].includes(value), value);
  }
});

test('the log line is an allow-list: unknown keys, odd codes, messages and non-counts are dropped; failures and off are logged too', async () => {
  const line = JSON.parse(claimTitanSyncLogLine({
    ok: false, statusCode: 503, error: 'claimtitan_sync_failed', message: 'password authentication failed for user x',
    environment: 'Staging Env', claimed: -1, sent: 1.5, retry: '3', closed: 2, token: TOKEN, claim_number: 'F-1',
    outcomes: { sent: 2, 'Pat Lee': 1, 'http_500': 1, ['x'.repeat(61)]: 1 }, stopped: 'deadline',
    refresh: { scanned: 4, field_keys: { policyholder_address: 2, 'Main St': 1 }, field_updates: { updated: 'x' }, values: ['Pat'] },
  }));
  assert.equal(line.environment, null);
  assert.deepEqual([line.ok, line.statusCode, line.error, line.claimed, line.sent, line.retry, line.closed], [false, 503, 'claimtitan_sync_failed', 0, 0, 0, 2]);
  assert.deepEqual(line.outcomes, { sent: 2, http_500: 1 });
  assert.deepEqual(line.refresh.field_keys, { policyholder_address: 2 });
  assert.deepEqual(line.refresh.field_updates, { updated: 0 });
  for (const value of ['password', TOKEN, 'F-1', 'Pat', 'Main St']) assert.ok(!JSON.stringify(line).includes(value), value);
  assert.equal(line.message, undefined);
  assert.equal(line.refresh.values, undefined);
  assert.deepEqual(JSON.parse(claimTitanSyncLogLine(null)).refresh, undefined);

  // The job off is logged (and still answers 403); a log function that throws does not change the answer.
  const lines = [];
  const off = await handleClaimTitanSyncJob(EVENT, { env: { CHECKSOPS_ENV: 'staging' }, createClient: () => fakeDb(), log: (l) => lines.push(l) });
  assert.deepEqual([off.statusCode, off.error, JSON.parse(lines[0]).error], [403, 'claimtitan_sync_disabled', 'claimtitan_sync_disabled']);
  const thrown = await handleClaimTitanSyncJob(EVENT, { env: { CHECKSOPS_ENV: 'staging' }, createClient: () => fakeDb(), log: () => { throw new Error('no'); } });
  assert.equal(thrown.statusCode, 403);
});
