// Loss draft Docs tab count: the documents uploaded, not the outstanding required ones (owner 2026-12-10).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import { countUploadedLossDraftDocs } from '../../src/lib/lossDraftDocuments.ts';

const panel = readFileSync(new URL('../../src/components/loss-draft/LossDraftDetailPanel.tsx', import.meta.url), 'utf8');

test('counts every document with a file, required or not, submitted or not', () => {
  assert.equal(countUploadedLossDraftDocs([]), 0);
  assert.equal(countUploadedLossDraftDocs([
    { file_path: 'ld/1/w9.pdf', is_required: false, is_submitted: false },
    { file_path: 'ld/1/release.pdf', is_required: true, is_submitted: true },
    { file_path: null, is_required: true, is_submitted: false },
    { file_path: '  ' },
    {},
  ]), 2);
});

test('the Docs tab label shows the uploaded count', () => {
  assert.match(panel, /Docs \(\{countUploadedLossDraftDocs\(docs\)\}\)/);
  assert.doesNotMatch(panel, /Docs \(\{docs\.filter\(d => d\.is_required && !d\.is_submitted\)\.length\}\)/);
});
