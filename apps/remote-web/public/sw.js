// Kairos PWA service worker (strategy 4.3, 6.6). It caches the app shell
// only: the page, its hashed assets, the manifest, and the icons. It never
// touches /api/* (pairing, challenges, tickets), /ksp (the WebSocket), or
// /.well-known/*, so no credential or live state can land in a cache. Any
// request it does not recognise goes straight to the network, uncached.
const CACHE = "kairos-shell-v2";
const SHELL = ["./", "./manifest.webmanifest", "./icons/icon.svg", "./icons/icon-192.png", "./icons/icon-512.png", "./icons/apple-touch-icon.png"];

function isShell(url) {
  if (url.origin !== self.location.origin) return false;
  const path = url.pathname;
  if (path.startsWith("/api/") || path === "/ksp" || path.startsWith("/ksp/") || path.startsWith("/.well-known/")) return false;
  return path === "/" || path === "/index.html" || path === "/pair" || path.startsWith("/assets/") || path.startsWith("/icons/") || path === "/manifest.webmanifest";
}

self.addEventListener("install", (event) => {
  event.waitUntil(caches.open(CACHE).then((cache) => cache.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener("activate", (event) => {
  event.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((key) => key !== CACHE).map((key) => caches.delete(key)))).then(() => self.clients.claim()));
});

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (!isShell(url)) return;
  // Pages: network first, so a new build reaches the phone as soon as the
  // Mac is reachable; the cached shell answers only when it is not, and the
  // app then shows "Your Mac is unreachable". /pair serves the same page.
  if (request.mode === "navigate") {
    event.respondWith(fetch(request).then((response) => {
      if (response.ok) { const copy = response.clone(); void caches.open(CACHE).then((cache) => cache.put("./", copy)); }
      return response;
    }).catch(() => caches.match("./")));
    return;
  }
  // Hashed assets and icons never change under one URL: cache first.
  event.respondWith(caches.match(request).then((hit) => hit ?? fetch(request).then((response) => {
    if (response.ok) { const copy = response.clone(); void caches.open(CACHE).then((cache) => cache.put(request, copy)); }
    return response;
  })));
});
