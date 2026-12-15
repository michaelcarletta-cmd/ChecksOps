/**
 * Where the endorsement block lands on the back of a check, as fractions of the cropped back photo.
 *
 * The deposit renderer (endorsementDepositRender.ts in the browser, endorsement-composite.mjs on AWS)
 * places the signatures in a block centred at the default xPct, ENDORSEMENT_WIDTH_PCT of the image wide,
 * inside the safe zone from ZONE_TOP_PCT to ZONE_BOTTOM_PCT of its height. The back-photo crop screen
 * draws this box so the person cropping lines the check's printed "endorse here" lines up inside it:
 * every back photo then has its endorsement area in the same place, and the stamped signatures land on it.
 *
 * Where the screen can save it, the person may also slide the box left or right onto the check's
 * endorsement area (owner 2026-12-15: "I need to be able to move that box"). The box centre becomes the
 * check's endorsement_override.xPct, which both renderers read, so the stamp follows the box.
 */
import { DEFAULT_ENDORSEMENT_OVERRIDE, clampEndorsementOverride, type EndorsementOverride } from "./endorsementLayout.ts";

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

/**
 * The box centre after a sideways drag of deltaFraction (a fraction of the cropped photo's width).
 * The whole box stays on the photo, and the centre stays inside what the renderers accept.
 */
export function endorsementGuideXAfterDrag(startXPct: number, deltaFraction: number, widthPct: number): number {
  const half = widthPct / 2;
  const moved = Math.min(1 - half, Math.max(half, startXPct + deltaFraction));
  return clampEndorsementOverride({ ...DEFAULT_ENDORSEMENT_OVERRIDE, xPct: moved }).xPct;
}

/**
 * The endorsement_override to save with a new back photo: the check's saved placement (or the default)
 * with only its sideways position replaced by the box centre.
 */
export function endorsementOverrideAtGuide(
  saved: Partial<EndorsementOverride> | null | undefined,
  guideXPct: number,
): EndorsementOverride {
  const base = saved && typeof saved === "object" && !Array.isArray(saved) ? saved : {};
  return clampEndorsementOverride({ ...DEFAULT_ENDORSEMENT_OVERRIDE, ...base, xPct: guideXPct });
}
