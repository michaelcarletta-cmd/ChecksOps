import { useCallback, useEffect, useRef, useState } from "react";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import {
  Check as CheckIcon,
  ChevronLeft,
  ChevronRight,
  Loader2,
  Minus,
  Plus,
  RotateCcw,
  RotateCw,
  Scan,
} from "lucide-react";
import { MakeDarkerPanel } from "@/components/checks/MakeDarkerPanel";
import { convertHeicToJpegIfNeeded } from "@/lib/convertHeic";
import { darkenImageFile, type DarkenLevel } from "@/lib/darkenCheckImage";
import { DEFAULT_ENDORSEMENT_OVERRIDE } from "@/lib/endorsementLayout";
import { ENDORSEMENT_WIDTH_PCT, ZONE_BOTTOM_PCT, ZONE_TOP_PCT } from "@/lib/endorsementDepositRender";
import {
  DEFAULT_TALL_ENDORSEMENT_BOX,
  ENDORSEMENT_GUIDE_SCALE_STEP,
  endorsementGuideBoxAfterDrag,
  endorsementGuideBoxScaled,
  endorsementPhotoGuideBox,
  type EndorsementGuideDragMode,
  type EndorsementPhotoGuideBox,
} from "@/lib/endorsementPhotoGuide";

/**
 * CheckImageCropper — dialog that lets the user crop a photo down to the
 * check itself before upload. Runs a lightweight auto-detect pass first
 * (bounding box of pixels that differ from the sampled corner background)
 * and then lets the user drag/resize the rectangle to fine-tune. PDFs and
 * anything that can't be decoded as an image are passed through untouched.
 */

type Rect = { x: number; y: number; w: number; h: number }; // in NATURAL image px

interface Props {
  file: File | null;
  open: boolean;
  onCancel: () => void;
  /**
   * placement is passed only when the box could be moved (movableEndorsementGuide on a back photo).
   * beforeDarkening is passed only when the person used Make darker: the same crop, not darkened.
   */
  onConfirm: (croppedFile: File, placement?: { endorsementBox: EndorsementPhotoGuideBox }, beforeDarkening?: File) => void;
  title?: string;
  /** "back" shows where the endorsement lines must sit and offers a 180° turn. */
  side?: "front" | "back";
  /**
   * The back photo must be tall (the check standing up), and the person drags the endorsement box
   * anywhere and resizes it. Set it only where onConfirm saves the placement on the check: a box
   * that moves but is not saved would show the stamp in the wrong place.
   */
  movableEndorsementGuide?: boolean;
  /** Offers Make darker for a faint check. Set it only where onConfirm also saves beforeDarkening. */
  allowDarken?: boolean;
}

const MIN_SIZE = 40; // min crop size in px (natural)

