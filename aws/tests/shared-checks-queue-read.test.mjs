// The Checks page's read of partner-shared checks (src/lib/sharedChecksRead.ts).
//
// Owner report 2026-12-03: the Condition One Commercial screen "is taking a while to load for
// partner shared checks" and "keeps refreshing". The read selected every column of each shared
// check and asked for each check's payees in a request of its own, every few seconds.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  PARTNER_CHECK_PAYEES_VIEW,
  PARTNER_PAYEE_QUEUE_COLUMNS,
  SHARED_CHECK_ID_BATCH,
  SHARED_CHECK_QUEUE_COLUMNS,
  SHARED_CHECK_QUEUE_SELECT,
  SHARED_READ_PAGE_SIZE,
  fetchPartnerPayeesByCheck,
  fetchSharedChecksForQueue,
} from '../../src/lib/sharedChecksRead.ts';

const read = (file) => readFileSync(new URL(`../../${file}`, import.meta.url), 'utf8');

const C1C = 'c1c';
const FREEDOM = 'freedom';

/**
 * A data client over in-memory tables that applies eq / is / in / order / limit / range the way
 * the data API does (at most 500 rows per read, 200 without a limit) and records every read.
 */
function fakeClient(tables, { fail = {} } = {}) {
  const calls = [];
  const from = (table) => ({
    select(columns) {
      const state = { table, columns, filters: [], order: null, limit: null, offset: 0 };
      const builder = {
        eq(column, value) { state.filters.push((r) => r[column] === value); return builder; },
        is(column, value) { state.filters.push((r) => (r[column] ?? null) === value); return builder; },
        in(column, values) { state.in = { column, values }; state.filters.push((r) => values.includes(r[column])); return builder; },
        order(column) { state.order = column; return builder; },
        limit(count) { state.limit = count; return builder; },
        range(a, b) { state.offset = a; state.limit = b - a + 1; return builder; },
        then(resolve, reject) {
          calls.push(state);
          if (fail[table]) return Promise.resolve({ data: null, error: new Error(`${table} failed`) }).then(resolve, reject);
          let rows = (tables[table] ?? []).filter((r) => state.filters.every((f) => f(r)));
          if (state.order) rows = [...rows].sort((x, y) => String(x[state.order]).localeCompare(String(y[state.order])));
          const limit = Math.min(state.limit ?? 200, 500);
          return Promise.resolve({ data: rows.slice(state.offset, state.offset + limit), error: null }).then(resolve, reject);
        },
      };
      return builder;
    },
  });
  return { from, calls };
}

const pad = (n) => String(n).padStart(4, '0');
const share = (n, extra = {}) => ({ check_id: `chk-${pad(n)}`, source_tenant_id: FREEDOM, target_tenant_id: C1C, revoked_at: null, ...extra });
// The owner's check_payees rows are not the partner's to read: the embed comes back empty.
const check = (n, extra = {}) => ({
  id: `chk-${pad(n)}`, tenant_id: FREEDOM, check_number: String(1000 + n), amount: 100 + n,
  created_at: new Date(Date.UTC(2026, 0, 1) + n * 60_000).toISOString(), check_payees: [], checkalt_deposits: [], ...extra,
});
const payee = (n, name, extra = {}) => ({ id: `p-${pad(n)}-${name}`, check_id: `chk-${pad(n)}`, payee_name: name, payee_type: 'insured', endorsement_status: 'pending', ...extra });

const tablesFor = (count) => ({
  shared_checks: Array.from({ length: count }, (_, i) => share(i)),
  check_intake_items: Array.from({ length: count }, (_, i) => check(i)),
  [PARTNER_CHECK_PAYEES_VIEW]: Array.from({ length: count }, (_, i) => [payee(i, 'Insured'), payee(i, 'Bank', { payee_type: 'mortgage_company' })]).flat(),
  tenants_public: [{ id: FREEDOM, name: 'Freedom Adjustment' }],
});

