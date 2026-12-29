/* eWiShare — P2P protocol layer (transport-agnostic, testable without browser) */
(function (g) {
  'use strict';
  const C = g.EW.crypto;
  const CHUNK = 16 * 1024; /* 16 KiB — max cross-browser compat */

  /*
   * createNode(opts):
   *   key        CryptoKey (session)
   *   sendText(s)          send a string frame on this channel
   *   sendBinary(u8)       send a binary frame on this channel
   *   canSend()            true when channel is open + buffer low
   *   waitDrain()          Promise — resolved when safe to send more
   *   onMsg(m)             decrypted control/chat JSON
   *   onRawText(s)         raw string frame (relay hook, called before processing)
   *   onRawBinary(u8)      raw binary frame (relay hook)
   *   onFileStart(m) / onFileProgress(m, received, total) / onFileComplete(m, parts) / onFileError(m)
   */
  function createNode(opts) {
    const key = opts.key;
    let incoming = null; /* {meta, parts, received} */
    /* serialize all decrypt+process work: preserves text/binary ordering */
    let chain = Promise.resolve();
    function enqueue(task) { chain = chain.then(task).catch(() => {}); }

    async function sendObj(obj) {
      if (!opts.canSend || opts.canSend()) {
        const e = await C.encStr(key, JSON.stringify(obj));
        opts.sendText(JSON.stringify(e));
      } else {
        await opts.waitDrain();
        const e = await C.encStr(key, JSON.stringify(obj));
        opts.sendText(JSON.stringify(e));
      }
    }

    async function sendChat(name, txt) {
      await sendObj({ t: 'chat', name, txt, ts: Date.now() });
    }

    async function process(msg) {
      if (msg && msg.t === 'file-start') {
        incoming = { meta: msg, parts: [], received: 0 };
        if (opts.onFileStart) opts.onFileStart(msg);
      } else if (msg && msg.t === 'file-end') {
        if (incoming && incoming.meta.fid === msg.fid) {
          if (opts.onFileComplete) opts.onFileComplete(incoming.meta, incoming.parts);
          incoming = null;
        }
      } else if (msg && msg.t === 'cancel') {
        if (incoming && incoming.meta.fid === msg.fid) { incoming = null; }
        if (opts.onFileError) opts.onFileError(msg);
      } else if (opts.onMsg) {
        opts.onMsg(msg);
      }
    }

    function handleText(str) {
      if (opts.onRawText) { try { opts.onRawText(str); } catch (e) {} }
      try {
        const env = JSON.parse(str);
        if (!env || !env.iv || !env.ct) return;
        enqueue(() => C.decStr(key, env.iv, env.ct)
          .then(pt => process(JSON.parse(pt))));
      } catch (e) { /* not our frame — ignore */ }
    }

    async function oneBinary(u8) {
      if (!incoming) return;
      try {
        const pt = await C.decChunk(key, u8);
        incoming.parts.push(pt);
        incoming.received += pt.length;
        if (opts.onFileProgress) opts.onFileProgress(incoming.meta, incoming.received, incoming.meta.size);
      } catch (e) {
        if (opts.onFileError) opts.onFileError(incoming.meta);
        incoming = null;
      }
    }

    function handleBinary(u8) {
      if (opts.onRawBinary) { try { opts.onRawBinary(u8); } catch (e) {} }
      enqueue(() => oneBinary(u8));
    }

    function currentIncoming() { return incoming; }

    return { sendObj, sendChat, handleText, handleBinary, currentIncoming, CHUNK };
  }

  /*
   * sendFile — broadcast a file to N destinations.
   * Encrypts each chunk ONCE, sends identical frame to all dests (same session key).
   * dests: [{ sendText(s), sendBinary(u8), canSend(), waitDrain() }]
   * readChunk(i) -> Promise<Uint8Array>
   * meta: {fid, name, size, mime, from}
   * onProgress(sent, total)
   * isCancelled() -> bool
   */
  async function sendFile(key, readChunk, meta, dests, onProgress, isCancelled) {
    if (!dests.length) throw new Error('no destinations');
    const total = meta.size;
    const chunkSize = CHUNK;
    const nChunks = Math.ceil(total / chunkSize) || (total === 0 ? 1 : 0);
    const startMsg = { t: 'file-start', fid: meta.fid, name: meta.name, size: meta.size, mime: meta.mime, chunkSize, total, from: meta.from };
    for (const d of dests) {
      const e = await C.encStr(key, JSON.stringify(startMsg));
      d.sendText(JSON.stringify(e));
    }
    let sent = 0;
    const t0 = Date.now();
    for (let i = 0; i < nChunks; i++) {
      if (isCancelled && isCancelled()) {
        const c = await C.encStr(key, JSON.stringify({ t: 'cancel', fid: meta.fid }));
        for (const d of dests) { try { d.sendText(JSON.stringify(c)); } catch (e) {} }
        throw new Error('cancelled');
      }
      const off = i * chunkSize;
      const len = Math.min(chunkSize, total - off);
      const chunk = await readChunk(off, len);
      const frame = await C.encChunk(key, chunk);
      /* backpressure: wait until every dest has drained */
      const busy = dests.filter(d => d.canSend && !d.canSend());
      if (busy.length) await Promise.all(busy.map(d => d.waitDrain()));
      for (const d of dests) { try { d.sendBinary(frame); } catch (e) { /* channel died */ } }
      sent += len;
      if (onProgress) onProgress(sent, total, Date.now() - t0);
    }
    const endMsg = await C.encStr(key, JSON.stringify({ t: 'file-end', fid: meta.fid }));
    for (const d of dests) { try { d.sendText(JSON.stringify(endMsg)); } catch (e) {} }
    return { sent, ms: Date.now() - t0 };
  }

  g.EW = g.EW || {};
  g.EW.peer = { createNode, sendFile, CHUNK };
})(typeof window !== 'undefined' ? window : globalThis);
