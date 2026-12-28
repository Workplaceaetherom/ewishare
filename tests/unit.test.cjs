"use strict";
/* eWiShare aggressive unit/integration tests.
   Spins the REAL server (server.js) on a free port and drives the
   full API with real HTTP: sessions, rooms, join codes, passwords,
   chat, uploads, Range streaming, download enforcement, blocking,
   static serving and traversal guards. Run: node --test tests/unit.test.mjs */

const test = require("node:test");
const assert = require("node:assert");
const { spawn } = require("node:child_process");
const net = require("node:net");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");

const ROOT = path.resolve(__dirname, "..");

/* ---- helpers ---- */
function freePort() {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => { const p = srv.address().port; srv.close(() => resolve(p)); });
  });
}
function wait(ms) { return new Promise((r) => setTimeout(r, ms)); }

let BASE = "", child = null;

async function j(pathname, opts = {}) {
  const res = await fetch(BASE + "/" + pathname.replace(/^\/+/, ""), opts);
  const body = await res.json().catch(() => ({}));
  return { status: res.status, body, headers: res.headers };
}
function cookieOf(headers) {
  const sc = headers.get("set-cookie") || "";
  return sc.split(";")[0];
}
async function newUser(name) {
  const { headers } = await j("api/session", { method: "POST", body: JSON.stringify({ name }) });
  const cookie = cookieOf(headers);
  return { cookie, jar: { cookie } };
}

/* ---- boot the real server once ---- */
test.before(async () => {
  const port = await freePort();
  child = spawn(process.execPath, [path.join(ROOT, "server.js"), "--port", String(port)], {
    cwd: ROOT, stdio: ["ignore", "pipe", "pipe"]
  });
  BASE = "http://127.0.0.1:" + port;
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(BASE + "/api/health");
      if (r.ok) break;
    } catch (e) { /* not up yet */ }
    await wait(150);
  }
});
test.after(async () => { if (child) child.kill("SIGINT"); });

/* ================= util module ================= */
test("util: esc escapes HTML", () => {
  const u = require(path.join(ROOT, "util.js"));
  assert.strictEqual(u.esc('<img src=x onerror="a">&\''), "&lt;img src=x onerror=&quot;a&quot;&gt;&amp;&#39;");
});
test("util: normalizeCode strips dashes/spaces and uppercases", () => {
  const u = require(path.join(ROOT, "util.js"));
  assert.strictEqual(u.normalizeCode(" k7-9m x "), "K79MX");
});
test("util: fmtBytes formats", () => {
  const u = require(path.join(ROOT, "util.js"));
  assert.strictEqual(u.fmtBytes(1536), "1.5 KB");
  assert.strictEqual(u.fmtBytes(0), "0 B");
});
test("util: makeCode returns 6 unambiguous chars", () => {
  const u = require(path.join(ROOT, "util.js"));
  for (let i = 0; i < 50; i++) {
    assert.match(u.makeCode(), /^[A-Z2-9]{6}$/);
  }
});

/* ================= static & security ================= */
test("health answers ok", async () => {
  const { status, body } = await j("api/health");
  assert.strictEqual(status, 200);
  assert.strictEqual(body.ok, true);
  assert.strictEqual(body.app, "ewishare");
});

test("static pages serve with correct type", async () => {
  for (const [p, type] of [
    ["/", "text/html"],
    ["/styles.css", "text/css"],
    ["/app.js", "text/javascript"],
    ["/util.js", "text/javascript"],
    ["/ui.js", "text/javascript"],
    ["/manifest.webmanifest", "application/manifest+json"],
    ["/terms.html", "text/html"],
    ["/privacy.html", "text/html"],
    ["/icons/icon-192.png", "image/png"],
    ["/sw.js", "text/javascript"]
  ]) {
    const res = await fetch(BASE + p);
    assert.strictEqual(res.status, 200, p);
    assert.ok(res.headers.get("content-type").indexOf(type) > -1, p + " type");
    assert.strictEqual(res.headers.get("x-content-type-options"), "nosniff");
  }
});

