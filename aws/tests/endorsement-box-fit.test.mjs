/**
 * The stamp fits the endorsement box (owner 2026-12-15: the box on the back photo is moved and resized
 * onto the check's endorsement area; "build the stamp fits the box").
 *
 * A check whose endorsement_override carries a box is stamped inside that box and nowhere else. A check
 * without one is stamped exactly as before. A box too small for readable text is grown around its center
 * until the stamp can be read (owner 2026-12-16: "if it needs to go outside of the box it can so it doesn't
 * get refused"), and the result says the stamp went outside the box.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_OVERRIDE,
  ENDORSEMENT_BOX_MAX_FONT_PCT,
  ENDORSEMENT_BOX_MIN_FONT_PCT,
  ENDORSEMENT_BOX_MIN_PCT,
  bitmapTextExtent,
  clampEndorsementOverride,
  encodeJpegBuffer,
  fitEndorsementBlockToBox,
  growEndorsementBox,
  makeInkSignatureDataUrl,
  normalizeEndorsementBox,
  placeEndorsementInBox,
  renderDepositJpeg,
  renderEndorsementRaster,
} from '../functions/api/endorsement-composite.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '../..');

/** A plain light-grey back photo. */
const blankBack = (width, height) => ({ width, height, data: Buffer.alloc(width * height * 4, 230) });
const drawn = (name) => ({ payee_name: name, signature_image_url: makeInkSignatureDataUrl({ mark: 'SIG' }) });
const typed = (name) => ({ payee_name: name, signature_image_url: `typed:${name}` });
const stampInput = (clients, box, extra = {}) => ({
  clientSignatures: clients,
  companySignature: drawn('Freedom Adjustment'),
  companyName: 'Freedom Adjustment',
  override: { ...DEFAULT_OVERRIDE, ...extra, box },
});

/** Counts the pixels the stamp changed, inside and outside the box as the renderer rounds it. */
const inkCount = (before, after, box) => {
  const W = after.width;
  const H = after.height;
  const x0 = Math.round(box.left * W);
  const y0 = Math.round(box.top * H);
  const x1 = x0 + Math.floor(box.width * W);
  const y1 = y0 + Math.floor(box.height * H);
  let inside = 0;
  let outside = 0;
  for (let y = 0; y < H; y += 1) {
    for (let x = 0; x < W; x += 1) {
      const i = (y * W + x) * 4;
      if (after.data[i] === before.data[i] && after.data[i + 1] === before.data[i + 1] && after.data[i + 2] === before.data[i + 2]) continue;
      if (x < x0 || x >= x1 || y < y0 || y >= y1) outside += 1;
      else inside += 1;
    }
  }
  return { inside, outside };
};

test('a box is kept only when it is a usable box; anything else leaves the check on the old placement', () => {
  assert.deepEqual(normalizeEndorsementBox({ left: 0.1, top: 0.05, width: 0.8, height: 0.15 }), { left: 0.1, top: 0.05, width: 0.8, height: 0.15 });
  // Cut back to the photo.
  assert.deepEqual(normalizeEndorsementBox({ left: 0.5, top: 0.5, width: 0.9, height: 0.9 }), { left: 0.5, top: 0.5, width: 0.5, height: 0.5 });
  assert.deepEqual(normalizeEndorsementBox({ left: -1, top: -1, width: 0.3, height: 0.3 }), { left: 0, top: 0, width: 0.3, height: 0.3 });
  for (const bad of [
    null, undefined, 'box', 7, [], [0.1, 0.1, 0.5, 0.5], {},
    { left: 0.1, top: 0.1, width: 0.5 },
    { left: '0.1', top: 0.1, width: 0.5, height: 0.5 },
    { left: NaN, top: 0.1, width: 0.5, height: 0.5 },
    { left: 0.1, top: 0.1, width: Infinity, height: 0.5 },
    { left: 0.1, top: 0.1, width: 0, height: 0.5 },
    { left: 0.1, top: 0.1, width: -0.4, height: 0.5 },
    { left: 0.1, top: 0.1, width: ENDORSEMENT_BOX_MIN_PCT - 0.001, height: 0.5 },
    { left: 0.99, top: 0.1, width: 0.5, height: 0.5 },
  ]) {
    assert.equal(normalizeEndorsementBox(bad), null, JSON.stringify(bad));
  }
  // The saved placement gains a box only when there is one: without it the shape is what it always was.
  assert.deepEqual(clampEndorsementOverride({}), { ...DEFAULT_OVERRIDE });
  assert.deepEqual(Object.keys(clampEndorsementOverride({ box: 'junk' })), ['xPct', 'yPct', 'scale', 'rotationDeg', 'showPayToOrder']);
  assert.deepEqual(clampEndorsementOverride({ xPct: 0.6, box: { left: 0.1, top: 0.1, width: 0.5, height: 0.2 } }), {
    ...DEFAULT_OVERRIDE, xPct: 0.6, box: { left: 0.1, top: 0.1, width: 0.5, height: 0.2 },
  });
});

