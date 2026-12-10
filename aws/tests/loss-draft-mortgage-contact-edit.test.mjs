// Owner 2026-12-10: on a loss draft, edit the mortgage company contact and link it to the directory entry.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  bestDirectoryMatch,
  directoryLookupWord,
  directorySearchTerm,
  lossDraftContactForm,
  lossDraftContactPayload,
} from '../../src/lib/lossDraftMortgageContact.ts';
import { WRITE_ALLOWLIST } from '../../aws/functions/api/write-allowlist.mjs';

test('contact payload trims, clears empty values and keeps the API limits', () => {
  assert.deepEqual(lossDraftContactPayload({ contact: '  Jane Doe ', phone: ' 555-1000 ', email: '', fax: '   ' }), {
    payload: { loss_draft_contact: 'Jane Doe', loss_draft_phone: '555-1000', loss_draft_email: null, loss_draft_fax: null },
    error: null,
  });
  assert.equal(lossDraftContactPayload({ contact: 'x'.repeat(201), phone: '', email: '', fax: '' }).error, 'Contact can be at most 200 characters.');
  assert.equal(lossDraftContactPayload({ contact: '', phone: '1'.repeat(41), email: '', fax: '' }).error, 'Phone can be at most 40 characters.');
  assert.equal(lossDraftContactPayload({ contact: '', phone: '', email: 'not-an-email', fax: '' }).error, 'Enter a valid email address.');
  assert.equal(lossDraftContactPayload({ contact: '', phone: '', email: 'lossdraft@servicer.com', fax: '' }).error, null);
});

test('contact form starts from the loss draft row', () => {
  assert.deepEqual(lossDraftContactForm(null), { contact: '', phone: '', email: '', fax: '' });
  assert.deepEqual(
    lossDraftContactForm({ loss_draft_contact: 'A', loss_draft_phone: null, loss_draft_email: 'a@b.co', loss_draft_fax: '9' }),
    { contact: 'A', phone: '', email: 'a@b.co', fax: '9' },
  );
});

test('directory search term drops filter wildcards and needs 2 characters', () => {
  assert.equal(directorySearchTerm('  Rocket   Mortgage '), 'Rocket Mortgage');
  assert.equal(directorySearchTerm('50%_off,(x)'), '50 off x');
  assert.equal(directorySearchTerm('a'), null);
  assert.equal(directorySearchTerm(' % '), null);
});

test('directory match: exact or contained names, never a guess between two', () => {
  const dir = [
    { id: '1', name: 'Rocket Mortgage, LLC' },
    { id: '2', name: 'Wells Fargo Home Mortgage' },
    { id: '3', name: 'Mr. Cooper' },
  ];
  assert.equal(bestDirectoryMatch('ROCKET MORTGAGE', dir)?.id, '1');
  assert.equal(bestDirectoryMatch('Rocket', dir)?.id, '1');
  assert.equal(bestDirectoryMatch('Wells Fargo Bank, N.A.', dir)?.id, '2');
  assert.equal(bestDirectoryMatch('Mr Cooper Home Loans', dir)?.id, '3');
  assert.equal(bestDirectoryMatch('Chase', dir), null);
  assert.equal(bestDirectoryMatch('Mortgage Company', dir), null, 'only common words: no match');
  const two = [{ id: 'a', name: 'Rocket Mortgage East' }, { id: 'b', name: 'Rocket West' }];
  assert.equal(bestDirectoryMatch('Rocket', two), null, 'two partial matches: nothing suggested');
  const exactWins = [{ id: 'a', name: 'Rocket Mortgage' }, { id: 'b', name: 'Rocket Mortgage East' }];
  assert.equal(bestDirectoryMatch('Rocket', exactWins)?.id, 'a', 'an exact match (common words aside) wins');
  assert.equal(directoryLookupWord('Wells Fargo Home Mortgage'), 'wells');
  assert.equal(directoryLookupWord('The Mortgage Co'), null);
});

test('the API allows every column the card writes', () => {
  const tracking = WRITE_ALLOWLIST.loss_draft_tracking;
  for (const column of ['mortgage_company_id', 'loss_draft_contact', 'loss_draft_phone', 'loss_draft_email', 'loss_draft_fax']) {
    assert.ok(tracking.columns.has(column), column);
  }
  assert.ok(tracking.ops.has('update'));
  assert.ok(WRITE_ALLOWLIST.mortgage_companies.ops.has('update'));
});

test('card: edit contact, search and link the directory, change or remove the link', () => {
  const src = readFileSync(new URL('../../src/components/loss-draft/MortgageContactCard.tsx', import.meta.url), 'utf8');
  assert.match(src, /lossDraftContactPayload\(contactForm\)/);
  assert.match(src, /\.from\("loss_draft_tracking"\)\.update\(payload\)\.eq\("id", lossDraftId\)/);
  assert.match(src, /Link to Directory/);
  assert.match(src, /Change Link/);
  assert.match(src, /linkCompany\(null\)/, 'a wrong link can be removed');
  assert.match(src, /bestDirectoryMatch\(servicerName/);
  assert.match(src, /setCompanyDialogOpen\(true\);\n\s+return;/, 'a linked company is edited in the directory');
  assert.doesNotMatch(src, /: any\b/);
});
