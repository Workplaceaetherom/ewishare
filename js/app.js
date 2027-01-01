/* eWiShare — app.js  (UI + session lifecycle) */
import { Hub, guestJoin, DEFAULT_STUN } from './peer.js';
import { sessionCode, LIMITS, fnv1a } from './crypto.js';
import { FilmHost, FilmGuest, MediaCache, validFid } from './films.js';
import { sendFile, FileReceiver, DiskWriter, FsaWriter, blobSave, fmtBytes, fmtSpeed, fmtEta } from './transfer.js';

const $ = id => document.getElementById(id);
const settings = Object.assign({ name: '', chunk: 131072, auto: false, wake: true, stun: DEFAULT_STUN.join(', ') },
  JSON.parse(localStorage.getItem('ewiSettings') || '{}'));
const saveSettings = () => localStorage.setItem('ewiSettings', JSON.stringify(settings));
const stunList = () => settings.stun.split(',').map(s => s.trim()).filter(Boolean);

const S = {
  role: null, hub: null, link: null, filmHost: null, filmGuest: null,
  hosting: false, peers: new Map(), links: () => S.hub ? [...S.hub.links.values()] : (S.link ? [S.link] : []),
  unread: 0, chat: [], sessionCode: '', wake: null, pendingOffers: new Map(),
  player: null, deferredPrompt: null, sw: null
};

/* ======================= toast (single slot, X + swipe) ======================= */
let toastTimer = 0, toastAnim = 0;
function toast(msg, ms = 3600) {
  const el = $('toast'); el.hidden = false;
  $('toastMsg').textContent = String(msg || '');
  el.style.transition = 'none'; el.style.transform = 'translateX(-50%)'; el.style.opacity = '1';
  clearTimeout(toastTimer); cancelAnimationFrame(toastAnim);
  toastTimer = setTimeout(hideToast, ms);
}
function hideToast() {
  const el = $('toast'); if (el.hidden) return;
  el.style.transition = 'transform .22s ease, opacity .22s ease'; el.style.opacity = '0'; el.style.transform = 'translateX(-50%) translateY(8px)';
  toastAnim = requestAnimationFrame(() => setTimeout(() => { el.hidden = true; }, 230));
}
$('toastX').onclick = hideToast;
(() => {
  const el = $('toast'); let x0 = 0, dx = 0, down = false;
  el.addEventListener('pointerdown', e => { down = true; x0 = e.clientX; dx = 0; el.setPointerCapture(e.pointerId); el.style.transition = 'none'; });
  el.addEventListener('pointermove', e => { if (!down) return; dx = e.clientX - x0; el.style.transform = `translateX(calc(-50% + ${dx}px))`; });
  el.addEventListener('pointerup', () => { down = false; if (Math.abs(dx) > 60) hideToast(); else { el.style.transition = 'transform .18s ease'; el.style.transform = 'translateX(-50%)'; } });
})();

/* ======================= tabs ======================= */
function show(sec) {
  for (const s of document.querySelectorAll('.sec')) s.hidden = s.id !== 'sec-' + sec;
  for (const t of document.querySelectorAll('.tab')) t.classList.toggle('active', t.dataset.sec === sec);
  if (sec === 'chat') { S.unread = 0; $('chatBadge').hidden = true; scrollChat(); }
  window.scrollTo({ top: 0 });
}
document.querySelectorAll('.tab').forEach(t => t.onclick = () => show(t.dataset.sec));
document.querySelectorAll('[data-close]').forEach(b => b.onclick = () => { $(b.dataset.close).hidden = true; });

/* ======================= state chip ======================= */
function setState(text, kind = '') {
  const c = $('connState'); c.textContent = text; c.dataset.kind = kind;
}

/* ======================= QR ======================= */
function drawQr(canvas, text) {
  const qr = qrcode(0, 'L'); qr.addData(text); qr.make();
  const n = qr.getModuleCount(), m = 2, size = canvas.width, cell = Math.floor(size / (n + m * 2));
  const off = Math.floor((size - cell * n) / 2);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, size, size);
  ctx.fillStyle = '#000';
  for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (qr.isDark(r, c)) ctx.fillRect(off + c * cell, off + r * cell, cell, cell);
  canvas.hidden = false;
}
function inviteLink(payload) {
  try { return location.origin + location.pathname + '#j=' + payload; } catch { return payload; }
}

