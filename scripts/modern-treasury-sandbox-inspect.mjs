#!/usr/bin/env node
/**
 * Read-only check of the Modern Treasury Sandbox keys: do they work, are they test keys, and what already exists.
 *
 * GET requests only, to app.moderntreasury.com. It creates, changes and pays nothing.
 * The repository and its Actions logs are public, so it prints ids, types and statuses only: never a key, a business
 * or personal name, an address, or a bank number. If anything is a live object it stops and prints none of it.
 *
 * Usage: <staging provider secret JSON> | node scripts/modern-treasury-sandbox-inspect.mjs --secret-stdin
 * Only the two MODERN_TREASURY_SANDBOX_* fields are kept from the JSON.
 * Workflow: .github/workflows/inspect-staging-modern-treasury.yml
 */
import { pathToFileURL } from 'node:url';

const HOST = 'https://app.moderntreasury.com';
const PER_PAGE = 25;
const word = (value) => (typeof value === 'string' && /^[a-z0-9_ -]{1,40}$/i.test(value) ? value : null);
const LISTS = Object.freeze({
  connections: { path: '/api/connections', show: (o) => ({ id: o.id, vendor: word(o.vendor_name) }) },
  internal_accounts: {
    path: '/api/internal_accounts',
    show: (o) => ({
      id: o.id, status: word(o.status), currency: word(o.currency), debitable: o.debitable === true, connection_id: o.connection?.id ?? null,
    }),
  },
  legal_entities: { path: '/api/legal_entities', show: (o) => ({ id: o.id, type: word(o.legal_entity_type), status: word(o.status) }) },
  external_accounts: { path: '/api/external_accounts', show: (o) => ({ id: o.id, party_type: word(o.party_type), verification: word(o.verification_status) }) },
});

export function keysFrom(json) {
  let all;
  try { all = JSON.parse(json); } catch { all = null; }
  const field = (name) => (typeof all?.[name] === 'string' ? all[name].trim() : '');
  return { organizationId: field('MODERN_TREASURY_SANDBOX_ORGANIZATION_ID'), apiKey: field('MODERN_TREASURY_SANDBOX_API_KEY') };
}

const stopped = (result, extra = {}) => ({ ok: false, result, ...extra });

export async function inspectSandbox({ organizationId, apiKey, fetchImpl = fetch }) {
  const missing = [
    ...(organizationId ? [] : ['MODERN_TREASURY_SANDBOX_ORGANIZATION_ID']),
    ...(apiKey ? [] : ['MODERN_TREASURY_SANDBOX_API_KEY']),
  ];
  if (missing.length) return stopped('missing_setting', { missing });
  const authorization = `Basic ${Buffer.from(`${organizationId}:${apiKey}`).toString('base64')}`;
  const get = async (path) => {
    try {
      const response = await fetchImpl(`${HOST}${path}`, {
        method: 'GET',
        headers: { Authorization: authorization, Accept: 'application/json' },
        redirect: 'error',
        signal: AbortSignal.timeout(20_000),
      });
      const text = await response.text();
      let body = null;
      try { body = JSON.parse(text); } catch { /* reported as unreadable */ }
      return { status: response.status, body };
    } catch {
      return { status: null, body: null };
    }
  };

  const ping = await get('/api/ping');
  if (ping.status === 401 || ping.status === 403) return stopped('keys_refused', { status: ping.status });
  if (ping.status !== 200) return stopped('no_answer', { status: ping.status });

  const found = {};
  let objects = 0;
  for (const [name, { path, show }] of Object.entries(LISTS)) {
    const { status, body } = await get(`${path}?per_page=${PER_PAGE}`);
    if (status !== 200 || !Array.isArray(body)) {
      found[name] = { status, readable: false };
      continue;
    }
    if (body.some((o) => o?.live_mode === true)) return stopped('live_keys', { note: 'These are live keys. Remove them from staging.' });
    if (body.some((o) => o?.live_mode !== false)) return stopped('mode_not_reported');
    objects += body.length;
    found[name] = { count: body.length, more: body.length === PER_PAGE, items: body.map(show) };
  }
  // An empty organization reports no live_mode anywhere, so nothing has proven which mode the keys are in.
  return { ok: true, result: objects > 0 ? 'test_keys_confirmed' : 'keys_work_mode_unproven', found };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  if (process.argv.length !== 3 || process.argv[2] !== '--secret-stdin') {
    console.error('Usage: <secret JSON> | node scripts/modern-treasury-sandbox-inspect.mjs --secret-stdin');
    process.exitCode = 2;
  } else {
    let input = '';
    for await (const chunk of process.stdin) input += chunk;
    const report = await inspectSandbox(keysFrom(input));
    console.log(JSON.stringify(report, null, 2));
    if (!report.ok) process.exitCode = 1;
  }
}
