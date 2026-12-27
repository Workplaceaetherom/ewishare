/* ============================================================
   CipherVault — vault.js
   Vault state machine: create / unlock / lock / persist / wipe,
   brute-force throttle, idle auto-lock, export / import.
   The CryptoKey exists only in memory while unlocked.
   ============================================================ */

(function (root) {
  'use strict';

  const STORE_KEY = 'ciphervault:vault';
  const SETTINGS_KEY = 'ciphervault:settings';
  const FAILS_KEY = 'ciphervault:attempts';      // sessionStorage
  const AAD_VER = 'ciphervault:verifier:1';
  const AAD_DATA = 'ciphervault:data:1';
  const KDF_ITERATIONS = 600000;
  const CLIPBOARD_CLEAR_MS = 30000;

  const state = {
    envelope: null,      // encrypted envelope (safe to persist)
    key: null,           // CryptoKey — memory only, never serialised
    entries: null,       // decrypted entries or null
    unlockedAt: null,
    lastActivity: Date.now(),
    settings: { autoLockMin: 5, theme: 'dark' },
    clipClearAt: null,
    clipTimer: null
  };

  /* ---------- pub/sub ---------- */

  function emit(name, detail) {
    root.dispatchEvent(new CustomEvent(name, { detail: detail || null }));
  }
  function on(name, fn) {
    root.addEventListener(name, fn);
  }

  /* ---------- envelope I/O ---------- */

  function validEnvelope(env) {
    return !!(env && env.app === 'CipherVault' &&
      env.kdf && typeof env.kdf.iterations === 'number' &&
      typeof env.kdf.salt === 'string' &&
      env.verifier && typeof env.verifier.iv === 'string' &&
      typeof env.verifier.ct === 'string' &&
      env.data && typeof env.data.iv === 'string' &&
      typeof env.data.ct === 'string');
  }

  function readEnvelope() {
    try {
      const raw = localStorage.getItem(STORE_KEY);
      if (!raw) return null;
      const env = JSON.parse(raw);
      return validEnvelope(env) ? env : null;
    } catch (e) {
      return null;
    }
  }

  function saveEnvelope(env) {
    localStorage.setItem(STORE_KEY, JSON.stringify(env));
  }

  function envelopeNow() {
    return state.envelope || readEnvelope();
  }

  function envelopeSize() {
    return (localStorage.getItem(STORE_KEY) || '').length;
  }

  /* ---------- settings ---------- */

  function loadSettings() {
    try {
      const s = JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}');
      // mutate in place: the exported settings reference must stay stable
      state.settings.autoLockMin = (s.autoLockMin === 0 || s.autoLockMin > 0) ? s.autoLockMin : 5;
      state.settings.theme = s.theme === 'light' ? 'light' : 'dark';
    } catch (e) { /* keep defaults */ }
    return state.settings;
  }

  function saveSettings() {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(state.settings));
  }

  /* ---------- brute-force throttle (per browser session) ---------- */

  function getFails() {
    try {
      const f = JSON.parse(sessionStorage.getItem(FAILS_KEY) || '{"count":0,"until":0}');
      return { count: Number(f.count) || 0, until: Number(f.until) || 0 };
    } catch (e) {
      return { count: 0, until: 0 };
    }
  }

  function setFails(f) {
    sessionStorage.setItem(FAILS_KEY, JSON.stringify(f));
  }

  function registerFail() {
    const f = getFails();
    f.count += 1;
    if (f.count >= 5) {
      const secs = Math.min(300, 30 * Math.pow(2, f.count - 5)); // 30,60,120,… capped 5 min
      f.until = Date.now() + secs * 1000;
    }
    setFails(f);
    return f;
  }

  function resetFails() {
    setFails({ count: 0, until: 0 });
  }

  function lockoutRemaining() {
    const f = getFails();
    return Math.max(0, f.until - Date.now());
  }

  function failCount() {
    return getFails().count;
  }

  /* ---------- vault lifecycle ---------- */

  async function createVault(passphrase) {
    const salt = root.CV.crypto.randomBytes(16);
    const key = await root.CV.crypto.deriveKey(passphrase, salt, KDF_ITERATIONS);
    const verifier = await root.CV.crypto.encryptJSON(key, { ok: true }, AAD_VER);
    const data = await root.CV.crypto.encryptJSON(key, { entries: [] }, AAD_DATA);
    const env = {
      app: 'CipherVault',
      v: 1,
      kdf: {
        algo: 'PBKDF2',
        hash: 'SHA-256',
        iterations: KDF_ITERATIONS,
        salt: root.CV.crypto.toB64(salt)
      },
      cipher: 'AES-256-GCM',
      verifier,
      data,
      meta: { createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), entries: 0 }
    };
    saveEnvelope(env);
    state.envelope = env;
    state.key = key;
    state.entries = [];
    state.unlockedAt = Date.now();
    state.lastActivity = Date.now();
    resetFails();
    emit('vault:created');
    emit('vault:unlocked');
    return env;
  }

  async function unlock(passphrase) {
    const wait = lockoutRemaining();
    if (wait > 0) {
      const err = new Error('lockout');
      err.code = 'lockout';
      err.seconds = Math.ceil(wait / 1000);
      throw err;
    }
    const env = state.envelope || readEnvelope();
    if (!env) {
      const err = new Error('no vault');
      err.code = 'no-vault';
      throw err;
    }
    const salt = root.CV.crypto.fromB64(env.kdf.salt);
    const key = await root.CV.crypto.deriveKey(
      passphrase, salt, env.kdf.iterations, env.kdf.hash
    );
    let ok;
    try {
      ok = await root.CV.crypto.decryptJSON(key, env.verifier, AAD_VER);
    } catch (e) {
      const f = registerFail();
      const err = new Error('bad passphrase');
      err.code = 'bad-pass';
      err.fails = f;
      throw err;
    }
    if (!ok || ok.ok !== true) {  // integrity: verifier must decrypt AND match
      const f = registerFail();
      const err = new Error('bad passphrase');
      err.code = 'bad-pass';
      err.fails = f;
      throw err;
    }
    const data = await root.CV.crypto.decryptJSON(key, env.data, AAD_DATA);
    state.envelope = env;
    state.key = key;
    state.entries = Array.isArray(data.entries) ? data.entries : [];
    state.unlockedAt = Date.now();
    state.lastActivity = Date.now();
    resetFails();
    emit('vault:unlocked');
    return true;
  }

  function lock() {
    state.key = null;          // key handle dropped — re-derivation required
    state.entries = null;
    state.unlockedAt = null;
    emit('vault:locked');
  }

  async function persist() {
    if (!state.key || !state.envelope) throw new Error('vault is locked');
    const enc = root.CV.crypto;
    state.envelope.data = await enc.encryptJSON(state.key, { entries: state.entries }, AAD_DATA);
    state.envelope.meta.updatedAt = new Date().toISOString();
    state.envelope.meta.entries = state.entries.length;
    saveEnvelope(state.envelope);
  }

  function findIndex(id) {
    return state.entries.findIndex((e) => e.id === id);
  }

  async function upsert(entry) {
    if (!state.key) throw new Error('vault is locked');
    const i = findIndex(entry.id);
    if (i >= 0) state.entries[i] = entry;
    else state.entries.push(entry);
    await persist();
    emit('vault:changed');
    return entry;
  }

  async function remove(id) {
    if (!state.key) throw new Error('vault is locked');
    const i = findIndex(id);
    if (i < 0) return false;
    state.entries.splice(i, 1);
    await persist();
    emit('vault:changed');
    return true;
  }

  async function toggleFavorite(id) {
    const i = findIndex(id);
    if (i < 0) return false;
    state.entries[i].favorite = !state.entries[i].favorite;
    state.entries[i].updatedAt = new Date().toISOString();
    await persist();
    emit('vault:changed');
    return true;
  }

  function wipe() {
    localStorage.removeItem(STORE_KEY);
    sessionStorage.removeItem(FAILS_KEY);
    state.envelope = null;
    state.key = null;
    state.entries = null;
    state.unlockedAt = null;
    emit('vault:wiped');
  }

  /* ---------- export / import (ciphertext only) ---------- */

  function exportJSON() {
    const env = envelopeNow();
    if (!env) return null;
    return JSON.stringify(env, null, 2);
  }

  function importJSON(text) {
    let env;
    try {
      env = JSON.parse(text);
    } catch (e) {
      throw new Error('not valid JSON');
    }
    if (!validEnvelope(env)) throw new Error('not a CipherVault backup');
    saveEnvelope(env);
    state.envelope = env;
    state.key = null;
    state.entries = null;
    state.unlockedAt = null;
    resetFails();
    emit('vault:imported');
    return true;
  }

  /* ---------- idle auto-lock ---------- */

  function touch() {
    state.lastActivity = Date.now();
  }

  function idleMs() {
    return Date.now() - state.lastActivity;
  }

  function checkAutoLock() {
    const mins = state.settings.autoLockMin;
    if (mins > 0 && state.key && idleMs() > mins * 60000) {
      lock();
      emit('vault:autolocked');
      return true;
    }
    return false;
  }

  function startAutoLockWatch() {
    root.setInterval(checkAutoLock, 4000);
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') checkAutoLock();
    });
    ['pointerdown', 'keydown', 'wheel', 'touchstart'].forEach((evt) => {
      document.addEventListener(evt, () => touch(), { passive: true });
    });
  }

  /* ---------- clipboard auto-clear ---------- */

  function scheduleClipboardClear() {
    state.clipClearAt = Date.now() + CLIPBOARD_CLEAR_MS;
    if (state.clipTimer) clearTimeout(state.clipTimer);
    state.clipTimer = setTimeout(() => {
      state.clipTimer = null;
      state.clipClearAt = null;
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText('').catch(() => { /* clipboard may be locked — best effort */ });
      }
      emit('clipboard:cleared');
    }, CLIPBOARD_CLEAR_MS);
  }

  /* ---------- init ---------- */

  function init() {
    loadSettings();
    state.envelope = readEnvelope();
    return state.envelope;
  }

  /* ---------- module ---------- */

  root.CV = root.CV || {};
  root.CV.vault = {
    init,
    createVault,
    unlock,
    lock,
    persist,
    upsert,
    remove,
    toggleFavorite,
    wipe,
    exportJSON,
    importJSON,
    touch,
    idleMs,
    checkAutoLock,
    startAutoLockWatch,
    scheduleClipboardClear,
    loadSettings,
    saveSettings,
    envelopeNow,
    envelopeSize,
    lockoutRemaining,
    failCount,
    resetFails,
    settings: state.settings,
    state,
    on,
    emit,
    CLIPBOARD_CLEAR_MS,
    KDF: { iterations: KDF_ITERATIONS, hash: 'SHA-256' }
  };

})(typeof globalThis !== 'undefined' ? globalThis : this);
