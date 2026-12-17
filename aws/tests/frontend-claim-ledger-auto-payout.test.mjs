// Claim Ledger: the check's stakeholders, each one's share (a percent of the check or a flat amount)
// and the "Automatic payout" switch for one check (SQL 196, route check-auto-payout).
// Owner 2026-12-15: "Move to Claim Ledger"; turning on asks for the authenticator code once, turning
// off asks a simple confirm; pay when the check clears; one "$0.75 Disbursement" per payout; shares
// above the check: warn, still allow the deposit, not paid automatically until fixed; "make sure that
// the tenant can pay stakeholders by a percent of the check if they prefer the same way it shows now
// in disbursements".
// (It imports .ts files, so it runs only with --experimental-strip-types and is in no Node 20 test list.)
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  CHECK_AUTO_PAYOUT_DESCRIPTION,
  CHECK_AUTO_PAYOUT_FEE_LINE,
  CHECK_AUTO_PAYOUT_OFF_LINE,
  CHECK_AUTO_PAYOUT_SWITCH_LABEL,
  CHECK_AUTO_PAYOUT_TITLE,
  checkAutoPayoutErrorMessage,
  checkAutoPayoutQueryKey,
  checkAutoPayoutShownShares,
  checkAutoPayoutStatusLine,
  checkAutoPayoutStopped,
} from '../../src/lib/checkAutoPayout.ts';
import { feePayoutDollars } from '../../src/lib/payments/stakeholderFeeMath.ts';
import {
  SHARES_OVER_CHECK_TITLE,
  shareCents,
  shareLabel,
  sharesOverCheckDepositMessage,
  stakeholderShareTotals,
  stakeholderShareTotalsFromRecords,
} from '../../src/lib/payments/stakeholderShareTotals.ts';

const read = (p) => readFileSync(new URL(`../../${p}`, import.meta.url), 'utf8');

const card = read('src/components/payments/CheckAutoPayoutCard.tsx');
const hook = read('src/hooks/useCheckAutoPayout.ts');
const lib = read('src/lib/checkAutoPayout.ts');
const totals = read('src/lib/payments/stakeholderShareTotals.ts');
const warning = read('src/lib/payments/depositShareWarning.ts');
const settlement = read('src/components/check-review/ReviewSettlementTab.tsx');
const review = read('src/components/check-review/CheckReviewConsole.tsx');
const manager = read('src/components/disbursement/CheckStakeholdersManager.tsx');
const editor = read('src/components/disbursement/StakeholderFeeEditor.tsx');
const fees = read('src/lib/payments/stakeholderFees.ts');
const depositOps = read('src/components/deposit-ops/DepositOperationsConsole.tsx');
const commandCenter = read('src/pages/CheckCommandCenter.tsx');
const api = read('aws/functions/api/check-auto-payout.mjs');

const CHECK = '99999999-9999-4999-8999-999999999999';
const SHARES = (total, amount = 100000) => ({ check_amount_cents: amount, total_cents: total, stakeholders: [] });
const PAYOUT = {
  check_id: CHECK, tenant_id: '33333333-3333-4333-8333-333333333333', enabled: true, status: 'armed',
  snapshot: SHARES(35000), current: SHARES(35000), matches_snapshot: true, over_allocated: false, check_payable: true,
  prior_payout: false, enabled_at: '2026-12-15T15:00:00.000Z', enabled_by_name: 'Ada Lovelace', enabled_by_you: false,
  claimed_at: null, finished_at: null, last_error: null,
};

test('placement: stakeholders and the automatic payout card are in the Claim Ledger tab, in that order, and no longer in Review', () => {
  const ledger = settlement.indexOf('<ClaimLedgerCard');
  const stakeholders = settlement.indexOf('<CheckStakeholdersManager checkIntakeItemId={checkId} />');
  const payout = settlement.indexOf('<CheckAutoPayoutCard checkId={checkId} />');
  assert.ok(ledger > 0 && stakeholders > ledger && payout > stakeholders);
  assert.equal(settlement.split('<CheckStakeholdersManager').length, 2, 'rendered once');
  assert.equal(settlement.split('<CheckAutoPayoutCard').length, 2, 'rendered once');
  // Review keeps a one-line pointer, and no stakeholder list or payout switch of its own.
  assert.doesNotMatch(review, /CheckStakeholdersManager|StakeholderFeeEditor|CheckAutoPayout/);
  assert.match(review, />Stakeholders are in the Claim Ledger, on the Settlement tab\.<\/p>/);
  // The tab that shows them is the review panel's Settlement tab.
  assert.match(commandCenter, /<TabsContent value="settlement"[^>]*>\s*<ReviewSettlementTab checkId=\{reviewCheckId\} \/>/);
});

