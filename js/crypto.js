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
  g.EW.crypto = { b64, ub64, newSession, importB64, importKey, encStr, decStr, encChunk, decChunk };
})(typeof window !== 'undefined' ? window : globalThis);