/* ======================= scanner ======================= */
let scanStream = null, scanRaf = 0, scanCb = null;
async function startScan(title, cb) {
  $('scanTitle').textContent = title; scanCb = cb; $('scanModal').hidden = false;
  if (!('BarcodeDetector' in window)) { $('scanHint').textContent = 'Camera scanning is not supported in this browser — paste the code instead.'; return; }
  try {
    scanStream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } });
    $('scanVideo').srcObject = scanStream; await $('scanVideo').play();
    const det = new BarcodeDetector({ formats: ['qr_code'] });
    const loop = async () => {
      if (!scanStream) return;
      try {
        const codes = await det.detect($('scanVideo'));
        if (codes.length) { const v = codes[0].rawValue; stopScan(); cb(v); return; }
      } catch {}
      scanRaf = requestAnimationFrame(loop);
    };
    loop();
  } catch (e) { $('scanHint').textContent = 'Camera unavailable — paste the code instead.'; }
}
function stopScan() {
  cancelAnimationFrame(scanRaf);
  if (scanStream) { scanStream.getTracks().forEach(t => t.stop()); scanStream = null; }
  $('scanVideo').srcObject = null; $('scanModal').hidden = true;
}
$('scanStopBtn').onclick = stopScan;

/* ======================= service worker ======================= */
async function swPost(msg) {
  if (!('serviceWorker' in navigator)) return;
  try { (await navigator.serviceWorker.ready).active?.postMessage(msg); } catch {}
}
function swSyncHosting() {
  if (!S.hosting) { swPost({ t: 'ewi-hosting', on: false }); return; }
  swPost({ t: 'ewi-hosting', on: true, guests: S.hub ? S.hub.count : 0 });
}
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('./sw.js').then(() => { S.sw = navigator.serviceWorker; }).catch(() => {});
  navigator.serviceWorker.addEventListener('message', e => {
    const d = e.data || {};
    if (d.t === 'ewi-media-need' && S.filmGuest && validFid(d.fid)) S.filmGuest.needRange(d.fid, Number(d.start) || 0);
    else if (d.t === 'ewi-media-open' && S.filmGuest && S.player && S.player.fid === d.fid) S.filmGuest.needRange(d.fid, 0);
    else if (d.t === 'ewi-stop-hosting') stopHosting('notification');
  });
}

/* ======================= hosting lifecycle ======================= */
function setWake(on) {
  if (!settings.wake || !('wakeLock' in navigator)) return;
  if (on && !S.wake) navigator.wakeLock.request('screen').then(w => { S.wake = w; w.addEventListener('release', () => { S.wake = null; }); }).catch(() => {});
  else if (!on && S.wake) { S.wake.release().catch(() => {}); S.wake = null; }
}
document.addEventListener('visibilitychange', () => { if (!document.hidden && S.hosting) setWake(true); });

async function startHosting() {
  if (S.hosting) { show('home'); return; }
  if (S.role === 'guest') leaveSession(true);
  S.role = 'host'; S.hosting = true;
  localStorage.setItem('ewiHosting', '1');
  S.hub = new Hub({ chunk: settings.chunk, stun: stunList() });
  S.hub.helloName = settings.name;
  S.filmHost = new FilmHost(S.hub);
  S.filmHost.onchange = renderHostFilms;
  S.filmHost.onviewers = renderHostFilms;
  S.hub.onlink = link => {
    S.peers.set(link.peerId, { name: 'Guest', link });
    renderPeers(); swSyncHosting();
    toast('Guest connected'); addSys('A guest joined');
    if (document.hidden) swPost({ t: 'ewi-notify', title: 'eWiShare — guest connected', body: 'Someone joined your session.' });
    renderHostFilms();
  };
  S.hub.onleft = (link, reason) => {
    S.peers.delete(link.peerId); renderPeers(); swSyncHosting();
    if (S.filmHost) S.filmHost.dropViewer(link);
    if (reason === 'stopped') return;
    toast('Guest disconnected — invite refreshed'); addSys('A guest left');
    if (document.hidden) swPost({ t: 'ewi-notify', title: 'eWiShare — guest disconnected', body: 'Hosting continues. Show the invite to let them rejoin.' });
    newInvite();
  };
  S.hub.onmeta = (link, obj) => onMeta(link, obj, true);
  S.hub.onbulk = (link, key, seq, off, u8) => onBulk(link, key, seq, off, u8);
  S.hub.onstate = (link, st) => { if (st === 'reconnecting') { setState('Reconnecting…', 'warn'); toast('Connection unstable — recovering'); } };
  setState('Hosting', 'ok');
  $('hostingBanner').hidden = false; $('inviteCard').hidden = false; $('hostFilmZone').hidden = false;
  $('chatEmpty').hidden = true; $('guestFilmZone').hidden = true; $('reconnectCard').hidden = true;
  setWake(true); swSyncHosting();
  if (Notification.permission === 'default') Notification.requestPermission().then(() => swSyncHosting()).catch(() => {});
  await newInvite();
  show('home');
}

