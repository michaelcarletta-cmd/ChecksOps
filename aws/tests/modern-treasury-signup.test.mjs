/**
 * Company sign-up through the plug: ChecksOps' real onboarding handlers, with the pretend database of
 * moov-onboarding.test.mjs, against a pretend Modern Treasury.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { businessFields, expectedVolume, missingForReview, moovCapabilities } from '../functions/api/providers/modern-treasury/business-signup.mjs';
import { TAX_NUMBER_REFUSED, refusedTaxNumber } from '../functions/api/providers/modern-treasury/business-signup.mjs';
import { moovRejectedFields } from '../functions/api/providers/onboarding/redact.mjs';
import { createModernTreasuryClient } from '../functions/api/providers/modern-treasury/client.mjs';
import { createMoovAdapter, moovAccountEventFrom } from '../functions/api/providers/modern-treasury/moov-adapter.mjs';
import { onboardingStatusFromMoov } from '../functions/api/providers/onboarding/handlers.mjs';
import { MoovError, moovFetch, resetMoovTokenCache, withMoovContext } from '../functions/api/providers/parity/moov-client.mjs';
import { borrowMoovTestSetup, pretendModernTreasury } from './helpers/modern-treasury-fake.mjs';

const TENANT = '2eff5f1a-929d-4ce3-9a8b-cd96b98df42a';
const x = await borrowMoovTestSetup('moov-onboarding.test.mjs', {}, [
  'makeDb', 'run', 'withEnv', 'BASE_ENV', 'USERS', 'BUSINESS', 'REP', 'UNDERWRITING', 'saveBody', 'captureConsole', 'allPersisted',
  'SSN', 'SSN_DASHED', 'EIN', 'jwtEvent', 'handleProviderRequest', 'sandboxCreds',
]);

function setup({ termsShown = false } = {}) {
  resetMoovTokenCache();
  const mt = pretendModernTreasury();
  const client = createModernTreasuryClient({
    organizationId: 'org', apiKey: 'key', testAccountId: mt.wallet('90000000-0000-4000-8000-000000000001', 0).id, fetchImpl: mt.fetchImpl,
    env: { AWS_MODERN_TREASURY_SANDBOX_ENABLED: 'true', CHECKSOPS_ENV: 'staging' },
  });
  const impl = createMoovAdapter({ client, bankPulls: false, termsShown });
  const db = x.makeDb();
  const run = (name, body, user = x.USERS.owner) => x.run(name, { tenant_id: TENANT, ...body }, user, { db, fetch: { fetchImpl: impl } });
  /** The same, with the address header the real gateway adds. */
  const runFrom = (ip, name, body) => {
    const event = x.jwtEvent(name, { tenant_id: TENANT, ...body }, x.USERS.owner);
    event.headers['x-forwarded-for'] = ip;
    return x.handleProviderRequest(event, `/functions/v1/${name}`, 'POST', {
      loadDatabaseCredentials: async () => ({ host: 'localhost', username: 'checksops', password: 'x', database: 'checksops' }),
      createClient: () => db.create(), loadSandboxCredentials: x.sandboxCreds, fetchImpl: impl,
    });
  };
  const call = (path, opts = {}) => withMoovContext({ environment: 'sandbox', sandboxPublicKey: 'a', sandboxSecretKey: 'b', fetchImpl: impl },
    () => moovFetch(path, { scopes: ['/x'], ...opts }));
  const company = () => mt.store.legal_entities.find((e) => e.external_id === TENANT);
  const accountId = () => mt.store.counterparties[0].id;
  return { mt, client, db, run, runFrom, call, company, accountId };
}
const inSandbox = (fn) => x.withEnv(x.BASE_ENV, async () => (await x.captureConsole(fn)).result);
const writes = (mt, method, part) => mt.calls.filter((c) => c.method === method && c.path.includes(part));
const refusedWith = (status, code) => (e) => e instanceof MoovError && e.status === status && JSON.stringify(e.body ?? e.message).includes(code);
const proofOfAddress = () => {
  const form = new FormData();
  form.append('file', new Blob(['%PDF-1.4'], { type: 'application/pdf' }), 'bill.pdf');
  form.append('filePurpose', 'business_verification');
  form.append('metadata', JSON.stringify({ comment: 'checksops:proof_of_address:d1' }));
  return form;
};

