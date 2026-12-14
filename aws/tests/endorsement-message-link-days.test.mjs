// SQL 194 (owner 2026-12-14): a check's own signing-link days ("Edit expiration days here") and the company's own words in
// the endorsement email ("IF an email needs to be edited, the users can edit them and resend sooner than 24 hours").
// No network and no database: a fake client answers the reads and records the writes check-endorsement.mjs makes.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  ENDORSEMENT_LINK_TTL_DAYS,
  ENDORSEMENT_MESSAGE_MAX_LENGTH,
  endorsementLinkDays,
  endorsementLinkExpiresAt,
  runAuthenticatedEndorsement,
} from '../functions/api/check-endorsement.mjs';
import { renderTransactionalTemplate } from '../functions/api/email-templates.mjs';

const TENANT = '11111111-1111-4111-8111-111111111111';
const CHECK_ID = '33333333-3333-4333-8333-333333333333';
const ENDORSE_ID = '44444444-4444-4444-8444-444444444444';
const USER_ID = '66666666-6666-4666-8666-666666666666';
const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse('2026-12-14T12:00:00.000Z');

const fakeDb = (row, { linkDays, sql194 = true } = {}) => {
  const writes = [];
  const client = {
    query: async (rawSql, params = []) => {
      const sql = String(rawSql).replace(/\s+/g, ' ').trim();
      if (/^(BEGIN|COMMIT|ROLLBACK|SET TRANSACTION|SAVEPOINT|RELEASE SAVEPOINT|ROLLBACK TO SAVEPOINT)/i.test(sql)) return { rows: [] };
      if (sql.startsWith('SELECT endorsement_link_days FROM public.check_intake_items')) {
        if (!sql194) throw new Error('column "endorsement_link_days" does not exist');
        return { rows: [{ endorsement_link_days: linkDays ?? null }] };
      }
      if (sql.startsWith('UPDATE public.check_endorsements SET email_message')) {
        if (!sql194) throw new Error('column "email_message" does not exist');
        writes.push({ email_message: params[1] });
        row.email_message = params[1];
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes('FROM public.check_endorsements WHERE id')) return { rows: row.id === params[0] ? [{ ...row }] : [] };
      if (sql.includes('FROM public.check_intake_items')) {
        return { rows: [{ id: CHECK_ID, tenant_id: TENANT, check_number: 'X-1', carrier_name: 'Carrier', amount: 100 }] };
      }
      if (sql.includes('aws_can_write_tenant')) return { rows: [{ ok: true }] };
      if (sql.startsWith('UPDATE public.check_endorsements SET token = $2, token_expires_at = $3::timestamptz')) {
        writes.push({ token_expires_at: params[2] });
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes("SET status = 'sent'")) return { rows: [{ id: row.id, status: 'sent' }], rowCount: 1 };
      return { rows: [], rowCount: 0 };
    },
  };
  return { client, writes };
};

const baseRow = (extra = {}) => ({
  id: ENDORSE_ID,
  check_id: CHECK_ID,
  tenant_id: TENANT,
  payee_id: null,
  payee_type: 'insured',
  payee_name: 'Jane Doe',
  contact_email: 'jane@example.com',
  status: 'pending',
  token: 'tok-1',
  token_expires_at: null,
  request_sent_at: null,
  ...extra,
});

const send = (client, body = {}) => {
  const mail = [];
  return runAuthenticatedEndorsement({
    client,
    mapping: { application_user_id: USER_ID },
    body: { action: 'send_endorsement_request', endorsementId: ENDORSE_ID, ...body },
    spoof: { ignored: true },
    event: { headers: {}, body: '{}', requestContext: { http: { method: 'POST', path: '/functions/v1/check-endorsement' } } },
    send: async (message) => { mail.push(message); return { ok: true }; },
    now: () => NOW,
  }).then((result) => ({ result, mail }));
};

