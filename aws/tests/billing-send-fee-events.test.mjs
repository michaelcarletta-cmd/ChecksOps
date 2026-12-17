/**
 * Month-end billing of next-day / same-day fees after SQL 120: the fee written at send time
 * (one per recipient of a send) is the one billed; a voided fee is never billed or written
 * again; a bank top-up leg of the same recipient is not a second fee; a wallet funding leg is
 * not a send. Fixtures only (a fake client keyed on the SQL text).
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  DEFAULT_STANDARD_FEE_CENTS,
  FEE_NEXT_DAY,
  FEE_SAME_DAY,
  FEE_STANDARD,
  STANDARD_SEND_FEE_READY_SQL,
  assembleInvoiceTotals,
  createOrGetOccurrence,
  feeTypeForTransfer,
  invoiceLineItems,
  invoiceSummaryLines,
  persistMoovUsageForPeriod,
  sendRecipientKey,
} from '../functions/api/tenant-billing-engine.mjs';
import { occurrenceInvoiceLines } from '../functions/api/tenant-fee-invoice-email.mjs';

const TENANT = { id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', next_day_rate_cents: 75, same_day_rate_cents: 100 };
const PERIOD = '2026-10';

const leg = (id, { hash = null, index = '0', speed = 'standard', status = 'completed', at = '2026-10-20T15:00:00.000Z', role = 'send_wallet' } = {}) => ({
  id, tenant_id: TENANT.id, status, speed, requested_speed: speed, completed_at: at, created_at: at,
  leg_role: role, provider_metadata: hash ? { request_hash: hash, recipient_index: index } : {},
});
const event = (id, transferId, meta, { type = 'moov_next_day', status = 'recorded', at = '2026-10-20T15:00:01.000Z', invoice = null } = {}) => ({
  id, tenant_id: TENANT.id, payment_transfer_id: transferId, event_type: type,
  unit_price_cents: type === 'moov_same_day' ? 100 : type === 'moov_standard' ? 50 : 75,
  billed_at: at, billing_period: null, invoice_id: invoice, status, source_kind: type, source_id: transferId,
  check_intake_item_id: null, claim_id: null, provider_metadata: meta,
});

function fakeClient({ transfers, events, standardReady = null }) {
  const inserts = [];
  const calls = [];
  return {
    inserts,
    calls,
    async query(sql, params) {
      calls.push({ sql, params });
      // SQL 198's invoice columns (null: a database where the read fails, read as not applied).
      if (sql === STANDARD_SEND_FEE_READY_SQL && standardReady !== null) return { rows: [{ ready: standardReady }] };
      if (/FROM public\.payment_transfers/.test(sql) && !/check_billing_events/.test(sql)) {
        // The caller filters out non-send legs in SQL; mirror that here.
        const excluded = params[4];
        return { rows: transfers.filter((t) => !excluded.includes(t.leg_role || '')) };
      }
      if (/FROM public\.check_billing_events e/.test(sql)) return { rows: events };
      if (/INSERT INTO public\.check_billing_events/.test(sql)) {
        const row = { id: `new-${inserts.length + 1}`, tenant_id: params[0], payment_transfer_id: params[1], event_type: params[2], unit_price_cents: params[3], billed_at: params[4], billing_period: params[5], invoice_id: null, status: 'recorded', source_kind: params[6], source_id: params[1], check_intake_item_id: null };
        inserts.push(row);
        return { rows: [row] };
      }
      throw new Error(`unexpected SQL: ${sql.slice(0, 80)}`);
    },
  };
}

test('1 a recipient\'s legs share one key; a leg without a send hash stands alone', () => {
  assert.equal(sendRecipientKey(leg('w', { hash: 'h1', index: '0' })), sendRecipientKey(leg('b', { hash: 'h1', index: '0', role: 'send_bank' })));
  assert.notEqual(sendRecipientKey(leg('w', { hash: 'h1', index: '0' })), sendRecipientKey(leg('x', { hash: 'h1', index: '1' })));
  assert.equal(sendRecipientKey(leg('solo')), 'leg:solo');
});

test('2 the send-time fee is billed once; the top-up leg of the same recipient adds nothing', async () => {
  const transfers = [leg('w0', { hash: 'h1' }), leg('b0', { hash: 'h1', role: 'send_bank' })];
  const events = [event('e0', 'w0', { request_hash: 'h1', recipient_index: '0' })];
  const client = fakeClient({ transfers, events });
  const out = await persistMoovUsageForPeriod(client, { tenant: TENANT, period: PERIOD, persist: true });
  assert.deepEqual(out.nextDay.map((e) => e.id), ['e0']);
  assert.equal(client.inserts.length, 0);
});

test('3 a voided fee is not billed and not written again', async () => {
  const transfers = [leg('w0', { hash: 'h1', status: 'failed' }), leg('b0', { hash: 'h1', role: 'send_bank', status: 'completed' })];
  const events = [event('e0', 'w0', { request_hash: 'h1', recipient_index: '0' }, { status: 'voided' })];
  const client = fakeClient({ transfers, events });
  const out = await persistMoovUsageForPeriod(client, { tenant: TENANT, period: PERIOD, persist: true });
  assert.equal(out.nextDay.length, 0);
  assert.equal(client.inserts.length, 0);
  assert.ok(out.skipped.some((s) => s.id === 'b0' && s.reason === 'fee_voided'));
});

test('4 a send with no fee yet (sent before SQL 120) is written once per recipient, at its rate', async () => {
  const transfers = [
    leg('w0', { hash: 'h2', speed: 'same_day' }),
    leg('b0', { hash: 'h2', speed: 'same_day', role: 'send_bank' }),
    leg('w1', { hash: 'h2', index: '1', speed: 'same_day' }),
  ];
  const client = fakeClient({ transfers, events: [] });
  const out = await persistMoovUsageForPeriod(client, { tenant: TENANT, period: PERIOD, persist: true });
  assert.deepEqual(client.inserts.map((r) => r.payment_transfer_id), ['w0', 'w1']);
  assert.equal(out.sameDay.length, 2);
  assert.equal(out.sameDay.reduce((s, e) => s + e.unit_price_cents, 0), 200);
});

test('5 wallet funding and parent legs are not sends; they are filtered in SQL', async () => {
  const transfers = [leg('f0', { role: 'wallet_funding' }), leg('p0', { role: 'parent' })];
  const client = fakeClient({ transfers, events: [] });
  const out = await persistMoovUsageForPeriod(client, { tenant: TENANT, period: PERIOD, persist: true });
  assert.equal(out.nextDay.length, 0);
  assert.equal(client.inserts.length, 0);
  assert.deepEqual(client.calls[0].params[4], ['wallet_funding', 'parent', 'platform_fee']);
  assert.match(client.calls[0].sql, /COALESCE\(leg_role, ''\) <> ALL\(\$5::text\[\]\)/);
});

test('6 only fees billed inside the period count; a preview writes nothing', async () => {
  const transfers = [leg('w0', { hash: 'h1' }), leg('w9', { hash: 'h9' })];
  const events = [
    event('e0', 'w0', { request_hash: 'h1', recipient_index: '0' }),
    event('eSep', 'old', { request_hash: 'h0', recipient_index: '0' }, { at: '2026-09-30T23:59:59.000Z' }),
  ];
  const client = fakeClient({ transfers, events });
  const out = await persistMoovUsageForPeriod(client, { tenant: TENANT, period: PERIOD, persist: false });
  assert.deepEqual(out.nextDay.map((e) => e.id ?? `preview:${e.payment_transfer_id}`).sort(), ['e0', 'preview:w9']);
  assert.equal(client.inserts.length, 0);
});

// SQL 198 (owner 2026-12-17: "$1.00 / $0.75 / $0.50"): a Standard send has its own $0.50 fee, moov_standard.
test('7 the fee type of a speed: Standard is moov_standard only once SQL 198 is applied; Next Day and Same Day as before', () => {
  for (const [speed, before, after] of [
    ['standard', FEE_NEXT_DAY, FEE_STANDARD], ['moov_standard', null, FEE_STANDARD], ['next_day', FEE_NEXT_DAY, FEE_NEXT_DAY],
    ['ach', FEE_NEXT_DAY, FEE_NEXT_DAY], ['same_day', FEE_SAME_DAY, FEE_SAME_DAY], ['instant', null, null],
  ]) {
    assert.equal(feeTypeForTransfer({ speed }), before, speed);
    assert.equal(feeTypeForTransfer({ speed }, { standardFee: true }), after, speed);
  }
  assert.equal(DEFAULT_STANDARD_FEE_CENTS, 50);
});

test('8 after SQL 198 a Standard send with no fee yet is written as moov_standard at 50 cents, once per recipient; before it, as next-day', async () => {
  const transfers = [leg('w0', { hash: 's1' }), leg('b0', { hash: 's1', role: 'send_bank' }), leg('n0', { hash: 'n1', speed: 'next_day' })];
  const after = fakeClient({ transfers, events: [], standardReady: true });
  const out = await persistMoovUsageForPeriod(after, { tenant: TENANT, period: PERIOD, persist: true });
  assert.deepEqual(after.inserts.map((e) => [e.payment_transfer_id, e.event_type, e.unit_price_cents]), [['w0', 'moov_standard', 50], ['n0', 'moov_next_day', 75]]);
  assert.deepEqual([out.standard.length, out.nextDay.length, out.sameDay.length], [1, 1, 0]);
  assert.ok(after.calls.some((c) => /IN \('moov_next_day', 'moov_same_day', 'moov_standard', 'moov_instant'\)/.test(c.sql)));

  for (const standardReady of [false, null]) {
    const before = fakeClient({ transfers, events: [], standardReady });
    const prior = await persistMoovUsageForPeriod(before, { tenant: TENANT, period: PERIOD, persist: true });
    assert.deepEqual(before.inserts.map((e) => [e.payment_transfer_id, e.event_type, e.unit_price_cents]), [['w0', 'moov_next_day', 75], ['n0', 'moov_next_day', 75]]);
    assert.equal(prior.standard.length, 0);
  }
});

test('9 a recipient billed next-day before SQL 198 is not billed again as moov_standard after it', async () => {
  const transfers = [leg('w0', { hash: 'h9' }), leg('b0', { hash: 'h9', role: 'send_bank' })];
  const events = [event('e9', 'w0', { request_hash: 'h9', recipient_index: '0' })];
  const client = fakeClient({ transfers, events, standardReady: true });
  const out = await persistMoovUsageForPeriod(client, { tenant: TENANT, period: PERIOD, persist: true });
  assert.equal(client.inserts.length, 0);
  assert.deepEqual([out.nextDay.map((e) => e.id), out.standard.length], [['e9'], 0]);
  // A moov_standard fee SQL 198's trigger wrote is billed as Standard.
  const written = fakeClient({ transfers, events: [event('e10', 'w0', { request_hash: 'h9', recipient_index: '0' }, { type: 'moov_standard' })], standardReady: true });
  const billed = await persistMoovUsageForPeriod(written, { tenant: TENANT, period: PERIOD, persist: true });
  assert.deepEqual([billed.standard.map((e) => [e.id, e.unit_price_cents]), written.inserts.length], [[['e10', 50]], 0]);
});

test('10 the invoice: Standard disbursements beside next-day and same-day, in the total, the lines and the booked row\'s email', () => {
  const std = [{ id: 's1', unit_price_cents: 50, payment_transfer_id: 't1' }, { id: 's2', unit_price_cents: 50, payment_transfer_id: 't2' }];
  const totals = assembleInvoiceTotals({
    tenant: { ...TENANT, monthly_rate_cents: 0 }, period: PERIOD, checks: [], nextDay: [{ unit_price_cents: 75 }], sameDay: [], standard: std,
  });
  assert.deepEqual([totals.standard_count, totals.standard_usage_cents, totals.standard_rate_cents, totals.usage_total_cents], [2, 100, 50, 175]);
  const invoice = { ok: true, ...totals, lines: { standard: std } };
  assert.deepEqual(invoiceSummaryLines(invoice).find((l) => l.key === FEE_STANDARD), { key: FEE_STANDARD, label: 'Standard disbursements', count: 2, amount_cents: 100 });
  assert.deepEqual(invoiceLineItems(invoice).map((l) => [l.fee_type, l.source, l.unit_price_cents]), [[FEE_STANDARD, 'transfer:t1', 50], [FEE_STANDARD, 'transfer:t2', 50]]);
  // A period without Standard sends lists no Standard line; a row booked before SQL 198 (no columns) neither.
  const none = assembleInvoiceTotals({ tenant: { ...TENANT, monthly_rate_cents: 0 }, period: PERIOD, checks: [], nextDay: [], sameDay: [] });
  assert.equal(invoiceSummaryLines({ ok: true, ...none }).some((l) => l.key === FEE_STANDARD), false);
  assert.deepEqual(occurrenceInvoiceLines({ standard_count: 3, standard_usage_cents: 150 }).find((l) => l.label === 'Standard disbursements'), { label: 'Standard disbursements', count: 3, amount_cents: 150 });
  assert.equal(occurrenceInvoiceLines({ next_day_count: 1, next_day_usage_cents: 75 }).some((l) => l.label === 'Standard disbursements'), false);
});

test('11 the booked row writes SQL 198\'s columns only when the period has a Standard fee', async () => {
  const run = async (invoice, failColumns = []) => {
    const statements = [];
    const client = {
      query: async (sql, params) => {
        statements.push({ sql, params });
        if (/INSERT INTO public\.tenant_maintenance_payments/.test(sql) && failColumns.some((c) => sql.includes(c))) {
          throw Object.assign(new Error('column does not exist'), { code: '42703' });
        }
        if (/INSERT INTO public\.tenant_maintenance_payments/.test(sql)) return { rows: [{ id: 'occ-1' }] };
        return { rows: [] };
      },
    };
    const result = await createOrGetOccurrence(client, {
      tenantId: TENANT.id,
      period: PERIOD,
      readiness: { amountCents: 10100, rateCents: 10000, discountCents: 0, environment: 'sandbox', invoice },
      destination: { accountId: 'acct', paymentMethodId: 'pm' },
    });
    assert.equal(result.occurrence.id, 'occ-1');
    return statements.filter((st) => /INSERT INTO public\.tenant_maintenance_payments/.test(st.sql));
  };
  const base = { usage_total_cents: 100 };
  let inserts = await run(base);
  assert.equal(inserts.length, 1);
  assert.doesNotMatch(inserts[0].sql, /standard_count/);
  assert.equal(inserts[0].params.length, 31);
  const withStandard = { ...base, standard_count: 2, standard_usage_cents: 100 };
  inserts = await run(withStandard);
  assert.match(inserts[0].sql, /failed_deposit_amount_cents,\s+standard_count, standard_usage_cents/);
  assert.deepEqual(inserts[0].params.slice(-2), [2, 100]);
  // With the 2nd mortgage company too: both, SQL 153's first.
  inserts = await run({ ...withStandard, mortgage_ops_second_mortgagee_count: 1, mortgage_ops_second_mortgagee_amount_cents: 500 });
  assert.match(inserts[0].sql, /mortgage_ops_second_mortgagee_count, mortgage_ops_second_mortgagee_amount_cents, standard_count, standard_usage_cents/);
  assert.deepEqual(inserts[0].params.slice(-4), [1, 500, 2, 100]);
  // Without SQL 149's columns: SQL 198's alone after the base.
  inserts = await run(withStandard, ['invoice_fee_count']);
  assert.equal(inserts.length, 2);
  assert.match(inserts[1].sql, /occurrence_kind,\s+standard_count, standard_usage_cents/);
  assert.equal(inserts[1].params.length, 29);
});
