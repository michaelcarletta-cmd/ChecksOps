/**
 * Back-photo endorsement guide (owner 2026-12-14: "Back photo should show where the endorsing line will need
 * to be photographed so the system always has the signature line in the same area").
 *
 * The crop screen for the back of a check draws a dashed "Endorse here" box. It must be exactly where the
 * deposit renderers stamp the signatures: the browser renderer (src/lib/endorsementDepositRender.ts with the
 * default override in src/lib/endorsementLayout.ts) and the AWS compositor (aws/functions/api/endorsement-composite.mjs).
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_OVERRIDE,
  ENDORSEMENT_WIDTH_PCT,
  ZONE_BOTTOM_PCT,
  ZONE_TOP_PCT,
} from '../functions/api/endorsement-composite.mjs';
import { endorsementPhotoGuideBox } from '../../src/lib/endorsementPhotoGuide.ts';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const constant = (src, name) => Number(src.match(new RegExp(`export const ${name} = ([0-9.]+);`))[1]);

test('the browser renderer and the AWS compositor stamp in the same area', () => {
  const render = read('src/lib/endorsementDepositRender.ts');
  const layout = read('src/lib/endorsementLayout.ts');
  assert.equal(constant(render, 'ZONE_TOP_PCT'), ZONE_TOP_PCT);
  assert.equal(constant(render, 'ZONE_BOTTOM_PCT'), ZONE_BOTTOM_PCT);
  assert.equal(constant(render, 'ENDORSEMENT_WIDTH_PCT'), ENDORSEMENT_WIDTH_PCT);
  const defaultX = Number(layout.match(/DEFAULT_ENDORSEMENT_OVERRIDE[^{]*\{\s*xPct: ([0-9.]+),/)[1]);
  assert.equal(defaultX, DEFAULT_OVERRIDE.xPct);
});

test('the guide box is the stamped area: centred on the default x, the endorsement width, the safe zone height', () => {
  const box = endorsementPhotoGuideBox({
    xPct: DEFAULT_OVERRIDE.xPct,
    widthPct: ENDORSEMENT_WIDTH_PCT,
    topPct: ZONE_TOP_PCT,
    bottomPct: ZONE_BOTTOM_PCT,
  });
  const close = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} vs ${b}`);
  close(box.left, 0.27);
  close(box.width, 0.22);
  close(box.top, 0.15);
  close(box.height, 0.77);
  close(box.left + box.width / 2, DEFAULT_OVERRIDE.xPct);
  // Never outside the photo.
  const edge = endorsementPhotoGuideBox({ xPct: 0.05, widthPct: 0.22, topPct: -0.1, bottomPct: 1.2 });
  assert.deepEqual(edge, { left: 0, top: 0, width: 0.16, height: 1 });
});

test('the back crop screen draws the guide from those constants and offers a 180 degree turn', () => {
  const src = read('src/components/checks/CheckImageCropper.tsx');
  assert.match(src, /side\?: "front" \| "back";/);
  assert.match(src, /const showEndorsementGuide = side \? side === "back" : \/\\bback\\b\/i\.test\(title\);/);
  assert.match(src, /xPct: DEFAULT_ENDORSEMENT_OVERRIDE\.xPct,\s*widthPct: ENDORSEMENT_WIDTH_PCT,\s*topPct: ZONE_TOP_PCT,\s*bottomPct: ZONE_BOTTOM_PCT,/);
  assert.match(src, /data-endorsement-guide/);
  // The guide is inside the crop box, so its fractions apply to the cropped photo.
  assert.ok(src.indexOf('data-endorsement-guide') > src.indexOf('onPointerDown={onPointerDown("move")}'));
  assert.match(src, /Endorse here/);
  assert.match(src, /Turn upside down/);
  assert.match(src, /ctx\.rotate\(Math\.PI\);/);
  // The front crop has no guide and no turn button.
  assert.match(src, /\{showEndorsementGuide && \(\s*<Button variant="outline" onClick=\{rotateHalfTurn\}/);
});

test('every back-photo crop passes its side, or titles it "back" (Check Command Center is protected)', () => {
  assert.match(read('src/pages/CheckCommandCenter.tsx'), /title=\{pendingCrop\?\.side === "back" \? "Crop back of check" : "Crop front of check"\}/);
  for (const [rel, pattern] of [
    ['src/components/checks/ReuploadCheckImageButton.tsx', /side=\{side\}/],
    ['src/components/cash-jobs/CashJobCheckUpload.tsx', /side=\{pendingCrop\?\.side\}/],
    ['src/pages/HomeownerLedger.tsx', /side=\{pendingCrop\?\.target\}/],
  ]) {
    assert.match(read(rel), pattern, rel);
  }
});
