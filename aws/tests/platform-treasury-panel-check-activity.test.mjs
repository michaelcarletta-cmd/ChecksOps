/**
 * Platform owner "Wallet & P&L" screen: all-time check activity per organization (owner
 * 2026-11-29: "Can you see how many checks freedom adjustment had run thru ChecksOps how much
 * money"; "All time totals", "Do not count returned", "completed payments only"). The figures come
 * from pnl.tenants[] and pnl.check_activity (providers/parity/platform-finance.mjs). Source-text
 * test: the panel is read as text, not rendered.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const REPO = path.join(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = (rel) => fs.readFileSync(path.join(REPO, rel), 'utf8');
const panel = read('src/components/admin/PlatformTreasuryPanel.tsx');
const backend = read('aws/functions/api/providers/parity/platform-finance.mjs');

const FIELDS = [
  'checks_received_count',
  'checks_received_cents',
  'checks_deposited_count',
  'checks_deposited_cents',
  'checks_deposited_undated_count',
  'checks_released_cents',
];

test('the card has its own table: organization, received, deposited, released', () => {
  const start = panel.indexOf('Check activity by organization');
  assert.ok(start > 0);
  const card = panel.slice(start);
  for (const header of ['Checks received', 'Checks deposited', 'Released from checks']) {
    assert.ok(card.includes(`<TableHead className="text-right">${header}</TableHead>`), header);
  }
  assert.match(card, /<CheckActivityCells row=\{t\} \/>/);
  // A totals row from the response's own all-time totals.
  assert.match(card, /pnl\?\.check_activity\?\.totals && \(/);
  assert.match(card, /<CheckActivityCells row=\{pnl\.check_activity\.totals\} \/>/);
  // It says the figures are all time, so they are not read as the 12 months above.
  assert.match(card, /All time, not the last 12 months\./);
  assert.match(card, /A check the bank returned is not counted as deposited\./);
  assert.match(card, /a payment still on its way is not included yet\./);
  // It comes after the 12-month organization table.
  assert.ok(start > panel.indexOf('Profit by organization'));
});

test('every field the screen reads is one the server returns', () => {
  for (const field of FIELDS) {
    assert.ok(panel.includes(field), `panel reads ${field}`);
    assert.ok(backend.includes(field), `server returns ${field}`);
  }
  assert.match(backend, /check_activity/);
  assert.match(panel, /check_activity\?: \{ scope\?: string; totals\?: CheckActivity; notes\?: string\[\] \}/);
});

test('a figure the server could not read is a dash, never a zero', () => {
  assert.match(panel, /const maybeMoney = \(cents: unknown\) => \(isAmount\(cents\) \? money\(cents\) : "—"\);/);
  assert.match(panel, /const maybeChecks = \(n: unknown\) => \(isAmount\(n\) \? plural\(n, "check", "checks"\) : "—"\);/);
  // An organization whose figures are null still gets a row (so the dash is seen).
  assert.match(panel, /\(value\) => value === null \|\| \(isAmount\(value\) && value > 0\)/);
  // The three new reads are named in plain words in the unavailable-sources warning.
  for (const source of ['check_activity', 'check_releases_sent', 'check_releases_recorded']) {
    assert.match(panel, new RegExp(`\\b${source}: "[a-z ]+",`), source);
    assert.ok(backend.includes(`'${source}'`), `server source ${source}`);
  }
});

test('deposited checks without a deposit date are flagged, and older servers degrade cleanly', () => {
  assert.match(panel, /\{undated\} without a deposit date/);
  assert.match(panel, /undated > 0 && \(/);
  assert.match(panel, /Check activity is not available from the server yet\./);
});
