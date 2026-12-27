// integrations/zapier: what the ChecksOps app in Zapier sends, and what a Zap gets.
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { test } from 'node:test';
import { PARTNER_API_HOOK_EVENTS, matchPartnerApiRoute, parseHookRequest, partnerKeyFromEvent } from '../functions/api/partner-api.mjs';
import { generatePartnerKey } from '../functions/api/partner-connections.mjs';
import { buildPartnerWebhookBody } from '../functions/api/partner-webhook-sender.mjs';
import { api, app, zapier } from './helpers/zapier-app.mjs';

const read = (path) => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8');
const KEY = generatePartnerKey().apiKey;
const HOOK = '5d0c0000-0000-4000-8000-000000000001';
const TARGET = 'https://hooks.zapier.com/hooks/standard/1/abc/';
const CHECK = {
  id: '0b8f6c1e-1111-4111-8111-111111111111', external_claim_id: null, external_reference: null, status: 'approved', stage: 'review',
  read_status: 'completed', carrier_name: 'Carrier', check_number: '12', amount: 10.5, issue_date: '2026-12-01', payee_line: 'A and B',
  is_multi_payee: true, claim_number_on_check: 'CLM-1', deposited_at: null, created_at: '2026-12-08T00:00:00Z', updated_at: '2026-12-09T00:00:00Z',
};
const trigger = app.triggers.check_status_changed.operation;
const answering = (answers) => {
  const calls = [];
  return { calls, send: async (request) => { calls.push(request); const next = answers.shift(); return { ok: next.statusCode < 400, ...next }; } };
};
const ME = (reads, name = 'Example Adjusting') => ({ statusCode: 200, connection: { id: HOOK, partner: 'zapier', reads }, company: { id: HOOK, name } });

test('the app is a private test version: it talks to staging unless told otherwise, and only ever to ChecksOps', () => {
  assert.equal(app.version, '1.0.0');
  assert.match(app.platformVersion, /^\d+\.\d+\.\d+$/);
  const doc = read('docs/PARTNER_API.md');
  assert.ok(doc.includes(`| Staging | \`${api.STAGING}\` |`) && doc.includes(`| Production | \`${api.PRODUCTION}\` |`));
  const before = process.env.BASE_URL;
  try {
    delete process.env.BASE_URL;
    assert.equal(api.baseUrl(), api.STAGING);
    process.env.BASE_URL = api.PRODUCTION;
    assert.equal(api.url('/partner/v1/me'), `${api.PRODUCTION}/partner/v1/me`);
    for (const other of ['https://evil.example', `${api.PRODUCTION}.evil.example`, 'http://checksops.com/prep']) {
      process.env.BASE_URL = other;
      assert.throws(() => api.baseUrl(), /not a ChecksOps address/);
    }
  } finally {
    if (before === undefined) delete process.env.BASE_URL; else process.env.BASE_URL = before;
  }
  // The key goes to the partner API and nowhere else.
  const auth = { authData: { api_key: ` ${KEY} ` } };
  assert.deepEqual(partnerKeyFromEvent(api.addKey({ url: api.url('/partner/v1/me') }, null, auth)), partnerKeyFromEvent({ headers: { authorization: `Bearer ${KEY}` } }));
  for (const url of ['https://evil.example/partner/v1/me', `${api.STAGING}.evil.example/partner/v1/me`, TARGET]) {
    assert.equal(api.addKey({ url }, null, auth).headers, undefined, url);
  }
});

