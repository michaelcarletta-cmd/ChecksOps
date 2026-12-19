/**
 * Checks → Outstanding (owner 2026-11-17). A new "Outstanding" tab in Checks lists every claim with a balance above
 * $0 by the claim ledger's own figure: expected (the full RCV across all categories, less non-recoverable
 * depreciation since owner 2026-12-01, plus any expected supplement)
 * minus received (the checks on that claim). Each row also shows recoverable depreciation and the deductible, stays
 * listed after its check is disbursed, and opens the check file and its ledger. Excel and PDF from the same menu and
 * writers as the recipient report. Website only: no database or API change.
 *
 * src/lib/claimLedgerTotals.ts, src/lib/outstandingClaims.ts, src/lib/outstandingClaimsLoad.ts,
 * src/components/checks/OutstandingClaimsPanel.tsx, src/pages/CheckCommandCenter.tsx.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import ExcelJS from 'exceljs';
import { claimLedgerExpected, claimLedgerRemaining, claimLedgerTotals } from '../../src/lib/claimLedgerTotals.ts';
import {
  OUTSTANDING_CLAIMS_COLUMNS,
  buildOutstandingClaimRows,
  filterOutstandingClaimRows,
  insuredNameForClaim,
  outstandingClaimsTable,
  outstandingTotals,
} from '../../src/lib/outstandingClaims.ts';
import {
  OUTSTANDING_CHECK_COLUMNS,
  OUTSTANDING_CLAIM_COLUMNS,
  OUTSTANDING_ID_CHUNK,
  loadOutstandingClaims,
} from '../../src/lib/outstandingClaimsLoad.ts';
import { RECIPIENT_REPORT_CURRENCY_FORMAT, REPORT_FIRST_ROW, reportFileName, reportTablePdf, reportTableXlsx } from '../../src/lib/payments/recipientReportExport.ts';

const read = (rel) => readFileSync(new URL(`../../${rel}`, import.meta.url), 'utf8');

const SETTLEMENT_A = {
  claim_id: 'claim-a',
  replacement_cost_value: 50000, recoverable_depreciation: 8000, non_recoverable_depreciation: 1000, deductible: 2500,
  other_structures_rcv: 5000, other_structures_recoverable_depreciation: 500, other_structures_deductible: 250,
  pwi_rcv: 3000, pwi_recoverable_depreciation: 300,
  personal_property_rcv: 10000, personal_property_recoverable_depreciation: 1200,
  ale_rcv: 2000, ale_recoverable_depreciation: 0,
  supplement_expected: '4000.50',
};
const CLAIMS = [
  { id: 'claim-a', claim_number: 'CLM-100', policyholder_name: 'THERESA JOHNSON', policyholder_address: '12 Oak St' },
  { id: 'claim-b', claim_number: 'CLM-200', policyholder_name: 'sam lee', policyholder_address: '9 Elm Ave' },
  { id: 'claim-c', claim_number: 'CLM-300', policyholder_name: 'Paid In Full', policyholder_address: null },
  { id: 'claim-d', claim_number: 'CLM-400', policyholder_name: 'No Settlement', policyholder_address: null },
];
const SETTLEMENTS = [
  SETTLEMENT_A,
  { claim_id: 'claim-b', replacement_cost_value: 20000, recoverable_depreciation: 3000, deductible: 1000 },
  { claim_id: 'claim-c', replacement_cost_value: 15000, deductible: 500 },
];
const CHECKS = [
  { id: 'chk-a1', claim_id: 'claim-a', amount: 30000, check_number: '1001', carrier_name: 'Acme Mutual', status: 'deposited', check_stage: 'funds_released', created_at: '2026-10-01T00:00:00Z' },
  { id: 'chk-a2', claim_id: 'claim-a', amount: '12000.25', check_number: '1002', carrier_name: 'Acme Mutual', status: 'needs_review', check_stage: 'review', created_at: '2026-11-01T00:00:00Z' },
  { id: 'chk-b1', claim_id: 'claim-b', amount: 19999.99, check_number: '2001', carrier_name: 'Beta Ins', status: 'deposited', check_stage: 'funds_released', created_at: '2026-09-01T00:00:00Z' },
  { id: 'chk-c1', claim_id: 'claim-c', amount: 15000, check_number: '3001', carrier_name: 'Gamma', status: 'deposited', check_stage: 'deposited', created_at: '2026-09-02T00:00:00Z' },
  { id: 'chk-d1', claim_id: 'claim-d', amount: 700, check_number: '4001', carrier_name: 'Delta', status: 'needs_review', check_stage: 'review', created_at: '2026-09-03T00:00:00Z' },
  { id: 'chk-x', claim_id: null, amount: 999, check_number: '9001', carrier_name: 'Nobody', created_at: '2026-09-04T00:00:00Z' },
];

test('the ledger figure: expected is the full RCV across all categories, less non-recoverable depreciation (owner 2026-12-01), plus the expected supplement; deductible and recoverable depreciation do not reduce it', () => {
  const expected = claimLedgerExpected(SETTLEMENT_A);
  assert.deepEqual(expected, { totalRcv: 70000, totalRecDep: 10000, totalNonRecDep: 1000, totalDeductible: 2750, totalExpected: 73000.5 });
  assert.deepEqual(claimLedgerExpected(null), { totalRcv: 0, totalRecDep: 0, totalNonRecDep: 0, totalDeductible: 0, totalExpected: 0 });
  assert.equal(claimLedgerRemaining(100, 40), 60);
  // Never below $0: an overpaid claim has nothing outstanding.
  assert.equal(claimLedgerRemaining(100, 140), 0);
  const totals = claimLedgerTotals(SETTLEMENT_A, CHECKS.filter((c) => c.claim_id === 'claim-a'));
  assert.equal(totals.totalReceived, 42000.25);
  assert.equal(totals.remaining, 73000.5 - 42000.25);
});

test('the Claim Ledger card takes its totals from the same functions (one figure in both places)', () => {
  const card = read('src/components/payments/ClaimLedgerCard.tsx');
  assert.match(card, /import \{ claimLedgerExpected, claimLedgerRemaining \} from "@\/lib\/claimLedgerTotals";/);
  assert.match(card, /const \{ totalRecDep, totalRcv, totalNonRecDep, totalDeductible, totalExpected \} = claimLedgerExpected\(s\);/);
  assert.match(card, /const totalReceived = fundsReceivedFromScopedIntakeRows\(siblingChecks\);/);
  assert.match(card, /const remaining = claimLedgerRemaining\(totalExpected, totalReceived\);/);
  // No second copy of the sums in the card.
  assert.doesNotMatch(card, /const totalExpected = totalRcv \+/);
  assert.doesNotMatch(card, /Math\.max\(0, totalExpected - totalReceived\)/);
  const lib = read('src/lib/outstandingClaims.ts');
  assert.match(lib, /claimLedgerTotals\(settlements\.get\(claimId\), checks\)/);
});

test('every claim with a balance above $0 is listed, largest first, whatever its checks\' status; $0 and unsettled claims are not', () => {
  const rows = buildOutstandingClaimRows({ claims: CLAIMS, settlements: SETTLEMENTS, checks: CHECKS });
  assert.deepEqual(rows.map((r) => r.claimId), ['claim-a', 'claim-b']);
  const [a, b] = rows;
  assert.deepEqual(a, {
    claimId: 'claim-a', claimNumber: 'CLM-100', policyholderName: 'THERESA JOHNSON', policyholderAddress: '12 Oak St',
    expected: 73000.5, received: 42000.25, outstanding: 31000.25, recoverableDepreciation: 10000, deductible: 2750,
    checkCount: 2,
    partners: [],
    // A row opens the claim's most recent check.
    openCheckId: 'chk-a2', openCheckNumber: '1002', carrierName: 'Acme Mutual',
  });
  // One cent outstanding still lists; its only check is already disbursed (funds_released).
  assert.equal(Math.round(b.outstanding * 100), 1);
  assert.equal(b.openCheckId, 'chk-b1');
  assert.equal(b.recoverableDepreciation, 3000);
  assert.equal(b.deductible, 1000);
  // Paid in full (claim-c), no settlement entered (claim-d: expects $0) and a check with no claim are not listed.
  assert.equal(rows.some((r) => ['claim-c', 'claim-d'].includes(r.claimId)), false);
  // A repeated check row counts once (offset paging can repeat a row).
  const again = buildOutstandingClaimRows({ claims: CLAIMS, settlements: SETTLEMENTS, checks: [...CHECKS, CHECKS[0]] });
  assert.deepEqual(again, rows);
  // A further check that brings the balance to $0 removes the claim; status never matters.
  const paid = buildOutstandingClaimRows({ claims: CLAIMS, settlements: SETTLEMENTS, checks: [...CHECKS, { id: 'chk-b2', claim_id: 'claim-b', amount: 0.01, created_at: '2026-11-02T00:00:00Z' }] });
  assert.deepEqual(paid.map((r) => r.claimId), ['claim-a']);
  for (const status of ['deposited', 'voided', 'returned', 'needs_review']) {
    const same = buildOutstandingClaimRows({ claims: CLAIMS, settlements: SETTLEMENTS, checks: CHECKS.map((c) => ({ ...c, status, check_stage: status })) });
    assert.deepEqual(same.map((r) => [r.claimId, r.outstanding]), rows.map((r) => [r.claimId, r.outstanding]), status);
  }
  // A claim row that could not be read still lists, without a number or name.
  const bare = buildOutstandingClaimRows({ claims: [], settlements: SETTLEMENTS, checks: CHECKS });
  assert.deepEqual(bare.map((r) => [r.claimId, r.claimNumber, r.policyholderName]), [['claim-a', null, null], ['claim-b', null, null]]);
  assert.deepEqual(buildOutstandingClaimRows({ claims: [], settlements: [], checks: [] }), []);
});

test('search and totals work on the rows as shown', () => {
  const rows = buildOutstandingClaimRows({ claims: CLAIMS, settlements: SETTLEMENTS, checks: CHECKS });
  assert.equal(filterOutstandingClaimRows(rows, '  ').length, 2);
  assert.deepEqual(filterOutstandingClaimRows(rows, 'theresa').map((r) => r.claimId), ['claim-a']);
  assert.deepEqual(filterOutstandingClaimRows(rows, 'clm-200').map((r) => r.claimId), ['claim-b']);
  assert.deepEqual(filterOutstandingClaimRows(rows, 'elm ave').map((r) => r.claimId), ['claim-b']);
  assert.deepEqual(filterOutstandingClaimRows(rows, 'acme').map((r) => r.claimId), ['claim-a']);
  assert.deepEqual(filterOutstandingClaimRows(rows, '1002').map((r) => r.claimId), ['claim-a']);
  assert.deepEqual(filterOutstandingClaimRows(rows, 'zzz'), []);
  assert.deepEqual(outstandingTotals(rows), { count: 2, expected: 93000.5, received: 62000.24, outstanding: 31000.26, recoverableDepreciation: 13000, deductible: 3750 });
  assert.deepEqual(outstandingTotals([]), { count: 0, expected: 0, received: 0, outstanding: 0, recoverableDepreciation: 0, deductible: 0 });
});

test('Excel and PDF: the list as shown with a grand total, through the recipient report\'s writers', async () => {
  const rows = buildOutstandingClaimRows({ claims: CLAIMS, settlements: SETTLEMENTS, checks: CHECKS });
  const table = outstandingClaimsTable({ rows, search: ' theresa ', companyName: 'Freedom Adjusting', asOfLabel: 'As of 11/17/2026', displayName: (v) => v.toLowerCase() });
  assert.equal(table.sheetName, 'Outstanding');
  assert.equal(table.title, 'Freedom Adjusting – Outstanding Claims');
  assert.equal(table.subtitle, 'Claims with a balance above $0 – matching "theresa" – As of 11/17/2026');
  assert.deepEqual(table.columns.map((c) => c.label), ['Claim #', 'Policyholder', 'Partner(s)', 'Checks', 'Expected', 'Received', 'Recoverable Dep.', 'Deductible', 'Outstanding']);
  assert.equal(table.columns, OUTSTANDING_CLAIMS_COLUMNS);
  assert.deepEqual(table.columns.filter((c) => c.money).map((c) => c.label), ['Expected', 'Received', 'Recoverable Dep.', 'Deductible', 'Outstanding']);
  assert.deepEqual(table.rows[0], ['CLM-100', 'theresa johnson', '', 2, 73000.5, 42000.25, 10000, 2750, 31000.25]);
  assert.deepEqual(table.totals, [['Total (2 claims)', '', '', '', 93000.5, 62000.24, 13000, 3750, 31000.26]]);
  assert.match(table.note, /expected \(full RCV across all categories, less non-recoverable depreciation, plus any expected supplement\) minus the checks received/);
  for (const row of [...table.rows, ...table.totals]) assert.equal(row.length, table.columns.length);
  assert.equal(outstandingClaimsTable({ rows: rows.slice(0, 1), asOfLabel: 'As of today' }).totals[0][0], 'Total (1 claim)');
  assert.equal(outstandingClaimsTable({ rows: [], asOfLabel: 'As of today' }).subtitle, 'Claims with a balance above $0 – As of today');

  // Excel: amounts are numbers in the currency format; the total row follows the rows.
  const book = new ExcelJS.Workbook();
  await book.xlsx.load(await reportTableXlsx(table));
  const sheet = book.getWorksheet('Outstanding');
  const first = sheet.getRow(REPORT_FIRST_ROW);
  assert.equal(first.getCell(1).value, 'CLM-100');
  assert.equal(first.getCell(9).value, 31000.25);
  assert.equal(first.getCell(9).numFmt, RECIPIENT_REPORT_CURRENCY_FORMAT);
  const total = sheet.getRow(REPORT_FIRST_ROW + table.rows.length);
  assert.equal(total.getCell(1).value, 'Total (2 claims)');
  assert.equal(total.getCell(9).value, 31000.26);
  // PDF: a real PDF file.
  const pdf = reportTablePdf(table);
  assert.equal(Buffer.from(pdf.slice(0, 5)).toString('latin1'), '%PDF-');
  assert.equal(reportFileName(['outstanding-claims', '2026-11-17'], 'xlsx'), 'outstanding-claims-2026-11-17.xlsx');
});

/** A fake query builder that records each read and answers from in-memory tables. */
const fakeClient = (tables, { pageCap = 500, failOn = null } = {}) => {
  const reads = [];
  return {
    reads,
    from(table) {
      const q = { table, filters: [], orders: [] };
      const api = {
        select(columns, opts) { q.columns = columns; q.opts = opts ?? null; return api; },
        eq(col, val) { q.filters.push(['eq', col, val]); return api; },
        not(col, op, val) { q.filters.push(['not', col, op, val]); return api; },
        is(col, val) { q.filters.push(['is', col, val]); return api; },
        in(col, vals) { q.filters.push(['in', col, vals]); return api; },
        order(col, o) { q.orders.push([col, o?.ascending ?? true]); return api; },
        range(from, to) { q.range = [from, to]; return api; },
        then(resolve, reject) {
          reads.push(q);
          if (failOn === table) return Promise.resolve({ data: null, error: new Error(`${table} read failed`) }).then(resolve, reject);
          let rows = tables[table] ?? [];
          for (const f of q.filters) {
            if (f[0] === 'eq') rows = rows.filter((r) => r[f[1]] === f[2]);
            if (f[0] === 'not') rows = rows.filter((r) => r[f[1]] !== null && r[f[1]] !== undefined);
            if (f[0] === 'is') rows = rows.filter((r) => (r[f[1]] ?? null) === f[2]);
            if (f[0] === 'in') rows = rows.filter((r) => f[2].includes(r[f[1]]));
          }
          const count = rows.length;
          if (q.range) rows = rows.slice(q.range[0], Math.min(q.range[1] + 1, q.range[0] + pageCap));
          return Promise.resolve({ data: rows, error: null, count }).then(resolve, reject);
        },
      };
      return api;
    },
  };
};

