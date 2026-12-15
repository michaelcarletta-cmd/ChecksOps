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
import {
  endorsementGuideXAfterDrag,
  endorsementOverrideAtGuide,
  endorsementPhotoGuideBox,
} from '../../src/lib/endorsementPhotoGuide.ts';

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
  // The box starts at the default x for every new photo, and is drawn from the renderers' own constants.
  assert.match(src, /const \[guideXPct, setGuideXPct\] = useState\(DEFAULT_ENDORSEMENT_OVERRIDE\.xPct\);/);
  assert.match(src, /setNatural\(null\);\n    setGuideXPct\(DEFAULT_ENDORSEMENT_OVERRIDE\.xPct\);/);
  assert.match(src, /xPct: guideXPct,\s*widthPct: ENDORSEMENT_WIDTH_PCT,\s*topPct: ZONE_TOP_PCT,\s*bottomPct: ZONE_BOTTOM_PCT,/);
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

test('every screen that saves a new back photo sends it through the crop screen and its guide first (owner 2026-12-15: "every time")', () => {
  // Every src file that writes back_image_original_path from the browser (a new back photo).
  const writers = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
      const rel = `${dir}/${entry.name}`;
      if (entry.isDirectory()) walk(rel);
      else if (/\.tsx$/.test(entry.name) && /back_image_original_path(: | = )\w/.test(read(rel))) writers.push(rel);
    }
  };
  walk('src');
  assert.deepEqual(writers.sort(), [
    'src/components/cash-jobs/CashJobCheckUpload.tsx',
    'src/components/check-review/EndorsementChecklist.tsx',
    'src/components/checks/ReuploadCheckImageButton.tsx',
    'src/components/loss-draft/detail/LossDraftActionsTab.tsx',
    'src/pages/CheckCommandCenter.tsx',
  ]);
  for (const rel of writers) assert.match(read(rel), /<CheckImageCropper\n/, rel);
  // Known gap, not closed here: Check Command Center (a protected file) also has an inline "Back - No image uploaded"
  // upload in its detail panel that saves the photo without the crop screen. Its main upload does crop.
  assert.match(read('src/pages/CheckCommandCenter.tsx'), /Back — No image uploaded/);
  // The two mortgage-returned uploads: a photo opens the back crop; only a PDF (which cannot be cropped) skips it.
  for (const [rel, upload, pending] of [
    ['src/components/check-review/EndorsementChecklist.tsx', 'handleBackImageUpload', 'setPendingBackCrop'],
    ['src/components/loss-draft/detail/LossDraftActionsTab.tsx', 'handleFile', 'setPendingCrop'],
  ]) {
    const src = read(rel);
    assert.match(src, /title="Crop back of check"\n\s+side="back"/, rel);
    assert.ok(src.includes(`if (f && f.type === "application/pdf") ${upload}(f);`), rel);
    assert.ok(src.includes(`else if (f) ${pending}(f);`), rel);
    assert.ok(src.includes(`${pending}(null); ${upload}(cropped, placement); }}`), rel);
    assert.equal(src.includes(`if (f) ${upload}(f);`), false, rel);
  }
});

test('the box slides left and right, stays on the photo, and its centre is the stamp position (owner 2026-12-15: "I need to be able to move that box")', () => {
  const close = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} vs ${b}`);
  const W = ENDORSEMENT_WIDTH_PCT;
  close(endorsementGuideXAfterDrag(DEFAULT_OVERRIDE.xPct, 0, W), DEFAULT_OVERRIDE.xPct);
  close(endorsementGuideXAfterDrag(0.38, 0.25, W), 0.63);
  close(endorsementGuideXAfterDrag(0.38, -0.1, W), 0.28);
  // The whole box stays on the photo at either end.
  close(endorsementGuideXAfterDrag(0.38, 5, W), 1 - W / 2);
  close(endorsementGuideXAfterDrag(0.38, -5, W), W / 2);
  for (const x of [W / 2, 1 - W / 2]) {
    const box = endorsementPhotoGuideBox({ xPct: x, widthPct: W, topPct: ZONE_TOP_PCT, bottomPct: ZONE_BOTTOM_PCT });
    close(box.width, W);
    close(box.left + box.width / 2, x);
  }
  // Saved with the photo: only the sideways position changes; size, height, rotation and the pay-to line are kept.
  assert.deepEqual(endorsementOverrideAtGuide(null, 0.7), { ...DEFAULT_OVERRIDE, xPct: 0.7 });
  assert.deepEqual(
    endorsementOverrideAtGuide({ xPct: 0.2, yPct: 0.4, scale: 1.5, rotationDeg: 90, showPayToOrder: true }, 0.7),
    { xPct: 0.7, yPct: 0.4, scale: 1.5, rotationDeg: 90, showPayToOrder: true },
  );
  // Never a value the renderers would refuse; junk saved values fall back to the default.
  assert.equal(endorsementOverrideAtGuide(null, 3).xPct, 0.95);
  assert.deepEqual(endorsementOverrideAtGuide('junk', 0.5), { ...DEFAULT_OVERRIDE, xPct: 0.5 });
});

test('the box moves only on screens that save its position with the photo', () => {
  const cropper = read('src/components/checks/CheckImageCropper.tsx');
  assert.match(cropper, /const guideMovable = showEndorsementGuide && movableEndorsementGuide;/);
  assert.match(cropper, /onPointerDown=\{guideMovable \? onPointerDown\("guide"\) : undefined\}/);
  // A sideways drag moves the box inside the crop; the crop itself stays put.
  assert.match(cropper, /if \(st\.mode === "guide"\) \{[\s\S]*?setGuideXPct\(endorsementGuideXAfterDrag\(st\.guideXPct, dx \/ st\.orig\.w, ENDORSEMENT_WIDTH_PCT\)\);\s*return;/);
  // The position is handed over only when the box could be moved.
  assert.match(cropper, /if \(guideMovable\) onConfirm\(cropped, \{ endorsementXPct: guideXPct \}\);\s*else onConfirm\(cropped\);/);
  assert.match(cropper, /Drag the yellow box left or right/);

  const movable = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
      const rel = `${dir}/${entry.name}`;
      if (entry.isDirectory()) walk(rel);
      else if (/\.tsx$/.test(entry.name) && /\n\s+movableEndorsementGuide\n/.test(read(rel))) movable.push(rel);
    }
  };
  walk('src');
  // Not here: Check Command Center (a protected file) and the two homeowner pages, which save through other paths.
  assert.deepEqual(movable.sort(), [
    'src/components/cash-jobs/CashJobCheckUpload.tsx',
    'src/components/check-review/EndorsementChecklist.tsx',
    'src/components/checks/ReuploadCheckImageButton.tsx',
    'src/components/loss-draft/detail/LossDraftActionsTab.tsx',
  ]);
  // Each of them writes endorsement_override in the same update as the new back photo.
  for (const rel of movable) {
    const src = read(rel);
    assert.match(src, /endorsement_render_meta(: | = )null[,;][\s\S]{0,400}endorsement_override/, rel);
    assert.match(src, /endorsementOverrideForNewBackPhoto\(|endorsementOverrideAtGuide\(null, backGuideXPct\)/, rel);
  }
  // The saved placement is read first, so only x changes.
  const save = read('src/lib/endorsementGuideSave.ts');
  assert.match(save, /if \(!placement\) return undefined;/);
  assert.match(save, /\.select\("endorsement_override"\)/);
  assert.match(save, /return endorsementOverrideAtGuide\(saved, placement\.endorsementXPct\);/);
});
