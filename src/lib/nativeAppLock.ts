/**
 * App launch and Face ID unlock in the iOS/Android app (mobile/). The website never runs any of it
 * (no window.Capacitor).
 *
 * Opening the app shows a black screen with the ChecksOps logo fading in, until the app knows
 * whether a sign-in is needed: with no session the login page appears; with one, the person
 * unlocks with Face ID (Touch ID, fingerprint, or the phone's passcode as the fallback) and the app
 * opens on their company's page, without the login page flashing past (owner 2026-12-09).
 *
 * The lock asks again when the app comes back after LOCK_AFTER_MS in the background. Someone who
 * has just signed in is not asked. Nothing about the session or its tokens changes: the lock only
 * covers the screen, and "Sign out" is always offered if the unlock fails or is cancelled.
 *
 * Plugins are reached through window.Capacitor.Plugins (NativeBiometric from
 * @capgo/capacitor-native-biometric, App from @capacitor/app), as lib/nativePush.ts does, so the
 * website bundle imports nothing native.
 */
import { isNativeApp } from "./nativeApp.ts";

/**
 * How long the logo has the screen at launch: it fades up out of the black (1.4 s after a 0.2 s
 * start, index.css native-logo-rise) and holds a moment. Face ID is asked only after it, and the
 * launch screen does not leave before it (owner 2026-12-09: "I wanted to last enough time to fade
 * into the screen and then the facial recognition happens"). The same plays when the app locks
 * again on coming back.
 */
export const LOGO_INTRO_MS = 2200;

/** Back after this long in the background, the app asks for Face ID again. */
export const LOCK_AFTER_MS = 3 * 60 * 1000;

/** How long the launch screen waits for the signed-in page before it gives way anyway. */
export const LAUNCH_MAX_MS = 10_000;

type Listener = { remove: () => Promise<void> | void };

export interface NativeBiometricPlugin {
  isAvailable(options?: { useFallback?: boolean }): Promise<{ isAvailable: boolean; biometryType?: number }>;
  verifyIdentity(options?: {
    reason?: string;
    title?: string;
    subtitle?: string;
    useFallback?: boolean;
    negativeButtonText?: string;
  }): Promise<void>;
}

export interface AppPlugin {
  addListener(event: "pause" | "resume", handler: () => void): Promise<Listener> | Listener;
}

interface CapacitorGlobal {
  Plugins?: { NativeBiometric?: NativeBiometricPlugin; App?: AppPlugin };
}

function capacitor(win: unknown): CapacitorGlobal | undefined {
  return (win as { Capacitor?: CapacitorGlobal } | undefined)?.Capacitor;
}

/** The biometric plugin, in the app only. */
export function nativeBiometric(win: unknown = typeof window === "undefined" ? undefined : window): NativeBiometricPlugin | null {
  if (!isNativeApp(win)) return null;
  return capacitor(win)?.Plugins?.NativeBiometric ?? null;
}

/** The app lifecycle plugin, in the app only. */
export function nativeAppLifecycle(win: unknown = typeof window === "undefined" ? undefined : window): AppPlugin | null {
  if (!isNativeApp(win)) return null;
  return capacitor(win)?.Plugins?.App ?? null;
}

/** BiometryType values of @capgo/capacitor-native-biometric. */
const BIOMETRY_LABELS: Record<number, string> = {
  1: "Touch ID",
  2: "Face ID",
  3: "fingerprint",
  4: "face unlock",
  5: "iris unlock",
};

/** What to call the unlock on this phone ("Face ID", "Touch ID", ...). */
export function biometryLabel(type: unknown): string {
  return (typeof type === "number" && BIOMETRY_LABELS[type]) || "Face ID";
}

/** Whether the app should ask again, coming back after `awayMs` in the background. */
export function lockOnResume(awayMs: number | null, lockAfterMs: number = LOCK_AFTER_MS): boolean {
  return typeof awayMs === "number" && Number.isFinite(awayMs) && awayMs >= lockAfterMs;
}

/**
 * Paths where a signed-in person is still on their way into the app (the login page resolves the
 * company and redirects). The launch screen stays up while the app is on one of these.
 */
export function isLaunchPath(pathname: string): boolean {
  return pathname === "/" || pathname === "/login" || pathname === "/login/";
}

/**
 * Ask whether biometrics (or the passcode fallback) can unlock this phone. Null when the plugin is
 * missing or the phone has neither, and then the app opens without a lock rather than locking
 * someone out.
 */
export async function availableUnlock(plugin: NativeBiometricPlugin | null): Promise<{ label: string } | null> {
  if (!plugin) return null;
  try {
    const result = await plugin.isAvailable({ useFallback: true });
    return result?.isAvailable ? { label: biometryLabel(result.biometryType) } : null;
  } catch {
    return null;
  }
}

/** Show the system Face ID prompt. True when the person was verified. */
export async function verifyUnlock(plugin: NativeBiometricPlugin, label: string): Promise<boolean> {
  try {
    await plugin.verifyIdentity({
      reason: "Unlock ChecksOps",
      title: "Unlock ChecksOps",
      subtitle: `Use ${label} to open your checks`,
      negativeButtonText: "Cancel",
      useFallback: true,
    });
    return true;
  } catch {
    return false;
  }
}
