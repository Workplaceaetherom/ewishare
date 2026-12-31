/* eWiShare — transfer.js
   Bounded-memory chunked transfer engine (files + films, 10GB+ safe):
   - Sender: file.slice() reads of `chunk` bytes, encrypted frame per chunk,
     backpressure via RTCDataChannel.bufferedAmount (pause above HIGH, resume below LOW).
   - Receivers: OPFS disk writer (private cache / film playback), FSA disk writer
     (user-visible save) or memory blob (small files / old browsers). */

import { sealFrame, MAGIC_META, MAGIC_BULK, fnv1a } from './crypto.js';

export const DEFAULT_CHUNK = 131072; // 128KB — safe SCTP message size cross-browser

/* ---------------- bulk frame plaintext = [u32 fid][u32 seq][f64 offsetBE][payload] -------- */
const SUB_HDR = 16;
export function packBulkPlain(fid, seq, offset, payload) {
  const plain = new Uint8Array(SUB_HDR + payload.length);
  const dv = new DataView(plain.buffer);
  dv.setUint32(0, fid >>> 0);
  dv.setUint32(4, seq >>> 0);
  dv.setFloat64(8, offset);
  plain.set(payload, SUB_HDR);
  return plain;
}
export function unpackBulkPlain(pt) {
  if (pt.length < SUB_HDR) return null;
  const dv = new DataView(pt.buffer, pt.byteOffset, pt.byteLength);
  return { fid: dv.getUint32(0) >>> 0, seq: dv.getUint32(4) >>> 0, offset: dv.getFloat64(8), payload: pt.subarray(SUB_HDR) };
}

/* ---------------- sender ------------------------------------------------------------------ */
export class FileSender {
  constructor(link, file, fidStr, opts = {}) {
    this.link = link;
    this.file = file;
    this.fid = fnv1a(fidStr);
    this.fidStr = fidStr;
    this.chunk = opts.chunk || DEFAULT_CHUNK;
    this.onProgress = opts.onProgress || (() => {});
    this.onDone = opts.onDone || (() => {});
    this.onError = opts.onError || (() => {});
    this.aborted = false;
    this.startedAt = 0;
    this.name = fidStr;
  }
  abort() { this.aborted = true; }
  async run() {
    this.startedAt = performance.now();
    const size = this.file.size;
    let off = 0, seq = 0, lastPct = -1;
    try {
      while (off < size && !this.aborted) {
        if (this.link.dead) throw new Error('link closed');
        const len = Math.min(this.chunk, size - off);
        const buf = new Uint8Array(await this.file.slice(off, off + len).arrayBuffer());
        await this.link.sendBulk(this.fid, seq, off, buf);
        off += len; seq++;
        if (this.link.dead) throw new Error('link closed');
        const pct = size ? Math.floor((off / size) * 100) : 100;
        if (pct !== lastPct) {
          lastPct = pct;
          const secs = (performance.now() - this.startedAt) / 1000;
          const bps = off / Math.max(secs, 0.001);
          this.onProgress(pct, off, size, bps, secs);
        }
      }
      if (this.aborted) { console.log('[fs-abort]'); this.link.sendMeta({ t: 'xfer-abort', fid: this.fidStr }); return; }
      console.log('[fs-end]', off, 'of', this.file.size);
      this.link.sendMeta({ t: 'xfer-end', fid: this.fidStr, bytes: off });
      this.onDone(off);
    } catch (e) { this.onError(String(e && e.message || e)); }
  }
}

/* ---------------- receivers ---------------------------------------------------------------- */
export class MemCollector {
  constructor() { this.chunks = []; this.bytes = 0; this.kind = 'mem'; }
  async push(u8) { this.chunks.push(u8); this.bytes += u8.length; }
  async close() { return new Blob(this.chunks); }
  async remove() { this.chunks = []; }
}

export class DiskWriter { // OPFS — private cache (never a user-visible download)
  constructor() { this.kind = 'opfs'; this.bytes = 0; }
  async open(dirName, fileName) {
    const root = await navigator.storage.getDirectory();
    const dir = await root.getDirectoryHandle(dirName, { create: true });
    this.fh = await dir.getFileHandle(fileName, { create: true });
    this.w = await this.fh.createWritable();
    this.dir = dir;
    return this;
  }
  async push(u8) { await this.w.write(u8); this.bytes += u8.length; }
  async close() {
    if (this.w) { await this.w.close(); this.w = null; }
    return this.fh.getFile(); // File backed by OPFS on disk
  }
  async remove() {
    try { if (this.w) { await this.w.abort?.() ?? await this.w.close(); this.w = null; } } catch {}
    try { if (this.fh) { await this.fh.remove(); } } catch {}
  }
}

export class FsaWriter { // File System Access save picker — streams straight to disk
  constructor(suggestedName, mime) { this.kind = 'fsa'; this.suggestedName = suggestedName; this.mime = mime || 'application/octet-stream'; this.bytes = 0; }
  async open() {
    this.h = await window.showSaveFilePicker({ suggestedName: this.suggestedName });
    this.w = await this.h.createWritable();
    return this;
  }
  async push(u8) { await this.w.write(u8); this.bytes += u8.length; }
  async close() { if (this.w) { await this.w.close(); this.w = null; } return this.h; }
  async remove() { try { if (this.w) await this.w.abort(); } catch {} }
}

/* pretty helpers */
export function fmtBytes(n) {
  if (!Number.isFinite(n)) return '—';
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return n.toFixed(n >= 100 || i === 0 ? 0 : 1) + ' ' + u[i];
}
export function fmtSpeed(bps) {
  if (!Number.isFinite(bps) || bps <= 0) return '—';
  return fmtBytes(bps) + '/s';
}
export function fmtEta(secs) {
  if (!Number.isFinite(secs) || secs <= 0) return '—';
  if (secs > 3600) return Math.floor(secs / 3600) + 'h ' + Math.floor((secs % 3600) / 60) + 'm';
  if (secs > 60) return Math.floor(secs / 60) + 'm ' + Math.floor(secs % 60) + 's';
  return Math.max(1, Math.floor(secs)) + 's';
}