test('the stamp draws inside the box and nowhere else, on tall and wide photos, for one to four payees', () => {
  const cases = [];
  for (const [width, height] of [[900, 2000], [2000, 900], [1200, 1200]]) {
    for (const box of [
      { left: 0.09, top: 0.065, width: 0.82, height: 0.2 },
      { left: 0.5, top: 0.3, width: 0.45, height: 0.4 },
      { left: 0, top: 0, width: 1, height: 1 },
      { left: 0.02, top: 0.55, width: 0.5, height: 0.44 },
    ]) {
      for (let payees = 1; payees <= 4; payees += 1) {
        for (const showPayToOrder of [false, true]) cases.push({ width, height, box, payees, showPayToOrder });
      }
    }
  }
  let stamped = 0;
  for (const c of cases) {
    const clients = Array.from({ length: c.payees }, (_, i) => (i % 2 ? typed(`Payee ${i}`) : drawn(`Payee ${i}`)));
    const before = blankBack(c.width, c.height);
    const after = renderEndorsementRaster(blankBack(c.width, c.height), stampInput(clients, c.box, { showPayToOrder: c.showPayToOrder }));
    // Grown is allowed (and reported); drawing outside a box the stamp fits in is not.
    if (after.stampPlacement.outside_box) continue;
    assert.equal(after.stampPlacement.placement, 'box', JSON.stringify(c));
    const ink = inkCount(before, after, c.box);
    assert.equal(ink.outside, 0, JSON.stringify(c));
    assert.ok(ink.inside > 0, JSON.stringify(c));
    stamped += 1;
  }
  // Most of these boxes are roomy: the test must not pass by growing everything.
  assert.ok(stamped >= cases.length * 0.9, `${stamped} of ${cases.length} stamped inside the box`);
});

test('the box position decides where the stamp goes; the old x, y, scale and rotation are ignored with a box', () => {
  const clients = [drawn('John Homeowner')];
  const top = { left: 0.1, top: 0.05, width: 0.8, height: 0.2 };
  const bottom = { left: 0.1, top: 0.7, width: 0.8, height: 0.2 };
  const a = renderEndorsementRaster(blankBack(900, 2000), stampInput(clients, top));
  const b = renderEndorsementRaster(blankBack(900, 2000), stampInput(clients, bottom));
  assert.equal(inkCount(blankBack(900, 2000), a, bottom).inside, 0);
  assert.equal(inkCount(blankBack(900, 2000), b, top).inside, 0);
  const moved = renderEndorsementRaster(blankBack(900, 2000), stampInput(clients, top, { xPct: 0.9, yPct: 0.9, scale: 3, rotationDeg: 90 }));
  assert.ok(a.data.equals(moved.data));
  // Same input, same image.
  assert.ok(a.data.equals(renderEndorsementRaster(blankBack(900, 2000), stampInput(clients, top)).data));
});

test('a wide, short box puts payees side by side; text grows with the box up to a cap', () => {
  const two = { clientSignatures: [drawn('John Homeowner'), drawn('Mary Homeowner')], companySignature: drawn('Freedom Adjustment'), companyName: 'Freedom Adjustment' };
  const wide = fitEndorsementBlockToBox(two, { x: 0, y: 0, width: 1600, height: 260 }, 2000, false);
  const tall = fitEndorsementBlockToBox(two, { x: 0, y: 0, width: 420, height: 1200 }, 2000, false);
  assert.equal(wide.preset.columns, 2);
  assert.equal(tall.preset.columns, 1);
  assert.ok(wide.height <= 260 && tall.height <= 1200);
  const huge = fitEndorsementBlockToBox(two, { x: 0, y: 0, width: 2000, height: 2000 }, 2000, false);
  assert.ok(huge.preset.fontSize <= 2000 * ENDORSEMENT_BOX_MAX_FONT_PCT + 1e-9);
  const small = fitEndorsementBlockToBox(two, { x: 0, y: 0, width: 700, height: 300 }, 2000, false);
  assert.ok(small.preset.fontSize < huge.preset.fontSize);
  assert.ok(small.preset.fontSize >= 2000 * ENDORSEMENT_BOX_MIN_FONT_PCT);
  // The measure is the drawing's own: 6 by 7 cells per character at a whole-number cell size.
  assert.deepEqual(bitmapTextExtent('ABC', 14), { width: 36, height: 14 });
  assert.deepEqual(bitmapTextExtent('ABC', 3), { width: 18, height: 7 });
});

