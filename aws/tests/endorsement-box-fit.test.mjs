/**
 * The stamp fits the endorsement box (owner 2026-12-15: the box on the back photo is moved and resized
 * onto the check's endorsement area; "build the stamp fits the box").
 *
 * A check whose endorsement_override carries a box is stamped inside that box and nowhere else. A check
 * without one is stamped exactly as before. A box too small for readable text is refused, not overdrawn.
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
  makeInkSignatureDataUrl,
  normalizeEndorsementBox,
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
    let after;
    try {
      after = renderEndorsementRaster(blankBack(c.width, c.height), stampInput(clients, c.box, { showPayToOrder: c.showPayToOrder }));
    } catch (error) {
      // Refused is allowed; drawing outside is not.
      assert.equal(error.code, 'endorsement_box_too_small', JSON.stringify(c));
      continue;
    }
    const ink = inkCount(before, after, c.box);
    assert.equal(ink.outside, 0, JSON.stringify(c));
    assert.ok(ink.inside > 0, JSON.stringify(c));
    stamped += 1;
  }
  // Most of these boxes are roomy: the test must not pass by refusing everything.
  assert.ok(stamped >= cases.length * 0.9, `${stamped} of ${cases.length} stamped`);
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

test('a box too small for readable text is refused with a clear message, and nothing is stamped', () => {
  const clients = [drawn('John Homeowner'), drawn('Mary Homeowner'), typed('A Third Payee With A Long Name')];
  const tiny = { left: 0.1, top: 0.1, width: 0.12, height: 0.06 };
  assert.throws(() => renderEndorsementRaster(blankBack(900, 2000), stampInput(clients, tiny)), { code: 'endorsement_box_too_small' });
  const jpeg = encodeJpegBuffer(blankBack(900, 2000), 90);
  const refused = renderDepositJpeg(jpeg, stampInput(clients, tiny));
  assert.deepEqual(Object.keys(refused), ['ok', 'error', 'message']);
  assert.equal(refused.ok, false);
  assert.equal(refused.error, 'endorsement_box_too_small');
  assert.match(refused.message, /Make the box bigger/);
  // A roomy box on the same photo is a normal bank image.
  const ok = renderDepositJpeg(jpeg, stampInput(clients, { left: 0.05, top: 0.05, width: 0.9, height: 0.35 }));
  assert.equal(ok.ok, true);
  assert.equal(ok.width, 1920);
  assert.equal(ok.height, 1080);
});

test('without a box the stamp is what it was: the old placement code path is untouched', () => {
  const src = fs.readFileSync(path.join(ROOT, 'aws/functions/api/endorsement-composite.mjs'), 'utf8');
  // The box branch returns before the old layout starts.
  const branch = src.indexOf('if (override.box) {');
  const oldLayout = src.indexOf('const naturalSafeZoneHeightPx = (ZONE_BOTTOM_PCT - ZONE_TOP_PCT) * natH;');
  assert.ok(branch > 0 && oldLayout > branch);
  assert.match(src.slice(branch, oldLayout), /return dest;\n  \}\n/);
  // No box: no ink depends on box code. Rendering twice with and without an unusable box is the same image.
  const clients = [drawn('John Homeowner'), typed('Mary Homeowner')];
  const input = { clientSignatures: clients, companySignature: drawn('Freedom Adjustment'), companyName: 'Freedom Adjustment' };
  const plain = renderEndorsementRaster(blankBack(2000, 900), { ...input, override: { ...DEFAULT_OVERRIDE, xPct: 0.7, scale: 1.4 } });
  const junkBox = renderEndorsementRaster(blankBack(2000, 900), { ...input, override: { ...DEFAULT_OVERRIDE, xPct: 0.7, scale: 1.4, box: { left: 0.1 } } });
  assert.ok(plain.data.equals(junkBox.data));
  // The adjuster (browser) saves a placement without a box, so adjusting a stamp by hand replaces the box.
  const browserClamp = fs.readFileSync(path.join(ROOT, 'src/lib/endorsementLayout.ts'), 'utf8');
  assert.equal(/\bbox\b/.test(browserClamp), false);
});
