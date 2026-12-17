// Automatic payout for one check: the website's helpers for the check-auto-payout route (SQL 196).
// The screen is a later change; this file covers what it will build on: the route and step-up names
// the API uses, the reply as the screen's state, and short, plain messages for every refusal.
// (It imports a .ts file, so it runs only with --experimental-strip-types and is in no Node 20 test list.)
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  CHECK_AUTO_PAYOUT_DESCRIPTION,
  CHECK_AUTO_PAYOUT_FUNCTION,
  CHECK_AUTO_PAYOUT_TITLE,
  CHECK_AUTO_PAYOUT_TOTP_ACTION,
  CheckAutoPayoutError,
  checkAutoPayoutCanChange,
  checkAutoPayoutDollars,
  checkAutoPayoutErrorMessage,
  checkAutoPayoutFromReply,
  checkAutoPayoutNeedsCode,
  checkAutoPayoutStatusLine,
  checkAutoPayoutTurnedOnLine,
  checkAutoPayoutUnavailable,
} from '../../src/lib/checkAutoPayout.ts';
import {
  CHECK_AUTO_PAYOUT_FUNCTION as API_FUNCTION,
  CHECK_AUTO_PAYOUT_TOTP_ACTION as API_ACTION,
  mapCheckAutoPayoutSqlError,
  runCheckAutoPayout,
} from '../functions/api/check-auto-payout.mjs';

const read = (p) => readFileSync(new URL(`../../${p}`, import.meta.url), 'utf8');
const lib = read('src/lib/checkAutoPayout.ts');
const dialog = read('src/components/auth/StepUpDialog.tsx');
const CHECK = '99999999-9999-4999-8999-999999999999';
const TENANT = '33333333-3333-4333-8333-333333333333';
const LINK = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ACCOUNT = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const SHARES = { check_amount_cents: 100000, total_cents: 35000, stakeholders: [{ check_stakeholder_id: LINK, stakeholder_account_id: ACCOUNT, partner_tenant_id: null, cents: 35000 }] };
const OFF = {
  check_id: CHECK, tenant_id: null, enabled: false, status: 'off', snapshot: null, current: null, matches_snapshot: null,
  over_allocated: false, check_payable: false, prior_payout: false, enabled_at: null, enabled_by_name: null, enabled_by_you: false,
  claimed_at: null, finished_at: null, last_error: null,
};

test('the website and the API name the same route and the same step-up action', () => {
  assert.equal(CHECK_AUTO_PAYOUT_FUNCTION, API_FUNCTION);
  assert.equal(CHECK_AUTO_PAYOUT_TOTP_ACTION, API_ACTION);
  assert.equal(CHECK_AUTO_PAYOUT_FUNCTION, 'check-auto-payout');
  assert.equal(CHECK_AUTO_PAYOUT_TOTP_ACTION, 'payout.auto_arm');
});

