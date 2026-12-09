import { useEffect, useRef } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { supabase } from "@/integrations/supabase/client";
import { useAuth } from "@/hooks/useAuth";
import {
  PUSH_REGISTER_FUNCTION,
  checkFilePath,
  startNativePush,
  tenantSlugFromPath,
  type NotificationCheckTarget,
} from "@/lib/nativePush";

/**
 * In the iOS/Android app, once someone is signed in: ask to send notifications, register the
 * phone and open the screen a tapped notification points to. Renders nothing; does nothing on the
 * website or while push is off for the platform (see lib/nativePush.ts).
 *
 * A notification about a check opens that check's file on the company's Checks page
 * (/{slug}/checks?id=...). When the tap arrives before a company page is showing (the app was
 * closed and is still signing in), it waits and opens once the company page appears.
 */
export function NativePushRegistration() {
  const { user } = useAuth();
  const navigate = useNavigate();
  const location = useLocation();
  const userId = user?.id ?? null;
  const pathnameRef = useRef(location.pathname);
  const pendingRef = useRef<NotificationCheckTarget | null>(null);

  useEffect(() => {
    pathnameRef.current = location.pathname;
    const pending = pendingRef.current;
    if (!pending) return;
    const slug = tenantSlugFromPath(location.pathname);
    if (!slug) return;
    pendingRef.current = null;
    navigate(checkFilePath(slug, pending));
  }, [location.pathname, navigate]);

  useEffect(() => {
    if (!userId) return;
    let cancelled = false;
    let cleanup: () => void = () => {};
    startNativePush({
      registerDevice: (token, platform) =>
        supabase.functions.invoke(PUSH_REGISTER_FUNCTION, { body: { token, platform } }),
      openLink: (path) => navigate(path),
      openCheck: (target) => {
        const slug = tenantSlugFromPath(pathnameRef.current);
        if (slug) navigate(checkFilePath(slug, target));
        else pendingRef.current = target;
      },
      onError: (error) => console.warn("Push notifications unavailable", error),
    })
      .then((stop) => {
        if (cancelled) stop();
        else cleanup = stop;
      })
      .catch((error) => console.warn("Push notifications unavailable", error));
    return () => {
      cancelled = true;
      cleanup();
    };
  }, [userId, navigate]);

  return null;
}
