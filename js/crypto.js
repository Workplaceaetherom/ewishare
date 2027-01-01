/* eWiShare — crypto.js
   All traffic is end-to-end encrypted with AES-256-GCM.
   - Every session link gets its own random 256-bit key (inside the invite).
   - HKDF-SHA256 derives separate keys for control messages and bulk chunks.
   - Bulk chunks use a per-stream random 96-bit base IV whose last 32 bits are
     replaced with the chunk sequence number — a unique IV for every chunk of a
     10GB+ transfer, never reused. */

export const enc = new TextEncoder();
export const dec = new TextDecoder();

export function randomBytes(n) {
  const u8 = new Uint8Array(n);
  crypto.getRandomValues(u8);
  return u8;
}

/* ---- base64 (URL-safe, no padding) ---- */
export function b64(u8) {
  let s = '';
  for (let i = 0; i < u8.length; i++) s += String.fromCharCode(u8[i]);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
export function unb64(s) {
  s = String(s || '').replace(/-/g, '+').replace(/_/g, '/');
  while (s.length % 4) s += '=';
  const bin = atob(s);
  const u8 = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
  return u8;
}

/* ---- FNV-1a 32-bit: compact stream key for bulk frames ---- */
export function fnv1a(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

/* ---- HKDF: one random link key -> meta key + bulk key ---- */
export async function deriveLinkKeys(rawKey) {
  const base = await crypto.subtle.importKey('raw', rawKey, 'HKDF', false, ['deriveKey']);
  const mk = (info) => crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: enc.encode('eWiShare-v1'), info: enc.encode(info) },
    base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  return { metaKey: await mk('meta'), bulkKey: await mk('bulk') };
}

/* ---- control messages: fresh random IV per message ---- */
export class MetaCipher {
  constructor(key) { this.key = key; }
  async encrypt(obj) {
    const iv = randomBytes(12);
    const ct = new Uint8Array(await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv }, this.key, enc.encode(JSON.stringify(obj))));
    const out = new Uint8Array(12 + ct.length);
    out.set(iv, 0); out.set(ct, 12);
    return out;
  }
  async decrypt(u8) {
    if (u8.length < 13) throw new Error('short');
    const pt = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: u8.slice(0, 12) }, this.key, u8.slice(12));
    return JSON.parse(dec.decode(pt));
  }
}

/* ---- bulk chunks: counter IV = base(8 random bytes) || seq(4 bytes BE) ---- */
export class BulkCipher {
  constructor(key) { this.key = key; }
  static baseIv() { return randomBytes(12); }
  static iv(baseIv, seq) {
    const iv = new Uint8Array(12);
    iv.set(baseIv.subarray(0, 8), 0);
    const s = seq >>> 0;
    iv[8] = (s >>> 24) & 255; iv[9] = (s >>> 16) & 255; iv[10] = (s >>> 8) & 255; iv[11] = s & 255;
    return iv;
  }
  /* plaintext layout: [offset u64 BE][data] — authenticated with seq as AAD */
  async encrypt(baseIv, seq, offset, data) {
    const pt = new Uint8Array(8 + data.length);
    writeU64(pt, 0, offset);
    pt.set(data, 8);
    const aad = new Uint8Array(4);
    aad[0] = (seq >>> 24) & 255; aad[1] = (seq >>> 16) & 255; aad[2] = (seq >>> 8) & 255; aad[3] = seq & 255;
    return new Uint8Array(await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv: BulkCipher.iv(baseIv, seq), additionalData: aad }, this.key, pt));
  }
  async decrypt(baseIv, seq, ct) {
    const aad = new Uint8Array(4);
    aad[0] = (seq >>> 24) & 255; aad[1] = (seq >>> 16) & 255; aad[2] = (seq >>> 8) & 255; aad[3] = seq & 255;
    const pt = new Uint8Array(await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: BulkCipher.iv(baseIv, seq), additionalData: aad }, this.key, ct));
    return { offset: readU64(pt, 0), data: pt.subarray(8) };
  }
}

export function writeU64(u8, at, n) {
  n = Math.floor(n);
  for (let i = 7; i >= 0; i--) { u8[at + i] = n % 256; n = Math.floor(n / 256); }
}
export function readU64(u8, at) {
  let n = 0;
  for (let i = 0; i < 8; i++) n = n * 256 + u8[at + i];
  return n;
}

/* ---- invite payload packing: deflate + base64 (smaller QR codes) ---- */
export async function pack(obj) {
  const raw = enc.encode(JSON.stringify(obj));
  try {
    const cs = new CompressionStream('deflate-raw');
    const stream = new Blob([raw]).stream().pipeThrough(cs);
    const packed = new Uint8Array(await new Response(stream).arrayBuffer());
    return 'E1.' + b64(packed);
  } catch {
    return 'E0.' + b64(raw);
  }
}
export async function unpack(str) {
  str = String(str || '').trim();
  const [tag, body] = str.split('.');
  if (!body) throw new Error('bad code');
  const raw = unb64(body);
  if (tag === 'E0') return JSON.parse(dec.decode(raw));
  const ds = new DecompressionStream('deflate-raw');
  const stream = new Blob([raw]).stream().pipeThrough(ds);
  return JSON.parse(dec.decode(new Uint8Array(await new Response(stream).arrayBuffer())));
}

/* ---- session code: short human-friendly identifier ---- */
export function sessionCode() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const u8 = randomBytes(12);
  let s = '';
  for (let i = 0; i < 12; i++) s += alphabet[u8[i] % 32];
  return s.slice(0, 4) + '-' + s.slice(4, 8) + '-' + s.slice(8, 12);
}

/* ---- chat/text limits ---- */
export const LIMITS = {
  meta: 200 * 1024,        // max control message (posters included)
  chat: 2000,
  name: 40,
  fileName: 255,
  mime: 100,
  id: 64
};
