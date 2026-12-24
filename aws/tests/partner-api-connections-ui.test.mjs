// Tenant Management > Integrations > Partner API (owner 2026-12-09): the screen that creates and revokes partner API keys,
// and (owner 2026-12-10) sets a key's webhook address and shows its signing secret.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import {
  PARTNER_CONNECTIONS_FUNCTION,
  PARTNER_LABEL_MAX,
  PARTNER_MAX_ACTIVE_CONNECTIONS,
  PARTNER_NAME_RE,
  PARTNER_WEBHOOK_SECRET_RE,
  PARTNER_WEBHOOK_URL_MAX,
  PartnerConnectionError,
  createPartnerConnection,
  isActivePartnerConnection,
  listPartnerConnections,
  partnerConnectionInputError,
  partnerKeyHint,
  partnerWebhookUrlError,
  revealPartnerWebhookSecret,
  revokePartnerConnection,
  setPartnerWebhook,
  sortPartnerConnections,
} from '../../src/lib/partnerApiConnections.ts';
import { CLASS_A_FUNCTIONS } from '../functions/api/app-services.mjs';
import { PARTNER_CONNECTIONS_ROUTE, generatePartnerKey, parsePartnerConnectionRequest } from '../functions/api/partner-connections.mjs';
import { PARTNER_API_KEY_RE } from '../functions/api/partner-api.mjs';
import { connectionSigningSecret } from '../functions/api/partner-webhook-sender.mjs';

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
  assert.deepEqual(out, { connection: { connection_id: CONNECTION, label: 'ClaimTitan production' }, apiKey: key, companyAccess: false });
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
  // Creating never sends a key or a webhook address: the API generates the key, and the address is set on its own afterwards.
  assert.deepEqual(Object.keys(created.calls[0][1].body).sort(), ['acting_user_id', 'action', 'label', 'partner', 'tenant_id']);
});

test('company access: sent only when chosen, reported from the reply, and an API that does not know it leaves no ordinary key behind', async () => {
  const key = generatePartnerKey().apiKey;
  const input = { tenantId: TENANT, actingUserId: USER, partner: 'zapier', label: 'Zapier' };
  const made = clientAnswering({ data: { ok: true, connection: { connection_id: CONNECTION, label: 'Zapier', company_access: true }, api_key: key }, error: null });
  assert.equal((await createPartnerConnection(made, { ...input, companyAccess: true })).companyAccess, true);
  assert.equal(made.calls.length, 1);
  assert.equal(made.calls[0][1].body.company_access, true);
  assert.equal(parsePartnerConnectionRequest(made.calls[0][1].body).companyAccess, true);
  const plain = clientAnswering({ data: { ok: true, connection: { connection_id: CONNECTION, label: 'Zapier', company_access: false }, api_key: key }, error: null });
  assert.equal((await createPartnerConnection(plain, { ...input, companyAccess: false })).companyAccess, false);
  assert.equal(Object.hasOwn(plain.calls[0][1].body, 'company_access'), false);

  // An older API ignores the option and answers an ordinary key: it is revoked and never handed over.
  const older = { calls: [], revokeOk: true };
  older.functions = { invoke: async (_name, { body }) => {
    older.calls.push(body);
    if (body.action === 'create') return { data: { ok: true, connection: { connection_id: CONNECTION, label: 'Zapier' }, api_key: key }, error: null };
    return older.revokeOk ? { data: { ok: true, changed: true }, error: null } : { data: null, error: { message: 'Failed to fetch' } };
  } };
  for (const [revokeOk, message] of [[true, /No key was kept/], [false, /Revoke "Zapier" in the list/]]) {
    older.calls.length = 0;
    older.revokeOk = revokeOk;
    await assert.rejects(createPartnerConnection(older, { ...input, companyAccess: true }),
      (error) => error.code === 'company_access_unavailable' && message.test(error.message) && !error.message.includes(key));
    assert.deepEqual(older.calls.map((body) => body.action), ['create', 'revoke']);
    assert.equal(older.calls[1].connection_id, CONNECTION);
  }

  const card = read('src/components/admin/TenantPartnerApiCard.tsx');
  assert.ok(card.includes('const [companyAccess, setCompanyAccess] = useState(false);'));
  for (const text of ["Can see all of this company's checks", 'Zapier needs this.', 'It cannot be changed later', 'setCompanyAccess(checked === true)', 'This key only sees the checks it files.']) {
    assert.ok(card.includes(text), text);
  }
  // Off again after each key, so the next one is not company-wide by accident.
  assert.match(card, /setNewKey\(\{[^}]*\}\);\s*setLabel\(""\);\s*setCompanyAccess\(false\);/);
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
  for (const banned of ['localStorage', 'sessionStorage', 'console.', 'setQueryData']) {
    assert.equal(card.includes(banned), false, banned);
  }
  const lib = read('src/lib/partnerApiConnections.ts');
  for (const banned of ['localStorage', 'sessionStorage', 'console.']) assert.equal(lib.includes(banned), false, banned);
});

