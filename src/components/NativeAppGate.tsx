import { useCallback, useEffect, useRef, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { Button } from "@/components/ui/button";
import { useAuth } from "@/hooks/useAuth";
import { isNativeApp } from "@/lib/nativeApp";
import {
  LAUNCH_MAX_MS,
  LOGO_INTRO_MS,
  availableUnlock,
  isLaunchPath,
  lockOnResume,
  nativeAppLifecycle,
  nativeBiometric,
  verifyUnlock,
} from "@/lib/nativeAppLock";
import logoDark from "@/assets/checksops-logo-dark.png";

/** The curtain's fade-out, in ms (matches .native-launch-curtain[data-leaving] in index.css). */
const LEAVE_MS = 600;

/**
 * In the iOS/Android app only: the launch screen and the Face ID lock (see lib/nativeAppLock.ts).
 * A black screen with the logo fading in covers the app while it starts, until the login page is
 * needed or a signed-in person has unlocked and reached their company's page. Renders nothing on
 * the website.
 */
export function NativeAppGate() {
  if (!isNativeApp()) return null;
  return <NativeAppGateScreen />;
}

function NativeAppGateScreen() {
  const { user, loading, signOut } = useAuth();
  const { pathname } = useLocation();
  const navigate = useNavigate();
  const userId = user?.id ?? null;

  const [launching, setLaunching] = useState(true);
  const [locked, setLocked] = useState(false);
  const [unlock, setUnlock] = useState<{ label: string } | null | undefined>(undefined);
  const [failed, setFailed] = useState(false);
  // The logo's fade-in plays out in full before Face ID is asked or the app is shown.
  const [introDone, setIntroDone] = useState(false);
  const [introRun, setIntroRun] = useState(0);
  const promptingRef = useRef(false);
  const sawSignedOutRef = useRef(false);
  const decidedForRef = useRef<string | null>(null);
  const userIdRef = useRef<string | null>(null);
  userIdRef.current = userId;

  useEffect(() => {
    setIntroDone(false);
    const timer = window.setTimeout(() => setIntroDone(true), LOGO_INTRO_MS);
    return () => window.clearTimeout(timer);
  }, [introRun]);

  // A session restored at launch is locked; someone who signs in while the app is open is not.
  useEffect(() => {
    if (loading) return;
    if (!userId) {
      sawSignedOutRef.current = true;
      decidedForRef.current = null;
      setLocked(false);
      setFailed(false);
      setLaunching(false);
      return;
    }
    if (decidedForRef.current === userId) return;
    decidedForRef.current = userId;
    setLocked(!sawSignedOutRef.current);
  }, [loading, userId]);

  // Whether this phone can unlock at all. With no Face ID, Touch ID or passcode, it opens unlocked.
  useEffect(() => {
    if (!locked || unlock !== undefined) return;
    let cancelled = false;
    void availableUnlock(nativeBiometric()).then((result) => {
      if (cancelled) return;
      setUnlock(result);
      if (!result) setLocked(false);
    });
    return () => {
      cancelled = true;
    };
  }, [locked, unlock]);

  const promptUnlock = useCallback(async (label: string) => {
    const plugin = nativeBiometric();
    if (!plugin || promptingRef.current) return;
    promptingRef.current = true;
    setFailed(false);
    const ok = await verifyUnlock(plugin, label);
    promptingRef.current = false;
    if (ok) setLocked(false);
    else setFailed(true);
  }, []);

  // Ask once each time the app locks; after a failure or cancel the person taps to try again.
  useEffect(() => {
    if (locked && unlock && !failed && introDone) void promptUnlock(unlock.label);
  }, [locked, unlock, failed, introDone, promptUnlock]);

  // Lock again when the app comes back after a few minutes in the background.
  useEffect(() => {
    let pausedAt: number | null = null;
    const onPause = () => {
      pausedAt = Date.now();
    };
    const onResume = () => {
      const away = pausedAt === null ? null : Date.now() - pausedAt;
      pausedAt = null;
      if (!userIdRef.current || promptingRef.current || !lockOnResume(away)) return;
      setFailed(false);
      setLocked(true);
      setIntroRun((n) => n + 1);
    };
    const lifecycle = nativeAppLifecycle();
    if (lifecycle) {
      const handles = [lifecycle.addListener("pause", onPause), lifecycle.addListener("resume", onResume)];
      return () => {
        for (const handle of handles) void Promise.resolve(handle).then((h) => h.remove());
      };
    }
    const onVisibility = () => (document.visibilityState === "hidden" ? onPause() : onResume());
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, []);

  // The launch screen gives way once a signed-in, unlocked person has left the login page.
  useEffect(() => {
    if (!launching || !userId || locked) return;
    if (!isLaunchPath(pathname)) {
      setLaunching(false);
      return;
    }
    const timer = window.setTimeout(() => setLaunching(false), LAUNCH_MAX_MS);
    return () => window.clearTimeout(timer);
  }, [launching, userId, locked, pathname]);

  const visible = !introDone || launching || locked;
  const [mounted, setMounted] = useState(true);
  useEffect(() => {
    if (visible) {
      setMounted(true);
      return;
    }
    const timer = window.setTimeout(() => setMounted(false), LEAVE_MS);
    return () => window.clearTimeout(timer);
  }, [visible]);

  const onSignOut = async () => {
    await signOut();
    navigate("/login", { replace: true });
  };

  if (!mounted) return null;
  return (
    <div
      className="native-launch-curtain"
      data-leaving={visible ? undefined : "true"}
      role={locked ? "dialog" : undefined}
      aria-modal={locked ? true : undefined}
      aria-label={locked ? "ChecksOps is locked" : "ChecksOps"}
    >
      <img src={logoDark} alt="ChecksOps" className="native-launch-logo" draggable={false} />
      {locked && failed && unlock && (
        <div className="native-launch-actions">
          <Button size="lg" onClick={() => void promptUnlock(unlock.label)}>
            Unlock with {unlock.label}
          </Button>
          <Button size="lg" variant="ghost" className="text-white/80 hover:text-white hover:bg-white/10" onClick={() => void onSignOut()}>
            Sign out
          </Button>
        </div>
      )}
    </div>
  );
}
