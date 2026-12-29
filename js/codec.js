/* eWiShare — invite/answer code codec: JSON -> deflate -> base64url */
(function (g) {
  'use strict';
  const TE = new TextEncoder();
  const TD = new TextDecoder();
  const hasCS = () => typeof CompressionStream !== 'undefined';

  function toB64url(u8) {
    let s = '';
    for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000));
    return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }
  function fromB64url(s) {
    s = s.replace(/-/g, '+').replace(/_/g, '/');
    while (s.length % 4) s += '=';
    const bin = atob(s);
    const u = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
    return u;
  }

  async function pipe(bytes, stream) {
    const w = stream.writable.getWriter();
    w.write(bytes); w.close();
    const out = [];
    const r = stream.readable.getReader();
    for (;;) { const { done, value } = await r.read(); if (done) break; out.push(value); }
    let len = 0; for (const c of out) len += c.length;
    const res = new Uint8Array(len); let o = 0;
    for (const c of out) { res.set(c, o); o += c.length; }
    return res;
  }

  async function encode(obj) {
    const raw = TE.encode(JSON.stringify(obj));
    if (!hasCS()) return 'EWSH0.' + toB64url(raw);
    const z = await pipe(raw, new CompressionStream('deflate-raw'));
    return 'EWSH1.' + toB64url(z);
  }

  async function decode(code) {
    if (typeof code !== 'string') throw new Error('bad code');
    /* messengers wrap long codes with newlines / spaces — strip all whitespace */
    const clean = code.replace(/\s+/g, '');
    const parts = clean.split('.');
    if (parts.length !== 2 || !/^EWSH[01]$/.test(parts[0])) {
      if (!/^EWSH[01]/.test(clean)) throw new Error('not an eWiShare code');
      throw new Error('code looks damaged or truncated — copy the whole code');
    }
    const bytes = fromB64url(parts[1]);
    const raw = parts[0] === 'EWSH1'
      ? await pipe(bytes, new DecompressionStream('deflate-raw'))
      : bytes;
    const obj = JSON.parse(TD.decode(raw));
    if (!obj || typeof obj !== 'object' || !obj.r) throw new Error('bad code');
    return obj;
  }

  g.EW = g.EW || {};
  g.EW.codec = { encode, decode };
})(typeof window !== 'undefined' ? window : globalThis);