test('link days: 1-365 from the check, anything else the standard 30', () => {
  assert.equal(ENDORSEMENT_LINK_TTL_DAYS, 30);
  for (const [value, days] of [[7, 7], [1, 1], [365, 365], [null, 30], [undefined, 30], [0, 30], [366, 30], [7.5, 30], ['7', 7], ['x', 30]]) {
    assert.equal(endorsementLinkDays(value), days, String(value));
  }
  assert.equal(endorsementLinkExpiresAt(NOW), new Date(NOW + 30 * DAY).toISOString());
  assert.equal(endorsementLinkExpiresAt(NOW, 7), new Date(NOW + 7 * DAY).toISOString());
});

test('a send stamps the check\'s own link days; without them, or before SQL 194, the 30 days', async () => {
  for (const [opts, days] of [[{ linkDays: 7 }, 7], [{ linkDays: null }, 30], [{ sql194: false }, 30]]) {
    const { client, writes } = fakeDb(baseRow(), opts);
    const { result } = await send(client);
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.deepEqual(writes.filter((w) => w.token_expires_at), [{ token_expires_at: new Date(NOW + days * DAY).toISOString() }], JSON.stringify(opts));
  }
});

test('an edited message is saved and goes in the email (escaped); a later send without one reuses it; empty clears it', async () => {
  const row = baseRow();
  const { client, writes } = fakeDb(row);
  const first = await send(client, { message: '  Please sign <today>.  ' });
  assert.equal(first.result.ok, true, JSON.stringify(first.result));
  assert.deepEqual(writes.filter((w) => 'email_message' in w), [{ email_message: 'Please sign <today>.' }]);
  assert.match(first.mail[0].html, /Please sign &lt;today&gt;\./);
  assert.doesNotMatch(first.mail[0].html, /<today>/);

  const again = await send(client);
  assert.match(again.mail[0].html, /Please sign &lt;today&gt;\./);
  assert.equal(writes.filter((w) => 'email_message' in w).length, 1, 'no body.message: nothing written');

  const cleared = await send(client, { message: '' });
  assert.deepEqual(writes.filter((w) => 'email_message' in w).at(-1), { email_message: null });
  assert.doesNotMatch(cleared.mail[0].html, /Message from/);
});

test('a message over 2000 characters or not text is refused before any write or email', async () => {
  assert.equal(ENDORSEMENT_MESSAGE_MAX_LENGTH, 2000);
  for (const [message, error] of [['x'.repeat(2001), 'message_too_long'], [42, 'invalid_message'], [{ a: 1 }, 'invalid_message']]) {
    const { client, writes } = fakeDb(baseRow());
    const { result, mail } = await send(client, { message });
    assert.equal(result.ok, false);
    assert.equal(result.statusCode, 400);
    assert.equal(result.error, error);
    assert.deepEqual(writes, []);
    assert.deepEqual(mail, []);
  }
});

test('before SQL 194 a message still goes in this email; only saving it is skipped', async () => {
  const { client, writes } = fakeDb(baseRow(), { sql194: false });
  const { result, mail } = await send(client, { message: 'Bank closes Friday.' });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(writes.filter((w) => 'email_message' in w).length, 0);
  assert.match(mail[0].html, /Bank closes Friday\./);
});

test('template: the message is its own paragraph after the first; none, none at all (no "null" text)', () => {
  const base = { payeeName: 'Jane', companyName: 'Alpha Roofing', checkNumber: '1', carrier: 'Carrier', url: 'https://example.test/endorse?token=t' };
  const withMessage = renderTransactionalTemplate('endorsement-request', { ...base, customMessage: 'Sign by Friday.' });
  assert.match(withMessage.text, /Message from .*: Sign by Friday\./);
  const without = renderTransactionalTemplate('endorsement-request', { ...base, customMessage: '   ' });
  assert.doesNotMatch(without.text, /Message from|null/);
});
