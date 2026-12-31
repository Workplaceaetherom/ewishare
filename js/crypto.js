/* eWiShare — crypto.js
   AES-256-GCM framing with strictly monotonic per-direction counters.
   Wire frame: [1B magic 'M'|'B'][4B len BE][12B iv = dir|000|counter BE64][ciphertext+GCM tag]
   AAD binds the magic byte; the counter makes every IV unique across a whole 10GB+ transfer
   and gives replay protection on the ordered channel. */

export const DIR_HOST = 1;
export const DIR_GUEST = 2;
export const MAGIC_META = 0x4d; // 'M' — encrypted JSON control messages
export const MAGIC_BULK = 0x42; // 'B' — encrypted binary chunk
export const MAX_META_PLAIN = 200 * 1024;
export const MAX_BULK_PLAIN = 512 * 1024 + 64;
export const PBKDF2_ITERS = 250000;

const enc = new TextEncoder();
const dec = new TextDecoder();

/* ---------- base64url helpers ---------- */
export function u8ToB64(u8) {
  let s = '';
  for (let i = 0; i < u8.length; i += 32768) {
    s += String.fromCharCode.apply(null, u8.subarray(i, Math.min(i + 32768, u8.length)));
  }
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
export function b64ToU8(b64) {
  b64 = b64.replace(/-/g, '+').replace(/_/g, '/');
  while (b64.length % 4) b64 += '=';
  const bin = atob(b64);
  const u8 = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
  return u8;
}

/* ---------- key derivation ---------- */
export function randomBytes(n) { const u = new Uint8Array(n); crypto.getRandomValues(u); return u; }
export function makePairCode() { // 8 chars, unambiguous set
  const A = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const r = randomBytes(8);
  let s = '';
  for (let i = 0; i < 8; i++) s += A[r[i] % A.length];
  return s;
}
export async function deriveKey(code, saltB64) {
  const salt = b64ToU8(saltB64);
  const base = await crypto.subtle.importKey('raw', enc.encode(code), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt, iterations: PBKDF2_ITERS, hash: 'SHA-256' },
    base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}

/* ---------- IV: dir byte + 3 zero + 8-byte BE counter ---------- */
function writeIV(iv, dir, counter) {
  iv[0] = dir; iv[1] = 0; iv[2] = 0; iv[3] = 0;
  let c = BigInt(counter);
  for (let i = 11; i >= 4; i--) { iv[i] = Number(c & 0xffn); c >>= 8n; }
}
function readCounter(iv) {
  let c = 0n;
  for (let i = 4; i < 12; i++) c = (c << 8n) | BigInt(iv[i]);
  return Number(c);
}

/* ---------- seal / open ---------- */
export async function sealFrame(key, dir, counter, magic, plainU8) {
  const cap = magic === MAGIC_META ? MAX_META_PLAIN : MAX_BULK_PLAIN;
  if (plainU8.length === 0 || plainU8.length > cap) throw new Error('frame too large');
  const iv = new Uint8Array(12);
  writeIV(iv, dir, counter);
  const ct = new Uint8Array(await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: new Uint8Array([magic]), tagLength: 128 },
    key, plainU8));
  const wire = new Uint8Array(5 + 12 + ct.length);
  wire[0] = magic;
  wire[1] = (ct.length >>> 24) & 0xff; wire[2] = (ct.length >>> 16) & 0xff;
  wire[3] = (ct.length >>> 8) & 0xff; wire[4] = ct.length & 0xff;
  wire.set(iv, 5); wire.set(ct, 17);
  return wire;
}

export async function openFrame(key, senderDir, expectedCounter, wire) {
  if (!(wire instanceof Uint8Array) || wire.length < 17) return { err: 'short' };
  const magic = wire[0];
  if (magic !== MAGIC_META && magic !== MAGIC_BULK) return { err: 'magic' };
  const len = ((wire[1] << 24) | (wire[2] << 16) | (wire[3] << 8) | wire[4]) >>> 0;
  if (len < 17 || wire.length !== 5 + 12 + len) return { err: 'len' };
  const iv = wire.subarray(5, 17);
  if (iv[0] !== senderDir) return { err: 'dir' };
  const counter = readCounter(iv);
  if (counter !== expectedCounter) return { err: 'counter' };
  const cap = magic === MAGIC_META ? MAX_META_PLAIN : MAX_BULK_PLAIN;
  if (len - 16 > cap) return { err: 'cap' };
  try {
    const pt = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv, additionalData: new Uint8Array([magic]), tagLength: 128 },
      key, wire.subarray(17));
    return { magic, pt: new Uint8Array(pt) };
  } catch { return { err: 'auth' }; }
}

/* ---------- payload (de)compression for QR / paste strings ---------- */
export async function packPayload(obj) {
  const raw = enc.encode(JSON.stringify(obj));
  if (typeof CompressionStream === 'undefined') return 'P' + u8ToB64(raw); // very old browser fallback
  const cs = new CompressionStream('deflate-raw');
  const stream = new Blob([raw]).stream().pipeThrough(cs);
  const out = new Uint8Array(await new Response(stream).arrayBuffer());
  return 'Z' + u8ToB64(out);
}
export async function unpackPayload(str) {
  str = str.trim();
  const tag = str[0];
  const bytes = b64ToU8(str.slice(1));
  if (tag === 'P') return JSON.parse(new TextDecoder().decode(bytes));
  if (tag !== 'Z') throw new Error('bad payload');
  const ds = new DecompressionStream('deflate-raw');
  const stream = new Blob([bytes]).stream().pipeThrough(ds);
  return JSON.parse(new TextDecoder().decode(await new Response(stream).arrayBuffer()));
}

/* ---------- misc ---------- */
export function fnv1a(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}
export async function sha256Hex(u8) {
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', u8));
  return [...d].map(b => b.toString(16).padStart(2, '0')).join('');
}