function stopHosting(via = 'button') {
  if (!S.hosting) return;
  S.hosting = false; localStorage.removeItem('ewiHosting');
  try { S.hub && S.hub.closeAll('stopped'); } catch {}
  S.hub = null; S.filmHost = null; S.peers.clear(); S.role = null;
  $('hostingBanner').hidden = true; $('inviteCard').hidden = true; $('peersCard').hidden = true; $('hostFilmZone').hidden = true;
  $('hostFilmListWrap').hidden = true; $('guestFilmZone').hidden = false; $('chatEmpty').hidden = false;
  $('inviteQr').hidden = true; $('invitePayload').value = ''; $('inviteCode').textContent = '—';
  setState('Idle', ''); setWake(false); swSyncHosting(); renderPeers(); renderHostFilms(); renderGuestFilms();
  toast(via === 'notification' ? 'Hosting stopped from the notification' : 'Hosting stopped');
  addSys('You stopped hosting');
}

async function newInvite() {
  if (!S.hub || !S.hosting) return;
  try {
    $('inviteCode').textContent = '…';
    const code = sessionCode();
    const { payload } = await S.hub.newInvite({ code, name: settings.name });
    S.sessionCode = code;
    $('inviteCode').textContent = code;
    $('invitePayload').value = payload;
    drawQr($('inviteQr'), inviteLink(payload));
    $('replyPaste').value = '';
  } catch (e) { toast('Could not create an invite: ' + (e.message || e)); }
}

async function connectGuest() {
  const payload = $('replyPaste').value.trim();
  if (!payload) { toast('Paste the guest reply code first'); return; }
  try {
    const link = await S.hub.acceptReply(payload);
    link.name = 'Guest';
    toast('Guest connected');
  } catch (e) { toast('Invalid reply code: ' + (e.message || e)); }
  $('replyPaste').value = '';
  if (S.hosting) newInvite();
}

/* ======================= guest lifecycle ======================= */
async function joinWithInvite(payload) {
  if (S.hosting) stopHosting();
  try {
    setState('Connecting…', 'warn');
    const { reply, code, linkPromise } = await guestJoin(payload, { name: settings.name, chunk: settings.chunk, stun: stunList() });
    S.sessionCode = code || S.sessionCode;
    $('joinModal').hidden = true;
    showReply(reply);                              // host pastes/scans this to open the channel
    linkPromise.then(link => {
      S.role = 'guest'; S.link = link;
      S.filmGuest = new FilmGuest(link);
      wireFilmGuest();
      link.onmeta = obj => onMeta(link, obj, false);
      link.onbulk = (k, s, o, u) => onBulk(link, k, s, o, u);
      link.onstate = st => { if (st === 'reconnecting') { setState('Reconnecting…', 'warn'); toast('Connection unstable — recovering'); } };
      link.onclose = reason => onGuestClose(reason);
      link.onopen = () => {
        link.sendMetaNow({ t: 'hello', v: 1, name: settings.name });   // host answers with name + film list
        setState('Connected', 'ok'); toast('Connected');
        $('guestFilmZone').hidden = false; $('chatEmpty').hidden = true; $('reconnectCard').hidden = true;
        $('joinModal').hidden = true;
        loadChat(); addSys('You joined the session');
      };
    }).catch(e => { setState('Idle', ''); toast('Could not connect: ' + (e.message || e)); });
  } catch (e) {
    setState('Idle', ''); toast('Could not connect: ' + (e.message || e));
  }
}
function showReply(reply) {
  $('guestReplyWrap').hidden = false;
  $('guestReplyPayload').value = reply;
  drawQr($('guestReplyQr'), reply);
  $('joinModal').hidden = false;
}
function onGuestClose(reason) {
  const expected = reason === 'bye' || reason === 'stopped';
  if (S.player) closePlayer();
  if (S.filmGuest) { try { S.filmGuest.stop('closed'); } catch {} }
  S.filmGuest = null; S.link = null; S.role = null;
  renderGuestFilms();
  if (expected) {
    setState('Idle', ''); toast('The host ended the session'); addSys('Host ended the session');
    $('guestFilmZone').hidden = true; $('chatEmpty').hidden = false; $('reconnectCard').hidden = true;
    localStorage.removeItem('ewiLastSession');
    return;
  }
  setState('Disconnected', 'bad');
  toast('Connection lost — rejoin with the host invite'); addSys('Connection lost');
  $('reconnectCard').hidden = false; $('reconnectPaste').hidden = true;
  $('guestFilmZone').hidden = true; $('chatEmpty').hidden = false;
  if (document.hidden) swPost({ t: 'ewi-notify', title: 'eWiShare — connection lost', body: 'Ask the host for the invite to rejoin. Your watch progress is kept.' });
}
function leaveSession(silent) {
  if (S.link) { S.link.closing = true; S.link.sendMetaNow({ t: 'bye', reason: 'left' }); S.link.close('closed'); }
  S.link = null; S.role = null; S.filmGuest = null; S.peers.clear();
  setState('Idle', ''); $('guestFilmZone').hidden = true; $('chatEmpty').hidden = false; $('reconnectCard').hidden = true;
  if (!silent) toast('Left the session');
}