test('a refused EIN or owner SSN is named the way the screens already read it, and nothing else is', () => {
  const refusal = (parameter, status = 422) => ({ status, parameter });
  const named = (error, kind) => moovRejectedFields({ status: 422, body: { error: TAX_NUMBER_REFUSED, ...refusedTaxNumber(error, kind) } });
  assert.deepEqual(named(refusal('identifications.0'), 'business'), ['profile.business.taxID']);
  assert.deepEqual(named(refusal('id_number'), 'individual'), ['individual.ssn']);
  assert.deepEqual(named(refusal('legal_entity_associations.0.child_legal_entity.identifications.0'), 'business'), ['governmentID.ssn']);
  assert.equal(refusedTaxNumber(refusal('addresses.0'), 'business'), null);
  assert.equal(refusedTaxNumber(refusal('identifications.0', 409), 'business'), null);
});

test('real save code: the company and its people are saved as a draft, and nothing goes for review', async () => {
  const s = setup();
  await inSandbox(async () => {
    const result = await s.run('moov-onboarding-save', x.saveBody());
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.moov_synced, true, JSON.stringify(result));
  });
  const company = s.company();
  assert.deepEqual([company.status, company.business_name, company.legal_structure], ['draft', 'Freedom Adjusting LLC', 'llc']);
  const numbers = (id) => s.mt.numbersOf(id).map((i) => [i.id_type, i.id_number]);
  assert.deepEqual(numbers(company.id), [['us_ein', x.EIN]]);
  assert.equal(company.addresses[0].region, 'TX');
  assert.equal(s.mt.store.counterparties[0].legal_entity_id, company.id);
  const [link] = s.mt.store.legal_entity_associations;
  assert.deepEqual([link.relationship_types, link.ownership_percentage, link.title], [['beneficial_owner', 'control_person'], 60, 'CEO']);
  const person = s.mt.store.legal_entities.find((e) => e.id === link.child_id);
  assert.deepEqual([person.first_name, person.date_of_birth, numbers(person.id)], ['Jane', '1980-04-15', [['us_ssn', x.SSN]]]);
  assert.equal(writes(s.mt, 'PATCH', '/legal_entities').some((c) => c.body.status), false);
});

test('SSN and EIN go to Modern Treasury only: never saved, logged or returned', async () => {
  const s = setup();
  await x.withEnv(x.BASE_ENV, async () => {
    const { result, lines } = await x.captureConsole(() => s.run('moov-onboarding-save', x.saveBody()));
    assert.equal(result.moov_synced, true);
    const read = await s.call(`/accounts/${s.accountId()}/representatives`);
    for (const seen of [x.allPersisted(s.db), lines.join('\n'), JSON.stringify(result), JSON.stringify(read)]) {
      for (const secret of [x.SSN, x.SSN_DASHED, x.EIN]) assert.equal(seen.includes(secret), false);
    }
  });
});

test('real save code: saving twice changes the same company and person, and never makes a second', async () => {
  const s = setup();
  await inSandbox(async () => {
    const first = await s.run('moov-onboarding-save', x.saveBody());
    const again = await s.run('moov-onboarding-save', {
      business: { ...x.BUSINESS, dba: 'Freedom Two' },
      representatives: [{ ...x.REP, id: first.representatives[0].id, ssn: undefined, title: 'President' }],
    });
    assert.equal(again.moov_synced, true, JSON.stringify(again));
  });
  assert.equal(s.mt.store.counterparties.length, 1);
  assert.equal(s.mt.store.legal_entities.length, 2);
  assert.deepEqual(s.company().doing_business_as_names, ['Freedom Two']);
  const links = s.mt.store.legal_entity_associations.filter((l) => !l.discarded_at);
  assert.deepEqual(links.map((l) => l.title), ['President']);
});

