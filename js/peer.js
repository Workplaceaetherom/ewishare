/* eWiShare — peer.js
   Serverless WebRTC: the host device IS the server.
   - Signaling is manual (QR / copy-paste), so no broker, no Cloudflare, no server.js.
     The invite carries the host's SDP offer + a fresh 256-bit link key, compressed.
   - Each guest gets its own invite and its own key.
   - Bulk frames are encrypted per chunk (see crypto.js) and rate-limited by
     bufferedAmount backpressure, so 10GB+ transfers never blow memory.
   - Heartbeat every 2s detects drops; the host's session (hub) keeps running
     until the host explicitly stops it — dropped guests rejoin with one scan. */

import { b64, unb64, fnv1a, deriveLinkKeys, MetaCipher, BulkCipher, pack, unpack, LIMITS } from './crypto.js';

export const PROTOCOL = 1;
const GATHER_MS = 2500;           // wait this long for ICE candidates before packing the SDP
const HEARTBEAT_MS = 2000;
const MISSED_RECONNECT = 3;       // ~6s  -> "reconnecting"
const MISSED_DEAD = 8;            // ~16s -> close
const MAX_META_RATE = 240;        // control messages per second (burst 480)

export const DEFAULT_STUN = [
  'stun:stun.l.google.com:19302',
  'stun:stun1.l.google.com:19302',
  'stun:stun.cloudflare.com:3478'
];

function pcConfig(stunList) {
  const urls = (Array.isArray(stunList) && stunList.length ? stunList : DEFAULT_STUN)
    .map(s => String(s).trim()).filter(s => /^stuns?:[\w.:\-]+$/i.test(s));
  return { iceServers: urls.length ? [{ urls }] : [], bundlePolicy: 'max-bundle' };
}

function waitGathering(pc, ms) {
  return new Promise(res => {
    if (pc.iceGatheringState === 'complete') return res();
    const t = setTimeout(() => res(), ms);
    pc.addEventListener('icegatheringstatechange', () => {
      if (pc.iceGatheringState === 'complete') { clearTimeout(t); res(); }
    });
  });
}

/* ===================================================================== */
export class Link {
  constructor(role, pc, dc, rawKey, opts = {}) {
    this.role = role;                      // 'host' | 'guest'
    this.pc = pc; this.dc = dc;
    this.peerId = opts.peerId || ('p' + Math.random().toString(36).slice(2, 9));
    this.chunk = opts.chunk || 131072;
    this.dead = false;
    this.closing = false;
    this.lastPong = performance.now();
    this.missed = 0;
    this.metaTokens = MAX_META_RATE * 2;
    this.metaCount = 0;
    this.streams = new Map();              // streamKey -> { baseIv, cipher }
    this.sendQ = Promise.resolve();
    this.onopen = () => {}; this.onmeta = () => {}; this.onbulk = () => {};
    this.onclose = () => {}; this.onstate = () => {};
    deriveLinkKeys(rawKey).then(keys => {
      this.meta = new MetaCipher(keys.metaKey);
      this.bulk = new BulkCipher(keys.bulkKey);
      this._wire();
    }).catch(e => this.close('key-error'));
  }

  _wire() {
    const dc = this.dc;
    dc.binaryType = 'arraybuffer';
    dc.bufferedAmountLowThreshold = Math.min(1 << 20, this.chunk * 8);
    dc.onmessage = ev => this._onmessage(ev);
    dc.onopen = () => {
      this.lastPong = performance.now();
      this._hb = setInterval(() => this._heartbeat(), HEARTBEAT_MS);
      this._rf = setInterval(() => this._refill(), 1000);
      this.onopen(this);
    };
    dc.onclose = () => this.close(this.closing ? 'closed' : 'dropped');
    dc.onerror = () => {};
    this.pc.onconnectionstatechange = () => {
      const s = this.pc.connectionState;
      if (s === 'failed' || s === 'closed' || s === 'disconnected') {
        // transient 'disconnected' is survived by SCTP; only give up when it hard-fails
        if (s === 'failed' || s === 'closed') this.close(s === 'closed' ? 'closed' : 'failed');
      }
    };
  }

  _heartbeat() {
    if (this.dead) return;
    const idle = performance.now() - this.lastPong;
    if (idle > HEARTBEAT_MS * MISSED_DEAD) { this.close('timeout'); return; }
    if (idle > HEARTBEAT_MS * MISSED_RECONNECT) this.onstate('reconnecting');
    this.sendMetaNow({ t: 'ping', ts: Date.now() });
  }

