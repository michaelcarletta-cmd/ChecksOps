/**
 * Disburse to Stakeholders: Same Day is hidden for now (owner 2026-12-15: "hide the same day for now ...
 * leave all disbursements as $.75"; "not have a same day or next day just one $0.75 Disbursement button").
 * The screen offers one Disbursement ($0.75) and External / Manual ($0) only.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const SRC = fs.readFileSync(
  path.join(path.dirname(fileURLToPath(import.meta.url)), '../../src/components/disbursement/DisbursementConsole.tsx'),
  'utf8',
);

test('one $0.75 Disbursement and External / Manual; no Same Day or Next Day choice', () => {
  const group = SRC.slice(SRC.indexOf('aria-label="How to pay"'), SRC.indexOf('] as const).map(({ value, label, fee, Icon, iconClass })'));
  const offered = [...group.matchAll(/\{ value: "(\w+)", label: "([^"]+)", fee: ([0-9.]+),/g)].map((m) => [m[1], m[2], Number(m[3])]);
  assert.deepEqual(offered, [
    ['next_day', 'Disbursement', 0.75],
    ['external', 'External / Manual', 0],
  ]);
  // It is what a new disbursement starts on, and it is sent to the server at the next-day ("standard") speed.
  assert.match(SRC, /useState<"next_day" \| "same_day" \| "external">\("next_day"\)/);
  assert.match(SRC, /deliverySpeed === "same_day" \? "same_day" : "standard"/);
  // Nothing on the screen tells the user to choose Same Day.
  assert.equal(/Choose Next Day|label: "Next Day"|Delivery Speed/.test(SRC), false);
  // The send button names it too: "Send $X to N recipients — Disbursement ($0.75/ea)".
  assert.match(SRC, /next_day: "Disbursement", same_day: "Same Day", external: "External \/ Manual"/);
  assert.match(SRC, /next_day: 0\.75,/);
});
