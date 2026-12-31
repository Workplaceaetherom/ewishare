/* eWiShare — app.js
   UI glue: sectioned SPA, host/join pairing (QR + paste), chat, files, films,
   settings, single-slot toasts, background hosting notifications with an
   "End hosting" action, wake lock, and session recents. */

import { HostHub, GuestClient, DEFAULT_STUN } from './peer.js';
import { FilmHost, FilmGuest } from './films.js';
import { FileSender, DiskWriter, MemCollector, FsaWriter, fmtBytes, fmtSpeed, fmtEta } from './transfer.js';
import { fnv1a } from './crypto.js';

const $ = s => document.querySelector(s);
const $$ = s => [...document.querySelectorAll(s)];

/* ============================== settings ============================== */
const DEFAULTS = { name: 'Guest-' + Math.random().toString(36).slice(2, 5), chunk: 131072, autoAccept: false, wake: true, notif: true, stun: DEFAULT_STUN.join(',') };
let SET = Object.assign({}, DEFAULTS, safeJSON(localStorage.getItem('ew.set'), {}));
function saveSet() { localStorage.setItem('ew.set', JSON.stringify(SET)); }
function safeJSON(s, fb) { try { const v = JSON.parse(s); return v && typeof v === 'object' ? v : fb; } catch { return fb; } }
let PEER_ID = localStorage.getItem('ew.pid') || ('p' + Math.random().toString(36).slice(2, 9));
localStorage.setItem('ew.pid', PEER_ID);

/* ============================== state ============================== */
const S = {
  role: null,           // 'host' | 'guest'
  hub: null,            // HostHub (host)
  guest: null,          // GuestClient (guest)
  link: null,           // guest's single link
  filmHost: null,
  filmGuest: null,
  hosting: false,
  films: new Map(),      // host: fid -> {file|handle, meta}
  recv: new Map(),       // fidHash -> incoming file receiver
  wakes: []
};
window.EW = S; // automation/testing hook

/* ============================== toast (single slot) ============================== */
let toastTimer = null;
function toast(msg, kind = 'info', ms = 4200) {
  const box = $('#toast');
  $('#toastMsg').textContent = String(msg || '');
  box.className = 'toast show ' + kind;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => hideToast(), ms);
}
function hideToast() {
  const box = $('#toast');
  box.className = 'toast';
  clearTimeout(toastTimer);
}
function wireToast() {
  $('#toastX').addEventListener('click', hideToast);
  const box = $('#toast');
  let sx = 0, sy = 0;
  box.addEventListener('touchstart', e => { sx = e.touches[0].clientX; sy = e.touches[0].clientY; }, { passive: true });
  box.addEventListener('touchmove', e => {
    const dx = e.touches[0].clientX - sx, dy = e.touches[0].clientY - sy;
    if (Math.abs(dx) > 56 || Math.abs(dy) > 56) hideToast();
  }, { passive: true });
}

/* ============================== navigation ============================== */
function nav(sec) {
  $$('main > section').forEach(s => s.hidden = s.id !== 'sec-' + sec);
  $$('.tabbar .tab').forEach(b => b.classList.toggle('on', b.dataset.sec === sec));
  if (sec === 'chat') setTimeout(() => $('#chatLog').scrollTop = 1e9, 30);
}
function wireNav() { $$('.tabbar .tab').forEach(b => b.addEventListener('click', () => nav(b.dataset.sec))); }

/* ============================== status ============================== */
function setStatus(txt, kind) {
  $('#connState').textContent = txt;
  $('#connState').dataset.kind = kind || '';
}
function refreshPeerList() {
  const el = $('#peerList');
  if (!el) return;
  const names = [];
  if (S.role === 'host' && S.hub) {
    for (const p of S.hub.peers.values()) names.push(esc(p.name));
    $('#viewersChip').textContent = S.hub.viewers + ' watching';
    $('#viewersChip').hidden = false;
  } else if (S.role === 'guest' && S.link && !S.link.dead) {
    names.push(esc(S.link.name || 'Host'));
    $('#viewersChip').hidden = true;
  } else $('#viewersChip').hidden = true;
  const card = $('#peersCard');
  if (card) card.hidden = !S.role;
  el.innerHTML = names.length ? names.map(n => `<span class="peer-chip">${n}</span>`).join('') : '<span class="dim">No one connected yet</span>';
}

/* ============================== QR ============================== */
function drawQR(canvas, str) {
  try {
    const qr = window.qrcode(0, 'M');
    qr.addData(str);
    qr.make();
    const n = qr.getModuleCount();
    const cell = Math.max(2, Math.floor(320 / n));
    const pad = 8;
    canvas.width = n * cell + pad * 2; canvas.height = n * cell + pad * 2;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#0b1020'; ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.fillStyle = '#e8edf7';
    for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (qr.isDark(r, c)) ctx.fillRect(pad + c * cell, pad + r * cell, cell, cell);
    canvas.hidden = false;
    return true;
  } catch (e) {
    canvas.hidden = true;
    return false;
  }
}

