/* eWiShare — films.js
   Host side: "Host a Film" — publish films (with generated poster), serve ranged chunks
   to every guest, control downloads, end screenings.
   Guest side: poster gallery + locked 16:9 streaming player.
     - WebM/MKV  → true on-demand MSE streaming (memory-bounded, starts instantly)
     - MP4/MOV/… → private disk cache (OPFS) then native playback (10GB+ safe)
   Watch works even when downloads are disallowed; "Save a copy" only when the host allows it. */

import { fnv1a } from './crypto.js';
import { DiskWriter, FsaWriter, fmtBytes, fmtSpeed } from './transfer.js';

const CAPS = { name: 200, mime: 100, poster: 120000, id: 64 };
const MSE_AHEAD_SEC = 90;      // keep at most ~90s buffered ahead
const TRIM_BEHIND_SEC = 20;
const PUMP_WINDOW = 4;         // outstanding chunk requests

export function isStreamable(mime) { return /webm|matroska/i.test(mime || ''); }

/* Sniff real codecs from the leading EBML bytes (CodecID elements like V_VP8 / A_OPUS)
   so the SourceBuffer is created with the right mime for THIS file. */
export function sniffWebmCodecs(u8) {
  try {
    let ascii = '';
    const n = Math.min(u8.length, 131072);
    for (let i = 0; i < n; i++) ascii += String.fromCharCode(u8[i]);
    const v = /V_VP9/.test(ascii) ? 'vp9' : /V_VP8/.test(ascii) ? 'vp8' : /V_AV1/.test(ascii) ? 'av1' : null;
    const a = /A_OPUS/.test(ascii) ? 'opus' : /A_VORBIS/.test(ascii) ? 'vorbis' : null;
    if (!v && !a) return null;
    return [v, a].filter(Boolean).join(', ');
  } catch { return null; }
}

/* ============================ Host ============================ */
export class FilmHost {
  constructor(hub) {
    this.hub = hub;
    this.films = new Map();        // fid -> meta
    this.files = new Map();        // fid -> File
    this.viewers = new Map();       // fid -> Set(peerId)
    this.onfilms = () => {};
    this.hub.onAppMeta = (link, obj) => this._onMeta(link, obj);
    this.hub.onLeft = (link) => this._dropViewer(link);
  }

  _fid(name, size) { return fnv1a(name).toString(36) + '-' + size.toString(36) + '-' + Math.random().toString(36).slice(2, 7); }

  async add(file) {
    const fid = this._fid(file.name, file.size);
    const meta = {
      t: 'film-add', fid,
      name: file.name.slice(0, CAPS.name), size: file.size,
      mime: (file.type || 'video/mp4').slice(0, CAPS.mime),
      allowDl: true, poster: null
    };
    meta.poster = await makePoster(file);
    this.films.set(fid, meta);
    this.files.set(fid, file);
    this.viewers.set(fid, new Set());
    this.hub.broadcast({ t: 'film-add', fid, name: meta.name, size: meta.size, mime: meta.mime, allowDl: meta.allowDl, poster: meta.poster, dur: meta.dur || null });
    this.onfilms();
    return fid;
  }

  remove(fid, reason) {
    if (!this.films.has(fid)) return;
    this.films.delete(fid); this.files.delete(fid); this.viewers.delete(fid);
    this.hub.broadcast({ t: 'film-remove', fid, reason: reason || '' });
    this.onfilms();
  }

  setAllowDl(fid, v) {
    const f = this.films.get(fid); if (!f) return;
    f.allowDl = !!v;
    this.hub.broadcast({ t: 'film-upd', fid, allowDl: f.allowDl });
    this.onfilms();
  }

  _dropViewer(link) {
    for (const set of this.viewers.values()) set.delete(link.peerId);
    this.onfilms();
  }

