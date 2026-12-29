import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import { darkenPixels } from '../../src/lib/darkenCheckImage.ts';
import { isCheckScopedPathFor } from '../functions/api/storage-paths.mjs';

const pixel = (v, a = 255) => [v, v, v, a];
/** 90 paper pixels (235) and 10 faint ink pixels (200). */
const faint = () => new Uint8ClampedArray([...Array(90).fill(pixel(235)), ...Array(10).fill(pixel(200))].flat());

test('faint ink gets darker at every level while the paper stays light', () => {
  let previous = 200;
  for (const level of [1, 2, 3]) {
    const px = faint();
    darkenPixels(px, level);
    const ink = px[90 * 4];
    assert.ok(px[0] >= 250, `paper stays light at level ${level}: ${px[0]}`);
    assert.ok(ink < previous - 10, `ink is darker at level ${level}: ${ink} < ${previous}`);
    previous = ink;
  }
  assert.ok(previous < 120, `Most makes faint ink clearly dark: ${previous}`);
});

test('Off changes nothing, and transparency is never changed', () => {
  const off = faint();
  darkenPixels(off, 0);
  assert.deepEqual(off, faint());
  const px = new Uint8ClampedArray([...pixel(235, 40), ...pixel(200, 200)]);
  darkenPixels(px, 3);
  assert.deepEqual([px[3], px[7]], [40, 200]);
});

test('the whole picture follows one curve: a lighter pixel never ends up darker than a darker one', () => {
  for (const level of [1, 2, 3]) {
    const px = new Uint8ClampedArray(Array.from({ length: 256 }, (_, v) => pixel(v)).flat());
    darkenPixels(px, level);
    for (let v = 1; v < 256; v += 1) assert.ok(px[v * 4] >= px[(v - 1) * 4], `level ${level}, brightness ${v}`);
  }
});

test('a blank or black picture does not break', () => {
  darkenPixels(new Uint8ClampedArray(0), 3);
  const black = new Uint8ClampedArray([...pixel(0), ...pixel(0)]);
  darkenPixels(black, 3);
  assert.deepEqual([...black], [...pixel(0), ...pixel(0)]);
});

const inOrder = (src, steps) => {
  let from = 0;
  for (const step of steps) {
    const at = src.indexOf(step, from);
    assert.ok(at >= 0, `missing or out of order: ${step}`);
    from = at + step.length;
  }
};

test('the photo before darkening is saved, and listed in Files, before the check image is saved', () => {
  inOrder(readFileSync('src/lib/savePhotoBeforeDarkening.ts', 'utf8'), [
    '.upload(path, original', 'if (uploadError) throw uploadError;', '.from("check_files").insert(', 'if (fileRowError) throw fileRowError;', 'return path;',
  ]);
  inOrder(readFileSync('src/components/checks/ReuploadCheckImageButton.tsx', 'utf8'), [
    'await savePhotoBeforeDarkening(', '.upload(path, file', '.update(updatePayload',
  ]);
  inOrder(readFileSync('src/pages/CheckCommandCenter.tsx', 'utf8'), [
    'await createAwsCheck(', 'await savePhotoBeforeDarkening(', '.upload(frontPath, frontFile)', 'front_image_path: frontPath',
  ]);
  const id = '0f8fad5b-d9cb-469f-a165-70867728950e';
  assert.equal(isCheckScopedPathFor(`checks/reupload/${id}/front-1-before-darkening.jpg`, id), true);
});

test('Make darker is offered only where the photo before darkening is saved', () => {
  const cropper = readFileSync('src/components/checks/CheckImageCropper.tsx', 'utf8');
  assert.match(cropper, /allowDarken = false/);
  assert.match(cropper, /setDarkenFailed\(true\);\s*return;/);
  assert.match(readFileSync('src/components/checks/ReuploadCheckImageButton.tsx', 'utf8'), /allowDarken\n\s+onConfirm=\{\(cropped, placement, beforeDarkening\)/);
  const upload = readFileSync('src/pages/CheckCommandCenter.tsx', 'utf8');
  assert.match(upload, /allowDarken=\{isAwsStaging\(\)\}/);
  // A new photo, darkened or not, replaces what was remembered for its side, so an old original is never saved with it.
  assert.match(upload, /setBeforeDarkening\(\(saved\) => \(\{ \.\.\.saved, \[pendingCrop\.side\]: original \}\)\)/);
  for (const rel of ['src/pages/HomeownerCheckUpload.tsx', 'src/pages/HomeownerLedger.tsx',
    'src/components/cash-jobs/CashJobCheckUpload.tsx', 'src/components/check-review/EndorsementChecklist.tsx',
    'src/components/loss-draft/detail/LossDraftActionsTab.tsx']) {
    assert.doesNotMatch(readFileSync(rel, 'utf8'), /allowDarken/, rel);
  }
});
