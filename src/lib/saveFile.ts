/**
 * Save a generated file (a PDF or Excel report, a CSV) for the user.
 *
 * On the website this is the browser download it always was. In the iOS/Android app (mobile/,
 * Capacitor) a web view ignores an <a download> click, so report exports did nothing there (owner
 * 2026-12-12: "make sure in the app that I can create PDF reports and Excel reports, because right
 * now I cannot"). In the app the file is written to the app's cache folder and handed to the phone's
 * share sheet, where the user can Save to Files, AirDrop, Mail, Print or open it in Excel.
 *
 * Plugins are reached through window.Capacitor.Plugins (Filesystem from @capacitor/filesystem,
 * Share from @capacitor/share), as lib/nativePush.ts does, so the website bundle imports nothing
 * native.
 */
import { isNativeApp } from "./nativeApp.ts";

export const PDF_MIME = "application/pdf";
export const XLSX_MIME = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
export const CSV_MIME = "text/csv;charset=utf-8";

export interface FilesystemPlugin {
  writeFile(options: { path: string; data: string; directory: string; recursive?: boolean }): Promise<{ uri: string }>;
}

export interface SharePlugin {
  share(options: { title?: string; dialogTitle?: string; files?: string[] }): Promise<unknown>;
}

interface CapacitorGlobal {
  Plugins?: { Filesystem?: FilesystemPlugin; Share?: SharePlugin };
}

type FileBody = Uint8Array | Blob | string;

/** The app's plugins, or null on the website or when a plugin is missing. */
export function nativeFilePlugins(
  win: unknown = typeof window === "undefined" ? undefined : window,
): { filesystem: FilesystemPlugin; share: SharePlugin } | null {
  if (!isNativeApp(win)) return null;
  const plugins = (win as { Capacitor?: CapacitorGlobal } | undefined)?.Capacitor?.Plugins;
  const filesystem = plugins?.Filesystem;
  const share = plugins?.Share;
  return filesystem && share ? { filesystem, share } : null;
}

/** A file name safe to write to the phone: no folders, no control or reserved characters. */
export function safeFileName(name: string): string {
  const cleaned = Array.from(String(name ?? ""), (ch) => (ch.charCodeAt(0) < 0x20 ? "-" : ch))
    .join("")
    .replace(/[\\/:*?"<>|]+/g, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^[.\s-]+/, "")
    .trim();
  return cleaned.slice(0, 120) || "report";
}

async function toBytes(body: FileBody): Promise<Uint8Array> {
  if (body instanceof Uint8Array) return body;
  if (typeof body === "string") return new TextEncoder().encode(body);
  return new Uint8Array(await body.arrayBuffer());
}

/** Base64 of the bytes, in chunks so a large report does not overflow the call stack. */
export function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function browserDownload(body: FileBody, filename: string, type: string): void {
  const blob = body instanceof Blob ? body : new Blob([body as BlobPart], { type });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  // Give the browser a moment to start the download before the URL goes away.
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/**
 * Save `body` as `filename`. Resolves once the browser download started or the app's share sheet
 * closed. In the app a failure to write or share is thrown, so the caller's error toast shows.
 */
export async function saveFile(
  body: FileBody,
  filename: string,
  type: string,
  win: unknown = typeof window === "undefined" ? undefined : window,
): Promise<void> {
  const native = nativeFilePlugins(win);
  if (!native) {
    browserDownload(body, filename, type);
    return;
  }
  const name = safeFileName(filename);
  const { uri } = await native.filesystem.writeFile({
    path: `exports/${name}`,
    data: bytesToBase64(await toBytes(body)),
    directory: "CACHE",
    recursive: true,
  });
  try {
    await native.share.share({ title: name, dialogTitle: name, files: [uri] });
  } catch (error) {
    // Closing the share sheet without picking anything is not an error.
    if (/cancel/i.test(String((error as { message?: unknown })?.message ?? error))) return;
    throw error;
  }
}
