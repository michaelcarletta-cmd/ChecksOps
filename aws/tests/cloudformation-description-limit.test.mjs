import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

// CloudFormation refuses a template whose top-level Description is longer than 1024 characters
// (CreateStack ValidationError "Template format error: 'Description' length is greater than 1024").
// The production ClaimTitan sync schedule's first create run (50844894473) was refused that way
// before anything was created; this test catches it before a template reaches a guarded run.
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const LIMIT = 1024;

// The top-level Description as CloudFormation reads it: a folded block scalar (`>`, lines joined
// with spaces, one trailing newline kept) or a single-line plain or quoted scalar.
export function topLevelDescription(text) {
  const lines = text.split('\n');
  const i = lines.findIndex((l) => /^Description:/.test(l));
  if (i < 0) return null;
  const head = lines[i].slice('Description:'.length).trim();
  if (head === '>' || head === '>-') {
    const body = [];
    for (const l of lines.slice(i + 1)) {
      if (l !== '' && !/^\s/.test(l)) break;
      body.push(l.trim());
    }
    while (body.length && body[body.length - 1] === '') body.pop();
    return body.join(' ') + (head === '>' ? '\n' : '');
  }
  return head.replace(/^'(.*)'$/, '$1').replace(/^"(.*)"$/, '$1');
}

const templates = ['aws/staging', 'aws/production']
  .flatMap((dir) => fs.readdirSync(path.join(REPO_ROOT, dir)).filter((f) => f.endsWith('.yaml')).map((f) => `${dir}/${f}`))
  .filter((rel) => fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8').startsWith('AWSTemplateFormatVersion'));

test('the folded Description reader matches CloudFormation on a known template', () => {
  assert.equal(topLevelDescription("AWSTemplateFormatVersion: '2010-09-09'\nDescription: >\n  one two\n  three\n\nResources: {}\n"), 'one two three\n');
  assert.equal(topLevelDescription("Description: 'short'\n"), 'short');
});

test('every staging and production schedule template has a Description CloudFormation accepts', () => {
  const schedules = templates.filter((rel) => rel.includes('schedule'));
  assert.ok(schedules.includes('aws/production/claimtitan-sync-schedule.yaml'));
  assert.ok(schedules.length >= 15, `found ${schedules.length}`);
  for (const rel of schedules) {
    const d = topLevelDescription(fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8'));
    assert.ok(d === null || d.length <= LIMIT, `${rel}: Description is ${d && d.length} characters (limit ${LIMIT})`);
  }
});
