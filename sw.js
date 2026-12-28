"use strict";
/* eWiShare service worker — offline app shell.
   Strategy: precache the whole app (small, fully static), then
   serve cache-first for GET requests of same-origin static assets.
   API traffic (api/...) is never cached. */

var VERSION = "eWiShare-2.0.0";
var CORE = [
  "./",
  "./index.html",
  "./terms.html",
  "./privacy.html",
  "./styles.css",
  "./util.js",
  "./ui.js",
  "./app.js",
  "./manifest.webmanifest",
  "./icons/icon-192.png",
  "./icons/icon-512.png",
  "./icons/favicon.svg"
];

self.addEventListener("install", function (e) {
  e.waitUntil(
    caches.open(VERSION).then(function (cache) {
      return cache.addAll(CORE.map(function (u) { return new Request(u, { cache: "reload" }); }));
    }).then(function () { return self.skipWaiting(); })
  );
});

self.addEventListener("activate", function (e) {
  e.waitUntil(
    caches.keys().then(function (keys) {
      return Promise.all(keys.map(function (k) {
        if (k !== VERSION) return caches.delete(k);
      }));
    }).then(function () { return self.clients.claim(); })
  );
});

self.addEventListener("fetch", function (e) {
  var req = e.request;
  if (req.method !== "GET") return;               /* uploads & POSTs go to network */
  var url = new URL(req.url);
  if (url.origin !== location.origin) return;      /* nothing cross-origin */
  if (url.pathname.indexOf("/api/") === 0) return; /* live data: never cached */

  e.respondWith(
    caches.match(req, { ignoreSearch: true }).then(function (hit) {
      if (hit) return hit;
      return fetch(req).then(function (res) {
        if (res.ok && (req.destination === "image" || req.destination === "font" || url.pathname.indexOf("/icons/") === 0)) {
          var copy = res.clone();
          caches.open(VERSION).then(function (c) { c.put(req, copy); });
        }
        return res;
      }).catch(function () {
        if (req.mode === "navigate") {
          return caches.match("./index.html");
        }
        return new Response("", { status: 504, statusText: "Offline" });
      });
    })
  );
});
