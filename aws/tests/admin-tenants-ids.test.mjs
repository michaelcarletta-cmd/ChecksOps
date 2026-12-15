// The platform-owner admin screen shows the two ids a reviewed schedule has to name: each company's id and the signed-in
// owner's application user id. Both are read-only, come from data the screen already holds, and add no request.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const source = fs.readFileSync(path.join(REPO_ROOT, 'src/pages/admin/AdminTenants.tsx'), 'utf8');

test('the company tab shows the company id, read-only, with a copy button', () => {
  assert.match(source, /<Label>Company ID<\/Label>/);
  assert.match(source, /<Input value=\{tenant\.id\} readOnly className="font-mono" aria-label="Company ID" \/>/);
  assert.match(source, /aria-label="Copy company ID" onClick=\{\(\) => \{ navigator\.clipboard\.writeText\(tenant\.id\);/);
});

test('the page shows the signed-in owner their own application user id, only once the session supplied it', () => {
  // The id is the session's own (src/integrations/aws/client.ts sets user.id to the application user id).
  assert.match(source, /const userId = session\?\.user\?\.id;/);
  assert.match(source, /setOwnUserId\(userId \|\| ""\);/);
  assert.match(source, /\{ownUserId && \(/);
  assert.match(source, /aria-label="Copy your user ID" onClick=\{\(\) => \{ navigator\.clipboard\.writeText\(ownUserId\);/);
  const client = fs.readFileSync(path.join(REPO_ROOT, 'src/integrations/aws/client.ts'), 'utf8');
  assert.match(client, /id: applicationUserId,/);
});

test('the page stays behind the platform-owner gate and no id is written into the source', () => {
  assert.match(source, /setAuthorized\(isPlatformOwner\(email, userId\)\);/);
  assert.doesNotMatch(source, /[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/i);
});
