/* eWiShare — films.js
   Watch-while-hosting with a host-controlled download gate.

   HOST: publishes a film (poster + original quality), serves byte ranges
         straight from the file on demand. allowDl is OFF by default.
   GUEST: the player never needs the whole file. Chunks land in a private
         disk cache (OPFS) with a per-block bitmap manifest; the service worker
         answers the <video> element's HTTP Range requests from that cache and
         asks the page to fetch any missing range on demand. Result: playback
         starts within seconds, seeking works, memory stays flat, and nothing
         is written to the user's visible storage unless the host allows it. */

import { fnv1a, LIMITS } from './crypto.js';
import { DiskWriter, FsaWriter, fmtBytes } from './transfer.js';

export const BLOCK = 1 << 20;          // cache bitmap block: 1 MiB
export const CAPS = { name: 200, mime: 100, poster: 120 * 1024, id: 64 };
const REQ_WINDOW = 6;                 // outstanding range requests
const SUB = 8;                         // bulk chunks per request (seq = reqId * SUB + i)
const NEED_RUN = 48 * BLOCK;          // after a seek, keep pulling ~48 MiB before resuming normal order

export function mediaUrl(fid, size, mime) {
  return './__media/' + encodeURIComponent(fid) + '?s=' + size + '&m=' + encodeURIComponent(mime || 'video/mp4');
}
export function validFid(fid) { return typeof fid === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(fid); }
export function validMime(m) { return typeof m === 'string' && m.length <= CAPS.mime && /^(video|audio)\/[A-Za-z0-9.+-]+$/.test(m); }

/* =============================== HOST =============================== */
export class FilmHost {
  constructor(hub) {
    this.hub = hub;
    this.films = new Map();     // fid -> meta
    this.files = new Map();     // fid -> File
    this.ivs = new Map();       // fid -> baseIv
    this.viewers = new Map();   // fid -> Set(peerId)
    this.seq = new Map();       // peerId -> next seq (film streams)
    this.onchange = () => {};
    this.onviewers = () => {};
  }

  _fid() { return 'm' + crypto.randomUUID().replace(/-/g, '').slice(0, 20); }

  async add(file) {
    const fid = this._fid();
    const baseIv = crypto.getRandomValues(new Uint8Array(12));
    const meta = {
      t: 'film-add', fid,
      name: String(file.name || 'Film').slice(0, CAPS.name),
      size: file.size,
      mime: validMime(file.type) ? file.type : (/\.webm$/i.test(file.name) ? 'video/webm' : /\.(mkv|mp4|m4v|mov)$/i.test(file.name) ? 'video/mp4' : 'video/mp4'),
      allowDl: false,
      iv: Array.from(baseIv),
      poster: null, dur: 0
    };
    this.films.set(fid, meta); this.files.set(fid, file); this.ivs.set(fid, baseIv);
    this.viewers.set(fid, new Set());
    this.hub.broadcast(this._public(meta));
    this.onchange();
    probeMedia(file).then(info => {              // poster + duration (non-blocking)
      if (!this.films.has(fid)) return;
      meta.poster = info.poster; meta.dur = info.dur;
      this.hub.broadcast({ t: 'film-upd', fid, poster: meta.poster, dur: meta.dur });
      this.onchange();
    });
    return fid;
  }

  _public(meta) {
    return { t: 'film-add', fid: meta.fid, name: meta.name, size: meta.size, mime: meta.mime, allowDl: meta.allowDl, iv: meta.iv, poster: meta.poster, dur: meta.dur };
  }

  sendList(link) {
    for (const m of this.films.values()) link.sendMetaNow(this._public(m));
  }

  remove(fid, reason = 'removed') {
    if (!this.films.has(fid)) return;
    this.films.delete(fid); this.files.delete(fid); this.ivs.delete(fid); this.viewers.delete(fid);
    for (const l of this.hub.links.values()) l.dropStream(fid);
    this.hub.broadcast({ t: 'film-remove', fid, reason });
    this.onchange();
  }

  setAllowDl(fid, v) {
    const m = this.films.get(fid); if (!m) return;
    m.allowDl = !!v;
    this.hub.broadcast({ t: 'film-upd', fid, allowDl: m.allowDl });
    this.onchange();
  }

  viewersOf(fid) { return this.viewers.get(fid)?.size || 0; }