  _onmessage(ev) {
    if (this.dead) return;
    const u8 = new Uint8Array(ev.data);
    if (u8.length > LIMITS.meta + 64) { this.close('oversize'); return; }
    const kind = u8[0];
    if (kind === 0x01) {
      if (--this.metaTokens < 0) { this.close('flood'); return; }
      this.meta.decrypt(u8.subarray(1)).then(obj => {
        if (!obj || typeof obj !== 'object' || typeof obj.t !== 'string') return;
        if (obj.t === 'pong') { this.lastPong = performance.now(); this.missed = 0; return; }
        if (obj.t === 'ping') { this.sendMetaNow({ t: 'pong', ts: obj.ts }); return; }
        if (obj.t === 'bye') { this.closing = true; this.close('bye'); return; }
        this.onmeta(obj);
      }).catch(() => this.close('bad-meta'));
      return;
    }
    if (kind === 0x02) {
      if (u8.length < 10) return;
      const streamKey = (u8[1] << 24 | u8[2] << 16 | u8[3] << 8 | u8[4]) >>> 0;
      const seq = (u8[5] << 24 | u8[6] << 16 | u8[7] << 8 | u8[8]) >>> 0;
      const st = this.streams.get(streamKey);
      if (!st) return;
      st.cipher.decrypt(st.baseIv, seq, u8.subarray(9)).then(r => {
        this.onbulk(streamKey, seq, r.offset, r.data);
      }).catch(() => this.close('bad-chunk'));
    }
  }

  /* refill rate tokens */
  _refill() {
    this.metaTokens = Math.min(MAX_META_RATE * 2, this.metaTokens + MAX_META_RATE / 10);
  }

  /* ---- sending ---- */
  registerStream(fid, baseIv) {
    const key = fnv1a(fid);
    this.streams.set(key, { baseIv, cipher: this.bulk });
    return key;
  }
  dropStream(fid) { this.streams.delete(fnv1a(fid)); }

  sendMetaNow(obj) {
    if (this.dead || !this.meta || this.dc.readyState !== 'open') return;
    this.sendQ = this.sendQ.then(() => this.meta.encrypt(obj)).then(u8 => {
      const frame = new Uint8Array(u8.length + 1);
      frame[0] = 0x01; frame.set(u8, 1);
      this._sendFrame(frame);
    }).catch(() => {});
  }
  sendMeta(obj) { this.sendMetaNow(obj); return this.sendQ; }

  async sendBulk(streamKey, seq, offset, data) {
    const st = this.streams.get(streamKey);
    if (!st || this.dead || this.dc.readyState !== 'open') throw new Error('link closed');
    const ct = await st.cipher.encrypt(st.baseIv, seq, offset, data);
    const frame = new Uint8Array(ct.length + 9);
    frame[0] = 0x02;
    frame[1] = (streamKey >>> 24) & 255; frame[2] = (streamKey >>> 16) & 255;
    frame[3] = (streamKey >>> 8) & 255; frame[4] = streamKey & 255;
    frame[5] = (seq >>> 24) & 255; frame[6] = (seq >>> 16) & 255;
    frame[7] = (seq >>> 8) & 255; frame[8] = seq & 255;
    frame.set(ct, 9);
    this._sendFrame(frame);
    await this._drain();
  }

  _sendFrame(frame) {
    try { this.dc.send(frame); } catch { this.close('send-failed'); }
  }
  _drain() {
    const dc = this.dc;
    if (dc.bufferedAmount <= dc.bufferedAmountLowThreshold) return Promise.resolve();
    return new Promise(res => {
      const done = () => { dc.removeEventListener('bufferedamountlow', done); clearTimeout(t); res(); };
      const t = setTimeout(done, 8000);
      dc.addEventListener('bufferedamountlow', done);
    });
  }

  close(reason = 'closed') {
    if (this.dead) return;
    this.dead = true;
    if (this._hb) clearInterval(this._hb);
    if (this._rf) clearInterval(this._rf);
    try { this.dc.onmessage = null; this.dc.onclose = null; this.dc.close(); } catch {}
    try { this.pc.onconnectionstatechange = null; this.pc.close(); } catch {}
    this.onclose(reason);
  }
}

/* ===================================================================== */
/* Host side: one hub, many guests, one fresh invite per guest.          */
export class Hub {
  constructor(opts = {}) {
    this.chunk = opts.chunk || 131072;
    this.stun = opts.stun;
    this.links = new Map();          // peerId -> Link
    this.pending = null;             // {pc, dc, key, payload, code}
    this.onlink = () => {}; this.onleft = () => {};
    this.onmeta = () => {}; this.onbulk = () => {};
    this.onstate = () => {};
    this.closed = false;
  }

