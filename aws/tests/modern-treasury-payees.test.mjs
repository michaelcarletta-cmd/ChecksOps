/**
 * Payee set-up through the plug: ChecksOps' real /pay-setup handlers, with the pretend database of
 * moov-payees.test.mjs, against a pretend Modern Treasury.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { createModernTreasuryClient } from '../functions/api/providers/modern-treasury/client.mjs';
import { createMoovAdapter, moovAccountEventFrom } from '../functions/api/providers/modern-treasury/moov-adapter.mjs';
import { MoovError, moovFetch, withMoovContext } from '../functions/api/providers/parity/moov-client.mjs';
import { borrowMoovTestSetup, pretendModernTreasury } from './helpers/modern-treasury-fake.mjs';

const x = await borrowMoovTestSetup('moov-payees.test.mjs', {}, [
  'makeHarness', 'withEnv', 'captureConsole', 'noSecretsIn', 'STAGING', 'USERS', 'TENANT', 'INDIVIDUAL', 'BANK', 'ADDRESS', 'SSN', 'EIN', 'DOB', 'PAYEE_IP',
]);

/** Runs the steps with the adapter in Moov's place, and checks that no private number was saved or logged. */
async function withPayee({ termsShown = true, type = 'individual' }, steps) {
  const mt = pretendModernTreasury();
  const client = createModernTreasuryClient({
    organizationId: 'org', apiKey: 'key', testAccountId: mt.wallet('90000000-0000-4000-8000-000000000001', 0).id, fetchImpl: mt.fetchImpl,
    env: { AWS_MODERN_TREASURY_SANDBOX_ENABLED: 'true', CHECKSOPS_ENV: 'staging' },
  });
  const impl = createMoovAdapter({ client, bankPulls: false, termsShown, verificationAccountId: mt.store.internal_accounts[0].id });
  await x.withEnv(x.STAGING, async () => {
    const h = x.makeHarness();
    h.deps.fetchImpl = impl;
    const { lines } = await x.captureConsole(async () => {
      const created = await h.call('moov-recipient-create', {
        tenant_id: x.TENANT, name: type === 'business' ? 'Acme Roofing LLC' : 'Hannah Owner', email: 'payee@example.com', recipient_type: type,
      }, x.USERS.owner);
      assert.equal(created.ok, true, JSON.stringify(created));
      const token = h.tokenFromEmail();
      const accountId = created.recipient.provider_account_id;
      await steps({
        mt, client, h, accountId, recipientId: created.recipient.id,
        step: async (name, body = {}) => {
          const result = await h.call(`moov-recipient-${name}`, { token, ...body });
          x.noSecretsIn(name, JSON.stringify(result));
          return result;
        },
        identity: () => mt.store.legal_entities.find((e) => e.external_id === created.recipient.id),
        saved: () => h.db.state.recipients[0],
        call: (path, opts = {}) => withMoovContext({ environment: 'sandbox', sandboxPublicKey: 'a', sandboxSecretKey: 'b', fetchImpl: impl },
          () => moovFetch(path, { scopes: ['/x'], ...opts })),
      });
    });
    x.noSecretsIn('database', h.db.state.params.join('\n'));
    x.noSecretsIn('logs', lines.join('\n'));
  });
}
const submissions = (mt) => mt.calls.filter((c) => c.method === 'PATCH' && c.body?.status === 'pending').length;

test('real payee code: a person is paid only after terms, identity, bank and approval', () => withPayee({}, async (p) => {
  const first = await p.step('session');
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.equal(first.onboarding.terms_accepted, false);
  assert.equal(first.onboarding.tos_requirement_outstanding, true);
  assert.deepEqual(first.onboarding.identity_requirements_outstanding, ['individual.mobile', 'individual.address', 'individual.birthdate', 'individual.ssn']);
  assert.equal(p.identity().status, 'draft');

  const terms = await p.step('tos-accept', { accepted: true });
  assert.equal(terms.ok, true, JSON.stringify(terms));
  assert.equal(p.identity().terms_of_use.ip_address, x.PAYEE_IP);
  assert.equal(submissions(p.mt), 0);

  const identity = await p.step('kyc-update', x.INDIVIDUAL);
  assert.equal(identity.ok, true, JSON.stringify(identity));
  assert.deepEqual(p.mt.numbersOf(p.identity().id).map((i) => [i.id_type, i.id_number]), [['us_ssn', x.SSN]]);
  assert.deepEqual([p.identity().date_of_birth, p.identity().status, submissions(p.mt)], [x.DOB, 'pending', 1]);

  const bank = await p.step('bank-add', x.BANK);
  assert.equal(bank.ok, true, JSON.stringify(bank));
  assert.equal((await p.step('bank-verify', { action: 'initiate' })).initiated, true);
  // The page still sends Moov's 4-digit code; two amounts are needed here.
  assert.equal((await p.step('bank-verify', { action: 'confirm', code: '1234' })).error, 'invalid_code');
  await p.call(`/accounts/${p.accountId}/bank-accounts/${p.saved().provider_bank_account_id}/verify`, { method: 'PUT', body: { amounts: [12, 34] } });

  const waiting = await p.step('session');
  assert.deepEqual([waiting.onboarding.complete, waiting.onboarding.status], [false, 'pending_review']);
  p.identity().status = 'active';
  assert.equal((await p.step('session')).onboarding.complete, true);
  assert.ok(p.saved().verified_at);
}));

