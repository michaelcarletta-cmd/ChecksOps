/**
 * Not-monitored loss drafts show no escrow and no draws (owner 2026-12-01): "some of the loss draft checks that are
 * in not-monitored, still show draws. Draws is only for monitored checks ... Unless the check is deemed monitored,
 * funds or loss draft section should not show loss draft escrow or draws."
 *
 * - Check file, Funds tab: the Loss Draft Escrow card (ClaimCashFlowCard, escrow only) sums monitored drafts only
 *   and is not rendered for a check whose own loss draft is not monitored.
 * - Loss Draft list: the Escrowed / Released, Holdback and Draw badges, the file's "unreleased" line and the bar's
 *   Unreleased total leave not-monitored drafts out.
 * - Loss Draft file: the Draws list, the draw line and the escrow figures were already monitored-only.
 * Nothing stored changes: the amounts stay on loss_draft_tracking and show again when the draft is Monitored.
 * Website only: no database or API change.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { escrowLossDraftsForCheck, isMonitoredLossDraft, monitoringTypeOf } from '../../src/lib/lossDraftActions.ts';
import { lossDraftGroupDetails } from '../../src/lib/lossDraftGroups.ts';

const read = (rel) => readFileSync(new URL(`../../${rel}`, import.meta.url), 'utf8');
const draft = (id, extra = {}) => ({ id, total_escrowed: 1000, draw_amount_released: 250, holdback_amount: 0, check_intake_item_id: null, ...extra });

test('monitored is the default; only "not_monitored" is not monitored', () => {
  assert.equal(isMonitoredLossDraft({ monitoring_type: 'monitored' }), true);
  assert.equal(isMonitoredLossDraft({ monitoring_type: null }), true);
  assert.equal(isMonitoredLossDraft({}), true);
  assert.equal(isMonitoredLossDraft({ monitoring_type: 'not_monitored' }), false);
  assert.equal(isMonitoredLossDraft(null), false);
  // The same reading as the Monitored / Not Monitored toggle.
  assert.equal(monitoringTypeOf('not_monitored'), 'not_monitored');
  assert.equal(monitoringTypeOf(undefined), 'monitored');
});

test('Funds tab escrow: monitored drafts only; a check whose own draft is not monitored shows none', () => {
  const own = draft('own', { check_intake_item_id: 'chk-1', monitoring_type: 'not_monitored' });
  const sibling = draft('sib', { check_intake_item_id: 'chk-2', monitoring_type: 'monitored' });
  // The complaint: a not-monitored check with amounts on its draft.
  assert.deepEqual(escrowLossDraftsForCheck([own], 'chk-1'), []);
  // Another check of the same claim being monitored does not put escrow on this check's Funds tab.
  assert.deepEqual(escrowLossDraftsForCheck([own, sibling], 'chk-1'), []);
  // The monitored check shows its own draft, not the not-monitored one.
  assert.deepEqual(escrowLossDraftsForCheck([own, sibling], 'chk-2'), [sibling]);
  // Stored data is untouched, so setting the draft back to Monitored brings it back.
  const again = { ...own, monitoring_type: 'monitored' };
  assert.deepEqual(escrowLossDraftsForCheck([again], 'chk-1'), [again]);
  assert.equal(again.total_escrowed, 1000);
  // A check with no draft of its own keeps the claim's monitored drafts; no draft, no card.
  assert.deepEqual(escrowLossDraftsForCheck([sibling, own], 'chk-3'), [sibling]);
  assert.deepEqual(escrowLossDraftsForCheck([own], null), []);
  assert.deepEqual(escrowLossDraftsForCheck([], 'chk-1'), []);
  // A draft with no monitoring type counts as monitored (the column's default).
  const legacy = draft('legacy', { check_intake_item_id: 'chk-1' });
  assert.deepEqual(escrowLossDraftsForCheck([legacy], 'chk-1'), [legacy]);
  // Two mortgagees on one check, one monitored: that one's escrow shows.
  const second = draft('second', { check_intake_item_id: 'chk-1', monitoring_type: 'monitored' });
  assert.deepEqual(escrowLossDraftsForCheck([own, second], 'chk-1'), [second]);
});

test('Funds tab card reads the monitoring type and renders from the monitored drafts', () => {
  const card = read('src/components/loss-draft/ClaimCashFlowCard.tsx');
  assert.match(card, /import \{ escrowLossDraftsForCheck \} from "@\/lib\/lossDraftActions";/);
  assert.match(card, /const DRAFT_AMOUNT_COLUMNS = "id, total_escrowed, draw_amount_released, holdback_amount, escrow_status, monitoring_type, check_intake_item_id";/);
  assert.match(card, /const \{ data: allDrafts = \[\] \} = useQuery\(\{\s*queryKey: \["claim-loss-drafts", claimId, checkIntakeItemId\],/);
  assert.match(card, /const drafts = escrowLossDraftsForCheck\(allDrafts, checkIntakeItemId\);/);
  // Everything after the filter uses the filtered list: nothing is shown or summed from allDrafts.
  const after = card.slice(card.indexOf('const drafts = escrowLossDraftsForCheck('));
  assert.equal(after.match(/allDrafts/g).length, 1);
  assert.match(after, /if \(escrowOnly\) \{\s*if \(drafts\.length === 0\) return null;\s*const totals = lossDraftEscrowTotals\(drafts\);/);
  // Read only: the card writes nothing, so no stored draw or escrow amount changes.
  assert.doesNotMatch(card, /\.(insert|update|delete|upsert|rpc)\(/);
  // Changing Monitored / Not Monitored refreshes the card's read.
  const actions = read('src/components/loss-draft/detail/LossDraftActionsTab.tsx');
  const setType = actions.slice(actions.indexOf('const setMonitoringType = async'), actions.indexOf('const adminResetStatus = async'));
  assert.match(setType, /qc\.invalidateQueries\(\{ queryKey: \["claim-loss-drafts"\] \}\);/);
});

test('Loss Draft list: escrow, holdback and draw badges, and the unreleased totals, are for monitored files only', () => {
  const dashboard = read('src/components/loss-draft/LossDraftDashboard.tsx');
  assert.match(dashboard, /const notMonitored = \(d\.monitoring_type \?\? "monitored"\) === "not_monitored";/);
  assert.match(dashboard, /\{!notMonitored && \(\s*<Badge variant="outline" className="text-\[10px\] tabular-nums">\s*Escrowed \{formatCompactAmount\(escrowed\)\}/);
  assert.match(dashboard, /\{!notMonitored && d\.holdback_amount > 0 && \(/);
  assert.match(dashboard, /\{!notMonitored && d\.draw_stage > 0 && \(/);
  assert.doesNotMatch(dashboard, /\n\s*\{d\.holdback_amount > 0 && \(/);
  assert.doesNotMatch(dashboard, /\n\s*\{d\.draw_stage > 0 && \(/);
  // The not-monitored file is still listed and labelled.
  assert.match(dashboard, /\{notMonitored && \(\s*<Badge[^>]*>Not monitored<\/Badge>/);
  // The bar's Unreleased total and the amount search leave not-monitored files out.
  assert.match(dashboard, /const visibleUnreleased = prioritized\.reduce\(\(s, d\) => s \+ \(isMonitored\(d\) \? \(d\.unreleased_amount \?\? 0\) : 0\), 0\);/);
  assert.match(dashboard, /\(isMonitored\(d\) && \(matchesAmountQuery\(q, d\.unreleased_amount\) \|\| matchesAmountQuery\(q, d\.total_escrowed\)\)\)/);

  // The claim file's summary line.
  const row = (id, extra = {}) => ({ id, claim_id: 'c1', claim_number: 'N-1', policyholder_name: 'Pat', escrow_status: 'sent_to_lender', unreleased_amount: 100, ...extra });
  assert.deepEqual(lossDraftGroupDetails([row('a', { monitoring_type: 'not_monitored' })]), ['sent_to_lender']);
  assert.deepEqual(lossDraftGroupDetails([row('a', { monitoring_type: 'monitored' })]), ['sent_to_lender', '$100.00 unreleased']);
  assert.deepEqual(lossDraftGroupDetails([row('a')]), ['sent_to_lender', '$100.00 unreleased']);
  // A file with both: only the monitored draft's amount.
  assert.deepEqual(
    lossDraftGroupDetails([row('a', { monitoring_type: 'not_monitored', unreleased_amount: 900 }), row('b', { monitoring_type: 'monitored', unreleased_amount: 40 })]),
    ['sent_to_lender', '$40.00 unreleased'],
  );
});

test('Loss Draft file: draws, the draw line and the escrow figures stay monitored-only', () => {
  const panel = read('src/components/loss-draft/LossDraftDetailPanel.tsx');
  assert.match(panel, /const isMonitored = draft\.monitoring_type !== "not_monitored";/);
  assert.match(panel, /\{isMonitored \? \(\s*<div[^>]*>\s*Draw #\{draft\.draw_stage\} · Holdback \{fmtMoney\(draft\.holdback_amount\)\}/);
  assert.match(panel, /\{isMonitored \? `Draws \(\$\{releases\.length\}\)` : "Ledger"\}/);
  assert.match(panel, /showDraws=\{isMonitored\}/);
  const releases = read('src/components/loss-draft/detail/LossDraftReleasesTab.tsx');
  assert.match(releases, /\{showDraws && \(\s*<>\s*<Separator \/>\s*<p[^>]*>Draws<\/p>/);
  const actions = read('src/components/loss-draft/detail/LossDraftActionsTab.tsx');
  assert.match(actions, /\{isMonitored && \(\s*<div[^>]*>\s*<Stat label="Total Escrowed"/);
});
