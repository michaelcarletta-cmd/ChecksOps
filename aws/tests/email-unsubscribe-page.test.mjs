import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';

import { checkUnsubscribeLink, confirmUnsubscribe } from '../../src/lib/emailUnsubscribe.ts';

const API = 'https://checksops.com/prep';
const json = (body, status = 200) => new Response(JSON.stringify(body), { status });
const html = () => new Response('<!doctype html><title>ChecksOps</title>', { status: 200 });
const answering = (response) => async () => response;

test('the page asks the ChecksOps API, with the token escaped', async () => {
  const calls = [];
  const spy = async (url, init) => { calls.push([url, init?.method || 'GET', init?.body]); return json({ valid: true, success: true }); };
  assert.equal((await checkUnsubscribeLink(API, 'a&b', spy)).kind, 'valid');
  assert.equal((await confirmUnsubscribe(API, 'a&b', spy)).kind, 'done');
  assert.deepEqual(calls, [
    [`${API}/functions/v1/handle-email-unsubscribe?token=a%26b`, 'GET', undefined],
    [`${API}/functions/v1/handle-email-unsubscribe`, 'POST', '{"token":"a&b"}'],
  ]);
  const page = fs.readFileSync(new URL('../../src/pages/Unsubscribe.tsx', import.meta.url), 'utf8');
  assert.match(page, /checkUnsubscribeLink\(awsApiBaseUrl\(\), token\)/);
  assert.doesNotMatch(page, /VITE_SUPABASE/);
});

test('a web page answered with 200 is never a valid link or a finished unsubscribe', async () => {
  assert.equal((await checkUnsubscribeLink(API, 't', answering(html()))).kind, 'error');
  assert.equal((await confirmUnsubscribe(API, 't', answering(html()))).kind, 'error');
});

test('unknown, missing and used links are told apart', async () => {
  const unknown = () => answering(json({ success: false, error: 'invalid_token' }, 404));
  assert.equal((await checkUnsubscribeLink(API, 't', unknown())).kind, 'invalid');
  assert.equal((await confirmUnsubscribe(API, 't', unknown())).kind, 'invalid');
  assert.equal((await checkUnsubscribeLink(API, '', () => assert.fail('no request without a token'))).kind, 'invalid');
  const used = json({ success: false, reason: 'already_unsubscribed' });
  assert.equal((await confirmUnsubscribe(API, 't', answering(used))).kind, 'already');
});

test('a server or network failure is an error, not a success', async () => {
  const offline = async () => { throw new TypeError('offline'); };
  for (const run of [checkUnsubscribeLink, confirmUnsubscribe]) {
    assert.equal((await run(API, 't', answering(json({ success: false }, 503)))).kind, 'error');
    assert.equal((await run(API, 't', offline)).kind, 'error');
  }
});
