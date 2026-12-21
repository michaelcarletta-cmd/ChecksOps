/**
 * The ClaimTitan card in Settings → Partners (src/lib/claimTitanConnection.ts, src/hooks/useClaimTitanConnection.ts,
 * src/components/settings/ClaimTitanConnectionCard.tsx): it reads the replies of the claimtitan-connection route
 * (aws/functions/api/claimtitan.mjs) and never handles a ClaimTitan token. Owner 2026-12-19: "start the ClaimTitan
 * settings screen PR" (design step 4, docs/CLAIMTITAN_INTEGRATION_DESIGN.md).
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  CLAIMTITAN_FUNCTION,
  CLAIMTITAN_NOTES_LABEL,
  CLAIMTITAN_REVIEW_REASONS,
  ClaimTitanError,
  claimTitanClaimLine,
  claimTitanClaimsFrom,
  claimTitanConnectedLine,
  claimTitanErrorMessage,
  claimTitanImportFrom,
  claimTitanImportLine,
  claimTitanLinkLine,
  claimTitanNotesAdvice,
  claimTitanNotesFrom,
  claimTitanNotesLines,
  claimTitanPreviewFrom,
  claimTitanRefreshLines,
  claimTitanReviewReason,
  claimTitanRouteMissing,
  claimTitanState,
  claimTitanStatusFrom,
  claimTitanTeamsFrom,
} from '../../src/lib/claimTitanConnection.ts';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const SERVER = read('aws/functions/api/claimtitan.mjs');
const LIB = read('src/lib/claimTitanConnection.ts');
const HOOK = read('src/hooks/useClaimTitanConnection.ts');
const CARD = read('src/components/settings/ClaimTitanConnectionCard.tsx');
const SETTINGS = read('src/components/white-label/WhiteLabelSettings.tsx');

/** The refusals a member can meet; each has its own message in the card. */
const USER_FACING_CODES = [
  'not_configured', 'not_member', 'invalid_credentials', 'login_rejected', 'already_connected', 'no_teams',
  'team_not_available', 'team_pick_expired', 'not_connected', 'reconnect_required', 'claimtitan_no_permission',
  'rate_limited', 'claimtitan_unreachable', 'secret_unreadable', 'secret_write_failed', 'invalid_link',
  'ct_claim_not_found', 'claim_not_found', 'link_conflict', 'claim_already_linked', 'claimtitan_not_ready',
  'missing_tenant', 'invalid_notes_switch',
];

test('the card calls the claimtitan-connection route the server dispatches', () => {
  assert.equal(CLAIMTITAN_FUNCTION, 'claimtitan-connection');
  assert.match(read('aws/functions/api/app-services.mjs'), /'claimtitan-connection'/);
  assert.match(HOOK, /CLAIMTITAN_FUNCTION/);
});

test('every refusal a member can meet is a code the server sends and has its own message', () => {
  const fallback = 'FALLBACK';
  for (const code of USER_FACING_CODES) {
    assert.ok(SERVER.includes(`'${code}'`), `${code} is not a code in claimtitan.mjs`);
    const message = claimTitanErrorMessage(code, fallback);
    assert.notEqual(message, fallback, `${code} has no message`);
    assert.doesNotMatch(message, /token|password is saved/i);
  }
  assert.equal(claimTitanErrorMessage('something_else', fallback), fallback);
  assert.equal(claimTitanErrorMessage(null, fallback), fallback);
  const error = new ClaimTitanError('m', 'rate_limited', 429);
  assert.equal(error.code, 'rate_limited');
  assert.equal(error.status, 429);
});

test('every needs-review reason the server gives has a plain sentence', () => {
  const reasons = [...SERVER.matchAll(/reason: '([a-z_]+)'/g)].map((m) => m[1]);
  assert.ok(reasons.length >= 4);
  for (const reason of new Set(reasons)) {
    assert.ok(CLAIMTITAN_REVIEW_REASONS[reason], `${reason} has no sentence`);
    assert.equal(claimTitanReviewReason(reason), CLAIMTITAN_REVIEW_REASONS[reason]);
  }
  assert.equal(claimTitanReviewReason('unknown'), 'Needs a person to check it.');
});

