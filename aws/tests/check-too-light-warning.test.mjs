import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import { inkAdvice, measureInk } from '../../src/lib/checkInkStrength.ts';
import { DARKEN_GAMMA, darkenPixels } from '../../src/lib/darkenCheckImage.ts';

const W = 600;
const H = 260;
/** A made-up check: paper(x) is its brightness across, and rows of 3 px strokes have `ink` times that brightness. */
const check = (ink, paper = () => 220, table = null) => {
  const px = new Uint8ClampedArray(W * H * 4);
  for (let y = 0; y < H; y += 1) {
    for (let x = 0; x < W; x += 1) {
      const stroke = y % 60 >= 30 && y % 60 < 40 && x % 12 < 3 && x > 60 && x < 540;
      let v = paper(x) * (stroke ? ink : 1);
      if (table !== null && (x < 12 || y < 6 || x >= W - 12 || y >= H - 6)) v = table;
      px.set([v, v, v, 255], (y * W + x) * 4);
    }
  }
  return px;
};
const advice = (px, level = 0) => inkAdvice(measureInk(px, W, H), level, DARKEN_GAMMA);

test('normal ink gets no warning; faint ink does, with a level that is enough', () => {
  assert.equal(advice(check(0.3)), null);
  assert.equal(advice(check(0.5)), null);
  assert.deepEqual(advice(check(0.7)), { kind: 'darken', level: 1 });
  assert.deepEqual(advice(check(0.85)), { kind: 'darken', level: 2 });
  assert.deepEqual(advice(check(0.9)), { kind: 'darken', level: 3 });
});

test('the level it suggests really clears the warning on the darkened picture', () => {
  for (const ink of [0.65, 0.7, 0.8, 0.85, 0.9]) {
    const px = check(ink);
    const { level } = advice(px);
    assert.equal(advice(px, level), null, `level ${level} is enough for ${ink}`);
    darkenPixels(px, level);
    assert.equal(advice(px), null, `darkened picture passes for ${ink}`);
  }
});

test('ink that even Most cannot fix asks for a new photo, at every level', () => {
  for (const level of [0, 1, 2, 3]) assert.deepEqual(advice(check(0.96), level), { kind: 'retake' });
});

test('a shadow, a dark table at the edge or a dim photo does not hide faint ink or fake a warning', () => {
  const shadow = (x) => 230 - (x / W) * 130;
  assert.equal(advice(check(0.4, shadow)), null);
  assert.equal(advice(check(0.85, shadow))?.kind, 'darken');
  assert.equal(advice(check(0.85, () => 220, 20))?.kind, 'darken');
  assert.equal(advice(check(0.4, () => 110)), null);
});

test('a tiny crop is not judged', () => {
  assert.equal(measureInk(new Uint8ClampedArray(20 * 20 * 4), 20, 20), null);
  assert.equal(inkAdvice(null, 0, DARKEN_GAMMA), null);
});

test('the warning is only a hint: not on the back, and Use this crop never waits for it', () => {
  const cropper = readFileSync('src/components/checks/CheckImageCropper.tsx', 'utf8');
  assert.match(cropper, /warnIfLight=\{side !== "back"\}/);
  assert.doesNotMatch(cropper, /inkAdvice|measureInk/);
});