  _onMeta(link, obj) {
    const serial = link._serve = link._serve || Promise.resolve();
    if (obj.t === 'film-open' || obj.t === 'film-close') {
      const fid = String(obj.fid || '').slice(0, CAPS.id);
      const set = this.viewers.get(fid);
      if (set) {
        if (obj.t === 'film-open') set.add(link.peerId);
        else set.delete(link.peerId);
        this.onfilms();
      }
      return;
    }
    if (obj.t === 'film-req') {
      link._serve = serial.then(async () => {
        const fid = String(obj.fid || '').slice(0, CAPS.id);
        const file = this.files.get(fid);
        if (!file || !Number.isFinite(obj.start) || !Number.isFinite(obj.len)) return;
        const start = Math.max(0, Math.floor(obj.start));
        const len = Math.max(1, Math.min(Math.floor(obj.len), 1024 * 1024));
        if (start >= file.size) return;
        const end = Math.min(start + len, file.size);
        try {
          const buf = new Uint8Array(await file.slice(start, end).arrayBuffer());
          const seq = Math.max(0, Math.floor(obj.seq || 0));
          await link.sendBulk(fnv1a(fid), seq, start, buf);
        } catch { /* link dropped mid-serve */ }
      });
    }
  }
}

export async function makePoster(file) {
  try {
    const url = URL.createObjectURL(file);
    const v = document.createElement('video');
    v.preload = 'metadata'; v.muted = true; v.src = url;
    await new Promise((res, rej) => {
      v.onloadedmetadata = () => res();
      v.onerror = () => rej(new Error('decode'));
      setTimeout(rej, 5000);
    });
    const t = Math.min(isFinite(v.duration) && v.duration > 0 ? v.duration * 0.25 : 3, 60);
    v.currentTime = t;
    await new Promise((res, rej) => {
      v.onseeked = () => res();
      v.onerror = () => rej(new Error('decode'));
      setTimeout(rej, 5000);
    });
    const c = document.createElement('canvas');
    c.width = 480; c.height = 270;
    c.getContext('2d').drawImage(v, 0, 0, c.width, c.height);
    URL.revokeObjectURL(url);
    const data = c.toDataURL('image/jpeg', 0.72);
    return /^data:image\/jpeg;base64,/.test(data) && data.length < CAPS.poster ? data : null;
  } catch { return null; }
}

/* ============================ Guest ============================ */
export class FilmGuest {
  constructor(link) {
    this.link = link;
    this.films = new Map();   // fid -> meta
    this.watching = null;     // { fid, mode, pump, ... }
    this.ui = {
      onFilmsChanged: () => {},
      onPlayerOpen: () => {}, onPlayerClose: () => {},
      onStatus: () => {}, onProgress: () => {}, onReady: () => {},
      onToast: () => {}
    };
    this.link.onmeta = obj => this._onMeta(obj);
    this.link.onbulk = (fid, seq, offset, u8) => this._onBulk(fid, seq, offset, u8);
  }

  _onMeta(obj) {
    const t = obj.t;
    if (t === 'film-add') {
      const fid = String(obj.fid || '').slice(0, CAPS.id);
      if (!fid || typeof obj.size !== 'number') return;
      this.films.set(fid, {
        fid, name: String(obj.name || 'Film').slice(0, CAPS.name),
        size: Math.max(0, Math.min(obj.size, Number.MAX_SAFE_INTEGER)),
        mime: String(obj.mime || 'video/mp4').slice(0, CAPS.mime),
        allowDl: !!obj.allowDl,
        poster: (typeof obj.poster === 'string' && obj.poster.length < CAPS.poster && /^data:image\/jpeg;base64,/.test(obj.poster)) ? obj.poster : null
      });
      this.ui.onFilmsChanged();
    } else if (t === 'film-remove') {
      const fid = String(obj.fid || '').slice(0, CAPS.id);
      const f = this.films.get(fid);
      if (this.watching && this.watching.fid === fid) this.stopWatch('ended');
      this.films.delete(fid);
      this.ui.onFilmsChanged();
      this.ui.onToast(f ? `Host ended “${f.name}”` : 'Host ended a screening');
    } else if (t === 'film-upd') {
      const fid = String(obj.fid || '').slice(0, CAPS.id);
      const f = this.films.get(fid);
      if (f) { f.allowDl = !!obj.allowDl; this.ui.onFilmsChanged(); }
    } else if (t === 'bye' || t === 'peer-left') {
      // handled by app
    }
  }

