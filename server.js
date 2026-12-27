"use strict";
/* Ewishare backend — the real server.
   Run it with:  node server.js
   No dependencies and no install step: only Node built-ins.
   It serves the site (index.html, styles.css, app.js) and the API:
   rooms with join codes and optional passwords, file uploads and
   downloads, film streaming with seeking (HTTP Range), the host's
   download toggle, member lists, remove / block / unblock.
   Data lives in ./data (db.json + uploaded files). Keep that folder
   on a disk that survives restarts. */

var http = require("http");
var fs = require("fs");
var path = require("path");
var crypto = require("crypto");

var PORT = process.env.PORT || 3000;
var ROOT = __dirname;
var DATA_DIR = path.join(ROOT, "data");
var UPLOAD_DIR = path.join(DATA_DIR, "uploads");
var DB_FILE = path.join(DATA_DIR, "db.json");
var MAX_FILE_BYTES = 10 * 1024 * 1024 * 1024; // 10 GB per file

fs.mkdirSync(UPLOAD_DIR, { recursive: true });

var db = { users: {}, rooms: [], members: [], files: [] };
try {
  var loaded = JSON.parse(fs.readFileSync(DB_FILE, "utf8"));
  if (loaded && loaded.rooms) db = loaded;
} catch (e) { /* first run: start empty */ }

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
  return crypto.scryptSync(password, salt, 64).toString("hex");
}
function passwordOk(room, password) {
  if (!room.passwordHash) return true;
  var attempt = Buffer.from(hashPassword(password || "", room.passwordSalt), "hex");
  var real = Buffer.from(room.passwordHash, "hex");
  return attempt.length === real.length && crypto.timingSafeEqual(attempt, real);
}