test('status: connected, needs reconnect and not connected', () => {
  const connected = claimTitanStatusFrom({
    ok: true,
    available: true,
    connected: true,
    connection: { id: 'c1', team_id: 7, team_name: 'Acme Roofing', ct_user_email: 'ct@example.com', status: 'active' },
    links: { linked: 3, stale: 1 },
  });
  assert.equal(claimTitanState(connected), 'connected');
  assert.equal(claimTitanConnectedLine(connected), 'Acme Roofing, as ct@example.com');
  assert.deepEqual(connected.links, { linked: 3, stale: 1 });

  const stale = claimTitanStatusFrom({
    available: true,
    connected: false,
    connection: { team_id: '7', status: 'needs_reconnect', ct_user_email: 'ct@example.com' },
  });
  assert.equal(claimTitanState(stale), 'needs_reconnect');
  assert.equal(claimTitanConnectedLine(stale), 'Team 7, as ct@example.com');

  const none = claimTitanStatusFrom({ available: true, connected: false, connection: null });
  assert.equal(claimTitanState(none), 'disconnected');
  assert.equal(claimTitanConnectedLine(none), null);
  assert.equal(claimTitanState(claimTitanStatusFrom({ connection: { status: 'disconnected' } })), 'disconnected');

  assert.equal(claimTitanStatusFrom({ available: false }).available, false);
  assert.equal(claimTitanStatusFrom(null).available, true);
  assert.deepEqual(claimTitanStatusFrom({ links: { linked: -2, stale: 'x' } }).links, { linked: 0, stale: 0 });
  assert.equal(claimTitanStatusFrom({ connection: { status: 'weird' } }).connection.status, null);
});

test('the connection the card keeps has no field for a token', () => {
  const status = claimTitanStatusFrom({
    connected: true,
    connection: { id: 'c1', status: 'active', token: 'SECRET', access_token: 'SECRET', password: 'SECRET' },
    token: 'SECRET',
  });
  assert.doesNotMatch(JSON.stringify(status), /SECRET/);
});

test('team pick: only a reply that asks for one, with valid team ids', () => {
  assert.equal(claimTitanTeamsFrom({ connected: true }), null);
  assert.equal(claimTitanTeamsFrom({ team_pick_required: true }), null);
  assert.deepEqual(
    claimTitanTeamsFrom({
      team_pick_required: true,
      teams: [{ id: 4, name: 'North' }, { id: '9' }, { id: 0, name: 'Bad' }, null, { name: 'No id' }],
      expires_in_seconds: 900,
    }),
    [{ id: 4, name: 'North' }, { id: 9, name: 'Team 9' }],
  );
});

test('preview: summary, categories and candidates', () => {
  const preview = claimTitanPreviewFrom({
    summary: { linked: 1, match: 2, needs_review: 1, new: 1 },
    claims: [
      { ct_claim_id: 11, claim_number: 'A-1', category: 'match', claim_id: 'x1', job_name: 'Main St', city: 'Tulsa', state: 'OK' },
      { ct_claim_id: 12, claim_number: 'A-2', category: 'needs_review', reason: 'several_claims_match',
        candidates: [{ claim_id: 'y1', claim_number: 'A-2' }, { claim_number: 'no id' }] },
      { ct_claim_id: 13, category: 'new', policyholder_name: 'Pat Lee' },
      { ct_claim_id: 14, category: 'deleted' },
      { ct_claim_id: 'abc', category: 'match' },
    ],
    more: true,
    pages_read: 5,
  });
  assert.deepEqual(preview.summary, { linked: 1, match: 2, needs_review: 1, new: 1 });
  assert.equal(preview.more, true);
  assert.deepEqual(preview.claims.map((c) => c.ct_claim_id), [11, 12, 13]);
  assert.deepEqual(preview.claims[1].candidates, [{ claim_id: 'y1', claim_number: 'A-2' }]);
  assert.equal(claimTitanClaimLine(preview.claims[0]), 'Main St · Tulsa, OK');
  assert.equal(claimTitanClaimLine(preview.claims[2]), 'Pat Lee');
  assert.deepEqual(claimTitanClaimsFrom('nope'), []);
  assert.deepEqual(claimTitanPreviewFrom(null), { summary: { linked: 0, match: 0, needs_review: 0, new: 0 }, claims: [], more: false });
});