  _onBulk(fid, seq, offset, u8) {
    const w = this.watching;
    if (w && w.fidHash === fid && w.pump) w.pump.deliver(seq, offset, u8);
  }

  /* ---- chunk pump: windowed ranged requests over the peer link ---- */
  _makePump(fid, offset0, chunk, onChunk, onDone, onError) {
    const self = this;
    const fhash = fnv1a(fid);
    const st = { offset: offset0, seq: 0, outstanding: 0, done: false, aborted: false, size: 0 };
    const pump = {
      st, fidHash: fhash,
      setOffset(o) { st.offset = o; st.seq = 0; st.outstanding = 0; st.done = false; },
      abort() { st.aborted = true; },
      pause() { st.paused = true; },
      resume() { st.paused = false; fill(); },
      fill() { fill(); },
      deliver(seq, offset, u8) {
        if (st.aborted || st.done) return;
        st.outstanding--;
        st.size = Math.max(st.size, offset + u8.length);
        try { onChunk(u8, offset, st.size); } catch (e) { onError(String(e)); return; }
        st.offset = offset + u8.length;
        st.seq = seq + 1;
        if (st.offset >= st.total) { st.done = true; onDone(); return; }
        fill();
      },
      set total(v) { st.total = v; },
      get total() { return st.total; }
    };
    function fill() {
      if (st.aborted || st.done || st.paused || st.outstanding >= PUMP_WINDOW) return;
      if (!self.link || self.link.dead) { onError('link closed'); return; }
      const start = st.offset + st.outstanding * chunk;
      if (start >= st.total) return;
      const len = Math.min(chunk, st.total - start);
      st.outstanding++;
      const seq = st.seq + st.outstanding - 1;
      const startSnapshot = start;
      self.link.sendMeta({ t: 'film-req', fid, start: startSnapshot, len, seq })
        .catch(() => onError('link closed'));
      // allow window fill beyond first request
      if (st.outstanding < PUMP_WINDOW && start + len < st.total) fill();
    }
    pump.deliver = pump.deliver.bind(pump);
    return pump;
  }

  async cachedFile(fid) { // fully cached in OPFS?
    try {
      const root = await navigator.storage.getDirectory();
      const dir = await root.getDirectoryHandle('filmcache', { create: false });
      const fh = await dir.getFileHandle(fid + '.bin');
      const f = await fh.getFile();
      const meta = this.films.get(fid);
      if (meta && f.size === meta.size) return f;
    } catch {}
    return null;
  }

  /* ---- WATCH ---- */
  async watch(fid, video) {
    const meta = this.films.get(fid);
    if (!meta) return;
    this.stopWatch('switch');
    const already = await this.cachedFile(fid);
    this.link.sendMetaNow({ t: 'film-open', fid });
    const w = { fid, fidHash: fnv1a(fid), meta, video, mode: null, pump: null, url: null };
    this.watching = w;
    this.ui.onPlayerOpen(meta);
    try {
      if (already) {
        w.mode = 'cached';
        w.url = URL.createObjectURL(already);
        video.src = w.url;
        this.ui.onStatus('');
        this.ui.onReady(w.url);
        return;
      }
      if (isStreamable(meta.mime)) {
        try { await this._watchMSE(w); return; }
        catch (e) { if (String(e).includes('no MSE')) throw e; /* fall back to cache */ }
      }
      await this._watchCache(w);
    } catch (e) {
      this.ui.onStatus(String(e.message || e));
      this.ui.onToast('Playback failed: ' + (e.message || e));
      this.stopWatch('error');
    }
  }

