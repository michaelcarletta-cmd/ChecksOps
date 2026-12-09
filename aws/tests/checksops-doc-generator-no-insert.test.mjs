// The ChecksOps template generator (generate-checksops-doc) writes no loss_draft_documents row.
// Owner 2026-12-09: documents.mjs fix after the loss draft Docs tab Add document work (SQL 188).
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { test } from 'node:test';

const read = (path) => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8');
const DOC_SRC = read('aws/functions/api/documents.mjs');

const handlerSource = () => {
  const start = DOC_SRC.indexOf('export const handleGenerateChecksopsDoc');
  const end = DOC_SRC.indexOf('export const handleGenerateDocument');
  assert.ok(start >= 0 && end > start, 'handleGenerateChecksopsDoc is followed by handleGenerateDocument');
  return DOC_SRC.slice(start, end);
};

test('the template generator issues no INSERT and swallows no query error', () => {
  const src = handlerSource();
  assert.doesNotMatch(src, /INSERT\s+INTO/i);
  assert.doesNotMatch(src, /loss_draft_documents\s*\(/);
  assert.doesNotMatch(src, /\.catch\(\(\)\s*=>\s*\{\s*\}\)/);
  // Its only query is the claim read.
  assert.equal((src.match(/client\.query\(/g) || []).length, 1);
  assert.match(src, /SELECT id, claim_number, policyholder_address\s+FROM public\.claims/);
});

test('the template generator keeps its response contract for the Docs tab', () => {
  const src = handlerSource();
  assert.match(src, /const uploaded = await putPdf\(rel, bytes\);/);
  for (const field of ['ok: true', 'statusCode: 200', 'path: uploaded.path', 'signedUrl: uploaded.url', 'template,', "engine: 'aws_pdf_lib'"]) {
    assert.ok(src.includes(field), `response keeps ${field}`);
  }
  assert.match(src, /\{ write: true, commit: true \}\);\s*$/);
  // The Docs tab stores the generated path on the document row it already holds.
  const manager = read('src/components/loss-draft/LossDraftDocsManager.tsx');
  assert.match(manager, /invoke\("generate-checksops-doc"/);
  assert.match(manager, /file_path: data\.path/);
});

test('the removed insert named columns loss_draft_documents never had', () => {
  const sql = readdirSync(new URL('../../supabase/migrations/', import.meta.url))
    .filter((f) => f.endsWith('.sql'))
    .map((f) => read(`supabase/migrations/${f}`))
    .join('\n');
  const create = sql.match(/CREATE TABLE public\.loss_draft_documents \(([\s\S]*?)\n\);/);
  assert.ok(create, 'the table definition is in the migrations');
  const columns = new Set(create[1].split('\n').map((l) => l.trim().split(/\s+/)[0]).filter(Boolean));
  for (const match of sql.matchAll(/ALTER TABLE public\.loss_draft_documents([\s\S]*?);/g)) {
    for (const add of match[1].matchAll(/ADD COLUMN (?:IF NOT EXISTS )?(\w+)/gi)) columns.add(add[1]);
  }
  for (const missing of ['claim_id', 'doc_type', 'created_by']) assert.ok(!columns.has(missing), `${missing} is not a column`);
  for (const present of ['loss_draft_id', 'document_type', 'document_label', 'file_path', 'file_name']) assert.ok(columns.has(present), `${present} is a column`);
});

test('documents.mjs no longer imports randomUUID', () => {
  assert.doesNotMatch(DOC_SRC, /randomUUID/);
});
