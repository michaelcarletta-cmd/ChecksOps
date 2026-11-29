// Owner, 2026-11-29, on the check detail panel: "change the View Check Images to just Check images";
// "Remove the colored endorsements in progress, ready for deposit, deposited in all sections";
// "Move the delete button somewhere where a user will not accidentally click it"; "Change Payee
// Endorsements to just Endorsements"; "On mobile only, Leave Overview as its own tab and then next
// to overview include a drop down that has Endorsements, Funds, Files, Project Timeline, Partners".
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const src = readFileSync(new URL('../../src/pages/CheckCommandCenter.tsx', import.meta.url), 'utf8');
const panel = src.slice(src.indexOf('function CheckDetailPanel('), src.indexOf('function DetailRow('));
const header = panel.slice(panel.indexOf('<CardHeader className="pb-2">'), panel.indexOf('</CardHeader>'));
const adminTools = panel.slice(panel.indexOf('Admin tools — hidden by default'));

test('the header button reads "Check images"', () => {
  assert.match(header, /<ViewCheckImageButton[\s\S]*?label="Check images"/);
});

test('the header shows no status badge', () => {
  assert.doesNotMatch(header, /statusColors\[check\.status\]/);
  assert.doesNotMatch(header, /prettifyStatus\(/);
});

test('Delete Check is not in the header; it stays under Admin tools', () => {
  assert.doesNotMatch(header, /<AdminDeleteCheckButton/);
  assert.match(adminTools, /<details className="group">[\s\S]*<AdminDeleteCheckButton/);
});

test('the endorsements tab is labelled "Endorsements"', () => {
  assert.doesNotMatch(panel, /Payee Endorsements/);
  assert.match(panel, /<TabsTrigger value="endorsements"[^>]*>\s*Endorsements\s/);
});

test('phones get Overview plus one menu holding every other section', () => {
  const start = panel.indexOf('data-check-detail-mobile-tabs');
  assert.ok(start > 0);
  const mobile = panel.slice(start, panel.indexOf('<TabsList', start));
  assert.match(panel, /const isMobileDetail = useIsMobile\(\);/);
  assert.match(panel, /\{isMobileDetail && \(\s*<div[^>]*data-check-detail-mobile-tabs/);
  assert.match(mobile, /onClick=\{\(\) => setDetailTab\("overview"\)\}/);
  assert.match(mobile, /<Select value=\{detailTab === "overview" \? "" : detailTab\} onValueChange=\{setDetailTab\}>/);
  const values = [...mobile.matchAll(/<SelectItem value="([a-z]+)"/g)].map((m) => m[1]);
  assert.deepEqual(values, ['endorsements', 'funds', 'files', 'partners', 'schedule', 'audit']);
  assert.match(mobile, /\{showAuditTab && <SelectItem value="audit"/);
  // Every menu entry has a panel to show.
  for (const value of values) assert.match(panel, new RegExp(`<TabsContent value="${value}"`), value);
  // The full tab strip is what wider screens keep.
  assert.match(mobile, /className=\{isMobileDetail \? "hidden" : "w-full overflow-x-auto scrollbar-hide"\}/);
});
