/* eWiShare — service worker: app-shell precache + notification actions ("End hosting") */
const CACHE = 'ewishare-v1';
const ASSETS = [
  './', './index.html', './css/styles.css',
  './js/app.js', './js/peer.js', './js/crypto.js', './js/transfer.js', './js/films.js',
  './js/vendor/qrcode.js', './manifest.json', './favicon.svg',
  './terms.html', './privacy.html', './age.html',
  './icons/icon-192.png', './icons/icon-512.png'
];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(ASSETS)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', e => {
  e.waitUntil(caches.keys()
    .then(ks => Promise.all(ks.filter(k => k !== CACHE).map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});

self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);
  if (url.origin !== location.origin || e.request.method !== 'GET') return;
  e.respondWith(
    caches.match(e.request, { ignoreSearch: true }).then(hit => hit ||
      fetch(e.request).then(resp => {
        const copy = resp.clone();
        caches.open(CACHE).then(c => c.put(e.request, copy)).catch(() => {});
        return resp;
      }).catch(() => caches.match('./index.html'))
    )
  );
});

/* background-hosting notification actions */
self.addEventListener('notificationclick', ev => {
  if (ev.action === 'end') {
    ev.waitUntil((async () => {
      const cs = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      cs.forEach(c => { try { c.postMessage({ t: 'sw-end-hosting' }); } catch {} });
      try { ev.notification.close(); } catch {}
    })());
    return;
  }
  ev.waitUntil((async () => {
    const cs = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const c of cs) { if ('focus' in c) { try { return await c.focus(); } catch {} } }
    try { return await self.clients.openWindow('./'); } catch {}
  })());
});
