/**
 * Automatic Funding → Moov sweep (owner, 2026-12-17, Part 1 "send the extra"): saving Automatic
 * Funding in ChecksOps also sets the company's Moov sweep. On with "Maintain a wallet reserve"
 * keeps the wallet at the target (Moov pulls below it and sends the extra above it); anything
 * else turns the sweep off. A snapshot that could not read Moov never leads to a write.
 * Pure rule only; no network.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  AUTO_FUNDING_RAIL_PREFERENCE,
  autoFundingSweepBlockedMessage,
  planAutoFundingSweep,
  wantsMoovSweep,
} from '../../src/lib/payments/autoFundingSweep.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const RAILS = ['rtp-credit', 'ach-credit-same-day', 'ach-credit-standard'];
const sweep = (over = {}) => ({
  status: 'enabled',
  provider_sweep_config_id: 'sc_1',
  push_rail: 'ach-credit-same-day',
  minimum_balance_cents: 2_500_000,
  ...over,
});
const base = (over = {}) => ({
  autoFundingEnabled: true,
  strategy: 'target_balance',
  targetCents: 2_500_000,
  sweep: null,
  availablePushRails: RAILS,
  ...over,
});

test('only "on" with "Maintain a wallet reserve" asks for a Moov sweep', () => {
  assert.equal(wantsMoovSweep({ autoFundingEnabled: true, strategy: 'target_balance' }), true);
  assert.equal(wantsMoovSweep({ autoFundingEnabled: false, strategy: 'target_balance' }), false);
  assert.equal(wantsMoovSweep({ autoFundingEnabled: true, strategy: 'payment_shortage' }), false);
  assert.equal(wantsMoovSweep({ autoFundingEnabled: true, strategy: 'manual' }), false);
});

test('no sweep yet: create one at the target, on the slowest speed the bank supports', () => {
  assert.deepEqual(planAutoFundingSweep(base()), { kind: 'create', pushRail: 'ach-credit-standard', minimumBalanceCents: 2_500_000 });
  assert.deepEqual(planAutoFundingSweep(base({ availablePushRails: ['rtp-credit'] })), { kind: 'create', pushRail: 'rtp-credit', minimumBalanceCents: 2_500_000 });
  assert.equal(AUTO_FUNDING_RAIL_PREFERENCE[0], 'ach-credit-standard');
});

test('a sweep made in Moov: a new target updates it and keeps its speed', () => {
  assert.deepEqual(planAutoFundingSweep(base({ targetCents: 3_000_000, sweep: sweep() })), { kind: 'update', pushRail: 'ach-credit-same-day', minimumBalanceCents: 3_000_000 });
});

test('a sweep that is off is turned back on with the target', () => {
  assert.deepEqual(planAutoFundingSweep(base({ sweep: sweep({ status: 'disabled' }) })), { kind: 'update', pushRail: 'ach-credit-same-day', minimumBalanceCents: 2_500_000 });
});

test('a sweep that already matches is left alone', () => {
  assert.deepEqual(planAutoFundingSweep(base({ sweep: sweep() })), { kind: 'none', reason: 'already_matches' });
});

test('turning Automatic Funding off, or another strategy, turns the sweep off; nothing to do when it is already off', () => {
  assert.deepEqual(planAutoFundingSweep(base({ autoFundingEnabled: false, sweep: sweep() })), { kind: 'disable', sweepConfigId: 'sc_1' });
  assert.deepEqual(planAutoFundingSweep(base({ strategy: 'payment_shortage', sweep: sweep() })), { kind: 'disable', sweepConfigId: 'sc_1' });
  assert.deepEqual(planAutoFundingSweep(base({ autoFundingEnabled: false, sweep: sweep({ status: 'disabled' }) })), { kind: 'none', reason: 'already_off' });
  assert.deepEqual(planAutoFundingSweep(base({ autoFundingEnabled: false })), { kind: 'none', reason: 'already_off' });
});

test('Moov could not be read: nothing is written, whatever the settings', () => {
  for (const over of [{}, { sweep: sweep() }, { autoFundingEnabled: false, sweep: sweep() }]) {
    assert.deepEqual(planAutoFundingSweep(base({ ...over, providerUnavailable: true })), { kind: 'blocked', reason: 'provider_unavailable' });
  }
});

test('a bank with no payout speed, or a bad target, is refused with a message saying ChecksOps saved and Moov did not', () => {
  assert.deepEqual(planAutoFundingSweep(base({ availablePushRails: [] })), { kind: 'blocked', reason: 'no_push_rail' });
  assert.deepEqual(planAutoFundingSweep(base({ targetCents: -1 })), { kind: 'blocked', reason: 'bad_target' });
  assert.deepEqual(planAutoFundingSweep(base({ targetCents: Number.NaN })), { kind: 'blocked', reason: 'bad_target' });
  for (const reason of ['no_push_rail', 'bad_target', 'provider_unavailable']) {
    assert.match(autoFundingSweepBlockedMessage(reason), /^Saved in ChecksOps, but Moov/);
  }
});

test('the panel runs the plan after the ChecksOps save, through the existing sweep actions, and shows the sweep read from Moov', () => {
  const panel = readFileSync(path.join(ROOT, 'src/components/payments/AutoFundingPanel.tsx'), 'utf8');
  assert.match(panel, /planAutoFundingSweep\(/);
  assert.match(panel, /import \{ createSweep, disableSweep, updateSweep \} from "@\/lib\/payments\/sweeps"/);
  assert.ok(panel.indexOf('await saveSettings.mutateAsync(patch as any)') < panel.indexOf('const moov = await syncMoovSweep('));
  assert.match(panel, /sweep\.refresh\.mutateAsync\(\)/);
  assert.match(panel, /<MoovSweepLine sweep=\{sweep\} keepExtra=\{keepExtra\} \/>/);
  // Part 2: the limits apply to ChecksOps' own pulls; the Moov sweep has none.
  assert.match(panel, /The transfer limits apply to ChecksOps pulls \(the daily top-up and pull early\)\. The Moov\s+sweep does not use them\./);
});

test('Part 2: keeping the extra in the wallet turns the Moov sweep off (ChecksOps tops up instead)', () => {
  assert.equal(wantsMoovSweep({ autoFundingEnabled: true, strategy: 'target_balance', keepExtraInWallet: true }), false);
  assert.equal(wantsMoovSweep({ autoFundingEnabled: true, strategy: 'target_balance', keepExtraInWallet: false }), true);
  assert.deepEqual(
    planAutoFundingSweep(base({ sweep: sweep(), keepExtraInWallet: true })),
    { kind: 'disable', sweepConfigId: 'sc_1' },
  );
  assert.deepEqual(planAutoFundingSweep(base({ keepExtraInWallet: true })), { kind: 'none', reason: 'already_off' });
  // An unreadable snapshot still never leads to a write.
  assert.equal(planAutoFundingSweep(base({ keepExtraInWallet: true, providerUnavailable: true })).kind, 'blocked');
});

test('Part 2: the panel turns the daily robot on before the sweep off, and off before the sweep on', () => {
  const panel = readFileSync(path.join(ROOT, 'src/components/payments/AutoFundingPanel.tsx'), 'utf8');
  const fn = panel.slice(panel.indexOf('async function setSendExtra'), panel.indexOf('async function setPullEarly'));
  assert.ok(fn.indexOf('robots.setRobot.mutateAsync') < fn.indexOf('syncMoovSweep('), 'the robot changes first');
  assert.match(fn, /enabled: !sendExtra/);
  assert.match(fn, /keep_extra_in_wallet: !sendExtra/);
  assert.match(panel, /keep_extra_in_wallet: keepExtra,/);
});
