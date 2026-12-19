// Plain words batch 3 (owner, 2026-12-19: "Fix the words on the website instead"): the website turns
// server error codes, reasons and known raw server messages into plain sentences
// (src/lib/friendlyError.ts). The server is not changed. Unknown messages are shown unchanged.
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import {
  CODE_MESSAGES,
  EXACT_MESSAGES,
  PARTNER_SETUP_REASON_MESSAGES,
  RECIPIENT_SETUP_REASON_MESSAGES,
  friendlyError,
  friendlyErrorText,
  friendlyServerError,
  installFriendlyErrorToasts,
  serverErrorParts,
} from '../../src/lib/friendlyError.ts';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const read = (rel) => readFileSync(join(ROOT, rel), 'utf8');
const MOOV_SEND = read('aws/functions/api/providers/production/moov-send.mjs');

function apiSources(dir = 'aws/functions/api') {
  return readdirSync(join(ROOT, dir)).flatMap((name) => {
    const rel = `${dir}/${name}`;
    if (name === 'node_modules') return [];
    if (statSync(join(ROOT, rel)).isDirectory()) return apiSources(rel);
    return rel.endsWith('.mjs') ? [read(rel)] : [];
  });
}

test('every partner_setup_required reason moov-send returns has a plain sentence', () => {
  const body = MOOV_SEND.match(/async function savedPartnerAccount\([\s\S]*?\n\}\n/)[0];
  const reasons = new Set([...body.matchAll(/'(saved_account_[a-z_]+|no_saved_account)'/g)].map((m) => m[1]));
  assert.ok(reasons.size >= 8, `found ${[...reasons].join(', ')}`);
  for (const reason of reasons) {
    assert.ok(PARTNER_SETUP_REASON_MESSAGES[reason], `no sentence for ${reason}`);
    assert.equal(friendlyServerError({ code: 'partner_setup_required', reason, message: "This partner hasn't finished payment setup." }), PARTNER_SETUP_REASON_MESSAGES[reason]);
  }
  assert.deepEqual(Object.keys(PARTNER_SETUP_REASON_MESSAGES).sort(), [...reasons].sort());
});