  /* control messages from guests */
  onMeta(link, obj) {
    if (obj.t === 'film-open' || obj.t === 'film-close') {
      const fid = validFid(obj.fid) ? obj.fid : null;
      const set = fid && this.viewers.get(fid);
      if (set) {
        obj.t === 'film-open' ? set.add(link.peerId) : set.delete(link.peerId);
        this.onviewers();
      }
      return;
    }
    if (obj.t === 'film-req') {
      const fid = validFid(obj.fid) ? obj.fid : null;
      const file = fid && this.files.get(fid);
      const start = Number(obj.start), len = Number(obj.len), seq = Number(obj.seq), cs = Number(obj.cs);
      if (!file || !Number.isInteger(start) || !Number.isInteger(len) || !Number.isInteger(seq) ||
          start < 0 || len <= 0 || len > SUB * BLOCK || seq < 0 || seq * SUB + SUB > 0xffffffff || start >= file.size) return;
      const chunk = Number.isInteger(cs) && cs >= 65536 && cs <= BLOCK ? cs : 131072;
      this._serve(link, fid, file, start, Math.min(len, file.size - start), seq, chunk);
    }
  }

  _serve(link, fid, file, start, len, seq, chunk) {
    const q = link._filmq = link._filmq || Promise.resolve();
    link._filmq = q.then(async () => {
      if (link.dead) return;
      const key = fnv1a(fid);
      if (!link.streams.has(key)) link.registerStream(fid, this.ivs.get(fid));
      try {
        for (let i = 0, off = start; off < start + len; i++, off += chunk) {
          if (link.dead) return;
          const part = new Uint8Array(await file.slice(off, Math.min(off + chunk, start + len)).arrayBuffer());
          await link.sendBulk(key, seq * SUB + i, off, part);   // unique IV per chunk
        }
      } catch { /* link dropped mid-serve */ }
    });
  }

  dropViewer(link) {
    for (const set of this.viewers.values()) set.delete(link.peerId);
    this.onviewers();
  }
}

/* poster (320x180 JPEG) + duration via a hidden video element */
export function probeMedia(file) {
  return new Promise(res => {
    const out = { poster: null, dur: 0 };
    let url = '';
    try {
      url = URL.createObjectURL(file);
      const v = document.createElement('video');
      v.muted = true; v.preload = 'metadata'; v.src = url;
      const finish = () => { setTimeout(() => { try { URL.revokeObjectURL(url); } catch {} }, 15000); res(out); };
      const t = setTimeout(finish, 8000);
      v.onerror = () => { clearTimeout(t); finish(); };
      v.onloadedmetadata = () => {
        out.dur = isFinite(v.duration) ? Math.round(v.duration) : 0;
        v.currentTime = Math.min(out.dur ? out.dur * 0.2 : 1, 60);
        v.onseeked = () => {
          try {
            const c = document.createElement('canvas');
            c.width = 320; c.height = 180;
            c.getContext('2d').drawImage(v, 0, 0, c.width, c.height);
            const d = c.toDataURL('image/jpeg', 0.7);
            if (d.length < CAPS.poster) out.poster = d;
          } catch {}
          clearTimeout(t); finish();
        };
      };
    } catch { finish(); }
  });
}

/* =============================== GUEST =============================== */
/* Chunk store: IndexedDB (shared by the page and the service worker).
   OPFS was not usable here: bytes written through an open writable stream are
   invisible to other contexts until close(), so the SW could never serve the
   video element a partially received film. IDB commits are visible at once. */
export const DB_NAME = 'ewiMedia';
let _dbp = null;
const dbp = () => _dbp || (_dbp = new Promise((res, rej) => {
  const r = indexedDB.open(DB_NAME, 1);
  r.onupgradeneeded = () => {
    const db = r.result;
    db.createObjectStore('chunks');
    db.createObjectStore('blocks');
    db.createObjectStore('meta');
  };
  r.onsuccess = () => res(r.result);
  r.onerror = () => { _dbp = null; rej(r.error); };
}).catch(e => { _dbp = null; throw e; }));
function tx(db, store, mode, fn) {
  return new Promise((res, rej) => {
    const t = db.transaction(store, mode);
    const r = fn(t.objectStore(store));
    t.oncomplete = () => res(r && r.result);
    t.onerror = () => rej(t.error);
    t.onabort = () => rej(t.error);
  });
}
export async function idbGet(store, key) { const db = await dbp(); return tx(db, store, 'readonly', s => s.get(key)); }
export async function idbPut(store, key, val) { const db = await dbp(); return tx(db, store, 'readwrite', s => s.put(val, key)); }
export async function idbDel(store, key) { const db = await dbp(); return tx(db, store, 'readwrite', s => s.delete(key)); }

