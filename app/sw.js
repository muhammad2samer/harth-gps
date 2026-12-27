// Keeps the app usable with no internet in the field.
// Change VERSION whenever any app file changes, or phones keep the old copy.
const VERSION = "harth-7";
const FILES = ["./", "index.html", "style.css", "app.js", "engine.js", "leaflet/leaflet.js", "leaflet/leaflet.css", "manifest.webmanifest", "icon-192.png", "icon-512.png"];
// Map pictures already seen are kept, so the user's own land still shows offline.
const TILES = "harth-tiles";
const MAX_TILES = 2000;

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(VERSION)
      .then((cache) => cache.addAll(FILES.map((f) => new Request(f, { cache: "reload" }))))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith("harth-") && k !== VERSION && k !== TILES).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

async function tile(request) {
  const cache = await caches.open(TILES);
  const hit = await cache.match(request);
  if (hit) return hit;
  const response = await fetch(request);
  if (response.ok) {
    cache.put(request, response.clone()).then(async () => {
      const keys = await cache.keys();
      await Promise.all(keys.slice(0, Math.max(0, keys.length - MAX_TILES)).map((k) => cache.delete(k)));
    }).catch(() => {});
  }
  return response;
}

self.addEventListener("fetch", (event) => {
  if (event.request.method !== "GET") return;
  const url = new URL(event.request.url);
  if (url.hostname === "server.arcgisonline.com" && url.pathname.includes("/tile/")) event.respondWith(tile(event.request));
  else if (url.origin === location.origin) {
    event.respondWith(
      caches
        .open(VERSION)
        .then((cache) => cache.match(event.request, { ignoreSearch: true }))
        .then((hit) => hit || fetch(event.request))
    );
  }
});