/* ======================= meta / bulk routing ======================= */
function onMeta(link, obj, isHost) {
  const t = obj.t;
  if (t === 'hello') { link.name = String(obj.name || 'Guest').slice(0, LIMITS.name) || 'Guest'; renderPeers(); if (isHost) S.filmHost.sendList(link); return; }
  if (t === 'chat') {
    const m = { who: String(obj.who || 'Guest').slice(0, LIMITS.name), text: String(obj.text || '').slice(0, LIMITS.chat), ts: Number(obj.ts) || Date.now(), me: false };
    addMsg(m); pushChat(m);
    if (isHost) S.hub.broadcast({ t: 'chat', who: m.who, text: m.text, ts: m.ts }, link);
    return;
  }
  if (t === 'file-offer') { onFileOffer(link, obj); return; }
  if (t === 'file-accept' || t === 'file-reject') {
    const p = S.pendingOffers.get(obj.fid);
    if (p) { S.pendingOffers.delete(obj.fid); t === 'file-accept' ? p.resolve() : p.reject(new Error('declined')); }
    return;
  }
  if (t === 'file-cancel') { const r = link._rx && link._rx.get(hashOf(obj.fid)); r && r.cancel(); return; }
  if (isHost) S.filmHost && S.filmHost.onMeta(link, obj);
  else S.filmGuest && S.filmGuest.onMeta(obj);
}
const hashOf = fid => fnv1a(String(fid));
function onBulk(link, key, seq, off, u8) {
  if (!S.role) return;
  if (S.filmGuest && S.filmGuest.pumps.has(key)) { S.filmGuest.onBulk(key, seq, off, u8); return; }
  const r = link._rx && link._rx.get(key);
  if (r) r.chunk(off, u8);
}

/* ======================= peers ======================= */
function renderPeers() {
  const list = S.hub ? [...S.hub.links.values()] : [];
  $('peersCard').hidden = !S.hosting || !list.length;
  $('hostingSub').textContent = list.length ? `${list.length} guest${list.length > 1 ? 's' : ''} connected · stop anytime here or from the notification.` : 'Waiting for guests · stop anytime here or from the notification.';
  const el = $('peerList'); el.innerHTML = '';
  for (const l of list) {
    const c = document.createElement('span'); c.className = 'chip'; c.dataset.kind = 'ok';
    c.textContent = (l.name || 'Guest') + (l.pc.connectionState === 'connected' ? '' : ' · ' + l.pc.connectionState);
    el.appendChild(c);
  }
}

/* ======================= chat ======================= */
function chatKey() { return 'ewichat:' + (S.sessionCode || 'local'); }
function loadChat() { try { S.chat = JSON.parse(localStorage.getItem(chatKey()) || '[]'); } catch { S.chat = []; } renderChat(); }
function pushChat(m) {
  S.chat.push(m); if (S.chat.length > 200) S.chat = S.chat.slice(-200);
  if (S.sessionCode) localStorage.setItem(chatKey(), JSON.stringify(S.chat));
}
function renderChat() { const log = $('chatLog'); log.innerHTML = ''; for (const m of S.chat) log.appendChild(msgEl(m)); scrollChat(); }
function msgEl(m) {
  const d = document.createElement('div');
  if (m.sys) { d.className = 'msg sys'; d.textContent = m.text; return d; }
  d.className = 'msg' + (m.me ? ' me' : '');
  const who = document.createElement('div'); who.className = 'who'; who.textContent = m.me ? 'You' : m.who;
  const txt = document.createElement('div'); txt.className = 'txt'; txt.textContent = m.text;
  const when = document.createElement('div'); when.className = 'when'; when.textContent = new Date(m.ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  d.append(who, txt, when); return d;
}
function addMsg(m) {
  pushChat(m);
  const log = $('chatLog'); log.appendChild(msgEl(m));
  while (log.children.length > 200) log.firstChild.remove();
  if (document.querySelector('#sec-chat').hidden) { S.unread++; $('chatBadge').hidden = false; $('chatBadge').textContent = String(S.unread); }
  scrollChat();
}
function addSys(text) { addMsg({ sys: true, text, ts: Date.now() }); }
function scrollChat() { const l = $('chatLog'); l.scrollTop = l.scrollHeight; }
$('chatSend').onclick = sendChat;
$('chatInput').addEventListener('keydown', e => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); sendChat(); } });
function sendChat() {
  const input = $('chatInput'); const text = input.value.trim().slice(0, LIMITS.chat);
  if (!text) return;
  const links = S.links();
  if (!links.length) { toast('Connect to a session first'); return; }
  const m = { who: settings.name || 'You', text, ts: Date.now() };
  for (const l of links) l.sendMetaNow({ t: 'chat', who: m.who, text: m.text, ts: m.ts });
  addMsg({ ...m, me: true });
  input.value = '';
}

