import { useEffect, useRef, useState } from "react";

const DURATION_MS = 1800;

/** "Over $1,000,000" split into the text before the number, the number and the text after. */
export function splitCountUp(value: string, countTo: number): { before: string; after: string } | null {
  const formatted = countTo.toLocaleString("en-US");
  const at = value.indexOf(formatted);
  if (at < 0) return null;
  return { before: value.slice(0, at), after: value.slice(at + formatted.length) };
}

/**
 * Counts up to a published figure when it scrolls into view. The figure itself is fixed in
 * marketingProof.ts and is the last thing shown: the animation never passes it, and the full
 * text is what screen readers, reduced-motion visitors and browsers without scripting get.
 */
export function CountUpStat({ value, countTo }: { value: string; countTo: number }) {
  const parts = splitCountUp(value, countTo);
  const ref = useRef<HTMLSpanElement>(null);
  const [shown, setShown] = useState<number | null>(null);

  useEffect(() => {
    const el = ref.current;
    if (!el || !parts) return;
    if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;
    if (typeof IntersectionObserver === "undefined") return;

    let frame = 0;
    const observer = new IntersectionObserver((entries) => {
      if (!entries.some((entry) => entry.isIntersecting)) return;
      observer.disconnect();
      const startedAt = performance.now();
      const tick = (now: number) => {
        const t = Math.min(1, (now - startedAt) / DURATION_MS);
        const eased = 1 - Math.pow(1 - t, 3);
        setShown(t >= 1 ? null : Math.floor(countTo * eased));
        if (t < 1) frame = requestAnimationFrame(tick);
      };
      setShown(0);
      frame = requestAnimationFrame(tick);
    }, { threshold: 0.4 });
    observer.observe(el);
    return () => {
      observer.disconnect();
      cancelAnimationFrame(frame);
    };
    // The figure is a build-time constant; run once.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const text = shown === null || !parts
    ? value
    : `${parts.before}${shown.toLocaleString("en-US")}${parts.after}`;

  return (
    <span ref={ref} aria-label={value} style={{ fontVariantNumeric: "tabular-nums" }}>
      <span aria-hidden="true">{text}</span>
    </span>
  );
}