test('the loader reads only this company\'s claim-linked checks, then those claims and settlements; nothing is written', async () => {
  const TENANT = 'tenant-1';
  const tables = {
    check_intake_items: [
      ...CHECKS.map((c) => ({ ...c, tenant_id: TENANT })),
      // Another company's check on the same claim id is not read.
      { id: 'chk-other', tenant_id: 'tenant-2', claim_id: 'claim-a', amount: 50000, created_at: '2026-11-05T00:00:00Z' },
    ],
    claims: CLAIMS,
    claim_settlements: SETTLEMENTS,
  };
  const client = fakeClient(tables);
  const out = await loadOutstandingClaims(client, TENANT);
  assert.deepEqual(out.rows, buildOutstandingClaimRows({ claims: CLAIMS, settlements: SETTLEMENTS, checks: CHECKS }));
  assert.equal(out.incomplete, false);
  assert.equal(out.checkCount, 5);
  assert.equal(out.claimCount, 4);
  const [checksRead, ...rest] = client.reads;
  assert.equal(checksRead.table, 'check_intake_items');
  assert.equal(checksRead.columns, OUTSTANDING_CHECK_COLUMNS);
  assert.deepEqual(checksRead.opts, { count: 'exact' });
  assert.deepEqual(checksRead.filters, [['eq', 'tenant_id', TENANT], ['not', 'claim_id', 'is', null]]);
  assert.deepEqual(checksRead.orders, [['created_at', false], ['id', true]]);
  assert.deepEqual(checksRead.range, [0, 499]);
  // Then the claims, their settlements, this company's active partner shares, and the shares partners made with it
  // (none here: no names, no shared checks, no ledger lookups).
  assert.deepEqual(rest.map((r) => r.table).sort(), ['claim_settlements', 'claims', 'shared_checks', 'shared_checks']);
  assert.equal(out.partnersLoaded, true);
  assert.equal(out.sharedLoaded, true);
  assert.equal(out.sharedClaimCount, 0);
  const claimsRead = rest.find((r) => r.table === 'claims');
  assert.equal(claimsRead.columns, OUTSTANDING_CLAIM_COLUMNS);
  assert.deepEqual(claimsRead.filters, [['in', 'id', ['claim-a', 'claim-b', 'claim-c', 'claim-d']]]);
  const settlementsRead = rest.find((r) => r.table === 'claim_settlements');
  assert.equal(settlementsRead.columns, '*');
  assert.deepEqual(settlementsRead.filters, [['in', 'claim_id', ['claim-a', 'claim-b', 'claim-c', 'claim-d']]]);
  // The same columns the Claim Ledger card reads for a claim's checks, plus the claim id.
  for (const column of ['id', 'check_number', 'amount', 'carrier_name', 'issue_date', 'status', 'check_stage', 'created_at', 'claim_id']) {
    assert.ok(OUTSTANDING_CHECK_COLUMNS.split(', ').includes(column), column);
  }
  // Read-only source: the loader has no insert, update, delete or upsert, and its one rpc is the read-only ledger
  // lookup of a shared check (get_check_claim_settlement).
  const loaderSource = read('src/lib/outstandingClaimsLoad.ts');
  assert.doesNotMatch(loaderSource, /\.(insert|update|delete|upsert)\(/);
  assert.deepEqual(loaderSource.match(/\.rpc!?\(/g), ['.rpc!(']);
  assert.match(loaderSource, /client\.rpc!\(SHARED_CLAIM_LEDGER_RPC, \{ p_check_id: group\[0\]\.id \}\)/);
  assert.match(loaderSource, /export const SHARED_CLAIM_LEDGER_RPC = "get_check_claim_settlement";/);
  assert.doesNotMatch(read('src/lib/outstandingClaims.ts'), /\.(insert|update|delete|upsert|rpc)\(/);
});

test('the loader pages past 500 checks, chunks the claim ids, and reports an incomplete or failed read', async () => {
  const TENANT = 'tenant-1';
  const many = Array.from({ length: 1203 }, (_, i) => ({
    id: `chk-${String(i).padStart(4, '0')}`, tenant_id: TENANT, claim_id: `claim-${i % 120}`, amount: 10, created_at: '2026-10-01T00:00:00Z',
  }));
  const claims = Array.from({ length: 120 }, (_, i) => ({ id: `claim-${i}`, claim_number: `N-${i}` }));
  const settlements = claims.map((c) => ({ claim_id: c.id, replacement_cost_value: 1000 }));
  const client = fakeClient({ check_intake_items: many, claims, claim_settlements: settlements });
  const out = await loadOutstandingClaims(client, TENANT);
  assert.equal(out.checkCount, 1203);
  assert.equal(out.incomplete, false);
  assert.equal(out.rows.length, 120);
  assert.deepEqual(client.reads.filter((r) => r.table === 'check_intake_items').map((r) => r.range), [[0, 499], [500, 999], [1000, 1499]]);
  const chunkSizes = client.reads.filter((r) => r.table === 'claims').map((r) => r.filters[0][2].length);
  assert.deepEqual(chunkSizes, [OUTSTANDING_ID_CHUNK, OUTSTANDING_ID_CHUNK, 20]);
  // claim-0..2 have 11 checks ($110), the rest 10 ($100): balances from every page.
  assert.equal(out.rows.find((r) => r.claimId === 'claim-0').outstanding, 890);
  assert.equal(out.rows.find((r) => r.claimId === 'claim-119').outstanding, 900);

  await assert.rejects(loadOutstandingClaims(fakeClient({ check_intake_items: many }, { failOn: 'check_intake_items' }), TENANT), /check_intake_items read failed/);
  await assert.rejects(loadOutstandingClaims(fakeClient({ check_intake_items: many, claims }, { failOn: 'claim_settlements' }), TENANT), /claim_settlements read failed/);
});

test('Checks page: an Outstanding tile, its own panel beside the check file opened on the ledger, and the recipient report\'s export menu', () => {
  const page = read('src/pages/CheckCommandCenter.tsx');
  // A named loader since 2026-11-18, so the page can also fetch it in the background (preloadWhenIdle).
  assert.match(page, /const loadOutstandingClaimsPanel = \(\) =>\s*import\("@\/components\/checks\/OutstandingClaimsPanel"\);\s*const OutstandingClaimsPanel = lazy\(loadOutstandingClaimsPanel\);/);
  assert.match(page, /\{ key: "outstanding",\s+label: "Outstanding",\s+count: null as number \| null, icon: Scale \}/);
  // The tile sits with the money lanes, before Manager and Messages.
  assert.ok(page.indexOf('key: "fundsreceived", label: "Funds Received"') < page.indexOf('key: "outstanding"'));
  assert.ok(page.indexOf('key: "outstanding"') < page.indexOf('key: "manager", label: "Manager"'));
  const section = page.slice(page.indexOf('{activeTab === "outstanding" && ('), page.indexOf('{activeTab === "fundsreceived" && ('));
  assert.match(section, /<OutstandingClaimsPanel/);
  assert.match(section, /tenantId=\{tenantId\}/);
  assert.match(section, /searchQuery=\{searchQuery\}/);
  assert.match(section, /onOpenCheck=\{\(id\) => setSelectedCheck\(selectedCheck === id \? null : id\)\}/);
  // Tapping a claim opens the check file on its ledger (the Funds tab holds the Claim Ledger card).
  assert.match(section, /<CheckDetailPanel\s+key=\{selectedCheck\}\s+checkId=\{selectedCheck\}\s+initialTab="funds"/);
  assert.match(page, /const \[detailTab, setDetailTab\] = useState\(initialTab \?\? "overview"\);/);
  assert.match(page, /<TabsContent value="funds" className="p-4 mt-0 space-y-4">\s*\{\/\* Claim Ledger[^\n]*\n\s*<ClaimLedgerCard/);
  // The generic check-lane list does not render under it, and a search does not jump away from it.
  assert.match(page, /activeTab !== "fundsreceived" && activeTab !== "outstanding" && \(/);
  assert.match(page, /if \(activeTab === "outstanding"\) return;/);

  const panel = read('src/components/checks/OutstandingClaimsPanel.tsx');
  assert.match(panel, /import \{ ReportExportMenu, type ReportExportKind \} from "@\/components\/ledger\/ReportExportMenu";/);
  assert.match(panel, /<ReportExportMenu onExport=\{exportShown\}/);
  assert.match(panel, /await import\("@\/lib\/payments\/recipientReportExport"\)/);
  assert.match(panel, /queryFn: \(\) => loadOutstandingClaims\(supabase, tenantId!, \{ insuredNameFromPayeeLine: extractInsuredName \}\)/);
  for (const heading of ['Expected', 'Received', 'Recoverable Dep.', 'Deductible', 'Outstanding']) assert.ok(panel.includes(`>${heading}</TableHead>`), heading);
  // Rows are keyboard reachable.
  assert.match(panel, /role="button"\s+tabIndex=\{0\}/);
  assert.match(panel, /e\.key === "Enter" \|\| e\.key === " "/);
  // Website only: the panel writes nothing.
  assert.doesNotMatch(panel, /\.(insert|update|delete|upsert|rpc)\(/);
});

// Owner 2026-11-17, after the first production use: "It says no policy holder in outstanding tab. It should say at least
// one insured name. Also, public adjusters or attorneys will not be collecting deductibles only contractors. Add a button
// to toggle off deductibles or a way to waive deductibles being visible for certain users".
const fromPayeeLine = (line) => {
  const m = /^PAY TO THE ORDER OF (.+?)(?: AND | & |$)/i.exec(String(line ?? ''));
  return m ? m[1] : null;
};

test('a row names at least one insured: the claim\'s policyholder, else an insured payee of a check, else the payee line', () => {
  const claim = { id: 'c1', claim_number: 'N-1', policyholder_name: '  ' };
  const older = { id: 'k1', claim_id: 'c1', amount: 1, created_at: '2026-01-01T00:00:00Z', payee_line: 'PAY TO THE ORDER OF OLD NAME AND ACME BANK',
    check_payees: [{ payee_name: 'Acme Bank', payee_type: 'mortgage_company' }, { payee_name: 'Theresa Johnson', payee_type: 'insured' }] };
  const newer = { id: 'k2', claim_id: 'c1', amount: 1, created_at: '2026-02-01T00:00:00Z', payee_line: 'PAY TO THE ORDER OF PAT SMITH & ACME BANK', check_payees: [] };
  // The claim's own name wins.
  assert.equal(insuredNameForClaim({ ...claim, policyholder_name: 'Maria Garcia' }, [newer, older], fromPayeeLine), 'Maria Garcia');
  // No name on the claim: an insured payee of any of its checks, before any payee line.
  assert.equal(insuredNameForClaim(claim, [newer, older], fromPayeeLine), 'Theresa Johnson');
  // No insured payee: the newest check's payee line.
  assert.equal(insuredNameForClaim(claim, [newer, { ...older, check_payees: null }], fromPayeeLine), 'PAT SMITH');
  // A mortgage company payee is never used as the insured.
  assert.equal(insuredNameForClaim(claim, [{ ...older, check_payees: [{ payee_name: 'Acme Bank', payee_type: 'mortgage_company' }], payee_line: null }], fromPayeeLine), null);
  // Without a payee-line reader, or with nothing to read, there is no name.
  assert.equal(insuredNameForClaim(claim, [newer], undefined), null);
  assert.equal(insuredNameForClaim(null, [], fromPayeeLine), null);

  const rows = buildOutstandingClaimRows({
    claims: [claim],
    settlements: [{ claim_id: 'c1', replacement_cost_value: 1000, deductible: 250 }],
    checks: [older, newer],
    insuredNameFromPayeeLine: fromPayeeLine,
  });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].policyholderName, 'Theresa Johnson');
  // The name is searchable like a policyholder name.
  assert.deepEqual(filterOutstandingClaimRows(rows, 'theresa').map((r) => r.claimId), ['c1']);
  // The loader passes the reader through and asks for the payee line and payees.
  for (const column of ['payee_line', 'check_payees(payee_name, payee_type)']) assert.ok(OUTSTANDING_CHECK_COLUMNS.includes(column), column);
});

test('the loader uses the insured-name reader it is given', async () => {
  const client = fakeClient({
    check_intake_items: [{ id: 'k1', tenant_id: 't', claim_id: 'c1', amount: 10, created_at: '2026-02-01T00:00:00Z', payee_line: 'PAY TO THE ORDER OF PAT SMITH & ACME BANK' }],
    claims: [{ id: 'c1', claim_number: 'N-1', policyholder_name: null }],
    claim_settlements: [{ claim_id: 'c1', replacement_cost_value: 100 }],
  });
  assert.equal((await loadOutstandingClaims(client, 't', { insuredNameFromPayeeLine: fromPayeeLine })).rows[0].policyholderName, 'PAT SMITH');
  assert.equal((await loadOutstandingClaims(client, 't')).rows[0].policyholderName, null);
});

test('deductibles can be hidden: the export drops the column; the outstanding amount and the other columns do not change', () => {
  const rows = buildOutstandingClaimRows({ claims: CLAIMS, settlements: SETTLEMENTS, checks: CHECKS });
  const shown = outstandingClaimsTable({ rows, asOfLabel: 'As of today' });
  const hidden = outstandingClaimsTable({ rows, asOfLabel: 'As of today', showDeductible: false });
  assert.deepEqual(hidden.columns.map((c) => c.label), ['Claim #', 'Policyholder', 'Partner(s)', 'Checks', 'Expected', 'Received', 'Recoverable Dep.', 'Outstanding']);
  assert.deepEqual(hidden.rows[0], ['CLM-100', 'THERESA JOHNSON', '', 2, 73000.5, 42000.25, 10000, 31000.25]);
  assert.deepEqual(hidden.totals, [['Total (2 claims)', '', '', '', 93000.5, 62000.24, 13000, 31000.26]]);
  for (const row of [...hidden.rows, ...hidden.totals]) assert.equal(row.length, hidden.columns.length);
  // Same figures as with the column shown, minus that one cell.
  assert.deepEqual(shown.rows[0].filter((_c, i) => i !== 7), hidden.rows[0]);
  assert.equal(shown.columns.length, 9);
  assert.equal(outstandingClaimsTable({ rows, asOfLabel: 'x', showDeductible: true }).columns.length, 9);
  // A claim with no insured name anywhere exports as "Unknown insured", never blank.
  const bare = buildOutstandingClaimRows({ claims: [], settlements: SETTLEMENTS, checks: CHECKS });
  assert.equal(outstandingClaimsTable({ rows: bare, asOfLabel: 'x' }).rows[0][1], 'Unknown insured');
});

test('panel: a per-user "Show deductible" switch, remembered in the browser, and "Unknown insured" instead of "No policyholder"', () => {
  const panel = read('src/components/checks/OutstandingClaimsPanel.tsx');
  assert.match(panel, /import \{ extractInsuredName \} from "@\/features\/check-command\/status";/);
  assert.match(panel, /const deductibleKey = `checksops\.outstanding\.showDeductible\.\$\{user\?\.id \?\? "anonymous"\}`;/);
  // The stored value is read as it is ("1", "0" or nothing); with nothing stored the company type decides
  // (frontend-company-type.test.mjs), so the read no longer turns "nothing" into on.
  assert.match(panel, /return window\.localStorage\.getItem\(key\);/);
  assert.match(panel, /useState<string \| null>\(\(\) => readStoredDeductible\(deductibleKey\)\)/);
  assert.match(panel, /const showDeductible = outstandingShowDeductible\(storedDeductible, companyType\);/);
  assert.match(panel, /window\.localStorage\.setItem\(deductibleKey, next \? "1" : "0"\)/);
  assert.match(panel, /<Switch id="outstanding-show-deductible" checked=\{showDeductible\} onCheckedChange=\{changeShowDeductible\} \/>/);
  assert.match(panel, /<Label htmlFor="outstanding-show-deductible"[^>]*>Include deductible<\/Label>/);
  // Header, row cell and total all follow the switch; so does the export.
  assert.equal((panel.match(/\{!compact && showDeductible && </g) || []).length, 3);
  assert.match(panel, /showDeductible \? ` · Ded\. \$\{money\(row\.deductible\)\}` : ""/);
  assert.match(panel, /displayName: displayCase,\s+showDeductible,/);
  assert.ok(panel.includes('"Unknown insured"'));
  assert.ok(!panel.includes('No policyholder'));
  // The Checks lanes read the insured name the same way (policyholder, insured payee, payee line).
  const page = read('src/pages/CheckCommandCenter.tsx');
  assert.match(page, /linked\?\.policyholder_name \|\| insuredPayee \|\| parsedInsured \|\| "Unknown insured"/);
});

// Owner 2026-11-17: "I also want to be able to filter outstanding by partners to show which partners, if any, are involved
// with the outstanding claim check files".
const PARTNER_C1 = 'aaaaaaaa-0000-4000-8000-000000000001';
const PARTNER_ROOF = 'aaaaaaaa-0000-4000-8000-000000000002';
const PARTNER_NAMES = [{ id: PARTNER_C1, name: 'Condition One' }, { id: PARTNER_ROOF, name: 'Apex Roofing' }];
const SHARES = [
  // claim-a: both of its checks are shared with Condition One, one of them also with Apex Roofing.
  { id: 's1', check_id: 'chk-a1', target_tenant_id: PARTNER_C1 },
  { id: 's2', check_id: 'chk-a2', target_tenant_id: PARTNER_C1 },
  { id: 's3', check_id: 'chk-a2', target_tenant_id: PARTNER_ROOF },
  // A share of a paid-in-full claim's check and of a check with no claim never shows.
  { id: 's4', check_id: 'chk-c1', target_tenant_id: PARTNER_ROOF },
  { id: 's5', check_id: 'chk-x', target_tenant_id: PARTNER_ROOF },
];
const { filterOutstandingByPartner, outstandingPartnerOptions, OUTSTANDING_PARTNER_ALL, OUTSTANDING_PARTNER_NONE } = await import('../../src/lib/outstandingClaims.ts');

test('a row lists the partners its claim\'s checks are shared with, once each, by name', () => {
  const rows = buildOutstandingClaimRows({ claims: CLAIMS, settlements: SETTLEMENTS, checks: CHECKS, shares: SHARES, partnerNames: PARTNER_NAMES });
  assert.deepEqual(rows.map((r) => [r.claimId, r.partners]), [
    ['claim-a', [{ id: PARTNER_ROOF, name: 'Apex Roofing' }, { id: PARTNER_C1, name: 'Condition One' }]],
    ['claim-b', []],
  ]);
  // The amounts do not depend on sharing.
  const plain = buildOutstandingClaimRows({ claims: CLAIMS, settlements: SETTLEMENTS, checks: CHECKS });
  assert.deepEqual(rows.map((r) => ({ ...r, partners: [] })), plain);
  // A partner whose name could not be read still shows, as "Partner".
  const unnamed = buildOutstandingClaimRows({ claims: CLAIMS, settlements: SETTLEMENTS, checks: CHECKS, shares: SHARES, partnerNames: [] });
  assert.deepEqual(unnamed[0].partners.map((p) => p.name), ['Partner', 'Partner']);
  // Malformed shares are ignored.
  const odd = buildOutstandingClaimRows({ claims: CLAIMS, settlements: SETTLEMENTS, checks: CHECKS, shares: [{ check_id: 'chk-b1' }, { target_tenant_id: PARTNER_C1 }, null], partnerNames: PARTNER_NAMES });
  assert.deepEqual(odd.map((r) => r.partners.length), [0, 0]);
});

test('the list filters by partner: all claims, claims with no partner, or one partner\'s claims; search matches a partner name', () => {
  const rows = buildOutstandingClaimRows({ claims: CLAIMS, settlements: SETTLEMENTS, checks: CHECKS, shares: SHARES, partnerNames: PARTNER_NAMES });
  assert.deepEqual(outstandingPartnerOptions(rows), [{ id: PARTNER_ROOF, name: 'Apex Roofing', count: 1 }, { id: PARTNER_C1, name: 'Condition One', count: 1 }]);
  assert.deepEqual(outstandingPartnerOptions([]), []);
  const ids = (value) => filterOutstandingByPartner(rows, value).map((r) => r.claimId);
  assert.equal(OUTSTANDING_PARTNER_ALL, 'all');
  assert.equal(OUTSTANDING_PARTNER_NONE, 'none');
  assert.deepEqual(ids('all'), ['claim-a', 'claim-b']);
  assert.deepEqual(ids(null), ['claim-a', 'claim-b']);
  assert.deepEqual(ids(''), ['claim-a', 'claim-b']);
  assert.deepEqual(ids('none'), ['claim-b']);
  assert.deepEqual(ids(PARTNER_C1), ['claim-a']);
  assert.deepEqual(ids(PARTNER_ROOF), ['claim-a']);
  assert.deepEqual(ids('aaaaaaaa-0000-4000-8000-00000000ffff'), []);
  assert.deepEqual(filterOutstandingClaimRows(rows, 'condition one').map((r) => r.claimId), ['claim-a']);
  assert.deepEqual(filterOutstandingClaimRows(rows, 'apex').map((r) => r.claimId), ['claim-a']);
  // Totals follow the filtered rows.
  assert.equal(outstandingTotals(filterOutstandingByPartner(rows, 'none')).count, 1);
  // The export names the partners and the filter.
  const table = outstandingClaimsTable({ rows: filterOutstandingByPartner(rows, PARTNER_C1), asOfLabel: 'As of today', partnerFilterLabel: 'Partner: Condition One' });
  assert.equal(table.subtitle, 'Claims with a balance above $0 – Partner: Condition One – As of today');
  assert.equal(table.rows.length, 1);
  assert.equal(table.rows[0][2], 'Apex Roofing, Condition One');
  assert.equal(table.columns[2].label, 'Partner(s)');
});

test('the loader reads this company\'s active partner shares and the partner names; a failed read leaves the list without partners', async () => {
  const TENANT = 'tenant-1';
  const tables = {
    check_intake_items: CHECKS.map((c) => ({ ...c, tenant_id: TENANT })),
    claims: CLAIMS,
    claim_settlements: SETTLEMENTS,
    shared_checks: [
      ...SHARES.map((share) => ({ ...share, source_tenant_id: TENANT, revoked_at: null })),
      // A revoked share and another company's share are not read.
      { id: 's6', check_id: 'chk-b1', target_tenant_id: PARTNER_ROOF, source_tenant_id: TENANT, revoked_at: '2026-11-01T00:00:00Z' },
      { id: 's7', check_id: 'chk-b1', target_tenant_id: PARTNER_C1, source_tenant_id: 'tenant-2', revoked_at: null },
    ],
    tenants_public: [...PARTNER_NAMES, { id: 'someone-else', name: 'Unrelated Co' }],
  };
  const client = fakeClient(tables);
  const out = await loadOutstandingClaims(client, TENANT);
  assert.equal(out.partnersLoaded, true);
  assert.deepEqual(out.rows.map((r) => [r.claimId, r.partners.map((p) => p.name)]), [['claim-a', ['Apex Roofing', 'Condition One']], ['claim-b', []]]);
  const sharesRead = client.reads.find((r) => r.table === 'shared_checks');
  assert.equal(sharesRead.columns, 'id, check_id, target_tenant_id');
  assert.deepEqual(sharesRead.filters, [['eq', 'source_tenant_id', TENANT], ['is', 'revoked_at', null]]);
  assert.deepEqual(sharesRead.range, [0, 499]);
  const namesRead = client.reads.find((r) => r.table === 'tenants_public');
  assert.equal(namesRead.columns, 'id, name');
  assert.deepEqual([...namesRead.filters[0][2]].sort(), [PARTNER_C1, PARTNER_ROOF].sort());

  // Partner sharing that cannot be read does not break the list: same rows and amounts, no partners, and it says so.
  for (const failOn of ['shared_checks', 'tenants_public']) {
    const failed = await loadOutstandingClaims(fakeClient(tables, { failOn }), TENANT);
    assert.equal(failed.partnersLoaded, false, failOn);
    assert.deepEqual(failed.rows.map((r) => [r.claimId, r.outstanding, r.partners]), out.rows.map((r) => [r.claimId, r.outstanding, []]), failOn);
  }
  assert.doesNotMatch(read('src/lib/outstandingClaimsLoad.ts'), /\.(insert|update|delete|upsert)\(/);
});

test('panel: a partner filter beside the deductible switch, partners on each row, and the filter named in the export', () => {
  const panel = read('src/components/checks/OutstandingClaimsPanel.tsx');
  assert.match(panel, /<Select value=\{activePartnerFilter\} onValueChange=\{setPartnerFilter\}/);
  assert.match(panel, /aria-label="Filter outstanding claims by partner"/);
  assert.match(panel, /<SelectItem value=\{OUTSTANDING_PARTNER_ALL\}[^>]*>All claims<\/SelectItem>/);
  assert.match(panel, /<SelectItem value=\{OUTSTANDING_PARTNER_NONE\}[^>]*>No partner \(\{withoutPartnerCount\}\)<\/SelectItem>/);
  assert.match(panel, /\{partner\.name\} \(\{partner\.count\}\)/);
  assert.match(panel, /filterOutstandingClaimRows\(filterOutstandingByPartner\(baseRows, activePartnerFilter\), searchQuery\)/);
  assert.match(panel, /row\.partners\.length > 0 && \(/);
  assert.match(panel, /row\.partners\.map\(\(p\) => p\.name\)\.join\(", "\)/);
  assert.match(panel, /showDeductible,\s+partnerFilterLabel,/);
  assert.match(panel, /data && !data\.partnersLoaded && \(/);
});

// Owner 2026-11-17, after the switch went live: "When toggling the deductible on and off it should also adjuster the
// outstanding amount".
const { applyDeductibleChoice } = await import('../../src/lib/outstandingClaims.ts');

test('with the deductible off, expected and outstanding drop by each claim\'s deductible and a claim left at $0 leaves the list', () => {
  const rows = buildOutstandingClaimRows({ claims: CLAIMS, settlements: SETTLEMENTS, checks: CHECKS });
  // On: the ledger's figure, the same array.
  assert.equal(applyDeductibleChoice(rows, true), rows);
  const off = applyDeductibleChoice(rows, false);
  // claim-a: expected 74,000.50 less the 2,750 deductible; received unchanged; outstanding 32,000.25 less 2,750.
  assert.deepEqual(off.map((r) => [r.claimId, r.expected, r.received, r.deductible, r.outstanding]), [['claim-a', 70250.5, 42000.25, 2750, 28250.25]]);
  // claim-b had one cent outstanding against a 1,000 deductible: nothing is due without the deductible, so it is not listed.
  assert.equal(off.some((r) => r.claimId === 'claim-b'), false);
  // Expected minus received is still the outstanding amount on every row.
  for (const r of off) assert.equal(Math.round((r.expected - r.received) * 100), Math.round(r.outstanding * 100));
  // Everything else on the row is untouched, and the input rows are not modified.
  const { expected: _e, outstanding: _o, ...restOff } = off[0];
  const { expected: _e2, outstanding: _o2, ...restOn } = rows[0];
  assert.deepEqual(restOff, restOn);
  assert.equal(rows[0].outstanding, 31000.25);
  // Totals follow.
  assert.deepEqual(outstandingTotals(off), { count: 1, expected: 70250.5, received: 42000.25, outstanding: 28250.25, recoverableDepreciation: 10000, deductible: 2750 });
  // Order is by the adjusted balance: a large deductible can move a claim down.
  const two = buildOutstandingClaimRows({
    claims: [{ id: 'x', claim_number: 'X' }, { id: 'y', claim_number: 'Y' }],
    settlements: [{ claim_id: 'x', replacement_cost_value: 10000, deductible: 6000 }, { claim_id: 'y', replacement_cost_value: 8000, deductible: 500 }],
    checks: [{ id: 'kx', claim_id: 'x', amount: 1000, created_at: '2026-01-01' }, { id: 'ky', claim_id: 'y', amount: 1000, created_at: '2026-01-01' }],
  });
  assert.deepEqual(two.map((r) => [r.claimId, r.outstanding]), [['x', 9000], ['y', 7000]]);
  assert.deepEqual(applyDeductibleChoice(two, false).map((r) => [r.claimId, r.outstanding]), [['y', 6500], ['x', 3000]]);
  // A deductible larger than what is expected never produces a negative amount.
  const over = buildOutstandingClaimRows({ claims: [{ id: 'z' }], settlements: [{ claim_id: 'z', replacement_cost_value: 500, deductible: 2000 }], checks: [{ id: 'kz', claim_id: 'z', amount: 100, created_at: '2026-01-01' }] });
  assert.equal(over.length, 1);
  assert.deepEqual(applyDeductibleChoice(over, false), []);
  // The export says the deductible is not included and explains the figure.
  const table = outstandingClaimsTable({ rows: off, asOfLabel: 'As of today', showDeductible: false });
  assert.equal(table.subtitle, 'Claims with a balance above $0 – deductible not included – As of today');
  assert.match(table.note, /plus any expected supplement, less the deductible\) minus the checks received/);
  assert.deepEqual(table.rows[0], ['CLM-100', 'THERESA JOHNSON', '', 2, 70250.5, 42000.25, 10000, 28250.25]);
  assert.doesNotMatch(outstandingClaimsTable({ rows, asOfLabel: 'As of today' }).note, /less the deductible/);
});

test('panel: the switch feeds the amounts, the partner counts and the export, and is labelled "Include deductible"', () => {
  const panel = read('src/components/checks/OutstandingClaimsPanel.tsx');
  assert.match(panel, /const baseRows = useMemo\(\(\) => applyDeductibleChoice\(data\?\.rows \?\? \[\], showDeductible\), \[data, showDeductible\]\);/);
  assert.match(panel, /outstandingPartnerOptions\(baseRows\)/);
  assert.match(panel, /baseRows\.filter\(\(row\) => row\.partners\.length === 0\)\.length/);
  assert.match(panel, /\{showDeductible \? "" : ", less the deductible"\}/);
  assert.ok(!panel.includes('>Show deductible<'));
});

const { buildSharedOutstandingClaimRows } = await import('../../src/lib/outstandingClaims.ts');
const { SHARED_CLAIM_LEDGER_RPC, OUTSTANDING_SHARED_CHECK_COLUMNS } = await import('../../src/lib/outstandingClaimsLoad.ts');

// Owner 2026-12-19: "Why are none of the claim check files showing in outstanding for condition one when freedom has
// shared them in checks". Any company's list also holds the claims of checks any partner shares with it.
const FREEDOM = 'bbbbbbbb-0000-4000-8000-000000000001';
const ROOFCO = 'bbbbbbbb-0000-4000-8000-000000000002';
const ME = 'tenant-me';
const SHARED_IN = {
  claims: {
    'claim-f1': { id: 'claim-f1', claim_number: 'FRD-1', policyholder_name: 'Pat Doe', policyholder_address: '1 Main' },
    'claim-f2': { id: 'claim-f2', claim_number: 'FRD-2', policyholder_name: null, policyholder_address: null },
    'claim-paid': { id: 'claim-paid', claim_number: 'FRD-3', policyholder_name: 'Paid', policyholder_address: null },
    'claim-r1': { id: 'claim-r1', claim_number: 'RC-1', policyholder_name: 'Rae Roe', policyholder_address: null },
  },
  settlements: {
    'claim-f1': { claim_id: 'claim-f1', replacement_cost_value: 40000, deductible: 1000 },
    'claim-f2': { claim_id: 'claim-f2', replacement_cost_value: 10000 },
    'claim-paid': { claim_id: 'claim-paid', replacement_cost_value: 5000 },
    'claim-r1': { claim_id: 'claim-r1', replacement_cost_value: 8000 },
  },
  checks: [
    // Freedom's checks: f1 has two shared checks and one Freedom kept to itself; f2 one shared check.
    { id: 'fc-1', tenant_id: FREEDOM, claim_id: 'claim-f1', amount: 10000, check_number: '501', carrier_name: 'Acme', created_at: '2026-12-01T00:00:00Z' },
    { id: 'fc-2', tenant_id: FREEDOM, claim_id: 'claim-f1', amount: 5000, check_number: '502', carrier_name: 'Acme', created_at: '2026-12-05T00:00:00Z' },
    { id: 'fc-private', tenant_id: FREEDOM, claim_id: 'claim-f1', amount: 2000, check_number: '503', carrier_name: 'Acme', created_at: '2026-12-10T00:00:00Z' },
    { id: 'fc-3', tenant_id: FREEDOM, claim_id: 'claim-f2', amount: 4000, check_number: '601', carrier_name: 'Beta', created_at: '2026-12-02T00:00:00Z',
      payee_line: 'JORDAN KIM AND FREEDOM', check_payees: [] },
    { id: 'fc-paid', tenant_id: FREEDOM, claim_id: 'claim-paid', amount: 5000, check_number: '701', created_at: '2026-12-03T00:00:00Z' },
    { id: 'fc-noclaim', tenant_id: FREEDOM, claim_id: null, amount: 100, created_at: '2026-12-03T00:00:00Z' },
    // Another partner's check.
    { id: 'rc-1', tenant_id: ROOFCO, claim_id: 'claim-r1', amount: 1000, check_number: '801', carrier_name: 'Gamma', created_at: '2026-12-04T00:00:00Z' },
    // My own check, shared back to me: listed once, as my own claim.
    { id: 'my-1', tenant_id: ME, claim_id: 'claim-mine', amount: 100, check_number: '901', created_at: '2026-12-04T00:00:00Z' },
  ],
  shares: [
    { id: 'i1', check_id: 'fc-1', source_tenant_id: FREEDOM, target_tenant_id: ME, revoked_at: null },
    { id: 'i2', check_id: 'fc-2', source_tenant_id: FREEDOM, target_tenant_id: ME, revoked_at: null },
    { id: 'i3', check_id: 'fc-3', source_tenant_id: FREEDOM, target_tenant_id: ME, revoked_at: null },
    { id: 'i4', check_id: 'fc-paid', source_tenant_id: FREEDOM, target_tenant_id: ME, revoked_at: null },
    { id: 'i5', check_id: 'fc-noclaim', source_tenant_id: FREEDOM, target_tenant_id: ME, revoked_at: null },
    { id: 'i6', check_id: 'rc-1', source_tenant_id: ROOFCO, target_tenant_id: ME, revoked_at: null },
    { id: 'i7', check_id: 'my-1', source_tenant_id: FREEDOM, target_tenant_id: ME, revoked_at: null },
    // Revoked, and shared with someone else: not read.
    { id: 'i8', check_id: 'fc-private', source_tenant_id: FREEDOM, target_tenant_id: ME, revoked_at: '2026-12-11T00:00:00Z' },
    { id: 'i9', check_id: 'fc-private', source_tenant_id: FREEDOM, target_tenant_id: 'someone-else', revoked_at: null },
  ],
};

/** The fake client plus get_check_claim_settlement as SQL 126 answers it: the claim, its settlement and every check on it. */
const sharedInClient = ({ failRpcFor = null, noRpc = false, failOn = null } = {}) => {
  const tables = {
    check_intake_items: SHARED_IN.checks,
    claims: [{ id: 'claim-mine', claim_number: 'MINE-1', policyholder_name: 'Me', policyholder_address: null }],
    claim_settlements: [{ claim_id: 'claim-mine', replacement_cost_value: 1000 }],
    shared_checks: SHARED_IN.shares,
    tenants_public: [{ id: FREEDOM, name: 'Freedom Roofing' }, { id: ROOFCO, name: 'Roof Co' }],
  };
  const client = fakeClient(tables, { failOn });
  client.rpcCalls = [];
  if (!noRpc) {
    client.rpc = async (fn, args) => {
      client.rpcCalls.push([fn, args]);
      const check = SHARED_IN.checks.find((c) => c.id === args.p_check_id);
      if (failRpcFor === check?.claim_id) return { data: null, error: new Error('rpc failed') };
      return { data: {
        claim: SHARED_IN.claims[check.claim_id] ?? null,
        settlement: SHARED_IN.settlements[check.claim_id] ?? null,
        sibling_checks: SHARED_IN.checks.filter((c) => c.claim_id === check.claim_id)
          .map(({ id, check_number, amount, carrier_name, issue_date, status, check_stage, created_at }) => ({ id, check_number, amount, carrier_name, issue_date, status, check_stage, created_at })),
        detected_claim_number: null,
      }, error: null };
    };
  }
  return client;
};

test('claims of checks any partner shares with this company are listed, by the owner\'s ledger figure, under the sharing partner', async () => {
  const fromPayeeLine = (line) => (line ? line.split(' AND ')[0] : null);
  const client = sharedInClient();
  const out = await loadOutstandingClaims(client, ME, { insuredNameFromPayeeLine: fromPayeeLine });
  assert.equal(out.sharedLoaded, true);
  assert.equal(out.sharedClaimCount, 3);
  assert.deepEqual(out.rows.map((r) => [r.claimId, r.outstanding, r.received, r.checkCount, r.partners.map((p) => p.name), r.openCheckId, r.policyholderName]), [
    // Received counts every check on the claim (the private one too), as the shared Claim Ledger card does; the row
    // opens the newest check shared with this company, never the one it cannot open.
    ['claim-f1', 23000, 17000, 3, ['Freedom Roofing'], 'fc-2', 'Pat Doe'],
    ['claim-r1', 7000, 1000, 1, ['Roof Co'], 'rc-1', 'Rae Roe'],
    // No policyholder: the insured comes from the shared check's payee line.
    ['claim-f2', 6000, 4000, 1, ['Freedom Roofing'], 'fc-3', 'JORDAN KIM'],
    // My own claim, listed once as mine (my check shared back to me adds nothing).
    ['claim-mine', 900, 100, 1, [], 'my-1', 'Me'],
  ]);
  // One ledger lookup per shared-in claim (newest shared check), none for my own check, a paid claim drops out.
  assert.deepEqual(client.rpcCalls.map(([fn, a]) => [fn, a.p_check_id]).sort(), [
    [SHARED_CLAIM_LEDGER_RPC, 'fc-2'], [SHARED_CLAIM_LEDGER_RPC, 'fc-3'], [SHARED_CLAIM_LEDGER_RPC, 'fc-paid'], [SHARED_CLAIM_LEDGER_RPC, 'rc-1'],
  ]);
  const incoming = client.reads.find((r) => r.table === 'shared_checks' && r.filters.some((f) => f[1] === 'target_tenant_id'));
  assert.equal(incoming.columns, 'id, check_id, source_tenant_id');
  assert.deepEqual(incoming.filters, [['eq', 'target_tenant_id', ME], ['is', 'revoked_at', null]]);
  const sharedChecksRead = client.reads.find((r) => r.table === 'check_intake_items' && r.columns === OUTSTANDING_SHARED_CHECK_COLUMNS);
  assert.deepEqual([...sharedChecksRead.filters[0][2]].sort(), ['fc-1', 'fc-2', 'fc-3', 'fc-noclaim', 'fc-paid', 'my-1', 'rc-1']);
  // The partner filter offers both sharing partners.
  assert.deepEqual(outstandingPartnerOptions(out.rows).map((p) => [p.name, p.count]), [['Freedom Roofing', 2], ['Roof Co', 1]]);
});

test('shared-in claims are best effort: a failed lookup keeps the rest of the list and says so', async () => {
  const own = (out) => out.rows.filter((r) => r.claimId === 'claim-mine').map((r) => r.outstanding);
  const partial = await loadOutstandingClaims(sharedInClient({ failRpcFor: 'claim-f1' }), ME);
  assert.equal(partial.sharedLoaded, false);
  assert.deepEqual(partial.rows.map((r) => r.claimId).sort(), ['claim-f2', 'claim-mine', 'claim-r1']);
  for (const opts of [{ noRpc: true }, { failOn: 'tenants_public' }]) {
    const out = await loadOutstandingClaims(sharedInClient(opts), ME);
    assert.deepEqual(own(out), [900], JSON.stringify(opts));
  }
  const noRpc = await loadOutstandingClaims(sharedInClient({ noRpc: true }), ME);
  assert.equal(noRpc.sharedLoaded, false);
  assert.equal(noRpc.sharedClaimCount, 0);
  // Names unreadable: the rows still list, under "Partner".
  const noNames = await loadOutstandingClaims(sharedInClient({ failOn: 'tenants_public' }), ME);
  assert.equal(noNames.sharedClaimCount, 3);
  assert.ok(noNames.rows.filter((r) => r.claimId !== 'claim-mine').every((r) => r.partners[0].name === 'Partner'));
});

test('buildSharedOutstandingClaimRows: a shared check missing from the claim\'s checks still counts once; $0 and empty ledgers are not listed', () => {
  const rows = buildSharedOutstandingClaimRows({
    ledgers: [
      { sourceTenantId: FREEDOM, claim: { id: 'c1', claim_number: 'X' }, settlement: { replacement_cost_value: 1000 },
        sharedChecks: [{ id: 'a', claim_id: 'c1', amount: 200 }], claimChecks: [] },
      { sourceTenantId: FREEDOM, claim: { id: 'c2' }, settlement: { replacement_cost_value: 1000 },
        sharedChecks: [{ id: 'b', claim_id: 'c2', amount: 1000 }], claimChecks: [{ id: 'b', amount: 1000 }] },
      { sourceTenantId: FREEDOM, claim: { id: 'c3' }, settlement: null, sharedChecks: [], claimChecks: [] },
    ],
    partnerNames: [{ id: FREEDOM, name: 'Freedom Roofing' }],
  });
  assert.deepEqual(rows.map((r) => [r.claimId, r.received, r.outstanding, r.partners]), [['c1', 200, 800, [{ id: FREEDOM, name: 'Freedom Roofing' }]]]);
});

test('panel: says when checks partners share could not all be loaded', () => {
  const panel = read('src/components/checks/OutstandingClaimsPanel.tsx');
  assert.match(panel, /\{data && !data\.sharedLoaded && \(/);
  assert.match(panel, /Checks partners share with you could not all be loaded, so some of their claims may be missing\./);
});
