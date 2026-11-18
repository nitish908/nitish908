// Minimal offline support: cache the app shell + static assets after first load.
const CACHE = "gpay-tracker-v1";

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => {
  e.waitUntil(
    caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()),
  );
});

self.addEventListener("fetch", (e) => {
  const req = e.request;
  const url = new URL(req.url);
  if (req.method !== "GET" || url.origin !== location.origin) return;
  const isPage = req.mode === "navigate" && url.pathname.startsWith("/expenses");
  if (!isPage && !url.pathname.startsWith("/_next/static/") && !url.pathname.startsWith("/expenses-icon")) return;
  // Network first (so updates land), fall back to cache when offline.
  e.respondWith(
    fetch(req)
      .then((res) => {
        if (res.ok) { const copy = res.clone(); caches.open(CACHE).then((c) => c.put(req, copy)); }
        return res;
      })
      .catch(() => caches.match(req).then((r) => r ?? caches.match("/expenses"))),
  );
});
