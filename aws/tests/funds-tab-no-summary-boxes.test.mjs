// The owner asked for the Received / In Transit summary boxes at the top of the Funds tab to be
// removed (2026-11-29: "Remove these boxes from funds tab. I don't like them"). The ledger card
// below still shows Funds received, Released and Profit so far (what is still available).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const source = readFileSync(new URL('../../src/components/payments/FundsTab.tsx', import.meta.url), 'utf8');

test('the Funds tab has no Received / In Transit summary boxes', () => {
  assert.doesNotMatch(source, /Summary cards/);
  assert.doesNotMatch(source, />Received</);
  assert.doesNotMatch(source, />In Transit</);
  assert.doesNotMatch(source, /totalInTransit/);
});

test('the ledger card still shows what was received and what is left', () => {
  assert.match(source, /Funds received/);
  // "Available for disbursement" became "Profit so far" (the same figure) on 2026-11-29.
  assert.match(source, /Profit so far/);
});
