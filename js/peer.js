/* eWiShare — peer.js
   Serverless WebRTC pairing (host = offerer, guest = answerer; SDP travels by QR or paste),
   the encrypted PeerLink (heartbeat + drop detection) and the HostHub (multi-guest). */

import {
  DIR_HOST, DIR_GUEST, MAGIC_META, MAGIC_BULK,
  sealFrame, openFrame, deriveKey, makePairCode, randomBytes, u8ToB64, b64ToU8,
  packPayload, unpackPayload, fnv1a, MAX_META_PLAIN
} from './crypto.js';
import { packBulkPlain, unpackBulkPlain } from './transfer.js';

export const DEFAULT_STUN = [
  'stun:stun.l.google.com:19302',
  'stun:stun1.l.google.com:19302',
  'stun:stun.cloudflare.com:3478'
];

const HB_PING_MS = 3000;   // heartbeat interval
const HB_DEAD_MS = 12000;  // no inbound frame for this long = dead peer

function rtcConfig(stunList) {
  return {
    iceServers: stunList.map(u => ({ urls: u })).filter(s => s.urls),
    iceCandidatePoolSize: 4
  };
}

/* wait for full ICE gathering (non-trickle SDP -> QR contains every candidate,
   so the connection carries both LAN and public paths and survives route changes) */
async function gatherComplete(pc, timeoutMs = 4000) {
  if (pc.iceGatheringState === 'complete') return;
  await new Promise(res => {
    const t0 = Date.now();
    const fin = () => { clearInterval(iv); pc.removeEventListener('icegatheringstatechange', ch); res(); };
    const ch = () => { if (pc.iceGatheringState === 'complete') fin(); };
    const iv = setInterval(() => { if (pc.iceGatheringState === 'complete' || Date.now() - t0 > timeoutMs) fin(); }, 100);
    pc.addEventListener('icegatheringstatechange', ch);
  });
}
function sdpHasCandidates(sdp) { return /a=candidate:/.test(sdp || ''); }

/* ============================ PeerLink ============================ */
export class PeerLink {
  constructor(dc, pc, key, myDir, chunkSize) {
    this.dc = dc; this.pc = pc; this.key = key;
    this.myDir = myDir;
    this.peerDir = myDir === DIR_HOST ? DIR_GUEST : DIR_HOST;
    this.sendCounter = 0;
    this.recvCounter = 0;
    this.dead = false;
    this.state = 'open';
    this.chunk = Math.min(chunkSize || 131072, Math.max(16384, Math.floor((dc.maxMessageSize || 262144) - 64)));
    this.high = Math.max(this.chunk * 8, 1048576);
    this.low = Math.max(this.chunk * 2, 262144);
    this.lastRecvAt = performance.now();
    this.onmeta = () => {}; this.onbulk = () => {}; this.onstate = () => {}; this.onerror = () => {};
    this.name = '';
    this.peerId = '';
    this._hb = null;
  }

  start() {
    this.dc.binaryType = 'arraybuffer';
    this.dc.bufferedAmountLowThreshold = this.low;
    this.dc.onmessage = ev => this._recv(new Uint8Array(ev.data));
    this.dc.onclose = () => this._fail('channel closed');
    this.dc.onerror = () => this._fail('channel error');
    if (this.pc) {
      this.pc.onconnectionstatechange = () => {
        const s = this.pc.connectionState;
        if (s === 'failed' || s === 'closed') this._fail('connection ' + s);
        else if (s === 'disconnected') this._setState('reconnecting');
        else if (s === 'connected') this._setState('open');
      };
    }
    this._hb = setInterval(() => this._ping(), HB_PING_MS);
    this._setState('open');
  }

  _ping() {
    if (this.dead) return;
    if (performance.now() - this.lastRecvAt > HB_DEAD_MS) {
      this._fail('peer timed out');
      return;
    }
    try { this.sendMeta({ t: '__ping' }); } catch { this._fail('send failed'); }
  }