test('connecting: names the company, refuses a key that only sees what it files, and explains a bad key', async () => {
  const good = answering([ME('company'), ME('company', null)]);
  const { z, bundle } = zapier(KEY, good.send);
  assert.deepEqual(await app.authentication.test(z, bundle()), { company_id: HOOK, company_name: 'Example Adjusting' });
  assert.equal((await app.authentication.test(z, bundle())).company_name, 'ChecksOps');
  assert.equal(matchPartnerApiRoute(good.calls[0].path, good.calls[0].method).name, 'get_me');
  assert.equal(app.authentication.connectionLabel, '{{company_name}}');
  assert.equal(app.authentication.fields[0].type, 'password');
  for (const [answer, message, code] of [
    [ME('filed'), /Can see all of this company's checks/, 'AuthenticationError'],
    [{ statusCode: 401, error: 'invalid_key', message: 'x' }, /does not know this API key/, 'AuthenticationError'],
    [{ statusCode: 403, error: 'connection_suspended', message: 'This connection is suspended' }, /suspended/, 'connection_suspended'],
    [{ statusCode: 503 }, /Try again shortly/, 'unavailable'],
  ]) {
    const refused = zapier(KEY, answering([answer]).send);
    await assert.rejects(app.authentication.test(refused.z, refused.bundle()), (error) => message.test(error.message) && error.code === code && !error.message.includes(KEY));
  }
  // The checkbox the message names is the one on the screen.
  assert.ok(read('src/components/admin/TenantPartnerApiCard.tsx').includes("Can see all of this company's checks"));
});

test('turning a Zap on and off: requests the API accepts, an alert already gone counts as off, anything else is an error', async () => {
  const { calls, send } = answering([{ statusCode: 201, hook: { id: HOOK, event_type: 'check.status_changed' } }, { statusCode: 200, hook: { id: HOOK, removed: true } },
    { statusCode: 404, error: 'hook_not_found' }, { statusCode: 503, error: 'unavailable', message: 'Later' }, { statusCode: 401, error: 'invalid_key', message: 'Bad key' }]);
  const { z, bundle } = zapier(KEY, send);
  assert.deepEqual(await trigger.performSubscribe(z, bundle({ targetUrl: TARGET })), { id: HOOK });
  assert.equal(matchPartnerApiRoute(calls[0].path, calls[0].method).name, 'add_hook');
  assert.deepEqual(parseHookRequest({ body: calls[0].body }), { url: TARGET, eventType: 'check.status_changed' });
  const off = bundle({ subscribeData: { id: HOOK } });
  assert.deepEqual(await trigger.performUnsubscribe(z, off), { id: HOOK });
  assert.equal(matchPartnerApiRoute(calls[1].path, calls[1].method).name, 'remove_hook');
  assert.deepEqual(await trigger.performUnsubscribe(z, off), { id: HOOK });
  await assert.rejects(trigger.performUnsubscribe(z, off), (error) => error.code === 'unavailable' && error.message === 'Later');
  await assert.rejects(trigger.performUnsubscribe(z, off), (error) => error.status === 401);
  assert.ok(PARTNER_API_HOOK_EVENTS.includes('check.status_changed'));
});

test('an alert becomes one item with named fields only; samples have the same shape; anything else is ignored', async () => {
  const body = (over = {}) => JSON.parse(buildPartnerWebhookBody({
    event_id: HOOK, sequence: '7', event_type: 'check.status_changed', created_at: new Date('2026-12-09T15:04:05Z'),
    payload: { type: 'check.status_changed', previous_status: 'uploaded', check: { ...CHECK, account_number: '000123', front_image_path: 'x' } }, ...over,
  }));
  const [item, ...rest] = trigger.perform(null, { cleanedRequest: body() });
  assert.equal(rest.length, 0);
  assert.deepEqual([item.id, item.changed_at, item.previous_status, item.status, item.check_id, item.claim_number, item.amount], [HOOK, '2026-12-09T15:04:05.000Z', 'uploaded', 'approved', CHECK.id, 'CLM-1', 10.5]);
  const fields = trigger.outputFields.map((field) => field.key);
  assert.deepEqual(Object.keys(item), fields);
  assert.deepEqual(Object.keys(trigger.sample).sort(), [...fields].sort());
  assert.equal(JSON.stringify(item).includes('000123'), false);
  for (const cleanedRequest of [undefined, {}, body({ event_type: 'check.read' }), body({ payload: {} })]) assert.deepEqual(trigger.perform(null, { cleanedRequest }), []);

  const { calls, send } = answering([{ statusCode: 200, checks: [CHECK] }, { statusCode: 200, checks: [] }]);
  const { z, bundle } = zapier(KEY, send);
  const [sample] = await trigger.performList(z, bundle());
  assert.deepEqual(Object.keys(sample), fields);
  assert.deepEqual([calls[0].query, matchPartnerApiRoute(calls[0].path, calls[0].method).name], [{ limit: '3' }, 'list_checks']);
  assert.deepEqual(await trigger.performList(z, bundle()), []);
});

test('a status also comes in plain words, and the code stays for filters', () => {
  const alert = (status, previous_status) => trigger.perform(null, { cleanedRequest: { id: HOOK, type: 'check.status_changed', payload: { previous_status, check: { ...CHECK, status } } } })[0];
  const item = alert('endorsements_in_progress', 'needs_review');
  assert.deepEqual([item.status, item.status_name, item.previous_status, item.previous_status_name], ['endorsements_in_progress', 'Endorsements in progress', 'needs_review', 'Needs review']);
  for (const [status, name] of [['approved_for_deposit', 'Ready for deposit'], ['released', 'Deposited'], ['deposited', 'Deposited'], ['ocr_complete', 'Check read'],
    ['a_new_status', 'A new status'], ['constructor', 'Constructor'], ['', null], [null, null], [undefined, null]]) assert.equal(alert(status).status_name, name, String(status));
  assert.equal(alert('voided').previous_status_name, null);
  assert.equal(trigger.sample.status_name, alert(trigger.sample.status).status_name);
  assert.equal(trigger.sample.previous_status_name, alert('x', trigger.sample.previous_status).previous_status_name);
});

test('the app only reads and turns alerts on and off, and holds no key', () => {
  const dir = new URL('../../integrations/zapier/', import.meta.url);
  const files = readdirSync(dir, { recursive: true }).map(String).filter((file) => file.endsWith('.js') && !file.includes('node_modules'));
  const source = files.map((file) => readFileSync(new URL(file, dir), 'utf8')).join('\n');
  assert.deepEqual([...new Set(source.match(/url\([`'][^`'$]+/g))].map((hit) => hit.slice(5)).sort(), ['/partner/v1/checks', '/partner/v1/hooks', '/partner/v1/hooks/', '/partner/v1/me']);
  assert.deepEqual([...new Set(source.match(/method: '[A-Z]+'/g))].sort(), ["method: 'DELETE'", "method: 'POST'"]);
  assert.doesNotMatch(source, /cops_[A-Za-z0-9]{16}|whsec_/);
  assert.deepEqual([app.creates, app.searches], [undefined, undefined]);
});
