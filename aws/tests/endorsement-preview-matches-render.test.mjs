// Adjust endorsement: the generated deposit image lands where the saved preview showed the
// endorsement (owner 2026-12-12: "the final endorsement image seems to be moving slightly after
// I save it"). The preview and the render share one block height and one clamp.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import {
  endorsementBlockCenterY,
  estimateEndorsementBlockHeight,
  fitEndorsementLayout,
} from '../../src/lib/endorsementFit.ts';

const read = (path) => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8');
const m = { fontSize: 28, lineGap: 18, rowGap: 24, signatureHeight: 110, columns: 1 };
const img = { signature_image_url: 'https://x/sig.png' };
const typed = { signature_image_url: 'typed:Jane Doe' };

test('a typed signature counts one text line, an image signature counts the signature box', () => {
  const base = { companySignature: null, companyName: '', showPayToOrder: false };
  const withImage = estimateEndorsementBlockHeight({ ...base, clientSignatures: [img] }, m);
  const withTyped = estimateEndorsementBlockHeight({ ...base, clientSignatures: [typed] }, m);
  assert.equal(withImage, 28 + 9 + 110 + 24);
  assert.equal(withTyped, 28 + 9 + 28 + 24);
  // Two columns: a row with any image is as tall as the image.
  const two = { ...m, columns: 2 };
  assert.equal(estimateEndorsementBlockHeight({ ...base, clientSignatures: [typed, img] }, two), 28 + 9 + 110 + 24);
});

test('header and company signature heights follow what the render draws', () => {
  const h = estimateEndorsementBlockHeight({
    clientSignatures: [img],
    companySignature: { signature_image_url: null },
    companyName: 'Freedom Adjustment',
    showPayToOrder: true,
  }, m);
  const company = Math.round(28 * 1.2) + 18;
  assert.equal(h, (28 + 18) + company + (28 + 24) + (28 + 9 + 110 + 24) + company + 28);
});

test('the center stays where saved while the block fits, and is pulled inside the zone lines otherwise', () => {
  assert.equal(endorsementBlockCenterY(0.5, 100, 800, 200), 500);
  assert.equal(endorsementBlockCenterY(0.03, 100, 800, 200), 200);
  assert.equal(endorsementBlockCenterY(0.95, 100, 800, 200), 800);
  // Taller than the zone: the top stays on the top line, as the render always did.
  assert.equal(endorsementBlockCenterY(0.5, 100, 800, 1000), 600);
});

test('the same saved position gives the same place on the check at preview and render size', () => {
  const natH = 1080;
  const layout = fitEndorsementLayout({ signerCount: 2, zoneHeightPx: 0.77 * natH, requestedScale: 1.4, imageHeightPx: natH });
  const content = { clientSignatures: [img, typed], companySignature: img, companyName: 'Acme', showPayToOrder: true };
  for (const yPct of [0.03, 0.2, 0.5, 0.9]) {
    const shares = [0.4, 1, 2.2].map((scale) => {
      const H = natH * scale;
      const scaled = { ...layout, fontSize: layout.fontSize * scale, lineGap: layout.lineGap * scale, rowGap: layout.rowGap * scale, signatureHeight: layout.signatureHeight * scale };
      // The preview scales the image-pixel height; the render measures scaled metrics.
      const preview = endorsementBlockCenterY(yPct, 0.15 * H, 0.77 * H, estimateEndorsementBlockHeight(content, layout) * scale);
      const render = endorsementBlockCenterY(yPct, 0.15 * H, 0.77 * H, estimateEndorsementBlockHeight(content, scaled));
      assert.ok(Math.abs(preview - render) / H < 0.003, `yPct ${yPct} scale ${scale}: ${preview} vs ${render}`);
      return preview / H;
    });
    assert.ok(Math.max(...shares) - Math.min(...shares) < 0.003, `yPct ${yPct}: ${shares}`);
  }
});

test('the adjuster preview and the deposit render both place the block with the shared functions', () => {
  const adjuster = read('src/components/checks/EndorsementAdjuster.tsx');
  const render = read('src/lib/endorsementDepositRender.ts');
  for (const src of [adjuster, render]) {
    assert.match(src, /estimateEndorsementBlockHeight\(/);
    assert.match(src, /endorsementBlockCenterY\(/);
  }
  assert.doesNotMatch(render, /function estimateBlockHeight/);
  assert.doesNotMatch(adjuster, /const centerYPx = safeZoneTopPx \+ override\.yPct \* safeZoneHeightPx/);
});
