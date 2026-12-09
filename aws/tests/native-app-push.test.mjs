// The iOS/Android app can receive push notifications (@capacitor/push-notifications). It is off
// until a build lists the platform in VITE_NATIVE_PUSH_PLATFORMS (production: ios): iOS needs the Push capability
// and entitlement, Android needs Firebase (registering without it crashes), both need the server's
// push-register-device function. After sign-in it asks permission, registers, sends the token and
// opens only in-app paths from a tapped notification.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import {
  PUSH_REGISTER_FUNCTION,
  checkFilePath,
  enabledPushPlatforms,
  notificationCheckTarget,
  safeNotificationLink,
  startNativePush,
  tenantSlugFromPath,
} from '../../src/lib/nativePush.ts';
import { buildApnsPayload } from '../functions/api/apns.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

function fakeApp({ platform = 'ios', permission = 'prompt', afterRequest = 'granted' } = {}) {
  const calls = [];
  const handlers = {};
  const plugin = {
    checkPermissions: async () => { calls.push('check'); return { receive: permission }; },
    requestPermissions: async () => { calls.push('request'); return { receive: afterRequest }; },
    register: async () => { calls.push('register'); },
    addListener: async (event, fn) => { handlers[event] = fn; return { remove: () => { calls.push(`remove:${event}`); } }; },
  };
  const win = { Capacitor: { isNativePlatform: () => true, getPlatform: () => platform, Plugins: { PushNotifications: plugin } } };
  return { win, calls, handlers };
}

test('push is off unless the build lists the platform', () => {
  assert.deepEqual([...enabledPushPlatforms(undefined)], []);
  assert.deepEqual([...enabledPushPlatforms('')], []);
  assert.deepEqual([...enabledPushPlatforms(' iOS , android,web ')].sort(), ['android', 'ios']);
  assert.doesNotMatch(read('.env.aws.example'), /VITE_NATIVE_PUSH_PLATFORMS/, 'staging builds keep push off');
  // Production builds turn push on for iOS only: Android waits for Firebase (google-services.json).
  const codemagic = read('codemagic.yaml');
  assert.deepEqual(codemagic.match(/VITE_NATIVE_PUSH_PLATFORMS=.*/g), ['VITE_NATIVE_PUSH_PLATFORMS=ios']);
  const production = codemagic.slice(codemagic.indexOf('&build_web_production'), codemagic.indexOf('&install_capacitor'));
  assert.match(production, /VITE_NATIVE_PUSH_PLATFORMS=ios\n/);
  assert.ok(!fs.existsSync(path.join(ROOT, 'mobile/android/app/google-services.json')), 'no Firebase yet, so Android stays off');
});

test('only in-app paths open from a notification', () => {
  assert.equal(safeNotificationLink({ link: '/checks/abc?tab=messages' }), '/checks/abc?tab=messages');
  for (const bad of ['https://evil.example', '//evil.example/x', '/\\evil.example', 'checks/1', '/a b', '/x\n', 5, null]) {
    assert.equal(safeNotificationLink({ link: bad }), null, String(bad));
  }
  assert.equal(safeNotificationLink(undefined), null);
  assert.equal(safeNotificationLink({ link: `/${'a'.repeat(600)}` }), null);
});

test('nothing happens on the website, on a platform that is off, or without the plugin', async () => {
  const opts = { registerDevice: async () => assert.fail('no register'), openLink: () => assert.fail('no open') };
  await startNativePush({ ...opts, win: {}, enabled: new Set(['ios']) });
  const off = fakeApp({ platform: 'android' });
  await startNativePush({ ...opts, win: off.win, enabled: new Set(['ios']) });
  assert.deepEqual(off.calls, [], 'android is not asked when only ios is on');
  const noPlugin = { Capacitor: { isNativePlatform: () => true, getPlatform: () => 'ios', Plugins: {} } };
  await startNativePush({ ...opts, win: noPlugin, enabled: new Set(['ios']) });
});