test("index.html references no external resource (zero third-party)", async () => {
  const html = await (await fetch(BASE + "/")).text();
  /* no src/href attribute may point to an external origin */
  assert.ok(!/(?:src|href)=["']https?:\/\//.test(html), "no external src/href");
  assert.ok(!/(?:src|href)=["']\/\//.test(html), "no protocol-relative src/href");
  assert.ok(!/(?:src|href)=["'][^#"'/][^"']*\.(?:net|com|io|org|dev)\//.test(html), "no CDN domains");
});

test("path traversal is blocked", async () => {
  const tries = [
    "/../etc/passwd", "/%2e%2e/%2e%2e/etc/passwd", "/data/db.json",
    "/data/uploads/x.bin", "/.gitignore", "/server.js.bak"
  ];
  for (const t of tries) {
    const res = await fetch(BASE + t);
    assert.ok(res.status === 403 || res.status === 404, t + " => " + res.status);
  }
});

/* ================= sessions & rooms ================= */
let host, guest, third;

test("session requires a name", async () => {
  const { status } = await j("api/session", { method: "POST", body: JSON.stringify({ name: "" }) });
  assert.strictEqual(status, 400);
});

test("session returns id and HttpOnly cookie", async () => {
  const res = await fetch(BASE + "/api/session", { method: "POST", body: JSON.stringify({ name: "Host Ada" }) });
  assert.strictEqual(res.status, 200);
  const sc = res.headers.get("set-cookie") || "";
  assert.ok(sc.startsWith("ewishare_token="), "cookie set");
  assert.ok(/HttpOnly/i.test(sc), "HttpOnly");
  assert.ok(/SameSite=Lax/i.test(sc), "SameSite");
  host = { cookie: cookieOf(res.headers) };
  const me = await (await fetch(BASE + "/api/me", { headers: host })).json();
  assert.strictEqual(me.name, "Host Ada");
  assert.ok(me.id);
  host.id = me.id;
});

test("api rejects unsigned callers", async () => {
  const { status } = await j("api/rooms");
  assert.strictEqual(status, 401);
});

test("host creates a room with password", async () => {
  const { status, body } = await j("api/rooms", {
    method: "POST", headers: host, body: JSON.stringify({ name: "Movie Night", kind: "film", password: "secretpw" })
  });
  assert.strictEqual(status, 201);
  assert.match(body.code, /^[A-Z2-9]{6}$/);
  assert.strictEqual(body.isHost, true);
  assert.strictEqual(body.downloadsEnabled, false);
  host.roomCode = body.code;
  host.roomId = body.id;
});

test("join with wrong password fails; right one joins", async () => {
  guest = await newUser("Guest Ben");
  const bad = await j("api/rooms/join", {
    method: "POST", headers: guest, body: JSON.stringify({ code: host.roomCode, password: "nope" })
  });
  assert.strictEqual(bad.status, 403);
  const ok = await j("api/rooms/join", {
    method: "POST", headers: guest, body: JSON.stringify({ code: host.roomCode, password: "secretpw" })
  });
  assert.strictEqual(ok.status, 200);
  assert.strictEqual(ok.body.isHost, false);
});

test("join with unknown code 404s, normalized code works", async () => {
  const no = await j("api/rooms/join", { method: "POST", headers: guest, body: JSON.stringify({ code: "ZZZZZZ" }) });
  assert.strictEqual(no.status, 404);
  const again = await j("api/rooms/join", {
    method: "POST", headers: guest, body: JSON.stringify({ code: host.roomCode.toLowerCase(), password: "secretpw" })
  });
  assert.strictEqual(again.status, 200);
});

test("host detail shows members, guest detail hides them", async () => {
  const hd = await j("api/rooms/" + host.roomId, { headers: host });
  assert.strictEqual(hd.status, 200);
  assert.strictEqual(hd.body.members.length, 1); /* ben */
  assert.strictEqual(hd.body.messages.length, 0);
  const gd = await j("api/rooms/" + host.roomId, { headers: guest });
  assert.strictEqual(gd.status, 200);
  assert.deepStrictEqual(gd.body.members, []);
});

/* ================= chat ================= */
test("chat: guest posts, host polls with since, host clears", async () => {
  const post = await j("api/rooms/" + host.roomId + "/messages", {
    method: "POST", headers: guest, body: JSON.stringify({ text: "hello from ben" })
  });
  assert.strictEqual(post.status, 201);
  assert.strictEqual(post.body.name, "Guest Ben");
  assert.strictEqual(post.body.host, false);

  const got = await j("api/rooms/" + host.roomId + "/messages", { headers: host });
  assert.strictEqual(got.body.length, 1);
  assert.strictEqual(got.body[0].text, "hello from ben");

  const since = await j("api/rooms/" + host.roomId + "/messages?since=" + encodeURIComponent(got.body[0].ts), { headers: host });
  assert.strictEqual(since.body.length, 0, "since filters");

  const clr = await j("api/rooms/" + host.roomId + "/messages", { method: "DELETE", headers: guest });
  assert.strictEqual(clr.status, 403, "only host clears");
  const clr2 = await j("api/rooms/" + host.roomId + "/messages", { method: "DELETE", headers: host });
  assert.strictEqual(clr2.status, 200);
  const got2 = await j("api/rooms/" + host.roomId + "/messages", { headers: host });
  assert.strictEqual(got2.body.length, 0);
});

test("chat rejects empty and >1000-char messages", async () => {
  const a = await j("api/rooms/" + host.roomId + "/messages", { method: "POST", headers: guest, body: JSON.stringify({ text: "   " }) });
  assert.strictEqual(a.status, 400);
  const b = await j("api/rooms/" + host.roomId + "/messages", { method: "POST", headers: guest, body: JSON.stringify({ text: "x".repeat(2000) }) });
  assert.strictEqual(b.status, 201);
  assert.strictEqual(b.body.text.length, 1000, "server caps to 1000");
});

/* ================= files ================= */
const PAYLOAD = Buffer.from("eWiShare test file — exact bytes matter. 0123456789");

test("guest uploads a file, it lands in the room", async () => {
  const res = await fetch(BASE + "/api/rooms/" + host.roomId + "/files?name=test.txt&kind=file", {
    method: "POST", headers: { ...guest, "content-type": "text/plain" }, body: PAYLOAD
  });
  assert.strictEqual(res.status, 201);
  const body = await res.json();
  guest.fileId = body.id;
  assert.strictEqual(body.size, PAYLOAD.length);
  assert.strictEqual(body.mine, true);
});

test("empty upload rejected", async () => {
  const res = await fetch(BASE + "/api/rooms/" + host.roomId + "/files?name=empty&kind=file", {
    method: "POST", headers: { ...guest, "content-type": "text/plain" }, body: Buffer.alloc(0)
  });
  assert.strictEqual(res.status, 400);
});

test("downloads OFF: uploader can view, nobody can download; ON: all can", async () => {
  /* uploader view (inline) is allowed */
  const view = await fetch(BASE + "/api/files/" + guest.fileId, { headers: guest });
  assert.strictEqual(view.status, 200);
  assert.strictEqual((await view.arrayBuffer()).byteLength, PAYLOAD.length);

  /* download while OFF => refused even for uploader */
  const dl = await fetch(BASE + "/api/files/" + guest.fileId + "?download=1", { headers: guest });
  assert.strictEqual(dl.status, 403);

  /* host turns ON */
  const on = await j("api/rooms/" + host.roomId + "/downloads", {
    method: "POST", headers: host, body: JSON.stringify({ enabled: true })
  });
  assert.strictEqual(on.status, 200);
  const dl2 = await fetch(BASE + "/api/files/" + guest.fileId + "?download=1", { headers: guest });
  assert.strictEqual(dl2.status, 200);
  assert.match(dl2.headers.get("content-disposition") || "", /attachment/);

  /* host turns back OFF */
  const off = await j("api/rooms/" + host.roomId + "/downloads", {
    method: "POST", headers: host, body: JSON.stringify({ enabled: false })
  });
  assert.strictEqual(off.status, 200);
  const dl3 = await fetch(BASE + "/api/files/" + guest.fileId + "?download=1", { headers: host });
  assert.strictEqual(dl3.status, 403, "enforced even for the host");
});

test("non-member gets nothing", async () => {
  third = await newUser("Outsider");
  const r = await fetch(BASE + "/api/files/" + guest.fileId, { headers: third });
  assert.strictEqual(r.status, 403);
  const d = await j("api/rooms/" + host.roomId, { headers: third });
  assert.strictEqual(d.status, 403);
});

test("Range requests stream exact byte slices (film seeking)", async () => {
  const r = await fetch(BASE + "/api/files/" + guest.fileId, {
    headers: { cookie: guest.cookie, range: "bytes=0-9" }
  });
  assert.strictEqual(r.status, 206);
  assert.strictEqual(r.headers.get("content-length"), "10");
  const buf = Buffer.from(await r.arrayBuffer());
  assert.strictEqual(buf.toString("utf8"), PAYLOAD.toString("utf8").slice(0, 10));

  const r2 = await fetch(BASE + "/api/files/" + guest.fileId, {
    headers: { cookie: guest.cookie, range: "bytes=11-" }
  });
  assert.strictEqual(r2.status, 206);
  const b2 = Buffer.from(await r2.arrayBuffer());
  assert.strictEqual(b2.toString("utf8"), PAYLOAD.toString("utf8").slice(11));

  const bad = await fetch(BASE + "/api/files/" + guest.fileId, {
    headers: { cookie: guest.cookie, range: "bytes=99999-100000" }
  });
  assert.strictEqual(bad.status, 416);
});

test("deleting a file: guest deletes own file, it is gone", async () => {
  const del = await j("api/files/" + guest.fileId, { method: "DELETE", headers: guest });
  assert.strictEqual(del.status, 200);
  const gone = await fetch(BASE + "/api/files/" + guest.fileId, { headers: host });
  assert.strictEqual(gone.status, 404);
});

/* ================= members / blocking ================= */
test("host blocks the guest: room and files lock until unblock", async () => {
  const hd = await j("api/rooms/" + host.roomId, { headers: host });
  const member = hd.body.members.find((m) => m.displayName === "Guest Ben");
  assert.ok(member, "ben in member list");

  const block = await j("api/rooms/" + host.roomId + "/members/" + member.id, {
    method: "POST", headers: host, body: JSON.stringify({ status: "blocked" })
  });
  assert.strictEqual(block.status, 200);

  const gd = await j("api/rooms/" + host.roomId, { headers: guest });
  assert.strictEqual(gd.status, 403);
  assert.match(gd.body.error, /blocked/);

  const rejoin = await j("api/rooms/join", {
    method: "POST", headers: guest, body: JSON.stringify({ code: host.roomCode, password: "secretpw" })
  });
  assert.strictEqual(rejoin.status, 403, "code stops working while blocked");

  const unblock = await j("api/rooms/" + host.roomId + "/members/" + member.id, {
    method: "POST", headers: host, body: JSON.stringify({ status: "unblocked" })
  });
  assert.strictEqual(unblock.status, 200);

  const rejoined = await j("api/rooms/join", {
    method: "POST", headers: guest, body: JSON.stringify({ code: host.roomCode, password: "secretpw" })
  });
  assert.strictEqual(rejoined.status, 200, "unblocked can join again");
  const gd2 = await j("api/rooms/" + host.roomId, { headers: guest });
  assert.strictEqual(gd2.status, 200);
});

test("guest cannot use host powers", async () => {
  const t = await j("api/rooms/" + host.roomId + "/downloads", {
    method: "POST", headers: guest, body: JSON.stringify({ enabled: true })
  });
  assert.strictEqual(t.status, 403);
  const m = await j("api/rooms/" + host.roomId + "/members/xyz", {
    method: "POST", headers: guest, body: JSON.stringify({ status: "blocked" })
  });
  assert.strictEqual(m.status, 403);
  const d = await j("api/rooms/" + host.roomId, { method: "DELETE", headers: guest });
  assert.strictEqual(d.status, 403);
});

test("leave then rejoin works", async () => {
  const lv = await j("api/rooms/" + host.roomId + "/leave", { method: "POST", headers: guest, body: "{}" });
  assert.strictEqual(lv.status, 200);
  const gd = await j("api/rooms/" + host.roomId, { headers: guest });
  assert.strictEqual(gd.status, 403, "out of the room");
  const re = await j("api/rooms/join", {
    method: "POST", headers: guest, body: JSON.stringify({ code: host.roomCode, password: "secretpw" })
  });
  assert.strictEqual(re.status, 200);
});

/* ================= rate limiting ================= */
test("brute-force guard kicks in (429)", async () => {
  let got429 = false;
  for (let i = 0; i < 34; i++) {
    const r = await j("api/session", { method: "POST", body: JSON.stringify({ name: "burst-" + i }) });
    if (r.status === 429) { got429 = true; break; }
  }
  assert.ok(got429, "rate limiter engages");
});

/* ================= room deletion ================= */
test("host deletes the room; files and access vanish", async () => {
  /* re-upload so a stored file exists */
  const res = await fetch(BASE + "/api/rooms/" + host.roomId + "/files?name=final.txt&kind=file", {
    method: "POST", headers: { ...host, "content-type": "text/plain" }, body: Buffer.from("final bytes")
  });
  const f = await res.json();

  const del = await j("api/rooms/" + host.roomId, { method: "DELETE", headers: host });
  assert.strictEqual(del.status, 200);
  const gone = await j("api/rooms/" + host.roomId, { headers: host });
  assert.strictEqual(gone.status, 404, "room gone");
  const fileGone = await fetch(BASE + "/api/files/" + f.id, { headers: host });
  assert.ok([403, 404].indexOf(fileGone.status) > -1, "file gone with room");
  const dataDir = path.join(ROOT, "data", "uploads");
  const leftovers = fs.readdirSync(dataDir).filter((x) => x.startsWith(f.id));
  assert.strictEqual(leftovers.length, 0, "stored bytes removed from disk");
});

test("unknown api 404s cleanly", async () => {
  const r = await j("api/nothing", { headers: host });
  assert.strictEqual(r.status, 404);
});
