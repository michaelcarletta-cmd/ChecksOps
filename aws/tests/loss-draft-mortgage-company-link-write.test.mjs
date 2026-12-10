// Owner 2026-12-10: linking a loss draft to the mortgage company directory failed with
// "column \"mortgage_company_id\" is of type uuid but expression is of type text". The loss draft update now casts
// mortgage_company_id to uuid; clearing the link writes null; anything not a uuid is refused before any write.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { executeCheckWorkflowWrite } from '../functions/api/write-check-workflow.mjs';

const USER = 'abd3c2a0-6dc0-4680-92dd-a013e1141c91';
const TENANT = '2eff5f1a-929d-4ce3-9a8b-cd96b98df42a';
const CHECK_ID = '8d2b1c3e-4f5a-4678-9abc-def012345678';
const DRAFT_ID = '9e3c2d4f-5a6b-4789-abcd-ef0123456789';
const COMPANY_ID = '5b7e1f0a-2c3d-4e5f-8a9b-0c1d2e3f4a5b';
const mapping = { application_user_id: USER };

const fake = () => {
  const queries = [];
  return {
    queries,
    query: async (sql, params = []) => {
      queries.push({ sql, params });
      if (/FROM public\.loss_draft_tracking d/.test(sql)) {
        return { rows: [{ id: params[0], check_intake_item_id: CHECK_ID, tenant_id: TENANT }] };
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

test('linking a directory entry writes mortgage_company_id as uuid', async () => {
  const client = fake();
  assert.ok((await update(client, { mortgage_company_id: COMPANY_ID })).rows);
  const [u] = updates(client);
  assert.match(u.sql, /"?mortgage_company_id"? = \$1::uuid/);
  assert.doesNotMatch(u.sql, /mortgage_company_id"? = \$\d+::text/);
  assert.equal(u.params[0], COMPANY_ID);
});

test('removing the link writes null (cast to uuid)', async () => {
  for (const value of [null, '']) {
    const client = fake();
    assert.ok((await update(client, { mortgage_company_id: value })).rows);
    const [u] = updates(client);
    assert.match(u.sql, /"?mortgage_company_id"? = \$1::uuid/);
    assert.equal(u.params[0], null);
  }
});

test('a value that is not a uuid is refused before any write', async () => {
  const client = fake();
  const result = await update(client, { mortgage_company_id: 'not-a-uuid' });
  assert.ok(result.error, JSON.stringify(result));
  assert.equal(updates(client).length, 0);
});

test('the loss draft contact fields still write as text', async () => {
  const client = fake();
  assert.ok((await update(client, { loss_draft_contact: 'Jane', loss_draft_email: 'a@b.co' })).rows);
  const [u] = updates(client);
  assert.match(u.sql, /"?loss_draft_contact"? = \$1::text/);
  assert.match(u.sql, /"?loss_draft_email"? = \$2::text/);
});
