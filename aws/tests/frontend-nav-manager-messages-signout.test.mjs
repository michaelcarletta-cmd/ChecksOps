import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';

// Owner 2026-12-22: Homeowner Upload is a choice in the upload window; Manager is a Settings tab; Partners is only in
// Settings → Partners; Messages is the top-right icon in place of Sign out; Sign out is only in Settings → Profile.
const read = (file) => fs.readFileSync(new URL(`../../${file}`, import.meta.url), 'utf8');
const page = read('src/pages/CheckCommandCenter.tsx');
const settings = read('src/components/white-label/WhiteLabelSettings.tsx');
const header = read('src/components/white-label/WorkspaceHeader.tsx');

test('the upload window offers Homeowner Upload beside Upload Check and keeps chosen photos when switching', () => {
  const start = page.indexOf('<Dialog open={uploadDialogOpen}');
  const dialog = page.slice(start, page.indexOf('</Dialog>', start));
  assert.match(dialog, /<TabsTrigger value="upload"[^>]*>.*Upload Check<\/TabsTrigger>/);
  assert.match(dialog, /<TabsTrigger value="homeowner"[^>]*>.*Homeowner Upload<\/TabsTrigger>/);
  assert.match(dialog, /<TabsContent value="upload" forceMount className="[^"]*data-\[state=inactive\]:hidden"/);
  assert.match(dialog, /<SendHomeownerUploadLink tenantId=\{tenantId \?\? undefined\} \/>/);
});

test('Manager is a Settings tab, and old Manager links on the Checks page go there', () => {
  assert.match(settings, /\{canAccessManager && <TabsTrigger value="manager"/);
  assert.match(settings, /<ManagerPanel tenantId=\{tenant\.id\} basePath=\{tenantBase\} \/>/);
  assert.match(page, /if \(activeTab === "manager"\) return <Navigate to=\{managerPath\} replace \/>;/);
  assert.match(page, /\/settings\?tab=manager`/);
});

test('Partners is only in Settings → Partners', () => {
  assert.doesNotMatch(page, /TenantPartnerManager/);
  assert.match(settings, /<TabsContent value="partners"[^>]*>\s*<TenantPartnerManager \/>/);
});

test('the top bars show Messages, and Sign out is only on the Profile tab', () => {
  assert.doesNotMatch(header, /LogOut|onSignOut/);
  // The Checks page's header links use the base the page is on: another base is redirected and loses ?tab=messages.
  assert.match(read('src/components/white-label/WhiteLabelCheckCenter.tsx'), /<WorkspaceHeader basePath=\{basePath \?\? location\.pathname\.replace\(/);
  const settingsHeader = settings.slice(settings.indexOf('<header'), settings.indexOf('</header>'));
  assert.match(settingsHeader, /<WorkspaceMessagesLink basePath=\{tenantBase\} \/>/);
  assert.doesNotMatch(settingsHeader, /signOut|LogOut/);
  assert.equal((settings.match(/<SignOutCard /g) || []).length, 1);
  const profile = settings.slice(settings.indexOf('<TabsContent value="profile"'), settings.indexOf('<TabsContent value="usage"'));
  assert.match(profile.slice(0, profile.indexOf('</TabsContent>')), /<SignOutCard loginPath=/);
});

test('phones get the sections as a swipe-in menu, in the owner\'s order, instead of the tile grid', () => {
  const menu = read('src/components/checks/MobileSectionMenu.tsx');
  assert.match(menu, /const MENU_ORDER = \["review", "endorsements", "ready", "deposited", "lossdraft", "fundsreceived", "fundsreleased", "outstanding"\];/);
  for (const key of menu.match(/const MENU_ORDER = \[(.*)\]/)[1].match(/\w+/g)) assert.ok(page.includes(`{ key: "${key}",`), key);
  assert.match(menu, /<SheetContent\s*side="left"/);
  assert.match(menu, /if \(direction === "right"\) setOpen\(true\);/);
  assert.match(page, /\{isMobile \? \(\s*<div[^>]*>\s*<MobileSectionMenu\s*sections=\{tiles\}\s*activeKey=\{activeTab\}/);
  assert.match(page, /onSelect=\{handleTabChange\}/);
  assert.match(page, /<div className="hidden md:grid md:grid-cols-4 xl:grid-cols-8 md:gap-3">\s*\{tiles\.map/);
  // One Upload window for both layouts: turning the phone must not close it.
  assert.equal(page.split('<Dialog open={uploadDialogOpen}').length, 2);
});
