import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '../..');
const page = fs.readFileSync(path.join(ROOT, 'src/pages/CheckCommandCenter.tsx'), 'utf8');

test('Messages is an icon in the top bar, shows no message count and does not poll the unread total', () => {
  assert.doesNotMatch(page, /key: "messages"/, 'no Messages tile on the Checks page (owner 2026-12-22)');
  assert.match(page, /activeTab === "messages" && \(/, 'the messages still open on the Checks page');
  const header = fs.readFileSync(path.join(ROOT, 'src/components/white-label/WorkspaceHeader.tsx'), 'utf8');
  const link = header.slice(header.indexOf('export function WorkspaceMessagesLink'), header.indexOf('export function WorkspaceHeader('));
  assert.match(link, /to=\{`\$\{basePath\}\/checks\?tab=messages`\}/);
  assert.match(link, /aria-label="Messages"/);
  assert.doesNotMatch(link, /useQuery|Badge/);
  assert.doesNotMatch(page, /totalUnreadMessages/);
  assert.doesNotMatch(page, /get_total_unread_check_messages/);
  // Per-thread unread badges in the Messages tab are unchanged.
  const panel = fs.readFileSync(path.join(ROOT, 'src/components/check-messages/CheckMessagesPanel.tsx'), 'utf8');
  assert.match(panel, /unread/i);
});