/* ---------- helpers ---------- */
function sendJson(res, status, body, extraHeaders) {
  var text = JSON.stringify(body);
  var headers = { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(text) };
  if (extraHeaders) for (var k in extraHeaders) headers[k] = extraHeaders[k];
  res.writeHead(status, headers);
  res.end(text);
}
function sendError(res, status, message) { sendJson(res, status, { error: message }); }
function readJson(req) {
  return new Promise(function (resolve, reject) {
    var chunks = [], size = 0;
    req.on("data", function (c) {
      size += c.length;
      if (size > 1024 * 1024) { reject(new Error("Request too large.")); req.destroy(); return; }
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
    files: db.files.filter(function (f) { return f.roomId === room.id; })
      .sort(function (a, b) { return b.createdAt < a.createdAt ? -1 : 1; })
      .map(function (f) { return fileView(f, user); })
  };
}

/* ---------- API ---------- */
function handleApi(req, res, url) {
  var parts = url.pathname.split("/").filter(Boolean); // ["api", ...]
  var method = req.method;

  if (parts[1] === "health" && method === "GET") {
    return sendJson(res, 200, { ok: true, app: "ewishare" });
  }

  if (parts[1] === "session" && method === "POST") {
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
          "; HttpOnly; Path=/; SameSite=Lax; Max-Age=31536000"
      });
    }).catch(function (e) { sendError(res, 400, e.message); });
  }

  var user = authUser(req);
  if (parts[1] === "me" && method === "GET") {
    if (!user) return sendError(res, 401, "Not signed in yet.");
    return sendJson(res, 200, { name: user.name });
  }
  if (!user) return sendError(res, 401, "Write your name first, then try again.");

  // POST /api/rooms  ·  GET /api/rooms
  if (parts[1] === "rooms" && parts.length === 2) {
    if (method === "GET") {
      var mine = db.rooms.filter(function (r) { return canAccess(r, user); })
        .sort(function (a, b) { return b.createdAt < a.createdAt ? -1 : 1; })
        .map(function (r) { return summary(r, user); });
      return sendJson(res, 200, mine);
    }
    if (method === "POST") {
      return readJson(req).then(function (body) {
        var name = String(body.name || "").trim().slice(0, 80);
        if (!name) return sendError(res, 400, "Give the room a name.");
        var code = makeCode();
        while (db.rooms.some(function (r) { return r.code === code; })) code = makeCode();
        var room = {
          id: uid(), code: code, name: name,
          kind: body.kind === "film" ? "film" : "files",
          hostId: user.id, hostName: user.name,
          downloadsEnabled: false,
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

  // POST /api/rooms/join
  if (parts[1] === "rooms" && parts[2] === "join" && method === "POST") {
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

  // /api/rooms/:id/...
  if (parts[1] === "rooms" && parts[2]) {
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
    if (parts[3] === "files" && method === "POST") {
      if (!canAccess(room, user)) return sendError(res, 403, "Join the room before uploading.");
      var name = String(url.searchParams.get("name") || "file").slice(0, 200);
      var kind = url.searchParams.get("kind") === "film" ? "film" : "file";
      var id = uid();
      var stored = id + ".bin";
      var target = path.join(UPLOAD_DIR, stored);
      var out = fs.createWriteStream(target);
      var size = 0, tooBig = false;
      req.on("data", function (chunk) {
        size += chunk.length;
        if (size > MAX_FILE_BYTES) { tooBig = true; req.destroy(); }
      });
      req.pipe(out);
      out.on("finish", function () {
        if (tooBig || size === 0) {
          fs.unlink(target, function () {});
          return sendError(res, 400, tooBig
            ? "That file is over the 10 GB per-file limit."
            : "That file is empty (0 bytes).");
        }
        var file = {
          id: id, roomId: room.id, uploaderId: user.id, name: name,
          size: size, kind: kind, stored: stored,
          contentType: req.headers["content-type"] || "application/octet-stream",
          createdAt: new Date().toISOString()
        };
        db.files.push(file); save();
        sendJson(res, 201, fileView(file, user));
      });
      out.on("error", function () { sendError(res, 500, "Upload could not be saved."); });
      return;
    }
  }

  // /api/files/:id  (watch / download / delete)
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
    if (method === "GET") {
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
        var headers = {
          "Content-Type": file.contentType,
          "Accept-Ranges": "bytes",
          "Content-Disposition": (download ? "attachment" : "inline") +
            "; filename*=UTF-8''" + encodeURIComponent(file.name)
        };
        var range = req.headers.range;
        var match = range && range.match(/^bytes=(\d*)-(\d*)$/);
        if (match) {
          var start = match[1] ? parseInt(match[1], 10) : 0;
          var end = match[2] ? parseInt(match[2], 10) : stat.size - 1;
          if (start > end || start >= stat.size) {
            res.writeHead(416, { "Content-Range": "bytes */" + stat.size });
            return res.end();
          }
          end = Math.min(end, stat.size - 1);
          headers["Content-Range"] = "bytes " + start + "-" + end + "/" + stat.size;
          headers["Content-Length"] = end - start + 1;
          res.writeHead(206, headers);
          fs.createReadStream(filePath, { start: start, end: end }).pipe(res);
        } else {
          headers["Content-Length"] = stat.size;
          res.writeHead(200, headers);
          fs.createReadStream(filePath).pipe(res);
        }
      });
      return;
    }
  }

  sendError(res, 404, "Not found.");
}

/* ---------- static site ---------- */
var STATIC = {
  "/": ["index.html", "text/html; charset=utf-8"],
  "/index.html": ["index.html", "text/html; charset=utf-8"],
  "/styles.css": ["styles.css", "text/css; charset=utf-8"],
  "/app.js": ["app.js", "text/javascript; charset=utf-8"]
};

var server = http.createServer(function (req, res) {
  var url;
  try { url = new URL(req.url, "http://localhost"); }
  catch (e) { return sendError(res, 400, "Bad request."); }

  if (url.pathname.indexOf("/api/") === 0) return handleApi(req, res, url);

  var entry = STATIC[url.pathname];
  if (!entry) { res.writeHead(404, { "Content-Type": "text/plain" }); return res.end("Not found"); }
  fs.readFile(path.join(ROOT, entry[0]), function (err, data) {
    if (err) { res.writeHead(500, { "Content-Type": "text/plain" }); return res.end("Missing " + entry[0]); }
    res.writeHead(200, { "Content-Type": entry[1], "Content-Length": data.length });
    res.end(data);
  });
});

server.listen(PORT, function () {
  console.log("Ewishare is running at http://localhost:" + PORT);
  console.log("Data folder: " + DATA_DIR);
});