test('preview: the claims already linked and how each was linked', () => {
  const preview = claimTitanPreviewFrom({
    summary: { linked: 3, match: 0, needs_review: 0, new: 0 },
    claims: [
      { ct_claim_id: 21, claim_number: 'B-1', category: 'linked', claim_id: 'c1', match_method: 'matched_claim_number', stale: false },
      { ct_claim_id: 22, claim_number: 'B-2', category: 'linked', claim_id: 'c2', match_method: 'manual', stale: true },
      { ct_claim_id: 23, category: 'linked', claim_id: 'c3' },
    ],
  });
  assert.deepEqual(preview.claims.map((c) => [c.category, c.claim_id, c.match_method, c.stale]), [
    ['linked', 'c1', 'matched_claim_number', false],
    ['linked', 'c2', 'manual', true],
    ['linked', 'c3', null, false],
  ]);
  assert.equal(claimTitanLinkLine(preview.claims[0]), 'ClaimTitan claim 21 · Matched by claim number · Same claim number in ChecksOps');
  assert.equal(claimTitanLinkLine(preview.claims[1]), 'ClaimTitan claim 22 · Linked by hand · no longer found in ClaimTitan');
  assert.equal(claimTitanLinkLine(preview.claims[2]), 'ClaimTitan claim 23 · Linked');
  assert.equal(claimTitanLinkLine({ ct_claim_id: 24, match_method: 'created', stale: false }), 'ClaimTitan claim 24 · Created from ClaimTitan');
  // Claims that are not linked carry no link fields.
  const other = claimTitanClaimsFrom([{ ct_claim_id: 25, category: 'match', claim_id: 'c5' }])[0];
  assert.equal(other.match_method, null);
  assert.equal(other.stale, false);
  // The card lists them first. It links nowhere: the company app has no page for one claim, and /claims/<id> is read
  // as an organization slug ("Organization not found"). The API is unchanged (it already returns them).
  const previewBranch = CARD.slice(CARD.indexOf('{previewData && ('), CARD.indexOf('Will be linked'));
  assert.match(previewBranch, /group\("Already linked", byCategory\("linked"\)/);
  assert.match(previewBranch, /claimTitanLinkLine\(claim\)/);
  assert.doesNotMatch(previewBranch, /<Link\b|\/claims\//);
  assert.doesNotMatch(CARD, /from "react-router-dom"/);
  assert.match(SERVER, /category: 'linked', claim_id: String\(link\.claim_id\), match_method: link\.match_method, stale: link\.stale === true/);
});

test('import: the toast line', () => {
  const result = claimTitanImportFrom({ summary: { linked_now: 3, skipped: 1, needs_review: 2, not_created: 4 }, more: true });
  assert.deepEqual(result, { linkedNow: 3, skipped: 1, needsReview: 2, notCreated: 4, more: true });
  assert.equal(
    claimTitanImportLine(result),
    'Linked 3 claims. 1 was skipped because it changed since the preview. 2 need review. 4 are not in ChecksOps yet. '
      + 'ClaimTitan has more open claims than one import reads; run it again for the rest.',
  );
  assert.equal(claimTitanImportLine(claimTitanImportFrom({ summary: { linked_now: 1 } })), 'Linked 1 claim.');
});

test('the screen never stores the password or reads a token', () => {
  for (const [name, source] of [['hook', HOOK], ['card', CARD]]) {
    assert.doesNotMatch(source, /localStorage|sessionStorage|console\./, `${name} stores or logs`);
    assert.doesNotMatch(source, /token/i, `${name} mentions a token`);
  }
  assert.doesNotMatch(LIB, /localStorage|sessionStorage|console\./);
  // The password field is a password input, and the form clears it before the request answers.
  assert.match(CARD, /type="password"/);
  assert.match(CARD, /setPassword\(""\);\s*connect\.mutate/);
});

test('the card sits in Settings → Partners after the Procore card', () => {
  const partners = SETTINGS.slice(SETTINGS.indexOf('<TabsContent value="partners"'));
  const procore = partners.indexOf('<ProcoreConnectionCard');
  const claimTitan = partners.indexOf('<ClaimTitanConnectionCard tenantId={tenant.id} />');
  assert.ok(procore > 0 && claimTitan > procore);
  assert.ok(claimTitan < partners.indexOf('</TabsContent>'));
});

test('the card hides on an API that has no ClaimTitan route yet', () => {
  // An API without the claimtitan-connection route answers unknown function names with provider_disabled
  // (providers.mjs, unknown_function); the ClaimTitan route itself never sends that code.
  const providers = read('aws/functions/api/providers.mjs');
  assert.match(providers, /denyProviderExecution\(null, 'unknown_function', \{ error: 'provider_disabled' \}\)/);
  assert.doesNotMatch(SERVER, /provider_disabled/);
  assert.equal(claimTitanRouteMissing(new ClaimTitanError('x', 'provider_disabled', 403)), true);
  assert.equal(claimTitanRouteMissing(new ClaimTitanError('x', 'not_member', 403)), false);
  assert.equal(claimTitanRouteMissing(new ClaimTitanError('x', null, 500)), false);
  assert.equal(claimTitanRouteMissing(new Error('provider_disabled')), false);
  assert.equal(claimTitanRouteMissing(null), false);
  assert.match(HOOK, /unavailable: status\.data\?\.available === false \|\| claimTitanRouteMissing\(status\.error\)/);
  assert.match(CARD, /if \(unavailable\) return null;/);
});

// Phase B step 4 (docs/CLAIMTITAN_PHASE_B_NOTES_DESIGN.md §3; owner 2026-12-20 "Yes" to starting the settings card switch PR).

test('notes: the summary the status reply carries, null where the server has no notes', () => {
  const status = claimTitanStatusFrom({
    connected: true,
    connection: { id: 'c1', status: 'active', ct_user_email: 'ct@example.com', notes_enabled: true },
    notes: {
      enabled: true,
      sent_7d: 4,
      last_sent_at: '2026-12-20T15:00:00.000Z',
      last_failure: { at: '2026-12-19T10:00:00.000Z', status_code: 403, milestone: 'deposited', message: 'ClaimTitan did not allow the connected user to add notes: give that user note access, then turn notes off and on.' },
    },
  });
  assert.deepEqual(status.notes, {
    enabled: true,
    sent7d: 4,
    lastSentAt: '2026-12-20T15:00:00.000Z',
    lastFailure: { at: '2026-12-19T10:00:00.000Z', statusCode: 403, message: 'ClaimTitan did not allow the connected user to add notes: give that user note access, then turn notes off and on.' },
  });
  assert.equal(claimTitanStatusFrom({ connected: true, notes: null }).notes, null);
  assert.equal(claimTitanStatusFrom({ connected: true }).notes, null);
  assert.equal(claimTitanStatusFrom(null).notes, null);
  assert.deepEqual(claimTitanNotesFrom({ enabled: 'yes', sent_7d: -1, last_failure: { status_code: 500 } }), { enabled: false, sent7d: 0, lastSentAt: null, lastFailure: null });
  // The server answers the same shape (claimtitan.mjs readNotesStatus and describeNoteFailure).
  for (const field of ['enabled:', 'sent_7d:', 'last_sent_at:', 'last_failure:']) assert.ok(SERVER.includes(field), field);
  for (const field of ['at:', 'status_code:', 'message']) assert.ok(SERVER.slice(SERVER.indexOf('export const describeNoteFailure')).includes(field), field);
});

test('notes: the status lines under the switch', () => {
  assert.deepEqual(claimTitanNotesLines(null), []);
  assert.deepEqual(claimTitanNotesLines({ enabled: false, sent7d: 0, lastSentAt: null, lastFailure: null }), []);
  assert.deepEqual(claimTitanNotesLines({ enabled: true, sent7d: 0, lastSentAt: null, lastFailure: null }), ['No notes sent yet.']);
  const [sent] = claimTitanNotesLines({ enabled: true, sent7d: 1, lastSentAt: '2026-12-20T15:00:00.000Z', lastFailure: null });
  assert.match(sent, /^1 note sent in the last 7 days · last sent .+\.$/);
  assert.match(claimTitanNotesLines({ enabled: true, sent7d: 2, lastSentAt: null, lastFailure: null })[0], /^2 notes sent in the last 7 days\.$/);
  const lines = claimTitanNotesLines({ enabled: false, sent7d: 0, lastSentAt: null, lastFailure: { at: null, statusCode: 404, message: 'Gone.' } });
  assert.deepEqual(lines, ['Last problem: Gone.']);
});

test('notes: the switch and its words are the design\'s, and name the ClaimTitan user notes are written as', () => {
  assert.equal(CLAIMTITAN_NOTES_LABEL, 'Post check updates to ClaimTitan as notes');
  const advice = claimTitanNotesAdvice('ct@example.com');
  assert.match(advice, /^ChecksOps adds an internal Billing note to the ClaimTitan claim when a check on a linked claim moves/);
  assert.match(advice, /Notes are written as ct@example\.com\./);
  assert.match(advice, /get no notes/);
  assert.match(advice, /Turn this off if ClaimTitan already shows these updates\.$/);
  assert.match(claimTitanNotesAdvice(null), /Notes are written as the connected ClaimTitan user\./);
  // The server's set_notes action, and the hook sends exactly it.
  assert.ok(SERVER.includes("'set_notes'"));
  assert.match(HOOK, /\{ action: "set_notes", enabled \}/);
  // The card shows the switch only while connected and only when the server reports notes.
  const connectedBranch = CARD.slice(CARD.indexOf('state === "connected" ?'), CARD.indexOf('Preview import'));
  assert.match(connectedBranch, /\{notes && \(/);
  assert.match(connectedBranch, /<Switch\s+id="claimtitan-notes"\s+checked=\{notes\.enabled\}/);
  assert.match(connectedBranch, /setNotes\.mutate\(enabled,/);
  assert.match(connectedBranch, /claimTitanNotesAdvice\(status\.data\?\.connection\?\.ct_user_email\)/);
  assert.match(CARD, /const notes = status\.data\?\.notes \?\? null;/);
});

test('refresh: the card says when ClaimTitan claims were last checked and the last problem in plain words', () => {
  const conn = (extra) => claimTitanStatusFrom({
    connected: true,
    connection: { status: 'active', team_id: 9, team_name: 'Acme', ct_user_email: 'ct@example.com', last_refresh_at: null, last_error_code: null, last_error_at: null, ...extra },
  });
  // Nothing while the refresh has never run (it is off until its switch is turned on).
  assert.deepEqual(claimTitanRefreshLines(conn({})), []);
  assert.deepEqual(claimTitanRefreshLines(null), []);
  const [checked] = claimTitanRefreshLines(conn({ last_refresh_at: '2026-12-21T15:00:00.000Z' }));
  assert.match(checked, /^ClaimTitan claims last checked .+\. Claims with the same claim number are linked automatically\.$/);
  assert.deepEqual(claimTitanRefreshLines(conn({ last_error_code: 'claimtitan_no_permission' })),
    ['Last problem: ClaimTitan did not let the connected user list claims.']);
  const [, problem] = claimTitanRefreshLines(conn({ last_refresh_at: '2026-12-21T15:00:00.000Z', last_error_code: 'http_503', last_error_at: '2026-12-21T15:05:00.000Z' }));
  assert.match(problem, /^Last problem \(.+\): ChecksOps could not check ClaimTitan for claims\. It tries again every 5 minutes\.$/);
  // Not for a connection that needs a reconnect: the card shows the reconnect state instead.
  assert.deepEqual(claimTitanRefreshLines(conn({ status: 'needs_reconnect', last_error_code: 'claimtitan_unauthorized' })), []);
  // The server answers these fields (claimtitan.mjs publicConnection), and the card shows the lines while connected.
  for (const field of ['last_refresh_at:', 'last_error_code:', 'last_error_at:']) assert.ok(SERVER.slice(SERVER.indexOf('const publicConnection')).includes(field), field);
  const connectedBranch = CARD.slice(CARD.indexOf('state === "connected" ?'), CARD.indexOf('Preview import'));
  assert.match(connectedBranch, /\{refreshLines\.map\(\(line\) => \(/);
  assert.match(CARD, /const refreshLines = claimTitanRefreshLines\(status\.data\);/);
});