  _recv(wire) {
    if (this.dead) return;
    this.lastRecvAt = performance.now();
    // serialize: counter checks must follow arrival order, async decrypts may finish out of order
    this._recvChain = (this._recvChain || Promise.resolve()).then(async () => {
      if (this.dead) return;
      const r = await openFrame(this.key, this.peerDir, this.recvCounter, wire);
      if (this.dead) return;
      if (r.err) { this.onerror(r.err); this._fail('protocol ' + r.err); return; }
      this.recvCounter++;
      if (r.magic === MAGIC_META) {
        let obj = null;
        try { obj = JSON.parse(new TextDecoder().decode(r.pt)); } catch { this._fail('bad meta'); return; }
        if (obj && typeof obj.t === 'string' && obj.t.length <= 24) this.onmeta(obj);
      } else {
        const b = unpackBulkPlain(r.pt);
        if (!b) { this._fail('bad bulk'); return; }
        this.onbulk(b.fid, b.seq, b.offset, b.payload);
      }
    }).catch(() => this._fail('recv error'));
  }

  /* All sends go through one chain: concurrent async encrypts can resolve out of
     order, which would scramble the counter order on the wire and trip the
     receiver's replay protection. Serializing keeps frames strictly ordered. */
  sendMeta(obj) {
    if (this.dead) return Promise.reject(new Error('link dead'));
    const json = JSON.stringify(obj);
    if (json.length > MAX_META_PLAIN) return Promise.reject(new Error('meta too large'));
    const plain = new TextEncoder().encode(json);
    this._sendChain = (this._sendChain || Promise.resolve()).then(async () => {
      if (this.dead) throw new Error('link dead');
      const w = await sealFrame(this.key, this.myDir, this.sendCounter++, MAGIC_META, plain);
      this._sendWire(w);
    });
    return this._sendChain;
  }
  sendMetaNow(obj) { // fire-and-forget variant used in hot paths
    this.sendMeta(obj).catch(() => {});
  }

  sendBulk(fid, seq, offset, u8) {
    if (this.dead) return Promise.reject(new Error('link dead'));
    if (this.dc.readyState !== 'open') return Promise.reject(new Error('channel not open'));
    const plain = packBulkPlain(fid, seq, offset, u8);
    this._sendChain = (this._sendChain || Promise.resolve()).then(async () => {
      if (this.dead) throw new Error('link dead');
      if (this.dc.readyState !== 'open') throw new Error('channel not open');
      if (this.dc.bufferedAmount > this.high) await this._waitLow();
      if (this.dead) throw new Error('link dead');
      const w = await sealFrame(this.key, this.myDir, this.sendCounter++, MAGIC_BULK, plain);
      this._sendWire(w);
    });
    return this._sendChain;
  }

  _sendWire(w) {
    if (this.dead || this.dc.readyState !== 'open') throw new Error('channel not open');
    this.dc.send(w.buffer);
  }

  _waitLow() {
    return new Promise(res => {
      let settled = false;
      const fin = () => { if (!settled) { settled = true; clearInterval(iv); this.dc.removeEventListener('bufferedamountlow', fin); res(); } };
      const iv = setInterval(() => { if (this.dead || this.dc.readyState !== 'open' || this.dc.bufferedAmount <= this.low) fin(); }, 120);
      this.dc.addEventListener('bufferedamountlow', fin);
      if (this.dc.bufferedAmount <= this.low) fin();
    });
  }

  _setState(s) { if (this.state !== s) { this.state = s; this.onstate(s); } }
  _fail(reason) {
    if (this.dead) return;
    this.dead = true;
    this.state = 'lost';
    clearInterval(this._hb);
    try { this.dc.close(); } catch {}
    try { this.pc && this.pc.close(); } catch {}
    this.onstate('lost', reason);
  }
  close(reason) {
    if (!this.dead) {
      try { this.sendMetaNow({ t: '__bye' }); } catch {}
    }
    this._fail(reason || 'closed');
  }
}

