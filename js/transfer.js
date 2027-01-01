/* eWiShare — transfer.js
   Chunked, disk-streamed transfers for files of any size (10GB+).
   - Sender reads File slices lazily and respects DataChannel backpressure.
   - Receiver writes straight to disk: File System Access API when the user
     picks a destination, otherwise private app storage (OPFS) — never a
     multi-GB Blob in memory. */

import { BulkCipher, LIMITS } from './crypto.js';

export const fmtBytes = n => {
  if (!Number.isFinite(n) || n < 0) n = 0;
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0; while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return (i === 0 ? n : n.toFixed(n < 10 ? 2 : 1)) + ' ' + u[i];
};
export const fmtSpeed = bps => fmtBytes(bps) + '/s';
export function fmtEta(sec) {
  if (!Number.isFinite(sec) || sec < 0) return '—';
  sec = Math.round(sec);
  if (sec < 60) return sec + 's';
  if (sec < 3600) return Math.floor(sec / 60) + 'm ' + (sec % 60) + 's';
  return Math.floor(sec / 3600) + 'h ' + Math.floor((sec % 3600) / 60) + 'm';
}

/* ---------------- disk sinks ---------------- */
export class DiskWriter {           // OPFS (private app storage)
  constructor() { this.bytes = 0; this.w = null; this.fh = null; }
  async open(dirName, fileName) {
    const root = await navigator.storage.getDirectory();
    const dir = await root.getDirectoryHandle(dirName, { create: true });
    this.fh = await dir.getFileHandle(fileName, { create: true });
    this.w = await this.fh.createWritable();
    return this;
  }
  async push(u8) { await this.w.write(u8); this.bytes += u8.length; }
  async close() { await this.w.close(); return this.fh.getFile(); }
  async abort() { try { await this.w.abort(); } catch {} }
  async remove() { try { await this.fh.remove(); } catch {} }
}

export class FsaWriter {            // user-chosen destination (Chrome / Edge)
  constructor(name, mime) { this.name = name; this.mime = mime; this.bytes = 0; }
  async open() {
    this.handle = await showSaveFilePicker({
      suggestedName: this.name.replace(/[\\/:*?"<>|]+/g, '_'),
      types: this.mime ? [{ description: 'File', accept: { [this.mime]: [] } }] : undefined
    });
    this.w = await this.handle.createWritable();
    return this;
  }
  async push(u8) { await this.w.write(u8); this.bytes += u8.length; }
  async close() { await this.w.close(); }
  async abort() { try { await this.w.abort(); } catch {} }
  async copyFrom(file, onprogress) {   // disk-to-disk export (no memory spike)
    const src = file.stream().getReader();
    let done = 0;
    for (;;) {
      const { done: d, value } = await src.read();
      if (d) break;
      await this.w.write(value); this.bytes += value.length; done += value.length;
      if (onprogress && file.size) onprogress(done / file.size);
    }
  }
}

export function blobSave(name, blob) {   // tiny fallback for browsers without FSA
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob); a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 30000);
}

/* ---------------- sender ---------------- */
export async function sendFile(link, file, { onprogress, signal, mime, name, waitAccept } = {}) {
  const fid = 'f' + crypto.randomUUID().replace(/-/g, '').slice(0, 20);
  const baseIv = BulkCipher.baseIv();
  const streamKey = link.registerStream(fid, baseIv);
  const chunk = link.chunk;
  const started = performance.now();
  let sent = 0, lastPct = -1, seq = 0;
  const nm = String(name || file.name || 'file').slice(0, LIMITS.fileName);
  const mm = String(mime || file.type || 'application/octet-stream').slice(0, LIMITS.mime);
  link.sendMetaNow({ t: 'file-offer', fid, name: nm, size: file.size, mime: mm, iv: Array.from(baseIv) });
  if (waitAccept) await waitAccept(fid);          // receiver must accept before any data flows
  else await new Promise(r => setTimeout(r, 60));
  for (let offset = 0; offset < file.size; offset += chunk) {
    if (signal && signal.aborted) throw new Error('cancelled');
    if (link.dead) throw new Error('link closed');
    const end = Math.min(offset + chunk, file.size);
    const buf = new Uint8Array(await file.slice(offset, end).arrayBuffer());
    await link.sendBulk(streamKey, seq++, offset, buf);
    sent = end;
    const pct = file.size ? Math.floor((sent / file.size) * 100) : 100;
    if (pct !== lastPct) {
      lastPct = pct;
      const sec = (performance.now() - started) / 1000;
      const bps = sent / Math.max(sec, 0.001);
      onprogress && onprogress({ pct, sent, bps, eta: bps ? (file.size - sent) / bps : Infinity });
    }
  }
  return fid;
}

/* ---------------- receiver ---------------- */
export class FileReceiver {
  constructor(link, offer, sink) {
    this.link = link; this.offer = offer; this.sink = sink;
    this.streamKey = link.registerStream(offer.fid, Uint8Array.from(offer.iv));
    this.received = 0; this.started = performance.now(); this.lastPct = -1;
    this.done = false;
    this.onprogress = () => {}; this.ondone = () => {}; this.onerror = () => {};
    this.q = Promise.resolve();
  }
  /* chunks are processed strictly one at a time: the ordering check must see
     the previous chunk's completed disk write, not a stale counter */
  chunk(offset, u8) {
    this.q = (this.q || Promise.resolve()).then(() => this._chunk(offset, u8));
    return this.q;
  }
  async _chunk(offset, u8) {
    if (this.done) return;
    try {
      if (offset !== this.received) throw new Error('out of order');
      await this.sink.push(u8);
      this.received += u8.length;
      const pct = this.offer.size ? Math.floor((this.received / this.offer.size) * 100) : 100;
      if (pct !== this.lastPct) {
        this.lastPct = pct;
        const sec = (performance.now() - this.started) / 1000;
        const bps = this.received / Math.max(sec, 0.001);
        this.onprogress({ pct, received: this.received, bps, eta: bps ? (this.offer.size - this.received) / bps : Infinity });
      }
      if (this.received >= this.offer.size) {
        this.done = true;
        const file = await this.sink.close();
        this.link.dropStream(this.offer.fid);
        this.ondone(file);
      }
    } catch (e) {
      this.done = true;
      try { await this.sink.abort(); } catch {}
      this.onerror(e);
    }
  }
  cancel() {
    if (this.done) return;
    this.done = true;
    try { this.sink.abort(); } catch {}
    this.link.sendMetaNow({ t: 'file-cancel', fid: this.offer.fid });
  }
}
