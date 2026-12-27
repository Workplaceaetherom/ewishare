#!/usr/bin/env node
/* Ewishare test suite — spawns a real server on a random port with a
   throwaway data folder and hammers the API.
   Run: node test/run.mjs */

import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import net from "node:net";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const DATA = mkdtempSync(join(tmpdir(), "ewishare-test-"));

let pass = 0, fail = 0;
const failures = [];
function ok(name, cond, info) {
  if (cond) { pass++; console.log("  ok  " + name); }
  else { fail++; failures.push(name + (info ? " — " + info : "")); console.log("  FAIL " + name + (info ? " — " + info : "")); }
}
function sec(ms) { return new Promise(r => setTimeout(r, ms)); }
function parseCookie(sc) {
  const m = /ewishare_token=([a-f0-9]+)/.exec(sc || "");
  return m ? "ewishare_token=" + m[1] : "";
}
class Client {
  constructor(base) { this.cookie = ""; this.base = base || BASE; }
  async req(path, opts = {}) {
    const headers = { ...(opts.headers || {}) };
    if (this.cookie) headers.Cookie = this.cookie;
    let body = opts.body;
    if (body && typeof body === "object" && !Buffer.isBuffer(body) && !(body instanceof Uint8Array)) {
      body = JSON.stringify(body);
      headers["Content-Type"] = "application/json";
    }
    const url = this.base + (path.startsWith("/") ? path : "/" + path);
    const res = await fetch(url, { method: opts.method || "GET", headers, body, signal: opts.signal });
    const sc = res.headers.get("set-cookie");
    if (sc) this.cookie = parseCookie(sc);
    return res;
  }
  async json(path, opts) {
    const res = await this.req(path, opts);
    let body = null;
    try { body = await res.json(); } catch (e) { /* not json */ }
    return { status: res.status, body, res };
  }
}

let BASE, server;
const all = [];

async function t(name, fn) {
  console.log("\n# " + name);
  try { await fn(); }
  catch (e) { fail++; failures.push(name + " — threw: " + e.message); console.log("  FAIL " + name + " — threw: " + e.message); }
}

/* raw-socket upload that dies mid-body — the server must discard it */
function rawAbortUpload(roomId, cookie) {
  return new Promise((resolve) => {
    const s = net.connect(PORT, "127.0.0.1");
    let done = false;
    const finish = () => { if (!done) { done = true; try { s.destroy(); } catch (e) {} resolve(); } };
    s.on("connect", () => {
      const head =
        `POST /api/rooms/${roomId}/files?name=abort.bin&kind=file HTTP/1.1\r\n` +
        `Host: localhost\r\nCookie: ${cookie}\r\nContent-Type: application/octet-stream\r\n` +
        `Content-Length: 1000000\r\n\r\n`;
      s.write(head);
      s.write(Buffer.alloc(400000));
      setTimeout(finish, 120);
    });
    s.on("error", finish);
    setTimeout(finish, 1500);
  });
}

let PORT;