export function CheckImageCropper({ file, open, onCancel, onConfirm, title = "Crop the check", side, movableEndorsementGuide = false, allowDarken = false }: Props) {
  // A caller that does not pass side (Check Command Center, a protected file) titles the back crop "Crop back of check".
  const showEndorsementGuide = side ? side === "back" : /\bback\b/i.test(title);
  const guideMovable = showEndorsementGuide && movableEndorsementGuide;
  // The endorsement box the person placed, as fractions of the cropped photo (movable screens only).
  const [movedGuideBox, setMovedGuideBox] = useState<EndorsementPhotoGuideBox>(DEFAULT_TALL_ENDORSEMENT_BOX);
  // Movable screens work in two steps, so on a phone nothing competes with the box (owner 2026-12-16: "on a phone
  // editing that endorse box is difficult to adjust"): "crop" (crop and rotate; the box is shown faintly) and
  // "place" (only the cropped check and the box, which is dragged, or resized with buttons).
  const [guideStep, setGuideStep] = useState<"crop" | "place">("crop");
  const placingBox = guideMovable && guideStep === "place";
  // Screens that cannot save a box keep the fixed guide where the stamp lands without one.
  const fixedGuideBox = endorsementPhotoGuideBox({
    xPct: DEFAULT_ENDORSEMENT_OVERRIDE.xPct,
    widthPct: ENDORSEMENT_WIDTH_PCT,
    topPct: ZONE_TOP_PCT,
    bottomPct: ZONE_BOTTOM_PCT,
  });
  const guideBox = guideMovable ? movedGuideBox : fixedGuideBox;
  const [imgUrl, setImgUrl] = useState<string | null>(null);
  const [natural, setNatural] = useState<{ w: number; h: number } | null>(null);
  const [rect, setRect] = useState<Rect | null>(null);
  const [busy, setBusy] = useState(false);
  const [passthrough, setPassthrough] = useState(false); // true for PDFs etc.
  const [srcFile, setSrcFile] = useState<File | null>(null);
  const [darkenLevel, setDarkenLevel] = useState<DarkenLevel>(0);
  const [darkenFailed, setDarkenFailed] = useState(false);
  // Whether this photo was already stood up tall automatically, and whether to say so.
  const autoTurned = useRef(false);
  const [autoTurnedNote, setAutoTurnedNote] = useState(false);

  const containerRef = useRef<HTMLDivElement>(null);
  // The cropped photo on the "place" step: its width is the cropped photo's width on screen.
  const placeRef = useRef<HTMLDivElement>(null);
  const placeCanvasRef = useRef<HTMLCanvasElement>(null);
  const imgRef = useRef<HTMLImageElement>(null);
  // Re-render when the displayed image size changes (dialog or window resize),
  // so the crop box stays on the image instead of drifting off its handles.
  const [, setDisplayWidth] = useState(0);
  useEffect(() => {
    const img = imgRef.current;
    if (!img || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => setDisplayWidth(img.clientWidth));
    observer.observe(img);
    return () => observer.disconnect();
  }, [imgUrl]);

  // Load file → object URL, convert HEIC, or pass through non-images
  useEffect(() => {
    if (!open || !file) return;
    let cancelled = false;
    setBusy(true);
    setPassthrough(false);
    setImgUrl(null);
    setRect(null);
    setNatural(null);
    setMovedGuideBox(DEFAULT_TALL_ENDORSEMENT_BOX);
    setGuideStep("crop");
    autoTurned.current = false;
    setAutoTurnedNote(false);
    setDarkenLevel(0);
    setDarkenFailed(false);

    (async () => {
      try {
        // PDFs and anything not an image — pass through unchanged.
        if (!file.type.startsWith("image/") && !/\.(heic|heif|jpe?g|png|webp)$/i.test(file.name)) {
          if (cancelled) return;
          setPassthrough(true);
          setSrcFile(file);
          setBusy(false);
          return;
        }
        const safe = await convertHeicToJpegIfNeeded(file);
        if (cancelled) return;
        setSrcFile(safe);
        const url = URL.createObjectURL(safe);
        setImgUrl(url);
      } catch (e) {
        if (!cancelled) {
          setPassthrough(true);
          setSrcFile(file);
        }
      } finally {
        if (!cancelled) setBusy(false);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [file, open]);

  // Revoke object URL
  useEffect(() => {
    return () => {
      if (imgUrl) URL.revokeObjectURL(imgUrl);
    };
  }, [imgUrl]);

  // Auto-detect check bounding box once the image is decoded
  const runAutoDetect = useCallback(async () => {
    if (!imgUrl || !natural) return;
    setBusy(true);
    try {
      const detected = await detectCheckBBox(imgUrl, natural.w, natural.h);
      setRect(detected);
    } finally {
      setBusy(false);
    }
  }, [imgUrl, natural]);

  // Turn the photo: upside down so the "endorse here" lines sit at the box's end, or sideways to stand it up tall.
  const rotatePhoto = useCallback(async (quarterTurns: 1 | 2 | 3) => {
    if (!imgUrl || !srcFile) return;
    setBusy(true);
    try {
      const rotated = await rotateImageFile(srcFile, imgUrl, quarterTurns);
      setRect(null);
      setNatural(null);
      setSrcFile(rotated);
      setImgUrl(URL.createObjectURL(rotated));
    } catch (e) {
      console.error("[CheckImageCropper] rotate failed", e);
    } finally {
      setBusy(false);
    }
  }, [imgUrl, srcFile]);

  // A turn the person asked for: after it, the screen no longer turns this photo by itself.
  const manualRotate = (quarterTurns: 1 | 2 | 3) => {
    autoTurned.current = true;
    setAutoTurnedNote(false);
    void rotatePhoto(quarterTurns);
  };

  const handleImgLoad = () => {
    const img = imgRef.current;
    if (!img) return;
    const nat = { w: img.naturalWidth, h: img.naturalHeight };
    setNatural(nat);
    // A check photographed long ways is stood up tall for the person, once per photo (owner 2026-12-15:
    // "If someone takes a photo of the check long ways instead of tall it doesn't correct the box").
    const acceptOrTurn = (r: Rect) => {
      if (guideMovable && r.w > r.h && !autoTurned.current) {
        autoTurned.current = true;
        setAutoTurnedNote(true);
        void rotatePhoto(1);
        return;
      }
      setRect(r);
    };
    // Auto-detect right away
    detectCheckBBox(img.src, nat.w, nat.h)
      .then(acceptOrTurn)
      .catch(() => {
        acceptOrTurn({ x: nat.w * 0.05, y: nat.h * 0.15, w: nat.w * 0.9, h: nat.h * 0.7 });
      });
  };

  // Convert natural rect → display px within the rendered image
  const displayRect = (() => {
    if (!rect || !imgRef.current || !natural) return null;
    const img = imgRef.current;
    const scale = img.clientWidth / natural.w;
    return {
      x: rect.x * scale,
      y: rect.y * scale,
      w: rect.w * scale,
      h: rect.h * scale,
    };
  })();

  // Drag / resize
  const dragState = useRef<null | {
    mode: "move" | "n" | "s" | "e" | "w" | "ne" | "nw" | "se" | "sw";
    guideMode: EndorsementGuideDragMode | null;
    startX: number; startY: number;
    orig: Rect;
    scale: number;
    guideBox: EndorsementPhotoGuideBox;
  }>(null);

  const onPointerDown = (mode: NonNullable<typeof dragState.current>["mode"], guideMode: EndorsementGuideDragMode | null = null) =>
    (e: React.PointerEvent) => {
      if (!rect || !imgRef.current || !natural) return;
      e.preventDefault();
      e.stopPropagation();
      (e.target as Element).setPointerCapture(e.pointerId);
      // On the "place" step the cropped photo is drawn on its own, at its own size.
      const placeWidth = placingBox ? placeRef.current?.clientWidth ?? 0 : 0;
      dragState.current = {
        mode,
        guideMode,
        startX: e.clientX,
        startY: e.clientY,
        orig: { ...rect },
        scale: placeWidth > 0 ? placeWidth / rect.w : imgRef.current.clientWidth / natural.w,
        guideBox: movedGuideBox,
      };
    };

  const onPointerMove = (e: React.PointerEvent) => {
    const st = dragState.current;
    if (!st || !natural) return;
    const dx = (e.clientX - st.startX) / st.scale;
    const dy = (e.clientY - st.startY) / st.scale;
    if (st.guideMode) {
      // The box moves or resizes inside the crop; the crop itself does not move.
      setMovedGuideBox(endorsementGuideBoxAfterDrag(st.guideBox, st.guideMode, dx / st.orig.w, dy / st.orig.h));
      return;
    }
    let { x, y, w, h } = st.orig;

    const clamp = () => {
      if (w < MIN_SIZE) w = MIN_SIZE;
      if (h < MIN_SIZE) h = MIN_SIZE;
      if (x < 0) { w += x; x = 0; }
      if (y < 0) { h += y; y = 0; }
      if (x + w > natural.w) w = natural.w - x;
      if (y + h > natural.h) h = natural.h - y;
    };

    switch (st.mode) {
      case "move":
        x = Math.max(0, Math.min(natural.w - w, x + dx));
        y = Math.max(0, Math.min(natural.h - h, y + dy));
        break;
      case "e": w += dx; break;
      case "w": x += dx; w -= dx; break;
      case "s": h += dy; break;
      case "n": y += dy; h -= dy; break;
      case "se": w += dx; h += dy; break;
      case "sw": x += dx; w -= dx; h += dy; break;
      case "ne": y += dy; h -= dy; w += dx; break;
      case "nw": x += dx; w -= dx; y += dy; h -= dy; break;
    }
    clamp();
    setRect({ x, y, w, h });
  };

  const onPointerUp = () => { dragState.current = null; };

  // The back of a check is photographed tall, the check standing up (owner 2026-12-15), so the endorsement fits its box.
  const backCropIsWide = guideMovable && !!rect && rect.w > rect.h;

  const handleConfirm = async () => {
    if (passthrough && srcFile) { onConfirm(srcFile); return; }
    if (!rect || !imgUrl || !natural || !srcFile) return;
    setBusy(true);
    setDarkenFailed(false);
    try {
      const cropped = await cropImageFile(srcFile, imgUrl, rect);
      if (allowDarken && darkenLevel !== 0) {
        let darker: File;
        try {
          darker = await darkenImageFile(cropped, darkenLevel);
        } catch (e) {
          // Never send the light photo when a darker one was asked for: stay here and say so.
          console.error("[CheckImageCropper] darken failed", e);
          setDarkenFailed(true);
          return;
        }
        onConfirm(darker, guideMovable ? { endorsementBox: movedGuideBox } : undefined, cropped);
        return;
      }
      if (guideMovable) onConfirm(cropped, { endorsementBox: movedGuideBox });
      else onConfirm(cropped);
    } catch (e) {
      console.error("[CheckImageCropper] crop failed, using original file", e);
      onConfirm(srcFile);
    } finally {
      setBusy(false);
    }
  };

  // Step 2 draws only the cropped area of the loaded photo (the step-1 image, hidden but still loaded) onto a canvas
  // at the size it is shown, and again whenever that size changes.
  useEffect(() => {
    if (!placingBox || !rect) return;
    const holder = placeRef.current;
    const canvas = placeCanvasRef.current;
    const source = imgRef.current;
    if (!holder || !canvas || !source) return;
    const draw = () => {
      const ratio = typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1;
      const width = Math.max(1, Math.round(holder.clientWidth * ratio));
      const height = Math.max(1, Math.round(holder.clientHeight * ratio));
      if (canvas.width !== width) canvas.width = width;
      if (canvas.height !== height) canvas.height = height;
      const ctx = canvas.getContext("2d");
      if (!ctx || !source.complete || source.naturalWidth === 0) return;
      ctx.clearRect(0, 0, width, height);
      ctx.drawImage(source, rect.x, rect.y, rect.w, rect.h, 0, 0, width, height);
    };
    draw();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(draw);
    observer.observe(holder);
    return () => observer.disconnect();
  }, [placingBox, rect]);

  // Screens that save the box work in two steps; a fixed guide, a front photo or a PDF keeps the one step.
  const twoStep = guideMovable && !passthrough;
  // The Bigger, Smaller and Reset buttons on the "place" step: the same limits as a drag (no arrows: the box is dragged, owner 2026-12-16).
  const scaleBox = (factor: number) => setMovedGuideBox((box) => endorsementGuideBoxScaled(box, factor));

  return (
    <Dialog open={open} onOpenChange={(o) => { if (!o) onCancel(); }}>
      <DialogContent className={`max-w-3xl max-h-[95vh] overflow-y-auto ${twoStep ? PHONE_FULL_SCREEN : ""}`}>
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
        </DialogHeader>

        {!passthrough && showEndorsementGuide && !placingBox && (
          // Always in view, above the photo, on every back-photo crop: the person turns the check until its
          // "Endorse here" lines sit in the box.
          <div data-back-photo-rotate className="flex flex-wrap items-center gap-2">
            <span className="text-sm font-medium">Rotate the check:</span>
            <Button size="sm" variant="outline" onClick={() => manualRotate(3)} disabled={busy || !imgUrl}>
              <RotateCcw className="h-4 w-4 mr-1.5" /> Left
            </Button>
            <Button size="sm" variant="outline" onClick={() => manualRotate(1)} disabled={busy || !imgUrl}>
              <RotateCw className="h-4 w-4 mr-1.5" /> Right
            </Button>
            <Button size="sm" variant="outline" onClick={() => manualRotate(2)} disabled={busy || !imgUrl}>
              <RotateCw className="h-4 w-4 mr-1.5" /> Upside down
            </Button>
          </div>
        )}
        {placingBox && (
          <p data-endorsement-guide-move-hint className="rounded-md border border-amber-400/60 bg-amber-50 px-3 py-1.5 text-xs text-amber-900 dark:bg-amber-950/40 dark:text-amber-200">
            <span className="font-semibold">Step 2 of 2:</span> drag the yellow box onto the &quot;Endorse here&quot;
            lines; the signatures are stamped inside it. Drag a round corner to resize it, or use the buttons below.
          </p>
        )}
        {passthrough ? (
          <div className="p-4 text-sm text-muted-foreground">
            This file type can't be cropped — it will be uploaded as-is.
          </div>
        ) : (
          <div
            ref={containerRef}
            // Hidden, not removed, on the "place" step: the photo is not loaded and auto-detected again on Back.
            className={`relative w-full overflow-auto bg-muted/30 rounded-md touch-none select-none ${guideMovable ? "max-h-[50dvh]" : "max-h-[75dvh]"} ${placingBox ? "hidden" : ""}`}
            onPointerMove={onPointerMove}
            onPointerUp={onPointerUp}
            onPointerCancel={onPointerUp}
          >
            {imgUrl && (
              // Padding keeps the handles on screen when the crop reaches the image edge.
              <div className="relative mx-auto w-fit p-6">
                <div className="relative">
                <img
                  ref={imgRef}
                  src={imgUrl}
                  alt="check to crop"
                  className={`block max-w-full select-none ${guideMovable ? "max-h-[calc(50vh-3rem)]" : "max-h-[calc(75vh-3rem)]"}`}
                  draggable={false}
                  onLoad={handleImgLoad}
                />
                {displayRect && (
                  <>
                    {/* darken outside area with 4 overlays */}
                    <div className="absolute inset-0 pointer-events-none">
                      <div className="absolute bg-black/55" style={{ left: 0, top: 0, width: "100%", height: displayRect.y }} />
                      <div className="absolute bg-black/55" style={{ left: 0, top: displayRect.y + displayRect.h, width: "100%", bottom: 0 }} />
                      <div className="absolute bg-black/55" style={{ left: 0, top: displayRect.y, width: displayRect.x, height: displayRect.h }} />
                      <div className="absolute bg-black/55" style={{ left: displayRect.x + displayRect.w, top: displayRect.y, right: 0, height: displayRect.h }} />
                    </div>
                    {/* crop rect: drag inside to move, drag any edge or corner to resize */}
                    <div
                      className="absolute border-2 border-white shadow-[0_0_0_1px_rgba(0,0,0,0.6)] cursor-move"
                      style={{ left: displayRect.x, top: displayRect.y, width: displayRect.w, height: displayRect.h }}
                      onPointerDown={onPointerDown("move")}
                    >
                      {/* thirds guide */}
                      <div className="pointer-events-none absolute inset-0">
                        <div className="absolute inset-y-0 left-1/3 border-l border-white/40" />
                        <div className="absolute inset-y-0 left-2/3 border-l border-white/40" />
                        <div className="absolute inset-x-0 top-1/3 border-t border-white/40" />
                        <div className="absolute inset-x-0 top-2/3 border-t border-white/40" />
                      </div>
                      {showEndorsementGuide && (
                        // On the crop step the box is only shown (faintly where it can be moved): it is placed on step 2.
                        <div
                          data-endorsement-guide
                          className={`pointer-events-none absolute flex items-start justify-center rounded-sm border-2 border-dashed border-amber-400 bg-amber-300/20 ${
                            guideMovable ? "opacity-50" : ""
                          }`}
                          style={{
                            left: `${guideBox.left * 100}%`,
                            top: `${guideBox.top * 100}%`,
                            width: `${guideBox.width * 100}%`,
                            height: `${guideBox.height * 100}%`,
                          }}
                        >
                          <span className="pointer-events-none mt-1 rounded bg-amber-400 px-1.5 py-0.5 text-[10px] font-semibold leading-tight text-black">
                            Endorse here
                          </span>
                        </div>
                      )}
                      {EDGE_HANDLES.map((h) => (
                        <div
                          key={h}
                          data-crop-handle={h}
                          onPointerDown={onPointerDown(h)}
                          className={`absolute z-10 flex items-center justify-center ${handleCursor(h)}`}
                          style={edgeHitStyle(h)}
                        >
                          <span
                            className="pointer-events-none rounded-full bg-white shadow ring-1 ring-black/40"
                            style={h === "n" || h === "s" ? { width: 28, height: 6 } : { width: 6, height: 28 }}
                          />
                        </div>
                      ))}
                      {CORNER_HANDLES.map((h) => (
                        <div
                          key={h}
                          data-crop-handle={h}
                          onPointerDown={onPointerDown(h)}
                          className={`absolute z-20 flex items-center justify-center ${handleCursor(h)}`}
                          style={cornerHitStyle(h)}
                        >
                          <span className="pointer-events-none h-4 w-4 rounded-full border-2 border-primary bg-white shadow" />
                        </div>
                      ))}
                    </div>
                  </>
                )}
                </div>
              </div>
            )}
            {busy && (
              <div className="absolute inset-0 flex items-center justify-center bg-background/50">
                <Loader2 className="h-6 w-6 animate-spin" />
              </div>
            )}
          </div>
        )}

        {placingBox && rect && natural && (
          // Step 2: only the cropped check, as big as the screen allows, with the box and its corner knobs. No crop
          // handles here, so nothing sits on top of the box's corners.
          <div
            data-endorsement-place-step
            className={`relative w-full touch-none select-none rounded-md bg-muted/30 p-6 ${PLACE_CHROME}`}
            onPointerMove={onPointerMove}
            onPointerUp={onPointerUp}
            onPointerCancel={onPointerUp}
          >
            <div
              ref={placeRef}
              className="relative mx-auto"
              style={{
                width: `min(100%, calc(${PLACE_PHOTO_MAX_HEIGHT} * ${(rect.w / rect.h).toFixed(4)}))`,
                aspectRatio: `${rect.w} / ${rect.h}`,
              }}
            >
              {/* The cropped area is drawn onto a canvas from the loaded photo; the photo's URL is not written here. */}
              <canvas
                ref={placeCanvasRef}
                role="img"
                aria-label="cropped check"
                className="absolute inset-0 block h-full w-full select-none"
              />
              <div
                data-endorsement-guide
                data-endorsement-guide-movable="true"
                onPointerDown={onPointerDown("move", "move")}
                className="absolute z-10 flex cursor-move items-start justify-center rounded-sm border-2 border-dashed border-amber-500 bg-amber-300/25"
                style={{
                  left: `${movedGuideBox.left * 100}%`,
                  top: `${movedGuideBox.top * 100}%`,
                  width: `${movedGuideBox.width * 100}%`,
                  height: `${movedGuideBox.height * 100}%`,
                }}
              >
                <span className="pointer-events-none mt-1 rounded bg-amber-400 px-1.5 py-0.5 text-[10px] font-semibold leading-tight text-black">
                  Endorse here
                </span>
              </div>
              {/* Finger-sized corner knobs, above the box so a drag on a corner resizes instead of moving. */}
              {GUIDE_CORNERS.map((corner) => (
                <div
                  key={corner}
                  data-endorsement-guide-handle={corner}
                  onPointerDown={onPointerDown("move", corner)}
                  className={`absolute z-20 flex -translate-x-1/2 -translate-y-1/2 items-center justify-center ${handleCursor(corner)}`}
                  style={{
                    width: GUIDE_HANDLE_HIT,
                    height: GUIDE_HANDLE_HIT,
                    left: `${(movedGuideBox.left + (corner.includes("w") ? 0 : movedGuideBox.width)) * 100}%`,
                    top: `${(movedGuideBox.top + (corner.includes("n") ? 0 : movedGuideBox.height)) * 100}%`,
                  }}
                >
                  <span className="pointer-events-none h-6 w-6 rounded-full border-[3px] border-amber-600 bg-white shadow-md" />
                </div>
              ))}
            </div>
            {busy && (
              <div className="absolute inset-0 flex items-center justify-center bg-background/50">
                <Loader2 className="h-6 w-6 animate-spin" />
              </div>
            )}
          </div>
        )}
        {placingBox && (
          // A backup for a drag: make the box bigger or smaller, or start again.
          <div data-endorsement-guide-buttons className="flex flex-wrap items-center justify-center gap-1.5">
            <Button variant="outline" className={GUIDE_BUTTON} onClick={() => scaleBox(1 / ENDORSEMENT_GUIDE_SCALE_STEP)} disabled={busy} aria-label="Make the box smaller" title="Smaller">
              <Minus className="h-5 w-5" /><span className="sr-only sm:not-sr-only sm:ml-1">Smaller</span>
            </Button>
            <Button variant="outline" className={GUIDE_BUTTON} onClick={() => scaleBox(ENDORSEMENT_GUIDE_SCALE_STEP)} disabled={busy} aria-label="Make the box bigger" title="Bigger">
              <Plus className="h-5 w-5" /><span className="sr-only sm:not-sr-only sm:ml-1">Bigger</span>
            </Button>
            <Button variant="outline" className={GUIDE_BUTTON} onClick={() => setMovedGuideBox(DEFAULT_TALL_ENDORSEMENT_BOX)} disabled={busy} aria-label="Put the box back where it started" title="Reset the box">
              <RotateCcw className="h-5 w-5" /><span className="sr-only sm:not-sr-only sm:ml-1">Reset</span>
            </Button>
          </div>
        )}

        {allowDarken && !passthrough && !placingBox && rect && (
          <MakeDarkerPanel imgRef={imgRef} rect={rect} level={darkenLevel} onLevel={setDarkenLevel} warnIfLight={side !== "back"} disabled={busy} />
        )}
        {darkenFailed && (
          <div role="alert" className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
            We couldn&apos;t make the picture darker. Try again, or go back and set Make darker to Off.
          </div>
        )}
        {!passthrough && !placingBox && rect && Math.max(rect.w, rect.h) < 1300 && (
          <div className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
            Low resolution ({Math.round(rect.w)}×{Math.round(rect.h)} px). Deposits need roughly
            1300 px across the long edge — widen the crop or retake the photo closer and sharper,
            otherwise the bank may reject the image.
          </div>
        )}
        {!passthrough && guideMovable && !placingBox && (
          <div data-back-photo-sample className="flex items-center gap-3 rounded-md border px-3 py-2 text-xs">
            <BackPhotoSample />
            <span>
              <span className="font-semibold">The check should stand up tall</span>, like the sample, with the
              &quot;Endorse here&quot; lines at the top. A photo taken long ways is turned for you.
            </span>
          </div>
        )}
        {!passthrough && guideMovable && !placingBox && autoTurnedNote && !backCropIsWide && (
          <div data-back-photo-auto-turned className="rounded-md border border-sky-400/60 bg-sky-50 px-3 py-2 text-sm font-medium text-sky-900 dark:bg-sky-950/40 dark:text-sky-200">
            We turned your photo so the check stands up tall. Are the &quot;Endorse here&quot; lines at the top? If they
            are at the bottom, press <span className="font-bold">Upside down</span> above the photo.
          </div>
        )}
        {!passthrough && !placingBox && backCropIsWide && (
          <div data-back-photo-wide className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
            This photo is wider than it is tall. The back of the check must stand up tall. Press{" "}
            <span className="font-semibold">Rotate: Left</span> or <span className="font-semibold">Right</span> above the photo.
          </div>
        )}
        {!passthrough && showEndorsementGuide && !placingBox && (
          <div className="rounded-md border border-amber-400/60 bg-amber-50 px-3 py-2 text-xs text-amber-900 dark:bg-amber-950/40 dark:text-amber-200">
            {guideMovable ? (
              <span data-endorsement-guide-crop-hint>
                <span className="font-semibold">Step 1 of 2:</span> crop the check. The faint yellow box shows where the
                signatures go; you place it on the check in the next step.{" "}
              </span>
            ) : (
              <>
                Line the check up so its printed &quot;Endorse here&quot; lines sit inside the dashed yellow box.
                The signatures are stamped in that box.{" "}
              </>
            )}
            If the lines are on the other end, press{" "}
            <span className="font-semibold">Upside down</span>, then adjust the crop.
          </div>
        )}
        {!passthrough && !placingBox && rect && (
          <p className="text-xs text-muted-foreground">
            Drag inside the box to move it. Drag a corner or any edge to resize it.
            Keep a thin margin of background visible on all four sides — a crop that touches the
            check border can cut off the right edge at the bank.
          </p>
        )}

        <DialogFooter className={`gap-2 sm:flex-wrap sm:gap-2 sm:space-x-0 ${placingBox ? "flex-row justify-end" : ""}`}>
          {!passthrough && !placingBox && (
            <>
              <Button variant="outline" onClick={runAutoDetect} disabled={busy || !imgUrl}>
                <Scan className="h-4 w-4 mr-1.5" /> Auto-detect
              </Button>
              <Button
                variant="outline"
                onClick={() => natural && setRect({ x: 0, y: 0, w: natural.w, h: natural.h })}
                disabled={busy || !natural}
              >
                <RotateCcw className="h-4 w-4 mr-1.5" /> Reset
              </Button>
            </>
          )}
          {placingBox && (
            // Back to the crop; the box stays where the person put it.
            <Button data-endorsement-guide-back variant="outline" onClick={() => setGuideStep("crop")} disabled={busy}>
              <ChevronLeft className="h-4 w-4 mr-1" /> Back
            </Button>
          )}
          <Button variant="ghost" onClick={onCancel} disabled={busy}>Cancel</Button>
          {twoStep && !placingBox ? (
            <Button data-endorsement-guide-next onClick={() => setGuideStep("place")} disabled={busy || !rect || backCropIsWide}>
              Next: place the endorse box <ChevronRight className="h-4 w-4 ml-1" />
            </Button>
          ) : (
            <Button onClick={handleConfirm} disabled={busy || (!passthrough && !rect) || (!passthrough && backCropIsWide)}>
              <CheckIcon className="h-4 w-4 mr-1.5" /> Use this crop
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** Sample for the back photo: the check standing up tall with the endorsement box across the top (yes), not long ways (no). */
function BackPhotoSample() {
  return (
    <svg viewBox="0 0 150 64" className="h-16 w-36 shrink-0" role="img" aria-label="Sample: photograph the back of the check standing up tall, not long ways">
      <rect x="14" y="3" width="30" height="58" rx="2" fill="#f8fafc" stroke="#475569" strokeWidth="1.5" />
      <rect x="17" y="7" width="24" height="13" fill="#fcd34d" fillOpacity="0.45" stroke="#f59e0b" strokeWidth="1.2" strokeDasharray="3 2" />
      <path d="M20 11h18M20 14h18M20 17h18" stroke="#475569" strokeWidth="1" />
      <path d="M50 30l4 4 8-9" fill="none" stroke="#16a34a" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" />
      <rect x="84" y="18" width="58" height="30" rx="2" fill="#f8fafc" stroke="#94a3b8" strokeWidth="1.5" />
      <path d="M105 25l16 16M121 25l-16 16" stroke="#dc2626" strokeWidth="2.5" strokeLinecap="round" />
    </svg>
  );
}

const GUIDE_CORNERS = ["nw", "ne", "sw", "se"] as const;
/** Finger-sized hit area for each corner of the endorsement box on the "place" step (at least 44 px). */
const GUIDE_HANDLE_HIT = 48;
/** The Bigger, Smaller and Reset buttons: at least 44 px tall and wide. */
const GUIDE_BUTTON = "h-11 min-w-11 px-2.5";
/**
 * How tall the cropped check may be on the "place" step: most of a phone screen (the dialog title, the hint, the
 * buttons and the padding take the rest), and never more than 78% of the window.
 */
const PLACE_PHOTO_MAX_HEIGHT = "min(78dvh, 100dvh - var(--place-chrome, 17rem))";
/** Room for the title, hint, buttons and padding: less on a full-screen phone dialog than on a desktop one. */
const PLACE_CHROME = "[--place-chrome:17rem] sm:[--place-chrome:22rem]";
/** On a phone the two-step dialog takes the whole screen, so the check can be as big as possible. */
const PHONE_FULL_SCREEN = "max-sm:w-full max-sm:max-w-none max-sm:max-h-[100dvh] max-sm:rounded-none max-sm:gap-2 max-sm:p-3";

/* ------------------------------------------------------------------ */
/*  Handle styling                                                     */
/* ------------------------------------------------------------------ */

const CORNER_HANDLES = ["nw", "ne", "sw", "se"] as const;
const EDGE_HANDLES = ["n", "s", "e", "w"] as const;
/** Touch-sized hit area for each corner, centered on the corner. */
const CORNER_HIT = 40;
/** Thickness of the grab strip along each edge, centered on the border. */
const EDGE_HIT = 24;

function cornerHitStyle(h: (typeof CORNER_HANDLES)[number]): React.CSSProperties {
  const off = -CORNER_HIT / 2;
  return {
    width: CORNER_HIT,
    height: CORNER_HIT,
    ...(h.includes("n") ? { top: off } : { bottom: off }),
    ...(h.includes("w") ? { left: off } : { right: off }),
  };
}

/** The whole edge between the corner hit areas is draggable, not just its midpoint. */
function edgeHitStyle(h: (typeof EDGE_HANDLES)[number]): React.CSSProperties {
  const off = -EDGE_HIT / 2;
  const inset = CORNER_HIT / 2;
  if (h === "n" || h === "s") {
    return { left: inset, right: inset, height: EDGE_HIT, ...(h === "n" ? { top: off } : { bottom: off }) };
  }
  return { top: inset, bottom: inset, width: EDGE_HIT, ...(h === "w" ? { left: off } : { right: off }) };
}
function handleCursor(h: string): string {
  return {
    n: "cursor-ns-resize", s: "cursor-ns-resize",
    e: "cursor-ew-resize", w: "cursor-ew-resize",
    ne: "cursor-nesw-resize", sw: "cursor-nesw-resize",
    nw: "cursor-nwse-resize", se: "cursor-nwse-resize",
  }[h] ?? "";
}

/* ------------------------------------------------------------------ */
/*  Auto-detect: sample corner background, find bbox of non-bg pixels  */
/* ------------------------------------------------------------------ */

async function detectCheckBBox(src: string, natW: number, natH: number): Promise<Rect> {
  const img = await loadImage(src);
  const targetW = 500;
  const scale = Math.min(1, targetW / natW);
  const w = Math.max(50, Math.round(natW * scale));
  const h = Math.max(50, Math.round(natH * scale));
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d");
  if (!ctx) return fallbackRect(natW, natH);
  ctx.drawImage(img, 0, 0, w, h);
  let data: Uint8ClampedArray;
  try {
    data = ctx.getImageData(0, 0, w, h).data;
  } catch {
    return fallbackRect(natW, natH);
  }

  // Grayscale luminance array
  const lum = new Uint8ClampedArray(w * h);
  for (let i = 0, j = 0; i < data.length; i += 4, j++) {
    lum[j] = (data[i] * 0.299 + data[i + 1] * 0.587 + data[i + 2] * 0.114) | 0;
  }

  // --- Strategy A: check is brighter paper on darker background.
  // Sample corners for background luminance, then find pixels significantly brighter.
  const patch = Math.max(6, Math.round(Math.min(w, h) * 0.06));
  const bgLum = sampleCornerLuminance(lum, w, h, patch);
  const brightThresh = Math.min(230, bgLum + 40);

  const rowB = new Uint32Array(h);
  const colB = new Uint32Array(w);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (lum[y * w + x] > brightThresh) {
        rowB[y]++;
        colB[x]++;
      }
    }
  }

  // --- Strategy B: edge density (Sobel-lite). Check has printed text/borders.
  const rowE = new Uint32Array(h);
  const colE = new Uint32Array(w);
  const edgeThresh = 30;
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const gx = Math.abs(lum[y * w + x + 1] - lum[y * w + x - 1]);
      const gy = Math.abs(lum[(y + 1) * w + x] - lum[(y - 1) * w + x]);
      if (gx + gy > edgeThresh) {
        rowE[y]++;
        colE[x]++;
      }
    }
  }

  const tryBBox = (rows: Uint32Array, cols: Uint32Array, minFrac: number): Rect | null => {
    const rowMin = Math.max(3, Math.round(w * minFrac));
    const colMin = Math.max(3, Math.round(h * minFrac));
    const top = firstAbove(rows, rowMin);
    const bottom = lastAbove(rows, rowMin);
    const left = firstAbove(cols, colMin);
    const right = lastAbove(cols, colMin);
    if (top < 0 || bottom < 0 || left < 0 || right < 0) return null;
    if (right - left < w * 0.25 || bottom - top < h * 0.15) return null;
    return { x: left, y: top, w: right - left, h: bottom - top };
  };

  // Prefer brightness-based result if it covers a reasonable area; else edge-based.
  let box = tryBBox(rowB, colB, 0.05);
  const area = (r: Rect | null) => (r ? r.w * r.h : 0);
  if (!box || area(box) < w * h * 0.1) {
    const edgeBox = tryBBox(rowE, colE, 0.04);
    if (edgeBox && area(edgeBox) > area(box)) box = edgeBox;
  }
  if (!box) return fallbackRect(natW, natH);

  // Generous safety margin. A tight bbox regularly clips the right edge of a
  // check (light background bleeds into the paper), and CheckAlt/Mitek rejects
  // or mis-reads checks whose border is cut off. Padding ~3% per side keeps a
  // sliver of background around the check instead.
  const pad = Math.max(8, Math.round(Math.min(w, h) * 0.03));
  const x0 = Math.max(0, box.x - pad) / scale;
  const y0 = Math.max(0, box.y - pad) / scale;
  const x1 = Math.min(w - 1, box.x + box.w + pad) / scale;
  const y1 = Math.min(h - 1, box.y + box.h + pad) / scale;
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };

}

function sampleCornerLuminance(lum: Uint8ClampedArray, w: number, h: number, patch: number): number {
  const corners = [[0, 0], [w - patch, 0], [0, h - patch], [w - patch, h - patch]];
  const values: number[] = [];
  for (const [cx, cy] of corners) {
    let sum = 0, n = 0;
    for (let y = cy; y < cy + patch; y++) {
      for (let x = cx; x < cx + patch; x++) {
        sum += lum[y * w + x]; n++;
      }
    }
    values.push(sum / n);
  }
  // Use median of the 4 corners so one bright corner doesn't skew it
  values.sort((a, b) => a - b);
  return (values[1] + values[2]) / 2;
}

function fallbackRect(natW: number, natH: number): Rect {
  return { x: natW * 0.05, y: natH * 0.15, w: natW * 0.9, h: natH * 0.7 };
}

function firstAbove(arr: Uint32Array, min: number): number {
  for (let i = 0; i < arr.length; i++) if (arr[i] >= min) return i;
  return -1;
}
function lastAbove(arr: Uint32Array, min: number): number {
  for (let i = arr.length - 1; i >= 0; i--) if (arr[i] >= min) return i;
  return -1;
}

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = reject;
    img.src = src;
  });
}

