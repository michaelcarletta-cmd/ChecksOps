// Owner 2026-12-10: two mortgage companies named in review both get a loss draft when the check is routed to Loss Draft.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { secondMortgageCompanyToAdd } from '../../src/lib/mortgageCompaniesOnCheck.ts';
import { addSecondLossDraftAfterReview } from '../../src/lib/secondLossDraftAfterReview.ts';

const payee = (name, created_at = '2026-12-10T00:00:00Z') => ({ payee_name: name, payee_type: 'mortgage_company', created_at });
const first = { id: 'ld-1', mortgage_servicer: 'Rocket Mortgage', endorsement_order: null, predecessor_loss_draft_id: null };

test('helper: picks the other mortgage company for the single 1st loss draft', () => {
  assert.deepEqual(
    secondMortgageCompanyToAdd([first], [payee('Rocket Mortgage'), payee('Wells Fargo Home Mortgage')]),
    { firstLossDraftId: 'ld-1', mortgageServicer: 'Wells Fargo Home Mortgage' },
  );
});

test('helper: nothing when there is no loss draft, or already two', () => {
  assert.equal(secondMortgageCompanyToAdd([], [payee('A'), payee('B')]), null);
  assert.equal(secondMortgageCompanyToAdd(null, [payee('A'), payee('B')]), null);
  const second = { id: 'ld-2', mortgage_servicer: 'B', endorsement_order: 2, predecessor_loss_draft_id: 'ld-1' };
  assert.equal(secondMortgageCompanyToAdd([{ ...first, mortgage_servicer: 'A', endorsement_order: 1 }, second], [payee('A'), payee('B')]), null);
});

test('helper: nothing when the only draft is itself a 2nd', () => {
  assert.equal(secondMortgageCompanyToAdd([{ ...first, predecessor_loss_draft_id: 'x' }], [payee('A'), payee('B')]), null);
  assert.equal(secondMortgageCompanyToAdd([{ ...first, endorsement_order: 2 }], [payee('A'), payee('B')]), null);
});

test('helper: nothing when only one mortgage company, or the 2nd is the same name', () => {
  assert.equal(secondMortgageCompanyToAdd([first], [payee('Rocket Mortgage')]), null);
  assert.equal(secondMortgageCompanyToAdd([first], [payee('Rocket Mortgage'), payee('  rocket   MORTGAGE ')]), null);
  assert.equal(secondMortgageCompanyToAdd([first], []), null);
});

function fakeClient({ drafts = [first], payees = [payee('Rocket Mortgage'), payee('Chase')], draftsError = null, payeesError = null, rpcError = null } = {}) {
  const calls = { from: [], rpc: [] };
  const result = (table) => table === 'loss_draft_tracking'
    ? { data: draftsError ? null : drafts, error: draftsError }
    : { data: payeesError ? null : payees, error: payeesError };
  return {
    calls,
    from(table) {
      return {
        select(columns) {
          return {
            eq(col, val) {
              calls.from.push({ table, columns, filters: [[col, val]] });
              const p = Promise.resolve(result(table));
              p.eq = (c2, v2) => { calls.from.at(-1).filters.push([c2, v2]); return Promise.resolve(result(table)); };
              return p;
            },
          };
        },
      };
    },
    async rpc(name, params) {
      calls.rpc.push({ name, params });
      return rpcError ? { data: null, error: rpcError } : { data: { second_loss_draft_id: 'ld-2' }, error: null };
    },
  };
}

test('orchestrator: adds the 2nd loss draft through loss_draft_add_second', async () => {
  const client = fakeClient();
  const out = await addSecondLossDraftAfterReview(client, true, 'check-1');
  assert.deepEqual(out, { kind: 'added', mortgageServicer: 'Chase', secondLossDraftId: 'ld-2' });
  assert.equal(client.calls.rpc.length, 1);
  assert.equal(client.calls.rpc[0].name, 'loss_draft_add_second');
  assert.equal(client.calls.rpc[0].params.p_first_loss_draft_id, 'ld-1');
  assert.equal(client.calls.rpc[0].params.p_mortgage_servicer, 'Chase');
  assert.deepEqual(client.calls.from[0].filters, [['check_intake_item_id', 'check-1']]);
  assert.deepEqual(client.calls.from[1].filters, [['check_id', 'check-1'], ['payee_type', 'mortgage_company']]);
});

test('orchestrator: not needed off AWS, without a check id, or with one mortgage company', async () => {
  for (const [client, aws, id] of [
    [fakeClient(), false, 'check-1'],
    [fakeClient(), true, ''],
    [fakeClient({ payees: [payee('Rocket Mortgage')] }), true, 'check-1'],
  ]) {
    assert.deepEqual(await addSecondLossDraftAfterReview(client, aws, id), { kind: 'not_needed' });
    assert.equal(client.calls.rpc.length, 0);
  }
});

test('orchestrator: read and RPC failures are reported, never thrown', async () => {
  const a = await addSecondLossDraftAfterReview(fakeClient({ draftsError: { message: 'boom' } }), true, 'c');
  assert.deepEqual(a, { kind: 'failed', mortgageServicer: null, message: 'boom' });
  const b = await addSecondLossDraftAfterReview(fakeClient({ payeesError: { message: 'nope' } }), true, 'c');
  assert.deepEqual(b, { kind: 'failed', mortgageServicer: null, message: 'nope' });
  const c = await addSecondLossDraftAfterReview(fakeClient({ rpcError: { message: 'denied' } }), true, 'c');
  assert.deepEqual(c, { kind: 'failed', mortgageServicer: 'Chase', message: 'denied' });
});

test('review console runs it only on the loss draft route, after the routing succeeded', () => {
  const src = readFileSync(new URL('../../src/components/check-review/CheckReviewConsole.tsx', import.meta.url), 'utf8');
  const route = src.indexOf('submit_check_review_decision_safe');
  const guard = src.indexOf('if (!result?.new_stage)');
  const call = src.indexOf('addSecondLossDraftAfterReview(');
  assert.ok(route > 0 && guard > route && call > guard, 'called after the routing RPC and its stage guard');
  assert.match(src, /depositPath === "loss_draft_required"\s*\?\s*await addSecondLossDraftAfterReview\(/);
  assert.match(src.slice(call, call + 400), /\.catch\(/, 'a failure never fails the routing');
});
