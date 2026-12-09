// Tenant Management > Integrations > Partner API (owner 2026-12-09): the screen that creates and revokes partner API keys.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import {
  PARTNER_CONNECTIONS_FUNCTION,
  PARTNER_LABEL_MAX,
  PARTNER_MAX_ACTIVE_CONNECTIONS,
  PARTNER_NAME_RE,
  PartnerConnectionError,
  createPartnerConnection,
  isActivePartnerConnection,
  listPartnerConnections,
  partnerConnectionInputError,
  partnerKeyHint,
  revokePartnerConnection,
  sortPartnerConnections,
} from '../../src/lib/partnerApiConnections.ts';
import { CLASS_A_FUNCTIONS } from '../functions/api/app-services.mjs';
import { PARTNER_CONNECTIONS_ROUTE, generatePartnerKey, parsePartnerConnectionRequest } from '../functions/api/partner-connections.mjs';
import { PARTNER_API_KEY_RE } from '../functions/api/partner-api.mjs';

const read = (path) => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8');
const TENANT = '11111111-1111-4111-8111-111111111111';
const USER = '22222222-2222-4222-8222-222222222222';
const CONNECTION = '33333333-3333-4333-8333-333333333333';

const clientAnswering = (answer) => {
  const calls = [];
  return { calls, functions: { invoke: async (name, options) => { calls.push([name, options]); return answer; } } };
};

test('the client calls the route the API serves, and every body it sends is one the API accepts', async () => {
  assert.equal(PARTNER_CONNECTIONS_FUNCTION, PARTNER_CONNECTIONS_ROUTE);
  assert.ok(CLASS_A_FUNCTIONS.has(PARTNER_CONNECTIONS_FUNCTION));

  const listed = clientAnswering({ data: { ok: true, connections: [{ connection_id: CONNECTION, status: 'active' }] }, error: null });
  assert.deepEqual(await listPartnerConnections(listed, TENANT), [{ connection_id: CONNECTION, status: 'active' }]);

  const key = generatePartnerKey().apiKey;
  const created = clientAnswering({ data: { ok: true, connection: { connection_id: CONNECTION, label: 'ClaimTitan production' }, api_key: key, api_key_shown_once: true }, error: null });
  const out = await createPartnerConnection(created, { tenantId: TENANT, actingUserId: USER, partner: ' ClaimTitan ', label: ' ClaimTitan production ' });
  assert.deepEqual(out, { connection: { connection_id: CONNECTION, label: 'ClaimTitan production' }, apiKey: key });
  assert.match(out.apiKey, PARTNER_API_KEY_RE);

  const revoked = clientAnswering({ data: { ok: true, connection_id: CONNECTION, changed: true }, error: null });
  assert.equal(await revokePartnerConnection(revoked, CONNECTION), true);
  const again = clientAnswering({ data: { ok: true, connection_id: CONNECTION, changed: false }, error: null });
  assert.equal(await revokePartnerConnection(again, CONNECTION), false);

  assert.deepEqual(listed.calls, [[PARTNER_CONNECTIONS_ROUTE, { body: { action: 'list', tenant_id: TENANT } }]]);
  assert.deepEqual(created.calls, [[PARTNER_CONNECTIONS_ROUTE, { body: { action: 'create', tenant_id: TENANT, acting_user_id: USER, partner: 'claimtitan', label: 'ClaimTitan production' } }]]);
  assert.deepEqual(revoked.calls, [[PARTNER_CONNECTIONS_ROUTE, { body: { action: 'revoke', connection_id: CONNECTION } }]]);
  for (const [, { body }] of [...listed.calls, ...created.calls, ...revoked.calls]) {
    assert.equal(parsePartnerConnectionRequest(body).error, undefined, body.action);
  }
  // The client never sends a key or a webhook address: the API generates the key, and the webhook sender is not built yet.
  assert.deepEqual(Object.keys(created.calls[0][1].body).sort(), ['acting_user_id', 'action', 'label', 'partner', 'tenant_id']);
});

test('the form refuses what the API would refuse, before any call', async () => {
  const ok = { partner: 'claimtitan', label: 'A', actingUserId: USER };
  assert.equal(partnerConnectionInputError(ok), null);
  assert.equal(partnerConnectionInputError({ ...ok, label: 'b'.repeat(PARTNER_LABEL_MAX) }), null);
  for (const bad of [{ partner: '' }, { partner: '9lives' }, { partner: 'claim titan' }, { partner: 'a' }, { partner: 'a'.repeat(41) },
    { label: '   ' }, { label: 'b'.repeat(PARTNER_LABEL_MAX + 1) }, { actingUserId: '' }]) {
    assert.equal(typeof partnerConnectionInputError({ ...ok, ...bad }), 'string', JSON.stringify(bad));
  }
  // The same partner-name rule and label length as the API.
  for (const partner of ['claimtitan', 'ab', 'a_1', 'A1', '1a', 'a-b', 'a'.repeat(40), 'a'.repeat(41)]) {
    const api = parsePartnerConnectionRequest({ action: 'create', tenant_id: TENANT, acting_user_id: USER, partner, label: 'x' });
    assert.equal(partnerConnectionInputError({ ...ok, partner }) === null, api.error === undefined, partner);
  }
  assert.equal(PARTNER_NAME_RE.test('claimtitan'), true);
  const never = clientAnswering({ data: { ok: true }, error: null });
  await assert.rejects(createPartnerConnection(never, { tenantId: TENANT, actingUserId: '', partner: 'claimtitan', label: 'A' }),
    (error) => error instanceof PartnerConnectionError && error.code === 'invalid_field');
  assert.equal(never.calls.length, 0);
});

