/**
 * Send homeowner payout setup (SendHomeownerBankLinkDialog), "Attach to: whole claim": the AWS write API refuses a
 * multi-row insert ("AWS writes accept a single row per request", write.mjs firstRow), so the dialog attaches the
 * homeowner to each check of the claim with its own one-row insert.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const read = (rel) => readFileSync(new URL(`../../${rel}`, import.meta.url), 'utf8');
const dialog = read('src/components/disbursement/SendHomeownerBankLinkDialog.tsx');
const write = read('aws/functions/api/write.mjs');

test('the AWS write API still accepts one row per request', () => {
  assert.match(write, /if \(payload\.length > 1\) \{\s*return \{ error: 'batch_writes_disabled', message: 'AWS writes accept a single row per request' \};/);
});

test('the homeowner payout dialog inserts check_stakeholders one row per request, for every check of the claim', () => {
  const inserts = [...dialog.matchAll(/from\("check_stakeholders"\)\.insert\(([\s\S]*?)\);/g)].map((m) => m[1]);
  assert.equal(inserts.length, 1);
  // One object per call, never an array.
  assert.match(inserts[0].trim(), /^\{/);
  assert.doesNotMatch(inserts[0], /\.map\(/);
  assert.match(dialog, /for \(const id of checkIds\) \{\s*const \{ error: linkErr \} = await supabase\.from\("check_stakeholders"\)\.insert\(\{\s*check_intake_item_id: id,/);
  // A row that is already there is not an error; anything else stops and is shown.
  assert.match(dialog, /if \(linkErr && !linkErr\.message\.includes\("duplicate"\)\) throw new Error\(linkErr\.message\);\s*\}/);
  // The whole-claim scope still covers the clicked check and every check of the claim.
  assert.match(dialog, /checkIds = Array\.from\(new Set\(\[checkIntakeItemId, \.\.\./);
});
