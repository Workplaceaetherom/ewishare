/* ============================================================
   CipherVault — crypto.js
   Real cryptography, no shortcuts:
   - PBKDF2-SHA-256 key derivation (600,000 iterations default)
   - AES-256-GCM authenticated encryption (AEAD)
   - 96-bit random IV per write, 128-bit auth tag
   - CSPRNG password generator with unbiased rejection sampling
   - Entropy-based strength estimation
   ============================================================ */

(function (root) {
  'use strict';

  const te = new TextEncoder();
  const td = new TextDecoder();

  const C = {};

  /* ---------- helpers ---------- */

  function randomBytes(n) {
    const b = new Uint8Array(n);
    crypto.getRandomValues(b);
    return b;
  }

  function toB64(u8) {
    let s = '';
    const CH = 0x8000;
    for (let i = 0; i < u8.length; i += CH) {
      s += String.fromCharCode.apply(null, u8.subarray(i, i + CH));
    }
    return btoa(s);
  }

  function fromB64(s) {
    const bin = atob(s);
    const u8 = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
    return u8;
  }

  /* ---------- key derivation ---------- */

  /**
   * Derive an AES-256-GCM CryptoKey from a passphrase.
   * @param {string} passphrase
   * @param {Uint8Array} salt
   * @param {number} iterations
   * @param {string} hash 'SHA-256' | 'SHA-384' | 'SHA-512'
   */
  async function deriveKey(passphrase, salt, iterations, hash) {
    hash = hash || 'SHA-256';
    const baseKey = await crypto.subtle.importKey(
      'raw', te.encode(passphrase), 'PBKDF2', false, ['deriveKey']
    );
    return crypto.subtle.deriveKey(
      { name: 'PBKDF2', salt, iterations, hash },
      baseKey,
      { name: 'AES-GCM', length: 256 },
      false,            // non-extractable: the key cannot be read out of the handle
      ['encrypt', 'decrypt']
    );
  }

  /* ---------- authenticated encryption ---------- */

  /**
   * Encrypt a JS object with AES-256-GCM.
   * @param {CryptoKey} key
   * @param {object} obj  JSON-serialisable payload
   * @param {string} aad  additional authenticated data (bound to payload type)
   * @returns {{iv: string, ct: string}} base64 IV + base64 ciphertext||tag
   */
  async function encryptJSON(key, obj, aad) {
    const iv = randomBytes(12);
    const ct = await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv, additionalData: te.encode(aad), tagLength: 128 },
      key,
      te.encode(JSON.stringify(obj))
    );
    return { iv: toB64(iv), ct: toB64(new Uint8Array(ct)) };
  }

  /**
   * Decrypt an {iv, ct} payload. Throws (OperationError) on wrong key or tampering.
   * @param {CryptoKey} key
   * @param {{iv: string, ct: string}} payload
   * @param {string} aad  must equal the aad used at encryption time
   */
  async function decryptJSON(key, payload, aad) {
    const pt = await crypto.subtle.decrypt(
      {
        name: 'AES-GCM',
        iv: fromB64(payload.iv),
        additionalData: te.encode(aad),
        tagLength: 128
      },
      key,
      fromB64(payload.ct)
    );
    return JSON.parse(td.decode(pt));
  }

  /* ---------- password generator ---------- */

  const POOLS = {
    lower: 'abcdefghijklmnopqrstuvwxyz',
    upper: 'ABCDEFGHIJKLMNOPQRSTUVWXYZ',
    digits: '0123456789',
    symbols: '!@#$%^&*()-_=+[]{};:,.<>?/~',
    ambiguous: 'Il1O0o'
  };

  /**
   * Uniformly-distributed random integer in [0, n) using rejection sampling
   * over crypto.getRandomValues — no modulo bias.
   */
  function randIndex(n) {
    const limit = Math.floor(0x100000000 / n) * n; // largest multiple of n below 2^32
    for (;;) {
      const r = crypto.getRandomValues(new Uint32Array(1))[0];
      if (r < limit) return r % n;
    }
  }

  function shuffle(arr) {
    for (let i = arr.length - 1; i > 0; i--) {
      const j = randIndex(i + 1);
      const t = arr[i]; arr[i] = arr[j]; arr[j] = t;
    }
    return arr;
  }

  /**
   * Generate a CSPRNG password. Guarantees at least one character from every
   * selected class, shuffled so the positions are unpredictable.
   * @param {number} length 8..64
   * @param {{upper:boolean, lower:boolean, digits:boolean, symbols:boolean, excludeAmbiguous?:boolean}} opts
   */
  function genPassword(length, opts) {
    opts = opts || {};
    const classes = [];
    if (opts.lower !== false) classes.push(POOLS.lower);
    if (opts.upper !== false) classes.push(POOLS.upper);
    if (opts.digits !== false) classes.push(POOLS.digits);
    if (opts.symbols !== false) classes.push(POOLS.symbols);
    if (!classes.length) classes.push(POOLS.lower);

    const clean = (s) => opts.excludeAmbiguous
      ? s.split('').filter((ch) => !POOLS.ambiguous.includes(ch)).join('')
      : s;
    const pools = classes.map(clean).filter((p) => p.length > 0);
    if (!pools.length) throw new Error('generator: no usable characters');

    const chars = pools.map((p) => p[randIndex(p.length)]); // one from each class
    const all = pools.join('');
    while (chars.length < length) chars.push(all[randIndex(all.length)]);
    shuffle(chars);
    return chars.slice(0, length).join('');
  }

  /* ---------- strength estimation (entropy math) ---------- */

  /**
   * Estimate brute-force entropy in bits: length * log2(pool size).
   * Honest estimator: no theatre, no wordlists — pure search space.
   */
  function estimateStrength(pw) {
    if (!pw) return { bits: 0, pool: 0, rating: 'empty', score: 0 };
    let pool = 0;
    if (/[a-z]/.test(pw)) pool += 26;
    if (/[A-Z]/.test(pw)) pool += 26;
    if (/[0-9]/.test(pw)) pool += 10;
    if (/[^a-zA-Z0-9]/.test(pw)) pool += 33;
    if (/[^ -~]/.test(pw)) pool += 100; // non-ASCII counted generously
    const bits = pool ? pw.length * Math.log2(pool) : 0;
    let rating, score;
    if (bits < 40) { rating = 'weak'; score = 1; }
    else if (bits < 60) { rating = 'fair'; score = 2; }
    else if (bits < 80) { rating = 'good'; score = 3; }
    else { rating = 'strong'; score = 4; }
    return { bits: Math.round(bits), pool, rating, score };
  }

  C.randomBytes = randomBytes;
  C.toB64 = toB64;
  C.fromB64 = fromB64;
  C.deriveKey = deriveKey;
  C.encryptJSON = encryptJSON;
  C.decryptJSON = decryptJSON;
  C.genPassword = genPassword;
  C.randIndex = randIndex;
  C.estimateStrength = estimateStrength;

  root.CV = root.CV || {};
  root.CV.crypto = C;

})(typeof globalThis !== 'undefined' ? globalThis : this);