/* ============================== camera scanner ============================== */
let scanStop = null;
function openScanner(onCode, title) {
  if (!('BarcodeDetector' in window)) { toast('QR camera not supported here — paste the code instead', 'err'); return; }
  const m = $('#scanModal');
  $('#scanTitle').textContent = title;
  m.hidden = false;
  let stop = false, stream = null;
  scanStop = () => { stop = true; try { stream && stream.getTracks().forEach(t => t.stop()); } catch {} m.hidden = true; };
  $('#scanStopBtn').onclick = () => scanStop();
  (async () => {
    try {
      stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } });
      const v = $('#scanVideo'); v.srcObject = stream; v.play();
      const det = new BarcodeDetector({ formats: ['qr_code'] });
      const poll = async () => {
        if (stop) return;
        try { const codes = await det.detect(v); if (codes.length) { const text = codes[0].rawValue; scanStop(); onCode(text); return; } } catch {}
        setTimeout(poll, 350);
      };
      poll();
    } catch { scanStop(); toast('Camera unavailable — paste the code instead', 'err'); }
  })();
}

/* ============================== chat ============================== */
function chatLine(name, text, cls) {
  const row = document.createElement('div');
  row.className = 'chat-line ' + (cls || '');
  const who = document.createElement('span'); who.className = 'who'; who.textContent = name;
  const msg = document.createElement('span'); msg.className = 'msg'; msg.textContent = text;
  row.append(who, msg);
  const log = $('#chatLog');
  log.append(row);
  if (log.children.length > 300) log.firstElementChild.remove();
  log.scrollTop = 1e9;
  if (document.hidden && SET.notif && 'serviceWorker' in navigator && Notification.permission === 'granted') {
    navigator.serviceWorker.ready.then(r => r.showNotification('eWiShare — new message', { body: name + ': ' + String(text).slice(0, 80), tag: 'ew-chat', silent: true, icon: './icons/icon-192.png' })).catch(() => {});
  }
}
function sysLine(text) { chatLine('', text, 'sys'); }
function sendChat() {
  const inp = $('#chatInput');
  const text = inp.value.trim().slice(0, 2000);
  if (!text) return;
  inp.value = '';
  if (S.role === 'guest' && S.link) S.link.sendMeta({ t: 'chat', name: SET.name, text }).catch(() => toast('Not connected', 'err'));
  else if (S.role === 'host' && S.hub) { S.hub.broadcast({ t: 'chat', name: SET.name + ' (host)', text }); }
  else { toast('Connect first', 'err'); return; }
  chatLine(SET.name + ' (host)', text, 'me');
}

/* ============================== meta / bulk dispatchers ============================== */
function appMetaFrom(link, obj) {
  const t = obj.t || '';
  if (t === 'chat') {
    const name = String(obj.name || '?').slice(0, 40);
    const text = String(obj.text || '').slice(0, 2000);
    chatLine(name, text);
    if (S.role === 'host') { // relay to other guests
      for (const p of S.hub.peers.values()) if (p.link !== link) { try { p.link.sendMetaNow(obj); } catch {} }
    }
  } else if (t === 'peer-left') {
    sysLine(String(obj.name || 'someone') + ' left');
    toast(String(obj.name || 'Someone') + ' left the session');
  } else if (t === 'bye') {
    sysLine('Host ended the session');
    toast('Host ended the session');
    cleanupGuest();
  } else if (t === 'hello' || t === '__ping' || t === 'welcome') {
    /* transport level */
  } else if (t === 'file-offer') {
    onFileOffer(link, obj);
  } else if (t === 'file-ack') {
    onFileAck(link, obj);
  } else if (t === 'xfer-end' || t === 'xfer-abort') {
    onXferCtl(obj);
  } else if (t.startsWith('film-')) {
    if (S.role === 'host' && S.filmHost && (t === 'film-req' || t === 'film-open' || t === 'film-close')) {
      S.filmHost._onMeta(link, obj); // host side: serve chunks / track viewers
    } else if (S.filmGuest) {
      S.filmGuest._onMeta(obj);
    }
    if (t === 'film-add') guestHiddenNotify('eWiShare — new film available', String(obj.name || 'Film'));
  }
}
function appBulkFrom(fid, seq, off, u8) {
  const r = S.recv.get(fid);
  if (r) r.deliver(seq, off, u8);
  else if (S.filmGuest) S.filmGuest._onBulk(fid, seq, off, u8);
}

