"use strict";
/* Ewishare backend — the real server.
   Run it with:  node server.js
   No dependencies and no install step: only Node built-ins (Node 18+).

   It serves the site (index.html, styles.css, app.js, manifest, icons, sw.js)
   and the API: rooms with join codes and optional passwords, room chat, file
   uploads and downloads, film streaming with seeking (HTTP Range), the
   host's download toggle, host-only member lists, remove / block / unblock,
   optional end-to-end-encrypted rooms (the server just stores ciphertext).
   Chat messages are stored as-is (chat is NOT end-to-end encrypted — only
   files can be); only room members can read or write them.

   Security: scrypt-hashed room passwords with timing-safe compare, random
   256-bit session cookies (HttpOnly, SameSite=Lax, Secure behind HTTPS),
   per-IP rate limits, room/file caps, CSP and other security headers on
   every response, server-enforced download toggle, HEAD + correct suffix
   Range handling, and aborted uploads are discarded instead of registered.

   Data lives in ./data (db.json + uploaded files) — or EWISHARE_DATA.
   Keep that folder on a disk that survives restarts. */

var http = require("http");
var fs = require("fs");
var path = require("path");
var crypto = require("crypto");

var PORT = process.env.PORT || 3000;
var ROOT = __dirname;
var DATA_DIR = process.env.EWISHARE_DATA
  ? path.resolve(process.env.EWISHARE_DATA) : path.join(ROOT, "data");
var UPLOAD_DIR = path.join(DATA_DIR, "uploads");
var DB_FILE = path.join(DATA_DIR, "db.json");

var MAX_FILE_BYTES = 10 * 1024 * 1024 * 1024;        // 10 GB per file
var MAX_ROOMS_PER_USER = Number(process.env.EWISHARE_MAX_ROOMS || 50);
var MAX_FILES_PER_ROOM = Number(process.env.EWISHARE_MAX_FILES || 500);
var MAX_MESSAGES_PER_ROOM = 500;                     // oldest are trimmed
var MAX_JSON_BYTES = 1024 * 1024;                    // 1 MB request bodies

fs.mkdirSync(UPLOAD_DIR, { recursive: true });

var db = { users: {}, rooms: [], members: [], files: [], messages: [], msgSeq: 0 };
try {
  var loaded = JSON.parse(fs.readFileSync(DB_FILE, "utf8"));
  if (loaded && loaded.rooms) db = loaded;
} catch (e) { /* first run: start empty */ }
db.messages = Array.isArray(db.messages) ? db.messages : [];   // older data folders
db.msgSeq = Number(db.msgSeq) || 0;

function save() {
  var tmp = DB_FILE + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(db));
  fs.renameSync(tmp, DB_FILE);
}
function uid() { return crypto.randomUUID(); }
function makeCode() {
  var alphabet = "ABCDEFGHJKMNPQRSTUVWXYZ23456789", out = "";
  var bytes = crypto.randomBytes(6);
  for (var i = 0; i < 6; i++) out += alphabet[bytes[i] % alphabet.length];
  return out;
}
function hashPassword(password, salt) {
  return crypto.scryptSync(String(password), salt, 64).toString("hex");
}
function passwordOk(room, password) {
  if (!room.passwordHash) return true;
  var attempt = Buffer.from(hashPassword(password || "", room.passwordSalt), "hex");
  var real = Buffer.from(room.passwordHash, "hex");
  return attempt.length === real.length && crypto.timingSafeEqual(attempt, real);
}

/* ---------- security headers (every response) ---------- */
var SECURITY_HEADERS = {
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
  "Content-Security-Policy":
    "default-src 'self'; img-src 'self' data: blob:; media-src 'self' blob:; " +
    "connect-src 'self'; script-src 'self'; style-src 'self'; object-src 'none'; " +
    "base-uri 'self'; form-action 'self'; frame-ancestors 'none'"
};
function isHttps(req) {
  return String(req.headers["x-forwarded-proto"] || "").split(",")[0].trim() === "https";
}

