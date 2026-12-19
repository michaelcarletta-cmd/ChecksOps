// Owner, 2026-11-29, on a check paid out by a wallet send that showed "Disbursed − $0.00" on its
// Funds tab: "It should show released, who it went to, and potential profit for that user right
// now"; "If I released 92% of this checks funds, there is an 8% remaining that's my profit. If I
// send more funds later from this check it deducts the profit for this check".
//
// A ChecksOps send writes payment_transfers legs and no disbursement_splits row, so the Funds tab
// reads the check's own send legs and counts them as the server does (SQL 150).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  CHECK_SEND_LEG_COLUMNS,
  SEND_NOT_RELEASED,
  isReleasedSendLeg,
  releasedSendCents,
  releasedSendRows,
} from '../../src/lib/payments/checkReleased.ts';

const read = (rel) => readFileSync(new URL(`../../${rel}`, import.meta.url), 'utf8');
const tab = read('src/components/payments/FundsTab.tsx');

const PARTNER = '11111111-1111-4111-8111-111111111111';
const leg = (over = {}) => ({
  id: 'leg-1',
  amount_cents: 614177,
  status: 'completed',
  leg_role: 'send_wallet',
  created_at: '2026-11-27T15:00:00Z',
  completed_at: '2026-11-27T15:00:05Z',
  destination_tenant_id: PARTNER,
  provider_metadata: { request_hash: 'h1', recipient_index: 0, recipient_kind: 'partner', recipient_name: 'Condition One', destination_kind: 'wallet' },
  ...over,
});

test('a settled wallet send counts as released and names who it went to', () => {
  const legs = [leg()];
  assert.equal(releasedSendCents(legs), 614177);
  const rows = releasedSendRows(legs, new Map([[PARTNER, 'Condition One LLC']]));
  assert.equal(rows.length, 1);
  assert.deepEqual(
    { name: rows[0].recipientName, method: rows[0].methodLabel, cents: rows[0].amountCents, settled: rows[0].settled, at: rows[0].at },
    { name: 'Condition One LLC', method: 'Partner ChecksOps balance', cents: 614177, settled: true, at: '2026-11-27T15:00:05Z' },
  );
  // Without the organization lookup, the name recorded on the leg is used.
  assert.equal(releasedSendRows(legs)[0].recipientName, 'Condition One');
  // The owner's check: $6,675.84 received less $6,141.77 released leaves $534.07, 8.0%.
  const profitCents = 667584 - releasedSendCents(legs);
  assert.equal(profitCents, 53407);
  assert.equal(((profitCents / 667584) * 100).toFixed(1), '8.0');
});

test('legs that never left or came back are not released; the list matches SQL 150', () => {
  for (const status of ['failed', 'failure', 'canceled', 'cancelled', 'returned', 'reversed', 'FAILED']) {
    assert.equal(isReleasedSendLeg(leg({ status })), false, status);
  }
  // Accepted and still-sending legs count, as the server counts them.
  for (const status of ['ready', 'submitting', 'submitted', 'pending', 'processing', 'completed', 'unknown']) {
    assert.equal(isReleasedSendLeg(leg({ status })), true, status);
  }
  assert.equal(isReleasedSendLeg(leg({ leg_role: 'wallet_funding' })), false);
  assert.equal(releasedSendCents([leg(), leg({ id: 'leg-2', status: 'returned' })]), 614177);
  assert.equal(releasedSendCents(null), 0);
  const sql = read('aws/workflows/sql/150_external_disbursement_up_to_check_amount.sql');
  const list = sql.match(/pt\.leg_role IN \('send_wallet', 'send_bank'\)[\s\S]*?NOT IN \(([^)]*)\)/);
  assert.ok(list, 'SQL 150 send-leg exclusion found');
  const serverList = [...list[1].matchAll(/'([a-z]+)'/g)].map((m) => m[1]).sort();
  assert.deepEqual([...SEND_NOT_RELEASED].sort(), serverList);
});

test('a send drawn from the balance and the bank is one row; rows are newest first', () => {
  const rows = releasedSendRows([
    leg({ id: 'a', amount_cents: 100000, provider_metadata: { request_hash: 'h2', recipient_index: 0, recipient_kind: 'stakeholder', recipient_name: 'Roofer Inc' }, destination_tenant_id: null, created_at: '2026-11-20T10:00:00Z', completed_at: null }),
    leg({ id: 'b', amount_cents: 50000, leg_role: 'send_bank', status: 'pending', provider_metadata: { request_hash: 'h2', recipient_index: 0, recipient_kind: 'stakeholder', recipient_name: 'Roofer Inc' }, destination_tenant_id: null, created_at: '2026-11-20T10:00:01Z', completed_at: null }),
    leg(),
    leg({ id: 'v', amount_cents: 2500, provider_metadata: { recipient_kind: 'vendor', destination_kind: 'wallet' }, destination_tenant_id: 'v-tenant', created_at: '2026-11-01T00:00:00Z', completed_at: null }),
  ]);
  assert.deepEqual(rows.map((r) => [r.recipientName, r.methodLabel, r.amountCents, r.settled]), [
    ['Condition One', 'Partner ChecksOps balance', 614177, true],
    ['Roofer Inc', 'Bank transfer', 150000, false],
    ['Vendor', 'Vendor ChecksOps balance', 2500, true],
  ]);
});

test('the Funds tab reads this organization\'s own send legs on the check', () => {
  const start = tab.indexOf('queryKey: ["funds-tab-sends", checkIntakeItemId, tenant?.id]');
  assert.ok(start > 0);
  const query = tab.slice(start, tab.indexOf('// Names of the organizations', start));
  assert.match(query, /\.from\("payment_transfers"\)/);
  assert.match(query, /\.select\(CHECK_SEND_LEG_COLUMNS\)/);
  assert.match(query, /\.eq\("check_id", checkIntakeItemId\)/);
  // Own legs only: a partner's onward sends from a shared check are not this organization's.
  assert.match(query, /\.eq\("tenant_id", tenant!\.id\)/);
  assert.match(query, /\.in\("leg_role", \[\.\.\.CHECK_SEND_LEG_ROLES\]\)/);
  for (const column of ['amount_cents', 'status', 'leg_role', 'destination_tenant_id', 'provider_metadata', 'completed_at']) {
    assert.ok(CHECK_SEND_LEG_COLUMNS.includes(column), column);
  }
  // It sits outside the partner-safe incoming-splits query.
  assert.ok(start > tab.indexOf('queryKey: ["intake-pa-fee"'));
});

test('the ledger card counts sends as released, lists them and shows profit so far', () => {
  assert.match(tab, /const totalSent = releasedSendCents\(sendLegs\) \/ 100;/);
  assert.match(tab, /\.reduce\(\(sum: number, s: any\) => sum \+ toCents\(Number\(s\.amount \|\| 0\)\), 0\) \+ totalSent\);/);
  assert.match(tab, />Released<\/span>/);
  assert.doesNotMatch(tab, />Disbursed<\/span>/);
  assert.match(tab, /Profit so far/);
  assert.match(tab, /\(\(availableForDisbursement \/ totalReceived\) \* 100\)\.toFixed\(1\)/);
  assert.match(tab, /Released to/);
  assert.match(tab, /\{sentRows\.map\(\(row\) => \(/);
  assert.match(tab, /\{row\.recipientName\}/);
  assert.match(tab, /row\.settled \? "settled" : "in transit"/);
  // A new send refreshes the figures.
  assert.match(tab, /invalidateQueries\(\{ queryKey: \["funds-tab-sends", checkIntakeItemId, tenant\?\.id\] \}\)/);
});