/* ============================== FILE TRANSFER UI ============================== */
function onFileOffer(link, obj) {
  if (typeof obj.fid !== 'string' || typeof obj.size !== 'number' || obj.size < 0) return;
  const meta = { fid: String(obj.fid).slice(0, 64), name: String(obj.name || 'file').slice(0, 200), size: Math.min(obj.size, Number.MAX_SAFE_INTEGER), mime: String(obj.mime || 'application/octet-stream').slice(0, 100), from: String(obj.from || link.name || '').slice(0, 40) };
  if (S.recv.has(fnv1a(meta.fid))) return; // duplicate offer (multi-guest send to host) ignore
  const card = incomingCard(meta);
  card._link = link;
  if (SET.autoAccept) startRecv(meta, 'opfs', card, link);
}
function incomingCard(meta) {
  const el = document.createElement('div');
  el.className = 'card incoming';
  el.innerHTML = `
    <div class="row"><div class="ico">${ICON.file}</div>
      <div class="grow"><div class="ttl" data-t></div><div class="sub dim" data-s></div></div></div>
    <div class="bar"><div class="fill" style="width:0%"></div></div>
    <div class="row gap"><div class="dim small" data-p></div><div class="grow"></div>
      <button class="btn small" data-a="save">Save to device</button>
      <button class="btn small" data-a="cache">Receive in cache</button>
      <button class="btn small ghost" data-a="no">Decline</button></div>`;
  el.querySelector('[data-t]').textContent = meta.name;
  el.querySelector('[data-s]').textContent = meta.from + ' · ' + fmtBytes(meta.size);
  $('#incomingList').prepend(el);
  el.querySelector('[data-a=no]').onclick = () => { linkDecline(meta, el); el.remove(); };
  el.querySelector('[data-a=cache]').onclick = () => startRecv(meta, 'opfs', el, card_link(el));
  el.querySelector('[data-a=save]').onclick = () => startRecv(meta, 'fsa', el, card_link(el));
  return el;
}
function card_link(el) { return el._link || (S.role === 'guest' ? S.link : null); }
function linkDecline(meta, el) {
  const r = S.recv.get(fnv1a(meta.fid));
  const L = (el && el._link) || (S.role === 'guest' ? S.link : null);
  if (r) { try { (L || r.link).sendMetaNow({ t: 'file-ack', fid: meta.fid, ok: false }); } catch {} }
  S.recv.delete(fnv1a(meta.fid));
}
function startRecv(meta, target, el, link) {
  const fhash = fnv1a(meta.fid);
  const r = { meta, el, link, expected: 0, got: 0, writer: null, done: false };
  S.recv.set(fhash, r);
  const p = el.querySelector('[data-p]');
  const fill = el.querySelector('.bar .fill');
  el.addEventListener('xfer-complete', () => completeRecv(r), { once: true });
  (async () => {
    try {
      if (target === 'fsa') r.writer = await new FsaWriter(meta.name, meta.mime).open();
      else if (target === 'opfs') r.writer = await new DiskWriter().open('downloads', meta.fid + '.bin');
      else r.writer = new MemCollector();
    } catch {
      r.writer = new MemCollector();
      toast('Disk save unavailable — receiving in memory', 'err');
    }
    const started = performance.now();
    r.deliver = (seq, off, u8) => {
      if (r.done) return;
      if (seq !== r.expected) { r.done = true; try { r.writer.remove(); } catch {} toast('Transfer error — discarded', 'err'); return; }
      r.expected++; r.got += u8.length;
      r.writer.push(u8).catch(() => {});
      const pct = Math.floor((r.got / meta.size) * 100);
      fill.style.width = pct + '%';
      const bps = r.got / Math.max((performance.now() - started) / 1000, 0.001);
      p.textContent = `${pct}% · ${fmtSpeed(bps)} · ${fmtBytes(r.got)} / ${fmtBytes(meta.size)}`;
    };
    ack();
  })();
  function ack() { try { (link || (S.role === 'guest' ? S.link : null) || r.link).sendMetaNow({ t: 'file-ack', fid: meta.fid, ok: true }); } catch {} }
}
function onXferCtl(obj) {
  const fhash = fnv1a(String(obj.fid || ''));
  const r = S.recv.get(fhash);
  if (!r || r.done) return;
  r.done = true;
  if (obj.t === 'xfer-end' && r.got >= r.meta.size - 1) r.el.dispatchEvent(new CustomEvent('xfer-complete'));
  else { toast('Transfer cancelled by sender', 'err'); r.el.remove(); S.recv.delete(fhash); try { r.writer.remove(); } catch {} }
}
async function completeRecv(r) {
  try {
    const out = await r.writer.close();
    if (r.writer.kind === 'mem') {
      const url = URL.createObjectURL(out);
      r.el.querySelector('[data-p]').textContent = 'Complete';
      const a = document.createElement('a');
      a.href = url; a.download = r.meta.name; a.textContent = 'Save';
      a.className = 'btn small';
      const row = r.el.querySelector('.row.gap');
      row.querySelectorAll('button').forEach(b => b.remove());
      row.append(a);
    } else if (r.writer.kind === 'opfs') {
      r.el.querySelector('[data-p]').textContent = 'Complete — private cache';
      const row = r.el.querySelector('.row.gap');
      row.querySelectorAll('button').forEach(b => b.remove());
      const save = document.createElement('button'); save.className = 'btn small'; save.textContent = 'Save to device';
      save.onclick = async () => {
        try {
          const fw = await new FsaWriter(r.meta.name, r.meta.mime).open();
          const rd = out.stream().getReader();
          for (;;) { const { done, value } = await rd.read(); if (done) break; await fw.push(value); }
          await fw.close(); toast('Saved');
        } catch { toast('Save needs a Chromium browser (File System Access)', 'err'); }
      };
      const del = document.createElement('button'); del.className = 'btn small ghost'; del.textContent = 'Discard';
      del.onclick = async () => { try { await r.writer.remove(); } catch {} r.el.remove(); };
      row.append(save, del);
    } else {
      r.el.querySelector('[data-p]').textContent = 'Saved to device';
      r.el.querySelectorAll('.row.gap button').forEach(b => b.remove());
    }
  } catch { toast('Receive finish failed', 'err'); }
}