/* ------------------------------------------------------------------ */
/*  Crop → File                                                        */
/* ------------------------------------------------------------------ */

/** Turns the photo clockwise by quarter turns: 1 is a quarter turn right, 2 upside down, 3 a quarter turn left. */
async function rotateImageFile(originalFile: File, url: string, quarterTurns: 1 | 2 | 3): Promise<File> {
  const img = await loadImage(url);
  const canvas = document.createElement("canvas");
  canvas.width = quarterTurns === 2 ? img.naturalWidth : img.naturalHeight;
  canvas.height = quarterTurns === 2 ? img.naturalHeight : img.naturalWidth;
  const ctx = canvas.getContext("2d");
  if (!ctx) return originalFile;
  if (quarterTurns === 1) {
    ctx.translate(canvas.width, 0);
    ctx.rotate(Math.PI / 2);
  } else if (quarterTurns === 3) {
    ctx.translate(0, canvas.height);
    ctx.rotate(-Math.PI / 2);
  } else {
    ctx.translate(canvas.width, canvas.height);
    ctx.rotate(Math.PI);
  }
  ctx.drawImage(img, 0, 0);
  const blob: Blob = await new Promise((res, rej) => {
    canvas.toBlob((b) => {
      if (b && b.size > 0) res(b);
      else rej(new Error("Canvas produced an empty image"));
    }, "image/jpeg", 0.95);
  });
  const baseName = originalFile.name.replace(/\.(heic|heif|png|webp|jpe?g)$/i, "");
  return new File([blob], `${baseName || "check"}_turned.jpg`, { type: "image/jpeg" });
}

async function cropImageFile(originalFile: File, url: string, rect: Rect): Promise<File> {
  const img = await loadImage(url);
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(rect.w));
  canvas.height = Math.max(1, Math.round(rect.h));
  const ctx = canvas.getContext("2d");
  if (!ctx) return originalFile;
  ctx.drawImage(
    img,
    Math.round(rect.x), Math.round(rect.y),
    Math.round(rect.w), Math.round(rect.h),
    0, 0, canvas.width, canvas.height,
  );
  const mime = "image/jpeg";
  const blob: Blob = await new Promise((res, rej) => {
    canvas.toBlob((b) => {
      if (b && b.size > 0) res(b);
      else rej(new Error("Canvas produced an empty image"));
    }, mime, 0.92);
  });
  if (!blob || blob.size === 0) return originalFile;
  const baseName = originalFile.name.replace(/\.(heic|heif|png|webp|jpe?g)$/i, "");
  return new File([blob], `${baseName || "check"}_cropped.jpg`, { type: mime });
}
