/**
 * Where the endorsement block lands on the back of a check, as fractions of the cropped back photo.
 *
 * The deposit renderer (endorsementDepositRender.ts in the browser, endorsement-composite.mjs on AWS)
 * places the signatures in a block centred at the default xPct, ENDORSEMENT_WIDTH_PCT of the image wide,
 * inside the safe zone from ZONE_TOP_PCT to ZONE_BOTTOM_PCT of its height. The back-photo crop screen
 * draws this box so the person cropping lines the check's printed "endorse here" lines up inside it:
 * every back photo then has its endorsement area in the same place, and the stamped signatures land on it.
 *
 * Where the screen can save it, the back photo is taken tall (the check standing up, owner 2026-12-15:
 * "the photo should be taken the other vertical way to fit the endorsement") and the person drags the box
 * anywhere and resizes it onto the check's endorsement area. The box is saved as endorsement_override.box
 * (left, top, width, height as fractions of the cropped photo); the AWS stamp fits the signatures inside it.
 */
import { DEFAULT_ENDORSEMENT_OVERRIDE, clampEndorsementOverride, type EndorsementOverride } from "./endorsementLayout.ts";

export interface EndorsementPhotoGuideInput {
  xPct: number;
  widthPct: number;
  topPct: number;
  bottomPct: number;
}

export type EndorsementPhotoGuideBox = {
  left: number;
  top: number;
  width: number;
  height: number;
};

const clamp01 = (value: number) => Math.min(1, Math.max(0, value));

export function endorsementPhotoGuideBox({ xPct, widthPct, topPct, bottomPct }: EndorsementPhotoGuideInput): EndorsementPhotoGuideBox {
  const left = clamp01(xPct - widthPct / 2);
  const right = clamp01(xPct + widthPct / 2);
  const top = clamp01(topPct);
  const bottom = clamp01(bottomPct);
  return { left, top, width: Math.max(0, right - left), height: Math.max(0, bottom - top) };
}

/** The smallest box side the stamp accepts (ENDORSEMENT_BOX_MIN_PCT in endorsement-composite.mjs). */
export const ENDORSEMENT_BOX_MIN_PCT = 0.05;
/** The smallest box the crop screen lets a person make: small enough for any check, big enough to hold a name. */
export const ENDORSEMENT_GUIDE_MIN_WIDTH_PCT = 0.3;
export const ENDORSEMENT_GUIDE_MIN_HEIGHT_PCT = 0.1;

/** Where the box starts on a tall back photo: across the top end, where a standing check is endorsed. */
export const DEFAULT_TALL_ENDORSEMENT_BOX: EndorsementPhotoGuideBox = { left: 0.08, top: 0.04, width: 0.84, height: 0.2 };

export type EndorsementGuideDragMode = "move" | "nw" | "ne" | "sw" | "se";

/** A usable box (numbers, on the photo, not too small) or null. The same rule as the AWS stamp. */
export function normalizeEndorsementBox(box: unknown): EndorsementPhotoGuideBox | null {
  if (!box || typeof box !== "object" || Array.isArray(box)) return null;
  const record = box as Record<string, unknown>;
  const n = ["left", "top", "width", "height"].map((key) => (typeof record[key] === "number" ? (record[key] as number) : NaN));
  if (!n.every(Number.isFinite)) return null;
  const left = clamp01(n[0]);
  const top = clamp01(n[1]);
  const width = Math.min(1 - left, n[2]);
  const height = Math.min(1 - top, n[3]);
  if (width < ENDORSEMENT_BOX_MIN_PCT || height < ENDORSEMENT_BOX_MIN_PCT) return null;
  return { left, top, width, height };
}

/**
 * The box after a drag of (dx, dy), both fractions of the cropped photo. "move" slides the whole box;
 * a corner resizes it while the opposite corner stays put. The box never leaves the photo and never
 * gets smaller than the minimum.
 */
export function endorsementGuideBoxAfterDrag(
  start: EndorsementPhotoGuideBox,
  mode: EndorsementGuideDragMode,
  dx: number,
  dy: number,
): EndorsementPhotoGuideBox {
  const minW = ENDORSEMENT_GUIDE_MIN_WIDTH_PCT;
  const minH = ENDORSEMENT_GUIDE_MIN_HEIGHT_PCT;
  if (mode === "move") {
    return {
      left: Math.min(1 - start.width, Math.max(0, start.left + dx)),
      top: Math.min(1 - start.height, Math.max(0, start.top + dy)),
      width: start.width,
      height: start.height,
    };
  }
  let left = start.left;
  let top = start.top;
  let right = start.left + start.width;
  let bottom = start.top + start.height;
  if (mode === "nw" || mode === "sw") left = Math.min(right - minW, Math.max(0, left + dx));
  else right = Math.max(left + minW, Math.min(1, right + dx));
  if (mode === "nw" || mode === "ne") top = Math.min(bottom - minH, Math.max(0, top + dy));
  else bottom = Math.max(top + minH, Math.min(1, bottom + dy));
  return { left, top, width: right - left, height: bottom - top };
}

/** How far one press of an arrow button moves the box: 2% of the cropped photo. */
export const ENDORSEMENT_GUIDE_NUDGE_STEP = 0.02;
/** How much one press of Bigger grows the box (Smaller divides by it). */
export const ENDORSEMENT_GUIDE_SCALE_STEP = 1.1;

/**
 * The box after an arrow button press: moved by (dx, dy), fractions of the cropped photo, its size kept.
 * The same rule as a drag inside the box: it never leaves the photo.
 */
export function endorsementGuideBoxNudged(start: EndorsementPhotoGuideBox, dx: number, dy: number): EndorsementPhotoGuideBox {
  return endorsementGuideBoxAfterDrag(start, "move", dx, dy);
}

/**
 * The box after Bigger (factor above 1) or Smaller (factor below 1): resized around its centre, never
 * smaller than the minimum, never bigger than the photo, and moved back onto the photo where it would
 * stick out.
 */
export function endorsementGuideBoxScaled(start: EndorsementPhotoGuideBox, factor: number): EndorsementPhotoGuideBox {
  if (!Number.isFinite(factor) || factor <= 0) return { ...start };
  const width = Math.min(1, Math.max(ENDORSEMENT_GUIDE_MIN_WIDTH_PCT, start.width * factor));
  const height = Math.min(1, Math.max(ENDORSEMENT_GUIDE_MIN_HEIGHT_PCT, start.height * factor));
  const centreX = start.left + start.width / 2;
  const centreY = start.top + start.height / 2;
  return {
    left: Math.min(1 - width, Math.max(0, centreX - width / 2)),
    top: Math.min(1 - height, Math.max(0, centreY - height / 2)),
    width,
    height,
  };
}

/**
 * The endorsement_override to save with a new back photo: the check's saved settings (or the
 * defaults; pay-to is always on, owner 2026-12-18), with the box the person placed. xPct is set
 * to the box centre so a stamp that does not know boxes yet still lands near it.
 */
export function endorsementOverrideAtGuide(
  saved: Partial<EndorsementOverride> | null | undefined,
  guideBox: EndorsementPhotoGuideBox,
): EndorsementOverride & { box?: EndorsementPhotoGuideBox } {
  const base = saved && typeof saved === "object" && !Array.isArray(saved) ? saved : {};
  const box = normalizeEndorsementBox(guideBox);
  const override = clampEndorsementOverride({
    ...DEFAULT_ENDORSEMENT_OVERRIDE,
    ...base,
    ...(box ? { xPct: box.left + box.width / 2 } : {}),
  });
  return box ? { ...override, box } : override;
}