test('asks once, registers, sends the token and opens a tapped notification', async () => {
  const app = fakeApp({ platform: 'ios', permission: 'prompt', afterRequest: 'granted' });
  const sent = [];
  const opened = [];
  const stop = await startNativePush({
    win: app.win,
    enabled: new Set(['ios']),
    registerDevice: async (token, platform) => { sent.push([token, platform]); },
    openLink: (p) => opened.push(p),
  });
  assert.deepEqual(app.calls, ['check', 'request', 'register']);
  app.handlers.registration({ value: 'tok-1' });
  app.handlers.pushNotificationActionPerformed({ notification: { data: { link: '/checks/42' } } });
  app.handlers.pushNotificationActionPerformed({ notification: { data: { link: 'https://evil.example' } } });
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(sent, [['tok-1', 'ios']]);
  assert.deepEqual(opened, ['/checks/42']);
  stop();
  assert.equal(app.calls.filter((c) => c.startsWith('remove:')).length, 3);
});

test('a refused permission registers nothing', async () => {
  const app = fakeApp({ platform: 'android', permission: 'prompt', afterRequest: 'denied' });
  await startNativePush({ win: app.win, enabled: new Set(['android']), registerDevice: async () => assert.fail(), openLink: () => {} });
  assert.deepEqual(app.calls, ['check', 'request']);
  const denied = fakeApp({ permission: 'denied' });
  await startNativePush({ win: denied.win, enabled: new Set(['ios']), registerDevice: async () => assert.fail(), openLink: () => {} });
  assert.deepEqual(denied.calls, ['check'], 'a past "no" is not asked again');
});

test('the app shell wires push in: plugin, iOS token hand-off, signed-in registration', () => {
  const pkg = JSON.parse(read('mobile/package.json'));
  assert.equal(pkg.dependencies['@capacitor/push-notifications'], '8.1.3');
  assert.match(read('mobile/ios/App/CapApp-SPM/Package.swift'), /\.product\(name: "CapacitorPushNotifications", package: "CapacitorPushNotifications"\)/);
  assert.match(read('mobile/android/capacitor.settings.gradle'), /include ':capacitor-push-notifications'/);
  assert.match(read('mobile/android/app/capacitor.build.gradle'), /implementation project\(':capacitor-push-notifications'\)/);
  const delegate = read('mobile/ios/App/App/AppDelegate.swift');
  assert.match(delegate, /didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data\) \{\s*NotificationCenter\.default\.post\(name: \.capacitorDidRegisterForRemoteNotifications, object: deviceToken\)/);
  assert.match(delegate, /didFailToRegisterForRemoteNotificationsWithError error: Error\) \{\s*NotificationCenter\.default\.post\(name: \.capacitorDidFailToRegisterForRemoteNotifications, object: error\)/);
  // The App ID has Push since 2026-11-21, so the app carries the aps-environment entitlement
  // (production: App Store and TestFlight builds) in both build configurations.
  const pbx = read('mobile/ios/App/App.xcodeproj/project.pbxproj');
  assert.equal(pbx.match(/CODE_SIGN_ENTITLEMENTS = App\/App\.entitlements;/g)?.length, 2);
  assert.match(read('mobile/ios/App/App/App.entitlements'), /<key>aps-environment<\/key>\s*<string>production<\/string>/);
  assert.equal(PUSH_REGISTER_FUNCTION, 'push-register-device');
  const component = read('src/components/NativePushRegistration.tsx');
  assert.match(component, /if \(!userId\) return;/, 'only after sign-in');
  assert.match(component, /supabase\.functions\.invoke\(PUSH_REGISTER_FUNCTION, \{ body: \{ token, platform \} \}\)/);
  assert.match(read('src/App.tsx'), /<AuthProvider>\s*<RemoteChangeCursor \/>\s*<NativePushRegistration \/>/);
});

const CHECK = '5f0c3a5e-1b2c-4d3e-8f90-123456789abc';
const CLAIM = '0d6c1f6e-2a3b-4c5d-9e8f-abcdef012345';

// What iOS hands the app on a tap: the whole APNs payload (request.content.userInfo), as built by
// the server's buildApnsPayload, with the server's data object nested under "data".
const tapped = (data) => JSON.parse(buildApnsPayload({ outbox_id: 'o-1', kind: 'money', title: 'T', body: 'B', data }));

