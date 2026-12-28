// Owner, 2026-12-01, three reports from the disbursement screens:
//
// 1. "For the payment disbursement section make that box longer so it shows the full amount"
//    (the amount box beside the percent box cut "18092.94" off).
// 2. "When a payment is disbursed it says will be received by recipient in 1-3 business days but
//    we are choosing same day or next day, change the wording to Payment Successful."
// 3. "When we submit a payment to a partner it does not show the customer name on payment history
//    only shows the carrier. When I click disburse outside of checksops it accurately shows the
//    customer and carrier. Make it show the same customer and carrier when paid to a partner."
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { sendLedgerRows } from '../../src/lib/payments/transferFinanceRows.ts';
import { depositCaseIds, depositCustomerName, depositPartyLabel } from '../../src/lib/depositCustomerLabel.ts';

const read = (rel) => readFileSync(new URL(`../../${rel}`, import.meta.url), 'utf8');
const ledger = read('src/components/ledger/PaymentLedger.tsx');
const hook = read('src/hooks/useTransferFinance.ts');
const consoleSrc = read('src/components/disbursement/DisbursementConsole.tsx');
const partnerPanel = read('src/components/payments/PartnerSendPanel.tsx');
const sends = read('src/lib/payments/sends.ts');

const PARTNER = '11111111-1111-4111-8111-111111111111';
const CASE = '22222222-2222-4222-8222-222222222222';
const leg = (over = {}) => ({
  id: 'leg-1',
  check_id: 'check-1',
  amount_cents: 1809294,
  status: 'completed',
  leg_role: 'send_wallet',
  created_at: '2026-11-30T15:00:00Z',
  completed_at: '2026-11-30T15:00:05Z',
  destination_tenant_id: PARTNER,
  provider_metadata: { request_hash: 'h1', recipient_index: 0, recipient_kind: 'partner', recipient_name: 'Condition One' },
  check: {
    check_number: '1001',
    carrier_name: 'TRAVELERS',
    case_id: CASE,
    claims: { claim_number: 'CLM-1', policyholder_name: 'Jane Homeowner' },
    check_payees: [
      { payee_type: 'insured', payee_name: 'Jane Homeowner' },
      { payee_type: 'contractor', payee_name: 'Freedom Roofing' },
    ],
  },
  ...over,
});

// The ledger's label for a row's check, as PaymentLedger builds it.
const partyOf = (row, caseNames) => {
  const check = row.disbursement_batches?.check_intake_items;
  return depositPartyLabel({ customerName: depositCustomerName(check, caseNames), carrierName: check?.carrier_name });
};

test('a partner send row carries its check, so the customer is primary and the carrier secondary', () => {
  const [row] = sendLedgerRows([leg()]);
  assert.equal(row.source, 'send');
  assert.equal(row.recipient_name, 'Condition One');
  assert.deepEqual(partyOf(row), { primary: 'Jane Homeowner', secondary: 'TRAVELERS' });
  // The same check under a recorded external payment (a split row) is labeled identically.
  const split = { disbursement_batches: { check_intake_items: leg().check } };
  assert.deepEqual(partyOf(split), partyOf(row));
});

test('the customer of a send falls back like any deposited check: case insured, then policyholder, then carrier', () => {
  const noPayees = leg({ check: { ...leg().check, check_payees: [], claims: null } });
  const [row] = sendLedgerRows([noPayees]);
  const check = row.disbursement_batches.check_intake_items;
  assert.deepEqual(depositCaseIds([check]), [CASE]);
  assert.deepEqual(partyOf(row, new Map([[CASE, 'John Insured']])), { primary: 'John Insured', secondary: 'TRAVELERS' });

  const policyholderOnly = leg({ check: { ...leg().check, check_payees: [], case_id: null } });
  assert.deepEqual(partyOf(sendLedgerRows([policyholderOnly])[0]), { primary: 'Jane Homeowner', secondary: 'TRAVELERS' });

  // No customer on the check at all: the carrier stays primary, as before.
  const carrierOnly = leg({ check: { check_number: '1001', carrier_name: 'TRAVELERS' } });
  assert.deepEqual(partyOf(sendLedgerRows([carrierOnly])[0]), { primary: 'TRAVELERS', secondary: null });
});

