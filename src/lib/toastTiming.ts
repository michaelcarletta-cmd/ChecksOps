/** How long a message stays on screen. Short, because messages sit over the top of the page. */
export const TOAST_DURATION_MS = 3000;
/** Errors stay a little longer, so there is time to read what went wrong. */
export const ERROR_TOAST_DURATION_MS = 5000;

type TimedToast = { id: string | number; type?: string; duration?: number };

/** Milliseconds until a toast must be gone, or null for one that stays until it is dismissed. */
export function toastLifetime(toast: TimedToast): number | null {
  if (toast.type === "loading" || toast.duration === Infinity) return null;
  return toast.duration ?? (toast.type === "error" ? ERROR_TOAST_DURATION_MS : TOAST_DURATION_MS);
}

/**
 * Closes each toast when its time is up, whatever Sonner's own timer does.
 *
 * Sonner pauses its timer while the pointer is over a toast. On a touch screen a tap counts as
 * "over" and nothing ever ends it, so one tap left every toast on screen for good. A toast that is
 * updated (same id, new object) starts again.
 */
export function createToastExpiry<T extends TimedToast>(dismiss: (id: T["id"]) => void) {
  const running = new Map<T["id"], { toast: T; timer: ReturnType<typeof setTimeout> | null }>();
  const stop = (id: T["id"]) => {
    const entry = running.get(id);
    if (entry?.timer) clearTimeout(entry.timer);
    running.delete(id);
  };
  return {
    sync(toasts: readonly T[]) {
      const current = new Set(toasts.map((toast) => toast.id));
      for (const id of [...running.keys()]) if (!current.has(id)) stop(id);
      for (const toast of toasts) {
        if (running.get(toast.id)?.toast === toast) continue;
        stop(toast.id);
        const ms = toastLifetime(toast);
        running.set(toast.id, { toast, timer: ms === null ? null : setTimeout(() => dismiss(toast.id), ms) });
      }
    },
    clear() {
      for (const id of [...running.keys()]) stop(id);
    },
  };
}