test('a share is a percent of the check or a flat amount, in the Claim Ledger as in disbursements', () => {
  // The stakeholder list the Claim Ledger renders carries the share editor, with both choices.
  assert.match(manager, /<StakeholderFeeEditor\s+checkId=\{checkIntakeItemId\}/);
  assert.match(editor, /\(\["percent", "flat"\] as const\)\.map/);
  assert.match(editor, /\{t === "percent" \? "% of check" : "Flat \$"\}/);
  // A percent is of the whole check amount; the card names the share the same way.
  assert.equal(shareLabel({ type: 'percent', value: 10 }), '10% of check');
  assert.equal(shareLabel({ type: 'percent', value: 12.5 }), '12.5% of check');
  assert.equal(shareLabel({ type: 'flat', value: 500 }), 'Flat $500.00');
  assert.equal(shareLabel({ type: 'flat', value: 0 }), null);
  assert.equal(shareLabel(null), null);
  assert.match(card, /share\.cents > 0 \? label \?\? "Share" : "No share set"/);
});

test('copy: plain words, one "$0.75 Disbursement" per payout, and no Same Day or Next Day anywhere', () => {
  assert.equal(CHECK_AUTO_PAYOUT_TITLE, 'Automatic payout');
  assert.equal(CHECK_AUTO_PAYOUT_SWITCH_LABEL, 'Pay stakeholders automatically after the check clears');
  assert.equal(CHECK_AUTO_PAYOUT_FEE_LINE, '$0.75 Disbursement per payout.');
  assert.equal(CHECK_AUTO_PAYOUT_OFF_LINE, 'Off. Stakeholders are not paid automatically.');
  assert.match(card, /\{CHECK_AUTO_PAYOUT_TITLE\}/);
  assert.match(card, /\{CHECK_AUTO_PAYOUT_DESCRIPTION\}/);
  assert.match(card, /\{CHECK_AUTO_PAYOUT_SWITCH_LABEL\}/);
  assert.match(card, /\{CHECK_AUTO_PAYOUT_FEE_LINE\}/);
  assert.match(card, /checkAutoPayoutStatusLine\(data\) \?\? CHECK_AUTO_PAYOUT_OFF_LINE/);
  const shown = [
    'Turn off automatic payout?',
    'Keep it on',
    'Turn off',
    'Turn on again',
    'Try again',
    'Automatic payout is on',
    'Automatic payout is off',
    'Could not turn this on',
    'Could not turn this off',
    'To turn this on, we will ask for the code from your authenticator app.',
    'You can still deposit this check.',
    'No stakeholders on this check yet.',
  ];
  for (const text of shown) assert.ok(card.includes(text), text);
  const words = [
    CHECK_AUTO_PAYOUT_TITLE, CHECK_AUTO_PAYOUT_DESCRIPTION, CHECK_AUTO_PAYOUT_SWITCH_LABEL, CHECK_AUTO_PAYOUT_FEE_LINE,
    CHECK_AUTO_PAYOUT_OFF_LINE, SHARES_OVER_CHECK_TITLE, sharesOverCheckDepositMessage(1, 1), sharesOverCheckDepositMessage(2, 5), ...shown,
  ].join(' ');
  assert.doesNotMatch(words, /opt-?in|step-?up|TOTP|tenant|SQL|two-factor|2FA|snapshot|armed|claimed|stale|allocat/i);
  // No speed wording in anything this screen is made of.
  for (const [name, src] of Object.entries({ card, hook, lib, totals, warning, settlement })) {
    assert.doesNotMatch(src, /same[\s-]?day|next[\s-]?day|\bACH\b|\bRTP\b|instant/i, name);
  }
  // One fee line, once.
  assert.equal(card.split('CHECK_AUTO_PAYOUT_FEE_LINE').length, 3, 'imported and shown once');
  assert.equal(`${card}${lib}`.split('0.75').length, 2);
});

