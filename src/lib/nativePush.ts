/**
 * Push notifications in the iOS/Android app (@capacitor/push-notifications, mobile/).
 *
 * Off unless the build lists the platform in VITE_NATIVE_PUSH_PLATFORMS ("ios", "android" or
 * "ios,android"). Each platform is turned on only once it can deliver: iOS needs the Push
 * Notifications capability and the aps-environment entitlement, Android needs Firebase
 * (google-services.json; registering without it crashes the app), and both need the server's
 * push-register-device function. The website never runs any of this (no window.Capacitor).
 *
 * After sign-in: ask permission once, register the phone, send its token to the server, and open
 * the screen a tapped notification points to: an in-app path in data.link, or else the check file
 * of the check the notification is about (data.check_id, sent by the server inside the payload's
 * own "data" object; see aws/functions/api/apns.mjs buildApnsPayload).
 */
import { isNativeApp } from "./nativeApp.ts";

export type PushPlatform = "ios" | "android";

/** The server function that stores this phone's push token for the signed-in user. */
export const PUSH_REGISTER_FUNCTION = "push-register-device";

type Listener = { remove: () => Promise<void> | void };
type PermissionState = "prompt" | "prompt-with-rationale" | "granted" | "denied";

export interface PushNotificationsPlugin {
  checkPermissions(): Promise<{ receive: PermissionState }>;
  requestPermissions(): Promise<{ receive: PermissionState }>;
  register(): Promise<void>;
  addListener(event: string, handler: (payload: unknown) => void): Promise<Listener> | Listener;
}

interface CapacitorGlobal {
  isNativePlatform?: () => boolean;
  getPlatform?: () => string;
  Plugins?: { PushNotifications?: PushNotificationsPlugin };
}

/** The platforms this build turns push on for, from a comma list such as "ios,android". */
export function enabledPushPlatforms(raw: unknown = import.meta.env?.VITE_NATIVE_PUSH_PLATFORMS): Set<PushPlatform> {
  const out = new Set<PushPlatform>();
  for (const part of String(raw ?? "").split(",")) {
    const p = part.trim().toLowerCase();
    if (p === "ios" || p === "android") out.add(p);
  }
  return out;
}

/**
 * The in-app path a notification opens, from its data.link. Only a same-app path is accepted
 * ("/..." but not "//host" or "/\host"), so a notification can never send the app to another site.
 */
export function safeNotificationLink(data: unknown): string | null {
  const link = (data as { link?: unknown } | null | undefined)?.link;
  if (typeof link !== "string") return null;
  const path = link;
  if (!path.startsWith("/") || path.startsWith("//") || path.startsWith("/\\")) return null;
  if (path.length > 512 || /[\s\u0000-\u001f]/.test(path)) return null;
  return path;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The check file a tapped notification opens: which check, and on which tab of the Checks page. */
export interface NotificationCheckTarget {
  checkId: string;
  /** "outstanding" opens the check file on its claim ledger (the outstanding-funds reminder). */
  tab: "outstanding" | "endorsements";
}

/**
 * The check a notification is about. iOS hands the app the whole payload ({ aps, kind, outbox_id,
 * data: { type, check_id, ... } }); Android hands the data fields themselves, so both shapes are read.
 * Only a UUID check id is accepted. Notifications without a check (a signed document, a paid
 * invoice) return null and just open the app.
 */
export function notificationCheckTarget(data: unknown): NotificationCheckTarget | null {
  if (!data || typeof data !== "object") return null;
  let inner: unknown = (data as { data?: unknown }).data;
  if (typeof inner === "string") {
    try { inner = JSON.parse(inner); } catch { inner = null; }
  }
  const source = (inner && typeof inner === "object" ? inner : data) as { check_id?: unknown; type?: unknown };
  const checkId = typeof source.check_id === "string" ? source.check_id.trim() : "";
  if (!UUID_RE.test(checkId)) return null;
  return { checkId: checkId.toLowerCase(), tab: source.type === "claim_outstanding" ? "outstanding" : "endorsements" };
}

/** Top-level routes that are not a company's pages (src/App.tsx); the first path segment otherwise is the company slug. */
const NON_TENANT_SEGMENTS = new Set([
  "login", "signup", "account", "forgot-password", "reset-password", "auth", "sign", "endorse",
  "payment-direction", "verify-account", "pay-setup", "unsubscribe", "pricing", "vs", "claim-check-tracking",
  "about", "blog", "customers", "features", "security", "privacy-notice", "terms", "terms-of-service", "admin",
  "find-a-pro", "pros", "h", "ledger", "start-claim", "mortgage-ops", "vendor-ops", "invoice", "integrations", "wl",
]);

/** The company slug of a signed-in company page such as /acme/checks, or null (sign-in, public pages). */
export function tenantSlugFromPath(pathname: string): string | null {
  const parts = String(pathname || "").split("/");
  const slug = parts[1] ?? "";
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/i.test(slug) || NON_TENANT_SEGMENTS.has(slug.toLowerCase())) return null;
  if ((parts[2] ?? "") === "login") return null;
  return slug;
}

/** /{slug}/checks?tab=...&id=... : the Checks page with that check's file open. */
export function checkFilePath(slug: string, target: NotificationCheckTarget): string {
  const params = new URLSearchParams();
  if (target.tab !== "endorsements") params.set("tab", target.tab);
  params.set("id", target.checkId);
  return `/${slug}/checks?${params.toString()}`;
}

export interface StartNativePushOptions {
  registerDevice: (token: string, platform: PushPlatform) => Promise<unknown>;
  openLink: (path: string) => void;
  /** Opens the check file of a tapped notification that has no link but names a check. */
  openCheck?: (target: NotificationCheckTarget) => void;
  onError?: (error: unknown) => void;
  win?: unknown;
  enabled?: Set<PushPlatform>;
}

/** Start push for the signed-in user. Resolves to a cleanup that removes the listeners. */
export async function startNativePush(options: StartNativePushOptions): Promise<() => void> {
  const noop = () => {};
  const win = options.win ?? (typeof window === "undefined" ? undefined : window);
  if (!isNativeApp(win)) return noop;
  const cap = (win as { Capacitor?: CapacitorGlobal }).Capacitor;
  const platform = cap?.getPlatform?.();
  if (platform !== "ios" && platform !== "android") return noop;
  if (!(options.enabled ?? enabledPushPlatforms()).has(platform)) return noop;
  const plugin = cap?.Plugins?.PushNotifications;
  if (!plugin) return noop;

  let state = (await plugin.checkPermissions()).receive;
  if (state === "prompt" || state === "prompt-with-rationale") {
    state = (await plugin.requestPermissions()).receive;
  }
  if (state !== "granted") return noop;

  const report = (error: unknown) => options.onError?.(error);
  const listeners = await Promise.all([
    plugin.addListener("registration", (payload) => {
      const token = (payload as { value?: unknown } | null)?.value;
      if (typeof token === "string" && token) {
        Promise.resolve(options.registerDevice(token, platform)).catch(report);
      }
    }),
    plugin.addListener("registrationError", report),
    plugin.addListener("pushNotificationActionPerformed", (payload) => {
      const notification = (payload as { notification?: { data?: unknown } } | null)?.notification;
      const path = safeNotificationLink(notification?.data);
      if (path) {
        options.openLink(path);
        return;
      }
      const target = notificationCheckTarget(notification?.data);
      if (target) options.openCheck?.(target);
    }),
  ]);
  await plugin.register();
  return () => {
    for (const listener of listeners) void listener.remove();
  };
}