  async _watchMSE(w) {
    const video = w.video, meta = w.meta, fid = w.fid;
    const ms = new MediaSource();
    w.ms = ms;
    w.url = URL.createObjectURL(ms);
    video.src = w.url;
    await new Promise((res, rej) => {
      ms.addEventListener('sourceopen', res, { once: true });
      ms.addEventListener('error', () => rej(new Error('media source error')), { once: true });
      setTimeout(res, 8000);
    });
    if (ms.readyState !== 'open') throw new Error('no MSE');
    const self = this;
    let sb = null;
    let appendQ = [], appending = false, lastPct = -1;

    function drain() {
      if (appending || !sb || !appendQ.length) return;
      appending = true;
      const u8 = appendQ.shift();
      try { sb.appendBuffer(u8); }
      catch (e) {
        appending = false;
        try { if (sb.buffered.length) { setTimeout(drain, 60); return; } } catch {}
        self.ui.onToast('Stream ended');
        return;
      }
      sb.addEventListener('updateend', function upd() {
        sb.removeEventListener('updateend', upd);
        appending = false;
        trimBehind();
        try {
          if (sb.buffered.length && video.duration) {
            const pct = Math.min(100, Math.floor((sb.buffered.end(sb.buffered.length - 1) / video.duration) * 100));
            if (pct !== lastPct) { lastPct = pct; self.ui.onProgress(Math.min(pct, 99), 0, 'buffered'); }
          }
        } catch {}
        throttle();
        drain();
      });
    }
    function trimBehind() {
      try {
        if (!sb || !sb.buffered.length || !video.currentTime) return;
        const b = sb.buffered;
        for (let i = 0; i < b.length; i++) {
          if (b.end(i) < video.currentTime - TRIM_BEHIND_SEC) {
            sb.remove(b.start(i), b.end(i));
            return;
          }
        }
      } catch {}
    }
    function throttle() {
      try {
        if (!sb || !sb.buffered.length) return;
        const ahead = sb.buffered.end(sb.buffered.length - 1) - video.currentTime;
        if (ahead > MSE_AHEAD_SEC) w.pump && w.pump.pause();
      } catch {}
    }

    const pump = this._makePump(fid, 0, this.link.chunk || 131072,
      (u8) => {
        // first chunk: sniff real codecs from EBML CodecIDs, then build the SourceBuffer
        if (!sb) {
          const codecs = sniffWebmCodecs(u8);
          for (const m of (codecs ? [`video/webm; codecs="${codecs}"`] : []).concat(['video/webm; codecs="vp8, vorbis"', 'video/webm; codecs="vp9, opus"', 'video/webm'])) {
            try { sb = ms.addSourceBuffer(m); break; } catch {}
          }
          if (!sb) throw new Error('no MSE codec support');
          w.sb = sb;
        }
        appendQ.push(u8);
        drain();
      },
      () => { /* stream complete */ },
      (e) => { this.ui.onToast('Stream error: ' + e); });
    pump.total = meta.size;
    w.pump = pump;

    video.addEventListener('timeupdate', () => {
      if (self.watching !== w || !w.pump) return;
      try {
        if (w.sb && w.sb.buffered.length) {
          const ahead = w.sb.buffered.end(w.sb.buffered.length - 1) - video.currentTime;
          if (ahead < MSE_AHEAD_SEC * 0.6) w.pump.resume();
        }
      } catch {}
    });
    video.addEventListener('seeking', () => {
      if (self.watching !== w || !w.pump || !video.duration) return;
      const approx = Math.floor((video.currentTime / video.duration) * meta.size);
      w.pump.abort();
      appendQ = [];
      setTimeout(() => {
        try { if (sb && sb.updating) sb.abort(); } catch {}
        try { if (sb && sb.buffered.length) sb.remove(0, sb.buffered.end(sb.buffered.length - 1)); } catch {}
        w.pump.setOffset(approx);
        w.pump.fill();
      }, 60);
    });
    pump.fill();
  }

