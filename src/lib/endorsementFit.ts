export type EndorsementFitInput = {
  signerCount: number;
  zoneHeightPx: number;
  requestedScale: number;
  /**
   * Natural height of the back image in pixels. The presets below are tuned for a
   * back image ENDORSEMENT_REFERENCE_IMAGE_HEIGHT_PX tall; every pixel value is
   * scaled by imageHeightPx / reference, so the endorsement takes the same share
   * of the check whatever the scan or photo resolution (owner 2026-12-11).
   * Omitted: the presets are used as raw pixels (the old behaviour).
   */
  imageHeightPx?: number;
};

/** The deposit canvas height (CHECKALT_CANVAS_HEIGHT); the presets are tuned for it. */
export const ENDORSEMENT_REFERENCE_IMAGE_HEIGHT_PX = 1080;

/** Image pixels per preset pixel for a back image this tall. */
export function endorsementPixelUnit(imageHeightPx?: number): number {
  return typeof imageHeightPx === "number" && Number.isFinite(imageHeightPx) && imageHeightPx > 0
    ? imageHeightPx / ENDORSEMENT_REFERENCE_IMAGE_HEIGHT_PX
    : 1;
}

export type EndorsementLayoutPreset = {
  fontSize: number;
  lineGap: number;
  rowGap: number;
  signatureHeight: number;
  columns: 1 | 2;
  compactText: boolean;
  scale: number;
};

export type EndorsementMeasuredLayout = EndorsementLayoutPreset & {
  estimatedHeight: number;
};

const PRESETS: EndorsementLayoutPreset[] = [
  {
    fontSize: 28,
    lineGap: 18,
    rowGap: 24,
    signatureHeight: 110,
    columns: 1,
    compactText: false,
    scale: 1,
  },
  {
    fontSize: 24,
    lineGap: 14,
    rowGap: 18,
    signatureHeight: 92,
    columns: 1,
    compactText: true,
    scale: 0.92,
  },
  {
    fontSize: 22,
    lineGap: 12,
    rowGap: 14,
    signatureHeight: 78,
    columns: 2,
    compactText: true,
    scale: 0.86,
  },
  {
    fontSize: 20,
    lineGap: 10,
    rowGap: 10,
    signatureHeight: 64,
    columns: 2,
    compactText: true,
    scale: 0.8,
  },
];

function estimateHeaderHeight(preset: EndorsementLayoutPreset) {
  const headerLines = preset.compactText ? 2 : 3;
  return headerLines * (preset.fontSize + preset.lineGap);
}

function estimateSignerBlockHeight(
  signerCount: number,
  preset: EndorsementLayoutPreset,
  unit: number,
) {
  const rows = preset.columns === 2 ? Math.ceil(signerCount / 2) : signerCount;
  const perRow = preset.fontSize + 8 * unit + preset.signatureHeight + preset.rowGap;
  return rows * perRow;
}

export function measurePreset(
  signerCount: number,
  preset: EndorsementLayoutPreset,
  unit = 1,
): EndorsementMeasuredLayout {
  const headerHeight = estimateHeaderHeight(preset);
  const signerHeight = estimateSignerBlockHeight(signerCount, preset, unit);
  const footerHeight = preset.fontSize + preset.lineGap + preset.signatureHeight + 20 * unit;

  return {
    ...preset,
    estimatedHeight: Math.ceil(headerHeight + signerHeight + footerHeight),
  };
}

function scalePreset(
  preset: EndorsementLayoutPreset,
  factor: number,
  round: boolean,
): EndorsementLayoutPreset {
  const px = (v: number) => (round ? Math.round(v * factor) : v * factor);
  return {
    ...preset,
    fontSize: px(preset.fontSize),
    lineGap: px(preset.lineGap),
    rowGap: px(preset.rowGap),
    signatureHeight: px(preset.signatureHeight),
  };
}

