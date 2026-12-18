// First signing-request emails when a check moves into Endorsing (owner 2026-12-18, "server side"): the
// Review decision "Endorsing" (start_endorsing) and the loss draft's "Send for Endorsements" send the first
// request to each payee that never got one, after the move committed, each email in its own transaction.
// Signed, waived, already-sent, mortgage-company and no-email payees get none. A failed email is counted and
// never undoes the move; a move that did not commit sends nothing.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  FIRST_EMAIL_CHECK_SQL,
  FIRST_EMAIL_ENDORSEMENTS_SQL,
  FIRST_EMAIL_LOSS_DRAFT_CHECK_SQL,
  FIRST_EMAIL_PAYEES_SQL,
  firstEndorsementEmailSkipReason,
  planFirstEndorsementEmails,
} from '../functions/api/first-endorsement-emails.mjs';
import { LOOKUP_MAPPING_SQL } from '../functions/api/identity.mjs';
import { handleCheckTransition } from '../functions/api/workflow.mjs';
import {
  ENDORSED_BACK_IMAGE_SQL,
  LOSS_DRAFT_TENANT_SQL,
  TENANT_MEMBER_SQL,
  handleSafeWriteRpc,
} from '../functions/api/workflow-rpc.mjs';
import { planEndorsementResend } from '../../src/lib/checkBulkActions.ts';
import { describeFirstEndorsementEmails } from '../../src/lib/firstEndorsementEmails.ts';

const APP_ID = 'aaaaaaaa-1111-4111-8111-111111111111';
const COGNITO_SUB = 'bbbbbbbb-2222-4222-8222-222222222222';
const TENANT = 'cccccccc-3333-4333-8333-333333333333';
const CHECK_ID = 'dddddddd-4444-4444-8444-444444444444';
const DRAFT_ID = 'eeeeeeee-5555-4555-8555-555555555555';
const P = (n) => `00000000-0000-4000-8000-00000000000${n}`;
const E = (n) => `00000000-0000-4000-9000-00000000000${n}`;

const event = (path, body) => ({
  rawPath: path,
  headers: { authorization: 'Bearer test-id-token' },
  body: JSON.stringify(body),
  requestContext: {
    stage: 'staging',
    http: { method: 'POST', path },
    authorizer: { jwt: { claims: { sub: COGNITO_SUB, email: 'tester@example.test', token_use: 'id' } } },
  },
});

// Payees of one check: each case the plan must tell apart.
const payees = () => [
  { id: P(1), check_id: CHECK_ID, tenant_id: TENANT, payee_name: 'Pat Insured', payee_type: 'insured', endorsement_status: 'pending', endorsed_at: null, contact_email: 'pat@example.test' },
  { id: P(2), check_id: CHECK_ID, tenant_id: TENANT, payee_name: 'Sam Co-Insured', payee_type: 'co_insured', endorsement_status: 'pending', endorsed_at: null, contact_email: null },
  { id: P(3), check_id: CHECK_ID, tenant_id: TENANT, payee_name: 'Big Bank Mortgage', payee_type: ' Mortgage_Company ', endorsement_status: 'pending', endorsed_at: null, contact_email: 'desk@bank.example.test' },
  { id: P(4), check_id: CHECK_ID, tenant_id: TENANT, payee_name: 'Signed Sue', payee_type: 'insured', endorsement_status: 'pending', endorsed_at: null, contact_email: 'sue@example.test' },
  { id: P(5), check_id: CHECK_ID, tenant_id: TENANT, payee_name: 'Waived Will', payee_type: 'other', endorsement_status: 'pending', endorsed_at: null, contact_email: 'will@example.test' },
  { id: P(6), check_id: CHECK_ID, tenant_id: TENANT, payee_name: 'Sent Sal', payee_type: 'insured', endorsement_status: 'pending', endorsed_at: null, contact_email: 'sal@example.test' },
  { id: P(7), check_id: CHECK_ID, tenant_id: TENANT, payee_name: 'Roofer Ray', payee_type: 'contractor', endorsement_status: 'pending', endorsed_at: null, contact_email: 'ray@example.test' },
  { id: P(8), check_id: CHECK_ID, tenant_id: TENANT, payee_name: 'Nobody Email', payee_type: 'insured', endorsement_status: 'pending', endorsed_at: null, contact_email: '  ' },
];
const endorsement = (id, payeeId, name, extra = {}) => ({
  id, check_id: CHECK_ID, tenant_id: TENANT, payee_id: payeeId, payee_name: name, payee_type: 'insured',
  status: 'pending', signed_at: null, request_sent_at: null, contact_email: null, token: `tok-${id}`, ...extra,
});
const endorsements = () => [
  // A record whose own email is empty: the payee's address is used (as the endorsing screen shows it).
  endorsement(E(2), P(2), 'Sam Co-Insured', { payee_type: 'co_insured', contact_email: null }),
  endorsement(E(4), P(4), 'Signed Sue', { status: 'signed', signed_at: '2026-12-01T00:00:00Z', contact_email: 'sue@example.test' }),
  endorsement(E(5), P(5), 'Waived Will', { status: 'waived', contact_email: 'will@example.test' }),
  endorsement(E(6), P(6), 'Sent Sal', { status: 'sent', request_sent_at: '2026-12-10T00:00:00Z', contact_email: 'sal@example.test' }),
];

