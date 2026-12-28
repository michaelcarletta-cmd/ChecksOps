// Owner, 2026-12-28: a company paid through ChecksOps as a partner and also paid outside ChecksOps was
// tracked as both Partner and Contractor; "keep it all under one Type, like Contractor".
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { partnerTypeLookup } from '../../src/lib/payments/recipientType.ts';
import { sendLedgerRows, sendRecipientReportRows } from '../../src/lib/payments/transferFinanceRows.ts';
import { aggregateRecipientRows, buildPaymentReportingCsv, taxProfileKey } from '../../src/lib/taxYtdSummary.ts';

const read = (rel) => readFileSync(new URL(`../../${rel}`, import.meta.url), 'utf8');
const outside = (name, type, extra = {}) => ({ recipient_name: name, recipient_type: type, ...extra });

test('a partner takes the Type recorded on its outside payments, else Contractor', () => {
  const typeOf = partnerTypeLookup([
    outside('Condition One Commercial, LLC', 'subcontractor'),
    outside('Acme', 'vendor'), outside('Acme', 'supplier'), outside('Acme', 'supplier'),
    outside('Tie Co', 'vendor'), outside('Tie Co', 'supplier'),
    outside('Generic', 'other'), outside('Generic', 'other'), outside('Generic', 'adjuster'),
    outside('Only Other', null),
    outside('Jane Smith', 'insured'),
    { recipient_name: null, recipient_type: null, stakeholder_accounts: { nickname: 'Bank Co', account_type: 'vendor' } },
  ]);
  assert.equal(typeOf('condition one commercial'), 'subcontractor');
  assert.equal(typeOf('Acme Inc'), 'supplier');
  assert.equal(typeOf('Tie Co'), 'vendor'); // newest first
  assert.equal(typeOf('Generic'), 'adjuster');
  assert.equal(typeOf('Only Other'), 'other');
  assert.equal(typeOf('Jane Smith'), 'contractor');
  assert.equal(typeOf('Bank Co'), 'vendor');
  assert.equal(typeOf('Never Paid Outside'), 'contractor');
  assert.equal(typeOf(null, 'Acme'), 'supplier');
  assert.equal(partnerTypeLookup(undefined)('x'), 'contractor');
});

test('Payment History and By Recipient match on the organization name, not the misspelled recorded one', () => {
  const send = (kind) => [{
    id: 'l1', leg_role: 'send_wallet', status: 'completed', amount_cents: 10000, created_at: '2026-11-06T19:06:02Z',
    destination_tenant_id: 'C1', provider_metadata: { recipient_kind: kind, recipient_name: 'Condition One Commrecial' },
  }];
  const names = new Map([['c1', 'Condition One Commercial']]);
  const typeOf = partnerTypeLookup([outside('Condition One Commercial', 'subcontractor')]);
  assert.equal(sendLedgerRows(send('partner'), names, typeOf)[0].recipient_type, 'subcontractor');
  assert.equal(sendRecipientReportRows(send('partner'), names, typeOf)[0].type, 'subcontractor');
  // Vendors keep their own Type.
  assert.equal(sendLedgerRows(send('vendor'), names, typeOf)[0].recipient_type, 'vendor');
});

const at = '2026-04-02T12:00:00Z';
const partner = (id, name, amount) => ({ partner_tenant_id: id, partner_name: name, at, amount });
const paid = (name, type, amount, extra = {}) => ({ ...outside(name, type), settled_at: '2026-05-02T12:00:00Z', amount, ...extra });

test('Tax & 1099: a partner and its outside payments are one row with one total', () => {
  const rows = aggregateRecipientRows({
    partnerPayments: [partner('P1', 'Condition One', 400)],
    payments: [paid('Condition One LLC', 'contractor', 300), paid('Ann Roofing', 'contractor', 50)],
    year: 2026,
  });
  assert.equal(rows.length, 2);
  const [row] = rows;
  assert.equal(row.id, 'partner:p1');
  assert.deepEqual([row.account_type, row.total, row.payment_count, row.monthly[3], row.monthly[4]], ['contractor', 700, 2, 400, 300]);
  // Neither part reaches $600 alone.
  assert.equal(row.needs_1099, true);
  assert.equal(rows.reduce((s, r) => s + r.total, 0), 750);
  assert.match(buildPaymentReportingCsv({ year: 2026, recipients: [row], monthlyTotals: row.monthly, totalPaid: 700 }),
    /"Condition One","ChecksOps Wallet and outside payments","Contractor","Missing: no bank account/);
});

test('Tax & 1099: a merged bank account keeps its holder name and last 4', () => {
  const [row] = aggregateRecipientRows({
    partnerPayments: [partner('P1', 'Condition One', 400)],
    payments: [paid(null, null, 300, { stakeholder_accounts: { id: 'a1', nickname: 'Condition One', custname: 'Condition One Holder', account_type: 'contractor', chk_acct: '123456789' } })],
    year: 2026,
  });
  assert.deepEqual([row.custname, row.chk_acct, row.wallet_org, row.total], ['Condition One Holder', '123456789', false, 700]);
});

test('Tax & 1099: tax info saved under any merged row stays attached', () => {
  const [row] = aggregateRecipientRows({
    partnerPayments: [partner('P1', 'Condition One', 400)], payments: [paid('Condition One', 'contractor', 300)], year: 2026,
  });
  const ext = 'ext:contractor|condition one';
  assert.deepEqual(row.profile_keys, ['partner:p1', ext]);
  assert.equal(taxProfileKey(row, {}), 'partner:p1');
  assert.equal(taxProfileKey(row, { [ext]: { tin_on_file: false } }), ext);
  assert.equal(taxProfileKey(row, { 'partner:p1': { tin_on_file: false }, [ext]: { tin_on_file: true } }), ext);
});

test('Tax & 1099: homeowners, vendors, unnamed partners and same-named partners are never merged', () => {
  const ids = (input) => aggregateRecipientRows({ year: 2026, ...input }).map((r) => r.id).sort();
  assert.equal(ids({ partnerPayments: [partner('P1', 'Jane', 1)], payments: [paid('Jane', 'insured', 1)] }).length, 2);
  assert.equal(ids({ partnerPayments: [partner('P1', 'Acme', 1)], vendorPayments: [{ vendor_tenant_id: 'V1', vendor_name: 'Acme', at, amount: 1 }] }).length, 2);
  assert.equal(ids({ partnerPayments: [partner('P1', null, 1)], payments: [paid('Partner', 'contractor', 1)] }).length, 2);
  assert.equal(ids({ partnerPayments: [partner('P1', 'Acme', 1), partner('P2', 'Acme LLC', 1)], payments: [paid('Acme', 'contractor', 1)] }).length, 3);
});

test('screens: all three use the one lookup, and "Partner" is not a Type to pick', () => {
  for (const f of ['PaymentLedger', 'RecipientReport', 'TaxSummary']) {
    assert.match(read(`src/components/ledger/${f}.tsx`), /const partnerType = usePartnerType\(\);/, f);
  }
  assert.doesNotMatch(read('src/components/ledger/PaymentLedger.tsx'), /Object\.entries\(ACCOUNT_TYPE_LABELS\)\.map/);
  assert.doesNotMatch(read('src/components/ledger/RecipientReport.tsx'), /Object\.entries\(TYPE_LABELS\)\.map/);
});