/* outgoing */
const PENDING_ACK = new Map(); // fid -> {senders, el}
async function sendFiles(files) {
  const list = [...files];
  if (!list.length) return;
  const links = S.role === 'guest' ? [S.link].filter(Boolean) : S.role === 'host' ? [...S.hub.peers.values()].map(p => p.link) : [];
  if (!links.length || links.some(l => !l || l.dead)) { toast('No one connected yet', 'err'); return; }
  for (const f of list) {
    const fid = 'f' + Math.random().toString(36).slice(2, 9);
    const el = outgoingCard(f);
    const senders = links.map(l => new FileSender(l, f, fid, { chunk: SET.chunk, onProgress: (pct, got, size, bps, secs) => {
      el.fill.style.width = pct + '%';
      el.p.textContent = `${pct}% · ${fmtSpeed(bps)} · ${fmtEta((size - got) / Math.max(bps, 1))} left`;
    }, onDone: () => { el.p.textContent = 'Sent'; } }));
    PENDING_ACK.set(fid, { senders, el });
    for (const l of links) { try { l.sendMetaNow({ t: 'file-offer', fid, name: f.name, size: f.size, mime: f.type, from: SET.name }); } catch {} }
    // safety: if nobody acks within 90s, start anyway or clean up
    setTimeout(() => {
      const p = PENDING_ACK.get(fid);
      if (p && !p.started) { PENDING_ACK.delete(fid); p.el.remove(); toast('No one accepted the file', 'err'); }
    }, 90000);
  }
}
function onFileAck(link, obj) {
  if (typeof obj.fid !== 'string') return;
  const p = PENDING_ACK.get(obj.fid);
  if (!p || p.started) return;
  if (obj.ok) {
    p.started = true;
    PENDING_ACK.delete(obj.fid);
    p.senders.forEach(s => s.run());
  } else {
    PENDING_ACK.delete(obj.fid);
    p.el.remove();
    toast((link && link.name || 'Receiver') + ' declined the file');
  }
}
function outgoingCard(f) {
  const el = document.createElement('div');
  el.className = 'card outgoing';
  el.innerHTML = `<div class="row"><div class="ico">${ICON.file}</div>
    <div class="grow"><div class="ttl"></div><div class="sub dim">${fmtBytes(f.size)}</div></div></div>
    <div class="bar"><div class="fill" style="width:0%"></div></div>
    <div class="row gap"><div class="dim small"></div><div class="grow"></div></div>`;
  el.querySelector('.ttl').textContent = f.name;
  $('#outgoingList').prepend(el);
  return { el, fill: el.querySelector('.bar .fill'), p: el.querySelector('.row.gap .dim') };
}

/* ============================== HOST ============================== */
async function startHosting() {
  if (S.hosting) return;
  S.role = 'host';
  S.hub = new HostHub({ stun: stunList(), chunk: SET.chunk });
  S.filmHost = new FilmHost(S.hub);
  S.hub.onPeer = async (link, name) => {
    link.onbulk = (fid, seq, off, u8) => appBulkFrom(fid, seq, off, u8); // CRITICAL: bulk frames need routing on the host side too
    sysLine(name + ' joined');
    toast(name + ' joined');
    refreshPeerList();
    // sync existing films to the new guest
    for (const meta of S.filmHost.films.values()) {
      try { link.sendMetaNow({ t: 'film-add', fid: meta.fid, name: meta.name, size: meta.size, mime: meta.mime, allowDl: meta.allowDl, poster: meta.poster }); } catch {}
    }
    setStatus('Hosting', 'ok');
  };
  S.hub.onLeft = (link, why, name) => {
    S.filmHost._dropViewer(link);
    toast((name || 'A guest') + ' left' + (why ? ' (' + why + ')' : ''));
    refreshPeerList();
    renderHostFilms();
  };
  S.hub.onAppMeta = (link, obj) => appMetaFrom(link, obj);
  S.hosting = true;
  setStatus('Hosting', 'ok');
  $('#hostBtn').disabled = true; $('#hostBtn').textContent = 'Hosting…';
  $('#endHostingBtn').hidden = false;
  $('#inviteCard').hidden = false;
  nav('films');
  await refreshInvite();
  requestWake();
  startNotifLoop();
  saveRecent({ role: 'host', films: [...S.filmHost.films.keys()] });
}
async function refreshInvite() {
  if (!S.hub) return;
  const inv = await S.hub.makeInvite();
  S.invite = inv;
  drawQR($('#inviteQr'), inv.payloadStr);
  $('#invitePayload').value = inv.payloadStr;
  $('#hostCode').textContent = 'Session ' + inv.code;
}
async function pasteReply() {
  const str = $('#replyPaste').value.trim();
  if (!str) { toast('Paste the guest reply first', 'err'); return; }
  const r = await S.hub.acceptReply(str);
  if (!r.ok) { toast(r.err, 'err'); return; }
  $('#replyPaste').value = '';
  toast('Guest connecting…');
  await refreshInvite();
}
async function endHosting() {
  if (!S.hosting) return;
  S.hosting = false;
  try { S.hub.endSession(); } catch {}
  if (S.filmHost) { for (const fid of [...S.filmHost.films.keys()]) S.filmHost.remove(fid, 'host ended'); }
  S.hub = null; S.filmHost = null;
  clearRecent();
  stopNotifLoop();
  releaseWake();
  setStatus('Idle', '');
  $('#hostBtn').disabled = false; $('#hostBtn').textContent = 'Be the Server';
  $('#endHostingBtn').hidden = true;
  $('#inviteCard').hidden = true;
  renderHostFilms();
  toast('Hosting ended — guests were notified');
  saveRecent(null);
}