test('a create that stopped half way reuses the draft company', async () => {
  const s = setup();
  await s.client.post('/api/legal_entities', { legal_entity_type: 'business', status: 'draft', external_id: TENANT, business_name: 'Half' }, TENANT);
  await inSandbox(() => s.run('moov-onboarding-save', x.saveBody()));
  assert.equal(s.mt.store.legal_entities.filter((e) => e.external_id === TENANT).length, 1);
  assert.equal(s.company().business_name, 'Freedom Adjusting LLC');
});

test("Moov's terms never count as Modern Treasury's", async () => {
  const s = setup();
  await inSandbox(async () => {
    await s.run('moov-onboarding-save', x.saveBody());
    for (const body of [{ accepted: true }, { terms_of_service_token: 'a-real-moov-token' }]) {
      const result = await s.run('moov-tos-accept', body);
      assert.deepEqual([result.ok, result.statusCode, result.error], [false, 422, 'moov_rejected']);
    }
  });
  assert.equal(s.company().terms_of_use, null);
  assert.equal(s.db.state.accounts.some((a) => a.tos_accepted_at), false);
  // Even with the new terms on the screen, a Moov token is not an acceptance, and an IP address is needed.
  const shown = setup({ termsShown: true });
  await inSandbox(() => shown.run('moov-onboarding-save', x.saveBody()));
  const accept = (token, extraHeaders) => shown.call(`/accounts/${shown.accountId()}`, { method: 'PATCH', body: { termsOfService: { token } }, extraHeaders });
  await assert.rejects(accept('a-real-moov-token', { 'X-Forwarded-For': '203.0.113.7' }), refusedWith(422, 'terms_not_shown'));
  await assert.rejects(accept('modern-treasury-terms', {}), refusedWith(422, 'terms_need_an_ip_address'));
  assert.equal(shown.company().terms_of_use, null);
});

test('real accept code: with the new terms on the screen, the time and IP address are recorded', async () => {
  const s = setup({ termsShown: true });
  await inSandbox(async () => {
    await s.run('moov-onboarding-save', x.saveBody());
    const result = await s.runFrom('203.0.113.7, 10.0.0.1', 'moov-tos-accept', { accepted: true });
    assert.equal(result.ok, true, JSON.stringify(result));
  });
  assert.equal(s.company().terms_of_use.ip_address, '203.0.113.7');
  assert.equal(s.company().status, 'draft');
});