/* ======================= files ======================= */
const canFsa = typeof window.showSaveFilePicker === 'function';
function txCard(listEl, { name, size, dir }) {
  const card = document.createElement('div'); card.className = 'tx';
  const top = document.createElement('div'); top.className = 'top';
  const nm = document.createElement('div'); nm.className = 'name'; nm.textContent = name; nm.title = name;
  const act = document.createElement('div'); act.className = 'row gap'; act.style.gap = '6px';
  top.append(nm, act);
  const sub = document.createElement('div'); sub.className = 'sub';
  const l1 = document.createElement('span'); const l2 = document.createElement('span');
  sub.append(l1, l2);
  const bar = document.createElement('div'); bar.className = 'bar'; const fill = document.createElement('i'); bar.appendChild(fill);
  card.append(top, sub, bar); listEl.prepend(card);
  const upd = (p, status) => {
    fill.style.width = (p?.pct ?? 0) + '%';
    l1.textContent = status || (p ? `${p.pct}% · ${fmtBytes(p.received ?? p.sent ?? 0)} / ${fmtBytes(size)}` : fmtBytes(size));
    l2.textContent = p && p.bps && p.pct < 100 ? `${fmtSpeed(p.bps)} · ${fmtEta(p.eta)}` : '';
  };
  upd(null, dir);
  return { card, act, upd, done(ok, status) { bar.classList.toggle('ok', ok); fill.style.width = ok ? '100%' : fill.style.width; upd(null, status); act.innerHTML = ''; } };
}
function emptyState() {
  $('outgoingEmpty').hidden = $('outgoingList').children.length > 0;
  $('incomingEmpty').hidden = $('incomingList').children.length > 0;
}

$('pickFileBtn').onclick = () => $('fileInput').click();
$('fileInput').onchange = async e => {
  const files = [...e.target.files]; e.target.value = '';
  const links = S.links();
  if (!links.length) { toast('Connect to a session first'); return; }
  for (const f of files) for (const l of links) sendOne(l, f);
};
async function sendOne(link, file) {
  const who = S.hub ? `to ${link.name || 'guest'}` : '';
  const c = txCard($('outgoingList'), { name: file.name + (who ? '  (' + who + ')' : ''), size: file.size, dir: 'waiting for acceptance' });
  emptyState();
  const ctrl = new AbortController();
  const cancel = document.createElement('button'); cancel.className = 'btn small ghost'; cancel.textContent = 'Cancel'; cancel.onclick = () => ctrl.abort();
  c.act.appendChild(cancel);
  try {
    await sendFile(link, file, {
      signal: ctrl.signal,
      onprogress: p => c.upd(p),
      waitAccept: fid => new Promise((resolve, reject) => {
        S.pendingOffers.set(fid, { resolve, reject });
        setTimeout(() => { if (S.pendingOffers.has(fid)) { S.pendingOffers.delete(fid); reject(new Error('no answer')); } }, 180000);
      })
    });
    c.done(true, 'sent');
  } catch (err) {
    const msg = String(err.message || err);
    c.done(false, msg === 'declined' ? 'declined' : msg === 'no answer' ? 'not accepted' : 'failed');
    if (!['declined', 'no answer'].includes(msg)) toast('Transfer failed: ' + msg);
  }
  emptyState();
}

