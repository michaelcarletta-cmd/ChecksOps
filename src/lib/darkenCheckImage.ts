/**
 * "Make darker" for a faint check photo (owner 2026-12-29).
 *
 * One tone curve is applied to every pixel of the picture, so nothing is drawn, erased or moved: ink that is only a
 * little darker than the paper becomes clearly darker, and the paper stays light. The picture becomes black and white.
 * It cannot bring back ink the photo did not capture.
 */
export type DarkenLevel = 0 | 1 | 2 | 3;

export const DARKEN_LEVELS: ReadonlyArray<{ level: DarkenLevel; label: string }> = [
  { level: 0, label: "Off" },
  { level: 1, label: "A little" },
  { level: 2, label: "More" },
  { level: 3, label: "Most" },
];

/** How steep the curve is at each level; 1 would change nothing but the color. */
export const DARKEN_GAMMA: Readonly<Record<DarkenLevel, number>> = { 0: 1, 1: 2, 2: 3.5, 3: 6 };
/** The paper is the brightness that this share of the picture is at or below (most of a check is paper). */
const PAPER_SHARE = 0.8;
/** A nearly black picture has no paper to measure; do not blow its noise up to white. */
const MIN_PAPER = 64;

const luminance = (r: number, g: number, b: number) => Math.round(0.299 * r + 0.587 * g + 0.114 * b);

/** Darkens RGBA pixels in place. Level 0 leaves them untouched. Alpha is never changed. */
export function darkenPixels(px: Uint8ClampedArray, level: DarkenLevel): void {
  if (level === 0 || px.length === 0) return;
  const counts = new Uint32Array(256);
  for (let i = 0; i < px.length; i += 4) counts[luminance(px[i], px[i + 1], px[i + 2])]++;
  const target = (px.length / 4) * PAPER_SHARE;
  let paper = 0;
  for (let seen = counts[0]; seen < target && paper < 255; seen += counts[paper]) paper++;
  paper = Math.max(MIN_PAPER, paper);

  const curve = new Uint8ClampedArray(256);
  for (let v = 0; v < 256; v++) curve[v] = Math.round(255 * Math.min(1, v / paper) ** DARKEN_GAMMA[level]);
  for (let i = 0; i < px.length; i += 4) {
    const out = curve[luminance(px[i], px[i + 1], px[i + 2])];
    px[i] = out;
    px[i + 1] = out;
    px[i + 2] = out;
  }
}

export function darkenCanvas(canvas: HTMLCanvasElement, level: DarkenLevel): void {
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) throw new Error("This browser could not change the picture.");
  const image = ctx.getImageData(0, 0, canvas.width, canvas.height);
  darkenPixels(image.data, level);
  ctx.putImageData(image, 0, 0);
}

/** A darker copy of the photo. The file passed in is not changed. */
export async function darkenImageFile(file: File, level: DarkenLevel): Promise<File> {
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    await new Promise<void>((resolve, reject) => {
      img.onload = () => resolve();
      img.onerror = () => reject(new Error("The picture could not be opened."));
      img.src = url;
    });
    const canvas = document.createElement("canvas");
    canvas.width = img.naturalWidth;
    canvas.height = img.naturalHeight;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    if (!ctx) throw new Error("This browser could not change the picture.");
    ctx.drawImage(img, 0, 0);
    darkenCanvas(canvas, level);
    const blob = await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob(
        (b) => (b && b.size > 0 ? resolve(b) : reject(new Error("The darker picture came out empty."))),
        "image/jpeg",
        0.92,
      );
    });
    return new File([blob], `${file.name.replace(/\.[^.]+$/, "") || "check"}_darker.jpg`, { type: "image/jpeg" });
  } finally {
    URL.revokeObjectURL(url);
  }
}
