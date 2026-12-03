// Select checks / Select all on the Checks page (owner 2026-12-03): only Endorsing and Ready for
// Deposit; Endorsing resends endorsement emails and moves nothing; Ready for Deposit deposits the
// selected checks through CheckAlt, one after another.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  BULK_SELECT_LANES,
  ENDORSEMENT_RESEND_COLUMNS,
  depositChecksInSequence,
  describeBulkDepositSummary,
  describeResendSummary,
  fetchEndorsementsForChecks,
  isBulkSelectLane,
  planEndorsementResend,
  resendEndorsementEmails,
} from '../../src/lib/checkBulkActions.ts';

const page = readFileSync(new URL('../../src/pages/CheckCommandCenter.tsx', import.meta.url), 'utf8');

test('only Endorsing and Ready for Deposit offer selection', () => {
  assert.deepEqual([...BULK_SELECT_LANES], ['endorsements', 'ready']);
  assert.equal(isBulkSelectLane('endorsements'), true);
  assert.equal(isBulkSelectLane('ready'), true);
  for (const tab of ['deposited', 'reissue', 'review', 'all', '', null, undefined]) {
    assert.equal(isBulkSelectLane(tab), false, String(tab));
  }
});

test('the page gates every checkbox and the bar on the two lanes and moves no check', () => {
  assert.match(page, /const bulkSelectLane = isBulkSelectLane\(activeTab\);/);
  assert.match(page, /\{bulkSelectLane && bulkSelected\.size > 0 && \(\(\) => \{/);
  assert.match(page, /if \(bulkSelectLane && group\.checks\.length > 1\) \{/);
  assert.match(page, /leading=\{bulkSelectLane \? \(/);
  assert.match(page, /\{bulkSelectLane && filteredChecks\.length > 0 && \(\(\) => \{/);
  // Switching lanes clears the selection, so nothing selected on one lane acts on another.
  assert.match(page, /useEffect\(\(\) => \{ setBulkSelected\(new Set\(\)\); \}, \[activeTab\]\);/);
  // The old status-move bar is gone.
  assert.doesNotMatch(page, /runBulkDecision/);
  assert.doesNotMatch(page, /Bulk decision:/);
  // Endorsing: resend only. Ready: CheckAlt deposit, the per-check button's flow.
  assert.match(page, /activeTab === "endorsements" && \(\s*<Button[^]*?onClick=\{\(\) => runBulkResend\(inLane\.map\(/);
  assert.match(page, /action: "send_endorsement_request", endorsementId: row\.id, method: "email", cc: cc \? \[cc\] : undefined/);
  assert.match(page, /activeTab === "ready" && \(\s*<Button[^]*?onClick=\{\(\) => runBulkDeposit\(depositable\)\}/);
  assert.match(page, /runCheckAltDepositClick\(checkId, \{ apiBaseUrl: awsApiBaseUrl\(\), requireStepUp: requireBulkStepUp \}\)/);
  assert.match(page, /disabled=\{bulkRunning \|\| !canBulkDeposit \|\| !bulkDepositsEnabled \|\| inLane\.length === 0\}/);
});

const row = (over = {}) => ({
  id: 'e1', check_id: 'c1', payee_name: 'Jane Doe', payee_type: 'insured', status: 'sent',
  signed_at: null, request_sent_at: '2026-12-01T00:00:00Z', contact_email: 'jane@example.com', ...over,
});

test('resend goes only to payees already asked, unsigned, with an email, and never a mortgage company', () => {
  const plan = planEndorsementResend([
    row(),
    row({ id: 'e2', status: 'signed' }),
    row({ id: 'e3', status: 'pending', signed_at: '2026-12-02T00:00:00Z' }),
    row({ id: 'e4', status: 'waived' }),
    row({ id: 'e5', payee_type: 'mortgage_company' }),
    row({ id: 'e6', request_sent_at: null }),
    row({ id: 'e7', contact_email: '  ' }),
    row({ id: 'e8', status: 'expired' }),
  ]);
  assert.deepEqual(plan.send.map((r) => r.id), ['e1', 'e8']);
  assert.deepEqual(plan.skipped.map((s) => [s.row.id, s.reason]), [
    ['e2', 'signed'], ['e3', 'signed'], ['e4', 'signed'], ['e5', 'mortgage_company'], ['e6', 'not_sent_yet'], ['e7', 'no_email'],
  ]);
});

test('resend sends each, keeps going after a failure, and reports the counts', async () => {
  const sent = [];
  const summary = await resendEndorsementEmails(['c1', 'c2', 'c1'], {
    fetchEndorsements: async (ids) => {
      assert.deepEqual(ids, ['c1', 'c2']);
      return [row(), row({ id: 'e2', check_id: 'c2', payee_name: 'Bob' }), row({ id: 'e3', check_id: 'c2', request_sent_at: null }), row({ id: 'x', check_id: 'other' })];
    },
    sendOne: async (r) => { sent.push(r.id); return { error: r.id === 'e1' ? 'Request was sent recently. Please wait before resending.' : null }; },
  });
  assert.deepEqual(sent, ['e1', 'e2']);
  assert.equal(summary.sent, 1);
  assert.equal(summary.checks, 2);
  assert.equal(summary.skipped.not_sent_yet, 1);
  assert.deepEqual(summary.failed, [{ checkId: 'c1', payeeName: 'Jane Doe', message: 'Request was sent recently. Please wait before resending.' }]);
  const told = describeResendSummary(summary);
  assert.equal(told.ok, false);
  assert.equal(told.title, 'Resent 1 endorsement email for 2 checks');
  assert.match(told.description, /^1 failed: Jane Doe: Request was sent recently/);
  assert.match(told.description, /1 never sent/);
});

test('endorsements are read in batches, owner rows first, then the partner view for the rest', async () => {
  const calls = [];
  const client = {
    from(table) {
      return {
        select(columns) {
          const q = { table, columns, ids: null };
          const chain = {
            in(_c, ids) { q.ids = ids; return chain; },
            order() { return chain; },
            range() {
              calls.push(q);
              const data = table === 'check_endorsements'
                ? q.ids.filter((id) => id !== 'shared').map((id) => ({ id: `e-${id}`, check_id: id }))
                : q.ids.map((id) => ({ id: `p-${id}`, check_id: id }));
              return Promise.resolve({ data, error: null });
            },
          };
          return chain;
        },
      };
    },
  };
  const ids = Array.from({ length: 150 }, (_, i) => `c${i}`).concat('shared');
  const rows = await fetchEndorsementsForChecks(client, ids);
  assert.deepEqual(calls.map((c) => [c.table, c.ids.length]), [['check_endorsements', 100], ['check_endorsements', 51], ['aws_partner_check_endorsements', 1]]);
  assert.ok(calls.every((c) => c.columns === ENDORSEMENT_RESEND_COLUMNS));
  assert.equal(rows.length, 151);
  assert.equal(rows.at(-1).id, 'p-shared');
});

test('bulk deposit runs one check at a time, skips shared checks, and stops when verification is declined', async () => {
  const tried = [];
  const results = {
    a: { ok: true, submitted: true },
    b: { ok: false, error: 'endorsement', message: 'Endorsement required' },
    c: { ok: true, held: true },
    d: { ok: false, error: 'totp_required', message: 'Two-factor verification is required before money can move.' },
  };
  const summary = await depositChecksInSequence(
    [{ id: 'a', owned: true }, { id: 's', owned: false }, { id: 'b', owned: true }, { id: 'a', owned: true }, { id: 'c', owned: true }, { id: 'd', owned: true }, { id: 'e', owned: true }],
    async (id) => { tried.push(id); return results[id]; },
  );
  assert.deepEqual(tried, ['a', 'b', 'c', 'd']);
  assert.deepEqual(summary.submitted, ['a']);
  assert.deepEqual(summary.held, ['c']);
  assert.deepEqual(summary.failed.map((f) => f.checkId), ['b', 'd']);
  assert.deepEqual(summary.notTried, ['e']);
  assert.deepEqual(summary.skippedShared, ['s']);
  assert.equal(summary.requested, 6);
  const told = describeBulkDepositSummary(summary, (id) => `Check #${id}`);
  assert.equal(told.ok, false);
  assert.equal(told.title, '1 check queued for deposit');
  assert.match(told.description, /2 not deposited \(Check #b: Endorsement required\)/);
  assert.match(told.description, /1 check not tried: verification was not completed/);
  assert.match(told.description, /1 check shared by a partner skipped/);
});

test('a deposit that throws counts as not deposited and the rest still run', async () => {
  const summary = await depositChecksInSequence(
    [{ id: 'a', owned: true }, { id: 'b', owned: true }],
    async (id) => { if (id === 'a') throw new Error('network'); return { ok: true, submitted: true }; },
  );
  assert.deepEqual(summary.failed, [{ checkId: 'a', message: 'network' }]);
  assert.deepEqual(summary.submitted, ['b']);
  assert.equal(describeBulkDepositSummary(summary, (id) => id).title, '1 check queued for deposit');
});