export class MediaCache {
  constructor(fid, size) {
    this.fid = fid; this.size = size;
    this.blocks = Math.ceil(size / BLOCK);
    this.bits = new Uint8Array(Math.ceil(this.blocks / 8));   // completed blocks
    this.masks = new Uint32Array(this.blocks);                 // chunk arrival bits per block
    this.expectChunks = new Uint8Array(this.blocks);
    this.chunk = Math.min(131072, BLOCK);
    this.have = 0; this.received = 0;
    this.q = Promise.resolve();
    this.closed = false;
    this.db = null;
  }
  static async open(fid, size) {
    const c = new MediaCache(fid, size);
    c.db = await dbp();
    const meta = await tx(c.db, 'meta', 'readonly', s => s.get(fid));
    if (meta && meta.size === size && meta.chunk) {
      c.chunk = meta.chunk;
      // resume: completed blocks from a previous session
      const keys = await new Promise((res, rej) => {
        const t = c.db.transaction('blocks', 'readonly');
        const r = t.objectStore('blocks').getAllKeys(IDBKeyRange.bound([fid, 0], [fid, c.blocks]));
        t.oncomplete = () => res(r.result); t.onerror = () => rej(t.error);
      });
      for (const k of keys) { c.masks[k[1]] = 0xffffffff; c._setBit(k[1]); }
      c.have = keys.length; c.received = c.have * BLOCK;
      if (c.have === c.blocks) c._full = true;
    } else {
      await tx(c.db, 'meta', 'readwrite', s => s.put({ size, chunk: c.chunk }, fid));
    }
    const perBlock = BLOCK / c.chunk;
    c.expectChunks.fill(perBlock);
    if (c.blocks > 0) c.expectChunks[c.blocks - 1] = Math.ceil((size - (c.blocks - 1) * BLOCK) / c.chunk);
    return c;
  }
  _bit(b) { return (this.bits[b >> 3] & (1 << (b & 7))) !== 0; }
  has(offset) { const b = Math.floor(offset / BLOCK); return b >= this.blocks || this._bit(b); }
  runEnd(offset) {
    let b = Math.floor(offset / BLOCK);
    if (b >= this.blocks) return this.size;
    if (!this._bit(b)) return Math.max(offset, 0);
    while (b < this.blocks && this._bit(b)) b++;
    return Math.min(b * BLOCK, this.size);
  }
  get complete() { return this.have >= this.blocks; }
  get cachedBytes() { return Math.min(this.have * BLOCK, this.size); }