/* ============================ HostHub (host side) ============================ */
export class HostHub {
  constructor(opts = {}) {
    this.stun = opts.stun || DEFAULT_STUN;
    this.chunk = opts.chunk || 131072;
    this.peers = new Map();      // peerId -> {link, name, id}
    this.pending = new Map();    // inviteId -> {pc, dc, code, salt}
    this.onPeer = () => {};      // (link)
    this.onLeft = () => {};      // (link, reason)
    this.onInvite = () => {};    // ()
    this._inviteSeq = 0;
  }

  get viewers() { return this.peers.size; }

  async makeInvite() {
    const code = makePairCode();
    const salt = u8ToB64(randomBytes(16));
    const mk = () => {
      const pc = new RTCPeerConnection(rtcConfig(this.stun));
      const dc = pc.createDataChannel('eWiShare', { ordered: true });
      const entry = { pc, dc, code, salt, opened: false };
      // attach BEFORE any await: with instant ICE the channel can open while we still await
      dc.onopen = () => this._onOpen(entry);
      dc.onerror = () => { try { pc.close(); } catch {} };
      return entry;
    };
    let entry = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      const e = mk();
      await e.pc.setLocalDescription(await e.pc.createOffer());
      await gatherComplete(e.pc);
      if (sdpHasCandidates(e.pc.localDescription && e.pc.localDescription.sdp)) { entry = e; break; }
      try { e.pc.close(); } catch {} // no candidates gathered (network hiccup) — retry
      await new Promise(r => setTimeout(r, 250));
    }
    if (!entry) entry = mk(); // last resort
    const inviteId = (++this._inviteSeq).toString(36) + '-' + u8ToB64(randomBytes(3)).slice(0, 4);
    const payload = { v: 2, i: inviteId, c: code, s: salt, o: entry.pc.localDescription.sdp };
    this.pending.set(inviteId, entry);
    if (this.pending.size > 6) { // drop oldest stale invite
      const first = this.pending.keys().next().value;
      const p = this.pending.get(first);
      if (p) { try { p.pc.close(); } catch {} }
      this.pending.delete(first);
    }
    const payloadStr = await packPayload(payload);
    this.onInvite();
    return { payloadStr, code, inviteId };
  }

  async _onOpen(entry) {
    if (entry.opened || this._ending) return;
    entry.opened = true;
    // buffer any frames that arrive while we derive the key (~300ms)
    const early = [];
    entry.dc.onmessage = ev => early.push(ev.data);
    const key = await deriveKey(entry.code, entry.salt);
    const link = new PeerLink(entry.dc, entry.pc, key, DIR_HOST, this.chunk);
    this._wire(link); // start() reassigns dc.onmessage
    for (const m of early) { try { link._recv(new Uint8Array(m)); } catch {} } // replay in order
  }

  async acceptReply(payloadStr) {
    let reply;
    try { reply = await unpackPayload(payloadStr); } catch { return { ok: false, err: 'unreadable reply' }; }
    if (!reply || reply.v !== 2 || !reply.i || !reply.a) return { ok: false, err: 'malformed reply' };
    const entry = this.pending.get(reply.i);
    if (!entry) return { ok: false, err: 'invite expired — show the latest invite QR' };
    try {
      await entry.pc.setRemoteDescription({ type: 'answer', sdp: reply.a });
    } catch { return { ok: false, err: 'bad answer SDP' }; }
    this.pending.delete(reply.i);
    if (entry.dc.readyState === 'open') this._onOpen(entry); // already open (fast ICE) — event missed
    return { ok: true };
  }

  _wire(link) {
    const hub = this;
    link.onmeta = obj => hub._onMeta(link, obj);
    link.onstate = (s, why) => hub._onState(link, s, why);
    link.start();
  }

  _onMeta(link, obj) {
    if (obj.t === 'hello') {
      const id = String(obj.id || '').slice(0, 16) || ('p' + Math.random().toString(36).slice(2, 8));
      const name = String(obj.name || 'Guest').slice(0, 40);
      link.peerId = id; link.name = name;
      if (!this.peers.has(id)) this.peers.set(id, { link, name });
      link.sendMetaNow({ t: 'welcome', id, films: 'sync' });
      this.onPeer(link, name);
    } else if (this.onAppMeta) {
      this.onAppMeta(link, obj);
    }
  }

  _onState(link, s, why) {
    if (s === 'lost' && link.peerId) {
      const gone = this.peers.get(link.peerId);
      this.peers.delete(link.peerId);
      this.onLeft(link, why || '', gone ? gone.name : link.name);
      // notify remaining peers
      this.broadcast({ t: 'peer-left', name: gone ? gone.name : (link.name || 'A guest') });
    }
  }

  broadcast(obj) { for (const p of this.peers.values()) { try { p.link.sendMetaNow(obj); } catch {} } }

  endSession() {
    this.broadcast({ t: 'bye' });
    for (const p of this.peers.values()) { try { p.link.close('host ended'); } catch {} }
    this.peers.clear();
    for (const p of this.pending.values()) { try { p.pc.close(); } catch {} }
    this.pending.clear();
  }
}