test("a payee who agreed to Moov's terms has not agreed to Modern Treasury's", () => withPayee({ termsShown: false }, async (p) => {
  const refused = await p.step('tos-accept', { accepted: true });
  assert.notEqual(refused.ok, true);
  assert.ok(!p.saved().tos_accepted_at);
  assert.equal(p.identity().terms_of_use, null);
  assert.equal((await p.step('kyc-update', x.INDIVIDUAL)).ok, true);
  assert.equal(p.identity().status, 'draft');
}));

test('a refused or paused payee is never payable', () => withPayee({}, async (p) => {
  await p.step('tos-accept', { accepted: true });
  await p.step('kyc-update', x.INDIVIDUAL);
  for (const status of ['denied', 'suspended']) {
    p.identity().status = status;
    assert.equal((await p.step('session')).onboarding.status, 'failed', status);
    assert.ok(!p.saved().verified_at);
  }
}));

test('a payee whose number is already in use is told which box to check, and is not sent for review', () => withPayee({}, async (p) => {
  const other = await p.client.post('/api/legal_entities', {
    legal_entity_type: 'individual', external_id: 'someone-else', identifications: [{ id_type: 'us_ssn', id_number: x.SSN }],
  }, p.accountId);
  p.mt.store.legal_entities.find((e) => e.id === other.id).status = 'active';
  await p.step('tos-accept', { accepted: true });
  const result = await p.step('kyc-update', x.INDIVIDUAL);
  assert.notEqual(result.ok, true);
  assert.deepEqual([result.error, result.rejected_fields], ['provider_rejected', ['individual.ssn']]);
  assert.equal(p.identity().status, 'draft');
  // The right number afterwards replaces the wrong one.
  assert.equal((await p.step('kyc-update', { ...x.INDIVIDUAL, ssn: '274449876' })).ok, true);
  assert.deepEqual([p.identity().status, p.mt.numbersOf(p.identity().id).map((i) => i.id_number)], ['pending', ['274449876']]);
}));

test('sending the same details again after review began is fine; changing them is refused', () => withPayee({}, async (p) => {
  await p.step('tos-accept', { accepted: true });
  await p.step('kyc-update', x.INDIVIDUAL);
  assert.equal((await p.step('kyc-update', x.INDIVIDUAL)).ok, true);
  assert.notEqual((await p.step('kyc-update', { ...x.INDIVIDUAL, last_name: 'Other' })).ok, true);
  assert.deepEqual([p.identity().last_name, submissions(p.mt)], ['Owner', 1]);
}));

test('a payee business and its owner are saved, and wait for what the page does not ask', () => withPayee({ type: 'business' }, async (p) => {
  await p.step('tos-accept', { accepted: true });
  const body = {
    business: { legal_name: 'Acme Roofing LLC', type: 'llc', ein: x.EIN, phone: '5125550199', website: 'acme.test', description: 'Roofing', address: x.ADDRESS },
    representatives: [{
      first_name: 'Rita', last_name: 'Roof', dob: x.DOB, ssn: x.SSN, address: x.ADDRESS, ownership_pct: 100, is_owner: true, is_controller: true, title: 'CEO', email: 'r@acme.test',
    }],
  };
  for (let i = 0; i < 2; i += 1) {
    const saved = await p.step('kyc-update', body);
    assert.equal(saved.ok, true, JSON.stringify(saved));
  }
  assert.equal(p.mt.store.legal_entity_associations.filter((l) => !l.discarded_at).length, 1);
  assert.equal(p.identity().status, 'draft');
  const [transfers, ...others] = await p.call(`/accounts/${p.accountId}/capabilities`);
  assert.deepEqual([transfers.capability, others.length], ['transfers', 0]);
  assert.deepEqual(transfers.requirements.currentlyDue, [
    'business.industry', 'business.date_formed', 'business.intended_use', 'underwriting.monthly_volume', 'document.proof_of_address',
  ]);
}));

test('the review result finds the payee; a payee cannot hold a wallet', () => withPayee({}, async (p) => {
  const event = { ok: true, deliveryId: 'd1', resource: { kind: 'legal_entity', id: p.identity().id } };
  assert.equal((await moovAccountEventFrom(event, p.client)).accountID, p.accountId);
  p.identity().status = 'active';
  await assert.rejects(p.call(`/accounts/${p.accountId}/wallets`, { method: 'POST', body: { name: 'x' } }), (e) => e instanceof MoovError && e.status === 422);
}));

test('real disconnect code removes the payee and its bank; a company account cannot be removed', () => withPayee({}, async (p) => {
  await p.step('tos-accept', { accepted: true });
  await p.step('kyc-update', x.INDIVIDUAL);
  await p.step('bank-add', x.BANK);
  const gone = await p.h.call('moov-recipient-disconnect', { tenant_id: x.TENANT, recipient_id: p.recipientId }, x.USERS.owner);
  assert.deepEqual(gone.provider, { attempted: true, banks_disabled: 1, bank_errors: 0, account_disconnected: true });
  assert.ok(p.mt.store.counterparties[0].discarded_at);
  const company = p.mt.party('Freedom', x.TENANT, { checksops_tenant_id: x.TENANT });
  await assert.rejects(p.call(`/accounts/${company.id}`, { method: 'DELETE' }), (e) => e instanceof MoovError && e.status === 422);
  assert.equal(company.discarded_at, null);
}));
