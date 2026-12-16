import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

// CloudFormation refuses a template whose Description is longer than 1024 characters
// (staging create run 49798052817 failed with "'Description' length is greater than 1024").
function foldedDescription(path) {
  const text = fs.readFileSync(path, 'utf8');
  const match = text.match(/^Description: >\n((?: {2}.*\n|\n)+?)\n[A-Z]/m);
  assert.ok(match, `${path} has a folded Description`);
  return match[1].split('\n').map((line) => line.trim()).filter(Boolean).join(' ');
}

for (const env of ['staging', 'production']) {
  test(`the ${env} endorsement reminders template Description fits CloudFormation's 1024-character limit`, () => {
    const description = foldedDescription(`aws/${env}/endorsement-reminders-schedule.yaml`);
    assert.ok(description.length <= 1024, `${env} Description is ${description.length} characters`);
    assert.match(description, /It moves no money\./);
  });
}