test('94 shared checks load in four reads, not one per check', async () => {
  // aws/tests/partner-sharing-invariants.test.mjs: Condition One had 94 shared-accessible checks.
  const client = fakeClient(tablesFor(94));
  const rows = await fetchSharedChecksForQueue(client, C1C);
  assert.equal(rows.length, 94);
  assert.deepEqual(client.calls.map((c) => c.table).sort(), [PARTNER_CHECK_PAYEES_VIEW, 'check_intake_items', 'shared_checks', 'tenants_public']);
  // Every check has its partner-safe payees, is marked shared and named after the sharing organization.
  for (const row of rows) {
    assert.deepEqual(row.check_payees.map((p) => p.payee_name).sort(), ['Bank', 'Insured']);
    assert.equal(row._shared, true);
    assert.equal(row._sourceTenantName, 'Freedom Adjustment');
  }
  // Newest first.
  assert.equal(rows[0].id, 'chk-0093');
  assert.equal(rows.at(-1).id, 'chk-0000');
});

test('the queue columns only: never every column of the check (the OCR text of both sides)', async () => {
  const client = fakeClient(tablesFor(3));
  await fetchSharedChecksForQueue(client, C1C);
  const checksRead = client.calls.find((c) => c.table === 'check_intake_items');
  assert.equal(checksRead.columns, SHARED_CHECK_QUEUE_SELECT);
  assert.equal(/(^|[\s,])\*/.test(SHARED_CHECK_QUEUE_SELECT), false);
  for (const heavy of ['raw_ocr_front', 'raw_ocr_back', 'endorsement_render_meta']) {
    assert.equal(SHARED_CHECK_QUEUE_COLUMNS.includes(heavy), false, heavy);
  }
  // What the lanes, the search and the Funds Received / Funds Released rows read.
  for (const column of ['id', 'tenant_id', 'claim_id', 'check_number', 'carrier_name', 'amount', 'status', 'check_stage', 'payee_line',
    'detected_claim_number', 'property_address', 'funds_type', 'created_at', 'updated_at', 'deposited_at', 'partner_status', 'deposit_recommendation', 'ocr_status']) {
    assert.ok(SHARED_CHECK_QUEUE_COLUMNS.includes(column), column);
  }
  assert.match(SHARED_CHECK_QUEUE_SELECT, /check_payees\(payee_name, payee_type, endorsement_status\)/);
  assert.match(SHARED_CHECK_QUEUE_SELECT, /checkalt_deposits\(id, status, submitted_at, approved_at, updated_at\)/);
  // The same columns the owned queue selects on the page.
  const page = read('src/pages/CheckCommandCenter.tsx');
  for (const column of SHARED_CHECK_QUEUE_COLUMNS) assert.ok(page.includes(`"${column}"`), `owned queue selects ${column}`);
  const payeesRead = client.calls.find((c) => c.table === PARTNER_CHECK_PAYEES_VIEW);
  assert.equal(payeesRead.columns, PARTNER_PAYEE_QUEUE_COLUMNS);
  assert.equal(PARTNER_CHECK_PAYEES_VIEW, 'aws_partner_check_payees');
});

test('more shares than one read returns: the shares are paged and the checks read in batches', async () => {
  const count = SHARED_READ_PAGE_SIZE + 130;
  const client = fakeClient(tablesFor(count));
  const rows = await fetchSharedChecksForQueue(client, C1C);
  assert.equal(rows.length, count);
  assert.equal(new Set(rows.map((r) => r.id)).size, count);
  assert.ok(rows.every((r) => r.check_payees.length === 2));
  const shareReads = client.calls.filter((c) => c.table === 'shared_checks');
  assert.deepEqual(shareReads.map((c) => [c.offset, c.limit, c.order]), [[0, 500, 'check_id'], [500, 500, 'check_id']]);
  const checkReads = client.calls.filter((c) => c.table === 'check_intake_items');
  assert.equal(checkReads.length, Math.ceil(count / SHARED_CHECK_ID_BATCH));
  assert.ok(checkReads.every((c) => c.in.column === 'id' && c.in.values.length <= SHARED_CHECK_ID_BATCH && c.limit === SHARED_READ_PAGE_SIZE));
  // Payees: one paged read per batch of checks (200 rows per batch here), never one per check.
  const payeeReads = client.calls.filter((c) => c.table === PARTNER_CHECK_PAYEES_VIEW);
  assert.equal(payeeReads.length, Math.ceil(count / SHARED_CHECK_ID_BATCH));
  assert.ok(payeeReads.every((c) => c.in.column === 'check_id' && c.order === 'id'));
});

