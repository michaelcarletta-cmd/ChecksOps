// Owner request 2026-12-18: "Pay to the order should be on every automated check", and, asked
// whether to keep the per-check "Remove Pay to Order Text" button: "Remove the button".
//
// The server stamp (the image that goes to the bank) and every browser render and preview print
// "PAY TO THE ORDER OF / <owning tenant's Company Name> / FOR MOBILE DEPOSIT ONLY" for every
// check. A saved showPayToOrder: false is ignored. A blank Company Name still leaves the pay-to
// lines out (FOR MOBILE DEPOSIT ONLY still prints).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_OVERRIDE,
  bitmapTextExtent,
  clampEndorsementOverride,
  compositeEndorsementSignatures,
  fitEndorsementBlockToBox,
  makeInkSignatureDataUrl,
  renderDepositJpeg,
  renderEndorsementRaster,
} from '../functions/api/endorsement-composite.mjs';
import { syntheticCompliantCheckAltJpeg } from '../functions/api/providers/production/checkalt-image-compliance.mjs';
import {
  DEFAULT_ENDORSEMENT_OVERRIDE,
  clampEndorsementOverride as clampClientOverride,
} from '../../src/lib/endorsementLayout.ts';
import { endorsementOverrideAtGuide } from '../../src/lib/endorsementPhotoGuide.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const CHECK_ID = '44444444-4444-4444-8444-444444444444';
const TENANT_ID = '55555555-5555-4555-8555-555555555555';
const ORIGINAL_BACK = `checks/${CHECK_ID}/back-original.jpg`;

test('server clamp: pay-to is on for an override of {}, undefined and {showPayToOrder:false} (null: see the composite test)', () => {
  assert.equal(DEFAULT_OVERRIDE.showPayToOrder, true);
  assert.equal(clampEndorsementOverride({}).showPayToOrder, true);
  assert.equal(clampEndorsementOverride(undefined).showPayToOrder, true);
  assert.equal(clampEndorsementOverride({ showPayToOrder: false }).showPayToOrder, true);
  assert.equal(clampEndorsementOverride({ xPct: 0.2, showPayToOrder: false }).showPayToOrder, true);
  // The stored shape is unchanged: old rows with the key still parse, the other fields still clamp.
  assert.deepEqual(clampEndorsementOverride({ xPct: 0.2, yPct: 0.4, scale: 1.5, rotationDeg: 90, showPayToOrder: false }), {
    xPct: 0.2, yPct: 0.4, scale: 1.5, rotationDeg: 90, showPayToOrder: true,
  });
});

const compositeWith = async (endorsementOverride) => {
  const client = {
    query: async (sql) => {
      const compact = String(sql).replace(/\s+/g, ' ');
      if (compact.includes('FROM public.check_intake_items') && compact.includes('SELECT')) {
        return {
          rows: [{
            id: CHECK_ID,
            tenant_id: TENANT_ID,
            back_image_path: ORIGINAL_BACK,
            back_image_original_path: ORIGINAL_BACK,
            back_image_deposit_path: null,
            endorsement_override: endorsementOverride,
            endorsement_render_meta: {},
            status: 'endorsements_in_progress',
            check_stage: 'endorsing',
            deposited_at: null,
          }],
        };
      }
      if (compact.includes('FROM public.check_endorsements e')) {
        return {
          rows: [{
            id: 'e1',
            payee_name: 'Jane Doe',
            payee_type: 'insured',
            status: 'signed',
            signed_at: '2026-12-18T00:00:00.000Z',
            signature_image_url: makeInkSignatureDataUrl({ mark: 'J' }),
            signature_method: 'portal',
          }],
        };
      }
      if (compact.includes('FROM public.tenants')) return { rows: [{ name: 'Property Pros Consulting' }] };
      return { rows: [], rowCount: 0 };
    },
  };
  let renderInput = null;
  const result = await compositeEndorsementSignatures({
    client,
    checkId: CHECK_ID,
    deps: {
      loadDeposits: async () => [],
      downloadClaimFile: async () => syntheticCompliantCheckAltJpeg({ seed: 21, quality: 78 }),
      uploadClaimFile: async (rel) => ({ path: rel }),
      renderDepositJpeg: (bytes, input) => {
        renderInput = input;
        return renderDepositJpeg(bytes, input);
      },
      stampFingerprint: false,
    },
  });
  return { result, renderInput };
};

test('server composite: a check saved with {}, null or {showPayToOrder:false} is stamped with pay-to on', async () => {
  for (const saved of [{}, null, { xPct: 0.38, yPct: 0.5, scale: 1, rotationDeg: 0, showPayToOrder: false }]) {
    const { result, renderInput } = await compositeWith(saved);
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(renderInput.override.showPayToOrder, true, JSON.stringify(saved));
    assert.equal(renderInput.companyName, 'Property Pros Consulting');
  }
});

test('server stamp: a saved showPayToOrder:false gives the same bytes as true (the lines print anyway)', () => {
  const back = syntheticCompliantCheckAltJpeg({ seed: 22, quality: 78 });
  const base = {
    companyName: 'Property Pros Consulting',
    clientSignatures: [{ payee_name: 'Jane Doe', signature_image_url: makeInkSignatureDataUrl({ mark: 'J' }) }],
    companySignature: null,
  };
  const off = renderDepositJpeg(back, { ...base, override: { xPct: 0.38, yPct: 0.5, scale: 1, rotationDeg: 0, showPayToOrder: false } });
  const on = renderDepositJpeg(back, { ...base, override: { xPct: 0.38, yPct: 0.5, scale: 1, rotationDeg: 0, showPayToOrder: true } });
  const empty = renderDepositJpeg(back, { ...base, override: {} });
  assert.equal(off.ok, true);
  assert.equal(off.sha256, on.sha256);
  assert.equal(empty.sha256, on.sha256);
});

