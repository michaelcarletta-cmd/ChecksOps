import { useEffect, useRef, useState, type RefObject } from "react";
import { Contrast, TriangleAlert } from "lucide-react";
import { Button } from "@/components/ui/button";
import { inkAdvice, measureInk } from "@/lib/checkInkStrength";
import { DARKEN_GAMMA, DARKEN_LEVELS, darkenCanvas, type DarkenLevel } from "@/lib/darkenCheckImage";

const PREVIEW_WIDTH = 640;
/** Wide enough that thin pen lines keep their darkness. */
const MEASURE_WIDTH = 1200;

/** "Make darker" on the crop screen: pick how dark, and see the cropped check before and after. */
export function MakeDarkerPanel({ imgRef, rect, level, onLevel, warnIfLight, disabled }: {
  imgRef: RefObject<HTMLImageElement>;
  /** The crop, in the photo's own pixels. */
  rect: { x: number; y: number; w: number; h: number };
  level: DarkenLevel;
  onLevel: (level: DarkenLevel) => void;
  /** Says so when the ink looks too light. Not for the back of a check, which is mostly blank and printed in gray. */
  warnIfLight: boolean;
  disabled?: boolean;
}) {
  const beforeRef = useRef<HTMLCanvasElement>(null);
  const afterRef = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const source = imgRef.current;
    if (level === 0 || !source || !source.complete || source.naturalWidth === 0) return;
    // One small redraw per frame while the crop is being dragged.
    const frame = requestAnimationFrame(() => {
      for (const canvas of [beforeRef.current, afterRef.current]) {
        const ctx = canvas?.getContext("2d", { willReadFrequently: true });
        if (!canvas || !ctx) continue;
        const scale = Math.min(1, PREVIEW_WIDTH / rect.w);
        canvas.width = Math.max(1, Math.round(rect.w * scale));
        canvas.height = Math.max(1, Math.round(rect.h * scale));
        ctx.drawImage(source, rect.x, rect.y, rect.w, rect.h, 0, 0, canvas.width, canvas.height);
        if (canvas === afterRef.current) darkenCanvas(canvas, level);
      }
    });
    return () => cancelAnimationFrame(frame);
  }, [imgRef, rect, level]);

  // Measured from the photo itself, so the answer is for the same picture at every level.
  const [ink, setInk] = useState<number | null>(null);
  useEffect(() => {
    if (!warnIfLight) {
      setInk(null);
      return;
    }
    // Once the crop has stopped moving.
    const timer = setTimeout(() => {
      const source = imgRef.current;
      if (!source || !source.complete || source.naturalWidth === 0) return;
      const scale = Math.min(1, MEASURE_WIDTH / Math.max(rect.w, rect.h));
      const canvas = document.createElement("canvas");
      canvas.width = Math.max(1, Math.round(rect.w * scale));
      canvas.height = Math.max(1, Math.round(rect.h * scale));
      const ctx = canvas.getContext("2d", { willReadFrequently: true });
      if (!ctx) return;
      ctx.drawImage(source, rect.x, rect.y, rect.w, rect.h, 0, 0, canvas.width, canvas.height);
      setInk(measureInk(ctx.getImageData(0, 0, canvas.width, canvas.height).data, canvas.width, canvas.height));
    }, 200);
    return () => clearTimeout(timer);
  }, [imgRef, rect, warnIfLight]);
  const advice = inkAdvice(ink, level, DARKEN_GAMMA);

  return (
    <div data-make-darker className="space-y-2 rounded-md border px-3 py-2">
      {advice && (
        <div
          data-check-too-light
          role="status"
          className="flex flex-wrap items-center gap-2 rounded-md border border-amber-400/60 bg-amber-50 px-3 py-2 text-sm text-amber-900 dark:bg-amber-950/40 dark:text-amber-200"
        >
          <TriangleAlert className="h-4 w-4 shrink-0" />
          <span className="min-w-0 flex-1 basis-56">
            <span className="font-semibold">{level === 0 ? "This check looks too light." : "This check still looks too light."}</span>{" "}
            {advice.kind === "darken"
              ? "The bank may not be able to read it. Try making it darker."
              : "Making it darker may not be enough. Take the photo again in brighter, even light."}
          </span>
          {advice.kind === "darken" && (
            <Button size="sm" onClick={() => onLevel(advice.level)} disabled={disabled}>
              Make it darker
            </Button>
          )}
        </div>
      )}
      <div className="flex flex-wrap items-center gap-2" role="group" aria-label="Make darker">
        <span className="flex items-center text-sm font-medium">
          <Contrast className="mr-1.5 h-4 w-4" /> Make darker:
        </span>
        {DARKEN_LEVELS.map((option) => (
          <Button
            key={option.level}
            size="sm"
            variant={option.level === level ? "default" : "outline"}
            aria-pressed={option.level === level}
            onClick={() => onLevel(option.level)}
            disabled={disabled}
          >
            {option.label}
          </Button>
        ))}
      </div>
      {level === 0 ? (
        <p className="text-xs text-muted-foreground">Is the check too light to read? Pick how dark to make it.</p>
      ) : (
        <>
          <div className="grid gap-2 sm:grid-cols-2">
            <figure>
              <figcaption className="text-xs font-medium">Before</figcaption>
              <canvas ref={beforeRef} role="img" aria-label="Check before" className="max-h-64 max-w-full rounded border" />
            </figure>
            <figure>
              <figcaption className="text-xs font-medium">After</figcaption>
              <canvas ref={afterRef} role="img" aria-label="Check after" className="max-h-64 max-w-full rounded border" />
            </figure>
          </div>
          <p className="text-xs text-muted-foreground">
            The whole picture gets darker, and the original is kept in the check&apos;s Files. If you still can&apos;t
            read the numbers along the bottom, the bank may not be able to either.
          </p>
        </>
      )}
    </div>
  );
}
