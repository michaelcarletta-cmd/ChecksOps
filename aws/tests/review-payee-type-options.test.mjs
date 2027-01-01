import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const source = readFileSync(
  new URL('../../src/components/check-review/CheckReviewConsole.tsx', import.meta.url),
  'utf8',
);

test('the Review payee type list does not offer "other"', () => {
  const list = source.match(/const PAYEE_TYPES = (\[[^\]]*\]);/);
  assert.ok(list, 'PAYEE_TYPES is defined');
  assert.deepEqual(JSON.parse(list[1]), ['insured', 'mortgage_company', 'contractor', 'public_adjuster']);
  // Both the add and the edit list are built from it.
  assert.equal(source.match(/\{PAYEE_TYPES\.map\(/g)?.length, 2);
});

test('a payee already saved as another type shows a prompt, and saving without a pick keeps the type', () => {
  assert.match(source, /value=\{PAYEE_TYPES\.includes\(editType\) \? editType : ""\}/);
  assert.match(source, /placeholder="Choose a payee type"/);
  assert.match(source, /setEditType\(payee\.payee_type\)/);
  assert.match(source, /name: editName, type: editType, email: editEmail/);
});