/* ============================ GuestClient ============================ */
export class GuestClient {
  constructor(opts = {}) {
    this.stun = opts.stun || DEFAULT_STUN;
    this.chunk = opts.chunk || 131072;
    this.link = null;
    this.onlink = () => {};
    this.onpayload = () => {}; // reply string ready for host to scan
  }

  async join(payloadStr) {
    const inv = await unpackPayload(payloadStr);
    if (!inv || inv.v !== 2 || !inv.o || !inv.c || !inv.s) throw new Error('unreadable invite');
    this.code = inv.c; this.salt = inv.s;
    this._early = [];
    let answerSdp = null, pc = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      pc = new RTCPeerConnection(rtcConfig(this.stun));
      this.pc = pc;
      this._early = [];
      this._dc = null;
      await pc.setRemoteDescription({ type: 'offer', sdp: inv.o });
      await pc.setLocalDescription(await pc.createAnswer());
      await gatherComplete(pc);
      answerSdp = pc.localDescription.sdp;
      if (sdpHasCandidates(answerSdp)) break;
      try { pc.close(); } catch {} // no candidates — retry with a fresh pc
      await new Promise(r => setTimeout(r, 250));
    }
    pc.ondatachannel = ev => {
      const ch = ev.channel;
      ch.onmessage = e => this._early.push(e.data); // buffer until the link is wired
      this._dc = ch;
      this._scheduleLink();
    };
    const reply = { v: 2, i: inv.i, a: answerSdp };
    const replyStr = await packPayload(reply);
    this.onpayload(replyStr);
    return { replyStr, code: inv.c };
  }

  async _scheduleLink() {
    if (this._linkBusy) return;
    this._linkBusy = true;
    try {
      const key = await deriveKey(this.code, this.salt);
      const ch = this._dc;
      for (;;) {
        if (!ch) return; // no datachannel yet — datachannel event will re-schedule
        if (ch.readyState === 'open') break;
        await new Promise(r => setTimeout(r, 120));
      }
      const link = new PeerLink(ch, this.pc, key, DIR_GUEST, this.chunk);
      this.link = link;
      this.onlink(link);   // synchronous wiring (assigns onmeta/onbulk/onstate)
      link.start();        // attach transport handlers + heartbeat — CRITICAL: without it the guest never receives
      for (const m of this._early) { try { link._recv(new Uint8Array(m)); } catch {} } // replay in order
      this._early = [];
    } finally { this._linkBusy = false; }
  }

  sayHello(link, name, id) {
    link.sendMetaNow({ t: 'hello', name, id });
  }
}