/* ---------- rate limiting (per IP, in-memory) ---------- */
var buckets = new Map();
function allow(key, limit, windowMs) {
  var now = Date.now();
  var b = buckets.get(key);
  if (!b || now > b.reset) { b = { count: 0, reset: now + windowMs }; buckets.set(key, b); }
  b.count++;
  return b.count <= limit;
}
setInterval(function () {
  var now = Date.now();
  buckets.forEach(function (b, k) { if (now > b.reset) buckets.delete(k); });
}, 60000).unref();
function ipOf(req) {
  var xff = req.headers["x-forwarded-for"];
  if (xff) return String(xff).split(",")[0].trim();
  return (req.socket && req.socket.remoteAddress) || "unknown";
}

/* ---------- helpers ---------- */
function sendJson(res, status, body, extraHeaders) {
  if (res.writableEnded || res.destroyed) return;
  var text = JSON.stringify(body);
  var headers = Object.assign({}, SECURITY_HEADERS);
  headers["Content-Type"] = "application/json";
  headers["Content-Length"] = Buffer.byteLength(text);
  if (extraHeaders) Object.assign(headers, extraHeaders);
  res.writeHead(status, headers);
  res.end(text);
}
function sendError(res, status, message) { sendJson(res, status, { error: message }); }
function readJson(req) {
  return new Promise(function (resolve, reject) {
    var chunks = [], size = 0;
    req.on("data", function (c) {
      size += c.length;
      if (size > MAX_JSON_BYTES) { reject(new Error("Request too large.")); req.destroy(); return; }
      chunks.push(c);
    });
    req.on("end", function () {
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8"))); }
      catch (e) { reject(new Error("Invalid JSON.")); }
    });
    req.on("error", reject);
  });
}
function authUser(req) {
  var cookie = req.headers.cookie || "";
  var match = cookie.match(/(?:^|;\s*)ewishare_token=([a-f0-9]+)/);
  if (!match) return null;
  return db.users[match[1]] || null;
}
function roomById(id) {
  return db.rooms.filter(function (r) { return r.id === id; })[0] || null;
}
function memberOf(roomId, userId) {
  return db.members.filter(function (m) {
    return m.roomId === roomId && m.userId === userId;
  })[0] || null;
}
function canAccess(room, user) {
  if (!user) return false;
  if (room.hostId === user.id) return true;
  var m = memberOf(room.id, user.id);
  return !!m && m.status === "active";
}
function summary(room, user) {
  return {
    id: room.id, code: room.code, name: room.name, kind: room.kind,
    hostName: room.hostName, isHost: room.hostId === user.id,
    downloadsEnabled: !!room.downloadsEnabled,
    e2ee: !!room.e2ee,
    hasPassword: !!room.passwordHash,
    fileCount: db.files.filter(function (f) { return f.roomId === room.id; }).length,
    memberCount: db.members.filter(function (m) {
      return m.roomId === room.id && m.status === "active";
    }).length
  };
}
function fileView(f, user) {
  return {
    id: f.id, name: f.name, size: f.size, contentType: f.contentType,
    kind: f.kind, mine: f.uploaderId === user.id, createdAt: f.createdAt,
    url: "api/files/" + f.id
  };
}
function msgView(m, room, user) {
  return {
    id: m.id, seq: m.seq, author: m.author, text: m.text,
    createdAt: m.createdAt,
    mine: m.userId === user.id,
    host: m.userId === room.hostId
  };
}
function detail(room, user) {
  var isHost = room.hostId === user.id;
  return {
    room: summary(room, user),
    // Only the host ever receives the member list.
    members: isHost ? db.members.filter(function (m) { return m.roomId === room.id; })
      .map(function (m) {
        return { id: m.id, displayName: m.displayName, status: m.status, joinedAt: m.joinedAt };
      }) : [],
    memberCount: summary(room, user).memberCount,
    messageCount: db.messages.filter(function (m) { return m.roomId === room.id; }).length,
    files: db.files.filter(function (f) { return f.roomId === room.id; })
      .sort(function (a, b) { return b.createdAt < a.createdAt ? -1 : 1; })
      .map(function (f) { return fileView(f, user); })
  };
}

