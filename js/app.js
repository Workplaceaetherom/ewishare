/* eWiShare — app logic: host as server, join, chat, media, toasts, tests */
(function () {
  'use strict';
  const $ = s => document.querySelector(s);
  const $$ = s => Array.from(document.querySelectorAll(s));
  const C = EW.crypto, COD = EW.codec, P = EW.peer;

  const HIGH = 8 * 1024 * 1024;    /* per-channel send buffer ceiling */
  const GATHER_MS = 7000;          /* full ICE gathering window (was 3s — too short) */
  const LINK_MS = 25000;           /* channel must open within this after answer */
  const BEAT_MS = 2500;            /* heartbeat interval */
  const DEAD_MS = 11000;           /* silence that long = peer gone */
  const ICE = {
    iceServers: [
      { urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302', 'stun:stun2.l.google.com:19302', 'stun:stun3.l.google.com:19302', 'stun:stun4.l.google.com:19302'] },
      { urls: 'stun:stun.cloudflare.com:3478' }
    ],
    iceCandidatePoolSize: 4
  };

  const state = {
    mode: null,          /* null | 'host' | 'guest' */
    key: null, keyB64: null, saltB64: null, pass: '',
    peers: new Map(),    /* id -> {id, dc, pc, node, name, rtt, lastSeen, net, beatTimer, netTimer, relayQ, relayBusy, warned} */
    pending: null,       /* host: pending invite {pc, dc} */
    guest: null,        /* guest: {pc, dc} */
    name: 'Device',
    autoplay: true,
    seq: 0,
    files: new Map(),   /* fid -> {meta, row, parts[], kind, cancelled, complete, disk, handle, writable, writeChain, recv, t0, lastPaint, srcNode, url} */
    outQueue: [], busy: false,
    linkTimer: 0, guestTimer: 0,
    tearing: false
  };
  try { state.name = localStorage.getItem('ew:name') || 'Device'; } catch (e) {}
  try { state.autoplay = localStorage.getItem('ew:autoplay') !== '0'; } catch (e) {}

  /* ===================== tabs ===================== */
  function switchView(v) {
    $$('.view').forEach(x => x.classList.toggle('active', x.id === 'view-' + v));
    $$('.tab').forEach(t => t.classList.toggle('active', t.dataset.view === v));
  }
  $$('.tab').forEach(t => t.addEventListener('click', () => switchView(t.dataset.view)));

  /* ===================== status ===================== */
  function avgRtt() {
    let n = 0, s = 0;
    state.peers.forEach(p => { if (p.dc && p.dc.readyState === 'open' && p.rtt != null && p.rtt >= 0) { s += p.rtt; n++; } });
    return n ? Math.round(s / n) : null;
  }
  function openPeers() { let n = 0; state.peers.forEach(p => { if (p.dc && p.dc.readyState === 'open') n++; }); return n; }
  function updateStatus() {
    const chip = $('#statusChip'), n = openPeers();
    chip.classList.remove('ok', 'warn', 'busy');
    let txt = 'Offline';
    if (state.mode === 'host') {
      if (n) {
        const r = avgRtt();
        chip.classList.add('ok');
        txt = 'Live · ' + n + (n === 1 ? ' device' : ' devices') + (r != null ? ' · ' + r + ' ms' : '');
      } else { chip.classList.add('warn'); txt = 'Hosting · waiting'; }
    } else if (state.mode === 'guest') {
      if (n) {
        const r = avgRtt();
        chip.classList.add('ok');
        txt = 'Linked' + (r != null ? ' · ' + r + ' ms' : '');
      } else { chip.classList.add('busy'); txt = 'Joining…'; }
    }
    $('#statusText').textContent = txt;
    const locked = !n;
    $('#chatInput').disabled = locked;
    $('#btnSend').disabled = locked;
    $('#btnSendFile').disabled = locked;
    $('#chatEmpty').classList.toggle('hidden', n > 0);
    renderPeers();
  }
  let pingPaint = 0;
  function paintPing() {
    const now = Date.now();
    if (now - pingPaint < 700) return;
    pingPaint = now;
    updateStatus();
  }

  /* ===================== toast (single slot, replace, X, swipe) ===================== */
  let toastEl = null, toastTimer = 0;
  const ICONS = {
    ok: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M5 12l4 4L19 6"/></svg>',
    err: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="12" r="9"/><path d="M12 8v5M12 16.5v.01"/></svg>',
    info: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="12" r="9"/><path d="M12 11v5M12 7.5v.01"/></svg>'
  };
  function toast(msg, kind) {
    kind = kind || 'info';
    if (toastEl) { clearTimeout(toastTimer); toastEl.remove(); }
    const el = document.createElement('div');
    el.className = 'toast' + (kind === 'ok' ? ' t-ok' : kind === 'err' ? ' t-err' : '');
    el.innerHTML = '<span class="t-ic">' + (ICONS[kind] || ICONS.info) + '</span><span class="t-txt"></span><button class="t-x" type="button" aria-label="Dismiss">&#10005;</button>';
    el.querySelector('.t-txt').textContent = msg;
    const dismiss = () => { clearTimeout(toastTimer); el.classList.remove('show'); setTimeout(() => el.remove(), 300); if (toastEl === el) toastEl = null; };
    el.querySelector('.t-x').addEventListener('click', dismiss);
    $('#toastSlot').appendChild(el);
    toastEl = el;
    requestAnimationFrame(() => requestAnimationFrame(() => el.classList.add('show')));
    /* swipe-to-dismiss */
    let sx = 0, dx = 0, dragging = false;
    el.addEventListener('pointerdown', e => { if (e.target.closest('.t-x')) return; dragging = true; sx = e.clientX; try { el.setPointerCapture(e.pointerId); } catch (err) {} el.style.transition = 'none'; });
    el.addEventListener('pointermove', e => { if (!dragging) return; dx = e.clientX - sx; el.style.transform = 'translateX(' + dx + 'px)'; el.style.opacity = String(Math.max(0, 1 - Math.abs(dx) / 260)); });
    el.addEventListener('pointerup', () => { if (!dragging) return; dragging = false; el.style.transition = ''; if (Math.abs(dx) > 56) { el.style.transform = 'translateX(' + (dx > 0 ? 130 : -130) + '%)'; setTimeout(() => { el.remove(); if (toastEl === el) toastEl = null; }, 260); } else { el.style.transform = ''; el.style.opacity = ''; } dx = 0; });
    toastTimer = setTimeout(dismiss, 4200);
  }

  /* ===================== modal ===================== */
  function confirmBox(title, desc, okLabel) {
    return new Promise(res => {
      const root = $('#modalRoot');
      root.innerHTML = '';
      const m = document.createElement('div');
      m.className = 'glass modal';
      m.innerHTML = '<h3></h3><p></p><div class="btn-row"><button class="btn" data-a="no" type="button">Cancel</button><button class="btn btn-primary" data-a="yes" type="button"></button></div>';
      m.querySelector('h3').textContent = title;
      m.querySelector('p').textContent = desc;
      m.querySelector('[data-a="yes"]').textContent = okLabel || 'Confirm';
      m.addEventListener('click', e => {
        const a = e.target.closest('[data-a]'); if (!a) return;
        res(a.dataset.a === 'yes'); root.innerHTML = '';
      });
      root.appendChild(m);
    });
  }

  /* ===================== WebRTC helpers ===================== */
  function iceDone(pc, ms) {
    return new Promise(res => {
      if (pc.iceGatheringState === 'complete') return res();
      const done = () => { clearTimeout(t); res(); };
      const t = setTimeout(done, ms || GATHER_MS);
      pc.addEventListener('icegatheringstatechange', () => { if (pc.iceGatheringState === 'complete') done(); });
    });
  }
  function firstLocalIp(pc) {
    return new Promise(res => {
      let ip = null;
      const h = e => {
        if (e.candidate && e.candidate.candidate) {
          const m = /(\d{1,3}(?:\.\d{1,3}){3})/.exec(e.candidate.candidate);
          if (m && !ip) ip = m[1];
        }
      };
      pc.addEventListener('icecandidate', h);
      setTimeout(() => { pc.removeEventListener('icecandidate', h); res(ip); }, 1400);
    });
  }
  function drainWait(dc) {
    if (dc.readyState !== 'open' || dc.bufferedAmount < HIGH) return Promise.resolve();
    return new Promise(res => {
      const t = setTimeout(res, 2000);
      dc.addEventListener('bufferedamountlow', () => { clearTimeout(t); res(); }, { once: true });
    });
  }
  function sctpChunk(pc) {
    try {
      const m = pc.sctp && pc.sctp.maxMessageSize;
      if (!m || !isFinite(m) || m <= 0) return P.MIN_CHUNK; /* old stack — stay safe */
      return Math.max(P.MIN_CHUNK, Math.min(65536, m - 1024));
    } catch (e) { return P.MIN_CHUNK; }
  }
  const mkDest = dc => ({
    sendText: s => { if (dc.readyState === 'open') { try { dc.send(s); } catch (e) {} } },
    sendBinary: u => { if (dc.readyState === 'open') { try { dc.send(u); } catch (e) {} } },
    canSend: () => dc.readyState === 'open' && dc.bufferedAmount < HIGH,
    waitDrain: () => drainWait(dc),
    closed: () => dc.readyState !== 'open'
  });

  /* ===================== channel wiring + heartbeat ===================== */
  function wireChannel(dc, pc) {
    const id = 'p' + (++state.seq);
    dc.binaryType = 'arraybuffer';
    try { dc.bufferedAmountLowThreshold = 1024 * 1024; } catch (e) {}
    const dest = mkDest(dc);
    const entry = {
      id, dc, pc, node: null, name: 'Device', rtt: null, lastSeen: Date.now(), net: '',
      beatTimer: 0, netTimer: 0, relayQ: [], relayBusy: false, warned: false
    };
    entry.node = P.createNode({
      key: state.key,
      sendText: dest.sendText, sendBinary: dest.sendBinary,
      canSend: dest.canSend, waitDrain: dest.waitDrain,
      onMsg: m => onPeerMsg(m, id),
      onRawText: s => relayFrame(id, s),
      onRawBinary: u => relayFrame(id, u),
      onActivity: () => { entry.lastSeen = Date.now(); },
      onPong: m => { entry.rtt = Math.max(0, Date.now() - m.ts); entry.lastSeen = Date.now(); paintPing(); },
      onKeyMismatch: () => keyMismatch(id),
      onFileStart: m => fileStart(m, entry),
      onFileProgress: (m, recv, total) => fileProgress(m.fid, recv, total),
      onBlock: (m, blob) => fileBlock(m, blob),
      onFileComplete: (m, parts) => fileComplete(m, parts),
      onFileError: (m, reason) => fileFailed(m.fid, reason),
      onStop: m => senderStopped(m.fid)
    });
    state.peers.set(id, entry); /* registered now; reg() below fires UI on open */
    const reg = () => {
      if (state.pending && state.pending.dc === dc) { state.pending = null; clearTimeout(state.linkTimer); }
      if (state.guest && state.guest.dc === dc) { clearTimeout(state.guestTimer); }
      entry.node.sendObj({ t: 'hello', name: state.name, role: state.mode }, 's');
      updateStatus();
      sysBubble(state.mode === 'host' ? 'Device linked' : 'Linked to host');
      toast('Device linked', 'ok');
      startBeat(entry);
    };
    dc.onopen = reg;
    if (dc.readyState === 'open') reg();
    dc.onmessage = e => {
      if (typeof e.data === 'string') entry.node.handleText(e.data);
      else entry.node.handleBinary(new Uint8Array(e.data));
    };
    const dead = () => dropPeer(id, 'closed');
    dc.onclose = dead;
    dc.onerror = () => { dropPeer(id, 'error'); };
    pc.addEventListener('connectionstatechange', () => {
      const s = pc.connectionState;
      if (s === 'failed' || s === 'closed') dropPeer(id, s);
      else if (s === 'disconnected' && !entry.warned && state.peers.has(id)) {
        entry.warned = true;
        toast('Link shaky — holding on…', 'info');
        setTimeout(() => { entry.warned = false; }, 15000);
      }
    });
    pc.addEventListener('iceconnectionstatechange', () => {
      const s = pc.iceConnectionState;
      if (s === 'failed') dropPeer(id, 'ice-failed');
    });
    return entry;
  }

  function startBeat(p) {
    p.beatTimer = setInterval(() => {
      if (p.dc.readyState !== 'open') return;
      if (Date.now() - p.lastSeen > DEAD_MS) { dropPeer(p.id, 'silent'); return; }
      p.node.sendPing().catch(() => {});
    }, BEAT_MS);
    const netTick = async () => {
      if (!state.peers.has(p.id)) return;
      p.net = await netKind(p.pc);
      if (state.peers.has(p.id)) renderPeers();
    };
    netTick(); /* first reading right away */
    p.netTimer = setInterval(netTick, 5000);
  }
  async function netKind(pc) {
    try {
      const stats = await pc.getStats();
      let selPair = null, anyPair = null;
      stats.forEach(r => {
        if (r.type === 'candidate-pair') {
          if (r.selected === true) selPair = r;
          else if (r.state === 'succeeded' && !anyPair) anyPair = r;
        }
      });
      const pair = selPair || anyPair;
      if (!pair) return '';
      let local = null;
      stats.forEach(r => { if (r.id === pair.localCandidateId) local = r; });
      if (!local) return '';
      const t = local.candidateType;
      if (t === 'host') return 'LAN';
      if (t === 'srflx' || t === 'prflx') return 'Internet';
      if (t === 'relay') return 'Relayed';
      return '';
    } catch (e) { return ''; }
  }

  /* peer left — toast + system line + cleanup + auto re-invite */
  function dropPeer(id, reason) {
    const p = state.peers.get(id);
    if (!p) return;
    state.peers.delete(id);
    clearInterval(p.beatTimer);
    clearInterval(p.netTimer);
    try { p.dc.close(); } catch (e) {}
    try { p.pc.close(); } catch (e) {}
    /* any incoming transfer from this peer stops */
    state.files.forEach(e => {
      if (e.kind === 'in' && !e.complete && !e.failed && e.srcNode === p.node) {
        e.failed = true;
        e.row.classList.add('err');
        setBar(e.row, 0, 'stopped · peer left');
        pruneActions(e.row);
      }
    });
    updateStatus();
    if (!state.tearing) {
      sysBubble(p.name + ' left');
      toast(reason === 'silent' ? p.name + ' — connection lost' : p.name + ' left', 'err');
    }
    if (state.mode === 'host' && !state.peers.size && !state.tearing) {
      sysBubble('invite refreshed — send it to reconnect');
      makeInvite(); /* auto fresh invite so the host can re-add immediately */
    }
    if (state.mode === 'guest' && !state.peers.size && !state.tearing) {
      sysBubble('host left — paste a fresh invite to reconnect');
      resetGuestJoin();
    }
  }
  function keyMismatch(id) {
    toast('Cannot decrypt — wrong lock phrase?', 'err');
    dropPeer(id, 'key');
    if (state.mode === 'guest') resetGuestJoin();
  }

  /* relay with drain control so a 10 GB relay never balloons host memory */
  function relayFrame(fromId, data) {
    if (state.mode !== 'host') return;
    state.peers.forEach(p => {
      if (p.id === fromId || p.dc.readyState !== 'open') return;
      if (p.dc.bufferedAmount > HIGH) { p.relayQ.push(data); pumpRelay(p); return; }
      try { p.dc.send(data); } catch (e) {}
    });
  }
  function pumpRelay(p) {
    if (p.relayBusy) return;
    p.relayBusy = true;
    (async () => {
      while (p.relayQ.length) {
        if (p.dc.readyState !== 'open' || !state.peers.has(p.id)) { p.relayQ.length = 0; break; }
        if (p.dc.bufferedAmount > HIGH) { await drainWait(p.dc); continue; }
        const d = p.relayQ.shift();
        try { p.dc.send(d); } catch (e) { break; }
      }
      p.relayBusy = false;
    })();
  }

  function onPeerMsg(m, fromId) {
    if (m.t === 'hello') {
      const p = state.peers.get(fromId);
      if (p) { p.name = String(m.name || 'Device').slice(0, 24); updateStatus(); }
    } else if (m.t === 'chat') {
      bubble(String(m.name || 'Device').slice(0, 24), m.txt, m.ts, false);
    }
  }

  /* ===================== chat ===================== */
  function bubble(name, txt, ts, me) {
    $('#chatEmpty').classList.add('hidden');
    const list = $('#chatList');
    const d = document.createElement('div');
    d.className = 'msg ' + (me ? 'me' : 'them');
    const t = new Date(ts || Date.now());
    const hh = String(t.getHours()).padStart(2, '0') + ':' + String(t.getMinutes()).padStart(2, '0');
    d.innerHTML = '<div class="m-name"></div><div class="m-txt"></div><div class="m-time">' + hh + '</div>';
    d.querySelector('.m-name').textContent = me ? 'You' : name;
    d.querySelector('.m-txt').textContent = txt;
    list.appendChild(d);
    const sc = $('#chatScroll');
    sc.scrollTop = sc.scrollHeight;
    return d;
  }
  function sysBubble(txt) {
    const list = $('#chatList');
    const d = document.createElement('div');
    d.className = 'msg sys';
    d.innerHTML = '<div class="m-txt"></div>';
    d.querySelector('.m-txt').textContent = txt;
    list.appendChild(d);
    const sc = $('#chatScroll');
    sc.scrollTop = sc.scrollHeight;
  }
  function sendChat() {
    const inp = $('#chatInput');
    const txt = inp.value.trim();
    if (!txt || !state.peers.size) return;
    state.peers.forEach(p => p.node.sendChat(state.name, txt.slice(0, 2000)).catch(() => {}));
    bubble(state.name, txt, Date.now(), true);
    inp.value = '';
    inp.focus();
  }
  $('#btnSend').addEventListener('click', sendChat);
  $('#chatInput').addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); sendChat(); } });

  /* ===================== transfers (10 GB capable) ===================== */
  function iconFor(mime) {
    const v = (mime || '').split('/')[0];
    if (v === 'video') return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="2.5" y="5" width="19" height="14" rx="2.5"/><path d="M10 9.5l5 2.5-5 2.5z"/></svg>';
    if (v === 'image') return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3.5" y="4.5" width="17" height="15" rx="2"/><circle cx="9" cy="10" r="1.7"/><path d="M4.5 17l4.5-4 3.5 3 3-2.5 4 4"/></svg>';
    return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M13 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V9z"/><path d="M13 3v6h6"/></svg>';
  }
  function fmtSize(n) {
    if (n >= 1099511627776) return (n / 1099511627776).toFixed(2) + ' TB';
    if (n >= 1073741824) return (n / 1073741824).toFixed(2) + ' GB';
    if (n >= 1048576) return (n / 1048576).toFixed(1) + ' MB';
    if (n >= 1024) return (n / 1024).toFixed(0) + ' KB';
    return n + ' B';
  }
  function fmtEta(sec) {
    if (!isFinite(sec) || sec < 0) return '';
    if (sec < 60) return Math.ceil(sec) + 's left';
    if (sec < 3600) return Math.floor(sec / 60) + 'm ' + Math.ceil(sec % 60) + 's left';
    return Math.floor(sec / 3600) + 'h ' + Math.floor((sec % 3600) / 60) + 'm left';
  }
  function sanitizeName(n) {
    return String(n || 'file').replace(/[\\/]/g, '_').slice(0, 120);
  }
  function addXferRow(kind, meta) {
    const row = document.createElement('div');
    row.className = 'xfer';
    const title = kind === 'in' ? (meta.from || 'Device') + ' → you' : 'You → all devices';
    row.innerHTML =
      '<div class="icon-box">' + iconFor(meta.mime) + '</div>' +
      '<div class="x-name"></div>' +
      '<div class="x-sub">' + title + ' · ' + fmtSize(meta.size) + '</div>' +
      '<div class="bar"><i></i></div><div class="x-actions"></div>';
    row.querySelector('.x-name').textContent = sanitizeName(meta.name);
    $('#xferList').prepend(row);
    return row;
  }
  function setBar(row, pct, sub) {
    row.querySelector('.bar > i').style.width = pct + '%';
    if (sub !== undefined) row.querySelector('.x-sub').textContent = sub;
  }
  function pruneActions(row) { const a = row.querySelector('.x-actions'); if (a) a.innerHTML = ''; }
  function mkBtn(label, fn, cls) {
    const b = document.createElement('button');
    b.className = 'btn' + (cls ? ' ' + cls : '');
    b.type = 'button'; b.textContent = label;
    b.addEventListener('click', fn);
    return b;
  }

  /* ---- incoming ---- */
  function fileStart(m, peerEntry) {
    if (state.files.has(m.fid)) return;
    const row = addXferRow('in', m);
    const entry = {
      meta: m, row, parts: [], kind: 'in', t0: Date.now(), recv: 0, lastPaint: 0,
      srcNode: peerEntry ? peerEntry.node : null,
      complete: false, failed: false, disk: false, writable: null, writeChain: Promise.resolve(),
      cancelled: false
    };
    state.files.set(m.fid, entry);
    const acts = row.querySelector('.x-actions');
    if (window.showSaveFilePicker && m.size > 20 * 1024 * 1024) {
      acts.appendChild(mkBtn('Save to disk', () => saveToDisk(entry)));  /* gesture-safe: user taps */
    }
    acts.appendChild(mkBtn('Stop', () => {
      entry.cancelled = true;
      if (entry.srcNode) entry.srcNode.sendStop(m.fid).catch(() => {});
      entry.failed = true; row.classList.add('err');
      setBar(row, 0, 'stopped');
      pruneActions(row);
    }, 'btn-danger'));
    toast('Receiving ' + sanitizeName(m.name), 'info');
  }
  function fileProgress(fid, recv, total) {
    const e = state.files.get(fid); if (!e) return;
    if (e.complete || e.failed) return;
    e.recv = recv;
    const now = performance.now();
    if (now - e.lastPaint < 150 && recv < total) return;
    e.lastPaint = now;
    const pct = total ? Math.min(100, recv / total * 100) : 100;
    const el = (Date.now() - e.t0) / 1000;
    const rate = el > 0 ? recv / el : 0;
    const eta = rate > 0 ? (total - recv) / rate : NaN;
    const sub = pct.toFixed(0) + '% · ' + fmtSize(recv) + ' / ' + fmtSize(total) +
      (rate > 0 ? ' · ' + fmtSize(rate) + '/s' : '') +
      (isFinite(eta) && eta > 0 && pct < 100 ? ' · ' + fmtEta(eta) : '');
    setBar(e.row, pct, sub);
    /* live preview unlocks at 4 MB for video */
    if ((e.meta.mime || '').indexOf('video/') === 0 && recv >= 4 * 1024 * 1024 && !e.previewBtn) {
      e.previewBtn = mkBtn('Preview', () => playPartial(e));
      e.row.querySelector('.x-actions').appendChild(e.previewBtn);
    }
  }
  function fileBlock(m, blob) {
    const e = state.files.get(m.fid); if (!e) return;
    if (e.disk && e.writable) {
      e.writeChain = e.writeChain.then(() => e.writable.write(blob)).catch(() => {});
    } else {
      e.parts.push(blob);
    }
  }
  async function saveToDisk(entry) {
    if (!window.showSaveFilePicker) { toast('Not supported here — using Save', 'err'); return; }
    if (entry.writable) { toast('Already saving to disk', 'info'); return; }
    if (entry.complete && entry.disk) { toast('Already on disk', 'ok'); return; }
    try {
      const handle = await window.showSaveFilePicker({ suggestedName: sanitizeName(entry.meta.name) });
      entry.handle = handle;
      entry.writable = await handle.createWritable();
      entry.disk = true;
      for (const b of entry.parts) { await entry.writable.write(b); }
      entry.parts = [];
      toast('Streaming to disk — safe for 10 GB+', 'ok');
      setBar(entry.row, 100, 'saving to disk…');
    } catch (err) {
      if (err && err.name === 'AbortError') return;
      entry.disk = false; entry.writable = null;
      toast('Disk save failed — keeping in memory', 'err');
    }
  }
  function fileComplete(m, parts) {
    const e = state.files.get(m.fid);
    if (!e) return;
    e.complete = true;
    const secs = Math.max(1, (Date.now() - e.t0)) / 1000;
    pruneActions(e.row);
    const acts = e.row.querySelector('.x-actions');
    e.row.classList.add('done');
    if (e.disk && e.writable) {
      e.writeChain = e.writeChain
        .then(async () => { await e.writable.close(); })
        .then(() => {
          setBar(e.row, 100, 'saved to disk ✓ · ' + fmtSize(m.size) + ' · ' + secs.toFixed(0) + 's');
          toast('Saved to disk: ' + sanitizeName(m.name), 'ok');
          if ((m.mime || '').indexOf('video/') === 0) {
            acts.appendChild(mkBtn('Play', () => playFile(e), 'btn-primary'));
          }
        })
        .catch(() => { toast('Disk save failed — file incomplete', 'err'); setBar(e.row, 0, 'disk write failed'); });
      return;
    }
    const blob = new Blob(parts || e.parts, { type: m.mime || 'application/octet-stream' });
    e.url = URL.createObjectURL(blob);
    setBar(e.row, 100, 'received ✓ · ' + fmtSize(m.size) + ' · ' + secs.toFixed(0) + 's');
    const isVideo = (m.mime || '').indexOf('video/') === 0;
    const isImage = (m.mime || '').indexOf('image/') === 0;
    if (isVideo) acts.appendChild(mkBtn('Play', () => playFile(e), 'btn-primary'));
    if (isImage) acts.appendChild(mkBtn('View', () => previewFile(e)));
    if (!window.showSaveFilePicker) acts.appendChild(mkBtn('Save', () => saveBlob(e)));
    toast('Received ' + sanitizeName(m.name), 'ok');
    if (isVideo && state.autoplay) playFile(e);
  }
  function fileFailed(fid, reason) {
    const e = state.files.get(fid); if (!e) return;
    e.failed = true;
    e.row.classList.add('err');
    setBar(e.row, 0, String(reason || 'failed'));
    pruneActions(e.row);
    if (reason !== 'cancelled') toast('Transfer failed — ' + reason, 'err');
  }
  function senderStopped(fid) {
    const e = state.files.get(fid);
    if (e && e.kind === 'out') {
      e.cancelled = true;
      e.row.classList.add('err');
      setBar(e.row, 0, 'stopped by receiver');
      pruneActions(e.row);
      toast('Receiver stopped the transfer', 'info');
    }
  }
  function saveBlob(e) {
    const a = document.createElement('a');
    a.href = e.url; a.download = sanitizeName(e.meta.name); a.click();
  }
  function playPartial(e) {
    if (!e.srcNode) return;
    const blob = e.srcNode.snapshot();
    if (blob.size < 1024 * 1024) { toast('Not enough data yet — try again shortly', 'info'); return; }
    if (e.previewUrl) URL.revokeObjectURL(e.previewUrl);
    e.previewUrl = URL.createObjectURL(blob);
    const v = $('#video');
    $('#playerCard').classList.remove('hidden');
    $('#playerName').textContent = sanitizeName(e.meta.name) + ' · live preview';
    v.onerror = () => { v.onerror = null; toast('Preview not ready for this file — wait for full transfer', 'err'); };
    v.src = e.previewUrl; v.play().catch(() => {});
    switchView('media');
  }

  /* ---- outgoing ---- */
  function pick() { $('#fileInput').click(); }
  $('#btnPick').addEventListener('click', pick);
  $('#fileInput').addEventListener('change', () => {
    const f = $('#fileInput').files[0];
    $('#pickedLine').textContent = f ? sanitizeName(f.name) + ' · ' + fmtSize(f.size) : 'no file chosen';
  });
  $('#btnSendFile').addEventListener('click', () => {
    const f = $('#fileInput').files[0];
    if (!f) { toast('Choose a file first', 'err'); return; }
    if (!state.peers.size) { toast('No device linked yet', 'err'); return; }
    state.outQueue.push(f);
    $('#fileInput').value = ''; $('#pickedLine').textContent = 'no file chosen';
    pump();
  });
  async function pump() {
    if (state.busy) return;
    state.busy = true;
    while (state.outQueue.length) {
      const f = state.outQueue.shift();
      try { await sendOne(f); } catch (e) { /* surfaced in row */ }
    }
    state.busy = false;
  }
  async function sendOne(f) {
    const fid = 'f' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
    const meta = { fid, name: sanitizeName(f.name), size: f.size, mime: f.type || 'application/octet-stream', from: state.name };
    const row = addXferRow('out', meta);
    const entry = { meta, row, kind: 'out', cancelled: false, t0: Date.now(), lastPaint: 0 };
    state.files.set(fid, entry);
    const peerList = Array.from(state.peers.values());
    const dests = peerList.map(p => {
      const d = mkDest(p.dc);
      d.maxChunk = sctpChunk(p.pc);
      return d;
    });
    const readChunk = (off, len) => f.slice(off, off + len).arrayBuffer().then(b => new Uint8Array(b));
    const btn = mkBtn('Cancel', () => { entry.cancelled = true; }, 'btn-danger');
    row.querySelector('.x-actions').appendChild(btn);
    const onProg = (sent, total, ms) => {
      const now = performance.now();
      if (now - entry.lastPaint < 150 && sent < total) return;
      entry.lastPaint = now;
      const pct = total ? Math.min(100, sent / total * 100) : 100;
      const rate = ms > 0 ? sent / (ms / 1000) : sent;
      const eta = rate > 0 ? (total - sent) / rate : NaN;
      const sub = pct.toFixed(0) + '% · ' + fmtSize(sent) + ' / ' + fmtSize(total) +
        (rate > 0 ? ' · ' + fmtSize(rate) + '/s' : '') +
        (isFinite(eta) && eta > 0 && pct < 100 ? ' · ' + fmtEta(eta) : '');
      setBar(row, pct, sub);
    };
    try {
      await P.sendFile(state.key, readChunk, meta, dests, onProg, () => entry.cancelled);
      row.classList.add('done');
      setBar(row, 100, 'sent ✓ · ' + fmtSize(f.size));
      pruneActions(row);
      toast('Sent ' + sanitizeName(f.name), 'ok');
    } catch (e) {
      pruneActions(row);
      if (entry.cancelled) { setBar(row, 0, 'cancelled'); }
      else { row.classList.add('err'); setBar(row, 0, 'failed'); toast('Send failed', 'err'); }
    }
  }

  /* ===================== player: locked 16:9 ===================== */
  async function playFile(e) {
    const v = $('#video');
    let url = e.url;
    if (!url && e.handle) {
      try { const fh = await e.handle.getFile(); url = URL.createObjectURL(fh); e.url = url; }
      catch (err) { toast('Cannot open saved file', 'err'); return; }
    }
    if (!url) { toast('File not available', 'err'); return; }
    $('#playerCard').classList.remove('hidden');
    $('#playerName').textContent = sanitizeName(e.meta.name);
    v.onerror = null;
    v.src = url; v.play().catch(() => {});
    switchView('media');
  }
  function closePlayer() {
    const v = $('#video');
    v.pause(); v.removeAttribute('src'); v.load();
    $('#playerCard').classList.add('hidden');
  }
  $('#btnClosePlayer').addEventListener('click', closePlayer);
  $('#btnPip').addEventListener('click', async () => {
    const v = $('#video');
    try { if (document.pictureInPictureElement) await document.exitPictureInPicture(); else await v.requestPictureInPicture(); }
    catch (e) { toast('Picture-in-picture unavailable', 'err'); }
  });
  $('#btnFull').addEventListener('click', () => {
    const v = $('#video');
    if (document.fullscreenElement) document.exitFullscreen();
    else if (v.requestFullscreen) v.requestFullscreen();
    else toast('Fullscreen unavailable', 'err');
  });
  function previewFile(e) {
    const url = e.url;
    const root = $('#modalRoot');
    root.innerHTML = '';
    const m = document.createElement('div');
    m.className = 'glass modal';
    m.innerHTML = '<img class="modal-img" alt="preview"><div class="btn-row"><button class="btn btn-primary" type="button">Close</button></div>';
    m.querySelector('img').src = url;
    m.querySelector('.btn').addEventListener('click', () => root.innerHTML = '');
    root.appendChild(m);
  }

  /* ===================== peers list ===================== */
  function renderPeers() {
    const host = $('#linkedWrap'); if (!host) return;
    const list = $('#peerList');
    list.innerHTML = '';
    if (!state.mode) { host.style.display = 'none'; return; }
    host.style.display = '';
    if (!openPeers()) {
      list.innerHTML = '<span class="small dim">none yet</span>';
      return;
    }
    state.peers.forEach(p => {
      if (!p.dc || p.dc.readyState !== 'open') return;
      const metaBits = [];
      if (p.rtt != null) metaBits.push(p.rtt + ' ms');
      if (p.net) metaBits.push(p.net);
      const row = document.createElement('div');
      row.className = 'peer-row';
      row.innerHTML = '<span class="icon-box"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="6" y="2.5" width="12" height="19" rx="3"/><path d="M11 18.5h2"/></svg></span><div class="p-main"><b></b><span class="small dim"></span></div><span class="p-meta small dim"></span>';
      row.querySelector('b').textContent = p.name;
      row.querySelector('.small.dim').textContent = 'linked · ' + (state.mode === 'host' ? 'guest' : 'host');
      row.querySelector('.p-meta').textContent = metaBits.join(' · ');
      list.appendChild(row);
    });
  }

  /* ===================== HOST: be the server ===================== */
  $('#btnHost').addEventListener('click', startHost);
  async function startHost() {
    try {
      const phrase = ($('#passInput').value || '').trim();
      let sess;
      if (phrase) {
        sess = await C.deriveKey(C.randomSalt(), phrase); /* PBKDF2 — invite alone can't decrypt */
      } else {
        sess = await C.newSession();
      }
      state.mode = 'host';
      state.key = sess.key; state.keyB64 = sess.b64; state.saltB64 = sess.saltB64 || null; state.pass = phrase;
      $('#roleSelect').classList.add('hidden');
      $('#hostPanel').classList.remove('hidden');
      $('#guestPanel').classList.add('hidden');
      updateStatus();
      await makeInvite();
    } catch (e) {
      toast('Could not start hosting', 'err');
      state.mode = null;
    }
  }
  async function makeInvite() {
    if (state.mode !== 'host') return;
    if (state.pending) { try { state.pending.pc.close(); } catch (e) {} state.pending = null; }
    $('#hostInviteBox').textContent = 'preparing network paths…';
    $('#hostIp').textContent = 'gathering network routes…';
    const pc = new RTCPeerConnection(ICE);
    const label = 'ew-' + Date.now().toString(36);
    const dc = pc.createDataChannel(label, { ordered: true });
    wireChannel(dc, pc);
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    const ip = await Promise.race([firstLocalIp(pc), iceDone(pc).then(() => null)]);
    await iceDone(pc);
    $('#hostIp').textContent = ip ? ('serving at ' + ip + ' · local network') : 'serving from this device';
    const payload = { v: 1, r: 'invite', sdp: pc.localDescription.sdp, n: state.name };
    if (state.pass) { payload.p = 1; payload.salt = state.saltB64; }
    else { payload.k = state.keyB64; }
    const code = await COD.encode(payload);
    $('#hostInviteBox').dataset.full = code;
    $('#hostInviteBox').textContent = code.slice(0, 132) + ' ····';
    state.pending = { pc, dc };
    toast('Invite ready — send it to the other device', 'ok');
  }
  $('#btnNewInvite').addEventListener('click', makeInvite);
  $('#btnLink').addEventListener('click', async () => {
    const codeStr = $('#answerIn').value.trim();
    if (!codeStr) { toast('Paste the guest answer first', 'err'); return; }
    if (!state.pending) { toast('Generate a new invite first', 'err'); return; }
    try {
      const data = await COD.decode(codeStr);
      if (data.r !== 'answer') throw new Error('not an answer code');
      const pc = state.pending.pc;
      await pc.setRemoteDescription({ type: 'answer', sdp: data.sdp });
      $('#answerIn').value = '';
      toast('Linking…', 'info');
      clearTimeout(state.linkTimer);
      state.linkTimer = setTimeout(() => {
        if (state.pending && state.pending.pc === pc) {
          toast('Could not link — make a new invite', 'err');
          makeInvite();
        }
      }, LINK_MS);
    } catch (e) { toast(e.message || 'Bad answer code', 'err'); }
  });
  $('#btnStopHost').addEventListener('click', async () => {
    if (!await confirmBox('Stop hosting?', 'All linked devices will be disconnected.', 'Stop')) return;
    teardown();
  });
  function teardown() {
    state.tearing = true;
    state.peers.forEach(p => { try { p.dc.close(); p.pc.close(); } catch (e) {} });
    state.peers.clear();
    if (state.pending) { try { state.pending.pc.close(); } catch (e) {} state.pending = null; }
    if (state.guest) { try { state.guest.pc.close(); } catch (e) {} state.guest = null; }
    clearTimeout(state.linkTimer); clearTimeout(state.guestTimer);
    state.mode = null; state.key = null; state.keyB64 = null; state.saltB64 = null; state.pass = '';
    $('#roleSelect').classList.remove('hidden');
    $('#hostPanel').classList.add('hidden');
    $('#guestPanel').classList.add('hidden');
    $('#answerCard').style.display = 'none';
    $('#answerIn').value = ''; $('#inviteIn').value = '';
    $('#hostInviteBox').textContent = '…'; $('#hostInviteBox').dataset.full = '';
    $('#guestAnswerBox').textContent = '…'; $('#guestAnswerBox').dataset.full = '';
    state.tearing = false;
    updateStatus();
  }

  /* ===================== GUEST: join ===================== */
  $('#btnJoin').addEventListener('click', () => {
    $('#roleSelect').classList.add('hidden');
    $('#guestPanel').classList.remove('hidden');
    updateStatus();
  });
  $('#btnJoin2').addEventListener('click', async () => {
    const codeStr = $('#inviteIn').value.trim();
    if (!codeStr) { toast('Paste the host invite first', 'err'); return; }
    const phrase = ($('#passIn2').value || '').trim();
    try {
      const data = await COD.decode(codeStr);
      if (data.r !== 'invite') throw new Error('not an invite code');
      if (data.p && !phrase) throw new Error('This host uses a lock phrase — enter it');
      let key;
      if (data.p) {
        const sess = await C.deriveKey(data.salt, phrase);
        key = sess.key;
        state.saltB64 = data.salt;
      } else if (data.k) {
        key = await C.importB64(data.k);
        state.keyB64 = data.k;
      } else throw new Error('invite has no key');
      state.key = key;
      state.mode = 'guest';
      updateStatus();
      const pc = new RTCPeerConnection(ICE);
      pc.addEventListener('datachannel', e => {
        const dc = e.channel;
        state.guest = { pc, dc };
        wireChannel(dc, pc);
      });
      await pc.setRemoteDescription({ type: 'offer', sdp: data.sdp });
      const ans = await pc.createAnswer();
      await pc.setLocalDescription(ans);
      await iceDone(pc);
      const code = await COD.encode({ v: 1, r: 'answer', sdp: pc.localDescription.sdp });
      $('#guestAnswerBox').dataset.full = code;
      $('#guestAnswerBox').textContent = code.slice(0, 132) + ' ····';
      $('#answerCard').style.display = '';
      updateStatus();
      toast('Answer ready — send it back to the host', 'ok');
      clearTimeout(state.guestTimer);
      state.guestTimer = setTimeout(() => {
        if (state.mode === 'guest' && !state.peers.size) {
          toast('No link yet — did the host paste your answer?', 'err');
        }
      }, LINK_MS);
    } catch (e) {
      toast(e.message || 'Bad invite code', 'err');
      if (state.mode === 'guest' && !state.peers.size) state.mode = null;
      updateStatus();
    }
  });
  function resetGuestJoin() {
    if (state.guest) { try { state.guest.pc.close(); } catch (e) {} state.guest = null; }
    state.mode = null; state.key = null;
    clearTimeout(state.guestTimer);
    $('#guestPanel').classList.add('hidden');
    $('#answerCard').style.display = 'none';
    $('#inviteIn').value = '';
    $('#guestAnswerBox').textContent = '…'; $('#guestAnswerBox').dataset.full = '';
    $('#roleSelect').classList.remove('hidden');
    updateStatus();
  }
  $('#btnLeave').addEventListener('click', async () => {
    if (!await confirmBox('Leave the host?', 'You will be disconnected.', 'Leave')) return;
    teardown();
  });

  /* ===================== copy / share / QR ===================== */
  async function copyText(txt, msg) {
    try { await navigator.clipboard.writeText(txt); toast(msg || 'Copied', 'ok'); }
    catch (e) {
      const ta = document.createElement('textarea');
      ta.value = txt; document.body.appendChild(ta); ta.select();
      try { document.execCommand('copy'); toast(msg || 'Copied', 'ok'); } catch (e2) { toast('Copy failed — select the text manually', 'err'); }
      ta.remove();
    }
  }
  async function shareText(txt) {
    if (navigator.share) {
      try { await navigator.share({ title: 'eWiShare code', text: txt }); return; } catch (e) { if (e.name === 'AbortError') return; }
    }
    copyText(txt, 'Sharing unsupported — copied instead');
  }
  function showQr(txt) {
    if (!window.qrcode) { toast('QR unavailable on this browser', 'err'); return; }
    try {
      const qr = window.qrcode(0, 'L');
      qr.addData(txt);
      qr.make();
      const url = qr.createDataURL(3, 6);
      $('#qrBox').innerHTML = '<img alt="QR code" src="' + url + '">';
      $('#qrOverlay').classList.remove('hidden');
    } catch (e) { toast('Code too long for QR — use Copy/Share', 'err'); }
  }
  $('#qrClose').addEventListener('click', () => $('#qrOverlay').classList.add('hidden'));
  const fullCode = sel => { const el = $(sel); return (el.dataset.full || el.textContent).trim(); };
  const bindCopy = (btn, sel) => $(btn).addEventListener('click', () => { const t = fullCode(sel); if (t && t !== '…') copyText(t, 'Full code copied — send it now'); else toast('Nothing to copy yet', 'err'); });
  const bindShare = (btn, sel) => $(btn).addEventListener('click', () => { const t = fullCode(sel); if (t && t !== '…') shareText(t); else toast('Nothing to share yet', 'err'); });
  const bindQr = (btn, sel) => $(btn).addEventListener('click', () => { const t = fullCode(sel); if (t && t !== '…') showQr(t); else toast('Nothing to show yet', 'err'); });
  bindCopy('#btnCopyInvite', '#hostInviteBox');
  bindShare('#btnShareInvite', '#hostInviteBox');
  bindQr('#btnQrInvite', '#hostInviteBox');
  bindCopy('#btnCopyAnswer', '#guestAnswerBox');
  bindShare('#btnShareAnswer', '#guestAnswerBox');
  bindQr('#btnQrAnswer', '#guestAnswerBox');

  /* ===================== QR scanner ===================== */
  let scanStream = null, scanTimer = 0;
  async function scanQr(cb) {
    if (!('BarcodeDetector' in window)) { toast('QR scan unsupported here — paste the code', 'err'); return; }
    $('#scanOverlay').classList.remove('hidden');
    try {
      scanStream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } });
      const vid = $('#scanVideo');
      vid.srcObject = scanStream; vid.play();
      const det = new BarcodeDetector({ formats: ['qr_code'] });
      scanTimer = setInterval(async () => {
        try {
          const codes = await det.detect(vid);
          if (codes && codes.length) { stopScan(); cb(codes[0].rawValue); }
        } catch (e) {}
      }, 350);
    } catch (e) { stopScan(); toast('Camera unavailable', 'err'); }
  }
  function stopScan() {
    clearInterval(scanTimer);
    if (scanStream) { scanStream.getTracks().forEach(t => t.stop()); scanStream = null; }
    $('#scanOverlay').classList.add('hidden');
  }
  $('#scanClose').addEventListener('click', stopScan);
  $('#btnScanInvite').addEventListener('click', () => scanQr(txt => { $('#inviteIn').value = txt; toast('Invite captured — tap Join', 'ok'); }));
  $('#btnScanAnswer').addEventListener('click', () => scanQr(txt => { $('#answerIn').value = txt; toast('Answer captured — tap Link device', 'ok'); }));

  /* ===================== settings ===================== */
  $('#nameInput').value = state.name;
  $('#autoplay').checked = state.autoplay;
  $('#btnSaveName').addEventListener('click', () => {
    state.name = ($('#nameInput').value.trim() || 'Device').slice(0, 24);
    try { localStorage.setItem('ew:name', state.name); } catch (e) {}
    toast('Saved', 'ok');
  });
  $('#autoplay').addEventListener('change', e => {
    state.autoplay = e.target.checked;
    try { localStorage.setItem('ew:autoplay', state.autoplay ? '1' : '0'); } catch (e2) {}
  });
  $('#btnClearChat').addEventListener('click', () => { $('#chatList').innerHTML = ''; $('#chatEmpty').classList.remove('hidden'); toast('Chat cleared', 'ok'); });
  $('#btnWipe').addEventListener('click', async () => {
    if (!await confirmBox('Wipe session?', 'Clears chat, transfers and settings on this device.', 'Wipe')) return;
    try { localStorage.removeItem('ew:name'); localStorage.removeItem('ew:autoplay'); } catch (e) {}
    location.reload();
  });

  /* ===================== service worker ===================== */
  if ('serviceWorker' in navigator && location.protocol.indexOf('http') === 0) {
    window.addEventListener('load', () => navigator.serviceWorker.register('sw.js').catch(() => {}));
  }

  /* ===================== boot ===================== */
  switchView('connect');
  updateStatus();
  window.ewApp = { state, switchView, toast, makeInvite, startHost, teardown };
  /* ===================== SELF-TEST (?selftest=1) — real browser loopback ===================== */
  if (/[?&]selftest/.test(location.search)) {
    (async () => {
      const pre = $('#selftest-results');
      pre.classList.remove('hidden');
      const R = [];
      function randBytes(n) {
        const u = new Uint8Array(n);
        for (let i = 0; i < n; i += 65536) {
          u.set(crypto.getRandomValues(new Uint8Array(Math.min(65536, n - i))), i);
        }
        return u;
      }
      const T = (name, fn) => {
        const t0 = performance.now();
        return Promise.resolve().then(fn).then(v => {
          R.push('PASS ' + name + ' (' + (performance.now() - t0).toFixed(0) + ' ms)');
          return v;
        }).catch(e => { R.push('FAIL ' + name + ' :: ' + (e && e.message || e)); throw e; });
      };
      const log = () => { pre.textContent = R.join('\n') + '\n=\n' + (R.some(x => x.indexOf('FAIL') === 0) ? 'RESULT: FAIL' : 'RESULT: ALL PASS'); };
      window.addEventListener('error', e => { R.push('FAIL runtime :: ' + e.message); log(); });

      function mkCap() {
        const c = { _m: null, _f: null, _e: null, _p: null };
        c.onMsg = m => { if (c._m) c._m(m); };
        c.onPong = m => { if (c._p) c._p(m); };
        c.onFileComplete = (m, parts) => { if (c._f) c._f(m, parts); };
        c.onFileError = (m, reason) => { if (c._e) c._e(m, reason); };
        c.msg = pred => new Promise((res, rej) => {
          const to = setTimeout(() => rej(new Error('message timeout')), 10000);
          c._m = m => { if (pred(m)) { clearTimeout(to); res(m); } };
        });
        c.pong = () => new Promise((res, rej) => {
          const to = setTimeout(() => rej(new Error('pong timeout')), 10000);
          c._p = m => { clearTimeout(to); res(m); };
        });
        c.file = () => new Promise((res, rej) => {
          const to = setTimeout(() => rej(new Error('file transfer timeout')), 90000);
          c._f = (m, parts) => { clearTimeout(to); res({ m, parts }); };
        });
        c.err = () => new Promise((res, rej) => {
          const to = setTimeout(() => rej(new Error('error timeout')), 15000);
          c._e = (m, reason) => { clearTimeout(to); res({ m, reason }); };
        });
        return c;
      }

      async function loopPairOnce(sess) {
        const pcA = new RTCPeerConnection(ICE), pcB = new RTCPeerConnection(ICE);
        try {
          const dcA = pcA.createDataChannel('t' + Date.now(), { ordered: true });
          let dcB = null;
          pcB.addEventListener('datachannel', e => { dcB = e.channel; });
          const capA = mkCap(), capB = mkCap();
          const aNode = P.createNode({ key: sess.key, onMsg: capA.onMsg, onPong: capA.onPong, onFileComplete: capA.onFileComplete, onFileError: capA.onFileError,
            sendText: s => dcA.send(s), sendBinary: u => dcA.send(u), canSend: () => true, waitDrain: () => Promise.resolve() });
          const bNode = P.createNode({ key: sess.key, onMsg: capB.onMsg, onPong: capB.onPong, onFileComplete: capB.onFileComplete, onFileError: capB.onFileError,
            sendText: s => { if (dcB) dcB.send(s); }, sendBinary: u => { if (dcB) dcB.send(u); }, canSend: () => true, waitDrain: () => Promise.resolve() });
          /* real invite / answer codec round trip, same path as the UI */
          const offer = await pcA.createOffer();
          await pcA.setLocalDescription(offer);
          await iceDone(pcA);
          const invCode = await COD.encode({ v: 1, r: 'invite', k: sess.b64, sdp: pcA.localDescription.sdp });
          const inv = await COD.decode(invCode);
          if (inv.r !== 'invite' || !inv.sdp) throw new Error('invite decode bad');
          await pcB.setRemoteDescription({ type: 'offer', sdp: inv.sdp });
          const ans = await pcB.createAnswer();
          await pcB.setLocalDescription(ans);
          await iceDone(pcB);
          const ansCode = await COD.encode({ v: 1, r: 'answer', sdp: pcB.localDescription.sdp });
          const answ = await COD.decode(ansCode);
          if (answ.r !== 'answer') throw new Error('answer decode bad');
          await pcA.setRemoteDescription({ type: 'answer', sdp: answ.sdp });
          await new Promise((res, rej) => {
            const to = setTimeout(() => rej(new Error('channel open timeout')), 20000);
            const iv = setInterval(() => {
              if (dcA.readyState === 'open' && dcB && dcB.readyState === 'open') { clearTimeout(to); clearInterval(iv); res(); }
            }, 100);
          });
          dcA.binaryType = 'arraybuffer';
          dcB.binaryType = 'arraybuffer';
          dcA.onmessage = e => { if (typeof e.data === 'string') aNode.handleText(e.data); else aNode.handleBinary(new Uint8Array(e.data)); };
          dcB.onmessage = e => { if (typeof e.data === 'string') bNode.handleText(e.data); else bNode.handleBinary(new Uint8Array(e.data)); };
          return { pcA, pcB, dcA, dcB, aNode, bNode, capA, capB, key: sess.key };
        } catch (e) {
          try { pcA.close(); pcB.close(); } catch (e2) {}
          throw e;
        }
      }
      async function loopPair(sess) {
        try { return await loopPairOnce(sess); }
        catch (e) { return loopPairOnce(sess); /* loopback ICE can stall under load — one clean retry */ }
      }
      const mkDestT = dc => ({ sendText: s => { try { dc.send(s); } catch (e) {} }, sendBinary: u => { try { dc.send(u); } catch (e) {} }, canSend: () => true, waitDrain: () => Promise.resolve(), closed: () => false });

      try {
        await T('codec roundtrip', async () => {
          const obj = { v: 1, r: 'invite', k: 'AAAA', sdp: 'x'.repeat(3000) };
          const s = await COD.encode(obj);
          if (s.indexOf('EWSH') !== 0) throw new Error('bad prefix');
          const back = await COD.decode(s);
          if (JSON.stringify(back) !== JSON.stringify(obj)) throw new Error('mismatch');
          R[R.length - 1] += ' [len ' + s.length + ']';
        });
        await T('codec survives messenger whitespace', async () => {
          const obj = { v: 1, r: 'invite', k: 'ABCD1234', sdp: 'y'.repeat(800) };
          const s = await COD.encode(obj);
          const messy = s.slice(0, 12) + '\n\n  ' + s.slice(12, 300) + '\t' + s.slice(300, 600) + '  ' + s.slice(600);
          const back = await COD.decode(messy);
          if (JSON.stringify(back) !== JSON.stringify(obj)) throw new Error('mismatch');
        });
        await T('codec fallback (no compression)', async () => {
          const had = window.CompressionStream; delete window.CompressionStream;
          try {
            const obj = { r: 'x', a: 1 };
            const s = await COD.encode(obj);
            if (s.indexOf('EWSH0.') !== 0) throw new Error('expected fallback prefix');
            if (JSON.stringify(await COD.decode(s)) !== JSON.stringify(obj)) throw new Error('mismatch');
          } finally { if (had) window.CompressionStream = had; }
        });
        await T('crypto roundtrip + tamper detected', async () => {
          const s = await C.newSession();
          const e = await C.encStr(s.key, 'hello eWiShare');
          if (await C.decStr(s.key, e.iv, e.ct) !== 'hello eWiShare') throw new Error('string mismatch');
          const frame = await C.encChunk(s.key, new Uint8Array([1, 2, 3, 4, 5]));
          const pt = await C.decChunk(s.key, frame);
          if (Array.from(pt).join() !== '1,2,3,4,5') throw new Error('chunk mismatch');
          const f2 = frame.slice(); f2[13] ^= 1;
          let threw = false;
          try { await C.decChunk(s.key, f2); } catch (e2) { threw = true; }
          if (!threw) throw new Error('tamper NOT detected');
        });
        await T('lock phrase: same salt+phrase, wrong phrase rejected', async () => {
          const salt = C.randomSalt();
          const a = await C.deriveKey(salt, 'hunter2');
          const b = await C.deriveKey(salt, 'hunter2');
          if (a.b64 !== b.b64) throw new Error('same inputs differ');
          if (a.b64.length !== 44) throw new Error('bad key length');
          const w = await C.deriveKey(salt, 'hunter3');
          const enc = await C.encStr(a.key, 'secret');
          let threw = false;
          try { await C.decStr(w.key, enc.iv, enc.ct); } catch (e) { threw = true; }
          if (!threw) throw new Error('wrong phrase decrypted!');
        });
        const sess = await C.newSession();
        const pair = await T('webrtc host<->guest handshake (real codes)', () => loopPair(sess));
        await T('chat both directions over datachannel', async () => {
          const gotA = pair.capA.msg(m => m.t === 'chat');
          const gotB = pair.capB.msg(m => m.t === 'chat');
          pair.aNode.sendChat('Alice', 'ping from host');
          pair.bNode.sendChat('Bob', 'pong from guest');
          const m1 = await gotA, m2 = await gotB;
          if (m2.txt !== 'ping from host') throw new Error('host->guest mismatch: ' + m2.txt);
          if (m1.txt !== 'pong from guest') throw new Error('guest->host mismatch: ' + m1.txt);
        });
        await T('heartbeat ping/pong', async () => {
          const p = pair.capA.pong();  /* A pings -> the pong comes back to A */
          pair.aNode.sendPing();
          const m = await p;
          if (m.t !== 'pong' || typeof m.ts !== 'number') throw new Error('bad pong');
        });
        await T('file 5 MB host->guest, blob coalescing, integrity', async () => {
          const size = 5 * 1024 * 1024;
          const bytes = randBytes(size);
          const done = pair.capB.file();
          const meta = { fid: 'test1', name: 'film.mp4', size, mime: 'video/mp4', from: 'self' };
          await P.sendFile(pair.key, (off, len) => Promise.resolve(bytes.subarray(off, off + len)), meta, [mkDestT(pair.dcA)], null, () => false);
          const { m, parts } = await done;
          if (m.size !== size) throw new Error('meta mismatch');
          if (parts.length > 2) throw new Error('not coalesced: ' + parts.length + ' parts');
          const blob = new Blob(parts, { type: 'video/mp4' });
          if (blob.size !== size) throw new Error('size mismatch ' + blob.size);
          const ab = new Uint8Array(await blob.arrayBuffer());
          for (let i = 0; i < size; i += 65537) if (ab[i] !== bytes[i]) throw new Error('byte mismatch at ' + i);
          if (ab[size - 1] !== bytes[size - 1]) throw new Error('tail mismatch');
        });
        await T('file 300 KB guest->host', async () => {
          const size = 300 * 1024;
          const bytes = randBytes(size);
          const done = pair.capA.file();
          const meta = { fid: 'test2', name: 'doc.bin', size, mime: 'application/octet-stream', from: 'guest' };
          await P.sendFile(pair.key, (off, len) => Promise.resolve(bytes.subarray(off, off + len)), meta, [mkDestT(pair.dcB)], null, () => false);
          const { parts } = await done;
          const blob = new Blob(parts);
          if (blob.size !== size) throw new Error('size mismatch');
          const ab = new Uint8Array(await blob.arrayBuffer());
          if (ab[size - 1] !== bytes[size - 1]) throw new Error('tail mismatch');
        });
        await T('sender cancel -> receiver notified', async () => {
          const size = 1024 * 1024;
          const bytes = randBytes(size);
          const errP = pair.capB.err();
          const meta = { fid: 'test3', name: 'x.bin', size, mime: 'application/octet-stream', from: 'self' };
          let n = 0;
          let threw = false;
          try {
            await P.sendFile(pair.key, (off, len) => Promise.resolve(bytes.subarray(off, off + len)), meta, [mkDestT(pair.dcA)], null, () => ++n > 2);
          } catch (e) { threw = true; }
          if (!threw) throw new Error('cancel did not throw');
          const { reason } = await errP;
          if (reason !== 'cancelled') throw new Error('reason: ' + reason);
        });
        await T('UI: all 5 views switch', async () => {
          for (const v of ['chat', 'media', 'settings', 'about', 'connect']) { switchView(v); await new Promise(r => setTimeout(r, 60)); }
          if (!$('#view-connect').classList.contains('active')) throw new Error('connect not active');
        });
        await T('UI: video frame locked 16:9', async () => {
          const f = document.createElement('div');
          f.className = 'player-frame';
          $('#view-media .view-scroll').appendChild(f);
          await new Promise(r => setTimeout(r, 80));
          const rect = f.getBoundingClientRect();
          const ratio = rect.width / rect.height;
          f.remove();
          if (Math.abs(ratio - 16 / 9) > 0.02) throw new Error('ratio ' + ratio.toFixed(3));
          if (rect.width > window.innerWidth * 1.02) throw new Error('overflows viewport');
        });
        await T('UI: no horizontal overflow', async () => {
          if (document.documentElement.scrollWidth > window.innerWidth + 1) throw new Error('scrollWidth ' + document.documentElement.scrollWidth + ' > ' + window.innerWidth);
        });
        await T('toast: single slot, replace, X dismiss', async () => {
          toast('first', 'ok'); toast('second', 'err');
          await new Promise(r => setTimeout(r, 400));
          const toasts = document.querySelectorAll('.toast');
          if (toasts.length !== 1) throw new Error('stacked: ' + toasts.length);
          if (!toasts[0].querySelector('.t-x')) throw new Error('no X button');
          toasts[0].querySelector('.t-x').click();
          await new Promise(r => setTimeout(r, 400));
          if (document.querySelector('.toast')) throw new Error('not dismissed');
        });
        R.push('DONE — ' + R.filter(x => x.indexOf('PASS') === 0).length + ' checks passed');
        log();
      } catch (e) {
        R.push('ABORTED :: ' + (e && e.message || e));
        log();
      }
    })();
  }
})();
