/**
 * Wallet top-up robots, the website side (owner 2026-12-17, "Build Part 2"): the reply parsing,
 * the plain messages, and the step-up action the server requires. Pure helpers only.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  WALLET_TOPUP_FUNCTION,
  WALLET_TOPUP_TOTP_ACTION,
  WalletTopupError,
  walletTopupFromReply,
  walletTopupStoppedMessage,
  walletTopupUnavailable,
} from '../../src/lib/payments/walletTopup.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const T1 = '11111111-1111-4111-8111-111111111111';

test('the route name and step-up action match the API', () => {
  assert.equal(WALLET_TOPUP_FUNCTION, 'tenant-wallet-topup');
  assert.equal(WALLET_TOPUP_TOTP_ACTION, 'wallet.topup_authorize');
  const hook = readFileSync(path.join(ROOT, 'src/hooks/useWalletTopup.ts'), 'utf8');
  assert.match(hook, /actionKey: WALLET_TOPUP_TOTP_ACTION/);
  assert.match(hook, /\{ force: true \}/);
});

test('anything but a real true is off, and pulls are read defensively', () => {
  const t = walletTopupFromReply({
    topup: {
      daily: { enabled: 'true', enabled_by_name: 'Pat' },
      early: { enabled: true, enabled_by_you: true, enabled_at: '2026-12-17T00:00:00Z' },
      pulls: [{ id: 'p1', kind: 'early', amount_cents: '1500', status: 'submitted' }, null, { kind: 'daily' }],
    },
  }, T1);
  assert.equal(t.daily.enabled, false);
  assert.equal(t.daily.enabled_by_name, null);
  assert.equal(t.early.enabled, true);
  assert.equal(t.early.enabled_by_you, true);
  assert.deepEqual(t.pulls.map((p) => [p.id, p.kind, p.amount_cents, p.status]), [['p1', 'early', 1500, 'submitted']]);
  assert.deepEqual(walletTopupFromReply(null, T1).pulls, []);
});

test('the stopped message names what the bank did', () => {
  assert.equal(walletTopupStoppedMessage(null), null);
  assert.match(walletTopupStoppedMessage({ stopped_reason: 'pull_returned', stopped_at: null }), /sent back a pull/);
  assert.match(walletTopupStoppedMessage({ stopped_reason: 'pull_failed', stopped_at: '2026-12-17T12:00:00Z' }), /refused a pull on Dec 17, 2026/);
});

test('the robots are hidden, not broken, where the server does not have them yet', () => {
  assert.equal(walletTopupUnavailable(new WalletTopupError('x', 'wallet_topup_not_ready', 503)), true);
  assert.equal(walletTopupUnavailable(new WalletTopupError('x', null, 404)), true);
  assert.equal(walletTopupUnavailable(new WalletTopupError('x', 'not_authorized', 403)), false);
  assert.equal(walletTopupUnavailable(new Error('x')), false);
});