test('a batch with more payees than one read returns is read to the end', async () => {
  const many = Array.from({ length: SHARED_READ_PAGE_SIZE + 7 }, (_, i) => payee(1, `Payee ${pad(i)}`));
  const client = fakeClient({ [PARTNER_CHECK_PAYEES_VIEW]: many });
  const byCheck = await fetchPartnerPayeesByCheck(client, ['chk-0001', 'chk-0001', '']);
  assert.equal(byCheck.get('chk-0001').length, SHARED_READ_PAGE_SIZE + 7);
  assert.deepEqual(client.calls.map((c) => c.offset), [0, 500]);
});

test('only active shares addressed to this organization; a revoked share is not listed', async () => {
  const tables = tablesFor(3);
  tables.shared_checks[1] = share(1, { revoked_at: '2026-11-01T00:00:00Z' });
  tables.shared_checks.push(share(7, { target_tenant_id: 'someone-else' }));
  tables.check_intake_items.push(check(7));
  const client = fakeClient(tables);
  const rows = await fetchSharedChecksForQueue(client, C1C);
  assert.deepEqual(rows.map((r) => r.id), ['chk-0002', 'chk-0000']);
});

test('payees: an embed that came back keeps its rows; an own check is never filled from the partner view', async () => {
  const tables = tablesFor(3);
  tables.check_intake_items[0] = check(0, { check_payees: [{ payee_name: 'From Embed', payee_type: 'insured', endorsement_status: 'signed' }] });
  tables.check_intake_items[1] = check(1, { tenant_id: C1C });
  const rows = await fetchSharedChecksForQueue(fakeClient(tables), C1C);
  const byId = new Map(rows.map((r) => [r.id, r]));
  assert.deepEqual(byId.get('chk-0000').check_payees.map((p) => p.payee_name), ['From Embed']);
  assert.deepEqual(byId.get('chk-0001').check_payees, []);
  assert.equal(byId.get('chk-0002').check_payees.length, 2);
});

test('failures: a failed payee read leaves the list without payees; a failed share or check read is an error', async () => {
  const rows = await fetchSharedChecksForQueue(fakeClient(tablesFor(2), { fail: { [PARTNER_CHECK_PAYEES_VIEW]: true } }), C1C);
  assert.equal(rows.length, 2);
  assert.ok(rows.every((r) => Array.isArray(r.check_payees) && r.check_payees.length === 0));
  await assert.rejects(fetchSharedChecksForQueue(fakeClient(tablesFor(2), { fail: { shared_checks: true } }), C1C), /shared_checks failed/);
  await assert.rejects(fetchSharedChecksForQueue(fakeClient(tablesFor(2), { fail: { check_intake_items: true } }), C1C), /check_intake_items failed/);
  // The sharing organization's name is best effort.
  const unnamed = await fetchSharedChecksForQueue(fakeClient(tablesFor(1), { fail: { tenants_public: true } }), C1C);
  assert.equal(unnamed[0]._sourceTenantName, 'Partner');
});

test('no shares: one read, no rows', async () => {
  const client = fakeClient({ shared_checks: [] });
  assert.deepEqual(await fetchSharedChecksForQueue(client, C1C), []);
  assert.equal(client.calls.length, 1);
});

test('wiring: the Checks page reads shared checks through the batched read', () => {
  const page = read('src/pages/CheckCommandCenter.tsx');
  assert.match(page, /import \{ fetchSharedChecksForQueue \} from "@\/lib\/sharedChecksRead";/);
  assert.match(page, /queryKey: \["shared-with-me-checks", tenantId\],[\s\S]{0,400}fetchSharedChecksForQueue\(supabase, tenantId!\)/);
  // The per-check payee read stays for one check's detail, never mapped over the shared list.
  assert.equal(/\.map\(async \(c: any\) => \{\s*const withPayees = await attachPartnerPayees/.test(page), false);
  const lib = read('src/lib/sharedChecksRead.ts');
  assert.equal(/from "@\//.test(lib), false);
});
