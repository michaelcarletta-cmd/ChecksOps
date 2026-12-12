// The iOS/Android app opens on a black screen with the logo fading in, and a session restored at
// launch is unlocked with Face ID (Touch ID, fingerprint or the passcode as the fallback) before
// anything shows; the lock asks again after a few minutes in the background (owner 2026-12-09).
// The website runs none of it (no window.Capacitor).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import {
  LAUNCH_MAX_MS,
  LOCK_AFTER_MS,
  LOGO_INTRO_MS,
  availableUnlock,
  biometryLabel,
  isLaunchPath,
  lockOnResume,
  nativeAppLifecycle,
  nativeBiometric,
  verifyUnlock,
} from '../../src/lib/nativeAppLock.ts';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

function fakeWin({ native = true, plugins = {} } = {}) {
  return { Capacitor: { isNativePlatform: () => native, Plugins: plugins } };
}

test('the plugins are reached in the app only', () => {
  const NativeBiometric = { isAvailable: async () => ({ isAvailable: true }) };
  const App = { addListener: () => ({ remove() {} }) };
  assert.equal(nativeBiometric(fakeWin({ plugins: { NativeBiometric } })), NativeBiometric);
  assert.equal(nativeAppLifecycle(fakeWin({ plugins: { App } })), App);
  assert.equal(nativeBiometric(fakeWin({ native: false, plugins: { NativeBiometric } })), null, 'website');
  assert.equal(nativeBiometric(undefined), null);
  assert.equal(nativeBiometric(fakeWin()), null, 'plugin missing');
});

test('the unlock is named after what the phone has', () => {
  assert.equal(biometryLabel(2), 'Face ID');
  assert.equal(biometryLabel(1), 'Touch ID');
  assert.equal(biometryLabel(3), 'fingerprint');
  assert.equal(biometryLabel(0), 'Face ID');
  assert.equal(biometryLabel(undefined), 'Face ID');
});

test('the lock asks again only after a few minutes in the background', () => {
  assert.equal(LOCK_AFTER_MS, 180000);
  assert.equal(lockOnResume(null), false, 'no pause seen');
  assert.equal(lockOnResume(5000), false, 'a quick switch to another app');
  assert.equal(lockOnResume(LOCK_AFTER_MS - 1), false);
  assert.equal(lockOnResume(LOCK_AFTER_MS), true);
  assert.equal(lockOnResume(60 * 60 * 1000), true);
  assert.equal(lockOnResume(Number.NaN), false);
});

test('the launch screen stays up only on the way into the app', () => {
  for (const p of ['/', '/login', '/login/']) assert.equal(isLaunchPath(p), true, p);
  for (const p of ['/acme/checks', '/admin/tenants', '/signup', '/endorse']) assert.equal(isLaunchPath(p), false, p);
  assert.equal(LAUNCH_MAX_MS, 10000);
});

test('availability: with the passcode fallback; none, missing or failing opens without a lock', async () => {
  const seen = [];
  const face = { isAvailable: async (o) => { seen.push(o); return { isAvailable: true, biometryType: 2 }; } };
  assert.deepEqual(await availableUnlock(face), { label: 'Face ID' });
  assert.deepEqual(seen, [{ useFallback: true }]);
  assert.equal(await availableUnlock({ isAvailable: async () => ({ isAvailable: false, biometryType: 0 }) }), null);
  assert.equal(await availableUnlock({ isAvailable: async () => { throw new Error('no'); } }), null);
  assert.equal(await availableUnlock(null), null);
});

test('verify: true when verified, false when it fails or is cancelled', async () => {
  const calls = [];
  const ok = { verifyIdentity: async (o) => { calls.push(o); } };
  assert.equal(await verifyUnlock(ok, 'Face ID'), true);
  assert.equal(calls[0].useFallback, true);
  assert.equal(calls[0].reason, 'Unlock ChecksOps');
  assert.match(calls[0].subtitle, /Face ID/);
  assert.equal(await verifyUnlock({ verifyIdentity: async () => { throw new Error('cancel'); } }, 'Face ID'), false);
});