async function onFileOffer(link, obj) {
  if (!validFid(obj.fid) || typeof obj.size !== 'number' || !(obj.size >= 0) || !Array.isArray(obj.iv)) { link.sendMetaNow({ t: 'file-reject', fid: obj.fid }); return; }
  const name = String(obj.name || 'file').slice(0, LIMITS.fileName);
  const from = link.name || 'peer';
  const c = txCard($('incomingList'), { name, size: obj.size, dir: `from ${from}` });
  emptyState();
  const accept = document.createElement('button'); accept.className = 'btn small primary'; accept.textContent = 'Accept';
  const decline = document.createElement('button'); decline.className = 'btn small ghost'; decline.textContent = 'Decline';
  if (!settings.auto) c.act.append(accept, decline);
  const finish = () => { accept.remove(); decline.remove(); };
  decline.onclick = () => { link.sendMetaNow({ t: 'file-reject', fid: obj.fid }); c.done(false, 'declined'); };
  const run = async (useFsa) => {
    finish();
    let sink, dest = 'device';
    try {
      if (useFsa && canFsa) sink = await new FsaWriter(name, obj.mime).open();
      else { sink = await new DiskWriter().open('inbox', obj.fid); dest = 'app storage'; }
    } catch (e) { link.sendMetaNow({ t: 'file-reject', fid: obj.fid }); c.done(false, 'no destination chosen'); return; }
    // the receiver must exist before the host is told to start sending
    const r = new FileReceiver(link, obj, sink);
    link._rx = link._rx || new Map(); link._rx.set(r.streamKey, r);
    r.onprogress = p => c.upd(p);
    r.onerror = e => { link._rx.delete(r.streamKey); c.done(false, 'failed: ' + (e && e.message || e)); toast('Receiving failed'); };
    r.ondone = async file => {
      link._rx.delete(r.streamKey);
      if (dest === 'app storage') {
        c.done(true, 'received — saved in app storage');
        const save = document.createElement('button'); save.className = 'btn small'; save.textContent = 'Save to device';
        save.onclick = async () => {
          try {
            const w = await new FsaWriter(name, obj.mime).open(); await w.copyFrom(file); await w.close();
            toast('Saved to your device'); save.remove();
          } catch (e) { toast('Could not save: ' + (e.message || e)); }
        };
        c.act.appendChild(save);
      } else c.done(true, 'saved to device');
      toast(`${name} received`);
    };
    link.sendMetaNow({ t: 'file-accept', fid: obj.fid });
  };
  accept.onclick = () => run(true);
  if (settings.auto) run(false);      // auto-accept lands in app storage; export later with one tap
}

/* ======================= films ======================= */
function posterStyle(el, poster) { if (poster) el.style.backgroundImage = `url("${poster}")`; }
function fmtDur(s) { if (!s) return ''; s = Math.round(s); const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = s % 60; return h ? `${h}:${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}` : `${m}:${String(r).padStart(2, '0')}`; }
const posterIcon = '<svg viewBox="0 0 24 24" width="28" height="28" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><polygon points="6 3 20 12 6 21 6 3"/></svg>';

function renderHostFilms() {
  if (!S.filmHost) { $('hostFilmsList').innerHTML = ''; return; }
  const films = [...S.filmHost.films.values()];
  $('hostFilmListWrap').hidden = !films.length || !S.hosting;
  const el = $('hostFilmsList'); el.innerHTML = '';
  for (const f of films) {
    const card = document.createElement('div'); card.className = 'film';
    const poster = document.createElement('div'); poster.className = 'poster'; poster.innerHTML = posterIcon; posterStyle(poster, f.poster);
    if (f.dur) { const d = document.createElement('span'); d.className = 'dur'; d.textContent = fmtDur(f.dur); poster.appendChild(d); }
    const body = document.createElement('div'); body.className = 'body';
    const nm = document.createElement('div'); nm.className = 'name'; nm.textContent = f.name; nm.title = f.name;
    const meta = document.createElement('div'); meta.className = 'meta'; meta.textContent = fmtBytes(f.size) + ` · ${S.filmHost.viewersOf(f.fid)} watching`;
    const acts = document.createElement('div'); acts.className = 'acts';
    const sw = document.createElement('button'); sw.className = 'switch'; sw.setAttribute('role', 'switch'); sw.setAttribute('aria-checked', String(f.allowDl)); sw.title = 'Allow guests to download';
    const ll = document.createElement('span'); ll.className = 'lockline' + (f.allowDl ? ' on' : ''); ll.textContent = f.allowDl ? 'Downloads on' : 'Watch only';
    sw.onclick = () => { S.filmHost.setAllowDl(f.fid, !f.allowDl); toast(f.allowDl ? 'Downloads allowed' : 'Downloads turned off'); };
    const rm = document.createElement('button'); rm.className = 'btn small ghost'; rm.textContent = 'Remove';
    rm.onclick = () => { S.filmHost.remove(f.fid); toast('Film removed'); };
    acts.append(sw, ll, rm); body.append(nm, meta, acts); card.append(poster, body); el.appendChild(card);
  }
}

function renderGuestFilms() {
  const films = S.filmGuest ? [...S.filmGuest.films.values()] : [];
  $('guestFilmsEmpty').hidden = films.length > 0; $('guestFilmsEmpty').textContent = S.role ? 'No films yet — ask the host to host one.' : 'Join a session to watch the host\'s films.';
  const el = $('guestFilmsList'); el.innerHTML = '';
  for (const f of films) {
    const card = document.createElement('div'); card.className = 'film';
    const poster = document.createElement('div'); poster.className = 'poster'; poster.innerHTML = posterIcon; posterStyle(poster, f.poster);
    if (f.dur) { const d = document.createElement('span'); d.className = 'dur'; d.textContent = fmtDur(f.dur); poster.appendChild(d); }
    const body = document.createElement('div'); body.className = 'body';
    const nm = document.createElement('div'); nm.className = 'name'; nm.textContent = f.name; nm.title = f.name;
    const meta = document.createElement('div'); meta.className = 'meta'; meta.textContent = fmtBytes(f.size) + (f.allowDl ? '' : ' · watch only');
    const acts = document.createElement('div'); acts.className = 'acts';
    const watch = document.createElement('button'); watch.className = 'btn small primary'; watch.textContent = 'Watch';
    watch.onclick = () => openPlayer(f.fid);
    acts.appendChild(watch);
    if (f.allowDl) { const sv = document.createElement('button'); sv.className = 'btn small'; sv.textContent = 'Save'; sv.onclick = () => saveFilm(f.fid); acts.appendChild(sv); }
    body.append(nm, meta, acts); card.append(poster, body); el.appendChild(card);
  }
  if (S.player) syncPlayerSave();
}

