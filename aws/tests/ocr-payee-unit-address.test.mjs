// OCR payee line: an address that starts with its unit (Suite/Ste/Apt/Unit), or a unit word the scan cut from its
// number, is not part of a payee name (owner 2026-12-11: "Andrew Markee Elka Martins Suite" on claim 132849488).
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { separatePayeeAddress, splitPayees } from '../functions/api/ocr-parse.mjs';

const names = (line) => splitPayees(line).map((p) => p.name);

test('a unit-led address moves off the name, with its unit', () => {
  assert.deepEqual(names('Andrew Markee And Elka Martins Suite 200 1 Main St Freehold NJ 07728'), ['Andrew Markee', 'Elka Martins']);
  assert.deepEqual(separatePayeeAddress('Andrew Markee And Elka Martins Suite 200 1 Main St Freehold NJ 07728'),
    { names: 'Andrew Markee And Elka Martins', address: 'Suite 200 1 Main St, Freehold NJ 07728' });
  assert.deepEqual(names('Andrew Markee And Elka Martins Ste 4B 12 Oak Ave Toms River NJ 08753'), ['Andrew Markee', 'Elka Martins']);
  assert.deepEqual(names('Jane Doe # 4 12 Oak Ave Toms River NJ 08753'), ['Jane Doe']);
});

test('a unit and its number alone no longer drop the payee', () => {
  assert.deepEqual(names('Andrew Markee And Elka Martins Suite 200'), ['Andrew Markee', 'Elka Martins']);
  assert.deepEqual(separatePayeeAddress('Andrew Markee And Elka Martins Suite 200'), { names: 'Andrew Markee And Elka Martins', address: 'Suite 200' });
  assert.deepEqual(names('Andrew Markee And Elka Martins Apt 3'), ['Andrew Markee', 'Elka Martins']);
  assert.deepEqual(names('Jane Doe Unit A'), ['Jane Doe']);
});

test('a dangling unit word is dropped from the name; no address is invented', () => {
  assert.deepEqual(names('Andrew Markee And Elka Martins Suite'), ['Andrew Markee', 'Elka Martins']);
  assert.deepEqual(separatePayeeAddress('Andrew Markee And Elka Martins Suite'), { names: 'Andrew Markee And Elka Martins', address: null });
  assert.deepEqual(names('Andrew Markee And Elka Martins Unit'), ['Andrew Markee', 'Elka Martins']);
});

test('names and entities are left alone', () => {
  assert.deepEqual(names('Freedom Adjustment And Karen Lovett'), ['Freedom Adjustment', 'Karen Lovett']);
  assert.deepEqual(separatePayeeAddress('Freedom Adjustment And Karen Lovett'), { names: 'Freedom Adjustment And Karen Lovett', address: null });
  assert.deepEqual(names('Suite Dreams LLC'), ['Suite Dreams LLC']);
  assert.deepEqual(names('Wells Fargo Bank N.A. ISAOA/ATIMA And Jane Doe'), ['Wells Fargo Bank N.A. ISAOA/ATIMA', 'Jane Doe']);
  // The street-number address split from before is unchanged.
  assert.deepEqual(names('Andrew Markee And Elka Martins 12 Oak Ave Apt 3 Toms River NJ 08753'), ['Andrew Markee', 'Elka Martins']);
});
