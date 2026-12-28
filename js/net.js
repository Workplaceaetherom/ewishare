/* eWiShare — net.js
   Connection layer. NO third-party broker, NO server.js.
   Host button = your device IS the server:
     · Host creates a room and emits an invite code (WebRTC offer + room key).
     · Guest pastes it, sends back a reply code (answer).
     · Devices link directly (WebRTC data channels, DTLS transport).
     · Host relays traffic between guests (star topology, host = hub).
   STUN (standard NAT helper) is used for connectivity; it stores nothing. */
(function () {
  'use strict';
  const TE = new TextEncoder(), TD = new TextDecoder();
  const ICE = {
    iceServers: [{
      urls: ['stun:stun.cloudflare.com:3478', 'stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302']
    }]
  };

  /* ---- code packing (base64url, no spaces/quotes — safe in links & args) ---- */
  function pack(o) {
    const u = TE.encode(JSON.stringify(o));
    let s = '';
    for (let i = 0; i < u.length; i += 0x4000) s += String.fromCharCode.apply(null, u.subarray(i, i + 0x4000));
    return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }
  function unpack(str) {
    let s = String(str || '').replace(/\s+/g, '').replace(/-/g, '+').replace(/_/g, '/');
    s += '='.repeat((4 - s.length % 4) % 4);
    const bin = atob(s);
    const u = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
    return JSON.parse(TD.decode(u));
  }
  function uid() {
    const r = crypto.randomUUID ? crypto.randomUUID() : 'p' + Math.random().toString(36).slice(2, 12);
    return r.replace(/-/g, '').slice(0, 10);
  }

  /* ---- state ---- */
  const S = {
    role: null,          // 'host' | 'guest'
    roomKey: null, key: null,
    hostName: 'Host', hostId: null,
    me: { id: uid(), name: '' },
    slots: new Map(),    // slotId -> { id, pc, dc, peer:{id,name}, ready, host }
    pending: null,
    roster: []           // [{id, name, host}]
  };

  /* ---- tiny event bus ---- */
  const bus = { msg: [], peers: [], status: [], warn: [] };
  function on(ev, fn) { if (bus[ev] && typeof fn === 'function') bus[ev].push(fn); }
  function emit(ev, d) {
    (bus[ev] || []).forEach(fn => { try { fn(d); } catch (e) { console.error('[eWiShare]', ev, e); } });
  }

  /* ---- RTCPeerConnection helpers ---- */
  function createPC() {
    const pc = new RTCPeerConnection(ICE);
    pc.cands = [];
    pc.addEventListener('icecandidate', e => { if (e.candidate) pc.cands.push(e.candidate); });
    return pc;
  }
  function gathered(pc) {
    return new Promise(res => {
      if (pc.iceGatheringState === 'complete') return res();
      const t = setTimeout(res, 3200); // safety net — slow STUN never blocks the UI
      pc.addEventListener('icegatheringstatechange', () => {
        if (pc.iceGatheringState === 'complete') { clearTimeout(t); res(); }
      });
    });
  }
  /* non-trickle safety: ensure SDP carries the candidates */
  function finalizeLocal(pc) {
    let sdp = pc.localDescription.sdp;
    if (!/a=candidate/.test(sdp) && pc.cands.length) {
      sdp = sdp.replace(/\r\n$/, '');
      for (const c of pc.cands) sdp += '\r\na=' + c.candidate;
    }
    return { type: pc.localDescription.type, sdp };
  }

  /* ---- slot wiring ---- */
  function wireChannel(slot) {
    const dc = slot.dc;
    dc.onopen = async () => {
      slot.ready = true;
      try { await sendOn(slot, { t: 'hi', name: S.me.name, id: S.me.id }); } catch (e) {}
      if (S.role === 'host') rosterPush();
      emit('status');
    };
    dc.onclose = () => { slot.ready = false; dropSlot(slot); };
    dc.onmessage = e => onData(slot, e.data);
  }
  function wirePC(slot) {
    slot.pc.addEventListener('connectionstatechange', () => {
      const st = slot.pc.connectionState;
      if (st === 'failed' || st === 'closed') dropSlot(slot);
      if (st === 'disconnected') {
        setTimeout(() => { if (slot.pc.connectionState !== 'connected') dropSlot(slot); }, 5000);
      }
    });
  }

  async function sendOn(slot, inner) {
    const env = await CryptoX.seal(inner, S.key);
    env.v = 1; env.from = S.me.id;
    slot.dc.send(JSON.stringify(env));
  }
  async function onData(slot, raw) {
    let env;
    try { env = JSON.parse(raw); } catch (e) { return; }
    if (!env || !env.ct) return;
    let inner;
    try { inner = await CryptoX.open(env, S.key); }
    catch (e) { emit('warn', 'Bad ciphertext'); return; }

    if (inner.t === 'hi') {
      if (S.role === 'host') {
        if (slot.peer) slot.peer.name = inner.name || slot.peer.name;
        rosterPush();
      } else {
        if (env.from === S.hostId) S.hostName = inner.name || S.hostName;
        else { const r = S.roster.find(x => x.id === env.from); if (r) r.name = inner.name || r.name; }
        emit('status');
      }
      return;
    }
    if (inner.t === 'roster') { S.roster = inner.list; emit('peers', inner.list); return; }
    /* msg / fmeta / fchunk / fdone */
    emit('msg', { inner, from: env.from, slotId: slot.id });
    if (S.role === 'host') relay(env, slot); // host = server: forward to other guests
  }
  function relay(env, fromSlot) {
    const raw = JSON.stringify(env);
    for (const s of S.slots.values()) {
      if (s !== fromSlot && s.ready) { try { s.dc.send(raw); } catch (e) {} }
    }
  }

  function dropSlot(slot) {
    if (!S.slots.has(slot.id)) return;
    try { slot.pc.close(); } catch (e) {}
    S.slots.delete(slot.id);
    if (S.role === 'host') { rosterPush(); emit('status'); emit('warn', (slot.peer && slot.peer.name ? slot.peer.name : 'Peer') + ' left'); }
    else if (slot.host) {
      S.role = null;
      emit('status'); emit('warn', 'Host disconnected');
    }
  }

  function rosterPush() {
    const list = [{ id: S.me.id, name: S.me.name, host: true }];
    for (const s of S.slots.values()) if (s.peer && (s.ready || s.pc.signalingState !== 'closed')) list.push(s.peer);
    S.roster = list;
    broadcast({ t: 'roster', list });
    emit('peers', list);
  }
  async function broadcast(inner) {
    if (!S.key) return;
    const env = await CryptoX.seal(inner, S.key);
    env.v = 1; env.from = S.me.id;
    const raw = JSON.stringify(env);
    let n = 0;
    for (const s of S.slots.values()) if (s.ready) { try { s.dc.send(raw); n++; } catch (e) {} }
    return n;
  }

  /* ---- HOST: your device is the server ---- */
  async function host() {
    reset(false);
    S.role = 'host';
    const pair = await CryptoX.genKey();
    S.roomKey = pair.raw; S.key = pair.k;
    emit('status');
    return newInvite();
  }
  async function newInvite() {
    if (S.role !== 'host') throw new Error('Not hosting');
    if (S.pending) { try { S.pending.pc.close(); } catch (e) {} S.slots.delete(S.pending.id); }
    const slot = { id: uid(), pc: createPC(), dc: null, peer: null, ready: false };
    slot.dc = slot.pc.createDataChannel('eWS', { ordered: true });
    S.slots.set(slot.id, slot);
    S.pending = slot;
    wireChannel(slot); wirePC(slot);
    const offer = await slot.pc.createOffer();
    await slot.pc.setLocalDescription(offer);
    await gathered(slot.pc);
    const d = finalizeLocal(slot.pc);
    rosterPush();
    return pack({ v: 1, r: 'i', d: d.sdp, ty: d.type, k: S.roomKey, n: S.me.name, hid: S.me.id });
  }
  async function acceptReply(str) {
    const c = unpack(str);
    if (c.r !== 'a') throw new Error('That is not a reply code');
    const slot = S.pending;
    if (!slot) throw new Error('No pending invite — generate a new one');
    slot.peer = { id: c.i || uid(), name: c.n || 'Guest' };
    await slot.pc.setRemoteDescription({ type: c.ty || 'answer', sdp: c.d });
    S.pending = null;
  }

  /* ---- GUEST: join a hosted room ---- */
  async function join(str) {
    let c;
    try { c = unpack(str); } catch (e) { throw new Error('Could not read that invite code'); }
    if (c.r !== 'i') throw new Error('That is not an invite code');
    reset(false);
    S.role = 'guest';
    S.roomKey = c.k;
    S.key = await CryptoX.impKey(c.k);
    S.hostName = c.n || 'Host';
    S.hostId = c.hid || uid();
    S.roster = [{ id: S.me.id, name: S.me.name }];
    const slot = { id: uid(), pc: createPC(), dc: null, peer: { id: S.hostId, name: S.hostName }, ready: false, host: true };
    S.slots.set(slot.id, slot);
    slot.pc.ondatachannel = e => { slot.dc = e.channel; wireChannel(slot); };
    wirePC(slot);
    await slot.pc.setRemoteDescription({ type: c.ty || 'offer', sdp: c.d });
    const ans = await slot.pc.createAnswer();
    await slot.pc.setLocalDescription(ans);
    await gathered(slot.pc);
    const d = finalizeLocal(slot.pc);
    emit('status');
    return pack({ v: 1, r: 'a', d: d.sdp, ty: d.type, n: S.me.name, i: S.me.id });
  }

  /* ---- sending (any inner object) ---- */
  async function send(inner) {
    if (!S.key) return 0;
    return broadcast(inner);
  }

  function reset(emitEvt = true) {
    for (const s of S.slots.values()) { try { s.pc.close(); } catch (e) {} }
    S.slots.clear();
    S.pending = null;
    S.role = null; S.roomKey = null; S.key = null; S.roster = [];
    if (emitEvt) { emit('peers', []); emit('status'); }
  }

  function eachDC(fn) { for (const s of S.slots.values()) if (s.ready && s.dc) fn(s.dc); }
  function openCount() { let n = 0; for (const s of S.slots.values()) if (s.ready) n++; return n; }
  function setName(n) { S.me.name = n || S.me.name; }

  window.Net = { S, on, host, newInvite, acceptReply, join, send, reset, rosterPush, eachDC, openCount, setName };
})();