function wireFilmGuest() {
  const g = S.filmGuest;
  g.ui.onFilms = renderGuestFilms;
  g.ui.onToast = m => toast(m);
  g.ui.onStatus = s => { $('playerStatus').textContent = s || 'Streaming'; };
  g.ui.onCache = (have, total) => { $('playerCache').textContent = total ? `${Math.floor(have / total * 100)}% cached` : ''; };
  g.ui.onClose = () => { $('playerModal').hidden = true; S.player = null; };
  g.ui.onReady = meta => { $('playerTitle').textContent = meta.name; };
}

function openPlayer(fid) {
  const g = S.filmGuest; if (!g) return;
  const meta = g.films.get(fid); if (!meta) return;
  S.player = { fid };
  const v = $('filmVideo');
  v.onwaiting = v.onstalled = () => { const w = g.watching; if (w && w.pump) { w.pump.kick(); g.needRange(fid, Math.floor(v.currentTime / (meta.dur || 1) * meta.size)); } };
  // remember the playback position so a rejoin continues where the guest left off
  const posKey = 'ewipos:' + fid;
  v.onloadedmetadata = () => { const p = Number(localStorage.getItem(posKey) || 0); if (p > 5 && p < (v.duration || 0) - 5) { try { v.currentTime = p; } catch {} } };
  v.ontimeupdate = () => { if (v.currentTime > 5) { try { localStorage.setItem(posKey, String(Math.floor(v.currentTime))); } catch {} } };
  $('playerModal').hidden = false;
  $('playerStatus').textContent = 'Starting…'; $('playerCache').textContent = '';
  $('playerNote').hidden = !!meta.allowDl;
  syncPlayerSave();
  g.watch(fid, $('filmVideo'));
}
function syncPlayerSave() {
  const g = S.filmGuest; const f = g && S.player && g.films.get(S.player.fid);
  const allowed = !!(f && f.allowDl);
  $('playerSaveBtn').hidden = !allowed; $('playerNote').hidden = allowed || !S.player;
}
function closePlayer() { if (S.filmGuest) S.filmGuest.stop('closed'); $('playerModal').hidden = true; S.player = null; }
$('playerClose').onclick = closePlayer;
$('playerSaveBtn').onclick = () => { if (S.player) saveFilm(S.player.fid); };
let saving = false;
async function saveFilm(fid) {
  const g = S.filmGuest; if (!g || saving) return;
  const f = g.films.get(fid); if (!f || !f.allowDl) { toast('The host has not allowed downloads'); return; }
  saving = true;
  const c = txCard($('incomingList'), { name: f.name + '  (film copy)', size: f.size, dir: 'saving' }); emptyState();
  try {
    await g.saveCopy(fid, p => c.upd(p, p.stage === 'write' ? `writing ${p.pct}%` : p.stage === 'done' ? 'saved' : undefined));
    c.done(true, 'saved to device');
  } catch (e) { c.done(false, String(e.message || e) === 'cancelled' ? 'cancelled' : 'failed'); }
  saving = false; emptyState();
}

$('pickFilmBtn').onclick = () => $('filmInput').click();
$('filmInput').onchange = async e => {
  const f = e.target.files[0]; e.target.value = '';
  if (!f || !S.filmHost) return;
  toast('Adding film…');
  const fid = await S.filmHost.add(f);
  toast('Film is live for your guests');
  renderHostFilms();
};

