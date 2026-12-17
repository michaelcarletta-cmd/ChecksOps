/**
 * Disburse to Stakeholders: wallet-aware speeds (owner 2026-12-17, replacing the single $0.75 Disbursement of
 * 2026-12-15): "If the system sees that the wallet has enough money can it show same day and next day disbursements
 * but if it sees there is not enough money in wallet it shows standard disbursement?"; fees "$1.00 / $0.75 / $0.50".
 *
 * - src/lib/payments/sendSpeeds.ts: which speeds the balance allows, their fees and labels, the switch when the
 *   selected speed is no longer offered.
 * - DisbursementConsole and PartnerSendPanel offer only those speeds and send the one allowed; RunPayrollDialog sends
 *   Next Day as "next_day".
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  DEFAULT_FUNDED_SEND_SPEED,
  FUNDED_SEND_SPEEDS,
  SEND_SPEED_FEES,
  SEND_SPEED_LABELS,
  SHORT_SEND_SPEEDS,
  STANDARD_SPEED_NOTE,
  allowedSendSpeeds,
  isSendSpeed,
  sendSpeedFor,
  walletCoversSend,
} from '../../src/lib/payments/sendSpeeds.ts';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const CONSOLE = read('src/components/disbursement/DisbursementConsole.tsx');
const PARTNER = read('src/components/payments/PartnerSendPanel.tsx');

test('the fees and names: Same Day $1.00, Next Day $0.75, Standard $0.50 per recipient', () => {
  assert.deepEqual({ ...SEND_SPEED_FEES }, { same_day: 1, next_day: 0.75, standard: 0.5 });
  assert.deepEqual({ ...SEND_SPEED_LABELS }, { same_day: 'Same Day', next_day: 'Next Day', standard: 'Standard' });
  assert.deepEqual([...FUNDED_SEND_SPEEDS], ['same_day', 'next_day']);
  assert.deepEqual([...SHORT_SEND_SPEEDS], ['standard']);
  assert.equal(DEFAULT_FUNDED_SEND_SPEED, 'next_day');
  assert.match(STANDARD_SPEED_NOTE, /1–3 business days because the money is pulled from your bank first/);
  for (const s of ['standard', 'next_day', 'same_day']) assert.equal(isSendSpeed(s), true);
  for (const s of ['external', 'instant', '', null, undefined]) assert.equal(isSendSpeed(s), false);
});

test('the balance decides: covers the whole total -> Same Day and Next Day; short or unknown -> Standard only', () => {
  assert.equal(walletCoversSend(100, 100), true);
  assert.equal(walletCoversSend(100, 99.99), true);
  assert.equal(walletCoversSend(100, 100.01), false);
  assert.equal(walletCoversSend(0.1 + 0.2, 0.3), true, 'compared in whole cents');
  assert.equal(walletCoversSend(100, 0), true);
  assert.equal(walletCoversSend(0, 0), false, 'an empty balance never covers a send, even before an amount is typed');
  assert.equal(walletCoversSend(0, 5), false);
  assert.equal(walletCoversSend(-1, 0), false);
  assert.deepEqual([...allowedSendSpeeds(0, 0)], ['standard']);
  assert.equal(walletCoversSend(null, 1), false);
  assert.equal(walletCoversSend(undefined, 0), false);
  assert.equal(walletCoversSend(Number.NaN, 1), false);
  assert.deepEqual([...allowedSendSpeeds(500, 250)], ['same_day', 'next_day']);
  assert.deepEqual([...allowedSendSpeeds(200, 250)], ['standard']);
  assert.deepEqual([...allowedSendSpeeds(null, 250)], ['standard']);
  // A selected speed that is no longer offered switches to the one that is.
  assert.equal(sendSpeedFor('same_day', FUNDED_SEND_SPEEDS), 'same_day');
  assert.equal(sendSpeedFor('standard', FUNDED_SEND_SPEEDS), 'next_day');
  assert.equal(sendSpeedFor('same_day', SHORT_SEND_SPEEDS), 'standard');
  assert.equal(sendSpeedFor('next_day', SHORT_SEND_SPEEDS), 'standard');
  assert.equal(allowedSendSpeeds(500, 250), allowedSendSpeeds(900, 1), 'the same list object, so an effect on it does not loop');
});

test('the Disburse screen: the buttons are the allowed speeds plus External / Manual, Next Day first selected, Standard explained, the allowed speed sent', () => {
  assert.match(CONSOLE, /useState<SendSpeed \| "external">\("next_day"\)/);
  assert.match(CONSOLE, /const allowedSpeeds = allowedSendSpeeds\(walletAvailable, totalAllocatedDollars\);/);
  assert.match(CONSOLE, /const next = sendSpeedFor\(deliverySpeed, allowedSpeeds\);\n\s+if \(next !== deliverySpeed\) setDeliverySpeed\(next\);/);
  const group = CONSOLE.slice(CONSOLE.indexOf('aria-label="How to pay"'), CONSOLE.indexOf('const checked = deliverySpeed === value;'));
  assert.match(group, /\.\.\.allowedSpeeds\.map\(\(speed\) => \(\{/);
  assert.match(group, /label: SEND_SPEED_LABELS\[speed\],\n\s+fee: SEND_SPEED_FEES\[speed\],/);
  assert.match(group, /\{ value: "external" as const, label: "External \/ Manual", fee: 0,/);
  // One column on a phone; three (or two) side by side from the small breakpoint.
  assert.match(CONSOLE, /grid grid-cols-1 gap-2 \$\{allowedSpeeds\.length > 1 \? "sm:grid-cols-3" : "sm:grid-cols-2"\}/);
  // The comment carries the owner's words and the date.
  assert.match(CONSOLE, /Owner 2026-12-17 \(replaces the single \$0\.75 Disbursement of 2026-12-15\): "If the system sees that the\n\s+wallet has enough money/);
  // Short: the existing short-by message stays, and Standard is explained.
  assert.match(CONSOLE, /Your balance is short by \$/);
  assert.match(CONSOLE, /\{STANDARD_SPEED_NOTE\} Same Day and Next Day are offered when your balance covers the whole payment\./);
  // What is sent is a speed the balance allows; no more "standard" for Next Day.
  assert.match(CONSOLE, /const sendSpeed: SendSpeed = sendSpeedFor\(deliverySpeed === "external" \? "standard" : deliverySpeed, allowedSpeeds\);/);
  assert.doesNotMatch(CONSOLE, /deliverySpeed === "same_day" \? "same_day" : "standard"/);
  assert.doesNotMatch(CONSOLE, /label: "Disbursement"/);
  // The send button names the speed and its fee: "Send $X to N recipients — Next Day ($0.75/ea)".
  assert.match(CONSOLE, /const SPEED_FEES: Record<string, number> = \{ \.\.\.SEND_SPEED_FEES, external: 0\.00 \};/);
  assert.match(CONSOLE, /const SPEED_LABELS: Record<string, string> = \{ \.\.\.SEND_SPEED_LABELS, external: "External \/ Manual" \};/);
});

test('the partner send panel and payroll: the same speeds; payroll Next Day is sent as next_day', () => {
  assert.match(PARTNER, /useState<SendSpeed>\("next_day"\)/);
  assert.match(PARTNER, /const allowedSpeeds = allowedSendSpeeds\(walletAvailable, Math\.max\(0, amountCents\) \/ 100\);/);
  assert.match(PARTNER, /\{allowedSpeeds\.map\(\(s\) => \(\n\s+<SelectItem key=\{s\} value=\{s\}>\{SEND_SPEED_LABELS\[s\]\}/);
  assert.doesNotMatch(PARTNER, /<SelectItem value="standard">Next Day<\/SelectItem>/);
  const payroll = read('src/components/payroll/RunPayrollDialog.tsx');
  assert.match(payroll, /\{ next_day: "next_day", same_day: "same_day" \}/);
  const sends = read('src/lib/payments/sends.ts');
  assert.match(sends, /speed: SendSpeed;/);
  assert.match(sends, /speed: "next_day" \| "same_day";/);
});