test('Payment History labels send rows with the rule it uses for recorded external payments', () => {
  // The sent check is read with its case, so the case's insured name can be looked up.
  assert.match(hook, /SEND_CHECK_COLUMNS = `id, check_number, carrier_name, case_id, \$\{CHECK_CLIENT_COLUMNS\}`/);
  // Splits and sends go through one labeling pass, and both feed the case lookup.
  assert.match(ledger, /const sendRows = useMemo\(\s*\(\) => inRange\(sendLedgerRows\(sentLegs, sendOrgNames, partnerType\), \(r\) => r\.created_at, dateFilters\)/);
  assert.match(ledger, /depositCaseIds\(\[\.\.\.splitPayments, \.\.\.sendRows\]\.map\(\(p\) => p\.disbursement_batches\?\.check_intake_items\)\)/);
  assert.match(
    ledger,
    /\.\.\.\[\.\.\.splitPayments, \.\.\.sendRows\]\.map\(\(p\) => \{[\s\S]*?depositCustomerName\(check, caseInsuredNames\)[\s\S]*?depositPartyLabel\(\{ customerName, carrierName: check\.carrier_name, formatCarrier: displayCase \}\)/,
  );
  // Sends are listed once: not appended again outside the labeling pass.
  assert.equal(ledger.match(/sendLedgerRows\(sentLegs/g).length, 1);
  // The cell and the export read the label, whatever the row's source.
  assert.match(ledger, /p\._party\?\.primary \?\?/);
  assert.match(ledger, /p\.source === "payroll" \? "—" : \(p\._customerName \?\? "—"\)/);
});

test('a finished send says "Payment Successful" and never the 1–3 business days note', () => {
  assert.match(sends, /export const PAYMENT_SUCCESS_TITLE = "Payment Successful";/);
  for (const [name, src] of [['DisbursementConsole', consoleSrc], ['PartnerSendPanel', partnerPanel]]) {
    assert.match(src, /import \{ PAYMENT_SUCCESS_TITLE, sendPayment, SendPaymentError/, name);
    // The server's success message is not shown on success.
    assert.doesNotMatch(src, /result\??\.message/, name);
    assert.doesNotMatch(src, /title: "Payment sent"/, name);
    assert.doesNotMatch(src, /business days/i, name);
    // Failure wording is unchanged.
    assert.match(src, /"Payment not sent"/, name);
    assert.match(src, /"Only some payments were sent"/, name);
    assert.match(src, /"We're not sure this payment went through\. Check the payment history before you try again\."/, name);
  }
  assert.match(partnerPanel, /onSuccess: \(\) => \{[\s\S]{0,400}?toast\(\{ title: PAYMENT_SUCCESS_TITLE \}\);/);
  assert.match(consoleSrc, /return \{ rail: "moov" as const, note: null \};/);
  assert.match(consoleSrc, /title: result\?\.rail === "external" \? "External payment recorded" : PAYMENT_SUCCESS_TITLE,/);
  // A recorded external payment keeps its own wording.
  assert.match(consoleSrc, /note: "External payment recorded\. No money was moved by ChecksOps\."/);
});

test('the disbursement amount box is wide enough for a full amount and the row wraps on a phone', () => {
  const amount = consoleSrc.match(/className="([^"]*)"\s*\n\s*aria-label=\{`Amount for \$\{acct\.nickname\}`\}/);
  assert.ok(amount, 'amount input');
  const amountClasses = amount[1].split(/\s+/);
  assert.ok(amountClasses.includes('w-36'), amount[1]);
  assert.ok(!amountClasses.includes('w-24'), amount[1]);
  const percent = consoleSrc.match(/className="([^"]*)"\s*\n\s*aria-label=\{`Percent of check for \$\{acct\.nickname\}`\}/);
  assert.ok(percent && percent[1].split(/\s+/).includes('w-16'), 'percent input keeps its width');
  // The row wraps instead of squeezing the payee name or scrolling sideways: the name keeps a
  // minimum width and the inputs move to their own line, right-aligned.
  assert.match(consoleSrc, /<div key=\{acct\.id\} className=\{`flex flex-wrap items-center gap-2 rounded-md/);
  assert.match(consoleSrc, /<div className="flex-1 min-w-\[9rem\]">/);
  assert.match(consoleSrc, /<div className="flex items-center gap-1 flex-shrink-0 ml-auto">\s*<span className="text-xs text-muted-foreground">\$<\/span>/);
});