/* ---------- API ---------- */
function handleApi(req, res, url) {
  var parts = url.pathname.split("/").filter(Boolean); // ["api", ...]
  var method = req.method;
  var ip = ipOf(req);

  if (parts[1] === "health" && method === "GET") {
    return sendJson(res, 200, { ok: true, app: "ewishare" });
  }

  /* session */
  if (parts[1] === "session" && method === "POST") {
    if (!allow("sess:" + ip, 30, 60000)) return sendError(res, 429, "Too many attempts. Wait a minute.");
    return readJson(req).then(function (body) {
      var name = String(body.name || "").trim().slice(0, 40);
      if (!name) return sendError(res, 400, "Write your name first.");
      var existing = authUser(req);
      if (existing) {
        existing.name = name; save();
        return sendJson(res, 200, { name: name });
      }
      var token = crypto.randomBytes(32).toString("hex");
      db.users[token] = { id: uid(), name: name };
      save();
      sendJson(res, 200, { name: name }, {
        "Set-Cookie": "ewishare_token=" + token +
          "; HttpOnly; Path=/; SameSite=Lax; Max-Age=31536000" +
          (isHttps(req) ? "; Secure" : "")
      });
    }).catch(function (e) { sendError(res, 400, e.message); });
  }

  var user = authUser(req);
  if (parts[1] === "me" && method === "GET") {
    if (!user) return sendError(res, 401, "Not signed in yet.");
    return sendJson(res, 200, { name: user.name });
  }
  if (!user) return sendError(res, 401, "Write your name first, then try again.");

  /* general API rate limit */
  if (!allow("api:" + ip, 300, 60000)) {
    return sendError(res, 429, "Too many requests. Slow down for a minute.");
  }

  /* rooms collection */
  if (parts[1] === "rooms" && parts.length === 2) {
    if (method === "GET") {
      var mine = db.rooms.filter(function (r) { return canAccess(r, user); })
        .sort(function (a, b) { return b.createdAt < a.createdAt ? -1 : 1; })
        .map(function (r) { return summary(r, user); });
      return sendJson(res, 200, mine);
    }
    if (method === "POST") {
      if (!allow("roomcreate:" + ip, 10, 60000)) return sendError(res, 429, "Too many rooms too fast. Wait a minute.");
      return readJson(req).then(function (body) {
        var name = String(body.name || "").trim().slice(0, 80);
        if (!name) return sendError(res, 400, "Give the room a name.");
        var owned = db.rooms.filter(function (r) { return r.hostId === user.id; }).length;
        if (owned >= MAX_ROOMS_PER_USER) {
          return sendError(res, 429, "You already have the maximum of " + MAX_ROOMS_PER_USER + " rooms.");
        }
        var code = makeCode();
        while (db.rooms.some(function (r) { return r.code === code; })) code = makeCode();
        var room = {
          id: uid(), code: code, name: name,
          kind: body.kind === "film" ? "film" : "files",
          hostId: user.id, hostName: user.name,
          downloadsEnabled: false,
          e2ee: body.kind === "film" ? false : !!body.e2ee,
          passwordSalt: null, passwordHash: null,
          createdAt: new Date().toISOString()
        };
        if (body.password) {
          room.passwordSalt = crypto.randomBytes(16).toString("hex");
          room.passwordHash = hashPassword(String(body.password), room.passwordSalt);
        }
        db.rooms.push(room); save();
        sendJson(res, 201, summary(room, user));
      }).catch(function (e) { sendError(res, 400, e.message); });
    }
  }

  /* join */
  if (parts[1] === "rooms" && parts[2] === "join" && method === "POST") {
    if (!allow("joinfail:" + ip, 10, 15 * 60000)) {
      return sendError(res, 429, "Too many failed attempts. Wait a few minutes.");
    }
    return readJson(req).then(function (body) {
      var code = String(body.code || "").trim().toUpperCase();
      var room = db.rooms.filter(function (r) { return r.code === code; })[0];
      if (!room) return sendError(res, 404, "No room with that code. Check the code and try again.");
      if (room.hostId === user.id) return sendJson(res, 200, summary(room, user));
      var existing = memberOf(room.id, user.id);
      if (existing && existing.status === "blocked") {
        return sendError(res, 403, "The host has blocked you from this room.");
      }
      if (!passwordOk(room, body.password)) {
        return sendError(res, 403, "Wrong room password.");
      }
      // success — clear the failed-attempt budget for this IP
      buckets.delete("joinfail:" + ip);
      if (existing) {
        existing.status = "active";
        existing.displayName = user.name;
      } else {
        db.members.push({
          id: uid(), roomId: room.id, userId: user.id,
          displayName: user.name, status: "active",
          joinedAt: new Date().toISOString()
        });
      }
      save();
      sendJson(res, 200, summary(room, user));
    }).catch(function (e) { sendError(res, 400, e.message); });
  }

  /* room item */
  if (parts[1] === "rooms" && parts[2] && parts[2] !== "join") {
    var room = roomById(parts[2]);
    if (!room) return sendError(res, 404, "That room no longer exists.");
    var isHost = room.hostId === user.id;

    if (parts.length === 3 && method === "GET") {
      if (!canAccess(room, user)) {
        var me = memberOf(room.id, user.id);
        return sendError(res, 403, me && me.status === "blocked"
          ? "The host has blocked you from this room."
          : "You are not in this room. Join with the room code first.");
      }
      return sendJson(res, 200, detail(room, user));
    }
    if (parts.length === 3 && method === "DELETE") {
      if (!isHost) return sendError(res, 403, "Only the host can delete this room.");
      db.files.filter(function (f) { return f.roomId === room.id; })
        .forEach(function (f) {
          fs.unlink(path.join(UPLOAD_DIR, f.stored), function () {});
        });
      db.files = db.files.filter(function (f) { return f.roomId !== room.id; });
      db.members = db.members.filter(function (m) { return m.roomId !== room.id; });
      db.messages = db.messages.filter(function (m) { return m.roomId !== room.id; });
      db.rooms = db.rooms.filter(function (r) { return r.id !== room.id; });
      save();
      return sendJson(res, 200, { ok: true });
    }
    if (parts[3] === "downloads" && method === "POST") {
      if (!isHost) return sendError(res, 403, "Only the host can change downloads for this room.");
      return readJson(req).then(function (body) {
        room.downloadsEnabled = !!body.enabled; save();
        sendJson(res, 200, summary(room, user));
      }).catch(function (e) { sendError(res, 400, e.message); });
    }
    if (parts[3] === "leave" && method === "POST") {
      var mine2 = memberOf(room.id, user.id);
      if (mine2 && mine2.status === "active") { mine2.status = "removed"; save(); }
      return sendJson(res, 200, { ok: true });
    }
    if (parts[3] === "members" && parts[4] && method === "POST") {
      if (!isHost) return sendError(res, 403, "Only the host can remove or block people.");
      return readJson(req).then(function (body) {
        var member = db.members.filter(function (m) {
          return m.id === parts[4] && m.roomId === room.id;
        })[0];
        if (!member) return sendError(res, 404, "That person is no longer in this room.");
        if (body.status === "removed" || body.status === "blocked") member.status = body.status;
        else if (body.status === "unblocked") member.status = "removed";
        else return sendError(res, 400, "Unknown status.");
        save();
        sendJson(res, 200, { id: member.id, status: member.status });
      }).catch(function (e) { sendError(res, 400, e.message); });
    }
    /* chat: send a message */
    if (parts[3] === "messages" && !parts[4] && method === "POST") {
      if (!canAccess(room, user)) return sendError(res, 403, "Join the room before chatting.");
      if (!allow("msg:" + ip, 30, 60000)) return sendError(res, 429, "Too many messages. Wait a minute.");
      return readJson(req).then(function (body) {
        var text = String(body.text || "").trim();
        if (!text) return sendError(res, 400, "Message is empty.");
        if (text.length > 500) return sendError(res, 400, "Message is over the 500-character limit.");
        var msg = {
          id: uid(), seq: ++db.msgSeq, roomId: room.id, userId: user.id,
          author: user.name, text: text, createdAt: new Date().toISOString()
        };
        db.messages.push(msg);
        // cap per room: trim the oldest messages of THIS room only
        var roomMsgs = db.messages.filter(function (m) { return m.roomId === room.id; });
        if (roomMsgs.length > MAX_MESSAGES_PER_ROOM) {
          var dropIds = roomMsgs.slice(0, roomMsgs.length - MAX_MESSAGES_PER_ROOM)
            .map(function (m) { return m.id; });
          db.messages = db.messages.filter(function (m) { return dropIds.indexOf(m.id) < 0; });
        }
        save();
        sendJson(res, 201, msgView(msg, room, user));
      }).catch(function (e) { sendError(res, 400, e.message); });
    }
    /* chat: list (with ?after=seq for polling) */
    if (parts[3] === "messages" && !parts[4] && method === "GET") {
      if (!canAccess(room, user)) return sendError(res, 403, "You are not in this room.");
      var after = Number(url.searchParams.get("after")) || 0;
      var list = db.messages.filter(function (m) {
        return m.roomId === room.id && m.seq > after;
      }).sort(function (a, b) { return a.seq - b.seq; });
      var hasMore = false;
      if (list.length > 200) { list = list.slice(-200); hasMore = true; }
      return sendJson(res, 200, {
        messages: list.map(function (m) { return msgView(m, room, user); }),
        hasMore: hasMore
      });
    }
    /* chat: host clears the room's chat */
    if (parts[3] === "messages" && parts[4] === "clear" && method === "POST") {
      if (!isHost) return sendError(res, 403, "Only the host can clear the chat.");
      db.messages = db.messages.filter(function (m) { return m.roomId !== room.id; });
      save();
      return sendJson(res, 200, { ok: true });
    }
    if (parts[3] === "files" && method === "POST") {
      if (!canAccess(room, user)) return sendError(res, 403, "Join the room before uploading.");
      if (!allow("upload:" + ip, 20, 60000)) return sendError(res, 429, "Too many uploads. Wait a minute.");
      var count = db.files.filter(function (f) { return f.roomId === room.id; }).length;
      if (count >= MAX_FILES_PER_ROOM) {
        return sendError(res, 429, "This room reached the limit of " + MAX_FILES_PER_ROOM + " files.");
      }
      var name = String(url.searchParams.get("name") || "file").slice(0, 200);
      var kind = url.searchParams.get("kind") === "film" ? "film" : "file";
      var id = uid();
      var stored = id + ".bin";
      var target = path.join(UPLOAD_DIR, stored);
      var out = fs.createWriteStream(target);
      var size = 0, tooBig = false, aborted = false, done = false, reqEnded = false;
      function respond(status, payload) {
        if (done) return;
        done = true;
        sendJson(res, status, payload);
      }
      function fail(status, message) {
        if (done) { return; }
        done = true;
        sendError(res, status, message);
      }
      // A connection that died mid-upload must not leave a partial file on disk.
      function discard() {
        aborted = true;
        try { out.destroy(); } catch (e) { /* already gone */ }
        fs.unlink(target, function () {});
      }
      req.on("data", function (chunk) {
        size += chunk.length;
        if (size > MAX_FILE_BYTES) { tooBig = true; discard(); }
      });
      req.on("end", function () { reqEnded = true; });
      req.on("aborted", function () { if (!done && !reqEnded) discard(); });
      req.on("close", function () { if (!done && !reqEnded) discard(); });
      req.on("error", function () { if (!done && !reqEnded) discard(); });
      req.pipe(out);
      out.on("finish", function () {
        if (aborted || tooBig || size === 0) {
          fs.unlink(target, function () {});
          return fail(tooBig ? 413 : 400,
            tooBig ? "That file is over the 10 GB per-file limit."
            : aborted ? "Upload interrupted — nothing was saved."
            : "That file is empty (0 bytes).");
        }
        var file = {
          id: id, roomId: room.id, uploaderId: user.id, name: name,
          size: size, kind: kind, stored: stored,
          contentType: req.headers["content-type"] || "application/octet-stream",
          createdAt: new Date().toISOString()
        };
        db.files.push(file); save();
        respond(201, fileView(file, user));
      });
      out.on("error", function () {
        discard();
        fail(500, "Upload could not be saved.");
      });
      return;
    }
  }

  /* files item */
  if (parts[1] === "files" && parts[2]) {
    var file = db.files.filter(function (f) { return f.id === parts[2]; })[0];
    if (!file) return sendError(res, 404, "That file is already gone.");
    var fileRoom = roomById(file.roomId);
    if (!fileRoom) return sendError(res, 404, "That room no longer exists.");

    if (method === "DELETE") {
      if (fileRoom.hostId !== user.id && file.uploaderId !== user.id) {
        return sendError(res, 403, "Only the host or the person who uploaded it can delete this file.");
      }
      db.files = db.files.filter(function (f) { return f.id !== file.id; });
      save();
      fs.unlink(path.join(UPLOAD_DIR, file.stored), function () {});
      return sendJson(res, 200, { ok: true });
    }
    if (method === "GET" || method === "HEAD") {
      if (!canAccess(fileRoom, user)) {
        return sendError(res, 403, "You are not in this room.");
      }
      var download = url.searchParams.get("download") === "1";
      // The toggle is enforced here, not just hidden in the page:
      // downloads off means the server refuses, for everyone.
      if (download && !fileRoom.downloadsEnabled) {
        return sendError(res, 403, "Downloads are off for this room. The host can turn them on.");
      }
      if (!download && file.kind !== "film" &&
          (file.contentType || "").indexOf("video/") !== 0 &&
          !fileRoom.downloadsEnabled &&
          fileRoom.hostId !== user.id && file.uploaderId !== user.id) {
        return sendError(res, 403, "Downloads are off for this room.");
      }
      var filePath = path.join(UPLOAD_DIR, file.stored);
      fs.stat(filePath, function (err, stat) {
        if (err) return sendError(res, 404, "The stored file is missing.");
        var headers = Object.assign({}, SECURITY_HEADERS, {
          "Content-Type": file.contentType,
          "Accept-Ranges": "bytes",
          "Content-Disposition": (download ? "attachment" : "inline") +
            "; filename*=UTF-8''" + encodeURIComponent(file.name)
        });
        var range = req.headers.range;
        var match = range ? /^bytes=(\d*)-(\d*)$/.exec(range) : null;
        if (match && (match[1] !== "" || match[2] !== "")) {
          var start, end;
          if (match[1] === "") {            // suffix range: bytes=-N (last N bytes)
            var len = parseInt(match[2], 10);
            if (len <= 0) { match = null; }   // invalid → serve the whole file
            else { start = Math.max(0, stat.size - len); end = stat.size - 1; }
          } else {
            start = parseInt(match[1], 10);
            end = match[2] === "" ? stat.size - 1 : Math.min(parseInt(match[2], 10), stat.size - 1);
          }
          if (match && (start > end || start >= stat.size)) {
            res.writeHead(416, Object.assign({}, SECURITY_HEADERS,
              { "Content-Range": "bytes */" + stat.size }));
            return res.end();
          }
          if (match) {
            headers["Content-Range"] = "bytes " + start + "-" + end + "/" + stat.size;
            headers["Content-Length"] = end - start + 1;
            res.writeHead(206, headers);
            if (method === "HEAD") return res.end();
            return fs.createReadStream(filePath, { start: start, end: end }).pipe(res);
          }
        }
        headers["Content-Length"] = stat.size;
        res.writeHead(200, headers);
        if (method === "HEAD") return res.end();
        fs.createReadStream(filePath).pipe(res);
      });
      return;
    }
  }

  sendError(res, 404, "Not found.");
}