  setChunk(chunk) {
    chunk = Math.min(Math.max(1 << 16, chunk), BLOCK);
    if (this.received === 0 && chunk !== this.chunk) {
      this.chunk = chunk;
      const perBlock = BLOCK / chunk;
      this.expectChunks.fill(perBlock);
      if (this.blocks > 0) this.expectChunks[this.blocks - 1] = Math.ceil((this.size - (this.blocks - 1) * BLOCK) / chunk);
      return tx(this.db, 'meta', 'readwrite', s => s.put({ size: this.size, chunk }, this.fid));
    }
    return Promise.resolve();
  }
  async write(offset, u8) {
    if (this.closed) return;
    const b = Math.floor(offset / BLOCK);
    const ci = Math.floor((offset - b * BLOCK) / this.chunk);
    const bit = 1 << ci;
    const fresh = ci < 32 && !(this.masks[b] & bit);
    if (fresh) this.masks[b] |= bit;                 // claimed immediately; duplicates ignored
    const done = fresh && this.masks[b] === (this.expectChunks[b] >= 32 ? 0xffffffff : ((1 << this.expectChunks[b]) - 1) >>> 0);
    await new Promise((res, rej) => {
      const t = this.db.transaction(['chunks', 'blocks'], 'readwrite');
      const now = t.objectStore('chunks').put(u8, [this.fid, Math.floor(offset / this.chunk)]);
      if (done) t.objectStore('blocks').put(1, [this.fid, b]);
      t.oncomplete = () => res(now.result); t.onerror = () => rej(t.error); t.onabort = () => rej(t.error);
    });
    if (fresh) this.received += u8.length;
    if (done && !this._bit(b)) { this.have++; this._setBit(b); }
  }
  _setBit(b) { this.bits[b >> 3] |= 1 << (b & 7); }
  async close() { /* IndexedDB transactions commit on their own; nothing to flush */ }
  /* ---- static helpers shared with the service worker (same DB layout) ---- */
  static async readChunk(fid, idx) { return idbGet('chunks', [fid, idx]); }
  static async hasBlock(fid, b) { return !!(await idbGet('blocks', [fid, b])); }
  static async meta(fid) { return idbGet('meta', fid); }
  static async remove(fid) {
    const db = await dbp();
    await new Promise((res, rej) => {
      const t = db.transaction(['chunks', 'blocks'], 'readwrite');
      t.objectStore('chunks').delete(IDBKeyRange.bound([fid, 0], [fid, Infinity]));
      t.objectStore('blocks').delete(IDBKeyRange.bound([fid, 0], [fid, Infinity]));
      t.oncomplete = () => res(); t.onerror = () => rej(t.error);
    });
    await idbDel('meta', fid);
    return true;
  }
  static async clearAll() {
    try {
      const db = await dbp();
      await new Promise((res, rej) => {
        const t = db.transaction(['chunks', 'blocks', 'meta'], 'readwrite');
        t.objectStore('chunks').clear(); t.objectStore('blocks').clear(); t.objectStore('meta').clear();
        t.oncomplete = () => res(); t.onerror = () => rej(t.error);
      });
      return true;
    } catch { return false; }
  }
}

/* ---- range pump: pulls missing ranges from the host on demand ---- */
class RangePump {
  constructor(link, fid, cache, onstatus) {
    this.link = link; this.fid = fid; this.cache = cache;
    this.pos = 0; this.reqId = 0; this.inflight = new Map();
    this.active = true; this.paused = false; this.runUntil = -1;
    this.onstatus = onstatus || (() => {});
    this.chunk = Math.min(link.chunk, BLOCK);
    cache.setChunk(this.chunk);
    this.done = false;
  }
  start(offset = 0) { this.pos = this._align(offset); this.fill(); }
  _align(o) { return Math.max(0, Math.floor(o / this.chunk) * this.chunk); }
  need(offset) {
    if (!this.active || this.done || this.cache.has(offset)) return;
    const chunk = this.chunk;
    const lo = this.pos - REQ_WINDOW * chunk;          // already requested in the current window
    if (offset >= lo && offset < this.pos) return;
    for (const r of this.inflight.values()) if (offset >= r.start && offset < r.start + r.len) return;
    this.inflight.clear();
    this.pos = this._align(offset); this.runUntil = this.pos + NEED_RUN;
    this.fill();
  }
  /* first block (from 0) that is not complete yet */
  firstMissing() {
    for (let b = 0; b < this.cache.blocks; b++) if (!this.cache._bit(b)) return b * BLOCK;
    return this.cache.size;
  }
  fill() {
    if (!this.active || this.paused || this.done) return;
    // self-healing: reached the end with holes left -> wrap to the first missing block
    if (this.pos >= this.cache.size && !this.cache.complete && this.inflight.size < REQ_WINDOW) this.pos = this.firstMissing();
    while (this.inflight.size < REQ_WINDOW && this.pos < this.cache.size) {
      if (this.cache.has(this.pos)) {           // skip cached blocks
        this.pos = this.cache.runEnd(this.pos);
        if (this.pos >= this.cache.size) break;
        continue;
      }
      const start = this.pos, len = Math.min(this.chunk * SUB, this.cache.size - start);
      const id = this.reqId++;
      this.inflight.set(id, { start, len, left: len });
      this.link.sendMetaNow({ t: 'film-req', fid: this.fid, start, len, seq: id, cs: this.chunk });
      this.pos = start + len;
    }
    if (!this.inflight.size && this.cache.complete && !this.done) { this.done = true; this.onstatus('complete'); }
  }
  /* the player is waiting on a region: make sure the pump is not parked */
  kick() {
    if (this.done || !this.active) return;
    if (!this.inflight.size && !this.cache.complete) { this.pos = this.firstMissing(); this.fill(); }
  }
  deliver(seq, offset, u8) {
    const req = this.inflight.get(Math.floor(seq / SUB));
    if (req) { req.left -= u8.length; if (req.left <= 0) this.inflight.delete(Math.floor(seq / SUB)); }
    if (this.done && this.cache.complete) return;
    this.cache.write(offset, u8).then(() => this.fill()).catch(() => {});
    if (this.runUntil > 0 && offset >= this.runUntil) this.runUntil = -1;
  }
  pause() { this.paused = true; }
  resume() { this.paused = false; this.fill(); }
  stop() { this.active = false; this.inflight.clear(); }
}

