/* eWiShare — service worker
   1. App-shell cache (installable PWA, works on GitHub Pages sub-paths).
   2. Media range server: answers the <video> element's HTTP Range requests from
      the private OPFS chunk cache and asks the page to fetch missing ranges.
      This is what makes "watch instantly in original quality, nothing saved
      unless the host allows it" possible without a streaming server.
   3. Persistent "hosting running" notification with a "Stop hosting" action. */

const VERSION = 'ewishare-v3';
const SHELL = [
  './', './index.html', './css/styles.css',
  './js/app.js', './js/peer.js', './js/crypto.js', './js/transfer.js', './js/films.js',
  './js/vendor/qrcode.js', './manifest.json', './favicon.svg',
  './terms.html', './privacy.html', './age.html',
  './icons/icon-192.png', './icons/icon-512.png'
];
const BLOCK = 1 << 20;
const READ = 256 * 1024;
const sleep = ms => new Promise(r => setTimeout(r, ms));

self.addEventListener('install', e => {
  e.waitUntil(caches.open(VERSION).then(c => c.addAll(SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys()
    .then(ks => Promise.all(ks.filter(k => k !== VERSION).map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});

/* ---------------- media range server (IndexedDB chunk store) ---------------- */
let _dbp = null;
function idb() {
  return _dbp || (_dbp = new Promise((res, rej) => {
    const r = indexedDB.open('ewiMedia', 1);
    r.onupgradeneeded = () => { const db = r.result; db.createObjectStore('chunks'); db.createObjectStore('blocks'); db.createObjectStore('meta'); };
    r.onsuccess = () => res(r.result);
    r.onerror = () => { _dbp = null; rej(r.error); };
  }).catch(e => { _dbp = null; throw e; }));
}
function idbGet(store, key) {
  return idb().then(db => new Promise((res, rej) => {
    const t = db.transaction(store, 'readonly');
    const r = t.objectStore(store).get(key);
    t.oncomplete = () => res(r.result); t.onerror = () => rej(t.error);
  }));
}
const hasBlock = (fid, b) => idbGet('blocks', [fid, b]).then(v => !!v);

async function tellPage(msg) {
  try {
    const cs = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const c of cs) { try { c.postMessage(msg); } catch {} }
  } catch {}
}

async function serveMedia(url, request) {
  const seg = url.pathname.split('/').filter(Boolean).pop() || '';
  let fid = '';
  try { fid = decodeURIComponent(seg); } catch { fid = seg; }
  const size = parseInt(url.searchParams.get('s') || '0', 10);
  const mime = url.searchParams.get('m') || 'video/mp4';
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(fid) || !(size > 0) || !/^(video|audio)\/[A-Za-z0-9.+-]+$/.test(mime)) {
    return new Response('bad media request', { status: 400 });
  }
  const range = request.headers.get('range');
  let start = 0, end = size - 1;
  if (range) {
    const m = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
    if (!m || (!m[1] && !m[2])) return new Response(null, { status: 416, headers: { 'Content-Range': 'bytes */' + size } });
    if (m[1]) { start = parseInt(m[1], 10); if (m[2]) end = Math.min(parseInt(m[2], 10), size - 1); }
    else { start = Math.max(0, size - parseInt(m[2], 10)); }
  }
  if (!(start >= 0) || start >= size || start > end) {
    return new Response(null, { status: 416, headers: { 'Content-Range': 'bytes */' + size } });
  }
  let meta = null;
  for (let i = 0; i < 40 && !meta; i++) { meta = await idbGet('meta', fid).catch(() => null); if (!meta) await sleep(150); }
  if (!meta || !meta.chunk) { await tellPage({ t: 'ewi-media-open', fid }); return new Response('not cached yet', { status: 404 }); }
  const chunk = meta.chunk;
  const signal = request.signal;
  let pos = start;
  const stream = new ReadableStream({
    async pull(controller) {
      if (signal.aborted || pos > end) { controller.close(); return; }
      const b = Math.floor(pos / BLOCK);
      if (!(await hasBlock(fid, b))) {
        await tellPage({ t: 'ewi-media-need', fid, start: pos });
        const t0 = Date.now();
        let ok = false, lastAsk = Date.now();
        while (Date.now() - t0 < 60000) {
          if (signal.aborted) { controller.close(); return; }
          await sleep(150);
          if (await hasBlock(fid, b)) { ok = true; break; }
          if (Date.now() - lastAsk > 2000) { lastAsk = Date.now(); await tellPage({ t: 'ewi-media-need', fid, start: pos }); }   // the page may have missed the first ask
        }
        if (!ok) { controller.close(); return; }
      }
      const stop = Math.min(pos + READ, end + 1, (b + 1) * BLOCK);
      const parts = [];
      let p = pos;
      try {
        while (p < stop) {
          const idx = Math.floor(p / chunk);
          const buf = await idbGet('chunks', [fid, idx]);
          if (!buf) { controller.close(); return; }
          const u8 = new Uint8Array(buf);
          const from = p - idx * chunk;
          const to = Math.min(u8.length, from + (stop - p));
          if (to <= from) { controller.close(); return; }
          parts.push(u8.subarray(from, to));
          p = idx * chunk + to;
        }
      } catch { controller.close(); return; }
      const out = parts.length === 1 ? parts[0] : (() => { const o = new Uint8Array(parts.reduce((n, x) => n + x.length, 0)); let o2 = 0; for (const x of parts) { o.set(x, o2); o2 += x.length; } return o; })();
      controller.enqueue(out);
      pos = stop;
    },
    cancel() { /* the player seeked away */ }
  });
  return new Response(stream, {
    status: range ? 206 : 200,
    headers: {
      'Content-Type': mime,
      'Content-Length': String(end - start + 1),
      'Content-Range': 'bytes ' + start + '-' + end + '/' + size,
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'no-store'
    }
  });
}

self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);
  if (url.origin !== location.origin || e.request.method !== 'GET') return;
  if (url.pathname.includes('/__media/')) { e.respondWith(serveMedia(url, e.request)); return; }
  if (e.request.mode === 'navigate') {
    // real pages (terms/privacy/age) must load as themselves; only the app root falls back to the shell
    const root = new URL('./', self.location).pathname;
    const isRoot = url.pathname === root || url.pathname === root.slice(0, -1) || url.pathname + '/' === root;
    e.respondWith((async () => {
      const hit = await caches.match(e.request, { ignoreSearch: true });
      if (hit) return hit;
      try { return await fetch(e.request); } catch {}
      if (isRoot) return (await caches.match('./index.html')) || new Response('Offline', { status: 503 });
      return new Response('Offline — this page is not cached.', { status: 503, headers: { 'Content-Type': 'text/plain' } });
    })());
    return;
  }
  e.respondWith(
    caches.match(e.request, { ignoreSearch: true }).then(hit => hit || fetch(e.request))
  );
});