test('it goes for review once, only when the last missing answer arrives, and is then locked', async () => {
  const s = setup({ termsShown: true });
  const missing = async () => (await s.call(`/accounts/${s.accountId()}/capabilities`))[0].requirements?.currentlyDue ?? [];
  await inSandbox(async () => {
    await s.run('moov-onboarding-save', x.saveBody());
    // What ChecksOps does not collect today: industry comes from the list, the rest are new questions.
    assert.deepEqual(await missing(), [
      'business.industry', 'business.date_formed', 'business.intended_use', 'underwriting.monthly_volume', 'document.proof_of_address', 'terms_of_service',
    ]);
    const tooBig = await s.run('moov-underwriting', {
      action: 'save', answers: { ...x.UNDERWRITING, sendFunds: { ach: { estimatedActivity: { monthlyVolumeRange: 'over-5m' } } } },
    });
    assert.deepEqual([tooBig.ok, tooBig.statusCode], [false, 422], JSON.stringify(tooBig));
    const answers = await s.run('moov-underwriting', { action: 'save', answers: x.UNDERWRITING });
    assert.equal(answers.ok, true, JSON.stringify(answers));
    assert.equal(s.company().expected_activity_volume, 50_000);
    const read = await s.run('moov-underwriting', { action: 'get' });
    assert.deepEqual(read.underwriting, x.UNDERWRITING);
  });
  const id = s.accountId();
  await s.call(`/accounts/${id}`, { method: 'PATCH', body: { profile: { business: { industry: 'naics-524291', dateFormed: '2015-03-02', intendedUse: 'Paying claim money' } } } });
  await s.call(`/accounts/${id}/files`, { method: 'POST', formData: proofOfAddress() });
  assert.equal(s.mt.store.documents[0].documentable_id, s.company().id);
  assert.deepEqual(await missing(), ['terms_of_service']);
  assert.equal(s.company().status, 'draft');

  await s.call(`/accounts/${id}`, { method: 'PATCH', body: { termsOfService: { token: 'modern-treasury-terms' } }, extraHeaders: { 'X-Forwarded-For': '203.0.113.7' } });
  assert.equal(s.company().status, 'pending');
  assert.equal(s.company().terms_of_use.ip_address, '203.0.113.7');
  await s.call(`/accounts/${id}/capabilities`, { method: 'POST', body: { capabilities: ['transfers'] } });
  assert.equal(writes(s.mt, 'PATCH', '/legal_entities').filter((c) => c.body.status).length, 1);

  // ChecksOps' own save code meets the lock the way it meets Moov's, and changes nothing.
  await inSandbox(async () => {
    const later = await s.run('moov-onboarding-save', { business: { ...x.BUSINESS, legal_name: 'Someone Else LLC' } });
    assert.equal(later.moov_synced, true, JSON.stringify(later));
  });
  assert.equal(s.company().business_name, 'Freedom Adjusting LLC');
});

test('ChecksOps shows each review result the way it shows Moov\'s; only an approved company gets a wallet', async () => {
  const s = setup();
  await inSandbox(() => s.run('moov-onboarding-save', x.saveBody()));
  const id = s.accountId();
  const shown = async (status) => {
    s.company().status = status;
    const account = await s.call(`/accounts/${id}`);
    return onboardingStatusFromMoov({
      verification: account.verification.verificationStatus, capabilities: await s.call(`/accounts/${id}/capabilities`), disabled: Boolean(account.disabledOn),
    });
  };
  const seen = {};
  for (const status of ['draft', 'pending', 'active', 'denied', 'suspended']) seen[status] = await shown(status);
  assert.deepEqual(seen, {
    draft: 'onboarding_incomplete', pending: 'verification_pending', active: 'active', denied: 'restricted', suspended: 'suspended',
  });
  for (const status of ['draft', 'pending', 'denied', 'suspended']) {
    s.company().status = status;
    await assert.rejects(s.call(`/accounts/${id}/wallets`, { method: 'POST', body: { name: 'Operating' } }), refusedWith(422, 'business_not_approved'));
  }
});

test('a review result finds the right account; another kind of event does not', async () => {
  const s = setup();
  await inSandbox(() => s.run('moov-onboarding-save', x.saveBody()));
  const event = (kind, id) => ({ ok: true, deliveryId: 'd1', resource: { kind, id } });
  assert.equal((await moovAccountEventFrom(event('legal_entity', s.company().id), s.client)).accountID, s.accountId());
  assert.equal(await moovAccountEventFrom(event('payment_order', s.company().id), s.client), null);
  const person = s.mt.store.legal_entity_associations[0].child_id;
  assert.equal(await moovAccountEventFrom(event('legal_entity', person), s.client), null);
});

test('answers that do not fit are refused, not guessed', () => {
  assert.throws(() => businessFields({ businessType: 'unincorporatedAssociation' }), /business_type_not_supported/);
  const range = (monthlyVolumeRange) => ({ ach: { estimatedActivity: { monthlyVolumeRange } } });
  assert.throws(() => expectedVolume({ sendFunds: range('over-5m'), collectFunds: range('under-10k') }), /monthly_volume_amount_needed/);
  assert.equal(businessFields({ dateFormed: '03/02/2015' }).date_formed, undefined);
  assert.ok(missingForReview({}, []).length === 12);
  assert.ok(moovCapabilities({ status: 'something_new' }).every((c) => c.status === 'disabled'));
});