export class FilmGuest {
  constructor(link) {
    this.link = link;
    this.films = new Map();
    this.watching = null;      // { fid, cache, pump, url, video }
    this.caches = new Map();   // fid -> MediaCache (shared by watch + save)
    this.pumps = new Map();    // streamKey -> RangePump
    this.ui = {
      onFilms: () => {}, onStatus: () => {}, onReady: () => {}, onClose: () => {}, onToast: () => {}, onCache: () => {}
    };
  }

  onMeta(obj) {
    if (obj.t === 'film-add') {
      if (!validFid(obj.fid) || typeof obj.size !== 'number' || !(obj.size > 0) || !Array.isArray(obj.iv) || obj.iv.length !== 12) return;
      this.films.set(obj.fid, {
        fid: obj.fid,
        name: String(obj.name || 'Film').slice(0, CAPS.name),
        size: Math.floor(Math.min(obj.size, Number.MAX_SAFE_INTEGER)),
        mime: validMime(obj.mime) ? obj.mime : 'video/mp4',
        allowDl: !!obj.allowDl,
        iv: obj.iv.map(n => n & 255),
        poster: (typeof obj.poster === 'string' && obj.poster.length < CAPS.poster && /^data:image\/jpeg;base64,/.test(obj.poster)) ? obj.poster : null,
        dur: Number(obj.dur) || 0
      });
      this.ui.onFilms();
    } else if (obj.t === 'film-remove') {
      const f = this.films.get(obj.fid);
      if (this.watching && this.watching.fid === obj.fid) this.stop('ended');
      this.films.delete(obj.fid);
      this.caches.delete(obj.fid); this.pumps.delete(fnv1a(obj.fid));
      MediaCache.remove(obj.fid).catch(() => {});                 // drop the private copy too
      try { localStorage.removeItem('ewipos:' + obj.fid); } catch {}
      this.ui.onFilms();
      this.ui.onToast(f ? `Host removed “${f.name}”` : 'Host removed a film');
    } else if (obj.t === 'film-upd') {
      const f = this.films.get(obj.fid);
      if (!f) return;
      if (typeof obj.allowDl === 'boolean' && obj.allowDl !== f.allowDl) {
        f.allowDl = obj.allowDl;
        this.ui.onToast(f.allowDl ? 'Host allowed downloads for this film' : 'Host disabled downloads for this film');
      }
      if (typeof obj.poster === 'string' && obj.poster.length < CAPS.poster && /^data:image\/jpeg;base64,/.test(obj.poster)) f.poster = obj.poster;
      if (Number(obj.dur) > 0) f.dur = Number(obj.dur);
      this.ui.onFilms();
    }
  }

  /* bulk dispatch from the app: whichever pump owns this film stream */
  onBulk(streamKey, seq, offset, u8) {
    const p = this.pumps.get(streamKey);
    if (p) p.deliver(seq, offset, u8);
  }

