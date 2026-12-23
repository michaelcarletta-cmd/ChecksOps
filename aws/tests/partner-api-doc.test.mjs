// docs/PARTNER_API.md is what a partner's developers build against: it must name what the code serves.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import {
  PARTNER_API_IMAGE_TYPES,
  PARTNER_API_OCR_WAIT_MS,
  PARTNER_API_PREFIX,
  PARTNER_API_UPLOAD_EXPIRES_SECONDS,
  matchPartnerApiRoute,
} from '../functions/api/partner-api.mjs';
import { MAX_UPLOAD_BYTES } from '../functions/api/storage-paths.mjs';

const read = (path) => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8');
const doc = read('docs/PARTNER_API.md');
const source = read('aws/functions/api/partner-api.mjs');
const sql209 = read('aws/workflows/sql/209_partner_company_hooks.sql');
const sql = read('aws/workflows/sql/187_partner_api_connections.sql');

test('every documented route is served, with the documented method', () => {
  const id = '0b8f6c1e-1111-4111-8111-111111111111';
  for (const [method, path, name] of [
    ['POST', '/partner/v1/checks', 'create'],
    ['POST', '/partner/v1/checks/{id}/submit', 'submit'],
    ['GET', '/partner/v1/checks/{id}', 'get_check'],
    ['GET', '/partner/v1/checks', 'list_checks'],
    ['GET', '/partner/v1/events', 'list_events'],
    ['GET', '/partner/v1/me', 'get_me'],
    ['POST', '/partner/v1/hooks', 'add_hook'],
    ['DELETE', '/partner/v1/hooks/{id}', 'remove_hook'],
  ]) {
    assert.ok(doc.includes(`\`${method} ${path}\``), `${method} ${path}`);
    assert.equal(matchPartnerApiRoute(path.replace('{id}', id), method).name, name);
  }
  assert.equal(PARTNER_API_PREFIX, '/partner/v1');
});

test('the documented limits are the code\'s', () => {
  for (const type of Object.keys(PARTNER_API_IMAGE_TYPES)) assert.ok(doc.includes(`\`${type}\``), type);
  assert.equal(MAX_UPLOAD_BYTES, 26214400);
  assert.ok(doc.includes('26,214,400 (25 MB)'));
  assert.equal(PARTNER_API_UPLOAD_EXPIRES_SECONDS, 900);
  assert.ok(doc.includes('"expires_in_seconds": 900') && doc.includes('expires after 15 minutes'));
  assert.equal(PARTNER_API_OCR_WAIT_MS, 18000);
  assert.ok(doc.includes('about 18 seconds'));
  assert.ok(doc.includes('120 requests per minute per key') && /rate_limit_per_minute[^,]*DEFAULT 120/i.test(sql));
  assert.ok(doc.includes('at most 10 active keys') && sql.includes('too_many_connections'));
  assert.ok(doc.includes('`limit` (1 to 100, default 50)') && sql.includes('LEAST(GREATEST(COALESCE(_limit, 50), 1), 100)'));
  assert.ok(doc.includes('can have 50\nactive addresses') && sql209.includes("h.status = 'active') >= 50 THEN"));
  assert.ok(doc.includes('Not switched on yet: alert addresses you set yourself'));
  assert.ok(doc.includes('`limit` (1 to 200, default 50)') && sql.includes('LEAST(GREATEST(COALESCE(_limit, 50), 1), 200)'));
});

test('every error code the routes answer is in the table, and every documented code is one the code answers', () => {
  const answered = new Set([...source.matchAll(/fail\(\d{3}, '([a-z_]+)'/g)].map((match) => match[1]));
  for (const code of ['invalid_key', 'connection_suspended', 'rate_limited']) answered.add(code);
  const documented = new Set([...doc.matchAll(/^\| \d{3} \| `([a-z_]+)` \|/gm)].map((match) => match[1]));
  assert.deepEqual([...documented].sort(), [...answered].sort());
});

test('the check fields and event types are SQL 187\'s; the document shows no real key', () => {
  const snapshot = sql.slice(sql.indexOf('FUNCTION public.aws_partner_api_check_snapshot'), sql.indexOf('FROM public.partner_api_check_links l', sql.indexOf('FUNCTION public.aws_partner_api_check_snapshot')));
  const fields = [...snapshot.matchAll(/^\s+'([a-z_]+)', /gm)].map((match) => match[1]);
  assert.equal(fields.length, 16);
  for (const field of fields) assert.ok(doc.includes(`\`${field}\``), field);
  const types = [...new Set([...sql.matchAll(/'(check\.[a-z_]+)'/g)].map((match) => match[1]))].sort();
  assert.deepEqual(types, ['check.created', 'check.read', 'check.read_failed', 'check.status_changed']);
  for (const type of types) assert.ok(doc.includes(`| \`${type}\` |`), type);
  for (const read of ['completed', 'processing', 'not_read']) assert.ok(doc.includes(`| \`${read}\` |`), read);
  assert.equal(/cops_[A-Za-z0-9]{16,40}_[A-Za-z0-9]{32,128}/.test(doc), false);
});