/* host films UI */
async function pickFilm() {
  let file = null, handle = null;
  if (window.showOpenFilePicker && !navigator.webdriver) {
    try {
      const [h] = await window.showOpenFilePicker({ types: [{ description: 'Film', accept: { 'video/*': ['.mp4', '.webm', '.mkv', '.mov', '.m4v', '.avi'], 'audio/*': ['.m4a', '.weba'] } }] });
      handle = h; file = await h.getFile();
    } catch (e) {
      if (e && (e.name === 'AbortError' || e.name === 'NotAllowedError')) return; // user cancelled
      window.showOpenFilePicker = null; // unsupported here — fall through to input
    }
  }
  if (!file) {
    file = $('#filmInput').files[0];
    if (!file) { $('#filmInput').click(); return; }
  }
  await addHostFilm(file, handle);
}
async function addHostFilm(file, handle) {
  const fid = await S.filmHost.add(file);
  if (handle) await idbSet('handles', fid, { handle, name: file.name, size: file.size, mime: file.type, allowDl: true });
  S.films.set(fid, { file, handle, meta: S.filmHost.films.get(fid) });
  saveRecent({ role: 'host', films: [...S.filmHost.films.keys()] });
  renderHostFilms();
  toast('Now hosting ' + file.name);
  requestWake();
}
function renderHostFilms() {
  const box = $('#hostFilmsList');
  if (!S.filmHost) { box.innerHTML = '<div class="dim center pad">Not hosting. Press “Be the Server” on Home.</div>'; return; }
  const films = [...S.filmHost.films.values()];
  if (!films.length) { box.innerHTML = '<div class="dim center pad">No films yet — add one above.</div>'; return; }
  box.innerHTML = '';
  for (const f of films) {
    const v = S.filmHost.viewers.get(f.fid);
    const el = document.createElement('div');
    el.className = 'film-card host';
    el.innerHTML = `
      <div class="poster" style="background-image:${f.poster ? `url(${f.poster})` : 'linear-gradient(135deg,#1c2542,#0e1428)'}">${f.poster ? '' : ICON.film}
        <div class="viewers" data-v></div></div>
      <div class="meta"><div class="ttl" data-t></div>
        <div class="sub dim" data-s></div>
        <div class="row gap">
          <label class="switch"><input type="checkbox" data-dl ${f.allowDl ? 'checked' : ''}><span></span></label>
          <div class="dim small" data-dl-l></div>
          <div class="grow"></div>
          <button class="btn small" data-prev>Preview</button>
          <button class="btn small danger" data-stop>Stop</button>
        </div></div>`;
    el.querySelector('[data-t]').textContent = f.name;
    el.querySelector('[data-s]').textContent = fmtBytes(f.size) + ' · ' + (f.mime || 'video');
    el.querySelector('[data-v]').textContent = (v ? v.size : 0) + ' watching';
    el.querySelector('[data-dl-l]').textContent = f.allowDl ? 'Downloads allowed' : 'Watch only';
    el.querySelector('[data-dl]').onchange = e => { S.filmHost.setAllowDl(f.fid, e.target.checked); };
    el.querySelector('[data-stop]').onclick = () => { S.filmHost.remove(f.fid, 'host stopped'); idbDel('handles', f.fid); S.films.delete(f.fid); renderHostFilms(); toast('Film stopped for everyone'); };
    el.querySelector('[data-prev]').onclick = () => openPlayerLocal(f, el);
    box.append(el);
  }
}
function openPlayerLocal(f) {
  const file = S.films.get(f.fid)?.file;
  if (!file) { toast('File handle lost — add the film again', 'err'); return; }
  const url = URL.createObjectURL(file);
  openPlayer(f.name, url, '', null);
}

/* ============================== GUEST ============================== */
async function startJoin(payloadStr) {
  if (S.role === 'guest') return;
  try {
    S.role = 'guest';
    S.guest = new GuestClient({ stun: stunList(), chunk: SET.chunk });
    S.guest.onlink = link => wireGuestLink(link);
    setStatus('Pairing…', 'warn');
    const res = await S.guest.join(payloadStr);
    drawQR($('#guestReplyQr'), res.replyStr);
    $('#guestReplyPayload').value = res.replyStr;
    $('#guestReplyWrap').hidden = false;
    if (S.guest.link && !S.guest._wired) wireGuestLink(S.guest.link);
    toast('Reply ready — host scans or pastes it');
    saveRecent({ role: 'guest', code: res.code });
  } catch (e) {
    S.role = null;
    setStatus('Idle', '');
    toast('Invite unreadable: ' + (e.message || e), 'err');
  }
}
function wireGuestLink(link) {
  if (S.guest) S.guest._wired = true;
  const code = (S.guest && S.guest.code) || '';
  S.link = link;
  $('#joinModal').hidden = true;
  link.onmeta = obj => appMetaFrom(link, obj);
  link.onbulk = (fid, seq, off, u8) => appBulkFrom(fid, seq, off, u8);
  link.onstate = s => {
    if (s === 'lost') { setStatus('Connection lost', 'err'); toast('Connection lost — rescan the host invite'); refreshPeerList(); }
    else if (s === 'reconnecting') setStatus('Reconnecting…', 'warn');
    else { setStatus('Connected · ' + code, 'ok'); refreshPeerList(); }
  };
  S.guest.sayHello(link, SET.name, PEER_ID);
  S.filmGuest = new FilmGuest(link);
  S.filmGuest.ui = guestFilmUi();
  wireFilmGuestDispatch();
  setStatus('Connected · ' + code, 'ok');
  sysLine('You joined the session');
  nav('films');
  requestWake();
  saveRecent({ role: 'guest', code });
}
function wireFilmGuestDispatch() {
  const link = S.link;
  link.onmeta = obj => appMetaFrom(link, obj);
  link.onbulk = (fid, seq, off, u8) => appBulkFrom(fid, seq, off, u8);
}
function cleanupGuest() {
  if (S.link) { try { S.link.close('cleanup'); } catch {} }
  S.link = null; S.guest = null; S.filmGuest = null; S.role = null;
  setStatus('Idle', '');
  renderGuestFilms();
  clearRecent();
  releaseWake();
}