export function fitEndorsementLayout({
  signerCount,
  zoneHeightPx,
  requestedScale,
  imageHeightPx,
}: EndorsementFitInput): EndorsementMeasuredLayout {
  const userScale = requestedScale || 1;
  const unit = endorsementPixelUnit(imageHeightPx);
  // Presets in this image's pixels; unrounded so the choice below does not depend on resolution.
  const measureAt = (preset: EndorsementLayoutPreset) =>
    measurePreset(signerCount, scalePreset(preset, unit, false), unit);

  // Pick the largest preset that leaves vertical room to drag the endorsement.
  // We require the block to be no more than ~65% of the zone so the user has
  // meaningful freedom of placement; fall back to a strict fit if nothing
  // satisfies that, and finally to the smallest preset.
  const PLACEMENT_HEADROOM = 0.65;
  let basePreset: EndorsementLayoutPreset | null = null;
  for (const preset of PRESETS) {
    const measured = measureAt(preset);
    if (measured.estimatedHeight <= zoneHeightPx * PLACEMENT_HEADROOM) {
      basePreset = preset;
      break;
    }
  }
  if (!basePreset) {
    for (const preset of PRESETS) {
      const measured = measureAt(preset);
      if (measured.estimatedHeight <= zoneHeightPx) {
        basePreset = preset;
        break;
      }
    }
  }
  if (!basePreset) basePreset = PRESETS[PRESETS.length - 1];

  // Apply image unit and user scale to all dimensions directly (not as CSS transform)
  const scaled: EndorsementLayoutPreset = {
    // Whole pixels at the reference height (the old output); fractional elsewhere so a
    // small scan keeps the same proportions as a large photo.
    ...scalePreset(basePreset, unit * userScale, unit === 1),
    scale: userScale,
  };

  return measurePreset(signerCount, scaled, unit);
}

/** What the block height depends on: the signer rows, the company signature and the header. */
export type EndorsementBlockContent = {
  clientSignatures: ReadonlyArray<{ signature_image_url: string | null }>;
  companySignature: { signature_image_url: string | null } | null;
  companyName: string;
  showPayToOrder: boolean;
};

export type EndorsementBlockMetrics = {
  fontSize: number;
  lineGap: number;
  rowGap: number;
  signatureHeight: number;
  columns: 1 | 2;
};

/** A drawn signature image; blank or "typed:" signatures are drawn as one line of text. */
export function isImageSignature(url: string | null | undefined): boolean {
  return Boolean(url) && !String(url).startsWith("typed:");
}

/**
 * Height of the endorsement block as renderDepositImage draws it and the adjuster preview
 * shows it. A typed signature is one text line (fontSize) tall, not a signature box: counting
 * it as signatureHeight moved the deposit image off the saved preview position.
 */
export function estimateEndorsementBlockHeight(
  content: EndorsementBlockContent,
  m: EndorsementBlockMetrics,
): number {
  let h = 0;
  const hasCompanyName = Boolean((content.companyName ?? "").trim());
  const companyLine = Math.round(m.fontSize * 1.2) + m.lineGap;
  if (content.showPayToOrder) {
    if (hasCompanyName) h += m.fontSize + m.lineGap + companyLine;
    h += m.fontSize + m.rowGap;
  }
  const sigs = content.clientSignatures;
  for (let i = 0; i < sigs.length; i += m.columns) {
    const row = sigs.slice(i, i + m.columns);
    const markHeight = row.some((s) => isImageSignature(s.signature_image_url))
      ? m.signatureHeight
      : m.fontSize;
    h += m.fontSize + m.lineGap * 0.5 + markHeight + m.rowGap;
  }
  if (content.companySignature) {
    if (hasCompanyName) h += companyLine;
    h += isImageSignature(content.companySignature.signature_image_url) ? m.signatureHeight : m.fontSize;
  }
  return h;
}

/**
 * Center of the endorsement block, in the same pixels as the zone, kept so the whole block
 * stays between the zone lines. The deposit render and the adjuster preview both place the
 * block here, so the generated image matches the saved position.
 */
export function endorsementBlockCenterY(
  yPct: number,
  zoneTopPx: number,
  zoneHeightPx: number,
  blockHeightPx: number,
): number {
  const half = blockHeightPx / 2;
  const wanted = zoneTopPx + yPct * zoneHeightPx;
  const lowest = zoneTopPx + zoneHeightPx - half;
  const highest = zoneTopPx + half;
  // A block taller than the zone keeps its top on the top line, as the render always did.
  return Math.max(highest, Math.min(lowest, wanted));
}