test('a status line in plain words for every status the server names', () => {
  const lines = {};
  for (const status of ['off', 'armed', 'claimed', 'paid', 'partial', 'failed', 'stale', 'over_allocated']) {
    lines[status] = checkAutoPayoutStatusLine({ ...PAYOUT, enabled: status !== 'off', status }) ?? CHECK_AUTO_PAYOUT_OFF_LINE;
    assert.ok(lines[status].endsWith('.'), status);
  }
  assert.equal(new Set(Object.values(lines)).size, 8, 'each status reads differently');
  assert.equal(lines.off, 'Off. Stakeholders are not paid automatically.');
  assert.equal(lines.armed, 'On. $350.00 will be paid when the deposit clears or 4 business days after Check Alt accepts it.');
  assert.equal(lines.claimed, 'The payout is being sent now.');
  assert.equal(lines.paid, 'Every stakeholder was paid.');
  assert.match(lines.partial, /^Some stakeholders were paid, but not all\./);
  assert.match(lines.failed, /did not go through/);
  assert.match(lines.stale, /^Stopped: the shares or the check amount changed after this was turned on\. Turn it on again/);
  assert.match(lines.over_allocated, /^Stopped: the shares add up to more than the check\./);
});

test('stopped: shares changed after the turn-on says so and offers turning it on again; the list shows the server\'s own figures', () => {
  assert.equal(checkAutoPayoutStopped(PAYOUT), false);
  assert.equal(checkAutoPayoutStopped({ ...PAYOUT, matches_snapshot: false }), true);
  assert.equal(checkAutoPayoutStopped({ ...PAYOUT, status: 'stale' }), true);
  assert.equal(checkAutoPayoutStopped({ ...PAYOUT, status: 'over_allocated' }), true);
  for (const status of ['off', 'claimed', 'paid', 'partial', 'failed']) {
    assert.equal(checkAutoPayoutStopped({ ...PAYOUT, status, matches_snapshot: false }), false, status);
  }
  assert.equal(checkAutoPayoutStopped(null), false);
  assert.match(checkAutoPayoutStatusLine({ ...PAYOUT, matches_snapshot: false }), /changed after this was turned on\. Turn it on again/);
  assert.match(card, /\{stopped && canChange && !overAllocated && \(\s*<Button[^>]*onClick=\{\(\) => save\(true\)\}>\s*Turn on again\s*<\/Button>/);

  // What is listed: the recorded shares while they are what is paid, otherwise the shares now.
  const changed = { ...PAYOUT, current: SHARES(50000) };
  assert.equal(checkAutoPayoutShownShares(PAYOUT), PAYOUT.snapshot);
  assert.equal(checkAutoPayoutShownShares({ ...changed, matches_snapshot: false }), changed.current);
  assert.equal(checkAutoPayoutShownShares({ ...changed, status: 'stale', matches_snapshot: false }), changed.current);
  assert.equal(checkAutoPayoutShownShares({ ...changed, status: 'off', enabled: false }), changed.current);
  for (const status of ['claimed', 'paid', 'partial', 'failed']) {
    assert.equal(checkAutoPayoutShownShares({ ...changed, status, matches_snapshot: false }), changed.snapshot, status);
  }
  assert.equal(checkAutoPayoutShownShares({ ...PAYOUT, status: 'off', enabled: false, snapshot: null }), PAYOUT.current);
  assert.equal(checkAutoPayoutShownShares(null), null);
  // The dollars on the card are the server's cents, never a figure worked out in the browser.
  assert.match(card, /\{checkAutoPayoutDollars\(share\.cents\)\}/);
  assert.match(card, /\{checkAutoPayoutDollars\(shares\.total_cents\)\}/);
  assert.match(card, /checkAutoPayoutDollars\(checkAmountCents\)/);
  assert.doesNotMatch(card, /feePayoutDollars|stakeholderShareTotals\(|Math\.round/);
  // A share label is shown only when it is what the server's amount came from.
  assert.match(card, /shareCents\(fee, checkAmountCents \/ 100\) !== share\.cents\) return null;/);
});

test('turning on: the existing step-up dialog, forced, for the check\'s company and payout.auto_arm, then the setter', () => {
  assert.match(hook, /const \{ requireStepUp \} = useStepUp\(\);/);
  const on = hook.slice(hook.indexOf('if (enabled) {'), hook.indexOf('return invokePayout(checkId, { action: "set", enabled }'));
  assert.ok(on.length > 0, 'the step-up comes before the set call');
  // The company is the one the server stated for this check, not the viewer's.
  assert.match(on, /const tenantId = payout\.data\?\.tenant_id \?\? null;/);
  assert.match(on, /actionKey: CHECK_AUTO_PAYOUT_TOTP_ACTION,\s*checkId,\s*tenantId,/);
  assert.match(on, /\{ force: true \},/);
  assert.match(on, /if \(!passed\) \{\s*throw new CheckAutoPayoutError\(/);
  assert.match(hook, /supabase\.functions\.invoke\(CHECK_AUTO_PAYOUT_FUNCTION, \{\s*body: \{ \.\.\.body, checkId \},/);
  assert.match(hook, /invokePayout\(checkId!, \{ action: "get" \}/);
  assert.doesNotMatch(hook, /useTenant/);
  // No code box of their own, and no table or step-up log access.
  for (const src of [card, hook]) {
    assert.doesNotMatch(src, /<Input|InputOTP|stepUpAwsTotp|verifyAwsTotp|\.from\(|\.rpc\(/);
    assert.doesNotMatch(src, /financial_stepup_log|check_auto_payouts/);
  }
  assert.match(card, /onCheckedChange=\{\(next\) => \(next \? save\(true\) : setConfirmOff\(true\)\)\}/);
});

test('turning off: a simple confirm, then the setter with no code', () => {
  assert.match(card, /<AlertDialog open=\{confirmOff\} onOpenChange=\{setConfirmOff\}>/);
  assert.match(card, /<AlertDialogCancel>Keep it on<\/AlertDialogCancel>/);
  assert.match(card, /<AlertDialogAction onClick=\{\(\) => save\(false\)\}>Turn off<\/AlertDialogAction>/);
  assert.equal(hook.split('requireStepUp(').length, 2);
  assert.ok(hook.indexOf('requireStepUp(') > hook.indexOf('if (enabled) {'));
});

test('loading, errors and saving; the switch shows what the server said; hidden where it cannot be served', () => {
  assert.match(card, /const \{ toast \} = useToast\(\);/);
  assert.match(card, /variant: "destructive"/);
  assert.match(card, /payout\.isLoading \? \(/);
  assert.match(card, /payout\.isError \? \(/);
  assert.match(card, /checked=\{enabled\}\s*disabled=\{busy \|\| !canChange\}/);
  assert.match(card, /const enabled = data\?\.enabled === true;/);
  assert.match(hook, /onSuccess: \(saved\) => \{\s*qc\.setQueryData\(key, saved\);/);
  assert.match(card, /if \(unavailable \|\| notAllowed\) return null;/);
  assert.match(hook, /unavailable: checkAutoPayoutUnavailable\(payout\.error\)/);
  // Who turned it on and when.
  assert.match(card, /const turnedOn = checkAutoPayoutTurnedOnLine\(data\);/);
  assert.match(card, /\{turnedOn && <p[^>]*>\{turnedOn\}<\/p>\}/);
});

test('every error code the API answers has its own plain message on this screen', () => {
  const codes = [
    ...[...api.matchAll(/^  \['auto_payout_[a-z_]+', \d{3}, '([a-z_]+)',/gm)].map((m) => m[1]),
    'check_auto_payout_not_ready', 'check_auto_payout_not_applied', 'missing_check', 'step_up_cancelled',
  ];
  for (const code of [
    'totp_required', 'not_authorized', 'check_not_found', 'already_processed', 'in_progress', 'check_not_payable',
    'prior_payout', 'check_amount_missing', 'no_stakeholders', 'no_shares', 'over_allocated',
  ]) assert.ok(codes.includes(code), `the API answers ${code}`);
  for (const code of codes) {
    const message = checkAutoPayoutErrorMessage(code, 'FALLBACK');
    assert.notEqual(message, 'FALLBACK', code);
    assert.ok(message.endsWith('.'), code);
    assert.doesNotMatch(message, /same[\s-]?day|next[\s-]?day|snapshot|armed|stale|allocat/i, code);
  }
  // The hook turns the server's code into that message, and the card shows it.
  assert.match(hook, /new CheckAutoPayoutError\(checkAutoPayoutErrorMessage\(code, fallback\), code, status\)/);
  assert.match(card, /description: error instanceof Error \? error\.message : String\(error\),/);
});

test('a changed share, or a stakeholder added or removed, reads the automatic payout again', () => {
  assert.deepEqual(checkAutoPayoutQueryKey(CHECK), ['check-auto-payout', CHECK]);
  assert.match(hook, /const key = checkAutoPayoutQueryKey\(checkId \?\? ""\);/);
  assert.match(fees, /qc\.invalidateQueries\(\{ queryKey: checkAutoPayoutQueryKey\(checkId\) \}\);/);
  assert.equal(manager.split('qc.invalidateQueries({ queryKey: checkAutoPayoutQueryKey(checkIntakeItemId) });').length, 3, 'add and remove');
});

test('share totals: percent and flat mixed, rounded exactly as feePayoutDollars', () => {
  // $10,000 check: 10% + 2.5% + flat $1,200.50 + nothing.
  const mixed = stakeholderShareTotals([
    { type: 'percent', value: 10 }, { type: 'percent', value: 2.5 }, { type: 'flat', value: 1200.5 }, null,
  ], 10000);
  assert.deepEqual(mixed, {
    checkAmountCents: 1000000, shareCents: [100000, 25000, 120050, 0], totalCents: 245050, overAllocated: false, overByCents: 0,
  });
  // Every share in cents is the payout the payment screen pre-fills, for awkward amounts too.
  const amounts = [0.01, 1, 33.33, 100, 999.99, 1234.56, 10000, 15432.1, 250000.05];
  const percents = [0.01, 1, 2.5, 3.333, 7.25, 10, 12.5, 33.3333, 50, 99.99, 100];
  const flats = [0.01, 0.75, 1, 19.999, 250.555, 500, 1200.5, 99999.99];
  let checked = 0;
  for (const amount of amounts) {
    for (const value of percents) {
      const fee = { type: 'percent', value };
      assert.equal((shareCents(fee, amount) / 100).toFixed(2), feePayoutDollars(fee, amount) || '0.00', `${value}% of ${amount}`);
      checked += 1;
    }
    for (const value of flats) {
      const fee = { type: 'flat', value };
      assert.equal((shareCents(fee, amount) / 100).toFixed(2), feePayoutDollars(fee, amount) || '0.00', `flat ${value}`);
      checked += 1;
    }
  }
  assert.equal(checked, 171);
  // Nothing to pay: no fee, a zero fee, a percent of a check with no amount.
  assert.equal(shareCents(null, 100), 0);
  assert.equal(shareCents({ type: 'percent', value: 0 }, 100), 0);
  assert.equal(shareCents({ type: 'percent', value: 10 }, 0), 0);
  assert.equal(shareCents({ type: 'flat', value: 0 }, 100), 0);
  assert.equal(feePayoutDollars({ type: 'percent', value: 10 }, 0), '');
});

test('shares above the check: exactly at the check is fine, one cent over is not; a flat share counts with no amount', () => {
  const at = stakeholderShareTotals([{ type: 'percent', value: 60 }, { type: 'flat', value: 400 }], 1000);
  assert.deepEqual([at.totalCents, at.overAllocated, at.overByCents], [100000, false, 0]);
  const over = stakeholderShareTotals([{ type: 'percent', value: 60 }, { type: 'flat', value: 400.01 }], 1000);
  assert.deepEqual([over.totalCents, over.overAllocated, over.overByCents], [100001, true, 1]);
  assert.equal(stakeholderShareTotals([{ type: 'percent', value: 50 }, { type: 'percent', value: 50 }], 333.33).overAllocated, true, 'two halves of an odd amount round up to one cent over');
  assert.equal(stakeholderShareTotals([{ type: 'percent', value: 70 }, { type: 'percent', value: 40 }], 2500).overByCents, 25000);
  // No amount yet: percents are nothing, a flat share is already more than the check.
  assert.deepEqual(stakeholderShareTotals([{ type: 'percent', value: 100 }], null), {
    checkAmountCents: null, shareCents: [0], totalCents: 0, overAllocated: false, overByCents: 0,
  });
  assert.equal(stakeholderShareTotals([{ type: 'flat', value: 5 }], null).overAllocated, true);
  assert.equal(stakeholderShareTotals([], 100).overAllocated, false);
  // From rows as the table holds them (numeric columns arrive as text; an unreadable fee is no share).
  const rows = [
    { fee_type: 'percent', fee_percent: '25.0000', fee_amount: null },
    { fee_type: 'flat', fee_percent: null, fee_amount: '800.00' },
    { fee_type: null, fee_percent: null, fee_amount: null },
    { fee_type: 'percent', fee_percent: '250', fee_amount: null },
  ];
  assert.deepEqual(stakeholderShareTotalsFromRecords(rows, '1000.00'), {
    checkAmountCents: 100000, shareCents: [25000, 80000, 0, 0], totalCents: 105000, overAllocated: true, overByCents: 5000,
  });
  assert.doesNotMatch(totals, /supabase|fetch\(|\.from\(|useQuery|useState|@\//);
});

test('before a deposit: a warning that still lets the deposit go, at every place a deposit starts', () => {
  assert.equal(
    sharesOverCheckDepositMessage(1, 1),
    'The stakeholder shares on this check add up to more than the check. You can still deposit. Automatic payout will not pay this check until the shares are fixed.\n\nDeposit anyway?',
  );
  assert.equal(
    sharesOverCheckDepositMessage(2, 5),
    'The stakeholder shares add up to more than the check on 2 of these 5 checks. You can still deposit. Automatic payout will not pay those checks until the shares are fixed.\n\nDeposit anyway?',
  );
  // The reads never stop a deposit: unreadable shares mean no warning.
  assert.match(warning, /if \(checks\.error \|\| shares\.error\) return \[\];/);
  assert.match(warning, /\} catch \{\s*return \[\];/);
  assert.match(warning, /if \(over\.length === 0\) return true;/);
  assert.match(warning, /stakeholderShareTotalsFromRecords\(byCheck\.get\(check\.id\) \?\? \[\], check\.amount\)\.overAllocated/);
  assert.doesNotMatch(warning, /\.update\(|\.insert\(|\.delete\(|\.rpc\(|functions\.invoke/);
  // Deposit Operations: Submit and Resubmit Deposit both go through the mutation.
  assert.match(depositOps, /mutationFn: async \(checkId: string\) => \{[^}]*?if \(!\(await confirmDepositWithSharesOverCheck\(\[checkId\]\)\)\) return null;\s*const result = await runCheckAltDepositClick\(checkId, \{/);
  assert.match(depositOps, /onSuccess: \(result\) => \{\s*if \(!result\) return;/);
  // Check Command Center: the one-check Deposit button and the bulk deposit, before any deposit call.
  const single = commandCenter.slice(commandCenter.indexOf('const handleDepositWithCheckAlt = async () => {'));
  assert.ok(single.indexOf('if (!(await confirmDepositWithSharesOverCheck([checkId]))) return;') > 0);
  assert.ok(single.indexOf('if (!(await confirmDepositWithSharesOverCheck([checkId]))) return;') < single.indexOf('runCheckAltDepositClick(checkId, {'));
  const bulk = commandCenter.slice(commandCenter.indexOf('const runBulkDeposit = useCallback('));
  assert.ok(bulk.indexOf('if (!(await confirmDepositWithSharesOverCheck(checks.map((c) => c.id)))) return;') > 0);
  assert.ok(bulk.indexOf('if (!(await confirmDepositWithSharesOverCheck(checks.map((c) => c.id)))) return;') < bulk.indexOf('depositChecksInSequence('));
  assert.equal(commandCenter.split('runCheckAltDepositClick(').length, 3, 'no other deposit call in the page');
  assert.equal(depositOps.split('runCheckAltDepositClick(').length, 2);
  // The card says the same on the Claim Ledger.
  assert.match(card, /\{overAllocated && \(/);
  assert.match(card, /\{SHARES_OVER_CHECK_TITLE\}/);
  assert.equal(SHARES_OVER_CHECK_TITLE, 'The shares add up to more than the check');
  assert.match(card, /const overAllocated = data\?\.over_allocated === true \|\| data\?\.status === "over_allocated";/);
});
