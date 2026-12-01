import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p));

test('the logo follows the active theme unless a surface fixes it', () => {
  const source = read('src/components/marketing/CheckOpsLogo.tsx').toString('utf8');
  assert.match(source, /const \{ theme \} = useTheme\(\);/);
  assert.match(source, /\(variant \?\? theme\) === "light" \? logoLight : logoDark/);
  assert.doesNotMatch(source, /variant = "dark"/, 'no fixed default: a light page must get the dark-lettered mark');
});

test('light and dark surfaces get different artwork', () => {
  const light = read('src/assets/checksops-logo-light.png');
  const dark = read('src/assets/checksops-logo-dark.png');
  assert.ok(!light.equals(dark), 'the light-surface logo was a copy of the white-lettered one');
  // PNG signature + IHDR: both marks share one canvas so layouts do not shift between themes.
  for (const png of [light, dark]) {
    assert.equal(png.readUInt32BE(16), 1536);
    assert.equal(png.readUInt32BE(20), 318);
  }
});

test('the marketing home page keeps the white-lettered mark on its dark green bar', () => {
  const page = read('src/pages/marketing/CheckCenterMarketing.tsx').toString('utf8');
  assert.match(page, /<CheckOpsLogo variant="dark" \/>/);
});
