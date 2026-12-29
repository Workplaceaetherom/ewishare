/* eWiShare — P2P protocol layer (transport-agnostic, testable without browser) */
(function (g) {
  'use strict';
  const C = g.EW.crypto;
  const CHUNK = 64 * 1024;        /* 64 KiB default chunk (10 GB = ~160k chunks, seq safe) */
  const MIN_CHUNK = 16 * 1024;    /* fallback for older SCTP stacks */
  const BLOCK = 4 * 1024 * 1024; /* receiver coalesces into 4 MiB blobs — memory stays bounded */
  const MAX_FRAME = 320 * 1024;   /* any binary frame above this is invalid */
  const MAX_TEXT = 16 * 1024;     /* any text frame above this is invalid */

  /*
   * createNode(opts):
   *   key        CryptoKey (session)
   *   sendText(s) / sendBinary(u8) / canSend() / waitDrain()
   *   onMsg(m)                    decrypted control/chat JSON
   *   onRawText(s)                relay hook — called ONLY for relayable ('c') frames
   *   onRawBinary(u8)             relay hook (binary frames are always relayable)
   *   onActivity()                any successful decrypt (heartbeat feed)
   *   onPong(m)                   heartbeat pong {t, ts}
   *   onKeyMismatch()             frames won't decrypt (wrong lock phrase / tamper)
   *   onFileStart(m) / onFileProgress(m, received, total) / onBlock(blob)
   *   onFileComplete(m) / onFileError(m, reason)
   */
  function createNode(opts) {
    const key = opts.key;
    let incoming = null;   /* {meta, parts[], buf[], bufLen, received} */
    let chain = Promise.resolve();
    let decryptFails = 0, everOk = false;
    function enqueue(task) { chain = chain.then(task).catch(() => {}); }

    async function sendObj(obj, kind) {
      const plain = (kind === 's' ? 's' : 'c') + JSON.stringify(obj);
      const e = await C.encStr(key, plain);
      if (opts.canSend && !opts.canSend()) await opts.waitDrain();
      opts.sendText(JSON.stringify(e));
    }

    async function sendChat(name, txt) {
      await sendObj({ t: 'chat', name, txt, ts: Date.now() }, 'c');
    }
    function sendPing() { return sendObj({ t: 'ping', ts: Date.now() }, 's'); }

    async function process(msg) {
      if (!msg || typeof msg !== 'object') return;
      const t = msg.t;
      if (t === 'ping') { await sendObj({ t: 'pong', ts: msg.ts }, 's'); return; }
      if (t === 'pong') { if (opts.onPong) opts.onPong(msg); return; }
      if (t === 'file-start') {
        /* validate: hostile/buggy meta can never wedge the receiver */
        const ok = typeof msg.fid === 'string' && msg.fid.length <= 40 &&
          typeof msg.name === 'string' && msg.name.length <= 120 &&
          typeof msg.size === 'number' && msg.size >= 0 && msg.size <= 1.1e12 &&
          typeof msg.mime === 'string' && msg.mime.length <= 100;
        if (!ok) return;
        stopIncoming(false);
        incoming = { meta: msg, parts: [], buf: [], bufLen: 0, received: 0 };
        if (opts.onFileStart) opts.onFileStart(msg);
      } else if (t === 'file-end') {
        if (incoming && incoming.meta.fid === msg.fid) {
          flushBlock();
          const m = incoming.meta;
          const received = incoming.received;
          const parts = incoming.parts;
          incoming = null;
          if (received === m.size) {
            if (opts.onFileComplete) opts.onFileComplete(m, parts);
          } else {
            if (opts.onFileError) opts.onFileError(m, 'incomplete ' + received + '/' + m.size);
          }
        }
      } else if (t === 'cancel') {          /* sender gave up */
        if (incoming && incoming.meta.fid === msg.fid) {
          const m = incoming.meta;
          stopIncoming(false);
          if (opts.onFileError) opts.onFileError(m, 'cancelled');
        }
      } else if (t === 'stop') {            /* receiver asked the sender to stop */
        if (opts.onStop) opts.onStop(msg);
      } else if (t === 'chat') {
        if (typeof msg.txt === 'string' && msg.txt.length <= 2000 &&
            typeof msg.name === 'string' && msg.name.length <= 24) {
          if (opts.onMsg) opts.onMsg(msg);
        }
      } else if (t === 'hello') {
        if (typeof msg.name === 'string' && msg.name.length <= 24 && opts.onMsg) opts.onMsg(msg);
      } else if (opts.onMsg) {
        opts.onMsg(msg);
      }
    }

    function stopIncoming(emit) {
      if (!incoming) return;
      const m = incoming.meta;
      incoming = null;
      if (emit && opts.onFileError) opts.onFileError(m, 'stopped');
    }

    function handleText(str) {
      try {
        if (typeof str !== 'string' || str.length > MAX_TEXT) return;
        const env = JSON.parse(str);
        if (!env || !env.iv || !env.ct) return;
        enqueue(async () => {
          let plain;
          try { plain = await C.decStr(key, env.iv, env.ct); }
          catch (e) { noteDecryptFail(); return; }
          everOk = true; decryptFails = 0;
          if (opts.onActivity) opts.onActivity();
          let relayKind = 'c';
          if (plain[0] === 's') { relayKind = null; plain = plain.slice(1); }
          else if (plain[0] === 'c') { plain = plain.slice(1); }
          /* relay BEFORE local processing so guests never wait on the host's decrypt */
          if (relayKind === 'c' && opts.onRawText) { try { opts.onRawText(str); } catch (e) {} }
          try { await process(JSON.parse(plain)); } catch (e) {}
        });
      } catch (e) { /* not our frame — ignore */ }
    }

    async function oneBinary(u8) {
      if (u8.length > MAX_FRAME) { if (opts.onKeyMismatch && !everOk) opts.onKeyMismatch(); return; }
      if (!incoming) return; /* stray binary — ignore silently */
      try {
        const pt = await C.decChunk(key, u8);
        everOk = true; decryptFails = 0;
        if (opts.onActivity) opts.onActivity();
        incoming.buf.push(pt);
        incoming.bufLen += pt.length;
        incoming.received += pt.length;
        if (incoming.bufLen >= BLOCK) flushBlock();
        if (opts.onFileProgress) opts.onFileProgress(incoming.meta, incoming.received, incoming.meta.size);
      } catch (e) {
        if (incoming) { const m = incoming.meta; incoming = null; if (opts.onFileError) opts.onFileError(m, 'corrupt frame'); }
        noteDecryptFail();
      }
    }

    function flushBlock() {
      if (!incoming || !incoming.bufLen) return;
      const blob = new Blob(incoming.buf);
      const meta = incoming.meta;
      incoming.parts.push(blob);
      incoming.buf = []; incoming.bufLen = 0;
      if (opts.onBlock) { try { opts.onBlock(meta, blob); } catch (e) {} }
    }

    function snapshot() { /* current received bytes as a Blob (for live preview) */
      if (!incoming) return new Blob();
      return new Blob(incoming.parts.concat([new Blob(incoming.buf)]));
    }

    function noteDecryptFail() {
      decryptFails++;
      /* 3 straight failures with zero successes = wrong lock phrase (or hard tamper) */
      if (decryptFails >= 3 && !everOk && opts.onKeyMismatch) opts.onKeyMismatch();
    }

    function handleBinary(u8) {
      if (opts.onRawBinary) { try { opts.onRawBinary(u8); } catch (e) {} }
      enqueue(() => oneBinary(u8));
    }

    function sendStop(fid) { return sendObj({ t: 'stop', fid }, 'c'); }
    function sendCancel(fid) { return sendObj({ t: 'cancel', fid }, 'c'); }

    return { sendObj, sendChat, sendPing, sendStop, sendCancel, handleText, handleBinary, snapshot, CHUNK };
  }

  /*
   * sendFile — broadcast a file to N destinations.
   * Encrypts each chunk ONCE, sends the identical frame to all dests (same session key).
   * dests: [{ sendText, sendBinary, canSend, waitDrain, maxChunk? }]
   * readChunk(off, len) -> Promise<Uint8Array>   (must be memory-bounded: file.slice)
   * meta: {fid, name, size, mime, from}
   * onProgress(sent, total, ms)
   * isCancelled() -> bool
   * Returns {sent, ms, chunkSize}
   */
  async function sendFile(key, readChunk, meta, dests, onProgress, isCancelled) {
    if (!dests.length) throw new Error('no destinations');
    const total = meta.size;
    let chunkSize = CHUNK;
    for (const d of dests) if (d.maxChunk && d.maxChunk < chunkSize) chunkSize = d.maxChunk;
    if (chunkSize < MIN_CHUNK) chunkSize = MIN_CHUNK;
    const nChunks = total > 0 ? Math.ceil(total / chunkSize) : 0;
    const startMsg = { t: 'file-start', fid: meta.fid, name: meta.name, size: meta.size, mime: meta.mime, chunkSize, from: meta.from };
    for (const d of dests) {
      const e = await C.encStr(key, 'c' + JSON.stringify(startMsg));
      d.sendText(JSON.stringify(e));
    }
    let sent = 0;
    const t0 = Date.now();
    let lastPaint = 0;
    for (let i = 0; i < nChunks; i++) {
      if (isCancelled && isCancelled()) {
        for (const d of dests) {
          try {
            const c = await C.encStr(key, 'c' + JSON.stringify({ t: 'cancel', fid: meta.fid }));
            d.sendText(JSON.stringify(c));
          } catch (e) {}
        }
        throw new Error('cancelled');
      }
      const off = i * chunkSize;
      const len = Math.min(chunkSize, total - off);
      const chunk = await readChunk(off, len);
      const frame = await C.encChunk(key, chunk);
      /* backpressure — wait until every destination drained */
      const busy = dests.filter(d => d.canSend && !d.canSend());
      if (busy.length) await Promise.all(busy.map(d => d.waitDrain()));
      const alive = dests.filter(d => !d.closed || !d.closed());
      if (!alive.length) throw new Error('all destinations closed');
      for (const d of dests) { if (!d.closed || !d.closed()) { try { d.sendBinary(frame); } catch (e) {} } }
      sent += len;
      if (onProgress && (Date.now() - lastPaint > 150 || i === nChunks - 1)) {
        lastPaint = Date.now();
        onProgress(sent, total, Date.now() - t0);
      }
    }
    const endMsg = { t: 'file-end', fid: meta.fid };
    for (const d of dests) {
      try {
        const e = await C.encStr(key, 'c' + JSON.stringify(endMsg));
        d.sendText(JSON.stringify(e));
      } catch (e) {}
    }
    return { sent, ms: Date.now() - t0, chunkSize };
  }

  g.EW = g.EW || {};
  g.EW.peer = { createNode, sendFile, CHUNK, MIN_CHUNK, BLOCK };
})(typeof window !== 'undefined' ? window : globalThis);