test('a box too small for readable text is grown around its center, stays on the photo, and is never refused', () => {
  const clients = [drawn('John Homeowner'), drawn('Mary Homeowner'), typed('A Third Payee With A Long Name')];
  const tiny = { left: 0.1, top: 0.1, width: 0.12, height: 0.06 };
  const before = blankBack(900, 2000);
  const after = renderEndorsementRaster(blankBack(900, 2000), stampInput(clients, tiny));
  const placed = after.stampPlacement;
  assert.equal(placed.placement, 'box_grown');
  assert.equal(placed.outside_box, true);
  const grown = placed.stamp_box_px;
  const saved = placed.box_px;
  // Bigger than the saved box, on the photo, and holding the saved box's center unless the photo edge moved it.
  assert.ok(grown.width > saved.width && grown.height > saved.height);
  assert.ok(grown.x >= 0 && grown.y >= 0 && grown.x + grown.width <= after.width && grown.y + grown.height <= after.height);
  assert.ok(grown.x <= saved.x && grown.y <= saved.y);
  // The ink stays inside the grown box and is readable size.
  const asFraction = { left: grown.x / after.width, top: grown.y / after.height, width: grown.width / after.width, height: grown.height / after.height };
  const ink = inkCount(before, after, asFraction);
  assert.ok(ink.inside > 0);
  assert.ok(ink.outside <= 2, `outside ${ink.outside}`);
  // Only as much as needed: one growth step less would not have fit.
  const smaller = growEndorsementBox(saved, Math.max(1, (grown.width / saved.width) / 1.1), after.width, after.height);
  assert.equal(fitEndorsementBlockToBox(stampInput(clients, tiny), smaller, 2000, false), null);
  // The bank image is built and says the stamp went outside the box.
  const jpeg = encodeJpegBuffer(blankBack(900, 2000), 90);
  const done = renderDepositJpeg(jpeg, stampInput(clients, tiny));
  assert.equal(done.ok, true);
  assert.equal(done.width, 1920);
  assert.equal(done.height, 1080);
  assert.equal(done.stampPlacement.outside_box, true);
  // A roomy box on the same photo stays inside and says so.
  const ok = renderDepositJpeg(jpeg, stampInput(clients, { left: 0.05, top: 0.05, width: 0.9, height: 0.35 }));
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.stampPlacement, { placement: 'box', outside_box: false });
});

test('a grown box is kept on the photo near an edge, and a photo too small even whole falls back to the old placement', () => {
  // A box in the bottom-right corner grows up and left, never off the photo.
  const corner = growEndorsementBox({ x: 850, y: 1950, width: 50, height: 50 }, 4, 900, 2000);
  assert.deepEqual(corner, { x: 700, y: 1800, width: 200, height: 200 });
  assert.deepEqual(growEndorsementBox({ x: 0, y: 0, width: 600, height: 600 }, 10, 900, 2000), { x: 0, y: 0, width: 900, height: 2000 });
  // Many payees on a tiny photo: no box size fits readable text, so the old placement stamps it (not refused).
  const many = Array.from({ length: 12 }, (_, i) => typed(`A Payee With A Rather Long Name ${i}`));
  const input = stampInput(many, { left: 0.1, top: 0.1, width: 0.2, height: 0.1 });
  assert.equal(placeEndorsementInBox(input, { x: 12, y: 12, width: 24, height: 12 }, 120, 120, false), null);
  const after = renderEndorsementRaster(blankBack(120, 120), input);
  assert.equal(after.stampPlacement.placement, 'default_fallback');
  assert.equal(after.stampPlacement.outside_box, true);
});

test('without a box the stamp is what it was: the old placement code path is untouched', () => {
  const src = fs.readFileSync(path.join(ROOT, 'aws/functions/api/endorsement-composite.mjs'), 'utf8');
  // The box branch returns before the old layout starts.
  const branch = src.indexOf('if (placed) {');
  const oldLayout = src.indexOf('const naturalSafeZoneHeightPx = (ZONE_BOTTOM_PCT - ZONE_TOP_PCT) * natH;');
  assert.ok(branch > 0 && oldLayout > branch);
  assert.match(src.slice(branch, oldLayout), /return dest;\n  \}\n/);
  // Without a box nothing is placed in one, and the image carries no placement note.
  assert.ok(src.includes('const placed = savedBox ? placeEndorsementInBox('));
  // No box: no ink depends on box code. Rendering twice with and without an unusable box is the same image.
  const clients = [drawn('John Homeowner'), typed('Mary Homeowner')];
  const input = { clientSignatures: clients, companySignature: drawn('Freedom Adjustment'), companyName: 'Freedom Adjustment' };
  const plain = renderEndorsementRaster(blankBack(2000, 900), { ...input, override: { ...DEFAULT_OVERRIDE, xPct: 0.7, scale: 1.4 } });
  const junkBox = renderEndorsementRaster(blankBack(2000, 900), { ...input, override: { ...DEFAULT_OVERRIDE, xPct: 0.7, scale: 1.4, box: { left: 0.1 } } });
  assert.ok(plain.data.equals(junkBox.data));
  assert.equal(plain.stampPlacement, undefined);
  assert.equal(junkBox.stampPlacement, undefined);
  // The adjuster (browser) saves a placement without a box, so adjusting a stamp by hand replaces the box.
  const browserClamp = fs.readFileSync(path.join(ROOT, 'src/lib/endorsementLayout.ts'), 'utf8');
  assert.equal(/\bbox\b/.test(browserClamp), false);
});
