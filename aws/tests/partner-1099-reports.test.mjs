// Tax & 1099 includes partner payments (owner, 2026-12-06: "Tax / 1099 I want partner payments to
// appear on it"). Check-bound sends to a partner organization are grouped by partner (name from
// tenants_public), summed per year, and listed with a "Partner (ChecksOps)" type, like vendors: no bank
// account and no TIN unless the payer enters one. A send counted as a vendor's is never counted twice.
// The receiving partner's side is unchanged (income, not 1099). The CSV still carries no tax identifier.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  ACCOUNT_TYPE_LABELS,
  LEGACY_INFORMATIONAL_1099_TYPES,
  PARTNER_ORG_DETAIL,
  PARTNER_ORG_TYPE,
  WALLET_ORG_TYPES,
  aggregateRecipientRows,
  buildPaymentReportingCsv,
  csvContainsTin,
  partnerRecipientRowKey,
} from '../../src/lib/taxYtdSummary.ts';
import { partnerSendTaxPayments, vendorSendTaxPayments } from '../../src/lib/payments/transferFinanceRows.ts';

const taxSummary = readFileSync(new URL('../../src/components/ledger/TaxSummary.tsx', import.meta.url), 'utf8');

const leg = (id, over = {}) => ({
  id,
  check_id: 'c1',
  leg_role: 'send_wallet',
  status: 'completed',
  amount_cents: 20000,
  created_at: '2026-04-01T10:00:00Z',
  completed_at: '2026-04-02T10:00:00Z',
  destination_tenant_id: 'P1',
  provider_metadata: { purpose: 'send', request_hash: `h-${id}`, recipient_index: 0, recipient_kind: 'partner', recipient_id: 'P1', recipient_name: 'Freedom Roofing LLC' },
  ...over,
});

test('partner sends count once each; vendor sends, payroll and unaccepted legs never', () => {
  const legs = [
    leg('a'),
    // Same send, bank leg of the shortfall: one $250 payment.
    leg('a2', { leg_role: 'send_bank', amount_cents: 5000, provider_metadata: { ...leg('a').provider_metadata } }),
    // A recorded vendor payment is the vendor's, not a partner's.
    leg('v', { destination_tenant_id: 'V1', provider_metadata: { purpose: 'send', request_hash: 'h-v', recipient_index: 0, recipient_kind: 'vendor', recipient_id: 'V1' } }),
    // No recorded kind: a vendor payee's organization is a vendor payment; any other organization is a partner.
    leg('u', { destination_tenant_id: 'V2', provider_metadata: { purpose: 'send', request_hash: 'h-u', recipient_index: 0 } }),
    leg('w', { destination_tenant_id: 'P9', provider_metadata: { purpose: 'send', request_hash: 'h-w', recipient_index: 0 } }),
    leg('r', { provider_metadata: { ...leg('r').provider_metadata, purpose: 'payroll' } }),
    leg('f', { status: 'failed' }),
  ];
  const names = new Map([['P1', 'Freedom Roofing'], ['P9', 'Condition One']]);
  const partners = partnerSendTaxPayments(legs, { vendorTenantIds: ['v2'], names });
  assert.deepEqual(partners.map((p) => [p.partner_tenant_id, p.partner_name, p.amount]).sort(), [
    ['P1', 'Freedom Roofing', 250],
    ['P9', 'Condition One', 200],
  ]);
  // No payment is on both lists.
  const vendors = vendorSendTaxPayments(legs, { vendorTenantIds: ['v2'], names });
  assert.deepEqual(vendors.map((p) => p.vendor_tenant_id).sort(), ['V1', 'V2']);
  // The name falls back to the recorded one, never the "Partner" placeholder.
  assert.equal(partnerSendTaxPayments([leg('a')])[0].partner_name, 'Freedom Roofing LLC');
  assert.equal(partnerSendTaxPayments([leg('n', { provider_metadata: { purpose: 'send', request_hash: 'h-n', recipient_kind: 'partner' } })])[0].partner_name, null);
});

test('aggregate: one row per partner, per year, with the $600 flag, next to vendors', () => {
  const partnerPayments = [
    { partner_tenant_id: 'p1', partner_name: null, at: '2026-04-02T10:00:00Z', amount: 250 },
    { partner_tenant_id: 'P1', partner_name: 'Freedom Roofing', at: '2026-09-02T10:00:00Z', amount: 400 },
    { partner_tenant_id: 'P1', partner_name: 'Freedom Roofing', at: '2025-12-31T10:00:00Z', amount: 9000 },
  ];
  const vendorPayments = [{ vendor_tenant_id: 'P1', vendor_name: 'Freedom Roofing', at: '2026-05-01T10:00:00Z', amount: 100 }];
  const rows = aggregateRecipientRows({ partnerPayments, vendorPayments, year: 2026 });
  const byId = Object.fromEntries(rows.map((r) => [r.id, r]));
  const p = byId[partnerRecipientRowKey('P1')];
  assert.equal(p.id, 'partner:p1');
  assert.equal(p.nickname, 'Freedom Roofing');
  assert.equal(p.custname, PARTNER_ORG_DETAIL);
  assert.equal(p.account_type, PARTNER_ORG_TYPE);
  assert.equal(p.total, 650);
  assert.equal(p.payment_count, 2);
  assert.equal(p.monthly[3], 250);
  assert.equal(p.monthly[8], 400);
  assert.equal(p.requires_1099, true);
  assert.equal(p.needs_1099, true);
  // The vendor row of the same organization stays its own row.
  assert.equal(byId['vendor:p1'].total, 100);
  assert.equal(rows.length, 2);
});

test('labels and CSV: "Partner (ChecksOps)", no bank account shown as missing, no TIN column', () => {
  assert.equal(ACCOUNT_TYPE_LABELS[PARTNER_ORG_TYPE], 'Partner (ChecksOps)');
  assert.ok(LEGACY_INFORMATIONAL_1099_TYPES.includes(PARTNER_ORG_TYPE));
  assert.ok(WALLET_ORG_TYPES.includes(PARTNER_ORG_TYPE));
  const rows = aggregateRecipientRows({ partnerPayments: [{ partner_tenant_id: 'P1', partner_name: 'Freedom Roofing', at: '2026-01-05T12:00:00Z', amount: 650 }], year: 2026 });
  const csv = buildPaymentReportingCsv({ year: 2026, recipients: rows, monthlyTotals: rows[0].monthly, totalPaid: 650 });
  const line = csv.split('\n')[1];
  assert.match(line, /^"Freedom Roofing","Partner · ChecksOps balance","Partner \(ChecksOps\)","Missing: no bank account \(ChecksOps balance\)",/);
  assert.match(line, /"650\.00","1","YES"$/);
  assert.equal(csvContainsTin(csv), false);
});

test('Tax & 1099 screen passes partner payments, read for every tenant, into the rows', () => {
  assert.match(taxSummary, /partnerSendTaxPayments\(organizationSends\?\.legs, \{/);
  assert.match(taxSummary, /enabled: !!tenant\?\.id,/);
  assert.match(taxSummary, /payrollRuns, vendorPayments, partnerPayments, year \}\)/);
});