test('the gate: website renders nothing; restored session locks, a fresh sign-in does not; sign out is offered', () => {
  const src = read('src/components/NativeAppGate.tsx');
  assert.match(src, /export function NativeAppGate\(\) \{\s*if \(!isNativeApp\(\)\) return null;/);
  assert.match(src, /setLocked\(!sawSignedOutRef\.current\)/, 'only a session restored at launch is locked');
  assert.match(src, /if \(!result\) setLocked\(false\);/, 'no biometrics or passcode: open, never locked out');
  assert.match(src, /lockOnResume\(away\)/);
  assert.match(src, /Unlock with \{unlock\.label\}/);
  assert.match(src, /await signOut\(\);\s*navigate\("\/login", \{ replace: true \}\);/);
  assert.match(src, /const visible = !introDone \|\| launching \|\| locked;/, 'the logo always plays out');
  assert.match(src, /if \(locked && unlock && !failed && introDone\) void promptUnlock/, 'Face ID only after the logo');
  assert.equal(LOGO_INTRO_MS, 2200);
  assert.match(read('src/App.tsx'), /<NativePushRegistration \/>\s*<NativeAppGate \/>/);
  const css = read('src/index.css');
  assert.match(css, /html\.native-app \.native-launch-curtain \{[^}]*background: #000;/);
  assert.match(css, /@keyframes native-logo-rise \{\s*from \{ opacity: 0;/);
  // The logo comes into focus out of a haze and never changes size (owner 2026-12-12).
  assert.match(css, /html\.native-app \.native-launch-logo \{[^}]*animation: native-logo-haze 1600ms [^;]* backwards;/);
  const hazeAt = css.indexOf('@keyframes native-logo-haze');
  const haze = css.slice(hazeAt, css.indexOf('\n}\n', hazeAt) + 2);
  assert.match(haze, /0% \{ opacity: 0; filter: blur\(14px\) brightness\(0\.35\); \}/);
  assert.match(haze, /100% \{ opacity: 1; filter: blur\(0\) brightness\(1\); \}/);
  assert.doesNotMatch(haze, /scale|transform/, 'no size change');
  // The curtain covers the whole screen, and the page cannot sit wider than it.
  assert.match(css, /html\.native-app \.native-launch-curtain \{[^}]*width: 100vw;\s*height: 100dvh;/);
  assert.match(css, /html\.native-app \{[^}]*overflow-x: hidden;/);
});

test('the app shell: plugins wired on iOS and Android, Face ID text, black start', () => {
  const pkg = JSON.parse(read('mobile/package.json'));
  assert.equal(pkg.dependencies['@capgo/capacitor-native-biometric'], '8.9.3');
  assert.equal(pkg.dependencies['@capacitor/app'], '8.1.2');
  const spm = read('mobile/ios/App/CapApp-SPM/Package.swift');
  assert.match(spm, /\.product\(name: "CapgoCapacitorNativeBiometric", package: "CapgoCapacitorNativeBiometric"\)/);
  assert.match(spm, /\.product\(name: "CapacitorApp", package: "CapacitorApp"\)/);
  assert.match(read('mobile/android/capacitor.settings.gradle'), /include ':capgo-capacitor-native-biometric'/);
  assert.match(read('mobile/android/app/capacitor.build.gradle'), /implementation project\(':capacitor-app'\)/);
  assert.match(read('mobile/ios/App/App/Info.plist'), /<key>NSFaceIDUsageDescription<\/key>\s*<string>[^<]+<\/string>/);
  assert.equal(JSON.parse(read('mobile/capacitor.config.json')).backgroundColor, '#000000');
  const launch = read('mobile/ios/App/App/Base.lproj/LaunchScreen.storyboard');
  assert.match(launch, /<color key="backgroundColor" white="0\.0" alpha="1"/);
  assert.doesNotMatch(launch, /image="Splash"/, 'the logo appears in the app, out of the dark');
});