/* guest films UI */
function guestFilmUi() {
  return {
    onFilmsChanged: () => renderGuestFilms(),
    onPlayerOpen: () => {},
    onPlayerClose: () => { $('#playerModal').hidden = true; },
    onStatus: t => playerStatus(t),
    onProgress: (pct, bps, mode) => playerProgress(pct, bps, mode),
    onReady: () => { $('#playerStatus').hidden = true; },
    onToast: m => toast(m)
  };
}
function renderGuestFilms() {
  const zone = $('#guestZone');
  if (zone) zone.hidden = S.role === 'host'; // the host only sees its own hosted films
  const box = $('#guestFilmsList');
  if (!S.filmGuest) { box.innerHTML = '<div class="dim center pad">Join a session to watch films.</div>'; return; }
  const films = [...S.filmGuest.films.values()];
  if (!films.length) { box.innerHTML = '<div class="dim center pad">Host has no films yet.</div>'; return; }
  box.innerHTML = '';
  for (const f of films) {
    const el = document.createElement('div');
    el.className = 'film-card';
    el.innerHTML = `
      <div class="poster" style="background-image:${f.poster ? `url(${f.poster})` : 'linear-gradient(135deg,#1c2542,#0e1428)'}">${f.poster ? '' : ICON.film}</div>
      <div class="meta"><div class="ttl" data-t></div>
        <div class="sub dim" data-s></div>
        <div class="row gap">
          <button class="btn small primary" data-watch>Watch</button>
          ${f.allowDl ? '<button class="btn small" data-save>Save a copy</button>' : ''}
        </div></div>`;
    el.querySelector('[data-t]').textContent = f.name;
    el.querySelector('[data-s]').textContent = fmtBytes(f.size) + ' · Original quality';
    el.querySelector('[data-watch]').onclick = () => guestWatch(f.fid);
    const sv = el.querySelector('[data-save]');
    if (sv) sv.onclick = () => guestSave(f.fid);
    box.append(el);
  }
}
async function guestWatch(fid) {
  openPlayer('', null, '', S.filmGuest.films.get(fid));
  await S.filmGuest.watch(fid, $('#filmVideo'));
}
async function guestSave(fid) {
  const meta = S.filmGuest.films.get(fid);
  if (!meta) return;
  if (!meta.allowDl) { toast('The host has not allowed downloads for this film', 'err'); return; }
  openPlayer('', null, 'saving', meta);
  await S.filmGuest.saveCopy(fid, (pct, bps) => playerProgress(pct, bps, 'saving'));
}

/* ============================== player modal (locked 16:9) ============================== */
function openPlayer(title, url, mode, meta) {
  const m = $('#playerModal');
  $('#playerTitle').textContent = title || (meta ? meta.name : '');
  $('#playerStatus').hidden = false;
  $('#playerStatus').textContent = 'Connecting…';
  $('#playerBar').style.width = '0%';
  $('#playerBarWrap').hidden = true;
  $('#filmVideo').removeAttribute('src');
  try { $('#filmVideo').load(); } catch {} // settle the load algorithm before a new attach
  m.hidden = false;
  if (url) { $('#filmVideo').src = url; $('#playerStatus').hidden = true; }
  requestWake();
}
function playerStatus(t) {
  $('#playerStatus').hidden = !t;
  $('#playerStatus').textContent = t;
}
function playerProgress(pct, bps, mode) {
  $('#playerBarWrap').hidden = false;
  $('#playerBar').style.width = Math.min(100, pct) + '%';
  $('#playerStatus').textContent = (mode === 'saving' ? 'Saving ' : 'Caching ') + pct + '% · ' + fmtSpeed(bps);
}
function closePlayer() {
  $('#playerModal').hidden = true;
  const v = $('#filmVideo');
  try { v.pause(); v.removeAttribute('src'); v.load(); } catch {}
  if (S.role === 'guest' && S.filmGuest) S.filmGuest.stopWatch('closed');
}