/**
 * A database with real transactions: every connection works on its own copy from BEGIN and publishes it on
 * COMMIT; ROLLBACK (or a connection that ends without COMMIT) discards it.
 */
const fakeDb = ({
  check = { status: 'needs_review', check_stage: 'review' },
  routingWrites = true,
  draft = null,
  payeeRows = payees(),
  endorsementRows = endorsements(),
  failFirstCommit = false,
} = {}) => {
  let commitFails = failFirstCommit;
  let state = {
    check: {
      id: CHECK_ID, tenant_id: TENANT, uploaded_by: APP_ID, claim_id: null, deposited_at: null,
      external_origin: null, amount: '1234.56', carrier_name: 'Acme Mutual', check_number: '1001', ...check,
    },
    payees: payeeRows,
    endorsements: endorsementRows,
    draft,
    requests: [],
  };
  const log = [];
  const clone = (value) => structuredClone(value);
  let connections = 0;
  const createClient = () => {
    const conn = ++connections;
    let tx = null;
    const run = (sql, params) => {
      const s = String(sql).replace(/\s+/g, ' ').trim();
      log.push({ conn, sql: s, params });
      if (s === 'BEGIN') { tx = clone(state); return { rows: [] }; }
      if (s === 'COMMIT') {
        if (commitFails) { commitFails = false; throw new Error('could not serialize access'); }
        state = tx; tx = null; return { rows: [] };
      }
      if (s === 'ROLLBACK') { tx = null; return { rows: [] }; }
      if (/^(SET TRANSACTION|SAVEPOINT|RELEASE SAVEPOINT|ROLLBACK TO SAVEPOINT)/.test(s)) return { rows: [] };
      const db = tx || state;
      if (s.startsWith('SELECT set_config')) return { rows: [{ set_config: params[1] }] };
      if (sql === LOOKUP_MAPPING_SQL) {
        return { rows: [{ application_user_id: APP_ID, cognito_sub: COGNITO_SUB, email: 'tester@example.test', status: 'active' }] };
      }
      if (sql === TENANT_MEMBER_SQL) return { rows: [{ '?column?': 1 }] };
      if (sql === LOSS_DRAFT_TENANT_SQL) return { rows: [{ tenant_id: TENANT }] };
      if (sql === ENDORSED_BACK_IMAGE_SQL) return { rows: [{ '?column?': 1 }] };
      if (s.includes('aws_can_write_tenant')) return { rows: [{ ok: true }] };
      // Routing.
      if (/^SELECT id, tenant_id, uploaded_by, status/.test(s)) return { rows: [clone(db.check)] };
      if (/FROM public\.homeowner_ledger_check_uploads/.test(s)) return { rows: [] };
      if (/^UPDATE public\.check_intake_items SET status = \$2::text, check_stage = \$3::check_stage/.test(s)) {
        if (!routingWrites) return { rows: [] };
        Object.assign(db.check, { status: params[1], check_stage: params[2] });
        return { rows: [clone(db.check)] };
      }
      if (/^SELECT \* FROM public\.loss_draft_tracking WHERE id = \$1::uuid FOR UPDATE/.test(s)) {
        return { rows: db.draft ? [clone(db.draft)] : [] };
      }
      if (/^UPDATE public\.check_intake_items SET status = 'endorsements_in_progress', check_stage = 'endorsing'/.test(s)) {
        Object.assign(db.check, { status: 'endorsements_in_progress', check_stage: 'endorsing' });
        return { rows: [{ id: CHECK_ID }] };
      }
      // First-email plan and re-check.
      if (sql === FIRST_EMAIL_LOSS_DRAFT_CHECK_SQL) return { rows: db.draft ? [{ check_intake_item_id: CHECK_ID }] : [] };
      if (sql === FIRST_EMAIL_CHECK_SQL) return { rows: [clone(db.check)] };
      if (sql === FIRST_EMAIL_PAYEES_SQL) return { rows: clone(db.payees) };
      if (sql === FIRST_EMAIL_ENDORSEMENTS_SQL) return { rows: clone(db.endorsements) };
      if (/FROM public\.check_endorsements WHERE id = \$1::uuid (FOR UPDATE|LIMIT 1)/.test(s)) {
        return { rows: db.endorsements.filter((row) => row.id === params[0]).map(clone) };
      }
      if (/FROM public\.check_payees WHERE id = \$1::uuid (FOR UPDATE|LIMIT 1)/.test(s)) {
        return { rows: db.payees.filter((row) => row.id === params[0]).map(clone) };
      }
      if (/FROM public\.check_endorsements WHERE payee_id = \$1::uuid/.test(s)) {
        return { rows: db.endorsements.filter((row) => row.payee_id === params[0]).map(clone) };
      }
      // send_endorsement_request.
      if (/^INSERT INTO public\.check_endorsements/.test(s)) {
        const row = endorsement(randomUUID(), params[2], params[3], {
          payee_type: params[4], status: params[5], contact_email: params[7], token: null,
        });
        db.endorsements.push(row);
        return { rows: [clone(row)] };
      }
      if (/^SELECT id, tenant_id, claim_id, carrier_name/.test(s)) return { rows: [clone(db.check)] };
      if (/^UPDATE public\.check_endorsements SET token = \$2/.test(s)) {
        const row = db.endorsements.find((r) => r.id === params[0]);
        if (row) row.token = params[1];
        return { rows: [], rowCount: row ? 1 : 0 };
      }
      if (/^UPDATE public\.check_endorsements SET status = 'sent'/.test(s)) {
        const row = db.endorsements.find((r) => r.id === params[0]);
        if (!row) return { rows: [], rowCount: 0 };
        Object.assign(row, { status: 'sent', request_sent_at: '2026-12-18T12:00:00Z', contact_email: params[1] });
        return { rows: [{ id: row.id, status: 'sent', request_sent_at: row.request_sent_at }], rowCount: 1 };
      }
      if (/^INSERT INTO public\.endorsement_requests/.test(s)) {
        db.requests.push({ endorsementId: params[0], delivery: s.includes("'failed'") ? 'failed' : params[4] });
        return { rows: [], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    };
    return {
      connect: async () => {},
      end: async () => { tx = null; },
      query: async (sql, params = []) => run(sql, params),
    };
  };
  return { createClient, log, get state() { return state; } };
};

const run = async (db, { failFor = [], path = 'transition' } = {}) => {
  const mails = [];
  const deps = {
    forceEnabled: true,
    forceWorkflow: true,
    loadDatabaseCredentials: async () => ({ username: 'u', password: 'unit-test-only', host: 'db.example.internal', database: 'd' }),
    createClient: db.createClient,
    enforceLoginMfa: async () => null,
    sendViaSesOrSink: async (message) => {
      mails.push(message);
      if (failFor.includes(message.to)) throw new Error('provider rejected the message');
      return { mode: 'sink' };
    },
  };
  const result = path === 'transition'
    ? await handleCheckTransition(event('/workflow/transition', { check_id: CHECK_ID, p_deposit_path: 'endorsements_in_progress' }), deps)
    : await handleSafeWriteRpc(event('/data/rpc', {
      name: 'loss_draft_action',
      args: { p_loss_draft_id: DRAFT_ID, p_action: 'send_for_endorsements', p_actor_id: APP_ID },
    }), deps);
  // The signing requests only: contractor copies carry no link and are a notice, not a first request.
  const requests = mails.filter((m) => /\/endorse\?token=/.test(String(m.text || ''))).map((m) => m.to);
  return { result, mails, requests };
};

const commitsBefore = (log, predicate) => {
  const first = log.findIndex(predicate);
  return first === -1 ? null : log.slice(0, first).some((q) => q.sql === 'COMMIT');
};

test('plan: only never-sent, non-mortgage payees with an email get a first request', () => {
  const plan = planFirstEndorsementEmails(payees(), endorsements());
  // Pat has no record yet (sent by payee id, as the website does); Ray is a contractor payee.
  assert.deepEqual(plan.send, [{ payeeId: P(1) }, { payeeId: P(7) }]);
  // Sue signed and Will waived; Sal was already sent; the bank is a mortgage company; Sam and Nobody have
  // no address on file.
  assert.deepEqual(plan.skipped, { signed: 2, already_sent: 1, mortgage_company: 1, no_email: 2 });
});

test('plan: a record with no email of its own uses the payee\'s address; no address at all is skipped', () => {
  const rows = payees();
  rows[1].contact_email = 'sam@example.test';
  const plan = planFirstEndorsementEmails(rows, endorsements());
  assert.deepEqual(plan.send.find((t) => t.endorsementId === E(2)), { endorsementId: E(2), email: 'sam@example.test' });
  const none = planFirstEndorsementEmails([payees()[7]], []);
  assert.deepEqual(none.send, []);
  assert.equal(none.skipped.no_email, 1);
});

test('plan: a record matched by name (no payee id) is sent by its own id, never twice', () => {
  const plan = planFirstEndorsementEmails([payees()[0]], [endorsement(E(1), null, ' pat  insured ', { contact_email: 'pat@example.test' })]);
  assert.deepEqual(plan.send, [{ endorsementId: E(1) }]);
});

test('the mortgage-company rule is the one the Resend button uses (planEndorsementResend)', () => {
  for (const type of ['mortgage_company', ' Mortgage_Company ', 'MORTGAGE_COMPANY']) {
    const row = { status: 'sent', payee_type: type, request_sent_at: '2026-12-01', contact_email: 'a@example.test' };
    assert.equal(planEndorsementResend([row]).skipped[0]?.reason, 'mortgage_company', type);
    assert.equal(firstEndorsementEmailSkipReason({ ...row, status: 'pending', request_sent_at: null }), 'mortgage_company', type);
  }
  for (const status of ['signed', 'waived', 'rejected', 'declined', 'completed']) {
    assert.equal(firstEndorsementEmailSkipReason({ status, contact_email: 'a@example.test' }), 'signed', status);
  }
  assert.equal(firstEndorsementEmailSkipReason({ status: 'pending', contact_email: 'a@example.test' }), null);
});

test('Review "Endorsing": the first requests go out after the move commits, one transaction each', async () => {
  const db = fakeDb();
  const { result, requests } = await run(db);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.data.check_stage, 'endorsing');
  assert.equal(result.data.new_stage, 'endorsing');
  assert.deepEqual(result.data.first_endorsement_emails, {
    sent: 2, failed: 0, skipped: { signed: 2, already_sent: 1, mortgage_company: 1, no_email: 2 }, status: 'done',
  });
  assert.deepEqual(requests.sort(), ['pat@example.test', 'ray@example.test']);
  // The routing committed before the first email's transaction began.
  assert.equal(commitsBefore(db.log, (q) => q.sql.startsWith('SELECT id, check_id, payee_name')), true);
  const committed = db.state;
  assert.equal(committed.check.status, 'endorsements_in_progress');
  const sent = committed.endorsements.filter((row) => row.status === 'sent' && row.request_sent_at === '2026-12-18T12:00:00Z');
  assert.equal(sent.length, 2);
  assert.equal(committed.requests.length, 2);
  // Counts only: no address, name or token in the report.
  assert.doesNotMatch(JSON.stringify(result.data.first_endorsement_emails), /@|tok-|Pat|Ray/);
});

test('a failed email is counted, rolled back on its own, and never undoes the move or the other emails', async () => {
  const rows = payees();
  rows[1].contact_email = 'sam@example.test';
  const db = fakeDb({ payeeRows: rows });
  const { result, requests } = await run(db, { failFor: ['pat@example.test'] });
  assert.equal(result.ok, true);
  assert.equal(result.data.check_stage, 'endorsing');
  assert.equal(result.data.first_endorsement_emails.sent, 2);
  assert.equal(result.data.first_endorsement_emails.failed, 1);
  assert.ok(requests.includes('pat@example.test'), 'the failed one was tried');
  const committed = db.state;
  assert.equal(committed.check.status, 'endorsements_in_progress', 'still in Endorsing');
  assert.equal(committed.check.check_stage, 'endorsing');
  const pat = committed.endorsements.filter((row) => row.payee_id === P(1));
  assert.equal(pat.length, 0, 'the failed send\'s transaction (its new record) was rolled back');
  assert.equal(committed.endorsements.find((row) => row.id === E(2)).status, 'sent');
});

test('a move that does not commit sends nothing', async () => {
  const db = fakeDb({ routingWrites: false });
  const { result, mails } = await run(db);
  assert.equal(result.ok, false);
  assert.equal(result.error, 'rls_denied');
  assert.equal(result.data?.first_endorsement_emails, undefined);
  assert.equal(mails.length, 0);
  assert.equal(db.log.some((q) => q.sql.startsWith('SELECT id, check_id, payee_name')), false, 'the plan is not even read');
});

test('a move whose commit fails sends nothing', async () => {
  const db = fakeDb({ failFirstCommit: true });
  const { result, mails } = await run(db);
  assert.equal(result.ok, false);
  assert.equal(result.error, 'transaction_not_committed');
  assert.equal(mails.length, 0);
  assert.equal(db.state.check.status, 'needs_review', 'the move was rolled back');
  assert.equal(db.log.some((q) => q.sql.startsWith('SELECT id, check_id, payee_name')), false);
});

test('a second routing finds every request already sent and sends nothing more', async () => {
  const db = fakeDb();
  await run(db);
  db.state.check.status = 'needs_review';
  db.state.check.check_stage = 'review';
  const again = await run(db);
  assert.equal(again.result.ok, true);
  assert.equal(again.result.data.first_endorsement_emails.sent, 0);
  assert.equal(again.result.data.first_endorsement_emails.skipped.already_sent, 3);
  assert.equal(again.mails.length, 0);
});

test('loss draft "Send for Endorsements": the check moves, then its first requests go out', async () => {
  const draft = { id: DRAFT_ID, check_intake_item_id: CHECK_ID, escrow_status: 'check_received_back', monitoring_type: 'not_monitored' };
  const db = fakeDb({ check: { status: 'loss_draft_required', check_stage: 'loss_draft' }, draft });
  const { result, requests } = await run(db, { path: 'rpc' });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(db.state.check.status, 'endorsements_in_progress');
  assert.equal(result.data.first_endorsement_emails.sent, 2);
  assert.equal(result.data.first_endorsement_emails.skipped.mortgage_company, 1);
  assert.ok(!requests.includes('desk@bank.example.test'));
  assert.equal(commitsBefore(db.log, (q) => q.sql.startsWith('SELECT check_intake_item_id FROM public.loss_draft_tracking')), true);
});

test('loss draft: a refused send to Endorsing (monitored) sends nothing', async () => {
  const draft = { id: DRAFT_ID, check_intake_item_id: CHECK_ID, escrow_status: 'escrowed', monitoring_type: 'monitored' };
  const db = fakeDb({ check: { status: 'loss_draft_required', check_stage: 'loss_draft' }, draft });
  const { result, mails } = await run(db, { path: 'rpc' });
  assert.equal(result.ok, false);
  assert.equal(result.error, 'monitored_no_endorsing');
  assert.equal(mails.length, 0);
});

test('loss draft: a check that was already deposited did not move and gets no email', async () => {
  const draft = { id: DRAFT_ID, check_intake_item_id: CHECK_ID, escrow_status: 'check_received_back', monitoring_type: 'not_monitored' };
  const db = fakeDb({ check: { status: 'deposited', check_stage: 'deposited', deposited_at: '2026-12-01T00:00:00Z' }, draft });
  // The fake moves the check whatever deposited_at says; the plan still refuses a deposited check.
  const { result, mails } = await run(db, { path: 'rpc' });
  assert.equal(result.ok, true);
  assert.equal(result.data.first_endorsement_emails.status, 'not_in_endorsing');
  assert.equal(mails.length, 0);
});

test('the website shows the counts in one small toast', () => {
  assert.equal(describeFirstEndorsementEmails(undefined), null);
  assert.equal(describeFirstEndorsementEmails({ sent: 0, failed: 0, skipped: { mortgage_company: 1 }, status: 'done' }), null);
  assert.deepEqual(describeFirstEndorsementEmails({ sent: 2, failed: 0, skipped: {}, status: 'done' }), { title: 'Signing emails sent: 2' });
  assert.deepEqual(describeFirstEndorsementEmails({ sent: 1, failed: 1, skipped: { no_email: 2 }, status: 'done' }), {
    title: 'Signing emails sent: 1',
    description: '1 failed (open the check to send it) · 2 with no email on file',
    variant: 'destructive',
  });
  assert.equal(describeFirstEndorsementEmails({ status: 'failed' }).variant, 'destructive');
  const review = readFileSync(new URL('../../src/components/check-review/CheckReviewConsole.tsx', import.meta.url), 'utf8');
  const lossDraft = readFileSync(new URL('../../src/components/loss-draft/detail/LossDraftActionsTab.tsx', import.meta.url), 'utf8');
  assert.match(review, /describeFirstEndorsementEmails\(data\?\.first_endorsement_emails\)/);
  assert.match(lossDraft, /describeFirstEndorsementEmails\(\(data as \{ first_endorsement_emails\?: unknown \} \| null\)\?\.first_endorsement_emails\)/);
});
