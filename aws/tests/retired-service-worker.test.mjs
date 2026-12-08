// The pre-AWS site registered a service worker at /sw.js that precached the whole app. A phone
// that visited it keeps the old app (whose requests fail with "Failed to fetch") until /sw.js
// answers with a worker that removes itself. public/sw.js is that worker; the public Endorse
// page repeats a lost read and explains a lost connection in plain words.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

import { spaUploadContentType } from '../../scripts/deployment-guard/lib/production-spa-upload.mjs';
import {
  CONNECTION_HELP_MESSAGE,
  fetchReadWithRetry,
  isNetworkFailure,
  publicErrorMessage,
} from '../../src/lib/publicFetchRetry.ts';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

function runWorker({ cacheNames, pages }) {
  const listeners = {};
  const calls = { deleted: [], unregistered: 0, skipWaiting: 0, navigated: [] };
  const self = {
    addEventListener: (type, fn) => { listeners[type] = fn; },
    skipWaiting: () => { calls.skipWaiting += 1; },
    registration: { unregister: async () => { calls.unregistered += 1; return true; } },
    clients: {
      matchAll: async (options) => {
        assert.equal(options.type, 'window');
        return pages.map((url) => ({
          url,
          navigate: async (to) => { calls.navigated.push(to); },
        }));
      },
    },
  };
  const caches = {
    keys: async () => cacheNames,
    delete: async (name) => { calls.deleted.push(name); return true; },
  };
  vm.runInNewContext(read('public/sw.js'), { self, caches });
  return { listeners, calls };
}

test('public/sw.js removes the old caches, unregisters itself and reloads open pages', async () => {
  const { listeners, calls } = runWorker({
    cacheNames: ['workbox-precache-v2-https://checksops.com/', 'supabase-api-cache'],
    pages: ['https://checksops.com/endorse?token=abc'],
  });
  assert.deepEqual(Object.keys(listeners).sort(), ['activate', 'install']);

  listeners.install({});
  assert.equal(calls.skipWaiting, 1);

  let done;
  listeners.activate({ waitUntil: (promise) => { done = promise; } });
  await done;
  assert.deepEqual(calls.deleted, ['workbox-precache-v2-https://checksops.com/', 'supabase-api-cache']);
  assert.equal(calls.unregistered, 1);
  assert.deepEqual(calls.navigated, ['https://checksops.com/endorse?token=abc']);
});

test('public/sw.js never serves or caches a request', () => {
  const { listeners } = runWorker({ cacheNames: [], pages: [] });
  assert.equal(listeners.fetch, undefined);
  const source = read('public/sw.js');
  assert.doesNotMatch(source, /caches\.open|cache\.put|importScripts|respondWith/);
});

test('the guarded SPA upload serves /sw.js as JavaScript, and the AWS build registers no worker', () => {
  assert.equal(spaUploadContentType('sw.js'), 'application/javascript');
  assert.match(read('vite.config.ts'), /!awsMode && VitePWA\(/);
  assert.doesNotMatch(read('src/main.tsx'), /serviceWorker|registerSW/);
});

test('a lost request is recognised; a server answer or an abort is not', () => {
  assert.equal(isNetworkFailure(new TypeError('Failed to fetch')), true);
  assert.equal(isNetworkFailure(new TypeError('Load failed')), true);
  assert.equal(isNetworkFailure(new Error('Invalid or expired link')), false);
  const aborted = new Error('The user aborted a request.');
  aborted.name = 'AbortError';
  assert.equal(isNetworkFailure(aborted), false);
  assert.equal(isNetworkFailure('Failed to fetch'), false);

  assert.equal(publicErrorMessage(new TypeError('Failed to fetch'), 'Failed to load'), CONNECTION_HELP_MESSAGE);
  assert.equal(publicErrorMessage(new Error('Invalid or expired link'), 'Failed to load'), 'Invalid or expired link');
  assert.equal(publicErrorMessage(null, 'Failed to load'), 'Failed to load');
});

test('fetchReadWithRetry repeats a lost read, then gives up with the original error', async () => {
  const slept = [];
  const sleep = async (ms) => { slept.push(ms); };

  let calls = 0;
  const ok = { ok: true };
  const flaky = async () => {
    calls += 1;
    if (calls < 3) throw new TypeError('Failed to fetch');
    return ok;
  };
  assert.equal(await fetchReadWithRetry('/prep/public/endorsement', {}, { fetchImpl: flaky, sleep }), ok);
  assert.equal(calls, 3);
  assert.deepEqual(slept, [600, 1800]);

  let dead = 0;
  const never = async () => { dead += 1; throw new TypeError('Failed to fetch'); };
  await assert.rejects(
    fetchReadWithRetry('/prep/public/endorsement', {}, { fetchImpl: never, sleep }),
    /Failed to fetch/,
  );
  assert.equal(dead, 3);

  let other = 0;
  const broken = async () => { other += 1; throw new Error('boom'); };
  await assert.rejects(fetchReadWithRetry('/x', {}, { fetchImpl: broken, sleep }), /boom/);
  assert.equal(other, 1);
});

test('Endorse repeats only the read; the submit is sent once', () => {
  const source = read('src/pages/Endorse.tsx');
  assert.equal(source.match(/fetchReadWithRetry\(fnUrl/g)?.length, 1);
  assert.match(source, /fetchReadWithRetry\(fnUrl, \{\s+method: "POST",\s+headers: fnHeaders,\s+body: JSON\.stringify\(\{ action: "get_endorsement_data", token \}\)/);
  assert.equal(source.match(/await fetch\(fnUrl/g)?.length, 1);
  assert.equal(source.match(/publicErrorMessage\(/g)?.length, 2);
});