/* ============================== notifications (background hosting) ============================ */
let notifTimer = null;
function startNotifLoop() {
  if (!SET.notif || !('serviceWorker' in navigator)) return;
  if (Notification.permission !== 'granted') { Notification.requestPermission().catch(() => {}); return; }
  clearInterval(notifTimer);
  notifTimer = setInterval(showHostNotif, 15000);
  showHostNotif();
}
async function showHostNotif() {
  if (!S.hosting || !document.hidden) return;
  try {
    const r = await navigator.serviceWorker.ready;
    r.showNotification('eWiShare — hosting in background', {
      body: `${S.hub ? S.hub.viewers : 0} watching · ${S.filmHost ? S.filmHost.films.size : 0} film(s) hosted`,
      tag: 'ew-host', renotify: true, silent: true,
      icon: './icons/icon-192.png', badge: './icons/icon-192.png',
      actions: [{ action: 'end', title: 'End hosting' }, { action: 'open', title: 'Open' }],
      data: { type: 'host' }
    });
  } catch {}
}
function stopNotifLoop() {
  clearInterval(notifTimer);
  if ('serviceWorker' in navigator) navigator.serviceWorker.ready
    .then(r => r.getNotifications({ tag: 'ew-host' })).then(ns => ns.forEach(n => n.close())).catch(() => {});
}
function guestHiddenNotify(title, body) {
  if (!SET.notif || document.hidden === false) return;
  if (!('serviceWorker' in navigator) || Notification.permission !== 'granted') return;
  navigator.serviceWorker.ready.then(r => r.showNotification(title, { body, tag: 'ew-film', silent: true, icon: './icons/icon-192.png' })).catch(() => {});
}

/* ============================== wake lock ============================== */
async function requestWake() {
  if (!SET.wake || !('wakeLock' in navigator)) return;
  try { S.wakes.push(await navigator.wakeLock.request('screen')); } catch {}
}
function releaseWake() { S.wakes.forEach(w => { try { w.release(); } catch {} }); S.wakes = []; }
document.addEventListener('visibilitychange', () => {
  if (document.hidden) showHostNotif();
  else if ((S.hosting || S.role === 'guest') && SET.wake) requestWake();
});

/* ============================== recents + idb ============================== */
function saveRecent(v) { try { localStorage.setItem('ew.recent', JSON.stringify(v)); } catch {} }
function getRecent() { return safeJSON(localStorage.getItem('ew.recent'), null); }
function clearRecent() { try { localStorage.removeItem('ew.recent'); } catch {} }
function renderRecent() {
  const r = getRecent();
  const el = $('#recentCard');
  if (!r) { el.hidden = true; return; }
  el.hidden = false;
  if (r.role === 'host') {
    $('#recentText').textContent = `Hosting session · ${r.films ? r.films.length : 0} film(s)`;
    $('#resumeHostBtn').hidden = false;
  } else {
    $('#recentText').textContent = `Last joined session ${r.code || ''}`;
    $('#resumeHostBtn').hidden = true;
  }
}
async function resumeHosting() {
  const keys = await idbKeys('handles');
  if (!keys.length) { toast('No stored films — start hosting again', 'err'); return; }
  if (!S.hosting) await startHosting();
  for (const k of keys) {
    try {
      const rec = await idbGet('handles', k);
      if (rec && rec.handle) {
        let perm = await rec.handle.queryPermission({ mode: 'read' });
        if (perm !== 'granted') perm = await rec.handle.requestPermission({ mode: 'read' });
        if (perm === 'granted') {
          const file = await rec.handle.getFile();
          await addHostFilm(file, rec.handle);
        }
      }
    } catch {}
  }
  nav('films');
}

/* tiny IndexedDB (FileSystemHandle store) */
function idb() {
  return new Promise((res, rej) => {
    const rq = indexedDB.open('ewishare', 1);
    rq.onupgradeneeded = () => rq.result.createObjectStore('handles');
    rq.onsuccess = () => res(rq.result);
    rq.onerror = () => rej(rq.error);
  });
}
async function idbSet(store, key, val) { const db = await idb(); return new Promise((res, rej) => { const tx = db.transaction(store, 'readwrite'); tx.objectStore(store).put(val, key); tx.oncomplete = res; tx.onerror = () => rej(tx.error); }); }
async function idbGet(store, key) { const db = await idb(); return new Promise((res, rej) => { const tx = db.transaction(store, 'readonly'); const rq = tx.objectStore(store).get(key); rq.onsuccess = () => res(rq.result); rq.onerror = () => rej(rq.error); }); }
async function idbDel(store, key) { const db = await idb(); return new Promise((res) => { try { const tx = db.transaction(store, 'readwrite'); tx.objectStore(store).delete(key); tx.oncomplete = res; } catch { res(); } }); }
async function idbKeys(store) { const db = await idb(); return new Promise((res) => { try { const tx = db.transaction(store, 'readonly'); const rq = tx.objectStore(store).getAllKeys(); rq.onsuccess = () => res(rq.result || []); rq.onerror = () => res([]); } catch { res([]); } }); }

/* ============================== misc ============================== */
function stunList() { return String(SET.stun || '').split(',').map(s => s.trim()).filter(Boolean); }
function esc(s) { return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }

const ICON = {
  file: `<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5"/></svg>`,
  film: `<svg viewBox="0 0 24 24" width="26" height="26" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><rect x="3" y="4" width="18" height="16" rx="2.5"/><path d="M7 4v16M17 4v16M3 9h4M17 9h4M3 15h4M17 15h4"/></svg>`
};