test('saved_account_mismatch says what happened and what to do', () => {
  const sentence = friendlyServerError({ code: 'partner_setup_required', reason: 'saved_account_mismatch', message: "This partner hasn't finished payment setup.", status: 409 });
  assert.match(sentence, /^This company's Moov account is tagged for a different company\. Ask them to fix the ID tag in Moov, then try again\./);
  assert.match(sentence, /Nothing was sent\.$/);
});

test('every recipient_setup_required reason moov-send returns has a plain sentence', () => {
  const block = MOOV_SEND.match(/export const RECIPIENT_SETUP_REASONS = Object\.freeze\(\{([\s\S]*?)\}\);/)[1];
  const reasons = [...block.matchAll(/^\s+([a-z_]+):/gm)].map((m) => m[1]);
  assert.deepEqual(Object.keys(RECIPIENT_SETUP_REASON_MESSAGES).sort(), reasons.sort());
  for (const reason of reasons) {
    assert.equal(friendlyServerError({ code: 'recipient_setup_required', reason }), RECIPIENT_SETUP_REASON_MESSAGES[reason]);
  }
});

test('a reason for another code, or an unknown reason, does not pick a reason sentence', () => {
  assert.equal(friendlyServerError({ code: 'partner_setup_required', reason: 'something_new' }), CODE_MESSAGES.partner_setup_required);
  assert.equal(friendlyServerError({ code: 'recipient_setup_required', reason: 'saved_account_mismatch' }), CODE_MESSAGES.recipient_setup_required);
  assert.equal(friendlyServerError({ code: 'partner_setup_required', reason: 'toString' }), CODE_MESSAGES.partner_setup_required);
});

test('every moov-send destination message is mapped', () => {
  const block = MOOV_SEND.match(/const DESTINATION_MESSAGES = \{([\s\S]*?)\n\};/)[1];
  const messages = [...block.matchAll(/^\s+[a-z_]+: (['"])(.*)\1,$/gm)].map((m) => m[2].replace(/\\'/g, "'"));
  assert.ok(messages.length >= 15);
  for (const message of messages) assert.ok(EXACT_MESSAGES.has(message), `not mapped: ${message}`);
});

test('every exact message is text the API really sends', () => {
  const sources = apiSources().join('\n');
  const browser = new Set(['Failed to fetch', 'Load failed', 'NetworkError when attempting to fetch resource.']);
  for (const message of EXACT_MESSAGES.keys()) {
    if (browser.has(message)) continue;
    assert.ok(sources.includes(message) || sources.includes(message.replace(/\\/g, '\\\\').replace(/'/g, "\\'")), `not in the API: ${message}`);
  }
});

test('known raw server messages become plain sentences', () => {
  const cases = [
    ['Insufficient role for this workflow RPC', "Your account doesn't have permission to do this."],
    ['Not authorized for this RPC', "Your account doesn't have permission to do this."],
    ['check not found or not writable', "We couldn't find this check, or you can't change it."],
    ['Not a member of tenant', "You're not a member of this company."],
    ['Invalid or already-used token', "This link was already used or isn't valid anymore. Ask the sender for a new link."],
    ['Invalid or expired signing token', "This signing link isn't working or has expired. Ask the sender for a new link."],
    ['Check must be approved_for_deposit, got: pending_review', "This check isn't approved for deposit yet. Approve it first, then try again."],
    ['Invalid transition: queued -> mark_manual_deposit', "This deposit can't be marked as deposited from its current status. Refresh the page and try again."],
    ['value exceeds 500 characters', 'This entry is too long. Use 500 characters or fewer.'],
    ['Please wait — Pat Lee, Sam Roe must sign before you.', 'Pat Lee, Sam Roe needs to sign before you. Try again after they sign.'],
    ['Invalid status transition: draft → deposited', "This check can't move to that step from where it is now. Refresh the page and try again."],
    ['Failed to fetch', "We couldn't reach ChecksOps. Check your internet connection, then try again."],
  ];
  for (const [raw, friendly] of cases) {
    assert.equal(friendlyServerError({ message: raw }), friendly, raw);
    assert.equal(friendlyErrorText(raw), friendly, raw);
    assert.equal(friendlyErrorText(`  ${raw} `), friendly, 'trimmed');
  }
  // A known message wins over a generic code.
  assert.equal(friendlyServerError({ code: 'rls_denied', message: 'check not found or not writable' }), "We couldn't find this check, or you can't change it.");
});

test('codes are used only when the server gave no message of its own', () => {
  assert.equal(friendlyServerError({ code: 'not_authorized' }), CODE_MESSAGES.not_authorized);
  assert.equal(friendlyServerError({ code: 'not_authorized', message: 'not_authorized' }), CODE_MESSAGES.not_authorized);
  assert.equal(friendlyErrorText('totp_required'), CODE_MESSAGES.totp_required);
  // A specific server message is kept, even with a generic code.
  assert.equal(friendlyServerError({ code: 'not_authorized', message: 'Only the assigned reviewer may approve.' }), 'Only the assigned reviewer may approve.');
});

test('unknown messages and codes pass through unchanged', () => {
  for (const raw of ['Moov said: account 12 is frozen', 'some_new_code', 'check not found or not writable!', 'We couldn\'t save it. Try again.']) {
    assert.equal(friendlyServerError({ message: raw }), raw);
    assert.equal(friendlyErrorText(raw), raw);
  }
  assert.equal(friendlyServerError({ code: 'some_new_code', message: 'A new server sentence.' }), 'A new server sentence.');
  assert.equal(friendlyServerError({ code: 'some_new_code' }, 'The payment could not be sent'), 'The payment could not be sent');
  assert.equal(friendlyErrorText('toString'), 'toString');
  assert.equal(friendlyErrorText('constructor'), 'constructor');
});

test('with no message, the status or the fallback is used', () => {
  assert.equal(friendlyServerError({ status: 401 }), "You're signed out. Sign in again to continue.");
  assert.equal(friendlyServerError({ status: 429 }), 'Too many tries. Wait a minute, then try again.');
  assert.match(friendlyServerError({ status: 502 }), /^Something went wrong on our side\./);
  assert.equal(friendlyServerError({}, 'We couldn\'t save it.'), 'We couldn\'t save it.');
  assert.equal(friendlyServerError({}), 'Something went wrong. Try again.');
  // A message always wins over the status.
  assert.equal(friendlyServerError({ status: 500, message: 'Database is read-only' }), 'Database is read-only');
});

test('serverErrorParts reads the shapes the website gets errors in', () => {
  // AWS functions.invoke: message is body.error; the reply is on context.body.
  const invoke = { message: 'partner_setup_required', name: 'FunctionsHttpError', context: { status: 409, body: { error: 'partner_setup_required', setup_reason: 'saved_account_closed', message: "This partner hasn't finished payment setup." } } };
  assert.deepEqual(serverErrorParts(invoke), { code: 'partner_setup_required', reason: 'saved_account_closed', message: "This partner hasn't finished payment setup.", status: 409 });
  assert.equal(friendlyError(invoke), PARTNER_SETUP_REASON_MESSAGES.saved_account_closed);
  // Postgrest-style write error from the AWS client: message = body.message, code = body.error.
  assert.equal(friendlyError({ message: 'claim not found or not writable', code: 'rls_denied' }), "We couldn't find this claim, or you can't change it.");
  assert.equal(friendlyError(new Error('Not a member of tenant')), "You're not a member of this company.");
  assert.equal(friendlyError('stakeholder already linked by another organization'), 'This payee is already linked by another company.');
  assert.equal(friendlyError(null, 'Fallback.'), 'Fallback.');
  assert.equal(friendlyError({ context: { status: 403, body: {} } }), CODE_MESSAGES.forbidden);
});

test('error toasts show plain words once installed; other text and React nodes are unchanged', () => {
  const calls = [];
  const api = { error: (message, data) => { calls.push([message, data]); return 'id'; } };
  installFriendlyErrorToasts(api);
  const first = api.error;
  installFriendlyErrorToasts(api);
  assert.equal(api.error, first, 'installed once');
  assert.equal(api.error('Not a member of tenant', { description: 'check not found or not writable', id: 'x' }), 'id');
  assert.deepEqual(calls.at(-1), ["You're not a member of this company.", { description: "We couldn't find this check, or you can't change it.", id: 'x' }]);
  api.error("We couldn't save it. Try again.", { description: 'Moov said no' });
  assert.deepEqual(calls.at(-1), ["We couldn't save it. Try again.", { description: 'Moov said no' }]);
  const node = { type: 'span' };
  api.error(node);
  assert.equal(calls.at(-1)[0], node);
  assert.equal(calls.at(-1)[1], undefined);
});

test('the website wires it in: the toaster, the send route and function errors', () => {
  assert.match(read('src/components/ui/sonner.tsx'), /installFriendlyErrorToasts\(toast\);/);
  const sends = read('src/lib/payments/sends.ts');
  assert.match(sends, /friendlyServerError\(\{ code, reason: reply\?\.setup_reason, message \}, fallback\)/);
  // Callers still branch on the code, never the text.
  assert.match(sends, /new SendPaymentError\(friendlyServerError\([^)]*\}, fallback\), code, reply\?\.send \?\? null\)/);
  const edge = read('src/lib/edgeFunctionError.ts');
  assert.match(edge, /reason: payloadObject\?\.setup_reason \?\? payloadObject\?\.reason/);
  const invoices = read('src/hooks/useMoovInvoices.ts');
  for (const title of ["We couldn't create the invoice. Try again.", "We couldn't send the invoice. Try again.", "We couldn't resend the invoice. Try again.", "We couldn't cancel the invoice. Try again.", "We couldn't delete the invoice. Try again.", "We couldn't refresh your invoices. Try again."]) {
    assert.ok(invoices.includes(`errorToast("${title}")`), title);
  }
});
