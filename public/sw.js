/*
 * Retired service worker (cleanup only).
 *
 * The pre-AWS build of checksops.com (vite-plugin-pwa, see vite.config.ts) registered a service
 * worker at /sw.js that precached the whole app. The AWS build registers none, and /sw.js was
 * no longer served, so a browser that visited the old site could never update: it kept showing
 * the old cached app, whose requests go to the retired backend and fail with "Failed to fetch".
 *
 * A browser with the old worker re-checks /sw.js on its next visit. It then installs this file,
 * which deletes the old caches, unregisters itself and reloads the open pages, so they load the
 * current site from the network. It has no fetch handler: it never serves or caches anything.
 * Browsers that never had the old worker never load this file (nothing registers it).
 */
self.addEventListener("install", () => {
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      const names = await caches.keys();
      await Promise.all(names.map((name) => caches.delete(name)));
      await self.registration.unregister();
      const pages = await self.clients.matchAll({ type: "window" });
      await Promise.all(pages.map((page) => page.navigate(page.url).catch(() => undefined)));
    })(),
  );
});
