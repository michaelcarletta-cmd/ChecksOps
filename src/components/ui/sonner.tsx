import { useEffect, useRef, useState } from "react";
import { useTheme } from "next-themes";
import { Toaster as Sonner, toast, useSonner } from "sonner";
import { installFriendlyErrorToasts } from "@/lib/friendlyError";
import { createToastExpiry, ERROR_TOAST_DURATION_MS, TOAST_DURATION_MS } from "@/lib/toastTiming";

// Error toasts show server errors in plain words (src/lib/friendlyError.ts).
installFriendlyErrorToasts(toast);

// Errors stay a little longer than other messages, also when Sonner is called directly.
const showError = toast.error;
toast.error = (message, data) => showError(message, { ...data, duration: data?.duration ?? ERROR_TOAST_DURATION_MS });

type ToasterProps = React.ComponentProps<typeof Sonner>;

// Below the phone's status bar in the app; --app-safe-top is unset in a browser.
const TOP_OFFSET = { top: "calc(0.75rem + var(--app-safe-top, 0px))" };

/** A real mouse can hover to keep a toast open and can also leave it again; a finger cannot. */
const canHover = () => window.matchMedia("(hover: hover) and (pointer: fine)").matches;

const toastElement = (target: EventTarget | null) =>
  target instanceof Element ? target.closest<HTMLElement>("[data-sonner-toast]") : null;

const Toaster = ({ ...props }: ToasterProps) => {
  const { theme = "system" } = useTheme();
  const { toasts } = useSonner();
  const latest = useRef(toasts);
  latest.current = toasts;
  const [expiry] = useState(() => createToastExpiry<(typeof toasts)[number]>((id) => toast.dismiss(id)));

  // On touch screens every toast closes on time, even after it was tapped (src/lib/toastTiming.ts).
  useEffect(() => {
    if (!canHover()) expiry.sync(toasts);
  }, [toasts, expiry]);
  useEffect(() => () => expiry.clear(), [expiry]);

  useEffect(() => {
    // A tap or click on a toast closes it. Its own buttons and links keep working.
    const onClick = (event: MouseEvent) => {
      const element = toastElement(event.target);
      if (!element || element.dataset.removed === "true" || (event.target as Element).closest("button, a")) return;
      if (window.getSelection()?.toString()) return;
      // Sonner puts no id on the element; both lists are newest first, without the ones already closing.
      const shown = [...document.querySelectorAll<HTMLElement>('[data-sonner-toast]:not([data-removed="true"])')];
      const tapped = latest.current[shown.indexOf(element)];
      if (tapped && tapped.type !== "loading" && tapped.dismissible !== false) toast.dismiss(tapped.id);
    };
    // Touching a toast is not a click outside an open dialog, so it does not close the dialog.
    const onPointerDown = (event: PointerEvent) => {
      if (toastElement(event.target)) event.stopPropagation();
    };
    document.body.addEventListener("click", onClick);
    document.body.addEventListener("pointerdown", onPointerDown);
    return () => {
      document.body.removeEventListener("click", onClick);
      document.body.removeEventListener("pointerdown", onPointerDown);
    };
  }, []);

  return (
    <Sonner
      theme={theme as ToasterProps["theme"]}
      className="toaster group"
      position="top-center"
      offset={TOP_OFFSET}
      mobileOffset={TOP_OFFSET}
      duration={TOAST_DURATION_MS}
      toastOptions={{
        classNames: {
          // pointer-events: an open dialog switches them off for the rest of the page.
          toast:
            "group toast pointer-events-auto group-[.toaster]:bg-background group-[.toaster]:text-foreground group-[.toaster]:border-border group-[.toaster]:shadow-lg",
          description: "group-[.toast]:text-muted-foreground",
          actionButton: "group-[.toast]:bg-primary group-[.toast]:text-primary-foreground",
          cancelButton: "group-[.toast]:bg-muted group-[.toast]:text-muted-foreground",
        },
      }}
      {...props}
    />
  );
};

export { Toaster, toast };