test('webhook address: the form refuses what the API would refuse, sends set_webhook with the trimmed address or null, and reads back what is saved', async () => {
  const ADDRESS = 'https://hooks.example.com/checksops';
  assert.equal(partnerWebhookUrlError(''), null);
  assert.equal(partnerWebhookUrlError('   '), null);
  assert.equal(partnerWebhookUrlError(` ${ADDRESS} `), null);
  // The same rule as the API (and SQL 187's CHECK): https, no spaces, at most 2000 characters.
  const long = (n) => `https://h.example.com/${'a'.repeat(n - 'https://h.example.com/'.length)}`;
  for (const address of [ADDRESS, 'http://hooks.example.com/a', 'ftp://x', 'hooks.example.com', 'https://hooks.example.com/a b', 'https://', long(PARTNER_WEBHOOK_URL_MAX), long(PARTNER_WEBHOOK_URL_MAX + 1)]) {
    const api = parsePartnerConnectionRequest({ action: 'set_webhook', connection_id: CONNECTION, webhook_url: address });
    assert.equal(partnerWebhookUrlError(address) === null, api.error === undefined, address.slice(0, 60));
  }

  const saved = clientAnswering({ data: { ok: true, connection_id: CONNECTION, webhook_url: ADDRESS, changed: true }, error: null });
  assert.deepEqual(await setPartnerWebhook(saved, CONNECTION, ` ${ADDRESS} `), { webhookUrl: ADDRESS, changed: true });
  const cleared = clientAnswering({ data: { ok: true, connection_id: CONNECTION, webhook_url: null, changed: true }, error: null });
  assert.deepEqual(await setPartnerWebhook(cleared, CONNECTION, '  '), { webhookUrl: null, changed: true });
  assert.deepEqual(saved.calls, [[PARTNER_CONNECTIONS_ROUTE, { body: { action: 'set_webhook', connection_id: CONNECTION, webhook_url: ADDRESS } }]]);
  assert.deepEqual(cleared.calls, [[PARTNER_CONNECTIONS_ROUTE, { body: { action: 'set_webhook', connection_id: CONNECTION, webhook_url: null } }]]);
  for (const [, { body }] of [...saved.calls, ...cleared.calls]) assert.equal(parsePartnerConnectionRequest(body).error, undefined);

  const never = clientAnswering({ data: { ok: true }, error: null });
  await assert.rejects(setPartnerWebhook(never, CONNECTION, 'http://hooks.example.com/a'), (error) => error instanceof PartnerConnectionError && error.code === 'invalid_webhook_url');
  assert.equal(never.calls.length, 0);
  const refused = clientAnswering({ data: { ok: false, error: 'connection_revoked', message: 'This connection is revoked.' }, error: null });
  await assert.rejects(setPartnerWebhook(refused, CONNECTION, ADDRESS), (error) => error.code === 'connection_revoked' && error.message === 'This connection is revoked.');
});

test('signing secret: asked for by connection id only, accepted only in the form the sender signs with, and a refusal carries the API\'s message', async () => {
  const secret = connectionSigningSecret('unit-test-signing-key-0123456789abcdef-0123456789abcdef', CONNECTION, 1);
  assert.match(secret, PARTNER_WEBHOOK_SECRET_RE);
  const shown = clientAnswering({ data: { ok: true, connection_id: CONNECTION, webhook_secret: secret, webhook_secret_version: 1, webhook_url: null }, error: null });
  assert.equal(await revealPartnerWebhookSecret(shown, CONNECTION), secret);
  assert.deepEqual(shown.calls, [[PARTNER_CONNECTIONS_ROUTE, { body: { action: 'webhook_secret', connection_id: CONNECTION } }]]);
  assert.equal(parsePartnerConnectionRequest(shown.calls[0][1].body).error, undefined);

  for (const data of [{ ok: true }, { ok: true, webhook_secret: '' }, { ok: true, webhook_secret: 'not-a-secret' }, { ok: true, webhook_secret: 42 }]) {
    await assert.rejects(revealPartnerWebhookSecret(clientAnswering({ data, error: null }), CONNECTION), (error) => error.code === 'no_secret', JSON.stringify(data));
  }
  const unavailable = clientAnswering({ data: { ok: false, statusCode: 503, error: 'partner_webhook_unavailable', message: 'The webhook signing secret is not available in this environment yet.' }, error: { message: 'Edge Function returned a non-2xx status code' } });
  await assert.rejects(revealPartnerWebhookSecret(unavailable, CONNECTION),
    (error) => error.code === 'partner_webhook_unavailable' && error.message === 'The webhook signing secret is not available in this environment yet.');
});

test('the card sets a webhook address per active key and shows the signing secret only on request, keeping it nowhere', () => {
  const card = read('src/components/admin/TenantPartnerApiCard.tsx');
  for (const text of ['Webhook for "{hookFor?.label}"', 'Webhook address', 'It must start with https://.', 'Save address', 'Remove address',
    'Show signing secret', 'ChecksOps-Signature', 'through a secure channel, not by email', 'No webhook address',
    'setPartnerWebhook(supabase, hookFor.connection_id, address)', 'revealPartnerWebhookSecret(supabase, hookFor.connection_id)',
    'navigator.clipboard.writeText(signingSecret)', 'disabled={savingHook || !hookChanged}', 'partnerWebhookUrlError(address)']) {
    assert.ok(card.includes(text), text);
  }
  // The secret is fetched only by the button, and dropped when the dialog opens for a key or closes.
  assert.equal(card.match(/revealPartnerWebhookSecret\(/g).length, 1);
  assert.equal(card.match(/setSigningSecret\(null\)/g).length, 2);
  assert.match(card, /const closeHook = \(\) => \{[^}]*setSigningSecret\(null\);\s*\};/);
  assert.match(card, /const openHook = \(connection: PartnerConnection\) => \{[^}]*setSigningSecret\(null\);\s*\};/);
  // Only an active key has the Webhook button.
  assert.match(card, /\{active && \(\s*<div className="flex flex-wrap gap-2">\s*<Button[^>]*onClick=\{\(\) => openHook\(connection\)\}/);
  for (const banned of ['localStorage', 'sessionStorage', 'console.', 'setQueryData']) assert.equal(card.includes(banned), false, banned);
});
