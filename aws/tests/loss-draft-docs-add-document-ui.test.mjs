// Loss draft Docs tab "Add document" (owner 2026-12-08, SQL 188) and the ChecksOps template flow on AWS.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import {
  LOSS_DRAFT_ADD_DOCUMENT_RPC,
  LOSS_DRAFT_DOC_AWS_UPDATE_COLUMNS,
  addLossDraftDocument,
  fileNameFromPath,
  isTemplateFilePath,
  lossDraftDocBucket,
  lossDraftDocUpdateValues,
} from '../../src/lib/lossDraftDocuments.ts';
import { WRITE_ALLOWLIST } from '../functions/api/write-allowlist.mjs';
import { SAFE_WRITE_RPCS } from '../functions/api/workflow-rpc.mjs';

const read = (path) => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8');
const manager = read('src/components/loss-draft/LossDraftDocsManager.tsx');

test('the client calls the SQL 188 route the API serves, with its argument names', async () => {
  assert.equal(LOSS_DRAFT_ADD_DOCUMENT_RPC, 'loss_draft_add_document');
  assert.ok(SAFE_WRITE_RPCS.has(LOSS_DRAFT_ADD_DOCUMENT_RPC));
  const calls = [];
  const client = { rpc: async (name, args) => { calls.push([name, args]); return { data: { id: 'doc-1', document_type: 'w9' }, error: null }; } };
  const out = await addLossDraftDocument(client, { lossDraftId: 'ld-1', documentType: ' w9 ', documentLabel: ' Contractor W-9 ' });
  assert.deepEqual(calls, [['loss_draft_add_document', { p_loss_draft_id: 'ld-1', p_document_type: 'w9', p_document_label: 'Contractor W-9' }]]);
  assert.deepEqual(out, { data: { id: 'doc-1', document_type: 'w9' }, error: null });
});

test('bad input is refused before the call; a server refusal is passed back', async () => {
  let called = 0;
  const client = { rpc: async () => { called += 1; return { data: null, error: { message: 'Sign in again to add a document.', code: 'not_authorized' } }; } };
  assert.equal((await addLossDraftDocument(client, { lossDraftId: 'x', documentType: '', documentLabel: 'A' })).error.code, 'invalid_field');
  assert.equal((await addLossDraftDocument(client, { lossDraftId: 'x', documentType: 'a'.repeat(101), documentLabel: 'A' })).error.code, 'invalid_field');
  assert.equal((await addLossDraftDocument(client, { lossDraftId: 'x', documentType: 'a', documentLabel: '  ' })).error.code, 'invalid_field');
  assert.equal((await addLossDraftDocument(client, { lossDraftId: 'x', documentType: 'a', documentLabel: 'b'.repeat(201) })).error.code, 'invalid_field');
  assert.equal(called, 0);
  const refused = await addLossDraftDocument(client, { lossDraftId: 'x', documentType: 'a'.repeat(100), documentLabel: 'b'.repeat(200) });
  assert.equal(called, 1);
  assert.deepEqual(refused, { data: null, error: { message: 'Sign in again to add a document.', code: 'not_authorized' } });
});

test('on AWS an update sends only the columns the loss_draft_documents route accepts', () => {
  const spec = WRITE_ALLOWLIST.loss_draft_documents;
  assert.deepEqual([...LOSS_DRAFT_DOC_AWS_UPDATE_COLUMNS].sort(), [...spec.columns].sort());
  const values = {
    file_path: 'docs/u/c/tpa-1.pdf', file_name: 'tpa-1.pdf', is_template_generated: true,
    is_submitted: true, submitted_at: '2026-12-08T00:00:00Z', submitted_by: 'u', file_id: null, signature_request_id: null,
  };
  assert.deepEqual(lossDraftDocUpdateValues(values, true), {
    file_path: 'docs/u/c/tpa-1.pdf', file_name: 'tpa-1.pdf', is_submitted: true, submitted_at: '2026-12-08T00:00:00Z',
  });
  assert.equal(lossDraftDocUpdateValues(values, false), values);
});

test('a generated template is read from claim-files by its path; an upload from loss-draft-documents', () => {
  assert.equal(isTemplateFilePath('docs/tenant/claim/tpa-1.pdf'), true);
  assert.equal(isTemplateFilePath('checks/claim/checksops-templates/lien.pdf'), true);
  assert.equal(isTemplateFilePath('claim/ld/doc/1-file.pdf'), false);
  assert.equal(isTemplateFilePath(null), false);
  assert.equal(lossDraftDocBucket({ file_path: 'docs/t/c/tpa-1.pdf' }), 'claim-files');
  assert.equal(lossDraftDocBucket({ file_path: 'c/ld/d/x.pdf', is_template_generated: true }), 'claim-files');
  assert.equal(lossDraftDocBucket({ file_path: 'c/ld/d/x.pdf' }), 'loss-draft-documents');
  assert.equal(fileNameFromPath('docs/t/c/tpa-1765.pdf'), 'tpa-1765.pdf');
  assert.equal(fileNameFromPath(''), 'document.pdf');
});

test('the Docs manager adds through the RPC on AWS and keeps the direct insert elsewhere', () => {
  assert.match(manager, /const aws = isAwsStaging\(\);/);
  assert.match(manager, /if \(aws\) \{[\s\S]*?addLossDraftDocument\(\s*supabase as unknown as LossDraftDocumentRpcClient,\s*\{ lossDraftId, documentType, documentLabel: label \},/);
  assert.match(manager, /\} else \{\s*const \{ data: inserted, error \} = await supabase\s*\.from\("loss_draft_documents"\)\s*\.insert\(/);
  assert.match(manager, /openTemplateFor\(preset, insertedId\);/);
});

test('the template flow reads signedUrl, names the file from its path and checks the update', () => {
  assert.match(manager, /const signedUrl: string \| undefined = data\.signedUrl \?\? data\.signed_url;/);
  assert.match(manager, /const fileName: string = data\.file_name \|\| fileNameFromPath\(data\.path\);/);
  assert.match(manager, /const \{ error: updErr \} = await supabase\s*\.from\("loss_draft_documents"\)\s*\.update\(lossDraftDocUpdateValues\(\{\s*file_path: data\.path,/);
  assert.match(manager, /if \(updErr\) throw updErr;\s*\}\s*\n\s*toast\(\{ title: "Template generated"/);
  assert.doesNotMatch(manager, /data\.signed_url\)/);
  // Every update of a row is filtered for AWS; every bucket comes from the path.
  const updates = manager.match(/\.update\(/g) ?? [];
  const filtered = manager.match(/\.update\(lossDraftDocUpdateValues\(/g) ?? [];
  assert.equal(updates.length - filtered.length, 1, 'only the is_submitted toggle sends unfiltered (allowlisted) columns');
  assert.match(manager, /\.update\(\{\s*is_submitted: !doc\.is_submitted,\s*submitted_at:/);
  assert.doesNotMatch(manager, /"claim-files" : "loss-draft-documents"/);
});