test('a tapped notification about a check opens that check file; the reminder opens it on the claim ledger', () => {
  for (const type of ['endorsement_signed', 'transfer_completed', 'check_message', 'shared_check_message']) {
    assert.deepEqual(notificationCheckTarget(tapped({ type, check_id: CHECK })), { checkId: CHECK, tab: 'endorsements' }, type);
  }
  assert.deepEqual(
    notificationCheckTarget(tapped({ type: 'claim_outstanding', claim_id: CLAIM, check_id: CHECK })),
    { checkId: CHECK, tab: 'outstanding' },
  );
  // Android hands the data fields themselves (strings), and may carry the object as JSON text.
  assert.deepEqual(notificationCheckTarget({ type: 'check_message', check_id: CHECK.toUpperCase() }), { checkId: CHECK, tab: 'endorsements' });
  assert.deepEqual(notificationCheckTarget({ data: JSON.stringify({ type: 'claim_outstanding', check_id: CHECK }) }), { checkId: CHECK, tab: 'outstanding' });
  // No check: a signed document, a paid invoice, a reminder whose claim has no check id, or a bad id.
  for (const data of [{ type: 'document_signed', signature_request_id: CHECK }, { type: 'invoice_paid', invoice_id: CHECK },
    { type: 'claim_outstanding', claim_id: CLAIM, check_id: null }, { type: 'check_message', check_id: '../x' }]) {
    assert.equal(notificationCheckTarget(tapped(data)), null, data.type);
  }
  for (const bad of [undefined, null, 'x', 5, { data: '{not json' }]) assert.equal(notificationCheckTarget(bad), null);
});

test('the check file opens on the company\'s own Checks page, never on a sign-in or public page', () => {
  assert.equal(tenantSlugFromPath('/acme-roofing/checks'), 'acme-roofing');
  assert.equal(tenantSlugFromPath('/acme/payments/x'), 'acme');
  for (const p of ['/', '/login', '/acme/login', '/h/claim/t', '/invoice/t', '/vendor-ops/wallet', '/mortgage-ops', '/admin/tenants', '', '/a b/checks']) {
    assert.equal(tenantSlugFromPath(p), null, p);
  }
  assert.equal(checkFilePath('acme', { checkId: CHECK, tab: 'endorsements' }), `/acme/checks?id=${CHECK}`);
  assert.equal(checkFilePath('acme', { checkId: CHECK, tab: 'outstanding' }), `/acme/checks?tab=outstanding&id=${CHECK}`);
  // Every top-level route in src/App.tsx other than "/:slug/*" is treated as not a company page.
  const app = read('src/App.tsx');
  const firstSegments = new Set([...app.matchAll(/<Route path="\/([a-z0-9-]+)/g)].map((m) => m[1]));
  for (const segment of firstSegments) assert.equal(tenantSlugFromPath(`/${segment}/checks`), null, segment);
});

test('a tap opens the link if there is one, else the check file; the Checks page opens ?id=', async () => {
  const app = fakeApp({ platform: 'ios', permission: 'granted' });
  const links = [];
  const checks = [];
  await startNativePush({
    win: app.win,
    enabled: new Set(['ios']),
    registerDevice: async () => {},
    openLink: (p) => links.push(p),
    openCheck: (t) => checks.push(t),
  });
  app.handlers.pushNotificationActionPerformed({ notification: { data: tapped({ type: 'check_message', check_id: CHECK }) } });
  app.handlers.pushNotificationActionPerformed({ notification: { data: { link: '/acme/checks', data: { check_id: CHECK } } } });
  app.handlers.pushNotificationActionPerformed({ notification: { data: tapped({ type: 'invoice_paid', invoice_id: CHECK }) } });
  assert.deepEqual(links, ['/acme/checks']);
  assert.deepEqual(checks, [{ checkId: CHECK, tab: 'endorsements' }]);

  const component = read('src/components/NativePushRegistration.tsx');
  assert.match(component, /openCheck: \(target\) => \{\s*const slug = tenantSlugFromPath\(pathnameRef\.current\);\s*if \(slug\) navigate\(checkFilePath\(slug, target\)\);\s*else pendingRef\.current = target;/);
  assert.match(component, /const slug = tenantSlugFromPath\(location\.pathname\);\s*if \(!slug\) return;\s*pendingRef\.current = null;\s*navigate\(checkFilePath\(slug, pending\)\);/, 'a tap made while signing in opens once the company page shows');
  const page = read('src/pages/CheckCommandCenter.tsx');
  assert.match(page, /const linkedCheckId = listView\.selected;[\s\S]{0,200}if \(!linkedCheckId\) return;\s*setSelectedCheck\(linkedCheckId\);\s*patchListView\(\{ selected: null \}, \{ replace: true \}\);/);
});
