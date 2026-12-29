/* eWiShare — AES-256-GCM end-to-end encryption (Web Crypto) */
(function (g) {
  'use strict';
  const TE = new TextEncoder();
  const TD = new TextDecoder();

  function b64(u8) {
    let s = '';
    const c = u8, n = Math.min(c.length, 0x8000);
    for (let i = 0; i < c.length; i += 0x8000) {
      s += String.fromCharCode.apply(null, c.subarray(i, i + 0x8000));
    }
    return btoa(s);
  }
  function ub64(s) {
    const bin = atob(s);
    const u = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
    return u;
  }

  async function importKey(raw) {
    return crypto.subtle.importKey('raw', raw, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
  }

  /* new random session key; returns {raw, key, b64} */
  async function newSession() {
    const raw = crypto.getRandomValues(new Uint8Array(32));
    return { raw, key: await importKey(raw), b64: b64(raw) };
  }
  async function importB64(s) { return importKey(ub64(s)); }

  /* lock phrase: PBKDF2-SHA256 (150k iters) -> 256-bit AES key.
     The invite carries only the random salt; without the phrase the
     code alone can never reconstruct the key. */
  async function deriveKey(saltB64, phrase) {
    if (typeof phrase !== 'string' || !phrase) throw new Error('empty phrase');
    const salt = ub64(saltB64);
    const bm = await crypto.subtle.importKey('raw', TE.encode(phrase), 'PBKDF2', false, ['deriveBits']);
    const bits = await crypto.subtle.deriveBits(
      { name: 'PBKDF2', salt: salt instanceof Uint8Array ? salt : new Uint8Array(salt), iterations: 150000, hash: 'SHA-256' }, bm, 256);
    const raw = new Uint8Array(bits);
    return { raw, key: await importKey(raw), b64: b64(raw), saltB64 };
  }
  function randomSalt() { return b64(crypto.getRandomValues(new Uint8Array(16))); }

  /* encrypt a string -> {iv, ct} both base64 */
  async function encStr(key, str) {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, TE.encode(str));
    return { iv: b64(iv), ct: b64(new Uint8Array(ct)) };
  }
  async function decStr(key, ivB64, ctB64) {
    const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: ub64(ivB64) }, key, ub64(ctB64));
    return TD.decode(pt);
  }

  /* encrypt raw bytes -> single frame: iv(12) || ciphertext */
  async function encChunk(key, u8) {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, u8));
    const out = new Uint8Array(12 + ct.length);
    out.set(iv, 0); out.set(ct, 12);
    return out;
  }
  async function decChunk(key, frame) {
    const iv = frame.subarray(0, 12);
    const ct = frame.subarray(12);
    const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, ct);
    return new Uint8Array(pt);
  }

  g.EW = g.EW || {};
  g.EW.crypto = { b64, ub64, newSession, importB64, importKey, encStr, decStr, encChunk, decChunk, deriveKey, randomSalt };
})(typeof window !== 'undefined' ? window : globalThis);
