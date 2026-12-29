import type { DarkenLevel } from "./darkenCheckImage";

/**
 * "This check looks too light" (owner 2026-12-29): how light the darkest ink of a check photo is next to its paper.
 *
 * Each small square of the picture is compared with its own paper, so a shadow or colored paper does not count as ink.
 * It is a hint for the person, never a block: it judges the darkest ink only, so a check with dark print and one faint
 * line is not caught, and it does not know what the bank will accept.
 */

/** Ink at or above this share of the paper's brightness is too light. Set with made-up checks, not bank results. */
export const TOO_LIGHT_INK = 0.6;
/** The darkest ink is what this share of the picture is at or below: about what the numbers along the bottom cover. */
const INK_SHARE = 0.005;
/** The outer edge of the crop is left out: the table behind the check often shows there. */
const EDGE_SHARE = 0.06;
const TILE = 40;
/** The same paper measure as Make darker: most of a square is paper, and a nearly black one has none to measure. */
const PAPER_SHARE = 0.8;
const MIN_PAPER = 64;

/** 0 is black ink, 1 is ink as light as the paper. Null when the picture is too small to judge. */
export function measureInk(px: Uint8ClampedArray, width: number, height: number): number | null {
  const left = Math.floor(width * EDGE_SHARE);
  const top = Math.floor(height * EDGE_SHARE);
  const right = width - left;
  const bottom = height - top;
  if (right - left < TILE || bottom - top < TILE) return null;

  const shares = new Uint32Array(101);
  let total = 0;
  for (let ty = top; ty < bottom; ty += TILE) {
    for (let tx = left; tx < right; tx += TILE) {
      const counts = new Uint32Array(256);
      let size = 0;
      for (let y = ty; y < Math.min(bottom, ty + TILE); y++) {
        for (let x = tx; x < Math.min(right, tx + TILE); x++) {
          const i = (y * width + x) * 4;
          counts[Math.round(0.299 * px[i] + 0.587 * px[i + 1] + 0.114 * px[i + 2])]++;
          size++;
        }
      }
      let paper = 0;
      for (let seen = counts[0]; seen < size * PAPER_SHARE && paper < 255; seen += counts[paper]) paper++;
      paper = Math.max(MIN_PAPER, paper);
      for (let v = 0; v < 256; v++) shares[Math.min(100, Math.round((v / paper) * 100))] += counts[v];
      total += size;
    }
  }
  let ink = 0;
  for (let seen = shares[0]; seen < total * INK_SHARE && ink < 100; seen += shares[ink]) ink++;
  return ink / 100;
}

/** What to say about the picture at the level picked now. Null: say nothing. */
export type InkAdvice =
  | { kind: "darken"; level: DarkenLevel }
  | { kind: "retake" };

/** `gamma` is Make darker's curve: at a level, ink of strength s comes out as s ** gamma[level]. */
export function inkAdvice(ink: number | null, level: DarkenLevel, gamma: Readonly<Record<DarkenLevel, number>>): InkAdvice | null {
  if (ink === null || ink ** gamma[level] < TOO_LIGHT_INK) return null;
  const enough = ([1, 2, 3] as const).find((next) => next > level && ink ** gamma[next] < TOO_LIGHT_INK);
  return enough ? { kind: "darken", level: enough } : { kind: "retake" };
}
