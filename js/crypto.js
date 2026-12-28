/* eWiShare — crypto.js
   AES-256-GCM room key helpers (Web Crypto).
   Everything user-generated stays on devices; keys travel only inside invite codes. */
(function () {
  'use strict';
  const TE = new TextEncoder(), TD = new TextDecoder();

  function b64(bytes) {
    let s = '';
    for (let i = 0; i < bytes.length; i += 0x4000) {
      s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x4000));
    }
    return btoa(s);
  }
  function ub64(s) {
    const bin = atob(s);
    const u = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
    return u;
  }

  async function genKey() {
    const k = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt']);
    const raw = new Uint8Array(await crypto.subtle.exportKey('raw', k));
    return { k, raw: b64(raw) };
  }
  async function impKey(rawB64) {
    return crypto.subtle.importKey('raw', ub64(rawB64), { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
  }
  async function seal(obj, key) {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, TE.encode(JSON.stringify(obj))));
    return { iv: b64(iv), ct: b64(ct) };
  }
  async function open(env, key) {
    const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: ub64(env.iv) }, key, ub64(env.ct));
    return JSON.parse(TD.decode(pt));
  }

  window.CryptoX = { genKey, impKey, seal, open, b64, ub64 };
})();