  async watch(fid, video) {
    const meta = this.films.get(fid);
    if (!meta) return;
    this.stop('switch');
    const link = this.link;
    link.sendMetaNow({ t: 'film-open', fid });
    const w = { fid, fidKey: fnv1a(fid), meta, video, cache: null, pump: null, url: '' };
    this.watching = w;
    this.ui.onStatus('Opening…');
    try {
      link.registerStream(fid, Uint8Array.from(meta.iv));
      w.cache = this.caches.get(fid) || await MediaCache.open(fid, meta.size);
      this.caches.set(fid, w.cache);
      w.pump = this.pumps.get(w.fidKey) || new RangePump(link, fid, w.cache, s => this.ui.onStatus(s === 'complete' ? 'Cached' : ''));
      this.pumps.set(w.fidKey, w.pump);
      w.pump.start(0);
      w.url = mediaUrl(fid, meta.size, meta.mime);
      video.src = w.url;
      const p = video.play();                      // started from the Watch tap
      if (p && p.catch) p.catch(() => {});
      this.ui.onCache(w.cache.cachedBytes, meta.size);
      this.ui.onReady(meta);
      // cache progress ticker
      w.ticker = setInterval(() => {
        if (this.watching !== w) return;
        this.ui.onCache(w.cache.cachedBytes, meta.size);
        if (w.cache.complete) { clearInterval(w.ticker); this.ui.onStatus('Fully cached'); }
      }, 500);
    } catch (e) {
      this.ui.onStatus('Playback failed: ' + (e.message || e));
      this.ui.onToast('Playback failed');
      this.stop('error');
    }
  }

  /* service worker asks for a range that is not cached yet */
  needRange(fid, offset) {
    const w = this.watching;
    if (w && w.fid === fid && w.pump) w.pump.need(offset);
  }

  stop(reason = 'closed') {
    const w = this.watching;
    if (!w) return;
    this.watching = null;
    if (w.ticker) clearInterval(w.ticker);
    if (w.pump && this._saving !== w.pump) { try { w.pump.stop(); } catch {} this.pumps.delete(w.fidKey); }
    try { if (w.video) { w.video.pause(); w.video.removeAttribute('src'); w.video.load(); } } catch {}
    this.link.sendMetaNow({ t: 'film-close', fid: w.fid });
    this.ui.onClose(reason);
  }

  /* ---- save a copy: only when the host allows it ---- */
  async saveCopy(fid, onProgress) {
    const meta = this.films.get(fid);
    if (!meta || !meta.allowDl) { this.ui.onToast('The host has not allowed downloads'); return false; }
    const writer = await new FsaWriter(meta.name, meta.mime).open();   // user gesture
    const cache = this.caches.get(fid) || await MediaCache.open(fid, meta.size);
    this.caches.set(fid, cache);
    this.link.registerStream(fid, Uint8Array.from(meta.iv));
    const key = fnv1a(fid);
    let pump = this.pumps.get(key), created = false;
    if (!cache.complete) {
      if (!pump) { pump = new RangePump(this.link, fid, cache); this.pumps.set(key, pump); created = true; pump.start(0); }
      else pump.fill();
      this._saving = pump;
      const started = performance.now();
      let lastPct = -1;
      try {
        await new Promise((resolve, reject) => {
          const iv = setInterval(() => {
            if (cache.complete) { clearInterval(iv); resolve(); return; }
            if (this.link.dead) { clearInterval(iv); reject(new Error('Connection lost')); return; }
            const pct = Math.floor((cache.cachedBytes / meta.size) * 100);
            if (pct !== lastPct) {
              lastPct = pct;
              const sec = (performance.now() - started) / 1000;
              const bps = cache.cachedBytes / Math.max(sec, 0.001);
              onProgress({ pct, bps, eta: bps ? (meta.size - cache.cachedBytes) / bps : Infinity, stage: 'fetch' });
            }
          }, 400);
          this._saveWait = { iv, resolve, reject };
        });
      } finally {
        if (created) { pump.stop(); this.pumps.delete(key); }
        this._saving = null; this._saveWait = null;
      }
    }
    // export the cached chunks to the user's chosen location (disk to disk)
    onProgress({ pct: 0, stage: 'write' });
    const total = Math.ceil(meta.size / cache.chunk);
    for (let i = 0; i < total; i++) {
      const buf = await idbGet('chunks', [fid, i]);
      if (!buf) throw new Error('missing chunk');
      await writer.push(new Uint8Array(buf));
      if (i % 32 === 0) onProgress({ pct: Math.floor(i / total * 100), stage: 'write' });
    }
    await writer.close();
    onProgress({ pct: 100, stage: 'done' });
    this.ui.onToast('Saved to your device');
    return true;
  }

  cancelSave() {
    if (this._saveWait) { clearInterval(this._saveWait.iv); this._saveWait.reject(new Error('cancelled')); this._saveWait = null; }
  }
}
