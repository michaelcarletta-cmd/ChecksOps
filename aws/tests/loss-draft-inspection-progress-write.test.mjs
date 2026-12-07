// Monitored Claims (owner 2026-12-05; SQL 183 columns, SQL 185 grants): the loss draft screen sets the
// inspection date and the % of the work complete through /data/write (loss_draft_tracking update).
// % complete is entered by a member of the loss draft's tenant; the API stamps who set it and when, and
// the client cannot write those stamps.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { WRITE_ALLOWLIST } from '../functions/api/write-allowlist.mjs';
import { executeCheckWorkflowWrite } from '../functions/api/write-check-workflow.mjs';

const USER = 'abd3c2a0-6dc0-4680-92dd-a013e1141c91';
const TENANT = '2eff5f1a-929d-4ce3-9a8b-cd96b98df42a';
const OTHER_TENANT = '4f172140-f57a-4744-8050-95f4f07b13b4';
const CHECK_ID = '8d2b1c3e-4f5a-4678-9abc-def012345678';
const DRAFT_ID = '9e3c2d4f-5a6b-4789-abcd-ef0123456789';
const mapping = { application_user_id: USER };

const fake = ({ memberOf = TENANT } = {}) => {
  const queries = [];
  return {
    queries,
    query: async (sql, params = []) => {
      queries.push({ sql, params });
      if (/FROM public\.loss_draft_tracking d/.test(sql)) {
        return { rows: [{ id: params[0], check_intake_item_id: CHECK_ID, tenant_id: TENANT }] };
      }
      if (/FROM public\.tenant_users/.test(sql)) {
        return { rows: params[0] === USER && params[1] === memberOf ? [{ '?column?': 1 }] : [] };
      }
      if (/UPDATE public\.loss_draft_tracking/.test(sql)) return { rows: [{ id: DRAFT_ID }] };
      throw new Error(`unexpected SQL in test: ${sql}`);
    },
  };
};

const update = (client, values) => executeCheckWorkflowWrite({
  client, mapping, table: 'loss_draft_tracking', op: 'update', values, filters: [{ column: 'id', op: 'eq', value: DRAFT_ID }],
});
const updates = (client) => client.queries.filter((q) => /UPDATE public\.loss_draft_tracking/.test(q.sql));

test('the allowlist takes inspection_date and work_complete_pct; the stamps are server-side only', () => {
  const spec = WRITE_ALLOWLIST.loss_draft_tracking;
  assert.ok(spec.columns.has('inspection_date'));
  assert.ok(spec.columns.has('work_complete_pct'));
  for (const stamp of ['work_complete_updated_at', 'work_complete_updated_by']) {
    assert.equal(spec.columns.has(stamp), false, stamp);
    assert.ok([...spec.clientIgnored].includes(stamp), stamp);
  }
});

test('inspection date: a YYYY-MM-DD date is written as date; empty clears it; anything else is refused', async () => {
  let client = fake();
  assert.ok((await update(client, { inspection_date: '2026-12-15' })).rows);
  let [u] = updates(client);
  assert.match(u.sql, /"?inspection_date"? = \$1::date/);
  assert.equal(u.params[0], '2026-12-15');

  client = fake();
  assert.ok((await update(client, { inspection_date: '' })).rows);
  [u] = updates(client);
  assert.equal(u.params[0], null);

  client = fake();
  assert.deepEqual(await update(client, { inspection_date: '12/15/2026' }), { error: 'invalid_field', field: 'inspection_date' });
  assert.equal(updates(client).length, 0);
});

test('% complete: a member sets 0..100; the API stamps who and when', async () => {
  for (const [input, expected] of [[0, 0], [45, 45], ['100', 100], [' 7 ', 7]]) {
    const client = fake();
    const before = Date.now();
    assert.ok((await update(client, { work_complete_pct: input })).rows, String(input));
    const [u] = updates(client);
    assert.match(u.sql, /"?work_complete_pct"? = \$1::smallint/);
    assert.match(u.sql, /"?work_complete_updated_by"? = \$2::uuid/);
    assert.match(u.sql, /"?work_complete_updated_at"? = \$3::timestamptz/);
    assert.equal(u.params[0], expected);
    assert.equal(u.params[1], USER);
    assert.ok(Date.parse(u.params[2]) >= before - 1000);
  }
});

test('% complete: null or empty clears it (still stamped)', async () => {
  const client = fake();
  assert.ok((await update(client, { work_complete_pct: null })).rows);
  const [u] = updates(client);
  assert.equal(u.params[0], null);
  assert.equal(u.params[1], USER);
});

test('% complete: out of range or not a whole number is refused before any write', async () => {
  for (const bad of [-1, 101, 12.5, '12.5', 'abc', '1000', true, {}]) {
    const client = fake();
    assert.deepEqual(await update(client, { work_complete_pct: bad }), { error: 'invalid_field', field: 'work_complete_pct' }, String(bad));
    assert.equal(updates(client).length, 0);
  }
});

test('% complete: someone who is not a member of the loss draft\'s tenant is refused', async () => {
  const client = fake({ memberOf: OTHER_TENANT });
  const result = await update(client, { work_complete_pct: 50 });
  assert.equal(result.error, 'not_authorized');
  assert.equal(result.field, 'work_complete_pct');
  assert.equal(updates(client).length, 0);
});

test('the inspection date does not need the member check (it is not % complete)', async () => {
  const client = fake({ memberOf: OTHER_TENANT });
  assert.ok((await update(client, { inspection_date: '2026-12-15' })).rows);
  assert.equal(client.queries.some((q) => /FROM public\.tenant_users/.test(q.sql)), false);
});