/* ============================== wiring ============================== */
function wireUI() {
  wireNav(); wireToast();
  nav('home');
  $('#hostBtn').addEventListener('click', startHosting);
  $('#endHostingBtn').addEventListener('click', endHosting);
  $('#replyPasteBtn').addEventListener('click', pasteReply);
  $('#scanReplyBtn').addEventListener('click', () => openScanner(code => {
    $('#replyPaste').value = code; pasteReply();
  }, 'Scan guest reply'));
  $('#copyInviteBtn').addEventListener('click', () => { navigator.clipboard?.writeText($('#invitePayload').value).then(() => toast('Invite copied')).catch(() => {}); });
  $('#refreshInviteBtn').addEventListener('click', refreshInvite);

  $('#joinBtn').addEventListener('click', () => { $('#joinModal').hidden = false; });
  $('#joinConnectBtn').addEventListener('click', async () => {
    const str = $('#joinPaste').value.trim();
    if (!str) { toast('Paste the host invite (or scan its QR)', 'err'); return; }
    $('#joinModal').hidden = false;
    await startJoin(str);
  });
  $('#scanInviteBtn').addEventListener('click', () => openScanner(async code => {
    $('#joinModal').hidden = false;
    await startJoin(code);
  }, 'Scan host invite'));
  $('#copyReplyBtn').addEventListener('click', () => { navigator.clipboard?.writeText($('#guestReplyPayload').value).then(() => toast('Reply copied — send it to the host')).catch(() => {}); });

  $('#chatSend').addEventListener('click', sendChat);
  $('#chatInput').addEventListener('keydown', e => { if (e.key === 'Enter') sendChat(); });

  $('#pickFileBtn').addEventListener('click', () => $('#fileInput').click());
  $('#fileInput').addEventListener('change', e => { sendFiles(e.target.files); e.target.value = ''; });
  $$('[data-close]').forEach(b => b.addEventListener('click', () => { $('#' + b.dataset.close).hidden = true; }));

  $('#pickFilmBtn').addEventListener('click', pickFilm);
  $('#filmInput').addEventListener('change', async e => {
    const f = e.target.files[0]; e.target.value = '';
    if (f && S.hosting && S.filmHost) await addHostFilm(f, null);
    else if (f) toast('Start hosting first', 'err');
  });
  $('#clearCacheBtn').addEventListener('click', async () => { if (S.filmGuest && await S.filmGuest.clearCaches()) toast('Film cache cleared'); else toast('Nothing to clear'); });

  $('#playerClose').addEventListener('click', closePlayer);
  $('#filmVideo').addEventListener('error', () => playerStatus('Playback error — see Films list'));

  $('#resumeHostBtn').addEventListener('click', resumeHosting);
  $('#forgetSessionBtn').addEventListener('click', () => { clearRecent(); renderRecent(); });

  wireSettings();
  renderRecent();
}
function wireSettings() {
  $('#set_name').value = SET.name;
  $('#set_chunk').value = String(SET.chunk);
  $('#set_autoaccept').checked = !!SET.autoAccept;
  $('#set_wake').checked = !!SET.wake;
  $('#set_notif').checked = !!SET.notif;
  $('#set_stun').value = SET.stun;
  $('#set_name').addEventListener('change', e => { SET.name = e.target.value.slice(0, 40) || DEFAULTS.name; saveSet(); });
  $('#set_chunk').addEventListener('change', e => { SET.chunk = Math.max(65536, Math.min(524288, parseInt(e.target.value) || 131072)); if (S.hub) S.hub.chunk = SET.chunk; saveSet(); });
  $('#set_autoaccept').addEventListener('change', e => { SET.autoAccept = e.target.checked; saveSet(); });
  $('#set_wake').addEventListener('change', e => { SET.wake = e.target.checked; if (SET.wake) requestWake(); else releaseWake(); saveSet(); });
  $('#set_notif').addEventListener('change', e => { SET.notif = e.target.checked; saveSet(); });
  $('#set_stun').addEventListener('change', e => { SET.stun = e.target.value; saveSet(); });
  $('#clearDataBtn').addEventListener('click', async () => {
    clearRecent();
    if (S.filmGuest) await S.filmGuest.clearCaches();
    try { localStorage.clear(); } catch {}
    toast('App data cleared'); renderRecent();
  });
  $('#askNotifBtn').addEventListener('click', () => Notification.requestPermission().then(p => {
    toast(p === 'granted' ? 'Notifications on' : 'Notifications blocked');
    if (p === 'granted' && S.hosting) startNotifLoop();
  }).catch(() => {}));
}

/* ============================== boot ============================== */
async function boot() {
  wireUI();
  if ('serviceWorker' in navigator && location.protocol.startsWith('http')) {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
    navigator.serviceWorker.addEventListener('message', ev => {
      if (ev.data && ev.data.t === 'sw-end-hosting') endHosting();
    });
  }
  setStatus('Idle', '');
  refreshPeerList();
  renderHostFilms();
  renderGuestFilms();
}
document.addEventListener('DOMContentLoaded', boot);
window.addEventListener('beforeunload', e => {
  if (S.hosting || (S.link && !S.link.dead)) { e.preventDefault(); e.returnValue = 'You are hosting / connected.'; }
});
export { toast };