/* ---------------- crypto round-trip (same code path as app.js) ---------------- */
async function cryptoTests() {
  const subtle = globalThis.crypto.subtle;
  const te = new TextEncoder();
  const base = await subtle.importKey("raw", te.encode("correct horse battery staple"), "PBKDF2", false, ["deriveKey"]);
  const key = await subtle.deriveKey(
    { name: "PBKDF2", salt: te.encode("ewishare:v1:TESTCODE"), iterations: 420000, hash: "SHA-256" },
    base, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const plaintext = Buffer.from("attack at dawn");
  const ct = new Uint8Array(await subtle.encrypt({ name: "AES-GCM", iv }, key, plaintext));
  const blob = new Uint8Array(12 + ct.length);
  blob.set(iv, 0); blob.set(ct, 12);
  ok("crypto: PBKDF2+AES-GCM encrypt produces ciphertext", blob.length === 12 + plaintext.length + 16);
  const pt = new Uint8Array(await subtle.decrypt({ name: "AES-GCM", iv: blob.subarray(0, 12) }, key, blob.subarray(12)));
  ok("crypto: round-trip decrypts to original", Buffer.compare(Buffer.from(pt), plaintext) === 0);
  const tampered = new Uint8Array(blob);
  tampered[tampered.length - 1] ^= 1;
  let threw = false;
  try {
    await subtle.decrypt({ name: "AES-GCM", iv: tampered.subarray(0, 12) }, key, tampered.subarray(12));
  } catch (e) { threw = true; }
  ok("crypto: tampered ciphertext is rejected", threw);
  const base2 = await subtle.importKey("raw", te.encode("wrong passphrase"), "PBKDF2", false, ["deriveKey"]);
  const key2 = await subtle.deriveKey(
    { name: "PBKDF2", salt: te.encode("ewishare:v1:TESTCODE"), iterations: 420000, hash: "SHA-256" },
    base2, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
  threw = false;
  try { await subtle.decrypt({ name: "AES-GCM", iv }, key2, ct); } catch (e) { threw = true; }
  ok("crypto: wrong passphrase cannot decrypt", threw);
}

(async () => {
  server = spawn(process.execPath, [join(ROOT, "server.js")], {
    env: { ...process.env, PORT: "0", EWISHARE_DATA: DATA },
    stdio: ["ignore", "pipe", "inherit"]
  });
  const portLine = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("server did not start")), 5000);
    server.stdout.on("data", (d) => {
      const m = /http:\/\/localhost:(\d+)/.exec(String(d));
      if (m) { clearTimeout(timer); resolve(m[1]); }
    });
    server.on("exit", (c) => reject(new Error("server exited early: " + c)));
  });
  PORT = portLine;
  BASE = "http://localhost:" + PORT;
  console.log("server on port " + PORT + ", data in " + DATA);

  const ada = new Client(), bob = new Client(), mallory = new Client();

  await t("health + headers", async () => {
    const r = await fetch(BASE + "/api/health");
    const b = await r.json();
    ok("health returns ok", r.status === 200 && b.ok === true);
    ok("nosniff header present", r.headers.get("x-content-type-options") === "nosniff");
    ok("CSP header present", (r.headers.get("content-security-policy") || "").includes("default-src 'self'"));
    ok("frame-deny header present", r.headers.get("x-frame-options") === "DENY");
  });

  await t("auth", async () => {
    let r = await ada.json("api/rooms");
    ok("unauthenticated rooms -> 401", r.status === 401);
    r = await ada.json("api/session", { method: "POST", body: { name: "Ada" } });
    ok("session created", r.status === 200 && r.body.name === "Ada");
    ok("session cookie set", !!ada.cookie);
    r = await ada.json("api/me");
    ok("me returns name", r.status === 200 && r.body.name === "Ada");
    r = await bob.json("api/session", { method: "POST", body: { name: "Bob" } });
    ok("second session created", r.status === 200);
    r = await mallory.json("api/session", { method: "POST", body: { name: "" } });
    ok("empty name rejected", r.status === 400);
    r = await mallory.json("api/session", { method: "POST", body: { name: "Mallory" } });
    ok("third session created", r.status === 200 && !!mallory.cookie);
    r = await ada.json("api/session", { method: "POST", body: Buffer.from("{not json") , headers: { "Content-Type": "application/json" } });
    ok("invalid JSON rejected", r.status === 400);
  });

  let room, roomId, filmRoom, filmId;

  await t("room creation", async () => {
    let r = await ada.json("api/rooms", { method: "POST", body: { name: "", kind: "files" } });
    ok("empty room name rejected", r.status === 400);
    r = await ada.json("api/rooms", { method: "POST", body: { name: "Vault", kind: "files", password: "pw123", e2ee: true } });
    room = r.body; roomId = room.id;
    ok("room created", r.status === 201 && !!room.id);
    ok("room code is 6 unambiguous chars", /^[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{6}$/.test(room.code));
    ok("room reports password + e2ee flags", room.hasPassword === true && room.e2ee === true);
    ok("downloads off by default", room.downloadsEnabled === false);
    r = await ada.json("api/rooms");
    ok("room appears in host list", Array.isArray(r.body) && r.body.some(x => x.id === roomId));
    r = await bob.json("api/rooms");
    ok("room hidden from non-members", Array.isArray(r.body) && !r.body.some(x => x.id === roomId));
  });

  await t("join + password", async () => {
    let r = await bob.json("api/rooms/join", { method: "POST", body: { code: "ZZZZZZ", password: "" } });
    ok("unknown code -> 404", r.status === 404);
    r = await bob.json("api/rooms/join", { method: "POST", body: { code: room.code, password: "wrong" } });
    ok("wrong password -> 403", r.status === 403);
    r = await bob.json("api/rooms/join", { method: "POST", body: { code: room.code, password: "pw123" } });
    ok("correct password joins", r.status === 200);
    r = await bob.json("api/rooms");
    ok("joined room appears for Bob", r.body.some(x => x.id === roomId));
  });

  let fileId;
  await t("uploads + listing", async () => {
    const empty = Buffer.alloc(0);
    let res = await bob.req(`api/rooms/${roomId}/files?name=empty.bin&kind=file`, { method: "POST", body: empty, headers: { "Content-Type": "application/octet-stream" } });
    ok("empty upload rejected", res.status === 400);
    res = await bob.req(`api/rooms/${roomId}/files?name=hello.txt&kind=file`, { method: "POST", body: Buffer.from("hello world"), headers: { "Content-Type": "text/plain" } });
    let body = {};
    try { body = await res.json(); } catch (e) {}
    fileId = body.id;
    ok("upload accepted", res.status === 201 && !!fileId);
    ok("upload records size", body.size === 11);
    let r = await ada.json("api/rooms/" + roomId);
    ok("file visible to host", Array.isArray(r.body.files) && r.body.files.length === 1 && r.body.files[0].name === "hello.txt");
    r = await mallory.json("api/rooms/" + roomId);
    ok("room detail denied for outsider", r.status === 403);
    res = await mallory.req(`api/rooms/${roomId}/files?name=x.bin&kind=file`, { method: "POST", body: Buffer.from("xx"), headers: { "Content-Type": "application/octet-stream" } });
    ok("upload denied for outsider", res.status === 403);
  });

  await t("range requests", async () => {
    const h = { Cookie: ada.cookie };
    let r = await fetch(`${BASE}/api/files/${fileId}`, { headers: { ...h, Range: "bytes=0-4" } });
    let txt = await r.text();
    ok("range 0-4 -> 206 + correct bytes", r.status === 206 && txt === "hello");
    ok("content-range header correct", r.headers.get("content-range") === "bytes 0-4/11");
    r = await fetch(`${BASE}/api/files/${fileId}`, { headers: { ...h, Range: "bytes=-5" } });
    txt = await r.text();
    ok("suffix range -5 -> last 5 bytes", r.status === 206 && txt === "world");
    r = await fetch(`${BASE}/api/files/${fileId}`, { headers: { ...h, Range: "bytes=6-" } });
    txt = await r.text();
    ok("open-ended range 6- works", r.status === 206 && txt === "world");
    r = await fetch(`${BASE}/api/files/${fileId}`, { headers: { ...h, Range: "bytes=9-3" } });
    ok("invalid range 9-3 -> 416", r.status === 416);
    r = await fetch(`${BASE}/api/files/${fileId}`, { headers: { ...h, Range: "bytes=999-" } });
    ok("range beyond size -> 416", r.status === 416);
    r = await fetch(`${BASE}/api/files/${fileId}`, { headers: { ...h, Range: "bytes=0-4,9-10" } });
    ok("multi-range falls back to full 200", r.status === 200 && (await r.text()) === "hello world");
    r = await fetch(`${BASE}/api/files/${fileId}`, { method: "HEAD", headers: h });
    ok("HEAD file -> 200, no body", r.status === 200 && (await r.arrayBuffer()).byteLength === 0);
  });

  await t("download toggle is server-enforced", async () => {
    let r = await bob.json(`api/files/${fileId}?download=1`);
    ok("download refused while OFF (member)", r.status === 403);
    r = await ada.json(`api/files/${fileId}?download=1`);
    ok("download refused while OFF (even host)", r.status === 403);
    r = await bob.json(`api/rooms/${roomId}/downloads`, { method: "POST", body: { enabled: true } });
    ok("non-host cannot toggle", r.status === 403);
    r = await ada.json(`api/rooms/${roomId}/downloads`, { method: "POST", body: { enabled: true } });
    ok("host toggles ON", r.status === 200 && r.body.downloadsEnabled === true);
    const res = await fetch(`${BASE}/api/files/${fileId}?download=1`, { headers: { Cookie: bob.cookie } });
    const txt = await res.text();
    ok("download allowed after ON, exact bytes", res.status === 200 && txt === "hello world");
    const d = res.headers.get("content-disposition") || "";
    ok("attachment disposition + encoded filename", d.includes("attachment") && d.includes("hello.txt"));
    await ada.json(`api/rooms/${roomId}/downloads`, { method: "POST", body: { enabled: false } });
  });

  await t("film room + streaming", async () => {
    let r = await ada.json("api/rooms", { method: "POST", body: { name: "Cinema", kind: "film", e2ee: true } });
    filmRoom = r.body; filmId = null;
    ok("film room created; e2ee forced off for films", r.body.kind === "film" && r.body.e2ee === false);
    await bob.json("api/rooms/join", { method: "POST", body: { code: filmRoom.code, password: "" } });
    const res = await bob.req(`api/rooms/${filmRoom.id}/files?name=clip.mp4&kind=film`, { method: "POST", body: Buffer.from(Buffer.alloc(100, 7)), headers: { "Content-Type": "video/mp4" } });
    const fb = await res.json();
    filmId = fb.id;
    ok("film uploaded", res.status === 201);
    const rr = await fetch(`${BASE}/api/files/${filmId}`, { headers: { Cookie: bob.cookie, Range: "bytes=0-9" } });
    ok("film streams with ranges while downloads OFF", rr.status === 206 && (await rr.arrayBuffer()).byteLength === 10);
    const d = await fetch(`${BASE}/api/files/${filmId}?download=1`, { headers: { Cookie: bob.cookie } });
    ok("film download still refused while OFF", d.status === 403);
  });

  await t("members: remove / block / unblock", async () => {
    let d = await ada.json("api/rooms/" + roomId);
    const members = d.body.members;
    ok("host sees member list with Bob", Array.isArray(members) && members.some(m => m.displayName === "Bob"));
    const bobMember = members.find(m => m.displayName === "Bob");
    const dbob = await bob.json("api/rooms/" + roomId);
    ok("member does NOT see member list", Array.isArray(dbob.body.members) && dbob.body.members.length === 0);
    let r = await bob.json(`api/rooms/${roomId}/members/${bobMember.id}`, { method: "POST", body: { status: "blocked" } });
    ok("non-host cannot manage members", r.status === 403);
    r = await ada.json(`api/rooms/${roomId}/members/${bobMember.id}`, { method: "POST", body: { status: "removed" } });
    ok("host removes Bob", r.status === 200 && r.body.status === "removed");
    r = await bob.json("api/rooms/" + roomId);
    ok("removed member loses room detail", r.status === 403);
    r = await bob.json("api/rooms/join", { method: "POST", body: { code: room.code, password: "pw123" } });
    ok("removed member can rejoin with code", r.status === 200);
    r = await ada.json(`api/rooms/${roomId}/members/${bobMember.id}`, { method: "POST", body: { status: "blocked" } });
    ok("host blocks Bob", r.status === 200 && r.body.status === "blocked");
    r = await bob.json("api/rooms/join", { method: "POST", body: { code: room.code, password: "pw123" } });
    ok("blocked member cannot rejoin", r.status === 403);
    r = await ada.json(`api/rooms/${roomId}/members/${bobMember.id}`, { method: "POST", body: { status: "unblocked" } });
    ok("host unblocks Bob", r.status === 200 && r.body.status === "removed");
    r = await bob.json("api/rooms/join", { method: "POST", body: { code: room.code, password: "pw123" } });
    ok("unblocked member can rejoin", r.status === 200);
  });

  await t("chat messaging", async () => {
    let r = await mallory.json(`api/rooms/${roomId}/messages`, { method: "POST", body: { text: "hi" } });
    ok("chat: outsider cannot send", r.status === 403);
    r = await mallory.json(`api/rooms/${roomId}/messages`);
    ok("chat: outsider cannot read", r.status === 403);
    r = await bob.json(`api/rooms/${roomId}/messages`, { method: "POST", body: { text: "   " } });
    ok("chat: empty message rejected", r.status === 400);
    r = await bob.json(`api/rooms/${roomId}/messages`, { method: "POST", body: { text: "x".repeat(501) } });
    ok("chat: over-500-char message rejected", r.status === 400);
    r = await bob.json(`api/rooms/${roomId}/messages`, { method: "POST", body: { text: "hello from bob" } });
    ok("chat: member sends message", r.status === 201 && r.body.mine === true && r.body.author === "Bob");
    const seq1 = r.body.seq;
    ok("chat: message gets a seq number", typeof seq1 === "number" && seq1 >= 1);
    r = await ada.json(`api/rooms/${roomId}/messages`);
    ok("chat: host reads list; author set, not mine, no host flag",
      r.status === 200 && r.body.messages.length === 1 &&
      r.body.messages[0].author === "Bob" && r.body.messages[0].mine === false &&
      r.body.messages[0].host === false && r.body.messages[0].text === "hello from bob");
    r = await ada.json(`api/rooms/${roomId}/messages`, { method: "POST", body: { text: "hi bob — ada" } });
    ok("chat: host sends message; mine + host flags",
      r.status === 201 && r.body.mine === true && r.body.host === true);
    r = await ada.json(`api/rooms/${roomId}/messages?after=${seq1}`);
    ok("chat: after=seq returns only newer messages",
      r.status === 200 && r.body.messages.length === 1 && r.body.messages[0].text === "hi bob — ada");
    r = await ada.json("api/rooms/" + roomId);
    ok("chat: room detail reports message count", r.body.messageCount === 2);
    r = await bob.json(`api/rooms/${roomId}/messages/clear`, { method: "POST", body: {} });
    ok("chat: non-host cannot clear", r.status === 403);
    r = await ada.json(`api/rooms/${roomId}/messages/clear`, { method: "POST", body: {} });
    ok("chat: host clears chat", r.status === 200);
    r = await ada.json(`api/rooms/${roomId}/messages`);
    ok("chat: list empty after clear", r.status === 200 && r.body.messages.length === 0);
    r = await bob.json(`api/rooms/${roomId}/messages`, { method: "POST", body: { text: "after clear" } });
    ok("chat: messages work after clear; seq keeps climbing",
      r.status === 201 && r.body.seq > seq1 + 1);
    const dbNow = JSON.parse(readFileSync(join(DATA, "db.json"), "utf8"));
    ok("chat: messages persisted in db.json",
      Array.isArray(dbNow.messages) && dbNow.messages.length === 1 &&
      typeof dbNow.msgSeq === "number" && dbNow.msgSeq >= seq1 + 1);
  });

  await t("deletes + permissions", async () => {
    let r = await mallory.json("api/session", { method: "POST", body: { name: "Mallory" } });
    r = await mallory.json(`api/files/${fileId}`, { method: "DELETE" });
    ok("outsider cannot delete file", r.status === 403);
    r = await bob.json(`api/files/${fileId}`, { method: "DELETE" });
    ok("uploader deletes own file", r.status === 200);
    r = await ada.json(`api/files/${fileId}`);
    ok("deleted file is gone", r.status === 404);
    r = await bob.json(`api/rooms/${roomId}`, { method: "DELETE" });
    ok("non-host cannot delete room", r.status === 403);
    r = await bob.json(`api/rooms/${roomId}/leave`, { method: "POST", body: {} });
    ok("member leaves", r.status === 200);
    r = await bob.json("api/rooms");
    ok("room left Bob's list after leave", !r.body.some(x => x.id === roomId));
    r = await ada.json(`api/rooms/${roomId}`, { method: "DELETE" });
    ok("host deletes room", r.status === 200);
    r = await ada.json("api/rooms/" + roomId);
    ok("deleted room is gone", r.status === 404);
    const binCount = readdirSync(join(DATA, "uploads")).filter(f => f.endsWith(".bin")).length;
    const dbAfter = JSON.parse(readFileSync(join(DATA, "db.json"), "utf8"));
    ok("no orphaned files on disk after deletes", binCount === dbAfter.files.length);
    ok("room delete removes its chat messages",
      !dbAfter.messages.some(m => m.roomId === roomId) && dbAfter.messages.length === 0);
  });

  await t("aborted upload is discarded (no corruption)", async () => {
    let r = await ada.json("api/rooms", { method: "POST", body: { name: "AbortTest", kind: "files" } });
    const abRoom = r.body;
    const before = readdirSync(join(DATA, "uploads")).filter(f => f.endsWith(".bin")).length;
    await rawAbortUpload(abRoom.id, ada.cookie);
    await sec(400);
    const d = await ada.json("api/rooms/" + abRoom.id);
    ok("aborted upload not registered", d.body.files.length === 0);
    const after = readdirSync(join(DATA, "uploads")).filter(f => f.endsWith(".bin")).length;
    ok("aborted upload left no partial file on disk", after === before);
    await ada.json(`api/rooms/${abRoom.id}`, { method: "DELETE" });
  });

  await t("room cap", async () => {
    const capData = mkdtempSync(join(tmpdir(), "ewishare-cap-"));
    const capSrv = spawn(process.execPath, [join(ROOT, "server.js")], {
      env: { ...process.env, PORT: "0", EWISHARE_DATA: capData, EWISHARE_MAX_ROOMS: "2" },
      stdio: ["ignore", "pipe", "inherit"]
    });
    const capPort = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("cap server did not start")), 5000);
      capSrv.stdout.on("data", (d) => {
        const m = /http:\/\/localhost:(\d+)/.exec(String(d));
        if (m) { clearTimeout(timer); resolve(m[1]); }
      });
      capSrv.on("exit", () => reject(new Error("cap server exited")));
    });
    const BASE2 = "http://localhost:" + capPort;
    const c = new Client(BASE2);
    await c.json("api/session", { method: "POST", body: { name: "Capper" } });
    let r = await c.json("api/rooms", { method: "POST", body: { name: "Room one", kind: "files" } });
    ok("cap: room 1 created", r.status === 201);
    r = await c.json("api/rooms", { method: "POST", body: { name: "Room two", kind: "files" } });
    ok("cap: room 2 created", r.status === 201);
    r = await c.json("api/rooms", { method: "POST", body: { name: "Room three", kind: "files" } });
    ok("cap: room 3 refused (limit 2)", r.status === 429);
    capSrv.kill("SIGTERM");
    await sec(200);
    rmSync(capData, { recursive: true, force: true });
  });

  await t("static site + PWA assets", async () => {
    let r = await fetch(BASE + "/");
    const html = await r.text();
    ok("index served with utf-8 html", r.status === 200 && r.headers.get("content-type").includes("text/html"));
    ok("index references manifest + app.js + icons", html.includes("manifest.webmanifest") && html.includes("app.js") && html.includes("icons/"));
    r = await fetch(BASE + "/styles.css");
    ok("styles served", r.status === 200 && (r.headers.get("content-type") || "").includes("text/css"));
    r = await fetch(BASE + "/app.js");
    ok("app.js served as js", r.status === 200 && (r.headers.get("content-type") || "").includes("javascript"));
    r = await fetch(BASE + "/manifest.webmanifest");
    ok("manifest served with correct mime", r.status === 200 && r.headers.get("content-type") === "application/manifest+json");
    const man = await r.json();
    ok("manifest has icons + start_url", Array.isArray(man.icons) && man.icons.length >= 3 && man.start_url.includes("#rooms"));
    r = await fetch(BASE + "/sw.js");
    ok("sw.js served no-cache", r.status === 200 && (r.headers.get("cache-control") || "").includes("no-cache"));
    for (const icon of ["icons/icon-192.png", "icons/icon-512.png", "icons/maskable-512.png", "icons/apple-touch-icon.png", "icons/favicon.ico", "icons/favicon.svg"]) {
      const res = await fetch(BASE + "/" + icon);
      ok("asset " + icon, res.status === 200);
    }
    const png = await fetch(BASE + "/icons/icon-192.png");
    ok("png mime + bytes", (png.headers.get("content-type") || "") === "image/png" && (await png.arrayBuffer()).byteLength > 400);
    r = await fetch(BASE + "/", { method: "HEAD" });
    ok("HEAD / works", r.status === 200 && (await r.arrayBuffer()).byteLength === 0);
    r = await fetch(BASE + "/", { method: "POST" });
    ok("POST to static -> 405", r.status === 405);
    r = await fetch(BASE + "/icons/../server.js");
    ok("icon path traversal blocked", r.status === 404);
    r = await fetch(BASE + "/definitely-not-a-page");
    ok("unknown page -> 404", r.status === 404);
    r = await ada.req("/api/definitely-not");
    ok("unknown api (authenticated) -> 404 json", r.status === 404);
    r = await fetch(BASE + "/api/definitely-not");
    ok("unknown api (anonymous) -> 401", r.status === 401);
  });

  await t("oversized JSON body", async () => {
    const big = Buffer.alloc(1100 * 1024);
    let status = 0, netCut = false;
    try {
      const res = await ada.req("api/session", { method: "POST", body: big, headers: { "Content-Type": "application/json" } });
      status = res.status;
    } catch (e) { netCut = true; }
    ok("1MB+ JSON body rejected (error or connection cut)", netCut || status === 400 || status === 429 || status === 413);
  });

  await t("rate limiting (join failures)", async () => {
    const spam = new Client();
    await spam.json("api/session", { method: "POST", body: { name: "Spammy" } });
    let got429 = false, lastStatus = 0;
    for (let i = 0; i < 13; i++) {
      const r = await spam.json("api/rooms/join", { method: "POST", body: { code: "AAAAAA", password: "" } });
      lastStatus = r.status;
      if (r.status === 429) { got429 = true; break; }
    }
    ok("repeated failed joins trigger 429", got429, "last status was " + lastStatus);
  });

  await t("crypto (WebCrypto E2EE round-trip)", cryptoTests);

  console.log("\n==============================");
  console.log("passed: " + pass + "   failed: " + fail);
  if (failures.length) failures.forEach(f => console.log("  ✗ " + f));
  console.log("==============================");

  server.kill("SIGTERM");
  await sec(200);
  try { rmSync(DATA, { recursive: true, force: true }); } catch (e) {}
  process.exit(fail ? 1 : 0);
})().catch(async (e) => {
  console.error("test runner crashed:", e);
  if (server) server.kill("SIGTERM");
  try { rmSync(DATA, { recursive: true, force: true }); } catch (err) {}
  process.exit(1);
});