test('pure helpers: no React, no network, no table access', () => {
  assert.doesNotMatch(lib, /^import /m);
  assert.doesNotMatch(lib, /supabase|fetch\(|\.from\(|\.rpc\(|useQuery|useState/);
});

test('copy: short and plain', () => {
  assert.equal(CHECK_AUTO_PAYOUT_TITLE, 'Automatic payout');
  assert.equal(
    CHECK_AUTO_PAYOUT_DESCRIPTION,
    'When this is on, each stakeholder is paid their share as soon as the deposit clears, or 4 business days after Check Alt accepts it. You can turn it off any time before then.',
  );
  const messages = [...lib.slice(lib.indexOf('const MESSAGES'), lib.indexOf('};', lib.indexOf('const MESSAGES'))).matchAll(/: "([^"]+)"/g)].map((m) => m[1]);
  assert.ok(messages.length >= 15);
  const statusLines = ['armed', 'claimed', 'paid', 'partial', 'failed', 'over_allocated', 'stale']
    .map((status) => checkAutoPayoutStatusLine({ ...OFF, enabled: true, status, snapshot: SHARES }));
  // Words a company member uses: no jargon.
  assert.doesNotMatch([CHECK_AUTO_PAYOUT_TITLE, CHECK_AUTO_PAYOUT_DESCRIPTION, ...messages, ...statusLines].join(' '), /opt-?in|step-?up|TOTP|tenant|SQL|2FA|snapshot|armed|claimed|stale|allocat/i);
});

test('the reply as the screen\'s state: only a real true is on; an unknown status reads as off; cents are whole numbers', () => {
  assert.deepEqual(checkAutoPayoutFromReply(null, CHECK), OFF);
  assert.deepEqual(checkAutoPayoutFromReply({ ok: true }, CHECK), OFF);
  for (const enabled of ['true', 1, null, undefined]) {
    assert.equal(checkAutoPayoutFromReply({ payout: { enabled } }, CHECK).enabled, false, String(enabled));
  }
  for (const status of ['ARMED', 'sent', 7, null]) {
    assert.equal(checkAutoPayoutFromReply({ payout: { enabled: true, status } }, CHECK).status, 'off', String(status));
  }
  const on = checkAutoPayoutFromReply({
    payout: {
      check_id: 'another', tenant_id: TENANT, enabled: true, status: 'armed', snapshot: SHARES, current: SHARES, matches_snapshot: true,
      over_allocated: false, check_payable: true, prior_payout: false, enabled_at: '2026-12-15T15:00:00.000Z',
      enabled_by_name: ' Ada Lovelace ', enabled_by_you: false, claimed_at: null, finished_at: null, last_error: null,
    },
  }, CHECK);
  assert.deepEqual(on, {
    ...OFF, tenant_id: TENANT, enabled: true, status: 'armed', snapshot: SHARES, current: SHARES, matches_snapshot: true, check_payable: true,
    enabled_at: '2026-12-15T15:00:00.000Z', enabled_by_name: 'Ada Lovelace',
  });
  // The check is the one the screen asked about, whatever the reply says.
  assert.equal(on.check_id, CHECK);
  const odd = checkAutoPayoutFromReply({ payout: { snapshot: { check_amount_cents: '100000', total_cents: 12.5, stakeholders: [null, { cents: -1 }, { cents: 500, check_stakeholder_id: LINK }] } } }, CHECK);
  assert.deepEqual(odd.snapshot, {
    check_amount_cents: null, total_cents: 0,
    stakeholders: [
      { check_stakeholder_id: null, stakeholder_account_id: null, partner_tenant_id: null, cents: 0 },
      { check_stakeholder_id: null, stakeholder_account_id: null, partner_tenant_id: null, cents: 0 },
      { check_stakeholder_id: LINK, stakeholder_account_id: null, partner_tenant_id: null, cents: 500 },
    ],
  });
});

test('the API\'s own answer parses to the same state the API stated', async () => {
  const raw = {
    check_id: CHECK, tenant_id: TENANT, enabled: true, status: 'armed', snapshot: SHARES, current: SHARES, matches_snapshot: true,
    over_allocated: false, check_payable: false, prior_payout: false, enabled_by: '44444444-4444-4444-8444-444444444444',
    enabled_at: '2026-12-15T15:00:00.000Z', stepup_log_id: '88888888-8888-4888-8888-888888888888', claimed_at: null, finished_at: null, last_error: null,
  };
  const client = {
    query: async (sql) => (String(sql).includes('aws_check_auto_payout(') ? { rows: [{ payout: raw }] }
      : String(sql).includes('FROM public.profiles') ? { rows: [{ name: 'Ada Lovelace' }] } : { rows: [] }),
  };
  const reply = await runCheckAutoPayout({ client, mapping: { application_user_id: raw.enabled_by }, claims: {}, body: { checkId: CHECK }, spoof: [] });
  assert.equal(reply.ok, true);
  assert.deepEqual(checkAutoPayoutFromReply(reply, CHECK), reply.payout);
  assert.equal(reply.payout.enabled_by_you, true);
});

test('every error code the API can answer has a plain message; an unknown one falls back', () => {
  const api = read('aws/functions/api/check-auto-payout.mjs');
  const codes = new Set([
    ...[...api.matchAll(/^  \['auto_payout_[a-z_]+', \d{3}, '([a-z_]+)',/gm)].map((m) => m[1]),
    'check_auto_payout_not_ready', 'check_auto_payout_not_applied', 'missing_check',
  ]);
  assert.equal(codes.size, 15);
  for (const code of codes) {
    const message = checkAutoPayoutErrorMessage(code, 'FALLBACK');
    assert.notEqual(message, 'FALLBACK', code);
    assert.ok(message.endsWith('.'), code);
  }
  // The API maps each SQL 196 refusal to one of those codes.
  for (const raised of ['auto_payout_over_allocated', 'auto_payout_prior_payout', 'auto_payout_in_progress', 'auto_payout_no_stakeholders']) {
    const mapped = mapCheckAutoPayoutSqlError(Object.assign(new Error(raised), { code: '55000' }));
    assert.ok(codes.has(mapped.error), raised);
  }
  assert.equal(checkAutoPayoutErrorMessage('totp_required', 'x'), 'Enter your two-factor code to turn this on.');
  assert.equal(checkAutoPayoutErrorMessage('over_allocated', 'x'), 'The shares add up to more than the check. Lower them, then turn this on.');
  assert.equal(checkAutoPayoutErrorMessage('something_else', 'That did not save. Try again.'), 'That did not save. Try again.');
  assert.equal(checkAutoPayoutErrorMessage(null, 'fallback'), 'fallback');
});

test('needs a code, and unavailable, are read from the refusal', () => {
  assert.equal(checkAutoPayoutNeedsCode(new CheckAutoPayoutError('x', 'totp_required', 401)), true);
  assert.equal(checkAutoPayoutNeedsCode(new CheckAutoPayoutError('x', 'not_authorized', 403)), false);
  assert.equal(checkAutoPayoutNeedsCode(new Error('totp_required')), false);
  assert.equal(checkAutoPayoutUnavailable(new CheckAutoPayoutError('x', 'check_auto_payout_not_ready', 503)), true);
  assert.equal(checkAutoPayoutUnavailable(new CheckAutoPayoutError('x', 'class_a_pending', 501)), true);
  assert.equal(checkAutoPayoutUnavailable(new CheckAutoPayoutError('x', null, 404)), true);
  assert.equal(checkAutoPayoutUnavailable(new CheckAutoPayoutError('x', 'not_authorized', 403)), false);
  assert.equal(checkAutoPayoutUnavailable(new CheckAutoPayoutError('x', 'data_query_failed', 503)), false);
  assert.equal(checkAutoPayoutUnavailable(new Error('network')), false);
  assert.equal(checkAutoPayoutUnavailable(null), false);
  const error = new CheckAutoPayoutError('No.', 'over_allocated', 422);
  assert.deepEqual([error.name, error.message, error.code, error.status], ['CheckAutoPayoutError', 'No.', 'over_allocated', 422]);
});

test('where it stands, who and when, and whether it can still be changed', () => {
  const on = { ...OFF, enabled: true, status: 'armed', snapshot: SHARES, current: SHARES, matches_snapshot: true, enabled_at: '2026-12-15T15:00:00.000Z', enabled_by_name: 'Ada Lovelace' };
  assert.equal(checkAutoPayoutDollars(35000), '$350.00');
  assert.equal(checkAutoPayoutDollars(123456), '$1,234.56');
  assert.equal(checkAutoPayoutStatusLine(on), 'On. $350.00 will be paid when the deposit clears or 4 business days after Check Alt accepts it.');
  assert.equal(checkAutoPayoutStatusLine({ ...on, snapshot: null }), 'On. Stakeholders will be paid when the deposit clears or 4 business days after Check Alt accepts it.');
  assert.match(checkAutoPayoutStatusLine({ ...on, matches_snapshot: false }), /^The shares or the check amount changed after this was turned on\./);
  assert.equal(checkAutoPayoutStatusLine({ ...on, status: 'paid' }), 'Every stakeholder was paid.');
  assert.match(checkAutoPayoutStatusLine({ ...on, status: 'stale', last_error: 'prior_payout' }), /a payment was already sent/);
  assert.match(checkAutoPayoutStatusLine({ ...on, status: 'stale', last_error: 'check_not_payable' }), /can no longer be paid out automatically/);
  assert.match(checkAutoPayoutStatusLine({ ...on, status: 'stale', last_error: 'shares_changed_since_enabled' }), /changed after this was turned on/);
  assert.equal(checkAutoPayoutStatusLine(OFF), null);
  assert.equal(checkAutoPayoutStatusLine(null), null);

  assert.equal(checkAutoPayoutTurnedOnLine(on), 'Turned on by Ada Lovelace on Dec 15, 2026.');
  assert.equal(checkAutoPayoutTurnedOnLine({ ...on, enabled_by_you: true }), 'Turned on by you on Dec 15, 2026.');
  assert.equal(checkAutoPayoutTurnedOnLine({ ...on, enabled_by_name: null }), 'Turned on Dec 15, 2026.');
  assert.equal(checkAutoPayoutTurnedOnLine({ ...on, enabled_at: null }), 'Turned on by Ada Lovelace.');
  assert.equal(checkAutoPayoutTurnedOnLine({ ...on, enabled_at: null, enabled_by_name: null }), null);
  assert.equal(checkAutoPayoutTurnedOnLine({ ...on, enabled: false }), null);
  assert.equal(checkAutoPayoutTurnedOnLine(null), null);

  for (const status of ['off', 'armed', 'stale', 'over_allocated']) assert.equal(checkAutoPayoutCanChange({ ...on, status }), true, status);
  for (const status of ['claimed', 'paid', 'partial', 'failed']) assert.equal(checkAutoPayoutCanChange({ ...on, status }), false, status);
  assert.equal(checkAutoPayoutCanChange(null), true);
});

test('the step-up dialog records payout.auto_arm right after a first-time authenticator setup too', () => {
  assert.match(dialog, /import \{ CHECK_AUTO_PAYOUT_TOTP_ACTION \} from "@\/lib\/checkAutoPayout";/);
  const enroll = dialog.slice(dialog.indexOf('if (mode === "enroll") {'), dialog.indexOf('} else {', dialog.indexOf('if (mode === "enroll") {')));
  assert.match(enroll, /request\?\.actionKey === AUTO_DEPOSIT_OPTIN_TOTP_ACTION \|\|\s*request\?\.actionKey === CHECK_AUTO_PAYOUT_TOTP_ACTION \|\|/);
  // The same code is sent with the company and the check, as the step-up endpoint binds it.
  assert.match(enroll, /tenantId: request\.tenantId,\s*checkId: request\.actionKey === "wallet\.fund" \? null : request\.checkId,/);
  // A code for this action is not "confirmed until you sign out": it is good for 15 minutes.
  assert.match(dialog, /request\?\.actionKey === CHECK_AUTO_PAYOUT_TOTP_ACTION\s*\|\| request\?\.actionKey === AUTO_DEPOSIT_OPTIN_TOTP_ACTION\s*\? "Your code was accepted\."/);
});