/* ---------- static site ---------- */
var STATIC = {
  "/": ["index.html", "text/html; charset=utf-8", "no-cache"],
  "/index.html": ["index.html", "text/html; charset=utf-8", "no-cache"],
  "/styles.css": ["styles.css", "text/css; charset=utf-8", "no-cache"],
  "/app.js": ["app.js", "text/javascript; charset=utf-8", "no-cache"],
  "/sw.js": ["sw.js", "text/javascript; charset=utf-8", "no-cache"],
  "/manifest.webmanifest": ["manifest.webmanifest", "application/manifest+json", "no-cache"]
};
var ICON_TYPES = { ".png": "image/png", ".svg": "image/svg+xml", ".ico": "image/x-icon" };
var NOT_FOUND_PAGE =
  "<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\">" +
  "<meta name=\"viewport\" content=\"width=device-width,initial-scale=1\">" +
  "<title>Ewishare — not found</title></head>" +
  "<body style=\"font-family:system-ui;background:#070b16;color:#eef2ff;text-align:center;padding:60px 20px\">" +
  "<h1>404</h1><p>That page does not exist.</p>" +
  "<p><a href=\"/\" style=\"color:#22d3ee\">Back to Ewishare</a></p></body></html>";

function serveStatic(req, res, url) {
  var entry = STATIC[url.pathname];
  function deliver(file, mime, cache) {
    fs.readFile(path.join(ROOT, file), function (err, data) {
      if (err) {
        res.writeHead(500, Object.assign({}, SECURITY_HEADERS, { "Content-Type": "text/plain" }));
        return res.end("Missing " + file);
      }
      var headers = Object.assign({}, SECURITY_HEADERS, {
        "Content-Type": mime,
        "Content-Length": data.length,
        "Cache-Control": cache
      });
      res.writeHead(200, headers);
      if (req.method === "HEAD") return res.end();
      res.end(data);
    });
  }
  if (entry) return deliver(entry[0], entry[1], entry[2]);

  if (url.pathname.indexOf("/icons/") === 0) {
    var base = path.basename(url.pathname); // strips any traversal
    var ext = path.extname(base).toLowerCase();
    var mime = ICON_TYPES[ext];
    if (!mime || /[.\/]/.test(base.slice(0, -ext.length))) {
      res.writeHead(404, { "Content-Type": "text/html; charset=utf-8" });
      return res.end(NOT_FOUND_PAGE);
    }
    return deliver("icons/" + base, mime, "public, max-age=604800");
  }

  res.writeHead(404, { "Content-Type": "text/html; charset=utf-8" });
  res.end(NOT_FOUND_PAGE);
}

var server = http.createServer(function (req, res) {
  var url;
  try { url = new URL(req.url, "http://localhost"); }
  catch (e) { return sendError(res, 400, "Bad request."); }

  if (url.pathname.indexOf("/api/") === 0) {
    try { return handleApi(req, res, url); }
    catch (e) { return sendError(res, 500, "Server error."); }
  }
  if (req.method !== "GET" && req.method !== "HEAD") {
    res.writeHead(405, Object.assign({}, SECURITY_HEADERS, { "Allow": "GET, HEAD" }));
    return res.end("Method not allowed.");
  }
  serveStatic(req, res, url);
});

server.listen(PORT, function () {
  console.log("Ewishare is running at http://localhost:" + server.address().port);
  console.log("Data folder: " + DATA_DIR);
});
server.on("error", function (err) {
  console.error("Server error:", err.message);
  process.exit(1);
});
