/* eWiShare — files.js
   Chunked encrypted file transfer over the data channels.
   Outgoing: fmeta -> fchunk* -> fdone. Incoming: same, relayed by host. */
(function () {
  'use strict';
  const CH = 16 * 1024;          // 16 KB per encrypted chunk
  const BUF_LIMIT = 384 * 1024;   // keep the channel buffer under control

  const UI = {}; // injected by app.js: transfer, progress, done, chatFile
  const store = new Map();        // fid -> { meta, parts, got }

  function bind(app) { Object.assign(UI, app); }

  async function drainAll() {
    return new Promise(res => {
      const chk = () => {
        let busy = false;
        Net.eachDC(dc => { if (dc.bufferedAmount > BUF_LIMIT) busy = true; });
        if (busy) setTimeout(chk, 25); else res();
      };
      chk();
    });
  }

  async function send(file) {
    if (!Net.openCount()) { UI.fail && UI.fail('Not connected'); return; }
    const fid = 'f' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    const meta = { t: 'fmeta', fid, name: file.name, size: file.size, mime: file.type || 'application/octet-stream' };
    UI.transfer(fid, 'out', meta, null);
    try { await Net.send(meta); } catch (e) { UI.fail && UI.fail('Send failed'); return; }

    let off = 0;
    while (off < file.size) {
      const buf = new Uint8Array(await file.slice(off, off + CH).arrayBuffer());
      try { await Net.send({ t: 'fchunk', fid, b64: CryptoX.b64(buf) }); }
      catch (e) { UI.fail && UI.fail('Connection lost'); return; }
      off += buf.length;
      UI.progress(fid, off, file.size, 'out');
      await drainAll();
    }
    try { await Net.send({ t: 'fdone', fid }); } catch (e) {}
    UI.done(fid, null, meta, 'out');
  }

  /* called by app.js for every routed inner object */
  function onInner(inner, fromId) {
    if (inner.t === 'fmeta') {
      store.set(inner.fid, { meta: inner, parts: [], got: 0 });
      UI.transfer(inner.fid, 'in', inner, fromId);
    } else if (inner.t === 'fchunk') {
      const st = store.get(inner.fid);
      if (!st) return;
      const part = CryptoX.ub64(inner.b64);
      st.parts.push(part);
      st.got += part.length;
      UI.progress(inner.fid, st.got, st.meta.size, 'in');
    } else if (inner.t === 'fdone') {
      const st = store.get(inner.fid);
      if (!st) return;
      const blob = new Blob(st.parts, { type: st.meta.mime });
      st.parts = null;
      UI.done(inner.fid, blob, st.meta, 'in');
    }
  }

  window.FilesX = { send, onInner, bind };
})();
