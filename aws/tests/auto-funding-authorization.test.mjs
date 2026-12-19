/**
 * Automatic funding authorization (owner, 2026-12-19: "Draft new wording", "Yes, include
 * re-accepting in the same PR"). The panel asks again when the accepted wording is older than
 * AUTHORIZATION_VERSION, or when the form's limits differ from the accepted ones; the plain Save
 * does not save new limits. Pure rule plus the panel's wiring; no network, no server change.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  AUTHORIZATION_VERSION,
  autoFundingAuthorizationState,
  autoFundingLimitsDiffer,
} from '../../src/lib/payments/autoFundingAuthorization.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const limits = (over = {}) => ({ targetCents: 0, maxSingleCents: 2_500_000, maxDailyCents: 5_000_000, ...over });
const input = (over = {}) => ({
  acceptedAt: '2026-12-01T00:00:00Z',
  acceptedVersion: AUTHORIZATION_VERSION,
  saved: limits(),
  form: limits(),
  ...over,
});

test('the version keeps the dated format and was bumped from the first wording', () => {
  assert.match(AUTHORIZATION_VERSION, /^\d{4}-\d{2}-ach-debit-v\d+$/);
  assert.notEqual(AUTHORIZATION_VERSION, '2026-01-ach-debit-v1');
  assert.ok(AUTHORIZATION_VERSION.length <= 64, 'the save route accepts at most 64 characters');
});

test('current acceptance and unchanged limits: nothing to accept', () => {
  assert.deepEqual(autoFundingAuthorizationState(input()), {
    accepted: true,
    termsChanged: false,
    limitsChanged: false,
    needsAcceptance: false,
  });
});

test('never accepted: the box shows, without the re-accept notes', () => {
  const state = autoFundingAuthorizationState(input({ acceptedAt: null, acceptedVersion: null, form: limits({ maxDailyCents: 1 }) }));
  assert.deepEqual(state, { accepted: false, termsChanged: false, limitsChanged: false, needsAcceptance: true });
});

test('old version on file: needs re-accept for the changed terms', () => {
  for (const acceptedVersion of ['2026-01-ach-debit-v1', null, undefined]) {
    const state = autoFundingAuthorizationState(input({ acceptedVersion }));
    assert.equal(state.termsChanged, true, String(acceptedVersion));
    assert.equal(state.limitsChanged, false);
    assert.equal(state.needsAcceptance, true);
  }
});

test('limits changed on a current acceptance: needs re-accept', () => {
  for (const form of [limits({ maxSingleCents: 3_000_000 }), limits({ maxDailyCents: 1 }), limits({ targetCents: 100 })]) {
    const state = autoFundingAuthorizationState(input({ form }));
    assert.equal(state.limitsChanged, true);
    assert.equal(state.termsChanged, false);
    assert.equal(state.needsAcceptance, true);
  }
  assert.equal(autoFundingLimitsDiffer(limits(), limits({ maxSingleCents: Number.NaN })), true);
  assert.equal(autoFundingLimitsDiffer(null, limits()), false);
});

test('old version and changed limits: both notes', () => {
  const state = autoFundingAuthorizationState(input({ acceptedVersion: '2026-01-ach-debit-v1', form: limits({ maxDailyCents: 1 }) }));
  assert.equal(state.termsChanged, true);
  assert.equal(state.limitsChanged, true);
});

test('the panel shows the new wording and saves new limits only through Accept and save', () => {
  const panel = readFileSync(path.join(ROOT, 'src/components/payments/AutoFundingPanel.tsx'), 'utf8');
  assert.match(panel, /Allow automatic bank pulls/);
  assert.doesNotMatch(panel, /Bank debit authorization required/);
  assert.match(panel, /You allow ChecksOps to take money from/);
  assert.match(panel, /When: 2 business days after a check is deposited/);
  assert.match(panel, /Only for payments you approved\. Nothing else\./);
  assert.match(panel, /The terms changed\. Please review and accept again\./);
  assert.match(panel, /You changed your limits\. Please accept again to save them\./);
  assert.match(panel, /\{auth\.needsAcceptance && \(/);
  assert.match(panel, /Accept and save/);
  const save = panel.slice(panel.indexOf('async function handleSave'), panel.indexOf('return (\n    <div className="space-y-5">'));
  assert.match(save, /if \(!auth\.limitsChanged\) \{/);
  assert.doesNotMatch(save, /authorization_version/);
  const accept = panel.slice(panel.indexOf('async function handleAuthorize'), panel.indexOf('async function handleSave'));
  assert.match(accept, /authorization_version: AUTHORIZATION_VERSION/);
  assert.match(accept, /maximum_single_pull_cents: toCents\(maxSingle\)/);
});