  get count() { return this.links.size; }

  /* create a fresh invite for the next guest */
  async newInvite(meta = {}) {
    this._dropPending();
    const pc = new RTCPeerConnection(pcConfig(this.stun));
    const dc = pc.createDataChannel('ewi', { ordered: true });
    const key = crypto.getRandomValues(new Uint8Array(32));
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    await waitGathering(pc, GATHER_MS);
    const sdp = pc.localDescription.sdp;
    const code = meta.code;
    const payload = await pack({ v: PROTOCOL, r: 'invite', sdp, k: b64(key), code, name: meta.name || '' });
    this.pending = { pc, dc, key, payload, code };
    return { code, payload };
  }

  /* host accepts a guest's reply code -> returns the live link */
  async acceptReply(payload) {
    const p = this.pending;
    if (!p) throw new Error('No invite — create one first');
    const obj = await unpack(payload);
    if (obj.v !== PROTOCOL || obj.r !== 'reply' || typeof obj.sdp !== 'string') throw new Error('Invalid reply code');
    await p.pc.setRemoteDescription({ type: 'answer', sdp: obj.sdp });
    this.pending = null;
    const link = new Link('host', p.pc, p.dc, p.key, { chunk: this.chunk });
    return this._adopt(link);
  }

  _adopt(link) {
    this.links.set(link.peerId, link);
    link.onmeta = obj => this.onmeta(link, obj);
    link.onbulk = (k, s, o, d) => this.onbulk(link, k, s, o, d);
    link.onstate = s => this.onstate(link, s);
    link.onclose = reason => {
      if (this.links.get(link.peerId) === link) this.links.delete(link.peerId);
      this.onleft(link, reason);
    };
    link.onopen = () => {
      link.sendMetaNow({ t: 'hello', v: PROTOCOL, name: this._name || '' });
      this.onlink(link);
    };
    return link;
  }

  set helloName(n) { this._name = String(n || '').slice(0, LIMITS.name); }
  get helloName() { return this._name || ''; }

  broadcast(obj, except) {
    for (const l of this.links.values()) if (l !== except) l.sendMetaNow(obj);
  }

  _dropPending() {
    if (!this.pending) return;
    try { this.pending.dc.close(); } catch {}
    try { this.pending.pc.close(); } catch {}
    this.pending = null;
  }

  closeAll(reason = 'stopped') {
    this.closed = true;
    this._dropPending();
    for (const l of this.links.values()) {
      l.closing = true;
      l.sendMetaNow({ t: 'bye', reason });
      setTimeout(() => l.close('stopped'), 120);
    }
    this.links.clear();
  }
}

/* ===================================================================== */
/* Guest side: join from an invite, produce a reply, keep the link.      */
/* Returns the reply immediately (the host needs it to open the channel);
   `linkPromise` resolves once the data channel is live.                  */
export async function guestJoin(payload, opts = {}) {
  const obj = await unpack(payload);
  if (obj.v !== PROTOCOL || obj.r !== 'invite' || typeof obj.sdp !== 'string' || typeof obj.k !== 'string') {
    throw new Error('Invalid invite code');
  }
  const key = unb64(obj.k);
  if (key.length !== 32) throw new Error('Invalid invite key');
  const pc = new RTCPeerConnection(pcConfig(opts.stun));
  await pc.setRemoteDescription({ type: 'offer', sdp: obj.sdp });
  const answer = await pc.createAnswer();
  await pc.setLocalDescription(answer);
  await waitGathering(pc, GATHER_MS);
  const reply = await pack({ v: PROTOCOL, r: 'reply', sdp: pc.localDescription.sdp });
  const linkPromise = new Promise((res, rej) => {
    const t = setTimeout(() => { try { pc.close(); } catch {} rej(new Error('Host did not confirm the connection')); }, 45000);
    pc.ondatachannel = ev => {
      clearTimeout(t);
      const link = new Link('guest', pc, ev.channel, key, { chunk: opts.chunk || 131072 });
      link.onopen = () => link.sendMetaNow({ t: 'hello', v: PROTOCOL, name: opts.name || '' });
      res(link);
    };
    pc.onconnectionstatechange = () => {
      if (pc.connectionState === 'failed') { clearTimeout(t); rej(new Error('Connection failed')); }
    };
  });
  linkPromise.catch(() => {});           // never leave an unhandled rejection
  return { reply, code: obj.code || '', linkPromise };
}
