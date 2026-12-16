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
  DEFAULT_TALL_ENDORSEMENT_BOX,
  ENDORSEMENT_BOX_MIN_PCT,
  ENDORSEMENT_GUIDE_MIN_HEIGHT_PCT,
  ENDORSEMENT_GUIDE_MIN_WIDTH_PCT,
  ENDORSEMENT_GUIDE_NUDGE_STEP,
  ENDORSEMENT_GUIDE_SCALE_STEP,
  endorsementGuideBoxAfterDrag,
  endorsementGuideBoxNudged,
  endorsementGuideBoxScaled,
  endorsementOverrideAtGuide,
  endorsementPhotoGuideBox,
  normalizeEndorsementBox,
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
  // The fixed guide is drawn from the renderers' own constants; a movable box starts at its default for every new photo.
  assert.match(src, /const \[movedGuideBox, setMovedGuideBox\] = useState<EndorsementPhotoGuideBox>\(DEFAULT_TALL_ENDORSEMENT_BOX\);/);
  assert.match(src, /setNatural\(null\);\n    setMovedGuideBox\(DEFAULT_TALL_ENDORSEMENT_BOX\);/);
  assert.match(src, /xPct: DEFAULT_ENDORSEMENT_OVERRIDE\.xPct,\s*widthPct: ENDORSEMENT_WIDTH_PCT,\s*topPct: ZONE_TOP_PCT,\s*bottomPct: ZONE_BOTTOM_PCT,/);
  assert.match(src, /data-endorsement-guide/);
  // The guide is inside the crop box, so its fractions apply to the cropped photo.
  // On the crop step the guide is inside the crop box; on the place step it is drawn over the cropped photo alone.
  assert.ok(src.indexOf('data-endorsement-guide\n') > src.indexOf('onPointerDown={onPointerDown("move")}'));
  assert.ok(src.indexOf('data-endorsement-guide\n', src.indexOf('ref={placeRef}')) > src.indexOf('ref={placeRef}'));
  assert.match(src, /Endorse here/);
  assert.match(src, /Upside down/);
  assert.match(src, /ctx\.rotate\(Math\.PI\);/);
  // The front crop has no guide and no turn buttons; every back crop has the rotate row (the old footer
  // "Turn upside down" button is gone).
  assert.doesNotMatch(src, /Turn upside down/);
  assert.match(src, /\{!passthrough && showEndorsementGuide && !placingBox && \([\s\S]{0,300}<div data-back-photo-rotate/);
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

test('the box can be dragged anywhere and resized, stays on the photo, and is saved as the stamp box (owner 2026-12-15: "Tall, box movable anywhere")', () => {
  const close = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} vs ${b}`);
  const same = (a, b) => { for (const k of ['left', 'top', 'width', 'height']) close(a[k], b[k]); };
  const start = { left: 0.1, top: 0.1, width: 0.5, height: 0.2 };
  // Move: any direction, size kept, never off the photo.
  same(endorsementGuideBoxAfterDrag(start, 'move', 0.2, 0.3), { left: 0.3, top: 0.4, width: 0.5, height: 0.2 });
  same(endorsementGuideBoxAfterDrag(start, 'move', 9, 9), { left: 0.5, top: 0.8, width: 0.5, height: 0.2 });
  same(endorsementGuideBoxAfterDrag(start, 'move', -9, -9), { left: 0, top: 0, width: 0.5, height: 0.2 });
  // Resize: the opposite corner stays put.
  same(endorsementGuideBoxAfterDrag(start, 'se', 0.1, 0.1), { left: 0.1, top: 0.1, width: 0.6, height: 0.3 });
  same(endorsementGuideBoxAfterDrag(start, 'nw', 0.05, 0.05), { left: 0.15, top: 0.15, width: 0.45, height: 0.15 });
  same(endorsementGuideBoxAfterDrag(start, 'ne', 9, -9), { left: 0.1, top: 0, width: 0.9, height: 0.3 });
  // Never smaller than the minimum, which the stamp accepts.
  const tiny = endorsementGuideBoxAfterDrag(start, 'se', -9, -9);
  same(tiny, { left: 0.1, top: 0.1, width: ENDORSEMENT_GUIDE_MIN_WIDTH_PCT, height: ENDORSEMENT_GUIDE_MIN_HEIGHT_PCT });
  assert.ok(ENDORSEMENT_GUIDE_MIN_WIDTH_PCT >= ENDORSEMENT_BOX_MIN_PCT && ENDORSEMENT_GUIDE_MIN_HEIGHT_PCT >= ENDORSEMENT_BOX_MIN_PCT);
  assert.deepEqual(normalizeEndorsementBox(tiny), tiny);
  assert.deepEqual(normalizeEndorsementBox(DEFAULT_TALL_ENDORSEMENT_BOX), DEFAULT_TALL_ENDORSEMENT_BOX);
  // The same refusals as the AWS stamp.
  for (const bad of [null, 'junk', [], { left: 0, top: 0, width: 0.01, height: 0.5 }, { left: '0', top: 0, width: 0.5, height: 0.5 }]) {
    assert.equal(normalizeEndorsementBox(bad), null);
  }
  // Saved with the photo: the box, its centre as x for a stamp that does not know boxes, and the saved pay-to choice.
  const box = { left: 0.1, top: 0.05, width: 0.8, height: 0.2 };
  assert.deepEqual(endorsementOverrideAtGuide(null, box), { ...DEFAULT_OVERRIDE, xPct: 0.5, box });
  assert.deepEqual(
    endorsementOverrideAtGuide({ xPct: 0.2, yPct: 0.4, scale: 1.5, rotationDeg: 90, showPayToOrder: true }, box),
    { xPct: 0.5, yPct: 0.4, scale: 1.5, rotationDeg: 90, showPayToOrder: true, box },
  );
  assert.deepEqual(endorsementOverrideAtGuide('junk', box), { ...DEFAULT_OVERRIDE, xPct: 0.5, box });
  // An unusable box saves no box at all.
  assert.deepEqual(endorsementOverrideAtGuide(null, { left: 0, top: 0, width: 0, height: 0 }), DEFAULT_OVERRIDE);
});

test('the box moves only on screens that save it with the photo; there the back photo must be tall, with a sample', () => {
  const cropper = read('src/components/checks/CheckImageCropper.tsx');
  assert.match(cropper, /const guideMovable = showEndorsementGuide && movableEndorsementGuide;/);
  // The box is dragged and resized on the second step only (see the two-step test below).
  assert.match(cropper, /data-endorsement-guide-movable="true"\s+onPointerDown=\{onPointerDown\("move", "move"\)\}/);
  assert.match(cropper, /\{GUIDE_CORNERS\.map\(\(corner\) => \(\s*<div\s+key=\{corner\}\s+data-endorsement-guide-handle=\{corner\}\s+onPointerDown=\{onPointerDown\("move", corner\)\}/);
  // A drag on the box changes the box inside the crop; the crop itself stays put.
  assert.match(cropper, /if \(st\.guideMode\) \{[\s\S]*?setMovedGuideBox\(endorsementGuideBoxAfterDrag\(st\.guideBox, st\.guideMode, dx \/ st\.orig\.w, dy \/ st\.orig\.h\)\);\s*return;/);
  // The box is handed over only when it could be moved.
  assert.match(cropper, /if \(guideMovable\) onConfirm\(cropped, \{ endorsementBox: movedGuideBox \}\);\s*else onConfirm\(cropped\);/);
  // Screens that cannot save a box keep the fixed guide and no tall rule.
  assert.match(cropper, /const guideBox = guideMovable \? movedGuideBox : fixedGuideBox;/);
  // Tall rule and sample.
  assert.match(cropper, /\{!passthrough && guideMovable && !placingBox && \(\s*<div data-back-photo-sample[^>]*>\s*<BackPhotoSample \/>/);
  assert.match(cropper, /The check should stand up tall/);
  // A check photographed long ways is stood up tall automatically, once per photo, and the screen says so.
  assert.match(cropper, /if \(guideMovable && r\.w > r\.h && !autoTurned\.current\) \{\s*autoTurned\.current = true;\s*setAutoTurnedNote\(true\);\s*void rotatePhoto\(1\);\s*return;\s*\}\s*setRect\(r\);/);
  assert.match(cropper, /\.then\(acceptOrTurn\)/);
  assert.match(cropper, /setMovedGuideBox\(DEFAULT_TALL_ENDORSEMENT_BOX\);\n    setGuideStep\("crop"\);\n    autoTurned\.current = false;\n    setAutoTurnedNote\(false\);/);
  assert.match(cropper, /\{!passthrough && guideMovable && !placingBox && autoTurnedNote && !backCropIsWide && \(\s*<div data-back-photo-auto-turned/);
  assert.match(cropper, /const backCropIsWide = guideMovable && !!rect && rect\.w > rect\.h;/);
  assert.match(cropper, /\{!passthrough && !placingBox && backCropIsWide && \(\s*<div data-back-photo-wide/);
  // A wide back crop cannot be confirmed there; a PDF (passthrough) still can.
  assert.match(cropper, /disabled=\{busy \|\| \(!passthrough && !rect\) \|\| \(!passthrough && backCropIsWide\)\}/);
  // A quarter turn swaps width and height.
  // Rotate buttons sit above the photo, always in view: left, right and upside down (owner 2026-12-15:
  // "We would have to be able to rotate the check in the crop/edit screen to make this work").
  assert.match(cropper, /\{!passthrough && showEndorsementGuide && !placingBox && \([\s\S]{0,300}<div data-back-photo-rotate[\s\S]*?manualRotate\(3\)[\s\S]*?Left[\s\S]*?manualRotate\(1\)[\s\S]*?Right[\s\S]*?manualRotate\(2\)[\s\S]*?Upside down/);
  assert.ok(cropper.indexOf('data-back-photo-rotate') < cropper.indexOf('alt="check to crop"'));
  // A turn the person asked for stops the automatic turn for that photo.
  assert.match(cropper, /const manualRotate = \(quarterTurns: 1 \| 2 \| 3\) => \{\s*autoTurned\.current = true;\s*setAutoTurnedNote\(false\);\s*void rotatePhoto\(quarterTurns\);/);
  // Quarter turns swap width and height; left and right turn opposite ways.
  assert.match(cropper, /canvas\.width = quarterTurns === 2 \? img\.naturalWidth : img\.naturalHeight;\s*canvas\.height = quarterTurns === 2 \? img\.naturalHeight : img\.naturalWidth;/);
  assert.match(cropper, /ctx\.translate\(canvas\.width, 0\);\s*ctx\.rotate\(Math\.PI \/ 2\);/);
  assert.match(cropper, /ctx\.translate\(0, canvas\.height\);\s*ctx\.rotate\(-Math\.PI \/ 2\);/);

  const movable = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
      const rel = `${dir}/${entry.name}`;
      if (entry.isDirectory()) walk(rel);
      else if (/\.tsx$/.test(entry.name) && /\n\s+movableEndorsementGuide\n/.test(read(rel))) movable.push(rel);
    }
  };
  walk('src');
  // Check Command Center's upload is here too (owner 2026-12-15: "Yes, make the box draggable on the main upload
  // screen"; a protected file, changed with its release-lock update). Not here: the two homeowner pages, which save
  // through other paths.
  assert.deepEqual(movable.sort(), [
    'src/components/cash-jobs/CashJobCheckUpload.tsx',
    'src/components/check-review/EndorsementChecklist.tsx',
    'src/components/checks/ReuploadCheckImageButton.tsx',
    'src/components/loss-draft/detail/LossDraftActionsTab.tsx',
    'src/pages/CheckCommandCenter.tsx',
  ]);
  // The main upload passes the side and keeps the box the person placed until the check is saved.
  const center = read('src/pages/CheckCommandCenter.tsx');
  assert.match(center, /side=\{pendingCrop\?\.side\}\s*movableEndorsementGuide/);
  assert.match(center, /setBackFile\(cropped\);\s*setBackGuideBox\(placement\?\.endorsementBox \?\? null\);/);
  assert.equal((center.match(/endorsementOverrideAtGuide\(null, backGuideBox\)/g) || []).length, 2, 'both save paths write the box');
  // Each of them writes endorsement_override in the same update as the new back photo.
  for (const rel of movable) {
    const src = read(rel);
    assert.match(src, /endorsement_render_meta(: | = )null[,;][\s\S]{0,400}endorsement_override/, rel);
    assert.match(src, /endorsementOverrideForNewBackPhoto\(|endorsementOverrideAtGuide\(null, backGuideBox\)/, rel);
  }
  // The saved placement is read first, so the pay-to choice is kept.
  const save = read('src/lib/endorsementGuideSave.ts');
  assert.match(save, /if \(!placement\) return undefined;/);
  assert.match(save, /\.select\("endorsement_override"\)/);
  assert.match(save, /return endorsementOverrideAtGuide\(saved, placement\.endorsementBox\);/);
});

test('on a phone the box is placed in a second step, with buttons as a backup for a drag (owner 2026-12-16: "on a phone editing that endorse box is difficult to adjust")', () => {
  const close = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} vs ${b}`);
  const same = (a, b) => { for (const k of ['left', 'top', 'width', 'height']) close(a[k], b[k]); };
  const onPhoto = (b) => {
    assert.ok(b.left >= 0 && b.top >= 0 && b.left + b.width <= 1 + 1e-9 && b.top + b.height <= 1 + 1e-9, JSON.stringify(b));
    assert.ok(b.width >= ENDORSEMENT_GUIDE_MIN_WIDTH_PCT - 1e-9 && b.height >= ENDORSEMENT_GUIDE_MIN_HEIGHT_PCT - 1e-9, JSON.stringify(b));
    assert.deepEqual(normalizeEndorsementBox(b), b);
  };
  const start = { left: 0.1, top: 0.1, width: 0.5, height: 0.2 };
  // Arrows: a small step, size kept, never off the photo.
  assert.ok(ENDORSEMENT_GUIDE_NUDGE_STEP > 0 && ENDORSEMENT_GUIDE_NUDGE_STEP <= 0.02);
  same(endorsementGuideBoxNudged(start, ENDORSEMENT_GUIDE_NUDGE_STEP, 0), { left: 0.12, top: 0.1, width: 0.5, height: 0.2 });
  same(endorsementGuideBoxNudged(start, 0, -ENDORSEMENT_GUIDE_NUDGE_STEP), { left: 0.1, top: 0.08, width: 0.5, height: 0.2 });
  same(endorsementGuideBoxNudged({ left: 0.49, top: 0.795, width: 0.5, height: 0.2 }, 0.02, 0.02), { left: 0.5, top: 0.8, width: 0.5, height: 0.2 });
  same(endorsementGuideBoxNudged({ left: 0.01, top: 0, width: 0.5, height: 0.2 }, -0.02, -0.02), { left: 0, top: 0, width: 0.5, height: 0.2 });
  // Bigger and Smaller: around the centre.
  assert.ok(ENDORSEMENT_GUIDE_SCALE_STEP > 1);
  same(endorsementGuideBoxScaled(start, 1.2), { left: 0.05, top: 0.08, width: 0.6, height: 0.24 });
  same(endorsementGuideBoxScaled(start, 1 / 1.25), { left: 0.15, top: 0.12, width: 0.4, height: 0.16 });
  // Never smaller than the minimum, never bigger than the photo, pushed back onto the photo at an edge.
  same(endorsementGuideBoxScaled(start, 0.01), { left: 0.2, top: 0.15, width: ENDORSEMENT_GUIDE_MIN_WIDTH_PCT, height: ENDORSEMENT_GUIDE_MIN_HEIGHT_PCT });
  same(endorsementGuideBoxScaled(start, 100), { left: 0, top: 0, width: 1, height: 1 });
  same(endorsementGuideBoxScaled({ left: 0, top: 0.8, width: 0.5, height: 0.2 }, 1.2), { left: 0, top: 0.76, width: 0.6, height: 0.24 });
  // A factor that is not a number changes nothing.
  for (const bad of [0, -1, NaN, Infinity]) same(endorsementGuideBoxScaled(start, bad), start);
  // Any run of presses keeps a box the stamp accepts.
  let box = DEFAULT_TALL_ENDORSEMENT_BOX;
  const presses = [
    (b) => endorsementGuideBoxNudged(b, -ENDORSEMENT_GUIDE_NUDGE_STEP, 0),
    (b) => endorsementGuideBoxNudged(b, 0, ENDORSEMENT_GUIDE_NUDGE_STEP),
    (b) => endorsementGuideBoxScaled(b, ENDORSEMENT_GUIDE_SCALE_STEP),
    (b) => endorsementGuideBoxScaled(b, 1 / ENDORSEMENT_GUIDE_SCALE_STEP),
    (b) => endorsementGuideBoxNudged(b, ENDORSEMENT_GUIDE_NUDGE_STEP, -ENDORSEMENT_GUIDE_NUDGE_STEP),
  ];
  for (let i = 0; i < 400; i += 1) {
    box = presses[(i * 7 + (i >> 3)) % presses.length](box);
    onPhoto(box);
  }

  const cropper = read('src/components/checks/CheckImageCropper.tsx');
  // Two steps only where the box is saved; a fixed guide, a front photo and a PDF keep one step and confirm as before.
  assert.match(cropper, /const \[guideStep, setGuideStep\] = useState<"crop" \| "place">\("crop"\);/);
  assert.match(cropper, /const placingBox = guideMovable && guideStep === "place";/);
  assert.match(cropper, /const twoStep = guideMovable && !passthrough;/);
  assert.match(cropper, /\{twoStep && !placingBox \? \(\s*<Button data-endorsement-guide-next onClick=\{\(\) => setGuideStep\("place"\)\} disabled=\{busy \|\| !rect \|\| backCropIsWide\}>\s*Next: place the endorse box/);
  assert.match(cropper, /\) : \(\s*<Button onClick=\{handleConfirm\} disabled=\{busy \|\| \(!passthrough && !rect\) \|\| \(!passthrough && backCropIsWide\)\}>\s*<CheckIcon[^>]*\/> Use this crop/);
  // Back returns to the crop and keeps the box.
  assert.match(cropper, /<Button data-endorsement-guide-back variant="outline" onClick=\{\(\) => setGuideStep\("crop"\)\}/);
  assert.equal((cropper.match(/setMovedGuideBox\(DEFAULT_TALL_ENDORSEMENT_BOX\)/g) || []).length, 2, 'only a new photo and Reset put the box back');
  // Step 1: crop handles and rotate buttons; the box is only shown, faintly, and cannot be grabbed.
  assert.match(cropper, /data-endorsement-guide\n\s+className=\{`pointer-events-none absolute [^`]*\$\{\s*guideMovable \? "opacity-50" : ""\s*\}`\}/);
  // The crop view stays mounted on step 2 (hidden), so the photo is not loaded and auto-detected again on Back.
  assert.match(cropper, /\$\{placingBox \? "hidden" : ""\}`\}\s*onPointerMove=\{onPointerMove\}/);
  // Step 2: only the cropped part of the photo, no crop handles, the box with finger-sized corner knobs.
  const place = cropper.slice(cropper.indexOf('data-endorsement-place-step'), cropper.indexOf('data-endorsement-guide-buttons'));
  assert.ok(place.length > 0);
  assert.doesNotMatch(place, /data-crop-handle|CORNER_HANDLES|EDGE_HANDLES/);
  // The cropped area is drawn on a canvas from the loaded step-1 photo; step 2 writes no image URL into the page
  // (CodeQL js/xss-through-dom on PR 2495).
  assert.match(place, /<canvas\s+ref=\{placeCanvasRef\}/);
  assert.doesNotMatch(place, /<img|src=|imgUrl|url\(/);
  assert.match(cropper, /ctx\.drawImage\(source, rect\.x, rect\.y, rect\.w, rect\.h, 0, 0, width, height\);/);
  assert.match(cropper, /const source = imgRef\.current;/);
  assert.match(cropper, /const ratio = typeof window !== "undefined" \? window\.devicePixelRatio \|\| 1 : 1;/);
  assert.match(cropper, /const observer = new ResizeObserver\(draw\);\s*observer\.observe\(holder\);/);
  assert.match(place, /aspectRatio: `\$\{rect\.w\} \/ \$\{rect\.h\}`/);
  assert.match(place, /width: GUIDE_HANDLE_HIT,\s*height: GUIDE_HANDLE_HIT,/);
  assert.ok(Number(cropper.match(/const GUIDE_HANDLE_HIT = (\d+);/)[1]) >= 44);
  assert.match(place, /className="pointer-events-none h-6 w-6 rounded-full/);
  // The knobs sit above the box, so a corner drag resizes.
  assert.ok(place.indexOf('absolute z-10 flex cursor-move') > 0 && /absolute z-20 flex -translate-x-1\/2/.test(place));
  // On step 2 a drag is measured against the cropped photo shown there, so the box keeps the same fractions.
  assert.match(cropper, /const placeWidth = placingBox \? placeRef\.current\?\.clientWidth \?\? 0 : 0;/);
  assert.match(cropper, /scale: placeWidth > 0 \? placeWidth \/ rect\.w : imgRef\.current\.clientWidth \/ natural\.w,/);
  // Bigger picture on a phone: a full-screen dialog and a photo up to most of the screen height.
  assert.match(cropper, /const PLACE_PHOTO_MAX_HEIGHT = "min\(78dvh, 100dvh - var\(--place-chrome, 17rem\)\)";/);
  assert.match(cropper, /const PLACE_CHROME = "\[--place-chrome:17rem\] sm:\[--place-chrome:22rem\]";/);
  assert.match(cropper, /className=\{`relative w-full touch-none select-none rounded-md bg-muted\/30 p-6 \$\{PLACE_CHROME\}`\}/);
  assert.match(cropper, /const PHONE_FULL_SCREEN = "max-sm:w-full max-sm:max-w-none max-sm:max-h-\[100dvh\]/);
  assert.match(cropper, /<DialogContent className=\{`max-w-3xl max-h-\[95vh\] overflow-y-auto \$\{twoStep \? PHONE_FULL_SCREEN : ""\}`\}>/);
  // The buttons: four arrows, Smaller, Bigger and Reset, each at least 44 px, all through the shared limits.
  const buttons = cropper.slice(cropper.indexOf('data-endorsement-guide-buttons'), cropper.indexOf('Low resolution'));
  for (const call of [
    'nudgeBox(-ENDORSEMENT_GUIDE_NUDGE_STEP, 0)',
    'nudgeBox(0, -ENDORSEMENT_GUIDE_NUDGE_STEP)',
    'nudgeBox(0, ENDORSEMENT_GUIDE_NUDGE_STEP)',
    'nudgeBox(ENDORSEMENT_GUIDE_NUDGE_STEP, 0)',
    'scaleBox(1 / ENDORSEMENT_GUIDE_SCALE_STEP)',
    'scaleBox(ENDORSEMENT_GUIDE_SCALE_STEP)',
    'setMovedGuideBox(DEFAULT_TALL_ENDORSEMENT_BOX)',
  ]) assert.ok(buttons.includes(`onClick={() => ${call}}`), call);
  assert.equal((buttons.match(/className=\{GUIDE_BUTTON\}/g) || []).length, 7);
  assert.match(cropper, /const GUIDE_BUTTON = "h-11 min-w-11 /);
  for (const word of ['Smaller', 'Bigger', 'Reset']) assert.ok(buttons.includes(`>${word}</span>`), word);
  assert.match(cropper, /const nudgeBox = \(dx: number, dy: number\) => setMovedGuideBox\(\(box\) => endorsementGuideBoxNudged\(box, dx, dy\)\);/);
  assert.match(cropper, /const scaleBox = \(factor: number\) => setMovedGuideBox\(\(box\) => endorsementGuideBoxScaled\(box, factor\)\);/);
  // What is saved does not change: the cropped file and the box as fractions of the cropped photo.
  assert.match(cropper, /if \(guideMovable\) onConfirm\(cropped, \{ endorsementBox: movedGuideBox \}\);\s*else onConfirm\(cropped\);/);
});
