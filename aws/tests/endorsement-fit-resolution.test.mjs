// Adjust endorsement: the layout scales with the back image, so the endorsement takes the same
// share of the check whatever the scan or photo resolution (owner 2026-12-11).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import {
  ENDORSEMENT_REFERENCE_IMAGE_HEIGHT_PX,
  endorsementPixelUnit,
  fitEndorsementLayout,
} from '../../src/lib/endorsementFit.ts';

const read = (path) => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8');
const ZONE = 0.92 - 0.15;
const fit = (h, signerCount = 1, scale = 1) => fitEndorsementLayout({
  signerCount, zoneHeightPx: ZONE * h, requestedScale: scale, imageHeightPx: h,
});

test('the reference is the 1080 px deposit canvas, and the unit follows the image height', () => {
  assert.equal(ENDORSEMENT_REFERENCE_IMAGE_HEIGHT_PX, 1080);
  assert.equal(endorsementPixelUnit(1080), 1);
  assert.equal(endorsementPixelUnit(540), 0.5);
  assert.equal(endorsementPixelUnit(3240), 3);
  for (const bad of [undefined, 0, -5, Number.NaN]) assert.equal(endorsementPixelUnit(bad), 1);
});

test('a small scan, the reference and a phone photo get the same layout relative to the image', () => {
  for (const signers of [1, 2, 3, 4]) {
    for (const scale of [0.7, 1, 1.6]) {
      const ref = fit(1080, signers, scale);
      for (const h of [540, 3240]) {
        const got = fit(h, signers, scale);
        assert.equal(got.columns, ref.columns, `columns ${h}px ${signers} signers`);
        assert.equal(got.compactText, ref.compactText);
        for (const key of ['fontSize', 'signatureHeight', 'estimatedHeight']) {
          const share = got[key] / h;
          const refShare = ref[key] / 1080;
          assert.ok(Math.abs(share - refShare) / refShare < 0.06, `${key} ${h}px ${signers} signers x${scale}: ${share} vs ${refShare}`);
        }
      }
    }
  }
});

test('before the fix a small scan and a phone photo differed; without an image height nothing changes', () => {
  const legacy = (h) => fitEndorsementLayout({ signerCount: 1, zoneHeightPx: ZONE * h, requestedScale: 1 });
  assert.ok(legacy(540).fontSize / 540 > 2 * (legacy(3240).fontSize / 3240));
  assert.deepEqual(fit(1080), legacy(1080));
});

test('the adjuster preview and the deposit render both pass the image height', () => {
  const adjuster = read('src/components/checks/EndorsementAdjuster.tsx');
  const render = read('src/lib/endorsementDepositRender.ts');
  assert.match(adjuster, /imageHeightPx: imageHeight,/);
  assert.match(render, /imageHeightPx: natH,/);
  assert.match(adjuster, /20 \* endorsementPixelUnit\(imageHeight\)/);
  assert.match(render, /20 \* endorsementPixelUnit\(natH\) \* naturalToOutputScale/);
  assert.match(render, /ENDORSEMENT_RENDERER_VERSION = "canvas-v4"/);
});