/* ======================= settings ======================= */
$('setName').value = settings.name; $('setChunk').value = String(settings.chunk); $('setAuto').checked = !!settings.auto; $('setWake').checked = !!settings.wake; $('setStun').value = settings.stun;
$('setName').oninput = e => { settings.name = e.target.value.slice(0, LIMITS.name); if (S.hub) S.hub.helloName = settings.name; saveSettings(); };
$('setChunk').onchange = e => { settings.chunk = parseInt(e.target.value, 10); saveSettings(); toast('Applies to new connections'); };
$('setAuto').onchange = e => { settings.auto = e.target.checked; saveSettings(); };
$('setWake').onchange = e => { settings.wake = e.target.checked; saveSettings(); if (S.hosting) setWake(settings.wake); };
$('setStun').onchange = e => { settings.stun = e.target.value; saveSettings(); };
$('notifBtn').onclick = async () => {
  if (!('Notification' in window)) { toast('Notifications are not supported here'); return; }
  const p = await Notification.requestPermission();
  toast(p === 'granted' ? 'Notifications enabled' : 'Notifications blocked in browser settings');
  swSyncHosting();
};
$('clearCacheBtn').onclick = async () => { const ok = await MediaCache.clearAll(); toast(ok ? 'Film cache cleared' : 'Nothing to clear'); };
$('wipeBtn').onclick = async () => {
  if (!confirm('Erase all app data (chat history, film cache, settings)?')) return;
  try { await MediaCache.clearAll(); } catch {}
  try { const root = await navigator.storage.getDirectory(); for await (const n of root.keys()) await root.removeEntry(n, { recursive: true }); } catch {}
  localStorage.clear();
  if (window.caches) { for (const k of await caches.keys()) await caches.delete(k); }
  location.reload();
};
window.addEventListener('beforeinstallprompt', e => { e.preventDefault(); S.deferredPrompt = e; $('installBtn').hidden = false; });
$('installBtn').onclick = async () => { if (!S.deferredPrompt) return; S.deferredPrompt.prompt(); await S.deferredPrompt.userChoice; S.deferredPrompt = null; $('installBtn').hidden = true; };

/* ======================= buttons ======================= */
$('hostBtn').onclick = startHosting;
$('stopHostingBtn').onclick = () => stopHosting('button');
$('newInviteBtn').onclick = newInvite;
$('copyInviteBtn').onclick = async () => { try { await navigator.clipboard.writeText($('invitePayload').value); toast('Invite copied'); } catch { $('invitePayload').select(); toast('Select and copy the code'); } };
$('connectGuestBtn').onclick = connectGuest;
$('scanReplyBtn').onclick = () => startScan('Scan guest reply', v => { $('replyPaste').value = v.trim(); connectGuest(); });
$('joinBtn').onclick = () => { $('joinModal').hidden = false; $('guestReplyWrap').hidden = true; $('joinPaste').hidden = true; $('joinConnectBtn').hidden = true; $('pasteInviteBtn').hidden = false; };
$('pasteInviteBtn').onclick = () => { $('joinPaste').hidden = false; $('joinConnectBtn').hidden = false; $('joinPaste').focus(); };
$('joinConnectBtn').onclick = () => { const v = $('joinPaste').value.trim(); if (!v) { toast('Paste the invite code'); return; } joinWithInvite(v); };
$('scanInviteBtn').onclick = () => startScan('Scan host invite', v => { const p = extractPayload(v); if (p) joinWithInvite(p); else toast('Not a valid invite'); });
$('copyReplyBtn').onclick = async () => { try { await navigator.clipboard.writeText($('guestReplyPayload').value); toast('Reply copied — send it to the host'); } catch { $('guestReplyPayload').select(); } };
$('reconnectScanBtn').onclick = () => startScan('Scan host invite', v => { const p = extractPayload(v); if (p) joinWithInvite(p); else toast('Not a valid invite'); });
$('reconnectPasteBtn').onclick = () => { const t = $('reconnectPaste'); t.hidden = !t.hidden; if (!t.hidden) t.focus(); };
$('reconnectPaste').addEventListener('keydown', e => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); const p = extractPayload(e.target.value); if (p) joinWithInvite(p); else toast('Not a valid invite'); } });
function extractPayload(v) {
  v = String(v || '').trim();
  const m = /#j=([A-Za-z0-9_.\-]+)/.exec(v);
  if (m) return m[1];
  return /^E[01]\./.test(v) ? v : null;
}
/* ======================= boot ======================= */
(async () => {
  show('home');
  setState('Idle', '');
  if (!S.sw && 'serviceWorker' in navigator) { try { await navigator.serviceWorker.register('./sw.js'); } catch {} }
  const params = new URLSearchParams(location.search);
  if (localStorage.getItem('ewiHosting') === '1') {
    localStorage.removeItem('ewiHosting');
    swPost({ t: 'ewi-hosting', on: false });
    if (params.get('stop') === '1') toast('Hosting stopped');
    else addSys('Previous hosting session ended because the app was closed');
  }
  if (params.get('stop') === '1') swPost({ t: 'ewi-hosting', on: false });
  const hash = location.hash.match(/#j=([A-Za-z0-9_.\-]+)/);
  if (hash) { history.replaceState(null, '', location.pathname + location.search); setTimeout(() => { toast('Invite detected — connecting'); joinWithInvite(hash[1]); }, 300); }
  renderHostFilms(); renderGuestFilms(); emptyState();
})();
