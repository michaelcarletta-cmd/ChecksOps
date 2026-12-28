/**
 * Owner 2026-11-06: "include partner payments as income not tax. Payment being sent to partners or anyone is an
 * expense for that company and any money coming in is income." A send writes payment_transfers legs under the
 * sender's tenant_id (no disbursement split), so Payments & Financials counted neither side; the recipient reads its
 * incoming legs through SQL 144's get_tenant_incoming_transfers (src/lib/payments/transferFinanceRows.ts).
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  ACCEPTED_SEND_STATUSES,
  INCOMING_TRANSFERS_RPC,
  fetchIncomingTransfers,
  incomingBySender,
  incomingClaimNumber,
  incomingCustomerName,
  incomingFundsReceivedRows,
  incomingLedgerRows,
  incomingPayments,
  incomingRevenueRows,
  incomingRevenueTotal,
  incomingWalletActivity,
  isPaidSendLeg,
  receivedCheckIds,
  sendExpenseRows,
  sendExpenseTotal,
  sendLedgerRows,
  fetchOrganizationNames,
  sendRecipientOrganizationIds,
  sendRecipientReportRows,
  sentPayments,
} from '../../src/lib/payments/transferFinanceRows.ts';
import { recipientTotalsByName } from '../../src/lib/payments/activeStakeholders.ts';

const read = (rel) => readFileSync(new URL(`../../${rel}`, import.meta.url), 'utf8');
const send = read('aws/functions/api/providers/production/moov-send.mjs');

const leg = (id, extra = {}) => ({
  id, check_id: 'chk-1', leg_role: 'send_wallet', status: 'submitted', amount_cents: 640520,
  created_at: '2026-11-06T19:06:01Z', submitted_at: '2026-11-06T19:06:02Z', completed_at: null,
  destination_tenant_id: 'c1-tenant',
  provider_metadata: { request_hash: 'h1', recipient_index: 0, recipient_kind: 'partner', recipient_id: 'c1-tenant', recipient_name: 'Condition One Commrecial' },
  check: { check_number: '1001', carrier_name: 'State Farm' },
  ...extra,
});
// The Freedom -> Condition One send of 2026-11-06 (read-only production facts): two legs, both submitted.
const FREEDOM_LEGS = [leg('w'), leg('b', { leg_role: 'send_bank', amount_cents: 190180 })];

test('sender: a send leg counts once Moov accepted it (the server\'s ACCEPTED set); payroll legs are left to payroll_runs', () => {
  assert.match(send, /const ACCEPTED = new Set\(\['submitted', 'pending', 'processing', 'completed'\]\);/);
  assert.deepEqual([...ACCEPTED_SEND_STATUSES].sort(), ['completed', 'pending', 'processing', 'submitted']);
  for (const status of ['ready', 'submitting', 'unknown', 'failed', 'canceled', 'returned']) assert.equal(isPaidSendLeg(leg('x', { status })), false, status);
  assert.equal(isPaidSendLeg(leg('x', { leg_role: 'wallet_funding' })), false);
  assert.equal(isPaidSendLeg(leg('x', { provider_metadata: { purpose: 'payroll' } })), false);
  // The send server tags payroll legs exactly so.
  assert.match(send, /\.\.\.\(payroll \? \{ purpose: 'payroll', payroll_run_id: payrollRunId \} : \{\}\)/);
});

test('sender: the wallet and bank legs of one recipient are one payment and one expense row; partial sends count', () => {
  const [p, ...rest] = sentPayments(FREEDOM_LEGS);
  assert.deepEqual(rest, []);
  assert.equal(p.amountCents, 830700);
  assert.equal(p.recipientName, 'Condition One Commrecial');
  assert.equal(p.recipientKind, 'partner');
  assert.equal(p.completed, false);
  assert.deepEqual(p.sources.sort(), ['balance', 'bank']);
  assert.deepEqual(sendExpenseTotal([...FREEDOM_LEGS, leg('f', { status: 'failed', provider_metadata: { request_hash: 'h2' } })]), { total: 8307, count: 1 });
  const [row] = sendExpenseRows(FREEDOM_LEGS);
  assert.deepEqual({ ...row, key: undefined }, {
    key: undefined, kind: 'send', at: '2026-11-06T19:06:02Z', title: 'Condition One Commrecial',
    subtitle: 'Payment sent to partner · from balance and bank', reference: 'Ck #1001', amount: 8307, status: 'Sent',
  });
  const done = sendExpenseRows([leg('w', { status: 'completed', completed_at: '2026-11-06T20:00:00Z' })])[0];
  assert.equal(done.status, 'Settled');
  // Two recipients of one send are two payments.
  assert.equal(sentPayments([leg('a'), leg('c', { provider_metadata: { request_hash: 'h1', recipient_index: 1, recipient_kind: 'stakeholder', recipient_id: 's1', recipient_name: 'Roofer' } })]).length, 2);
  const [ledger] = sendLedgerRows(FREEDOM_LEGS);
  assert.equal(ledger.source, 'send');
  assert.equal(ledger.status, 'settled');
  assert.equal(ledger.send_status, 'in_transit');
  assert.equal(ledger.recipient_type, 'contractor');
  assert.equal(ledger.disbursement_batches.check_intake_items.check_number, '1001');
  assert.ok(ledger.id.startsWith('send:'));
  const [byRecipient] = sendRecipientReportRows(FREEDOM_LEGS);
  assert.deepEqual([byRecipient.name, byRecipient.type, byRecipient.amount, byRecipient.status, byRecipient.method], ['Condition One Commrecial', 'contractor', 8307, 'settled', 'send']);
});

// Owner 2026-11-15: Condition One was paid as a contractor (split rows) and as a partner (a send
// recorded with its Moov account name "Condition One Commrecial") and showed as two recipients.
const contractorSplitRow = { name: 'Condition One Commercial', type: 'contractor', amount: 500, date: '2026-11-08T10:00:00Z', status: 'settled', method: 'ach' };

test('recipient report: a partner send is named after the partner organization and merges with its contractor rows', () => {
  assert.deepEqual(sendRecipientOrganizationIds(FREEDOM_LEGS), ['c1-tenant']);
  const orgNames = new Map([['c1-tenant', 'Condition One Commercial']]);
  const sendRows = sendRecipientReportRows(FREEDOM_LEGS, orgNames);
  assert.deepEqual(sendRows.map((r) => [r.name, r.type, r.amount]), [['Condition One Commercial', 'contractor', 8307]]);
  const rows = recipientTotalsByName([contractorSplitRow, ...sendRows]);
  assert.equal(rows.length, 1);
  assert.deepEqual({ name: rows[0].name, types: rows[0].types, total: rows[0].total, count: rows[0].count, sendCount: rows[0].sendCount }, {
    name: 'Condition One Commercial', types: ['contractor'], total: 8807, count: 2, sendCount: 1,
  });
  // The map is keyed by lower-case id; the leg's id is matched case-insensitively.
  const upper = FREEDOM_LEGS.map((l) => ({ ...l, destination_tenant_id: 'C1-TENANT' }));
  assert.equal(sendRecipientReportRows(upper, orgNames)[0].name, 'Condition One Commercial');
  // Only partner and vendor sends take the organization name; a stakeholder send keeps its recorded name.
  const stakeholder = leg('s', { destination_tenant_id: null, provider_metadata: { request_hash: 'h9', recipient_kind: 'stakeholder', recipient_id: 'c1-tenant', recipient_name: 'Roofer' } });
  assert.equal(sendRecipientReportRows([stakeholder], orgNames)[0].name, 'Roofer');
  // The other finance views keep the recorded name.
  assert.equal(sendExpenseRows(FREEDOM_LEGS)[0].title, 'Condition One Commrecial');
});

test('recipient report: with no organization name the partner send keeps its recorded name', () => {
  for (const orgNames of [undefined, null, new Map(), new Map([['other-tenant', 'Someone Else']]), new Map([['c1-tenant', '  ']])]) {
    assert.equal(sendRecipientReportRows(FREEDOM_LEGS, orgNames)[0].name, 'Condition One Commrecial');
  }
  const rows = recipientTotalsByName([contractorSplitRow, ...sendRecipientReportRows(FREEDOM_LEGS)]);
  assert.deepEqual(rows.map((r) => r.name).sort(), ['Condition One Commercial', 'Condition One Commrecial']);
});

test('recipient report: organization names come from tenants_public once for all ids; a failed lookup leaves them empty', async () => {
  const calls = [];
  const client = (result) => ({
    from(table) {
      return { select(columns) { return { in(column, ids) { calls.push([table, columns, column, ids]); return typeof result === 'function' ? result() : Promise.resolve(result); } }; } };
    },
  });
  const names = await fetchOrganizationNames(client({ data: [{ id: 'C1-Tenant', name: 'Condition One Commercial' }, { id: 'x', name: null }], error: null }), ['C1-Tenant', 'x']);
  assert.deepEqual([...names], [['c1-tenant', 'Condition One Commercial']]);
  assert.deepEqual(calls, [['tenants_public', 'id, name', 'id', ['C1-Tenant', 'x']]]);
  assert.equal((await fetchOrganizationNames(client({ data: null, error: { message: 'denied' } }), ['a'])).size, 0);
  assert.equal((await fetchOrganizationNames(client(() => { throw new Error('offline'); }), ['a'])).size, 0);
  calls.length = 0;
  assert.equal((await fetchOrganizationNames(client({ data: [], error: null }), [])).size, 0);
  assert.deepEqual(calls, []);

  const report = read('src/components/ledger/RecipientReport.tsx');
  assert.match(report, /const \{ data: sendOrgNames \} = useSendRecipientOrgNames\(sentLegs\);/);
  assert.match(report, /sendRecipientReportRows\(sentLegs, sendOrgNames, partnerType\)/);
  const hook = read('src/hooks/useTransferFinance.ts');
  assert.match(hook, /queryFn: \(\) => fetchOrganizationNames\(supabase, ids\)/);
});

const incoming = (id, extra = {}) => ({
  id, amount_cents: 640520, status: 'submitted', environment: 'production', leg_role: 'send_wallet',
  created_at: '2026-11-06T19:06:01Z', submitted_at: '2026-11-06T19:06:02Z', completed_at: null,
  check_id: 'chk-1', sender_tenant_id: 'freedom', sender_name: 'Freedom Adjustment',
  check_number: '1001', carrier_name: 'State Farm', property_address: '1 Main St', funds_type: 'dwelling', check_amount: 9029.35,
  claim_id: 'cl-1', detected_claim_number: 'D-1', payee_line: 'Deen Bandhu & Freedom Adjustment', claim_number: 'CL-1', policyholder_name: 'Deen Bandhu',
  ...extra,
});
const C1_ROWS = [incoming('w'), incoming('b', { leg_role: 'send_bank', amount_cents: 190180 })];

test('recipient: the checks it was paid from are those with a send that was not returned', () => {
  // Owner report 2026-11-12 (Deen Bandhu, Albert Aggrey): Freedom sent money to Condition One from
  // a shared check; it showed under Funds Released for Freedom and still under Deposited for
  // Condition One, because a send leaves check_stage at deposited.
  assert.deepEqual([...receivedCheckIds(C1_ROWS)], ['chk-1']);
  assert.deepEqual([...receivedCheckIds([
    incoming('r', { status: 'returned', check_id: 'chk-returned' }),
    incoming('f', { status: 'failed', check_id: 'chk-failed' }),
    incoming('n', { check_id: null }),
    incoming('c', { status: 'completed', check_id: 'chk-2' }),
  ])], ['chk-2']);
  assert.deepEqual([...receivedCheckIds(null)], []);
  const page = read('src/pages/CheckCommandCenter.tsx');
  assert.match(page, /const receivedFromCheckIds = useMemo\(\(\) => receivedCheckIds\(incomingTransfers\), \[incomingTransfers\]\);/);
  // Deposited drops a shared check this organization was paid from; an own check is not affected.
  assert.match(page, /if \(\(c as \{ _shared\?: boolean \}\)\._shared && receivedFromCheckIds\.has\(c\.id\)\) return false;/);
  // The server's Deposited total still counts it (check_stage deposited): leave it out.
  assert.match(page, /const receivedDeposited = sentStillDeposited\(sharedChecks as any\[\], receivedFromCheckIds\);/);
  assert.match(page, /server - sentDeposited\.count - receivedDeposited\.count/);
  assert.match(page, /server - sentDeposited\.total - receivedDeposited\.total/);
  // The hook is read before the lane filters that use it.
  assert.ok(page.indexOf('useIncomingTransfers(tenantId)') < page.indexOf('const depositedFromAll'));
});

test('recipient: the legs of one send are one incoming payment; income counts accepted legs, never returned ones', () => {
  const [p, ...rest] = incomingPayments(C1_ROWS);
  assert.deepEqual(rest, []);
  assert.equal(p.amountCents, 830700);
  assert.equal(p.senderName, 'Freedom Adjustment');
  assert.equal(p.status, 'in_transit');
  assert.equal(p.counted, true);
  assert.deepEqual(incomingRevenueTotal(C1_ROWS), { total: 8307, count: 1 });
  const returned = incoming('r', { status: 'returned', amount_cents: 5000, created_at: '2026-11-05T10:00:00Z' });
  const ignored = ['ready', 'failed', 'canceled', 'unknown'].map((status, i) => incoming(`x${i}`, { status, created_at: `2026-11-0${i + 1}T00:00:00Z` }));
  assert.deepEqual(incomingRevenueTotal([...C1_ROWS, returned, ...ignored]), { total: 8307, count: 1 });
  const rows = incomingRevenueRows([...C1_ROWS, returned]);
  assert.equal(rows.length, 1);
  assert.deepEqual({ ...rows[0], key: undefined }, {
    key: undefined, at: '2026-11-06T19:06:02Z', title: 'Deen Bandhu', subtitle: 'Partner payment from Freedom Adjustment · State Farm · Claim #CL-1', reference: '1001', amount: 8307, status: 'In transit',
  });
  // A check the sender does not share comes back without its claim and payee line: the sender stays the title.
  const unshared = { claim_number: null, detected_claim_number: null, policyholder_name: null, payee_line: null };
  assert.deepEqual(
    incomingRevenueRows([incoming('u', unshared)]).map((r) => [r.title, r.subtitle]),
    [['Freedom Adjustment', 'Partner payment · State Farm']],
  );
  assert.equal(incomingRevenueRows([incoming('d', { status: 'completed', completed_at: '2026-11-06T21:00:00Z' })])[0].status, 'Received');
  // Payment History: received rows, the returned one shown but not counted.
  const ledger = incomingLedgerRows([...C1_ROWS, returned]);
  // Owner 2026-12-03: Payment History shows who the partner payment was received for.
  assert.deepEqual(ledger.map((r) => [r.senderName, r.customerName, r.claimNumber]), [
    ['Freedom Adjustment', 'Deen Bandhu', 'CL-1'], ['Freedom Adjustment', 'Deen Bandhu', 'CL-1'],
  ]);
  assert.deepEqual(incomingLedgerRows([incoming('u', unshared)]).map((r) => [r.customerName, r.claimNumber]), [[null, null]]);
  assert.deepEqual(ledger.map((r) => [r.status, r.counted, r.amount]), [['in_transit', true, 8307], ['returned', false, 50]]);
  assert.deepEqual(incomingBySender([...C1_ROWS, returned]), [{ name: 'Freedom Adjustment', total: 8307, count: 1, last: '2026-11-06T19:06:02Z' }]);
  assert.deepEqual(incomingBySender(C1_ROWS, () => false), []);
});

test('recipient: Recent Wallet Activity credits "From <sender>", pending until completed, returned as returned, this environment only', () => {
  const rows = incomingWalletActivity([
    ...C1_ROWS,
    incoming('d', { status: 'completed', completed_at: '2026-11-06T21:00:00Z', created_at: '2026-11-06T20:59:00Z', amount_cents: 100 }),
    incoming('r', { status: 'returned', created_at: '2026-11-04T10:00:00Z', amount_cents: 5000 }),
    incoming('s', { environment: 'sandbox', created_at: '2026-11-03T10:00:00Z' }),
  ], { environment: 'production' });
  assert.deepEqual(rows.map((r) => [r.title, r.status, r.amountCents]), [
    ['From Freedom Adjustment', 'completed', 100],
    ['From Freedom Adjustment', 'pending', 830700],
    ['From Freedom Adjustment', 'returned', 5000],
  ]);
  // Owner 2026-12-03: "the wallet activity shows partner payment but not who the claim check file is for".
  assert.equal(rows[1].subtitle, 'Partner payment · For Deen Bandhu · Check 1001');
  const noName = { claim_number: null, detected_claim_number: null, policyholder_name: null, payee_line: null };
  assert.equal(incomingWalletActivity([incoming('u', noName)])[0].subtitle, 'Partner payment · Check 1001');
  assert.equal(incomingWalletActivity([incoming('u', { ...noName, check_number: null, carrier_name: null })])[0].subtitle, 'Partner payment');
});

test('recipient: the customer of an incoming payment is the policyholder, else the insured on the payee line', () => {
  assert.equal(incomingCustomerName(incoming('a')), 'Deen Bandhu');
  assert.equal(incomingCustomerName(incoming('a', { policyholder_name: '  ' })), 'Deen Bandhu', 'parsed from "Deen Bandhu & Freedom Adjustment"');
  assert.equal(incomingCustomerName(incoming('a', { policyholder_name: null, payee_line: 'Albert  Aggrey and Some Bank' })), 'Albert Aggrey');
  assert.equal(incomingCustomerName(incoming('a', { policyholder_name: null, payee_line: null })), null);
  assert.equal(incomingCustomerName(null), null);
  assert.equal(incomingClaimNumber(incoming('a')), 'CL-1');
  assert.equal(incomingClaimNumber(incoming('a', { claim_number: null })), 'D-1');
  assert.equal(incomingClaimNumber(incoming('a', { claim_number: null, detected_claim_number: '' })), null);
  // The legs of one payment share the check: the first leg that has a name gives it.
  const [p] = incomingPayments([incoming('w', { policyholder_name: null, payee_line: null }), incoming('b', { leg_role: 'send_bank' })]);
  assert.equal(p.customerName, 'Deen Bandhu');
  assert.equal(p.claimNumber, 'CL-1');
  // Payment History's received table shows it.
  const ledger = read('src/components/ledger/PaymentLedger.tsx');
  assert.match(ledger, /depositPartyLabel\(\{ customerName: r\.customerName, carrierName: r\.carrier,/);
  assert.match(ledger, /<th className="text-left p-3 font-medium">Customer \/ Carrier<\/th>/);
});

test('recipient: Funds Received lane rows open the check only when its context came back (a shared check)', () => {
  const [shared] = incomingFundsReceivedRows(C1_ROWS);
  assert.equal(shared.amount, 8307);
  assert.equal(shared.sender.name, 'Freedom Adjustment');
  assert.equal(shared._incomingStatus, 'in_transit');
  assert.equal(shared.settled_at, null);
  assert.equal(shared.disbursement_batches.check_intake_item_id, 'chk-1');
  assert.equal(shared.disbursement_batches.check_intake_items.check_number, '1001');
  assert.equal(shared.disbursement_batches.check_intake_items.claims.policyholder_name, 'Deen Bandhu');
  const unshared = incomingFundsReceivedRows([incoming('u', { check_number: null, carrier_name: null, property_address: null })])[0];
  assert.equal(unshared.disbursement_batches.check_intake_item_id, null);
});

test('the read degrades to no rows while SQL 144 or its API is not live', async () => {
  assert.equal(INCOMING_TRANSFERS_RPC, 'get_tenant_incoming_transfers');
  const calls = [];
  const client = (reply) => ({ rpc: async (name, args) => { calls.push([name, args]); if (reply instanceof Error) throw reply; return reply; } });
  assert.deepEqual(await fetchIncomingTransfers(client({ data: null, error: { code: '403', message: 'rpc_disabled' } }), 't1'), []);
  assert.deepEqual(await fetchIncomingTransfers(client(new Error('network')), 't1'), []);
  assert.deepEqual(await fetchIncomingTransfers(client({ data: { not: 'an array' }, error: null }), 't1'), []);
  assert.deepEqual(await fetchIncomingTransfers(client({ data: C1_ROWS, error: null }), 't1'), C1_ROWS);
  assert.deepEqual(calls[0], ['get_tenant_incoming_transfers', { _tenant_id: 't1' }]);
});

test('wiring: Revenue & Profit, Payment History, By Recipient, WalletOps and Funds Received read them; Tax & 1099 only its own vendor and partner sends', () => {
  const revenue = read('src/components/ledger/RevenueSummary.tsx');
  // The page reads everything, keeps what is dated inside the chosen period (`shown`), and adds it up
  // with revenueParts: partner payments are income, payments sent are an expense.
  assert.match(revenue, /\{ checks: revenueData, paidInvoices, incomingTransfers, splits: disbursementData, payrollRuns, sentLegs, usageEvents \}/);
  assert.match(revenue, /const shown = useMemo\(\(\) => revenueInputsInPeriod\(allInputs, period\), \[allInputs, period\]\);/);
  assert.match(revenue, /\.\.\.incomingRevenueRows\(shown\.incomingTransfers\)/);
  assert.match(revenue, /\.\.\.sendExpenseRows\(shown\.sentLegs\)/);
  assert.match(revenue, /const parts = useMemo\(\(\) => revenueParts\(shown\), \[shown\]\);/);
  const totals = read('src/lib/payments/revenueTotals.ts');
  assert.match(totals, /partnerPaymentsCents: toCents\(incomingRevenueTotal\(inputs\.incomingTransfers\)\.total\),/);
  assert.match(totals, /const sends = sendExpenseTotal\(inputs\.sentLegs\);/);
  const ledger = read('src/components/ledger/PaymentLedger.tsx');
  assert.match(ledger, /\(\) => inRange\(sendLedgerRows\(sentLegs, sendOrgNames, partnerType\), \(r\) => r\.created_at, dateFilters\)/);
  assert.match(ledger, /if \(id\.startsWith\("send:"\)\) return;/);
  assert.match(ledger, /Payments received/);
  const report = read('src/components/ledger/RecipientReport.tsx');
  assert.match(report, /\.\.\.payrollRecipientReportRows\(payrollRuns\), \.\.\.sendRows\]/);
  assert.match(report, /Received from/);
  // Only split rows are renamed: payroll runs and sends are not among a recipient's splitVariants.
  assert.match(report, /\(r\.splitVariants\?\.length \?\? 0\) > 0/);
  const wallet = read('src/hooks/useWalletOps.ts');
  assert.match(wallet, /const incomingActivity = incomingWalletActivity\(incomingRows, \{ environment: walletEnvironment \}\);/);
  assert.match(read('src/pages/WalletOps.tsx'), /kind: "incoming" as const,\n\s+credit: true,/);
  const page = read('src/pages/CheckCommandCenter.tsx');
  assert.match(page, /const received = \[\.\.\.\(fundsReceived as any\[\]\), \.\.\.incomingFundsReceivedRows\(incomingTransfers\)\];[\s\S]{0,400}return \[\.\.\.received, \.\.\.sharedReleased\]\.filter\(matchesSplitSearch\);/);
  // Incoming partner payments are income, never 1099 / tax payments. Sends are not added to Tax & 1099,
  // except sends to a vendor payee (owner, 2026-11-13: "Include vendors in the 1099 reports"), which it
  // reads through fetchOrganizationSendLegs / vendorSendTaxPayments only, and sends to a partner (owner,
  // 2026-12-06: "Tax / 1099 I want partner payments to appear on it") through partnerSendTaxPayments.
  // Incoming partner payments stay income: Tax & 1099 never reads them.
  const tax = read('src/components/ledger/TaxSummary.tsx');
  assert.doesNotMatch(tax, /get_tenant_incoming_transfers|useIncomingTransfers|useSentPaymentLegs|useSharedCheckSourceSends|payment_transfers|sendExpenseRows|sendLedgerRows|sendRecipientReportRows|incomingPayments/);
  assert.match(tax, /^import \{ fetchOrganizationSendLegs, partnerSendTaxPayments, vendorSendTaxPayments \} from "@\/lib\/payments\/transferFinanceRows";$/m);
  assert.match(tax, /vendorPayments,/);
  assert.match(tax, /partnerPayments,/);
});
