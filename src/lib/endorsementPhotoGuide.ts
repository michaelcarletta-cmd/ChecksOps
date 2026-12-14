/**
 * Where the endorsement block lands on the back of a check, as fractions of the cropped back photo.
 *
 * The deposit renderer (endorsementDepositRender.ts in the browser, endorsement-composite.mjs on AWS)
 * places the signatures in a block centred at the default xPct, ENDORSEMENT_WIDTH_PCT of the image wide,
 * inside the safe zone from ZONE_TOP_PCT to ZONE_BOTTOM_PCT of its height. The back-photo crop screen
 * draws this box so the person cropping lines the check's printed "endorse here" lines up inside it:
 * every back photo then has its endorsement area in the same place, and the stamped signatures land on it.
 */
export interface EndorsementPhotoGuideInput {
  xPct: number;
  widthPct: number;
  topPct: number;
  bottomPct: number;
}

export interface EndorsementPhotoGuideBox {
  left: number;
  top: number;
  width: number;
  height: number;
}

const clamp01 = (value: number) => Math.min(1, Math.max(0, value));

export function endorsementPhotoGuideBox({ xPct, widthPct, topPct, bottomPct }: EndorsementPhotoGuideInput): EndorsementPhotoGuideBox {
  const left = clamp01(xPct - widthPct / 2);
  const right = clamp01(xPct + widthPct / 2);
  const top = clamp01(topPct);
  const bottom = clamp01(bottomPct);
  return { left, top, width: Math.max(0, right - left), height: Math.max(0, bottom - top) };
}
