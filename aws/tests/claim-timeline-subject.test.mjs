/**
 * The claim timeline invite subject (owner 2026-12-07): "Freedom Adjustment has shared your Claim Check Timeline for your
 * claim with State Farm", specific to the tenant name, their client name and the insurance company. The tenant's
 * Send timeline button (homeowner-ledger-send) reads the tenant's name and the claim's insurer for each email.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { CLAIM_TIMELINE_SUBJECT_SQL, PRE_CLAIM_SUBJECT_SQL, claimTimelineSubject, runHomeownerLedgerSend } from '../functions/api/homeowner.mjs';

const TENANT = '11111111-1111-4111-8111-111111111111';
const CLAIM = '33333333-3333-4333-8333-333333333333';
const USER = '44444444-4444-4444-8444-444444444444';

test('tenant, insurer and client, in the owner\'s words; plain fallbacks', () => {
  assert.equal(
    claimTimelineSubject({ tenantName: 'Freedom Adjustment', carrier: 'State Farm', clientName: 'Jane Smith' }),
    'Freedom Adjustment has shared your Claim Check Timeline for your claim with State Farm - Jane Smith',
  );
  assert.equal(claimTimelineSubject({ tenantName: 'Freedom Adjustment', carrier: 'Unknown' }), 'Freedom Adjustment has shared your Claim Check Timeline for your claim');
  assert.equal(claimTimelineSubject({}), 'ChecksOps has shared your Claim Check Timeline for your claim');
  assert.equal(claimTimelineSubject({ tenantName: ' Freedom  Adjustment ', clientName: 'Jane Smith', preClaim: true }), 'Freedom Adjustment - Send us your insurance check - Jane Smith');
});

const fakeClient = ({ tenantName, carrier }) => {
  const queries = [];
  return {
    queries,
    async query(sql, params = []) {
      const text = String(sql);
      queries.push({ text, params });
      if (text === CLAIM_TIMELINE_SUBJECT_SQL || text === PRE_CLAIM_SUBJECT_SQL) return { rows: [{ tenant_name: tenantName, carrier: text === PRE_CLAIM_SUBJECT_SQL ? null : carrier }] };
      if (text.includes('FROM public.tenant_users')) return { rows: [{ '?column?': 1 }] };
      if (text.includes('FROM public.claims c')) return { rows: [{ '?column?': 1 }] };
      if (text.includes('INSERT INTO public.homeowner_ledger_tokens')) return { rows: [{ id: 't1', token: 'tok' }] };
      return { rows: [] };
    },
  };
};

test('the send reads this tenant\'s name and this claim\'s insurer for each email', async () => {
  for (const [tenantName, carrier] of [['Freedom Adjustment', 'State Farm'], ['Condition One', 'Allstate']]) {
    const sent = [];
    const c = fakeClient({ tenantName, carrier });
    const out = await runHomeownerLedgerSend({
      client: c, mapping: { application_user_id: USER }, spoof: {}, send: async (m) => { sent.push(m); return { ok: true }; },
      body: { homeowner_email: 'home@example.com', homeowner_name: 'Jane Smith', tenant_id: TENANT, claim_id: CLAIM, rotate: true },
    });
    assert.equal(out.ok, true, JSON.stringify(out));
    assert.equal(sent.length, 1);
    assert.equal(sent[0].subject, `${tenantName} has shared your Claim Check Timeline for your claim with ${carrier} - Jane Smith`);
    assert.deepEqual(c.queries.find((q) => q.text === CLAIM_TIMELINE_SUBJECT_SQL).params, [TENANT, CLAIM]);
  }
  const sent = [];
  const c = fakeClient({ tenantName: 'Freedom Adjustment' });
  await runHomeownerLedgerSend({
    client: c, mapping: { application_user_id: USER }, spoof: {}, send: async (m) => { sent.push(m); return { ok: true }; },
    body: { homeowner_email: 'home@example.com', homeowner_name: 'Jane Smith', tenant_id: TENANT, claim_id: null, is_pre_claim: true, rotate: true },
  });
  assert.equal(sent[0].subject, 'Freedom Adjustment - Send us your insurance check - Jane Smith');
  assert.ok(!c.queries.some((q) => q.text === CLAIM_TIMELINE_SUBJECT_SQL));
});

test('the subject SQL reads the tenant by id and the claim\'s insurer, else its latest check carrier of this tenant', () => {
  assert.match(CLAIM_TIMELINE_SUBJECT_SQL, /FROM public\.tenants t\s+WHERE t\.id = \$1::uuid$/);
  assert.match(CLAIM_TIMELINE_SUBJECT_SQL, /NULLIF\(trim\(c\.insurance_company\), ''\)/);
  assert.match(CLAIM_TIMELINE_SUBJECT_SQL, /ci\.claim_id = c\.id AND ci\.tenant_id = t\.id/);
  assert.match(CLAIM_TIMELINE_SUBJECT_SQL, /FROM public\.claims c WHERE c\.id = \$2::uuid/);
});

test('a failed subject read rolls back to its savepoint and the email still goes with the plain subject', async () => {
  const sent = [];
  const queries = [];
  const c = {
    async query(sql) {
      const text = String(sql);
      queries.push(text);
      if (text === CLAIM_TIMELINE_SUBJECT_SQL) throw Object.assign(new Error('boom'), { code: '42501' });
      if (text.includes('FROM public.tenant_users')) return { rows: [{ '?column?': 1 }] };
      if (text.includes('FROM public.claims c')) return { rows: [{ '?column?': 1 }] };
      if (text.includes('INSERT INTO public.homeowner_ledger_tokens')) return { rows: [{ id: 't1', token: 'tok' }] };
      return { rows: [] };
    },
  };
  const out = await runHomeownerLedgerSend({
    client: c, mapping: { application_user_id: USER }, spoof: {}, send: async (m) => { sent.push(m); return { ok: true }; },
    body: { homeowner_email: 'home@example.com', homeowner_name: 'Jane Smith', tenant_id: TENANT, claim_id: CLAIM, rotate: true },
  });
  assert.equal(out.ok, true);
  assert.equal(sent[0].subject, 'ChecksOps has shared your Claim Check Timeline for your claim - Jane Smith');
  assert.ok(queries.includes('ROLLBACK TO SAVEPOINT claim_timeline_subject'));
});
