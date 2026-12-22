import { useEffect, useRef, useState, type ReactNode, type TouchEvent } from "react";
import { Menu, type LucideIcon } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Sheet, SheetContent, SheetHeader, SheetTitle, SheetTrigger } from "@/components/ui/sheet";

export interface MobileSection {
  key: string;
  label: string;
  count: number | null;
  icon: LucideIcon;
}

/** The menu's order on phones (owner 2026-12-22). */
const MENU_ORDER = ["review", "endorsements", "ready", "deposited", "lossdraft", "fundsreceived", "fundsreleased", "outstanding"];

const SWIPE_DISTANCE = 56;

type Point = { x: number; y: number };

/** "left" / "right" once the finger has clearly moved sideways, "scroll" once it is a vertical scroll, else null. */
function swipeDirection(start: Point, now: Point): "left" | "right" | "scroll" | null {
  const dx = now.x - start.x;
  const dy = Math.abs(now.y - start.y);
  if (dy > 16 && dy > Math.abs(dx)) return "scroll";
  if (Math.abs(dx) < SWIPE_DISTANCE || Math.abs(dx) < dy * 2) return null;
  return dx > 0 ? "right" : "left";
}

/** Whether a swipe that begins on this element already means something else (typing, a window, a sideways list). */
function swipeBelongsToContent(target: EventTarget | null): boolean {
  if (document.querySelector('[role="dialog"][data-state="open"], [role="alertdialog"][data-state="open"]')) return true;
  if (window.visualViewport && window.visualViewport.scale > 1.05) return true; // pinch-zoomed: the finger pans the page
  if (!(target instanceof Element)) return true;
  if (target.closest('input, textarea, select, canvas, [contenteditable="true"], [role="slider"]')) return true;
  // A table scrolled to the right goes back first; at its left end the swipe opens the menu.
  for (let el: Element | null = target; el; el = el.parentElement) if (el.scrollLeft > 0) return true;
  return false;
}

/**
 * Phones only: the Check Center's sections as a menu from the left, in place of the tile grid.
 * Opens with a swipe to the right that begins in the left half of the screen (the browser keeps the
 * outermost edge for Back), or with the button, which also names the section on screen.
 */
export function MobileSectionMenu({ sections, activeKey, title, onSelect, header }: {
  sections: MobileSection[];
  activeKey: string;
  /** The section on screen, also when it is not one of the menu's (Messages, Reissue). */
  title: string;
  onSelect: (key: string) => void;
  header?: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const closeStart = useRef<Point | null>(null);

  useEffect(() => {
    if (open) return;
    let start: Point | null = null;
    const onStart = (e: globalThis.TouchEvent) => {
      const t = e.touches[0];
      start = e.touches.length === 1 && t.clientX <= window.innerWidth / 2 && !swipeBelongsToContent(e.target)
        ? { x: t.clientX, y: t.clientY }
        : null;
    };
    const onMove = (e: globalThis.TouchEvent) => {
      if (!start) return;
      const direction = swipeDirection(start, { x: e.touches[0].clientX, y: e.touches[0].clientY });
      if (!direction) return;
      start = null;
      if (direction === "right") setOpen(true);
    };
    const onEnd = () => { start = null; };
    document.addEventListener("touchstart", onStart, { passive: true });
    document.addEventListener("touchmove", onMove, { passive: true });
    document.addEventListener("touchend", onEnd);
    document.addEventListener("touchcancel", onEnd);
    return () => {
      document.removeEventListener("touchstart", onStart);
      document.removeEventListener("touchmove", onMove);
      document.removeEventListener("touchend", onEnd);
      document.removeEventListener("touchcancel", onEnd);
    };
  }, [open]);

  const swipeToClose = {
    onTouchStart: (e: TouchEvent) => {
      closeStart.current = e.touches.length === 1 ? { x: e.touches[0].clientX, y: e.touches[0].clientY } : null;
    },
    onTouchMove: (e: TouchEvent) => {
      if (!closeStart.current) return;
      const direction = swipeDirection(closeStart.current, { x: e.touches[0].clientX, y: e.touches[0].clientY });
      if (!direction) return;
      closeStart.current = null;
      if (direction === "left") setOpen(false);
    },
  };

  const items = MENU_ORDER.flatMap((key) => sections.filter((s) => s.key === key));
  const activeCount = items.find((s) => s.key === activeKey)?.count ?? null;

  return (
    <Sheet open={open} onOpenChange={setOpen}>
      <SheetTrigger asChild>
        <Button variant="ghost" aria-label={`Sections menu, now on ${title}`} className="h-10 w-full min-w-0 justify-start gap-2.5 rounded-xl border border-border/60 bg-card px-3 text-foreground shadow-sm hover:bg-card hover:text-foreground active:bg-muted">
          <Menu className="h-5 w-5 shrink-0" />
          <span className="truncate text-base font-semibold">{title}</span>
          {activeCount !== null && <Badge variant="secondary" className="ml-auto rounded-full px-2 tabular-nums">{activeCount}</Badge>}
        </Button>
      </SheetTrigger>
      <SheetContent
        side="left"
        aria-describedby={undefined}
        className="flex flex-col gap-3 p-4 outline-none"
        // Focus the menu, not its first row: a focus ring there looks like a selection.
        onOpenAutoFocus={(e) => {
          e.preventDefault();
          (e.currentTarget as HTMLElement | null)?.focus();
        }}
        style={{ paddingTop: "calc(1rem + var(--app-safe-top, 0px))", paddingBottom: "calc(1rem + var(--app-safe-bottom, 0px))" }}
        {...swipeToClose}
      >
        <SheetHeader className="pr-8 text-left">
          <SheetTitle>Check Center</SheetTitle>
          {header}
        </SheetHeader>
        <nav aria-label="Check Center sections" className="flex flex-col gap-1">
          {items.map(({ key, label, count, icon: Icon }) => {
            const isActive = key === activeKey;
            return (
              <button
                key={key}
                type="button"
                aria-current={isActive ? "page" : undefined}
                onClick={() => {
                  setOpen(false);
                  onSelect(key);
                  window.scrollTo({ top: 0 });
                }}
                className={`flex min-h-12 items-center gap-3 rounded-xl px-3 text-left text-sm font-medium ${isActive ? "bg-primary/10 text-foreground" : "text-muted-foreground active:bg-muted"}`}
              >
                <Icon className={`h-5 w-5 shrink-0 ${isActive ? "text-primary" : ""}`} />
                <span className="flex-1">{label}</span>
                {count !== null && <Badge variant="secondary" className="rounded-full px-2 tabular-nums">{count}</Badge>}
              </button>
            );
          })}
        </nav>
      </SheetContent>
    </Sheet>
  );
}
