// App Store review readiness for the iOS app (owner 2026-12-21: "Make the app fixes").
// - No sign-up inside the app: accounts are created on the website, so the in-app account
//   deletion rule (App Review Guideline 5.1.1(v)) does not apply to the app.
// - iPhone only: no iPad build, so no iPad review pass or iPad screenshots.
// - A privacy manifest (PrivacyInfo.xcprivacy) in the App target: no tracking, the data the app
//   collects for its own function, and the required-reason APIs it uses.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const PBX = 'mobile/ios/App/App.xcodeproj/project.pbxproj';

test('the app offers no sign-up: the link is website-only and /signup goes to login in the app', () => {
  const login = read('src/pages/checkops/CheckOpsLogin.tsx');
  assert.match(login, /\{!isNativeApp\(\) && <Button variant="ghost" size="sm" asChild className="text-xs text-muted-foreground"><Link to="\/signup">Need an account\? Create one<\/Link><\/Button>\}/);
  assert.equal(login.split('to="/signup"').length - 1, 1, 'one sign-up link, and it is the gated one');
  assert.match(read('src/App.tsx'), /<Route path="\/signup" element=\{isNativeApp\(\) \? <Navigate to="\/login" replace \/> : <Suspense fallback=\{<PageLoader \/>\}><CheckOpsSignup \/><\/Suspense>\} \/>/);
});

test('iPhone only: both build configurations target device family 1', () => {
  const pbx = read(PBX);
  assert.equal(pbx.split('TARGETED_DEVICE_FAMILY = 1;').length - 1, 2);
  assert.doesNotMatch(pbx, /TARGETED_DEVICE_FAMILY = "1,2"/);
});

test('the privacy manifest is in the App target and declares no tracking', () => {
  const pbx = read(PBX);
  const ref = pbx.match(/(\w{24}) \/\* PrivacyInfo\.xcprivacy \*\/ = \{isa = PBXFileReference; lastKnownFileType = text\.xml; path = PrivacyInfo\.xcprivacy; sourceTree = "<group>"; \};/);
  assert.ok(ref, 'file reference');
  const build = pbx.match(new RegExp(`(\\w{24}) \\/\\* PrivacyInfo\\.xcprivacy in Resources \\*\\/ = \\{isa = PBXBuildFile; fileRef = ${ref[1]} `));
  assert.ok(build, 'build file');
  const group = pbx.slice(pbx.indexOf('/* App */ = {'), pbx.indexOf('path = App;'));
  assert.ok(group.includes(`${ref[1]} /* PrivacyInfo.xcprivacy */,`), 'in the App group');
  const resources = pbx.slice(pbx.indexOf('isa = PBXResourcesBuildPhase;'), pbx.indexOf('/* End PBXResourcesBuildPhase section */'));
  assert.ok(resources.includes(`${build[1]} /* PrivacyInfo.xcprivacy in Resources */,`), 'copied into the app');
  // Every object id is defined once.
  for (const id of [ref[1], build[1]]) assert.equal(pbx.split(`${id} /* PrivacyInfo.xcprivacy`).length - 1, id === ref[1] ? 3 : 2);

  const manifest = read('mobile/ios/App/App/PrivacyInfo.xcprivacy');
  assert.match(manifest, /<key>NSPrivacyTracking<\/key>\s*<false\/>/);
  assert.match(manifest, /<key>NSPrivacyTrackingDomains<\/key>\s*<array\/>/);
  for (const type of ['Name', 'EmailAddress', 'OtherFinancialInfo', 'PhotosorVideos', 'OtherUserContent', 'DeviceID']) {
    assert.match(manifest, new RegExp(`<string>NSPrivacyCollectedDataType${type}</string>`));
  }
  assert.doesNotMatch(manifest, /<key>NSPrivacyCollectedDataTypeTracking<\/key>\s*<true\/>/, 'nothing collected for tracking');
  assert.match(manifest, /NSPrivacyAccessedAPICategoryUserDefaults<\/string>\s*<key>NSPrivacyAccessedAPITypeReasons<\/key>\s*<array>\s*<string>CA92\.1<\/string>/);
  assert.match(manifest, /NSPrivacyAccessedAPICategoryFileTimestamp<\/string>\s*<key>NSPrivacyAccessedAPITypeReasons<\/key>\s*<array>\s*<string>C617\.1<\/string>/);
});

test('Info.plist keeps the review essentials: permission texts and the export-compliance answer', () => {
  const plist = read('mobile/ios/App/App/Info.plist');
  for (const key of ['NSFaceIDUsageDescription', 'NSCameraUsageDescription', 'NSPhotoLibraryUsageDescription']) {
    assert.match(plist, new RegExp(`<key>${key}</key>\\s*<string>[^<]{20,}</string>`));
  }
  assert.match(plist, /<key>ITSAppUsesNonExemptEncryption<\/key>\s*<false\/>/);
});