  async _watchCache(w) {
    const video = w.video, meta = w.meta, fid = w.fid;
    w.mode = 'cache';
    const chunk = this.link.chunk || 131072;
    const started = performance.now();
    const dw = await new DiskWriter().open('filmcache', fid + '.bin');
    w.diskWriter = dw;
    this.ui.onStatus(`Caching for playback — ${fmtBytes(meta.size)}`);
    let lastPct = -1;
    const pump = this._makePump(fid, 0, chunk, (u8) => {
      dw.push(u8);
      const pct = Math.floor((dw.bytes / meta.size) * 100);
      if (pct !== lastPct) {
        lastPct = pct;
        const bps = dw.bytes / Math.max((performance.now() - started) / 1000, 0.001);
        this.ui.onProgress(pct, bps, 'caching');
      }
    }, async () => {
      const file = await dw.close();
      w.url = URL.createObjectURL(file);
      video.src = w.url;
      this.ui.onStatus('');
      this.ui.onProgress(100, 0, 'caching');
      this.ui.onReady(w.url);
    }, (e) => { this.ui.onToast('Stream error: ' + e); });
    pump.total = meta.size;
    w.pump = pump;
    pump.fill();
  }

  stopWatch(reason) {
    const w = this.watching;
    if (!w) return;
    this.watching = null;
    try { w.pump && w.pump.abort(); } catch {}
    if (w.mode === 'cache' && reason !== 'keep') {
      // leave cache for instant re-watch; caller may clear explicitly
    }
    try { if (w.video) { w.video.pause(); w.video.removeAttribute('src'); w.video.load(); } } catch {}
    if (w.url) { try { URL.revokeObjectURL(w.url); } catch {} }
    try { if (w.sb) { w.sb.abort && w.sb.abort(); } } catch {}
    try { if (w.ms) w.ms.endOfStream(); } catch {}
    this.ui.onPlayerClose();
    this.link.sendMetaNow({ t: 'film-close', fid: w.fid });
  }

  async clearCaches() {
    try {
      const root = await navigator.storage.getDirectory();
      const dir = await root.getDirectoryHandle('filmcache', { create: false });
      for await (const name of dir.keys()) await dir.removeEntry(name);
      return true;
    } catch { return false; }
  }

  /* ---- SAVE A COPY (host permission required) ---- */
  async saveCopy(fid, onProgress) {
    const meta = this.films.get(fid);
    if (!meta || !meta.allowDl) { this.ui.onToast('The host has not allowed downloads for this film'); return; }
    const cached = await this.cachedFile(fid);
    if (cached) { // fast local copy from private cache
      const w = await new FsaWriter(meta.name, meta.mime).open();
      const src = cached.stream ? cached.stream() : null;
      if (src) {
        const reader = src.getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          await w.push(value);
        }
      }
      await w.close();
      onProgress(100, 0, 'saved');
      this.ui.onToast('Saved');
      return;
    }
    // stream straight from host to disk
    const fw = await new FsaWriter(meta.name, meta.mime).open();
    const chunk = this.link.chunk || 131072;
    const started = performance.now();
    let lastPct = -1;
    const pump = this._makePump(fid, 0, chunk, (u8) => {
      fw.push(u8);
      const pct = Math.floor((fw.bytes / meta.size) * 100);
      if (pct !== lastPct) {
        lastPct = pct;
        const bps = fw.bytes / Math.max((performance.now() - started) / 1000, 0.001);
        onProgress(pct, bps, 'saving');
      }
    }, async () => {
      await fw.close();
      onProgress(100, 0, 'saved');
      this.ui.onToast('Saved');
    }, (e) => { this.ui.onToast('Save failed: ' + e); fw.remove(); });
    pump.total = meta.size;
    pump.fill();
  }
}
