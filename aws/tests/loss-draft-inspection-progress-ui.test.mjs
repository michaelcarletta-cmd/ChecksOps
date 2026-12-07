// Monitored Claims screens (owner 2026-12-05): inspection date and % complete on the loss draft, and
// "Send back to agent" once the Mortgage Desk completed the request (SQL 185).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  LOSS_DRAFT_RETURN_NOTE_MAX,
  LOSS_DRAFT_RETURN_TO_AGENT_RPC,
  returnLossDraftToMortgageAgent,
} from '../../src/lib/mortgageDeskWrites.ts';

const read = (path) => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8');
const LOSS_DRAFT_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';

const fakeClient = (answer = { data: { ok: true, changed: true }, error: null }) => {
  const calls = [];
  return { calls, rpc: async (name, args) => { calls.push({ name, args }); return answer; } };
};

test('returnLossDraftToMortgageAgent calls the SQL 185 RPC with the trimmed note', async () => {
  const client = fakeClient();
  const result = await returnLossDraftToMortgageAgent(client, true, { lossDraftId: LOSS_DRAFT_ID, note: '  recheck  ' });
  assert.equal(LOSS_DRAFT_RETURN_TO_AGENT_RPC, 'loss_draft_return_to_mortgage_agent');
  assert.deepEqual(client.calls, [{ name: 'loss_draft_return_to_mortgage_agent', args: { p_loss_draft_id: LOSS_DRAFT_ID, p_note: 'recheck' } }]);
  assert.deepEqual(result, { data: { ok: true, changed: true }, error: null });
});

test('returnLossDraftToMortgageAgent passes the API refusal through and refuses off AWS or an overlong note', async () => {
  const refused = fakeClient({ data: null, error: { message: 'There is no completed Mortgage Desk request to send back.', code: 'no_completed_request' } });
  const result = await returnLossDraftToMortgageAgent(refused, true, { lossDraftId: LOSS_DRAFT_ID });
  assert.equal(result.error.code, 'no_completed_request');

  const off = fakeClient();
  assert.match((await returnLossDraftToMortgageAgent(off, false, { lossDraftId: LOSS_DRAFT_ID })).error.message, /AWS only/);
  assert.equal(off.calls.length, 0);

  const long = fakeClient();
  const r = await returnLossDraftToMortgageAgent(long, true, { lossDraftId: LOSS_DRAFT_ID, note: 'x'.repeat(LOSS_DRAFT_RETURN_NOTE_MAX + 1) });
  assert.equal(r.error.code, 'invalid_field');
  assert.equal(long.calls.length, 0);
});

test('the loss draft actions tab shows Inspection & progress; % complete is for tenant members only', () => {
  const tab = read('src/components/loss-draft/detail/LossDraftActionsTab.tsx');
  assert.match(tab, /<InspectionProgressCard[\s\S]*?canSetProgress=\{canMoveChecks\}/);
  const card = read('src/components/loss-draft/detail/InspectionProgressCard.tsx');
  assert.match(card, /\.from\("loss_draft_tracking"\)\s*\.update\(values\)\s*\.eq\("id", lossDraftId\)/);
  assert.match(card, /inspection_date/);
  assert.match(card, /work_complete_pct/);
  assert.match(card, /disabled=\{disabled \|\| !canSetProgress/);
  // The stamps are the API's; the screen never sends them.
  assert.doesNotMatch(card, /work_complete_updated_(?:by|at)\s*:/);
});

test('the Mortgage Desk button offers "Send back to agent" only for a completed request on a loss draft', () => {
  const button = read('src/components/loss-draft/SendToMortgageDeskButton.tsx');
  assert.match(button, /const canReturnToAgent = isCompleted && !!lossDraftId && isAwsStaging\(\);/);
  assert.match(button, /returnLossDraftToMortgageAgent\(/);
  assert.match(button, /Send back to agent/);
  const panel = read('src/components/loss-draft/LossDraftDetailPanel.tsx');
  assert.match(panel, /<SendToMortgageDeskButton[\s\S]*?lossDraftId=\{draft\.id\}/);
});
