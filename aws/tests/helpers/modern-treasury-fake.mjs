/**
 * For modern-treasury-adapter.test.mjs: a pretend Modern Treasury that keeps balances, and a loader that borrows the
 * pretend database and request builder from an existing Moov test, so the adapter is judged by the same setup as Moov.
 */
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const TESTS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** Everything above the first test() of a Moov test file, with its made-up Moov ids replaced by the given ones. */
export async function borrowMoovTestSetup(file, ids, names) {
  const source = fs.readFileSync(path.join(TESTS, file), 'utf8');
  let setup = source.slice(0, source.indexOf('\ntest('));
  setup = setup.replace(/from '(\.\.?\/[^']+)'/g, (_, rel) => `from '${pathToFileURL(path.resolve(TESTS, rel)).href}'`);
  // The copy runs from a temporary folder, where installed packages are not found by name.
  setup = setup.replace(/from '(@[^']+)'/g, (_, name) => `from '${import.meta.resolve(name)}'`);
  for (const [from, to] of Object.entries(ids)) setup = setup.replaceAll(`'${from}'`, `'${to}'`);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-setup-'));
  try {
    const target = path.join(dir, 'setup.mjs');
    fs.writeFileSync(target, `${setup}\nexport { ${names.join(', ')} };\n`);
    return await import(pathToFileURL(target).href);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

export function pretendModernTreasury() {
  const now = '2026-12-23T15:00:00Z';
  const base = (object) => ({ id: randomUUID(), object, live_mode: false, created_at: now, updated_at: now, discarded_at: null });
  const store = { counterparties: [], internal_accounts: [], external_accounts: [], payment_orders: [], legal_entities: [], legal_entity_associations: [], identifications: [], documents: [], invoices: [], transactions: [] };
  const balances = new Map();
  /** Money that has come in but cannot be spent yet. */
  const held = new Map();
  const calls = [];
  const state = { failNextPost: null };
  const add = (kind, row) => { store[kind].push(row); return row; };
  /** An organization's party comes with an approved business unless told otherwise. */
  const party = (name, externalId, metadata, legalEntityId) => add('counterparties', {
    ...base('counterparty'), name, external_id: externalId, metadata, email: null,
    legal_entity_id: legalEntityId !== undefined ? legalEntityId
      : (metadata.checksops_recipient_id ? null : entity({ business_name: name, external_id: externalId, metadata, status: 'active' }).id),
  });
  const entity = ({ identifications = [], ...fields }) => {
    const row = add('legal_entities', { ...base('legal_entity'), status: 'pending', metadata: {}, terms_of_use: null, ...fields });
    for (const i of identifications) add('identifications', { ...base('identification'), legal_entity_id: row.id, ...i });
    return row;
  };
  const numbersOf = (id) => store.identifications.filter((i) => i.legal_entity_id === id && !i.discarded_at);
  /** Their rule: one record per SSN or EIN. Drafts are not counted, so a repeat shows when a draft is sent for review. */
  const taken = (id) => numbersOf(id).some((mine) => store.identifications.some((i) => i.legal_entity_id !== id && !i.discarded_at
    && i.id_type === mine.id_type && i.id_number === mine.id_number && store.legal_entities.find((e) => e.id === i.legal_entity_id).status !== 'draft'));
  /** The number itself is never given back. */
  const showNumber = ({ id_number: _, ...rest }) => rest;
  const showEntity = (row) => ({
    ...row,
    identifications: numbersOf(row.id).map(showNumber),
    legal_entity_associations: store.legal_entity_associations.filter((l) => l.parent_legal_entity_id === row.id && !l.discarded_at)
      .map((l) => ({ ...l, child_legal_entity: ((child) => ({ ...child, identifications: numbersOf(child.id).map(showNumber) }))(store.legal_entities.find((e) => e.id === l.child_id)) })),
  });
  const wallet = (tenantId, cents, extra = {}) => {
    const row = add('internal_accounts', {
      ...base('internal_account'), name: 'Operating wallet', currency: 'USD', status: 'active', metadata: { checksops_tenant_id: tenantId }, ...extra,
    });
    balances.set(row.id, cents);
    return row;
  };
  const bank = (counterpartyId, extra = {}) => add('external_accounts', {
    ...base('external_account'), counterparty_id: counterpartyId, party_name: 'Holder', party_type: 'business', account_type: 'checking',
    verification_status: 'verified', account_details: [{ account_number_safe: '6789', discarded_at: null }],
    routing_details: [{ routing_number: '021000021', routing_number_type: 'aba', bank_name: 'Test Bank', discarded_at: null }], ...extra,
  });
  const reply = (status, body) => new Response(body === null ? null : JSON.stringify(body), { status });

  const fetchImpl = async (url, init = {}) => {
    const { pathname, searchParams, host } = new URL(url);
    const form = init.body instanceof FormData ? init.body : null;
    const body = form ? null : (init.body ? JSON.parse(init.body) : null);
    calls.push({ host, method: init.method, path: pathname, body, key: init.headers['Idempotency-Key'] });
    const [, , kind, id, action, latest] = pathname.split('/');
    const rows = store[kind] ?? [];
    if (init.method === 'POST' && state.failNextPost && kind === 'payment_orders') {
      const fail = state.failNextPost;
      state.failNextPost = null;
      if (fail === 'network') throw new Error('socket closed');
      return reply(fail, { errors: { code: 'made_up' } });
    }
    if (init.method === 'GET' && id && action === 'balance_reports' && latest) {
      return reply(200, {
        ...base('balance_report'),
        balances: balances.has(id) ? [
          { balance_type: 'current_available', currency: 'USD', amount: balances.get(id) },
          { balance_type: 'current_ledger', currency: 'USD', amount: balances.get(id) + (held.get(id) ?? 0) },
        ] : [],
      });
    }
    if (kind === 'invoices' && action === 'invoice_line_items') return reply(200, rows.find((r) => r.id === id).lines.map((l) => ({ ...base('invoice_line_item'), ...l })));
    if (init.method === 'PATCH' && kind === 'invoices') {
      const row = rows.find((r) => r.id === id);
      // Their rule: only draft -> unpaid, and draft, unpaid or paid -> voided.
      const allowed = { unpaid: ['draft'], voided: ['draft', 'unpaid', 'paid'] }[body.status] ?? [];
      if (!allowed.includes(row.status)) return reply(422, { errors: { code: 'parameter_invalid' } });
      Object.assign(row, { status: body.status, ...(body.status === 'unpaid' ? { issued_at: now } : { voided_at: now }) });
      return reply(200, row);
    }
    if (init.method === 'GET' && id) {
      const row = rows.find((r) => r.id === id);
      return row ? reply(200, kind === 'legal_entities' ? showEntity(row) : row) : reply(404, { errors: { code: 'resource_not_found' } });
    }
    if (init.method === 'GET') {
      const want = [...searchParams].filter(([k]) => !['per_page', 'created_at_start'].includes(k));
      const since = Date.parse(searchParams.get('created_at_start') ?? 0);
      return reply(200, rows.filter((r) => Date.parse(r.created_at) >= since && want.every(([k, v]) => {
        const meta = /^metadata\[(.+)\]$/.exec(k);
        return (meta ? r.metadata?.[meta[1]] : r[k]) === v;
      })).slice(0, Number(searchParams.get('per_page') ?? 25)));
    }
    if (init.method === 'DELETE') {
      rows.find((r) => r.id === id).discarded_at = now;
      return reply(204, null);
    }
    if (init.method === 'PATCH' && kind === 'internal_accounts') {
      const row = rows.find((r) => r.id === id);
      row.metadata = { ...row.metadata, ...body.metadata };
      return reply(200, row);
    }
    if (init.method === 'PATCH' && kind === 'legal_entities') {
      const row = rows.find((r) => r.id === id);
      // Their rule: only a draft is submitted, and `status` must be the only field.
      if (body.status && (row.status !== 'draft' || Object.keys(body).length !== 1)) return reply(422, { errors: { code: 'parameter_invalid' } });
      if (body.identifications) return reply(422, { errors: { code: 'parameter_invalid', parameter: 'identifications.0' } });
      const people = store.legal_entity_associations.filter((l) => l.parent_legal_entity_id === id && !l.discarded_at).map((l) => l.child_id);
      if (body.status) {
        if (taken(id)) return reply(422, { errors: { code: 'parameter_invalid', parameter: 'identifications.0' } });
        if (people.some(taken)) return reply(422, { errors: { code: 'parameter_invalid', parameter: 'legal_entity_associations.0.child_legal_entity.identifications.0' } });
      }
      Object.assign(row, body);
      if (body.status) for (const child of people) store.legal_entities.find((e) => e.id === child).status = body.status;
      return reply(200, showEntity(row));
    }
    if (kind === 'identifications') {
      const row = init.method === 'PATCH' ? Object.assign(rows.find((r) => r.id === id), body) : add(kind, { ...base('identification'), ...body });
      return reply(init.method === 'PATCH' ? 200 : 201, showNumber(row));
    }
    if (kind === 'legal_entities') return reply(201, showEntity(entity(body)));
    if (kind === 'legal_entity_associations') {
      const { child_legal_entity: child, child_legal_entity_id: childId, ...rest } = body;
      const parent = store.legal_entities.find((e) => e.id === body.parent_legal_entity_id);
      const link = add(kind, { ...base('legal_entity_association'), ownership_percentage: null, title: null, ...rest, child_id: childId ?? entity({ ...child, status: parent.status }).id });
      return reply(201, showEntity(parent).legal_entity_associations.find((l) => l.id === link.id));
    }
    if (kind === 'documents') {
      return reply(201, add(kind, { ...base('document'), document_type: form.get('document_type'), documentable_type: form.get('documentable_type'), documentable_id: form.get('documentable_id'), size: form.get('file').size }));
    }
    if (kind === 'invoices') {
      // Seen in the Sandbox: payment_type is refused unless the invoice is charged automatically.
      if (body.payment_type && body.payment_method !== 'automatic') return reply(422, { errors: { code: 'parameter_invalid', parameter: 'payment_type' } });
      const { invoice_line_items: lines, ...rest } = body;
      return reply(201, add(kind, {
        ...base('invoice'), ...rest, lines, status: 'draft', number: `2026-${rows.length + 1}`, amount_paid: 0, issued_at: null, paid_at: null,
        total_amount: lines.reduce((sum, l) => sum + l.unit_amount * l.quantity, 0), hosted_url: 'https://pay.example/invoice',
      }));
    }
    if (kind === 'payment_orders') {
      const repeat = rows.find((r) => r.key === init.headers['Idempotency-Key']);
      if (repeat) return reply(200, repeat);
      const order = add('payment_orders', { ...base('payment_order'), ...body, status: 'approved', current_return: null, vendor_failure_reason: null, key: init.headers['Idempotency-Key'] });
      if (body.direction === 'credit') {
        balances.set(body.originating_account_id, balances.get(body.originating_account_id) - body.amount);
        if (body.type === 'book') balances.set(body.receiving_account_id, balances.get(body.receiving_account_id) + body.amount);
      }
      return reply(201, order);
    }
    if (kind === 'external_accounts' && action === 'verify') {
      rows.find((r) => r.id === id).verification_status = 'pending_verification';
      return reply(200, { object: 'external_account_verification_attempt' });
    }
    if (kind === 'external_accounts' && action === 'complete_verification') {
      const row = rows.find((r) => r.id === id);
      if (body.amounts.join() === '12,34') row.verification_status = 'verified';
      return reply(200, row);
    }
    if (kind === 'external_accounts') {
      return reply(201, bank(body.counterparty_id, {
        party_name: body.party_name, party_type: body.party_type, account_type: body.account_type, verification_status: 'unverified',
        account_details: [{ account_number_safe: body.account_details[0].account_number.slice(-4), discarded_at: null }],
        routing_details: [{ ...body.routing_details[0], bank_name: 'Test Bank', discarded_at: null }],
      }));
    }
    if (kind === 'counterparties') return reply(201, Object.assign(party(body.name, body.external_id ?? null, body.metadata, body.legal_entity_id ?? null), { email: body.email ?? null }));
    if (kind === 'internal_accounts') return reply(201, wallet(body.metadata.checksops_tenant_id, 0, { ...body, status: 'active' }));
    return reply(500, { errors: { code: 'unexpected' } });
  };
  return { numbersOf, store, balances, held, add, base, calls, state, party, wallet, bank, fetchImpl, payments: () => calls.filter((c) => c.method === 'POST' && c.path === '/api/payment_orders') };
}
