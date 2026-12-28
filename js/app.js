/* eWiShare — app.js
   UI wiring · single-slot toast (X + swipe + always replaces) · chat · transfers · gate */
(function () {
  'use strict';
  const $ = s => document.querySelector(s);
  const $$ = s => Array.from(document.querySelectorAll(s));
  const VERSION = '3.0';

  /* ---------------- single-slot toast ---------------- */
  const T_ICONS = {
    ok: '<svg viewBox="0 0 24 24"><path d="M20 6L9 17l-5-5"/></svg>',
    err: '<svg viewBox="0 0 24 24"><path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/><path d="M12 9v4"/><path d="M12 17h.01"/></svg>',
    info: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="10"/><line x1="12" y1="16" x2="12" y2="12"/><line x1="12" y1="8" x2="12.01" y2="8"/></svg>'
  };
  const Toast = (() => {
    const el = $('#toast'), ico = $('#toastIco'), txt = $('#toastTxt'), x = $('#toastX');
    let timer = null, sx = 0, sy = 0, dx = 0, swiping = false;
    function show(msg, kind = 'info', ms = 3600) {
      ico.className = 'tico ' + (T_ICONS[kind] ? kind : 'info');
      ico.innerHTML = T_ICONS[kind] || T_ICONS.info;
      txt.textContent = msg;
      el.hidden = false;
      el.classList.remove('in', 'out');
      el.style.transition = '';
      el.style.transform = '';
      el.style.opacity = '';
      void el.offsetWidth;                       // restart animation
      el.classList.add('in');
      clearTimeout(timer);
      timer = setTimeout(dismiss, ms);
    }
    function dismiss() {
      if (el.hidden) return;
      clearTimeout(timer);
      el.classList.remove('in');
      el.classList.add('out');
      setTimeout(() => { el.hidden = true; el.classList.remove('out'); el.style.transform = ''; el.style.opacity = ''; }, 200);
    }
    x.addEventListener('click', dismiss);

    el.addEventListener('pointerdown', e => {
      if (e.target === x || x.contains(e.target)) return;
      swiping = true; sx = e.clientX; sy = e.clientY; dx = 0;
      try { el.setPointerCapture && el.setPointerCapture(e.pointerId); } catch (err) {}
    });
    el.addEventListener('pointermove', e => {
      if (!swiping) return;
      dx = e.clientX - sx;
      const ady = Math.abs(e.clientY - sy);
      if (Math.abs(dx) > ady) {
        el.style.transform = 'translateX(calc(-50% + ' + dx + 'px))';
        el.style.opacity = String(Math.max(0, 1 - Math.abs(dx) / 220));
      }
    });
    const end = () => {
      if (!swiping) return;
      swiping = false;
      if (Math.abs(dx) > 60) {                    // swiped away
        el.style.transition = 'transform .18s, opacity .18s';
        el.style.opacity = '0';
        el.style.transform = 'translateX(calc(-50% + ' + (dx > 0 ? 340 : -340) + 'px))';
        clearTimeout(timer);
        setTimeout(() => {
          el.hidden = true; el.style.transition = ''; el.style.transform = ''; el.style.opacity = '';
          el.classList.remove('in', 'out');
        }, 190);
      } else {                                    // spring back
        el.style.transition = 'transform .18s';
        el.style.transform = 'translateX(-50%)';
        setTimeout(() => { el.style.transition = ''; }, 190);
      }
      dx = 0;
    };
    el.addEventListener('pointerup', end);
    el.addEventListener('pointercancel', end);
    return { show, dismiss };
  })();
  window.Toast = Toast;

  /* ---------------- me / state ---------------- */
  let me = { name: localStorage.getItem('ewName') || ('Guest' + Math.floor(100 + Math.random() * 900)) };
  if (!localStorage.getItem('ewName')) localStorage.setItem('ewName', me.name); /* keep the name stable across reloads */
  Net.S.me.name = me.name;
  let activeTab = 'connect';
  let unread = 0;
  const blobURLs = new Set();

  function nameFor(id) {
    if (id === Net.S.me.id) return me.name;
    const r = (Net.S.roster || []).find(p => p.id === id);
    if (r) return r.name;
    if (id === Net.S.hostId) return Net.S.hostName;
    return 'Peer';
  }
  function fmtSize(n) {
    if (n < 1024) return n + ' B';
    if (n < 1048576) return (n / 1024).toFixed(1) + ' KB';
    if (n < 1073741824) return (n / 1048576).toFixed(1) + ' MB';
    return (n / 1073741824).toFixed(2) + ' GB';
  }
  function now() {
    const d = new Date();
    return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
  }

  /* ---------------- tabs ---------------- */
  $$('.tab').forEach(b => b.addEventListener('click', () => switchTab(b.dataset.tab)));
  function switchTab(t) {
    activeTab = t;
    $$('.tab').forEach(b => b.classList.toggle('active', b.dataset.tab === t));
    $$('.sec').forEach(s => s.classList.toggle('active', s.id === 'sec-' + t));
    if (t === 'chat') { unread = 0; $('#unreadBadge').hidden = true; scrollBottom(); }
  }

  /* ---------------- net events ---------------- */
  Net.on('status', () => {
    const pill = $('#netPill'), txt = $('#netPillTxt');
    const n = Net.openCount();
    pill.classList.remove('on', 'wait');
    if (!Net.S.role) { txt.textContent = 'Offline'; return; }
    if (Net.S.role === 'host') {
      if (n > 0) { pill.classList.add('on'); txt.textContent = 'Hosting · ' + n + ' linked'; }
      else { pill.classList.add('wait'); txt.textContent = 'Hosting · waiting'; }
    } else {
      if (n > 0) { pill.classList.add('on'); txt.textContent = 'Linked'; }
      else { pill.classList.add('wait'); txt.textContent = 'Linking…'; }
    }
    $('#peerPill').hidden = n === 0;
    $('#peerPill').textContent = n + ' linked';
  });
  Net.on('peers', list => {
    const box = $('#peers');
    $('#peerCard').hidden = !(list && list.length);
    box.textContent = '';
    (list || []).forEach(p => {
      const c = document.createElement('span');
      c.className = 'chip';
      const d = document.createElement('i'); d.className = 'dot';
      const t = document.createElement('span');
      t.textContent = p.name || 'Peer';
      t.style.maxWidth = '120px'; t.style.overflow = 'hidden'; t.style.textOverflow = 'ellipsis';
      c.append(d, t);
      if (p.host) { const tag = document.createElement('b'); tag.className = 'tag'; tag.textContent = 'HOST'; c.append(tag); }
      if (p.id === Net.S.me.id) { c.style.borderColor = 'rgba(94,234,212,.5)'; }
      box.append(c);
    });
    Net.onStatus && Net.onStatus();
  });
  Net.on('warn', msg => { Toast.show(msg, 'err'); sysMsg(msg); });
  Net.on('msg', ({ inner, from }) => {
    if (from === Net.S.me.id) return;
    if (inner.t === 'msg') addMsg(from, inner.text, false);
    else FilesX.onInner(inner, from);
  });

  /* ---------------- chat ---------------- */
  const msgs = $('#msgs');
  function scrollBottom() { msgs.scrollTop = msgs.scrollHeight; }
  function nearBottom() { return msgs.scrollHeight - msgs.scrollTop - msgs.clientHeight < 120; }
  function sysMsg(text) {
    const s = document.createElement('div');
    s.className = 'sysmsg'; s.textContent = text;
    msgs.append(s); scrollBottom();
  }
  function addMsg(fromId, text, mine) {
    const stick = nearBottom();
    const row = document.createElement('div');
    row.className = 'msgrow' + (mine ? ' me' : '');
    if (!mine) {
      const who = document.createElement('span');
      who.className = 'who'; who.textContent = nameFor(fromId);
      row.append(who);
    }
    const b = document.createElement('div');
    b.className = 'bubble';
    b.textContent = text;
    const tm = document.createElement('span');
    tm.className = 'btime'; tm.textContent = now();
    b.append(tm);
    row.append(b);
    msgs.append(row);
    if (!mine && activeTab !== 'chat') {
      unread++; const bd = $('#unreadBadge');
      bd.textContent = unread > 9 ? '9+' : unread; bd.hidden = false;
    } else if (stick) scrollBottom();
  }

  async function sendMsg() {
    const inp = $('#msgInput');
    const v = inp.value.trim();
    if (!v) return;
    if (!Net.S.key || !Net.openCount()) { Toast.show('Not connected — host or join first', 'err'); return; }
    inp.value = '';
    const ok = await Net.send({ t: 'msg', text: v.slice(0, 2000) });
    if (!ok) { Toast.show('Link is closing', 'err'); return; }
    addMsg(Net.S.me.id, v, true);
  }
  $('#btnSend').addEventListener('click', sendMsg);
  $('#msgInput').addEventListener('keydown', e => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); sendMsg(); } });

  /* ---------------- transfers ---------------- */
  const TMap = new Map();
  let lastPaint = 0;
  const DL_ICO = '<svg viewBox="0 0 24 24"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><path d="M7 10l5 5 5-5"/><path d="M12 15V3"/></svg>';
  function iconFor(mime) {
    if (/^image\//.test(mime)) return '<svg viewBox="0 0 24 24"><rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8.5" cy="8.5" r="1.5"/><path d="M21 15l-5-5L5 21"/></svg>';
    if (/^video\//.test(mime)) return '<svg viewBox="0 0 24 24"><path d="M23 7l-7 5 7 5V7z"/><rect x="1" y="5" width="15" height="14" rx="2"/></svg>';
    if (/^audio\//.test(mime)) return '<svg viewBox="0 0 24 24"><path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/></svg>';
    return '<svg viewBox="0 0 24 24"><path d="M13 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9z"/><path d="M13 2v7h7"/></svg>';
  }
  function saveBlob(blob, name) {
    const a = document.createElement('a');
    const u = URL.createObjectURL(blob);
    blobURLs.add(u);
    a.href = u; a.download = name || 'file';
    document.body.append(a); a.click(); a.remove();
    setTimeout(() => { URL.revokeObjectURL(u); blobURLs.delete(u); }, 30000);
    Toast.show('Saved ' + (name || 'file'), 'ok');
  }

  function addTransferRow(fid, dir, meta, fromId) {
    /* Files section row */
    const row = document.createElement('div'); row.className = 'transfer';
    const tico = document.createElement('span'); tico.className = 'tico'; tico.innerHTML = iconFor(meta.mime);
    const tinfo = document.createElement('div'); tinfo.className = 'tinfo';
    const tname = document.createElement('div'); tname.className = 'tname'; tname.textContent = meta.name;
    const tsize = document.createElement('div'); tsize.className = 'tsize';
    tsize.textContent = (dir === 'in' ? 'from ' + nameFor(fromId || Net.S.me.id) + ' · ' : 'to peers · ') + fmtSize(meta.size);
    const tbar = document.createElement('div'); tbar.className = 'tbar';
    const tfill = document.createElement('div'); tfill.className = 'tfill';
    tbar.append(tfill); tinfo.append(tname, tsize, tbar);
    row.append(tico, tinfo);
    $('#transfers').append(row);
    updateTrCount();

    /* chat bubble */
    const br = document.createElement('div');
    br.className = 'msgrow' + (dir === 'out' ? ' me' : '');
    if (dir === 'in') { const w = document.createElement('span'); w.className = 'who'; w.textContent = nameFor(fromId); br.append(w); }
    const bub = document.createElement('div'); bub.className = 'bubble';
    const holder = document.createElement('div');
    holder.className = 'filehold';
    bub.append(holder);
    const fm = document.createElement('div'); fm.className = 'fmeta';
    const fn = document.createElement('span'); fn.className = 'fname'; fn.textContent = meta.name; fn.title = meta.name;
    const fs = document.createElement('span'); fs.className = 'fsize'; fs.textContent = fmtSize(meta.size);
    fm.append(fn, fs);
    bub.append(fm);
    const fbar = document.createElement('div'); fbar.className = 'fbar';
    const ffill = document.createElement('div'); ffill.className = 'ffill';
    fbar.append(ffill); bub.append(fbar);
    br.append(bub);
    msgs.append(br);
    if (activeTab === 'chat' || dir === 'in') scrollBottom();

    TMap.set(fid, { row, tname, tsize, tfill, tbar, holder, ffill, fbar, fm, dir, meta, fromId, done: false });
    return TMap.get(fid);
  }
  function updateTrCount() {
    $('#trCount').textContent = TMap.size ? TMap.size + ' transfer' + (TMap.size > 1 ? 's' : '') : 'None yet';
  }
  function paintProgress(t, got, total) {
    const pct = total ? Math.min(100, Math.round(got / total * 100)) : 0;
    t.tfill.style.width = pct + '%';
    t.ffill.style.width = pct + '%';
    t.tsize.textContent = (t.dir === 'in' ? 'from ' + nameFor(t.fromId || Net.S.me.id) + ' · ' : 'to peers · ') + fmtSize(got) + ' / ' + fmtSize(total);
  }

  /* files.js hooks */
  FilesX.bind({
    transfer(fid, dir, meta, fromId) { addTransferRow(fid, dir, meta, fromId); },
    progress(fid, got, total) {
      const t = TMap.get(fid); if (!t || t.done) return;
      const nowT = Date.now();
      if (nowT - lastPaint > 80 || got >= total) { lastPaint = nowT; paintProgress(t, got, total); }
    },
    done(fid, blob, meta, dir) {
      const t = TMap.get(fid); if (!t) return;
      t.done = true;
      t.tfill.style.width = '100%'; t.tfill.style.opacity = '.5';
      t.ffill.style.width = '100%';
      t.fbar.remove();
      t.tsize.textContent = (t.dir === 'in' ? 'from ' + nameFor(t.fromId || Net.S.me.id) + ' · ' : 'to peers · ') + fmtSize(meta.size) + ' · done';
      if (blob && t.dir === 'in') {
        const dlb = document.createElement('button');
        dlb.className = 'dlbtn'; dlb.innerHTML = DL_ICO;
        dlb.setAttribute('aria-label', 'Save ' + meta.name);
        dlb.addEventListener('click', () => saveBlob(blob, meta.name));
        t.row.append(dlb);
      }
      if (blob) renderPreview(t, blob, meta, t.dir);
      if (dir === 'in') Toast.show('Received ' + meta.name, 'ok');
      else Toast.show('Sent ' + meta.name, 'ok');
    },
    fail(msg) { Toast.show(msg, 'err'); },
    chatFile() {}
  });

  function renderPreview(t, blob, meta, dir) {
    const url = URL.createObjectURL(blob);
    blobURLs.add(url);
    if (/^image\//.test(meta.mime)) {
      const m = document.createElement('div'); m.className = 'media imgf';
      const img = document.createElement('img'); img.src = url; img.alt = meta.name; img.loading = 'lazy';
      img.addEventListener('click', () => openLightbox(url, meta, blob));
      m.append(img); t.holder.append(m);
    } else if (/^video\//.test(meta.mime)) {
      const m = document.createElement('div'); m.className = 'media';
      const v = document.createElement('video'); v.src = url; v.controls = true; v.preload = 'metadata';
      m.append(v); t.holder.append(m);
    } else if (/^audio\//.test(meta.mime)) {
      const a = document.createElement('audio'); a.className = 'aud'; a.src = url; a.controls = true;
      t.holder.append(a);
    }
    if (dir === 'in') {
      const dlb = document.createElement('button');
      dlb.className = 'dlbtn'; dlb.innerHTML = DL_ICO; dlb.style.marginLeft = 'auto'; dlb.style.marginTop = '6px';
      dlb.setAttribute('aria-label', 'Save ' + meta.name);
      dlb.addEventListener('click', () => saveBlob(blob, meta.name));
      t.fm.append(dlb);
    }
  }

  /* ---------------- lightbox ---------------- */
  const lb = $('#lightbox'), lbMedia = $('#lbMedia');
  let lbCurrent = null;
  function openLightbox(url, meta, blob) {
    lbMedia.textContent = '';
    if (/^image\//.test(meta.mime)) {
      const img = document.createElement('img'); img.src = url; img.alt = meta.name;
      lbMedia.append(img);
    } else if (/^video\//.test(meta.mime)) {
      const v = document.createElement('video'); v.src = url; v.controls = true; v.autoplay = true;
      lbMedia.append(v);
    }
    lbCurrent = { url, meta, blob };
    lb.hidden = false;
  }
  function closeLightbox() {
    lbMedia.textContent = ''; lb.hidden = true; lbCurrent = null;
  }
  $('#lbClose').addEventListener('click', closeLightbox);
  lb.addEventListener('click', e => { if (e.target === lb) closeLightbox(); });
  $('#lbSave').addEventListener('click', () => { if (lbCurrent) saveBlob(lbCurrent.blob, lbCurrent.meta.name); });
  document.addEventListener('keydown', e => { if (e.key === 'Escape' && !lb.hidden) closeLightbox(); });

  /* ---------------- file picking / drag-drop ---------------- */
  let sendQueue = Promise.resolve();
  function queueFiles(files) {
    for (const f of files) {
      sendQueue = sendQueue.then(() => FilesX.send(f)).catch(() => {});
    }
    Toast.show(files.length + ' file' + (files.length > 1 ? 's' : '') + ' queued', 'info');
  }
  $('#btnAttach').addEventListener('click', () => $('#filePick').click());
  $('#btnPick').addEventListener('click', () => $('#filePick').click());
  $('#filePick').addEventListener('change', e => { queueFiles(Array.from(e.target.files || [])); e.target.value = ''; });
  const drop = $('#drop');
  ['dragenter', 'dragover'].forEach(ev => drop.addEventListener(ev, e => { e.preventDefault(); drop.classList.add('over'); }));
  ['dragleave', 'drop'].forEach(ev => drop.addEventListener(ev, e => { e.preventDefault(); drop.classList.remove('over'); }));
  drop.addEventListener('drop', e => { if (e.dataTransfer && e.dataTransfer.files.length) queueFiles(Array.from(e.dataTransfer.files)); });
  msgs.addEventListener('dragover', e => e.preventDefault());
  msgs.addEventListener('drop', e => { e.preventDefault(); if (e.dataTransfer && e.dataTransfer.files.length) queueFiles(Array.from(e.dataTransfer.files)); });

  /* ---------------- host / join flows ---------------- */
  const hostIdle = $('#hostIdle'), hostFlow = $('#hostFlow');
  const joinFlow = $('#joinFlow'), joinStatus = $('#joinStatus');
  let inviteCode = '';

  $('#btnHost').addEventListener('click', async () => {
    try {
      const code = await Net.host();
      inviteCode = code;
      hostIdle.hidden = true; hostFlow.hidden = false;
      $('#hostCode').value = code;
      $('#hostAnswer').value = '';
      $('#hostAnswer').focus();
      Toast.show('Room hosted — send the invite code', 'ok');
    } catch (e) { Toast.show('Could not start hosting', 'err'); }
  });

  async function makeInvite() {
    const code = await Net.newInvite();
    inviteCode = code;
    $('#hostCode').value = code;
    $('#hostAnswer').value = '';
    Toast.show('New invite code ready', 'info');
  }
  $('#btnAddGuest').addEventListener('click', makeInvite);

  $('#btnAccept').addEventListener('click', async () => {
    const v = $('#hostAnswer').value.trim();
    if (!v) { Toast.show('Paste the reply code first', 'err'); return; }
    try {
      await Net.acceptReply(v);
      Toast.show('Linking…', 'info');
      $('#btnAddGuest').hidden = false;
    } catch (e) { Toast.show(e.message || 'Invalid reply code', 'err'); }
  });

  $('#btnJoin').addEventListener('click', async () => {
    const v = $('#joinCode').value.trim();
    if (!v) { Toast.show('Paste the invite code first', 'err'); return; }
    try {
      const reply = await Net.join(v);
      joinFlow.hidden = false;
      $('#guestAnswer').value = reply;
      $('#joinStatus').textContent = 'Waiting for host to link you…';
      Toast.show('Reply code ready — send it to the host', 'ok');
    } catch (e) { Toast.show(e.message || 'Invalid invite code', 'err'); }
  });

  /* copy helpers */
  async function copyText(text, what) {
    try { await navigator.clipboard.writeText(text); Toast.show(what + ' copied', 'ok'); }
    catch (e) {
      const ta = document.createElement('textarea');
      ta.value = text; document.body.append(ta); ta.select();
      try { document.execCommand('copy'); Toast.show(what + ' copied', 'ok'); }
      catch (e2) { Toast.show('Copy failed — select the text', 'err'); }
      ta.remove();
    }
  }
  $('#btnCopyInvite').addEventListener('click', () => copyText(inviteCode, 'Invite code'));
  $('#btnCopyLink').addEventListener('click', () => copyText(location.href.split('#')[0] + '#j=' + inviteCode, 'Invite link'));
  $('#btnCopyAnswer').addEventListener('click', () => copyText($('#guestAnswer').value, 'Reply code'));

  /* ---------------- settings ---------------- */
  $('#nameField').value = me.name;
  $('#btnSaveName').addEventListener('click', async () => {
    const v = $('#nameField').value.trim().slice(0, 24);
    if (!v) { Toast.show('Name can not be empty', 'err'); return; }
    me.name = v; localStorage.setItem('ewName', v); Net.setName(v);
    if (Net.S.role === 'host') Net.rosterPush();
    else if (Net.openCount()) { try { await Net.send({ t: 'hi', name: v, id: Net.S.me.id }); } catch (e) {} }
    Toast.show('Name saved', 'ok');
    emitPeersLocal();
  });
  function emitPeersLocal() {
    const list = Net.S.roster && Net.S.roster.length ? Net.S.roster : [{ id: Net.S.me.id, name: me.name, host: Net.S.role === 'host' }];
    Net.S.roster = list;
    const box = $('#peers');
    $('#peerCard').hidden = false;
    box.textContent = '';
    list.forEach(p => {
      const c = document.createElement('span'); c.className = 'chip';
      const d = document.createElement('i'); d.className = 'dot';
      const t = document.createElement('span'); t.textContent = p.name || 'Peer';
      t.style.maxWidth = '120px'; t.style.overflow = 'hidden'; t.style.textOverflow = 'ellipsis';
      c.append(d, t);
      if (p.host) { const tag = document.createElement('b'); tag.className = 'tag'; tag.textContent = 'HOST'; c.append(tag); }
      box.append(c);
    });
  }

  $('#autoSave').checked = localStorage.getItem('ewAutoSave') === '1';
  $('#autoSave').addEventListener('change', e => localStorage.setItem('ewAutoSave', e.target.checked ? '1' : '0'));

  $('#btnClearChat').addEventListener('click', () => {
    msgs.textContent = '';
    Toast.show('Chat cleared', 'ok');
  });
  $('#btnResetAll').addEventListener('click', () => {
    Net.reset();
    msgs.textContent = '';
    TMap.clear(); $('#transfers').textContent = '';
    blobURLs.forEach(u => URL.revokeObjectURL(u)); blobURLs.clear();
    updateTrCount();
    hostIdle.hidden = false; hostFlow.hidden = true;
    joinFlow.hidden = true; $('#joinCode').value = '';
    localStorage.clear();
    Net.S.me.name = me.name = 'Guest' + Math.floor(100 + Math.random() * 900);
    localStorage.setItem('ewName', me.name);
    $('#nameField').value = me.name;
    emitPeersLocal();
    updateStatusLocal();
    Toast.show('App reset', 'ok');
  });
  function updateStatusLocal() {
    const pill = $('#netPill'), txt = $('#netPillTxt');
    pill.classList.remove('on', 'wait');
    txt.textContent = 'Offline';
    $('#peerPill').hidden = true;
  }

  /* ---------------- PWA ---------------- */
  let deferredPrompt = null;
  window.addEventListener('beforeinstallprompt', e => {
    e.preventDefault(); deferredPrompt = e;
    $('#btnInstall').hidden = false;
  });
  $('#btnInstall').addEventListener('click', async () => {
    if (!deferredPrompt) { Toast.show('Use your browser menu to install', 'info'); return; }
    deferredPrompt.prompt();
    const c = await deferredPrompt.userChoice;
    if (c && c.outcome === 'accepted') Toast.show('Installed', 'ok');
    deferredPrompt = null; $('#btnInstall').hidden = true;
  });
  if ('serviceWorker' in navigator && /^https?:$/.test(location.protocol)) {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('sw.js').catch(() => {});
    });
  }
  window.addEventListener('beforeunload', e => {
    if (Net.openCount()) { e.preventDefault(); e.returnValue = ''; }
  });

  /* ---------------- age + terms gate ---------------- */
  if (!localStorage.getItem('ewGate')) $('#gate').hidden = false;
  $('#btnAgree').addEventListener('click', () => {
    localStorage.setItem('ewGate', '1');
    $('#gate').hidden = true;
    Toast.show('Welcome to eWiShare', 'ok');
  });

  /* ---------------- invite link (#j=code) ---------------- */
  if (location.hash.startsWith('#j=') && location.hash.length > 10) {
    const code = location.hash.slice(3);
    switchTab('connect');
    $('#joinCode').value = code;
    Toast.show('Invite loaded — press Join', 'info', 6000);
  }

  emitPeersLocal();
  updateStatusLocal();
})();