/* ---------------- hosting notification ---------------- */
async function showHosting(guests) {
  try {
    const n = Number(guests) || 0;
    await self.registration.showNotification('eWiShare — hosting is running', {
      body: n ? `${n} guest${n > 1 ? 's' : ''} connected. Films and files stay available until you stop.`
             : 'Waiting for guests. Films and files stay available until you stop.',
      tag: 'ewishare-hosting',
      icon: 'icons/icon-192.png',
      badge: 'icons/icon-192.png',
      actions: [{ action: 'stop', title: 'Stop hosting' }, { action: 'open', title: 'Open app' }],
      requireInteraction: true,
      data: { hosting: true }
    });
  } catch {}
}
async function clearHosting() {
  try {
    const reg = await self.registration.getNotifications({ tag: 'ewishare-hosting' });
    for (const n of reg) n.close();
  } catch {}
}

self.addEventListener('message', e => {
  const d = e.data || {};
  if (d.t === 'ewi-hosting') {
    if (d.on) e.waitUntil(showHosting(d.guests));
    else e.waitUntil(clearHosting());
  } else if (d.t === 'ewi-notification-action') {
    e.waitUntil(notificationAction(String(d.action || '')));
  } else if (d.t === 'ewi-notify') {
    e.waitUntil((async () => {
      try {
        await self.registration.showNotification(String(d.title || 'eWiShare'), {
          body: String(d.body || ''), tag: 'ewishare-event-' + Date.now(), icon: 'icons/icon-192.png'
        });
        setTimeout(clearEventNotifications, 8000);
      } catch {}
    })());
  }
});
async function clearEventNotifications() {
  try {
    const ns = await self.registration.getNotifications();
    for (const n of ns) if (String(n.tag || '').startsWith('ewishare-event-')) n.close();
  } catch {}
}

/* one implementation for both the notification action buttons and the
   message command {t:'ewi-notification-action', action} used by clients */
async function notificationAction(action) {
  {
    if (action === 'stop') {
      const cs = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      let sent = false;
      for (const c of cs) { try { c.postMessage({ t: 'ewi-stop-hosting' }); sent = true; } catch {} }
      await clearHosting();
      if (!sent) { try { await self.clients.openWindow('./?stop=1'); } catch {} }
      return;
    }
    const cs = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const c of cs) { if ('focus' in c) { try { await c.focus(); return; } catch {} } }
    try { await self.clients.openWindow('./'); } catch {}
  }
}
self.addEventListener('notificationclick', e => {
  const action = e.action;
  try { e.notification.close(); } catch {}
  e.waitUntil(notificationAction(action));
});