test('a refusal is shown with the API\'s own message; a reply without a key is not a created key', async () => {
  const limit = clientAnswering({ data: { ok: false, statusCode: 400, error: 'too_many_connections', message: 'This company already has 10 active connections. Revoke one first.' }, error: { message: 'Edge Function returned a non-2xx status code' } });
  await assert.rejects(createPartnerConnection(limit, { tenantId: TENANT, actingUserId: USER, partner: 'claimtitan', label: 'A' }),
    (error) => error.code === 'too_many_connections' && error.message === 'This company already has 10 active connections. Revoke one first.');
  const denied = clientAnswering({ data: { ok: false, error: 'not_authorized', message: 'Only the platform owner manages partner API connections.' }, error: null });
  await assert.rejects(listPartnerConnections(denied, TENANT), (error) => error.code === 'not_authorized' && /platform owner/.test(error.message));
  const offline = clientAnswering({ data: null, error: { message: 'Failed to fetch' } });
  await assert.rejects(revokePartnerConnection(offline, CONNECTION), (error) => error.code === 'request_failed' && error.message === 'Failed to fetch');
  const silent = clientAnswering({ data: null, error: null });
  await assert.rejects(listPartnerConnections(silent, TENANT), /could not be loaded/);
  const noKey = clientAnswering({ data: { ok: true, connection: { connection_id: CONNECTION } }, error: null });
  await assert.rejects(createPartnerConnection(noKey, { tenantId: TENANT, actingUserId: USER, partner: 'claimtitan', label: 'A' }), (error) => error.code === 'no_key');
  assert.equal(PARTNER_MAX_ACTIVE_CONNECTIONS, 10);
});

test('the list shows active keys first, newest first, and names a key without its secret', () => {
  const rows = [
    { connection_id: 'a', status: 'revoked', created_at: '2026-12-09T03:00:00Z' },
    { connection_id: 'b', status: 'active', created_at: '2026-12-08T01:00:00Z' },
    { connection_id: 'c', status: 'active', created_at: '2026-12-09T01:00:00Z' },
  ];
  assert.deepEqual(sortPartnerConnections(rows).map((row) => row.connection_id), ['c', 'b', 'a']);
  assert.equal(rows[0].connection_id, 'a');
  assert.equal(isActivePartnerConnection({ status: 'active' }), true);
  assert.equal(isActivePartnerConnection({ status: 'revoked' }), false);
  assert.equal(partnerKeyHint('AbCdEf0123456789AbCdEf01'), 'cops_AbCdEf0123456789AbCdEf01_…');
});

test('the card is on the tenant Integrations tab, shows the key once, confirms a revoke and keeps no key', () => {
  const page = read('src/pages/admin/AdminTenants.tsx');
  const integrations = page.slice(page.indexOf('<TabsContent value="integrations"'), page.indexOf('<TabsContent value="billing"'));
  assert.ok(integrations.includes('<TenantPartnerApiCard key={`partner-api-${tenant.id}`} tenantId={tenant.id} tenantName={tenant.name} />'));
  assert.ok(page.includes('import { TenantPartnerApiCard } from "@/components/admin/TenantPartnerApiCard";'));

  const card = read('src/components/admin/TenantPartnerApiCard.tsx');
  for (const text of ['Copy this API key now', 'This is the only time the key', 'ChecksOps does not keep it', 'I have copied it',
    'This cannot be undone', 'Revoke key', 'Keep key', 'navigator.clipboard.writeText(newKey.apiKey)', 'partnerKeyHint(connection.key_id)',
    'disabled={creating || atLimit || connections.isError}', 'setNewKey(null)']) {
    assert.ok(card.includes(text), text);
  }
  // The full key lives only in component state until the dialog closes: never in storage, a log or a query cache.
  for (const banned of ['localStorage', 'sessionStorage', 'console.', 'setQueryData', 'webhook']) {
    assert.equal(card.includes(banned), false, banned);
  }
  const lib = read('src/lib/partnerApiConnections.ts');
  for (const banned of ['localStorage', 'sessionStorage', 'console.']) assert.equal(lib.includes(banned), false, banned);
});