test('server stamp: the block measured for a box holds the pay-to lines; a blank Company Name leaves them out', () => {
  const box = { x: 100, y: 100, width: 600, height: 600 };
  const longEdge = 2000;
  const input = (companyName) => ({ companyName, clientSignatures: [], companySignature: null });
  const showPayToOrder = clampEndorsementOverride({ showPayToOrder: false }).showPayToOrder;

  // Blank name: the block is the one "FOR MOBILE DEPOSIT ONLY" line.
  for (const blank of ['', '   ']) {
    const fit = fitEndorsementBlockToBox(input(blank), box, longEdge, showPayToOrder);
    assert.ok(fit, 'FOR MOBILE DEPOSIT ONLY still prints');
    const line = bitmapTextExtent('FOR MOBILE DEPOSIT ONLY', fit.preset.fontSize);
    assert.equal(fit.height, line.height);
  }

  // A name: PAY TO THE ORDER OF, the name and FOR MOBILE DEPOSIT ONLY, three lines tall.
  const named = fitEndorsementBlockToBox(input('Acme'), box, longEdge, showPayToOrder);
  const fs0 = named.preset.fontSize;
  // The measuring ink rounds each line's top to a pixel, as the bitmap text does.
  const mobileTop = Math.round(fs0 + named.preset.lineGap + Math.round(fs0 * 1.2) + named.preset.lineGap);
  assert.equal(named.height, mobileTop + bitmapTextExtent('FOR MOBILE DEPOSIT ONLY', fs0).height);
  assert.ok(named.height > 2 * bitmapTextExtent('FOR MOBILE DEPOSIT ONLY', fs0).height);
});

test('server raster: a blank Company Name draws less ink than a named one, and still draws the mobile line', () => {
  const W = 800;
  const H = 1600;
  const blankBack = () => ({ width: W, height: H, data: Buffer.alloc(W * H * 4, 230) });
  const changed = (img) => {
    const ref = blankBack();
    let n = 0;
    for (let i = 0; i < img.data.length; i += 4) if (img.data[i] !== ref.data[i]) n += 1;
    return n;
  };
  const render = (companyName) => renderEndorsementRaster(blankBack(), {
    companyName,
    clientSignatures: [],
    companySignature: null,
    override: { showPayToOrder: false },
  });
  const blank = changed(render(''));
  const named = changed(render('Acme'));
  assert.ok(blank > 0, 'FOR MOBILE DEPOSIT ONLY prints with a blank name');
  assert.ok(named > blank, 'the pay-to lines print with a name, even for a saved showPayToOrder:false');
});

test('browser: defaults and clampEndorsementOverride give pay-to on; a saved false is ignored', () => {
  assert.equal(DEFAULT_ENDORSEMENT_OVERRIDE.showPayToOrder, true);
  assert.equal(
    clampClientOverride({ xPct: 0.38, yPct: 0.5, scale: 1, rotationDeg: 0, showPayToOrder: false }).showPayToOrder,
    true,
  );
  assert.equal(clampClientOverride({ ...DEFAULT_ENDORSEMENT_OVERRIDE }).showPayToOrder, true);
  // A new back photo keeps the other saved settings and turns pay-to on.
  const box = { left: 0.1, top: 0.2, width: 0.3, height: 0.4 };
  assert.equal(endorsementOverrideAtGuide({ showPayToOrder: false }, box).showPayToOrder, true);
  assert.equal(endorsementOverrideAtGuide(null, box).showPayToOrder, true);
});

test('browser: the deposit render clamps the override, so its block height and drawing include the pay-to lines', () => {
  const render = read('src/lib/endorsementDepositRender.ts');
  assert.match(render, /const override = clampEndorsementOverride\(/);
  assert.match(render, /showPayToOrder: override\.showPayToOrder,\s*\},\s*preset,/);
});

test('EndorsementAdjuster: no pay-to toggle; the preview and its height always include the pay-to lines', () => {
  const src = read('src/components/checks/EndorsementAdjuster.tsx');
  assert.doesNotMatch(src, /Remove Pay to Order Text/);
  assert.doesNotMatch(src, /Add Pay to Order Text/);
  assert.doesNotMatch(src, /!p\.showPayToOrder/);
  assert.doesNotMatch(src, /override\.showPayToOrder/);
  assert.match(src, /companyName,\s*\/\/[^\n]*\n\s*showPayToOrder: true,\s*\},\s*previewLayout,/);
  // Move, scale, rotate and reset are still there.
  assert.match(src, /clampEndorsementOverride\(\{ \.\.\.p, scale: v \}\)/);
  assert.match(src, /clampEndorsementOverride\(\{ \.\.\.p, rotationDeg: deg \}\)/);
  assert.match(src, /onClick=\{handleReset\}/);
  assert.match(src, /Pay to the order of/);
});

test('Check Command Center: the per-check pay-to toggle button is gone', () => {
  const src = read('src/pages/CheckCommandCenter.tsx');
  assert.doesNotMatch(src, /Remove Pay to Order Text/);
  assert.doesNotMatch(src, /Add Pay to Order Text/);
  assert.doesNotMatch(src, /showPayToOrder/);
  assert.match(src, /Adjust Received Endorsement/);
});

test('user-facing pay-to wording never names CheckAlt', () => {
  for (const rel of ['src/components/checks/EndorsementAdjuster.tsx', 'src/pages/CheckCommandCenter.tsx']) {
    const src = read(rel);
    for (const m of src.matchAll(/Pay to (?:the )?[Oo]rder[^\n]*/g)) assert.doesNotMatch(m[0], /CheckAlt/i, `${rel}: ${m[0]}`);
  }
});
