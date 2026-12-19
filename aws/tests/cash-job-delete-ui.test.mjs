// Delete any cash job (owner 2026-12-06, SQL 184): the cash job screen's Delete button with its confirm step, and the
// client call that reaches DELETE /workflow/cash-jobs/:id.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import { cashJobDeleteSummary, deleteCashJob, DELETE_CASH_JOB_RPC } from '../../src/lib/cashJobDelete.ts';

const read = (path) => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8');
const button = read('src/components/cash-jobs/DeleteCashJobButton.tsx');
const detail = read('src/components/cash-jobs/CashJobDetail.tsx');
const client = read('src/integrations/aws/client.ts');
const JOB_ID = '6f1c2d3e-4a5b-4c6d-8e7f-0a1b2c3d4e5f';

test('the detail screen shows Delete next to Edit and goes back to the list once deleted', () => {
  assert.match(detail, /import \{ DeleteCashJobButton \} from "\.\/DeleteCashJobButton";/);
  assert.match(detail, /<DeleteCashJobButton job=\{job\} onDeleted=\{onBack\} \/>/);
});

test('the button asks first, on the AWS backend only, and never writes the table directly', () => {
  assert.match(button, /if \(!isAwsStaging\(\)\) return null;/);
  assert.match(button, /<AlertDialogTitle>Delete \{name\}\?<\/AlertDialogTitle>/);
  assert.match(button, /cashJobDeleteSummary\(job\)\.map/);
  assert.match(button, /deleteCashJob\(supabase as unknown as CashJobDeleteClient, true, job\.id\)/);
  // A refusal is said plainly and the dialog stays; success refreshes the list.
  assert.match(button, /title: "We couldn't delete the cash job\. Try again\."/);
  assert.match(button, /qc\.invalidateQueries\(\{ queryKey: \["cash-jobs"\] \}\)/);
  assert.doesNotMatch(button, /\.from\("cash_jobs"\)/);
});

test('the client sends delete_cash_job to DELETE /workflow/cash-jobs/:id', () => {
  assert.equal(DELETE_CASH_JOB_RPC, 'delete_cash_job');
  assert.match(client, /if \(name === "delete_cash_job"\) \{[\s\S]*?apiFetch\(`\/workflow\/cash-jobs\/\$\{encodeURIComponent\(cashJobId\)\}`, \{\s*method: "DELETE",/);
});

test('deleteCashJob: AWS only, a real id, the rpc answer passed on', async () => {
  const calls = [];
  const rpc = async (name, args) => { calls.push([name, args]); return { data: { ok: true, unlinked_checks: 1 }, error: null }; };
  assert.equal((await deleteCashJob({ rpc }, false, JOB_ID)).error?.message, 'Deleting a cash job is available on the AWS backend only.');
  assert.equal((await deleteCashJob({ rpc }, true, 'nope')).error?.message, 'This cash job cannot be deleted.');
  assert.deepEqual(calls, []);
  assert.deepEqual(await deleteCashJob({ rpc }, true, JOB_ID), { data: { ok: true, unlinked_checks: 1 }, error: null });
  assert.deepEqual(calls, [['delete_cash_job', { p_cash_job_id: JOB_ID }]]);
  const refused = async () => ({ data: null, error: { message: 'The cash job was not found. It may already be deleted.' } });
  assert.deepEqual(await deleteCashJob({ rpc: refused }, true, JOB_ID), { data: null, error: { message: 'The cash job was not found. It may already be deleted.' } });
});

test('the confirm step says what is deleted, what is kept, and that it cannot be undone', () => {
  assert.deepEqual(cashJobDeleteSummary({ cash_job_payments: [{ amount: 1000 }, { amount: '500.5' }], cash_job_line_items: [{}, {}, {}] }), [
    '2 payments ($1500.50) will be deleted and no longer count on Tax & 1099.',
    '3 line items will be deleted.',
    'Checks linked to this job are kept, with their images and history, but no longer belong to a job.',
    'This cannot be undone.',
  ]);
  assert.deepEqual(cashJobDeleteSummary({}), [
    'Checks linked to this job are kept, with their images and history, but no longer belong to a job.',
    'This cannot be undone.',
  ]);
});
